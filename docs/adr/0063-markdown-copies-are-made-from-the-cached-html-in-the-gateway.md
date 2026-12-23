# ADR 0063: Markdown copies are made from the cached HTML in the gateway

- Status: **Accepted.** Built.
- Date: 2026-12-16
- Issues: AECI-1433, AECI-785
- Rulings: Chris, 2026-12-16 (both URL forms; `llms.txt` ships in the same change)
- Relates to: ADR 0020 (native Workers Cache and the gateway), ADR 0011 (canonical host); `docs/STAGE_2_5_SPEC.md` §7.3, `docs/CACHE_STRATEGY.md` §4a

## Context

An AI assistant that fetches one of our pages gets the Angular app shell. We want it to get the page's content as Markdown, at `/x.md` and by `Accept: text/markdown` on `/x`. The copy must match the page, carry the same gates and `noindex`, and be purged with it.

Two ways to build it. One renders Markdown per page type from the API JSON. The other converts the HTML page the site already renders.

## Decision

1. **The copy is converted from the rendered HTML, not built from the API JSON.** The HTML page has already applied every plan gate, publication floor, caption and `noindex` rule. Building from JSON would copy that display logic once per page type, and the two would drift. Only `<main>` is converted (`apps/web/src/server/html-to-markdown.ts`). Chrome is left out by element type, by plain `hidden`, and by a `data-md-skip` attribute in templates. `hidden="until-found"` is kept (AECI-2670). It marks content the page folds away, such as the integrations behind "Show more".
2. **The gateway makes the copy, from the HTML page's own cache entry.** `cacheGateway` fetches the HTML page from `Renderer` with `cacheKeyFor` of the HTML URL, so a copy is usually a cache HIT. There is no Markdown cache entry and no Markdown `Cache-Tag`. Purging a page purges its copy. Conversion runs on every copy request. It is a single pass over one page.
3. **The `Accept` form is `private` and sends no `Vary: Accept`.** AGENTS.md allows only `Vary: Accept-Language`, and the lint enforces it. The native Workers Cache never sees this variant, because the gateway picks it before the cache. Anything downstream is kept from sharing it by `Cache-Control: private, max-age=0`. A `Content-Location` names the `.md` URL, which is shared-cacheable.
4. **A copy is not a page view.** The gateway writes no `page_views` arrival for one. It counts `aeci.markdown.served` instead.

## Consequences

- A template change can add noise to the copies. A new interactive control inside `<main>` should carry `data-md-skip`, or be a `button`, `form` or input the converter already drops.
- Content a page folds away must use `hidden="until-found"`, not plain `hidden`, or the copy loses it. A second opt-in attribute was rejected, because the two could disagree.
- The gateway's request to `Renderer` must stay `redirect: 'manual'` (AECI-2669). A constructed `Request` follows redirects by default, and following one under a fixed `cf.cacheKey` can loop on a cached 301 until the Worker throws.
- The conversion quality depends on semantic HTML. Headings, lists, tables and `dl` convert well. A layout built only from `div`s reads as paragraphs.
- A copy costs a conversion on every request, even on a cache HIT. Pages are under about 250 KB, so this stays a few milliseconds of CPU.
- If a page type ever needs data the HTML does not show, this design cannot add it. That is deliberate: the copy is the page, no more.
