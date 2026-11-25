'use strict';
/**
 * One-off maintenance task: release cases that were blocked as "uncertain POST" after
 * it was verified in S/4 that no material document was created for them.
 * Run on CF:  cf run-task AL_Takassusi_Medical_MM-srv --command "node srv/release-blocked.js" --name release-blocked
 */
const cds = require('@sap/cds');
const { SELECT, UPDATE } = cds.ql;

(async () => {
  cds.model = cds.compile.for.nodejs(await cds.load('*'));
  await cds.connect.to('db');
  const { ConsumptionRequests } = cds.entities('aaml.mc');
  const where = "Status = 'Blocked' and ErrorMessage like 'No daily material document was found by Case ID%'";
  const rows = await SELECT.from(ConsumptionRequests).columns('CaseId', 'ServiceDate').where(where);
  console.log(`[release-blocked] matching rows: ${rows.length}`, rows.map(row => row.CaseId).join(', '));
  if (rows.length) {
    const updated = await UPDATE(ConsumptionRequests)
      .set({ Status: 'Received', ErrorMessage: null, IdempotencyKey: null })
      .where(where);
    console.log(`[release-blocked] released: ${updated}`);
  }
  process.exit(0);
})().catch(error => { console.error('[release-blocked] failed', error); process.exit(1); });