import dotenv from 'dotenv';
import fs from 'fs';
import fsPromises from 'fs/promises';
import os from 'os';
import path from 'path';
import { pipeline } from 'stream/promises';

// Must run before importing db.js / s3Client.js so dotenv never writes its
// stdout banner and s3Client never enables debug stdout logging (either would
// corrupt binary gzip streams, TSV listings, and JSON output).
process.env.DOTENV_CONFIG_QUIET = 'true';
process.env.LOG_LEVEL = '';
dotenv.config({ quiet: true });

const [
    { default: pool },
    {
        downloadAndDecryptS3DbBackup,
        isValidBackupFileName,
        listS3DbBackups,
        runDbBackupToS3,
    },
    { formatSafeError },
] = await Promise.all([
    import('../db.js'),
    import('../utils/dbBackup.js'),
    import('../utils/logger.js'),
]);

function printUsage() {
    console.error(
        'Usage:\n' +
            '  node scripts/backupS3Cli.js run\n' +
            '  node scripts/backupS3Cli.js list [--json]\n' +
            '  node scripts/backupS3Cli.js download <fileName> <destPath|->',
    );
}

async function cmdRun() {
    const result = await runDbBackupToS3(
        { triggeredBy: 'cli' },
        { log: console.error, warn: console.error },
    );
    process.stdout.write(`${JSON.stringify(result)}\n`);
}

async function cmdList(args) {
    const asJson = args.includes('--json');
    const items = await listS3DbBackups();
    if (asJson) {
        process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
        return;
    }
    for (const item of items) {
        const encFlag = item.encrypted ? 'encrypted' : 'plain';
        process.stdout.write(
            `${item.name}\t${item.sizeBytes}\t${item.lastModified || '-'}\t${encFlag}\n`,
        );
    }
}

async function cmdDownload(args) {
    const [fileName, destPath] = args;
    if (!fileName || !destPath) {
        printUsage();
        process.exitCode = 1;
        return;
    }
    if (!isValidBackupFileName(fileName)) {
        console.error(
            '[backup-s3-cli] Invalid backup file name (expected gallery-YYYY-MM-DD_HHMMSS.sql.gz[.enc])',
        );
        process.exitCode = 1;
        return;
    }

    if (destPath === '-') {
        const tmpDir = await fsPromises.mkdtemp(
            path.join(os.tmpdir(), 'gallery-db-cli-'),
        );
        await fsPromises.chmod(tmpDir, 0o700).catch(() => {});
        const tmpOut = path.join(tmpDir, 'restored.sql.gz');
        try {
            const result = await downloadAndDecryptS3DbBackup(fileName, tmpOut);
            console.error(
                `[backup-s3-cli] Verified ${fileName} (${result.sizeBytes} bytes, encrypted=${result.encrypted})`,
            );
            await pipeline(fs.createReadStream(tmpOut), process.stdout);
        } finally {
            await fsPromises
                .rm(tmpDir, { recursive: true, force: true })
                .catch(() => {});
        }
        return;
    }

    const result = await downloadAndDecryptS3DbBackup(fileName, destPath);
    process.stdout.write(
        `${JSON.stringify({ ok: true, fileName, destPath, ...result })}\n`,
    );
}

async function main() {
    const [subcmd, ...rest] = process.argv.slice(2);
    try {
        if (subcmd === 'run') {
            await cmdRun();
        } else if (subcmd === 'list') {
            await cmdList(rest);
        } else if (subcmd === 'download') {
            await cmdDownload(rest);
        } else {
            printUsage();
            process.exitCode = 1;
        }
    } catch (err) {
        console.error('[backup-s3-cli] Error:', formatSafeError(err));
        process.exitCode = 1;
    } finally {
        await pool.end().catch(() => {});
    }
}

void main();
