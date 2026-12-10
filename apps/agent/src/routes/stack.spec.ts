import { describe, expect, it } from 'vitest';

import app from '../app';
import type { Env } from '../env';
import type { StackResolution } from '../lib/stack';
import { seedCatalog } from '../test/catalog-fixture';

const ENV = { TOOL_TOKEN: 'secret' } as Env;
const JSON_TYPE = { 'content-type': 'application/json' };
const AUTH = { ...JSON_TYPE, Authorization: 'Bearer secret' };

describe('POST /stack/resolve', () => {
  it('403s with no credential', async () => {
    // Guards: registration order in `src/app.ts`. The gate must run ahead of
    // this mount, as it does for the agent and `/admin`.
    const res = await app.request(
      '/stack/resolve',
      { method: 'POST', headers: JSON_TYPE, body: JSON.stringify({ names: ['Zoho'] }) },
      ENV,
    );
    expect(res.status).toBe(403);
  });

  it('resolves names with the token, and reports the unknown ones', async () => {
    const t = await seedCatalog();
    const res = await app.request(
      '/stack/resolve',
      { method: 'POST', headers: AUTH, body: JSON.stringify({ names: ['zoho', 'Procore'] }) },
      { ...ENV, DB: t.db } as unknown as Env,
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as StackResolution;
    expect(body.stack).toEqual([{ slug: 'zoho', name: 'Zoho' }]);
    expect(body.names[1]).toEqual({ input: 'Procore', status: 'unknown', candidates: [] });
    t.dispose();
  });

  it.each([
    ['not JSON', 'names: Zoho'],
    ['an empty list', JSON.stringify({ names: [] })],
    ['a missing list', JSON.stringify({})],
  ])('400s on %s', async (_label, body) => {
    const res = await app.request('/stack/resolve', { method: 'POST', headers: AUTH, body }, ENV);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBeTruthy();
  });
});
