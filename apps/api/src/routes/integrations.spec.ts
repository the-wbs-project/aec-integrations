/**
 * GET /api/integrations/:id on the Drizzle/D1 path (ADR 0016 / AECI-253), against the
 * in-memory D1 harness. The unfiltered list `GET /api/integrations` was retired by
 * AECI-2394 (ruled 2026-12-07): the bare path now falls to the Worker's `/api/*`
 * catch-all 404, pinned at the end of this file.
 */

import { IntegrationDetailSchema } from '@aeci/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { integrations, products, vendors } from '../db/schema';
import worker from '../index';
import { makeTestDb, type TestDb } from '../test/d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { createIntegrationDetailHandler } from './integrations';

vi.mock('../posthog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../posthog')>()),
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
}));

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

const detailApp = () =>
  buildAppWithHandler({
    method: 'get',
    path: '/api/integrations/:id',
    handler: createIntegrationDetailHandler(t.factory),
  });
const get = (app: ReturnType<typeof detailApp>, url: string) =>
  app.request(url, {}, TEST_ENV, fakeExecutionContext());

async function seedProducts() {
  await t.db.insert(products).values([
    { id: u(1), slug: 'procore', name: 'Procore', promotionStatus: 'promoted' },
    { id: u(2), slug: 'revizto', name: 'Revizto', promotionStatus: 'promoted' },
  ]);
}

describe('GET /api/integrations/:id', () => {
  it('hydrates detail with built_by_vendor', async () => {
    await seedProducts();
    await t.db
      .insert(vendors)
      .values({ id: u(31), slug: 'acme', companyName: 'Acme', promotionStatus: 'promoted' });
    await t.db.insert(integrations).values({
      id: u(11),
      sourceProductId: u(1),
      targetProductId: u(2),
      mechanismKind: 'native',
      builtByVendorId: u(31),
    });

    const detail = IntegrationDetailSchema.parse(
      await (await get(detailApp(), `/api/integrations/${u(11)}`)).json(),
    );
    expect(detail.built_by_vendor?.slug).toBe('acme');
    expect(detail.source.slug).toBe('procore');
  });

  it('404s a malformed (non-UUID) id without 500ing', async () => {
    expect((await get(detailApp(), '/api/integrations/not-a-uuid')).status).toBe(404);
  });
});

describe('GET /api/integrations is retired (AECI-2394)', () => {
  it.each(['/api/integrations', '/api/integrations?perPage=25', '/api/integrations/'])(
    '%s falls to the /api/* catch-all 404 on the real Worker',
    async (path) => {
      const res = await worker.fetch(
        new Request(`https://api${path}`),
        TEST_ENV,
        fakeExecutionContext(),
      );
      expect(res.status).toBe(404);
      const body = (await res.json()) as { error: { code: string; message: string } };
      expect(body.error).toMatchObject({ code: 'NOT_FOUND', message: 'API route not found' });
    },
  );
});
