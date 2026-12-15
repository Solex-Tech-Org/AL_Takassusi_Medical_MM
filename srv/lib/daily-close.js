'use strict';
const cds = require('@sap/cds');
const { SELECT, INSERT, UPDATE } = cds.ql;
const calc = require('../../common/calculation/nuclear');
const payload = require('../../common/integration/payload-builder');
const { getS4Api, NotConfiguredError, getRemotePostingConfigIssues } = require('../../common/integration/s4-material-api');
const { remotePostingEnabled } = require('../../common/integration/s4-config');
const { OPEN } = require('./case-consumption');

const E = () => cds.entities('aaml.mc');
const cfg = () => cds.env.aaml || {};
const NUCLEAR = ['NuclearLiquid', 'NuclearPowder'];
const scopeOf = row => ({ material: row.Material, plant: row.Plant, storageLocation: row.StorageLocation });
const sameScope = (row, scope) => (!scope.material || row.Material === scope.material)
  && (!scope.plant || row.Plant === scope.plant) && (!scope.storageLocation || row.StorageLocation === scope.storageLocation);
const groupKey = (serviceDate, scope) => `${serviceDate}:${payload.idempotencyKey([scope.material, scope.plant, scope.storageLocation]).slice(0, 24)}`;
const codeOf = (row, association, foreignKey) => row?.[foreignKey] ?? row?.[association] ?? null;
const closeResult = (c, message) => ({
  DailyCloseId: c?.ID, ServiceDate: c?.ServiceDate, Version: c?.Version, Status: c?.Status,
  Message: message ?? c?.ErrorMessage, SAPMaterialDocument: c?.SAPMaterialDocument, SAPMaterialDocumentYear: c?.SAPMaterialDocumentYear
});

/** Check the combined quantity for each stock identity before sending a waste document. */
async function verifyWasteStock(allocations, s4, postingDate) {
  const scopes = new Map();
  for (const allocation of allocations) {
    const { Material: material, Plant: plant, StorageLocation: storageLocation, Batch: batch } = allocation;
    const quantity = Number(allocation.WasteVials);
    if (!material || !plant || !storageLocation || !batch || !Number.isFinite(quantity) || quantity <= 0)
      throw new Error('Waste allocation has an invalid stock identity or quantity.');
    const key = JSON.stringify([material, plant, storageLocation]);
    if (!scopes.has(key)) scopes.set(key, { material, plant, storageLocation, batches: new Map() });
    const batches = scopes.get(key).batches;
    batches.set(batch, calc.r((batches.get(batch) || 0) + quantity));
  }
  const shortages = [];
  for (const { material, plant, storageLocation, batches } of scopes.values()) {
    const stock = await s4.listBatchStock({ material, plant, storageLocation,
      serviceDate: postingDate, casePostingDate: postingDate });
    if (!Array.isArray(stock)) throw new Error('SAP batch stock could not be verified.');
    const available = new Map();
    for (const item of stock) {
      const raw = item.UnrestrictedQty;
      const quantity = Number(raw);
      if (!item.Batch || raw == null || String(raw).trim() === '' || !Number.isFinite(quantity))
        throw new Error('SAP returned an invalid batch stock quantity.');
      available.set(String(item.Batch), (available.get(String(item.Batch)) || 0) + quantity);
    }
    for (const [batch, required] of batches) {
      const quantity = Math.max(0, Math.floor(((available.get(String(batch)) || 0) + Number.EPSILON) * 1000) / 1000);
      if (required > quantity) shortages.push(`${material}/${plant}/${storageLocation}/${batch}: required ${required.toFixed(3)} VIL, available ${quantity.toFixed(3)} VIL`);
    }
  }
  return shortages;
}

/**
 * Calculate waste for Nuclear primary rows of a service day. Liquid includes every eligible
 * same-service-date batch, including untouched batches; Powder rounds each consumed batch up
 * to whole opened vials. Each batch's waste is allocated to that day's cases by Actual mCi share.
 */
async function computeWaste(serviceDate, { scope = {}, statuses = ['Posted'] } = {}) {
  const { ConsumptionRequests, BatchAllocations } = E();
  const s4 = getS4Api();
  // Liquid waste is a service-date calculation. Current SAP stock can reflect
  // later days' movements, so use same-day receipts minus this service day's
  // case usage for both preview and actual close.
  const rows = (await SELECT.from(ConsumptionRequests).where({ ServiceDate: serviceDate, MaterialClass: { in: NUCLEAR }, Status: { in: statuses } }))
    .filter(row => sameScope(row, scope));
  if (!rows.length) return [];
  const allocations = (await SELECT.from(BatchAllocations).where({ Request_ID: { in: rows.map(row => row.ID) } }))
    .filter(allocation => allocation.IsCurrent !== false);
  const groups = new Map();
  for (const row of rows) {
    const current = allocations.filter(allocation => allocation.Request_ID === row.ID);
    if (!current.length) throw new Error(`Case ${row.CaseId}: current nuclear batch allocations are missing`);
    for (const a of current) {
      const k = `${row.Material}|${row.Plant}|${row.StorageLocation}|${a.Batch}`;
      if (!groups.has(k)) groups.set(k, { row, batch: a.Batch, byRequest: new Map(), liquid: false, allRows: null });
      const item = groups.get(k).byRequest.get(row.ID) || { row, vials: 0, mci: 0 };
      const vials = Number(a.Quantity ?? a.Vials);
      if (!a.Batch || !Number.isFinite(vials) || !(vials > 0)) throw new Error(`Case ${row.CaseId}: invalid nuclear batch allocation`);
      item.vials = calc.r(item.vials + vials);
      item.mci = calc.r(item.mci + (Number(a.Mci) > 0 ? Number(a.Mci) : vials * Number(row.MaximumMciPerVial)));
      groups.get(k).byRequest.set(row.ID, item);
    }
  }

  const liquidScopes = new Map();
  for (const row of rows.filter(item => item.MaterialClass === 'NuclearLiquid')) {
    const key = `${row.Material}|${row.Plant}|${row.StorageLocation}`;
    if (!liquidScopes.has(key)) liquidScopes.set(key, { scope: scopeOf(row), rows: [] });
    liquidScopes.get(key).rows.push(row);
  }
  for (const { scope: liquidScope, rows: scopeRows } of liquidScopes.values()) {
    const prefix = calc.liquidBatchPrefixFromServiceDate(serviceDate);
    const dailyBatches = await s4.listDailyReceivedBatches({ ...liquidScope, serviceDate });
    const byBatch = new Map(dailyBatches.map(batch => [String(batch.Batch), batch]));
    const liquidGroupKey = group => `${group.row.Material}|${group.row.Plant}|${group.row.StorageLocation}`;
    const keyForScope = `${liquidScope.material}|${liquidScope.plant}|${liquidScope.storageLocation}`;
    for (const group of groups.values()) {
      if (group.row.MaterialClass !== 'NuclearLiquid' || liquidGroupKey(group) !== keyForScope) continue;
      if (!String(group.batch).startsWith(prefix) || !byBatch.has(String(group.batch)))
        throw new Error(`Daily receipt quantity for Liquid batch ${group.batch} is unavailable; include all service-date batches in the receipt source`);
    }
    for (const batch of dailyBatches) {
      const name = String(batch.Batch || '');
      const received = batch.ReceivedQty == null || String(batch.ReceivedQty).trim() === '' ? NaN : Number(batch.ReceivedQty);
      if (!Number.isFinite(received) || received < 0)
        throw new Error(`Daily receipt quantity for Liquid batch ${name} is unavailable; configure the receipt-quantity source before daily close`);
      const k = `${keyForScope}|${name}`;
      let group = groups.get(k);
      if (!group && received > 0) {
        group = { row: scopeRows[0], batch: name, byRequest: new Map(), liquid: true, allRows: scopeRows };
        groups.set(k, group);
      }
      if (group) {
        group.liquid = true;
        group.allRows = scopeRows;
        group.receivedQty = received;
      }
    }
  }

  const lines = [];
  for (const g of groups.values()) {
    const usageItems = [...g.byRequest.values()].sort((a, b) => String(a.row.ID).localeCompare(String(b.row.ID)));
    const allocationRows = g.liquid ? g.allRows : usageItems.map(item => item.row);
    // Every request contributing to one source-batch calculation must use the
    // same nuclear model, material class and vial activity capacity.
    const maxValues = new Set(allocationRows.map(row => Number(row.MaximumMciPerVial)));
    const materialClasses = new Set(allocationRows.map(row => row.MaterialClass));
    const nuclearModels = new Set(allocationRows.map(row => row.NuclearModel));
    if (maxValues.size !== 1 || !Number.isFinite([...maxValues][0]) || [...maxValues][0] <= 0)
      throw new Error(`Batch ${g.batch}: conflicting or invalid MaximumMciPerVial values for material ${g.row.Material}`);
    if (materialClasses.size !== 1 || nuclearModels.size !== 1)
      throw new Error(`Batch ${g.batch}: conflicting NuclearModel or MaterialClass values for material ${g.row.Material}`);
    const max = Number(g.row.MaximumMciPerVial);
    // SAP consumes the rounded quantity of EACH primary item. Use that exact
    // total for stock reconciliation; mCi remains the allocation weight.
    const actualVials = calc.r(usageItems.reduce((sum, item) => sum + item.vials, 0));
    let wasteVials, base;
    if (g.row.MaterialClass === 'NuclearLiquid') {
      base = Number(g.receivedQty);
      if (!Number.isFinite(base) || !(base > 0))
        throw new Error(`Daily receipt quantity for Liquid batch ${g.batch} is unavailable; configure the receipt-quantity source before daily close`);
      wasteVials = calc.r(base - actualVials);
      if (wasteVials < 0) throw new Error(`Batch ${g.batch}: posted quantity exceeds received quantity`);
    } else {
      const w = calc.calculatePowderDailyWaste(actualVials * max, max);
      wasteVials = w.wasteVials; base = w.openedVials;
    }
    const weights = g.liquid
      ? allocationRows.map(row => ({ key: row.ID, weight: Number(row.ActualMci) > 0 ? Number(row.ActualMci) : Number(row.PostingQuantity) * max }))
      : usageItems.map(item => ({ key: item.row.ID, weight: item.mci > 0 ? item.mci : item.vials * max }));
    const alloc = calc.allocateByShare(weights, wasteVials);
    const reconciled = calc.r(alloc.reduce((s, a) => s + a.amount, 0));
    if (reconciled !== calc.r(wasteVials)) throw new Error(`Batch ${g.batch}: allocations do not reconcile to waste`);
    for (const a of alloc) {
      const item = g.byRequest.get(a.key);
      const allocationRow = item?.row || allocationRows.find(row => row.ID === a.key);
      lines.push({
        row: allocationRow, Material: g.row.Material, Batch: g.batch, NuclearModel: g.row.NuclearModel, ActualVials: actualVials,
        OpenedOrReceivedVials: base, GroupWasteVials: wasteVials, WasteVials: a.amount, WasteMci: calc.r(a.amount * max), AllocationShare: a.share
      });
    }
  }
  return lines;
}

async function previewWaste(serviceDate) {
  return (await computeWaste(serviceDate)).map(l => ({
    Material: l.Material, Batch: l.Batch, NuclearModel: l.NuclearModel, ActualVials: l.ActualVials,
    OpenedOrReceivedVials: l.OpenedOrReceivedVials, WasteVials: l.GroupWasteVials, WasteMci: calc.r(l.GroupWasteVials * Number(l.row.MaximumMciPerVial)),
    CaseId: l.row.CaseId, AllocationShare: l.AllocationShare, AllocatedVials: l.WasteVials
  }));
}

async function executeDailyClose(serviceDate, scope = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(serviceDate || '')))
    throw Object.assign(new Error('Service Date is required in YYYY-MM-DD format.'), { statusCode: 400 });
  const rows = (await SELECT.from(E().ConsumptionRequests).where({ ServiceDate: serviceDate, MaterialClass: { in: NUCLEAR } }))
    .filter(row => sameScope(row, scope) && !['Excluded', 'Reversed', 'PostingBlocked'].includes(row.Status));
  const scopes = new Map(rows.filter(row => row.Material && row.Plant && row.StorageLocation)
    .map(row => [groupKey(serviceDate, scopeOf(row)), scopeOf(row)]));
  if (!scopes.size) return { ServiceDate: serviceDate, Status: 'NothingToClose', Message: 'No eligible Nuclear material/location group' };
  const results = [];
  for (const [, selectedScope] of [...scopes].sort(([a], [b]) => a.localeCompare(b)))
    results.push(await executeGroupDailyClose(serviceDate, selectedScope));
  if (results.length === 1) return results[0];
  return { ServiceDate: serviceDate,
    Status: results.every(result => ['Posted', 'NoWaste'].includes(result.Status)) ? 'Posted' : 'Incomplete',
    Message: results.map(result => `${result.Status}: ${result.SAPMaterialDocument || result.Message || ''}`).join('; ') };
}

async function executeGroupDailyClose(serviceDate, scope) {
  const { ConsumptionRequests, DailyCloses, WasteAllocations, PostingLogs } = E();
  const rows = (await SELECT.from(ConsumptionRequests).where({ ServiceDate: serviceDate, MaterialClass: { in: NUCLEAR } }).orderBy('ID').forUpdate())
    .filter(row => sameScope(row, scope));
  const open = rows.filter(r => OPEN.includes(r.Status));
  if (open.length) return { ServiceDate: serviceDate, Status: 'Incomplete', Message: `${open.length} Nuclear primary row(s) of ${serviceDate} are not yet posted or excluded` };
  if (!rows.some(r => r.Status === 'Posted')) return { ServiceDate: serviceDate, Status: 'NothingToClose', Message: 'No posted Nuclear rows' };

  const history = await SELECT.from(DailyCloses).where({ ServiceDate: serviceDate }).orderBy('Version desc');
  const key = groupKey(serviceDate, scope);
  let latest = history.find(close => close.DailyGroupKey === key);
  // Preserve old daily documents and pending idempotency keys. A deployment
  // must never generate a second waste document for an already closed group.
  for (const legacy of history.filter(close => !close.DailyGroupKey || close.DailyGroupKey === serviceDate)) {
    if (legacy.Status === 'Reversed') continue;
    const legacyLines = await SELECT.from(WasteAllocations).where({ DailyClose_ID: legacy.ID });
    if (legacyLines.some(line => sameScope(line, scope)) || (!legacyLines.length && legacy.Status === 'NoWaste')) {
      latest = legacy; break;
    }
  }
  let recalculatedNoWasteLines = null;
  if (latest?.Status === 'NoWaste') {
    const priorLines = await SELECT.from(WasteAllocations).where({ DailyClose_ID: latest.ID });
    const hasSapDocument = !!latest.SAPMaterialDocument
      || priorLines.some(line => line.SAPMaterialDocument || line.SAPMaterialDocumentYear);
    if (hasSapDocument) return closeResult(latest,
      'This NoWaste close has an SAP document reference. Verify it in SAP before recalculating.');
    try { recalculatedNoWasteLines = await computeWaste(serviceDate, { scope }); }
    catch (error) { return { ServiceDate: serviceDate, Status: 'Error', Message: error.message }; }
    if (recalculatedNoWasteLines.some(line => Number(line.WasteVials) > 0)) {
      // No SAP document was created for NoWaste; archive the zero result and
      // let the normal flow create a fresh close from the corrected calculation.
      await UPDATE(DailyCloses, latest.ID).with({ Status: 'Reversed' });
      await UPDATE(WasteAllocations).with({ Status: 'Reversed' }).where({ DailyClose_ID: latest.ID });
      latest = null;
    } else {
      return closeResult(latest, 'Daily close rechecked: no service-date waste remains.');
    }
  }
  if (latest && latest.Status !== 'Reversed') {
    if (latest.Status === 'Posted') return closeResult(latest, 'Daily close already completed - existing result returned');
    if (latest.Status === 'Blocked') return closeResult(latest, 'Daily waste posting is blocked until the SAP result is checked manually');
    if (latest.Status === 'Error' && !latest.SAPMaterialDocument) {
      const [attempts, priorLines] = await Promise.all([
        SELECT.from(PostingLogs).where({ DailyClose_ID: latest.ID }),
        SELECT.from(WasteAllocations).where({ DailyClose_ID: latest.ID })
      ]);
      const definitelyRejected = attempts.length > 0 && attempts.every(attempt => attempt.Outcome === 'BusinessError');
      const hasDocument = priorLines.some(line => line.SAPMaterialDocument);
      if (definitelyRejected && !hasDocument) {
        // SAP explicitly rejected the old quantities (for example M7/021).
        // Archive that attempt and calculate a fresh service-date close.
        await UPDATE(DailyCloses, latest.ID).with({ Status: 'Reversed' });
        await UPDATE(WasteAllocations).with({ Status: 'Reversed' }).where({ DailyClose_ID: latest.ID });
        latest = null;
      }
    }
    if (latest) return postWaste(latest);                               // pending/uncertain errors keep their original idempotency key
  }
  const wastePostingDateRule = cfg().s4?.wastePostingDateRule;
  if (remotePostingEnabled('NuclearWaste') && !['ServiceDate', 'CurrentDate'].includes(wastePostingDateRule))
    return { ServiceDate: serviceDate, Status: 'Error', Message: 'Configure cds.aaml.s4.wastePostingDateRule as ServiceDate or CurrentDate before daily close.' };
  let lines;
  try { lines = recalculatedNoWasteLines || await computeWaste(serviceDate, { scope }); }
  catch (e) { return { ServiceDate: serviceDate, Status: 'Error', Message: e.message }; }

  const ID = cds.utils.uuid(); const Version = Math.max(0, ...history.map(close => Number(close.Version) || 0)) + 1;
  const hasWaste = lines.some(line => line.WasteVials > 0);
  const close = {
    ID, ServiceDate: serviceDate, DailyGroupKey: key, Version, WasteVials: calc.r(lines.reduce((s, l) => s + l.WasteVials, 0)),
    Status: hasWaste ? 'WastePending' : 'NoWaste', IdempotencyKey: payload.idempotencyKey(['WASTE', serviceDate, key, Version])
  };
  await INSERT.into(DailyCloses).entries(close);
  if (!lines.length) return closeResult(close, 'No waste to post');
  await INSERT.into(WasteAllocations).entries(lines.map(l => ({
    DailyClose_ID: ID, Request_ID: l.row.ID, CaseId: l.row.CaseId,
    Hospital_Code: codeOf(l.row, 'Hospital', 'Hospital_Code'),
    Modality_Code: codeOf(l.row, 'Modality', 'Modality_Code'),
    Material: l.Material, Plant: l.row.Plant, StorageLocation: l.row.StorageLocation, Batch: l.Batch, NuclearModel: l.NuclearModel,
    ReceivedOrOpenedVials: l.OpenedOrReceivedVials, ActualVials: l.ActualVials, WasteVials: l.WasteVials, WasteMci: l.WasteMci, AllocationShare: l.AllocationShare,
    PrimaryDocumentReference: l.row.PrimaryDocumentReference, Status: l.WasteVials > 0 ? 'Pending' : 'NoWaste'
  })));
  await UPDATE(ConsumptionRequests).with({ DailyCloseId: ID }).where({ ID: { in: rows.filter(row => row.Status === 'Posted').map(row => row.ID) } });
  return hasWaste ? postWaste(close) : closeResult(close, 'No waste to post');
}

/** Automatic NM Waste posting (no user action). Idempotent via DailyCloses.IdempotencyKey. */
async function postWaste(close) {
  const { DailyCloses, WasteAllocations, PostingLogs, MovementTypeConfig } = E();
  const s4 = getS4Api();
  const allAllocs = await SELECT.from(WasteAllocations).where({ DailyClose_ID: close.ID }).orderBy('CaseId', 'Request_ID', 'Batch', 'ID');
  // A zero rounded share still belongs to its case, but SAP rejects zero-quantity
  // items. Keep it locally as NoWaste and send only positive shares.
  const allocs = allAllocs.filter(allocation => Number(allocation.WasteVials) > 0);
  if (allAllocs.some(allocation => Number(allocation.WasteVials) === 0))
    await UPDATE(WasteAllocations).with({ Status: 'NoWaste' }).where({ DailyClose_ID: close.ID, WasteVials: 0 });
  let mv = await SELECT.one.from(MovementTypeConfig).where({ Scenario: 'NuclearWaste' });
  if (!mv?.GoodsMovementType || /^DEMO/i.test(String(mv.GoodsMovementType)))
    mv = await SELECT.one.from(MovementTypeConfig).where({ Scenario: 'NuclearConsumption' });
  const V = require('../../common/validation/validators');
  const bad = V.movementType(mv, cfg().prohibitedMovementTypes);
  const fail = async (msg, outcome) => {
    await UPDATE(DailyCloses, close.ID).with({ Status: 'Error', ErrorMessage: msg.slice(0, 500) });
    await UPDATE(WasteAllocations).with({ Status: 'Error' }).where({ DailyClose_ID: close.ID, WasteVials: { '>': 0 } });
    await INSERT.into(PostingLogs).entries({ DailyClose_ID: close.ID, Scenario: 'NuclearWaste', IdempotencyKey: close.IdempotencyKey, Outcome: outcome, Message: msg.slice(0, 500) });
    return closeResult({ ...close, Status: 'Error' }, msg);
  };
  if (remotePostingEnabled('NuclearWaste')) {
    const recovered = await recoverExistingWastePost(close, allocs, s4);
    if (recovered.kind === 'posted') return recovered.result;
    if (recovered.kind === 'blocked') {
      const message = recovered.message.slice(0, 500);
      await UPDATE(DailyCloses, close.ID).with({ Status: 'Blocked', ErrorMessage: message });
      await UPDATE(WasteAllocations).with({ Status: 'Error' }).where({ DailyClose_ID: close.ID, WasteVials: { '>': 0 } });
      await INSERT.into(PostingLogs).entries({ DailyClose_ID: close.ID, Scenario: 'NuclearWaste',
        IdempotencyKey: close.IdempotencyKey, Outcome: 'TechnicalError', Message: message });
      return closeResult({ ...close, Status: 'Blocked', ErrorMessage: message }, message);
    }
  }
  if (!allocs.length)
    return fail('No WasteAllocations are linked to this DailyClose. SAP posting was not attempted; verify database relationships before retrying.', 'BusinessError');
  if (remotePostingEnabled('NuclearWaste') && /^DEMO/i.test(String(mv?.GoodsMovementType || '')))
    bad.push({ code: 'MOVEMENT_TYPE_PLACEHOLDER', message: 'Configure the SAP-approved goods-movement type before remote posting' });
  if (bad.length) return fail(V.msg(bad), 'BusinessError');
  const configIssues = getRemotePostingConfigIssues({ scenario: 'NuclearWaste' });
  if (configIssues.length) return fail(V.msg(configIssues), 'BusinessError');
  const wastePostingDateRule = cfg().s4?.wastePostingDateRule;
  if (remotePostingEnabled('NuclearWaste') && !['ServiceDate', 'CurrentDate'].includes(wastePostingDateRule))
    return fail('Configure cds.aaml.s4.wastePostingDateRule as ServiceDate or CurrentDate before daily close.', 'BusinessError');
  const postingDate = wastePostingDateRule === 'ServiceDate' ? close.ServiceDate : new Date().toISOString().slice(0, 10);
  // Recovery must run first, since a previously posted document may already have
  // consumed the stock. Only check availability before a new remote submission.
  if (remotePostingEnabled('NuclearWaste')) {
    let shortages;
    try {
      // Posting and read modes can differ in hybrid configurations. Always use
      // the remote stock source for a remote SAP submission.
      shortages = await verifyWasteStock(allocs, { listBatchStock: args => s4.getRemoteBatchStock(args) }, postingDate);
    }
    catch (error) {
      return fail(`SAP waste stock could not be verified. No posting was sent. ${error.message}`, 'TechnicalError');
    }
    if (shortages.length) return fail(`Insufficient batch stock. No waste posting was sent. ${shortages.join('; ')}`, 'BusinessError');
  }
  const body = payload.wastePosting(close, allocs, mv, close.IdempotencyKey, postingDate);
  let res;
  try { res = await s4.postMaterialDocument(body); }
  catch (e) {
    if (e instanceof NotConfiguredError) return fail(e.message, 'BusinessError');
    const message = `SAP waste posting result is uncertain. Do not retry until the daily document is checked in SAP. ${e.message}`.slice(0, 500);
    await UPDATE(DailyCloses, close.ID).with({ Status: 'Blocked', ErrorMessage: message });
    await UPDATE(WasteAllocations).with({ Status: 'Error' }).where({ DailyClose_ID: close.ID, WasteVials: { '>': 0 } });
    await INSERT.into(PostingLogs).entries({
      DailyClose_ID: close.ID, Scenario: 'NuclearWaste',
      IdempotencyKey: close.IdempotencyKey, Outcome: 'TechnicalError', Message: message
    });
    return closeResult({ ...close, Status: 'Blocked', ErrorMessage: message }, message);
  }
  if (!res.success) return fail(res.Message, 'BusinessError');
  let postedItems = res.Items || [];
  if (!postedItems.length && remotePostingEnabled('NuclearWaste') && s4.findDocumentItems) {
    try { postedItems = await s4.findDocumentItems(res.MaterialDocument, res.MaterialDocumentYear, 'NuclearWaste'); }
    catch (error) { console.warn('Could not read SAP item numbers for the daily waste document:', error.message); }
  }
  const caseField = String(cfg().s4?.goodsIssueCaseLookupField || 'YY1_CaseID_MMI');
  const usedItems = new Set();
  await UPDATE(DailyCloses, close.ID).with({ Status: 'Posted', ErrorMessage: null, SAPMaterialDocument: res.MaterialDocument, SAPMaterialDocumentYear: res.MaterialDocumentYear, SAPPostingDate: postingDate });
  for (let i = 0; i < allocs.length; i++) {
    const sapItem = matchWasteItem(allocs[i], i, postedItems, usedItems, caseField);
    await UPDATE(WasteAllocations, allocs[i].ID).with({
      Status: 'Posted', SAPMaterialDocument: res.MaterialDocument, SAPMaterialDocumentYear: res.MaterialDocumentYear,
      SAPMaterialDocumentItem: sapItem?.MaterialDocumentItem || null
    });
  }
  await INSERT.into(PostingLogs).entries({
    DailyClose_ID: close.ID, Scenario: 'NuclearWaste', IdempotencyKey: close.IdempotencyKey, Outcome: 'Success',
    Message: res.Message, SAPMaterialDocument: res.MaterialDocument, SAPMaterialDocumentYear: res.MaterialDocumentYear
  });
  return closeResult({ ...close, Status: 'Posted', SAPMaterialDocument: res.MaterialDocument, SAPMaterialDocumentYear: res.MaterialDocumentYear }, res.Message);
}

/** Recover a previously posted waste document before retrying a pending close after restart. */
async function recoverExistingWastePost(close, allocations, s4) {
  if (typeof s4.findResultsByCaseIds !== 'function') return { kind: 'blocked',
    message: 'SAP waste result lookup is unavailable. Do not retry until the existing waste document is checked in SAP.' };
  let byCase;
  try {
    byCase = await s4.findResultsByCaseIds([...new Set(allocations.map(row => row.CaseId).filter(Boolean))], 'NuclearWaste');
  } catch (error) {
    return { kind: 'blocked', message: `SAP waste state could not be checked safely. Do not retry until SAP is checked manually. ${error.message || error}` };
  }
  const docs = new Map();
  for (const value of byCase.values()) for (const document of value.Documents || [value]) {
    const key = `${document.MaterialDocumentYear}|${document.MaterialDocument}`;
    if (!document.MaterialDocument || !document.MaterialDocumentYear) continue;
    if (!docs.has(key)) docs.set(key, { ...document, Items: [] });
    docs.get(key).Items.push(...(document.Items || []));
  }
  const expected = allocations.map(allocation => ({
    allocation,
    caseId: String(allocation.CaseId || '').trim()
  }));
  const caseField = String(cfg().s4?.goodsIssueCaseLookupField || 'YY1_CaseID_MMI');
  const matchingDocuments = [];
  let partialMatchCount = 0;
  for (const document of docs.values()) {
    const items = [...new Map(document.Items.map(item => [String(item.MaterialDocumentItem || ''), item])).values()]
      .filter(item => !item.GoodsMovementIsCancelled
        && String(item.DebitCreditCode || '').toUpperCase() === 'H'
        && !String(item.ReversedMaterialDocument || '').trim());
    const used = new Set();
    let matched = 0;
    const itemMatches = new Map();
    for (const entry of expected) {
      const index = items.findIndex((item, i) => !used.has(i)
        && String(item[caseField] || item.CaseId || '').trim() === entry.caseId
        && String(item.Material || '') === String(entry.allocation.Material || '')
        && String(item.Plant || '') === String(entry.allocation.Plant || '')
        && String(item.StorageLocation || '') === String(entry.allocation.StorageLocation || '')
        && String(item.Batch || '') === String(entry.allocation.Batch || '')
        && wasteQuantityMatches(item, entry.allocation));
      if (index >= 0) {
        used.add(index);
        matched++;
        itemMatches.set(entry.allocation.ID, items[index]);
      }
    }
    const hasCaseCandidate = items.some(item => expected.some(entry => entry.caseId &&
      String(item[caseField] || item.CaseId || '').trim() === entry.caseId));
    if (!matched && !hasCaseCandidate) continue;
    let header;
    try {
      header = await s4.getMaterialDocumentHeaderText(document.MaterialDocument, document.MaterialDocumentYear, 'NuclearWaste');
    } catch (error) {
      return { kind: 'blocked', message: `Could not verify SAP document ${document.MaterialDocument}/${document.MaterialDocumentYear} as waste. Check SAP before retrying. ${error.message || error}` };
    }
    // Consumption and waste can share the same movement type and quantity.
    if (String(header || '').startsWith('AAML NM Consumption ')) continue;
    if (String(header || '').trim() !== `AAML NM Waste ${close.ServiceDate}`) return { kind: 'blocked',
      message: `SAP document ${document.MaterialDocument}/${document.MaterialDocumentYear} matches cases but its header does not identify the waste for ${close.ServiceDate}. Verify SAP before retrying.` };
    if (!matched) return { kind: 'blocked', message: `Existing SAP waste document ${document.MaterialDocument}/${document.MaterialDocumentYear} has matching cases but different batch or quantity. Verify SAP before retrying.` };
    if (matched === expected.length && expected.length) matchingDocuments.push({ document, itemMatches });
    else partialMatchCount = Math.max(partialMatchCount, matched);
  }
  if (matchingDocuments.length > 1) return { kind: 'blocked',
    message: `More than one SAP document matches all waste allocations for ${close.ServiceDate}; verify SAP before retrying.` };
  if (!matchingDocuments.length) {
    if (partialMatchCount) return { kind: 'blocked',
      message: `An SAP document matches only part of the waste allocations for ${close.ServiceDate}; verify SAP before retrying to prevent duplicate waste posting.` };
    return { kind: 'not-found' };
  }
  const { document, itemMatches } = matchingDocuments[0];
  const { DailyCloses, WasteAllocations, PostingLogs } = E();
  await UPDATE(DailyCloses, close.ID).with({ Status: 'Posted', ErrorMessage: null,
    SAPMaterialDocument: document.MaterialDocument, SAPMaterialDocumentYear: document.MaterialDocumentYear });
  for (const allocation of allocations) {
    const item = itemMatches.get(allocation.ID);
    await UPDATE(WasteAllocations, allocation.ID).with({ Status: 'Posted',
      SAPMaterialDocument: document.MaterialDocument, SAPMaterialDocumentYear: document.MaterialDocumentYear,
      SAPMaterialDocumentItem: item?.MaterialDocumentItem ? String(item.MaterialDocumentItem) : null });
  }
  await INSERT.into(PostingLogs).entries({ DailyClose_ID: close.ID, Scenario: 'NuclearWaste',
    IdempotencyKey: close.IdempotencyKey, Outcome: 'Success',
    Message: `Existing SAP waste document ${document.MaterialDocument}/${document.MaterialDocumentYear} recovered after app restart`,
    SAPMaterialDocument: document.MaterialDocument, SAPMaterialDocumentYear: document.MaterialDocumentYear });
  return { kind: 'posted', result: closeResult({ ...close, Status: 'Posted', ErrorMessage: null,
    SAPMaterialDocument: document.MaterialDocument, SAPMaterialDocumentYear: document.MaterialDocumentYear },
  `Existing SAP waste document ${document.MaterialDocument}/${document.MaterialDocumentYear} recovered; no new posting was sent`) };
}

/** Match by explicit request line or case + stock identity, never response order. */
function matchWasteItem(allocation, offset, items, used, caseField) {
  const caseOf = item => String(item.CaseId || item[caseField] || '').trim();
  const matches = item => ['Material', 'Plant', 'StorageLocation', 'Batch'].every(field =>
    item[field] == null || String(item[field]) === String(allocation[field] || ''))
    && (!caseOf(item) || caseOf(item) === String(allocation.CaseId))
    && wasteQuantityMatches(item, allocation);
  let index = items.findIndex((item, i) => !used.has(i)
    && Number(item.MaterialDocumentLine) === (offset + 1) * 10 && matches(item));
  if (index < 0) index = items.findIndex((item, i) => !used.has(i)
    && caseOf(item) === String(allocation.CaseId) && matches(item));
  if (index < 0) {
    const candidates = items.map((item, i) => ({ item, i })).filter(({ item, i }) => !used.has(i)
      && !caseOf(item) && item.Material != null && item.Batch != null && matches(item));
    // Without a Case ID, identical SAP lines are ambiguous. Leave the item blank.
    if (candidates.length === 1) index = candidates[0].i;
  }
  if (index < 0) return null;
  used.add(index);
  return items[index];
}

/** SAP reports base-unit quantity when available; fallback/mock rows may expose entry-unit quantity. */
function wasteQuantityMatches(item, allocation) {
  if (item.QuantityInBaseUnit != null)
    return Math.abs(Number(item.QuantityInBaseUnit) - Number(allocation.WasteVials)) < 0.0005;
  const entryQuantity = item.QuantityInEntryUnit ?? item.Quantity;
  if (entryQuantity == null) return true;
  const isMci = String(item.EntryUnit || '').trim().toUpperCase() === 'MCI';
  const expected = Number(isMci ? allocation.WasteMci : allocation.WasteVials);
  return Number.isFinite(expected) && Math.abs(Number(entryQuantity) - expected) < 0.0005;
}

/** Refresh every eligible case together using the exact daily-close algorithm. */
async function refreshWasteEstimates(serviceDate) {
  const { ConsumptionRequests } = E();
  const rows = await SELECT.from(ConsumptionRequests).where({ ServiceDate: serviceDate, MaterialClass: { in: NUCLEAR } });
  if (!rows.length) return;
  await UPDATE(ConsumptionRequests).with({ EstimatedWaste: null }).where({ ID: { in: rows.map(row => row.ID) } });
  const eligible = rows.filter(row => ['Ready', 'Posted'].includes(row.Status));
  const scopes = new Map(eligible.map(row => [groupKey(serviceDate, scopeOf(row)), scopeOf(row)]));
  for (const scope of scopes.values()) {
    try {
      const lines = await computeWaste(serviceDate, { scope, statuses: ['Ready', 'Posted'] });
      const totals = new Map();
      for (const line of lines) totals.set(line.row.ID, calc.r((totals.get(line.row.ID) || 0) + line.WasteVials));
      for (const [id, amount] of totals) await UPDATE(ConsumptionRequests, id).with({ EstimatedWaste: amount });
    } catch (error) {
      cds.log('daily-close').warn('Waste estimate unavailable', { serviceDate, ...scope, message: error.message });
    }
  }
}

async function assertWasteGroupOpen(row) {
  if (!NUCLEAR.includes(row.MaterialClass)) return;
  const history = await SELECT.from(E().DailyCloses).where({ ServiceDate: row.ServiceDate });
  for (const close of history.filter(close => close.Status !== 'Reversed')) {
    const lines = await SELECT.from(E().WasteAllocations).where({ DailyClose_ID: close.ID });
    if (close.DailyGroupKey === groupKey(row.ServiceDate, scopeOf(row))
      || lines.some(line => sameScope(line, scopeOf(row)))
      || ((!close.DailyGroupKey || close.DailyGroupKey === row.ServiceDate) && close.Status === 'NoWaste')) {
      const attempts = await SELECT.from(E().PostingLogs).where({ DailyClose_ID: close.ID });
      const noRemoteDocument = !close.SAPMaterialDocument && !lines.some(line => line.SAPMaterialDocument);
      const definitelyRejected = close.Status === 'Error' && attempts.length
        && attempts.every(attempt => attempt.Outcome === 'BusinessError');
      if (noRemoteDocument && (close.Status === 'NoWaste' || definitelyRejected)) {
        // Nothing was posted to SAP: archive this calculation so unblocking can
        // create a fresh version with the additional case, without a duplicate issue.
        await UPDATE(E().DailyCloses, close.ID).with({ Status: 'Reversed' });
        await UPDATE(E().WasteAllocations).with({ Status: 'Reversed' }).where({ DailyClose_ID: close.ID });
        continue;
      }
      throw Object.assign(new Error('This nuclear material/location already has a daily waste close. Resolve or reverse that close before unblocking additional consumption.'), { statusCode: 409 });
    }
  }
}

/** Reverse linked waste (must precede reversal/repost of an affected primary document). */
async function reverseWaste(dailyCloseId, reason) {
  const { DailyCloses, WasteAllocations, Reversals } = E();
  const close = await SELECT.one.from(DailyCloses).where({ ID: dailyCloseId });
  if (!close || close.Status !== 'Posted') return closeResult(close, 'Only a posted NM Waste close can be reversed');
  const res = await getS4Api().reverseMaterialDocument({
    MaterialDocument: close.SAPMaterialDocument, MaterialDocumentYear: close.SAPMaterialDocumentYear,
    Reason: reason, IdempotencyKey: close.IdempotencyKey + ':REV', PostingScenario: 'NuclearWaste'
  });
  if (!res.success) return closeResult(close, res.Message);
  await INSERT.into(Reversals).entries({
    Scope: 'Waste', DailyClose_ID: close.ID, OriginalDocument: close.SAPMaterialDocument, OriginalDocumentYear: close.SAPMaterialDocumentYear,
    ReversalDocument: res.MaterialDocument, ReversalDocumentYear: res.MaterialDocumentYear, Reason: reason
  });
  await UPDATE(DailyCloses, close.ID).with({ Status: 'Reversed' });
  await UPDATE(WasteAllocations).with({ Status: 'Reversed' }).where({ DailyClose_ID: close.ID });
  return closeResult({ ...close, Status: 'Reversed' }, 'Waste reversed - a new daily close creates the next allocation version');
}

async function getNuclearPostingStatus(caseId) {
  const { ConsumptionRequests } = E();
  const rows = await SELECT.from(ConsumptionRequests).where({ CaseId: caseId, MaterialClass: { in: NUCLEAR } });
  await require('./case-consumption').attachWasteDocuments(rows);
  const out = [];
  for (const r of rows) {
    out.push({
      CaseId: r.CaseId, PrimaryStatus: r.Status, PrimaryDocument: r.SAPMaterialDocument && `${r.SAPMaterialDocument}/${r.SAPMaterialDocumentYear}`,
      WasteStatus: r.WasteStatus || 'NotApplicable', WasteDocument: r.WasteDocument, DailyCloseId: r.DailyCloseId
    });
  }
  return out;
}
module.exports = { computeWaste, previewWaste, executeDailyClose, reverseWaste, getNuclearPostingStatus, verifyWasteStock,
  refreshWasteEstimates, assertWasteGroupOpen, matchWasteItem, groupKey };
