// check work
import express from 'express';
import pool from '../db.js';

const HEALTH_DB_TIMEOUT_MS = 2000;

function isDefaultPoolConfigured(pgPool) {
    if (!pgPool || typeof pgPool.query !== 'function' || pgPool.ended) {
        return false;
    }
    return Boolean(
        pgPool.options?.database ||
            pgPool.options?.host ||
            process.env.PG_DATABASE ||
            process.env.PG_HOST,
    );
}

async function pingDatabaseWithTimeout(
    queryFn,
    timeoutMs = HEALTH_DB_TIMEOUT_MS,
) {
    let timer = null;
    try {
        const queryPromise = Promise.resolve().then(() => queryFn('SELECT 1'));
        // Prevent unhandled rejection if query settles after timeout
        queryPromise.catch(() => {});
        const timeoutPromise = new Promise((_, reject) => {
            timer = setTimeout(() => {
                const err = new Error('Database healthcheck timed out');
                err.code = 'ETIMEDOUT';
                reject(err);
            }, timeoutMs);
            if (typeof timer.unref === 'function') {
                timer.unref();
            }
        });
        await Promise.race([queryPromise, timeoutPromise]);
        return true;
    } catch {
        return false;
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

export function createHelloRouter(deps = {}) {
    const router = express.Router();
    const timeoutMs =
        Number.isFinite(Number(deps.timeoutMs)) && Number(deps.timeoutMs) > 0
            ? Math.floor(Number(deps.timeoutMs))
            : HEALTH_DB_TIMEOUT_MS;
    const customQuery =
        typeof deps.query === 'function'
            ? deps.query
            : deps.pool && typeof deps.pool.query === 'function'
              ? (sql) => deps.pool.query(sql)
              : null;

    router.get('/hello', async (req, res) => {
        void req;
        res.set('Cache-Control', 'no-store');

        const queryFn =
            customQuery ||
            (isDefaultPoolConfigured(pool) ? (sql) => pool.query(sql) : null);

        if (queryFn) {
            const dbOk = await pingDatabaseWithTimeout(queryFn, timeoutMs);
            if (!dbOk) {
                return res.status(503).json({ status: 'degraded' });
            }
        }

        return res.json({ message: 'Hello from backend!', status: 'ok' });
    });

    return router;
}

export default createHelloRouter();
