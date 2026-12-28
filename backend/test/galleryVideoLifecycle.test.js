import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import {
    buildTargetKeyForVariant,
    extractVariantFromKey,
    isValidCardPreviewKey,
    isValidUploadStatusKey,
    makeNumericName,
    sanitizeUploadErrorMessage,
} from '../routes/galleryEdit.js';
import {
    buildSoftDeletedBase,
    parseSoftDeleteBase,
} from '../utils/deletionMarker.js';
import {
    dueDeleteGroupsFromPreviewObjects,
    isFileObject,
} from '../workers/softDeleteSweeper.js';
import {
    resolveContentType,
    uploadStreamWithRetry,
} from '../utils/s3Client.js';
import {
    VIDEO_SIZES,
    buildMediaIndexEntries,
    getFolderPreviews,
} from '../utils/folderListing.js';
import { setPreviewCache, clearPreviewCache } from '../utils/s3Cache.js';

test('makeNumericName is strictly monotonic even across backward clock jumps', () => {
    const fakeReq = { app: { locals: {} } };
    const n1 = BigInt(makeNumericName(fakeReq, 1_700_000_000_000));
    const n2 = BigInt(makeNumericName(fakeReq, 1_700_000_000_000));
    // Simulate NTP backward jump
    const n3 = BigInt(makeNumericName(fakeReq, 1_699_999_999_500));
    assert.ok(n2 > n1);
    assert.ok(n3 > n2);

    // Exceed 1000 calls within the same ms -> rolls into next ms cleanly
    let prev = n3;
    for (let i = 0; i < 1005; i += 1) {
        const next = BigInt(makeNumericName(fakeReq, 1_700_000_000_000));
        assert.ok(next > prev);
        prev = next;
    }
});

test('isValidUploadStatusKey & isValidCardPreviewKey enforce strict formats', () => {
    assert.equal(
        isValidUploadStatusKey('processing/2025/trip/video_1735000000001.json'),
        true,
    );
    assert.equal(
        isValidUploadStatusKey('processing/2025/trip/1735000000001.json'),
        true,
    );
    assert.equal(
        isValidUploadStatusKey('processing/reorder/2025/trip/123.json'),
        false,
    );
    assert.equal(
        isValidUploadStatusKey('processing/2025/trip/../secret.json'),
        false,
    );
    assert.equal(
        isValidUploadStatusKey('original_video/2025/trip/1.mp4'),
        false,
    );

    assert.equal(isValidCardPreviewKey(null), true);
    assert.equal(
        isValidCardPreviewKey('preview/2025/trip/video_123.webp'),
        true,
    );
    assert.equal(
        isValidCardPreviewKey('preview/2025/trip/../../etc/passwd'),
        false,
    );
    assert.equal(isValidCardPreviewKey('preview/2025/trip/evil.html'), false);
    assert.equal(
        isValidCardPreviewKey('original_photo/2025/trip/1.jpg'),
        false,
    );
});

test('sanitizeUploadErrorMessage hides raw S3/ffmpeg internals', () => {
    const raw = new Error(
        'S3 AccessDenied on bucket "my-secret-bucket" key processing/source/2025/trip/video_1.mov',
    );
    const safe = sanitizeUploadErrorMessage(raw);
    assert.equal(safe.includes('my-secret-bucket'), false);
    assert.equal(safe.includes('processing/source'), false);

    // English internal error containing "size" must NOT leak verbatim
    const chunkErr = sanitizeUploadErrorMessage(
        new Error('InvalidChunkSizeError on bucket "private-bucket" at /tmp/x'),
    );
    assert.equal(chunkErr, 'Не удалось обработать файл');

    // Safe localized size/empty validation messages (including cover messages) ARE preserved
    const localizedSize = sanitizeUploadErrorMessage(
        new Error('Видео слишком большое. Максимум 500 МБ'),
    );
    assert.equal(localizedSize, 'Видео слишком большое. Максимум 500 МБ');
    assert.equal(
        sanitizeUploadErrorMessage(new Error('Файл пустой')),
        'Файл пустой',
    );
    assert.equal(
        sanitizeUploadErrorMessage(new Error('Файл обложки пустой')),
        'Файл обложки пустой',
    );
    assert.equal(
        sanitizeUploadErrorMessage(
            new Error('Обложка слишком большая. Максимум 100 МБ'),
        ),
        'Обложка слишком большая. Максимум 100 МБ',
    );
    assert.equal(
        sanitizeUploadErrorMessage(new Error('Custom cover corrupted')),
        'Неподдерживаемый или повреждённый файл обложки',
    );
    // Corrupted cover throwing sharp "Input file contains unsupported image format"
    // must NEVER be mislabeled as "видеофайл"
    assert.equal(
        sanitizeUploadErrorMessage(
            new Error('Input file contains unsupported image format'),
            { kind: 'cover' },
        ),
        'Неподдерживаемый или повреждённый файл обложки',
    );
    // Unsupported photo must NOT be mislabeled as "видеофайл"
    assert.equal(
        sanitizeUploadErrorMessage(new Error('Unsupported file type'), {
            kind: 'photo',
        }),
        'Неподдерживаемый или повреждённый файл изображения',
    );

    const durErr = sanitizeUploadErrorMessage(
        new Error('Video duration exceeds limit (2500s > 1200s)'),
    );
    assert.match(durErr, /длительность/i);
});

test('original_video/ & legacy video_1440/video_720 full lifecycle: upload -> reorder -> soft-delete -> restore -> sweep', () => {
    assert.deepEqual(VIDEO_SIZES, [1440, 1080, 720]);

    const folder = '2025/trip';
    const keys = [
        `preview/${folder}/video_1001.webp`,
        `video_1440/${folder}/1001.mp4`,
        `video_1080/${folder}/1001.mp4`,
        `video_720/${folder}/1001.mp4`,
        `original_video/${folder}/1001.mov`,
    ];

    // 1. All variants (including legacy video_1440 and video_720) group under "video_1001"
    const variants = keys.map((k) => extractVariantFromKey(k, folder));
    assert.ok(variants.every((v) => v && v.groupBase === 'video_1001'));
    assert.equal(variants[4].type, 'original_video');

    // 2. Reorder to position 3 ("video_3")
    const reorderedKeys = variants.map((v) =>
        buildTargetKeyForVariant(v, folder, 'video_3'),
    );
    assert.deepEqual(reorderedKeys, [
        `preview/${folder}/video_3.webp`,
        `video_1440/${folder}/3.mp4`,
        `video_1080/${folder}/3.mp4`,
        `video_720/${folder}/3.mp4`,
        `original_video/${folder}/3.mov`,
    ]);

    // 3. Soft-delete ("delete_video_3__deleteCreated_20250101")
    const createdAt = new Date(Date.UTC(2025, 0, 1));
    const softBase = buildSoftDeletedBase('video_3', { createdAt });
    assert.equal(softBase, 'delete_video_3__deleteCreated_20250101');

    const reorderedVariants = reorderedKeys.map((k) =>
        extractVariantFromKey(k, folder),
    );
    const softDeletedKeys = reorderedVariants.map((v) =>
        buildTargetKeyForVariant(v, folder, softBase),
    );
    assert.deepEqual(softDeletedKeys, [
        `preview/${folder}/${softBase}.webp`,
        `video_1440/${folder}/${softBase}.mp4`,
        `video_1080/${folder}/${softBase}.mp4`,
        `video_720/${folder}/${softBase}.mp4`,
        `original_video/${folder}/${softBase}.mov`,
    ]);

    // 4. Restore back to "video_3"
    const softVariants = softDeletedKeys.map((k) =>
        extractVariantFromKey(k, folder),
    );
    assert.ok(softVariants.every((v) => v && v.groupBase === softBase));
    const meta = parseSoftDeleteBase(softBase);
    assert.equal(meta.originalBase, 'video_3');
    const restoredKeys = softVariants.map((v) =>
        buildTargetKeyForVariant(v, folder, meta.originalBase),
    );
    assert.deepEqual(restoredKeys, reorderedKeys);

    // 5. Sweeper detects expired preview AND matches legacy video_* & original_video/ extensions
    const due = dueDeleteGroupsFromPreviewObjects(
        [{ Key: softDeletedKeys[0] }],
        new Date(Date.UTC(2025, 3, 1)),
    );
    assert.equal(due.get(folder)?.has(softBase), true);

    for (const dir of ['video_1440', 'video_1080', 'video_720']) {
        const videoKey = `${dir}/${folder}/${softBase}.mp4`;
        assert.equal(
            isFileObject({ Key: videoKey }, `${dir}/${folder}/`),
            true,
            `Sweeper must recognize legacy ${dir}/ files`,
        );
    }

    for (const ext of ['.mov', '.mp4', '.m4v', '.webm', '.mkv', '.3gp']) {
        const origKey = `original_video/${folder}/${softBase}${ext}`;
        assert.equal(
            isFileObject({ Key: origKey }, `original_video/${folder}/`),
            true,
            `Sweeper must recognize ${ext} in original_video/`,
        );
    }
});

test('uploadStreamWithRetry creates fresh stream per attempt and destroys streams in finally', async () => {
    const createdStreams = [];
    let attempts = 0;

    const result = await uploadStreamWithRetry({
        maxAttempts: 3,
        baseBackoffMs: 1,
        createStream: () => {
            const s = Readable.from(['chunk']);
            createdStreams.push(s);
            return s;
        },
        send: async (stream) => {
            attempts += 1;
            assert.equal(stream, createdStreams[attempts - 1]);
            if (attempts < 3) {
                throw new Error('transient S3 error');
            }
            return { ETag: '"ok"' };
        },
    });

    assert.deepEqual(result, { ETag: '"ok"' });
    assert.equal(attempts, 3);
    assert.equal(createdStreams.length, 3);
    assert.ok(createdStreams.every((s) => s.destroyed));
});

test('resolveContentType uses strict safe MIME types for video and fallback', () => {
    assert.equal(
        resolveContentType('original_video/2025/a/1.mov'),
        'video/quicktime',
    );
    assert.equal(resolveContentType('video_1080/2025/a/1.mp4'), 'video/mp4');
    assert.equal(
        resolveContentType('original_video/2025/a/1.webm'),
        'video/webm',
    );
    assert.equal(
        resolveContentType('original_video/2025/a/1.mkv'),
        'video/x-matroska',
    );
    assert.equal(
        resolveContentType('weird/file.html'),
        'application/octet-stream',
    );
    assert.equal(
        resolveContentType('weird/file.svg'),
        'application/octet-stream',
    );
});

test('buildMediaIndexEntries indexes new single-1080p, legacy video_1440/video_720, and soft-deleted videos', () => {
    const folderPath = '2025/trip';
    const softBase = 'delete_video_3__deleteCreated_20250101';
    const entries = buildMediaIndexEntries({
        folderPath,
        previews: [
            { key: `preview/${folderPath}/video_1.webp`, etag: 'etag-v1' },
            { key: `preview/${folderPath}/video_4.webp`, etag: 'etag-v4' },
            { key: `preview/${folderPath}/video_5.webp`, etag: 'etag-v5' },
            { key: `preview/${folderPath}/${softBase}.webp`, etag: 'etag-v3' },
            { key: `preview/${folderPath}/2.webp`, etag: 'etag-p2' },
        ],
        originals: ['2.jpg'],
        originalVideos: ['1.mov', '4.mp4', '5.mov', `${softBase}.mov`],
        screenNamesBySize: [['2.webp'], ['2.webp'], []],
        videoNamesBySize: [
            ['1.mp4'],
            ['1.mp4', '4.mp4', `${softBase}.mp4`],
            ['1.mp4', '5.mp4', `${softBase}.mp4`],
        ],
    });

    // Pre-existing legacy video with 1440 + 1080 + 720
    assert.deepEqual(entries.video_1, {
        e: 'etag-v1',
        o: `original_video/${folderPath}/1.mov`,
        v: [1440, 1080, 720],
    });
    // New single-1080p video
    assert.deepEqual(entries.video_4, {
        e: 'etag-v4',
        o: `original_video/${folderPath}/4.mp4`,
        v: [1080],
    });
    // Legacy 720p-only video still plays cleanly
    assert.deepEqual(entries.video_5, {
        e: 'etag-v5',
        o: `original_video/${folderPath}/5.mov`,
        v: [720],
    });
    assert.deepEqual(entries[softBase], {
        e: 'etag-v3',
        o: `original_video/${folderPath}/${softBase}.mov`,
        v: [1080, 720],
    });
    assert.deepEqual(entries['2'], {
        e: 'etag-p2',
        o: `original_photo/${folderPath}/2.jpg`,
        s: [1280, 1920],
    });
});

test('getFolderPreviews serves cached empty array [] without hitting S3', async () => {
    const folder = '2099/emptytest';
    await setPreviewCache(folder, []);
    try {
        const items = await getFolderPreviews(folder);
        assert.deepEqual(items, []);
    } finally {
        await clearPreviewCache(folder);
    }
});

test('uploadStreamWithRetry aborts immediately when AbortSignal is triggered', async () => {
    const controller = new AbortController();
    let attempts = 0;

    await assert.rejects(
        () =>
            uploadStreamWithRetry({
                maxAttempts: 3,
                baseBackoffMs: 5000,
                signal: controller.signal,
                createStream: () => Readable.from(['chunk']),
                send: async () => {
                    attempts += 1;
                    controller.abort();
                    const err = new Error('aborted');
                    err.name = 'AbortError';
                    throw err;
                },
            }),
        (err) => err?.name === 'AbortError',
    );
    assert.equal(attempts, 1);
});
