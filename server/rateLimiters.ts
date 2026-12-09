import type { Request, RequestHandler, Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import type { AuthenticatedRequest } from './authMiddleware.ts';

function safeIpKey(req: Request): string {
  return ipKeyGenerator(req.ip || req.socket?.remoteAddress || '127.0.0.1');
}

function sendRateLimitJson(_req: Request, res: Response): void {
  res.status(429).json({
    ok: false,
    code: 'RATE_LIMIT_EXCEEDED',
    error: 'Too many requests. Please slow down and try again shortly.',
  });
}

/**
 * Global /api/* limiter: 120 req/min per IP + verified UID.
 */
export function createGlobalApiLimiter(): RequestHandler {
  return rateLimit({
    windowMs: 60_000,
    limit: 120,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req: Request) => {
      const authReq = req as AuthenticatedRequest;
      const uid = authReq.auth?.uid || 'anon';
      return `${safeIpKey(req)}:${uid}`;
    },
    handler: sendRateLimitJson,
  });
}

/**
 * Strict limiter for /api/fbr/* and authenticated /api/payments/* routes:
 * 30 req/min per UID + storeId (falls back to IP when UID/storeId absent).
 */
export function createStrictFinancialLimiter(): RequestHandler {
  return rateLimit({
    windowMs: 60_000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req: Request) => {
      const authReq = req as AuthenticatedRequest;
      const uid = authReq.auth?.uid || safeIpKey(req);
      const body =
        req.body && typeof req.body === 'object' && !Array.isArray(req.body)
          ? (req.body as Record<string, unknown>)
          : {};
      const storeId =
        typeof body.storeId === 'string' && body.storeId.trim()
          ? body.storeId.trim().slice(0, 128)
          : 'no-store';
      return `${uid}:${storeId}`;
    },
    handler: sendRateLimitJson,
  });
}

/**
 * Webhook burst & IP cap for /api/payments/callback/:provider:
 * 30 req / 10 seconds per IP + provider.
 */
export function createWebhookCallbackLimiter(): RequestHandler {
  return rateLimit({
    windowMs: 10_000,
    limit: 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req: Request) => {
      const provider = typeof req.params?.provider === 'string' ? req.params.provider : 'unknown';
      return `${safeIpKey(req)}:${provider}`;
    },
    handler: sendRateLimitJson,
  });
}
