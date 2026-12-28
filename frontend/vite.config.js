import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath, URL } from 'node:url';

function parseSafeOrigin(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function sanitizeMetaValue(raw, maxLen) {
  const cleaned = String(raw || '')
    .replace(/[\r\n\t]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

function escapeHtmlAttr(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function resolveAppMeta(env) {
  const rawAppName = sanitizeMetaValue(
    env.VITE_APP_NAME || env.APP_NAME || env.VITE_NAME || '',
    80,
  );
  const rawShortName = sanitizeMetaValue(
    env.VITE_APP_SHORT_NAME || env.APP_SHORT_NAME || '',
    32,
  );
  const appName = rawAppName || 'Private Gallery';
  const shortName =
    rawShortName ||
    (rawAppName ? rawAppName.slice(0, 16).trim() : '') ||
    'Gallery';
  return { rawAppName, rawShortName, appName, shortName };
}

function buildUpdatedManifest(manifestPath, appName, shortName) {
  const raw = fs.readFileSync(manifestPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('manifest.webmanifest must contain a JSON object');
  }
  parsed.name = appName;
  parsed.short_name = shortName;
  const serialized = `${JSON.stringify(parsed, null, 2)}\n`;
  JSON.parse(serialized);
  return serialized;
}

function resolveSafeOgUrl(env) {
  const rawProtocol = sanitizeMetaValue(env.VITE_PROTOCOL || '', 16);
  const rawDomain = sanitizeMetaValue(env.VITE_DOMAIN || '', 253);
  if (!rawProtocol || !rawDomain) {
    return '';
  }
  const normalizedProto = rawProtocol.endsWith('://')
    ? rawProtocol
    : `${rawProtocol.replace(/:+$/, '')}://`;
  const origin = parseSafeOrigin(`${normalizedProto}${rawDomain}`);
  return origin ? `${origin}/` : '';
}

function appMetaPlugin(env, rootDir) {
  const { appName, shortName } = resolveAppMeta(env);
  const escapedName = escapeHtmlAttr(appName);
  const safeOgUrl = resolveSafeOgUrl(env);
  const escapedOgUrl = safeOgUrl ? escapeHtmlAttr(safeOgUrl) : '';
  const publicManifestPath = path.join(
    rootDir,
    'public',
    'manifest.webmanifest',
  );
  let resolvedOutDir = path.join(rootDir, 'dist');
  let shouldWriteBundle = true;

  return {
    name: 'app-meta',
    configResolved(config) {
      resolvedOutDir = path.resolve(config.root, config.build.outDir);
      shouldWriteBundle = config.build?.write !== false;
    },
    transformIndexHtml: {
      order: 'pre',
      handler(html) {
        let out = html.replace(/%VITE_APP_NAME%/g, escapedName);
        if (escapedOgUrl) {
          out = out.replace(/%VITE_PROTOCOL%%VITE_DOMAIN%\//g, escapedOgUrl);
        } else {
          out = out.replace(
            /^[ \t]*<meta\s+property="og:url"\s+content="%VITE_PROTOCOL%%VITE_DOMAIN%\/"\s*\/>\r?\n?/m,
            '',
          );
        }
        return out;
      },
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const reqPath = String(req.url || '').split('?')[0];
        if (reqPath !== '/manifest.webmanifest') {
          next();
          return;
        }
        try {
          const updated = buildUpdatedManifest(
            publicManifestPath,
            appName,
            shortName,
          );
          res.setHeader(
            'Content-Type',
            'application/manifest+json; charset=utf-8',
          );
          res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          res.end(updated);
        } catch {
          next();
        }
      });
    },
    closeBundle(error) {
      if (error || !shouldWriteBundle) {
        return;
      }
      const distManifestPath = path.join(
        resolvedOutDir,
        'manifest.webmanifest',
      );
      if (!fs.existsSync(distManifestPath)) {
        return;
      }
      const updated = buildUpdatedManifest(
        distManifestPath,
        appName,
        shortName,
      );
      fs.writeFileSync(distManifestPath, updated, 'utf8');
    },
  };
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const rootDir = fileURLToPath(new URL('.', import.meta.url));
  const env = loadEnv(mode, rootDir, '');
  const { rawAppName, rawShortName } = resolveAppMeta(env);

  return {
    base: '/',
    define: {
      'import.meta.env.VITE_APP_NAME': JSON.stringify(rawAppName),
      'import.meta.env.VITE_APP_SHORT_NAME': JSON.stringify(rawShortName),
    },
    plugins: [react(), appMetaPlugin(env, rootDir)],
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            const normalized = id.replace(/\\/g, '/');
            if (!normalized.includes('/node_modules/')) {
              return undefined;
            }
            if (
              normalized.includes('/node_modules/react/') ||
              normalized.includes('/node_modules/react-dom/') ||
              normalized.includes('/node_modules/react-router') ||
              normalized.includes('/node_modules/scheduler/')
            ) {
              return 'react-vendor';
            }
            return undefined;
          },
        },
      },
    },
  };
});
