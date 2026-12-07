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
const codeOf = (row, association, foreignKey) => row?.[foreignKey] ?? row?.[association] ?? null;
const closeResult = (c, message) => ({
  DailyCloseId: c?.ID, ServiceDate: c?.ServiceDate, Version: c?.Version, Status: c?.Status,
  Message: message ?? c?.ErrorMessage, SAPMaterialDocument: c?.SAPMaterialDocument, SAPMaterialDocumentYear: c?.SAPMaterialDocumentYear
});

/**
 * Calculate waste for all POSTED Nuclear primary rows of a service day, grouped per source batch
 * (Liquid: received - posted activity; Powder: ceiling(actual vials) - actual vials), then
 * allocate each batch's waste to cases by Actual mCi share. Each source batch is reconciled separately.
 */
async function computeWaste(serviceDate) {
  const { ConsumptionRequests, BatchAllocations } = E();
  const s4 = getS4Api();
  const rows = await SELECT.from(ConsumptionRequests).where({ ServiceDate: serviceDate, MaterialClass: { in: NUCLEAR }, Status: 'Posted' });
  const groups = new Map();
  for (const row of rows) {
    for (const a of (await SELECT.from(BatchAllocations).where({ Request_ID: row.ID }))
      .filter(allocation => allocation.IsCurrent !== false)) {
      const k = `${row.Material}|${row.Plant}|${row.StorageLocation}|${a.Batch}`;
      if (!groups.has(k)) groups.set(k, { row, batch: a.Batch, items: [] });
      groups.get(k).items.push({ row, vials: Number(a.Quantity ?? a.Vials), mci: Number(a.Mci ?? 0) });
    }
  }
  const lines = [];
  for (const g of groups.values()) {
    // Every request contributing to one source-batch calculation must use the
    // same nuclear model, material class and vial activity capacity.
    const maxValues = new Set(g.items.map(i => Number(i.row.MaximumMciPerVial)));
    const materialClasses = new Set(g.items.map(i => i.row.MaterialClass));
    const nuclearModels = new Set(g.items.map(i => i.row.NuclearModel));
    if (maxValues.size !== 1 || !Number.isFinite([...maxValues][0]) || [...maxValues][0] <= 0)
      throw new Error(`Batch ${g.batch}: conflicting or invalid MaximumMciPerVial values for material ${g.row.Material}`);
    if (materialClasses.size !== 1 || nuclearModels.size !== 1)
      throw new Error(`Batch ${g.batch}: conflicting NuclearModel or MaterialClass values for material ${g.row.Material}`);
    const max = Number(g.row.MaximumMciPerVial);
    const totalMci = calc.r(g.items.reduce((sum, item) => sum + (item.mci > 0 ? item.mci : item.vials * max), 0));
    const actualVials = calc.r(totalMci / max);
    let wasteVials, base;
    if (g.row.MaterialClass === 'NuclearLiquid') {
      const stock = await s4.getBatchStock({
        material: g.row.Material, plant: g.row.Plant, storageLocation: g.row.StorageLocation,
        batch: g.batch, serviceDate
      });
      if (!stock || !(Number(stock.ReceivedQty) > 0))
        throw new Error(`Daily receipt quantity for Liquid batch ${g.batch} is unavailable; configure the receipt-quantity source before daily close`);
      const w = calc.calculateLiquidDailyWaste({ receivedVials: Number(stock.ReceivedQty), maxMciPerVial: max, caseMci: totalMci });
      if (w.wasteMci < 0) throw new Error(`Batch ${g.batch}: posted activity exceeds received activity`);
      wasteVials = w.wasteVials; base = Number(stock.ReceivedQty);
    } else {
      const w = calc.calculatePowderDailyWaste(totalMci, max);
      wasteVials = w.wasteVials; base = w.openedVials;
    }
    if (!(wasteVials > 0)) continue;
    const alloc = calc.allocateByShare(g.items.map(i => ({ key: i.row.ID, weight: i.mci > 0 ? i.mci : i.vials * max })), wasteVials);
    const reconciled = calc.r(alloc.reduce((s, a) => s + a.amount, 0));
    if (reconciled !== calc.r(wasteVials)) throw new Error(`Batch ${g.batch}: allocations do not reconcile to waste`);
    for (const a of alloc) {
      const item = g.items.find(i => i.row.ID === a.key);
      lines.push({
        row: item.row, Material: g.row.Material, Batch: g.batch, NuclearModel: g.row.NuclearModel, ActualVials: actualVials,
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

async function executeDailyClose(serviceDate) {
  const { ConsumptionRequests, DailyCloses, WasteAllocations } = E();
  const rows = await SELECT.from(ConsumptionRequests).where({ ServiceDate: serviceDate, MaterialClass: { in: NUCLEAR } });
  const open = rows.filter(r => OPEN.includes(r.Status));
  if (open.length) return { ServiceDate: serviceDate, Status: 'Incomplete', Message: `${open.length} Nuclear primary row(s) of ${serviceDate} are not yet posted or excluded` };
  if (!rows.some(r => r.Status === 'Posted')) return { ServiceDate: serviceDate, Status: 'NothingToClose', Message: 'No posted Nuclear rows' };

  const latest = (await SELECT.from(DailyCloses).where({ ServiceDate: serviceDate }).orderBy('Version desc'))[0];
  if (latest && latest.Status !== 'Reversed') {
    if (['Posted', 'NoWaste'].includes(latest.Status)) return closeResult(latest, 'Daily close already completed - existing result returned');
    if (latest.Status === 'Blocked') return closeResult(latest, 'Daily waste posting is blocked until the SAP result is checked manually');
    return postWaste(latest);                                          // WastePending / Error -> retry with same idempotency key
  }
  const wastePostingDateRule = cfg().s4?.wastePostingDateRule;
  if (remotePostingEnabled('NuclearWaste') && !['ServiceDate', 'CurrentDate'].includes(wastePostingDateRule))
    return { ServiceDate: serviceDate, Status: 'Error', Message: 'Configure cds.aaml.s4.wastePostingDateRule as ServiceDate or CurrentDate before daily close.' };
  let lines;
  try { lines = await computeWaste(serviceDate); }
  catch (e) { return { ServiceDate: serviceDate, Status: 'Error', Message: e.message }; }

  const ID = cds.utils.uuid(); const Version = (latest?.Version || 0) + 1;
  const close = {
    ID, ServiceDate: serviceDate, DailyGroupKey: serviceDate, Version, WasteVials: calc.r(lines.reduce((s, l) => s + l.WasteVials, 0)),
    Status: lines.length ? 'WastePending' : 'NoWaste', IdempotencyKey: payload.idempotencyKey(['WASTE', serviceDate, Version])
  };
  await INSERT.into(DailyCloses).entries(close);
  if (!lines.length) return closeResult(close, 'No waste to post');
  await INSERT.into(WasteAllocations).entries(lines.map(l => ({
    DailyClose_ID: ID, Request_ID: l.row.ID, CaseId: l.row.CaseId,
    Hospital_Code: codeOf(l.row, 'Hospital', 'Hospital_Code'),
    Modality_Code: codeOf(l.row, 'Modality', 'Modality_Code'),
    Material: l.Material, Plant: l.row.Plant, StorageLocation: l.row.StorageLocation, Batch: l.Batch, NuclearModel: l.NuclearModel,
    ReceivedOrOpenedVials: l.OpenedOrReceivedVials, ActualVials: l.ActualVials, WasteVials: l.WasteVials, WasteMci: l.WasteMci, AllocationShare: l.AllocationShare,
    PrimaryDocumentReference: l.row.PrimaryDocumentReference, Status: 'Pending'
  })));
  await UPDATE(ConsumptionRequests).with({ DailyCloseId: ID, DailyGroupKey: serviceDate }).where({ ServiceDate: serviceDate, MaterialClass: { in: NUCLEAR }, Status: 'Posted' });
  return postWaste(close);
}

/** Automatic NM Waste posting (no user action). Idempotent via DailyCloses.IdempotencyKey. */
async function postWaste(close) {
  const { DailyCloses, WasteAllocations, PostingLogs, MovementTypeConfig } = E();
  const s4 = getS4Api();
  const allocs = await SELECT.from(WasteAllocations).where({ DailyClose_ID: close.ID });
  let mv = await SELECT.one.from(MovementTypeConfig).where({ Scenario: 'NuclearWaste' });
  if (!mv?.GoodsMovementType || /^DEMO/i.test(String(mv.GoodsMovementType)))
    mv = await SELECT.one.from(MovementTypeConfig).where({ Scenario: 'NuclearConsumption' });
  const V = require('../../common/validation/validators');
  const bad = V.movementType(mv, cfg().prohibitedMovementTypes);
  const fail = async (msg, outcome) => {
    await UPDATE(DailyCloses, close.ID).with({ Status: 'Error', ErrorMessage: msg.slice(0, 500) });
    await UPDATE(WasteAllocations).with({ Status: 'Error' }).where({ DailyClose_ID: close.ID });
    await INSERT.into(PostingLogs).entries({ DailyClose_ID: close.ID, Scenario: 'NuclearWaste', IdempotencyKey: close.IdempotencyKey, Outcome: outcome, Message: msg.slice(0, 500) });
    return closeResult({ ...close, Status: 'Error' }, msg);
  };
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
  const body = payload.wastePosting(close, allocs, mv, close.IdempotencyKey, postingDate);
  let res;
  try { res = await s4.postMaterialDocument(body); }
  catch (e) {
    if (e instanceof NotConfiguredError) return fail(e.message, 'BusinessError');
    const message = `SAP waste posting result is uncertain. Do not retry until the daily document is checked in SAP. ${e.message}`.slice(0, 500);
    await UPDATE(DailyCloses, close.ID).with({ Status: 'Blocked', ErrorMessage: message });
    await UPDATE(WasteAllocations).with({ Status: 'Error' }).where({ DailyClose_ID: close.ID });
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
    let sapItem = postedItems[i];
    if (postedItems.length && !res.Items?.length) {
      const matchesAllocation = item => String(item.Material || '') === String(allocs[i].Material || '')
        && String(item.Batch || '') === String(allocs[i].Batch || '')
        && (!Number.isFinite(Number(item.QuantityInBaseUnit))
          || Math.abs(Number(item.QuantityInBaseUnit) - Number(allocs[i].WasteVials)) < 0.0005);
      const found = postedItems.findIndex((item, index) => !usedItems.has(index)
        && String(item[caseField] || '').trim() === String(allocs[i].CaseId || '').trim()
        && matchesAllocation(item));
      const foundWithoutCaseReference = found >= 0 ? found : postedItems.findIndex((item, index) => !usedItems.has(index)
        && !String(item[caseField] || '').trim()
        && matchesAllocation(item));
      if (foundWithoutCaseReference >= 0) { sapItem = postedItems[foundWithoutCaseReference]; usedItems.add(foundWithoutCaseReference); }
      else sapItem = null;
    }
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
  const { ConsumptionRequests, WasteAllocations } = E();
  const rows = await SELECT.from(ConsumptionRequests).where({ CaseId: caseId, MaterialClass: { in: NUCLEAR } });
  const out = [];
  for (const r of rows) {
    const w = (await SELECT.from(WasteAllocations).where({ Request_ID: r.ID }))[0];
    const wasteStatus = w ? w.Status : (r.Status === 'Posted' ? 'WastePending' : 'NotApplicable');
    out.push({
      CaseId: r.CaseId, PrimaryStatus: r.Status, PrimaryDocument: r.SAPMaterialDocument && `${r.SAPMaterialDocument}/${r.SAPMaterialDocumentYear}`,
      WasteStatus: wasteStatus, WasteDocument: w?.SAPMaterialDocument && `${w.SAPMaterialDocument}/${w.SAPMaterialDocumentYear}`, DailyCloseId: r.DailyCloseId
    });
  }
  return out;
}
module.exports = { computeWaste, previewWaste, executeDailyClose, reverseWaste, getNuclearPostingStatus };
