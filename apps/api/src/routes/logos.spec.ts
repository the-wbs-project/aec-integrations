import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logBatchToPosthog } from '../posthog';
import {
  auditLog,
  fieldOverrides,
  products,
  productVendors,
  profiles,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { errorHandler } from '../errors';
import type { AuthzVariables } from '../lib/authz';
import { makeTestDb, type TestDb } from '../test/d1';
import { fakeExecutionContext, TEST_ENV } from '../test/helpers';
import {
  createGetLogoHandler,
  createUploadLogoHandler,
  createUpdateAdminLogoHandler,
  readLogoBody,
  LOGO_REQUEST_MAX_BYTES,
} from './logos';
import { createUpdateVendorProductHandler, createUpdateVendorProfileHandler } from './vendor';

vi.mock('../posthog', () => ({
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
  submitDistribution: vi.fn(),
  submitGauge: vi.fn(),
}));
const image = new Uint8Array(readFileSync(join(__dirname, '../test/fixtures/logos/valid.png')));
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const REASON = 'The vendor asked us to restore their brand mark.';
// AECI-1628: a held replacement names where AECi found the logo.
const SOURCE = 'https://brand.example/press-kit';
const AUTH: AuthzVariables['auth'] = {
  userId: uuid(1),
  email: 'admin@example.com',
  role: 'admin',
  vendorId: uuid(2),
  entitlementTier: 'verified',
  entitlement: { status: 'active', periodEnd: null },
};
let t: TestDb;
let objects: Map<string, Uint8Array>;
let put: ReturnType<typeof vi.fn>;
let env: Env;
function app(auth = AUTH) {
  const app = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  app.onError(errorHandler());
  app.use('*', async (c, next) => {
    c.set('auth', auth);
    await next();
  });
  app.post('/api/vendor/logo', createUploadLogoHandler('vendor'));
  app.post('/api/admin/logo', createUploadLogoHandler('admin'));
  app.get('/api/logos/:key', createGetLogoHandler());
  app.patch('/api/admin/vendors/:id/logo', createUpdateAdminLogoHandler('vendor', t.factory));
  app.patch('/api/admin/products/:id/logo', createUpdateAdminLogoHandler('product', t.factory));
  app.patch('/api/vendor/profile', createUpdateVendorProfileHandler(t.factory));
  app.patch('/api/vendor/products/:id', createUpdateVendorProductHandler(t.factory));
  return app;
}
const request = (path: string, init: RequestInit = {}, auth = AUTH) =>
  app(auth).request(`https://example.com${path}`, init, env, fakeExecutionContext());
const upload = (body: FormData, origin = 'https://example.com', auth = AUTH) =>
  request('/api/vendor/logo', { method: 'POST', body, headers: { origin } }, auth);
function form(bytes: Uint8Array = image) {
  const form = new FormData();
  form.append(
    'file',
    new File([Uint8Array.from(bytes)], '../../evil.svg', { type: 'image/svg+xml' }),
  );
  return form;
}
const patch = (path: string, data: unknown) =>
  request(path, {
    method: 'PATCH',
    headers: { origin: 'https://example.com', 'content-type': 'application/json' },
    body: JSON.stringify(data),
  });
beforeEach(async () => {
  t = await makeTestDb();
  objects = new Map();
  put = vi.fn(async (key: string, value: Uint8Array) => {
    objects.set(key, value);
  });
  const get = vi.fn(async (key: string) => {
    const data = objects.get(key);
    return data
      ? {
          size: data.length,
          arrayBuffer: async () => Uint8Array.from(data).buffer,
          body: new Blob([Uint8Array.from(data)]).stream(),
          httpMetadata: { contentType: 'text/html' },
        }
      : null;
  });
  env = {
    ...TEST_ENV,
    UPLOADS: { get, put } as unknown as R2Bucket,
    CACHE_PURGE_QUEUE: {
      send: vi.fn().mockResolvedValue(undefined),
    } as unknown as Env['CACHE_PURGE_QUEUE'],
  };
  await t.db.insert(vendors).values({ id: uuid(2), slug: 'vendor', companyName: 'Vendor' });
  await t.db.insert(products).values({ id: uuid(3), slug: 'product', name: 'Product' });
  await t.db
    .insert(productVendors)
    .values({ productId: uuid(3), vendorId: uuid(2), isPrimary: true });
  await t.db.insert(profiles).values({ id: uuid(1), role: 'admin' });
});
afterEach(() => t.dispose());

describe('logo routes', () => {
  it('ignores filename/MIME, deduplicates and does not write catalog or audit', async () => {
    const first = await upload(form());
    expect(first.status).toBe(200);
    const body = (await first.json()) as { logo_url: string };
    expect(body.logo_url).toMatch(/^\/api\/logos\/[a-f0-9]{64}$/);
    expect(await (await upload(form())).json()).toEqual(body);
    expect(objects.size).toBe(1);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
    expect((await t.db.select().from(vendors))[0]?.logoUrl).toBeNull();
    const response = await request(body.logo_url);
    expect(response.headers.get('content-type')).toBe('image/png');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toContain('sandbox');
    expect(response.headers.get('cache-control')).toContain('immutable');
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(image);
  });
  it('rejects extra fields/files, wrong names, SVG and malformed multipart without storage', async () => {
    const extra = form();
    extra.append('file', new File([image], 'other.png'));
    const field = form();
    field.append('caption', 'not allowed');
    const wrong = new FormData();
    wrong.append('photo', new File([image], 'image.png'));
    for (const body of [extra, field, wrong, form(new TextEncoder().encode('<svg/>'))])
      expect((await upload(body)).status).toBe(400);
    expect(
      (
        await request('/api/admin/logo', {
          method: 'POST',
          headers: {
            origin: 'https://example.com',
            'content-type': 'multipart/form-data; boundary=nope',
          },
          body: 'invalid',
        })
      ).status,
    ).toBe(400);
    expect(put).not.toHaveBeenCalled();
  });
  it('denies cross-origin, missing origin with cookies, and unentitled uploads before storage', async () => {
    expect((await upload(form(), 'https://attacker.example')).status).toBe(403);
    expect((await request('/api/vendor/logo', { method: 'POST', body: form() })).status).toBe(403);
    // Every real tier may upload since AECI-1214, so the only unentitled caller
    // left is a tier this build does not know, which resolves to no capabilities.
    expect(
      (
        await upload(form(), 'https://example.com', {
          ...AUTH,
          entitlementTier: 'enterprise' as AuthzVariables['auth']['entitlementTier'],
        })
      ).status,
    ).toBe(403);
    expect(put).not.toHaveBeenCalled();
  });
  it.each([
    ['a seat with no plan', { ...AUTH, entitlementTier: 'unclaimed' as const, entitlement: null }],
    ['a Managed seat', AUTH],
  ])('lets %s upload and save both logos (AECI-1214)', async (_label, auth) => {
    const res = await upload(form(), 'https://example.com', auth);
    expect(res.status).toBe(200);
    const { logo_url } = (await res.json()) as { logo_url: string };
    for (const path of ['/api/vendor/profile', `/api/vendor/products/${uuid(3)}`]) {
      const saved = await request(
        path,
        {
          method: 'PATCH',
          headers: { origin: 'https://example.com', 'content-type': 'application/json' },
          body: JSON.stringify({ logo_url }),
        },
        auth,
      );
      expect(saved.status).toBe(200);
    }
    expect((await t.db.select().from(vendors))[0]?.logoUrl).toBe(logo_url);
    expect((await t.db.select().from(products))[0]?.logoUrl).toBe(logo_url);
  });
  it('bounds actual streamed bytes without relying on Content-Length', async () => {
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(LOGO_REQUEST_MAX_BYTES + 1));
      },
      cancel,
    });
    await expect(
      readLogoBody(
        new Request('https://example.com', { method: 'POST', body, duplex: 'half' } as RequestInit),
      ),
    ).rejects.toMatchObject({ status: 413 });
    expect(cancel).toHaveBeenCalled();
  });
  it('returns non-cacheable errors for missing, malformed and corrupt objects', async () => {
    objects.set('a'.repeat(64), new TextEncoder().encode('<script/>'));
    for (const key of ['bad', 'a'.repeat(64), 'b'.repeat(64)]) {
      const response = await request(`/api/logos/${key}`);
      expect(response.status).toBe(404);
      expect(response.headers.get('cache-control')).toContain('no-store');
    }
  });
  it.each(['vendors', 'products'])(
    'admin saves and clears %s logos with provenance, audit and purge',
    async (kind) => {
      const id = kind === 'vendors' ? uuid(2) : uuid(3);
      const table = kind === 'vendors' ? vendors : products;
      for (const value of ['https://example.com/logo.png', null]) {
        expect(
          (await patch(`/api/admin/${kind}/${id}/logo`, { logo_url: value, reason: REASON }))
            .status,
        ).toBe(200);
        const [row] = await t.db.select().from(table).where(eq(table.id, id));
        expect(row).toMatchObject({ logoUrl: value, logoSource: 'admin' });
      }
      const all = await t.db.select().from(auditLog);
      // AECI-1159: each save also writes the vendor's notice in the same batch.
      const audits = all.filter((a) => a.action !== 'notification.sent');
      expect(audits).toHaveLength(2);
      expect(all.filter((a) => a.action === 'notification.sent')).toHaveLength(2);
      // AECI-1191: the reason lands in the audit row of the same batch, marked
      // vendor-visible since AECI-1159.
      for (const audit of audits) {
        expect(audit.metadata).toMatchObject({
          source: 'admin-panel',
          reason: REASON,
          reasonVisibility: 'vendor',
        });
        // AECI-1192 / AECI-1193: the vendor holding the record (the product's primary
        // owner), the product when it is one, and that vendor's plan (no row: `none`).
        expect(audit).toMatchObject({
          vendorId: uuid(2),
          productId: kind === 'products' ? uuid(3) : null,
          vendorTier: 'none',
          vendorEntitlementStatus: 'none',
        });
      }
      expect(env.CACHE_PURGE_QUEUE?.send).toHaveBeenCalledWith({
        tags: kind === 'vendors' ? ['vendor:vendor'] : ['product:product', 'index:products'],
        source: 'moderation',
      });
    },
  );
  it.each(['vendors', 'products'])(
    'AECI-1159: tells the vendor holding the %s record, with the reason and never the internal note',
    async (kind) => {
      const id = kind === 'vendors' ? uuid(2) : uuid(3);
      const NOTE = 'Ticket 77: trademark complaint.';
      const res = await patch(`/api/admin/${kind}/${id}/logo`, {
        logo_url: 'https://example.com/logo.png',
        reason: REASON,
        internalNote: NOTE,
      });
      expect(res.status).toBe(200);
      const all = await t.db.select().from(auditLog);
      const [audit] = all.filter((a) => a.action !== 'notification.sent');
      expect(audit!.metadata).toMatchObject({ reason: REASON, internalNote: NOTE });
      const [notice] = all.filter((a) => a.action === 'notification.sent');
      expect(notice).toMatchObject({ vendorId: uuid(2), entityId: id });
      expect(notice!.metadata).toMatchObject({
        kind: 'aeci_override',
        notificationId: 'portal-logo-overridden-by-aeci',
        event: 'logo_overridden',
        vendorId: uuid(2),
        reason: REASON,
        reasonVisibility: 'vendor',
        logoSubject:
          kind === 'vendors'
            ? { type: 'vendor', slug: 'vendor', name: 'Vendor' }
            : { type: 'product', slug: 'product', name: 'Product' },
        logoCleared: false,
      });
      expect(JSON.stringify(notice!.metadata)).not.toContain(NOTE);
    },
  );
  it('AECI-1159: forwards the write row and the notice in one batched call', async () => {
    vi.mocked(logBatchToPosthog).mockClear();
    const res = await patch(`/api/admin/vendors/${uuid(2)}/logo`, {
      logo_url: 'https://example.com/logo.png',
      reason: REASON,
    });
    expect(res.status).toBe(200);
    expect(logBatchToPosthog).toHaveBeenCalledTimes(1);
    const events = vi.mocked(logBatchToPosthog).mock.calls[0]![3] as unknown as {
      action: string;
      source: string;
    }[];
    expect(events.map((e) => e.action)).toEqual(['vendor.updated', 'notification.sent']);
    expect(events.every((e) => e.source === 'admin-panel')).toBe(true);
  });
  it('AECI-1159: marks a removed logo as cleared on the notice', async () => {
    const res = await patch(`/api/admin/vendors/${uuid(2)}/logo`, {
      logo_url: null,
      reason: REASON,
    });
    expect(res.status).toBe(200);
    const all = await t.db.select().from(auditLog);
    const [notice] = all.filter((a) => a.action === 'notification.sent');
    expect(notice!.metadata).toMatchObject({ event: 'logo_overridden', logoCleared: true });
  });
  it('AECI-1159: writes no notice for a product no vendor holds', async () => {
    await t.db.delete(productVendors);
    const res = await patch(`/api/admin/products/${uuid(3)}/logo`, {
      logo_url: null,
      reason: REASON,
    });
    expect(res.status).toBe(200);
    const all = await t.db.select().from(auditLog);
    expect(all.map((a) => a.action)).toEqual(['product.updated']);
  });
  it('rolls the logo back when the audit insert fails', async () => {
    await t.exec(
      `CREATE FUNCTION fail_logo_audit() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN RAISE EXCEPTION 'audit failed'; END $$;
       CREATE TRIGGER fail_logo_audit BEFORE INSERT ON audit_log
         FOR EACH ROW EXECUTE FUNCTION fail_logo_audit();`,
    );
    try {
      expect(
        (
          await patch(`/api/admin/vendors/${uuid(2)}/logo`, {
            logo_url: 'https://example.com/new.png',
            reason: REASON,
          })
        ).status,
      ).toBe(500);
    } finally {
      await t.exec('DROP TRIGGER fail_logo_audit ON audit_log; DROP FUNCTION fail_logo_audit();');
    }
    expect((await t.db.select().from(vendors))[0]).toMatchObject({
      logoUrl: null,
      logoSource: null,
    });
  });
  it('rejects extra admin fields and nonexistent local paths', async () => {
    for (const payload of [
      { logo_url: null, reason: REASON, company_name: 'attack' },
      { logo_url: `/api/logos/${'c'.repeat(64)}`, reason: REASON },
      { logo_url: 'javascript:alert(1)', reason: REASON },
      { logo_url: '//evil.example/logo', reason: REASON },
    ]) {
      expect((await patch(`/api/admin/vendors/${uuid(2)}/logo`, payload)).status).toBe(400);
    }
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });
  it.each([
    ['missing', { logo_url: 'https://example.com/logo.png' }],
    ['blank', { logo_url: 'https://example.com/logo.png', reason: '   ' }],
  ])('refuses an admin logo save whose reason is %s (AECI-1191)', async (_label, payload) => {
    const response = await patch(`/api/admin/vendors/${uuid(2)}/logo`, payload);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    expect((await t.db.select().from(vendors))[0]).toMatchObject({ logoUrl: null });
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });
  it('rejects nonexistent local paths on vendor profile and product saves', async () => {
    const logo_url = `/api/logos/${'c'.repeat(64)}`;
    for (const path of ['/api/vendor/profile', `/api/vendor/products/${uuid(3)}`]) {
      const response = await patch(path, { logo_url });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: { code: 'VALIDATION_FAILED' } });
    }
    expect((await t.db.select().from(vendors))[0]).toMatchObject({
      logoUrl: null,
      logoSource: null,
    });
    expect((await t.db.select().from(products))[0]).toMatchObject({
      logoUrl: null,
      logoSource: null,
    });
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });
  describe('the retained AECi logo (AECI-1618)', () => {
    const AECI_LOGO = 'https://cdn.example/aeci.png';
    const vendorRow = async () => (await t.db.select().from(vendors))[0]!;
    const productRow = async () => (await t.db.select().from(products))[0]!;

    beforeEach(async () => {
      await t.db.update(vendors).set({ logoUrl: AECI_LOGO });
      await t.db.update(products).set({ logoUrl: AECI_LOGO });
    });

    it('a vendor save over a promote logo keeps it, and a second save keeps the first copy', async () => {
      for (const path of ['/api/vendor/profile', `/api/vendor/products/${uuid(3)}`]) {
        const first = await patch(path, { logo_url: 'https://vendor.example/one.png' });
        expect(first.status).toBe(200);
        expect(await first.text()).not.toContain('sourced');
        await patch(path, { logo_url: 'https://vendor.example/two.png' });
      }
      expect(await vendorRow()).toMatchObject({
        logoUrl: 'https://vendor.example/two.png',
        sourcedLogoUrl: AECI_LOGO,
      });
      expect(await productRow()).toMatchObject({
        logoUrl: 'https://vendor.example/two.png',
        sourcedLogoUrl: AECI_LOGO,
      });
    });

    it('a save of other fields retains nothing', async () => {
      await patch('/api/vendor/profile', { description: 'Edited' });
      expect((await vendorRow()).sourcedLogoUrl).toBeNull();
    });

    it('an admin logo over a promote logo keeps it too', async () => {
      await patch(`/api/admin/products/${uuid(3)}/logo`, {
        logo_url: 'https://aeci.example/new.png',
        reason: 'Sharper logo',
      });
      expect(await productRow()).toMatchObject({
        logoSource: 'admin',
        sourcedLogoUrl: AECI_LOGO,
      });
    });

    it('promote cannot have written it: the audit row of a save does not carry it', async () => {
      await patch('/api/vendor/profile', { logo_url: 'https://vendor.example/one.png' });
      const [row] = await t.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.entityId, uuid(2)));
      expect(JSON.stringify(row!.afterState)).not.toContain('sourced');
    });
  });

  describe('remove on objection (AECI-1618)', () => {
    const stored = (c: string) => `/api/logos/${c.repeat(64)}`;
    let del: ReturnType<typeof vi.fn>;

    beforeEach(async () => {
      del = vi.fn(async () => undefined);
      (env.UPLOADS as unknown as { delete: unknown }).delete = del;
      await t.db.update(vendors).set({
        logoUrl: stored('a'),
        logoSource: 'vendor',
        sourcedLogoUrl: stored('b'),
      });
    });

    const object = (data: Record<string, unknown>) =>
      patch(`/api/admin/vendors/${uuid(2)}/logo`, { reason: 'Rights holder objected', ...data });

    it('clears both logos, so nothing restores it, and deletes both objects', async () => {
      const res = await object({ logo_url: null, objection: true });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ logo_url: null, object_removed: true });
      expect((await t.db.select().from(vendors))[0]).toMatchObject({
        logoUrl: null,
        logoSource: 'admin',
        sourcedLogoUrl: null,
      });
      expect(del).toHaveBeenCalledWith('a'.repeat(64));
      expect(del).toHaveBeenCalledWith('b'.repeat(64));
      const [row] = await t.db.select().from(auditLog).where(eq(auditLog.action, 'vendor.updated'));
      expect(row!.metadata).toMatchObject({ objection: true });
      expect(row!.beforeState).toMatchObject({ sourcedLogoUrl: stored('b') });
      expect(env.CACHE_PURGE_QUEUE!.send).toHaveBeenCalledWith({
        tags: ['vendor:vendor'],
        source: 'moderation',
      });
    });

    it('keeps an object another record references', async () => {
      await t.db.update(products).set({ logoUrl: stored('a') });
      const res = await object({ logo_url: null, objection: true });
      expect(await res.json()).toEqual({ logo_url: null, object_removed: true });
      expect(del).not.toHaveBeenCalledWith('a'.repeat(64));
    });

    it('reports a failed delete and keeps the removal', async () => {
      del.mockRejectedValue(new Error('R2 down'));
      const res = await object({ logo_url: null, objection: true });
      expect(await res.json()).toEqual({ logo_url: null, object_removed: false });
      expect((await t.db.select().from(vendors))[0]!.logoUrl).toBeNull();
    });

    it('refuses an objection that sets a logo', async () => {
      const res = await object({ logo_url: 'https://aeci.example/x.png', objection: true });
      expect(res.status).toBe(400);
    });

    it('an ordinary clear keeps the retained logo and the objects', async () => {
      const res = await object({ logo_url: null });
      expect(await res.json()).toEqual({ logo_url: null });
      expect((await t.db.select().from(vendors))[0]!.sourcedLogoUrl).toBe(stored('b'));
      expect(del).not.toHaveBeenCalled();
    });
  });

  it('vendor saves local paths, preserves source on omission, and owns explicit clears', async () => {
    const { logo_url } = (await (await upload(form())).json()) as { logo_url: string };
    for (const path of ['/api/vendor/profile', `/api/vendor/products/${uuid(3)}`]) {
      expect((await patch(path, { logo_url })).status).toBe(200);
      expect((await patch(path, { description: 'Edited description' })).status).toBe(200);
    }
    expect((await t.db.select().from(vendors))[0]).toMatchObject({
      logoUrl: logo_url,
      logoSource: 'vendor',
    });
    expect((await t.db.select().from(products))[0]).toMatchObject({
      logoUrl: logo_url,
      logoSource: 'vendor',
    });
    expect((await patch('/api/vendor/profile', { logo_url: null })).status).toBe(200);
    expect((await t.db.select().from(vendors))[0]).toMatchObject({
      logoUrl: null,
      logoSource: 'vendor',
    });
    expect(
      (
        await request(
          `/api/vendor/products/${uuid(3)}`,
          {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ logo_url }),
          },
          { ...AUTH, vendorId: uuid(99) },
        )
      ).status,
    ).toBe(404);
  });
});

// AECI-1413: the review-app mirror. The admin logo PATCH enqueues it itself, and the
// vendor profile and product PATCHes enqueue it through `afterVendorWrite`.
// AECI-1628 (§11d.5, STAGE_2_5_SPEC.md §11.2): on a vendor-held record the overwrite is
// recorded as AECi's correction, a row born lifted, so the page captions it.
describe('admin logo overwrite: the correction record (AECI-1628)', () => {
  const own = () =>
    t.db
      .update(vendors)
      .set({ ownedAt: '2026-10-19T00:00:00.000Z' })
      .where(eq(vendors.id, uuid(2)));
  const records = () => t.db.select().from(fieldOverrides);

  it.each([
    ['vendors', 'vendor', uuid(2)],
    ['products', 'product', uuid(3)],
  ])('a held %s replacement writes the record and names the source', async (kind, type, id) => {
    await own();
    const res = await patch(`/api/admin/${kind}/${id}/logo`, {
      logo_url: 'https://example.com/logo.png',
      reason: REASON,
      sourceUrl: SOURCE,
    });
    expect(res.status).toBe(200);
    const [record, ...rest] = await records();
    expect(rest).toEqual([]);
    expect(record).toMatchObject({
      entityType: type,
      entityId: id,
      field: 'logo_url',
      value: 'https://example.com/logo.png',
      sourceUrl: SOURCE,
      reason: REASON,
      vendorId: uuid(2),
      setBy: uuid(1),
      liftReason: 'record-only',
    });
    expect(record!.liftedAt).toBe(record!.setAt);
    const [audit] = await t.db.select().from(auditLog).where(eq(auditLog.entityId, id));
    expect(audit!.metadata).toMatchObject({ overrideId: record!.id, sourceUrl: SOURCE });
  });

  it.each(['vendors', 'products'])(
    'a held %s replacement without a source is refused, and writes nothing',
    async (kind) => {
      await own();
      const id = kind === 'vendors' ? uuid(2) : uuid(3);
      const res = await patch(`/api/admin/${kind}/${id}/logo`, {
        logo_url: 'https://example.com/logo.png',
        reason: REASON,
      });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        error: { code: 'VALIDATION_FAILED', field: 'sourceUrl' },
      });
      expect(await records()).toEqual([]);
      expect(await t.db.select().from(auditLog)).toEqual([]);
    },
  );

  it('a held removal needs no source, and records a cleared value', async () => {
    await own();
    const res = await patch(`/api/admin/vendors/${uuid(2)}/logo`, {
      logo_url: null,
      reason: REASON,
    });
    expect(res.status).toBe(200);
    const [record] = await records();
    expect(record).toMatchObject({ field: 'logo_url', value: null, sourceUrl: null });
  });

  it('an unheld record writes no record, with or without a source', async () => {
    for (const body of [
      { logo_url: 'https://example.com/logo.png', reason: REASON },
      { logo_url: 'https://example.com/other.png', reason: REASON, sourceUrl: SOURCE },
    ]) {
      expect((await patch(`/api/admin/products/${uuid(3)}/logo`, body)).status).toBe(200);
    }
    expect(await records()).toEqual([]);
  });

  it('refuses a source that is not https', async () => {
    await own();
    const res = await patch(`/api/admin/vendors/${uuid(2)}/logo`, {
      logo_url: 'https://example.com/logo.png',
      reason: REASON,
      sourceUrl: 'http://brand.example/press-kit',
    });
    expect(res.status).toBe(400);
    expect(await records()).toEqual([]);
  });
});

describe('logo writes: the review-app mirror message (AECI-1413)', () => {
  async function send(path: string, data: unknown, schema = '2') {
    const ownershipSend = vi.fn().mockResolvedValue(undefined);
    const ctx = fakeExecutionContext();
    const res = await app().request(
      `https://example.com${path}`,
      {
        method: 'PATCH',
        headers: { origin: 'https://example.com', 'content-type': 'application/json' },
        body: JSON.stringify(data),
      },
      {
        ...env,
        OWNERSHIP_SYNC_QUEUE: {
          send: ownershipSend,
          sendBatch: vi.fn(),
        } as unknown as Env['OWNERSHIP_SYNC_QUEUE'],
        REVIEW_APP_MIRROR_SCHEMA: schema,
      },
      ctx,
    );
    await Promise.all(vi.mocked(ctx.waitUntil).mock.calls.map((call) => call[0]));
    return { status: res.status, ownershipSend };
  }
  const own = () =>
    t.db
      .update(vendors)
      .set({ ownedAt: '2026-10-19T00:00:00.000Z' })
      .where(eq(vendors.id, uuid(2)));

  it.each(['vendors', 'products'])(
    'an admin %s logo PATCH on an owned record enqueues admin_edit for its vendor',
    async (kind) => {
      await own();
      const id = kind === 'vendors' ? uuid(2) : uuid(3);
      const { status, ownershipSend } = await send(`/api/admin/${kind}/${id}/logo`, {
        logo_url: 'https://example.com/logo.png',
        reason: REASON,
        sourceUrl: SOURCE,
      });
      expect(status).toBe(200);
      expect(ownershipSend).toHaveBeenCalledOnce();
      expect(ownershipSend).toHaveBeenCalledWith({
        vendorId: uuid(2),
        reason: 'admin_edit',
        enqueuedAt: expect.any(String),
      });
    },
  );

  it('on a v1 tier (the shipped flag) an owned edit enqueues nothing', async () => {
    await own();
    const { status, ownershipSend } = await send(
      `/api/admin/products/${uuid(3)}/logo`,
      { logo_url: 'https://example.com/logo.png', reason: REASON, sourceUrl: SOURCE },
      '1',
    );
    expect(status).toBe(200);
    expect(ownershipSend).not.toHaveBeenCalled();
  });

  it('an admin logo PATCH on an unowned record enqueues nothing', async () => {
    const { status, ownershipSend } = await send(`/api/admin/products/${uuid(3)}/logo`, {
      logo_url: 'https://example.com/logo.png',
      reason: REASON,
    });
    expect(status).toBe(200);
    expect(ownershipSend).not.toHaveBeenCalled();
  });

  it.each(['/api/vendor/profile', `/api/vendor/products/${uuid(3)}`])(
    'a vendor PATCH %s on an owned record enqueues vendor_edit',
    async (path) => {
      await own();
      const { status, ownershipSend } = await send(path, { description: 'Edited description' });
      expect(status).toBe(200);
      expect(ownershipSend).toHaveBeenCalledOnce();
      expect(ownershipSend).toHaveBeenCalledWith({
        vendorId: uuid(2),
        reason: 'vendor_edit',
        enqueuedAt: expect.any(String),
      });
    },
  );
});
