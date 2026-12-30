export const COLLAGE_WIDTH = 800;
export const COLLAGE_HEIGHT = 600;
export const COLLAGE_MIN_ITEMS = 2;
export const COLLAGE_MAX_ITEMS = 10;

export const COLLAGE_LAYOUTS = Object.freeze([
    'auto',
    'hero',
    'mosaic',
    'strips',
]);

export const COLLAGE_GAP_PX = Object.freeze({
    none: 0,
    thin: 6,
    wide: 12,
});

export const COLLAGE_RADIUS_PX = Object.freeze({
    none: 0,
    soft: 10,
});

export const COLLAGE_BG_HEX = Object.freeze({
    dark: '#0d131c',
    slate: '#1e2b3f',
    light: '#f1f5f9',
});

function splitAxis(start, totalSize, weights, gapPx) {
    const count = weights.length;
    if (count === 0) {
        return [];
    }
    if (count === 1) {
        return [{ pos: start, size: totalSize }];
    }

    const totalGap = gapPx * (count - 1);
    const avail = totalSize - totalGap;
    const sumW = weights.reduce((acc, w) => acc + w, 0);
    const segments = [];
    let cursor = start;
    let cumW = 0;
    let prevAllocated = 0;

    for (let i = 0; i < count; i += 1) {
        cumW += weights[i];
        const nextAllocated =
            i === count - 1 ? avail : Math.round((avail * cumW) / sumW);
        const size =
            i === count - 1
                ? start + totalSize - cursor
                : Math.max(1, nextAllocated - prevAllocated);
        segments.push({ pos: cursor, size });
        cursor += size + gapPx;
        prevAllocated = nextAllocated;
    }

    return segments;
}

function splitCols(rect, weights, gapPx) {
    return splitAxis(rect.x, rect.width, weights, gapPx).map(
        ({ pos, size }) => ({
            x: pos,
            y: rect.y,
            width: size,
            height: rect.height,
        }),
    );
}

function splitRows(rect, weights, gapPx) {
    return splitAxis(rect.y, rect.height, weights, gapPx).map(
        ({ pos, size }) => ({
            x: rect.x,
            y: pos,
            width: rect.width,
            height: size,
        }),
    );
}

function equalWeights(n) {
    return Array.from({ length: n }, () => 1);
}

function splitRowGrid(rect, rowWeights, colWeightsPerRow, gapPx) {
    const rows = splitRows(rect, rowWeights, gapPx);
    const cells = [];
    for (let i = 0; i < rows.length; i += 1) {
        cells.push(...splitCols(rows[i], colWeightsPerRow[i], gapPx));
    }
    return cells;
}

function split2x2(rect, gapPx) {
    return splitRowGrid(
        rect,
        [1, 1],
        [
            [1, 1],
            [1, 1],
        ],
        gapPx,
    );
}

function computeAutoCells(count, root, gapPx) {
    switch (count) {
        case 2:
            return splitCols(root, [0.5, 0.5], gapPx);
        case 3: {
            const [left, right] = splitCols(root, [0.58, 0.42], gapPx);
            return [left, ...splitRows(right, [1, 1], gapPx)];
        }
        case 4:
            return splitRowGrid(
                root,
                [1, 1],
                [equalWeights(2), equalWeights(2)],
                gapPx,
            );
        case 5:
            return splitRowGrid(
                root,
                [0.52, 0.48],
                [equalWeights(2), equalWeights(3)],
                gapPx,
            );
        case 6:
            return splitRowGrid(
                root,
                [1, 1],
                [equalWeights(3), equalWeights(3)],
                gapPx,
            );
        case 7:
            return splitRowGrid(
                root,
                [0.5, 0.5],
                [equalWeights(3), equalWeights(4)],
                gapPx,
            );
        case 8:
            return splitRowGrid(
                root,
                [1, 1],
                [equalWeights(4), equalWeights(4)],
                gapPx,
            );
        case 9:
            return splitRowGrid(
                root,
                [1, 1, 1],
                [equalWeights(3), equalWeights(3), equalWeights(3)],
                gapPx,
            );
        case 10:
            return splitRowGrid(
                root,
                [1, 1, 1],
                [equalWeights(3), equalWeights(4), equalWeights(3)],
                gapPx,
            );
        default:
            return [];
    }
}

function computeHeroCells(count, root, gapPx) {
    switch (count) {
        case 2:
            return splitCols(root, [0.64, 0.36], gapPx);
        case 3: {
            const [left, right] = splitCols(root, [0.6, 0.4], gapPx);
            return [left, ...splitRows(right, [1, 1], gapPx)];
        }
        case 4: {
            const [left, right] = splitCols(root, [0.56, 0.44], gapPx);
            return [left, ...splitRows(right, [1, 1, 1], gapPx)];
        }
        case 5: {
            const [left, right] = splitCols(root, [0.52, 0.48], gapPx);
            return [left, ...split2x2(right, gapPx)];
        }
        case 6: {
            const [top, bottom] = splitRows(root, [0.56, 0.44], gapPx);
            const [hero, side] = splitCols(top, [0.58, 0.42], gapPx);
            return [
                hero,
                ...splitRows(side, [1, 1], gapPx),
                ...splitCols(bottom, equalWeights(3), gapPx),
            ];
        }
        case 7: {
            const [top, bottom] = splitRows(root, [0.56, 0.44], gapPx);
            const [hero, side] = splitCols(top, [0.56, 0.44], gapPx);
            return [
                hero,
                ...splitRows(side, [1, 1], gapPx),
                ...splitCols(bottom, equalWeights(4), gapPx),
            ];
        }
        case 8: {
            const [top, bottom] = splitRows(root, [0.56, 0.44], gapPx);
            const [hero, side] = splitCols(top, [0.52, 0.48], gapPx);
            return [
                hero,
                ...split2x2(side, gapPx),
                ...splitCols(bottom, equalWeights(3), gapPx),
            ];
        }
        case 9: {
            const [top, bottom] = splitRows(root, [0.56, 0.44], gapPx);
            const [hero, side] = splitCols(top, [0.52, 0.48], gapPx);
            return [
                hero,
                ...split2x2(side, gapPx),
                ...splitCols(bottom, equalWeights(4), gapPx),
            ];
        }
        case 10: {
            const [top, bottom] = splitRows(root, [0.58, 0.42], gapPx);
            const [hero, side] = splitCols(top, [0.48, 0.52], gapPx);
            return [
                hero,
                ...split2x2(side, gapPx),
                ...splitCols(bottom, equalWeights(5), gapPx),
            ];
        }
        default:
            return [];
    }
}

function computeMosaicCells(count, root, gapPx) {
    switch (count) {
        case 2:
            return splitRows(root, [0.58, 0.42], gapPx);
        case 3:
            return splitRowGrid(root, [0.48, 0.52], [[0.55, 0.45], [1]], gapPx);
        case 4:
            return splitRowGrid(
                root,
                [0.52, 0.48],
                [[1], equalWeights(3)],
                gapPx,
            );
        case 5:
            return splitRowGrid(
                root,
                [0.52, 0.48],
                [
                    [0.44, 0.3, 0.26],
                    [0.38, 0.62],
                ],
                gapPx,
            );
        case 6:
            return splitRowGrid(
                root,
                [0.52, 0.48],
                [[0.6, 0.4], equalWeights(4)],
                gapPx,
            );
        case 7:
            return splitRowGrid(
                root,
                [1, 1, 1],
                [
                    [0.56, 0.44],
                    [0.36, 0.64],
                    [0.33, 0.34, 0.33],
                ],
                gapPx,
            );
        case 8:
            return splitRowGrid(
                root,
                [1, 1, 1],
                [
                    [0.44, 0.28, 0.28],
                    [0.38, 0.62],
                    [0.28, 0.44, 0.28],
                ],
                gapPx,
            );
        case 9:
            return splitRowGrid(
                root,
                [1, 1, 1],
                [
                    [0.58, 0.42],
                    [0.25, 0.25, 0.25, 0.25],
                    [0.3, 0.4, 0.3],
                ],
                gapPx,
            );
        case 10:
            return splitRowGrid(
                root,
                [1, 1, 1],
                [
                    [0.42, 0.3, 0.28],
                    [0.25, 0.25, 0.25, 0.25],
                    [0.28, 0.3, 0.42],
                ],
                gapPx,
            );
        default:
            return [];
    }
}

function computeStripsCells(count, root, gapPx) {
    if (count <= 5) {
        return splitCols(root, equalWeights(count), gapPx);
    }
    const topCount = Math.ceil(count / 2);
    const bottomCount = Math.floor(count / 2);
    return splitRowGrid(
        root,
        [1, 1],
        [equalWeights(topCount), equalWeights(bottomCount)],
        gapPx,
    );
}

/**
 * Вычисляет целочисленные прямоугольники ячеек коллажа внутри [0..width] × [0..height].
 * Внешние края тайлов прилегают вплотную к [0..width] / [0..height] (pad = 0),
 * а gapPx разделяет только соседние ячейки внутри холста без 1px щелей.
 */
export function computeCollageCells({
    count,
    width = COLLAGE_WIDTH,
    height = COLLAGE_HEIGHT,
    layout = 'auto',
    gap = 'thin',
} = {}) {
    const n = Number(count);
    if (
        !Number.isInteger(n) ||
        n < COLLAGE_MIN_ITEMS ||
        n > COLLAGE_MAX_ITEMS
    ) {
        return [];
    }

    const w = Math.round(Number(width));
    const h = Math.round(Number(height));
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
        return [];
    }

    const gapPx = Object.prototype.hasOwnProperty.call(COLLAGE_GAP_PX, gap)
        ? COLLAGE_GAP_PX[gap]
        : COLLAGE_GAP_PX.thin;
    const pad = 0;
    const innerWidth = w - pad * 2;
    const innerHeight = h - pad * 2;
    if (innerWidth <= 0 || innerHeight <= 0) {
        return [];
    }

    const root = { x: pad, y: pad, width: innerWidth, height: innerHeight };
    const resolvedLayout = COLLAGE_LAYOUTS.includes(layout) ? layout : 'auto';

    switch (resolvedLayout) {
        case 'hero':
            return computeHeroCells(n, root, gapPx);
        case 'mosaic':
            return computeMosaicCells(n, root, gapPx);
        case 'strips':
            return computeStripsCells(n, root, gapPx);
        case 'auto':
        default:
            return computeAutoCells(n, root, gapPx);
    }
}
