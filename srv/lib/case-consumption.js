'use strict';
const crypto = require('crypto');
const cds = require('@sap/cds');
const log = cds.log('case-consumption');
const { SELECT, INSERT, UPDATE, DELETE } = cds.ql;
const calc = require('../../common/calculation/nuclear');
const V = require('../../common/validation/validators');
const { determine } = require('../../common/determination/material-determination');
const { normalizeRisRow } = require('../../common/integration/ris-adapter');
const payload = require('../../common/integration/payload-builder');
const { getS4Api, NotConfiguredError, PostingPeriodStockUnavailableError, getRemotePostingConfigIssues } = require('../../common/integration/s4-material-api');
const { remoteReadsEnabled, remotePostingEnabled } = require('../../common/integration/s4-config');
const slocApi = require('../../common/integration/s4-sloc-api');
const postingHistory = require('./case-posting-history');

const E = () => cds.entities('aaml.mc');
const cfg = () => cds.env.aaml || {};
const OPEN = ['Received', 'Ready', 'Blocked', 'NeedsCorrection', 'Error'];
// An uncertain remote POST must stay out of recalculation and reposting until
// SAP has been checked. Include prior daily-post warning variants so those
// blocked rows remain protected after deployment.
const isUnconfirmedPost = row => ['Blocked', 'Error'].includes(row?.Status)
    && !/^SAP documents exist for Case ID /i.test(row.ErrorMessage || '')
    && /(?:SAP posting result (?:could not be confirmed|is uncertain)|uncertain POST|Do not retry until .*SAP|verify .*SAP before retrying)/i.test(row.ErrorMessage || '');
const fromCodeFields = row => row && ({ ...row, Hospital: row.Hospital_Code ?? row.Hospital, Modality: row.Modality_Code ?? row.Modality });
const reject = (req, status, message) => {
    if (req) return req.reject(status, message);
    throw Object.assign(new Error(message), { statusCode: status });
};
const toCodeFields = row => {
    const { Hospital, Modality, ...fields } = row;
    if (Object.prototype.hasOwnProperty.call(row, 'Hospital')) fields.Hospital_Code = Hospital || null;
    if (Object.prototype.hasOwnProperty.call(row, 'Modality')) fields.Modality_Code = Modality || null;
    return fields;
};
const result = (row, message) => ({
    ID: row.ID, CaseId: row.CaseId, Status: row.Status, Message: message ?? row.ErrorMessage,
    SAPMaterialDocument: row.SAPMaterialDocument, SAPMaterialDocumentYear: row.SAPMaterialDocumentYear, SAPMaterialDocumentItem: row.SAPMaterialDocumentItem
});
const serviceDateKey = value => value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);
const dateOnly = value => {
    if (!value) return null;
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    const sapDate = /\/Date\((\d+)/.exec(String(value));
    return sapDate ? new Date(Number(sapDate[1])).toISOString().slice(0, 10) : String(value).slice(0, 10);
};
const isNuclearCase = row => row?.PostingScenario === 'NuclearConsumption'
    || ['NuclearLiquid', 'NuclearPowder'].includes(row?.MaterialClass);
const primaryScenarioFor = row => isNuclearCase(row) ? 'NuclearConsumption' : 'Normal';
const isIsoServiceDate = value => {
    const date = String(value || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const parsed = new Date(`${date}T00:00:00.000Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
};

function externalDocumentIdFor(row) {
    const prefix = `AAML-${row.CaseId}-`;
    const sourceRecordId = String(row.SourceRecordId || '');
    const candidate = `${prefix}${sourceRecordId}`;
    if (candidate.length <= 80) return candidate;
    const digest = crypto.createHash('sha256').update(sourceRecordId).digest('hex').slice(0, 16);
    const sourceLength = Math.max(0, 80 - prefix.length - digest.length - 1);
    return `${prefix}${sourceRecordId.slice(0, sourceLength)}-${digest}`;
}

// ---------------------------------------------------------------- RIS intake
async function receiveFromRis(rows, req) {
    const { ConsumptionRequests, ValidationEvents, Hospitals, Modalities } = E();
    if (!Array.isArray(rows)) return reject(req, 400, 'RIS rows must be provided as an array.');
    const [hospitalRows, modalityRows] = await Promise.all([
        SELECT.from(Hospitals).columns('Code'), SELECT.from(Modalities).columns('Code')
    ]);
    const hospitalCodes = new Set(hospitalRows.map(item => item.Code));
    const modalityCodes = new Set(modalityRows.map(item => item.Code));
    const normalized = rows.map(raw => normalizeRisRow(raw, {
        timeZone: cfg().ris?.serviceTimeZone,
        fieldMap: cfg().ris?.fieldMap
    }));
    for (const { row } of normalized) {
        const timestampHasOffset = row.ServiceDateTime instanceof Date
            || /(?:Z|[+-]\d{2}:?\d{2})$/i.test(String(row.ServiceDateTime || ''));
        if (!row.ServiceDate && timestampHasOffset && !cfg().ris?.serviceTimeZone)
            return reject(req, 400, 'Configure cds.aaml.ris.serviceTimeZone before deriving ServiceDate from an offset timestamp.');
        if (row.ServiceDate != null && !isIsoServiceDate(row.ServiceDate))
            return reject(req, 400, `Invalid ServiceDate '${row.ServiceDate}'. Use YYYY-MM-DD or configure an ISO service timestamp.`);
        if (!row.SourceRecordId) {
            const identity = [row.CaseId, row.ServiceDate, row.Hospital, row.Modality, row.ProcedureCode, row.RISMaterialCode].join('|');
            row.SourceRecordId = `RIS-${crypto.createHash('sha256').update(identity).digest('hex').slice(0, 64)}`;
        }
        if (row.Hospital != null) row.Hospital = String(row.Hospital).trim() || null;
        if (row.Modality != null) row.Modality = String(row.Modality).trim() || null;
        if (row.RISMaterialCode != null) row.RISMaterialCode = String(row.RISMaterialCode).trim() || null;
        if (row.Equipment != null) row.Equipment = String(row.Equipment).trim() || null;
        if (row.ScanType != null) row.ScanType = String(row.ScanType).trim() || null;
        if (row.Hospital && !hospitalCodes.has(row.Hospital))
            return reject(req, 400, `Unknown Hospital code '${row.Hospital}'. Read valid codes from the Hospitals entity.`);
        if (row.Modality && !modalityCodes.has(row.Modality))
            return reject(req, 400, `Unknown Modality code '${row.Modality}'. Read valid codes from the Modalities entity.`);
        if (row.Equipment && row.Equipment.length > 40)
            return reject(req, 400, 'Equipment must not exceed 40 characters.');
        if (row.ScanType && row.ScanType.length > 40)
            return reject(req, 400, 'Scan Type must not exceed 40 characters.');
    }

    const out = [];
    const lookupCache = {};
    for (const { row, events } of normalized) {
        const existing = row.SourceRecordId && await SELECT.one.from(ConsumptionRequests).where({ SourceRecordId: row.SourceRecordId });
        let id;
        if (existing) {
            if (row.Version <= (existing.Version || 1) && row.Action !== 'Cancel') {
                out.push(result(existing, 'Stale/duplicate RIS version ignored'));
                continue;
            }
            if (existing.Status === 'Posted') {
                await INSERT.into(ValidationEvents).entries({
                    Request_ID: existing.ID, Source: 'RIS', Code: 'CHANGE_AFTER_POST',
                    Message: 'Change received after posting - posted case data is read-only'
                });
                out.push(result(existing, 'Already posted - case data is read-only'));
                continue;
            }
            id = existing.ID;
            if (row.Action === 'Cancel') {
                await UPDATE(E().BatchAllocations).set({ IsCurrent: false }).where({ Request_ID: id });
                await UPDATE(ConsumptionRequests, id).with({ Status: 'Excluded', Version: row.Version, ErrorMessage: 'Cancelled by RIS' });
                out.push(result({ ...existing, Status: 'Excluded' }));
                continue;
            }
            const reopen = { Status: existing.Status === 'PostingBlocked' ? 'PostingBlocked' : 'Received',
                ErrorMessage: existing.Status === 'PostingBlocked' ? existing.ErrorMessage : null, IdempotencyKey: null };
            await UPDATE(ConsumptionRequests, id).with({ ...toCodeFields(row), ...reopen });
        } else {
            const mandatory = V.waitingRow({ ...row, Status: 'Received' });
            id = cds.utils.uuid();
            await INSERT.into(ConsumptionRequests).entries({
                ID: id, ...toCodeFields(row), Status: 'Received',
                CorrelationId: row.CorrelationId || id, ExternalDocumentId: externalDocumentIdFor(row),
                ErrorMessage: V.msg(mandatory) || null
            });
        }
        for (const event of events) await INSERT.into(ValidationEvents).entries({ Request_ID: id, ...event });
        out.push(result(await prepareRow(id, lookupCache)));
    }
    for (const date of new Set(normalized.map(({ row }) => row.ServiceDate).filter(Boolean)))
        await require('./daily-close').refreshWasteEstimates(date);
    return out;
}

/** Manual holds are distinct from validation/stock errors and survive recalculation. */
async function setPostingBlock(id, blocked) {
    if (!id) return reject(null, 400, 'Case item ID is required.');
    const { ConsumptionRequests, BatchAllocations, ValidationEvents } = E();
    const row = await SELECT.one.from(ConsumptionRequests).where({ ID: id }).forUpdate();
    if (!row) return reject(null, 404, 'Case item not found.');
    if (blocked && row.Status === 'PostingBlocked') return result(row, 'Posting is already blocked.');
    if (!blocked && row.Status !== 'PostingBlocked') return reject(null, 409, 'Only a manually blocked case can be unblocked.');
    if (blocked && (!OPEN.includes(row.Status) || row.SAPMaterialDocument || isUnconfirmedPost(row)))
        return reject(null, 409, 'Only an unposted case with a confirmed SAP state can be blocked.');
    if (!blocked) await require('./daily-close').assertWasteGroupOpen(row);
    await UPDATE(ConsumptionRequests, id).with({
        Status: blocked ? 'PostingBlocked' : 'Received',
        ErrorMessage: blocked ? 'Posting manually blocked; no stock is allocated.' : null,
        EstimatedWaste: null, IdempotencyKey: null,
        Batch: null, BatchDetails: null, BatchExpiryDetails: null
    });
    await UPDATE(BatchAllocations).with({ IsCurrent: false }).where({ Request_ID: id });
    await INSERT.into(ValidationEvents).entries({ Request_ID: id, Source: 'USER',
        Code: blocked ? 'POSTING_BLOCKED' : 'POSTING_UNBLOCKED',
        Message: blocked ? 'User blocked posting and released stock allocations.' : 'User unblocked posting; stock eligibility will be recalculated.' });
    // Released stock becomes available to other waiting cases, across dates.
    const peers = row.Material && row.Plant && row.StorageLocation
        ? await SELECT.from(ConsumptionRequests).columns('ID').where({ Material: row.Material,
            Plant: row.Plant, StorageLocation: row.StorageLocation, Status: { in: OPEN } })
        : blocked ? [] : [{ ID: id }];
    await calculateRows(peers.map(peer => peer.ID));
    if (row.ServiceDate) await require('./daily-close').refreshWasteEstimates(row.ServiceDate);
    return result(await SELECT.one.from(ConsumptionRequests).where({ ID: id }));
}

/** Expose current waste links beside the primary consumption document. */
async function attachWasteDocuments(data) {
    const rows = Array.isArray(data) ? data : data ? [data] : [];
    const ids = rows.map(row => row.ID).filter(Boolean);
    if (!ids.length) return data;
    const { WasteAllocations, DailyCloses, BatchAllocations } = E();
    const allocations = await SELECT.from(WasteAllocations).where({ Request_ID: { in: ids } });
    const batches = await SELECT.from(BatchAllocations).where({ Request_ID: { in: ids } });
    const closeIds = [...new Set(allocations.map(item => item.DailyClose_ID).filter(Boolean))];
    const closes = closeIds.length ? await SELECT.from(DailyCloses).where({ ID: { in: closeIds } }) : [];
    const byClose = new Map(closes.map(close => [close.ID, close]));
    for (const row of rows) {
        const linked = allocations.filter(item => item.Request_ID === row.ID)
            .sort((a, b) => Number(byClose.get(b.DailyClose_ID)?.Version || 0) - Number(byClose.get(a.DailyClose_ID)?.Version || 0));
        const latest = linked[0] && byClose.get(linked[0].DailyClose_ID);
        const current = latest ? linked.filter(item => item.DailyClose_ID === latest.ID) : [];
        row.AllocatedWaste = current.length ? calc.r(current.reduce((sum, item) => sum + Number(item.WasteVials || 0), 0)) : null;
        // A zero share has no SAP waste item, even if another case in the
        // same daily close failed. Do not display the group's error for it.
        const noWaste = current.length > 0 && current.every(item => Number(item.WasteVials || 0) === 0);
        row.WasteDocument = [...new Set(current.filter(item => Number(item.WasteVials || 0) > 0 && item.SAPMaterialDocument).map(item =>
            `${item.SAPMaterialDocument}/${item.SAPMaterialDocumentYear}${item.SAPMaterialDocumentItem ? '/' + item.SAPMaterialDocumentItem : ''}`))].join('\n') || null;
        row.WasteStatus = noWaste ? 'NoWaste' : latest?.Status || (isNuclearCase(row) && row.Status === 'Posted' ? 'WastePending' : null);
        const ref = item => item.SAPMaterialDocument
            ? `${item.SAPMaterialDocument}/${item.SAPMaterialDocumentYear || '—'}${item.SAPMaterialDocumentItem ? '/' + item.SAPMaterialDocumentItem : ''}` : '—';
        const qty = value => value == null || value === '' ? '—' : Number(value).toFixed(3);
        const currentBatches = batches.filter(item => item.Request_ID === row.ID && item.IsCurrent !== false)
            .sort((a, b) => Number(a.Sequence || 0) - Number(b.Sequence || 0));
        row.ReconciliationText = [
            `Case: ${row.CaseId || '—'} · Material: ${row.Material || '—'}`,
            `Location: ${row.Plant || '—'} / ${row.StorageLocation || '—'}`,
            `Actual mCi: ${qty(row.ActualMci)} · Maximum mCi/Vial: ${qty(row.MaximumMciPerVial)}`,
            `Posting quantity: ${qty(row.PostingQuantity)} ${row.PostingUnit || ''}`,
            `Consumption document: ${ref(row)}`,
            'Stored batch allocations',
            ...currentBatches.map(item => `${item.Batch || '—'} · ${qty(item.Quantity ?? item.Vials)} ${item.Unit || 'VIL'} · ${qty(item.Mci)} mCi · SAP ${ref(item)}`),
            ...(currentBatches.length ? [] : ['No current batch allocations recorded.']),
            `Waste allocation · ${row.WasteStatus || '—'}${latest ? ` · Close version ${latest.Version}` : ''}`,
            ...current.map(item => `${item.Batch || '—'} · ${qty(item.WasteVials)} VIL · ${item.Status || '—'} · SAP ${ref(item)}`),
            ...(current.length ? [] : ['No waste allocations recorded.']),
            'Values shown are stored application records. SAP item quantities have not been fetched for this view.'
        ].join('\n');
        if (!noWaste && latest?.ErrorMessage) {
            row.ErrorMessage = [...new Set([row.ErrorMessage, latest.ErrorMessage].filter(Boolean))].join('\n').slice(0, 500);
        }
    }
    return data;
}

// ---------------------------------------------------------------- reservations and batch detail
async function reservedBatchQuantities(row, batches) {
    const names = [...new Set(batches.map(batch => batch.Batch).filter(Boolean))];
    if (!names.length) return new Map();
    const allocations = (await SELECT.from(E().BatchAllocations).where({ Batch: { in: names } }))
        .filter(item => item.IsCurrent !== false);
    const requestIds = [...new Set(allocations.map(item => item.Request_ID).filter(id => id && id !== row.ID))];
    if (!requestIds.length) return new Map();
    const requests = await SELECT.from(E().ConsumptionRequests).where({ ID: { in: requestIds }, Status: { in: OPEN } });
    // Batch stock is shared across service dates. Keep allocations from every
    // open request at this material/plant/storage location reserved cumulatively.
    const eligible = new Set(requests.filter(request => request.Material === row.Material
        && request.Plant === row.Plant && request.StorageLocation === row.StorageLocation)
        .map(request => request.ID));
    const reserved = new Map();
    for (const allocation of allocations) {
        if (!eligible.has(allocation.Request_ID)) continue;
        const amount = Number(allocation.Quantity ?? allocation.Vials ?? 0);
        reserved.set(allocation.Batch, (reserved.get(allocation.Batch) || 0) + amount);
    }
    return reserved;
}

async function reservedMaterialQuantity(row) {
    const rows = await SELECT.from(E().ConsumptionRequests).where({
        Material: row.Material,
        Plant: row.Plant, StorageLocation: row.StorageLocation, Status: { in: OPEN }
    });
    return rows.filter(other => other.ID !== row.ID).reduce((sum, other) => sum + Number(other.PostingQuantity || 0), 0);
}

function detailText(allocations, unit) {
    return allocations.map(item => `${item.batch}: ${calc.r(item.vials).toFixed(3)} ${unit}${item.shelfLifeExpirationDate ? ` (SLED ${item.shelfLifeExpirationDate})` : ''}`)
        .join('\n');
}

function expiryDetails(allocations) {
    return allocations
        .filter(item => item.shelfLifeExpirationDate)
        .map(item => `${item.batch}: ${String(item.shelfLifeExpirationDate).slice(0, 10)}`)
        .join('\n');
}

async function saveAllocations(requestId, picks, unit, { nuclear = false, actualMci = 0, capacity = 0 } = {}) {
    if (!picks.length) return;
    let allocatedMci = 0;
    const total = picks.reduce((sum, pick) => sum + Number(pick.vials), 0);
    const entries = picks.map((pick, index) => {
        const mci = !nuclear ? null : index === picks.length - 1
            ? calc.r(actualMci - allocatedMci)
            : calc.r(actualMci * Number(pick.vials) / total);
        if (nuclear) allocatedMci = calc.r(allocatedMci + mci);
        return {
            Request_ID: requestId,
            Sequence: index + 1,
            IsCurrent: true,
            Batch: pick.batch,
            ShelfLifeExpirationDate: pick.shelfLifeExpirationDate || null,
            Quantity: pick.vials,
            Unit: unit,
            Vials: nuclear ? pick.vials : null,
            Mci: nuclear ? mci : null
        };
    });
    await INSERT.into(E().BatchAllocations).entries(entries);
}

function reservedMaterialIssue(available, reserved, requested, postingDate) {
    const usable = calc.r(Number(available) - Number(reserved));
    return Number(requested) > usable
        ? [{ code: 'NORMAL_STOCK_SHORT', message: `Insufficient unrestricted stock for posting date ${postingDate} after pending allocations (available ${usable})` }]
        : [];
}

async function cachedRemoteLookup(cache, namespace, lookupKey, load) {
    if (!cache) return load();
    const entries = cache[namespace] || (cache[namespace] = new Map());
    if (!entries.has(lookupKey)) entries.set(lookupKey, Promise.resolve().then(load));
    return entries.get(lookupKey);
}

// ---------------------------------------------------------------- determination + calculation + validation
async function prepareRow(id, lookupCache) {
    const { ConsumptionRequests, BatchAllocations } = E();
    const row = fromCodeFields(await SELECT.one.from(ConsumptionRequests).where({ ID: id }).forUpdate());
    if (!row || !OPEN.includes(row.Status) || isUnconfirmedPost(row)) return row;
    // Preserve SAP-linked allocations as history; only current allocations reserve stock.
    await UPDATE(BatchAllocations).set({ IsCurrent: false }).where({ Request_ID: id });

    const [equipmentIssue] = V.equipment(row.Equipment);
    if (equipmentIssue) {
        const correction = {
            Status: 'NeedsCorrection', ErrorMessage: equipmentIssue.message,
            Batch: null, BatchDetails: null, BatchExpiryDetails: null, BatchSource: null,
            PostingQuantity: null, EstimatedWaste: null, IdempotencyKey: null
        };
        await UPDATE(ConsumptionRequests, id).with(correction);
        return { ...row, ...correction };
    }

    let issues = [];
    let remotePostingIssues = [];
    const upd = {
        Material: null, MaterialDescription: null, MaterialClass: null, NuclearModel: null,
        MaximumMciPerVial: null, CalculatedVials: null, PostingQuantity: null, PostingUnit: null,
        Batch: null, BatchDetails: null, BatchExpiryDetails: null, BatchSource: null, EstimatedWaste: null,
        SAPProductType: null,
        Plant: null, StorageLocation: null, CostCenter: null, PostingCategory: null
    };
    let product = null;
    let readyAllocations = [];
    try {
        const det = await determine(row, cfg().prohibitedMovementTypes, lookupCache);
        issues.push(...V.waitingRow(row), ...det.issues);
        remotePostingIssues = getRemotePostingConfigIssues({ scenario: det.scenario });
        product = det.product;
        Object.assign(upd, {
            Material: det.material,
            MaterialDescription: product?.Description,
            MaterialClass: det.materialClass,
            SAPProductType: product?.ProductType || null,
            NuclearModel: det.nuclearModel,
            PostingScenario: det.scenario,
            Plant: det.location?.Plant,
            StorageLocation: det.location?.StorageLocation,
            CostCenter: det.location?.CostCenter,
            MaximumMciPerVial: product?.MaxMciPerVial,
            PostingCategory: det.materialClass?.startsWith('Nuclear') ? 'NMConsumption' : null
        });

        if (det.materialClass === 'Normal') {
            issues.push(...V.normalQuantity(row));
            const factor = det.unitFactor(row.EntryUnit);
            if (factor == null || !(factor > 0)) {
                issues.push({ code: 'UNIT_CONVERSION_MISSING', message: `SAP has no conversion from ${row.EntryUnit || '(blank)'} to ${product?.BaseUnit || 'the base unit'}` });
            } else if (Number(row.Quantity) > 0) {
                upd.PostingQuantity = calc.r(Number(row.Quantity) * factor);
                upd.PostingUnit = product.BaseUnit;
            }
            if (det.location && product && upd.PostingQuantity > 0) {
                const where = {
                    material: det.material, plant: det.location.Plant, storageLocation: det.location.StorageLocation,
                    serviceDate: row.ServiceDate, casePostingDate: row.ServiceDate
                };
                const stockKey = [where.material, where.plant, where.storageLocation, where.casePostingDate].join('|');
                if (product.IsBatchManagementRequired) {
                    const batches = await cachedRemoteLookup(lookupCache, 'batchStock', stockKey,
                        () => getS4Api().listBatchStock(where));
                    const reserved = await reservedBatchQuantities({
                        ...row, Material: det.material, Plant: det.location.Plant,
                        StorageLocation: det.location.StorageLocation
                    }, batches);
                    const pick = calc.fefoSelect(batches, upd.PostingQuantity, { reservedByBatch: reserved, serviceDate: row.ServiceDate });
                    issues.push(...V.batchAllocation(pick, upd.PostingQuantity, upd.PostingUnit, `batch-managed Normal for posting date ${row.ServiceDate}`));
                    readyAllocations = issues.length ? [] : pick.allocations;
                    upd.BatchSource = 'FEFO';
                    upd.Batch = pick.allocations.map(item => item.batch).join(',') || null;
                    upd.BatchDetails = detailText(pick.allocations, upd.PostingUnit) || null;
                    upd.BatchExpiryDetails = expiryDetails(pick.allocations) || null;
                    if (readyAllocations.length) await saveAllocations(id, readyAllocations, upd.PostingUnit);
                } else {
                    const [available, reserved] = await Promise.all([
                        cachedRemoteLookup(lookupCache, 'materialStock', stockKey,
                            () => getS4Api().getMaterialStock(where)), reservedMaterialQuantity({
                            ...row, Material: det.material,
                            Plant: det.location.Plant, StorageLocation: det.location.StorageLocation
                        })
                    ]);
                    issues.push(...reservedMaterialIssue(available, reserved, upd.PostingQuantity, row.ServiceDate));
                }
            }
        }

        if (det.materialClass?.startsWith('Nuclear')) {
            const actualMci = Number(row.ActualMci ?? row.Quantity);
            const capacity = Number(product?.MaxMciPerVial);
            upd.ActualMci = actualMci > 0 ? actualMci : row.ActualMci;
            issues.push(...V.nuclearActivity({ ...row, ActualMci: actualMci }, product?.MaxMciPerVial));
            if (!product?.BaseUnit) issues.push({ code: 'NUCLEAR_BASE_UNIT', message: 'SAP base unit is required for Nuclear posting' });
            // Read and display batch/expiry data even when posting configuration
            // (for example a missing approved movement type) still blocks POST.
            // These checks only require a resolved product, class, location,
            // activity and vial capacity.
            if (det.location && product?.BaseUnit && actualMci > 0 && capacity > 0) {
                const vials = calc.calculateLiquidVials(actualMci, capacity);
                upd.CalculatedVials = vials;
                upd.PostingQuantity = vials;
                upd.PostingUnit = 'VIL';
                const where = {
                    material: det.material, plant: det.location.Plant, storageLocation: det.location.StorageLocation,
                    serviceDate: row.ServiceDate, casePostingDate: row.ServiceDate
                };
                const stockKey = [where.material, where.plant, where.storageLocation, where.casePostingDate].join('|');
                const batches = await cachedRemoteLookup(lookupCache, 'batchStock', stockKey,
                    () => getS4Api().listBatchStock(where));
                const reserved = await reservedBatchQuantities({
                    ...row, Material: det.material, Plant: det.location.Plant,
                    StorageLocation: det.location.StorageLocation
                }, batches);
                const pick = det.materialClass === 'NuclearLiquid'
                    ? calc.liquidSelect(batches, row.ServiceDate, vials, { reservedByBatch: reserved })
                    : calc.fefoSelect(batches, vials, { reservedByBatch: reserved, serviceDate: row.ServiceDate });
                const kind = det.materialClass === 'NuclearLiquid' ? 'NM Liquid service-date' : 'NM Powder FEFO';
                issues.push(...V.batchAllocation(pick, vials, 'VIL', `${kind} for posting date ${row.ServiceDate}`));
                upd.BatchSource = det.materialClass === 'NuclearLiquid' ? 'LIQUID_SERVICE_DATE' : 'FEFO';
                upd.Batch = pick.allocations.map(item => item.batch).join(',') || null;
                upd.BatchDetails = detailText(pick.allocations, 'VIL') || null;
                upd.BatchExpiryDetails = expiryDetails(pick.allocations) || null;
                readyAllocations = issues.length ? [] : pick.allocations;
                if (readyAllocations.length) await saveAllocations(id, readyAllocations, 'VIL', { nuclear: true, actualMci, capacity });
            }
        }
    } catch (error) {
        if (error instanceof PostingPeriodStockUnavailableError) {
            upd.PostingQuantity = null;
            issues.push({ code: 'POSTING_PERIOD_STOCK_UNAVAILABLE', message: error.message });
        } else {
            issues.push({ code: 'S4_LOOKUP_ERROR', message: error.message || 'S/4HANA lookup failed', technical: true });
        }
    }

    issues.push(...remotePostingIssues);
    const hasTechnicalError = issues.some(item => item.technical);
    upd.Status = issues.length ? (hasTechnicalError ? 'Error' : 'Blocked') : 'Ready';
    upd.ErrorMessage = issues.length ? V.msg(issues).slice(0, 500) : null;
    if (upd.Status === 'Ready') {
        const allocationKey = readyAllocations.map(item => `${item.batch}:${item.vials}`).join(',');
        upd.IdempotencyKey = payload.idempotencyKey(['CASE', row.SourceRecordId, row.Version, row.PostingVersion,
            upd.Material, upd.PostingQuantity, upd.PostingUnit, allocationKey]);
    }
    await UPDATE(ConsumptionRequests, id).with(upd);
    return fromCodeFields(await SELECT.one.from(ConsumptionRequests).where({ ID: id }));
}

async function reconcileOpenRowsWithSap(rows) {
    const s4 = getS4Api();
    const scenarioGroups = new Map();
    for (const row of rows) {
        const scenario = primaryScenarioFor(row);
        if (!row.CaseId || !remotePostingEnabled(scenario)) continue;
        if (!scenarioGroups.has(scenario)) scenarioGroups.set(scenario, []);
        scenarioGroups.get(scenario).push(row);
    }

    for (const [scenario, group] of scenarioGroups) {
        let documents;
        try {
            if (typeof s4.findResultsByCaseIds === 'function') {
                documents = await s4.findResultsByCaseIds(group.map(row => row.CaseId), scenario);
            } else if (typeof s4.findResultByCaseId === 'function') {
                // Older adapters only expose the single-case lookup. Keep
                // reconciliation read-only and bounded while supporting them.
                documents = new Map();
                const chunkSize = 15;
                for (let offset = 0; offset < group.length; offset += chunkSize) {
                    const chunk = group.slice(offset, offset + chunkSize);
                    const results = await Promise.all(chunk.map(async row => [
                        String(row.CaseId),
                        await s4.findResultByCaseId(null, scenario, row.CaseId)
                    ]));
                    for (const [caseId, result] of results) {
                        if (result) documents.set(caseId, result.Documents ? result : { ...result, Documents: [result] });
                    }
                }
            } else {
                throw new Error('SAP case lookup is unavailable');
            }
        } catch (error) {
            const message = `SAP state could not be reconciled after app restart. Do not retry until SAP is manually checked. ${error.message || error}`.slice(0, 500);
            for (const row of group) {
                await UPDATE(E().ConsumptionRequests, row.ID).with({ Status: 'Blocked', ErrorMessage: message });
                await INSERT.into(E().PostingLogs).entries({ Request_ID: row.ID, Scenario: scenario,
                    IdempotencyKey: row.IdempotencyKey, Outcome: 'TechnicalError', Message: message });
            }
            continue;
        }

        for (const row of group) {
            const lookup = documents.get(String(row.CaseId));
            if (!lookup) continue;
            const sapDocuments = lookup.Documents || [lookup];
            const activeItems = sapDocuments.flatMap(document => document.Items || [])
                .filter(item => !item.GoodsMovementIsCancelled);
            const cancelledItemKeys = new Set(sapDocuments.flatMap(document => (document.Items || [])
                .filter(item => item.GoodsMovementIsCancelled)
                .map(item => `${document.MaterialDocumentYear}|${document.MaterialDocument}|${item.MaterialDocumentItem}`)));
            const onlyConfirmedReversals = activeItems.length > 0 && activeItems.every(item => {
                const originalKey = `${String(item.ReversedMaterialDocumentYear || '')}|${String(item.ReversedMaterialDocument || '')}|${String(item.ReversedMaterialDocumentItem || '')}`;
                return !!String(item.ReversedMaterialDocument || '').trim()
                    && String(item.DebitCreditCode || '').toUpperCase() === 'S'
                    && cancelledItemKeys.has(originalKey);
            });
            // An active SAP reversal that points to a cancelled original is not
            // an outstanding consumption. Let normal stock validation decide
            // whether this case can be posted again.
            if (onlyConfirmedReversals) continue;
            const candidates = sapDocuments.map(document => {
                const items = (document.Items || []).filter(item => !item.GoodsMovementIsCancelled);
                const activeConsumptionItems = items.filter(item =>
                    String(item.DebitCreditCode || '').toUpperCase() === 'H'
                    && !String(item.ReversedMaterialDocument || '').trim());
                const quantities = activeConsumptionItems.map(item => Number(item.QuantityInBaseUnit));
                const total = calc.r(quantities.reduce((sum, quantity) => sum + quantity, 0));
                const matchesRow = activeConsumptionItems.length > 0
                    && quantities.every(quantity => Number.isFinite(quantity) && quantity > 0)
                    && (!String(row.Material || '').trim() || activeConsumptionItems.every(item => String(item.Material || '').trim() === String(row.Material).trim()))
                    && (!String(row.Plant || '').trim() || activeConsumptionItems.every(item => String(item.Plant || '').trim() === String(row.Plant).trim()))
                    && (!String(row.StorageLocation || '').trim() || activeConsumptionItems.every(item => String(item.StorageLocation || '').trim() === String(row.StorageLocation).trim()))
                    && Number(row.PostingQuantity) > 0
                    && Math.abs(total - Number(row.PostingQuantity)) < 0.0005;
                return matchesRow ? { ...document, Items: activeConsumptionItems } : null;
            }).filter(Boolean);
            if (candidates.length !== 1) {
                const message = candidates.length > 1
                    ? `More than one active credit-side SAP consumption document matches Case ID ${row.CaseId} and quantity ${row.PostingQuantity}; verify in SAP before retrying.`
                    : `SAP documents exist for Case ID ${row.CaseId}, but none uniquely matches this consumption row. Verify consumption and waste documents in SAP before retrying.`;
                await UPDATE(E().ConsumptionRequests, row.ID).with({ Status: 'Blocked', ErrorMessage: message.slice(0, 500) });
                await INSERT.into(E().PostingLogs).entries({ Request_ID: row.ID, Scenario: scenario,
                    IdempotencyKey: row.IdempotencyKey, Outcome: 'TechnicalError', Message: message.slice(0, 500) });
                continue;
            }
            const document = candidates[0];
            const items = document.Items || [];
            const fail = reason => `An active SAP document matches Case ID ${row.CaseId}, but ${reason}. Do not retry until SAP is manually checked.`;
            const materials = new Set(items.map(item => String(item.Material || '').trim()).filter(Boolean));
            const plants = new Set(items.map(item => String(item.Plant || '').trim()).filter(Boolean));
            const storageLocations = new Set(items.map(item => String(item.StorageLocation || '').trim()).filter(Boolean));
            const quantities = items.map(item => Number(item.QuantityInBaseUnit));
            const units = new Set(items.map(item => String(item.EntryUnit || row.PostingUnit || row.EntryUnit || '').trim()).filter(Boolean));
            const total = calc.r(quantities.reduce((sum, quantity) => sum + quantity, 0));
            let problem = null;
            if (!items.length || quantities.some(quantity => !Number.isFinite(quantity) || !(quantity > 0)))
                problem = fail('its item quantities are missing or non-positive');
            else if (items.some(item => item.DebitCreditCode && String(item.DebitCreditCode).toUpperCase() !== 'H'))
                problem = fail('the document is not a credit-side consumption');
            else if (materials.size !== 1 || (row.Material && !materials.has(String(row.Material).trim())))
                problem = fail('the material does not match the case');
            else if (plants.size !== 1 || (row.Plant && !plants.has(String(row.Plant).trim())))
                problem = fail('the plant does not match the case');
            else if (storageLocations.size !== 1 || (row.StorageLocation && !storageLocations.has(String(row.StorageLocation).trim())))
                problem = fail('the storage location does not match the case');
            else if (Number(row.PostingQuantity) > 0 && Math.abs(total - Number(row.PostingQuantity)) >= 0.0005)
                problem = fail(`the SAP quantity ${total} does not match the case quantity ${row.PostingQuantity}`);
            else if (isNuclearCase(row) && items.some(item => !String(item.Batch || '').trim()))
                problem = fail('a Nuclear batch is missing');
            else if (units.size > 1) problem = fail('its entry units are inconsistent');

            if (problem) {
                const message = problem.slice(0, 500);
                await UPDATE(E().ConsumptionRequests, row.ID).with({ Status: 'Blocked', ErrorMessage: message });
                await INSERT.into(E().PostingLogs).entries({ Request_ID: row.ID, Scenario: scenario,
                    IdempotencyKey: row.IdempotencyKey, Outcome: 'TechnicalError', Message: message,
                    SAPMaterialDocument: document.MaterialDocument, SAPMaterialDocumentYear: document.MaterialDocumentYear });
                continue;
            }

            const material = [...materials][0];
            const plant = [...plants][0];
            const storageLocation = [...storageLocations][0];
            const unit = [...units][0] || row.PostingUnit || row.EntryUnit || '';
            const actualMci = Number(row.ActualMci || 0);
            let allocatedMci = 0;
            const allocationItems = items.filter(item => String(item.Batch || '').trim());
            await UPDATE(E().BatchAllocations).set({ IsCurrent: false }).where({ Request_ID: row.ID });
            if (allocationItems.length) {
                await INSERT.into(E().BatchAllocations).entries(allocationItems.map((item, index) => {
                    const quantity = Number(item.QuantityInBaseUnit);
                    const mci = isNuclearCase(row) ? (index === allocationItems.length - 1
                        ? calc.r(actualMci - allocatedMci)
                        : calc.r(actualMci * quantity / total)) : null;
                    if (isNuclearCase(row)) allocatedMci = calc.r(allocatedMci + mci);
                    return {
                        Request_ID: row.ID, Sequence: index + 1, IsCurrent: true,
                        Batch: String(item.Batch), ShelfLifeExpirationDate: dateOnly(item.ShelfLifeExpirationDate),
                        Quantity: quantity, Unit: unit, Vials: isNuclearCase(row) ? quantity : null, Mci: mci,
                        SAPMaterialDocument: document.MaterialDocument,
                        SAPMaterialDocumentYear: document.MaterialDocumentYear,
                        SAPMaterialDocumentItem: item.MaterialDocumentItem ? String(item.MaterialDocumentItem) : null
                    };
                }));
            }
            const firstItem = items[0].MaterialDocumentItem ? String(items[0].MaterialDocumentItem) : null;
            const batchDetails = allocationItems.map(item =>
                `${item.Batch}: ${calc.r(Number(item.QuantityInBaseUnit)).toFixed(3)} ${unit}`
                + (dateOnly(item.ShelfLifeExpirationDate) ? ` (SLED ${dateOnly(item.ShelfLifeExpirationDate)})` : '')).join('\n');
            const dailyGroupKey = isNuclearCase(row)
                ? payload.dailyPrimary(serviceDateKey(row.ServiceDate), [], '', scenario, material).DailyGroupKey : row.DailyGroupKey;
            const update = {
                Status: 'Posted', ErrorMessage: null, PostingScenario: scenario, Material: material,
                Plant: plant, StorageLocation: storageLocation, PostingQuantity: total, PostingUnit: unit,
                SAPMaterialDocument: document.MaterialDocument, SAPMaterialDocumentYear: document.MaterialDocumentYear,
                SAPMaterialDocumentItem: firstItem, SAPPostingDate: serviceDateKey(row.ServiceDate) || null,
                PrimaryDocumentReference: `${document.MaterialDocument}/${document.MaterialDocumentYear}/${firstItem || ''}`,
                DailyGroupKey: dailyGroupKey,
                ...(allocationItems.length ? {
                    Batch: [...new Set(allocationItems.map(item => String(item.Batch)))].join(','),
                    BatchDetails: batchDetails, BatchSource: row.MaterialClass === 'NuclearLiquid' ? 'LIQUID_SERVICE_DATE' : 'FEFO'
                } : {})
            };
            await UPDATE(E().ConsumptionRequests, row.ID).with(update);
            const postingMessage = `Existing SAP document ${document.MaterialDocument}/${document.MaterialDocumentYear} recovered by Case ID after app restart`;
            await INSERT.into(E().PostingLogs).entries({ Request_ID: row.ID, Scenario: scenario,
                PostingVersion: Number(row.PostingVersion || 1), IdempotencyKey: row.IdempotencyKey,
                Outcome: 'Success', Message: postingMessage,
                SAPMaterialDocument: document.MaterialDocument, SAPMaterialDocumentYear: document.MaterialDocumentYear,
                SAPMaterialDocumentItem: firstItem });
            await postingHistory.recordPosting({ requestId: row.ID, postingVersion: row.PostingVersion,
                scenario, document: document.MaterialDocument, year: document.MaterialDocumentYear,
                item: firstItem, items: items.map(item => item.MaterialDocumentItem).filter(Boolean),
                postingDate: serviceDateKey(row.ServiceDate) || null });
        }
    }
}

async function calculateRows(ids) {
    const requestedIds = [...new Set(ids || [])];
    await reopenCancelledRows(requestedIds);
    let requestedRows = requestedIds.length
        ? await SELECT.from(E().ConsumptionRequests).where({ ID: { in: requestedIds } })
        : [];
    // Re-run the read-only SAP lookup even for uncertain POST rows. A failed or
    // empty lookup leaves them protected by isUnconfirmedPost below, so this
    // can recover a confirmed document after restart without enabling a retry.
    await reconcileOpenRowsWithSap(requestedRows.filter(row => OPEN.includes(row.Status)));
    requestedRows = requestedIds.length
        ? await SELECT.from(E().ConsumptionRequests).where({ ID: { in: requestedIds } })
        : [];
    const pendingRows = requestedRows.filter(row => OPEN.includes(row.Status) && !isUnconfirmedPost(row))
        // Reallocate stock in service chronology, independent of the table's display order.
        // This makes the oldest eligible SLED batches go to the earliest cases first.
        .sort((left, right) => String(left.ServiceDate || '').localeCompare(String(right.ServiceDate || ''))
            || String(left.ServiceDateTime || '').localeCompare(String(right.ServiceDateTime || ''))
            || String(left.CaseId || '').localeCompare(String(right.CaseId || ''))
            || String(left.SourceRecordId || '').localeCompare(String(right.SourceRecordId || ''))
            || String(left.ID || '').localeCompare(String(right.ID || '')));
    const pendingIds = pendingRows.map(row => row.ID);
    if (pendingIds.length) await UPDATE(E().BatchAllocations).set({ IsCurrent: false }).where({ Request_ID: { in: pendingIds } });
    const recalculated = new Map();
    const lookupCache = {};
    for (const row of pendingRows) recalculated.set(row.ID, await prepareRow(row.ID, lookupCache));
    for (const date of new Set(requestedRows.map(row => row.ServiceDate).filter(Boolean)))
        await require('./daily-close').refreshWasteEstimates(date);
    const rowsById = new Map(requestedRows.map(row => [row.ID, row]));
    return requestedIds.map(id => {
        const row = recalculated.get(id) || rowsById.get(id);
        return row ? result(row) : { ID: id, Status: 'NotFound', Message: 'Row not found' };
    });
}

/** Reopen only rows whose every known current SAP document has a confirmed cancellation. */
async function reopenCancelledRows(ids) {
    const { ConsumptionRequests, BatchAllocations, DocumentCancellations, CaseItemCancellations } = E();
    const requestedIds = [...new Set((ids || []).filter(Boolean))];
    if (!requestedIds.length) return [];
    const rows = await SELECT.from(ConsumptionRequests).where({ ID: { in: requestedIds } });
    const candidates = rows.filter(row => ['Posted', 'Reversed'].includes(row.Status) && !isUnconfirmedPost(row));
    if (!candidates.length) return [];
    // Select only the fields needed for safety checks. IsCurrent is a newer
    // archival flag and must not prevent reconciliation against older DB schemas.
    const allocations = await SELECT.from(BatchAllocations)
        .columns('ID', 'Request_ID', 'SAPMaterialDocument', 'SAPMaterialDocumentYear', 'SAPMaterialDocumentItem')
        .where({ Request_ID: { in: candidates.map(row => row.ID) } });
    const byRequest = new Map();
    // Include inactive allocation rows too: they retain SAP document refs for
    // split postings, and reopening is safe only when every linked document is cancelled.
    for (const allocation of allocations) {
        const list = byRequest.get(allocation.Request_ID) || [];
        list.push(allocation);
        byRequest.set(allocation.Request_ID, list);
    }
    const refsByRequest = new Map();
    const documentKeys = new Set();
    const itemKeys = new Set();
    for (const row of candidates) {
        const refs = new Map();
        const add = (document, year, item) => {
            if (!document || !year) return;
            const documentKey = `${String(year).trim()}|${String(document).trim()}`;
            const key = `${documentKey}|${String(item || '').trim()}`;
            refs.set(key, { document: String(document), year: String(year), item: item ? String(item) : null });
            documentKeys.add(documentKey);
            if (item) itemKeys.add(key);
        };
        add(row.SAPMaterialDocument, row.SAPMaterialDocumentYear, row.SAPMaterialDocumentItem);
        for (const allocation of byRequest.get(row.ID) || [])
            add(allocation.SAPMaterialDocument, allocation.SAPMaterialDocumentYear, allocation.SAPMaterialDocumentItem);
        if (refs.size) refsByRequest.set(row.ID, [...refs.values()]);
    }
    if (!documentKeys.size) return [];
    const [cancellations, itemCancellations] = await Promise.all([
        SELECT.from(DocumentCancellations),
        SELECT.from(CaseItemCancellations).where({ Request_ID: { in: candidates.map(row => row.ID) } })
    ]);
    const cancelled = new Set(cancellations.filter(item => item.Status === 'Cancelled')
        .map(item => `${String(item.OriginalDocumentYear || '').trim()}|${String(item.OriginalDocument || '').trim()}`));
    const cancelledItems = new Set(itemCancellations.filter(item => item.Status === 'Cancelled')
        .map(item => `${String(item.OriginalDocumentYear || '').trim()}|${String(item.OriginalDocument || '').trim()}|${String(item.OriginalDocumentItem || '').trim()}`));
    const reopened = [];
    for (const row of candidates) {
        const refs = refsByRequest.get(row.ID) || [];
        if (!refs.length || refs.some(ref => {
            const documentKey = `${ref.year.trim()}|${ref.document.trim()}`;
            return !cancelled.has(documentKey)
                && (!ref.item || !cancelledItems.has(`${documentKey}|${ref.item.trim()}`));
        })) continue;
        // Record that SAP no longer has an active posting before archiving the
        // allocations. If the archival update fails, counts still show this
        // case as remaining (Reversed), rather than incorrectly as Posted.
        await UPDATE(ConsumptionRequests, row.ID).with({
            Status: 'Reversed', ErrorMessage: 'SAP cancellation confirmed; case recalculation is pending.'
        });
        await UPDATE(BatchAllocations).set({ IsCurrent: false }).where({ Request_ID: row.ID });
        await UPDATE(ConsumptionRequests, row.ID).with({
            Status: 'Received', ErrorMessage: null, IdempotencyKey: null,
            SAPMaterialDocument: null, SAPMaterialDocumentYear: null, SAPMaterialDocumentItem: null,
            SAPPostingDate: null, DailyGroupKey: null, PrimaryDocumentReference: null,
            PostingVersion: Number(row.PostingVersion || 1) + 1
        });
        reopened.push(row.ID);
    }
    return reopened;
}

/** Cancel every SAP item linked to each selected posted case without touching other cases in the same document. */
const isCancelledSapItem = value => value === true || value === 'true' || value === 'X' || value === 'x' || value === 1 || value === '1';

async function resolveCaseReversalItem(s4, original, document, year, responseItem, scenario) {
    if (!document || !year) return null;
    const rows = await s4.findDocumentItems(document, year, scenario, true);
    let matches = rows.filter(item => String(item.Material || '').trim() === String(original.Material || '').trim()
        && (!original.Batch || String(item.Batch || '').trim() === String(original.Batch).trim())
        && String(item.Plant || '').trim() === String(original.Plant || '').trim()
        && String(item.StorageLocation || '').trim() === String(original.StorageLocation || '').trim()
        && (original.QuantityInBaseUnit == null || !Number.isFinite(Number(item.QuantityInBaseUnit))
            || Math.abs(Math.abs(Number(item.QuantityInBaseUnit)) - Math.abs(Number(original.QuantityInBaseUnit))) < 0.0005));
    if (responseItem) matches = matches.filter(item => String(item.MaterialDocumentItem || '').trim() === String(responseItem).trim());
    return matches.length === 1 ? String(matches[0].MaterialDocumentItem || '').trim() || null : null;
}

async function resolveExistingCaseReversal(s4, reference, fallbackPostingDate) {
    if (typeof s4.listMaterialDocumentItems !== 'function') return null;
    const normalize = value => String(value || '').trim().replace(/^0+(?=\d)/, '');
    const rows = await s4.listMaterialDocumentItems({
        documentReferences: [{ MaterialDocument: reference.document, MaterialDocumentYear: reference.year }],
        plant: '', material: '', movementType: ''
    });
    const original = (rows || []).find(item =>
        String(item.MaterialDocumentYear || '').trim() === String(reference.year).trim()
        && normalize(item.MaterialDocument) === normalize(reference.document)
        && normalize(item.MaterialDocumentItem) === normalize(reference.item)
        && isCancelledSapItem(item.GoodsMovementIsCancelled));
    if (!original) return null;

    const reversalDocument = String(original.ReversalDocument || '').trim();
    const reversalYear = String(original.ReversalDocumentYear || '').trim();
    const reversalItem = String(original.ReversalDocumentItem || '').trim();
    const reversalPostingDate = original.ReversalPostingDate || null;
    const originalPostingDate = original.PostingDate || fallbackPostingDate || null;
    if (!reversalDocument || !/^\d{4}$/.test(reversalYear) || !reversalItem
        || !isIsoServiceDate(originalPostingDate) || !isIsoServiceDate(reversalPostingDate)) return null;

    return {
        OriginalPostingDate: originalPostingDate,
        ReversalDocument: reversalDocument,
        ReversalDocumentYear: reversalYear,
        ReversalDocumentItem: reversalItem,
        ReversalPostingDate: reversalPostingDate
    };
}

async function cancelCaseItems(ids, { reason = null } = {}) {
    const { ConsumptionRequests, BatchAllocations, CaseItemCancellations, DocumentCancellations } = E();
    const requestedIds = [...new Set((ids || []).filter(Boolean))];
    if (!requestedIds.length) return [];
    await postingHistory.ensureForRequests(requestedIds);
    const [selectedRows, allocations, itemCancellations, headerCancellations] = await Promise.all([
        SELECT.from(ConsumptionRequests).where({ ID: { in: requestedIds } }),
        SELECT.from(BatchAllocations).where({ Request_ID: { in: requestedIds } }),
        SELECT.from(CaseItemCancellations).where({ Request_ID: { in: requestedIds } }),
        SELECT.from(DocumentCancellations)
    ]);
    const rowsById = new Map(selectedRows.map(row => [row.ID, fromCodeFields(row)]));
    const allocationsByRequest = new Map(requestedIds.map(id => [id, []]));
    for (const allocation of allocations) {
        if (allocation.IsCurrent === false) continue;
        (allocationsByRequest.get(allocation.Request_ID) || []).push(allocation);
    }
    const itemCancellationByKey = new Map(itemCancellations.map(record => [
        `${record.Request_ID}|${record.PostingVersion}|${record.OriginalDocumentYear}|${record.OriginalDocument}|${record.OriginalDocumentItem}`,
        record
    ]));
    const headerCancelled = new Set(headerCancellations.filter(record => record.Status === 'Cancelled')
        .map(record => `${record.OriginalDocumentYear}|${record.OriginalDocument}`));
    const s4 = getS4Api();
    const outcomes = new Map();
    const reopenedIds = [];
    const cancelledIds = new Set();

    for (const id of requestedIds) {
        const row = rowsById.get(id);
        if (!row) { outcomes.set(id, { ID: id, Status: 'NotFound', Message: 'Case was not found.' }); continue; }
        if (row.Status !== 'Posted') {
            outcomes.set(id, result(row, 'Only a currently posted case can be cancelled.'));
            continue;
        }

        const currentAllocations = allocationsByRequest.get(id) || [];
        const unresolvedAllocations = currentAllocations.some(allocation => allocation.SAPMaterialDocument
            && allocation.SAPMaterialDocumentYear && !allocation.SAPMaterialDocumentItem);
        const rowItemCoveredByAllocation = currentAllocations.some(allocation =>
            allocation.SAPMaterialDocument === row.SAPMaterialDocument
            && allocation.SAPMaterialDocumentYear === row.SAPMaterialDocumentYear
            && allocation.SAPMaterialDocumentItem);
        if (unresolvedAllocations || (row.SAPMaterialDocument && row.SAPMaterialDocumentYear
            && !row.SAPMaterialDocumentItem && !rowItemCoveredByAllocation)) {
            outcomes.set(id, result(row, 'One or more SAP item references are missing. Refresh the SAP item numbers before cancelling.'));
            continue;
        }
        const refs = new Map();
        const addRef = (document, year, item) => {
            if (!document || !year || !item) return;
            const key = `${String(year).trim()}|${String(document).trim()}|${String(item).trim()}`;
            refs.set(key, { document: String(document), year: String(year), item: String(item).trim() });
        };
        addRef(row.SAPMaterialDocument, row.SAPMaterialDocumentYear, row.SAPMaterialDocumentItem);
        for (const allocation of currentAllocations)
            addRef(allocation.SAPMaterialDocument, allocation.SAPMaterialDocumentYear, allocation.SAPMaterialDocumentItem);
        if (!refs.size) {
            outcomes.set(id, result(row, 'The SAP material-document item reference is missing. Refresh the item numbers before cancelling.'));
            continue;
        }

        let failed = false;
        const reversalRefs = [];
        for (const ref of refs.values()) {
            const [year, document, item] = `${ref.year}|${ref.document}|${ref.item}`.split('|');
            if (headerCancelled.has(`${year}|${document}`)) continue;
            const key = `${id}|${Number(row.PostingVersion || 1)}|${year}|${document}|${item}`;
            let record = itemCancellationByKey.get(key);
            if (record?.Status === 'Cancelled') {
                reversalRefs.push(record);
                continue;
            }
            if (record?.Status === 'Processing') {
                failed = true;
                outcomes.set(id, result(row, `Cancellation of SAP item ${document}/${year}/${item} is processing; verify SAP before retrying.`));
                break;
            }

            try {
                const sapItems = await s4.findDocumentItems(ref.document, ref.year, row.PostingScenario, true);
                const sapItem = sapItems.find(itemRow => String(itemRow.MaterialDocumentItem || '').trim() === ref.item);
                if (!sapItem) throw new Error(`SAP item ${ref.document}/${ref.year}/${ref.item} could not be verified; no cancellation was sent.`);
                if (record?.Status === 'Uncertain' && !isCancelledSapItem(sapItem.GoodsMovementIsCancelled)) {
                    failed = true;
                    outcomes.set(id, result(row, `Cancellation of SAP item ${document}/${year}/${item} is uncertain and SAP does not confirm it as cancelled. No duplicate cancellation was sent.`));
                    break;
                }
                if (isCancelledSapItem(sapItem.GoodsMovementIsCancelled)) {
                    let reversal = null;
                    try {
                        reversal = await resolveExistingCaseReversal(s4, ref, row.SAPPostingDate);
                    } catch (lookupError) {
                        console.warn('[case-consumption] Could not reconcile existing SAP item reversal', lookupError.message || lookupError);
                    }
                    if (reversal) {
                        const values = {
                            OriginalPostingDate: reversal.OriginalPostingDate,
                            Status: 'Cancelled',
                            ReversalDocument: reversal.ReversalDocument,
                            ReversalDocumentYear: reversal.ReversalDocumentYear,
                            ReversalDocumentItem: reversal.ReversalDocumentItem,
                            ReversalPostingDate: reversal.ReversalPostingDate,
                            Message: `Existing SAP reversal ${reversal.ReversalDocument}/${reversal.ReversalDocumentYear}/${reversal.ReversalDocumentItem} was verified and synchronized.`
                        };
                        if (record?.ID) {
                            await UPDATE(CaseItemCancellations, record.ID).with(values);
                            record = { ...record, ...values };
                        } else {
                            const ID = cds.utils.uuid();
                            record = {
                                ID, Request_ID: id, PostingVersion: Number(row.PostingVersion || 1),
                                OriginalDocument: ref.document, OriginalDocumentYear: ref.year,
                                OriginalDocumentItem: ref.item, ...values,
                                Reason: reason ? String(reason).slice(0, 255) : null
                            };
                            await INSERT.into(CaseItemCancellations).entries(record);
                        }
                        itemCancellationByKey.set(key, record);
                        reversalRefs.push(record);
                        continue;
                    }
                    const message = 'SAP already marks this item cancelled, but its reversal reference is not recorded locally. No duplicate cancellation was sent; reconcile the reversal document before reposting.';
                    if (record?.ID) await UPDATE(CaseItemCancellations, record.ID).with({ Status: 'Uncertain', Message: message });
                    else {
                        const ID = cds.utils.uuid();
                        await INSERT.into(CaseItemCancellations).entries({
                            ID, Request_ID: id, PostingVersion: Number(row.PostingVersion || 1),
                            OriginalDocument: ref.document, OriginalDocumentYear: ref.year,
                            OriginalDocumentItem: ref.item, OriginalPostingDate: row.SAPPostingDate || null,
                            Status: 'Uncertain', Reason: reason ? String(reason).slice(0, 255) : null, Message: message
                        });
                    }
                    failed = true;
                    outcomes.set(id, result(row, message));
                    break;
                }

                const originalPostingDate = await s4.getMaterialDocumentPostingDate(ref.document, ref.year, row.PostingScenario);
                if (!isIsoServiceDate(originalPostingDate))
                    throw new Error(`Original SAP PostingDate could not be determined for ${ref.document}/${ref.year}; no cancellation was sent.`);

                const base = {
                    Request_ID: id,
                    PostingVersion: Number(row.PostingVersion || 1),
                    OriginalDocument: ref.document,
                    OriginalDocumentYear: ref.year,
                    OriginalDocumentItem: ref.item,
                    OriginalPostingDate: originalPostingDate,
                    Status: 'Processing',
                    AttemptCount: Number(record?.AttemptCount || 0) + 1,
                    Reason: reason ? String(reason).slice(0, 255) : null,
                    Message: null
                };
                if (record?.ID) {
                    await UPDATE(CaseItemCancellations, record.ID).with(base);
                    record = { ...record, ...base };
                } else {
                    const ID = cds.utils.uuid();
                    try {
                        await INSERT.into(CaseItemCancellations).entries({ ID, ...base });
                    } catch (insertError) {
                        const concurrent = await SELECT.one.from(CaseItemCancellations).where({
                            Request_ID: id,
                            PostingVersion: Number(row.PostingVersion || 1),
                            OriginalDocument: ref.document,
                            OriginalDocumentYear: ref.year,
                            OriginalDocumentItem: ref.item
                        });
                        if (!concurrent) {
                            insertError.itemCancellationPersistFailed = true;
                            throw insertError;
                        }
                        itemCancellationByKey.set(key, concurrent);
                        failed = true;
                        outcomes.set(id, result(row, `SAP item ${ref.document}/${ref.year}/${ref.item} is already being cancelled. Refresh before retrying.`));
                        break;
                    }
                    record = { ID, ...base };
                    itemCancellationByKey.set(key, record);
                }

                if (failed) break;

                let cancellationSent = false;
                let response;
                try {
                    cancellationSent = true;
                    response = await s4.cancelMaterialDocumentItem({
                        MaterialDocument: ref.document,
                        MaterialDocumentYear: ref.year,
                        MaterialDocumentItem: ref.item,
                        PostingDate: originalPostingDate,
                        PostingScenario: row.PostingScenario
                    });
                } catch (error) {
                    if (error instanceof NotConfiguredError) throw error;
                    if (cancellationSent && error.uncertain !== false) error.cancellationUncertain = true;
                    throw error;
                }
                if (!response?.success) {
                    const message = String(response?.Message || 'SAP rejected the item cancellation.').slice(0, 500);
                    await UPDATE(CaseItemCancellations, record.ID).with({ Status: 'Failed', Message: message });
                    failed = true;
                    outcomes.set(id, result(row, message));
                    break;
                }
                const reversalDocument = String(response.MaterialDocument || '').trim();
                const reversalYear = String(response.MaterialDocumentYear || '').trim();
                let reversalItem = null;
                let reversalPostingDate = response.ReversalPostingDate || null;
                try {
                    reversalItem = await resolveCaseReversalItem(s4, sapItem, reversalDocument, reversalYear,
                        response.MaterialDocumentItem, row.PostingScenario);
                } catch (lookupError) {
                    console.warn('[case-consumption] Could not resolve reversal item reference', lookupError.message || lookupError);
                }
                if (!reversalPostingDate && reversalDocument && reversalYear) {
                    try { reversalPostingDate = await s4.getMaterialDocumentPostingDate(reversalDocument, reversalYear, row.PostingScenario); }
                    catch { reversalPostingDate = null; }
                }
                let refreshedOriginals;
                try { refreshedOriginals = await s4.findDocumentItems(ref.document, ref.year, row.PostingScenario, true); }
                catch (verifyError) {
                    const message = `SAP accepted cancellation but original item ${ref.document}/${ref.year}/${ref.item} could not be re-read: ${String(verifyError.message || verifyError).slice(0, 300)}`;
                    await UPDATE(CaseItemCancellations, record.ID).with({ Status: 'Uncertain', ReversalDocument: reversalDocument || null,
                        ReversalDocumentYear: reversalYear || null, ReversalDocumentItem: reversalItem || null,
                        ReversalPostingDate: reversalPostingDate || null, Message: message });
                    failed = true;
                    outcomes.set(id, result(row, message));
                    break;
                }
                const refreshedOriginal = refreshedOriginals.find(itemRow => String(itemRow.MaterialDocumentItem || '').trim() === ref.item);
                if (!isCancelledSapItem(refreshedOriginal?.GoodsMovementIsCancelled) || !reversalDocument || !reversalYear
                    || !reversalItem || !reversalPostingDate) {
                    const message = `SAP item cancellation for ${ref.document}/${ref.year}/${ref.item} could not be verified with its original and reversal document item references.`;
                    await UPDATE(CaseItemCancellations, record.ID).with({ Status: 'Uncertain', ReversalDocument: reversalDocument || null,
                        ReversalDocumentYear: reversalYear || null, ReversalDocumentItem: reversalItem || null,
                        ReversalPostingDate: reversalPostingDate || null, Message: message });
                    failed = true;
                    outcomes.set(id, result(row, message));
                    break;
                }
                const values = {
                    Status: 'Cancelled',
                    ReversalDocument: reversalDocument,
                    ReversalDocumentYear: reversalYear,
                    ReversalDocumentItem: reversalItem,
                    ReversalPostingDate: reversalPostingDate,
                    Message: String(response.Message || 'SAP material-document item cancelled successfully.').slice(0, 500)
                };
                await UPDATE(CaseItemCancellations, record.ID).with(values);
                record = { ...record, ...values };
                itemCancellationByKey.set(key, record);
                reversalRefs.push(record);
            } catch (error) {
                if (error.itemCancellationPersistFailed) {
                    failed = true;
                    outcomes.set(id, result(row, `The item-cancellation audit record could not be saved, so no SAP cancellation was sent: ${String(error.message || error).slice(0, 300)}`));
                    break;
                }
                const status = error.cancellationUncertain ? 'Uncertain' : 'Failed';
                const message = String(error.message || error).slice(0, 500);
                if (record?.ID) await UPDATE(CaseItemCancellations, record.ID).with({ Status: status, Message: message });
                else {
                    const ID = cds.utils.uuid();
                    const values = {
                        ID, Request_ID: id, PostingVersion: Number(row.PostingVersion || 1),
                        OriginalDocument: ref.document, OriginalDocumentYear: ref.year,
                        OriginalDocumentItem: ref.item, Status: status,
                        Reason: reason ? String(reason).slice(0, 255) : null, Message: message
                    };
                    await INSERT.into(CaseItemCancellations).entries(values);
                    itemCancellationByKey.set(key, values);
                }
                failed = true;
                outcomes.set(id, result(row, message));
                break;
            }
        }

        if (!failed) {
            const refsCancelled = [...refs.values()].every(ref => headerCancelled.has(`${ref.year}|${ref.document}`)
                || itemCancellationByKey.get(`${id}|${Number(row.PostingVersion || 1)}|${ref.year}|${ref.document}|${ref.item}`)?.Status === 'Cancelled');
            if (refsCancelled) {
                const firstReversal = reversalRefs.find(item => item.ReversalDocument);
                await postingHistory.markRequestVersionReversed({
                    requestId: id, postingVersion: row.PostingVersion,
                    originalPostingDate: row.SAPPostingDate,
                    reversalDocument: firstReversal?.ReversalDocument,
                    reversalYear: firstReversal?.ReversalDocumentYear,
                    reversalPostingDate: firstReversal?.ReversalPostingDate
                });
                cancelledIds.add(id);
                reopenedIds.push(id);
                outcomes.set(id, result(row, 'All SAP items for the case were cancelled successfully. Recalculating the case for reposting.'));
            }
        }
        if (failed && !outcomes.has(id)) outcomes.set(id, result(row, 'One or more SAP items could not be cancelled. The case remains posted and cannot be reposted yet.'));
    }

    const reopened = await reopenCancelledRows(reopenedIds);
    if (reopened.length) {
        const recalculated = await calculateRows(reopened);
        for (const item of recalculated) outcomes.set(item.ID, item);
    }
    return requestedIds.map(id => ({
        ...(outcomes.get(id) || { ID: id, Status: 'NotFound', Message: 'Case was not found.' }),
        CancellationSucceeded: cancelledIds.has(id)
    }));
}

// ---------------------------------------------------------------- posting
async function postSelected(ids) {
    const { ConsumptionRequests, PostingLogs, BatchAllocations } = E();
    const s4 = getS4Api();
    const requestedIds = [...new Set(ids || [])];
    const selectedRows = requestedIds.length
        ? await SELECT.from(ConsumptionRequests).where({ ID: { in: requestedIds } }).orderBy('ID').forUpdate() : [];
    const rowsById = new Map(selectedRows.map(row => [row.ID, fromCodeFields(row)]));
    const resultById = new Map();
    // NM primary postings are grouped by service date + SAP material so waste
    // cannot be separated from only part of that material's daily consumption.
    // Normal rows are intentionally posted from the user's selection only.
    const byDailyGroup = new Map();
    const alreadyPostedNuclearDates = new Set();

    for (const id of requestedIds) {
        const row = rowsById.get(id);
        if (!row) { resultById.set(id, { ID: id, Status: 'NotFound', Message: 'Row not found' }); continue; }
        if (row.Status === 'PostingBlocked') {
            resultById.set(id, result(row, 'Posting manually blocked; unblock this item before posting.')); continue;
        }
        if (row.Status === 'Posted' || row.SAPMaterialDocument) {
            resultById.set(id, result(row, 'Already posted - existing SAP result returned'));
            if (row.ServiceDate && isNuclearCase(row)) alreadyPostedNuclearDates.add(serviceDateKey(row.ServiceDate));
            continue;
        }
        if (!row.ServiceDate) { resultById.set(id, result({ ...row, Status: 'Blocked' }, 'Service Date is required for daily posting')); continue; }
        const date = serviceDateKey(row.ServiceDate);
        const scenario = primaryScenarioFor(row);
        if (scenario === 'NuclearConsumption' && !String(row.Material || '').trim()) {
            resultById.set(id, result({ ...row, Status: 'Blocked' }, 'Resolve the SAP material before posting the NM cases for this day.'));
            continue;
        }
        const material = scenario === 'NuclearConsumption' ? String(row.Material).trim() : null;
        const key = scenario === 'NuclearConsumption'
            ? `${date}|${scenario}|${material}`
            : `${date}|${scenario}`;
        if (!byDailyGroup.has(key)) byDailyGroup.set(key, { serviceDate: date, scenario, material, rows: [] });
        byDailyGroup.get(key).rows.push(row);
    }

    const markGroup = async (rows, status, message, outcome) => {
        const clean = String(message || '').slice(0, 500);
        for (const row of rows) {
            await UPDATE(ConsumptionRequests, row.ID).with({ Status: status, ErrorMessage: clean });
            await INSERT.into(PostingLogs).entries({
                Request_ID: row.ID, Scenario: row.PostingScenario,
                IdempotencyKey: row.IdempotencyKey, Outcome: outcome, Message: clean
            });
            resultById.set(row.ID, result({ ...row, Status: status, ErrorMessage: clean }, clean));
        }
    };

    for (const { serviceDate, scenario, material, rows: initiallySelected } of byDailyGroup.values()) {
        const allDateRows = await SELECT.from(ConsumptionRequests).where({ ServiceDate: serviceDate });
        const activeGroupRows = allDateRows.filter(row => !['Excluded', 'Reversed', 'PostingBlocked'].includes(row.Status)
            && primaryScenarioFor(row) === scenario
            && (scenario !== 'NuclearConsumption' || String(row.Material || '').trim() === material));
        const groupLabel = scenario === 'NuclearConsumption' ? 'NM' : 'Normal';
        const postedRows = scenario === 'NuclearConsumption'
            ? activeGroupRows.filter(row => row.Status === 'Posted' || row.SAPMaterialDocument)
            : [];
        if (postedRows.length && postedRows.length < activeGroupRows.length) {
            await markGroup(initiallySelected, 'Blocked',
                `Some ${groupLabel} cases for material ${material} on ${serviceDate} are already posted. Do not post a second partial document; reconcile the existing SAP document first.`, 'BusinessError');
            continue;
        }

        const selectedIds = new Set(initiallySelected.map(row => row.ID));
        const missing = scenario === 'NuclearConsumption'
            ? activeGroupRows.filter(row => !selectedIds.has(row.ID))
            : [];
        if (missing.length) {
            const message = `Select all ${activeGroupRows.length} active NM cases for material ${material} on ${serviceDate} together so the daily waste is calculated from the complete material consumption.`;
            for (const row of initiallySelected) resultById.set(row.ID, result({ ...row, Status: 'Blocked' }, message));
            continue;
        }

        const rowsToPost = scenario === 'NuclearConsumption' ? activeGroupRows : initiallySelected;
        await calculateRows(rowsToPost.map(row => row.ID));
        const dayRows = (await SELECT.from(ConsumptionRequests).where({ ID: { in: rowsToPost.map(row => row.ID) } }))
            .map(row => fromCodeFields(row));
        if (dayRows.some(row => row.Status !== 'Ready')) {
            for (const row of dayRows) resultById.set(row.ID, result(row));
            continue;
        }

        const missingLocation = dayRows.find(row => remotePostingEnabled(row.PostingScenario)
            && (!String(row.Plant || '').trim() || !String(row.StorageLocation || '').trim()));
        if (missingLocation) {
            await markGroup(dayRows, 'Blocked',
                'Remote posting requires a valid Plant and Storage Location for every case in the daily document.', 'BusinessError');
            continue;
        }
        const configIssues = dayRows.flatMap(row => getRemotePostingConfigIssues({ scenario: row.PostingScenario }));
        if (configIssues.length) {
            await markGroup(dayRows, 'Blocked', V.msg(configIssues), 'BusinessError');
            continue;
        }

        const movementByScenario = new Map();
        const planByRequest = new Map();
        for (const row of dayRows) {
            if (!movementByScenario.has(row.PostingScenario)) {
                movementByScenario.set(row.PostingScenario,
                    await SELECT.one.from(E().MovementTypeConfig).where({ Scenario: row.PostingScenario }));
            }
            const movement = movementByScenario.get(row.PostingScenario);
            const allocations = (await SELECT.from(BatchAllocations).where({ Request_ID: row.ID }).orderBy('Sequence'))
                .filter(allocation => allocation.IsCurrent !== false);
            const planned = allocations.length ? allocations.map(allocation => ({
                allocation,
                quantity: allocation.Quantity ?? allocation.Vials, unit: allocation.Unit || row.PostingUnit, batch: allocation.Batch,
                sled: allocation.ShelfLifeExpirationDate
            })) : [{
                allocation: null,
                quantity: row.PostingQuantity ?? row.Quantity, unit: row.PostingUnit || row.EntryUnit, batch: null, sled: null
            }];
            const items = planned.map(line => ({
                GoodsMovementType: movement.GoodsMovementType,
                Material: row.Material, Plant: row.Plant, StorageLocation: row.StorageLocation,
                Quantity: line.quantity, EntryUnit: line.unit, ...(line.batch ? { Batch: line.batch } : {}),
                CaseId: row.CaseId, Hospital: row.Hospital, Modality: row.Modality,
                Equipment: row.Equipment || '', ScanType: row.ScanType
            }));
            planByRequest.set(row.ID, { row, planned, items });
        }

        const baseGroupKey = payload.idempotencyKey([`CASE-DAY-${scenario}`, serviceDate, material || '',
        ...dayRows.map(row => `${row.ID}:${row.PostingVersion || 1}:${row.IdempotencyKey || ''}`).sort()]);
        const batchManagedRows = dayRows.filter(row =>
            planByRequest.get(row.ID).planned.some(line => String(line.batch || '').trim()));
        const unbatchedRows = dayRows.filter(row => !batchManagedRows.some(batchRow => batchRow.ID === row.ID));
        const hasBatchInNormalGroup = batchManagedRows.length > 0
            || activeGroupRows.some(row => String(row.Batch || '').trim());
        const splitUnbatchedCases = scenario === 'Normal' && hasBatchInNormalGroup && unbatchedRows.length > 0;
        const documentGroups = splitUnbatchedCases
            ? [
                ...(batchManagedRows.length ? [{ kind: 'BATCH-MANAGED', rows: batchManagedRows }] : []),
                ...unbatchedRows.map(row => ({ kind: `UNBATCHED-${row.ID}`, rows: [row] }))
            ]
            : [{ kind: 'ALL-CASES', rows: dayRows }];

        for (const documentGroup of documentGroups) {
            const documentRows = documentGroup.rows;
            const documentPlans = new Map();
            const itemPayloads = [];
            for (const row of documentRows) {
                const plan = planByRequest.get(row.ID);
                const start = itemPayloads.length;
                itemPayloads.push(...plan.items);
                documentPlans.set(row.ID, { ...plan, start, count: plan.items.length });
            }
            const invalidLine = itemPayloads.findIndex(item =>
                !String(item.Material || '').trim()
                || !String(item.Plant || '').trim()
                || !String(item.StorageLocation || '').trim()
                || !String(item.GoodsMovementType || '').trim()
                || !String(item.EntryUnit || '').trim()
                || (scenario === 'NuclearConsumption' && !String(item.Batch || '').trim())
                || !Number.isFinite(Number(item.Quantity))
                || !(Number(item.Quantity) > 0));
            if (invalidLine >= 0) {
                const line = String((invalidLine + 1) * 10).padStart(6, '0');
                await markGroup(documentRows, 'Blocked',
                    `Material-document line ${line} has missing material, plant, storage location, movement type, unit, Nuclear batch, or a non-positive quantity. Recalculate the cases and verify batch stock before posting.`,
                    'BusinessError');
                continue;
            }
            const groupKey = splitUnbatchedCases
                ? payload.idempotencyKey([`CASE-DAY-${scenario}`, serviceDate, material || '', documentGroup.kind,
                    ...documentRows.map(row => `${row.ID}:${row.PostingVersion || 1}:${row.IdempotencyKey || ''}`).sort()])
                : baseGroupKey;
            const body = payload.dailyPrimary(serviceDate, itemPayloads, groupKey, scenario, material);
            const dailyGroupKey = body.DailyGroupKey;
            let response;
            try {
                response = await s4.postMaterialDocument(body);
            } catch (error) {
                if (error instanceof NotConfiguredError) {
                    await markGroup(documentRows, 'Blocked', error.message, 'BusinessError');
                    continue;
                }
                let confirmations = [];
                try {
                    confirmations = await Promise.all(documentRows.map(row =>
                        s4.findResultByCaseId(groupKey, row.PostingScenario, row.CaseId)));
                } catch (lookupError) {
                    const message = `SAP posting result is uncertain. Do not retry until the daily document is checked in SAP. ${lookupError.message}`;
                    await markGroup(documentRows, 'Blocked', message, 'TechnicalError');
                    continue;
                }
                const confirmed = confirmations.filter(Boolean);
                const docKeys = new Set(confirmed.map(item => `${item.MaterialDocumentYear}/${item.MaterialDocument}`));
                if (confirmations.length === documentRows.length && confirmed.length === documentRows.length && docKeys.size === 1) {
                    response = { ...confirmed[0], success: true, Items: [], Message: 'Existing daily SAP material document confirmed by Case ID' };
                } else {
                    const message = confirmed.length
                        ? 'SAP posting result is uncertain and only some cases for this document were found. The cases are blocked; verify SAP before retrying.'
                        : 'No SAP material document was found by Case ID after an uncertain POST. The cases are blocked; verify SAP before retrying.';
                    await markGroup(documentRows, 'Blocked', message, 'TechnicalError');
                    continue;
                }
            }

            if (!response?.success) {
                await markGroup(documentRows, 'Error', response?.Message || 'SAP rejected the daily goods issue', 'BusinessError');
                continue;
            }

            let sapItems = response.Items || [];
            if (!sapItems.length && remotePostingEnabled(scenario) && s4.findDocumentItems) {
                try { sapItems = await s4.findDocumentItems(response.MaterialDocument, response.MaterialDocumentYear, scenario); }
                catch (error) { log.warn('Could not read SAP item numbers for the posted daily document', { serviceDate, message: error.message }); }
            }
            const caseField = String(cfg().s4?.goodsIssueCaseLookupField || 'YY1_CaseID_MMI');
            const usedSapItems = new Set();
            for (const row of documentRows) {
                const plan = documentPlans.get(row.ID);
                const assigned = [];
                for (let offset = 0; offset < plan.count; offset++) {
                    const wanted = plan.planned[offset];
                    let sapItem;
                    if (response.Items?.length) {
                        sapItem = response.Items[plan.start + offset] || null;
                    } else {
                        const matchesLine = item => String(item.Material || '') === String(row.Material || '')
                            && String(item.Batch || '') === String(wanted.batch || '')
                            && (!Number.isFinite(Number(item.QuantityInBaseUnit))
                                || Math.abs(Number(item.QuantityInBaseUnit) - Number(wanted.quantity)) < 0.0005);
                        let index = sapItems.findIndex((item, itemIndex) => !usedSapItems.has(itemIndex)
                            && String(item[caseField] || '') === String(row.CaseId || '') && matchesLine(item));
                        if (index < 0) index = sapItems.findIndex((item, itemIndex) => !usedSapItems.has(itemIndex) && matchesLine(item));
                        if (index >= 0) { usedSapItems.add(index); sapItem = sapItems[index]; }
                    }
                    assigned.push(sapItem?.MaterialDocumentItem ? String(sapItem.MaterialDocumentItem) : null);
                    if (wanted?.allocation) await UPDATE(BatchAllocations, wanted.allocation.ID).with({
                        SAPMaterialDocument: response.MaterialDocument,
                        SAPMaterialDocumentYear: response.MaterialDocumentYear,
                        SAPMaterialDocumentItem: sapItem?.MaterialDocumentItem ? String(sapItem.MaterialDocumentItem) : null
                    });
                }
                const firstItem = assigned.find(Boolean) || null;
                const batchDetails = plan.planned.filter(line => line.allocation).map((line, index) => {
                    const quantity = calc.r(Number(line.quantity)).toFixed(3);
                    const sled = line.sled ? ` (SLED ${line.sled})` : '';
                    const item = assigned[index] ? ` - SAP item ${assigned[index]}` : '';
                    return `${line.batch}: ${quantity} ${line.unit}${sled}${item}`;
                }).join('\n');
                const itemWarning = assigned.some(item => !item)
                    ? 'SAP item number could not be read from the created document.' : null;
                const message = [response.Message || 'SAP material document created successfully', itemWarning].filter(Boolean).join('. ');
                await UPDATE(ConsumptionRequests, row.ID).with({
                    Status: 'Posted', ErrorMessage: itemWarning,
                    SAPMaterialDocument: response.MaterialDocument, SAPMaterialDocumentYear: response.MaterialDocumentYear,
                    SAPPostingDate: serviceDate,
                    SAPMaterialDocumentItem: firstItem, DailyGroupKey: dailyGroupKey,
                    PrimaryDocumentReference: `${response.MaterialDocument}/${response.MaterialDocumentYear}/${firstItem || ''}`,
                    ...(plan.planned.some(line => line.allocation) ? { BatchDetails: batchDetails } : {})
                });
                await INSERT.into(PostingLogs).entries({
                    Request_ID: row.ID, Scenario: row.PostingScenario,
                    PostingVersion: Number(row.PostingVersion || 1),
                    IdempotencyKey: groupKey, Outcome: 'Success', Message: message.slice(0, 500),
                    SAPMaterialDocument: response.MaterialDocument, SAPMaterialDocumentYear: response.MaterialDocumentYear,
                    SAPMaterialDocumentItem: firstItem
                });
                await postingHistory.recordPosting({
                    requestId: row.ID,
                    postingVersion: row.PostingVersion,
                    scenario: row.PostingScenario,
                    document: response.MaterialDocument,
                    year: response.MaterialDocumentYear,
                    item: firstItem,
                    items: assigned,
                    postingDate: serviceDate
                });
                resultById.set(row.ID, result({
                    ...row, Status: 'Posted', SAPMaterialDocument: response.MaterialDocument,
                    SAPMaterialDocumentYear: response.MaterialDocumentYear, SAPMaterialDocumentItem: firstItem
                }, message));
            }
        }

        const nuclearRows = dayRows.filter(row => ['NuclearLiquid', 'NuclearPowder'].includes(row.MaterialClass));
        if (nuclearRows.length) {
            let wasteResult;
            try {
                const scopes = new Map(nuclearRows.map(row => [`${row.Material}|${row.Plant}|${row.StorageLocation}`, row]));
                const closes = [];
                for (const row of scopes.values()) closes.push(await require('./daily-close').executeDailyClose(serviceDate,
                    { material: row.Material, plant: row.Plant, storageLocation: row.StorageLocation }));
                wasteResult = closes.length === 1 ? closes[0] : {
                    Status: closes.every(close => ['Posted', 'NoWaste'].includes(close.Status)) ? 'Posted' : 'Incomplete',
                    Message: closes.map(close => close.Message).filter(Boolean).join('; ')
                };
            }
            catch (error) { wasteResult = { Status: 'Error', Message: error.message }; }
            const wasteMessage = ['Posted', 'NoWaste'].includes(wasteResult?.Status)
                ? `Daily waste: ${wasteResult.Status}${wasteResult.SAPMaterialDocument ? ` - ${wasteResult.SAPMaterialDocument}` : ''}`
                : `Daily waste ${wasteResult?.Status || 'Error'}: ${wasteResult?.Message || 'could not be posted'}`;
            for (const row of nuclearRows) {
                const prior = resultById.get(row.ID);
                if (prior) prior.Message = [prior.Message, wasteMessage].filter(Boolean).join('; ');
            }
        }
    }

    for (const serviceDate of alreadyPostedNuclearDates) {
        const allDateRows = await SELECT.from(ConsumptionRequests).where({ ServiceDate: serviceDate });
        const activeNuclearRows = allDateRows.filter(row => !['Excluded', 'Reversed', 'PostingBlocked'].includes(row.Status) && isNuclearCase(row));
        if (!activeNuclearRows.length) continue;
        let wasteResult;
        try { wasteResult = await require('./daily-close').executeDailyClose(serviceDate); }
        catch (error) { wasteResult = { Status: 'Error', Message: error.message }; }
        const message = ['Posted', 'NoWaste'].includes(wasteResult?.Status)
            ? `Daily waste: ${wasteResult.Status}${wasteResult.SAPMaterialDocument ? ` - ${wasteResult.SAPMaterialDocument}` : ''}`
            : `Daily waste ${wasteResult?.Status || 'Error'}: ${wasteResult?.Message || 'could not be posted'}`;
        for (const id of requestedIds) {
            const row = rowsById.get(id);
            if (row && serviceDateKey(row.ServiceDate) === serviceDate
                && ['NuclearLiquid', 'NuclearPowder'].includes(row.MaterialClass)) {
                const prior = resultById.get(id);
                if (prior) prior.Message = [prior.Message, message].filter(Boolean).join('; ');
            }
        }
    }

    for (const date of new Set(selectedRows.map(row => row.ServiceDate).filter(Boolean)))
        await require('./daily-close').refreshWasteEstimates(date);
    return requestedIds.map(id => resultById.get(id) || { ID: id, Status: 'NotFound', Message: 'Row not found' });
}

/** Backfill missing item numbers on already-posted cases from their exact SAP document. */
async function refreshSapDocumentItems({ dateFrom, dateTo } = {}) {
    const { ConsumptionRequests, BatchAllocations } = E();
    const s4 = getS4Api();
    if (Boolean(dateFrom) !== Boolean(dateTo)) throw new Error('Both dateFrom and dateTo are required for a period item-number refresh');
    const postedQuery = dateFrom && dateTo
        ? SELECT.from(ConsumptionRequests).where({ Status: 'Posted', ServiceDate: { between: dateFrom, and: dateTo } })
        : SELECT.from(ConsumptionRequests).where({ Status: 'Posted' });
    const posted = await postedQuery;
    const candidates = [];
    for (const row of posted) {
        if (!row.SAPMaterialDocument || !row.SAPMaterialDocumentYear || !remotePostingEnabled(row.PostingScenario)) continue;
        const allocations = (await SELECT.from(BatchAllocations).where({ Request_ID: row.ID }).orderBy('Sequence'))
            .filter(allocation => allocation.IsCurrent !== false);
        if (!row.SAPMaterialDocumentItem || allocations.some(allocation => !allocation.SAPMaterialDocumentItem))
            candidates.push({ ...fromCodeFields(row), allocations });
    }
    const groups = new Map();
    for (const row of candidates) {
        const key = `${row.PostingScenario}|${row.SAPMaterialDocumentYear}|${row.SAPMaterialDocument}`;
        if (!groups.has(key)) groups.set(key, []);
        groups.get(key).push(row);
    }

    const out = [];
    const caseField = String(cfg().s4?.goodsIssueCaseLookupField || 'YY1_CaseID_MMI');
    for (const rows of groups.values()) {
        const first = rows[0];
        let sapItems = [];
        try { sapItems = await s4.findDocumentItems(first.SAPMaterialDocument, first.SAPMaterialDocumentYear, first.PostingScenario); }
        catch (error) {
            for (const row of rows) out.push(result(row, `Could not refresh SAP item numbers: ${error.message}`));
            continue;
        }
        const used = new Set();
        for (const row of rows) {
            const planned = row.allocations.length ? row.allocations.map(allocation => ({
                allocation, batch: allocation.Batch,
                quantity: allocation.Quantity ?? allocation.Vials
            })) : [{
                allocation: null, batch: row.Batch || null,
                quantity: row.PostingQuantity ?? row.Quantity
            }];
            const itemNumbers = [];
            for (const line of planned) {
                const matches = item => String(item.Material || '') === String(row.Material || '')
                    && String(item.Batch || '') === String(line.batch || '')
                    && (!Number.isFinite(Number(item.QuantityInBaseUnit))
                        || Math.abs(Number(item.QuantityInBaseUnit) - Number(line.quantity)) < 0.0005);
                let index = sapItems.findIndex((item, i) => !used.has(i)
                    && String(item[caseField] || '') === String(row.CaseId || '') && matches(item));
                if (index < 0) index = sapItems.findIndex((item, i) => !used.has(i) && matches(item));
                const item = index >= 0 ? sapItems[index] : null;
                if (index >= 0) used.add(index);
                const itemNumber = item?.MaterialDocumentItem ? String(item.MaterialDocumentItem) : null;
                itemNumbers.push(itemNumber);
                if (line.allocation) {
                    await UPDATE(BatchAllocations, line.allocation.ID).with({
                        SAPMaterialDocument: row.SAPMaterialDocument,
                        SAPMaterialDocumentYear: row.SAPMaterialDocumentYear, SAPMaterialDocumentItem: itemNumber
                    });
                }
            }
            const firstItem = itemNumbers.find(Boolean) || row.SAPMaterialDocumentItem;
            if (firstItem !== row.SAPMaterialDocumentItem)
                await UPDATE(ConsumptionRequests, row.ID).with({
                    SAPMaterialDocumentItem: firstItem,
                    PrimaryDocumentReference: `${row.SAPMaterialDocument}/${row.SAPMaterialDocumentYear}/${firstItem || ''}`
                });
            const refreshed = await SELECT.one.from(ConsumptionRequests).where({ ID: row.ID });
            out.push(result(fromCodeFields(refreshed), itemNumbers.some(Boolean)
                ? `SAP item numbers refreshed from document ${row.SAPMaterialDocument}`
                : `No matching SAP item was found in document ${row.SAPMaterialDocument}`));
        }
    }
    return out;
}

// ---------------------------------------------------------------- batch lookup helpers
const determineLiquidBatch = serviceDate => calc.liquidBatchFromServiceDate(serviceDate);
async function determinePowderBatch({ material, hospital, modality, vials }) {
    let location;
    if (remoteReadsEnabled()) {
        const matches = await slocApi.findByHospitalAndModality(hospital, modality, '1100');
        if (matches.length !== 1) return [];
        location = matches[0];
    } else {
        const matches = await SELECT.from(E().HospitalModalityMap).where({
            Hospital_Code: hospital, Modality_Code: modality,
            Plant: '1100', Active: true
        });
        if (matches.length !== 1) return [];
        location = matches[0];
    }
    const batches = await getS4Api().listBatchStock({ material, plant: location.Plant, storageLocation: location.StorageLocation });
    const pick = calc.fefoSelect(batches, vials);
    return pick.allocations.map(item => ({ Batch: item.batch, ShelfLifeExpirationDate: item.shelfLifeExpirationDate, Vials: item.vials }));
}

module.exports = {
    receiveFromRis, prepareRow, calculateRows, postSelected, cancelCaseItems, refreshSapDocumentItems,
    setPostingBlock, attachWasteDocuments,
    reopenCancelledRows,
    attachPostingHistory: postingHistory.attachToCases,
    determineLiquidBatch, determinePowderBatch, OPEN
};
