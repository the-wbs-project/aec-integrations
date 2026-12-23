# AEC Integrations — Edge Cache Strategy

**Status:** Active — source of truth for AECi edge caching
**Model:** Native Cloudflare Workers Cache (a cache HIT skips the `Renderer` render; the uncached gateway still runs). Design & rationale in [ADR 0020](adr/0020-workers-cache-and-queue-purge.md) (amends [ADR 0004](adr/0004-pro-plan-and-cache-tag-purge.md); reverses the mechanism in [ADR 0028](adr/0028-promote-purges-cloudflare-directly.md)).
**Supersedes (for caching specifics):** `STAGE_1_SPEC.md` §9.1 / §9.2 / §9.3
**Established by:** Phase 2 (`STAGE_1_PHASE_2_SPEC.md` §8); migrated to native Workers Cache by the AECI-314 epic (WC-1…WC-11 / AECI-315…325)
**Companion docs:** `STAGE_1_SPEC.md`, `STAGE_1_PHASE_2_SPEC.md`, `API_CONTRACTS.md`, `CICD_PLAN.md`, `OBSERVABILITY.md`

> **How AECi edge caching works.** The SSR Worker sits behind **native Cloudflare Workers Cache** (`cache.enabled` in `apps/web/wrangler.jsonc`): the platform stores each cacheable response from its `Cache-Control` and serves future HITs **without running the Worker** — there is no hand-rolled `caches.default` match/put. Key normalization (utm-strip / per-route allowlist / canonical order / multi-select CSV sort) runs in a two-entrypoint **gateway** — the `default` export (cache off) computes `cacheKeyFor(url)` and forwards to the cached **`Renderer`** entrypoint via `cf.cacheKey` (§4a). Invalidation is native `ctx.cache.purge()`: in-process for `POST /admin/purge`, and cross-Worker (promote / moderation / datatool) over the **`aeci-cache-purge-{env}` Cloudflare Queue** whose SSR consumer delegates into `Renderer` (§5). The crawler `noindex` gate is baked into the cached payload on the MISS render (§7.1). The old HTTP `callCloudflarePurge` purge-by-tag transport and `CF_PURGE_API_TOKEN` were **retired in WC-10 (AECI-324)**.
>
> **Deployment status.** Native caching is **live on the `staging`, `demo` and `production` SSR envs**. AECI-1443 (epic AECI-1440, ruled 2026-10-21) added the `exports` block to `demo` and then to `production` in `apps/web/wrangler.jsonc`. Each tier is cached from the promote that carries its block. Local SSR runs from the top-level wrangler block, which has no `exports` block, so it is uncached. The `preview` tier was retired 2026-10-10 (AECI-1268). The preconditions for the rollout shipped in #1022: the gateway apex 301 (AECI-1441), private-path 404s that are never cached (AECI-1442), and the arrival write on HIT and MISS (AECI-1297). Rollback is in `docs/runbooks/alerts.md` "Native cache rollback".
>
> **Page views on a cache hit.** The gateway writes the `page_views` arrival after `Renderer` answers, so a hit is counted like a miss (AECI-1297, [`design/edge-log-and-page-views.md`](design/edge-log-and-page-views.md) §3).

---

## 1. Plan availability & Workers Cache limits

`Cache-Tag` and purge-by-tag are available on **all Cloudflare plans as of April 2025** — `Cache-Tag` is the AECi strategy from Phase 2 onward (this reversed the "Enterprise-only" assumption baked into earlier drafts of `STAGE_1_SPEC.md` §9). AECi runs on the **Pro** plan.

Native Workers Cache is **zoneless**: no zone-level cache configuration touches it. Cache Rules, the "ignore query string" toggle, and dashboard / API / Terraform `purge_cache` calls all operate on the separate zone CDN cache and are **inert** against Workers Cache — which is exactly why cross-Worker invalidation goes through the queue rather than a zone purge (§5). The limits that bind are Workers Cache's own: **≤ 1000 `Cache-Tag` values per response**, **≤ 1024 chars per tag** (printable ASCII, case-insensitive), and **≤ 100 purge operations (tags plus path prefixes) per `ctx.cache.purge()` call, at 5 calls a minute with a bucket of 25**. Workers Cache purges "always use the Free tier limits" ([Workers Cache limitations](https://developers.cloudflare.com/workers/cache/limitations/)). A call over 100 is rejected whole, so none of its tags is purged. Production confirmed it: 64 failed purges of 101 to 149 tags from 16 promotes, 2026-11-25 to 2026-12-01 (AECI-2053). So every purge path splits at 100 (§5): producers send at most `CACHE_PURGE_QUEUE_MAX_TAGS` (100) tags a message, and the SSR consumer and `POST /admin/purge` split anything larger again with `chunkPurgeOptions`. The retired HTTP purge transport capped a call at **30 tags** (ADR 0004, superseded on transport by ADR 0020).

### Operating notes (moved from CLAUDE.md, 2026-09-23)

- The zone plan is external account state. Re-verify it on audit. It was last checked 2026-09 (Pro). **From the 2026-10-04 cutover the zone is on The WBS Project's Enterprise plan** (AECI-1161, ADR 0036). Native Workers Cache is zoneless, so nothing here changes with the plan or the account. The Pro-plan limits quoted below (for example the 30 tags per call on the retired HTTP purge) describe the old zone.

---

## 2. Tag vocabulary

`Cache-Tag` values are comma-separated strings, ≤ 16 KB per response, no spaces. A page whose tags would pass Cloudflare's limits keeps the most important ones and still renders (§3, "A page never fails on its tag list").

| Tag | Attached to |
|---|---|
| `product:{slug}` | The product detail page for that slug. **Since AECI-978 it also rides the retired-slug 301** (§3 rule 6): when `/products/{retired}` redirects, the response carries **both** `product:{from_slug}` and `product:{to_slug}`. Set by the resolver on `RESPONSE_INIT`, not by `withCacheHeaders`, for the same reason the moved-pair 301 is: a 3xx gets no path-derived tag there. |
| `vendor:{slug}` | The vendor detail page for that slug. Carries the AECI-978 retired-slug 301 on the same terms as `product:{slug}` above — this is where the `bluebeam` → `nemetschek-group` mapping lives now that it is data rather than a Worker route. **Since AECI-2221 the `ops:retract-product` CLI derives it** for every vendor in the AECI-2193 reach-stamp scope: the retracted product's vendors and the vendors of every product on an edge the retract deletes or detaches. Each of those pages shows an integration count the retract moves. |
| `pair:{min}__{max}` | The Stage 1.5 consolidated product-**pair** page (`/products/:context/integrations/:other`). `{min}`/`{max}` are the two product slugs in **alphabetical** order (`min` = context), so the tag is **orientation-independent** — both `/products/A/integrations/B` and its mirror carry the same `pair:` tag. The page also embeds `product:{slug}` for **both** products, so a promote touching either product — or a claim on the integration — purges it. Emitted by both the pair page SSR (AECI-294) and the promote deriver (`promote-cache-tags.ts` → `pairCacheTag`, AECI-297), which must stay in lockstep. **Since AECI-953 it also rides the moved-pair 301** (`STAGE_1_5_SPEC.md` §7.2a): when a promote re-points an endpoint the old URL redirects to the new pair, and the redirect carries the **old** pair's tag so the same promote can purge it. That tag is set by the resolver on `RESPONSE_INIT`, not by `withCacheHeaders` — a 3xx is neither 2xx nor 404 there, so it gets no path-derived tag and no route TTL. **Since AECI-991 the same tag also rides the retired-ENDPOINT pair 301** (§3 rule 6): when a pair URL names a slug `slug_redirects` has retired, the response carries the **old** pair tag, the **new** pair tag, and `product:` for each slug that changed. **Since AECI-904 the `ops:retract-product` CLI derives it too**, through the same `pairCacheTag`, for every connector-evidenced pair a retraction deletes. It adds `product:` for both endpoints and the connector, and prints the set as a `POST /admin/purge` body for the operator to run. |
| `integration:{id}` | Stage 1.5 (AECI-294) retired the `/integrations/:id` detail page; this tag now rides the **301 redirect** to the pair page (so a promote on that integration can purge the cached redirect). |
| `category:{slug}` | Category browse page. **Since AECI-979 it also rides the retired-slug 301** (§3 rule 6) on the browse route, carrying `category:{from_slug}` and `category:{to_slug}`. The same holds for the three sibling tags below. |
| `audience:{slug}` | Audience browse page. Carries the retired-slug 301 like `category:{slug}`. |
| `phase:{slug}` | Project phase browse page. Carries the retired-slug 301 like `category:{slug}`. |
| `trade:{slug}` | Trade browse page (`/trades/:slug`, AECI-538). Emitted for **every** trade, published or not — the publication gate (`STAGE_1_SPEC.md` §5.5a) controls indexability, not cacheability, and an unpublished page still renders and still needs purging when its product set changes. **Purge caveat:** because the `/trades` index and the primary-nav flyout list *published* terms only (the facet sidebar is exempt — its counts are scoped, see `TRADES_VOCABULARY.md` §6), a promote that pushes a term across (or back under) the `TRADE_PUBLISH_MIN_PRODUCTS` floor changes those surfaces too — so **any write that changes a product's trade set** must purge `index:trades` and `taxonomy` alongside `trade:{slug}`, and mark the sitemap dirty (AECI-542/546, AECI-1505: the sitemap is rebuilt by a job, not purged by the writer, see "The sitemap rebuild" in §5). "Touching" includes a **removal**, which can push a term back under the floor. **There are three such writers, and they must stay in lockstep (the third, the AECi facet lock, is at the end of this row):** (1) `POST /api/promote` — the response echoes only the trades that were *set*, so `promote.ts` reads the product's prior trades before the batch and passes them to `cacheTagsForPromote` as `removedTradeSlugs`; and (2) `PATCH /api/vendor/products/:id` (AECI-665), where a vendor assigns their own trades — `productEditTags` (`routes/vendor.ts`) already holds both sides and keys the purge on the **symmetric difference** of the before/after sets, so re-saving an unchanged set purges nothing (tighter than promote's trigger, which cannot diff; an unchanged trade's browse page is already covered by the `product:{slug}` tag it embeds). (The three sibling facets have no equivalent rule: without a publication gate, a change only staleness-affects that one browse page, which the 5-minute TTL covers.) **Both writers announce a newly-published trade URL since AECI-944.** This row used to read "Only promote submits newly-published trade URLs to IndexNow/Google; a vendor edit purges the edge but does not ping a crawler." That was true while no vendor held a seat. `PATCH /api/vendor/products/:id` now buffers the same published trade URLs into `indexnow_queue`, and queues them for Google at tier 3 in `gsc_recrawl_queue` (`DATABASE_SCHEMA.md` §9.8). **Since AECI-1186 only a Managed vendor does this**: a vendor-origin write whose session has no active entitlement still purges the edge and buffers nothing for either engine. Promote is not gated. It resolves the publication floor post-commit exactly as promote does, so a sub-floor `noindex` trade page is still never announced. **A third writer since AECI-1382 (2026-10-23):** an AECi facet lock on `trade_slugs` (`POST /api/admin/field-overrides`) rewrites the trade set and purges through the same `productEditTags`, so it keeps the symmetric-difference rule. It announces nothing to IndexNow or Google, as for every AECi correction. A trade it pushes across the floor is found by the sitemap and the next crawl. |
| `taxonomy` | Any page whose cached HTML renders the full taxonomy term set — home (`/`) and the flat taxonomy index pages (`/categories`, `/audiences`, `/phases`, `/trades`). The header's Browse menu (AECI-1774) reads the term set client-side from `/api/taxonomy`, so it does **not** bake terms or counts into page HTML and doesn't carry this tag. Its server HTML holds only the fixed labels and index links. |
| `index:products` / `index:categories` / `index:audiences` / `index:phases` / `index:trades` | The respective index pages. (AECI-165 removed the `/vendors` and `/integrations` index pages — they 301-redirect to `/products` — so `index:vendors` / `index:integrations` are no longer emitted.) |
| `index:home` | The home page (`/`). Its credibility row and the hero's "Most viewed" row render the `home.*` `stats_cache` values, which a successful promote refreshes (AECI-305). Since AECI-1509 the refresh and its `index:home` purge run from the debounced `STATS_QUEUE` consumer, at most about once a minute and within about 60 s of the last promote (`lib/home-stats-refresh.ts`). Since AECI-2379 that refresh re-hydrates the "Most viewed" ranking the daily cron stored, so a promote or hide changes the row's names and drops hidden products, and the ranking itself moves once a day. Distinct from `taxonomy` (which the home page also carries but only fires on a term-set change) and from `route:index` (incident-only, §3.3). |
| `sitemap` | `sitemap.xml`. **Writers do not purge it since AECI-1505.** They mark the sitemap dirty and the `sitemap-rebuild` job purges the tag once, after it has stored a fresh build (§5, "The sitemap rebuild"). The tag derivers still return `sitemap`, so the list of writers that owe a sitemap change is unchanged. The tag still arrives on the queue, with `source: 'scheduled'`, and `/admin/purge` still accepts it. |
| `route:detail` / `route:index` / `route:browse` | Coarse-grained tags for bulk invalidation in incidents |
| `route:404` | Single sentinel tag on 404 responses — cacheable-route 404s and 404s on public non-cacheable paths (see §4). A 404 on a never-cacheable path (`/auth`, `/account`, `/welcome`, `/admin`, `/vendor`, `/search`, the email token pages `/unsubscribe`, `/claims/confirm`, `/notifications/mute`, and the claim offer page `/claims/offer`) carries no tag (AECI-1442, AECI-1848, AECI-2428). Used for bulk-purge via `POST /admin/purge` after a config fix (e.g. slug regenerated, route table corrected). 404s have no entity identity so this is the only invalidation handle. Emitted by `withCacheHeaders` in `server-runtime.ts`, not by `buildCacheTags`. |

Every cacheable response carries **at minimum**:

- One entity-specific tag (e.g. `product:procore`)
- One route-class tag (e.g. `route:detail`)
- Tags for every entity *embedded* in the response (a product page references its vendor → also tags `vendor:{vendor-slug}` so editing the vendor invalidates affected product pages)

---

## 3. Tag composition rules

Codified so callers don't re-derive the rules per surface:

1. **Entity tag + route-class tag are mandatory.** Every cacheable response sets at least one entity-specific tag (e.g. `product:procore`) and exactly one route-class tag (`route:detail` | `route:index` | `route:browse`). A response that doesn't fit either category isn't cacheable — see §4.
2. **Embedded entities also tag.** Any entity rendered in the response — even transitively — contributes a tag. A product detail page embeds its vendor → also `vendor:{vendor-slug}`. The product-PAIR page embeds both products → also `product:{context-slug}` and `product:{other-slug}` (plus each mechanism's `built_by` vendor and its connector product, pushed by the resolver. The connector is `powered_by_product` on an `integrations` row and `via` on a `connector_evidenced_pairs` row, and both are tagged, and on an empty pair every closest-match product in both lanes, AECI-1829), and carries its own `pair:{min}__{max}` tag — so both a product edit and a claims-only promote (AECI-297) repaint it. A browse page tags each product it **shows**: one `product:{slug}` per card on the grid page drawn, not every product matching the facet (AECI-2056). Each card also prints its vendor's name, so the browse page tags each distinct vendor on those cards too, once (`vendor:{slug}`, AECI-2055). A product joining or leaving the term reaches every page and sort variant through the page's own `{kind}:{slug}` tag, which the membership writers purge (§5). A write to a product **off** the page can move it onto the page, by a rename under the A to Z sort or a new review, edge or rating under the other sorts. That move waits for the 5-minute browse TTL. The page draws nothing of that product until then, so nothing it shows is stale past a purge. A vendor rename purges `vendor:{slug}` only, and before AECI-2055 it did not reach the four taxonomy browse pages. A page that renders the taxonomy nav also carries `taxonomy`. This is what makes purge-by-tag exhaustive — editing a vendor invalidates every product page that displays it, with no URL bookkeeping.
3. **Coarse tags for incident response.** `route:detail` / `route:index` / `route:browse` exist for bulk invalidation when something goes wrong at the route-class layer (e.g. a layout change that needs to repaint every detail page). Don't use them for routine writes.
4. **A connector's product page tags its powered edges — and a promote purges it** (Stage 1.5 Addendum B, `STAGE_1_5_SPEC.md` §12.4). A `product_role: 'connector'` detail page reads the integrations it **powers**, including Convention-A edges where it is also an endpoint. Two halves, both required: **(a)** the resolver pushes `integration:{id}` plus **both** endpoint `product:{slug}` tags per powered edge; duplicates, including the page's own tag, are deduplicated; **(b)** the promote ingest emits **`product:{poweredBySlug}`** from each integration result that names a powered-by product (`promote-cache-tags.ts`, fed by `PromoteIntegrationResult.poweredBySlug`). Rule (b) reaches a connector that is neither the promoted product nor an endpoint. Without it a promote touching an Agave-powered edge leaves `/products/agave-erp-sync` stale until TTL. ~~**Bounded gap:** re-pointing an edge to a different connector purges only the **new** one.~~ **Closed by AECI-1897:** a re-point also echoes `PromoteIntegrationResult.movedFromConnectorSlug`, and the promote purges `product:{slug}` for it. A de-route already named the old connector in `poweredBySlug`. Since AECI-730 the response also carries the **preserved** connector's slug: when a payload names a connector that doesn't resolve, the ingest leaves `powered_by_product_id` as it was rather than nulling it, and reads the stored value off the pre-update row so rule (b) still purges the connector whose hub actually renders that edge.

4a. **A promote that re-points an ENDPOINT purges the pair page the edge left** (AECI-953, `STAGE_1_5_SPEC.md` §7.2a). This is the endpoint-move half of rule 4's bounded gap, and it is now **closed**.

   Everything else in this file derives its pair and product tags from the **post-update** endpoints, because that is all the response used to carry. So an edge moving from `procore-project-management` to `procore` purged `pair:okta__procore` and left `pair:okta__procore-project-management` serving a cached copy of an edge it no longer holds, until TTL. AECI-726 did that to 37 live URLs at once.

   `PromoteIntegrationResult.movedFromSlugs` now carries the two endpoint slugs the edge left, and `cacheTagsForPromote` emits **`pair:{min}__{max}` for the old pair plus `product:{slug}` for both old endpoints**. No new vocabulary — only the emission.

   Three notes:

   - **`movedFromSlugs` is a purge target, not state.** Nothing stores it. The durable half of the same event is the `integration_endpoint_moves` row the ingest writes in the same batch, which is what makes the old URL **301** rather than merely repaint. Without this purge the 301 would be invisible behind a cached 200.
   - **Both old endpoints get a `product:` tag**, not just the one that changed. The product the edge moved away from lost a row from its own integrations table and is otherwise unreachable here: it is no longer an endpoint, and on a promote of the *other* endpoint it is not `response.product` either.
   - **Nothing fires on a no-op or a swap.** The ingest compares the two endpoints as an **unordered** pair, so a re-promote that restates them — or one that merely swaps source and target, which AECI-920's direction corrections do in bulk — writes no move row and echoes no slugs.

4b. **A promote purges `product:{slug}` for every product an edge touches** (AECI-1897). That set is `edgeProductSlugs` in `promote-cache-tags.ts`: each edge's source, target and connector, the endpoints it moved away from (rule 4a) and the connector it moved away from (rule 4). Before AECI-1897 the deriver tagged only the promoted product, so a NEW edge left the other endpoint's page stale until TTL. That page did not yet carry the promoted product's tag, so rule 2 could not reach it. The gap matters more now, because the public vendor `integration_count` is reach. The vendor page lists its products with a `product:{slug}` tag each, so purging every touched product also repaints every vendor page whose count moved. The Algolia hook re-indexes the same products' vendors, plus any vendor the product join replace dropped.

5. **A connector-catalogue sync purges the endpoint pages whose reach line moved** (AECI-892, `STAGE_1_5_SPEC.md` §13.7). Until 2026-09-14 the connector-lane tables had **no** tag vocabulary at all and that was deliberate (AECI-714): `connector_catalogs` / `_catalog_surfaces` / `_stubs` / `_stub_mappings` / `_pairs` / `_evidenced_pairs` are written only by `POST /api/promote/connector-catalog`, and no cacheable route's output depended on them **yet**. That was a positive statement rather than an omission, with the obligation stated as transferring to whichever issue first rendered them. §13.7's *"N more pairs reachable via connectors"* line is that first public reader, so the transfer has happened and this is it.

   The tag set is exactly what the parked rule named: **`product:{connectorSlug}` plus `product:{slug}` for each endpoint whose reachable count moved**. No new vocabulary — both tags already exist — only the emission, in `cacheTagsForConnectorPage` (`apps/api/src/routes/promote-cache-tags.ts`) and `dispatchConnectorHooks` (`apps/api/src/routes/promote-connector.ts`), which is now three hooks rather than two.

   Four rules come with it, and each is a way the emission could be wrong while still enqueueing something:

   - **Never `pair:{a}__{b}`.** §13.7 forbids enumerating reachable pairs at all, so no pair page renders one and the tag would purge a page whose content did not move. The *delivered* tier keeps that tag (rule 4 above); the reachable tier has no URL to name.
   - **Never marks the sitemap dirty.** Reachable pairs create no URLs. A 30-page sync of ~3,573 stubs would otherwise force a rebuild of `sitemap.xml` for nothing. The connector-catalog promote arm calls neither `markSitemapDirty` nor a sitemap purge (AECI-1505).
   - **A page that writes nothing purges nothing.** The slug set is collected where statements are emitted, so an unchanged re-sync enqueues no message at all. Without that, the nightly six-catalogue sync repaints the whole catalog.
   - **A pair row moving purges BOTH its endpoints**, even when no mapping rides the page. AECI-890 wrote 669 pair rows and touched not one mapping; a mapping-only collector would have purged nothing on the largest reach change to date.

   **A second producer since AECI-724: the mapping edit.** `PATCH /api/admin/connector-stub-mappings/:id` and `PATCH /api/vendor/connector-stub-mappings/:id` write one mapping on a vendor-managed catalogue, and an edited `mapped` row clears the provenance gate. When the row was or becomes publishable, the handler enqueues the same tag shape post-commit: `product:{slug}` for the product losing the row, the product gaining it, and the connector (`apps/api/src/lib/connector-mapping-edit.ts`). An edit publishable on neither side purges nothing. The bounded gap below applies to it unchanged.

   **Bounded gap:** deleting a mapping purges the product that lost it, not the partners that lost *it*. Closing that needs a pairs-by-stub read plus a mappings read per partner stub — three round trips to repaint pages whose only change is one line's integer. Same shape and disposition as rule 4's re-pointed-connector gap: those pages go stale until TTL. The emission is live on staging, demo and production.

6. **A retired-slug 301 is tagged on the SURVIVOR** (AECI-978, `STAGE_3_SPEC.md` §2.6 option B). `slug_redirects` maps a retired product/vendor slug to the one that replaced it, and the detail resolver emits a 301 on its not-found branch rather than a 404.

   Every other permanent redirect in the app is **immutable** — `/disciplines/*`, `/vendors`, `/integrations`, `/integrations/:id` — and carries no tag on that basis, because there is nothing an edit could make wrong. This map is the exception §2.6 predicted: an operator can add, retarget or delete a row, so the redirect needs a purge handle.

   The redirect carries **both** slugs — `{entity}:{from_slug},{entity}:{to_slug}` — because each answers a different way it goes wrong:

   - **`{to_slug}`, the survivor.** A rename or a further retirement of the destination makes this 301 point somewhere wrong, and that write already purges `{entity}:{to_slug}` through the ordinary rules.
   - **`{from_slug}`, the retired slug — and it is NOT redundant.** The obvious reasoning is that a deleted row has no writer, so nothing would ever emit its tag. That is wrong in the one case that matters: the row **comes back**. A re-promote of that slug purges `product:{from_slug}` and nothing else, and without this tag the edge keeps redirecting readers away from a page that is live again for the full 24h `s-maxage` — while the resolver itself has already started serving the page, because a live row beats a mapping. AECI-953 tags the **old** pair for exactly this reason.
   - **Editing the map itself is an operator action with no automatic purge.** Changing a `slug_redirects` row purges nothing — there is no writer to hook. Follow it with `POST /admin/purge` on either tag, or wait out the 24h `s-maxage`. The one exception is `ops:rename-slug` (AECI-1960): after its batch it calls `POST /admin/purge` itself with `{entity}:{old}`, `{entity}:{new}` and `route:404`, when `ADMIN_PURGE_TOKEN` is in the shell, and prints the call otherwise.

   The redirect carries `public, max-age=3600, s-maxage=86400` — a mapping, not content — set on `RESPONSE_INIT` by the resolver, because `withCacheHeaders` hands a 3xx to `ensureNoStore`, which only fills in a *missing* directive.

   **Since AECI-991 the map also rewrites the PAIR route's path prefix.** `/products/{from_slug}/integrations/{x}` 301s to `/products/{to_slug}/integrations/{x}` on the pair route's own not-found branch (`STAGE_1_5_SPEC.md` §7.2b). A merge-then-retire had been leaving every pair page under the retired slug on a 404 while the product page itself redirected correctly — AECI-809 did that to 44 indexed Autodesk Construction Cloud pair URLs.

   That redirect carries **four** tags rather than two, because the URL it names is a pair page and not a detail page:

   - **`pair:{old_min}__{old_max}`** — the retired slug COMES BACK. Same argument as `{from_slug}` above: a re-promote of that slug purges its own pair tags and nothing else, and without this the edge keeps redirecting readers away from a page that is live again.
   - **`pair:{new_min}__{new_max}`** — the destination pair changes or empties, so the 301 stops being the right answer.
   - **`product:{from_slug}` and `product:{to_slug}`**, for each URL slug that actually changed. An unmapped endpoint's product page has nothing to do with this redirect and gets no tag.

   The `Cache-Control` is the same `public, max-age=3600, s-maxage=86400`, set the same way and for the same reason.

   **Since AECI-979 the map also covers the four taxonomy browse routes.** `entity` admits `category`, `audience`, `phase` and `trade`, and the taxonomy browse resolver reads the map on its own not-found branch. The redirect carries `{kind}:{from_slug},{kind}:{to_slug}` and the same `Cache-Control`, through the same helper as the detail routes (`setSlugRedirectResponse` in `apps/web/src/app/core/api/slug-redirects.ts`). One rule differs. A detail 301 drops the query string. A browse 301 **keeps the query params in `LISTING_CACHE_KEY_PARAMS` and drops every other param**. A browse URL's query is content (`page`, `sort`, `view`, the facet ids), so the redirect must carry it. The 301 is edge-cached under the §4a key, though, and that key varies on the allowlist only. A `Location` built from the raw query would hand whichever `utm_*` warmed the entry to every later visitor. The AECI-926 Worker route this replaced had exactly that leak.

   **No discovery channel advertises a `from_slug`.** Three surfaces, each filtering at its own choke point: `sitemap.xml` excludes them from the product, vendor and (since AECI-979) taxonomy term lists (the `slug_redirects` read in `apps/api/src/lib/sitemap-build.ts` since AECI-1505); the **IndexNow drain** drops a buffered URL whose path now only redirects, which is the last gate before the wire and the only one that catches a URL buffered by a promote *before* the mapping was seeded; and **`gsc_recrawl_queue`** filters at ENQUEUE rather than at the operator's read, because its rows persist until cleared by hand and hiding one at read time would leave it disagreeing with the `/admin` count badge. That last one has a bounded residual — a URL queued before its mapping was seeded stays on the list — which the operator can clear, that being the whole interaction model of the queue.

   **All three filter on EXACT paths, and AECI-991 makes that a second bounded residual rather than a clean line.** A pair URL naming a retired endpoint now only redirects too, and `/products/{retired}/integrations/{other}` is not in the retired-path set. It is left out on purpose: a buffered URL is written from a promote's own results, so a pair URL can only enter the queue while both endpoint products are live, and a prefix matcher inside a helper whose contract is exact-path membership is how a filter starts suppressing URLs it knows nothing about. The residual is a URL buffered before its mapping was seeded and drained after — a submitted 301 costs a crawl, not correctness.

7. **A host page lists its extensions, and a promote purges it** (AECI-710, `STAGE_1_5_SPEC.md` §13.3b). An extension's page shows "Built within {host}" in the sidebar, and the host's page lists "Products built within {host}" in the body. Both come from `product_extensions`. Two halves, the same shape as rule 4:

   - **(a) Embedded tags.** The product detail resolver pushes `product:{slug}` for every host and every extension it renders (rule 2). An edit to a rendered neighbour purges the page. So does a **removed** relation: the host page that still lists a dropped extension carries that extension's tag, and the extension's own promote emits it.
   - **(b) Promote emits the host.** An **added** relation is the case (a) cannot reach, because the host's cached page does not carry the new extension's tag yet. So when a promote writes a product, the cache-purge hook reads the product's post-commit hosts (`extensionHostSlugs`, `apps/api/src/lib/product-extensions.ts`) and `cacheTagsForPromote` adds `product:{hostSlug}` for each. No new tag vocabulary. The promote ledger shape is unchanged, and a replay re-reads the same committed set. A failed read logs `aeci.api.promote.extension_host_read_failed` and purges everything else.

   - **(c) Module families (AECI-2343, `STAGE_1_5_SPEC.md` §14.12).** `product_extensions` also holds `kind = 'module'` rows, "Part of {platform}". `extensionHostSlugs` returns the parents of **every** kind plus a module's **siblings** (the other modules of its platform), read post-commit, so a promote that links a module purges its platform and its siblings, whose pages do not carry the new module's tag yet. A proposal accept that creates a module purges the same family. `PUT /api/admin/products/:id/module-of` purges the product, the old platform, the new one and every module of each, at most `CACHE_PURGE_QUEUE_MAX_TAGS` per message. A data-list write purges only the product, which reaches every page that embeds its tag. A removed link needs nothing more, because the old family's pages still carry the module's tag.
   - **(d) Row and claim writers need no fan-out code** (§14.12(b)). Each purges the `product:` tag of both endpoints of the row it writes, and part (a) of §14.12 puts every family member's tag on every module page, so an endpoint purge on the platform or a sibling reaches every module page in the family. One test per writer class asserts both endpoint tags: promote (`promote-product-relations.spec.ts`), vendor (`vendor-integration-edits.spec.ts`), AECi (`admin-flow-corrections.spec.ts`, and since AECI-2352 the contest accept in `admin-contests.spec.ts` and the owner write in `sync-service-ownership.spec.ts`) and retraction (`retract-product.spec.ts`, and the consumer in `retraction-consumer-repair.spec.ts`). AECI-2343 fixed the one writer that did not: `buildCacheTagsForProduct` now purges the other endpoint and the pair page of every deleted `integrations` row, not only of evidenced pairs. Since AECI-2352 the retraction consumer (`scripts/ops/2026-09-retraction-consumer`) purges for itself. After its verify it calls `POST /admin/purge` on the tier with `product:` for both endpoints and the connector, `vendor:` for their vendors, and `pair:` for each deleted row. It sends 100 tags a request. Without `ADMIN_PURGE_TOKEN` in the shell it prints the calls instead, as `ops:rename-slug` does.
   - **(e) The embedded half (AECI-2344, §14.12(a)).** `productDetailResolver` pushes `product:{slug}` for the platform (`module_of`) and every sibling (`sibling_module_slugs`) on a module page. For every row of the "Through {platform}" lane it pushes `integration:{id}`, the filed-on record's and the partner's `product:{slug}`, and the partner's `vendor:{slug}` (rules 2 and 10). On a connector endpoint row (AECI-2406) the partner is the connector, so a purge of the connector reaches the module page. On a connector-delivered pair (AECI-2407) it also pushes the connector's `product:{slug}` through `pushConnector`, because the lane's "Via {connector}" group names and links it. A promote of the pair purges both endpoints and the connector (`edgeProductSlugs`). A platform page pushes `product:{slug}` for every "Products on" tile. The API response cache (ADR 0060) tags the same family from the body: `module_of`, `modules` and each `filed_on` and partner are `{ slug }` objects, and `sibling_module_slugs` is a bare string list that `apiCacheTags` names in `PRODUCT_SLUG_LISTS`.

8. **A listing hide or restore purges every page that named the listing** (AECI-1238, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.6). A hidden company or product answers 404, and so does any pair page that touches a hidden product. So the purge must reach every page that rendered one. `listingPurgeTags` in `apps/api/src/routes/admin-listing-hide.ts` builds the set after commit:

   - `vendor:{slug}` for the hidden or restored company, the other companies of each affected product, and the builders of every touching integration or pair.
   - `product:{slug}` for each affected product, each counterpart and each connector.
   - The pair tag of every touching integration or pair.
   - The `category:`, `audience:`, `phase:` and `trade:` term tags of the affected products.
   - `index:products`, `index:home`, `index:trades`, `taxonomy` and `sitemap`.

   Three rules come with it:

   - **`source: 'moderation'`**, the same as the other admin overrides.
   - **At most 100 tags per queue message** (`CACHE_PURGE_QUEUE_MAX_TAGS`, AECI-2053). A large company can exceed one message. `sitemap` stays in the first chunk, and `purgeTags` turns it into the dirty mark, never a tag (AECI-1505).
   - **The recrawl and home stats follow.** The removed or restored company, product and pair URLs go to the recrawl buffer, and `requestHomeStatsRefresh` runs after commit, because the home stats come from `stats_cache`, not from the cached page.

9. **A product page lists its similar products** (AECI-1785). The resolver pushes `product:{slug}` for every card in "Similar products", so an edit to a shown product purges the page (rule 2). A product newly added to a shared category, renamed into the first six, or restored from a hide (rule 8), carries no tag the page holds yet. The page shows it within the 15-minute detail TTL (§4). The page carries no `category:{slug}` tag, so promote's term tags do not reach it.
10. **A product page names each integration partner's vendor** (AECI-1720). Each card and table row prints "by {vendor}" (`ProductIntegrationItem.partner_vendor_name`). A vendor rename is a vendor promote, which purges `vendor:{slug}` only, and the partner's `product:` tag does not move. So the resolver pushes `vendor:{partner_vendor_slug}` for every row with a vendor on record.

11. **A page never fails on its tag list** (AECI-2025). Until AECI-2025, `buildCacheTags` threw past 16 KB, after the render, so a product page with more than about 160 integrations returned 500. Each integration adds about 102 bytes: `integration:{uuid}` (49), the partner's `product:{slug}` (about 31) and the partner's `vendor:{slug}` (about 22). Taxonomy browse pages (one `product:` tag per product in the term, unpaged, until AECI-2056 limited them to the grid page shown), connector product pages (three tags per powered edge) and vendor pages can reach the limit the same way. The fix is in the shared helper, so it covers all of them.

    **Cloudflare's limits**, which Workers Cache shares with the zone cache ([Workers Cache limitations](https://developers.cloudflare.com/workers/cache/limitations/#cache-tag-limits), [Purge by tags](https://developers.cloudflare.com/cache/how-to/purge-cache/purge-by-tags/#a-few-things-to-remember), [Workers Cache purge](https://developers.cloudflare.com/workers/cache/purge/#purge-by-tag)):

    | Limit | Value |
    |---|---|
    | The whole `Cache-Tag` value, after the header name, commas included | 16 KB (`CACHE_TAG_MAX_BYTES = 16_384`) |
    | Tags per response | 1,000 (`CACHE_TAG_MAX_COUNT`) |
    | One tag | 1,024 characters (`CACHE_TAG_MAX_TAG_LENGTH`), printable ASCII `0x21`–`0x7E` |
    | An invalid tag | silently dropped at storage time; the response is cached with the rest |

    **How the list is cut.** `composeCacheTags` (`apps/web/src/server/cache-tags.ts`) returns `{ value, truncated, cacheable, total, kept, droppedByType, invalid }`. `buildCacheTags` keeps its string signature and returns `value`. Neither throws.

    - A list of valid tags that fits is byte-for-byte what it always was, in push order. Tests pin that for a product page and for a page that carries `taxonomy`.
    - A tag over 1,024 characters or with a character outside printable ASCII is skipped and counted, because Cloudflare would drop it anyway. So "byte-for-byte" holds for valid tags only. A skipped tag counts as left out, and moves the page to Tier A or Tier B by its type, as below.
    - A list that does not fit keeps tags by rank, and by push order within a rank: the **mandatory** tags (`route:*`, the page's own entity tag, `taxonomy`), then `pair:` and the **lead vendor**, then `product:`, then the other `vendor:` tags, then term and index tags, then `integration:`. A tag is kept if it still fits, so a short tag can fill room a long one could not. The kept tags keep their push order, so the header is deterministic.
    - The **lead vendor** is a `vendor:` entity pushed with `lead: true` (`CacheTagEntity.lead`). The mark is explicit, not a matter of push order. Only the product page sets it, on the product's own vendor (`product-detail.resolver.ts`, `pushEmbedded`). The vendor page needs no mark: its vendor is the page's own entity tag, which is mandatory. If a vendor is pushed twice, a `lead` mark on either push protects it.

    **Two tiers.** Which tags were left out decides what happens to the response. Both return 200.

    | Tier | Left out | Response | `aeci.cache.tags.truncated` `reason` |
    |---|---|---|---|
    | A, degraded | only `integration:`, non-lead `vendor:`, term or index tags | cached on `TAG_OVERFLOW_TTL` (§4) with the kept tags | `degraded_ttl` |
    | B, uncacheable | any mandatory, `pair:`, `product:` or lead `vendor:` tag | `private, no-store`, no `Cache-Tag`. The shared cache never stores it, the same as the non-cacheable branch. The SEO and security headers stay | `uncacheable_product_tags_dropped` |

    **Why Tier B exists.** The Vendor Terms promise that the claimed label comes down "at once" when a claim ends, and that a sourced logo comes down "at once" on an objection (`apps/web/src/content/legal/vendor-terms.md`, "Your content and our license to publish it"). Those purges travel by tag. A page that cannot carry the tag must not be stored, so nothing a purge removes can be served stale.

    **Which `vendor:` tags an "at once" promise needs** (checked 2026-11-24 for AECI-2025):

    - A logo upload, a sourced-logo objection or removal on a vendor purges `vendor:{slug}` only (`apps/api/src/routes/logos.ts:295`). So does an AECi field override on a vendor (`apps/api/src/routes/admin-field-overrides.ts:370`).
    - A cached page renders a vendor's logo in two places: the vendor's own page (`apps/web/src/app/vendors/vendor-detail.ts:154`, where `vendor:` is the mandatory entity tag), and the product page's facts card, which shows the product's own vendor (`apps/web/src/app/products/product-facts-card.ts:150`). That vendor is the lead vendor, so dropping it is Tier B.
    - A partner row prints the partner vendor's **name** only ("by {vendor}", rule 10). The pair page prints the builder's name only ("Offered by", `apps/web/src/app/products/products-pair.ts:1191`). Browse and similar-product cards render the product's logo and claim state, not the vendor's. So a dropped partner, builder or browse-card `vendor:` tag delays a vendor rename by at most 60 s and is Tier A. The browse cards' vendor tags (AECI-2055) are never pushed as lead.
    - A claim flip, a claim end or a handback purges `vendor:{slug}` **and** every `product:{slug}` the vendor holds (`apps/api/src/lib/vendor-handback.ts:302` `claimFlipTags`). A brand-asset removal does the same (`apps/api/src/lib/brand-asset-removal.ts:437`), and so does a `verified` flip (`apps/api/src/lib/vendor-cache-tags.ts:53`). The claimed state and the product logo on another page are therefore reached by `product:` tags, which are never dropped on a cached page.
    - A dropped `integration:` tag is reached by the page's own `product:` tag, which every edge promote emits (rule 4b). Its only other producer is the vendor's "Looks right" review stamp (`apps/api/src/routes/vendor-review.ts:348`), which moves a review date. Tier A.

    **Alerting.** Each cut list emits `aeci.cache.tags.truncated` (`route_class`, `reason`) on every render, on a native-cache MISS only (`docs/OBSERVABILITY.md`). A warn log carries the path, the tag counts, the bytes and the dropped types. A Tier B page is never stored, so it renders on every visit. Its log line is sampled: once per path per Worker isolate per 10 minutes (`TIER_B_LOG_INTERVAL_MS`), with `skipped_since_last_log`. A Tier A line is not sampled, because its page is cached. The PostHog alert `cache-tags-truncated` fires on any Tier B render in 24 h. Tier A is a watch column on the same insight and never fires. Runbook: `docs/runbooks/alerts.md` "Cache tags cut to fit".

    **A large taxonomy term page goes uncached. Fixed by AECI-2056 (2026-12-02).** A browse page (`/categories/:slug`, `/audiences/:slug`, `/phases/:slug`, `/trades/:slug`) used to tag every product in the term, not only the page it shows. At about 31 bytes per `product:` tag, a term past about 520 products passed 16 KB and went Tier B, uncached with every `?page=N`, `sort` and facet variant. Its `vendor:` tags (AECI-2055) put a term past about 300 products in Tier A, cached for 60 s. On 2026-12-02 the largest live term, the Construction phase, held 307 products, so it was Tier A. The page now tags the cards on its grid page only (`taxonomy-browse.resolver.ts`, rule 2), at most one page of `product:` and `vendor:` tags whatever the term's size. A term page is no longer cut for its size.

    **Not addressed here:** a coarser tag scheme for very large pages is not built. It would keep a 500-partner product page cacheable. Term pages no longer need it (AECI-2056).

### Cache-Tag header construction helper

Building the header is a single helper, implemented in Phase 2.10 ([AECI-56](https://linear.app/aec-integrations/issue/AECI-56)). Lives at `apps/web/src/server/cache-tags.ts`:

```typescript
buildCacheTags(opts: {
  route: 'detail' | 'index' | 'browse';
  entity?: { type: string; slug?: string; id?: string };
  embedded?: ReadonlyArray<{ type: string; slug?: string; id?: string }>;
  taxonomy?: boolean;
}): string;
```

`entity.type` is the tag prefix (`product`, `vendor`, `pair`, `integration`, `category`, `audience`, `phase`, `trade`, or `index` for index pages); `slug` or `id` is the suffix (slug for slug-keyed entities — the pair page passes the composite `{min}__{max}` as its `slug` — id for `integration:<id>`). `taxonomy: true` appends the global `taxonomy` tag — set on routes whose HTML renders the full taxonomy term set (home `/` and the flat `/categories`, `/audiences`, `/phases`, `/trades` index pages). Static pages with no §2 vocabulary entry (`/about`, `/methodology`, `/accessibility` (once AECI-1687 publishes it), `/vendor-program`, `/vendor-program/list-your-product`, `/updates`, `/roadmap`, `/legal` (the index, AECI-2237) and `/legal/*`, `/docs` and `/docs/*`) pass `entity` as `undefined`, yielding just the route-class tag.

`buildCacheTags` never throws (AECI-2025). The SSR runtime calls `composeCacheTags` in the same module, which also reports whether tags were left out and whether the page may still be stored (§3 rule 11).

The companion helper `cacheTagInputsForPath(localeStrippedPath)` (same module) returns the helper's input shape for every cacheable URL the SSR Worker handles, mirroring `ROUTE_CACHE_PATTERNS` in `server-runtime.ts`. Adding a new cacheable URL means extending both that table and `cacheTagInputsForPath` in the same change — and its per-route content-param allowlist (`cacheKeyParamsForPath` in `apps/web/src/app/core/route-cache-key.ts`, restored in WC-4; see §4a). Callers never construct `Cache-Tag` strings by hand.

---

## 4. TTLs per route class

`Cache-Control: max-age={browser} s-maxage={edge}`

| Route class | `max-age` (browser) | `s-maxage` (edge) |
|---|---|---|
| Detail pages | 0 | 900 (15 min) |
| Browse pages (category / audience / phase / trade) | 0 | 300 (5 min) |
| Index pages | 0 | 300 (5 min) |
| `/api/taxonomy` fetch (header Browse menu) | 0 | not edge-cached — `private, no-store` (see below); KV read-through, 5 min, in the API Worker |
| `sitemap.xml` | 0 | 3600. Since AECI-1505 the hour only bounds a stale edge copy after a taxonomy purge, because the `sitemap-rebuild` job purges `sitemap` itself after it stores a build. |
| `robots.txt` | 86400 | 86400 |
| `llms.txt` (AECI-785) | 86400 | 86400. Static and build-inlined, so no `Cache-Tag`: it changes only on deploy. |
| A Markdown copy, `/x.md` (AECI-1433) | the HTML page's | the HTML page's. Not stored itself: the gateway converts the HTML page's cache entry (§4a.2). The `Accept: text/markdown` form is `private, max-age=0`. |
| A 2xx whose tag list was cut, Tier A (§3 rule 11, AECI-2025) | 0 | 60 (`TAG_OVERFLOW_TTL`), or the route's TTL after the legal caps when that is shorter |
| A 2xx whose tag list was cut, Tier B (§3 rule 11, AECI-2025) | not stored | not stored: `private, no-store`, no `Cache-Tag` |
| 404 | 0 | 60 |

`max-age: 0` on browser is deliberate — the browser revalidates on every navigation, the edge absorbs the actual load. Combined with tag-based purge, the worst-case staleness for an end user is one edge round-trip after a write, not 15 minutes.

**Resilience directives (WC-3 / AECI-317).** The data-backed **detail + index/browse** route TTLs also carry `stale-while-revalidate=60` and `stale-if-error=86400`, so the native Workers Cache serves a just-expired copy for up to 60s while it revalidates in the background (smoothing the TTL-boundary latency spike) and a day-old copy if the origin 5xxs during revalidation. Static pages (`/about`, `/methodology`, `/accessibility` (once AECI-1687 publishes it), `/vendor-program`, `/vendor-program/list-your-product`, `/legal`, `/docs` and `/docs/*`), redirects, `sitemap.xml`, `robots.txt`, and 404s deliberately omit them. Values live in the `RESILIENCE` const in `server-runtime.ts` and are tunable. Under native Workers Cache the platform stores each response **from its `Cache-Control`** — there is no explicit `cache.put()`.

Per [AECI-43](https://linear.app/aec-integrations/issue/AECI-43), API responses themselves remain `Cache-Control: private, no-store`. Only SSR HTML is edge-cached.

**`GET /api/taxonomy` carries `total_products` with no purge path (AECI-1773).** The Browse menu's "All products" count rides on this response. The header fetches it in the browser after hydration (`TaxonomyNavStore`), so no cached SSR HTML bakes the number in and no `Cache-Tag` or purge is needed. The response stays `private, no-store` at the edge, and the 5-minute `TAXONOMY_KV` read-through is its only staleness bound.

Non-cacheable routes (`/api/*`, `/auth/*`, `/account*`, `/welcome`, `/admin*`, `/vendor*`, `/search`) are excluded from the cacheable branch in the SSR Worker entry — they emit `Cache-Control: private, no-store` and never reach the tag/TTL machinery. See `STAGE_1_SPEC.md` §9.1 and [AECI-35](https://linear.app/aec-integrations/issue/AECI-35) for the route classifier.

**`/admin/*` is deliberately uncacheable, and that must stay true.** The operator console renders one admin's view of the site, and the edge cache is keyed by URL — so a single cacheable `/admin` response would serve that view to the next visitor who happened to hit the path. `ADMIN_PANEL_SPEC.md` §9.2 makes "absent from `ROUTE_CACHE_PATTERNS`" a standing requirement rather than a current fact, and `apps/web/src/server.spec.ts` asserts `isCacheableRoute` returns `false` for `/admin`, its children, and their locale-prefixed forms. The panel's own API responses carry the same posture from the other side: `json()` in the API Worker defaults every response to `private, no-store`, and the `/api/admin/*` reads set no `Cache-Tag`. Do not add an `/admin` entry to `ROUTE_CACHE_PATTERNS` or to `cacheTagInputsForPath`.

**A legal notice's window boundary caps the TTL (AECI-1592).** The site-wide legal notice band (`STAGE_1_SPEC.md` §27.4) opens and closes on a date. A change notice runs from 30 days before its effective date through that day. Since AECI-1870 an in-force notice runs from 00:00 UTC of its effective day for 14 days, and the same cap ends every TTL at both of its boundaries. `capTtlAtLegalNoticeBoundary` (`server-runtime.ts`) lowers `s-maxage` and `max-age` to the seconds left until the nearest boundary, start or end, when that is shorter than the route's TTL, so no cached page outlives a boundary. Four rules come with it:

- **It is a cap and not a purge, on purpose.** Nothing is written on a boundary day, so there is no writer to enqueue a purge, and a purge cannot reach the browser copy of a static page (`max-age=3600`). There is no tag, cron or queue message for the band. Only the last TTL-length before a boundary is affected.
- **The notice must stay a committed file.** Adding or changing an entry is a deploy, and a deploy misses the whole cache because the key includes the Worker version. A D1 row would have no deploy to ride and would need a real purge.
- **The clock is read before the render.** The handler passes its `start` timestamp. A read after the render could put a page rendered just before a boundary on a full TTL past that boundary.
- **Three lags are accepted.** `stale-while-revalidate=60` can show the old band for up to 60 s on data routes. `stale-if-error=86400` can serve it for up to a day while the origin is failing, which is an outage condition. A 404 keeps `NOT_FOUND_TTL` uncapped, because `withCacheHeaders` replaces the route TTL on a 404, so a 404 page can show the old band for up to 60 s. None of the three has code.

**An upcoming legal version's effective moment caps every cacheable TTL (AECI-1689).** From 12:00 UTC of its `effectiveOn` an upcoming version is the current one with no deploy (`STAGE_1_SPEC.md` §27.3). `legalPageTtl` (`server-runtime.ts`) applies `capTtlAtLegalEffectiveMoment` to every cacheable page, not only `/legal/*`: the claim box on `/vendor-program/list-your-product` names the policy versions in force, and the claim pages, `/vendor-program` and the docs (`/docs/vendors/plans`) name or link legal versions, so their cached HTML must not outlive a moment either (AECI-1689 review). On each: `s-maxage` and `max-age` end at the next moment when it is sooner than the 24 h / 1 h TTL, the same cap as the notice boundary above, so a page rendered just before the moment expires at it. No purge, no tag, no queue message, and the response stays visitor-neutral with `Vary: Accept-Language` only: the decision depends on the clock and on D1, never on the visitor. Four rules come with it:

- **An unpublished version needs no shorter TTL.** For the Vendor Terms, the Managed Plan Agreement and, since AECI-1637, the Terms of Service and the Privacy Policy, the switch needs a `legal_versions` row. A publish before the moment changes nothing a page shows before the moment, since every page then shows the old version as current whatever D1 holds. It matters only at the moment, which the cap already covers: the first render after it reads the row. A publish after the moment is refused (`LEGAL_NOTICE_WINDOW`, reason `passed`), so a page rendered after the moment without a row can keep the full TTL: no write can make it wrong. So the publish write purges nothing.
- **A failed read is cached for a minute.** After the moment of an upcoming Vendor Terms, Managed Plan Agreement, Terms of Service or Privacy Policy version (AECI-1637: the two reader documents read it exactly as the agreements do) the SSR Worker reads `GET /api/legal/published`. If that read fails, the page shows the old version as current (fail safe) and the resolver sets `legalStateUncertain` on the request context. The page then leaves with `LEGAL_UNCERTAIN_TTL` (`s-maxage=60, max-age=0`) so the next minute's render tries again and no browser keeps it.
- **The cap uses the nearest moment of any upcoming entry, on every page**, like the notice cap. Each page expires once per moment, only in the last TTL-length before it. That is cheaper than keeping a list of every page that names a version, which would go stale. The browser corrects the claim box after hydration anyway (`LegalInForceClient`); the cap keeps the HTML itself right.
- **The clock is read before the render**, as for the notice boundary: the handler passes `start`. A render that decides after a moment that fell during it caps from `start` and expires within a second.

**A cut tag list shortens or removes the TTL (AECI-2025).** When a page's `Cache-Tag` list passes Cloudflare's limits, §3 rule 11 decides the tier. `tagOverflowTtl` (`server-runtime.ts`) applies after `legalPageTtl`, the way `LEGAL_UNCERTAIN_TTL` does. Four rules come with it:

- **Tier A takes the smaller of the route TTL and `TAG_OVERFLOW_TTL`** (`s-maxage=60, max-age=0`). A purge on a left-out tag cannot reach the page, so a minute bounds how long it can lag.
- **`stale-while-revalidate` keeps the route's value, capped at 60 s.** It is never longer than today's. A route without it gets none.
- **`stale-if-error` keeps the route's value.** It serves a stale copy only while the origin fails, the same accepted outage lag as for the notice band above. A purge still evicts the copy.
- **Tier B is never stored.** It leaves with `private, no-store` and no `Cache-Tag`, so a HIT cannot serve it. A page under the limits keeps its route TTL and its header byte for byte.

**Exception — 404 responses on non-cacheable paths (AECI-62):** if the Angular SSR renderer returns HTTP 404 on a non-cacheable path (e.g. an unknown URL caught by the `**` wildcard route), the Worker applies `NOT_FOUND_TTL` (`max-age=0, s-maxage=60`) and `Cache-Tag: route:404` instead of `private, no-store`. The 404 content is session-neutral (no user-specific data), so edge caching is safe and prevents a flood of unknown URLs from melting the SSR Worker. The `route:404` tag provides the same bulk-purge handle as on cacheable routes. All other non-cacheable responses (2xx, 3xx, 5xx) continue to emit `private, no-store`.

**A failed render is a 503 and writes nothing to the edge (AECI-2254).** When a resolver's API call fails with a 5xx, `fetchOrNull` rethrows, the navigation fails, and `@angular/ssr` returns `null` from `handle()`. It returns the same `null` for a URL it has no route for. The server-only `provideNavigationFailureFlag()` (`apps/web/src/app/core/ssr/navigation-failure.ts`) sets `navigationFailed` on the request context when the router emits `NavigationError`. `rendererNullResponse` in `server-runtime.ts` then answers 503 with `Retry-After: 30` and `private, no-store`. A `null` without the flag is still a plain 404. Every 5xx exit forces `private, no-store` and drops `Cache-Tag`, even when the render set its own through `RESPONSE_INIT`. A page the edge already holds keeps serving from `stale-if-error` during the outage. Before this, the 2026-11-27 D1 overload (AECI-2253) turned about 200 real pages into 404s that the edge cached for 60 s.

**The exception skips never-cacheable paths (AECI-1442).** A 404 on `/auth`, `/account`, `/welcome`, `/admin`, `/vendor` or `/search` (exact or any subpath, after locale stripping) stays `private, no-store` with no `Cache-Tag`. Since AECI-1848 the list also holds the three email token pages: `/unsubscribe`, `/claims/confirm` and `/notifications/mute`. Since AECI-2428 it holds a fourth, the claim offer page `/claims/offer`, whose link carries an offer's `?token=`. Their URL carries a per-recipient `?token=`, and the key would drop it. So no response on them may be stored, and the skip link's server-rendered href keeps the whole query there. Without that, a no-JavaScript Enter on the skip link reloaded the page without the token. `/claims` and `/notifications` themselves are not on the list. A 404 there can be a per-visitor answer. For example, the vendor-portal resolver maps a 403 to a 404 render for a signed-in visitor without access. Caching that publicly would serve it to every visitor for 60 s. `/vendor` is singular: `/vendors/:slug`, `/vendor-program` and `/vendor-program/list-your-product` are public and keep the exception. The predicate is `isNeverCacheablePath`, defined in `apps/web/src/app/core/route-cache-key.ts` and re-exported by `server-runtime.ts`. That module also holds the per-route cache-key params and `cacheKeyQuery`, so app code can emit a URL with the key's own query rules. `shared/in-page-href.ts` is the one reader: the skip link (`injectInPageHref`, AECI-1839) and the section nav, docs rail and vendor page nav (`injectInPageHrefFor`, AECI-1843). Its server render keeps exactly the params the key keeps, and the whole query on a never-cacheable path. It also keeps the whole query on any render from the non-cacheable branch that is not a 404, because nothing else on that branch is stored. The runtime says which branch it took with `edgeCacheable` on the request context (`server/request-context.ts`). The skip link reads that flag and `RESPONSE_INIT.status`, and computes again when the navigation ends, so a resolver's 404 counts (AECI-1848 review). A param that a cached page reads only after hydration is not in its key, so the server href drops it. `/vendor-program?vendor=` is the live case: an Enter on the skip link before hydration reloads the page without the claim-dialog seed. Chris accepted that limit on 2026-11-23 rather than add `vendor` to the route's key, which would split the cache into one entry per vendor slug.

---

## 4a. Cache key normalization (AECI-100 / WC-4)

Native Workers Cache keys on the **full, order-sensitive query string** by default, so without normalization `utm_*`/`fbclid` on shared links and different facet-click orders would each fragment the cache for pages that render identically. AECi normalizes the key with **`cacheKeyFor()`** behind the two-entrypoint **gateway pattern** (ADR 0020 §2), so `utm_*`/`fbclid` de-fragment, `?a=1&b=2` == `?b=2&a=1`, and the AECI-223 multi-select CSV collapses regardless of order. **Mechanism:** the SSR Worker's `default` export is a gateway (`exports.default.cache.enabled: false`, so it runs on every request); it computes `cacheKeyFor(url)` and forwards the *original* request to the cached `Renderer` entrypoint via `ctx.exports.Renderer.fetch(request, { cf: { ...request.cf, cacheKey } })`. A custom `cf.cacheKey` **replaces the path+query** in the native key, so `cacheKeyFor` returns a **path-relative** string (origin isn't part of a custom key, and each env / Worker version is already an isolated cache namespace). The request itself is untouched (utm_* survive for the render + client analytics); only the *lookup key* is normalized. **The spread is load-bearing — a supplied `cf` replaces `request.cf` rather than merging into it; see §4a.1 (AECI-868).** _(History: the pre-migration design normalized a full URL with `cacheKeyUrl()` for a hand-rolled `caches.default` match/put; WC-3 removed that pipeline and WC-4 (AECI-318) rebuilt the normalization as `cacheKeyFor()` behind the gateway.)_

The native Workers Cache is keyed by URL. The gateway's `cacheKeyFor(url)` (`server-runtime.ts`) is the normalization point — the string it returns is fed to `cf.cacheKey` on the loopback to `Renderer`, **not** derived from the raw request URL — otherwise marketing/tracking params (`utm_*`, `fbclid`, `gclid`, `ref`, …) on shared links would fragment the cache for pages that render identically, turning every variant into a MISS → SSR render → store.

The normalized key is:

```
{pathname}  +  only the route's content-affecting query params, canonically ordered
```

- **The pathname is preserved verbatim**, including any locale prefix — locale variance is already segmented at the URL-prefix layer (§7), so the key must keep it. Origin is **not** included: a custom `cf.cacheKey` replaces path+query only, and each env / Worker version is already an isolated cache namespace.
- **All other query params are dropped.** Detail, home, browse, and static routes are query-independent → the entire query string is stripped.
- **Index routes keep only their declared content params**, sorted (so `?sort=name&page=2` and `?page=2&sort=name` are one entry).

The per-route allowlist lives in one function, `cacheKeyParamsForPath` in `apps/web/src/app/core/route-cache-key.ts` (AECI-1839). `cacheKeyFor` and the skip link's server-rendered href both read it, so the two cannot drift:

| Route | Params kept in the key |
|---|---|
| `/products` (index) | `page`, `perPage`, `sort`, `view`, `category`, `audience`, `phase`, `trade`, `category_id`, `audience_id`, `phase_id`, `trade_id`, `connector_kind` |
| Browse (`/categories\|audiences\|phases\|trades/:slug`) | `page`, `perPage`, `sort`, `view`, `category`, `audience`, `phase`, `trade`, `category_id`, `audience_id`, `phase_id`, `trade_id`, `connector_kind` |
| Detail (`/products/:slug`, `/vendors/:slug`) | none — strip all |
| Product-PAIR page (`/products/:context/integrations/:other`) | `view`, `context_version`, `other_version`. **`view`** — the Basic/Detailed disclosure toggle SSR-renders different content (Basic drops the claim lanes), so `?view=basic` and the `detailed` default MUST get distinct keys. Same rationale as `/products ?view=table` (AECI-190). The companion `aeci_pair_view` cookie (remembers the reader's choice) is **NOT** a cache-key input and is **NOT** in `VISITOR_STATE_COOKIES` — it is read only post-hydration in the browser, never by SSR (see §6.1). **The two version selectors** (AECI-303 / `STAGE_2_ATTESTATIONS_SPEC.md` §9.2) carry a version **label** each and change which claims render plus every added/removed/unchanged marker — and the pair resolver marks a non-default selection `noindex`, a decision baked into the stored payload (§7.2). Under-including them would serve one visitor's version selection *and its robots tag* to everyone. There is no cookie counterpart: a remembered version is meaningless on a different pair, and "latest × latest is the default" must track newly-published releases. |
| Taxonomy index (`/categories`, `/audiences`, `/phases`, `/trades`) | inherits the listing allowlist (combined `match`); reads `sort` to render the selected order, while the other params are harmless over-includes |
| Home (`/`), `/about`, `/methodology`, `/accessibility` (once AECI-1687 publishes it), `/vendor-program`, `/vendor-program/list-your-product`, `/updates`, `/roadmap`, `/legal/*`, `/docs`, `/docs/*` | none — strip all |

The listing/browse rows share one `LISTING_CACHE_KEY_PARAMS` const (AECI-143), defined in `apps/web/src/app/core/listing-cache-key-params.ts` since AECI-979 so app code can read it, and applied by the route table in `server-runtime.ts`: `/products` and the four `:slug` browse pages all read `page` / `sort` / `view` and the taxonomy facet slug lists the `aec-facet-sidebar` writes to the URL (`category` / `audience` / `phase` / `trade`, AECI-2572). **The retired id lists** (`category_id` / `audience_id` / `phase_id` / `trade_id`, which the sidebar wrote until AECI-2572) stay in the key. Nothing writes them now. An old link carrying one gets a 301 to the slug form from the SSR Worker (`apps/web/src/server/legacy-filter-redirect.ts`, one `GET /api/taxonomy` read). That 301 is edge-cached (`s-maxage=86400`), so it must key on the ids, or every old link would share the first one's `Location`. It carries the `taxonomy` tag, so a vocabulary purge also clears a redirect that names a changed slug. If the taxonomy read fails, the Worker answers an uncached `302` (`private, no-store`) to the URL without the id params, never the SSR page: an unfiltered `200` would be edge-cached under the old link's key. The `Location` keeps only the listing cache-key params, never `utm_*`. **`view`** is the cards/table toggle: the two views SSR different markup, so they must key separately. The const has carried it since AECI-190 — this table omitted it until AECI-657, which is also when the browse pages gained the toggle and started reading it. On a browse page the page's own dimension rides the path (`/categories/:slug`), so only the *other* three facet slug lists ever appear in its query — but listing all four keeps the const uniform (over-including is harmless). The user's remembered cards/table choice (AECI-988 — `aeci_listing_view` cookie, or `profiles.listing_view_preference` when signed in) is a **post-hydration default, not a cache-key input** — SSR never reads it, and the client applies it in `afterNextRender` without navigating, so the edge entry stays the shared param-absent one (§6.1).

**Maintenance rule (load-bearing).** The allowlist must be a **superset** of every query param the page component reads from the URL. Under-including is a correctness bug, not just a perf one: it collapses two distinct renders onto one key and serves the wrong HTML. So when a Phase 3+ change adds a content-affecting query param to an index/browse page (a new facet, `search`, a filter), add it to that route's params in `apps/web/src/app/core/route-cache-key.ts` (`cacheKeyParamsForPath`) in the same change — AECI-143 did exactly this when it added the facet sidebar. Over-including is merely wasteful (a harmless extra entry), so when in doubt, include. `route-cache-key.ts` is the single source: `cacheKeyFor` and the skip link's server-rendered href (AECI-1839) both read it, so a param added there reaches both, and `cache-key-url.spec.ts` pins every URL's key, TTL and skip-link query. `perPage` is listed today for forward-safety even though the index components currently hardcode the default and don't read it from the URL.

**`page` now has a second consumer, and it runs the rule in reverse (AECI-803).** Since the paginated listings self-canonicalise, `page` is an input to `<link rel="canonical">` as well as to the cache key — the canonical is *baked into* the cached HTML, so removing `page` from `LISTING_CACHE_KEY_PARAMS` would not merely serve page 2's rows for page 3, it would serve page 2's **canonical** to every page of the series. The coupling is directional and worth stating both ways: a param in `CANONICAL_QUERY_ALLOWLIST` (`apps/web/src/app/core/meta.helpers.ts`) **must** be in this allowlist, but not the reverse — `sort`, `view` and the facet ids are cache-key params that stay out of the canonical on purpose (`STAGE_1_PHASE_2_SPEC.md` §9.1a). `utm_*` is in neither, which is exactly why `?utm_source=x&page=2` may share an entry with `?page=2`: they emit the same canonical.

**The email link tag is dropped too (AECI-1209).** Every site link in a transactional email carries `utm_source=email`, `utm_campaign=<template id>` and `n=<send ledger id>` (`docs/email.md` §Link tagging). `n` is unique per send, but it is in no route's `cacheKeyParams` and not in `CANONICAL_QUERY_ALLOWLIST`, so the allowlist drops it with the two `utm_*` params and a tagged click shares the untagged URL's edge entry and canonical. Nothing reads the tag during SSR. The browser reads it after hydration. Pinned by `cache-key-url.spec.ts` and `meta.helpers.spec.ts`. Miniflare has no front cache, so these unit tests stand in for a "one cache entry" E2E.

**Value-level normalization for multi-select facets (AECI-223 / WC-4).** The taxonomy facets are **multi-select** — each dimension accepts a comma-separated term slug list in a single `{kind}` param (`category=bim,mep`; a `{kind}_id` UUID list before AECI-2572), matched as `OR within the dimension, AND across dimensions`. Two selections in different click orders (`a,b` vs `b,a`) are the same filter but would otherwise be **distinct cache keys** (and break SSR↔client HTTP-transfer-cache parity). Two layers enforce the invariant: (1) the **producer** `aec-facet-sidebar` emits the slugs **sorted** before writing the param (`facet-sidebar.ts` `onRefine`), keeping the browser URL + transfer-cache key stable; and (2) **WC-4 hardened `cacheKeyFor`** to also split/sort/rejoin the multi-value facet params (the `MULTI_VALUE_CACHE_KEY_PARAMS` set), so even a raw/hand-typed/bot `?category_id=b,a` collapses onto the same edge entry — the cache-key layer no longer depends solely on the producer. (The old `cacheKeyUrl` sorted param *names* only, never value bytes; the value sort is the WC-4 addition.) The allowlist is unchanged (the param names already covered single-select). Any future writer of a list-valued cache-key param should add it to `MULTI_VALUE_CACHE_KEY_PARAMS`. **AECI-544's `trade_id` was exactly that miss** — it shipped as a fourth multi-select dimension in `DIMENSIONS` but was left out of this set until AECI-657, so a hand-typed `?trade_id=b,a` got a duplicate entry (content correct, since the sidebar sorts; entry redundant). The spec now asserts order-independence for all four dimensions by name, so the next facet cannot repeat it silently. **AECI-1662's `connector_kind`** (the "Connector type" kind list) joined both sets in the same change that added it, and the spec names it too. **AECI-2572's slug lists** (`category` / `audience` / `phase` / `trade`) joined both sets beside the retired id lists, and the spec names all nine.

**And the inverse rule, because the set is not a free "consistency" win.** A param whose value is a single opaque string must stay OUT of `MULTI_VALUE_CACHE_KEY_PARAMS` — `sortCsv` splits on commas and rejoins, so it would silently rewrite a legitimate comma-bearing value. AECI-303's `context_version` / `other_version` are the live example: version labels are vendor-authored free text, so `R2024,SP1` is a valid label that the CSV sort would turn into a string matching no row. `apps/web/src/cache-key-url.spec.ts` pins this with a comma-bearing-label case; the test exists specifically to fail a future "add these for consistency" change.

**Query-dependent redirects must be edge-excluded (WC-4).** The gateway applies the normalized `cf.cacheKey` to **every** GET, and `cacheKeyFor` strips the whole query for any path not in `ROUTE_CACHE_PATTERNS`. A standalone 301 whose `Location` embeds the request query, such as the `/disciplines/* → /audiences/*` redirect (`audienceRedirect`), which preserves `${url.search}`, therefore **cannot** be stored in the shared edge cache: two distinct-query links would normalize to the same key and the first-warmed `Location` would be served to all of them. These redirects use `Cache-Control: private, max-age=3600` (browser-cacheable, since the browser keys on the full URL, but never edge-stored) instead of the `public`/`s-maxage` TTL the SSR routes use, and carry **no `Cache-Tag`** (there is nothing edge-stored to purge). Rule for any new standalone redirect: if its `Location` depends on the query string, make it `private` (edge-excluded); if it redirects to a canonical path and drops the query (like `/vendors → /products`), it may stay `public`/edge-cacheable.

**The apex → `www` redirect is a gateway step, ahead of the cache (AECI-1441).** The native cache key carries no host. A host redirect inside the cached `Renderer` never runs on a HIT: a `www.` page already in the cache answers the bare-apex request with a 200. So `cacheGateway.fetch` checks for the exact bare apex (`aecintegrations.com`) first and returns the 301 itself, before any `Renderer` call. It applies to every method. The response is unchanged: `Location` keeps path + query, `Cache-Control: private, max-age=3600`, empty body, no `Cache-Tag`. Rule for any new host-dependent response: put it in the gateway, never behind the cache. Pinned by `apps/web/src/cache-key-url.spec.ts`.

**Scope.** This normalizes the native Workers Cache key (via `cf.cacheKey` on the gateway→`Renderer` loopback) only. Cloudflare's zone-level CDN cache (Cache Rules / "ignore query string") is a separate layer configured outside this code; the gateway's `cacheKeyFor` is the normalization point for the AECi SSR cache.

### 4a.1 The gateway MERGES into `request.cf`; it must never replace it (AECI-868)

**A `cf` object supplied to `Fetcher.fetch` replaces the incoming `request.cf` wholesale on the loopback. The runtime does not merge it.** So the gateway's GET/HEAD branch is:

```ts
const cf = { ...(request as { cf?: CfLike }).cf, cacheKey: cacheKeyFor(new URL(request.url)) };
return Renderer.fetch(request, { cf });
```

**Why this is a cache-doc rule and not a page-views one.** `request.cf` is the *only* source of the eyeball's network context inside `Renderer`. `applyCfContextHeaders()` (`server-runtime.ts`) reads `cf.asn` / `cf.country` / `cf.colo` / `cf.asOrganization` / `cf.tlsVersion` / `cf.httpProtocol` / `cf.verifiedBotCategory` off it and copies them onto the trusted `x-aeci-cf-*` headers, because `request.cf` does not survive the `env.API` service binding either. The API's `POST /api/page-views` then stores them as `cf_asn` / `cf_country` / `cf_colo` / `cf_as_organization` / `tls_version` / `http_protocol` / `cf_verified_bot_category`. **A gateway that replaces `cf` therefore nulls seven `page_views` columns on every full-document arrival, and the only code that says so lives here.** Since AECI-1384 (ADR 0041) the whole `request.cf` also crosses as `x-aeci-cf-raw`, base64 of its JSON, for the raw page-view store. A gateway that replaces `cf` empties the raw envelope's `cf` as well, so the same defect would leave a hole in the R2 backup that cannot be back-filled. Anyone adding a second `cf` field to the loopback — `cacheTtl`, `cacheEverything`, a future key input — will be editing this line, which is why the rule is stated next to the mechanism rather than in the analytics docs.

**Since AECI-1297 the arrival write no longer depends on this loopback.** The gateway itself now writes the arrival (`recordGatewayArrival` in `server-runtime.ts`), from the original eyeball request, so a replaced `cf` on the loopback would no longer null the arrival columns. The paragraph above describes the defect as it happened. The merge rule still stands: `Renderer` code that reads `request.cf` gets the runtime's object only through it, and the next consumer would fail the same silent way.

**The degraded window: 2026-09-07 → the AECI-868 fix (production).** WC-4 shipped the replacing form on 2026-07-19 (`1b0db1aa`, `stage-2`), so **staging and the then-live preview tier lost arrival metadata from that date**; production only ran the gateway from the Stage 2 promote on `2026-09-07T00:44Z`, and the last arrival carrying an ASN is timestamped `00:44:50Z`. Production coverage went **1,458 of 1,458 arrivals with a `cf_asn` on Sep 6 → 0 of 2,633 on Sep 8**. `POST` took the no-override branch throughout, so the browser tracker's `navigation = 'spa'` rows kept their metadata — which is exactly why the outage read as "fewer bots detected" rather than as a failure. **Those days' columns are not reconstructable from D1.** `ADMIN_PANEL_SPEC.md` §9.8 and `ANALYTICS_BASELINE.md` carry the consequences for anyone reading the numbers.

**The `LANDING_CF_HEADERS` path is a POST, so this rule never governed it (AECI-876).** The gateway supplies a `cf` init on the GET/HEAD branch only; a POST takes `Renderer.fetch(request)` with no second argument, so `request.cf` reaches `Renderer` untouched. `POST /api/subscribe` and `POST /api/feedback` therefore never lost their metadata to this defect, for the same reason the browser tracker's `spa` rows did not. **That is not the same as being watched.** Nothing checked that the landing headers arrived until AECI-876 added `landing_cf_coverage` (severity `warn`, over `mailing_list.asn`) as that path's own tripwire. Anyone diagnosing a NULL `mailing_list.as_organization` should start at `withForwardedLandingCf` in `server-runtime.ts`, not here.

**Two guards, because a comment is not a guard.** `apps/web/src/cache-key-url.spec.ts` asserts the full merged `cf` for GET and HEAD (the pre-existing gateway tests asserted the key and nothing else, which is how this shipped), and `apps/api/src/lib/data-quality.ts`'s `arrival_cf_coverage` check fails the nightly 04:00 UTC suite when arrivals exist and fewer than 95% carry a `cf_asn` — the deployed tripwire, since a unit test cannot see a runtime that stops populating `request.cf`.

**The gateway stamps `Server-Timing: cfray;desc="<ray>"` on every response it returns (AECI-1330, shipped with AECI-1457, 2026-10-28).** `withGatewayServerTiming` in `server-runtime.ts` appends it on the GET/HEAD branch, the non-GET branch and the apex 301. The ray is the inbound `cf-ray` header, the same value `applyCfContextHeaders()` forwards as `x-aeci-cf-ray`, so it equals the stored `page_views.cf_ray` byte for byte. Three rules hold it:

- **Never cached.** The stamp is added after `Renderer` answers and the gateway's own cache is off, so each HIT and MISS gets the current request's ray. A stamp inside `Renderer` would be stored with the page and replayed to the next visitor with the wrong ray. Do not move it.
- **Appended, not set.** An existing `Server-Timing` entry survives.
- **Validated.** A ray not matching `^[0-9A-Za-z-]{1,64}$`, or no `cf-ray` at all (Node tests, local dev), adds no `cfray` entry. A stray quote can never break out of `desc`.

The browser reads it from `PerformanceNavigationTiming.serverTiming` and posts the landing view's Turnstile verdict against it (`API_CONTRACTS.md` §6.9 `POST /api/page-views/turnstile`). The browser report (AECI-1713, `POST /api/page-views/browser-evidence`) uses the same ray. A landing view reads it from the navigation entry. An in-app view reads it from its own `POST /api/page-views` response, which takes the non-GET branch: that ray is the beacon request's inbound `cf-ray`, the one stored on its `browser-spa` row. Design: `docs/design/edge-log-and-page-views.md` §4. Tests: `apps/web/src/cache-key-url.spec.ts`.

**The gateway also stamps `Server-Timing: geo;desc="eu"` for a held-region visitor (AECI-1581, 2026-11-02; ruling 21).** It was added as an interim Turnstile hold, until the AECI-1458 counsel ruling. **It is now permanent while ruling 21 stands.** It serves two holds: Turnstile's and the browser report's (AECI-1713, AECI-1714). The stamp is how the browser learns not to post the report from the EEA, the UK or Switzerland. The server refuses that write anyway, but by then the device access counsel called an Article 5(3) event has already happened. So AECI-1529 removes only the Turnstile uses of the stamp, never the stamp itself. The lift list is "Lifting the exclusion after AECI-1458" in `docs/environments.md`. `withGatewayServerTiming` appends it on the same three branches. Four rules hold it:

- **Never cached.** It is added per request, after `Renderer` answers, so cached bodies stay visitor-neutral. It changes neither the cache key nor `Vary`. Do not move it into `Renderer` or the HTML.
- **When it is stamped.** When `cf.isEUCountry === '1'`, or the country is an EU member state, GB, CH, IS, LI or NO. Since AECI-1713 the country list is `HELD_REGION_COUNTRIES` in `packages/shared/src/api/held-region.ts`, which the API also reads to keep browser reports off held-region rows. It names the 27 member states itself, so an EU visitor is stamped even if Cloudflare omits `isEUCountry`. There is no tier condition, so staging and demo stamp the same visitors.
- **Fail closed.** It is also stamped for a missing country, `XX` (unknown), `T1` (Tor), and EU territories with their own ISO code: AX, GF, GP, MF, MQ, RE, YT. A request with no `request.cf` is unstamped, which happens only in Node tests. `wrangler dev` fills `request.cf`, so the stamp can appear locally (`docs/local-dev.md` §4.3).
- **Independent of `cf-ray`.** A request with no valid ray can still carry it. The value is a fixed literal, so it needs no validation.

The browser reads it from `PerformanceNavigationTiming.serverTiming`, in `turnstileSiteKey()` (`apps/web/src/app/core/turnstile-config.ts`). That function returns null when `geo` is `eu`, and also when the browser exposes no navigation entry or no `serverTiming` array. An empty array runs. `PageViewTracker` and `TurnstileService` both read it, so the landing post, the SPA token and the chunk download share one gate. The region rule itself is `regionAllowsCollection()` in the same file. Since AECI-1714 the browser report's gate (`browserEvidenceEnabled()`, `browser-evidence-config.ts`) calls it too, so one function holds both the Turnstile hold and the report hold (ruling 21). Decision: ADR 0049, amended 2026-11-02. Scanner acceptance: `docs/CODE_REVIEW_EXEMPTIONS.md` EX-006.


### 4a.2 Markdown copies are made in the gateway, from the HTML entry (AECI-1433, ADR 0063)

A request for `/x.md`, or for `/x` with an `Accept` header that prefers `text/markdown`, never gets a cache entry of its own. `cacheGateway` recognises it (`server/markdown-copy.ts`), fetches the HTML page from `Renderer` with `cf.cacheKey` set to `cacheKeyFor` of the HTML URL, and converts the result. So the copy is a HIT whenever the page is, and a purge of the page's tags reaches the copy with no tag of its own. The `Accept` form shares the HTML URL, so it is `private, max-age=0` with a `Content-Location` and no `Vary: Accept`: only `Vary: Accept-Language` is allowed (§7). The same `cf` merge rule as §4a.1 applies to this second `Renderer` call. The call must also be `redirect: 'manual'` (AECI-2669): a followed redirect reuses the same `cf.cacheKey` on every hop, so a cached 301 loops until the Worker throws error 1101. It drops the conditional and `Range` headers, so `Renderer` never answers a 304 or a 206.
### Operating notes (moved from CLAUDE.md, 2026-09-23)

- The gateway reaches `Renderer` through `ctx.exports`. `ctx.exports` is default-on at the current compatibility date.

---

## 5. Invalidation mechanism

Invalidation is **native Workers Cache `ctx.cache.purge()`** (ADR 0020 / epic AECI-314). The zone-level HTTP `purge_cache` is **inert against the SSR cache** — `ctx.cache.purge()` is entrypoint-scoped, and no zone configuration touches Workers Cache. Every purge surface evicts via `ctx.cache.purge()`, split by where the caller runs: `/admin/purge` **(a)** runs on the SSR Worker and purges **in-process** (WC-6 / AECI-320); `POST /api/promote` + review moderation **(b)** run on the API Worker — which can't reach the SSR cache directly — so they **enqueue** a typed `CachePurgeMessage` onto the **`aeci-cache-purge-{env}` Cloudflare Queue** (WC-5 / AECI-319), whose SSR `queue()` consumer delegates the purge into the cached `Renderer` entrypoint; datatool **(c)** enqueues likewise after a copy/seed/reindex.

The historical HTTP transport `callCloudflarePurge` — a stateless `POST https://api.cloudflare.com/.../zones/{zone}/purge_cache` with a `{ tags }` body (≤ 30 tags/call on the Pro plan) — was **removed in WC-10 (AECI-324)** once every caller had migrated to native/queue purge. `@aeci/shared` (`packages/shared/src/cache-purge.ts`) now holds only the queue message contract (`CachePurgeMessage`, `CACHE_PURGE_QUEUE_MAX_TAGS` = 100, the per-call purge cap, and `chunkPurgeOptions`, AECI-2053). `CF_PURGE_API_TOKEN` was retired with it; `CF_ZONE_ID` is kept (the AECI-262 WAF poll uses it). Call sites:

**(a) `POST /admin/purge` on the SSR Worker** — the manual / incident-response + CI surface. **Migrated to native Workers Cache in WC-6 ([AECI-320](https://linear.app/aec-integrations/issue/AECI-320)):** because this endpoint runs on the same SSR Worker that owns the cache, it invalidates **in-process** via `ctx.cache.purge(...)` — no outbound Cloudflare REST call, no `@aeci/shared` `callCloudflarePurge`, no queue hop.

- Authenticates the *caller* via a long-lived admin token (Wrangler secret named `ADMIN_PURGE_TOKEN`) — **unchanged** by the migration.
- Body: one or both of `{ tags: string[] }` / `{ pathPrefixes: string[] }`, or `{ purgeEverything: true }` on its own — the three native purge modes (`purgeEverything` is exclusive; `tags`+`pathPrefixes` union). The legacy `{ tags: [...] }` body stays valid.
- Delegates to `ctx.cache.purge(...)`; the result `{ success, errors }` is surfaced in the response body. The body splits into calls of at most 100 operations, run in order, stopping at the first rejection (AECI-2053). The body caps `tags` at 500 (`MAX_PURGE_TAGS`), which is 5 calls, inside the 5-a-minute purge rate.
- Purge shares Cloudflare's zone-purge rate limiter; a rejection resolves to `{ success: false, errors }` → HTTP 502.
- **No longer reads `CF_PURGE_API_TOKEN` / `CF_ZONE_ID`** (native purge needs neither). Both purge secrets were pruned in WC-10 ([AECI-324](https://linear.app/aec-integrations/issue/AECI-324)).
- **Entrypoint scoping (load-bearing):** `ctx.cache.purge()` only evicts the *calling entrypoint's* cache. The cached SSR responses live in the **`Renderer`** entrypoint, and `/admin/purge` runs inside `Renderer` too — the gateway forwards every request to `Renderer.fetch`, which runs the whole Hono app — so this handler and the cached responses share one cache and the in-process purge is correctly scoped **without** a loopback. (The cross-Worker queue consumer is the exception: it runs on the cache-less `default` export and must delegate into `Renderer.purgeCache()` — see (b) below.)
- **Cache-disabled tiers:** `ExecutionContext.cache` is absent when Workers Cache is not enabled on the entrypoint (local/miniflare, or a tier whose `exports` block was removed in a rollback). There the handler returns a graceful no-op (`200 { success: true, skipped: 'cache_disabled' }`) so CI's post-promote purge and manual callers stay green whether or not native cache is enabled on the tier.
- Emits a structured log plus `aeci.cache.purge{source,outcome,mode}` (outcomes: `ok` / `failed` / `skipped`).

Auth: Wrangler secret in Phase 2. **Migrate to Cloudflare Access in Phase 6** when admin tooling expands and there are multiple admin endpoints behind the same auth boundary.

Callers of `/admin/purge`:

- Manual incident response (curl)
- The ops CLIs that run outside any Worker: `ops:rename-slug` (AECI-1960) and the retraction consumer (AECI-2352). Each calls it when `ADMIN_PURGE_TOKEN` is set and prints the call otherwise
- CI (`promote-to-prod.yml` purges `taxonomy` + `route:browse` after the reference-data seed) — inherits the native backend automatically (it only checks the HTTP status)
- Future admin tooling (Phase 6) — direct call from admin Workers, not n8n

**(b) `POST /api/promote` + review moderation on the API Worker** — since WC-5, these **enqueue** onto `aeci-cache-purge-{env}` (producer binding `CACHE_PURGE_QUEUE`) after the write commits — for promote, from `dispatchPromoteHooks` *after* the Workflow commit step resolves rather than from the request (AECI-563 / ADR 0021), so a step replay cannot double-enqueue; the SSR consumer issues the `ctx.cache.purge()`. Best-effort, post-commit (`ctx.waitUntil`), a graceful no-op when the queue binding is unset (local dev), and never fails the committed write (a `queue.send` rejection is logged and swallowed). The promote's entity/index/pair/taxonomy tags are derived by `cacheTagsForPromote` (`promote-cache-tags.ts`); review moderation enqueues `product:{slug}`; so does an admin approve or remove of a vendor's reply to a review (`PATCH /api/admin/review-responses/:id`, AECI-1177, `source: 'moderation'`), while a reject purges nothing because a pending reply was never on the page; the **vendor-claim grant** (`PATCH /api/admin/claims/:id`, AECI-519) enqueues the vendor **and its products** — `{ tags: ['vendor:{slug}', 'product:{slug}'…, 'index:products'], source: 'moderation' }` — because it flips `vendors.verified`, which drives the API's pair version-diff gate (unlike plain request-moderation, which purges nothing). One message per ≤100-tag batch (`CACHE_PURGE_QUEUE_MAX_TAGS`, the per-call cap on `ctx.cache.purge()`, AECI-2053), and every batch goes in **one `queue.sendBatch()`** rather than a concurrent `send()` per batch — a Queue producer call counts against the same per-invocation connection budget as `fetch` (AECI-666 / ADR 0020 §3). This supersedes the ADR-0028 direct HTTP purge (which is inert against Workers Cache); the message is async, so there is still no api→web service binding.

**(b1) the admin subscription grant and revoke (AECI-1370, AECI-1371).** Since AECI-1375
(2026-10-17) these are the only admin writers that move `vendors.verified`. `POST
/api/admin/vendors/:id/licenses` enqueues `vendorPurgeTags` only when it predicts the mirror
flips on. `PATCH /api/admin/licenses/:id` `revoke` of an assigned subscription enqueues
`product:{slug}`, `index:products` and the vendor set. An unassigned revoke purges nothing
unless it ends the vendor's last live subscription, which flips the mirror down and purges the
vendor set. `extend` and `reference` purge nothing. Contract: `API_CONTRACTS.md` §6.10.

*As built 2026-11-10 (AECI-1615).* A grant now writes a pending `license_grants` row and no
subscription, so the grant route purges nothing, the ban-term grant included. The purge moved
to the activation. `POST /api/vendor/license-grants/:id/accept` enqueues `vendorPurgeTags` when
the activation flips `vendors.verified` on, and for a ban-term grant each assigned product's
`product:{slug}`, `index:products` and the vendor set through `purgeLicenseDrops`. A grant
created with a recorded signed deal activates in the create batch and purges the same way from
the grant route. `PATCH /api/admin/license-grants/:id` (withdraw) and the 11:00 grant expiry
purge nothing: a pending grant is on no public page.

*Retired 2026-10-17 (AECI-1375): the entitlement set / clear below.* The rest of (b1) is
history, kept for the reasoning the subscription paths inherit.

**Entitlement set / clear (Stage 2 paid tiers, AECI-532)** — `PATCH
/api/admin/vendors/:id/entitlement` enqueued **the same tag set as the claim grant
above**, from the same builder: `vendorPurgeTags` was promoted out of
`admin-claims.ts` into the shared `apps/api/src/lib/vendor-cache-tags.ts` precisely
because this epic added a second writer of it, and duplicated tag construction is how
a page goes stale on one path and not the other. **No new tag.** Since AECI-1266 the mirror drives no claim copy and no note. Its one
rendered effect is the API's version-diff gate on every pair page. The owned `product:{slug}`
tags are what refresh it, because a pair page carries both endpoints' `product:` tags.
`vendor:{slug}` and `index:products` stay in the set because a redundant purge costs one cache
miss. *Removed 2026-11-09 (ruling 14, AECI-1663): the paragraph from here to "costs no tag" is
history. A held connector-powered row now reads `updated` on any plan, so a plan flip changes no
row caption, and `connectorRowTags` is gone. The set is the vendor and owned-product tags again.*
**From AECI-1614 the set also covered the pages of the connector-powered rows the vendor
holds and has edited:** for each such row in `integrations` or `connector_evidenced_pairs`
(`built_by_vendor_id` is the vendor, `vendor_edited_at` set, not retired), the `product:{slug}` of
both endpoints and of the connector, plus the row's pair tag. A flip of `verified` also moves
`vendors.plan_ended_at`, and that row's "Maintained by" caption then changes form on pages the
vendor may not own. A row with no stamp has no caption and costs no tag. *(Reworded 2026-10-09, AECI-1264, which removed the public account label. Reworded again
2026-10-12, AECI-1266, which made the claim button stateless and dropped `verified` from every
public payload. The tag set is unchanged both times.)*

Two deliberate details. **`clear` purges as hard as `set`**: this was the only writer
that took `vendors.verified` back *down* (`STAGE_2_PAID_TIERS_SPEC.md` §5) until the subscription
revoke replaced it. A missed purge
there leaves a stale version-diff gate on every cached pair page of a vendor who is no longer
paying. And the purge is **not gated on whether the mirror actually flipped**. On a drifted
vendor a redundant purge costs one cache miss, while a missed one is a wrong gate with a full
TTL behind it. *(Until AECI-1266 on 2026-10-12, the stale content named here was the "Request
access to this listing" button and its "Already managed" note.)* **`renew` is the exception
and skips the purge entirely**, because its builder provably emits no `vendors` statement at
all, so nothing rendered can have changed. The flip still stamps `vendors.updated_at` in
**both** directions (see the `verified`-flip paragraph below). Since AECI-1266 that stamp no
longer serves search freshness, because the Algolia vendor record carries no `verified`.

**(b1a) the admin return of records to AECi (AECI-1415, was the last-seat hand-back of AECI-989)** — `POST
/api/admin/vendors/:id/return-to-aeci` purges every page whose maintenance marker flipped, because
that is a rendered value (`STAGE_2_ATTESTATIONS_SPEC.md` §13.9). Since AECI-1415 the seat revoke and the
erasure of the last seat purged nothing, because they move no marker (see (b1a1) for the claim end, which purges since AECI-1618). The builder, `planVendorHandback` in
`apps/api/src/lib/vendor-handback.ts`, returns exactly the tags whose marker flipped, and
the return route sends them with `source: 'moderation'`. That means `vendor:{slug}` for the vendor
row, `product:{slug}` plus `index:products` for each solely-owned product, and
`pair:{min}__{max}` plus both `product:` tags for each integration whose marker flipped.
Clearing `claimed_at` alone purges nothing, because no public read renders it. It is **not**
`vendorPurgeTags`: a revoke leaves `vendors.verified` alone, so purging every
owned product would evict pages whose HTML did not change. Every revoke, an account erasure of
a seat (`DELETE /api/account`), and a ban or unban purged nothing before AECI-1618. A revoke or erasure that ends the claim now purges (b1a1). The return sends the tags once
after commit with `source: 'moderation'`.

**(b1a1) the claim end and its return (AECI-1618, ADR 0051).** *As built 2026-11-05, this amends (b1a): a revoke and an erasure of the last seat purge again.* When the claim ends or comes back, public pages change, because an unclaimed listing reads Unclaimed and loses its list logos. The builders in `lib/vendor-handback.ts` (`claimFlipTags`) return `vendor:{slug}`, `product:{slug}` for each product the vendor holds, and `index:products`. The routes send them once after commit with `source: 'moderation'`. Those are the last-seat revoke, an account erasure of the last seat, Terminate, the admin return of records, a seat grant that brings the claim back, and a first claim. A revoke that leaves an unbanned seat purges nothing. Pair pages carry both product tags, so `product:{slug}` covers them. The daily `brand_asset_removal` job sends the same tags with `sendBatch` after it clears the logo rows, and the removal election purges `product:{slug}`, `vendor:{slug}` and `index:products`. **Term pages are covered (decided 2026-11-06, ADR 0051).** A category, audience, phase or trade page embeds `product:{slug}` for every card it draws (`taxonomy-browse.resolver.ts`, rule 2 in §3). Until AECI-2056 that was every product its term carries. A card off the page shows no logo or claim state, so the narrower set covers the same promises. Every path above purges `product:{slug}` for the company's products, and the admin product logo routes purge it on an objection. So a changed logo or claim state repaints those pages at once, with no per-term tag. The term index pages (`/categories`, `/audiences`, `/phases`, `/trades`) show names and counts only, so they need nothing. A vendor-logo objection purges `vendor:{slug}` only. Term-page cards show the vendor's name, never its logo, so that is enough.

**(b1b) the early-unassign approve (AECI-1373)** — `PATCH
/api/admin/license-release-requests/:id` with `action: 'approve'` takes a subscription off its
product, so that product's plan resolves to Free and its page changes. After commit the route
enqueues `product:{slug}`, `index:products` and `vendor:{slug}` with `source: 'moderation'`.
It is not `vendorPurgeTags`: one product changed, not every owned one. A decline changes no
subscription and purges nothing.

**(b1c) the vendor subscription assign (AECI-1388)** — `POST /api/vendor/licenses/:id/assign`
puts a pool subscription on a product, so that product's plan resolves to Managed and its page
changes. After commit `afterVendorWrite` enqueues `product:{slug}`, `index:products` and
`vendor:{slug}` with `source: 'vendor'`: the (b1b) tag set, from the vendor side. The
release-at-renewal flag (`PATCH /api/vendor/licenses/:id`) purges nothing, because no public
read renders it.

**(b1e) the owner's proposal accept (AECI-1417)** — `POST /api/vendor/proposals/:id/accept`
creates a product an owned vendor accepted (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.22). It purges
what a promote create purges, from the same deriver: `cacheTagsForPromote`
(`routes/promote-cache-tags.ts`) over a promote-shaped result, so `product:{slug}`,
`index:products`, `vendor:{slug}` for every linked vendor, one
`category|audience|phase:{slug}` per linked term, `trade:{slug}` + `index:trades` +
`taxonomy` when it has a trade, and `product:{host}` per extension host. Never
`taxonomy` for the three original facets, because an accept creates no term. The deriver also returns `sitemap`, which the sender turns into a dirty mark (AECI-1505). `afterVendorWrite`
enqueues them with `source: 'vendor'`. Two promote hooks are left out on purpose: no
home-stats refresh (`index:home` waits for the daily cron, as for every vendor write) and no
re-crawl buffer (a new product holds no subscription, so the vendor re-crawl gate refuses it). A
decline purges nothing.

**(b1f) the owner's product create (AECI-1424)** — `POST /api/vendor/products` creates a
product under a company that owns its record (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.8). It
purges what the proposal accept purges, from the same deriver: `cacheTagsForPromote` over a
promote-shaped result, so `product:{slug}`, `index:products`, `vendor:{slug}`
and one `category:{slug}` per linked category. The deriver also returns `sitemap`, which the sender turns into a dirty mark (AECI-1505). The body carries no trade, audience, phase
or extension host, so none of those tags apply. `afterVendorWrite` enqueues them with
`source: 'vendor'`. No home-stats refresh and no re-crawl buffer, for the accept's reasons.

**(b1d) the term-end lapse (AECI-1404)** — the 11:00 `entitlement-expiry` job ends every
passed term first (`lib/license-lapse.ts`, `STAGE_2_PAID_TIERS_SPEC.md` §7.6). After every
term batch has committed it enqueues ONE message for the whole run, `source: 'moderation'`:
`product:{slug}` for every product that dropped to Free, `index:products`, and
`vendorPurgeTags` for every vendor whose term dropped a product or flipped
`vendors.verified`. More than one message only past `CACHE_PURGE_QUEUE_MAX_TAGS`. A term that
ends only pool subscriptions and leaves the vendor another live subscription purges nothing.

**(b2) the `/api/vendor/*` write surface on the API Worker (Stage 2, AECI-520 /
607 / 301)** — the vendor portal's self-service edits use the same producer path
with a distinct `source: 'vendor'`, so the `aeci.cache.purge{source}` metric
separates vendor-initiated invalidation from AECi-initiated `moderation`. One
helper enqueues for all of them (`purgeTags` / `afterVendorWrite` in
`apps/api/src/routes/vendor-shared.ts`); only the tag set differs per write.

- **Profile edit** → `vendor:{slug}`. One tag suffices by the §3 embedded-entity
  rule: a product detail page tags the vendor it displays, so every page showing
  that vendor repaints.
- **Product edit** → `product:{slug}` **plus** `category:{slug}` /
  `audience:{slug}` / `phase:{slug}` for the **union of the product's facet
  membership before and after the edit**. The union is load-bearing and is the
  easy thing to get wrong: `product:{slug}` only covers browse pages that
  **already list** the product, so a page the product has just been *added to*
  never carried that tag and would stay stale for a full browse TTL — the vendor
  reloads the category they just joined and their product isn't there. Purging
  the page it left *and* the page it joined fixes both directions. This mirrors
  the promote deriver, which tags created **and** reused terms for the same
  reason (`promote-cache-tags.ts`). Since AECI-1048 promote creates no term, so the
  deriver's `taxonomy` tag for a created term now fires only on a replayed pre-change job. The `taxonomy` tag is deliberately **not**
  emitted: that one is for a change to the term *set*, and a vendor can only
  assign existing terms, never mint one.
- **Product-version write** (`POST`/`PATCH`/`DELETE
  /api/vendor/products/:id/versions`, AECI-607) → **`product:{slug}` alone**, and
  that is the complete set for two reasons worth stating so nobody "fixes" it
  later. The pair page embeds `product:{slug}` for **both** of its endpoints
  (§3 rule 2), so this one tag also drops every pair page the product appears on
  — which is where AECI-303's version selectors **now** render, and the only
  reader-facing consumer versions will ever have. That still holds after AECI-303:
  the selectors are URL params on the pair route, and a tag purge is key-independent,
  so one `product:{slug}` invalidates *every* cached version selection of every pair
  the product appears on. The new `…/integrations/:otherSlug/timeline` read needs no
  tag of its own — it is `private, no-store` and never edge-stored, which is exactly
  why the gateable history lives there rather than in the pair page's shared entry
  (§7.2). And `index:products` is deliberately omitted:
  unlike a product edit, versions never appear on the `/products` catalog, so
  purging it would evict a 300s-TTL page for content that cannot have changed.
  > **AECI-981 adds no tag here, and that is the finding rather than an omission.**
  > Every vendor write now also flips the maintenance marker on the row it writes
  > (`STAGE_2_ATTESTATIONS_SPEC.md` §13.9), and the marker renders in the page
  > header of exactly the pages these tag sets already purge — `vendor:{slug}` for
  > the vendor detail plus every product page embedding it, `product:{slug}` for
  > the product detail plus every pair page embedding it, and `versionEditTags`'s
  > `product:{slug}` for the version path. The marker is detail-only
  > (`API_CONTRACTS.md` §6.6: it never renders on a card), so no index or browse
  > tag is owed either. The one thing to keep true: any FUTURE writer of
  > `maintained_by` / `last_reviewed_at` must purge the entity tag, because a
  > marker is a claim about who is accountable and a stale one is a lie rather
  > than merely old.

- **AECi field correction** (`POST /api/admin/field-overrides`, AECI-1237) → the
  record's own tags, sent with `source: 'moderation'`: `vendor:{slug}` for a company;
  `product:{slug}` and `index:products` for a product; `pair:{min}__{max}`, both
  endpoint `product:` tags and a connector's `product:` tag for an integration or pair.
  A column correction changes no count, so no `taxonomy` and no sitemap dirty mark. A facet correction
  (AECI-1382, 2026-10-23) rewrites a join instead and purges `productEditTags(slug, before,
  after)`: the term tags of both sets, and on a changed trade set `index:trades`,
  `taxonomy`, plus a sitemap dirty mark instead of a `sitemap` purge. No correction queues a recrawl. The lift changes no public
  value and purges nothing.

- **AECi value hide** (`POST /api/admin/field-hides`, `/:id/restore`, AECI-1238 PR 2) → the
  same record tags as an AECi field correction above, with `source: 'moderation'`, on a hide
  and on a restore. A correction that clears a hide purges its own correction tags. A vendor
  edit that ends a hide purges through its own write. A hide changes no count and no
  membership, so no `taxonomy`, no sitemap mark and no recrawl. A status reply purges nothing.

- **Integration create** (`POST /api/vendor/integrations`, AECI-1011) → **the same
  seven tags as retire and restore below**, with the creating vendor as `vendor:{slug}`.
  A create is the mirror of a restore: a new row joins every count and the pair URL
  joins the sitemap's list, so every surface a retire repaints, a create repaints. The
  endpoint counts are recomputed inside the create batch for the same reason, and the
  pair and both product URLs are queued for re-crawl.

- **An endpoint veto, its withdraw and its lift** (AECI-2042, `/api/vendor/integrations/:id/veto`, `/api/vendor/vetoes/:id/withdraw`, `/api/admin/vetoes/:id/lift`) → the evidenced-pair retire's tags, through the same `afterRetireCommit`: `pair:{min}__{max}`, both endpoint `product:` tags, the connector's `product:` tag, `vendor:{owner}`, `index:products`, `taxonomy` and `sitemap`. A report submit or withdraw purges nothing; an owner's data flow accept purges as an owner flow write does; an existence accept that retires purges as the admin retire does.

- **A Sync Service's own pair** (`POST /api/vendor/sync-service-pairs`, AECI-2040) → the
  vendor create's tags plus the connector's `product:{slug}`: `pair:{min}__{max}`, both
  endpoint `product:` tags, the connector's `product:` tag, `vendor:{caller}`,
  `index:products`, `taxonomy` and `sitemap`. The connector's page lists the pair and its
  count moved, so it is purged as on an evidenced-pair retire. All three counts are
  recomputed inside the create batch, and the pair re-crawl is queued.

- **Integration retire and restore** (`POST /api/vendor/integrations/:id/retire` /
  `/restore`, AECI-1010, and the admin pair `POST /api/admin/integrations/:id/retire` /
  `/restore`, AECI-1046, which shares the tail and sends with `source: 'moderation'`; the
  `vendor:` tag is dropped only when the row has no owner on file) → **seven tags**: `pair:{min}__{max}`, `product:{a}`,
  `product:{b}`, `vendor:{ownerSlug}`, `index:products`, `taxonomy`, and `sitemap`, which the sender turns into a dirty mark (AECI-1505). It is
  the widest vendor tag set because retire, restore and create (AECI-1011) are the
  only vendor writes that change COUNTS: the pair page (its mechanism leaves, and with none left it goes `noindex`,
  which is baked into the cached HTML), both product pages and every browse page
  listing them (`integration_count` on the card, so `index:products` too), the owner's
  vendor page, the vendor page of every endpoint's vendor (the count is reach since AECI-1897,
  and each of those pages carries a `product:` tag per product it lists, so the two `product:`
  tags reach them), the four taxonomy index pages (per-term
  integration counts carry the `taxonomy` tag), and the sitemap (the pair's two URLs leave the
  list, or return on restore). `index:home` is deliberately
  **not** purged: the home numbers come from `stats_cache`, which only the daily cron
  recomputes, and purging without recomputing would repaint the same stale figures. The
  two endpoints' stored counts are recomputed **inside the retire batch**
  (`integrationCountRecomputeStmt`), so they are committed before any purge is enqueued
  and a re-render between purge and recompute cannot cache the old count. The pair and both product URLs are also queued for re-crawl, so a crawler
  learns the pair page went `noindex`. The legacy `/integrations/:id` 301 keeps pointing
  at the pair page (ruled 2026-09-22), so its `integration:{id}` tag needs no purge.
  **On a `connector_evidenced_pairs` row (AECI-1091), eight tags:** the seven above plus
  `product:{connectorSlug}`. The connector's page lists the pairs it delivers and its
  `integration_count` counts them (§12.5 option B), so the pair batch recomputes three
  stored counts in the batch (both endpoints and the connector) and purges all three
  product pages. The `pair:` tag uses the pair's two endpoints, as on any row. A
  connector-powered `integrations` row with a `powered_by` product purges that product's
  tag too, because its page lists the row (its count does not move).

- **Attestation write** (`POST /api/vendor/claims`, `PUT`/`DELETE
  /api/vendor/claims/:claimId/attestation`, AECI-301; `DELETE
  /api/vendor/claims/:claimId`, AECI-1245) → **`pair:{min}__{max}`
  plus `product:{sourceSlug}` and `product:{targetSlug}`**, three tags, all
  required. The pair tag is emitted through `pairCacheTag()`
  (`apps/api/src/routes/promote-pair.ts`) — the **identical** primitive the pair
  page itself uses, and the same one `cacheTagsForPromote` calls, so the writer
  and the reader can never drift on the `{min}__{max}` ordering. The pair page is
  the primary surface a claim edit changes, but the two `product:{slug}` tags are
  not redundant: the product-detail integrations table renders a claims-aware
  `context_direction`, and since AECI-605 a claim every voting vendor **denies**
  stops contributing its direction to that arrow — so a denial with no product
  purge would leave the table pointing the wrong way for a full TTL. Since
  AECI-1781 each product-detail row also carries its rolled-up `agreement`, which
  any vote can move, so the same two tags keep it fresh.
  `index:products` is omitted for the same reason as versions: claims never render
  on the catalog.

- **Owner accept of an integration field contest** (`POST
  /api/vendor/contests/:id/decision` with `accept`, AECI-1008) → the **same three
  tags** as an attestation write: `pair:{min}__{max}` plus both `product:{slug}`.
  It writes a column the pair page and the product-detail integrations table both
  render, and it transfers `maintained_by`, which the marker rule above says must
  purge. Submit, withdraw and decline purge **nothing** (no public page reads a
  contest), and neither does an AECi accept, which writes no catalog data.
- **An owner's claim of its integration** (`POST
  /api/vendor/integrations/:id/claim`, AECI-1005) → the **same three tags**. It
  writes no content, but it transfers `maintained_by` and stamps
  `last_reviewed_at`, which the marker rule above says must purge. From then on
  promote writes nothing to that row, so a promote of the same edge no longer
  purges it either: the pair page changes only through the owner's own writes.
  **Since AECI-1089 the claim also reaches a `connector_evidenced_pairs` row**,
  and there it adds a fourth tag, `product:{connector-slug}`: the same set
  `ops:retract-product` derives for an evidenced pair (§2, the `pair:` row).
- **An owner's edit of its integration** (`PATCH
  /api/vendor/integrations/:id`, AECI-1006) → the **same three tags**. It writes
  columns the pair page and the product-detail integrations table render (name,
  type, direction, links, pricing, maturity) and transfers `maintained_by`. An
  integration `name` also appears in no `index:*` hub, so no index tag is needed.
  A body that changes nothing purges nothing. On a `connector_evidenced_pairs`
  row (AECI-1090) the edit also purges the connector's `product:` tag, because
  the pair is delivered through that product.
- **An endpoint vendor's own link** (`PUT` / `DELETE
  /api/vendor/integrations/:id/links/:productId/:kind`, AECI-1007) → the **same three
  tags**. The pair page renders the link, and the write transfers `maintained_by`.
  A DELETE of a link that was never set writes nothing and purges nothing. The
  product-detail page does not render links today; its `product:` tag is purged
  because the maintenance marker moved, matching the claim.

- **"Looks right"** (AECI-1216, `STAGE_2_PAID_TIERS_SPEC.md` §13.8). Three writes
  that change no content but stamp the maintenance marker, which the rule above says
  must purge. **Company** (`POST /api/vendor/profile/review`) → `vendor:{slug}`, the
  profile edit's set. **Product** (`POST /api/vendor/products/:id/review`) →
  `productEditTags()` with no facet change, so `product:{slug}` and `index:products`.
  No facet moved, so no browse page gains or loses the product. **Integration list**
  (`POST /api/vendor/products/:id/integrations/review`) → `product:{slug}` plus
  `integration:{id}` for each stamped row in either table. Every pair page embeds both
  of its products, so `product:{slug}` reaches the pair pages. The `integration:` tags
  reach the counterpart products' pages, whose integration lists embed each row
  (`product-detail.resolver.ts`). None of the three queues a re-crawl: no content
  changed.

- **A vendor's reply to a review** (`POST` / `PATCH /api/vendor/reviews/:reviewId/response`
  and `…/response/withdraw`, AECI-1176, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.6) →
  **`product:{slug}` alone, and only when the reply was `published`.** Replies are
  pre-moderated, so a submit, a resubmit, or an edit or withdraw of a pending reply
  changes nothing a visitor sees and purges nothing. An edit or withdraw of a published
  reply takes it off the product page, so that purges. Replies render only on the product
  page (§11c.15), so no pair, vendor, index or taxonomy tag is owed. No reply write queues
  a re-crawl, an IndexNow ping or an Algolia sync.

Same best-effort contract — no-op without the binding, `queue.send` rejection
logged and swallowed, never fails the committed edit. Note the asymmetry with
search: the purge makes SSR immediate, while Algolia only catches up on the
nightly watermark sync (≤24h — `STAGE_2_SPEC.md` §8.3(5)); a vendor **profile or
product** write always stamps `products.updated_at` so that sync actually sees it,
including a taxonomy-only edit that touches no other column. A **version** write
deliberately does not stamp it: versions do not feed the Algolia record, so
bumping `updated_at` would drag the product through the nightly window for
nothing. An **attestation** write does not stamp it either, and for a stronger
reason — claims are not in the search index at all (`STAGE_1_5_SPEC.md` §9 defers
per-pair records), so there is nothing for a sync to pick up. Dashboard copy must
therefore not promise that attesting changes search. The **`verified` flip** (AECI-529) once
followed the same asymmetry: the §5(b) claim→grant stamps `vendors.updated_at` alongside
`verified = true`, and the `vendors` index re-indexed the flip on the next nightly window.
That no longer applies. Since AECI-1266 (2026-10-12) no public surface shows the flip: not
the claim button, not any public payload, not the Algolia vendor record
(`SEARCH_RANKING.md` §6). The grant's purge still refreshes the pair pages' version-diff gate
at once. No search card rendered the field after AECI-1131, and the public account badge is
gone since 2026-10-09 (AECI-1264). Since AECI-609 that stamp is governed by a sharper rule:
**`vendors.updated_at` moves if and only if `vendors.verified` moves**, in either
direction, stamped explicitly inside the same guarded `WHERE verified = <old>` rather
than left to `$onUpdate`. Both halves earn their keep — a second-seat grant or a term
renewal must *not* bump it (needless nightly re-push of an unchanged record), and an
**deactivation must**. Until AECI-1266 the reason was that a lapsed vendor would otherwise keep
`verified: true` on its Algolia record indefinitely. The record no longer carries the field.
That second direction is the one AECI-529 never reasoned about, because until AECI-532
nothing could clear the bit.

The home page's `index:home` tag is the one deliberate exception: it is **not** in `cacheTagsForPromote`, because the home banner reads `home.*` `stats_cache` counts that the promote must **recompute first** (via `runHomeStats`). So the home refresh+enqueue is its own ordered task (`refreshHomeStatsAndPurgeHome` in `lib/home-stats-refresh.ts`, AECI-305): recompute `stats_cache`, **then** enqueue the `index:home` purge. Since AECI-1509 the promote only requests it: the task runs in the `STATS_QUEUE` consumer 60 s after the request, and skips when an earlier run already covers it (`REVIEW_APP_PROMOTE_API.md` §6c). It still runs inline on the promote when no `STATS_QUEUE` is bound (local) or the enqueue fails. Enqueueing `index:home` in the concurrent set would let the purge race ahead of the recompute and re-cache stale HTML for another edge TTL. The `stats_cache` recompute runs in every environment; only the `index:home` enqueue is queue-binding-gated.

**The SSR consumer** (`apps/web/src/server/cache-purge-queue.ts`) reads each `CachePurgeMessage` and — because it runs on the SSR Worker's **`default`** export, which has no cache of its own — **delegates** its `tags`/`pathPrefixes`/`purgeEverything` into **`Renderer.purgeCache()`** over the `ctx.exports` loopback, one call per chunk of at most 100 operations (`chunkPurgeOptions`, AECI-2053), stopping at the first failed chunk (that method calls `ctx.cache.purge()` inside the cached `Renderer` entrypoint, the only place the eviction is correctly scoped — ADR 0020 §2). It emits `aeci.cache.purge{source,outcome}` — `outcome:ok` on `{ success: true }`, `outcome:purge_failed` on `{ success: false }` or a thrown error (the message is `retry()`-ed with a backoff delay of 30, 60, 120, 240, then 300 seconds, up to the consumer's `max_retries` of 5, then moves to the dead-letter queue `aeci-cache-purge-dlq-{env}`, which nothing consumes, AECI-2053), `outcome:no_cache` when the env's cache is off (local, or a tier rolled back to uncached, where `Renderer.purgeCache()` returns `null`, so the consumer no-ops and acks), `outcome:noop` for an empty message. The metric **moved here off the producers** in WC-5.

**(c) datatool bulk purge on the datatool Worker** — after a copy/seed/reindex, `apps/datatool` (a third Worker; `apps/datatool/src/cache-purge.ts`) enqueues a single `{ purgeEverything: true, source: 'datatool' }` `CachePurgeMessage` onto the **target tier's** `aeci-cache-purge-{env}` queue (per-tier producer bindings `CACHE_PURGE_QUEUE_{STAGING,DEMO,PRODUCTION}` — it binds all three at once since it has no wrangler `env.*` blocks, and `targets.ts` selects one per request). The target tier's own SSR consumer evicts its whole cache. `purgeEverything` — not a tag list — because a full clone/seed invalidates everything and it avoids a tag-coverage gap. Best-effort / graceful no-op when the tier has no queue (local), and never fails the D1 write. **WC-7 ([AECI-321](https://linear.app/aec-integrations/issue/AECI-321)) landed** this, replacing the datatool's old `BROAD_CACHE_TAGS` HTTP `callCloudflarePurge`; under per-Worker caches a purge no longer bleeds across tiers.

> **AECI-666 — "best-effort" was silently *droppable* until 2026-08-27.** The promote's
> post-commit hooks all fired at once and none of them released its `fetch` response
> body, so a fat bundle exhausted the invocation's connection budget; the runtime
> cancelled the stalled responses into promises that never settle, and the purge was
> abandoned with **no log line anywhere** — not even the
> `aeci.cache.purge{outcome:*}` count, because that is emitted by the SSR *consumer*
> and the message never reached the queue, while the producer's own
> `cache_purge_enqueue_failed` warn never fired either (the `catch` cannot see a
> promise that never settles). Bodies are now released (`discardResponseBody`), the
> enqueue is one `sendBatch()`, and each hook runs behind a 20s watchdog that warns
> rather than hanging the invocation. **Practical consequence for anything promoted
> on or before 2026-08-26:** a stale edge cache may not have been purged and would
> only have self-healed on TTL. If you are chasing stale content from that window,
> purge by tag manually via `POST /admin/purge` rather than assuming the promote did
> it.

Automated callers beyond promote/moderation (e.g. a Supabase webhook on row update) are Phase 4+. The Cloudflare Queue fronting cross-Worker purge — the "Option C" ADR 0028 deferred — **landed in WC-5**.

Implementation of the endpoint shape, rate-limit handling, and telemetry wiring landed in [AECI-56](https://linear.app/aec-integrations/issue/AECI-56) (Phase 2.10); the promote→purge wiring in [AECI-105](https://linear.app/aec-integrations/issue/AECI-105); the cross-Worker queue purge in [AECI-319](https://linear.app/aec-integrations/issue/AECI-319) (WC-5).

**Cloudflare API token scoping:** every purge surface now presents **no** CF token — promote/moderation go through the queue, `/admin/purge` uses native `ctx.cache.purge()`, and the `retract-product` CLI prints the `POST /admin/purge` command for an operator to run. The zone `Zone.Cache Purge` token `CF_PURGE_API_TOKEN` was retired on both Workers in WC-10 ([AECI-324](https://linear.app/aec-integrations/issue/AECI-324)); `CF_ZONE_ID` is retained solely for the AECI-262 WAF firewall-event poll.

### The sitemap rebuild (AECI-1505)

`sitemap.xml` is the one cached surface whose writers do not purge it. They mark it dirty, and a job rebuilds and purges once. The reason is cost. The old SSR handler paged the catalog 100 rows at a time on every edge miss (p50 4.1 s, max 8.1 s in production). The native cache is per colo, so one purge made every colo pay that build again. ADR 0020 carries the amendment.

**The keys.** All three live in `TAXONOMY_KV` (`apps/api/src/lib/sitemap-store.ts`) and have no TTL. They are derived state, so they write no `audit_log` row.

| Key | Value |
|---|---|
| `sitemap:dirty` | ISO time of the newest write that changed a sitemap URL |
| `sitemap:built_at` | ISO time the stored build STARTED |
| `sitemap:xml` | The catalog `<url>` fragment. Metadata `{ base, builtAt, urlCount }` |

`built_at` is the start of the build, not the end. A write that commits while a build runs stays newer than `built_at`, so the next tick rebuilds again instead of losing it.

**The writers.** The tag derivers (`cacheTagsForPromote`, `productEditTags`, `afterRetireCommit`, the vendor integration create) still return `sitemap`. The two senders strip it and call `markSitemapDirty` instead. `purgeTags` (`routes/vendor-shared.ts`) covers the vendor product PATCH, the admin facet lock, retire and restore, vendor integration create, vendor product create and proposal accept. `purgeAfterPromote` (`routes/promote.ts`) covers promote. The two retraction CLIs (`apps/api/scripts/retract-product.ts`, `retract-vendor.ts`) run in Node with no binding, so they cannot call `markSitemapDirty`. On `--apply` they put the same key through `wrangler kv key put` (`apps/api/src/lib/retract-followups.ts`, AECI-1945). KV allows one write per second per key, so a burst of writes 429s on all but the first. A swallowed 429 can lose a write: a rebuild that starts between the first mark and the rejected one stores a `built_at` past the only mark. So a failed put retries once after 1.1 s with a fresh timestamp. A second failure warns and is swallowed, and the daily backstop covers it.

**The promote-always rule.** Every product-arm promote that wrote anything marks the sitemap dirty (hook name `sitemap-dirty` in `dispatchPromoteHooks`), even when its tag set has no `sitemap`. A pair-only promote used to rely on the one-hour TTL to reach the sitemap. The connector-catalog arm never marks dirty.

**The job.** `sitemap-rebuild` (`sitemap_rebuild`) runs on its own expression, `7-59/15 * * * *` (minutes 7, 22, 37 and 52). It cannot share `*/15` because dispatch matches the exact cron string and request-reconcile owns that one. It is queue-backed on `RECONCILE_QUEUE`.

- **Clean tick.** Two KV reads. The `job_runs` row is `skipped` with reason `not_dirty` (or `no_kv_binding`).
- **Dirty tick.** `buildCatalogSitemap(db, base)` runs one `db.batch` of five reads. It stores the fragment, then `built_at`. Then it enqueues `{ tags: ['sitemap'], source: 'scheduled' }` on `CACHE_PURGE_QUEUE`. The row is `ok` with `detail` `{ builtAt, urlCount, bytes, durationMs, base }`.
- **Failure.** The row is `failed` and the queue retries. Nothing is stored or purged, so the old build keeps serving. A failed purge enqueue after a good store only warns, because the edge copy ages out within its hour.
- **Heartbeat.** `aeci.sitemap.rebuild.run` with `trigger:cron` and `outcome:ok|skipped|failed` on every run.

The purge goes after the store on purpose. A miss between the two would otherwise read the old fragment and cache it for an hour.

**The backstop.** The `0 5 * * *` analytics case also marks the sitemap dirty, so the 05:07 tick rebuilds once a day whatever the writers did. This covers a swallowed KV failure, including a failed put from a retraction CLI. An operator can force a rebuild sooner by putting `sitemap:dirty` (`docs/runbooks/alerts.md`, "Sitemap is stale").

**The read path.** `GET /sitemap.xml` on the SSR Worker calls `GET /api/sitemap.xml` over the service binding and streams its own static and docs entries plus the stored fragment. The first read in an env (no stored build yet) builds inline and stores in `waitUntil`. The `<loc>` origin is the API's `PUBLIC_SITE_URL`, not the request origin. That is safe because the native cache key carries no host (AECI-1441). Contract: `API_CONTRACTS.md` §6.2b.

### The API response cache (AECI-2259, ADR 0060)

**Status: on staging, demo and production.** It shipped as a staging spike first. On staging it served about 99% of reads from the cache inside the TTL, and every miss came from expiry. A purge after a write showed the new data at once (AECI-2259, 2026-12-01). ADR 0060 records the decision.

Two public reads are served through the API Worker's `CachedReads` entrypoint, which has Workers Cache enabled (`exports.CachedReads` in the `staging`, `demo` and `production` blocks of `apps/api/wrangler.jsonc`): `GET /api/products/:slug` and `GET /api/products/:slug/integrations/:otherSlug`, with no query string. The API's default entrypoint, uncached, forwards them through the `ctx.exports` loopback with `Cookie`, `Authorization` and `x-d1-bookmark` removed. Both handlers depend on the URL only, and `api-cache.spec.ts` proves it: the same URL returns the same bytes with and without a session. The list in `apps/api/src/lib/api-cache.ts` is what keeps per-visitor data out of this cache, because Workers Cache bypasses only a request with `Authorization`, not one with a cookie.

- **Stored:** a 200 only, `public, max-age=0, s-maxage=86400, stale-while-revalidate=60` (24 hours, Chris's ruling of 2026-12-01), tagged with `route:api-cache`, the URL's product (and `pair:`) tags, and a `product:`, `vendor:` or term tag for every slug in the body. A body over Cloudflare's tag limits is served uncached.
- **Purged:** before any page purge leaves `CACHE_PURGE_QUEUE`, `withApiCachePurge` calls `CachedReads.purgeCache` with the same tags. That runs at every API entry point (`fetch`, `scheduled`, `queue`, `PromoteWorkflow.run`). A failed API purge warns, and the entry expires within the TTL.
- **Never at the SSR edge:** the SSR Worker's `/api/*` passthrough returns `private, no-store` and drops `Cache-Tag` (`neverEdgeCachedApi`). Its `Renderer` cache key drops the query on `/api` paths, so storing API JSON there would answer a `?context_version=` read with the cached default.
- **Measured by:** `aeci.api_cache.request` (every forwarded read, counted by the default entrypoint) and `aeci.api_cache.miss` (counted by `CachedReads`, which runs only on a miss), both tagged `route:product|pair`. Hit rate = 1 − miss / request.
- **Cost:** with caching on, every call to `CachedReads` is a billed Workers request, hits included. Service-binding calls are otherwise free.
- **Backstop:** the daily `api_cache_drift` data-quality check (`apps/api/src/lib/api-cache-drift.ts`) samples 50 cached reads, half products and half live pairs. It reads each through the cache and once fresh, with an `Authorization` header so Workers Cache bypasses. A difference is a finding: the check purges that page's tags at once and names the URL. The fix is the missing tag in the writer that changed that page. With a 24-hour TTL, a missed tag would otherwise leave a page stale for up to a day.
- **Deploys:** the cache key includes the Worker version, so each API deploy starts the cache empty.

### 5a. Provisioning (how the purge secrets get onto the Workers)

Purge needs two values, and both are pushed by CI on every deploy/promote (`deploy.yml` → staging, `promote-to-demo.yml` → demo, `promote-to-prod.yml` → production). Set the GitHub Actions secret; the next deploy wires the Worker.

| Secret | Where it lands | What it does | Absent ⇒ |
| --- | --- | --- | --- |
| `ADMIN_PURGE_TOKEN` | web Worker | bearer the **caller** of `POST /admin/purge` presents. A random shared value, **not** a Cloudflare API token. Rotated 2026-10-22 | endpoint returns **401** for every request |
| `CF_ZONE_ID` | web **and** API Worker | the zone the AECI-262 WAF poll queries | the WAF poll reports `skipped_no_creds` |

**`CF_PURGE_API_TOKEN` was retired in WC-10 (AECI-324)** along with `callCloudflarePurge` — no purge path uses a Cloudflare API token any more. `ctx.cache.purge()` needs no credential at all, and the API Worker reaches the SSR cache through the `CACHE_PURGE_QUEUE` **binding**, not a token. What gates a purge now is the *binding*, not a secret: with `CACHE_PURGE_QUEUE` unbound (local dev) the enqueue is a graceful no-op. `CF_ZONE_ID` survives only because the WAF poll still reads it — it no longer has anything to do with caching.

Both are **recommended, not required** (`RECOMMENDED_SECRETS`, warn-and-skip): a missing one degrades invalidation to TTL self-heal (≤5 min browse, ≤1 hr nav) — it never blocks a release.

**Ordering matters in CI.** `promote-to-prod.yml`'s taxonomy purge step runs *after* the SSR deploy and *after* the cache-purge secret push, because `POST /admin/purge` authenticates against the Worker's `ADMIN_PURGE_TOKEN`. It used to run right after the D1 migration — before any secret push — which 401'd deterministically. Keep it last.

> **History (2026-08-12).** These were documented as manual `wrangler secret put` steps and had never actually been placed on **any** deployed tier, so `POST /admin/purge` 401'd on staging, demo, and production, and the API Worker's post-promote purge silently no-op'd everywhere. `wrangler secret list` is the check: run it per env from `apps/web` and `apps/api` and expect the names above.

### Operating notes (moved from CLAUDE.md, 2026-09-23)

- Tests for write paths assert the queued purge directive.
- Consumer tests assert the `Renderer.purgeCache()` call plus the ack and retry behavior.
- The `invalidateForEntity()` / URL-invalidation-map approach in `STAGE_1_SPEC.md` §9.3 is superseded by purge-by-`Cache-Tag`. Do not reintroduce it.

---

## 6. Cookie / cache hygiene

The Phase 2 Spec defers most of this to AECI-35 / AECI-41 ("inherits, no new work"). The full operative rules — still load-bearing for every Phase 2+ surface — are restated here so callers don't have to chase them through `STAGE_1_SPEC.md`:

### 6.1 Visitor-state-neutral HTML

Edge cache is keyed by URL. If SSR reads a request cookie and bakes it into the rendered HTML, the first visitor primes the cache for everyone. The historical example is a `theme=dark` cookie: a dark-mode visitor's render would be served to a light-mode visitor, and the reverse. The site has had one light theme since AECI-226, so that cookie no longer exists.

**Rule:** for any cacheable route, the Worker strips visitor-state cookies before forwarding the request to the Angular SSR handler. The list is `VISITOR_STATE_COOKIES` in `apps/web/src/server-runtime.ts`. It is empty today, because no SSR render reads a per-visitor cookie. The stripping step stays in place so that a cookie added later is stripped the moment it is listed. Any visitor state the client needs is reconciled after hydration. Server-rendered HTML is neutral by design. A per-tier var, such as the My stack switch, is not visitor state and may shape cached HTML ("Deploy behavior" in §9, AECI-2474).

This is *not* solvable with `Vary: Cookie` — see §7 below for which `Vary` values are permitted and which still fragment the cache. The cookie-stripping step is `stripVisitorStateCookies` in `apps/web/src/server-runtime.ts`. It shipped in [AECI-35](https://linear.app/aec-integrations/issue/AECI-35). [AECI-41](https://linear.app/aec-integrations/issue/AECI-41) added theme service tests, which went with the dark theme in AECI-226. Cross-reference: `STAGE_1_SPEC.md` §9.1a.

**Incremental hydration stays cache-neutral.** The two detail-page `@defer (on viewport; hydrate on viewport)` grids (`product-detail.ts` integrations, `vendor-detail.ts` products; AECI-130) SSR-render their main template instead of the `@placeholder`. The rendered rows come only from resolver data (no request cookie is read), so the SSR HTML remains visitor-state-neutral and the edge cache is not fragmented. The grids only hydrate incrementally since AECI-1655 turned on `withI18nSupport()`. Before that, their host components skipped hydration and were re-rendered on the client. The hydration markup (`ngh`, `jsaction`) is the same for every visitor, so it does not fragment the cache either.

**Client-only preference cookies are exempt — and MUST stay that way.** A per-visitor preference that the browser reconciles *after* hydration is cache-safe precisely because SSR never reads it, so it must **not** be added to `VISITOR_STATE_COOKIES` (that list is for cookies SSR *does* read, which are then stripped on the cacheable branch). Current examples: the product-PAIR page's `aeci_pair_view` cookie remembers the reader's Basic/Detailed choice; the listing pages' `aeci_listing_view` cookie remembers the Cards/Table choice on `/products` + taxonomy browse (and the signed-in counterpart is `profiles.listing_view_preference`, fetched through the same post-hydration `GET /api/account` probe the header already makes). Both are written only on a toggle click and read only in `afterNextRender` (browser-only), so the SSR render always emits the default (`detailed` / `cards`) and the URL-keyed edge entry stays shared. The deep-linkable `?view=` param (a cache-key fork, §4a) remains the source of truth; the remembered value only supplies the default when the URL carries no `?view=`. Neither restore navigates: on a listing page the index `httpResource` rebuilds its request from the whole query-param map, so writing `?view=` back after hydration would cancel and re-issue the in-flight `/api/products` fetch. The analytics-consent state (`localStorage`, `consent-banner.ts`) is the same pattern in a different store, and so is a dismissed legal notice (`aeci_legal_notice_dismissed`, `legal-notice-band.ts`, AECI-1592): the band is in the HTML for every visitor, chosen by the date alone, and a dismissal hides it after hydration. The rule: if you introduce a per-visitor preference, reconcile it post-hydration from the client store — do **not** make SSR read it.

#### Operating notes (moved from CLAUDE.md, 2026-09-23)

- The native Workers Cache key is the URL: path, query and Worker version. It is not keyed by cookies. If SSR reads a cookie and bakes it into the response, the first visitor poisons the cache for everyone.
- The validated pattern is `stripVisitorStateCookies` / `VISITOR_STATE_COOKIES` in `apps/web/src/server-runtime.ts`.
- The Worker strips visitor-state cookies before forwarding to SSR for cacheable routes, and keeps the API client cookie-free. The client reconciles after hydration.

### 6.2 Pinned-404 trap

If a Worker returns HTTP 200 with a "not found" body and a normal TTL for a missing entity, the edge caches that body for the full TTL. When the entity is subsequently created, visitors continue to see the stale "not found" page until TTL expiry or manual purge.

**Rule:** 404 / not-found responses must return **HTTP 404** with a short TTL (≤ 60s — see §4). Status code 404 lets downstream tooling (sitemaps, monitoring) distinguish real misses, and the short TTL means newly-created entities become visible quickly without a purge call.

**The inverse rule (AECI-2254):** a page that failed to render because the API failed is **not** a miss. It answers **503** with `Retry-After` and `private, no-store`, never a 404, and the edge stores nothing. See the §4 note on failed renders.

Cross-reference: `STAGE_1_SPEC.md` §9.1b. The frozen stack-test probe documented the trap as a deliberate gap at `spikes/stack-test/README.md:215-217`; production `apps/web/` implements the correct behavior via the `NOT_FOUND_TTL` constant in `apps/web/src/server-runtime.ts`.

---

## 7. SEO header set

In addition to `Cache-Control` and `Cache-Tag`, every cacheable response carries the headers below. The four security headers (`Content-Security-Policy`, `Referrer-Policy`, `Permissions-Policy`, `Cross-Origin-Opener-Policy`) are also stamped on every non-cacheable SSR render and on the 3xx/5xx exits, via `applySecurityHeaders` (**AECI-1478**). Before that, a signed-in `/admin` or `/vendor` page returned through the no-store branch with no CSP at all. All four are static strings, so they are byte-identical across cache hits. `Cross-Origin-Opener-Policy` joined the set in **AECI-2421**.

- `Vary: Accept-Language` — URL-prefix locale dispatch handles the actual variance (Phase 1 only emits `en-US`, but the routing layer is locale-aware), so this header just advertises the dimension to well-behaved proxies. Cloudflare's edge cache key isn't affected on Pro.
- `Link: </sitemap.xml>; rel=sitemap`
- `Content-Security-Policy` — **defined and first emitted in AECI-89.** (Earlier drafts of this section and `STAGE_1_PHASE_2_SPEC.md` §8.6 called the CSP "unchanged / existing from Phase 1," but no Phase 1 CSP was ever implemented — AECI-89 closes that gap.) The policy is a static, cache-safe string assembled in `apps/web/src/server/seo-headers.ts` and applied via `withCacheHeaders`. Nonces/hashes are deliberately **not** used: the HTML is edge-cached and served byte-identically to every visitor, so a cached nonce would be reused by all (defeating it), and Angular's event replay (on through incremental hydration) injects a version-generated inline `#ng-event-dispatch-contract` script plus a `__jsaction_bootstrap(…)` call that a hash allowlist would have to chase across upgrades. That call lists the event types each page uses, so its hash also differs per route (AECI-1655). The directives:
  - `default-src 'self'`
  - `script-src 'self' 'unsafe-inline' https://static.cloudflareinsights.com https://challenges.cloudflare.com` — the injected Algolia / Supabase / PostHog bootstraps, and Angular's event-replay inline script. The host entry allowlists the Cloudflare Web Analytics beacon (`beacon.min.js`) that Cloudflare auto-injects at the edge for the zone. `https://challenges.cloudflare.com` (**AECI-1457**) allowlists the Turnstile `api.js` loader. The browser `TurnstileService` injects it only when the tier ships a `TURNSTILE_SITE_KEY`, so on a dark tier the grant loads nothing
  - `style-src 'self' 'unsafe-inline'` — Angular SSR inlines component `<style>` blocks
  - `font-src 'self'` — the web fonts are self-hosted under `/fonts/` since **AECI-1892**, so the two Google Fonts origins left both directives
  - `img-src 'self' data: https:` — vendor `logo_url`s promoted from the review app come from arbitrary https origins
  - `connect-src 'self' https://*.algolia.net https://*.algolianet.com https://cloudflareinsights.com https://us.i.posthog.com https://us-assets.i.posthog.com https://<supabase-ref>.supabase.co` — the `/api/*` proxy, the Algolia search origins, the Cloudflare Web Analytics report host, the two PostHog US hosts (ingestion + assets), and the shared Supabase auth project. The Algolia origins were added in **AECI-136** (Phase 3.4) for InstantSearch: the browser client resolves its query host as `{appId}-dsn.algolia.net` with `{appId}-{1,2,3}.algolianet.com` retry fallbacks, so the two wildcards cover every search XHR. `https://cloudflareinsights.com` is where the Cloudflare Web Analytics beacon POSTs its RUM payload (`/cdn-cgi/rum`); it pairs with the `static.cloudflareinsights.com` entry on `script-src`. PostHog is initialised with `disable_external_dependency_loading: true`, so it never injects a remote `<script>` and `script-src` stays untouched. (Two `browser-intake-*` Datadog RUM hosts lived here until **AECI-651** removed the Datadog leg; **AECI-162** had caught a missing US5 host that CSP-blocked RUM in every deployed env — worth remembering if a vendor host is ever added back.) The authoritative list is `CSP_DIRECTIVES` in `apps/web/src/server/seo-headers.ts`.
  - `frame-src 'self' https://challenges.cloudflare.com` — **AECI-1457.** The iframe the invisible Turnstile widget renders. `'self'` keeps a same-origin frame allowed. Cloudflare's Turnstile CSP guidance lists only `script-src` and `frame-src`, so `connect-src` gets no Turnstile entry
  - `object-src 'none'`, `base-uri 'self'`, `form-action 'self'`, `frame-ancestors 'none'` — hardening
- `Referrer-Policy: strict-origin-when-cross-origin` — **AECI-1478.** This is the browser default, stated explicitly. A cross-origin request gets the origin only, so a path or query string never reaches a third party on an outbound click.
- `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=(), usb=()` — **AECI-1478.** Denies features the app never uses, so no script the CSP allowlists can request them. `interest-cohort=()` is left out on purpose: Chrome retired FLoC and DevTools reports the token as unrecognized. Clipboard is not restricted, because the admin and vendor copy buttons call `navigator.clipboard.writeText`. The constants are `REFERRER_POLICY` and `PERMISSIONS_POLICY` in `apps/web/src/server/seo-headers.ts`.
- `Cross-Origin-Opener-Policy: same-origin` — **AECI-2421.** Puts each page in its own browsing context group, so a page this site opens, or a page that opens this site, cannot reach the other through `window.opener`. No flow needs the opener. Supabase OAuth sign-in and Stripe checkout are full-page redirects, not popups. The one `window.open` (`row-link-click.ts`) already passes `noopener`. Turnstile is an iframe, which this header does not affect. If a sign-in ever moves to a popup, it needs `same-origin-allow-popups` instead. The constant is `CROSS_ORIGIN_OPENER_POLICY`.

**Note on the `Vary` policy.** This updates the previous `STAGE_1_SPEC.md` §9.3 stance ("no `Vary` headers on cached SSR responses"). The reasoning behind the original ban — `Vary: Cookie` and `Vary: User-Agent` fragment the edge cache without a corresponding invalidation handle — still holds for *those* values. `Vary: Accept-Language` is safe because locale variance is already segmented at the URL-prefix layer, so there's no additional cache fragmentation beyond what the URL key already provides. Any *other* `Vary` value (`Cookie`, `User-Agent`, etc.) remains forbidden.

### 7.1 Crawler-indexing gate (`X-Robots-Tag`)

Indexing is **fail-closed and environment-gated**, independent of the SEO headers above. The SSR Worker stamps `X-Robots-Tag: noindex, nofollow` on **every** response (all routes except the raw `/api/*` proxy) **unless** the `ALLOW_INDEXING` Worker var is exactly `"true"`. Pre-launch, no env sets it, so `demo.aecintegrations.com` (the `production` env — public, **not** behind Cloudflare Access; see `access.md` §"Locked decisions"), and `staging.aecintegrations.com` all return `noindex` and a sitemap-less `robots.txt` that still permits crawling (`Allow: /`, no `Sitemap:` line).

- **Why a header, not just `robots.txt` or `<meta robots>`.** `X-Robots-Tag` is the authoritative directive: it covers redirects, 404s, and non-HTML responses that can't carry a `<meta>` tag, and it governs URLs discovered via external links. For a compliant crawler to honor it the page must be crawlable, so `robots.txt` deliberately does **not** `Disallow: /` — blocking the crawl would stop the crawler from ever seeing the `noindex` and (per Google's docs) leave externally-linked URLs eligible to appear as URL-only results. robots.txt's only job in the blocked state is to withhold the sitemap.
- **Cache-safe — baked pre-cache (WC-8 / AECI-322).** The header is stamped by egress middleware inside the cached SSR `Renderer` entrypoint, so it lands *before* the platform stores the response. Under native Workers Cache a HIT skips `Renderer` entirely (only the uncached gateway runs), so the `noindex` decision is **baked once, on the MISS render that populates the cache, and served verbatim on every subsequent HIT** (no per-HIT re-stamp runs, and none is needed). The bake is env-neutral because each env is its own Worker + cache with its own `ALLOW_INDEXING`, so a non-indexable env's cache only ever stores `noindex` payloads. `applySeoHeaders` (the `Vary`/`Link`/CSP/`Referrer-Policy`/`Permissions-Policy`/`Cross-Origin-Opener-Policy` set, §7) is likewise applied pre-store — via `withCacheHeaders` on the MISS render — so the whole SEO/robots header set is baked together onto the stored payload. The response is rebuilt (not header-mutated) because a response's headers may be immutable. _(Pre-WC-3 the stamp ran after a hand-rolled `caches.default` put and re-ran on each HIT; WC-3 removed that manual pipeline, and WC-8/WC-9 verify the pre-store bake — see the "cacheable 200 bakes noindex + CSP + Vary" regression test in `apps/web/src/server.spec.ts`, and the deployed MISS-to-HIT check in `apps/web/e2e/edge-cache.spec.ts`.)_
- **Do not key off `ENV`.** `production` is the pre-launch demo. The gate is a dedicated var so the indexable env is an explicit, deliberate choice. At public launch, set `ALLOW_INDEXING=true` on that one env (`apps/web/wrangler.jsonc` `vars`); the helper is `indexingAllowed()` in `apps/web/src/server/robots-policy.ts`.

### 7.2 Per-page indexability (`<meta name="robots">`)

§7.1 is an **environment** switch: all-or-nothing, and it cannot say "this one page". Per-page indexability is a separate, **app-side** layer — Angular's `Meta` service via `MetaService.setEntityMeta({ noindex })` / `setStaticPageMeta({ noindex })` in `apps/web/src/app/core/meta.service.ts`. It is recorded here because the two are routinely confused: `apps/web/src/server/seo-headers.ts` sets **no** robots directive at all (only `Vary`, `Link`, and the four security headers above), so a per-page `noindex` never comes from the SEO-header path.

The layers compose rather than conflict. Pre-launch, §7.1's blanket header dominates and the per-page tags are inert; at launch `ALLOW_INDEXING=true` lifts the blanket and the per-page tags become the operative policy. Cache-safety is not a concern for this layer: the tag is a property of the page's data, identical for every visitor, so it lives inside the cached HTML by design.

**One qualification, added by AECI-303.** "A property of the page's data" now includes *URL-derived* data — the pair page's version selection decides its own `noindex`. That is still identical for every visitor **of that URL**, and it is cache-safe only because the deciding params are in the route's `cacheKeyParams` (§4a). A per-page `noindex` that depended on anything *not* in the cache key — a cookie, a session, an entitlement — would poison the shared entry. That is the constraint AECI-304 inherits when it makes `canViewVersionDiff` visitor-dependent.

Pages that emit `noindex` today, and how:

| Page | Condition | Set by |
|---|---|---|
| Any 404 | always | `MetaService.setNotFoundMeta` |
| `/search` | always — filtered results aren't canonical content | `MetaService.setSearchMeta` |
| `/unsubscribe` | always — tokenized, transactional (AECI-537) | `setStaticPageMeta({ noindex: true })` |
| `/claims/confirm` | always: tokenized, single-use, transactional (AECI-1435). Absent from `ROUTE_CACHE_PATTERNS`, so `private, no-store` | `setStaticPageMeta({ noindex: true })` |
| `/notifications/mute` | always: tokenized, transactional (AECI-1204). Absent from `ROUTE_CACHE_PATTERNS`, so `private, no-store` | `setStaticPageMeta({ noindex: true })` |
| `/claims/offer` | always: tokenized, an invitation link (AECI-2428, ADR 0062). Absent from `ROUTE_CACHE_PATTERNS` and on `isNeverCacheablePath`, so `private, no-store` on every response, a 404 included. The server render is the same for every visitor. The page asks the API only after render and removes the token from the address bar | `setStaticPageMeta({ noindex: true })` |
| `/roadmap` | always (for now) — coming-soon placeholder, thin content; paired with sitemap exclusion | `setStaticPageMeta({ noindex: true })` |
| Product-pair page | no integrations between the two products, **or** a non-default version selection (AECI-303 / §9.2 — every (vA × vB) combination would otherwise be an indexable near-duplicate) | `setEntityMeta({ noindex })` — `products-pair.resolver.ts` |
| `/trades/:slug` | `product_count < TRADE_PUBLISH_MIN_PRODUCTS` (AECI-546) | `setEntityMeta({ noindex })` — `taxonomy-browse.resolver.ts` → `applyBrowseMeta` |
| `/auth/login`, `/account`, `/admin/*`, `/products/:slug/review`, the claim/correction request forms | always — authenticated or transactional | the component itself, calling Angular's `Meta.updateTag` directly rather than going through `MetaService` |

Two things worth noting about that last row: those pages are all non-cacheable, so the direct `Meta.updateTag` call carries no cache risk — but it also means `grep 'noindex'` over `MetaService` alone under-reports the set. `/contact`, `/about`, `/methodology`, `/vendor-program`, `/updates`, and `/legal/*` are static **and indexable**; they use `setStaticPageMeta` without the flag. `/methodology` (AECI-804) is additionally in `sitemap.xml`, with `/legal/*` and the indexable `/docs` pages (AECI-1248) — it is the citable trust surface, so discovery is the point (`STAGE_1_SPEC.md` §20.1). `/vendor-program` (AECI-1283) is in `sitemap.xml` too, and is the first static page to pass `setStaticPageMeta` its own `ogImage` (`VENDOR_PROGRAM_PAGE_SPEC.md` §2.3). `/vendor-program/list-your-product` (AECI-1474) follows it: static, indexable, in `sitemap.xml`, on the same card. Its listing request form renders empty in SSR, because the signed-in email prefill reads a session that is null on the server (§2.5 of that spec). `/roadmap` is the one static page that is cacheable **and** noindexed — a coming-soon placeholder is thin content, so it opts in to the flag and stays out of `sitemap.xml`; indexability and cacheability are independent axes. Every `/docs` page is indexable and in `sitemap.xml`, the vendor guide (`/docs/vendors` and below) included since AECI-1253 (2026-10-12). Docs indexability is driven by path: `NOINDEX_PATH_PREFIXES` and `pathForcesNoindex` live in `apps/web/src/app/docs/docs-indexing.ts` (re-exported by `server/robots-policy.ts`), and that one list sets the docs components' robots meta, a path-forced egress `X-Robots-Tag` (even where `ALLOW_INDEXING` is `"true"`), and the docs entries `sitemap.xml` leaves out (AECI-1248). The list holds no docs path. From AECI-1104 to AECI-1253 it held `/docs/vendors`, which made the vendor guide the one set held out in every env. Its entries are exact `/legal/<slug>/v<version>` paths generated from `apps/web/src/app/legal/legal-manifest.ts`: the archived legal versions (`LEGAL_ARCHIVES`, AECI-1361), the upcoming ones (`LEGAL_UPCOMING`, AECI-1610), and each current version's own address (`LEGAL_CURRENT_VERSIONS`, AECI-1610). It also holds the Plans snapshot pages (`/docs/vendors/plans/v<version>`, AECI-1619). The legal pages are cacheable on the `/legal/*` rules with `Cache-Tag: route:index`, carry `robots: noindex` and a canonical to the current `/legal/<slug>`, get the path-forced `X-Robots-Tag` in every env, and are not in `sitemap.xml`. The current `/legal/*` pages stay indexable.

The trade case is the only **count-gated** one, and it is deliberately paired with sitemap exclusion — the two must agree, or the sitemap advertises a page that tells the crawler to go away. The `/trades` index page and the three sibling taxonomy facets are never gated. Full policy: `TRADES_VOCABULARY.md` §6.

The directive emitted is a bare `noindex`, not `noindex, nofollow` (§7.1's env-wide value): a `noindex`ed page's outbound links should still be followed. This differs from §7.1 on purpose — a pre-launch site wants nothing crawled onward, whereas a thin-but-real page's links to products are worth following.

### Operating notes (moved from CLAUDE.md, 2026-09-23)

- The `Vary` rule is lint-enforced (AECI-549). ESLint `no-restricted-syntax` rejects `headers.set` / `headers.append` and the object-literal header form with any `Vary` value other than `Accept-Language`, in shipped source.
- Test files are exempt, because fixtures legitimately build a forbidden `Vary` to prove the middleware strips it.
- `Cache-Tag` emission itself is not lint-enforced. It stays review-only.
- The mapping lives in `ANGULAR_STYLE_GUIDE.md` §24.

---

## 8. Cross-references

- [ADR 0020](adr/0020-workers-cache-and-queue-purge.md) — the decision record for the native Workers Cache + gateway + Cloudflare-Queue-purge model this doc describes (amends [ADR 0004](adr/0004-pro-plan-and-cache-tag-purge.md); reverses the mechanism in [ADR 0028](adr/0028-promote-purges-cloudflare-directly.md)). The migration shipped across the AECI-314 epic, **WC-1…WC-11 / AECI-315…325**.
- `STAGE_1_SPEC.md` — overall Stage 1 contract; **§9.1a / §9.1b** remain authoritative for the visitor-state-neutral rule and the pinned-404 trap. §9.1's original hand-rolled cache code block is **superseded** by §4a/§5 here (see the banner on §9.1); §9.2/§9.3 were already superseded.
- `STAGE_1_PHASE_2_SPEC.md` §8 — originating section. Now superseded by this doc for caching specifics; the Phase 2 Spec keeps §8 as the historical record of why Phase 2 adopted the tag-based model (its §8.4 carries a superseded banner pointing here for the current invalidation transport).
- `API_CONTRACTS.md` — response envelope shapes (the response objects this doc adds headers to).
- `CICD_PLAN.md` — deployment workflow and Wrangler secret management for `ADMIN_PURGE_TOKEN`.
- `OBSERVABILITY.md` — the `aeci.cache.purge` metric, the `Cf-Cache-Status` HIT/MISS signal, and the retired hit-rate monitor (see §9 below).
- [AECI-35](https://linear.app/aec-integrations/issue/AECI-35) — SSR Worker cookie-stripping middleware (visitor-state-neutral rendering).
- [AECI-41](https://linear.app/aec-integrations/issue/AECI-41) — theme service tests and SSR-side theme handling. Retired with the dark theme (AECI-226).
- [AECI-43](https://linear.app/aec-integrations/issue/AECI-43) — API responses are `private, no-store`; only SSR HTML is edge-cached.
- [AECI-56](https://linear.app/aec-integrations/issue/AECI-56) — Cache-Tag write helper + `POST /admin/purge` endpoint implementation.
- The retired HTTP `callCloudflarePurge` purge-by-tag transport + `CF_PURGE_API_TOKEN` were removed in **WC-10 (AECI-324)**; `@aeci/shared` now ships only the queue contract (`CachePurgeMessage`).

---

## 9. Observability & local-dev

**HIT/MISS signal.** Under native Workers Cache a HIT **skips `Renderer`**, so there is no per-HIT render log to count. The gateway (the `default` export, its own cache disabled) still runs on every HIT. The AECI-1303 spike proved that on staging on 2026-10-14: a gateway-added header was fresh on four consecutive HITs (`docs/design/edge-log-and-page-views.md` §8). The primary HIT/MISS signal is the **`Cf-Cache-Status`** response header (`HIT` / `MISS` / `EXPIRED` / `BYPASS` / `DYNAMIC` / `REVALIDATED` / `UPDATING` / `STALE`), and edge HIT-rate lives on the **Cloudflare Workers observability dashboard**. The SSR render metrics only ever emit `cache_status:MISS` / `miss` / `non_cacheable` (a HIT never reaches them), so the **`cache hit rate < 70%` monitor + dashboard widget were retired in WC-8 (AECI-322)** — an in-Worker hit-rate is structurally unmeasurable when HITs never reach the render. See `docs/OBSERVABILITY.md` and `docs/runbooks/alerts.md` ("Low cache hit rate").

**Measured detail-page hit rate: 2.5% (7 days to 2026-11-02, production).** It was read from Workers Logs invocation events: a gateway event on a detail path with no `Renderer` event on the same ray is a HIT. Invocation logs are off since AECI-1594 (2026-11-09), so re-measure from the edge request log's cache status (`docs/ANALYTICS.md` §11a) or inside a debugging window (AECI-1656). The rate is low because of the traffic, not a cache fault. The 28,673 requests, mostly crawlers, covered 4,291 distinct URLs. URLs do repeat, about 6.7 times each, but rarely in the same colo within 15 minutes. A replay of those requests gives 2.0–2.2% per colo at today's 15-minute lifetime. The same replay gives 9.5–15.3% at 24 hours and 19.0–34.6% at 7 days, so a longer lifetime alone does not fix detail-render cost (AECI-1575).

**Purge observability.** Every purge — in-process (`/admin/purge`), queue-consumer (promote / moderation / datatool), or a no-op on an uncached tier — emits `aeci.cache.purge{source,outcome,mode}` (§5). That metric is the signal that invalidation is firing and which outcome it took (`ok` / `purge_failed` / `no_cache` / `noop` / `skipped`).

**Local dev.** Wrangler/Miniflare **does not emulate the native front cache**: it accepts the `cache.enabled` config, but repeated localhost requests still execute the Worker and carry **no** `Cf-Cache-Status` / `Age`. So the exact `MISS → HIT` contract can't be observed locally — it runs against a **deployed cached tier** (staging, demo or production) via the request-only Playwright spec `apps/web/e2e/edge-cache.spec.ts` (WC-9 / AECI-323; ADR 0020 Q3). It ran against each PR preview until that tier was retired on 2026-10-10 (AECI-1268). Confirmed local no-op versions: Wrangler 4.111.0 / Miniflare 4.20260710.0. Unit tests must **not** mock `caches.default` — the native front cache is not that API (see `docs/UNIT_TESTING_GUIDE.md`); the `server.spec.ts` "cacheable 200 bakes noindex + CSP + Vary" regression test asserts the pre-store header bake instead.

**Deploy behavior.** Each Worker version is its own cache namespace by default, so **every deploy cold-starts the cache** (`cross_version_cache` is off) — expect a HIT-rate dip after a release while the cache re-warms; tag purge and TTLs behave identically across versions. This applies to `staging`, `demo` and `production`.

**The build stamp relies on that (AECI-1493).** The SSR Worker stamps every HTML page with `<meta name="aeci-build" content="{COMMIT_SHA}">` (`apps/web/src/build-stamp-inject.ts`), baked pre-store like the other bootstrap injections. It is deploy state, the same for every visitor, so it is cache-safe. Because the namespace is per version, a cached page always carries the SHA of the build whose chunks it names. The browser's `AppUpdateService` compares that stamp with `GET /_version` to notice a tab left open across a deploy, then makes the next navigation to a new path a full page load and shows a "new version" banner. Turning `cross_version_cache` on would let a new version serve HTML that names the previous build's deleted chunks. The stamp would still report that older build, so the check keeps working, but every such page would fail its lazy chunks. Do not turn it on without solving that first.

**Per-tier switches rely on it too (AECI-2474).** A cached page may differ by a per-tier var, because that is deploy state, not visitor state. The My stack switch `MY_STACK_ENABLED` is one: with it on, `/products` and the taxonomy pages carry the empty `aec-stack-browse-filter` host and the `window.__AECI_MY_STACK__` script, and with it off they carry neither (`apps/web/src/my-stack-bootstrap-inject.ts`). Changing a var is a new Worker version, so the flip starts an empty cache and needs no purge. If `cross_version_cache` is ever turned on, a flip must be followed by a `purgeEverything` on that tier (§5). The flip steps are in `docs/environments.md` "My stack per tier".

## Logo assets (AECI-955)

`GET /api/logos/:key` returns original validated raster bytes with `Cache-Control: public, max-age=31536000, immutable`, SHA-256 ETag, detected image Content-Type, `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`. The SSR `/api/*` passthrough preserves the body and headers. Invalid keys and missing/corrupt objects return non-cacheable errors. Immutable objects need no Cache-Tag invalidation. *(As built 2026-11-05, AECI-1618: an object can now be deleted, by the claim-end job or an objection removal. Once the Cache Rule below is added, an edge copy of a deleted hash could outlive its object. The Rule must come with purge by URL on the deletes, or a short edge TTL. Until the Rule exists nothing is cached at the edge, so a deleted object stops serving at once, and browsers keep a copy for up to a year.)*

**What `immutable` actually buys today: browser caching, not edge caching.** Cloudflare's default cache-everything rules key off file extension, and `/api/logos/<sha256>` has none, so the zone treats it as dynamic and passes every request to the API Worker. That means the Worker re-reads the object from R2 and re-runs `validateLogo` on every logo view. This is deliberate for correctness — the response `Content-Type` is derived from the bytes, never from R2 object metadata (ADR 0032) — but it is a per-view cost that a Cache Rule would remove. **Open operator item:** add a Cache Rule matching `starts_with(http.request.uri.path, "/api/logos/")` with Eligible for cache + Respect origin TTL. It is safe at any time because the key is the content hash, so a cached entry can never go stale. Catalog logo saves purge vendor:{slug}, or product:{slug} plus index:products, post-commit. Product pages already carry their vendor tag. Upload alone changes no page. New logo URLs remain compatible with the page img-src self/HTTPS policy.

## Font files (AECI-1892)

The two web fonts are self-hosted under `/fonts/` (`apps/web/public/fonts/`). Workers Static Assets serve them before the SSR Worker runs, so they never pass through `Renderer` and carry no `Cache-Tag`. `apps/web/public/_headers` gives `/fonts/*` `Cache-Control: public, max-age=31536000, immutable`. That is safe because a file never changes under its name: a new font version ships under a new file name (the Google Fonts version is in the name, for example `source-serif-4-v15-latin.woff2`), and `index.html` names the new file. No purge is needed, and none exists. Every other static asset keeps the platform default (`max-age=0, must-revalidate` with an ETag).

The `@font-face` rules are static text in `apps/web/src/index.html`, so every cached page carries the same faces for every visitor. No font is preloaded: on a throttled phone profile a preload delayed first paint by about 100ms and the fonts arrived no sooner. `e2e/font-loading.spec.ts` guards the faces, the missing preload and the cache header. `apps/web/src/font-files.guard.spec.ts` pins each font file's SHA-256, so a file whose bytes change under the same name fails the unit tests before it can reach a browser that holds the old copy.
