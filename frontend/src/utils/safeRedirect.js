const NON_UI_REDIRECT_PREFIXES = ['/api', '/__pg_preview__'];

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function normalizeCandidate(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (
    !trimmed ||
    !trimmed.startsWith('/') ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    hasControlChars(trimmed)
  ) {
    return '';
  }

  const baseOrigin =
    typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'https://local.invalid';

  try {
    const resolved = new URL(trimmed, baseOrigin);
    if (resolved.origin !== baseOrigin) {
      return '';
    }
    const lowerPath = resolved.pathname.toLowerCase();
    for (const prefix of NON_UI_REDIRECT_PREFIXES) {
      if (lowerPath === prefix || lowerPath.startsWith(`${prefix}/`)) {
        return '';
      }
    }
    return `${resolved.pathname}${resolved.search}${resolved.hash}`;
  } catch {
    return '';
  }
}

// Проверка безопасного относительного редиректа (защита от open redirect).
export function resolveSafeRedirect(dest, fallback = '/login') {
  const safeDest = normalizeCandidate(dest);
  if (safeDest) {
    return safeDest;
  }
  return normalizeCandidate(fallback) || '/login';
}
