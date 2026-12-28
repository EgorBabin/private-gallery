import { spawn } from 'child_process';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
    TRANSIENT_SYSTEM_CODES,
    markPermanentInvalidMedia,
    markPermanentJobError,
} from './jobErrors.js';
import { checkTmpDiskSpace } from './videoProcessor.js';

// Форматы исходников. Готовая сборка sharp (libvips) не открывает HEIC
// (кодек HEVC закрыт патентами) и RAW камер, поэтому такие файлы сначала
// переводятся системными утилитами из образа (см. backend/Dockerfile):
//   HEIC/HEIF -> heif-dec (libheif + libde265)
//   RAW       -> dcraw_emu (LibRaw)
// Оригинал в S3 при этом хранится как есть.

export const WEB_IMAGE_EXTENSIONS = [
    '.jpg',
    '.jpeg',
    '.png',
    '.webp',
    '.avif',
    '.gif',
    '.tif',
    '.tiff',
];
// .hif — HEIF 10 бит с камер Canon/Sony/Fujifilm
export const HEIF_EXTENSIONS = ['.heic', '.heif', '.hif'];
export const RAW_EXTENSIONS = [
    '.arw', // Sony
    '.srf',
    '.sr2',
    '.cr2', // Canon
    '.cr3',
    '.crw',
    '.nef', // Nikon
    '.nrw',
    '.dng', // Adobe DNG, телефоны (Apple ProRAW, Android)
    '.raf', // Fujifilm
    '.orf', // Olympus / OM System
    '.rw2', // Panasonic
    '.pef', // Pentax
    '.srw', // Samsung
    '.x3f', // Sigma
    '.3fr', // Hasselblad
    '.iiq', // Phase One
    '.mrw', // Minolta
    '.erf', // Epson
    '.kdc', // Kodak
    '.dcr',
    '.mos', // Leaf
    '.rwl', // Leica
    '.raw',
];
export const ORIGINAL_IMAGE_EXTENSIONS = [
    ...WEB_IMAGE_EXTENSIONS,
    ...HEIF_EXTENSIONS,
    ...RAW_EXTENSIONS,
];
export const VIDEO_EXTENSIONS = [
    '.mp4',
    '.mov',
    '.m4v',
    '.webm',
    '.mkv',
    '.3gp',
];

const extensionsPattern = (list) => list.map((ext) => ext.slice(1)).join('|');

/** Любой файл медиа в папке: оригиналы всех форматов, preview и видео. */
export const MEDIA_FILE_RE = new RegExp(
    `\\.(${extensionsPattern([...ORIGINAL_IMAGE_EXTENSIONS, ...VIDEO_EXTENSIONS])})$`,
    'i',
);
/** Оригинал фото, из которого можно заново построить preview/screen-*. */
export const ORIGINAL_IMAGE_RE = new RegExp(
    `\\.(${extensionsPattern(ORIGINAL_IMAGE_EXTENSIONS)})$`,
    'i',
);
/** Поддерживаемые контейнеры видео. */
export const VIDEO_FILE_RE = new RegExp(
    `\\.(${extensionsPattern(VIDEO_EXTENSIONS)})$`,
    'i',
);

const DECODE_TIMEOUT_MS = 3 * 60 * 1000;
const KILL_GRACE_MS = 5000;
const MAX_DECODED_IMAGE_BYTES = 256 * 1024 * 1024;
const MIN_DECODE_TMP_BYTES = 128 * 1024 * 1024;

export function sourceKind(fileName) {
    const ext = path.extname(String(fileName || '')).toLowerCase();
    if (HEIF_EXTENSIONS.includes(ext)) {
        return 'heif';
    }
    if (RAW_EXTENSIONS.includes(ext)) {
        return 'raw';
    }
    return 'image';
}

function createDecodeAbortError() {
    const err = new Error('Source image decoding aborted');
    err.name = 'AbortError';
    return err;
}

function signalProcessTree(child, sig) {
    if (!child || child.exitCode !== null || !child.pid) {
        return;
    }
    if (process.platform !== 'win32') {
        try {
            process.kill(-child.pid, sig);
            return;
        } catch {
            // fallback to direct child signal
        }
    }
    try {
        child.kill(sig);
    } catch {
        // ignore
    }
}

export async function runConverter(tool, args, opts = {}) {
    const { signal = null, timeoutMs = DECODE_TIMEOUT_MS } = opts;
    if (signal?.aborted) {
        throw createDecodeAbortError();
    }

    const useNice = process.platform === 'linux';
    const cmd = useNice ? 'nice' : tool;
    const cmdArgs = useNice ? ['-n', '15', tool, ...args] : args;

    await new Promise((resolve, reject) => {
        const child = spawn(cmd, cmdArgs, {
            shell: false,
            detached: process.platform !== 'win32',
            stdio: ['ignore', 'ignore', 'pipe'],
            env: {
                ...process.env,
                OMP_NUM_THREADS: '1',
            },
        });

        let stderr = '';
        let settled = false;
        let terminating = false;
        let pendingError = null;
        let timeoutTimer = null;
        let killTimer = null;
        let finalFallbackTimer = null;

        const clearAllTimers = () => {
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = null;
            }
            if (killTimer) {
                clearTimeout(killTimer);
                killTimer = null;
            }
            if (finalFallbackTimer) {
                clearTimeout(finalFallbackTimer);
                finalFallbackTimer = null;
            }
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
        };

        const finish = (err) => {
            if (settled) {
                return;
            }
            settled = true;
            clearAllTimers();
            if (err) {
                reject(err);
            } else {
                resolve();
            }
        };

        const terminateChild = (reasonErr) => {
            if (!pendingError) {
                pendingError = reasonErr;
            }
            if (terminating || child.exitCode !== null) {
                return;
            }
            terminating = true;
            if (timeoutTimer) {
                clearTimeout(timeoutTimer);
                timeoutTimer = null;
            }
            signalProcessTree(child, 'SIGTERM');
            killTimer = setTimeout(() => {
                signalProcessTree(child, 'SIGKILL');
            }, KILL_GRACE_MS);
            finalFallbackTimer = setTimeout(() => {
                finish(pendingError);
            }, KILL_GRACE_MS + 2000);
            if (typeof finalFallbackTimer.unref === 'function') {
                finalFallbackTimer.unref();
            }
        };

        const onAbort = () => {
            terminateChild(createDecodeAbortError());
        };

        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }

        if (timeoutMs > 0) {
            timeoutTimer = setTimeout(() => {
                const err = new Error(`${tool} timed out after ${timeoutMs}ms`);
                err.killed = true;
                terminateChild(err);
            }, timeoutMs);
            if (typeof timeoutTimer.unref === 'function') {
                timeoutTimer.unref();
            }
        }

        if (child.stderr) {
            child.stderr.on('data', (chunk) => {
                if (stderr.length < 16 * 1024) {
                    stderr += chunk.toString('utf8');
                }
            });
        }

        child.on('error', (err) => {
            if (err.code === 'ENOENT') {
                finish(
                    markPermanentJobError(
                        new Error(
                            `${tool} не установлен: пересоберите образ backend`,
                        ),
                    ),
                );
                return;
            }
            finish(err);
        });

        child.on('close', (code, exitSignal) => {
            if (pendingError) {
                finish(pendingError);
                return;
            }
            if (code === 0) {
                finish(null);
                return;
            }
            const details = String(stderr || '').trim();
            const wrapped = new Error(
                `${tool} не смог прочитать файл: ${details || `exit code ${code ?? 'null'}${exitSignal ? ` (${exitSignal})` : ''}`}`,
            );
            if (exitSignal) {
                wrapped.signal = exitSignal;
                wrapped.killed = true;
            }
            // Внешний OOM-killer (exitSignal='SIGKILL', err.killed===false) или
            // временные ресурсные сбои ОС никогда не должны помечаться как permanentInvalidMedia,
            // иначе photoJobProcessor удалит валидный original_photo/ из S3!
            if (
                !exitSignal &&
                !TRANSIENT_SYSTEM_CODES.has(String(code || '')) &&
                !/timed out|enomem|enospc|cannot allocate|killed/i.test(details)
            ) {
                markPermanentInvalidMedia(wrapped);
            }
            finish(wrapped);
        });
    });
}

// Предпочитаем точное ожидаемое имя файла (decoded.png / source.<ext>.tiff),
// чтобы вспомогательные файлы (decoded-depth.png, где ASCII '-' < '.') не
// выбирались раньше основного изображения.
export async function readConvertedFile(dir, inputPath, expectedName = null) {
    let targetPath = null;
    if (expectedName) {
        const candidate = path.join(dir, expectedName);
        try {
            const st = await fs.stat(candidate);
            if (st.isFile()) {
                targetPath = candidate;
            }
        } catch {
            // fallback to directory scan below
        }
    }

    if (!targetPath) {
        const names = (await fs.readdir(dir))
            .map((name) => path.join(dir, name))
            .filter((file) => file !== inputPath)
            .sort();
        if (names.length === 0) {
            throw new Error('конвертер не создал файл');
        }
        targetPath = names[0];
    }

    const stat = await fs.stat(targetPath);
    if (!stat.size) {
        throw markPermanentInvalidMedia(
            new Error('конвертер создал пустой файл'),
        );
    }
    if (stat.size > MAX_DECODED_IMAGE_BYTES) {
        throw markPermanentInvalidMedia(
            new Error(
                `Декодированное изображение превышает лимит (${stat.size} байт)`,
            ),
        );
    }
    return fs.readFile(targetPath);
}

/**
 * Готовит исходник для sharp.
 * @returns {Promise<{input: Buffer, oriented: boolean}>} oriented — поворот
 *   уже применён конвертером, EXIF-поворот в sharp делать не нужно.
 */
export async function decodeSourceImage(buffer, fileName, opts = {}) {
    const kind = sourceKind(fileName);
    if (kind === 'image') {
        return { input: buffer, oriented: false };
    }

    const { signal = null } = opts;
    if (signal?.aborted) {
        throw createDecodeAbortError();
    }

    const requiredTmp = Math.max(
        MIN_DECODE_TMP_BYTES,
        Math.ceil((buffer?.length || 0) * 4),
    );
    const disk = await checkTmpDiskSpace(requiredTmp, os.tmpdir(), {
        minFreeBytes: MIN_DECODE_TMP_BYTES,
    });
    if (!disk.ok) {
        throw new Error('Insufficient disk space for source image decoding');
    }

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gallery-decode-'));
    const ext = path.extname(String(fileName)).toLowerCase();
    const inputPath = path.join(dir, `source${ext}`);
    try {
        await fs.writeFile(inputPath, buffer);

        if (kind === 'heif') {
            // основное изображение HEIC в PNG, повороты из файла применяются
            await runConverter(
                'heif-dec',
                [inputPath, path.join(dir, 'decoded.png')],
                { signal },
            );
            return {
                input: await readConvertedFile(dir, inputPath, 'decoded.png'),
                oriented: true,
            };
        }

        // RAW: -w баланс белого камеры, -h половинный размер (для 24 Мп это
        // ~3000 px по ширине, больше самого крупного варианта 2560, а
        // обработка в разы быстрее), -T TIFF; поворот камеры применяется,
        // результат: source.<ext>.tiff
        await runConverter('dcraw_emu', ['-w', '-h', '-T', inputPath], {
            signal,
        });
        return {
            input: await readConvertedFile(dir, inputPath, `source${ext}.tiff`),
            oriented: true,
        };
    } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
}
