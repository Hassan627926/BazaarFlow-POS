import React, { useEffect, useRef, useState } from 'react';
import { doc, onSnapshot } from 'firebase/firestore';
import {
  CheckCircle2,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Smartphone,
  Wallet,
  X,
  XCircle,
} from 'lucide-react';
import { db } from '../firebase';
import type { DigitalPaymentStatus, StoreConfig } from '../types';
import { generateQrDataUrl } from '../utils/fbrClient';
import { useBackHandler } from '../hooks/useBackNavigation';
import { formatMoney } from '../utils/posHelpers';
import {
  formatDigitalProviderName,
  getStoreWalletEnvironment,
  initiateDigitalPayment,
  verifyDigitalPayment,
  type WalletGatewayProvider,
  type WalletInitiateResponse,
} from '../utils/walletClient';

export interface ConfirmedDigitalPayment {
  provider: WalletGatewayProvider;
  txnRef: string;
  status: 'paid';
  payerMobile?: string;
  paidAt: string;
}

interface DigitalWalletModalProps {
  open: boolean;
  store: StoreConfig;
  provider: WalletGatewayProvider;
  amount: number;
  initialMobile?: string;
  invoiceHint?: string;
  saleId?: string;
  onClose: () => void;
  onConfirmed: (result: ConfirmedDigitalPayment) => void;
}

export const DigitalWalletModal: React.FC<DigitalWalletModalProps> = ({
  open,
  store,
  provider,
  amount,
  initialMobile = '',
  invoiceHint = '',
  saleId,
  onClose,
  onConfirmed,
}) => {
  const [payerMobile, setPayerMobile] = useState(initialMobile);
  const [initiating, setInitiating] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const [session, setSession] = useState<WalletInitiateResponse | null>(null);
  const [status, setStatus] = useState<DigitalPaymentStatus>('pending');
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const confirmedTxnRef = useRef<string | null>(null);
  const onConfirmedRef = useRef(onConfirmed);
  const payerMobileRef = useRef(payerMobile);

  useEffect(() => {
    onConfirmedRef.current = onConfirmed;
  }, [onConfirmed]);

  useEffect(() => {
    payerMobileRef.current = payerMobile;
  }, [payerMobile]);

  useBackHandler(open, onClose, 92);

  const environment = getStoreWalletEnvironment(store);
  const providerLabel = formatDigitalProviderName(provider);
  const tillOrStoreId =
    provider === 'jazzcash'
      ? (store.jazzcashTillId ?? '').trim()
      : (store.easypaisaStoreId ?? '').trim();
  const accountNumber =
    provider === 'jazzcash'
      ? (store.jazzcashAccountNumber ?? '').trim()
      : (store.easypaisaAccountNumber ?? '').trim();

  const emitConfirmedOnce = (payload: ConfirmedDigitalPayment) => {
    if (confirmedTxnRef.current === payload.txnRef) return;
    confirmedTxnRef.current = payload.txnRef;
    onConfirmedRef.current(payload);
  };

  const runInitiate = async (mobileOverride?: string) => {
    setInitiating(true);
    setError(null);
    setMessage(null);
    setStatus('pending');
    confirmedTxnRef.current = null;
    try {
      const res = await initiateDigitalPayment({
        store,
        provider,
        amount,
        payerMobile: mobileOverride ?? payerMobile,
        invoiceHint,
        saleId,
      });
      if (!res.ok) {
        setError(res.error || `Unable to initiate ${providerLabel} payment.`);
        setSession(null);
        setQrDataUrl('');
        return;
      }
      setSession(res);
      setStatus(res.status);
      setMessage(res.message || null);
      if (res.qrData) {
        const img = await generateQrDataUrl(res.qrData, 210);
        setQrDataUrl(img);
      } else {
        setQrDataUrl('');
      }
      if (res.status === 'paid') {
        emitConfirmedOnce({
          provider,
          txnRef: res.txnRef,
          status: 'paid',
          payerMobile: res.payerMobile || payerMobile.trim() || undefined,
          paidAt: res.paidAt || new Date().toISOString(),
        });
      }
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : `Unable to reach server for ${providerLabel} payment.`
      );
    } finally {
      setInitiating(false);
    }
  };

  useEffect(() => {
    if (!open) {
      setSession(null);
      setQrDataUrl('');
      setError(null);
      setMessage(null);
      setStatus('pending');
      confirmedTxnRef.current = null;
      return;
    }
    setPayerMobile(initialMobile);
    void runInitiate(initialMobile);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, provider, amount]);

  // Real-time Firestore listener so gateway webhook callbacks auto-confirm the modal without polling spam
  useEffect(() => {
    if (!open || !session?.txnRef) return;
    const txnRef = session.txnRef;
    const txnDocRef = doc(db, 'stores', store.id, 'walletTransactions', txnRef);
    const unsub = onSnapshot(
      txnDocRef,
      (snap) => {
        if (!snap.exists()) return;
        const data = snap.data() as {
          status?: DigitalPaymentStatus;
          payerMobile?: string;
          paidAt?: string;
          amountMismatchWarning?: boolean;
          mismatchDetails?: string;
        };
        if (data.amountMismatchWarning) {
          setError(
            data.mismatchDetails
              ? `Payment amount mismatch detected: ${data.mismatchDetails}`
              : 'Gateway callback reported an amount mismatch. Please verify payment manually.'
          );
        }
        if (data.status === 'paid') {
          setStatus('paid');
          setMessage('Payment confirmed via live wallet notification.');
          emitConfirmedOnce({
            provider,
            txnRef,
            status: 'paid',
            payerMobile: data.payerMobile || payerMobileRef.current.trim() || undefined,
            paidAt: data.paidAt || new Date().toISOString(),
          });
        } else if (data.status === 'failed') {
          setStatus('failed');
          setMessage('Customer wallet payment failed or was declined.');
        }
      },
      () => {
        // Fallback manual check & confirm controls remain available if listener disconnects
      }
    );

    return () => unsub();
  }, [open, store.id, session?.txnRef, provider]);

  if (!open) return null;

  const handleAction = async (
    action: 'check' | 'simulate_paid' | 'simulate_failed' | 'confirm_manual'
  ) => {
    if (!session) return;
    setVerifying(true);
    setError(null);
    try {
      const res = await verifyDigitalPayment({
        store,
        provider,
        txnRef: session.txnRef,
        action,
        payerMobile,
        amount,
      });
      if (!res.ok) {
        setError(res.error || 'Verification failed.');
        return;
      }
      setStatus(res.status);
      setMessage(res.message || null);
      if (res.status === 'paid') {
        emitConfirmedOnce({
          provider,
          txnRef: res.txnRef,
          status: 'paid',
          payerMobile: res.payerMobile || payerMobile.trim() || undefined,
          paidAt: res.paidAt || new Date().toISOString(),
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to verify payment status.');
    } finally {
      setVerifying(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/75 flex items-center justify-center p-4">
      <div className="w-full max-w-md rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-5 space-y-4 shadow-2xl max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <div
              className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                provider === 'jazzcash'
                  ? 'bg-red-100 text-red-700 dark:bg-red-950/70 dark:text-red-300'
                  : 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950/70 dark:text-emerald-300'
              }`}
            >
              <Wallet className="w-4.5 h-4.5" />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm font-bold font-display text-slate-900 dark:text-slate-100 truncate">
                {providerLabel} Payment
              </h3>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {environment === 'sandbox'
                  ? 'Sandbox Simulator Mode (Safe Test)'
                  : session?.mode === 'live_gateway'
                  ? 'Live Merchant Gateway'
                  : 'Counter Till QR & SMS/App Verification'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 cursor-pointer"
            aria-label="Close digital wallet payment modal"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Bill Amount Banner */}
        <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-4 py-3 flex items-center justify-between gap-2">
          <div>
            <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
              Payable Amount
            </div>
            <div className="text-lg font-bold font-mono tabular-nums text-slate-900 dark:text-slate-100">
              {formatMoney(amount, store.currency)}
            </div>
          </div>
          <div className="text-right text-[11px] text-slate-600 dark:text-slate-400">
            {tillOrStoreId && (
              <div>
                Till/ID: <strong className="font-mono text-slate-800 dark:text-slate-200">{tillOrStoreId}</strong>
              </div>
            )}
            {accountNumber && (
              <div>
                Acct: <strong className="font-mono text-slate-800 dark:text-slate-200">{accountNumber}</strong>
              </div>
            )}
          </div>
        </div>

        {/* Customer Mobile (Optional MPIN Push / Reference) */}
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <Smartphone className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="tel"
              value={payerMobile}
              onChange={(e) => setPayerMobile(e.target.value)}
              placeholder="Customer Mobile # (e.g. 03001234567)"
              maxLength={24}
              className="w-full rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950 pl-8 pr-3 py-2 text-xs font-mono text-slate-900 dark:text-slate-100"
            />
          </div>
          <button
            type="button"
            disabled={initiating || verifying}
            onClick={() => void runInitiate(payerMobile)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 disabled:opacity-50 cursor-pointer shrink-0"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${initiating ? 'animate-spin' : ''}`} />
            <span>Refresh QR</span>
          </button>
        </div>

        {/* QR Display & Transaction Ref */}
        <div className="rounded-xl border border-dashed border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-950 p-4 flex flex-col items-center text-center space-y-2.5">
          {initiating ? (
            <div className="py-10 flex flex-col items-center gap-2 text-xs text-slate-500">
              <Loader2 className="w-6 h-6 animate-spin text-teal-600" />
              <span>Generating {providerLabel} QR &amp; reference...</span>
            </div>
          ) : qrDataUrl ? (
            <>
              <div className="rounded-xl bg-white p-2 border border-slate-200">
                <img
                  src={qrDataUrl}
                  alt={`${providerLabel} QR Code`}
                  className="w-44 h-44 object-contain"
                />
              </div>
              {session?.txnRef && (
                <div className="text-[11px] font-mono text-slate-600 dark:text-slate-300 break-all">
                  Ref: <strong>{session.txnRef}</strong>
                </div>
              )}
              <div
                className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-[11px] font-semibold ${
                  status === 'paid'
                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                    : status === 'failed'
                    ? 'bg-red-100 text-red-800 dark:bg-red-950/60 dark:text-red-300'
                    : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                }`}
              >
                {status === 'paid' ? (
                  <CheckCircle2 className="w-3.5 h-3.5" />
                ) : status === 'failed' ? (
                  <XCircle className="w-3.5 h-3.5" />
                ) : (
                  <ShieldCheck className="w-3.5 h-3.5" />
                )}
                <span>
                  {status === 'paid'
                    ? 'Payment Confirmed'
                    : status === 'failed'
                    ? 'Payment Failed — Retry'
                    : 'Awaiting Customer Payment'}
                </span>
              </div>
            </>
          ) : (
            <div className="py-6 text-xs text-slate-500">
              No active QR session yet. Click Refresh QR to try again.
            </div>
          )}
        </div>

        {message && !error && (
          <div className="rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 px-3 py-2 text-[11px] text-slate-600 dark:text-slate-300">
            {message}
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/40 px-3 py-2 text-xs text-red-700 dark:text-red-300">
            {error}
          </div>
        )}

        {/* Action Footer */}
        {session && (
          <div className="space-y-2 pt-1">
            {environment === 'sandbox' ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <button
                  type="button"
                  disabled={verifying || initiating}
                  onClick={() => void handleAction('simulate_paid')}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 px-4 py-2.5 text-xs font-semibold text-white disabled:opacity-50 cursor-pointer"
                >
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>{verifying ? 'Confirming...' : 'Simulate Customer Paid'}</span>
                </button>
                <button
                  type="button"
                  disabled={verifying || initiating}
                  onClick={() => void handleAction('simulate_failed')}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-red-200 dark:border-red-900 bg-red-50 dark:bg-red-950/40 px-4 py-2.5 text-xs font-semibold text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-950/70 disabled:opacity-50 cursor-pointer"
                >
                  <XCircle className="w-4 h-4 shrink-0" />
                  <span>Simulate Failed</span>
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                {session.mode === 'live_gateway' && (
                  <button
                    type="button"
                    disabled={verifying || initiating}
                    onClick={() => void handleAction('check')}
                    className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 px-4 py-2.5 text-xs font-semibold text-slate-800 dark:text-slate-100 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${verifying ? 'animate-spin' : ''}`} />
                    <span>Check Gateway Status</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={verifying || initiating}
                  onClick={() => void handleAction('confirm_manual')}
                  className="w-full inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 px-4 py-2.5 text-xs font-semibold text-white disabled:opacity-50 cursor-pointer"
                >
                  <CheckCircle2 className="w-4 h-4 shrink-0" />
                  <span>
                    {verifying ? 'Confirming...' : 'Confirm Payment Received (SMS / App)'}
                  </span>
                </button>
              </div>
            )}

            <button
              type="button"
              disabled={verifying}
              onClick={onClose}
              className="w-full rounded-xl border border-slate-200 dark:border-slate-700 px-4 py-2 text-xs font-medium text-slate-600 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800 cursor-pointer"
            >
              Cancel / Switch Payment Method
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
