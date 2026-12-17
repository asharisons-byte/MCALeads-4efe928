import test from 'node:test';
import assert from 'node:assert';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../src/db/schema.js';
import { eq } from 'drizzle-orm';
import { smsExportHandler } from '../src/routes/smsExport.js';
import { Response } from 'express';

test('SMS Export & Cleanup Tests', async () => {
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.warn('[TEST SKIPPED LOUDLY] DATABASE_URL environment variable is not set. Skipping real Postgres tests for SMS export and cleanup.');
    assert.ok(true);
    return;
  }

  const pool = new Pool({ connectionString: databaseUrl });
  const db = drizzle(pool, { schema });

  try {
    const testOrgId = 9999;
    const otherOrgId = 8888;

    const leadRes = await db.insert(schema.leads).values({
      leadId: 'TEST-LEAD-001',
      businessName: 'Acme Corp, Inc.',
      contactName: 'John Doe',
      phone: '+15550199999',
      phoneE164: '+15550199999',
      organizationId: testOrgId,
      assignedUserId: 123,
      leadStatus: 'Contacted',
    }).returning();
    const leadDbId = leadRes[0].id;

    // 1. Outbound SENT message with comma, newline, non-ASCII, and formula injection starting with =HYPERLINK
    await db.insert(schema.smsMessages).values({
      leadId: leadDbId,
      phone: '+15550199999',
      message: '=HYPERLINK("http://evil.com","Click"); Hello, café! Line 2:\nWith comma, test.',
      direction: 'outbound',
      status: 'SENT',
      provider: 'Telnyx',
      externalMessageId: 'ext_msg_sent_001',
      createdAt: new Date('2026-12-17T12:00:00Z'),
    });

    // 2. Outbound FAILED attempt in sms_send_attempts
    await db.insert(schema.smsSendAttempts).values({
      idempotencyKey: 'idemp_fail_001',
      leadId: leadDbId,
      organizationId: testOrgId,
      phone: '+15550199999',
      status: 'FAILED',
      errorCode: '42200',
      errorMessage: 'Carrier unreachable',
      externalMessageId: 'ext_attempt_fail_001',
      createdAt: new Date('2026-12-17T12:05:00Z'),
    });

    // 3. Inbound message
    await db.insert(schema.smsMessages).values({
      leadId: leadDbId,
      phone: '+15550199999',
      message: 'STOP please',
      direction: 'inbound',
      status: 'RECEIVED',
      provider: 'Telnyx',
      externalMessageId: 'ext_msg_inbound_001',
      createdAt: new Date('2026-12-17T12:10:00Z'),
    });

    const mockRes = () => {
      let statusCode = 200;
      let headers: Record<string, string> = {};
      let bodyData: any = null;
      return {
        status(code: number) {
          statusCode = code;
          return this;
        },
        setHeader(name: string, value: string) {
          headers[name.toLowerCase()] = value;
          return this;
        },
        send(data: any) {
          bodyData = data;
          return this;
        },
        end() {
          return this;
        },
        getStatusCode: () => statusCode,
        getHeaders: () => headers,
        getBody: () => bodyData,
      };
    };

    // Test ALL export as CSV
    const reqAllCsv = {
      dbUser: { id: 123, role: 'SALES_MANAGER', organizationId: testOrgId },
      query: { filter: 'ALL', format: 'csv' },
    } as any;
    const resAllCsv = mockRes();
    await smsExportHandler(reqAllCsv, resAllCsv as unknown as Response);

    assert.strictEqual(resAllCsv.getStatusCode(), 200);
    const csvText = resAllCsv.getBody();
    assert.strictEqual(csvText.startsWith('\ufeff'), true);
    assert.strictEqual(csvText.includes('=HYPERLINK'), true);
    assert.strictEqual(csvText.includes('Line 2:\nWith comma'), true);

    // Test SENT export
    const reqSent = {
      dbUser: { id: 123, role: 'SALES_MANAGER', organizationId: testOrgId },
      query: { filter: 'SENT', format: 'csv' },
    } as any;
    const resSent = mockRes();
    await smsExportHandler(reqSent, resSent as unknown as Response);
    assert.strictEqual(resSent.getStatusCode(), 200);

    // Test RECEIVED export
    const reqRecv = {
      dbUser: { id: 123, role: 'SALES_MANAGER', organizationId: testOrgId },
      query: { filter: 'RECEIVED', format: 'xlsx' },
    } as any;
    const resRecv = mockRes();
    await smsExportHandler(reqRecv, resRecv as unknown as Response);
    assert.strictEqual(resRecv.getStatusCode(), 200);

    // Test cross-tenant isolation
    const reqOtherOrg = {
      dbUser: { id: 999, role: 'SALES_MANAGER', organizationId: otherOrgId },
      query: { filter: 'ALL', format: 'csv' },
    } as any;
    const resOtherOrg = mockRes();
    await smsExportHandler(reqOtherOrg, resOtherOrg as unknown as Response);
    assert.strictEqual(resOtherOrg.getStatusCode(), 200);
    const otherCsv = resOtherOrg.getBody();
    const lines = otherCsv.split('\r\n').filter(Boolean);
    assert.strictEqual(lines.length, 1);

    // Cleanup test data
    await db.delete(schema.smsMessages).where(eq(schema.smsMessages.leadId, leadDbId));
    await db.delete(schema.smsSendAttempts).where(eq(schema.smsSendAttempts.leadId, leadDbId));
    await db.delete(schema.leads).where(eq(schema.leads.id, leadDbId));
  } finally {
    await pool.end();
  }
});
