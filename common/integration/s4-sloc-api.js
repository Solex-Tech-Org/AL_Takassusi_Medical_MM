'use strict';
/** Reader for the S/4 StorageLocation sync service used to map hospitals/modalities to SLocs. */
const cds = require('@sap/cds');

const SERVICE = 'AAML_SlocMappingApi';
class NotConfiguredError extends Error { }
const validFieldName = value => /^[A-Za-z_][A-Za-z0-9_]*$/.test(String(value || '').trim());
const escapeOData = value => String(value ?? '').replace(/'/g, "''");
const rowsOf = data => {
    if (typeof data === 'string') {
        try { data = JSON.parse(data); } catch { return []; }
    }
    // Support both this OData V4 service's value array and legacy OData V2 wrappers.
    if (Array.isArray(data)) return data;
    const rows = data?.value ?? data?.results ?? data?.d?.results ?? data?.d ?? [];
    return Array.isArray(rows) ? rows : (rows ? [rows] : []);
};

function mappingConfig(plant = '1100') {
    const path = String(cds.env.aaml?.s4?.slocMappingPath || '').trim();
    if (!path || !path.startsWith('/') || path === '/') throw new NotConfiguredError('Configure the S/4 Storage Location sync API path (aaml.s4.slocMappingPath) with a leading /');
    const fields = cds.env.aaml?.s4?.slocMappingFields || {};
    const field = (key, fallback) => String(fields[key] || fallback);
    const plantField = field('plant', 'Plant');
    const storageLocationField = field('storageLocation', 'StorageLocation');
    const hospitalField = field('hospital', 'HospitalCode');
    const modalitiesField = field('modalities', 'ModalityCodes');
    const invalid = [plantField, storageLocationField, hospitalField, modalitiesField].filter(name => !validFieldName(name));
    if (invalid.length) throw new NotConfiguredError(`Invalid SLoc mapping field name(s): ${invalid.join(', ')}`);
    return { path, plant: String(plant), plantField, storageLocationField, hospitalField, modalitiesField };
}

async function listByPlant(plant = '1100') {
    const { path, plant: plantCode, plantField, storageLocationField, hospitalField, modalitiesField } = mappingConfig(plant);
    const api = await cds.connect.to(SERVICE);
    const filter = `${plantField} eq '${escapeOData(plantCode)}'`;
    const select = [plantField, storageLocationField, hospitalField, modalitiesField].join(',');
    const data = await api.send('GET', `${path}${path.includes('?') ? '&' : '?'}$filter=${encodeURIComponent(filter)}&$select=${encodeURIComponent(select)}&$format=json`, undefined,
        { accept: 'application/json' });
    return rowsOf(data).filter(row => String(row[plantField] || '').trim() === plantCode)
        .flatMap(row => {
            const hospital = String(row[hospitalField] || '').trim();
            const rawModalities = row[modalitiesField];
            const modalities = (Array.isArray(rawModalities) ? rawModalities : String(rawModalities || '').split(','))
                .map(token => String(token).trim()).filter(Boolean);
            const storageLocation = String(row[storageLocationField] || '').trim();
            if (!hospital || !storageLocation) return [];
            return modalities.map(modality => ({ Hospital: hospital, Modality: modality, Plant: plantCode, StorageLocation: storageLocation }));
        });
}

async function findByHospitalAndModality(hospital, modality, plant = '1100') {
    const rows = await listByPlant(plant);
    return rows.filter(row => row.Hospital === String(hospital).trim() && row.Modality === String(modality).trim())
        .map(({ Plant, StorageLocation }) => ({ Plant, StorageLocation }));
}

module.exports = { listByPlant, findByHospitalAndModality, NotConfiguredError };
