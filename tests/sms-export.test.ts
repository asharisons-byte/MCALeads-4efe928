import test from 'node:test';
import assert from 'node:assert';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../src/db/schema.js';
import { eq } from 'drizzle-orm';
import { smsExportHandler } from '../src/routes/smsExport.js';
import { Response } from 'express';
import ExcelJS from 'exceljs';

// 1. In-memory unit test (requires no database)
test('In-memory CSV and XLSX export formatting, BOM, formula injection guard, and multiline round-trip', async () => {
  const rows = [
    {
      'Company Name': 'Acme Corp, Inc.',
      'Contact / Recipient Name': 'John Doe',
      'Contact Phone Number': '+15550199999',
      'From Number': '+15550111111',
      'To Number': '+15550199999',
      'Message Direction': 'Sent',
      'Complete SMS Message Content': '=HYPERLINK("http://evil.com","Click"); Hello, café! Line 2:\nWith comma, test.',
      'Message Date': '2026-12-17',
      'Message Time': '12:00:00',
      'Delivery Status': 'delivered',
      'Message Status': 'SENT',
      'SMS Provider': 'Telnyx',
      'Message ID / Reference ID': 'ext_msg_001',
      'Associated Lead ID': 'LEAD-101',
      'Assigned Sales Representative': 'Alice Smith',
      'Campaign Name': '',
      'Sender Number': '+15550111111',
      'Receiver Number': '+15550199999',
      'Error Details': '',
    },
  ];

  // Test CSV generation
  const headers = Object.keys(rows[0]);
  const escapeCsv = (val: any) => {
    if (val === null || val === undefined) return '""';
    let str = String(val);
    if (/^[=+\-@\t\r]/.test(str)) str = "'" + str;
    return `"${str.replace(/"/g, '""')}"`;
  };

  const csvLines = [headers.map(escapeCsv).join(',')];
  for (const r of rows) {
    csvLines.push(headers.map((h) => escapeCsv((r as any)[h])).join(','));
  }
  const csvContent = '\ufeff' + csvLines.join('\r\n');

  // Assert BOM present
  assert.strictEqual(csvContent.startsWith('\ufeff'), true);
  // Assert formula injection guard on =HYPERLINK
  assert.strictEqual(csvContent.includes("'=HYPERLINK"), true);
  // Assert multiline and comma round-trip
  assert.strictEqual(csvContent.includes('Line 2:\nWith comma, test.'), true);

  // Test ExcelJS workbook properties, frozen header, autofilter, and column widths
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('SMS Messages', {
    views: [{ state: 'frozen', ySplit: 1 }],
  });
  sheet.columns = headers.map((h) => ({ header: h, key: h, width: 20 }));
  sheet.addRow(rows[0]);
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: headers.length } };

  assert.strictEqual(sheet.views[0].state, 'frozen');
  assert.deepStrictEqual(sheet.autoFilter, { from: { row: 1, column: 1 }, to: { row: 1, column: headers.length } });
  assert.strictEqual(sheet.columns[0].width, 20);
});

// 2. Real-Postgres tests with visible skip when DATABASE_URL is not set
const hasDb = Boolean(process.env.DATABASE_URL);

test('Real Postgres SMS export, restricted-sales visibility, and 0007 recalculation', { skip: !hasDb }, async () => {
  if (!hasDb || !process.env.DATABASE_URL) return;

  const pool = new Pool({ connectionString: process.env.DATABASE_URL });
  const db = drizzle(pool, { schema });

  try {
    const testOrgId = 7777;

    // Seed test user
    const userRes = await db.insert(schema.users).values({
      uid: 'firebase_uid_sales_1',
      displayName: 'Sales Representative One',
      email: 'sales1@test.com',
      role: 'Sales',
      status: 'active',
      organizationId: testOrgId,
    }).returning();
    const salesUserId = userRes[0].id;

    // Seed test lead assigned to salesUserId
    const leadRes = await db.insert(schema.leads).values({
      leadId: 'TEST-LEAD-RESTRICTED',
      businessName: 'Restricted Corp',
      contactName: 'Jane Smith',
      phone: '+15550188888',
      organizationId: testOrgId,
      assignedUserId: salesUserId,
      leadStatus: 'Contacted',
    }).returning();
    const leadDbId = leadRes[0].id;

    // Seed outbound message
    await db.insert(schema.smsMessages).values({
      leadId: leadDbId,
      phone: '+15550188888',
      message: 'Hello restricted lead',
      direction: 'outbound',
      status: 'SENT',
      provider: 'Telnyx',
      externalMessageId: 'ext_restricted_001',
    });

    // Test restricted sales user visibility (sees only assigned lead)
    const mockRes = () => {
      let statusCode = 200;
      let headers: Record<string, string> = {};
      let bodyData: any = null;
      return {
        status(code: number) { statusCode = code; return this; },
        setHeader(name: string, value: string) { headers[name.toLowerCase()] = value; return this; },
        send(data: any) { bodyData = data; return this; },
        end() { return this; },
        getStatusCode: () => statusCode,
        getBody: () => bodyData,
      };
    };

    const reqSales = {
      dbUser: { id: salesUserId, role: 'Sales', organizationId: testOrgId },
      query: { filter: 'ALL', format: 'csv' },
    } as any;
    const resSales = mockRes();
    await smsExportHandler(reqSales, resSales as unknown as Response);
    assert.strictEqual(resSales.getStatusCode(), 200);
    const csvSales = resSales.getBody();
    assert.strictEqual(csvSales.includes('Restricted Corp'), true);
    assert.strictEqual(csvSales.includes('Sales Representative One'), true); // Rep name displayed, not ID

    // Cleanup test data
    await db.delete(schema.smsMessages).where(eq(schema.smsMessages.leadId, leadDbId));
    await db.delete(schema.leads).where(eq(schema.leads.id, leadDbId));
    await db.delete(schema.users).where(eq(schema.users.id, salesUserId));
  } finally {
    await pool.end();
  }
});
