'use strict';
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const cds = require('@sap/cds');
const calc = require('../common/calculation/nuclear');
const cc = require('../srv/lib/case-consumption');
const dc = require('../srv/lib/daily-close');
const { getS4Api } = require('../common/integration/s4-material-api');
const { SELECT, INSERT, UPDATE, DELETE } = cds.ql;
let entities, api, originalPost;
const date = '2026-11-13';
let caseFormatter;
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/model/formatter.js'), 'utf8'), {
  sap: { ui: { define: (_dependencies, factory) => { caseFormatter = factory(); } } }
});

before(async () => {
  // Isolated in-memory database and mock SAP only; never load production bindings.
  cds.env.aaml = { s4: { mode: 'mock', readMode: 'mock', postingMode: 'mock', casePostingMode: 'mock',
    plant: '1100', wastePostingDateRule: 'ServiceDate' } };
  const model = await cds.load(path.join(__dirname, '../srv/material-consumption-service.cds'));
  cds.model = cds.linked(model);
  cds.db = await cds.deploy(model).to({ kind: 'sqlite', credentials: { url: ':memory:' } });
  cds.model = cds.linked(JSON.parse(JSON.stringify(model)));
  entities = cds.entities('aaml.mc');
  api = getS4Api(); originalPost = api.postMaterialDocument.bind(api);
});
beforeEach(async () => {
  api.postMaterialDocument = originalPost;
  api.mock.byKey.clear(); api.mock.documents.clear();
  for (const name of ['WasteAllocations', 'BatchAllocations', 'PostingLogs', 'ValidationEvents', 'CasePostingHistory',
    'CaseItemCancellations', 'DocumentCancellations', 'Reversals', 'ConsumptionRequests', 'DailyCloses',
    'ConsumptionSessions', 'BatchStockSnapshot', 'MaterialMaster', 'HospitalModalityMap', 'MovementTypeConfig', 'Hospitals', 'Modalities'])
    await DELETE.from(entities[name]);
  await INSERT.into(entities.Hospitals).entries({ Code: 'S001' });
  await INSERT.into(entities.Modalities).entries({ Code: 'Z01' });
  await INSERT.into(entities.HospitalModalityMap).entries({ ID: randomUUID(), Hospital_Code: 'S001', Modality_Code: 'Z01',
    Plant: '1100', StorageLocation: 'KFNM', CostCenter: '1120701100', Active: true });
  await INSERT.into(entities.MovementTypeConfig).entries(['Normal', 'NuclearConsumption', 'NuclearWaste'].map(Scenario =>
    ({ Scenario, GoodsMovementType: 'Z01', GoodsMovementCode: '03', Active: true })));
});
after(async () => { if (cds.db) await cds.db.disconnect(); });

async function row(overrides = {}) {
  const value = { ID: randomUUID(), CaseId: randomUUID().slice(0, 12), SourceRecordId: randomUUID(), ProcedureCode: 'PROC',
    RISMaterialCode: 'POWDER', ServiceDate: date, Hospital_Code: 'S001', Modality_Code: 'Z01', Material: 'POWDER',
    MaterialClass: 'NuclearPowder', NuclearModel: 'PowderLongLife', MaximumMciPerVial: 100,
    ActualMci: 50, Quantity: 50, PostingQuantity: .5, PostingUnit: 'VIL', Plant: '1100', StorageLocation: 'KFNM',
    Status: 'Posted', PostingScenario: 'NuclearConsumption', PostingVersion: 1, ...overrides };
  await INSERT.into(entities.ConsumptionRequests).entries(value); return value;
}
async function batch(request, name, quantity) {
  await INSERT.into(entities.BatchAllocations).entries({ ID: randomUUID(), Request_ID: request.ID,
    Sequence: 1, IsCurrent: true, Batch: name, Quantity: quantity, Vials: quantity,
    Mci: calc.r(quantity * Number(request.MaximumMciPerVial)), Unit: 'VIL' });
}
async function stock(material, name, amount, received = amount) {
  await INSERT.into(entities.BatchStockSnapshot).entries({ ID: randomUUID(), Material: material, Plant: '1100',
    StorageLocation: 'KFNM', Batch: name, UnrestrictedQty: amount, ReceivedQty: received, ShelfLifeExpirationDate: '2027-11-14' });
}
async function master(material, liquid = false) {
  await INSERT.into(entities.MaterialMaster).entries({ Material: material, ProductOldID: material,
    Description: material, MaterialType: 'Nuclear', ProductType: 'Z005', BaseUnit: 'VIL',
    MaxMciPerVial: 100, IsBatchManagementRequired: true, TotalShelfLife: liquid ? 1 : 365,
    ShelfLifeExpirationDatePeriod: 'D', Active: true });
}

test('rounding conserves thousandths with many tiny shares and never makes a share negative', () => {
  for (const count of [3, 10, 100, 1000]) for (const total of [.001, .004, .333, 1, 17.123]) {
    const shares = calc.allocateByShare(Array.from({ length: count }, (_, key) => ({ key: String(key), weight: (key % 13) + 1 })), total);
    assert.equal(shares.reduce((sum, item) => sum + Math.round(item.amount * 1000), 0), Math.round(total * 1000));
    assert(shares.every(item => item.amount >= 0));
  }
});

test('powder shares combine duplicate allocation rows and reconcile each batch and each Case ID', async () => {
  const a = await row({ ActualMci: 20 }); const b = await row({ ActualMci: 160 });
  await batch(a, 'P1', .1); await batch(a, 'P1', .1); await batch(b, 'P1', .1); await batch(b, 'P2', 1.5);
  const lines = await dc.computeWaste(date);
  assert.equal(lines.length, 3);
  assert.equal(calc.r(lines.filter(line => line.Batch === 'P1').reduce((sum, line) => sum + line.WasteVials, 0)), .7);
  assert.equal(calc.r(lines.filter(line => line.row.ID === a.ID).reduce((sum, line) => sum + line.WasteVials, 0)), .467);
  assert.equal(calc.r(lines.filter(line => line.row.ID === b.ID).reduce((sum, line) => sum + line.WasteVials, 0)), .733);
  await dc.refreshWasteEstimates(date);
  const estimates = await SELECT.from(entities.ConsumptionRequests);
  assert.equal(calc.r(estimates.reduce((sum, item) => sum + Number(item.EstimatedWaste), 0)), 1.2);
});

test('liquid waste posts independently of blocked powder and excludes zero shares from SAP', async () => {
  const a = await row({ Material: 'LIQUID', MaterialClass: 'NuclearLiquid', NuclearModel: 'LiquidDaily' });
  const b = await row({ Material: 'LIQUID', MaterialClass: 'NuclearLiquid', NuclearModel: 'LiquidDaily' });
  await batch(a, '261113-001', .5); await batch(b, '261113-001', .5);
  await stock('LIQUID', '261113-001', .001, 1.001);
  await row({ Status: 'Blocked' });
  const result = await dc.executeDailyClose(date, { material: 'LIQUID', plant: '1100', storageLocation: 'KFNM' });
  assert.equal(result.Status, 'Posted');
  const allocations = await SELECT.from(entities.WasteAllocations);
  assert.equal(allocations.length, 2);
  assert.equal(allocations.filter(item => item.Status === 'NoWaste').length, 1);
  const document = await api.findDocumentItems(result.SAPMaterialDocument, result.SAPMaterialDocumentYear, 'NuclearWaste');
  assert.equal(document.length, 1); assert.equal(Number(document[0].Quantity), .001);
  const again = await dc.executeDailyClose(date, { material: 'LIQUID', plant: '1100', storageLocation: 'KFNM' });
  assert.equal(again.SAPMaterialDocument, result.SAPMaterialDocument); assert.equal(api.mock.byKey.size, 1);
});

test('waste item references follow explicit line/case identity when SAP response order changes', async () => {
  const a = await row({ CaseId: 'CASE-A' }); const b = await row({ CaseId: 'CASE-B' });
  await batch(a, 'P1', .2); await batch(b, 'P1', .2);
  api.postMaterialDocument = async payload => { const result = await originalPost(payload); return { ...result, Items: [...result.Items].reverse() }; };
  const result = await dc.executeDailyClose(date);
  assert.equal(result.Status, 'Posted');
  const allocations = await SELECT.from(entities.WasteAllocations).orderBy('CaseId');
  assert.equal(allocations[0].SAPMaterialDocumentItem, '000010');
  assert.equal(allocations[1].SAPMaterialDocumentItem, '000020');
  const used = new Set();
  const returned = [{ Material: 'POWDER', Batch: 'P1', CaseId: 'CASE-B', Quantity: .3, MaterialDocumentItem: '2' },
    { Material: 'POWDER', Batch: 'P1', CaseId: 'CASE-A', Quantity: .3, MaterialDocumentItem: '1' }];
  assert.equal(dc.matchWasteItem(allocations[0], 0, returned, used, 'YY1_CaseID_MMI').MaterialDocumentItem, '1');
  assert.equal(dc.matchWasteItem(allocations[1], 1, returned, used, 'YY1_CaseID_MMI').MaterialDocumentItem, '2');
});

test('a definite waste rejection retries the same close/key without reposting consumption', async () => {
  const a = await row(); await batch(a, 'P1', .5);
  let attempts = 0; const keys = [];
  api.postMaterialDocument = async payload => { keys.push(payload.IdempotencyKey); return ++attempts === 1
    ? { success: false, Message: 'Test business rejection' } : originalPost(payload); };
  const failed = await dc.executeDailyClose(date); assert.equal(failed.Status, 'Error');
  const retried = await dc.executeDailyClose(date); assert.equal(retried.Status, 'Posted');
  assert.equal(retried.DailyCloseId, failed.DailyCloseId); assert.equal(keys[0], keys[1]);
  assert.equal((await SELECT.from(entities.DailyCloses)).length, 1);
});

test('legacy posted daily waste is reused rather than posted again after this upgrade', async () => {
  const a = await row(); await batch(a, 'P1', .5);
  const id = randomUUID();
  await INSERT.into(entities.DailyCloses).entries({ ID: id, ServiceDate: date, DailyGroupKey: date, Version: 1,
    Status: 'Posted', WasteVials: .5, SAPMaterialDocument: '4900000999', SAPMaterialDocumentYear: '2026' });
  await INSERT.into(entities.WasteAllocations).entries({ ID: randomUUID(), DailyClose_ID: id, Request_ID: a.ID,
    CaseId: a.CaseId, Material: a.Material, Plant: a.Plant, StorageLocation: a.StorageLocation, Batch: 'P1',
    WasteVials: .5, Status: 'Posted', SAPMaterialDocument: '4900000999', SAPMaterialDocumentYear: '2026' });
  assert.equal((await dc.executeDailyClose(date)).SAPMaterialDocument, '4900000999');
  assert.equal(api.mock.byKey.size, 0);
});

test('manual block releases reservations, survives recalculation, and permits reallocation on unblock', async () => {
  await master('POWDER'); await stock('POWDER', 'P1', 1);
  const a = await row({ CaseId: 'CASE-A', Status: 'Ready', ActualMci: 80, Quantity: 80, PostingQuantity: .8 });
  const b = await row({ CaseId: 'CASE-B', Status: 'Blocked' }); await batch(a, 'P1', .8);
  assert.equal((await cc.setPostingBlock(a.ID, true)).Status, 'PostingBlocked');
  assert.equal((await SELECT.one.from(entities.ConsumptionRequests).where({ ID: b.ID })).Status, 'Ready');
  await cc.calculateRows([a.ID]);
  assert.equal((await cc.postSelected([a.ID]))[0].Status, 'PostingBlocked');
  assert.equal((await SELECT.from(entities.BatchAllocations).where({ Request_ID: a.ID, IsCurrent: true })).length, 0);
  const counts = await require('../srv/lib/case-sessions').counts(date, date); assert.equal(counts.TotalCases, 2);
  assert.equal((await cc.setPostingBlock(a.ID, false)).Status, 'Ready');
  assert.equal((await SELECT.one.from(entities.ConsumptionRequests).where({ ID: b.ID })).Status, 'Blocked');
});

test('automatic consumption posting skips manual holds and posts liquid waste despite blocked powder', async () => {
  await master('LIQUID', true); await stock('LIQUID', '261113-001', 1.001);
  const a = await row({ CaseId: 'LIQ-A', Status: 'Ready', Material: 'LIQUID', RISMaterialCode: 'LIQUID',
    MaterialClass: 'NuclearLiquid', NuclearModel: 'LiquidDaily' });
  const held = await row({ CaseId: 'LIQ-HOLD', Status: 'PostingBlocked', Material: 'LIQUID', RISMaterialCode: 'LIQUID',
    MaterialClass: 'NuclearLiquid', NuclearModel: 'LiquidDaily' });
  await row({ Status: 'Blocked' });
  const result = await cc.postSelected([a.ID]); assert.equal(result[0].Status, 'Posted');
  const values = await SELECT.from(entities.ConsumptionRequests).where({ ID: { in: [a.ID, held.ID] } });
  await cc.attachWasteDocuments(values);
  const posted = values.find(value => value.ID === a.ID);
  assert.equal(posted.WasteStatus, 'Posted'); assert(posted.WasteDocument);
  assert(!posted.WasteDocument.startsWith(posted.SAPMaterialDocument + '/'));
  assert.equal(values.find(value => value.ID === held.ID).Status, 'PostingBlocked');
  await assert.rejects(cc.setPostingBlock(held.ID, false), /daily waste close/);
});

test('posted and uncertain cases cannot be manually blocked', async () => {
  const posted = await row();
  await assert.rejects(cc.setPostingBlock(posted.ID, true), /confirmed SAP state/);
  const uncertain = await row({ Status: 'Blocked', ErrorMessage: 'SAP posting result is uncertain. Do not retry until SAP is checked.' });
  await assert.rejects(cc.setPostingBlock(uncertain.ID, true), /confirmed SAP state/);
});

test('an uncertain waste request remains blocked and is never automatically sent again', async () => {
  const a = await row(); await batch(a, 'P1', .5);
  let attempts = 0;
  api.postMaterialDocument = async () => { attempts++; throw new Error('Test transport timeout'); };
  assert.equal((await dc.executeDailyClose(date)).Status, 'Blocked');
  assert.equal((await dc.executeDailyClose(date)).Status, 'Blocked');
  assert.equal(attempts, 1);
});

test('NoWaste closes can be reopened on unblock without inventing an SAP reversal', async () => {
  const a = await row({ ActualMci: 100 }); await batch(a, 'P1', 1);
  const held = await row({ Status: 'PostingBlocked' });
  assert.equal((await dc.executeDailyClose(date)).Status, 'NoWaste');
  await dc.assertWasteGroupOpen(held);
  assert.equal((await SELECT.one.from(entities.DailyCloses)).Status, 'Reversed');
  assert.equal(api.mock.byKey.size, 0);
});

test('source updates preserve a manual posting hold and do not recreate its allocations', async () => {
  await master('POWDER'); await stock('POWDER', 'P1', 5);
  const a = await row({ Status: 'PostingBlocked', Version: 1 });
  await cc.receiveFromRis([{ CaseId: a.CaseId, SourceRecordId: a.SourceRecordId, Version: 2,
    ProcedureCode: a.ProcedureCode, RISMaterialCode: a.RISMaterialCode, ServiceDate: date,
    Hospital: 'S001', Modality: 'Z01', ActualMci: 75, Quantity: 75 }]);
  const updated = await SELECT.one.from(entities.ConsumptionRequests).where({ ID: a.ID });
  assert.equal(updated.Status, 'PostingBlocked'); assert.equal(Number(updated.Version), 2);
  assert.equal((await SELECT.from(entities.BatchAllocations).where({ Request_ID: a.ID, IsCurrent: true })).length, 0);
});

test('separate material/location groups use distinct waste keys and document references', async () => {
  const a = await row({ Material: 'POWDER-A' }); const b = await row({ Material: 'POWDER-B' });
  await batch(a, 'P1', .5); await batch(b, 'P1', .5);
  const sent = [];
  api.postMaterialDocument = async body => { sent.push(body); return originalPost(body); };
  assert.equal((await dc.executeDailyClose(date)).Status, 'Posted');
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].IdempotencyKey, sent[1].IdempotencyKey);
  assert.notEqual(sent[0].ExternalDocumentId, sent[1].ExternalDocumentId);
  const status = await dc.getNuclearPostingStatus(a.CaseId);
  assert.equal(status[0].WasteStatus, 'Posted'); assert(status[0].WasteDocument);
});

test('unblocking after a definite waste rejection invalidates stale shares for recomputation', async () => {
  const a = await row(); await batch(a, 'P1', .5);
  const held = await row({ Status: 'PostingBlocked' });
  api.postMaterialDocument = async () => ({ success: false, Message: 'Test rejection' });
  assert.equal((await dc.executeDailyClose(date)).Status, 'Error');
  await dc.assertWasteGroupOpen(held);
  assert.equal((await SELECT.one.from(entities.DailyCloses)).Status, 'Reversed');
  assert.equal((await SELECT.one.from(entities.WasteAllocations)).Status, 'Reversed');
});

test('ambiguous SAP lines never get assigned to a guessed Case ID', () => {
  const allocation = { CaseId: 'A', Material: 'P', Batch: 'B', WasteVials: .1 };
  const lines = [{ Material: 'P', Batch: 'B', QuantityInBaseUnit: .1, MaterialDocumentItem: '1' },
    { Material: 'P', Batch: 'B', QuantityInBaseUnit: .1, MaterialDocumentItem: '2' }];
  assert.equal(dc.matchWasteItem(allocation, 0, lines, new Set(), 'YY1_CaseID_MMI'), null);
});

test('waste retry stays hidden for unposted cases, completed waste, and uncertain SAP results', () => {
  for (const status of ['Ready', 'Blocked', 'PostingBlocked', 'Received', 'Error', 'Reversed'])
    assert.equal(caseFormatter.canRetryCaseWaste(status, 'NuclearLiquid', 'WastePending', '4900000001', '2026'), false);
  for (const wasteStatus of ['Posted', 'NoWaste', 'Blocked', 'Reversed', null, undefined])
    assert.equal(caseFormatter.canRetryCaseWaste('Posted', 'NuclearLiquid', wasteStatus, '4900000001', '2026'), false);
  assert.equal(caseFormatter.canRetryCaseWaste('Posted', 'Normal', 'Error', '4900000001', '2026'), false);
  assert.equal(caseFormatter.canRetryCaseWaste('Posted', 'NuclearLiquid', 'Error', null, '2026'), false);
  assert.equal(caseFormatter.canRetryCaseWaste('Posted', 'NuclearLiquid', 'Error', '4900000001', null), false);
});

test('waste retry is available for posted nuclear cases with pending or definitely failed waste', () => {
  for (const materialClass of ['NuclearLiquid', 'NuclearPowder'])
    for (const wasteStatus of ['WastePending', 'Error', 'Incomplete'])
      assert.equal(caseFormatter.canRetryCaseWaste('Posted', materialClass, wasteStatus, '4900000001', '2026'), true);
  assert.equal(caseFormatter.num3(null), '');
  assert.equal(caseFormatter.num3(0), '0.000');
});

test('uncertain cancellation recovers its audited document after the active case reference is gone', async () => {
  const sessionId = randomUUID();
  const request = await row({ Status: 'Ready', SAPMaterialDocument: null, SAPMaterialDocumentYear: null });
  await INSERT.into(entities.ConsumptionSessions).entries({
    ID: sessionId, SessionNo: 'CS-TEST', DateFrom: date, DateTo: date
  });
  await INSERT.into(entities.CasePostingHistory).entries({
    ID: randomUUID(), Request_ID: request.ID, PostingVersion: 1, Scenario: 'NuclearConsumption',
    OriginalDocument: '4900000999', OriginalDocumentYear: '2026', OriginalDocumentItem: '1',
    OriginalPostingDate: date, Status: 'Posted'
  });
  await INSERT.into(entities.DocumentCancellations).entries({
    ID: randomUUID(), Session_ID: sessionId, Scope: 'Primary',
    OriginalDocument: '4900000999', OriginalDocumentYear: '2026',
    OriginalPostingDate: date, Status: 'Uncertain'
  });
  const oldDate = api.getMaterialDocumentPostingDate;
  const oldCancel = api.cancelMaterialDocument;
  let cancellationCalls = 0;
  api.getMaterialDocumentPostingDate = async () => { throw new Error('SAP temporarily unavailable'); };
  api.cancelMaterialDocument = async () => { cancellationCalls++; throw new Error('must not repeat cancellation'); };
  try {
    const result = await require('../srv/lib/case-sessions').cancelSession({
      data: { ID: sessionId },
      reject: (code, message) => { throw new Error(`${code}: ${message}`); }
    });
    assert.equal(result.Status, 'Cancellation Uncertain');
    assert.equal(result.TotalDocuments, 1);
    assert.match(result.Message, /4900000999\/2026/);
    assert.equal(cancellationCalls, 0);
  } finally {
    api.getMaterialDocumentPostingDate = oldDate;
    api.cancelMaterialDocument = oldCancel;
  }
});

test('uncertain cancellation without an audited link reports the missing reference without sending SAP cancellation', async () => {
  const sessionId = randomUUID();
  await INSERT.into(entities.ConsumptionSessions).entries({
    ID: sessionId, SessionNo: 'CS-ORPHAN', DateFrom: date, DateTo: date
  });
  await INSERT.into(entities.DocumentCancellations).entries({
    ID: randomUUID(), Session_ID: sessionId, Scope: 'Primary',
    OriginalDocument: '4900000998', OriginalDocumentYear: '2026', Status: 'Uncertain'
  });
  const result = await require('../srv/lib/case-sessions').cancelSession({
    data: { ID: sessionId },
    reject: (code, message) => { throw new Error(`${code}: ${message}`); }
  });
  assert.equal(result.Status, 'Cancellation Uncertain');
  assert.match(result.Message, /without a verified case posting history/);
  assert.match(result.Message, /No cancellation was sent/);
});

test('audited uncertain cancellation verifies an existing SAP reversal without resending cancellation', async () => {
  const sessionId = randomUUID();
  const request = await row({ Status: 'Ready', SAPMaterialDocument: null, SAPMaterialDocumentYear: null });
  await INSERT.into(entities.ConsumptionSessions).entries({
    ID: sessionId, SessionNo: 'CS-RECONCILE', DateFrom: date, DateTo: date
  });
  await INSERT.into(entities.CasePostingHistory).entries({
    ID: randomUUID(), Request_ID: request.ID, PostingVersion: 1, Scenario: 'NuclearConsumption',
    OriginalDocument: '4900000999', OriginalDocumentYear: '2026', OriginalDocumentItem: '1',
    OriginalPostingDate: date, Status: 'Posted'
  });
  await INSERT.into(entities.DocumentCancellations).entries({
    ID: randomUUID(), Session_ID: sessionId, Scope: 'Primary',
    OriginalDocument: '4900000999', OriginalDocumentYear: '2026',
    OriginalPostingDate: date, Status: 'Uncertain'
  });
  const original = {
    MaterialDocument: '4900000999', MaterialDocumentYear: '2026', MaterialDocumentItem: '1',
    Material: request.Material, Plant: request.Plant, StorageLocation: request.StorageLocation,
    Batch: 'B1', QuantityInBaseUnit: '.5', CaseId: request.CaseId,
    GoodsMovementIsCancelled: true, PostingDate: date,
    ReversalDocument: '4900001888', ReversalDocumentYear: '2026',
    ReversalDocumentItem: '1', ReversalPostingDate: date
  };
  const reversal = { ...original, MaterialDocument: '4900001888', GoodsMovementIsCancelled: false };
  const oldMethods = {
    getMaterialDocumentPostingDate: api.getMaterialDocumentPostingDate,
    findDocumentItems: api.findDocumentItems,
    listMaterialDocumentItems: api.listMaterialDocumentItems,
    cancelMaterialDocument: api.cancelMaterialDocument
  };
  let cancellationCalls = 0;
  api.getMaterialDocumentPostingDate = async () => date;
  api.findDocumentItems = async document => document === '4900000999' ? [original] : [reversal];
  api.listMaterialDocumentItems = async () => [original];
  api.cancelMaterialDocument = async () => { cancellationCalls++; throw new Error('duplicate cancellation'); };
  try {
    const result = await require('../srv/lib/case-sessions').cancelSession({
      data: { ID: sessionId },
      reject: (code, message) => { throw new Error(`${code}: ${message}`); }
    });
    assert.equal(result.Status, 'Cancelled');
    assert.equal(result.CancelledDocuments, 1);
    assert.equal(cancellationCalls, 0);
    const audit = await SELECT.one.from(entities.DocumentCancellations).where({ Session_ID: sessionId });
    assert.equal(audit.ReversalDocument, '4900001888');
  } finally {
    Object.assign(api, oldMethods);
  }
});
