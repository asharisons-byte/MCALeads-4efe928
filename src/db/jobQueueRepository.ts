/**
 * Postgres-backed durable job queue store (Sprint 2, MCA-018/019).
 * Claims use SELECT ... FOR UPDATE SKIP LOCKED inside a transaction so
 * concurrent workers never claim the same job. All tenant reads/writes are
 * organisation-scoped; the worker drain runs under 'service' RLS context
 * (jobs carry organization_id and handlers must re-check consent/gates
 * per job — enqueue-time checks are never trusted at send time).
 */
import { sql } from 'drizzle-orm';
import { db, isDbConfigured } from './index.js';
import {
  emptyProgress,
  retryBackoffMs,
  InMemoryJobStore,
  type EnqueueJobInput,
  type JobStatus,
  type JobStore,
  type OutboundJob,
} from '../server/jobQueue.js';

function rowToJob(r: any): OutboundJob {
  return {
    id: Number(r.id),
    organizationId: Number(r.organization_id),
    jobType: r.job_type,
    status: r.status,
    campaignId: r.campaign_id ?? null,
    leadId: r.lead_id != null ? Number(r.lead_id) : null,
    idempotencyKey: r.idempotency_key,
    payload: r.payload || {},
    result: r.result ?? null,
    providerRef: r.provider_ref ?? null,
    attempts: Number(r.attempts || 0),
    maxAttempts: Number(r.max_attempts || 3),
    priority: Number(r.priority || 0),
    runAfter: new Date(r.run_after),
    lockedAt: r.locked_at ? new Date(r.locked_at) : null,
    lockedBy: r.locked_by ?? null,
    lastError: r.last_error ?? null,
    createdByUserId: r.created_by_user_id != null ? Number(r.created_by_user_id) : null,
    createdAt: new Date(r.created_at),
    updatedAt: new Date(r.updated_at),
    completedAt: r.completed_at ? new Date(r.completed_at) : null,
  };
}

const COLS = sql`id, organization_id, job_type, status, campaign_id, lead_id,
  idempotency_key, payload, result, provider_ref, attempts, max_attempts,
  priority, run_after, locked_at, locked_by, last_error, created_by_user_id,
  created_at, updated_at, completed_at`;

class PostgresJobStore implements JobStore {
  async enqueue(input: EnqueueJobInput) {
    const inserted: any = await db.execute(sql`
      INSERT INTO outbound_jobs
        (organization_id, job_type, campaign_id, lead_id, idempotency_key,
         payload, max_attempts, priority, run_after, created_by_user_id)
      VALUES (${input.organizationId}, ${input.jobType}, ${input.campaignId ?? null},
              ${input.leadId ?? null}, ${input.idempotencyKey},
              ${JSON.stringify(input.payload)}::jsonb, ${input.maxAttempts ?? 3},
              ${input.priority ?? 0}, ${input.runAfter ?? new Date()},
              ${input.createdByUserId ?? null})
      ON CONFLICT (organization_id, idempotency_key) DO NOTHING
      RETURNING ${COLS}`);
    const rows = inserted.rows || inserted;
    if (rows[0]) return { job: rowToJob(rows[0]), duplicate: false };
    const existing: any = await db.execute(sql`
      SELECT ${COLS} FROM outbound_jobs
      WHERE organization_id = ${input.organizationId}
        AND idempotency_key = ${input.idempotencyKey} LIMIT 1`);
    const erows = existing.rows || existing;
    return { job: rowToJob(erows[0]), duplicate: true };
  }

  async claimNext(workerId: string, now: Date, lockTtlMs: number) {
    const staleBefore = new Date(now.getTime() - lockTtlMs);
    const res: any = await db.execute(sql`
      UPDATE outbound_jobs SET status = 'RUNNING', locked_at = ${now},
        locked_by = ${workerId}, attempts = attempts + 1, updated_at = ${now}
      WHERE id = (
        SELECT id FROM outbound_jobs
        WHERE run_after <= ${now}
          AND (status = 'PENDING'
               OR (status = 'RUNNING' AND locked_at < ${staleBefore}))
        ORDER BY priority DESC, run_after ASC, id ASC
        FOR UPDATE SKIP LOCKED
        LIMIT 1)
      RETURNING ${COLS}`);
    const rows = res.rows || res;
    return rows[0] ? rowToJob(rows[0]) : null;
  }

  async complete(id: number, result: Record<string, unknown>, providerRef?: string | null) {
    await db.execute(sql`
      UPDATE outbound_jobs SET status = 'SUCCEEDED',
        result = ${JSON.stringify(result)}::jsonb,
        provider_ref = COALESCE(${providerRef ?? null}, provider_ref),
        locked_at = NULL, locked_by = NULL,
        completed_at = now(), updated_at = now()
      WHERE id = ${id}`);
  }

  async fail(id: number, error: string, now: Date) {
    const cur: any = await db.execute(sql`
      SELECT attempts, max_attempts FROM outbound_jobs WHERE id = ${id}`);
    const row = (cur.rows || cur)[0];
    const attempts = Number(row?.attempts || 0);
    const maxAttempts = Number(row?.max_attempts || 3);
    const dead = attempts >= maxAttempts;
    const runAfter = new Date(now.getTime() + retryBackoffMs(attempts));
    const res: any = await db.execute(sql`
      UPDATE outbound_jobs SET
        status = ${dead ? 'DEAD_LETTER' : 'PENDING'},
        last_error = ${error}, locked_at = NULL, locked_by = NULL,
        run_after = ${dead ? now : runAfter},
        completed_at = ${dead ? now : null}, updated_at = ${now}
      WHERE id = ${id}
      RETURNING ${COLS}`);
    return rowToJob((res.rows || res)[0]);
  }

  async failTerminal(id: number, error: string, now: Date) {
    const res: any = await db.execute(sql`
      UPDATE outbound_jobs SET status = 'DEAD_LETTER', last_error = ${error},
        locked_at = NULL, locked_by = NULL, completed_at = ${now}, updated_at = ${now}
      WHERE id = ${id} RETURNING ${COLS}`);
    return rowToJob((res.rows || res)[0]);
  }

  async markUnknown(id: number, providerRef: string | null, error: string) {
    await db.execute(sql`
      UPDATE outbound_jobs SET status = 'UNKNOWN', provider_ref = ${providerRef},
        last_error = ${error}, locked_at = NULL, locked_by = NULL, updated_at = now()
      WHERE id = ${id}`);
  }

  async resolveUnknown(id: number, outcome: 'succeeded' | 'failed', now: Date) {
    const cur: any = await db.execute(sql`
      SELECT ${COLS} FROM outbound_jobs WHERE id = ${id}`);
    const job = rowToJob((cur.rows || cur)[0]);
    if (job.status !== 'UNKNOWN') return job;
    const next =
      outcome === 'succeeded'
        ? 'SUCCEEDED'
        : job.attempts >= job.maxAttempts
          ? 'DEAD_LETTER'
          : 'PENDING';
    const res: any = await db.execute(sql`
      UPDATE outbound_jobs SET status = ${next}, run_after = ${now},
        completed_at = ${next === 'PENDING' ? null : now}, updated_at = ${now}
      WHERE id = ${id} AND status = 'UNKNOWN'
      RETURNING ${COLS}`);
    const rows = res.rows || res;
    return rows[0] ? rowToJob(rows[0]) : job;
  }

  async setCampaignStatus(organizationId: number, campaignId: string, status: 'PAUSED' | 'PENDING' | 'CANCELLED') {
    const from = status === 'PAUSED' ? 'PENDING' : status === 'PENDING' ? 'PAUSED' : null;
    const res: any =
      status === 'CANCELLED'
        ? await db.execute(sql`
            UPDATE outbound_jobs SET status = 'CANCELLED', completed_at = now(), updated_at = now()
            WHERE organization_id = ${organizationId} AND campaign_id = ${campaignId}
              AND status IN ('PENDING', 'PAUSED') RETURNING id`)
        : await db.execute(sql`
            UPDATE outbound_jobs SET status = ${status}, updated_at = now()
            WHERE organization_id = ${organizationId} AND campaign_id = ${campaignId}
              AND status = ${from} RETURNING id`);
    return (res.rows || res).length;
  }

  async cancelJob(organizationId: number, id: number) {
    const res: any = await db.execute(sql`
      UPDATE outbound_jobs SET status = 'CANCELLED', completed_at = now(), updated_at = now()
      WHERE id = ${id} AND organization_id = ${organizationId}
        AND status IN ('PENDING', 'PAUSED') RETURNING id`);
    return (res.rows || res).length > 0;
  }

  async replayDeadLetter(organizationId: number, id: number, now: Date) {
    const res: any = await db.execute(sql`
      UPDATE outbound_jobs SET status = 'PENDING', attempts = 0,
        run_after = ${now}, completed_at = NULL, updated_at = ${now}
      WHERE id = ${id} AND organization_id = ${organizationId}
        AND status = 'DEAD_LETTER' RETURNING id`);
    return (res.rows || res).length > 0;
  }

  async getJob(organizationId: number, id: number) {
    const res: any = await db.execute(sql`
      SELECT ${COLS} FROM outbound_jobs
      WHERE id = ${id} AND organization_id = ${organizationId} LIMIT 1`);
    const rows = res.rows || res;
    return rows[0] ? rowToJob(rows[0]) : null;
  }

  async listJobs(organizationId: number, opts: { campaignId?: string; status?: JobStatus; limit?: number; offset?: number } = {}) {
    const limit = Math.min(opts.limit ?? 100, 500);
    const offset = opts.offset ?? 0;
    const res: any = await db.execute(sql`
      SELECT ${COLS}, count(*) OVER () AS total_count FROM outbound_jobs
      WHERE organization_id = ${organizationId}
        AND (${opts.campaignId ?? null}::text IS NULL OR campaign_id = ${opts.campaignId ?? null})
        AND (${opts.status ?? null}::text IS NULL OR status = ${opts.status ?? null})
      ORDER BY id DESC LIMIT ${limit} OFFSET ${offset}`);
    const rows = res.rows || res;
    return {
      jobs: rows.map(rowToJob),
      total: rows[0] ? Number(rows[0].total_count) : 0,
    };
  }

  async campaignProgress(organizationId: number, campaignId: string) {
    const res: any = await db.execute(sql`
      SELECT status, count(*)::int AS n FROM outbound_jobs
      WHERE organization_id = ${organizationId} AND campaign_id = ${campaignId}
      GROUP BY status`);
    const progress = emptyProgress();
    for (const row of res.rows || res) {
      if (row.status in progress) {
        (progress as any)[row.status] = Number(row.n);
        progress.total += Number(row.n);
      }
    }
    return progress;
  }
}

let memoryStore: InMemoryJobStore | null = null;

/** DB store when configured; in-memory mirror otherwise (tests/dev). */
export function getJobStore(): JobStore {
  if (isDbConfigured && db) return new PostgresJobStore();
  if (!memoryStore) memoryStore = new InMemoryJobStore();
  return memoryStore;
}

export function __resetInMemoryJobStoreForTest() {
  memoryStore = new InMemoryJobStore();
  return memoryStore;
}
