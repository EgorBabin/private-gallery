import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import pool from '../db.js';
import { hasLocation } from '../utils/stripLocation.js';

import {
    ALLOWED_PLACE_ICONS,
    DEFAULT_PLACE_RADIUS_M,
    MAX_PLACE_RADIUS_M,
    MAX_SAVED_PLACES,
    MIN_PLACE_RADIUS_M,
    SAVED_PLACES_LOCK_KEY,
    createSavedPlace,
    deleteSavedPlace,
    getSavedPlaceById,
    listSavedPlaces,
    updateSavedPlace,
} from '../utils/placesStore.js';
import { getObjectRangeBufferFromS3 } from '../utils/s3Client.js';
import {
    ffprobePresignedS3Url,
    redactSignedUrlSecrets,
    verifyPresignedS3UrlOrigin,
} from '../utils/videoProcessor.js';
import {
    backfillMediaMetadata,
    batchSetMediaLocation,
    clearMediaLocation,
    getFolderMediaMetadataForReconcile,
    normalizeMediaCoordinates,
    renameMediaMetadataKeys,
    saveDimensions,
} from '../utils/mediaDimensions.js';
import { publishReconcileJobSingleFlight } from '../utils/jobQueue.js';
import {
    normalizeReconcileJob,
    processGalleryReconcileJob,
} from '../workers/galleryReconcileJobProcessor.js';
import { computeFastContentFingerprint } from '../utils/contentFingerprint.js';

// --- Helper: Synthetic JPEG/WebP with EXIF DateTimeOriginal, Make/Model & GPS ---

function toDmsRationals(absDeg) {
    const deg = Math.floor(absDeg);
    const minFloat = (absDeg - deg) * 60;
    const min = Math.floor(minFloat);
    const secScaled = Math.round((minFloat - min) * 60 * 10000);
    return [
        [deg, 1],
        [min, 1],
        [secScaled, 10000],
    ];
}

function buildRichExifTiff({
    lat = 55.7558,
    lon = 37.6173,
    make = 'Sony',
    model = 'ILCE-7M4',
    dateTimeOriginal = '2026:07:15 14:22:10',
} = {}) {
    const buf = Buffer.alloc(512);
    buf.write('II', 0, 'latin1');
    buf.writeUInt16LE(42, 2);
    const ifd0Off = 8;
    buf.writeUInt32LE(ifd0Off, 4);

    // IFD0: 4 entries (Make 0x010f, Model 0x0110, ExifIFD 0x8769, GPSIFD 0x8825)
    buf.writeUInt16LE(4, ifd0Off);
    const makeOff = 120;
    const modelOff = 150;
    const exifIfdOff = 180;
    const gpsIfdOff = 240;

    const makeStr = `${make}\0`;
    const modelStr = `${model}\0`;
    buf.write(makeStr, makeOff, 'latin1');
    buf.write(modelStr, modelOff, 'latin1');

    const writeEntry = (base, idx, tag, type, count, valOrOff, isAscii) => {
        const p = base + 2 + idx * 12;
        buf.writeUInt16LE(tag, p);
        buf.writeUInt16LE(type, p + 2);
        buf.writeUInt32LE(count, p + 4);
        if (isAscii) {
            buf.write(valOrOff, p + 8, 'latin1');
        } else {
            buf.writeUInt32LE(valOrOff, p + 8);
        }
    };

    writeEntry(
        ifd0Off,
        0,
        0x010f,
        2,
        makeStr.length,
        makeStr.length <= 4 ? makeStr : makeOff,
        makeStr.length <= 4,
    );
    writeEntry(
        ifd0Off,
        1,
        0x0110,
        2,
        modelStr.length,
        modelStr.length <= 4 ? modelStr : modelOff,
        modelStr.length <= 4,
    );
    writeEntry(ifd0Off, 2, 0x8769, 4, 1, exifIfdOff, false);
    writeEntry(ifd0Off, 3, 0x8825, 4, 1, gpsIfdOff, false);

    // Exif IFD: 1 entry (DateTimeOriginal 0x9003)
    buf.writeUInt16LE(1, exifIfdOff);
    const dtOff = 210;
    const dtStr = `${dateTimeOriginal}\0`;
    buf.write(dtStr, dtOff, 'latin1');
    writeEntry(exifIfdOff, 0, 0x9003, 2, dtStr.length, dtOff, false);

    // GPS IFD: 4 entries
    buf.writeUInt16LE(4, gpsIfdOff);
    const latRef = lat < 0 ? 'S' : 'N';
    const lonRef = lon < 0 ? 'W' : 'E';
    const latDms = toDmsRationals(Math.abs(lat));
    const lonDms = toDmsRationals(Math.abs(lon));
    const latDataOff = 340;
    const lonDataOff = 380;
    writeEntry(gpsIfdOff, 0, 0x0001, 2, 2, `${latRef}\0`, true);
    writeEntry(gpsIfdOff, 1, 0x0002, 5, 3, latDataOff, false);
    writeEntry(gpsIfdOff, 2, 0x0003, 2, 2, `${lonRef}\0`, true);
    writeEntry(gpsIfdOff, 3, 0x0004, 5, 3, lonDataOff, false);

    for (let i = 0; i < 3; i += 1) {
        buf.writeUInt32LE(latDms[i][0], latDataOff + i * 8);
        buf.writeUInt32LE(latDms[i][1], latDataOff + i * 8 + 4);
        buf.writeUInt32LE(lonDms[i][0], lonDataOff + i * 8);
        buf.writeUInt32LE(lonDms[i][1], lonDataOff + i * 8 + 4);
    }

    return buf;
}

function wrapJpegWithExif(jpegBuf, tiffBuf) {
    const exifPayload = Buffer.concat([
        Buffer.from('Exif\0\0', 'latin1'),
        tiffBuf,
    ]);
    const app1 = Buffer.alloc(4 + exifPayload.length);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(exifPayload.length + 2, 2);
    exifPayload.copy(app1, 4);
    return Buffer.concat([jpegBuf.subarray(0, 2), app1, jpegBuf.subarray(2)]);
}

function buildWebpWithTrailingExif(bodySizeBytes, tiffBuf) {
    const vp8Payload = Buffer.alloc(bodySizeBytes, 0x42);
    const vp8Hdr = Buffer.alloc(8);
    vp8Hdr.write('VP8 ', 0, 'latin1');
    vp8Hdr.writeUInt32LE(vp8Payload.length, 4);

    const exifPadded =
        tiffBuf.length & 1
            ? Buffer.concat([tiffBuf, Buffer.from([0])])
            : tiffBuf;
    const exifHdr = Buffer.alloc(8);
    exifHdr.write('EXIF', 0, 'latin1');
    exifHdr.writeUInt32LE(tiffBuf.length, 4);

    const riffPayloadLen =
        4 +
        vp8Hdr.length +
        vp8Payload.length +
        exifHdr.length +
        exifPadded.length;
    const riff = Buffer.alloc(12);
    riff.write('RIFF', 0, 'latin1');
    riff.writeUInt32LE(riffPayloadLen, 4);
    riff.write('WEBP', 8, 'latin1');
    return Buffer.concat([riff, vp8Hdr, vp8Payload, exifHdr, exifPadded]);
}

function createFakeChildProcess({
    stdoutText = '',
    stderrText = '',
    exitCode = 0,
    delayMs = 5,
    hangUntilKilled = false,
} = {}) {
    const child = new EventEmitter();
    child.pid = 424242;
    child.exitCode = null;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.signalsReceived = [];
    let activeTimer = null;
    child.kill = (sig) => {
        child.signalsReceived.push(sig);
        if (activeTimer) {
            clearTimeout(activeTimer);
            activeTimer = null;
        }
        if (child.exitCode === null) {
            child.exitCode = 1;
            queueMicrotask(() => child.emit('close', null, sig));
        }
    };

    if (hangUntilKilled) {
        activeTimer = setTimeout(() => {}, 5000);
    } else {
        activeTimer = setTimeout(() => {
            activeTimer = null;
            if (child.exitCode !== null) {
                return;
            }
            if (stdoutText) {
                child.stdout.emit('data', Buffer.from(stdoutText, 'utf8'));
            }
            if (stderrText) {
                child.stderr.emit('data', Buffer.from(stderrText, 'utf8'));
            }
            child.exitCode = exitCode;
            child.emit('close', exitCode, null);
        }, delayMs);
    }

    return child;
}

// =========================================================================
// 1. Schema DDL Parity & Advisory Lock Registry
// =========================================================================

test('V4 schema parity: 01-create-tables.sql and schema.js define media_metadata V4 columns, spatial index, saved_places & lock registry without collisions', async () => {
    const backendRoot = process.cwd();
    const repoRoot = path.resolve(backendRoot, '..');
    const [initSql, schemaJs, placesJs] = await Promise.all([
        fs.readFile(
            path.join(repoRoot, 'db', 'init', '01-create-tables.sql'),
            'utf8',
        ),
        fs.readFile(path.join(backendRoot, 'utils', 'schema.js'), 'utf8'),
        fs.readFile(path.join(backendRoot, 'utils', 'placesStore.js'), 'utf8'),
    ]);

    for (const [label, src] of [
        ['01-create-tables.sql', initSql],
        ['schema.js', schemaJs],
    ]) {
        assert.match(
            src,
            /metadata_scanned_etag text/,
            `${label} must define metadata_scanned_etag`,
        );
        assert.match(
            src,
            /location_cleared boolean NOT NULL DEFAULT false/,
            `${label} must define location_cleared`,
        );
        assert.match(
            src,
            /idx_media_metadata_geo_coords/,
            `${label} must define idx_media_metadata_geo_coords`,
        );
        assert.match(
            src,
            /CREATE TABLE IF NOT EXISTS public\.saved_places/,
            `${label} must define public.saved_places`,
        );
        assert.match(
            src,
            /radius_m integer NOT NULL DEFAULT 500 CHECK \(radius_m BETWEEN 50 AND 500000\)/,
            `${label} must include saved_places.radius_m CHECK`,
        );
        assert.match(
            src,
            /icon text CHECK \(icon IS NULL OR char_length\(icon\) <= 16\)/,
            `${label} must include saved_places.icon CHECK`,
        );
        assert.match(
            src,
            /idx_saved_places_sort/,
            `${label} must define idx_saved_places_sort`,
        );
    }

    assert.match(schemaJs, /732910459/);
    assert.match(schemaJs, /732910463/);
    assert.match(schemaJs, /pg_advisory_xact_lock\(732910459\)/);
    assert.match(placesJs, /SAVED_PLACES_LOCK_KEY = 732910463/);

    // Verify zero advisory lock ID collisions across entire backend (including placesStore.js)
    const lockFiles = [
        'utils/schema.js',
        'utils/placesStore.js',
        'utils/cardsStore.js',
        'utils/jobQueue.js',
        'utils/dbBackup.js',
        'utils/pushService.js',
        'routes/users.js',
        'routes/galleryEdit.js',
    ];
    const seen = new Map();
    for (const rel of lockFiles) {
        const text = await fs.readFile(path.join(backendRoot, rel), 'utf8');
        for (const m of text.matchAll(
            /(?:LOCK_(?:ID|KEY)\s*=\s*|pg_advisory_xact_lock\()(\d{7,10})\b/g,
        )) {
            const id = m[1];
            assert.equal(
                seen.has(id),
                false,
                `Advisory lock ${id} collides between ${seen.get(id)} and ${rel}`,
            );
            seen.set(id, rel);
        }
    }
    assert.equal(seen.get('732910459'), 'utils/schema.js');
    assert.equal(seen.get('732910463'), 'utils/placesStore.js');
});

// =========================================================================
// 2. Saved Places Store (placesStore.js)
// =========================================================================

test('placesStore: CRUD, strict validation, Null Island rejection, icon allowlist, and MAX_SAVED_PLACES advisory lock enforcement', async () => {
    assert.equal(MAX_SAVED_PLACES, 200);
    assert.equal(DEFAULT_PLACE_RADIUS_M, 500);
    assert.equal(MIN_PLACE_RADIUS_M, 50);
    assert.equal(MAX_PLACE_RADIUS_M, 500000);
    assert.equal(SAVED_PLACES_LOCK_KEY, 732910463);
    assert.ok(ALLOWED_PLACE_ICONS.has('home'));

    const rows = new Map();
    let nextId = 1;
    let fakeCountOverride = null;
    const locksAcquired = [];

    const mockQuery = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        if (q.startsWith('SELECT pg_advisory_xact_lock')) {
            locksAcquired.push(params[0]);
            return { rows: [], rowCount: 0 };
        }
        if (
            q.startsWith('SELECT COUNT(*)::int AS cnt FROM public.saved_places')
        ) {
            return {
                rows: [{ cnt: fakeCountOverride ?? rows.size }],
                rowCount: 1,
            };
        }
        if (q.startsWith('INSERT INTO public.saved_places')) {
            const now = '2026-12-29T10:00:00.000Z';
            const row = {
                id: nextId,
                name: params[0],
                latitude: params[1],
                longitude: params[2],
                radius_m: params[3],
                icon: params[4],
                sort_order: params[5],
                created_by: params[6],
                created_at: now,
                updated_at: now,
            };
            nextId += 1;
            rows.set(row.id, row);
            return { rows: [{ ...row }], rowCount: 1 };
        }
        if (
            q.startsWith('SELECT id, name, latitude') &&
            q.includes('WHERE id = $1')
        ) {
            const hit = rows.get(params[0]);
            return { rows: hit ? [{ ...hit }] : [], rowCount: hit ? 1 : 0 };
        }
        if (q.startsWith('SELECT id, name, latitude')) {
            const sorted = [...rows.values()].sort(
                (a, b) =>
                    b.sort_order - a.sort_order ||
                    a.name.localeCompare(b.name) ||
                    a.id - b.id,
            );
            return {
                rows: sorted.map((r) => ({ ...r })),
                rowCount: sorted.length,
            };
        }
        if (q.startsWith('UPDATE public.saved_places SET')) {
            const id = params[params.length - 1];
            const existing = rows.get(id);
            if (!existing) {
                return { rows: [], rowCount: 0 };
            }
            const setPart = q.slice(
                'UPDATE public.saved_places SET '.length,
                q.indexOf(' WHERE id ='),
            );
            const assignments = setPart.split(',').map((s) => s.trim());
            for (const clause of assignments) {
                const match = clause.match(/^([a-z_]+)\s*=\s*\$(\d+)$/);
                if (match) {
                    existing[match[1]] = params[Number(match[2]) - 1];
                }
            }
            existing.updated_at = '2026-12-29T12:00:00.000Z';
            return { rows: [{ ...existing }], rowCount: 1 };
        }
        if (q.startsWith('DELETE FROM public.saved_places WHERE id = $1')) {
            const existed = rows.delete(params[0]);
            return { rows: [], rowCount: existed ? 1 : 0 };
        }
        throw new Error(`Unexpected SQL: ${q}`);
    };

    const deps = {
        ensureSchema: async () => {},
        query: mockQuery,
        client: { query: mockQuery },
    };

    // Create with default radiusM and sanitized name/icon
    const home = await createSavedPlace(
        {
            name: '  Дом\u202e   у  реки  ',
            latitude: 55.75581234,
            longitude: 37.61731234,
            icon: ' HOME ',
            createdBy: 7,
        },
        deps,
    );
    assert.equal(home.id, 1);
    assert.equal(home.name, 'Дом у реки');
    assert.equal(home.latitude, 55.755812);
    assert.equal(home.longitude, 37.617312);
    assert.equal(home.radiusM, 500);
    assert.equal(home.icon, 'home');
    assert.equal(home.createdBy, 7);
    assert.deepEqual(locksAcquired, [SAVED_PLACES_LOCK_KEY]);

    const cabin = await createSavedPlace(
        {
            name: 'Дача',
            latitude: 56.1,
            longitude: 38.2,
            radiusM: 1200,
            sortOrder: 5,
        },
        deps,
    );
    assert.equal(cabin.radiusM, 1200);
    assert.equal(cabin.icon, null);

    // List ordered by sort_order DESC, name ASC, id ASC
    const listed = await listSavedPlaces(deps);
    assert.deepEqual(
        listed.map((p) => p.name),
        ['Дача', 'Дом у реки'],
    );

    // Get by ID (numeric & string) + invalid IDs
    assert.equal((await getSavedPlaceById('1', deps)).name, 'Дом у реки');
    assert.equal(await getSavedPlaceById('abc', deps), null);
    assert.equal(await getSavedPlaceById(-1, deps), null);
    assert.equal(await getSavedPlaceById(999, deps), null);

    // Update partial fields & clear icon
    const updated = await updateSavedPlace(
        home.id,
        { name: 'Наш дом', radiusM: 750, icon: null },
        deps,
    );
    assert.equal(updated.name, 'Наш дом');
    assert.equal(updated.radiusM, 750);
    assert.equal(updated.icon, null);
    assert.equal(await updateSavedPlace(999, { name: 'Missing' }, deps), null);

    // Validation rejections (.status === 400)
    const badCreates = [
        { name: '   ', latitude: 55.7, longitude: 37.6 },
        { name: 'a'.repeat(81), latitude: 55.7, longitude: 37.6 },
        { name: 'Null Island', latitude: 0, longitude: 0 },
        { name: 'Near Null Island', latitude: 1e-7, longitude: -1e-7 },
        { name: 'Missing lon', latitude: 55.7, longitude: null },
        { name: 'Out of range', latitude: 91, longitude: 37.6 },
        { name: 'Tiny radius', latitude: 55.7, longitude: 37.6, radiusM: 49 },
        {
            name: 'Huge radius',
            latitude: 55.7,
            longitude: 37.6,
            radiusM: 500001,
        },
        {
            name: 'Float radius',
            latitude: 55.7,
            longitude: 37.6,
            radiusM: 500.5,
        },
        {
            name: 'Bad icon',
            latitude: 55.7,
            longitude: 37.6,
            icon: '<script>',
        },
        {
            name: 'Too long icon',
            latitude: 55.7,
            longitude: 37.6,
            icon: 'a'.repeat(17),
        },
    ];
    for (const payload of badCreates) {
        await assert.rejects(
            () => createSavedPlace(payload, deps),
            (err) => err.status === 400 && err.httpStatus === 400,
            `Expected 400 for ${JSON.stringify(payload)}`,
        );
    }

    await assert.rejects(
        () => updateSavedPlace(home.id, {}, deps),
        (err) => err.status === 400,
    );
    await assert.rejects(
        () => updateSavedPlace(home.id, { latitude: 55.7 }, deps),
        (err) => err.status === 400,
    );
    await assert.rejects(
        () => updateSavedPlace(home.id, { latitude: 0, longitude: 0 }, deps),
        (err) => err.status === 400,
    );

    // MAX_SAVED_PLACES limit -> 409 Conflict
    fakeCountOverride = MAX_SAVED_PLACES;
    await assert.rejects(
        () =>
            createSavedPlace(
                { name: 'Too many', latitude: 48.85, longitude: 2.35 },
                deps,
            ),
        (err) => err.status === 409 && err.httpStatus === 409,
    );
    fakeCountOverride = null;

    // Delete
    assert.equal(await deleteSavedPlace(home.id, deps), true);
    assert.equal(await deleteSavedPlace(home.id, deps), false);
    assert.equal(await deleteSavedPlace('invalid', deps), false);
});

// =========================================================================
// 3. S3 Range Reader & SSRF-Safe Streaming ffprobePresignedS3Url
// =========================================================================

test('s3Client.getObjectRangeBufferFromS3 sends Range header, handles 416 InvalidRange cleanly, and enforces maxBytes', async () => {
    const sentCommands = [];
    const sampleData = Buffer.from('0123456789abcdefghijklmnopqrstuvwxyz');

    const mockClient = {
        async send(cmd) {
            sentCommands.push(cmd.input);
            if (cmd.input.Key === 'empty.bin') {
                const err = new Error('Requested range not satisfiable');
                err.Code = 'InvalidRange';
                err.$metadata = { httpStatusCode: 416 };
                throw err;
            }
            if (cmd.input.Key === 'ignores-range.bin') {
                return {
                    ContentLength: 2048,
                    Body: Readable.from([Buffer.alloc(2048, 0xaa)]),
                };
            }
            const m = String(cmd.input.Range).match(/^bytes=(\d+)-(\d+)$/);
            const s = Number(m[1]);
            const e = Number(m[2]);
            const slice = sampleData.subarray(
                s,
                Math.min(sampleData.length, e + 1),
            );
            return {
                ContentLength: slice.length,
                Body: Readable.from([slice]),
            };
        },
    };

    const part = await getObjectRangeBufferFromS3('photo.jpg', 4, 13, {
        client: mockClient,
        maxBytes: 64,
    });
    assert.equal(part.toString('utf8'), '456789abcd');
    assert.equal(sentCommands[0].Range, 'bytes=4-13');

    // HTTP 416 InvalidRange -> empty Buffer (no throw)
    const empty = await getObjectRangeBufferFromS3('empty.bin', 0, 1023, {
        client: mockClient,
        maxBytes: 1024,
    });
    assert.equal(empty.length, 0);

    // Requested range > maxBytes rejected BEFORE sending S3 command
    await assert.rejects(
        () =>
            getObjectRangeBufferFromS3('photo.jpg', 0, 4095, {
                client: mockClient,
                maxBytes: 1024,
            }),
        (err) => err.code === 'ObjectTooLarge',
    );

    // Oversized S3 response (server ignoring Range) rejected with ObjectTooLarge
    await assert.rejects(
        () =>
            getObjectRangeBufferFromS3('ignores-range.bin', 0, 63, {
                client: mockClient,
                maxBytes: 128,
            }),
        (err) => err.code === 'ObjectTooLarge',
    );

    // Invalid range rejected (including falsy non-number coercion)
    for (const [s, e] of [
        [10, 5],
        [null, 10],
        ['', 10],
        [false, 10],
        [[], 10],
        ['0', 10],
    ]) {
        await assert.rejects(
            () =>
                getObjectRangeBufferFromS3('photo.jpg', s, e, {
                    client: mockClient,
                }),
            (err) => err.code === 'InvalidRange',
            `Expected InvalidRange for (${String(s)}, ${String(e)})`,
        );
    }

    // Explicit non-positive or non-number maxBytes rejected
    for (const badMax of [0, -1, 1.5, '64']) {
        await assert.rejects(
            () =>
                getObjectRangeBufferFromS3('photo.jpg', 0, 10, {
                    client: mockClient,
                    maxBytes: badMax,
                }),
            (err) => err.code === 'InvalidMaxBytes',
        );
    }

    // Mid-stream abort destroys data.Body stream cleanly
    let destroyed = false;
    const ac = new AbortController();
    const slowClient = {
        async send() {
            let sentFirst = false;
            const stream = new Readable({
                read() {
                    if (!sentFirst) {
                        sentFirst = true;
                        this.push(Buffer.from('chunk1'));
                    }
                },
            });
            const origDestroy = stream.destroy.bind(stream);
            stream.destroy = (...args) => {
                destroyed = true;
                return origDestroy(...args);
            };
            setTimeout(() => ac.abort(), 10);
            return { Body: stream };
        },
    };
    await assert.rejects(
        () =>
            getObjectRangeBufferFromS3('slow.bin', 0, 1024 * 1024, {
                client: slowClient,
                signal: ac.signal,
            }),
        (err) => err.name === 'AbortError',
    );
    assert.equal(destroyed, true);
});

test('videoProcessor.ffprobePresignedS3Url verifies S3 origin (SSRF-safe), passes whitelist/timeout flags, extracts rotated dims+GPS, and redacts X-Amz-* secrets', async () => {
    // 1. Origin SSRF checks
    assert.ok(
        verifyPresignedS3UrlOrigin(
            'https://storage.yandexcloud.net/my-bucket/original_video/2026/trip/1.mp4?X-Amz-Signature=deadbeef',
            {
                s3Endpoint: 'https://storage.yandexcloud.net',
                s3Bucket: 'my-bucket',
                s3ForcePathStyle: true,
            },
        ),
    );
    assert.ok(
        verifyPresignedS3UrlOrigin(
            'https://my-bucket.storage.yandexcloud.net/original_video/2026/trip/1.mp4?X-Amz-Signature=deadbeef',
            {
                s3Endpoint: 'https://storage.yandexcloud.net',
                s3Bucket: 'my-bucket',
                s3ForcePathStyle: false,
            },
        ),
    );
    for (const evilUrl of [
        'http://169.254.169.254/latest/meta-data/',
        'https://evil.example.com/original_video/1.mp4',
        'https://storage.yandexcloud.net:8443/my-bucket/1.mp4',
        'http://storage.yandexcloud.net/my-bucket/1.mp4',
        'https://user:pass@storage.yandexcloud.net/my-bucket/1.mp4',
        'https://storage.yandexcloud.net/other-bucket/1.mp4',
        'file:///etc/passwd',
    ]) {
        assert.throws(
            () =>
                verifyPresignedS3UrlOrigin(evilUrl, {
                    s3Endpoint: 'https://storage.yandexcloud.net',
                    s3Bucket: 'my-bucket',
                    s3ForcePathStyle: true,
                }),
            (err) => err.code === 'SSRF_BLOCKED',
            `Must block SSRF URL: ${evilUrl}`,
        );
    }

    // 2. Redaction helper
    const redacted = redactSignedUrlSecrets(
        'HTTP error on https://s3.local/b/v.mp4?X-Amz-Credential=AKIASECRET&X-Amz-Signature=0123456789abcdef&X-Amz-Security-Token=tok999',
    );
    assert.equal(redacted.includes('AKIASECRET'), false);
    assert.equal(redacted.includes('0123456789abcdef'), false);
    assert.equal(redacted.includes('tok999'), false);
    assert.match(redacted, /X-Amz-Signature=\[REDACTED\]/);

    // 3. Successful streaming probe with mov flags & 90° rotated video + ISO 6709 GPS
    let capturedArgs = null;
    const probeJson = JSON.stringify({
        format: {
            format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
            duration: '42.6',
            tags: {
                creation_time: '2026-08-12T16:45:00.000000Z',
                'com.apple.quicktime.location.ISO6709':
                    '+42.4247+018.7712+015.000/',
            },
        },
        streams: [
            {
                codec_type: 'video',
                codec_name: 'h264',
                width: 1920,
                height: 1080,
                side_data_list: [{ rotation: -90 }],
            },
        ],
    });
    const meta = await ffprobePresignedS3Url(
        'https://storage.yandexcloud.net/my-bucket/original_video/2026/trip/1.mp4?X-Amz-Signature=secret123',
        {
            s3Endpoint: 'https://storage.yandexcloud.net',
            s3Bucket: 'my-bucket',
            s3ForcePathStyle: true,
            demuxer: 'mov',
            timeoutMs: 15000,
            spawnFn: (args) => {
                capturedArgs = args;
                return createFakeChildProcess({ stdoutText: probeJson });
            },
        },
    );
    assert.equal(meta.width, 1080);
    assert.equal(meta.height, 1920);
    assert.equal(meta.durationSec, 43);
    assert.equal(meta.takenAt, '2026-08-12T16:45:00.000Z');
    assert.deepEqual(meta.location, { latitude: 42.4247, longitude: 18.7712 });

    assert.ok(capturedArgs.includes('-protocol_whitelist'));
    assert.equal(
        capturedArgs[capturedArgs.indexOf('-protocol_whitelist') + 1],
        'http,https,tls,tcp',
    );
    assert.equal(capturedArgs[capturedArgs.indexOf('-max_redirects') + 1], '0');
    assert.equal(
        capturedArgs[capturedArgs.indexOf('-format_whitelist') + 1],
        'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm',
    );
    assert.equal(
        capturedArgs[capturedArgs.indexOf('-rw_timeout') + 1],
        '15000000',
    );
    assert.equal(capturedArgs[capturedArgs.indexOf('-enable_drefs') + 1], '0');

    // Also passes -enable_drefs 0 when demuxer is omitted (unknown container)
    let unknownDemuxerArgs = null;
    await ffprobePresignedS3Url(
        'https://storage.yandexcloud.net/my-bucket/original_video/2026/trip/1.mp4?X-Amz-Signature=secret123',
        {
            s3Endpoint: 'https://storage.yandexcloud.net',
            s3Bucket: 'my-bucket',
            s3ForcePathStyle: true,
            spawnFn: (args) => {
                unknownDemuxerArgs = args;
                return createFakeChildProcess({ stdoutText: probeJson });
            },
        },
    );
    assert.equal(
        unknownDemuxerArgs[unknownDemuxerArgs.indexOf('-enable_drefs') + 1],
        '0',
    );

    // 3B. Live HTTP 302 redirect SSRF regression: BOTH real ffprobe (-max_redirects 0)
    // AND legacy fallback (maxRedirectsSupported: false) block 302 redirect without hitting target!
    let secretHits = 0;
    const secretServer = http.createServer((_req, res) => {
        secretHits += 1;
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('SECRET_IMDS_TOKEN');
    });
    await new Promise((resolve) =>
        secretServer.listen(0, '127.0.0.1', resolve),
    );
    const secretPort = secretServer.address().port;

    const redirectServer = http.createServer((_req, res) => {
        res.writeHead(302, {
            location: `http://127.0.0.1:${secretPort}/latest/meta-data/`,
        });
        res.end();
    });
    await new Promise((resolve) =>
        redirectServer.listen(0, '127.0.0.1', resolve),
    );
    const redirectPort = redirectServer.address().port;

    try {
        const redirectUrl = `http://127.0.0.1:${redirectPort}/my-bucket/original_video/2026/trip/redir.mp4?X-Amz-Signature=s`;
        const redirectOpts = {
            s3Endpoint: `http://127.0.0.1:${redirectPort}`,
            s3Bucket: 'my-bucket',
            s3ForcePathStyle: true,
            demuxer: 'mov',
            timeoutMs: 5000,
        };

        // Fallback preflight (when ffprobe lacks -max_redirects) blocks 302 with SSRF_BLOCKED
        await assert.rejects(
            () =>
                ffprobePresignedS3Url(redirectUrl, {
                    ...redirectOpts,
                    maxRedirectsSupported: false,
                    spawnFn: () => {
                        throw new Error(
                            'ffprobe must not spawn on 302 redirect',
                        );
                    },
                }),
            (err) => err.code === 'SSRF_BLOCKED',
        );
        assert.equal(secretHits, 0);

        // Real ffprobe with -max_redirects 0 rejects 302 without contacting secretServer
        await assert.rejects(
            () => ffprobePresignedS3Url(redirectUrl, redirectOpts),
            (err) => Boolean(err),
        );
        assert.equal(
            secretHits,
            0,
            'ffprobe -max_redirects 0 must NEVER follow 302 redirects to internal targets',
        );
    } finally {
        secretServer.closeAllConnections?.();
        redirectServer.closeAllConnections?.();
        await Promise.all([
            new Promise((r) => secretServer.close(r)),
            new Promise((r) => redirectServer.close(r)),
        ]);
    }

    // 4. Error redacts X-Amz-Signature from stderr
    await assert.rejects(
        () =>
            ffprobePresignedS3Url(
                'https://storage.yandexcloud.net/my-bucket/original_video/2026/trip/2.mp4?X-Amz-Signature=SUPERSECRET999',
                {
                    s3Endpoint: 'https://storage.yandexcloud.net',
                    s3Bucket: 'my-bucket',
                    s3ForcePathStyle: true,
                    spawnFn: () =>
                        createFakeChildProcess({
                            exitCode: 1,
                            stderrText:
                                'https://storage.yandexcloud.net/my-bucket/2.mp4?X-Amz-Signature=SUPERSECRET999: Server returned 403 Forbidden',
                        }),
                },
            ),
        (err) => {
            assert.equal(err.message.includes('SUPERSECRET999'), false);
            assert.match(err.message, /X-Amz-Signature=\[REDACTED\]/);
            return true;
        },
    );

    // 5. Timeout kills process group
    let timedOutChild = null;
    await assert.rejects(
        () =>
            ffprobePresignedS3Url(
                'https://storage.yandexcloud.net/my-bucket/original_video/2026/trip/3.mp4?X-Amz-Signature=abc',
                {
                    s3Endpoint: 'https://storage.yandexcloud.net',
                    s3Bucket: 'my-bucket',
                    s3ForcePathStyle: true,
                    timeoutMs: 30,
                    killGraceMs: 20,
                    spawnFn: () => {
                        timedOutChild = createFakeChildProcess({
                            hangUntilKilled: true,
                        });
                        return timedOutChild;
                    },
                },
            ),
        (err) => err.killed === true && /timed out/i.test(err.message),
    );
    assert.ok(timedOutChild.signalsReceived.includes('SIGTERM'));
});

// =========================================================================
// 4. mediaDimensions: clearMediaLocation Tombstone, batchSetMediaLocation,
//    backfillMediaMetadata, renameMediaMetadataKeys & saveDimensions
// =========================================================================

function createInMemoryMediaDb(initialMeta = [], initialDims = []) {
    const meta = new Map(initialMeta.map((r) => [r.preview_key, { ...r }]));
    const dims = new Map(initialDims.map((r) => [r.etag, { ...r }]));

    const query = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();

        // 1. backfillMediaMetadata: media_dimensions CTE
        if (
            q.startsWith(
                'WITH prev AS ( SELECT width, height FROM public.media_dimensions',
            )
        ) {
            const [etag, width, height] = params;
            const prev = dims.get(etag);
            const updated =
                !prev || prev.width === null || prev.height === null;
            dims.set(etag, {
                etag,
                width: prev?.width ?? width,
                height: prev?.height ?? height,
            });
            return { rows: [{ dimensions_updated: updated }], rowCount: 1 };
        }

        // 2. backfillMediaMetadata: media_metadata CTE
        if (
            q.startsWith(
                'WITH prev AS ( SELECT duration_sec, taken_at, camera_model',
            )
        ) {
            const [
                key,
                folderPath,
                etag,
                durationSec,
                takenAt,
                cameraModel,
                fileSize,
                contentHash,
                lat,
                lon,
                scannedEtag,
                legacyCreatedAt,
                allowGpsWrite,
                updateEtag = false,
            ] = params;
            const prev = meta.get(key) ? { ...meta.get(key) } : null;
            let next;
            if (!prev) {
                next = {
                    preview_key: key,
                    folder_path: folderPath,
                    etag,
                    duration_sec: durationSec,
                    taken_at: takenAt,
                    camera_model: cameraModel,
                    file_size: fileSize,
                    content_hash: contentHash,
                    latitude: lat,
                    longitude: lon,
                    metadata_scanned_etag: scannedEtag,
                    location_cleared: false,
                    views_count: 0,
                    caption: null,
                    caption_updated_by: null,
                    uploader_user_id: null,
                    created_at: legacyCreatedAt,
                };
            } else {
                const canWriteCoords =
                    allowGpsWrite === true &&
                    prev.location_cleared === false &&
                    prev.latitude === null &&
                    prev.longitude === null &&
                    lat !== null &&
                    lon !== null;
                next = {
                    ...prev,
                    etag:
                        updateEtag && etag !== null
                            ? etag
                            : (prev.etag ?? etag),
                    duration_sec: prev.duration_sec ?? durationSec,
                    taken_at: prev.taken_at ?? takenAt,
                    camera_model: prev.camera_model ?? cameraModel,
                    file_size: prev.file_size ?? fileSize,
                    content_hash: prev.content_hash ?? contentHash,
                    metadata_scanned_etag:
                        scannedEtag ?? prev.metadata_scanned_etag,
                    latitude: canWriteCoords ? lat : prev.latitude,
                    longitude: canWriteCoords ? lon : prev.longitude,
                };
            }
            meta.set(key, next);
            const metadataUpdated =
                ((prev?.duration_sec ?? null) === null &&
                    next.duration_sec !== null) ||
                ((prev?.taken_at ?? null) === null && next.taken_at !== null) ||
                ((prev?.camera_model ?? null) === null &&
                    next.camera_model !== null) ||
                ((prev?.file_size ?? null) === null &&
                    next.file_size !== null) ||
                ((prev?.content_hash ?? null) === null &&
                    next.content_hash !== null);
            const gpsUpdated =
                (prev?.latitude ?? null) === null &&
                (prev?.longitude ?? null) === null &&
                next.latitude !== null &&
                next.longitude !== null;
            return {
                rows: [
                    {
                        metadata_updated: metadataUpdated,
                        gps_updated: gpsUpdated,
                    },
                ],
                rowCount: 1,
            };
        }

        // 3. batchSetMediaLocation: unnest UPSERT
        if (
            q.startsWith('INSERT INTO public.media_metadata') &&
            q.includes('FROM unnest(')
        ) {
            const [
                folderPath,
                lat,
                lon,
                locationCleared,
                legacyCreatedAt,
                keys,
                etags,
            ] = params;
            for (let i = 0; i < keys.length; i += 1) {
                const k = keys[i];
                const etag = etags[i] || null;
                const prev = meta.get(k);
                if (!prev) {
                    meta.set(k, {
                        preview_key: k,
                        folder_path: folderPath,
                        etag,
                        duration_sec: null,
                        taken_at: null,
                        camera_model: null,
                        file_size: null,
                        content_hash: null,
                        uploader_user_id: null,
                        latitude: lat,
                        longitude: lon,
                        views_count: 0,
                        caption: null,
                        caption_updated_by: null,
                        metadata_scanned_etag: null,
                        location_cleared: locationCleared,
                        created_at: legacyCreatedAt,
                    });
                } else {
                    meta.set(k, {
                        ...prev,
                        etag: prev.etag ?? etag,
                        latitude: lat,
                        longitude: lon,
                        location_cleared: locationCleared,
                    });
                }
            }
            return { rows: [], rowCount: keys.length };
        }

        // 4. clearMediaLocation UPSERT (with folderPath)
        if (
            q.startsWith(
                'INSERT INTO public.media_metadata ( preview_key, folder_path, etag, latitude, longitude, location_cleared, created_at )',
            )
        ) {
            const [key, folderPath, etag, legacyCreatedAt] = params;
            const prev = meta.get(key);
            if (!prev) {
                meta.set(key, {
                    preview_key: key,
                    folder_path: folderPath,
                    etag,
                    duration_sec: null,
                    taken_at: null,
                    camera_model: null,
                    file_size: null,
                    content_hash: null,
                    uploader_user_id: null,
                    latitude: null,
                    longitude: null,
                    views_count: 0,
                    caption: null,
                    caption_updated_by: null,
                    metadata_scanned_etag: null,
                    location_cleared: true,
                    created_at: legacyCreatedAt,
                });
            } else {
                meta.set(key, {
                    ...prev,
                    etag: prev.etag ?? etag,
                    latitude: null,
                    longitude: null,
                    location_cleared: true,
                });
            }
            return { rows: [], rowCount: 1 };
        }

        // 5. clearMediaLocation legacy UPDATE (1-arg)
        if (
            q.startsWith(
                'UPDATE public.media_metadata SET latitude = NULL, longitude = NULL, location_cleared = true',
            )
        ) {
            const prev = meta.get(params[0]);
            if (!prev) {
                return { rows: [], rowCount: 0 };
            }
            prev.latitude = null;
            prev.longitude = null;
            prev.location_cleared = true;
            return { rows: [], rowCount: 1 };
        }

        // 6. getFolderMediaMetadataForReconcile
        if (
            q.includes(
                'FROM public.media_metadata m LEFT JOIN public.media_dimensions d',
            )
        ) {
            const folderPath = params[0];
            const out = [];
            for (const row of meta.values()) {
                if (row.folder_path === folderPath) {
                    const dim = row.etag ? dims.get(row.etag) : null;
                    out.push({
                        ...row,
                        width: dim?.width ?? null,
                        height: dim?.height ?? null,
                    });
                }
            }
            return { rows: out, rowCount: out.length };
        }

        // 7. saveDimensions: media_dimensions
        if (q.startsWith('INSERT INTO public.media_dimensions')) {
            dims.set(params[0], {
                etag: params[0],
                width: params[1],
                height: params[2],
            });
            return { rows: [], rowCount: 1 };
        }

        // 8. renameMediaMetadataKeys SELECT/DELETE/INSERT
        if (q.startsWith('SELECT preview_key, folder_path, etag')) {
            const keys = params[0] || [];
            return {
                rows: keys.map((k) => meta.get(k)).filter(Boolean),
                rowCount: keys.length,
            };
        }
        if (q.startsWith('DELETE FROM public.media_metadata')) {
            for (const k of params[0] || []) {
                meta.delete(k);
            }
            return { rows: [], rowCount: params[0].length };
        }
        if (
            q.startsWith('INSERT INTO public.media_metadata') &&
            q.includes(
                'caption_updated_by, metadata_scanned_etag, location_cleared',
            )
        ) {
            meta.set(params[0], {
                preview_key: params[0],
                folder_path: params[1],
                etag: params[2],
                duration_sec: params[3],
                taken_at: params[4],
                camera_model: params[5],
                file_size: params[6],
                content_hash: params[7],
                created_at: params[8],
                uploader_user_id: params[9],
                latitude: params[10],
                longitude: params[11],
                views_count: params[12],
                caption: params[13],
                caption_updated_by: params[14],
                metadata_scanned_etag: params[15],
                location_cleared: params[16],
            });
            return { rows: [], rowCount: 1 };
        }

        // 9. saveDimensions: media_metadata UPSERT
        if (q.startsWith('INSERT INTO public.media_metadata')) {
            const hasExplicitCreated = q.includes(
                'created_at, uploader_user_id',
            );
            const key = params[0];
            const etag = params[2];
            const lat = hasExplicitCreated ? params[10] : params[9];
            const lon = hasExplicitCreated ? params[11] : params[10];
            const scannedEtag = hasExplicitCreated ? params[12] : params[11];
            const prev = meta.get(key);
            const etagChanged = Boolean(prev?.etag) && prev.etag !== etag;
            if (!prev) {
                meta.set(key, {
                    preview_key: key,
                    folder_path: params[1],
                    etag,
                    duration_sec: params[3],
                    taken_at: params[4],
                    camera_model: params[5],
                    file_size: params[6],
                    content_hash: params[7],
                    created_at: hasExplicitCreated
                        ? params[8]
                        : '2026-12-29T10:00:00.000Z',
                    uploader_user_id: hasExplicitCreated
                        ? params[9]
                        : params[8],
                    latitude: lat,
                    longitude: lon,
                    views_count: 0,
                    caption: null,
                    caption_updated_by: null,
                    metadata_scanned_etag: scannedEtag,
                    location_cleared: false,
                });
            } else {
                meta.set(key, {
                    ...prev,
                    etag: etag ?? prev.etag,
                    latitude: etagChanged
                        ? lat
                        : prev.location_cleared
                          ? null
                          : lat !== null && lon !== null
                            ? lat
                            : prev.latitude,
                    longitude: etagChanged
                        ? lon
                        : prev.location_cleared
                          ? null
                          : lat !== null && lon !== null
                            ? lon
                            : prev.longitude,
                    metadata_scanned_etag: etagChanged
                        ? scannedEtag
                        : (scannedEtag ?? prev.metadata_scanned_etag),
                    location_cleared: etagChanged
                        ? false
                        : prev.location_cleared,
                });
            }
            return { rows: [], rowCount: 1 };
        }

        throw new Error(`Unexpected SQL in mock media DB: ${q}`);
    };

    return { meta, dims, query };
}

test('mediaDimensions: clearMediaLocation tombstone, batchSetMediaLocation (+N new protection), backfillMediaMetadata guards, and rename/save preservation', async () => {
    const db = createInMemoryMediaDb([
        {
            preview_key: 'preview/2026/trip/1.webp',
            folder_path: '2026/trip',
            etag: 'e1',
            duration_sec: null,
            taken_at: '2026-07-01T10:00:00.000Z',
            camera_model: 'Leica Q3',
            file_size: 2000000,
            content_hash: null,
            uploader_user_id: 5,
            latitude: 48.8566,
            longitude: 2.3522,
            views_count: 12,
            caption: 'Paris evening',
            caption_updated_by: 'alice',
            metadata_scanned_etag: 'orig-e1',
            location_cleared: false,
            created_at: '2026-07-02T12:00:00.000Z',
        },
    ]);
    const deps = { query: db.query, ensureTable: async () => {} };

    // 1. clearMediaLocation with folderPath creates tombstone row for legacy item with epoch created_at
    const clearLegacy = await clearMediaLocation(
        'preview/2026/trip/legacy.webp',
        {
            folderPath: '2026/trip',
            etag: 'e-legacy',
            query: db.query,
            ensureTable: async () => {},
        },
    );
    assert.equal(clearLegacy.ok, true);
    assert.equal(clearLegacy.updated, true);
    const legacyRow = db.meta.get('preview/2026/trip/legacy.webp');
    assert.equal(legacyRow.location_cleared, true);
    assert.equal(legacyRow.latitude, null);
    assert.equal(legacyRow.longitude, null);
    assert.equal(legacyRow.created_at, '1970-01-01T00:00:00Z');

    // 2. clearMediaLocation 1-arg backward compat updates existing row with location_cleared = true
    const clearExisting = await clearMediaLocation(
        'preview/2026/trip/1.webp',
        deps,
    );
    assert.equal(clearExisting.ok, true);
    assert.equal(clearExisting.updated, true);
    assert.equal(
        db.meta.get('preview/2026/trip/1.webp').location_cleared,
        true,
    );
    assert.equal(db.meta.get('preview/2026/trip/1.webp').latitude, null);

    // 3. backfillMediaMetadata MUST RESPECT location_cleared = true even with allowGpsWrite = true!
    const bfCleared = await backfillMediaMetadata(
        {
            previewKey: 'preview/2026/trip/1.webp',
            folderPath: '2026/trip',
            etag: 'e1',
            width: 400,
            height: 300,
            takenAt: '2025-01-01T00:00:00.000Z', // existing taken_at must NOT be overwritten
            cameraModel: 'Wrong Camera', // existing camera_model must NOT be overwritten
            contentHash: `v1:2000000:${'a'.repeat(64)}`, // NULL -> should be filled
            latitude: 55.7558,
            longitude: 37.6173,
            metadataScannedEtag: 'orig-e1-v2',
            allowGpsWrite: true,
        },
        deps,
    );
    assert.equal(bfCleared.gpsUpdated, false);
    assert.equal(bfCleared.metadataUpdated, true);
    assert.equal(bfCleared.dimensionsUpdated, true);
    const afterBf1 = db.meta.get('preview/2026/trip/1.webp');
    assert.equal(afterBf1.latitude, null);
    assert.equal(afterBf1.longitude, null);
    assert.equal(afterBf1.location_cleared, true);
    assert.equal(afterBf1.taken_at, '2026-07-01T10:00:00.000Z');
    assert.equal(afterBf1.camera_model, 'Leica Q3');
    assert.equal(afterBf1.content_hash, `v1:2000000:${'a'.repeat(64)}`);
    assert.equal(afterBf1.views_count, 12);
    assert.equal(afterBf1.caption, 'Paris evening');
    assert.equal(afterBf1.created_at, '2026-07-02T12:00:00.000Z');
    assert.equal(afterBf1.metadata_scanned_etag, 'orig-e1-v2');

    // 4. backfillMediaMetadata respects allowGpsWrite = false on brand new legacy insert
    const bfNoGps = await backfillMediaMetadata(
        {
            previewKey: 'preview/2026/trip/2.webp',
            folderPath: '2026/trip',
            etag: 'e2',
            takenAt: '2026-07-10T09:00:00.000Z',
            latitude: 55.7558,
            longitude: 37.6173,
            metadataScannedEtag: 'orig-e2',
            allowGpsWrite: false,
        },
        deps,
    );
    assert.equal(bfNoGps.metadataUpdated, true);
    assert.equal(bfNoGps.gpsUpdated, false);
    const row2 = db.meta.get('preview/2026/trip/2.webp');
    assert.equal(row2.latitude, null);
    assert.equal(row2.longitude, null);
    assert.equal(row2.created_at, '1970-01-01T00:00:00Z');

    // 5. batchSetMediaLocation sets coords on existing + legacy rows, preserves real created_at/views/caption, sets epoch on legacy
    const batchSet = await batchSetMediaLocation(
        {
            folderPath: '2026/trip',
            entries: [
                { previewKey: 'preview/2026/trip/1.webp', etag: 'e1' },
                { previewKey: 'preview/2026/trip/3.webp', etag: 'e3' },
                // Soft-deleted and wrong-folder entries must be silently ignored
                {
                    previewKey:
                        'preview/2026/trip/delete_9__deleteCreated_20260701.webp',
                    etag: 'edel',
                },
                { previewKey: 'preview/2026/other/1.webp', etag: 'eother' },
            ],
            latitude: 43.5855,
            longitude: 39.7231,
        },
        deps,
    );
    assert.equal(batchSet.updatedCount, 2);
    const row1AfterBatch = db.meta.get('preview/2026/trip/1.webp');
    assert.equal(row1AfterBatch.latitude, 43.5855);
    assert.equal(row1AfterBatch.longitude, 39.7231);
    assert.equal(row1AfterBatch.location_cleared, false);
    assert.equal(row1AfterBatch.views_count, 12);
    assert.equal(row1AfterBatch.caption, 'Paris evening');
    assert.equal(row1AfterBatch.created_at, '2026-07-02T12:00:00.000Z');
    assert.equal(row1AfterBatch.metadata_scanned_etag, 'orig-e1-v2');

    const row3AfterBatch = db.meta.get('preview/2026/trip/3.webp');
    assert.equal(row3AfterBatch.latitude, 43.5855);
    assert.equal(row3AfterBatch.location_cleared, false);
    assert.equal(row3AfterBatch.created_at, '1970-01-01T00:00:00Z');

    // Backfill MUST NOT overwrite existing manual coordinates!
    const bfExistingCoords = await backfillMediaMetadata(
        {
            previewKey: 'preview/2026/trip/1.webp',
            folderPath: '2026/trip',
            etag: 'e1',
            latitude: 10.0,
            longitude: 20.0,
            metadataScannedEtag: 'orig-e1-v3',
            allowGpsWrite: true,
        },
        deps,
    );
    assert.equal(bfExistingCoords.gpsUpdated, false);
    assert.equal(db.meta.get('preview/2026/trip/1.webp').latitude, 43.5855);

    // 6. batchSetMediaLocation with null/null clears coords and sets location_cleared = true
    const batchClear = await batchSetMediaLocation(
        {
            folderPath: '2026/trip',
            entries: [{ previewKey: 'preview/2026/trip/3.webp', etag: 'e3' }],
            latitude: null,
            longitude: null,
        },
        deps,
    );
    assert.equal(batchClear.updatedCount, 1);
    assert.equal(db.meta.get('preview/2026/trip/3.webp').latitude, null);
    assert.equal(
        db.meta.get('preview/2026/trip/3.webp').location_cleared,
        true,
    );

    // Rejects Null Island
    await assert.rejects(
        () =>
            batchSetMediaLocation(
                {
                    folderPath: '2026/trip',
                    entries: [{ previewKey: 'preview/2026/trip/1.webp' }],
                    latitude: 0,
                    longitude: 0,
                },
                deps,
            ),
        (err) => err.status === 400,
    );

    // 7. renameMediaMetadataKeys preserves metadata_scanned_etag AND location_cleared
    await renameMediaMetadataKeys(
        [
            {
                sourceKey: 'preview/2026/trip/3.webp',
                targetKey: 'preview/2026/trip/30.webp',
            },
            {
                sourceKey: 'preview/2026/trip/1.webp',
                targetKey: 'preview/2026/trip/10.webp',
            },
        ],
        { client: { query: db.query }, ensureTable: async () => {} },
    );
    assert.equal(
        db.meta.get('preview/2026/trip/30.webp').location_cleared,
        true,
    );
    assert.equal(
        db.meta.get('preview/2026/trip/10.webp').metadata_scanned_etag,
        'orig-e1-v3',
    );

    // 8. saveDimensions preserves location_cleared on same ETag and resets on new ETag
    await saveDimensions(
        'e3',
        400,
        300,
        {
            previewKey: 'preview/2026/trip/30.webp',
            folderPath: '2026/trip',
            latitude: 55.75,
            longitude: 37.61,
        },
        deps,
    );
    assert.equal(
        db.meta.get('preview/2026/trip/30.webp').location_cleared,
        true,
    );
    assert.equal(db.meta.get('preview/2026/trip/30.webp').latitude, null);

    await saveDimensions(
        'e3-replaced',
        400,
        300,
        {
            previewKey: 'preview/2026/trip/30.webp',
            folderPath: '2026/trip',
            latitude: 55.75,
            longitude: 37.61,
        },
        deps,
    );
    assert.equal(
        db.meta.get('preview/2026/trip/30.webp').location_cleared,
        false,
    );
    assert.equal(db.meta.get('preview/2026/trip/30.webp').latitude, 55.75);

    // 9. getFolderMediaMetadataForReconcile returns joined metadata + dimensions in 1 query
    const loaded = await getFolderMediaMetadataForReconcile('2026/trip', deps);
    assert.equal(loaded.get('preview/2026/trip/30.webp').width, 400);
    assert.equal(loaded.get('preview/2026/trip/30.webp').height, 300);
});

// =========================================================================
// 5. Enhanced Reconcile & JobQueue forceMetadataScan
// =========================================================================

test('jobQueue.publishReconcileJobSingleFlight & normalizeReconcileJob propagate forceMetadataScan', async () => {
    const insertedPayloads = [];
    const mockClient = {
        async query(sql, params = []) {
            const q = String(sql).replace(/\s+/g, ' ').trim();
            if (q.startsWith('SELECT pg_advisory_xact_lock')) {
                return { rows: [], rowCount: 0 };
            }
            if (q.startsWith('SELECT id')) {
                return { rows: [], rowCount: 0 };
            }
            if (q.startsWith('WITH inserted AS')) {
                insertedPayloads.push(JSON.parse(params[0]));
                return { rows: [{ pg_notify: '' }], rowCount: 1 };
            }
            throw new Error(`Unexpected SQL: ${q}`);
        },
    };

    const res1 = await publishReconcileJobSingleFlight(
        {
            jobType: 'gallery-reconcile',
            folderPath: '2026/trip',
            statusKey: 'processing/reconcile/2026/trip/j1.json',
            forceMetadataScan: true,
        },
        { client: mockClient, ensureJobsTable: async () => {} },
    );
    assert.equal(res1.enqueued, true);
    assert.equal(insertedPayloads[0].forceMetadataScan, true);

    const res2 = await publishReconcileJobSingleFlight(
        {
            jobType: 'gallery-reconcile',
            folderPath: '2026/trip',
            statusKey: 'processing/reconcile/2026/trip/j2.json',
        },
        { client: mockClient, ensureJobsTable: async () => {} },
    );
    assert.equal(res2.enqueued, true);
    assert.equal(insertedPayloads[1].forceMetadataScan, false);

    assert.equal(
        normalizeReconcileJob({
            folderPath: '2026/trip',
            statusKey: 'processing/reconcile/2026/trip/j1.json',
            forceMetadataScan: true,
        }).forceMetadataScan,
        true,
    );
    assert.equal(
        normalizeReconcileJob({
            folderPath: '2026/trip',
            statusKey: 'processing/reconcile/2026/trip/j2.json',
        }).forceMetadataScan,
        false,
    );
});

test('galleryReconcileJobProcessor: Range photo + streaming video backfill, WebP capped fallback, metadata_scanned_etag O(1) skip, forceMetadataScan & tombstone protection', async () => {
    const baseJpeg = await sharp({
        create: {
            width: 32,
            height: 24,
            channels: 3,
            background: { r: 40, g: 80, b: 120 },
        },
    })
        .jpeg()
        .toBuffer();
    const tiffMoscow = buildRichExifTiff({
        lat: 55.7558,
        lon: 37.6173,
        make: 'Sony',
        model: 'ILCE-7M4',
        dateTimeOriginal: '2026:07:15 14:22:10',
    });
    const smallGpsJpeg = wrapJpegWithExif(baseJpeg, tiffMoscow);
    // Pad past 256 KiB so reconcile exercises head 256 KiB + tail 64 KiB Range path
    const largeGpsJpeg = Buffer.concat([
        smallGpsJpeg,
        Buffer.alloc(350 * 1024, 0x11),
    ]);
    const expectedJpegHash = await computeFastContentFingerprint(largeGpsJpeg);

    // WebP with EXIF chunk placed AFTER 300 KiB of VP8 payload -> triggers capped fallback <= 25 MiB
    const tiffParis = buildRichExifTiff({
        lat: 48.8566,
        lon: 2.3522,
        make: 'Apple',
        model: 'iPhone 16 Pro',
        dateTimeOriginal: '2026:08:01 18:30:00',
    });
    const trailingExifWebp = buildWebpWithTrailingExif(300 * 1024, tiffParis);

    const previewWebp = await sharp({
        create: {
            width: 400,
            height: 300,
            channels: 3,
            background: { r: 20, g: 30, b: 40 },
        },
    })
        .webp()
        .toBuffer();

    const fakeVideoBuf = Buffer.alloc(200 * 1024, 0x5a);
    const expectedVideoHash = await computeFastContentFingerprint(fakeVideoBuf);

    // Pre-existing DB rows:
    // - 1.webp: legacy photo (no DB row at all) -> needs Range scan + dims backfill
    // - 2.webp: already scanned with matching ETag & dims -> O(1) SKIP on normal run
    // - 3.webp: location_cleared = true tombstone -> must NOT re-add GPS even on forceMetadataScan
    // - 4.webp: WebP with trailing EXIF past 256 KiB -> capped fallback recovers GPS + EXIF
    // - video_10.webp: existing video with original_video/2026/trip/10.mp4 -> streaming ffprobe + Range hash
    const db = createInMemoryMediaDb(
        [
            {
                preview_key: 'preview/2026/trip/2.webp',
                folder_path: '2026/trip',
                etag: 'p-e2',
                duration_sec: null,
                taken_at: '2026-06-01T10:00:00.000Z',
                camera_model: 'Canon R5',
                file_size: 1000,
                content_hash: `v1:1000:${'b'.repeat(64)}`,
                uploader_user_id: null,
                latitude: 40.0,
                longitude: 10.0,
                views_count: 3,
                caption: 'Already scanned',
                caption_updated_by: 'alice',
                metadata_scanned_etag: 'orig-e2',
                location_cleared: false,
                created_at: '2026-06-02T10:00:00.000Z',
            },
            {
                preview_key: 'preview/2026/trip/3.webp',
                folder_path: '2026/trip',
                etag: 'p-e3',
                duration_sec: null,
                taken_at: null,
                camera_model: null,
                file_size: null,
                content_hash: null,
                uploader_user_id: null,
                latitude: null,
                longitude: null,
                views_count: 0,
                caption: null,
                caption_updated_by: null,
                metadata_scanned_etag: null,
                location_cleared: true,
                created_at: '1970-01-01T00:00:00Z',
            },
        ],
        [
            { etag: 'p-e2', width: 400, height: 300 },
            { etag: 'p-e3', width: 400, height: 300 },
        ],
    );

    const s3Data = new Map([
        ['original_photo/2026/trip/1.jpg', largeGpsJpeg],
        ['original_photo/2026/trip/2.jpg', largeGpsJpeg],
        ['original_photo/2026/trip/3.jpg', largeGpsJpeg],
        ['original_photo/2026/trip/4.webp', trailingExifWebp],
        ['original_video/2026/trip/10.mp4', fakeVideoBuf],
        ['preview/2026/trip/1.webp', previewWebp],
        ['preview/2026/trip/4.webp', previewWebp],
        ['preview/2026/trip/video_10.webp', previewWebp],
    ]);

    const rangeCalls = [];
    const fullGetCalls = [];
    const videoProbes = [];
    const redisStatuses = [];
    const s3Statuses = [];

    const makeDeps = () => ({
        query: db.query,
        ensureTable: async () => {},
        getStripGpsByDefault: async () => false,
        listAllObjects: async (prefix) => {
            if (prefix === 'original_photo/2026/trip/') {
                return [
                    {
                        Key: 'original_photo/2026/trip/1.jpg',
                        ETag: '"orig-e1"',
                        Size: largeGpsJpeg.length,
                    },
                    {
                        Key: 'original_photo/2026/trip/2.jpg',
                        ETag: '"orig-e2"',
                        Size: largeGpsJpeg.length,
                    },
                    {
                        Key: 'original_photo/2026/trip/3.jpg',
                        ETag: '"orig-e3"',
                        Size: largeGpsJpeg.length,
                    },
                    {
                        Key: 'original_photo/2026/trip/4.webp',
                        ETag: '"orig-e4"',
                        Size: trailingExifWebp.length,
                    },
                ];
            }
            if (prefix === 'original_video/2026/trip/') {
                return [
                    {
                        Key: 'original_video/2026/trip/10.mp4',
                        ETag: '"vid-e10"',
                        Size: fakeVideoBuf.length,
                    },
                ];
            }
            if (prefix === 'preview/2026/trip/') {
                return [
                    {
                        Key: 'preview/2026/trip/1.webp',
                        ETag: '"p-e1"',
                        Size: previewWebp.length,
                    },
                    {
                        Key: 'preview/2026/trip/2.webp',
                        ETag: '"p-e2"',
                        Size: previewWebp.length,
                    },
                    {
                        Key: 'preview/2026/trip/3.webp',
                        ETag: '"p-e3"',
                        Size: previewWebp.length,
                    },
                    {
                        Key: 'preview/2026/trip/4.webp',
                        ETag: '"p-e4"',
                        Size: previewWebp.length,
                    },
                    {
                        Key: 'preview/2026/trip/video_10.webp',
                        ETag: '"p-v10"',
                        Size: previewWebp.length,
                    },
                ];
            }
            if (prefix.startsWith('screen-')) {
                const dir = prefix.split('/')[0];
                return ['1', '2', '3', '4'].map((n) => ({
                    Key: `${dir}/2026/trip/${n}.webp`,
                    ETag: `"s-${n}"`,
                }));
            }
            return [];
        },
        getObjectRangeBufferFromS3: async (key, start, end) => {
            rangeCalls.push({ key, start, end });
            const buf = s3Data.get(key) || Buffer.alloc(0);
            if (start >= buf.length) {
                return Buffer.alloc(0);
            }
            return buf.subarray(start, Math.min(buf.length, end + 1));
        },
        getObjectBufferFromS3: async (key) => {
            fullGetCalls.push(key);
            return s3Data.get(key) || Buffer.alloc(0);
        },
        getSignedUrlForKey: async (key) =>
            `https://s3.example/bucket/${key}?X-Amz-Signature=sig`,
        ffprobePresignedS3Url: async (url, opts) => {
            videoProbes.push({ url, demuxer: opts.demuxer });
            return {
                width: 1920,
                height: 1080,
                durationSec: 27,
                takenAt: '2026-07-16T09:15:00.000Z',
                location: { latitude: 43.5855, longitude: 39.7231 },
            };
        },
        setJobProgress: async (key, payload) => {
            redisStatuses.push({ key, ...payload });
        },
        uploadToS3: async (buf, key) => {
            if (key.endsWith('.json')) {
                s3Statuses.push(JSON.parse(buf.toString('utf8')));
            }
            return { ETag: '"status"' };
        },
        syncCardByPath: async () => {},
    });

    // --- Run 1: normal reconcile (forceMetadataScan: false) ---
    const r1 = await processGalleryReconcileJob(
        {
            folderPath: '2026/trip',
            statusKey: 'processing/reconcile/2026/trip/run1.json',
        },
        { deps: makeDeps() },
    );

    assert.equal(r1.total, 5);
    assert.equal(r1.processed, 5);
    assert.equal(r1.skipped, 1); // 2.jpg skipped O(1)!
    assert.equal(r1.scannedOriginals, 4);
    assert.equal(r1.videosScanned, 1);
    assert.equal(r1.metadataScanned, 4); // 1.jpg, 3.jpg, 4.webp, video_10
    assert.equal(r1.metadataUpdated, 4);
    assert.equal(r1.gpsBackfilled, 3); // 1.jpg, 4.webp, video_10 (3.jpg tombstoned!)
    assert.equal(r1.dimensionsBackfilled, 3); // p-e1, p-e4, p-v10
    assert.equal(r1.errors, 0);

    // 2.jpg MUST NOT have been fetched via Range or full GET!
    assert.equal(
        rangeCalls.some((c) => c.key === 'original_photo/2026/trip/2.jpg'),
        false,
    );
    // 1.jpg MUST use Range (NEVER full getObjectBufferFromS3!)
    assert.equal(
        fullGetCalls.includes('original_photo/2026/trip/1.jpg'),
        false,
    );
    assert.ok(
        rangeCalls.some(
            (c) => c.key === 'original_photo/2026/trip/1.jpg' && c.start === 0,
        ),
    );
    assert.ok(
        rangeCalls.some(
            (c) =>
                c.key === 'original_photo/2026/trip/1.jpg' &&
                c.start === largeGpsJpeg.length - 65536,
        ),
    );
    // 4.webp triggered capped fallback full read because EXIF was past 256 KiB
    assert.equal(
        fullGetCalls.includes('original_photo/2026/trip/4.webp'),
        true,
    );

    // Verify backfilled rows in DB
    const row1 = db.meta.get('preview/2026/trip/1.webp');
    assert.equal(row1.taken_at, '2026-07-15T14:22:10.000Z');
    assert.equal(row1.camera_model, 'Sony ILCE-7M4');
    assert.equal(row1.file_size, largeGpsJpeg.length);
    assert.equal(row1.content_hash, expectedJpegHash);
    assert.ok(Math.abs(row1.latitude - 55.7558) < 1e-4);
    assert.equal(row1.metadata_scanned_etag, 'orig-e1');
    assert.equal(row1.created_at, '1970-01-01T00:00:00Z');
    assert.deepEqual(db.dims.get('p-e1'), {
        etag: 'p-e1',
        width: 400,
        height: 300,
    });

    // 3.webp tombstone protected GPS while still backfilling EXIF!
    const row3 = db.meta.get('preview/2026/trip/3.webp');
    assert.equal(row3.location_cleared, true);
    assert.equal(row3.latitude, null);
    assert.equal(row3.longitude, null);
    assert.equal(row3.camera_model, 'Sony ILCE-7M4');
    assert.equal(row3.metadata_scanned_etag, 'orig-e3');

    // 4.webp trailing EXIF + GPS recovered via capped fallback
    const row4 = db.meta.get('preview/2026/trip/4.webp');
    assert.equal(row4.camera_model, 'Apple iPhone 16 Pro');
    assert.ok(Math.abs(row4.latitude - 48.8566) < 1e-4);

    // Video row backfilled via streaming ffprobePresignedS3Url + Range contentHash
    assert.equal(videoProbes.length, 1);
    assert.equal(videoProbes[0].demuxer, 'mov');
    const rowVid = db.meta.get('preview/2026/trip/video_10.webp');
    assert.equal(rowVid.duration_sec, 27);
    assert.equal(rowVid.taken_at, '2026-07-16T09:15:00.000Z');
    assert.equal(rowVid.file_size, fakeVideoBuf.length);
    assert.equal(rowVid.content_hash, expectedVideoHash);
    assert.equal(rowVid.latitude, 43.5855);
    assert.equal(rowVid.longitude, 39.7231);
    assert.equal(rowVid.metadata_scanned_etag, 'vid-e10');

    // Live Redis progress used job.statusKey and reported final 'done'
    assert.ok(
        redisStatuses.some(
            (s) =>
                s.key === 'processing/reconcile/2026/trip/run1.json' &&
                s.phase === 'metadata',
        ),
    );
    const finalS3 = s3Statuses[s3Statuses.length - 1];
    assert.equal(finalS3.status, 'done');
    assert.equal(finalS3.succeeded, 0);
    assert.equal(finalS3.created, 0);
    assert.equal(finalS3.gpsBackfilled, 3);
    assert.equal(finalS3.videosScanned, 1);

    // --- Run 2: repeat normal reconcile -> ALL 5 items O(1) skipped (0 Range / 0 video probes!) ---
    rangeCalls.length = 0;
    fullGetCalls.length = 0;
    videoProbes.length = 0;
    const r2 = await processGalleryReconcileJob(
        {
            folderPath: '2026/trip',
            statusKey: 'processing/reconcile/2026/trip/run2.json',
        },
        { deps: makeDeps() },
    );
    assert.equal(r2.skipped, 5);
    assert.equal(r2.metadataScanned, 0);
    assert.equal(rangeCalls.length, 0);
    assert.equal(fullGetCalls.length, 0);
    assert.equal(videoProbes.length, 0);

    // --- Run 3: forceMetadataScan: true -> re-scans all 5 items, STILL protects tombstoned 3.webp ---
    const r3 = await processGalleryReconcileJob(
        {
            folderPath: '2026/trip',
            statusKey: 'processing/reconcile/2026/trip/run3.json',
            forceMetadataScan: true,
        },
        { deps: makeDeps() },
    );
    assert.equal(r3.forceMetadataScan, true);
    assert.equal(r3.skipped, 0);
    assert.equal(r3.metadataScanned, 5);
    assert.equal(videoProbes.length, 1);
    assert.equal(db.meta.get('preview/2026/trip/3.webp').latitude, null);
    assert.equal(
        db.meta.get('preview/2026/trip/3.webp').location_cleared,
        true,
    );
});

test('galleryReconcileJobProcessor: stripGpsByDefault=true blocks GPS backfill while still filling EXIF/duration, and legacy videos without original_video/ fall back to video_1080/', async () => {
    const baseJpeg = await sharp({
        create: {
            width: 24,
            height: 24,
            channels: 3,
            background: { r: 10, g: 50, b: 90 },
        },
    })
        .jpeg()
        .toBuffer();
    const gpsJpeg = wrapJpegWithExif(
        baseJpeg,
        buildRichExifTiff({
            lat: 55.7558,
            lon: 37.6173,
            make: 'Nikon',
            model: 'Z8',
            dateTimeOriginal: '2026:05:10 11:00:00',
        }),
    );
    const previewWebp = await sharp({
        create: {
            width: 400,
            height: 400,
            channels: 3,
            background: { r: 10, g: 20, b: 30 },
        },
    })
        .webp()
        .toBuffer();
    const legacyVidBuf = Buffer.alloc(64 * 1024, 0x33);

    const db = createInMemoryMediaDb();
    const probedUrls = [];
    const res = await processGalleryReconcileJob(
        {
            folderPath: '2026/private',
            statusKey: 'processing/reconcile/2026/private/r-nogps.json',
        },
        {
            deps: {
                query: db.query,
                ensureTable: async () => {},
                getStripGpsByDefault: async () => true,
                listAllObjects: async (prefix) => {
                    if (prefix === 'original_photo/2026/private/') {
                        return [
                            {
                                Key: 'original_photo/2026/private/1.jpg',
                                ETag: '"o1"',
                                Size: gpsJpeg.length,
                            },
                        ];
                    }
                    if (prefix === 'original_video/2026/private/') {
                        return [];
                    }
                    if (prefix === 'video_1080/2026/private/') {
                        return [
                            {
                                Key: 'video_1080/2026/private/77.mp4',
                                ETag: '"v1080-77"',
                                Size: legacyVidBuf.length,
                            },
                        ];
                    }
                    if (prefix === 'preview/2026/private/') {
                        return [
                            {
                                Key: 'preview/2026/private/1.webp',
                                ETag: '"p1"',
                                Size: previewWebp.length,
                            },
                            {
                                Key: 'preview/2026/private/video_77.webp',
                                ETag: '"pv77"',
                                Size: previewWebp.length,
                            },
                        ];
                    }
                    if (prefix.startsWith('screen-')) {
                        const dir = prefix.split('/')[0];
                        return [
                            {
                                Key: `${dir}/2026/private/1.webp`,
                                ETag: '"s1"',
                            },
                        ];
                    }
                    return [];
                },
                getObjectRangeBufferFromS3: async (key, start, end) => {
                    const src =
                        key === 'original_photo/2026/private/1.jpg'
                            ? gpsJpeg
                            : legacyVidBuf;
                    return src.subarray(start, Math.min(src.length, end + 1));
                },
                getObjectBufferFromS3: async () => previewWebp,
                getSignedUrlForKey: async (key) =>
                    `https://s3.example/bucket/${key}?X-Amz-Signature=ok`,
                ffprobePresignedS3Url: async (url) => {
                    probedUrls.push(url);
                    return {
                        width: 1920,
                        height: 1080,
                        durationSec: 19,
                        takenAt: '2026-05-10T12:00:00.000Z',
                        location: { latitude: 55.7558, longitude: 37.6173 },
                    };
                },
                setJobProgress: async () => {},
                uploadToS3: async () => ({ ETag: '"st"' }),
                syncCardByPath: async () => {},
            },
        },
    );

    assert.equal(res.total, 2);
    assert.equal(res.metadataScanned, 2);
    assert.equal(res.videosScanned, 1);
    assert.equal(res.gpsBackfilled, 0);
    assert.equal(res.errors, 0);

    const photoRow = db.meta.get('preview/2026/private/1.webp');
    assert.equal(photoRow.camera_model, 'Nikon Z8');
    assert.equal(photoRow.taken_at, '2026-05-10T11:00:00.000Z');
    assert.equal(photoRow.latitude, null);
    assert.equal(photoRow.longitude, null);

    assert.equal(probedUrls.length, 1);
    assert.match(probedUrls[0], /video_1080\/2026\/private\/77\.mp4/);
    const vidRow = db.meta.get('preview/2026/private/video_77.webp');
    assert.equal(vidRow.duration_sec, 19);
    assert.equal(vidRow.taken_at, '2026-05-10T12:00:00.000Z');
    assert.equal(vidRow.latitude, null);
    assert.equal(vidRow.longitude, null);
    assert.equal(vidRow.metadata_scanned_etag, 'v1080-77');
});

test('Audit #457 regressions: normalizeMediaCoordinates rejects whitespace/arrays, Phase 1 rebuild preserves location_cleared/manual GPS/captions/views & skips derived GPS IFD3, and reconcile uses fail-closed skipCache GPS settings', async () => {
    // 1. Finding #6: normalizeMediaCoordinates never coerces whitespace/arrays/booleans to 0
    for (const [lat, lon] of [
        ['   ', 37.61],
        [[], 37.61],
        [false, 37.61],
        [true, 37.61],
        [{}, 37.61],
        [55.75, '   '],
        [55.75, []],
    ]) {
        assert.deepEqual(normalizeMediaCoordinates(lat, lon), {
            latitude: null,
            longitude: null,
        });
    }
    assert.deepEqual(normalizeMediaCoordinates(' 55.7558 ', ' 37.6173 '), {
        latitude: 55.7558,
        longitude: 37.6173,
    });

    // 2. Finding #3: Reconcile Phase 1 regenerating missing preview/*.webp preserves
    //    location_cleared tombstone, manual GPS, views_count, caption, uploader_user_id, created_at,
    //    updates media_metadata.etag + media_dimensions, and omits GPS IFD3 when location_cleared=true!
    const baseJpeg = await sharp({
        create: {
            width: 32,
            height: 24,
            channels: 3,
            background: { r: 25, g: 55, b: 85 },
        },
    })
        .jpeg()
        .toBuffer();
    const moscowJpeg = wrapJpegWithExif(
        baseJpeg,
        buildRichExifTiff({
            lat: 55.7558,
            lon: 37.6173,
            make: 'Sony',
            model: 'ILCE-7M4',
            dateTimeOriginal: '2026:07:15 14:22:10',
        }),
    );

    const db = createInMemoryMediaDb([
        {
            preview_key: 'preview/2026/trip/cleared.webp',
            folder_path: '2026/trip',
            etag: 'old-cleared-etag',
            duration_sec: null,
            taken_at: null,
            camera_model: null,
            file_size: null,
            content_hash: null,
            uploader_user_id: 9,
            latitude: null,
            longitude: null,
            views_count: 15,
            caption: 'Cleared location photo',
            caption_updated_by: 'alice',
            metadata_scanned_etag: null,
            location_cleared: true,
            created_at: '2026-07-01T10:00:00.000Z',
        },
        {
            preview_key: 'preview/2026/trip/manual.webp',
            folder_path: '2026/trip',
            etag: 'old-manual-etag',
            duration_sec: null,
            taken_at: null,
            camera_model: null,
            file_size: null,
            content_hash: null,
            uploader_user_id: 11,
            latitude: 48.8566,
            longitude: 2.3522,
            views_count: 7,
            caption: 'Manual Paris pin',
            caption_updated_by: 'bob',
            metadata_scanned_etag: null,
            location_cleared: false,
            created_at: '2026-07-02T10:00:00.000Z',
        },
    ]);

    const uploadedWebps = new Map();
    const recRes = await processGalleryReconcileJob(
        {
            folderPath: '2026/trip',
            statusKey: 'processing/reconcile/2026/trip/phase1-tombstone.json',
        },
        {
            deps: {
                query: db.query,
                ensureTable: async () => {},
                getStripGpsByDefault: async () => false,
                getStripGpsDerived: async () => false,
                listAllObjects: async (prefix) =>
                    prefix === 'original_photo/2026/trip/'
                        ? [
                              {
                                  Key: 'original_photo/2026/trip/cleared.jpg',
                                  ETag: '"orig-cleared"',
                                  Size: moscowJpeg.length,
                              },
                              {
                                  Key: 'original_photo/2026/trip/manual.jpg',
                                  ETag: '"orig-manual"',
                                  Size: moscowJpeg.length,
                              },
                          ]
                        : [],
                getObjectBufferFromS3: async () => moscowJpeg,
                uploadToS3: async (buf, key) => {
                    if (key.endsWith('.webp')) {
                        uploadedWebps.set(key, Buffer.from(buf));
                    }
                    return {
                        ETag: key.includes('cleared')
                            ? '"new-cleared-etag"'
                            : '"new-manual-etag"',
                    };
                },
                setJobProgress: async () => {},
                syncCardByPath: async () => {},
            },
        },
    );

    assert.equal(recRes.errors, 0);
    assert.equal(recRes.created, 8); // 2 photos × 4 derivatives

    // Cleared photo: derived WebPs MUST NOT contain GPS IFD3, DB row keeps tombstone + caption + views + updated etag
    assert.equal(
        hasLocation(uploadedWebps.get('preview/2026/trip/cleared.webp')),
        false,
        'Regenerated preview for location_cleared photo must not embed GPS IFD3',
    );
    assert.equal(
        hasLocation(uploadedWebps.get('screen-1280/2026/trip/cleared.webp')),
        false,
        'Regenerated screen for location_cleared photo must not embed GPS IFD3',
    );
    const clearedRow = db.meta.get('preview/2026/trip/cleared.webp');
    assert.equal(clearedRow.etag, 'new-cleared-etag');
    assert.equal(clearedRow.location_cleared, true);
    assert.equal(clearedRow.latitude, null);
    assert.equal(clearedRow.longitude, null);
    assert.equal(clearedRow.views_count, 15);
    assert.equal(clearedRow.caption, 'Cleared location photo');
    assert.equal(clearedRow.caption_updated_by, 'alice');
    assert.equal(clearedRow.uploader_user_id, 9);
    assert.equal(clearedRow.created_at, '2026-07-01T10:00:00.000Z');
    assert.equal(clearedRow.camera_model, 'Sony ILCE-7M4');
    assert.ok(db.dims.get('new-cleared-etag'));

    // Manual GPS photo: Phase 1 rebuild MUST NOT overwrite manual Paris coords with EXIF Moscow coords!
    const manualRow = db.meta.get('preview/2026/trip/manual.webp');
    assert.equal(manualRow.etag, 'new-manual-etag');
    assert.equal(manualRow.latitude, 48.8566);
    assert.equal(manualRow.longitude, 2.3522);
    assert.equal(manualRow.views_count, 7);
    assert.equal(manualRow.caption, 'Manual Paris pin');
    assert.equal(manualRow.uploader_user_id, 11);
    assert.equal(manualRow.created_at, '2026-07-02T10:00:00.000Z');

    // 3. Finding #4 & #3 SQL source guards: skipCache: true + fail-closed catch(() => true),
    //    and saveDimensions guards NULL -> non-null etag transition with IS NOT NULL
    const [reconcileSrc, mediaDimsSrc] = await Promise.all([
        fs.readFile(
            path.resolve(
                process.cwd(),
                'workers',
                'galleryReconcileJobProcessor.js',
            ),
            'utf8',
        ),
        fs.readFile(
            path.resolve(process.cwd(), 'utils', 'mediaDimensions.js'),
            'utf8',
        ),
    ]);
    assert.match(
        reconcileSrc,
        /getStripGpsByDefault\(\{\s*skipCache:\s*true\s*\}\)\.catch\(\s*\(\)\s*=>\s*true,?\s*\)/,
    );
    assert.match(
        reconcileSrc,
        /getStripGpsDerived\(\{\s*skipCache:\s*true\s*\}\)\.catch\(\s*\(\)\s*=>\s*true,?\s*\)/,
    );
    assert.equal(
        /WHEN public\.media_metadata\.etag IS DISTINCT FROM EXCLUDED\.etag/.test(
            mediaDimsSrc,
        ),
        false,
        'Every ETag-change reset branch in saveDimensions must guard with etag IS NOT NULL AND',
    );
});

after(async () => {
    await pool.end().catch(() => {});
});
