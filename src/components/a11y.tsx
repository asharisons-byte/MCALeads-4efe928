/**
 * Shared accessibility primitives (MCA-055, Sprint 7 Batch A).
 *
 * Consolidates the patterns the audit found missing or hand-rolled
 * inconsistently across surfaces: skip link, live regions, honest
 * empty/error states, a modal focus trap with Escape + focus
 * restoration, and the honest queue-status chip (MCA-056).
 * Styling uses the design tokens in `src/design/tokens.ts` /
 * `src/index.css`; no new dependencies.
 */
import React, { useEffect, useRef } from 'react';
import { describeQueueStatus } from '../lib/queueStatus.js';

/** Visually hidden until focused; first tab stop in the app shell. */
export const SkipLink: React.FC<{ targetId?: string }> = ({
  targetId = 'main-content',
}) => (
  <a href={`#${targetId}`} className="mca-skip-link">
    Skip to main content
  </a>
);

/**
 * Polite live region for status changes that are not focus moves
 * (sync notices, queue transitions, save confirmations).
 */
export const LiveRegion: React.FC<{
  message?: string | null;
  assertive?: boolean;
}> = ({ message, assertive = false }) => (
  <div
    role={assertive ? 'alert' : 'status'}
    aria-live={assertive ? 'assertive' : 'polite'}
    aria-atomic="true"
    className="sr-only"
  >
    {message || ''}
  </div>
);

export const EmptyState: React.FC<{
  title: string;
  detail?: string;
  action?: React.ReactNode;
}> = ({ title, detail, action }) => (
  <div
    role="status"
    className="rounded-xl border border-dashed border-slate-700 bg-slate-900/60 p-8 text-center"
  >
    <p className="text-sm font-semibold text-slate-200">{title}</p>
    {detail && <p className="mt-1 text-xs text-slate-400">{detail}</p>}
    {action && <div className="mt-4 flex justify-center">{action}</div>}
  </div>
);

export const ErrorState: React.FC<{
  title: string;
  detail?: string;
  action?: React.ReactNode;
}> = ({ title, detail, action }) => (
  <div
    role="alert"
    className="rounded-xl border border-rose-500/40 bg-rose-950/40 p-4 text-sm text-rose-200"
  >
    <p className="font-semibold">{title}</p>
    {detail && <p className="mt-1 text-xs text-rose-200/90">{detail}</p>}
    {action && <div className="mt-3">{action}</div>}
  </div>
);

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])',
].join(',');

/**
 * Modal keyboard behaviour: focus moves into the dialog on open,
 * Tab / Shift+Tab cycle inside it, Escape closes, and focus returns
 * to the element that opened it. Attach the returned ref to the
 * dialog container and give that container role="dialog"
 * aria-modal="true" plus an accessible name.
 */
export function useModalA11y<T extends HTMLElement>(
  isOpen: boolean,
  onClose: () => void
): React.RefObject<T | null> {
  const containerRef = useRef<T | null>(null);
  const previouslyFocused = useRef<HTMLElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return;
    previouslyFocused.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const container = containerRef.current;
    if (container) {
      const first = container.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      (first || container).focus({ preventScroll: true });
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab' || !containerRef.current) return;
      const focusable = Array.from(
        containerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)
      ).filter((el) => el.offsetParent !== null || el === document.activeElement);
      if (focusable.length === 0) {
        event.preventDefault();
        return;
      }
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };

    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      previouslyFocused.current?.focus({ preventScroll: true });
    };
  }, [isOpen]);

  return containerRef;
}

const QUEUE_CHIP_CLASSES: Record<string, string> = {
  queued: 'bg-amber-500/15 text-amber-300 border-amber-500/40',
  processing: 'bg-sky-500/15 text-sky-300 border-sky-500/40',
  unknown: 'bg-orange-500/15 text-orange-300 border-orange-500/40',
  sent: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
  delivered: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40',
  failed: 'bg-rose-500/15 text-rose-300 border-rose-500/40',
  cancelled: 'bg-slate-500/15 text-slate-300 border-slate-500/40',
  unrecognised: 'bg-slate-500/15 text-slate-300 border-slate-500/40',
};

/**
 * Honest delivery/queue chip: queued and unknown states are labelled
 * as such and never rendered as "Sent" (see lib/queueStatus.ts).
 */
export const QueueStatusChip: React.FC<{ status?: string | null }> = ({ status }) => {
  const described = describeQueueStatus(status);
  return (
    <span
      title={described.detail}
      aria-label={`${described.label}. ${described.detail}`}
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-semibold ${
        QUEUE_CHIP_CLASSES[described.kind] || QUEUE_CHIP_CLASSES.unrecognised
      }`}
    >
      {described.label}
    </span>
  );
};
