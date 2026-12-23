/**
 * `/api/account/stack` (AECI-2216, `docs/MY_STACK_SPEC.md` §3 to §6, §16 A) against the
 * in-memory D1 harness. The handlers are mounted on their real paths behind a stub that
 * stands in for `requireAuth()`. The switch, the guard order and the limiter are pinned
 * on the real Worker in `my-stack.registration.spec.ts`.
 *
 * The §16 A tests: no route takes a profile id from the request, and no audit row holds
 * a product id, a group id or a label. The rest pins the caps, the shapes, the download
 * and the no-op rule.
 */

import { STACK_MAX_GROUPS, STACK_MAX_ITEMS, type MyStackResponse } from '@aeci/shared';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  auditLog,
  productVendors,
  products,
  profiles,
  stackGroups,
  stackItems,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import { isStackLimitAbort, stackGroupDuplicateSentinel } from '../lib/my-stack';
import { logBatchToPosthog } from '../posthog';
import { makeTestDb, type TestDb } from '../test/d1';
import { fakeExecutionContext, TEST_ENV } from '../test/helpers';
import {
  createAddStackItemHandler,
  createCreateStackGroupHandler,
  createDeleteMyStackHandler,
  createDeleteStackGroupHandler,
  createExportMyStackHandler,
  createGetMyStackHandler,
  createMarkStackNoticeSeenHandler,
  createMoveStackItemHandler,
  createRemoveStackItemHandler,
  createRenameStackGroupHandler,
  createReorderStackGroupsHandler,
  createUpdateStackSettingsHandler,
  STACK_UNFORWARDED_ACTIONS,
} from './my-stack';
import { runBatch } from '../db/batch';

vi.mock('../posthog', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../posthog')>()),
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
}));

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ME = u(900);
const OTHER = u(901);
const P1 = u(1);
const P2 = u(2);
const HIDDEN = u(3);
const LABEL = 'Preconstruction tools';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(profiles).values([{ id: ME }, { id: OTHER }]);
  await t.db.insert(products).values([
    { id: P1, slug: 'bluebeam', name: 'bluebeam Revu', promotionStatus: 'promoted' },
    { id: P2, slug: 'autocad', name: 'AutoCAD', promotionStatus: 'promoted' },
    {
      id: HIDDEN,
      slug: 'gone',
      name: 'Gone Tool',
      promotionStatus: 'promoted',
      hiddenAt: '2026-12-01T00:00:00.000Z',
    },
  ]);
});
afterEach(() => t.dispose());

function app(userId = ME) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', {
      userId,
      email: 'me@example.com',
      role: 'reviewer',
      vendorId: null,
      entitlementTier: 'unclaimed',
      entitlement: null,
    });
    await next();
  });
  const f = t.factory;
  a.get('/api/account/stack', createGetMyStackHandler(f) as never);
  a.get(
    '/api/account/stack/export',
    createExportMyStackHandler(f, () => new Date('2026-12-09T12:00:00.000Z')) as never,
  );
  a.delete('/api/account/stack', createDeleteMyStackHandler(f) as never);
  a.post('/api/account/stack/items', createAddStackItemHandler(f) as never);
  a.patch('/api/account/stack/items/:itemId', createMoveStackItemHandler(f) as never);
  a.delete('/api/account/stack/items/:itemId', createRemoveStackItemHandler(f) as never);
  a.post('/api/account/stack/groups', createCreateStackGroupHandler(f) as never);
  a.put('/api/account/stack/groups/order', createReorderStackGroupsHandler(f) as never);
  a.patch('/api/account/stack/groups/:groupId', createRenameStackGroupHandler(f) as never);
  a.delete('/api/account/stack/groups/:groupId', createDeleteStackGroupHandler(f) as never);
  a.post('/api/account/stack/notice-seen', createMarkStackNoticeSeenHandler(f) as never);
  a.patch('/api/account/stack/settings', createUpdateStackSettingsHandler(f) as never);
  return a;
}

async function call(method: string, path: string, body?: unknown, userId = ME): Promise<Response> {
  return app(userId).request(
    path,
    {
      method,
      ...(body !== undefined
        ? { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }
        : {}),
    },
    TEST_ENV,
    fakeExecutionContext(),
  );
}

async function stackOf(res: Response): Promise<MyStackResponse> {
  return (await res.json()) as MyStackResponse;
}

async function addGroup(label = LABEL, userId = ME): Promise<string> {
  const res = await call('POST', '/api/account/stack/groups', { label }, userId);
  expect(res.status).toBe(201);
  const stack = await stackOf(res);
  return stack.groups.find((g) => g.label === label.trim())!.id;
}

async function addItem(productId: string, groupId: string | null = null, userId = ME) {
  return call(
    'POST',
    '/api/account/stack/items',
    { product_id: productId, group_id: groupId },
    userId,
  );
}

describe('GET /api/account/stack', () => {
  it('reads an empty list with the caps and the switch', async () => {
    const res = await call('GET', '/api/account/stack');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await stackOf(res)).toEqual({
      items: [],
      groups: [],
      settings: { excluded_from_totals: false, notice_seen_at: null },
      limits: { max_items: 200, max_groups: 20, max_label_length: 40 },
    });
  });

  it('shows a product that left the catalog as not listed, with no link', async () => {
    await t.db.insert(stackItems).values({ id: u(50), profileId: ME, productId: HIDDEN });
    await addItem(P1);
    const stack = await stackOf(await call('GET', '/api/account/stack'));
    // compareText order: case never decides it.
    expect(stack.items.map((i) => i.product.name)).toEqual(['bluebeam Revu', 'Gone Tool']);
    expect(stack.items[1]!.product).toEqual({
      id: HIDDEN,
      name: 'Gone Tool',
      slug: null,
      logo_url: null,
      vendor_name: null,
      listed: false,
    });
    expect(stack.items[0]!.product.listed).toBe(true);
    expect(stack.items[0]!.product.slug).toBe('bluebeam');
  });

  it("names each listed product's primary vendor, and no hidden company (AECI-2501)", async () => {
    const V1 = u(70);
    const V2 = u(71);
    const V3 = u(72);
    await t.db.insert(vendors).values([
      { id: V1, slug: 'bluebeam-inc', companyName: 'Bluebeam' },
      { id: V2, slug: 'nemetschek', companyName: 'Nemetschek' },
      { id: V3, slug: 'gone-co', companyName: 'Gone Co', hiddenAt: '2026-12-01T00:00:00.000Z' },
    ]);
    await t.db.insert(productVendors).values([
      // P1 has a primary and a secondary link: the primary is named.
      { productId: P1, vendorId: V2, isPrimary: false },
      { productId: P1, vendorId: V1, isPrimary: true },
      // P2's only company is hidden: no name.
      { productId: P2, vendorId: V3, isPrimary: true },
      // A product that left the catalog names no vendor.
      { productId: HIDDEN, vendorId: V1, isPrimary: true },
    ]);
    await addItem(P1);
    await addItem(P2);
    await t.db.insert(stackItems).values({ id: u(51), profileId: ME, productId: HIDDEN });
    const stack = await stackOf(await call('GET', '/api/account/stack'));
    expect(stack.items.map((i) => [i.product.name, i.product.vendor_name])).toEqual([
      ['AutoCAD', null],
      ['bluebeam Revu', 'Bluebeam'],
      ['Gone Tool', null],
    ]);
  });

  it('sends a logo only for a claimed, listed product (AECI-2510, ADR 0059 floor 3)', async () => {
    const CLAIMED = u(73);
    const ENDED = u(74);
    const OPEN = u(75);
    const P4 = u(4);
    await t.db.insert(products).values({
      id: P4,
      slug: 'revit',
      name: 'Revit',
      promotionStatus: 'promoted',
      logoUrl: 'https://cdn.example.com/revit.png',
    });
    await t.db
      .update(products)
      .set({ logoUrl: 'https://cdn.example.com/bluebeam.png' })
      .where(eq(products.id, P1));
    await t.db
      .update(products)
      .set({ logoUrl: 'https://cdn.example.com/autocad.png' })
      .where(eq(products.id, P2));
    await t.db
      .update(products)
      .set({ logoUrl: 'https://cdn.example.com/gone.png' })
      .where(eq(products.id, HIDDEN));
    await t.db.insert(vendors).values([
      {
        id: CLAIMED,
        slug: 'claimed-co',
        companyName: 'Claimed Co',
        ownedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: ENDED,
        slug: 'ended-co',
        companyName: 'Ended Co',
        ownedAt: '2026-11-01T00:00:00.000Z',
        claimEndedAt: '2026-12-01T00:00:00.000Z',
      },
      { id: OPEN, slug: 'open-co', companyName: 'Open Co' },
    ]);
    await t.db.insert(productVendors).values([
      // P1: claimed, listed. The logo shows.
      { productId: P1, vendorId: CLAIMED, isPrimary: true },
      // P2: the claim ended. Unclaimed, so no logo.
      { productId: P2, vendorId: ENDED, isPrimary: true },
      // P4: never claimed. No logo.
      { productId: P4, vendorId: OPEN, isPrimary: true },
      // HIDDEN: claimed but no longer listed. No logo.
      { productId: HIDDEN, vendorId: CLAIMED, isPrimary: true },
    ]);
    await addItem(P1);
    await addItem(P2);
    await addItem(P4);
    await t.db.insert(stackItems).values({ id: u(52), profileId: ME, productId: HIDDEN });
    const stack = await stackOf(await call('GET', '/api/account/stack'));
    expect(stack.items.map((i) => [i.product.name, i.product.logo_url])).toEqual([
      ['AutoCAD', null],
      ['bluebeam Revu', 'https://cdn.example.com/bluebeam.png'],
      ['Gone Tool', null],
      ['Revit', null],
    ]);
  });

  it('shows a logo only where the public card would (AECI-2510)', async () => {
    const CLAIMED = u(80);
    const ENDED = u(81);
    const P_REMOVED = u(4);
    const P_CLAIMED_GONE = u(5);
    await t.db.insert(products).values([
      { id: P_REMOVED, slug: 'removed', name: 'Removed Logo', promotionStatus: 'promoted' },
      {
        id: P_CLAIMED_GONE,
        slug: 'claimed-gone',
        name: 'Zed Gone',
        promotionStatus: 'promoted',
        hiddenAt: '2026-12-01T00:00:00.000Z',
        logoUrl: 'https://logo.example/gone.png',
      },
    ]);
    // P1 is claimed. P2's claim ended, and the vendor's upload is still in the column
    // because the removal job has not run yet.
    await t.db
      .update(products)
      .set({ logoUrl: 'https://logo.example/claimed.png' })
      .where(eq(products.id, P1));
    await t.db
      .update(products)
      .set({ logoUrl: 'https://logo.example/upload.png', logoSource: 'vendor' })
      .where(eq(products.id, P2));
    await t.db.insert(vendors).values([
      { id: CLAIMED, slug: 'claimed', companyName: 'Claimed', ownedAt: '2026-11-01T00:00:00.000Z' },
      {
        id: ENDED,
        slug: 'ended',
        companyName: 'Ended',
        ownedAt: '2026-11-01T00:00:00.000Z',
        claimEndedAt: '2026-12-01T00:00:00.000Z',
      },
    ]);
    await t.db.insert(productVendors).values([
      { productId: P1, vendorId: CLAIMED, isPrimary: true },
      { productId: P2, vendorId: ENDED, isPrimary: true },
      // A claimed product whose logo was removed: the column is empty.
      { productId: P_REMOVED, vendorId: CLAIMED, isPrimary: true },
      // A claimed product that left the catalog: no link, so no logo either.
      { productId: P_CLAIMED_GONE, vendorId: CLAIMED, isPrimary: true },
    ]);
    await addItem(P1);
    await addItem(P2);
    await addItem(P_REMOVED);
    await t.db.insert(stackItems).values({ id: u(52), profileId: ME, productId: P_CLAIMED_GONE });

    const stack = await stackOf(await call('GET', '/api/account/stack'));
    expect(stack.items.map((i) => [i.product.name, i.product.logo_url])).toEqual([
      ['AutoCAD', null],
      ['bluebeam Revu', 'https://logo.example/claimed.png'],
      ['Removed Logo', null],
      ['Zed Gone', null],
    ]);
  });

  it('hides the stored logo of a product no vendor ever claimed (AECI-2510)', async () => {
    await t.db
      .update(products)
      .set({ logoUrl: 'https://logo.example/sourced.png' })
      .where(eq(products.id, P1));
    await t.db.insert(vendors).values({ id: u(83), slug: 'seeded', companyName: 'Seeded' });
    await t.db.insert(productVendors).values({ productId: P1, vendorId: u(83), isPrimary: true });
    await addItem(P1);
    const res = await call('GET', '/api/account/stack');
    const text = await res.text();
    expect(text).not.toContain('sourced.png');
    expect((JSON.parse(text) as MyStackResponse).items[0]!.product.logo_url).toBeNull();
  });

  it("never shows another account's list", async () => {
    const theirs = await addGroup('Theirs', OTHER);
    await addItem(P1, theirs, OTHER);
    const stack = await stackOf(await call('GET', '/api/account/stack'));
    expect(stack.items).toEqual([]);
    expect(stack.groups).toEqual([]);
  });
});

describe('items', () => {
  it('adds a product, then answers a repeat save with 200 and writes nothing', async () => {
    const first = await addItem(P1);
    expect(first.status).toBe(201);
    expect(first.headers.get('Cache-Control')).toBe('private, no-store');
    const again = await addItem(P1);
    expect(again.status).toBe(200);
    expect(await t.db.select().from(stackItems)).toHaveLength(1);
    expect(
      (await t.db.select().from(auditLog)).filter((r) => r.action === 'stack.item_added'),
    ).toHaveLength(1);
  });

  it('refuses a product that is not listed, or not in the catalog', async () => {
    for (const product_id of [HIDDEN, u(99)]) {
      const res = await call('POST', '/api/account/stack/items', { product_id });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: { code: string; field?: string } };
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect(body.error.field).toBe('product_id');
    }
    expect(await t.db.select().from(stackItems)).toEqual([]);
  });

  it("answers 404 for a group that is another account's, or deleted (AECI-2551)", async () => {
    const theirs = await addGroup('Theirs', OTHER);
    const res = await addItem(P1, theirs);
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; field?: string } };
    expect(body.error).toMatchObject({ code: 'NOT_FOUND', field: 'group_id' });
    expect(await t.db.select().from(stackItems).where(eq(stackItems.profileId, ME))).toEqual([]);

    // A group another tab deleted gives the same answer as one never ours.
    const mine = await addGroup('Mine');
    expect((await call('DELETE', `/api/account/stack/groups/${mine}`)).status).toBe(200);
    expect((await addItem(P1, mine)).status).toBe(404);
  });

  it('answers 404 NOT_FOUND for a move into a group another tab deleted (AECI-2551)', async () => {
    const a = await addGroup('A');
    const b = await addGroup('B');
    const inA = (await stackOf(await addItem(P1, a))).items[0]!.id;
    expect((await call('DELETE', `/api/account/stack/groups/${b}`)).status).toBe(200);
    const auditBefore = (await t.db.select().from(auditLog)).length;
    const res = await call('PATCH', `/api/account/stack/items/${inA}`, { group_id: b });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; field?: string } };
    expect(body.error).toMatchObject({ code: 'NOT_FOUND', field: 'group_id' });
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    // Nothing moved, nothing audited.
    expect((await t.db.select().from(stackItems)).map((i) => i.groupId)).toEqual([a]);
    expect(await t.db.select().from(auditLog)).toHaveLength(auditBefore);
  });

  it('treats a product that is not promoted but still on its public page as listed (AECI-2551)', async () => {
    // The public product page shows any row that is not hidden. Promote resets
    // `promotion_status`, so the stack follows the page, not that column.
    const RETRACTED = u(4);
    await t.db
      .insert(products)
      .values({ id: RETRACTED, slug: 'odd', name: 'Odd Tool', promotionStatus: 'retracted' });
    expect((await addItem(RETRACTED)).status).toBe(201);
    const stack = await stackOf(await call('GET', '/api/account/stack'));
    const item = stack.items.find((i) => i.product.id === RETRACTED)!;
    expect(item.product).toMatchObject({ listed: true, slug: 'odd' });
    // A hidden product is still "No longer listed".
    await t.db.insert(stackItems).values({ id: u(52), profileId: ME, productId: HIDDEN });
    const again = await stackOf(await call('GET', '/api/account/stack'));
    expect(again.items.find((i) => i.product.id === HIDDEN)!.product.listed).toBe(false);
  });

  it('holds one product in several groups and once in no group', async () => {
    const a = await addGroup('A');
    const b = await addGroup('B');
    expect((await addItem(P1, a)).status).toBe(201);
    expect((await addItem(P1, b)).status).toBe(201);
    expect((await addItem(P1, null)).status).toBe(201);
    expect((await addItem(P1, null)).status).toBe(200);
    expect(await t.db.select().from(stackItems)).toHaveLength(3);
  });

  it('removes an item, and 404s an item that is not the caller’s', async () => {
    const added = await stackOf(await addItem(P1));
    const itemId = added.items[0]!.id;
    expect(
      (await call('DELETE', `/api/account/stack/items/${itemId}`, undefined, OTHER)).status,
    ).toBe(404);
    const res = await call('DELETE', `/api/account/stack/items/${itemId}`);
    expect(res.status).toBe(200);
    expect((await stackOf(res)).items).toEqual([]);
    expect((await call('DELETE', `/api/account/stack/items/${itemId}`)).status).toBe(404);
  });

  it('moves an item between groups, and merges into a group that already holds it', async () => {
    const a = await addGroup('A');
    const b = await addGroup('B');
    const inA = (await stackOf(await addItem(P1, a))).items[0]!.id;
    let res = await call('PATCH', `/api/account/stack/items/${inA}`, { group_id: b });
    expect(res.status).toBe(200);
    expect((await stackOf(res)).items.map((i) => i.group_id)).toEqual([b]);

    // Now P1 sits in B and in no group. Moving the no-group row into B merges.
    const loose = (await stackOf(await addItem(P1, null))).items.find(
      (i) => i.group_id === null,
    )!.id;
    res = await call('PATCH', `/api/account/stack/items/${loose}`, { group_id: b });
    expect(res.status).toBe(200);
    expect((await stackOf(res)).items.map((i) => i.group_id)).toEqual([b]);
    expect(
      (await t.db.select().from(auditLog)).filter((r) => r.action === 'stack.item_moved'),
    ).toHaveLength(2);
  });

  it('answers 422 STACK_LIMIT past 200 items, and writes nothing', async () => {
    const many = Array.from({ length: STACK_MAX_ITEMS }, (_, i) => u(1000 + i));
    await t.db
      .insert(products)
      .values(
        many.map((id, i) => ({ id, slug: `p${i}`, name: `P${i}`, promotionStatus: 'promoted' })),
      );
    const groupRows = Array.from({ length: 1 }, () => ({
      id: u(80),
      profileId: ME,
      label: 'G',
      position: 0,
    }));
    await t.db.insert(stackGroups).values(groupRows);
    // Insert in chunks: D1 caps bound parameters.
    for (let i = 0; i < many.length; i += 20) {
      await t.db
        .insert(stackItems)
        .values(many.slice(i, i + 20).map((productId) => ({ profileId: ME, productId })));
    }
    const res = await addItem(P1);
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { code: string; details: unknown } };
    expect(body.error.code).toBe('STACK_LIMIT');
    expect(body.error.details).toEqual({ limit: 'items', max: 200 });
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(await t.db.select().from(stackItems)).toHaveLength(STACK_MAX_ITEMS);
    expect(await t.db.select().from(auditLog)).toEqual([]);
  });
});

describe('groups', () => {
  it('refuses a label with no visible character, on create and rename (AECI-2551)', async () => {
    const a = await addGroup('A');
    for (const label of ['\u200b', ' \u200b\u200d ', '\ufeff', '\u2060\u00ad', '\u3164']) {
      const created = await call('POST', '/api/account/stack/groups', { label });
      expect(created.status).toBe(400);
      const body = (await created.json()) as { error: { code: string } };
      expect(body.error.code).toBe('VALIDATION_FAILED');
      expect((await call('PATCH', `/api/account/stack/groups/${a}`, { label })).status).toBe(400);
    }
    expect((await t.db.select().from(stackGroups)).map((g) => g.label)).toEqual(['A']);
  });

  it('stores a label in NFC, so the decomposed spelling is the same name (AECI-2551)', async () => {
    const res = await call('POST', '/api/account/stack/groups', { label: 'Re\u0301sume\u0301' });
    expect(res.status).toBe(201);
    expect((await stackOf(res)).groups.map((g) => g.label)).toEqual(['R\u00e9sum\u00e9']);
    const dup = await call('POST', '/api/account/stack/groups', { label: 'R\u00e9sum\u00e9' });
    expect(dup.status).toBe(409);
  });

  it('trims a label and refuses an empty, long or control-character one', async () => {
    const res = await call('POST', '/api/account/stack/groups', { label: '  Field tools  ' });
    expect(res.status).toBe(201);
    expect((await stackOf(res)).groups.map((g) => g.label)).toEqual(['Field tools']);
    for (const label of ['   ', 'x'.repeat(41), 'a\nb']) {
      const bad = await call('POST', '/api/account/stack/groups', { label });
      expect(bad.status).toBe(400);
    }
    // 40 characters is fine, counted in code points.
    expect(
      (await call('POST', '/api/account/stack/groups', { label: '🧰'.repeat(40) })).status,
    ).toBe(201);
  });

  it('answers 422 STACK_LIMIT past 20 groups', async () => {
    await t.db.insert(stackGroups).values(
      Array.from({ length: STACK_MAX_GROUPS }, (_, i) => ({
        profileId: ME,
        label: `G${i}`,
        position: i,
      })),
    );
    const res = await call('POST', '/api/account/stack/groups', { label: 'One more' });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { error: { code: string; details: unknown } };
    expect(body.error.code).toBe('STACK_LIMIT');
    expect(body.error.details).toEqual({ limit: 'groups', max: 20 });
    expect(await t.db.select().from(stackGroups)).toHaveLength(STACK_MAX_GROUPS);
  });

  it('appends, renames and reorders', async () => {
    const a = await addGroup('A');
    const b = await addGroup('B');
    let stack = await stackOf(await call('GET', '/api/account/stack'));
    expect(stack.groups.map((g) => [g.label, g.position])).toEqual([
      ['A', 0],
      ['B', 1],
    ]);
    const renamed = await call('PATCH', `/api/account/stack/groups/${a}`, { label: 'Estimating' });
    expect(renamed.status).toBe(200);
    const reordered = await call('PUT', '/api/account/stack/groups/order', { group_ids: [b, a] });
    expect(reordered.status).toBe(200);
    stack = await stackOf(reordered);
    expect(stack.groups.map((g) => g.label)).toEqual(['B', 'Estimating']);
    // A list that is not exactly the account's groups is refused.
    expect((await call('PUT', '/api/account/stack/groups/order', { group_ids: [a] })).status).toBe(
      400,
    );
    expect(
      (await call('PUT', '/api/account/stack/groups/order', { group_ids: [a, a] })).status,
    ).toBe(400);
    // Another account cannot rename it.
    expect(
      (await call('PATCH', `/api/account/stack/groups/${a}`, { label: 'x' }, OTHER)).status,
    ).toBe(404);
  });

  it('refuses a duplicate label on create, ignoring case and spaces (AECI-2501)', async () => {
    await addGroup('Field tools');
    const auditBefore = (await t.db.select().from(auditLog)).length;
    for (const label of ['field TOOLS', '  Field tools  ']) {
      const res = await call('POST', '/api/account/stack/groups', { label });
      expect(res.status).toBe(409);
      const body = (await res.json()) as { error: { code: string; field?: string } };
      expect(body.error.code).toBe('STACK_GROUP_DUPLICATE');
      expect(body.error.field).toBe('label');
      // The answer carries no label (§5).
      expect(JSON.stringify(body)).not.toMatch(/field tools/i);
    }
    expect(await t.db.select().from(stackGroups)).toHaveLength(1);
    expect(await t.db.select().from(auditLog)).toHaveLength(auditBefore);
    // Another account may use the same name.
    expect(
      (await call('POST', '/api/account/stack/groups', { label: 'Field tools' }, OTHER)).status,
    ).toBe(201);
  });

  it('refuses a rename to another group’s name, but allows a case change of its own', async () => {
    const a = await addGroup('Field tools');
    const b = await addGroup('Estimating');
    const dup = await call('PATCH', `/api/account/stack/groups/${b}`, { label: 'FIELD tools' });
    expect(dup.status).toBe(409);
    expect(((await dup.json()) as { error: { code: string } }).error.code).toBe(
      'STACK_GROUP_DUPLICATE',
    );
    const own = await call('PATCH', `/api/account/stack/groups/${a}`, { label: 'Field Tools' });
    expect(own.status).toBe(200);
    expect((await stackOf(own)).groups.map((g) => g.label)).toEqual(['Field Tools', 'Estimating']);
    expect(
      (await t.db.select().from(auditLog)).filter((r) => r.action === 'stack.group_renamed'),
    ).toHaveLength(1);
  });

  it('the duplicate sentinel rolls back a batch that a racing write would duplicate', async () => {
    // A racing create already landed "Field tools" after this request's own read.
    await t.db.insert(stackGroups).values({ profileId: ME, label: 'Field tools', position: 0 });
    const { db } = t.factory(TEST_ENV);
    await expect(
      runBatch(db, [
        db.insert(stackGroups).values({ profileId: ME, label: 'field tools', position: 1 }),
        stackGroupDuplicateSentinel(db, ME, 'field tools'),
      ] as never),
    ).rejects.toSatisfy(isStackLimitAbort);
    expect(await t.db.select().from(stackGroups)).toHaveLength(1);
    // A different name passes the same sentinel.
    await runBatch(db, [
      db.insert(stackGroups).values({ profileId: ME, label: 'Estimating', position: 1 }),
      stackGroupDuplicateSentinel(db, ME, 'Estimating'),
    ] as never);
    expect(await t.db.select().from(stackGroups)).toHaveLength(2);
  });

  it('deletes a group and keeps its products in no group, without doubling', async () => {
    const a = await addGroup('A');
    await addItem(P1, a);
    await addItem(P2, a);
    await addItem(P2, null);
    const res = await call('DELETE', `/api/account/stack/groups/${a}`);
    expect(res.status).toBe(200);
    const stack = await stackOf(res);
    expect(stack.groups).toEqual([]);
    expect(stack.items.map((i) => [i.product.id, i.group_id])).toEqual([
      [P2, null],
      [P1, null],
    ]);
  });
});

describe('the whole list, the notice and the switch', () => {
  it('deletes every item and group of the caller only', async () => {
    const mine = await addGroup('Mine');
    await addItem(P1, mine);
    const theirs = await addGroup('Theirs', OTHER);
    await addItem(P1, theirs, OTHER);

    const res = await call('DELETE', '/api/account/stack');
    expect(res.status).toBe(200);
    expect((await stackOf(res)).items).toEqual([]);
    expect((await t.db.select().from(stackItems)).map((r) => r.profileId)).toEqual([OTHER]);
    expect((await t.db.select().from(stackGroups)).map((r) => r.profileId)).toEqual([OTHER]);
    const [row] = (await t.db.select().from(auditLog)).filter((r) => r.action === 'stack.deleted');
    expect(row).toMatchObject({
      entityType: 'profile',
      entityId: ME,
      metadata: { source: 'account', counts: { items: 1, groups: 1 } },
    });
    // An empty list writes nothing more.
    const before = (await t.db.select().from(auditLog)).length;
    expect((await call('DELETE', '/api/account/stack')).status).toBe(200);
    expect(await t.db.select().from(auditLog)).toHaveLength(before);
  });

  it('stamps the notice once', async () => {
    const first = await stackOf(await call('POST', '/api/account/stack/notice-seen'));
    expect(first.settings.notice_seen_at).not.toBeNull();
    const second = await stackOf(await call('POST', '/api/account/stack/notice-seen'));
    expect(second.settings.notice_seen_at).toBe(first.settings.notice_seen_at);
    expect(
      (await t.db.select().from(auditLog)).filter((r) => r.action === 'stack.notice_seen'),
    ).toHaveLength(1);
  });

  it('sets the totals switch and audits the change only', async () => {
    const on = await call('PATCH', '/api/account/stack/settings', { excluded_from_totals: true });
    expect((await stackOf(on)).settings.excluded_from_totals).toBe(true);
    await call('PATCH', '/api/account/stack/settings', { excluded_from_totals: true });
    const [p] = await t.db.select().from(profiles).where(eq(profiles.id, ME));
    expect(p!.stackExcludedFromTotals).toBe(true);
    const rows = (await t.db.select().from(auditLog)).filter(
      (r) => r.action === 'stack.totals_switch_changed',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.beforeState).toEqual({ excluded_from_totals: false });
    expect(rows[0]!.afterState).toEqual({ excluded_from_totals: true });
  });
});

describe('Download my stack (§4.7)', () => {
  it('returns JSON with the group labels, as an attachment', async () => {
    const g = await addGroup(LABEL);
    await addItem(P1, g);
    const res = await call('GET', '/api/account/stack/export');
    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('Content-Disposition')).toBe(
      'attachment; filename="my-stack-2026-12-09.json"',
    );
    expect(await res.json()).toEqual({
      exported_at: '2026-12-09T12:00:00.000Z',
      items: [
        {
          product_name: 'bluebeam Revu',
          product_slug: 'bluebeam',
          listed: true,
          group: LABEL,
          added_at: expect.any(String),
        },
      ],
      groups: [{ label: LABEL, position: 0 }],
      settings: { excluded_from_totals: false, notice_seen_at: null },
    });
  });

  it('returns CSV, with a formula-looking label guarded', async () => {
    const g = await addGroup('=HYPERLINK("x")');
    await addItem(P1, g);
    const res = await call('GET', '/api/account/stack/export?format=csv');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    // A UTF-8 byte-order mark first (AECI-2551), so Excel on Windows reads it as UTF-8.
    // `Response.text()` strips a leading BOM, so read the bytes.
    const bytes = new Uint8Array(await res.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
    expect(text.startsWith('\uFEFFproduct_name,')).toBe(true);
    const [header, row] = text.slice(1).split('\r\n');
    expect(header).toBe('product_name,product_slug,listed,group,added_at');
    expect(row).toContain(`bluebeam Revu,bluebeam,true,"'=HYPERLINK(""x"")"`);
  });

  it('keeps a non-Latin name intact in the CSV (AECI-2551)', async () => {
    const g = await addGroup('現場ツール');
    await addItem(P1, g);
    const res = await call('GET', '/api/account/stack/export?format=csv');
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await res.arrayBuffer());
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text).toContain('現場ツール');
  });

  it('refuses an unknown format', async () => {
    expect((await call('GET', '/api/account/stack/export?format=xml')).status).toBe(400);
  });
});

describe('§16 A: the owner comes only from the session', () => {
  it('refuses a profile id in any body, and never writes to that profile', async () => {
    const g = await addGroup('A');
    const item = (await stackOf(await addItem(P2, g))).items[0]!.id;
    const writes: Array<[string, string, Record<string, unknown>]> = [
      ['POST', '/api/account/stack/items', { product_id: P1 }],
      ['PATCH', `/api/account/stack/items/${item}`, { group_id: null }],
      ['POST', '/api/account/stack/groups', { label: 'X' }],
      ['PATCH', `/api/account/stack/groups/${g}`, { label: 'Y' }],
      ['PUT', '/api/account/stack/groups/order', { group_ids: [g] }],
      ['PATCH', '/api/account/stack/settings', { excluded_from_totals: true }],
    ];
    for (const [method, path, body] of writes) {
      for (const key of ['profile_id', 'profileId', 'user_id', 'owner_id']) {
        const res = await call(method, path, { ...body, [key]: OTHER });
        expect(res.status, `${method} ${path} with ${key}`).toBe(400);
      }
    }
    expect(await t.db.select().from(stackItems).where(eq(stackItems.profileId, OTHER))).toEqual([]);
    expect(await t.db.select().from(stackGroups).where(eq(stackGroups.profileId, OTHER))).toEqual(
      [],
    );
  });

  it('ignores a profile id in the query string', async () => {
    const theirs = await addGroup('Theirs', OTHER);
    await addItem(P1, theirs, OTHER);
    for (const key of ['profile_id', 'user_id']) {
      const stack = await stackOf(await call('GET', `/api/account/stack?${key}=${OTHER}`));
      expect(stack.items).toEqual([]);
      const csv = await (
        await call('GET', `/api/account/stack/export?format=csv&${key}=${OTHER}`)
      ).text();
      expect(csv).not.toContain('Theirs');
    }
  });
});

describe('§16 A: no audit row holds a product id, a group id or a label', () => {
  it('covers every write', async () => {
    const g = await addGroup(LABEL);
    const g2 = await addGroup('Second label');
    const added = await stackOf(await addItem(P1, g));
    const itemId = added.items[0]!.id;
    await call('PATCH', `/api/account/stack/items/${itemId}`, { group_id: g2 });
    await call('PATCH', `/api/account/stack/groups/${g}`, { label: 'Renamed label' });
    await call('PUT', '/api/account/stack/groups/order', { group_ids: [g2, g] });
    await call('POST', '/api/account/stack/notice-seen');
    await call('PATCH', '/api/account/stack/settings', { excluded_from_totals: true });
    await addItem(P2, null);
    await call('DELETE', `/api/account/stack/items/${itemId}`);
    await call('DELETE', `/api/account/stack/groups/${g}`);
    await call('DELETE', '/api/account/stack');

    const rows = await t.db.select().from(auditLog);
    expect(rows.map((r) => r.action).sort()).toEqual(
      [
        'stack.deleted',
        'stack.group_created',
        'stack.group_created',
        'stack.group_deleted',
        'stack.group_renamed',
        'stack.groups_reordered',
        'stack.item_added',
        'stack.item_added',
        'stack.item_moved',
        'stack.item_removed',
        'stack.notice_seen',
        'stack.totals_switch_changed',
      ].sort(),
    );
    const text = JSON.stringify(rows);
    for (const secret of [P1, P2, g, g2, itemId, LABEL, 'Second label', 'Renamed label']) {
      expect(text, secret).not.toContain(secret);
    }
    for (const row of rows) {
      expect(row.productId).toBeNull();
      expect(row.entityType).toBe('profile');
      expect(row.entityId).toBe(ME);
      expect(row.actorId).toBe(ME);
    }
  });
});

// AECI-2550 (`MY_STACK_SPEC.md` §4.4): an item write can come from the product hero, and
// the same reader's page view of that product sits beside it in PostHog. So no item
// write and no notice stamp is forwarded to PostHog Logs. The D1 row is still written
// (the §16 A test above). Every forwarded record still holds no product, group or label.
describe('AECI-2550: the PostHog Logs forward of a stack write', () => {
  const forwarded = () =>
    vi
      .mocked(logBatchToPosthog)
      .mock.calls.flatMap((call) => call[3] as { action?: string }[])
      .map((event) => event as Record<string, unknown>);

  beforeEach(() => vi.mocked(logBatchToPosthog).mockClear());

  it('forwards no item write and no notice stamp, and the rest hold no contents', async () => {
    const g = await addGroup(LABEL);
    const g2 = await addGroup('Second label');
    const added = await stackOf(await addItem(P1, g));
    const itemId = added.items[0]!.id;
    await call('PATCH', `/api/account/stack/items/${itemId}`, { group_id: g2 });
    await call('PATCH', `/api/account/stack/groups/${g}`, { label: 'Renamed label' });
    await call('PUT', '/api/account/stack/groups/order', { group_ids: [g2, g] });
    await call('POST', '/api/account/stack/notice-seen');
    await call('PATCH', '/api/account/stack/settings', { excluded_from_totals: true });
    await addItem(P2, null);
    await call('DELETE', `/api/account/stack/items/${itemId}`);
    await call('DELETE', `/api/account/stack/groups/${g}`);
    await call('DELETE', '/api/account/stack');

    const actions = forwarded().map((event) => event['action']);
    expect([...actions].sort()).toEqual(
      [
        'stack.deleted',
        'stack.group_created',
        'stack.group_created',
        'stack.group_deleted',
        'stack.group_renamed',
        'stack.groups_reordered',
        'stack.totals_switch_changed',
      ].sort(),
    );
    for (const action of STACK_UNFORWARDED_ACTIONS) expect(actions).not.toContain(action);

    const text = JSON.stringify(vi.mocked(logBatchToPosthog).mock.calls.map((c) => c[3]));
    for (const secret of [P1, P2, g, g2, itemId, LABEL, 'Second label', 'Renamed label']) {
      expect(text, secret).not.toContain(secret);
    }
    // The D1 audit row is still complete for the writes that are not forwarded.
    const rows = await t.db.select().from(auditLog);
    for (const action of STACK_UNFORWARDED_ACTIONS) {
      expect(rows.map((r) => r.action)).toContain(action);
    }
  });
});
