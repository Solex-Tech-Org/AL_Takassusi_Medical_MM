'use strict';
/** Validation rules (FSD 7.1). Each returns an array of { code, message } (empty = accepted). */
const issue = (code, message) => ({ code, message });

const equipment = value => {
    const number = String(value ?? '').trim();
    if (!number) return [];
    if (!/^[0-9]+$/.test(number))
        return [issue('EQUIPMENT_INVALID', 'Equipment must contain digits only. Use the SAP equipment number.')];
    if (number.length > 40)
        return [issue('EQUIPMENT_TOO_LONG', 'Equipment must not exceed 40 characters.')];
    return [];
};

const waitingRow = row => {
    const out = [];
    if (['Posted', 'Reversed'].includes(row.Status)) out.push(issue('ALREADY_POSTED', 'Row is already posted/reversed'));
    for (const f of ['CaseId', 'SourceRecordId', 'ProcedureCode', 'RISMaterialCode', 'ServiceDate', 'Hospital', 'Modality'])
        if (!row[f]) out.push(issue('MISSING_' + f.toUpperCase(), `Required source field ${f} is missing`));
    return out;
};
const classification = (master, materialClass) => {
    if (!master) return [issue('MATERIAL_UNKNOWN', 'Material not found in material data')];
    if (!materialClass) return [issue('CLASSIFICATION_INVALID', 'SAP ProductType or shelf-life data is incomplete for material classification')];
    return [];
};
const normalQuantity = row =>
    !(Number(row.Quantity) > 0) ? [issue('QTY_INVALID', 'Quantity must be > 0')]
        : !row.EntryUnit ? [issue('UNIT_INVALID', 'Entry Unit is required')] : [];
const nuclearActivity = (row, max) => {
    const out = [];
    if (!(Number(row.ActualMci) > 0)) out.push(issue('MCI_INVALID', 'Actual mCi must be > 0'));
    if (!(Number(max) > 0)) out.push(issue('CAPACITY_INVALID', 'Maximum mCi per Vial must be > 0'));
    return out;
};
const liquidBatch = (stock, vials, batch) =>
    !stock ? [issue('LIQUID_BATCH_MISSING', `Exact service-date batch ${batch} does not exist; no other date batch may be used`)]
        : Number(stock.UnrestrictedQty) < vials ? [issue('LIQUID_BATCH_SHORT', `Batch ${batch} has insufficient stock`)] : [];
const powderBatch = pick =>
    pick.allocations.length === 0 ? [issue('POWDER_NO_STOCK', 'No eligible unrestricted Powder batch')]
        : pick.shortfall > 0 ? [issue('POWDER_STOCK_SHORT', `Insufficient Powder stock across FEFO batches (short ${pick.shortfall} Vial)`)] : [];
const batchAllocation = (pick, required, unit, kind) => {
    if (!pick.allocations.length) return [issue('BATCH_NO_STOCK', `No eligible ${kind} batch has unrestricted stock`)];
    return pick.shortfall > 0 ? [issue('BATCH_STOCK_SHORT', `Insufficient eligible ${kind} stock (short ${pick.shortfall} ${unit})`)] : [];
};
// Movement types are tenant-specific. Validate the configured goods-issue code
// here; do not hard-code Z01 as prohibited because S/4 has accepted it for a
// posted material document in this tenant. Scenario approval stays in config.
const movementType = (cfg, prohibited = []) =>
    !cfg || !cfg.Active || !cfg.GoodsMovementType ? [issue('MOVEMENT_TYPE_MISSING', 'Approved custom goods-issue movement type is not configured')]
        : cfg.GoodsMovementCode !== '03' ? [issue('MOVEMENT_CODE_INVALID', 'GoodsMovementCode must be 03 for goods issue')]
            : prohibited.includes(cfg.GoodsMovementType) ? [issue('MOVEMENT_TYPE_PROHIBITED', `Movement type ${cfg.GoodsMovementType} is prohibited (not a goods-issue type)`)] : [];
const location = maps =>
    maps.length !== 1 ? [issue('LOCATION_MAPPING', `Hospital + Modality must map to exactly one active entry (found ${maps.length})`)] : [];
const costCenter = maps =>
    maps.length !== 1 || !maps[0].CostCenter ? [issue('COST_CENTER', 'Hospital + Modality must return exactly one active cost center')] : [];
const sharedMaterial = master =>
    !master || !master.Active || master.MaterialType !== 'Nursing'
        ? [issue('NOT_NURSING_MATERIAL', 'Material is not an active approved Nursing material')] : [];
const sharedItem = (item, master) => {
    const out = sharedMaterial(master);
    if (!(Number(item.Quantity) > 0)) out.push(issue('QTY_INVALID', 'Quantity must be > 0'));
    if (master && item.BUOM && item.BUOM !== master.BaseUnit) out.push(issue('BUOM_MISMATCH', `Quantity must be entered in BUOM ${master.BaseUnit}`));
    return out;
};
/** Stock guard for Shared Nursing: no stock -> blocked; requested (total per material) > available -> blocked. */
const sharedStock = (available, requested) => {
    const avail = Number(available);
    if (!(avail > 0)) return [issue('NO_STOCK', 'No available stock for this material (Available = 0)')];
    if (Number(requested) > avail) return [issue('QTY_EXCEEDS_STOCK', `Quantity ${requested} exceeds the available stock ${avail}`)];
    return [];
};
const msg = list => list.map(i => i.message).join('; ');

module.exports = {
    equipment, waitingRow, classification, normalQuantity, nuclearActivity, liquidBatch, powderBatch, batchAllocation,
    movementType, location, costCenter, sharedMaterial, sharedItem, sharedStock, msg
};
