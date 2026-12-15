import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { AddressInfo } from 'node:net';
import { ThinkingLevel } from '@google/genai';
import {
  generateAiSmsReply,
  AiSmsReplyError,
  buildSmsReplyPrompts,
} from '../src/utils/aiSmsReply.js';
import { databaseRoutes } from '../src/routes/databaseRoutes.js';
import { __resetInMemorySmsTestState } from '../src/db/repository.js';
import { setupTestAuth } from './helpers/testAuthHelper.js';

test('AI SMS Smart Reply generation & resilience', async (t) => {
  await t.test('uses gemini-4-hydrogen with ThinkingLevel.LOW and separates systemInstruction from hostile prospect SMS', async () => {
    const calls: any[] = [];
    const hostileReply =
      'All of my business is word of mouth. I don’t need a website, and I’m not going to give you any money so bug off';

    const result = await generateAiSmsReply(
      {
        replyText: hostileReply,
        lead: {
          business_name: 'Rowan Alterations',
          city: 'Portland',
          niche: 'Alterations',
          recommended_service: 'Website Development',
        },
        conversationHistory: [
          { direction: 'OUTBOUND', content: 'Hi, is this Rowan Alterations?' },
          { direction: 'INBOUND', content: 'Yes it is, how can I help you?' },
          { direction: 'INBOUND', content: hostileReply },
        ],
      },
      {
        retryDelayMs: 5,
        invoker: async (params) => {
          calls.push(params);
          return {
            text: '"Totally understand, appreciate your honesty! Wishing Rowan Alterations all the best — feel free to reach out anytime."',
          };
        },
      }
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0].model, 'gemini-4-hydrogen');
    assert.equal(calls[0].config?.thinkingConfig?.thinkingLevel, ThinkingLevel.LOW);
    assert.ok(String(calls[0].config?.systemInstruction || '').includes('Sophia'));
    assert.ok(String(calls[0].contents || '').includes(hostileReply));
    assert.equal(
      result.suggested_response,
      'Totally understand, appreciate your honesty! Wishing Rowan Alterations all the best — feel free to reach out anytime.'
    );
    assert.equal(result.model, 'gemini-4-hydrogen');
  });

  await t.test('retries transient 429 rate-limit error and falls back to gemini-3.1-flash-lite instead of failing immediately', async () => {
    const attemptedModels: string[] = [];

    const result = await generateAiSmsReply(
      {
        replyText: 'How much does a website cost?',
        lead: { business_name: 'Acme Plumbing' },
      },
      {
        retryDelayMs: 5,
        invoker: async (params) => {
          attemptedModels.push(params.model);
          if (params.model === 'gemini-4-hydrogen') {
            const err: any = new Error('429 RESOURCE_EXHAUSTED: quota exceeded');
            err.status = 429;
            throw err;
          }
          return {
            text: 'Sophia: Usually a one-time starter site is very affordable. Want me to text the demo link?',
          };
        },
      }
    );

    assert.deepEqual(attemptedModels, [
      'gemini-4-hydrogen',
      'gemini-4-hydrogen',
      'gemini-3.1-flash-lite',
    ]);
    assert.equal(result.model, 'gemini-3.1-flash-lite');
    assert.equal(
      result.suggested_response,
      'Usually a one-time starter site is very affordable. Want me to text the demo link?'
    );
  });

  await t.test('immediately falls back on 404 NOT_FOUND and recovers on 503 overload', async () => {
    const attemptedModels: string[] = [];

    const result = await generateAiSmsReply(
      {
        replyText: 'Yes, send it over',
        lead: { business_name: 'Summit Roofing' },
      },
      {
        retryDelayMs: 5,
        invoker: async (params) => {
          attemptedModels.push(params.model);
          if (params.model === 'gemini-4-hydrogen') {
            const err: any = new Error('Model gemini-4-hydrogen NOT_FOUND');
            err.status = 404;
            throw err;
          }
          if (params.model === 'gemini-3.1-flash-lite' && attemptedModels.filter((m) => m === 'gemini-3.1-flash-lite').length === 1) {
            const err: any = new Error('503 Service Unavailable');
            err.status = 503;
            throw err;
          }
          return {
            text: 'Awesome! Just sent the demo link over — let me know what you think.',
          };
        },
      }
    );

    assert.deepEqual(attemptedModels, [
      'gemini-4-hydrogen',
      'gemini-3.1-flash-lite',
      'gemini-3.1-flash-lite',
    ]);
    assert.equal(result.model, 'gemini-3.1-flash-lite');
    assert.equal(result.suggested_response, 'Awesome! Just sent the demo link over — let me know what you think.');
  });

  await t.test('extracts non-thought parts when response.text is empty and falls back if model returns blank output', async () => {
    const result = await generateAiSmsReply(
      {
        replyText: 'Who is this?',
        lead: { business_name: 'Peak Electric' },
      },
      {
        retryDelayMs: 5,
        invoker: async (params) => {
          if (params.model === 'gemini-4-hydrogen') {
            return {
              text: '',
              candidates: [
                {
                  finishReason: 'SAFETY',
                  content: { parts: [{ thought: true, text: 'internal reasoning' }] },
                },
              ],
            };
          }
          return {
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    { thought: true, text: 'ignore thought text' },
                    { text: 'Hi! This is Sophia from Marketing Charm Agency — how do customers usually request a quote from Peak Electric?' },
                  ],
                },
              },
            ],
          };
        },
      }
    );

    assert.equal(result.model, 'gemini-3.1-flash-lite');
    assert.equal(
      result.suggested_response,
      'Hi! This is Sophia from Marketing Charm Agency — how do customers usually request a quote from Peak Electric?'
    );
  });

  await t.test('fails fast with 403 on API key / permission error without useless model cycling', async () => {
    const attemptedModels: string[] = [];

    await assert.rejects(
      () =>
        generateAiSmsReply(
          { replyText: 'Hello?' },
          {
            retryDelayMs: 5,
            invoker: async (params) => {
              attemptedModels.push(params.model);
              const err: any = new Error('PERMISSION_DENIED: API key not valid');
              err.status = 403;
              throw err;
            },
          }
        ),
      (err: unknown) => {
        assert.ok(err instanceof AiSmsReplyError);
        assert.equal(err.statusCode, 403);
        assert.match(err.message, /Settings > Secrets/i);
        return true;
      }
    );

    assert.deepEqual(attemptedModels, ['gemini-4-hydrogen']);
  });

  await t.test('preserves multi-line SMS history cleanly in prompt builder', () => {
    const { contents } = buildSmsReplyPrompts({
      replyText: 'Line 1\nLine 2',
      lead: { business_name: 'Alpha: Plumbing & Heating', city: 'Eugene' },
      conversationHistory: [
        { direction: 'OUTBOUND', content: 'Hi team!' },
        { direction: 'INBOUND', content: 'Line A\n10:30 AM works' },
      ],
    });

    assert.ok(contents.includes('Sophia (us): Hi team!'));
    assert.ok(contents.includes('Alpha: Plumbing & Heating: Line A\n10:30 AM works'));
    assert.ok(contents.includes('Line 1\nLine 2'));
  });

  await t.test('HTTP POST /api/ai/analyze-sms-reply returns 400 when replyText is missing and 500 when no API key is set', async () => {
    const savedKeys = {
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
      GEMINI_API: process.env.GEMINI_API,
      GOOGLE_API_KEY: process.env.GOOGLE_API_KEY,
      GOOGLE_GENERATIVE_AI_KEY: process.env.GOOGLE_GENERATIVE_AI_KEY,
      AI_STUDIO_API_KEY: process.env.AI_STUDIO_API_KEY,
      GEMINI_KEY: process.env.GEMINI_KEY,
    };

    delete process.env.GEMINI_API_KEY;
    delete process.env.GEMINI_API;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GOOGLE_GENERATIVE_AI_KEY;
    delete process.env.AI_STUDIO_API_KEY;
    delete process.env.GEMINI_KEY;

    __resetInMemorySmsTestState();
    const auth = setupTestAuth();

    const app = express();
    app.use(express.json());
    app.use('/api', databaseRoutes);
    const server = app.listen(0);

    try {
      const { port } = server.address() as AddressInfo;
      const baseUrl = `http://127.0.0.1:${port}`;

      const missingTextRes = await fetch(`${baseUrl}/api/ai/analyze-sms-reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
        body: JSON.stringify({}),
      });
      assert.equal(missingTextRes.status, 400);

      const missingKeyRes = await fetch(`${baseUrl}/api/ai/analyze-sms-reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...auth.authHeaders },
        body: JSON.stringify({ replyText: 'Hello' }),
      });
      assert.equal(missingKeyRes.status, 500);
      const missingKeyBody = await missingKeyRes.json();
      assert.match(missingKeyBody.error, /Gemini API key is not configured/i);
    } finally {
      auth.cleanup();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      for (const [k, v] of Object.entries(savedKeys)) {
        if (v !== undefined) process.env[k] = v;
        else delete process.env[k];
      }
    }
  });

  await t.test('reads full >12 message chat above, excludes failed outbound attempts, and enforces single-SMS reply instructions', () => {
    const history = [
      { direction: 'OUTBOUND', content: 'Opening message #1: We already noticed your website oakridgeplumbing.com' },
      { direction: 'INBOUND', content: 'Yes, we built oakridgeplumbing.com last year' },
      { direction: 'OUTBOUND', content: 'Undelivered error draft that failed to send', status: 'FAILED' },
      ...Array.from({ length: 14 }, (_, idx) => ({
        direction: idx % 2 === 0 ? 'OUTBOUND' : 'INBOUND',
        content: `Turn message #${idx + 3}`,
      })),
      { direction: 'INBOUND', content: 'Sounds good, Tuesday afternoon works' },
    ];

    const { systemInstruction, contents } = buildSmsReplyPrompts({
      replyText: 'Sounds good, Tuesday afternoon works',
      lead: { business_name: 'Oakridge Plumbing', city: 'Bend' },
      conversationHistory: history,
    });

    assert.match(systemInstruction, /read the ENTIRE chronological chat history/i);
    assert.match(systemInstruction, /Write ONE single short/i);
    assert.ok(contents.includes('Opening message #1: We already noticed your website oakridgeplumbing.com'));
    assert.ok(contents.includes('Yes, we built oakridgeplumbing.com last year'));
    assert.ok(contents.includes('Turn message #16'));
    assert.ok(contents.includes('Sounds good, Tuesday afternoon works'));
    assert.equal(contents.includes('Undelivered error draft that failed to send'), false);
  });

  await t.test('fails over immediately on timeout without retrying the slow timed-out model', async () => {
    const attemptedModels: string[] = [];

    const result = await generateAiSmsReply(
      {
        replyText: 'Sounds good, when can we talk?',
        lead: { business_name: 'Cascade Heating' },
      },
      {
        retryDelayMs: 5,
        candidateModels: [
          { model: 'gemini-4-hydrogen', thinkingLevel: ThinkingLevel.LOW, timeoutMs: 25 },
          { model: 'gemini-3.1-flash-lite', timeoutMs: 200 },
        ],
        invoker: async (params) => {
          attemptedModels.push(params.model);
          if (params.model === 'gemini-4-hydrogen') {
            await new Promise((resolve) => setTimeout(resolve, 80));
            return { text: 'Too slow' };
          }
          return { text: 'Does tomorrow around 10am work for a quick 5-minute call?' };
        },
      }
    );

    assert.deepEqual(attemptedModels, ['gemini-4-hydrogen', 'gemini-3.1-flash-lite']);
    assert.equal(result.model, 'gemini-3.1-flash-lite');
    assert.equal(
      result.suggested_response,
      'Does tomorrow around 10am work for a quick 5-minute call?'
    );
  });
});
