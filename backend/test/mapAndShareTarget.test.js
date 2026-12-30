import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import express from 'express';
import sharp from 'sharp';
import pool from '../db.js';

import {
    STRIP_GPS_SETTING_KEY,
    buildWebManifest,
    getStripGpsByDefault,
    invalidateAppConfigCache,
    setStripGpsByDefault,
} from '../utils/appConfig.js';
import { createAppConfigRouter } from '../routes/appConfig.js';
import {
    extractLocation,
    hasLocation,
    stripLocation,
} from '../utils/stripLocation.js';
import {
    extractVideoLocation,
    parseIso6709Location,
    validateProbeResult,
} from '../utils/videoProcessor.js';
import {
    clearMediaLocation,
    getMediaMetadataForPreviews,
    normalizeMediaCoordinates,
    renameMediaMetadataKeys,
    saveDimensions,
} from '../utils/mediaDimensions.js';
import {
    getGeoCountForFolder,
    getGeoCountsByFolder,
    normalizeMapCoords,
    normalizeMapEnabled,
    normalizeMapLabel,
} from '../utils/cardsStore.js';
import {
    MAP_TILE_CACHE_CONTROL,
    MapTileError,
    buildTileUserAgent,
    createMapTileProxy,
    detectTileImageMime,
    getMapPublicConfig,
    parseTileCoords,
    validateExternalLinkTemplate,
    validateTileUrlTemplate,
} from '../utils/mapTileProxy.js';
import { createAdminRouter } from '../routes/admin.js';
import { createGalleryRouter } from '../routes/gallery.js';
import { createShareRouter } from '../routes/share.js';
import {
    clearMediaLocationRequest,
    completeMultipartSession,
    handleMediaUploadRequest,
} from '../routes/galleryEdit.js';
import { processPhotoJob } from '../workers/photoJobProcessor.js';
import { processVideoJob } from '../workers/videoJobProcessor.js';
import { processGalleryReconcileJob } from '../workers/galleryReconcileJobProcessor.js';

async function withTestServer(app, fn) {
    const server = await new Promise((resolve) => {
        const srv = app.listen(0, '127.0.0.1', () => resolve(srv));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;
    try {
        return await fn(baseUrl);
    } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(() => resolve()));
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
    };
}

// --- Synthetic Container Builders for Zero-Deps GPS Extraction Tests ---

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

function buildTiffWithGps(
    lat,
    lon,
    { littleEndian = true, bigTiff = false, badDenominator = false } = {},
) {
    const latRef = lat < 0 ? 'S' : 'N';
    const lonRef = lon < 0 ? 'W' : 'E';
    const latDms = toDmsRationals(Math.abs(lat));
    const lonDms = toDmsRationals(Math.abs(lon));
    if (badDenominator) {
        latDms[0][1] = 0;
    }

    const writeU16 = (b, v, o) =>
        littleEndian ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o);
    const writeU32 = (b, v, o) =>
        littleEndian ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o);
    const writeU64 = (b, v, o) =>
        littleEndian
            ? b.writeBigUInt64LE(BigInt(v), o)
            : b.writeBigUInt64BE(BigInt(v), o);

    if (bigTiff) {
        const buf = Buffer.alloc(512);
        buf.write(littleEndian ? 'II' : 'MM', 0, 'latin1');
        writeU16(buf, 43, 2);
        writeU16(buf, 8, 4);
        writeU16(buf, 0, 6);
        const ifd0Off = 16;
        writeU64(buf, ifd0Off, 8);
        // IFD0: 1 entry (0x8825 GPS IFD)
        writeU64(buf, 1, ifd0Off);
        const gpsIfdOff = 64;
        writeU16(buf, 0x8825, ifd0Off + 8);
        writeU16(buf, 16, ifd0Off + 10); // LONG8
        writeU64(buf, 1, ifd0Off + 12);
        writeU64(buf, gpsIfdOff, ifd0Off + 20);
        writeU64(buf, 0, ifd0Off + 28);

        // GPS IFD: 4 entries
        writeU64(buf, 4, gpsIfdOff);
        const latDataOff = 200;
        const lonDataOff = 232;
        const writeEntry = (idx, tag, type, count, valOrOff, isAscii) => {
            const p = gpsIfdOff + 8 + idx * 20;
            writeU16(buf, tag, p);
            writeU16(buf, type, p + 2);
            writeU64(buf, count, p + 4);
            if (isAscii) {
                buf.write(valOrOff, p + 12, 'latin1');
            } else {
                writeU64(buf, valOrOff, p + 12);
            }
        };
        writeEntry(0, 0x0001, 2, 2, `${latRef}\0`, true);
        writeEntry(1, 0x0002, 5, 3, latDataOff, false);
        writeEntry(2, 0x0003, 2, 2, `${lonRef}\0`, true);
        writeEntry(3, 0x0004, 5, 3, lonDataOff, false);

        for (let i = 0; i < 3; i += 1) {
            writeU32(buf, latDms[i][0], latDataOff + i * 8);
            writeU32(buf, latDms[i][1], latDataOff + i * 8 + 4);
            writeU32(buf, lonDms[i][0], lonDataOff + i * 8);
            writeU32(buf, lonDms[i][1], lonDataOff + i * 8 + 4);
        }
        return buf;
    }

    const buf = Buffer.alloc(256);
    buf.write(littleEndian ? 'II' : 'MM', 0, 'latin1');
    writeU16(buf, 42, 2);
    const ifd0Off = 8;
    writeU32(buf, ifd0Off, 4);
    // IFD0: 1 entry (0x8825)
    writeU16(buf, 1, ifd0Off);
    const gpsIfdOff = 30;
    writeU16(buf, 0x8825, ifd0Off + 2);
    writeU16(buf, 4, ifd0Off + 4); // LONG
    writeU32(buf, 1, ifd0Off + 6);
    writeU32(buf, gpsIfdOff, ifd0Off + 10);
    writeU32(buf, 0, ifd0Off + 14);

    // GPS IFD: 4 entries
    writeU16(buf, 4, gpsIfdOff);
    const latDataOff = 100;
    const lonDataOff = 128;
    const writeEntry = (idx, tag, type, count, valOrOff, isAscii) => {
        const p = gpsIfdOff + 2 + idx * 12;
        writeU16(buf, tag, p);
        writeU16(buf, type, p + 2);
        writeU32(buf, count, p + 4);
        if (isAscii) {
            buf.write(valOrOff, p + 8, 'latin1');
        } else {
            writeU32(buf, valOrOff, p + 8);
        }
    };
    writeEntry(0, 0x0001, 2, 2, `${latRef}\0`, true);
    writeEntry(1, 0x0002, 5, 3, latDataOff, false);
    writeEntry(2, 0x0003, 2, 2, `${lonRef}\0`, true);
    writeEntry(3, 0x0004, 5, 3, lonDataOff, false);
    writeU32(buf, 0, gpsIfdOff + 2 + 4 * 12);

    for (let i = 0; i < 3; i += 1) {
        writeU32(buf, latDms[i][0], latDataOff + i * 8);
        writeU32(buf, latDms[i][1], latDataOff + i * 8 + 4);
        writeU32(buf, lonDms[i][0], lonDataOff + i * 8);
        writeU32(buf, lonDms[i][1], lonDataOff + i * 8 + 4);
    }
    return buf;
}

function wrapJpegWithApp1Exif(jpegBuf, tiffBuf) {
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

function buildPngChunk(type, data) {
    const typeBuf = Buffer.from(type, 'latin1');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function insertPngChunk(pngBuf, type, data) {
    const chunk = buildPngChunk(type, data);
    // Insert right after 8-byte PNG signature + IHDR chunk (25 bytes)
    const ihdrLen = pngBuf.readUInt32BE(8);
    const afterIhdr = 8 + 12 + ihdrLen;
    return Buffer.concat([
        pngBuf.subarray(0, afterIhdr),
        chunk,
        pngBuf.subarray(afterIhdr),
    ]);
}

function buildWebpWithChunk(chunkType, chunkPayload) {
    const padded =
        chunkPayload.length & 1
            ? Buffer.concat([chunkPayload, Buffer.from([0])])
            : chunkPayload;
    const chunkHdr = Buffer.alloc(8);
    chunkHdr.write(chunkType, 0, 'latin1');
    chunkHdr.writeUInt32LE(chunkPayload.length, 4);
    const totalSize = 4 + chunkHdr.length + padded.length;
    const riff = Buffer.alloc(12);
    riff.write('RIFF', 0, 'latin1');
    riff.writeUInt32LE(totalSize, 4);
    riff.write('WEBP', 8, 'latin1');
    return Buffer.concat([riff, chunkHdr, padded]);
}

function makeIsoBox(type, payload) {
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(8 + payload.length, 0);
    hdr.write(type, 4, 'latin1');
    return Buffer.concat([hdr, payload]);
}

function buildHeicWithIlocExif(tiffBuf, { multiExtent = false } = {}) {
    const ftyp = makeIsoBox('ftyp', Buffer.from('heic\0\0\0\0heic', 'latin1'));
    const exifBlob = Buffer.concat([
        Buffer.from([0, 0, 0, 6]),
        Buffer.from('Exif\0\0', 'latin1'),
        tiffBuf,
    ]);

    // Build infe v2 (itemId=1, itemType='Exif')
    const infePayload = Buffer.alloc(12);
    infePayload[0] = 2; // version 2
    infePayload.writeUInt16BE(1, 4); // itemId = 1
    infePayload.write('Exif', 8, 'latin1');
    const infeBox = makeIsoBox('infe', infePayload);
    const iinfPayload = Buffer.concat([
        Buffer.from([0, 0, 0, 0, 0, 1]),
        infeBox,
    ]);
    const iinfBox = makeIsoBox('iinf', iinfPayload);

    // Build iloc v0 (offsetSize=4, lengthSize=4, baseOffsetSize=0)
    const buildMetaWithOffsets = (extents) => {
        const parts = [
            Buffer.from([0, 0, 0, 0]), // version + flags
            Buffer.from([0x44, 0x00]), // offsetSize=4, lengthSize=4, baseOffset=0
            Buffer.from([0, 1]), // itemCount = 1
            Buffer.from([0, 1]), // itemId = 1
            Buffer.from([0, 0]), // dataRefIndex = 0
            Buffer.from([0, extents.length]), // extentCount
        ];
        for (const [off, len] of extents) {
            const b = Buffer.alloc(8);
            b.writeUInt32BE(off, 0);
            b.writeUInt32BE(len, 4);
            parts.push(b);
        }
        const ilocBox = makeIsoBox('iloc', Buffer.concat(parts));
        const metaPayload = Buffer.concat([
            Buffer.from([0, 0, 0, 0]),
            iinfBox,
            ilocBox,
        ]);
        return makeIsoBox('meta', metaPayload);
    };

    if (!multiExtent) {
        const dummyMeta = buildMetaWithOffsets([[0, exifBlob.length]]);
        const mdatPayloadOffset = ftyp.length + dummyMeta.length + 8;
        const realMeta = buildMetaWithOffsets([
            [mdatPayloadOffset, exifBlob.length],
        ]);
        const mdat = makeIsoBox('mdat', exifBlob);
        return Buffer.concat([ftyp, realMeta, mdat]);
    }

    const splitAt = Math.floor(exifBlob.length / 2);
    const part1 = exifBlob.subarray(0, splitAt);
    const part2 = exifBlob.subarray(splitAt);
    const gap = Buffer.alloc(16, 0xaa);
    const dummyMeta = buildMetaWithOffsets([
        [0, part1.length],
        [0, part2.length],
    ]);
    const mdatPayloadOffset = ftyp.length + dummyMeta.length + 8;
    const realMeta = buildMetaWithOffsets([
        [mdatPayloadOffset, part1.length],
        [mdatPayloadOffset + part1.length + gap.length, part2.length],
    ]);
    const mdat = makeIsoBox('mdat', Buffer.concat([part1, gap, part2]));
    return Buffer.concat([ftyp, realMeta, mdat]);
}

function buildCr3WithCmt4Gps(lat, lon) {
    // In CR3 CMT4, IFD0 IS the GPS IFD directly
    const buf = Buffer.alloc(220);
    buf.write('II', 0, 'latin1');
    buf.writeUInt16LE(42, 2);
    buf.writeUInt32LE(8, 4); // IFD0 = GPS IFD at offset 8
    buf.writeUInt16LE(4, 8);
    const latRef = lat < 0 ? 'S' : 'N';
    const lonRef = lon < 0 ? 'W' : 'E';
    const latDms = toDmsRationals(Math.abs(lat));
    const lonDms = toDmsRationals(Math.abs(lon));
    const latDataOff = 80;
    const lonDataOff = 112;
    const writeEntry = (idx, tag, type, count, valOrOff, isAscii) => {
        const p = 10 + idx * 12;
        buf.writeUInt16LE(tag, p);
        buf.writeUInt16LE(type, p + 2);
        buf.writeUInt32LE(count, p + 4);
        if (isAscii) {
            buf.write(valOrOff, p + 8, 'latin1');
        } else {
            buf.writeUInt32LE(valOrOff, p + 8);
        }
    };
    writeEntry(0, 0x0001, 2, 2, `${latRef}\0`, true);
    writeEntry(1, 0x0002, 5, 3, latDataOff, false);
    writeEntry(2, 0x0003, 2, 2, `${lonRef}\0`, true);
    writeEntry(3, 0x0004, 5, 3, lonDataOff, false);
    for (let i = 0; i < 3; i += 1) {
        buf.writeUInt32LE(latDms[i][0], latDataOff + i * 8);
        buf.writeUInt32LE(latDms[i][1], latDataOff + i * 8 + 4);
        buf.writeUInt32LE(lonDms[i][0], lonDataOff + i * 8);
        buf.writeUInt32LE(lonDms[i][1], lonDataOff + i * 8 + 4);
    }
    const ftyp = makeIsoBox('ftyp', Buffer.from('crx \0\0\0\0crx ', 'latin1'));
    const cmt4 = makeIsoBox('CMT4', buf);
    return Buffer.concat([ftyp, cmt4]);
}

// =========================================================================
// 1. Android WebAPK / Share Target Manifest, Caddyfile, Schema & Compose/Env
// =========================================================================

test('Android WebAPK manifest: id="/", PNG-only icons (zero SVG), localized shortcuts, Cache-Control: no-cache, and Caddy/Schema/Env parity', async () => {
    const ruManifest = buildWebManifest({
        appName: 'Семейная галерея',
        appShortName: 'Галерея',
        language: 'ru',
    });
    const enManifest = buildWebManifest({
        appName: 'Family Gallery',
        appShortName: 'Gallery',
        language: 'en',
    });

    for (const m of [ruManifest, enManifest]) {
        assert.equal(m.id, '/');
        assert.equal(m.start_url, '/');
        assert.equal(m.scope, '/');
        assert.equal(m.display, 'standalone');
        assert.equal(m.icons.length, 3);
        assert.equal(
            m.icons.some(
                (i) => i.src.endsWith('.svg') || i.type === 'image/svg+xml',
            ),
            false,
            'Manifest must NEVER contain SVG icons (breaks Android WebAPK minting)',
        );
        assert.deepEqual(
            m.icons.map((i) => `${i.src}|${i.sizes}|${i.purpose}`),
            [
                '/icon-192.png|192x192|any',
                '/icon-512.png|512x512|any',
                '/icon-maskable-512.png|512x512|maskable',
            ],
        );
        assert.equal(Array.isArray(m.shortcuts), true);
        assert.equal(m.shortcuts.length, 1);
        assert.equal(m.shortcuts[0].url, '/edit');
        assert.deepEqual(m.shortcuts[0].icons, [
            { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
        ]);
        assert.equal(m.share_target.action, '/share-target');
        assert.equal(m.share_target.method, 'POST');
    }
    assert.notEqual(ruManifest.shortcuts[0].name, enManifest.shortcuts[0].name);

    // Live router: Cache-Control is 'no-cache' (NO no-store) & /api/app-config NEVER exposes stripGpsByDefault
    const app = express();
    app.use(
        createAppConfigRouter({
            getAppConfig: async () => ({
                appName: 'Private Gallery',
                appShortName: 'Gallery',
                language: 'en',
                stripGpsByDefault: true, // even if passed, /api/app-config must NEVER emit it
            }),
        }),
    );
    await withTestServer(app, async (baseUrl) => {
        const manifestRes = await fetch(`${baseUrl}/manifest.webmanifest`);
        assert.equal(manifestRes.status, 200);
        assert.equal(manifestRes.headers.get('cache-control'), 'no-cache');
        assert.equal(
            manifestRes.headers.get('cache-control').includes('no-store'),
            false,
        );

        const cfgRes = await fetch(`${baseUrl}/api/app-config`);
        const cfg = await cfgRes.json();
        assert.equal('stripGpsByDefault' in cfg, false);
    });

    // File checks: Caddyfile, 01-create-tables.sql, schema.js, docker-compose.yaml, .env.example
    const repoRoot = path.resolve(process.cwd(), '..');
    const [caddyfile, initSql, schemaJs, composeYaml, envExample] =
        await Promise.all([
            fs.readFile(path.join(repoRoot, 'caddy', 'Caddyfile'), 'utf8'),
            fs.readFile(
                path.join(repoRoot, 'db', 'init', '01-create-tables.sql'),
                'utf8',
            ),
            fs.readFile(
                path.join(repoRoot, 'backend', 'utils', 'schema.js'),
                'utf8',
            ),
            fs.readFile(path.join(repoRoot, 'docker-compose.yaml'), 'utf8'),
            fs.readFile(path.join(repoRoot, '.env.example'), 'utf8'),
        ]);

    const manifestBlock = caddyfile.match(
        /handle \/manifest\.webmanifest\s*\{[\s\S]*?reverse_proxy backend:3000[\s\S]*?\n\t\}/,
    )?.[0];
    assert.ok(manifestBlock, 'Caddyfile must handle /manifest.webmanifest');
    assert.match(manifestBlock, /Cache-Control "no-cache"/);
    assert.equal(manifestBlock.includes('no-store'), false);

    for (const src of [initSql, schemaJs]) {
        assert.match(src, /latitude double precision/);
        assert.match(src, /longitude double precision/);
        assert.match(src, /idx_media_metadata_geo/);
        assert.match(src, /map_enabled boolean NOT NULL DEFAULT true/);
        assert.match(src, /map_lat double precision/);
        assert.match(src, /map_lon double precision/);
        assert.match(src, /map_label text/);
        assert.match(src, /strip_gps boolean/);
        assert.match(src, /save_map_coords boolean/);
    }

    for (const v of [
        'MAP_STREETS_ENABLED',
        'MAP_TILE_URL',
        'MAP_TILE_INVERT',
        'MAP_TILE_ATTRIBUTION',
        'MAP_TILE_USER_AGENT',
        'MAP_EXTERNAL_LINK_TEMPLATE',
    ]) {
        assert.match(composeYaml, new RegExp(v));
        assert.match(envExample, new RegExp(v));
    }
});

// =========================================================================
// 2. Zero-Deps GPS Extraction (Photos + Videos)
// =========================================================================

test('extractLocation parses JPEG, TIFF/BigTIFF, CR3 CMT4, WebP EXIF/XMP, PNG eXIf/iTXt, HEIC iinf/iloc (single & multi-extent), rejects Null Island & bad coords', async () => {
    const baseJpeg = await sharp({
        create: {
            width: 8,
            height: 8,
            channels: 3,
            background: { r: 10, g: 20, b: 30 },
        },
    })
        .jpeg()
        .toBuffer();
    const basePng = await sharp({
        create: {
            width: 8,
            height: 8,
            channels: 3,
            background: { r: 10, g: 20, b: 30 },
        },
    })
        .png()
        .toBuffer();

    // 1. JPEG APP1 EXIF (Little-Endian, N/E — Moscow)
    const moscowTiffLe = buildTiffWithGps(55.7558, 37.6173, {
        littleEndian: true,
    });
    const moscowJpeg = wrapJpegWithApp1Exif(baseJpeg, moscowTiffLe);
    const moscowLoc = extractLocation(moscowJpeg);
    assert.ok(moscowLoc);
    assert.ok(Math.abs(moscowLoc.latitude - 55.7558) < 1e-4);
    assert.ok(Math.abs(moscowLoc.longitude - 37.6173) < 1e-4);

    // After stripLocation(), extractLocation() MUST return null!
    const strippedJpeg = stripLocation(moscowJpeg);
    assert.equal(strippedJpeg.changed, true);
    assert.equal(hasLocation(strippedJpeg.buffer), false);
    assert.equal(extractLocation(strippedJpeg.buffer), null);

    // 2. Direct TIFF Big-Endian (S/W — Buenos Aires)
    const baTiffBe = buildTiffWithGps(-34.6037, -58.3816, {
        littleEndian: false,
    });
    const baLoc = extractLocation(baTiffBe);
    assert.ok(baLoc);
    assert.ok(Math.abs(baLoc.latitude - -34.6037) < 1e-4);
    assert.ok(Math.abs(baLoc.longitude - -58.3816) < 1e-4);

    // 3. BigTIFF (magic 43, 64-bit offsets — Tokyo)
    const tokyoBigTiff = buildTiffWithGps(35.6762, 139.6503, {
        littleEndian: true,
        bigTiff: true,
    });
    const tokyoLoc = extractLocation(tokyoBigTiff);
    assert.ok(tokyoLoc);
    assert.ok(Math.abs(tokyoLoc.latitude - 35.6762) < 1e-4);
    assert.ok(Math.abs(tokyoLoc.longitude - 139.6503) < 1e-4);

    // 4. Canon CR3 CMT4 box (Paris)
    const cr3Buf = buildCr3WithCmt4Gps(48.8566, 2.3522);
    const cr3Loc = extractLocation(cr3Buf);
    assert.ok(cr3Loc);
    assert.ok(Math.abs(cr3Loc.latitude - 48.8566) < 1e-4);
    assert.ok(Math.abs(cr3Loc.longitude - 2.3522) < 1e-4);

    // 5. WebP RIFF EXIF (raw TIFF and Exif\0\0 prefixed) & WebP XMP
    const webpRawExif = buildWebpWithChunk('EXIF', moscowTiffLe);
    assert.ok(Math.abs(extractLocation(webpRawExif).latitude - 55.7558) < 1e-4);

    const webpPrefixedExif = buildWebpWithChunk(
        'EXIF',
        Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), baTiffBe]),
    );
    assert.ok(
        Math.abs(extractLocation(webpPrefixedExif).longitude - -58.3816) < 1e-4,
    );

    const xmpXml = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:GPSLatitude="37,46.494N" exif:GPSLongitude="122,25.164W"/></rdf:RDF></x:xmpmeta>`;
    const webpXmp = buildWebpWithChunk('XMP ', Buffer.from(xmpXml, 'utf8'));
    const sfLoc = extractLocation(webpXmp);
    assert.ok(sfLoc);
    assert.ok(Math.abs(sfLoc.latitude - 37.7749) < 1e-4);
    assert.ok(Math.abs(sfLoc.longitude - -122.4194) < 1e-4);

    // 6. PNG eXIf & compressed iTXt XMP
    const pngExif = insertPngChunk(basePng, 'eXIf', moscowTiffLe);
    assert.ok(Math.abs(extractLocation(pngExif).latitude - 55.7558) < 1e-4);

    const compressedXmp = zlib.deflateSync(Buffer.from(xmpXml, 'utf8'));
    const itxtData = Buffer.concat([
        Buffer.from('XML:com.adobe.xmp\0', 'latin1'),
        Buffer.from([1, 0, 0, 0]), // compressed=1, method=0, lang='', translated=''
        compressedXmp,
    ]);
    const pngXmp = insertPngChunk(basePng, 'iTXt', itxtData);
    assert.ok(Math.abs(extractLocation(pngXmp).longitude - -122.4194) < 1e-4);

    // 7. ISO BMFF HEIC (meta/iinf/iloc single-extent AND multi-extent Exif)
    const heicSingle = buildHeicWithIlocExif(moscowTiffLe, {
        multiExtent: false,
    });
    assert.ok(Math.abs(extractLocation(heicSingle).latitude - 55.7558) < 1e-4);
    const heicMulti = buildHeicWithIlocExif(baTiffBe, { multiExtent: true });
    assert.ok(Math.abs(extractLocation(heicMulti).latitude - -34.6037) < 1e-4);

    // 8. Invalid & Null Island (0, 0) rejection
    const nullIsland = buildTiffWithGps(0, 0);
    assert.equal(extractLocation(nullIsland), null);
    const outOfRange = buildTiffWithGps(95, 200);
    assert.equal(extractLocation(outOfRange), null);
    const zeroDen = buildTiffWithGps(55.75, 37.61, { badDenominator: true });
    assert.equal(extractLocation(zeroDen), null);
    assert.equal(extractLocation(Buffer.from('not-an-image')), null);
    assert.equal(extractLocation(null), null);
});

test('extractVideoLocation & validateProbeResult parse ISO 6709 decimal/DMS from format & stream tags and reject Null Island/dates', () => {
    // Decimal degrees + altitude
    assert.deepEqual(parseIso6709Location('+55.7558+037.6173+145.2/'), {
        latitude: 55.7558,
        longitude: 37.6173,
    });
    assert.deepEqual(parseIso6709Location('+51.5074-0.1278/'), {
        latitude: 51.5074,
        longitude: -0.1278,
    });
    assert.deepEqual(parseIso6709Location('+1.3521+103.8198/'), {
        latitude: 1.3521,
        longitude: 103.8198,
    });
    // DDMM & DDMMSS
    const dm = parseIso6709Location('+5545.348+03737.038/');
    assert.ok(Math.abs(dm.latitude - 55.7558) < 1e-4);
    assert.ok(Math.abs(dm.longitude - 37.6173) < 1e-4);
    const dms = parseIso6709Location('-335207.7+1511233.5/');
    assert.ok(Math.abs(dms.latitude - -33.868806) < 1e-4);
    assert.ok(Math.abs(dms.longitude - 151.209306) < 1e-4);

    // Rejects Null Island, out-of-range, invalid minutes, ISO timestamps
    assert.equal(parseIso6709Location('+0.0000+0.0000/'), null);
    assert.equal(parseIso6709Location('+91.0000+037.0000/'), null);
    assert.equal(parseIso6709Location('+55.0000-181.0000/'), null);
    assert.equal(parseIso6709Location('+5565.00+03710.00/'), null);
    assert.equal(parseIso6709Location('2025-12-27T10:20:30+03:00'), null);

    // Probe tags priority: Apple QuickTime, location, location-eng, ©xyz, stream tags
    assert.deepEqual(
        extractVideoLocation({
            format: {
                tags: {
                    'com.apple.quicktime.location.ISO6709':
                        '+48.8566+002.3522+035.000/',
                },
            },
            streams: [],
        }),
        { latitude: 48.8566, longitude: 2.3522 },
    );
    assert.deepEqual(
        extractVideoLocation({
            format: { tags: { '©xyz': '-34.6037-058.3816/' } },
            streams: [],
        }),
        { latitude: -34.6037, longitude: -58.3816 },
    );
    assert.deepEqual(
        extractVideoLocation({
            format: { tags: {} },
            streams: [
                {
                    codec_type: 'video',
                    tags: { 'location-eng': '+35.6762+139.6503/' },
                },
            ],
        }),
        { latitude: 35.6762, longitude: 139.6503 },
    );

    // validateProbeResult attaches `location`
    const validated = validateProbeResult({
        format: {
            format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
            duration: '12.5',
            tags: { location: '+55.7558+037.6173/' },
        },
        streams: [
            {
                codec_type: 'video',
                codec_name: 'h264',
                width: 1920,
                height: 1080,
                avg_frame_rate: '30/1',
            },
        ],
    });
    assert.deepEqual(validated.location, {
        latitude: 55.7558,
        longitude: 37.6173,
    });
});

// =========================================================================
// 3. GPS Policy: app_settings, Admin Settings, Uploads & Workers
// =========================================================================

test('GPS policy: appConfig strip_gps_by_default cache/persistence, Admin GET/PUT /settings, upload overrides & workers', async () => {
    invalidateAppConfigCache();
    const settings = new Map();
    let reads = 0;
    const mockQuery = async (sql, params = []) => {
        const q = String(sql).replace(/\s+/g, ' ').trim();
        if (q.startsWith('SELECT key, value FROM public.app_settings')) {
            reads += 1;
            const rows = (params[0] || [])
                .filter((k) => settings.has(k))
                .map((k) => ({ key: k, value: settings.get(k) }));
            return { rows, rowCount: rows.length };
        }
        if (q.startsWith('INSERT INTO public.app_settings')) {
            settings.set(params[0], params[1]);
            return { rows: [], rowCount: 1 };
        }
        throw new Error(`Unexpected SQL: ${q}`);
    };

    // Env fallback when DB setting unset
    assert.equal(
        await getStripGpsByDefault({
            query: mockQuery,
            ensureSchema: async () => {},
            env: { STRIP_GPS_ON_UPLOAD: 'true' },
        }),
        true,
    );
    assert.equal(
        await getStripGpsByDefault({
            query: mockQuery,
            ensureSchema: async () => {},
            env: { STRIP_GPS_ON_UPLOAD: 'false' },
        }),
        false,
    );

    // Persist & TTL cache
    let now = 1_000_000;
    await setStripGpsByDefault(true, {
        query: mockQuery,
        ensureSchema: async () => {},
        useCache: true,
        now: () => now,
    });
    assert.equal(settings.get(STRIP_GPS_SETTING_KEY), 'true');
    const readsBefore = reads;
    assert.equal(
        await getStripGpsByDefault({
            query: mockQuery,
            ensureSchema: async () => {},
            useCache: true,
            now: () => now + 5_000,
            env: { STRIP_GPS_ON_UPLOAD: 'false' },
        }),
        true,
    );
    assert.equal(reads, readsBefore);
    invalidateAppConfigCache();

    // Admin GET/PUT /api/admin/settings supports stripGpsByDefault alone & rejects non-boolean
    let savedStripGps = false;
    const auditLogs = [];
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
            setUiLanguage: async (lang) => lang,
            getStripGpsByDefault: async () => savedStripGps,
            setStripGpsByDefault: async (v) => {
                savedStripGps = v;
                return v;
            },
            logAction: (_req, action, details, opts) => {
                auditLogs.push({ action, details, opts });
            },
        }),
    );

    await withTestServer(adminApp, async (baseUrl) => {
        const g1 = await (await fetch(`${baseUrl}/api/admin/settings`)).json();
        assert.equal(g1.stripGpsByDefault, false);

        const bad = await fetch(`${baseUrl}/api/admin/settings`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ stripGpsByDefault: 'yes' }),
        });
        assert.equal(bad.status, 400);

        const ok = await fetch(`${baseUrl}/api/admin/settings`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ stripGpsByDefault: true }),
        });
        assert.equal(ok.status, 200);
        const okJson = await ok.json();
        assert.equal(okJson.stripGpsByDefault, true);
        assert.equal(savedStripGps, true);
        assert.deepEqual(auditLogs[0].opts.meta, { stripGpsByDefault: true });
    });

    // Upload GPS policy: when envStripGpsOnUpload=true & stripGps='false', coords are extracted BEFORE stripping original!
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-map-upload-'));
    try {
        const baseJpeg = await sharp({
            create: {
                width: 16,
                height: 16,
                channels: 3,
                background: { r: 30, g: 60, b: 90 },
            },
        })
            .jpeg()
            .toBuffer();
        const gpsJpeg = wrapJpegWithApp1Exif(
            baseJpeg,
            buildTiffWithGps(55.7558, 37.6173),
        );
        const jpgPath = path.join(tmpDir, 'gps.jpg');
        await fs.writeFile(jpgPath, gpsJpeg);

        const publishedJobs = [];
        const uploadedBuffers = [];
        const uploadRes = makeResMock();
        await handleMediaUploadRequest(
            {
                body: { path: '2026/trip', stripGps: 'false' },
                session: { user: { id: 5, username: 'kate', role: 'editor' } },
                files: {
                    image: [
                        {
                            originalname: 'gps.jpg',
                            mimetype: 'image/jpeg',
                            path: jpgPath,
                            size: gpsJpeg.length,
                        },
                    ],
                },
                _uploadTempDir: tmpDir,
            },
            uploadRes,
            {
                deps: {
                    logAction: () => {},
                    getCardByPath: async () => ({ id: 1, path: '2026/trip' }),
                    envStripGpsOnUpload: true,
                    getStripGpsByDefault: async () => true,
                    uploadToS3: async (buf, key) => {
                        if (key.startsWith('original_photo/')) {
                            uploadedBuffers.push(Buffer.from(buf));
                        }
                        return { ETag: '"e1"' };
                    },
                    setJobProgress: async () => {},
                    publishPhotoJob: async (job) => publishedJobs.push(job),
                },
            },
        );

        assert.equal(uploadRes.statusCode, 200);
        assert.equal(uploadedBuffers.length, 1);
        assert.equal(
            hasLocation(uploadedBuffers[0]),
            false,
            'Original S3 file must still be stripped when env STRIP_GPS_ON_UPLOAD=true',
        );
        assert.equal(publishedJobs.length, 1);
        assert.equal(publishedJobs[0].stripGps, true);
        assert.equal(publishedJobs[0].saveMapCoords, true);
        assert.ok(Math.abs(publishedJobs[0].latitude - 55.7558) < 1e-4);
        assert.ok(Math.abs(publishedJobs[0].longitude - 37.6173) < 1e-4);

        // photoJobProcessor extracts GPS when saveMapCoords=true and derived WebP has ZERO GPS
        const photoSaved = [];
        const derivedWebps = [];
        await processPhotoJob(
            {
                jobType: 'photo-upload',
                folderPath: '2026/trip',
                baseName: '10',
                sourceKey: 'original_photo/2026/trip/10.jpg',
                originalKey: 'original_photo/2026/trip/10.jpg',
                statusKey: 'processing/2026/trip/10.json',
                stripGps: false,
                saveMapCoords: true,
            },
            {
                deps: {
                    getObjectBufferFromS3: async () => gpsJpeg,
                    uploadToS3: async (buf, key) => {
                        if (key.endsWith('.webp')) {
                            derivedWebps.push(Buffer.from(buf));
                        }
                        return { ETag: '"etag-10"' };
                    },
                    deleteFromS3: async () => {},
                    setJobProgress: async () => {},
                    saveDimensions: async (_e, _w, _h, meta) =>
                        photoSaved.push(meta),
                    syncCardByPath: async () => {},
                },
            },
        );
        assert.equal(photoSaved.length, 1);
        assert.ok(Math.abs(photoSaved[0].latitude - 55.7558) < 1e-4);
        assert.ok(Math.abs(photoSaved[0].longitude - 37.6173) < 1e-4);
        assert.ok(derivedWebps.length > 0);
        for (const webpBuf of derivedWebps) {
            assert.equal(hasLocation(webpBuf), false);
            assert.equal(extractLocation(webpBuf), null);
        }

        // galleryReconcileJobProcessor extracts GPS when !stripGpsByDefault, skips when stripGpsByDefault
        const recKeep = [];
        await processGalleryReconcileJob(
            {
                folderPath: '2026/trip',
                statusKey: 'processing/reconcile/2026/trip/r1.json',
            },
            {
                deps: {
                    getStripGpsByDefault: async () => false,
                    listAllObjects: async (prefix) =>
                        prefix.startsWith('original_photo/')
                            ? [{ Key: 'original_photo/2026/trip/55.jpg' }]
                            : [],
                    getObjectBufferFromS3: async () => gpsJpeg,
                    uploadToS3: async () => ({ ETag: '"rec-55"' }),
                    saveDimensions: async (_e, _w, _h, meta) =>
                        recKeep.push(meta),
                    syncCardByPath: async () => {},
                },
            },
        );
        assert.equal(recKeep.length, 1);
        assert.ok(Math.abs(recKeep[0].latitude - 55.7558) < 1e-4);

        const recStrip = [];
        await processGalleryReconcileJob(
            {
                folderPath: '2026/trip',
                statusKey: 'processing/reconcile/2026/trip/r2.json',
            },
            {
                deps: {
                    getStripGpsByDefault: async () => true,
                    listAllObjects: async (prefix) =>
                        prefix.startsWith('original_photo/')
                            ? [{ Key: 'original_photo/2026/trip/56.jpg' }]
                            : [],
                    getObjectBufferFromS3: async () => gpsJpeg,
                    uploadToS3: async () => ({ ETag: '"rec-56"' }),
                    saveDimensions: async (_e, _w, _h, meta) =>
                        recStrip.push(meta),
                    syncCardByPath: async () => {},
                },
            },
        );
        assert.equal(recStrip.length, 1);
        assert.equal(recStrip[0].latitude, null);
        assert.equal(recStrip[0].longitude, null);
    } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
    }

    // completeMultipartSession honors persisted upload_sessions.strip_gps & save_map_coords without desyncing cleanupSource
    const publishedMultipart = [];
    const sessionRow = {
        id: '11111111-1111-4111-8111-111111111111',
        user_id: '7',
        folder_path: '2026/trip',
        base_name: 'video_100',
        bare_name: '100',
        orig_ext: '.mp4',
        source_key: 'processing/source/2026/trip/video_100.mp4',
        original_video_key: 'original_video/2026/trip/100.mp4',
        cover_source_key: null,
        status_key: 'processing/2026/trip/video_100.json',
        s3_upload_id: 'u1',
        gallery_uid: 'g1',
        file_size: 10 * 1024 * 1024,
        part_size: 10 * 1024 * 1024,
        total_parts: 1,
        uploaded_parts: { 1: 'e1' },
        status: 'active',
        notify_family: true,
        strip_gps: true,
        save_map_coords: false,
        expires_at: new Date(Date.now() + 3600_000).toISOString(),
    };
    const mpRes = await completeMultipartSession({
        uploadId: sessionRow.id,
        userId: 7,
        uploaderName: 'kate',
        deps: {
            envStripGpsOnUpload: false,
            ensureSchema: async () => {},
            query: async (sql) => {
                if (sql.includes("SET status = 'completing'")) {
                    sessionRow.status = 'completing';
                    return { rows: [{ ...sessionRow }], rowCount: 1 };
                }
                if (sql.includes("SET status = 'completed'")) {
                    sessionRow.status = 'completed';
                    return { rows: [], rowCount: 1 };
                }
                return { rows: [], rowCount: 0 };
            },
            completeMultipartUpload: async () => ({ etag: 'done' }),
            setJobProgress: async () => {},
            uploadToS3: async () => {},
            publishPhotoJob: async (job) => publishedMultipart.push(job),
        },
    });
    assert.equal(mpRes.ok, true);
    assert.equal(publishedMultipart[0].stripGps, true);
    assert.equal(publishedMultipart[0].saveMapCoords, false);
    assert.equal(publishedMultipart[0].cleanupSource, true);

    // videoJobProcessor saves meta.location BEFORE stripping when saveMapCoords=true
    const videoSaved = [];
    const tinyPng = await sharp({
        create: {
            width: 32,
            height: 24,
            channels: 3,
            background: { r: 20, g: 40, b: 80 },
        },
    })
        .png()
        .toBuffer();
    await processVideoJob(
        {
            folderPath: '2026/trip',
            baseName: 'video_200',
            bareName: '200',
            origExt: '.mp4',
            sourceKey: 'processing/source/2026/trip/video_200.mp4',
            originalVideoKey: 'original_video/2026/trip/200.mp4',
            statusKey: 'processing/2026/trip/video_200.json',
            stripGps: true,
            saveMapCoords: true,
            cleanupSource: true,
        },
        {
            deps: {
                headObjectMeta: async () => ({
                    exists: true,
                    size: 512,
                    uid: 'u200',
                }),
                checkTmpDiskSpace: async () => ({ ok: true }),
                downloadS3ToFile: async (_k, dest) => {
                    await fs.writeFile(dest, Buffer.alloc(512, 1));
                    return { size: 512, etag: 'e' };
                },
                probeAndValidateVideo: async () => ({
                    demuxer: 'mov',
                    containerFamily: 'isobmff',
                    duration: 10,
                    takenAt: '2026-07-01T10:00:00.000Z',
                    location: { latitude: 48.8566, longitude: 2.3522 },
                    width: 1280,
                    height: 720,
                    displayWidth: 1280,
                    displayHeight: 720,
                    rotation: 0,
                    rotationSource: 'none',
                    videoCodec: 'h264',
                    pixFmt: 'yuv420p',
                    profile: 'High',
                    level: 40,
                    sar: '1:1',
                    isHdrOr10Bit: false,
                    videoBitrate: 2_000_000,
                    hasAudio: false,
                    audioCodec: null,
                    fps: 30,
                    hasLocationMetadata: true,
                    hasExtraStreams: false,
                    attachedPicCount: 0,
                    nonAvStreamCount: 0,
                }),
                stripVideoOriginalMetadata: async (_in, out) => {
                    await fs.writeFile(out, Buffer.alloc(512, 2));
                },
                extractVideoCoverFrame: async (_in, outPng) => {
                    await fs.writeFile(outPng, tinyPng);
                },
                remuxWebVideoRendition: async (_in, out) => {
                    await fs.writeFile(out, Buffer.alloc(512, 3));
                },
                uploadFileToS3Multipart: async () => ({ etag: 'mp' }),
                uploadToS3: async () => ({ ETag: '"prev-200"' }),
                deleteFromS3: async () => {},
                setJobProgress: async () => {},
                syncCardByPath: async () => {},
                saveDimensions: async (_e, _w, _h, meta) =>
                    videoSaved.push(meta),
            },
        },
    );
    assert.equal(videoSaved.length, 1);
    assert.equal(videoSaved[0].latitude, 48.8566);
    assert.equal(videoSaved[0].longitude, 2.3522);
});

// =========================================================================
// 4. Media Metadata Persistence, Rename Preservation, Clear & Guest Privacy
// =========================================================================

test('mediaDimensions persists/preserves/clears lat/lon across rename, and guest /api/share NEVER leaks GPS/map/mapConfig', async () => {
    assert.deepEqual(normalizeMediaCoordinates(0, 0), {
        latitude: null,
        longitude: null,
    });
    assert.deepEqual(normalizeMediaCoordinates(55.7558, 37.6173), {
        latitude: 55.7558,
        longitude: 37.6173,
    });

    const store = new Map();
    const mockQuery = async (sql, params = []) => {
        const norm = sql.replace(/\s+/g, ' ').trim();
        if (norm.startsWith('INSERT INTO public.media_dimensions')) {
            return { rows: [], rowCount: 1 };
        }
        if (norm.startsWith('INSERT INTO public.media_metadata')) {
            const hasExplicitCreated = norm.includes(
                'created_at, uploader_user_id',
            );
            store.set(params[0], {
                preview_key: params[0],
                folder_path: params[1],
                etag: params[2],
                duration_sec: params[3],
                taken_at: params[4],
                camera_model: params[5],
                file_size: params[6],
                content_hash: params[7],
                created_at: hasExplicitCreated
                    ? params[8]
                    : '2026-07-01T10:00:00.000Z',
                uploader_user_id: hasExplicitCreated ? params[9] : params[8],
                latitude: hasExplicitCreated ? params[10] : params[9],
                longitude: hasExplicitCreated ? params[11] : params[10],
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
        if (
            norm.startsWith('UPDATE public.media_metadata SET latitude = NULL')
        ) {
            const row = store.get(params[0]);
            if (row) {
                row.latitude = null;
                row.longitude = null;
                return { rows: [], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
        }
        if (norm.startsWith('SELECT preview_key, etag, duration_sec')) {
            const includeLoc = norm.includes('latitude');
            return {
                rows: params[0]
                    .map((k) => store.get(k))
                    .filter(Boolean)
                    .map((r) => {
                        const out = { ...r };
                        if (!includeLoc) {
                            delete out.latitude;
                            delete out.longitude;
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

    await saveDimensions(
        'e1',
        400,
        300,
        {
            previewKey: 'preview/2026/trip/1.webp',
            folderPath: '2026/trip',
            latitude: 55.7558,
            longitude: 37.6173,
        },
        { query: mockQuery, ensureTable: async () => {} },
    );

    // Reorder / soft-delete / restore preserves latitude & longitude
    await renameMediaMetadataKeys(
        [
            {
                sourceKey: 'preview/2026/trip/1.webp',
                targetKey: 'preview/2026/trip/7.webp',
            },
        ],
        { ensureTable: async () => {}, client: { query: mockQuery } },
    );
    const authRead = await getMediaMetadataForPreviews(
        [{ key: 'preview/2026/trip/7.webp', etag: 'e1' }],
        { query: mockQuery, ensureTable: async () => {} },
    );
    assert.equal(authRead.get('preview/2026/trip/7.webp').latitude, 55.7558);
    assert.equal(authRead.get('preview/2026/trip/7.webp').longitude, 37.6173);

    // Guest read with includeLocation: false completely omits latitude & longitude
    const guestRead = await getMediaMetadataForPreviews(
        [{ key: 'preview/2026/trip/7.webp', etag: 'e1' }],
        {
            query: mockQuery,
            ensureTable: async () => {},
            includeUploader: false,
            includeLocation: false,
        },
    );
    assert.equal(
        'latitude' in guestRead.get('preview/2026/trip/7.webp'),
        false,
    );
    assert.equal(
        'longitude' in guestRead.get('preview/2026/trip/7.webp'),
        false,
    );

    // clearMediaLocationRequest validates non-deleted preview keys & clears coords
    assert.equal(
        (
            await clearMediaLocationRequest({
                rawKey: 'preview/2026/trip/delete_7__deleteCreated_20260701.webp',
            })
        ).httpStatus,
        400,
    );
    assert.equal(
        (
            await clearMediaLocationRequest({
                rawKey: 'preview/2026/trip/../secret/7.webp',
            })
        ).httpStatus,
        400,
    );
    assert.equal(
        (
            await clearMediaLocationRequest({
                rawKey: 'original_photo/2026/trip/7.jpg',
            })
        ).httpStatus,
        400,
    );

    const cleared = await clearMediaLocationRequest({
        rawKey: 'preview/2026/trip/7.webp',
        deps: {
            clearMediaLocation: (k) =>
                clearMediaLocation(k, {
                    query: mockQuery,
                    ensureTable: async () => {},
                }),
        },
    });
    assert.equal(cleared.ok, true);
    assert.equal(cleared.key, 'preview/2026/trip/7.webp');
    assert.equal(store.get('preview/2026/trip/7.webp').latitude, null);
    assert.equal(store.get('preview/2026/trip/7.webp').longitude, null);

    // CRITICAL PRIVACY: Guest Share Router NEVER leaks latitude, longitude, map, or mapConfig
    const shareMetaCalls = [];
    const shareApp = express();
    shareApp.use(
        '/api/share',
        createShareRouter({
            resolveActiveShareByToken: async () => ({
                id: 's1',
                folderPath: '2026/trip',
                cardTitle: 'Trip',
                cardYear: 2026,
                allowDownload: true,
                expiresAt: '2099-01-01T00:00:00.000Z',
                viewsCount: 1,
                maxViews: null,
                selectedItems: null,
            }),
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: 'e1', size: 1000 },
            ],
            getMediaEntry: async () => ({
                e: 'e1',
                o: 'original_photo/2026/trip/1.jpg',
                s: [1280],
            }),
            getMediaMetadataForPreviews: async (items, opts) => {
                shareMetaCalls.push(opts);
                // Even if a buggy caller returned coords, share.js must NEVER emit them
                return new Map([
                    [
                        items[0].key,
                        {
                            width: 400,
                            height: 300,
                            takenAt: '2026-07-01T10:00:00.000Z',
                            cameraModel: 'iPhone',
                            latitude: 55.7558,
                            longitude: 37.6173,
                        },
                    ],
                ]);
            },
            getSignedUrlForKey: async (k) => `https://s3.example/${k}`,
        }),
    );

    await withTestServer(shareApp, async (baseUrl) => {
        const albumJson = await (
            await fetch(`${baseUrl}/api/share/tok123`)
        ).json();
        assert.equal('map' in albumJson, false);
        assert.equal('mapConfig' in albumJson, false);
        assert.equal('latitude' in albumJson.items[0], false);
        assert.equal('longitude' in albumJson.items[0], false);

        const mediaJson = await (
            await fetch(
                `${baseUrl}/api/share/tok123/media?key=${encodeURIComponent('preview/2026/trip/1.webp')}`,
            )
        ).json();
        assert.equal('latitude' in mediaJson, false);
        assert.equal('longitude' in mediaJson, false);
        assert.equal('map' in mediaJson, false);
        assert.equal('mapConfig' in mediaJson, false);

        assert.equal(shareMetaCalls.length, 2);
        for (const opts of shareMetaCalls) {
            assert.equal(opts.includeUploader, false);
            assert.equal(opts.includeLocation, false);
        }
    });
});

// =========================================================================
// 5. Album Map Settings, Cards/Previews Enrichment & GET /api/gallery/map
// =========================================================================

test('cardsStore map validation, GET /cards, GET /previews, and GET /api/gallery/map (privacy, scoping & 400-sign cap)', async () => {
    // Validation helpers
    assert.equal(normalizeMapEnabled(true), true);
    assert.equal(normalizeMapEnabled(false), false);
    assert.throws(() => normalizeMapEnabled('true'));

    assert.deepEqual(normalizeMapCoords(null, null), {
        mapLat: null,
        mapLon: null,
    });
    assert.deepEqual(normalizeMapCoords(55.7558, 37.6173), {
        mapLat: 55.7558,
        mapLon: 37.6173,
    });
    assert.throws(() => normalizeMapCoords(55.7558, null));
    assert.throws(() => normalizeMapCoords(null, 37.6173));
    assert.throws(() => normalizeMapCoords(91, 10));
    assert.throws(() => normalizeMapCoords(10, -181));
    assert.throws(() => normalizeMapCoords('55.75', 37.61));

    assert.equal(normalizeMapLabel('  Sochi  Coast  '), 'Sochi Coast');
    assert.equal(normalizeMapLabel('   '), null);
    assert.equal(normalizeMapLabel(null), null);
    assert.throws(() => normalizeMapLabel('a'.repeat(81)));

    // Geo counts SQL excludes delete_%
    let geoSqlSeen = '';
    const counts = await getGeoCountsByFolder({
        ensureSchema: async () => {},
        query: async (sql) => {
            geoSqlSeen = sql;
            return { rows: [{ folder_path: '2026/trip', geo_count: 4 }] };
        },
    });
    assert.match(geoSqlSeen, /NOT LIKE '%\/delete\\_%' ESCAPE '\\'/);
    assert.equal(counts.get('2026/trip'), 4);

    const singleCount = await getGeoCountForFolder('2026/Trip', {
        ensureSchema: async () => {},
        query: async (_sql, params) => {
            assert.equal(params[0], '2026/trip');
            return { rows: [{ geo_count: 4 }] };
        },
    });
    assert.equal(singleCount, 4);

    // Build 450 geo items across 410 unique cells + 1 deleted + 1 disabled album
    const manyRows = [];
    for (let i = 0; i < 450; i += 1) {
        const lat = 40 + Math.floor(i / 20) * 0.05;
        const lon = 10 + (i % 20) * 0.05;
        manyRows.push({
            preview_key: `preview/2026/trip/${i + 1}.webp`,
            etag: `e${i + 1}`,
            folder_path: '2026/trip',
            taken_at: '2026-07-01T10:00:00.000Z',
            latitude: lat,
            longitude: lon,
        });
    }
    // Soft-deleted row & hidden album row (defense-in-depth must filter both)
    manyRows.push({
        preview_key:
            'preview/2026/trip/delete_999__deleteCreated_20260701.webp',
        etag: 'edel',
        folder_path: '2026/trip',
        taken_at: '2026-07-01T10:00:00.000Z',
        latitude: 55.75,
        longitude: 37.61,
    });
    manyRows.push({
        preview_key: 'preview/2026/secret/1.webp',
        etag: 'esec',
        folder_path: '2026/secret',
        taken_at: '2026-07-01T10:00:00.000Z',
        latitude: 59.93,
        longitude: 30.31,
    });

    const cards = [
        {
            id: 1,
            path: '2026/trip',
            year: 2026,
            title: 'Summer Trip',
            imageCount: 10,
            videoCount: 2,
            sortOrder: 2,
            previewKey: 'preview/2026/trip/1.webp',
            previewEtag: 'e1',
            mapEnabled: true,
            mapLat: 43.5855,
            mapLon: 39.7231,
            mapLabel: 'Sochi',
        },
        {
            id: 2,
            path: '2026/secret',
            year: 2026,
            title: 'Private Home',
            imageCount: 5,
            videoCount: 0,
            sortOrder: 1,
            previewKey: 'preview/2026/secret/1.webp',
            previewEtag: 'esec',
            mapEnabled: false,
            mapLat: 59.93,
            mapLon: 30.31,
            mapLabel: 'Home',
        },
    ];

    let signedItemCalls = 0;
    const galleryApp = express();
    galleryApp.use(express.json());
    galleryApp.use((req, _res, next) => {
        req.session = { user: { id: 9, username: 'viewer', role: 'user' } };
        next();
    });
    galleryApp.use(
        '/api/gallery',
        createGalleryRouter({
            ensureSchema: async () => {},
            listCards: async () => cards,
            getCardByPath: async (p) => cards.find((c) => c.path === p) || null,
            lookupActiveCard: async (p) =>
                cards.find((c) => c.path === p) || null,
            getGeoCountsByFolder: async () => new Map([['2026/trip', 450]]),
            getGeoCountForFolder: async (p) => (p === '2026/trip' ? 450 : 0),
            getUnreadCountsForUser: async () => new Map(),
            markAlbumViewed: async () => {},
            logAction: () => {},
            getFolderPreviews: async () => [
                { key: 'preview/2026/trip/1.webp', etag: 'e1', size: 1200 },
            ],
            getMediaMetadataForPreviews: async () =>
                new Map([
                    [
                        'preview/2026/trip/1.webp',
                        {
                            width: 400,
                            height: 300,
                            latitude: 43.5855,
                            longitude: 39.7231,
                        },
                    ],
                ]),
            query: async (sql, params = []) => {
                if (sql.includes('FROM public.media_metadata m')) {
                    const scoped = params[0]
                        ? manyRows.filter((r) => r.folder_path === params[0])
                        : manyRows;
                    return { rows: scoped };
                }
                return { rows: [] };
            },
            getStableSignedUrl: async (k) => {
                signedItemCalls += 1;
                return `https://s3.example/${k}`;
            },
            getMapPublicConfig: () => ({
                streetsEnabled: true,
                tileInvert: true,
                attribution: '© OpenStreetMap contributors',
                externalLinkTemplate:
                    'https://www.openstreetmap.org/?mlat={lat}&mlon={lon}#map=15/{lat}/{lon}',
            }),
        }),
    );

    await withTestServer(galleryApp, async (baseUrl) => {
        // 1. GET /cards exposes mapEnabled, mapLat, mapLon, mapLabel, geoCount
        const cardsRes = await (
            await fetch(`${baseUrl}/api/gallery/cards`)
        ).json();
        assert.equal(cardsRes.cards[0].mapEnabled, true);
        assert.equal(cardsRes.cards[0].mapLat, 43.5855);
        assert.equal(cardsRes.cards[0].mapLon, 39.7231);
        assert.equal(cardsRes.cards[0].mapLabel, 'Sochi');
        assert.equal(cardsRes.cards[0].geoCount, 450);
        assert.equal(cardsRes.cards[1].mapEnabled, false);

        // 2. GET /previews includes item lat/lon + map + mapConfig
        const prevRes = await (
            await fetch(`${baseUrl}/api/gallery/previews?prefix=2026/trip/`)
        ).json();
        assert.equal(prevRes.items[0].latitude, 43.5855);
        assert.equal(prevRes.items[0].longitude, 39.7231);
        assert.deepEqual(prevRes.map, {
            enabled: true,
            lat: 43.5855,
            lon: 39.7231,
            label: 'Sochi',
            geoCount: 450,
        });
        assert.equal(prevRes.mapConfig.streetsEnabled, true);

        // 3. GET /api/gallery/map excludes map_enabled=false & delete_%, caps item signing at 400 (+ 1 coverUrl)
        signedItemCalls = 0;
        const mapRes = await fetch(`${baseUrl}/api/gallery/map`);
        assert.equal(mapRes.status, 200);
        assert.equal(mapRes.headers.get('cache-control'), 'no-store');
        const mapJson = await mapRes.json();
        assert.equal(mapJson.items.length, 450);
        assert.equal(
            mapJson.items.some((it) => it.folderPath === '2026/secret'),
            false,
        );
        assert.equal(
            mapJson.items.some((it) => it.key.includes('delete_')),
            false,
        );
        assert.equal(mapJson.albumPins.length, 1);
        assert.equal(mapJson.albumPins[0].folderPath, '2026/trip');
        assert.equal(mapJson.albumPins[0].photoCount, 8);
        assert.equal(mapJson.albumPins[0].videoCount, 2);
        assert.equal(mapJson.albumPins[0].geoCount, 450);
        assert.equal(
            mapJson.albumPins[0].coverUrl,
            'https://s3.example/preview/2026/trip/1.webp',
        );
        assert.deepEqual(mapJson.totals, {
            geoItems: 450,
            albumPins: 1,
            mappedAlbums: 1,
        });
        // 400 signed items + 1 album pin cover = 401 calls total!
        const signedInItems = mapJson.items.filter((i) => Boolean(i.url));
        assert.equal(signedInItems.length, 400);
        assert.equal(signedItemCalls, 401);

        // 4. Scoped ?path=2026/secret (map_enabled=false) returns empty items & albumPins
        const hiddenMap = await (
            await fetch(`${baseUrl}/api/gallery/map?path=2026/secret`)
        ).json();
        assert.deepEqual(hiddenMap.items, []);
        assert.deepEqual(hiddenMap.albumPins, []);

        // 5. Invalid path -> 400, missing album -> 404
        assert.equal(
            (await fetch(`${baseUrl}/api/gallery/map?path=../evil`)).status,
            400,
        );
        assert.equal(
            (await fetch(`${baseUrl}/api/gallery/map?path=2026/nonexistent`))
                .status,
            404,
        );
    });
});

// =========================================================================
// 6. Privacy-Shielded Street Tile Proxy (SSRF, Magic Bytes, Cache, Route)
// =========================================================================

test('mapTileProxy: bounds, SSRF validation, DNS pinning, Set-Cookie stripping, magic bytes, 512KB cap, disk LRU cache & route', async () => {
    // 1. Coordinate bounds
    assert.deepEqual(parseTileCoords('0', '0', '0'), { z: 0, x: 0, y: 0 });
    assert.deepEqual(parseTileCoords('19', '524287', '0'), {
        z: 19,
        x: 524287,
        y: 0,
    });
    assert.equal(parseTileCoords('20', '0', '0'), null);
    assert.equal(parseTileCoords('-1', '0', '0'), null);
    assert.equal(parseTileCoords('0', '1', '0'), null);
    assert.equal(parseTileCoords('2', '4', '0'), null);
    assert.equal(parseTileCoords('2', '0', '4'), null);
    assert.equal(parseTileCoords('2.5', '0', '0'), null);
    assert.equal(parseTileCoords('2', '../1', '0'), null);

    // 2. SSRF template validation
    assert.equal(
        validateTileUrlTemplate(
            'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        ).ok,
        true,
    );
    assert.equal(
        validateTileUrlTemplate(
            'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}.png',
        ).ok,
        true,
    );
    for (const bad of [
        'http://tile.openstreetmap.org/{z}/{x}/{y}.png',
        'https://127.0.0.1/{z}/{x}/{y}.png',
        'https://169.254.169.254/{z}/{x}/{y}.png',
        'https://[::1]/{z}/{x}/{y}.png',
        'https://localhost/{z}/{x}/{y}.png',
        'https://backend.internal/{z}/{x}/{y}.png',
        'https://user:pass@tile.openstreetmap.org/{z}/{x}/{y}.png',
        'https://tile.openstreetmap.org:8443/{z}/{x}/{y}.png',
        'https://tile.openstreetmap.org/{z}/{x}/{evil}.png',
        'https://tile.openstreetmap.org/{z}/{x}.png',
    ]) {
        assert.equal(
            validateTileUrlTemplate(bad).ok,
            false,
            `Expected template to be rejected: ${bad}`,
        );
    }

    // 3. External link template & public config
    assert.equal(
        validateExternalLinkTemplate(
            'https://www.openstreetmap.org/?mlat={lat}&mlon={lon}',
        ),
        'https://www.openstreetmap.org/?mlat={lat}&mlon={lon}',
    );
    assert.equal(validateExternalLinkTemplate(''), null);
    assert.equal(
        validateExternalLinkTemplate('http://maps.example.com/{lat}/{lon}'),
        null,
    );
    assert.equal(
        validateExternalLinkTemplate('javascript:alert({lat},{lon})'),
        null,
    );
    assert.equal(
        validateExternalLinkTemplate(
            'https://www.openstreetmap.org/?mlat={lat}',
        ),
        null,
    );
    assert.equal(
        getMapPublicConfig({ MAP_STREETS_ENABLED: 'false' }).streetsEnabled,
        false,
    );
    assert.equal(
        getMapPublicConfig({
            MAP_TILE_URL: 'https://127.0.0.1/{z}/{x}/{y}.png',
        }).streetsEnabled,
        false,
    );
    assert.equal(
        getMapPublicConfig({ MAP_EXTERNAL_LINK_TEMPLATE: '' })
            .externalLinkTemplate,
        null,
    );
    assert.equal(
        buildTileUserAgent({ FRONTEND_URL: 'https://family.example.org/app' }),
        'PrivateGallery/2.0 (+https://family.example.org)',
    );

    // 4. Magic byte detection
    const tinyPng = await sharp({
        create: {
            width: 8,
            height: 8,
            channels: 3,
            background: { r: 20, g: 30, b: 40 },
        },
    })
        .png()
        .toBuffer();
    assert.deepEqual(detectTileImageMime(tinyPng), {
        contentType: 'image/png',
        ext: 'png',
    });
    assert.equal(
        detectTileImageMime(Buffer.from('<html><body>error</body></html>')),
        null,
    );

    // 5. Full proxy: User-Agent, DNS-pinning SSRF block, invalid payload reject, 512KB cap, Set-Cookie stripped, LRU cache & TTL
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pg-tile-cache-'));
    try {
        let nowMs = 10_000_000;
        let upstreamCalls = 0;
        let lastHeaders = null;
        let nextResponseMode = 'ok';
        let nextResolvedIp = '151.101.1.91'; // public IP

        const mockLookup = (_host, _opts, cb) => {
            cb(null, [{ address: nextResolvedIp, family: 4 }]);
        };
        const mockRequest = (opts, onResponse) => {
            const req = new EventEmitter();
            req.destroyed = false;
            req.destroy = () => {
                req.destroyed = true;
            };
            req.end = () => {
                // Trigger DNS-pinned lookup just like real https.Agent
                opts.agent.options.lookup(opts.hostname, {}, (dnsErr) => {
                    if (dnsErr) {
                        queueMicrotask(() => req.emit('error', dnsErr));
                        return;
                    }
                    upstreamCalls += 1;
                    lastHeaders = opts.headers;
                    const res = new EventEmitter();
                    res.statusCode = 200;
                    res.headers = { 'set-cookie': ['tracking=1; Path=/'] };
                    res.resume = () => {};
                    res.destroy = () => {};
                    queueMicrotask(() => {
                        onResponse(res);
                        if (nextResponseMode === 'html') {
                            res.emit(
                                'data',
                                Buffer.from('<html>not a tile</html>'),
                            );
                            res.emit('end');
                        } else if (nextResponseMode === 'oversized') {
                            res.emit('data', Buffer.alloc(600 * 1024, 0xff));
                        } else {
                            res.emit('data', tinyPng);
                            res.emit('end');
                        }
                    });
                });
            };
            return req;
        };

        const proxy = createMapTileProxy({
            cacheDir,
            cacheMaxBytes: tinyPng.length * 2 + 10,
            cacheTtlMs: 7 * 24 * 60 * 60 * 1000,
            env: {
                MAP_STREETS_ENABLED: 'true',
                FRONTEND_URL: 'https://gallery.example.org',
            },
            requestFn: mockRequest,
            lookupFn: mockLookup,
            now: () => nowMs,
        });

        // First fetch -> upstream miss + User-Agent check
        const t1 = await proxy.getTile('2', '1', '1');
        assert.equal(t1.cacheHit, false);
        assert.equal(t1.contentType, 'image/png');
        assert.equal(upstreamCalls, 1);
        assert.match(lastHeaders['User-Agent'], /^PrivateGallery\/2\.0/);

        // Second fetch -> disk cache hit (0 extra upstream calls)
        const t2 = await proxy.getTile('2', '1', '1');
        assert.equal(t2.cacheHit, true);
        assert.equal(upstreamCalls, 1);

        // Advance time beyond 7d TTL -> cache expires & re-fetches
        nowMs += 8 * 24 * 60 * 60 * 1000;
        const t3 = await proxy.getTile('2', '1', '1');
        assert.equal(t3.cacheHit, false);
        assert.equal(upstreamCalls, 2);

        // LRU eviction when exceeding cacheMaxBytes
        nowMs += 1000;
        await proxy.getTile('2', '1', '2');
        nowMs += 1000;
        await proxy.getTile('2', '1', '3');
        const filesLeft = (await fs.readdir(cacheDir)).filter(
            (f) => !f.startsWith('.tmp.'),
        );
        assert.ok(filesLeft.length <= 2, 'Oldest tiles must be LRU-evicted');

        // Rejects HTML payload & oversized > 512KB payload
        nextResponseMode = 'html';
        await assert.rejects(
            () => proxy.getTile('3', '1', '1'),
            (err) =>
                err instanceof MapTileError &&
                err.code === 'MAP_TILE_INVALID_IMAGE',
        );
        nextResponseMode = 'oversized';
        await assert.rejects(
            () => proxy.getTile('3', '1', '2'),
            (err) =>
                err instanceof MapTileError &&
                err.code === 'MAP_TILE_TOO_LARGE',
        );

        // DNS rebinding to metadata IP 169.254.169.254 blocked BEFORE HTTP call!
        nextResponseMode = 'ok';
        nextResolvedIp = '169.254.169.254';
        const callsBeforeSsrf = upstreamCalls;
        await assert.rejects(
            () => proxy.getTile('3', '2', '2'),
            (err) =>
                err instanceof MapTileError &&
                err.code === 'MAP_TILE_SSRF_BLOCKED',
        );
        assert.equal(upstreamCalls, callsBeforeSsrf);

        // HTTP Route GET /api/gallery/map-tiles/:z/:x/:y (returns 200 image, strips Set-Cookie, sets Cache-Control)
        nextResolvedIp = '151.101.1.91';
        const tileApp = express();
        tileApp.use((req, _res, next) => {
            req.session = { user: { id: 3, username: 'viewer', role: 'user' } };
            next();
        });
        tileApp.use(
            '/api/gallery',
            createGalleryRouter({
                getMapTile: (z, x, y) => proxy.getTile(z, x, y),
            }),
        );

        await withTestServer(tileApp, async (baseUrl) => {
            const okTile = await fetch(
                `${baseUrl}/api/gallery/map-tiles/4/2/3`,
            );
            assert.equal(okTile.status, 200);
            assert.equal(okTile.headers.get('content-type'), 'image/png');
            assert.equal(
                okTile.headers.get('cache-control'),
                MAP_TILE_CACHE_CONTROL,
            );
            assert.equal(
                okTile.headers.get('x-content-type-options'),
                'nosniff',
            );
            assert.equal(okTile.headers.get('set-cookie'), null);

            const badCoords = await fetch(
                `${baseUrl}/api/gallery/map-tiles/20/0/0`,
            );
            assert.equal(badCoords.status, 400);
            assert.equal(badCoords.headers.get('cache-control'), 'no-store');
        });

        // Disabled streets -> 404
        const disabledProxy = createMapTileProxy({
            cacheDir,
            env: { MAP_STREETS_ENABLED: 'false' },
        });
        const disabledApp = express();
        disabledApp.use(
            '/api/gallery',
            createGalleryRouter({
                getMapTile: (z, x, y) => disabledProxy.getTile(z, x, y),
            }),
        );
        await withTestServer(disabledApp, async (baseUrl) => {
            const res = await fetch(`${baseUrl}/api/gallery/map-tiles/2/1/1`);
            assert.equal(res.status, 404);
            assert.equal(res.headers.get('cache-control'), 'no-store');
        });
    } finally {
        await fs.rm(cacheDir, { recursive: true, force: true });
    }
});

// =========================================================================
// 7. Audit #315/#316 Regression Tests (Durability, HEIC DoS, SSRF Port, -0, Cache Orphan)
// =========================================================================

test('Audit #315/#316 regressions: multipart strip_gps authority & original preservation, HEIC iloc DoS cap, SSRF port bypass, -0 XMP hemisphere, and .tmp orphan purge', async () => {
    // 1A. Multipart /complete honors authoritative session.strip_gps & session.save_map_coords (cannot bypass GPS strip or desync cleanupSource)
    for (const tc of [
        {
            name: 'init strip_gps=true, complete tries stripGps=false',
            sessionOverrides: {
                source_key: 'processing/source/2026/trip/video_301.mp4',
                original_video_key: 'original_video/2026/trip/301.mp4',
                strip_gps: true,
                save_map_coords: false,
            },
            completeStripGps: false,
            expected: {
                stripGps: true,
                saveMapCoords: false,
                cleanupSource: true,
            },
        },
        {
            name: 'init strip_gps=false, complete tries stripGps=true',
            sessionOverrides: {
                source_key: 'original_video/2026/trip/302.mp4',
                original_video_key: 'original_video/2026/trip/302.mp4',
                strip_gps: false,
                save_map_coords: true,
            },
            completeStripGps: true,
            expected: {
                stripGps: false,
                saveMapCoords: true,
                cleanupSource: false,
            },
        },
    ]) {
        const jobs = [];
        const row = {
            id: '22222222-2222-4222-8222-222222222222',
            user_id: '7',
            folder_path: '2026/trip',
            base_name: 'video_301',
            bare_name: '301',
            orig_ext: '.mp4',
            cover_source_key: null,
            status_key: 'processing/2026/trip/video_301.json',
            s3_upload_id: 'u1',
            gallery_uid: 'g1',
            file_size: 10 * 1024 * 1024,
            part_size: 10 * 1024 * 1024,
            total_parts: 1,
            uploaded_parts: { 1: 'e1' },
            status: 'active',
            notify_family: true,
            expires_at: new Date(Date.now() + 3600_000).toISOString(),
            ...tc.sessionOverrides,
        };
        const res = await completeMultipartSession({
            uploadId: row.id,
            userId: 7,
            uploaderName: 'kate',
            stripGps: tc.completeStripGps,
            deps: {
                envStripGpsOnUpload: false,
                ensureSchema: async () => {},
                query: async (sql) => {
                    if (sql.includes("SET status = 'completing'")) {
                        row.status = 'completing';
                        return { rows: [{ ...row }], rowCount: 1 };
                    }
                    if (sql.includes("SET status = 'completed'")) {
                        row.status = 'completed';
                        return { rows: [], rowCount: 1 };
                    }
                    return { rows: [], rowCount: 0 };
                },
                completeMultipartUpload: async () => ({ etag: 'done' }),
                setJobProgress: async () => {},
                uploadToS3: async () => {},
                publishPhotoJob: async (job) => jobs.push(job),
            },
        });
        assert.equal(res.ok, true, tc.name);
        assert.equal(jobs[0].stripGps, tc.expected.stripGps, tc.name);
        assert.equal(jobs[0].saveMapCoords, tc.expected.saveMapCoords, tc.name);
        assert.equal(jobs[0].cleanupSource, tc.expected.cleanupSource, tc.name);
    }

    // 1B. videoJobProcessor: when sourceKey === originalVideoKey and stripGps=true, transient failure NEVER deletes original_video/
    const deletedOnTransient = [];
    const tinyPng = await sharp({
        create: {
            width: 16,
            height: 16,
            channels: 3,
            background: { r: 20, g: 40, b: 80 },
        },
    })
        .png()
        .toBuffer();
    await assert.rejects(
        () =>
            processVideoJob(
                {
                    folderPath: '2026/trip',
                    baseName: 'video_303',
                    bareName: '303',
                    origExt: '.mp4',
                    sourceKey: 'original_video/2026/trip/303.mp4',
                    originalVideoKey: 'original_video/2026/trip/303.mp4',
                    statusKey: 'processing/2026/trip/video_303.json',
                    stripGps: true,
                    cleanupSource: false,
                },
                {
                    attempt: 1,
                    maxAttempts: 3,
                    deps: {
                        headObjectMeta: async () => ({
                            exists: true,
                            size: 512,
                            uid: 'u303',
                        }),
                        checkTmpDiskSpace: async () => ({ ok: true }),
                        downloadS3ToFile: async (_k, dest) => {
                            await fs.writeFile(dest, Buffer.alloc(512, 1));
                            return { size: 512, etag: 'e' };
                        },
                        probeAndValidateVideo: async () => ({
                            demuxer: 'mov',
                            containerFamily: 'isobmff',
                            duration: 10,
                            takenAt: null,
                            location: null,
                            width: 1280,
                            height: 720,
                            displayWidth: 1280,
                            displayHeight: 720,
                            rotation: 0,
                            rotationSource: 'none',
                            videoCodec: 'h264',
                            pixFmt: 'yuv420p',
                            profile: 'High',
                            level: 40,
                            sar: '1:1',
                            isHdrOr10Bit: false,
                            videoBitrate: 2_000_000,
                            hasAudio: false,
                            audioCodec: null,
                            fps: 30,
                            hasLocationMetadata: true,
                            hasExtraStreams: false,
                            attachedPicCount: 0,
                            nonAvStreamCount: 0,
                        }),
                        stripVideoOriginalMetadata: async (_in, out) => {
                            await fs.writeFile(out, Buffer.alloc(512, 2));
                        },
                        extractVideoCoverFrame: async (_in, outPng) => {
                            await fs.writeFile(outPng, tinyPng);
                        },
                        remuxWebVideoRendition: async (_in, out) => {
                            await fs.writeFile(out, Buffer.alloc(512, 3));
                        },
                        uploadFileToS3Multipart: async (_p, key) => {
                            if (key.startsWith('video_1080/')) {
                                throw new Error('Transient S3 503');
                            }
                            return { etag: 'mp' };
                        },
                        uploadToS3: async () => ({ ETag: '"ok"' }),
                        deleteFromS3: async (k) => deletedOnTransient.push(k),
                        setJobProgress: async () => {},
                        syncCardByPath: async () => {},
                        saveDimensions: async () => {},
                    },
                },
            ),
        /Transient S3 503/,
    );
    assert.equal(
        deletedOnTransient.includes('original_video/2026/trip/303.mp4'),
        false,
        'Transient failure must NEVER delete original_video/ when sourceKey === originalVideoKey',
    );

    // 2. HEIC iloc zero-byte extent CPU DoS & invalid field size abort fast + fail-closed
    const itemCount = 100;
    const ilocParts = [
        Buffer.from([0, 0, 0, 0]), // version 0
        Buffer.from([0x00, 0x00]), // offsetSize=0, lengthSize=0, baseOffsetSize=0
        Buffer.from([0, itemCount]),
    ];
    for (let i = 1; i <= itemCount; i += 1) {
        const entry = Buffer.alloc(6);
        entry.writeUInt16BE(i, 0); // itemId
        entry.writeUInt16BE(0, 2); // dataRefIndex
        entry.writeUInt16BE(65535, 4); // extentCount = 65535 with 0-byte extents!
        ilocParts.push(entry);
    }
    const evilIloc = makeIsoBox('iloc', Buffer.concat(ilocParts));
    const evilMeta = makeIsoBox(
        'meta',
        Buffer.concat([Buffer.from([0, 0, 0, 0]), evilIloc]),
    );
    const evilHeic = Buffer.concat([
        makeIsoBox('ftyp', Buffer.from('heic\0\0\0\0heic', 'latin1')),
        evilMeta,
    ]);

    const t0 = Date.now();
    assert.equal(extractLocation(evilHeic), null);
    const stripEvil = stripLocation(evilHeic);
    const elapsedMs = Date.now() - t0;
    assert.equal(stripEvil.unstrippedWarning, true);
    assert.ok(
        elapsedMs < 50,
        `Malformed HEIC iloc must abort immediately (took ${elapsedMs}ms)`,
    );

    // 3. SSRF non-standard port bypass via {z}/{x}/{y} in authority rejected
    for (const badPortTpl of [
        'https://tile.openstreetmap.org:{z}443/{x}/{y}.png',
        'https://tile.openstreetmap.org:{x}443/{z}/{y}.png',
        'https://tile.openstreetmap.org:{y}443/{z}/{x}.png',
        'https://{z}.tile.openstreetmap.org/{x}/{y}.png',
    ]) {
        assert.equal(
            validateTileUrlTemplate(badPortTpl).ok,
            false,
            `Expected authority placeholder template to be rejected: ${badPortTpl}`,
        );
    }

    // 4. Negative-zero degree (-0,30.0 and -0,15,30) preserves Southern/Western negative hemisphere
    const negZeroXmp = `<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" exif:GPSLatitude="-0,30.0" exif:GPSLongitude="-0,15,30"/></rdf:RDF></x:xmpmeta>`;
    const negZeroWebp = buildWebpWithChunk(
        'XMP ',
        Buffer.from(negZeroXmp, 'utf8'),
    );
    const negZeroLoc = extractLocation(negZeroWebp);
    assert.ok(negZeroLoc);
    assert.equal(negZeroLoc.latitude, -0.5);
    assert.equal(negZeroLoc.longitude, -0.258333);

    // 5. Tile disk cache purges stale .tmp.* orphans (>5m) while preserving fresh active .tmp.*
    const tmpCacheDir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'pg-tile-orphan-'),
    );
    try {
        const nowMs = 100_000_000;
        const staleTmp = path.join(tmpCacheDir, '.tmp.stale-orphan');
        const freshTmp = path.join(tmpCacheDir, '.tmp.fresh-active');
        await fs.writeFile(staleTmp, Buffer.alloc(128, 1));
        await fs.writeFile(freshTmp, Buffer.alloc(128, 2));
        const staleDate = new Date(nowMs - 10 * 60 * 1000);
        const freshDate = new Date(nowMs - 30 * 1000);
        await fs.utimes(staleTmp, staleDate, staleDate);
        await fs.utimes(freshTmp, freshDate, freshDate);

        const proxy = createMapTileProxy({
            cacheDir: tmpCacheDir,
            now: () => nowMs,
        });
        await proxy.enforceDiskCacheBounds();
        const remaining = await fs.readdir(tmpCacheDir);
        assert.equal(remaining.includes('.tmp.stale-orphan'), false);
        assert.equal(remaining.includes('.tmp.fresh-active'), true);
    } finally {
        await fs.rm(tmpCacheDir, { recursive: true, force: true });
    }
});

after(async () => {
    await pool.end().catch(() => {});
});
