const DEFAULT_LOGIN_REDIRECT = '/login';

function normalizeRoles(input) {
    const list = Array.isArray(input) ? input : [input];
    return list
        .flat()
        .map((role) =>
            String(role || '')
                .trim()
                .toLowerCase(),
        )
        .filter(Boolean);
}

function isApiRequest(req) {
    return (
        req.xhr ||
        (req.headers.accept &&
            req.headers.accept.includes('application/json')) ||
        (req.headers['content-type'] &&
            req.headers['content-type'].includes('application/json')) ||
        req.originalUrl?.startsWith('/api')
    );
}

export function requireRole(...args) {
    let opts = {};
    let roleArgs = args;
    if (
        args.length > 1 &&
        args[args.length - 1] &&
        typeof args[args.length - 1] === 'object' &&
        !Array.isArray(args[args.length - 1])
    ) {
        opts = args[args.length - 1];
        roleArgs = args.slice(0, -1);
    }

    const allowedRoles = normalizeRoles(roleArgs);
    const redirectTo = opts.redirectTo || DEFAULT_LOGIN_REDIRECT;

    if (allowedRoles.length === 0) {
        throw new Error('requireRole: at least one role is required');
    }

    return (req, res, next) => {
        const role = String(req.session?.user?.role || '')
            .trim()
            .toLowerCase();
        const isAllowed = allowedRoles.includes(role);

        if (isAllowed) {
            return next();
        }

        if (isApiRequest(req)) {
            return res.status(403).json({ error: 'forbidden' });
        }

        return res.redirect(redirectTo);
    };
}

export const requireAdmin = requireRole('admin');
export const requireEditorOrAdmin = requireRole('admin', 'editor');

export default requireRole;
