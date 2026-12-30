import sharp from 'sharp';
import {
    COLLAGE_BG_HEX,
    COLLAGE_GAP_PX,
    COLLAGE_HEIGHT,
    COLLAGE_LAYOUTS,
    COLLAGE_MAX_ITEMS,
    COLLAGE_MIN_ITEMS,
    COLLAGE_RADIUS_PX,
    COLLAGE_WIDTH,
    computeCollageCells,
} from './collageLayout.js';

sharp.concurrency(1);
sharp.cache(false);

export const COLLAGE_MAX_SOURCE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const COLLAGE_LIMIT_INPUT_PIXELS = 16_000_000;
const COLLAGE_WEBP_OPTIONS = Object.freeze({ quality: 84, effort: 4 });

function parseHexColorToRgba(hex) {
    const clean = String(hex || '').replace(/^#/, '');
    if (!/^[0-9a-f]{6}$/i.test(clean)) {
        return { r: 13, g: 19, b: 28, alpha: 1 };
    }
    return {
        r: Number.parseInt(clean.slice(0, 2), 16),
        g: Number.parseInt(clean.slice(2, 4), 16),
        b: Number.parseInt(clean.slice(4, 6), 16),
        alpha: 1,
    };
}

function buildRoundedRectMaskSvg(width, height, radius) {
    const clampedRadius = Math.max(
        0,
        Math.min(Math.round(radius), Math.floor(Math.min(width, height) / 2)),
    );
    return Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect x="0" y="0" width="${width}" height="${height}" rx="${clampedRadius}" ry="${clampedRadius}" fill="#ffffff"/></svg>`,
    );
}

/**
 * 1-vCPU / low-RAM композитор обложки-коллажа (800×600 WebP без EXIF/XMP/ICC).
 * Тайлы декодируются и масштабируются строго последовательно.
 */
export async function generateCoverCollageBuffer({
    imageBuffers,
    layout = 'auto',
    gap = 'thin',
    radius = 'soft',
    background = 'dark',
    maxSourceBytes = COLLAGE_MAX_SOURCE_BYTES,
} = {}) {
    if (!Array.isArray(imageBuffers)) {
        throw new Error('imageBuffers must be an array');
    }
    if (
        imageBuffers.length < COLLAGE_MIN_ITEMS ||
        imageBuffers.length > COLLAGE_MAX_ITEMS
    ) {
        throw new Error(
            `Collage requires between ${COLLAGE_MIN_ITEMS} and ${COLLAGE_MAX_ITEMS} images`,
        );
    }

    const resolvedLayout = COLLAGE_LAYOUTS.includes(layout) ? layout : 'auto';
    const resolvedGap = Object.prototype.hasOwnProperty.call(
        COLLAGE_GAP_PX,
        gap,
    )
        ? gap
        : 'thin';
    const resolvedRadius = Object.prototype.hasOwnProperty.call(
        COLLAGE_RADIUS_PX,
        radius,
    )
        ? radius
        : 'soft';
    const resolvedBackground = Object.prototype.hasOwnProperty.call(
        COLLAGE_BG_HEX,
        background,
    )
        ? background
        : 'dark';

    const maxBytes =
        Number.isSafeInteger(Number(maxSourceBytes)) &&
        Number(maxSourceBytes) > 0
            ? Number(maxSourceBytes)
            : COLLAGE_MAX_SOURCE_BYTES;

    for (let i = 0; i < imageBuffers.length; i += 1) {
        const buf = imageBuffers[i];
        if (!Buffer.isBuffer(buf) || buf.length === 0) {
            throw new Error(`Collage source image at index ${i} is empty`);
        }
        if (buf.length > maxBytes) {
            throw new Error(
                `Collage source image at index ${i} exceeds maximum allowed size (${maxBytes} bytes)`,
            );
        }
    }

    const cells = computeCollageCells({
        count: imageBuffers.length,
        width: COLLAGE_WIDTH,
        height: COLLAGE_HEIGHT,
        layout: resolvedLayout,
        gap: resolvedGap,
    });

    if (cells.length !== imageBuffers.length) {
        throw new Error('Failed to compute collage layout cells');
    }

    const gapPx = COLLAGE_GAP_PX[resolvedGap];
    const radiusPx = COLLAGE_RADIUS_PX[resolvedRadius];
    const effectiveRadiusPx = gapPx > 0 && radiusPx > 0 ? radiusPx : 0;

    // Строго последовательно (1 vCPU / минимальный пик RAM)
    const layers = [];
    for (let i = 0; i < cells.length; i += 1) {
        const cell = cells[i];
        const resized = await sharp(imageBuffers[i], {
            failOn: 'truncated',
            limitInputPixels: COLLAGE_LIMIT_INPUT_PIXELS,
        })
            .rotate()
            .resize(cell.width, cell.height, {
                fit: 'cover',
                position: 'attention',
            })
            .toColourspace('srgb')
            .ensureAlpha()
            .raw()
            .toBuffer({ resolveWithObject: true });

        let tileBuffer = resized.data;
        let tileInfo = resized.info;

        if (effectiveRadiusPx > 0) {
            const maskSvg = buildRoundedRectMaskSvg(
                tileInfo.width,
                tileInfo.height,
                effectiveRadiusPx,
            );
            const masked = await sharp(tileBuffer, {
                raw: {
                    width: tileInfo.width,
                    height: tileInfo.height,
                    channels: tileInfo.channels,
                },
            })
                .composite([{ input: maskSvg, blend: 'dest-in' }])
                .raw()
                .toBuffer({ resolveWithObject: true });
            tileBuffer = masked.data;
            tileInfo = masked.info;
        }

        layers.push({
            input: tileBuffer,
            raw: {
                width: tileInfo.width,
                height: tileInfo.height,
                channels: tileInfo.channels,
            },
            left: cell.x,
            top: cell.y,
        });
    }

    const bgRgba = parseHexColorToRgba(COLLAGE_BG_HEX[resolvedBackground]);
    const output = await sharp({
        create: {
            width: COLLAGE_WIDTH,
            height: COLLAGE_HEIGHT,
            channels: 4,
            background: bgRgba,
        },
    })
        .composite(layers)
        .webp(COLLAGE_WEBP_OPTIONS)
        .toBuffer();

    if (!output || output.length === 0) {
        throw new Error('Failed to encode cover collage WebP');
    }

    return output;
}
