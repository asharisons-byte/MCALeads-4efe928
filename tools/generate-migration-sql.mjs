#!/usr/bin/env node
/**
 * Bundle a drizzle migration SQL file into a generated TypeScript
 * module so the server-side migration runner
 * (src/server/migrationRunner.ts) carries the exact SQL inside the
 * esbuild server bundle — no runtime file read, so Vercel function
 * file-tracing can never drop it.
 *
 * Usage: node tools/generate-migration-sql.mjs 0013
 * Reads drizzle/<id>_*.sql, writes
 * src/server/migrations/sql<id>.generated.ts
 * Re-run after editing the drizzle file; tests assert the generated
 * SQL is byte-identical to the drizzle file.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const id = process.argv[2];
if (!id || !/^\d{4}$/.test(id)) {
  console.error('Usage: node tools/generate-migration-sql.mjs <4-digit migration id>');
  process.exit(1);
}

const drizzleDir = path.join(root, 'drizzle');
const file = fs
  .readdirSync(drizzleDir)
  .filter((name) => name.startsWith(`${id}_`) && name.endsWith('.sql'))
  .sort()[0];
if (!file) {
  console.error(`No drizzle/${id}_*.sql file found`);
  process.exit(1);
}

const sql = fs.readFileSync(path.join(drizzleDir, file), 'utf8');
const sha256 = crypto.createHash('sha256').update(sql, 'utf8').digest('hex');
const tables = [
  ...sql.matchAll(/CREATE TABLE IF NOT EXISTS\s+"?([A-Za-z_][A-Za-z0-9_]*)"?/gi),
].map((m) => m[1]);

const outDir = path.join(root, 'src', 'server', 'migrations');
fs.mkdirSync(outDir, { recursive: true });
const outFile = path.join(outDir, `sql${id}.generated.ts`);
const body = `/**
 * GENERATED FILE — DO NOT EDIT.
 * Source: drizzle/${file}
 * Regenerate: node tools/generate-migration-sql.mjs ${id}
 *
 * The exact migration SQL is inlined so it is part of the esbuild
 * server bundle (dist-server/server.mjs) on Vercel; the migration
 * runner never reads SQL from disk at runtime and never returns it
 * in an API response.
 */
export const MIGRATION_${id}_SOURCE_FILE = ${JSON.stringify(file)};
export const MIGRATION_${id}_SHA256 = ${JSON.stringify(sha256)};
export const MIGRATION_${id}_TABLES: readonly string[] = ${JSON.stringify(tables, null, 2)};
export const MIGRATION_${id}_SQL = ${JSON.stringify(sql)};
`;
fs.writeFileSync(outFile, body);
console.log(`Wrote ${path.relative(root, outFile)} from drizzle/${file}`);
console.log(`  tables: ${tables.length}, sql bytes: ${Buffer.byteLength(sql, 'utf8')}, sha256: ${sha256}`);
