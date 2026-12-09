import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import {
  getFirebaseProjectId,
  requireAuth,
  type AuthenticatedRequest,
} from './authMiddleware.ts';
import { getFbrServerReadiness, reportInvoiceToFbr } from './fbrService.ts';
import {
  createStrictFinancialLimiter,
  createWebhookCallbackLimiter,
} from './rateLimiters.ts';
import {
  FbrReportSchema,
  FbrTestSchema,
  SaleCompleteSchema,
  WalletInitiateSchema,
  WalletTestSchema,
  WalletVerifySchema,
  formatZodError,
} from './schemas.ts';
import {
  completeSaleTransaction,
  SaleSettlementError,
} from './saleSettlementService.ts';
import { assertUserCanAccessStore, sendStoreAuthError } from './storeAuthGuard.ts';
import {
  getWalletServerReadiness,
  handleWalletCallback,
  initiateWalletPayment,
  verifyWalletPayment,
  type WalletProvider,
} from './walletService.ts';

function asWalletProvider(val: unknown): WalletProvider | null {
  if (val === 'jazzcash' || val === 'easypaisa') return val;
  return null;
}

function bodyOrNull(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

export function createApiRouter(): Router {
  const router = express.Router();
  const strictFinancialLimiter = createStrictFinancialLimiter();
  const webhookCallbackLimiter = createWebhookCallbackLimiter();

  // Security headers for all API endpoints (never cache authenticated API responses)
  router.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  // Public server heartbeat for Cloud / Offline LAN health checks
  router.get('/health', (_req: Request, res: Response) => {
    const projectId = getFirebaseProjectId();
    res.json({
      ok: true,
      service: 'bazaarflow-pos-api',
      mode: process.env.POS_RUNTIME_MODE === 'lan' ? 'lan' : 'cloud',
      authConfigured: Boolean(projectId),
      serverTime: new Date().toISOString(),
    });
  });

  // Protected session verification route (confirms Frontend -> Backend -> Firebase JWT check)
  router.get('/me', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    res.json({
      ok: true,
      user: req.auth,
      serverTime: new Date().toISOString(),
    });
  });

  // Authoritative server-side sale settlement (pricing, stock, token #, customer Udhaar, table clear)
  router.post(
    '/sales/complete',
    requireAuth,
    strictFinancialLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const parsed = SaleCompleteSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          code: 'VALIDATION_ERROR',
          error: formatZodError(parsed.error),
        });
        return;
      }

      const payload = parsed.data;
      let access;
      try {
        access = await assertUserCanAccessStore(req, payload.storeId, {
          requireOwnerOrCounter: false,
          requireWaiterSettleBills: true,
        });
      } catch (err) {
        sendStoreAuthError(res, err);
        return;
      }

      try {
        const result = await completeSaleTransaction({
          access,
          input: payload,
        });
        res.status(200).json(result);
      } catch (err) {
        if (err instanceof SaleSettlementError) {
          res.status(err.status).json({
            ok: false,
            code: err.code,
            error: err.message,
            ...(err.details ? { details: err.details } : {}),
          });
          return;
        }
        console.error('[API /sales/complete] Unexpected transaction failure:', err);
        res.status(500).json({
          ok: false,
          code: 'SALE_SETTLEMENT_FAILED',
          error: 'Failed to settle bill on server.',
        });
      }
    }
  );

  // Protected FBR connection / configuration readiness check (Owner or active Counter Staff only)
  router.post(
    '/fbr/test-connection',
    requireAuth,
    strictFinancialLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const parsed = FbrTestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: formatZodError(parsed.error),
        });
        return;
      }

      const { storeId, environment, posId } = parsed.data;

      try {
        await assertUserCanAccessStore(req, storeId, { requireOwnerOrCounter: true });
      } catch (err) {
        sendStoreAuthError(res, err);
        return;
      }

      const readiness = getFbrServerReadiness(environment);
      if (readiness.urlError) {
        res.status(400).json({
          ok: false,
          environment,
          error: readiness.urlError,
        });
        return;
      }

      if (environment === 'production' && (!readiness.configuredToken || !readiness.configuredUrl)) {
        res.status(200).json({
          ok: false,
          environment,
          configuredToken: readiness.configuredToken,
          endpointHost: readiness.endpointHost,
          mode: 'live_fbr_api',
          error:
            'Production FBR_IMS_TOKEN and FBR_IMS_PROD_URL are not yet configured in server .env.',
        });
        return;
      }

      const usingLiveEndpoint = Boolean(readiness.configuredToken && readiness.configuredUrl);
      res.json({
        ok: true,
        environment,
        posId,
        configuredToken: readiness.configuredToken,
        endpointHost: readiness.endpointHost,
        mode: usingLiveEndpoint ? 'live_fbr_api' : 'sandbox_simulated',
        message: usingLiveEndpoint
          ? `Ready for ${environment.toUpperCase()} FBR IMS (${readiness.endpointHost}).`
          : 'Sandbox FBR simulator ready (bills will receive FBR test fiscal numbers & QR codes).',
      });
    }
  );

  // Protected FBR Digital Invoicing fiscalization route (Owner, Counter, or settle-permitted Waiter)
  router.post(
    '/fbr/report-invoice',
    requireAuth,
    strictFinancialLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const parsed = FbrReportSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: formatZodError(parsed.error),
        });
        return;
      }

      const payload = parsed.data;

      try {
        await assertUserCanAccessStore(req, payload.storeId, {
          requireOwnerOrCounter: false,
          requireWaiterSettleBills: true,
        });
      } catch (err) {
        sendStoreAuthError(res, err);
        return;
      }

      const result = await reportInvoiceToFbr({
        storeId: payload.storeId,
        storeName: payload.storeName,
        saleId: payload.saleId,
        invoiceNumber: payload.invoiceNumber,
        environment: payload.environment,
        posId: payload.posId,
        ntn: payload.ntn,
        strn: payload.strn,
        branchCode: payload.branchCode,
        taxRate: payload.taxRate,
        taxAmount: payload.taxAmount,
        subtotal: payload.subtotal,
        discount: payload.discount,
        total: payload.total,
        paymentMethod: payload.paymentMethod,
        status: payload.status,
        customerName: payload.customerName,
        customerPhone: payload.customerPhone,
        items: payload.items,
        existingFbrInvoiceNumber: payload.existingFbrInvoiceNumber,
      });

      res.status(result.ok ? 200 : 502).json(result);
    }
  );

  // Protected JazzCash & Easypaisa backend readiness check (Owner or active Counter Staff only)
  router.post(
    '/payments/test-connection',
    requireAuth,
    strictFinancialLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const parsed = WalletTestSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: formatZodError(parsed.error),
        });
        return;
      }

      const { storeId, environment, jazzcashEnabled, easypaisaEnabled } = parsed.data;

      try {
        await assertUserCanAccessStore(req, storeId, { requireOwnerOrCounter: true });
      } catch (err) {
        sendStoreAuthError(res, err);
        return;
      }

      const providersToCheck: WalletProvider[] = [];
      if (jazzcashEnabled) providersToCheck.push('jazzcash');
      if (easypaisaEnabled) providersToCheck.push('easypaisa');

      const checks = providersToCheck.map((p) => getWalletServerReadiness(p, environment));
      const urlErr = checks.find((c) => c.urlError);
      if (urlErr) {
        res.status(400).json({
          ok: false,
          environment,
          error: urlErr.urlError,
        });
        return;
      }

      const liveReady = checks.some((c) => c.configuredCredentials && c.configuredUrl);
      const labels = providersToCheck
        .map((p) => (p === 'jazzcash' ? 'JazzCash' : 'Easypaisa'))
        .join(' & ');

      res.json({
        ok: true,
        environment,
        mode: liveReady
          ? 'live_gateway'
          : environment === 'sandbox'
          ? 'sandbox_simulated'
          : 'merchant_qr_manual',
        checks,
        message: liveReady
          ? `${labels} live gateway API ready (${environment.toUpperCase()}).`
          : environment === 'sandbox'
          ? `${labels} Sandbox simulator ready (generate test QR & simulate Paid/Failed inside Billing).`
          : `${labels} Counter Till QR + SMS/App confirmation ready (add gateway API keys in .env anytime for automated push).`,
      });
    }
  );

  // Protected JazzCash / Easypaisa payment initiation (Owner, Counter, or settle-permitted Waiter)
  router.post(
    '/payments/initiate',
    requireAuth,
    strictFinancialLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const parsed = WalletInitiateSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: formatZodError(parsed.error),
        });
        return;
      }

      const payload = parsed.data;

      try {
        await assertUserCanAccessStore(req, payload.storeId, {
          requireOwnerOrCounter: false,
          requireWaiterSettleBills: true,
        });
      } catch (err) {
        sendStoreAuthError(res, err);
        return;
      }

      const result = await initiateWalletPayment({
        provider: payload.provider,
        environment: payload.environment,
        storeId: payload.storeId,
        storeName: payload.storeName,
        amount: payload.amount,
        currency: payload.currency,
        tillOrStoreId: payload.tillOrStoreId,
        accountNumber: payload.accountNumber,
        payerMobile: payload.payerMobile,
        invoiceHint: payload.invoiceHint,
        saleId: payload.saleId,
        createdByUid: req.auth?.uid,
      });

      res.status(result.httpStatus ?? (result.ok ? 200 : 502)).json(result);
    }
  );

  // Protected payment status verification / sandbox test action / cashier manual confirmation
  router.post(
    '/payments/verify',
    requireAuth,
    strictFinancialLimiter,
    async (req: AuthenticatedRequest, res: Response) => {
      const parsed = WalletVerifySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          ok: false,
          error: formatZodError(parsed.error),
        });
        return;
      }

      const payload = parsed.data;

      try {
        await assertUserCanAccessStore(req, payload.storeId, {
          requireOwnerOrCounter: false,
          requireWaiterSettleBills: true,
        });
      } catch (err) {
        sendStoreAuthError(res, err);
        return;
      }

      const result = await verifyWalletPayment({
        storeId: payload.storeId,
        provider: payload.provider,
        environment: payload.environment,
        txnRef: payload.txnRef,
        action: payload.action,
        payerMobile: payload.payerMobile,
        amount: payload.amount,
      });

      const statusCode = result.ok ? 200 : result.httpStatus ?? 400;
      res.status(statusCode).json(result);
    }
  );

  // External Gateway Webhook Callback (HMAC-SHA256 verified with timingSafeEqual, IP burst rate-limited)
  router.post(
    '/payments/callback/:provider',
    webhookCallbackLimiter,
    async (req: Request, res: Response) => {
      const provider = asWalletProvider(req.params.provider);
      if (!provider) {
        res.status(404).json({ ok: false, error: 'Unknown payment provider.' });
        return;
      }

      const body = bodyOrNull(req.body);
      if (!body) {
        res.status(400).json({ ok: false, error: 'Invalid callback payload.' });
        return;
      }

      const sigHeader = req.header('x-wallet-signature') || req.header('x-signature') || '';
      const outcome = await handleWalletCallback({
        provider,
        payload: body,
        signatureHeader: sigHeader,
      });

      res.status(outcome.httpStatus).json({
        ok: outcome.ok,
        ...(outcome.idempotent !== undefined ? { idempotent: outcome.idempotent } : {}),
        ...(outcome.txnRef ? { txnRef: outcome.txnRef } : {}),
        ...(outcome.status ? { status: outcome.status } : {}),
        ...(outcome.saleId ? { saleId: outcome.saleId } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
      });
    }
  );

  // Return JSON 404 for unknown /api/* paths so they never fall through to SPA index.html
  router.use((_req: Request, res: Response) => {
    res.status(404).json({
      ok: false,
      error: 'API endpoint not found.',
    });
  });

  return router;
}
