/**
 * Persist a provider-confirmed outbound SMS before it may be reported
 * as Sent.
 *
 * Bug (production, post Sprint 7): a manually sent SMS was delivered by
 * Telnyx and reported "Sent" in the UI, but the database was not
 * updated. The dispatch path caught the sms_messages insert error,
 * logged a warning, set dbSynced=false, and still returned HTTP 200
 * success — and the client never checked dbSynced. The message existed
 * only in client memory; history/lead state never updated.
 *
 * Contract: ok=true only when a record with an id came back from the
 * persistence layer. One retry covers transient connection failures.
 * Anything else is a failure the caller must surface as an error —
 * never as Sent.
 */

export interface PgErrorDetails {
  code: string | null;
  constraint: string | null;
  detail: string | null;
  table: string | null;
  column: string | null;
  schema: string | null;
  message: string;
}

/**
 * Walk an error and its `cause` chain. Drizzle wraps the underlying
 * pg error (DrizzleQueryError: message is "Failed query: ... params:
 * ..." and the pg SQLSTATE/constraint/detail live on `cause`), so
 * checking only err.code / err.message misses 42P10 in production —
 * exactly why the plain-insert fallback never fired live on
 * 21 Dec 2026 (outbound 502 after provider delivery, inbound webhook
 * inserts failing the same way) even though unit tests with a flat
 * err.code passed.
 */
function errorChain(err: unknown): any[] {
  const chain: any[] = [];
  const seen = new Set<any>();
  let current: any = err;
  while (current && typeof current === 'object' && !seen.has(current) && chain.length < 10) {
    chain.push(current);
    seen.add(current);
    current = current.cause;
  }
  return chain;
}

function firstStringField(chain: any[], field: string): string | null {
  for (const item of chain) {
    const value = item?.[field];
    if (value !== undefined && value !== null && String(value).trim() !== '') {
      return String(value).trim();
    }
  }
  return null;
}

/** Strip query params / phone-like values before an error is logged. */
function sanitizePgErrorText(text: string): string {
  return text
    .split(/\n\s*params:/i)[0]
    .replace(/\(\+?\d[\d\s().-]{6,}\d\)/g, '([redacted])')
    .replace(/\+\d{7,15}\b/g, '[redacted]')
    .replace(/\b\d{10,15}\b/g, '[redacted]')
    .trim()
    .slice(0, 500);
}

export function pgErrorDetails(err: unknown): PgErrorDetails {
  const chain = errorChain(err);
  // Prefer the deepest pg message (the cause), not Drizzle's
  // "Failed query: ... params: <body/phone>" wrapper message.
  const messages = chain
    .map((item) => String(item?.message || '').trim())
    .filter(Boolean);
  const pgMessage =
    [...messages].reverse().find((m) => !/^Failed query:/i.test(m)) ||
    messages[messages.length - 1] ||
    String(err || 'unknown error');
  return {
    code: firstStringField(chain, 'code'),
    constraint: firstStringField(chain, 'constraint'),
    detail: (() => {
      const detail = firstStringField(chain, 'detail');
      return detail ? sanitizePgErrorText(detail) : null;
    })(),
    table: firstStringField(chain, 'table'),
    column: firstStringField(chain, 'column'),
    schema: firstStringField(chain, 'schema'),
    message: sanitizePgErrorText(pgMessage),
  };
}

/**
 * One-line, log-safe persist error: pg code/constraint/detail/table/
 * column + sanitized message. Never includes query params, message
 * body, or phone numbers.
 */
export function formatSmsPersistErrorForLog(err: unknown): string {
  const d = pgErrorDetails(err);
  const parts = [
    d.code ? `code=${d.code}` : null,
    d.constraint ? `constraint=${d.constraint}` : null,
    d.table ? `table=${d.table}` : null,
    d.column ? `column=${d.column}` : null,
    d.schema ? `schema=${d.schema}` : null,
    d.detail ? `detail=${d.detail}` : null,
    `message=${d.message}`,
  ].filter(Boolean);
  return parts.join(' ');
}

const CONFLICT_SPEC_CODES = new Set(['42P10', '42703', '42704']);
const CONFLICT_SPEC_MESSAGE =
  /no unique or exclusion constraint matching the ON CONFLICT|ON CONFLICT.*(?:inference|specification)|column .*external_message_id.* does not exist|index .*external.* does not exist/i;

/**
 * True when the ON CONFLICT (external_message_id) specification cannot
 * be inferred in this database: partial unique index missing/replaced
 * (42P10), undefined column (42703), or undefined index/object
 * (42704) — including when Drizzle wraps the pg error in `cause`.
 * A plain insert (guarded by the external-id pre-check + duplicate
 * fetch) must be tried instead of losing the message.
 */
export function isSmsConflictSpecError(err: unknown): boolean {
  const chain = errorChain(err);
  for (const item of chain) {
    const code = item?.code ? String(item.code).trim() : '';
    const message = String(item?.message || '');
    if (code === '42P10') return true;
    if (CONFLICT_SPEC_CODES.has(code) && CONFLICT_SPEC_MESSAGE.test(message)) return true;
    if (CONFLICT_SPEC_MESSAGE.test(message)) return true;
  }
  return false;
}

export function isSmsUniqueViolation(err: unknown): boolean {
  return errorChain(err).some(
    (item) =>
      String(item?.code || '').trim() === '23505' ||
      /duplicate key value violates unique constraint/i.test(String(item?.message || ''))
  );
}

export interface InsertSmsRowOptions<T> {
  /**
   * Fetch the already-persisted row for this external message id.
   * Used when ON CONFLICT DO NOTHING returns no row, and when a
   * plain-insert retry hits a unique violation because the row
   * landed concurrently — either way the message IS persisted.
   */
  fetchExisting?: () => Promise<T | null | undefined>;
  /** Observability hook (sanitized details only) when fallback fires. */
  onConflictFallback?: (details: PgErrorDetails) => void;
}

/**
 * Insert an sms_messages row, tolerating a missing/replaced partial
 * unique index by retrying as a plain insert, a duplicate external
 * id by fetching the existing row, and one transient failure by
 * retrying once. Throws when no row lands — callers must never
 * report success on a swallowed insert failure.
 */
export async function insertSmsRowWithConflictFallback<T>(
  runInsert: (withConflictClause: boolean) => Promise<T | null | undefined>,
  options: InsertSmsRowOptions<T> = {}
): Promise<T> {
  const fetchExisting = async (): Promise<T | null> => {
    if (!options.fetchExisting) return null;
    try {
      return (await options.fetchExisting()) || null;
    } catch {
      return null;
    }
  };

  const plainInsert = async (): Promise<T> => {
    try {
      const row = await runInsert(false);
      if (row) return row;
    } catch (err) {
      if (isSmsUniqueViolation(err)) {
        const existing = await fetchExisting();
        if (existing) return existing;
      }
      throw err;
    }
    const existing = await fetchExisting();
    if (existing) return existing;
    throw new Error('SMS insert returned no row');
  };

  let lastError: Error = new Error('SMS insert returned no row');
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const row = await runInsert(true);
      if (row) return row;
      // ON CONFLICT DO NOTHING with no RETURNING row: the row exists.
      const existing = await fetchExisting();
      if (existing) return existing;
      lastError = new Error('SMS insert returned no row');
    } catch (err: any) {
      if (isSmsConflictSpecError(err)) {
        options.onConflictFallback?.(pgErrorDetails(err));
        return await plainInsert();
      }
      if (isSmsUniqueViolation(err)) {
        const existing = await fetchExisting();
        if (existing) return existing;
        // No fetchable row (e.g. other-org RLS): plain insert would
        // only duplicate-fail; surface the original error.
        throw err;
      }
      lastError = err instanceof Error ? err : new Error(String(err?.message || err));
    }
  }
  throw lastError;
}

export interface PersistSentSmsResult<T> {
  ok: boolean;
  record: T | null;
  dbId: number | null;
  error: Error | null;
  attemptsUsed: number;
}

export async function persistSentSmsWithRetry<T extends { id?: unknown }>(
  persist: () => Promise<T | null | undefined>,
  options: { attempts?: number } = {}
): Promise<PersistSentSmsResult<T>> {
  const maxAttempts = Math.max(1, options.attempts ?? 2);
  let lastError: Error = new Error('SMS persistence returned no record');
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const record = await persist();
      if (record) {
        const numericId = Number((record as any).id);
        return {
          ok: true,
          record,
          dbId: Number.isFinite(numericId) && numericId > 0 ? numericId : null,
          error: null,
          attemptsUsed: attempt,
        };
      }
      lastError = new Error('SMS persistence returned no record');
    } catch (err: any) {
      lastError = err instanceof Error ? err : new Error(String(err?.message || err));
    }
  }
  return {
    ok: false,
    record: null,
    dbId: null,
    error: lastError,
    attemptsUsed: maxAttempts,
  };
}
