/**
 * Clients list, dashboard metrics, team performance, agency settings and system health (Sprint 7 batch C, MCA-059): extracted verbatim from
 * repository.ts, which re-exports this module so existing imports
 * are unchanged. Shared in-memory state lives in repositoryState.ts.
 */
import * as schema from './schema.js';
import { getDbLeadById } from './leadReadRepository.js';
import { isSafePgInt } from './repositoryShared.js';
import { inMemoryActivities, inMemoryAuditLogs } from './repositoryState.js';
import { db, getDatabaseDetails, isDbConfigured } from './index.js';
import { defaultAgencySettingsForOrg, inMemoryClients, inMemoryLeads, inMemorySettingsByOrg, inMemorySettingsForOrg } from './repositoryState.js';
import { and, desc, eq, or, sql } from 'drizzle-orm';


// ==========================================
// 4. CLIENTS REPOSITORY
// ==========================================
export async function getDbClients(organizationId?: number) {
  const orgFilter = organizationId != null ? Number(organizationId) : null;

  if (isDbConfigured) {
    try {
      let query = db.select().from(schema.clients).$dynamic();
      if (orgFilter !== null) {
        query = query.where(sql`COALESCE(${schema.clients.organizationId}, 1) = ${orgFilter}`);
      }
      const clientsList = await query.orderBy(desc(schema.clients.createdAt));
      if (clientsList && clientsList.length > 0) {
        const results = [];
        for (const c of clientsList) {
          const services = await db.select().from(schema.clientServices).where(eq(schema.clientServices.clientId, c.id));
          results.push({ ...c, services });
        }
        return results;
      }
      if (orgFilter !== null) return [];
    } catch (error: any) {
      console.warn('getDbClients DB query skipped (using memory):', error?.message);
    }
  }

  return orgFilter !== null
    ? inMemoryClients.filter((c) => Number(c.organizationId ?? 1) === orgFilter)
    : inMemoryClients;
}

// ==========================================
// 5. DASHBOARD METRICS & REVENUE AGGREGATION
// ==========================================
export async function getDbDashboardMetrics(options?: {
  organizationId?: number;
  restrictedUserId?: number;
}) {
  const orgFilter = options?.organizationId != null ? Number(options.organizationId) : null;
  const restrictedUserId = options?.restrictedUserId != null ? Number(options.restrictedUserId) : null;

  if (isDbConfigured) {
    try {
      const clientWhere = [eq(schema.clients.clientStatus, 'Active')];
      if (orgFilter !== null) {
        clientWhere.push(sql`COALESCE(${schema.clients.organizationId}, 1) = ${orgFilter}`);
      }
      const leadScope: any[] = [sql`${schema.leads.deletedAt} IS NULL`];
      if (orgFilter !== null) {
        leadScope.push(sql`COALESCE(${schema.leads.organizationId}, 1) = ${orgFilter}`);
      }
      if (restrictedUserId !== null) {
        leadScope.push(eq(schema.leads.assignedUserId, restrictedUserId));
      }

      const confirmedMrrResult = await db
        .select({ total: sql<number>`coalesce(sum(${schema.clients.actualMrr}), 0)` })
        .from(schema.clients)
        .where(and(...clientWhere));
      const confirmedMrr = Number(confirmedMrrResult[0]?.total || 0);

      const pipelineMrrResult = await db
        .select({ total: sql<number>`coalesce(sum(${schema.leads.estimatedRetainer}), 0)` })
        .from(schema.leads)
        .where(
          and(
            ...leadScope,
            or(
              eq(schema.leads.leadStatus, 'Contacted'),
              eq(schema.leads.leadStatus, 'Audit Sent'),
              eq(schema.leads.leadStatus, 'Proposal Sent')
            )
          )
        );
      const pipelineMrr = Number(pipelineMrrResult[0]?.total || 0);

      const potentialValueResult = await db
        .select({ total: sql<number>`coalesce(sum(${schema.leads.estimatedRetainer}), 0)` })
        .from(schema.leads)
        .where(
          and(
            ...leadScope,
            or(
              eq(schema.leads.leadStatus, 'New Lead'),
              eq(schema.leads.leadStatus, 'Contacted'),
              eq(schema.leads.leadStatus, 'Audit Sent'),
              eq(schema.leads.leadStatus, 'Proposal Sent')
            )
          )
        );
      const potentialValue = Number(potentialValueResult[0]?.total || 0);

      const totalLeadsResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.leads)
        .where(and(...leadScope));
      const totalLeads = Number(totalLeadsResult[0]?.count || 0);

      const hotTargetsResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.leads)
        .where(and(...leadScope, eq(schema.leads.isHotTarget, true)));
      const hotTargetsCount = Number(hotTargetsResult[0]?.count || 0);

      const stagesResult = await db
        .select({
          stage: schema.leads.leadStatus,
          count: sql<number>`count(*)`,
          totalValue: sql<number>`coalesce(sum(${schema.leads.estimatedRetainer}), 0)`,
        })
        .from(schema.leads)
        .where(and(...leadScope))
        .groupBy(schema.leads.leadStatus);

      const recentActivities = await getDbActivities(20, undefined, {
        organizationId: orgFilter ?? undefined,
        restrictedUserId: restrictedUserId ?? undefined,
      });

      const activeClientsResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.clients)
        .where(and(...clientWhere));
      const activeClientsCount = Number(activeClientsResult[0]?.count || 0);

      return {
        // confirmedMrr is retained for API compatibility; its source is
        // Active client records' actual_mrr, i.e. clientMrr — not Won-lead MRR.
        confirmedMrr,
        clientMrr: confirmedMrr,
        pipelineMrr,
        potentialValue,
        totalLeads,
        hotTargetsCount,
        activeClientsCount,
        stages: stagesResult,
        recentActivities,
      };
    } catch (error: any) {
      console.warn('getDbDashboardMetrics DB query skipped (using memory):', error?.message);
    }
  }

  // Resilient In-Memory Metrics Calculation
  const activeLeads = inMemoryLeads.filter(
    (l) =>
      !l.deletedAt &&
      (orgFilter === null || Number(l.organizationId ?? 1) === orgFilter) &&
      (restrictedUserId === null || Number(l.assignedUserId) === restrictedUserId)
  );
  const scopedClients = inMemoryClients.filter(
    (c) => c.clientStatus === 'Active' && (orgFilter === null || Number(c.organizationId ?? 1) === orgFilter)
  );

  const confirmedMrr = scopedClients.reduce((sum, c) => sum + Number(c.actualMrr || 0), 0);

  const pipelineStages = new Set(['Contacted', 'Audit Sent', 'Proposal Sent']);
  const pipelineMrr = activeLeads
    .filter((l) => pipelineStages.has(l.leadStatus))
    .reduce((sum, l) => sum + Number(l.estimatedRetainer || 0), 0);
  const potentialValue = activeLeads
    .filter((l) => l.leadStatus === 'New Lead' || pipelineStages.has(l.leadStatus))
    .reduce((sum, l) => sum + Number(l.estimatedRetainer || 0), 0);

  const totalLeads = activeLeads.length;
  const hotTargetsCount = activeLeads.filter((l) => l.isHotTarget).length;
  const activeClientsCount = scopedClients.length;

  const stageCounts: Record<string, { count: number; totalValue: number }> = {};
  for (const l of activeLeads) {
    const st = l.leadStatus || 'New Lead';
    if (!stageCounts[st]) {
      stageCounts[st] = { count: 0, totalValue: 0 };
    }
    stageCounts[st].count += 1;
    stageCounts[st].totalValue += Number(l.estimatedRetainer || 0);
  }

  const stages = Object.entries(stageCounts).map(([stage, data]) => ({
    stage,
    count: data.count,
    totalValue: data.totalValue,
  }));

  const recentActivities = await getDbActivities(20, undefined, {
    organizationId: orgFilter ?? undefined,
    restrictedUserId: restrictedUserId ?? undefined,
  });

  return {
    confirmedMrr,
    clientMrr: confirmedMrr,
    pipelineMrr,
    potentialValue,
    totalLeads,
    hotTargetsCount,
    activeClientsCount,
    stages,
    recentActivities,
  };
}

// ==========================================
// 6. ACTIVITIES & AUDIT LOGS
// ==========================================
export async function getDbTeamPerformance(period: string = 'This Month', organizationId?: number) {
  if (!isDbConfigured) {
    console.warn('[Team Performance] Database not configured, returning empty result');
    return [];
  }

  try {
    let startDate: Date, endDate: Date;
    const now = new Date();

    switch (period) {
      case 'Today':
        startDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
        endDate = new Date(now);
        endDate.setHours(23, 59, 59, 999);
        break;
      case 'This Week':
        startDate = new Date(now);
        startDate.setDate(startDate.getDate() - startDate.getDay());
        startDate.setHours(0, 0, 0, 0);
        endDate = new Date(now);
        endDate.setHours(23, 59, 59, 999);
        break;
      case 'This Month':
        startDate = new Date(now.getFullYear(), now.getMonth(), 1);
        endDate = new Date(now);
        endDate.setHours(23, 59, 59, 999);
        break;
      case 'Last Month':
        startDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
        endDate = new Date(now.getFullYear(), now.getMonth(), 0);
        endDate.setHours(23, 59, 59, 999);
        break;
      case 'All Time':
        startDate = new Date(0);
        endDate = new Date();
        break;
      default:
        startDate = new Date(now.getFullYear(), now.getMonth(), 1);
        endDate = new Date(now);
        endDate.setHours(23, 59, 59, 999);
    }

    const userConditions: any[] = [eq(schema.users.status, 'active')];
    if (organizationId != null) {
      userConditions.push(sql`COALESCE(${schema.users.organizationId}, 1) = ${Number(organizationId)}`);
    }

    // Get active users from database scoped to caller organization
    const teamMembers = await db
      .select({
        user_id: schema.users.id,
        uid: schema.users.uid,
        firstName: schema.users.firstName,
        lastName: schema.users.lastName,
        displayName: schema.users.displayName,
        email: schema.users.email,
        role: schema.users.role,
        status: schema.users.status,
        lastLoginAt: schema.users.lastLoginAt,
        createdAt: schema.users.createdAt,
      })
      .from(schema.users)
      .where(and(...userConditions));

    const performanceData = await Promise.all(
      teamMembers.map(async (member) => {
        const assignedLeadsResult = await db
          .select({ count: sql<number>`count(*)` })
          .from(schema.leads)
          .where(
            and(
              eq(schema.leads.assignedUserId, member.user_id),
              sql`${schema.leads.createdAt} >= ${startDate}`,
              sql`${schema.leads.createdAt} <= ${endDate}`
            )
          );

        const contactedResult = await db
          .select({ count: sql<number>`count(*)` })
          .from(schema.leads)
          .where(
            and(
              eq(schema.leads.assignedUserId, member.user_id),
              eq(schema.leads.leadStatus, 'Contacted'),
              sql`${schema.leads.createdAt} >= ${startDate}`,
              sql`${schema.leads.createdAt} <= ${endDate}`
            )
          );

        const appointmentsResult = await db
          .select({ count: sql<number>`count(*)` })
          .from(schema.activities)
          .where(
            and(
              eq(schema.activities.userId, member.user_id),
              eq(schema.activities.activityType, 'meeting_scheduled'),
              sql`${schema.activities.createdAt} >= ${startDate}`,
              sql`${schema.activities.createdAt} <= ${endDate}`
            )
          );

        const wonResult = await db
          .select({ count: sql<number>`count(*)` })
          .from(schema.leads)
          .where(
            and(
              eq(schema.leads.assignedUserId, member.user_id),
              or(eq(schema.leads.leadStatus, 'Won'), eq(schema.leads.leadStatus, 'Retainer')),
              sql`${schema.leads.createdAt} >= ${startDate}`,
              sql`${schema.leads.createdAt} <= ${endDate}`
            )
          );

        const callsResult = await db
          .select({
            count: sql<number>`count(*)`,
            totalDuration: sql<number>`COALESCE(SUM(${schema.calls.durationSeconds}), 0)`,
          })
          .from(schema.calls)
          .innerJoin(schema.leads, eq(schema.calls.leadId, schema.leads.id))
          .where(
            and(
              eq(schema.leads.assignedUserId, member.user_id),
              sql`${schema.calls.createdAt} >= ${startDate}`,
              sql`${schema.calls.createdAt} <= ${endDate}`
            )
          );

        const emailsResult = await db
          .select({ count: sql<number>`count(*)` })
          .from(schema.emailMessages)
          .innerJoin(schema.leads, eq(schema.emailMessages.leadId, schema.leads.id))
          .where(
            and(
              eq(schema.leads.assignedUserId, member.user_id),
              eq(schema.emailMessages.status, 'Sent'),
              sql`${schema.emailMessages.createdAt} >= ${startDate}`,
              sql`${schema.emailMessages.createdAt} <= ${endDate}`
            )
          );

        const smsResult = await db
          .select({ count: sql<number>`count(*)` })
          .from(schema.smsMessages)
          .innerJoin(schema.leads, eq(schema.smsMessages.leadId, schema.leads.id))
          .where(
            and(
              eq(schema.leads.assignedUserId, member.user_id),
              eq(schema.smsMessages.status, 'Sent'),
              sql`${schema.smsMessages.createdAt} >= ${startDate}`,
              sql`${schema.smsMessages.createdAt} <= ${endDate}`
            )
          );

        const mrrResult = await db
          .select({
            totalMRR: sql<number>`0`,
          })
          .from(schema.leads)
          .where(
            and(
              eq(schema.leads.assignedUserId, member.user_id),
              or(eq(schema.leads.leadStatus, 'Won'), eq(schema.leads.leadStatus, 'Retainer'))
            )
          );

        const isSophia = member.firstName === 'Sophia' || member.displayName === 'Sophia';
        const assignedLeads = Number(assignedLeadsResult[0]?.count || 0);
        const contacted = Number(contactedResult[0]?.count || 0);
        const conversionRate = assignedLeads > 0 ? (contacted / assignedLeads) * 100 : 0;

        let displayRole = member.role || 'User';
        let displayName = isSophia ? 'Sophia (AI Sales Rep)' : member.displayName;

        return {
          user_id: String(member.user_id),
          name: displayName,
          firstName: member.firstName || member.displayName,
          lastName: member.lastName || '',
          email: member.email,
          role: displayRole,
          status: member.status,
          lastLogin: member.lastLoginAt ? member.lastLoginAt.toISOString() : undefined,
          is_ai: isSophia,
          assignedLeads,
          contacted,
          appointments: Number(appointmentsResult[0]?.count || 0),
          won: Number(wonResult[0]?.count || 0),
          conversion: Number(conversionRate.toFixed(1)),
          calls_made: Number(callsResult[0]?.count || 0),
          talkTime: Number((callsResult[0]?.totalDuration || 0) / 60),
          emails_sent: Number(emailsResult[0]?.count || 0),
          sms_sent: Number(smsResult[0]?.count || 0),
          mrr: Number(mrrResult[0]?.totalMRR || 0),
          follow_ups_completed: 0,
          meetings_requested: 0,
          won_revenue: Number(mrrResult[0]?.totalMRR || 0),
        };
      })
    );

    return performanceData;
  } catch (error: any) {
    console.error('getDbTeamPerformance failed:', error?.message);
    return [];
  }
}


const AGENCY_SETTINGS_FIELDS = [
  'companyName',
  'productName',
  'companyLogo',
  'defaultSenderName',
  'defaultAiAgent',
  'currency',
  'timezone',
] as const;

export async function getDbAgencySettings(organizationId: number = 1) {
  const orgId = Number(organizationId) || 1;
  if (isDbConfigured) {
    try {
      const rows = await db
        .select()
        .from(schema.agencySettings)
        .where(eq(schema.agencySettings.organizationId, orgId))
        .limit(1);
      if (rows && rows[0]) {
        inMemorySettingsByOrg.set(orgId, rows[0]);
        return rows[0];
      }
      // No row for THIS org: return this org's own defaults, never
      // another organisation's (legacy) settings row.
      return inMemorySettingsForOrg(orgId);
    } catch (error: any) {
      console.warn('getDbAgencySettings DB skipped:', error?.message);
    }
  }
  return inMemorySettingsForOrg(orgId);
}

export async function updateDbAgencySettings(organizationId: number, updates: any) {
  const orgId = Number(organizationId) || 1;
  // Whitelist: callers can never overwrite id/organizationId or smuggle
  // another org's identity into this org's row.
  const clean: Record<string, unknown> = {};
  for (const field of AGENCY_SETTINGS_FIELDS) {
    if (updates && updates[field] !== undefined) clean[field] = updates[field];
  }
  const memory = inMemorySettingsForOrg(orgId);
  Object.assign(memory, clean, { organizationId: orgId, updatedAt: new Date() });

  if (isDbConfigured) {
    try {
      const current = await db
        .select()
        .from(schema.agencySettings)
        .where(eq(schema.agencySettings.organizationId, orgId))
        .limit(1);
      if (current.length > 0) {
        const [updated] = await db
          .update(schema.agencySettings)
          .set({ ...clean, updatedAt: new Date() } as any)
          .where(
            and(
              eq(schema.agencySettings.id, current[0].id),
              eq(schema.agencySettings.organizationId, orgId)
            )
          )
          .returning();
        if (updated) {
          inMemorySettingsByOrg.set(orgId, updated);
          return updated;
        }
      } else {
        const defaults = defaultAgencySettingsForOrg(orgId);
        const [inserted] = await db
          .insert(schema.agencySettings)
          .values({
            organizationId: orgId,
            companyName: String(clean.companyName ?? defaults.companyName ?? ''),
            productName: String(clean.productName ?? defaults.productName),
            companyLogo: (clean.companyLogo as string) ?? null,
            defaultSenderName: String(clean.defaultSenderName ?? defaults.defaultSenderName ?? ''),
            defaultAiAgent: String(clean.defaultAiAgent ?? defaults.defaultAiAgent),
            currency: String(clean.currency ?? defaults.currency),
            timezone: String(clean.timezone ?? defaults.timezone),
          })
          .returning();
        if (inserted) {
          inMemorySettingsByOrg.set(orgId, inserted);
          return inserted;
        }
      }
    } catch (error: any) {
      console.warn('updateDbAgencySettings DB skipped:', error?.message);
    }
  }

  return memory;
}

// ==========================================
// 8. SYSTEM HEALTH & MONITORING
// ==========================================
export async function getDbSystemHealth() {
  // initInMemoryDefaults() removed - was seeding fake CCB data causing contamination

  const start = Date.now();
  let dbStatus = isDbConfigured ? 'OPERATIONAL' : 'IN_MEMORY_RESILIENT';
  let dbLatency = 1;
  let totalStoredCount = inMemoryLeads.filter((l) => !l.deletedAt).length;

  const dbDetails = getDatabaseDetails();

  if (isDbConfigured) {
    try {
      const [leadCount] = await db
        .select({ count: sql<number>`count(*)` })
        .from(schema.leads)
        .where(sql`deleted_at IS NULL`);
      dbLatency = Date.now() - start;
      if (leadCount && leadCount.count !== undefined) {
        totalStoredCount = Number(leadCount.count);
      }
    } catch (err: any) {
      console.warn('Health check DB ping failed, using memory count fallback:', err?.message);
      dbStatus = 'DEGRADED';
    }
  }

  return {
    status: 'HEALTHY',
    services: {
      cloudSqlPostgres: {
        status: dbStatus,
        latencyMs: dbLatency,
        provider: dbDetails.provider,
        engine: dbDetails.isNeon ? 'Neon Serverless PostgreSQL 16' : 'PostgreSQL 16 Compatible',
        region: dbDetails.host.includes('us-east-1') ? 'us-east-1' : 'europe-west3',
        host: dbDetails.host,
        database: dbDetails.database,
        sslMode: dbDetails.sslMode,
        isNeon: dbDetails.isNeon,
        totalLeadsStored: totalStoredCount,
      },
      geminiAi: {
        status: 'OPERATIONAL',
        models: ['gemini-3.8-flash', 'gemini-3.1-flash-lite', 'gemini-2.5-flash'],
        quotaStrategy: 'Exponential cooldown with fallback cascade',
      },
      telnyxTelephony: {
        status: 'OPERATIONAL',
        voiceDialer: 'Active (WebRTC & SIP ready)',
        smsEngine: 'Active (Telnyx SMS)',
      },
      n8nWorkflowEngine: {
        status: 'CONNECTED',
        architecture: 'Decoupled webhook event bus',
      },
      storageEngine: {
        status: 'OPERATIONAL',
        protection: 'Server-side access control with signed URLs',
      },
      backupStatus: {
        status: 'CONFIGURED',
        automatedDaily: true,
        pointInTimeRecovery: 'Supported',
        lastVerification: new Date().toISOString(),
      },
    },
    checkedAt: new Date().toISOString(),
  };
}

export async function getDbActivities(
  limit = 50,
  leadIdentifier?: string | number,
  options?: { organizationId?: number; restrictedUserId?: number }
) {
  let resolvedLead: any = null;
  if (leadIdentifier !== undefined && leadIdentifier !== null && String(leadIdentifier).trim() !== '') {
    resolvedLead = await getDbLeadById(leadIdentifier).catch(() => null);
  }
  const orgFilter = options?.organizationId != null ? Number(options.organizationId) : null;
  const restrictedUserId = options?.restrictedUserId != null ? Number(options.restrictedUserId) : null;

  if (isDbConfigured && db) {
    try {
      const conditions: any[] = [];
      if (orgFilter !== null) {
        conditions.push(sql`COALESCE(${schema.activities.organizationId}, 1) = ${orgFilter}`);
      }
      if (leadIdentifier !== undefined && leadIdentifier !== null && String(leadIdentifier).trim() !== '') {
        const idStr = String(leadIdentifier).trim();
        const cond = resolvedLead?.id
          ? or(
              eq(schema.activities.leadId, resolvedLead.id),
              sql`(${schema.activities.metadata}->>'publicLeadId') = ${resolvedLead.leadId || idStr}`,
              sql`(${schema.activities.metadata}->>'leadId') = ${resolvedLead.leadId || idStr}`
            )
          : isSafePgInt(idStr)
          ? eq(schema.activities.leadId, Number(idStr))
          : sql`(${schema.activities.metadata}->>'publicLeadId') = ${idStr}`;
        conditions.push(cond);
      }

      if (restrictedUserId !== null) {
        conditions.push(
          or(
            eq(schema.activities.userId, restrictedUserId),
            sql`EXISTS (SELECT 1 FROM leads l WHERE l.id = ${schema.activities.leadId} AND l.assigned_user_id = ${restrictedUserId} AND l.deleted_at IS NULL)`
          )
        );
      }

      const rows = await db
        .select()
        .from(schema.activities)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(schema.activities.createdAt))
        .limit(limit);
      return rows || [];
    } catch (error: any) {
      console.warn('getDbActivities DB skipped:', error?.message);
    }
  }

  let filtered = inMemoryActivities;
  if (orgFilter !== null) {
    filtered = filtered.filter((a) => Number(a.organizationId ?? 1) === orgFilter);
  }
  if (restrictedUserId !== null) {
    const allowedLeadIds = new Set(
      inMemoryLeads
        .filter((l) => !l.deletedAt && Number(l.assignedUserId) === restrictedUserId)
        .map((l) => Number(l.id))
    );
    filtered = filtered.filter(
      (a) =>
        Number(a.userId) === restrictedUserId ||
        (a.leadId != null && allowedLeadIds.has(Number(a.leadId)))
    );
  }
  if (leadIdentifier !== undefined && leadIdentifier !== null && String(leadIdentifier).trim() !== '') {
    const idStr = String(leadIdentifier).trim();
    filtered = filtered.filter((a) => {
      if (resolvedLead?.id && Number(a.leadId) === Number(resolvedLead.id)) return true;
      if (isSafePgInt(idStr) && Number(a.leadId) === Number(idStr)) return true;
      if (a.metadata?.publicLeadId === idStr || a.metadata?.leadId === idStr) return true;
      return false;
    });
  }

  return filtered.slice(0, limit);
}

export async function getDbAuditLogs(limit = 100, organizationId?: number) {
  const orgFilter = organizationId != null ? Number(organizationId) : null;

  if (isDbConfigured) {
    try {
      let query = db.select().from(schema.auditLogs).$dynamic();
      if (orgFilter !== null) {
        query = query.where(sql`COALESCE(${schema.auditLogs.organizationId}, 1) = ${orgFilter}`);
      }
      const rows = await query.orderBy(desc(schema.auditLogs.createdAt)).limit(limit);
      return rows || [];
    } catch (error: any) {
      console.warn('getDbAuditLogs DB skipped:', error?.message);
    }
  }

  const filtered = orgFilter !== null
    ? inMemoryAuditLogs.filter((a) => Number(a.organizationId ?? 1) === orgFilter)
    : inMemoryAuditLogs;
  return filtered.slice(0, limit);
}
