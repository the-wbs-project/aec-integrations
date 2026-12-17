import { LogoReadUrlSchema } from './logo-read';
import { z, type ZodType } from 'zod';

/**
 * Whether a company holds its listing (AECI-1618, ADR 0042). A product is `claimed` when
 * any joined vendor is. Public pages read Unclaimed from it. No public label says Claimed.
 */
export const ClaimStatusSchema = z.enum(['claimed', 'unclaimed']);
export type ClaimStatus = z.infer<typeof ClaimStatusSchema>;

/**
 * `claim_status` on a page's subject (`ProductDetail`, `VendorDetail`,
 * `ProductPairSubject`). Required, with no default (AECI-1851). Every producer sends it,
 * and the web never Zod-parses these responses, so a default only hid a missing field.
 * A client that still meets `undefined` must treat it as not claimed for the logo:
 * `aec-logo-or-initial` shows a subject's logo only for `'claimed'`, or for
 * `'unclaimed'` at the 32px own-page slot.
 */
export const SubjectClaimStatusSchema = ClaimStatusSchema;

/**
 * Canonical error envelope returned by the API Worker for every non-2xx
 * response. Defined in docs/API_CONTRACTS.md §3.3. The Phase 2 centralized
 * error middleware will produce values that satisfy this schema; consumers
 * (SSR Worker) parse against it when they need runtime-safe error handling.
 */
export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    field: z.string().optional(),
    details: z.unknown().optional(),
  }),
  trace_id: z.string(),
});

export type ApiError = z.infer<typeof ApiErrorSchema>;

/**
 * Minimal link to another entity. The Phase 2 hydration rule (Phase 2 Spec §7.2,
 * documented in docs/API_CONTRACTS.md §3.4) is that detail responses embed the
 * display fields of related entities rather than just IDs. `LinkRef` is the
 * baseline shape for that hydration — id + name + slug, enough for any anchor
 * tag plus its label. Richer refs (with a logo) extend this.
 */
export const LinkRefSchema = z.object({
  id: z.string().uuid(),
  name: z.string().min(1),
  slug: z.string().min(1),
});

export type LinkRef = z.infer<typeof LinkRefSchema>;

/**
 * Hydration shape used wherever a product detail or integration detail needs
 * to render its vendor (id + display fields + logo). Extends LinkRef so all
 * consumers can rely on `id`, `name`, `slug` being present.
 *
 * **No `verified` key, and there must not be one (AECI-1266).** `vendors.verified`
 * mirrors an active paid plan, so publishing it tells every visitor which vendors
 * pay. It once drove the account label (AECI-523/AECI-965, removed by AECI-1264),
 * the claim button copy and the web pair page's version-diff re-gate (both removed
 * by AECI-1266). The API still reads the mirror internally for the version-diff
 * gate, off the raw vendor row (`pickPrimaryVendorRow`). Zod strips unknown keys,
 * so a stale `verified` on an old payload parses away. `public-vendor-shapes.spec.ts`
 * pins the absence.
 */
export const VendorLinkSchema = LinkRefSchema.extend({
  logo_url: LogoReadUrlSchema.nullable(),
});

export type VendorLink = z.infer<typeof VendorLinkSchema>;

/**
 * Hydration shape used wherever a list or detail response references another
 * product (integration source/target, related products, etc.). Same structural
 * shape as VendorLink today; kept as a distinct symbol so future divergence is
 * cheap.
 */
export const ProductLinkSchema = LinkRefSchema.extend({
  logo_url: LogoReadUrlSchema.nullable(),
});

export type ProductLink = z.infer<typeof ProductLinkSchema>;

/** Who is on the hook for a record's accuracy (`*.maintained_by`). */
export const MAINTAINED_BY = ['aeci', 'vendor'] as const;

/**
 * The maintenance marker's payload (AECI-616 / `STAGE_2_ATTESTATIONS_SPEC.md` §13),
 * carried by every detail surface that renders `aec-maintenance-marker`: product
 * detail, vendor detail, and the product-PAIR page.
 *
 * `last_reviewed_at` is when a human LAST ACTUALLY RE-CHECKED the record, and it is
 * `null` for the overwhelming majority of rows — nothing was backfilled, deliberately,
 * because seeding it from `updated_at` / `created_at` / `promoted_at` would manufacture
 * the fake freshness the marker exists to expose. `null` renders bare attribution with
 * no date, which is the honest reading, not missing data.
 *
 * Both fields carry defaults for the **same reason `SyncHeadlineSchema.single_source`
 * does**: the SSR and API Workers deploy per-commit but not atomically, so an SSR
 * Worker running this schema has to parse a response from an API Worker that predates
 * the fields.
 */
export const MaintenanceSchema = z.object({
  maintained_by: z.enum(MAINTAINED_BY).default('aeci'),
  last_reviewed_at: z.string().nullable().default(null),
});

export type Maintenance = z.infer<typeof MaintenanceSchema>;

/**
 * Page-based pagination query — every list endpoint accepts these as query
 * params. Replaces the AECI-40 offset/limit primitive per Phase 2 Spec §7.3.
 * `z.coerce.number()` lets endpoints feed `URLSearchParams` directly without
 * pre-parsing.
 *
 * `perPage` is capped at 100 server-side (Phase 2 Spec §7.3); default 24 lines
 * up with the example query in Phase 2 Spec §7.1 (`?page=1&perPage=24`).
 */
export const PageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(24),
});

export type PageQuery = z.infer<typeof PageQuerySchema>;

/**
 * Generic shape for every paginated list response. The runtime schema is
 * produced by `paginatedResponseSchema(itemSchema)`; the TypeScript type
 * mirrors that shape for places that only need the static contract.
 */
export type PaginatedResponse<T> = {
  data: T[];
  page: number;
  perPage: number;
  total: number;
};

/**
 * Build a runtime Zod schema for `PaginatedResponse<T>` from an item schema.
 * Use this once per list endpoint so the wrapping shape stays consistent.
 */
export const paginatedResponseSchema = <T extends ZodType>(itemSchema: T) =>
  z.object({
    data: z.array(itemSchema),
    page: z.number().int().min(1),
    perPage: z.number().int().min(1).max(100),
    total: z.number().int().min(0),
  });

/**
 * Server-side helper for mapping a public sort key to a direction. Phase 2
 * Spec §7.4 fixes the default-direction rule: `created → DESC`, `name → ASC`,
 * `updated → DESC`. Public queries carry only the combined sort key; the
 * API Worker resolves direction when building the Prisma query.
 */
export const SortOrderSchema = z.enum(['asc', 'desc']);
export type SortOrder = z.infer<typeof SortOrderSchema>;

const UUID_SCHEMA = z.string().uuid();

/**
 * A comma-separated list of UUIDs in a single query param, decoded to a
 * `string[]` (AECI-223). Powers true multi-select facets — **OR within a
 * dimension** — while keeping the existing param names (`category_id` /
 * `audience_id` / `phase_id`) so the edge cache-key allowlist and the
 * detail-page chip links keep working with a single id.
 *
 * Semantics: split on `,`, trim, drop empties; require ≥1 element; every
 * element must be a UUID. A single id is just a one-element list, so existing
 * one-id callers (chip links, a browse page's locked `{kind}_id`) are
 * unaffected.
 *
 * Implemented as one `transform` that raises issues via `ctx` (rather than a
 * `.pipe()` into `z.array(...)`) so a bad/empty value reports its ZodError at
 * the *param key* (`category_id`), not a nested array index (`category_id.0`).
 * `errors.ts`'s `firstFieldFromZodError` joins the issue path, so this keeps
 * the `VALIDATION_FAILED` `field` clean for the SSR client.
 */
export const uuidList = z.string().transform((raw, ctx) => {
  const ids = raw
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (ids.length === 0) {
    ctx.addIssue({ code: 'custom', message: 'Expected at least one UUID' });
    return z.NEVER;
  }
  for (const id of ids) {
    if (!UUID_SCHEMA.safeParse(id).success) {
      ctx.addIssue({ code: 'custom', message: `Invalid UUID: ${id}` });
      return z.NEVER;
    }
  }
  return ids;
});

/**
 * A comma-separated list of taxonomy term slugs in a single query param, decoded
 * to a `string[]` (AECI-2572). The directory filter sidebar writes these to the
 * page URL (`?category=bim,mep`), so a shared link says what it filters by.
 * Same shape and error reporting as `uuidList`: split on `,`, trim, drop empties,
 * require at least one. Each slug is 1 to 200 characters, the bound `{kind}_slug`
 * uses. Not a regex: the API only compares slugs for equality, so an unknown
 * slug matches nothing rather than failing the request.
 */
export const termSlugList = z.string().transform((raw, ctx) => {
  const slugs = raw
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  if (slugs.length === 0) {
    ctx.addIssue({ code: 'custom', message: 'Expected at least one slug' });
    return z.NEVER;
  }
  for (const slug of slugs) {
    if (slug.length > 200) {
      ctx.addIssue({ code: 'custom', message: 'Slug too long' });
      return z.NEVER;
    }
  }
  return slugs;
});
