'use strict';
/** S/4HANA batch, stock and goods-issue API boundary. */
const cds = require('@sap/cds');
const { SELECT } = cds.ql;
const { remoteReadsEnabled, remotePostingEnabled } = require('./s4-config');
const nuclearCalc = require('../calculation/nuclear');
const productCatalogApi = require('./s4-product-catalog-api');
const log = cds.log('remote');

const SERVICES = {
    batch: 'AAML_BatchApi',
    stock: 'AAML_MaterialStockApi',
    document: 'AAML_MaterialDocumentApi',
    posting: 'AAML_MaterialPostingApi',
    costCenterLookup: 'AAML_CostCenterLookupApi'
};
class NotConfiguredError extends Error { }
class PostingPeriodStockUnavailableError extends Error { }
const cfg = () => cds.env.aaml?.s4 || {};
const validFieldName = value => /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(value || '').trim());
const escapeOData = value => String(value ?? '').replace(/'/g, "''");
const rowsOf = data => {
    // CAP's OData V2 client unwraps d / d.results before returning, so a single entity
    // (e.g. a key-predicate read) arrives as a plain object and a collection as an array.
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== 'object') return [];
    const rows = data.value ?? data.results ?? data.d?.results ?? data.d;
    if (rows === undefined) return [data];   // already-unwrapped single entity
    return Array.isArray(rows) ? rows : (rows ? [rows] : []);
};
const resultOf = data => data?.d ?? data?.value ?? data ?? {};
const bool = value => value === true || value === 'true' || value === 'X' || value === 'x' || value === 1 || value === '1';
const dateOnly = value => {
    if (!value) return '';
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    const raw = String(value);
    const sapDate = /\/Date\((\d+)/.exec(raw);
    if (sapDate) return new Date(Number(sapDate[1])).toISOString().slice(0, 10);
    return raw.slice(0, 10);
};
const responseBodyOf = value => {
    if (Buffer.isBuffer(value)) value = value.toString('utf8');
    if (typeof value === 'string') {
        try { return JSON.parse(value); } catch { return value; }
    }
    return value;
};
const responseHeader = (headers, name) => {
    if (!headers) return undefined;
    if (typeof headers.get === 'function') return headers.get(name);
    const key = Object.keys(headers).find(value => value.toLowerCase() === name.toLowerCase());
    return key ? headers[key] : undefined;
};
const sapMessageFromHeader = headers => {
    const raw = responseHeader(headers, 'sap-message');
    const value = responseBodyOf(raw);
    if (value && typeof value === 'object') {
        const message = value.message?.value ?? value.message ?? value.Message;
        return typeof message === 'string' && message.trim() ? message.trim() : null;
    }
    return null;
};
const sapMessageFromBody = body => {
    const value = responseBodyOf(body);
    const candidates = [
        value?.Message,
        value?.message?.value,
        typeof value?.message === 'string' ? value.message : null,
        value?.error?.message?.value,
        typeof value?.error?.message === 'string' ? value.error.message : null,
        value?.d?.Message,
        value?.d?.message?.value,
        typeof value?.d?.message === 'string' ? value.d.message : null
    ];
    const message = candidates.find(candidate => typeof candidate === 'string' && candidate.trim());
    return message ? message.trim() : null;
};
const sapMessageFrom = (headers, body) => sapMessageFromHeader(headers) || sapMessageFromBody(body);

/** Required tenant-specific posting configuration. */
function getRemotePostingConfigIssues({ scenario } = {}) {
    const config = cfg();
    if (!remotePostingEnabled(scenario)) return [];
    if (scenario === null) return [];
    const issues = [];

    if (scenario === 'NursingShared') {
        const postPath = String(config.sharedNursingPostPath || '/A_MaterialDocumentHeader').trim();
        if (!postPath.startsWith('/') || postPath === '/') {
            issues.push({ code: 'SHARED_POST_PATH_INVALID', message: 'The Standard SAP material-document header path for Shared Nursing must begin with /' });
        }
        const costCenterPath = String(config.costCenterLookupPath || '').trim();
        if (!costCenterPath.startsWith('/') || costCenterPath === '/') {
            issues.push({ code: 'COST_CENTER_LOOKUP_PATH_NOT_CONFIGURED', message: 'Configure the S/4 Hospital + Modality cost-center lookup path before Shared Nursing posting' });
        }
        const lookupPath = String(config.goodsIssueCaseLookupPath || '').trim();
        if (!lookupPath.startsWith('/') || lookupPath === '/') {
            issues.push({ code: 'MATERIAL_DOCUMENT_ITEMS_PATH_NOT_CONFIGURED', message: 'Configure the Standard SAP material-document item path used to verify Shared Nursing posting' });
        }
    } else {
        const postPath = String(config.goodsIssuePostPath || '').trim();
        if (!postPath.startsWith('/') || postPath === '/') {
            issues.push({ code: 'GI_PATH_NOT_CONFIGURED', message: 'Configure the SAP goods-issue post path beginning with /' });
        }
        const lookupPath = String(config.goodsIssueCaseLookupPath || '').trim();
        if (!lookupPath.startsWith('/') || lookupPath === '/') {
            issues.push({ code: 'CASE_LOOKUP_PATH_NOT_CONFIGURED', message: 'Configure the S/4 material-document lookup path used to confirm a case posting' });
        }
        if (!validFieldName(config.goodsIssueCaseLookupField)) {
            issues.push({ code: 'CASE_LOOKUP_FIELD_NOT_CONFIGURED', message: 'Configure the S/4 field used to find a material document by Case ID' });
        }
    }
    return issues;
}

async function remoteRows(serviceName, path) {
    const api = await cds.connect.to(serviceName);
    const response = await api.send('GET', path, undefined, { accept: 'application/json' });
    return rowsOf(response);
}

async function remoteRowsPaged(api, path, { filter, select, orderBy, inlineCount = true }) {
    const pageSize = 500;
    const allRows = [];
    let skip = 0;
    let pagePath;

    for (let pageNo = 0; pageNo < 1000; pageNo++) {
        if (!pagePath) {
            const params = [];
            if (filter) params.push(`$filter=${encodeURIComponent(filter)}`);
            if (select) params.push(`$select=${encodeURIComponent(select)}`);
            if (orderBy) params.push(`$orderby=${encodeURIComponent(orderBy)}`);
            if (inlineCount) params.push('$inlinecount=allpages');
            params.push(`$top=${pageSize}`, `$skip=${skip}`);
            pagePath = `${path}?${params.join('&')}`;
        }

        const response = await api.send('GET', pagePath, undefined, { accept: 'application/json' });
        const rows = rowsOf(response);
        allRows.push(...rows);

        const envelope = response?.d || response;
        const next = envelope?.__next || envelope?.['@odata.nextLink'];
        if (next) {
            const nextQuery = new URL(next, 'https://sap.invalid').search;
            if (!nextQuery) break;
            pagePath = `${path}${nextQuery}`;
            continue;
        }

        const count = Number(envelope?.__count ?? envelope?.['@odata.count']);
        if (Number.isFinite(count) && allRows.length < count) {
            skip = allRows.length;
            pagePath = undefined;
            continue;
        }
        if (!Number.isFinite(count) && rows.length === pageSize) {
            skip += pageSize;
            pagePath = undefined;
            continue;
        }
        break;
    }
    return allRows;
}

async function mapWithConcurrency(items, concurrency, mapper) {
    const results = new Array(items.length);
    let nextIndex = 0;
    const worker = async () => {
        while (nextIndex < items.length) {
            const index = nextIndex++;
            results[index] = await mapper(items[index], index);
        }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
    return results;
}

async function getHospitalModalityCostCenters(hospital, modality) {
    const path = String(cfg().costCenterLookupPath || '').trim();
    if (!path.startsWith('/') || path === '/') {
        throw new NotConfiguredError('S/4 Hospital + Modality cost-center lookup path is not configured');
    }

    const filter = `Hospital eq '${escapeOData(hospital)}' and Modality eq '${escapeOData(modality)}'`;
    const query = `${path}?$filter=${encodeURIComponent(filter)}&$select=CostCenter,ProfitCenter,ControllingArea,CompanyCode&$format=json`;
    return remoteRows(SERVICES.costCenterLookup, query);
}

async function listHospitalModalityOptions() {
    const path = String(cfg().costCenterLookupPath || '').trim();
    if (!path.startsWith('/') || path === '/') {
        throw new NotConfiguredError('S/4 Hospital + Modality cost-center lookup path is not configured');
    }

    const api = await cds.connect.to(SERVICES.costCenterLookup);
    const rows = await remoteRowsPaged(api, path, {
        select: 'Hospital,Modality',
        orderBy: 'Hospital,Modality',
        inlineCount: false
    });
    const options = new Map();
    for (const row of rows) {
        const hospital = String(row.Hospital || '').trim();
        const modality = String(row.Modality || '').trim();
        if (!hospital || !modality) continue;
        options.set(`${hospital}\u0000${modality}`, { Hospital: hospital, Modality: modality });
    }
    return [...options.values()];
}

function unrestricted(rows) {
    return rows.filter(row => String(row.InventoryStockType || '01') === '01'
        && !String(row.InventorySpecialStockType || '').trim());
}

function eligibleBatch(batch, plantBatch, stock, serviceDate) {
    const date = dateOnly(serviceDate) || new Date().toISOString().slice(0, 10);
    const availability = dateOnly(batch.MatlBatchAvailabilityDate || plantBatch?.MatlBatchAvailabilityDate);
    const sled = dateOnly(batch.ShelfLifeExpirationDate || plantBatch?.ShelfLifeExpirationDate || stock.ShelfLifeExpirationDate);
    const restricted = bool(batch.MatlBatchIsInRstrcdUseStock || plantBatch?.MatlBatchIsInRstrcdUseStock);
    const deleted = bool(batch.BatchIsMarkedForDeletion || plantBatch?.BatchIsMarkedForDeletion);
    return {
        eligible: !restricted && !deleted && (!availability || availability <= date) && (!sled || sled >= date),
        shelfLifeExpirationDate: sled || null,
        availabilityDate: availability || null,
        MatlBatchIsInRstrcdUseStock: restricted,
        BatchIsMarkedForDeletion: deleted
    };
}

class RemoteS4MaterialApi {
    async _stockRows({ material, plant, storageLocation, casePostingDate }) {
        // SAP checks both balances when posting into the previous MM period.
        const postingDate = dateOnly(casePostingDate);
        const periodStockPath = String(cfg().postingPeriodStockPath || '').trim();
        let historical = null;
        if (postingDate && periodStockPath) {
            const periodStart = String(cfg().currentPostingPeriodStart || `${new Date().toISOString().slice(0, 7)}-01`);
            const periodStartDate = new Date(`${periodStart}T00:00:00.000Z`);
            if (!/^\d{4}-\d{2}-\d{2}$/.test(periodStart) || Number.isNaN(periodStartDate.getTime())
                || dateOnly(periodStartDate) !== periodStart) {
                throw new PostingPeriodStockUnavailableError('Configure currentPostingPeriodStart as a valid YYYY-MM-DD date.');
            }
            if (postingDate < periodStart) {
                historical = await this._postingPeriodStock({ material, plant, storageLocation, postingDate }, periodStockPath);
            }
        }
        const filter = [
            `Material eq '${escapeOData(material)}'`,
            `Plant eq '${escapeOData(plant)}'`,
            `StorageLocation eq '${escapeOData(storageLocation)}'`,
            "InventoryStockType eq '01'"
        ].join(' and ');
        const rows = await remoteRows(SERVICES.stock,
            `/A_MatlStkInAcctMod?$filter=${encodeURIComponent(filter)}&$select=Material,Plant,StorageLocation,Batch,InventoryStockType,InventorySpecialStockType,MatlWrhsStkQtyInMatlBaseUnit&$format=json`);
        const current = unrestricted(rows);
        if (!historical) return current;

        const byBatch = new Map();
        for (const row of current) {
            const batch = String(row.Batch || '').trim();
            const rawQuantity = row.MatlWrhsStkQtyInMatlBaseUnit;
            const quantity = Number(rawQuantity);
            if (rawQuantity == null || String(rawQuantity).trim() === '' || !Number.isFinite(quantity)) {
                throw new PostingPeriodStockUnavailableError(`Current SAP stock has an invalid quantity for ${material}/${batch}.`);
            }
            const item = byBatch.get(batch) || { ...row, Batch: batch, MatlWrhsStkQtyInMatlBaseUnit: 0 };
            item.MatlWrhsStkQtyInMatlBaseUnit += quantity;
            byBatch.set(batch, item);
        }
        return [...byBatch].map(([batch, row]) => ({ ...row,
            MatlWrhsStkQtyInMatlBaseUnit: Math.max(0, Math.min(row.MatlWrhsStkQtyInMatlBaseUnit, historical.get(batch) ?? 0))
        }));
    }

    async _postingPeriodStock({ material, plant, storageLocation, postingDate }, path) {
        if (!/^\/[a-zA-Z0-9_./-]+$/.test(path) || path.startsWith('//') || path.split('/').includes('..')) {
            throw new PostingPeriodStockUnavailableError(`SAP stock for posting date ${postingDate} cannot be verified. Configure postingPeriodStockPath.`);
        }
        const query = new URLSearchParams({ material, plant, storageLocation, postingDate });
        let data;
        try {
            const api = await cds.connect.to(SERVICES.posting);
            data = await api.send('GET', `${path}?${query}`, undefined, { accept: 'application/json' });
        } catch (error) {
            log.warn('Could not read SAP posting-period stock', { material, plant, storageLocation, postingDate, message: error.message });
        }
        if (data?.postingDate !== postingDate || !Array.isArray(data.items)) {
            throw new PostingPeriodStockUnavailableError(`SAP stock for posting date ${postingDate} could not be verified.`);
        }
        const stock = new Map();
        for (const item of data.items) {
            const batch = typeof item?.batch === 'string' ? item.batch.trim() : null;
            const quantity = item?.unrestrictedQuantity;
            if (batch === null || stock.has(batch) || !['number', 'string'].includes(typeof quantity)
                || String(quantity).trim() === '' || !Number.isFinite(Number(quantity)) || Number(quantity) < 0) {
                throw new PostingPeriodStockUnavailableError(`SAP returned invalid or duplicate batch stock for ${postingDate}.`);
            }
            stock.set(batch, Number(quantity));
        }
        return stock;
    }

    async _listBatchStock({ material, plant, storageLocation, serviceDate, casePostingDate, batch: debugBatch }, includeZero = false) {
        const batchFilter = `Material eq '${escapeOData(material)}'`;
        const plantFilter = `Material eq '${escapeOData(material)}' and Plant eq '${escapeOData(plant)}'`;
        const [batchRows, plantRows, stockRows] = await Promise.all([
            remoteRows(SERVICES.batch,
                `/Batch?$filter=${encodeURIComponent(batchFilter)}&$select=Material,Batch,ShelfLifeExpirationDate,MatlBatchAvailabilityDate,MatlBatchIsInRstrcdUseStock,BatchIsMarkedForDeletion&$format=json`),
            remoteRows(SERVICES.batch,
                `/BatchPlant?$filter=${encodeURIComponent(plantFilter)}&$select=Material,Batch,Plant&$format=json`),
            this._stockRows({ material, plant, storageLocation, casePostingDate })
        ]);
        const batches = new Map(batchRows.map(row => [String(row.Batch), row]));
        const plantBatches = new Map(plantRows.map(row => [String(row.Batch), row]));
        const totals = new Map();
        for (const stock of stockRows) {
            if (!stock.Batch) continue;
            const name = String(stock.Batch);
            totals.set(name, (totals.get(name) || 0) + Number(stock.MatlWrhsStkQtyInMatlBaseUnit || 0));
        }
        if (debugBatch) {
            const b = batches.get(String(debugBatch));
            const pb = plantBatches.get(String(debugBatch));
            console.log('[batch-debug]', JSON.stringify({
                material, plant, storageLocation, batch: debugBatch, serviceDate,
                batchRowCount: batchRows.length, plantRowCount: plantRows.length, stockRowCount: stockRows.length,
                inBatch: !!b, inBatchPlant: !!pb, stockQty: totals.get(String(debugBatch)) ?? null,
                eligibility: b ? eligibleBatch(b, pb, {}, serviceDate) : null
            }));
        }
        const result = [];
        for (const [batchName, batch] of batches) {
            const plantBatch = plantBatches.get(batchName);
            if (!plantBatch) continue;
            const quantity = totals.get(batchName) || 0;
            const flags = eligibleBatch(batch, plantBatch, {}, serviceDate);
            if (!flags.eligible || (!includeZero && !(quantity > 0))) continue;
            result.push({
                Batch: batchName,
                UnrestrictedQty: quantity,
                ReceivedQty: null,
                ShelfLifeExpirationDate: flags.shelfLifeExpirationDate,
                BatchAvailabilityDate: flags.availabilityDate,
                MatlBatchIsInRstrcdUseStock: flags.MatlBatchIsInRstrcdUseStock,
                BatchIsMarkedForDeletion: flags.BatchIsMarkedForDeletion,
                Plant: plant
            });
        }
        return result;
    }

    async getBatchStock(args) {
        const rows = await this._listBatchStock(args, true);
        const batch = rows.find(row => row.Batch === args.batch) || null;
        if (batch) batch.ReceivedQty = await this._dailyReceivedQuantity(args);
        console.log('[batch-debug] result', JSON.stringify({ batch: args.batch, found: !!batch, ReceivedQty: batch?.ReceivedQty ?? null }));
        return batch;
    }

    async listDailyReceivedBatches(args) {
        const prefix = nuclearCalc.liquidBatchPrefixFromServiceDate(args.serviceDate);
        const candidates = (await this._listBatchStock(args, true))
            .filter(batch => String(batch.Batch || '').startsWith(prefix));
        return Promise.all(candidates.map(async batch => ({
            ...batch,
            ReceivedQty: await this._dailyReceivedQuantity({ ...args, batch: batch.Batch })
        })));
    }

    async _dailyReceivedQuantity({ material, plant, storageLocation, batch, serviceDate }) {
        const config = cfg();
        const movementTypes = Array.isArray(config.goodsReceiptMovementTypes)
            ? config.goodsReceiptMovementTypes.map(type => String(type).trim()).filter(Boolean) : [];
        if (!movementTypes.length) return null;
        const itemsPath = String(config.goodsReceiptItemsPath || '/A_MaterialDocumentItem').trim();
        const headerPath = String(config.goodsReceiptHeaderPath || '/A_MaterialDocumentHeader').trim();
        const quantityField = String(config.goodsReceiptQuantityField || 'QuantityInBaseUnit').trim();
        const dateField = String(config.goodsReceiptPostingDateField || 'PostingDate').trim();
        const date = dateOnly(serviceDate);
        if (!itemsPath.startsWith('/') || itemsPath === '/' || !headerPath.startsWith('/') || headerPath === '/'
            || !validFieldName(quantityField) || !validFieldName(dateField)
            || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            console.log('[receipt-debug] returning null (config/date invalid)', JSON.stringify({ serviceDate, date, itemsPath, headerPath, quantityField, dateField }));
            return null;
        }
        const filters = [
            `Material eq '${escapeOData(material)}'`,
            `Plant eq '${escapeOData(plant)}'`,
            `StorageLocation eq '${escapeOData(storageLocation)}'`,
            `Batch eq '${escapeOData(batch)}'`,
            "InventoryStockType eq '01'",
            "InventorySpecialStockType eq ''",
            // Only debit-side receipts count as received stock. The same custom
            // movement type can also be used for consumption (credit-side H).
            "DebitCreditCode eq 'S'",
            `(${movementTypes.map(type => `GoodsMovementType eq '${escapeOData(type)}'`).join(' or ')})`
        ].join(' and ');
        const items = await remoteRows(SERVICES.document,
            `${itemsPath}?$filter=${encodeURIComponent(filters)}&$select=MaterialDocumentYear,MaterialDocument,Material,Plant,StorageLocation,Batch,GoodsMovementType,DebitCreditCode,InventoryStockType,InventorySpecialStockType,${quantityField},GoodsMovementIsCancelled&$format=json`);
        const documents = new Map();
        for (const item of items) {
            if (item.MaterialDocumentYear == null || item.MaterialDocument == null) continue;
            const key = `${item.MaterialDocumentYear}|${item.MaterialDocument}`;
            if (!documents.has(key)) documents.set(key, {
                year: item.MaterialDocumentYear,
                document: item.MaterialDocument
            });
        }
        const postingDates = new Map(await Promise.all([...documents].map(async ([key, document]) => {
            const headerKey = `MaterialDocumentYear='${escapeOData(document.year)}',MaterialDocument='${escapeOData(document.document)}'`;
            const headerRows = await remoteRows(SERVICES.document,
                `${headerPath}(${headerKey})?$select=${dateField}&$format=json`);
            return [key, dateOnly(headerRows[0]?.[dateField])];
        })));
        const total = items.reduce((sum, item) => {
            const key = `${item.MaterialDocumentYear}|${item.MaterialDocument}`;
            if (postingDates.get(key) !== date || bool(item.GoodsMovementIsCancelled)) return sum;
            return sum + Math.max(0, Number(item[quantityField] || 0));
        }, 0);
        console.log('[receipt-debug]', JSON.stringify({
            material, plant, storageLocation, batch, serviceDate, date, movementTypes,
            itemCount: items.length, docs: [...documents.keys()], postingDates: [...postingDates], total
        }));
        return total;
    }

    async listBatchStock(args) {
        return this._listBatchStock(args, false);
    }

    async getMaterialStock(args) {
        const rows = await this._stockRows(args);
        return rows.reduce((sum, row) => sum + Number(row.MatlWrhsStkQtyInMatlBaseUnit || 0), 0);
    }

    async getMaterialStockRows(args) {
        return this._stockRows(args);
    }

    getHospitalModalityCostCenters(hospital, modality) {
        return getHospitalModalityCostCenters(hospital, modality);
    }

    listHospitalModalityOptions() {
        return listHospitalModalityOptions();
    }

    _documentPath() {
        const path = String(cfg().goodsIssuePostPath || '').trim();
        if (!path.startsWith('/') || path === '/') {
            throw new NotConfiguredError('Configure a goods-issue post path beginning with /');
        }
        return path;
    }

    _documentBody(payload) {
        return {
            MaterialDocumentHeaderText: String(payload.MaterialDocumentHeaderText || '').slice(0, 25),
            PostingDate: dateOnly(payload.PostingDate),
            DocumentDate: dateOnly(payload.DocumentDate),
            GoodsMovementCode: '03',
            Items: (payload.Items || []).map((item, index) => {
                const row = {
                    MaterialDocumentLine: String((index + 1) * 10).padStart(6, '0'),
                    Material: item.Material,
                    Plant: item.Plant,
                    StorageLocation: item.StorageLocation,
                    GoodsMovementType: item.GoodsMovementType,
                    Quantity: Number(item.Quantity),
                    EntryUnit: item.EntryUnit
                };
                if (item.Batch) row.Batch = item.Batch;
                const profitCenter = item.ProfitCenter ?? payload.ProfitCenter;
                if (profitCenter) row.ProfitCenter = profitCenter;
                const caseId = item.CaseId ?? payload.CaseId;
                const hospital = item.Hospital ?? payload.Hospital;
                const modality = item.Modality ?? payload.Modality;
                const scanType = item.ScanType ?? payload.ScanType;
                const equipment = item.Equipment ?? payload.Equipment;
                if (caseId) row.CaseId = caseId;
                if (hospital) row.Hospital = hospital;
                if (modality) row.Modality = modality;
                if (scanType) row.ScanType = scanType;
                if (equipment !== undefined && equipment !== null) row.Equipment = String(equipment);
                return row;
            })
        };
    }

    _sharedStandardDocumentBody(payload) {
        const asSapDateTime = value => {
            const date = dateOnly(value);
            return date ? `${date}T00:00:00` : '';
        };
        return {
            GoodsMovementCode: String(payload.GoodsMovementCode || '03'),
            PostingDate: asSapDateTime(payload.PostingDate),
            DocumentDate: asSapDateTime(payload.DocumentDate || payload.PostingDate),
            MaterialDocumentHeaderText: String(payload.MaterialDocumentHeaderText || '').slice(0, 25),
            to_MaterialDocumentItem: {
                results: (payload.Items || []).map(item => {
                    const batch = String(item.Batch || '').trim();
                    const batchManaged = item.IsBatchManagementRequired === true
                        || ['true', 'x', '1'].includes(String(item.IsBatchManagementRequired || '').trim().toLowerCase());
                    if (batchManaged && !batch) {
                        throw new Error(`SAP requires a Batch for batch-managed material ${item.Material}`);
                    }
                    const row = {
                        GoodsMovementType: item.GoodsMovementType,
                        Material: item.Material,
                        Plant: item.Plant,
                        StorageLocation: item.StorageLocation,
                        // SAP's OData V2 material-document API expects the decimal
                        // quantity as a JSON string (for example, "15").
                        QuantityInEntryUnit: String(item.Quantity),
                        EntryUnit: item.EntryUnit
                    };
                    if (batch) row.Batch = batch;
                    const costCenter = String(item.CostCenter || '').trim();
                    if (costCenter) row.CostCenter = costCenter;
                    return row;
                })
            }
        };
    }

    async _sendSharedStandardDocument(api, path, data) {
        // CAP's public remote-service send() API returns the OData body but drops
        // successful response headers. The SAP OData V2 message is carried in
        // the `sap-message` header, so use CAP's native HTTP adapter here to
        // keep the same destination resolution, CSRF handling, and timeout while
        // retaining the response headers for the UI.
        const { executeHttpRequest } = require('@sap/cds/libx/_runtime/remote/utils/fetchClient');
        const jwt = cds.context?.user?.authInfo?.token?.jwt;
        let destination = api.destination;
        if (typeof destination === 'string') {
            destination = { destinationName: destination, ...api.destinationOptions };
            if (jwt !== undefined) destination.jwt = jwt;
        } else if (destination?.forwardAuthToken) {
            destination = {
                ...destination,
                headers: { ...(destination.headers || {}) },
                authentication: 'NoAuthentication'
            };
            delete destination.forwardAuthToken;
            if (jwt) destination.headers.authorization = `Bearer ${jwt}`;
        }

        const correlationId = cds.context?.id;
        const basePath = String(api.path || '').replace(/\/+$/, '');
        const requestPath = path.startsWith('/') ? path : `/${path}`;
        const headers = {
            accept: 'application/json',
            'content-type': 'application/json',
            ...(correlationId ? { 'x-correlation-id': correlationId, 'x-correlationid': correlationId } : {})
        };
        return executeHttpRequest(destination, {
            method: 'POST',
            url: `${basePath}${requestPath}`,
            data,
            headers,
            timeout: api.requestTimeout,
            csrf: api.csrf
        });
    }

    async _postSharedStandardDocument(payload) {
        const path = String(cfg().sharedNursingPostPath || '/A_MaterialDocumentHeader').trim();
        if (!path.startsWith('/') || path === '/') {
            throw new NotConfiguredError('The Standard SAP material-document header path for Shared Nursing must begin with /');
        }
        const data = this._sharedStandardDocumentBody(payload);
        console.info('[s4-shared-posting] prepared material-document items', JSON.stringify(
            data.to_MaterialDocumentItem.results.map(item => ({
                Material: item.Material, Plant: item.Plant, StorageLocation: item.StorageLocation,
                QuantityInEntryUnit: item.QuantityInEntryUnit, EntryUnit: item.EntryUnit, Batch: item.Batch || ''
            }))
        ));
        const api = await cds.connect.to(SERVICES.document);
        let response;
        try {
            response = await this._sendSharedStandardDocument(api, path, data);
        } catch (error) {
            const statusCandidates = [error.reason?.response?.status, error.response?.status, error.reason?.statusCode, error.reason?.status,
            /status (\d{3})/i.exec(String(error.message || error.reason?.message || ''))?.[1], error.statusCode, error.status]
                .map(Number).filter(Number.isFinite);
            const status = statusCandidates.find(code => code >= 400 && code < 500) ?? statusCandidates[0];
            const responseHeaders = error.response?.headers || error.reason?.response?.headers;
            const responseBody = error.response?.body || error.response?.data || error.reason?.response?.body || error.reason?.response?.data
                || error.reason?.body || error.body;
            const sapMessage = sapMessageFrom(responseHeaders, responseBody);
            console.error('[s4-shared-posting] request failed', {
                status, message: error.message,
                body: JSON.stringify(responseBodyOf(responseBody) ?? null)?.slice(0, 2000)
            });
            const sapError = responseBodyOf(responseBody);
            const sapRejected = String(sapError?.Status || '').trim().toUpperCase() === 'ERROR' && !!sapMessage;
            if (sapRejected || (status >= 400 && status < 500 && status !== 408 && status !== 429)) {
                return { success: false, Message: String(sapMessage || error.message || `Standard SAP API rejected the request (HTTP ${status})`) };
            }
            if (sapMessage) error.sapMessage = sapMessage;
            throw error;
        }

        const responseData = response?.data;
        const header = resultOf(responseData);
        const document = header.MaterialDocument;
        const year = header.MaterialDocumentYear;
        const success = !!(document && year);
        if (!success) console.error('[s4-shared-posting] SAP returned', JSON.stringify(header).slice(0, 2000));
        return {
            success,
            MaterialDocument: document,
            MaterialDocumentYear: year,
            Items: [],
            Message: sapMessageFrom(response.headers, responseData) || (success
                ? null
                : 'Standard SAP API did not return a material document number/year')
        };
    }

    async postMaterialDocument(payload) {
        const configIssues = getRemotePostingConfigIssues({ scenario: payload.PostingScenario });
        if (configIssues.length) {
            throw new NotConfiguredError(configIssues.map(issue => issue.message).join('; '));
        }
        if (payload.PostingScenario === 'NursingShared') return this._postSharedStandardDocument(payload);
        const path = this._documentPath();
        const data = this._documentBody(payload);
        const api = await cds.connect.to(SERVICES.posting);
        let response;
        try {
            response = await api.send('POST', path, data, {
                accept: 'application/json',
                'content-type': 'application/json',
                'idempotency-key': payload.IdempotencyKey,
                'x-external-document-id': payload.ExternalDocumentId
            });
        } catch (error) {
            // CAP wraps the remote 4xx as a 502, so prefer the real upstream status when several are present.
            const statusCandidates = [error.reason?.response?.status, error.response?.status, error.reason?.statusCode, error.reason?.status,
            /status (\d{3})/i.exec(String(error.message || error.reason?.message || ''))?.[1], error.statusCode, error.status]
                .map(Number).filter(Number.isFinite);
            const status = statusCandidates.find(code => code >= 400 && code < 500) ?? statusCandidates[0];
            const responseBody = error.response?.body || error.response?.data || error.reason?.response?.body || error.reason?.response?.data
                || error.reason?.body || error.body;
            let sapError = responseBody;
            if (Buffer.isBuffer(sapError)) sapError = sapError.toString('utf8');
            if (typeof sapError === 'string') {
                try { sapError = JSON.parse(sapError); } catch { /* Keep the original transport error below. */ }
            }
            const sapMessage = [
                sapError?.Message,
                sapError?.message?.value,
                typeof sapError?.message === 'string' ? sapError.message : null,
                sapError?.error?.message?.value,
                typeof sapError?.error?.message === 'string' ? sapError.error.message : null,
                error.reason?.message
            ].find(message => typeof message === 'string' && message.trim());
            console.error('[s4-posting] request failed', { status, message: error.message, body: typeof sapError === 'string' ? sapError.slice(0, 2000) : JSON.stringify(sapError ?? null)?.slice(0, 2000) });
            // A received client-error response is a definite rejection. Network failures,
            // timeouts and server errors remain uncertain and are handled by the lookup guard.
            const sapRejected = String(sapError?.Status || '').trim().toUpperCase() === 'ERROR' && !!sapMessage;
            if (sapRejected || (status >= 400 && status < 500 && status !== 408 && status !== 429)) {
                return { success: false, Message: String(sapMessage || error.message || `S/4 rejected the request (HTTP ${status})`) };
            }
            throw error;
        }
        const header = resultOf(response);
        if (String(header.Status || '').trim().toUpperCase() !== 'SUCCESS') console.error('[s4-posting] SAP returned', JSON.stringify(header).slice(0, 2000));
        const status = String(header.Status || '').trim().toUpperCase();
        const document = header.MaterialDocument;
        const year = header.MaterialDocumentYear;
        const result = {
            success: status === 'SUCCESS' && !!(document && year),
            MaterialDocument: document,
            MaterialDocumentYear: year,
            // The custom API returns document/year only; it doesn't return SAP item numbers.
            Items: [],
            Message: header.Message || (status === 'SUCCESS' ? 'SAP did not return a material document number/year' : 'SAP rejected the goods issue')
        };
        if (result.success && payload.CaseId) {
            try {
                const existing = await this._findResultByCaseId(payload.CaseId, {
                    MaterialDocument: document, MaterialDocumentYear: year
                });
                if (existing?.MaterialDocument === document && existing?.MaterialDocumentYear === year) {
                    result.Items = existing.Items;
                }
            } catch {
                // The posting API's success response is authoritative; item-number lookup is best effort.
            }
        }
        return result;
    }

    async _findResultByCaseId(caseId, expectedDocument) {
        const config = cfg();
        const path = String(config.goodsIssueCaseLookupPath || '').trim();
        const field = String(config.goodsIssueCaseLookupField || '').trim();
        if (!caseId) {
            throw new NotConfiguredError('RIS Case ID is required to look up a possibly posted S/4 material document');
        }
        if (!path || !field) {
            throw new NotConfiguredError('S/4 material-document result lookup is not configured; confirm SAP before retrying');
        }
        if (!path.startsWith('/') || !validFieldName(field)) {
            throw new NotConfiguredError('S/4 material-document result lookup path or field is invalid');
        }
        const filter = `${field} eq '${escapeOData(caseId)}'`;
        const separator = path.includes('?') ? '&' : '?';
        const select = ['MaterialDocumentYear', 'MaterialDocument', 'MaterialDocumentItem', 'Material', 'Plant',
            'StorageLocation', 'Batch', 'GoodsMovementType', 'QuantityInBaseUnit', 'GoodsMovementIsCancelled', field].join(',');
        const rows = await remoteRows(SERVICES.document,
            `${path}${separator}$filter=${encodeURIComponent(filter)}&$select=${encodeURIComponent(select)}&$format=json`);
        const activeRows = rows.filter(row => !bool(row.GoodsMovementIsCancelled));
        const documents = new Map();
        for (const row of activeRows) {
            if (expectedDocument && (String(row.MaterialDocument) !== String(expectedDocument.MaterialDocument)
                || String(row.MaterialDocumentYear) !== String(expectedDocument.MaterialDocumentYear))) continue;
            const docKey = `${row.MaterialDocumentYear}/${row.MaterialDocument}`;
            if (!row.MaterialDocument || !row.MaterialDocumentYear) continue;
            if (!documents.has(docKey)) documents.set(docKey, []);
            documents.get(docKey).push(row);
        }
        if (documents.size > 1) {
            throw new NotConfiguredError(`More than one active SAP material document matches Case ID '${caseId}'; verify the case in SAP before retrying`);
        }
        const [docKey, items] = documents.entries().next().value || [];
        if (!docKey) return null;
        items.sort((left, right) => Number(left.MaterialDocumentItem || 0) - Number(right.MaterialDocumentItem || 0));
        const [year, document] = docKey.split('/');
        return {
            success: true,
            MaterialDocument: document,
            MaterialDocumentYear: year,
            Items: items.map(item => ({ ...item, MaterialDocumentItem: String(item.MaterialDocumentItem || '') })),
            Message: `Existing SAP material document found by Case ID '${caseId}'`
        };
    }

    async findResultsByCaseIds(caseIds) {
        const config = cfg();
        const path = String(config.goodsIssueCaseLookupPath || '').trim();
        const field = String(config.goodsIssueCaseLookupField || '').trim();
        const ids = [...new Set((caseIds || []).map(value => String(value || '').trim()).filter(Boolean))];
        if (!ids.length) return new Map();
        if (!path || !field || !path.startsWith('/') || !validFieldName(field))
            throw new NotConfiguredError('S/4 material-document result lookup is not configured');
        const api = await cds.connect.to(SERVICES.document);
        const found = new Map();
        // Keep the OData filter bounded while avoiding one request per case.
        for (let offset = 0; offset < ids.length; offset += 20) {
            const chunk = ids.slice(offset, offset + 20);
            const filter = `(${chunk.map(id => `${field} eq '${escapeOData(id)}'`).join(' or ')})`;
            const select = ['MaterialDocumentYear', 'MaterialDocument', 'MaterialDocumentItem', 'Material', 'Plant',
                'StorageLocation', 'Batch', 'GoodsMovementType', 'QuantityInBaseUnit', 'EntryUnit',
                'ShelfLifeExpirationDate', 'GoodsMovementIsCancelled', 'DebitCreditCode',
                'ReversedMaterialDocument', 'ReversedMaterialDocumentYear', 'ReversedMaterialDocumentItem', field].join(',');
            const rows = await remoteRowsPaged(api, path, { filter, select, inlineCount: false });
            const grouped = new Map();
            for (const item of rows) {
                const caseId = String(item[field] || '').trim();
                const document = String(item.MaterialDocument || '').trim();
                const year = String(item.MaterialDocumentYear || '').trim();
                if (!caseId || !document || !year) continue;
                const key = `${caseId}|${year}|${document}`;
                if (!grouped.has(key)) grouped.set(key, { caseId, year, document, items: [] });
                grouped.get(key).items.push(item);
            }
            for (const group of grouped.values()) {
                const current = found.get(group.caseId);
                const candidate = {
                    MaterialDocument: group.document,
                    MaterialDocumentYear: group.year,
                    Items: group.items.sort((a, b) => Number(a.MaterialDocumentItem || 0) - Number(b.MaterialDocumentItem || 0))
                };
                if (!current) found.set(group.caseId, {
                    success: true, Documents: [candidate],
                    Message: `SAP material documents found by Case ID '${group.caseId}'`
                });
                else current.Documents.push(candidate);
            }
        }
        return found;
    }

    async findDocumentItems(document, year, scenario, includeCancelled = false) {
        const config = cfg();
        const path = String(config.goodsIssueCaseLookupPath || '').trim();
        const field = String(config.goodsIssueCaseLookupField || '').trim();
        if (!path || !path.startsWith('/') || path === '/' || (scenario !== 'NursingShared' && !validFieldName(field))) {
            throw new NotConfiguredError('S/4 material-document result lookup is not configured');
        }
        const filter = `MaterialDocument eq '${escapeOData(document)}' and MaterialDocumentYear eq '${escapeOData(year)}'`;
        const fields = ['MaterialDocumentYear', 'MaterialDocument', 'MaterialDocumentItem', 'Material', 'Plant',
            'StorageLocation', 'Batch', 'GoodsMovementType', 'QuantityInBaseUnit', 'GoodsMovementIsCancelled'];
        if (scenario !== 'NursingShared') fields.push(field);
        const select = fields.join(',');
        const rows = await remoteRows(SERVICES.document,
            `${path}?$filter=${encodeURIComponent(filter)}&$select=${encodeURIComponent(select)}&$format=json`);
        return (includeCancelled ? rows : rows.filter(row => !bool(row.GoodsMovementIsCancelled)))
            .sort((left, right) => Number(left.MaterialDocumentItem || 0) - Number(right.MaterialDocumentItem || 0));
    }

    async getMaterialDocumentHeaderText(document, year) {
        const path = String(cfg().materialDocumentHeaderPath || '/A_MaterialDocumentHeader').trim();
        if (!path.startsWith('/') || path === '/') throw new NotConfiguredError('SAP material document header path is not configured');
        const key = `${path}(MaterialDocumentYear='${escapeOData(year)}',MaterialDocument='${escapeOData(document)}')`;
        const rows = await remoteRows(SERVICES.document, `${key}?$select=MaterialDocumentHeaderText&$format=json`);
        return String(rows[0]?.MaterialDocumentHeaderText || '').trim();
    }

    async getMaterialDocumentPostingDate(document, year) {
        const config = cfg();
        const path = String(config.materialDocumentHeaderPath || '/A_MaterialDocumentHeader').trim();
        if (!path.startsWith('/') || path === '/') {
            throw new NotConfiguredError('S/4 material-document header path is not configured');
        }
        const key = `${path}(MaterialDocumentYear='${escapeOData(year)}',MaterialDocument='${escapeOData(document)}')`;
        const response = await remoteRows(SERVICES.document, `${key}?$select=MaterialDocument,MaterialDocumentYear,PostingDate&$format=json`);
        const header = response[0];
        return dateOnly(header?.PostingDate) || null;
    }

    /** Header cancellation uses SAP's standard Cancel function import with query parameters only. */
    async cancelMaterialDocument({ MaterialDocument, MaterialDocumentYear, PostingDate }) {
        const path = String(cfg().materialDocumentCancelPath || '/Cancel').trim();
        if (!path.startsWith('/') || path === '/') {
            throw new NotConfiguredError('S/4 material-document cancellation path is not configured');
        }
        const date = String(PostingDate || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            throw new NotConfiguredError('The original SAP PostingDate is required for material-document cancellation');
        }
        const query = [
            `MaterialDocumentYear='${escapeOData(MaterialDocumentYear)}'`,
            `MaterialDocument='${escapeOData(MaterialDocument)}'`,
            `PostingDate=datetime'${date}T00:00:00'`
        ].join('&');
        const api = await cds.connect.to(SERVICES.document);
        let response;
        try {
            response = await api.send('POST', `${path}?${query}`, undefined, { accept: 'application/json' });
        } catch (error) {
            const statusCandidates = [error.reason?.response?.status, error.response?.status, error.reason?.statusCode,
                error.reason?.status, /status (\d{3})/i.exec(String(error.message || error.reason?.message || ''))?.[1],
                error.statusCode, error.status].map(Number).filter(Number.isFinite);
            const status = statusCandidates.find(code => code >= 400 && code < 500) ?? statusCandidates[0];
            const headers = error.response?.headers || error.reason?.response?.headers;
            const body = error.response?.body || error.response?.data || error.reason?.response?.body
                || error.reason?.response?.data || error.reason?.body || error.body;
            const sapMessage = sapMessageFrom(headers, body);
            if (status >= 400 && status < 500 && status !== 408) {
                return { success: false, Message: String(sapMessage || error.message || `SAP rejected cancellation (HTTP ${status})`) };
            }
            error.uncertain = true;
            if (sapMessage) error.sapMessage = sapMessage;
            throw error;
        }
        const responseData = response?.data ?? response;
        const envelope = resultOf(responseData);
        const result = envelope.Cancel || envelope.cancel || envelope.CancelResult || envelope;
        const header = result.MaterialDocumentHeader || result;
        const apiStatus = String(result.Status || result.status || header.Status || '').trim().toUpperCase();
        if (apiStatus === 'ERROR') {
            return { success: false, Message: result.Message || sapMessageFrom(response?.headers, responseData) || 'SAP rejected the cancellation.' };
        }
        return {
            success: true,
            MaterialDocument: header.MaterialDocument || header.ReversalDocument || header.ReversalMaterialDocument || null,
            MaterialDocumentYear: header.MaterialDocumentYear || header.ReversalDocumentYear || header.ReversalMaterialDocumentYear || null,
            ReversalPostingDate: dateOnly(header.PostingDate || header.ReversalPostingDate) || null,
            Message: result.Message || sapMessageFrom(response?.headers, responseData) || 'SAP material document cancelled successfully.'
        };
    }

    /** Cancel one material-document item through SAP's CancelItem function import. */
    async cancelMaterialDocumentItem({ MaterialDocument, MaterialDocumentYear, MaterialDocumentItem, PostingDate }) {
        const path = String(cfg().materialDocumentCancelItemPath || '/CancelItem').trim();
        if (!path.startsWith('/') || path === '/') {
            throw new NotConfiguredError('S/4 material-document item cancellation path is not configured');
        }
        const date = String(PostingDate || '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
            throw new NotConfiguredError('The original SAP PostingDate is required for material-document item cancellation');
        }
        if (!MaterialDocument || !MaterialDocumentYear || !MaterialDocumentItem) {
            throw new NotConfiguredError('SAP material document, year, and item are required for item cancellation');
        }
        const query = [
            `MaterialDocumentYear='${escapeOData(MaterialDocumentYear)}'`,
            `MaterialDocument='${escapeOData(MaterialDocument)}'`,
            `MaterialDocumentItem='${escapeOData(MaterialDocumentItem)}'`,
            `PostingDate=datetime'${date}T00:00:00'`
        ].join('&');
        const api = await cds.connect.to(SERVICES.document);
        let response;
        try {
            response = await api.send('POST', `${path}?${query}`, undefined, { accept: 'application/json' });
        } catch (error) {
            const statusCandidates = [error.reason?.response?.status, error.response?.status, error.reason?.statusCode,
                error.reason?.status, /status (\d{3})/i.exec(String(error.message || error.reason?.message || ''))?.[1],
                error.statusCode, error.status].map(Number).filter(Number.isFinite);
            const status = statusCandidates.find(code => code >= 400 && code < 500) ?? statusCandidates[0];
            const headers = error.response?.headers || error.reason?.response?.headers;
            const body = error.response?.body || error.response?.data || error.reason?.response?.body
                || error.reason?.response?.data || error.reason?.body || error.body;
            const sapMessage = sapMessageFrom(headers, body);
            if (status >= 400 && status < 500 && status !== 408) {
                return { success: false, Message: String(sapMessage || error.message || `SAP rejected item cancellation (HTTP ${status})`) };
            }
            error.uncertain = true;
            if (sapMessage) error.sapMessage = sapMessage;
            throw error;
        }
        const responseData = response?.data ?? response;
        const envelope = resultOf(responseData);
        const result = envelope.CancelItem || envelope.cancelItem || envelope.CancelItemResult || envelope;
        const header = result.MaterialDocumentHeader || result;
        const apiStatus = String(result.Status || result.status || header.Status || '').trim().toUpperCase();
        if (apiStatus === 'ERROR') {
            return { success: false, Message: result.Message || sapMessageFrom(response?.headers, responseData) || 'SAP rejected the item cancellation.' };
        }
        return {
            success: true,
            MaterialDocument: header.MaterialDocument || header.ReversalDocument || header.ReversalMaterialDocument || null,
            MaterialDocumentYear: header.MaterialDocumentYear || header.ReversalDocumentYear || header.ReversalMaterialDocumentYear || null,
            MaterialDocumentItem: result.MaterialDocumentItem || result.ReversalDocumentItem || result.ReversalMaterialDocumentItem || null,
            ReversalPostingDate: dateOnly(header.PostingDate || header.ReversalPostingDate) || null,
            Message: result.Message || sapMessageFrom(response?.headers, responseData) || 'SAP material document item cancelled successfully.'
        };
    }

    async listMaterialDocumentItems({ fromDate, toDate, plant, material, movementType, documentReferences, includeScanType }) {
        const config = cfg();
        const itemPath = String(config.materialDocumentItemsPath || '/A_MaterialDocumentItem').trim();
        const headerPath = String(config.materialDocumentHeaderPath || config.goodsReceiptHeaderPath || '/A_MaterialDocumentHeader').trim();
        if (!itemPath.startsWith('/') || itemPath === '/') {
            throw new NotConfiguredError('S/4 material-document item path is not configured');
        }
        if (!headerPath.startsWith('/') || headerPath === '/') {
            throw new NotConfiguredError('S/4 material-document header path is not configured');
        }

        // PostingDate is a header field in API_MATERIAL_DOCUMENT_SRV; the item
        // entity has no PostingDate property. First find headers in the selected
        // date range, then fetch their item rows and join the posting date here.
        const exactDocumentReferences = [...new Map((Array.isArray(documentReferences) ? documentReferences : [])
            .map(reference => {
                const year = String(reference.MaterialDocumentYear || reference.year || '').trim();
                const document = String(reference.MaterialDocument || reference.document || '').trim();
                return year && document ? [`${year}|${document}`, { year, document }] : null;
            }).filter(Boolean)).values()];
        const headerFilter = exactDocumentReferences.length
            ? `(${exactDocumentReferences.map(reference =>
                `(MaterialDocumentYear eq '${escapeOData(reference.year)}'`
                + ` and MaterialDocument eq '${escapeOData(reference.document)}')`
            ).join(' or ')})`
            : [
                `PostingDate ge datetime'${fromDate}T00:00:00'`,
                `PostingDate le datetime'${toDate}T23:59:59'`
            ].join(' and ');
        const headerFields = [
            'MaterialDocumentYear', 'MaterialDocument', 'PostingDate', 'DocumentDate',
            'CreationDate', 'CreatedByUser', 'MaterialDocumentHeaderText'
        ].join(',');
        const api = await cds.connect.to(SERVICES.document);
        const headers = await remoteRowsPaged(api, headerPath, {
            filter: headerFilter,
            select: headerFields,
            orderBy: 'PostingDate desc,MaterialDocumentYear desc,MaterialDocument desc',
            inlineCount: false
        });
        const headerByDocument = new Map();
        for (const header of headers) {
            const year = String(header.MaterialDocumentYear || '');
            const document = String(header.MaterialDocument || '');
            if (year && document) headerByDocument.set(`${year}|${document}`, {
                PostingDate: dateOnly(header.PostingDate) || null,
                DocumentDate: dateOnly(header.DocumentDate) || null,
                CreationDate: dateOnly(header.CreationDate) || null,
                CreatedByUser: String(header.CreatedByUser || ''),
                MaterialDocumentHeaderText: String(header.MaterialDocumentHeaderText || '')
            });
        }
        const documentKeys = [...headerByDocument.keys()];
        if (!documentKeys.length) return [];

        const itemFilters = [];
        if (String(plant || '').trim()) itemFilters.push(`Plant eq '${escapeOData(plant)}'`);
        if (String(material || '').trim()) itemFilters.push(`Material eq '${escapeOData(material)}'`);
        if (String(movementType || '').trim()) itemFilters.push(`GoodsMovementType eq '${escapeOData(movementType)}'`);
        const caseIdField = String(config.goodsIssueCaseLookupField || '').trim();
        const itemFields = [
            'MaterialDocumentYear', 'MaterialDocument', 'MaterialDocumentItem',
            'Material', 'Plant', 'StorageLocation', 'GoodsMovementType', 'Batch',
            'QuantityInBaseUnit', 'EntryUnit', 'CostCenter', 'ProfitCenter', 'GoodsMovementIsCancelled'
        ];
        if (validFieldName(caseIdField)) itemFields.push(caseIdField);
        const fields = itemFields.join(',');
        const fieldsWithScanType = `${fields},YY1_ScanType_MMI,YY1_ScanType_MMIT`;
        const allRows = [];
        const documentChunkSize = 25;
        const documentChunks = [];
        for (let offset = 0; offset < documentKeys.length; offset += documentChunkSize) {
            documentChunks.push(documentKeys.slice(offset, offset + documentChunkSize));
        }
        const itemRowsByChunk = await mapWithConcurrency(documentChunks, 3, async keys => {
            const documentFilter = keys.map(key => {
                const [year, document] = key.split('|');
                return `(MaterialDocumentYear eq '${escapeOData(year)}' and MaterialDocument eq '${escapeOData(document)}')`;
            }).join(' or ');
            const filter = [`(${documentFilter})`, ...itemFilters].join(' and ');
            const options = {
                filter,
                select: includeScanType ? fieldsWithScanType : fields,
                orderBy: 'MaterialDocumentYear desc,MaterialDocument desc,MaterialDocumentItem',
                inlineCount: false
            };
            try {
                return await remoteRowsPaged(api, itemPath, options);
            } catch (error) {
                // Preserve the document list on SAP tenants where the extension is unpublished.
                const statuses = [error.reason?.response?.status, error.response?.status,
                    error.reason?.statusCode, error.statusCode, error.status, error.code];
                if (!includeScanType || !statuses.some(status => Number(status) === 400)) throw error;
                return remoteRowsPaged(api, itemPath, { ...options, select: fields });
            }
        });
        itemRowsByChunk.forEach(rows => allRows.push(...rows));

        // The original item only carries a cancellation flag. Resolve its
        // reversal item through SAP's ReversedMaterialDocument* references so
        // the report can show the actual reversal document even when it was
        // posted outside the selected original-document date range.
        const reversalByOriginal = new Map();
        const cancelledItems = allRows.filter(row => bool(row.GoodsMovementIsCancelled)
            && row.MaterialDocument && row.MaterialDocumentYear && row.MaterialDocumentItem);
        if (cancelledItems.length) {
            try {
                const reversalFields = [
                    'MaterialDocumentYear', 'MaterialDocument', 'MaterialDocumentItem',
                    'ReversedMaterialDocument', 'ReversedMaterialDocumentYear', 'ReversedMaterialDocumentItem'
                ].join(',');
                const reversalRows = [];
                const reversalChunkSize = 10;
                const originalDocuments = [...new Map(cancelledItems.map(row => {
                    const year = String(row.MaterialDocumentYear || '');
                    const document = String(row.MaterialDocument || '');
                    return [`${year}|${document}`, { year, document }];
                })).values()];
                const originalChunks = [];
                for (let offset = 0; offset < originalDocuments.length; offset += reversalChunkSize) {
                    originalChunks.push(originalDocuments.slice(offset, offset + reversalChunkSize));
                }
                const reversalRowsByChunk = await mapWithConcurrency(originalChunks, 3, originals => {
                    const originalFilter = originals.map(original =>
                        `(ReversedMaterialDocumentYear eq '${escapeOData(original.year)}'`
                        + ` and ReversedMaterialDocument eq '${escapeOData(original.document)}')`
                    ).join(' or ');
                    return remoteRowsPaged(api, itemPath, {
                        filter: originalFilter,
                        select: reversalFields,
                        orderBy: 'MaterialDocumentYear desc,MaterialDocument desc,MaterialDocumentItem',
                        inlineCount: false
                    });
                });
                reversalRowsByChunk.forEach(rows => reversalRows.push(...rows));

                const reversalDocumentKeys = [...new Set(reversalRows
                    .filter(row => row.MaterialDocument && row.MaterialDocumentYear)
                    .map(row => `${String(row.MaterialDocumentYear)}|${String(row.MaterialDocument)}`))];
                const missingReversalHeaders = reversalDocumentKeys.filter(key => !headerByDocument.has(key));
                const missingHeaderChunks = [];
                for (let offset = 0; offset < missingReversalHeaders.length; offset += 25) {
                    missingHeaderChunks.push(missingReversalHeaders.slice(offset, offset + 25));
                }
                const reversalHeadersByChunk = await mapWithConcurrency(missingHeaderChunks, 3, keys => {
                    const filter = keys.map(key => {
                        const [year, document] = key.split('|');
                        return `(MaterialDocumentYear eq '${escapeOData(year)}' and MaterialDocument eq '${escapeOData(document)}')`;
                    }).join(' or ');
                    return remoteRowsPaged(api, headerPath, {
                        filter,
                        select: headerFields,
                        orderBy: 'PostingDate desc,MaterialDocumentYear desc,MaterialDocument desc',
                        inlineCount: false
                    });
                });
                reversalHeadersByChunk.flat().forEach(header => {
                    const year = String(header.MaterialDocumentYear || '');
                    const document = String(header.MaterialDocument || '');
                    if (year && document) headerByDocument.set(`${year}|${document}`, {
                        PostingDate: dateOnly(header.PostingDate) || null,
                        DocumentDate: dateOnly(header.DocumentDate) || null,
                        CreationDate: dateOnly(header.CreationDate) || null,
                        CreatedByUser: String(header.CreatedByUser || ''),
                        MaterialDocumentHeaderText: String(header.MaterialDocumentHeaderText || '')
                    });
                });

                const normalizedItem = value => String(value || '').trim().replace(/^0+(?=\d)/, '');
                const targetOriginals = new Set(cancelledItems.map(row =>
                    `${String(row.MaterialDocumentYear || '')}|${String(row.MaterialDocument || '')}|${normalizedItem(row.MaterialDocumentItem)}`));
                for (const reversal of reversalRows) {
                    const key = `${String(reversal.ReversedMaterialDocumentYear || '')}|`
                        + `${String(reversal.ReversedMaterialDocument || '')}|`
                        + normalizedItem(reversal.ReversedMaterialDocumentItem);
                    if (!targetOriginals.has(key)) continue;
                    const documentKey = `${String(reversal.MaterialDocumentYear || '')}|${String(reversal.MaterialDocument || '')}`;
                    const header = headerByDocument.get(documentKey) || {};
                    const current = reversalByOriginal.get(key);
                    const reversalDate = dateOnly(header.PostingDate) || '';
                    if (!current || reversalDate > current.ReversalPostingDate) {
                        reversalByOriginal.set(key, {
                            ReversalDocument: String(reversal.MaterialDocument || ''),
                            ReversalDocumentYear: String(reversal.MaterialDocumentYear || ''),
                            ReversalDocumentItem: String(reversal.MaterialDocumentItem || ''),
                            ReversalPostingDate: reversalDate,
                            ReversalCreatedByUser: String(header.CreatedByUser || '')
                        });
                    }
                }
            } catch (error) {
                // Keep the main S/4 material-document report available if the
                // optional reversal-link lookup is not supported by a tenant.
                log.warn('Could not resolve S/4 reversal-document references', error.message || error);
            }
        }

        const materialIds = [...new Set(allRows.map(row => String(row.Material || '').trim()).filter(Boolean))];
        let productByMaterial = new Map();
        try {
            const products = await productCatalogApi.getProductDetailsByIds(materialIds);
            productByMaterial = new Map(products.map(product => [product.Material, product]));
        } catch (error) {
            // Product text/type enriches the report, but a catalog read failure
            // must not hide material-document data that S/4 returned successfully.
            log.warn('Could not enrich S/4 material-document rows with product descriptions', error.message || error);
        }

        return allRows.map(row => {
            const key = `${String(row.MaterialDocumentYear || '')}|${String(row.MaterialDocument || '')}`;
            const header = headerByDocument.get(key) || {};
            const product = productByMaterial.get(String(row.Material || '')) || {};
            const reversal = reversalByOriginal.get(`${String(row.MaterialDocumentYear || '')}|`
                + `${String(row.MaterialDocument || '')}|${String(row.MaterialDocumentItem || '').trim().replace(/^0+(?=\d)/, '')}`) || {};
            return {
                MaterialDocumentYear: String(row.MaterialDocumentYear || ''),
                MaterialDocument: String(row.MaterialDocument || ''),
                MaterialDocumentItem: String(row.MaterialDocumentItem || ''),
                PostingDate: header.PostingDate || null,
                DocumentDate: header.DocumentDate || null,
                CreationDate: header.CreationDate || null,
                CreatedByUser: header.CreatedByUser || '',
                MaterialDocumentHeaderText: header.MaterialDocumentHeaderText || '',
                Material: String(row.Material || ''),
                MaterialDescription: product.MaterialDescription || '',
                ProductType: product.ProductType || '',
                CaseId: validFieldName(caseIdField) ? String(row[caseIdField] || '') : '',
                ...(includeScanType && {
                    ScanType: String(row.YY1_ScanType_MMI || ''),
                    ScanTypeDescription: String(row.YY1_ScanType_MMIT || '')
                }),
                Plant: String(row.Plant || ''),
                StorageLocation: String(row.StorageLocation || ''),
                GoodsMovementType: String(row.GoodsMovementType || ''),
                Batch: String(row.Batch || ''),
                QuantityInBaseUnit: String(row.QuantityInBaseUnit ?? ''),
                EntryUnit: String(row.EntryUnit || product.BaseUnit || ''),
                CostCenter: String(row.CostCenter || ''),
                ProfitCenter: String(row.ProfitCenter || ''),
                GoodsMovementIsCancelled: bool(row.GoodsMovementIsCancelled),
                ReversalDocument: reversal.ReversalDocument || '',
                ReversalDocumentYear: reversal.ReversalDocumentYear || '',
                ReversalDocumentItem: reversal.ReversalDocumentItem || '',
                ReversalPostingDate: reversal.ReversalPostingDate || null,
                ReversalCreatedByUser: reversal.ReversalCreatedByUser || ''
            };
        });
    }

    async findResultByCaseId(_key, _scenario, caseId) {
        return this._findResultByCaseId(caseId);
    }

}

class MockS4MaterialApi {
    constructor() {
        this.byKey = new Map();
        this.documents = new Map();
        this.seq = 4900000000;
        this.year = String(new Date().getFullYear());
    }

    _stock() { return cds.entities('aaml.mc').BatchStockSnapshot; }

    async getBatchStock({ material, plant, storageLocation, batch, serviceDate }) {
        const row = await SELECT.one.from(this._stock()).where({ Material: material, Plant: plant, StorageLocation: storageLocation, Batch: batch });
        if (!row) return null;
        const flags = eligibleBatch(row, row, row, serviceDate);
        return flags.eligible && Number(row.InventoryStockType || '01') === 1 && !String(row.InventorySpecialStockType || '').trim()
            ? { ...row, ShelfLifeExpirationDate: dateOnly(row.ShelfLifeExpirationDate) || null } : null;
    }

    async listBatchStock({ material, plant, storageLocation, serviceDate }) {
        const rows = await SELECT.from(this._stock()).where({ Material: material, Plant: plant, StorageLocation: storageLocation });
        return rows.filter(row => {
            const flags = eligibleBatch(row, row, row, serviceDate);
            return flags.eligible && Number(row.InventoryStockType || '01') === 1
                && !String(row.InventorySpecialStockType || '').trim() && Number(row.UnrestrictedQty) > 0 && row.Batch;
        }).map(row => ({ ...row, ShelfLifeExpirationDate: dateOnly(row.ShelfLifeExpirationDate) || null }));
    }

    async listDailyReceivedBatches({ material, plant, storageLocation, serviceDate }) {
        const prefix = nuclearCalc.liquidBatchPrefixFromServiceDate(serviceDate);
        const rows = await SELECT.from(this._stock()).where({ Material: material, Plant: plant, StorageLocation: storageLocation });
        return rows.filter(row => {
            const flags = eligibleBatch(row, row, row, serviceDate);
            return String(row.Batch || '').startsWith(prefix) && flags.eligible
                && Number(row.InventoryStockType || '01') === 1 && !String(row.InventorySpecialStockType || '').trim();
        }).map(row => ({ ...row, ReceivedQty: row.ReceivedQty ?? row.UnrestrictedQty,
            ShelfLifeExpirationDate: dateOnly(row.ShelfLifeExpirationDate) || null }));
    }

    async getMaterialStock({ material, plant, storageLocation }) {
        const rows = await SELECT.from(this._stock()).where({ Material: material, Plant: plant, StorageLocation: storageLocation });
        return rows.filter(row => Number(row.InventoryStockType || '01') === 1 && !String(row.InventorySpecialStockType || '').trim())
            .reduce((sum, row) => sum + Number(row.UnrestrictedQty || 0), 0);
    }

    async findResultByCaseId(key) { return this.byKey.get(key) || null; }

    async findResultsByCaseIds(caseIds) {
        const wanted = new Set((caseIds || []).map(String));
        const grouped = new Map();
        for (const stored of this.documents.values()) for (const item of stored.Items || []) {
            const caseId = String(item.CaseId || '');
            if (!wanted.has(caseId) || item.GoodsMovementIsCancelled) continue;
            const key = `${caseId}|${item.MaterialDocumentYear}|${item.MaterialDocument}`;
            if (!grouped.has(key)) grouped.set(key, { caseId, document: item.MaterialDocument,
                year: item.MaterialDocumentYear, items: [] });
            grouped.get(key).items.push(item);
        }
        const found = new Map();
        for (const group of grouped.values()) {
            const candidate = { MaterialDocument: group.document, MaterialDocumentYear: group.year, Items: group.items };
            if (!found.has(group.caseId)) found.set(group.caseId, { success: true, Documents: [],
                Message: `Mock SAP material documents found by Case ID '${group.caseId}'` });
            found.get(group.caseId).Documents.push(candidate);
        }
        return found;
    }

    async postMaterialDocument(payload) {
        const existing = this.byKey.get(payload.IdempotencyKey);
        if (existing) return existing;
        if (!payload.Items?.length || payload.Items.some(item => !(Number(item.Quantity) > 0))) {
            return { success: false, Message: 'Mock posting: every material document item must have a positive quantity' };
        }
        const result = {
            success: true,
            MaterialDocument: String(++this.seq),
            MaterialDocumentYear: this.year,
            Items: payload.Items.map(item => ({
                MaterialDocumentLine: item.MaterialDocumentLine,
                MaterialDocumentItem: String(item.MaterialDocumentLine).padStart(6, '0')
            })),
            Message: 'Mock posting successful'
        };
        this.byKey.set(payload.IdempotencyKey, result);
        this.documents.set(`${result.MaterialDocumentYear}|${result.MaterialDocument}`, {
            result,
            HeaderText: payload.MaterialDocumentHeaderText,
            PostingDate: dateOnly(payload.PostingDate) || null,
            PostingScenario: payload.PostingScenario,
            Items: payload.Items.map((item, index) => ({
                ...item,
                MaterialDocument: result.MaterialDocument,
                MaterialDocumentYear: result.MaterialDocumentYear,
                MaterialDocumentItem: result.Items[index]?.MaterialDocumentItem,
                GoodsMovementIsCancelled: false
            })),
            Cancelled: false
        });
        return result;
    }

    async getMaterialDocumentHeaderText(document, year) {
        return this.documents.get(`${year}|${document}`)?.HeaderText || '';
    }

    async getMaterialDocumentPostingDate(document, year) {
        return this.documents.get(`${year}|${document}`)?.PostingDate || null;
    }

    async findDocumentItems(document, year, scenario, includeCancelled = false) {
        const stored = this.documents.get(`${year}|${document}`);
        if (!stored) return [];
        return includeCancelled ? stored.Items : stored.Items.filter(item => !item.GoodsMovementIsCancelled);
    }

    async cancelMaterialDocument({ MaterialDocument, MaterialDocumentYear, PostingDate }) {
        const stored = this.documents.get(`${MaterialDocumentYear}|${MaterialDocument}`);
        if (!stored) return { success: false, Message: `Mock SAP document ${MaterialDocument}/${MaterialDocumentYear} was not found.` };
        if (stored.Cancelled) return { success: false, Message: `Mock SAP document ${MaterialDocument}/${MaterialDocumentYear} is already cancelled.` };
        if (stored.PostingDate && stored.PostingDate !== String(PostingDate || '').slice(0, 10)) {
            return { success: false, Message: 'The cancellation PostingDate does not match the original SAP posting date.' };
        }
        stored.Cancelled = true;
        stored.Items.forEach(item => { item.GoodsMovementIsCancelled = true; });
        const reversalDocument = String(++this.seq);
        this.documents.set(`${this.year}|${reversalDocument}`, {
            PostingDate: stored.PostingDate || String(PostingDate || '').slice(0, 10) || null,
            PostingScenario: stored.PostingScenario,
            Items: stored.Items.map(item => ({ ...item, MaterialDocument: reversalDocument,
                MaterialDocumentYear: this.year, GoodsMovementIsCancelled: false })),
            Cancelled: false
        });
        return {
            success: true,
            MaterialDocument: reversalDocument,
            MaterialDocumentYear: this.year,
            ReversalPostingDate: stored.PostingDate || String(PostingDate || '').slice(0, 10) || null,
            Message: 'Mock SAP material document cancelled successfully.'
        };
    }

    async cancelMaterialDocumentItem({ MaterialDocument, MaterialDocumentYear, MaterialDocumentItem, PostingDate }) {
        const stored = this.documents.get(`${MaterialDocumentYear}|${MaterialDocument}`);
        if (!stored) return { success: false, Message: `Mock SAP document ${MaterialDocument}/${MaterialDocumentYear} was not found.` };
        const item = stored.Items.find(row => String(row.MaterialDocumentItem || '') === String(MaterialDocumentItem || ''));
        if (!item) return { success: false, Message: `Mock SAP item ${MaterialDocumentItem} was not found in ${MaterialDocument}/${MaterialDocumentYear}.` };
        if (item.GoodsMovementIsCancelled) return { success: false, Message: `Mock SAP item ${MaterialDocument}/${MaterialDocumentYear}/${MaterialDocumentItem} is already cancelled.` };
        if (stored.PostingDate && stored.PostingDate !== String(PostingDate || '').slice(0, 10)) {
            return { success: false, Message: 'The cancellation PostingDate does not match the original SAP posting date.' };
        }
        item.GoodsMovementIsCancelled = true;
        stored.Cancelled = stored.Items.every(row => Boolean(row.GoodsMovementIsCancelled));
        const reversalDocument = String(++this.seq);
        const reversalItem = {
            ...item,
            MaterialDocument: reversalDocument,
            MaterialDocumentYear: this.year,
            MaterialDocumentItem: String(item.MaterialDocumentItem),
            GoodsMovementIsCancelled: false
        };
        if (Number.isFinite(Number(reversalItem.QuantityInBaseUnit)))
            reversalItem.QuantityInBaseUnit = -Math.abs(Number(reversalItem.QuantityInBaseUnit));
        this.documents.set(`${this.year}|${reversalDocument}`, {
            PostingDate: stored.PostingDate || String(PostingDate || '').slice(0, 10) || null,
            PostingScenario: stored.PostingScenario,
            Items: [reversalItem],
            Cancelled: false
        });
        return {
            success: true,
            MaterialDocument: reversalDocument,
            MaterialDocumentYear: this.year,
            MaterialDocumentItem: String(MaterialDocumentItem),
            ReversalPostingDate: stored.PostingDate || String(PostingDate || '').slice(0, 10) || null,
            Message: 'Mock SAP material document item cancelled successfully.'
        };
    }

}

class ConfiguredS4MaterialApi {
    constructor() {
        this.remote = new RemoteS4MaterialApi();
        this.mock = new MockS4MaterialApi();
    }

    _reader() { return remoteReadsEnabled() ? this.remote : this.mock; }
    _writer(scenario) { return remotePostingEnabled(scenario) ? this.remote : this.mock; }

    getBatchStock(args) { return this._reader().getBatchStock(args); }
    listBatchStock(args) { return this._reader().listBatchStock(args); }
    listDailyReceivedBatches(args) { return this._reader().listDailyReceivedBatches(args); }
    getRemoteBatchStock(args) { return this.remote.listBatchStock(args); }
    getMaterialStock(args) { return this._reader().getMaterialStock(args); }
    getRemoteMaterialStock(args) { return this.remote.getMaterialStock(args); }
    getRemoteMaterialStockRows(args) { return this.remote.getMaterialStockRows(args); }

    getHospitalModalityCostCenters(hospital, modality) {
        return this.remote.getHospitalModalityCostCenters(hospital, modality);
    }

    listHospitalModalityOptions() {
        return this.remote.listHospitalModalityOptions();
    }

    /** Exactly one confirmed S/4 cost center per Hospital + Modality; throws a readable Error otherwise. */
    async resolveCostCenter(hospital, modality) {
        const rows = await this.remote.getHospitalModalityCostCenters(hospital, modality);
        const unique = field => [...new Set(rows.map(row => String(row[field] || '').trim()).filter(Boolean))];
        const centers = unique('CostCenter');
        if (centers.length !== 1) {
            throw new Error(centers.length
                ? `S/4 returned ${centers.length} cost centers for ${hospital}/${modality}; one confirmed cost center is required`
                : `S/4 returned no cost center for ${hospital || '(blank)'}/${modality || '(blank)'}`);
        }
        const profitCenters = unique('ProfitCenter');
        return { CostCenter: centers[0], ProfitCenter: profitCenters.length === 1 ? profitCenters[0] : '' };
    }

    findResultByCaseId(key, scenario, caseId) {
        return this._writer(scenario).findResultByCaseId(key, scenario, caseId);
    }

    findResultsByCaseIds(caseIds, scenario) {
        return this._writer(scenario).findResultsByCaseIds(caseIds, scenario);
    }

    findDocumentItems(document, year, scenario, includeCancelled = false) {
        const writer = this._writer(scenario);
        return writer.findDocumentItems ? writer.findDocumentItems(document, year, scenario, includeCancelled) : Promise.resolve([]);
    }

    getMaterialDocumentHeaderText(document, year, scenario) {
        return this._writer(scenario).getMaterialDocumentHeaderText(document, year);
    }

    getMaterialDocumentPostingDate(document, year, scenario) {
        return this._writer(scenario).getMaterialDocumentPostingDate(document, year, scenario);
    }

    cancelMaterialDocument(args) {
        return this._writer(args.PostingScenario).cancelMaterialDocument(args);
    }

    cancelMaterialDocumentItem(args) {
        return this._writer(args.PostingScenario).cancelMaterialDocumentItem(args);
    }

    listMaterialDocumentItems(args) {
        // This endpoint intentionally bypasses the mock/read profile: the caller
        // explicitly requested live S/4 material-document data.
        return this.remote.listMaterialDocumentItems(args);
    }

    postMaterialDocument(payload) {
        return this._writer(payload.PostingScenario).postMaterialDocument(payload);
    }

}

let instance;
const getS4Api = () => instance || (instance = new ConfiguredS4MaterialApi());

module.exports = { getS4Api, NotConfiguredError, PostingPeriodStockUnavailableError, getRemotePostingConfigIssues };
