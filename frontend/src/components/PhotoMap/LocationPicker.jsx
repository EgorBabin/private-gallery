import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Bookmark, BookmarkPlus, Check, MapPin, Trash2, X } from 'lucide-react';
import InfoHint from '../InfoHint/InfoHint';
import { useOnlineStatus } from '@/hooks/useOnlineStatus';
import { useI18n } from '@/i18n';
import { sanitizeDisplayText } from '@/utils/imageFormats';
import { isValidCoord } from '@/utils/mapMath';
import PhotoMap from './PhotoMap';
import styles from './LocationPicker.module.css';

const PLACE_MATCH_TOLERANCE_DEG = 0.0001;
const DEFAULT_SAVED_PLACE_RADIUS_M = 500;
const PLACE_NAME_MAX_LENGTH = 80;

/* testable-helpers:start */
function roundCoord(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  const rounded = Math.round(num * 1e6) / 1e6;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function formatPickerCoords(lat, lon) {
  if (!isValidCoord(lat, lon)) return '';
  const formatPart = (val) => {
    const rounded = roundCoord(val);
    const trimmed = rounded.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
    const dotIdx = trimmed.indexOf('.');
    const decimals = dotIdx >= 0 ? trimmed.length - dotIdx - 1 : 0;
    return decimals >= 4 ? trimmed : rounded.toFixed(4);
  };
  return `${formatPart(lat)}, ${formatPart(lon)}`;
}

function isValidLocationCoord(lat, lon) {
  if (!isValidCoord(lat, lon)) return false;
  const latNum = Number(lat);
  const lonNum = Number(lon);
  if (Math.abs(latNum) < 1e-6 && Math.abs(lonNum) < 1e-6) {
    return false;
  }
  return true;
}

function normalizePickerValue(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const lat = raw.lat ?? raw.latitude;
  const lon = raw.lon ?? raw.longitude;
  if (!isValidLocationCoord(lat, lon)) return null;
  return {
    lat: roundCoord(lat),
    lon: roundCoord(lon),
  };
}

function parseCoordsInput(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw
    .trim()
    .replace(/^\(\s*/, '')
    .replace(/\s*\)$/, '')
    .trim();
  if (!trimmed) return null;

  const parts = trimmed.split(/[\s,;]+/).filter(Boolean);
  if (parts.length !== 2) return null;

  const numRe = /^[+-]?\d+(?:\.\d+)?$/;
  if (!numRe.test(parts[0]) || !numRe.test(parts[1])) {
    return null;
  }

  const lat = Number(parts[0]);
  const lon = Number(parts[1]);
  if (!isValidLocationCoord(lat, lon)) return null;
  return {
    lat: roundCoord(lat),
    lon: roundCoord(lon),
  };
}

function isPlaceMatchedToValue(
  place,
  value,
  toleranceDeg = PLACE_MATCH_TOLERANCE_DEG,
) {
  const normalized = normalizePickerValue(value);
  if (!normalized || !place || typeof place !== 'object') return false;
  const pLat = place.latitude ?? place.lat;
  const pLon = place.longitude ?? place.lon;
  if (!isValidLocationCoord(pLat, pLon)) return false;

  const dLat = Math.abs(Number(pLat) - normalized.lat);
  const rawDLon = Math.abs(Number(pLon) - normalized.lon);
  const dLon = Math.min(rawDLon, 360 - rawDLon);
  return dLat <= toleranceDeg && dLon <= toleranceDeg;
}

function findMatchingSavedPlace(
  places,
  value,
  toleranceDeg = PLACE_MATCH_TOLERANCE_DEG,
) {
  const normalized = normalizePickerValue(value);
  if (!normalized || !Array.isArray(places) || places.length === 0) {
    return null;
  }
  let best = null;
  let bestDist = Infinity;
  for (const place of places) {
    if (!isPlaceMatchedToValue(place, normalized, toleranceDeg)) continue;
    const pLat = Number(place.latitude ?? place.lat);
    const pLon = Number(place.longitude ?? place.lon);
    const dLat = pLat - normalized.lat;
    const rawDLon = Math.abs(pLon - normalized.lon);
    const dLon = Math.min(rawDLon, 360 - rawDLon);
    const dist = dLat * dLat + dLon * dLon;
    if (dist < bestDist) {
      bestDist = dist;
      best = place;
    }
  }
  return best;
}

function normalizePlaceName(raw, maxLen = PLACE_NAME_MAX_LENGTH) {
  if (raw === null || raw === undefined) return '';
  let clean = '';
  for (const ch of String(raw)) {
    const code = ch.charCodeAt(0);
    if (code === 10 || code === 13 || code === 9) {
      clean += ' ';
    } else if ((code >= 0 && code <= 31) || (code >= 127 && code <= 159)) {
      // skip control characters
    } else {
      clean += ch;
    }
  }
  const collapsed = clean.replace(/\s+/g, ' ').trim();
  if (!collapsed) return '';
  return collapsed.length > maxLen
    ? collapsed.slice(0, maxLen).trim()
    : collapsed;
}
function resolveInitialPickerMode(mapConfig, isOnline) {
  return Boolean(mapConfig) &&
    mapConfig.streetsEnabled !== false &&
    Boolean(isOnline)
    ? 'streets'
    : 'silhouette';
}
/* testable-helpers:end */

export function LocationPicker({
  value = null,
  onChange,
  places = [],
  onCreatePlace,
  onDeletePlace,
  points = [],
  mapConfig = null,
  canManagePlaces = false,
  allowClear = true,
  clearLabel = '',
  compact = false,
}) {
  const { t } = useI18n();
  const { isOnline } = useOnlineStatus();
  const coordsInputId = useId();
  const placeNameInputId = useId();

  const normalizedValue = useMemo(() => normalizePickerValue(value), [value]);
  const valueKey = normalizedValue
    ? `${normalizedValue.lat},${normalizedValue.lon}`
    : '';

  const validPlaces = useMemo(() => {
    if (!Array.isArray(places)) return [];
    return places.filter(
      (place) =>
        place &&
        typeof place === 'object' &&
        isValidLocationCoord(
          place.latitude ?? place.lat,
          place.longitude ?? place.lon,
        ) &&
        Boolean(normalizePlaceName(place.name)),
    );
  }, [places]);

  const [mapMode, setMapMode] = useState(() =>
    resolveInitialPickerMode(mapConfig, isOnline),
  );
  const [focusPoint, setFocusPoint] = useState(null);
  const [coordsText, setCoordsText] = useState(() =>
    normalizedValue
      ? formatPickerCoords(normalizedValue.lat, normalizedValue.lon)
      : '',
  );
  const [coordsError, setCoordsError] = useState('');

  const [saveFormOpen, setSaveFormOpen] = useState(false);
  const [placeNameDraft, setPlaceNameDraft] = useState('');
  const [savingPlace, setSavingPlace] = useState(false);
  const [saveError, setSaveError] = useState('');

  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [deletingPlaceId, setDeletingPlaceId] = useState(null);

  const focusSeqRef = useRef(0);
  const prevValueKeyRef = useRef(valueKey);
  const placeNameInputRef = useRef(null);
  const saveTriggerBtnRef = useRef(null);
  const mountedRef = useRef(true);
  const userToggledModeRef = useRef(false);
  const autoPromotedStreetsRef = useRef(
    resolveInitialPickerMode(mapConfig, isOnline) === 'streets',
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Wait for mapConfig to load before promoting to Streets so MAP_STREETS_ENABLED=false
  // never triggers a transient tile request, while keeping any manual user toggle sticky.
  useEffect(() => {
    if (
      userToggledModeRef.current ||
      autoPromotedStreetsRef.current ||
      !mapConfig
    ) {
      return;
    }
    if (mapConfig.streetsEnabled !== false && isOnline) {
      autoPromotedStreetsRef.current = true;
      setMapMode('streets');
    }
  }, [mapConfig, isOnline]);

  const handleMapModeChange = useCallback((nextMode) => {
    userToggledModeRef.current = true;
    setMapMode(nextMode);
  }, []);

  // Keep manual input synchronized ONLY when external valueKey actually changes
  // so blurring invalid text never wipes coordsError or reverts the user's draft.
  useEffect(() => {
    if (prevValueKeyRef.current === valueKey) return;
    prevValueKeyRef.current = valueKey;
    if (normalizedValue) {
      setCoordsText(
        formatPickerCoords(normalizedValue.lat, normalizedValue.lon),
      );
      setCoordsError('');
    } else {
      setCoordsText('');
      setCoordsError('');
      setSaveFormOpen(false);
      setSaveError('');
    }
  }, [valueKey, normalizedValue]);

  useEffect(() => {
    if (saveFormOpen) {
      placeNameInputRef.current?.focus();
    }
  }, [saveFormOpen]);

  const flyTo = useCallback((lat, lon, zoom = 14) => {
    focusSeqRef.current += 1;
    setFocusPoint({
      lat: roundCoord(lat),
      lon: roundCoord(lon),
      zoom,
      seq: focusSeqRef.current,
    });
  }, []);

  const handleSelectSavedPlace = useCallback(
    (place) => {
      const lat = roundCoord(place.latitude ?? place.lat);
      const lon = roundCoord(place.longitude ?? place.lon);
      if (!isValidLocationCoord(lat, lon)) return;
      setConfirmDeleteId(null);
      setCoordsError('');
      setCoordsText(formatPickerCoords(lat, lon));
      setSaveFormOpen(false);
      setSaveError('');
      onChange?.({ lat, lon });
      flyTo(lat, lon, 14);
    },
    [onChange, flyTo],
  );

  const handleMapPick = useCallback(
    (picked) => {
      const coords = normalizePickerValue(picked);
      if (!coords) return;
      setConfirmDeleteId(null);
      setCoordsError('');
      setCoordsText(formatPickerCoords(coords.lat, coords.lon));
      setSaveError('');
      onChange?.(coords);
    },
    [onChange],
  );

  const applyManualCoords = useCallback(
    (rawText) => {
      const trimmed = String(rawText || '').trim();
      if (!trimmed) {
        setCoordsError('');
        if (allowClear && normalizedValue) {
          onChange?.(null);
        }
        return true;
      }
      const parsed = parseCoordsInput(trimmed);
      if (!parsed) {
        setCoordsError(t('places.coordsInvalid'));
        return false;
      }
      setCoordsError('');
      setCoordsText(formatPickerCoords(parsed.lat, parsed.lon));
      onChange?.(parsed);
      flyTo(parsed.lat, parsed.lon, 14);
      return true;
    },
    [allowClear, normalizedValue, onChange, flyTo, t],
  );

  const handleCoordsChange = useCallback((event) => {
    const next = event.target.value;
    setCoordsText(next);
    if (!next.trim() || parseCoordsInput(next)) {
      setCoordsError('');
    }
  }, []);

  const handleCoordsPaste = useCallback(
    (event) => {
      const pasted = event.clipboardData?.getData('text') || '';
      const parsed = parseCoordsInput(pasted);
      if (!parsed) return;
      const input = event.currentTarget;
      const replacesAll =
        !input.value ||
        (input.selectionStart === 0 &&
          input.selectionEnd === input.value.length);
      if (!replacesAll) return;
      event.preventDefault();
      setCoordsError('');
      setCoordsText(formatPickerCoords(parsed.lat, parsed.lon));
      onChange?.(parsed);
      flyTo(parsed.lat, parsed.lon, 14);
    },
    [onChange, flyTo],
  );

  const handleCoordsKeyDown = useCallback(
    (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        applyManualCoords(coordsText);
      }
    },
    [applyManualCoords, coordsText],
  );

  const handleCoordsBlur = useCallback(() => {
    const trimmed = coordsText.trim();
    if (!trimmed) {
      if (allowClear && normalizedValue) {
        onChange?.(null);
      } else if (normalizedValue) {
        setCoordsText(
          formatPickerCoords(normalizedValue.lat, normalizedValue.lon),
        );
      }
      setCoordsError('');
      return;
    }
    const formattedCurrent = normalizedValue
      ? formatPickerCoords(normalizedValue.lat, normalizedValue.lon)
      : '';
    if (trimmed !== formattedCurrent) {
      applyManualCoords(trimmed);
    }
  }, [allowClear, applyManualCoords, coordsText, normalizedValue, onChange]);

  const handleClearPin = useCallback(() => {
    if (!allowClear) return;
    setCoordsText('');
    setCoordsError('');
    setSaveFormOpen(false);
    setPlaceNameDraft('');
    setSaveError('');
    setConfirmDeleteId(null);
    onChange?.(null);
  }, [allowClear, onChange]);

  const handleSaveCurrentPlace = useCallback(async () => {
    if (
      !canManagePlaces ||
      typeof onCreatePlace !== 'function' ||
      !normalizedValue ||
      savingPlace
    ) {
      return;
    }
    const cleanName = normalizePlaceName(placeNameDraft);
    if (!cleanName) return;

    setSavingPlace(true);
    setSaveError('');
    try {
      await onCreatePlace({
        name: cleanName,
        latitude: normalizedValue.lat,
        longitude: normalizedValue.lon,
        radiusM: DEFAULT_SAVED_PLACE_RADIUS_M,
      });
      if (!mountedRef.current) return;
      setPlaceNameDraft('');
      setSaveFormOpen(false);
    } catch (err) {
      if (!mountedRef.current) return;
      setSaveError(
        (typeof err?.message === 'string' && err.message.trim()) ||
          t('places.errorSave'),
      );
    } finally {
      if (mountedRef.current) {
        setSavingPlace(false);
      }
    }
  }, [
    canManagePlaces,
    onCreatePlace,
    normalizedValue,
    savingPlace,
    placeNameDraft,
    t,
  ]);

  const handleConfirmDeletePlace = useCallback(
    async (placeId) => {
      if (
        !canManagePlaces ||
        typeof onDeletePlace !== 'function' ||
        deletingPlaceId !== null
      ) {
        return;
      }
      setDeletingPlaceId(placeId);
      try {
        await onDeletePlace(placeId);
        if (!mountedRef.current) return;
        setConfirmDeleteId(null);
      } catch {
        // Parent displays error notification
      } finally {
        if (mountedRef.current) {
          setDeletingPlaceId(null);
        }
      }
    },
    [canManagePlaces, onDeletePlace, deletingPlaceId],
  );

  const matchedPlace = useMemo(
    () => findMatchingSavedPlace(validPlaces, normalizedValue),
    [validPlaces, normalizedValue],
  );

  const showPlacesSection = validPlaces.length > 0 || canManagePlaces;
  const canSaveAsPlace = Boolean(
    canManagePlaces && typeof onCreatePlace === 'function' && normalizedValue,
  );
  const canDeletePlaces = Boolean(
    canManagePlaces && typeof onDeletePlace === 'function',
  );
  const cleanDraftName = normalizePlaceName(placeNameDraft);

  return (
    <div className={`${styles.root} ${compact ? styles.rootCompact : ''}`}>
      {/* Saved Places Strip */}
      {showPlacesSection && (
        <div className={styles.placesSection}>
          <div className={styles.placesHeader}>
            <span className={styles.placesHeading}>
              <Bookmark className={styles.iconXs} aria-hidden="true" />
              <span>{t('places.heading')}</span>
              <InfoHint
                text={t('places.headingHint')}
                label={t('places.heading')}
                align="auto"
              />
            </span>

            {canSaveAsPlace && !saveFormOpen && (
              <button
                ref={saveTriggerBtnRef}
                type="button"
                className={styles.saveTriggerBtn}
                onClick={() => {
                  setSaveError('');
                  setSaveFormOpen(true);
                }}
              >
                <BookmarkPlus className={styles.iconXxs} aria-hidden="true" />
                <span>{t('places.saveCurrentBtn')}</span>
              </button>
            )}
          </div>

          {/* Inline Add Preset Form */}
          {canSaveAsPlace && saveFormOpen && (
            <div
              className={styles.savePlaceBox}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  e.target === placeNameInputRef.current
                ) {
                  e.preventDefault();
                  void handleSaveCurrentPlace();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  e.stopPropagation();
                  e.nativeEvent?.stopPropagation?.();
                  setSaveFormOpen(false);
                  setSaveError('');
                  window.requestAnimationFrame(() => {
                    saveTriggerBtnRef.current?.focus();
                  });
                }
              }}
            >
              <div className={styles.savePlaceRow}>
                <input
                  ref={placeNameInputRef}
                  id={placeNameInputId}
                  type="text"
                  maxLength={PLACE_NAME_MAX_LENGTH}
                  className={styles.savePlaceInput}
                  placeholder={t('places.namePlaceholder')}
                  aria-label={t('places.namePlaceholder')}
                  value={placeNameDraft}
                  onChange={(e) => {
                    setPlaceNameDraft(e.target.value);
                    if (saveError) setSaveError('');
                  }}
                  disabled={savingPlace}
                />
                <div className={styles.savePlaceBtns}>
                  <button
                    type="button"
                    className={styles.savePlaceSubmitBtn}
                    onClick={() => void handleSaveCurrentPlace()}
                    disabled={!cleanDraftName || savingPlace}
                  >
                    {savingPlace ? t('places.saving') : t('places.saveBtn')}
                  </button>
                  <button
                    type="button"
                    className={styles.savePlaceCancelBtn}
                    onClick={() => {
                      setSaveFormOpen(false);
                      setSaveError('');
                    }}
                    disabled={savingPlace}
                    aria-label={t('common.cancel')}
                    title={t('common.cancel')}
                  >
                    <X className={styles.iconXs} aria-hidden="true" />
                  </button>
                </div>
              </div>

              {saveError && (
                <p className={styles.errorText} role="alert">
                  {saveError}
                </p>
              )}
            </div>
          )}

          {validPlaces.length > 0 && (
            <div
              className={styles.placesStrip}
              role="group"
              aria-label={t('places.heading')}
            >
              {validPlaces.map((place) => {
                const isActive =
                  matchedPlace?.id !== undefined
                    ? matchedPlace.id === place.id
                    : isPlaceMatchedToValue(place, normalizedValue);
                const safeName = sanitizeDisplayText(place.name, 42);
                const isConfirming = confirmDeleteId === place.id;
                const isDeleting = deletingPlaceId === place.id;

                return (
                  <div
                    key={place.id ?? `${place.latitude},${place.longitude}`}
                    className={`${styles.placePill} ${
                      isActive ? styles.placePillActive : ''
                    } ${isConfirming ? styles.placePillConfirming : ''}`}
                  >
                    <button
                      type="button"
                      className={styles.placeSelectBtn}
                      aria-pressed={isActive}
                      onClick={() => handleSelectSavedPlace(place)}
                      disabled={isDeleting}
                    >
                      <MapPin
                        className={styles.placePinIcon}
                        aria-hidden="true"
                      />
                      <span className={styles.placeName}>{safeName}</span>
                    </button>

                    {canDeletePlaces && !isConfirming && (
                      <button
                        type="button"
                        className={styles.placeDeleteBtn}
                        aria-label={t('places.deleteAria', { name: safeName })}
                        title={t('places.deleteAria', { name: safeName })}
                        onClick={() => setConfirmDeleteId(place.id)}
                        disabled={deletingPlaceId !== null}
                      >
                        <X className={styles.iconXxs} aria-hidden="true" />
                      </button>
                    )}

                    {canDeletePlaces && isConfirming && (
                      <span className={styles.placeConfirmActions}>
                        <button
                          type="button"
                          className={styles.placeConfirmDeleteBtn}
                          aria-label={t('places.deleteAria', {
                            name: safeName,
                          })}
                          title={t('common.delete')}
                          onClick={() =>
                            void handleConfirmDeletePlace(place.id)
                          }
                          disabled={isDeleting}
                        >
                          <Trash2
                            className={styles.iconXxs}
                            aria-hidden="true"
                          />
                        </button>
                        <button
                          type="button"
                          className={styles.placeConfirmCancelBtn}
                          aria-label={t('common.cancel')}
                          title={t('common.cancel')}
                          onClick={() => setConfirmDeleteId(null)}
                          disabled={isDeleting}
                        >
                          <X className={styles.iconXxs} aria-hidden="true" />
                        </button>
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Interactive Dark-Blue PhotoMap (Silhouette <-> Streets) */}
      <div className={styles.mapFrame}>
        <PhotoMap
          pickMode
          interactive
          height={compact ? 220 : 270}
          mode={mapMode}
          onModeChange={handleMapModeChange}
          mapConfig={mapConfig}
          points={points}
          pickedPoint={normalizedValue}
          onPick={handleMapPick}
          focusPoint={focusPoint}
          className={styles.mapCanvas}
        />
      </div>

      {/* Manual Coordinates Input + Clear */}
      <div className={styles.controlsRow}>
        <div className={styles.coordsField}>
          <div className={styles.coordsLabelRow}>
            <label htmlFor={coordsInputId} className={styles.coordsLabel}>
              {t('places.coordsLabel')}
            </label>
            <InfoHint
              text={t('places.pickHint')}
              label={t('places.coordsInfoLabel')}
              align="auto"
            />
          </div>
          <div className={styles.coordsInputGroup}>
            <input
              id={coordsInputId}
              type="text"
              inputMode="decimal"
              autoComplete="off"
              spellCheck={false}
              className={`${styles.coordsInput} ${
                coordsError ? styles.coordsInputError : ''
              }`}
              placeholder={t('places.coordsPlaceholder')}
              value={coordsText}
              onChange={handleCoordsChange}
              onBlur={handleCoordsBlur}
              onKeyDown={handleCoordsKeyDown}
              onPaste={handleCoordsPaste}
              aria-invalid={coordsError ? 'true' : undefined}
            />
            {coordsText.trim() && (
              <button
                type="button"
                className={styles.applyCoordsBtn}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => applyManualCoords(coordsText)}
                aria-label={t('common.done')}
                title={t('common.done')}
              >
                <Check className={styles.iconXs} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>

        {allowClear && normalizedValue && (
          <div className={styles.quickActions}>
            <button
              type="button"
              className={styles.clearBtn}
              onClick={handleClearPin}
            >
              <X className={styles.iconXs} aria-hidden="true" />
              <span>{clearLabel || t('places.clearPoint')}</span>
            </button>
          </div>
        )}
      </div>

      {coordsError && (
        <p className={styles.errorText} role="alert">
          {coordsError}
        </p>
      )}
    </div>
  );
}

export default LocationPicker;
