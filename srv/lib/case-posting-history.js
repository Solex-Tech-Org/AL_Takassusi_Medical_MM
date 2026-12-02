'use strict';

const cds = require('@sap/cds');
const { SELECT, INSERT, UPDATE } = cds.ql;
const E = () => cds.entities('aaml.mc');

const documentKey = (document, year) => `${String(year || '').trim()}|${String(document || '').trim()}`;
const hasItemReversalReference = (entry, cancellations) => Boolean(entry.ReversalDocument && cancellations.some(cancellation =>
    cancellation.Status === 'Cancelled'
    && String(cancellation.ReversalDocument || '').trim() === String(entry.ReversalDocument).trim()
    && String(cancellation.ReversalDocumentYear || '').trim() === String(entry.ReversalDocumentYear || '').trim()));

/** Rebuild history rows for legacy postings from the existing success logs and document links. */
async function ensureForRequests(ids) {
    const requestIds = [...new Set((ids || []).filter(Boolean))];
    if (!requestIds.length) return [];

    const { ConsumptionRequests, PostingLogs, BatchAllocations, DocumentCancellations, CasePostingHistory } = E();
    const [requests, logs, allocations, cancellations, existing] = await Promise.all([
        SELECT.from(ConsumptionRequests).where({ ID: { in: requestIds } }),
        SELECT.from(PostingLogs).where({ Request_ID: { in: requestIds } }),
        SELECT.from(BatchAllocations).where({ Request_ID: { in: requestIds } }),
        SELECT.from(DocumentCancellations),
        SELECT.from(CasePostingHistory).where({ Request_ID: { in: requestIds } })
    ]);

    const requestsById = new Map(requests.map(row => [row.ID, row]));
    const candidatesByRequest = new Map(requestIds.map(id => [id, new Map()]));
    const add = (requestId, document, year, item, scenario, postingDate, createdAt, postingVersion) => {
        if (!requestId || !document || !year || !candidatesByRequest.has(requestId)) return;
        const key = documentKey(document, year);
        const candidates = candidatesByRequest.get(requestId);
        const candidate = candidates.get(key) || {
            requestId, document: String(document), year: String(year), items: new Set(),
            scenario: null, postingDate: null, createdAt: null, postingVersion: null
        };
        if (item) candidate.items.add(String(item));
        candidate.scenario ||= scenario || null;
        candidate.postingDate ||= postingDate || null;
        candidate.createdAt ||= createdAt || null;
        candidate.postingVersion ||= Number(postingVersion) > 0 ? Number(postingVersion) : null;
        candidates.set(key, candidate);
    };

    for (const log of logs) {
        if (!log.SAPMaterialDocument || !log.SAPMaterialDocumentYear) continue;
        add(log.Request_ID, log.SAPMaterialDocument, log.SAPMaterialDocumentYear,
            log.SAPMaterialDocumentItem, log.Scenario, null, log.createdAt, log.PostingVersion);
    }
    for (const allocation of allocations) {
        if (!allocation.SAPMaterialDocument || !allocation.SAPMaterialDocumentYear) continue;
        const request = requestsById.get(allocation.Request_ID);
        add(allocation.Request_ID, allocation.SAPMaterialDocument, allocation.SAPMaterialDocumentYear,
            allocation.SAPMaterialDocumentItem, request?.PostingScenario, request?.SAPPostingDate);
    }
    for (const request of requests) {
        add(request.ID, request.SAPMaterialDocument, request.SAPMaterialDocumentYear,
            request.SAPMaterialDocumentItem, request.PostingScenario, request.SAPPostingDate,
            request.modifiedAt || request.createdAt, request.PostingVersion);
    }

    const cancellationByDocument = new Map(cancellations.map(row => [
        documentKey(row.OriginalDocument, row.OriginalDocumentYear), row
    ]));
    const existingByRequestDocument = new Map(existing.map(row => [
        `${row.Request_ID}|${documentKey(row.OriginalDocument, row.OriginalDocumentYear)}`, row
    ]));
    const existingByRequestVersion = new Map(existing.map(row => [`${row.Request_ID}|${row.PostingVersion}`, row]));
    const created = [];

    for (const [requestId, candidateMap] of candidatesByRequest) {
        const request = requestsById.get(requestId);
        if (!request) continue;
        const candidates = [...candidateMap.values()].sort((a, b) =>
            String(a.createdAt || '').localeCompare(String(b.createdAt || ''))
            || a.year.localeCompare(b.year) || a.document.localeCompare(b.document));
        if (!candidates.length) continue;

        const activeKey = request.SAPMaterialDocument && request.SAPMaterialDocumentYear
            ? documentKey(request.SAPMaterialDocument, request.SAPMaterialDocumentYear) : null;
        const currentVersion = Math.max(1, Number(request.PostingVersion || 1));
        const usedVersions = new Set();
        for (const candidate of candidates) {
            const old = existingByRequestDocument.get(`${requestId}|${documentKey(candidate.document, candidate.year)}`);
            if (old) candidate.postingVersion = Number(old.PostingVersion);
            if (candidate.postingVersion) usedVersions.add(candidate.postingVersion);
        }
        const activeCandidate = activeKey && candidateMap.get(activeKey);
        if (activeCandidate && !activeCandidate.postingVersion) {
            activeCandidate.postingVersion = currentVersion;
            usedVersions.add(currentVersion);
        }

        // Older releases did not persist PostingVersion on PostingLogs. Assign
        // their successful SAP documents in creation order while preserving the
        // currently active version. If legacy data contains more old documents
        // than the request version count can explain, still keep every document
        // under a unique version instead of dropping its audit record.
        const legacyCandidates = candidates.filter(candidate => !candidate.postingVersion);
        let nextVersion = 1;
        for (const candidate of legacyCandidates) {
            while (usedVersions.has(nextVersion)) nextVersion++;
            candidate.postingVersion = nextVersion;
            usedVersions.add(nextVersion);
            nextVersion++;
        }

        for (const candidate of candidates) {
            const key = documentKey(candidate.document, candidate.year);
            const old = existingByRequestDocument.get(`${requestId}|${key}`);
            const cancellation = cancellationByDocument.get(key);
            const reversed = cancellation?.Status === 'Cancelled';
            const values = {
                Request_ID: requestId,
                PostingVersion: candidate.postingVersion || currentVersion,
                Scenario: candidate.scenario || request.PostingScenario || null,
                OriginalDocument: candidate.document,
                OriginalDocumentYear: candidate.year,
                OriginalDocumentItem: [...candidate.items][0] || null,
                OriginalDocumentItems: [...candidate.items].join(',') || null,
                OriginalPostingDate: cancellation?.OriginalPostingDate || candidate.postingDate
                    || (key === activeKey ? request.SAPPostingDate : null),
                Status: reversed ? 'Reversed' : 'Posted',
                ReversalDocument: cancellation?.ReversalDocument || null,
                ReversalDocumentYear: cancellation?.ReversalDocumentYear || null,
                ReversalPostingDate: reversed ? cancellation?.ReversalPostingDate || null : null
            };

            if (old) {
                if (reversed) {
                    const update = {
                        Status: 'Reversed',
                        OriginalPostingDate: old.OriginalPostingDate || values.OriginalPostingDate,
                        ReversalDocument: old.ReversalDocument || values.ReversalDocument,
                        ReversalDocumentYear: old.ReversalDocumentYear || values.ReversalDocumentYear,
                        ReversalPostingDate: old.ReversalPostingDate || values.ReversalPostingDate
                    };
                    const changed = Object.entries(update).some(([field, value]) => old[field] !== value);
                    if (changed) {
                        await UPDATE(CasePostingHistory, old.ID).with(update);
                        Object.assign(old, update);
                    }
                }
                continue;
            }

            const versionConflict = existingByRequestVersion.get(`${requestId}|${values.PostingVersion}`);
            if (versionConflict) continue; // Never overwrite a different historical document.
            const ID = cds.utils.uuid();
            await INSERT.into(CasePostingHistory).entries({ ID, ...values });
            const row = { ID, ...values };
            existingByRequestDocument.set(`${requestId}|${key}`, row);
            existingByRequestVersion.set(`${requestId}|${values.PostingVersion}`, row);
            created.push(row);
        }
    }
    return created;
}

async function ensureForPeriod(dateFrom, dateTo) {
    const { ConsumptionRequests } = E();
    const requests = await SELECT.from(ConsumptionRequests).columns('ID')
        .where({ ServiceDate: { between: dateFrom, and: dateTo } });
    return ensureForRequests(requests.map(row => row.ID));
}

async function recordPosting({ requestId, postingVersion, scenario, document, year, item, items = [], postingDate }) {
    if (!requestId || !document || !year) return null;
    const { CasePostingHistory } = E();
    const version = Math.max(1, Number(postingVersion || 1));
    const existing = await SELECT.one.from(CasePostingHistory)
        .where({ Request_ID: requestId, PostingVersion: version });
    const itemNumbers = [...new Set([item, ...items].filter(Boolean).map(String))];
    const values = {
        Request_ID: requestId,
        PostingVersion: version,
        Scenario: scenario || null,
        OriginalDocument: String(document),
        OriginalDocumentYear: String(year),
        OriginalDocumentItem: itemNumbers[0] || null,
        OriginalDocumentItems: itemNumbers.join(',') || null,
        OriginalPostingDate: postingDate || null,
        Status: 'Posted'
    };
    if (existing) {
        if (existing.OriginalDocument !== values.OriginalDocument
            || existing.OriginalDocumentYear !== values.OriginalDocumentYear) {
            throw new Error(`Posting history version ${version} for case request ${requestId} already belongs to another SAP document.`);
        }
        if (existing.Status === 'Reversed') return existing;
        await UPDATE(CasePostingHistory, existing.ID).with(values);
        return { ...existing, ...values };
    }
    const ID = cds.utils.uuid();
    await INSERT.into(CasePostingHistory).entries({ ID, ...values });
    return { ID, ...values };
}

async function markDocumentReversed({ document, year, originalPostingDate, reversalDocument, reversalYear, reversalPostingDate }) {
    if (!document || !year) return 0;
    const { CasePostingHistory } = E();
    const rows = await SELECT.from(CasePostingHistory)
        .where({ OriginalDocument: String(document), OriginalDocumentYear: String(year) });
    for (const row of rows) {
        await UPDATE(CasePostingHistory, row.ID).with({
            Status: 'Reversed',
            OriginalPostingDate: originalPostingDate || row.OriginalPostingDate || null,
            ReversalDocument: reversalDocument || row.ReversalDocument || null,
            ReversalDocumentYear: reversalYear || row.ReversalDocumentYear || null,
            ReversalPostingDate: reversalPostingDate || row.ReversalPostingDate || null
        });
    }
    return rows.length;
}

async function markRequestVersionReversed({ requestId, postingVersion, originalPostingDate, reversalDocument, reversalYear, reversalPostingDate }) {
    if (!requestId || !postingVersion) return 0;
    const { CasePostingHistory } = E();
    const row = await SELECT.one.from(CasePostingHistory)
        .where({ Request_ID: requestId, PostingVersion: Number(postingVersion) });
    if (!row) return 0;
    await UPDATE(CasePostingHistory, row.ID).with({
        Status: 'Reversed',
        OriginalPostingDate: originalPostingDate || row.OriginalPostingDate || null,
        ReversalDocument: row.ReversalDocument || reversalDocument || null,
        ReversalDocumentYear: row.ReversalDocumentYear || reversalYear || null,
        ReversalPostingDate: row.ReversalPostingDate || reversalPostingDate || null
    });
    return 1;
}

/** Add the durable history as a navigation collection when case rows are read.
 * Keep this read local: a temporary S/4 lookup failure must never hide the
 * stored original/reversal document references from the case table.
 */
async function attachToCases(result) {
    const rows = Array.isArray(result) ? result : result ? [result] : [];
    const requestIds = [...new Set(rows.map(row => row.ID).filter(Boolean))];
    if (!requestIds.length) return result;
    // Reconcile durable SAP cancellations before formatting the audit trail.
    // This repairs older rows if SAP cancellation succeeded but the local
    // history update was interrupted, and keeps the original version intact.
    await ensureForRequests(requestIds);
    const [history, itemCancellations] = await Promise.all([
        SELECT.from(E().CasePostingHistory)
            .where({ Request_ID: { in: requestIds } })
            .orderBy('PostingVersion desc'),
        SELECT.from(E().CaseItemCancellations)
            .where({ Request_ID: { in: requestIds } })
            .orderBy('PostingVersion desc')
    ]);
    const grouped = new Map(requestIds.map(id => [id, []]));
    for (const entry of history) (grouped.get(entry.Request_ID) || []).push(entry);
    const cancellationsByRequest = new Map(requestIds.map(id => [id, []]));
    for (const cancellation of itemCancellations)
        (cancellationsByRequest.get(cancellation.Request_ID) || []).push(cancellation);
    for (const row of rows) {
        const entries = grouped.get(row.ID) || [];
        const rowCancellations = cancellationsByRequest.get(row.ID) || [];
        // Preserve the OData navigation payload for older clients that still
        // request $expand=PostingHistory while the UI uses scalar display fields.
        row.PostingHistory = entries;
        const activeDocument = row.SAPMaterialDocument && row.SAPMaterialDocumentYear
            ? documentKey(row.SAPMaterialDocument, row.SAPMaterialDocumentYear) : null;
        row.PostingHistoryData = JSON.stringify(entries.map(entry => {
            const version = Number(entry.PostingVersion || 1);
            const cancellations = rowCancellations.filter(cancellation => Number(cancellation.PostingVersion) === version
                && cancellation.OriginalDocument === entry.OriginalDocument
                && cancellation.OriginalDocumentYear === entry.OriginalDocumentYear);
            const current = row.Status === 'Posted' && activeDocument === documentKey(
                entry.OriginalDocument, entry.OriginalDocumentYear);
            const itemReversal = hasItemReversalReference(entry, cancellations);
            const items = entry.OriginalDocumentItems || entry.OriginalDocumentItem;
            return {
                PostingVersion: version,
                Current: current,
                Status: entry.Status || 'Posted',
                OriginalDocument: entry.OriginalDocument || '',
                OriginalDocumentYear: entry.OriginalDocumentYear || '',
                OriginalDocumentItems: items
                    ? String(items).split(',').map(item => item.trim()).filter(Boolean) : [],
                OriginalPostingDate: entry.OriginalPostingDate || '',
                ReversalDocument: itemReversal ? '' : entry.ReversalDocument || '',
                ReversalDocumentYear: itemReversal ? '' : entry.ReversalDocumentYear || '',
                ReversalPostingDate: itemReversal ? '' : entry.ReversalPostingDate || '',
                ItemCancellations: cancellations.map(cancellation => ({
                    OriginalDocumentItem: cancellation.OriginalDocumentItem || '',
                    OriginalPostingDate: cancellation.OriginalPostingDate || '',
                    Status: cancellation.Status || 'Unknown',
                    ReversalDocument: cancellation.ReversalDocument || '',
                    ReversalDocumentYear: cancellation.ReversalDocumentYear || '',
                    ReversalDocumentItem: cancellation.ReversalDocumentItem || '',
                    ReversalPostingDate: cancellation.ReversalPostingDate || '',
                    Reason: cancellation.Reason || '',
                    Message: cancellation.Message || ''
                }))
            };
        }));
        row.PostingHistoryDisplay = entries.map(entry => {
            const version = Number(entry.PostingVersion || 1);
            const isCurrent = row.Status === 'Posted' && activeDocument === documentKey(
                entry.OriginalDocument, entry.OriginalDocumentYear);
            const entryCancellations = rowCancellations.filter(cancellation => Number(cancellation.PostingVersion) === version
                && cancellation.OriginalDocument === entry.OriginalDocument
                && cancellation.OriginalDocumentYear === entry.OriginalDocumentYear);
            const items = entry.OriginalDocumentItems || entry.OriginalDocumentItem;
            const itemText = items
                ? ` · Item(s) ${String(items).split(',').map(item => item.trim()).filter(Boolean).join(', ')}` : '';
            // Item cancellation history is authoritative for CancelItem and
            // includes the reversal item. Avoid repeating its document here.
            const reversal = entry.ReversalDocument && !hasItemReversalReference(entry, entryCancellations)
                ? ` → Reversal: ${entry.ReversalDocument}/${entry.ReversalDocumentYear || ''}` : '';
            const itemReversals = entryCancellations
                .map(cancellation => cancellation.Status === 'Cancelled'
                    ? `Item ${cancellation.OriginalDocumentItem} · CANCELLED → Reversal: ${cancellation.ReversalDocument || ''}/${cancellation.ReversalDocumentYear || ''}${cancellation.ReversalDocumentItem ? ` · Item ${cancellation.ReversalDocumentItem}` : ''}`
                    : `Item ${cancellation.OriginalDocumentItem} · CANCELLATION ${String(cancellation.Status || 'UNKNOWN').toUpperCase()}${cancellation.Message ? `: ${cancellation.Message}` : ''}`);
            return [[
                `v${version}${isCurrent ? ' · CURRENT' : ''} · ${String(entry.Status || 'Posted').toUpperCase()}`,
                `Original: ${entry.OriginalDocument}/${entry.OriginalDocumentYear || ''}${itemText}${reversal}`
            ].join('\n'), ...itemReversals].join('\n');
        }).join('\n\n');
        row.PostingHistoryTooltip = entries.map(entry => {
            const entryCancellations = rowCancellations.filter(cancellation => Number(cancellation.PostingVersion) === Number(entry.PostingVersion)
                && cancellation.OriginalDocument === entry.OriginalDocument
                && cancellation.OriginalDocumentYear === entry.OriginalDocumentYear);
            const reversalListedPerItem = hasItemReversalReference(entry, entryCancellations);
            const items = entry.OriginalDocumentItems || entry.OriginalDocumentItem;
            const isCurrent = row.Status === 'Posted' && activeDocument === documentKey(
                entry.OriginalDocument, entry.OriginalDocumentYear);
            return [
                `Posting version: v${entry.PostingVersion || 1}${isCurrent ? ' (current)' : ''}`,
                `Original SAP document: ${entry.OriginalDocument}/${entry.OriginalDocumentYear || ''}${items ? ` · Item(s) ${String(items).split(',').map(item => item.trim()).filter(Boolean).join(', ')}` : ''}`,
                entry.OriginalPostingDate ? `Original posting date: ${entry.OriginalPostingDate}` : '',
                `Status: ${entry.Status || 'Posted'}`,
                entry.ReversalDocument && !reversalListedPerItem ? `Reversal SAP document: ${entry.ReversalDocument}/${entry.ReversalDocumentYear || ''}` : '',
                entry.ReversalPostingDate && !reversalListedPerItem ? `Reversal posting date: ${entry.ReversalPostingDate}` : '',
                ...entryCancellations
                    .map(cancellation => [
                        `Item ${cancellation.OriginalDocumentItem} cancellation status: ${cancellation.Status || 'Unknown'}`,
                        cancellation.OriginalPostingDate ? `Original posting date: ${cancellation.OriginalPostingDate}` : '',
                        cancellation.ReversalDocument ? `Reversal SAP document: ${cancellation.ReversalDocument}/${cancellation.ReversalDocumentYear || ''}${cancellation.ReversalDocumentItem ? ` · Item ${cancellation.ReversalDocumentItem}` : ''}` : '',
                        cancellation.ReversalPostingDate ? `Reversal posting date: ${cancellation.ReversalPostingDate}` : '',
                        cancellation.Message ? `Cancellation message: ${cancellation.Message}` : ''
                    ].filter(Boolean).join('\n'))
            ].filter(Boolean).join('\n');
        }).join('\n\n');
    }
    return result;
}

module.exports = { ensureForRequests, ensureForPeriod, recordPosting, markDocumentReversed, markRequestVersionReversed, attachToCases };
