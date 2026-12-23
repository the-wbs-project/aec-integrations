# Cloudflare WAF — rate limits & scraper block on the public endpoints

Operator runbook for the WAF rate-limiting and scraper-blocking rules that protect
the public write / abuse-prone surface (the Phase 5/6 endpoints), on the
`aecintegrations.com` zone. The rules are **live** — see [Deployed state](#deployed-state).
This doc is the source of truth for their definitions and is where you inspect,
re-tune, or reproduce them (in the dashboard under **Security → WAF**, or via the
Rulesets API).

> **These rules are not the whole bot story.** Cloudflare also enforces **zone-level bot
> settings** that live only in the dashboard, run outside the Ruleset Engine, and cannot
> be exempted by a WAF custom rule. They are **[§3b](#3b-zone-level-bot-settings--dashboard-only-and-not-covered-by-anything-above-aeci-800)**.
> If traffic is being blocked and no rule below explains it, read §3b before editing
> anything here — AECI-800 was exactly that, and §2 had **zero** events throughout.

> **This doc now covers TWO layers.** §0–§5 are the **Cloudflare zone** — the rules you
> edit in the dashboard or through `scripts/ops/`. **[§6](#6-the-in-worker-limiter-aeci-773--adr-0026)**
> is the **in-Worker limiter** that AECI-773 added beneath them, which lives in
> `apps/api/src/rate-limit-middleware.ts` and is changed by editing code, not the zone.
> They mitigate at different points and neither replaces the other. If you are here to
> re-tune a limit, work out which layer tripped first — §6 tells you how.

**Referenced by:** [`STAGE_1_SPEC.md`](./STAGE_1_SPEC.md) §15.1; Linear AECI-242 (Phase 7.7), AECI-773 (§6), AECI-1138 (§2a). Companion to [`access.md`](./access.md) (Cloudflare Access on the same zone).

> **Why not config-as-code in CI?** AECI-242's acceptance criteria asked for
> config-as-code (Terraform / CF API). For launch the rules were applied directly
> via the CF Rulesets API (a one-time, reviewed apply) with **this runbook** as the
> source of truth, rather than standing up a Terraform/CI pipeline: the repo has no
> Terraform, the rule set is small and rarely changes, and pre-launch abuse risk is
> low. Re-introducing a CI apply step (mirroring the Algolia/cache-purge "PUT
> declarative config to the CF Rulesets API" pattern) is a clean later upgrade if
> churn justifies it. **If you change a rule in the dashboard, update this doc in
> the same PR.**
>
> **Partial follow-through (AECI-659, 2026-09):** the host-set extension shipped as a
> checked-in operator script, [`scripts/ops/2026-09-waf-host-scope/`](../scripts/ops/2026-09-waf-host-scope/README.md)
> — snapshot, dry-run diff, idempotent per-rule `PATCH`, and a re-runnable probe. It is
> not a CI apply and does not make the rules config-as-code, but it does make a host-set
> change diffable, revertible, and reproducible instead of a hand-typed dashboard edit.

---

## Deployed state

Applied to zone `aecintegrations.com` via the CF Rulesets API (token scoped to
`Zone WAF: Edit`).

### As-built: the zone moves to The WBS Project, Enterprise (2026-10-04, AECI-1161)

**Effective at the cutover, the zone lives in The WBS Project account on the Enterprise
plan.** Every rule id and both ruleset ids recorded in the sections below are the **old
zone's** ids. They are history. The rules were re-typed by hand in the WBS dashboard on
2026-09-30 and ported 1:1, with each expression matching the original's character count.
Enterprise lifts the Pro limits recorded under "Plan constraints", but no rule was
redesigned. The source export is `scripts/ops/2026-09-wbs-account-move/waf-export.json`.

| Rule                                                                        | Old zone id                        | WBS zone id                        |
| --------------------------------------------------------------------------- | ---------------------------------- | ---------------------------------- |
| Custom-rules ruleset (`http_request_firewall_custom`)                       | `974122bb23af4354a215724d9c7e8436` | `0052017b9bf44ceaad5888bf9d6c3d97` |
| Rate-limit ruleset (`http_ratelimit`)                                       | `6ba381516e4c4c37af85631a68b04ef6` | `eaec1f752ded4f6e9a16b1ec70c2b087` |
| Blocker Rule 1 ("Block scanner probes", Block)                              | `bc961c9f6c2e4e02ba2429d06f8f1dc2` | `b154c36f480f4f639cb6e614cf75de69` |
| Blocker Rule 2 ("Blocker 2", Block, 403)                                    | `4781ac7e149247baa5b4119274119821` | `2e2e7ae15d69446a872dcb142e7ed82c` |
| Scraper-UA (Managed Challenge)                                              | `319173bafcf749fdbf9b739480d71ded` | `44749706cd6540d686ba27122176d0cc` |
| Rule A: requests, subscribe, feedback (5 per 60 s per IP, 429, 1 h)         | `d5ed0440ab64408d881d890bf10767a5` | `826151ccbc464f4095f7dfedfa8f51ac` |
| Rule B: reviews (5 per 60 s per IP, 429, 1 h)                               | `45a1fd5d771a4b96bc204012f5965b5d` | `0ec84d97047740beb3ee1e6035301491` |
| Stripe webhook skip ("Skip WAF for Stripe webhooks", Skip, §2b, 2026-10-27) | none                               | not recorded; find by name         |
| Cloudflare Managed Ruleset                                                  | default config                     | default config                     |
| OWASP Core (Medium 40+, PL1, Block)                                         | same                               | same                               |

- **Not copied:** "Skip WAF for stack-test subdomain". `stack-test` is retired and is not in the WBS DNS.
- **Carried over as-is:** the host lists still name `prod.aecintegrations.com`, which was retired in AECI-807. Narrowing them is separate work.
- **The AECI-1138 probe-block rules** were still pending on the old zone, so they were not part of the copy. They were applied directly on the WBS zone on 2026-10-05 (below).
- **Ruleset ids on the WBS zone were read through the API on 2026-10-05** with `CF_WAF_API_TOKEN`. Every rule id in the table was confirmed live at the same time. `scripts/ops/2026-09-waf-host-scope/rules.mjs` and `scripts/ops/2026-09-waf-secret-file-block/` now pin the WBS ids. `scripts/ops/2026-09-waf-prod-host-removal/` imports its ruleset ids from the host-scope file, so it follows.
- **Bot settings** were compared on 2026-09-30 and match, with two cutover steps: turn continuous script monitoring on and turn Bot Preference Sync off once the zone is Active. Bot Preference Sync prepends to `robots.txt` if left on. Read through the API on 2026-10-05: Bot Preference Sync is off (`is_robots_txt_managed: false`). Continuous script monitoring was turned on the same day, and reads back `page_shield.enabled: true`. The comparison table is in the runbook, `scripts/ops/2026-09-wbs-account-move/README.md`.
- **Zone analytics history stays on the old zone.** The `aeci.waf.ratelimit.blocked` poll starts from zero at the cutover. It needs the swapped `CF_ZONE_ID` and `CF_ANALYTICS_API_TOKEN` (§5).

### Original apply (2026-06-23, AECI-242)

**Rate-limiting (`http_ratelimit`, ruleset `6ba381516e4c4c37af85631a68b04ef6`) — 2 of 2 Pro slots:**

- `d5ed0440ab64408d881d890bf10767a5` — **Rule A**, "/api/requests/\* submissions (per IP)",
  5 / 60 s per IP, block 1 h.
- `45a1fd5d771a4b96bc204012f5965b5d` — **Rule B** (added AECI-242), "/api/reviews submissions
  (per IP)", 5 / 60 s per IP, block 1 h.

> A prior broad rule, **"API Limited"** (`/api/*`, 50 req / 10 s per IP), was removed
> to free the second slot for the dedicated reviews rule. Consequence: there is no
> longer a blanket `/api/*` volumetric guard — the read APIs and the
> `/api/page-views` beacon now rely on the managed WAF ruleset + edge caching, not a
> rate-limit rule. The two slots are intentionally spent on the two abuse-prone
> write endpoints.

**Custom rules (`http_request_firewall_custom`, ruleset `974122bb23af4354a215724d9c7e8436`):**

- Existing, **preserved** (indices 0–2, evaluated before the scraper rule):
  `a61d606e4b144118a923abb5ecdfd535` "Skip WAF for stack-test subdomain" (scoped to
  `stack-test.aecintegrations.com` only, so it cannot short-circuit the app hosts),
  `bc961c9f6c2e4e02ba2429d06f8f1dc2` "Block scanner probes",
  `4781ac7e149247baa5b4119274119821` "Blocker 2".
- `319173bafcf749fdbf9b739480d71ded` — **Scraper-UA Managed Challenge** (added AECI-242), index 3,
  on `/products`,`/vendors` + their JSON APIs (§2).
- **A fifth rule in this ruleset may be _generated_, not ours.** Whenever AI Crawl
  Control has a per-crawler block set, Cloudflare writes a rule named `AI Crawl Control`
  into this same ruleset, and it shows up on the Custom rules screen beside the four
  above. It is deliberately absent from the AECI-242 / AECI-659 inventory, so a
  `snapshot.mjs` dump that lists it is **not** drift. Edit it only from the AI Crawl
  Control dashboard — see [§3b](#3b-zone-level-bot-settings--dashboard-only-and-not-covered-by-anything-above-aeci-800).

**Managed WAF (`http_request_firewall_managed`):** Cloudflare managed ruleset + OWASP
core (paranoia L2/L3 disabled) — active, untouched.

Live verification at the time (`demo.`): `python-requests` UA on `/products` → **403**
(challenged); normal browser UA on `/products` → **200**; `python-requests` on `/` →
**200** (scraper rule correctly scoped to `/products`,`/vendors`).

**The two pre-existing Block rules, recorded 2026-09-28 (AECI-1138).** Until then this doc named
them but never held their expressions. Both are zone-wide (no host term) and pre-date AECI-242.
The text below is what the operator read from the dashboard on 2026-09-28. The live rule wins
if they differ.

- `bc961c9f6c2e4e02ba2429d06f8f1dc2` **"Block scanner probes"**, action Block.
- `4781ac7e149247baa5b4119274119821` **"Blocker 2"**, action Block.

Their expressions, as pasted from the dashboard on 2026-09-28. `check-corpus.mjs` evaluates
these blocks directly, so keep them literal. §2a records two weaknesses in them.

```wirefilter title="Block scanner probes"
(http.request.uri.path contains "/proc/self/environ")
or (http.request.uri.path contains "/.npmrc")
or (http.request.uri.path contains "/.yarnrc")
or (http.request.uri.path contains "/package-lock.json")
or (http.request.uri.path contains "/yarn.lock")
or (http.request.uri.path contains "/Gemfile")
or (http.request.uri.path contains "/.bash_history")
or (http.request.uri.path contains "/.travis.yml")
or (http.request.uri.path contains "/.bitbucket")
or (http.request.uri.path contains "/gcp_credentials")
or (http.request.uri.path contains "/serviceAccountKey")
or (http.request.uri.path contains "/credentials.json")
or (http.request.uri.path contains "/secrets.json")
or (http.request.uri.path contains "/aws.config")
or (http.request.uri.path contains "/aws.json")
or (http.request.uri.path contains "/aws.env")
or (http.request.uri.path contains "/.kube/")
or (http.request.uri.path contains "/firebase.json")
or (http.request.uri.path contains "/supabase/config")
or (http.request.uri.path contains "/.claude/")
or (http.request.uri.path contains "/.cline/")
or (http.request.uri.path contains "/.cursor/")
or (http.request.uri.path contains "/.cursorrules")
or (http.request.uri.path contains "/.windsurfrules")
or (http.request.uri.path contains "/.openclaw")
or (http.request.uri.path contains "/.moltbot")
or (http.request.uri.path contains "/.streamlit/")
or (http.request.uri.path contains "/.huggingface/")
or (http.request.uri.path contains "/ollama/")
or (http.request.uri.path contains "/storage/logs/")
or (http.request.uri.path contains "/debug.log")
or (http.request.uri.path contains "/error.log")
or (http.request.uri.path contains "/v1/models")
or (http.request.uri.path contains "/horizon/api/")
or (http.request.uri.path contains "/_debugbar")
or (http.request.uri.path contains "/debugbar/")
```

```wirefilter title="Blocker 2"
(http.request.uri.path.extension in {"php" "py" "asp" "aspx" "jsp" "cgi" "sh" "bak" "backup" "old" "sql" "swp" "log" "yml" "yaml" "ini" "conf" "env"}) or
(http.request.uri.path contains "/wp-") or
(http.request.uri.path contains "/wordpress") or
(http.request.uri.path contains "/xmlrpc") or
(http.request.uri.path contains "/.env") or
(http.request.uri.path contains "/env.") or
(http.request.uri.path contains ".env") or
(http.request.uri.path eq "/env") or
(http.request.uri.path contains "/.git") or
(http.request.uri.path contains "/.svn") or
(http.request.uri.path contains "/.hg") or
(http.request.uri.path contains "/.idea") or
(http.request.uri.path contains "/.vscode") or
(http.request.uri.path contains "/.DS_Store") or
(http.request.uri.path contains "/.circleci") or
(http.request.uri.path contains "/.aws") or
(http.request.uri.path contains "/.ssh") or
(http.request.uri.path contains "/.s3cfg") or
(http.request.uri.path contains "/aws/credentials") or
(http.request.uri.path contains "/aws-credentials") or
(http.request.uri.path contains "/aws-config") or
(http.request.uri.path contains "/latest/meta-data") or
(http.request.uri.path contains "/computeMetadata") or
(http.request.uri.path contains "/config.json") or
(http.request.uri.path contains "/appsettings") or
(http.request.uri.path contains "/web.config") or
(http.request.uri.path contains "/docker-compose") or
(http.request.uri.path contains "/Dockerfile") or
(http.request.uri.path contains "/Procfile") or
(http.request.uri.path contains "/debug") or
(http.request.uri.path contains "/_profiler") or
(http.request.uri.path contains "/actuator") or
(http.request.uri.path contains "/server-status") or
(http.request.uri.path contains "/server-info") or
(http.request.uri.path contains "/phpinfo") or
(http.request.uri.path contains "/_ignition") or
(http.request.uri.path contains "/telescope") or
(http.request.uri.path contains "/@fs/") or
(http.request.uri.path contains "/composer.") or
(http.request.uri.path contains "/swagger") or
(http.request.uri.path contains "/openapi") or
(http.request.uri.path contains "/api-docs") or
(http.request.uri.path contains "/graphql") or
(http.request.uri.path contains "/graphiql") or
(http.request.uri.path contains "/app/kibana") or
(http.request.uri.path contains "/_cat/") or
(http.request.uri.path contains "/lander/")
```

### Scanner probe block (2026-09, AECI-1138)

**Applied 2026-10-05 on the WBS zone**, through the dashboard, in custom-rules ruleset
`0052017b9bf44ceaad5888bf9d6c3d97` (version 5). Both rules are action Block and sit directly after
"Blocker 2", in this order:

| Rule                                              | Id                                 | Length |
| ------------------------------------------------- | ---------------------------------- | ------ |
| "Block secret-file probes (AECI-1138)"            | `49bd8d0675c846f3931c22f354f95854` | 1,108  |
| "Block framework and endpoint probes (AECI-1138)" | `d5d854680deb4e47b905353cfdacb202` | 3,272  |

Both live expressions match the §2a blocks character for character (read back through the API).
The corpus check was re-run against production first: `failures=0`. After the apply, all seven
README probes returned 403. The controls `/`, `/robots.txt`, `/sitemap.xml`, `/products/procore`,
`/search` and `/api/version` returned 200, and `/.well-known/traffic-advice` returned 404.
The custom ruleset now holds 5 rules. The rate-limit ruleset is untouched. Definition, evidence
and checked exclusions are [§2a](#2a-scanner-probe-block--security--waf--custom-rules-aeci-1138).
Scripts: [`scripts/ops/2026-09-waf-secret-file-block/`](../scripts/ops/2026-09-waf-secret-file-block/README.md).

### Host-set extension to production (2026-09, AECI-659)

The rules above were written pre-launch and host-scoped to `staging.` + `demo.` only.
The apex cutover (AECI-247/277) moved production to **`www.aecintegrations.com`**, which
was in **none** of the expressions, and no cutover step extended them — so from go-live
until this change, live production had **no rate limiting and no scraper block**. The
`aeci.waf.ratelimit.blocked` metric read ~0 and looked like "no attacks" when it was
really "no rules" (§5).

Measured before the fix (2026-08-26, `GET /products`, `python-requests` UA vs browser UA):

```
HOST                               scraperUA  browserUA
www.aecintegrations.com            200        200        <- live production, NO rule
prod.aecintegrations.com           200        200        <- indexable dup, NO rule
demo.aecintegrations.com           403        200        <- rule works here
```

**Applied 2026-09-03**, via `apply.mjs --apply` against ruleset versions 4 (rate-limiting)
and 16 (custom); all three live expressions matched the documented pre-change form exactly,
so nothing had drifted. `verify.mjs` immediately after:

```
HOST                               scraperUA  browserUA
staging.aecintegrations.com        —          —          skipped (no Access service token)
demo.aecintegrations.com           403        200        ok — challenged
www.aecintegrations.com            403        200        ok — challenged
prod.aecintegrations.com           403        200        ok — challenged
```

What changed: the host set on **all three** rules (§1 Rule A, §1 Rule B, §2 scraper) and
one path broadening on Rule A only (`/api/subscribe` + `/api/feedback`, which had never
been covered on any host). Thresholds, actions, characteristics, and block durations are
untouched. Rule A's dashboard description was rewritten in the same `PATCH`: it read
"matches spec §15.1 exactly", which stopped being true once the lead-capture paths were
folded in. One knock-on: `scripts/check-ssr-listings.sh` curls `/products`, so it now
sends a browser UA rather than being silently challenged (§2). _(The "silently" half was
a second, independent defect in that script, fixed later by AECI-753 — a challenge is now
a loud `FAIL (HTTP 403 …)` and exit 1. See §2.)_ Applied with
[`scripts/ops/2026-09-waf-host-scope/`](../scripts/ops/2026-09-waf-host-scope/README.md).
The Rule B and scraper rule ids recorded above were unrecorded here until `snapshot.mjs`
resolved them (2026-09-03).

### In-Worker limiter added — the zone unchanged (2026-09, AECI-773)

**No zone change.** AECI-773 added an in-Worker rate-limiting layer (§6) and did **not**
add, widen, retire or re-tune any rule here. `scripts/ops/` was not run, the rate-limit
ruleset is still at 2 of 2 Pro slots with the same two rules, and the custom-rule set is
untouched. It is recorded in Deployed state precisely so that an operator diffing the
live zone against this doc does not go looking for an apply that never happened. The one
outstanding zone action is still AECI-807's host narrowing, below, which predates this
and is unrelated.

### Host-set narrowing — `prod.` removed (2026-09, AECI-807)

**PENDING — not yet applied to the zone.** The expressions in §1/§2 above are already
written in their post-AECI-807 (three-host) form; the live rules still carry the
four-host form until an operator runs the migration. Until then this doc is _ahead_ of
the zone, which is the deliberate direction — `apply.mjs` compares the live rule against
these literals and aborts on anything it does not recognise, so the doc has to be written
first. Replace this paragraph with the dated applied result.

`prod.aecintegrations.com` is retired (AECI-807): the route is off `env.production` in
`apps/web/wrangler.jsonc` and the promote smoke gate polls `www.` instead. The rules
narrow from four hosts to three. Nothing else changes — not the paths, not the UA list,
not the actions, thresholds or descriptions.

Run it **after** the Custom Domain is actually gone. Running it first is harmless but
leaves a window where the hostname resolves and has no rules.

The pass condition is an **unchanged** `verify.mjs` table for the three remaining hosts
(`403 / 200` each). That is the opposite of AECI-659, where the point was that `www.`
flipped — here a row that flips to `200 / 200` means the narrowing overshot. Apply with
[`scripts/ops/2026-09-waf-prod-host-removal/`](../scripts/ops/2026-09-waf-prod-host-removal/README.md).

> The bare apex `aecintegrations.com` is deliberately **not** in the host set: it 301s to
> `www.` at the edge, so a request never reaches a path these rules match under the apex
> host.
>
> `prod.aecintegrations.com` **was** covered from AECI-659 until **AECI-807** retired the
> hostname (2026-09). It comes out of all three expressions — a term matching a host that
> no longer resolves is the same staleness AECI-659 existed to fix, read backwards. The
> narrowing runs via
> [`scripts/ops/2026-09-waf-prod-host-removal/`](../scripts/ops/2026-09-waf-prod-host-removal/README.md),
> whose pass condition is an **unchanged** probe table for the three remaining hosts.
> **It has not been run yet** — see the "Host-set narrowing" subsection above.

---

## Scope

| Host                                                                                                                                            | On zone `aecintegrations.com`?                                                                                        | Covered by these rules?                                                                                                                                                             |
| ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `www.aecintegrations.com` (SSR Worker, **production** — the live public site)                                                                   | yes                                                                                                                   | **yes** (host-scoped; added 2026-09, AECI-659)                                                                                                                                      |
| ~~`prod.aecintegrations.com`~~ (SSR Worker, production — internal host)                                                                         | **retired 2026-09** (AECI-807) — route off `env.production`; the Custom Domain deletion is a pending dashboard action | n/a — dropped from all three expressions **in this doc**; the live rules still list it until `scripts/ops/2026-09-waf-prod-host-removal/` is run                                    |
| `demo.aecintegrations.com` (SSR Worker, the **showcase** tier, no-index, _not_ production; behind Cloudflare Access from 2026-10-29, AECI-1530) | yes                                                                                                                   | **yes** (host-scoped)                                                                                                                                                               |
| `staging.aecintegrations.com` (SSR Worker, staging)                                                                                             | yes                                                                                                                   | **yes** (host-scoped)                                                                                                                                                               |
| `aecintegrations.com` (bare apex)                                                                                                               | yes                                                                                                                   | **no** — 301s to `www.` at the edge, so no request under this host reaches a matched path                                                                                           |
| `aeci-*.thewbsproject.workers.dev` (bare Worker URLs)                                                                                           | no (workers.dev, not a zone)                                                                                          | n/a — WAF rules require a zone; these are gated by [Cloudflare Access](./access.md) instead. The per-PR preview Workers that used this pattern were retired 2026-10-10 (AECI-1268). |

> Until 2026-09 this table said `www.` was "the landing site, deliberately excluded" and
> called `demo.` production. Both statements went stale at the apex cutover and together
> they are why the gap AECI-659 found survived so long: the coverage claim read as true.
> `demo.` is the public showcase; **`www.` is production.**

**Everything is one zone.** Staging, demo, and production share `aecintegrations.com`, so
**WAF rules are zone-wide**. Every rule below is scoped with
`http.host in {"staging.aecintegrations.com" "demo.aecintegrations.com" "www.aecintegrations.com"}`
so it applies to every app host and never to a hostname the app does not serve. There is
no way to give staging its own independent WAF surface short of a separate zone.

**The public ingress is the SSR Worker** (`apps/web`). It re-proxies `/api/*`
same-origin to the private API Worker over a service binding (per `STAGE_1_SPEC.md`
§15.2), so Cloudflare evaluates these rules against the public paths
(`/api/reviews`, `/api/requests/*`, `/products/*`, …) at the SSR hostname **before**
the request reaches any Worker. The API Worker has no public ingress of its own and
cannot be reached directly.

---

## Plan constraints (the old zone's Cloudflare **Pro** plan) — read before editing

> **Enterprise lifts these from the 2026-10-04 cutover** (AECI-1161). The two rate-limit rules were ported 1:1, so the thresholds below are still what is deployed. Treat each limit here as the reason the rule has its current shape, not as a ceiling on the WBS zone. Redesigning a rule to use longer counting periods, more slots or per-user counting is separate work.

These shaped every threshold below on Pro; they were not tunable without a plan upgrade:

- **Rate-limiting rules count by client IP only.** Per-user / per-JWT / per-header
  counting is an Enterprise ("Advanced Rate Limiting") feature. We cannot express
  "per authenticated user" or "per email" as a WAF rule.
- **Maximum 2 rate-limiting rules** per zone. Both slots are used below. WAF
  **custom rules** (the scraper block) are a _separate, larger_ quota and do not
  consume a rate-limit slot.
- **The counting period maxes at 1 minute** on Pro — the dashboard dropdown offers
  _10 seconds_ or _1 minute_, **not** 1 hour — and request counts must be whole
  numbers. **A true per-hour limit is therefore not expressible as a WAF rule.**
  The rules below are **per-minute burst caps**: they stop scripted floods but not
  slow-drip abuse spread across an hour. _(The **block** duration after a trip is a
  separate field and **does** support up to 1 hour — both rules use a 1 h block.)_
  **Both gaps above are now answered in the Worker, not the zone** — see
  [§6](#6-the-in-worker-limiter-aeci-773--adr-0026). This bullet used to end "a real
  hourly cap would require in-Worker state (a KV / Durable Object counter) —
  deliberately out of scope here", which is wrong on the mechanism as well as the
  scope: AECI-773 used Cloudflare's native `ratelimits` binding, which needs neither
  KV nor a Durable Object, and the hourly caps are database counts over tables we already
  have. What is still true is that **none of it happens at the edge**: a Worker
  invocation is already paid for by the time §6 runs.
- Numeric bot _score_ (`cf.bot_management.score`) requires the paid Bot Management
  add-on. The free `cf.client.bot` verified-bot **boolean** is available and is what
  the scraper rule uses.

---

## 0. Preconditions

1. Sign in to Cloudflare → select **The WBS Project** account
   (`004dc1af737b22a8aa83b3550fa9b9d3`; before 2026-10-04 this read the **AEC Integrations**
   account, `e62ec9d8012c3e0c225f8e4dbab76b79`) → zone **`aecintegrations.com`**.
2. **Review existing rules first.** `STAGE_1_SPEC.md` §15.1 notes "existing WAF
   rules in place." Go to **Security → WAF → Rate limiting rules** and confirm how
   many of the 2 Pro slots are already used, and **Security → WAF → Custom rules**
   for any existing scraper/UA rule. Edit/replace rather than duplicate; do not
   exceed the 2-rule rate-limit cap.

---

## 1. Rate-limiting rules — Security → WAF → Rate limiting rules (2 of 2 Pro slots)

> Still 2 of 2, and AECI-773 did not change that. The in-Worker limiter (§6) neither
> added a slot, freed one, nor moved anything between them — it is a different layer,
> not a third rule.

For each rule, in the dashboard: **Create rule** → name it → paste the expression
into the **"If incoming requests match… → Edit expression"** box → set **"with the
same characteristics" = IP** → set the rate and action as listed.

### Rule A — `/api/requests/*` + the two lead-capture POSTs (per IP)

| Field                         | Value                                                                                                                                                                                                                                                                                         |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expression                    | `(http.host in {"staging.aecintegrations.com" "demo.aecintegrations.com" "www.aecintegrations.com"}) and (http.request.method eq "POST") and (starts_with(http.request.uri.path, "/api/requests/") or http.request.uri.path eq "/api/subscribe" or http.request.uri.path eq "/api/feedback")` |
| Count characteristics         | **IP**                                                                                                                                                                                                                                                                                        |
| Rate                          | **5 requests** per **1 minute** (whole number; 1 min is the longest period Pro allows)                                                                                                                                                                                                        |
| Action                        | **Block**                                                                                                                                                                                                                                                                                     |
| Duration (mitigation timeout) | **1 hour** (3600 s) — block duration supports up to 1 h even though the counting period caps at 1 min                                                                                                                                                                                         |

`starts_with(…, "/api/requests/")` covers the current `claim`, `correction` and `listing`
submissions and any future request submission added under that prefix. These are
anonymous POSTs. The spec wants "5 submissions per IP **per hour**"; the Pro
dashboard can only count per **minute**, so this is a per-minute burst cap (5/min)
rather than the spec's hourly cap — see §3. A human filling a form never approaches
5/min; a script flooding the endpoint does.

**Why `/api/subscribe` + `/api/feedback` ride this rule (AECI-659, 2026-09).** The two
lead-capture endpoints had **no** rate limit anywhere — not on any host, and the API
Worker applied no rate-limiting middleware at the time (it does since AECI-773, but §6
deliberately leaves these three families on Rule A alone — see §6.2). A fresh subscribe
fires **two real Resend sends** (operator alert + subscriber welcome, AECI-327), so a scripted loop burns Resend
quota _and_ mails third parties from our domain. Pro caps the zone at **2** rate-limit
rules and both slots are spent, so they are covered by widening this predicate rather
than by a third rule. The three families share one 5-per-minute counter — acceptable,
because nobody legitimately submits five forms in a minute, and the failure mode of the
shared counter (a form submitter briefly blocked after four request submissions) is far
cheaper than an uncapped mailer.

**Removed 2026-10-19 (E8.1, AECI-1398):** the pending operator action to add
`POST /api/plan-inquiries` (AECI-1279) to this rule. The route is gone, so the rule needs no
edit.

### Rule B — `/api/reviews` submissions (per IP — proxy for the spec's per-user limit)

| Field                         | Value                                                                                                                                                                                   |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expression                    | `(http.host in {"staging.aecintegrations.com" "demo.aecintegrations.com" "www.aecintegrations.com"}) and (http.request.method eq "POST") and (http.request.uri.path eq "/api/reviews")` |
| Count characteristics         | **IP**                                                                                                                                                                                  |
| Rate                          | **5 requests** per **1 minute** (whole number; 1 min is the longest period Pro allows)                                                                                                  |
| Action                        | **Block**                                                                                                                                                                               |
| Duration (mitigation timeout) | **1 hour** (3600 s) — block duration supports up to 1 h even though the counting period caps at 1 min                                                                                   |

The spec's literal "3 per **authenticated user** per hour" cannot be expressed on
Pro on two counts: per-user counting is Enterprise-only (so this is a **per-IP**
approximation), and the window maxes at 1 minute (so it's a per-minute burst cap,
not hourly). `5/IP/min` clears any real user — reviews are already auth-gated,
deduplicated (one review per product per user), toxicity-scored, and
moderation-gated, so this is a coarse flood backstop, not the only control.

> **2-slot trade-off (decision taken).** Both rate-limit slots are now spent on the
> two write endpoints (Rule A requests, Rule B reviews). The earlier broad
> "API Limited" rule (`/api/*`, 50 / 10 s) was removed to make room, so there is no
> general write backstop now. If you later prefer a broad backstop over a dedicated
> reviews rule, swap Rule B for: match
> `(http.host in {…}) and (http.request.method eq "POST") and (not http.request.uri.path eq "/api/webhooks/linear")`,
> count by IP, **200 requests per 1 minute**, action **Managed Challenge**. There
> are only 2 slots — pick one.

### Deliberately **not** rate-limited

Both endpoints below are excluded from the **in-Worker limiter too** (§6.2), not just
from these rules. Read the two exclusions as one decision each, not as a zone-only note.

- **`POST /api/page-views`** — a fire-and-forget analytics beacon that fires on
  every page load and returns 204. A per-IP cap would throttle legitimate analytics
  for normal browsing. (If abused, use the tunable Managed-Challenge backstop above,
  which tolerates normal cadence.) Its siblings `POST /api/page-views/turnstile`
  (AECI-1457) and `POST /api/page-views/browser-evidence` (AECI-1713) are **not** in this
  exclusion: they take the in-Worker `token` bucket on its `page-views` sub-budget (§6.1, §6.2).
  Neither §1 rule matches its path.
- **`POST /api/webhooks/linear`** — server-to-server from a single Linear egress IP
  and HMAC-verified (`LINEAR_WEBHOOK_SIGNING_SECRET`). A per-IP limit would drop
  legitimate Linear deliveries/retries once volume rises; the HMAC signature is the
  gate. Leave it unmatched by both the rate-limit rules and the scraper rule.
- **`POST /api/webhooks/resend`** (AECI-1222) — server-to-server from Resend's Svix senders
  and signature-verified (`RESEND_WEBHOOK_SECRET`). Same reasoning as the Linear webhook: it
  has no actor to key on, Svix retries, and a 429 drops a legitimate delivery event. **No new
  zone rule is needed.** Neither rate-limit rule matches the path, the §2 scraper rule's path
  list does not include it, and the §2a probe rules match nothing in it. One dependency: §3b's
  SBFM "Definitely automated" must stay **Allow**, as it already must for CI, or Resend's
  requests would be challenged. If a flood ever needs a control, a WAF **custom** rule on this
  path is the tool, not a rate-limit slot.

---

## 2. Scraper block — Security → WAF → Custom rules (separate quota)

Create a custom rule. **When incoming requests match** → paste the expression →
**Then take action = Managed Challenge.**

| Field      | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Expression | `(http.host in {"staging.aecintegrations.com" "demo.aecintegrations.com" "www.aecintegrations.com"}) and (not cf.client.bot) and (starts_with(http.request.uri.path, "/products") or starts_with(http.request.uri.path, "/vendors") or http.request.uri.path eq "/api/products" or http.request.uri.path eq "/api/vendors") and (lower(http.user_agent) contains "scrapy" or lower(http.user_agent) contains "python-requests" or lower(http.user_agent) contains "httpx" or lower(http.user_agent) contains "curl" or lower(http.user_agent) contains "wget" or lower(http.user_agent) contains "go-http-client" or lower(http.user_agent) contains "java/" or lower(http.user_agent) contains "okhttp" or lower(http.user_agent) contains "node-fetch" or lower(http.user_agent) contains "scraper" or http.user_agent eq "")` |
| Action     | **Managed Challenge**                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Why it is shaped this way:

- **`not cf.client.bot` first** — Cloudflare's verified-bot list (Googlebot,
  Bingbot, etc.) is excluded up front, so search-engine crawlers are never
  challenged and SEO is unaffected.
- **Specific tool/library UA tokens only.** We match scripting clients
  (`scrapy`, `python-requests`, `httpx`, `curl`, `wget`, `go-http-client`,
  `java/`, `okhttp`, `node-fetch`), the literal `scraper` token, and the empty-UA
  case. We **deliberately do NOT match generic `bot` / `crawler` / `spider`
  substrings** — many legitimate-but-unverified crawlers (smaller search engines,
  SEO and monitoring tools) carry those words without `cf.client.bot=true`, and
  blocking them would hurt discoverability. `STAGE_1_SPEC.md` §15.1 says "block
  _known scraper_ user agents," i.e. tools, not generic words.
- **Managed Challenge, not Block** — a human on an exotic/misclassified UA gets a
  solvable challenge instead of a hard 403. Lower false-positive blast radius.
- **Paths are browse/detail + their JSON APIs only.** `/api/health`,
  `/api/version`, `/_version`, `/admin/purge` are **not** in the path list, so our
  CI monitoring (`scripts/smoke-test.sh`, the health/version probes — all `curl`)
  is unaffected. `/api/webhooks/linear` is likewise absent, so Linear's webhook is
  never challenged.
- **One operator script does hit a matched path, and must send a browser UA.**
  `scripts/check-ssr-listings.sh` (AECI-746 crawler-visibility probe) curls `/products`.
  Under `curl`'s default UA it is challenged, so it sends a browser UA (AECI-659). Any
  future probe of `/products` or `/vendors` needs the same treatment; probes of
  `/api/health` / `/api/version` do not.

  **Since AECI-840 that script runs on every promote, from a GitHub runner.** It is the
  blocking post-smoke step in `promote-to-demo.yml` and `promote-to-prod.yml`. A change
  to this rule that challenges a browser UA from a datacenter IP on `/products` would
  turn every promote red. Run the script from a runner before shipping such a change.

  Two failures stacked here, and only the second one is fixed by the UA. Until
  **AECI-753** the challenge was also _silent_: `curl -f` threw the 403 away, the script
  called the empty body a SKIP, and the run printed **"RESULT: PASS, with 2 page(s)
  skipped"** and exited **0** — a false negative on the exact regression the script
  exists to catch. AECI-753 deleted that SKIP branch. A challenged page is now
  `FAIL (HTTP 403 …)` and exit 1. So a probe that loses its UA no longer goes quiet,
  but it still measures this rule instead of crawler visibility. Keep the UA.

  **The partial path overlap is what made it convincing, and it is worth understanding
  before you write the next probe.** This rule's path list is `/products*` + `/vendors*`;
  the script's other three pages are taxonomy hubs (`/categories/…`, `/audiences/…`,
  `/phases/…`) and match nothing here. So a UA-less run never looked broken. It returned
  three confident PASS rows carrying real link counts, next to two quiet skips. A probe
  that fails _entirely_ gets investigated; one that fails _partially_ gets believed.
  Re-verified live against `demo` on 2026-09-10 under `curl/8.7.1` — exactly `/products`
  and `/products?sort=name` answered 403, the three hubs answered 200 with 24 links each.

  **This now applies to production.** AECI-753 was filed on 2026-09-01 and reasoned that
  its prod runs had been trustworthy because prod carried no WAF rules — explicitly
  flagged there as incidental rather than a guarantee. The AECI-659 host-set extension
  landed 2026-09-03 and ended it. Verified 2026-09-10: `curl` with its default UA gets
  **403** on `https://www.aecintegrations.com/products`. Any probe of a matched path is
  now challenged on every host in the set, prod included.

---

## 2a. Scanner probe block — Security → WAF → Custom rules (AECI-1138)

**Status: applied 2026-10-05.** Rule ids `49bd8d06…` and `d5d85468…`. See
[Deployed state](#deployed-state).

Two custom rules, both action **Block**, placed directly after "Blocker 2" in this order. They
are two rules rather than one because together they are about 4,000 characters, and the Ruleset
Engine caps one expression at 4,096. Splitting also makes Security Events say which family fired.

| Rule                                                | Matches                                                                                           | Length      |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ----------- |
| **Block secret-file probes (AECI-1138)**            | dot segments, file types we never serve, key and dump extensions, secret filenames                | 1,108 chars |
| **Block framework and endpoint probes (AECI-1138)** | framework build paths, root-level endpoints of other stacks, config-named `.js`, exact non-routes | 3,272 chars |

For each, in the dashboard: **Create rule** → name it exactly as above → **Edit expression** →
paste the block → **Then take action = Block**. Line breaks are fine; the dashboard and the API
both ignore them.

```wirefilter title="Block secret-file probes (AECI-1138)"
(http.host in {"staging.aecintegrations.com" "demo.aecintegrations.com" "www.aecintegrations.com"}) and ((lower(http.request.uri.path) contains "/." and not starts_with(lower(http.request.uri.path), "/.well-known/"))
or (http.request.uri.path.extension in {"json" "toml" "properties" "exs" "axd" "ts"} and not starts_with(lower(http.request.uri.path), "/.well-known/"))
or http.request.uri.path.extension in {"sql" "bak" "backup" "old" "orig" "save" "swp" "dump" "sqlite" "sqlite3" "db" "mdb" "gz" "tgz" "tar" "zip" "rar" "7z" "bz2" "xz" "pem" "key" "p12" "pfx" "jks" "keystore" "ppk"}
or lower(http.request.uri.path) contains ".env"
or lower(http.request.uri.path) contains ".tfstate"
or lower(http.request.uri.path) contains ".tfvars"
or lower(http.request.uri.path) contains ".astro."
or lower(http.request.uri.path) contains "id_rsa"
or lower(http.request.uri.path) contains "id_dsa"
or lower(http.request.uri.path) contains "id_ecdsa"
or lower(http.request.uri.path) contains "id_ed25519"
or lower(http.request.uri.path) contains "service_account"
or lower(http.request.uri.path) contains "private_key")
```

```wirefilter title="Block framework and endpoint probes (AECI-1138)"
(http.host in {"staging.aecintegrations.com" "demo.aecintegrations.com" "www.aecintegrations.com"}) and (lower(http.request.uri.path) contains "/__"
or lower(http.request.uri.path) contains "/_next/"
or lower(http.request.uri.path) contains "/_astro/"
or lower(http.request.uri.path) contains "_environment"
or lower(http.request.uri.path) contains "_payload"
or starts_with(lower(http.request.uri.path), "/proc/")
or starts_with(lower(http.request.uri.path), "/var/run/")
or starts_with(lower(http.request.uri.path), "/wp/")
or starts_with(lower(http.request.uri.path), "/wp-")
or starts_with(lower(http.request.uri.path), "/wordpress")
or starts_with(lower(http.request.uri.path), "/api/v1/")
or starts_with(lower(http.request.uri.path), "/api/v2/")
or starts_with(lower(http.request.uri.path), "/api/4/")
or starts_with(lower(http.request.uri.path), "/api/fs/")
or starts_with(lower(http.request.uri.path), "/api/console/")
or starts_with(lower(http.request.uri.path), "/api/designer/")
or starts_with(lower(http.request.uri.path), "/api/templates/")
or starts_with(lower(http.request.uri.path), "/api/sysconfig/")
or starts_with(lower(http.request.uri.path), "/api/inngest")
or starts_with(lower(http.request.uri.path), "/api/functionrouter")
or starts_with(lower(http.request.uri.path), "/inngest")
or starts_with(lower(http.request.uri.path), "/functionrouter")
or starts_with(lower(http.request.uri.path), "/read-document")
or starts_with(lower(http.request.uri.path), "/feast/")
or starts_with(lower(http.request.uri.path), "/userfiles")
or starts_with(lower(http.request.uri.path), "/manage/")
or starts_with(lower(http.request.uri.path), "/webroot/")
or starts_with(lower(http.request.uri.path), "/getcmd")
or starts_with(lower(http.request.uri.path), "/console")
or starts_with(lower(http.request.uri.path), "/nginx_status")
or starts_with(lower(http.request.uri.path), "/elmah")
or starts_with(lower(http.request.uri.path), "/phpinfo")
or starts_with(lower(http.request.uri.path), "/redoc")
or starts_with(lower(http.request.uri.path), "/z9x8c7v6b5-")
or starts_with(lower(http.request.uri.path), "/v1/")
or starts_with(lower(http.request.uri.path), "/v2/")
or starts_with(lower(http.request.uri.path), "/@vite/")
or starts_with(lower(http.request.uri.path), "/livewire/")
or starts_with(lower(http.request.uri.path), "/administrator/")
or starts_with(lower(http.request.uri.path), "/management/")
or starts_with(lower(http.request.uri.path), "/magento")
or (http.request.uri.path.extension eq "js" and (lower(http.request.uri.path) contains "/config"
or lower(http.request.uri.path) contains "/settings"
or lower(http.request.uri.path) contains "/constants"
or lower(http.request.uri.path) contains "/configuration"
or lower(http.request.uri.path) contains "/environment"
or lower(http.request.uri.path) contains "/runtime"
or lower(http.request.uri.path) contains "/aws"
or lower(http.request.uri.path) contains "/credential"
or lower(http.request.uri.path) contains "/sw."
or lower(http.request.uri.path) contains "/service-worker"
or lower(http.request.uri.path) contains "/buildmanifest"))
or http.request.uri.path in {"/credentials" "/private-key" "/api/config" "/api/env" "/api/settings" "/api/events" "/api/auth/session" "/api/auth/signin" "/metrics"})
```

### Why

A scanner on Google Cloud (AS396982) has probed production every day since 2026-09-20. Its
user-agent hash in `page_views` starts `a27d5a1c`. It arrives in one-minute bursts and rotates
country each burst (BR, US, DE, and others). On 2026-09-27 it burst at 15:05, 15:38, 16:02 and
21:10 UTC. Every probe 404s. **Nothing leaked, because none of the files exist.**

The cost is Worker invocations and noisy metrics. Cloudflare counted about 850, 570 and 900
`aeci-web-production` invocations in three 15-minute windows that day. The 16:02 burst pushed 8
detail renders to about 1.8 s and tripped the `High p95 detail render` alert (`docs/runbooks/alerts.md`).
A 404 on production was then a full SSR render, because production ran uncached. So each probe
cost as much as a real page. Production is cached since AECI-1443. A repeat probe of one path can
now be a HIT, but each new path is still a full render.

### What the scanner actually requests

Pulled from Workers Logs on 2026-09-28 (`response.status = 404`, 2026-09-21 to 2026-09-28,
unsampled per-day queries). Retention is 7 days, so 2026-09-20 was already gone. The full path
list, with counts and no IPs, is checked in as
[`observed-404s-2026-09.json`](../scripts/ops/2026-09-waf-secret-file-block/observed-404s-2026-09.json).

| Caller                 | Logged 404s | Distinct paths |
| ---------------------- | ----------- | -------------- |
| AS396982 (the scanner) | 4,536       | 252            |
| All callers            | 8,452       | 1,575          |

**None of the scanner's 404s match the two pre-existing Block rules.** That is expected, and it
confirms they work: what they match never reaches the Worker, so it never logs. What gets through
falls into these families. The split is a rough keyword classification. The totals are exact.

| Family                       | Examples                                                                                                                                                              | Scanner 404s (paths) |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| Secret files and keys        | `/terraform.tfstate`, `/firebase-adminsdk.json`, `/service_account.json`, `/key.pem`, `/server.key`, `/config/master.key`, `/.codex/auth.json`, `/.zshrc`, `/.pypirc` | 1,109 (76)           |
| Cloud and app config         | `/amplify_outputs.json`, `/aws-exports.js`, `/__/firebase/init.json`, `/google-services.json`, `/application.properties`, `/config/prod.exs`, `/config.toml`          | 826 (31)             |
| Framework build output       | `/.vite/manifest.json`, `/__vite_rsc_findSourceMapURL`, `/_next/build-manifest.json`, `/__nuxt_config.json`, `*.astro.mjs.map`, `/_payload.json`                      | 829 (20)             |
| Endpoints of other stacks    | `/api/config`, `/api/v1/keys`, `/inngest`, `/functionRouter`, `/api/fs/exec`, `/console`, `/elmah.axd`, `/proc/self/cgroup`                                           | 1,487 (42)           |
| Random-string soft-404 tests | twenty random characters, one or two hits each                                                                                                                        | 121 (73)             |
| Generic names                | `/health`, `/info`, `/docs`, `/_image`, `/.well-known/jwks.json`                                                                                                      | 164 (8)              |

The last two rows are deliberately **not** blocked. Random strings cannot be matched without
regex, which Pro does not have. Generic names are too close to routes we may add.

### Coverage

Measured by `check-corpus.mjs` against the observed list, all four Block rules together:

| Caller           | Blocked                            |
| ---------------- | ---------------------------------- |
| AS396982 scanner | 4,251 of 4,536 logged 404s (93.7%) |
| All callers      | 5,083 of 8,452 (60.1%)             |

The all-callers figure is lower because much of the rest is legitimate. Stale build chunks after
a deploy, retired slugs and crawler conventions all 404, and the rules must let them through.

### How it is shaped

- **Path only. Never ASN or country.** The scanner rotates both every burst. The Azure caller
  below does the same. A rule keyed on either would chase it forever.
- **Block, not Managed Challenge.** No human ever requests `/terraform.tfstate`. A challenge
  would cost the scanner nothing and still leave a 403-class event.
- **`lower()` on every path test.** `contains` and `starts_with` are case-sensitive.
  `http.request.uri.path.extension` is already lowercased. Pro has no regex (`matches` is
  Business+), so every term is a substring, a prefix, an exact path or an extension set.
- **Every term is built so it cannot collide with a real URL.** This is the design rule to keep
  when editing:
  - _Nested substrings_ must contain a character a slug cannot hold: `.`, `_`, or `/_`.
    Slugs are `[a-z0-9-]` only.
  - _Prefixes_ are anchored at the root with `starts_with`, and none begins a real top-level
    route. `/products/<slug>` can never start with `/inngest`.
  - _Extensions_ only name types we never serve. Our assets are `js`, `css`, `map`, `svg`,
    `png`, `ico`, `webmanifest` and `txt`.
  - _Config-named `.js`_ terms start with `/`, because our bundles all start `/chunk-`, `/main-`
    or `/polyfills-`. An unanchored `aws` would sometimes match a random uppercase hash.
- **One dot-segment term does most of the secret-file work.** `contains "/."` matches any path
  segment that starts with a dot: `.env`, `.git/`, `.aws/`, `.ssh/`, `.vite/`, `.codex/`. The app
  serves no dot-segment path. `/.well-known/` is carved out because ACME, security.txt,
  asset-links and Chrome's `traffic-advice` live there.
- **All `.json` is blocked outside `/.well-known/`.** We serve none; the API returns JSON at
  paths with no extension. **A future route ending in `.json`, such as `/openapi.json`, needs this
  rule edited first.** The same goes for `.toml`, `.properties`, `.exs`, `.axd` and `.ts`.
- **Host-scoped** to the three app hosts, like every rule in this doc. `review.aecintegrations.com`
  is on the same zone and is a different app we have not audited, so it is deliberately left out.

### Checked exclusions — paths these rules must never block

Evaluated on 2026-09-28. **Zero matched**, for the two new rules and for both pre-existing rules.

| Family            | What was checked                                                                                                                                                                                                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| IndexNow key file | `/{key}.txt` (the `/:file{[^/]+\.txt}` route). Extension `txt` is not in any set                                                                                                                                                                                                                                          |
| `/.well-known/*`  | `security.txt`, `acme-challenge/*`, `assetlinks.json`, `apple-app-site-association`, `cf-custom-hostname-challenge/*`, `traffic-advice`                                                                                                                                                                                   |
| SEO files         | `/robots.txt`, `/sitemap.xml`, plus observed `/llms.txt` and `/ads.txt` 404s                                                                                                                                                                                                                                              |
| Markdown copies | `/x.md` and `/index.md` (AECI-1433, 2026-12-16). Extension `md` is in no blocklist set. `/llms.txt` is served since AECI-785 |
| Static assets     | `main-*.js`, `chunk-*.js`, `*.js.map`, `styles-*.css`, `favicon.ico`, `favicon.svg`, `apple-touch-icon.png`, `manifest.webmanifest`, `/branding/*`                                                                                                                                                                        |
| Stale assets      | every observed 404 for an old `chunk-`/`main-`/`polyfills-`/`styles-` hash, at the root or relative to a nested route (`/categories/chunk-*.js`)                                                                                                                                                                          |
| Catalog pages     | all 294 prod product slugs (plus `/claim`, `/correction`, `/review`, and the pair form `/products/:a/integrations/:b`), all 194 vendor slugs (plus `/claim`, `/correction`, `/vendor/:slug/*`), 107 taxonomy slugs, 2 `slug_redirects` sources, and every observed 404 under a real route prefix, including retired slugs |
| `/docs`           | `/docs` and `/docs/vendors/*`, all six pages                                                                                                                                                                                                                                                                              |
| App routes        | every static Angular route, `/admin/*`, `/auth/*`, `/_version`, `/preview/*`                                                                                                                                                                                                                                              |
| API               | all 112 API Worker routes, including `/api/logos/:key`. Logo keys are bare hex digests with no extension                                                                                                                                                                                                                  |
| Cloudflare        | `/cdn-cgi/challenge-platform/*`                                                                                                                                                                                                                                                                                           |

The check is [`scripts/ops/2026-09-waf-secret-file-block/check-corpus.mjs`](../scripts/ops/2026-09-waf-secret-file-block/README.md).
It reads every ` ```wirefilter ` block in this doc and evaluates the literal text with a small
Cloudflare-expression evaluator (`cf-expr.mjs`). An expression that uses a construct the
evaluator does not know fails loudly. The 2026-09-28 run read
`legit=3779 observed-legit=842 probes=50 slugs=597 failures=0`.

**Two weaknesses in the pre-existing rules, not fixed here.**

- **"Blocker 2" misses mixed case.** Its terms are case-sensitive and it does not lowercase the
  path. `/Wp-Json/gravitysmtp/…` reached the Worker 10 times in the window. The new framework
  rule catches it with `starts_with(lower(…), "/wp-")`.
- **"Blocker 2" can block a future product page.** Its unanchored `contains` on `/debug`,
  `/swagger`, `/openapi`, `/graphql`, `/telescope`, `/wp-` and `/actuator` matches the start of
  any path segment. A future slug such as `debugbear` or `swaggerhub` would 403 on its detail
  page. No current slug matches. Watch for it when onboarding API-tooling vendors.

### Where the probe paths are, and are not

The probed paths are **not** in `page_views`. That table records `200` HTML arrivals only (the
SSR gateway's `recordGatewayArrival` in `server-runtime.ts`, AECI-1297), so a 404 probe never writes a row.
Querying it for the scanner's hash returns only its real page views: `/`, `/products`,
`/categories/*`, `/audiences/*`, `/trades`, pair and detail pages.

**Since AECI-1594 (2026-11-09) invocation logs are off, so new 404s no longer reach Workers Logs.**
Pull them from the edge request log (`docs/ANALYTICS.md` §11a), which keeps every request's status
and URL for 400 days, or open a debugging window (AECI-1656). The method below is how the
2026-09 list was pulled, while invocation logs were on.
In the dashboard: **Workers & Pages → Observability → Investigate**, filter
`$workers.event.response.status = 404`, group by `$workers.event.request.url`. Through the API:
`POST /accounts/{account}/workers/observability/telemetry/query`, with an account token that has
**Workers Observability: Read**. The wrangler OAuth login lacks that scope. An unfiltered
multi-day query is sampled (`abr_level` above 1), so pull one day at a time to get exact counts.

### Budget and placement

- **Quota.** Pro allows **20** custom rules per zone, no regex. The zone holds 4 of ours, plus an
  `AI Crawl Control` rule whenever a per-crawler block is set. These two make 6 or 7. The §2b
  Stripe skip (2026-10-27) adds one more.
- **Rate-limit rules are untouched.** They are a separate quota (2 of 2 Pro slots, §1) and a
  separate phase. Custom rules run first, so a blocked probe never counts toward Rule A or B.
  Neither rate-limit rule matches these paths anyway.
- **Order.** Both go after "Blocker 2", secret-file rule first, so their Security Events show
  only what the old rules missed. Block is terminating, so order among the Block rules changes
  attribution, not outcome. Both must stay after "Skip WAF for stack-test subdomain" and before
  the §2 scraper challenge.

### The metric side effect

A blocked probe is a `firewallcustom` mitigation, so the hourly poll counts it in
`aeci.waf.ratelimit.blocked` (§5). One burst is several hundred requests, and two bursts can land
in one clock hour. That can pass the **2,000/h** `WAF rate-limit / challenge spike` alert. The
trade is intended: a WAF event costs nothing, a Worker render does. If the spike alert fires
and the `rule` tag is one of these two rules alone, it is a scanner. See `docs/runbooks/alerts.md`
§"Scanner probes reaching the Worker".

### The second caller — Azure, no user agent, homepage only

**Decision: no zone change now.** Azure (AS8075) sends bursts of `GET /` with **no user agent**.
It is a separate caller from the scanner and does not probe files. `page_views` shows it
recurring, with a new country each time:

| Day (UTC)  | Country | Homepage views               |
| ---------- | ------- | ---------------------------- |
| 2026-09-15 | HK      | 61                           |
| 2026-09-24 | IN      | 85                           |
| 2026-09-25 | IN      | 203                          |
| 2026-09-27 | IT      | 149                          |
| 2026-09-27 | KR      | 207 (22:41 and 23:05 bursts) |

Why nothing now:

- **It cannot be answered in the Worker.** The in-Worker limiter never limits reads (§6.2), so
  this is a zone question only.
- **It is cheap.** At most about 350 homepage renders a day. It has not tripped an alert.
- **The only zone lever is blunt.** Both rate-limit slots are spent. The §2 scraper rule already
  challenges an empty user agent, but only on `/products*` and `/vendors*`. Widening it to `/`
  would challenge every empty-UA caller on the homepage, including uptime checkers we do not own.

**Revisit trigger:** a burst from this caller trips any alert, or it passes 1,000 homepage views
in one day. The prepared change is to add `or http.request.uri.path eq "/"` to the §2 scraper
rule's path group. Its user-agent group already contains `http.user_agent eq ""`. The change
also challenges the other scripting user agents (`curl`, `python-requests`, …) on `/`. None of
our probes fetch `/`: they use `/api/health`, `/api/version` and `/_version`. Apply it as a §2
edit, with the §4 verification, not as a new rule.

### The scanner wears a Claude-User name (AECI-1627, read 2026-11-07)

**Decision: the block is correct. No rule change.** This user agent is the §2a scanner, not
Anthropic:

```text
Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +claudebot@anthropic.com)
```

Read from `firewallEventsAdaptive` and `httpRequestsAdaptiveGroups` on the WBS zone, 2026-10-25
to 2026-11-07, filtered on that exact string:

| What                   | Finding                                                                                                                                            |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Network                | Every request is AS396982, Google Cloud. 12 IPs across US, CA, BE, DE, SG and TW                                                                   |
| Verified by Cloudflare | None. `verifiedBotCategory` is empty on every row                                                                                                  |
| Paths                  | Secret files and traversal only: `/key.pem`, `/.env.smtp`, `/terraform.tfstate`, `/proc/self/environ`. No product, vendor or pair page, and no `/` |
| Hosts                  | All five, including `staging.`, `demo.` and `review.`. A person's question to Claude names one public page, not every host                         |

Firewall events by rule, all hosts:

| Rule                                              | Events |
| ------------------------------------------------- | ------ |
| Blocker Rule 2                                    | 46     |
| Block secret-file probes (AECI-1138)              | 30     |
| Blocker Rule 1                                    | 5      |
| Block framework and endpoint probes (AECI-1138)   | 2      |
| Managed: Version Control - Information Disclosure | 1      |

The one `404` on `www` was `/api/system/fileView`, another probe. The genuine `+claude-user@`
form keeps getting `200`s. Nothing on Vendor Performance is lost, because no request asked
for a page. If a future Claude-User row comes from Google Cloud and asks for secret files,
it is this caller. Re-read only if one asks for a real page.

## 2b. Stripe webhook skip — Security → WAF → Custom rules (AECI-1339, E9)

**Status: applied 2026-10-27 by the operator from the dashboard.** Rule id not recorded; find it
by name. Account IP list `stripe_webhooks`, loaded from
<https://stripe.com/files/ips/ips_webhooks.txt>.

One custom rule, action **Skip**, placed before the Block rules. Stripe delivers the E9 billing
events to `POST /api/webhooks/stripe` from its published webhook IPs. A challenge page or a
managed-rule block there is a silent loss: the subscription write never happens and the lapse job
skips paid subscriptions (by card) by design (`STAGE_2_PAID_TIERS_SPEC.md` §7.6), so nothing else ends them.
The Worker verifies the `Stripe-Signature` header, so the IP list is a second gate, not the only
one.

The block below is fenced `text`, not `wirefilter`. `check-corpus.mjs` (§2a) evaluates every
`wirefilter` block and cannot parse an IP list, and this rule is not one of its four.

```text title="Skip WAF for Stripe webhooks (AECI-1339)"
(http.request.uri.path eq "/api/webhooks/stripe" and http.request.method eq "POST" and ip.src in $stripe_webhooks)
```

Components skipped: all remaining custom rules, all remaining custom rules in this phase, all rate
limiting rules, all managed rules, Browser Integrity Check, Security Level. Bot Fight Mode is not
on this zone and Super Bot Fight Mode is not offered in the skip list on the Enterprise zone.

**Demo is behind Cloudflare Access from 2026-10-29 (AECI-1530).** Access is a separate layer from this rule. Demo's Stripe deliveries reach the Worker through the `AECi Demo webhooks (bypass)` app on `/api/webhooks/*` (`access.md`). This rule is unchanged. Staging's endpoint is still refused by Access.

Refresh the IP list when Stripe changes it. Stripe announces changes on the IP page. A delivery
failing with a Cloudflare challenge page in Stripe's **Event deliveries** tab is the symptom.

---

## 2c. Proxy-swarm signature — Security → WAF → Custom rules (AECI-2403)

**State: Log, not enforced.** Added 2026-12-07 through the Rulesets API as rule
`b78345e95fdb4659a0d9811d0c65df9f`, then the last rule in the custom ruleset
`0052017b9bf44ceaad5888bf9d6c3d97`. The Log action (Enterprise) records a match and changes
nothing for the visitor. Chris approved a week of Log first. After that week, the matches are
reviewed on AECI-2403 and the action moves to Managed Challenge only with his approval.

**What it is for.** A residential-proxy swarm crawled the whole site on 2026-11-27, 11-28 and
12-01, with `Sec-GPC` or `DNT` set. It caused the 2026-11-27 D1 overload (AECI-2253). A privacy
row keeps no network or browser facts, so our classifier cannot see the swarm
(`BOT_TRAFFIC_CLASSIFICATION.md` §2.7, ruling AECI-2267). Cloudflare can, so the rule lives here.

**The signature.** The swarm sends browser user agents about two years old over HTTP/1.1, and loads
none of the site's JavaScript. Real browsers send current versions over HTTP/2 or HTTP/3 and load
it. Measured in Cloudflare's `httpRequestsAdaptiveGroups` for `www`, browser user agents only:

| Traffic | HTML | JS | JS per HTML |
| --- | --- | --- | --- |
| Burst 2026-11-27 15:00, HTTP/1.1 + old UA | 1,383 | 0 | 0 |
| Burst 2026-11-27 15:00, HTTP/1.1 + current UA | 854 | 0 | 0 |
| Burst 2026-12-01 01:00, HTTP/1.1 + old UA | 308 | 24 | 0.08 |
| Quiet 12-03 to 12-07, HTTP/1.1 + old UA | 2,250 | 499 | 0.22 |
| Quiet 12-03 to 12-07, HTTP/2 + current UA | 8,580 | 15,234 | 1.8 |

"Old UA" means Chrome or Edge 120–125, or Safari `Version/17.x`.

**The expression:**

```
(http.host eq "www.aecintegrations.com")
and not cf.client.bot
and (http.request.version eq "HTTP/1.1")
and not starts_with(http.request.uri.path, "/api/")
and (http.request.uri.path.extension eq "")
and not (http.user_agent contains "compatible;")
and (http.user_agent matches "(Chrome|Edg)/12[0-5][.]" or http.user_agent matches "Version/17[.][0-9.]+ (Mobile/[0-9A-Z]+ )?Safari/")
```

**Write a literal dot in a regex as `[.]`, never as a backslash escape.** The first version wrote
`\\.` inside the quoted string. Cloudflare stored both backslashes, so the regex looked for a
literal backslash and the rule matched nothing. `[.]` needs no escaping in any layer: the JSON body,
the rules language, or the regex. It was found and fixed on 2026-12-07 with the request tracer
(`POST /accounts/{account_id}/request-tracer/trace`). The tracer reports the expression it
evaluated, so check that it equals the one you just wrote before trusting `matched`. A rule update
takes up to about 30 seconds to reach the tracer. The tracer does not apply its `protocol` field,
so test the HTTP-version clause with a real `curl --http1.1` and `--http2` request and read the
firewall events.

**The Log week starts at 2026-12-07 05:24 UTC.** Events before that come from test versions of
the expression applied while finding the bug above. One of them matched every `www` request. All
were Log, so no visitor saw a change.

**How it is shaped, and why:**

- **`www` only.** Staging and demo sit behind Cloudflare Access.
- **Verified bots are excluded** (`cf.client.bot`), and so is any user agent that declares itself
  with `compatible;`. Search and AI crawlers are the Scraper-UA rule's business, not this one's.
- **Pages only.** No `/api/` path and no file extension. A challenge on an API call or a script
  would break a real visitor's page instead of asking once.
- **HTTP/1.1 is required.** A real person on an old browser normally speaks HTTP/2 or HTTP/3, so
  they do not match. The ones who do are behind a proxy that downgrades the connection. Under
  Managed Challenge they would see one challenge and then pass.

**What it does not catch.** The swarm also sent current browser versions over HTTP/1.1, 854 page
requests in the 11-27 burst. Corporate proxies send the same shape for real people, so a broader
rule is not proposed. The page-view queue (AECI-2260) and the read cuts in epic AECI-2256 carry
that load instead.

**How to watch it.** Count matches in `firewallEventsAdaptiveGroups` filtered on the rule id, or
in the dashboard under **Security → Events**. Before switching it to Managed Challenge, compare the
matches with real-visitor evidence: the same user agent loading the site's JavaScript, or a
`browser_with_human_evidence` row in `page_view_classifications`.

**Turn it off.** Set `enabled: false` on the rule in the dashboard, or delete it. Log changes
nothing for visitors, so there is no rollback risk while it stays in Log.

## 2d. Chrome 158 residential-proxy crawler — Security → WAF → Custom rules (AECI-2533)

**State: Managed Challenge, enforced.** Added 2026-12-14 through the Rulesets API as rule
`959161311a71453fa282dcb198ea5d68`, the last rule in the custom ruleset
`0052017b9bf44ceaad5888bf9d6c3d97` (version 24). Chris approved Managed Challenge straight away,
with no Log week.

**What it is for.** Since 2026-11-30 one browser user agent has crawled the integration pair pages
from hundreds of home networks a day, 600 to 1,400 page views a day. It made 20% of the
classified traffic on 2026-12-13 and fired the PostHog alert `unresolved-client-share` every day
(`docs/runbooks/alerts.md`). Our classifier keeps it Unresolved under the 2026-11-07 ruling
(`BOT_TRAFFIC_CLASSIFICATION.md` §2.13), so the edge is where it can be stopped. Bot Management is
not licensed, so there is no bot score or TLS fingerprint to use.

**The signature.** The crawler sends this exact user agent over HTTP/2, asks for pages with no
referrer, and loads almost none of the site's JavaScript. Real people on the same user agent,
the operator included, speak HTTP/3 and load it. Measured in Cloudflare's
`httpRequestsAdaptiveGroups` for `www`, 2026-12-07 to 12-13, this user agent only:

| Protocol | HTML | JS | JS per HTML |
| --- | --- | --- | --- |
| HTTP/2 | 7,858 | 449 | 0.06 |
| HTTP/3 | 26 | 1,982 | 76 |

In D1 over the same week, the hash's 5,125 Unresolved rows were all HTTP/2 arrivals with no
referrer. Its 16 `browser_with_human_evidence` rows were all HTTP/2 or HTTP/3 in-app (`spa`)
views, which the rule does not reach. No human-evidence row matched the rule's shape.

**The expression:**

```
(http.host eq "www.aecintegrations.com")
and not cf.client.bot
and (http.user_agent eq "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36")
and (http.request.version eq "HTTP/2")
and (http.referer eq "")
and not starts_with(http.request.uri.path, "/api/")
and (http.request.uri.path.extension eq "")
```

**Checked on 2026-12-14** with real requests to a pair page. The matching request got `403` with
`cf-mitigated: challenge`. The same request with a referrer, over HTTP/1.1, with Chrome 157, and
for `/robots.txt` each got `200`.

**How it is shaped, and why:**

- **The exact user agent, `eq`, no regex.** Any other browser version is untouched.
- **HTTP/2 and a blank referrer are both required.** A real visitor who arrives from a search
  result or a link carries a referrer, and a returning Chrome visitor normally speaks HTTP/3.
- **Pages only.** No `/api/` path and no file extension, as in §2c.
- **Who can still match.** A real person on this exact browser who opens a pair link from an
  email or a bookmark, on a first visit over HTTP/2. They see one challenge and then pass.

**What it does not catch.** The crawler can change its user agent in one line. If the alert
returns with a new hash of the same shape, swap the user agent in this rule. Do not widen it to
every HTTP/2 blank-referrer arrival: real first visits look the same.

**How to watch it.** Count matches in `firewallEventsAdaptiveGroups` filtered on the rule id. The
alert `unresolved-client-share` should drop below 5% for the `identities` list from the first full
UTC day after the rule, 2026-12-15. A rising solve rate for this rule in **Security → Events**
would mean real people are matching it.

**Turn it off.** Set `enabled: false` on the rule in the dashboard, or delete it.

### 2e. Markdown copies and the two challenge rules (AECI-1433) — operator step owed

Rules 2c and 2d match `http.request.uri.path.extension eq ""`, so they reach page paths only. Since AECI-1433 every public page has a Markdown copy at `/x.md` with the same content. A client those rules challenge on `/x` reaches `/x.md` unchallenged. The `Accept: text/markdown` form stays on the extensionless path, so the rules still reach it.

The fix is one clause in each rule's expression. Replace `(http.request.uri.path.extension eq "")` with `(http.request.uri.path.extension in {"" "md"})`. Check it afterwards with the request tracer, as in 2c and 2d. It is a dashboard change on the zone, so it is not in the AECI-1433 diff.

## 3. What these rules intentionally do NOT cover

| Spec §15.1 item                                                                                           | Status here                                                                                       | Where it actually lives                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/requests/*` 5/IP/**hr**                                                                             | ⚠️ approximated as 5/IP/**min** (Rule A) — and **permanently**, by data shape rather than by plan | Pro caps the window at 1 min. AECI-773 did **not** close this one and closed it as a question: `vendor_requests` stores no client IP, and adding one to drive a rate-limit counter would put a new personal identifier inside the `AUTH_AND_RLS.md` §8 erasure boundary. The only key we hold is a caller-supplied email, which an adversary rotates for free. Rule A's 5/min with a **1 h block** is stronger in practice than 5/hr would be. See §6.2 |
| _(not in the spec)_ `/api/subscribe` + `/api/feedback`                                                    | ✅ **added** to Rule A (AECI-659)                                                                 | 5/IP/min, shared with the `/api/requests/*` counter — §1 Rule A. Beyond the four §15.1 bullets: the spec predates the lead-capture endpoints moving into the API Worker (AECI-257) and their Resend sends (AECI-327).                                                                                                                                                                                                                                   |
| `/api/reviews` 3/**user**/hr                                                                              | ✅ **delivered** — literally, since AECI-773                                                      | Not here: Rule B is unchanged and stays the per-IP edge burst brake. The spec's actual sentence is honoured in the Worker — `rateLimit('write')` gives the per-**user** half (Enterprise-only on WAF) and a database `count()` over `reviews` gives the per-**hour** half (which the native binding also cannot do — its window enum is 10 or 60 s). §6.2, ADR 0026                                                                                           |
| magic-link 5/**email**/hr                                                                                 | ❌ not in CF                                                                                      | **Supabase → Authentication → Rate Limits** — the request goes browser→Supabase and never reaches Cloudflare (owner-managed, out of scope for AECI-242)                                                                                                                                                                                                                                                                                                 |
| block known scraper UAs                                                                                   | ✅ §2 custom rule                                                                                 | this runbook                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| _(not in the spec)_ secret-file and framework scanners                                                    | ✅ two §2a custom rules, applied 2026-10-05 (AECI-1138)                                           | Path-only Block. The two pre-existing Block rules cover part of it. §2a closes the gaps: 93.7% of the 2026-09 scanner's logged 404s                                                                                                                                                                                                                                                                                                                     |
| the vendor portal's own paths                                                                             | ✅ clear (was broken by a MANAGED rule)                                                           | §3a below — a managed rule 403'd every path containing `/vendor/` zone-wide; **resolved 2026-08-26**, kept as the detection recipe                                                                                                                                                                                                                                                                                                                      |
| _(not in the spec)_ AI crawlers + agent fetchers                                                          | ⚠️ governed **elsewhere**                                                                         | §3b below — zone-level bot settings, dashboard-only, unreachable from any rule here. AECI-800                                                                                                                                                                                                                                                                                                                                                           |
| _(not in the spec)_ the vendor-portal writes, the two token-presenting paths, the account/identity writes | ✅ **covered in the Worker** (AECI-773)                                                           | Not coverable here at all: both Pro slots are spent and there is no third. §6                                                                                                                                                                                                                                                                                                                                                                           |

---

## 3a. Managed-rule collision — every path containing `/vendor/` was 403'd

**Status: RESOLVED 2026-08-26. Re-verified 2026-09-03 — does not reproduce.** It was
never one of our rules. Kept in full as the **detection + fix recipe**, because the
rule belongs to a Cloudflare-managed ruleset we do not version and it can re-fire on
a ruleset update.

Re-verification, 2026-09-03 (same curl method, `www`):

```bash
/vendor            → 404    /vendor/x/overview → 404    /vendors/autodesk → 200
/api/vendor/me     → 404    /foo/vendor/bar    → 404   ← the substring control
```

No "Attention Required" 403 page on any of them. A skip rule was evidently added, or
the managed rule retuned, after the original finding. (At the time of that check `/vendor`
itself 404'd on `www` because the portal code had not merged to `main`. **The Stage 2 merge
landed 2026-09-03**, so once a prod promote carries it, `/vendor` resolves — a 403 there is
the WAF again, and a 404 is a real routing bug rather than the dark launch.)

**If it recurs, everything below is the original finding — treat it as the runbook.**

---

Originally verified 2026-08-26 (morning) by curl: any request whose path contains the literal
`/vendor/` gets the Cloudflare "Attention Required / Sorry, you have been blocked"
403 page on **every** host in the zone probed at the time — `www`, `staging`, `demo`, and
the since-retired `stage2`. It is
case-sensitive (`/api/VENDOR/seats` passes) and substring-based (`/apix/vendor/x`
and `/foo/vendor/bar` are blocked too). `/vendor` with no trailing segment is fine,
and `/vendors/<slug>` is fine.

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://www.aecintegrations.com/vendor           # 404 — fine
curl -s -o /dev/null -w '%{http_code}\n' https://www.aecintegrations.com/vendor/x/overview # 403 — blocked
curl -s -o /dev/null -w '%{http_code}\n' https://www.aecintegrations.com/vendors/autodesk  # 200 — fine
```

Almost certainly a **Cloudflare Managed Ruleset** rule (the Composer/PHPUnit
`vendor/` directory-traversal / RCE family), not a custom rule of ours — §1 and §2
above are host-scoped to staging/demo and target `/products` and `/vendors`. The
read-only CF API token in this repo can read neither the managed rulesets nor
`firewallEventsAdaptive`, so the rule ID has to come from the dashboard:
**Security → Events**, filter `Action = Block` and path contains `/vendor/`.

**Blast radius, in the order it was discovered:**

1. **Every browser-side `/api/vendor/*` call.** Seats, the
   `GET /api/vendor/updates` live-sync poll, notifications, integrations,
   data-objects, and every profile / product / attestation write. The portal
   _looked_ alive because `/vendor` SSRs through `vendorMeResolver` →
   the `env.API` **service binding**, which never crosses the edge. First visible
   symptom is "Could not load the seat list"; the store's `catch` swallows the
   status, so nothing is logged.
2. **The portal page loads themselves**, since the AECI-522 §6.2 routing change
   moved the surface to `/vendor/:vendorSlug/<section>`
   (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.2). Bare `/vendor` 302'd straight into a
   403'd path, so the portal was unreachable on the zone — not merely degraded.

**Why CI never caught it:** e2e runs against `localhost` (and, when this was written, `workers.dev` preview
URLs, since retired, AECI-1268), which are outside the zone and carry no zone WAF.

**Fix (dashboard access required) — if it recurs:** add a WAF **skip / exception**
for that managed rule scoped to the portal's own paths —

```
starts_with(http.request.uri.path, "/api/vendor/")
  or starts_with(http.request.uri.path, "/vendor/")
```

Scope the exception to that one managed rule, not to the whole ruleset. Re-verify
with the three curls above (expect `404 / 200-or-303 / 200`).

---

## 3b. Zone-level bot settings — dashboard-only, and **not** covered by anything above (AECI-800)

> **As-built (2026-10-04, AECI-1161).** The zone is on The WBS Project's Enterprise plan, and this section describes the Pro-era setup that was copied across. The settings were compared item by item on 2026-09-30 and match the old zone, except two that cannot be saved on a Pending zone and are cutover steps: **continuous script monitoring** goes on, and **Bot Preference Sync** goes off (on, it rewrites our `robots.txt`). "Bot Fight Mode is absent" and the Pro-only remarks below describe the old zone. Enterprise zones may expose more bot features, so check the dashboard before relying on those remarks. The comparison table is in `scripts/ops/2026-09-wbs-account-move/README.md`.

> **Bot Management is not licensed (ruled 2026-10-21, AECI-1300).** Cloudflare scored the zone from **2026-10-12**, but we do not pay for Bot Management and will not for now. Chris met Cloudflare on 2026-10-19. Adding it needs a paid Enterprise plan with Bot Management on top, and that is out of our price range. The zone's current Enterprise plan comes free through the Cloudflare for Startups program, which WBS has held for about four years. **Build as if we have no Bot Management.** Do not read `page_views.cf_bot_score` as a signal. The Logpush jobs leave out `BotScore` and the other Bot-Management-only fields (ADR 0045). Cloudflare's verified-bot fields are allowed: `cf_verified_bot_category` is filled without Bot Management, and the traffic classifier already reads it. Every stored score since 2026-10-12 is a constant 99 (AECI-1298). Our own bot detection stays the only classifier. Vendor-maintained verdicts (Turnstile, AECI-1457; Monocle, AECI-1459) become inputs to it. _As built 2026-10-28 (AECI-1457, ADR 0049):_ Turnstile capture is built. It runs on staging and demo, both behind Access, and production has no site key until AECI-1458 (AECI-1529). Invisible mode, non-blocking, so it is not a §3b bot setting and changes no blocking policy (`ADMIN_PANEL_SPEC.md` §13 D19(g)). The verdict lands in `page_views.turnstile_verdict` (`DATABASE_SCHEMA.md` §9.1). The classifier does not read it yet. _As built 2026-11-02 (AECI-1581):_ production carries a site key, and the check skips EU, EEA, UK and Swiss visitors until AECI-1458. Revisit when the budget allows (epic AECI-1299).

> _External account state — re-verify on audit; settings last checked 2026-09-09, crawler traffic last read 2026-09-17 (AECI-815), Bot Management ruled not licensed 2026-10-21 (AECI-1300)._
> Nothing in this repo reads, writes, or tests these. No CI check catches them when
> they drift. They are the reason §2 is **not** the whole bot story.

Everything in §1–§3a lives in the Ruleset Engine and is reproducible from this doc via
the Rulesets API. The settings below do not. They live only in
**Security → Settings**, filtered to **Bot traffic**, and they run in a **separate
evaluation pipeline** — so a WAF custom rule with `Skip`, `Bypass`, or `Allow` cannot
exempt most of them.

**AECI-800 is the worked example.** AI crawlers and real agent fetches were getting `403`
on `/` and `/products/:slug` while Googlebot and browsers got `200`. Every hypothesis
that pointed at §2 was wrong — that rule is a _Managed Challenge_ scoped to `/products`
and `/vendors`, and its event count was **0**. The block was `Block AI bots`, a
dashboard toggle no file in this repo mentions.

### The controls, and which ones a rule can reach

| Control                                                   | Where                             | Reachable by a `Skip` custom rule?                              |
| --------------------------------------------------------- | --------------------------------- | --------------------------------------------------------------- |
| **Bot Fight Mode**                                        | Not present on this zone          | **No.** Runs outside the Ruleset Engine                         |
| **Super Bot Fight Mode** (SBFM)                           | Security → Settings → Bot traffic | **Yes** — `Skip` → _All Super Bot Fight Mode rules_             |
| **Configure AI bot policies** (Search / Agent / Training) | Security → Settings → Bot traffic | **No**                                                          |
| **Block AI bots** _(deprecates 2026-09-15)_               | Security → Settings → Bot traffic | **No**                                                          |
| **AI Crawl Control** (per-crawler allow/block)            | AI Crawl Control → Crawlers       | Indirectly — it _writes_ a custom rule named `AI Crawl Control` |

Two consequences worth internalising:

- **Bot Fight Mode is a Free-plan feature and is absent here.** The old zone was on Pro,
  which shows Super Bot Fight Mode instead. The Enterprise zone has not been re-checked
  for it. Do not go looking for a BFM toggle.
- **The `AI Crawl Control` custom rule is generated.** It appears on the Custom rules
  screen alongside our four hand-written rules. Edit it from the AI Crawl Control
  dashboard, never directly — direct edits are not reflected back, so the two views
  drift apart silently. Hand-added clauses _do_ survive a later dashboard update.

### Recorded state (2026-09-09, after the AECI-800 fix)

| Setting                           | State             | Note                                                     |
| --------------------------------- | ----------------- | -------------------------------------------------------- |
| Bot Fight Mode                    | Not present       | Old zone, Pro plan                                       |
| AI bot policies → Search          | Allow             | Search indexing is distribution for a directory          |
| AI bot policies → Agent           | Allow             | ChatGPT browsing, Claude fetch, Perplexity               |
| AI bot policies → Training        | Allow             | Decided explicitly, not defaulted                        |
| **Block AI bots**                 | **Do not block**  | Was `Block on all pages`. **This was the AECI-800 403.** |
| Block AI bots → mixed-purpose     | Continue to allow | Was defaulted to _block on Sept 15_                      |
| AI Labyrinth                      | Off               | Would feed generated content to crawlers                 |
| Block training in `robots.txt`    | Off               |                                                          |
| SBFM → Definitely automated       | **Allow**         | Must stay Allow — see the CI hazard below                |
| SBFM → Verified bots              | Allow             | GPTBot / ClaudeBot are verified bots                     |
| SBFM → Static resource protection | Off               |                                                          |
| SBFM → JavaScript Detections      | On                | The Lighthouse Best-Practices cost — see below           |
| SBFM → Optimize for WordPress     | Off               | We run no WordPress                                      |

### Three traps

**1. SBFM had no path scoping on the old Pro zone, and our CI probes are `curl`.** Not
re-checked on the Enterprise zone, so assume it still holds. Setting
**Definitely automated traffic** to _Block_ or _Managed Challenge_ applies domain-wide.
`scripts/smoke-test.sh` and the `/api/health` + `/api/version` probes all run `curl` from
GitHub Actions and score as definitely automated. §2 deliberately excludes those paths.
SBFM would not. Since AECI-840 the promote workflows also curl `/products` and three
taxonomy hubs from a runner (`scripts/check-ssr-listings.sh`, browser UA). A challenge
there fails every promote, so the `Skip` rule must cover those paths too. A trial on
2026-11-18 got 45 of 45 `200`s from a runner on staging, demo and production. If you ever need to tighten it, add the `Skip` → _All Super Bot Fight
Mode rules_ custom rule for those paths **first**.

**2. JavaScript Detections is currently pure cost.** Every SBFM action is set to _Allow_,
so SBFM blocks and challenges nothing. JavaScript Detections still injects the
`/cdn-cgi/challenge-platform` script on every page, which is the known cause of our
depressed Lighthouse Best-Practices score. The bot score is **Enterprise-only in custom
rules**, so nothing on the old Pro zone consumed it. The zone is now Enterprise, but Bot
Management is not licensed (above). `page_views` stores a `cf_bot_score`, and nothing may
act on it. Tracked separately.

**3. `Block AI bots` disappears on 2026-09-15.** Its job moves to the Training preset in
`Configure AI bot policies`. Until then the two overlap, and **the legacy toggle wins** —
which is exactly how AECI-800 happened, with Training set to _Allow_ and the legacy
toggle set to _Block on all pages_. After the deprecation date, express the policy in one
place only.

### Verifying a change to any of the above

`curl -I` sends **HEAD**, and `handleSsr` gates its cache branch on
`request.method === 'GET'`. A HEAD therefore takes the non-cacheable branch and returns
`private, no-store` with no `Cache-Tag`, `Vary` or `Link` — **on every route that renders a
`200`, always**. The one exception is a HEAD that 404s on a public path: the
non-cacheable branch still sends that 404 through `withCacheHeaders`, so it carries
`Cache-Tag: route:404`. A 404 on a never-cacheable path (`/admin`, `/vendor`,
`/account` and the rest of `isNeverCacheablePath`, AECI-1442) stays `private, no-store`
with no `Cache-Tag`. Since AECI-1478 every one of these still carries the CSP,
`Referrer-Policy` and `Permissions-Policy` (`CACHE_STRATEGY.md` §7), so a missing CSP on a
HEAD is now a real defect.
Either way it is a measurement artifact, not a defect, and it cost real time during
AECI-800. Use `-D - -o /dev/null` to inspect headers on a genuine GET.

```bash
UA="Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0 Safari/537.36"
for ua in "$UA" "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)" "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.1; +https://openai.com/gptbot" "Mozilla/5.0 (compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)" "Mozilla/5.0 (compatible; ClaudeBot/1.0; +claudebot@anthropic.com)"; do
for path in / /products/connecteam; do
printf '%-22s %-42s ' "$path" "$(printf '%s' "$ua" | cut -c1-40)"
curl -s -o /dev/null -w '%{http_code}\n' -A "$ua" "https://www.aecintegrations.com$path"
done
done
```

All ten rows must read `200`. A `403` on the AI-crawler rows means a bot setting above
has drifted, **not** that §2 changed — §2 cannot produce a `403` on `/`, and on
`/products` it produces a _challenge_, which is what the `curl`-default-UA row below
correctly still shows.

```bash
for path in / /products/connecteam /api/health /api/version; do
printf '%-24s ' "$path"
curl -s -o /dev/null -w '%{http_code}\n' "https://www.aecintegrations.com$path"
done
```

Expected: `200 / 403 / 200 / 200`. The `403` is §2 working as designed — `curl` is in its
UA list and `/products` is in its path list. Do not "fix" it.

**The evidence surface is AI Crawl Control, not user-agent spoofing.** Spoofed AI-crawler
UAs prove nothing on their own: a `403` may be correct anti-spoofing, and a `200` does not
prove the real crawler from its real IP range gets through. **AI Crawl Control → Security**
reports allowed and unsuccessful counts per crawler over real traffic. That screen was
called **Crawlers** until September 2026; the old `/ai-crawl-control/crawlers` URL now 404s,
and the zone path is `/ai/security`. **AI Crawl Control → Metrics** holds the status-code
distribution, which is what separates a block from a 404. Two limits on our plan:
the window maxes out at **7 days**, and detection is by **user-agent string only** (Bot
Management detection IDs are a plan upgrade). Treat the counts as directional.

`Unsuccessful` is **not** a synonym for "we blocked it" — it bundles our blocks with 404s,
5xx and timeouts. Read it against a control: the search crawlers' steady ~3% is ordinary
404 noise, so a category sitting far below that is the signal.

#### Baseline — the AECI-800 before-state (7 days to 2026-09-09, `Block AI bots` still on)

Keep this as the comparison point. The category split is the whole story:

| Category              | Allowed | Unsuccessful | Success |
| --------------------- | ------- | ------------ | ------- |
| Search Engine Crawler | 4,699   | 172          | **96%** |
| AI Crawler            | 70      | 322          | **18%** |

Per-crawler extremes: Applebot 2,830 allowed / **0** unsuccessful; Googlebot 2,260 / 68;
GPTBot 43 / 98; ClaudeBot 13 / 44; CCBot 2 / 47; **Meta-ExternalAgent 0 bytes across 56
requests**. Every row Cloudflare labels `AI Crawler` was crushed and no row labelled
`Search Engine Crawler` was — the blocked setting's own category boundary, visible in real
traffic. That is what settles it; the spoofed-UA table never could.

**PerplexityBot was the one row the category did not explain** (labelled `AI Search`, yet
3 allowed / 126 unsuccessful, while Applebot carries the same label at 100%). The
after-state below settles the practical question: it recovered with the same toggle. So
`Block AI bots` was catching it too. _Why_ it fell inside that toggle's reach is still
unread, and no longer matters while the toggle is off.

#### After-state — AECI-815 (7 days to 2026-09-17, read 2026-09-17)

The window opens about 2026-09-10, two days after the fix, so it holds no pre-fix traffic.
Counts are as the dashboard rounds them.

| Category                     | Allowed | Unsuccessful | Success | Baseline |
| ---------------------------- | ------- | ------------ | ------- | -------- |
| Search Engine Crawler        | 6,878   | 407          | **94%** | 96%      |
| AI Crawler                   | 97,585  | 14,806       | **87%** | 18%      |
| AI Crawler, excluding GPTBot | 93,855  | 656          | **99%** | —        |
| AI Search                    | 27,972  | 703          | **98%** | —        |
| AI Assistant                 | 313     | 435          | **42%** | —        |

| Crawler               | Category              | Allowed | Unsuccessful | Baseline              |
| --------------------- | --------------------- | ------- | ------------ | --------------------- |
| Meta-ExternalAgent    | AI Crawler            | 79,600  | 69           | 0 bytes / 56 requests |
| Applebot              | AI Search             | 23,850  | 85           | 2,830 / 0             |
| PetalBot              | AI Crawler            | 5,780   | 9            | —                     |
| ClaudeBot             | AI Crawler            | 4,380   | 124          | 13 / 44               |
| Amazonbot             | AI Crawler            | 4,010   | 86           | —                     |
| GPTBot                | AI Crawler            | 3,730   | **14,150**   | 43 / 98               |
| BingBot               | Search Engine Crawler | 3,420   | 156          | —                     |
| PerplexityBot         | AI Search             | 3,210   | 101          | 3 / 126               |
| Googlebot             | Search Engine Crawler | 3,080   | 187          | 2,260 / 68            |
| OAI-SearchBot         | AI Search             | 898     | 424          | —                     |
| ChatGPT-User          | AI Assistant          | 280     | 174          | —                     |
| Baidu                 | Search Engine Crawler | 378     | 64           | —                     |
| Claude-User           | AI Crawler            | 39      | 217          | 9 / 29                |
| Perplexity-User       | AI Assistant          | 21      | 124          | —                     |
| CCBot                 | AI Crawler            | 16      | 36           | 2 / 47                |
| Bytespider            | AI Crawler            | 16      | 62           | —                     |
| Claude-SearchBot      | AI Search             | 14      | 93           | —                     |
| Google-CloudVertexBot | AI Crawler            | 14      | 53           | —                     |
| DuckAssistBot         | AI Assistant          | 6       | 70           | —                     |
| MistralAI-User        | AI Assistant          | 6       | 67           | —                     |

Status codes across all AI-crawler traffic in the same window:

| Class | Requests | Breakdown                                        |
| ----- | -------- | ------------------------------------------------ |
| 2xx   | 130,460  | all `200`                                        |
| 3xx   | 2,290    | `301` 664, `302` 100, `303` 1,520                |
| 4xx   | 16,350   | **`404` 15,140**, `403` 1,190, `499` 22, `401` 4 |
| 5xx   | 2        | `530` 2                                          |

**The fix holds in real traffic.** Crawler volume rose about tenfold and the AI Crawler
category went from 18% to 87%. Every row the baseline named as crushed now gets through.

**GPTBot's unsuccessful count is 404s, not blocks.** It carries 14,150 of the 16,350
failures. Only 1,190 requests in the whole window were `403`, so at least ~12,900 of
GPTBot's are `404`. Which paths it is missing was not read. That is a site question,
not a bot-settings question.

**The low-volume fetchers still fail more than they succeed.** Claude-User, Perplexity-User,
Claude-SearchBot, DuckAssistBot and MistralAI-User all sit under 20%. Together they have
657 unsuccessful requests. Those could be `403`s or `404`s, and which it is was not read. Their traffic is on-demand user fetches, which often chase stale or guessed
URLs.

**The WAF blocks in the same period are not crawlers.** Security → Analytics → Events for
the last 24 hours showed 1.24k custom-rule blocks. The top paths were `.env` and
`web.config` probes, the top user agents were generic Chrome strings and `UnifiedPaths/1.0`,
and 239 of the 1.27k events landed on `staging.`, which is behind Access anyway.

**Pay Per Crawl is off.** The per-crawler control is a plain `Block Crawler` toggle; when
Pay Per Crawl is enabled that column offers Charge / Allow / Block instead. Inferred from
the absent control, not read from a status field. The switch itself is in **account**
settings, not on this zone screen.

---

## 4. Verification

The rules are live on all four app hosts (verified 2026-09-03 — see
[Deployed state](#deployed-state)); re-run these checks any time after a change. Against **staging** (behind [Cloudflare Access](./access.md)),
send the service-token headers on every request:

```
-H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
-H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET"
```

Checks (confirm rule attribution in **Security → Events** after each):

1. **Legit flows are not throttled.** One normal `POST /api/reviews` and one
   `POST /api/requests/claim` from your IP → succeed, no Block. Paginate
   `GET /products?page=1..N` and `GET /api/products` with a **normal browser UA**
   → never challenged.
2. **Rate limit fires.** Loop the same write >5× within one minute from one IP →
   the 6th is Blocked (HTTP 429 / challenge interstitial). Confirm the event is
   attributed to Rule A or B.
3. **Scraper rule fires only on tool UAs.** `GET /products` with
   `-A "python-requests/2.31"` → Managed Challenge; the same path with a real
   browser UA → passes. (Verified bots like Googlebot pass via `cf.client.bot`;
   validate that from real Search-Console traffic rather than spoofing.)
4. **Exclusions hold.** `POST /api/webhooks/linear` and `POST /api/page-views` are
   never rate-limited; Linear deliveries continue (watch the
   `aeci.webhooks.linear.receipt` metric). Re-run `scripts/smoke-test.sh` and the
   health/version probes against staging → all green (their paths aren't in any
   rule).
5. **Host-scoping holds on every app host.** Run the scraper probe across all four
   hosts and expect `403` (challenged) / `200` (browser) on each:

   ```bash
   node scripts/ops/2026-09-waf-host-scope/verify.mjs
   ```

   This is check 3 above, automated across the host set — it is the check that found
   AECI-659, so a before/after pair is directly comparable. It is read-only and sends
   no email. `staging.` needs `CF_ACCESS_CLIENT_ID` + `CF_ACCESS_CLIENT_SECRET` or it
   is skipped. A host reading `200 / 200` is **not covered** by the scraper rule.

6. **Scanner probe block holds, and blocks nothing real (§2a).** `GET /terraform.tfstate`,
   `/firebase-adminsdk.json`, `/backup.sql.gz`, `/.vite/manifest.json` and `/api/config`
   → **403** on every app host.
   `/robots.txt`, `/sitemap.xml` and a live product page → **200**. The exact commands and the
   Security Events filter are in
   [`scripts/ops/2026-09-waf-secret-file-block/README.md`](../scripts/ops/2026-09-waf-secret-file-block/README.md) §3.
   Re-run its `check-corpus.mjs` after any bulk catalog import.

Repeat the legit-flow + exclusion spot-checks on **production** (`www.`) after any
rule change.

> **Never trip a rate limit against production.** Six trips block your IP from those
> endpoints for an hour, and on production `/api/subscribe` sends real mail. Test the
> rate limit on **staging** (check 2). If you genuinely must probe production, POST an
> invalid body (`-d '{}'`): Zod rejects at validation before any write or send, so
> requests 1–5 return `400` and only the 6th returns `429`.

---

## 5. Observability

- **CF Security Events (free on Pro, and on the WBS Enterprise zone):** every Block / Managed Challenge appears in
  **Security → Events**, filterable by rule, action, host, and IP. This is the
  operator surface for live triage — the per-IP / per-request detail the metrics plane does
  **not** carry. That is true of PostHog: the
  aggregation below is a count per mitigation group, not per request.
- **The metrics plane (AECI-262):** a scheduled **CF GraphQL Analytics → `submitCount`** shim
  surfaces the same events as a metric so they sit alongside the `aeci.*` catalog
  and can drive an alert (Enterprise Logpush — the "push" alternative — was not on
  our Pro plan, so we poll. Since 2026-10-22, ADR 0045 sends `firewall_events` to R2 by Logpush
  as a permanent store, created by AECI-1447 on 2026-10-22. **The poll stays on purpose.** The Logpush copy is a
  store with no reader and no alert, so the poll remains the only alerting path until a reader
  exists). The API Worker's hourly cron
  (`apps/api/src/scheduled.ts` `runWafMetricsJob`, the `'0 * * * *'` trigger) reads
  the **previous clock hour** of the zone's `firewallEventsAdaptiveGroups` over the
  GraphQL Analytics API (`packages/shared/src/cloudflare-analytics.ts`) and emits:
  - **`aeci.waf.ratelimit.blocked`** (count) — one point per mitigation group,
    tagged `rule` (the rule id), `action` (`block` / `managed_challenge` / …),
    `host`, and `source` (`ratelimit` / `firewallcustom`). The value is the event
    count, so query with `sum:` (`sum:aeci.waf.ratelimit.blocked{}.as_count()`).
    Non-mitigation actions (`allow` / `log` / `skip`) are dropped.
  - **`aeci.waf.poll`** (count) — a per-run heartbeat, `outcome:ok|failed|skipped_no_creds`;
    the always-emitted `outcome:ok` series is the cron-liveness signal.

  The live alert is the PostHog alert **AECi — WAF rate-limit / challenge spike**
  (`observability/posthog/alerts.json`, >2,000/1 h — the retired Datadog monitor's
  500/15 m rescaled for the hourly window), which fires on a
  sustained spike. Under ADR 0024 it ports to a PostHog alert at **hourly** cadence
  (`POSTHOG_MIGRATION_SPEC.md` §5) — a real, accepted loss of detection speed on this
  signal. Its liveness half is different: `aeci.waf.poll`'s no-data monitor has no PostHog
  equivalent and moves to the AECI-647 external CI liveness sweep. **Both metrics are
  vendor-independent** — `CF_ZONE_ID` / `CF_ANALYTICS_API_TOKEN` and the poll itself are
  untouched by the migration. See `docs/OBSERVABILITY.md` for the catalog + alert and
  `docs/runbooks/alerts.md` for triage.

  **Token:** the poll needs `CF_ANALYTICS_API_TOKEN` — a Cloudflare token scoped to
  **`Zone Analytics: Read`** on `aecintegrations.com` (a narrow, read-only scope,
  distinct from the retired `Zone.Cache Purge` purge token, so it is its own secret). Since
  2026-12-04 it also carries **`Account Analytics: Read`** for the weekly D1 query-cost report
  (AECI-2264). On the Postgres flip branch (draft, AECI-2635) that report is replaced by a
  `pg_stat_statements` watch, which needs no Cloudflare analytics scope. It reuses the
  existing `CF_ZONE_ID` — which, until 2026-08-12, was a **manual** `wrangler secret
put` that had never been placed on any API Worker, so the poll no-op'd even after
  `CF_ANALYTICS_API_TOKEN` was provisioned. `CF_ZONE_ID` is now CI-pushed by all three
  deploy/promote workflows; since WC-10 retired `CF_PURGE_API_TOKEN`, this poll is the
  only thing that still reads it. Because the analytics token is zone-scoped and the zone is
  shared across envs, it is a **single un-suffixed GitHub secret** (like
  `SUPABASE_ANON_KEY` / `ALGOLIA_APP_ID`): `gh secret set CF_ANALYTICS_API_TOKEN`.
  CI then pushes it to each env's Worker (`deploy.yml` → staging, `promote-to-demo.yml`
  → demo, `promote-to-prod.yml` → production — graceful warn-skip, no hard gate).
  Absent → the poll logs `outcome:skipped_no_creds` and no-ops (fail-safe).
  Scope the token to **The WBS Project** account or the zone itself. The old "AEC Integrations"
  account has held no zones since the 2026-10-04 move, so a token scoped to it fails every poll.
  Rotation steps: `docs/runbooks/alerts.md` ("WAF rate-limit / challenge spike", first check 3).

  **Per-env host scoping.** All app envs share the one `aecintegrations.com` zone,
  so each env's poll filters `firewallEventsAdaptiveGroups` to its **own** host
  (derived from `PUBLIC_SITE_URL`) to avoid counting the same zone-wide events under
  each `env:` tag. The production Worker ships
  `PUBLIC_SITE_URL=https://www.aecintegrations.com` (`apps/api/wrangler.jsonc`), so the
  production poll queries the **`www.`** host.

  **This metric cannot distinguish "no attacks" from "no rules" — and that is how
  AECI-659 hid.** From the apex cutover until 2026-09 the §1/§2 rules were host-scoped
  to `staging.` + `demo.` only, so `www.` generated zero mitigation events and the
  production series read ~0 while production was in fact entirely unprotected. Since the
  host-set extension (2026-09) the production poll reports real mitigations for `www.`.
  If it ever returns to a flat ~0, **re-run
  `scripts/ops/2026-09-waf-prod-host-removal/verify.mjs` (the current three-host probe)
  before concluding the zone is quiet** —
  a `200 / 200` row means the rules stopped covering the host, not that the attacks
  stopped.

  Once the AECI-807 narrowing is applied, every host in the rules is also counted by some
  env's poll, because each env filters on its own `PUBLIC_SITE_URL`. That was **not** true
  until 2026-09: `prod.aecintegrations.com` was covered by the rules and pointed at by no
  env, so its mitigations were visible in **Security → Events** only. AECI-807 retires the
  host and drops it from the expressions, which closes the gap. Re-opening it is the cost of
  adding a host to a rule without adding a poll — check both when you widen a host set.

---

## 6. The in-Worker limiter (AECI-773 / ADR 0026)

Everything above is the **zone**. This section is the **Worker**. It was added because
the zone structurally cannot cover what Stage 2.1 needed: both Pro rate-limit slots are
spent with no third available, and Pro counts by client IP only, so no rule here can
express `STAGE_1_SPEC.md` §15.1's "per authenticated user" at any price below Enterprise.

**You do not edit the zone to change any of this.** It lives in
`apps/api/src/rate-limit-middleware.ts` and ships through a normal deploy. Conversely,
nothing in §6 mitigates at the edge — a Worker invocation is already paid for by the time
it runs, which is why §1's rules stay exactly as they are.

### 6.1 The two buckets

Cloudflare's native `ratelimits` binding (GA 2025-09-19). No rule cap, no KV, no Durable
Object, no migration, and **no provisioning**: `namespace_id` is an integer you choose and
there is no `wrangler ratelimit create`.

| Bucket  | Binding            | Window        | Keyed by                                         |
| ------- | ------------------ | ------------- | ------------------------------------------------ |
| `token` | `TOKEN_RATE_LIMIT` | **10 / 10 s** | client IP (`cf-connecting-ip`)                   |
| `write` | `WRITE_RATE_LIMIT` | **30 / 60 s** | authenticated user — vendor on the shared mailer |

Four properties to hold on to before changing anything:

- **`simple.period` is a strict enum of 10 or 60 seconds.** These are burst caps. They do
  not and cannot implement an hourly cap, exactly like the WAF rules above. Hourly and
  daily intent is a **database count** over a table we already have — `INVITE_DAILY_LIMIT`
  (10 per vendor per rolling 24 h) and the AECI-773 review cap (3 per user per rolling
  hour). §6.2 marks which is which.
- **Counters are per Cloudflare colo** and eventually consistent; Cloudflare documents the
  API as permissive and explicitly not an accounting system. A distributed attacker gets
  `limit × colos`. That is acceptable only because §1 exists — the WAF is the volumetric
  answer and this is a per-actor brake. Two requests from one IP through different colos
  not sharing a counter is expected behaviour, not a bug.
- **A database-level cap is not always a count.** ADR 0026 §"Why D1 counts" says of the two caps it
  shipped that they need "no new table, no new index, no migration", and that is still true of
  those two. It is a description of the invite and review **counts**, not a standing prohibition:
  the AECI-927 re-send cooldown is a per-row timestamp comparison, which is a third mechanism and
  did take two additive columns (migration `0035`). What it bought is the only exact `Retry-After`
  on the surface — a count over a rolling window cannot produce one without a second aggregate,
  while a column on the row you already read is free.
- **The binding is not inherited across wrangler environments.** Each bucket is declared
  **four** times in `apps/api/wrangler.jsonc` (base + staging + demo +
  production; the `preview` block was removed 2026-10-10, AECI-1268), each with its own `namespace_id` because counters are shared _account-wide_
  by namespace and the sibling `aec-integrations-review` app already ships this binding on
  the same account. A missing block is bound on zero Workers, throws nothing, and looks
  exactly like a limit that is simply never reached — the AECI-659 failure read into a
  config file. `apps/api/src/wrangler-ratelimits.spec.ts` is the gate, and it names the
  environment it fails on. Nothing else catches it: **the PR suite runs no
  `wrangler deploy --dry-run`**, so a missing `env.production` block would otherwise
  surface at the prod promote, after merge.
- **One counter per key, and the key names no route.** `rateLimitKey` builds
  `{env}:ip:{address}` for every `by: 'ip'` route, so every `token` route shares one 10 / 10 s
  counter per IP: seat-invite accept, request confirm, unsubscribe and the two mutes. A route
  that passes `tag` gets its own counter, `{env}:ip:{address}:{tag}`, in the same binding.
  Omit `tag` by default, because each split adds one more budget an attacker can spend. The
  one sanctioned split is `page-views` (`PAGE_VIEW_REPORTS_RATE_LIMIT_TAG`), shared by the
  Turnstile verdict and the browser report. Why: a landing view posts up to three reports
  and an in-app view one more, so a busy office behind one NAT would 429 a real invite
  accept. The same 429s would drop reports from exactly those visitors, which biases the
  human floor (epic AECI-1711) down for large firms. The two reports share one tag, so the
  split adds one budget per IP, not one per route. No new binding was needed. A tag is a
  key in the existing `TOKEN_RATE_LIMIT` namespace, so the four-block lockstep above is
  unchanged. A trip on the sub-budget still counts as `bucket:token`. The trip warn's `path`
  tells the two counters apart (§6.4).

### 6.2 What is limited, and what deliberately is not

| Endpoint                                                                                                                                                                                                                                      | Layer                                                                                                                                     | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PATCH /api/vendor/profile`, the `/api/vendor/products/*` writes, `POST /api/vendor/claims`, `PUT`/`DELETE …/attestation`, `DELETE /api/vendor/claims/:claimId` (AECI-1245), `DELETE /api/vendor/seats/*`                                     | `write` (by user)                                                                                                                         | Covered by nothing at the edge. The product PATCH purges cache tags, so an unbounded loop there is an edge-cache purge loop                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `POST /api/vendor/integrations/:id/contests`, `POST /api/vendor/contests/:id/withdraw`, `POST /api/vendor/contests/:id/decision` (AECI-1008)                                                                                                  | `write` (by user)                                                                                                                         | The same reason as the row above. An owner's accept writes the catalog and purges the pair's cache tags. Since AECI-1092 the submit route also takes a connector-evidenced pair's id (the handler finds the table, as the claim and the edit do on `/integrations/:id`), so contests on pairs share this entry and need no new one. `GET /api/vendor/contests` is a read and carries no limiter (§6.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `POST /api/vendor/integrations/:id/claim` (AECI-1005)                                                                                                                                                                                         | `write` (by user)                                                                                                                         | A catalog write: it stamps `claimed_at`, transfers maintenance and purges the pair's cache tags. Registered after `requireVendor()`, so the key is the user, like every vendor write                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST /api/vendor/integrations/:id/retire`, `POST /api/vendor/integrations/:id/restore` (AECI-1010)                                                                                                                                           | `write` (by user)                                                                                                                         | Catalog writes: each hides or re-shows the row on every public read, recomputes both endpoint counts in the batch, runs a by-id Algolia sync and purges seven cache tags. Registered after `requireVendor()`, so the key is the user                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST /api/vendor/integrations` (AECI-1011)                                                                                                                                                                                                   | `write` (by user)                                                                                                                         | A catalog write that goes live with no moderation: it inserts an integration, recomputes both endpoint counts in the batch, runs a by-id Algolia sync of four records, purges seven cache tags and queues three URLs for re-crawl. It is also the one vendor write that adds to `integration_count`, a ranking input (`SEARCH_RANKING.md` §3.1), so an unbounded loop here is a ranking lever as well as a purge and Algolia loop. Registered after `requireVendor()`, so the key is the user. The `GET` on the same path is a read and carries no limiter (§6.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /api/vendor/sync-service-pairs` (AECI-2040) | `write` (by user) | A Sync Service's catalog write that goes live with no moderation: it inserts an evidenced pair, recomputes three counts in the batch (both endpoints and the connector), notifies every endpoint vendor, runs a by-id Algolia sync, purges the pair, three product tags and the vendor, and queues the pair re-crawl. Registered after `requireVendor()`; `vendor-sync-service-pair-create.registration.spec.ts` pins it. |
| `POST /api/vendor/integrations/:id/veto` · `POST /api/vendor/vetoes/:id/withdraw` (AECI-2042) | `write` (by user) | An endpoint vendor takes a Sync Service pair off the public site, or puts it back: the veto row, the `vetoed_at` recompute, three count recomputes, notices, a by-id Algolia sync and the pair, product, connector and vendor purges. Registered after `requireVendor()`; `vendor-sync-service-rights.registration.spec.ts` pins every route in this group. |
| `POST /api/vendor/integrations/:id/pair-contests` · `POST /api/vendor/pair-contests/:id/{withdraw,decision,protest,protest/withdraw}` (AECI-2042) | `write` (by user) | Existence and data flow reports and their protests. An owner accept writes the owner's flow answer and purges the pair. An AECi-routed submit sends one alert email. Registered after `requireVendor()`. |
| `POST /api/vendor/vetoes/:id/objections` (AECI-2192) | `write` (by user) | The Sync Service objects to a removal on one of three grounds. One INSERT and its audit row, then one alert email to the support inbox. Nothing public changes. Registered after `requireVendor()`; `vendor-sync-service-rights.registration.spec.ts` pins the order. |
| `PATCH /api/admin/veto-objections/:id` (AECI-2192) | `write` (by user) | AECi accepts an objection (the lift batch, every row on the pair key returns, purges) or declines it. Registered after `requireAdmin()`. |
| `POST /api/admin/vetoes/:id/lift` · `PATCH /api/admin/pair-contests/:id` · `PATCH /api/admin/pair-contests/:id/protest` (AECI-2042) | `write` (by user) | AECi ends a veto, decides a report (an existence accept may run the admin retire batch), or answers a protest. Registered after `requireAdmin()`. The two `GET` lists, `/api/vendor/vetoes` and `/api/vendor/pair-contests`, and the admin `GET`s are never limited. |
| `POST /api/admin/vendors/:id/claim-offers` · `PATCH /api/admin/claim-offers/:id` · `POST /api/admin/email-opt-outs` · `POST /api/admin/claim-offers/erase` (AECI-2428) | `write` (by user) | The claim offer make and cancel, the reply opt-out and the invitation erase. Each is one `db.batch` of an audit row and a few small rows, so the limiter is a guard against a runaway client and not against load. The make also reads four opt-out stores. Registered after `requireAdmin()`. `GET /api/admin/vendors/:id/claim-offers` is a read and carries no limiter |
| `POST /api/vendor/products` (AECI-1424)                                                                                                                                                                                                       | `write` (by user)                                                                                                                         | A catalog write that goes live with no moderation: an owner seat adds a product, which runs a by-id Algolia sync of two records and purges the promote create set of cache tags. An unbounded loop is a catalog flood, a purge loop and an outbound Algolia loop. Registered after `requireVendor()`, so the key is the user                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /api/vendor/product-requests` (AECI-1377)                                                                                                                                                                                               | `write` (by user)                                                                                                                         | An authenticated vendor write that sends an operator email (`product-request-alert`) on every commit, so an unbounded loop is an inbox flood. Under `/api/vendor/*`, not `/api/requests/*`, so zone Rule A does not cover it: this limiter is its cap. Registered after `requireVendor()`, so the key is the user. The `GET` on the same path is a read and carries no limiter (§6.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `POST /api/vendor/licenses/:id/release-request` (AECI-1373)                                                                                                                                                                                   | `write` (by user)                                                                                                                         | An owner seat asks AECi to free a subscription early. Each commit sends an operator email (`license-release-request-alert`), so an unbounded loop is an inbox flood, though the one-open-request-per-subscription index caps the rows. Registered after `requireVendor()`, so the key is the user                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PUT /api/vendor/billing/email` (AECI-1389)                                                                                                                                                                                                   | `write` (by user)                                                                                                                         | An owner seat sets or clears the billing email. One UPDATE and one audit row per change, no email, no purge. Registered after `requireVendor()`, so the key is the user                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `PUT /api/vendor/billing/legal-name` (AECI-1625)                                                                                                                                                                                              | `write` (by user)                                                                                                                         | An owner seat sets or clears the company's legal name. One UPDATE and one audit row per change, no email, no purge. Registered after `requireVendor()`, so the key is the user                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `POST /api/vendor/billing/checkout`, `/licenses/add`, `/portal` (AECI-1501)                                                                                                                                                                   | `write` (by user)                                                                                                                         | An owner starts a Stripe purchase, adds subscriptions or opens the Customer Portal. Each call reaches Stripe, so the burst cap also bounds Stripe API use. Registered after `requireVendor()`, so the key is the user                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `POST /api/vendor/licenses/:id/assign`, `PATCH /api/vendor/licenses/:id` (AECI-1388)                                                                                                                                                          | `write` (by user)                                                                                                                         | Owner-seat subscription writes. The assign changes a product's plan and purges three cache tags on every commit, so an unbounded loop is a purge flood. Registered after `requireVendor()`, so the key is the user                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `POST /api/vendor/license-grants/:id/accept` (AECI-1615) | `write` (by user) | An owner seat accepts a granted subscription. One batch writes the acceptance row, up to 50 subscriptions and their audit rows. After commit it purges the vendor and any ban-term products and emails every seat and the billing email. The limiter bounds that mail and purge. A second accept answers `422`, so a retry after a 429 cannot double the grant. Registered after `requireVendor()`, before `requireSeatOwner()` in the handler |
| `POST /api/vendor/legal-acceptance` (AECI-1677) | `write` (by user) | An owner seat accepts one pending agreement version on the portal's acceptance screen: one insert and one `audit_log` row. Registered after `requireVendor({ allowTermsPending: true })`, so the key is the seat. `GET /api/vendor/legal-acceptance` is a read and carries no limiter. The existing `write` bucket, no new binding |
| `PATCH /api/vendor/integrations/:id` (AECI-1006)                                                                                                                                                                                              | `write` (by user)                                                                                                                         | A catalog write that goes live with no moderation: it writes the owner's fields, transfers maintenance, runs a by-id Algolia sync of the integration and purges the pair's cache tags. An unbounded loop here is both an edge-cache purge loop and an outbound Algolia loop. Registered after `requireVendor()`, so the key is the user. `GET /api/vendor/integrations` is a read and carries no limiter (§6.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `PUT` / `DELETE /api/vendor/integrations/:id/links/:productId/:kind` (AECI-1007)                                                                                                                                                              | `write` (by user)                                                                                                                         | The same reason: each write transfers maintenance and purges the pair's cache tags. The links reach readers through `GET /api/vendor/integrations`, a read, which carries no limiter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `PUT /api/vendor/notification-preferences` (AECI-1204)                                                                                                                                                                                        | `write` (by user)                                                                                                                         | A database write plus an `audit_log` row per change, on the caller's own seat. Registered after `requireVendor()`, so the key is the user. `GET /api/vendor/notification-preferences` is a read and carries no limiter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `POST /api/vendor/profile/review`, `POST /api/vendor/products/:id/review`, `POST /api/vendor/products/:id/integrations/review` (AECI-1216)                                                                                                    | `write` (by user)                                                                                                                         | "Looks right". Each changes no content, but each stamps a review and purges cache tags, so an unbounded loop is an edge-cache purge loop. Seat-only on every plan, so no capability gate stands in front of it. Registered after `requireVendor()`, so the key is the user                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST /api/vendor/reviews/:reviewId/response`, `PATCH /api/vendor/reviews/:reviewId/response`, `POST /api/vendor/reviews/:reviewId/response/withdraw` (AECI-1176)                                                                             | `write` (by user)                                                                                                                         | Vendor replies to reviews (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.14). Each write lands an `audit_log` row, and an edit or withdraw of a published reply purges the product page. Registered after `requireVendor()`; ownership and the `review.reply` gate run inside the handler. `GET /api/vendor/reviews` is a read and carries no limiter (§6.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST /api/vendor/claims/:claimId/thread/messages`, `DELETE /api/vendor/claims/:claimId/thread/messages/:messageId`, `POST /api/vendor/claims/:claimId/thread/help` (AECI-1535)                                                               | `write` (by user)                                                                                                                         | Private row threads (`STAGE_2_ATTESTATIONS_SPEC.md` §15.6). A post writes a message, an `audit_log` row and a portal row on the other company's feed, so an unbounded loop floods that feed. The help ask emails the support inbox once per thread. Registered after `requireVendor()` and the release switch `requireThreadsEnabled()` (AECI-1553), so with `THREADS_ENABLED` off the `404` comes first and the limiter is never asked. The endpoint check and the §15.2 test run inside the handler. `GET /api/vendor/claims/:claimId/thread`, `GET /api/vendor/threads/:threadId` (AECI-1548), `GET /api/vendor/threads` (AECI-1551) and `GET /api/vendor/integrations/:id/threads` (AECI-1546) are reads and carry no limiter (§6.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `POST /api/vendor/seats/invites`                                                                                                                                                                                                              | `write` (**by vendor**) + database `INVITE_DAILY_LIMIT`                                                                                   | One of two `by: 'vendor'` routes: the protected resource is vendor-**shared** outbound Resend mail, so five seats must not buy five times the sends. The 24 h cap stays a database count — no binding window reaches it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /api/vendor/seats/invites/:id/resend`                                                                                                                                                                                                   | `write` (**by vendor**, same budget) + a per-invite cooldown + a per-invite lifetime cap                                                  | AECI-927, the other mailer. It shares the create route's bucket deliberately — **no `tag:`**, because separate budgets would let one owner spend both back to back for twice the mail. The two database caps are **not counts**: a 5-minute cooldown compares `last_sent_at` on the single row already read (so the 429 carries an _exact_ `Retry-After`, the only one on the surface that does), and a lifetime 4 sends reads `send_count`. The lifetime cap is what bounds volume — pending invites accumulate for 14 days at up to 10/day, so a cooldown alone leaves the daily total in the thousands. It returns **422**, not 429: waiting never clears it, and a 429 would promise otherwise                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /api/vendor/seats/claims/:id/accept`, `POST /api/vendor/seats/claims/:id/decline` (AECI-1368)                                                                                                                                           | `write` (**by vendor**, the invite routes' budget) + database `INVITE_DAILY_LIMIT` on accept                                              | An owner's decision on a claim routed to their company (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11a.10). Both mail: accept issues a seat invite and sends `vendor-seat-invite`, decline sends `claim-rejected`. So they take the same vendor-shared bucket as the two invite mailers, with no `tag:`. An accept also counts against the vendor's 10 invites per rolling 24 h, the create route's database cap (`assertInviteDailyCap`), and gets its 429 past it. `requireSeatOwner()` runs inside the handler                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /api/reviews`                                                                                                                                                                                                                           | `write` (by user) + database 3/user/rolling hour                                                                                          | §15.1's second bullet, honoured literally for the first time. Rule B unchanged                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `POST /api/account/reviews/:reviewId/updates` (AECI-1613)                                                                                                                                                                                     | `write` (by user)                                                                                                                         | A reviewer's update to their own approved review. Registered after `requireAuth()`. No hourly database cap: the partial unique index allows one pending update per review, and a submit makes a paid toxicity call only after that check passes. Rule B does not match this path                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST /api/activity/arrival` (AECI-1208)                                                                                                                                                                                                      | `write` (by user)                                                                                                                         | The arrival beacon: one database upsert on the caller's own `user_activity_daily` row, sent once per landing that carried `utm_source`, `utm_campaign` or `n`. Unlike `POST /api/page-views` it is limited: it is authenticated, so the key is the verified user rather than a NAT, and one legitimate landing spends one unit of 30/60 s. A 429 costs one arrival attribution, never a page. Registered after `requireAuth()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PATCH /api/account`, `POST /api/auth/profile/ensure`                                                                                                                                                                                         | `write` (by user)                                                                                                                         | Both are database writes with no limit before. `profile/ensure` is the last hop of every sign-in, so a mis-set limit there is a login outage — it gets the loosest bucket and one sign-in spends one unit. Since AECI-1637 the same request also writes the sign-in Terms acceptance, at most once per account per version, so it needs no limiter of its own |
| `POST /api/auth/terms/accept` (AECI-1637) | `write` (by user) | The Terms tick box. It runs after `requireAuth()`. A repeat tick answers from the stored row and writes nothing |
| `DELETE /api/account/stack`, `POST /api/account/stack/items`, `PATCH`, `DELETE /api/account/stack/items/:itemId`, `POST /api/account/stack/groups`, `PUT /api/account/stack/groups/order`, `PATCH`, `DELETE /api/account/stack/groups/:groupId`, `POST /api/account/stack/notice-seen`, `PATCH /api/account/stack/settings` (AECI-2216, My stack) | `write` (by user) | After the `MY_STACK_ENABLED` switch and `requireAuth()` (the switch runs first since AECI-2474), so an off switch answers 404 before the limiter. The four stack reads, `GET /api/account/stack`, its `/export`, `/matches` and `/products` (AECI-2217), are never limited |
| `POST /api/seat-invites/:token/accept`, `POST /api/unsubscribe`, `POST /api/notifications/nudges/mute` (AECI-1204), `POST /api/notifications/marketing/mute` (AECI-1305), `POST /api/requests/confirm` (AECI-1435), `POST /api/claim-offers/peek` and `/start` (AECI-2428)                            | `token` (by IP)                                                                                                                           | The caller presents a secret. Keyed by IP, **never by the token** — a per-token key hands every guess its own fresh budget. The claim confirm route is also under `/api/requests/*`, so zone Rule A caps it too. The two claim offer routes are not under `/api/requests/*`, so only the bucket caps them. Its token is a 256-bit random value stored as a SHA-256 hash, single-use, and dead after 7 days                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `POST /api/oauth/register` (AECI-2574, the admin MCP server's open client registration) | `token` (by IP), through `enforceRateLimit` in `lib/admin-mcp/dispatch.ts` | The one anonymous write on the admin MCP paths. Each registration is a KV write the OAuth library makes, so an unbounded caller could fill the store. A trip answers `429 slow_down` with `Retry-After`. The `create_claim_offer`, `reindex_mark_done` and `reindex_record_quota_stop` tools (AECI-2585) spend the caller's `write` budget the same way, keyed by the admin. The read tools (`reindex_status`, `reindex_next`, `reindex_submissions`), `/api/mcp/admin` reads, discovery and the token endpoint take no limit |
| **`DELETE /api/account`**                                                                                                                                                                                                                     | **none**                                                                                                                                  | Erasure is a legal obligation (`AUTH_AND_RLS.md` §8), the second call is a no-op, and the whole abuse ceiling is one account erasing itself. **A 429 must never be why an erasure fails.** `requireAuth()` is the control                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **every `GET`, everywhere**                                                                                                                                                                                                                   | **none**                                                                                                                                  | See §6.3                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **`POST /api/requests/*`, `/api/subscribe`, `/api/feedback`**                                                                                                                                                                                 | Rule A only, plus a database per-vendor daily bound on the claim's owner fan-out, plus a per-address daily dedupe key on the claimant's receipt | `/api/requests/*` includes `POST /api/requests/listing`, the claim dialog's typed-in listing (AECI-1293). Rule A already covers them, and the only key we hold is a caller-supplied email an adversary rotates for free — a check on every anonymous submit that defeats nobody. **AECI-1368 changed one thing: `POST /api/requests/claim` now emails third parties.** A claim on a company with an unbanned owner seat sends `claim-owner-review` to each owner. Rule A caps one IP, but a stranger rotating IPs could still fill one company's owners' inboxes. So the fan-out is bounded per vendor per UTC day: once `OWNER_REVIEW_DAILY_LIMIT` (5) claims on that vendor have been routed today, later claims still route and still list in Seats, but send no owner email. The owner reminder (`claim-owner-review-reminder`, AECI-1513) inherits that: it goes only to an owner whose first email's key is held in `notification_sends`, so a bounded claim sends no reminder either. It is a database `count()` over `vendor_requests.routed_to_owners_at` (`lib/claim-owner-routing.ts`), so it needs no binding and no new key. It bounds mail, never the submit: a claim is never refused for it. The per-owner dedupe key `claim-owner-review:{requestId}:{profileId}` stops a replayed `waitUntil` sending twice. **AECI-1366 (2026-10-15) changed one more thing: both `POST /api/requests/claim` and `POST /api/requests/listing` now email the typed address.** The receipt, `claim-received`, goes to whatever address the caller typed, so a stranger could aim it at someone else's inbox. Rule A caps one IP at 5 a minute, and rotating IPs defeats that. So the receipt is keyed `claim-received:{sha256(lower(email))}:{UTC day}` in `notification_sends`: one receipt per address per day, across both routes, however many claims name it. The key is atomic (the ledger's unique `dedupe_key`), so concurrent submits cannot both send. The receipt grants nothing and links only the terms and the help page, so the worst a stranger can do is one courteous email a day to an address, which says to ignore it. Like the owner bound, it bounds mail, never the submit. It followed the precedent of the plan inquiry receipt, which E8.1 removed on 2026-10-19 **AECI-1435 (2026-10-21) adds a bound in front of all of that.** An anonymous claim or listing request now emails only its typed address, with a confirm link (`claim-confirm`), and nothing else runs until the link is clicked. That mail is keyed `claim-confirm:{pendingId}` and bounded to 3 per address per UTC day, counted from `notification_sends` by recipient hash, so a stranger rotating IPs cannot fill one inbox. The owner fan-out and the receipt above now fire only for a confirmed address. |
| `GET /api/requests/claim-target/:type/:slug` (AECI-1368)                                                                                                                                                                                      | none                                                                                                                                      | A read (§6.3). Rule A matches `POST` only, so the edge does not limit it either. It returns `{ vendor_id, has_seats }`, `private, no-store`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **`POST /api/page-views`**                                                                                                                                                                                                                    | none                                                                                                                                      | §1 "Deliberately not rate-limited". A cap silently truncates the only first-party analytics source that needs no consent banner, and silent data loss is worse than the flood. A DNT/GPC visit still writes an anonymous counter row (AECI-1386), so a cap would truncate those too                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST /api/page-views/turnstile` (AECI-1457) | `token` (by IP, `page-views` tag) | The landing view's Turnstile verdict. Anonymous, and each accepted post spends one outbound siteverify subrequest, so an unbounded loop is a siteverify flood on our secret. Keyed by IP (`cf-connecting-ip` crosses the service binding), never by the token. It runs on the `page-views` sub-budget it shares with the browser report, not on the shared `token` counter (§6.1, AECI-1713 review). One landing spends one unit of that 10/10 s. **A 429 costs one verdict, never a page:** the view's row is already written by the gateway and keeps a null `turnstile_verdict` |
| `POST /api/page-views/browser-evidence` (AECI-1713) | `token` (by IP, `page-views` tag) | The browser's report about a page load (`ran` or `interacted`). Anonymous, one small post per page load, so it shares the Turnstile verdict's `page-views` sub-budget and key. A landing view sends up to two (`ran`, then `interacted`) beside its one verdict, so a landing spends at most three units of that 10/10 s. None of it is spent from the counter seat-invite accept, request confirm, unsubscribe and the mutes share (§6.1). While `BROWSER_EVIDENCE_ENABLED` is not `"true"`, as in production until AECI-1715 turned it on after Privacy Policy 1.2 took effect, an allowed post is a 204 that writes nothing. **A 429 costs one report, never a page:** the row is already written and keeps its NULL or `ran` |
| **`POST /api/webhooks/linear`**                                                                                                                                                                                                               | none                                                                                                                                      | HMAC-gated, single egress, and Linear **retries** — a 429 drops a legitimate delivery                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| **`POST /api/webhooks/resend`** (AECI-1222)                                                                                                                                                                                                   | none                                                                                                                                      | Svix-signature-gated, no actor to key on, and Resend **retries** — a 429 drops a delivery event. A bad signature costs one HMAC and a 401                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| **`POST /api/promote`, `/api/promote/connector-catalog`**                                                                                                                                                                                     | none                                                                                                                                      | First-party trusted caller, and the connector arm is **paged** — a limiter throttles our own ingest. `REVIEW_APP_PROMOTE_API.md` §6 publishes this to the review app's repo                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| **`POST /api/internal/indexnow/batch`, `/api/internal/indexnow/batch/:batchId/result`** (AECI-1476)                                                                                                                                           | none                                                                                                                                      | Bearer-gated (`INDEXNOW_RUNNER_TOKEN`), machine to machine, called once a day by the GitHub Actions IndexNow runner. A 429 would cost the day's submission, and the result route is retried by the runner on a 5xx and is idempotent on `batchId`. A bad token costs one constant-time compare and a 401. The zone rules were checked for these paths on 2026-10-27. §1 Rules A and B and the §2 scraper rule do not name `/api/internal/*`, and the runner's `aeci-indexnow-runner` user agent is in no §2 list anyway. `check-corpus.mjs` (§2a) picks both routes up from `apps/api/src` and reported zero matches against the four Block expressions. Not checked: the Cloudflare Managed Ruleset and OWASP Core inspect the result POST's body, which carries IndexNow's error text; the runner trims it to 500 characters                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| **`POST /api/internal/outbound-clicks/day`** (AECI-940) | none | Bearer-gated (`OUTBOUND_CLICKS_INGEST_TOKEN`), machine to machine, called by the GitHub Actions outbound click export once a day for the last 7 days, and by hand for a re-run. The history backfill posts one request per day from 2026-10-10, hundreds in one run, so a limiter would turn a backfill red for no protection the token does not give. The route is idempotent by day, so a retry after a failure cannot double a count. A bad token costs one constant-time compare and a 401. The IndexNow row's footing. **Not checked yet:** the zone rules and the Managed Ruleset against this path and its JSON body. Run `check-corpus.mjs` (§2a) before the first production run, and dispatch a one-day export to confirm it is not challenged |
| **every `requireAdmin()` write except the ones listed below**                                                                                                                                                                                 | none                                                                                                                                      | Hand-granted role with no anonymous path to it, and every write emits an `audit_log` row in the same batch. A limiter would risk 429-ing a moderation burst, which is the legitimate workload                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `POST /api/admin/logo`, `PATCH /api/admin/vendors/:id/logo`, `PATCH /api/admin/products/:id/logo` (AECI-955)                                                                                                                                  | `write` (by user)                                                                                                                         | **The exception to the row above, and the reason is the resource, not the role.** `POST /api/admin/logo` is the only admin write that consumes _unbounded external storage_: it puts bytes in R2 and writes no database row, so nothing else bounds it and there is no reference-aware cleanup job yet (ADR 0032). The two PATCHes take the same bucket so an upload→save pair spends from one budget rather than letting the cheap half of the pair run free. 30 / 60 s per admin is ~15 logo saves a minute, well above a human operator and far below a runaway client. The sibling `POST /api/vendor/logo` is limited for the same reason under `requireVendor()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `PATCH /api/admin/contests/:id` (AECI-1008)                                                                                                                                                                                                   | `write` (by user)                                                                                                                         | A decision write, and an accept files a `REVIEW - ` Linear issue after commit. The limiter bounds that outbound Linear traffic, which nothing else caps on this route. 30 / 60 s per admin is far above a human working the queue. `GET /api/admin/contests` is a read and carries no limiter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `PATCH /api/admin/review-responses/:id` (AECI-1177)                                                                                                                                                                                           | `write` (by user)                                                                                                                         | Vendor replies to reviews (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.14). An approve or remove purges `product:{slug}`, so an unbounded loop is an edge-cache purge loop. 30 / 60 s per admin is far above a human working the queue. `GET /api/admin/review-responses` is a read and carries no limiter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `PATCH /api/admin/reviews/:id` (AECI-1643)                                                                                                                                                                                                    | `write` (by user)                                                                                                                         | Approve, reject or remove a review (`ADMIN_PANEL_SPEC.md` §5.21). An approve or remove recomputes the product's counts and purges `product:{slug}`, and an approve or reject emails the reviewer, so an unbounded loop is a purge and mail loop. It carried no limiter before AECI-1643. Registered after `requireAdmin()`. `GET /api/admin/reviews` carries none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PATCH /api/admin/review-updates/:id` (AECI-1613)                                                                                                                                                                                             | `write` (by user)                                                                                                                         | Reviewer updates to published reviews (`STAGE_1_SPEC.md` §4.7a). An approve or remove recomputes the product's counts and purges `product:{slug}`, and an approve or reject emails the reviewer, so an unbounded loop is a purge and mail loop. Registered after `requireAdmin()`. `GET /api/admin/review-updates` carries none                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POST /api/admin/integrations/:id/retire`, `POST /api/admin/integrations/:id/restore` (AECI-1046)                                                                                                                                             | `write` (by user)                                                                                                                         | The owner retire's batch run by an admin: each hides or re-shows a vendor-held row everywhere, recomputes both endpoint counts, runs a by-id Algolia sync and purges seven cache tags. Registered after `requireAdmin()`. `GET /api/admin/vendors/:id/integrations` is a read and carries no limiter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST /api/admin/vendors/:id/hide`, `/restore`, `POST /api/admin/products/:id/hide`, `/restore` (AECI-1238)                                                                                                                                   | `write` (by user)                                                                                                                         | The listing hide and restore. A company call writes a child hide row, an audit row and notices for every joined product, recomputes the counterparts' counts, runs a by-id Algolia sync in chunks of 80 ids, and can purge more than 1,000 cache tags, sent in 1,000-tag messages. The limiter bounds that fan-out. Registered after `requireAdmin()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `POST /api/admin/field-hides`, `POST /api/admin/field-hides/:id/restore`, `POST /api/admin/field-hides/:id/status-reply` (AECI-1238)                                                                                                          | `write` (by user)                                                                                                                         | The value hide, its restore and its status reply (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.7). A hide or restore writes a `field_hides` row, an audit row and a portal notice, purges the record's cache tags and runs a by-id Algolia sync. A status reply writes one audit row. Registered after `requireAdmin()`. `GET /api/admin/vendors/:id/field-hides` is a read and carries no limiter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `PUT /api/admin/email/switches/:key` (AECI-1224)                                                                                                                                                                                              | `write` (by user)                                                                                                                         | A pause or resume of a sending switch. It changes who receives mail on this tier and writes an `audit_log` row per change, so a runaway client would flood the audit trail and flap live mail on and off. 30 / 60 s per admin is far above a human operator. The existing `write` bucket, no new binding. `GET /api/admin/email/switches` is a read and carries no limiter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST /api/admin/legal-versions` (AECI-1688) | `write` (by user) | Records one upcoming legal version: one insert and one `audit_log` row, at most once per version (the unique index). It reads up to 5 MB from R2 per call, so a runaway client is an R2 read loop. 30 / 60 s per admin is far above a human operator. The existing `write` bucket, no new binding. `GET /api/admin/legal-versions` is a read and carries no limiter |
| `POST /api/admin/legal-versions/:id/notice` (AECI-1620) | `write` (by user) | Re-sends a version's change notice: one audience read, `sendBatch` chunks of 100 onto `aeci-legal-notice-{env}`, one update and one `audit_log` row. A runaway client is a queue-message loop, though each address's dedupe key stops any second email. The existing `write` bucket, no new binding |
| `POST /api/admin/dmca-notices`, `PATCH /api/admin/dmca-notices/:id` (AECI-1665)                                                                                                                                                               | `write` (by user)                                                                                                                         | Copyright notice log writes. Each call writes one notice or counter-notice and its audit row in the same batch. The limiter bounds the legal records and audit rows a runaway client could write. Registered after `requireAdmin()`. `GET /api/admin/dmca-notices` is a read and carries no limiter (§6.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST /api/admin/litigation-holds`, `POST /api/admin/litigation-holds/:id/release` (AECI-1638) | `write` (by user) | Litigation hold writes. Each call places or releases one hold and writes its audit row in the same batch. The limiter bounds the legal records and audit rows a runaway client could write. Registered after `requireAdmin()`. `GET /api/admin/litigation-holds` is a read and carries no limiter (§6.3) |
| `PUT /api/admin/integrations/:id/owner` (AECI-2045) | `write` (by user) | Sets or changes one connector-delivered pair's owner and writes its audit row and contest re-routes in the same batch (`ADMIN_PANEL_SPEC.md` §5.7). The limiter bounds the audit rows, purge messages and ownership-record re-sends a runaway client could cause. Registered after `requireAdmin()` |
| `PATCH /api/admin/products/:id/connector-kind` (AECI-2036) | `write` (by user) | Sets or clears one product's connector kind and writes its audit row in the same batch (`STAGE_1_5_SPEC.md` §13.13). The limiter bounds the audit rows and purge messages a runaway client could write. Registered after `requireAdmin()` |
| `PATCH /api/admin/products/:id/sync-facts` (AECI-2046) | `write` (by user) | Sets or clears a Sync Service's three curated facts and writes its audit row in the same batch (`STAGE_1_5_SPEC.md` §13.13). The limiter bounds the audit rows and purge messages a runaway client could write. Registered after `requireAdmin()` |
| `PUT /api/admin/products/:id/module-of` (AECI-2343) | `write` (by user) | Sets or clears the platform a product is a module of and writes its audit row in the same batch (`STAGE_1_5_SPEC.md` §14.7a). The limiter bounds the audit rows and purge messages a runaway client could write. Registered after `requireAdmin()` |
| `POST /api/admin/vendors/:id/licenses` (AECI-1370) | `write` (by user) | The admin subscription grant. Each call writes up to 50 subscriptions and their audit rows, and emails every seat and the billing email after commit. The limiter bounds that outbound mail. Idempotent on `grant_id`, so a retry after a 429 cannot double the grant. Registered after `requireAdmin()`. Since AECI-1615 a call writes one pending grant and emails the owner seats, unless it records a signed deal, which writes the subscriptions too |
| `POST /api/admin/vendors/:id/licenses/ban-term` (AECI-1589) | `write` (by user) | The complimentary grant after an unban. Each call writes up to 50 assigned subscriptions and their audit rows, purges the products' pages, and emails every seat and the billing email once per end date. The limiter bounds that mail and purge. Idempotent on `grant_id`, so a retry after a 429 cannot double the grant. Registered after `requireAdmin()`. Since AECI-1615 a call writes one pending grant and emails the owner seats; the subscriptions, the purge and the per-end-date mail move to the owner's accept |
| `PATCH /api/admin/reviewers/:id` (AECI-1589, ruled 2026-11-03)                                                                                                                                                                                | `write` (by user)                                                                                                                         | Ban and reinstate. Since AECI-1623 the ban of a vendor's last unbanned seat is refused with `409 VENDOR_LAST_SEAT_USE_SUSPEND`, so the route's outbound work is one seat's ban or an unban's ownership message. `GET /api/admin/reviewers` is a read and carries no limiter. Registered after `requireAdmin()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `POST /api/admin/users/:id/erase` (AECI-2356) | `write` (by user) | An operator erases a banned account at the person's request. It runs the `DELETE /api/account` erasure batch, one GoTrue read before it and, on production, one GoTrue delete after it. Registered after `requireAdmin()`. Unlike `DELETE /api/account` it is limited: the caller is an admin acting on someone else, so the AECI-773 carve-out does not reach it |
| `POST /api/admin/vendors/:id/suspend`, `/suspension/resend-notice`, `/suspension/stage-2`, `/suspension/cost-log`, `/suspension/cost-log/:entryId/void`, `/suspension/lift`, `/suspension/terminate`, `/suspension/refunds/retry` (AECI-1623) | `write` (by user)                                                                                                                         | Suspend, then terminate. The notices and the lift email every owner seat and the billing email. Terminate calls Stripe to list invoices, cancel and refund, purges the vendor's pages and emails every seat. The limiter bounds that outbound work, and a retry is safe: refunds carry idempotency keys and a notice dedupes per address. `GET /api/admin/vendors/:id/suspension` is a read and carries no limiter. Registered after `requireAdmin()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `PATCH /api/admin/licenses/:id` (AECI-1371)                                                                                                                                                                                                   | `write` (by user)                                                                                                                         | The admin subscription edit. A revoke of an assigned subscription emails every seat and the billing email after commit and purges the product's pages. The limiter bounds that mail and purge. Registered after `requireAdmin()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `PATCH /api/admin/license-grants/:id` (AECI-1615) | `write` (by user) | AECi withdraws a pending grant. One guarded UPDATE and one audit row, no email, no purge. The limiter bounds the audit rows a runaway client could write. Registered after `requireAdmin()` |
| `PUT /api/admin/vendors/:id/billing/email` (AECI-1381)                                                                                                                                                                                        | `write` (by user)                                                                                                                         | AECi sets or clears a vendor's billing email. One UPDATE and one audit row per change, no email, no purge: the same write as the owner's `PUT /api/vendor/billing/email`. The limiter bounds the audit rows a runaway client could write. Registered after `requireAdmin()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `PUT /api/admin/vendors/:id/billing/legal-name` (AECI-1625)                                                                                                                                                                                   | `write` (by user)                                                                                                                         | AECi sets or clears a vendor's legal name. One UPDATE and one audit row per change, no email, no purge: the same write as the owner's route. Registered after `requireAdmin()`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `DELETE /api/admin/vendors/:id/seats/:userId` (AECI-1234)                                                                                                                                                                                     | `write` (by user)                                                                                                                         | The admin seat revoke. Each call writes the profile, an audit row and one portal notice on the vendor's Messages feed, which every remaining seat reads (AECI-1159). A revoke of the last unbanned seat adds the contest lapse rows. An unbounded loop floods the vendor's Messages feed and the audit trail. No email, no purge. Registered after `requireAdmin()`, so the key is the admin                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /api/admin/vendors/:id/seats` (AECI-1479)                                                                                                                                                                                               | `write` (by user)                                                                                                                         | The admin seat provision. Each call writes the profile and an audit row, and resolves the email through GoTrue, creating an auth account when none exists. A vendor's first seat also stamps `vendors.owned_at` and dispatches the ownership sync to the review app (ADR 0044). An unbounded loop floods the audit trail, mints auth accounts and floods the outbound GoTrue and review-app calls. No email, no purge. Registered after `requireAdmin()`, so the key is the admin                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PATCH /api/admin/license-release-requests/:id` (AECI-1373)                                                                                                                                                                                   | `write` (by user)                                                                                                                         | The early-unassign decision. An approve unassigns a subscription through `lib/license.ts` and purges three tags, and both outcomes write a portal row. `GET /api/admin/license-release-requests` is a read and carries no limiter (§6.3)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `PATCH /api/admin/claims/:id`, `PATCH /api/admin/requests/:id`, `PATCH /api/admin/product-requests/:id` (AECI-1950) | `write` (by user) | The claim, correction and product-request decisions. They carried no limiter until AECI-1950 aligned them with the contest, protest and early-unassign decisions. A claim approve grants a seat and sends the claim-decision email; each decision closes a Linear issue or emails the vendor after commit, so an unbounded loop is a mail and Linear loop. Registered after `requireAdmin()`; `admin-decisions.registration.spec.ts` pins the order. The three `GET` queues and `GET /api/admin/claims/:id` are reads and carry none (§6.3) |
| `PATCH /api/admin/claims/:id/notes`, `PATCH /api/admin/connector-catalogs/:id`, `PATCH /api/admin/connector-stub-mappings/:id`, `DELETE /api/admin/reindex/:id` (AECI-1950) | `write` (by user) | The remaining admin writes that had no limiter: the claim's operator note, the per-iPaaS management cutoff, AECi-side mapping authoring (which purges the reach line's `product:*` tags) and the re-crawl worklist's Done. Each writes its audit row in the same batch, so the limiter bounds the audit rows and purge messages a runaway client could write. The re-crawl screen clears one row per dialog confirm, well under 30 per 60 s. Registered after `requireAdmin()`; `admin-decisions.registration.spec.ts` pins the order. `POST /api/admin/email/sends/search` stays unlimited: it is a read (below) |
| **`POST /api/admin/email/sends/search`** (AECI-1223)                                                                                                                                                                                          | none                                                                                                                                      | **A read, not a write.** It is a `POST` only so the searched address rides the body instead of a logged URL (`ADMIN_PANEL_SPEC.md` §5.14). It writes nothing, so the §6.3 rule that reads are never limited applies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| **`POST /admin/purge`** (SSR Worker)                                                                                                                                                                                                          | none                                                                                                                                      | It would be the SSR Worker's first non-transport binding across four env blocks, and buys little: an unauthenticated flood costs one constant-time compare and a 401, and an attacker who _has_ the token purges everything in one request. If a control is wanted, use a WAF **custom** rule — separate, larger quota, consumes neither rate-limit slot                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

### 6.3 Two invariants

**Reads are never rate-limited, on any surface, with no exceptions.**
`GET /api/vendor/updates` is polled every 20 s per focused vendor seat and one poll can
fan out to seven scope refetches (six before AECI-1008 added `contests`), so a limiter on it trips inside a minute — and the failure
is silent in **both** directions: a permanently stale portal, or a self-inflicted poll
amplifier, with nothing logged either way. The rule is kept exceptionless on purpose.
`GET /api/seat-invites/:token` is the one place that costs something — it is the cheaper
enumeration oracle of that pair — and it is still not limited: the token is a 122-bit
`crypto.randomUUID()` that no achievable request rate meaningfully erodes, and a grinder
is visible by its 404 rate.

**`rateLimit()` is registered per route, after the authz guard, never globally.**
A global middleware runs before every per-route guard and can never see `c.get('auth')`,
which would silently collapse every key to IP and defeat the `write` bucket entirely. The
`write` bucket throws a **500** rather than guessing when no principal is present, so a
mis-ordered registration is loud instead of quietly becoming a per-NAT cap.

### 6.4 Triage — which layer tripped?

A blocked caller sees a very different thing depending on the layer, and that is the
fastest way to tell them apart:

|                  | §1 WAF rule                                                  | §6 in-Worker                                                                                             |
| ---------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Response         | Cloudflare's own **403 block page**, HTML                    | `429` + the §3.3 JSON envelope, `code: RATE_LIMITED`                                                     |
| `Retry-After`    | absent                                                       | present — `10` or `60` (or `3600` / `86400` on the database caps)                                        |
| Duration         | **1 h hard block**, no self-service recovery                 | the bucket window, and the counter does not advance while denied                                         |
| Evidence         | Cloudflare → Security → Events; `aeci.waf.ratelimit.blocked` | PostHog: `aeci.api.ratelimit{outcome:limited}` + a `console.warn` carrying path, method and `key_source` |
| Where you fix it | this doc + `scripts/ops/`                                    | `RATE_LIMIT_BUCKETS` in `apps/api/src/rate-limit-middleware.ts`, then deploy                             |

`aeci.api.ratelimit{outcome:unconfigured}` on **any** deployed tier means that tier lost
its binding and is limiting nothing. It is emitted once per isolate, so read it as
presence/absence and never as a rate. A rising `key_source:absent` on `bucket:token` means
`cf-connecting-ip` stopped arriving and the anonymous limiter has collapsed to a single
shared counter — still a limit, but a far blunter one.

---

## Maintenance

This doc is the source of truth for the rule definitions. If you add, remove, or
re-tune a rule in the dashboard, update the matching section here in the same PR.
Remember the 2-rule rate-limit cap and keep every expression host-scoped to the **three**
app hosts in the Scope table above. The two pre-existing Block rules are the exception: they
were zone-wide before this doc existed and are recorded, not defined, here.
The §2b Stripe skip is the other exception, and it is deliberate. Stripe posts only to the
endpoints registered in its dashboard, so a host clause would add no protection. The IP list and
the Worker's `Stripe-Signature` check are the gates. A new app host needs no edit to §2b.

**Before adding any route that ends in a file extension or starts a segment with a dot, run
`check-corpus.mjs` (§2a).** A new `/openapi.json`, `/export.zip` or `/.well-known`-adjacent
path is exactly what the §2a rules, and "Blocker 2", would 403. Keep the four
` ```wirefilter ` blocks literal: the check evaluates them, and `payload.mjs` sends them.
The §2b Stripe skip is fenced `text` so the check skips it. Keep it that way.

**§3b is the exception to "source of truth".** Those settings are external account state:
this doc _records_ them, it does not define them, and nothing in CI can detect a drift.
Re-read them from the dashboard on every audit rather than trusting the table. The
recorded-state table carries its own date for that reason.

**When a new public hostname starts serving the app, it needs adding to all three
host-scoped expressions in the same change.** DNS alone does not carry these rules — that omission at
the apex cutover is exactly what AECI-659 fixed, and it went unnoticed for months because
the observability metric reads ~0 either way. The procedure is `docs/runbooks/hosts-and-keys.md`
"Add or remove a hostname in the WAF rules" (AECI-2368). Each change is a new dated directory
under `scripts/ops/`, copied from the newest one
([`scripts/ops/2026-09-waf-prod-host-removal/`](../scripts/ops/2026-09-waf-prod-host-removal/README.md)),
whose `before` is the previous directory's `after`. Do not edit an older directory and re-run it.
