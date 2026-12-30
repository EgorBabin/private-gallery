import express from 'express';
import pool from '../db.js';
import { formatSafeError, logAction } from '../utils/logger.js';
import { sendError, sendSuccess } from '../utils/apiResponse.js';
import {
    clearUserAuthRevocation,
    markUserAuthRevoked,
} from '../utils/checkSession.js';
import { abortMultipartUpload, deleteFromS3 } from '../utils/s3Client.js';
import { revokeAllUploadTokensForUser } from '../utils/uploadTokenStore.js';
import {
    deletePushPreferencesForUser,
    deletePushSubscriptionsForUser,
    getPushDeviceSummaryByUser,
} from '../utils/pushService.js';
import { normalizeEmailForMatch } from '../utils/userLookup.js';

const router = express.Router();

const USERS_MUTATION_LOCK_ID = 732910470;

router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
});

// Любой адрес: вход через Google работает и для доменов Google Workspace,
// а у Яндекса есть @ya.ru, @yandex.com и почта для домена
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_MAX_LENGTH = 254;
const TELEGRAM_ID_RE = /^\d{4,20}$/;
const USERNAME_RE = /^[a-zA-Zа-яА-ЯёЁ_-]{3,64}$/;
const ALLOWED_ROLES = new Set(['user', 'editor', 'admin']);
const ROLE_RANK = { user: 1, editor: 2, admin: 3 };

class ValidationError extends Error {}
class ConflictError extends Error {}

function normalizeUser(row) {
    if (!row) {
        return row;
    }
    const { telegramid, session_version: sessionVersion, ...rest } = row;
    void sessionVersion;
    return { ...rest, telegramID: telegramid ?? null };
}

function parseUserId(value) {
    if (typeof value === 'string' && !/^\d+$/.test(value.trim())) {
        throw new ValidationError('Некорректный id пользователя');
    }
    const id = Number(value);
    if (!Number.isInteger(id) || id <= 0) {
        throw new ValidationError('Некорректный id пользователя');
    }
    return id;
}

function normalizeUsername(value, { required = false } = {}) {
    if (value === undefined) {
        if (required) {
            throw new ValidationError('Имя пользователя обязательно');
        }
        return undefined;
    }

    const username = String(value || '').trim();
    if (!username) {
        if (required) {
            throw new ValidationError('Имя пользователя обязательно');
        }
        return undefined;
    }

    if (!USERNAME_RE.test(username)) {
        throw new ValidationError(
            'Имя пользователя: 3-64 символа, только буквы, "_" и "-" без цифр',
        );
    }

    return username;
}

function normalizeEmailArray(value, { required = false } = {}) {
    if (value === undefined) {
        if (required) {
            throw new ValidationError('Email обязателен');
        }
        return undefined;
    }

    if (!Array.isArray(value)) {
        throw new ValidationError('Email должен быть массивом');
    }

    const emails = value
        .map((item) =>
            String(item || '')
                .trim()
                .toLowerCase(),
        )
        .filter(Boolean);

    if (required && emails.length === 0) {
        throw new ValidationError('Нужен хотя бы один email');
    }

    if (emails.length > 10) {
        throw new ValidationError('Слишком много email адресов');
    }

    const unique = [...new Set(emails)];
    for (const email of unique) {
        if (email.length > EMAIL_MAX_LENGTH || !EMAIL_RE.test(email)) {
            throw new ValidationError(`Некорректный email: ${email}`);
        }
    }

    return unique;
}

function normalizeTelegramId(value, { required = false } = {}) {
    if (value === undefined) {
        if (required) {
            throw new ValidationError('Telegram ID обязателен');
        }
        return undefined;
    }

    if (value === null) {
        if (required) {
            throw new ValidationError('Telegram ID обязателен');
        }
        return null;
    }

    const telegramID = String(value).trim();
    if (!telegramID) {
        if (required) {
            throw new ValidationError('Telegram ID обязателен');
        }
        return null;
    }

    if (!TELEGRAM_ID_RE.test(telegramID)) {
        throw new ValidationError('Некорректный формат ID telegram');
    }

    return telegramID;
}

function normalizeRole(value, { required = false } = {}) {
    if (value === undefined) {
        if (required) {
            throw new ValidationError('Роль обязательна');
        }
        return undefined;
    }

    const role = String(value || '')
        .trim()
        .toLowerCase();
    if (!role) {
        if (required) {
            throw new ValidationError('Роль обязательна');
        }
        return undefined;
    }

    if (!ALLOWED_ROLES.has(role)) {
        throw new ValidationError('Роль должна быть user, editor или admin');
    }

    return role;
}

function uniqueViolationMessage(err) {
    const constraint = String(err?.constraint || '').toLowerCase();
    if (constraint.includes('telegram')) {
        return 'Пользователь с таким Telegram ID уже существует';
    }
    return 'Пользователь с таким именем уже существует';
}

async function withUsersLockTx(fn) {
    if (Object.prototype.hasOwnProperty.call(pool, 'query')) {
        return fn((sql, params) => pool.query(sql, params), { mocked: true });
    }
    const client = await pool.connect();
    let releaseWithDestroy = false;
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [
            USERS_MUTATION_LOCK_ID,
        ]);
        const result = await fn((sql, params) => client.query(sql, params), {
            mocked: false,
        });
        await client.query('COMMIT');
        return result;
    } catch (err) {
        try {
            await client.query('ROLLBACK');
        } catch {
            releaseWithDestroy = true;
        }
        throw err;
    } finally {
        if (releaseWithDestroy) {
            client.release(true);
        } else {
            client.release();
        }
    }
}

export async function cleanupUserUploadSessions(userId, deps = {}) {
    const queryFn = deps.query || ((sql, params) => pool.query(sql, params));
    const abortUpload = deps.abortMultipartUpload || abortMultipartUpload;
    const deleteKey = deps.deleteFromS3 || deleteFromS3;

    let rows = [];
    try {
        const res = await queryFn(
            `UPDATE public.upload_sessions
             SET status = 'expiring', updated_at = NOW()
             WHERE user_id = $1 AND status = 'active'
             RETURNING id, source_key, cover_source_key, s3_upload_id`,
            [String(userId)],
        );
        rows = Array.isArray(res?.rows) ? res.rows : [];
    } catch (err) {
        if (err?.code === '42P01') {
            return { aborted: 0, failed: 0 };
        }
        throw err;
    }

    let aborted = 0;
    let failed = 0;
    for (const row of rows) {
        let s3Ok = true;
        if (row.source_key && row.s3_upload_id) {
            try {
                await abortUpload({
                    key: row.source_key,
                    uploadId: row.s3_upload_id,
                });
            } catch (err) {
                s3Ok = false;
                console.error(
                    'Failed to abort S3 multipart upload of deleted user:',
                    formatSafeError(err),
                );
            }
        }
        if (row.cover_source_key) {
            try {
                await deleteKey(row.cover_source_key);
            } catch (err) {
                s3Ok = false;
                console.error(
                    'Failed to delete cover_source_key of deleted user:',
                    formatSafeError(err),
                );
            }
        }
        if (s3Ok) {
            await queryFn(
                `UPDATE public.upload_sessions
                 SET status = 'aborted', updated_at = NOW()
                 WHERE id = $1 AND status = 'expiring'`,
                [row.id],
            ).catch((err) => {
                console.error(
                    'Failed to finalize aborted upload session of deleted user:',
                    formatSafeError(err),
                );
            });
            aborted += 1;
        } else {
            failed += 1;
        }
    }
    return { aborted, failed };
}

async function assertUniqueIdentity(
    queryFn,
    { emails = undefined, telegramID = undefined, excludeUserId = null },
) {
    if (
        emails === undefined &&
        (telegramID === undefined || telegramID === null)
    ) {
        return;
    }
    const { rows } = await queryFn(
        'SELECT id, email, telegramID FROM users ORDER BY id ASC',
    );
    const wantedEmailKeys = new Set();
    if (Array.isArray(emails)) {
        for (const e of emails) {
            wantedEmailKeys.add(normalizeEmailForMatch(e));
            wantedEmailKeys.add(String(e).trim().toLowerCase());
        }
    }

    for (const row of rows || []) {
        if (
            excludeUserId !== null &&
            Number(row.id) === Number(excludeUserId)
        ) {
            continue;
        }
        if (
            telegramID !== undefined &&
            telegramID !== null &&
            String(row.telegramid || '').trim() === telegramID
        ) {
            throw new ConflictError(
                'Пользователь с таким Telegram ID уже существует',
            );
        }
        if (wantedEmailKeys.size > 0) {
            const rowEmails = Array.isArray(row.email)
                ? row.email
                : [row.email];
            for (const existing of rowEmails) {
                if (!existing) {
                    continue;
                }
                const lower = String(existing).trim().toLowerCase();
                const norm = normalizeEmailForMatch(existing);
                if (wantedEmailKeys.has(lower) || wantedEmailKeys.has(norm)) {
                    throw new ConflictError(
                        'Этот email уже используется другим пользователем',
                    );
                }
            }
        }
    }
}

function emailsDiffer(prevEmails, nextEmails) {
    if (!Array.isArray(nextEmails)) {
        return false;
    }
    const a = (Array.isArray(prevEmails) ? prevEmails : [prevEmails])
        .filter(Boolean)
        .map((v) => String(v).trim().toLowerCase())
        .sort();
    const b = nextEmails.map((v) => String(v).trim().toLowerCase()).sort();
    if (a.length !== b.length) {
        return true;
    }
    return a.some((val, idx) => val !== b[idx]);
}

router.get('/', async (req, res) => {
    void req;
    try {
        const [{ rows }, pushByUser] = await Promise.all([
            pool.query(
                'SELECT id, username, email, telegramID, role, created_at, is_active FROM users ORDER BY id ASC',
            ),
            getPushDeviceSummaryByUser(),
        ]);
        return sendSuccess(res, {
            message: 'Пользователи загружены',
            payload: {
                users: rows.map((row) => {
                    const user = normalizeUser(row);
                    const push = pushByUser.get(String(user.id)) || {
                        pushDevices: 0,
                        pushPlatforms: [],
                        lastPushAt: null,
                    };
                    return {
                        ...user,
                        pushDevices: push.pushDevices,
                        pushPlatforms: push.pushPlatforms,
                        lastPushAt: push.lastPushAt || null,
                    };
                }),
            },
        });
    } catch (err) {
        console.error('users list error:', formatSafeError(err));
        return sendError(res, {
            httpStatus: 500,
            message: 'Не удалось загрузить пользователей',
        });
    }
});

router.post('/', async (req, res) => {
    try {
        const body = req.body || {};
        const username = normalizeUsername(body.username, { required: true });
        const email = normalizeEmailArray(body.email, { required: true });
        const telegramID = normalizeTelegramId(body.telegramID, {
            required: true,
        });
        const role = normalizeRole(body.role) || 'user';

        const created = await withUsersLockTx(async (queryFn) => {
            await assertUniqueIdentity(queryFn, {
                emails: email,
                telegramID,
            });
            const { rows } = await queryFn(
                `
                    INSERT INTO users (username, email, telegramID, role)
                    VALUES ($1, $2, $3, $4)
                    RETURNING id, username, email, telegramID, role, created_at, is_active
                `,
                [username, email, telegramID, role],
            );
            return rows[0];
        });

        logAction(
            req,
            'Добавлен новый пользователь',
            `${created.username} (id ${created.id}, role=${created.role})`,
            {
                category: 'admin',
                meta: {
                    targetUserId: created.id,
                    username: created.username,
                    role: created.role,
                },
            },
        );
        return sendSuccess(res, {
            httpStatus: 201,
            message: 'Пользователь создан',
            payload: { user: normalizeUser(created) },
        });
    } catch (err) {
        if (err instanceof ConflictError) {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message: err.message,
            });
        }
        if (err?.code === '23505') {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message: uniqueViolationMessage(err),
            });
        }

        if (err instanceof ValidationError) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: err.message,
            });
        }

        console.error('users create error:', formatSafeError(err));
        sendError(res, {
            httpStatus: 500,
            message: 'Не удалось создать пользователя',
        });
        logAction(req, 'Failed to create user', '#users.js');
    }
});

function isSelf(req, id) {
    return Number(req.session?.user?.id) === id;
}

async function assertNotLastActiveAdmin(queryFn, targetId, errorMessage) {
    const targetRes = await queryFn(
        'SELECT role, is_active FROM users WHERE id = $1 LIMIT 1',
        [targetId],
    );
    const target = targetRes.rows[0];
    if (!target) {
        return;
    }
    const targetRole = String(target.role || '')
        .trim()
        .toLowerCase();
    const targetActive = target.is_active !== false;
    if (targetRole === 'admin' && targetActive) {
        const otherAdmins = await queryFn(
            `SELECT count(*)::int AS cnt
             FROM users
             WHERE LOWER(TRIM(role)) = 'admin'
               AND is_active IS NOT FALSE
               AND id <> $1`,
            [targetId],
        );
        if ((Number(otherAdmins.rows[0]?.cnt) || 0) === 0) {
            throw new ValidationError(errorMessage);
        }
    }
}

router.delete('/:id', async (req, res) => {
    try {
        const id = parseUserId(req.params.id);
        if (isSelf(req, id)) {
            throw new ValidationError('Нельзя удалить самого себя');
        }

        const { deletedCount, targetInfo } = await withUsersLockTx(
            async (queryFn) => {
                await assertNotLastActiveAdmin(
                    queryFn,
                    id,
                    'Нельзя удалить последнего активного администратора',
                );
                const infoRes = await queryFn(
                    'SELECT id, username, role FROM users WHERE id = $1 LIMIT 1',
                    [id],
                );
                const { rowCount } = await queryFn(
                    'DELETE FROM users WHERE id = $1',
                    [id],
                );
                return {
                    deletedCount: rowCount,
                    targetInfo: infoRes?.rows?.[0] || null,
                };
            },
        );

        if (deletedCount === 0) {
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Пользователь не найден',
            });
        }

        // открытые сессии, кэш прав, upload-токены, push-подписки, просмотры альбомов
        // и активные multipart-загрузки удалённого пользователя закрываются сразу
        await Promise.all([
            pool
                .query(`DELETE FROM "session" WHERE sess->'user'->>'id' = $1`, [
                    String(id),
                ])
                .catch((err) => {
                    console.error(
                        'Failed to drop sessions of deleted user:',
                        formatSafeError(err),
                    );
                }),
            markUserAuthRevoked(id, {
                role: targetInfo?.role || 'user',
            }).catch((err) => {
                console.error(
                    'Failed to mark deleted user auth revoked:',
                    formatSafeError(err),
                );
            }),
            pool
                .query(
                    'DELETE FROM public.user_album_views WHERE user_id = $1',
                    [String(id)],
                )
                .catch((err) => {
                    if (err?.code !== '42P01') {
                        console.error(
                            'Failed to delete album views of deleted user:',
                            formatSafeError(err),
                        );
                    }
                }),
            cleanupUserUploadSessions(id).catch((err) => {
                console.error(
                    'Failed to abort upload sessions of deleted user:',
                    formatSafeError(err),
                );
            }),
            revokeAllUploadTokensForUser(id).catch((err) => {
                console.error(
                    'Failed to revoke upload tokens of deleted user:',
                    formatSafeError(err),
                );
            }),
            deletePushSubscriptionsForUser(id).catch((err) => {
                console.error(
                    'Failed to delete push subscriptions of deleted user:',
                    formatSafeError(err),
                );
            }),
            deletePushPreferencesForUser(id).catch((err) => {
                console.error(
                    'Failed to delete push preferences of deleted user:',
                    formatSafeError(err),
                );
            }),
        ]);

        sendSuccess(res, { message: 'Пользователь удалён' });
        const deletedLabel = targetInfo?.username
            ? `${targetInfo.username} (id ${id}, role=${targetInfo.role || 'unknown'})`
            : `id ${id}`;
        logAction(req, 'Пользователь удалён', deletedLabel, {
            category: 'admin',
            meta: {
                targetUserId: id,
                username: targetInfo?.username || null,
                role: targetInfo?.role || null,
            },
        });
    } catch (err) {
        if (err instanceof ValidationError) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: err.message,
            });
        }
        console.error('users delete error:', formatSafeError(err));
        sendError(res, {
            httpStatus: 500,
            message: 'Не удалось удалить пользователя',
        });
        logAction(req, 'Не удалось удалить пользователя', '#users.js');
    }
});

router.put('/:id', async (req, res) => {
    try {
        const id = parseUserId(req.params.id);
        const body = req.body || {};
        const patch = {};

        const username = normalizeUsername(body.username);
        if (username !== undefined) {
            patch.username = username;
        }

        const email = normalizeEmailArray(body.email, {
            required: body.email !== undefined,
        });
        if (email !== undefined) {
            patch.email = email;
        }

        const telegramID = normalizeTelegramId(body.telegramID);
        if (telegramID !== undefined) {
            patch.telegramID = telegramID;
        }

        const role = normalizeRole(body.role);
        if (role !== undefined) {
            patch.role = role;
        }

        if (body.is_active !== undefined) {
            if (typeof body.is_active !== 'boolean') {
                throw new ValidationError(
                    'is_active должен быть true или false',
                );
            }
            patch.is_active = body.is_active;
        }

        // защита от случайной блокировки собственного доступа к админке
        if (
            isSelf(req, id) &&
            (patch.is_active === false ||
                (patch.role !== undefined && patch.role !== 'admin'))
        ) {
            throw new ValidationError(
                'Нельзя отключить себя или снять с себя роль admin',
            );
        }

        if (Object.keys(patch).length === 0) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: 'Нет полей для обновления',
            });
        }

        const { updatedRow, prevUser, shouldRevokeSessions } =
            await withUsersLockTx(async (queryFn, { mocked }) => {
                if (
                    patch.is_active === false ||
                    (patch.role !== undefined && patch.role !== 'admin')
                ) {
                    await assertNotLastActiveAdmin(
                        queryFn,
                        id,
                        'Нельзя снять права или отключить последнего активного администратора',
                    );
                }

                await assertUniqueIdentity(queryFn, {
                    emails: patch.email,
                    telegramID: patch.telegramID,
                    excludeUserId: id,
                });

                const prevRes = await queryFn(
                    'SELECT id, username, email, telegramID, role, is_active FROM users WHERE id = $1 LIMIT 1',
                    [id],
                );
                const prev = prevRes?.rows?.[0] || null;

                const oldRole = prev
                    ? String(prev.role || 'user')
                          .trim()
                          .toLowerCase()
                    : null;
                const roleDowngraded = Boolean(
                    patch.role !== undefined &&
                        oldRole &&
                        (ROLE_RANK[patch.role] || 0) <
                            (ROLE_RANK[oldRole] || 0),
                );
                const emailChanged =
                    patch.email !== undefined &&
                    (!prev || emailsDiffer(prev.email, patch.email));
                const telegramChanged =
                    patch.telegramID !== undefined &&
                    (!prev ||
                        (prev.telegramid ?? null) !==
                            (patch.telegramID ?? null));
                const revokeSessions = Boolean(
                    patch.is_active === false ||
                        roleDowngraded ||
                        emailChanged ||
                        telegramChanged,
                );
                const bumpVersion = Boolean(!mocked && revokeSessions);

                const values = [];
                const sets = [];
                let index = 1;

                for (const [key, value] of Object.entries(patch)) {
                    sets.push(`${key} = $${index}`);
                    values.push(value);
                    index += 1;
                }
                if (bumpVersion) {
                    sets.push(
                        'session_version = COALESCE(session_version, 1) + 1',
                    );
                }

                values.push(id);
                const includeSessionVersionInReturning = Boolean(
                    bumpVersion || patch.is_active === false,
                );
                const returningCols = includeSessionVersionInReturning
                    ? 'id, username, email, telegramID, role, created_at, is_active, session_version'
                    : 'id, username, email, telegramID, role, created_at, is_active';
                let result;
                try {
                    result = await queryFn(
                        `
                            UPDATE users
                            SET ${sets.join(', ')}
                            WHERE id = $${index}
                            RETURNING ${returningCols}
                        `,
                        values,
                    );
                } catch (err) {
                    if (
                        includeSessionVersionInReturning &&
                        err?.code === '42703'
                    ) {
                        const fallbackSets = sets.filter(
                            (s) => !s.startsWith('session_version'),
                        );
                        result = await queryFn(
                            `
                                UPDATE users
                                SET ${fallbackSets.join(', ')}
                                WHERE id = $${index}
                                RETURNING id, username, email, telegramID, role, created_at, is_active
                            `,
                            values,
                        );
                    } else {
                        throw err;
                    }
                }

                return {
                    updatedRow: result.rows[0] || null,
                    prevUser: prev,
                    shouldRevokeSessions: revokeSessions,
                };
            });

        if (!updatedRow) {
            logAction(req, 'Пользователь не найден', '#users.js');
            return sendError(res, {
                httpStatus: 404,
                status: 'warning',
                message: 'Пользователь не найден',
            });
        }

        if (patch.is_active === false) {
            await markUserAuthRevoked(id, {
                role: updatedRow.role,
                sessionVersion: updatedRow.session_version,
            });
        } else {
            await clearUserAuthRevocation(id);
        }
        const sideEffects = [];
        if (shouldRevokeSessions) {
            sideEffects.push(
                pool
                    .query(
                        `DELETE FROM "session" WHERE sess->'user'->>'id' = $1`,
                        [String(id)],
                    )
                    .catch((err) => {
                        console.error(
                            'Failed to drop sessions of updated user:',
                            formatSafeError(err),
                        );
                    }),
            );
        }
        if (patch.is_active === false) {
            sideEffects.push(
                revokeAllUploadTokensForUser(id).catch((err) => {
                    console.error(
                        'Failed to revoke upload tokens of deactivated user:',
                        formatSafeError(err),
                    );
                }),
                deletePushSubscriptionsForUser(id).catch((err) => {
                    console.error(
                        'Failed to delete push subscriptions of deactivated user:',
                        formatSafeError(err),
                    );
                }),
            );
        } else if (patch.role === 'user') {
            sideEffects.push(
                revokeAllUploadTokensForUser(id).catch((err) => {
                    console.error(
                        'Failed to revoke upload tokens of demoted user:',
                        formatSafeError(err),
                    );
                }),
            );
        }
        if (sideEffects.length > 0) {
            await Promise.all(sideEffects);
        }

        sendSuccess(res, {
            message: 'Пользователь обновлён',
            payload: { user: normalizeUser(updatedRow) },
        });
        const auditMeta = {
            targetUserId: id,
            username: updatedRow.username,
            fields: Object.keys(patch),
        };
        if (patch.role !== undefined) {
            auditMeta.oldRole = prevUser?.role || null;
            auditMeta.newRole = patch.role;
        }
        logAction(
            req,
            'Пользователь обновлён',
            `${updatedRow.username} (id ${id}): ${Object.keys(patch).join(', ')}`,
            { category: 'admin', meta: auditMeta },
        );
    } catch (err) {
        if (err instanceof ConflictError) {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message: err.message,
            });
        }
        if (err?.code === '23505') {
            return sendError(res, {
                httpStatus: 409,
                status: 'warning',
                message: uniqueViolationMessage(err),
            });
        }

        if (err instanceof ValidationError) {
            return sendError(res, {
                httpStatus: 400,
                status: 'warning',
                message: err.message,
            });
        }

        console.error('users update error:', formatSafeError(err));
        sendError(res, {
            httpStatus: 500,
            message: 'Не удалось обновить пользователя',
        });
        logAction(req, 'Не удалось обновить пользователя', '#users.js');
    }
});

export default router;
