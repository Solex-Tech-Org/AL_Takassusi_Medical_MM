'use strict';
const cds = require('@sap/cds');
const { SELECT, INSERT } = cds.ql;
const V = require('../../common/validation/validators');
const payload = require('../../common/integration/payload-builder');
const { getS4Api, NotConfiguredError, getRemotePostingConfigIssues } = require('../../common/integration/s4-material-api');
const { remotePostingEnabled, remoteReadsEnabled } = require('../../common/integration/s4-config');
const { fefoSelect } = require('../../common/calculation/nuclear');
const productCatalogApi = require('../../common/integration/s4-product-catalog-api');
const slocApi = require('../../common/integration/s4-sloc-api');
const E = () => cds.entities('aaml.mc');
const cfg = () => cds.env.aaml || {};
const truthy = value => value === true || value === 1
  || ['true', 'x', '1'].includes(String(value ?? '').trim().toLowerCase());
const useRemoteSharedReads = () => remoteReadsEnabled() || remotePostingEnabled('NursingShared');
console.info('[shared-nursing] startup posting configuration', {
  nodeEnv: process.env.NODE_ENV || null,
  profiles: cds.env.profiles || [],
  sharedNursingPostingMode: cfg().s4?.sharedNursingPostingMode || null,
  postingMode: cfg().s4?.postingMode || null,
  remotePost: remotePostingEnabled('NursingShared')
});
const localMappings = (hospital, modality) => SELECT.from(E().HospitalModalityMap)
  .where({ Hospital_Code: hospital, Modality_Code: modality, Active: true });
const hasRemoteSlocMapping = () => Boolean(String(cfg().s4?.slocMappingPath || '').trim());

/** Remote mode reads Hospital/Modality storage assignments from S/4 when the sync API path is configured. */
async function derive(hospital, modality) {
  const remoteAssignmentRequired = useRemoteSharedReads();
  let location;
  if (remoteAssignmentRequired) {
    try {
      const mappings = hasRemoteSlocMapping()
        ? await slocApi.findByHospitalAndModality(hospital, modality, String(cfg().s4?.plant || '1100'))
        : await localMappings(hospital, modality);
      if (mappings.length !== 1) {
        const source = hasRemoteSlocMapping() ? 'S/4' : 'CAP';
        return { Message: `${source} must return exactly one Plant/Storage Location mapping for ${hospital}/${modality} (found ${mappings.length})` };
      }
      location = hasRemoteSlocMapping()
        ? mappings[0]
        : { Plant: mappings[0].Plant, StorageLocation: mappings[0].StorageLocation };
    } catch (error) {
      return { Message: `${hasRemoteSlocMapping() ? 'S/4' : 'CAP'} Hospital/Modality storage-location lookup failed: ${error.message || String(error)}` };
    }
    if (!String(cfg().s4?.costCenterLookupPath || '').trim())
      return { ...location, Message: 'Configure the S/4 Hospital + Modality cost-center lookup API' };
    try {
      const rows = await getS4Api().getHospitalModalityCostCenters(hospital, modality);
      const centers = [...new Set(rows.map(row => String(row.CostCenter || '').trim()).filter(Boolean))];
      if (centers.length !== 1) {
        return {
          ...location, Message: centers.length
            ? `S/4 returned ${centers.length} cost centers for ${hospital}/${modality}; Shared Nursing needs one confirmed cost center`
            : `S/4 returned no cost center for ${hospital}/${modality}`
        };
      }
      const profitCenters = [...new Set(rows.map(row => String(row.ProfitCenter || '').trim()).filter(Boolean))];
      return { ...location, CostCenter: centers[0], ProfitCenter: profitCenters.length === 1 ? profitCenters[0] : '' };
    } catch (error) {
      return { ...location, Message: `S/4 cost-center lookup failed: ${error.reason?.message || error.message || String(error)}` };
    }
  }
  const maps = hospital && modality ? await localMappings(hospital, modality) : [];
  const locationIssues = V.location(maps);
  if (locationIssues.length) return { Message: V.msg(locationIssues) };
  location = { Plant: maps[0].Plant, StorageLocation: maps[0].StorageLocation };
  const issues = V.costCenter(maps);
  return issues.length ? { ...location, Message: V.msg(issues) }
    : { ...location, CostCenter: maps[0].CostCenter, ProfitCenter: '' };
}

/** Read active assignments from the configured S/4 sync API in remote mode. */
async function listNursingAssignments() {
  if (useRemoteSharedReads() && hasRemoteSlocMapping()) return slocApi.listByPlant(String(cfg().s4?.plant || '1100'));
  const rows = await SELECT.from(E().HospitalModalityMap).where({ Active: true });
  return rows.map(row => ({ Hospital: row.Hospital_Code, Modality: row.Modality_Code, Plant: row.Plant, StorageLocation: row.StorageLocation }));
}

/** Attach Available stock when plant/storage are known. */
async function withAvailable(rows, hospital, modality) {
  const loc = await derive(hospital, modality);
  if (useRemoteSharedReads() && loc.Message) throw new Error(loc.Message);
  const s4 = getS4Api();
  return Promise.all(rows.map(async m => {
    if (!loc.Plant) return { ...m, Available: null };
    const stockArgs = { material: m.Material, plant: loc.Plant, storageLocation: loc.StorageLocation };
    const available = truthy(m.IsBatchManagementRequired)
      ? (await (useRemoteSharedReads() ? s4.getRemoteBatchStock(stockArgs) : s4.listBatchStock(stockArgs)))
        .reduce((sum, batch) => sum + Number(batch.UnrestrictedQty || 0), 0)
      : await (useRemoteSharedReads() ? s4.getRemoteMaterialStock(stockArgs) : s4.getMaterialStock(stockArgs));
    return { ...m, Available: available };
  }));
}

/** Local fallback: ACTIVE Nursing materials from MaterialMaster. */
async function searchLocal({ term, hospital, modality }) {
  const like = `%${String(term).toLowerCase()}%`;
  const rows = await SELECT.from(E().MaterialMaster).where({ MaterialType: 'Nursing', Active: true })
    .and('(lower(Material) like', like, 'or lower(Description) like', like, ')').limit(25);
  return withAvailable(rows.map(m => ({
    Material: m.Material, Description: m.Description, ProductType: m.ProductType || '', BUOM: m.BaseUnit,
    IsBatchManagementRequired: truthy(m.IsBatchManagementRequired)
  })), hospital, modality);
}

/** Search S/4 Product and ProductDescription; remote mode has no local material allowlist. */
async function search({ term, hospital, modality }) {
  const t = String(term || '').trim();
  if (t.length === 1) return [];
  if (useRemoteSharedReads()) {
    if (!hospital || !modality) throw new Error('Select Hospital and Modality first to search S/4 materials for the mapped storage location');
    const hits = await productCatalogApi.searchProducts(t, { top: 100, productType: 'Z008' });
    const s4Rows = hits.map(row => ({
      Material: String(row.Product || ''),
      Description: row.Description || '',
      ProductType: row.ProductType || '',
      BUOM: row.BaseUnit || '',
      IsBatchManagementRequired: truthy(row.IsBatchManagementRequired)
    })).filter(row => row.Material && String(row.ProductType || '').trim().toUpperCase() === 'Z008');
    return withAvailable(s4Rows, hospital, modality);
  }
  return searchLocal({ term: t, hospital, modality });
}

function s4ItemIssues(item, product) {
  if (!product) return [{ code: 'SAP_PRODUCT_MISSING', message: 'Material is not found in the S/4 Product catalog' }];
  const issues = [];
  if (String(product.ProductType || '').trim().toUpperCase() !== 'Z008')
    issues.push({ code: 'SAP_PRODUCT_TYPE_NOT_ALLOWED', message: 'Shared Nursing only allows S/4 materials with ProductType Z008' });
  if (truthy(product.IsMarkedForDeletion)) issues.push({ code: 'SAP_PRODUCT_DELETED', message: 'Material is marked for deletion in S/4' });
  if (!(Number(item.Quantity) > 0)) issues.push({ code: 'QTY_INVALID', message: 'Quantity must be > 0' });
  const baseUnit = String(product.BaseUnit || '').trim().toUpperCase();
  const entryUnit = String(item.BUOM || '').trim().toUpperCase();
  if (!baseUnit) issues.push({ code: 'BUOM_MISSING', message: 'S/4 Product is missing its base unit' });
  else if (!entryUnit) issues.push({ code: 'BUOM_MISSING', message: `Enter the S/4 material base unit ${baseUnit}` });
  else if (entryUnit !== baseUnit) issues.push({ code: 'BUOM_MISMATCH', message: `Quantity must be entered in S/4 base unit ${baseUnit}` });
  return issues;
}

function parseBatchAllocations(value) {
  if (!value) return [];
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

function formatBatchDetails(allocations, unit = '') {
  return (allocations || []).map(allocation => {
    const quantity = Number(allocation.Quantity);
    const amount = Number.isFinite(quantity) ? String(Number(quantity.toFixed(3))) : String(allocation.Quantity || '');
    const sled = allocation.ShelfLifeExpirationDate ? ` (SLED ${allocation.ShelfLifeExpirationDate})` : '';
    const sapItem = allocation.SAPMaterialDocumentItem ? ` · SAP item ${allocation.SAPMaterialDocumentItem}` : '';
    return `${allocation.Batch}: ${amount}${unit ? ` ${unit}` : ''}${sled}${sapItem}`;
  }).join('; ');
}

function matchedBySource(postingItems, documentItems) {
  const result = new Map();
  for (let index = 0; index < postingItems.length; index += 1) {
    const sourceID = String(postingItems[index].SourceItemID || '');
    if (!result.has(sourceID)) result.set(sourceID, []);
    result.get(sourceID).push(documentItems[index]);
  }
  return result;
}

function postingItemsFromSavedAllocations(sourceItems, storedItems) {
  const byLine = new Map(storedItems.map(item => [Number(item.Line), item]));
  return sourceItems.flatMap((item, index) => {
    const sourceID = String(item.ID || `line-${index + 1}`);
    const stored = byLine.get(index + 1);
    const allocations = parseBatchAllocations(stored?.BatchAllocationsJson);
    return allocations.length
      ? allocations.map(allocation => ({ ...item, SourceItemID: sourceID, Batch: allocation.Batch, Quantity: allocation.Quantity }))
      : [{ ...item, SourceItemID: sourceID }];
  });
}

async function validate(input, { checkStock = true } = {}) {
  const loc = await derive(input.Hospital, input.Modality);
  const s4 = getS4Api();
  const items = []; let ok = !loc.Message;
  const mv = await SELECT.one.from(E().MovementTypeConfig).where({ Scenario: 'NursingShared' });
  const mvIssues = V.movementType(mv, cfg().prohibitedMovementTypes);
  if (remotePostingEnabled('NursingShared') && /^DEMO/i.test(String(mv?.GoodsMovementType || '')))
    mvIssues.push({ code: 'MOVEMENT_TYPE_PLACEHOLDER', message: 'Configure the SAP-approved goods-movement type before remote posting' });
  if (!input.PostingDate) ok = false;
  // total requested per material: the same material on two lines must not exceed the stock together
  const totals = {};
  for (const it of input.Items || []) if (Number(it.Quantity) > 0) totals[it.Material] = (totals[it.Material] || 0) + Number(it.Quantity);
  let sapProducts = new Map();
  let productLookupError;
  if (useRemoteSharedReads() && (input.Items || []).length) {
    try {
      const rows = await productCatalogApi.getProductsByIds((input.Items || []).map(item => item.Material));
      sapProducts = new Map(rows.map(row => [String(row.Product), row]));
    } catch (error) {
      productLookupError = error;
    }
  }
  const postingItems = [];
  const allocationsByItem = new Map();
  const batchRowsByMaterial = new Map();
  const stockRowsByMaterial = new Map();
  const reservedByMaterial = new Map();
  const availableByMaterial = new Map();
  for (let itemIndex = 0; itemIndex < (input.Items || []).length; itemIndex += 1) {
    const it = input.Items[itemIndex];
    const sourceID = String(it.ID || `line-${itemIndex + 1}`);
    const sapProduct = useRemoteSharedReads() ? sapProducts.get(String(it.Material)) : null;
    const master = useRemoteSharedReads() ? null : await SELECT.one.from(E().MaterialMaster).where({ Material: it.Material });
    const issues = useRemoteSharedReads() ? [] : V.sharedItem(it, master);
    if (useRemoteSharedReads()) {
      if (productLookupError) {
        issues.push({ code: 'PRODUCT_LOOKUP_FAILED', message: `S/4 Product V4 lookup failed: ${productLookupError.reason?.message || productLookupError.message || String(productLookupError)}` });
      } else {
        issues.push(...s4ItemIssues(it, sapProduct));
      }
    }
    // The exact-ID S/4 catalog read can omit this flag even when the search
    // result marked the product as batch managed. Keep the saved flag as a
    // conservative fallback so such a line cannot be posted without FEFO.
    let batchManaged = truthy(it.IsBatchManagementRequired)
      || truthy(sapProduct?.IsBatchManagementRequired)
      || truthy(master?.IsBatchManagementRequired);
    // Some S/4 Product Catalog responses do not expose the batch indicator
    // consistently. If actual unrestricted stock rows contain batch IDs,
    // treat the material as batch-managed and let FEFO choose its batch. This
    // prevents sending an empty Batch to SAP and receiving M7/018 (Enter Batch).
    if (checkStock && useRemoteSharedReads() && !batchManaged && loc.Plant && !issues.length) {
      try {
        const materialKey = String(it.Material);
        const stockArgs = {
          material: it.Material, plant: loc.Plant, storageLocation: loc.StorageLocation,
          serviceDate: String(input.PostingDate || '').slice(0, 10)
        };
        // Probe the same eligible S/4 batches that FEFO will use. This also
        // covers cases where the product catalog flag was returned as false.
        if (!batchRowsByMaterial.has(materialKey)) {
          const batches = await s4.getRemoteBatchStock(stockArgs);
          batchRowsByMaterial.set(materialKey, batches || []);
        }
        batchManaged = (batchRowsByMaterial.get(materialKey) || []).length > 0;
        // Even if no batch is eligible today, raw stock rows can still prove
        // that the material is batch-managed. In that case the normal-stock
        // path must not send a batchless posting to SAP.
        if (!batchManaged) {
          let stockRows = stockRowsByMaterial.get(materialKey);
          if (!stockRows) {
            stockRows = await s4.getRemoteMaterialStockRows({
              material: it.Material, plant: loc.Plant, storageLocation: loc.StorageLocation
            });
            stockRowsByMaterial.set(materialKey, stockRows || []);
          }
          batchManaged = (stockRows || []).some(row => String(row.Batch || '').trim());
        }
      } catch (error) {
        issues.push({
          code: 'STOCK_LOOKUP_FAILED',
          message: `S/4 stock detail lookup failed; batch requirement could not be confirmed: ${error.reason?.message || error.message || String(error)}`
        });
      }
    }
    if (useRemoteSharedReads()) {
      console.info('[shared-nursing] batch classification', JSON.stringify({
        material: it.Material,
        inputFlag: it.IsBatchManagementRequired ?? null,
        productCatalogFlag: sapProduct?.IsBatchManagementRequired ?? null,
        batchManaged,
        eligibleBatchCount: batchRowsByMaterial.get(String(it.Material))?.length ?? null
      }));
    }
    // stock guard: Available = 0 or Quantity > Available -> blocked (only when material/qty are otherwise valid and plant/sloc were derived)
    if (checkStock && !issues.length && loc.Plant) {
      try {
        if (batchManaged) {
          let batches = batchRowsByMaterial.get(String(it.Material));
          if (!batches) {
            const args = { material: it.Material, plant: loc.Plant, storageLocation: loc.StorageLocation, serviceDate: String(input.PostingDate || '').slice(0, 10) };
            batches = await (useRemoteSharedReads() ? s4.getRemoteBatchStock(args) : s4.listBatchStock(args));
            batchRowsByMaterial.set(String(it.Material), batches || []);
          }
          let reserved = reservedByMaterial.get(String(it.Material));
          if (!reserved) {
            reserved = new Map();
            reservedByMaterial.set(String(it.Material), reserved);
          }
          const selected = fefoSelect(batches || [], Number(it.Quantity), {
            reservedByBatch: reserved,
            serviceDate: String(input.PostingDate || '').slice(0, 10)
          });
          if (selected.shortfall > 0) {
            issues.push({ code: 'BATCH_STOCK_SHORT', message: `Insufficient eligible FEFO batch stock for ${it.Material} (short ${selected.shortfall} ${String(it.BUOM || '').trim()})` });
          } else {
            const allocations = selected.allocations.map(allocation => ({
              Batch: allocation.batch,
              Quantity: allocation.vials,
              ShelfLifeExpirationDate: allocation.shelfLifeExpirationDate || ''
            }));
            allocationsByItem.set(sourceID, allocations);
            for (const allocation of selected.allocations) {
              reserved.set(allocation.batch, (Number(reserved.get(allocation.batch)) || 0) + Number(allocation.vials));
              postingItems.push({
                ...it, IsBatchManagementRequired: true, SourceItemID: sourceID,
                Batch: allocation.batch, Quantity: allocation.vials
              });
            }
          }
        } else {
          let available = availableByMaterial.get(String(it.Material));
          if (available === undefined) {
            const args = { material: it.Material, plant: loc.Plant, storageLocation: loc.StorageLocation };
            available = await (useRemoteSharedReads() ? s4.getRemoteMaterialStock(args) : s4.getMaterialStock(args));
            availableByMaterial.set(String(it.Material), available);
          }
          issues.push(...V.sharedStock(available, totals[it.Material]));
        }
      } catch (error) {
        issues.push({ code: 'STOCK_LOOKUP_FAILED', message: `S/4 stock lookup failed: ${error.reason?.message || error.message || String(error)}` });
      }
    }
    if (!checkStock || !batchManaged) postingItems.push({
      ...it, IsBatchManagementRequired: batchManaged, SourceItemID: sourceID
    });
    if (issues.length) ok = false;
    items.push({
      ID: it.ID,
      Material: it.Material,
      Status: issues.length ? 'Error' : 'Ready',
      Message: V.msg(issues),
      BatchDetails: formatBatchDetails(allocationsByItem.get(sourceID), it.BUOM)
    });
  }
  if (!(input.Items || []).length) ok = false;
  const itemErrors = items.filter(i => i.Status === 'Error').map(i => `${i.Material}: ${i.Message}`).join('; ');
  const message = loc.Message || V.msg(mvIssues) || (!input.PostingDate ? 'Posting Date is required' : !(input.Items || []).length ? 'Add at least one material' : itemErrors || null);
  return {
    ok: ok && !mvIssues.length, loc, mv, postingItems, allocationsByItem,
    result: { Status: ok && !mvIssues.length ? 'Ready' : 'Blocked', Message: message, Items: items }
  };
}
const validateShared = async input => (await validate(input)).result;

const effectiveItemStatus = (item, head) => String(item.Status || (head.Status === 'Posted' ? 'Posted' : 'Draft'));
const isLockedItem = (item, head) => ['Posted', 'Posting', 'Blocked'].includes(effectiveItemStatus(item, head));
const formatTransactionNo = sequence => `TX-${String(sequence).padStart(4, '0')}`;
const transactionNumbers = heads => {
  const ordered = [...heads].sort((left, right) => {
    const leftDate = new Date(left.createdAt || left.PostingDate || 0).getTime() || 0;
    const rightDate = new Date(right.createdAt || right.PostingDate || 0).getTime() || 0;
    return leftDate - rightDate || String(left.ID || '').localeCompare(String(right.ID || ''));
  });
  const numbers = new Map();
  const occupied = new Set();
  ordered.forEach(head => {
    const match = /^TX-(\d+)$/i.exec(String(head.TransactionNo || '').trim());
    if (match) {
      const sequence = Number(match[1]);
      numbers.set(String(head.ID), formatTransactionNo(sequence));
      occupied.add(sequence);
    }
  });
  let next = 1;
  ordered.forEach(head => {
    const id = String(head.ID || '');
    if (numbers.has(id)) return;
    while (occupied.has(next)) next += 1;
    numbers.set(id, formatTransactionNo(next));
    occupied.add(next);
    next += 1;
  });
  return numbers;
};
const nextTransactionNo = heads => {
  const lastSequence = [...transactionNumbers(heads).values()].reduce((max, value) => {
    const match = /^TX-(\d+)$/i.exec(value);
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  return formatTransactionNo(lastSequence + 1);
};

function summarizeTransaction(head, items) {
  const postedItems = items.filter(item => effectiveItemStatus(item, head) === 'Posted').length;
  const hasBlocked = items.some(item => ['Blocked', 'Posting'].includes(effectiveItemStatus(item, head)));
  const hasError = items.some(item => effectiveItemStatus(item, head) === 'Error' && Number(item.Quantity) > 0);
  const allReady = items.length > 0 && items.every(item => effectiveItemStatus(item, head) === 'Ready' && Number(item.Quantity) > 0);
  let status = 'Draft';
  if (head.Status === 'Blocked' || hasBlocked) status = 'Blocked';
  else if (items.length && postedItems === items.length) status = 'Posted';
  else if (postedItems) status = 'PartiallyPosted';
  else if (hasError) status = 'Error';
  else if (allReady) status = 'Ready';
  else if (head.Status === 'Posting') status = 'Posting';
  const documents = [...new Set(items.flatMap(item => {
    const number = item.SAPMaterialDocument || (head.Status === 'Posted' ? head.SAPMaterialDocument : '');
    const year = item.SAPMaterialDocumentYear || (head.Status === 'Posted' ? head.SAPMaterialDocumentYear : '');
    return number && year ? [`${number}/${year}`] : [];
  }))];
  if (!documents.length && head.SAPMaterialDocument && head.SAPMaterialDocumentYear)
    documents.push(`${head.SAPMaterialDocument}/${head.SAPMaterialDocumentYear}`);
  return { status, postedItems, documents };
}

function transactionItemResult(item, head) {
  const status = effectiveItemStatus(item, head);
  return {
    ID: item.ID,
    Line: item.Line,
    Material: item.Material,
    ProductType: item.ProductType || '',
    IsBatchManagementRequired: truthy(item.IsBatchManagementRequired),
    Description: item.MaterialDescription || '',
    Quantity: item.Quantity,
    BUOM: item.BUOM || '',
    Status: status,
    Message: item.Message || (status === 'Posted' ? 'Posted successfully in SAP' : ''),
    AvailableAfter: item.AvailableAfter ?? null,
    SAPMaterialDocument: item.SAPMaterialDocument || (head.Status === 'Posted' ? head.SAPMaterialDocument : '') || '',
    SAPMaterialDocumentYear: item.SAPMaterialDocumentYear || (head.Status === 'Posted' ? head.SAPMaterialDocumentYear : '') || '',
    SAPMaterialDocumentItem: item.SAPMaterialDocumentItem || '',
    BatchDetails: formatBatchDetails(parseBatchAllocations(item.BatchAllocationsJson), item.BUOM)
  };
}

async function transactionDetail(ID) {
  const head = await SELECT.one.from(E().SharedConsumptions).where({ ID });
  if (!head) throw new Error(`Shared Nursing transaction ${ID} was not found`);
  const allHeads = await SELECT.from(E().SharedConsumptions).columns('ID', 'TransactionNo', 'createdAt', 'PostingDate');
  const transactionNo = transactionNumbers(allHeads).get(String(head.ID)) || nextTransactionNo(allHeads);
  const items = await SELECT.from(E().SharedConsumptionItems).where({ Parent_ID: ID }).orderBy('Line asc');
  const summary = summarizeTransaction(head, items);
  return {
    ID: head.ID,
    TransactionNo: transactionNo,
    PostingDate: head.PostingDate,
    Hospital: head.Hospital_Code || '',
    Modality: head.Modality_Code || '',
    Plant: head.Plant || '',
    StorageLocation: head.StorageLocation || '',
    CostCenter: head.CostCenter || '',
    ProfitCenter: head.ProfitCenter || '',
    Status: summary.status,
    Message: head.ErrorMessage || '',
    Items: items.map(item => transactionItemResult(item, head))
  };
}

async function listTransactions() {
  const heads = await SELECT.from(E().SharedConsumptions).orderBy('createdAt desc');
  if (!heads.length) return [];
  const transactionNoById = transactionNumbers(heads);
  const headIds = heads.map(head => head.ID);
  const [allItems, postingLogs] = await Promise.all([
    SELECT.from(E().SharedConsumptionItems).where({ Parent_ID: { in: headIds } }).orderBy('Line asc'),
    SELECT.from(E().PostingLogs).columns('Shared_ID').where({ Shared_ID: { in: headIds } })
  ]);
  const transactionsWithPostingHistory = new Set(postingLogs.map(row => String(row.Shared_ID)));
  const byHead = new Map(headIds.map(ID => [String(ID), []]));
  allItems.forEach(item => byHead.get(String(item.Parent_ID))?.push(item));
  return heads.map(head => {
    const items = byHead.get(String(head.ID)) || [];
    const summary = summarizeTransaction(head, items);
    return {
      ID: head.ID,
      TransactionNo: transactionNoById.get(String(head.ID)) || '',
      PostingDate: head.PostingDate,
      Hospital: head.Hospital_Code || '',
      Modality: head.Modality_Code || '',
      Plant: head.Plant || '',
      StorageLocation: head.StorageLocation || '',
      CostCenter: head.CostCenter || '',
      ProfitCenter: head.ProfitCenter || '',
      Status: summary.status,
      TotalItems: items.length,
      PostedItems: summary.postedItems,
      SAPDocuments: summary.documents.join(', '),
      Message: head.ErrorMessage || '',
      createdAt: head.createdAt,
      CanDelete: head.Status === 'Draft'
        && !transactionsWithPostingHistory.has(String(head.ID))
        && !head.SAPMaterialDocument
        && !head.SAPMaterialDocumentYear
        && items.every(item => (!item.Status || ['Draft', 'Ready', 'Error'].includes(item.Status))
          && !item.SAPMaterialDocument
          && !item.SAPMaterialDocumentYear
          && !item.SAPMaterialDocumentItem)
    };
  });
}

/** Delete only a draft transaction that has never reached the SAP posting flow. */
async function deleteTransaction(req) {
  const ID = String(req.data.ID || '').trim();
  if (!ID) return req.reject(400, 'Transaction ID is required.');

  const { SharedConsumptions, SharedConsumptionItems, PostingLogs } = E();
  const head = await SELECT.one.from(SharedConsumptions).where({ ID });
  if (!head) return req.reject(404, 'Shared Nursing transaction was not found.');

  const [items, postingLog, allHeads] = await Promise.all([
    SELECT.from(SharedConsumptionItems).where({ Parent_ID: ID }).orderBy('Line asc'),
    SELECT.one.from(PostingLogs).columns('ID').where({ Shared_ID: ID }),
    SELECT.from(SharedConsumptions).columns('ID', 'TransactionNo', 'createdAt', 'PostingDate')
  ]);
  const hasMaterialDocument = Boolean(head.SAPMaterialDocument || head.SAPMaterialDocumentYear)
    || items.some(item => item.SAPMaterialDocument || item.SAPMaterialDocumentYear || item.SAPMaterialDocumentItem);
  const hasNonEditableItem = items.some(item => item.Status && !['Draft', 'Ready', 'Error'].includes(item.Status));
  if (head.Status !== 'Draft' || hasNonEditableItem || hasMaterialDocument || postingLog) {
    return req.reject(409, 'Only draft transactions with no SAP posting history can be deleted.');
  }

  const transactionNo = transactionNumbers(allHeads).get(String(head.ID)) || head.TransactionNo || '';
  await cds.ql.DELETE.from(SharedConsumptionItems).where({ Parent_ID: ID });
  await cds.ql.DELETE.from(SharedConsumptions).where({ ID });
  return { ID, TransactionNo: transactionNo, DeletedItems: items.length };
}

/** Save a Shared Nursing draft or update its unposted material lines. */
async function saveTransaction(input) {
  const { SharedConsumptions, SharedConsumptionItems } = E();
  const date = String(input.PostingDate || '').slice(0, 10);
  const hospital = String(input.Hospital || '').trim();
  const modality = String(input.Modality || '').trim();
  const parsedDate = /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Date(`${date}T00:00:00.000Z`) : null;
  if (!parsedDate || Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== date)
    throw new Error('Enter a valid posting date before saving the transaction');
  if (!hospital || !modality) throw new Error('Select Hospital and Modality before saving the transaction');

  let head = input.ID ? await SELECT.one.from(SharedConsumptions).where({ ID: input.ID }) : null;
  if (input.ID && !head) throw new Error(`Shared Nursing transaction ${input.ID} was not found`);
  const clientRequestId = String(input.ClientRequestId || cds.utils.uuid());
  const draftKey = payload.idempotencyKey(['SHARED-DRAFT', clientRequestId]);
  if (!head) head = await SELECT.one.from(SharedConsumptions).where({ IdempotencyKey: draftKey });

  const existingItems = head
    ? await SELECT.from(SharedConsumptionItems).where({ Parent_ID: head.ID }).orderBy('Line asc')
    : [];
  const lockedItems = existingItems.filter(item => isLockedItem(item, head));
  if (['Blocked', 'Posting'].includes(head?.Status) || lockedItems.some(item => ['Blocked', 'Posting'].includes(effectiveItemStatus(item, head))))
    throw new Error('This transaction has an uncertain SAP posting. Verify the SAP document before editing or retrying it.');
  if (head?.Status === 'Posted' || (existingItems.length && lockedItems.length === existingItems.length))
    throw new Error('A fully posted transaction is read-only. Create a new transaction for additional consumption.');
  if (lockedItems.length && (hospital !== head.Hospital_Code || modality !== head.Modality_Code))
    throw new Error('Hospital and Modality cannot be changed after any transaction item has been posted.');

  const assignment = await derive(hospital, modality);
  if (assignment.Message) throw new Error(assignment.Message);
  const ID = head?.ID || cds.utils.uuid();
  const transactionHeads = await SELECT.from(SharedConsumptions).columns('ID', 'TransactionNo', 'createdAt', 'PostingDate');
  const txNo = transactionNumbers(transactionHeads).get(String(ID)) || nextTransactionNo(transactionHeads);
  const existingById = new Map(existingItems.map(item => [String(item.ID), item]));
  const desired = Array.isArray(input.Items) ? input.Items : [];
  // The UI assigns UUIDs to unsaved rows. Accept those IDs as new lines, but reject
  // an ID that already belongs to a different saved transaction.
  const incomingIds = [...new Set(desired.map(raw => String(raw.ID || '').trim()).filter(Boolean))];
  const unknownIds = incomingIds.filter(itemId => !existingById.has(itemId));
  if (unknownIds.length) {
    const usedIds = await SELECT.from(SharedConsumptionItems)
      .columns('ID')
      .where({ ID: { in: unknownIds } });
    if (usedIds.length) throw new Error(`Material row ${usedIds[0].ID} does not belong to this transaction`);
  }
  const seenIds = new Set();
  const desiredEditable = [];
  for (const raw of desired) {
    const itemId = String(raw.ID || '').trim();
    if (itemId) {
      if (seenIds.has(itemId)) throw new Error(`Duplicate material row ${itemId} in the transaction`);
      seenIds.add(itemId);
      const previous = existingById.get(itemId);
      if (previous && isLockedItem(previous, head)) continue; // posted lines are immutable
    }
    const material = String(raw.Material || '').trim();
    if (!material) throw new Error('Every saved transaction line needs a Material');
    const quantity = raw.Quantity === '' || raw.Quantity === undefined || raw.Quantity === null ? null : Number(raw.Quantity);
    if (quantity !== null && (!Number.isFinite(quantity) || quantity < 0))
      throw new Error(`Enter a valid non-negative Quantity for material ${material}`);
    // Keep row diagnostics (for example, zero available stock) on the editable
    // draft line so reopening a saved transaction can show the same message.
    const requestedStatus = String(raw.Status || 'Draft');
    const status = quantity === null ? 'Draft'
      : quantity <= 0 ? 'Error'
        : ['Ready', 'Error'].includes(requestedStatus) ? requestedStatus : 'Draft';
    const message = String(raw.Message || '').trim().slice(0, 255) || null;
    desiredEditable.push({
      ID: itemId || cds.utils.uuid(),
      Line: previousLine(existingById, itemId, existingItems),
      Material: material,
      ProductType: String(raw.ProductType || '').trim().slice(0, 20) || null,
      IsBatchManagementRequired: truthy(raw.IsBatchManagementRequired),
      MaterialDescription: String(raw.Description || raw.MaterialDescription || '').trim().slice(0, 120) || null,
      Quantity: quantity,
      BUOM: String(raw.BUOM || '').trim().slice(0, 10) || null,
      Status: status,
      Message: message,
      BatchAllocationsJson: null
    });
  }

  if (!head) {
    const { Hospital, Modality, ...location } = assignment;
    const newHead = {
      ID,
      TransactionNo: txNo,
      PostingDate: date,
      Hospital_Code: hospital,
      Modality_Code: modality,
      ...location,
      Status: 'Draft',
      IdempotencyKey: draftKey,
      CorrelationId: ID,
      ExternalDocumentId: `AAML-SHARED-${txNo}`
    };
    await INSERT.into(SharedConsumptions).entries(newHead);
  } else {
    await cds.ql.UPDATE(SharedConsumptions, ID).with({
      TransactionNo: txNo,
      PostingDate: date,
      Hospital_Code: hospital,
      Modality_Code: modality,
      Plant: assignment.Plant,
      StorageLocation: assignment.StorageLocation,
      CostCenter: assignment.CostCenter || null,
      ProfitCenter: assignment.ProfitCenter || null,
      Status: lockedItems.length ? 'PartiallyPosted' : 'Draft',
      ErrorMessage: null
    });
    const editableIds = existingItems.filter(item => !isLockedItem(item, head)).map(item => item.ID);
    if (editableIds.length) await cds.ql.DELETE.from(SharedConsumptionItems).where({ ID: { in: editableIds } });
  }
  if (desiredEditable.length) {
    const currentIds = new Set(existingItems.map(item => String(item.ID)));
    let nextLine = Math.max(0, ...existingItems.map(item => Number(item.Line) || 0)) + 1;
    const rows = desiredEditable.map(item => {
      if (!currentIds.has(String(item.ID))) item.Line = nextLine++;
      return { ...item, Parent_ID: ID };
    });
    await INSERT.into(SharedConsumptionItems).entries(rows);
  }
  return transactionDetail(ID);
}

function previousLine(existingById, itemId, existingItems) {
  return itemId && existingById.has(itemId)
    ? existingById.get(itemId).Line
    : Math.max(0, ...existingItems.map(item => Number(item.Line) || 0)) + 1;
}

/** Post a selected set of saved lines together in one SAP material document. */
async function postTransaction(input) {
  const { SharedConsumptions, SharedConsumptionItems } = E();
  const transactionID = String(input.TransactionID || '').trim();
  let selectedIDs;
  try { selectedIDs = JSON.parse(String(input.ItemIDs || '[]')); }
  catch { throw new Error('The selected transaction item IDs are invalid'); }
  if (!transactionID || !Array.isArray(selectedIDs) || !selectedIDs.length)
    throw new Error('Select at least one saved transaction item to post');
  selectedIDs = [...new Set(selectedIDs.map(value => String(value || '').trim()).filter(Boolean))];
  const head = await SELECT.one.from(SharedConsumptions).where({ ID: transactionID });
  if (!head) throw new Error(`Shared Nursing transaction ${transactionID} was not found`);
  if (['Blocked', 'Posting'].includes(head.Status))
    throw new Error('This transaction has an uncertain SAP posting. Verify the SAP document before trying again.');
  const allItems = await SELECT.from(SharedConsumptionItems).where({ Parent_ID: transactionID }).orderBy('Line asc');
  const byID = new Map(allItems.map(item => [String(item.ID), item]));
  const selected = selectedIDs.map(ID => byID.get(ID));
  if (selected.some(item => !item)) throw new Error('One or more selected material rows do not belong to this transaction');
  if (selected.some(item => isLockedItem(item, head)))
    throw new Error('The selection includes a Posted or uncertain line. Refresh the transaction and select only unposted lines.');
  if (selected.some(item => !(Number(item.Quantity) > 0))) throw new Error('Enter a Quantity greater than zero for every selected material');

  const postInput = {
    PostingDate: head.PostingDate,
    Hospital: head.Hospital_Code,
    Modality: head.Modality_Code,
    Items: selected.map(item => ({
      ID: item.ID,
      Material: item.Material,
      Description: item.MaterialDescription,
      IsBatchManagementRequired: truthy(item.IsBatchManagementRequired),
      Quantity: Number(item.Quantity),
      BUOM: item.BUOM
    }))
  };
  const v = await validate(postInput);
  if (!v.ok) {
    const message = v.result.Message || 'The selected transaction lines are not ready to post';
    await Promise.all(selected.map(item => cds.ql.UPDATE(SharedConsumptionItems, item.ID).with({ Status: 'Error', Message: message.slice(0, 500) })));
    const rows = allItems.map(item => selectedIDs.includes(String(item.ID)) ? { ...item, Status: 'Error' } : item);
    const status = summarizeTransaction(head, rows).status;
    await cds.ql.UPDATE(SharedConsumptions, transactionID).with({ Status: status, ErrorMessage: message.slice(0, 500) });
    return { Status: status, Message: message, Items: selected.map(item => ({ ID: item.ID, Material: item.Material, Status: 'Error', Message: message })) };
  }
  if (String(v.loc.Plant || '') !== String(head.Plant || '')
    || String(v.loc.StorageLocation || '') !== String(head.StorageLocation || ''))
    throw new Error('The S/4 Hospital/Modality storage assignment changed after this transaction was saved. Recheck the transaction before posting.');
  const configIssues = getRemotePostingConfigIssues({ scenario: 'NursingShared' });
  if (configIssues.length) throw new Error(V.msg(configIssues));

  const batchKey = payload.idempotencyKey(['SHARED-TX-POST', transactionID, ...selectedIDs.sort()]);
  const documentPayload = payload.shared({
    ...head,
    ID: transactionID,
    Hospital: head.Hospital_Code,
    Modality: head.Modality_Code,
    Plant: v.loc.Plant,
    StorageLocation: v.loc.StorageLocation,
    CostCenter: v.loc.CostCenter || head.CostCenter
  }, v.postingItems, v.mv, batchKey);
  await Promise.all(selected.map(item => cds.ql.UPDATE(SharedConsumptionItems, item.ID).with({ Status: 'Posting', Message: null })));
  await cds.ql.UPDATE(SharedConsumptions, transactionID).with({ Status: 'Posting', ErrorMessage: null });

  let response;
  let uncertain = false;
  try {
    response = await getS4Api().postMaterialDocument(documentPayload);
  } catch (error) {
    if (error instanceof NotConfiguredError) {
      await Promise.all(selected.map(item => cds.ql.UPDATE(SharedConsumptionItems, item.ID).with({ Status: 'Error', Message: error.message.slice(0, 500) })));
      const rows = await SELECT.from(SharedConsumptionItems).where({ Parent_ID: transactionID });
      const status = summarizeTransaction(head, rows).status;
      await cds.ql.UPDATE(SharedConsumptions, transactionID).with({ Status: status, ErrorMessage: error.message.slice(0, 500) });
      return { Status: status, Message: error.message, Items: selected.map(item => ({ ID: item.ID, Material: item.Material, Status: 'Error', Message: error.message })) };
    }
    uncertain = true;
    response = { success: false, Message: error.sapMessage || error.message || 'SAP posting result is uncertain' };
  }

  let simulated = false;
  if (response.success && !remotePostingEnabled('NursingShared')) {
    simulated = true;
    response = {
      ...response, MaterialDocument: null, MaterialDocumentYear: null, Items: [],
      Message: 'Simulation only: no SAP material document was created.'
    };
  } else if (response.success) {
    try {
      const sapItems = await getS4Api().findDocumentItems(response.MaterialDocument, response.MaterialDocumentYear, 'NursingShared');
      const matched = matchPostedItems(v.postingItems, sapItems, v.loc, v.mv.GoodsMovementType);
      if (!matched) {
        uncertain = true;
        response = {
          ...response, success: false, Items: [],
          Message: `SAP returned document ${response.MaterialDocument}/${response.MaterialDocumentYear}, but its active items do not match the selected transaction lines. Verify SAP before retrying.`
        };
      } else response = { ...response, Items: matched };
    } catch (error) {
      uncertain = true;
      response = {
        ...response, success: false, Items: [],
        Message: `SAP returned document ${response.MaterialDocument}/${response.MaterialDocumentYear}, but item verification failed (${error.reason?.message || error.message || String(error)}). Verify SAP before retrying.`
      };
    }
  }

  const message = String(response.Message || (response.success ? 'Posted successfully in SAP' : 'SAP posting failed')).trim();
  const lineStatus = uncertain ? 'Blocked' : simulated ? 'Simulated' : response.success ? 'Posted' : 'Error';
  const availableByMaterial = new Map();
  if (response.success && remotePostingEnabled('NursingShared')) {
    for (const material of [...new Set(postInput.Items.map(item => item.Material))]) {
      try {
        const available = await getS4Api().getRemoteMaterialStock({ material, plant: v.loc.Plant, storageLocation: v.loc.StorageLocation });
        const numeric = available == null || available === '' ? null : Number(available);
        availableByMaterial.set(material, Number.isFinite(numeric) ? numeric : null);
      } catch (error) {
        console.warn(`[shared-nursing] Could not capture stock after transaction ${transactionID}:`, error.message || error);
        availableByMaterial.set(material, null);
      }
    }
  }
  const matchedForSource = response.success
    ? matchedBySource(v.postingItems, response.Items || [])
    : new Map();
  await Promise.all(selected.map(async item => {
    const sourceID = String(item.ID);
    const sapItems = matchedForSource.get(sourceID) || [];
    const batchAllocations = (v.allocationsByItem.get(sourceID) || []).map((allocation, index) => ({
      ...allocation,
      SAPMaterialDocumentItem: sapItems[index]?.MaterialDocumentItem || ''
    }));
    await cds.ql.UPDATE(SharedConsumptionItems, item.ID).with({
      Status: lineStatus,
      Message: message.slice(0, 500),
      SAPMaterialDocument: response.MaterialDocument || null,
      SAPMaterialDocumentYear: response.MaterialDocumentYear || null,
      SAPMaterialDocumentItem: sapItems[0]?.MaterialDocumentItem || null,
      BatchAllocationsJson: batchAllocations.length ? JSON.stringify(batchAllocations) : null,
      AvailableAfter: availableByMaterial.get(String(item.Material)) ?? null
    });
  }));
  const updatedItems = await SELECT.from(SharedConsumptionItems).where({ Parent_ID: transactionID }).orderBy('Line asc');
  const summary = summarizeTransaction(head, updatedItems);
  await cds.ql.UPDATE(SharedConsumptions, transactionID).with({
    Status: summary.status,
    SAPMaterialDocument: response.MaterialDocument || head.SAPMaterialDocument || null,
    SAPMaterialDocumentYear: response.MaterialDocumentYear || head.SAPMaterialDocumentYear || null,
    ErrorMessage: ['Error', 'Blocked'].includes(lineStatus) ? message.slice(0, 500) : null
  });
  await INSERT.into(E().PostingLogs).entries({
    Shared_ID: transactionID,
    Scenario: 'NursingShared',
    IdempotencyKey: batchKey,
    Outcome: uncertain ? 'TechnicalError' : simulated ? 'Simulation' : response.success ? 'Success' : 'BusinessError',
    Message: message.slice(0, 500),
    SAPMaterialDocument: response.MaterialDocument || null,
    SAPMaterialDocumentYear: response.MaterialDocumentYear || null
  });
  return {
    Status: summary.status,
    Message: message,
    SAPMaterialDocument: response.MaterialDocument || '',
    SAPMaterialDocumentYear: response.MaterialDocumentYear || '',
    Items: selected.map(item => {
      const sourceID = String(item.ID);
      const sapItems = matchedForSource.get(sourceID) || [];
      const allocations = (v.allocationsByItem.get(sourceID) || []).map((allocation, index) => ({
        ...allocation,
        SAPMaterialDocumentItem: sapItems[index]?.MaterialDocumentItem || ''
      }));
      return {
        ID: item.ID,
        Material: item.Material,
        Status: lineStatus,
        Message: message,
        SAPMaterialDocument: response.MaterialDocument || '',
        SAPMaterialDocumentYear: response.MaterialDocumentYear || '',
        SAPMaterialDocumentItem: sapItems[0]?.MaterialDocumentItem || '',
        BatchDetails: formatBatchDetails(allocations, item.BUOM),
        AvailableAfter: availableByMaterial.get(String(item.Material)) ?? null
      };
    })
  };
}

/** Match the active SAP document items to the exact Shared Nursing request lines. */
function matchPostedItems(requestItems, documentItems, location, movementType) {
  if (!Array.isArray(documentItems) || documentItems.length !== requestItems.length) return null;
  const remaining = [...documentItems];
  const matched = [];
  const same = (actual, expected) => String(actual ?? '').trim() === String(expected ?? '').trim();
  for (const requested of requestItems) {
    const index = remaining.findIndex(actual => same(actual.Material, requested.Material)
      && same(actual.Plant, location.Plant)
      && same(actual.StorageLocation, location.StorageLocation)
      && same(actual.GoodsMovementType, movementType)
      && (!requested.Batch || same(actual.Batch, requested.Batch))
      && Number.isFinite(Number(actual.QuantityInBaseUnit))
      && Math.abs(Number(actual.QuantityInBaseUnit) - Number(requested.Quantity)) < 0.0005);
    if (index < 0) return null;
    matched.push(remaining.splice(index, 1)[0]);
  }
  return remaining.length ? null : matched;
}

/** Create entry + post using the S/4 Hospital/Modality assignment. No Case ID, no Nuclear logic. */
async function post(input) {
  const { SharedConsumptions, SharedConsumptionItems } = E();
  const items = input.Items;
  const remotePost = remotePostingEnabled('NursingShared');
  const key = payload.idempotencyKey(['SHARED', input.ClientRequestId || JSON.stringify([input.PostingDate, input.Hospital, input.Modality, items])]);
  const dup = await SELECT.one.from(SharedConsumptions).where({ IdempotencyKey: key });
  if (dup?.Status === 'Blocked') {
    const message = dup.ErrorMessage || 'SAP posting result is uncertain. Check SAP before retrying this Shared Nursing request.';
    return {
      Status: 'Blocked', Message: message, SAPMaterialDocument: dup.SAPMaterialDocument,
      SAPMaterialDocumentYear: dup.SAPMaterialDocumentYear,
      Items: (items || []).map(item => ({ Material: item.Material, Status: 'Blocked', Message: message }))
    };
  }
  // A stored Posted result is returned only after confirming its active SAP lines still
  // match this request. Older app versions treated any HTTP success as proof of posting.
  if (dup?.Status === 'Posted') {
    if (!remotePost) {
      const message = 'A previous result is stored as Posted, but this app is in mock mode and cannot verify it in S/4. Check SAP before retrying.';
      return {
        Status: 'Blocked', Message: message, SAPMaterialDocument: dup.SAPMaterialDocument,
        SAPMaterialDocumentYear: dup.SAPMaterialDocumentYear,
        Items: (items || []).map(item => ({ Material: item.Material, Status: 'Blocked', Message: message }))
      };
    }
    const v0 = await validate(input, { checkStock: false });
    let matchedItems = null;
    let verificationMessage = '';
    const storedItems = await SELECT.from(SharedConsumptionItems).where({ Parent_ID: dup.ID }).orderBy('Line asc');
    const expectedPostingItems = postingItemsFromSavedAllocations(items || [], storedItems);
    try {
      if (v0.ok && dup.SAPMaterialDocument && dup.SAPMaterialDocumentYear) {
        const documentItems = await getS4Api().findDocumentItems(dup.SAPMaterialDocument, dup.SAPMaterialDocumentYear, 'NursingShared');
        matchedItems = matchPostedItems(expectedPostingItems, documentItems, v0.loc, v0.mv.GoodsMovementType);
      }
      if (!matchedItems) verificationMessage = `Stored SAP document ${dup.SAPMaterialDocument || '(missing)'}/${dup.SAPMaterialDocumentYear || '(missing)'} does not verify against the Shared Nursing request. The request is blocked; verify SAP before retrying.`;
    } catch (error) {
      verificationMessage = `Could not verify stored SAP document ${dup.SAPMaterialDocument || '(missing)'}/${dup.SAPMaterialDocumentYear || '(missing)'} (${error.reason?.message || error.message || String(error)}). The request is blocked; verify SAP before retrying.`;
    }
    if (matchedItems) {
      const matchedByLine = matchedBySource(expectedPostingItems, matchedItems);
      const normalizeItem = value => String(value ?? '').trim().replace(/^0+/, '') || '0';
      const storedByDocumentItem = new Map(storedItems.map(item => [
        `${normalizeItem(item.SAPMaterialDocumentItem)}|${String(item.Material || '').trim()}`,
        item
      ]));
      const message = storedItems.find(item => String(item.Message || '').trim())?.Message || null;
      return {
        Status: 'Posted', Message: message, SAPMaterialDocument: dup.SAPMaterialDocument,
        SAPMaterialDocumentYear: dup.SAPMaterialDocumentYear,
        Items: v0.result.Items.map((item, index) => {
          const source = items[index];
          const sourceID = String(source?.ID || `line-${index + 1}`);
          const sourceDocumentItems = matchedByLine.get(sourceID) || [];
          const documentItem = sourceDocumentItems[0]?.MaterialDocumentItem;
          const stored = storedByDocumentItem.get(`${normalizeItem(documentItem)}|${String(item.Material || '').trim()}`)
            || storedItems[index];
          const allocations = parseBatchAllocations(storedItems[index]?.BatchAllocationsJson);
          return {
            ...item, Status: 'Posted', SAPMaterialDocumentItem: documentItem,
            Message: stored?.Message || null,
            AvailableAfter: stored?.AvailableAfter ?? null,
            BatchDetails: formatBatchDetails(allocations, source?.BUOM)
          };
        })
      };
    }
    await cds.ql.UPDATE(SharedConsumptions, dup.ID).with({ Status: 'Blocked', ErrorMessage: verificationMessage.slice(0, 500) });
    await INSERT.into(E().PostingLogs).entries({
      Shared_ID: dup.ID, Scenario: 'NursingShared', IdempotencyKey: key,
      Outcome: 'TechnicalError', Message: verificationMessage.slice(0, 500), SAPMaterialDocument: dup.SAPMaterialDocument,
      SAPMaterialDocumentYear: dup.SAPMaterialDocumentYear
    });
    return {
      Status: 'Blocked', Message: verificationMessage, SAPMaterialDocument: dup.SAPMaterialDocument,
      SAPMaterialDocumentYear: dup.SAPMaterialDocumentYear,
      Items: (items || []).map(item => ({ Material: item.Material, Status: 'Blocked', Message: verificationMessage }))
    };
  }
  const v = await validate(input);                                     // includes the stock check
  if (!v.ok) return v.result;
  const configIssues = getRemotePostingConfigIssues({ scenario: 'NursingShared' });
  if (configIssues.length) {
    const message = V.msg(configIssues);
    return {
      ...v.result, Status: 'Blocked', Message: message,
      Items: v.result.Items.map(item => ({ ...item, Status: 'Blocked', Message: message }))
    };
  }

  const ID = dup?.ID || cds.utils.uuid();
  const head = {
    ID, PostingDate: input.PostingDate, Hospital: input.Hospital, Modality: input.Modality, ...v.loc, IdempotencyKey: key,
    CorrelationId: ID, ExternalDocumentId: `AAML-SHARED-${input.Hospital}-${input.Modality}-${ID.slice(0, 8)}`
  };
  // Keep the S/4 payload's plain codes separate from CAP's managed association
  // foreign keys. Passing Hospital/Modality strings into INSERT makes CAP try
  // to propagate the target key from a string (for example, 'S001') and crash.
  const { Hospital, Modality, ...persistedHead } = head;
  persistedHead.Hospital_Code = Hospital;
  persistedHead.Modality_Code = Modality;
  const body = payload.shared(head, v.postingItems, v.mv, key);
  let res; let uncertain = false;
  try { res = await getS4Api().postMaterialDocument(body); }
  catch (e) {
    if (e instanceof NotConfiguredError) return {
      ...v.result, Status: 'Blocked', Message: e.message,
      Items: v.result.Items.map(item => ({ ...item, Status: 'Blocked', Message: e.message }))
    };
    // The Standard material-document API has no client idempotency lookup in
    // this flow. A timeout/5xx is ambiguous: persist Blocked so a retry cannot
    // create a duplicate material document in S/4.
    uncertain = true;
    res = { success: false, Message: e.sapMessage || e.message };
  }
  let simulated = false;
  if (res.success && !remotePost) {
    // Never present a mock document number as an SAP document number.
    simulated = true;
    res = {
      ...res, MaterialDocument: null, MaterialDocumentYear: null, Items: [],
      Message: 'Simulation only: no SAP material document was created. Start the app with a remote Shared Nursing profile to post to S/4.'
    };
  } else if (res.success) {
    try {
      const documentItems = await getS4Api().findDocumentItems(res.MaterialDocument, res.MaterialDocumentYear, 'NursingShared');
      const matchedItems = matchPostedItems(v.postingItems, documentItems, v.loc, v.mv.GoodsMovementType);
      if (!matchedItems) {
        uncertain = true;
        res = {
          ...res, success: false, Items: [],
          Message: `SAP returned document ${res.MaterialDocument}/${res.MaterialDocumentYear}, but its active items do not match the Shared Nursing request. The result is blocked; verify SAP before retrying.`
        };
      } else {
        res.Items = matchedItems;
      }
    } catch (error) {
      uncertain = true;
      res = {
        ...res, success: false, Items: [],
        Message: `SAP returned document ${res.MaterialDocument}/${res.MaterialDocumentYear}, but item verification failed (${error.reason?.message || error.message || String(error)}). The result is blocked; verify SAP before retrying.`
      };
    }
  }
  // Capture stock after this exact SAP document was posted. Historical rows must
  // retain their own snapshots instead of all displaying the latest live balance.
  const availableAfterByMaterial = new Map();
  if (res.success && remotePost) {
    const materials = [...new Set(items.map(item => String(item.Material || '').trim()).filter(Boolean))];
    await Promise.all(materials.map(async material => {
      try {
        const availableAfter = await getS4Api().getRemoteMaterialStock({
          material, plant: v.loc.Plant, storageLocation: v.loc.StorageLocation
        });
        const numericAvailable = availableAfter == null || availableAfter === '' ? null : Number(availableAfter);
        availableAfterByMaterial.set(material, Number.isFinite(numericAvailable) ? numericAvailable : null);
      } catch (error) {
        console.warn(`[shared-nursing] Could not capture post-posting stock for ${material}:`, error.message || error);
        availableAfterByMaterial.set(material, null);
      }
    }));
  }
  const status = uncertain ? 'Blocked' : simulated ? 'Simulated' : res.success ? 'Posted' : 'Error';
  const outcome = uncertain ? 'TechnicalError' : simulated ? 'Simulation' : res.success ? 'Success' : 'BusinessError';
  // Keep SAP's actual response message when available. The Standard API may
  // omit a success message, so use a clear fallback instead of an empty table cell.
  const responseMessage = String(res.Message || (res.success ? 'Posted successfully in SAP' : 'SAP posting failed')).trim();
  const matchedForSource = res.success ? matchedBySource(v.postingItems, res.Items || []) : new Map();
  const rows = items.map((it, index) => {
    const sourceID = String(it.ID || `line-${index + 1}`);
    const sapItems = matchedForSource.get(sourceID) || [];
    const allocations = (v.allocationsByItem.get(sourceID) || []).map((allocation, allocationIndex) => ({
      ...allocation,
      SAPMaterialDocumentItem: sapItems[allocationIndex]?.MaterialDocumentItem || ''
    }));
    return {
      Line: index + 1, Material: it.Material, Quantity: it.Quantity, BUOM: it.BUOM,
      IsBatchManagementRequired: truthy(it.IsBatchManagementRequired),
      MaterialDescription: it.Description || null,
      SAPMaterialDocumentItem: sapItems[0]?.MaterialDocumentItem || null,
      BatchAllocationsJson: allocations.length ? JSON.stringify(allocations) : null,
      AvailableAfter: availableAfterByMaterial.get(String(it.Material || '').trim()) ?? null,
      Message: responseMessage.slice(0, 255)
    };
  });
  if (!dup) await INSERT.into(SharedConsumptions).entries({
    ...persistedHead, Status: status, ErrorMessage: res.success ? null : responseMessage.slice(0, 500),
    SAPMaterialDocument: res.MaterialDocument, SAPMaterialDocumentYear: res.MaterialDocumentYear, Items: rows
  });
  else {
    await cds.ql.UPDATE(SharedConsumptions, ID).with({
      Status: status, ErrorMessage: res.success ? null : responseMessage.slice(0, 500),
      SAPMaterialDocument: res.MaterialDocument, SAPMaterialDocumentYear: res.MaterialDocumentYear
    });
    // A retried request can turn a previously failed document into a posted one.
    // Replace its item rows too, so the new SAP item references and stock snapshots persist.
    await cds.ql.DELETE.from(SharedConsumptionItems).where({ Parent_ID: ID });
    if (rows.length) await INSERT.into(SharedConsumptionItems).entries(rows.map(row => ({ ...row, Parent_ID: ID })));
  }
  await INSERT.into(E().PostingLogs).entries({
    Shared_ID: ID, Scenario: 'NursingShared', IdempotencyKey: key, Outcome: outcome,
    Message: responseMessage.slice(0, 500), SAPMaterialDocument: res.MaterialDocument, SAPMaterialDocumentYear: res.MaterialDocumentYear
  });
  return {
    Status: status, Message: responseMessage, SAPMaterialDocument: res.MaterialDocument, SAPMaterialDocumentYear: res.MaterialDocumentYear,
    Items: v.result.Items.map((r, index) => {
      const it = items[index];
      const sourceID = String(it?.ID || `line-${index + 1}`);
      const sapItems = matchedForSource.get(sourceID) || [];
      const allocations = (v.allocationsByItem.get(sourceID) || []).map((allocation, allocationIndex) => ({
        ...allocation,
        SAPMaterialDocumentItem: sapItems[allocationIndex]?.MaterialDocumentItem || ''
      }));
      return {
        ...r, Status: status, Message: responseMessage,
        SAPMaterialDocumentItem: sapItems[0]?.MaterialDocumentItem,
        BatchDetails: formatBatchDetails(allocations, it?.BUOM),
        AvailableAfter: availableAfterByMaterial.get(String(it?.Material || '').trim()) ?? null
      };
    })
  };
}
module.exports = {
  derive, listNursingAssignments, search, validate: validateShared, post,
  listTransactions, transactionDetail, saveTransaction, postTransaction, deleteTransaction
};
