/**
 * AECI-2618 (`docs/API_CONTRACTS.md` §4.1b): the HTTP gate of the write freeze, on the REAL
 * Worker (`worker.fetch`), per route class. A frozen tier answers every write route
 * `503 WRITE_FROZEN` with `Retry-After` before its guard runs, the three webhooks included.
 * Reads pass and never read the flag. The exempt POSTs pass.
 */

import { ApiErrorCode } from '@aeci/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from './env';
import worker from './index';
import { resetWriteFreezeCacheForTests, WRITE_FREEZE_KEY } from './lib/write-freeze';
import { fakeExecutionContext } from './test/helpers';
import { WRITE_FREEZE_EXEMPT_POSTS } from './write-freeze-middleware';

function kv(value: string | null) {
  const get = vi.fn(async () => value);
  return { kv: { get } as unknown as KVNamespace, get };
}

function call(method: string, path: string, env: Partial<Env>) {
  return worker.fetch(
    new Request(`https://api${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(method === 'GET' || method === 'HEAD' ? {} : { body: '{}' }),
    }),
    { ENV: 'staging', ...env } as Env,
    fakeExecutionContext(),
  );
}

async function expectFrozen(res: Response, retryAfter: string) {
  expect(res.status).toBe(503);
  expect(res.headers.get('Retry-After')).toBe(retryAfter);
  const body = (await res.json()) as { error: { code: string }; trace_id: string };
  expect(body.error.code).toBe(ApiErrorCode.WRITE_FROZEN);
  expect(body.trace_id).toEqual(expect.any(String));
}

beforeEach(() => resetWriteFreezeCacheForTests());

describe('write freeze gate, frozen tier', () => {
  const frozen = () => kv('{"reason":"drill","retry_after_seconds":120}');

  it.each([
    ['POST', '/api/reviews'],
    ['POST', '/api/requests/claim'],
    ['PATCH', '/api/account'],
    ['PUT', '/api/account/stack/groups/order'],
    ['DELETE', '/api/account'],
    ['POST', '/api/promote'],
    ['POST', '/api/no-such-route'],
  ])('%s %s answers 503 WRITE_FROZEN with Retry-After', async (method, path) => {
    const { kv: TAXONOMY_KV } = frozen();
    await expectFrozen(await call(method, path, { TAXONOMY_KV }), '120');
  });

  it.each(['/api/webhooks/stripe', '/api/webhooks/resend', '/api/webhooks/linear'])(
    'webhook %s answers 503, so the sender retries',
    async (path) => {
      const { kv: TAXONOMY_KV } = frozen();
      await expectFrozen(await call('POST', path, { TAXONOMY_KV }), '120');
    },
  );

  it('a read passes and never reads the flag', async () => {
    const { kv: TAXONOMY_KV, get } = frozen();
    const res = await call('GET', '/api/version', { TAXONOMY_KV });
    expect(res.status).toBe(200);
    const head = await call('HEAD', '/api/version', { TAXONOMY_KV });
    expect(head.status).not.toBe(503);
    expect(get).not.toHaveBeenCalled();
  });

  it.each([...WRITE_FREEZE_EXEMPT_POSTS])(
    'exempt POST %s is not refused by the gate',
    async (path) => {
      const { kv: TAXONOMY_KV, get } = frozen();
      const res = await call('POST', path, { TAXONOMY_KV });
      expect(res.status).not.toBe(503);
      expect(get).not.toHaveBeenCalledWith(WRITE_FREEZE_KEY);
    },
  );

  it('uses the default Retry-After when the flag names none', async () => {
    const { kv: TAXONOMY_KV } = kv('frozen');
    await expectFrozen(await call('POST', '/api/webhooks/linear', { TAXONOMY_KV }), '300');
  });
});

describe('write freeze gate, tier not frozen', () => {
  it('lets a write through to its route', async () => {
    const { kv: TAXONOMY_KV, get } = kv(null);
    // Unsigned, so the Linear webhook's own check answers. Not the freeze.
    const res = await call('POST', '/api/webhooks/linear', { TAXONOMY_KV });
    expect(res.status).not.toBe(503);
    expect(get).toHaveBeenCalledWith(WRITE_FREEZE_KEY);
  });

  it('lets a write through when TAXONOMY_KV is not bound', async () => {
    const res = await call('POST', '/api/webhooks/linear', {});
    expect(res.status).not.toBe(503);
  });
});
