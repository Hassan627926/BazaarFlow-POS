import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { createApiRouter } from './server/apiRouter.ts';

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

async function startServer(): Promise<void> {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Guard against oversized JSON bodies
  app.use(express.json({ limit: '1mb' }));

  // Mount all backend API endpoints under /api/*
  app.use('/api', createApiRouter());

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
    // Development mode: mount Vite middlewares inside Express on the same port (3000)
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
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

  app.listen(PORT, HOST, () => {
    console.log(
      `[BazaarFlow Server] Listening on http://${HOST}:${PORT} (${IS_PRODUCTION ? 'production' : 'development'})`
    );
  });
}

void startServer();
