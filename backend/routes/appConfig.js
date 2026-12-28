import express from 'express';
import {
    buildWebManifest,
    getAppConfig,
    getFallbackAppConfig,
} from '../utils/appConfig.js';
import { formatSafeError } from '../utils/logger.js';

function methodNotAllowed(req, res) {
    void req;
    res.set('Allow', 'GET, HEAD');
    res.set('Cache-Control', 'no-store');
    res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
    return res.status(405).json({ error: 'Method Not Allowed' });
}

export function createAppConfigRouter(deps = {}) {
    const router = express.Router();
    const loadAppConfig = deps.getAppConfig || getAppConfig;
    const env = deps.env || process.env;

    // GET /api/app-config — публичная конфигурация приложения (название и язык UI)
    router.get('/api/app-config', async (req, res) => {
        void req;
        res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
        try {
            const config = await loadAppConfig();
            res.set('Cache-Control', 'no-cache');
            return res.status(200).json({
                appName: config.appName,
                appShortName: config.appShortName,
                language: config.language,
            });
        } catch (err) {
            console.error('app-config error:', formatSafeError(err));
            const fallback = getFallbackAppConfig(env);
            res.set('Cache-Control', 'no-store');
            return res.status(200).json(fallback);
        }
    });
    router.all('/api/app-config', methodNotAllowed);

    // GET /manifest.webmanifest — динамический Web App Manifest из .env и public.app_settings
    router.get('/manifest.webmanifest', async (req, res) => {
        void req;
        res.set('Content-Type', 'application/manifest+json; charset=utf-8');
        res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.set('X-Robots-Tag', 'noindex, nofollow, noarchive');
        try {
            const config = await loadAppConfig();
            const manifest = buildWebManifest(config);
            return res.status(200).send(JSON.stringify(manifest));
        } catch (err) {
            console.error('manifest.webmanifest error:', formatSafeError(err));
            const manifest = buildWebManifest(getFallbackAppConfig(env));
            return res.status(200).send(JSON.stringify(manifest));
        }
    });
    router.all('/manifest.webmanifest', methodNotAllowed);

    return router;
}

export default createAppConfigRouter();
