import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  __resetInMemorySmsTestState,
  createDbLead,
  getDbActivities,
  getDbAllSmsMessages,
  getDbLeadById,
  getDbWebhookEvents,
} from '../src/db/repository.js';
import {
  __clearInMemoryVoiceCallsForTest,
  __getInMemoryVoiceCallsForTest,
} from '../src/services/telnyxVoiceWebhook.js';
import { getAuthoritativeFromNumber } from '../src/config/telnyxConfig.js';
import { app } from '../server.js';
import { setupTestTelnyxWebhookKeys } from './helpers/testAuthHelper.js';

async function withServer(fn: (baseUrl: string) => Promise<void>) {
  await new Promise<void>((resolve, reject) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      fn(baseUrl)
        .then(() => {
          server.closeAllConnections?.();
          server.close(() => resolve());
        })
        .catch((err) => {
          server.closeAllConnections?.();
          server.close(() => reject(err));
        });
    });
    server.on('error', reject);
  });
}

test('Telnyx SMS & Voice Webhooks: Ed25519 signature enforcement, replay protection, SMS idempotency, real voice events, and deprecated number rejection', async (t) => {
  await t.test('Fails closed with 503 when TELNYX_PUBLIC_KEY is unset', async () => {
    __resetInMemorySmsTestState();
    __clearInMemoryVoiceCallsForTest();
    const prevPub = process.env.TELNYX_PUBLIC_KEY;
    const prevWebhookPub = process.env.TELNYX_WEBHOOK_PUBLIC_KEY;
    delete process.env.TELNYX_PUBLIC_KEY;
    delete process.env.TELNYX_WEBHOOK_PUBLIC_KEY;

    try {
      await withServer(async (baseUrl) => {
        const smsRes = await fetch(`${baseUrl}/api/sms/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: { event_type: 'message.received' } }),
        });
        assert.equal(smsRes.status, 503);

        const voiceRes = await fetch(`${baseUrl}/webhooks/telnyx/voice`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: { event_type: 'call.initiated' } }),
        });
        assert.equal(voiceRes.status, 503);
      });
    } finally {
      if (prevPub !== undefined) process.env.TELNYX_PUBLIC_KEY = prevPub;
      if (prevWebhookPub !== undefined) process.env.TELNYX_WEBHOOK_PUBLIC_KEY = prevWebhookPub;
    }
  });

  await t.test('Rejects missing, tampered, and expired >300s Ed25519 signatures with 401', async () => {
    __resetInMemorySmsTestState();
    __clearInMemoryVoiceCallsForTest();
    const signer = setupTestTelnyxWebhookKeys();

    try {
      await withServer(async (baseUrl) => {
        const rawBody = JSON.stringify({
          data: {
            id: 'evt-sec-1',
            event_type: 'message.received',
            payload: {
              id: 'msg-sec-1',
              direction: 'inbound',
              from: { phone_number: '+15035558811' },
              text: 'Test message',
            },
          },
        });

        // Missing signature headers
        const missingRes = await fetch(`${baseUrl}/api/sms/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: rawBody,
        });
        assert.equal(missingRes.status, 401);

        // Tampered body with signature for different payload
        const signedHeaders = signer.signBody(rawBody);
        const tamperedRes = await fetch(`${baseUrl}/api/sms/webhook`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...signedHeaders },
          body: rawBody.replace('Test message', 'Tampered message'),
        });
        assert.equal(tamperedRes.status, 401);

        // Expired timestamp (>300s replay window)
        const staleTs = Math.floor(Date.now() / 1000) - 600;
        const staleRes = await fetch(`${baseUrl}/webhooks/telnyx/voice`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...signer.signBody(rawBody, staleTs),
          },
          body: rawBody,
        });
        assert.equal(staleRes.status, 401);
      });
    } finally {
      signer.cleanup();
    }
  });

  await t.test('Concurrent duplicate SMS webhooks produce zero duplicate SMS rows or activities', async () => {
    __resetInMemorySmsTestState();
    const signer = setupTestTelnyxWebhookKeys();

    try {
      const lead: any = await createDbLead({
        lead_id: 'IDEMP-LEAD-1',
        business_name: 'Concurrent SMS Roofing',
        phone: '(503) 555-7700',
        phone_e164: '+15035557700',
        pipeline_stage: 'New Lead',
      });

      await withServer(async (baseUrl) => {
        const rawBody = JSON.stringify({
          data: {
            id: 'evt-concurrent-sms-1',
            event_type: 'message.received',
            payload: {
              id: 'telnyx-concurrent-msg-999',
              direction: 'inbound',
              from: { phone_number: '+15035557700' },
              to: [{ phone_number: '+18333130053' }],
              text: 'Please send me the roofing audit',
            },
          },
        });
        const sigHeaders = signer.signBody(rawBody);

        const responses = await Promise.all(
          Array.from({ length: 5 }, () =>
            fetch(`${baseUrl}/api/sms/webhook`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', ...sigHeaders },
              body: rawBody,
            })
          )
        );

        for (const r of responses) {
          assert.equal(r.status, 200);
        }

        const allSms = await getDbAllSmsMessages({});
        const matched = allSms.filter((m: any) => m.externalMessageId === 'telnyx-concurrent-msg-999');
        assert.equal(matched.length, 1, 'Expected exactly 1 SMS row despite 5 concurrent deliveries');

        const activities = await getDbActivities(lead.id);
        const inboundActivities = activities.filter(
          (a: any) => a.activityType === 'sms_received'
        );
        assert.equal(inboundActivities.length, 1, 'Expected exactly 1 sms_received activity');
      });
    } finally {
      signer.cleanup();
    }
  });

  await t.test('Processes real Telnyx Voice webhooks (initiated, answered, hangup, recording, transcript)', async () => {
    __resetInMemorySmsTestState();
    __clearInMemoryVoiceCallsForTest();
    const signer = setupTestTelnyxWebhookKeys();

    try {
      await createDbLead({
        lead_id: 'VOICE-LEAD-1',
        business_name: 'Willamette Concrete',
        phone: '(503) 555-8282',
        phone_e164: '+15035558282',
        pipeline_stage: 'New Lead',
      });

      await withServer(async (baseUrl) => {
        const events = [
          {
            id: 'evt-voice-1',
            event_type: 'call.initiated',
            payload: {
              call_control_id: 'v3:call-ctrl-abc',
              direction: 'outgoing',
              from: '+18333130053',
              to: '+15035558282',
              client_state: Buffer.from(JSON.stringify({ leadId: 'VOICE-LEAD-1' })).toString('base64'),
            },
          },
          {
            id: 'evt-voice-2',
            event_type: 'call.answered',
            payload: {
              call_control_id: 'v3:call-ctrl-abc',
              direction: 'outgoing',
              from: '+18333130053',
              to: '+15035558282',
            },
          },
          {
            id: 'evt-voice-3',
            event_type: 'call.hangup',
            payload: {
              call_control_id: 'v3:call-ctrl-abc',
              direction: 'outgoing',
              from: '+18333130053',
              to: '+15035558282',
              hangup_cause: 'normal_clearing',
              duration_seconds: 94,
            },
          },
          {
            id: 'evt-voice-4',
            event_type: 'call.recording.saved',
            payload: {
              call_control_id: 'v3:call-ctrl-abc',
              recording_urls: { mp3: 'https://cdn.telnyx.com/recordings/call-abc.mp3' },
            },
          },
          {
            id: 'evt-voice-5',
            event_type: 'call.transcription.saved',
            payload: {
              call_control_id: 'v3:call-ctrl-abc',
              transcription_data: {
                transcript: 'Prospect requested quote for Google Business optimization.',
                confidence: 0.96,
              },
            },
          },
        ];

        for (const ev of events) {
          const rawBody = JSON.stringify({ data: ev });
          const res = await fetch(`${baseUrl}/webhooks/telnyx/voice`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...signer.signBody(rawBody) },
            body: rawBody,
          });
          assert.equal(res.status, 200);
          const json: any = await res.json();
          assert.equal(json.success, true);
          assert.equal(json.eventType, ev.event_type);
        }

        const calls = __getInMemoryVoiceCallsForTest();
        assert.equal(calls.length, 1);
        assert.equal(calls[0].externalCallId, 'v3:call-ctrl-abc');
        assert.equal(calls[0].status, 'Completed');
        assert.equal(calls[0].durationSeconds, 94);
        assert.equal(calls[0].recordingUrl, 'https://cdn.telnyx.com/recordings/call-abc.mp3');
        assert.match(calls[0].transcript || '', /Google Business optimization/);

        const updatedLead = await getDbLeadById('VOICE-LEAD-1');
        assert.equal(updatedLead?.leadStatus, 'Contacted');

        const webhookLogs = await getDbWebhookEvents({ limit: 20 });
        assert.equal(webhookLogs.filter((w: any) => w.provider === 'telnyx_voice').length, 5);
      });
    } finally {
      signer.cleanup();
    }
  });

  await t.test('Rejects deprecated +14052853816 phone override cleanly', () => {
    const prev = process.env.TELNYX_FROM_NUMBER;
    try {
      process.env.TELNYX_FROM_NUMBER = '+14052853816';
      assert.equal(getAuthoritativeFromNumber(), null); // deprecated rejected, no fallback
      process.env.TELNYX_FROM_NUMBER = '+18333130053';
      assert.equal(getAuthoritativeFromNumber(), '+18333130053');
      delete process.env.TELNYX_FROM_NUMBER;
      assert.equal(getAuthoritativeFromNumber(), null);
    } finally {
      if (prev === undefined) delete process.env.TELNYX_FROM_NUMBER;
      else process.env.TELNYX_FROM_NUMBER = prev;
    }
  });
});
