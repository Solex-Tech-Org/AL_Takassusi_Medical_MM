'use strict';
const cds = require('@sap/cds');
const { SELECT, INSERT, UPDATE, DELETE } = cds.ql;
const { getS4Api, NotConfiguredError } = require('../../common/integration/s4-material-api');
const postingHistory = require('./case-posting-history');

const E = () => cds.entities('aaml.mc');
const OPEN = ['Received', 'Ready', 'Blocked', 'PostingBlocked', 'NeedsCorrection'];
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const ID_CHUNK_SIZE = 500;
const activeSessionCancellations = new Set();

async function selectByIds(entity, column, ids) {
  const rows = [];
  for (let offset = 0; offset < ids.length; offset += ID_CHUNK_SIZE) {
    rows.push(...await SELECT.from(entity).where({ [column]: { in: ids.slice(offset, offset + ID_CHUNK_SIZE) } }));
  }
  return rows;
}

async function deleteByIds(entity, column, ids) {
  for (let offset = 0; offset < ids.length; offset += ID_CHUNK_SIZE) {
    await DELETE.from(entity).where({ [column]: { in: ids.slice(offset, offset + ID_CHUNK_SIZE) } });
  }
}

/** إجمالي / الترحيلات النشطة / الحالات المتاحة للترحيل لفترة معيّنة. */
async function counts(dateFrom, dateTo) {
  const { ConsumptionRequests } = E();
  const rows = await SELECT.from(ConsumptionRequests).columns('Status', 'count(*) as n')
    .where({ ServiceDate: { between: dateFrom, and: dateTo }, Status: { in: [...OPEN, 'Posted', 'Reversed'] } })
    .groupBy('Status');
  const by = Object.fromEntries(rows.map(r => [r.Status, Number(r.n)]));
  // A reversed request no longer has an active SAP posting. Keep it in the
  // transaction total and return it to Remaining so it can be reposted.
  const posted = by.Posted || 0;
  const remaining = OPEN.reduce((a, s) => a + (by[s] || 0), 0) + (by.Reversed || 0);
  return { TotalCases: posted + remaining, PostedCases: posted, RemainingCases: remaining,
    SessionStatus: remaining > 0 ? 'Open' : 'Completed' };
}

const documentKey = (document, year) => `${String(year || '').trim()}|${String(document || '').trim()}`;
/** Collect unique primary and daily-waste documents belonging to one date-range transaction. */
async function sessionDocuments(session) {
  const { ConsumptionRequests, BatchAllocations, DailyCloses, WasteAllocations } = E();
  const rows = await SELECT.from(ConsumptionRequests)
    .where({ ServiceDate: { between: session.DateFrom, and: session.DateTo } });
  const requestIds = rows.map(row => row.ID);
  const rowsById = new Map(rows.map(row => [row.ID, row]));
  const allocations = [];
  for (let offset = 0; offset < requestIds.length; offset += ID_CHUNK_SIZE) {
    allocations.push(...await SELECT.from(BatchAllocations)
      .where({ Request_ID: { in: requestIds.slice(offset, offset + ID_CHUNK_SIZE) } }));
  }
  const closes = await SELECT.from(DailyCloses)
    .where({ ServiceDate: { between: session.DateFrom, and: session.DateTo } });
  const closeIds = closes.map(close => close.ID);
  const closesById = new Map(closes.map(close => [close.ID, close]));
  const wasteAllocations = closeIds.length
    ? await selectByIds(WasteAllocations, 'DailyClose_ID', closeIds)
    : [];
  const documents = new Map();
  const add = (source, document, year, postingDate, scenario, caseIds = []) => {
    if (!document || !year) return;
    const key = documentKey(document, year);
    const current = documents.get(key) || {
      key, document: String(document), year: String(year), postingDate: postingDate || null,
      scope: source, scenario, requestIds: new Set(), closeIds: new Set(), caseIds: new Set()
    };
    if (current.scope !== source) throw new Error(`SAP document ${document}/${year} is linked to conflicting Case Consumption posting scopes.`);
    if (current.scenario && scenario && current.scenario !== scenario) {
      throw new Error(`SAP document ${document}/${year} is linked to conflicting Case Consumption posting scenarios.`);
    }
    if (current.postingDate && postingDate && String(current.postingDate).slice(0, 10) !== String(postingDate).slice(0, 10)) {
      throw new Error(`SAP document ${document}/${year} has conflicting stored posting dates.`);
    }
    current.postingDate ||= postingDate || null;
    if (!current.scenario) current.scenario = scenario;
    caseIds.filter(Boolean).forEach(caseId => current.caseIds.add(String(caseId).trim()));
    documents.set(key, current);
    return current;
  };

  for (const row of rows) {
    if (!['Posted', 'Reversed'].includes(row.Status) || !row.SAPMaterialDocument || !row.SAPMaterialDocumentYear) continue;
    const doc = add('Primary', row.SAPMaterialDocument, row.SAPMaterialDocumentYear,
      row.SAPPostingDate || null, row.PostingScenario || 'Normal', [row.CaseId]);
    doc?.requestIds.add(row.ID);
  }
  for (const allocation of allocations) {
    if (!allocation.SAPMaterialDocument || !allocation.SAPMaterialDocumentYear) continue;
    if (allocation.IsCurrent === false) continue;
    const parent = rowsById.get(allocation.Request_ID);
    if (!parent || !['Posted', 'Reversed'].includes(parent.Status)) continue;
    const doc = add('Primary', allocation.SAPMaterialDocument, allocation.SAPMaterialDocumentYear,
      parent.SAPPostingDate || null, parent.PostingScenario || 'Normal', [parent.CaseId]);
    doc?.requestIds.add(parent.ID);
  }
  for (const close of closes) {
    if (!['Posted', 'Reversed'].includes(close.Status) || !close.SAPMaterialDocument || !close.SAPMaterialDocumentYear) continue;
    const doc = add('Waste', close.SAPMaterialDocument, close.SAPMaterialDocumentYear,
      close.SAPPostingDate || null, 'NuclearWaste');
    doc?.closeIds.add(close.ID);
  }
  for (const allocation of wasteAllocations) {
    if (!['Posted', 'Reversed'].includes(allocation.Status) || !allocation.SAPMaterialDocument || !allocation.SAPMaterialDocumentYear) continue;
    const close = closesById.get(allocation.DailyClose_ID);
    const doc = add('Waste', allocation.SAPMaterialDocument, allocation.SAPMaterialDocumentYear,
      close?.SAPPostingDate || null, 'NuclearWaste', [allocation.CaseId]);
    doc?.closeIds.add(allocation.DailyClose_ID);
  }

  // Waste documents must be cancelled before their primary consumption documents.
  return [...documents.values()].sort((a, b) => (a.scope === b.scope ? a.document.localeCompare(b.document) : a.scope === 'Waste' ? -1 : 1));
}

async function cancellationSummary(session) {
  const { DocumentCancellations, ConsumptionRequests, CasePostingHistory, DailyCloses, WasteAllocations } = E();
  const docs = await sessionDocuments(session);
  const records = await SELECT.from(DocumentCancellations);
  const byKey = new Map(records.map(record => [documentKey(record.OriginalDocument, record.OriginalDocumentYear), record]));
  const states = docs.map(doc => ({ ...doc, cancellation: byKey.get(doc.key) || null }));
  // An uncertain cancellation can outlive the active references on case rows.
  // Recover only documents backed by this transaction's persisted posting audit;
  // this path is read-only against SAP and cannot create another cancellation.
  const known = new Set(states.map(doc => doc.key));
  const missing = records.filter(record => record.Session_ID === session.ID && record.Status === 'Uncertain'
    && !known.has(documentKey(record.OriginalDocument, record.OriginalDocumentYear)));
  if (missing.length) {
    const requests = await SELECT.from(ConsumptionRequests).columns('ID', 'CaseId')
      .where({ ServiceDate: { between: session.DateFrom, and: session.DateTo } });
    const requestById = new Map(requests.map(row => [row.ID, row]));
    const history = requests.length ? await selectByIds(CasePostingHistory, 'Request_ID', requests.map(row => row.ID)) : [];
    const closes = await SELECT.from(DailyCloses).columns('ID')
      .where({ ServiceDate: { between: session.DateFrom, and: session.DateTo } });
    const waste = closes.length ? await selectByIds(WasteAllocations, 'DailyClose_ID', closes.map(row => row.ID)) : [];
    for (const record of missing) {
      const key = documentKey(record.OriginalDocument, record.OriginalDocumentYear);
      const requestHistory = history.filter(row => documentKey(row.OriginalDocument, row.OriginalDocumentYear) === key);
      const wasteHistory = waste.filter(row => documentKey(row.SAPMaterialDocument, row.SAPMaterialDocumentYear) === key);
      if (record.Scope === 'Primary' && !requestHistory.length) continue;
      if (record.Scope === 'Waste' && !wasteHistory.length) continue;
      const requestIds = new Set(requestHistory.map(row => row.Request_ID).filter(Boolean));
      states.push({
        key, document: String(record.OriginalDocument), year: String(record.OriginalDocumentYear),
        postingDate: record.OriginalPostingDate || null, scope: record.Scope,
        scenario: record.Scope === 'Waste' ? 'NuclearWaste' : requestHistory[0]?.Scenario || 'Normal',
        requestIds, closeIds: new Set(wasteHistory.map(row => row.DailyClose_ID).filter(Boolean)),
        caseIds: new Set([
          ...[...requestIds].map(id => requestById.get(id)?.CaseId),
          ...wasteHistory.map(row => row.CaseId)
        ].filter(Boolean).map(id => String(id).trim())),
        cancellation: record
      });
    }
  }
  return summarizeDocumentStates(states);
}

function summarizeDocumentStates(states) {
  const cancelled = states.filter(doc => doc.cancellation?.Status === 'Cancelled').length;
  const pending = states.filter(doc => !doc.cancellation || doc.cancellation.Status === 'Failed').length;
  const uncertain = states.some(doc => doc.cancellation?.Status === 'Uncertain');
  const failed = states.filter(doc => ['Failed', 'Blocked', 'Uncertain'].includes(doc.cancellation?.Status)).length;
  let status = null;
  if (states.length && cancelled === states.length) status = 'Cancelled';
  else if (states.some(doc => doc.cancellation?.Status === 'Processing')) status = 'Cancellation Processing';
  else if (states.some(doc => doc.cancellation?.Status === 'Uncertain')) status = 'Cancellation Uncertain';
  else if (cancelled > 0) status = 'Partially Cancelled';
  else if (failed > 0) status = 'Cancellation Failed';
  return {
    documents: states,
    CancellableDocuments: pending,
    // An uncertain cancellation can only run the safe SAP reconciliation path.
    CanCancel: pending > 0 || uncertain,
    Status: status
  };
}

/** after READ CaseSessions: بيملي الحقول المحسوبة. */
async function fillCounts(result) {
  const list = Array.isArray(result) ? result : result ? [result] : [];
  await Promise.all(list.map(async s => {
    if (!s.DateFrom || !s.DateTo) return;
    const { ConsumptionRequests, DocumentCancellations } = E();
    const [requests, history] = await Promise.all([
      SELECT.from(ConsumptionRequests).columns('ID', 'Status', 'PostingVersion')
        .where({ ServiceDate: { between: s.DateFrom, and: s.DateTo } }),
      SELECT.from(DocumentCancellations).where({ Session_ID: s.ID })
    ]);
    // Recover an interrupted local sync after SAP confirmed cancellation. This
    // is safe and idempotent: a case only reopens when every linked SAP document
    // has a persisted Cancelled record. It also lets a later list refresh repair
    // cases left Posted by an earlier runtime/schema error.
    if (history.length && requests.some(row => ['Posted', 'Reversed'].includes(row.Status))) {
      try {
        const consumption = require('./case-consumption');
        const reopened = await consumption.reopenCancelledRows(requests.map(row => row.ID));
        if (reopened.length) await consumption.calculateRows(reopened);
      } catch {
        // Keep the list readable; the cancellation action returns the detailed
        // synchronization warning and the next refresh can retry reconciliation.
      }
    }
    Object.assign(s, await counts(s.DateFrom, s.DateTo));
    let cancellation;
    try {
      cancellation = await cancellationSummary(s);
    } catch (error) {
      // Keep the session list readable, but block cancellation until conflicting
      // references to a SAP document have been reconciled.
      console.error(`[CaseSessions] Cancellation references need review for ${s.SessionNo || s.ID}:`, error.message);
      s.CancellableDocuments = 0;
      s.CanCancel = false;
      s.SessionStatus = 'Cancellation Review Required';
      return;
    }
    const refreshedRequests = await SELECT.from(ConsumptionRequests).columns('Status', 'PostingVersion')
      .where({ ServiceDate: { between: s.DateFrom, and: s.DateTo } });
    const hasRepostedDocuments = refreshedRequests.some(row => row.Status === 'Posted' && Number(row.PostingVersion || 1) > 1);
    if (!hasRepostedDocuments && history.length) {
      const states = new Map(cancellation.documents.map(doc => [doc.key, doc]));
      for (const record of history) {
        const key = documentKey(record.OriginalDocument, record.OriginalDocumentYear);
        if (!states.has(key)) states.set(key, {
          key, document: String(record.OriginalDocument || ''), year: String(record.OriginalDocumentYear || ''),
          postingDate: record.OriginalPostingDate || null, scope: record.Scope || 'Primary',
          scenario: record.Scope === 'Waste' ? 'NuclearWaste' : null,
          requestIds: new Set(), closeIds: new Set(), caseIds: new Set(), cancellation: record
        });
      }
      cancellation = summarizeDocumentStates([...states.values()]);
    }
    s.CancellableDocuments = cancellation.CancellableDocuments;
    s.CanCancel = cancellation.CanCancel;
    if (cancellation.Status) s.SessionStatus = cancellation.Status;
  }));
}

function cancellationCaseField() {
  return String(cds.env.aaml?.s4?.goodsIssueCaseLookupField || 'YY1_CaseID_MMI').trim();
}

function assertDocumentBelongsToSession(doc, items, sessionCaseIds) {
  if (!Array.isArray(items) || !items.length) {
    throw Object.assign(new Error(`SAP returned no active items for document ${doc.document}/${doc.year}; the header was not cancelled.`), { cancellationBlocked: true });
  }
  const activeItems = items.filter(item => !isCancelledSapItem(item.GoodsMovementIsCancelled));
  if (!activeItems.length) return;
  const field = cancellationCaseField();
  const ids = activeItems.map(item => String(item.CaseId || item[field] || '').trim());
  if (ids.some(caseId => !caseId)) {
    throw Object.assign(new Error(`Cannot verify all active items in SAP document ${doc.document}/${doc.year} against this transaction; the header was not cancelled.`), { cancellationBlocked: true });
  }
  const outside = [...new Set(ids.filter(caseId => !sessionCaseIds.has(caseId)))];
  if (outside.length) {
    throw Object.assign(new Error(`SAP document ${doc.document}/${doc.year} also contains case(s) outside this transaction (${outside.join(', ')}); header cancellation was blocked to protect those postings.`), { cancellationBlocked: true });
  }
  const unlinked = [...new Set(ids.filter(caseId => !doc.caseIds.has(caseId)))];
  if (unlinked.length) {
    throw Object.assign(new Error(`SAP document ${doc.document}/${doc.year} contains case(s) not linked to this transaction's stored postings (${unlinked.join(', ')}); header cancellation was blocked until the references are reconciled.`), { cancellationBlocked: true });
  }
}

const isCancelledSapItem = value => value === true || value === 'true' || value === 'X' || value === 'x' || value === 1 || value === '1';

async function upsertDocumentCancellation(existing, values) {
  const { DocumentCancellations } = E();
  if (existing?.ID) {
    await UPDATE(DocumentCancellations, existing.ID).with(values);
    return existing.ID;
  }
  const ID = cds.utils.uuid();
  await INSERT.into(DocumentCancellations).entries({ ID, ...values });
  return ID;
}

async function resolveReversalPostingDate(s4, document, year, scenario, knownDate) {
  if (knownDate) return String(knownDate).slice(0, 10);
  if (!document || !year) return null;
  try {
    return await s4.getMaterialDocumentPostingDate(document, year, scenario) || null;
  } catch {
    // SAP's cancellation response may omit the reversal date; keep the confirmed
    // cancellation and leave the date blank if the reversal header is unavailable.
    return null;
  }
}

async function hydrateReversalPostingDates(documents, s4 = getS4Api()) {
  const { DocumentCancellations } = E();
  for (const doc of documents) {
    const record = doc.cancellation;
    if (record?.Status !== 'Cancelled' || !record.ReversalDocument || !record.ReversalDocumentYear
        || record.ReversalPostingDate) continue;
    const reversalPostingDate = await resolveReversalPostingDate(
      s4, record.ReversalDocument, record.ReversalDocumentYear, doc.scenario
    );
    if (!reversalPostingDate) continue;
    await UPDATE(DocumentCancellations, record.ID).with({ ReversalPostingDate: reversalPostingDate });
    if (doc.scope === 'Primary') {
      await postingHistory.markDocumentReversed({
        document: doc.document, year: doc.year,
        originalPostingDate: record.OriginalPostingDate,
        reversalDocument: record.ReversalDocument,
        reversalYear: record.ReversalDocumentYear,
        reversalPostingDate
      });
    }
    doc.cancellation = { ...record, ReversalPostingDate: reversalPostingDate };
  }
}

async function updateCancelledSource(doc, cancellationId) {
  const { BatchAllocations, DailyCloses, WasteAllocations } = E();
  if (doc.scope === 'Primary') {
    const requestIds = [...doc.requestIds];
    if (requestIds.length) await UPDATE(BatchAllocations).set({ IsCurrent: false }).where({
      Request_ID: { in: requestIds },
      SAPMaterialDocument: doc.document,
      SAPMaterialDocumentYear: doc.year
    });
  } else {
    for (const closeId of doc.closeIds) {
      await UPDATE(DailyCloses, closeId).with({ Status: 'Reversed' });
      await UPDATE(WasteAllocations).set({ Status: 'Reversed' }).where({ DailyClose_ID: closeId });
    }
  }
  return { cancellationId, requestIds: doc.scope === 'Primary' ? [...doc.requestIds] : [] };
}

async function synchronizeCancelledDocument(doc, cancellationId, originalPostingDate, reversalDocument, reversalYear, reversalPostingDate) {
  const results = await Promise.allSettled([
    updateCancelledSource(doc, cancellationId),
    doc.scope === 'Primary'
      ? postingHistory.markDocumentReversed({
        document: doc.document, year: doc.year,
        originalPostingDate, reversalDocument, reversalYear, reversalPostingDate
      })
      : Promise.resolve(0)
  ]);
  const failures = results.filter(result => result.status === 'rejected')
    .map(result => String(result.reason?.message || result.reason));
  if (failures.length) throw new Error(failures.join('; '));
}

function sapItemIsCancelled(value) {
  return value === true || value === 'true' || value === 'X' || value === 'x' || value === 1 || value === '1';
}

function cancellationItemMatches(original, reversal) {
  return String(original.Material || '').trim() === String(reversal.Material || '').trim()
    && (!original.Batch || String(original.Batch || '').trim() === String(reversal.Batch || '').trim())
    && String(original.Plant || '').trim() === String(reversal.Plant || '').trim()
    && String(original.StorageLocation || '').trim() === String(reversal.StorageLocation || '').trim()
    && (original.QuantityInBaseUnit == null || !Number.isFinite(Number(reversal.QuantityInBaseUnit))
      || Math.abs(Math.abs(Number(original.QuantityInBaseUnit)) - Math.abs(Number(reversal.QuantityInBaseUnit))) < 0.0005);
}

/** Persist original-to-reversal item links for a successful header cancellation. */
async function recordHeaderCaseItemCancellations(doc, originalItems, reversalItems, originalPostingDate,
  reversalDocument, reversalYear, reversalPostingDate, reason = null) {
  if (doc.scope !== 'Primary') return;
  const { ConsumptionRequests, BatchAllocations, CaseItemCancellations } = E();
  const requestIds = [...doc.requestIds];
  if (!requestIds.length) throw new Error(`No case rows are linked to SAP document ${doc.document}/${doc.year}.`);
  const [requests, allocations] = await Promise.all([
    SELECT.from(ConsumptionRequests).where({ ID: { in: requestIds } }),
    SELECT.from(BatchAllocations).where({ Request_ID: { in: requestIds } })
  ]);
  const caseField = String(cds.env.aaml?.s4?.goodsIssueCaseLookupField || 'YY1_CaseID_MMI').trim();
  const usedReversalItems = new Set();
  const entries = [];
  for (const original of originalItems) {
    const originalItem = String(original.MaterialDocumentItem || '').trim();
    if (!originalItem) throw new Error(`SAP document ${doc.document}/${doc.year} contains an item without an item number.`);
    const requestMatches = new Set();
    for (const allocation of allocations) {
      if (String(allocation.SAPMaterialDocument || '') === String(doc.document)
        && String(allocation.SAPMaterialDocumentYear || '') === String(doc.year)
        && String(allocation.SAPMaterialDocumentItem || '').trim() === originalItem)
        requestMatches.add(String(allocation.Request_ID));
    }
    for (const request of requests) {
      if (String(request.SAPMaterialDocument || '') === String(doc.document)
        && String(request.SAPMaterialDocumentYear || '') === String(doc.year)
        && String(request.SAPMaterialDocumentItem || '').trim() === originalItem)
        requestMatches.add(String(request.ID));
    }
    const caseId = String(original.CaseId || original[caseField] || '').trim();
    if (!requestMatches.size && caseId) {
      for (const request of requests) if (String(request.CaseId || '').trim() === caseId) requestMatches.add(String(request.ID));
    }
    if (requestMatches.size !== 1) {
      throw new Error(`SAP item ${doc.document}/${doc.year}/${originalItem} cannot be linked to exactly one case row for audit.`);
    }
    const request = requests.find(row => String(row.ID) === [...requestMatches][0]);
    const candidates = reversalItems.filter(item => !usedReversalItems.has(String(item.MaterialDocumentItem || '').trim())
      && cancellationItemMatches(original, item)
      && (!caseId || !String(item.CaseId || item[caseField] || '').trim()
        || String(item.CaseId || item[caseField]).trim() === caseId));
    if (candidates.length !== 1) {
      throw new Error(`SAP reversal item for ${doc.document}/${doc.year}/${originalItem} could not be uniquely matched.`);
    }
    const reversalItem = String(candidates[0].MaterialDocumentItem || '').trim();
    if (!reversalItem) throw new Error(`SAP reversal item number is missing for ${doc.document}/${doc.year}/${originalItem}.`);
    usedReversalItems.add(reversalItem);
    entries.push({
      Request_ID: request.ID, PostingVersion: Number(request.PostingVersion || 1),
      OriginalDocument: String(doc.document), OriginalDocumentYear: String(doc.year), OriginalDocumentItem: originalItem,
      OriginalPostingDate: originalPostingDate, ReversalDocument: String(reversalDocument),
      ReversalDocumentYear: String(reversalYear), ReversalDocumentItem: reversalItem,
      ReversalPostingDate: reversalPostingDate, Status: 'Cancelled',
      Reason: reason ? String(reason).trim().slice(0, 255) : null,
      Message: 'Cancelled with the SAP material-document header operation.'
    });
  }
  if (!entries.length || usedReversalItems.size !== reversalItems.length) {
    throw new Error(`SAP reversal items for document ${doc.document}/${doc.year} do not match the original item set.`);
  }
  for (const values of entries) {
    const existing = await SELECT.one.from(CaseItemCancellations).where({
      Request_ID: values.Request_ID, PostingVersion: values.PostingVersion,
      OriginalDocument: values.OriginalDocument, OriginalDocumentYear: values.OriginalDocumentYear,
      OriginalDocumentItem: values.OriginalDocumentItem
    });
    if (existing) await UPDATE(CaseItemCancellations, existing.ID).with(values);
    else await INSERT.into(CaseItemCancellations).entries({ ID: cds.utils.uuid(), ...values });
  }
}

/** Recover a header reversal that SAP completed before the app saved its references. */
async function resolveExistingDocumentReversal(s4, doc, originalItems) {
  if (typeof s4.listMaterialDocumentItems !== 'function' || !originalItems.length) return null;
  const normalize = value => String(value || '').trim().replace(/^0+(?=\d)/, '');
  const rows = await s4.listMaterialDocumentItems({
    documentReferences: [{ MaterialDocument: doc.document, MaterialDocumentYear: doc.year }],
    plant: '', material: '', movementType: ''
  });
  const references = new Map();
  for (const original of originalItems) {
    const originalItem = String(original.MaterialDocumentItem || '').trim();
    const match = (rows || []).find(row =>
      String(row.MaterialDocumentYear || '').trim() === String(doc.year).trim()
      && normalize(row.MaterialDocument) === normalize(doc.document)
      && normalize(row.MaterialDocumentItem) === normalize(originalItem)
      && isCancelledSapItem(row.GoodsMovementIsCancelled));
    if (!match || !match.ReversalDocument || !/^\d{4}$/.test(String(match.ReversalDocumentYear || '').trim())
      || !match.ReversalDocumentItem || !match.ReversalPostingDate
      || !/^\d{4}-\d{2}-\d{2}$/.test(String(match.PostingDate || ''))) return null;
    references.set(originalItem, match);
  }
  if (references.size !== originalItems.length) return null;

  const reversalKeys = new Set([...references.values()].map(row =>
    `${String(row.ReversalDocumentYear).trim()}|${String(row.ReversalDocument).trim()}`));
  if (reversalKeys.size !== 1) return null;
  const [reversalYear, reversalDocument] = [...reversalKeys][0].split('|');
  const reversalPostingDates = new Set([...references.values()].map(row => String(row.ReversalPostingDate).slice(0, 10)));
  const originalPostingDates = new Set([...references.values()].map(row => String(row.PostingDate).slice(0, 10)));
  if (reversalPostingDates.size !== 1 || originalPostingDates.size !== 1) return null;

  const reversalItems = await s4.findDocumentItems(reversalDocument, reversalYear, doc.scenario, true);
  if (!reversalItems.length || reversalItems.length !== originalItems.length) return null;
  const reversalByNumber = new Map(reversalItems.map(item => [normalize(item.MaterialDocumentItem), item]));
  for (const original of originalItems) {
    const reference = references.get(String(original.MaterialDocumentItem || '').trim());
    const reversal = reversalByNumber.get(normalize(reference?.ReversalDocumentItem));
    if (!reversal || !cancellationItemMatches(original, reversal)) return null;
  }

  return {
    reversalDocument, reversalYear,
    reversalPostingDate: [...reversalPostingDates][0],
    originalPostingDate: [...originalPostingDates][0],
    reversalItems
  };
}

/** Cancel each unique SAP document for a Case Consumption transaction at header level. */
async function cancelSessionInternal(req) {
  const reject = (status, message) => req.reject(status, message);
  const ID = String(req.data.ID || '').trim();
  const reason = String(req.data.reason || req.data.Reason || '').trim().slice(0, 255);
  if (!ID) return reject(400, 'Transaction ID is required.');
  const { ConsumptionSessions, DocumentCancellations } = E();
  const session = await SELECT.one.from(ConsumptionSessions).where({ ID });
  if (!session) return reject(404, 'Transaction was not found.');

  // Backfill legacy posting logs before cancellation clears the active document
  // fields, then retain those references in the versioned audit entity.
  await postingHistory.ensureForPeriod(session.DateFrom, session.DateTo);

  const summary = await cancellationSummary(session);
  await hydrateReversalPostingDates(summary.documents);
  const uncertainRecords = await SELECT.from(DocumentCancellations)
    .where({ Session_ID: ID, Status: 'Uncertain' });
  const unmapped = uncertainRecords.filter(record => !summary.documents.some(doc =>
    doc.key === documentKey(record.OriginalDocument, record.OriginalDocumentYear)));
  if (unmapped.length) return {
    ID, SessionNo: session.SessionNo, Status: 'Cancellation Uncertain',
    TotalDocuments: summary.documents.length + unmapped.length,
    CancelledDocuments: summary.documents.filter(doc => doc.cancellation?.Status === 'Cancelled').length,
    FailedDocuments: unmapped.length,
    Message: `Transaction ${session.SessionNo} has ${unmapped.length} uncertain SAP cancellation(s) without a verified case posting history or waste allocation link. Check SAP and restore the document references before retrying. No cancellation was sent.`
  };
  if (!summary.documents.length) {
    return reject(409, `Transaction ${session.SessionNo} has no SAP material documents available for cancellation.`);
  }
  const s4 = getS4Api();
  const sessionCaseIds = new Set((await SELECT.from(E().ConsumptionRequests)
    .columns('CaseId').where({ ServiceDate: { between: session.DateFrom, and: session.DateTo } }))
    .map(row => String(row.CaseId || '').trim()).filter(Boolean));
  let sourceSyncWarning = null;

  // Reconcile uncertain records from SAP's original-to-reversal item links.
  // This is read-only against SAP: never repeat a cancellation during recovery.
  const reconciledPrimaryRequests = new Set();
  for (const doc of summary.documents.filter(item => item.cancellation?.Status === 'Uncertain')) {
    const record = doc.cancellation;
    try {
      const postingDate = await s4.getMaterialDocumentPostingDate(doc.document, doc.year, doc.scenario);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(postingDate || ''))) continue;
      const originalItems = await s4.findDocumentItems(doc.document, doc.year, doc.scenario, true);
      if (!originalItems.length || originalItems.some(item => !isCancelledSapItem(item.GoodsMovementIsCancelled))) continue;
      assertDocumentBelongsToSession(doc, originalItems, sessionCaseIds);
      const reversal = await resolveExistingDocumentReversal(s4, doc, originalItems);
      if (!reversal || reversal.originalPostingDate !== String(postingDate).slice(0, 10)) continue;
      if (doc.scope === 'Primary') {
        await recordHeaderCaseItemCancellations(doc, originalItems, reversal.reversalItems,
          postingDate, reversal.reversalDocument, reversal.reversalYear,
          reversal.reversalPostingDate, reason || record.Reason);
      }
      const values = {
        OriginalPostingDate: postingDate,
        ReversalDocument: reversal.reversalDocument,
        ReversalDocumentYear: reversal.reversalYear,
        ReversalPostingDate: reversal.reversalPostingDate,
        Status: 'Cancelled', Reason: reason || record.Reason || null,
        Message: `Existing SAP reversal ${reversal.reversalDocument}/${reversal.reversalYear} was verified and synchronized; no duplicate cancellation was sent.`
      };
      await UPDATE(DocumentCancellations, record.ID).with(values);
      doc.cancellation = { ...record, ...values };
      try {
        await synchronizeCancelledDocument(doc, record.ID, postingDate,
          reversal.reversalDocument, reversal.reversalYear, reversal.reversalPostingDate);
      } catch (syncError) {
        sourceSyncWarning = `SAP shows this document cancelled, but local case status synchronization needs attention: ${String(syncError.message || syncError).slice(0, 350)}`;
        await UPDATE(DocumentCancellations, record.ID).with({ Message: sourceSyncWarning });
        doc.cancellation.Message = sourceSyncWarning;
      }
      if (doc.scope === 'Primary') for (const requestId of doc.requestIds) reconciledPrimaryRequests.add(requestId);
    } catch (error) {
      // Keep the uncertain record blocked when SAP cannot provide complete, matching references.
      console.warn('[case-sessions] Could not reconcile uncertain SAP document cancellation', {
        document: doc.document, year: doc.year, message: error.message || error
      });
    }
  }

  if (reconciledPrimaryRequests.size) {
    try {
      const consumption = require('./case-consumption');
      const reopened = await consumption.reopenCancelledRows([...reconciledPrimaryRequests]);
      if (reopened.length) await consumption.calculateRows(reopened);
    } catch (error) {
      sourceSyncWarning = `SAP cancellations succeeded, but case recalculation needs attention: ${String(error.message || error).slice(0, 300)}`;
    }
  }

  const candidates = summary.documents.filter(doc => !['Cancelled', 'Processing', 'Uncertain', 'Blocked'].includes(doc.cancellation?.Status));
  if (!candidates.length) {
    const finalSummary = summarizeDocumentStates(summary.documents);
    const status = finalSummary.Status || 'Cancellation Failed';
    const blockedDetails = summary.documents
      .filter(doc => doc.cancellation && doc.cancellation.Status !== 'Cancelled')
      .map(doc => `${doc.document}/${doc.year}: ${doc.cancellation.Message || doc.cancellation.Status}`);
    return {
      ID, SessionNo: session.SessionNo, Status: status,
      TotalDocuments: summary.documents.length,
      CancelledDocuments: summary.documents.filter(doc => doc.cancellation?.Status === 'Cancelled').length,
      FailedDocuments: summary.documents.filter(doc => ['Failed', 'Blocked', 'Uncertain'].includes(doc.cancellation?.Status)).length,
      Message: (status === 'Cancelled'
        ? `All SAP material documents for ${session.SessionNo} were already cancelled. No SAP cancellation was repeated.`
        : `No safe retry is available for ${session.SessionNo}. Check SAP before proceeding. ${blockedDetails.join(' | ')}`)
        .concat(sourceSyncWarning || '').slice(0, 5000)
    };
  }

  const allRecords = await SELECT.from(DocumentCancellations);
  const recordsByKey = new Map(allRecords.map(record => [documentKey(record.OriginalDocument, record.OriginalDocumentYear), record]));

  for (const doc of candidates) {
    let postingDate = null;
    let record = recordsByKey.get(doc.key);
    const base = {
      Session_ID: ID,
      Scope: doc.scope,
      OriginalDocument: doc.document,
      OriginalDocumentYear: doc.year,
      OriginalPostingDate: postingDate || null,
      Status: 'Processing',
      AttemptCount: Number(record?.AttemptCount || 0) + 1,
      Reason: reason || null,
      Message: null
    };
    const cancellationId = await upsertDocumentCancellation(record, base);
    record = { ...(record || {}), ...base, ID: cancellationId };
    recordsByKey.set(doc.key, record);

    let cancellationSucceeded = false;
    try {
      // Always ask SAP for the original header date. A service date is not a
      // safe substitute for the material document's actual posting date.
      postingDate = await s4.getMaterialDocumentPostingDate(doc.document, doc.year, doc.scenario);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(postingDate || ''))) {
        throw new Error(`Original SAP PostingDate could not be determined for document ${doc.document}/${doc.year}; no cancellation was sent.`);
      }
      const items = await s4.findDocumentItems(doc.document, doc.year, doc.scenario, true);
      assertDocumentBelongsToSession(doc, items, sessionCaseIds);
      const cancelledItems = items.filter(item => isCancelledSapItem(item.GoodsMovementIsCancelled)).length;
      if (cancelledItems === items.length) {
        if (!record?.ReversalDocument || !record?.ReversalDocumentYear) {
          const message = 'SAP shows this material document cancelled, but its reversal document reference is missing locally. Reconcile SAP before reposting.';
          await UPDATE(DocumentCancellations, cancellationId).with({
            OriginalPostingDate: postingDate, Status: 'Uncertain', Message: message
          });
          recordsByKey.set(doc.key, { ...record, OriginalPostingDate: postingDate, Status: 'Uncertain', Message: message });
          continue;
        }
        const reversalPostingDate = await resolveReversalPostingDate(
          s4, record.ReversalDocument, record.ReversalDocumentYear, doc.scenario, record.ReversalPostingDate
        );
        if (!reversalPostingDate) {
          const message = `SAP shows ${doc.document}/${doc.year} cancelled, but the reversal PostingDate could not be verified.`;
          await UPDATE(DocumentCancellations, cancellationId).with({ OriginalPostingDate: postingDate, Status: 'Uncertain', Message: message });
          recordsByKey.set(doc.key, { ...record, OriginalPostingDate: postingDate, Status: 'Uncertain', Message: message });
          continue;
        }
        if (doc.scope === 'Primary') {
          let reversalItems;
          try { reversalItems = await s4.findDocumentItems(record.ReversalDocument, record.ReversalDocumentYear, doc.scenario, true); }
          catch (error) {
            throw Object.assign(new Error(`SAP reversal items for ${record.ReversalDocument}/${record.ReversalDocumentYear} could not be verified: ${String(error.message || error).slice(0, 300)}`), { cancellationUncertain: true });
          }
          if (!reversalItems.length || reversalItems.length !== items.length) {
            const message = `SAP reversal document ${record.ReversalDocument}/${record.ReversalDocumentYear} does not match the cancelled original item set.`;
            await UPDATE(DocumentCancellations, cancellationId).with({ OriginalPostingDate: postingDate, Status: 'Uncertain', Message: message });
            recordsByKey.set(doc.key, { ...record, OriginalPostingDate: postingDate, Status: 'Uncertain', Message: message });
            continue;
          }
          await recordHeaderCaseItemCancellations(doc, items, reversalItems, postingDate,
            record.ReversalDocument, record.ReversalDocumentYear, reversalPostingDate, reason);
        }
        const message = 'SAP shows every item in this material document as cancelled; no duplicate cancellation was sent.';
        const values = {
          OriginalPostingDate: postingDate, ReversalPostingDate: reversalPostingDate,
          Status: 'Cancelled', Reason: reason || null, Message: message
        };
        await UPDATE(DocumentCancellations, cancellationId).with(values);
        recordsByKey.set(doc.key, { ...record, ...values });
        cancellationSucceeded = true;
        try {
          await synchronizeCancelledDocument(doc, cancellationId, postingDate,
            record.ReversalDocument, record.ReversalDocumentYear, record.ReversalPostingDate);
        } catch (syncError) {
          const syncMessage = `SAP shows this document cancelled, but the local case status could not be synchronized: ${String(syncError.message || syncError).slice(0, 350)}`;
          sourceSyncWarning = syncMessage;
          await UPDATE(DocumentCancellations, cancellationId).with({ Message: syncMessage });
          recordsByKey.set(doc.key, { ...record, ...values, Message: syncMessage });
        }
        continue;
      }
      if (cancelledItems > 0) {
        if (doc.scope !== 'Primary' || !doc.requestIds.size) {
          throw Object.assign(new Error(`SAP document ${doc.document}/${doc.year} has a mixture of cancelled and active items. Its remaining items could not be mapped safely for item-level cancellation.`), { cancellationBlocked: true });
        }
        // A previous CancelItem can leave a shared SAP header partially active.
        // Finish only the still-active case items; never send the header Cancel
        // import when SAP reports a mixed document.
        const caseResults = await require('./case-consumption').cancelCaseItems([...doc.requestIds], { reason });
        const refreshedItems = await s4.findDocumentItems(doc.document, doc.year, doc.scenario, true);
        if (refreshedItems.length && refreshedItems.every(item => isCancelledSapItem(item.GoodsMovementIsCancelled))) {
          const itemReversals = await SELECT.from(E().CaseItemCancellations).where({
            OriginalDocument: doc.document,
            OriginalDocumentYear: doc.year,
            Status: 'Cancelled'
          });
          const firstReversal = itemReversals.find(item => item.ReversalDocument);
          const completeItemAudit = itemReversals.length === refreshedItems.length
            && itemReversals.every(item => item.ReversalDocument && item.ReversalDocumentYear
              && item.ReversalDocumentItem && item.ReversalPostingDate);
          if (!completeItemAudit) {
            throw Object.assign(new Error(`SAP items in ${doc.document}/${doc.year} are cancelled, but not every original and reversal item reference is recorded.`), { cancellationUncertain: true });
          }
          const values = {
            OriginalPostingDate: postingDate,
            Status: 'Cancelled',
            Reason: reason || null,
            ReversalDocument: firstReversal?.ReversalDocument || null,
            ReversalDocumentYear: firstReversal?.ReversalDocumentYear || null,
            ReversalPostingDate: firstReversal?.ReversalPostingDate || null,
            Message: 'All remaining SAP items were cancelled individually; other posted cases were not affected.'
          };
          await UPDATE(DocumentCancellations, cancellationId).with(values);
          recordsByKey.set(doc.key, { ...record, ...values });
          try {
            await updateCancelledSource(doc, cancellationId);
          } catch (syncError) {
            const message = `SAP item cancellations succeeded, but local allocation sync needs attention: ${String(syncError.message || syncError).slice(0, 350)}`;
            sourceSyncWarning = message;
            await UPDATE(DocumentCancellations, cancellationId).with({ Message: message });
          }
          cancellationSucceeded = true;
          continue;
        }
        const failed = caseResults.filter(item => !['Ready', 'Blocked'].includes(item.Status));
        throw Object.assign(new Error(failed.map(item => item.Message).filter(Boolean).join(' | ')
          || `Only some SAP items in ${doc.document}/${doc.year} were cancelled; the transaction remains open.`), { cancellationBlocked: true });
      }

      let cancellationSent = false;
      let result;
      try {
        cancellationSent = true;
        result = await s4.cancelMaterialDocument({
          MaterialDocument: doc.document,
          MaterialDocumentYear: doc.year,
          PostingDate: String(postingDate).slice(0, 10),
          PostingScenario: doc.scenario
        });
      } catch (error) {
        if (error instanceof NotConfiguredError) throw error;
        if (cancellationSent && error.uncertain !== false) error.cancellationUncertain = true;
        throw error;
      }
      if (!result?.success) {
        await UPDATE(DocumentCancellations, cancellationId).with({
          OriginalPostingDate: postingDate,
          Status: 'Failed',
          Message: String(result?.Message || 'SAP rejected the cancellation.').slice(0, 500)
        });
        recordsByKey.set(doc.key, { ...record, OriginalPostingDate: postingDate, Status: 'Failed', Message: result?.Message || 'SAP rejected the cancellation.' });
        continue;
      }
      const reversalDocument = String(result.MaterialDocument || '').trim();
      const reversalYear = String(result.MaterialDocumentYear || '').trim();
      if (!reversalDocument || !reversalYear) {
        throw Object.assign(new Error(`SAP accepted cancellation of ${doc.document}/${doc.year} but did not return its reversal material document and year.`), { cancellationUncertain: true });
      }
      let afterItems;
      let reversalItems;
      try {
        [afterItems, reversalItems] = await Promise.all([
          s4.findDocumentItems(doc.document, doc.year, doc.scenario, true),
          s4.findDocumentItems(reversalDocument, reversalYear, doc.scenario, true)
        ]);
      } catch (verifyError) {
        throw Object.assign(new Error(`SAP accepted cancellation of ${doc.document}/${doc.year}, but its original or reversal items could not be verified: ${String(verifyError.message || verifyError).slice(0, 300)}`), { cancellationUncertain: true });
      }
      const originalActiveItems = items.filter(item => !sapItemIsCancelled(item.GoodsMovementIsCancelled));
      if (!afterItems.length || afterItems.some(item => !sapItemIsCancelled(item.GoodsMovementIsCancelled))) {
        throw Object.assign(new Error(`SAP accepted cancellation of ${doc.document}/${doc.year}, but the original document still contains an active item.`), { cancellationUncertain: true });
      }
      if (!reversalItems.length || reversalItems.length !== originalActiveItems.length) {
        throw Object.assign(new Error(`SAP reversal document ${reversalDocument}/${reversalYear} does not contain the expected item set.`), { cancellationUncertain: true });
      }
      const reversalPostingDate = await resolveReversalPostingDate(
        s4, reversalDocument, reversalYear, doc.scenario,
        result.ReversalPostingDate || result.PostingDate
      );
      if (!reversalPostingDate) {
        throw Object.assign(new Error(`Reversal PostingDate could not be read for SAP document ${reversalDocument}/${reversalYear}.`), { cancellationUncertain: true });
      }
      await recordHeaderCaseItemCancellations(doc, originalActiveItems, reversalItems, postingDate,
        reversalDocument, reversalYear, reversalPostingDate, reason);
      const values = {
        OriginalPostingDate: postingDate,
        Status: 'Cancelled',
        Reason: reason || null,
        ReversalDocument: reversalDocument,
        ReversalDocumentYear: reversalYear,
        ReversalPostingDate: reversalPostingDate,
        Message: result.Message || 'SAP material document cancelled successfully.'
      };
      await UPDATE(DocumentCancellations, cancellationId).with(values);
      recordsByKey.set(doc.key, { ...record, ...values });
      cancellationSucceeded = true;
      try {
        await synchronizeCancelledDocument(doc, cancellationId, postingDate,
          values.ReversalDocument, values.ReversalDocumentYear, values.ReversalPostingDate);
      } catch (syncError) {
        const message = `SAP cancellation succeeded, but the local case status could not be synchronized: ${String(syncError.message || syncError).slice(0, 350)}`;
        sourceSyncWarning = message;
        await UPDATE(DocumentCancellations, cancellationId).with({ Message: message });
        recordsByKey.set(doc.key, { ...record, ...values, Message: message });
      }
    } catch (error) {
      if (cancellationSucceeded) continue;
      const status = error.cancellationBlocked ? 'Blocked' : (error.cancellationUncertain ? 'Uncertain' : 'Failed');
      const message = String(error.message || error).slice(0, 500);
      await UPDATE(DocumentCancellations, cancellationId).with({
        OriginalPostingDate: postingDate || null,
        Status: status,
        Message: message
      });
      recordsByKey.set(doc.key, { ...record, OriginalPostingDate: postingDate || null, Status: status, Message: message });
    }
  }

  const finalDocuments = summary.documents.map(doc => ({
    ...doc, cancellation: recordsByKey.get(doc.key) || doc.cancellation || null
  }));
  const finalSummary = summarizeDocumentStates(finalDocuments);
  const completedPrimaryRequests = new Set(finalDocuments
    .filter(doc => doc.scope === 'Primary' && doc.cancellation?.Status === 'Cancelled')
    .flatMap(doc => [...doc.requestIds]));
  if (completedPrimaryRequests.size) {
    try {
      const consumption = require('./case-consumption');
      const reopened = await consumption.reopenCancelledRows([...completedPrimaryRequests]);
      if (reopened.length) {
        await consumption.calculateRows(reopened);
        sourceSyncWarning = null;
      }
    } catch (error) {
      sourceSyncWarning = ` SAP cancellations succeeded, but case recalculation needs attention: ${String(error.message || error).slice(0, 300)}`;
    }
  }
  const cancelledDocuments = finalSummary.documents.filter(doc => doc.cancellation?.Status === 'Cancelled').length;
  const failedDocuments = finalSummary.documents.filter(doc => ['Failed', 'Blocked', 'Uncertain'].includes(doc.cancellation?.Status)).length;
  const messages = finalSummary.documents
    .filter(doc => doc.cancellation && doc.cancellation.Status !== 'Cancelled')
    .map(doc => `${doc.document}/${doc.year}: ${doc.cancellation.Message || doc.cancellation.Status}`);
  return {
    ID,
    SessionNo: session.SessionNo,
    Status: finalSummary.Status || 'Cancellation Failed',
    TotalDocuments: finalSummary.documents.length,
    CancelledDocuments: cancelledDocuments,
    FailedDocuments: failedDocuments,
    Message: (messages.length
      ? `${cancelledDocuments} of ${finalSummary.documents.length} SAP document(s) cancelled. ${messages.join(' | ')}`
      : `All ${cancelledDocuments} SAP document(s) for ${session.SessionNo} were cancelled successfully.`)
      .concat(sourceSyncWarning || '').slice(0, 5000)
  };
}

async function cancelSession(req) {
  const ID = String(req.data.ID || '').trim();
  if (ID && activeSessionCancellations.has(ID)) {
    return req.reject(409, 'Cancellation is already in progress for this transaction.');
  }
  if (ID) activeSessionCancellations.add(ID);
  try {
    return await cancelSessionInternal(req);
  } finally {
    if (ID) activeSessionCancellations.delete(ID);
  }
}

/** openSession(dateFrom, dateTo): بيعمل معاملة جديدة، ويرفض أي فترة متقاطعة مع معاملة موجودة. */
async function createSession(dateFrom, dateTo, req) {
  const reject = (status, message) => {
    if (req && req.reject) return req.reject(status, message);
    const error = new Error(message);
    error.statusCode = status;
    throw error;
  };
  if (!ISO.test(dateFrom || '') || !ISO.test(dateTo || '')) { return reject(400, 'dateFrom and dateTo are required (yyyy-MM-dd)'); }
  if (dateFrom > dateTo) { return reject(400, 'dateFrom must not be after dateTo'); }
  const { ConsumptionSessions } = E();
  // أي فترة بتتقاطع مع معاملة موجودة (نفس الفترة أو جزء منها أو أكبر منها) بتتقفل برسالة واضحة.
  const clash = await SELECT.one.from(ConsumptionSessions)
    .where({ DateFrom: { '<=': dateTo }, DateTo: { '>=': dateFrom } }).orderBy('DateFrom');
  if (clash) {
    return reject(409, `This period already exists: transaction ${clash.SessionNo} (${clash.DateFrom} to ${clash.DateTo}). Open it from Previous transactions.`);
  }

  const existingNumbers = await SELECT.from(ConsumptionSessions).columns('SessionNo');
  const lastNumber = existingNumbers.reduce((max, row) => {
    const match = /^CS-(\d+)$/i.exec(String(row.SessionNo || ''));
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  const no = `CS-${String(lastNumber + 1).padStart(4, '0')}`;
  const ID = cds.utils.uuid();
  await INSERT.into(ConsumptionSessions).entries({ ID, SessionNo: no, DateFrom: dateFrom, DateTo: dateTo });
  const row = await SELECT.one.from(ConsumptionSessions).where({ ID });
  return row;
}

async function openSession(req) {
  const row = await createSession(req.data.dateFrom, req.data.dateTo, req);
  return { ...row, ...(await counts(row.DateFrom, row.DateTo)), CancellableDocuments: 0, CanCancel: false };
}

async function getOrCreateSession(dateFrom, dateTo, req) {
  const { ConsumptionSessions } = E();
  // Reuse an existing transaction when the requested import period is fully
  // inside it (for example, import 3-4 into an existing 3-5 transaction).
  // This avoids creating an overlapping transaction while still allowing new
  // case rows to be appended to the transaction that owns those service dates.
  const existing = await SELECT.one.from(ConsumptionSessions)
    .where({ DateFrom: { '<=': dateFrom }, DateTo: { '>=': dateTo } })
    .orderBy('DateFrom');
  return existing || createSession(dateFrom, dateTo, req);
}

/** Remove a period and its unposted case rows so an import can be retried cleanly. */
async function deleteSession(req) {
  const reject = (status, message) => req.reject(status, message);
  const ID = String(req.data.ID || '').trim();
  if (!ID) return reject(400, 'Transaction ID is required.');

  const { ConsumptionSessions, ConsumptionRequests, BatchAllocations, ValidationEvents,
    PostingLogs, WasteAllocations, DailyCloses, Reversals, CasePostingHistory } = E();
  const session = await SELECT.one.from(ConsumptionSessions).where({ ID });
  if (!session) return reject(404, 'Transaction was not found.');

  const rows = await SELECT.from(ConsumptionRequests)
    .columns('ID', 'Status', 'SAPMaterialDocument', 'DailyCloseId')
    .where({ ServiceDate: { between: session.DateFrom, and: session.DateTo } });
  const requestIds = rows.map(row => row.ID);
  const unsafeRows = rows.filter(row => ['Posted', 'Reversed'].includes(row.Status) || row.SAPMaterialDocument);
  if (unsafeRows.length) {
    return reject(409, `Cannot delete ${session.SessionNo}: ${unsafeRows.length} case(s) are posted, reversed, or have an SAP material document.`);
  }

  const [requestLogs, allocations, reversals, postingHistoryRows] = requestIds.length ? await Promise.all([
    selectByIds(PostingLogs, 'Request_ID', requestIds),
    selectByIds(WasteAllocations, 'Request_ID', requestIds),
    selectByIds(Reversals, 'Request_ID', requestIds),
    selectByIds(CasePostingHistory, 'Request_ID', requestIds)
  ]) : [[], [], [], []];
  const unsafeAllocations = allocations.filter(row => ['Posted', 'Reversed'].includes(row.Status) || row.SAPMaterialDocument);
  const uncertainPosting = requestLogs.some(row => ['Success', 'TechnicalError'].includes(row.Outcome));
  if (unsafeAllocations.length || reversals.length || uncertainPosting || postingHistoryRows.length) {
    return reject(409, `Cannot delete ${session.SessionNo}: related SAP posting history exists.`);
  }

  const closeIds = [...new Set([
    ...rows.map(row => row.DailyCloseId),
    ...allocations.map(row => row.DailyClose_ID)
  ].filter(Boolean))];
  if (closeIds.length) {
    const [closes, logs, closeReversals] = await Promise.all([
      selectByIds(DailyCloses, 'ID', closeIds),
      selectByIds(PostingLogs, 'DailyClose_ID', closeIds),
      selectByIds(Reversals, 'DailyClose_ID', closeIds)
    ]);
    if (closes.some(row => ['Posted', 'Reversed'].includes(row.Status) || row.SAPMaterialDocument) ||
        logs.some(row => ['Success', 'TechnicalError'].includes(row.Outcome)) || closeReversals.length) {
      return reject(409, `Cannot delete ${session.SessionNo}: related nuclear waste posting history exists.`);
    }
  }

  if (requestIds.length) {
    await deleteByIds(BatchAllocations, 'Request_ID', requestIds);
    await deleteByIds(ValidationEvents, 'Request_ID', requestIds);
    await deleteByIds(PostingLogs, 'Request_ID', requestIds);
    await deleteByIds(WasteAllocations, 'Request_ID', requestIds);
    await deleteByIds(ConsumptionRequests, 'ID', requestIds);
  }
  if (closeIds.length) {
    await deleteByIds(PostingLogs, 'DailyClose_ID', closeIds);
    await deleteByIds(WasteAllocations, 'DailyClose_ID', closeIds);
    await deleteByIds(DailyCloses, 'ID', closeIds);
  }
  await DELETE.from(ConsumptionSessions).where({ ID });
  return { ID, SessionNo: session.SessionNo, DeletedCases: requestIds.length };
}

module.exports = { counts, fillCounts, createSession, getOrCreateSession, openSession, deleteSession, cancelSession };
