# Algolia scripts

Three scripts manage AECi's Algolia search infrastructure as code:

- **`provision.mjs`** (AECI-134 / Phase 3.1) — operator-run; creates an env's three indexes and mints its scoped API keys, or with `--shared` (AECI-1270) the two docs indexes and the shared keys every tier uses. **Prints secrets — local only, never CI.**
- **`apply-settings.mjs`** (AECI-137 / Phase 3.2) — operator + CI-safe; applies the per-index settings (searchable attributes, facets, ranking) idempotently. **Prints no secrets.**
- **`push-docs.mjs`** (AECI-1270) — CI-safe; builds the docs search records from the docs manifest and syncs them into `staging_docs` or `production_docs`. **Prints no secrets.**

Both read the single source of truth in `packages/shared/src/algolia.ts` (index names, key topology, and — for `apply-settings` — `indexSettingsFor()` / `applyIndexSettings()`).

Still ahead: sync in 3.5/3.6 and the InstantSearch UI in 3.9.

---

# Provisioning (`provision.mjs`)

Operator-run script that stands up one environment's Algolia search infrastructure for AECi (AECI-134 / Phase 3.1). It **provisions indexes and mints API keys only** — index _settings_ are applied by `apply-settings.mjs` (below), sync lands in 3.5/3.6, and the InstantSearch UI in 3.9.

> ⚠️ **This script prints live API keys to stdout. Run it locally only. Never wire it into CI.**

## What it does (per `--env`)

1. **Ensures three indexes exist** — `<prefix>_products`, `<prefix>_vendors`, `<prefix>_integrations` — by applying _empty_ settings. The prefix is the env name and only `staging`, `demo` and `production` are accepted. `development` (local dev) and any unknown label fold onto `staging`, so there is no `development_*` or `preview_*` set. Local dev and Lighthouse read `staging_*`.
2. **Mints two standalone, independently-rotatable keys**, each scoped to that env's three indexes:
   - **search-only key** — ACL `['search']` → the web Worker's `ALGOLIA_SEARCH_KEY` (client-exposed, query-only).
   - **management key** — ACL `search + browse + addObject + deleteObject + editSettings + listIndexes` → the API Worker's `ALGOLIA_ADMIN_KEY` (server-only; used by sync from 3.5 and the orphan sweep from AECI-266, which needs `browse`).
3. **Prints the exact `gh secret set` + `wrangler secret put` commands** to run next.

The index names and key ACL/scope shapes come from `packages/shared/src/algolia.ts` — the single source of truth shared with the Workers.

## Prerequisites

- Node ≥ 22.18 (native TypeScript type-stripping; the repo's `engines` floor of 22.22.3 satisfies it).
- `pnpm install` has run (provides the `algoliasearch` dependency).
- The AECi Algolia application exists and you have its **App ID** and the app-wide **root admin key**.

The root admin key is **operator-held**. It is used _only_ to run this script and is **never** pushed onto a Worker.

## Run

```bash
export ALGOLIA_APP_ID=…
export ALGOLIA_ADMIN_KEY=<root admin key>   # the app-wide ROOT key, not a scoped one

node scripts/algolia/provision.mjs --env staging
node scripts/algolia/provision.mjs --env production
```

Or via the package script: `pnpm algolia:provision --env staging`.

> Name overlap, by design: the env var `ALGOLIA_ADMIN_KEY` you export here is the **root** key (script input). The per-env **management** key the script _mints_ is _also_ surfaced as `ALGOLIA_ADMIN_KEY` on the API Worker — a different value in a different place. See `docs/CICD_PLAN.md` §7.5.

## Output

For each env the script prints the live `ALGOLIA_SEARCH_KEY` and `ALGOLIA_ADMIN_KEY` (management) values, then a copy-pasteable block of:

- `gh secret set ALGOLIA_APP_ID`, `ALGOLIA_SEARCH_KEY`, `ALGOLIA_ADMIN_KEY` — all **single shared** secrets now (one value across every env; no per-env suffix). The shared search key must cover every env's indexes it serves.
- `wrangler secret put` for the web Worker (`ALGOLIA_APP_ID` + `ALGOLIA_SEARCH_KEY`) and the API Worker (`ALGOLIA_APP_ID` + `ALGOLIA_ADMIN_KEY`).

## Shared mode (`--shared`, AECI-1270)

GitHub holds one `ALGOLIA_SEARCH_KEY` and one `ALGOLIA_ADMIN_KEY` for every tier. A per-env key set as one of those secrets breaks the other tiers, so the GitHub secrets hold the **shared** keys:

```bash
node scripts/algolia/provision.mjs --shared --rotate
```

It ensures `staging_docs` and `production_docs` exist, then mints or reuses `aeci:search:shared` (ACL `search`) and `aeci:management:shared` (the management ACLs). Both list every tier's indexes, replicas and both docs indexes by name, never `*` (`sharedSearchKeyParams` / `sharedManagementKeyParams`). `--shared` and `--env` are exclusive, and `--rotate` works the same way. It prints the `gh secret set` lines and the `wrangler secret put` lines for every tier. Run it before the first deploy that pushes the docs index. The order is in `docs/environments.md` §6b.

## Idempotency & rotation

- **Re-running without `--rotate`** reuses keys already tagged for the env (it never creates duplicates), re-syncs each reused key's index list and per-IP cap to the code (`updateApiKey`, same key value, so no secret changes), and re-applies empty settings (a no-op). Safe to run repeatedly. Run it after adding a sort replica, before the deploy that creates it.
- **`--rotate`** mints fresh keys for the env and deletes the old ones. Re-set the affected GitHub + Worker secrets and redeploy. Each env rotates independently (CICD §7.4). The root key stays operator-held throughout.

```bash
node scripts/algolia/provision.mjs --env staging --rotate
```

## Verify (in the Algolia dashboard, after a run)

- The three `<env>_*` indexes exist with **no** settings.
- The search key is `search`-only and scoped to exactly that env's three indexes.
- The management key has the search/browse + index-mutation ACLs (no `deleteIndex`/`usage`/`logs`) and the same index scope.
- After `wrangler secret put` + deploy, `curl` the env's SSR HTML and confirm `window.__AECI_ALGOLIA__` carries the search key (admin key absent).

---

# Index settings (`apply-settings.mjs`)

Applies the per-index settings as code (AECI-137 / Phase 3.2) — `searchableAttributes`, `attributesForFaceting`, and `customRanking` per `STAGE_1_SPEC.md` §7.2/§7.3 — to one environment's three indexes (plus their two `name_asc` sort replicas; four before AECI-636 PR-B). The settings themselves live in `packages/shared/src/algolia.ts` (`indexSettingsFor()`), and the apply loop is the shared `applyIndexSettings()` — one definition, every caller. (The record sync pipeline pushes *objects*, not settings; this script is the only settings path.)

This is the script the CI "update Algolia indexes" step (CICD §3.2) runs on every staging/demo/prod deploy. It **prints no secrets** and is safe in CI.

> Only `staging`, `demo` and `production` are accepted. The preview tier is retired (AECI-1268, 2026-10-10). Local dev and the Lighthouse job read `staging_*`, which the staging deploy covers. Full per-environment table: `docs/SEARCH_RANKING.md` §1.1.

## Run

```bash
export ALGOLIA_APP_ID=…
export ALGOLIA_ADMIN_KEY=<shared MANAGEMENT key>   # the single shared ALGOLIA_ADMIN_KEY (ACL includes editSettings)

node scripts/algolia/apply-settings.mjs --env staging
```

Or via the package script: `pnpm algolia:apply-settings --env staging`. (An operator may use the app-wide root admin key locally; CI uses the scoped per-env management key.)

## Idempotency & CI safety

- **Idempotent** — `setSettings` overwrites each index with the same definition, so re-running with unchanged settings is a no-op at the search layer. Wired to run on every staging/prod deploy (`deploy.yml` / `promote-to-prod.yml`).
- **Graceful skip** — if `ALGOLIA_APP_ID` / `ALGOLIA_ADMIN_KEY` are unset, the script **exits 0 with a warning** instead of failing. A deploy is never blocked because Algolia isn't provisioned yet; settings apply on the first deploy after the secrets land. (An invalid/absent `--env`, by contrast, is a usage error and exits non-zero.)

## Settings alone are not always enough: the AECI-825 reindex

`apply-settings.mjs` writes *settings*. It never writes *records*. When a settings change points a
replica's `ranking` at an attribute the records do not carry yet, applying it makes the sort worse,
not better, until the records catch up.

That is exactly the state AECI-825 creates. The `*_products_name_asc` / `*_vendors_name_asc`
replicas now rank on `asc(name_sort)` / `asc(company_name_sort)` — precomputed lowercase keys —
because Algolia orders a string attribute by lexicographical Unicode and `asc(name)` therefore
ranked every capital ahead of every lowercase letter. The nightly incremental sync is watermarked on
`products.updated_at` / `vendors.updated_at`, so it will **not** backfill the new attribute onto
records already in an index.

**Per environment, after the settings apply, run a full reindex of `products` and `vendors`**
(`apps/datatool`, `POST /reindex`). Until it runs, that environment's "Name (A–Z)" tab ranks on an
absent attribute. Nothing errors; the tab just orders arbitrarily.

**AECI-636 adds a second attribute that needs the same backfill: `listing_tier`** on product and
vendor records. It ranks nothing until AECI-636's settings change ships, and that change must not
ship to an environment until the backfill has run there, or every record ties on an absent
attribute. Prefer the watermark sweep in `docs/SEARCH_RANKING.md` §1.2 for it: it re-pushes every
record without emptying the index (run it with `--entity products` and `--entity vendors`), and the
same pass carries `name_sort` / `company_name_sort`. The datatool reindex empties the index while it
runs. *(AECI-636 PR-B, 2026-09-22: the backfill reached full coverage in every environment on
2026-09-21 and 2026-09-22, and PR-B now ranks on `listing_tier`.)*

## The `/products` sorts on `/search` (2026-10-26)

Four product replicas were added so `/search` offers the `/products` sorts: `_products_created_desc`,
`_products_updated_desc`, `_products_rating_desc` and `_products_reviews_desc`. They rank on three
new record fields (`created_at_ts`, `updated_at_ts`, `rating_sort`, built by `productSortFields` in
`packages/shared/src/algolia-records.ts`) and the existing `review_count`. That is 12 new indexes, 29
in all, which needs the Grow plan's 50-index cap. The app moved to Grow on 2026-10-26.

Run these in order. Step 1 must come before the deploy.

1. **Re-sync the shared keys:** `node scripts/algolia/provision.mjs --shared` with the root admin key.
   Both keys list their indexes by name. Without this the deploy's `setSettings` on a new replica
   403s and the browser's query to it 401s. It also writes the search key's per-IP cap.
2. **Deploy.** `apply-settings.mjs` runs in the deploy and creates the four replicas per tier.
3. **Backfill the new fields** per tier with the watermark sweep in `docs/SEARCH_RANKING.md` §1.2
   (`--entity products`). The nightly sync only re-pushes products whose `updated_at` moved, so
   until the sweep runs, the new sorts rank on an absent attribute and order arbitrarily.
4. **Check** each new sort on that tier's `/search`.

## Retired replicas need a manual delete (AECI-636 PR-B)

PR-B dropped the two "Most integrations" replicas from `REPLICA_SORTS`. When this script next runs
for an environment, it removes them from each primary's `replicas` list. That only **detaches**
them. Each becomes a standalone index with frozen records, and it still counts against the index
quota. The management key has no `deleteIndex` ACL, so this script cannot delete them.

Delete `<env>_products_integration_count_desc` and `<env>_vendors_integration_count_desc` by hand,
in the Algolia dashboard or with the root admin key. Do staging and demo after verification, and
production after a 7-day soak. The operator also deletes the three retired `preview_*` indexes
(AECI-1268). Algolia was at 24 indexes against a cap of 20 on 2026-10-10. It lands at 15 of 20 after
the three `preview_*` indexes and the six detached replicas are gone, and at 17 of 20 with the two
docs indexes (AECI-1270). Full runbook: `docs/SEARCH_RANKING.md` §5a.

---

# Docs search (`push-docs.mjs`, AECI-1270)

Builds the docs search records and syncs them into one tier's docs index. Runs in CI after the
settings step: `deploy.yml` (staging) and `promote-to-prod.yml` (production).

```bash
pnpm algolia:push-docs --env staging --dry-run
```

- **Tiers.** `--env staging` writes `staging_docs`, `--env production` writes `production_docs`.
  Anything else exits 1, `demo` included: demo reads `production_docs` and never writes it. The name
  comes from `docsIndexWriterFor`, which throws for demo and development.
- **Per-tier features (AECI-2661).** `docs-features.mjs` reads the tier's switches from
  `apps/web/wrangler.jsonc`, and a help page that waits for a feature is left out where it is off. A
  missing var fails the push.
- **Records.** esbuild bundles `apps/web/scripts/docs-search-records.entry.ts` in memory, with `.md`
  as text and `@angular/localize/init` first, and the script calls `buildDocsSearchRecords` on the
  real manifest. The anchors are the heading ids the pages render. `--dry-run` prints every
  objectID, a sample record and the count, and makes no network call.
- **Sync.** `syncDocsIndex`: apply `DOCS_INDEX_SETTINGS`, save every record, browse the index, then
  delete the ids the build no longer has. Save before delete, never `replaceAllObjects` (its
  temporary index needs a quota slot and is outside the scoped key).
- **Skip.** Missing `ALGOLIA_APP_ID` / `ALGOLIA_ADMIN_KEY` warns and exits 0, like
  `apply-settings.mjs`. The key must reach the docs index: the shared management key does.

## Verify (in the Algolia dashboard, after a run)

- Each `<env>_*` index shows the expected searchable attributes, facets, and custom ranking.
- Each `*_name_asc` replica's `ranking` leads with `asc(name_sort)` / `asc(company_name_sort)`, and a
  sampled record in the parent index actually carries that attribute (AECI-825).
- A second run reports the same indexes with no functional change (idempotent).
- With `ALGOLIA_*` unset, the script logs the skip warning and exits 0.
