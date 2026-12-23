# AEC Integrations — Search Ranking

**Status:** Active — source of truth for AECi search ranking
**Delegated from:** `STAGE_1_SPEC.md` §7.3 (the spec stub points here for the full ranking spec, tie-breakers, and tuning rules)
**Established by:** Phase 3.3 ([AECI-135](https://linear.app/aec-integrations/issue/AECI-135)); index settings shipped as code in Phase 3.2 ([AECI-137](https://linear.app/aec-integrations/issue/AECI-137))
**Postgres flip:** Draft for the Postgres flip (AECI-2594), pending the go ruling AECI-2600. Production runs on D1 until the cutover (`docs/runbooks/postgres-cutover.md`). The datatool is retired on the flip branch (AECI-2637). Its full reindex is now `ops:algolia-full-reindex`, which uses the sync's own builders, so there is one record builder.
**Companion docs:** `STAGE_1_SPEC.md` §7, `API_CONTRACTS.md`, `DATABASE_SCHEMA.md`, `CACHE_STRATEGY.md`; implementation in `packages/shared/src/algolia.ts`

---

## 1. Scope & relationship to the code

This document is the canonical narrative for *how AECi ranks search results* and *how that ranking evolves*. It mirrors how `CACHE_STRATEGY.md` lifted Phase 2 Spec §8 into one source of truth: `STAGE_1_SPEC.md` §7.3 is deliberately a stub that delegates the full spec here.

The ranking **configuration** is not prose — it is executable code, and that code is the operative source of truth:

- `packages/shared/src/algolia.ts` — the `INDEX_SETTINGS` constant defines `searchableAttributes`, `attributesForFaceting`, and `customRanking` for all three indexes; `MECHANISM_RANK` / `mechanismRank()` define integration priority; `REPLICA_SORTS` (+ `sortReplicasFor` / `replicaIndexName` / `replicaNamesFor`) defines the per-tab sort replicas (§5a); `applyIndexSettings()` pushes the primary settings + creates/configures the replicas idempotently.
- `packages/shared/src/algolia-records.ts` — the Zod record schemas (`AlgoliaProductRecord`, `AlgoliaVendorRecord`, `AlgoliaIntegrationRecord`) define the fields available to rank on.
- `apps/api/src/lib/algolia-transforms.ts` — denormalizes Drizzle rows from the app database into those record shapes (including the derived `mechanism_rank`, see §4).
- `packages/shared/src/listing-tier.ts` — `productListingTier` / `vendorListingTier`, the content-only computation behind the `listing_tier` record attribute (§3.1, AECI-636). The record builder calls it: the Worker transforms above, which the nightly sync and `ops:algolia-full-reindex` share.
- `packages/shared/src/algolia.spec.ts` — asserts the exact settings below, so this doc and the code are co-verified.

`applyIndexSettings()` is invoked by the per-environment CI steps and the operator script — see §1.1. (It is **not** called by the sync pipeline: `apps/api/src/lib/algolia-sync.ts` pushes *records*, never *settings*.) **A ranking change means editing `INDEX_SETTINGS` (or `MECHANISM_RANK`) and updating this doc in the same PR** — neither prose nor code is allowed to drift from the other.

### 1.1 How settings actually reach an index

One command applies every index's settings for one environment:

```bash
pnpm algolia:apply-settings --env <staging|demo|production>
# → scripts/algolia/apply-settings.mjs → applyIndexSettings(client, env)
```

It is idempotent, prints no secrets, and per run issues **5 `setSettings` calls** — the three primaries plus the two `name_asc` sort replicas, which re-receive `searchableAttributes` / `attributesForFaceting` / `customRanking` verbatim and differ only in `ranking` (§5a). That is why a new facet needs no separate replica step: the `/search` facet rail keeps working under every sort automatically.

| Environment | How settings are applied |
|---|---|
| `staging` | CI — `.github/workflows/deploy.yml` ("Update Algolia staging index settings") |
| `demo` | CI — `.github/workflows/promote-to-demo.yml` |
| `production` | CI — `.github/workflows/promote-to-prod.yml` |

**The docs indexes are the exception (AECI-1270).** `apply-settings.mjs` never touches `staging_docs` or `production_docs`. `scripts/algolia/push-docs.mjs` applies `DOCS_INDEX_SETTINGS` and then syncs the records, in `deploy.yml` (staging) and `promote-to-prod.yml` (production), right after the settings step. Demo has no push: it reads `production_docs`. See §3.5.

There is no `preview` environment. *(Amendment 2026-10-10, AECI-1268: the preview tier is retired. Local dev and `lighthouse.yml` now search the `staging_*` indexes, so the staging apply covers them. `indexPrefixForEnv` folds `development` and any unknown label onto `staging`.)*

> **One Algolia application spans every environment** — `--env` only selects the index-name *prefix*, and an admin key reaches every index (`CICD_PLAN.md`). Check the flag before running the command locally.

**Full reindex** (needed only when records must be rebuilt, e.g. after a new record field or a tier copy) is `ops:algolia-full-reindex` (AECI-2637, core `runFullReindex` in `apps/api/src/lib/algolia-full-reindex.ts`). It replaced the datatool's "Reindex now". Flags and roles: `apps/api/scripts/README.md`. Note it CLEARS the index before repopulating, so the target returns zero hits for the duration — run it off-peak. The nightly incremental sync does not substitute *as it normally runs*: it selects on an `updated_at` watermark and so only carries rows that were actually touched. It **can** be made to sweep one entity whole, without clearing the index — see §1.2.

**Ranking is purely algorithmic.** Per the AGENTS.md non-negotiable, there is no pay-for-placement: paid vendor tiers affect profile richness, never ranking position. No ranking signal in this document may be a function of payment.

**And it is asserted, not merely documented (AECI-610).** The entitlement vocabulary (`packages/shared/src/entitlements.ts`) and the ranking vocabulary defined here are both pure data in the same package, so `packages/shared/src/entitlements.spec.ts` proves they are **disjoint sets**: no capability id appears in the union of every entity's `searchableAttributes ∪ attributesForFaceting ∪ customRanking`, and none of `verified` / `tier` / `entitlement` / `status` / `paid` / `plan` appears in it either. That test plus the per-entity `customRanking` freezes in `algolia.spec.ts` are the two halves of the firewall. **A third half arrived with AECI-636**, because a computed ranking attribute can carry a plan through its inputs while its own name stays clean: the same spec asserts that `listing_tier`'s declared inputs contain no plan, entitlement or verified concept, and that the functions read no property outside those declared inputs. Both are **invariant tests** (`STAGE_2_PAID_TIERS_SPEC.md` §10) — a ranking change that trips one is not a test to update, it is a decision to reopen.

**A fourth half closes the edit path (AECI-1214, `STAGE_2_PAID_TIERS_SPEC.md` §13.4).** Content-only inputs were not enough while the content could be edited only on a paid plan: payment would still have raised a rank, one step removed. So plan state cannot reach `listing_tier` through the edit path either. Every `listing_tier` input is either not vendor-editable (`name`, `company_name`) or written by a field whose capability the Free tier (`unclaimed`) holds: product description, website, logo and categories, and the vendor's description, headquarters, website and logo. `entitlements.spec.ts` asserts it against `PRODUCT_FIELD_CAPABILITIES` / `VENDOR_FIELD_CAPABILITIES`, the same tables the vendor edit routes enforce.

> **Reopened on purpose (AECI-636 PR-B, 2026-09-22).** The `customRanking` freezes were reopened by AECI-636's decision of 2026-08-23, not by test churn. `products` now ranks on `desc(listing_tier)` then `desc(review_count)`, and `vendors` on `desc(listing_tier)` alone (§3.1, §3.2). The firewall also grew. `entitlements.spec.ts` now asserts that no entity's `customRanking` names a plan, entitlement or verified attribute. That covers capability ids, entitlement tier names and plan-shaped words. `listing_tier` is the one allowed name that contains "tier". It is admitted because the same spec proves its inputs are content only.

### 1.2 Forcing one full sweep without clearing the index (AECI-880)

There is a third repair path between "wait for tonight's window" and "clear and rebuild",
and it is the cheapest of the three. Reach for it when records are **missing** from an
index (positive drift) but the index itself is otherwise correct.

`apps/api/src/lib/algolia-sync.ts` keeps one `stats_cache` row, keyed
`algolia_sync_watermark`, holding a per-entity ISO timestamp:

```json
{ "products": "…", "vendors": "…", "integrations": "…" }
```

`readWatermark()` reads a missing or epoch field as `new Date(0).toISOString()`, which makes
that entity's next 08:00 UTC run a **full sweep of its whole membership**. So writing the
epoch sentinel into one field forces one catch-up pass over one entity. The index is never
emptied, so search keeps serving throughout — which is the difference that matters against
`ops:algolia-full-reindex`, whose CLEAR step returns zero hits for the duration.

```
pnpm --filter @aeci/api db:algolia-reset-watermark -- --env production --entity integrations --allow-production
pnpm --filter @aeci/api db:algolia-reset-watermark -- --env production --entity integrations --apply --allow-production
```

`db:algolia-reset-watermark` (AECI-1960, `apps/api/scripts/algolia-reset-watermark.ts`) takes `--env staging`, `--env demo` or `--env production`, or `--local`. `--entity` is required and takes one of `products`, `vendors` or `integrations` (AECI-636 added the first two, for the `listing_tier` backfill). One run resets one field. It is a dry run unless you pass `--apply`. Any production run needs `--allow-production`, the dry run too. It connects to Postgres as the `app` role, from `AECI_PG_URL_<TIER>_APP` (AECI-2636). The write is a compare-and-swap on the value read, so a sync that runs in between makes it write nothing. It ends by printing the drift check to run after the sweep. It replaced the dated `scripts/ops/2026-09-algolia-integration-watermark-reset/` script, whose README keeps the run records.

Five things to know before using it.

- **The sweep is not immediate.** The only producer of the `sync` job is the cron dispatch in
  `apps/api/src/scheduled.ts`; there is no HTTP route, no queue send, and no CLI that invokes
  the sync for one entity against a deployed Worker. Resetting the watermark schedules the
  repair for the next 08:00 UTC run, it does not perform it.
- **Reset one field, not the row.** Deleting the row resets all three entities and sweeps the
  whole catalog for no reason. The script rewrites the other fields byte-identically.
- **It does not stamp `computed_at`.** That column is the admin panel's derived
  "when did `algolia-sync` last run" signal (`CRON_DERIVATIONS`, `routes/admin-system.ts`), so
  stamping it would report a sync that never happened.
- **No audit row is owed.** `stats_cache` is derived state (ADR 0022). Do not add one.
- **It only fixes MISSING records.** Records that are in the index and should not be are
  orphans, and they are the drift reconciler's job, not this one. Run the reconciler against
  the same environment after the 08:00 sweep to confirm the drift is gone. It takes
  `--env staging`, `--env demo` or `--env production` (demo since AECI-2023). It is a dry run
  unless you pass `--apply`. Any production run, a dry run included, needs `--allow-production`.
  It reads the tier's Postgres database as the read-only role, from `AECI_PG_URL_DEMO_READONLY`
  and its siblings (AECI-2636):

  ```
  pnpm --filter @aeci/api db:reconcile-algolia-drift -- --env demo
  ```

**The worked case.** Migration `0027` moved the connector-evidenced-pair population between
tables with their ids *and* their `updated_at` verbatim. Every one of those rows landed behind
the `integrations` watermark, so the nightly window never reached them and never would. They
counted in the database membership and were absent from the index, which is the drift AECI-880
reported: `production_integrations`, 950 indexed against 972 promoted. The check was right and
the index was short. See `scripts/ops/2026-09-algolia-integration-watermark-reset/README.md`.

**The second worked case (AECI-1867, 2026-11-17).** The same path also repairs records that are
present but **stale**. Since AECI-1618 both builders null `logo_url` for an unclaimed listing, but
records built before that kept their logos, because their rows' `updated_at` never moved. `/search`
trusts the record, so it showed unclaimed logos. The audit found 434 such records in production and
421 in staging, and none in demo. A reset of the `products` and `vendors` fields swept them at the
next 08:00 UTC run, with `updateObject` replacing each record whole, and the audit then read 0 on
both tiers. The run record is in the watermark-reset README. The audit is
`scripts/ops/2026-11-algolia-unclaimed-logo-audit/audit.mjs`, and the daily `algolia_unclaimed_logo`
data-quality check now watches for a recurrence (`ADMIN_PANEL_SPEC.md` §14.1).

---

---

## 2. The Algolia ranking formula

Each index keeps Algolia's **default ranking formula** — the ordered tie-breaking criteria:

```
typo → geo → words → filters → proximity → attribute → exact → custom
```

We do **not** override the `ranking` setting (the order above). AECi's only customization is the final `custom` step: a per-index `customRanking` list of attributes, applied left-to-right, each `asc(...)` or `desc(...)`. Two records that tie on all of textual relevance (typo…exact) are then ordered by `customRanking`; if they tie there too, Algolia falls back to the index's internal record order (effectively arbitrary — see §5).

`customRanking` can only sort by a **numeric or boolean** attribute. That constraint shapes §4: a categorical priority (integration mechanism kind) has to be projected onto a numeric field to participate.

---

## 3. Per-index configuration

The values below are quoted from `INDEX_SETTINGS` in `packages/shared/src/algolia.ts` and asserted in `algolia.spec.ts`. Faceting is included for context; the facet → UI-widget mapping is `STAGE_1_SPEC.md` §7.2.

### 3.1 `products`

- **Searchable attributes** (ordered — earlier = higher textual priority):
  1. `name`
  2. `vendor_name`
  3. `categories`
  4. `audiences`
  5. `phases`
  6. `trades` — AECI-545; ranked above `trade_aliases` and `description` because a canonical trade name is a strong intent signal ("roofing software")
  7. `trade_aliases` — AECI-545; the flattened alias strings of the product's trades (`taxonomy_trades.aliases`), so colloquial queries ("blacktop", "glazier", "dirt work") reach the right products. **Searchable but never faceted and never displayed** — it is matching metadata, not a label.
  8. `unordered(description)` — `unordered` so word position within the long description doesn't affect relevance
  9. `unordered(connected_product_names)` — AECI-2090; the names of the products this product connects, so "Procore Acumatica" finds the Sync Services that deliver that pair. Last, so a match in a product's own name or description counts more. **Searchable but never faceted, never displayed and never ranked.** See the bullet below.
- **Faceting:** `searchable(categories)`, `searchable(audiences)`, `searchable(phases)`, `searchable(trades)`, `searchable(vendor_name)`, `integration_count`, `connector_kind`
  - **`has_api_docs` is no longer faceted (AECI-534, 2026-11-09).** It was review-app bookkeeping ("have we checked for API docs?"), not a product fact, and it was the only boolean facet. `INDEX_SETTINGS` no longer names it, `AlgoliaProductRecordSchema` no longer declares it, and the record builder does not emit it (`toAlgoliaProduct`; the datatool `buildProductRecords` did not either before it was retired). The settings change reaches each index through the CI apply step (§1.1). Stored records keep the stale field until they are next rewritten. It is harmless there: nothing facets on it or renders it. The §1.2 epoch sweep for `products` rewrites them without clearing the index. `/search` dropped the facet in the same change, and a stale `?has_api_docs=` in an old link is ignored (`filtersFromParams` reads only declared attributes).
  (the §7.2 range buckets `0 / 1–10 / 11–50 / 51+` are an `ais-numeric-menu` over the bare numeric `integration_count`, not a stored field)
- **Custom ranking:** `desc(listing_tier)`, then `desc(review_count)` (AECI-636 PR-B, 2026-09-22)
  - *Rationale:* a complete listing answers a buyer's question better than a thin one, so completeness breaks textual ties first. `listing_tier` is defined below. It is keyed on listing content only and has nothing to do with paid plans. Reviews break the next tie once they exist (§6).
  - **`review_count` stays by ruling.** Keeping `desc(review_count)` is Chris's ruling of 2026-09-22, posted on AECI-636. It departs on purpose from the 2026-08-23 decision that reviews rank on a shrunk average and never on a raw count. It also departs from row O1 of the approved plan. It is inert in practice today (§6).
  - **Previously `desc(integration_count)`, then `desc(review_count)`.** That rationale was integration coverage. AECI-636's 2026-08-23 decision retired it from ranking, because a count rewards shallow, oversold integrations, which are exactly what AECi exists to warn buyers about. A seated vendor could also raise it (next bullet). `integration_count` stays on the record and stays a facet, because a filter is user intent.
  - **A seated vendor can raise this signal itself (AECI-1011, accepted risk, ruled 2026-09-22).** `POST /api/vendor/integrations` lets a seated vendor create integration rows that go live with no moderation, and each live row counts in both endpoints' `integration_count`. So until AECI-636 retires `integration_count` from the custom ranking, creating rows raises the creator's product in search. *(AECI-636 PR-B, 2026-09-22: that retirement is now in code. The lever closes in each environment once its settings apply.)* It is bounded, not closed: seats are admin-approved, every create writes an `integration.created` audit row naming the seat, and promote's twin guard stops a create from being doubled by a curated copy. It is not pay-for-placement, because the lever is a seat and not a paid tier. **AECI-636 is a hard dependency** of this acceptance (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.7.3a, ADR 0035).
  - **Trades add no custom-ranking signal.** The `trades` facet changes what is *findable* and *filterable*, never what ranks higher. Carrying a trade tag is a factual claim about a product's scope, not a quality or commercial signal, and boosting on it would be a placement lever — which AECi does not have (`STAGE_1_SPEC.md` §1, no pay-for-placement).
  - **Trades are sparse on purpose.** Most products carry `trades: []` (`TRADES_VOCABULARY.md` §1.1 — horizontal platforms get no tags), so an empty array is normal and must not be treated as missing data in relevance tuning.
- **`product_role` (AECI-1086, 2026-11-09)** is the product's `application` / `connector` / `hybrid` role, copied from `products.product_role`. It is **display only**: the `/search` product card reads it to show the same `RoleBadge` chip as the `/products` tile. It is not searchable, not faceted and not in the custom ranking. A role says what a product is, not how good its listing is, so ranking on it would be a placement lever (`STAGE_1_SPEC.md` §1). `algolia.spec.ts` asserts it appears in none of the three settings lists. The record builder emits it (`toAlgoliaProduct`). Before AECI-2637 the datatool `buildProductRecords` emitted it too, held equal by a parity spec. The record schema makes it required, as `name_sort` is, so a builder that forgets it fails the Zod parse. AECI-1662 filters on the connector kind below, not on the role: the epic AECI-2035 split the `connector` role into two public kinds (ruling 1), so a single "Connectors" option no longer matches the site.
  - **Existing records lack it until rewritten.** Promote stamps `updated_at`, so a re-promoted product gains the field on the next nightly sync. To rewrite every product, reset the `products` watermark per environment (§1.2), or run the AECI-825 full reindex. Until then the card treats a missing role as no chip.
- **`connector_kind` (AECI-1662, 2026-11-24)** is the product's connector kind, `integration_platform`, `sync_service` or `null` (`STAGE_1_5_SPEC.md` §13.13). Both builders write `connectorKindFor(product_role, products.connector_kind)`, so an `application` never carries one, and neither does an unclassified connector. It is **faceted only**: the `/search` "Connector type" filter reads it, and so does the card chip ("Integration platform", "Sync Service", or "Connector" when null). Plain `connector_kind`, not `searchable()` (two values need no facet search) and not `filterOnly()` (the filter shows counts). It is not searchable and not in the custom ranking. The firewall holds: an AECi admin sets the kind (ruling 3 on AECI-2035), no vendor edit route writes it on any plan, and it orders nothing. `algolia.spec.ts` asserts the facet and its absence from `searchableAttributes` and `customRanking`. `entitlements.spec.ts` asserts that no product field capability can write it. The record schema makes it required and nullable with no default, so a builder that forgets it fails the Zod parse instead of resetting every kind on a full reindex. `algolia-builder-parity.spec.ts` asserts it on both builders.
  - **The filter offers two options, not four.** "Integration platform" and "Sync Service". An "Application" option would select about 95% of the catalog and say nothing a buyer asked. An unclassified "Connector" option would need a sentinel value on the record, which would break the "null means no kind" contract, and it would hold one real product (Trimble AppXchange). No existing facet offers an "everything else" value either.
  - **The same filter on `/products`.** `GET /api/products?connector_kind=` and the `/api/products/facets` `connector_kinds` group give `/products` and the browse pages the same group, with the same labels, order, counts, URL handling and clear (`API_CONTRACTS.md` §6.1). Both lists show the two kinds in vocabulary order, whatever the counts.
  - **The admin write re-indexes by id.** `PATCH /api/admin/products/:id/connector-kind` runs the by-id sync for its product after commit, behind `dispatchHook`. Its `updated_at` stamp is the backstop for the nightly window.
  - **Existing records lack it until rewritten.** A record without the key reads as `null`, so the card shows "Connector" and the record matches neither filter option. The per-environment step is in `docs/runbooks/catalog.md` "After a new Algolia record field". The settings change (the facet) reaches each index through the CI apply step (§1.1). It does not rewrite records.
- **`connected_product_names` (AECI-2090, 2026-11-27)** names the products this product connects. A buyer searching for the two products they use finds the Sync Services and integration platforms that join them. It is **searchable only**: not faceted, not rendered, and not in the custom ranking.
  - **The set.** Every endpoint of the product's live delivered rows, on both arms: `integrations.powered_by_product_id` and `connector_evidenced_pairs.connector_product_id`. The product itself is left out. This is the rule behind the hero's "Connects N products" line (`STAGE_1_5_SPEC.md` §13.6), so the record and the page agree. "Live" is `liveIntegrationWhere` / `liveEvidencedPairWhere`: not retired, not vetoed, no hidden endpoint or connector. An endpoint must also be promoted, so search never names a product that is not on the site. There is no role gate. An application with no delivered rows carries `[]`.
  - **Order and size.** `connectedProductNamesField` in `packages/shared/src/algolia-records.ts` drops blanks and duplicates, sorts A to Z through `compareText` and cuts the list at 4,000 UTF-8 bytes (`CONNECTED_PRODUCT_NAMES_MAX_BYTES`). Algolia caps a record at 10 KB on the Build plan. The largest delivered set today is about 43 names, about 1 KB. A cut keeps the A to Z prefix and logs a warning. A cut name is no longer searchable on that record. Both builders call the helper, and `algolia-builder-parity.spec.ts` asserts the field on both.
  - **A bag of words, not a pair.** "Procore Acumatica" also finds a connector that delivers Procore with one product and Acumatica with another. Every service that delivers the pair is found. Exact pair search needs the deferred `pairs` index (§3.4).
  - **Freshness.** An endpoint rename never stamps the connector, and neither does a retire or veto of an `integrations` row whose connector is not an endpoint. So the nightly window also selects a product when one of its delivered rows, or an endpoint of one, was stamped inside the window (`connectedSetChangedInWindow` in `algolia-sync.ts`). An edge that LEAVES a connector is the third case: a promote re-point to another connector, or a de-route to none. No row points at the old connector after that. So promote writes an `integration.connector_moved` audit row whose `product_id` is the connector left, in the same batch, and the window selects that connector too. A by-id sync is not added. The change shows within a day, as the ranking page says.
  - **The firewall holds.** The names are catalog facts about which products connect, and no plan buys one. They widen what a query finds and order nothing. `algolia.spec.ts` asserts the attribute is searchable only and last. `entitlements.spec.ts` runs unchanged. A vendor that adds an integration row can add a name, as a vendor that edits its trades can add a match (`how-ranking-works` 1.2).
  - **Existing records lack it until rewritten.** Reset the `products` watermark per environment (`docs/runbooks/catalog.md` "After a new Algolia record field"). The web reader never reads the field.
- **`name_sort` (AECI-825)** is the lowercased copy of `name` that the `products_name_asc` replica ranks on (§5a). Sort-only: never searchable, never faceted, never rendered.
- **`listing_tier` (AECI-636) is the first custom-ranking signal.** It is a coarse listing-completeness tier: `2`, `1`, or the attribute omitted. It replaced `integration_count` in the custom ranking in AECI-636 PR-B (2026-09-22). Every environment's records were backfilled to full coverage on 2026-09-21 and 2026-09-22, before the settings change. The rule, from `productListingTier` in `packages/shared/src/listing-tier.ts`:

  | Description | Missing among name, at least one category, website, logo | `listing_tier` |
  |---|---|---|
  | present | none | `2` |
  | present | one or two | `1` |
  | present | three or more | attribute **omitted** |
  | absent | any | attribute **omitted** |

  - **Blank counts as missing.** An empty or whitespace-only string is missing, and so is a category list of blank names.
  - **The website is the product's own `products.website`, never its vendor's.** A vendor edit does not re-push that vendor's products, so a vendor-sourced input would go stale on every product record.
  - **"No tier" is an absent attribute, never `null` or `0`.** Algolia sorts a record that lacks a `customRanking` attribute last. The record schema rejects a sentinel, and the sync's `updateObject` is a full replace, so a record that loses its tier loses the key.
  - **Content only.** The inputs are listing content and nothing a vendor can buy: never plan status, the entitlement, `verified`, `priority_tier` or `logo_source`. `entitlements.spec.ts` asserts it (§1).
  - **Hiding a logo never moves a rank (AECI-1618, 2026-11-05).** The Algolia product and vendor records carry `logo_url: null` while the listing is unclaimed, so search shows the initial tile. `listing_tier` still reads the stored logo column, in `lib/algolia-transforms.ts`. A spec asserts that a record with its logo hidden keeps its tier. The claim flip stamps `updated_at`, so the nightly sync reindexes it, and a full reindex per environment clears logos that were already indexed (ADR 0051).
  - **Editable on every plan (AECI-1214).** Every input a vendor can write is a Free-plan field, so no plan is needed to raise a listing's tier. `entitlements.spec.ts` asserts that too (§1).
  - **Name and not plan.** Despite the word, `listing_tier` has no relation to the entitlement `tier` or to any plan named "Listing". It describes the record, not the account.
- **Rejected alternative for aliases: Algolia Synonyms.** Synonyms are index-level configuration state applied globally, and they are not managed as code in this repo. A record attribute keeps the alias vocabulary in the same code-managed lockstep as everything else (`docs/TRADES_VOCABULARY.md` §5 → `apps/api/seed/trades.sql` → the app database → transform → record). Recorded as a possible §7 lever, not a gap.
- **Deferred tuning lever: `unordered(trade_aliases)`.** `trade_aliases` is a flattened join artifact, so element order is meaningless, and Algolia otherwise slightly favours matches in earlier array positions. The bare form ships first because it is settings-only to change later — no reindex — and there is no query data yet to justify the tweak (§7).
- **Publication floor does not apply here.** `TRADE_PUBLISH_MIN_PRODUCTS` (`TRADES_VOCABULARY.md` §6) gates the API-backed facet sidebar and nav (AECI-546). It is deliberately NOT applied to the Algolia `trades` facet: Algolia facet counts are query- and refinement-scoped rather than global, publication is a property of the *term* while an Algolia record is per-*product* (a term crossing the floor moves no product's `updated_at`, so the flag would go stale until the next full reindex), and `/search` is `noindex` + `no-store`, so the floor's SEO rationale doesn't apply.
- **Membership (AECI-1238):** a product is in the index when it is promoted **and visible**
  (`hidden_at IS NULL`). AECi hides a listing through the admin hide routes
  (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.6). The sync's `buildFromStatusRows`, the drift counter,
  `drizzlePromotedIds`, the operator CLI `scripts/reconcile-algolia-drift.ts` and `ops:algolia-full-reindex`
  apply the same rule. A hide or restore re-indexes every changed record by id right
  after commit. It is never left to the 09:00 orphan sweep, whose 50-delete cap would refuse a
  bulk hide. A hide adds no ranking signal. A counterpart's `integration_count` drops, exactly as
  it would if the edge were gone, and a restore brings it back.
- **A value under review is masked (AECI-1238 PR 2, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.7).**
  While AECi hides one field on a record (`field_hides`, `cleared_at IS NULL`), the record carries
  that field as `null` or omits it, exactly as if it were empty. A hidden description never reaches
  `description` or any searchable text. The rule is the same in `lib/algolia-transforms.ts`, the
  nightly watermark sync and `ops:algolia-full-reindex`, which share the builders. A hide and every admin clear re-index the
  record by id after commit, behind `dispatchHook`. A vendor edit that ends a hide rides on its own
  write's sync. The nightly sync is the backstop for a failed by-id sync: its window also picks up
  every record whose `field_hides` row was set or cleared inside it (`set_at` or `cleared_at`), with
  one correlated `EXISTS` per table. A hide never moves `updated_at`, because that would move the
  vendor freshness cursors and the public "updated" stamps. Nothing else of the hide reaches a
  record: no reason, note, source or marker.

### 3.2 `vendors`

- **Searchable attributes** (ordered):
  1. `company_name`
  2. `unordered(description)`
  3. `headquarters`
- **Faceting:** `searchable(headquarters)`, `founded_year`, `product_count`, `integration_count`. `/search` renders no filter for `headquarters` since 2026-10-24: the values are free text and one city appeared under several spellings. The index setting stays, so restoring the filter needs no settings push.
- **Custom ranking:** `desc(listing_tier)` alone (AECI-636 PR-B, 2026-09-22)
  - *Rationale:* a complete vendor profile breaks textual ties. `listing_tier` is content only and unrelated to plans (§3.1). There is no second signal.
  - **Previously `desc(integration_count)`, then `desc(product_count)`.** Both counts stay on the record and stay facets. They only left `customRanking`.
- **Vendor integration counts changed to reach (AECI-1897).** After the deploy, reset the `vendors` watermark (§1.2) in each environment, or run a full vendor reindex. The watermark sweep runs at the next 08:00 UTC sync and keeps search serving, so prefer it. Existing records keep the built-by count until they are rewritten. The nightly window does not reach a vendor whose row did not change.
- **Who refreshes a vendor's count.** A vendor or admin edge write re-indexes the vendors of every product the edge touches, by id (`syncIndexTargets` with `vendorsOfProducts`). The retract lanes cannot: they run as ops scripts in one transaction on a direct connection (`scripts/lib/pg-script.ts`), outside the Worker's sync. So `ops:retract-product` and the retraction consumer stamp `vendors.updated_at` on those vendors instead, in the same write as the deletes, and the 08:00 sync rewrites them (AECI-2193). The stamp is the database clock at the write, and never at or behind the stored `vendors` watermark (`VENDOR_FRESHNESS_STAMP_SQL`). A CLI-side timestamp could fall before a sync's cutoff while the row was still invisible to that sync, and the sync would then step past it. Their search count is up to a day stale after a retract, not stale until something else touches the vendor. The stamp also moves those vendors' sitemap `<lastmod>` and their place in the public `sort=updated` vendor order. That is intended, because their count changed. It is the opposite of the writers that hold `updated_at` on purpose (`vendor-legal-name.ts`, `brand-asset-removal.ts`), which change nothing a visitor sees.
- **Who refreshes an endpoint product's count (AECI-2249).** A retract that deletes an edge also moves `integration_count` on the products at its other end, and on a pair's connector. `ops:retract-product` recomputes that count in the same batch as the deletes. It reuses the count reconciler's `--fix` statement (`recomputeSql`), so there is no new count expression to keep in lockstep. It then stamps those products' `updated_at` with `PRODUCT_FRESHNESS_STAMP_SQL`. That is the same rule as the vendor stamp, against the `products` watermark. The 08:00 sync rewrites their records, so the record's `integration_count` carries the new value within a day. It ranks nothing: it left `customRanking` in AECI-636 PR-B (§3.1). It feeds the search filter by integration count (`STAGE_1_SPEC.md` §7.2). The stamp also moves their sitemap `<lastmod>` and their place in the public `sort=updated` product order. That is intended, because their count changed. The run also deletes every deleted integration and pair record from `<env>_integrations` itself.
- **The retraction consumer stamps the products it recounts (AECI-2224).** Each delete batch recomputes `integration_count` on the products of its rows and stamps their `updated_at` with `PRODUCT_FRESHNESS_STAMP_SQL`, in the same write as the deletes. The stamp is the database clock at the write and never at or behind the stored `products` watermark, so the 08:00 sync re-indexes them within a day. Before this the stamp was a script-side timestamp taken before the writes, and it ran after every batch had committed. A stopped run, or a sync cutoff between the timestamp and the commit, left the search record stale.
- **A count repair refreshes search (AECI-2299).** `db:reconcile-counts -- --fix` runs the same two statements as the retract's recount, in one transaction, on each product it repairs: the `recomputeSql` repair, then the `PRODUCT_FRESHNESS_STAMP_SQL` stamp on `updated_at`. The 08:00 sync rewrites those records, so the record's `integration_count`, which ranks nothing and feeds only the integration-count filter, carries the repaired value within a day. Before this, drift the fix repaired for any cause other than a retract kept a stale search record until the product was next touched. The stamp is a derived write under ADR 0022, so no audit row. It also moves the product's sitemap `<lastmod>` and its place in the public `sort=updated` product order, which is intended because its count changed. The daily `reconcile-counts.yml` run is report-only and stamps nothing.
- **`company_name_sort` (AECI-825)** is the lowercased copy of `company_name` that the `vendors_name_asc` replica ranks on (§5a). Sort-only: never searchable, never faceted, never rendered.
- **`listing_tier` (AECI-636)** is on the vendor record too, with the same meaning and the same omission rule as §3.1. It ranks vendors since AECI-636 PR-B. Its inputs are company name, description, headquarters, website and logo, via `vendorListingTier`. `verified` is deliberately not one of them.
- **`verified` is no longer on the vendor record (AECI-1266, 2026-10-12).** It was denormalized there by AECI-529 for a search-card badge that no card rendered after AECI-1131. A public field still told anyone reading the Algolia response which vendors are on a paid plan, so AECI-1266 removed it. `AlgoliaVendorRecordSchema` no longer declares it, and the record builder `toAlgoliaVendor` does not emit it. The datatool's `buildVendorRecords` did not either, until AECI-2637 retired it with its parity spec. Stored records lose the field on their next push, because `saveObjects` replaces whole records. A full reindex is optional: every stored value is `false` today, since no production vendor is on Managed. `INDEX_SETTINGS` may never name it either, and `entitlements.spec.ts` still asserts that (§1).

  - *History:* until AECI-1038 the datatool builder omitted the field, and the record schema defaulted it to `false`. Every full reindex then silently un-verified every vendor. That defect is moot now the field is gone.
- **Membership (AECI-1238):** the same rule as products. A vendor is in the index when it is
  promoted **and visible**. A company hide also hides every joined product, so both records leave
  the index in the same by-id sync.
- **A value under review is masked (AECI-1238 PR 2):** the same rule as products. A hidden
  `description` or `headquarters` is `null` on the record, so it is neither searchable nor a facet
  value while it is hidden.
- **`headquarters` and `founded_year` pass the company-facts display rule (AECI-1635,
  `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.23).** An unsourced value on a vendor that does not own its
  record is `null` on the record, unless an AECi correction on it still holds. The builder calls
  `publicCompanyFact` from `@aeci/shared/company-facts-display`: `toAlgoliaVendor` with corrections
  from `toFieldCorrections`. Before AECI-2637 the datatool reindex did the same with
  `correctionFor`, and a parity spec held the two together. `listing_tier` still reads the stored `headquarters`, so the rule never moves a rank.
  A return of records to AECi clears `owned_at` without touching `updated_at`. The nightly window
  therefore also picks a vendor with a `vendor.records_returned` audit row in the window
  (`recordsReturnedInWindow` in `lib/algolia-sync.ts`). A correction bumps `updated_at`, so it
  needs no arm. Run a full vendor reindex per environment once to clear values indexed before
  AECI-1635.

### 3.3 `integrations`

> **Not surfaced on `/search` (product decision, 2026-06-11):** this index is still built and these
> settings still apply, but the search page hides the Integrations tab for now (see STAGE_1_SPEC.md §7.5).
> The ranking below stays maintained so the tab can be re-enabled without a reindex.

- **Searchable attributes** (ordered):
  1. `source_product_name`
  2. `target_product_name`
  3. `mechanism_name`
  4. `unordered(description)`
- **Faceting:** `mechanism_kind`, `direction`, `searchable(source_product_name)`, `searchable(target_product_name)`

  > **`direction` on the record is `one-way | bidirectional`, and stays that way (AECI-921).** The
  > database column it comes from stores `a_to_b | b_to_a | both`. `toAlgoliaIntegration` in the
  > Worker collapses it on the way out. It is the only writer of this index since AECI-2637 retired
  > `buildIntegrationRecords` in `apps/datatool` and the parity spec that held the two equal
  > (AECI-1939). The nightly sync and `ops:algolia-full-reindex` share it. A facet is **context-free**: with no product to read the arrow
  > against, `a_to_b` names nothing a searcher can act on, and carrying both arrows would show
  > "One-way" twice, split by an endpoint ordering the reader cannot see. `presentedDirection()`
  > in `packages/shared/src/integration-context.ts` is the single rule. (The integrations tab is
  > still hidden — `STAGE_1_SPEC.md` §7.5 — so this facet is not currently reachable in the UI.)
- **Record shape** (`AlgoliaIntegrationRecordSchema`, `packages/shared/src/algolia-records.ts`):
  `objectID`, `source_product_name`, `source_product_slug`, `target_product_name`,
  `target_product_slug`, `mechanism_kind`, `mechanism_name`, `direction`, `description`,
  `mechanism_rank`. The record carries no logo, vendor or stored-direction field.
- **Orientation (AECI-1939): on a `one-way` record, `source_*` is the product that sends.** The
  record's `direction` cannot say which way, so the endpoint order is where the flow lives. Both
  row kinds follow one rule in both writers. A stored `b_to_a` row has its endpoints swapped on
  the way out. `a_to_b`, `both` and null keep the stored order, and a `bidirectional` or null
  record makes no claim about which end sends. For an `integrations` row that is
  `toAlgoliaIntegration` and the integrations arm of `buildIntegrationRecords`. For a
  connector-evidenced pair it is `toAlgoliaEvidencedPair` and the evidenced arm, which always
  re-oriented the canonical pair. Before AECI-1939 an `integrations` row kept its stored order,
  so a `b_to_a` row named the receiver as the source (prod: Amazon QuickSight and Amazon Redshift,
  where Redshift sends). The searchable-attribute order above and the two product facets read
  the same oriented fields. `objectID` and the `direction` vocabulary did not change. The
  `/search` integration card draws `→` only on a one-way record, `⇄` on a bidirectional one and
  a neutral `·` otherwise, and states the flow with `pairFlowSentence`.
- **Rolling out an orientation change.** The 08:00 sync is watermarked on each row's
  `updated_at`, so a writer change reaches only rows touched after it deploys. Existing records
  change only after an `integrations` watermark reset in each environment (§1.2), or a full
  reindex (`ops:algolia-full-reindex`).
- **Custom ranking:** `desc(mechanism_rank)` — see §4 for what `mechanism_rank` encodes.
- **Membership (AECI-1010):** an `integrations` row is in the index when both endpoints are
  promoted **and it is live**: `retired_at IS NULL`, and since AECI-1238 no endpoint or connector
  is a hidden product (`STAGE_1_5_SPEC.md` §13.5). A connector-evidenced pair takes the same
  rule since AECI-1091, when the owner and AECi gained a retire on that table. The sync's delete
  arm is the exact complement on both tables (either endpoint unpromoted, or retired), so the
  08:00 sync removes a retired record and the 09:00 orphan sweep is only the backstop. The drift
  counter, both orphan id sets and the full reindex apply the same rule. A retire also
  re-indexes the integration, both product records (and the connector's, for a pair), the
  owner's vendor record and the record of every vendor of those products, by id right after
  commit. Retire changes no ranking signal's meaning: it lowers `integration_count` on both
  products and on every vendor whose product the edge touched, exactly as the edge being gone
  would. The vendor count is reach since AECI-1897. `STAGE_1_5_SPEC.md` §13.5 holds the asserted site list.

### 3.4 `pairs` (deferred to Stage 2, AECI-298)

> **No per-pair search record ships in Stage 1.5.** The `/search` Integrations tab is hidden
> (`STAGE_1_SPEC.md` §7.5), so there is no user-facing surface a consolidated product-**pair** record would feed.
> The existing per-integration index (§3.3) keeps being built and maintained by the sync; it is simply not
> surfaced, and Stage 1.5 does **not** add a second `pairs` index on top of it.

Stage 1.5's Integration Redesign consolidates all mechanisms between two products onto one product-PAIR page
(`STAGE_1_5_SPEC.md` §7, `/products/:contextSlug/integrations/:otherSlug`). A future search surface for that page
would want **one record per unordered product pair**, not one per integration row — so the future index name and
shape are recorded here now (per AECI-298) to keep the decision in one place.

- **Index name.** Follows the existing `indexNamesFor(env)` convention (`packages/shared/src/algolia.ts`):
  **`{prefix}_pairs`** (e.g. `staging_pairs`, `production_pairs`).
- **Future record shape (Stage 2 — illustrative, not yet built).** Derived from the pair-page read model
  `{ context_product, other_product, mechanisms[], sync_headline, maintenance, version_diff }`
  (`STAGE_1_5_SPEC.md` §7.1/§8; `maintenance` added by AECI-616, `version_diff` by AECI-303). Note
  that a per-pair record would be a **latest-version** projection: the §9 version selectors are URL
  params on the read, and attestation state still does not reach search
  (`STAGE_2_ATTESTATIONS_SPEC.md` §11):

  | Field | Type | Purpose |
  |---|---|---|
  | `objectID` | `string` | The orientation-independent pair key `` `${minSlug}__${maxSlug}` `` (alphabetical), matching the `pair:{min}__{max}` cache tag (`CACHE_STRATEGY.md` §2) — one record ⇄ one page ⇄ one tag. |
  | `context_product_name` / `context_product_slug` | `string` | The alphabetically-first (context) product (§7.1). |
  | `other_product_name` / `other_product_slug` | `string` | The other product. |
  | `mechanism_kinds` | `string[]` | All `mechanism_kind`s present in the pair (faceting). |
  | `mechanism_count` | `number` | How many mechanisms connect the pair (customRanking / display). |
  | `data_objects` | `string[]` | Claimed `data_object` slugs — "what flows" (searchable; from the §3 claim model). |
  | `confirmed_count` / `total_count` | `number` | The §3.5 sync headline (`confirmed = 0` in 1.5). |
  | `top_mechanism_rank` | `number` | `max(mechanismRank(kind))` across the pair's mechanisms — reuses §4's `mechanismRank()` as the primary custom-ranking signal. |

  **Searchable attributes** would lead with the two product names, then `mechanism_kinds` / `data_objects`;
  **custom ranking** would be `desc(top_mechanism_rank)`, then `desc(mechanism_count)`. The final settings are a
  Stage 2 decision (they depend on whether pairs *replace* or *supplement* the per-integration index) and must be
  codified in `INDEX_SETTINGS` + asserted in `algolia.spec.ts` per §1 when the index is actually built.

### 3.5 `docs` (AECI-1270)

The help-center search box searches its own index, one per tier: **`staging_docs`** and
**`production_docs`**. Demo reads `production_docs` (`docsIndexNameFor`); there is no `demo_docs`.
The index is **not** an `INDEX_ENTITIES` member, so `apply-settings.mjs`, the database sync, the drift
check and the orphan sweep never touch it. Its settings and records go through
`scripts/algolia/push-docs.mjs` alone (§1.1).

**Record.** One per page lede and one per `h2` (with its `h3`s), built from the docs manifest by
`buildDocsSearchRecords` (`apps/web/src/app/docs/docs-search-records.ts`). `## Related` is skipped.
Fields: `objectID` (the url), `guide` (`help` or `vendor`), `section`, `page_title`, `heading`,
`url` (`/docs/<section>/<slug>` plus `#<anchor>` for a section), `content` (plain text, capped at
8,000 UTF-8 bytes) and `order` (reading order). About 140 records today.

**Settings** (`DOCS_INDEX_SETTINGS`, asserted in `algolia.spec.ts`):

| Setting | Value | Why |
|---|---|---|
| `searchableAttributes` | `heading`, `page_title`, `content` | A heading match is the strongest signal that a section answers the query |
| `attributesForFaceting` | `filterOnly(guide)` | The box always filters to the current guide. It is never shown as a facet |
| `attributesToSnippet` | `content:24` | A one-line excerpt under each row |
| `snippetEllipsisText` | `…` | |
| `customRanking` | `asc(order)` | Ties keep reading order, so a page's lede outranks its own sections |

The box queries with `filters: 'guide:help'` or `'guide:vendor'`, eight hits, and its own highlight
markers, which it renders as text (`docs-search-hits.ts`). No signal here can be a function of
payment: the docs carry no vendor data.

---

## 4. Integration mechanism-kind priority

Spec §7.3 expresses integration ranking as a **priority over `mechanism_kind`**:

```
native > marketplace-app > iPaaS > api > webhook > partner
```

Because `customRanking` sorts only numeric/boolean attributes, this categorical ordering is realized as a derived numeric field, `mechanism_rank`, carried on each denormalized integration record. The transform (`apps/api/src/lib/algolia-transforms.ts`) calls `mechanismRank(mechanism_kind)` at record-build time; `desc(mechanism_rank)` then orders results so higher-trust, more-first-party mechanisms surface first.

The weight map (`MECHANISM_RANK` in `packages/shared/src/algolia.ts`):

| `mechanism_kind` | `mechanism_rank` |
|---|---|
| `native` | 6 |
| `marketplace-app` | 5 |
| `iPaaS` | 4 |
| `api` | 3 |
| `webhook` | 2 |
| `partner` | 1 |
| `integrator` | 1 |
| absent / unknown | 0 |
| *(no kind — a connector-evidenced pair)* | **4**, pinned |

`mechanismRank()` returns `0` for `null`, `undefined`, or any kind not in the map, so a record with a missing mechanism ranks last rather than throwing. The map is **string-keyed on purpose** so the settings module imports nothing; `IntegrationMechanismKindSchema` (`packages/shared/src/api/integrations.ts`) remains the source of truth for the *set* of valid kinds. Adding or reordering a kind means updating that enum, `MECHANISM_RANK`, and this table together.

### 4.1 `integrator` ties `partner` (AECI-698 / AECI-721)

`integrator` **replaces** `partner` — an SI or consultancy built and maintains the edge, neither endpoint vendor did — and the review app re-keys ~117 rows into it. That is a **classification** change, so it must not move anything: a classification-only migration silently re-ranking the catalog is exactly what `STAGE_1_5_SPEC.md` §13.5 exists to prevent. Tying at `1` also renumbers no existing weight, so no full reindex is forced for rank alone.

Both values are listed while the re-key runs. `partner` leaves the app-DB CHECK only after the review app has re-keyed and re-promoted (AECI-712) — see §4.3.

### 4.2 Connector-evidenced pairs rank 4, not 0 (AECI-721)

Since AECI-721 the `integrations` index is fed by **two tables**: `integrations`, and `connector_evidenced_pairs` — the delivered-via-connector tier (`STAGE_1_5_SPEC.md` §13.1). Evidenced pairs carry **no `mechanism_kind` at all**; the table has no such column, because once an edge is filed under the connector that delivers it, "which mechanism" is answered by the lane.

Their records therefore serialise `mechanism_kind: null` — but their rank is pinned to `CONNECTOR_EVIDENCED_MECHANISM_RANK = 4` (`packages/shared/src/algolia.ts`), **not** `mechanismRank(null) → 0`. A null kind here is *structural*, not *unknown*, and letting it fall through to the unknown-kind weight would bury every connector-delivered edge at the bottom of the index as an artifact of which table we chose to store it in.

**This is a real, bounded re-rank, and it is accepted rather than incidental.** Measured against production on 2026-08-31, the 19 migrating edges are: 1 typed `iPaaS` (rank-neutral, 4 → 4) and 18 typed `marketplace-app` (1 `partner`), which **demote 5 → 4**. Seventeen records move one step down a six-step scale. Ranking stays purely algorithmic — this is a change in a signal's inputs, never in who can buy position.

### 4.3 `iPaaS` stays permanently; `partner` stays for now

AECI-721's original scope dropped `iPaaS`. It does not, and **AECI-735 settled that it never will** — the two values are retained for different reasons and only one of them is still a pending retirement:

- **`iPaaS` is a marker, not a legacy value.** 57 production edges are `iPaaS` with a NULL `powered_by` — Zapier, Workato, Make, n8n, Boomi — because their connector is not a promoted product and AECI-700 parked Zapier and Workato. (AECI-1064 reversed that park on 2026-09-23, so the Zapier and Workato share can now drain as each endpoint is re-promoted. The Make, n8n and Boomi share cannot.) They cannot migrate (`connector_evidenced_pairs.connector_product_id` is NOT NULL), so the set never drains, and three shipped predicates key off the value over it: `isConnectorPoweredEdge` (AECI-705's attestation gate — these are 57 of the ~136 edges it gates — the 2026-08-31 union of 132 recorded in `apps/api/src/lib/connector-powered.ts` plus exactly these four, since the FK half of the union was not re-measured on 2026-09-07), `routeIntegrationLane` clause (c) (§13.2(c), AECI-713's Via lane — the only thing keeping them off the direct, first-party lane), and `MECHANISM_ORDER`, which `freeze()` uses as a **filter** so a gap drops badges silently. Retiring the value would need a replacement marker, and there is none short of a new `integrations` column.
- **`partner` is the dumping ground AECI-698 exists to empty.** Its 54 production rows earn `integrator` — or `native`, or `marketplace-app` — one at a time, upstream, under the rubric. Blanket-mapping them here would be the app DB inventing the classification the rubric exists to prevent.

Both counts were measured against production on **2026-09-07**. The `iPaaS` figure rose 53 → 57 in AECI-766, which re-promoted four Deltek Vantagepoint edges powered by `Blackbox Connector` off a stale `api` — Blackbox Connector is `unreviewed`, so their `powered_by` never resolves and they land in precisely the un-drainable set this bullet describes. `partner` reads 54, not the 55 recorded earlier; that one-row drift predates AECI-766 and no re-key has run.

**`partner` is the only open retirement, and it is gated on AECI-712** — the row-level re-key, which has not run (117 `partner` / 0 `integrator` upstream — measured 2026-09-02 and **unchanged on 2026-09-07**, when AECI-766 confirmed the batch never ran at all and reopened AECI-712; AECI-698 revised the vocabulary and rubric, not the rows). `toMechanismKind` is fail-loud, so narrowing the CHECK ahead of the re-key 500s every read of a surviving row. On D1 it would have been a destructive table recreate. On Postgres it is an `ALTER TABLE` that swaps the CHECK (`docs/migrations.md`).

**The vocabulary is spelled out in five places and nothing derives one from another** — `IntegrationMechanismKindSchema`, `MECHANISM_KINDS` (the promote wire), `MECHANISM_RANK`, `VALID_MECHANISM_KINDS` (`apps/api/src/lib/drizzle-helpers.ts`), `MECHANISM_ORDER` (`apps/web`) — plus the database CHECK. AECI-735 added the lockstep tests that hold the six together: `packages/shared/src/api/integrations.spec.ts`, `apps/api/src/test/mechanism-vocabulary.spec.ts` (which also asserts the CHECK), and `apps/web/src/app/products/powered-hub-grouping.spec.ts`. Two of the six degrade **silently** on drift, which is why the tests exist rather than a comment.

---

## 5. Tie-breakers

After the textual-relevance criteria (typo…exact), ties resolve by each index's `customRanking`, applied left-to-right:

| Index | 1st tie-break | 2nd tie-break | Then |
|---|---|---|---|
| `products` | `listing_tier` desc | `review_count` desc | index order (arbitrary) |
| `vendors` | `listing_tier` desc | *(none)* | index order (arbitrary) |
| `integrations` | `mechanism_rank` desc | *(none)* | index order (arbitrary) |

**`integration_count` changed meaning in AECI-721, on both indices.** It now counts delivered edges **regardless of which table holds them** — `integrations` plus `connector_evidenced_pairs` — and, per `STAGE_1_5_SPEC.md` §12.5 option B, a connector counts the edges it *powers*, not only the ones it terminates. Endpoint products' counts are unchanged by construction (a delivered-via-connector edge already counted for both endpoints); **connector products' counts rise** — in production Agave ERP Sync goes 0 → 12.

That lifted connectors up `desc(integration_count)` here, in the `integration_count` numeric facet (§7.2), and in **both** `integration_count_desc` sort replicas (§5a). *(AECI-636 PR-B, 2026-09-22: the ranking and replica halves no longer hold. `integration_count` left both `customRanking` lists and both replicas were retired. Only the facet half still applies.)* The vendor rule is a *different* expression — a subquery on `built_by_vendor_id` — and gained the same second table, so connector vendors' counts do not collapse. *(AECI-1897, 2026-11-23: the vendor rule is now reach, the distinct live edges touching any of the vendor's visible products, on both tables. The facet buckets shift up for large vendors. Ranking does not move, because `integration_count` is in no custom ranking.)* This is the correction §13.5 records against AECI-708's "no ranking change" cross-reference: true of Addendum C in isolation, false of option B.

When records tie on the full `customRanking` list, Algolia falls back to the records' internal order in the index — not stable or meaningful, so it must not be relied on for deterministic ordering.

**Known gap (tuning candidate):** `integrations` has a *single* custom signal. Every integration sharing a `mechanism_kind` (e.g. all `native`) ties immediately and falls to arbitrary order. A secondary signal — e.g. a popularity/recency field, or ordering by the source/target products' `integration_count` — is the first candidate for §7's tuning loop once the index is populated (§6).

---

## 5a. Replica sort indexes — the `/search` per-tab sort (AECI-175)

§4.6 calls for a per-tab **sort dropdown**. Each sort option is realized as a **standard Algolia replica** of the entity's primary index — a replica returns the *same records* as its primary, re-ordered by its own `ranking`. The control is `aec-listing-sort-select` (`apps/web/src/app/shared/listing-toolbar/listing-sort-select.ts`), the same one `/products` renders; the wiring (`connectSortBy` per index) is in `search-controller.ts`.

**Relevance is not an offered sort (ruled 2026-10-26, AECI-1486).** The primary index's default order (textual ranking, then `customRanking`, §3) is no longer a choice on `/search`. Both tabs open on a replica: Products on Newest (`created`, the `/products` default `PRODUCT_DEFAULT_SORT`), Vendors on Name (A–Z). The primary index still exists and still takes every record. It serves the header autocomplete and is the index the replicas mirror. Its `customRanking` still breaks ties inside each replica (the `custom` step in the tail below). Nothing in the Algolia settings changed.

**Options (product decision, 2026-06-23; amended by AECI-636 PR-B, 2026-09-22, and on 2026-10-26).** Products expose exactly the five `/products` sorts, in the same order, with the same `?sort=` tokens and the same default: Newest, Name A–Z, Recently updated, Highest rated, Most reviewed (`DESIGN.md` "The Same-Behavior Rule"). Vendors expose Name A–Z only. Relevance was dropped on 2026-10-26. "Most integrations" was retired by AECI-636 PR-B. The Integrations tab is hidden on `/search` (§7.5), so it has **no** sort UI and **no** replicas. The four new product replicas need the Grow plan's 50-index cap (29 indexes in all), adopted on 2026-10-26. They are standard replicas, not virtual ones, because only a standard replica orders strictly by the attribute, as `/products` does. Rollout order: `scripts/algolia/README.md`.

| Tab | Sort | Index | Replica `ranking` (sort attribute first, then the default criteria) |
|---|---|---|---|
| Products | Newest *(default)* | `<prefix>_products_created_desc` | `desc(created_at_ts)`, typo…custom |
| Products | Name (A–Z) | `<prefix>_products_name_asc` | `asc(name_sort)`, typo…custom |
| Products | Recently updated | `<prefix>_products_updated_desc` | `desc(updated_at_ts)`, typo…custom |
| Products | Highest rated | `<prefix>_products_rating_desc` | `desc(rating_sort)`, typo…custom. `rating_sort` is absent below the §5.5 five-review gate, so those products sort last, as on `/products`. Since AECI-1613 the stored average counts each review at its latest approved rating, so a re-rating update moves it (`DATABASE_SCHEMA.md` §11.2). No sync is queued: the next incremental run carries the new value |
| Products | Most reviewed | `<prefix>_products_reviews_desc` | `desc(review_count)`, typo…custom |
| Vendors | Name (A–Z) *(default)* | `<prefix>_vendors_name_asc` | `asc(company_name_sort)`, typo…custom |

The model is code: `REPLICA_SORTS` (+ `sortReplicasFor`, `replicaIndexName`, `replicaNamesFor`) in `packages/shared/src/algolia.ts`, asserted in `algolia.spec.ts`. A replica leads its `ranking` with the sort attribute, then keeps Algolia's default criteria (`typo → geo → words → filters → proximity → attribute → exact → custom`) as the tie-break tail — so e.g. equal `name_sort` still falls back to textual relevance.

**The "Most integrations" replicas are retired in code only (AECI-636 PR-B, 2026-09-22).** `REPLICA_SORTS` no longer lists `<prefix>_products_integration_count_desc` or `<prefix>_vendors_integration_count_desc`. `replicaNamesFor` now returns two names per environment, not four. Removing a replica from its primary's `replicas` list only **detaches** it. It becomes a standalone index with frozen records, and it still counts against the Algolia index quota. The CI management key has no `deleteIndex` ACL, so nothing in CI can delete it. PR-B deletes no index. The operator runbook is below.

**A–Z ranks on a folded key, NOT on the display name (AECI-825).** Algolia documents an alphabetical sort as the lexicographical Unicode order of a string's **first 50 characters**, "with the exception of some normalized characters" — which ranks every capital ahead of every lowercase letter, so `asc(name)` put `ADP Workforce Now` before `Access Coins Evo` and `eSUB` / `openBIM` after `Zoho`. Algolia exposes no case-insensitive collation for a sort attribute, and the normalization caveat is not specified further, so the key is precomputed on the record instead rather than left dependent on undocumented behaviour: `name_sort` / `company_name_sort`, both `algoliaSortKey(displayName)` = `toLowerCase()`. Three things follow.

- **The attribute is required on the record schema**, not defaulted. The retired datatool's raw-SQL builder had no compile-time link to `AlgoliaProductRecord`, so a default would have let a full reindex omit the key, emit `''`, and sort every product to the top of A–Z with nothing failing (AECI-1038). Since AECI-2637 one builder writes every record, and its spec asserts the key.
- **Adding the attribute does not backfill it.** The nightly incremental sync is watermarked on `products.updated_at` / `vendors.updated_at`, so records already in an index keep whatever they had. **Every environment needs a full reindex** (`ops:algolia-full-reindex`) after the settings apply, or its A–Z tab orders by an absent attribute until one runs.
- **It matches the database side.** `textAsc` / `textDesc` in `apps/api/src/lib/collation.ts` (`lower()` on Postgres, `COLLATE NOCASE` on D1) and `compareText` in `@aeci/shared/text-sort` fold ASCII letters the same way. How Postgres `lower()` folds non-ASCII letters depends on the database locale, which is open pending AECI-2596, so `/search?sort=name` and `/products?sort=name` agree. Reverting either replica's `ranking` to the display attribute reintroduces the defect **silently** — the sort still returns 200 and still looks sorted.

**Replicas inherit faceting.** `applyIndexSettingsTo` sets each replica's `searchableAttributes` / `attributesForFaceting` / `customRanking` to the **same** values as its primary (only `ranking` differs), so the §7.2 facet sidebar keeps working under any sort.

**How they're created + synced.** `applyIndexSettingsTo` writes a `replicas: [...]` array on each primary (which is what creates/links the replicas) and then `setSettings` on each replica with its `ranking`. **Standard replicas auto-mirror their primary's records** — the daily/bulk sync (`apps/api/src/lib/algolia-sync.ts`) pushes objects only to the primary, and Algolia keeps the replicas in sync. So there is **no extra sync work**, but a standard replica **duplicates the primary's record count** for Algolia quota/billing (2 replicas ⇒ 2× the products+vendors record footprint since AECI-636 PR-B. It was 4 replicas and 4× before). This cost was accepted for exact, predictable ordering (incl. strict A–Z); virtual replicas were the rejected lower-cost alternative.

**Key scope + rotation.** Both provisioned keys are scoped to the replica index names (`searchKeyParams` / `managementKeyParams`): the browser **search-only** key queries a replica directly via `connectSortBy`, and the **management** key `setSettings` each replica's ranking. Because the scope widened, the keys must be **re-provisioned** (`pnpm algolia:provision`) before the first deploy that applies replica settings — see `docs/CICD_PLAN.md` §7.4/§7.5. *(AECI-636 PR-B, 2026-09-22: the retirement needs no re-provision. A key scoped to an index name that no longer exists is harmless.)*

**URL.** The active sort mirrors to `?sort=` as a short token (`name`), per the §9.2 minimal-params policy. The tab's default (`created` on Products, `name` on Vendors) clears the param. It is per active tab. The `integrations` token was retired by AECI-636 PR-B and `relevance` on 2026-10-26. An old `/search?sort=integrations` or `?sort=relevance` URL falls back to the tab's default with no error.

**Operator runbook: detach, then delete (AECI-636 PR-B).** Rollout is one environment at a time. Staging applies settings on merge through `deploy.yml`. Demo and production apply through `promote-to-demo` and `promote-to-prod`. Each apply detaches that environment's two old replicas. Deleting them is a manual step, in the Algolia dashboard or with the root key.

| Environment | Indexes to delete | When |
|---|---|---|
| `staging` | `staging_products_integration_count_desc`, `staging_vendors_integration_count_desc` | after staging is verified |
| `demo` | `demo_products_integration_count_desc`, `demo_vendors_integration_count_desc` | after demo is verified |
| `production` | `production_products_integration_count_desc`, `production_vendors_integration_count_desc` | after a 7-day soak |

*(Amendment 2026-10-10, AECI-1268: the preview tier is retired, so there is no preview apply and no `preview_*` replicas to create. The three `preview_*` primaries are deleted by the operator instead.)* The quota arithmetic:

| Step | Indexes |
|---|---|
| Was (24 against a cap of 20) | 24 = 3 `preview_*` + 6 detached `*_integration_count_desc` replicas + 15 live |
| After deleting the three `preview_*` indexes | 21 |
| After deleting the six detached replicas | 15 of a 20 cap |
| With the two docs indexes (AECI-1270) | 17 of a 20 cap |

That leaves three indexes of headroom. The three prefixes in use are `staging`, `demo` and `production`, each with 3 primaries and 2 `name_asc` replicas, plus `staging_docs` and `production_docs`. *(2026-10-12: the 15-live state is the one AECI-1270 was planned against. Count the indexes in the dashboard before `provision.mjs --shared` creates the docs pair. At the cap Algolia refuses to create them and the first push fails.)*

**Rollback is a forward fix, never a plain revert.** Reverting PR-B would put the two replicas back in each primary's `replicas` list. That asks Algolia to create or relink them. At the index cap Algolia refuses, and the CI settings step fails. So a rollback PR restores only the old `customRanking` values and leaves `REPLICA_SORTS` retired. Records still carry `integration_count`, `review_count` and `product_count`, so no reindex is needed.

---

## 6. Signal availability caveats (launch state)

Three configured signals are **inert at launch** and should not be read as "tuned and working":

- **`review_count` / ratings are no-ops until Phase 5.** `desc(review_count)` is wired into the `products` custom ranking (kept there by ruling, 2026-09-22, §3.1), but every product carries `review_count: 0` until the reviews feature (Phase 5) lands, so the signal orders nothing pre-Phase-5. Separately, `rating_overall_avg` ships on the product record (for display) but is **not** a `customRanking` signal at all today — promoting it to a ranking signal once reviews exist is a §7 tuning decision, not current behavior.
- **The `integrations` index is sparse until [AECI-86](https://linear.app/aec-integrations/issue/AECI-86).** Integration seeding in `POST /api/promote` is currently disabled, so few integration records exist. `desc(mechanism_rank)` is correct but has little to order until AECI-86 re-enables seeding; the §5 secondary-tie-break gap is also low-impact until then.

- **`trades` / `trade_aliases` ship empty (AECI-545).** The record fields and the `searchable(trades)` facet are live, but `product_trades` is unpopulated in every environment until the promote-ingest key (AECI-542) and the cross-repo catalog backfill (REVIEW: AECI-547) land. Until then every product carries `trades: []` / `trade_aliases: []` and the `/search` **Trades facet renders nothing at all** — that is the expected state, not a regression. Because the backfill re-promotes (which bumps `products.updated_at`), the nightly watermark sync carries trades onto exactly the tagged products with no manual step; the one-time full reindex afterwards is only to normalize the untouched majority onto the new field set. **Second writer since AECI-665:** a claimed vendor can now assign its own product's trades in the portal (`PATCH /api/vendor/products/:id`), which reaches this index by the same route — that handler stamps `products.updated_at` even for a taxonomy-only edit, so the next nightly window picks the change up. No immediate by-id push, so trade edits are ≤24h to search (the vendor-facing copy says so; `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.3).

- **`listing_tier` needed a backfill before it could rank (AECI-636, part A).** *(AECI-636 PR-B, 2026-09-22: done. Every environment reached full coverage on 2026-09-21 and 2026-09-22, and PR-B now ranks on it. The rest of this bullet is the recipe for any future record field.)* Adding it does not backfill it: the nightly sync is watermarked on `updated_at`, so a record only gains the attribute when its own row is next touched. Each environment needs one full sweep of `products` and `vendors` before the settings change that ranks on it can ship. Otherwise every product and vendor ties on an absent attribute and falls to arbitrary order. The §1.2 watermark sweep does that without emptying the index; its script takes `--entity products` and `--entity vendors`. `ops:algolia-full-reindex` does it too, but it empties the index while it runs.

None of these caveats requires a settings change — the signals are deliberately in place ahead of the data so no re-index is needed when the data arrives.

**Search freshness lags SSR by up to a nightly cycle (AECI-529).** Search/browse cards render from **Algolia records**, which are rebuilt only by the nightly watermark cron (`runDailySync`, `apps/api/src/lib/algolia-sync.ts`, 08:00 UTC) over rows whose `updated_at` moved. So a vendor content edit reaches the search records **≤24h** later, whereas the equivalent SSR detail page is **immediate** via the `vendor:{slug}` / `product:{slug}` Cache-Tag purge (`CACHE_STRATEGY.md` §5). This is an **accepted launch expectation** — UI copy must not promise instant search. The AECI-519 claim→grant batch stamps `vendors.updated_at` alongside the `verified` flip. That stamp once existed so the next window re-indexed the vendor's `verified` value. Since AECI-1266 (2026-10-12) the record carries no `verified`, so the stamp no longer serves search freshness. The stamp stays. The vendor portal's `GET /api/vendor/updates` cursor also reads `vendors.updated_at`. An immediate by-id `indexEntity` hook (like the promote path's `syncPromoteTargets`) is a future option if faster search is wanted; it is out of scope for launch.

---

## 7. Tuning + feedback loop (post-launch)

Search quality is a continuous concern, not a launch-day deliverable. This is the loop for evolving the ranking after launch.

**Measure.** Use Algolia Analytics (and PostHog product analytics) to watch:
- click-through rate and click position per query (are good results in the top slots?),
- conversion (search → product/vendor detail view),
- no-results and low-results queries (a synonym, typo-tolerance, or searchable-attribute gap),
- popular queries (candidates for curation / Query Suggestions).

**Decide.** A signal change should be motivated by one of the above, not intuition. Candidate levers, roughly in expected order of adoption:
1. Rank `products` on a shrunk rating average, counted only once a product has 5 or more reviews (§6). *(AECI-636 PR-B, 2026-09-22: reworded. `desc(review_count)` stays in the ranking meanwhile by ruling, §3.1. The full §7 rewrite belongs to AECI-283.)*
2. Add a secondary `integrations` custom signal to fix the §5 tie-break gap (after AECI-86).
3. Synonyms / `Query Suggestions` for the popular- and no-results queries.
4. Per-attribute relevance tuning (e.g. demote `description` further, or mark attributes for exact-only matching).
5. Recency or popularity signals if the data supports them without becoming a pay-to-win proxy (§1).

**Roll out.** Every change is code: edit `INDEX_SETTINGS` / `MECHANISM_RANK` in `packages/shared/src/algolia.ts`, update the matching section of this doc in the same PR, and let `applyIndexSettings()` push it through the per-environment path in §1.1 (CI applies settings for staging, demo and production; there is no preview tier). `algolia.spec.ts` must be updated to assert the new settings. Prefer Algolia A/B testing (two index configurations) to validate a ranking change against live metrics before making it the default, rather than flipping production ranking blind.

**A change the ranking page describes bumps that page's version (AECI-1621).** `/docs/trust/how-ranking-works` is a versioned page: the Terms link it, so it is a promise (§7a). If a ranking change makes any sentence on that page false, the same PR edits the page, bumps its version, adds the new version file and adds a line to its `## Versions` list. A spec fails any edit to the page until the version moves. The old version stays readable at `/docs/trust/how-ranking-works/v<version>`. How to bump it is in `apps/web/src/content/README.md`. A change that alters what the page promises is a `decision` under `LEGAL_IMPACT_REVIEW.md`, so Chris rules before it is built. *As built 2026-11-18 (AECI-1363, legal branch 6):* version 1.1 is current. It added an "A product page" section that states the order of each list on a product page, so changing one of those orders also bumps the page. *On the redesign branch (sync 6, 2026-11-18):* version 1.2 is current. It adds the Browse menu, Similar products, the long-list category groups, the hero's partner-category list and the empty pair page's closest matches. Its wording waits for Chris's approval on AECI-1894. *Since 2026-12-03 (AECI-2346):* version 1.3 is current. It adds the order of the "Through {platform}" group, "Products on {product}" and the "Data it holds" list (`STAGE_1_5_SPEC.md` §14.14). 1.2 reached production on November 30, 2026, so 1.3 is a new version and 1.2's file is frozen. Chris approved freezing 1.2 and publishing 1.3 on 2026-12-03, so AECI-1894's "record 1.2's hash when Chris approves" note is closed. A later wording change to the 1.2 text becomes 1.4. *Ruled by Chris on 2026-12-04 (AECI-2382):* the product-page list "Extensions built within" a product is now "Products built within". 1.3 went live that day, so the sentence was edited into 1.3 in place, with no 1.4. Its order is unchanged.

**Evaluating a lever before there is enough data.** The full loop above runs on real query data — that is [AECI-283](https://linear.app/aec-integrations/issue/AECI-283), unblocked since go-live ([AECI-247](https://linear.app/aec-integrations/issue/AECI-247), 2026-07-03) but only actionable once launch traffic has accumulated meaningful Algolia analytics. Until then, the dev-only **`/preview/search-relevance`** harness ([AECI-286](https://linear.app/aec-integrations/issue/AECI-286)) ranks a curated AEC fixture set under the candidate levers above (Baseline, Ratings-forward, Coverage-weighted, and a tunable Balanced blend) so the trade-offs can be *seen and felt* before any `INDEX_SETTINGS` change. It is a **client-side model** of `customRanking`, not Algolia: a deterministic token-overlap text score stands in for Algolia's textual ranking, the lexicographic strategies mirror the real "signals only break textual ties" model, and the weighted strategies illustrate a best-match alternative where signals can override text. The pure logic lives in `apps/web/src/app/preview/search-relevance/ranking-strategies.ts` (unit-tested); the surface itself is covered by `apps/web/e2e/preview-search-relevance.spec.ts` (reorder behavior + axe). It touches no production setting and is production-blocked by `isPreviewPath`. *(AECI-636 PR-B, 2026-09-22: its Baseline strategy now models the new production `customRanking`.)*

---

## 7a. Substantiation and retention (AECI-1621)

The Terms say "Payment never changes the order in which products are listed or returned in search" (since 2026-11-26, AECI-2230, counsel ruling 65). Under Florida's unfair trade practices law (FDUTPA, Fla. Stat. 501.204) that claim is defended with records held when it was made (counsel Q23, `LEGAL_COUNSEL_RECORD.md`). This section lists every such record and where it lives. **Each one is kept at least four years**, the limitations period counsel named, and longer under a litigation hold (`runbooks/legal.md` "Litigation hold notice").

| Record | Where it lives | How it is kept |
|---|---|---|
| Ranking code, and the input list that shows a plan is not an input | `packages/shared/src/algolia.ts` (`INDEX_SETTINGS`), `packages/shared/src/listing-tier.ts` (`PRODUCT_LISTING_TIER_INPUTS`, `VENDOR_LISTING_TIER_INPUTS`), `apps/api/src/lib/sort.ts`, and this document | git, every version with its date. The change log is the git history plus this doc, which changes in the same PR (§1, §7) |
| Tests for "plans do not affect ranking, placement or review publication" | `packages/shared/src/entitlements.spec.ts` (the seven assertions, `STAGE_2_PAID_TIERS_SPEC.md` §3.2), `algolia.spec.ts`, `apps/api/src/lib/ranking-firewall.spec.ts`, `review-reply-ranking-firewall.spec.ts` | git. The tests can be re-run at any commit. GitHub keeps CI run logs for its own retention period, not four years |
| The paid-plan capability list | `CAPABILITIES` and `TIER_CAPABILITIES` in `packages/shared/src/entitlements.ts` | git |
| Each version of the Terms and the paid-plan agreement | `/legal/*` and its archives, `legal_versions` (`ADMIN_PANEL_SPEC.md` §5.22, ADR 0054) | Versioned pages and the published-version table. Never deleted |
| Manual ranking and moderation actions, with actor and reason | `audit_log` (`STAGE_1_SPEC.md` §26) | Four years after the action, longer while a litigation hold is open (§26.6, AECI-1638). The legal retention prune deletes it after that. An account deletion nulls the actor id, and the action stays |
| Moderation records, the same standard for every vendor | `reviews` and its moderation columns, the moderation audit rows | The app database, with the audit rows above |
| Ranking snapshots before and after a plan starts or ends | `plan_change_snapshots` (`DATABASE_SCHEMA.md` §9.16) and the JSON objects under `evidence/plan-snapshots/` in each `UPLOADS` bucket (`ANALYTICS.md` §11d, ADR 0056) | 4-year R2 bucket lock on `evidence/`. Nobody can delete or overwrite an object |
| The public ranking page, every version | `/docs/trust/how-ranking-works` and its archive `/docs/trust/how-ranking-works/v<version>` | Each version is a file in git and an archived page. A change bumps the version (§7) |

**What a snapshot holds.** Each plan start or end on a product writes two snapshots: one at the event, and one 30 days later, which shows a cancellation caused no later demotion. Each holds the product's `listing_tier` and its inputs, its search record as the sync would write it, its review count, ratings, creation date and integration count, and its position and list size in `/products`, each taxonomy page it is on, and the home "most integrated" list. Positions use the public list queries against the live database catalog at `taken_at` (D1 for snapshots taken before the cutover); they do not read cached page responses. **They do not record an Algolia search position.** The `created_desc` replica shares the Newest sort, but its timestamps are whole seconds and its ties read `listing_tier` and review count, while the database uses the full stored timestamp and `id`. The index can also lag the database (§6). No live Algolia query is made (ADR 0056). The saved `algolia_record` is what the sync would write at `taken_at`, not a read of the stored index record. A snapshot holds no personal data. It also records whether a plan is live now, as context. The modules that build it are kept outside the ranking firewall's file names for that reason (`STAGE_2_PAID_TIERS_SPEC.md` §3.2).

**Pulling the evidence.** `runbooks/legal.md` "Pull the ranking evidence for a product".

---

## 8. Cross-references

- `/docs/trust/how-ranking-works` — the public ranking page the Terms link (`apps/web/src/content/docs/trust/how-ranking-works.md`). Versioned since AECI-1621: each version is archived at `/docs/trust/how-ranking-works/v<version>`, and a change this doc describes bumps it (§7).
- §7a — the substantiation records and their four-year retention; ADR 0056 for the plan-change snapshots.
- `STAGE_1_SPEC.md` §7 — Search section; §7.1 record shapes, §7.2 faceting, §7.3 (the stub this doc fulfills), §7.4 sync strategy, §7.5 InstantSearch, §7.6 per-locale indexes.
- `packages/shared/src/algolia.ts` — `INDEX_SETTINGS`, `MECHANISM_RANK`, `mechanismRank()`, `indexSettingsFor()`, `applyIndexSettings()` (the operative configuration).
- `packages/shared/src/algolia-records.ts` — Zod record schemas (fields available to rank/facet on).
- `apps/api/src/lib/algolia-transforms.ts` — Drizzle rows → Algolia record transforms; sets the derived `mechanism_rank`.
- `packages/shared/src/listing-tier.ts` — the `listing_tier` computation (§3.1), shared by both record builders.
- [AECI-636](https://linear.app/aec-integrations/issue/AECI-636) — retires `integration_count` as an ordering signal. Part A put `listing_tier` on the records (§3.1, §3.2, §6). Part B changed `customRanking` and retired the "Most integrations" replicas and D1 list sort (§3, §5, §5a).
- `packages/shared/src/algolia.spec.ts` — settings assertions that co-verify this doc.
- `DATABASE_SCHEMA.md` — origin of `integration_count`, `product_count`, `review_count`, `rating_overall_avg`.
- `CACHE_STRATEGY.md` — the sibling lifted-from-spec doc this one mirrors in structure.
- `adr/0006-algolia-over-cloudflare-ai-search.md` — why Algolia was chosen as the search backend.
- [AECI-137](https://linear.app/aec-integrations/issue/AECI-137) — index settings + record shapes as code (Phase 3.2).
- [AECI-175](https://linear.app/aec-integrations/issue/AECI-175) — per-tab sort dropdown via replica indexes (§5a); deferred from [AECI-142](https://linear.app/aec-integrations/issue/AECI-142) (Phase 3.9).
- [AECI-86](https://linear.app/aec-integrations/issue/AECI-86) — re-enable integration seeding in `POST /api/promote` (populates the integrations index).
- `STAGE_1_5_SPEC.md` §13.1 / §13.5 — the delivered tier's two tables, and the `integration_count` lockstep (26 expressions plus four deliberate exclusions since AECI-1010, asserted as `LOCKSTEP_SITES` in `count-lockstep.spec.ts`) that §4.2 and §5 follow from. Sites 15 and 16 (AECI-789) are the Algolia **membership** id-sets behind the orphan sweep, not counts; they decide which objects stay in the `integrations` index.
- [AECI-698](https://linear.app/aec-integrations/issue/AECI-698) — the mechanism vocabulary revision that introduces `integrator` (§4.1).
- [AECI-721](https://linear.app/aec-integrations/issue/AECI-721) — the powered-edge migration: `integrator` in the enum, the pinned evidenced-pair rank (§4.2), and the `integration_count` semantics change (§5).
- [AECI-735](https://linear.app/aec-integrations/issue/AECI-735) — settled that `iPaaS` is retained permanently, re-gated the `partner` retirement on [AECI-712](https://linear.app/aec-integrations/issue/AECI-712), and added the six-way vocabulary lockstep tests (§4.3).
- [AECI-283](https://linear.app/aec-integrations/issue/AECI-283) — run this §7 tuning loop on real query data (unblocked at go-live 2026-07-03; needs accumulated launch traffic).
- [AECI-286](https://linear.app/aec-integrations/issue/AECI-286) — `/preview/search-relevance`, the fixtures-based lab for evaluating the §7 levers before the query data exists (see §7).
- [AECI-49](https://linear.app/aec-integrations/issue/AECI-49) — the `CACHE_STRATEGY.md` precedent for lifting a spec section into a canonical doc.
- [AECI-298](https://linear.app/aec-integrations/issue/AECI-298) — Stage 1.5 search/SEO follow-through: deferral of per-pair Algolia records (§3.4) + the future `{prefix}_pairs` shape.
