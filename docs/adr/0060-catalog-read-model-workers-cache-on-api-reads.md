# ADR 0060: Catalog read model: Workers Cache on the product and pair API reads

- Status: **Accepted.** Built. Amended 2026-12-23 for the Postgres flip (ADR 0065), in effect when the flip merges.
- Date: 2026-12-01
- Issue: AECI-2259 (epic AECI-2256, incident AECI-2253)
- Rulings: Chris, 2026-11-29 (invalidate at the purge send, accept a live build on the first read after a write, a daily sample of 50) and 2026-12-01 (Workers Cache over the D1 document table, a 24-hour TTL)
- Relates to: ADR 0020 (native Workers Cache, queue purge); ADR 0021 (async promote, `dispatchHook`); ADR 0016 (D1); `docs/CACHE_STRATEGY.md` §5 ("The API response cache"); `docs/API_CONTRACTS.md` §6.1 and §6.3

## Context

On 2026-11-27 a crawler burst overloaded production D1 (AECI-2253). D1 runs one query at a time per database, so an expensive read caps the request rate. After the taxonomy counts (AECI-2257), the largest read cost is the catalog's own pages (production, 7 days to 2026-11-28):

| Query | Runs | Rows read | DB time |
|---|---|---|---|
| Product list and detail (two shapes) | 22,992 | 18.3 M | 142 s |
| Pair-page integration lists (two shapes) | 63,731 | 18.7 M | 106 s |

Every request rebuilt its payload from raw tables, though the catalog changes only on a write. Both payloads depend on the URL only: `GET /api/products/:slug` reads no query, cookie or session, and the pair read depends on its URL and its version selectors.

The first draft of this ADR proposed a D1 table of stored JSON documents, deleted at the purge send and rebuilt on the next read. Before it was built, Chris asked whether caching the API responses would be simpler. Workers Cache caches "any `fetch()` invocation of the Worker", service bindings and `ctx.exports` loopbacks included (https://developers.cloudflare.com/workers/cache/). A staging spike tested it.

## Decision

1. **Workers Cache on the API, not a document table.** The API Worker gains a `CachedReads` entrypoint with Workers Cache enabled in the staging, demo and production `exports` blocks. The default entrypoint stays uncached, because it handles every write. It forwards two reads through the `ctx.exports` loopback: `GET /api/products/:slug` and `GET /api/products/:slug/integrations/:otherSlug`, both with no query string. Before forwarding it strips `Cookie`, `Authorization` and `x-d1-bookmark`.
2. **An allowlist keeps per-visitor data out.** Workers Cache bypasses only a request that carries `Authorization`. Our signed-in traffic carries a cookie, so the header is not a safety. The allowlist in `apps/api/src/lib/api-cache.ts` is the safety, and a spec proves both routes return identical bytes with and without a session.
3. **A 24-hour TTL, kept fresh by the purge.** A 200 is stored `public, max-age=0, s-maxage=86400, stale-while-revalidate=60` and tagged with every product, vendor and term slug in its body. Before any page purge leaves `CACHE_PURGE_QUEUE`, the API cache is purged by the same tags, at every API entry point (`fetch`, `scheduled`, `queue`, `PromoteWorkflow.run`). A 5-minute TTL protects only against repeats within minutes. A crawler burst over the long tail hits the cache only if most of the catalog is already in it.
4. **A miss builds live.** The first read after a write, an eviction or an API deploy runs today's handler and stores the result.
5. **Variants stay live.** Query-string reads (`?context_version=`, `?other_version=`), `/timeline` and `/alternatives` are never cached.
6. **Never stored at the SSR edge.** The SSR `/api/*` passthrough returns `private, no-store` and drops `Cache-Tag`. The `Renderer` cache key drops the query string on `/api` paths, so storing API JSON there would answer a versioned read with the cached default.
7. **A daily drift check.** `api_cache_drift` (data quality, `warn`) samples 50 cached reads, half products and half live pairs. It compares each with a read that bypasses the cache, purges the page's tags on a difference, and names the URL.

## Evidence (staging, 2026-12-01)

| Window | Requests | Hit rate | What it was |
|---|---|---|---|
| Round 1 | 1,548 | 0% | Cold, fills the cache |
| Round 2 | about 1,548 | about 100% | All hits |
| Burst, first pass | about 1,548 | about 1% | 5 to 7 minutes after the fill, past the 300 s spike TTL |
| Burst, later passes | about 3,100 | 98–100% | Hits |

The burst returned 4,641 of 4,644 requests as 200. Three were connection-level drops at the client, and there were no 5xx. A vendor-info edit showed on the product read immediately, so the purge on write works.

## Consequences

- A product or pair read served from the cache does no D1 work. Inside the TTL the hit rate measured about 99%.
- **Cost.** Every call to `CachedReads` is a billed Workers request, hits included. The estimate is about 236,000 a month for these two routes, at most about $0.07 past the 10 million included.
- **Staleness.** A writer whose purge misses a tag leaves a page stale for up to 24 hours. The daily drift check finds and purges such entries.
- **Deploys.** Each API deploy starts the cache empty, because the cache key includes the Worker version.
- **Not built.** There is no D1 document table, no rebuild path and no `built_at` guard. That is less code than the first draft.

## Alternatives considered

- **A D1 table of stored documents** (this ADR's first draft). It keeps documents until a write and needs no request billing. It needs a table, a rebuild path, a stale-write guard and a drift check. Rejected after the spike, as more code for the same freshness.
- **KV in front of D1.** It is eventually consistent, allows one write per second per key, and a purge can re-cache a stale value. Rejected.
- **R2.** It needs tens of milliseconds per read, plus an index to find the documents a write touches. Rejected.

## Amendment 2026-12-23: the reason changes, the cache stays (AECI-2638)

**Takes effect when the Postgres flip merges (ADR 0065).**

"D1 runs one query at a time per database" is no longer the reason for this read model. Postgres runs queries concurrently. The Workers Cache layer stays on its own merit: a cached product or pair read does no database work, costs no Hyperdrive round trip, and serves while the database is down. The 24-hour TTL, the purge-send invalidation and the daily sample are unchanged. The rejected "D1 table of stored documents" would now be a Postgres table. It stays rejected for the same reasons.
