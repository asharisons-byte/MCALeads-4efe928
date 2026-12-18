import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

test('Drizzle configuration, forward-only reconciliation migration, .env.example, and fallback URL hygiene', () => {
  // 1. drizzle.config.ts exists and points at src/db/schema.ts + ./drizzle
  const drizzleConfigPath = path.join(ROOT, 'drizzle.config.ts');
  assert.ok(fs.existsSync(drizzleConfigPath), 'drizzle.config.ts must exist');
  const drizzleConfig = fs.readFileSync(drizzleConfigPath, 'utf8');
  assert.match(drizzleConfig, /src\/db\/schema\.ts/);
  assert.match(drizzleConfig, /\.\/drizzle/);
  assert.match(drizzleConfig, /postgresql/);

  // 2. package.json includes db:generate and db:migrate scripts
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.scripts['db:generate'], 'db:generate script must exist');
  assert.ok(pkg.scripts['db:migrate'], 'db:migrate script must exist');

  // 3. drizzle/meta/_journal.json has sequential indexes ending at 0004_reconcile_schema_and_indexes
  const journalPath = path.join(ROOT, 'drizzle', 'meta', '_journal.json');
  const journal = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
  assert.ok(Array.isArray(journal.entries) && journal.entries.length >= 5);
  assert.equal(journal.entries[4].idx, 4);
  assert.equal(journal.entries[4].tag, '0004_reconcile_schema_and_indexes');

  // 4. Migration 0004 is idempotent (IF NOT EXISTS) and enforces unique sms_messages_external_msg_id_uniq
  const mig0004Path = path.join(ROOT, 'drizzle', '0004_reconcile_schema_and_indexes.sql');
  assert.ok(fs.existsSync(mig0004Path), '0004_reconcile_schema_and_indexes.sql must exist');
  const mig0004 = fs.readFileSync(mig0004Path, 'utf8');
  assert.match(mig0004, /CREATE UNIQUE INDEX IF NOT EXISTS "sms_messages_external_msg_id_uniq"/);
  assert.match(mig0004, /WHERE "external_message_id" IS NOT NULL/);
  assert.match(mig0004, /CREATE TABLE IF NOT EXISTS "sms_read_states"/);
  assert.match(mig0004, /CREATE TABLE IF NOT EXISTS "sms_conversation_analyses"/);
  assert.match(mig0004, /CREATE TABLE IF NOT EXISTS "lead_dedup_backups"/);
  assert.match(mig0004, /CREATE TABLE IF NOT EXISTS "lead_dedup_dismissals"/);
  assert.equal(/\bDROP TABLE\b/i.test(mig0004), false, 'Reconciliation migration must never drop tables');

  // 5. .env.example documents required production & client env keys and excludes SIP passwords
  const envExample = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
  for (const key of [
    'FIREBASE_PROJECT_ID',
    'VITE_FIREBASE_API_KEY',
    'VITE_FIREBASE_PROJECT_ID',
    'TELNYX_PUBLIC_KEY',
    'TELNYX_WEBHOOK_PUBLIC_KEY',
    'TELNYX_VOICE_API_APPLICATION_ID',
    'VITE_AI_BACKEND_URL',
    'AI_BACKEND_URL',
    'WEBAPP_SECRET',
    'CRON_SECRET',
  ]) {
    assert.ok(envExample.includes(`${key}=`), `.env.example must document ${key}`);
  }
  assert.equal(envExample.includes('SIP_PASSWORD'), false);
  assert.equal(envExample.includes('localhost:8000'), false);

  // 6. Client fallback URL check: zero hardcoded localhost:8000 in src/
  const checkFiles = [
    'src/services/leadService.ts',
    'src/services/bulkAICallService.ts',
    'src/components/SophiaAICallModal.tsx',
  ];
  for (const relPath of checkFiles) {
    const content = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    assert.equal(
      content.includes('localhost:8000'),
      false,
      `${relPath} must not contain localhost:8000 fallback`
    );
  }

  // 7. Migrations 0006-0008 registered sequentially; manual cleanup NOT registered
  assert.equal(journal.entries[6].idx, 6);
  assert.equal(journal.entries[6].tag, '0006_outbound_sms_idempotency_and_opt_outs');
  assert.equal(journal.entries[7].idx, 7);
  assert.equal(journal.entries[7].tag, '0007_organization_id_completion');
  assert.equal(journal.entries[8].idx, 8);
  assert.equal(journal.entries[8].tag, '0008_rls_tenant_isolation');
  assert.equal(
    journal.entries.some((e: any) => String(e.tag || '').includes('cleanup')),
    false,
    'Manual cleanup script must NOT be registered in drizzle/meta/_journal.json'
  );
  const mig0007 = fs.readFileSync(
    path.join(ROOT, 'drizzle/0007_organization_id_completion.sql'),
    'utf8'
  );
  assert.match(mig0007, /ALTER TABLE "sms_messages" ADD COLUMN IF NOT EXISTS "organization_id"/);
  assert.match(mig0007, /ALTER TABLE "calls" ALTER COLUMN "organization_id" SET NOT NULL/);
  assert.equal(/\bDROP TABLE\b/i.test(mig0007), false);
  const mig0008 = fs.readFileSync(
    path.join(ROOT, 'drizzle/0008_rls_tenant_isolation.sql'),
    'utf8'
  );
  assert.match(mig0008, /ALTER TABLE "leads" FORCE ROW LEVEL SECURITY/);
  assert.match(mig0008, /app\.current_organization_id/);
  assert.equal((mig0008.match(/CREATE POLICY "tenant_isolation"/g) || []).length, 58);
  const mig0006 = fs.readFileSync(
    path.join(ROOT, 'drizzle/0006_outbound_sms_idempotency_and_opt_outs.sql'),
    'utf8'
  );
  assert.match(mig0006, /CREATE TABLE IF NOT EXISTS "sms_opt_outs"/);
  assert.match(mig0006, /"sms_send_attempts_idempotency_key_uniq"/);
  assert.match(mig0006, /UPDATE "sms_messages"\s+SET "status" = UPPER\("status"\)/);

  const manual0007 = fs.readFileSync(
    path.join(ROOT, 'drizzle/manual/0007_cleanup_local_failed_rows.sql'),
    'utf8'
  );
  assert.match(manual0007, /sms_messages_bak_20261216/);
  assert.match(manual0007, /BEGIN;/);
  assert.match(manual0007, /COMMIT;/);
  assert.equal(/needs_reanalysis\s*=\s*true/i.test(manual0007), false);
});
