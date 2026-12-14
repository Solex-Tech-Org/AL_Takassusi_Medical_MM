'use strict';
/** Builds the canonical business payload from FSD 6.3 before the SAP adapter maps it. */
const crypto = require('crypto');
const idempotencyKey = parts => crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 40);

const baseHeader = h => ({
    MaterialDocumentHeaderText: h.text,            // never contains patient name
    ExternalDocumentId: h.externalId, IdempotencyKey: h.key, CorrelationId: h.correlationId,
    PostingScenario: h.scenario, PostingCategory: h.category,
    PostingDate: h.postingDate, DocumentDate: h.documentDate, ServiceDate: h.serviceDate,
    GoodsMovementCode: h.goodsMovementCode
});

function casePrimary(row, lines, mv) {
    const nuclear = row.PostingScenario === 'NuclearConsumption';
    return {
        ...baseHeader({
            text: `AAML ${row.PostingScenario} ${row.CaseId}`, externalId: row.ExternalDocumentId, key: row.IdempotencyKey,
            correlationId: row.CorrelationId, scenario: row.PostingScenario, category: nuclear ? 'NMConsumption' : undefined,
            postingDate: row.ServiceDate, documentDate: row.ServiceDate, serviceDate: row.ServiceDate, goodsMovementCode: mv.GoodsMovementCode
        }),
        CaseId: row.CaseId, Hospital: row.Hospital, Modality: row.Modality,
        ...(nuclear && { ActualMci: row.ActualMci, MaximumMciPerVial: row.MaximumMciPerVial, NMConsumptionModel: row.NuclearModel }),
        Items: lines.map((l, i) => ({
            MaterialDocumentLine: i + 1, GoodsMovementType: mv.GoodsMovementType, Material: row.Material,
            Plant: row.Plant, StorageLocation: row.StorageLocation, Quantity: l.quantity, EntryUnit: l.unit, Batch: l.batch, BatchSource: l.batchSource,
            CaseId: row.CaseId, Hospital: row.Hospital, Modality: row.Modality,
            Equipment: row.Equipment ?? '', ScanType: row.ScanType
        }))
    };
}

/**
 * Build a primary consumption document. NM uses a material-specific daily
 * group; Normal uses the selected-case request group so later Normal cases
 * on that date can be posted independently.
 */
function dailyPrimary(serviceDate, items, key, scenario = 'NuclearConsumption', material = '') {
    const nuclear = scenario === 'NuclearConsumption';
    const group = nuclear ? 'NM' : 'NORMAL';
    const scope = nuclear ? String(material || '') : String(key || '');
    const scopeHash = crypto.createHash('sha256').update(scope).digest('hex').slice(0, 10);
    const dailyGroupKey = `${serviceDate}-${group}-${scopeHash}`;
    return {
        ...baseHeader({
            text: `${nuclear ? 'AAML NM Consumption' : 'AAML Normal Consumption'} ${serviceDate}`,
            externalId: `AAML-CONSUMPTION-${group}-${serviceDate}-${scopeHash}`, key,
            correlationId: dailyGroupKey, scenario, category: scenario === 'NuclearConsumption' ? 'NMConsumption' : undefined,
            postingDate: serviceDate, documentDate: serviceDate, serviceDate, goodsMovementCode: '03'
        }),
        DailyGroupKey: dailyGroupKey,
        Items: items.map((item, i) => ({ MaterialDocumentLine: (i + 1) * 10, ...item }))
    };
}

function wastePosting(close, allocs, mv, key, postingDate) {
    const scopeSuffix = close.DailyGroupKey && close.DailyGroupKey !== close.ServiceDate
        ? `-${idempotencyKey([close.DailyGroupKey]).slice(0, 10)}` : '';
    return {
        ...baseHeader({
            text: `AAML NM Waste ${close.ServiceDate}`, externalId: `AAML-WASTE-${close.ServiceDate}${scopeSuffix}-v${close.Version}`, key,
            correlationId: close.ID, scenario: 'NuclearWaste', category: 'NMWaste', postingDate, documentDate: postingDate,
            serviceDate: close.ServiceDate, goodsMovementCode: mv.GoodsMovementCode
        }),
        DailyCloseId: close.ID, DailyGroupKey: close.DailyGroupKey,
        Items: allocs.map((a, i) => ({
            MaterialDocumentLine: (i + 1) * 10, GoodsMovementType: mv.GoodsMovementType, Material: a.Material,
            // Keep allocation/stock accounting in vials internally, but send
            // the SAP waste movement in the nuclear activity unit.
            Plant: a.Plant, StorageLocation: a.StorageLocation, Quantity: a.WasteMci, EntryUnit: 'MCi', Batch: a.Batch,
            CaseId: a.CaseId, Hospital: a.Hospital_Code ?? a.Hospital, Modality: a.Modality_Code ?? a.Modality,
            PrimaryDocumentReference: a.PrimaryDocumentReference, AllocationShare: a.AllocationShare
        }))
    };
}

function shared(h, items, mv, key) {
    const batchManaged = value => value === true || value === 'true' || value === 'X' || value === 'x' || value === 1 || value === '1';
    const missingBatch = items.find(item => batchManaged(item.IsBatchManagementRequired) && !String(item.Batch || '').trim());
    if (missingBatch) throw new Error(`SAP requires a Batch for batch-managed material ${missingBatch.Material}`);
    return {
        ...baseHeader({
            // Keep the Shared Nursing header searchable if the POST response
            // is lost; the Standard API flow has no client idempotency lookup.
            text: `AAML SN ${h.Hospital}/${h.Modality}-${String(h.ID || '').slice(0, 6)}`, externalId: h.ExternalDocumentId, key, correlationId: h.CorrelationId,
            scenario: 'NursingShared', postingDate: h.PostingDate, documentDate: h.PostingDate, serviceDate: h.PostingDate, goodsMovementCode: mv.GoodsMovementCode
        }),
        Hospital: h.Hospital, Modality: h.Modality,
        Items: items.map((it, i) => ({
            MaterialDocumentLine: i + 1, GoodsMovementType: mv.GoodsMovementType, Material: it.Material,
            Plant: h.Plant, StorageLocation: h.StorageLocation, Quantity: it.Quantity, EntryUnit: it.BUOM,
            IsBatchManagementRequired: batchManaged(it.IsBatchManagementRequired),
            ...(it.Batch ? { Batch: it.Batch } : {}),
            CostCenter: h.CostCenter
        }))
    };
}
module.exports = { idempotencyKey, casePrimary, dailyPrimary, wastePosting, shared };
