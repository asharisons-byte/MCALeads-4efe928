/**
 * Honest queue / delivery status labelling (MCA-056, Sprint 7 Batch A).
 *
 * The durable job queue and the SMS pipeline use statuses such as
 * QUEUED / PENDING / PROCESSING / UNKNOWN. Those must never be
 * presented to the user as "Sent": a queued message has not left the
 * building, and an unknown outcome must be verified before anyone
 * resends (a blind resend can double-message a lead). Only an
 * explicit SENT / DELIVERED provider status may claim delivery.
 *
 * This is a pure labelling helper — it reads the existing status
 * values produced by the Sprint 2 durable queue and the messaging
 * service; it does not change any send behaviour.
 */

export type QueueStatusKind =
  | 'queued'
  | 'processing'
  | 'unknown'
  | 'sent'
  | 'delivered'
  | 'failed'
  | 'cancelled'
  | 'unrecognised';

export interface QueueStatusDescription {
  kind: QueueStatusKind;
  /** Short chip label. */
  label: string;
  /** One-line honest explanation for tooltips / aria-labels. */
  detail: string;
  /** True only when the provider has confirmed the send. */
  claimsSent: boolean;
}

const QUEUED = new Set(['QUEUED', 'PENDING', 'SCHEDULED', 'WAITING', 'RETRYING', 'RETRY']);
const PROCESSING = new Set(['PROCESSING', 'RUNNING', 'SENDING', 'IN_PROGRESS', 'CLAIMED']);
const UNKNOWN = new Set(['UNKNOWN', 'TIMEOUT', 'TIMED_OUT', 'AMBIGUOUS']);
const FAILED = new Set([
  'FAILED',
  'ERROR',
  'UNDELIVERED',
  'DELIVERY_FAILED',
  'SENDING_FAILED',
  'REJECTED',
  'BLOCKED',
  'DEAD',
  'DEAD_LETTER',
]);
const CANCELLED = new Set(['CANCELLED', 'CANCELED', 'SUPPRESSED', 'SKIPPED']);

export function describeQueueStatus(
  status?: string | null
): QueueStatusDescription {
  const s = String(status || '').trim().toUpperCase();

  if (s === 'DELIVERED') {
    return {
      kind: 'delivered',
      label: 'Delivered',
      detail: 'The provider confirmed delivery.',
      claimsSent: true,
    };
  }
  if (s === 'SENT') {
    return {
      kind: 'sent',
      label: 'Sent',
      detail: 'The provider accepted the message for delivery.',
      claimsSent: true,
    };
  }
  if (QUEUED.has(s)) {
    return {
      kind: 'queued',
      label: 'Queued — not sent yet',
      detail:
        'Waiting in the durable queue (for example quiet hours, caps or a retry). It has not been sent.',
      claimsSent: false,
    };
  }
  if (PROCESSING.has(s)) {
    return {
      kind: 'processing',
      label: 'Sending…',
      detail: 'A worker has claimed this job; the provider has not confirmed yet.',
      claimsSent: false,
    };
  }
  if (UNKNOWN.has(s)) {
    return {
      kind: 'unknown',
      label: 'Unknown — verify before resending',
      detail:
        'The provider outcome is unknown (for example a timeout). Check the provider record before resending so the lead is not messaged twice.',
      claimsSent: false,
    };
  }
  if (FAILED.has(s)) {
    return {
      kind: 'failed',
      label: 'Failed',
      detail: 'The send failed; see the error detail on the record.',
      claimsSent: false,
    };
  }
  if (CANCELLED.has(s)) {
    return {
      kind: 'cancelled',
      label: 'Cancelled',
      detail: 'This job was cancelled or suppressed and will not be sent.',
      claimsSent: false,
    };
  }
  return {
    kind: 'unrecognised',
    label: s ? `Status: ${s.toLowerCase()}` : 'Status unknown',
    detail: 'No confirmed provider status is recorded for this item.',
    claimsSent: false,
  };
}
