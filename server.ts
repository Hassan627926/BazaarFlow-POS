import 'dotenv/config';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createApiRouter } from './server/apiRouter.ts';
import { attachOptionalAuth } from './server/authMiddleware.ts';
import { createGlobalApiLimiter } from './server/rateLimiters.ts';

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

async function startServer(): Promise<void> {
  const app = express();
  const httpServer = http.createServer(app);
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Guard against oversized JSON bodies
  app.use(express.json({ limit: '1mb' }));

  // Attach optional verified UID + enforce global /api/* rate limit (120 req/min per IP+UID)
  app.use('/api', attachOptionalAuth, createGlobalApiLimiter(), createApiRouter());

  if (IS_PRODUCTION) {
    const distDir = path.resolve(process.cwd(), 'dist');
    const indexHtmlPath = path.join(distDir, 'index.html');

    app.use(
      express.static(distDir, {
        setHeaders: (res, filePath) => {
          const base = path.basename(filePath);
          if (
            base === 'sw.js' ||
            base === 'registerSW.js' ||
            base === 'manifest.webmanifest' ||
            base === 'index.html'
          ) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
          }
        },
      })
    );

    // SPA fallback for client-side routes (/, /?mode=counter, /?mode=waiter, etc.)
    app.get('/{*splat}', (req: Request, res: Response, next: NextFunction) => {
      if (req.path.startsWith('/api')) {
        next();
        return;
      }
      if (!fs.existsSync(indexHtmlPath)) {
        res.status(503).send('Production build not found. Run npm run build first.');
        return;
      }
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.sendFile(indexHtmlPath);
    });
  } else {
    // Development mode: mount Vite middlewares inside Express on port 3000
    // Disable HMR & file watching unless ENABLE_HMR=true so AI Studio proxy never drops WebSockets
    const hmrEnabled = process.env.ENABLE_HMR === 'true';
    if (!hmrEnabled && process.env.DISABLE_HMR === undefined) {
      process.env.DISABLE_HMR = 'true';
    }

    if (!hmrEnabled) {
      // Vite 8 injects /@vite/client even when hmr/ws are false and unconditionally opens a WebSocket.
      // Serve a WebSocket-free client shim that still provides CSS injection and HMR stub exports.
      const hmrDisabledClientModule = [
        'const sheetsMap = new Map();',
        'const linkSheetsMap = new Map();',
        'const cspNonce = typeof document !== "undefined" ? document.querySelector("meta[property=csp-nonce]")?.nonce : undefined;',
        'if (typeof document !== "undefined") {',
        '  document.querySelectorAll("style[data-vite-dev-id]").forEach((el) => {',
        '    sheetsMap.set(el.getAttribute("data-vite-dev-id"), el);',
        '  });',
        '  document.querySelectorAll(\'link[rel="stylesheet"][data-vite-dev-id]\').forEach((el) => {',
        '    linkSheetsMap.set(el.getAttribute("data-vite-dev-id"), el);',
        '  });',
        '}',
        'let lastInsertedStyle;',
        'export function updateStyle(id, content) {',
        '  if (linkSheetsMap.has(id)) return;',
        '  let style = sheetsMap.get(id);',
        '  if (!style) {',
        '    style = document.createElement("style");',
        '    style.setAttribute("type", "text/css");',
        '    style.setAttribute("data-vite-dev-id", id);',
        '    style.textContent = content;',
        '    if (cspNonce) style.setAttribute("nonce", cspNonce);',
        '    if (!lastInsertedStyle) {',
        '      document.head.appendChild(style);',
        '      setTimeout(() => { lastInsertedStyle = undefined; }, 0);',
        '    } else {',
        '      lastInsertedStyle.insertAdjacentElement("afterend", style);',
        '    }',
        '    lastInsertedStyle = style;',
        '  } else if (style.textContent !== content) {',
        '    style.textContent = content;',
        '  }',
        '  sheetsMap.set(id, style);',
        '}',
        'export function removeStyle(id) {',
        '  if (linkSheetsMap.has(id)) {',
        '    document.querySelectorAll(`link[rel="stylesheet"][data-vite-dev-id="${CSS.escape(id)}"]`).forEach((el) => el.remove());',
        '    linkSheetsMap.delete(id);',
        '  }',
        '  const style = sheetsMap.get(id);',
        '  if (style) {',
        '    document.head.removeChild(style);',
        '    sheetsMap.delete(id);',
        '  }',
        '}',
        'export function createHotContext() {',
        '  const noop = () => {};',
        '  return { data: {}, accept: noop, dispose: noop, prune: noop, decline: noop, invalidate: noop, on: noop, off: noop, send: noop };',
        '}',
        'export function injectQuery(url, queryToInject) {',
        '  if (!url || (url[0] !== "." && url[0] !== "/")) return url;',
        '  const pathname = url.replace(/[?#].*$/, "");',
        '  const { search, hash } = new URL(url, "http://vite.dev");',
        '  return `${pathname}?${queryToInject}${search ? "&" + search.slice(1) : ""}${hash || ""}`;',
        '}',
        'export class ErrorOverlay extends (globalThis.HTMLElement || class {}) {}',
      ].join('\n');

      app.get('/@vite/client', (_req: Request, res: Response) => {
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.send(hmrDisabledClientModule);
      });
    }

    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: hmrEnabled,
        ws: hmrEnabled ? { server: httpServer } : false,
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  // Centralized error handler — avoid leaking internal stack traces to clients
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : 'Internal server error.';
    if (req.path.startsWith('/api')) {
      res.status(500).json({ ok: false, error: 'Internal server error.' });
      return;
    }
    res.status(500).send(IS_PRODUCTION ? 'Internal server error.' : message);
  });

  httpServer.listen(PORT, HOST, () => {
    console.log(
      `[BazaarFlow Server] Listening on http://${HOST}:${PORT} (${IS_PRODUCTION ? 'production' : 'development'})`
    );
  });
}

void startServer();
