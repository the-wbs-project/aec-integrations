import {
  AdminUpdateLogoSchema,
  type AdminUpdateLogoResponse,
  LOGO_MAX_BYTES,
  LogoKeySchema,
  LogoPathSchema,
  UploadLogoResponseSchema,
  vendorVisibleReasonMetadata,
  type AuditLogEntry,
} from '@aeci/shared';
import { hasCapability } from '@aeci/shared/entitlements';
import { eq } from 'drizzle-orm';
import type { Context } from 'hono';

import { getDb } from '../db/client';
import { products, vendors } from '../db/schema';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import { auditInsert } from '../lib/audit';
import { auditActorType, requireCapability, type AuthzVariables } from '../lib/authz';
import { deleteUnreferencedLogos, retainSourcedLogo } from '../lib/brand-asset-removal';
import { loadRecordHolderVendorId } from '../lib/claimed-vendors';
import { correctionRecordInsert } from '../lib/field-overrides';
import { writeDb, type DbFactory } from '../lib/handler-utils';
import { validateLogo } from '../lib/logo-validation';
import { requireSameOrigin } from '../lib/same-origin';
import { forwardAuditBatch } from '../lib/moderation-forward';
import { dispatchMirrorSync } from '../lib/ownership-sync';
import { parseJsonBody } from './vendor-shared';
import { productAuditStamp, vendorAuditStamp } from '../lib/audit-vendor';
import { aeciOverrideNotificationAudit } from '../lib/aeci-override-notifications';
import { runBatch } from '../db/batch';

type LogoContext = Context<{ Bindings: Env; Variables: AuthzVariables }>;
export const LOGO_REQUEST_MAX_BYTES = LOGO_MAX_BYTES + 16 * 1024;

function bucket(env: Env): R2Bucket {
  if (!env.UPLOADS) throw new ApiError(503, 'DEPENDENCY_FAILURE', 'Logo uploads are unavailable.');
  return env.UPLOADS;
}

/** Bound actual bytes before invoking the platform multipart parser. */
export async function readLogoBody(request: Request): Promise<Uint8Array<ArrayBuffer>> {
  const tooLarge = () =>
    new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Logo upload is too large.', { field: 'file' });
  if (Number(request.headers.get('content-length')) > LOGO_REQUEST_MAX_BYTES) throw tooLarge();
  if (!request.body) throw new ApiError(400, 'MALFORMED_REQUEST', 'Missing upload body.');
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > LOGO_REQUEST_MAX_BYTES) {
        await reader.cancel();
        throw tooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function createUploadLogoHandler(actor: 'vendor' | 'admin') {
  return async (c: LogoContext): Promise<Response> => {
    // One upload route serves the company logo and every product logo, so a seat
    // that can edit EITHER may upload. AECI-1214 (§13.3): product logos are
    // `product.listing.edit` and the company logo `profile.edit`, and every seat
    // holds both, so a seat with no plan can upload. The save is gated again by
    // the PATCH that stores the returned URL.
    if (actor === 'vendor' && !hasCapability(c.get('auth').entitlementTier, 'product.listing.edit'))
      requireCapability(c, 'profile.edit');
    // A multipart body is form-safe, so a cross-site form could send it. Same origin or
    // Bearer only. The admin router's guard also covers the admin path (AECI-2361), but
    // the vendor path has only this check.
    requireSameOrigin(c);
    const uploads = bucket(c.env);
    const contentType = c.req.header('content-type') ?? '';
    if (!/^multipart\/form-data\s*;/i.test(contentType))
      throw new ApiError(400, 'MALFORMED_REQUEST', 'Expected a multipart file upload.');
    const body = await readLogoBody(c.req.raw);
    let form: FormData;
    try {
      form = await new Response(body, { headers: { 'content-type': contentType } }).formData();
    } catch {
      throw new ApiError(400, 'MALFORMED_REQUEST', 'Invalid multipart upload.');
    }
    const entries: string[] = [];
    form.forEach((_value, key) => entries.push(key));
    const file = form.get('file');
    if (entries.length !== 1 || entries[0] !== 'file' || !(file instanceof File))
      throw new ApiError(400, 'VALIDATION_FAILED', 'Choose exactly one image file.', {
        field: 'file',
      });
    if (file.size > LOGO_MAX_BYTES)
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Logo must be no larger than 2 MiB.', {
        field: 'file',
      });
    const bytes = new Uint8Array(await file.arrayBuffer());
    const format = validateLogo(bytes);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const key = [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');
    await uploads.put(key, bytes, { httpMetadata: { contentType: format.contentType } });
    return json(UploadLogoResponseSchema.parse({ logo_url: `/api/logos/${key}` }));
  };
}

export async function assertStoredLogo(
  env: Env,
  logoUrl: string | null | undefined,
): Promise<void> {
  if (!logoUrl || !LogoPathSchema.safeParse(logoUrl).success) return;
  const object = await bucket(env).get(logoUrl.slice('/api/logos/'.length));
  if (!object)
    throw new ApiError(400, 'VALIDATION_FAILED', 'Upload this logo before saving.', {
      field: 'logo_url',
    });
  if (object.size > LOGO_MAX_BYTES) {
    await object.body.cancel();
    throw new ApiError(400, 'VALIDATION_FAILED', 'Invalid stored logo.', { field: 'logo_url' });
  }
  validateLogo(new Uint8Array(await object.arrayBuffer()));
}

export function createGetLogoHandler() {
  return async (c: Context<{ Bindings: Env }>): Promise<Response> => {
    const result = LogoKeySchema.safeParse(c.req.param('key'));
    if (!result.success) throw new ApiError(404, 'NOT_FOUND', 'Logo not found.');
    const object = await bucket(c.env).get(result.data);
    if (!object) throw new ApiError(404, 'NOT_FOUND', 'Logo not found.');
    if (object.size > LOGO_MAX_BYTES) {
      await object.body.cancel();
      throw new ApiError(404, 'NOT_FOUND', 'Logo not found.');
    }
    const bytes = new Uint8Array(await object.arrayBuffer());
    let contentType: string;
    try {
      contentType = validateLogo(bytes).contentType;
    } catch {
      throw new ApiError(404, 'NOT_FOUND', 'Logo not found.');
    }
    return new Response(bytes, {
      headers: {
        'Content-Type': contentType,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cache-Control': 'public, max-age=31536000, immutable',
        ETag: `"${result.data}"`,
      },
    });
  };
}

export function createUpdateAdminLogoHandler(kind: 'vendor' | 'product', dbFor: DbFactory = getDb) {
  return async (c: LogoContext): Promise<Response> => {
    const id = c.req.param('id');
    if (!id) throw new ApiError(400, 'VALIDATION_FAILED', 'Missing record id.');
    // Cross-site forgery is refused by the admin router's guard (AECI-2361).
    const payload = await parseJsonBody(c, AdminUpdateLogoSchema);
    const { db } = writeDb(c, dbFor);
    const table = kind === 'vendor' ? vendors : products;
    // The vendor this row is about (AECI-1192 / AECI-1193): the vendor itself, or
    // the vendor holding the product, with its plan. Same wave as the row read.
    const [[before], stamp, holderVendorId] = await Promise.all([
      db
        .select({
          slug: table.slug,
          // AECI-1159: the name the vendor's notice snapshots.
          name: kind === 'vendor' ? vendors.companyName : products.name,
          logoUrl: table.logoUrl,
          logoSource: table.logoSource,
          sourcedLogoUrl: table.sourcedLogoUrl,
        })
        .from(table)
        .where(eq(table.id, id)),
      kind === 'vendor' ? vendorAuditStamp(db, id) : productAuditStamp(db, id),
      // AECI-1628: the §11d.5 held test. Only a vendor-held record gets a correction
      // record; an unheld one is AECi's own listing, and nothing changes there.
      loadRecordHolderVendorId(db, kind, id),
    ]);
    if (!before) throw notFoundError(kind, { id });
    const sourceUrl = payload.sourceUrl ?? null;
    if (holderVendorId && payload.logo_url !== null && !sourceUrl) {
      throw new ApiError(
        400,
        'VALIDATION_FAILED',
        'Add a source link. A vendor holds this record, so the new logo is shown as AEC Integrations’ correction.',
        { field: 'sourceUrl' },
      );
    }
    await assertStoredLogo(c.env, payload.logo_url);
    const objection = payload.objection === true;
    const columns = {
      logoUrl: payload.logo_url,
      logoSource: 'admin' as const,
      updatedAt: new Date().toISOString(),
    };
    // AECI-1618: a first local save keeps the AECi logo. An objection clears that copy
    // too, so nothing restores this logo. Out of `columns`, so an ordinary audit row and
    // the mirror's field list are unchanged.
    const retained = { sourcedLogoUrl: objection ? null : retainSourcedLogo(table) };
    const session = c.get('auth');
    // AECI-1628: on a held record the overwrite is recorded as AECi's correction, a
    // record-only `field_overrides` row (born lifted: a caption, never a lock).
    const overrideId = holderVendorId ? crypto.randomUUID() : null;
    const auditEntry: AuditLogEntry = {
      actorId: session.userId,
      actorType: auditActorType(session),
      action: kind === 'vendor' ? 'vendor.updated' : 'product.updated',
      entityType: kind,
      entityId: id,
      ...stamp,
      productId: kind === 'product' ? id : null,
      beforeState: {
        logoUrl: before.logoUrl,
        logoSource: before.logoSource,
        ...(objection ? { sourcedLogoUrl: before.sourcedLogoUrl } : {}),
      },
      afterState: {
        logoUrl: columns.logoUrl,
        logoSource: columns.logoSource,
        ...(objection ? { sourcedLogoUrl: null } : {}),
      },
      // AECI-1191: the admin's reason rides the same row, in the same batch. AECI-1159:
      // it is written for the vendor and marked so; the internal note stays here.
      metadata: {
        source: 'admin-panel',
        fields: ['logo_url'],
        ...(objection ? { objection: true } : {}),
        ...(overrideId ? { overrideId, sourceUrl } : {}),
        ...vendorVisibleReasonMetadata(payload),
      },
    };
    // AECI-1159: the vendor that holds the record is told, with the reason, in the
    // same batch. Every plan, no tier rule. No holder, no notice.
    const notice = stamp.vendorId
      ? aeciOverrideNotificationAudit(
          'portal-logo-overridden-by-aeci',
          { actorId: session.userId, actorType: auditActorType(session) },
          {
            event: 'logo_overridden',
            vendorId: stamp.vendorId,
            reason: payload.reason,
            entityId: id,
            logoSubject: { type: kind, slug: before.slug, name: before.name },
            cleared: payload.logo_url === null,
          },
        )
      : null;
    await runBatch(db, [
      db
        .update(table)
        .set({ ...columns, ...retained })
        .where(eq(table.id, id)),
      ...(overrideId
        ? [
            correctionRecordInsert(db, {
              id: overrideId,
              entityType: kind,
              entityId: id,
              field: 'logo_url',
              value: payload.logo_url,
              sourceUrl,
              reason: payload.reason,
              internalNote: payload.internalNote ?? null,
              vendorId: holderVendorId,
              actorId: session.userId,
              at: columns.updatedAt,
            }),
          ]
        : []),
      auditInsert(db, auditEntry),
      ...(notice ? [auditInsert(db, notice)] : []),
    ]);
    const tags =
      kind === 'vendor' ? [`vendor:${before.slug}`] : [`product:${before.slug}`, 'index:products'];
    c.executionCtx.waitUntil(
      (async () => {
        try {
          await c.env.CACHE_PURGE_QUEUE?.send({ tags, source: 'moderation' });
        } catch (error) {
          console.warn('Logo cache purge failed', error);
        }
      })(),
    );
    // AECI-1159: ONE batched forward carries the write's row and the vendor's notice.
    forwardAuditBatch(c, [auditEntry, notice], [], 'admin-panel');
    // AECI-1413: this route does not run through `afterVendorWrite`, so it enqueues
    // the review-app mirror itself. A no-op unless the record is owned.
    dispatchMirrorSync(c, auditEntry, 'admin', db);
    if (!objection) return json({ logo_url: columns.logoUrl });
    // AECI-1618: the object goes when nothing else references it. The row is already
    // clear, so a failed delete is reported to the operator and does not undo the removal.
    let objectRemoved = false;
    try {
      const paths = [before.logoUrl, before.sourcedLogoUrl];
      objectRemoved = (await deleteUnreferencedLogos(db, c.env.UPLOADS, paths)) > 0;
    } catch (error) {
      console.warn('Objection logo delete failed', error);
    }
    const body: AdminUpdateLogoResponse = { logo_url: null, object_removed: objectRemoved };
    return json(body);
  };
}
