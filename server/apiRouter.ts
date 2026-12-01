import express, { type NextFunction, type Request, type Response, type Router } from 'express';
import {
  getFirebaseProjectId,
  requireAuth,
  type AuthenticatedRequest,
} from './authMiddleware.ts';
import {
  getFbrServerReadiness,
  reportInvoiceToFbr,
  type FbrEnvironment,
  type FbrReportItemInput,
} from './fbrService.ts';
import {
  getWalletServerReadiness,
  handleWalletCallback,
  initiateWalletPayment,
  verifyWalletPayment,
  type WalletEnvironment,
  type WalletProvider,
  type WalletVerifyAction,
} from './walletService.ts';

function asTrimmedString(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

function asFiniteNumber(val: unknown, min: number, max: number, fallback = 0): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Number(num.toFixed(2))));
}

function asFbrEnvironment(val: unknown): FbrEnvironment {
  return val === 'production' ? 'production' : 'sandbox';
}

function asWalletEnvironment(val: unknown): WalletEnvironment {
  return val === 'production' ? 'production' : 'sandbox';
}

function asWalletProvider(val: unknown): WalletProvider | null {
  if (val === 'jazzcash' || val === 'easypaisa') return val;
  return null;
}

export function createApiRouter(): Router {
  const router = express.Router();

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

  // Protected FBR connection / configuration readiness check
  router.post('/fbr/test-connection', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<
      string,
      unknown
    >;
    const environment = asFbrEnvironment(body.environment);
    const posId = asTrimmedString(body.posId, 32);

    if (!posId || !/^[a-zA-Z0-9_\-]+$/.test(posId)) {
      res.status(400).json({
        ok: false,
        error: 'Enter a valid numeric or alphanumeric FBR POSID before testing.',
      });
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
      configuredToken: readiness.configuredToken,
      endpointHost: readiness.endpointHost,
      mode: usingLiveEndpoint ? 'live_fbr_api' : 'sandbox_simulated',
      message: usingLiveEndpoint
        ? `Ready for ${environment.toUpperCase()} FBR IMS (${readiness.endpointHost}).`
        : 'Sandbox FBR simulator ready (bills will receive FBR test fiscal numbers & QR codes).',
    });
  });

  // Protected FBR Digital Invoicing fiscalization route
  router.post('/fbr/report-invoice', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const body = (req.body && typeof req.body === 'object' ? bodyOrNull(req.body) : null) as Record<
      string,
      unknown
    > | null;

    if (!body) {
      res.status(400).json({ ok: false, error: 'Invalid JSON request body.' });
      return;
    }

    const storeId = asTrimmedString(body.storeId, 128);
    const storeName = asTrimmedString(body.storeName, 80);
    const saleId = asTrimmedString(body.saleId, 128);
    const invoiceNumber = asTrimmedString(body.invoiceNumber, 40);
    const posId = asTrimmedString(body.posId, 32);
    const environment = asFbrEnvironment(body.environment);

    if (!storeId || !saleId || !invoiceNumber || !posId) {
      res.status(400).json({
        ok: false,
        error: 'storeId, saleId, invoiceNumber, and posId are required.',
      });
      return;
    }

    if (!/^[a-zA-Z0-9_\-]+$/.test(posId)) {
      res.status(400).json({
        ok: false,
        error: 'FBR POSID may only contain letters, numbers, hyphens, or underscores.',
      });
      return;
    }

    const rawItems = Array.isArray(body.items) ? body.items : [];
    if (rawItems.length === 0 || rawItems.length > 100) {
      res.status(400).json({
        ok: false,
        error: 'Invoice must include between 1 and 100 line items.',
      });
      return;
    }

    const items: FbrReportItemInput[] = rawItems.map((entry, idx) => {
      const item = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
      return {
        productId: asTrimmedString(item.productId, 128) || `item_${idx + 1}`,
        name: asTrimmedString(item.name, 100) || `Item ${idx + 1}`,
        sku: asTrimmedString(item.sku, 40),
        barcode: asTrimmedString(item.barcode, 48),
        quantity: asFiniteNumber(item.quantity, 0.01, 100000, 1),
        unitPrice: asFiniteNumber(item.unitPrice, 0, 100000000, 0),
        lineTotal: asFiniteNumber(item.lineTotal, 0, 100000000, 0),
      };
    });

    const rawPay = body.paymentMethod;
    const paymentMethod =
      rawPay === 'card' || rawPay === 'bank_qr' || rawPay === 'split' || rawPay === 'credit'
        ? rawPay
        : 'cash';

    const result = await reportInvoiceToFbr({
      storeId,
      storeName: storeName || 'POS Store',
      saleId,
      invoiceNumber,
      environment,
      posId,
      ntn: asTrimmedString(body.ntn, 24),
      strn: asTrimmedString(body.strn, 24),
      branchCode: asTrimmedString(body.branchCode, 40),
      taxRate: asFiniteNumber(body.taxRate, 0, 50, 0),
      taxAmount: asFiniteNumber(body.taxAmount, 0, 100000000, 0),
      subtotal: asFiniteNumber(body.subtotal, 0, 100000000, 0),
      discount: asFiniteNumber(body.discount, 0, 100000000, 0),
      total: asFiniteNumber(body.total, 0, 100000000, 0),
      paymentMethod,
      status: body.status === 'voided' ? 'voided' : 'completed',
      customerName: asTrimmedString(body.customerName, 80),
      customerPhone: asTrimmedString(body.customerPhone, 32),
      items,
      existingFbrInvoiceNumber: asTrimmedString(body.existingFbrInvoiceNumber, 64),
    });

    res.status(result.ok ? 200 : 502).json(result);
  });

  // Protected JazzCash & Easypaisa backend readiness check
  router.post('/payments/test-connection', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const body = bodyOrNull(req.body);
    if (!body) {
      res.status(400).json({ ok: false, error: 'Invalid JSON request body.' });
      return;
    }

    const environment = asWalletEnvironment(body.environment);
    const jazzcashEnabled = Boolean(body.jazzcashEnabled);
    const easypaisaEnabled = Boolean(body.easypaisaEnabled);
    const jazzcashTillId = asTrimmedString(body.jazzcashTillId, 40);
    const jazzcashAccountNumber = asTrimmedString(body.jazzcashAccountNumber, 32);
    const easypaisaStoreId = asTrimmedString(body.easypaisaStoreId, 40);
    const easypaisaAccountNumber = asTrimmedString(body.easypaisaAccountNumber, 32);

    if (!jazzcashEnabled && !easypaisaEnabled) {
      res.status(400).json({
        ok: false,
        error: 'Enable JazzCash or Easypaisa first before testing payment readiness.',
      });
      return;
    }

    if (jazzcashEnabled && !jazzcashTillId && !jazzcashAccountNumber) {
      res.status(400).json({
        ok: false,
        error: 'Enter JazzCash Till ID or Mobile Account # before testing.',
      });
      return;
    }

    if (easypaisaEnabled && !easypaisaStoreId && !easypaisaAccountNumber) {
      res.status(400).json({
        ok: false,
        error: 'Enter Easypaisa Store / Till ID or Mobile Account # before testing.',
      });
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
    const labels = providersToCheck.map((p) => (p === 'jazzcash' ? 'JazzCash' : 'Easypaisa')).join(' & ');

    res.json({
      ok: true,
      environment,
      mode: liveReady ? 'live_gateway' : environment === 'sandbox' ? 'sandbox_simulated' : 'merchant_qr_manual',
      checks,
      message: liveReady
        ? `${labels} live gateway API ready (${environment.toUpperCase()}).`
        : environment === 'sandbox'
        ? `${labels} Sandbox simulator ready (generate test QR & simulate Paid/Failed inside Billing).`
        : `${labels} Counter Till QR + SMS/App confirmation ready (add gateway API keys in .env anytime for automated push).`,
    });
  });

  // Protected JazzCash / Easypaisa payment initiation
  router.post('/payments/initiate', requireAuth, async (req: AuthenticatedRequest, res: Response) => {
    const body = bodyOrNull(req.body);
    if (!body) {
      res.status(400).json({ ok: false, error: 'Invalid JSON request body.' });
      return;
    }

    const provider = asWalletProvider(body.provider);
    if (!provider) {
      res.status(400).json({ ok: false, error: 'Unsupported digital wallet provider.' });
      return;
    }

    const storeId = asTrimmedString(body.storeId, 128);
    const storeName = asTrimmedString(body.storeName, 80) || 'POS Store';
    const amount = asFiniteNumber(body.amount, 0.01, 100000000, 0);
    if (!storeId || amount <= 0) {
      res.status(400).json({
        ok: false,
        error: 'Valid storeId and positive bill amount are required.',
      });
      return;
    }

    const environment = asWalletEnvironment(body.environment);
    const result = await initiateWalletPayment({
      provider,
      environment,
      storeId,
      storeName,
      amount,
      currency: asTrimmedString(body.currency, 10) || 'PKR',
      tillOrStoreId: asTrimmedString(body.tillOrStoreId, 40),
      accountNumber: asTrimmedString(body.accountNumber, 32),
      payerMobile: asTrimmedString(body.payerMobile, 24),
      invoiceHint: asTrimmedString(body.invoiceHint, 40),
    });

    res.status(result.ok ? 200 : 502).json(result);
  });

  // Protected payment status verification / sandbox test action / cashier manual confirmation
  router.post('/payments/verify', requireAuth, (req: AuthenticatedRequest, res: Response) => {
    const body = bodyOrNull(req.body);
    if (!body) {
      res.status(400).json({ ok: false, error: 'Invalid JSON request body.' });
      return;
    }

    const provider = asWalletProvider(body.provider);
    const txnRef = asTrimmedString(body.txnRef, 64);
    if (!provider || !txnRef || !/^[a-zA-Z0-9_\-]+$/.test(txnRef)) {
      res.status(400).json({
        ok: false,
        error: 'Valid provider and transaction reference are required.',
      });
      return;
    }

    const rawAction = body.action;
    const action: WalletVerifyAction =
      rawAction === 'simulate_paid' ||
      rawAction === 'simulate_failed' ||
      rawAction === 'confirm_manual'
        ? rawAction
        : 'check';

    const result = verifyWalletPayment({
      provider,
      environment: asWalletEnvironment(body.environment),
      txnRef,
      action,
      payerMobile: asTrimmedString(body.payerMobile, 24),
      amount: asFiniteNumber(body.amount, 0, 100000000, 0),
    });

    res.status(result.ok ? 200 : 400).json(result);
  });

  // External Gateway Webhook Callback (HMAC-SHA256 verified with timingSafeEqual)
  router.post('/payments/callback/:provider', (req: Request, res: Response) => {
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
    const outcome = handleWalletCallback({
      provider,
      payload: body,
      signatureHeader: sigHeader,
    });

    res.status(outcome.httpStatus).json({
      ok: outcome.ok,
      txnRef: outcome.txnRef,
      status: outcome.status,
      error: outcome.error,
    });
  });

  // Return JSON 404 for unknown /api/* paths so they never fall through to SPA index.html
  router.use((_req: Request, res: Response) => {
    res.status(404).json({
      ok: false,
      error: 'API endpoint not found.',
    });
  });

  return router;
}

function bodyOrNull(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

