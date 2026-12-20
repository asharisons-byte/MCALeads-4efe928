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
/**
 * Insert an sms_messages row, tolerating a missing/replaced partial
 * unique index (42P10) by retrying as a plain insert, and one
 * transient failure by retrying once. Throws when no row lands —
 * callers must never report success on a swallowed insert failure
 * (inbound webhook returned 200 with an in-memory id, Telnyx never
 * retried, and the message was invisible in the inbox).
 */
export async function insertSmsRowWithConflictFallback<T>(
  runInsert: (withConflictClause: boolean) => Promise<T | null | undefined>
): Promise<T> {
  let lastError: Error = new Error('SMS insert returned no row');
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const row = await runInsert(true);
      if (row) return row;
      lastError = new Error('SMS insert returned no row');
    } catch (err: any) {
      const isConflictSpecError =
        err?.code === '42P10' ||
        /no unique or exclusion constraint matching the ON CONFLICT/i.test(
          String(err?.message || '')
        );
      if (isConflictSpecError) {
        const row = await runInsert(false);
        if (row) return row;
        throw new Error('SMS insert returned no row');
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
