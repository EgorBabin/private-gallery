import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import sharp from 'sharp';
import {
    MAX_VIDEO_DURATION_SEC,
    MIN_TMP_FREE_BYTES,
    VIDEO_FFMPEG_CRF_1080,
    WORKER_ORPHAN_TMP_RE,
    buildCoverExtractArgs,
    buildFastPathRemuxArgs,
    buildOriginalStripArgs,
    buildTranscodeArgs,
    canFastPathAudio,
    canFastPathVideo,
    chooseCoverSeekSeconds,
    cleanupOrphanTempDirs,
    computeOutputByteCap,
    computeRemuxOutputByteCap,
    computeRemuxTimeoutMs,
    computeRequiredTmpBytes,
    computeTranscodeTimeoutMs,
    extractVideoCoverFrame,
    extractVideoRotation,
    ffprobeJson,
    findLocationMetadata,
    inspectMp4LocationBoxes,
    parseFfmpegProgressPercent,
    parseTargetResolutions,
    planVideoRenditions,
    probeAndValidateVideo,
    remuxNormalizedContainer,
    remuxWebVideoRendition,
    resolveOriginalContainerFormat,
    stripVideoOriginalMetadata,
    transcodeVideoRendition,
    validateProbeResult,
    validateVideoMagicBuffer,
} from '../utils/videoProcessor.js';

const execFileAsync = promisify(execFile);

async function hasFfmpeg() {
    try {
        await execFileAsync('ffmpeg', ['-version'], { timeout: 5000 });
        await execFileAsync('ffprobe', ['-version'], { timeout: 5000 });
        return true;
    } catch {
        return false;
    }
}

test('validateVideoMagicBuffer accepts MP4/MOV/WebM/MKV and rejects playlists/scripts', () => {
    // Valid MP4 ftyp box
    const mp4 = Buffer.alloc(16);
    mp4.writeUInt32BE(24, 0);
    mp4.write('ftypisom', 4, 'ascii');
    assert.deepEqual(validateVideoMagicBuffer(mp4), {
        ok: true,
        family: 'isobmff',
        kind: 'isobmff',
    });

    // Valid WebM / MKV EBML header
    const webm = Buffer.from([
        0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81,
    ]);
    assert.deepEqual(validateVideoMagicBuffer(webm), {
        ok: true,
        family: 'matroska',
        kind: 'matroska',
    });

    // Malicious HLS / concat / HTML / SVG / tiny buffers
    for (const payload of [
        '#EXTM3U\n#EXT-X-VERSION:3\nfile:///etc/passwd',
        'ffconcat version 1.0\nfile /proc/self/environ',
        '<html><script>alert(1)</script></html>',
        '<svg onload=alert(1)></svg>',
        'http://169.254.169.254/latest/meta-data/',
        'short',
    ]) {
        const res = validateVideoMagicBuffer(Buffer.from(payload, 'utf8'));
        assert.equal(res.ok, false, `Expected rejection for: ${payload}`);
    }
});

function makeProbe({
    formatName = 'mov,mp4,m4a,3gp,3g2,mj2',
    duration = '30.5',
    width = 1920,
    height = 1080,
    videoCodec = 'h264',
    audioCodec = 'aac',
    fps = '30/1',
    pixFmt = 'yuv420p',
    profile = 'High',
    level = 41,
    videoBitrate = '4000000',
    audioBitrate = '128000',
    audioChannels = 2,
    audioSampleRate = '48000',
    formatTags = {},
    videoTags = {},
    sideData = [],
    extraStreams = [],
} = {}) {
    const streams = [
        {
            codec_type: 'video',
            codec_name: videoCodec,
            width,
            height,
            pix_fmt: pixFmt,
            profile,
            level,
            bit_rate: videoBitrate,
            avg_frame_rate: fps,
            r_frame_rate: fps,
            tags: videoTags,
            side_data_list: sideData,
        },
    ];
    if (audioCodec) {
        streams.push({
            codec_type: 'audio',
            codec_name: audioCodec,
            bit_rate: audioBitrate,
            channels: audioChannels,
            sample_rate: audioSampleRate,
        });
    }
    streams.push(...extraStreams);
    return {
        format: {
            format_name: formatName,
            duration,
            tags: formatTags,
        },
        streams,
    };
}

test('validateProbeResult validates canonical demuxers, portrait rotation, and codecs', () => {
    const portrait = validateProbeResult(
        makeProbe({
            width: 1920,
            height: 1080,
            videoCodec: 'hevc',
            sideData: [{ side_data_type: 'Display Matrix', rotation: -90 }],
        }),
    );
    assert.equal(portrait.demuxer, 'mov');
    assert.equal(portrait.containerFamily, 'isobmff');
    assert.equal(portrait.rotation, 270);
    assert.equal(portrait.rotationSource, 'displaymatrix');
    assert.equal(portrait.displayWidth, 1080);
    assert.equal(portrait.displayHeight, 1920);
    assert.equal(portrait.hasAudio, true);

    const webmNoAudio = validateProbeResult(
        makeProbe({
            formatName: 'matroska,webm',
            videoCodec: 'vp9',
            audioCodec: null,
            width: 1280,
            height: 720,
        }),
    );
    assert.equal(webmNoAudio.demuxer, 'matroska');
    assert.equal(webmNoAudio.containerFamily, 'matroska');
    assert.equal(webmNoAudio.hasAudio, false);
});

test('validateProbeResult enforces bomb guards and strict container/codec allowlists', () => {
    assert.ok(MAX_VIDEO_DURATION_SEC >= 3600);
    assert.throws(
        () => validateProbeResult(makeProbe({ formatName: 'hls,applehttp' })),
        /Unsupported video container/,
    );
    assert.throws(
        () => validateProbeResult(makeProbe({ formatName: 'concat' })),
        /Unsupported video container/,
    );
    assert.throws(
        () => validateProbeResult(makeProbe({ videoCodec: 'flv1' })),
        /Unsupported video codec/,
    );
    assert.throws(
        () => validateProbeResult(makeProbe({ audioCodec: 'wmav2' })),
        /Unsupported audio codec/,
    );
    // Disguised still MJPEG image with zero/missing duration
    assert.throws(
        () =>
            validateProbeResult(
                makeProbe({ videoCodec: 'mjpeg', duration: '0' }),
            ),
        /duration/,
    );
    // Duration bomb
    assert.throws(
        () =>
            validateProbeResult(makeProbe({ duration: '3601' }), {
                maxDurationSec: 3600,
            }),
        /duration exceeds/i,
    );
    // Resolution / pixel bomb
    assert.throws(
        () => validateProbeResult(makeProbe({ width: 7680, height: 4320 })),
        /resolution exceeds/i,
    );
    // FPS bomb
    assert.throws(
        () => validateProbeResult(makeProbe({ fps: '1000/1' })),
        /frame rate exceeds/i,
    );
    // Stream count bomb
    const manyStreams = Array.from({ length: 10 }, () => ({
        codec_type: 'audio',
        codec_name: 'aac',
    }));
    assert.throws(
        () => validateProbeResult(makeProbe({ extraStreams: manyStreams })),
        /Too many streams/i,
    );

    // Secondary video stream with disallowed codec / resolution / fps must be rejected
    assert.throws(
        () =>
            validateProbeResult(
                makeProbe({
                    formatName: 'matroska,webm',
                    extraStreams: [
                        {
                            codec_type: 'video',
                            codec_name: 'theora',
                            width: 640,
                            height: 360,
                            avg_frame_rate: '30/1',
                        },
                    ],
                }),
            ),
        /Unsupported video codec: theora/,
    );
    assert.throws(
        () =>
            validateProbeResult(
                makeProbe({
                    extraStreams: [
                        {
                            codec_type: 'video',
                            codec_name: 'h264',
                            width: 16384,
                            height: 8192,
                            avg_frame_rate: '30/1',
                        },
                    ],
                }),
            ),
        /resolution exceeds/i,
    );
    assert.throws(
        () =>
            validateProbeResult(
                makeProbe({
                    extraStreams: [
                        {
                            codec_type: 'video',
                            codec_name: 'h264',
                            width: 640,
                            height: 360,
                            avg_frame_rate: '1000/1',
                        },
                    ],
                }),
            ),
        /frame rate exceeds/i,
    );
    // Secondary audio stream with disallowed codec must be rejected
    assert.throws(
        () =>
            validateProbeResult(
                makeProbe({
                    extraStreams: [
                        {
                            codec_type: 'audio',
                            codec_name: 'wmav2',
                        },
                    ],
                }),
            ),
        /Unsupported audio codec: wmav2/,
    );
});

test('validateProbeResult computes SAR-adjusted display dimensions for anamorphic video', () => {
    const palProbe = makeProbe({ width: 720, height: 576 });
    palProbe.streams[0].sample_aspect_ratio = '64:45';
    const pal = validateProbeResult(palProbe);
    assert.equal(pal.sar, '64:45');
    assert.equal(pal.displayWidth, 1024);
    assert.equal(pal.displayHeight, 576);

    const renditions = planVideoRenditions(pal.displayWidth, pal.displayHeight);
    assert.deepEqual(
        renditions.map((r) => [r.size, r.targetWidth, r.targetHeight]),
        [[1080, 1024, 576]],
    );

    // Extreme SAR bomb is rejected
    const bombProbe = makeProbe({ width: 720, height: 576 });
    bombProbe.streams[0].sample_aspect_ratio = '100:1';
    assert.throws(() => validateProbeResult(bombProbe), /resolution exceeds/i);
});

test('findLocationMetadata detects format/stream GPS tags, ISO6709 values, loci, and non-AV streams', () => {
    const clean = findLocationMetadata(
        makeProbe({ formatTags: { major_brand: 'isom' } }),
    );
    assert.equal(clean.hasLocation, false);
    assert.equal(clean.locationKeys.length, 0);
    assert.equal(clean.dataStreamCount, 0);
    assert.equal(clean.nonAvStreamCount, 0);

    const iphone = findLocationMetadata(
        makeProbe({
            formatTags: {
                'com.apple.quicktime.location.ISO6709': '+55.7558+037.6173/',
            },
            videoTags: { 'location-eng': '+55.75+037.61/' },
            extraStreams: [{ codec_type: 'data', codec_tag_string: 'mebx' }],
        }),
    );
    assert.equal(iphone.hasLocation, true);
    assert.equal(iphone.dataStreamCount, 1);
    assert.equal(iphone.nonAvStreamCount, 1);
    assert.ok(
        iphone.locationKeys.includes(
            'format.com.apple.quicktime.location.ISO6709',
        ),
    );
    assert.ok(iphone.locationKeys.includes('stream[0].location-eng'));

    // MKV GPX attachment stream + subtitle stream + loci tag + ISO6709 in arbitrary tag value
    const mkvAttachment = findLocationMetadata(
        makeProbe({
            formatName: 'matroska,webm',
            extraStreams: [
                { codec_type: 'attachment', tags: { filename: 'track.gpx' } },
            ],
        }),
    );
    assert.equal(mkvAttachment.hasLocation, true);
    assert.equal(mkvAttachment.attachmentStreamCount, 1);
    assert.equal(mkvAttachment.nonAvStreamCount, 1);

    const subtitleTelemetry = findLocationMetadata(
        makeProbe({
            formatName: 'matroska,webm',
            extraStreams: [{ codec_type: 'subtitle', codec_name: 'subrip' }],
        }),
    );
    assert.equal(subtitleTelemetry.hasLocation, true);
    assert.equal(subtitleTelemetry.subtitleStreamCount, 1);

    const lociAndIsoValue = findLocationMetadata(
        makeProbe({
            formatTags: { loci: 'Moscow' },
            videoTags: { comment: 'Shot at +55.7558+037.6173/' },
        }),
    );
    assert.equal(lociAndIsoValue.hasLocation, true);
    assert.ok(lociAndIsoValue.locationKeys.includes('format.loci'));
    assert.ok(lociAndIsoValue.locationKeys.includes('stream[0].comment'));
});

test('resolveOriginalContainerFormat normalizes incompatible .3gp/.m4v, misnamed Matroska, and non-WebM .webm', () => {
    // Non-WebM codecs in .webm -> .mkv
    assert.deepEqual(
        resolveOriginalContainerFormat(
            {
                demuxer: 'matroska',
                videoCodec: 'h264',
                hasAudio: true,
                audioCodec: 'aac',
            },
            '.webm',
        ),
        { ext: '.mkv', outputFormat: 'matroska', normalized: true },
    );

    // Valid WebM stays .webm
    assert.deepEqual(
        resolveOriginalContainerFormat(
            {
                demuxer: 'matroska',
                videoCodec: 'vp9',
                hasAudio: true,
                audioCodec: 'opus',
            },
            '.webm',
        ),
        { ext: '.webm', outputFormat: null, normalized: false },
    );

    // Matroska with WebM codecs misnamed as .mp4 -> .webm
    assert.deepEqual(
        resolveOriginalContainerFormat(
            {
                demuxer: 'matroska',
                videoCodec: 'vp9',
                hasAudio: true,
                audioCodec: 'opus',
            },
            '.mp4',
        ),
        { ext: '.webm', outputFormat: 'webm', normalized: true },
    );

    // Matroska with H.264/AAC misnamed as .mp4/.mov -> .mkv
    assert.deepEqual(
        resolveOriginalContainerFormat(
            {
                demuxer: 'matroska',
                videoCodec: 'h264',
                hasAudio: true,
                audioCodec: 'aac',
            },
            '.mp4',
        ),
        { ext: '.mkv', outputFormat: 'matroska', normalized: true },
    );

    // ISOBMFF .3gp with HEVC -> .mp4
    assert.deepEqual(
        resolveOriginalContainerFormat(
            {
                demuxer: 'mov',
                videoCodec: 'hevc',
                hasAudio: true,
                audioCodec: 'aac',
            },
            '.3gp',
        ),
        { ext: '.mp4', outputFormat: 'mp4', normalized: true },
    );

    // ISOBMFF .m4v with HEVC or Opus -> .mp4
    assert.deepEqual(
        resolveOriginalContainerFormat(
            {
                demuxer: 'mov',
                videoCodec: 'h264',
                hasAudio: true,
                audioCodec: 'opus',
            },
            '.m4v',
        ),
        { ext: '.mp4', outputFormat: 'mp4', normalized: true },
    );

    // Compatible .3gp (H.264 + AAC) stays .3gp
    assert.deepEqual(
        resolveOriginalContainerFormat(
            {
                demuxer: 'mov',
                videoCodec: 'h264',
                hasAudio: true,
                audioCodec: 'aac',
            },
            '.3gp',
        ),
        { ext: '.3gp', outputFormat: null, normalized: false },
    );
});

test('extractVideoRotation negates legacy CW tags.rotate to match CCW Display Matrix', () => {
    // Legacy CW 90° == Display Matrix -90° == CCW 270°
    assert.deepEqual(extractVideoRotation({ tags: { rotate: '90' } }), {
        rotation: 270,
        source: 'tag',
    });
    // Legacy CW 270° == Display Matrix +90° == CCW 90°
    assert.deepEqual(extractVideoRotation({ tags: { ROTATE: '270' } }), {
        rotation: 90,
        source: 'tag',
    });
    assert.deepEqual(extractVideoRotation({ tags: { rotate: '180' } }), {
        rotation: 180,
        source: 'tag',
    });
    // Display Matrix takes precedence and is already CCW
    assert.deepEqual(
        extractVideoRotation({
            side_data_list: [{ rotation: -90 }],
            tags: { rotate: '90' },
        }),
        { rotation: 270, source: 'displaymatrix' },
    );
});

test('buildOriginalStripArgs omits +faststart for archival remux, applies -display_rotation before -i, and sets muxer', () => {
    // rotation 270 (90° CW from tag) -> -display_rotation:v:0 -90
    const movArgs = buildOriginalStripArgs('/tmp/in.mov', '/tmp/out.mov', {
        demuxer: 'mov',
        containerFamily: 'isobmff',
        rotation: 270,
        rotationSource: 'tag',
    });
    assert.ok(movArgs.includes('-protocol_whitelist'));
    // Archival original_video/ remux drops +faststart for 2x faster remux & half SSD I/O
    assert.equal(movArgs.includes('-movflags'), false);
    assert.equal(movArgs.includes('+faststart'), false);
    assert.ok(movArgs.includes('-dn'));
    assert.ok(movArgs.includes('0:V:0'));
    assert.ok(movArgs.includes('0:a:0?'));
    assert.ok(movArgs.includes('-map_metadata:s'));
    const dispRotIdx = movArgs.indexOf('-display_rotation:v:0');
    const inputIdx = movArgs.indexOf('-i');
    assert.ok(dispRotIdx >= 0 && dispRotIdx < inputIdx);
    assert.equal(movArgs[dispRotIdx + 1], '-90');

    // Non-WebM codecs in .webm output path force -f matroska
    const webmH264Args = buildOriginalStripArgs(
        '/tmp/in.webm',
        '/tmp/out.webm',
        {
            demuxer: 'matroska',
            containerFamily: 'matroska',
            videoCodec: 'h264',
            hasAudio: true,
            audioCodec: 'aac',
            rotation: 0,
            rotationSource: 'none',
        },
    );
    const outFmtIdx = webmH264Args.lastIndexOf('-f');
    assert.ok(outFmtIdx > webmH264Args.indexOf('-i'));
    assert.equal(webmH264Args[outFmtIdx + 1], 'matroska');
});

test('buildCoverExtractArgs & buildTranscodeArgs pass -display_rotation for tag rotation, bilinear scale, queue 256, and BT.709 for HDR', () => {
    const tagMeta = {
        demuxer: 'matroska',
        duration: 60,
        rotation: 270,
        rotationSource: 'tag',
        hasAudio: true,
        isHdrOr10Bit: true,
    };

    const coverArgs = buildCoverExtractArgs(
        '/tmp/in.mkv',
        '/tmp/cover.png',
        tagMeta,
        2,
    );
    const coverRotIdx = coverArgs.indexOf('-display_rotation:v:0');
    const coverInIdx = coverArgs.indexOf('-i');
    assert.ok(coverRotIdx >= 0 && coverRotIdx < coverInIdx);
    assert.equal(coverArgs[coverRotIdx + 1], '-90');
    assert.ok(
        coverArgs.some((a) => a.includes('scale=') && a.includes('bilinear')),
    );

    const txArgs = buildTranscodeArgs(
        '/tmp/in.mkv',
        '/tmp/out.mp4',
        tagMeta,
        {
            size: 1080,
            targetWidth: 1080,
            targetHeight: 1920,
            crf: 23,
            maxrate: '5M',
            bufsize: '10M',
            maxrateBps: 5_000_000,
        },
        '/tmp/progress.txt',
    );
    const txRotIdx = txArgs.indexOf('-display_rotation:v:0');
    const txInIdx = txArgs.indexOf('-i');
    assert.ok(txRotIdx >= 0 && txRotIdx < txInIdx);
    assert.equal(txArgs[txRotIdx + 1], '-90');
    assert.ok(txArgs.includes('+faststart'));
    assert.ok(txArgs.includes('rc-lookahead=12:ref=2:bframes=2'));
    assert.equal(txArgs[txArgs.indexOf('-max_muxing_queue_size') + 1], '256');
    assert.ok(txArgs.includes('scale=1080:1920:flags=bilinear,setsar=1'));
    assert.ok(txArgs.includes('-colorspace'));
    assert.ok(txArgs.includes('bt709'));
    assert.ok(txArgs.includes('-color_primaries'));
    assert.ok(txArgs.includes('-color_trc'));
});

test('canFastPathVideo & canFastPathAudio evaluate web-compatible H.264/AAC criteria strictly', () => {
    const eligible1080 = validateProbeResult(makeProbe());
    assert.equal(canFastPathVideo(eligible1080, 1080), true);
    assert.equal(canFastPathAudio(eligible1080), true);
    // 1920x1080 does not fit 720p target bounding box
    assert.equal(canFastPathVideo(eligible1080, 720), false);
    // Disabled via flag
    assert.equal(
        canFastPathVideo(eligible1080, 1080, { enabled: false }),
        false,
    );

    // Portrait 1080x1920 fits 1080p
    const portrait1080 = validateProbeResult(
        makeProbe({
            width: 1920,
            height: 1080,
            sideData: [{ rotation: -90 }],
        }),
    );
    assert.equal(canFastPathVideo(portrait1080, 1080), true);

    // Rejects HEVC, 10-bit pixFmt, level > 42, high bitrate, non-1:1 SAR, >60 fps, unknown bitrate
    assert.equal(
        canFastPathVideo(
            validateProbeResult(makeProbe({ videoCodec: 'hevc' })),
            1080,
        ),
        false,
    );
    assert.equal(
        canFastPathVideo(
            validateProbeResult(makeProbe({ pixFmt: 'yuv420p10le' })),
            1080,
        ),
        false,
    );
    assert.equal(
        canFastPathVideo(validateProbeResult(makeProbe({ level: 51 })), 1080),
        false,
    );
    assert.equal(
        canFastPathVideo(
            validateProbeResult(makeProbe({ videoBitrate: '15000000' })),
            1080,
        ),
        false,
    );
    assert.equal(
        canFastPathVideo(
            validateProbeResult(makeProbe({ fps: '120/1' })),
            1080,
        ),
        false,
    );
    assert.equal(
        canFastPathVideo(
            validateProbeResult(makeProbe({ videoBitrate: null })),
            1080,
        ),
        false,
    );

    // Non-AAC or >2ch audio triggers AAC re-encode while keeping -c:v copy
    const opusAudio = validateProbeResult(
        makeProbe({ audioCodec: 'opus', audioChannels: 2 }),
    );
    assert.equal(canFastPathVideo(opusAudio, 1080), true);
    assert.equal(canFastPathAudio(opusAudio), false);
    const { args, audioCopied } = buildFastPathRemuxArgs(
        '/tmp/in.mp4',
        '/tmp/out.mp4',
        opusAudio,
    );
    assert.equal(audioCopied, false);
    assert.ok(
        args.includes('-c:v') && args[args.indexOf('-c:v') + 1] === 'copy',
    );
    assert.ok(
        args.includes('-c:a') && args[args.indexOf('-c:a') + 1] === 'aac',
    );
    assert.ok(args.includes('+faststart'));
});

test('parseTargetResolutions & planVideoRenditions always return 1 single 1080p-slot rendition without upscaling', () => {
    assert.deepEqual(parseTargetResolutions(), [1080]);
    assert.deepEqual(parseTargetResolutions('720'), [1080]);
    assert.deepEqual(parseTargetResolutions('1080,720'), [1080]);
    assert.deepEqual(parseTargetResolutions(''), [1080]);

    // 4K landscape -> shrinks to 1920x1080 in single video_1080 rendition
    const uhd = planVideoRenditions(3840, 2160);
    assert.equal(uhd.length, 1);
    assert.deepEqual(uhd[0], {
        size: 1080,
        targetWidth: 1920,
        targetHeight: 1080,
        crf: VIDEO_FFMPEG_CRF_1080,
        maxrate: '5M',
        bufsize: '10M',
        maxrateBps: 5_000_000,
    });

    // 1440p landscape -> shrinks to 1920x1080
    const qhd = planVideoRenditions(2560, 1440);
    assert.deepEqual(
        qhd.map((r) => [r.size, r.targetWidth, r.targetHeight]),
        [[1080, 1920, 1080]],
    );

    // 1080p landscape -> stays 1920x1080
    const fhd = planVideoRenditions(1920, 1080);
    assert.deepEqual(
        fhd.map((r) => [r.size, r.targetWidth, r.targetHeight]),
        [[1080, 1920, 1080]],
    );

    // 4K portrait & 1080p portrait -> <= 1080x1920
    const portrait4k = planVideoRenditions(2160, 3840);
    assert.deepEqual(
        portrait4k.map((r) => [r.size, r.targetWidth, r.targetHeight]),
        [[1080, 1080, 1920]],
    );
    const portrait = planVideoRenditions(1080, 1920);
    assert.deepEqual(
        portrait.map((r) => [r.size, r.targetWidth, r.targetHeight]),
        [[1080, 1080, 1920]],
    );

    // 720p landscape & portrait -> stays exact native resolution inside video_1080 (never upscales!)
    const hd720 = planVideoRenditions(1280, 720);
    assert.deepEqual(
        hd720.map((r) => [r.size, r.targetWidth, r.targetHeight]),
        [[1080, 1280, 720]],
    );
    const portrait720 = planVideoRenditions(720, 1280);
    assert.deepEqual(
        portrait720.map((r) => [r.size, r.targetWidth, r.targetHeight]),
        [[1080, 720, 1280]],
    );

    // 480p SD with odd width -> stays even native resolution inside video_1080 (never upscales!)
    const sd = planVideoRenditions(853, 480);
    assert.deepEqual(
        sd.map((r) => [r.size, r.targetWidth, r.targetHeight]),
        [[1080, 852, 480]],
    );

    // 720p H.264/AAC remains eligible for Smart Fast-Path into video_1080
    const h264_720 = validateProbeResult(
        makeProbe({ width: 1280, height: 720 }),
    );
    assert.equal(canFastPathVideo(h264_720, 1080), true);
});

test('helpers: seek seconds, progress parsing, dynamic caps/timeouts, tmp budget, scoped orphan cleanup', async () => {
    assert.equal(chooseCoverSeekSeconds(10), 2);
    assert.equal(chooseCoverSeekSeconds(2), 0.5);
    assert.equal(chooseCoverSeekSeconds(0.4), 0);

    assert.equal(
        parseFfmpegProgressPercent(
            'frame=10\nout_time_us=5000000\nprogress=continue\nout_time_us=15000000\n',
            30,
        ),
        50,
    );
    assert.equal(parseFfmpegProgressPercent('out_time_us=999999999', 10), 99);

    // Dynamic -fs ceiling raised to 4.5 GiB so long 1080p videos are never truncated at 1 GiB
    assert.ok(computeOutputByteCap(10, 2_500_000) >= 50 * 1024 * 1024);
    const cap1h = computeOutputByteCap(3600, 5_000_000);
    assert.ok(cap1h > 3 * 1024 * 1024 * 1024);
    assert.ok(cap1h <= Math.round(4.5 * 1024 * 1024 * 1024));

    // Dynamic timeouts scale cleanly
    assert.equal(computeRemuxTimeoutMs(50 * 1024 * 1024), 5 * 60 * 1000);
    assert.equal(
        computeRemuxTimeoutMs(4096 * 1024 * 1024),
        Math.ceil(4096 * 300),
    );
    assert.equal(
        computeRemuxTimeoutMs(100 * 1024 * 1024 * 1024),
        30 * 60 * 1000,
    );
    assert.ok(computeTranscodeTimeoutMs(3600) === 4 * 60 * 60 * 1000);

    // Exact tmp disk budget formula (not 3x/4x)
    const size4G = 4 * 1024 * 1024 * 1024;
    assert.equal(
        computeRequiredTmpBytes(size4G, { needsRemux: true }),
        Math.ceil(size4G * 2.05) + MIN_TMP_FREE_BYTES,
    );
    assert.equal(
        computeRequiredTmpBytes(size4G, {
            needsRemux: false,
            estimatedRenditionBytes: 500 * 1024 * 1024,
        }),
        size4G + 500 * 1024 * 1024 + MIN_TMP_FREE_BYTES,
    );

    // Scoped worker orphan cleanup only deletes gallery-video- / gallery-decode-, never gallery-upload-
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), 'test-orphan-'));
    try {
        const videoDir = path.join(tmpBase, 'gallery-video-old');
        const decodeDir = path.join(tmpBase, 'gallery-decode-old');
        const uploadDir = path.join(tmpBase, 'gallery-upload-active');
        const otherDir = path.join(tmpBase, 'unrelated-dir');
        await Promise.all([
            fs.mkdir(videoDir),
            fs.mkdir(decodeDir),
            fs.mkdir(uploadDir),
            fs.mkdir(otherDir),
        ]);
        const removed = await cleanupOrphanTempDirs(0, tmpBase, {
            pattern: WORKER_ORPHAN_TMP_RE,
        });
        assert.equal(removed, 2);
        await assert.rejects(() => fs.stat(videoDir));
        await assert.rejects(() => fs.stat(decodeDir));
        assert.ok(await fs.stat(uploadDir));
        assert.ok(await fs.stat(otherDir));
    } finally {
        await fs.rm(tmpBase, { recursive: true, force: true });
    }
});

// --- Live FFmpeg Integration Tests ---

async function sampleQuadrantColors(pngPath) {
    const { data, info } = await sharp(pngPath)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

    const pixelAt = (x, y) => {
        const idx = (y * info.width + x) * info.channels;
        return [data[idx], data[idx + 1], data[idx + 2]];
    };

    const classify = ([r, g, b]) => {
        if (r > 180 && g < 80 && b < 80) {
            return 'R';
        }
        if (r < 80 && g > 180 && b < 80) {
            return 'G';
        }
        if (r < 80 && g < 80 && b > 180) {
            return 'B';
        }
        if (r > 180 && g > 180 && b < 80) {
            return 'Y';
        }
        return `rgb(${r},${g},${b})`;
    };

    const qx1 = Math.floor(info.width * 0.25);
    const qx2 = Math.floor(info.width * 0.75);
    const qy1 = Math.floor(info.height * 0.25);
    const qy2 = Math.floor(info.height * 0.75);

    return {
        width: info.width,
        height: info.height,
        tl: classify(pixelAt(qx1, qy1)),
        tr: classify(pixelAt(qx2, qy1)),
        bl: classify(pixelAt(qx1, qy2)),
        br: classify(pixelAt(qx2, qy2)),
    };
}

test('LIVE FFmpeg: legacy tags.rotate=90 pixel orientation matches Display Matrix -90 for both stripGps=true and false', async (t) => {
    if (!(await hasFfmpeg())) {
        t.skip('ffmpeg/ffprobe not installed');
        return;
    }

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-ff-rot-'));
    try {
        // 320x180 4-quadrant source: TL=Red, TR=Green, BL=Blue, BR=Yellow
        const quadFilter = [
            'color=c=red:s=160x90:d=1[r]',
            'color=c=lime:s=160x90:d=1[g]',
            'color=c=blue:s=160x90:d=1[b]',
            'color=c=yellow:s=160x90:d=1[y]',
            '[r][g]hstack[top]',
            '[b][y]hstack[bot]',
            '[top][bot]vstack[out]',
        ].join(';');

        // 1. Reference Display Matrix -90° (90° CW) MP4
        const rawMp4 = path.join(dir, 'raw.mp4');
        await execFileAsync('ffmpeg', [
            '-y',
            '-filter_complex',
            quadFilter,
            '-map',
            '[out]',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            rawMp4,
        ]);
        const refDmMp4 = path.join(dir, 'ref_dm.mp4');
        await execFileAsync('ffmpeg', [
            '-y',
            '-display_rotation:v:0',
            '-90',
            '-i',
            rawMp4,
            '-c',
            'copy',
            refDmMp4,
        ]);
        const refDmMeta = await probeAndValidateVideo(refDmMp4);
        assert.equal(refDmMeta.rotation, 270);
        assert.equal(refDmMeta.rotationSource, 'displaymatrix');
        const refDmCover = path.join(dir, 'ref_dm_cover.png');
        await extractVideoCoverFrame(refDmMp4, refDmCover, refDmMeta);
        const refDmQuad = await sampleQuadrantColors(refDmCover);

        // 2. MKV with legacy tags.rotate="90" (90° CW, no Display Matrix side data)
        const legacyTagMkv = path.join(dir, 'legacy_tag.mkv');
        await execFileAsync('ffmpeg', [
            '-y',
            '-filter_complex',
            quadFilter,
            '-map',
            '[out]',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-metadata:s:v:0',
            'rotate=90',
            legacyTagMkv,
        ]);

        const tagMeta = await probeAndValidateVideo(legacyTagMkv);
        assert.equal(tagMeta.rotation, 270);
        assert.equal(tagMeta.rotationSource, 'tag');
        assert.equal(tagMeta.displayWidth, 180);
        assert.equal(tagMeta.displayHeight, 320);

        // Expected 90° CW portrait orientation: TL=Blue, TR=Red, BL=Yellow, BR=Green
        const expected = { tl: 'B', tr: 'R', bl: 'Y', br: 'G' };
        assert.deepEqual(
            {
                tl: refDmQuad.tl,
                tr: refDmQuad.tr,
                bl: refDmQuad.bl,
                br: refDmQuad.br,
            },
            expected,
        );

        // A) stripGps=false path: direct cover + direct transcode from legacyTagMkv
        const directCover = path.join(dir, 'direct_cover.png');
        await extractVideoCoverFrame(legacyTagMkv, directCover, tagMeta);
        const directCoverQuad = await sampleQuadrantColors(directCover);
        assert.equal(directCoverQuad.width, 180);
        assert.equal(directCoverQuad.height, 320);
        assert.deepEqual(
            {
                tl: directCoverQuad.tl,
                tr: directCoverQuad.tr,
                bl: directCoverQuad.bl,
                br: directCoverQuad.br,
            },
            expected,
        );

        const directTx = path.join(dir, 'direct_tx.mp4');
        const rendition = planVideoRenditions(
            tagMeta.displayWidth,
            tagMeta.displayHeight,
        )[0];
        await transcodeVideoRendition(
            legacyTagMkv,
            directTx,
            tagMeta,
            rendition,
        );
        const directTxFrame = path.join(dir, 'direct_tx_frame.png');
        await execFileAsync('ffmpeg', [
            '-y',
            '-i',
            directTx,
            '-frames:v',
            '1',
            directTxFrame,
        ]);
        const directTxQuad = await sampleQuadrantColors(directTxFrame);
        assert.equal(directTxQuad.width, 180);
        assert.equal(directTxQuad.height, 320);
        assert.deepEqual(
            {
                tl: directTxQuad.tl,
                tr: directTxQuad.tr,
                bl: directTxQuad.bl,
                br: directTxQuad.br,
            },
            expected,
        );

        // B) stripGps=true path: stripVideoOriginalMetadata -> cover + transcode
        const strippedMkv = path.join(dir, 'stripped.mkv');
        await stripVideoOriginalMetadata(legacyTagMkv, strippedMkv, tagMeta);
        const strippedMeta = await probeAndValidateVideo(strippedMkv);
        assert.equal(strippedMeta.rotation, 270);
        assert.equal(strippedMeta.displayWidth, 180);
        assert.equal(strippedMeta.displayHeight, 320);

        const strippedCover = path.join(dir, 'stripped_cover.png');
        await extractVideoCoverFrame(strippedMkv, strippedCover, strippedMeta);
        const strippedCoverQuad = await sampleQuadrantColors(strippedCover);
        assert.equal(strippedCoverQuad.width, 180);
        assert.equal(strippedCoverQuad.height, 320);
        assert.deepEqual(
            {
                tl: strippedCoverQuad.tl,
                tr: strippedCoverQuad.tr,
                bl: strippedCoverQuad.bl,
                br: strippedCoverQuad.br,
            },
            expected,
        );
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('LIVE FFmpeg: .3gp HEVC normalization and misnamed Matroska .mp4 normalization succeed cleanly', async (t) => {
    if (!(await hasFfmpeg())) {
        t.skip('ffmpeg/ffprobe not installed');
        return;
    }

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-ff-norm-'));
    try {
        // 1. HEVC video stored with .3gp extension
        const hevc3gp = path.join(dir, 'clip.3gp');
        await execFileAsync('ffmpeg', [
            '-y',
            '-f',
            'lavfi',
            '-i',
            'testsrc=size=320x240:rate=25:duration=1',
            '-c:v',
            'libx265',
            '-pix_fmt',
            'yuv420p',
            '-f',
            'mp4',
            hevc3gp,
        ]);
        const hevcMeta = await probeAndValidateVideo(hevc3gp);
        const hevcContainer = resolveOriginalContainerFormat(hevcMeta, '.3gp');
        assert.deepEqual(hevcContainer, {
            ext: '.mp4',
            outputFormat: 'mp4',
            normalized: true,
        });

        const strippedMp4 = path.join(dir, 'clip_clean.mp4');
        await stripVideoOriginalMetadata(hevc3gp, strippedMp4, hevcMeta, {
            outputFormat: hevcContainer.outputFormat,
        });
        const afterHevc = await probeAndValidateVideo(strippedMp4);
        assert.equal(afterHevc.videoCodec, 'hevc');
        assert.equal(afterHevc.containerFamily, 'isobmff');

        // Also test remuxNormalizedContainer (stripGps=false path)
        const normMp4 = path.join(dir, 'clip_norm.mp4');
        await remuxNormalizedContainer(hevc3gp, normMp4, hevcMeta, {
            outputFormat: hevcContainer.outputFormat,
        });
        assert.equal((await probeAndValidateVideo(normMp4)).videoCodec, 'hevc');

        // 2. Matroska (H.264) misnamed as .mp4 -> normalized to .mkv
        const fakeMp4 = path.join(dir, 'misnamed.mp4');
        await execFileAsync('ffmpeg', [
            '-y',
            '-f',
            'lavfi',
            '-i',
            'testsrc=size=320x240:rate=25:duration=1',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-f',
            'matroska',
            fakeMp4,
        ]);
        const mkvMeta = await probeAndValidateVideo(fakeMp4);
        const mkvContainer = resolveOriginalContainerFormat(mkvMeta, '.mp4');
        assert.deepEqual(mkvContainer, {
            ext: '.mkv',
            outputFormat: 'matroska',
            normalized: true,
        });

        const cleanMkv = path.join(dir, 'misnamed_clean.mkv');
        await stripVideoOriginalMetadata(fakeMp4, cleanMkv, mkvMeta, {
            outputFormat: mkvContainer.outputFormat,
        });
        const afterMkv = await probeAndValidateVideo(cleanMkv);
        assert.equal(afterMkv.containerFamily, 'matroska');

        // 3. WebM-compatible Matroska (VP9+Opus) misnamed as .mp4 -> normalized to .webm
        const fakeWebmAsMp4 = path.join(dir, 'misnamed_vp9.mp4');
        await execFileAsync('ffmpeg', [
            '-y',
            '-f',
            'lavfi',
            '-i',
            'testsrc=size=160x120:rate=15:duration=1',
            '-f',
            'lavfi',
            '-i',
            'sine=frequency=440:sample_rate=48000:duration=1',
            '-c:v',
            'libvpx-vp9',
            '-b:v',
            '200k',
            '-deadline',
            'realtime',
            '-cpu-used',
            '8',
            '-c:a',
            'libopus',
            '-f',
            'webm',
            fakeWebmAsMp4,
        ]);
        const webmMeta = await probeAndValidateVideo(fakeWebmAsMp4);
        const webmContainer = resolveOriginalContainerFormat(webmMeta, '.mp4');
        assert.deepEqual(webmContainer, {
            ext: '.webm',
            outputFormat: 'webm',
            normalized: true,
        });
        const cleanWebm = path.join(dir, 'misnamed_clean.webm');
        await stripVideoOriginalMetadata(fakeWebmAsMp4, cleanWebm, webmMeta, {
            outputFormat: webmContainer.outputFormat,
        });
        const afterWebm = await probeAndValidateVideo(cleanWebm);
        assert.equal(afterWebm.videoCodec, 'vp9');
        assert.equal(afterWebm.audioCodec, 'opus');
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('LIVE FFmpeg: Smart Fast-Path remuxes H.264/AAC with -c copy, strips GPS, and preserves rotation', async (t) => {
    if (!(await hasFfmpeg())) {
        t.skip('ffmpeg/ffprobe not installed');
        return;
    }

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-ff-fast-'));
    try {
        const srcPath = path.join(dir, 'gps_h264.mp4');
        await execFileAsync('ffmpeg', [
            '-y',
            '-f',
            'lavfi',
            '-i',
            'testsrc=size=1280x720:rate=30:duration=2',
            '-f',
            'lavfi',
            '-i',
            'sine=frequency=440:sample_rate=48000:duration=2',
            '-c:v',
            'libx264',
            '-profile:v',
            'high',
            '-level:v',
            '4.1',
            '-pix_fmt',
            'yuv420p',
            '-b:v',
            '1500k',
            '-c:a',
            'aac',
            '-b:a',
            '128k',
            '-ac',
            '2',
            '-ar',
            '48000',
            '-metadata',
            'location=+55.7558+037.6173/',
            '-metadata',
            'com.apple.quicktime.location.ISO6709=+55.7558+037.6173/',
            srcPath,
        ]);

        const meta = await probeAndValidateVideo(srcPath);
        assert.equal(meta.hasLocationMetadata, true);
        assert.equal(canFastPathVideo(meta, 720), true);
        assert.equal(canFastPathAudio(meta), true);

        const outPath = path.join(dir, 'fast_720.mp4');
        const res = await remuxWebVideoRendition(srcPath, outPath, meta);
        assert.ok(res.size > 0);
        assert.equal(res.audioCopied, true);

        const afterProbe = await ffprobeJson(outPath);
        assert.equal(findLocationMetadata(afterProbe).hasLocation, false);
        const afterMeta = await probeAndValidateVideo(outPath);
        assert.equal(afterMeta.videoCodec, 'h264');
        assert.equal(afterMeta.displayWidth, 1280);
        assert.equal(afterMeta.displayHeight, 720);

        // Also test Smart Fast-Path with portrait Display Matrix rotation + GPS tags
        const rotatedSrc = path.join(dir, 'gps_h264_rot.mp4');
        await execFileAsync('ffmpeg', [
            '-y',
            '-display_rotation:v:0',
            '-90',
            '-i',
            srcPath,
            '-c',
            'copy',
            '-metadata',
            'location=+55.7558+037.6173/',
            rotatedSrc,
        ]);
        const rotMeta = await probeAndValidateVideo(rotatedSrc);
        assert.equal(rotMeta.rotation, 270);
        assert.equal(rotMeta.displayWidth, 720);
        assert.equal(rotMeta.displayHeight, 1280);
        assert.equal(canFastPathVideo(rotMeta, 720), true);

        const rotOut = path.join(dir, 'fast_rot_720.mp4');
        await remuxWebVideoRendition(rotatedSrc, rotOut, rotMeta);
        const rotAfterProbe = await ffprobeJson(rotOut);
        assert.equal(findLocationMetadata(rotAfterProbe).hasLocation, false);
        const rotAfterMeta = await probeAndValidateVideo(rotOut);
        assert.equal(rotAfterMeta.rotation, 270);
        assert.equal(rotAfterMeta.displayWidth, 720);
        assert.equal(rotAfterMeta.displayHeight, 1280);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('LIVE FFmpeg + MP4 Box-Walker: accepts clean MP4 and rejects GPS/ISO6709/uuid boxes', async (t) => {
    if (!(await hasFfmpeg())) {
        t.skip('ffmpeg/ffprobe not installed');
        return;
    }

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-ff-box-'));
    try {
        const cleanMp4 = path.join(dir, 'clean.mp4');
        await execFileAsync('ffmpeg', [
            '-y',
            '-f',
            'lavfi',
            '-i',
            'testsrc=size=320x240:rate=25:duration=1',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-map_metadata',
            '-1',
            '-fflags',
            '+bitexact',
            cleanMp4,
        ]);

        const cleanCheck = await inspectMp4LocationBoxes(cleanMp4);
        assert.equal(
            cleanCheck.safeToSkipRemux,
            true,
            `Expected clean MP4 to pass box-walker, got: ${cleanCheck.reason}`,
        );

        const gpsMp4 = path.join(dir, 'dirty_gps.mp4');
        await execFileAsync('ffmpeg', [
            '-y',
            '-i',
            cleanMp4,
            '-c',
            'copy',
            '-metadata',
            'location=+55.7558+037.6173/',
            gpsMp4,
        ]);
        const gpsCheck = await inspectMp4LocationBoxes(gpsMp4);
        assert.equal(gpsCheck.safeToSkipRemux, false);

        // Append a synthetic top-level uuid (XMP) box to clean MP4 -> must fail-closed
        const cleanBytes = await fs.readFile(cleanMp4);
        const uuidPayload = Buffer.from(
            '0123456789abcdef<xmp>gps</xmp>',
            'utf8',
        );
        const uuidHeader = Buffer.alloc(8);
        uuidHeader.writeUInt32BE(8 + uuidPayload.length, 0);
        uuidHeader.write('uuid', 4, 'latin1');
        const uuidMp4 = path.join(dir, 'with_uuid.mp4');
        await fs.writeFile(
            uuidMp4,
            Buffer.concat([cleanBytes, uuidHeader, uuidPayload]),
        );
        const uuidCheck = await inspectMp4LocationBoxes(uuidMp4);
        assert.equal(uuidCheck.safeToSkipRemux, false);
        assert.match(uuidCheck.reason, /uuid/i);

        // Clean default FFmpeg MP4 (with standard udta > meta > hdlr(mdir) + ilst > ©too)
        // must STILL pass box-walker cleanly
        const defaultCleanMp4 = path.join(dir, 'default_clean.mp4');
        await execFileAsync('ffmpeg', [
            '-y',
            '-f',
            'lavfi',
            '-i',
            'testsrc=size=160x120:rate=25:duration=1',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            defaultCleanMp4,
        ]);
        const defaultCleanCheck =
            await inspectMp4LocationBoxes(defaultCleanMp4);
        assert.equal(
            defaultCleanCheck.safeToSkipRemux,
            true,
            `Expected default clean FFmpeg MP4 to pass box-walker, got: ${defaultCleanCheck.reason}`,
        );
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

function makeBox(type, payload = Buffer.alloc(0)) {
    const hdr = Buffer.alloc(8);
    hdr.writeUInt32BE(8 + payload.length, 0);
    hdr.write(type, 4, 'latin1');
    return Buffer.concat([hdr, payload]);
}

function makeSelfContainedDref() {
    const urlEntry = Buffer.alloc(12);
    urlEntry.writeUInt32BE(12, 0);
    urlEntry.write('url ', 4, 'latin1');
    urlEntry[11] = 1; // self-contained flag
    const drefPayload = Buffer.alloc(8);
    drefPayload.writeUInt32BE(1, 4); // entry_count = 1
    return makeBox('dref', Buffer.concat([drefPayload, urlEntry]));
}

function makeVideHdlr() {
    const payload = Buffer.alloc(16);
    payload.write('vide', 8, 'latin1');
    return makeBox('hdlr', payload);
}

function makeMinimalCleanMp4({
    extraTopBoxes = [],
    extraMoovBoxes = [],
    extraEdtsBoxes = [],
    extraDinfBoxes = [],
    extraStblBoxes = [],
    customDref = null,
    extraMoofBoxes = [],
} = {}) {
    const ftyp = makeBox('ftyp', Buffer.from('isom\0\0\x02\0isom', 'latin1'));
    const edts = makeBox(
        'edts',
        Buffer.concat([makeBox('elst'), ...extraEdtsBoxes]),
    );
    const dinf = makeBox(
        'dinf',
        Buffer.concat([
            customDref || makeSelfContainedDref(),
            ...extraDinfBoxes,
        ]),
    );
    const stbl = makeBox(
        'stbl',
        Buffer.concat([makeBox('stsd'), makeBox('stts'), ...extraStblBoxes]),
    );
    const minf = makeBox('minf', Buffer.concat([makeBox('vmhd'), dinf, stbl]));
    const mdia = makeBox(
        'mdia',
        Buffer.concat([makeBox('mdhd'), makeVideHdlr(), minf]),
    );
    const trak = makeBox('trak', Buffer.concat([makeBox('tkhd'), edts, mdia]));
    const moov = makeBox(
        'moov',
        Buffer.concat([makeBox('mvhd'), trak, ...extraMoovBoxes]),
    );
    const mdat = makeBox('mdat', Buffer.alloc(16, 0x11));
    const parts = [ftyp, moov, mdat, ...extraTopBoxes];
    if (extraMoofBoxes.length > 0) {
        const traf = makeBox(
            'traf',
            Buffer.concat([makeBox('tfhd'), ...extraMoofBoxes]),
        );
        parts.push(makeBox('moof', Buffer.concat([makeBox('mfhd'), traf])));
    }
    return Buffer.concat(parts);
}

test('inspectMp4LocationBoxes blocks ALL 7 adversarial GPS/XMP/uuid bypass cases (Finding #1)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-adv-box-'));
    try {
        const writeAndCheck = async (name, buf) => {
            const p = path.join(dir, name);
            await fs.writeFile(p, buf);
            return inspectMp4LocationBoxes(p);
        };

        // Baseline minimal clean MP4 with zero-filled free box passes
        const zeroFree = makeBox('free', Buffer.alloc(32, 0));
        const clean = await writeAndCheck(
            'clean.mp4',
            makeMinimalCleanMp4({ extraTopBoxes: [zeroFree] }),
        );
        assert.equal(clean.safeToSkipRemux, true, clean.reason);

        const uuidBox = makeBox(
            'uuid',
            Buffer.from('0123456789abcdefXMP', 'utf8'),
        );

        // 1. moov > trak > edts > uuid
        const c1 = await writeAndCheck(
            'edts_uuid.mp4',
            makeMinimalCleanMp4({ extraEdtsBoxes: [uuidBox] }),
        );
        assert.equal(c1.safeToSkipRemux, false);

        // 2. moof > traf > uuid
        const c2 = await writeAndCheck(
            'traf_uuid.mp4',
            makeMinimalCleanMp4({ extraMoofBoxes: [uuidBox] }),
        );
        assert.equal(c2.safeToSkipRemux, false);

        // 3a. moov > trak > mdia > minf > dinf > GPSX
        const c3a = await writeAndCheck(
            'dinf_gpsx.mp4',
            makeMinimalCleanMp4({
                extraDinfBoxes: [makeBox('GPSX', Buffer.from('55.75,37.61'))],
            }),
        );
        assert.equal(c3a.safeToSkipRemux, false);

        // 3b. dinf > dref with entryCount = 0
        const emptyDref = makeBox('dref', Buffer.alloc(8, 0));
        const c3b = await writeAndCheck(
            'dref_zero.mp4',
            makeMinimalCleanMp4({ customDref: emptyDref }),
        );
        assert.equal(c3b.safeToSkipRemux, false);

        // 3c. dinf > dref with trailing unparsed bytes
        const urlEntry = Buffer.alloc(12);
        urlEntry.writeUInt32BE(12, 0);
        urlEntry.write('url ', 4, 'latin1');
        urlEntry[11] = 1;
        const drefHdr = Buffer.alloc(8);
        drefHdr.writeUInt32BE(1, 4);
        const trailingDref = makeBox(
            'dref',
            Buffer.concat([drefHdr, urlEntry, Buffer.from('GPS+55.75+37.61')]),
        );
        const c3c = await writeAndCheck(
            'dref_trailing.mp4',
            makeMinimalCleanMp4({ customDref: trailingDref }),
        );
        assert.equal(c3c.safeToSkipRemux, false);

        // 4. moov > trak > mdia > minf > stbl > uuid
        const c4 = await writeAndCheck(
            'stbl_uuid.mp4',
            makeMinimalCleanMp4({ extraStblBoxes: [uuidBox] }),
        );
        assert.equal(c4.safeToSkipRemux, false);

        // 5a. free/skip box with non-zero telemetry bytes
        const dirtyFree = makeBox(
            'free',
            Buffer.from('GPS +55.7558+037.6173/ Exif XMP', 'utf8'),
        );
        const c5a = await writeAndCheck(
            'dirty_free.mp4',
            makeMinimalCleanMp4({ extraTopBoxes: [dirtyFree] }),
        );
        assert.equal(c5a.safeToSkipRemux, false);

        // 5b. oversized zero-filled free box (> 64 KiB)
        const hugeFree = makeBox('free', Buffer.alloc(65 * 1024, 0));
        const c5b = await writeAndCheck(
            'huge_free.mp4',
            makeMinimalCleanMp4({ extraTopBoxes: [hugeFree] }),
        );
        assert.equal(c5b.safeToSkipRemux, false);

        // 6. moov > udta > ©cmt with 2-digit longitude ISO 6709
        const cmt2Digit = makeBox(
            'udta',
            makeBox('\xa9cmt', Buffer.from('+55.7558+37.6173/', 'latin1')),
        );
        const c6 = await writeAndCheck(
            'udta_2digit.mp4',
            makeMinimalCleanMp4({ extraMoovBoxes: [cmt2Digit] }),
        );
        assert.equal(c6.safeToSkipRemux, false);

        // Also check findLocationMetadata catches 2-digit longitude & DMS without false-positiving on ISO dates
        assert.equal(
            findLocationMetadata(
                makeProbe({
                    formatTags: { comment: '+55.7558+37.6173/' },
                }),
            ).hasLocation,
            true,
        );
        assert.equal(
            findLocationMetadata(
                makeProbe({
                    formatTags: { comment: '+554520+0373702/' },
                }),
            ).hasLocation,
            true,
        );
        assert.equal(
            findLocationMetadata(
                makeProbe({
                    formatTags: { creation_time: '2025-12-27T10:20:30+03:00' },
                }),
            ).hasLocation,
            false,
        );

        // 7. moov > udta > ©cmt with UTF-16BE coordinates
        const utf16Str = '+55.7558+037.6173/';
        const utf16Be = Buffer.alloc(utf16Str.length * 2);
        for (let i = 0; i < utf16Str.length; i += 1) {
            utf16Be.writeUInt16BE(utf16Str.charCodeAt(i), i * 2);
        }
        const cmtUtf16 = makeBox('udta', makeBox('\xa9cmt', utf16Be));
        const c7 = await writeAndCheck(
            'udta_utf16be.mp4',
            makeMinimalCleanMp4({ extraMoovBoxes: [cmtUtf16] }),
        );
        assert.equal(c7.safeToSkipRemux, false);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('LIVE FFmpeg: stripVideoOriginalMetadata succeeds on real .MOV (H.264+AAC, H.264+PCM, H.264+ALAC) and .M4V (H.264+AAC) with GPS metadata and passes fail-closed box-walker + ffprobe', async (t) => {
    if (!(await hasFfmpeg())) {
        t.skip('ffmpeg/ffprobe not installed');
        return;
    }

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-ff-mov-m4v-'));
    try {
        const cases = [
            {
                label: 'MOV H.264+AAC',
                inName: 'iphone_aac.mov',
                outName: 'iphone_aac_clean.mov',
                encodeArgs: [
                    '-c:v',
                    'libx264',
                    '-pix_fmt',
                    'yuv420p',
                    '-c:a',
                    'aac',
                    '-b:a',
                    '128k',
                ],
                expectedAudio: 'aac',
            },
            {
                label: 'MOV H.264+PCM',
                inName: 'iphone_pcm.mov',
                outName: 'iphone_pcm_clean.mov',
                encodeArgs: [
                    '-c:v',
                    'libx264',
                    '-pix_fmt',
                    'yuv420p',
                    '-c:a',
                    'pcm_s16le',
                ],
                expectedAudio: 'pcm_s16le',
            },
            {
                label: 'MOV H.264+ALAC',
                inName: 'iphone_alac.mov',
                outName: 'iphone_alac_clean.mov',
                encodeArgs: [
                    '-c:v',
                    'libx264',
                    '-pix_fmt',
                    'yuv420p',
                    '-c:a',
                    'alac',
                ],
                expectedAudio: 'alac',
            },
            {
                label: 'M4V H.264+AAC',
                inName: 'clip.m4v',
                outName: 'clip_clean.m4v',
                encodeArgs: [
                    '-c:v',
                    'libx264',
                    '-pix_fmt',
                    'yuv420p',
                    '-c:a',
                    'aac',
                    '-b:a',
                    '128k',
                ],
                expectedAudio: 'aac',
            },
        ];

        for (const tc of cases) {
            const srcPath = path.join(dir, tc.inName);
            const outPath = path.join(dir, tc.outName);
            await execFileAsync('ffmpeg', [
                '-y',
                '-f',
                'lavfi',
                '-i',
                'testsrc=size=320x240:rate=24:duration=1',
                '-f',
                'lavfi',
                '-i',
                'sine=frequency=440:sample_rate=48000:duration=1',
                ...tc.encodeArgs,
                '-metadata',
                'location=+55.7558+037.6173/',
                '-metadata',
                'com.apple.quicktime.location.ISO6709=+55.7558+037.6173/',
                srcPath,
            ]);

            const meta = await probeAndValidateVideo(srcPath);
            assert.equal(
                meta.hasLocationMetadata,
                true,
                `${tc.label}: input fixture must carry GPS metadata`,
            );

            await stripVideoOriginalMetadata(srcPath, outPath, meta);

            const boxCheck = await inspectMp4LocationBoxes(outPath);
            assert.equal(
                boxCheck.safeToSkipRemux,
                true,
                `${tc.label}: cleaned output must pass box-walker, got: ${boxCheck.reason}`,
            );
            const afterProbe = await ffprobeJson(outPath, { demuxer: 'mov' });
            const loc = findLocationMetadata(afterProbe);
            assert.equal(
                loc.hasLocation,
                false,
                `${tc.label}: cleaned output must have zero GPS metadata`,
            );
            const afterMeta = await probeAndValidateVideo(outPath);
            assert.equal(afterMeta.videoCodec, 'h264');
            assert.equal(afterMeta.audioCodec, tc.expectedAudio);
        }
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('inspectMp4LocationBoxes strictly scopes QuickTime minf->hdlr, wave null terminator, and Apple iPod stsd uuid (fail-closed on abuses)', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-qt-strict-'));
    try {
        const writeAndCheck = async (name, buf) => {
            const p = path.join(dir, name);
            await fs.writeFile(p, buf);
            return inspectMp4LocationBoxes(p);
        };

        const makeWithStsdAndMinf = ({
            extraMinfBoxes = [],
            stsdEntryType = 'avc1',
            stsdIsAudio = false,
            stsdChildren = [],
        }) => {
            const ftyp = makeBox(
                'ftyp',
                Buffer.from('qt  \0\0\0\0qt  ', 'latin1'),
            );
            const entryPrefix = Buffer.alloc(stsdIsAudio ? 28 : 78, 0);
            const entry = makeBox(
                stsdEntryType,
                Buffer.concat([entryPrefix, ...stsdChildren]),
            );
            const stsdHdr = Buffer.alloc(8, 0);
            stsdHdr.writeUInt32BE(1, 4);
            const stsd = makeBox('stsd', Buffer.concat([stsdHdr, entry]));
            const stbl = makeBox(
                'stbl',
                Buffer.concat([stsd, makeBox('stts')]),
            );
            const dinf = makeBox('dinf', makeSelfContainedDref());
            const minf = makeBox(
                'minf',
                Buffer.concat([
                    makeBox(stsdIsAudio ? 'smhd' : 'vmhd'),
                    ...extraMinfBoxes,
                    dinf,
                    stbl,
                ]),
            );
            const hdlrPayload = Buffer.alloc(16, 0);
            hdlrPayload.write(stsdIsAudio ? 'soun' : 'vide', 8, 'latin1');
            const mdia = makeBox(
                'mdia',
                Buffer.concat([
                    makeBox('mdhd'),
                    makeBox('hdlr', hdlrPayload),
                    minf,
                ]),
            );
            const trak = makeBox(
                'trak',
                Buffer.concat([makeBox('tkhd'), mdia]),
            );
            const moov = makeBox(
                'moov',
                Buffer.concat([makeBox('mvhd'), trak]),
            );
            const mdat = makeBox('mdat', Buffer.alloc(16, 0));
            return Buffer.concat([ftyp, moov, mdat]);
        };

        // 1. Valid Apple iPod 28-byte UUID inside avc1 passes
        const ipodUuidPayload = Buffer.concat([
            Buffer.from('6b6840f25f244fc5ba39a51bcf0323f3', 'hex'),
            Buffer.alloc(4, 0),
        ]);
        const ipodOk = await writeAndCheck(
            'ipod_ok.m4v',
            makeWithStsdAndMinf({
                stsdEntryType: 'avc1',
                stsdChildren: [makeBox('uuid', ipodUuidPayload)],
            }),
        );
        assert.equal(ipodOk.safeToSkipRemux, true, ipodOk.reason);

        // 2. Non-iPod 28-byte UUID inside avc1 MUST STILL BE REJECTED
        const otherUuidPayload = Buffer.concat([
            Buffer.from('00112233445566778899aabbccddeeff', 'hex'),
            Buffer.alloc(4, 0),
        ]);
        const nonIpodRes = await writeAndCheck(
            'non_ipod_uuid.m4v',
            makeWithStsdAndMinf({
                stsdEntryType: 'avc1',
                stsdChildren: [makeBox('uuid', otherUuidPayload)],
            }),
        );
        assert.equal(nonIpodRes.safeToSkipRemux, false);
        assert.match(nonIpodRes.reason, /Forbidden atom "uuid"/);

        // 3. Apple iPod UUID with non-zero trailing bytes or extra payload MUST BE REJECTED
        const ipodDirtyTrailing = Buffer.concat([
            Buffer.from('6b6840f25f244fc5ba39a51bcf0323f3', 'hex'),
            Buffer.from([0, 0, 0, 1]),
        ]);
        const dirtyTrailRes = await writeAndCheck(
            'ipod_dirty_trail.m4v',
            makeWithStsdAndMinf({
                stsdEntryType: 'avc1',
                stsdChildren: [makeBox('uuid', ipodDirtyTrailing)],
            }),
        );
        assert.equal(dirtyTrailRes.safeToSkipRemux, false);

        const ipodOversized = Buffer.concat([
            ipodUuidPayload,
            Buffer.from('GPS!', 'latin1'),
        ]);
        const oversizedUuidRes = await writeAndCheck(
            'ipod_oversized.m4v',
            makeWithStsdAndMinf({
                stsdEntryType: 'avc1',
                stsdChildren: [makeBox('uuid', ipodOversized)],
            }),
        );
        assert.equal(oversizedUuidRes.safeToSkipRemux, false);

        // 4. Apple iPod UUID inside hvc1 or mp4a MUST BE REJECTED
        const ipodInHvc1 = await writeAndCheck(
            'ipod_hvc1.m4v',
            makeWithStsdAndMinf({
                stsdEntryType: 'hvc1',
                stsdChildren: [makeBox('uuid', ipodUuidPayload)],
            }),
        );
        assert.equal(ipodInHvc1.safeToSkipRemux, false);

        // 5. Wave 8-byte null terminator allowed ONLY at end of audio wave, NOT outside wave
        const nullTerm = makeBox('\x00\x00\x00\x00', Buffer.alloc(0));
        const waveOk = await writeAndCheck(
            'wave_ok.mov',
            makeWithStsdAndMinf({
                stsdEntryType: 'mp4a',
                stsdIsAudio: true,
                stsdChildren: [
                    makeBox(
                        'wave',
                        Buffer.concat([
                            makeBox('frma', Buffer.from('mp4a', 'latin1')),
                            nullTerm,
                        ]),
                    ),
                ],
            }),
        );
        assert.equal(waveOk.safeToSkipRemux, true, waveOk.reason);

        const nullOutsideWave = await writeAndCheck(
            'null_outside_wave.mov',
            makeWithStsdAndMinf({
                stsdEntryType: 'mp4a',
                stsdIsAudio: true,
                stsdChildren: [nullTerm],
            }),
        );
        assert.equal(nullOutsideWave.safeToSkipRemux, false);

        // 6. minf -> hdlr allows benign QuickTime DataHandler and rejects GPS text / bad subtype / >256 bytes
        const makeMinfHdlr = (comp, sub, name = '\x0bDataHandler') =>
            makeBox(
                'hdlr',
                Buffer.concat([
                    Buffer.alloc(4, 0),
                    Buffer.from(comp, 'latin1'),
                    Buffer.from(sub, 'latin1'),
                    Buffer.alloc(12, 0),
                    Buffer.from(name, 'latin1'),
                ]),
            );

        const benignHdlr = await writeAndCheck(
            'minf_hdlr_ok.mov',
            makeWithStsdAndMinf({
                extraMinfBoxes: [makeMinfHdlr('dhlr', 'url ')],
            }),
        );
        assert.equal(benignHdlr.safeToSkipRemux, true, benignHdlr.reason);

        const gpsHdlr = await writeAndCheck(
            'minf_hdlr_gps.mov',
            makeWithStsdAndMinf({
                extraMinfBoxes: [
                    makeMinfHdlr('dhlr', 'url ', '+55.7558+037.6173/'),
                ],
            }),
        );
        assert.equal(gpsHdlr.safeToSkipRemux, false);

        const badSubHdlr = await writeAndCheck(
            'minf_hdlr_bad_sub.mov',
            makeWithStsdAndMinf({
                extraMinfBoxes: [makeMinfHdlr('dhlr', 'meta')],
            }),
        );
        assert.equal(badSubHdlr.safeToSkipRemux, false);

        const bigHdlr = await writeAndCheck(
            'minf_hdlr_oversized.mov',
            makeWithStsdAndMinf({
                extraMinfBoxes: [makeMinfHdlr('dhlr', 'url ', 'A'.repeat(240))],
            }),
        );
        assert.equal(bigHdlr.safeToSkipRemux, false);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('IMPORTANT #3 (LIVE FFmpeg): audio re-encode headroom expands -fs cap and hitting -fs ceiling deletes truncated output and throws', async (t) => {
    // 1. Unit check: 1h low-bitrate H.264 + Opus (126 MB) adds 3600 * 24_000 = 86.4 MB audio headroom
    const opus1hMeta = validateProbeResult(
        makeProbe({
            duration: '3600',
            audioCodec: 'opus',
            audioChannels: 2,
            videoBitrate: '250000',
        }),
    );
    const inputSize = 126_000_000;
    const fastOpus = buildFastPathRemuxArgs('/in.mkv', '/out.mp4', opus1hMeta, {
        fileSizeBytes: inputSize,
    });
    assert.equal(fastOpus.audioCopied, false);
    const fsIdx = fastOpus.args.indexOf('-fs');
    assert.ok(fsIdx > 0);
    const expectedCap = Math.ceil(inputSize * 1.25) + 3600 * 24_000;
    assert.equal(Number(fastOpus.args[fsIdx + 1]), expectedCap);
    assert.equal(
        computeRemuxOutputByteCap(inputSize, {
            audioReencodeDurationSec: 3600,
        }),
        expectedCap,
    );

    // Pure AAC audio copy keeps exact 1.25x without extra audio headroom
    const aac1hMeta = validateProbeResult(
        makeProbe({ duration: '3600', audioCodec: 'aac' }),
    );
    const fastAac = buildFastPathRemuxArgs('/in.mp4', '/out.mp4', aac1hMeta, {
        fileSizeBytes: inputSize,
    });
    assert.equal(fastAac.audioCopied, true);
    assert.equal(
        Number(fastAac.args[fastAac.args.indexOf('-fs') + 1]),
        Math.ceil(inputSize * 1.25),
    );

    // 2. LIVE FFmpeg: forcing a tight -fs ceiling triggers truncation guard, throws, and deletes output!
    if (!(await hasFfmpeg())) {
        t.skip('ffmpeg/ffprobe not installed');
        return;
    }

    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'test-ff-fscap-'));
    try {
        // Generate a noisy 3s ~300+ KB H.264+AAC MP4 so a 100 KB -fs cap is guaranteed to truncate it
        const srcMp4 = path.join(dir, 'big.mp4');
        await execFileAsync('ffmpeg', [
            '-y',
            '-f',
            'lavfi',
            '-i',
            'testsrc2=size=640x360:rate=30:duration=3',
            '-f',
            'lavfi',
            '-i',
            'sine=frequency=440:sample_rate=48000:duration=3',
            '-c:v',
            'libx264',
            '-pix_fmt',
            'yuv420p',
            '-b:v',
            '1200k',
            '-c:a',
            'aac',
            '-b:a',
            '128k',
            srcMp4,
        ]);
        const srcStat = await fs.stat(srcMp4);
        assert.ok(
            srcStat.size > 200_000,
            `Expected fixture > 200 KB, got ${srcStat.size}`,
        );
        const meta = await probeAndValidateVideo(srcMp4);
        const tightCap = 120_000;

        // A) stripVideoOriginalMetadata rejects and deletes truncated output
        const stripOut = path.join(dir, 'strip_trunc.mp4');
        await assert.rejects(
            () =>
                stripVideoOriginalMetadata(srcMp4, stripOut, meta, {
                    maxOutputBytes: tightCap,
                }),
            /hit -fs output size ceiling/i,
        );
        await assert.rejects(() => fs.stat(stripOut));

        // B) remuxNormalizedContainer rejects and deletes truncated output
        const normOut = path.join(dir, 'norm_trunc.mp4');
        await assert.rejects(
            () =>
                remuxNormalizedContainer(srcMp4, normOut, meta, {
                    maxOutputBytes: tightCap,
                }),
            /hit -fs output size ceiling/i,
        );
        await assert.rejects(() => fs.stat(normOut));

        // C) remuxWebVideoRendition rejects and deletes truncated output
        const webOut = path.join(dir, 'web_trunc.mp4');
        await assert.rejects(
            () =>
                remuxWebVideoRendition(srcMp4, webOut, meta, {
                    maxOutputBytes: tightCap,
                }),
            /hit -fs output size ceiling/i,
        );
        await assert.rejects(() => fs.stat(webOut));
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});
