import crypto from 'node:crypto';
import { __upsertInMemoryUserForTest, recordContactConsent } from '../../src/db/repository.js';
import {
  setFirebaseTokenVerifierForTest,
  type FirebaseUser,
} from '../../src/middleware/auth.js';
import {
  generateTelnyxWebhookTestKeyPair,
  signTelnyxWebhookForTest,
} from '../../src/utils/telnyxWebhookAuth.js';

export interface TestAuthSession {
  adminToken: string;
  sdrToken?: string;
  authHeaders: Record<string, string>;
  cleanup: () => void;
}

export function setupTestAuth(options?: {
  adminUid?: string;
  adminEmail?: string;
  adminRole?: string;
  organizationId?: number;
  extraUsers?: Array<{
    token: string;
    id?: number;
    uid: string;
    email: string;
    displayName?: string;
    role: string;
    status?: string;
    organizationId?: number;
  }>;
}): TestAuthSession {
  const adminUid = options?.adminUid || 'uid-test-admin';
  const adminEmail = options?.adminEmail || 'admin@mcaleads.test';
  const organizationId = options?.organizationId ?? 1;

  __upsertInMemoryUserForTest({
    id: 1,
    uid: adminUid,
    email: adminEmail,
    displayName: 'Test Admin',
    role: options?.adminRole || 'AGENCY_DIRECTOR',
    status: 'active',
    organizationId,
  });

  const tokenMap = new Map<string, FirebaseUser>([
    [
      'test-admin-token',
      {
        uid: adminUid,
        email: adminEmail,
        name: 'Test Admin',
        email_verified: true,
      },
    ],
  ]);

  for (const extra of options?.extraUsers || []) {
    __upsertInMemoryUserForTest({
      id: extra.id,
      uid: extra.uid,
      email: extra.email,
      displayName: extra.displayName || extra.email,
      role: extra.role,
      status: extra.status || 'active',
      organizationId: extra.organizationId ?? organizationId,
    });
    tokenMap.set(extra.token, {
      uid: extra.uid,
      email: extra.email,
      name: extra.displayName || extra.email,
      email_verified: true,
    });
  }

  setFirebaseTokenVerifierForTest((token: string) => tokenMap.get(token) || null);

  return {
    adminToken: 'test-admin-token',
    authHeaders: {
      Authorization: 'Bearer test-admin-token',
    },
    cleanup: () => {
      setFirebaseTokenVerifierForTest(null);
    },
  };
}

export interface TestTelnyxWebhookSigner {
  publicKeyBase64: string;
  privateKey: crypto.KeyObject;
  signBody: (rawBody: string | Buffer, timestampSec?: number) => {
    'telnyx-signature-ed25519': string;
    'telnyx-timestamp': string;
  };
  cleanup: () => void;
}

export function setupTestTelnyxWebhookKeys(): TestTelnyxWebhookSigner {
  const prevPublic = process.env.TELNYX_PUBLIC_KEY;
  const prevWebhookPublic = process.env.TELNYX_WEBHOOK_PUBLIC_KEY;
  const { publicKeyBase64, privateKey } = generateTelnyxWebhookTestKeyPair();
  process.env.TELNYX_PUBLIC_KEY = publicKeyBase64;
  delete process.env.TELNYX_WEBHOOK_PUBLIC_KEY;

  return {
    publicKeyBase64,
    privateKey,
    signBody: (rawBody: string | Buffer, timestampSec?: number) =>
      signTelnyxWebhookForTest(rawBody, privateKey, timestampSec),
    cleanup: () => {
      if (prevPublic === undefined) delete process.env.TELNYX_PUBLIC_KEY;
      else process.env.TELNYX_PUBLIC_KEY = prevPublic;
      if (prevWebhookPublic === undefined) delete process.env.TELNYX_WEBHOOK_PUBLIC_KEY;
      else process.env.TELNYX_WEBHOOK_PUBLIC_KEY = prevWebhookPublic;
    },
  };
}


/**
 * Batch 3 consent gate: server sends fail closed without a consent record.
 * Tests that simulate consented outreach seed granted records explicitly.
 */
export async function seedTestConsent(
  phones: string[],
  organizationId: number = 1
): Promise<void> {
  for (const phone of phones) {
    await recordContactConsent({
      phone,
      organizationId,
      channel: 'sms',
      status: 'granted',
      source: 'test_seed',
      method: 'test',
    });
    await recordContactConsent({
      phone,
      organizationId,
      channel: 'voice',
      status: 'granted',
      source: 'test_seed',
      method: 'test',
    });
  }
}
