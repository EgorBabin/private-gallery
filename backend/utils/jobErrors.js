// Классификация ошибок фоновых задач photo-worker:
// - детерминированные ошибки валидации/безопасности/приватности (permanentInvalidMedia / privacyFailClosed)
//   не повторяются; для видео они единственное основание удалить original_video/;
// - прочие детерминированные ошибки (NoSuchKey, некорректный payload, S3 4xx) не повторяются,
//   но не удаляют оригинал пользователя;
// - временные ошибки (S3 5xx/сеть/таймаут, нехватка места на /tmp, таймаут/сбой ffmpeg)
//   повторяются с задержкой и никогда не удаляют original_video/.

const DETERMINISTIC_PRIVACY_RE =
    /(?:fail-closed.*(?:gps|location)|gps strip verification|fast-path gps)/i;

const DETERMINISTIC_MEDIA_RE =
    /(?:unsupported video (?:container|codec)|unsupported audio codec|video (?:duration|resolution|frame rate) exceeds limit|too many streams in video file|no video stream found|video file contains no media streams|invalid video dimensions|video duration is missing or zero|video container signature does not match|disallowed text or playlist header|file is too small to be a valid video|invalid ffprobe output|invalid image in s3 key|source file is empty|input file contains unsupported image format|vipsjpeg|bad seek|premature end)/i;

const TRANSIENT_SYSTEM_RE =
    /(?:timed out|timeout|enospc|insufficient disk space|disk space|enomem|cannot allocate memory|econnreset|etimedout|epipe|eai_again|enotfound|econnrefused|socket hang up|aborted)/i;

export const TRANSIENT_SYSTEM_CODES = new Set([
    'ENOMEM',
    'ENOSPC',
    'EAGAIN',
    'EMFILE',
    'ENFILE',
    'ETIMEDOUT',
    'ECONNRESET',
    'EPIPE',
    'EAI_AGAIN',
    'ENOTFOUND',
    'ECONNREFUSED',
    'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
]);

export function isTransientSystemError(err) {
    if (!err) {
        return false;
    }
    if (err.killed || err.signal) {
        return true;
    }
    const code = String(err.code || err.Code || '');
    if (TRANSIENT_SYSTEM_CODES.has(code)) {
        return true;
    }
    return TRANSIENT_SYSTEM_RE.test(String(err.message || ''));
}

const PERMANENT_PAYLOAD_RE =
    /(?:invalid (?:queue|video|reorder|soft-delete|reconcile) payload|custom cover file is empty|failed to encode video cover|не установлен: пересоберите образ)/i;

export function markPermanentInvalidMedia(err) {
    if (err && typeof err === 'object') {
        err.permanentInvalidMedia = true;
    }
    return err;
}

export function markPrivacyFailClosed(err) {
    if (err && typeof err === 'object') {
        err.privacyFailClosed = true;
    }
    return err;
}

export function markPermanentJobError(err) {
    if (err && typeof err === 'object') {
        err.permanentJobError = true;
    }
    return err;
}

export function isNotFoundError(err) {
    if (!err) {
        return false;
    }
    const code = String(err.Code || err.code || err.name || '');
    const status = Number(
        err.$metadata?.httpStatusCode ?? err.statusCode ?? err.status,
    );
    if (code === 'NoSuchKey' || code === 'NotFound' || status === 404) {
        return true;
    }
    return /source object not found/i.test(String(err.message || ''));
}

/**
 * Возвращает true ТОЛЬКО для детерминированных ошибок невалидного/вредоносного
 * медиафайла или fail-closed нарушения очистки GPS.
 * На временных ошибках (диск, S3 5xx, сеть, таймаут, OOM, неожиданные сбои)
 * возвращает false, чтобы воркер никогда не удалял original_video/.
 */
export function isDeterministicInvalidMediaError(err) {
    if (!err) {
        return false;
    }
    if (err.permanentInvalidMedia === true || err.privacyFailClosed === true) {
        return true;
    }
    const msg = String(err.message || '');
    if (DETERMINISTIC_PRIVACY_RE.test(msg)) {
        return true;
    }
    if (isTransientSystemError(err)) {
        return false;
    }
    if (DETERMINISTIC_MEDIA_RE.test(msg)) {
        return true;
    }
    if (
        /^ffprobe failed:/i.test(msg) &&
        err.code !== 'ENOENT' &&
        !err.killed &&
        !err.signal
    ) {
        return true;
    }
    return false;
}

/**
 * Возвращает true, если повторять задачу в очереди бессмысленно (детерминированная ошибка).
 * Возвращает false для временных сбоев (S3 5xx/сеть, /tmp ENOSPC, таймаут, сбой ffmpeg),
 * которые должны уходить на повтор с backoff.
 */
export function isPermanentJobError(err) {
    if (!err) {
        return false;
    }
    if (err.permanentJobError === true) {
        return true;
    }
    if (isDeterministicInvalidMediaError(err)) {
        return true;
    }
    if (isNotFoundError(err)) {
        return true;
    }

    const code = String(err.Code || err.code || err.name || '');
    if (code === 'AccessDenied' || code === 'InvalidArgument') {
        return true;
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
        return true;
    }

    const msg = String(err.message || '');
    if (PERMANENT_PAYLOAD_RE.test(msg)) {
        return true;
    }

    return false;
}
