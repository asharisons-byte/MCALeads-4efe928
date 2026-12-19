import { Response } from 'express';
import { AuthRequest } from '../middleware/auth.js';
import { db, isDbConfigured } from '../db/index.js';
import * as schema from '../db/schema.js';
import { eq, and, sql, desc } from 'drizzle-orm';
import { isRestrictedSalesRole } from '../db/repositoryShared.js';
import ExcelJS from 'exceljs';
import { effectivePiiPolicy, redactRecord } from '../server/piiRedaction.js';
import { getAuditStore } from '../db/sprint2Repository.js';
import { auditActorFromRequest, recordAudit } from '../server/auditLog.js';

function escapeCsvCell(val: any): string {
  if (val === null || val === undefined) return '""';
  let str = String(val);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = "'" + str;
  }
  str = str.replace(/"/g, '""');
  return `"${str}"`;
}

function guardFormulaInjection(val: any): any {
  if (val === null || val === undefined) return '';
  const str = String(val);
  if (/^[=+\-@\t\r]/.test(str)) {
    return "'" + str;
  }
  return str;
}

export async function smsExportHandler(req: AuthRequest, res: Response) {
  try {
    const dbUser = req.dbUser;
    if (!dbUser) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const filter = String(req.query.filter || 'ALL').toUpperCase();
    const format = String(req.query.format || 'xlsx').toLowerCase() === 'csv' ? 'csv' : 'xlsx';

    const restricted = isRestrictedSalesRole(dbUser.role);
    const userOrgId = dbUser.organizationId != null ? Number(dbUser.organizationId) : undefined;
    if (userOrgId === undefined || !Number.isInteger(userOrgId) || userOrgId <= 0) {
      return res.status(403).json({ error: 'Forbidden: account is not assigned to an organisation' });
    }

    const BATCH_SIZE = 1000;
    const MAX_EXPORT_LIMIT = 50000;
    const allRecords: any[] = [];

    if (!isDbConfigured || !db) {
      return res.status(503).json({ error: 'Database not configured for data export' });
    }

    // 1. Fetch sms_messages with keyset pagination
    let lastSmsId: number | null = null;
    let fetchingSms = true;

    while (fetchingSms) {
      const smsConditions: any[] = [];

      if (filter === 'SENT') {
        smsConditions.push(sql`LOWER(COALESCE(${schema.smsMessages.direction}, 'outbound')) <> 'inbound'`);
      } else if (filter === 'RECEIVED') {
        smsConditions.push(sql`LOWER(COALESCE(${schema.smsMessages.direction}, 'outbound')) = 'inbound'`);
      }

      // (a) Restricted sales filter & (b) Org filter for messages
      if (restricted) {
        smsConditions.push(sql`${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL`);
        if (userOrgId !== undefined) {
          smsConditions.push(sql`COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}`);
        }
        smsConditions.push(eq(schema.leads.assignedUserId, dbUser.id));
      } else if (userOrgId !== undefined) {
        smsConditions.push(
          sql`((${userOrgId} = 1 AND ${schema.smsMessages.leadId} IS NULL) OR (${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL AND COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}))`
        );
      } else {
        smsConditions.push(
          sql`(${schema.smsMessages.leadId} IS NULL OR (${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL))`
        );
      }

      if (lastSmsId !== null) {
        smsConditions.push(sql`${schema.smsMessages.id} < ${lastSmsId}`);
      }

      const smsRows = await db
        .select({
          id: schema.smsMessages.id,
          leadId: schema.smsMessages.leadId,
          phone: schema.smsMessages.phone,
          message: schema.smsMessages.message,
          direction: schema.smsMessages.direction,
          status: schema.smsMessages.status,
          errorCode: schema.smsMessages.errorCode,
          provider: schema.smsMessages.provider,
          externalMessageId: schema.smsMessages.externalMessageId,
          sentAt: schema.smsMessages.sentAt,
          deliveredAt: schema.smsMessages.deliveredAt,
          createdAt: schema.smsMessages.createdAt,
          leadDbId: schema.leads.id,
          leadPublicId: schema.leads.leadId,
          businessName: schema.leads.businessName,
          contactName: schema.leads.contactName,
          assignedUserId: schema.leads.assignedUserId,
          userDisplayName: schema.users.displayName,
        })
        .from(schema.smsMessages)
        .leftJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
        .leftJoin(schema.users, eq(schema.leads.assignedUserId, schema.users.id))
        .where(and(...smsConditions))
        .orderBy(desc(schema.smsMessages.id))
        .limit(BATCH_SIZE);

      if (smsRows.length === 0) {
        fetchingSms = false;
        break;
      }

      for (const row of smsRows) {
        allRecords.push({ ...row, _sourceType: 'sms' });
        if (allRecords.length > MAX_EXPORT_LIMIT) {
          return res.status(413).json({
            error: `Export dataset exceeds maximum limit of ${MAX_EXPORT_LIMIT} rows. Please narrow your date range or filter criteria.`,
          });
        }
      }

      lastSmsId = smsRows[smsRows.length - 1].id;
      if (smsRows.length < BATCH_SIZE) {
        fetchingSms = false;
      }
    }

    // 2. Fetch sms_send_attempts (FAILED / UNKNOWN) for SENT and ALL with (c) Org filter for attempts
    if (filter === 'ALL' || filter === 'SENT') {
      let lastAttemptId: number | null = null;
      let fetchingAttempts = true;

      while (fetchingAttempts) {
        const attemptConditions: any[] = [
          sql`UPPER(COALESCE(${schema.smsSendAttempts.status}, 'FAILED')) IN ('FAILED', 'UNKNOWN')`,
        ];

        if (restricted) {
          attemptConditions.push(sql`${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL`);
          if (userOrgId !== undefined) {
            attemptConditions.push(sql`COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}`);
          }
          attemptConditions.push(eq(schema.leads.assignedUserId, dbUser.id));
        } else if (userOrgId !== undefined) {
          attemptConditions.push(
            sql`((${userOrgId} = 1 AND ${schema.smsSendAttempts.leadId} IS NULL) OR (${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL AND COALESCE(${schema.leads.organizationId}, 1) = ${userOrgId}))`
          );
        } else {
          attemptConditions.push(
            sql`(${schema.smsSendAttempts.leadId} IS NULL OR (${schema.leads.id} IS NOT NULL AND ${schema.leads.deletedAt} IS NULL))`
          );
        }

        if (lastAttemptId !== null) {
          attemptConditions.push(sql`${schema.smsSendAttempts.id} < ${lastAttemptId}`);
        }

        const attemptRows = await db
          .select({
            id: schema.smsSendAttempts.id,
            idempotencyKey: schema.smsSendAttempts.idempotencyKey,
            leadId: schema.smsSendAttempts.leadId,
            phone: schema.smsSendAttempts.phone,
            fromNumber: schema.smsSendAttempts.fromNumber,
            status: schema.smsSendAttempts.status,
            httpStatus: schema.smsSendAttempts.httpStatus,
            errorCode: schema.smsSendAttempts.errorCode,
            errorMessage: schema.smsSendAttempts.errorMessage,
            externalMessageId: schema.smsSendAttempts.externalMessageId,
            createdAt: schema.smsSendAttempts.createdAt,
            leadDbId: schema.leads.id,
            leadPublicId: schema.leads.leadId,
            businessName: schema.leads.businessName,
            contactName: schema.leads.contactName,
            assignedUserId: schema.leads.assignedUserId,
            userDisplayName: schema.users.displayName,
          })
          .from(schema.smsSendAttempts)
          .leftJoin(schema.leads, eq(schema.smsSendAttempts.leadId, schema.leads.id))
          .leftJoin(schema.users, eq(schema.leads.assignedUserId, schema.users.id))
          .where(and(...attemptConditions))
          .orderBy(desc(schema.smsSendAttempts.id))
          .limit(BATCH_SIZE);

        if (attemptRows.length === 0) {
          fetchingAttempts = false;
          break;
        }

        for (const row of attemptRows) {
          allRecords.push({
            ...row,
            message: '', // Message content is blank for failed attempts
            direction: 'outbound',
            provider: null,
            _sourceType: 'attempt',
          });
          if (allRecords.length > MAX_EXPORT_LIMIT) {
            return res.status(413).json({
              error: `Export dataset exceeds maximum limit of ${MAX_EXPORT_LIMIT} rows. Please narrow your date range or filter criteria.`,
            });
          }
        }

        lastAttemptId = attemptRows[attemptRows.length - 1].id;
        if (attemptRows.length < BATCH_SIZE) {
          fetchingAttempts = false;
        }
      }
    }

    allRecords.sort((a, b) => {
      const tA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
      const tB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      if (tA !== tB) return tB - tA;
      return Number(b.id || 0) - Number(a.id || 0);
    });

    // Deduplication: Exclude attempt rows whose externalMessageId matches an sms_messages row or legacy_cleanup key
    const seenExternalIds = new Set<string>();
    const seenMigratedKeys = new Set<string>();
    const uniqueRecords: any[] = [];

    // First pass: register all successful/inbound sms_messages externalMessageIds
    for (const rec of allRecords) {
      if (rec._sourceType === 'sms' && rec.externalMessageId) {
        seenExternalIds.add(String(rec.externalMessageId).trim());
      }
    }

    for (const rec of allRecords) {
      if (rec.externalMessageId) {
        const extId = String(rec.externalMessageId).trim();
        if (rec._sourceType === 'attempt' && seenExternalIds.has(extId)) {
          continue; // Skip attempt if exact message already exported from sms_messages
        }
        if (extId && seenExternalIds.has(extId) && rec._sourceType === 'sms') {
          // keep first sms
        }
        if (extId) seenExternalIds.add(extId);
      }
      if (rec.idempotencyKey && String(rec.idempotencyKey).startsWith('legacy_cleanup:')) {
        if (seenMigratedKeys.has(rec.idempotencyKey)) continue;
        seenMigratedKeys.add(rec.idempotencyKey);
      }
      uniqueRecords.push(rec);
    }

    const mappedRows = uniqueRecords.map((rec) => {
      const isIncoming = (rec.direction || '').toLowerCase() === 'inbound';
      const created = rec.createdAt ? new Date(rec.createdAt) : new Date();
      const utcDateStr = !isNaN(created.getTime()) ? created.toISOString().slice(0, 10) : '';
      const utcTimeStr = !isNaN(created.getTime()) ? created.toISOString().slice(11, 19) : '';

      const companyName = rec.businessName || ''; // Blank when unlinked
      const contactName = rec.contactName || '';
      const contactPhone = rec.phone || '';
      const fromNum = rec.fromNumber || ''; // From Number comes ONLY from sms_send_attempts.from_number, otherwise blank
      const toNum = isIncoming ? '' : contactPhone;
      const directionLabel = isIncoming ? 'Received' : 'Sent';
      const content = rec._sourceType === 'attempt' ? '' : (rec.message || ''); // Message content sms_messages only, blank for failed attempts
      
      // Delivery Status derived from deliveredAt / status
      let deliveryStatus = 'pending';
      const stUpper = String(rec.status || '').toUpperCase();
      if (rec.deliveredAt || stUpper === 'DELIVERED') {
        deliveryStatus = 'delivered';
      } else if (stUpper === 'FAILED' || stUpper === 'SENDING_FAILED' || rec._sourceType === 'attempt') {
        deliveryStatus = 'failed';
      } else if (stUpper === 'SENT' || stUpper === 'RECEIVED') {
        deliveryStatus = 'delivered';
      }

      const messageStatus = stUpper || 'SENT';
      const provider = rec.provider || '';
      const messageId = rec.externalMessageId || ''; // externalMessageId only, no internal-id fallback
      const leadIdText = rec.leadPublicId !== undefined && rec.leadPublicId !== null ? String(rec.leadPublicId) : '';
      const rep = rec.userDisplayName || ''; // users.displayName only, blank if null (no numeric ID)
      const campaignName = '';
      const senderNum = fromNum;
      const receiverNum = toNum;
      const errorDetails = [rec.errorCode, rec.errorMessage].filter(Boolean).join(': ');

      return {
        'Company Name': guardFormulaInjection(companyName),
        'Contact / Recipient Name': guardFormulaInjection(contactName),
        'Contact Phone Number': guardFormulaInjection(contactPhone),
        'From Number': guardFormulaInjection(fromNum),
        'To Number': guardFormulaInjection(toNum),
        'Message Direction': guardFormulaInjection(directionLabel),
        'Complete SMS Message Content': guardFormulaInjection(content),
        'Message Date': utcDateStr,
        'Message Time': utcTimeStr,
        'Delivery Status': guardFormulaInjection(deliveryStatus),
        'Message Status': guardFormulaInjection(messageStatus),
        'SMS Provider': guardFormulaInjection(provider),
        'Message ID / Reference ID': guardFormulaInjection(messageId),
        'Associated Lead ID': guardFormulaInjection(leadIdText),
        'Assigned Sales Representative': guardFormulaInjection(rep),
        'Campaign Name': guardFormulaInjection(campaignName),
        'Sender Number': guardFormulaInjection(senderNum),
        'Receiver Number': guardFormulaInjection(receiverNum),
        'Error Details': guardFormulaInjection(errorDetails),
      };
    });

    // MCA-044: export redaction per org PII policy (opt-in; default
    // off so the legitimate export is unchanged). When applied, the
    // redacted export is audited with the field list, never values.
    const piiPolicy = await effectivePiiPolicy(userOrgId).catch(() => null);
    let exportRows = mappedRows;
    if (piiPolicy && piiPolicy.isActive && piiPolicy.applyToExports && piiPolicy.fields.length) {
      exportRows = mappedRows.map((row) => redactRecord(row, piiPolicy, 'exports'));
      await recordAudit(getAuditStore(), {
        organizationId: userOrgId, ...auditActorFromRequest(req),
        action: 'sms.export.redacted', resourceType: 'sms', resourceId: 'export',
        newData: { fields: piiPolicy.fields, maskStyle: piiPolicy.maskStyle, rowCount: exportRows.length, format },
      });
    }

    const dateSuffix = new Date().toISOString().slice(0, 10);
    const safeFilter = filter.toLowerCase();

    if (format === 'csv') {
      const headers = [
        'Company Name',
        'Contact / Recipient Name',
        'Contact Phone Number',
        'From Number',
        'To Number',
        'Message Direction',
        'Complete SMS Message Content',
        'Message Date',
        'Message Time',
        'Delivery Status',
        'Message Status',
        'SMS Provider',
        'Message ID / Reference ID',
        'Associated Lead ID',
        'Assigned Sales Representative',
        'Campaign Name',
        'Sender Number',
        'Receiver Number',
        'Error Details',
      ];

      const csvLines: string[] = [];
      csvLines.push(headers.map(escapeCsvCell).join(','));

      for (const row of exportRows) {
        const line = headers.map((h) => escapeCsvCell((row as any)[h])).join(',');
        csvLines.push(line);
      }

      const bom = '\ufeff';
      const csvContent = bom + csvLines.join('\r\n');

      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="mca_sms_export_${safeFilter}_${dateSuffix}.csv"`);
      return res.status(200).send(csvContent);
    } else {
      const workbook = new ExcelJS.Workbook();
      workbook.creator = 'MCALeads Enterprise';
      workbook.created = new Date();

      const sheet = workbook.addWorksheet('SMS Messages', {
        views: [{ state: 'frozen', ySplit: 1 }],
      });

      sheet.columns = [
        { header: 'Company Name', key: 'Company Name', width: 25 },
        { header: 'Contact / Recipient Name', key: 'Contact / Recipient Name', width: 22 },
        { header: 'Contact Phone Number', key: 'Contact Phone Number', width: 18 },
        { header: 'From Number', key: 'From Number', width: 18 },
        { header: 'To Number', key: 'To Number', width: 18 },
        { header: 'Message Direction', key: 'Message Direction', width: 16 },
        { header: 'Complete SMS Message Content', key: 'Complete SMS Message Content', width: 45 },
        { header: 'Message Date', key: 'Message Date', width: 14 },
        { header: 'Message Time', key: 'Message Time', width: 12 },
        { header: 'Delivery Status', key: 'Delivery Status', width: 16 },
        { header: 'Message Status', key: 'Message Status', width: 16 },
        { header: 'SMS Provider', key: 'SMS Provider', width: 14 },
        { header: 'Message ID / Reference ID', key: 'Message ID / Reference ID', width: 30 },
        { header: 'Associated Lead ID', key: 'Associated Lead ID', width: 18 },
        { header: 'Assigned Sales Representative', key: 'Assigned Sales Representative', width: 24 },
        { header: 'Campaign Name', key: 'Campaign Name', width: 18 },
        { header: 'Sender Number', key: 'Sender Number', width: 18 },
        { header: 'Receiver Number', key: 'Receiver Number', width: 18 },
        { header: 'Error Details', key: 'Error Details', width: 30 },
      ];

      for (const row of exportRows) {
        sheet.addRow(row);
      }

      sheet.autoFilter = {
        from: { row: 1, column: 1 },
        to: { row: 1, column: sheet.columns.length },
      };

      const headerRow = sheet.getRow(1);
      headerRow.font = { bold: true, color: { argb: 'FFFFFF' } };
      headerRow.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: '1E293B' },
      };

      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="mca_sms_export_${safeFilter}_${dateSuffix}.xlsx"`
      );

      await workbook.xlsx.write(res);
      return res.end();
    }
  } catch (err: any) {
    console.error('GET /api/sms/export error:', err);
    return res.status(500).json({ error: 'Failed to generate SMS export: ' + (err?.message || err) });
  }
}
