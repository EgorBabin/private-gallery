// Транслитерация названий альбомов в чистый латинский slug,
// совместимый с backend/utils/cardsStore.js (CARD_PATH_RE: /^(\d{1,4})\/([a-zA-Z]+)$/).

export const CATEGORY_RE = /^[A-Za-z]+$/;

const MAX_CATEGORY_LENGTH = 48;

const CYRILLIC_MAP = {
  а: 'a',
  б: 'b',
  в: 'v',
  г: 'g',
  д: 'd',
  е: 'e',
  ё: 'e',
  ж: 'zh',
  з: 'z',
  и: 'i',
  й: 'y',
  к: 'k',
  л: 'l',
  м: 'm',
  н: 'n',
  о: 'o',
  п: 'p',
  р: 'r',
  с: 's',
  т: 't',
  у: 'u',
  ф: 'f',
  х: 'kh',
  ц: 'ts',
  ч: 'ch',
  ш: 'sh',
  щ: 'shch',
  ъ: '',
  ы: 'y',
  ь: '',
  э: 'e',
  ю: 'yu',
  я: 'ya',
  є: 'ye',
  і: 'i',
  ї: 'yi',
  ґ: 'g',
  ў: 'u',
};

const EXTRA_LATIN_MAP = {
  ß: 'ss',
  æ: 'ae',
  œ: 'oe',
  ø: 'o',
  đ: 'd',
  ð: 'd',
  þ: 'th',
  ł: 'l',
};

/**
 * Преобразует произвольное название альбома (кириллица / латиница / Unicode)
 * в lowercase латинский slug из букв [a-z], подходящий под CATEGORY_RE.
 * Пример: "Адриатика 2026" -> "adriatika".
 */
export function slugifyAlbumCategory(title) {
  const raw = String(title ?? '')
    .trim()
    .toLowerCase();
  if (!raw) {
    return '';
  }

  let transliterated = '';
  for (const ch of raw) {
    if (ch in CYRILLIC_MAP) {
      transliterated += CYRILLIC_MAP[ch];
    } else if (ch in EXTRA_LATIN_MAP) {
      transliterated += EXTRA_LATIN_MAP[ch];
    } else {
      transliterated += ch;
    }
  }

  const normalized = transliterated
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z]/g, '');

  return normalized.slice(0, MAX_CATEGORY_LENGTH);
}
