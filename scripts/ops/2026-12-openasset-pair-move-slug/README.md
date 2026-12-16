# 2026-12 OpenAsset pair move-row slug rewrite (AECI-2348)

> **Run record only. Do not copy this folder.** A product rename through `ops:rename-slug`
> rewrites move rows itself since AECI-1960. This folder repairs the one row left behind by
> the AECI-1574 rename, which ran before that.

**Status: COMPLETE 2026-12-03.**

| Step | State |
|---|---|
| 1. Preflight read | **done 2026-12-03**: one row, below |
| 2. `apply.sql` against production | **done 2026-12-03 03:15 UTC**: 2 changes (the move row and its audit row) |
| 3. Verify read | **done**: the row names `openasset-source`. Audit row `c4305098-baff-4d61-be1e-f73e01a6ca4c`. The integration is live on `procore` ↔ `openasset-source` |
| 4. Edge purge | **not run**: no `ADMIN_PURGE_TOKEN` in the shell. The cached empty pages, stored 22 s after the write, expired at 900 s |
| 5. URL check | **done 03:31 UTC**: both pair orientations 301 to `/products/openasset-source/integrations/procore` and `/products/procore/integrations/openasset-source`. The old `openasset-connector` URL reaches the live page in two hops, 200, indexable |

## What this changes

`integration_endpoint_moves` (`DATABASE_SCHEMA.md` §4.3a) records the pair an integration
moved away from, as two product slugs. The pair page reads it to 301 an empty pair to the
integration's current pair. One row still names the retired slug:

| integration_id | from_product_a_slug | from_product_b_slug | moved_at |
|---|---|---|---|
| `fe24c729-3320-4ac3-b2b4-822f9c5ff9fa` | `openasset-connector` | `procore-project-management` | 2026-09-17T03:02:27.957Z |

So `/products/openasset-connector/integrations/procore-project-management` 301s by slug
redirect to the `openasset-source` pair, which is empty and `noindex`, and the move lookup
there finds nothing. `apply.sql` changes `openasset-connector` to `openasset-source` on that
row. The pair stays canonical. It writes one `product.updated` audit row on OpenAsset Source
in the same batch, with `metadata.endpoint_moves`, the shape `ops:rename-slug` writes.

**Safe to run twice.** Tested on a scratch database built from every migration on
2026-12-03: apply twice, rollback twice, then apply again. Each step changed the row once
and wrote one audit row, and each repeat wrote nothing.

## Run order

Run every command from `apps/api`, with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`
set. `--env production` resolves `aeci-app-production` to the US database through
`wrangler.jsonc`.

### 2. Apply

```
pnpm exec wrangler d1 execute aeci-app-production --env production --remote --file ../../scripts/ops/2026-12-openasset-pair-move-slug/apply.sql
```

### 3. Verify

Expect one row naming `openasset-source`, and one audit row.

```
pnpm exec wrangler d1 execute aeci-app-production --env production --remote --command "SELECT integration_id, from_product_a_slug, from_product_b_slug FROM integration_endpoint_moves WHERE integration_id = 'fe24c729-3320-4ac3-b2b4-822f9c5ff9fa'"
```

```
pnpm exec wrangler d1 execute aeci-app-production --env production --remote --command "SELECT id, created_at FROM audit_log WHERE metadata LIKE '%AECI-2348%'"
```

### 4. Purge the pair page

Needs `ADMIN_PURGE_TOKEN` in the shell.

```
curl -sS -X POST "https://www.aecintegrations.com/admin/purge?source=ops-aeci-2348" -H "authorization: Bearer $ADMIN_PURGE_TOKEN" -H "content-type: application/json" -d '{"tags":["pair:openasset-source__procore-project-management"]}'
```

### 5. URL check

Both should now 301 to the integration's current pair page. If that integration has been
retired since, the page stays empty with no redirect, which is correct.

```
curl -sS -o /dev/null -w "%{http_code} %{redirect_url}\n" https://www.aecintegrations.com/products/openasset-source/integrations/procore-project-management
```

```
curl -sS -o /dev/null -w "%{http_code} %{redirect_url}\n" https://www.aecintegrations.com/products/procore-project-management/integrations/openasset-source
```

## Rollback

`rollback.sql` puts `openasset-connector` back and writes its own audit row. Run it the same
way as step 2, then purge again.
