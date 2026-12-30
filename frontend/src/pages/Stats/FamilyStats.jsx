import {
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  Film,
  FolderOpen,
  Image as ImageIcon,
  RefreshCw,
  Sparkles,
  Upload,
  Users,
  WifiOff,
} from 'lucide-react';
import AccountMenu from '@/components/AccountMenu/AccountMenu';
import BrandLogo from '@/components/BrandLogo/BrandLogo';
import { invalidateSessionCache } from '@/hooks/useCheckSession';
import { useTitle } from '@/hooks/useTitle';
import { formatNumber, useI18n } from '@/i18n';
import { parseApiResponse } from '@/utils/apiResponse';
import { formatDateTime, formatRelative } from '@/utils/formatTime';
import { invalidateAllGalleryCaches } from '@/utils/galleryCache';
import { sanitizeDisplayText } from '@/utils/imageFormats';
import { clearAllOfflineCaches } from '@/utils/offlinePreviewCache';
import { useOnlineStatus } from '../../hooks/useOnlineStatus';
import styles from './FamilyStats.module.css';

const FAMILY_STATS_API = '/api/gallery/stats';
const STATS_FETCH_TIMEOUT_MS = 8000;

const YearReviewModal = lazy(
  () => import('@/components/Memories/YearReviewModal'),
);

/* testable-helpers:start */
function toSafeInt(val) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

function toSafeIso(val) {
  if (!val) return null;
  const str = String(val).trim();
  if (!str) return null;
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? str : null;
}

function normalizeAlbumPath(raw) {
  return String(raw || '')
    .trim()
    .replace(/^\/+|\/+$/g, '');
}

function buildAlbumRoutePath(folderPath) {
  const clean = normalizeAlbumPath(folderPath);
  return clean ? `/${clean}` : '/';
}

// Строгий whitelist исключительно безопасных семейных полей (ZERO PII:
// никогда не читаем email, IP, устройства, telegramId, сессии и токены).
function sanitizeFamilyStatsData(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawTotals =
    src.totals && typeof src.totals === 'object' ? src.totals : {};

  const albums = toSafeInt(rawTotals.albums);
  const photos = toSafeInt(rawTotals.photos);
  const videos = toSafeInt(rawTotals.videos);
  const totalMedia =
    rawTotals.totalMedia !== undefined
      ? toSafeInt(rawTotals.totalMedia)
      : photos + videos;
  const membersCount = toSafeInt(rawTotals.membersCount);
  const onlineCount = toSafeInt(rawTotals.onlineCount);

  const rawMembers = Array.isArray(src.members) ? src.members : [];
  const members = rawMembers
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry, idx) => {
      const uploadedPhotos = toSafeInt(entry.uploadedPhotos);
      const uploadedVideos = toSafeInt(entry.uploadedVideos);
      const uploadedTotal =
        entry.uploadedTotal !== undefined
          ? toSafeInt(entry.uploadedTotal)
          : uploadedPhotos + uploadedVideos;
      return {
        id: entry.id ?? `member-${idx}`,
        username: String(entry.username || '').trim() || '?',
        online: Boolean(entry.online),
        lastSeenAt: toSafeIso(entry.lastSeenAt),
        lastLoginAt: toSafeIso(entry.lastLoginAt),
        uploadedPhotos,
        uploadedVideos,
        uploadedTotal,
      };
    });

  const rawRecent = Array.isArray(src.recentAlbums) ? src.recentAlbums : [];
  const recentAlbums = rawRecent
    .filter((entry) => entry && typeof entry === 'object')
    .map((entry) => {
      const folderPath = normalizeAlbumPath(entry.folderPath);
      const yearNum = Number(entry.year);
      return {
        folderPath,
        title: String(entry.title || '').trim() || folderPath,
        year: Number.isInteger(yearNum) && yearNum > 0 ? yearNum : null,
        photoCount: toSafeInt(entry.photoCount),
        videoCount: toSafeInt(entry.videoCount),
        lastUploadAt: toSafeIso(entry.lastUploadAt),
        lastUploaderName: entry.lastUploaderName
          ? String(entry.lastUploaderName).trim()
          : null,
      };
    })
    .filter((entry) => Boolean(entry.folderPath));

  return {
    totals: {
      albums,
      photos,
      videos,
      totalMedia,
      membersCount: membersCount || members.length,
      onlineCount,
    },
    members,
    recentAlbums,
  };
}

function sortMembersByActivity(members) {
  return (Array.isArray(members) ? members : []).slice().sort((a, b) => {
    if (Boolean(a.online) !== Boolean(b.online)) {
      return a.online ? -1 : 1;
    }
    const aTime = Date.parse(a.lastSeenAt || a.lastLoginAt || '') || 0;
    const bTime = Date.parse(b.lastSeenAt || b.lastLoginAt || '') || 0;
    if (aTime !== bTime) {
      return bTime - aTime;
    }
    return String(a.username || '').localeCompare(String(b.username || ''));
  });
}

function buildContributionRows(members) {
  const sorted = (Array.isArray(members) ? members : [])
    .slice()
    .sort((a, b) => {
      if (b.uploadedTotal !== a.uploadedTotal) {
        return b.uploadedTotal - a.uploadedTotal;
      }
      if (b.uploadedPhotos !== a.uploadedPhotos) {
        return b.uploadedPhotos - a.uploadedPhotos;
      }
      return String(a.username || '').localeCompare(String(b.username || ''));
    });

  const maxTotal = sorted.reduce(
    (max, item) => Math.max(max, item.uploadedTotal),
    0,
  );

  return sorted.map((member) => {
    const rawPct = maxTotal > 0 ? (member.uploadedTotal / maxTotal) * 100 : 0;
    const fillPct =
      member.uploadedTotal > 0 ? Math.max(6, Math.min(100, rawPct)) : 0;
    return {
      ...member,
      fillPct: Math.round(fillPct * 10) / 10,
    };
  });
}

function getMemberInitial(username) {
  const clean = String(username || '').trim();
  if (!clean) return '?';
  const chars = Array.from(clean);
  return (chars[0] || '?').toUpperCase();
}

function getAvatarToneIndex(key) {
  const str = String(key ?? '');
  let hash = 0;
  for (let i = 0; i < str.length; i += 1) {
    hash = (hash * 31 + str.charCodeAt(i)) >>> 0;
  }
  return hash % 5;
}
/* testable-helpers:end */

function extractReadOnlyMemberIds(raw) {
  const ids = new Set();
  const rawMembers = Array.isArray(raw?.members) ? raw.members : [];
  for (let idx = 0; idx < rawMembers.length; idx += 1) {
    const entry = rawMembers[idx];
    if (!entry || typeof entry !== 'object') continue;
    const role = String(entry.role || '')
      .trim()
      .toLowerCase();
    if (role === 'user') {
      ids.add(entry.id ?? `member-${idx}`);
    }
  }
  return ids;
}

const AVATAR_TONE_CLASSES = [
  styles.avatarTone0,
  styles.avatarTone1,
  styles.avatarTone2,
  styles.avatarTone3,
  styles.avatarTone4,
];

export default function FamilyStats() {
  const { lang, t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;
  useTitle(t('familyStats.title'));

  const nav = useNavigate();
  const { isOnline } = useOnlineStatus();

  const [stats, setStats] = useState(null);
  const [readOnlyMemberIds, setReadOnlyMemberIds] = useState(() => new Set());
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [offlineEmpty, setOfflineEmpty] = useState(false);
  const [yearReviewOpen, setYearReviewOpen] = useState(false);

  const abortRef = useRef(null);
  const requestSeqRef = useRef(0);
  const statsRef = useRef(stats);
  statsRef.current = stats;
  const isOnlineRef = useRef(isOnline);
  isOnlineRef.current = isOnline;
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const loadStats = useCallback(
    async ({ silent = false, forceOnline = false } = {}) => {
      abortRef.current?.abort();
      abortRef.current = null;

      if (
        !forceOnline &&
        (!isOnlineRef.current ||
          (typeof navigator !== 'undefined' && navigator.onLine === false))
      ) {
        if (!statsRef.current) {
          setOfflineEmpty(true);
          setLoadError(false);
        }
        setLoading(false);
        return;
      }

      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++requestSeqRef.current;
      let timedOut = false;
      const timeoutId = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, STATS_FETCH_TIMEOUT_MS);

      if (!silent) {
        setLoading(true);
      }
      setLoadError(false);
      setOfflineEmpty(false);

      try {
        const res = await fetch(FAMILY_STATS_API, {
          credentials: 'include',
          headers: { Accept: 'application/json' },
          signal: controller.signal,
        });

        if (
          !mountedRef.current ||
          requestSeqRef.current !== seq ||
          controller.signal.aborted
        ) {
          return;
        }

        if (res.status === 401) {
          invalidateSessionCache();
          invalidateAllGalleryCaches();
          void clearAllOfflineCaches({ preserveShell: true });
          nav('/login?reason=expired', { replace: true });
          return;
        }

        const { data } = await parseApiResponse(
          res,
          tRef.current('familyStats.errorLoad'),
        );
        if (
          !mountedRef.current ||
          requestSeqRef.current !== seq ||
          controller.signal.aborted
        ) {
          return;
        }

        setStats(sanitizeFamilyStatsData(data));
        setReadOnlyMemberIds(extractReadOnlyMemberIds(data));
        setLoadError(false);
        setOfflineEmpty(false);
      } catch (err) {
        if (!mountedRef.current || requestSeqRef.current !== seq) {
          return;
        }
        if (
          (err?.name === 'AbortError' || controller.signal.aborted) &&
          !timedOut
        ) {
          return;
        }
        if (
          !statsRef.current &&
          (timedOut || !err?.httpStatus) &&
          typeof navigator !== 'undefined' &&
          navigator.onLine === false
        ) {
          setOfflineEmpty(true);
        } else {
          setLoadError(true);
        }
      } finally {
        window.clearTimeout(timeoutId);
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
        if (mountedRef.current && requestSeqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [nav],
  );

  useEffect(() => {
    void loadStats();
  }, [loadStats]);

  useEffect(() => {
    const onNetworkRestored = () => {
      void loadStats({
        silent: Boolean(statsRef.current),
        forceOnline: true,
      });
    };
    window.addEventListener('pg:network-restored', onNetworkRestored);
    return () => {
      window.removeEventListener('pg:network-restored', onNetworkRestored);
    };
  }, [loadStats]);

  const sortedMembers = useMemo(
    () => (stats ? sortMembersByActivity(stats.members) : []),
    [stats],
  );
  const contributionRows = useMemo(
    () => (stats ? buildContributionRows(stats.members) : []),
    [stats],
  );
  const canShowYearReview = Boolean(
    stats && stats.totals.photos + stats.totals.videos >= 3,
  );

  return (
    <main className={styles.page}>
      <header className={styles.topHeader}>
        <div className={styles.headerLeft}>
          <Link
            to="/"
            className={styles.backLink}
            aria-label={t('nav.homeAria')}
            title={t('header.backToAlbums')}
          >
            <ArrowLeft className={styles.backArrow} aria-hidden="true" />
            <BrandLogo size={18} decorative />
            <span className={styles.backLinkText}>{t('common.albums')}</span>
          </Link>
        </div>

        <div className={styles.headerRight}>
          {canShowYearReview && (
            <button
              type="button"
              className={styles.yearReviewBtn}
              onClick={() => setYearReviewOpen(true)}
              disabled={!isOnline}
            >
              <Sparkles
                size={14}
                className={styles.yearReviewIcon}
                aria-hidden="true"
              />
              <span>{t('memories.yearReviewOpenFromStats')}</span>
            </button>
          )}
          <button
            type="button"
            className={styles.refreshBtn}
            onClick={() => void loadStats()}
            disabled={loading || !isOnline}
            aria-label={t('common.refresh')}
            title={t('common.refresh')}
          >
            <RefreshCw
              size={14}
              className={loading ? styles.spinIcon : undefined}
              aria-hidden="true"
            />
          </button>
          <AccountMenu />
        </div>
      </header>

      <div className={styles.hero}>
        <h1 className={styles.title}>{t('familyStats.title')}</h1>
        <p className={styles.subtitle}>{t('familyStats.subtitle')}</p>
      </div>

      {!stats && loading ? (
        <div className={styles.skeletonWrap} aria-hidden="true">
          <div className={styles.summaryGrid}>
            {[0, 1, 2, 3].map((idx) => (
              <div
                key={idx}
                className={`${styles.statTile} ${styles.skeletonTile}`}
              >
                <div className={styles.skeletonLineSm} />
                <div className={styles.skeletonLineLg} />
              </div>
            ))}
          </div>
          <div className={`${styles.panel} ${styles.skeletonPanel}`} />
          <div className={`${styles.panel} ${styles.skeletonPanel}`} />
        </div>
      ) : !stats && offlineEmpty ? (
        <section className={styles.stateBox} role="status">
          <WifiOff size={24} className={styles.stateIcon} aria-hidden="true" />
          <p className={styles.stateText}>{t('offline.bannerText')}</p>
          <button
            type="button"
            className={styles.retryBtn}
            onClick={() => void loadStats()}
          >
            {t('familyStats.retry')}
          </button>
        </section>
      ) : !stats && loadError ? (
        <section className={styles.stateBox} role="alert">
          <p className={styles.stateText}>{t('familyStats.errorLoad')}</p>
          <button
            type="button"
            className={styles.retryBtn}
            onClick={() => void loadStats()}
          >
            {t('familyStats.retry')}
          </button>
        </section>
      ) : stats ? (
        <div className={styles.content}>
          {/* Top Summary Grid */}
          <section className={styles.summaryGrid}>
            <div className={styles.statTile}>
              <div className={styles.statHead}>
                <FolderOpen
                  size={15}
                  className={styles.statIcon}
                  aria-hidden="true"
                />
                <span className={styles.statLabel}>
                  {t('familyStats.totalAlbums')}
                </span>
              </div>
              <div className={styles.statValue}>
                {formatNumber(stats.totals.albums, lang)}
              </div>
            </div>

            <div className={styles.statTile}>
              <div className={styles.statHead}>
                <ImageIcon
                  size={15}
                  className={styles.statIcon}
                  aria-hidden="true"
                />
                <span className={styles.statLabel}>
                  {t('familyStats.totalPhotos')}
                </span>
              </div>
              <div className={styles.statValue}>
                {formatNumber(stats.totals.photos, lang)}
              </div>
            </div>

            <div className={styles.statTile}>
              <div className={styles.statHead}>
                <Film
                  size={15}
                  className={styles.statIcon}
                  aria-hidden="true"
                />
                <span className={styles.statLabel}>
                  {t('familyStats.totalVideos')}
                </span>
              </div>
              <div className={styles.statValue}>
                {formatNumber(stats.totals.videos, lang)}
              </div>
            </div>

            <div className={styles.statTile}>
              <div className={styles.statHead}>
                <Users
                  size={15}
                  className={styles.statIcon}
                  aria-hidden="true"
                />
                <span className={styles.statLabel}>
                  {t('familyStats.totalMembers')}
                </span>
              </div>
              <div className={styles.statValueRow}>
                <span className={styles.statValue}>
                  {formatNumber(stats.totals.membersCount, lang)}
                </span>
                {stats.totals.onlineCount > 0 && (
                  <span className={styles.onlinePill}>
                    <span className={styles.onlineDot} aria-hidden="true" />
                    <span>
                      {t('familyStats.onlineNow', {
                        count: formatNumber(stats.totals.onlineCount, lang),
                      })}
                    </span>
                  </span>
                )}
              </div>
            </div>
          </section>

          <div className={styles.twoCol}>
            {/* Section — Active Family Members / Last Seen */}
            <section className={styles.panel}>
              <h2 className={styles.sectionTitle}>
                <Users size={16} aria-hidden="true" />
                <span>{t('familyStats.sectionMembers')}</span>
              </h2>

              {sortedMembers.length === 0 ? (
                <p className={styles.emptyText}>{t('stats.emptyMembers')}</p>
              ) : (
                <ul className={styles.memberList}>
                  {sortedMembers.map((member) => {
                    const safeName = sanitizeDisplayText(member.username, 60);
                    const toneClass =
                      AVATAR_TONE_CLASSES[
                        getAvatarToneIndex(member.id || safeName)
                      ];
                    const lastActivity =
                      member.lastSeenAt || member.lastLoginAt;

                    return (
                      <li key={member.id} className={styles.memberRow}>
                        <div
                          className={`${styles.avatar} ${toneClass}`}
                          aria-hidden="true"
                        >
                          <span>{getMemberInitial(safeName)}</span>
                          {member.online && (
                            <span className={styles.avatarOnlineDot} />
                          )}
                        </div>

                        <div className={styles.memberInfo}>
                          <span className={styles.memberName}>{safeName}</span>
                          {member.online ? (
                            <span className={styles.statusOnline}>
                              {t('familyStats.statusOnline')}
                            </span>
                          ) : lastActivity ? (
                            <span
                              className={styles.statusMuted}
                              title={formatDateTime(lastActivity, lang)}
                            >
                              {t('familyStats.statusLastSeen', {
                                time: formatRelative(lastActivity, lang),
                              })}
                            </span>
                          ) : (
                            <span className={styles.statusMuted}>
                              {t('familyStats.statusNever')}
                            </span>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            {/* Section — Who Uploaded How Much */}
            <section className={styles.panel}>
              <h2 className={styles.sectionTitle}>
                <Upload size={16} aria-hidden="true" />
                <span>{t('familyStats.sectionUploads')}</span>
              </h2>

              {contributionRows.length === 0 ? (
                <p className={styles.emptyText}>{t('stats.emptyMembers')}</p>
              ) : (
                <ul className={styles.contribList}>
                  {contributionRows.map((member) => {
                    const safeName = sanitizeDisplayText(member.username, 60);
                    const toneClass =
                      AVATAR_TONE_CLASSES[
                        getAvatarToneIndex(member.id || safeName)
                      ];
                    const isViewOnly = readOnlyMemberIds.has(member.id);
                    const zeroUploadsLabel = isViewOnly
                      ? t('stats.viewOnlyNote')
                      : t('familyStats.uploadsZero');
                    const summaryLabel =
                      member.uploadedTotal > 0
                        ? t('familyStats.uploadsPhotosVideos', {
                            photos: formatNumber(member.uploadedPhotos, lang),
                            videos: formatNumber(member.uploadedVideos, lang),
                          })
                        : zeroUploadsLabel;

                    return (
                      <li key={member.id} className={styles.contribRow}>
                        <div className={styles.contribHead}>
                          <div className={styles.contribIdentity}>
                            <span
                              className={`${styles.avatarSm} ${toneClass}`}
                              aria-hidden="true"
                            >
                              {getMemberInitial(safeName)}
                            </span>
                            <span className={styles.memberName}>
                              {safeName}
                            </span>
                          </div>

                          <div
                            className={styles.contribCounts}
                            aria-label={summaryLabel}
                            title={summaryLabel}
                          >
                            {member.uploadedTotal === 0 ? (
                              <span className={styles.contribZero}>
                                {zeroUploadsLabel}
                              </span>
                            ) : (
                              <>
                                {member.uploadedPhotos > 0 && (
                                  <span
                                    className={styles.countChip}
                                    aria-hidden="true"
                                  >
                                    <ImageIcon size={12} />
                                    <span>
                                      {formatNumber(
                                        member.uploadedPhotos,
                                        lang,
                                      )}
                                    </span>
                                  </span>
                                )}
                                {member.uploadedVideos > 0 && (
                                  <span
                                    className={styles.countChip}
                                    aria-hidden="true"
                                  >
                                    <Film size={12} />
                                    <span>
                                      {formatNumber(
                                        member.uploadedVideos,
                                        lang,
                                      )}
                                    </span>
                                  </span>
                                )}
                              </>
                            )}
                          </div>
                        </div>

                        {!(isViewOnly && member.uploadedTotal === 0) && (
                          <div
                            className={styles.barTrack}
                            role="presentation"
                            aria-hidden="true"
                          >
                            <div
                              className={styles.barFill}
                              style={{ width: `${member.fillPct}%` }}
                            />
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>

          {/* Section — Recently Updated Albums */}
          <section className={styles.panel}>
            <h2 className={styles.sectionTitle}>
              <FolderOpen size={16} aria-hidden="true" />
              <span>{t('familyStats.sectionRecentAlbums')}</span>
            </h2>

            {stats.recentAlbums.length === 0 ? (
              <p className={styles.emptyText}>{t('familyStats.emptyRecent')}</p>
            ) : (
              <div className={styles.recentGrid}>
                {stats.recentAlbums.map((album) => {
                  const safeTitle = sanitizeDisplayText(album.title, 80);
                  const safeUploader = album.lastUploaderName
                    ? sanitizeDisplayText(album.lastUploaderName, 60)
                    : '';
                  const countParts = [];
                  if (album.photoCount > 0) {
                    countParts.push(
                      t('gallery.photoCountAria', {
                        count: formatNumber(album.photoCount, lang),
                      }),
                    );
                  }
                  if (album.videoCount > 0) {
                    countParts.push(
                      t('gallery.videoCountAria', {
                        count: formatNumber(album.videoCount, lang),
                      }),
                    );
                  }
                  const countsAria =
                    countParts.join(' · ') || t('gallery.emptyAlbumShort');

                  return (
                    <Link
                      key={album.folderPath}
                      to={buildAlbumRoutePath(album.folderPath)}
                      className={styles.albumCard}
                    >
                      <div className={styles.albumCardTop}>
                        <h3 className={styles.albumCardTitle}>{safeTitle}</h3>
                        {album.year && (
                          <span className={styles.yearBadge}>{album.year}</span>
                        )}
                      </div>

                      <div
                        className={styles.albumCardCounts}
                        aria-label={countsAria}
                        title={countsAria}
                      >
                        {album.photoCount > 0 && (
                          <span className={styles.countChip} aria-hidden="true">
                            <ImageIcon size={13} />
                            <span>{formatNumber(album.photoCount, lang)}</span>
                          </span>
                        )}
                        {album.videoCount > 0 && (
                          <span className={styles.countChip} aria-hidden="true">
                            <Film size={13} />
                            <span>{formatNumber(album.videoCount, lang)}</span>
                          </span>
                        )}
                        {album.photoCount === 0 && album.videoCount === 0 && (
                          <span className={styles.contribZero}>
                            {t('gallery.emptyAlbumShort')}
                          </span>
                        )}
                      </div>

                      <div className={styles.albumCardFoot}>
                        {album.lastUploadAt && (
                          <span
                            className={styles.albumTime}
                            title={formatDateTime(album.lastUploadAt, lang)}
                          >
                            {formatRelative(album.lastUploadAt, lang)}
                          </span>
                        )}
                        {safeUploader && (
                          <span className={styles.albumUploader}>
                            {t('familyStats.uploadedBy', {
                              name: safeUploader,
                            })}
                          </span>
                        )}
                      </div>
                    </Link>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      ) : null}

      {canShowYearReview && yearReviewOpen && (
        <Suspense fallback={null}>
          <YearReviewModal
            open={yearReviewOpen}
            onClose={() => setYearReviewOpen(false)}
            allowYearSwitch
          />
        </Suspense>
      )}
    </main>
  );
}
