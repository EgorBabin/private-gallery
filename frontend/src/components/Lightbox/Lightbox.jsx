import React, {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  ChevronLeft,
  ChevronRight,
  Hd,
  Info,
  MoreHorizontal,
  Share2,
  Star,
  Trash2,
  X,
} from 'lucide-react';
import { Swiper, SwiperSlide } from 'swiper/react';
import { Keyboard, Navigation, Virtual, Zoom } from 'swiper/modules';
import 'swiper/css';
import 'swiper/css/navigation';
import 'swiper/css/virtual';
import 'swiper/css/zoom';
import { useDialogA11y } from '@/components/useDialogA11y';
import { formatBytes, useI18n } from '@/i18n';
import { formatLongDateTime } from '@/utils/formatTime';
import {
  formatDuration,
  sanitizeDisplayName,
  sanitizeDisplayText,
} from '@/utils/imageFormats';
import { resolvePreviewSrc } from '@/utils/offlinePreviewCache';

import styles from './Lightbox.module.css';

const API_ORIGINAL = '/api/gallery/original';
const API_ORIGINALS = '/api/gallery/originals';
// сколько слайдов вокруг текущего держать в DOM и сколько метаданных грузить заранее
const VIRTUAL_BUFFER = 1;
const PREFETCH_RADIUS = 2;
// догружаем следующую страницу галереи, когда до конца осталось столько слайдов
const LOAD_MORE_THRESHOLD = 4;
const SCREEN_SIZES = [1280, 1920, 2560];
const VIDEO_SIZE_PRIORITY = ['1080', '1440', '720'];
const IMAGE_SIZES = '(min-width: 900px) 78vw, 88vw';
// Прямые подписанные ссылки на видео живут ~3 минуты — считаем кэш устаревшим через 2 мин
const VIDEO_META_STALE_MS = 2 * 60 * 1000;
const VIDEO_FORCE_REFRESH_COOLDOWN_MS = 5000;
const MAX_VIDEO_STALE_RETRIES = 2;
const META_CACHE_MAX_ENTRIES = 50;
const PRELOAD_CACHE_MAX_ENTRIES = 50;
const SWIPE_CLOSE_MIN_DY = 90;
const SWIPE_CLOSE_AXIS_RATIO = 1.6;
const ZOOM_ACTIVE_THRESHOLD = 1.05;

function isNavigatorOffline() {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function lruGet(map, key) {
  if (!map.has(key)) return undefined;
  const val = map.get(key);
  map.delete(key);
  map.set(key, val);
  return val;
}

function lruSet(map, key, value, maxEntries) {
  if (map.has(key)) {
    map.delete(key);
  }
  map.set(key, value);
  while (map.size > maxEntries) {
    const oldestKey = map.keys().next().value;
    map.delete(oldestKey);
  }
}

function lruAddSet(set, value, maxEntries) {
  if (set.has(value)) {
    set.delete(value);
  }
  set.add(value);
  while (set.size > maxEntries) {
    const oldest = set.values().next().value;
    set.delete(oldest);
  }
}

function urlOf(value) {
  if (!value) return null;
  return typeof value === 'string' ? value : value.url || null;
}

function buildSrcSet(previewSrc, meta) {
  const parts = [];
  if (previewSrc) parts.push(`${previewSrc} 400w`);
  for (const size of SCREEN_SIZES) {
    const url = urlOf(meta?.[`screen${size}`] ?? meta?.[`screen-${size}`]);
    if (url) parts.push(`${url} ${size}w`);
  }
  return parts.length > 1 ? parts.join(', ') : undefined;
}

function pickBestVideo(meta) {
  if (!meta?.videos) return null;
  for (const res of VIDEO_SIZE_PRIORITY) {
    const url = urlOf(meta.videos[res]);
    if (url) return { res, url };
  }
  return null;
}

function hasOriginalVideo(meta) {
  return Boolean(urlOf(meta?.original ?? meta?.originalVideo));
}

// Кнопка HD ведёт на бэкенд, который подписывает ссылку на S3 в момент
// нажатия: прямые ссылки из метаданных живут 3 минуты и протухали, если
// фото было открыто дольше. В гостевом режиме скачивание доступно только
// при shareAllowDownload === true.
function getDownloadHref(
  item,
  meta,
  { shareToken = null, shareAllowDownload = false } = {},
) {
  if (!item?.key || !meta) return null;
  if (shareToken && !shareAllowDownload) {
    return null;
  }
  const available =
    meta.isVideo || item.isVideo
      ? hasOriginalVideo(meta) || Boolean(pickBestVideo(meta))
      : Boolean(urlOf(meta.original ?? meta.original_photo ?? meta.orig));
  if (!available) return null;

  if (shareToken) {
    return `/api/share/${encodeURIComponent(shareToken)}/download?key=${encodeURIComponent(item.key)}`;
  }
  return `/api/gallery/download?key=${encodeURIComponent(item.key)}`;
}

function buildInfoRows(
  item,
  meta,
  t,
  lang,
  { isShareMode = false, shareAllowDownload = false } = {},
) {
  if (!item) return [];
  const rows = [];
  const isVideo = Boolean(meta?.isVideo || item.isVideo);
  const hideSensitiveExif = isShareMode && !shareAllowDownload;

  if (!hideSensitiveExif) {
    const takenAtRaw = item.takenAt ?? meta?.takenAt ?? null;
    const takenAtText = formatLongDateTime(takenAtRaw, lang);
    if (takenAtText) {
      rows.push({
        key: 'takenAt',
        label: t('lightbox.metaTakenAt'),
        value: takenAtText,
      });
    }

    const cameraRaw = item.cameraModel ?? meta?.cameraModel ?? '';
    const cameraText = sanitizeDisplayText(cameraRaw, 120);
    if (cameraText) {
      rows.push({
        key: 'camera',
        label: t('lightbox.metaCamera'),
        value: cameraText,
      });
    }
  }

  const width = Number(item.width || meta?.width || 0);
  const height = Number(item.height || meta?.height || 0);
  if (width > 0 && height > 0) {
    rows.push({
      key: 'resolution',
      label: t('lightbox.metaResolution'),
      value: `${width} × ${height}`,
    });
  }

  if (isVideo) {
    const durationSec = Number(item.durationSec ?? meta?.durationSec);
    if (Number.isFinite(durationSec) && durationSec > 0) {
      const formatted = formatDuration(durationSec);
      if (formatted) {
        rows.push({
          key: 'duration',
          label: t('lightbox.metaDuration'),
          value: formatted,
        });
      }
    }
  }

  const fileSize = Number(item.fileSize ?? meta?.fileSize ?? 0);
  if (Number.isFinite(fileSize) && fileSize > 0) {
    rows.push({
      key: 'size',
      label: t('lightbox.metaSize'),
      value: formatBytes(fileSize, lang),
    });
  }

  if (!hideSensitiveExif) {
    const safeName = item.name ? sanitizeDisplayName(item.name, 48) : '';
    if (safeName) {
      rows.push({
        key: 'file',
        label: t('lightbox.metaFile'),
        value: safeName,
      });
    }
  }

  return rows;
}

const VideoSlide = memo(function VideoSlide({
  itemKey,
  videoUrl,
  poster,
  width,
  height,
  isActive,
  onRefreshStaleMeta,
}) {
  const { t } = useI18n();
  const videoRef = useRef(null);
  const resumeStateRef = useRef(null);
  const retryCountRef = useRef(0);
  const lastRetryAtRef = useRef(0);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  useEffect(() => {
    retryCountRef.current = 0;
    lastRetryAtRef.current = 0;
    resumeStateRef.current = null;
  }, [itemKey]);

  // При размонтировании (свайп за пределы VIRTUAL_BUFFER или закрытие Lightbox)
  // освобождаем аппаратный видеодекодер и останавливаем буферизацию/звук.
  useEffect(() => {
    const el = videoRef.current;
    return () => {
      if (!el) return;
      try {
        el.pause();
        el.removeAttribute('src');
        el.load();
      } catch {
        // ignore cleanup errors
      }
    };
  }, []);

  useEffect(() => {
    isActiveRef.current = isActive;
    if (!isActive) {
      if (resumeStateRef.current) {
        resumeStateRef.current = {
          ...resumeStateRef.current,
          wasPlaying: false,
        };
      }
      if (videoRef.current && !videoRef.current.paused) {
        videoRef.current.pause();
      }
    }
  }, [isActive]);

  const handleLoadedMetadata = (event) => {
    retryCountRef.current = 0;
    const resume = resumeStateRef.current;
    if (!resume) return;
    resumeStateRef.current = null;
    const el = event.currentTarget;
    el.muted = resume.muted;
    el.volume = resume.volume;
    if (Number.isFinite(resume.playbackRate) && resume.playbackRate > 0) {
      el.playbackRate = resume.playbackRate;
    }
    if (resume.time > 0 && Number.isFinite(el.duration)) {
      el.currentTime = Math.min(resume.time, Math.max(0, el.duration - 0.1));
    }
    if (resume.wasPlaying && isActiveRef.current) {
      el.play().catch(() => {});
    }
  };

  const handleVideoError = () => {
    const el = videoRef.current;
    const now = Date.now();
    if (
      retryCountRef.current < MAX_VIDEO_STALE_RETRIES &&
      now - lastRetryAtRef.current >= VIDEO_FORCE_REFRESH_COOLDOWN_MS &&
      typeof onRefreshStaleMeta === 'function'
    ) {
      const triggered = onRefreshStaleMeta(itemKey, { forceOnError: true });
      if (triggered) {
        retryCountRef.current += 1;
        lastRetryAtRef.current = now;
        if (el) {
          resumeStateRef.current = {
            time: Number.isFinite(el.currentTime) ? el.currentTime : 0,
            wasPlaying: !el.paused && isActiveRef.current,
            muted: el.muted,
            volume: el.volume,
            playbackRate:
              Number.isFinite(el.playbackRate) && el.playbackRate > 0
                ? el.playbackRate
                : 1,
          };
        }
        return;
      }
    }
    resumeStateRef.current = null;
  };

  const handleVideoKeyDown = (event) => {
    if (!isActiveRef.current) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
    }
  };

  const hasAspect = width > 0 && height > 0;
  const stageStyle = hasAspect
    ? {
        aspectRatio: `${width} / ${height}`,
        '--video-aspect': String(width / height),
      }
    : undefined;

  return (
    <div className={styles.videoWrap}>
      <div
        className={`${hasAspect ? styles.videoStage : styles.videoStageAuto} swiper-no-swiping`}
        style={stageStyle}
        data-no-swipe-close="true"
        data-no-backdrop-close="true"
      >
        <video
          ref={videoRef}
          src={videoUrl || undefined}
          className={`${styles.video} swiper-no-swiping`}
          controls
          tabIndex={isActive ? undefined : -1}
          preload={isActive ? 'metadata' : 'none'}
          playsInline
          poster={poster}
          onLoadedMetadata={handleLoadedMetadata}
          onError={handleVideoError}
          onKeyDown={handleVideoKeyDown}
        >
          {t('lightbox.videoUnsupported')}
        </video>
      </div>
    </div>
  );
});

const LightboxSlide = memo(function LightboxSlide({
  item,
  meta,
  isActive,
  shareToken,
  genericAlt,
  onRefreshStaleMeta,
}) {
  const isVideo = !!(meta?.isVideo || item.isVideo);
  const previewSrc = !shareToken
    ? resolvePreviewSrc(item) || item.url
    : item.url;
  const poster = !shareToken
    ? previewSrc || urlOf(meta?.preview)
    : urlOf(meta?.preview) || previewSrc;
  const videoUrl = useMemo(() => pickBestVideo(meta)?.url || null, [meta]);
  const screen1280 = urlOf(meta?.screen1280);
  const srcSet = useMemo(
    () => buildSrcSet(previewSrc, meta),
    [previewSrc, meta],
  );
  const [fallbackToPreview, setFallbackToPreview] = useState(false);
  const hasSize = item.width > 0 && item.height > 0;

  useEffect(() => {
    setFallbackToPreview(false);
  }, [item.key, screen1280]);

  if (isVideo) {
    return (
      <VideoSlide
        key={item.key}
        itemKey={item.key}
        videoUrl={videoUrl}
        poster={poster}
        width={hasSize ? item.width : 0}
        height={hasSize ? item.height : 0}
        isActive={isActive}
        onRefreshStaleMeta={onRefreshStaleMeta}
      />
    );
  }

  // пока метаданные грузятся, показываем уже закэшированное превью,
  // затем браузер сам выбирает размер из srcset; фото обёрнуто в swiper-zoom-container
  return (
    <div className={`swiper-zoom-container ${styles.zoomContainer}`}>
      <img
        src={fallbackToPreview ? previewSrc : screen1280 || previewSrc}
        srcSet={fallbackToPreview ? undefined : srcSet}
        sizes={fallbackToPreview ? undefined : IMAGE_SIZES}
        width={hasSize ? item.width : undefined}
        height={hasSize ? item.height : undefined}
        alt={shareToken ? genericAlt : (item.name ?? '')}
        className={styles.image}
        draggable={false}
        decoding="async"
        onError={() => {
          if (!fallbackToPreview && previewSrc && (screen1280 || srcSet)) {
            setFallbackToPreview(true);
          }
        }}
      />
    </div>
  );
});

const LightboxCarousel = memo(function LightboxCarousel({
  items,
  current,
  metaCacheRef,
  metaVersion,
  shareToken,
  genericImageAlt,
  prevEl,
  nextEl,
  onSwiperReady,
  onZoomChange,
  onSlideChange,
  onRefreshStaleMeta,
}) {
  // metaVersion intentionally triggers re-reading cached metadata for visible slides
  void metaVersion;

  return (
    <Swiper
      modules={[Virtual, Keyboard, Navigation, Zoom]}
      virtual={{
        addSlidesBefore: VIRTUAL_BUFFER,
        addSlidesAfter: VIRTUAL_BUFFER,
      }}
      zoom={{ maxRatio: 3, minRatio: 1, toggle: true }}
      initialSlide={current}
      onSwiper={onSwiperReady}
      onZoomChange={onZoomChange}
      onSlideChange={onSlideChange}
      navigation={{
        prevEl,
        nextEl,
      }}
      keyboard={{ enabled: true }}
      centeredSlides
      slidesPerView={1.14}
      spaceBetween={8}
      breakpoints={{
        600: { slidesPerView: 1.2, spaceBetween: 12 },
        900: { slidesPerView: 1.28, spaceBetween: 20 },
      }}
      className={styles.swiper}
    >
      {items.map((item, i) => (
        <SwiperSlide
          key={item.key ?? i}
          virtualIndex={i}
          className={styles.slide}
        >
          <LightboxSlide
            item={item}
            meta={metaCacheRef.current.get(item.key)?.data}
            isActive={i === current}
            shareToken={shareToken}
            genericAlt={genericImageAlt}
            onRefreshStaleMeta={onRefreshStaleMeta}
          />
        </SwiperSlide>
      ))}
    </Swiper>
  );
});

export default function Lightbox({
  items,
  totalCount = null,
  startIndex = 0,
  onClose,
  hasMore = false,
  onNeedMore,
  shareToken = null,
  shareAllowDownload = false,
  canEdit = false,
  folderPath = '',
  onSetCover,
  onSoftDelete,
}) {
  const { lang, t } = useI18n();
  const isShareMode = Boolean(shareToken);
  const [current, setCurrent] = useState(() =>
    items.length > 0 ? Math.min(Math.max(0, startIndex), items.length - 1) : 0,
  );
  const [infoOpen, setInfoOpen] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [prevNavEl, setPrevNavEl] = useState(null);
  const [nextNavEl, setNextNavEl] = useState(null);

  // cache entry: { data, fetchedAt } (capped LRU)
  const metaCacheRef = useRef(new Map());
  const inflightRef = useRef(new Set());
  const fetchAbortRef = useRef(null);
  const batchSupportedRef = useRef(true);
  const preloadedImagesRef = useRef(new Set());
  const swiperRef = useRef(null);
  const zoomScaleRef = useRef(1);
  const overlayRef = useRef(null);
  const containerRef = useRef(null);
  const swipeStateRef = useRef({
    active: false,
    startX: 0,
    startY: 0,
    lastDx: 0,
    lastDy: 0,
    axis: null,
  });
  const swipeTimerRef = useRef(null);
  const backdropDownRef = useRef(null);
  const menuOpenOnPointerDownRef = useRef(false);
  const menuWrapRef = useRef(null);
  const menuTriggerRef = useRef(null);
  const menuRef = useRef(null);
  const menuFocusTargetRef = useRef('first');
  const menuOpenRef = useRef(menuOpen);
  menuOpenRef.current = menuOpen;
  const closingRef = useRef(false);
  const prevStartIndexRef = useRef(startIndex);
  const isMountedRef = useRef(true);
  const [metaVersion, setMetaVersion] = useState(0);
  const [onlineTick, setOnlineTick] = useState(0);

  const canWebShare =
    typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  const safeClose = useCallback(() => {
    if (closingRef.current) return;
    closingRef.current = true;
    onClose?.();
  }, [onClose]);

  useDialogA11y({
    open: true,
    containerRef: overlayRef,
    initialFocusRef: overlayRef,
    onClose: safeClose,
    closeOnEscape: false,
  });

  const restoreSwiperTouchMove = useCallback(() => {
    if (swiperRef.current && !swiperRef.current.destroyed) {
      swiperRef.current.allowTouchMove = true;
    }
  }, []);

  useEffect(() => {
    isMountedRef.current = true;
    closingRef.current = false;
    return () => {
      isMountedRef.current = false;
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
      restoreSwiperTouchMove();
      if (swipeTimerRef.current !== null) {
        clearTimeout(swipeTimerRef.current);
        swipeTimerRef.current = null;
      }
    };
  }, [restoreSwiperTouchMove]);

  // Синхронизируем внешние изменения startIndex после монтирования
  useEffect(() => {
    if (prevStartIndexRef.current === startIndex) return;
    prevStartIndexRef.current = startIndex;
    if (items.length === 0) return;
    const clamped = Math.min(Math.max(0, startIndex), items.length - 1);
    setCurrent(clamped);
    if (swiperRef.current && !swiperRef.current.destroyed) {
      swiperRef.current.slideTo(clamped, 0);
    }
  }, [startIndex, items.length]);

  useEffect(() => {
    const swiper = swiperRef.current;
    if (!swiper || swiper.destroyed || !prevNavEl || !nextNavEl) return;
    if (swiper.params?.navigation) {
      swiper.params.navigation.prevEl = prevNavEl;
      swiper.params.navigation.nextEl = nextNavEl;
      swiper.navigation?.destroy?.();
      swiper.navigation?.init?.();
      swiper.navigation?.update?.();
    }
  }, [prevNavEl, nextNavEl]);

  useEffect(() => {
    const onOnline = () => {
      setOnlineTick((prev) => prev + 1);
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, []);

  const syncSwiperKeyboard = useCallback((isMenuCurrentlyOpen) => {
    const swiper = swiperRef.current;
    if (!swiper || swiper.destroyed || !swiper.keyboard) return;
    const isFullscreen = Boolean(
      document.fullscreenElement || document.webkitFullscreenElement,
    );
    if (isFullscreen || isMenuCurrentlyOpen) {
      swiper.keyboard.disable();
    } else {
      swiper.keyboard.enable();
    }
  }, []);

  useEffect(() => {
    const handleFullscreenChange = () => {
      syncSwiperKeyboard(menuOpenRef.current);
    };
    document.addEventListener('fullscreenchange', handleFullscreenChange);
    document.addEventListener('webkitfullscreenchange', handleFullscreenChange);
    syncSwiperKeyboard(menuOpen);
    return () => {
      document.removeEventListener('fullscreenchange', handleFullscreenChange);
      document.removeEventListener(
        'webkitfullscreenchange',
        handleFullscreenChange,
      );
      const swiper = swiperRef.current;
      if (swiper && !swiper.destroyed && swiper.keyboard) {
        swiper.keyboard.enable();
      }
    };
  }, [menuOpen, syncSwiperKeyboard]);

  useEffect(() => {
    fetchAbortRef.current?.abort();
    fetchAbortRef.current = new AbortController();
    metaCacheRef.current.clear();
    inflightRef.current.clear();
    preloadedImagesRef.current.clear();
    setMetaVersion((v) => v + 1);
    return () => {
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
    };
  }, [shareToken]);

  const activeItemKey = items[current]?.key ?? null;

  // Сбрасываем масштаб и меню при смене активного ключа (включая удаление увеличенного кадра)
  useEffect(() => {
    zoomScaleRef.current = 1;
    setMenuOpen(false);
    const zoom = swiperRef.current?.zoom;
    if (zoom && Number(zoom.scale) > 1) {
      try {
        zoom.out();
      } catch {
        // Swiper zoom.out() может бросить TypeError, если слайд уже удалён из DOM
      }
    }
  }, [activeItemKey]);

  // Если текущий элемент удалён из списка — аккуратно сдвигаем индекс или закрываем
  useEffect(() => {
    if (items.length === 0) {
      safeClose();
      return;
    }
    if (current >= items.length) {
      const nextIndex = items.length - 1;
      setCurrent(nextIndex);
      swiperRef.current?.slideTo(nextIndex, 0);
    }
  }, [items.length, current, safeClose]);

  const loadSingleMeta = useCallback(
    (item, { force = false } = {}) => {
      if (!item?.key || isNavigatorOffline()) return;
      const cache = metaCacheRef.current;
      const inflight = inflightRef.current;
      if (!force && cache.has(item.key)) return;
      if (inflight.has(item.key)) return;

      if (!fetchAbortRef.current || fetchAbortRef.current.signal.aborted) {
        fetchAbortRef.current = new AbortController();
      }
      const controller = fetchAbortRef.current;

      inflight.add(item.key);
      const url = shareToken
        ? `/api/share/${encodeURIComponent(shareToken)}/media?key=${encodeURIComponent(item.key)}`
        : `${API_ORIGINAL}?key=${encodeURIComponent(
            item.key.replace(/^preview\//, 'original_photo/'),
          )}`;

      fetch(url, {
        credentials: shareToken ? 'omit' : 'include',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      })
        .then((res) => (res.ok ? res.json() : null))
        .then((raw) => {
          if (!raw || !isMountedRef.current || controller.signal.aborted) {
            return;
          }
          const meta =
            raw.media && typeof raw.media === 'object' ? raw.media : raw;
          lruSet(
            cache,
            item.key,
            { data: meta, fetchedAt: Date.now() },
            META_CACHE_MAX_ENTRIES,
          );
          setMetaVersion((v) => v + 1);
        })
        .catch(() => {})
        .finally(() => {
          if (!controller.signal.aborted) {
            inflight.delete(item.key);
          }
        });
    },
    [shareToken],
  );

  const loadBatchMeta = useCallback(
    (missingItems) => {
      if (
        !Array.isArray(missingItems) ||
        missingItems.length === 0 ||
        isNavigatorOffline()
      ) {
        return;
      }
      if (
        isShareMode ||
        !batchSupportedRef.current ||
        missingItems.length === 1
      ) {
        for (const item of missingItems) {
          loadSingleMeta(item);
        }
        return;
      }

      const cache = metaCacheRef.current;
      const inflight = inflightRef.current;
      const toFetch = missingItems.filter(
        (item) => item?.key && !cache.has(item.key) && !inflight.has(item.key),
      );
      if (toFetch.length === 0) return;
      if (toFetch.length === 1) {
        loadSingleMeta(toFetch[0]);
        return;
      }

      if (!fetchAbortRef.current || fetchAbortRef.current.signal.aborted) {
        fetchAbortRef.current = new AbortController();
      }
      const controller = fetchAbortRef.current;

      for (const item of toFetch) {
        inflight.add(item.key);
      }

      const keysParam = toFetch.map((item) => item.key).join(',');
      fetch(`${API_ORIGINALS}?keys=${encodeURIComponent(keysParam)}`, {
        credentials: 'include',
        signal: controller.signal,
      })
        .then(async (res) => {
          if (res.status === 404 || res.status === 405 || res.status === 501) {
            batchSupportedRef.current = false;
            return { fallback: true };
          }
          // Не дублируем 401/403/429/5xx серией одиночных запросов
          if (!res.ok) {
            return { fallback: false };
          }
          const payload = await res.json().catch(() => null);
          if (!payload || typeof payload.items !== 'object' || !payload.items) {
            batchSupportedRef.current = false;
            return { fallback: true };
          }
          return { itemsMap: payload.items };
        })
        .then((result) => {
          if (!controller.signal.aborted) {
            for (const item of toFetch) {
              inflight.delete(item.key);
            }
          }
          if (!isMountedRef.current || controller.signal.aborted) return;
          if (result.fallback) {
            if (isNavigatorOffline()) return;
            for (const item of toFetch) {
              loadSingleMeta(item);
            }
            return;
          }
          const { itemsMap } = result;
          if (!itemsMap) return;
          const now = Date.now();
          let updated = false;
          for (const item of toFetch) {
            const altKey = item.key.replace(/^preview\//, 'original_photo/');
            const meta = itemsMap[item.key] || itemsMap[altKey] || null;
            if (meta) {
              lruSet(
                cache,
                item.key,
                { data: meta, fetchedAt: now },
                META_CACHE_MAX_ENTRIES,
              );
              updated = true;
            }
          }
          if (updated) {
            setMetaVersion((v) => v + 1);
          }
        })
        .catch(() => {
          if (!controller.signal.aborted) {
            for (const item of toFetch) {
              inflight.delete(item.key);
            }
          }
        });
    },
    [isShareMode, loadSingleMeta],
  );

  const handleRefreshStaleMeta = useCallback(
    (itemKey, { forceOnError = false } = {}) => {
      if (!itemKey || isNavigatorOffline()) return false;
      const entry = metaCacheRef.current.get(itemKey);
      if (
        !forceOnError &&
        (!entry || Date.now() - entry.fetchedAt <= VIDEO_META_STALE_MS)
      ) {
        return false;
      }
      const target = items.find((it) => it?.key === itemKey);
      if (!target) return false;
      loadSingleMeta(target, { force: true });
      return true;
    },
    [items, loadSingleMeta],
  );

  useEffect(() => {
    const cache = metaCacheRef.current;
    const inflight = inflightRef.current;
    const missing = [];
    for (let d = 0; d <= PREFETCH_RADIUS; d += 1) {
      const right = items[current + d];
      if (right?.key && !cache.has(right.key) && !inflight.has(right.key)) {
        missing.push(right);
      }
      if (d > 0) {
        const left = items[current - d];
        if (left?.key && !cache.has(left.key) && !inflight.has(left.key)) {
          missing.push(left);
        }
      }
    }
    if (missing.length > 0) {
      loadBatchMeta(missing);
    }
    if (hasMore && current >= items.length - LOAD_MORE_THRESHOLD) {
      onNeedMore?.();
    }
  }, [current, items, hasMore, onNeedMore, loadBatchMeta, onlineTick]);

  // Предзагружаем screen1280 для ±1 соседних фото, чтобы свайп был мгновенным
  useEffect(() => {
    const cache = metaCacheRef.current;
    const preloaded = preloadedImagesRef.current;
    for (const offset of [1, -1]) {
      const neighbor = items[current + offset];
      if (!neighbor?.key) continue;
      const meta = lruGet(cache, neighbor.key)?.data;
      if (!meta || neighbor.isVideo || meta.isVideo) continue;
      const screenUrl = urlOf(meta.screen1280 ?? meta['screen-1280']);
      if (!screenUrl || preloaded.has(screenUrl)) continue;
      lruAddSet(preloaded, screenUrl, PRELOAD_CACHE_MAX_ENTRIES);
      const img = new Image();
      img.decoding = 'async';
      img.src = screenUrl;
    }
  }, [current, items, metaVersion]);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const menuEl = menuRef.current;
    if (menuEl) {
      const menuItems = Array.from(
        menuEl.querySelectorAll('[role="menuitem"]:not(:disabled)'),
      );
      if (menuItems.length > 0) {
        const target =
          menuFocusTargetRef.current === 'last'
            ? menuItems[menuItems.length - 1]
            : menuItems[0];
        menuFocusTargetRef.current = 'first';
        target?.focus();
      }
    }
    const onPointerDown = (event) => {
      if (menuWrapRef.current && !menuWrapRef.current.contains(event.target)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [menuOpen]);

  useEffect(() => {
    const onKey = (e) => {
      if (e.key === 'Escape') {
        if (document.fullscreenElement || document.webkitFullscreenElement) {
          return;
        }
        if (menuOpen) {
          e.preventDefault();
          setMenuOpen(false);
          menuTriggerRef.current?.focus();
          return;
        }
        if (infoOpen) {
          e.preventDefault();
          setInfoOpen(false);
          return;
        }
        safeClose();
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = String(e.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
      if (e.code === 'KeyI' || e.key === 'i' || e.key === 'I') {
        e.preventDefault();
        setInfoOpen((prev) => !prev);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [safeClose, menuOpen, infoOpen]);

  const resetSwipeStyles = useCallback((animate = false) => {
    const container = containerRef.current;
    const overlay = overlayRef.current;
    if (!container || !overlay) return;
    if (swipeTimerRef.current !== null) {
      clearTimeout(swipeTimerRef.current);
      swipeTimerRef.current = null;
    }
    if (animate) {
      container.style.transition =
        'transform 180ms cubic-bezier(0.2, 0.8, 0.2, 1)';
      overlay.style.transition = 'opacity 180ms ease-out';
      container.style.transform = 'translate3d(0, 0, 0) scale(1)';
      overlay.style.opacity = '1';
      swipeTimerRef.current = window.setTimeout(() => {
        swipeTimerRef.current = null;
        if (containerRef.current) {
          containerRef.current.style.transition = '';
          containerRef.current.style.transform = '';
          containerRef.current.style.willChange = '';
        }
        if (overlayRef.current) {
          overlayRef.current.style.transition = '';
          overlayRef.current.style.opacity = '';
        }
      }, 190);
    } else {
      container.style.transition = '';
      container.style.transform = '';
      container.style.willChange = '';
      overlay.style.transition = '';
      overlay.style.opacity = '';
    }
  }, []);

  const handleTouchStart = useCallback(
    (event) => {
      restoreSwiperTouchMove();
      if (
        closingRef.current ||
        event.touches.length !== 1 ||
        zoomScaleRef.current > ZOOM_ACTIVE_THRESHOLD ||
        menuOpen
      ) {
        swipeStateRef.current.active = false;
        return;
      }
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest('video, [data-no-swipe-close="true"]')
      ) {
        swipeStateRef.current.active = false;
        return;
      }
      if (swipeTimerRef.current !== null) {
        clearTimeout(swipeTimerRef.current);
        swipeTimerRef.current = null;
      }
      const touch = event.touches[0];
      swipeStateRef.current = {
        active: true,
        startX: touch.clientX,
        startY: touch.clientY,
        lastDx: 0,
        lastDy: 0,
        axis: null,
      };
    },
    [menuOpen, restoreSwiperTouchMove],
  );

  const handleTouchMove = useCallback(
    (event) => {
      const swipe = swipeStateRef.current;
      if (!swipe.active) return;

      if (
        event.touches.length > 1 ||
        zoomScaleRef.current > ZOOM_ACTIVE_THRESHOLD
      ) {
        swipe.active = false;
        swipe.axis = null;
        restoreSwiperTouchMove();
        resetSwipeStyles(false);
        return;
      }

      const touch = event.touches[0];
      const dx = touch.clientX - swipe.startX;
      const dy = touch.clientY - swipe.startY;
      swipe.lastDx = dx;
      swipe.lastDy = dy;

      if (swipe.axis === null) {
        if (Math.abs(dx) < 10 && Math.abs(dy) < 10) {
          return;
        }
        if (dy > 0 && Math.abs(dy) > Math.abs(dx) * SWIPE_CLOSE_AXIS_RATIO) {
          swipe.axis = 'down';
          if (containerRef.current) {
            containerRef.current.style.willChange = 'transform';
          }
          if (swiperRef.current && !swiperRef.current.destroyed) {
            swiperRef.current.allowTouchMove = false;
          }
        } else {
          swipe.axis = 'other';
          swipe.active = false;
          return;
        }
      }

      if (swipe.axis === 'down') {
        const container = containerRef.current;
        const overlay = overlayRef.current;
        const offsetY = Math.max(0, dy);
        const progress = Math.min(1, offsetY / 320);
        if (container) {
          container.style.transition = 'none';
          container.style.transform = `translate3d(0, ${offsetY}px, 0) scale(${1 - progress * 0.06})`;
        }
        if (overlay) {
          overlay.style.transition = 'none';
          overlay.style.opacity = String(Math.max(0.25, 1 - progress * 0.72));
        }
      }
    },
    [resetSwipeStyles, restoreSwiperTouchMove],
  );

  const handleTouchEnd = useCallback(() => {
    restoreSwiperTouchMove();
    const swipe = swipeStateRef.current;
    if (!swipe.active) return;
    const { axis, lastDx, lastDy } = swipe;
    swipe.active = false;
    swipe.axis = null;

    if (axis !== 'down') return;

    if (
      lastDy > SWIPE_CLOSE_MIN_DY &&
      Math.abs(lastDy) > Math.abs(lastDx) * SWIPE_CLOSE_AXIS_RATIO
    ) {
      const container = containerRef.current;
      const overlay = overlayRef.current;
      if (container) {
        container.style.transition = 'transform 130ms ease-out';
        container.style.transform = `translate3d(0, ${Math.max(lastDy + 80, 200)}px, 0) scale(0.92)`;
      }
      if (overlay) {
        overlay.style.transition = 'opacity 130ms ease-out';
        overlay.style.opacity = '0';
      }
      if (swipeTimerRef.current !== null) {
        clearTimeout(swipeTimerRef.current);
      }
      swipeTimerRef.current = window.setTimeout(() => {
        swipeTimerRef.current = null;
        if (isMountedRef.current) {
          safeClose();
        }
      }, 130);
    } else {
      resetSwipeStyles(true);
    }
  }, [safeClose, resetSwipeStyles, restoreSwiperTouchMove]);

  const handleSwiperReady = useCallback(
    (swiper) => {
      swiperRef.current = swiper;
      syncSwiperKeyboard(menuOpenRef.current);
    },
    [syncSwiperKeyboard],
  );

  const handleZoomChange = useCallback((_swiper, scale) => {
    zoomScaleRef.current = Number(scale) || 1;
  }, []);

  const handleSlideChange = useCallback((s) => {
    zoomScaleRef.current = 1;
    setMenuOpen(false);
    setCurrent(s.activeIndex);
  }, []);

  const currentItem = items[current];
  const currentMeta = currentItem
    ? metaCacheRef.current.get(currentItem.key)?.data || null
    : null;
  const downloadHref = currentItem
    ? getDownloadHref(currentItem, currentMeta, {
        shareToken,
        shareAllowDownload,
      })
    : null;
  const isCurrentVideo = Boolean(currentMeta?.isVideo || currentItem?.isVideo);
  const downloadLabel = isCurrentVideo
    ? hasOriginalVideo(currentMeta)
      ? t('lightbox.downloadVideoOriginal')
      : t('lightbox.downloadVideo')
    : t('lightbox.downloadOriginal');

  const infoRows = useMemo(
    () =>
      buildInfoRows(currentItem, currentMeta, t, lang, {
        isShareMode,
        shareAllowDownload,
      }),
    [currentItem, currentMeta, t, lang, isShareMode, shareAllowDownload],
  );

  const showEditMenu = Boolean(
    canEdit && !isShareMode && (onSetCover || onSoftDelete) && currentItem,
  );

  const handleWebShare = useCallback(async () => {
    if (!canWebShare || !currentItem) return;
    const fallbackShareTitle = t('lightbox.shareFallbackTitle');
    const shareTitle = isShareMode
      ? fallbackShareTitle
      : sanitizeDisplayText(
          currentItem.name || folderPath || fallbackShareTitle,
          80,
        ) || fallbackShareTitle;
    const shareUrl =
      typeof window !== 'undefined' ? window.location.href : undefined;
    try {
      await navigator.share({
        title: shareTitle,
        url: shareUrl,
      });
    } catch (err) {
      if (err?.name === 'AbortError') return;
    }
  }, [canWebShare, currentItem, folderPath, isShareMode, t]);

  const handleActionSetCover = useCallback(() => {
    if (!currentItem?.key) return;
    setMenuOpen(false);
    menuTriggerRef.current?.focus();
    onSetCover?.(currentItem.key);
  }, [currentItem, onSetCover]);

  const handleActionSoftDelete = useCallback(() => {
    if (!currentItem) return;
    setMenuOpen(false);
    menuTriggerRef.current?.focus();
    onSoftDelete?.(currentItem);
  }, [currentItem, onSoftDelete]);

  const handleMenuTriggerKeyDown = useCallback((event) => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
      menuFocusTargetRef.current = 'first';
      setMenuOpen(true);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
      menuFocusTargetRef.current = 'last';
      setMenuOpen(true);
    }
  }, []);

  const handleActionMenuKeyDown = useCallback((event) => {
    const menuEl = menuRef.current;
    if (!menuEl) return;
    const menuItems = Array.from(
      menuEl.querySelectorAll('[role="menuitem"]:not(:disabled)'),
    );
    if (menuItems.length === 0) return;

    const currentIdx = menuItems.indexOf(document.activeElement);

    if (event.key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
      const nextIdx = currentIdx >= 0 ? (currentIdx + 1) % menuItems.length : 0;
      menuItems[nextIdx]?.focus();
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
      const prevIdx =
        currentIdx >= 0
          ? (currentIdx - 1 + menuItems.length) % menuItems.length
          : menuItems.length - 1;
      menuItems[prevIdx]?.focus();
    } else if (event.key === 'Home') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
      menuItems[0]?.focus();
    } else if (event.key === 'End') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
      menuItems[menuItems.length - 1]?.focus();
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      event.nativeEvent?.stopPropagation?.();
      setMenuOpen(false);
      menuTriggerRef.current?.focus();
    } else if (event.key === 'Tab') {
      setMenuOpen(false);
    }
  }, []);

  const handleContainerPointerDown = useCallback(
    (event) => {
      menuOpenOnPointerDownRef.current = menuOpen;
      backdropDownRef.current = {
        x: event.clientX,
        y: event.clientY,
      };
    },
    [menuOpen],
  );

  const handleContainerPointerCancel = useCallback(() => {
    backdropDownRef.current = null;
    menuOpenOnPointerDownRef.current = false;
  }, []);

  const handleContainerClick = useCallback(
    (event) => {
      event.stopPropagation();
      const down = backdropDownRef.current;
      backdropDownRef.current = null;
      if (menuOpenOnPointerDownRef.current) {
        menuOpenOnPointerDownRef.current = false;
        return;
      }
      if (
        down &&
        (Math.abs(event.clientX - down.x) > 8 ||
          Math.abs(event.clientY - down.y) > 8)
      ) {
        return;
      }
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (
        target.closest(
          'img, video, button, a, [role="menu"], [role="menuitem"], [data-no-backdrop-close="true"]',
        )
      ) {
        return;
      }
      const isBackdrop =
        target === containerRef.current ||
        target.classList.contains(styles.container) ||
        target.classList.contains(styles.swiper) ||
        target.classList.contains('swiper-wrapper') ||
        target.classList.contains(styles.slide) ||
        target.classList.contains(styles.zoomContainer) ||
        target.classList.contains(styles.videoWrap);
      if (isBackdrop) {
        safeClose();
      }
    },
    [safeClose],
  );

  const genericImageAlt = t('shareView.openImageAria');
  const parsedTotalCount = Number(totalCount);
  const hasKnownTotal =
    Number.isFinite(parsedTotalCount) && parsedTotalCount > 0;
  const resolvedTotal = hasKnownTotal
    ? Math.max(items.length, Math.floor(parsedTotalCount))
    : items.length;
  const showUnknownMoreSuffix =
    hasMore && !(hasKnownTotal && Math.floor(parsedTotalCount) > items.length);

  return (
    <div
      ref={overlayRef}
      className={styles.overlay}
      onClick={safeClose}
      onPointerUp={restoreSwiperTouchMove}
      onPointerCancel={restoreSwiperTouchMove}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
      aria-modal="true"
      role="dialog"
      aria-label={t('common.gallery')}
      tabIndex={-1}
    >
      <div
        ref={containerRef}
        className={styles.container}
        onPointerDown={handleContainerPointerDown}
        onPointerCancel={handleContainerPointerCancel}
        onClick={handleContainerClick}
      >
        {/* В DOM только текущий слайд и соседи: открытие и свайп не зависят
            от размера папки */}
        <LightboxCarousel
          items={items}
          current={current}
          metaCacheRef={metaCacheRef}
          metaVersion={metaVersion}
          shareToken={shareToken}
          genericImageAlt={genericImageAlt}
          prevEl={prevNavEl}
          nextEl={nextNavEl}
          onSwiperReady={handleSwiperReady}
          onZoomChange={handleZoomChange}
          onSlideChange={handleSlideChange}
          onRefreshStaleMeta={handleRefreshStaleMeta}
        />
        <button
          ref={setPrevNavEl}
          type="button"
          className={styles.navBtnPrev}
          aria-label={t('lightbox.prevAria')}
          data-no-swipe-close="true"
          disabled={current <= 0}
        >
          <ChevronLeft size={28} aria-hidden="true" />
        </button>
        <button
          ref={setNextNavEl}
          type="button"
          className={styles.navBtnNext}
          aria-label={t('lightbox.nextAria')}
          data-no-swipe-close="true"
          disabled={current >= items.length - 1}
        >
          <ChevronRight size={28} aria-hidden="true" />
        </button>
      </div>

      {items.length > 0 && (
        <div
          className={styles.counter}
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-no-swipe-close="true"
          onClick={(e) => e.stopPropagation()}
        >
          {current + 1} / {resolvedTotal}
          {showUnknownMoreSuffix ? '+' : ''}
        </div>
      )}

      <div
        className={styles.topBar}
        data-no-swipe-close="true"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          type="button"
          className={`${styles.controlBtn} ${infoOpen ? styles.controlBtnActive : ''}`}
          onClick={() => setInfoOpen((prev) => !prev)}
          aria-label={t('lightbox.infoAria')}
          aria-pressed={infoOpen}
          title={t('lightbox.infoTitle')}
        >
          <Info size={18} />
        </button>

        {canWebShare && (
          <button
            type="button"
            className={styles.controlBtn}
            onClick={handleWebShare}
            aria-label={t('lightbox.share')}
            title={t('lightbox.share')}
          >
            <Share2 size={18} />
          </button>
        )}

        {downloadHref ? (
          <a
            className={`${styles.controlBtn} ${styles.downloadBtn}`}
            href={downloadHref}
            target="_blank"
            rel="noreferrer noopener"
            aria-label={downloadLabel}
            title={downloadLabel}
          >
            <Hd size={20} />
          </a>
        ) : null}

        {showEditMenu && (
          <div ref={menuWrapRef} className={styles.menuWrap}>
            <button
              ref={menuTriggerRef}
              type="button"
              className={`${styles.controlBtn} ${menuOpen ? styles.controlBtnActive : ''}`}
              onClick={() => {
                menuFocusTargetRef.current = 'first';
                setMenuOpen((prev) => !prev);
              }}
              onKeyDown={handleMenuTriggerKeyDown}
              aria-label={t('lightbox.actionsAria')}
              aria-expanded={menuOpen}
              aria-haspopup="menu"
              aria-controls={menuOpen ? 'lightbox-actions-menu' : undefined}
              title={t('lightbox.actionsTitle')}
            >
              <MoreHorizontal size={18} />
            </button>

            {menuOpen && (
              <div
                ref={menuRef}
                id="lightbox-actions-menu"
                className={styles.actionMenu}
                role="menu"
                aria-label={t('lightbox.actionsAria')}
                onKeyDown={handleActionMenuKeyDown}
              >
                {onSetCover && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className={styles.actionMenuItem}
                    onClick={handleActionSetCover}
                  >
                    <Star size={15} aria-hidden="true" />
                    <span>{t('lightbox.setCover')}</span>
                  </button>
                )}
                {onSoftDelete && (
                  <button
                    type="button"
                    role="menuitem"
                    tabIndex={-1}
                    className={`${styles.actionMenuItem} ${styles.actionMenuDanger}`}
                    onClick={handleActionSoftDelete}
                  >
                    <Trash2 size={15} aria-hidden="true" />
                    <span>{t('lightbox.moveToTrash')}</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}

        <button
          type="button"
          onClick={safeClose}
          className={`${styles.controlBtn} ${styles.closeBtn}`}
          aria-label={t('common.close')}
          title={t('lightbox.closeTitle')}
        >
          <X size={18} />
        </button>
      </div>

      <aside
        className={`${styles.infoDrawer} ${infoOpen ? styles.infoDrawerOpen : ''}`}
        aria-hidden={!infoOpen}
        aria-label={t('lightbox.detailsAria')}
        data-no-swipe-close="true"
        onClick={(e) => e.stopPropagation()}
      >
        <div className={styles.infoHead}>
          <span className={styles.infoTitle}>{t('lightbox.detailsTitle')}</span>
          <button
            type="button"
            className={styles.infoClose}
            onClick={() => setInfoOpen(false)}
            aria-label={t('lightbox.detailsCloseAria')}
            tabIndex={infoOpen ? 0 : -1}
          >
            <X size={16} />
          </button>
        </div>

        {infoRows.length > 0 ? (
          <dl className={styles.infoList}>
            {infoRows.map((row) => (
              <div key={row.key} className={styles.infoRow}>
                <dt className={styles.infoLabel}>{row.label}</dt>
                <dd className={styles.infoValue}>{row.value}</dd>
              </div>
            ))}
          </dl>
        ) : (
          <p className={styles.infoEmpty}>{t('lightbox.detailsEmpty')}</p>
        )}
      </aside>
    </div>
  );
}
