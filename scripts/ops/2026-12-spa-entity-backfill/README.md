# SPA entity backfill (AECI-940)

Sets `page_views.product_id` or `vendor_id` on in-app (SPA) views of a product or vendor page
written before the AECI-940 ingest change. Chris ruled on 2026-12-16 that in-app navigation
counts toward product and profile views (`VENDOR_PERFORMANCE_SPEC.md` §2.3 rule 1). Since
AECI-940, ingest resolves the id of an SPA view of `/products/<slug>` or `/vendors/<slug>`
from its concrete path, the lookup arrivals already used (`resolveEntity` in
`apps/api/src/lib/page-view-ingest.ts`). Older SPA rows store the concrete path but no id.
This script fills it with the same lookup.

**Not run on any deployed tier in AECI-940.** Run it after the API Worker with the AECI-940
ingest change is live on the tier.

The first command is a dry run against the local D1. The second writes production.

```bash
scripts/ops/2026-12-spa-entity-backfill/run.sh --env local
```

```bash
scripts/ops/2026-12-spa-entity-backfill/run.sh --env production --apply --allow-production
```

## What it does

- Reads `navigation = 'spa'` rows that name no product and no vendor, whose concrete path is
  exactly `/products/<slug>` or `/vendors/<slug>`.
- Sets the id of the product or vendor that holds that slug today, by `products.slug` or
  `vendors.slug` only, as ingest does. A slug that names nothing today stays NULL.
- Adds one guard ingest does not need: the product or vendor must have been created on or
  before the view. So an old view never lands on a product that took its slug later.
- Walks the table in id ranges of 50,000, two UPDATEs per range, so no statement reads more
  than 50,000 rows by primary key. The range count is capped at 400.
- Prints the counts before and after, the projection, and the first day with SPA rows.

## Rows it leaves NULL

| Rows | Why |
|---|---|
| A slug that names no product or vendor today | Unknown, retracted, or renamed. Ingest does not follow `slug_redirects` either, because a retired slug 301s before the page renders |
| A slug a product or vendor took after the view | The created_at guard |
| A sub-page, a pair page, a trailing slash, or another case | Not a product or profile view. The tracker sends the router's path, which has no trailing slash |
| A taxonomy page | The ruling covers product and profile views only. Ingest leaves these unresolved too |
| A row with no `navigation` | Rows before AECI-585 (2026-08-13) cannot be told apart from arrivals |

Renamed products and vendors are the one real gap: their old SPA views stay NULL. The
projection's `left NULL` row counts every row in this table.

## What it never does

- It writes only where both ids are NULL. A re-run changes nothing.
- It never touches `is_owner_visit`. Ingest decided that flag from the same slug when the row
  was written (`lib/owner-visit.ts`), so an owner's own SPA view is already excluded.
- It never touches the pair ids, `is_operator`, a classification, or any other column, and
  never deletes a row.
- It writes no audit row. `page_views` is log-class (ADR 0022).

## After a run

1. **The seam note.** `SPA_ENTITY_ATTRIBUTION_STARTS_AT` in
   `apps/api/src/lib/vendor-performance.ts` holds the production deploy day of AECI-940.
   After a production run, set it to the `first_spa_day` the script prints: every SPA row
   from that day now names its entity. Rows before it have no `navigation` flag, so the
   seam cannot move further back. If that day is older than the report's 400-day window,
   the note stops firing on its own. Record the change in `VENDOR_PERFORMANCE_SPEC.md`
   §4.4. A staging or demo run changes nothing here, because the constant is production's.
2. **The per-product rollup.** `page_view_product_daily` holds per-product counts per day
   (`ANALYTICS.md` §11f). The 00:45 run rebuilds only the 32 closed days ending yesterday. So
   the night after a run, the home page's "Most viewed" (30 days) and trending (7 days) count
   the backfilled views, with no further step. Older days keep their pre-backfill counts until
   they are rebuilt. Nothing reads days older than 32 from the rollup today. If a reader
   needs them, rebuild them with the traffic classification backfill, which rebuilds each
   day's rollup as it goes (`ops:backfill-traffic-classifications`, `docs/runbooks/alerts.md`
   "Traffic classification").
3. **Readers of raw rows.** The Performance report, the digest's top products, the
   `/admin/traffic` product breakdown and the page-view feed read raw `page_views`. They
   count the backfilled views at once.
4. **The record.** Write the tier, the date and the before and after counts on AECI-940.

## Files

| File | Role |
|---|---|
| `backfill-products.sql` | The product UPDATE for one id range. `__LO__` and `__HI__` are the bounds |
| `backfill-vendors.sql` | The vendor UPDATE for the same range |
| `projection.sql` | The dry-run count, by outcome: `product`, `vendor`, or `left NULL` |
| `run.sh` | Before counts, projection, `--apply` over id ranges, after counts |

`apps/api/src/lib/spa-entity-backfill.spec.ts` runs the three SQL files against the migrated
test harness. It checks the page shapes and the lookup against ingest's rule, the created_at
guard, the id range, that a re-run changes nothing, and the projection.
