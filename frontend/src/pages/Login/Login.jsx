import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Send } from 'lucide-react';

import BrandLogo from '@/components/BrandLogo/BrandLogo';
import { useCheckSession } from '@/hooks/useCheckSession';
import { useTitle } from '@/hooks/useTitle';
import { t as translateCurrent, useI18n } from '@/i18n';
import { notify } from '@/utils/notifications';
import { resolveSafeRedirect } from '@/utils/safeRedirect';
import styles from './Login.module.css';

// Вход через Telegram без виджета (без стороннего скрипта и iframe):
// переходим на oauth.telegram.org, он возвращает на /login с
// #tgAuthResult=<base64 JSON>, который мы сразу снимаем из hash и
// отправляем на бэкенд через POST /api/telegram (без утечки в GET-логи).
const TELEGRAM_OAUTH_URL = 'https://oauth.telegram.org/auth';
const TG_STATE_KEY = 'tg_auth_state';
const TG_REMEMBER_KEY = 'tg_auth_remember';
const TG_FIELDS = [
  'id',
  'first_name',
  'last_name',
  'username',
  'photo_url',
  'auth_date',
  'hash',
];

function notifyLoginError(code) {
  if (code === 'not_found') {
    notify({
      status: 'warning',
      title: translateCurrent('login.errorNotFoundTitle'),
      message: translateCurrent('login.errorNotFoundMessage'),
    });
    return;
  }
  notify({
    status: 'error',
    title: translateCurrent('login.errorFailedTitle'),
    message: translateCurrent('login.errorFailedMessage'),
  });
}

function decodeBase64Json(value) {
  const normalized = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

/** undefined — Telegram не возвращал результат, null — отказ или ошибка */
function readTelegramResult() {
  const match = window.location.hash.match(/tgAuthResult=([^&]+)/);
  if (!match) return undefined;
  try {
    const data = decodeBase64Json(decodeURIComponent(match[1]));
    return data && typeof data === 'object' && data.hash ? data : null;
  } catch {
    return null;
  }
}

function sessionStorageGet(key) {
  try {
    const value = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    return value;
  } catch {
    return null;
  }
}

function TelegramIcon() {
  return <Send className={styles.icon} aria-hidden="true" />;
}

// Логотип Google по правилам оформления кнопки входа; локальный SVG,
// без загрузки чего-либо с серверов Google
function GoogleIcon() {
  return (
    <svg className={styles.icon} viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

function YandexIcon({ lang }) {
  return (
    <span className={styles.yandexMark} aria-hidden="true">
      {lang === 'en' ? 'Y' : 'Я'}
    </span>
  );
}

export default function Login() {
  const { lang, configReady, t } = useI18n();
  useTitle(t('login.pageTitle'));

  const { authenticated, loading } = useCheckSession();
  const [remember, setRemember] = useState(true);
  const [pending, setPending] = useState(null);
  const [sessionExpiredNotice, setSessionExpiredNotice] = useState(false);
  const [searchParams, setSearchParams] = useSearchParams();
  const lastShownErrorRef = useRef('');
  const expiredHandledRef = useRef(false);
  const tgResultRef = useRef(undefined);
  const tgCapturedRef = useRef(false);
  const tgHandledRef = useRef(false);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Сразу забираем и очищаем #tgAuthResult из URL при монтировании
  // (не ждём /api/app-config, чтобы чувствительные данные не висели в hash).
  useEffect(() => {
    if (tgCapturedRef.current) return;
    tgCapturedRef.current = true;
    const result = readTelegramResult();
    if (result === undefined) return;
    tgResultRef.current = result;
    try {
      window.history.replaceState(
        window.history.state,
        '',
        window.location.pathname + window.location.search,
      );
    } catch {
      // ignore history errors
    }
  }, []);

  // ?error=... и ?reason=expired: ждём загрузки /api/app-config (configReady),
  // показываем уведомление на актуальном языке и убираем параметры из адреса
  useEffect(() => {
    if (!configReady) return;
    const code = searchParams.get('error');
    const reason = searchParams.get('reason');
    let mutated = false;
    const next = new URLSearchParams(searchParams);

    if (code) {
      if (lastShownErrorRef.current !== code) {
        lastShownErrorRef.current = code;
        notifyLoginError(code);
      }
      next.delete('error');
      mutated = true;
    } else {
      lastShownErrorRef.current = '';
    }

    if (reason === 'expired') {
      setSessionExpiredNotice(true);
      if (!expiredHandledRef.current) {
        expiredHandledRef.current = true;
        notify({
          status: 'info',
          message: translateCurrent('errors.sessionExpired'),
        });
      }
      next.delete('reason');
      mutated = true;
    }

    if (mutated) {
      setSearchParams(next, { replace: true });
    }
  }, [configReady, searchParams, setSearchParams]);

  useEffect(() => {
    if (!loading && authenticated) {
      sessionStorageGet(TG_STATE_KEY);
      sessionStorageGet(TG_REMEMBER_KEY);
      window.location.replace('/');
    }
  }, [loading, authenticated]);

  // «назад» из Яндекса/Telegram возвращает страницу из bfcache с нажатой кнопкой
  useEffect(() => {
    const onPageShow = (e) => {
      if (e.persisted) setPending(null);
    };
    window.addEventListener('pageshow', onPageShow);
    return () => window.removeEventListener('pageshow', onPageShow);
  }, []);

  // возврат с oauth.telegram.org — отправляем payload строго через POST JSON
  useEffect(() => {
    if (!configReady || tgHandledRef.current) return;
    const result = tgResultRef.current;
    if (result === undefined) return;
    tgHandledRef.current = true;
    tgResultRef.current = undefined;

    const state = sessionStorageGet(TG_STATE_KEY);
    const storedRemember = sessionStorageGet(TG_REMEMBER_KEY);
    if (!result || !state) {
      notifyLoginError('failed');
      return;
    }

    const payload = {
      state,
      remember: storedRemember !== '0',
    };
    for (const field of TG_FIELDS) {
      const value = result[field];
      if (value !== undefined && value !== null && value !== '') {
        payload[field] = String(value);
      }
    }

    // Не отменяем уже отправленный одноразовый POST в cleanup эффекта,
    // чтобы двойной цикл монтирования React 19 StrictMode не оборвал вход.
    setPending('telegram');

    fetch('/api/telegram', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(payload),
    })
      .then(async (res) => {
        const data = await res.json().catch(() => null);
        if (!isMountedRef.current) return;
        if (res.ok && data?.ok) {
          const dest = resolveSafeRedirect(data.redirectTo, '/');
          window.location.replace(dest);
          return;
        }
        setPending(null);
        notifyLoginError(data?.code === 'not_found' ? 'not_found' : 'failed');
      })
      .catch(() => {
        if (!isMountedRef.current) {
          return;
        }
        setPending(null);
        notifyLoginError('failed');
      });
  }, [configReady]);

  const startTelegram = async () => {
    setPending('telegram');
    try {
      const res = await fetch(
        `/api/telegram/state?remember=${remember ? '1' : '0'}`,
        { credentials: 'include', headers: { Accept: 'application/json' } },
      );
      const data = res.ok ? await res.json() : null;
      if (data && data.state === null) {
        window.location.replace('/');
        return;
      }
      if (!data?.state || !data?.botId) throw new Error('no state');

      sessionStorage.setItem(TG_STATE_KEY, data.state);
      sessionStorage.setItem(TG_REMEMBER_KEY, remember ? '1' : '0');
      const url = new URL(TELEGRAM_OAUTH_URL);
      url.searchParams.set('bot_id', data.botId);
      url.searchParams.set('origin', window.location.origin);
      url.searchParams.set('return_to', `${window.location.origin}/login`);
      window.location.assign(url.toString());
    } catch {
      if (isMountedRef.current) {
        setPending(null);
      }
      notifyLoginError('failed');
    }
  };

  const busy = pending !== null;
  const rememberQuery = remember ? '?remember=1' : '';
  const googleHref = `/api/google${rememberQuery}`;
  const yandexHref = `/api/yandex${rememberQuery}`;
  // переход по ссылке на OAuth: блокируем повторные нажатия
  const startRedirect = (provider) => (e) => {
    if (busy) {
      e.preventDefault();
      return;
    }
    setPending(provider);
  };

  return (
    <main className={styles.page}>
      <section className={styles.card} aria-labelledby="login-title">
        <div className={styles.brandEmblem}>
          <BrandLogo size={46} loading={busy} />
        </div>
        <h1 id="login-title" className={styles.title}>
          {t('login.title')}
        </h1>
        <p className={styles.subtitle}>{t('login.subtitle')}</p>

        {sessionExpiredNotice && (
          <p className={styles.sessionNotice} role="status" aria-live="polite">
            {t('errors.sessionExpired')}
          </p>
        )}

        <div className={styles.buttons}>
          <a
            className={`${styles.button} ${styles.google}`}
            href={googleHref}
            onClick={startRedirect('google')}
            aria-disabled={busy}
            aria-busy={pending === 'google'}
          >
            <GoogleIcon />
            {pending === 'google'
              ? t('login.redirectingGoogle')
              : t('login.continueWithGoogle')}
          </a>

          <button
            type="button"
            className={`${styles.button} ${styles.telegram}`}
            onClick={startTelegram}
            disabled={busy}
            aria-busy={pending === 'telegram'}
          >
            <TelegramIcon />
            {pending === 'telegram'
              ? t('login.redirectingTelegram')
              : t('login.continueWithTelegram')}
          </button>

          <a
            className={`${styles.button} ${styles.yandex}`}
            href={yandexHref}
            onClick={startRedirect('yandex')}
            aria-disabled={busy}
            aria-busy={pending === 'yandex'}
          >
            <YandexIcon lang={lang} />
            {pending === 'yandex'
              ? t('login.redirectingYandex')
              : t('login.continueWithYandex')}
          </a>
        </div>

        <label className={styles.checkbox}>
          <input
            type="checkbox"
            checked={remember}
            onChange={(e) => setRemember(e.target.checked)}
            disabled={busy}
          />
          {t('login.rememberMe')}
        </label>
      </section>
    </main>
  );
}
