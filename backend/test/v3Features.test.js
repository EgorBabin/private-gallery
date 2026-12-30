import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import pool from '../db.js';
import {
    STRIP_GPS_DERIVED_SETTING_KEY,
    STRIP_GPS_SETTING_KEY,
    getAppConfig,
    getStripGpsDerived,
    invalidateAppConfigCache,
    resolveDefaultStripGpsDerived,
    setStripGpsDerived,
} from '../utils/appConfig.js';
import {
    buildGpsIfd3Exif,
    getMediaMetadataForPreviews,
    incrementMediaViews,
    renameMediaMetadataKeys,
    sanitizeMediaCaption,
    saveDimensions,
    setMediaCaption,
} from '../utils/mediaDimensions.js';
import {
    createDropLink,
    hashDropToken,
    listAllActiveDropLinks,
    listDropLinksByFolder,
    pruneExpiredDropLinks,
    releaseDropSlots,
    reserveDropSlots,
    resolveActiveDropByToken,
    revokeDropLink,
    revokeDropLinksByFolder,
    sanitizeGuestName,
} from '../utils/dropStore.js';
import { extractLocation, hasLocation } from '../utils/stripLocation.js';
import { sanitizeOriginalUrl } from '../utils/logger.js';
import {
    buildFastPathRemuxArgs,
    buildTranscodeArgs,
} from '../utils/videoProcessor.js';
import { processPhotoJob } from '../workers/photoJobProcessor.js';
import { processVideoJob } from '../workers/videoJobProcessor.js';
import { processGalleryReconcileJob } from '../workers/galleryReconcileJobProcessor.js';
import { startShareLinksPruner } from '../worker.js';
import { createAdminRouter } from '../routes/admin.js';
import {
    computeYearReviewSeason,
    createGalleryRouter,
} from '../routes/gallery.js';
import { createShareRouter } from '../routes/share.js';
import { createDropRouter } from '../routes/drop.js';
import {
    completeMultipartSession,
    createDropLinkRequest,
    handleMediaUploadRequest,
    validatePhotoMagicBuffer,
} from '../routes/galleryEdit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..', '..');

async function withTestServer(app, fn) {
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    try {
        return await fn(`http://127.0.0.1:${port}`);
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
    }
}

function makeResMock() {
    return {
        statusCode: 200,
        headers: {},
        body: null,
        headersSent: false,
        writableEnded: false,
        set(k, v) {
            this.headers[String(k).toLowerCase()] = v;
            return this;
        },
        status(code) {
            this.statusCode = code;
            return this;
        },
        json(payload) {
            this.body = payload;
            this.headersSent = true;
            this.writableEnded = true;
            return this;
        },
        end() {
            this.headersSent = true;
            this.writableEnded = true;
            return this;
        },
    };
}

function buildTiffWithGps(lat, lon) {
    const absLat = Math.abs(lat);
    const latDeg = Math.floor(absLat);
    const latMin = Math.floor((absLat - latDeg) * 60);
    const latSec = Math.round(((absLat - latDeg) * 60 - latMin) * 60 * 100);
    const absLon = Math.abs(lon);
    const lonDeg = Math.floor(absLon);
    const lonMin = Math.floor((absLon - lonDeg) * 60);
    const lonSec = Math.round(((absLon - lonDeg) * 60 - lonMin) * 60 * 100);

    const buf = Buffer.alloc(160, 0);
    buf.write('II', 0, 'latin1');
    buf.writeUInt16LE(42, 2);
    buf.writeUInt32LE(8, 4);
    // IFD0: 1 entry -> GPS IFD pointer at offset 26
    buf.writeUInt16LE(1, 8);
    buf.writeUInt16LE(0x8825, 10);
    buf.writeUInt16LE(4, 12);
    buf.writeUInt32LE(1, 14);
    buf.writeUInt32LE(26, 18);
    buf.writeUInt32LE(0, 22);
    // GPS IFD at offset 26: 4 entries
    buf.writeUInt16LE(4, 26);
    // 1: GPSLatitudeRef
    buf.writeUInt16LE(1, 28);
    buf.writeUInt16LE(2, 30);
    buf.writeUInt32LE(2, 32);
    buf.write(`${lat >= 0 ? 'N' : 'S'}\0`, 36, 'latin1');
    // 2: GPSLatitude at offset 80
    buf.writeUInt16LE(2, 40);
    buf.writeUInt16LE(5, 42);
    buf.writeUInt32LE(3, 44);
    buf.writeUInt32LE(80, 48);
    // 3: GPSLongitudeRef
    buf.writeUInt16LE(3, 52);
    buf.writeUInt16LE(2, 54);
    buf.writeUInt32LE(2, 56);
    buf.write(`${lon >= 0 ? 'E' : 'W'}\0`, 60, 'latin1');
    // 4: GPSLongitude at offset 104
    buf.writeUInt16LE(4, 64);
    buf.writeUInt16LE(5, 66);
    buf.writeUInt32LE(3, 68);
    buf.writeUInt32LE(104, 72);
    buf.writeUInt32LE(0, 76);
    // Lat rationals
    buf.writeUInt32LE(latDeg, 80);
    buf.writeUInt32LE(1, 84);
    buf.writeUInt32LE(latMin, 88);
    buf.writeUInt32LE(1, 92);
    buf.writeUInt32LE(latSec, 96);
    buf.writeUInt32LE(100, 100);
    // Lon rationals
    buf.writeUInt32LE(lonDeg, 104);
    buf.writeUInt32LE(1, 108);
    buf.writeUInt32LE(lonMin, 112);
    buf.writeUInt32LE(1, 116);
    buf.writeUInt32LE(lonSec, 120);
    buf.writeUInt32LE(100, 124);
    return buf;
}

function wrapJpegWithApp1Exif(jpegBuf, tiffBuf) {
    const exifHeader = Buffer.from('Exif\0\0', 'latin1');
    const payload = Buffer.concat([exifHeader, tiffBuf]);
    const app1 = Buffer.alloc(4 + payload.length);
    app1[0] = 0xff;
    app1[1] = 0xe1;
    app1.writeUInt16BE(payload.length + 2, 2);
    payload.copy(app1, 4);
    return Buffer.concat([jpegBuf.subarray(0, 2), app1, jpegBuf.subarray(2)]);
}

async function createGpsJpegBuffer(lat = 55.7558, lon = 37.6173) {
    const baseJpeg = await sharp({
        create: {
            width: 32,
            height: 24,
            channels: 3,
            background: { r: 20, g: 80, b: 140 },
        },
    })
        .jpeg()
        .toBuffer();
    return wrapJpegWithApp1Exif(baseJpeg, buildTiffWithGps(lat, lon));
}

// =========================================================================
// 1. Schema, Server Mounting, Caddy, Docker Compose, .env.example & Pure LF
// =========================================================================

test('V3 schema, server mount ordering, Caddyfile, Compose, .env.example, and pure LF endings', async () => {
    const filesToCheckLf = [
        'db/init/01-create-tables.sql',
        'backend/utils/schema.js',
        'backend/utils/appConfig.js',
        'backend/utils/mediaDimensions.js',
        'backend/utils/dropStore.js',
        'backend/utils/logger.js',
        'backend/routes/drop.js',
        'backend/routes/gallery.js',
        'backend/routes/galleryEdit.js',
        'backend/routes/admin.js',
        'backend/routes/share.js',
        'backend/workers/photoJobProcessor.js',
        'backend/workers/videoJobProcessor.js',
        'backend/workers/galleryReconcileJobProcessor.js',
        'backend/utils/videoProcessor.js',
        'backend/worker.js',
        'backend/server.js',
        'caddy/Caddyfile',
        'docker-compose.yaml',
        '.env.example',
    ];

    const contents = new Map();
    for (const rel of filesToCheckLf) {
        const text = await fs.readFile(path.join(repoRoot, rel), 'utf8');
        assert.equal(
            text.includes('\r'),
            false,
            `${rel} must use pure LF line endings`,
        );
        contents.set(rel, text);
    }

    const initSql = contents.get('db/init/01-create-tables.sql');
    const schemaJs = contents.get('backend/utils/schema.js');
    for (const src of [initSql, schemaJs]) {
        assert.match(src, /views_count integer NOT NULL DEFAULT 0/);
        assert.match(src, /caption text/);
        assert.match(src, /caption_updated_by text/);
        assert.match(src, /idx_media_metadata_taken_at/);
        assert.match(src, /idx_media_metadata_on_this_day/);
        assert.match(src, /AT TIME ZONE 'UTC'/);
        assert.match(src, /idx_media_metadata_captioned/);
        assert.match(src, /CREATE TABLE IF NOT EXISTS public\.drop_links/);
        assert.match(src, /max_files integer NOT NULL DEFAULT 50/);
        assert.match(src, /uploaded_count integer NOT NULL DEFAULT 0/);
        assert.match(src, /idx_drop_links_folder_active/);
        assert.match(src, /strip_gps_derived boolean/);
    }
    assert.match(schemaJs, /pg_advisory_xact_lock\(732910458\)/);

    const serverJs = contents.get('backend/server.js');
    assert.match(serverJs, /DROP_RATE_LIMIT_PER_MINUTE/);
    assert.match(serverJs, /DROP_UPLOAD_PATH_RE/);
    const dropMountIdx = serverJs.indexOf("app.use('/api/drop'");
    const jsonIdx = serverJs.indexOf('app.use(express.json())');
    const sessionIdx = serverJs.indexOf('session({');
    const csrfIdx = serverJs.indexOf('app.use(csrfProtection)');
    assert.ok(dropMountIdx > 0, '/api/drop must be mounted in server.js');
    assert.ok(
        dropMountIdx < jsonIdx &&
            dropMountIdx < sessionIdx &&
            dropMountIdx < csrfIdx,
        '/api/drop must be mounted BEFORE express.json(), session(), and csrfProtection',
    );

    const caddyfile = contents.get('caddy/Caddyfile');
    assert.match(caddyfile, /@drop path \/drop\/\* \/api\/drop\/\*/);
    assert.match(caddyfile, /@dropCi path_regexp \(\?i\)\^\/\(api\/\)\?drop/);
    const dropHandleBlock = caddyfile.match(
        /handle \/api\/drop\/\* \{[\s\S]*?\n\t\}/,
    )?.[0];
    assert.ok(
        dropHandleBlock,
        'Caddyfile must wrap @dropUpload and fallback handle inside handle /api/drop/*',
    );
    assert.match(dropHandleBlock, /@dropUpload path_regexp/);
    assert.match(dropHandleBlock, /handle @dropUpload \{/);
    assert.match(dropHandleBlock, /CADDY_MAX_DROP_UPLOAD_BODY_SIZE:150MB/);
    assert.match(dropHandleBlock, /\n\t\thandle \{\n[\s\S]*?max_size 1MB/);
    assert.match(
        caddyfile,
        /@other not path_regexp \(\?i\)\^\(\/\(share\|drop\)/,
    );

    const composeYaml = contents.get('docker-compose.yaml');
    assert.match(composeYaml, /CADDY_MAX_DROP_UPLOAD_BODY_SIZE:-150MB/);
    assert.match(composeYaml, /STRIP_GPS_DERIVED:-true/);

    const envExample = contents.get('.env.example');
    assert.match(envExample, /DROP_RATE_LIMIT_PER_MINUTE=30/);
    assert.match(envExample, /CADDY_MAX_DROP_UPLOAD_BODY_SIZE=150MB/);
    assert.match(envExample, /STRIP_GPS_DERIVED=true/);
});

// =========================================================================
// 2. 2-Switch GPS Policy: appConfig, Admin, Upload, Photo, Reconcile & Video
// =========================================================================

test('2-switch GPS policy: appConfig, Admin settings, upload propagation, derived WebP GPS & FFmpeg args', async () => {
    invalidateAppConfigCache();

    // A. appConfig stripGpsDerived default, env override, DB persistence, caching, public exclusion
    assert.equal(resolveDefaultStripGpsDerived({}), true);
    assert.equal(
        resolveDefaultStripGpsDerived({ STRIP_GPS_DERIVED: 'false' }),
        false,
    );
    assert.equal(
        resolveDefaultStripGpsDerived({ STRIP_GPS_DERIVED: 'true' }),
        true,
    );

    const settings = new Map();
    let reads = 0;
    const mockQuery = async (sql, params = []) => {
        const q = sql.trim();
        if (q.startsWith('SELECT key, value')) {
            reads += 1;
            const keys = params[0] || [];
            return {
                rows: keys
                    .filter((k) => settings.has(k))
                    .map((k) => ({ key: k, value: settings.get(k) })),
            };
        }
        if (q.startsWith('INSERT INTO public.app_settings')) {
            settings.set(params[0], params[1]);
            return { rows: [], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL: ${q}`);
    };

    assert.equal(
        await getStripGpsDerived({
            query: mockQuery,
            ensureSchema: async () => {},
            env: {},
        }),
        true,
    );
    await assert.rejects(
        () =>
            setStripGpsDerived('nope', {
                query: mockQuery,
                ensureSchema: async () => {},
            }),
        (err) => err?.code === 'INVALID_STRIP_GPS',
    );

    let now = 2_000_000;
    await setStripGpsDerived(false, {
        query: mockQuery,
        ensureSchema: async () => {},
        useCache: true,
        now: () => now,
    });
    assert.equal(settings.get(STRIP_GPS_DERIVED_SETTING_KEY), 'false');
    const readsBefore = reads;
    assert.equal(
        await getStripGpsDerived({
            query: mockQuery,
            ensureSchema: async () => {},
            useCache: true,
            now: () => now + 5_000,
        }),
        false,
    );
    assert.equal(reads, readsBefore);
    invalidateAppConfigCache();

    // Public getAppConfig NEVER exposes GPS policy switches
    const pubCfg = await getAppConfig({
        query: mockQuery,
        ensureSchema: async () => {},
    });
    assert.equal('stripGpsOriginals' in pubCfg, false);
    assert.equal('stripGpsDerived' in pubCfg, false);
    assert.equal('stripGpsByDefault' in pubCfg, false);

    // B. Admin GET/PUT /api/admin/settings supports both switches + alias + conflict validation
    let savedOriginals = false;
    let savedDerived = true;
    const adminApp = express();
    adminApp.use(express.json());
    adminApp.use((req, _res, next) => {
        req.session = { user: { id: 1, username: 'admin', role: 'admin' } };
        next();
    });
    adminApp.use(
        '/api/admin',
        createAdminRouter({
            getAppConfig: async () => ({
                language: 'ru',
                appName: 'Галерея',
                appShortName: 'Галерея',
            }),
            setUiLanguage: async (l) => l,
            getStripGpsByDefault: async () => savedOriginals,
            setStripGpsByDefault: async (v) => {
                savedOriginals = v;
                return v;
            },
            getStripGpsDerived: async () => savedDerived,
            setStripGpsDerived: async (v) => {
                savedDerived = v;
                return v;
            },
            logAction: () => {},
        }),
    );

    await withTestServer(adminApp, async (baseUrl) => {
        const g1 = await (await fetch(`${baseUrl}/api/admin/settings`)).json();
        assert.equal(g1.stripGpsOriginals, false);
        assert.equal(g1.stripGpsDerived, true);
        assert.equal(g1.stripGpsByDefault, false);

        const conflict = await fetch(`${baseUrl}/api/admin/settings`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                stripGpsOriginals: true,
                stripGpsByDefault: false,
            }),
        });
        assert.equal(conflict.status, 400);

        const badDerived = await fetch(`${baseUrl}/api/admin/settings`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ stripGpsDerived: 'false' }),
        });
        assert.equal(badDerived.status, 400);

        const put1 = await fetch(`${baseUrl}/api/admin/settings`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                stripGpsOriginals: false,
                stripGpsDerived: false,
            }),
        });
        assert.equal(put1.status, 200);
        const put1Json = await put1.json();
        assert.equal(put1Json.stripGpsOriginals, false);
        assert.equal(put1Json.stripGpsDerived, false);
        assert.equal(put1Json.stripGpsByDefault, false);
    });

    // C. LIVE Sharp: photoJobProcessor & galleryReconcileJobProcessor 2-switch GPS behavior
    const gpsJpeg = await createGpsJpegBuffer(55.7558, 37.6173);
    assert.equal(hasLocation(gpsJpeg), true);
    assert.ok(buildGpsIfd3Exif(55.7558, 37.6173));
    assert.equal(buildGpsIfd3Exif(0, 0), null);

    // 1) stripGps: false, stripGpsDerived: false -> derived WebP KEEPS GPS!
    const derivedWithGps = [];
    await processPhotoJob(
        {
            jobType: 'photo-upload',
            folderPath: '2026/trip',
            baseName: '101',
            sourceKey: 'original_photo/2026/trip/101.jpg',
            originalKey: 'original_photo/2026/trip/101.jpg',
            statusKey: 'processing/2026/trip/101.json',
            stripGps: false,
            stripGpsDerived: false,
            saveMapCoords: true,
        },
        {
            deps: {
                getObjectBufferFromS3: async () => gpsJpeg,
                uploadToS3: async (buf, key) => {
                    if (key.endsWith('.webp')) {
                        derivedWithGps.push(Buffer.from(buf));
                    }
                    return { ETag: '"e101"' };
                },
                deleteFromS3: async () => {},
                setJobProgress: async () => {},
                saveDimensions: async () => {},
                syncCardByPath: async () => {},
            },
        },
    );
    assert.equal(derivedWithGps.length, 4);
    for (const buf of derivedWithGps) {
        assert.equal(hasLocation(buf), true);
        const loc = extractLocation(buf);
        assert.ok(loc);
        assert.ok(Math.abs(loc.latitude - 55.7558) < 1e-3);
        assert.ok(Math.abs(loc.longitude - 37.6173) < 1e-3);
    }

    // 2) stripGps: false, stripGpsDerived: true -> derived WebP is 100% metadata-free!
    const derivedStripped = [];
    await processPhotoJob(
        {
            jobType: 'photo-upload',
            folderPath: '2026/trip',
            baseName: '102',
            sourceKey: 'original_photo/2026/trip/102.jpg',
            originalKey: 'original_photo/2026/trip/102.jpg',
            statusKey: 'processing/2026/trip/102.json',
            stripGps: false,
            stripGpsDerived: true,
            saveMapCoords: true,
        },
        {
            deps: {
                getObjectBufferFromS3: async () => gpsJpeg,
                uploadToS3: async (buf, key) => {
                    if (key.endsWith('.webp')) {
                        derivedStripped.push(Buffer.from(buf));
                    }
                    return { ETag: '"e102"' };
                },
                deleteFromS3: async () => {},
                setJobProgress: async () => {},
                saveDimensions: async () => {},
                syncCardByPath: async () => {},
            },
        },
    );
    assert.equal(derivedStripped.length, 4);
    for (const buf of derivedStripped) {
        assert.equal(hasLocation(buf), false);
        assert.equal(extractLocation(buf), null);
    }

    // 3) stripGps: true, stripGpsDerived: false -> NEVER re-injects DB coords into derived WebP!
    const cleanJpeg = await sharp({
        create: {
            width: 24,
            height: 24,
            channels: 3,
            background: { r: 90, g: 40, b: 10 },
        },
    })
        .jpeg()
        .toBuffer();
    const derivedFromStrippedOrig = [];
    await processPhotoJob(
        {
            jobType: 'photo-upload',
            folderPath: '2026/trip',
            baseName: '103',
            sourceKey: 'original_photo/2026/trip/103.jpg',
            originalKey: 'original_photo/2026/trip/103.jpg',
            statusKey: 'processing/2026/trip/103.json',
            stripGps: true,
            stripGpsDerived: false,
            saveMapCoords: true,
            latitude: 55.7558,
            longitude: 37.6173,
        },
        {
            deps: {
                getObjectBufferFromS3: async () => cleanJpeg,
                uploadToS3: async (buf, key) => {
                    if (key.endsWith('.webp')) {
                        derivedFromStrippedOrig.push(Buffer.from(buf));
                    }
                    return { ETag: '"e103"' };
                },
                deleteFromS3: async () => {},
                setJobProgress: async () => {},
                saveDimensions: async () => {},
                syncCardByPath: async () => {},
            },
        },
    );
    assert.equal(derivedFromStrippedOrig.length, 4);
    for (const buf of derivedFromStrippedOrig) {
        assert.equal(hasLocation(buf), false);
    }

    // 4) galleryReconcileJobProcessor preserves derived GPS only when both switches are false
    const recDerivedKeep = [];
    await processGalleryReconcileJob(
        {
            folderPath: '2026/trip',
            statusKey: 'processing/reconcile/2026/trip/v3rec1.json',
        },
        {
            deps: {
                getStripGpsByDefault: async () => false,
                getStripGpsDerived: async () => false,
                listAllObjects: async (prefix) =>
                    prefix.startsWith('original_photo/')
                        ? [{ Key: 'original_photo/2026/trip/88.jpg' }]
                        : [],
                getObjectBufferFromS3: async () => gpsJpeg,
                uploadToS3: async (buf, key) => {
                    if (key.endsWith('.webp')) {
                        recDerivedKeep.push(Buffer.from(buf));
                    }
                    return { ETag: '"rec-88"' };
                },
                saveDimensions: async () => {},
                syncCardByPath: async () => {},
            },
        },
    );
    assert.equal(recDerivedKeep.length, 4);
    for (const buf of recDerivedKeep) {
        assert.equal(hasLocation(buf), true);
    }

    // D. videoProcessor args + videoJobProcessor propagation
    const sampleMeta = {
        demuxer: 'mov',
        containerFamily: 'isobmff',
        videoCodec: 'h264',
        pixFmt: 'yuv420p',
        profile: 'High',
        level: 40,
        sar: '1:1',
        videoBitrate: 2_000_000,
        fps: 30,
        audioCodec: 'aac',
        hasAudio: true,
        audioChannels: 2,
        rotation: 0,
        rotationSource: 'none',
        duration: 12,
        width: 1920,
        height: 1080,
        displayWidth: 1920,
        displayHeight: 1080,
        isHdrOr10Bit: false,
    };
    const rendition = {
        size: 1080,
        targetWidth: 1920,
        targetHeight: 1080,
        crf: 23,
        maxrate: '5M',
        maxrateBps: 5_000_000,
        bufsize: '10M',
    };

    const defaultFast = buildFastPathRemuxArgs(
        '/in.mp4',
        '/out.mp4',
        sampleMeta,
    );
    assert.ok(defaultFast.args.includes('-map_metadata'));
    assert.equal(
        defaultFast.args[defaultFast.args.indexOf('-map_metadata') + 1],
        '-1',
    );
    assert.ok(defaultFast.args.some((a) => String(a).includes('filter_units')));

    const keepFast = buildFastPathRemuxArgs('/in.mp4', '/out.mp4', sampleMeta, {
        stripMetadata: false,
        stripSei: false,
    });
    assert.equal(
        keepFast.args[keepFast.args.indexOf('-map_metadata') + 1],
        '0',
    );
    assert.equal(
        keepFast.args[keepFast.args.indexOf('-map_metadata:s') + 1],
        '0',
    );
    assert.ok(keepFast.args.includes('+use_metadata_tags+faststart'));
    assert.equal(
        keepFast.args.some((a) => String(a).includes('filter_units')),
        false,
    );

    const defaultTx = buildTranscodeArgs(
        '/in.mp4',
        '/out.mp4',
        sampleMeta,
        rendition,
        '/tmp/p.txt',
    );
    assert.equal(defaultTx[defaultTx.indexOf('-map_metadata') + 1], '-1');

    const keepTx = buildTranscodeArgs(
        '/in.mp4',
        '/out.mp4',
        sampleMeta,
        rendition,
        '/tmp/p.txt',
        { stripMetadata: false },
    );
    assert.equal(keepTx[keepTx.indexOf('-map_metadata') + 1], '0');
    assert.ok(keepTx.includes('+use_metadata_tags+faststart'));

    // videoJobProcessor passes stripMetadata=false, stripSei=false ONLY when stripGps=false && stripGpsDerived=false
    const remuxCalls = [];
    const transcodeCalls = [];
    const runVideoCase = async ({
        stripGps,
        stripGpsDerived,
        forceTranscode = false,
    }) => {
        const fakeCover = await sharp({
            create: {
                width: 64,
                height: 64,
                channels: 3,
                background: { r: 10, g: 20, b: 30 },
            },
        })
            .png()
            .toBuffer();
        await processVideoJob(
            {
                jobType: 'video-upload',
                folderPath: '2026/trip',
                baseName: 'video_10',
                bareName: '10',
                origExt: '.mp4',
                sourceKey: 'original_video/2026/trip/10.mp4',
                originalVideoKey: 'original_video/2026/trip/10.mp4',
                statusKey: 'processing/2026/trip/video_10.json',
                stripGps,
                stripGpsDerived,
            },
            {
                deps: {
                    headObjectMeta: async () => ({
                        exists: true,
                        size: 1024,
                        uid: 'u1',
                    }),
                    checkTmpDiskSpace: async () => ({ ok: true }),
                    downloadS3ToFile: async (_k, dst) => {
                        await fs.writeFile(dst, Buffer.alloc(1024, 1));
                        return { size: 1024 };
                    },
                    probeAndValidateVideo: async () => ({
                        ...sampleMeta,
                        videoCodec: forceTranscode ? 'hevc' : 'h264',
                        hasLocationMetadata: true,
                        hasExtraStreams: false,
                        attachedPicCount: 0,
                        nonAvStreamCount: 0,
                    }),
                    inspectMp4LocationBoxes: async () => ({
                        safeToSkipRemux: false,
                    }),
                    stripVideoOriginalMetadata: async (_src, dst) => {
                        await fs.writeFile(dst, Buffer.alloc(1024, 2));
                        return dst;
                    },
                    extractVideoCoverFrame: async (_src, dst) => {
                        await fs.writeFile(dst, fakeCover);
                        return dst;
                    },
                    remuxWebVideoRendition: async (_src, dst, _m, opts) => {
                        remuxCalls.push({
                            stripGps,
                            stripGpsDerived,
                            stripMetadata: opts.stripMetadata,
                            stripSei: opts.stripSei,
                        });
                        await fs.writeFile(dst, Buffer.alloc(512, 3));
                        return { size: 512, audioCopied: true };
                    },
                    transcodeVideoRendition: async (
                        _src,
                        dst,
                        _m,
                        _r,
                        opts,
                    ) => {
                        transcodeCalls.push({
                            stripGps,
                            stripGpsDerived,
                            stripMetadata: opts.stripMetadata,
                        });
                        await fs.writeFile(dst, Buffer.alloc(512, 4));
                        return { size: 512 };
                    },
                    uploadFileToS3Multipart: async () => ({ ETag: '"v1"' }),
                    uploadToS3: async () => ({ ETag: '"p1"' }),
                    copyObjectInS3: async () => {},
                    deleteFromS3: async () => {},
                    setJobProgress: async () => {},
                    saveDimensions: async () => {},
                    syncCardByPath: async () => {},
                },
            },
        );
    };
    await runVideoCase({ stripGps: false, stripGpsDerived: false });
    await runVideoCase({ stripGps: false, stripGpsDerived: true });
    await runVideoCase({
        stripGps: false,
        stripGpsDerived: false,
        forceTranscode: true,
    });
    await runVideoCase({
        stripGps: true,
        stripGpsDerived: false,
        forceTranscode: true,
    });
    assert.deepEqual(remuxCalls[0], {
        stripGps: false,
        stripGpsDerived: false,
        stripMetadata: false,
        stripSei: false,
    });
    assert.deepEqual(remuxCalls[1], {
        stripGps: false,
        stripGpsDerived: true,
        stripMetadata: true,
        stripSei: true,
    });
    assert.deepEqual(transcodeCalls[0], {
        stripGps: false,
        stripGpsDerived: false,
        stripMetadata: false,
    });
    assert.deepEqual(transcodeCalls[1], {
        stripGps: true,
        stripGpsDerived: false,
        stripMetadata: true,
    });

    // E. completeMultipartSession propagates persisted strip_gps_derived
    const mpPublished = [];
    const mpRes = await completeMultipartSession({
        uploadId: '22222222-2222-4222-8222-222222222222',
        userId: '5',
        uploaderName: 'kate',
        deps: {
            ensureSchema: async () => {},
            query: async (sql) => {
                if (sql.includes("SET status = 'completing'")) {
                    return {
                        rows: [
                            {
                                id: '22222222-2222-4222-8222-222222222222',
                                user_id: '5',
                                folder_path: '2026/trip',
                                base_name: 'video_55',
                                bare_name: '55',
                                orig_ext: '.mp4',
                                source_key: 'original_video/2026/trip/55.mp4',
                                original_video_key:
                                    'original_video/2026/trip/55.mp4',
                                status_key:
                                    'processing/2026/trip/video_55.json',
                                s3_upload_id: 's3up',
                                gallery_uid: 'uid55',
                                file_size: 1000,
                                part_size: 1000,
                                total_parts: 1,
                                uploaded_parts: { 1: 'etag1' },
                                strip_gps: false,
                                strip_gps_derived: false,
                                save_map_coords: true,
                                notify_family: true,
                            },
                        ],
                    };
                }
                return { rows: [], rowCount: 1 };
            },
            completeMultipartUpload: async () => {},
            setJobProgress: async () => {},
            uploadToS3: async () => ({ ETag: '"s1"' }),
            publishPhotoJob: async (job) => mpPublished.push(job),
        },
    });
    assert.equal(mpRes.ok, true);
    assert.equal(mpPublished[0].stripGps, false);
    assert.equal(mpPublished[0].stripGpsDerived, false);
    assert.equal(STRIP_GPS_SETTING_KEY, 'strip_gps_by_default');
});

// =========================================================================
// 3. Views Counter, Photo Captions, Rename Preservation & Guest Share Privacy
// =========================================================================

test('Views counter, photo captions, rename preservation, legacy epoch upsert, and guest share privacy', async () => {
    // Sanitizer edge cases: control chars, trim, emoji code-point length <= 300, empty -> null
    assert.deepEqual(sanitizeMediaCaption('   \t\n  '), {
        ok: true,
        value: null,
    });
    assert.deepEqual(sanitizeMediaCaption(null), { ok: true, value: null });
    assert.deepEqual(sanitizeMediaCaption('Hello\u0007\nworld\t!'), {
        ok: true,
        value: 'Hello world !',
    });
    assert.deepEqual(
        sanitizeMediaCaption(
            'Safe\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069text',
        ),
        {
            ok: true,
            value: 'Safetext',
        },
    );
    assert.equal(sanitizeMediaCaption('😀'.repeat(300)).ok, true);
    assert.equal(sanitizeMediaCaption('😀'.repeat(301)).ok, false);
    assert.equal(sanitizeMediaCaption(123).ok, false);

    // Full in-memory DB mock for media_metadata
    const store = new Map();
    const savedSqls = [];
    const mockQuery = async (sql, params = []) => {
        const norm = sql.replace(/\s+/g, ' ').trim();
        savedSqls.push({ sql: norm, params });
        if (norm.startsWith('INSERT INTO public.media_dimensions')) {
            return { rows: [], rowCount: 1 };
        }
        if (
            norm.startsWith(
                'INSERT INTO public.media_metadata ( preview_key, folder_path, etag, views_count, created_at )',
            )
        ) {
            const [key, folderPath, etag, createdAt] = params;
            const prev = store.get(key);
            if (prev) {
                prev.etag = prev.etag ?? etag;
                prev.views_count = (prev.views_count || 0) + 1;
                return { rows: [{ views_count: prev.views_count }] };
            }
            store.set(key, {
                preview_key: key,
                folder_path: folderPath,
                etag: etag || null,
                views_count: 1,
                caption: null,
                caption_updated_by: null,
                created_at: createdAt,
            });
            return { rows: [{ views_count: 1 }] };
        }
        if (
            norm.startsWith(
                'INSERT INTO public.media_metadata ( preview_key, folder_path, etag, caption, caption_updated_by, created_at )',
            )
        ) {
            const [key, folderPath, etag, caption, updatedBy, createdAt] =
                params;
            const prev = store.get(key);
            if (prev) {
                prev.etag = prev.etag ?? etag;
                prev.caption = caption;
                prev.caption_updated_by = updatedBy;
                return {
                    rows: [
                        {
                            caption: prev.caption,
                            caption_updated_by: prev.caption_updated_by,
                        },
                    ],
                };
            }
            store.set(key, {
                preview_key: key,
                folder_path: folderPath,
                etag: etag || null,
                views_count: 0,
                caption,
                caption_updated_by: updatedBy,
                created_at: createdAt,
            });
            return {
                rows: [{ caption, caption_updated_by: updatedBy }],
            };
        }
        if (norm.startsWith('INSERT INTO public.media_metadata')) {
            const isRename = norm.includes('views_count, caption');
            const key = params[0];
            store.set(key, {
                preview_key: key,
                folder_path: params[1],
                etag: params[2],
                duration_sec: params[3],
                taken_at: params[4],
                camera_model: params[5],
                file_size: params[6],
                content_hash: params[7],
                created_at: isRename ? params[8] : '2026-07-01T10:00:00.000Z',
                uploader_user_id: isRename ? params[9] : params[8],
                latitude: isRename ? params[10] : params[9],
                longitude: isRename ? params[11] : params[10],
                views_count: isRename ? params[12] : 0,
                caption: isRename ? params[13] : null,
                caption_updated_by: isRename ? params[14] : null,
            });
            return { rows: [], rowCount: 1 };
        }
        if (norm.startsWith('SELECT preview_key, folder_path')) {
            return { rows: params[0].map((k) => store.get(k)).filter(Boolean) };
        }
        if (norm.startsWith('DELETE FROM public.media_metadata')) {
            params[0].forEach((k) => store.delete(k));
            return { rows: [], rowCount: params[0].length };
        }
        if (norm.startsWith('SELECT preview_key, etag, duration_sec')) {
            const includeViews = norm.includes('views_count');
            const includeCaption = norm.includes('caption');
            return {
                rows: params[0]
                    .map((k) => store.get(k))
                    .filter(Boolean)
                    .map((r) => {
                        const out = { ...r, uploader_name: 'ivan' };
                        if (!includeViews) {
                            delete out.views_count;
                        }
                        if (!includeCaption) {
                            delete out.caption;
                            delete out.caption_updated_by;
                        }
                        return out;
                    }),
            };
        }
        if (norm.startsWith('SELECT etag, width, height')) {
            return { rows: [{ etag: 'e1', width: 400, height: 300 }] };
        }
        return { rows: [] };
    };

    // Legacy upsert uses epoch created_at (1970-01-01T00:00:00Z) so no false "+N new" badge
    const v1 = await incrementMediaViews('preview/2026/trip/1.webp', {
        query: mockQuery,
        ensureTable: async () => {},
    });
    assert.equal(v1.ok, true);
    assert.equal(v1.viewsCount, 1);
    assert.equal(
        store.get('preview/2026/trip/1.webp').created_at,
        '1970-01-01T00:00:00Z',
    );
    const v2 = await incrementMediaViews('preview/2026/trip/1.webp', {
        query: mockQuery,
        ensureTable: async () => {},
    });
    assert.equal(v2.viewsCount, 2);

    // Rejects soft-deleted keys
    const vDel = await incrementMediaViews(
        'preview/2026/trip/delete_1__deleteCreated_20260601.webp',
        { query: mockQuery, ensureTable: async () => {} },
    );
    assert.equal(vDel.ok, false);

    // Caption set & preserve across rename (reorder / soft-delete / restore)
    const c1 = await setMediaCaption(
        'preview/2026/trip/1.webp',
        '  Sunset at lake  ',
        'alice',
        { query: mockQuery, ensureTable: async () => {} },
    );
    assert.equal(c1.ok, true);
    assert.equal(c1.caption, 'Sunset at lake');
    assert.equal(c1.captionUpdatedBy, 'alice');

    await renameMediaMetadataKeys(
        [
            {
                sourceKey: 'preview/2026/trip/1.webp',
                targetKey: 'preview/2026/trip/9.webp',
            },
        ],
        { ensureTable: async () => {}, client: { query: mockQuery } },
    );
    const renamedRow = store.get('preview/2026/trip/9.webp');
    assert.equal(renamedRow.views_count, 2);
    assert.equal(renamedRow.caption, 'Sunset at lake');
    assert.equal(renamedRow.caption_updated_by, 'alice');

    // saveDimensions SQL resets views_count/caption/created_at ONLY when existing etag IS NOT NULL AND changed
    await saveDimensions(
        'e1',
        400,
        300,
        { previewKey: 'preview/2026/trip/9.webp', folderPath: '2026/trip' },
        { query: mockQuery, ensureTable: async () => {} },
    );
    const saveSql = savedSqls.at(-1).sql;
    assert.match(
        saveSql,
        /views_count = CASE WHEN public\.media_metadata\.etag IS NOT NULL AND public\.media_metadata\.etag IS DISTINCT FROM EXCLUDED\.etag THEN 0 ELSE public\.media_metadata\.views_count END/,
    );
    assert.match(
        saveSql,
        /caption = CASE WHEN public\.media_metadata\.etag IS NOT NULL AND public\.media_metadata\.etag IS DISTINCT FROM EXCLUDED\.etag THEN NULL ELSE public\.media_metadata\.caption END/,
    );
    assert.match(
        saveSql,
        /caption_updated_by = CASE WHEN public\.media_metadata\.etag IS NOT NULL AND public\.media_metadata\.etag IS DISTINCT FROM EXCLUDED\.etag THEN NULL ELSE public\.media_metadata\.caption_updated_by END/,
    );
    assert.match(
        saveSql,
        /created_at = CASE WHEN public\.media_metadata\.etag IS NOT NULL AND public\.media_metadata\.etag IS DISTINCT FROM EXCLUDED\.etag THEN CURRENT_TIMESTAMP ELSE public\.media_metadata\.created_at END/,
    );

    // Explicit createdAt branch (reconcile/backfill) also guards with IS NOT NULL
    await saveDimensions(
        'e1',
        400,
        300,
        {
            previewKey: 'preview/2026/trip/9.webp',
            folderPath: '2026/trip',
            createdAt: new Date(0),
        },
        { query: mockQuery, ensureTable: async () => {} },
    );
    const saveExplicitSql = savedSqls.at(-1).sql;
    assert.match(
        saveExplicitSql,
        /views_count = CASE WHEN public\.media_metadata\.etag IS NOT NULL AND public\.media_metadata\.etag IS DISTINCT FROM EXCLUDED\.etag THEN 0 ELSE public\.media_metadata\.views_count END/,
    );
    assert.match(
        saveExplicitSql,
        /caption = CASE WHEN public\.media_metadata\.etag IS NOT NULL AND public\.media_metadata\.etag IS DISTINCT FROM EXCLUDED\.etag THEN NULL ELSE public\.media_metadata\.caption END/,
    );

    // incrementMediaViews & setMediaCaption persist etag via COALESCE(public.media_metadata.etag, EXCLUDED.etag)
    const vWithEtag = await incrementMediaViews(
        'preview/2026/trip/legacy.webp',
        {
            etag: '"legacy-etag-1"',
            query: mockQuery,
            ensureTable: async () => {},
        },
    );
    assert.equal(vWithEtag.ok, true);
    assert.equal(
        store.get('preview/2026/trip/legacy.webp').etag,
        'legacy-etag-1',
    );
    const viewSql = savedSqls.at(-1).sql;
    assert.match(
        viewSql,
        /etag = COALESCE\(public\.media_metadata\.etag, EXCLUDED\.etag\)/,
    );

    const cWithEtag = await setMediaCaption(
        'preview/2026/trip/legacy2.webp',
        'Legacy photo',
        'alice',
        {
            etag: '"legacy-etag-2"',
            query: mockQuery,
            ensureTable: async () => {},
        },
    );
    assert.equal(cWithEtag.ok, true);
    assert.equal(
        store.get('preview/2026/trip/legacy2.webp').etag,
        'legacy-etag-2',
    );
    const capSql = savedSqls.at(-1).sql;
    assert.match(
        capSql,
        /etag = COALESCE\(public\.media_metadata\.etag, EXCLUDED\.etag\)/,
    );

    // Authenticated getMediaMetadataForPreviews includes viewsCount, caption, captionUpdatedBy;
    // Guest call with includeUploader=false, includeLocation=false, includeCaption=false omits ALL THREE!
    store.get('preview/2026/trip/9.webp').views_count = 7;
    store.get('preview/2026/trip/9.webp').caption = 'Private note';
    store.get('preview/2026/trip/9.webp').caption_updated_by = 'alice';

    const authMap = await getMediaMetadataForPreviews(
        [{ key: 'preview/2026/trip/9.webp', etag: 'e1' }],
        { query: mockQuery, ensureTable: async () => {} },
    );
    const authEntry = authMap.get('preview/2026/trip/9.webp');
    assert.equal(authEntry.viewsCount, 7);
    assert.equal(authEntry.caption, 'Private note');
    assert.equal(authEntry.captionUpdatedBy, 'alice');

    const guestMap = await getMediaMetadataForPreviews(
        [{ key: 'preview/2026/trip/9.webp', etag: 'e1' }],
        {
            query: mockQuery,
            ensureTable: async () => {},
            includeUploader: false,
            includeLocation: false,
            includeCaption: false,
        },
    );
    const guestEntry = guestMap.get('preview/2026/trip/9.webp');
    assert.equal('viewsCount' in guestEntry, false);
    assert.equal('caption' in guestEntry, false);
    assert.equal('captionUpdatedBy' in guestEntry, false);

    // Live gallery routes: POST /media-view, PUT /media-caption (user role!), previews/original/media-batch
    const auditLogs = [];
    const galleryApp = express();
    galleryApp.use(express.json());
    galleryApp.use((req, _res, next) => {
        req.session = { user: { id: 10, username: 'viewer1', role: 'user' } };
        next();
    });
    galleryApp.use(
        '/api/gallery',
        createGalleryRouter({
            ensureSchema: async () => {},
            query: mockQuery,
            lookupActiveCard: async (p) =>
                p === '2026/trip'
                    ? { path: '2026/trip', title: 'Trip 2026', year: 2026 }
                    : null,
            getMediaEntry: async (folder, base) =>
                folder === '2026/trip' && base === '9'
                    ? {
                          e: 'e1',
                          o: 'original_photo/2026/trip/9.jpg',
                          s: [1280],
                      }
                    : null,
            getMediaIndexEntriesBatch: async () => ({
                built: true,
                entries: new Map([
                    [
                        '9',
                        {
                            e: 'e1',
                            o: 'original_photo/2026/trip/9.jpg',
                            s: [1280],
                        },
                    ],
                ]),
            }),
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/9.webp', etag: 'e1', size: 1200 },
            ],
            getMediaMetadataForPreviews: (items, opts) =>
                getMediaMetadataForPreviews(items, {
                    ...opts,
                    query: mockQuery,
                    ensureTable: async () => {},
                }),
            getStableSignedUrl: async (k) => `https://s3.test/${k}`,
            getSignedUrlForKey: async (k) => `https://s3.test/${k}`,
            markAlbumViewed: async () => {},
            logAction: (_req, action, details, opts) =>
                auditLogs.push({ action, details, opts }),
        }),
    );

    await withTestServer(galleryApp, async (baseUrl) => {
        // POST /media-view increments views_count
        const vr = await fetch(`${baseUrl}/api/gallery/media-view`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key: 'preview/2026/trip/9.webp' }),
        });
        assert.equal(vr.status, 200);
        const vrJson = await vr.json();
        assert.deepEqual(vrJson, {
            ok: true,
            key: 'preview/2026/trip/9.webp',
            viewsCount: 8,
        });

        // Rejects soft-deleted & missing album
        const vDelRes = await fetch(`${baseUrl}/api/gallery/media-view`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                key: 'preview/2026/trip/delete_9__deleteCreated_20260601.webp',
            }),
        });
        assert.equal(vDelRes.status, 400);

        const vMissingRes = await fetch(`${baseUrl}/api/gallery/media-view`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key: 'preview/2026/unknown/9.webp' }),
        });
        assert.equal(vMissingRes.status, 404);

        // PUT /media-caption works for user role, rejects >300 chars, clears on empty
        const cr = await fetch(`${baseUrl}/api/gallery/media-caption`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                key: 'preview/2026/trip/9.webp',
                caption: '  Family dinner \n 2026 ',
            }),
        });
        assert.equal(cr.status, 200);
        const crJson = await cr.json();
        assert.deepEqual(crJson, {
            ok: true,
            key: 'preview/2026/trip/9.webp',
            caption: 'Family dinner 2026',
            captionUpdatedBy: 'viewer1',
        });
        assert.ok(
            auditLogs.some((l) => l.action === 'Обновлена подпись к медиа'),
        );

        const tooLong = await fetch(`${baseUrl}/api/gallery/media-caption`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                key: 'preview/2026/trip/9.webp',
                caption: 'a'.repeat(301),
            }),
        });
        assert.equal(tooLong.status, 400);

        // Authenticated previews, original, and media-batch expose viewsCount, caption, captionUpdatedBy
        const prevJson = await (
            await fetch(`${baseUrl}/api/gallery/previews?prefix=2026/trip`)
        ).json();
        assert.equal(prevJson.items[0].viewsCount, 8);
        assert.equal(prevJson.items[0].caption, 'Family dinner 2026');
        assert.equal(prevJson.items[0].captionUpdatedBy, 'viewer1');

        const origJson = await (
            await fetch(
                `${baseUrl}/api/gallery/original?key=preview/2026/trip/9.webp`,
            )
        ).json();
        assert.equal(origJson.viewsCount, 8);
        assert.equal(origJson.caption, 'Family dinner 2026');
        assert.equal(origJson.captionUpdatedBy, 'viewer1');

        const batchJson = await (
            await fetch(`${baseUrl}/api/gallery/media-batch`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ keys: ['preview/2026/trip/9.webp'] }),
            })
        ).json();
        assert.equal(batchJson.items['preview/2026/trip/9.webp'].viewsCount, 8);
        assert.equal(
            batchJson.items['preview/2026/trip/9.webp'].caption,
            'Family dinner 2026',
        );

        // Clear caption with empty string -> null
        const clr = await fetch(`${baseUrl}/api/gallery/media-caption`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                key: 'preview/2026/trip/9.webp',
                caption: '   ',
            }),
        });
        assert.equal(clr.status, 200);
        const clrJson = await clr.json();
        assert.deepEqual(clrJson, {
            ok: true,
            key: 'preview/2026/trip/9.webp',
            caption: null,
            captionUpdatedBy: null,
        });
    });

    // CRITICAL PRIVACY: share.js passes includeCaption=false & NEVER returns viewsCount/caption/captionUpdatedBy
    const shareMetaOptsSeen = [];
    const shareApp = express();
    shareApp.use(
        '/api/share',
        createShareRouter({
            resolveActiveShareByToken: async () => ({
                id: '33333333-3333-4333-8333-333333333333',
                folderPath: '2026/trip',
                cardTitle: 'Trip 2026',
                cardYear: 2026,
                allowDownload: true,
                expiresAt: '2099-01-01T00:00:00.000Z',
                viewsCount: 1,
                maxViews: null,
                selectedItems: null,
            }),
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/9.webp', etag: 'e1', size: 1200 },
            ],
            getMediaEntry: async () => ({
                e: 'e1',
                o: 'original_photo/2026/trip/9.jpg',
                s: [1280],
            }),
            getMediaMetadataForPreviews: async (items, opts) => {
                shareMetaOptsSeen.push(opts);
                return new Map([
                    [
                        items[0].key,
                        {
                            width: 400,
                            height: 300,
                            viewsCount: 99,
                            caption: 'SECRET CAPTION',
                            captionUpdatedBy: 'alice',
                        },
                    ],
                ]);
            },
            getSignedUrlForKey: async (k) => `https://s3.test/${k}`,
        }),
    );

    await withTestServer(shareApp, async (baseUrl) => {
        const s1 = await (
            await fetch(`${baseUrl}/api/share/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`)
        ).json();
        assert.equal(shareMetaOptsSeen[0].includeUploader, false);
        assert.equal(shareMetaOptsSeen[0].includeLocation, false);
        assert.equal(shareMetaOptsSeen[0].includeCaption, false);
        assert.equal('viewsCount' in s1.items[0], false);
        assert.equal('caption' in s1.items[0], false);
        assert.equal('captionUpdatedBy' in s1.items[0], false);

        const s2 = await (
            await fetch(
                `${baseUrl}/api/share/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/media?key=preview/2026/trip/9.webp`,
            )
        ).json();
        assert.equal(shareMetaOptsSeen[1].includeCaption, false);
        assert.equal('viewsCount' in s2, false);
        assert.equal('caption' in s2, false);
        assert.equal('captionUpdatedBy' in s2, false);
    });
});

// =========================================================================
// 4. Memories APIs (on-this-day, random, years, year-review)
// =========================================================================

test('Memories APIs: on-this-day, random (map_enabled privacy), years, year-review & Dec15-Jan15 season', async () => {
    // Seasonal window Dec 15 – Jan 15 inclusive
    assert.deepEqual(
        computeYearReviewSeason(new Date('2026-12-14T23:59:59Z')),
        { seasonalYear: 2026, isSeasonActive: false },
    );
    assert.deepEqual(
        computeYearReviewSeason(new Date('2026-12-15T00:00:00Z')),
        { seasonalYear: 2026, isSeasonActive: true },
    );
    assert.deepEqual(
        computeYearReviewSeason(new Date('2027-01-01T10:00:00Z')),
        { seasonalYear: 2026, isSeasonActive: true },
    );
    assert.deepEqual(
        computeYearReviewSeason(new Date('2027-01-15T23:59:59Z')),
        { seasonalYear: 2026, isSeasonActive: true },
    );
    assert.deepEqual(
        computeYearReviewSeason(new Date('2027-01-16T00:00:00Z')),
        { seasonalYear: 2026, isSeasonActive: false },
    );

    const observedSqls = [];
    const mockNow = Date.UTC(2026, 11, 20, 12, 0, 0); // Dec 20, 2026 (season active!)
    let randomReturnDisabledMap = false;

    const memApp = express();
    memApp.use(express.json());
    memApp.use((req, _res, next) => {
        req.session = { user: { id: 3, username: 'family', role: 'user' } };
        next();
    });
    memApp.use(
        '/api/gallery',
        createGalleryRouter({
            ensureSchema: async () => {},
            now: () => mockNow,
            getStableSignedUrl: async (k) => `https://signed.test/${k}`,
            query: async (sql, params = []) => {
                const norm = sql.replace(/\s+/g, ' ').trim();
                observedSqls.push({ sql: norm, params });

                // On This Day
                if (
                    norm.includes('EXTRACT(YEAR FROM m.taken_at') &&
                    norm.includes('< $1')
                ) {
                    return {
                        rows: [
                            {
                                preview_key: 'preview/2024/winter/1.webp',
                                etag: 'et1',
                                folder_path: '2024/winter',
                                album_title: 'Winter 2024',
                                taken_at: '2024-12-20T09:00:00.000Z',
                                caption: 'Snowy morning',
                                views_count: 11,
                                width: 400,
                                height: 300,
                            },
                            {
                                preview_key: 'preview/2022/winter/video_2.webp',
                                etag: 'et2',
                                folder_path: '2022/winter',
                                album_title: 'Winter 2022',
                                taken_at: '2022-12-20T15:00:00.000Z',
                                caption: null,
                                views_count: 4,
                                width: 400,
                                height: 225,
                            },
                        ],
                    };
                }
                // Random memory (indexed album-scoped selection)
                if (
                    norm.includes('SELECT path, title, year, map_enabled') &&
                    norm.includes('FROM public.cards')
                ) {
                    return {
                        rows: [
                            {
                                path: '2025/sea',
                                title: 'Sea 2025',
                                year: 2025,
                                map_enabled: !randomReturnDisabledMap,
                                weight: 10,
                            },
                        ],
                    };
                }
                if (
                    norm.includes('SELECT COUNT(*)::int AS cnt') &&
                    norm.includes('FROM public.media_metadata')
                ) {
                    return { rows: [{ cnt: 1 }] };
                }
                if (
                    norm.includes(
                        'FROM ( SELECT preview_key, etag, folder_path',
                    )
                ) {
                    return {
                        rows: [
                            {
                                preview_key: 'preview/2025/sea/7.webp',
                                etag: 'et7',
                                folder_path: '2025/sea',
                                taken_at: '2025-07-12T10:00:00.000Z',
                                caption: 'Blue waves',
                                views_count: 6,
                                latitude: 43.5855,
                                longitude: 39.7231,
                                width: 400,
                                height: 300,
                            },
                        ],
                    };
                }
                // Available years
                if (
                    norm.includes(
                        'SELECT DISTINCT EXTRACT(YEAR FROM m.taken_at',
                    )
                ) {
                    return {
                        rows: [{ year: 2026 }, { year: 2025 }, { year: 2024 }],
                    };
                }
                // Year review totals
                if (norm.includes('AS mapped_places')) {
                    return {
                        rows: [
                            {
                                photos: 42,
                                videos: 5,
                                albums: 3,
                                total_views: 190,
                                mapped_places: 8,
                                captioned_count: 6,
                            },
                        ],
                    };
                }
                // Year review topMonth
                if (
                    norm.includes('EXTRACT(MONTH FROM m.taken_at') &&
                    norm.includes('GROUP BY 1')
                ) {
                    return { rows: [{ month: 7, count: 25 }] };
                }
                // Year review topAlbums
                if (norm.includes('c.preview_key, c.preview_etag')) {
                    return {
                        rows: [
                            {
                                folder_path: '2026/summer',
                                title: 'Summer 2026',
                                year: 2026,
                                preview_key: 'preview/2026/summer/1.webp',
                                preview_etag: 'ec1',
                                count: 30,
                            },
                        ],
                    };
                }
                // Year review captionedMoments
                if (norm.includes('m.caption_updated_by')) {
                    return {
                        rows: [
                            {
                                preview_key: 'preview/2026/summer/1.webp',
                                etag: 'ec1',
                                folder_path: '2026/summer',
                                album_title: 'Summer 2026',
                                taken_at: '2026-07-10T12:00:00.000Z',
                                caption: 'Best vacation!',
                                caption_updated_by: 'kate',
                                views_count: 15,
                                width: 400,
                                height: 300,
                            },
                        ],
                    };
                }
                // Year review highlights
                if (norm.includes('ORDER BY (m.caption IS NOT NULL) DESC')) {
                    return {
                        rows: [
                            {
                                preview_key: 'preview/2026/summer/1.webp',
                                etag: 'ec1',
                                folder_path: '2026/summer',
                                album_title: 'Summer 2026',
                                taken_at: '2026-07-10T12:00:00.000Z',
                                caption: 'Best vacation!',
                                views_count: 15,
                                width: 400,
                                height: 300,
                            },
                        ],
                    };
                }
                // Year review mapPoints
                if (norm.includes('c.map_label')) {
                    assert.ok(norm.includes('c.map_enabled = true'));
                    return {
                        rows: [
                            {
                                preview_key: 'preview/2026/summer/1.webp',
                                etag: 'ec1',
                                folder_path: '2026/summer',
                                album_title: 'Summer 2026',
                                map_label: 'Sochi',
                                latitude: 43.5855,
                                longitude: 39.7231,
                            },
                        ],
                    };
                }
                return { rows: [] };
            },
        }),
    );

    await withTestServer(memApp, async (baseUrl) => {
        // 1. On This Day
        const otdRes = await fetch(
            `${baseUrl}/api/gallery/memories/on-this-day?month=12&day=20&window=0&limit=24`,
        );
        assert.equal(otdRes.status, 200);
        assert.equal(otdRes.headers.get('cache-control'), 'no-store');
        const otd = await otdRes.json();
        assert.equal(otd.month, 12);
        assert.equal(otd.day, 20);
        assert.equal(otd.total, 2);
        assert.equal(otd.groups.length, 2);
        assert.equal(otd.groups[0].year, 2024);
        assert.equal(otd.groups[0].yearsAgo, 2);
        assert.equal(otd.groups[0].items[0].caption, 'Snowy morning');
        assert.equal(otd.groups[1].year, 2022);
        assert.equal(otd.groups[1].yearsAgo, 4);
        assert.equal(otd.groups[1].items[0].isVideo, true);

        const badOtd = await fetch(
            `${baseUrl}/api/gallery/memories/on-this-day?month=2&day=30`,
        );
        assert.equal(badOtd.status, 400);

        // 2. Random memory (with map_enabled=true -> coords returned, screen1280 signed)
        const rnd1 = await (
            await fetch(
                `${baseUrl}/api/gallery/memories/random?excludeKey=preview/2025/sea/1.webp`,
            )
        ).json();
        assert.equal(rnd1.item.key, 'preview/2025/sea/7.webp');
        assert.equal(
            rnd1.item.screenUrl,
            'https://signed.test/screen-1280/2025/sea/7.webp',
        );
        assert.equal(rnd1.item.latitude, 43.5855);
        assert.equal(rnd1.item.longitude, 39.7231);

        // When album map_enabled = false -> coords MUST be null!
        randomReturnDisabledMap = true;
        const rnd2 = await (
            await fetch(`${baseUrl}/api/gallery/memories/random`)
        ).json();
        assert.equal(rnd2.item.latitude, null);
        assert.equal(rnd2.item.longitude, null);

        // 3. Years
        const yearsJson = await (
            await fetch(`${baseUrl}/api/gallery/memories/years`)
        ).json();
        assert.deepEqual(yearsJson, {
            years: [2026, 2025, 2024],
            seasonalYear: 2026,
            isSeasonActive: true,
        });

        // 4. Year Review
        const yrRes = await fetch(
            `${baseUrl}/api/gallery/memories/year-review?year=2026`,
        );
        assert.equal(yrRes.status, 200);
        const yr = await yrRes.json();
        assert.equal(yr.year, 2026);
        assert.equal(yr.isSeasonActive, true);
        assert.deepEqual(yr.totals, {
            photos: 42,
            videos: 5,
            totalMedia: 47,
            albums: 3,
            totalViews: 190,
            mappedPlaces: 8,
            captionedCount: 6,
        });
        assert.deepEqual(yr.topMonth, { month: 7, count: 25 });
        assert.equal(
            yr.topAlbums[0].coverUrl,
            'https://signed.test/preview/2026/summer/1.webp',
        );
        assert.equal(yr.captionedMoments[0].captionUpdatedBy, 'kate');
        assert.equal(yr.highlights[0].viewsCount, 15);
        assert.equal(yr.mapPoints[0].label, 'Sochi');

        const badYear = await fetch(
            `${baseUrl}/api/gallery/memories/year-review?year=1800`,
        );
        assert.equal(badYear.status, 400);
    });
});

// =========================================================================
// 5. Guest Upload Drop-Links: Store, Management, Public API, Admin & Worker
// =========================================================================

test('Drop-links: dropStore, atomic quota/refund, zero-read privacy, hard GPS strip, photo-only, admin overview & pruner', async () => {
    // A. Guest name sanitization (<= 40 chars, strips control + bidi)
    assert.equal(sanitizeGuestName('  Ann\u202e\n\tSmith  '), 'Ann Smith');
    assert.equal(sanitizeGuestName('x'.repeat(60)).length, 40);
    assert.equal(sanitizeGuestName('   '), null);

    // B. dropStore CRUD + atomic reserve/release + editor ownership
    const dropsDb = new Map();
    const cardsDb = new Map([
        [
            '2026/wedding',
            { path: '2026/wedding', title: 'Wedding', year: 2026 },
        ],
    ]);
    const dropQuery = async (sql, params = []) => {
        const norm = sql.replace(/\s+/g, ' ').trim();
        if (norm.startsWith('INSERT INTO public.drop_links')) {
            const [
                id,
                tokenHash,
                folderPath,
                createdBy,
                ownerId,
                label,
                maxFiles,
                expiresAt,
            ] = params;
            const row = {
                id,
                token_hash: tokenHash,
                folder_path: folderPath,
                created_by: createdBy,
                created_by_user_id: ownerId,
                label,
                max_files: maxFiles,
                uploaded_count: 0,
                expires_at: expiresAt,
                revoked_at: null,
                created_at: new Date().toISOString(),
            };
            dropsDb.set(id, row);
            return { rows: [row] };
        }
        if (
            norm.includes('FROM public.drop_links d INNER JOIN public.cards c')
        ) {
            const tokenHash = params[0];
            for (const row of dropsDb.values()) {
                const card = cardsDb.get(row.folder_path);
                if (
                    row.token_hash === tokenHash &&
                    !row.revoked_at &&
                    Date.parse(row.expires_at) > Date.now() &&
                    card
                ) {
                    return {
                        rows: [
                            {
                                ...row,
                                card_title: card.title,
                                card_year: card.year,
                            },
                        ],
                    };
                }
            }
            return { rows: [] };
        }
        if (norm.includes('SET uploaded_count = d.uploaded_count + $2')) {
            const [id, count] = params;
            const row = dropsDb.get(id);
            const card = row ? cardsDb.get(row.folder_path) : null;
            if (
                row &&
                card &&
                !row.revoked_at &&
                Date.parse(row.expires_at) > Date.now() &&
                row.uploaded_count + count <= row.max_files
            ) {
                row.uploaded_count += count;
                return {
                    rows: [
                        {
                            ...row,
                            card_title: card.title,
                            card_year: card.year,
                        },
                    ],
                };
            }
            return { rows: [] };
        }
        if (
            norm.includes(
                'SET uploaded_count = GREATEST(0, uploaded_count - $2)',
            )
        ) {
            const [id, count] = params;
            const row = dropsDb.get(id);
            if (!row) {
                return { rows: [] };
            }
            row.uploaded_count = Math.max(0, row.uploaded_count - count);
            return { rows: [row] };
        }
        if (norm.includes('SET revoked_at = NOW() WHERE id = $1')) {
            const [id, ownerId] = params;
            const row = dropsDb.get(id);
            if (!row || row.revoked_at) {
                return { rows: [] };
            }
            if (
                ownerId !== undefined &&
                row.created_by_user_id !== null &&
                row.created_by_user_id !== ownerId
            ) {
                return { rows: [] };
            }
            row.revoked_at = new Date().toISOString();
            return {
                rows: [
                    {
                        id: row.id,
                        folder_path: row.folder_path,
                        revoked_at: row.revoked_at,
                    },
                ],
            };
        }
        if (norm.includes('SET revoked_at = NOW() WHERE folder_path = $1')) {
            let count = 0;
            for (const row of dropsDb.values()) {
                if (row.folder_path === params[0] && !row.revoked_at) {
                    row.revoked_at = new Date().toISOString();
                    count += 1;
                }
            }
            return { rows: [], rowCount: count };
        }
        if (norm.startsWith('DELETE FROM public.drop_links')) {
            return { rows: [], rowCount: 2 };
        }
        if (
            norm.includes('FROM public.drop_links d LEFT JOIN public.cards c')
        ) {
            const active = [...dropsDb.values()]
                .filter(
                    (r) =>
                        !r.revoked_at && Date.parse(r.expires_at) > Date.now(),
                )
                .map((r) => {
                    const card = cardsDb.get(r.folder_path);
                    return {
                        ...r,
                        card_title: card?.title || null,
                        card_year: card?.year ?? null,
                    };
                });
            return { rows: active };
        }
        if (norm.includes('FROM public.drop_links WHERE folder_path = $1')) {
            assert.equal(norm.includes('token_hash'), false);
            return {
                rows: [...dropsDb.values()].filter(
                    (r) =>
                        r.folder_path === params[0] &&
                        !r.revoked_at &&
                        Date.parse(r.expires_at) > Date.now(),
                ),
            };
        }
        return { rows: [] };
    };

    const created = await createDropLink(
        {
            folderPath: '2026/wedding',
            createdBy: 'editor1',
            createdByUserId: 7,
            ttlHours: 24,
            maxFiles: 3,
            label: 'Guests',
        },
        { query: dropQuery, ensureSchema: async () => {} },
    );
    assert.ok(created.token.length >= 32);
    assert.equal('tokenHash' in created.drop, false);
    assert.equal(
        dropsDb.get(created.drop.id).token_hash,
        hashDropToken(created.token),
    );

    const resolved = await resolveActiveDropByToken(created.token, {
        query: dropQuery,
        ensureSchema: async () => {},
    });
    assert.equal(resolved.remainingFiles, 3);
    assert.equal(resolved.cardTitle, 'Wedding');

    // Atomic slot reservation & overflow protection
    const r1 = await reserveDropSlots(created.drop.id, 2, {
        query: dropQuery,
        ensureSchema: async () => {},
    });
    assert.equal(r1.uploadedCount, 2);
    assert.equal(r1.remainingFiles, 1);

    const rOverflow = await reserveDropSlots(created.drop.id, 2, {
        query: dropQuery,
        ensureSchema: async () => {},
    });
    assert.equal(rOverflow, null);

    const rel = await releaseDropSlots(created.drop.id, 1, {
        query: dropQuery,
        ensureSchema: async () => {},
    });
    assert.equal(rel.uploadedCount, 1);
    assert.equal(rel.remainingFiles, 2);

    // Editor cannot revoke another user's drop; admin can
    assert.equal(
        await revokeDropLink(
            created.drop.id,
            { query: dropQuery, ensureSchema: async () => {} },
            { requesterUserId: 99, isAdmin: false },
        ),
        null,
    );

    const folderDrops = await listDropLinksByFolder('2026/wedding', {
        query: dropQuery,
        ensureSchema: async () => {},
    });
    assert.equal(folderDrops.length, 1);

    const allDrops = await listAllActiveDropLinks({
        query: dropQuery,
        ensureSchema: async () => {},
    });
    assert.equal(allDrops.length, 1);

    // createDropLinkRequest validation helper
    const badDropReq = await createDropLinkRequest({
        body: { path: '2026/wedding', ttlHours: 9999 },
        user: { id: 1, username: 'admin' },
        deps: { getCardByPath: async () => ({ path: '2026/wedding' }) },
    });
    assert.equal(badDropReq.ok, false);
    assert.equal(badDropReq.httpStatus, 400);

    // C. Public Drop Router (GET metadata + POST upload with GPS strip, path isolation, quota refund, zero leaks)
    const gpsJpeg = await createGpsJpegBuffer(48.8566, 2.3522);
    const s3Uploaded = [];
    const publishedDropJobs = [];
    let nextCalledAfterDrop = false;

    const dropApp = express();
    dropApp.use(
        '/api/drop',
        createDropRouter({
            resolveActiveDropByToken: (t) =>
                resolveActiveDropByToken(t, {
                    query: dropQuery,
                    ensureSchema: async () => {},
                }),
            reserveDropSlots: (id, n) =>
                reserveDropSlots(id, n, {
                    query: dropQuery,
                    ensureSchema: async () => {},
                }),
            releaseDropSlots: (id, n) =>
                releaseDropSlots(id, n, {
                    query: dropQuery,
                    ensureSchema: async () => {},
                }),
            uploadDeps: {
                logAction: () => {},
                getCardByPath: async (p) => cardsDb.get(p) || null,
                envStripGpsOnUpload: false,
                getStripGpsByDefault: async () => false,
                getStripGpsDerived: async () => false,
                uploadToS3: async (buf, key) => {
                    if (key.startsWith('original_photo/')) {
                        s3Uploaded.push({ key, buffer: Buffer.from(buf) });
                    }
                    return { ETag: '"drop-e1"' };
                },
                deleteFromS3: async () => {},
                setJobProgress: async () => {},
                publishPhotoJob: async (job) => publishedDropJobs.push(job),
            },
        }),
    );
    dropApp.use((_req, res) => {
        nextCalledAfterDrop = true;
        res.status(200).json({ leakedToSession: true });
    });

    await withTestServer(dropApp, async (baseUrl) => {
        // 1. GET /api/drop/:token — ZERO folderPath, ZERO id, ZERO existing media!
        const metaRes = await fetch(`${baseUrl}/api/drop/${created.token}`);
        assert.equal(metaRes.status, 200);
        assert.equal(metaRes.headers.get('referrer-policy'), 'no-referrer');
        assert.equal(metaRes.headers.get('cache-control'), 'no-store');
        assert.match(metaRes.headers.get('x-robots-tag'), /noindex/);
        const metaJson = await metaRes.json();
        assert.equal(metaJson.albumTitle, 'Wedding');
        assert.equal(metaJson.albumYear, 2026);
        assert.equal(metaJson.maxFiles, 3);
        assert.equal(metaJson.uploadedCount, 1);
        assert.equal(metaJson.remainingFiles, 2);
        assert.equal('folderPath' in metaJson, false);
        assert.equal('id' in metaJson, false);
        assert.equal('items' in metaJson, false);
        assert.equal(metaJson.limits.maxFilesPerRequest, 15);

        // 2. Terminal 404 prevents fallthrough to downstream session/CSRF middleware
        const unknownSub = await fetch(`${baseUrl}/api/drop/foo/bar/baz`);
        assert.equal(unknownSub.status, 404);
        assert.equal(nextCalledAfterDrop, false);

        // 3. POST /api/drop/:token/upload: 1 valid GPS JPEG + 1 corrupt JPEG -> 1 uploaded, 1 refunded!
        // Attacker also tries to inject path=2020/other and stripGps=false -> MUST be ignored!
        const fd = new FormData();
        fd.append('path', '2020/other');
        fd.append('stripGps', 'false');
        fd.append('guestName', '  Uncle Bob\u202e  ');
        fd.append(
            'files',
            new Blob([gpsJpeg], { type: 'image/jpeg' }),
            'party.jpg',
        );
        fd.append(
            'files',
            new Blob([Buffer.from('not-a-real-jpeg')], { type: 'image/jpeg' }),
            'corrupt.jpg',
        );

        const upRes = await fetch(
            `${baseUrl}/api/drop/${created.token}/upload`,
            { method: 'POST', body: fd },
        );
        assert.equal(upRes.status, 200);
        const upJson = await upRes.json();
        assert.equal(upJson.uploaded, 1);
        assert.equal(upJson.failed, 1);
        // Was 1 -> reserved +2 (=3) -> refunded 1 corrupt -> final 2 uploaded, 1 remaining!
        assert.equal(upJson.uploadedCount, 2);
        assert.equal(upJson.remainingFiles, 1);
        assert.equal(upJson.maxFiles, 3);
        assert.equal(upJson.rejected.length, 1);
        assert.equal(JSON.stringify(upJson).includes('statusKey'), false);
        assert.equal(JSON.stringify(upJson).includes('processing/'), false);
        assert.equal(JSON.stringify(upJson).includes('2026/wedding'), false);

        // Hard-forced GPS strip & fixed folder path!
        assert.equal(s3Uploaded.length, 1);
        assert.ok(s3Uploaded[0].key.startsWith('original_photo/2026/wedding/'));
        assert.equal(hasLocation(s3Uploaded[0].buffer), false);
        assert.equal(publishedDropJobs.length, 1);
        assert.equal(publishedDropJobs[0].folderPath, '2026/wedding');
        assert.equal(publishedDropJobs[0].stripGps, true);
        assert.equal(publishedDropJobs[0].stripGpsDerived, true);
        assert.equal(publishedDropJobs[0].saveMapCoords, false);
        assert.equal(publishedDropJobs[0].latitude, null);
        assert.equal(publishedDropJobs[0].longitude, null);
        assert.equal(
            publishedDropJobs[0].uploaderUserId,
            `drop:${created.drop.id}`,
        );
        assert.equal(publishedDropJobs[0].uploaderName, 'Uncle Bob');

        // 4. Rejects video uploads (photo-only!)
        const vidFd = new FormData();
        vidFd.append(
            'files',
            new Blob([Buffer.from('fake-mp4')], { type: 'video/mp4' }),
            'clip.mp4',
        );
        const vidRes = await fetch(
            `${baseUrl}/api/drop/${created.token}/upload`,
            { method: 'POST', body: vidFd },
        );
        assert.equal(vidRes.status, 400);

        // 5. Over-quota upload (remaining=1, sending 2 files) -> 409 Conflict!
        const overFd = new FormData();
        overFd.append(
            'files',
            new Blob([gpsJpeg], { type: 'image/jpeg' }),
            'a.jpg',
        );
        overFd.append(
            'files',
            new Blob([gpsJpeg], { type: 'image/jpeg' }),
            'b.jpg',
        );
        const overRes = await fetch(
            `${baseUrl}/api/drop/${created.token}/upload`,
            { method: 'POST', body: overFd },
        );
        assert.equal(overRes.status, 409);
    });

    // D. Admin control-overview exposes activeDrops
    const adminApp = express();
    adminApp.use((req, _res, next) => {
        req.session = { user: { id: 1, username: 'admin', role: 'admin' } };
        next();
    });
    adminApp.use(
        '/api/admin',
        createAdminRouter({
            ensureSchema: async () => {},
            query: async (sql) => {
                if (sql.includes('FROM public.cards')) {
                    return {
                        rows: [{ path: '2026/wedding', title: 'Wedding' }],
                    };
                }
                return { rows: [] };
            },
            listAllActiveShareLinks: async () => [],
            listAllActiveDropLinks: () =>
                listAllActiveDropLinks({
                    query: dropQuery,
                    ensureSchema: async () => {},
                }),
            listObjects: async () => ({ Contents: [], IsTruncated: false }),
            getDbBackupConfig: () => ({
                enabled: false,
                prefix: '_backups/db',
                intervalHours: 24,
                retentionCount: 14,
                encrypted: false,
            }),
            listS3DbBackups: async () => [],
            getActiveDbBackupJob: async () => null,
        }),
    );

    await withTestServer(adminApp, async (baseUrl) => {
        const ov = await (
            await fetch(`${baseUrl}/api/admin/control-overview`)
        ).json();
        assert.equal(ov.activeDrops.length, 1);
        assert.equal(ov.activeDrops[0].folderPath, '2026/wedding');
        assert.equal(ov.activeDrops[0].albumTitle, 'Wedding');
        assert.equal(ov.activeDrops[0].uploadedCount, 2);
        assert.equal(ov.activeDrops[0].remainingFiles, 1);
    });

    // E. revokeDropLinksByFolder + pruneExpiredDropLinks + worker pruner integration
    const revokedCount = await revokeDropLinksByFolder('2026/wedding', {
        query: dropQuery,
        ensureSchema: async () => {},
    });
    assert.equal(revokedCount, 1);
    assert.equal(
        await resolveActiveDropByToken(created.token, {
            query: dropQuery,
            ensureSchema: async () => {},
        }),
        null,
    );

    assert.equal(
        await pruneExpiredDropLinks(30, {
            query: dropQuery,
            ensureSchema: async () => {},
        }),
        2,
    );

    let sharePruned = 0;
    let dropPruned = 0;
    const stopPruner = startShareLinksPruner({
        pruneExpiredShareLinks: async () => {
            sharePruned += 1;
            return 1;
        },
        pruneExpiredDropLinks: async () => {
            dropPruned += 1;
            return 2;
        },
        initialDelayMs: 5,
        intervalMs: 60_000,
    });
    await new Promise((r) => setTimeout(r, 40));
    await stopPruner();
    assert.ok(sharePruned >= 1);
    assert.ok(dropPruned >= 1);

    // F. handleMediaUploadRequest directly verifies forceStripGps + redactInternalKeys
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-v3-drop-'));
    try {
        const p = path.join(tmpDir, 'photo.jpg');
        await fs.writeFile(p, gpsJpeg);
        const resMock = makeResMock();
        await handleMediaUploadRequest(
            {
                body: { path: '2020/evil', stripGps: 'false' },
                files: {
                    files: [
                        {
                            originalname: 'photo.jpg',
                            mimetype: 'image/jpeg',
                            path: p,
                            size: gpsJpeg.length,
                        },
                    ],
                },
                _uploadTempDir: tmpDir,
            },
            resMock,
            {
                fixedFolderPath: '2026/wedding',
                forceStripGps: true,
                allowFilesField: true,
                redactInternalKeys: true,
                deps: {
                    logAction: () => {},
                    getCardByPath: async () => ({ path: '2026/wedding' }),
                    uploadToS3: async () => ({ ETag: '"e"' }),
                    setJobProgress: async () => {},
                    publishPhotoJob: async () => {},
                },
            },
        );
        assert.equal(resMock.statusCode, 200);
        assert.equal('statusKey' in resMock.body.files[0], false);
        assert.equal('filename' in resMock.body.files[0], false);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }
});

// =========================================================================
// 6. Audit Regressions: Logger Drop Token Redaction, Legacy ETag Wiring & ISO BMFF Brands
// =========================================================================

test('Audit regressions: sanitizeOriginalUrl redacts drop tokens, gallery passes entry.e etag, and ISO BMFF rejects video brands', async () => {
    // 1. sanitizeOriginalUrl MUST redact raw drop-link tokens across all path variants
    const secretDropToken = 'DropSecretToken_0123456789abcdef0123456789ab';
    for (const [rawUrl, expected] of [
        [`/api/drop/${secretDropToken}`, '/api/drop/[REDACTED]'],
        [`/api/drop/${secretDropToken}/upload`, '/api/drop/[REDACTED]/upload'],
        [`/API/DROP/${secretDropToken}/upload`, '/API/DROP/[REDACTED]/upload'],
        [`/drop/${secretDropToken}`, '/drop/[REDACTED]'],
        [
            `/drop/${secretDropToken}/extra?foo=1`,
            '/drop/[REDACTED]/extra?foo=1',
        ],
        [`/api/share/${secretDropToken}/media`, '/api/share/[REDACTED]/media'],
        [`/share/${secretDropToken}`, '/share/[REDACTED]'],
    ]) {
        const sanitized = sanitizeOriginalUrl(rawUrl);
        assert.equal(sanitized, expected);
        assert.equal(sanitized.includes(secretDropToken), false);
    }

    // 2. gallery.js passes entry.e etag to incrementMediaViews & setMediaCaption
    const seenViewCalls = [];
    const seenCaptionCalls = [];
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
        req.session = { user: { id: 4, username: 'bob', role: 'user' } };
        next();
    });
    app.use(
        '/api/gallery',
        createGalleryRouter({
            lookupActiveCard: async () => ({
                path: '2026/trip',
                title: 'Trip',
            }),
            getMediaEntry: async () => ({ e: 'etag-entry-42' }),
            incrementMediaViews: async (key, opts) => {
                seenViewCalls.push({ key, etag: opts?.etag ?? null });
                return { ok: true, key, viewsCount: 1 };
            },
            setMediaCaption: async (key, caption, actor, opts) => {
                seenCaptionCalls.push({
                    key,
                    caption,
                    actor,
                    etag: opts?.etag ?? null,
                });
                return { ok: true, key, caption, captionUpdatedBy: actor };
            },
            logAction: () => {},
        }),
    );

    await withTestServer(app, async (baseUrl) => {
        const r1 = await fetch(`${baseUrl}/api/gallery/media-view`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ key: 'preview/2026/trip/42.webp' }),
        });
        assert.equal(r1.status, 200);
        const r2 = await fetch(`${baseUrl}/api/gallery/media-caption`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                key: 'preview/2026/trip/42.webp',
                caption: 'Nice\u202eshot',
            }),
        });
        assert.equal(r2.status, 200);
    });
    assert.deepEqual(seenViewCalls, [
        { key: 'preview/2026/trip/42.webp', etag: 'etag-entry-42' },
    ]);
    assert.deepEqual(seenCaptionCalls, [
        {
            key: 'preview/2026/trip/42.webp',
            caption: 'Niceshot',
            actor: 'bob',
            etag: 'etag-entry-42',
        },
    ]);

    // 3. validatePhotoMagicBuffer allows image ISO BMFF brands and rejects video brands disguised as .heic/.avif/.cr3
    const makeFtyp = (major, compat = '') => {
        const payload = `${major}\x00\x00\x00\x00${compat}`;
        const buf = Buffer.alloc(8 + payload.length);
        buf.writeUInt32BE(buf.length, 0);
        buf.write('ftyp', 4, 'latin1');
        buf.write(payload, 8, 'latin1');
        return buf;
    };

    for (const [buf, ext] of [
        [makeFtyp('heic'), '.heic'],
        [makeFtyp('heix', 'mif1heic'), '.heic'],
        [makeFtyp('mif1', 'heic'), '.heif'],
        [makeFtyp('avif', 'mif1'), '.avif'],
        [makeFtyp('avis', 'avif'), '.avif'],
        [makeFtyp('crx ', 'crx isom'), '.cr3'],
    ]) {
        assert.equal(
            validatePhotoMagicBuffer(buf, ext).ok,
            true,
            `Expected valid image brand for ${ext}`,
        );
    }

    for (const [buf, ext] of [
        [makeFtyp('isom', 'isomiso2avc1mp41'), '.heic'],
        [makeFtyp('iso2', 'mp41'), '.heic'],
        [makeFtyp('mp41', 'isom'), '.avif'],
        [makeFtyp('mp42', 'isom'), '.heic'],
        [makeFtyp('M4V ', 'mp42'), '.heic'],
        [makeFtyp('qt  ', 'qt  '), '.heic'],
        [makeFtyp('3gp4', 'isom'), '.cr3'],
        [makeFtyp('3gp5', 'isom'), '.heif'],
        [makeFtyp('isom', 'heic'), '.heic'],
        [makeFtyp('xxxx', 'yyyy'), '.heic'],
    ]) {
        assert.equal(
            validatePhotoMagicBuffer(buf, ext).ok,
            false,
            `Expected video/unknown ftyp brand to be rejected for ${ext}`,
        );
    }
});

after(async () => {
    await pool.end().catch(() => {});
});
