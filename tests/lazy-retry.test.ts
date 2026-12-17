import test from 'node:test';
import assert from 'node:assert/strict';
import { isDynamicImportError, retryDynamicImport } from '../src/utils/lazyRetry.js';

test('retryDynamicImport retries transient dynamic module fetch errors and recovers', async () => {
  let attempts = 0;
  const result = await retryDynamicImport(
    async () => {
      attempts += 1;
      if (attempts < 3) {
        throw new TypeError(
          'Failed to fetch dynamically imported module: https://example.com/src/components/SMSOutreachView.tsx'
        );
      }
      return { SMSOutreachView: () => null };
    },
    { retries: 2, delayMs: 10 }
  );

  assert.equal(attempts, 3);
  assert.equal(typeof result.SMSOutreachView, 'function');
});

test('retryDynamicImport rethrows non-module errors immediately without retrying', async () => {
  let attempts = 0;
  await assert.rejects(
    () =>
      retryDynamicImport(
        async () => {
          attempts += 1;
          throw new Error('Unexpected runtime bug');
        },
        { retries: 2, delayMs: 10 }
      ),
    /Unexpected runtime bug/
  );
  assert.equal(attempts, 1);
  assert.equal(isDynamicImportError(new TypeError('Failed to fetch dynamically imported module: x')), true);
  assert.equal(isDynamicImportError(new Error('Normal error')), false);
});
