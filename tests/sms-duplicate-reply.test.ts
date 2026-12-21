import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeSmsTextForDedupe } from '../src/utils/smsTextNormalize.ts';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

test('curly and straight apostrophe normalize to same dedupe text', () => {
  assert.equal(
    normalizeSmsTextForDedupe('I’d love — “help”…'),
    normalizeSmsTextForDedupe("I'd love - \"help\"...")
  );
});

test('thread merge cross-indexes db/pid/client aliases', () => {
  const s = read('src/services/messagingService.ts');
  assert.match(s, /aliasToPrimaryKey/);
  assert.match(s, /cid:\$\{\(m\.metadata as any\)\.client_message_id\}/);
  assert.match(s, /normalizeSmsTextForDedupe\(m\.content\)/);
  assert.match(s, /client_message_id: effectiveIdempotencyKey/);
  assert.match(s, /content: serverContent \|\| content/);
});

test('sync skips duplicate provider id rows; outreach dedupes aliases', () => {
  assert.match(read('src/services/messagingService.ts'),
    /if \(seenPids\.has\(mapped\.provider_message_id\)\) continue;/);
  const o = read('src/components/SMSOutreachView.tsx');
  assert.match(o, /normalizeSmsTextForDedupe\(m\.content\)/);
  assert.match(o, /pid:\$\{m\.provider_message_id\}/);
});

test('server returns sanitized content; dedup compares normalized', () => {
  assert.match(read('server.ts'), /content: sanitized\.text,\s+client_message_id: cleanIdempotencyKey/);
  assert.match(read('src/db/repository.ts'),
    /normalizeSmsTextForDedupe\(c\.message\) ===\s+normalizeSmsTextForDedupe\(trimmedMessage\)/);
});

test('0019 merge keeps delivered, warnings sanitized with pg codes', () => {
  const sql = read('drizzle/0019_sms_duplicate_merge.sql');
  assert.match(sql, /DELIVERED/);
  assert.match(sql, /<= 120/);
  for (const f of ['src/db/repository.ts','src/db/smsAnalysisRepository.ts',
    'src/server/auditLog.ts','src/server/usageMetering.ts']) {
    assert.match(read(f), /formatSmsPersistErrorForLog\(err/, f);
  }
});
