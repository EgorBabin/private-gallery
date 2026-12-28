import pool from '../db.js';
import { ensureSchema } from './schema.js';
import { parseCardPath } from './cardsStore.js';

export const DEFAULT_UNREAD_WINDOW_DAYS = 14;
export const MAX_RECENT_UPDATES = 3;

export async function markAlbumViewed(userId, folderPath, deps = {}) {
    const ownerId = String(userId ?? '').trim();
    const parsed = parseCardPath(folderPath);
    if (!ownerId || !parsed) {
        return false;
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    await queryFn(
        `INSERT INTO public.user_album_views (user_id, folder_path, last_viewed_at)
         VALUES ($1, $2, NOW())
         ON CONFLICT (user_id, folder_path) DO UPDATE SET
             last_viewed_at = NOW()`,
        [ownerId, parsed.path],
    );
    return true;
}

/**
 * Считает число новых (не удалённых) медиа в каждом альбоме для пользователя:
 * created_at > COALESCE(uav.last_viewed_at, GREATEST(user_created_at, NOW() - INTERVAL '14 days'))
 * — существующие старые альбомы никогда не показывают ложные «+500 новых»,
 * а новые загрузки обнуляются сразу после реального открытия альбома.
 */
export async function getUnreadCountsForUser(userId, folderPaths, deps = {}) {
    const ownerId = String(userId ?? '').trim();
    const cleanPaths = [
        ...new Set(
            (folderPaths || [])
                .map((p) => parseCardPath(p)?.path)
                .filter(Boolean),
        ),
    ];
    const counts = new Map();
    if (!ownerId || cleanPaths.length === 0) {
        return counts;
    }

    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const ensureDbSchema = deps.ensureSchema || ensureSchema;
    await ensureDbSchema();

    const { rows } = await queryFn(
        `WITH user_baseline AS (
             SELECT COALESCE(created_at, NOW() - INTERVAL '14 days') AS user_created_at
             FROM public.users
             WHERE id = CASE
                 WHEN $1 ~ '^\\d{1,9}$' THEN $1::integer
                 ELSE -1
             END
             LIMIT 1
         )
         SELECT m.folder_path, count(*)::int AS new_count
         FROM public.media_metadata m
         LEFT JOIN public.user_album_views uav
           ON uav.user_id = $1 AND uav.folder_path = m.folder_path
         LEFT JOIN user_baseline ub ON TRUE
         WHERE m.folder_path = ANY($2::text[])
           AND m.preview_key NOT LIKE '%/delete\\_%' ESCAPE '\\'
           AND m.created_at > COALESCE(
               uav.last_viewed_at,
               GREATEST(
                   COALESCE(ub.user_created_at, NOW() - INTERVAL '14 days'),
                   NOW() - INTERVAL '14 days'
               )
           )
         GROUP BY m.folder_path`,
        [ownerId, cleanPaths],
    );

    for (const row of rows || []) {
        const cnt = Number(row?.new_count) || 0;
        if (row?.folder_path && cnt > 0) {
            counts.set(row.folder_path, cnt);
        }
    }
    return counts;
}

export function buildRecentUpdates(cards, limit = MAX_RECENT_UPDATES) {
    if (!Array.isArray(cards) || cards.length === 0) {
        return [];
    }
    return cards
        .filter((card) => (Number(card?.newCount) || 0) > 0)
        .sort((a, b) => {
            const ta = Date.parse(a?.lastUploadAt || '') || 0;
            const tb = Date.parse(b?.lastUploadAt || '') || 0;
            if (tb !== ta) {
                return tb - ta;
            }
            const na = Number(a?.newCount) || 0;
            const nb = Number(b?.newCount) || 0;
            if (nb !== na) {
                return nb - na;
            }
            return (Number(b?.sortOrder) || 0) - (Number(a?.sortOrder) || 0);
        })
        .slice(0, Math.max(0, limit))
        .map((card) => ({
            path: card.path,
            title: card.title,
            year: card.year,
            newCount: Number(card.newCount) || 0,
            lastUploadAt: card.lastUploadAt || null,
        }));
}
