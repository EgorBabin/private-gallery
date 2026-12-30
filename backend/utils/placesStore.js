import pool from '../db.js';
import { ensureSchema } from './schema.js';
import { normalizeMapCoords, normalizeMapLabel } from './cardsStore.js';

export const MAX_SAVED_PLACES = 200;
export const DEFAULT_PLACE_RADIUS_M = 500;
export const MIN_PLACE_RADIUS_M = 50;
export const MAX_PLACE_RADIUS_M = 500000;
export const SAVED_PLACES_LOCK_KEY = 732910463;

const INT4_MIN = -2147483648;
const INT4_MAX = 2147483647;
const MAX_PLACE_ICON_LEN = 16;

export const ALLOWED_PLACE_ICONS = new Set([
    'pin',
    'home',
    'cabin',
    'heart',
    'star',
    'beach',
    'mountain',
    'city',
    'tree',
    'park',
    'water',
    'sun',
    'camera',
    'travel',
    'plane',
    'car',
    'train',
    'ship',
    'tent',
    'work',
    'school',
    'cafe',
    'food',
    'flag',
    'compass',
    'building',
    'bookmark',
    'globe',
]);

function createPlacesError(message, status = 400) {
    const err = new Error(message);
    err.status = status;
    err.httpStatus = status;
    return err;
}

function normalizePlaceId(rawId) {
    if (typeof rawId === 'number') {
        return Number.isInteger(rawId) && rawId > 0 && rawId <= INT4_MAX
            ? rawId
            : null;
    }
    if (typeof rawId === 'string') {
        const trimmed = rawId.trim();
        if (!/^\d+$/.test(trimmed)) {
            return null;
        }
        const parsed = Number(trimmed);
        return Number.isInteger(parsed) && parsed > 0 && parsed <= INT4_MAX
            ? parsed
            : null;
    }
    return null;
}

function normalizePlaceName(rawName) {
    if (typeof rawName !== 'string') {
        throw createPlacesError('Название места обязательно', 400);
    }
    let normalized;
    try {
        normalized = normalizeMapLabel(rawName);
    } catch (err) {
        throw createPlacesError(
            err?.message || 'Некорректное название места',
            400,
        );
    }
    if (!normalized) {
        throw createPlacesError('Название места обязательно', 400);
    }
    return normalized;
}

function normalizePlaceCoords(rawLat, rawLon) {
    let coords;
    try {
        coords = normalizeMapCoords(rawLat, rawLon);
    } catch (err) {
        throw createPlacesError(
            err?.message || 'Некорректные координаты места',
            400,
        );
    }
    if (coords.mapLat === null || coords.mapLon === null) {
        throw createPlacesError('Необходимо указать координаты места', 400);
    }
    if (Math.abs(coords.mapLat) < 1e-6 && Math.abs(coords.mapLon) < 1e-6) {
        throw createPlacesError('Координаты (0, 0) недопустимы', 400);
    }
    return {
        latitude: coords.mapLat,
        longitude: coords.mapLon,
    };
}

function normalizePlaceRadiusM(
    rawRadiusM,
    { fallback = DEFAULT_PLACE_RADIUS_M, allowNull = true } = {},
) {
    if (rawRadiusM === undefined) {
        return fallback;
    }
    if (rawRadiusM === null) {
        if (allowNull) {
            return fallback;
        }
        throw createPlacesError(
            `Радиус должен быть целым числом от ${MIN_PLACE_RADIUS_M} до ${MAX_PLACE_RADIUS_M}`,
            400,
        );
    }
    if (
        typeof rawRadiusM !== 'number' ||
        !Number.isFinite(rawRadiusM) ||
        !Number.isInteger(rawRadiusM) ||
        rawRadiusM < MIN_PLACE_RADIUS_M ||
        rawRadiusM > MAX_PLACE_RADIUS_M
    ) {
        throw createPlacesError(
            `Радиус должен быть целым числом от ${MIN_PLACE_RADIUS_M} до ${MAX_PLACE_RADIUS_M}`,
            400,
        );
    }
    return rawRadiusM;
}

function normalizePlaceIcon(rawIcon) {
    if (rawIcon === undefined) {
        return undefined;
    }
    if (rawIcon === null) {
        return null;
    }
    if (typeof rawIcon !== 'string') {
        throw createPlacesError('Иконка места должна быть строкой', 400);
    }
    const clean = rawIcon.trim().toLowerCase();
    if (!clean) {
        return null;
    }
    if (clean.length > MAX_PLACE_ICON_LEN || !ALLOWED_PLACE_ICONS.has(clean)) {
        throw createPlacesError('Некорректная иконка места', 400);
    }
    return clean;
}

function normalizePlaceSortOrder(rawSortOrder, { fallback = 0 } = {}) {
    if (rawSortOrder === undefined || rawSortOrder === null) {
        return fallback;
    }
    if (
        typeof rawSortOrder !== 'number' ||
        !Number.isInteger(rawSortOrder) ||
        rawSortOrder < INT4_MIN ||
        rawSortOrder > INT4_MAX
    ) {
        throw createPlacesError(
            'Порядок сортировки должен быть целым числом',
            400,
        );
    }
    return rawSortOrder;
}

function normalizeCreatedBy(rawCreatedBy) {
    if (
        rawCreatedBy === undefined ||
        rawCreatedBy === null ||
        rawCreatedBy === ''
    ) {
        return null;
    }
    return normalizePlaceId(rawCreatedBy);
}

function mapPlaceRow(row) {
    if (!row) {
        return null;
    }
    return {
        id: Number(row.id),
        name: row.name,
        latitude: Number(row.latitude),
        longitude: Number(row.longitude),
        radiusM: Number(row.radius_m),
        icon: row.icon || null,
        sortOrder: Number(row.sort_order) || 0,
        createdBy:
            row.created_by !== undefined && row.created_by !== null
                ? Number(row.created_by)
                : null,
        createdAt: row.created_at
            ? new Date(row.created_at).toISOString()
            : null,
        updatedAt: row.updated_at
            ? new Date(row.updated_at).toISOString()
            : null,
    };
}

const PLACE_SELECT_COLUMNS =
    'id, name, latitude, longitude, radius_m, icon, sort_order, created_by, created_at, updated_at';

export async function listSavedPlaces(deps = {}) {
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureSchema || ensureSchema;
    await ensureFn();
    const { rows } = await queryFn(
        `SELECT ${PLACE_SELECT_COLUMNS}
         FROM public.saved_places
         ORDER BY sort_order DESC, name ASC, id ASC`,
    );
    return (rows || []).map(mapPlaceRow);
}

export async function getSavedPlaceById(id, deps = {}) {
    const placeId = normalizePlaceId(id);
    if (!placeId) {
        return null;
    }
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureSchema || ensureSchema;
    await ensureFn();
    const { rows } = await queryFn(
        `SELECT ${PLACE_SELECT_COLUMNS}
         FROM public.saved_places
         WHERE id = $1
         LIMIT 1`,
        [placeId],
    );
    return mapPlaceRow(rows?.[0]);
}

export async function createSavedPlace(
    {
        name,
        latitude,
        longitude,
        radiusM,
        icon,
        sortOrder = 0,
        createdBy = null,
    } = {},
    deps = {},
) {
    const cleanName = normalizePlaceName(name);
    const coords = normalizePlaceCoords(latitude, longitude);
    const cleanRadiusM = normalizePlaceRadiusM(radiusM, {
        fallback: DEFAULT_PLACE_RADIUS_M,
        allowNull: true,
    });
    const normalizedIcon = normalizePlaceIcon(icon);
    const cleanIcon = normalizedIcon === undefined ? null : normalizedIcon;
    const cleanSortOrder = normalizePlaceSortOrder(sortOrder, { fallback: 0 });
    const cleanCreatedBy = normalizeCreatedBy(createdBy);

    const ensureFn = deps.ensureSchema || ensureSchema;
    await ensureFn();

    const runInClient = async (client) => {
        await client.query('SELECT pg_advisory_xact_lock($1)', [
            SAVED_PLACES_LOCK_KEY,
        ]);
        const countRes = await client.query(
            'SELECT COUNT(*)::int AS cnt FROM public.saved_places',
        );
        const existingCount = Number(countRes?.rows?.[0]?.cnt) || 0;
        if (existingCount >= MAX_SAVED_PLACES) {
            throw createPlacesError(
                `Достигнут лимит сохранённых мест (${MAX_SAVED_PLACES})`,
                409,
            );
        }

        const { rows } = await client.query(
            `INSERT INTO public.saved_places (
                 name, latitude, longitude, radius_m, icon, sort_order, created_by
             )
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING ${PLACE_SELECT_COLUMNS}`,
            [
                cleanName,
                coords.latitude,
                coords.longitude,
                cleanRadiusM,
                cleanIcon,
                cleanSortOrder,
                cleanCreatedBy,
            ],
        );
        return mapPlaceRow(rows?.[0]);
    };

    if (deps.client) {
        return runInClient(deps.client);
    }

    const dbPool = deps.pool || pool;
    const client = await dbPool.connect();
    let releaseWithDestroy = false;
    try {
        await client.query('BEGIN');
        const created = await runInClient(client);
        await client.query('COMMIT');
        return created;
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch {
            releaseWithDestroy = true;
        }
        throw err;
    } finally {
        client.release(releaseWithDestroy);
    }
}

export async function updateSavedPlace(
    id,
    { name, latitude, longitude, radiusM, icon, sortOrder } = {},
    deps = {},
) {
    const placeId = normalizePlaceId(id);
    if (!placeId) {
        return null;
    }

    const sets = [];
    const params = [];
    const pushSet = (column, value) => {
        params.push(value);
        sets.push(`${column} = $${params.length}`);
    };

    if (name !== undefined) {
        pushSet('name', normalizePlaceName(name));
    }
    if (latitude !== undefined || longitude !== undefined) {
        const coords = normalizePlaceCoords(latitude, longitude);
        pushSet('latitude', coords.latitude);
        pushSet('longitude', coords.longitude);
    }
    if (radiusM !== undefined) {
        pushSet(
            'radius_m',
            normalizePlaceRadiusM(radiusM, {
                fallback: DEFAULT_PLACE_RADIUS_M,
                allowNull: false,
            }),
        );
    }
    if (icon !== undefined) {
        pushSet('icon', normalizePlaceIcon(icon));
    }
    if (sortOrder !== undefined) {
        pushSet('sort_order', normalizePlaceSortOrder(sortOrder));
    }

    if (sets.length === 0) {
        throw createPlacesError('Не указаны поля для обновления места', 400);
    }

    sets.push('updated_at = CURRENT_TIMESTAMP');
    params.push(placeId);

    const queryFn = deps.query || ((sql, args) => pool.query(sql, args));
    const ensureFn = deps.ensureSchema || ensureSchema;
    await ensureFn();

    const { rows } = await queryFn(
        `UPDATE public.saved_places
         SET ${sets.join(', ')}
         WHERE id = $${params.length}
         RETURNING ${PLACE_SELECT_COLUMNS}`,
        params,
    );
    return rows?.[0] ? mapPlaceRow(rows[0]) : null;
}

export async function deleteSavedPlace(id, deps = {}) {
    const placeId = normalizePlaceId(id);
    if (!placeId) {
        return false;
    }
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureFn = deps.ensureSchema || ensureSchema;
    await ensureFn();
    const { rowCount } = await queryFn(
        'DELETE FROM public.saved_places WHERE id = $1',
        [placeId],
    );
    return (Number(rowCount) || 0) > 0;
}
