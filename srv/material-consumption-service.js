'use strict';
const crypto = require('crypto');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../.env') });
const cds = require('@sap/cds');
const cc = require('./lib/case-consumption');
const dc = require('./lib/daily-close');
const sn = require('./lib/shared-nursing');
const cs = require('./lib/case-sessions');
const { equipment: validateEquipment } = require('../common/validation/validators');
const { getS4Api } = require('../common/integration/s4-material-api');
const productCatalogApi = require('../common/integration/s4-product-catalog-api');
const { SELECT, INSERT, UPDATE } = cds.ql;

/** Thin handler layer: all business logic lives in srv/lib + /common. */
module.exports = class MaterialConsumptionService extends cds.ApplicationService {
  init() {
    const validateHospitalModalityMapping = async (req, isUpdate) => {
      const { Hospitals, Modalities, HospitalModalityMap } = cds.entities('aaml.mc');
      const key = req.data.ID || (Array.isArray(req.params) && req.params.find(param => param && param.ID)?.ID);
      const stored = isUpdate && key ? await SELECT.one.from(HospitalModalityMap).where({ ID: key }) : null;
      if (isUpdate && !stored) return req.reject(404, 'Hospital + Modality mapping was not found.');
      const current = stored && { ...stored, Hospital: stored.Hospital_Code, Modality: stored.Modality_Code };

      const merged = { ...(current || {}), ...req.data };
      const Hospital = String(merged.Hospital || '').trim();
      const Modality = String(merged.Modality || '').trim();
      const Plant = String(merged.Plant || '').trim();
      const StorageLocation = String(merged.StorageLocation || '').trim();
      if (!Hospital) return req.reject(400, 'Hospital is required.');
      if (!Modality) return req.reject(400, 'Modality is required.');
      if (!Plant) return req.reject(400, 'Plant is required for case consumption.');
      if (!StorageLocation) return req.reject(400, 'StorageLocation is required for case consumption.');
      if (!await SELECT.one.from(Hospitals).where({ Code: Hospital })) {
        return req.reject(400, `Unknown Hospital code '${Hospital}'. Read valid codes from the Hospitals entity.`);
      }
      if (!await SELECT.one.from(Modalities).where({ Code: Modality })) {
        return req.reject(400, `Unknown Modality code '${Modality}'. Read valid codes from the Modalities entity.`);
      }

      const active = merged.Active !== false;
      if (active) {
        const samePair = await SELECT.from(HospitalModalityMap).where({ Hospital_Code: Hospital, Modality_Code: Modality, Active: true });
        if (samePair.some(mapping => mapping.ID !== key)) {
          return req.reject(409, `An active mapping already exists for Hospital '${Hospital}' and Modality '${Modality}'.`);
        }
      }

      Object.assign(req.data, { Hospital, Modality, Plant, StorageLocation });
      if (Object.prototype.hasOwnProperty.call(merged, 'CostCenter')) req.data.CostCenter = String(merged.CostCenter || '').trim() || null;
      if (Object.prototype.hasOwnProperty.call(merged, 'CopaAssignment')) req.data.CopaAssignment = String(merged.CopaAssignment || '').trim() || null;
    };

    const normalizeSLocApiMapping = async (req, stored, excludeId) => {
      const { Hospitals, Modalities, HospitalModalityMap } = cds.entities('aaml.mc');
      const HospitalId = String(req.data.HospitalId ?? stored?.Hospital_Code ?? '').trim();
      const ModalityId = String(req.data.ModalityId ?? stored?.Modality_Code ?? '').trim();
      const StorageLocationId = String(req.data.StorageLocationId ?? stored?.StorageLocation ?? '').trim();
      const Plant = String(stored?.Plant || cds.env.aaml?.s4?.plant || '1100').trim();
      if (!HospitalId) return req.reject(400, 'HospitalId is required.');
      if (!ModalityId) return req.reject(400, 'ModalityId is required.');
      if (!StorageLocationId) return req.reject(400, 'StorageLocationId is required.');
      if (!await SELECT.one.from(Hospitals).where({ Code: HospitalId })) {
        return req.reject(400, `Unknown HospitalId '${HospitalId}'. Read valid codes from the Hospitals entity.`);
      }
      if (!await SELECT.one.from(Modalities).where({ Code: ModalityId })) {
        return req.reject(400, `Unknown ModalityId '${ModalityId}'. Read valid codes from the Modalities entity.`);
      }
      const samePair = await SELECT.from(HospitalModalityMap).where({
        Hospital_Code: HospitalId,
        Modality_Code: ModalityId,
        Active: true
      });
      if (samePair.some(mapping => mapping.ID !== excludeId)) {
        return req.reject(409, `An active mapping already exists for HospitalId '${HospitalId}' and ModalityId '${ModalityId}'.`);
      }
      return { HospitalId, ModalityId, StorageLocationId, Plant };
    };

    this.before('CREATE', 'ModalityProfitCenterMappings', async req => {
      const code = String(req.data.Modality || '').trim();
      if (!code) return req.reject(400, 'Modality is required.');
      const { Modalities } = cds.entities('aaml.mc');
      const modality = await SELECT.one.from(Modalities).where({ Code: code });
      if (!modality) return req.reject(400, `Unknown Modality code '${code}'. Read valid codes from the Modalities entity.`);
      req.data.Modality = code;
      req.data.ProfitCenter = String(req.data.ProfitCenter || '').trim();
      if (!req.data.ProfitCenter) return req.reject(400, 'ProfitCenter is required.');
    });
    this.before('CREATE', 'HospitalModalityMappings', req => validateHospitalModalityMapping(req, false));
    this.before('UPDATE', 'HospitalModalityMappings', req => validateHospitalModalityMapping(req, true));
    this.on('CREATE', 'HospitalModalitySLocMappings', async req => {
      const { HospitalModalityMap } = cds.entities('aaml.mc');
      const values = await normalizeSLocApiMapping(req);
      const ID = crypto.randomUUID();
      await this.run(INSERT.into(HospitalModalityMap).entries({
        ID,
        Hospital_Code: values.HospitalId,
        Modality_Code: values.ModalityId,
        Plant: values.Plant,
        StorageLocation: values.StorageLocationId,
        Active: true
      }));
      return { ID, HospitalId: values.HospitalId, ModalityId: values.ModalityId, StorageLocationId: values.StorageLocationId };
    });
    this.on('UPDATE', 'HospitalModalitySLocMappings', async req => {
      const { HospitalModalityMap } = cds.entities('aaml.mc');
      const key = req.data.ID || (Array.isArray(req.params) && req.params.find(param => param && param.ID)?.ID);
      const stored = key ? await SELECT.one.from(HospitalModalityMap).where({ ID: key }) : null;
      if (!stored) return req.reject(404, 'Hospital + Modality mapping was not found.');
      const values = await normalizeSLocApiMapping(req, stored, key);
      await this.run(UPDATE(HospitalModalityMap).set({
        Hospital_Code: values.HospitalId,
        Modality_Code: values.ModalityId,
        Plant: values.Plant,
        StorageLocation: values.StorageLocationId,
        Active: true
      }).where({ ID: key }));
      return { ID: key, HospitalId: values.HospitalId, ModalityId: values.ModalityId, StorageLocationId: values.StorageLocationId };
    });

    this.on('receiveFromRis', req => cc.receiveFromRis(req.data.rows, req));
    this.on('calculateNuclear', req => cc.calculateRows(req.data.ids));
    this.on('blockCasePosting', req => cc.setPostingBlock(req.data.ID, true));
    this.on('unblockCasePosting', req => cc.setPostingBlock(req.data.ID, false));
    this.on('postSelected', req => cc.postSelected(req.data.ids));
    this.on('cancelCaseItems', req => cc.cancelCaseItems(req.data.ids, {
      reason: String(req.data.reason || req.data.Reason || '').trim().slice(0, 255) || null
    }));
    this.on('refreshSapDocumentItems', () => cc.refreshSapDocumentItems());
    this.on('refreshSapDocumentItemsForPeriod', req => cc.refreshSapDocumentItems(req.data));
    this.on('reversePrimary', req => cc.reversePrimary(req.data, req.user.id));
    this.on('determineLiquidBatch', req => cc.determineLiquidBatch(req.data.serviceDate));
    this.on('determinePowderBatch', req => cc.determinePowderBatch(req.data));
    this.on('calculateWaste', req => dc.previewWaste(req.data.serviceDate));
    this.on('executeDailyClose', req => dc.executeDailyClose(req.data.serviceDate, {
      material: req.data.material, plant: req.data.plant, storageLocation: req.data.storageLocation
    }));
    this.on('reverseWaste', req => dc.reverseWaste(req.data.dailyCloseId, req.data.reason));
    this.on('getNuclearPostingStatus', req => dc.getNuclearPostingStatus(req.data.caseId));
    this.on('listNursingAssignments', () => sn.listNursingAssignments());
    this.on('READ', 'NursingAssignments', async () => {
      const rows = await sn.listNursingAssignments();
      return rows.map(row => ({
        ID: [row.Plant, row.StorageLocation, row.Hospital, row.Modality].join('|'),
        Hospital: row.Hospital,
        Modality: row.Modality,
        Plant: row.Plant,
        StorageLocation: row.StorageLocation
      }));
    });
    this.on('searchNursingMaterials', req => sn.search(req.data));
    this.on('deriveSharedAssignment', req => sn.derive(req.data.hospital, req.data.modality));
    this.on('validateShared', req => sn.validate(req.data.input));
    this.on('postShared', req => sn.post(req.data.input));
    this.on('listSharedTransactions', () => sn.listTransactions());
    this.on('listSharedTransactionsForPeriod', req => sn.listTransactions(req.data));
    this.on('readSharedTransaction', req => sn.transactionDetail(req.data.ID));
    this.on('saveSharedTransaction', req => sn.saveTransaction(req.data.input));
    this.on('postSharedTransaction', req => sn.postTransaction(req.data.input));
    this.on('cancelSharedItems', async req => {
      const items = await sn.cancelSharedItems(req.data.ids, {
        reason: String(req.data.reason || '').trim().slice(0, 255) || null
      });
      return items;
    });
    this.on('cancelSharedTransaction', req => sn.cancelSharedTransaction(req.data.ID, {
      reason: String(req.data.reason || req.data.Reason || '').trim().slice(0, 255) || null
    }));
    this.on('deleteSharedTransaction', req => sn.deleteTransaction(req));
    this.on('readSapMaterialDocumentItems', req => {
      const { fromDate, toDate, plant, material, movementType } = req.data;
      const validDate = value => {
        const date = String(value || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
        const parsed = new Date(`${date}T00:00:00.000Z`);
        return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
      };
      if (!validDate(fromDate) || !validDate(toDate) || fromDate > toDate) {
        return req.reject(400, 'Choose a valid From and To posting date for the S/4 search.');
      }
      return getS4Api().listMaterialDocumentItems({ fromDate, toDate, plant, material, movementType, includeScanType: true });
    });
    this.on(['readSapMaterialDocumentItemsByReferences', 'readSapCaseDocumentScanTypes'], req => {
      let references;
      try {
        references = JSON.parse(String(req.data.documentReferences || ''));
      } catch {
        return req.reject(400, 'Provide SAP material-document references as a JSON array.');
      }
      if (!Array.isArray(references) || !references.length || references.length > 500) {
        return req.reject(400, 'Provide between 1 and 500 SAP material-document references.');
      }
      const normalized = [...new Map(references.map(reference => {
        const document = String(reference?.MaterialDocument || reference?.document || '').trim();
        const year = String(reference?.MaterialDocumentYear || reference?.year || '').trim();
        if (!/^\d{1,10}$/.test(document) || !/^\d{4}$/.test(year)) return null;
        return [`${year}|${document}`, { MaterialDocument: document, MaterialDocumentYear: year }];
      }).filter(Boolean)).values()];
      if (!normalized.length) return req.reject(400, 'Each SAP reference must include a material document and four-digit year.');
      return getS4Api().listMaterialDocumentItems({
        documentReferences: normalized,
        includeScanType: true,
        plant: '',
        material: '',
        movementType: ''
      });
    });
    this.on('readSapSharedNursingItems', async req => {
      const postingDate = String(req.data.postingDate || '');
      const validDate = /^\d{4}-\d{2}-\d{2}$/.test(postingDate)
        && !Number.isNaN(Date.parse(`${postingDate}T00:00:00.000Z`))
        && new Date(`${postingDate}T00:00:00.000Z`).toISOString().slice(0, 10) === postingDate;
      if (!validDate) return req.reject(400, 'Choose a valid Shared Nursing posting date.');

      const { MovementTypeConfig } = cds.entities('aaml.mc');
      const movement = await SELECT.one.from(MovementTypeConfig).where({ Scenario: 'NursingShared' });
      if (!movement?.GoodsMovementType) return req.reject(500, 'Shared Nursing movement type is not configured.');

      const rows = await getS4Api().listMaterialDocumentItems({
        fromDate: postingDate,
        toDate: postingDate,
        plant: '',
        material: '',
        movementType: movement.GoodsMovementType
      });
      const sharedRows = rows.filter(row => String(row.MaterialDocumentHeaderText || '').startsWith('AAML SN ')
        && row.GoodsMovementIsCancelled !== true
        && String(row.GoodsMovementIsCancelled).toLowerCase() !== 'true');
      const materials = [...new Set(sharedRows.map(row => String(row.Material || '').trim()).filter(Boolean))];
      const normalizeMaterial = value => String(value || '').trim().replace(/^0+(?=\d)/, '');
      let productDetails = [];
      try {
        productDetails = await productCatalogApi.getProductDetailsByIds(materials);
      } catch (error) {
        console.warn('[shared-nursing-history] Could not read product details from S/4:', error.message || error);
      }
      const productsByMaterial = new Map(productDetails.map(product => [normalizeMaterial(product.Material), product]));
      const unresolvedMaterials = materials.filter(material => !productsByMaterial.has(normalizeMaterial(material)));
      const fallbackProducts = await Promise.all(unresolvedMaterials.map(async material => {
        try {
          const products = await productCatalogApi.searchProducts(material, { top: 100 });
          const normalized = normalizeMaterial(material);
          return products.find(product => normalizeMaterial(product.Product) === normalized
            || normalizeMaterial(product.ProductOldID) === normalized) || null;
        } catch (error) {
          console.warn(`[shared-nursing-history] Could not search S/4 product ${material}:`, error.message || error);
          return null;
        }
      }));
      fallbackProducts.forEach((product, index) => {
        if (!product) return;
        const detail = {
          Material: product.Product || product.ProductOldID,
          ProductType: product.ProductType || '',
          MaterialDescription: product.Description || '',
          BaseUnit: product.BaseUnit || ''
        };
        productsByMaterial.set(normalizeMaterial(unresolvedMaterials[index]), detail);
        productsByMaterial.set(normalizeMaterial(detail.Material), detail);
      });
      // Available on a history row is the S/4 balance saved immediately after
      // its own posting. Looking up current stock here would assign the same
      // current balance to every historical document for that material.
      const { SharedConsumptions, SharedConsumptionItems } = cds.entities('aaml.mc');
      const heads = await SELECT.from(SharedConsumptions)
        .columns('ID', 'SAPMaterialDocument', 'SAPMaterialDocumentYear', 'Status')
        .where({ PostingDate: postingDate });
      const headsById = new Map(heads.map(head => [String(head.ID), head]));
      const headIds = [...headsById.keys()];
      const storedItems = headIds.length
        ? await SELECT.from(SharedConsumptionItems).where({ Parent_ID: { in: headIds } })
        : [];
      const normalizeItem = value => String(value ?? '').trim().replace(/^0+/, '') || '0';
      const snapshots = new Map();
      const messages = new Map();
      for (const stored of storedItems) {
        const head = headsById.get(String(stored.Parent_ID));
        if (!head) continue;
        const document = stored.SAPMaterialDocument || (head.Status === 'Posted' ? head.SAPMaterialDocument : '');
        const year = stored.SAPMaterialDocumentYear || (head.Status === 'Posted' ? head.SAPMaterialDocumentYear : '');
        if (!document || !year || (stored.Status && stored.Status !== 'Posted')) continue;
        const key = `${document}|${year}|${normalizeItem(stored.SAPMaterialDocumentItem)}|${normalizeMaterial(stored.Material)}`;
        snapshots.set(key, stored.AvailableAfter ?? null);
        if (String(stored.Message || '').trim()) messages.set(key, String(stored.Message).trim());
      }
      return Promise.all(sharedRows.map(async row => {
        const material = String(row.Material || '').trim();
        const snapshotKey = `${row.MaterialDocument}|${row.MaterialDocumentYear}|${normalizeItem(row.MaterialDocumentItem)}|${normalizeMaterial(material)}`;
        const product = productsByMaterial.get(normalizeMaterial(material));
        return {
          ...row,
          ProductType: row.ProductType || product?.ProductType || '',
          MaterialDescription: row.MaterialDescription || product?.MaterialDescription || '',
          EntryUnit: row.EntryUnit || product?.BaseUnit || '',
          Available: snapshots.get(snapshotKey) ?? null,
          Message: messages.get(snapshotKey) || null
        };
      }));
    });
    this.on('readSapHospitalModalityOptions', () => getS4Api().listHospitalModalityOptions());
    this.on('openSession', req => cs.openSession(req));
    this.on('deleteSession', req => cs.deleteSession(req));
    this.on('cancelSession', req => cs.cancelSession(req));
    this.on('importCaseConsumption', async req => {
      const { dateFrom, dateTo, rows } = req.data;
      const isoDate = value => {
        const date = String(value || '');
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
        const parsed = new Date(`${date}T00:00:00.000Z`);
        return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
      };
      if (!isoDate(dateFrom) || !isoDate(dateTo) || dateFrom > dateTo) {
        return req.reject(400, 'A valid From and To date are required for the import period.');
      }
      if (!Array.isArray(rows) || rows.length === 0) {
        return req.reject(400, 'The workbook does not contain any case rows.');
      }
      if (rows.length > 5000) {
        return req.reject(413, 'Import is limited to 5,000 case rows per workbook.');
      }
      const normalizedRows = [];
      for (let index = 0; index < rows.length; index++) {
        const caseId = String(rows[index].CaseId || '').trim();
        if (!caseId || caseId.length > 40) {
          return req.reject(400, `Case row ${index + 1} must have a Case ID with no more than 40 characters.`);
        }
        const serviceDate = String(rows[index].ServiceDate || '').slice(0, 10);
        if (!isoDate(serviceDate)) {
          return req.reject(400, `Case row ${index + 1} is missing a valid Service Date.`);
        }
        if (serviceDate < dateFrom || serviceDate > dateTo) {
          return req.reject(400, `Case row ${index + 1} has a Service Date outside the selected transaction period.`);
        }
        const equipment = String(rows[index].Equipment ?? '').trim();
        const [equipmentIssue] = validateEquipment(equipment);
        if (equipmentIssue) {
          return req.reject(400, `Case ${caseId} (import row ${index + 1}): ${equipmentIssue.message}`);
        }
        const scanType = String(rows[index].ScanType ?? '').trim();
        if (scanType.length > 40) {
          return req.reject(400, `Case ${caseId} (import row ${index + 1}): Scan Type must not exceed 40 characters.`);
        }
        normalizedRows.push({ ...rows[index], CaseId: caseId, Equipment: equipment || null,
          ScanType: scanType || null, ServiceDate: serviceDate });
      }

      // Identify the same case row independently of the selected transaction period.
      // Keep RIS ProcedureCode and RIS Material Code separate, as required by ProductOldID lookup.
      const textKey = value => String(value == null ? '' : value).trim().toUpperCase();
      const dateKey = value => value instanceof Date
        ? value.toISOString().slice(0, 10)
        : String(value || '').slice(0, 10);
      const rowIdentity = row => JSON.stringify([
        textKey(row.CaseId), dateKey(row.ServiceDate), textKey(row.Hospital || row.Hospital_Code),
        textKey(row.Modality || row.Modality_Code), textKey(row.ProcedureCode), textKey(row.RISMaterialCode || row.Material)
      ]);
      const caseIds = [...new Set(normalizedRows.flatMap(row => [row.CaseId, row.CaseId.toUpperCase(), row.CaseId.toLowerCase()]))];
      const existingIdentities = new Set();
      const { SELECT } = cds.ql;
      const { ConsumptionRequests } = cds.entities('aaml.mc');
      // Chunk the IN filter so large workbooks work with databases that limit bind parameters.
      for (let offset = 0; offset < caseIds.length; offset += 500) {
        const existingRows = await SELECT.from(ConsumptionRequests)
          .columns('CaseId', 'ServiceDate', 'Hospital_Code', 'Modality_Code', 'ProcedureCode', 'RISMaterialCode')
          .where({ CaseId: { in: caseIds.slice(offset, offset + 500) } });
        for (const row of existingRows) existingIdentities.add(rowIdentity(row));
      }

      const seenIdentities = new Set();
      const freshRows = [];
      let duplicateCount = 0;
      for (const row of normalizedRows) {
        const identity = rowIdentity(row);
        if (existingIdentities.has(identity) || seenIdentities.has(identity)) {
          duplicateCount++;
          continue;
        }
        seenIdentities.add(identity);
        freshRows.push({ row, identity });
      }

      // Avoid creating an empty transaction when every imported case already exists.
      if (!freshRows.length) {
        return {
          ID: null,
          SessionNo: null,
          DateFrom: dateFrom,
          DateTo: dateTo,
          ImportedCount: 0,
          DuplicateCount: duplicateCount,
          ReadyCount: 0,
          BlockedCount: 0
        };
      }

      const session = await cs.getOrCreateSession(dateFrom, dateTo, req);
      const sourceRows = freshRows.map(({ row, identity }) => {
        return {
          CaseId: row.CaseId,
          Equipment: row.Equipment,
          ScanType: row.ScanType,
          // Stable across sessions so the database unique constraint also protects retries.
          SourceRecordId: `XLSX-${crypto.createHash('sha256').update(identity).digest('hex')}`,
          ProcedureCode: row.ProcedureCode,
          RISMaterialCode: row.RISMaterialCode || row.Material,
          ServiceDate: row.ServiceDate,
          Hospital: row.Hospital,
          Modality: row.Modality,
          Quantity: row.Quantity,
          EntryUnit: row.EntryUnit,
          ActualMci: row.ActualMci,
          Action: 'Create',
          Version: 1
        };
      });
      const results = await cc.receiveFromRis(sourceRows, req);
      const duplicateResults = results.filter(row => row.Message === 'Stale/duplicate RIS version ignored').length;
      const newRows = results.filter(row => row.Message !== 'Stale/duplicate RIS version ignored');
      const ready = newRows.filter(row => row.Status === 'Ready').length;
      return {
        ID: session.ID,
        SessionNo: session.SessionNo,
        DateFrom: session.DateFrom,
        DateTo: session.DateTo,
        ImportedCount: newRows.length,
        DuplicateCount: duplicateCount + duplicateResults,
        ReadyCount: ready,
        BlockedCount: newRows.length - ready
      };
    });
    this.before('DELETE', 'ConsumptionTechnical', async req => {
      const { ConsumptionRequests, PostingLogs, CasePostingHistory } = cds.entities('aaml.mc');
      const key = req.params?.find(param => param?.ID)?.ID || req.data?.ID;
      const requestIds = key
        ? [key]
        : (await SELECT.from(ConsumptionRequests).columns('ID')).map(row => row.ID);
      if (!requestIds.length) return;
      for (let offset = 0; offset < requestIds.length; offset += 500) {
        const ids = requestIds.slice(offset, offset + 500);
        const [history, successfulLogs] = await Promise.all([
          SELECT.one.from(CasePostingHistory).columns('ID').where({ Request_ID: { in: ids } }),
          SELECT.one.from(PostingLogs).columns('ID').where({
            Request_ID: { in: ids }, Outcome: { in: ['Success', 'TechnicalError'] }
          })
        ]);
        if (history || successfulLogs) {
          return req.reject(409, 'Cannot delete case rows with SAP posting history. Keep the original and reversal documents for audit.');
        }
      }
    });
    this.after('READ', 'CaseSessions', result => cs.fillCounts(result));
    this.after('READ', 'CaseConsumption', async (result, req) => {
      try { await cc.attachWasteDocuments(result); }
      catch (error) {
        console.error('Could not load case waste document links:', error);
        req.warn(503, 'Case rows loaded, but waste document details are unavailable.');
      }
      try {
        return await cc.attachPostingHistory(result);
      } catch (error) {
        // Case rows remain usable while a deployment is catching up with the
        // new audit-history table. Keep the failure visible in server logs.
        console.error('Could not load case posting history:', error);
        req.warn(503, 'Case rows loaded, but posting audit history is unavailable. Check the database deployment.');
        return result;
      }
    });
    return super.init();
  }
};
