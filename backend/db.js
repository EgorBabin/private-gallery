import pg from 'pg';
import dotenv from 'dotenv';

dotenv.config({ quiet: true });

const { Pool } = pg;

const isWorkerProcess = /(?:^|[\\/])worker\.js$/i.test(
    String(process.argv[1] || ''),
);
const DEFAULT_POOL_MAX = isWorkerProcess ? 6 : 10;
const rawPoolMax = Number(process.env.PG_POOL_MAX);
const poolMax =
    Number.isInteger(rawPoolMax) && rawPoolMax > 0
        ? rawPoolMax
        : DEFAULT_POOL_MAX;

const rawConnTimeout = Number(process.env.PG_CONNECTION_TIMEOUT_MS);
const connectionTimeoutMillis =
    Number.isInteger(rawConnTimeout) && rawConnTimeout > 0
        ? rawConnTimeout
        : 5_000;

const rawStmtTimeout = Number(process.env.PG_STATEMENT_TIMEOUT_MS);
const statementTimeoutMs =
    Number.isInteger(rawStmtTimeout) && rawStmtTimeout > 0
        ? rawStmtTimeout
        : 15_000;

const pool = new Pool({
    user: process.env.PG_USER,
    password: process.env.PG_PASSWORD,
    host: process.env.PG_HOST,
    port: process.env.PG_PORT,
    database: process.env.PG_DATABASE,
    max: poolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis,
    keepAlive: true,
    statement_timeout: statementTimeoutMs,
});

// без обработчика обрыв простаивающего соединения (например, перезапуск
// Postgres) роняет весь процесс
pool.on('error', (err) => {
    console.error('PostgreSQL idle client error:', err?.message || 'unknown');
});

export default pool;
