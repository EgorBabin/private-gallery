import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link } from 'react-router-dom';
import {
  Check,
  Copy,
  ExternalLink,
  Images,
  MapPin,
  MapPinOff,
  Play,
  X,
} from 'lucide-react';
import { useDialogA11y } from '@/components/useDialogA11y';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { formatNumber, useI18n } from '@/i18n';
import { sanitizeDisplayText } from '@/utils/imageFormats';
import {
  buildExternalMapUrl,
  formatCoordinates,
  isValidCoord,
} from '@/utils/mapMath';
import { notify, notifyError } from '@/utils/notifications';
import { resolvePreviewSrc } from '@/utils/offlinePreviewCache';
import PhotoMap from './PhotoMap';
import styles from './PhotoMapModal.module.css';

const NEARBY_PLACE_RADIUS_M = 500;

/* testable-helpers:start */
function resolveModalDefaultMode(initialMode, streetsAllowed) {
  if (initialMode === 'silhouette') {
    return 'silhouette';
  }
  if (initialMode === 'streets') {
    return streetsAllowed ? 'streets' : 'silhouette';
  }
  return streetsAllowed ? 'streets' : 'silhouette';
}

function buildNearbyPlaceUrl(singleItem, label = '') {
  if (!singleItem || typeof singleItem !== 'object') return null;
  const lat = singleItem.latitude ?? singleItem.lat;
  const lon = singleItem.longitude ?? singleItem.lon;
  if (!isValidCoord(lat, lon)) return null;
  const latNum = Number(lat);
  const lonNum = Number(lon);
  if (Math.abs(latNum) < 1e-6 && Math.abs(lonNum) < 1e-6) {
    return null;
  }
  const roundedLat = Math.round(latNum * 1e6) / 1e6;
  const roundedLon = Math.round(lonNum * 1e6) / 1e6;
  const params = new URLSearchParams();
  params.set('lat', String(Object.is(roundedLat, -0) ? 0 : roundedLat));
  params.set('lon', String(Object.is(roundedLon, -0) ? 0 : roundedLon));
  params.set('radiusM', String(NEARBY_PLACE_RADIUS_M));
  const cleanLabel = sanitizeDisplayText(label || singleItem.label || '', 80);
  if (cleanLabel) {
    params.set('label', cleanLabel);
  }
  return `/map/place?${params.toString()}`;
}
/* testable-helpers:end */

async function copyCoordinatesText(text) {
  if (
    typeof navigator !== 'undefined' &&
    navigator.clipboard &&
    typeof navigator.clipboard.writeText === 'function'
  ) {
    try {
      await navigator.clipboard.writeText(text);
      return;
    } catch {
      // Fallback to execCommand below
    }
  }
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  let ok = false;
  try {
    textarea.select();
    ok = document.execCommand('copy');
  } finally {
    textarea.value = '';
    textarea.remove();
  }
  if (!ok) {
    throw new Error('copy failed');
  }
}

const ModalClusterThumb = memo(function ModalClusterThumb({
  item,
  isOnline,
  clickable,
  ariaLabel,
  onSelectItem,
}) {
  const directUrl = String(item.url || item.coverUrl || '').trim();
  const resolvedSrc = useMemo(
    () =>
      resolvePreviewSrc({
        key: item.key || item.previewKey,
        etag: item.etag || item.previewEtag,
        url: directUrl,
      }) || directUrl,
    [item.key, item.previewKey, item.etag, item.previewEtag, directUrl],
  );
  const [useDirectFallback, setUseDirectFallback] = useState(false);
  const [imgFailed, setImgFailed] = useState(false);
  const prevOnlineRef = useRef(isOnline);

  useEffect(() => {
    setUseDirectFallback(false);
    setImgFailed(false);
  }, [resolvedSrc]);

  useEffect(() => {
    const wasOnline = prevOnlineRef.current;
    prevOnlineRef.current = isOnline;
    if (!wasOnline && isOnline) {
      setUseDirectFallback(false);
      setImgFailed(false);
    }
  }, [isOnline]);

  const imgSrc = useDirectFallback ? directUrl : resolvedSrc;
  const showImage = Boolean(imgSrc) && !imgFailed;

  return (
    <button
      type="button"
      className={styles.thumbCard}
      disabled={!clickable}
      onClick={() => {
        if (clickable) onSelectItem(item);
      }}
      aria-label={ariaLabel}
    >
      {showImage ? (
        <img
          src={imgSrc}
          alt=""
          loading="lazy"
          decoding="async"
          className={styles.thumbImg}
          onError={() => {
            if (
              !useDirectFallback &&
              directUrl &&
              directUrl !== resolvedSrc &&
              isOnline &&
              (typeof navigator === 'undefined' || navigator.onLine !== false)
            ) {
              setUseDirectFallback(true);
            } else {
              setImgFailed(true);
            }
          }}
        />
      ) : (
        <span className={styles.thumbFallback} aria-hidden="true">
          <MapPin className={styles.iconSm} />
        </span>
      )}
      {item.isVideo && (
        <span className={styles.videoBadge} aria-hidden="true">
          <Play className={styles.iconXxs} />
        </span>
      )}
    </button>
  );
});

export function PhotoMapModal({
  open,
  onClose,
  title,
  subtitle,
  points = [],
  initialMode,
  focusPoint = null,
  mapConfig,
  singleItem = null,
  canEdit = false,
  onEditLocation,
  onClearLocation,
  onSelectItem,
}) {
  const { lang, t } = useI18n();
  const { isOnline } = useOnlineStatus();

  const dialogRef = useRef(null);
  const closeBtnRef = useRef(null);
  const mountedRef = useRef(true);

  const streetsAllowed = mapConfig?.streetsEnabled !== false && isOnline;

  const resolveDefaultMode = useCallback(
    () => resolveModalDefaultMode(initialMode, streetsAllowed),
    [initialMode, streetsAllowed],
  );

  const [mode, setMode] = useState(resolveDefaultMode);
  const [activeFocus, setActiveFocus] = useState(focusPoint);
  const [fitRequest, setFitRequest] = useState(null);
  const [activeCluster, setActiveCluster] = useState(null);
  const [copied, setCopied] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [clearing, setClearing] = useState(false);

  const prevOpenRef = useRef(false);
  const prevFocusSigRef = useRef('');
  const fitSeqRef = useRef(0);
  const resolveDefaultModeRef = useRef(resolveDefaultMode);
  resolveDefaultModeRef.current = resolveDefaultMode;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const focusLat = focusPoint?.lat ?? focusPoint?.latitude;
  const focusLon = focusPoint?.lon ?? focusPoint?.longitude;
  const focusZoom = focusPoint?.zoom;
  const focusSig = isValidCoord(focusLat, focusLon)
    ? `${Number(focusLat)},${Number(focusLon)},${focusZoom ?? ''}`
    : '';

  // Reset modal UI state ONLY on open/close transitions so parent re-renders
  // never wipe user pan/zoom, Silhouette/Streets mode, or clear confirmation.
  useEffect(() => {
    const wasOpen = prevOpenRef.current;
    prevOpenRef.current = Boolean(open);

    if (!open) {
      if (wasOpen) {
        setActiveCluster(null);
        setFitRequest(null);
        setCopied(false);
        setConfirmClear(false);
        setClearing(false);
        prevFocusSigRef.current = '';
      }
      return;
    }

    if (!wasOpen) {
      setMode(resolveDefaultModeRef.current());
      setActiveCluster(null);
      setFitRequest(null);
      setCopied(false);
      setConfirmClear(false);
      setClearing(false);
      prevFocusSigRef.current = focusSig;
      setActiveFocus(
        focusSig
          ? {
              lat: Number(focusLat),
              lon: Number(focusLon),
              zoom: focusZoom,
            }
          : null,
      );
    }
  }, [open, focusSig, focusLat, focusLon, focusZoom]);

  // Sync activeFocus while open ONLY when primitive focus coordinates actually change
  useEffect(() => {
    if (!open || !focusSig || focusSig === prevFocusSigRef.current) {
      return;
    }
    prevFocusSigRef.current = focusSig;
    setActiveFocus({
      lat: Number(focusLat),
      lon: Number(focusLon),
      zoom: focusZoom,
    });
  }, [open, focusSig, focusLat, focusLon, focusZoom]);

  useDialogA11y({
    open,
    containerRef: dialogRef,
    initialFocusRef: closeBtnRef,
    onClose,
    canClose: !clearing,
    closeOnEscape: false,
  });

  // Intercept Escape in capture phase so Lightbox underneath stays open
  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined;
    const onCaptureKeyDown = (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (typeof event.stopImmediatePropagation === 'function') {
        event.stopImmediatePropagation();
      }
      if (clearing) return;
      if (confirmClear) {
        setConfirmClear(false);
        return;
      }
      if (activeCluster) {
        setActiveCluster(null);
        return;
      }
      onClose?.();
    };
    document.addEventListener('keydown', onCaptureKeyDown, true);
    return () =>
      document.removeEventListener('keydown', onCaptureKeyDown, true);
  }, [open, clearing, confirmClear, activeCluster, onClose]);

  const effectivePoints = useMemo(() => {
    if (Array.isArray(points) && points.length > 0) {
      return points;
    }
    if (singleItem && isValidCoord(singleItem.latitude, singleItem.longitude)) {
      return [singleItem];
    }
    return [];
  }, [points, singleItem]);

  const singleCoordsText = useMemo(() => {
    if (!singleItem) return '';
    return formatCoordinates(singleItem.latitude, singleItem.longitude);
  }, [singleItem]);

  const externalUrl = useMemo(() => {
    if (!singleItem) return null;
    return buildExternalMapUrl(
      mapConfig?.externalLinkTemplate,
      singleItem.latitude,
      singleItem.longitude,
    );
  }, [singleItem, mapConfig?.externalLinkTemplate]);

  const nearbyPlaceUrl = useMemo(
    () => buildNearbyPlaceUrl(singleItem, subtitle || singleItem?.label || ''),
    [singleItem, subtitle],
  );

  const canEditThisLocation = Boolean(
    canEdit && isOnline && singleItem && typeof onEditLocation === 'function',
  );

  const canClearThisLocation = Boolean(
    canEdit &&
      singleItem &&
      !singleItem.isAlbumFallback &&
      typeof singleItem.key === 'string' &&
      singleItem.key.trim() &&
      typeof onClearLocation === 'function',
  );

  const handleCopyCoords = useCallback(async () => {
    if (!singleCoordsText) return;
    try {
      await copyCoordinatesText(singleCoordsText);
      if (!mountedRef.current) return;
      setCopied(true);
      notify({
        status: 'success',
        title: t('common.copied'),
        message: t('map.coordsCopied'),
      });
    } catch {
      notify({
        status: 'warning',
        message: t('common.copyManualWarning'),
      });
    }
  }, [singleCoordsText, t]);

  const handleConfirmClear = useCallback(async () => {
    if (!canClearThisLocation || clearing) return;
    setClearing(true);
    try {
      await onClearLocation(singleItem.key);
      if (!mountedRef.current) return;
      setConfirmClear(false);
    } catch (err) {
      if (mountedRef.current) {
        notifyError(err, t('map.clearLocationError'));
      }
    } finally {
      if (mountedRef.current) {
        setClearing(false);
      }
    }
  }, [canClearThisLocation, clearing, onClearLocation, singleItem, t]);

  const handleClusterSelect = useCallback(
    (cluster, mapMeta) => {
      if (!cluster || singleItem) return;
      const spread = Number(cluster.spreadDeg) || 0;
      const currentZoom = Number.isFinite(Number(mapMeta?.zoom))
        ? Number(mapMeta.zoom)
        : 0;
      if (cluster.items.length > 1 && spread > 0.0005 && currentZoom < 15.5) {
        fitSeqRef.current += 1;
        setFitRequest({
          points: cluster.items,
          minZoom: Math.min(16, currentZoom + 1.5),
          maxZoom: 16,
          seq: fitSeqRef.current,
        });
        setActiveCluster(null);
        return;
      }
      setActiveCluster(cluster);
    },
    [singleItem],
  );

  if (!open || typeof document === 'undefined') {
    return null;
  }

  const resolvedTitle =
    title || (singleItem ? t('map.lightboxModalTitle') : t('map.title'));

  return createPortal(
    <div
      className={styles.backdrop}
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !clearing) {
          onClose?.();
        }
      }}
    >
      <div
        ref={dialogRef}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="photo-map-modal-title"
        tabIndex={-1}
      >
        <header className={styles.header}>
          <div className={styles.headerText}>
            <h2 id="photo-map-modal-title" className={styles.title}>
              {resolvedTitle}
            </h2>
            {subtitle && <p className={styles.subtitle}>{subtitle}</p>}
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className={styles.closeBtn}
            onClick={() => {
              if (!clearing) onClose?.();
            }}
            disabled={clearing}
            aria-label={t('common.close')}
          >
            <X className={styles.iconSm} aria-hidden="true" />
          </button>
        </header>

        <div className={styles.mapWrap}>
          <PhotoMap
            points={effectivePoints}
            mode={mode}
            onModeChange={setMode}
            mapConfig={mapConfig}
            interactive
            focusPoint={activeFocus}
            fitRequest={fitRequest}
            selectedKey={activeCluster?.id || singleItem?.key || null}
            onClusterSelect={handleClusterSelect}
            height="100%"
            className={styles.mapCanvas}
          />
        </div>

        {/* Single-item footer bar (Lightbox photo view) */}
        {singleItem && singleCoordsText && (
          <footer className={styles.singleBar}>
            <div className={styles.singleInfo}>
              <div className={styles.coordsGroup}>
                <span className={styles.coordsLabel}>
                  <MapPin className={styles.iconXs} aria-hidden="true" />
                  <span>{t('map.coordinatesLabel')}</span>
                </span>
                <span className={styles.coordsValue}>{singleCoordsText}</span>
              </div>

              {singleItem.isAlbumFallback && (
                <span className={styles.fallbackBadge}>
                  {t('map.albumFallbackHint')}
                </span>
              )}
            </div>

            {!confirmClear ? (
              <div className={styles.singleActions}>
                {nearbyPlaceUrl && (
                  <Link
                    to={nearbyPlaceUrl}
                    className={styles.nearbyLink}
                    onClick={() => {
                      if (!clearing) onClose?.();
                    }}
                  >
                    <Images className={styles.iconXs} aria-hidden="true" />
                    <span>{t('map.viewAllNearby')}</span>
                  </Link>
                )}

                <button
                  type="button"
                  className={styles.actionBtn}
                  onClick={handleCopyCoords}
                >
                  {copied ? (
                    <Check className={styles.iconXs} aria-hidden="true" />
                  ) : (
                    <Copy className={styles.iconXs} aria-hidden="true" />
                  )}
                  <span>
                    {copied ? t('common.copied') : t('map.copyCoords')}
                  </span>
                </button>

                {externalUrl && (
                  <a
                    href={externalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={styles.actionBtn}
                  >
                    <ExternalLink
                      className={styles.iconXs}
                      aria-hidden="true"
                    />
                    <span>{t('map.openExternalMap')}</span>
                  </a>
                )}

                {canEditThisLocation && (
                  <button
                    type="button"
                    className={styles.editLocationBtn}
                    onClick={() => {
                      if (!clearing) onEditLocation(singleItem);
                    }}
                    disabled={clearing}
                  >
                    <MapPin className={styles.iconXs} aria-hidden="true" />
                    <span>
                      {singleItem.isAlbumFallback
                        ? t('map.addLocation')
                        : t('map.editLocation')}
                    </span>
                  </button>
                )}

                {canClearThisLocation && (
                  <button
                    type="button"
                    className={styles.dangerBtn}
                    onClick={() => setConfirmClear(true)}
                  >
                    <MapPinOff className={styles.iconXs} aria-hidden="true" />
                    <span>{t('map.clearLocationBtn')}</span>
                  </button>
                )}
              </div>
            ) : (
              <div className={styles.confirmRow} role="alert">
                <span className={styles.confirmText}>
                  {t('map.clearLocationConfirm')}
                </span>
                <div className={styles.confirmBtns}>
                  <button
                    type="button"
                    className={styles.actionBtn}
                    onClick={() => setConfirmClear(false)}
                    disabled={clearing}
                  >
                    {t('common.cancel')}
                  </button>
                  <button
                    type="button"
                    className={styles.dangerBtnSolid}
                    onClick={handleConfirmClear}
                    disabled={clearing}
                  >
                    {clearing ? t('common.loading') : t('common.delete')}
                  </button>
                </div>
              </div>
            )}
          </footer>
        )}

        {/* Multi-item album cluster thumbnail strip */}
        {!singleItem && activeCluster && (
          <section className={styles.clusterStrip} aria-live="polite">
            <div className={styles.clusterHead}>
              <div className={styles.clusterTitleGroup}>
                <span className={styles.clusterTitle}>
                  {activeCluster.label ||
                    t('map.clusterTitle', {
                      count: formatNumber(activeCluster.count, lang),
                    })}
                </span>
                {activeCluster.label && (
                  <span className={styles.clusterCountPill}>
                    {t('map.clusterTitle', {
                      count: formatNumber(activeCluster.count, lang),
                    })}
                  </span>
                )}
              </div>
              <button
                type="button"
                className={styles.stripCloseBtn}
                onClick={() => setActiveCluster(null)}
                aria-label={t('map.closePanel')}
              >
                <X className={styles.iconXs} aria-hidden="true" />
              </button>
            </div>

            <div className={styles.thumbRow}>
              {activeCluster.items.map((item, idx) => {
                const clickable =
                  typeof onSelectItem === 'function' && Boolean(item.key);
                const ariaLabel = clickable
                  ? t('map.openPhoto')
                  : item.label || item.albumTitle || t('common.album');

                return (
                  <ModalClusterThumb
                    key={item.key || `${activeCluster.id}-${idx}`}
                    item={item}
                    isOnline={isOnline}
                    clickable={clickable}
                    ariaLabel={ariaLabel}
                    onSelectItem={onSelectItem}
                  />
                );
              })}
            </div>
          </section>
        )}
      </div>
    </div>,
    document.body,
  );
}

export default PhotoMapModal;
