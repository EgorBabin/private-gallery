import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import ru from '../src/i18n/ru.js';
import en from '../src/i18n/en.js';
import {
  applyAppConfig,
  formatBytes,
  formatNumber,
  getAppName,
  getAppShortName,
  getLang,
  getLocale,
  normalizeLanguage,
  refreshAppConfig,
  setLanguageLocal,
  subscribeI18n,
  t,
  tp,
  translate,
  translatePlural,
} from '../src/i18n/index.js';
import {
  formatDateTime,
  formatLongDate,
  formatLongDateTime,
  formatRelative,
  formatShortDate,
} from '../src/utils/formatTime.js';
import { formatEta, formatUploadSpeed } from '../src/utils/chunkedUpload.js';
import { sanitizeDisplayName } from '../src/utils/imageFormats.js';
import { getCsrfToken, invalidateCsrfToken } from '../src/utils/csrfToken.js';

function extractPlaceholders(str) {
  const found = new Set();
  const re = /\{([a-zA-Z0-9_]+)\}/g;
  let match;
  while ((match = re.exec(str)) !== null) {
    found.add(match[1]);
  }
  return Array.from(found).sort();
}

afterEach(() => {
  applyAppConfig({
    language: 'ru',
    appName: '',
    appShortName: '',
  });
});

describe('i18n dictionaries — 100% key and placeholder parity', () => {
  it('has identical key sets in ru.js and en.js with zero missing or extra keys', () => {
    const ruKeys = Object.keys(ru).sort();
    const enKeys = Object.keys(en).sort();

    const missingInEn = ruKeys.filter((k) => !(k in en));
    const extraInEn = enKeys.filter((k) => !(k in ru));

    assert.deepEqual(missingInEn, [], `Keys missing in en.js: ${missingInEn}`);
    assert.deepEqual(extraInEn, [], `Extra keys in en.js: ${extraInEn}`);
    assert.ok(ruKeys.length > 200, 'Expected full app dictionary');

    for (const key of ruKeys) {
      assert.equal(typeof ru[key], 'string', `ru['${key}'] must be a string`);
      assert.equal(typeof en[key], 'string', `en['${key}'] must be a string`);
      assert.ok(ru[key].trim().length > 0, `ru['${key}'] must be non-empty`);
      assert.ok(en[key].trim().length > 0, `en['${key}'] must be non-empty`);
    }
  });

  it('has 100% {placeholder} parity across every key in ru.js and en.js', () => {
    for (const key of Object.keys(ru)) {
      const ruPlaceholders = extractPlaceholders(ru[key]);
      const enPlaceholders = extractPlaceholders(en[key]);
      assert.deepEqual(
        enPlaceholders,
        ruPlaceholders,
        `Placeholder mismatch for '${key}': ru=${JSON.stringify(ruPlaceholders)} vs en=${JSON.stringify(enPlaceholders)}`,
      );
    }
  });

  it('includes release UI keys and omits obsolete lightbox.videoQualityAria', () => {
    assert.equal('lightbox.videoQualityAria' in ru, false);
    assert.equal('lightbox.videoQualityAria' in en, false);
    for (const key of [
      'account.testPush',
      'account.testingPush',
      'account.testPushSentTitle',
      'account.testPushSentMessage',
      'admin.confirmDeletePrompt',
      'admin.confirmRevokePrompt',
      'admin.pushUpdatedRelative',
      'shortcuts.diagramStep1Title',
      'shortcuts.diagramStep1Meta',
      'shortcuts.diagramStep2Title',
      'shortcuts.diagramStep2Meta',
      'shortcuts.diagramStep3Title',
      'shortcuts.diagramStep3Meta',
      'shortcuts.diagramStep4Title',
      'shortcuts.diagramStep4Meta',
      'errors.unexpectedTitle',
      'errors.unexpectedMessage',
      'common.reload',
      'shareTarget.droppedFilesWarning',
      'shareTarget.offlineNotice',
      'shareTarget.retryLoad',
      'galleryEdit.daysLeftShort',
      'admin.statViews_one',
      'admin.statViews_few',
      'admin.statViews_many',
      'admin.statViews_other',
      'account.logoutCleanupWarning',
      'account.logoutCleanupRetry',
      'account.testPushNoSub',
      'upload.checkingDuplicates',
      'upload.checkFailedNotice',
      'upload.cancelUncertainNotice',
      'galleryView.loadError',
      'galleryView.staleCacheHint',
      'galleryView.loadMoreError',
      'shareView.loadError',
      'admin.logsLoadError',
      'offline.bannerText',
      'offline.bannerCachedHint',
      'offline.retry',
      'offline.reconnected',
      'offline.notCachedTile',
      'offline.videoUnavailableOffline',
      'install.firefoxAndroidHint',
      'install.firefoxAndroidStep1',
      'install.firefoxAndroidStep2',
      'install.firefoxDesktopHint',
      'install.safariMacHint',
      'install.manualGuideTitle',
      'install.manualGuideClose',
      'scale.label',
      'scale.compact',
      'scale.normal',
      'scale.large',
      'gallery.filterPhotos',
      'gallery.filterPhotosCount',
      'gallery.photoCountAria',
      'gallery.videoCountAria',
      'gallery.emptyAlbumShort',
      'gallery.openStats',
      'lightbox.moreActions',
      'lightbox.viewHdOriginal',
      'lightbox.exitHdOriginal',
      'lightbox.hdLoading',
      'lightbox.hdActiveBadge',
      'lightbox.downloadOriginal',
      'lightbox.shareItem',
      'lightbox.infoType',
      'lightbox.infoTypePhoto',
      'lightbox.infoTypeVideo',
      'lightbox.infoFormat',
      'lightbox.infoUploadedAt',
      'lightbox.infoUploader',
      'lightbox.infoAlbum',
      'lightbox.infoPosition',
      'lightbox.infoPositionValue',
      'lightbox.infoUnavailable',
      'lightbox.prevEdgeAria',
      'lightbox.nextEdgeAria',
      'shareModal.privateSectionTitle',
      'shareModal.privateSectionHint',
      'shareModal.privateLinkCopied',
      'shareModal.guestSectionTitle',
      'shareModal.guestWarningView',
      'shareModal.guestWarningViewAndDownload',
      'shareModal.scopeAll',
      'shareModal.scopeSelected',
      'shareModal.selectAll',
      'shareModal.clearSelection',
      'shareModal.selectedCounter',
      'shareModal.selectAtLeastOne',
      'shareModal.singleItemNotice',
      'shareModal.maxViewsLabel',
      'shareModal.maxViewsUnlimited',
      'shareModal.maxViewsOption',
      'shareModal.ttl1h',
      'shareModal.scopeBadgeAll',
      'shareModal.scopeBadgeSelected',
      'shareModal.scopeBadgeSingle',
      'shareModal.viewsWithLimit',
      'edit.reconcileButton',
      'edit.reconcileRunning',
      'edit.reconcileStarted',
      'edit.reconcileDone',
      'edit.reconcileError',
      'edit.reconcileConflict',
      'edit.dragAlbumAria',
      'edit.reorderAlbumsSaved',
      'edit.reorderAlbumsError',
      'adminControl.navLabel',
      'adminControl.title',
      'adminControl.subtitle',
      'adminControl.sectionTrash',
      'adminControl.sectionShares',
      'adminControl.sectionTokens',
      'adminControl.sectionBackups',
      'adminControl.emptyTrash',
      'adminControl.emptyShares',
      'adminControl.emptyTokens',
      'adminControl.emptyBackups',
      'adminControl.restoreBtn',
      'adminControl.purgeNowBtn',
      'adminControl.purgeConfirm',
      'adminControl.purgeSuccess',
      'adminControl.revokeBtn',
      'adminControl.revokeConfirm',
      'adminControl.backupNowBtn',
      'adminControl.backupStarted',
      'adminControl.backupRunning',
      'adminControl.backupDeleteConfirm',
      'adminControl.backupEncrypted',
      'adminControl.backupPlain',
      'adminControl.backupDisabledHint',
      'adminControl.backupScheduleHint',
      'adminControl.summaryTrash',
      'adminControl.summaryShares',
      'adminControl.summaryTokens',
      'adminControl.summaryBackups',
      'adminControl.daysLeft',
      'familyStats.navLabel',
      'familyStats.title',
      'familyStats.subtitle',
      'familyStats.totalAlbums',
      'familyStats.totalPhotos',
      'familyStats.totalVideos',
      'familyStats.totalMembers',
      'familyStats.onlineNow',
      'familyStats.sectionMembers',
      'familyStats.sectionUploads',
      'familyStats.sectionRecentAlbums',
      'familyStats.statusOnline',
      'familyStats.statusLastSeen',
      'familyStats.statusNever',
      'familyStats.uploadsPhotosVideos',
      'familyStats.uploadsZero',
      'familyStats.uploadedBy',
      'familyStats.emptyRecent',
      'familyStats.errorLoad',
      'familyStats.retry',
      'install.firefoxAndroidShareNote',
      'install.firefoxAndroidShareStep',
      'install.androidShareTitle',
      'install.androidChromeTip',
      'install.androidFirefoxShortcutsTip',
      'shortcuts.menuLabel',
      'shortcuts.androidSectionTitle',
      'shortcuts.androidChromeNote',
      'shortcuts.androidFirefoxNote',
      'upload.stripGpsLabel',
      'upload.stripGpsHintKeep',
      'upload.stripGpsHintStrip',
      'admin.gpsDefaultLabel',
      'admin.gpsDefaultHint',
      'admin.gpsDefaultKeep',
      'admin.gpsDefaultStrip',
      'admin.gpsDefaultSaved',
      'map.navLabel',
      'map.title',
      'map.subtitle',
      'map.homeCardTitle',
      'map.homeCardMeta',
      'map.homeCardOpen',
      'map.modeSilhouette',
      'map.modeStreets',
      'map.modeSilhouetteHint',
      'map.modeStreetsHint',
      'map.streetsUnavailable',
      'map.zoomIn',
      'map.zoomOut',
      'map.fitAll',
      'map.placesCount',
      'map.photosCount',
      'map.clusterTitle',
      'map.openPhoto',
      'map.openAlbum',
      'map.closePanel',
      'map.emptyTitle',
      'map.emptyDescription',
      'map.offlineSilhouetteNote',
      'map.albumMiniTitle',
      'map.albumExpand',
      'map.albumManualPinBadge',
      'map.albumPhotosOnMap',
      'map.lightboxAction',
      'map.lightboxModalTitle',
      'map.albumFallbackHint',
      'map.coordinatesLabel',
      'map.copyCoords',
      'map.coordsCopied',
      'map.openExternalMap',
      'map.clearLocationBtn',
      'map.clearLocationConfirm',
      'map.clearLocationSuccess',
      'map.clearLocationError',
      'map.editSectionTitle',
      'map.editMapEnabled',
      'map.editMapLabel',
      'map.editMapLabelPlaceholder',
      'map.editPickHint',
      'map.editPickedCoords',
      'map.editClearPin',
      'map.editSaveMap',
      'map.editSaved',
      'admin.gpsOriginalsLabel',
      'admin.gpsOriginalsHint',
      'admin.gpsDerivedLabel',
      'admin.gpsDerivedHint',
      'admin.gpsDerivedShareWarning',
      'admin.gpsStripYes',
      'admin.gpsStripNo',
      'nav.homeAria',
      'nav.refreshHomeAria',
      'nav.scrollTopAria',
      'nav.manageAlbums',
      'nav.editCurrentAlbum',
      'nav.adminSectionTitle',
      'memories.onThisDayChip',
      'memories.onThisDayChipMulti',
      'memories.onThisDayTitle',
      'memories.onThisDayYearsAgo',
      'memories.onThisDayToggleLabel',
      'memories.onThisDayToggleHint',
      'memories.onThisDayHide',
      'memories.onThisDayEmpty',
      'memories.randomAction',
      'memories.randomTitle',
      'memories.randomAnother',
      'memories.randomOpenAlbum',
      'memories.randomEmpty',
      'memories.randomError',
      'memories.yearReviewChip',
      'memories.yearReviewTitle',
      'memories.yearReviewOpenFromStats',
      'memories.yearReviewDismissSeason',
      'memories.yearReviewEmpty',
      'memories.yearReviewNext',
      'memories.yearReviewPrev',
      'memories.yearReviewClose',
      'memories.yearReviewSlideIntro',
      'memories.yearReviewSlideAlbums',
      'memories.yearReviewSlideMap',
      'memories.yearReviewSlideCaptions',
      'memories.yearReviewSlideCollage',
      'memories.yearReviewTotalMedia',
      'memories.yearReviewTopMonth',
      'memories.yearReviewCaptionedTitle',
      'memories.yearReviewPlacesCount',
      'memories.yearReviewViewsTotal',
      'lightbox.viewsLabel',
      'lightbox.viewsAria',
      'lightbox.captionAddAction',
      'lightbox.captionEditAction',
      'lightbox.captionModalTitle',
      'lightbox.captionPlaceholder',
      'lightbox.captionSave',
      'lightbox.captionClear',
      'lightbox.captionSaved',
      'lightbox.captionCleared',
      'lightbox.captionError',
      'lightbox.captionExpandAria',
      'lightbox.captionCollapseAria',
      'lightbox.captionCharsLeft',
      'drop.tabViewLink',
      'drop.tabDropLink',
      'drop.sectionTitle',
      'drop.sectionHint',
      'drop.maxFilesLabel',
      'drop.maxFilesOption',
      'drop.createBtn',
      'drop.createdTitle',
      'drop.createdNote',
      'drop.activeListTitle',
      'drop.emptyActive',
      'drop.progressBadge',
      'drop.revokeBtn',
      'drop.revokeConfirm',
      'drop.pageTitle',
      'drop.pageSubtitle',
      'drop.guestNameLabel',
      'drop.guestNamePlaceholder',
      'drop.remainingQuota',
      'drop.dropzoneHint',
      'drop.dropzoneSub',
      'drop.uploadBtn',
      'drop.uploading',
      'drop.successTitle',
      'drop.successBody',
      'drop.uploadMore',
      'drop.quotaReached',
      'drop.invalidOrExpired',
      'drop.expiresLabel',
      'drop.privacyFooter',
      'drop.controlSectionTitle',
      'drop.controlSummaryDrops',
      'drop.controlEmptyDrops',
      'upload.burstBanner',
      'upload.burstBadge',
      'upload.localDupBadge',
      'upload.removeLocalDups',
      'upload.previewAria',
      'upload.previewClose',
      'upload.previewRemove',
      'upload.softLimitTitle',
      'upload.softLimitBody',
      'upload.softLimitConfirm',
      'upload.curatedSoftPill',
      'upload.stripGpsHintManual',
      'upload.stripGpsHintAdminPolicy',
      'nav.manageShort',
      'album.filterAllShort',
      'places.title',
      'places.empty',
      'places.saveCurrentBtn',
      'places.namePlaceholder',
      'places.saveBtn',
      'places.saving',
      'places.savedToast',
      'places.deletedToast',
      'places.deleteAria',
      'places.errorSave',
      'places.errorDelete',
      'places.coordsPlaceholder',
      'places.coordsLabel',
      'places.coordsInvalid',
      'places.pickHint',
      'places.clearPoint',
      'edit.batchGeoBtn',
      'edit.batchGeoTitle',
      'edit.batchGeoHint',
      'edit.batchGeoApply',
      'edit.batchGeoClearBtn',
      'edit.batchGeoApplied',
      'edit.batchGeoCleared',
      'edit.batchGeoError',
      'edit.tileHasGpsAria',
      'edit.reconcileForceMeta',
      'edit.reconcileProgressRich',
      'edit.reconcileDoneRich',
      'map.viewAllAtPlace',
      'map.viewAllNearby',
      'map.savedPlacesHeading',
      'placeGallery.backToMap',
      'placeGallery.defaultTitle',
      'placeGallery.radiusLabel',
      'placeGallery.fromAlbums',
      'placeGallery.openAlbum',
      'placeGallery.empty',
      'placeGallery.loadMore',
      'placeGallery.errorLoad',
      'push.customizeBtn',
      'push.settingsTitle',
      'push.settingsSubtitle',
      'push.chooseHint',
      'push.catNewMediaTitle',
      'push.catNewMediaDesc',
      'push.catGuestDropsTitle',
      'push.catGuestDropsDesc',
      'push.catOwnUploadsTitle',
      'push.catOwnUploadsDesc',
      'push.catCaptionsTitle',
      'push.catCaptionsDesc',
      'push.syncNote',
      'push.allMutedHint',
      'push.prefSaveError',
      'push.doneBtn',
    ]) {
      assert.ok(key in ru, `Missing ${key} in ru.js`);
      assert.ok(key in en, `Missing ${key} in en.js`);
    }
  });
});

describe('i18n engine — normalizeLanguage, translate & pluralization', () => {
  it('normalizes languages strictly to ru or en', () => {
    assert.equal(normalizeLanguage('ru'), 'ru');
    assert.equal(normalizeLanguage('en'), 'en');
    assert.equal(normalizeLanguage(' EN '), 'en');
    assert.equal(normalizeLanguage('RU'), 'ru');
    assert.equal(normalizeLanguage('fr'), 'ru');
    assert.equal(normalizeLanguage('en-US'), 'ru');
    assert.equal(normalizeLanguage(''), 'ru');
    assert.equal(normalizeLanguage(null), 'ru');
    assert.equal(normalizeLanguage(undefined), 'ru');
  });

  it('interpolates {var} safely without regex $-replacement hazards', () => {
    assert.equal(
      translate('ru', 'account.triggerAria', { username: 'Василий' }),
      'Аккаунт: Василий',
    );
    assert.equal(
      translate('en', 'account.triggerAria', { username: 'Alice $& $1' }),
      'Account: Alice $& $1',
    );
    assert.equal(
      translate('en', 'progressToast.counter', { current: 2, total: 5 }),
      '2 of 5',
    );
    assert.equal(translate('en', 'missing.key.example'), 'missing.key.example');
    assert.equal(
      translate('en', 'account.triggerAria', {}),
      'Account: {username}',
    );
  });

  it('handles Slavic RU pluralization (0/1/2/5/11/21/22/111)', () => {
    assert.equal(
      translatePlural('ru', 'galleryList.albumsCount', 0),
      '0 альбомов',
    );
    assert.equal(
      translatePlural('ru', 'galleryList.albumsCount', 1),
      '1 альбом',
    );
    assert.equal(
      translatePlural('ru', 'galleryList.albumsCount', 2),
      '2 альбома',
    );
    assert.equal(
      translatePlural('ru', 'galleryList.albumsCount', 5),
      '5 альбомов',
    );
    assert.equal(
      translatePlural('ru', 'galleryList.albumsCount', 11),
      '11 альбомов',
    );
    assert.equal(
      translatePlural('ru', 'galleryList.albumsCount', 21),
      '21 альбом',
    );
    assert.equal(
      translatePlural('ru', 'galleryList.albumsCount', 22),
      '22 альбома',
    );
    assert.equal(
      translatePlural('ru', 'galleryList.albumsCount', 111),
      '111 альбомов',
    );

    assert.equal(
      translatePlural('ru', 'admin.devicesCount', 1),
      '1 устройство',
    );
    assert.equal(
      translatePlural('ru', 'admin.devicesCount', 2),
      '2 устройства',
    );
    assert.equal(translatePlural('ru', 'admin.devicesCount', 5), '5 устройств');
    assert.equal(
      translatePlural('ru', 'admin.devicesCount', 11),
      '11 устройств',
    );
    assert.equal(
      translatePlural('ru', 'admin.devicesCount', 21),
      '21 устройство',
    );
    assert.equal(
      translatePlural('ru', 'admin.devicesCount', 22),
      '22 устройства',
    );

    assert.equal(translatePlural('ru', 'admin.statViews', 0), '0 раз');
    assert.equal(translatePlural('ru', 'admin.statViews', 1), '1 раз');
    assert.equal(translatePlural('ru', 'admin.statViews', 2), '2 раза');
    assert.equal(translatePlural('ru', 'admin.statViews', 5), '5 раз');
    assert.equal(translatePlural('ru', 'admin.statViews', 21), '21 раз');
    assert.equal(translatePlural('ru', 'admin.statViews', 22), '22 раза');
  });

  it('handles EN pluralization (0/1/2)', () => {
    assert.equal(
      translatePlural('en', 'galleryList.albumsCount', 0),
      '0 albums',
    );
    assert.equal(
      translatePlural('en', 'galleryList.albumsCount', 1),
      '1 album',
    );
    assert.equal(
      translatePlural('en', 'galleryList.albumsCount', 2),
      '2 albums',
    );

    assert.equal(translatePlural('en', 'admin.devicesCount', 0), '0 devices');
    assert.equal(translatePlural('en', 'admin.devicesCount', 1), '1 device');
    assert.equal(translatePlural('en', 'admin.devicesCount', 2), '2 devices');

    assert.equal(translatePlural('en', 'admin.statViews', 0), '0 views');
    assert.equal(translatePlural('en', 'admin.statViews', 1), '1 view');
    assert.equal(translatePlural('en', 'admin.statViews', 2), '2 views');

    // Formatted count override preserves plural selection from numeric count
    assert.equal(
      translatePlural('en', 'common.photosCount', 1234, {
        count: formatNumber(1234, 'en'),
      }),
      '1,234 photos',
    );
  });
});

describe('formatTime & localized unit helpers in RU and EN', () => {
  it('formats relative and absolute times cleanly in both ru and en', () => {
    const sampleDate = new Date('2026-07-15T14:30:00Z');
    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000);
    const fiveSecondsAgo = new Date(Date.now() - 5 * 1000);

    setLanguageLocal('ru');
    assert.equal(getLocale(), 'ru-RU');
    assert.equal(formatRelative(null), 'никогда');
    assert.equal(formatRelative(fiveSecondsAgo), 'только что');
    assert.match(formatRelative(twoMinutesAgo), /назад/i);
    assert.equal(formatDateTime(null), '—');
    assert.equal(formatDateTime('not-a-date'), '—');
    assert.ok(formatDateTime(sampleDate).includes('2026'));
    assert.ok(formatShortDate(sampleDate).includes('2026'));
    assert.ok(formatLongDate(sampleDate).includes('2026'));
    assert.ok(formatLongDateTime(sampleDate).includes('2026'));

    setLanguageLocal('en');
    assert.equal(getLocale(), 'en-US');
    assert.equal(formatRelative(null), 'never');
    assert.equal(formatRelative(fiveSecondsAgo), 'just now');
    assert.match(formatRelative(twoMinutesAgo), /ago/i);
    assert.equal(formatDateTime(null), '—');
    assert.ok(formatDateTime(sampleDate).includes('2026'));
    assert.ok(formatLongDate(sampleDate).includes('July'));
    assert.ok(formatLongDateTime(sampleDate).includes('July'));
  });

  it('formats bytes, speed, and ETA according to active language', () => {
    setLanguageLocal('ru');
    assert.equal(formatBytes(0), '0 Б');
    assert.equal(formatBytes(1536), '1.5 КБ');
    assert.equal(formatUploadSpeed(10 * 1024 * 1024), '10.0 МБ/с');
    assert.equal(formatEta(75), '~1 мин 15 с');
    assert.equal(tp('common.filesCount', 3), '3 файла');

    setLanguageLocal('en');
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatUploadSpeed(10 * 1024 * 1024), '10.0 MB/s');
    assert.equal(formatEta(75), '~1 min 15 s');
    assert.equal(tp('common.filesCount', 3), '3 files');
    assert.equal(t('common.save'), 'Save');
    assert.equal(sanitizeDisplayName(''), 'file');

    setLanguageLocal('ru');
    assert.equal(sanitizeDisplayName(''), 'файл');
  });

  it('localizes CSRF fetch errors in both ru and en', async () => {
    invalidateCsrfToken();
    setLanguageLocal('en');
    await assert.rejects(
      () =>
        getCsrfToken({
          fetchImpl: async () => ({
            ok: false,
            status: 500,
            json: async () => ({}),
          }),
        }),
      (err) =>
        err?.message === t('errors.csrfFetchFailed') &&
        !/csrf/i.test(err?.message || ''),
    );
    await assert.rejects(
      () =>
        getCsrfToken({
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({}),
          }),
        }),
      (err) =>
        err?.message === t('errors.csrfNotReady') &&
        !/csrf/i.test(err?.message || ''),
    );

    invalidateCsrfToken();
    setLanguageLocal('ru');
    await assert.rejects(
      () =>
        getCsrfToken({
          fetchImpl: async () => ({
            ok: false,
            status: 500,
            json: async () => ({}),
          }),
        }),
      (err) =>
        err?.message === t('errors.csrfFetchFailed') &&
        !/csrf/i.test(err?.message || ''),
    );
    await assert.rejects(
      () =>
        getCsrfToken({
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            json: async () => ({}),
          }),
        }),
      (err) =>
        err?.message === t('errors.csrfNotReady') &&
        !/csrf/i.test(err?.message || ''),
    );
    invalidateCsrfToken();
  });
});

describe('AppConfig store — applyAppConfig sanitization, fallback & reactivity', () => {
  it('sanitizes control chars, caps lengths, falls back on invalid values, and notifies listeners', () => {
    let notified = 0;
    const unsub = subscribeI18n(() => {
      notified += 1;
    });

    try {
      applyAppConfig({
        language: 'en',
        appName: '  Family\r\n\tGallery\u0007\u202E  ',
        appShortName: '  Fam\nGal  ',
      });
      assert.equal(getLang(), 'en');
      assert.equal(getLocale(), 'en-US');
      assert.equal(getAppName(), 'Family Gallery');
      assert.equal(getAppShortName(), 'Fam Gal');
      assert.equal(notified, 1);

      // Long values capped cleanly and shortName derived when omitted
      applyAppConfig({
        language: 'invalid-lang',
        appName: 'A'.repeat(120),
      });
      assert.equal(getLang(), 'ru');
      assert.equal(getAppName().length, 80);
      assert.equal(getAppShortName().length, 16);

      // Empty / whitespace-only values fall back to language-aware defaults
      applyAppConfig({
        language: 'en',
        appName: '   \n\t  ',
        appShortName: '   ',
      });
      assert.equal(getAppName(), 'Private Gallery');
      assert.equal(getAppShortName(), 'Gallery');

      setLanguageLocal('ru');
      assert.equal(getAppName(), 'Приватная галерея');
      assert.equal(getAppShortName(), 'Галерея');

      // Explicitly configured APP_NAME (even if matching another lang's default) is preserved
      applyAppConfig({
        language: 'ru',
        appName: 'Private Gallery',
        appShortName: 'Private Gallery',
      });
      assert.equal(getAppName(), 'Private Gallery');
      assert.equal(getAppShortName(), 'Private Gallery');
    } finally {
      unsub();
    }
  });

  it('refreshAppConfig applies valid JSON response and silently ignores network errors', async () => {
    const snap = await refreshAppConfig({
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({
          language: 'en',
          appName: 'Home Archive',
          appShortName: 'Home',
        }),
      }),
    });
    assert.equal(snap.lang, 'en');
    assert.equal(snap.appName, 'Home Archive');
    assert.equal(snap.appShortName, 'Home');

    // Network rejection should not throw or corrupt existing state
    const afterFailure = await refreshAppConfig({
      fetchImpl: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    assert.equal(afterFailure.lang, 'en');
    assert.equal(afterFailure.appName, 'Home Archive');

    // #12: Hanging /api/app-config aborts within timeoutMs without stalling startup
    let aborted = false;
    const t0 = Date.now();
    const afterTimeout = await refreshAppConfig({
      timeoutMs: 50,
      fetchImpl: async (_url, init) =>
        new Promise(() => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
          });
        }),
    });
    const elapsed = Date.now() - t0;
    assert.equal(aborted, true);
    assert.ok(elapsed < 1000, `Expected timeout < 1000ms, got ${elapsed}ms`);
    assert.equal(afterTimeout.lang, 'en');
    assert.equal(afterTimeout.appName, 'Home Archive');

    // Short-circuits immediately when navigator.onLine === false without calling fetch
    const origNavigator = globalThis.navigator;
    let fetchCalledOffline = false;
    try {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { onLine: false },
      });
      const tOffline0 = Date.now();
      const offlineSnap = await refreshAppConfig({
        fetchImpl: async () => {
          fetchCalledOffline = true;
          return { ok: true, json: async () => ({ language: 'ru' }) };
        },
      });
      assert.equal(fetchCalledOffline, false);
      assert.ok(Date.now() - tOffline0 < 50);
      assert.equal(offlineSnap.lang, 'en');
    } finally {
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: origNavigator,
      });
    }
  });
});
