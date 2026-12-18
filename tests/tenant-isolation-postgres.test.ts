import test from 'node:test';
import assert from 'node:assert/strict';
import { Pool } from 'pg';

/**
 * Two-tenant Postgres + RLS integration matrix (MCA-006).
 *
 * Skipped unless TEST_DATABASE_URL points at a disposable staging/CI
 * database with migrations 0000-0008 applied. Never point this at
 * production: it creates and deletes its own fixture organisations.
 */
const url = process.env.TEST_DATABASE_URL;

test(
  'Postgres RLS: org context cannot read/write/delete another tenant rows',
  { skip: !url },
  async () => {
    const pool = new Pool({ connectionString: url });
    const suffix = Date.now();
    let orgA = 0;
    let orgB = 0;
    const asOrg = async (org: number | 'service', sqlText: string, params: any[] = []) => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(
          `SELECT set_config('app.current_organization_id', $1, true)`,
          [String(org)]
        );
        const res = await client.query(sqlText, params);
        await client.query('COMMIT');
        return res;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    };

    try {
      const a = await asOrg(
        'service',
        `INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id`,
        [`TI PG A ${suffix}`, `ti-pg-a-${suffix}`]
      );
      const b = await asOrg(
        'service',
        `INSERT INTO organizations (name, slug) VALUES ($1, $2) RETURNING id`,
        [`TI PG B ${suffix}`, `ti-pg-b-${suffix}`]
      );
      orgA = a.rows[0].id;
      orgB = b.rows[0].id;

      const leadB = await asOrg(
        orgB,
        `INSERT INTO leads (lead_id, organization_id, business_name, phone)
         VALUES ($1, $2, 'TI PG OrgB Co', '+15035554001') RETURNING id`,
        [`TI-PG-B-${suffix}`, orgB]
      );
      const leadBId = leadB.rows[0].id;
      await asOrg(
        orgB,
        `INSERT INTO sms_messages (organization_id, lead_id, phone, message, direction, status)
         VALUES ($1, $2, '+15035554001', 'org b sms', 'Outbound', 'SENT')`,
        [orgB, leadBId]
      );
      await asOrg(
        orgB,
        `INSERT INTO calls (organization_id, lead_id, phone) VALUES ($1, $2, '+15035554001')`,
        [orgB, leadBId]
      );
      await asOrg(
        orgB,
        `INSERT INTO email_messages (organization_id, lead_id, subject, body)
         VALUES ($1, $2, 'org b email', 'body')`,
        [orgB, leadBId]
      );
      await asOrg(
        orgB,
        `INSERT INTO ai_content (organization_id, lead_id, content_type, title, content)
         VALUES ($1, $2, 'AI Pitch', 'org b pitch', 'content')`,
        [orgB, leadBId]
      );

      // Read denial across tenants (leads/SMS/call/email/AI/export source rows).
      for (const table of ['leads', 'sms_messages', 'calls', 'email_messages', 'ai_content']) {
        const seen = await asOrg(
          orgA,
          `SELECT COUNT(*)::int AS n FROM ${table} WHERE organization_id = $1`,
          [orgB]
        );
        assert.equal(seen.rows[0].n, 0, `${table} leaked across tenants`);
      }

      // Write denial: org A context cannot insert rows stamped org B.
      await assert.rejects(
        asOrg(
          orgA,
          `INSERT INTO leads (lead_id, organization_id, business_name)
           VALUES ($1, $2, 'cross tenant write')`,
          [`TI-PG-X-${suffix}`, orgB]
        )
      );

      // Update/delete denial: zero rows affected under org A context.
      const upd = await asOrg(
        orgA,
        `UPDATE leads SET business_name = 'hijacked' WHERE id = $1`,
        [leadBId]
      );
      assert.equal(upd.rowCount, 0);
      const del = await asOrg(orgA, `DELETE FROM leads WHERE id = $1`, [leadBId]);
      assert.equal(del.rowCount, 0);

      // Unset context fails closed.
      const client = await pool.connect();
      try {
        const res = await client.query(
          `SELECT COUNT(*)::int AS n FROM leads WHERE organization_id = $1`,
          [orgB]
        );
        assert.equal(res.rows[0].n, 0);
      } finally {
        client.release();
      }
    } finally {
      if (orgA || orgB) {
        await asOrg('service', `DELETE FROM ai_content WHERE organization_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
        await asOrg('service', `DELETE FROM email_messages WHERE organization_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
        await asOrg('service', `DELETE FROM calls WHERE organization_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
        await asOrg('service', `DELETE FROM sms_messages WHERE organization_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
        await asOrg('service', `DELETE FROM leads WHERE organization_id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
        await asOrg('service', `DELETE FROM organizations WHERE id IN ($1, $2)`, [orgA, orgB]).catch(() => {});
      }
      await pool.end();
    }
  }
);
