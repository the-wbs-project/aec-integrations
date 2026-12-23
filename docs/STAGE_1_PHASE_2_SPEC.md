# Stage 1 — Phase 2 Spec

**Status:** Approved — ready for issue breakdown
**Supersedes:** §16 Phase 2 of `STAGE_1_SPEC.md`
**Inherits from:** Phase 1 (AECI-16 through AECI-45)
**Companion docs:** `DATABASE_SCHEMA.md`, `AUTH_AND_RLS.md`, `API_CONTRACTS.md`, `DESIGN.md`, `PRODUCT.md`, `CICD_PLAN.md`, `TESTING_STRATEGY.md`

> **Stack note (ADR 0016 / AECI-278):** this spec predates the move of the
> application database to **Cloudflare D1 + Drizzle**. Its data still flows
> exactly as described, but the *implementation* mechanics named below are now
> D1/Drizzle, not Supabase Postgres / Prisma Accelerate. Read every "Prisma
> Accelerate" / "Prisma `<Model>`" / "Prisma query" as the **Drizzle** client
> (`getDb(env)`, schema in `apps/api/src/db/schema.ts`), and every "PostgREST
> `GRANT`" / "RLS policy" as **not applicable to app tables** — D1 has no RLS;
> the Worker request guard is the only authorization layer for app tables (see
> `AUTH_AND_RLS.md`). Supabase is retained for Auth only.

> **Postgres flip note (2026-12-23, AECI-2639, draft for the Postgres flip pending AECI-2600).** On
> the flip branch the app database is PostgreSQL on PlanetScale, reached through Hyperdrive, with
> Drizzle over `pg` (ADR 0065). Read "D1" below as the app database. Read `db.batch([...])` as
> `runBatch(db, [...])`: one SERIALIZABLE transaction, retried up to 3 times on SQLSTATE 40001 or
> 40P01. App tables still have no RLS policies. Production runs on D1 until cutover.

---

## 1. Goal

By the end of Phase 2 a visitor can land on a URL like `aecintegrations.com/products/procore` (or any product, vendor, integration, category, audience, or project phase) and see a real page rendered from real Supabase data, cached at the edge, with every entity reachable from every other through internal navigation. No search yet (Phase 3), no auth (Phase 5), no reviews (Phase 5), no stats (Phase 4).

This is the "lights on" milestone for the public directory.

---

## 2. Inputs from Phase 1

Phase 2 builds on the following ground truth, all landed in Phase 1:

- **Angular 21 zoneless SSR** in `apps/web/` (AECI-21) with hydration providers (AECI-22), `@angular/localize` (AECI-23), Tailwind v4 + Spartan preset (AECI-24), Spartan brain + Angular CDK (AECI-26), theme switcher (AECI-25, AECI-41), SSR cookie-stripping + URL-prefix locale dispatch (AECI-35), Cache-Control hygiene on the SSR worker (AECI-43), `allowedHosts` for prod (AECI-42)
- **API Worker** in `apps/api/` (AECI-28) talking to Supabase via per-request Prisma Accelerate, with baseline Prisma schema for vendors/products/integrations + taxonomy (AECI-39) and RLS policies (AECI-29, AECI-44), and `Cache-Control: private, no-store` on every API response (AECI-43)
- **Service binding** between SSR Worker and API Worker (AECI-30); SSR Worker calls API privately via `env.API.fetch(...)`, not the public internet
- **`packages/shared`** with Zod schemas for cross-app contracts (AECI-40)
- **CI/CD** via Wrangler + GitHub Actions (AECI-27), monorepo lint (AECI-45), test infra (AECI-33; Vitest + Playwright + axe + Lighthouse)
- **Datadog** Browser RUM + Worker logging (AECI-31)
- **Design system**: Impeccable skill installed (AECI-38), DESIGN.md + PRODUCT.md seeded, v0.dev → Angular workflow proven (AECI-19)
- **Layout shell**: header / footer / nav with i18n + theme (AECI-32)
- **End-to-end SSR + cache plumbing** validated by Hello World (AECI-36)

The non-negotiables baked into every Phase 1 task continue: zoneless, i18n-wrap every string, render correctly in the single light theme (this line read "light and dark" until AECI-600; AECI-226 removed the dark theme and `dark:` variants are now a lint failure — see §11.4 below and `AGENTS.md` §"Light only (Stage 1)"), RLS-aware, no public API surface (the API Worker is not a separately-exposed/documented API product and has no public ingress on its own hostname — the SSR Worker reaches it via the service binding, and its same-origin `/api/*` passthrough is the sanctioned browser read path; see §7), and a per-request database client — which at the time meant Prisma Accelerate and, since ADR 0016 / AECI-278, means Drizzle over the D1 binding via `getDb(env)`. Prisma is fully removed and its imports now fail `pnpm lint`.

---

## 3. Scope

### 3.1 In-scope

**Schema additions:**

- `vendor_requests` table (write target for "Claim" / "Suggest correction" CTAs that ship as placeholder buttons in Phase 2; the forms themselves land in Phase 6)

**Slug strategy + backfill:**

- Slug shape: flat globally-unique slugs (see §6)
- `slug` column populated for every existing product and vendor record
- Slug uniqueness constraint at the DB level
- Slugs are immutable by default; admin tooling (Phase 6) gets an explicit "rename + create 301" action for rare cases

**API contracts** (in `packages/shared/`, then implemented in `apps/api/`):

- `GET /api/products/:slug` — full product detail with hydrated relations
- `GET /api/products` — paginated index
- `GET /api/vendors/:slug` — full vendor detail with hydrated products
- `GET /api/vendors` — paginated index
- `GET /api/integrations/:id` — full integration detail with both product LinkRefs
- `GET /api/integrations` — paginated index, filterable by source/target. _Retired 2026-12-07 by AECI-2394 (`API_CONTRACTS.md` §6.3)._
- `GET /api/categories/:slug` — category browse, products listed. Superseded by AECI-2334: the term detail no longer lists products, and the browse grid reads them from `GET /api/products?category_slug=` (`API_CONTRACTS.md` §6.4)
- `GET /api/audiences/:slug` — audience browse
- `GET /api/phases/:slug` — phase browse
- `GET /api/taxonomy` — full taxonomy lists for nav/footer
- `POST /api/page-views` — fire-and-forget view-capture endpoint (returns 204; no-op write in Phase 2, Phase 4 wires the write)

**Pages:**

| Route | Renders |
|---|---|
| `/products/:slug` | Product detail (single page with sections) |
| `/products` | Product index (paginated, sort by `created DESC` default) |
| `/vendors/:slug` | Vendor detail (single page with sections) |
| `/vendors` | Vendor index (paginated, sort by `created DESC` default) |
| `/integrations/:id` | Integration detail |
| `/integrations` | Integration index (paginated, sort by `name` default, filter by source/target product) |
| `/categories/:slug` | Category browse — products in this category |
| `/audiences/:slug` | Audience browse |
| `/phases/:slug` | Project phase browse |
| `/categories` | Flat list of all categories |

All entity detail pages are **single pages with sections**. Section navigation is intra-page anchor links, not separate routes. Heavy sub-sections (e.g. a product with 50+ integrations) use Angular's deferred-loading primitives (`@defer`) within the same page, not separate routes.

**Caching** (see §8):

- Cache-Tag header vocabulary defined and implemented across every public route
- SSR Worker writes `Cache-Tag` headers on every cacheable response
- API responses remain `private, no-store` per AECI-43 — only the SSR HTML is cached
- Cache invalidation helper (Worker route + admin token) for tag-based purges
- Cache TTLs per route documented

**Cross-cutting:**

- SEO foundations: per-page `<title>`, `<meta description>`, canonical URL, `og:` tags, JSON-LD for product and vendor (integrations defer to Stage 2), sitemap.xml served from the SSR Worker
- 404 page for not-found slugs (typed, i18n-wrapped, theme-aware)
- Breadcrumbs on every detail page
- Internal-link graph: every detail page links to its related entities so a visitor can reach any entity from any other in ≤ 3 clicks

### 3.2 Explicitly out of scope (deferred)

- Search / faceted filter UI (Phase 3 — Algolia)
- Home page (Phase 4 — needs stats pipeline)
- Auth, accounts, reviews submission/display (Phase 5)
- Claim form / correction form UI (Phase 6 — only the empty CTA button + the `vendor_requests` table land here)
- Admin UI (Phase 6)
- `profiles`, `reviews`, `stats_cache`, `page_views` tables (Phases 4–5)
- View-count badges on detail pages (Phase 4)
- Compare tool, comments, Q&A (Stage 2)
- Integration JSON-LD (Stage 2, contingent on MCP exposure direction) — ✅ **shipped in Stage 2 as AECI-518**, on the pair page that superseded `/integrations/:id`; the MCP contingency resolved as "no MCP surface" (§9.2 above, `STAGE_2_SPEC.md` §8.7)
- Sub-route pattern (`/vendors/:slug/details`, etc.) — considered and rejected; single page with sections is the pattern

---

## 4. Page inventory deltas from original §16

The original §16 Phase 2 listed: product detail, vendor detail, integration detail, three browse pages. This spec adds:

| Addition | Why |
|---|---|
| `/products`, `/vendors`, `/integrations` index pages | Without search until Phase 3, these are the only way a visitor can browse the catalog at all. Cheap to build as paginated lists; high value. |
| `/categories` (flat list of all categories) | Lets a visitor see the taxonomy at a glance. ~30 entries. Effectively free since data is already there. |
| 404 page | Slug typos and stale links are inevitable. Phase 2 is when public URLs go live. |
| `sitemap.xml` | SEO foundation. Phase 2's whole milestone is invisible to search engines without it. |
| Per-page JSON-LD (product + vendor) | Turns each detail page into a structured data card for Google. |
| Tag-based cache invalidation Worker endpoint | The mechanism for cache purge that later phases will need. |
| `POST /api/page-views` (no-op in Phase 2) | Capture hook in place so Phase 4 doesn't have to retrofit it. |

---

## 5. Data model additions

Only `vendor_requests` lands in Phase 2.

**Why not the other four** (`profiles`, `reviews`, `stats_cache`, `page_views`):

- `profiles` + `reviews` — Phase 5 (auth). No reader in Phase 2.
- `stats_cache` — Phase 4 (home page). No reader in Phase 2.
- `page_views` — Phase 4. The capture endpoint exists in Phase 2 but is a no-op; Phase 4 lands the table and writes.

**Why `vendor_requests` ships now** even though the forms are Phase 6:

1. Claim and Correction CTA buttons appear on every product and vendor detail page from day one (placeholder routes in Phase 2; full forms in Phase 6).
2. RLS policy authoring is materially simpler when all admin-only tables are introduced together.
3. The schema can be reviewed once with all data-model decisions instead of revisiting it in Phase 6.

### 5.1 `vendor_requests` schema

Canonical column list for Phase 2 (mirrored in `DATABASE_SCHEMA.md` §8.1). Decisions baked in here:

```
vendor_requests
  id                 uuid pk
  kind               enum: claim | correction
  target_type        enum: product | vendor
  target_id          uuid  // loose FK, see §5.2
  submitter_email    text not null
  submitter_name     text
  submitter_role     text
  submitter_linkedin_url text                      // AECI-847: claim-only identity signal, host-anchored to linkedin.com
  domain_match       enum: pending | match | no_match | manual_review
  body               text not null
  source_url         text                          // for corrections: where the discrepancy was observed
  status             enum: open | in_review | resolved | rejected
  linear_issue_id    text                          // populated when a Worker (Phase 6) creates the Linear issue
  created_at         timestamptz default now()
  resolved_at        timestamptz
  resolved_by        uuid references profiles(id) on delete set null
```

### 5.2 FK shape decision

**Decision: loose polymorphic FK** — `(target_type, target_id)` with a CHECK constraint enforcing `target_type IN ('product', 'vendor')`. No hard FK on `target_id`.

Rationale: polymorphic nullable columns (`product_id` + `vendor_id`) work for two target types but don't scale if Stage 2 adds claim/correction for integrations or vendor categories. Loose stays flexible. Cost: application-level referential checks. Worth it.

Application-level rule: on insert, verify `target_id` exists in the table referenced by `target_type`. Implemented in the Phase 6 form submission handler; Phase 2 only ships the table + RLS, no inserts yet from the public surface.

### 5.3 RLS

Admin-only read/write. PostgREST `GRANT` baseline excludes this table from `anon`. Per `AUTH_AND_RLS.md` §1, the table is added to the deny-by-default list explicitly. The Worker writes to it via the privileged Postgres role (Phase 6 form handlers).

---

## 6. Slug strategy

The schema in AECI-39 included a `slug` column on `products` and `vendors`. Phase 2 decides the *shape* of those slugs and backfills values.

### 6.1 Decision: flat, globally unique

URLs are `/products/{slug}` and `/vendors/{slug}`. Both are globally unique within their entity type.

| Pattern | Decision |
|---|---|
| `/products/{slug}` (flat) | **Chosen** |
| `/products/{vendor-slug}/{product-slug}` (nested) | Rejected — too brittle (vendor rename breaks every product URL), heavier internal-link burden |
| `/products/{slug}-{shortid}` (Stripe-style) | Rejected — ugly, SEO-hostile |

Collision handling: on collision at insert time, append a vendor-derived suffix (e.g. `procore` first, then `procore-by-asite` if a second vendor releases something named "Procore"). On further collision, append `-2`, `-3`, etc. Logic lives in `packages/shared/src/slug.ts`.

### 6.2 Slug immutability

Slugs are **immutable by default**. Renaming a product does not change its slug.

Admin tooling (Phase 6) gets an explicit "rename slug" action that creates a 301 redirect from the old slug to the new one. This is the documented escape hatch for rare cases (genuine vendor rebrand, typo in original slug). It is not a free-for-all rename.

Phase 2 ships only the immutability default; the rename action and redirect table are Phase 6.

> **Stale as written — corrected 2026-09-11, half of it closed 2026-09-15.** Phase 6 shipped
> **without** the rename action and without the redirect table. The immutability default did ship and
> works: promote's update branch reuses the existing slug (`apps/api/src/routes/promote.ts:1892`), so a
> rename never breaks a URL. What was missing is the escape hatch for the cases immutability cannot
> cover — N:1 consolidation and a genuine vendor rebrand.
>
> **The redirect table now exists.** **AECI-978** built it as `slug_redirects`
> (`docs/DATABASE_SCHEMA.md` §4.3b) — option B of **`docs/STAGE_3_SPEC.md` §2.6**, pulled forward
> under that section's prod-fix rider when Autodesk Construction Cloud's retirement was about to 404
> a live product page. The product and vendor detail resolvers consult it on their not-found branch
> and answer 301. Both hardcoded stand-ins this banner used to name are gone: AECI-978 moved
> `/vendors/bluebeam` → `/vendors/nemetschek-group` into the table, and **AECI-979** moved
> `/categories/reality-capture-scan-to-bim` (AECI-926) there too, once the taxonomy browse resolver
> learned to read the map.
>
> **Two things this section promised are still unbuilt.** The admin **"rename slug" action** — rows
> are seeded by migration or inserted by an operator, with no UI. Since AECI-1960 the operator path is
> one command, `ops:rename-slug`, which writes the rename, the redirect and the audit row in one batch
> (`docs/runbooks/catalog.md` "Rename a live slug"). And the **search-recall** half this
> section never considered: an immutable slug keeps the URL alive but does nothing for a reader who
> searches the *old name*. That is option A of §2.6 and it is still unchosen (**AECI-863**).

### 6.3 Slug generator

In `packages/shared/src/slug.ts`:

- Lowercase, ASCII-fold (`Procoré` → `procore`)
- Replace non-alphanumeric runs with `-`
- Trim leading / trailing `-`
- Reject a fixed list of reserved words: `api`, `admin`, `products`, `vendors`, `integrations`, `categories`, `audiences`, `disciplines`, `phases`, `claim`, `correction`, `404`, `sitemap.xml`, `robots.txt`
- On collision, append vendor-slug suffix; on further collision, append `-2`, `-3`

### 6.4 Backfill / normalization

AECI-39 (baseline migration) shipped `products.slug` and `vendors.slug` as `NOT NULL` with a UNIQUE index, so there are no `slug IS NULL` rows to fill. The Phase 2.7 script in `apps/api/scripts/backfill-slugs.ts` is therefore a **slug-normalization pass**: it reads every product and vendor, recomputes `slugify(displayName)` via `packages/shared/src/slug.ts`, and writes the result back when the stored slug differs from the canonical form. Collisions are resolved through `disambiguateSlug` (vendor-suffix path, then numeric). Vendors are processed before products so a vendor's post-normalization slug is available when a product needs the vendor-suffix path.

Idempotent: rows already at canonical slugs are SKIPPED. Re-running on a clean DB produces zero writes. A `--dry-run` flag prints the planned writes without executing them. Reserved-word collisions (e.g. a product literally named "Admin") and empty-name inputs are logged as `ERRORED` and require a human rename + re-run.

Runs through the privileged Postgres role (Prisma Accelerate is configured with the service-role connection string), bypassing RLS by design.

```bash
pnpm --filter @aeci/api db:backfill-slugs -- --dry-run   # plan
pnpm --filter @aeci/api db:backfill-slugs                # apply
```

The accompanying migration `20260524100000_phase_2_slug_unique/migration.sql` is an idempotent guard that re-asserts the unique indexes via `CREATE UNIQUE INDEX IF NOT EXISTS`. The constraint already exists from baseline; the migration documents the §6.4 contract and survives a fresh DB build that for any reason skipped the baseline indexes.

### 6.5 Integrations: no slug

Integrations are accessed by record ID (`/integrations/:id`). The detail page title is `"{source} → {target}"`.

---

## 7. API contracts

All public endpoints expose only what the SSR Worker needs to render a page. **No public API surface** means the API Worker is not a separately-exposed, documented, or versioned API product (no OpenAPI, no codegen) and has no public ingress on its own hostname (`workers_dev:false`); the SSR Worker reaches it via `env.API.fetch(...)` (service binding). It does **not** mean browser code may never read `/api/*`: the SSR Worker re-proxies `/api/*` same-origin (ADR 0001 §Consequences), and hydrated client code uses it — the index pages fetch their lists via `httpResource`, and the detail/browse resolvers fetch on a client-navigation `TransferState` miss (AECI-151). Write routes carry per-endpoint auth; read GETs are public by construction.

Per `API_CONTRACTS.md` §2, contracts are TypeScript types + Zod schemas in `packages/shared/`. No OpenAPI, no codegen.

### 7.1 Endpoint shapes

```
GET /api/products
  query: ?page=1&perPage=24&sort=created|name|updated|rating|reviews   (default: created DESC)
  → { data: ProductListItem[], page, perPage, total }

GET /api/products/:slug
  → ProductDetail | 404

GET /api/vendors
  query: same as products (default sort: created DESC)
  → { data: VendorListItem[], page, perPage, total }

GET /api/vendors/:slug
  → VendorDetail | 404

GET /api/integrations          (retired 2026-12-07, AECI-2394)
  query: ?page=1&perPage=24&sort=name|created (default: name ASC)
         &sourceProductId=&targetProductId=
  → { data: IntegrationListItem[], page, perPage, total }

GET /api/integrations/:id
  → IntegrationDetail | 404

GET /api/categories
  → { data: TaxonomyTermWithCount[] }   // count of products in each

GET /api/categories/:slug → CategoryDetail
GET /api/audiences/:slug → AudienceDetail
GET /api/phases/:slug → PhaseDetail
GET /api/taxonomy → { categories, audiences, phases }

POST /api/page-views
  body: { route: string, entity_type?: string, entity_id?: string }
  → 204 (Phase 2: no-op; Phase 4: writes to page_views)
```

### 7.2 Hydration depth

Each detail response hydrates relations the page actually displays. **Detail pages do not chain-fetch.** If the product detail page shows the vendor, the API embeds the vendor's display fields (name, slug, logo_url) — it doesn't return only the vendor ID.

Hydration rules per response shape are documented in `API_CONTRACTS.md` §3.

Not every `ProductDetail` field is a hydrated relation. `usefulness` (`ProductUsefulness | null`) is embedded **narrative** content — value text grouped by audience and by project phase — and is **distinct from** the `audiences`/`phases` taxonomy facets, which are `LinkRef[]` join-table links answering "who is this for?" / "which lifecycle stage?". A usefulness group is keyed by the same taxonomy `slug` (so the display can link a group back to its facet browse page), but the group's `points` are free-form prose stored on the product, not a taxonomy relation. `usefulness` is `null` when the source has no value for either facet. The canonical shape lives in `API_CONTRACTS.md` §5.1; the stored column in `DATABASE_SCHEMA.md` §4.2; the promote payload in `REVIEW_APP_PROMOTE_API.md` §3.3. The product detail page renders this section under the heading **"How teams use it"** (sentence case per `PRODUCT.md`).

### 7.3 Pagination

- Page-based (not cursor) for Phase 2. Catalog is small; simple is fine.
- `perPage` capped at 100 server-side.
- `total` is returned but expensive on large tables; we accept that for Stage 1.

### 7.4 Sort defaults

- `/products`, `/vendors`: **`created DESC`** ("newest first") — gives a sense of liveliness, surfaces fresh content
- `/integrations`: **`name ASC`** — since names are `"Source → Target"`, alphabetical groups by source product, which is useful for browsing

**Review-driven product sorts** (every product listing — the `/products` index and the four taxonomy browse pages, which share one option set since AECI-657): `rating` ("Highest rated") and `reviews` ("Most reviewed"), both **DESC**. For `rating`, products whose average is withheld by the §5.5 ≥5-review gate sort **last** (the orderBy nulls the sort key below the threshold, so a lone 5★ review can't top a well-reviewed 4.8★ product). Both are mostly inert until reviews accumulate post-launch, but ship now so the option is ready. Vendors do not expose these (no vendor rating field; no live `/vendors` list).

**Catalog-driven product sort** (AECI-657): `integrations` ("Most integrations"), **DESC** on the denormalized `products.integration_count`. `STAGE_1_SPEC.md` §4.5 named it alongside alphabetical and most-reviewed for the browse pages, and it was the one of the three with no implementation anywhere. No visibility gate applies — unlike `rating`, the count is shown on every card (zero included, as "Not yet connected"), so the ranking always matches what the reader sees.

**Retired (AECI-636 PR-B, 2026-09-22).** `integrations` is no longer a product sort. `ProductSortSchema` drops it, leaving five keys: `created`, `name`, `updated`, `rating`, `reviews`. The API maps the retired value to the default `created` before validation, so an old `?sort=integrations` returns the default order and never a 400. The listing toolbar no longer offers the option. `integration_count` stays on every card and stays a filter.

**Collation — `name ASC` means case-insensitive (AECI-825).** §7.4 fixed the field and the direction and said nothing about collation, so the implementation inherited SQLite's `BINARY` default and let case decide: `ADP Workforce Now` ranked above `Access Coins Evo`, and `eSUB` / `iSqFt` / `openBIM` sorted after `Zoho`. Every text `ORDER BY` now folds case through `textAsc` in `apps/api/src/lib/collation.ts`. That was `COLLATE NOCASE` on SQLite. On the Postgres flip branch it is `lower(col)`, with no column `COLLATE` (ADR 0065, draft). Direction and default per-entity key are unchanged. One knock-on: the folded key reports `ADP` and `adp` as EQUAL, so the AECI-99 `id ASC` tiebreaker is now what keeps a paginated list total rather than merely defensive. See `API_CONTRACTS.md` §3.2 for the full rule, including the Algolia and in-memory halves.

**Rating display on cards/tables.** The product table rows, the card-grid tiles, and the `/search` product cards surface the **gated overall rating** via `RatingSummary` (`<aec-rating-summary>`, `DESIGN.md` § Rating summary) — a numeral-forward gold-star + average + review-count unit, shown only at ≥5 approved reviews (the same §5.5 gate, now applied on the **list** mapper too, not just detail). Below the gate the table cell shows an en-dash and the grid/search cards omit the line. This closes the 2026-06-12 trust-audit P0 ("zero social-proof on cards") and gives the two sorts above a visible counterpart. Vendors/integrations have no rating field, so they show no rating.

---

## 8. Edge caching with tags

### 8.1 Plan availability note

Cache-Tag purge is available on all Cloudflare plans as of April 2025. The Pro plan rate limits (token bucket) are adequate for Phase 2's expected purge volume.

### 8.2 Tag vocabulary

Cache-Tag values are comma-separated strings, ≤ 16 KB per response, no spaces. Since AECI-2025 a page whose tags would pass Cloudflare's limits (16 KB, 1,000 tags, 1,024 characters a tag) never fails: it keeps its most important tags and is cached for 60 s, or is not stored at all. `CACHE_STRATEGY.md` §3 rule 11 governs.

| Tag | Attached to |
|---|---|
| `product:{slug}` | The product detail page for that slug |
| `vendor:{slug}` | The vendor detail page for that slug |
| `integration:{id}` | The integration detail page |
| `category:{slug}` | Category browse page |
| `audience:{slug}` | Audience browse page |
| `phase:{slug}` | Project phase browse page |
| `taxonomy` | Any page that displays the full taxonomy (nav, footer, /categories) |
| `index:products` / `index:categories` | The respective index pages. (AECI-165 removed the `/vendors` and `/integrations` index pages, so `index:vendors` / `index:integrations` are no longer emitted.) |
| `sitemap` | sitemap.xml |
| `route:detail` / `route:index` / `route:browse` | Coarse-grained tags for bulk invalidation in incidents |

Every cacheable response carries **at minimum**:

- One entity-specific tag (e.g. `product:procore`)
- One route-class tag (e.g. `route:detail`)
- Tags for every entity *embedded* in the response (a product page references its vendor → also tags `vendor:{vendor-slug}` so editing the vendor invalidates affected product pages)

### 8.3 TTLs (Cache-Control: `max-age` / `s-maxage`)

| Route class | `max-age` (browser) | `s-maxage` (edge) |
|---|---|---|
| Detail pages | 0 | 900 (15 min) |
| Browse pages (category / audience / phase) | 0 | 300 (5 min) |
| Index pages | 0 | 300 (5 min) |
| Taxonomy fetch (`/taxonomy`) | 0 | 3600 (1 hr) |
| sitemap.xml | 0 | 3600 |
| robots.txt | 86400 | 86400 |
| 404 | 0 | 60 |

Per AECI-43, API responses themselves remain `private, no-store`. Only SSR HTML is cached.

### 8.4 Invalidation mechanism

> **Superseded — see `docs/CACHE_STRATEGY.md` §5 / [ADR 0020](adr/0020-workers-cache-and-queue-purge.md).** This describes Phase 2's original transport: `POST /admin/purge` calling Cloudflare's zone **purge-by-tag API**. The AECI-314 Workers Cache migration replaced that transport — `/admin/purge` now purges **in-process** via native `ctx.cache.purge()`, and cross-Worker producers (promote / moderation / the tier-copy workflow) enqueue onto the `aeci-cache-purge-{env}` Cloudflare Queue whose SSR consumer purges. The zone HTTP purge is inert against native Workers Cache. The `Cache-Tag` vocabulary and the endpoint's auth (`ADMIN_PURGE_TOKEN`) carry over unchanged. The rest of this section is kept as the historical Phase 2 record.

A `POST /admin/purge` endpoint on the SSR Worker:

- Authenticates via a long-lived admin token (Wrangler secret named `ADMIN_PURGE_TOKEN`)
- Body: `{ tags: string[] }`
- Calls Cloudflare's purge-by-tag API for the zone
- Batches and respects Pro plan rate limits (token bucket per account)
- Logs to Datadog

Auth: Wrangler secret in Phase 2. **Migrate to Cloudflare Access in Phase 6** when admin tooling expands and there are multiple admin endpoints behind the same auth boundary.

Callers in Phase 2:
- Manual incident response (curl)
- Future admin tooling (Phase 6) — direct call from admin Workers, not n8n

Phase 2 ships the endpoint plus a working manual purge. Automated callers (e.g. Supabase webhook on row update) are Phase 4+.

### 8.5 Cookie / cache hygiene

Already established in AECI-35 / AECI-41 (cookie stripping on cacheable routes). Phase 2 inherits this; no new work. Theme is applied client-side post-hydration so the cached HTML stays neutral.

### 8.6 SEO header set

In addition to caching headers, every cacheable response carries:

- `Vary: Accept-Language` (URL-prefix locale dispatch handles the actual variance, but the header tells well-behaved proxies)
- `Link: </sitemap.xml>; rel=sitemap`
- `Content-Security-Policy` — defined and first emitted in AECI-89 (the "existing from Phase 1" framing predated the actual implementation). The policy and its rationale live in `CACHE_STRATEGY.md` §7 and `apps/web/src/server/seo-headers.ts`.
- `Referrer-Policy` and `Permissions-Policy` — added in AECI-1478. Unlike `Vary` and `Link`, these two and the CSP are also set on non-cacheable SSR renders. `CACHE_STRATEGY.md` §7 is the current list.

---

## 9. SEO & metadata

### 9.1 Per-page metadata

Every page sets:

- `<title>` — page-specific. The separator is a **middot**, not an em dash: `MetaService` appends
  the one `$localize`d suffix `" · AEC Integrations"` to a `name` the caller supplies; for browse
  kinds the service first composes `"{name} tools"` (`@@meta.browseTitleName`). (This bullet said
  "—" from Phase 2 until AECI-802 corrected it; the code has emitted `·` since AECI-51, and an em
  dash in an `apps/web` string literal is now an ESLint error.) The `name` per surface:

  | Surface | `name` | Shorter wordings (`titleFallbacks`) | Rendered `<title>` |
  |---|---|---|---|
  | Product detail | `{name} integrations` | the bare product name | `Connecteam integrations · AEC Integrations` |
  | Vendor detail | `{name} products and integrations` | `{name} integrations` (`@@vendors.detail.meta.titleShort`), then the bare company name | `Autodesk products and integrations · AEC Integrations` |
  | Product-PAIR | `{context} integrations with {other}` (`@@pair.meta.title.directional`, orientation-framed since AECI-340) | `{context} + {other} integrations` (`@@pair.meta.titleShort.directional`), then `{context} + {other}` (`@@pair.meta.titleNames`) | `Revit integrations with Procore · AEC Integrations`; a long pair renders `Arcoro Workforce Management + Procore Project Management` |
  | Taxonomy browse | `{term} tools` | the bare term (added by `MetaService`) | `Scheduling tools · AEC Integrations` |
  | Index (`/products`, `/categories`, …) | the facet name | none | `Products · AEC Integrations` |

  **Title budget: 60 characters** (`TITLE_MAX_LENGTH`, `core/meta.helpers.ts`; AECI-1055, 2026-11-09).
  No rendered `<title>` is longer than 60 characters unless the shortest wording is over 60 on its
  own. On a pair, the shortest wording is the two product names alone. Google truncates a result
  title near 60 characters by pixel width. It cuts the end, and on a pair the end is the second
  product name, which is the half that matches the query. Bing's "Title too long" rule (70 or
  more) is met as a side effect.

  `fitTitle` applies a degradation ladder. The first rung that fits wins:

  1. `name` plus the ` · AEC Integrations` suffix;
  2. `name` alone, with the brand suffix dropped;
  3. each shorter wording, in the order the resolver passed them (`SetEntityMetaInput.titleFallbacks`);
  4. when nothing fits, the last wording, emitted whole.

  Nothing is ever cut mid-word. Each rung is a whole phrase the resolver composed and `$localize`d.
  A bare-name rung adds no words, so it has no message id. Both product names stay whole on every
  pair rung. The brand goes first because `og:site_name` and the result URL already carry it.
  `og:title` follows the `<title>`. JSON-LD keeps the full `name`, because structured data states
  the entity and is not a results-page string. The browse " tools" infix is composed into `name`
  (`@@meta.browseTitleName`), not the suffix, so a long category title sheds the brand before
  "tools". The static home title (`@@meta.homeTitle`) is held under the budget by hand:
  `AEC Integrations: the independent integration directory` (55). It keeps the brand at the front
  because Google reads the home `<title>` when it picks the site name (`STAGE_1_SPEC.md` §20.3).
  *(History: #991 set a 70-character cap that only dropped the suffix, for Bing. AECI-1055 lowered it
  to 60 and added rungs 3 and 4. The edge TTL for detail pages is 15 minutes (`CACHE_STRATEGY.md`
  §4), so cached titles change without a purge.)*

  **The product and vendor modifiers landed in AECI-802 (2026-09-09)** and are the point of that
  issue: a `<title>` carrying only the vendor's brand competes with the vendor's own domain for a
  pure brand query, which a directory loses by definition, and matches no long-tail phrase at all.
  Both are composed in their **resolver** (`productMetaName` / `vendorMetaName`), not in
  `MetaService` — the service's only title fork is `isBrowseKind`, so branching there would move the
  pair, browse and index titles too. `products-pair.resolver.ts` established that seam.
- `<meta name="description">` — a **four-rung ladder**, first match wins (AECI-802, 2026-09-09).
  Before that issue rungs 1 and 4 were the whole rule and every non-connector entity shipped its
  vendor's own blurb: text the vendor already publishes on its own site and on every competing
  directory, which is precisely the aggregator signature the 2026 core updates demoted.

  1. **The connector variant** (AECI-707, 2026-08-31) — a product whose `product_role` is
     `connector` and which reaches at least one catalog product gets a computed, reach-shaped
     sentence, so the page targets *"«connector» for construction"*-class queries its vendor-written
     description does not. Unchanged by AECI-802. Governing contract: `docs/STAGE_1_5_SPEC.md` §13.6.
  2. **A sentence composed from our own catalog data**, when there is data to compose from:
     - Product, when `integration_count > 0` and at least one partner product resolves —
       *"Connecteam has 5 integrations in the AEC stack, including Jobber, QuickBooks Online and
       Xero."*
     - Vendor, when `product_count > 0` and at least one product resolves —
       *"Autodesk publishes 12 products in the AEC directory, including Revit, AutoCAD and
       Civil 3D."*

     Then a trust line, *"Independent data, compiled and curated by AEC Integrations."*, appended
     **only when the whole string stays within 155 characters**. The name list shrinks from three to
     one before the trust line is dropped: a named partner is worth more in a snippet than
     boilerplate that is byte-identical on every page.
  3. **The entity's own description**, truncated to ~155 chars — the pre-AECI-802 rule, now reached
     only by an entity with nothing to compose from. It is still unique text, and a composed
     sentence there would only advertise the absence. **On a product it is
     `summary ?? description`** (AECI-2198, ruling 3, 2026-11-26): the one-line summary
     is at most 155 characters, so it fits whole. The composed sentence stays rung 2 above it. A
     summary AECi hid while it checks it arrives masked to `null`, so the rung falls
     back to `description`. `default_meta_description` reads both columns.
  4. `@@meta.defaultDescription`. Last resort, and now genuinely last.

  Four rules the ladder must keep:

  - **The JSON-LD `description` is NOT varied by any of this.** `buildProductJsonLd` /
    `buildVendorJsonLd` read the raw entity `description`: structured data states a factual entity
    property, a meta description is a SERP snippet. §13.6 is explicit on the point.
  - **The product number is `integration_count`**, the denormalized column, so the snippet agrees
    with the product card, the hero `IntegrationStat`, the Algolia numeric facet and both sort
    replicas. *(AECI-636 PR-B, 2026-09-22: both "Most integrations" sort replicas were retired,
    so only the facet remains on the Algolia side.)* Deriving a separate figure here would add a fifteenth site to the
    `docs/STAGE_1_5_SPEC.md` §13.5 count lockstep for no reader benefit.
  - **The vendor number is `product_count`, never `integration_count`.** A vendor's
    `integration_count` counts integrations that vendor *built* (`built_by_vendor_id`), not
    integrations across its products, and it is zero for almost every vendor.
    *(AECI-1897, 2026-11-23: the public vendor `integration_count` now counts the distinct live
    integrations touching any of the vendor's products, so that reason no longer holds. The
    snippet still uses `product_count`. Changing it is a separate SEO decision.)*
  - **The trust line must not claim verification.** `/methodology` states that vendor accounts opened in
    September 2026, that most claims and integrations are still recorded by AEC Integrations, and
    that readers will see "Listed by AEC Integrations" nearly everywhere (wording since AECI-1142; "Unverified · AECi" from AECI-1023) (`STAGE_2_5_SPEC.md` §7.1). A snippet saying
    "vendor-verified" would contradict our own trust page on every indexed URL. When the first seat
    is granted this line becomes revisable, alongside the other edits §7.1 records as owed.

  Composition split: the budget arithmetic and the name lists are pure functions in
  `apps/web/src/app/core/meta.helpers.ts` (`integrationPartnerNames`, `vendorProductNames`,
  `formatNameList`, `composeEntityDescription`), unit-tested under plain Node in
  `meta.helpers.spec.ts`. The `$localize` sentences live in the resolvers, and the shared trust line
  in `core/meta-copy.ts`, because `meta.helpers.ts` is deliberately Angular-free.
  *(AECI-636 PR-B, 2026-09-22: `vendorProductNames` now picks product names in case-insensitive
  name order, not by integration count.)*

  Both name lists order through `compareText` (`@aeci/shared/text-sort`, §20a of
  `ANGULAR_STYLE_GUIDE.md`). That is not a style preference here: the API returns the integration
  relations and the vendor's product list unordered, `applyMeta` composes the string under the SSR
  Worker and again in the browser on every client navigation, and the result is baked into a
  URL-keyed edge cache entry. A pinned, total-order collation is what makes one URL produce one
  description.

  **Uniqueness (AECI-1056, 2026-11-09).** Every indexable page should carry its own `<title>` and
  its own meta description. Search engines read duplicates as a low-quality signal and rewrite
  them. Nothing in the render path can enforce this, because the inputs are catalog data. So the
  daily data-quality job checks the inputs instead (`apps/api/src/lib/data-quality.ts`, both
  `warn`, listed in `ADMIN_PANEL_SPEC.md` §14.1):

  - **`duplicate_page_titles`** groups products, and separately vendors, by name ignoring case
    and outer spaces. Products group across vendors. Every product and vendor is in the sitemap,
    so a group of two is two indexable pages with one title. A product collision is also a
    product-PAIR collision, because the pair title is composed from two product names. Product and
    vendor titles cannot collide with each other: their modifiers differ.
  - **`default_meta_description`** lists products and vendors that reach rung 4. It mirrors the
    two resolvers' ladders (`productMetaDescription`, `vendorMetaDescription`), so **a change to
    the ladder must move that predicate in the same PR.** It reads rung 2 from
    `integration_count` / the product count and does not re-check that a partner name resolves.
    A stale count is a count-drift defect, not a metadata one.

  Taxonomy browse pages are covered by `taxonomy_missing_description` (`error`). Not checked:
  two entities on rung 3 with byte-identical blurbs, and two facets with a same-named term (both
  render `{term} tools`). The fix for a finding is upstream. Rename or describe the record in the
  review app (a `REVIEW - ` issue), or for an owned record ask the vendor.
- `<link rel="canonical">` — the canonical URL for this entity (no query params, with **one** exception: `?page=` on the paginated listings — see §9.1a). The base is the **serving origin** (self-referential, multi-host), **not** a hardcoded apex: each host canonicalises to itself. `MetaService` builds it via `apps/web/src/app/core/canonical.ts` → `canonicalUrl()` (server: SSR `REQUEST` origin; client: `location.origin`; canonical `www.` host only as the no-request fallback — ADR 0011 amendment 2026-07-05). See **ADR 0011** for the rationale (future-proofs the pre-launch `demo.aecintegrations.com` → apex/www promotion; non-prod hosts are Cloudflare-Access-gated so their self-canonicals never reach the public index). Exceptions: the 404 page self-references the requested URL, and the `/preview/*` design samples keep a fixed `www.` canonical.
- Open Graph: `og:title`, `og:description`, `og:url` (same serving-origin canonical as above), `og:type`, `og:image` (logo where available, otherwise default OG image). *Amended 2026-11-06 (AECI-1618, ADR 0051): an unclaimed vendor or product uses the default image, and its JSON-LD carries no logo or image (`shareableLogo` in `meta.helpers.ts`).* *Amended 2026-11-09 (AECI-783): the default image is a rendered 1200×630 PNG (`/branding/default-og.png`, source `apps/web/scripts/default-og-template.html`, regenerate with `pnpm --filter @aeci/web og:default`). Every `og:image` and `twitter:image`, on every route, is an absolute URL against the serving origin, and is never an SVG. `resolveOgImage` in `meta.helpers.ts` enforces both: a relative path (an uploaded `/api/logos/…` logo included) is prefixed with the origin, and an SVG logo falls back to the default card. Scrapers need an absolute URL and reject SVG, so either fault previews with no image.*
  `og:locale` is derived from the active `LOCALE_ID` (`en-US` → `en_US`, `ogLocaleFor` in `meta.helpers.ts`). `og:site_name` is static in `apps/web/src/index.html`, not set per page. Stage 1 Spec §20.4 is the full tag list (AECI-786).
- Twitter card equivalents. No `twitter:site`: AECi has no X account (AECI-786).

Implementation: a `MetaService` in `apps/web/src/app/core/` that pages call from their resolver. SSR sets the `<head>` tags before sending HTML; on an in-app client navigation the resolver re-applies them so the SPA's head (title/canonical/OG/JSON-LD) stays correct (idempotent upserts; AECI-151). `MetaService` is platform-agnostic — the platform decision lives in the resolver callers, not the service.

### 9.1a Paginated listings self-canonicalise (AECI-803, 2026-09-09)

**`page` is the one query param allowed into a canonical.** `/products?page=2` and
`/{categories,audiences,phases,trades}/:slug?page=2` emit a **self-referential** canonical
(`https://www.aecintegrations.com/products?page=2`), not a pointer back at page 1. Google's guidance
for a paginated series is a self-canonical per page; pointing page 2 at page 1 tells the crawler page 2
is not canonical content, which can suppress crawling of what is on it. The trail is real and crawlable
— `<aec-pagination-footer>` renders a genuine `?page=N+1` anchor as its no-JS floor, and
`createPaginatedIndexResolver` server-renders the requested page (§7.3, AECI-746).

Scope is **exactly those five routes**. They are the only consumers of `createPaginatedIndex`; nothing
else reads `?page=`. `/search` is `noindex`, the taxonomy *index* pages are flat term grids, and detail
and product-PAIR routes have no pagination and keep stripping the whole query.

**Everything else stays stripped**, `sort` and the four facet ids included. Their controls are a
`<select>` and buttons, so no `href` leads to those URLs, they are not in the index, and they must not
become canonical targets. Two consequences are accepted rather than worked around:

- `?sort=name&page=2` canonicalises to `?page=2`, which is a different set of products. That is no
  worse than the pre-AECI-803 behaviour, which pointed it at page 1 of the default sort, and no
  crawler can reach either URL.
- An out-of-range `?page=99` self-canonicalises. `setEntityMeta` runs at controller construction,
  before the listing response arrives, so the canonical cannot depend on the total page count. No link
  leads there.

`?page=1`, `?page=0` and `?page=abc` all canonicalise to the **bare** path — page 1 and the absent
param are the same document, and the clamp is `parseIndexPage` (`shared/paginated-index/paginated-index-request.ts`),
imported rather than re-derived so the canonical and the fetched page cannot disagree about what
`?page=abc` means.

**This is a cache decision as much as an SEO one.** The canonical is baked into the edge-cached HTML, so
an allowlisted canonical param MUST also be in `LISTING_CACHE_KEY_PARAMS` (`apps/web/src/app/core/listing-cache-key-params.ts`)
or two URLs differing only in that param share one entry and the first render's canonical is served to
both. `page` already is. `utm_*` is the live counter-example: absent from both lists, so `?utm_source=x&page=2`
and `?page=2` share an entry and correctly emit one canonical. See `CACHE_STRATEGY.md` §4a.

Code: `listingCanonicalUrl()` in `apps/web/src/app/core/canonical.ts` composes it;
`CANONICAL_QUERY_ALLOWLIST` + `stripQueryParamsExcept()` in `core/meta.helpers.ts` are what let it
survive `MetaService.setEntityMeta`. Every other `MetaService` canonical path keeps the full strip.
`og:url` follows the canonical. **No `rel="prev"` / `rel="next"`** is emitted — Google dropped them as
an indexing signal in 2019; re-open only with a Bing-specific reason.

**The canonical follows `?page=` on a client navigation too (AECI-1904, 2026-11-20).** The router reuses
the listing component, so a navigation from `/products?page=2` to `/products` used to leave the live
head on `?page=2`. The taxonomy resolver does not re-run on a query-only navigation either. Each of
the five routes passes `canonicalPath` to `createPaginatedIndex`, whose effect rebuilds the canonical
and `og:url` from the URL's `?page=` through `MetaService.setListingCanonical`. Its first run writes
what the server rendered, so hydration does not drift. Append mode's "Load more" never writes `?page=`,
so it never moves the canonical. Server HTML is unchanged.

### 9.2 JSON-LD

- **Product detail**: `schema.org/SoftwareApplication` with `name`, `description`, `url`, `applicationCategory`, `applicationSubCategory`, `offers` (link to vendor site), `operatingSystem` if known
  - **`offers` is deferred to AECI-68.** Not emitted in the current implementation — it needs a vendor-site URL that `VendorLink` does not yet carry. `buildProductJsonLd` (`apps/web/src/app/core/meta.helpers.ts`) omits it until `VendorLink.website` lands (AECI-68), which will populate `offers.url`.
  - **`operatingSystem` is out of scope for Phase 2.** No product field carries OS data, so the `if known` condition is never satisfied and the field is not emitted. No tracking issue.
  - **`@id` added in AECI-518.** `buildProductJsonLd(product, canonical)` takes the page's canonical as a second argument purely to compose the node's `@id` via `productLdId(origin, slug)`. That URI is what the product-PAIR page's `about[]` entries reference, so the two blocks describe **one** entity — both sides must compose it through that helper, since a hand-built string would silently yield two unrelated nodes instead of failing.
- **Vendor detail**: `schema.org/Organization` with `name`, `url`, `logo`, `foundingDate`, `address` (if HQ known). `logo` is omitted while the vendor is unclaimed (AECI-1618, ADR 0051).
- **Integration detail**: **No JSON-LD in Phase 2.** No clean schema.org type exists; revisit in Stage 2 once MCP exposure direction is clearer.
  - ✅ **Resolved in Stage 2 — AECI-518 (2026-08-20).** The "revisit once MCP exposure direction is clearer" precondition resolved the *other* way: `STAGE_2_SPEC.md` §9 keeps a public/partner write-API product out of Stage 2, so there is no MCP surface to model against and the type was decided on SEO merit alone. The observation above was right — schema.org has no *integration* type, and the page is not itself a `SoftwareApplication` — so the shipped shape is a **`schema.org/WebPage` whose `about` names both endpoint products** (each a nested `SoftwareApplication` whose `@id` is the one the product detail page publishes, so the two describe one entity) plus a sibling **`BreadcrumbList`** mirroring the visible trail. Emitted only when the page is indexable. Note the surface moved: the Stage 1.5 **product-PAIR page** (`/products/:contextSlug/integrations/:otherSlug`) superseded `/integrations/:id`, which now 301s. `ItemList`, `FAQPage`, and `SoftwareApplication`-as-main-entity were considered and rejected — the reasoning and the full contract are **`STAGE_2_SPEC.md` §8.7**; the code is `buildPairJsonLd` / `buildPairBreadcrumbLd` in `apps/web/src/app/core/meta.helpers.ts`.

### 9.3 sitemap.xml

Served from the SSR Worker at `/sitemap.xml`. Generated on-request, cached 1hr per §8.3.

> **Superseded 2026-10-28 (AECI-1505).** The catalog part is no longer built per request. A cron job builds it into KV and the SSR route streams it. See `CACHE_STRATEGY.md` §5, "The sitemap rebuild", and `STAGE_1_SPEC.md` §20.1.

Contents:
- Every product slug
- Every vendor slug
- Every integration ID
- Every category, audience, phase slug
- Index pages

`<lastmod>` from the entity's `updated_at`. Priority defaults are fine.

### 9.4 robots.txt

Already exists from Phase 1. Phase 2 confirms it allows `/products`, `/vendors`, `/integrations`, `/categories`, `/audiences`, `/phases` and points to `/sitemap.xml`.

---

## 10. Internal-link graph

Every detail page links to its related entities. No detail page is a dead end.

| From | To |
|---|---|
| Product detail | Its vendor(s); each category, audience, phase; each integration as source or target (with the *other* product also linked); placeholder CTAs to Claim / Suggest Correction |
| Vendor detail | Each of its products; HQ (text); funding-stage badge if available |
| Integration detail | Source product, target product, built-by vendor (if set), powered-by product (if iPaaS), both products' vendors |
| Category browse | Each product in the category; back to `/categories` |
| Audience / phase browse | Same shape as category |
| Index pages | Each entity (paginated); pagination controls |

Visitor reachability: from any page, every other page is reachable in ≤ 3 hops. Validated as a Phase 2 acceptance check via a Playwright crawler.

---

## 11. UX & design

Defer to DESIGN.md and PRODUCT.md for token-level decisions and voice. Phase 2 page work uses the AECI-19 v0 → Angular workflow for each new page type.

### 11.1 Page templates

Three reusable Angular layout components (per `DESIGN.md` patterns):

- `DetailLayout` — full-width hero (name, vendor, key facts) above a two-column body + right-column metadata. The two-column split is **`lg:` and up** (`xl:` until AECI-853, 2026-09-10 — see `STAGE_1_5_SPEC.md` §13.3a for the arithmetic); below that the page is single-column, so the body's data tables keep the full content width. Single-column pages do **not** push the metadata to the foot: the body is split across a `body-lead` slot (About) and `body`, and the undocked sidebar renders between them, reformatted as a contained fact panel. The sticky in-page nav sits in its own `nav` slot, projected unwrapped above the grid so it stays pinned for the whole page (see `DESIGN.md` §"Layout shells")
- `BrowseLayout` — header strip + filter sidebar (Phase 3 placeholder) + grid of cards
- ~~`IndexLayout` — table-style listing with sort headers + pagination~~ **(deleted, AECI-657)**

> **`IndexLayout` no longer ships.** Its consumers were the `/vendors` and `/integrations` index pages, both removed by AECI-165, plus `/products`, which AECI-190 rebuilt on `BrowseLayout` (it needs a facet rail, and `IndexLayout` has no slot for one). The shell survived only behind its dev preview route until AECI-657 deleted it. Two layout shells ship. Listing pages compose `BrowseLayout` with their own `<table>` or `ProductCardGrid`.

Each detail page (product, vendor, integration) is a different *body content* projected into `DetailLayout`. Same for browses and indexes. Sections within a detail page use Angular's `@defer` for heavy content (e.g. a product with 50+ integrations).

### 11.2 New primitives

- `ProductCard` — the listing table row, used by `/products` (table view) and the taxonomy browse pages. ~~`VendorCard`, `IntegrationCard`~~ **(deleted, AECI-657 — their index pages went away with AECI-165)**. The card-grid counterpart the "card" name anticipated shipped separately as `ProductCardGrid` (AECI-190).
- `TaxonomyBadge` — pill component for category / audience / phase chips, color-coded per token (forest variants per DESIGN.md)
- ~~`EntityTable` — generic sortable / paginated table for index pages~~ **(never shipped)** — its responsibility was folded into `IndexLayout`, which is itself now deleted; see §11.1.

Each new component goes through `/impeccable craft` and is added to DESIGN.md's component definitions before merging.

### 11.3 i18n

Every visible string i18n-wrapped from day one (per AECI-23). English-only at launch but `xliff` extraction must work cleanly at the end of Phase 2 — that's an acceptance check.

### 11.4 Theme

Every component uses the AECI-25 / AECI-41 semantic tokens. No hard-coded color literals.

> **Corrected 2026-08-14 (AECI-549).** This section previously read "renders correctly in light and dark" and "Lint rule (Phase 1) catches violations." Both were wrong. Dark was removed for Stage 1 (AECI-226 — light only), and **no color lint rule has ever existed**; `docs/PHASE_2_COMPLETION.md` §3.F4 flagged the discrepancy at the time. Color literals are enforced by `npx impeccable detect` and code review; a real lint rule is tracked as **AECI-597**. What *is* mechanically enforced as of AECI-549 is the light-only constraint itself — `dark:` variants, `.theme-dark`, `@custom-variant dark`, `prefers-color-scheme: dark`, and `[data-theme=…]` all fail `pnpm lint`.
>
> **Closed 2026-09-11 (AECI-597).** The color rule now exists, so the original claim is true for the first time — though by a different mechanism than "Phase 1" implied, and one phase-set later. Hex, `rgb()`/`hsl()`/`oklch()`, raw Tailwind palette classes, and `text-white`/`bg-black` all fail `pnpm lint` across `apps/web`, enforced by `no-restricted-syntax` on `.ts` and `apps/web/scripts/check-source-constraints.mjs` on `.html`/`.css`. Two files are allow-listed with cause: `styles.css` (the token definition site) and `auth/login.html` (the Google brand mark). Contract and rationale: `ANGULAR_STYLE_GUIDE.md` §20 and §24.

---

## 12. Performance budgets

- **Lighthouse mobile** ≥ 90 for Performance / Accessibility / Best Practices / SEO on every page type
- **TTFB** at the edge ≤ 100 ms on cache hit, ≤ 600 ms on cache miss
- **LCP** ≤ 2.5 s on cache miss
- **CLS** ≤ 0.1
- **Total JS** to the browser ≤ 200 KB gzipped on a detail page
- **Image budget**: vendor logos served via Brandfetch CDN with `loading="lazy"` and `width`/`height` set; no client-side image processing

These run in CI as Lighthouse checks per AECI-33's harness. Budget overruns block merge.

---

## 13. Testing strategy

### 13.1 Unit (Vitest)

- `packages/shared/src/slug.ts` — slug generator: ASCII fold, collision suffix, reserved-word reject
- `apps/api/src/services/product.ts` (and vendor, integration, taxonomy) — Prisma query shape, error mapping
- `apps/web/src/app/core/meta.service.ts` — title/description/OG composition

### 13.2 Integration (Vitest + Miniflare per `TESTING_STRATEGY.md` §6)

- API Worker: each endpoint with seeded fixtures, including 404 paths and pagination edges
- Service binding round-trip (SSR Worker → API Worker → mocked Prisma)

### 13.3 E2E (Playwright)

- Smoke: every page type renders, all internal links resolve, sitemap is valid XML, robots.txt is served, 404 page renders for a bogus slug
- Crawler: from `/`, can reach every page type in ≤ 3 hops (proves internal-link graph)
- Cache: hitting the same detail page twice serves cache on second request (assert `cf-cache-status` header)
- Cache invalidation: POST `/admin/purge` with a tag, request the matching page, assert `cf-cache-status: MISS` then `HIT`

### 13.4 Accessibility (axe)

Run axe against every page type in CI. Zero violations at level AA.

### 13.5 Lighthouse

Per §12, run in CI against a fixed seeded data set.

---

## 14. Observability

Datadog (per Phase 1) covers RUM + Worker logs. Phase 2 adds:

- Custom metric: `aeci.page.render.duration_ms` tagged by `route_class` (detail / browse / index) and `cache_status` (HIT / MISS)
- Custom metric: `aeci.api.query.duration_ms` tagged by endpoint
- Custom metric: `aeci.cache.purge` counter tagged by purge source (`manual` / `webhook`)
- Dashboards: one for "Phase 2 traffic" — top routes, cache hit rate per route, p95 render time per route class
- Alerts: cache hit rate < 70% sustained, p95 detail page render > 1.5 s sustained, Worker error rate > 1%

---

## 15. Acceptance criteria for Phase 2 completion

Phase 2 is **Done** when:

- [ ] Every page in §3.1 renders with real data from Supabase
- [ ] Every page passes Lighthouse mobile ≥ 90 across all four categories
- [ ] Every page passes axe with zero AA violations
- [ ] sitemap.xml is valid and contains every entity
- [ ] Crawler test confirms every entity reachable in ≤ 3 hops from `/`
- [ ] Cache-Tag headers present on every cacheable response per §8.2
- [ ] `POST /admin/purge` works end-to-end (verified manually + in test)
- [ ] `POST /api/page-views` returns 204 and is called by every detail page render (and, post-AECI-151, by every in-app client navigation via `PageViewTracker`, so the metric reflects all visitor arrivals, not just full-document loads)
- [ ] Slugs backfilled for 100% of existing products and vendors; uniqueness constraint in place
- [ ] `vendor_requests` table exists with RLS policies applied
- [ ] All API contracts in `packages/shared/`, all endpoints in `apps/api/` with tests
- [ ] CI runs unit + integration + E2E + a11y + Lighthouse and is green
- [ ] Datadog dashboard live and showing data
- [ ] `xliff` extraction succeeds with no missing translations marker
- [ ] No new console warnings or errors on any page type
- [ ] DESIGN.md updated with new component definitions
- [ ] No hard-coded color literals anywhere (lint clean — genuinely lint-enforced since AECI-597; see §11.4)

---

## 16. Phase 2 build order (wave preview)

Issue breakdown follows in a sibling document. Rough wave structure:

**Wave 1 — Foundation, fully parallelizable**

- Slug generator in `packages/shared/`
- `vendor_requests` migration + RLS policies
- Cache-tag vocabulary (this section §8 lifted into `docs/CACHE_STRATEGY.md`)
- API contract Zod schemas for product / vendor / integration / taxonomy
- `MetaService` + JSON-LD helper in `apps/web/`
- `DetailLayout`, `BrowseLayout`, `IndexLayout` skeletons *(`IndexLayout` since deleted — §11.1)*

**Wave 2 — Backend complete**

- Slug backfill script + run
- API endpoints (products, vendors, integrations, taxonomy, categories/audiences/phases) with tests
- `POST /api/page-views` endpoint (no-op write)
- `POST /admin/purge` endpoint + cache-tag write helper for SSR Worker

**Wave 3 — Pages, parallelizable**

- Product detail + product index
- Vendor detail + vendor index
- Integration detail + integration index
- Category / audience / phase browse + `/categories` flat list
- 404 page
- sitemap.xml endpoint

**Wave 4 — Cross-cutting hardening**

- Internal-link graph audit + crawler test
- Lighthouse / axe / a11y CI integration for Phase 2 routes
- Datadog dashboard + alerts
- Performance budget verification
- Final i18n xliff extraction check

---

## 17. Decisions baked in

The seven open questions from the spec draft are resolved:

1. **`vendor_requests` FK shape**: loose `(target_type, target_id)` with CHECK constraint
2. **Slug immutability**: immutable by default, admin tool (Phase 6) has explicit rename + 301 action
3. **Integration JSON-LD**: deferred to Stage 2 — ✅ **resolved there** (AECI-518, 2026-08-20): `WebPage` + `about` + `BreadcrumbList` on the pair page. See §9.2 and `STAGE_2_SPEC.md` §8.7
4. **`/categories` flat page**: ships in Phase 2
5. **`/admin/purge` auth**: Wrangler secret in Phase 2, migrate to Cloudflare Access in Phase 6
6. **`page_views` table**: deferred to Phase 4, but `POST /api/page-views` capture hook ships in Phase 2 (no-op write)
7. **Index sort defaults**: `/products` and `/vendors` → `created DESC`; `/integrations` → `name ASC`

---

## 18. Operational notes

### 18.1 No n8n in Phase 2

The original §16 Phase 2 planning had n8n as a potential caller of `/admin/purge`. Removed. Phase 2's purge callers are manual curl + future admin Workers only.

**Forward direction**: Phase 6 form-submit-to-Linear handler will be a Cloudflare Worker, not an n8n workflow. Pros: one less moving part, fully versioned in the repo, fully observable in Datadog. The Worker handles Linear API auth, retries, and idempotency directly. ~50-100 lines of code total. Confirmed for Phase 6 planning.

### 18.2 Estimated effort

Rough order-of-magnitude only, based on Phase 1 pace:

- Wave 1: 1 week (5 issues, each small-to-medium)
- Wave 2: 1 week (4 issues, mostly backend)
- Wave 3: 2 weeks (10 page issues, parallelizable but design iteration is the bottleneck)
- Wave 4: 1 week (4 hardening issues)

Total: ~5 weeks at Phase 1 cadence. Treat as a floor, not a ceiling.
