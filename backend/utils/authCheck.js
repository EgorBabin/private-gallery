import express from 'express';
import util from 'util';
import { clearSessionCookie, validateSessionRequest } from './checkSession.js';
import { formatSafeError, logAction } from './logger.js';

const SESSION_COOKIE_NAME = process.env.SESSION || 'connect.sid';

export function createAuthCheckRouter(deps = {}) {
    const router = express.Router();
    const validateFn = deps.validateSessionRequest || validateSessionRequest;
    const cookieName = deps.sessionCookieName || SESSION_COOKIE_NAME;
    const validateOpts = deps.sessionOpts || {};
    const validateDeps = deps.validateDeps || {};

    router.get('/', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (!req.session || !req.session.user) {
            return res.json({ authenticated: false });
        }

        try {
            const verdict = await validateFn(req, validateOpts, {
                ...validateDeps,
                updateLastSeen: false,
            });
            if (!verdict.ok) {
                try {
                    logAction(
                        req,
                        `⚠️ Сессия отклонена на /check-session: ${verdict.missing.join(',')}`,
                        '',
                        { notify: false, category: 'security' },
                    );
                } catch {
                    // ignore
                }
                if (typeof req.session.destroy === 'function') {
                    const destroyAsync = util
                        .promisify(req.session.destroy)
                        .bind(req.session);
                    await destroyAsync().catch(() => {});
                }
                clearSessionCookie(res, cookieName);
                return res.json({ authenticated: false });
            }

            return res.json({
                authenticated: true,
                user: req.session.user,
                remember: req.session.remember !== false,
            });
        } catch (err) {
            console.error('authCheck error:', formatSafeError(err));
            return res.status(500).json({ error: 'internal' });
        }
    });

    return router;
}

export default createAuthCheckRouter();
