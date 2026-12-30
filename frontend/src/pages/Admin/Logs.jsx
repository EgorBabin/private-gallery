import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import styles from './Admin.module.css';
import logStyles from './Logs.module.css';
import AdminNav from './AdminNav';
import AccountMenu from '@/components/AccountMenu/AccountMenu';
import { invalidateSessionCache } from '@/hooks/useCheckSession';
import { useTitle } from '@/hooks/useTitle';
import { useI18n } from '@/i18n';
import { parseApiResponse } from '@/utils/apiResponse';
import { invalidateAllGalleryCaches } from '@/utils/galleryCache';
import { sanitizeDisplayText } from '@/utils/imageFormats';
import { notifyError } from '@/utils/notifications';
import { clearAllOfflineCaches } from '@/utils/offlinePreviewCache';
import { formatDateTime, formatRelative } from '@/utils/formatTime';

const PAGE_SIZE = 100;
const SEARCH_DEBOUNCE_MS = 400;

const CATEGORY_SPECS = [
  ['', 'admin.catAll'],
  ['auth', 'admin.catAuth'],
  ['security', 'admin.catSecurity'],
  ['admin', 'admin.catAdmin'],
  ['activity', 'admin.catActivity'],
  ['error', 'admin.catError'],
];

function buildFilterKey(activeSearch, category, onlyFailures, order) {
  return JSON.stringify([activeSearch, category, Boolean(onlyFailures), order]);
}

function badgeClass(item) {
  if (item.outcome === 'fail') return `${styles.badge} ${styles.badgeFail}`;
  if (item.outcome === 'ok') return `${styles.badge} ${styles.badgeOk}`;
  if (item.category === 'security')
    return `${styles.badge} ${styles.badgeWarn}`;
  return styles.badge;
}

export default function LogsPage() {
  const { lang, t } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;

  useTitle(t('admin.logsTitle'));
  const nav = useNavigate();
  const [query, setQuery] = useState('');

  const handleAuthStatus = useCallback(
    (status) => {
      if (status === 401) {
        invalidateSessionCache();
        invalidateAllGalleryCaches();
        void clearAllOfflineCaches({ preserveShell: true });
        nav('/login?reason=expired', { replace: true });
        return true;
      }
      if (status === 403) {
        invalidateSessionCache();
        nav('/', { replace: true });
        return true;
      }
      return false;
    },
    [nav],
  );
  const [search, setSearch] = useState('');
  const [category, setCategory] = useState('');
  const [onlyFailures, setOnlyFailures] = useState(false);
  const [order, setOrder] = useState('desc');
  const [feed, setFeed] = useState({
    filterKey: '',
    items: [],
    nextCursor: null,
    hasLoaded: false,
    loadError: false,
    loadMoreError: false,
  });
  const [loading, setLoading] = useState(false);
  const requestRef = useRef(0);
  const abortRef = useRef(null);
  const searchDebounceRef = useRef(null);
  const mountedRef = useRef(true);

  const activeFilterKey = useMemo(
    () => buildFilterKey(search, category, onlyFailures, order),
    [search, category, onlyFailures, order],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (searchDebounceRef.current !== null) {
        clearTimeout(searchDebounceRef.current);
        searchDebounceRef.current = null;
      }
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const categories = useMemo(
    () => CATEGORY_SPECS.map(([value, key]) => [value, t(key)]),
    [t],
  );
  const categoryLabels = useMemo(
    () => Object.fromEntries(categories.filter(([v]) => v)),
    [categories],
  );

  // поиск с задержкой, чтобы не дёргать сервер на каждую букву
  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === search) {
      return undefined;
    }
    const timer = setTimeout(() => {
      searchDebounceRef.current = null;
      setSearch(trimmed);
    }, SEARCH_DEBOUNCE_MS);
    searchDebounceRef.current = timer;
    return () => {
      clearTimeout(timer);
      if (searchDebounceRef.current === timer) {
        searchDebounceRef.current = null;
      }
    };
  }, [query, search]);

  const load = useCallback(
    async (fromCursor) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      const requestId = ++requestRef.current;
      const targetFilterKey = buildFilterKey(
        search,
        category,
        onlyFailures,
        order,
      );
      const isPagination = fromCursor !== null && fromCursor !== undefined;

      setLoading(true);
      setFeed((prev) => {
        if (!isPagination) {
          if (prev.filterKey !== targetFilterKey) {
            return {
              filterKey: targetFilterKey,
              items: [],
              nextCursor: null,
              hasLoaded: false,
              loadError: false,
              loadMoreError: false,
            };
          }
          return {
            ...prev,
            loadError: false,
            loadMoreError: false,
          };
        }
        return {
          ...prev,
          loadMoreError: false,
        };
      });

      try {
        const params = new URLSearchParams({ limit: String(PAGE_SIZE), order });
        if (search) params.set('q', search);
        if (category) params.set('category', category);
        if (onlyFailures) params.set('outcome', 'fail');
        if (isPagination) {
          params.set(order === 'asc' ? 'after' : 'before', String(fromCursor));
        }
        const res = await fetch(`/api/admin/logs?${params}`, {
          credentials: 'include',
          signal: controller.signal,
        });
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          requestId !== requestRef.current
        ) {
          return;
        }
        if (handleAuthStatus(res.status)) {
          return;
        }
        const { data } = await parseApiResponse(
          res,
          tRef.current('admin.loadLogsError'),
        );
        if (
          !mountedRef.current ||
          controller.signal.aborted ||
          requestId !== requestRef.current
        ) {
          return; // пришёл устаревший ответ
        }
        const page = Array.isArray(data?.items) ? data.items : [];
        const nextCursor = data?.nextCursor ?? null;
        setFeed((prev) => {
          const nextItems =
            !isPagination || prev.filterKey !== targetFilterKey
              ? page
              : (() => {
                  const seen = new Set(prev.items.map((entry) => entry.id));
                  return prev.items.concat(
                    page.filter((entry) => !seen.has(entry.id)),
                  );
                })();
          return {
            filterKey: targetFilterKey,
            items: nextItems,
            nextCursor,
            hasLoaded: true,
            loadError: false,
            loadMoreError: false,
          };
        });
      } catch (e) {
        if (
          e?.name === 'AbortError' ||
          controller.signal.aborted ||
          !mountedRef.current ||
          requestId !== requestRef.current
        ) {
          return;
        }
        setFeed((prev) => {
          if (isPagination && prev.filterKey === targetFilterKey) {
            // Сбой догрузки той же выборки — сохраняем прежние строки и курсор для повтора
            return {
              ...prev,
              loadMoreError: true,
            };
          }
          if (prev.filterKey !== targetFilterKey) {
            // Сбой при смене фильтра — сбрасываем прежний курсор и чужие строки
            return {
              filterKey: targetFilterKey,
              items: [],
              nextCursor: null,
              hasLoaded: false,
              loadError: true,
              loadMoreError: false,
            };
          }
          return {
            ...prev,
            loadError: true,
            loadMoreError: false,
          };
        });
        notifyError(e, tRef.current('admin.loadLogsError'));
      } finally {
        if (mountedRef.current && requestId === requestRef.current) {
          setLoading(false);
        }
      }
    },
    [search, category, onlyFailures, order, handleAuthStatus],
  );

  useEffect(() => {
    void load(null);
  }, [load]);

  const handleRefresh = () => {
    const trimmed = query.trim();
    if (searchDebounceRef.current !== null) {
      clearTimeout(searchDebounceRef.current);
      searchDebounceRef.current = null;
    }
    if (trimmed !== search) {
      setSearch(trimmed);
      return;
    }
    void load(null);
  };

  const isCurrentFeed = feed.filterKey === activeFilterKey;
  const visibleItems = isCurrentFeed ? feed.items : [];
  const activeNextCursor = isCurrentFeed ? feed.nextCursor : null;
  const hasLoadError = isCurrentFeed && feed.loadError;
  const hasLoadMoreError = isCurrentFeed && feed.loadMoreError;
  const hasLoadedCurrent = isCurrentFeed && feed.hasLoaded;

  return (
    <main className={styles.page}>
      <AdminNav />
      <div className={styles.cardHead}>
        <h1 className={styles.title}>{t('admin.logsTitle')}</h1>
        <button
          type="button"
          className={styles.button}
          onClick={handleRefresh}
          disabled={loading}
        >
          {t('common.refresh')}
        </button>
      </div>

      <div className={styles.filters}>
        <input
          className={styles.input}
          type="search"
          aria-label={t('admin.searchPlaceholder')}
          placeholder={t('admin.searchPlaceholder')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select
          className={styles.select}
          aria-label={t('admin.catAll')}
          value={category}
          onChange={(e) => setCategory(e.target.value)}
        >
          {categories.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        <select
          className={styles.select}
          aria-label={t('admin.orderNewest')}
          value={order}
          onChange={(e) => setOrder(e.target.value)}
        >
          <option value="desc">{t('admin.orderNewest')}</option>
          <option value="asc">{t('admin.orderOldest')}</option>
        </select>
      </div>
      <label className={logStyles.checkboxLabel}>
        <input
          type="checkbox"
          checked={onlyFailures}
          onChange={(e) => setOnlyFailures(e.target.checked)}
        />
        <span>{t('admin.onlyFailures')}</span>
      </label>

      {!loading && hasLoadError && visibleItems.length > 0 && (
        <div
          role="alert"
          className={styles.inlineConfirm}
          style={{ marginTop: 10 }}
        >
          <span className={styles.inlineConfirmText}>
            {t('admin.logsLoadError')}
          </span>
          <button
            type="button"
            className={`${styles.button} ${styles.buttonSm}`}
            onClick={() => void load(null)}
          >
            {t('common.retry')}
          </button>
        </div>
      )}

      <div className={styles.logList} style={{ marginTop: 10 }}>
        {visibleItems.map((item) => {
          const safeAction = sanitizeDisplayText(item.action, 120);
          const safeDetails = item.details
            ? sanitizeDisplayText(item.details, 280)
            : '';
          const safeEmail = item.email
            ? sanitizeDisplayText(item.email, 120)
            : t('admin.anonymousUser');
          const safeIp = item.ip ? sanitizeDisplayText(item.ip, 80) : null;
          const safeDevice = item.device
            ? sanitizeDisplayText(item.device, 120)
            : null;
          const safeMethod = item.method
            ? sanitizeDisplayText(item.method, 16)
            : '';
          const safePath = item.path ? sanitizeDisplayText(item.path, 180) : '';

          return (
            <div key={item.id} className={styles.logItem}>
              <div className={styles.logTop}>
                <span
                  className={styles.logTime}
                  title={formatRelative(item.createdAt, lang)}
                >
                  {formatDateTime(item.createdAt, lang)}
                </span>
                <span className={badgeClass(item)}>
                  {categoryLabels[item.category] ||
                    sanitizeDisplayText(item.category, 40)}
                </span>
                <span className={styles.logAction}>{safeAction}</span>
              </div>
              {safeDetails && (
                <div className={styles.logMeta}>{safeDetails}</div>
              )}
              <div className={styles.logMeta}>
                {[
                  safeEmail,
                  safeIp,
                  safeDevice,
                  safeMethod && safePath ? `${safeMethod} ${safePath}` : null,
                ]
                  .filter(Boolean)
                  .join(' · ')}
              </div>
            </div>
          );
        })}
      </div>

      {!loading && hasLoadError && visibleItems.length === 0 && (
        <div
          role="alert"
          className={styles.empty}
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <span className={styles.errorText}>{t('admin.logsLoadError')}</span>
          <button
            type="button"
            className={styles.button}
            onClick={() => void load(null)}
          >
            {t('common.retry')}
          </button>
        </div>
      )}
      {!loading &&
        !hasLoadError &&
        hasLoadedCurrent &&
        visibleItems.length === 0 && (
          <p className={styles.empty} role="status" aria-live="polite">
            {t('admin.logsEmpty')}
          </p>
        )}
      {loading && (
        <p className={styles.empty} role="status" aria-live="polite">
          {t('common.loading')}
        </p>
      )}
      {!loading && hasLoadMoreError && activeNextCursor && (
        <div
          role="alert"
          className={styles.empty}
          style={{
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 10,
          }}
        >
          <span className={styles.errorText}>{t('admin.logsLoadError')}</span>
          <button
            type="button"
            className={styles.button}
            onClick={() => void load(activeNextCursor)}
          >
            {t('common.retry')}
          </button>
        </div>
      )}
      {!loading && !hasLoadMoreError && activeNextCursor && (
        <button
          type="button"
          className={`${styles.button} ${styles.loadMore}`}
          onClick={() => void load(activeNextCursor)}
        >
          {t('admin.showMore')}
        </button>
      )}

      <footer className={styles.adminFooter}>
        <span className={styles.adminFooterHint}>
          {t('account.currentAccount')}
        </span>
        <AccountMenu placement="up" showName />
      </footer>
    </main>
  );
}
