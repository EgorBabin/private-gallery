import { useEffect, useSyncExternalStore } from 'react';
import { CheckCircle2 } from 'lucide-react';
import { formatBytes, useI18n } from '@/i18n';
import {
  formatEta,
  formatProgressPercent,
  formatUploadSpeed,
} from '@/utils/chunkedUpload';
import { sanitizeDisplayName, sanitizeDisplayText } from '@/utils/imageFormats';

function clampExactPercent(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.min(100, Math.max(0, num));
}

export function ProgressToastTitle({ store }) {
  const { t } = useI18n();
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const isServerProcessing = snap.phase === 'server_processing';
  const label = sanitizeDisplayText(
    snap.titleText || t('progressToast.defaultTitle'),
    24,
  );
  const exactPercent = clampExactPercent(snap.percent);
  const percentLabel = formatProgressPercent(exactPercent, snap.bytesTotal);
  const scale = exactPercent / 100;

  useEffect(() => {
    store.markMounted?.(true);
    return () => {
      store.markMounted?.(false);
    };
  }, [store]);

  const miniFillClass = [
    'sileoProgressMiniFill',
    isServerProcessing ? 'sileoProgressMiniFillSafe' : '',
    snap.indeterminate ? 'sileoProgressFillIndeterminate' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <span
      className={
        isServerProcessing
          ? 'sileoProgressTitle sileoProgressTitleSafe'
          : 'sileoProgressTitle'
      }
    >
      <span>{label}</span>
      {!snap.indeterminate && (
        <>
          <span className="sileoProgressTitleSep" aria-hidden="true">
            ·
          </span>
          <span className="sileoProgressTitlePct">{percentLabel}</span>
        </>
      )}
      <span className="sileoProgressMiniTrack" aria-hidden="true">
        <span
          className={miniFillClass}
          style={
            snap.indeterminate
              ? undefined
              : { transform: `scaleX(${scale.toFixed(4)})` }
          }
        />
      </span>
    </span>
  );
}

export function ProgressToastBody({ store }) {
  const { lang, t } = useI18n();
  const snap = useSyncExternalStore(store.subscribe, store.getSnapshot);
  const isServerProcessing = snap.phase === 'server_processing';
  const exactPercent = clampExactPercent(snap.percent);
  const percentLabel = formatProgressPercent(exactPercent, snap.bytesTotal);
  const scale = exactPercent / 100;
  const fileName = snap.fileName ? sanitizeDisplayName(snap.fileName, 34) : '';
  const detail = snap.detail ? sanitizeDisplayText(snap.detail, 120) : '';
  const retryHint = snap.retryHint
    ? sanitizeDisplayText(snap.retryHint, 90)
    : '';
  const guidanceText = sanitizeDisplayText(
    snap.guidance ||
      (isServerProcessing
        ? t('upload.calmBackgroundMessage')
        : t('upload.calmTransferGuidance')),
    150,
  );
  const counterText =
    Number.isFinite(snap.total) && snap.total > 1
      ? t('progressToast.counter', {
          current: Math.min(snap.total, Math.max(1, snap.current || 1)),
          total: snap.total,
        })
      : '';
  const bytesText =
    snap.bytesTotal > 0
      ? `${formatBytes(snap.bytesLoaded, lang)} / ${formatBytes(snap.bytesTotal, lang)}`
      : '';
  const speedText = formatUploadSpeed(snap.speedBytesPerSec);
  const etaText = formatEta(snap.etaSec);

  const fillClass = [
    'sileoProgressFill',
    isServerProcessing ? 'sileoProgressFillSafe' : '',
    snap.indeterminate ? 'sileoProgressFillIndeterminate' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div
      className={
        isServerProcessing
          ? 'sileoProgressBody sileoProgressBodySafe'
          : 'sileoProgressBody'
      }
    >
      {(detail || counterText) && (
        <div className="sileoProgressRow">
          <span className="sileoProgressDetail">{detail}</span>
          {counterText && (
            <span className="sileoProgressMeta">{counterText}</span>
          )}
        </div>
      )}

      {fileName && <div className="sileoProgressFile">{fileName}</div>}

      <div
        className="sileoProgressTrack"
        role="progressbar"
        aria-label={detail || t('progressToast.defaultTitle')}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={
          snap.indeterminate ? undefined : Math.round(exactPercent)
        }
        aria-valuetext={snap.indeterminate ? undefined : percentLabel}
      >
        <div
          className={fillClass}
          style={
            snap.indeterminate
              ? undefined
              : { transform: `scaleX(${scale.toFixed(4)})` }
          }
        />
      </div>

      {(bytesText || !snap.indeterminate) && (
        <div className="sileoProgressRow">
          <span className="sileoProgressMeta">{bytesText}</span>
          {!snap.indeterminate && (
            <span className="sileoProgressPercent">{percentLabel}</span>
          )}
        </div>
      )}

      {retryHint ? (
        <div className="sileoProgressRetry">{retryHint}</div>
      ) : (
        (speedText || etaText) && (
          <div className="sileoProgressRow">
            <span className="sileoProgressMeta">{speedText}</span>
            {etaText && (
              <span className="sileoProgressMeta">
                {t('progressToast.etaRemaining', { eta: etaText })}
              </span>
            )}
          </div>
        )
      )}

      {isServerProcessing ? (
        <div className="sileoProgressSafeBanner">
          <CheckCircle2
            className="sileoProgressSafeIcon"
            size={14}
            strokeWidth={2.2}
            aria-hidden="true"
          />
          <span>{guidanceText}</span>
        </div>
      ) : (
        guidanceText && <div className="sileoProgressHint">{guidanceText}</div>
      )}
    </div>
  );
}
