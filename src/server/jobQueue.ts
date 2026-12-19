/**
 * Durable server-side outbound job queue (Sprint 2, MCA-018/019).
 *
 * Pure state-machine + store interface. The Postgres store
 * (src/db/jobQueueRepository.ts) claims rows with
 * SELECT ... FOR UPDATE SKIP LOCKED so multiple workers/serverless
 * invocations can drain the queue browser-independently; the in-memory
 * store mirrors the same semantics for tests/dev (no DB configured).
 *
 * Guarantees:
 * - Enqueue is idempotent per (organizationId, idempotencyKey): a retried
 *   campaign enqueue returns the existing job, never a duplicate.
 * - A job is claimed by exactly one worker (lock + heartbeat timestamp);
 *   stale locks (worker died) become claimable again after lockTtlMs.
 * - Failures retry with exponential backoff until maxAttempts, then
 *   DEAD_LETTER (visible, replayable) — never silently dropped.
 * - UNKNOWN provider outcomes (MCA-019) park the job: it is NOT retried
 *   until a provider status lookup resolves it to succeeded/failed.
 * - Campaigns can be paused/cancelled; progress counts are derived from
 *   job rows, never from browser state.
 */

export type JobType =
  | 'sms' | 'ai_call' | 'email' | 'lead_import' | 'power_dialer' | 'agent_run'
  // Sprint 5 batch C (MCA-047/048): durable sequence steps + workflow runs.
  | 'sequence_step' | 'workflow_run'
  // Sprint 6 batch B (MCA-049/050): signed webhook deliveries + connector
  // syncs (calendar/CRM). Payloads carry ids only; handlers re-load the
  // org-scoped delivery/config rows and re-check configuration at run time.
  | 'webhook_delivery' | 'connector_sync';
export type JobStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'PAUSED'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'UNKNOWN'
  | 'DEAD_LETTER'
  | 'CANCELLED';

export interface OutboundJob {
  id: number;
  organizationId: number;
  jobType: JobType;
  status: JobStatus;
  campaignId: string | null;
  leadId: number | null;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  providerRef: string | null;
  attempts: number;
  maxAttempts: number;
  priority: number;
  runAfter: Date;
  lockedAt: Date | null;
  lockedBy: string | null;
  lastError: string | null;
  createdByUserId: number | null;
  createdAt: Date;
  updatedAt: Date;
  completedAt: Date | null;
}

export interface EnqueueJobInput {
  organizationId: number;
  jobType: JobType;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  campaignId?: string | null;
  leadId?: number | null;
  maxAttempts?: number;
  priority?: number;
  runAfter?: Date;
  createdByUserId?: number | null;
}

export interface JobStore {
  enqueue(input: EnqueueJobInput): Promise<{ job: OutboundJob; duplicate: boolean }>;
  claimNext(workerId: string, now: Date, lockTtlMs: number): Promise<OutboundJob | null>;
  complete(id: number, result: Record<string, unknown>, providerRef?: string | null): Promise<void>;
  fail(id: number, error: string, now: Date): Promise<OutboundJob>;
  /** Terminal failure (gate block/bad request): straight to DEAD_LETTER. */
  failTerminal(id: number, error: string, now: Date): Promise<OutboundJob>;
  markUnknown(id: number, providerRef: string | null, error: string): Promise<void>;
  resolveUnknown(id: number, outcome: 'succeeded' | 'failed', now: Date): Promise<OutboundJob>;
  setCampaignStatus(
    organizationId: number,
    campaignId: string,
    status: 'PAUSED' | 'PENDING' | 'CANCELLED'
  ): Promise<number>;
  cancelJob(organizationId: number, id: number): Promise<boolean>;
  replayDeadLetter(organizationId: number, id: number, now: Date): Promise<boolean>;
  getJob(organizationId: number, id: number): Promise<OutboundJob | null>;
  listJobs(
    organizationId: number,
    opts?: { campaignId?: string; status?: JobStatus; limit?: number; offset?: number }
  ): Promise<{ jobs: OutboundJob[]; total: number }>;
  campaignProgress(
    organizationId: number,
    campaignId: string
  ): Promise<Record<JobStatus, number> & { total: number }>;
}

export const DEFAULT_LOCK_TTL_MS = 5 * 60 * 1000;

/** Exponential backoff: 30s, 2m, 8m, 32m... capped at 1h. */
export function retryBackoffMs(attempt: number): number {
  const base = 30_000 * Math.pow(4, Math.max(0, attempt - 1));
  return Math.min(base, 60 * 60 * 1000);
}

export function emptyProgress(): Record<JobStatus, number> & { total: number } {
  return {
    PENDING: 0, RUNNING: 0, PAUSED: 0, SUCCEEDED: 0, FAILED: 0,
    UNKNOWN: 0, DEAD_LETTER: 0, CANCELLED: 0, total: 0,
  };
}

/** In-memory store with identical semantics (tests / no-DB dev only). */
export class InMemoryJobStore implements JobStore {
  private jobs: OutboundJob[] = [];
  private nextId = 1;

  async enqueue(input: EnqueueJobInput) {
    const existing = this.jobs.find(
      (j) => j.organizationId === input.organizationId && j.idempotencyKey === input.idempotencyKey
    );
    if (existing) return { job: { ...existing }, duplicate: true };
    const now = new Date();
    const job: OutboundJob = {
      id: this.nextId++,
      organizationId: input.organizationId,
      jobType: input.jobType,
      status: 'PENDING',
      campaignId: input.campaignId ?? null,
      leadId: input.leadId ?? null,
      idempotencyKey: input.idempotencyKey,
      payload: input.payload,
      result: null,
      providerRef: null,
      attempts: 0,
      maxAttempts: input.maxAttempts ?? 3,
      priority: input.priority ?? 0,
      runAfter: input.runAfter ?? now,
      lockedAt: null,
      lockedBy: null,
      lastError: null,
      createdByUserId: input.createdByUserId ?? null,
      createdAt: now,
      updatedAt: now,
      completedAt: null,
    };
    this.jobs.push(job);
    return { job: { ...job }, duplicate: false };
  }

  async claimNext(workerId: string, now: Date, lockTtlMs = DEFAULT_LOCK_TTL_MS) {
    const claimable = this.jobs
      .filter(
        (j) =>
          j.runAfter <= now &&
          (j.status === 'PENDING' ||
            (j.status === 'RUNNING' &&
              j.lockedAt !== null &&
              now.getTime() - j.lockedAt.getTime() > lockTtlMs))
      )
      .sort((a, b) => b.priority - a.priority || a.runAfter.getTime() - b.runAfter.getTime() || a.id - b.id);
    const job = claimable[0];
    if (!job) return null;
    job.status = 'RUNNING';
    job.lockedAt = now;
    job.lockedBy = workerId;
    job.attempts += 1;
    job.updatedAt = now;
    return { ...job };
  }

  private find(id: number): OutboundJob {
    const job = this.jobs.find((j) => j.id === id);
    if (!job) throw new Error(`Job ${id} not found`);
    return job;
  }

  async complete(id: number, result: Record<string, unknown>, providerRef?: string | null) {
    const job = this.find(id);
    job.status = 'SUCCEEDED';
    job.result = result;
    if (providerRef !== undefined) job.providerRef = providerRef;
    job.lockedAt = null; job.lockedBy = null;
    job.completedAt = new Date(); job.updatedAt = job.completedAt;
  }

  async fail(id: number, error: string, now: Date) {
    const job = this.find(id);
    job.lastError = error;
    job.lockedAt = null; job.lockedBy = null; job.updatedAt = now;
    if (job.attempts >= job.maxAttempts) {
      job.status = 'DEAD_LETTER';
      job.completedAt = now;
    } else {
      job.status = 'PENDING';
      job.runAfter = new Date(now.getTime() + retryBackoffMs(job.attempts));
    }
    return { ...job };
  }

  async failTerminal(id: number, error: string, now: Date) {
    const job = this.find(id);
    job.status = 'DEAD_LETTER'; job.lastError = error;
    job.lockedAt = null; job.lockedBy = null;
    job.completedAt = now; job.updatedAt = now;
    return { ...job };
  }

  async markUnknown(id: number, providerRef: string | null, error: string) {
    const job = this.find(id);
    job.status = 'UNKNOWN';
    job.providerRef = providerRef;
    job.lastError = error;
    job.lockedAt = null; job.lockedBy = null; job.updatedAt = new Date();
  }

  async resolveUnknown(id: number, outcome: 'succeeded' | 'failed', now: Date) {
    const job = this.find(id);
    if (job.status !== 'UNKNOWN') return { ...job };
    if (outcome === 'succeeded') {
      job.status = 'SUCCEEDED';
      job.completedAt = now;
    } else if (job.attempts >= job.maxAttempts) {
      job.status = 'DEAD_LETTER';
      job.completedAt = now;
    } else {
      // Provider confirmed it never sent: safe to retry.
      job.status = 'PENDING';
      job.runAfter = now;
    }
    job.updatedAt = now;
    return { ...job };
  }

  async setCampaignStatus(organizationId: number, campaignId: string, status: 'PAUSED' | 'PENDING' | 'CANCELLED') {
    let changed = 0;
    for (const job of this.jobs) {
      if (job.organizationId !== organizationId || job.campaignId !== campaignId) continue;
      if (status === 'PAUSED' && job.status === 'PENDING') { job.status = 'PAUSED'; changed++; }
      else if (status === 'PENDING' && job.status === 'PAUSED') { job.status = 'PENDING'; changed++; }
      else if (status === 'CANCELLED' && (job.status === 'PENDING' || job.status === 'PAUSED')) {
        job.status = 'CANCELLED'; job.completedAt = new Date(); changed++;
      }
    }
    return changed;
  }

  async cancelJob(organizationId: number, id: number) {
    const job = this.jobs.find((j) => j.id === id && j.organizationId === organizationId);
    if (!job || (job.status !== 'PENDING' && job.status !== 'PAUSED')) return false;
    job.status = 'CANCELLED'; job.completedAt = new Date();
    return true;
  }

  async replayDeadLetter(organizationId: number, id: number, now: Date) {
    const job = this.jobs.find((j) => j.id === id && j.organizationId === organizationId);
    if (!job || job.status !== 'DEAD_LETTER') return false;
    job.status = 'PENDING'; job.attempts = 0; job.runAfter = now; job.completedAt = null;
    return true;
  }

  async getJob(organizationId: number, id: number) {
    const job = this.jobs.find((j) => j.id === id && j.organizationId === organizationId);
    return job ? { ...job } : null;
  }

  async listJobs(organizationId: number, opts: { campaignId?: string; status?: JobStatus; limit?: number; offset?: number } = {}) {
    const filtered = this.jobs.filter(
      (j) =>
        j.organizationId === organizationId &&
        (!opts.campaignId || j.campaignId === opts.campaignId) &&
        (!opts.status || j.status === opts.status)
    );
    const offset = opts.offset ?? 0;
    const limit = Math.min(opts.limit ?? 100, 500);
    return { jobs: filtered.slice(offset, offset + limit).map((j) => ({ ...j })), total: filtered.length };
  }

  async campaignProgress(organizationId: number, campaignId: string) {
    const progress = emptyProgress();
    for (const job of this.jobs) {
      if (job.organizationId !== organizationId || job.campaignId !== campaignId) continue;
      progress[job.status] += 1;
      progress.total += 1;
    }
    return progress;
  }
}

export type JobHandler = (job: OutboundJob) => Promise<{
  result: Record<string, unknown>;
  providerRef?: string | null;
}>;

/** Thrown by handlers when the provider outcome is ambiguous (timeout etc). */
export class UnknownOutcomeError extends Error {
  providerRef: string | null;
  constructor(message: string, providerRef: string | null = null) {
    super(message);
    this.name = 'UnknownOutcomeError';
    this.providerRef = providerRef;
  }
}

/**
 * Drain up to `maxJobs` claimable jobs. Browser-independent: invoked from
 * cron/worker endpoint. UNKNOWN outcomes park, never blind-retry.
 */
export async function drainJobQueue(
  store: JobStore,
  handlers: Partial<Record<JobType, JobHandler>>,
  opts: { workerId: string; maxJobs?: number; now?: () => Date; lockTtlMs?: number }
): Promise<{ claimed: number; succeeded: number; failed: number; unknown: number; deadLetter: number }> {
  const stats = { claimed: 0, succeeded: 0, failed: 0, unknown: 0, deadLetter: 0 };
  const maxJobs = opts.maxJobs ?? 25;
  for (let i = 0; i < maxJobs; i++) {
    const now = opts.now ? opts.now() : new Date();
    const job = await store.claimNext(opts.workerId, now, opts.lockTtlMs ?? DEFAULT_LOCK_TTL_MS);
    if (!job) break;
    stats.claimed += 1;
    const handler = handlers[job.jobType];
    if (!handler) {
      const after = await store.fail(job.id, `No handler registered for job type ${job.jobType}`, now);
      if (after.status === 'DEAD_LETTER') stats.deadLetter += 1; else stats.failed += 1;
      continue;
    }
    try {
      const { result, providerRef } = await handler(job);
      await store.complete(job.id, result, providerRef ?? null);
      stats.succeeded += 1;
    } catch (err: any) {
      if (err instanceof UnknownOutcomeError) {
        await store.markUnknown(job.id, err.providerRef, err.message);
        stats.unknown += 1;
      } else if (err?.terminal) {
        await store.failTerminal(job.id, String(err?.message || err), opts.now ? opts.now() : new Date());
        stats.deadLetter += 1;
      } else {
        const after = await store.fail(job.id, String(err?.message || err), opts.now ? opts.now() : new Date());
        if (after.status === 'DEAD_LETTER') stats.deadLetter += 1; else stats.failed += 1;
      }
    }
  }
  return stats;
}
