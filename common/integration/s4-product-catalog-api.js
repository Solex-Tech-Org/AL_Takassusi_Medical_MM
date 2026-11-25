'use strict';
/** Read-only S/4HANA Product OData V4 catalog used by Shared Nursing. */
const cds = require('@sap/cds');

const SERVICE = 'AAML_ProductCatalogApi';
const log = cds.log('remote');
const config = () => {
    const credentials = cds.env.requires?.[SERVICE]?.credentials || {};
    const settings = cds.env.aaml?.productCatalogApi || {};
    return {
        destination: credentials.destination || settings.destination || 'AAML_Public_Cloud',
        productPath: String(settings.productPath || '').trim(),
        language: String(settings.language || cds.env.aaml?.productApi?.language || 'EN').trim().toUpperCase()
    };
};
const rowsOf = data => {
    if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch { return []; }
    }
    if (Array.isArray(data)) return data;
    const rows = data?.value ?? data?.results ?? data?.d?.results ?? data?.d ?? [];
    return Array.isArray(rows) ? rows : (rows ? [rows] : []);
};
const quote = value => String(value ?? '').replace(/'/g, "''");

let remote;
async function client() {
    if (!remote) remote = await cds.connect.to(SERVICE);
    return remote;
}

async function read(queryPath) {
    const { destination } = config();
    const api = await client();
    log.info('S/4 Product Catalog API request', { destination, path: queryPath });
    try {
        const response = await api.send('GET', queryPath, undefined, { accept: 'application/json' });
        const rows = rowsOf(response);
        log.info('S/4 Product Catalog API response', {
            destination,
            responseShape: Array.isArray(response) ? 'array' : typeof response,
            rowCount: rows.length
        });
        return rows;
    } catch (error) {
        log.error('S/4 Product Catalog API request failed', {
            destination,
            path: queryPath,
            statusCode: error.statusCode || error.status || error.response?.status,
            message: error.reason?.message || error.message || String(error)
        });
        throw error;
    }
}

/** Search SAP material number and legacy product number (not descriptions). */
async function searchProducts(term, { top = 100, productType = '' } = {}) {
    const { productPath, language } = config();
    if (!productPath.startsWith('/') || productPath === '/') throw new Error('S/4 Product Catalog API path is not configured');
    const value = String(term || '').trim();
    if (value.length === 1) return [];
    const filterValue = quote(value);
    const searchFilter = value ? `(contains(Product,'${filterValue}') or contains(ProductOldID,'${filterValue}'))` : '';
    const typeFilter = String(productType || '').trim();
    const filters = [searchFilter, typeFilter ? `ProductType eq '${quote(typeFilter)}'` : ''].filter(Boolean);
    if (!filters.length) return [];
    const filter = filters.join(' and ');
    const select = 'Product,ProductOldID,ProductType,BaseUnit,IsBatchManagementRequired,IsMarkedForDeletion';
    const limit = Math.max(1, Math.min(100, Number(top) || 100));
    const query = `${productPath}?$filter=${encodeURIComponent(filter)}&$select=${select}&$top=${limit}`;
    const productRows = await read(query);

    // Product descriptions are a separate entity in the Product V4 API. Query
    // them from S/4 as well so users can search/display the SAP description;
    // there is no local material-description allowlist in remote-read mode.
    const descriptionPath = productPath.replace(/\/Product\/?$/, '/ProductDescription');
    if (descriptionPath === productPath) throw new Error('S/4 Product Description entity path could not be derived from productPath');
    const descriptionsByText = value
        ? await read(`${descriptionPath}?$filter=${encodeURIComponent(`Language eq '${quote(language)}' and contains(ProductDescription,'${filterValue}')`)}&$select=Product,Language,ProductDescription&$top=${limit}`)
        : [];
    const ids = new Set(productRows.map(row => String(row.Product || '')).filter(Boolean));
    for (const row of descriptionsByText) if (row.Product) ids.add(String(row.Product));

    const sapProducts = ids.size
        ? await getProductsByIds([...ids])
        : [];
    const descriptionFilterByIds = [...ids].map(id => `Product eq '${quote(id)}'`).join(' or ');
    const descriptions = descriptionFilterByIds
        ? await read(`${descriptionPath}?$filter=${encodeURIComponent(`Language eq '${quote(language)}' and (${descriptionFilterByIds})`)}&$select=Product,Language,ProductDescription`)
        : [];
    const descriptionByProduct = new Map(descriptions.map(row => [String(row.Product), row.ProductDescription || '']));
    return sapProducts.map(row => ({
        ...row,
        Description: descriptionByProduct.get(String(row.Product)) || ''
    })).filter(row => !truthy(row.IsMarkedForDeletion)
        && (!typeFilter || String(row.ProductType || '').trim().toUpperCase() === typeFilter.toUpperCase()));
}

const truthy = value => value === true || value === 'true' || value === 'X' || value === 'x' || value === 1 || value === '1';

/** Fetch exact SAP product IDs in one OData V4 read for posting validation. */
async function getProductsByIds(materials) {
    const { productPath } = config();
    if (!productPath.startsWith('/') || productPath === '/') throw new Error('S/4 Product Catalog API path is not configured');
    const ids = [...new Set((materials || []).map(value => String(value || '').trim()).filter(Boolean))];
    if (!ids.length) return [];
    const filter = ids.map(id => `Product eq '${quote(id)}'`).join(' or ');
    const select = 'Product,ProductOldID,ProductType,BaseUnit,IsBatchManagementRequired,IsMarkedForDeletion';
    const query = `${productPath}?$filter=${encodeURIComponent(filter)}&$select=${select}`;
    return read(query);
}

/** Fetch exact SAP products and their descriptions for reports. */
async function getProductDetailsByIds(materials) {
    const { productPath, language } = config();
    if (!productPath.startsWith('/') || productPath === '/') throw new Error('S/4 Product Catalog API path is not configured');
    const ids = [...new Set((materials || []).map(value => String(value || '').trim()).filter(Boolean))];
    if (!ids.length) return [];
    const descriptionPath = productPath.replace(/\/Product\/?$/, '/ProductDescription');
    if (descriptionPath === productPath) throw new Error('S/4 Product Description entity path could not be derived from productPath');
    const output = [];
    for (let offset = 0; offset < ids.length; offset += 25) {
        const chunk = ids.slice(offset, offset + 25);
        const filter = chunk.map(id => `Product eq '${quote(id)}'`).join(' or ');
        const [products, descriptions] = await Promise.all([
            read(`${productPath}?$filter=${encodeURIComponent(filter)}&$select=Product,ProductType,BaseUnit`),
            read(`${descriptionPath}?$filter=${encodeURIComponent(`Language eq '${quote(language)}' and (${filter})`)}&$select=Product,Language,ProductDescription`)
        ]);
        const descriptionByProduct = new Map(descriptions.map(row => [String(row.Product), row.ProductDescription || '']));
        output.push(...products.map(row => ({
            Material: String(row.Product || ''),
            ProductType: String(row.ProductType || ''),
            BaseUnit: String(row.BaseUnit || ''),
            MaterialDescription: descriptionByProduct.get(String(row.Product)) || ''
        })));
    }
    return output;
}

module.exports = { searchProducts, getProductsByIds, getProductDetailsByIds, config };
