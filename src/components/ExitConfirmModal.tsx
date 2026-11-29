import React from 'react';
import { LogOut, X } from 'lucide-react';
import { useBackHandler } from '../hooks/useBackNavigation';

interface ExitConfirmModalProps {
  isOpen: boolean;
  stillOpenNotice: boolean;
  onStay: () => void;
  onConfirmExit: () => void;
}

export const ExitConfirmModal: React.FC<ExitConfirmModalProps> = ({
  isOpen,
  stillOpenNotice,
  onStay,
  onConfirmExit,
}) => {
  // Pressing Back again while this dialog is open safely returns to the app screen
  useBackHandler(isOpen, onStay, 120);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/65 backdrop-blur-xs p-4 no-print"
      role="dialog"
      aria-modal="true"
      aria-labelledby="exit-app-title"
    >
      <div className="w-full max-w-sm rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-2xl overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-red-100 dark:bg-red-950/60 text-red-600 dark:text-red-400 flex items-center justify-center shrink-0">
              <LogOut className="w-4 h-4" />
            </div>
            <h3
              id="exit-app-title"
              className="text-base font-bold font-display text-slate-900 dark:text-slate-100"
            >
              Close App?
            </h3>
          </div>
          <button
            type="button"
            onClick={onStay}
            className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
            aria-label="Stay in app"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-3">
          <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
            You are on the home screen. Are you sure you want to exit BazaarFlow POS?
          </p>
          {stillOpenNotice && (
            <div className="rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
              Browser security prevents closing this tab automatically. Press Back once more or close this tab directly.
            </div>
          )}
        </div>

        <div className="px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950/60 flex items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onStay}
            className="rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 px-4 py-2 text-xs font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            Stay
          </button>
          <button
            type="button"
            onClick={onConfirmExit}
            className="rounded-lg bg-red-600 hover:bg-red-700 px-4 py-2 text-xs font-semibold text-white cursor-pointer"
          >
            Yes, Exit App
          </button>
        </div>
      </div>
    </div>
  );
};
