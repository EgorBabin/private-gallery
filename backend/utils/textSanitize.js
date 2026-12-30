function isBidiFormatCode(code) {
    return (
        code === 0x061c ||
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
    );
}

/**
 * Strips C0/C1 control characters (0x00-0x1F, 0x7F-0x9F) and Unicode BiDi
 * override/format characters (U+061C, U+200E-U+200F, U+202A-U+202E,
 * U+2066-U+2069). Tab/LF/CR are normalized to spaces so multi-line input
 * does not glue adjacent words together.
 */
export function stripControlAndBidi(str) {
    const raw = String(str ?? '');
    let cleaned = '';
    for (let i = 0; i < raw.length; i += 1) {
        const code = raw.charCodeAt(i);
        if (isBidiFormatCode(code)) {
            continue;
        }
        if (code === 0x09 || code === 0x0a || code === 0x0d) {
            cleaned += ' ';
            continue;
        }
        if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
            continue;
        }
        cleaned += raw[i];
    }
    return cleaned;
}

/**
 * Truncates a string by Unicode code points so surrogate-pair emojis are
 * never split in half.
 */
export function truncateCodePoints(str, maxCodePoints) {
    const raw = String(str ?? '');
    const limit = Number(maxCodePoints);
    if (!Number.isFinite(limit) || limit <= 0) {
        return '';
    }
    const maxLen = Math.floor(limit);
    if (raw.length <= maxLen) {
        return raw;
    }
    return Array.from(raw).slice(0, maxLen).join('');
}
