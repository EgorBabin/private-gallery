import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, Bell, BellOff, Globe } from 'lucide-react';
import styles from './Admin.module.css';
import userStyles from './Users.module.css';
import AdminNav from './AdminNav';
import AccountMenu from '@/components/AccountMenu/AccountMenu';
import InfoHint from '@/components/InfoHint/InfoHint';
import { useTitle } from '@/hooks/useTitle';
import { useCsrfFetch } from '@/hooks/useCsrfFetch';
import {
  invalidateSessionCache,
  useCheckSession,
} from '@/hooks/useCheckSession';
import { useUnsavedGuard } from '@/hooks/useUnsavedGuard';
import { useVibration } from '@/hooks/useVibration';
import { applyAppConfig, translate, useI18n } from '@/i18n';
import { parseApiResponse } from '@/utils/apiResponse';
import { invalidateAllGalleryCaches } from '@/utils/galleryCache';
import { notify, notifyError } from '@/utils/notifications';
import { clearAllOfflineCaches } from '@/utils/offlinePreviewCache';

const USERNAME_RE = /^[a-zA-Zа-яА-ЯёЁ_-]{3,64}$/;

const ROLE_KEYS = {
  user: 'roles.user',
  editor: 'roles.editor',
  admin: 'roles.admin',
};

const DEVICE_PLATFORM_KEYS = {
  desktop: 'admin.deviceDesktop',
  ios: 'admin.deviceIos',
  android: 'admin.deviceAndroid',
};

function formatPushPlatforms(platforms, t) {
  if (!Array.isArray(platforms)) return '';
  return platforms
    .filter(Boolean)
    .map((raw) => {
      const key = DEVICE_PLATFORM_KEYS[String(raw).trim().toLowerCase()];
      return key ? t(key) : raw;
    })
    .join(', ');
}

function roleBadgeClass(role) {
  if (role === 'admin') return `${styles.badge} ${styles.badgeAccent}`;
  if (role === 'editor') return `${styles.badge} ${styles.badgeEditor}`;
  return styles.badge;
}

// Правки копятся в черновике и уходят на сервер только по кнопке
// «Сохранить», поэтому сервер не проверяет недописанные значения.

const EMPTY_FORM = {
  username: '',
  emailText: '',
  telegramID: '',
  role: 'user',
};

function splitEmails(text) {
  return String(text || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function toDraft(user) {
  return {
    username: user.username || '',
    emailText: (user.email || []).join(', '),
    telegramID: user.telegramID || '',
    role: user.role || 'user',
    isActive: user.is_active !== false,
  };
}

/** Поля, отличающиеся от сохранённых, в формате тела PUT /api/users/:id. */
function buildPatch(user, draft) {
  const original = toDraft(user);
  const patch = {};
  if (draft.username.trim() !== original.username) {
    patch.username = draft.username.trim();
  }
  const emails = splitEmails(draft.emailText);
  if (emails.join(',') !== splitEmails(original.emailText).join(',')) {
    patch.email = emails;
  }
  if (draft.telegramID.trim() !== original.telegramID) {
    patch.telegramID = draft.telegramID.trim() || null;
  }
  if (draft.role !== original.role) {
    patch.role = draft.role;
  }
  if (draft.isActive !== original.isActive) {
    patch.is_active = draft.isActive;
  }
  return patch;
}

export default function UsersPage() {
  const { lang, appName, t, tp, setLanguageLocal } = useI18n();
  const tRef = useRef(t);
  tRef.current = t;

  useTitle(t('admin.usersTitle'));
  const nav = useNavigate();
  const csrfFetch = useCsrfFetch();
  const vibrate = useVibration();
  const { user: currentUser } = useCheckSession();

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

  const [users, setUsers] = useState([]);
  const [drafts, setDrafts] = useState({});
  const [rowErrors, setRowErrors] = useState({});
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [savingLang, setSavingLang] = useState(false);
  const [stripGpsOriginals, setStripGpsOriginals] = useState(null);
  const [stripGpsDerived, setStripGpsDerived] = useState(null);
  const [loadingSettings, setLoadingSettings] = useState(true);
  const [savingGpsPolicy, setSavingGpsPolicy] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [adding, setAdding] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [deletingId, setDeletingId] = useState(null);
  const fetchAbortRef = useRef(null);
  const fetchRequestIdRef = useRef(0);
  const settingsAbortRef = useRef(null);
  const settingsRequestIdRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      fetchAbortRef.current?.abort();
      fetchAbortRef.current = null;
      settingsAbortRef.current?.abort();
      settingsAbortRef.current = null;
    };
  }, []);

  const patches = useMemo(() => {
    const result = {};
    for (const user of users) {
      const draft = drafts[user.id];
      if (!draft) continue;
      const patch = buildPatch(user, draft);
      if (Object.keys(patch).length > 0) result[user.id] = patch;
    }
    return result;
  }, [users, drafts]);
  const dirtyCount = Object.keys(patches).length;
  const formDirty = Object.entries(form).some(
    ([key, value]) => value !== EMPTY_FORM[key],
  );

  useUnsavedGuard(dirtyCount > 0 || formDirty);

  const fetchUsers = useCallback(async () => {
    fetchAbortRef.current?.abort();
    const controller = new AbortController();
    fetchAbortRef.current = controller;
    const requestId = ++fetchRequestIdRef.current;
    setLoading(true);
    try {
      const res = await csrfFetch('/api/users', { signal: controller.signal });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        requestId !== fetchRequestIdRef.current
      ) {
        return;
      }
      if (handleAuthStatus(res.status)) {
        return;
      }
      const { data } = await parseApiResponse(
        res,
        tRef.current('admin.loadUsersError'),
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        requestId !== fetchRequestIdRef.current
      ) {
        return;
      }
      setUsers(Array.isArray(data?.users) ? data.users : []);
    } catch (e) {
      if (
        e?.name === 'AbortError' ||
        controller.signal.aborted ||
        !mountedRef.current ||
        requestId !== fetchRequestIdRef.current
      ) {
        return;
      }
      vibrate('false');
      notifyError(e, tRef.current('admin.loadUsersError'));
    } finally {
      if (mountedRef.current && requestId === fetchRequestIdRef.current) {
        setLoading(false);
      }
    }
  }, [csrfFetch, handleAuthStatus, vibrate]);

  const fetchSettings = useCallback(async () => {
    settingsAbortRef.current?.abort();
    const controller = new AbortController();
    settingsAbortRef.current = controller;
    const requestId = ++settingsRequestIdRef.current;
    setLoadingSettings(true);
    try {
      const res = await csrfFetch('/api/admin/settings', {
        signal: controller.signal,
      });
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        requestId !== settingsRequestIdRef.current
      ) {
        return;
      }
      if (handleAuthStatus(res.status)) {
        return;
      }
      const { data } = await parseApiResponse(
        res,
        tRef.current('admin.settingsLoadError'),
      );
      if (
        !mountedRef.current ||
        controller.signal.aborted ||
        requestId !== settingsRequestIdRef.current
      ) {
        return;
      }
      const nextOriginals = Boolean(
        data?.stripGpsOriginals ?? data?.stripGpsByDefault,
      );
      const nextDerived =
        typeof data?.stripGpsDerived === 'boolean'
          ? data.stripGpsDerived
          : true;
      setStripGpsOriginals(nextOriginals);
      setStripGpsDerived(nextDerived);
    } catch (e) {
      if (
        e?.name === 'AbortError' ||
        controller.signal.aborted ||
        !mountedRef.current ||
        requestId !== settingsRequestIdRef.current
      ) {
        return;
      }
      notifyError(e, tRef.current('admin.settingsLoadError'));
    } finally {
      if (mountedRef.current && requestId === settingsRequestIdRef.current) {
        setLoadingSettings(false);
      }
    }
  }, [csrfFetch, handleAuthStatus]);

  useEffect(() => {
    void fetchUsers();
    void fetchSettings();
  }, [fetchUsers, fetchSettings]);

  const handleGpsPolicyChange = async ({
    nextOriginals = stripGpsOriginals,
    nextDerived = stripGpsDerived,
  }) => {
    if (
      stripGpsOriginals === null ||
      stripGpsDerived === null ||
      savingGpsPolicy ||
      loadingSettings
    ) {
      return;
    }
    const originalsBool = Boolean(nextOriginals);
    const derivedBool = Boolean(nextDerived);
    if (
      stripGpsOriginals === originalsBool &&
      stripGpsDerived === derivedBool
    ) {
      return;
    }
    setSavingGpsPolicy(true);
    try {
      const res = await csrfFetch('/api/admin/settings', {
        method: 'PUT',
        body: JSON.stringify({
          stripGpsOriginals: originalsBool,
          stripGpsDerived: derivedBool,
        }),
      });
      const { data } = await parseApiResponse(
        res,
        t('admin.settingsSaveError'),
      );
      if (!mountedRef.current) return;
      const resolvedOriginals =
        typeof data?.stripGpsOriginals === 'boolean'
          ? data.stripGpsOriginals
          : typeof data?.stripGpsByDefault === 'boolean'
            ? data.stripGpsByDefault
            : originalsBool;
      const resolvedDerived =
        typeof data?.stripGpsDerived === 'boolean'
          ? data.stripGpsDerived
          : derivedBool;
      setStripGpsOriginals(resolvedOriginals);
      setStripGpsDerived(resolvedDerived);
      vibrate('click');
      notify({
        status: 'success',
        title: t('admin.settingsSaved'),
        message: t('admin.gpsDefaultSaved'),
      });
    } catch (e) {
      if (!mountedRef.current) return;
      vibrate('false');
      notifyError(e, t('admin.settingsSaveError'));
    } finally {
      if (mountedRef.current) {
        setSavingGpsPolicy(false);
      }
    }
  };

  const handleLanguageChange = async (nextLang) => {
    if (savingLang || nextLang === lang) return;
    setSavingLang(true);
    try {
      const res = await csrfFetch('/api/admin/settings', {
        method: 'PUT',
        body: JSON.stringify({ language: nextLang }),
      });
      const { data } = await parseApiResponse(
        res,
        t('admin.settingsSaveError'),
      );
      if (!mountedRef.current) return;
      const resolvedLang = data?.language === 'en' ? 'en' : nextLang;
      if (data?.appName !== undefined || data?.appShortName !== undefined) {
        applyAppConfig({
          language: resolvedLang,
          ...(data?.appName !== undefined ? { appName: data.appName } : {}),
          ...(data?.appShortName !== undefined
            ? { appShortName: data.appShortName }
            : {}),
        });
      } else {
        setLanguageLocal(resolvedLang);
      }
      vibrate('click');
      notify({
        status: 'success',
        title: translate(resolvedLang, 'admin.settingsSaved'),
        message: translate(
          resolvedLang,
          resolvedLang === 'en' ? 'admin.langEn' : 'admin.langRu',
        ),
      });
    } catch (e) {
      if (!mountedRef.current) return;
      vibrate('false');
      notifyError(e, t('admin.settingsSaveError'));
    } finally {
      if (mountedRef.current) {
        setSavingLang(false);
      }
    }
  };

  const updateDraft = (user, field, value) => {
    setDrafts((prev) => ({
      ...prev,
      [user.id]: { ...(prev[user.id] || toDraft(user)), [field]: value },
    }));
    setRowErrors((prev) => {
      if (!(user.id in prev)) return prev;
      const next = { ...prev };
      delete next[user.id];
      return next;
    });
  };

  const handleSave = async () => {
    const entries = Object.entries(patches);
    if (entries.length === 0 || saving) return;
    setSaving(true);

    const errors = {};
    let saved = 0;
    for (const [id, patch] of entries) {
      try {
        const res = await csrfFetch(`/api/users/${id}`, {
          method: 'PUT',
          body: JSON.stringify(patch),
        });
        const { data } = await parseApiResponse(
          res,
          tRef.current('admin.updateUserError'),
        );
        if (!mountedRef.current) return;
        const updated = data?.user;
        setUsers((prev) =>
          prev.map((u) => {
            if (String(u.id) !== id || !updated) return u;
            const isDeactivated = updated.is_active === false;
            return {
              ...u,
              ...updated,
              pushDevices: isDeactivated
                ? 0
                : (updated.pushDevices ?? u.pushDevices ?? 0),
              pushPlatforms: isDeactivated
                ? []
                : (updated.pushPlatforms ?? u.pushPlatforms ?? []),
            };
          }),
        );
        setDrafts((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        saved += 1;
      } catch (e) {
        errors[id] = e?.message || tRef.current('admin.saveRowError');
      }
    }

    if (!mountedRef.current) return;
    setRowErrors(errors);
    setSaving(false);
    const failed = Object.keys(errors).length;
    if (failed === 0) {
      vibrate('click');
      notify({
        status: 'success',
        title: tRef.current('common.saved'),
        message:
          saved === 1
            ? tRef.current('admin.userSavedOne')
            : tRef.current('admin.usersSavedMany', { count: saved }),
      });
    } else {
      vibrate('warn');
      notify({
        status: 'warning',
        title: tRef.current('admin.partialSaveTitle'),
        message: tRef.current('admin.partialSaveMessage', { saved, failed }),
      });
    }
  };

  const handleDiscard = () => {
    setDrafts({});
    setRowErrors({});
  };

  async function handleDelete(user) {
    if (deletingId !== null) return;
    setDeletingId(user.id);
    try {
      const res = await csrfFetch(`/api/users/${user.id}`, {
        method: 'DELETE',
      });
      const { status } = await parseApiResponse(
        res,
        tRef.current('admin.deleteUserError'),
      );
      if (!mountedRef.current) return;
      setUsers((prev) => prev.filter((u) => u.id !== user.id));
      setDrafts((prev) => {
        const next = { ...prev };
        delete next[user.id];
        return next;
      });
      setRowErrors((prev) => {
        if (!(user.id in prev)) return prev;
        const next = { ...prev };
        delete next[user.id];
        return next;
      });
      setConfirmDeleteId(null);
      notify({ status, message: tRef.current('admin.userDeleted') });
    } catch (e) {
      if (!mountedRef.current) return;
      vibrate('false');
      notifyError(e, tRef.current('admin.deleteUserError'));
    } finally {
      if (mountedRef.current) {
        setDeletingId(null);
      }
    }
  }

  async function handleAdd(e) {
    e.preventDefault();
    if (adding) return;

    const trimmedUsername = form.username.trim();
    const emails = splitEmails(form.emailText);
    const trimmedTelegramId = form.telegramID.trim();
    const emailInvalid = emails.some(
      (addr) => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(addr),
    );
    const telegramInvalid =
      trimmedTelegramId.length > 0 && !/^\d{1,20}$/.test(trimmedTelegramId);

    if (!trimmedUsername || !USERNAME_RE.test(trimmedUsername)) {
      vibrate('warn');
      notify({
        status: 'warning',
        message: tRef.current('admin.usernameFormatHint'),
      });
      return;
    }
    if (emailInvalid || telegramInvalid) {
      vibrate('warn');
      notify({
        status: 'warning',
        message: tRef.current('admin.createUserError'),
      });
      return;
    }

    setAdding(true);
    try {
      const res = await csrfFetch('/api/users', {
        method: 'POST',
        body: JSON.stringify({
          username: trimmedUsername,
          email: emails,
          telegramID: trimmedTelegramId,
          role: form.role,
        }),
      });
      const { data, status } = await parseApiResponse(
        res,
        tRef.current('admin.createUserError'),
      );
      if (!mountedRef.current) return;
      if (data?.user) {
        setUsers((prev) => [
          ...prev,
          {
            ...data.user,
            pushDevices: Number(data.user.pushDevices) || 0,
            pushPlatforms: Array.isArray(data.user.pushPlatforms)
              ? data.user.pushPlatforms
              : [],
          },
        ]);
      }
      setForm(EMPTY_FORM);
      notify({
        status,
        message: tRef.current('admin.userCreated', {
          username: data?.user?.username || trimmedUsername,
        }),
      });
    } catch (err) {
      if (!mountedRef.current) return;
      vibrate('warn');
      notifyError(err, tRef.current('admin.createUserError'));
    } finally {
      if (mountedRef.current) {
        setAdding(false);
      }
    }
  }

  const gpsPolicyDisabled =
    stripGpsOriginals === null ||
    stripGpsDerived === null ||
    loadingSettings ||
    savingGpsPolicy;

  const fieldClass = (patch, key) =>
    patch && key in patch
      ? `${styles.field} ${styles.fieldChanged}`
      : styles.field;

  const addUsernameTrimmed = form.username.trim();
  const addUsernameInvalid =
    addUsernameTrimmed.length > 0 && !USERNAME_RE.test(addUsernameTrimmed);

  return (
    <main className={styles.page}>
      <AdminNav />

      <h1 className={styles.title}>{t('admin.usersTitle')}</h1>

      <section
        className={styles.settingsCard}
        aria-labelledby="gallery-settings-title"
      >
        <div className={styles.settingsHeader}>
          <h2 id="gallery-settings-title" className={styles.settingsTitle}>
            <Globe className={styles.settingsIcon} aria-hidden="true" />
            <span>{t('admin.settingsTitle')}</span>
          </h2>
          <div className={styles.envMeta}>
            <span className={styles.envMetaLabel}>
              {t('admin.appNameEnvLabel')}:
            </span>
            <span className={styles.envMetaValue}>{appName}</span>
          </div>
        </div>

        <div className={styles.settingsRow}>
          <span className={styles.settingsLabel}>
            {t('admin.languageLabel')}
          </span>
          <div
            className={styles.segmented}
            role="group"
            aria-label={t('admin.languageLabel')}
          >
            <button
              type="button"
              className={`${styles.segmentBtn} ${lang === 'ru' ? styles.segmentBtnActive : ''}`}
              aria-pressed={lang === 'ru'}
              disabled={savingLang}
              onClick={() => handleLanguageChange('ru')}
            >
              {t('admin.langRu')}
            </button>
            <button
              type="button"
              className={`${styles.segmentBtn} ${lang === 'en' ? styles.segmentBtnActive : ''}`}
              aria-pressed={lang === 'en'}
              disabled={savingLang}
              onClick={() => handleLanguageChange('en')}
            >
              {t('admin.langEn')}
            </button>
          </div>
        </div>

        <div
          className={userStyles.gpsSection}
          role="group"
          aria-label={t('admin.gpsDefaultLabel')}
        >
          <div className={userStyles.gpsSectionTitle}>
            {t('admin.gpsDefaultLabel')}
          </div>

          <div className={styles.settingsRow}>
            <div className={styles.settingsLabelWithHint}>
              <span className={styles.settingsLabel}>
                {t('admin.gpsOriginalsLabel')}
              </span>
              <InfoHint
                text={t('admin.gpsOriginalsHint')}
                label={t('admin.gpsOriginalsLabel')}
                align="auto"
              />
            </div>
            <div
              className={styles.segmented}
              role="group"
              aria-label={t('admin.gpsOriginalsLabel')}
            >
              <button
                type="button"
                className={`${styles.segmentBtn} ${stripGpsOriginals === false ? styles.segmentBtnActive : ''}`}
                aria-pressed={stripGpsOriginals === false}
                disabled={gpsPolicyDisabled}
                onClick={() => handleGpsPolicyChange({ nextOriginals: false })}
              >
                {t('admin.gpsStripNo')}
              </button>
              <button
                type="button"
                className={`${styles.segmentBtn} ${stripGpsOriginals === true ? styles.segmentBtnActive : ''}`}
                aria-pressed={stripGpsOriginals === true}
                disabled={gpsPolicyDisabled}
                onClick={() => handleGpsPolicyChange({ nextOriginals: true })}
              >
                {t('admin.gpsStripYes')}
              </button>
            </div>
          </div>

          <div className={`${styles.settingsRow} ${userStyles.settingsRowSub}`}>
            <div className={styles.settingsLabelWithHint}>
              <span className={styles.settingsLabel}>
                {t('admin.gpsDerivedLabel')}
              </span>
              <InfoHint
                text={t('admin.gpsDerivedHint')}
                label={t('admin.gpsDerivedLabel')}
                align="auto"
              />
            </div>
            <div
              className={styles.segmented}
              role="group"
              aria-label={t('admin.gpsDerivedLabel')}
            >
              <button
                type="button"
                className={`${styles.segmentBtn} ${stripGpsDerived === false ? styles.segmentBtnActive : ''}`}
                aria-pressed={stripGpsDerived === false}
                disabled={gpsPolicyDisabled}
                onClick={() => handleGpsPolicyChange({ nextDerived: false })}
              >
                {t('admin.gpsStripNo')}
              </button>
              <button
                type="button"
                className={`${styles.segmentBtn} ${stripGpsDerived === true ? styles.segmentBtnActive : ''}`}
                aria-pressed={stripGpsDerived === true}
                disabled={gpsPolicyDisabled}
                onClick={() => handleGpsPolicyChange({ nextDerived: true })}
              >
                {t('admin.gpsStripYes')}
              </button>
            </div>
          </div>

          {!loadingSettings && stripGpsDerived === false && (
            <div className={userStyles.gpsWarningBanner} role="alert">
              <AlertTriangle
                className={userStyles.gpsWarningIcon}
                aria-hidden="true"
              />
              <span>{t('admin.gpsDerivedShareWarning')}</span>
            </div>
          )}
        </div>
      </section>

      {(dirtyCount > 0 || saving) && (
        <div
          className={`${styles.saveBar} ${dirtyCount > 0 ? styles.saveBarDirty : ''}`}
          role="region"
          aria-label={t('admin.usersTitle')}
        >
          <span className={styles.saveBarText}>
            {saving
              ? t('common.saving')
              : t('admin.unsavedChanges', { count: dirtyCount })}
          </span>
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.button}
              onClick={handleDiscard}
              disabled={dirtyCount === 0 || saving}
            >
              {t('common.cancelAction')}
            </button>
            <button
              type="button"
              className={`${styles.button} ${styles.buttonPrimary}`}
              onClick={handleSave}
              disabled={dirtyCount === 0 || saving}
            >
              {t('common.save')}
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <p className={styles.empty}>{t('common.loading')}</p>
      ) : (
        <div className={styles.cards}>
          {users.map((user) => {
            const draft = drafts[user.id] || toDraft(user);
            const patch = patches[user.id];
            const error = rowErrors[user.id];
            const isSelf = Number(currentUser?.id) === Number(user.id);
            const pushDevices = Number(user.pushDevices) || 0;
            const pushPlatformsText = formatPushPlatforms(
              user.pushPlatforms,
              t,
            );
            const pushBadgeTitle =
              pushDevices > 0
                ? `${t('admin.notificationsLabel')}: ${tp('admin.devicesCount', pushDevices)}${pushPlatformsText ? ` (${pushPlatformsText})` : ''}`
                : `${t('admin.notificationsLabel')}: ${t('admin.notificationsOff')}`;
            const roleLabel = ROLE_KEYS[draft.role]
              ? t(ROLE_KEYS[draft.role])
              : draft.role;
            const cardClass = [
              styles.card,
              patch ? styles.cardDirty : '',
              error ? styles.cardError : '',
              !draft.isActive ? styles.cardInactive : '',
            ].join(' ');

            return (
              <div key={user.id} className={cardClass}>
                <div className={styles.cardHead}>
                  <span className={styles.cardName}>
                    #{user.id} {user.username}
                  </span>
                  <div className={styles.badges}>
                    <span className={roleBadgeClass(draft.role)}>
                      {roleLabel}
                    </span>
                    {pushDevices > 0 ? (
                      <span
                        className={`${styles.badge} ${styles.badgeOk}`}
                        title={pushBadgeTitle}
                      >
                        <Bell className={styles.badgeIcon} aria-hidden="true" />
                        <span>
                          {pushDevices}
                          {pushPlatformsText ? ` · ${pushPlatformsText}` : ''}
                        </span>
                      </span>
                    ) : (
                      <span
                        className={`${styles.badge} ${styles.badgeMuted}`}
                        title={pushBadgeTitle}
                      >
                        <BellOff
                          className={styles.badgeIcon}
                          aria-hidden="true"
                        />
                        <span>{t('admin.pushOffBadge')}</span>
                      </span>
                    )}
                    {isSelf && (
                      <span className={`${styles.badge} ${styles.badgeAccent}`}>
                        {t('admin.badgeYou')}
                      </span>
                    )}
                    {patch && (
                      <span className={`${styles.badge} ${styles.badgeWarn}`}>
                        {t('admin.badgeChanged')}
                      </span>
                    )}
                  </div>
                </div>

                <label className={fieldClass(patch, 'username')}>
                  {t('admin.fieldName')}
                  <input
                    className={styles.input}
                    value={draft.username}
                    disabled={saving}
                    onChange={(e) =>
                      updateDraft(user, 'username', e.target.value)
                    }
                  />
                </label>
                <label className={fieldClass(patch, 'email')}>
                  {t('admin.fieldEmailHint')}
                  <input
                    className={styles.input}
                    inputMode="email"
                    value={draft.emailText}
                    disabled={saving}
                    onChange={(e) =>
                      updateDraft(user, 'emailText', e.target.value)
                    }
                  />
                </label>
                <label className={fieldClass(patch, 'telegramID')}>
                  {t('admin.fieldTelegramId')}
                  <input
                    className={styles.input}
                    inputMode="numeric"
                    value={draft.telegramID}
                    disabled={saving}
                    onChange={(e) =>
                      updateDraft(user, 'telegramID', e.target.value)
                    }
                  />
                </label>
                <label className={fieldClass(patch, 'role')}>
                  {t('admin.fieldRole')}
                  <select
                    className={styles.select}
                    value={draft.role}
                    disabled={isSelf || saving}
                    onChange={(e) => updateDraft(user, 'role', e.target.value)}
                  >
                    <option value="user">{t('roles.user')}</option>
                    <option value="editor">{t('roles.editor')}</option>
                    <option value="admin">{t('roles.admin')}</option>
                  </select>
                </label>
                <label className={fieldClass(patch, 'is_active')}>
                  {t('admin.fieldAccess')}
                  <select
                    className={styles.select}
                    value={draft.isActive ? 'on' : 'off'}
                    disabled={isSelf || saving}
                    onChange={(e) =>
                      updateDraft(user, 'isActive', e.target.value === 'on')
                    }
                  >
                    <option value="on">{t('admin.accessActive')}</option>
                    <option value="off">{t('admin.accessDisabled')}</option>
                  </select>
                </label>

                {error && <div className={styles.errorText}>{error}</div>}

                {!isSelf && (
                  <div className={styles.actions}>
                    {confirmDeleteId === user.id ? (
                      <div className={styles.inlineConfirm} role="group">
                        <span className={styles.inlineConfirmText}>
                          {t('admin.confirmDeletePrompt', {
                            username: user.username,
                          })}
                        </span>
                        <div className={styles.inlineConfirmBtns}>
                          <button
                            type="button"
                            className={`${styles.button} ${styles.buttonSm}`}
                            onClick={() => setConfirmDeleteId(null)}
                            disabled={deletingId === user.id}
                          >
                            {t('common.cancel')}
                          </button>
                          <button
                            type="button"
                            className={`${styles.button} ${styles.buttonDanger} ${styles.buttonSm}`}
                            onClick={() => handleDelete(user)}
                            disabled={deletingId === user.id}
                          >
                            {deletingId === user.id
                              ? t('admin.deleting')
                              : t('common.delete')}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className={`${styles.button} ${styles.buttonDanger}`}
                        onClick={() => setConfirmDeleteId(user.id)}
                        disabled={deletingId !== null}
                      >
                        {t('common.delete')}
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      <section className={styles.section}>
        <h2 className={styles.sectionTitle}>{t('admin.addUserTitle')}</h2>
        <form className={styles.addForm} onSubmit={handleAdd}>
          <label className={styles.field}>
            {t('admin.fieldName')}
            <input
              className={styles.input}
              required
              disabled={adding}
              value={form.username}
              aria-describedby="add-user-name-hint"
              aria-invalid={addUsernameInvalid ? 'true' : undefined}
              onChange={(e) =>
                setForm((prev) => ({ ...prev, username: e.target.value }))
              }
            />
          </label>
          <label className={styles.field}>
            {t('admin.fieldEmailSimple')}
            <input
              className={styles.input}
              inputMode="email"
              disabled={adding}
              value={form.emailText}
              onChange={(e) =>
                setForm((prev) => ({ ...prev, emailText: e.target.value }))
              }
            />
          </label>
          <label className={styles.field}>
            {t('admin.fieldTelegramId')}
            <input
              className={styles.input}
              inputMode="numeric"
              disabled={adding}
              value={form.telegramID}
              onChange={(e) =>
                setForm((prev) => ({ ...prev, telegramID: e.target.value }))
              }
            />
          </label>
          <label className={styles.field}>
            {t('admin.fieldRole')}
            <select
              className={styles.select}
              disabled={adding}
              value={form.role}
              onChange={(e) =>
                setForm((prev) => ({ ...prev, role: e.target.value }))
              }
            >
              <option value="user">{t('roles.user')}</option>
              <option value="editor">{t('roles.editor')}</option>
              <option value="admin">{t('roles.admin')}</option>
            </select>
          </label>
          <button
            type="submit"
            className={`${styles.button} ${styles.buttonPrimary}`}
            disabled={adding || !addUsernameTrimmed || addUsernameInvalid}
          >
            {adding ? t('common.adding') : t('common.add')}
          </button>
        </form>
        <p
          id="add-user-name-hint"
          className={addUsernameInvalid ? styles.errorText : styles.fieldHint}
        >
          {t('admin.usernameFormatHint')}
        </p>
      </section>

      <footer className={styles.adminFooter}>
        <span className={styles.adminFooterHint}>
          {t('account.currentAccount')}
        </span>
        <AccountMenu placement="up" showName />
      </footer>
    </main>
  );
}
