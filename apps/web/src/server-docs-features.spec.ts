/**
 * AECI-2661: `/sitemap.xml` and `/llms.txt` follow the tier's My stack switch, over the REAL
 * docs manifest. (`server/sitemap.spec.ts` stands the manifest in, so it cannot see this.)
 * The rendered pages are covered by `app/docs/docs-features.component.spec.ts`.
 */
import { SITEMAP_FRAGMENT_HEADERS } from '@aeci/shared';
import { describe, expect, it, vi } from 'vitest';

import { type Bindings, createApp } from './server-runtime';

const app = createApp({
  ssrRenderer: async () => {
    throw new Error('neither route renders Angular');
  },
});

async function get(path: string, env: Record<string, unknown>): Promise<string> {
  const API = {
    fetch: vi.fn(
      async () =>
        new Response('', {
          headers: { [SITEMAP_FRAGMENT_HEADERS.base]: 'https://www.aecintegrations.com' },
        }),
    ),
  };
  const ctx = { waitUntil: vi.fn(), passThroughOnException: vi.fn(), props: {}, exports: {} };
  const res = await app.fetch(
    new Request(`https://www.aecintegrations.com${path}`),
    { API, ...env } as unknown as Bindings,
    ctx as unknown as ExecutionContext,
  );
  expect(res.status).toBe(200);
  return res.text();
}

const OFF = [{}, { MY_STACK_ENABLED: 'false' }, { MY_STACK_ENABLED: 'TRUE' }];
const ON = { MY_STACK_ENABLED: 'true' };

describe('the My stack help page and the tier switch (AECI-2661)', () => {
  it.each(OFF)('leaves it out of the sitemap with env %j', async (env) => {
    const xml = await get('/sitemap.xml', env);
    expect(xml).toContain('/docs/account/your-data</loc>');
    expect(xml).not.toMatch(/my.stack/i);
  });

  it('lists it in the sitemap when the switch is on', async () => {
    expect(await get('/sitemap.xml', ON)).toContain('/docs/account/my-stack</loc>');
  });

  // `llms.txt` is a short curated file that lists no account page, so it is the same on
  // every tier. This holds a later edit to naming My stack only once every tier has it.
  it.each([...OFF, ON])('never names it in llms.txt, env %j', async (env) => {
    expect(await get('/llms.txt', env)).not.toMatch(/my.stack/i);
  });
});
