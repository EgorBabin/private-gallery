import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import sharp from 'sharp';
import pool from '../db.js';
import { stripLocation, hasLocation } from '../utils/stripLocation.js';
import { DERIVED_CACHE_CONTROL } from '../utils/s3Client.js';
import {
    buildCoverExtractArgs,
    buildFastPathRemuxArgs,
    buildOriginalStripArgs,
    buildSeiStripBsfArgs,
    computeRemuxOutputByteCap,
    ffprobeJson,
    findLocationMetadata,
    inspectMp4LocationBoxes,
    probeAndValidateVideo,
    remuxWebVideoRendition,
    runFfmpegProcess,
    stripVideoOriginalMetadata,
    validateProbeResult,
} from '../utils/videoProcessor.js';
import { readConvertedFile } from '../utils/sourceDecoder.js';
import {
    isDeterministicInvalidMediaError,
    isPermanentJobError,
    isTransientSystemError,
    markPermanentJobError,
} from '../utils/jobErrors.js';
import {
    acquireFolderSweepLock,
    claimNextJob,
    completeJob,
    computeJobHeartbeatIntervalMs,
    folderLockId,
    getFoldersWithActiveJobs,
    publishFolderMutationJobSingleFlight,
    releaseFolderSweepLock,
    releaseJob,
    requeueJobWithDelay,
    touchJobLock,
} from '../utils/jobQueue.js';
import {
    renameMediaMetadataKeys,
    saveDimensions,
} from '../utils/mediaDimensions.js';
import { processPhotoJob } from '../workers/photoJobProcessor.js';
import { processVideoJob } from '../workers/videoJobProcessor.js';
import { sweepExpiredSoftDeletedMedia } from '../workers/softDeleteSweeper.js';
import { sweepExpiredMultipartUploads } from '../workers/multipartSweeper.js';
import { startGalleryCacheRefresher } from '../workers/galleryCacheRefresher.js';
import {
    matchesExistingTarget,
    processGalleryReorderJob,
} from '../workers/galleryReorderJobProcessor.js';
import { processGallerySoftDeleteJob } from '../workers/gallerySoftDeleteJobProcessor.js';
import { processGalleryReconcileJob } from '../workers/galleryReconcileJobProcessor.js';
import { startPushBatchWorker } from '../workers/pushBatchWorker.js';
import {
    executeClaimedJob,
    handleDroppedJob,
    resolveJobOutcome,
    shouldReleaseJobOnShutdown,
} from '../worker.js';

// --- Binary fixture builders ---

function makeIsoBox(type, payload) {
    const header = Buffer.alloc(8);
    header.writeUInt32BE(8 + payload.length, 0);
    header.write(type, 4, 'latin1');
    return Buffer.concat([header, payload]);
}

function makeFullBox(type, version, flags, payload) {
    const vf = Buffer.alloc(4);
    vf.writeUInt32BE(((version & 0xff) << 24) | (flags & 0xffffff), 0);
    return makeIsoBox(type, Buffer.concat([vf, payload]));
}

function injectPngChunkBeforeIend(pngBuf, type, data) {
    const iendOffset = pngBuf.length - 12;
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'latin1');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([
        pngBuf.subarray(0, iendOffset),
        lenBuf,
        typeBuf,
        data,
        crcBuf,
        pngBuf.subarray(iendOffset),
    ]);
}

function verifyPngCrcs(pngBuf) {
    let pos = 8;
    while (pos + 12 <= pngBuf.length) {
        const len = pngBuf.readUInt32BE(pos);
        const type = pngBuf.toString('latin1', pos + 4, pos + 8);
        const dataEnd = pos + 8 + len;
        const expected = zlib.crc32(pngBuf.subarray(pos + 4, dataEnd));
        const actual = pngBuf.readUInt32BE(dataEnd);
        assert.equal(actual, expected, `Invalid PNG CRC for chunk ${type}`);
        if (type === 'IEND') {
            break;
        }
        pos = dataEnd + 4;
    }
}

function makeTiffWithGpsAndPadding({
    includeWindowsPadding = false,
    corruptGpsCount = false,
} = {}) {
    const ifd0Offset = 8;
    const gpsIfdOffset = ifd0Offset + 2 + 12 + 4;
    const gpsEntries = includeWindowsPadding ? 2 : 1;
    const gpsIfdSize = 2 + gpsEntries * 12 + 4;
    const buf = Buffer.alloc(gpsIfdOffset + gpsIfdSize, 0);
    buf.write('II', 0, 'latin1');
    buf.writeUInt16LE(42, 2);
    buf.writeUInt32LE(ifd0Offset, 4);
    buf.writeUInt16LE(1, ifd0Offset);
    buf.writeUInt16LE(0x8825, ifd0Offset + 2);
    buf.writeUInt16LE(4, ifd0Offset + 4);
    buf.writeUInt32LE(1, ifd0Offset + 6);
    buf.writeUInt32LE(gpsIfdOffset, ifd0Offset + 10);

    buf.writeUInt16LE(corruptGpsCount ? 999 : gpsEntries, gpsIfdOffset);
    // Entry 0: GPSLatitudeRef = "N\0"
    buf.writeUInt16LE(0x0001, gpsIfdOffset + 2);
    buf.writeUInt16LE(2, gpsIfdOffset + 4);
    buf.writeUInt32LE(2, gpsIfdOffset + 6);
    buf.write('N\0', gpsIfdOffset + 10, 'latin1');

    if (includeWindowsPadding) {
        // Windows Explorer padding tag 0xea1c (> 0x1f) — previously caused fail-open return null!
        buf.writeUInt16LE(0xea1c, gpsIfdOffset + 14);
        buf.writeUInt16LE(7, gpsIfdOffset + 16);
        buf.writeUInt32LE(4, gpsIfdOffset + 18);
        buf.writeUInt32LE(0x1c1c1c1c, gpsIfdOffset + 22);
    }

    return buf;
}

function makeBigTiffWithGps() {
    // BigTIFF (magic 43, offsetSize=8)
    const ifd0Offset = 16;
    // IFD0: 8-byte count + 1*20-byte entry + 8-byte next = 36 bytes
    const gpsIfdOffset = ifd0Offset + 36;
    const gpsIfdSize = 8 + 20 + 8;
    const buf = Buffer.alloc(gpsIfdOffset + gpsIfdSize, 0);
    buf.write('II', 0, 'latin1');
    buf.writeUInt16LE(43, 2);
    buf.writeUInt16LE(8, 4);
    buf.writeUInt16LE(0, 6);
    buf.writeBigUInt64LE(BigInt(ifd0Offset), 8);

    // IFD0: 1 entry -> 0x8825 (GPS IFD)
    buf.writeBigUInt64LE(1n, ifd0Offset);
    buf.writeUInt16LE(0x8825, ifd0Offset + 8);
    buf.writeUInt16LE(16, ifd0Offset + 10); // LONG8
    buf.writeBigUInt64LE(1n, ifd0Offset + 12);
    buf.writeBigUInt64LE(BigInt(gpsIfdOffset), ifd0Offset + 20);

    // GPS IFD: 1 entry -> GPSLatitudeRef = "S\0"
    buf.writeBigUInt64LE(1n, gpsIfdOffset);
    buf.writeUInt16LE(0x0001, gpsIfdOffset + 8);
    buf.writeUInt16LE(2, gpsIfdOffset + 10);
    buf.writeBigUInt64LE(2n, gpsIfdOffset + 12);
    buf.write('S\0', gpsIfdOffset + 20, 'latin1');

    return buf;
}

function makeTiffWithIfd1AndSubIfdGps() {
    // IFD0 has SubIFD (0x014A) + nextIfdOffset -> IFD1, both containing GPS IFDs
    const ifd0Offset = 8;
    const subIfdOffset = 40;
    const ifd1Offset = 72;
    const gps1Offset = 104;
    const gps2Offset = 136;
    const buf = Buffer.alloc(176, 0);
    buf.write('II', 0, 'latin1');
    buf.writeUInt16LE(42, 2);
    buf.writeUInt32LE(ifd0Offset, 4);

    // IFD0: 1 entry (SubIFD) + next -> IFD1
    buf.writeUInt16LE(1, ifd0Offset);
    buf.writeUInt16LE(0x014a, ifd0Offset + 2);
    buf.writeUInt16LE(4, ifd0Offset + 4);
    buf.writeUInt32LE(1, ifd0Offset + 6);
    buf.writeUInt32LE(subIfdOffset, ifd0Offset + 10);
    buf.writeUInt32LE(ifd1Offset, ifd0Offset + 14);

    // SubIFD -> gps1Offset
    buf.writeUInt16LE(1, subIfdOffset);
    buf.writeUInt16LE(0x8825, subIfdOffset + 2);
    buf.writeUInt16LE(4, subIfdOffset + 4);
    buf.writeUInt32LE(1, subIfdOffset + 6);
    buf.writeUInt32LE(gps1Offset, subIfdOffset + 10);

    // IFD1 -> gps2Offset
    buf.writeUInt16LE(1, ifd1Offset);
    buf.writeUInt16LE(0x8825, ifd1Offset + 2);
    buf.writeUInt16LE(4, ifd1Offset + 4);
    buf.writeUInt32LE(1, ifd1Offset + 6);
    buf.writeUInt32LE(gps2Offset, ifd1Offset + 10);

    // GPS1 & GPS2
    for (const off of [gps1Offset, gps2Offset]) {
        buf.writeUInt16LE(1, off);
        buf.writeUInt16LE(0x0001, off + 2);
        buf.writeUInt16LE(2, off + 4);
        buf.writeUInt32LE(2, off + 6);
        buf.write('N\0', off + 10, 'latin1');
    }

    return buf;
}

function makeJpegSegment(markerByte, payload) {
    const hdr = Buffer.alloc(4);
    hdr[0] = 0xff;
    hdr[1] = markerByte;
    hdr.writeUInt16BE(payload.length + 2, 2);
    return Buffer.concat([hdr, payload]);
}

function makeIptcDataset(record, dataset, text) {
    const val = Buffer.from(text, 'utf8');
    const hdr = Buffer.alloc(5);
    hdr[0] = 0x1c;
    hdr[1] = record;
    hdr[2] = dataset;
    hdr.writeUInt16BE(val.length, 3);
    return Buffer.concat([hdr, val]);
}

function makeApp13WithIptc(datasetsBuf) {
    const pad = datasetsBuf.length & 1 ? Buffer.alloc(1, 0) : Buffer.alloc(0);
    const bimHdr = Buffer.alloc(12);
    bimHdr.write('8BIM', 0, 'latin1');
    bimHdr.writeUInt16BE(0x0404, 4);
    bimHdr.writeUInt16BE(0, 6); // empty Pascal name + pad
    bimHdr.writeUInt32BE(datasetsBuf.length, 8);
    return makeJpegSegment(
        0xed,
        Buffer.concat([
            Buffer.from('Photoshop 3.0\0', 'latin1'),
            bimHdr,
            datasetsBuf,
            pad,
        ]),
    );
}

// =========================================================================
// 1. C-1: stripLocation.js comprehensive privacy & fail-closed tests
// =========================================================================

test('C-1: stripLocation wipes GPS IFD with Windows 0xea1c padding and fails closed on malformed GPS IFD', () => {
    const withWinPad = makeTiffWithGpsAndPadding({
        includeWindowsPadding: true,
    });
    assert.equal(hasLocation(withWinPad), true);
    const res = stripLocation(withWinPad);
    assert.equal(res.changed, true);
    assert.equal(res.unstrippedWarning, false);
    assert.equal(hasLocation(res.buffer), false);
    assert.equal(res.buffer.includes(Buffer.from('N\0', 'latin1')), false);

    // Malformed GPS IFD (corrupt entry count exceeding buffer) -> fail-closed!
    const malformed = makeTiffWithGpsAndPadding({ corruptGpsCount: true });
    const malRes = stripLocation(malformed);
    assert.equal(malRes.unstrippedWarning, true);
    assert.equal(hasLocation(malformed), true);
});

test('C-1: stripLocation strips GPS in IFD1, SubIFD (0x014A), and BigTIFF (magic 43)', () => {
    const multiIfd = makeTiffWithIfd1AndSubIfdGps();
    assert.equal(hasLocation(multiIfd), true);
    const multiRes = stripLocation(multiIfd);
    assert.equal(multiRes.changed, true);
    assert.equal(hasLocation(multiRes.buffer), false);

    const bigTiff = makeBigTiffWithGps();
    assert.equal(hasLocation(bigTiff), true);
    const bigRes = stripLocation(bigTiff);
    assert.equal(bigRes.changed, true);
    assert.equal(hasLocation(bigRes.buffer), false);
});

test('C-1: stripLocation strips non-exif XMP (photoshop/Iptc4xmp/drone-dji/custom prefix), JPEG Extended XMP, APP13 IPTC-IIM, and MPF secondary JPEG XMP', async () => {
    const baseJpeg = await sharp({
        create: {
            width: 16,
            height: 16,
            channels: 3,
            background: { r: 80, g: 120, b: 160 },
        },
    })
        .jpeg()
        .toBuffer();

    // Standard XMP with NO uppercase "GPS" string (only photoshop:City / Iptc4xmpCore:Location / drone-dji:GpsLatitude / ns1:GPSLongitude)
    const xmpMain =
        '<x:xmpmeta><rdf:RDF><rdf:Description ' +
        'xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" ' +
        'xmlns:Iptc4xmpCore="http://iptc.org/std/Iptc4xmpCore/1.0/xmlns/" ' +
        'xmlns:drone-dji="http://www.dji.com/drone-dji/1.0/" ' +
        'xmlns:ns1="http://ns.adobe.com/exif/1.0/" ' +
        'photoshop:City="Zurich" photoshop:Country="Switzerland" ' +
        'Iptc4xmpCore:Location="Bahnhofstrasse" ' +
        'drone-dji:GpsLatitude="+47.3769" ' +
        'xmp:CreatorTool="KeepMe">' +
        '<Iptc4xmpExt:LocationShown><rdf:Bag><rdf:li>SecretHome</rdf:li></rdf:Bag></Iptc4xmpExt:LocationShown>' +
        '<ns1:GPSLongitude>8,32.5E</ns1:GPSLongitude>' +
        '</rdf:Description></rdf:RDF></x:xmpmeta>';
    const app1Xmp = makeJpegSegment(
        0xe1,
        Buffer.concat([
            Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'),
            Buffer.from(xmpMain, 'utf8'),
        ]),
    );

    // Extended XMP APP1 segment
    const extXmpXml =
        '<x:xmpmeta><rdf:RDF><rdf:Description exif:GPSLatitude="55,45N" /></rdf:RDF></x:xmpmeta>';
    const extHdr = Buffer.concat([
        Buffer.from('http://ns.adobe.com/xmp/extension/\0', 'latin1'),
        Buffer.from('0123456789ABCDEF0123456789ABCDEF', 'latin1'),
        Buffer.alloc(8, 0),
    ]);
    const app1ExtXmp = makeJpegSegment(
        0xe1,
        Buffer.concat([extHdr, Buffer.from(extXmpXml, 'utf8')]),
    );

    // APP13 IPTC-IIM location datasets (City 2:90, Sublocation 2:92, Country 2:101) + non-location Caption 2:120
    const iptcData = Buffer.concat([
        makeIptcDataset(2, 90, 'Berlin'),
        makeIptcDataset(2, 92, 'Mitte'),
        makeIptcDataset(2, 101, 'Germany'),
        makeIptcDataset(2, 120, 'VacationCaption'),
    ]);
    const app13 = makeApp13WithIptc(iptcData);

    // Secondary MPF JPEG appended after primary EOI containing its own XMP GPS
    const secondaryXmp =
        '<x:xmpmeta><rdf:RDF><rdf:Description exif:GPSLatitude="40,42N" /></rdf:RDF></x:xmpmeta>';
    const secondaryJpeg = Buffer.concat([
        baseJpeg.subarray(0, 2),
        makeJpegSegment(
            0xe1,
            Buffer.concat([
                Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'),
                Buffer.from(secondaryXmp, 'utf8'),
            ]),
        ),
        baseJpeg.subarray(2),
    ]);

    const combined = Buffer.concat([
        baseJpeg.subarray(0, 2),
        app1Xmp,
        app1ExtXmp,
        app13,
        baseJpeg.subarray(2),
        secondaryJpeg,
    ]);

    assert.equal(hasLocation(combined), true);
    const res = stripLocation(combined);
    assert.equal(res.changed, true);
    assert.equal(hasLocation(res.buffer), false);

    const outStr = res.buffer.toString('utf8');
    for (const secret of [
        'Zurich',
        'Switzerland',
        'Bahnhofstrasse',
        '+47.3769',
        'SecretHome',
        '8,32.5E',
        '55,45N',
        'Berlin',
        'Mitte',
        'Germany',
        '40,42N',
    ]) {
        assert.equal(
            outStr.includes(secret),
            false,
            `Leaked location metadata: ${secret}`,
        );
    }
    assert.ok(outStr.includes('KeepMe'), 'Non-location XMP should be kept');
    assert.ok(
        outStr.includes('VacationCaption'),
        'Non-location IPTC caption should be kept',
    );
});

test('C-1: stripLocation strips compressed PNG iTXt XMP and zTXt ImageMagick Raw profile type xmp/exif with valid CRCs', async () => {
    const basePng = await sharp({
        create: {
            width: 12,
            height: 12,
            channels: 3,
            background: { r: 20, g: 160, b: 90 },
        },
    })
        .png()
        .toBuffer();

    const xmpXml =
        '<x:xmpmeta><rdf:RDF><rdf:Description photoshop:City="Tokyo" exif:GPSLatitude="35,41N" xmp:Make="Nikon"/></rdf:RDF></x:xmpmeta>';
    const compressedItxt = Buffer.concat([
        Buffer.from('XML:com.adobe.xmp\0', 'latin1'),
        Buffer.from([1, 0]), // compFlag = 1 (zlib), method = 0
        Buffer.from('\0\0', 'latin1'),
        zlib.deflateSync(Buffer.from(xmpXml, 'utf8')),
    ]);

    const tiffHex = makeTiffWithGpsAndPadding().toString('hex');
    const rawProfilePayload = `\nexif\n${String(tiffHex.length / 2).padStart(8, ' ')}\n${tiffHex}\n`;
    const ztxtData = Buffer.concat([
        Buffer.from('Raw profile type exif\0', 'latin1'),
        Buffer.from([0]),
        zlib.deflateSync(Buffer.from(rawProfilePayload, 'latin1')),
    ]);

    let dirtyPng = injectPngChunkBeforeIend(basePng, 'iTXt', compressedItxt);
    dirtyPng = injectPngChunkBeforeIend(dirtyPng, 'zTXt', ztxtData);

    assert.equal(hasLocation(dirtyPng), true);
    const res = stripLocation(dirtyPng);
    assert.equal(res.changed, true);
    assert.equal(res.xmpRewritten, true);
    assert.equal(hasLocation(res.buffer), false);
    verifyPngCrcs(res.buffer);

    const meta = await sharp(res.buffer).metadata();
    assert.equal(meta.width, 12);
    assert.equal(meta.height, 12);
});

test('C-1: stripLocation strips HEIC moov/udta/©xyz + moov/meta/keys/ilst, GIF XMP, Fujifilm RAF, and Minolta MRW', () => {
    // 1. HEIC with moov -> udta -> ©xyz AND moov -> meta -> keys + ilst
    const ftyp = makeIsoBox(
        'ftyp',
        Buffer.from('heic\0\0\0\0heicmif1', 'latin1'),
    );
    const xyzAtom = makeIsoBox(
        '\xa9xyz',
        Buffer.from('\x00\x12\x15\xc7+51.5074-0.1278/', 'latin1'),
    );
    const udta = makeIsoBox('udta', xyzAtom);

    const keyName = Buffer.from(
        'com.apple.quicktime.location.ISO6709',
        'latin1',
    );
    const mdta = makeIsoBox('mdta', keyName);
    const keysCount = Buffer.alloc(4);
    keysCount.writeUInt32BE(1, 0);
    const keysBox = makeFullBox('keys', 0, 0, Buffer.concat([keysCount, mdta]));
    const dataVal = Buffer.concat([
        Buffer.alloc(8, 0),
        Buffer.from('+48.8566+002.3522/', 'latin1'),
    ]);
    const dataBox = makeIsoBox('data', dataVal);
    const item1Hdr = Buffer.alloc(8);
    item1Hdr.writeUInt32BE(8 + dataBox.length, 0);
    item1Hdr.writeUInt32BE(1, 4); // key index 1
    const ilstBox = makeIsoBox('ilst', Buffer.concat([item1Hdr, dataBox]));
    const moovMeta = makeFullBox(
        'meta',
        0,
        0,
        Buffer.concat([keysBox, ilstBox]),
    );
    const moov = makeIsoBox('moov', Buffer.concat([udta, moovMeta]));
    const heic = Buffer.concat([ftyp, moov]);

    assert.equal(hasLocation(heic), true);
    const heicRes = stripLocation(heic);
    assert.equal(heicRes.changed, true);
    assert.equal(hasLocation(heicRes.buffer), false);
    assert.equal(heicRes.buffer.toString('latin1').includes('51.5074'), false);
    assert.equal(heicRes.buffer.toString('latin1').includes('48.8566'), false);

    // 2. GIF with XMP DataXMP extension block
    const gifXmp =
        '<x:xmpmeta><rdf:RDF><rdf:Description exif:GPSLatitude="10,20N"/></rdf:RDF></x:xmpmeta>';
    const gifBuf = Buffer.concat([
        Buffer.from('GIF89a', 'latin1'),
        Buffer.alloc(14, 0),
        Buffer.from([0x21, 0xff, 0x0b]),
        Buffer.from('XMP DataXMP', 'latin1'),
        Buffer.from(gifXmp, 'utf8'),
        Buffer.from([0x01, 0x00, 0x3b]),
    ]);
    assert.equal(hasLocation(gifBuf), true);
    const gifRes = stripLocation(gifBuf);
    assert.equal(gifRes.changed, true);
    assert.equal(hasLocation(gifRes.buffer), false);

    // 3. Minolta MRW with TTW block holding raw TIFF GPS
    const tiffGps = makeTiffWithGpsAndPadding();
    const ttwHdr = Buffer.alloc(8);
    ttwHdr.write('\x00TTW', 0, 'latin1');
    ttwHdr.writeUInt32BE(tiffGps.length, 4);
    const mrwHdr = Buffer.alloc(8);
    mrwHdr.write('\x00MRM', 0, 'latin1');
    mrwHdr.writeUInt32BE(ttwHdr.length + tiffGps.length, 4);
    const mrwBuf = Buffer.concat([mrwHdr, ttwHdr, tiffGps]);
    assert.equal(hasLocation(mrwBuf), true);
    const mrwRes = stripLocation(mrwBuf);
    assert.equal(mrwRes.changed, true);
    assert.equal(hasLocation(mrwRes.buffer), false);
});

// =========================================================================
// 2. C-2 & L-4: runFfmpegProcess SIGTERM -> SIGKILL escalation & AbortError
// =========================================================================

test('C-2 & L-4: runFfmpegProcess keeps killTimer armed until close, escalates SIGTERM -> SIGKILL, and throws AbortError on abort', async () => {
    const signalsReceived = [];
    const makeStubbornChild = () => {
        const child = new EventEmitter();
        child.pid = 999999; // never actually sent to OS when process.kill fails or mocked via child.kill
        child.exitCode = null;
        child.stderr = new EventEmitter();
        child.kill = (sig) => {
            signalsReceived.push(sig);
            if (sig === 'SIGKILL') {
                child.exitCode = 137;
                setImmediate(() => child.emit('close', null, 'SIGKILL'));
            }
            // Deliberately ignore SIGTERM!
        };
        return child;
    };

    const ac = new AbortController();
    const promise = runFfmpegProcess(['-version'], {
        signal: ac.signal,
        timeoutMs: 5000,
        killGraceMs: 40,
        spawnFn: makeStubbornChild,
    });

    setTimeout(() => ac.abort(), 10);

    await assert.rejects(promise, (err) => {
        assert.equal(err?.name, 'AbortError');
        return true;
    });
    assert.deepEqual(signalsReceived, ['SIGTERM', 'SIGKILL']);
});

// =========================================================================
// 3. C-4, H-3, H-4, M-6, L-2: videoProcessor.js
// =========================================================================

test('C-4: findLocationMetadata catches 1/2-digit ISO-6709 coords, telemetry tags, attached_pic & extra AV streams without false-positiving on dates', () => {
    // 1-digit and 2-digit coordinates (London, Paris, Singapore, Moscow integer)
    for (const coord of [
        '+51.5074-0.1278/',
        '+48.8566+2.3522/',
        '+1.3521+103.8198/',
        '+55+037/',
    ]) {
        const found = findLocationMetadata({
            format: { tags: { comment: coord } },
            streams: [{ codec_type: 'video' }],
        });
        assert.equal(
            found.hasLocation,
            true,
            `Expected ISO-6709 coordinate ${coord} to be detected`,
        );
    }

    // ISO-8601 timestamps MUST NOT trigger false positive
    const cleanDate = findLocationMetadata({
        format: {
            tags: {
                creation_time: '2026-06-15T12:34:56.000000+03:00',
                encoder: 'Lavf61.7.100',
            },
        },
        streams: [{ codec_type: 'video' }, { codec_type: 'audio' }],
    });
    assert.equal(cleanDate.hasLocation, false);
    assert.equal(cleanDate.hasExtraStreams, false);

    // attached_pic & second video stream MUST set hasLocation / hasExtraStreams
    const withPicAndExtra = findLocationMetadata({
        format: { tags: {} },
        streams: [
            { codec_type: 'video', disposition: { attached_pic: 0 } },
            { codec_type: 'video', disposition: { attached_pic: 1 } },
            { codec_type: 'video', disposition: { attached_pic: 0 } },
        ],
    });
    assert.equal(withPicAndExtra.attachedPicCount, 1);
    assert.equal(withPicAndExtra.extraAvStreamCount, 1);
    assert.equal(withPicAndExtra.hasExtraStreams, true);
    assert.equal(withPicAndExtra.hasLocation, true);

    // Telemetry tags (gpmf / rtmd / camm)
    const withGpmf = findLocationMetadata({
        format: { tags: {} },
        streams: [
            { codec_type: 'video', tags: { handler_name: 'GoPro GPMF' } },
        ],
    });
    assert.equal(withGpmf.hasLocation, true);
});

test('C-4: validateProbeResult validates attached_pic codecs and dimensions', () => {
    const makeProbe = (picStream) => ({
        format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '5.0' },
        streams: [
            {
                codec_type: 'video',
                codec_name: 'h264',
                width: 1280,
                height: 720,
                avg_frame_rate: '30/1',
                disposition: { attached_pic: 0 },
            },
            picStream,
        ],
    });

    assert.throws(
        () =>
            validateProbeResult(
                makeProbe({
                    codec_type: 'video',
                    codec_name: 'hevc',
                    width: 640,
                    height: 360,
                    disposition: { attached_pic: 1 },
                }),
            ),
        /attached_pic codec/,
    );

    assert.throws(
        () =>
            validateProbeResult(
                makeProbe({
                    codec_type: 'video',
                    codec_name: 'mjpeg',
                    width: 6000,
                    height: 6000,
                    disposition: { attached_pic: 1 },
                }),
            ),
        /attached_pic/,
    );
});

test('C-4: inspectMp4LocationBoxes detects forbidden uuid box inside stsd sample entry and dirty hdlr name', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-mp4-box-'));
    try {
        const makeMp4 = ({ stsdPayload, hdlrName = 'VideoHandler\0' }) => {
            const ftyp = makeIsoBox(
                'ftyp',
                Buffer.from('isom\0\0\0\0isom', 'latin1'),
            );
            const mvhd = makeIsoBox('mvhd', Buffer.alloc(16, 0));
            const hdlr = makeIsoBox(
                'hdlr',
                Buffer.concat([
                    Buffer.alloc(8, 0),
                    Buffer.from('vide', 'latin1'),
                    Buffer.alloc(12, 0),
                    Buffer.from(hdlrName, 'latin1'),
                ]),
            );
            const stsd = makeIsoBox('stsd', stsdPayload);
            const stbl = makeIsoBox('stbl', stsd);
            const minf = makeIsoBox('minf', stbl);
            const mdia = makeIsoBox('mdia', Buffer.concat([hdlr, minf]));
            const trak = makeIsoBox('trak', mdia);
            const moov = makeIsoBox('moov', Buffer.concat([mvhd, trak]));
            const mdat = makeIsoBox('mdat', Buffer.alloc(8, 0));
            return Buffer.concat([ftyp, moov, mdat]);
        };

        // 1. Forbidden uuid child box hidden inside avc1 stsd entry
        const uuidChild = makeIsoBox('uuid', Buffer.alloc(20, 0x41));
        const avc1Body = Buffer.concat([Buffer.alloc(78, 0), uuidChild]);
        const avc1Entry = makeIsoBox('avc1', avc1Body);
        const stsdDirtyHdr = Buffer.alloc(8, 0);
        stsdDirtyHdr.writeUInt32BE(1, 4);
        const dirtyStsdFile = path.join(dir, 'dirty-stsd.mp4');
        await fs.writeFile(
            dirtyStsdFile,
            makeMp4({
                stsdPayload: Buffer.concat([stsdDirtyHdr, avc1Entry]),
            }),
        );
        const stsdRes = await inspectMp4LocationBoxes(dirtyStsdFile);
        assert.equal(stsdRes.safeToSkipRemux, false);
        assert.match(stsdRes.reason, /uuid|stsd/i);

        // 2. GPS coordinates smuggled inside hdlr handler_name
        const dirtyHdlrFile = path.join(dir, 'dirty-hdlr.mp4');
        await fs.writeFile(
            dirtyHdlrFile,
            makeMp4({
                stsdPayload: Buffer.alloc(0),
                hdlrName: 'Cam +51.5074-0.1278/\0',
            }),
        );
        const hdlrRes = await inspectMp4LocationBoxes(dirtyHdlrFile);
        assert.equal(hdlrRes.safeToSkipRemux, false);
        assert.match(hdlrRes.reason, /hdlr/i);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('H-3, H-4, M-6, L-2: ffmpeg arg builders include -fs, -enable_drefs 0, SEI filter_units, optional faststart, and anamorphic SAR cover scale', () => {
    assert.equal(computeRemuxOutputByteCap(100 * 1024 * 1024), 131072000);
    assert.equal(computeRemuxOutputByteCap(1024), 50 * 1024 * 1024);

    assert.deepEqual(buildSeiStripBsfArgs({ videoCodec: 'h264' }), [
        '-bsf:v',
        'filter_units=remove_types=6',
    ]);
    assert.deepEqual(
        buildSeiStripBsfArgs({ videoCodec: 'hevc', isHdrOr10Bit: false }),
        ['-bsf:v', 'filter_units=remove_types=39|40'],
    );
    assert.deepEqual(
        buildSeiStripBsfArgs({ videoCodec: 'hevc', isHdrOr10Bit: true }),
        ['-bsf:v', 'filter_units=remove_types=40'],
    );

    const meta = {
        demuxer: 'mov',
        videoCodec: 'h264',
        hasAudio: true,
        rotation: 0,
        rotationSource: 'none',
    };
    const origArgs = buildOriginalStripArgs('/in.mp4', '/out.mp4', meta, {
        fileSizeBytes: 80 * 1024 * 1024,
        faststart: true,
    });
    assert.ok(origArgs.includes('-enable_drefs'));
    assert.ok(origArgs.includes('-fs'));
    assert.ok(origArgs.includes('filter_units=remove_types=6'));
    assert.ok(origArgs.includes('+faststart'));

    const fastRes = buildFastPathRemuxArgs('/in.mp4', '/out.mp4', meta, {
        fileSizeBytes: 80 * 1024 * 1024,
    });
    assert.ok(fastRes.args.includes('-enable_drefs'));
    assert.ok(fastRes.args.includes('-fs'));
    assert.ok(fastRes.args.includes('filter_units=remove_types=6'));

    const coverArgs = buildCoverExtractArgs('/in.mp4', '/cover.jpg', {
        demuxer: 'mov',
        durationSec: 2,
        sar: '4:3',
    });
    const vfIdx = coverArgs.indexOf('-vf');
    assert.ok(vfIdx > 0);
    assert.match(coverArgs[vfIdx + 1], /iw\*sar/);
    assert.ok(coverArgs.includes('-enable_drefs'));
});

test('C-4 (LIVE FFmpeg): stripVideoOriginalMetadata and remuxWebVideoRendition strip H.264 SEI user_data_unregistered GPS payload while keeping video valid', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-sei-strip-'));
    try {
        const rawH264 = path.join(dir, 'raw.h264');
        const injectedH264 = path.join(dir, 'injected.h264');
        const dirtyMp4 = path.join(dir, 'dirty.mp4');
        const strippedOrig = path.join(dir, 'stripped-orig.mp4');
        const strippedWeb = path.join(dir, 'stripped-web.mp4');

        // 1. Generate 1s H.264 Annex-B elementary stream
        await runFfmpegProcess([
            '-nostdin',
            '-hide_banner',
            '-y',
            '-f',
            'lavfi',
            '-i',
            'color=c=blue:s=320x240:d=1:r=15',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-profile:v',
            'main',
            '-f',
            'h264',
            rawH264,
        ]);

        // 2. Prepend a valid H.264 SEI NAL unit (type 6 = 0x06, payloadType 5 = user_data_unregistered)
        const h264Bytes = await fs.readFile(rawH264);
        const secretMarker = 'DJI_GPS_SECRET_55.7558N_37.6173E';
        const uuid16 = Buffer.from('0123456789abcdef0123456789abcdef', 'hex');
        const seiPayload = Buffer.concat([
            uuid16,
            Buffer.from(secretMarker, 'ascii'),
        ]);
        const seiNal = Buffer.concat([
            Buffer.from([
                0x00,
                0x00,
                0x00,
                0x01,
                0x06,
                0x05,
                seiPayload.length,
            ]),
            seiPayload,
            Buffer.from([0x80]), // RBSP trailing bits
        ]);
        await fs.writeFile(injectedH264, Buffer.concat([seiNal, h264Bytes]));

        // 3. Mux into MP4 with QuickTime location tag too
        await runFfmpegProcess([
            '-nostdin',
            '-hide_banner',
            '-y',
            '-r',
            '15',
            '-i',
            injectedH264,
            '-c:v',
            'copy',
            '-metadata',
            'location=+55.7558+037.6173/',
            dirtyMp4,
        ]);

        const dirtyBytes = await fs.readFile(dirtyMp4);
        assert.ok(
            dirtyBytes.includes(Buffer.from(secretMarker, 'ascii')),
            'Fixture MP4 must contain raw SEI GPS payload before stripping',
        );

        const meta = await probeAndValidateVideo(dirtyMp4);
        await stripVideoOriginalMetadata(dirtyMp4, strippedOrig, meta, {
            fileSizeBytes: dirtyBytes.length,
        });
        const origOutBytes = await fs.readFile(strippedOrig);
        assert.equal(
            origOutBytes.includes(Buffer.from(secretMarker, 'ascii')),
            false,
            'stripVideoOriginalMetadata MUST remove H.264 SEI GPS payload',
        );
        const origBoxCheck = await inspectMp4LocationBoxes(strippedOrig);
        assert.equal(origBoxCheck.safeToSkipRemux, true);

        await remuxWebVideoRendition(dirtyMp4, strippedWeb, meta, {
            fileSizeBytes: dirtyBytes.length,
        });
        const webOutBytes = await fs.readFile(strippedWeb);
        assert.equal(
            webOutBytes.includes(Buffer.from(secretMarker, 'ascii')),
            false,
            'remuxWebVideoRendition MUST remove H.264 SEI GPS payload',
        );
        const webProbe = await probeAndValidateVideo(strippedWeb);
        assert.equal(webProbe.width, 320);
        assert.equal(webProbe.height, 240);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

// =========================================================================
// 4. C-3 & H-5 & H-10: jobQueue.js lock_token fencing & sweep lock + softDeleteSweeper
// =========================================================================

test('C-3 & H-10: jobQueue uses lock_token fencing and cross-process acquireFolderSweepLock', async () => {
    const queries = [];
    const fakeQuery = async (sql, params = []) => {
        queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
        if (sql.includes('RETURNING id, payload, attempts, lock_token')) {
            return {
                rows: [
                    {
                        id: '42',
                        payload: { jobType: 'photo-upload' },
                        attempts: 1,
                        lock_token: params[2],
                    },
                ],
            };
        }
        return { rows: [], rowCount: 1 };
    };

    const claimed = await claimNextJob({
        query: fakeQuery,
        ensureJobsTable: async () => {},
        lockToken: 'tok-abc',
    });
    assert.equal(claimed.lock_token, 'tok-abc');
    assert.match(queries[0].sql, /internalSweep/);

    await touchJobLock('42', 'tok-abc', { query: fakeQuery });
    assert.match(queries.at(-1).sql, /AND lock_token = \$2/);

    await completeJob('42', 'tok-abc', { query: fakeQuery });
    assert.match(queries.at(-1).sql, /AND lock_token = \$2/);

    await requeueJobWithDelay('42', 1000, 'tok-abc', {
        query: fakeQuery,
        ensureJobsTable: async () => {},
    });
    assert.match(queries.at(-1).sql, /AND lock_token = \$3/);

    await releaseJob('42', 'tok-abc', { query: fakeQuery });
    assert.match(queries.at(-1).sql, /AND lock_token = \$2/);

    // acquireFolderSweepLock acquires advisory xact lock and inserts internalSweep sentinel
    const lockCalls = [];
    const fakeClient = {
        query: async (sql, params = []) => {
            lockCalls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
            if (sql.includes('INSERT INTO public.jobs')) {
                return { rows: [{ id: '9001' }], rowCount: 1 };
            }
            return { rows: [], rowCount: 0 };
        },
    };
    const lock = await acquireFolderSweepLock('2026/Trip', {
        ensureJobsTable: async () => {},
        client: fakeClient,
        lockToken: 'sweep-tok-1',
    });
    assert.equal(lock.acquired, true);
    assert.equal(lock.id, '9001');
    assert.equal(lock.lockToken, 'sweep-tok-1');
    assert.deepEqual(lockCalls[0].params, [42819, folderLockId('2026/trip')]);
    assert.match(lockCalls[1].sql, /DELETE FROM public\.jobs/);
    assert.match(lockCalls[3].params[0], /"internalSweep":true/);

    await releaseFolderSweepLock(lock.id, lock.lockToken, { query: fakeQuery });
    assert.match(
        queries.at(-1).sql,
        /DELETE FROM public\.jobs WHERE id = \$1 AND lock_token = \$2/,
    );
});

test('C-3 & H-5: softDeleteSweeper acquires folder sweep lock, deletes variants BEFORE preview/, and preserves preview/ if a variant delete fails', async () => {
    const now = new Date(Date.UTC(2026, 6, 1));
    const expiredBase = 'delete_10__deleteCreated_20260101';
    const deletedOrder = [];
    const metaDeleted = [];
    const releasedLocks = [];

    const listObjects = async (prefix) => {
        if (prefix === 'preview/') {
            return {
                Contents: [
                    { Key: `preview/2026/locked/${expiredBase}.webp` },
                    { Key: `preview/2026/partial/${expiredBase}.webp` },
                    { Key: `preview/2026/ok/${expiredBase}.webp` },
                ],
                IsTruncated: false,
            };
        }
        if (prefix === 'preview/2026/partial/') {
            return {
                Contents: [{ Key: `preview/2026/partial/${expiredBase}.webp` }],
                IsTruncated: false,
            };
        }
        if (prefix === 'original_photo/2026/partial/') {
            return {
                Contents: [
                    { Key: `original_photo/2026/partial/${expiredBase}.jpg` },
                ],
                IsTruncated: false,
            };
        }
        if (prefix === 'preview/2026/ok/') {
            return {
                Contents: [{ Key: `preview/2026/ok/${expiredBase}.webp` }],
                IsTruncated: false,
            };
        }
        if (prefix === 'original_photo/2026/ok/') {
            return {
                Contents: [
                    { Key: `original_photo/2026/ok/${expiredBase}.jpg` },
                ],
                IsTruncated: false,
            };
        }
        return { Contents: [], IsTruncated: false };
    };

    const res = await sweepExpiredSoftDeletedMedia(now, {
        listObjects,
        getFoldersWithActiveJobs: async () => new Set(),
        acquireFolderSweepLock: async (folder) => {
            if (folder === '2026/locked') {
                return {
                    acquired: false,
                    activeJobType: 'gallery-soft-delete',
                    id: null,
                    lockToken: null,
                };
            }
            return {
                acquired: true,
                activeJobType: null,
                id: `lock-${folder}`,
                lockToken: `tok-${folder}`,
            };
        },
        releaseFolderSweepLock: async (id, tok) =>
            releasedLocks.push({ id, tok }),
        deleteFromS3: async (key) => {
            if (key === `original_photo/2026/partial/${expiredBase}.jpg`) {
                throw new Error('S3 503 transient');
            }
            deletedOrder.push(key);
        },
        deleteMediaMetadataKeys: async (keys) => metaDeleted.push(...keys),
        syncCardByPath: async () => {},
    });

    assert.equal(res.skippedFolders, 1);
    assert.equal(res.failedDeletes, 1);
    // For 2026/partial: original failed -> preview MUST NOT be deleted (prevents orphan original!)
    assert.equal(
        deletedOrder.includes(`preview/2026/partial/${expiredBase}.webp`),
        false,
    );
    // For 2026/ok: original MUST be deleted BEFORE preview
    assert.deepEqual(deletedOrder, [
        `original_photo/2026/ok/${expiredBase}.jpg`,
        `preview/2026/ok/${expiredBase}.webp`,
    ]);
    assert.deepEqual(metaDeleted, [`preview/2026/ok/${expiredBase}.webp`]);
    assert.equal(releasedLocks.length, 2);
});

// =========================================================================
// 5. H-2: jobErrors & sourceDecoder
// =========================================================================

test('H-2: transient OS errors & SIGKILL are never classified as deterministic invalid media; readConvertedFile prefers exact output filename', async () => {
    const oomKill = Object.assign(new Error('dcraw_emu failed'), {
        signal: 'SIGKILL',
        killed: true,
    });
    assert.equal(isTransientSystemError(oomKill), true);
    assert.equal(isDeterministicInvalidMediaError(oomKill), false);

    const enospc = Object.assign(new Error('ENOSPC: no space left on device'), {
        code: 'ENOSPC',
    });
    assert.equal(isTransientSystemError(enospc), true);
    assert.equal(isDeterministicInvalidMediaError(enospc), false);

    // readConvertedFile must pick decoded.png over decoded-depth.png (ASCII '-' < '.')
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-dec-pick-'));
    try {
        const inputPath = path.join(dir, 'source.heic');
        await fs.writeFile(inputPath, Buffer.from('src'));
        await fs.writeFile(
            path.join(dir, 'decoded-depth.png'),
            Buffer.from('depth-map'),
        );
        await fs.writeFile(
            path.join(dir, 'decoded.png'),
            Buffer.from('main-image'),
        );

        const picked = await readConvertedFile(dir, inputPath, 'decoded.png');
        assert.equal(picked.toString('utf8'), 'main-image');
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

// =========================================================================
// 6. H-1, H-6, H-7, H-8, H-9, H-10, M-2, M-3, M-6, M-8, L-3
// =========================================================================

test('H-8 & C-1: photoJobProcessor rejects path-traversal payloads and fails closed on unstripped GPS when stripGps=true', async () => {
    await assert.rejects(
        () =>
            processPhotoJob({
                jobType: 'photo-upload',
                folderPath: '../etc',
                baseName: '1',
                sourceKey: 'original_photo/../etc/1.jpg',
                statusKey: 'processing/../etc/1.json',
            }),
        (err) => isPermanentJobError(err),
    );

    await assert.rejects(
        () =>
            processPhotoJob({
                jobType: 'photo-upload',
                folderPath: '2026/trip',
                baseName: '1',
                sourceKey: 'original_video/2026/trip/1.mp4',
                statusKey: 'processing/2026/trip/1.json',
            }),
        (err) => isPermanentJobError(err),
    );

    // Unstripped GPS remaining when stripGps=true triggers fail-closed permanent error & deletes source/original
    const baseJpeg = await sharp({
        create: {
            width: 16,
            height: 16,
            channels: 3,
            background: { r: 1, g: 2, b: 3 },
        },
    })
        .jpeg()
        .toBuffer();
    const xmp = makeJpegSegment(
        0xe1,
        Buffer.concat([
            Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'),
            Buffer.from(
                '<x:xmpmeta><rdf:RDF><rdf:Description exif:GPSLatitude="55,45N"/></rdf:RDF></x:xmpmeta>',
                'utf8',
            ),
        ]),
    );
    const gpsJpeg = Buffer.concat([
        baseJpeg.subarray(0, 2),
        xmp,
        baseJpeg.subarray(2),
    ]);
    const deleted = [];
    await assert.rejects(
        () =>
            processPhotoJob(
                {
                    jobType: 'photo-upload',
                    folderPath: '2026/trip',
                    baseName: '99',
                    sourceKey: 'original_photo/2026/trip/99.jpg',
                    originalKey: 'original_photo/2026/trip/99.jpg',
                    statusKey: 'processing/2026/trip/99.json',
                    stripGps: true,
                },
                {
                    deps: {
                        getObjectBufferFromS3: async () => gpsJpeg,
                        deleteFromS3: async (k) => deleted.push(k),
                        uploadToS3: async () => ({ ETag: '"s"' }),
                        setJobProgress: async () => {},
                    },
                },
            ),
        (err) => isPermanentJobError(err) && /GPS/i.test(err.message),
    );
    assert.ok(deleted.includes('original_photo/2026/trip/99.jpg'));
});

test('H-8 & M-6: videoJobProcessor rejects origExt traversal and uses single-remux s3Copy fast-path when stripping GPS on 1080p H.264/AAC MP4', async () => {
    await assert.rejects(
        () =>
            processVideoJob({
                folderPath: '2026/trip',
                baseName: 'video_1',
                bareName: '1',
                origExt: '/../pwn',
                sourceKey: 'original_video/2026/trip/1.mp4',
                originalVideoKey: 'original_video/2026/trip/1.mp4',
                statusKey: 'processing/2026/trip/video_1.json',
            }),
        (err) => isPermanentJobError(err),
    );

    // Single-remux fast-path: stripVideoOriginalMetadata called with faststart: true,
    // remuxWebVideoRendition NOT called, copyObjectInS3 copies original_video -> video_1080!
    const stripCalls = [];
    const copiedPairs = [];
    let webRemuxCalls = 0;
    const sampleCover = await sharp({
        create: {
            width: 64,
            height: 36,
            channels: 3,
            background: { r: 50, g: 50, b: 50 },
        },
    })
        .webp()
        .toBuffer();

    const res = await processVideoJob(
        {
            folderPath: '2026/trip',
            baseName: 'video_55',
            bareName: '55',
            origExt: '.mp4',
            sourceKey: 'processing/source/2026/trip/video_55.mp4',
            originalVideoKey: 'original_video/2026/trip/55.mp4',
            coverSourceKey: 'processing/cover/2026/trip/video_55.webp',
            statusKey: 'processing/2026/trip/video_55.json',
            stripGps: true,
            cleanupSource: true,
        },
        {
            deps: {
                headObjectMeta: async () => ({
                    exists: true,
                    size: 1024 * 1024,
                    uid: 'uid-55',
                }),
                checkTmpDiskSpace: async () => ({ ok: true }),
                downloadS3ToFile: async (key, dest) => {
                    await fs.writeFile(dest, Buffer.alloc(1024, 1));
                    return { size: 1024, etag: 'e-src' };
                },
                probeAndValidateVideo: async () => ({
                    demuxer: 'mov',
                    containerFamily: 'isobmff',
                    videoCodec: 'h264',
                    audioCodec: 'aac',
                    hasAudio: true,
                    audioChannels: 2,
                    audioSampleRate: 48000,
                    audioBitrate: 128000,
                    pixFmt: 'yuv420p',
                    isHdrOr10Bit: false,
                    profile: 'high',
                    level: 40,
                    sar: '1:1',
                    fps: 30,
                    videoBitrate: 4_000_000,
                    width: 1920,
                    height: 1080,
                    displayWidth: 1920,
                    displayHeight: 1080,
                    rotation: 0,
                    rotationSource: 'none',
                    duration: 10,
                    hasLocationMetadata: true,
                    hasExtraStreams: false,
                    attachedPicCount: 0,
                    nonAvStreamCount: 0,
                }),
                stripVideoOriginalMetadata: async (src, dst, meta, opts) => {
                    stripCalls.push(opts);
                    await fs.writeFile(dst, Buffer.alloc(1024, 2));
                },
                remuxWebVideoRendition: async () => {
                    webRemuxCalls += 1;
                },
                uploadFileToS3Multipart: async () => ({ etag: 'e-orig' }),
                copyObjectInS3: async (src, dst) => {
                    copiedPairs.push({ src, dst });
                    return { etag: 'e-1080', size: 1024, multipart: false };
                },
                getObjectBufferFromS3: async () => sampleCover,
                uploadToS3: async () => ({ ETag: '"e-prev"' }),
                deleteFromS3: async () => {},
                saveDimensions: async () => {},
                syncCardByPath: async () => {},
                enqueueAlbumUploadNotification: async () => {},
                setJobProgress: async () => {},
            },
        },
    );

    assert.ok(res.uploadedKeys.includes('original_video/2026/trip/55.mp4'));
    assert.ok(res.uploadedKeys.includes('video_1080/2026/trip/55.mp4'));
    assert.ok(res.uploadedKeys.includes('preview/2026/trip/video_55.webp'));
    assert.equal(stripCalls.length, 1);
    assert.equal(stripCalls[0].faststart, true);
    assert.equal(webRemuxCalls, 0);
    assert.deepEqual(copiedPairs, [
        {
            src: 'original_video/2026/trip/55.mp4',
            dst: 'video_1080/2026/trip/55.mp4',
        },
    ]);
});

test('H-6: multipartSweeper deletes orphaned assembled source_key on stale completing row and preserves expiring status on cover delete failure', async () => {
    const now = new Date('2026-12-28T12:00:00.000Z');
    const deleted = [];
    const reverted = [];
    const expired = [];

    const query = async (sql, params) => {
        if (sql.includes("SET status = 'expiring'")) {
            return {
                rows: [
                    {
                        id: 'sess-orphan',
                        folder_path: '2026/trip',
                        base_name: 'video_1',
                        gallery_uid: 'uid-orphan',
                        source_key: 'original_video/2026/trip/1.mp4',
                        cover_source_key: null,
                        s3_upload_id: 'up-1',
                        status_key: 'processing/2026/trip/video_1.json',
                        status: 'completing',
                    },
                    {
                        id: 'sess-cover-err',
                        folder_path: '2026/trip',
                        base_name: 'video_2',
                        gallery_uid: 'uid-2',
                        source_key: 'original_video/2026/trip/2.mp4',
                        cover_source_key:
                            'processing/cover/2026/trip/video_2.webp',
                        s3_upload_id: 'up-2',
                        status_key: 'processing/2026/trip/video_2.json',
                        status: 'expiring',
                    },
                ],
            };
        }
        if (sql.includes('FROM public.jobs')) {
            return { rows: [], rowCount: 0 };
        }
        if (sql.includes("SET status = 'expired'")) {
            expired.push(params[0]);
            return { rowCount: 1 };
        }
        if (sql.includes('SET status = $2')) {
            reverted.push({ id: params[0], status: params[1] });
            return { rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
    };

    const res = await sweepExpiredMultipartUploads(now, {
        query,
        abortMultipartUpload: async () => {},
        headObjectMeta: async (key) => {
            if (key === 'original_video/2026/trip/1.mp4') {
                return { exists: true, uid: 'uid-orphan', size: 1000 };
            }
            return { exists: false };
        },
        deleteFromS3: async (key) => {
            if (key === 'processing/cover/2026/trip/video_2.webp') {
                throw new Error('S3 503');
            }
            deleted.push(key);
        },
    });

    assert.equal(res.expired, 1);
    assert.equal(res.failed, 1);
    assert.deepEqual(expired, ['sess-orphan']);
    assert.deepEqual(deleted, ['original_video/2026/trip/1.mp4']);
    // Failed cover delete MUST revert to 'expiring' (NOT 'active'!) so cleanup retries
    assert.deepEqual(reverted, [{ id: 'sess-cover-err', status: 'expiring' }]);
});

test('H-7, H-8, L-3: galleryReorderJobProcessor & gallerySoftDeleteJobProcessor stamp fallback UID on legacy multipart objects, sync partial soft-delete metadata, and reject traversal', async () => {
    // 1. Traversal rejected as permanent error
    await assert.rejects(
        () =>
            processGalleryReorderJob({
                folderPath: '2026/trip',
                jobId: 'job1',
                statusKey: 'processing/reorder/2026/trip/job1.json',
                moves: [
                    {
                        sourceKey: 'preview/2026/other/1.webp',
                        targetKey: 'preview/2026/trip/2.webp',
                        hash: 'abc',
                        size: 10,
                    },
                ],
            }),
        (err) => isPermanentJobError(err),
    );

    // 2. Legacy multipart object (no uid) gets deterministic fallbackUid stamped during copy
    const objects = new Map([
        [
            'original_video/2026/trip/1.mp4',
            {
                etag: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-4',
                size: 1024,
                uid: null,
            },
        ],
    ]);
    const copyCalls = [];
    await processGalleryReorderJob(
        {
            folderPath: '2026/trip',
            jobId: 'legacy-mp-1',
            statusKey: 'processing/reorder/2026/trip/legacy-mp-1.json',
            moves: [
                {
                    sourceKey: 'original_video/2026/trip/1.mp4',
                    targetKey: 'original_video/2026/trip/2.mp4',
                    hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-4',
                    size: 1024,
                    uid: null,
                },
            ],
        },
        {
            deps: {
                headObjectMeta: async (key) => {
                    const obj = objects.get(key);
                    return obj ? { exists: true, ...obj } : { exists: false };
                },
                copyObjectInS3: async (src, dst, opts) => {
                    copyCalls.push({ src, dst, uid: opts.uid });
                    const obj = objects.get(src);
                    const next = {
                        etag: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-4',
                        size: obj.size,
                        uid: opts.uid || obj.uid,
                    };
                    objects.set(dst, next);
                    return { ...next, multipart: true };
                },
                deleteFromS3: async (k) => objects.delete(k),
                uploadToS3: async () => ({ ETag: '"s"' }),
                renameMediaMetadataKeys: async () => {},
                syncCardByPath: async () => {},
                maxAttempts: 1,
                retryDelayMs: 1,
            },
        },
    );
    assert.ok(copyCalls[0].uid && copyCalls[0].uid.startsWith('reorder-'));
    // Cross-restart matchesExistingTarget check with fallbackUid
    assert.equal(
        matchesExistingTarget(
            {
                exists: true,
                etag: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-4',
                size: 1024,
                uid: copyCalls[0].uid,
            },
            {
                expectedHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-4',
                size: 1024,
                uid: null,
                fallbackUid: copyCalls[0].uid,
            },
        ),
        true,
    );

    // 3. gallerySoftDeleteJobProcessor syncs completedMoves when batch fails halfway
    const renamedBatches = [];
    const syncedFolders = [];
    const sdObjects = new Map([
        ['preview/2026/trip/1.webp', { etag: 'e1', size: 10, uid: 'u1' }],
    ]);
    await assert.rejects(
        () =>
            processGallerySoftDeleteJob(
                {
                    action: 'delete',
                    folderPath: '2026/trip',
                    moves: [
                        {
                            sourceKey: 'preview/2026/trip/1.webp',
                            targetKey:
                                'preview/2026/trip/delete_1__deleteCreated_20261228.webp',
                            hash: 'e1',
                            size: 10,
                            uid: 'u1',
                        },
                        {
                            sourceKey: 'preview/2026/trip/2.webp',
                            targetKey:
                                'preview/2026/trip/delete_2__deleteCreated_20261228.webp',
                            hash: 'e2',
                            size: 10,
                            uid: 'u2',
                        },
                    ],
                },
                {
                    deps: {
                        headObjectMeta: async (key) => {
                            const obj = sdObjects.get(key);
                            return obj
                                ? { exists: true, ...obj }
                                : { exists: false };
                        },
                        copyObjectInS3: async (src, dst) => {
                            const obj = sdObjects.get(src);
                            sdObjects.set(dst, { ...obj });
                            return { ...obj, multipart: false };
                        },
                        deleteFromS3: async (k) => sdObjects.delete(k),
                        renameMediaMetadataKeys: async (moves) =>
                            renamedBatches.push(moves),
                        syncCardByPath: async (f) => syncedFolders.push(f),
                    },
                },
            ),
        /Source object is missing/,
    );
    assert.equal(renamedBatches.length, 1);
    assert.equal(renamedBatches[0].length, 1);
    assert.deepEqual(syncedFolders, ['2026/trip']);
});

test('H-9: mediaDimensions saveDimensions replaces stale metadata on etag change and renameMediaMetadataKeys deletes only vacated/replaced keys while preserving unreplaced targets on retry', async () => {
    const sqls = [];
    await saveDimensions(
        'etag-new',
        400,
        300,
        {
            previewKey: 'preview/2026/trip/1.webp',
            folderPath: '2026/trip',
            cameraModel: 'Canon',
        },
        {
            ensureTable: async () => {},
            query: async (sql) => {
                sqls.push(sql.replace(/\s+/g, ' ').trim());
                return { rows: [] };
            },
        },
    );
    assert.match(sqls[1], /IS DISTINCT FROM EXCLUDED\.etag/);

    // 1. Retry/absent source without any move targeting 2.webp from an existing source row
    // MUST NOT delete an existing row already sitting at 2.webp (prevents soft-delete/reorder retry wipeout)
    const absentSourceSqls = [];
    const absentCount = await renameMediaMetadataKeys(
        [
            {
                sourceKey: 'preview/2026/trip/1.webp',
                targetKey: 'preview/2026/trip/2.webp',
            },
        ],
        {
            ensureTable: async () => {},
            client: {
                query: async (sql, params) => {
                    absentSourceSqls.push({
                        sql: sql.replace(/\s+/g, ' ').trim(),
                        params,
                    });
                    return { rows: [] };
                },
            },
        },
    );
    assert.equal(absentCount, 0);
    assert.equal(absentSourceSqls.length, 1);
    assert.match(absentSourceSqls[0].sql, /^SELECT /);

    // 2. When 2.webp HAS a row and moves to 3.webp (while legacy 1.webp moves onto 2.webp),
    // 2.webp IS vacated and deleted so legacy 1.webp never inherits 2.webp's old metadata.
    const vacatedSqls = [];
    const vacatedCount = await renameMediaMetadataKeys(
        [
            {
                sourceKey: 'preview/2026/trip/1.webp',
                targetKey: 'preview/2026/trip/2.webp',
            },
            {
                sourceKey: 'preview/2026/trip/2.webp',
                targetKey: 'preview/2026/trip/3.webp',
            },
        ],
        {
            ensureTable: async () => {},
            client: {
                query: async (sql, params) => {
                    const clean = sql.replace(/\s+/g, ' ').trim();
                    vacatedSqls.push({ sql: clean, params });
                    if (clean.startsWith('SELECT ')) {
                        return {
                            rows: [
                                {
                                    preview_key: 'preview/2026/trip/2.webp',
                                    folder_path: '2026/trip',
                                    etag: 'e2',
                                    duration_sec: null,
                                    taken_at: null,
                                    camera_model: 'Canon',
                                    file_size: 100,
                                    content_hash: null,
                                    created_at: '2026-06-01T00:00:00.000Z',
                                    uploader_user_id: null,
                                    latitude: null,
                                    longitude: null,
                                    views_count: 0,
                                    caption: null,
                                    caption_updated_by: null,
                                },
                            ],
                        };
                    }
                    return { rows: [] };
                },
            },
        },
    );
    assert.equal(vacatedCount, 1);
    assert.match(vacatedSqls[1].sql, /DELETE FROM public\.media_metadata/);
    assert.ok(vacatedSqls[1].params[0].includes('preview/2026/trip/2.webp'));
    assert.ok(vacatedSqls[1].params[0].includes('preview/2026/trip/3.webp'));
});

test('M-2 & M-3: reconcile rethrows AbortError in decode catch & sanitizes status errors; pushBatchWorker aborts AbortSignal on stop', async () => {
    // 1. galleryReconcileJobProcessor rethrows AbortError from decodeSourceImage
    const ac = new AbortController();
    await assert.rejects(
        () =>
            processGalleryReconcileJob(
                {
                    folderPath: '2026/trip',
                    statusKey:
                        'processing/reconcile/2026/trip/r-dec-abort.json',
                },
                {
                    signal: ac.signal,
                    deps: {
                        listAllObjects: async (prefix) =>
                            prefix === 'original_photo/2026/trip/'
                                ? [{ Key: 'original_photo/2026/trip/1.jpg' }]
                                : [],
                        getObjectBufferFromS3: async () => Buffer.from('img'),
                        decodeSourceImage: async () => {
                            ac.abort();
                            const err = new Error('aborted');
                            err.name = 'AbortError';
                            throw err;
                        },
                        uploadToS3: async () => ({ ETag: '"s"' }),
                    },
                },
            ),
        (err) => err?.name === 'AbortError',
    );

    // 2. pushBatchWorker passes AbortSignal and aborts it on stop
    let receivedSignal = null;
    const stopPush = startPushBatchWorker({
        intervalMs: 10,
        flushReadyPushBatches: async ({ signal } = {}) => {
            receivedSignal = signal;
            await new Promise((resolve) => {
                if (signal?.aborted) {
                    resolve();
                    return;
                }
                signal?.addEventListener('abort', () => resolve(), {
                    once: true,
                });
            });
            return { batches: 0 };
        },
    });

    await new Promise((r) => setTimeout(r, 30));
    assert.ok(receivedSignal instanceof AbortSignal);
    assert.equal(receivedSignal.aborted, false);
    await stopPush();
    assert.equal(receivedSignal.aborted, true);
});

test('H-8, H-10, M-8: worker handleDroppedJob restricts photo sourceKey to processing/source/ + syncs card, and executeClaimedJob retries ackJob with lock_token', async () => {
    const deleted = [];
    const synced = [];
    await handleDroppedJob(
        {
            folderPath: '2026/trip',
            baseName: '10',
            sourceKey: 'original_photo/2026/other/victim.jpg',
            originalKey: 'original_photo/2026/trip/10.jpg',
            cleanupSource: true,
        },
        'photo-upload',
        {
            deleteFromS3: async (k) => deleted.push(k),
            uploadToS3: async () => {},
            setJobProgress: async () => {},
            syncCardByPath: async (f) => synced.push(f),
            warn: () => {},
            error: () => {},
        },
    );
    assert.equal(
        deleted.includes('original_photo/2026/other/victim.jpg'),
        false,
        'handleDroppedJob MUST NOT delete photo sourceKey outside processing/source/',
    );
    assert.deepEqual(synced, ['2026/trip']);

    // executeClaimedJob retries transient completeJob error and passes lock_token
    let ackCalls = 0;
    let seenToken = null;
    const res = await executeClaimedJob(
        {
            id: '500',
            attempts: 1,
            lock_token: 'tok-500',
            payload: { jobType: 'photo-upload', folderPath: '2026/trip' },
        },
        {
            dbAckMaxAttempts: 3,
            dbAckBaseDelayMs: 1,
            processPhotoJob: async (payload, ctx) => {
                assert.equal(ctx.lockToken, 'tok-500');
                return { ok: true };
            },
            completeJob: async (id, tok) => {
                ackCalls += 1;
                seenToken = tok;
                if (ackCalls < 2) {
                    throw new Error('PG transient hiccup');
                }
            },
            isShuttingDown: () => false,
        },
    );
    assert.equal(res.action, 'completed');
    assert.equal(ackCalls, 2);
    assert.equal(seenToken, 'tok-500');
});

// =========================================================================
// 7. Peer-Review Regressions (#53 / #54 Items 1–8)
// =========================================================================

test('Review #53 Item 1 & 7: H.264 MP4 with ONLY SEI GPS (clean container/no location tag) still remuxes + sets DERIVED_CACHE_CONTROL on S3 copy', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-sei-only-'));
    try {
        const rawH264 = path.join(dir, 'raw.h264');
        const injectedH264 = path.join(dir, 'injected.h264');
        const seiOnlyMp4 = path.join(dir, 'sei-only.mp4');

        await runFfmpegProcess([
            '-nostdin',
            '-hide_banner',
            '-y',
            '-f',
            'lavfi',
            '-i',
            'color=c=green:s=320x240:d=1:r=15',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-profile:v',
            'main',
            '-f',
            'h264',
            rawH264,
        ]);

        const h264Bytes = await fs.readFile(rawH264);
        const secretMarker = 'SEI_ONLY_GPS_51.5074N_0.1278W';
        const uuid16 = Buffer.from('fedcba9876543210fedcba9876543210', 'hex');
        const seiPayload = Buffer.concat([
            uuid16,
            Buffer.from(secretMarker, 'ascii'),
        ]);
        const seiNal = Buffer.concat([
            Buffer.from([
                0x00,
                0x00,
                0x00,
                0x01,
                0x06,
                0x05,
                seiPayload.length,
            ]),
            seiPayload,
            Buffer.from([0x80]),
        ]);
        await fs.writeFile(injectedH264, Buffer.concat([seiNal, h264Bytes]));

        // NO container location metadata at all — clean MP4 boxes, ONLY SEI GPS inside mdat!
        await runFfmpegProcess([
            '-nostdin',
            '-hide_banner',
            '-y',
            '-r',
            '15',
            '-i',
            injectedH264,
            '-c:v',
            'copy',
            '-map_metadata',
            '-1',
            '-fflags',
            '+bitexact',
            seiOnlyMp4,
        ]);

        const probedClean = await probeAndValidateVideo(seiOnlyMp4);
        assert.equal(probedClean.hasLocationMetadata, false);
        const boxCheck = await inspectMp4LocationBoxes(seiOnlyMp4);
        assert.equal(boxCheck.safeToSkipRemux, true);

        const copyOptsSeen = [];
        let uploadedCleanOrigBytes = null;
        let inspectCalls = 0;
        const sampleCover = await sharp({
            create: {
                width: 64,
                height: 36,
                channels: 3,
                background: { r: 20, g: 20, b: 20 },
            },
        })
            .webp()
            .toBuffer();

        await processVideoJob(
            {
                folderPath: '2026/trip',
                baseName: 'video_88',
                bareName: '88',
                origExt: '.mp4',
                sourceKey: 'processing/source/2026/trip/video_88.mp4',
                originalVideoKey: 'original_video/2026/trip/88.mp4',
                coverSourceKey: 'processing/cover/2026/trip/video_88.webp',
                statusKey: 'processing/2026/trip/video_88.json',
                stripGps: true,
                cleanupSource: true,
            },
            {
                deps: {
                    headObjectMeta: async () => ({
                        exists: true,
                        size: (await fs.stat(seiOnlyMp4)).size,
                        uid: 'uid-88',
                    }),
                    checkTmpDiskSpace: async () => ({ ok: true }),
                    downloadS3ToFile: async (key, dest) => {
                        await fs.copyFile(seiOnlyMp4, dest);
                        const st = await fs.stat(dest);
                        return { size: st.size, etag: 'e-sei' };
                    },
                    inspectMp4LocationBoxes: async (p) => {
                        inspectCalls += 1;
                        return inspectMp4LocationBoxes(p);
                    },
                    uploadFileToS3Multipart: async (localPath, key) => {
                        if (key === 'original_video/2026/trip/88.mp4') {
                            uploadedCleanOrigBytes =
                                await fs.readFile(localPath);
                        }
                        return { etag: 'e-clean-88' };
                    },
                    copyObjectInS3: async (src, dst, opts) => {
                        copyOptsSeen.push({ src, dst, opts });
                        return {
                            etag: 'e-1080-88',
                            size: 1024,
                            multipart: false,
                        };
                    },
                    getObjectBufferFromS3: async () => sampleCover,
                    uploadToS3: async () => ({ ETag: '"e-prev-88"' }),
                    deleteFromS3: async () => {},
                    saveDimensions: async () => {},
                    syncCardByPath: async () => {},
                    enqueueAlbumUploadNotification: async () => {},
                    setJobProgress: async () => {},
                },
            },
        );

        assert.equal(
            inspectCalls,
            0,
            'H.264/HEVC stripGps must not take canSkipGpsRemux shortcut',
        );
        assert.ok(uploadedCleanOrigBytes, 'Must upload remuxed clean original');
        assert.equal(
            uploadedCleanOrigBytes.includes(Buffer.from(secretMarker, 'ascii')),
            false,
            'SEI-only GPS payload MUST be stripped from original_video/',
        );
        assert.equal(copyOptsSeen.length, 1);
        assert.equal(copyOptsSeen[0].opts.cacheControl, DERIVED_CACHE_CONTROL);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('Review #53 Item 2: PNG eXIf with Exif\\0\\0 prefix preserves valid CRC, and unknown compression / malformed raw profile fails closed', async () => {
    const basePng = await sharp({
        create: {
            width: 12,
            height: 12,
            channels: 3,
            background: { r: 90, g: 40, b: 180 },
        },
    })
        .png()
        .toBuffer();

    // 1. PNG eXIf chunk with legacy 6-byte "Exif\0\0" prefix before TIFF GPS
    const prefixedExif = Buffer.concat([
        Buffer.from('Exif\0\0', 'latin1'),
        makeTiffWithGpsAndPadding(),
    ]);
    const pngWithPrefixedExif = injectPngChunkBeforeIend(
        basePng,
        'eXIf',
        prefixedExif,
    );
    assert.equal(hasLocation(pngWithPrefixedExif), true);
    const stripped = stripLocation(pngWithPrefixedExif);
    assert.equal(stripped.changed, true);
    assert.equal(hasLocation(stripped.buffer), false);
    verifyPngCrcs(stripped.buffer);
    const meta = await sharp(stripped.buffer).metadata();
    assert.equal(meta.width, 12);
    assert.equal(meta.height, 12);

    // 2. PNG zTXt with unknown compression method (method = 9) -> fail-closed unstrippedWarning
    const unknownCompZtxt = injectPngChunkBeforeIend(
        basePng,
        'zTXt',
        Buffer.concat([
            Buffer.from('XML:com.adobe.xmp\0', 'latin1'),
            Buffer.from([9, 0x78, 0x9c]),
        ]),
    );
    const unknownRes = stripLocation(unknownCompZtxt);
    assert.equal(unknownRes.unstrippedWarning, true);
    assert.equal(hasLocation(unknownCompZtxt), true);

    // 3. PNG tEXt with malformed ImageMagick raw exif profile -> fail-closed unstrippedWarning
    const badRawProfile = injectPngChunkBeforeIend(
        basePng,
        'tEXt',
        Buffer.from('Raw profile type exif\0\nexif\n   4\nZZZZ\n', 'latin1'),
    );
    const badProfileRes = stripLocation(badRawProfile);
    assert.equal(badProfileRes.unstrippedWarning, true);
    assert.equal(hasLocation(badRawProfile), true);
});

test('Review #53 Item 3: releaseFolderSweepLock retries transient errors & publishFolderMutationJobSingleFlight reaps stale sweep locks case-insensitively', async () => {
    let releaseCalls = 0;
    const ok = await releaseFolderSweepLock('9001', 'tok-1', {
        retryDelayMs: 1,
        query: async () => {
            releaseCalls += 1;
            if (releaseCalls < 2) {
                throw new Error('PG transient reset');
            }
            return { rowCount: 1 };
        },
    });
    assert.equal(ok, true);
    assert.equal(releaseCalls, 2);

    const calls = [];
    const res = await publishFolderMutationJobSingleFlight(
        { jobType: 'gallery-reorder', folderPath: '2026/Trip' },
        {
            ensureJobsTable: async () => {},
            client: {
                query: async (sql, params = []) => {
                    calls.push({
                        sql: sql.replace(/\s+/g, ' ').trim(),
                        params,
                    });
                    return { rows: [], rowCount: 0 };
                },
            },
        },
    );
    assert.equal(res.enqueued, true);
    assert.match(calls[1].sql, /DELETE FROM public\.jobs/);
    assert.match(calls[1].sql, /internalSweep/);
    assert.match(
        calls[2].sql,
        /LOWER\(COALESCE\(payload->>'folderPath', ''\)\) = LOWER\(\$2\)/,
    );

    const activeQueries = [];
    const activeSet = await getFoldersWithActiveJobs(undefined, {
        ensureJobsTable: async () => {},
        query: async (sql, params = []) => {
            activeQueries.push({
                sql: sql.replace(/\s+/g, ' ').trim(),
                params,
            });
            return { rows: [{ folder_path: '2026/Active' }] };
        },
    });
    assert.deepEqual([...activeSet], ['2026/active']);
    assert.match(
        activeQueries[0].sql,
        /AND NOT \( COALESCE\(payload->>'internalSweep', 'false'\) = 'true' AND locked_at < CURRENT_TIMESTAMP - make_interval\(secs => \$2\) \)/,
    );
    assert.equal(activeQueries[0].params[1], 600);
});

test('Review #53 Item 4: galleryCacheRefresher passes expectedGeneration CAS and skips clearMediaIndex on CAS mismatch', async () => {
    const setCalls = [];
    const cleared = [];
    const stop = startGalleryCacheRefresher({
        intervalMs: 60_000,
        getFoldersWithActiveJobs: async () => new Set(),
        deps: {
            listPrefixes: async (prefix) => {
                if (prefix === 'preview/') {
                    return ['preview/2026/'];
                }
                if (prefix === 'preview/2026/') {
                    return ['preview/2026/race/'];
                }
                return [];
            },
            getPreviewCacheGeneration: async () => 7,
            getPreviewCache: async () => [],
            listFolderPreviewsFromS3: async () => [
                { key: 'preview/2026/race/1.webp', etag: 'e1' },
            ],
            setPreviewCache: async (rel, items, opts) => {
                setCalls.push({ rel, opts });
                return false; // Simulate concurrent card delete bumping generation!
            },
            clearMediaIndex: async (rel) => cleared.push(rel),
            getDimensionsByEtags: async () => new Map(),
        },
    });

    await new Promise((r) => setTimeout(r, 30));
    await stop();

    assert.deepEqual(setCalls, [
        { rel: '2026/race', opts: { expectedGeneration: 7 } },
    ]);
    assert.deepEqual(
        cleared,
        [],
        'clearMediaIndex must not fire when CAS write rejected',
    );
});

test('Review #53 Item 5: galleryReorderJobProcessor writes sanitized terminal error status on permanent error without leaking raw details', async () => {
    const statuses = [];
    await assert.rejects(
        () =>
            processGalleryReorderJob(
                {
                    folderPath: '2026/trip',
                    jobId: 're-perm-1',
                    statusKey: 'processing/reorder/2026/trip/re-perm-1.json',
                    moves: [
                        {
                            sourceKey: 'preview/2026/trip/1.webp',
                            targetKey: 'preview/2026/trip/2.webp',
                            hash: 'e1',
                            size: 10,
                        },
                    ],
                },
                {
                    deps: {
                        headObjectMeta: async () => {
                            const err = markPermanentJobError(
                                new Error(
                                    'AccessDenied on s3://secret-bucket/internal/path',
                                ),
                            );
                            err.Code = 'AccessDenied';
                            throw err;
                        },
                        uploadToS3: async (buf, key) => {
                            if (key.endsWith('.json')) {
                                statuses.push(JSON.parse(buf.toString('utf8')));
                            }
                            return { ETag: '"s"' };
                        },
                        maxAttempts: 3,
                        retryDelayMs: 1,
                    },
                },
            ),
        (err) => isPermanentJobError(err),
    );

    const last = statuses.at(-1);
    assert.equal(last.status, 'error');
    assert.equal(last.stage, 'failed');
    assert.equal(last.error.includes('secret-bucket'), false);
    assert.match(last.error, /AccessDenied/);
});

test('Review #53 Item 6 & 7 & 8: photoJobProcessor stripGps env default, multipartSweeper fail-closed uid check, ffprobeJson SIGKILL escalation, and mediaDimensions created_at refresh', async () => {
    // 1. Item 6: photoJobProcessor defaults stripGps from STRIP_GPS_ON_UPLOAD when omitted
    const prevEnv = process.env.STRIP_GPS_ON_UPLOAD;
    process.env.STRIP_GPS_ON_UPLOAD = 'true';
    try {
        const baseJpeg = await sharp({
            create: {
                width: 12,
                height: 12,
                channels: 3,
                background: { r: 10, g: 20, b: 30 },
            },
        })
            .jpeg()
            .toBuffer();
        const xmp = makeJpegSegment(
            0xe1,
            Buffer.concat([
                Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'),
                Buffer.from(
                    '<x:xmpmeta><rdf:RDF><rdf:Description exif:GPSLatitude="55,45N"/></rdf:RDF></x:xmpmeta>',
                    'utf8',
                ),
            ]),
        );
        const gpsJpeg = Buffer.concat([
            baseJpeg.subarray(0, 2),
            xmp,
            baseJpeg.subarray(2),
        ]);
        await assert.rejects(
            () =>
                processPhotoJob(
                    {
                        jobType: 'photo-upload',
                        folderPath: '2026/trip',
                        baseName: '100',
                        sourceKey: 'original_photo/2026/trip/100.jpg',
                        originalKey: 'original_photo/2026/trip/100.jpg',
                        statusKey: 'processing/2026/trip/100.json',
                        // stripGps intentionally omitted!
                    },
                    {
                        deps: {
                            getObjectBufferFromS3: async () => gpsJpeg,
                            deleteFromS3: async () => {},
                            uploadToS3: async () => ({ ETag: '"s"' }),
                            setJobProgress: async () => {},
                        },
                    },
                ),
            (err) => isPermanentJobError(err) && /GPS/i.test(err.message),
        );
    } finally {
        if (prevEnv === undefined) {
            delete process.env.STRIP_GPS_ON_UPLOAD;
        } else {
            process.env.STRIP_GPS_ON_UPLOAD = prevEnv;
        }
    }

    // 2. Item 7: multipartSweeper does NOT delete original_video/ when S3 gallery-uid is missing
    const deletedKeys = [];
    await sweepExpiredMultipartUploads(new Date('2026-12-28T12:00:00.000Z'), {
        query: async (sql) => {
            if (sql.includes("SET status = 'expiring'")) {
                return {
                    rows: [
                        {
                            id: 'sess-no-uid',
                            folder_path: '2026/trip',
                            base_name: 'video_7',
                            gallery_uid: 'uid-7',
                            source_key: 'original_video/2026/trip/7.mp4',
                            cover_source_key: null,
                            s3_upload_id: 'up-7',
                            status_key: 'processing/2026/trip/video_7.json',
                            status: 'completing',
                        },
                    ],
                };
            }
            return { rows: [], rowCount: 1 };
        },
        abortMultipartUpload: async () => {},
        headObjectMeta: async (key) => {
            if (key === 'original_video/2026/trip/7.mp4') {
                return { exists: true, uid: null, size: 500 }; // missing uid!
            }
            return { exists: false };
        },
        deleteFromS3: async (k) => deletedKeys.push(k),
    });
    assert.equal(
        deletedKeys.includes('original_video/2026/trip/7.mp4'),
        false,
        'multipartSweeper must not delete original_video/ when S3 uid is missing',
    );

    // 3. Item 8a: ffprobeJson escalates SIGTERM -> SIGKILL on abort
    const probeSignals = [];
    const ac = new AbortController();
    const probePromise = ffprobeJson('/fake.mp4', {
        signal: ac.signal,
        timeoutMs: 5000,
        killGraceMs: 30,
        spawnFn: () => {
            const child = new EventEmitter();
            child.pid = 999998;
            child.exitCode = null;
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = (sig) => {
                probeSignals.push(sig);
                if (sig === 'SIGKILL') {
                    child.exitCode = 137;
                    setImmediate(() => child.emit('close', null, 'SIGKILL'));
                }
            };
            return child;
        },
    });
    setTimeout(() => ac.abort(), 10);
    await assert.rejects(probePromise, (err) => err?.name === 'AbortError');
    assert.deepEqual(probeSignals, ['SIGTERM', 'SIGKILL']);

    // 4. Item 8b: saveDimensions refreshes created_at to CURRENT_TIMESTAMP on etag change
    const dimSqls = [];
    await saveDimensions(
        'etag-v2',
        400,
        300,
        {
            previewKey: 'preview/2026/trip/9.webp',
            folderPath: '2026/trip',
        },
        {
            ensureTable: async () => {},
            query: async (sql) => {
                dimSqls.push(sql.replace(/\s+/g, ' ').trim());
                return { rows: [] };
            },
        },
    );
    assert.match(
        dimSqls[1],
        /created_at = CASE WHEN public\.media_metadata\.etag IS NOT NULL AND public\.media_metadata\.etag IS DISTINCT FROM EXCLUDED\.etag THEN CURRENT_TIMESTAMP/,
    );
});

// =========================================================================
// 8. Media/Privacy Audit Regressions (#212 / #215)
// =========================================================================

test('Audit #212/#215: Canon CR3 with empty CMT4 (ifd0Offset === 0) has zero false-positive unstrippedWarning; BigTIFF CMT4 and corrupt CMT4 handled properly', () => {
    const ftyp = makeIsoBox(
        'ftyp',
        Buffer.from('crx \0\0\0\x01crx isom', 'latin1'),
    );

    // 1. Standard Canon CR3 with empty CMT4 (II*\0 + ifd0Offset=0) -> clean, NO unstrippedWarning!
    const emptyTiffHeader = Buffer.from('II*\0\0\0\0\0', 'latin1');
    const cr3Empty = Buffer.concat([ftyp, makeIsoBox('CMT4', emptyTiffHeader)]);
    const emptyRes = stripLocation(cr3Empty);
    assert.equal(emptyRes.changed, false);
    assert.equal(emptyRes.unstrippedWarning, false);
    assert.equal(hasLocation(cr3Empty), false);

    // 2. BigTIFF empty CMT4 (ifd0Offset = 0n) -> clean, NO unstrippedWarning!
    const emptyBigTiff = Buffer.alloc(16, 0);
    emptyBigTiff.write('II', 0, 'latin1');
    emptyBigTiff.writeUInt16LE(43, 2);
    emptyBigTiff.writeUInt16LE(8, 4);
    const cr3EmptyBig = Buffer.concat([ftyp, makeIsoBox('CMT4', emptyBigTiff)]);
    const emptyBigRes = stripLocation(cr3EmptyBig);
    assert.equal(emptyBigRes.changed, false);
    assert.equal(emptyBigRes.unstrippedWarning, false);
    assert.equal(hasLocation(cr3EmptyBig), false);

    // 3. BigTIFF CMT4 with actual GPS IFD at offset 16 -> wiped cleanly!
    const gpsBigTiff = Buffer.alloc(16 + 8 + 20 + 8, 0);
    gpsBigTiff.write('II', 0, 'latin1');
    gpsBigTiff.writeUInt16LE(43, 2);
    gpsBigTiff.writeUInt16LE(8, 4);
    gpsBigTiff.writeBigUInt64LE(16n, 8);
    gpsBigTiff.writeBigUInt64LE(1n, 16); // 1 GPS entry
    gpsBigTiff.writeUInt16LE(0x0001, 24);
    gpsBigTiff.writeUInt16LE(2, 26);
    gpsBigTiff.writeBigUInt64LE(2n, 28);
    gpsBigTiff.write('N\0', 36, 'latin1');
    const cr3BigGps = Buffer.concat([ftyp, makeIsoBox('CMT4', gpsBigTiff)]);
    assert.equal(hasLocation(cr3BigGps), true);
    const bigGpsRes = stripLocation(cr3BigGps);
    assert.equal(bigGpsRes.changed, true);
    assert.equal(bigGpsRes.unstrippedWarning, false);
    assert.equal(hasLocation(bigGpsRes.buffer), false);

    // 4. Corrupt non-empty CMT4 (ifd0Offset = 8, entry count = 999 > box size) -> STILL fail-closed!
    const corruptCmt4Tiff = Buffer.alloc(16, 0);
    corruptCmt4Tiff.write('II', 0, 'latin1');
    corruptCmt4Tiff.writeUInt16LE(42, 2);
    corruptCmt4Tiff.writeUInt32LE(8, 4);
    corruptCmt4Tiff.writeUInt16LE(999, 8);
    const cr3Corrupt = Buffer.concat([
        ftyp,
        makeIsoBox('CMT4', corruptCmt4Tiff),
    ]);
    const corruptRes = stripLocation(cr3Corrupt);
    assert.equal(corruptRes.unstrippedWarning, true);
    assert.equal(hasLocation(cr3Corrupt), true);
});

test('Audit #212/#215: JPEG APP1 XMP strips GPS/location in-place preserving exact byte length & trailing APP2 MPF/Gainmap offsets', async () => {
    const baseJpeg = await sharp({
        create: {
            width: 16,
            height: 16,
            channels: 3,
            background: { r: 40, g: 100, b: 200 },
        },
    })
        .jpeg()
        .toBuffer();

    const xmpXml =
        '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
        '<rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/" ' +
        'exif:GPSLatitude="55,45.12N" photoshop:City="Москва" xmp:CreatorTool="Pixel 9 Pro">' +
        '<exif:GPSLongitude>37,37.04E</exif:GPSLongitude>' +
        '</rdf:Description></rdf:RDF></x:xmpmeta>';
    const app1Xmp = makeJpegSegment(
        0xe1,
        Buffer.concat([
            Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'),
            Buffer.from(xmpXml, 'utf8'),
        ]),
    );
    // Simulate trailing APP2 MPF marker & secondary gainmap JPEG whose offsets MUST NOT shift
    const app2Mpf = makeJpegSegment(
        0xe2,
        Buffer.from('MPF\0II*\0\x08\0\0\0GAINMAP_OFFSET_ANCHOR', 'latin1'),
    );
    const gainmapTrailer = Buffer.from('ULTRA_HDR_GAINMAP_PAYLOAD', 'latin1');

    const jpegWithMpf = Buffer.concat([
        baseJpeg.subarray(0, 2),
        app1Xmp,
        app2Mpf,
        baseJpeg.subarray(2),
        gainmapTrailer,
    ]);
    const mpfOffsetBefore = jpegWithMpf.indexOf(
        Buffer.from('GAINMAP_OFFSET_ANCHOR', 'latin1'),
    );
    const gainmapOffsetBefore = jpegWithMpf.indexOf(gainmapTrailer);
    assert.ok(mpfOffsetBefore > 0 && gainmapOffsetBefore > mpfOffsetBefore);

    assert.equal(hasLocation(jpegWithMpf), true);
    const res = stripLocation(jpegWithMpf);
    assert.equal(res.changed, true);
    assert.equal(res.xmpRewritten, false);
    assert.equal(res.unstrippedWarning, false);
    assert.equal(
        res.buffer.length,
        jpegWithMpf.length,
        'JPEG APP1 XMP in-place wipe MUST preserve exact file byte length',
    );
    assert.equal(
        res.buffer.indexOf(Buffer.from('GAINMAP_OFFSET_ANCHOR', 'latin1')),
        mpfOffsetBefore,
        'APP2 MPF byte offset MUST remain unchanged',
    );
    assert.equal(
        res.buffer.indexOf(gainmapTrailer),
        gainmapOffsetBefore,
        'Trailing Ultra HDR Gainmap / Motion Photo byte offset MUST remain unchanged',
    );
    assert.equal(hasLocation(res.buffer), false);

    // Every single modified byte must lie strictly inside res.wipedRanges
    for (let i = 0; i < jpegWithMpf.length; i += 1) {
        if (jpegWithMpf[i] !== res.buffer[i]) {
            const inside = res.wipedRanges.some(([s, e]) => i >= s && i < e);
            assert.equal(
                inside,
                true,
                `Modified byte ${i} outside wipedRanges`,
            );
        }
    }

    const outStr = res.buffer.toString('utf8');
    assert.ok(outStr.includes('Pixel 9 Pro'));
    assert.equal(outStr.includes('55,45.12N'), false);
    assert.equal(outStr.includes('37,37.04E'), false);
    assert.equal(outStr.includes('Москва'), false);
    const meta = await sharp(res.buffer).metadata();
    assert.equal(meta.width, 16);
    assert.equal(meta.height, 16);
});

test('Audit #212/#215: stripLocation handles CRLF in ImageMagick Raw profile and truncated iloc v2 without throwing', async () => {
    // 1. PNG tEXt ImageMagick Raw profile with \r\n line endings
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
    const tiffHex = makeTiffWithGpsAndPadding().toString('hex');
    const crlfProfile = `\r\nexif\r\n${String(tiffHex.length / 2).padStart(8, ' ')}\r\n${tiffHex}\r\n`;
    const pngCrlf = injectPngChunkBeforeIend(
        basePng,
        'tEXt',
        Buffer.from(`Raw profile type exif\0${crlfProfile}`, 'latin1'),
    );
    assert.equal(hasLocation(pngCrlf), true);
    const crlfRes = stripLocation(pngCrlf);
    assert.equal(crlfRes.changed, true);
    assert.equal(crlfRes.unstrippedWarning, false);
    assert.equal(hasLocation(crlfRes.buffer), false);
    verifyPngCrcs(crlfRes.buffer);

    // 2. Truncated ISO BMFF iloc v2 box (only 8 bytes payload instead of 10) must NOT throw RangeError
    const ftyp = makeIsoBox(
        'ftyp',
        Buffer.from('heic\0\0\0\0heicmif1', 'latin1'),
    );
    const truncIlocV2 = makeIsoBox(
        'iloc',
        Buffer.from([0x02, 0x00, 0x00, 0x00, 0x44, 0x00, 0x00, 0x01]),
    );
    const metaBox = makeFullBox('meta', 0, 0, truncIlocV2);
    const heicTrunc = Buffer.concat([ftyp, metaBox]);
    const ilocRes = stripLocation(heicTrunc);
    assert.equal(ilocRes.changed, false);
});

// =========================================================================
// 9. Review #19 & #20 Regressions (Lock-Loss Fencing & Worker Log Privacy)
// =========================================================================

test('Review #19: dynamic heartbeat scaling (3x margin), all 5 processors abort on touchJobLock() === false, and worker returns lock_lost on completeJob() === false', async () => {
    // 1. Dynamic heartbeat interval guarantees >=3x safety margin across lock timeouts
    assert.equal(computeJobHeartbeatIntervalMs(1_800_000), 60_000);
    assert.equal(computeJobHeartbeatIntervalMs(180_000), 60_000);
    assert.equal(computeJobHeartbeatIntervalMs(90_000), 30_000);
    assert.equal(computeJobHeartbeatIntervalMs(60_000), 20_000);
    assert.equal(computeJobHeartbeatIntervalMs(30_000), 15_000);

    const waitForSignalAbort = (signal) =>
        new Promise((resolve, reject) => {
            if (signal?.aborted) {
                const err = new Error('aborted');
                err.name = 'AbortError';
                reject(err);
                return;
            }
            const timer = setTimeout(() => {
                reject(new Error('Expected signal to abort on lock loss'));
            }, 1500);
            signal?.addEventListener(
                'abort',
                () => {
                    clearTimeout(timer);
                    const err = new Error('aborted');
                    err.name = 'AbortError';
                    reject(err);
                },
                { once: true },
            );
        });

    // 2a. videoJobProcessor aborts immediately on touchJobLock() === false and writes NO error status / deletes NO S3 keys
    {
        const s3Deletes = [];
        const statusUploads = [];
        await assert.rejects(
            () =>
                processVideoJob(
                    {
                        folderPath: '2026/trip',
                        baseName: 'video_19',
                        bareName: '19',
                        origExt: '.mp4',
                        sourceKey: 'processing/source/2026/trip/video_19.mp4',
                        originalVideoKey: 'original_video/2026/trip/19.mp4',
                        statusKey: 'processing/2026/trip/video_19.json',
                        cleanupSource: true,
                    },
                    {
                        jobId: 'job-v19',
                        lockToken: 'tok-v19',
                        deps: {
                            heartbeatIntervalMs: 15,
                            touchJobLock: async () => false,
                            headObjectMeta: async (_key, { signal } = {}) =>
                                waitForSignalAbort(signal),
                            setJobProgress: async () => {},
                            uploadToS3: async (buf) => {
                                statusUploads.push(
                                    JSON.parse(buf.toString('utf8')),
                                );
                                return { ETag: '"s"' };
                            },
                            deleteFromS3: async (k) => s3Deletes.push(k),
                        },
                    },
                ),
            (err) =>
                err?.code === 'JOB_LOCK_LOST' && err?.name === 'AbortError',
        );
        assert.deepEqual(s3Deletes, []);
        assert.equal(
            statusUploads.some((s) => s.status === 'error'),
            false,
        );
    }

    // 2b. photoJobProcessor aborts immediately on touchJobLock() === false without writing error or deleting source
    {
        const s3Deletes = [];
        const statusUploads = [];
        await assert.rejects(
            () =>
                processPhotoJob(
                    {
                        jobType: 'photo-upload',
                        folderPath: '2026/trip',
                        baseName: '19',
                        sourceKey: 'processing/source/2026/trip/19.jpg',
                        originalKey: 'original_photo/2026/trip/19.jpg',
                        statusKey: 'processing/2026/trip/19.json',
                        cleanupSource: true,
                    },
                    {
                        jobId: 'job-p19',
                        lockToken: 'tok-p19',
                        deps: {
                            heartbeatIntervalMs: 15,
                            touchJobLock: async () => false,
                            getObjectBufferFromS3: async (
                                _key,
                                { signal } = {},
                            ) => waitForSignalAbort(signal),
                            setJobProgress: async () => {},
                            uploadToS3: async (buf) => {
                                statusUploads.push(
                                    JSON.parse(buf.toString('utf8')),
                                );
                                return { ETag: '"s"' };
                            },
                            deleteFromS3: async (k) => s3Deletes.push(k),
                        },
                    },
                ),
            (err) =>
                err?.code === 'JOB_LOCK_LOST' && err?.name === 'AbortError',
        );
        assert.deepEqual(s3Deletes, []);
        assert.equal(
            statusUploads.some((s) => s.status === 'error'),
            false,
        );
    }

    // 2c. galleryReorderJobProcessor aborts immediately on touchJobLock() === false
    {
        const s3Deletes = [];
        await assert.rejects(
            () =>
                processGalleryReorderJob(
                    {
                        folderPath: '2026/trip',
                        jobId: 're-19',
                        statusKey: 'processing/reorder/2026/trip/re-19.json',
                        moves: [
                            {
                                sourceKey: 'preview/2026/trip/1.webp',
                                targetKey: 'preview/2026/trip/2.webp',
                                hash: 'e1',
                                size: 10,
                            },
                        ],
                    },
                    {
                        jobId: 'job-r19',
                        lockToken: 'tok-r19',
                        deps: {
                            heartbeatIntervalMs: 15,
                            touchJobLock: async () => false,
                            headObjectMeta: async (_key, { signal } = {}) =>
                                waitForSignalAbort(signal),
                            uploadToS3: async () => ({ ETag: '"s"' }),
                            deleteFromS3: async (k) => s3Deletes.push(k),
                        },
                    },
                ),
            (err) =>
                err?.code === 'JOB_LOCK_LOST' && err?.name === 'AbortError',
        );
        assert.deepEqual(s3Deletes, []);
    }

    // 2d. gallerySoftDeleteJobProcessor aborts immediately on touchJobLock() === false
    {
        const s3Deletes = [];
        await assert.rejects(
            () =>
                processGallerySoftDeleteJob(
                    {
                        action: 'delete',
                        folderPath: '2026/trip',
                        moves: [
                            {
                                sourceKey: 'preview/2026/trip/1.webp',
                                targetKey:
                                    'preview/2026/trip/delete_1__deleteCreated_20261228.webp',
                                hash: 'e1',
                                size: 10,
                            },
                        ],
                    },
                    {
                        jobId: 'job-sd19',
                        lockToken: 'tok-sd19',
                        deps: {
                            heartbeatIntervalMs: 15,
                            touchJobLock: async () => false,
                            headObjectMeta: async (_key, { signal } = {}) =>
                                waitForSignalAbort(signal),
                            deleteFromS3: async (k) => s3Deletes.push(k),
                        },
                    },
                ),
            (err) =>
                err?.code === 'JOB_LOCK_LOST' && err?.name === 'AbortError',
        );
        assert.deepEqual(s3Deletes, []);
    }

    // 2e. galleryReconcileJobProcessor aborts immediately on touchJobLock() === false
    {
        const statusUploads = [];
        await assert.rejects(
            () =>
                processGalleryReconcileJob(
                    {
                        folderPath: '2026/trip',
                        statusKey: 'processing/reconcile/2026/trip/rec-19.json',
                    },
                    {
                        jobId: 'job-rec19',
                        lockToken: 'tok-rec19',
                        deps: {
                            heartbeatIntervalMs: 15,
                            touchJobLock: async () => false,
                            listAllObjects: async (prefix) =>
                                prefix === 'original_photo/2026/trip/'
                                    ? [
                                          {
                                              Key: 'original_photo/2026/trip/1.jpg',
                                          },
                                      ]
                                    : [],
                            getObjectBufferFromS3: async (
                                _key,
                                { signal } = {},
                            ) => waitForSignalAbort(signal),
                            uploadToS3: async (buf, key) => {
                                if (key.endsWith('.json')) {
                                    statusUploads.push(
                                        JSON.parse(buf.toString('utf8')),
                                    );
                                }
                                return { ETag: '"s"' };
                            },
                        },
                    },
                ),
            (err) =>
                err?.code === 'JOB_LOCK_LOST' && err?.name === 'AbortError',
        );
        assert.equal(
            statusUploads.some((s) => s.status === 'error'),
            false,
        );
    }

    // 3. worker.js executeClaimedJob: completeJob() === false -> action: 'lock_lost' (NOT 'completed')
    const lostAckRes = await executeClaimedJob(
        {
            id: '701',
            attempts: 1,
            lock_token: 'tok-701',
            payload: { jobType: 'video-upload', folderPath: '2026/trip' },
        },
        {
            processPhotoJob: async () => ({
                uploadedKeys: ['video_1080/2026/trip/1.mp4'],
            }),
            completeJob: async () => false,
            isShuttingDown: () => false,
        },
    );
    assert.equal(lostAckRes.action, 'lock_lost');
    assert.equal(resolveJobOutcome('lock_lost'), 'done');
    assert.equal(
        shouldReleaseJobOnShutdown(resolveJobOutcome('lock_lost')),
        false,
    );

    // 4. worker.js executeClaimedJob: JOB_LOCK_LOST from processor -> returns lock_lost without requeue/ack
    let requeueCalled = false;
    let ackCalled = false;
    const lockLostProcRes = await executeClaimedJob(
        {
            id: '702',
            attempts: 1,
            lock_token: 'tok-702',
            payload: { jobType: 'video-upload', folderPath: '2026/trip' },
        },
        {
            processPhotoJob: async () => {
                const err = new Error('Job lock ownership lost');
                err.name = 'AbortError';
                err.code = 'JOB_LOCK_LOST';
                throw err;
            },
            requeueJobWithDelay: async () => {
                requeueCalled = true;
            },
            completeJob: async () => {
                ackCalled = true;
            },
            isShuttingDown: () => false,
        },
    );
    assert.equal(lockLostProcRes.action, 'lock_lost');
    assert.equal(requeueCalled, false);
    assert.equal(ackCalled, false);
});

test('Review #20 (Privacy): worker.js logs strictly { jobId, jobType, durationMs, itemCount } with zero S3 keys or folder paths across success, retry, and error', async () => {
    const capturedStdout = [];
    const capturedStderr = [];
    const origLog = console.log;
    const origWarn = console.warn;
    const origError = console.error;
    console.log = (...args) => capturedStdout.push(args);
    console.warn = (...args) => capturedStderr.push(args);
    console.error = (...args) => capturedStderr.push(args);

    const secretAlbum = '2026/secretfamilywedding';
    try {
        // 1. Success for video-upload returning uploadedKeys
        await executeClaimedJob(
            {
                id: '801',
                attempts: 1,
                lock_token: 'tok-801',
                payload: {
                    jobType: 'video-upload',
                    folderPath: secretAlbum,
                },
            },
            {
                processPhotoJob: async () => ({
                    uploadedKeys: [
                        `original_video/${secretAlbum}/1.mp4`,
                        `video_1080/${secretAlbum}/1.mp4`,
                        `preview/${secretAlbum}/video_1.webp`,
                    ],
                }),
                completeJob: async () => true,
                isShuttingDown: () => false,
            },
        );

        // 2. Success for gallery-reorder returning folderPath + total
        await executeClaimedJob(
            {
                id: '802',
                attempts: 1,
                lock_token: 'tok-802',
                payload: {
                    jobType: 'gallery-reorder',
                    folderPath: secretAlbum,
                },
            },
            {
                processPhotoJob: async () => ({
                    folderPath: secretAlbum,
                    total: 12,
                    attempts: 1,
                }),
                completeJob: async () => true,
                isShuttingDown: () => false,
            },
        );

        // 3. Transient error whose message embeds S3 key & folder path
        await executeClaimedJob(
            {
                id: '803',
                attempts: 1,
                lock_token: 'tok-803',
                payload: {
                    jobType: 'video-upload',
                    folderPath: secretAlbum,
                },
            },
            {
                maxAttempts: 3,
                retryBaseMs: 10,
                processPhotoJob: async () => {
                    const err = new Error(
                        `S3 failure on original_video/${secretAlbum}/1.mp4`,
                    );
                    err.$metadata = { httpStatusCode: 503 };
                    throw err;
                },
                requeueJobWithDelay: async () => true,
                scheduleDelayedDrain: () => {},
                isShuttingDown: () => false,
            },
        );

        // 4. Permanent error whose message embeds S3 key & folder path
        await executeClaimedJob(
            {
                id: '804',
                attempts: 3,
                lock_token: 'tok-804',
                payload: {
                    jobType: 'video-upload',
                    folderPath: secretAlbum,
                },
            },
            {
                maxAttempts: 3,
                processPhotoJob: async () => {
                    const err = new Error(
                        `Missing preview/${secretAlbum}/video_1.webp`,
                    );
                    err.code = 'NoSuchKey';
                    throw err;
                },
                completeJob: async () => true,
                isShuttingDown: () => false,
            },
        );
    } finally {
        console.log = origLog;
        console.warn = origWarn;
        console.error = origError;
    }

    assert.equal(capturedStdout.length, 2);
    const [videoLogMsg, videoLogMeta] = capturedStdout[0];
    assert.equal(videoLogMsg, '[photo-worker] Job completed');
    assert.deepEqual(Object.keys(videoLogMeta).sort(), [
        'durationMs',
        'itemCount',
        'jobId',
        'jobType',
    ]);
    assert.equal(videoLogMeta.jobId, '801');
    assert.equal(videoLogMeta.jobType, 'video-upload');
    assert.equal(videoLogMeta.itemCount, 3);
    assert.equal(typeof videoLogMeta.durationMs, 'number');

    const [, reorderLogMeta] = capturedStdout[1];
    assert.deepEqual(Object.keys(reorderLogMeta).sort(), [
        'durationMs',
        'itemCount',
        'jobId',
        'jobType',
    ]);
    assert.equal(reorderLogMeta.jobId, '802');
    assert.equal(reorderLogMeta.jobType, 'gallery-reorder');
    assert.equal(reorderLogMeta.itemCount, 12);

    const serializedAll = JSON.stringify({
        stdout: capturedStdout,
        stderr: capturedStderr,
    });
    for (const forbidden of [
        secretAlbum,
        'secretfamilywedding',
        'uploadedKeys',
        'folderPath',
        'video_1080/',
        'original_video/',
        'preview/',
        '.mp4',
        '.webp',
    ]) {
        assert.equal(
            serializedAll.includes(forbidden),
            false,
            `Worker log leaked sensitive token: ${forbidden}`,
        );
    }
});

after(async () => {
    await pool.end().catch(() => {});
});
