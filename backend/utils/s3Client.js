import {
    S3Client,
    ListObjectsV2Command,
    GetObjectCommand,
    PutObjectCommand,
    HeadObjectCommand,
    DeleteObjectCommand,
    CopyObjectCommand,
    CreateMultipartUploadCommand,
    UploadPartCommand,
    CompleteMultipartUploadCommand,
    AbortMultipartUploadCommand,
    ListPartsCommand,
    UploadPartCopyCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl as awsGetSignedUrl } from '@aws-sdk/s3-request-presigner';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import crypto from 'crypto';
import fs from 'fs';
import fsPromises from 'fs/promises';
import http from 'http';
import https from 'https';
import path from 'path';
import { pipeline } from 'stream/promises';

const BUCKET = process.env.S3_BUCKET;
const forcePath = process.env.S3_FORCE_PATH_STYLE === 'true';
const IS_DEBUG_LOGS = (process.env.LOG_LEVEL || '').toLowerCase() === 'debug';

// Кэш браузера для производных файлов (preview/screen-*): ключ меняется
// вместе с содержимым через версию в подписи, поэтому можно кэшировать надолго.
export const DERIVED_CACHE_CONTROL = 'private, max-age=31536000, immutable';

export const MULTIPART_UPLOAD_THRESHOLD_BYTES = 64 * 1024 * 1024; // 64 MiB
export const MULTIPART_PART_SIZE_DEFAULT_BYTES = 16 * 1024 * 1024; // 16 MiB (<= 4 GiB)
export const MULTIPART_PART_SIZE_LARGE_BYTES = 32 * 1024 * 1024; // 32 MiB (> 4 GiB)
export const MULTIPART_LARGE_FILE_THRESHOLD_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
export const SINGLE_COPY_MAX_BYTES = 500 * 1024 * 1024; // 500 MiB (UploadPartCopy above this, supports >5 GiB)
export const COPY_PART_SIZE_BYTES = 128 * 1024 * 1024; // 128 MiB per UploadPartCopy range
const COPY_PART_CONCURRENCY_DEFAULT = 2;
const S3_MAX_PARTS = 10_000;

// 1 час: браузерный кэш работает в течение визита, а утёкшая ссылка
// живёт не дольше 2.5 часов
const SIGNED_URL_WINDOW_DEFAULT_SEC = 60 * 60;
const SIGNED_URL_WINDOW_MIN_SEC = 300; // минимум 5 мин, чтобы окно + clock skew не давали просроченных URL
const rawSignedUrlWindowSec = Number(
    process.env.S3_SIGNED_URL_WINDOW_SEC || SIGNED_URL_WINDOW_DEFAULT_SEC,
);
// presigned URL живёт максимум 7 дней, ссылка живёт 2.5 окна + clock skew
const SIGNED_URL_WINDOW_SEC =
    Number.isFinite(rawSignedUrlWindowSec) && rawSignedUrlWindowSec > 0
        ? Math.min(
              Math.max(
                  Math.floor(rawSignedUrlWindowSec),
                  SIGNED_URL_WINDOW_MIN_SEC,
              ),
              2 * 24 * 60 * 60,
          )
        : SIGNED_URL_WINDOW_DEFAULT_SEC;
const SIGNING_CLOCK_SKEW_SEC = 60;
const RESPONSE_CACHE_CONTROL = String(
    process.env.S3_RESPONSE_CACHE_CONTROL || '',
).trim();
const STABLE_URL_CACHE_MAX = 20000;
const stableUrlCache = new Map();
let stableUrlCacheWindowId = -1;

// Изолированные HTTP/HTTPS-пулы: медленные потоковые загрузки и долгие
// CompleteMultipartUpload никогда не голодают интерактивные запросы галереи.
const interactiveHttpsAgent = new https.Agent({
    keepAlive: true,
    maxSockets: 16,
});
const interactiveHttpAgent = new http.Agent({
    keepAlive: true,
    maxSockets: 16,
});
const streamHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 12 });
const streamHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 12 });
const completeHttpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });
const completeHttpAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });

const COMPLETE_MULTIPART_SOCKET_TIMEOUT_MS = 300_000;
const MULTIPART_UPLOAD_CONCURRENCY_DEFAULT = 3;

function createSafeS3Logger() {
    const sanitizeEntry = (item) => {
        if (item === undefined || item === null) {
            return '';
        }
        const text =
            typeof item === 'string'
                ? item
                : item instanceof Error
                  ? `${item.name}: ${item.message}`
                  : (() => {
                        try {
                            return JSON.stringify(item);
                        } catch {
                            return String(item);
                        }
                    })();
        return text
            .replace(
                /(X-Amz-(?:Signature|Credential|Security-Token)=)[^&\s"']+/gi,
                '$1[REDACTED]',
            )
            .replace(
                /(Authorization["']?\s*[:=]\s*["']?)[^"'\r\n]+/gi,
                '$1[REDACTED]',
            )
            .slice(0, 500);
    };
    const formatArgs = (args) => args.map(sanitizeEntry).join(' ');
    return {
        trace() {},
        debug(...args) {
            console.debug('[S3]', formatArgs(args));
        },
        info(...args) {
            console.info('[S3]', formatArgs(args));
        },
        warn(...args) {
            console.warn('[S3]', formatArgs(args));
        },
        error(...args) {
            console.error('[S3]', formatArgs(args));
        },
    };
}

function createRequestHandler({
    socketTimeout = 120_000,
    httpsAgent = interactiveHttpsAgent,
    httpAgent = interactiveHttpAgent,
} = {}) {
    return new NodeHttpHandler({
        httpsAgent,
        httpAgent,
        connectionTimeout: 15_000,
        socketTimeout,
    });
}

function buildS3ClientConfig(extra = {}) {
    return {
        region: process.env.S3_REGION,
        endpoint: process.env.S3_ENDPOINT,
        forcePathStyle: forcePath,
        requestHandler: createRequestHandler(),
        // AWS SDK v3.729+ defaults to WHEN_SUPPORTED, which wraps ReadStream
        // bodies in aws-chunked + trailer checksums and drops Content-Length —
        // rejected by S3-compatible storages (Yandex Cloud, MinIO, etc.).
        requestChecksumCalculation: 'WHEN_REQUIRED',
        responseChecksumValidation: 'WHEN_REQUIRED',
        credentials: {
            accessKeyId: process.env.S3_ACCESS_KEY_ID,
            secretAccessKey: process.env.S3_SECRET_ACCESS_KEY,
        },
        ...(IS_DEBUG_LOGS ? { logger: createSafeS3Logger() } : {}),
        ...extra,
    };
}

const s3 = new S3Client(buildS3ClientConfig());

// Выделенный клиент с maxAttempts: 1 и отдельным пулом сокетов для потоковых загрузок:
// AWS SDK никогда не должен повторять запрос на уже потреблённом потоке.
export const streamS3 = new S3Client(
    buildS3ClientConfig({
        maxAttempts: 1,
        requestHandler: createRequestHandler({
            httpsAgent: streamHttpsAgent,
            httpAgent: streamHttpAgent,
        }),
    }),
);

// Выделенный клиент с отдельным пулом и увеличенным socketTimeout (5 мин)
// для CompleteMultipartUpload (сборка 5–10 ГБ видео из сотен частей в S3).
export const completeS3 = new S3Client(
    buildS3ClientConfig({
        requestHandler: createRequestHandler({
            socketTimeout: COMPLETE_MULTIPART_SOCKET_TIMEOUT_MS,
            httpsAgent: completeHttpsAgent,
            httpAgent: completeHttpAgent,
        }),
    }),
);

export function isMultipartEtag(etag) {
    const clean = normalizeEtag(etag);
    return Boolean(clean && /-\d+$/.test(clean));
}

export function isRetryableS3Error(err) {
    if (!err || err.name === 'AbortError') {
        return false;
    }
    const code = String(err.Code || err.code || err.name || '');
    if (
        code === 'NoSuchKey' ||
        code === 'NotFound' ||
        code === 'AccessDenied' ||
        code === 'InvalidArgument' ||
        code === 'ENOSPC'
    ) {
        return false;
    }
    const status = Number(
        err.$metadata?.httpStatusCode ?? err.statusCode ?? err.status,
    );
    if (
        Number.isFinite(status) &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 429
    ) {
        return false;
    }
    return true;
}

export async function listObjects(prefix, maxKeys = 1000, continuationToken) {
    try {
        const cmd = new ListObjectsV2Command({
            Bucket: BUCKET,
            Prefix: prefix,
            MaxKeys: maxKeys,
            ContinuationToken: continuationToken,
        });
        return await s3.send(cmd);
    } catch (e) {
        console.error('listObjects ERROR', {
            code: e.Code || e.name,
            status: e.$metadata?.httpStatusCode,
            prefix,
        });
        if (e.Code === 'AccessDenied' || e.$metadata?.httpStatusCode === 403) {
            const err = new Error(
                `S3 AccessDenied for ListObjects on bucket "${BUCKET}" and prefix "${prefix}"`,
            );
            err.code = 'AccessDenied';
            throw err;
        }
        throw e;
    }
}

export async function listPrefixes(prefix = '') {
    const prefixes = [];
    let continuationToken;
    try {
        do {
            const cmd = new ListObjectsV2Command({
                Bucket: BUCKET,
                Prefix: prefix,
                Delimiter: '/',
                MaxKeys: 1000,
                ...(continuationToken
                    ? { ContinuationToken: continuationToken }
                    : {}),
            });
            const data = await s3.send(cmd);
            for (const item of data.CommonPrefixes || []) {
                if (item?.Prefix) {
                    prefixes.push(item.Prefix);
                }
            }
            continuationToken = data.IsTruncated
                ? data.NextContinuationToken || null
                : null;
        } while (continuationToken);
        return prefixes;
    } catch (e) {
        console.error('listPrefixes ERROR', {
            code: e.Code || e.name,
            status: e.$metadata?.httpStatusCode,
            prefix,
        });
        if (e.Code === 'NoSuchKey' || e.$metadata?.httpStatusCode === 404) {
            return [];
        }
        if (e.Code === 'AccessDenied' || e.$metadata?.httpStatusCode === 403) {
            throw new Error(
                `S3 AccessDenied: check bucket IAM/policy for bucket "${BUCKET}"`,
            );
        }
        throw e;
    }
}

function normalizeEtag(value) {
    const etag = String(value || '').trim();
    if (!etag) {
        return null;
    }
    return etag.replace(/^"+|"+$/g, '') || null;
}

function formatQuotedEtag(value) {
    const clean = normalizeEtag(value);
    return clean ? `"${clean}"` : '';
}

function normalizeMetaKey(key) {
    return String(key || '')
        .trim()
        .replace(/^\/+/, '');
}

function normalizeMetadataMap(rawMetadata) {
    const out = {};
    if (!rawMetadata || typeof rawMetadata !== 'object') {
        return out;
    }
    for (const [k, v] of Object.entries(rawMetadata)) {
        if (v === undefined || v === null) {
            continue;
        }
        const key = String(k).trim().toLowerCase();
        if (!key) {
            continue;
        }
        out[key] = String(v);
    }
    return out;
}

function buildObjectMetadata({ metadata = null, uid = null } = {}) {
    const merged = normalizeMetadataMap(metadata);
    const cleanUid = String(uid || '').trim();
    if (cleanUid) {
        merged['gallery-uid'] = cleanUid;
    }
    return Object.keys(merged).length > 0 ? merged : undefined;
}

function encodeRfc3986(value) {
    return encodeURIComponent(String(value || '')).replace(
        /[!'()*]/g,
        (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
    );
}

function toCopySource(key) {
    const normalized = normalizeMetaKey(key);
    return `${BUCKET}/${normalized
        .split('/')
        .map((part) => encodeRfc3986(part))
        .join('/')}`;
}

export function buildAttachmentContentDisposition(
    downloadFilename,
    fallbackKey = 'download',
) {
    const raw = String(downloadFilename || '').replace(/\\/g, '/');
    const base = path.posix.basename(raw);
    let cleaned = '';
    for (let i = 0; i < base.length; i += 1) {
        const code = base.charCodeAt(i);
        if (
            code === 0 ||
            code === 0x200e ||
            code === 0x200f ||
            (code >= 0x202a && code <= 0x202e) ||
            (code >= 0x2066 && code <= 0x2069)
        ) {
            continue;
        }
        if (
            code < 0x20 ||
            code === 0x7f ||
            (code >= 0x80 && code <= 0x9f) ||
            base[i] === '"' ||
            base[i] === '\\' ||
            base[i] === ';'
        ) {
            cleaned += '_';
        } else {
            cleaned += base[i];
        }
    }
    const safeName =
        cleaned.replace(/\s+/g, ' ').trim().slice(0, 180) ||
        path.posix
            .basename(String(fallbackKey || 'download'))
            .replace(/[^A-Za-z0-9._-]/g, '_') ||
        'download';
    const asciiFallback =
        safeName
            .replace(/[^\x20-\x7e]/g, '_')
            .replace(/["\\;]/g, '_')
            .trim() || 'download';
    const rfc5987 = encodeRfc3986(safeName);
    return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${rfc5987}`;
}

export async function headObjectMeta(key, opts = {}) {
    const {
        silentNotFound = false,
        throwOnNotFound = false,
        signal = null,
        client = s3,
    } = opts;
    const normalizedKey = normalizeMetaKey(key);
    if (!normalizedKey) {
        const err = new Error('S3 key is required');
        err.code = 'InvalidKey';
        throw err;
    }

    try {
        const data = await client.send(
            new HeadObjectCommand({
                Bucket: BUCKET,
                Key: normalizedKey,
            }),
            signal ? { abortSignal: signal } : undefined,
        );
        const metadata = normalizeMetadataMap(data?.Metadata);
        return {
            exists: true,
            key: normalizedKey,
            etag: normalizeEtag(data?.ETag),
            size: Number(data?.ContentLength) || 0,
            contentType: data?.ContentType || null,
            cacheControl: data?.CacheControl || null,
            lastModified: data?.LastModified || null,
            metadata,
            uid: metadata['gallery-uid'] || null,
        };
    } catch (e) {
        if (
            e.Code === 'NotFound' ||
            e.Code === 'NoSuchKey' ||
            e.name === 'NotFound' ||
            e.name === 'NoSuchKey' ||
            e.$metadata?.httpStatusCode === 404
        ) {
            if (throwOnNotFound) {
                if (!silentNotFound) {
                    console.error('HeadObject failed for', normalizedKey, {
                        code: e.Code || e.name,
                        status: e.$metadata?.httpStatusCode,
                    });
                }
                const err = new Error('S3: object not found');
                err.code = 'NoSuchKey';
                throw err;
            }
            return {
                exists: false,
                key: normalizedKey,
                etag: null,
                size: 0,
                contentType: null,
                cacheControl: null,
                lastModified: null,
                metadata: {},
                uid: null,
            };
        }
        if (e.Code === 'AccessDenied' || e.$metadata?.httpStatusCode === 403) {
            const err = new Error('S3: access denied to object');
            err.code = 'AccessDenied';
            throw err;
        }
        throw e;
    }
}

export async function createMultipartUpload(key, contentType, options = {}) {
    const normalizedKey = normalizeMetaKey(key);
    if (!normalizedKey) {
        const err = new Error('S3 key is required');
        err.code = 'InvalidKey';
        throw err;
    }
    const {
        uid: rawUid = null,
        cacheControl = null,
        metadata: extraMetadata = null,
        signal = null,
        client = s3,
    } = options;
    const uid = String(rawUid || crypto.randomUUID()).trim();
    const ct = resolveContentType(normalizedKey, contentType);
    const metadata = buildObjectMetadata({ metadata: extraMetadata, uid });

    const data = await client.send(
        new CreateMultipartUploadCommand({
            Bucket: BUCKET,
            Key: normalizedKey,
            ContentType: ct,
            ...(cacheControl ? { CacheControl: cacheControl } : {}),
            Metadata: metadata,
        }),
        signal ? { abortSignal: signal } : undefined,
    );

    if (!data?.UploadId) {
        throw new Error('S3 CreateMultipartUpload returned empty UploadId');
    }

    return {
        uploadId: data.UploadId,
        uid,
        key: normalizedKey,
    };
}

export async function uploadPartToS3({
    key,
    uploadId,
    partNumber,
    body,
    contentLength,
    signal = null,
    client = streamS3,
}) {
    const normalizedKey = normalizeMetaKey(key);
    const num = Number(partNumber);
    const len = Number(contentLength);

    if (!normalizedKey) {
        throw new Error('S3 key is required for uploadPartToS3');
    }
    if (!uploadId) {
        throw new Error('uploadId is required for uploadPartToS3');
    }
    if (!Number.isInteger(num) || num < 1 || num > S3_MAX_PARTS) {
        throw new Error(`Invalid partNumber: ${partNumber}`);
    }
    if (!Number.isFinite(len) || len < 0) {
        throw new Error(`Invalid contentLength: ${contentLength}`);
    }

    const data = await client.send(
        new UploadPartCommand({
            Bucket: BUCKET,
            Key: normalizedKey,
            UploadId: uploadId,
            PartNumber: num,
            Body: body,
            ContentLength: len,
        }),
        signal ? { abortSignal: signal } : undefined,
    );

    const etag = normalizeEtag(data?.ETag);
    if (!etag) {
        throw new Error(
            `S3 UploadPart returned empty ETag for part ${num} of ${normalizedKey}`,
        );
    }

    return {
        etag,
        partNumber: num,
    };
}

export async function completeMultipartUpload({
    key,
    uploadId,
    parts,
    signal = null,
    client = completeS3,
}) {
    const normalizedKey = normalizeMetaKey(key);
    if (!normalizedKey || !uploadId) {
        throw new Error(
            'Both key and uploadId are required for completeMultipartUpload',
        );
    }
    if (!Array.isArray(parts) || parts.length === 0) {
        throw new Error('parts array must be non-empty');
    }

    const sortedParts = parts
        .map((part) => {
            const partNum = Number(part?.PartNumber ?? part?.partNumber);
            const rawEtag = part?.ETag ?? part?.etag;
            const quotedEtag = formatQuotedEtag(rawEtag);
            if (!Number.isInteger(partNum) || partNum < 1 || !quotedEtag) {
                throw new Error(
                    `Invalid multipart entry: ${JSON.stringify(part)}`,
                );
            }
            return {
                PartNumber: partNum,
                ETag: quotedEtag,
            };
        })
        .sort((a, b) => a.PartNumber - b.PartNumber);

    const data = await client.send(
        new CompleteMultipartUploadCommand({
            Bucket: BUCKET,
            Key: normalizedKey,
            UploadId: uploadId,
            MultipartUpload: {
                Parts: sortedParts,
            },
        }),
        signal ? { abortSignal: signal } : undefined,
    );

    return {
        etag: normalizeEtag(data?.ETag),
        key: normalizedKey,
    };
}

export async function abortMultipartUpload({
    key,
    uploadId,
    signal = null,
    client = s3,
}) {
    const normalizedKey = normalizeMetaKey(key);
    if (!normalizedKey || !uploadId) {
        return;
    }
    try {
        await client.send(
            new AbortMultipartUploadCommand({
                Bucket: BUCKET,
                Key: normalizedKey,
                UploadId: uploadId,
            }),
            signal ? { abortSignal: signal } : undefined,
        );
    } catch (e) {
        if (
            e.Code === 'NoSuchUpload' ||
            e.name === 'NoSuchUpload' ||
            e.$metadata?.httpStatusCode === 404
        ) {
            return;
        }
        throw e;
    }
}

export async function listMultipartParts({
    key,
    uploadId,
    signal = null,
    client = s3,
}) {
    const normalizedKey = normalizeMetaKey(key);
    if (!normalizedKey || !uploadId) {
        throw new Error(
            'Both key and uploadId are required for listMultipartParts',
        );
    }

    const parts = [];
    let partNumberMarker;
    do {
        const data = await client.send(
            new ListPartsCommand({
                Bucket: BUCKET,
                Key: normalizedKey,
                UploadId: uploadId,
                ...(partNumberMarker !== undefined
                    ? { PartNumberMarker: String(partNumberMarker) }
                    : {}),
            }),
            signal ? { abortSignal: signal } : undefined,
        );
        for (const item of data?.Parts || []) {
            parts.push({
                partNumber: Number(item.PartNumber),
                etag: normalizeEtag(item.ETag),
                size: Number(item.Size) || 0,
            });
        }
        partNumberMarker = data?.IsTruncated
            ? data.NextPartNumberMarker
            : undefined;
    } while (partNumberMarker !== undefined);

    parts.sort((a, b) => a.partNumber - b.partNumber);
    return parts;
}

function choosePartSize(totalSize, preferredPartSize) {
    const minForLimit = Math.ceil(totalSize / S3_MAX_PARTS);
    return Math.max(preferredPartSize, minForLimit);
}

function createLinkedAbortController(parentSignal = null) {
    const controller = new AbortController();
    let onParentAbort = null;
    if (parentSignal) {
        if (parentSignal.aborted) {
            controller.abort(parentSignal.reason);
        } else {
            onParentAbort = () => controller.abort(parentSignal.reason);
            parentSignal.addEventListener('abort', onParentAbort, {
                once: true,
            });
        }
    }
    const cleanup = () => {
        if (parentSignal && onParentAbort) {
            parentSignal.removeEventListener('abort', onParentAbort);
            onParentAbort = null;
        }
    };
    return { controller, signal: controller.signal, cleanup };
}

async function runWithConcurrency(
    items,
    concurrency,
    workerFn,
    { abortController = null } = {},
) {
    if (!Array.isArray(items) || items.length === 0) {
        return [];
    }
    const results = new Array(items.length);
    let cursor = 0;
    let firstError = null;
    const workers = Math.min(Math.max(1, concurrency), items.length);

    const settled = await Promise.allSettled(
        Array.from({ length: workers }, async () => {
            while (true) {
                if (firstError || abortController?.signal?.aborted) {
                    return;
                }
                const idx = cursor;
                cursor += 1;
                if (idx >= items.length) {
                    return;
                }
                try {
                    results[idx] = await workerFn(items[idx], idx);
                } catch (err) {
                    if (!firstError) {
                        firstError = err;
                        abortController?.abort(err);
                    }
                    throw err;
                }
            }
        }),
    );

    if (firstError) {
        throw firstError;
    }
    const rejected = settled.find((item) => item.status === 'rejected');
    if (rejected) {
        throw rejected.reason;
    }

    return results;
}

export async function copyObjectInS3(sourceKey, destinationKey, options = {}) {
    const source = normalizeMetaKey(sourceKey);
    const destination = normalizeMetaKey(destinationKey);
    if (!source || !destination) {
        const err = new Error(
            'Both sourceKey and destinationKey are required for copy',
        );
        err.code = 'InvalidCopyKey';
        throw err;
    }

    const {
        signal = null,
        client = s3,
        singleCopyMaxBytes = SINGLE_COPY_MAX_BYTES,
        partSize: preferredCopyPartSize = COPY_PART_SIZE_BYTES,
        concurrency = COPY_PART_CONCURRENCY_DEFAULT,
    } = options;
    const requestedUid = String(options.uid || '').trim() || null;
    const requestedCacheControl =
        options.cacheControl !== undefined && options.cacheControl !== null
            ? String(options.cacheControl).trim() || null
            : null;

    let size =
        options.size !== undefined && options.size !== null
            ? Number(options.size)
            : null;
    let sourceHead = null;

    const ensureSourceHead = async () => {
        if (sourceHead) {
            return sourceHead;
        }
        sourceHead = await headObjectMeta(source, {
            signal,
            client,
            throwOnNotFound: true,
            silentNotFound: true,
        });
        return sourceHead;
    };

    if (!Number.isFinite(size) || size < 0) {
        const head = await ensureSourceHead();
        size = head.size;
    }

    if (size <= singleCopyMaxBytes) {
        if (requestedUid || requestedCacheControl) {
            const head = await ensureSourceHead();
            const needsUidReplace = Boolean(
                requestedUid && head.uid !== requestedUid,
            );
            const needsCacheControlReplace = Boolean(
                requestedCacheControl &&
                    head.cacheControl !== requestedCacheControl,
            );
            if (needsUidReplace || needsCacheControlReplace) {
                const effectiveUid = requestedUid || head.uid || null;
                const effectiveCacheControl =
                    requestedCacheControl || head.cacheControl || null;
                const preservedMetadata = buildObjectMetadata({
                    metadata: head.metadata,
                    uid: effectiveUid,
                });
                const res = await client.send(
                    new CopyObjectCommand({
                        Bucket: BUCKET,
                        CopySource: toCopySource(source),
                        Key: destination,
                        MetadataDirective: 'REPLACE',
                        ContentType: resolveContentType(
                            destination,
                            head.contentType,
                        ),
                        ...(effectiveCacheControl
                            ? { CacheControl: effectiveCacheControl }
                            : {}),
                        ...(preservedMetadata
                            ? { Metadata: preservedMetadata }
                            : {}),
                    }),
                    signal ? { abortSignal: signal } : undefined,
                );
                return {
                    etag: normalizeEtag(res?.CopyObjectResult?.ETag),
                    size: head.size > 0 ? head.size : size,
                    uid: preservedMetadata?.['gallery-uid'] || null,
                    multipart: false,
                };
            }
        }

        const res = await client.send(
            new CopyObjectCommand({
                Bucket: BUCKET,
                CopySource: toCopySource(source),
                Key: destination,
                MetadataDirective: 'COPY',
            }),
            signal ? { abortSignal: signal } : undefined,
        );
        return {
            etag: normalizeEtag(res?.CopyObjectResult?.ETag),
            size,
            uid: sourceHead?.uid ?? null,
            multipart: false,
        };
    }

    // > 500 MiB (включая > 5 GiB): серверный multipart UploadPartCopy
    const head = await ensureSourceHead();
    const totalSize = head.size > 0 ? head.size : size;
    const preservedMetadata = buildObjectMetadata({
        metadata: head.metadata,
        uid: requestedUid || head.uid || null,
    });
    const preservedUid = preservedMetadata?.['gallery-uid'] || null;
    const effectiveCacheControl =
        requestedCacheControl || head.cacheControl || null;

    const createData = await client.send(
        new CreateMultipartUploadCommand({
            Bucket: BUCKET,
            Key: destination,
            ContentType: resolveContentType(destination, head.contentType),
            ...(effectiveCacheControl
                ? { CacheControl: effectiveCacheControl }
                : {}),
            ...(preservedMetadata ? { Metadata: preservedMetadata } : {}),
        }),
        signal ? { abortSignal: signal } : undefined,
    );

    const uploadId = createData?.UploadId;
    if (!uploadId) {
        throw new Error(
            'S3 CreateMultipartUpload returned empty UploadId during copyObjectInS3',
        );
    }

    const partSize = choosePartSize(totalSize, preferredCopyPartSize);
    const ranges = [];
    let offset = 0;
    let partNumber = 1;
    while (offset < totalSize) {
        const end = Math.min(totalSize - 1, offset + partSize - 1);
        ranges.push({ partNumber, start: offset, end });
        offset = end + 1;
        partNumber += 1;
    }

    const linkedAbort = createLinkedAbortController(signal);
    try {
        const copiedParts = await runWithConcurrency(
            ranges,
            concurrency,
            async (range) => {
                if (linkedAbort.signal.aborted) {
                    const abortErr = new Error('S3 copy aborted');
                    abortErr.name = 'AbortError';
                    throw abortErr;
                }
                const partRes = await client.send(
                    new UploadPartCopyCommand({
                        Bucket: BUCKET,
                        CopySource: toCopySource(source),
                        CopySourceRange: `bytes=${range.start}-${range.end}`,
                        Key: destination,
                        UploadId: uploadId,
                        PartNumber: range.partNumber,
                    }),
                    { abortSignal: linkedAbort.signal },
                );
                const etag = normalizeEtag(partRes?.CopyPartResult?.ETag);
                if (!etag) {
                    throw new Error(
                        `UploadPartCopy returned empty ETag for part ${range.partNumber}`,
                    );
                }
                return {
                    PartNumber: range.partNumber,
                    ETag: formatQuotedEtag(etag),
                };
            },
            { abortController: linkedAbort.controller },
        );

        const completed = await completeMultipartUpload({
            key: destination,
            uploadId,
            parts: copiedParts,
            signal,
            client: options.client || completeS3,
        });

        return {
            etag: completed.etag,
            size: totalSize,
            uid: preservedUid,
            multipart: true,
        };
    } catch (err) {
        await abortMultipartUpload({
            key: destination,
            uploadId,
            client,
        }).catch(() => {});
        throw err;
    } finally {
        linkedAbort.cleanup();
    }
}

export async function getSignedUrlForKey(key, expiresInSec = 300, opts = {}) {
    const {
        skipHead = false,
        silentNotFound = false,
        downloadFilename = null,
        contentDisposition = null,
    } = opts;

    if (!skipHead) {
        try {
            await s3.send(new HeadObjectCommand({ Bucket: BUCKET, Key: key }));
        } catch (e) {
            if (
                e.Code === 'NotFound' ||
                e.Code === 'NoSuchKey' ||
                e.$metadata?.httpStatusCode === 404
            ) {
                if (!silentNotFound) {
                    console.error('HeadObject failed for', key, {
                        code: e.Code || e.name,
                        status: e.$metadata?.httpStatusCode,
                    });
                }
                const err = new Error('S3: object not found');
                err.code = 'NoSuchKey';
                throw err;
            }
            console.error('HeadObject failed for', key, {
                code: e.Code || e.name,
                status: e.$metadata?.httpStatusCode,
            });
            if (
                e.Code === 'AccessDenied' ||
                e.$metadata?.httpStatusCode === 403
            ) {
                const err = new Error('S3: access denied to object');
                err.code = 'AccessDenied';
                throw err;
            }
            throw e;
        }
    }

    const responseContentDisposition =
        contentDisposition ||
        (downloadFilename
            ? buildAttachmentContentDisposition(downloadFilename, key)
            : null);

    const cmd = new GetObjectCommand({
        Bucket: BUCKET,
        Key: key,
        ...(responseContentDisposition
            ? { ResponseContentDisposition: responseContentDisposition }
            : {}),
    });
    return awsGetSignedUrl(s3, cmd, { expiresIn: expiresInSec });
}

function versionOffsetSec(version) {
    if (!version) {
        return 0;
    }
    const digest = crypto.createHash('sha1').update(String(version)).digest();
    return digest.readUInt32BE(0) % Math.floor(SIGNED_URL_WINDOW_SEC / 2);
}

/**
 * Подписанная ссылка, которая не меняется в пределах окна
 * S3_SIGNED_URL_WINDOW_SEC: браузер может её закэшировать. `version`
 * (обычно ETag preview) сдвигает дату подписи, поэтому после reorder или
 * замены файла с тем же ключом ссылка тоже меняется. Без запросов к S3.
 */
export async function getStableSignedUrl(key, version = '') {
    const windowMs = SIGNED_URL_WINDOW_SEC * 1000;
    const windowId = Math.floor(Date.now() / windowMs);
    if (
        windowId !== stableUrlCacheWindowId ||
        stableUrlCache.size >= STABLE_URL_CACHE_MAX
    ) {
        stableUrlCache.clear();
        stableUrlCacheWindowId = windowId;
    }

    const memoKey = `${key}|${version || ''}`;
    const cached = stableUrlCache.get(memoKey);
    if (cached) {
        return cached;
    }

    // дата подписи всегда в прошлом, ссылка действует минимум одно окно
    const signingDate = new Date(
        windowId * windowMs -
            (SIGNING_CLOCK_SKEW_SEC + versionOffsetSec(version)) * 1000,
    );
    const cmd = new GetObjectCommand({
        Bucket: BUCKET,
        Key: key,
        ...(RESPONSE_CACHE_CONTROL
            ? { ResponseCacheControl: RESPONSE_CACHE_CONTROL }
            : {}),
    });
    const url = await awsGetSignedUrl(s3, cmd, {
        expiresIn:
            Math.ceil(SIGNED_URL_WINDOW_SEC * 2.5) + SIGNING_CLOCK_SKEW_SEC,
        signingDate,
    });
    stableUrlCache.set(memoKey, url);
    return url;
}

export async function listAllObjects(prefix) {
    const objects = [];
    let continuationToken;
    do {
        const page = await listObjects(prefix, 1000, continuationToken);
        objects.push(...(page.Contents || []));
        continuationToken = page.IsTruncated
            ? page.NextContinuationToken || null
            : null;
    } while (continuationToken);
    return objects;
}

const CONTENT_TYPES = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.avif': 'image/avif',
    '.gif': 'image/gif',
    '.tif': 'image/tiff',
    '.tiff': 'image/tiff',
    '.heic': 'image/heic',
    '.heif': 'image/heif',
    '.hif': 'image/heif',
    '.dng': 'image/x-adobe-dng',
    // видео: строгий allowlist MIME-типов (никаких text/html или image/svg+xml)
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.mov': 'video/quicktime',
    '.webm': 'video/webm',
    '.mkv': 'video/x-matroska',
    '.3gp': 'video/3gpp',
    // остальные RAW камер отдаются как application/octet-stream (скачивание)
    '.json': 'application/json',
};

const STREAM_UPLOAD_MAX_ATTEMPTS = 3;
const STREAM_UPLOAD_BASE_BACKOFF_MS = 500;

export function resolveContentType(key, explicitContentType = null) {
    if (explicitContentType) {
        return explicitContentType;
    }
    const ext = path.extname(String(key || '')).toLowerCase();
    return CONTENT_TYPES[ext] || 'application/octet-stream';
}

export async function uploadToS3(buffer, key, contentType, opts = {}) {
    const {
        cacheControl = null,
        uid = null,
        metadata: extraMetadata = null,
        signal = null,
        client = s3,
    } = opts;
    const ct = resolveContentType(key, contentType);
    const metadata = buildObjectMetadata({ metadata: extraMetadata, uid });

    const cmd = new PutObjectCommand({
        Bucket: BUCKET,
        Key: key,
        Body: buffer,
        ContentType: ct,
        ...(cacheControl ? { CacheControl: cacheControl } : {}),
        ...(metadata ? { Metadata: metadata } : {}),
    });

    return client.send(cmd, signal ? { abortSignal: signal } : undefined);
}

function sleepWithAbort(delayMs, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted) {
            const abortErr = new Error('S3 transfer aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            const abortErr = new Error('S3 transfer aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
        };
        const timer = setTimeout(() => {
            if (signal) {
                signal.removeEventListener('abort', onAbort);
            }
            resolve();
        }, delayMs);
        if (signal) {
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });
}

/**
 * Вспомогательная потоковая загрузка с пересозданием ReadStream на каждый
 * повтор: fs.createReadStream нельзя перемотать при ретрае SDK.
 * Детерминированные 4xx ошибки (кроме 408/429) не повторяются.
 */
export async function uploadStreamWithRetry({
    createStream,
    send,
    maxAttempts = STREAM_UPLOAD_MAX_ATTEMPTS,
    baseBackoffMs = STREAM_UPLOAD_BASE_BACKOFF_MS,
    signal = null,
}) {
    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (signal?.aborted) {
            const abortErr = new Error('S3 transfer aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
        }
        const stream = createStream();
        try {
            return await send(stream);
        } catch (err) {
            lastErr = err;
            if (
                signal?.aborted ||
                !isRetryableS3Error(err) ||
                attempt >= maxAttempts
            ) {
                throw err;
            }
            const delayMs = baseBackoffMs * 2 ** (attempt - 1);
            await sleepWithAbort(delayMs, signal);
        } finally {
            if (stream && typeof stream.destroy === 'function') {
                stream.destroy();
            }
        }
    }
    throw lastErr;
}

/** Потоковая загрузка файла с диска в S3 без буферизации в RAM. */
export async function uploadFileToS3(filePath, key, contentType, opts = {}) {
    const {
        cacheControl = null,
        uid = null,
        metadata: extraMetadata = null,
        maxAttempts = STREAM_UPLOAD_MAX_ATTEMPTS,
        baseBackoffMs = STREAM_UPLOAD_BASE_BACKOFF_MS,
        signal = null,
        client = streamS3,
    } = opts;
    const stat = await fsPromises.stat(filePath);
    const ct = resolveContentType(key, contentType);
    const metadata = buildObjectMetadata({ metadata: extraMetadata, uid });

    return uploadStreamWithRetry({
        maxAttempts,
        baseBackoffMs,
        signal,
        createStream: () => fs.createReadStream(filePath),
        send: (bodyStream) =>
            client.send(
                new PutObjectCommand({
                    Bucket: BUCKET,
                    Key: key,
                    Body: bodyStream,
                    ContentLength: stat.size,
                    ContentType: ct,
                    ...(cacheControl ? { CacheControl: cacheControl } : {}),
                    ...(metadata ? { Metadata: metadata } : {}),
                }),
                signal ? { abortSignal: signal } : undefined,
            ),
    });
}

/**
 * Потоковая загрузка файла с диска в S3 с автоматическим переходом на S3 Multipart
 * для файлов > 64 MiB (16 MiB части до 4 GiB, 32 MiB части свыше 4 GiB).
 * Всегда прикрепляет x-amz-meta-gallery-uid.
 */
export async function uploadFileToS3Multipart(
    filePath,
    key,
    contentType,
    options = {},
) {
    const {
        cacheControl = null,
        uid: rawUid = null,
        metadata: extraMetadata = null,
        maxAttempts = STREAM_UPLOAD_MAX_ATTEMPTS,
        baseBackoffMs = STREAM_UPLOAD_BASE_BACKOFF_MS,
        signal = null,
        multipartThresholdBytes = MULTIPART_UPLOAD_THRESHOLD_BYTES,
        partSize: explicitPartSize = null,
        concurrency = MULTIPART_UPLOAD_CONCURRENCY_DEFAULT,
        client = s3,
        streamClient = streamS3,
    } = options;

    const normalizedKey = normalizeMetaKey(key);
    const uid = String(rawUid || crypto.randomUUID()).trim();
    const stat = await fsPromises.stat(filePath);

    if (stat.size <= multipartThresholdBytes) {
        const res = await uploadFileToS3(filePath, normalizedKey, contentType, {
            cacheControl,
            uid,
            metadata: extraMetadata,
            maxAttempts,
            baseBackoffMs,
            signal,
            client: streamClient,
        });
        return {
            etag: normalizeEtag(res?.ETag),
            uid,
            multipart: false,
        };
    }

    const defaultPartSize =
        stat.size > MULTIPART_LARGE_FILE_THRESHOLD_BYTES
            ? MULTIPART_PART_SIZE_LARGE_BYTES
            : MULTIPART_PART_SIZE_DEFAULT_BYTES;
    const partSize = choosePartSize(
        stat.size,
        explicitPartSize && explicitPartSize > 0
            ? explicitPartSize
            : defaultPartSize,
    );

    const { uploadId } = await createMultipartUpload(
        normalizedKey,
        contentType,
        {
            uid,
            cacheControl,
            metadata: extraMetadata,
            signal,
            client,
        },
    );

    const partSpecs = [];
    let offset = 0;
    let partNumber = 1;
    while (offset < stat.size) {
        const end = Math.min(stat.size - 1, offset + partSize - 1);
        partSpecs.push({
            partNumber,
            start: offset,
            end,
            contentLength: end - offset + 1,
        });
        offset = end + 1;
        partNumber += 1;
    }

    const uploadConcurrency =
        Number.isInteger(Number(concurrency)) && Number(concurrency) > 0
            ? Math.min(Number(concurrency), 6)
            : MULTIPART_UPLOAD_CONCURRENCY_DEFAULT;
    const linkedAbort = createLinkedAbortController(signal);

    try {
        const parts = await runWithConcurrency(
            partSpecs,
            uploadConcurrency,
            async (spec) => {
                const partRes = await uploadStreamWithRetry({
                    maxAttempts,
                    baseBackoffMs,
                    signal: linkedAbort.signal,
                    createStream: () =>
                        fs.createReadStream(filePath, {
                            start: spec.start,
                            end: spec.end,
                        }),
                    send: (bodyStream) =>
                        uploadPartToS3({
                            key: normalizedKey,
                            uploadId,
                            partNumber: spec.partNumber,
                            body: bodyStream,
                            contentLength: spec.contentLength,
                            signal: linkedAbort.signal,
                            client: streamClient,
                        }),
                });
                return {
                    PartNumber: spec.partNumber,
                    ETag: formatQuotedEtag(partRes.etag),
                };
            },
            { abortController: linkedAbort.controller },
        );

        const completed = await completeMultipartUpload({
            key: normalizedKey,
            uploadId,
            parts,
            signal,
            client: options.client || completeS3,
        });

        return {
            etag: completed.etag,
            uid,
            multipart: true,
        };
    } catch (err) {
        await abortMultipartUpload({
            key: normalizedKey,
            uploadId,
            client,
        }).catch(() => {});
        throw err;
    } finally {
        linkedAbort.cleanup();
    }
}

/**
 * Потоковое скачивание объекта S3 на диск без буферизации в RAM,
 * с повторами при временных обрывах потока/сети и очисткой неполного файла.
 */
export async function downloadS3ToFile(key, destPath, opts = {}) {
    const {
        signal = null,
        client = s3,
        maxAttempts = STREAM_UPLOAD_MAX_ATTEMPTS,
        baseBackoffMs = STREAM_UPLOAD_BASE_BACKOFF_MS,
    } = opts;

    let lastErr = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (signal?.aborted) {
            const abortErr = new Error('S3 transfer aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
        }

        if (attempt > 1) {
            await fsPromises.unlink(destPath).catch(() => {});
        }

        let bodyStream = null;
        try {
            const cmd = new GetObjectCommand({
                Bucket: BUCKET,
                Key: key,
            });
            const data = await client.send(
                cmd,
                signal ? { abortSignal: signal } : undefined,
            );
            if (!data?.Body) {
                throw new Error(`Empty S3 body for key "${key}"`);
            }
            bodyStream = data.Body;

            const writeStream = fs.createWriteStream(destPath, {
                mode: 0o600,
            });
            if (signal) {
                await pipeline(bodyStream, writeStream, { signal });
            } else {
                await pipeline(bodyStream, writeStream);
            }

            const stat = await fsPromises.stat(destPath);
            return { size: stat.size, etag: normalizeEtag(data?.ETag) };
        } catch (err) {
            lastErr = err;
            if (bodyStream && typeof bodyStream.destroy === 'function') {
                bodyStream.destroy();
            }
            await fsPromises.unlink(destPath).catch(() => {});

            if (
                signal?.aborted ||
                !isRetryableS3Error(err) ||
                attempt >= maxAttempts
            ) {
                throw err;
            }
            const delayMs = baseBackoffMs * 2 ** (attempt - 1);
            await sleepWithAbort(delayMs, signal);
        }
    }
    throw lastErr;
}

export async function getObjectBufferFromS3(key, opts = {}) {
    const { signal = null, maxBytes = null, client = s3 } = opts;
    const limit =
        Number.isSafeInteger(Number(maxBytes)) && Number(maxBytes) > 0
            ? Number(maxBytes)
            : null;
    const cmd = new GetObjectCommand({
        Bucket: BUCKET,
        Key: key,
    });
    const data = await client.send(
        cmd,
        signal ? { abortSignal: signal } : undefined,
    );
    if (!data?.Body) {
        return Buffer.alloc(0);
    }

    if (
        limit !== null &&
        Number.isFinite(Number(data.ContentLength)) &&
        Number(data.ContentLength) > limit
    ) {
        if (typeof data.Body.destroy === 'function') {
            data.Body.destroy();
        }
        const err = new Error(
            `S3 object "${key}" exceeds maxBytes limit (${limit})`,
        );
        err.code = 'ObjectTooLarge';
        throw err;
    }

    if (
        limit === null &&
        typeof data.Body.transformToByteArray === 'function'
    ) {
        const bytes = await data.Body.transformToByteArray();
        return Buffer.from(bytes);
    }

    const chunks = [];
    let total = 0;
    for await (const chunk of data.Body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.length;
        if (limit !== null && total > limit) {
            if (typeof data.Body.destroy === 'function') {
                data.Body.destroy();
            }
            const err = new Error(
                `S3 object "${key}" exceeds maxBytes limit (${limit})`,
            );
            err.code = 'ObjectTooLarge';
            throw err;
        }
        chunks.push(buf);
    }
    return Buffer.concat(chunks, total);
}

/**
 * Читает байтовый диапазон объекта S3 (`Range: bytes=startByte-endByte`)
 * с жёстким ограничением размера буфера `maxBytes`.
 * При HTTP 416 InvalidRange (пустой файл или диапазон за пределами EOF)
 * возвращает пустой Buffer без исключения.
 */
export async function getObjectRangeBufferFromS3(
    key,
    startByte,
    endByte,
    opts = {},
) {
    const normalizedKey = normalizeMetaKey(key);
    if (!normalizedKey) {
        const err = new Error('S3 key is required');
        err.code = 'InvalidKey';
        throw err;
    }

    if (
        typeof startByte !== 'number' ||
        typeof endByte !== 'number' ||
        !Number.isSafeInteger(startByte) ||
        startByte < 0 ||
        !Number.isSafeInteger(endByte) ||
        endByte < startByte
    ) {
        const err = new Error(
            `Invalid byte range: ${String(startByte)}-${String(endByte)}`,
        );
        err.code = 'InvalidRange';
        throw err;
    }
    const start = startByte;
    const end = endByte;

    const { signal = null, maxBytes = null, client = s3 } = opts;
    const requestedBytes = end - start + 1;
    let explicitLimit = null;
    if (maxBytes !== undefined && maxBytes !== null) {
        if (
            typeof maxBytes !== 'number' ||
            !Number.isSafeInteger(maxBytes) ||
            maxBytes <= 0
        ) {
            const err = new Error(
                `Invalid maxBytes limit: ${String(maxBytes)}`,
            );
            err.code = 'InvalidMaxBytes';
            throw err;
        }
        explicitLimit = maxBytes;
    }
    if (explicitLimit !== null && requestedBytes > explicitLimit) {
        const err = new Error(
            `Requested S3 range for "${normalizedKey}" (${requestedBytes} bytes) exceeds maxBytes limit (${explicitLimit})`,
        );
        err.code = 'ObjectTooLarge';
        throw err;
    }
    const limit = explicitLimit !== null ? explicitLimit : requestedBytes;

    let data;
    try {
        const cmd = new GetObjectCommand({
            Bucket: BUCKET,
            Key: normalizedKey,
            Range: `bytes=${start}-${end}`,
        });
        data = await client.send(
            cmd,
            signal ? { abortSignal: signal } : undefined,
        );
    } catch (err) {
        const status = Number(
            err?.$metadata?.httpStatusCode ?? err?.statusCode ?? err?.status,
        );
        const code = String(err?.Code || err?.code || err?.name || '');
        if (status === 416 || code === 'InvalidRange') {
            return Buffer.alloc(0);
        }
        throw err;
    }

    if (!data?.Body) {
        return Buffer.alloc(0);
    }

    const destroyBody = () => {
        if (typeof data.Body.destroy === 'function') {
            try {
                data.Body.destroy();
            } catch {
                // ignore stream destroy errors
            }
        }
    };

    if (
        Number.isFinite(Number(data.ContentLength)) &&
        Number(data.ContentLength) > limit
    ) {
        destroyBody();
        const err = new Error(
            `S3 range response for "${normalizedKey}" exceeds maxBytes limit (${limit})`,
        );
        err.code = 'ObjectTooLarge';
        throw err;
    }

    if (signal?.aborted) {
        destroyBody();
        const abortErr = new Error('S3 range transfer aborted');
        abortErr.name = 'AbortError';
        throw abortErr;
    }

    const onAbort = () => {
        destroyBody();
    };
    if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
    }

    const chunks = [];
    let total = 0;
    try {
        for await (const chunk of data.Body) {
            if (signal?.aborted) {
                destroyBody();
                const abortErr = new Error('S3 range transfer aborted');
                abortErr.name = 'AbortError';
                throw abortErr;
            }
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            total += buf.length;
            if (total > limit) {
                destroyBody();
                const err = new Error(
                    `S3 range response for "${normalizedKey}" exceeds maxBytes limit (${limit})`,
                );
                err.code = 'ObjectTooLarge';
                throw err;
            }
            chunks.push(buf);
        }
        if (signal?.aborted) {
            destroyBody();
            const abortErr = new Error('S3 range transfer aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
        }
        return Buffer.concat(chunks, total);
    } catch (err) {
        destroyBody();
        if (signal?.aborted && err?.name !== 'AbortError') {
            const abortErr = new Error('S3 range transfer aborted');
            abortErr.name = 'AbortError';
            throw abortErr;
        }
        throw err;
    } finally {
        if (signal) {
            signal.removeEventListener('abort', onAbort);
        }
    }
}

export async function deleteFromS3(key) {
    const cleanKey = String(key || '').trim();
    if (!cleanKey) {
        return;
    }

    const cmd = new DeleteObjectCommand({
        Bucket: BUCKET,
        Key: cleanKey,
    });
    await s3.send(cmd);
}

export default s3;
