'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Exercise the actual recovery function with in-memory SAP responses only.
const source = fs.readFileSync(path.join(__dirname, '../srv/lib/daily-close.js'), 'utf8');
function extractFunction(name) {
  const pattern = new RegExp(`^(?:async )?function ${name}\\([^\\n]*[\\s\\S]*?^}`, 'm');
  const match = source.match(pattern);
  if (!match) throw new Error(`Function ${name} was not found in daily-close.js`);
  return match[0];
}
const recover = new Function('cfg', `${extractFunction('wasteQuantityMatches')}\n${extractFunction('recoverExistingWastePost')}\nreturn recoverExistingWastePost;`)(
  () => ({ s4: { goodsIssueCaseLookupField: 'YY1_CaseID_MMI' } })
);
const close = { ServiceDate: '2026-12-04' };
const base = { Material: '5000000028', Plant: '1100', StorageLocation: 'KFNM' };
const allocations = [
  { ...base, ID: 'a', CaseId: '261204-811', Batch: '261210-924', WasteVials: .2 },
  { ...base, ID: 'b', CaseId: '261204-812', Batch: '261210-924', WasteVials: .2 },
  { ...base, ID: 'c', CaseId: '261204-944', Batch: '261204-914', WasteVials: .5 }
];
const item = { ...base, YY1_CaseID_MMI: '261204-944', Batch: '261204-914',
  QuantityInBaseUnit: '.500', DebitCreditCode: 'H', GoodsMovementIsCancelled: false,
  MaterialDocumentItem: '6' };
function sap(header, items = [item]) {
  return {
    findResultsByCaseIds: async () => new Map([['261204-944', { Documents: [{
      MaterialDocument: '4900000644', MaterialDocumentYear: '2026', Items: items
    }] }]]),
    getMaterialDocumentHeaderText: async () => header
  };
}
test('a matching consumption line is never recovered as waste', async () => {
  const result = await recover(close, allocations, sap('AAML NM Consumption 2026-'));
  assert.equal(result.kind, 'not-found');
});
test('a partial waste match remains blocked', async () => {
  const result = await recover(close, allocations, sap('AAML NM Waste 2026-12-04'));
  assert.equal(result.kind, 'blocked');
  assert.match(result.message, /only part/);
});
test('an unrecognized header remains blocked', async () => {
  const result = await recover(close, allocations, sap('Unknown'));
  assert.equal(result.kind, 'blocked');
  assert.match(result.message, /header does not identify/);
});
