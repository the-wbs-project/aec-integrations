# Vendor provenance backfill (AECI-1912)

Fills the two stores that record what a vendor seat wrote, for writes made before
migration 0144. Live writers keep them true from then on.

- `vendor_logo_uploads` lists each stored logo a vendor saved. The brand asset removal job
  reads it to find replaced uploads after a claim ends (`STAGE_2_5_SPEC.md` §11).
- `products.vendor_authored_hashes` holds the SHA-256 of each text field a vendor last
  saved. The removal election reads it (`STAGE_2_5_SPEC.md` §12.2).

**Run on staging, demo and production on 2026-12-03 (AECI-2333).** Each re-run reported
zero to write. The readers no longer read the audit history, so a new tier must run this
before it serves vendor data from before migration 0144.

**Historical since the Postgres move (AECI-2636).** Every Postgres tier is loaded from a D1
tier this already filled (`apps/api/scripts/pg-load.ts`), so no Postgres tier can hold
vendor data from before migration 0144 without the two stores. Its SQL is SQLite, so it
does not run on Postgres. Its spec, `vendor-provenance-backfill.spec.ts`, was removed for
that reason. Read it from git history if you need it.

| Tier | Logo rows | Hash keys |
|---|---|---|
| staging | 0 | 1 |
| demo | 1 | 0 |
| production | 1 | 4 |

The first remote dry run failed. D1 caps a compound SELECT at five terms and rejects a
long GLOB pattern, and local SQLite has neither limit. `plan.mjs` now nests the union and
tests the path with a length check and a short GLOB.

The dry run below reads the local D1 and writes nothing.

```bash
node scripts/ops/2026-12-vendor-provenance-backfill/run.mjs --env local
```

This command writes production, and needs the go-ahead first.

```bash
node scripts/ops/2026-12-vendor-provenance-backfill/run.mjs --env production --apply --allow-production
```

Run it after the API Worker that writes the stores is live. It only fills what is
missing, so a re-run writes nothing new.

## What it reads

| Store | Source |
|---|---|
| `vendor_logo_uploads` | Vendor-portal profile and product saves with a stored logo. Before-states whose `logoSource` is `vendor`. Vendor and product rows whose `logo_source` is `vendor` now. A product row counts for every vendor in `product_vendors`, as the audit reader does |
| `products.vendor_authored_hashes` | The newest vendor-portal `product.updated` row that touched the field, when its value is the one stored now. For description and summary, a vendor create also counts when no later write touched the field |

Only a stored logo path counts: `/api/logos/` and 64 hex characters. The hashes are SHA-256
of the stored text, computed in Node, because D1 has no hash function.

## What it writes

Only the two stores, and only what is missing. A hash write also checks the row's
`updated_at` is the one it read, so a save during the run is not overwritten. It writes no
audit row: both stores are derived records of audited edits (ADR 0022). `updated_at` does
not move, so Algolia and public sorts do not see it. Nothing is shown publicly, so nothing
is purged.

## How to undo

Do not. The readers no longer fall back to the audit history, so deleting the inventory
rows or the hashes takes those fields and logos out of the election and the removal job.
Live writes since the deploy would be lost too. Re-run this script instead: it only fills
what is missing. There is no rollback flag.
