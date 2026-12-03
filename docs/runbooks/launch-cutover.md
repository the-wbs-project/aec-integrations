# Launch (DNS) Cutover Runbook — Stage 1 Go-Live

**Owner:** Chris · **Spec:** `STAGE_1_SPEC.md` §11.2 · **Executes:** Phase 7.13 / [AECI-247](https://linear.app/aec-integrations/issue/AECI-247) · **Gate:** Phase 7.12 / [AECI-246](https://linear.app/aec-integrations/issue/AECI-246) (this must be signed off first)
**Companion docs:** `docs/environments.md` (tiers, promotion, DNS), `docs/email.md` (Resend + Supabase SMTP), `docs/waf-rate-limits.md`, `docs/PHASE_7_COMPLETION.md` (launch-readiness verdict + punts F1–F4).

> **What this is.** The one-time procedure to flip the apex (`aecintegrations.com`) + `www` off the static coming-soon **landing** Worker (`apps/landing`) onto the Angular SSR app (`aeci-web-production`), turn on indexing + search-engine pings, and send the waitlist "we're live" broadcast. It is a **forward cutover with no automatic rollback** — the app becomes the production home. Run it only after the AECI-246 launch-readiness gate is signed off.
>
> **As-built note (2026-10-04, AECI-1161).** This is the 2026-07 launch procedure and stays as written. The account it names, **AEC Integrations**, was replaced by **The WBS Project** account at the 2026-10-04 cutover, and the zone moved to the Enterprise plan. A re-run of step 5 below (extending the WAF host set) must use the WBS zone and its new rule ids, `docs/waf-rate-limits.md` "As-built: the zone moves to The WBS Project". The one-time move procedure is `scripts/ops/2026-09-wbs-account-move/README.md`.
>
> **This runbook is prepared as the 7.12 deliverable; running it is AECI-247, out of scope for the 7.12 gate.**
>
> **Relationship to AECI-277 (retire `apps/landing`).** Per the locked decision (2026-06-26), the **destructive execution** is now **prepared as the combined AECI-247 + AECI-277 PR** (branch `chris/aeci-247-phase-713-dns-cutover-from-the-coming-soon-page-go-live`). That PR carries, in config/code: the apex + `www` `custom_domain` routes on `aeci-web-production`; the production web Worker's `ALLOW_INDEXING="true"`; the API Worker's `PUBLIC_SITE_URL`→`www.` (canonical host, ADR 0011 amendment 2026-07-05); the apex→`www` 301 in the SSR Worker (`server-runtime.ts`, replacing the landing Worker's apex↔www handling); `git rm apps/landing`; and the operator "new signup / feedback" notification moved into `apps/api/src/routes/landing-forms.ts` (to `ADMIN_ALERT_EMAIL`, since AECI-1220 `SUPPORT_EMAIL`, replacing the landing Worker's own Resend send). **The PR changes no live DNS by itself** — the apex/`www` reassignment happens only when it is **merged and the next `promote-to-prod` deploys** (custom-domain reconciliation, the same mechanism `demo.` uses). This document is the ops procedure that deploy executes against. Hold the merge until the §1 preconditions are green.

---

## 1. Preconditions — all must be green before you touch DNS

Do **not** start the cutover until every box below is checked. These are the AECI-246 punts (F1–F4) plus the standing deploy gates.

- [ ] **AECI-246 launch-readiness gate signed off** (`docs/PHASE_7_COMPLETION.md` §7).
- [ ] **F1 — Legal counsel review complete.** All four legal pages (`apps/web/src/content/legal/*.md`) have `effective_date` + `counsel_approved_by` + `counsel_approved_on` set and the draft disclaimer removed ("Draft, pending legal review" on three pages, "Pending Legal Review" on the Privacy Policy) (§27 change workflow). The Listing Accuracy Policy's final attorney read is waived (ruling 73, AECI-2315): its fields say so, its notice reads "Draft. This document is a draft and is not yet in force.", and it needs only `effective_date` set and that notice removed. The Review Guidelines are the same since ruling 78 (AECI-2330, December 2, 2026). All six documents take their first effective date on one day (ruling 74). Terms / Privacy / Review Guidelines / Listing Accuracy live and correct.
- [ ] **F3 — Deployed-staging full-surface acceptance passed** (home / search / detail / auth / reviews / requests / admin, with real auth): axe AA + Lighthouse + console-clean + the review-submission / claim-correction / admin-moderation flows.
- ~~**F4 — BrowserStack full real-device sweep + a11y audit passed**~~ Dropped. The BrowserStack lane was removed on 2026-10-10 (AECI-1269) and ADR 0012 is superseded.
- [ ] **Production data is present + correct** in `aeci-app-production` D1 (catalog promoted; reviews seeded/real). `demo`→`prod` promote order per `environments.md` already run.
- [ ] **Deploy gates green on the target commit** — CI `deploy.yml` / `promote-to-prod.yml` passed; the dual SSR+API version gate (`scripts/verify-version.sh`: `/api/version` **and** `/_version` == target SHA) is satisfied on `www.aecintegrations.com`. (Pre-AECI-807 this gate ran against the internal `prod.aecintegrations.com`; that hostname is retired.)
- [ ] **Rollback path confirmed (§6).** The deployed `landing-page` Worker still serves the coming-soon page and the apex/`www` can be reassigned back to it at the DNS layer. (Its source is removed from the repo by the cutover PR but recoverable from git history; the deployed Worker is untouched until a deliberate post-launch `wrangler delete`.)

---

## 2. Provision the launch-only secrets (AECI-246 §F2)

These are unset pre-launch by design — the integrations fail-open/no-op until set. Set them **before** flipping DNS so the first indexed request already pings correctly. CI pushes per-env secrets on the next `promote-to-prod.yml` run (recommended/warn-and-skip; all remain graceful no-ops until set).

| Purpose | Secret(s) | Notes |
|---|---|---|
| IndexNow (7.1) | `INDEXNOW_KEY_PRODUCTION` | Pushed to **both** prod Workers by `promote-to-prod.yml`. No manual file hosting: the SSR Worker serves `<key>.txt` at the site root off the same secret (`server/routes/indexnow-key.ts`), so the file appears as soon as the secret lands. |
| IndexNow send (AECI-1476) | `INDEXNOW_RUNNER_TOKEN_PRODUCTION` | The daily IndexNow request leaves from a GitHub Actions runner (`indexnow-send.yml`, 00:20 UTC), because IndexNow refuses the shared Worker egress IPs. The same GH secret is pushed to `aeci-api-production` as `INDEXNOW_RUNNER_TOKEN` by `promote-to-prod.yml` and presented by the runner. Without it the routes 401 and nothing is sent. Generate with `openssl rand -hex 32`. |
| Transactional email (7.5) | `RESEND_API_KEY` (single shared, un-suffixed), `EMAIL_FROM` | Supabase → Resend custom SMTP configured (`docs/email.md`); required for the waitlist broadcast + review/account emails. |
| Product analytics (7.4) | `POSTHOG_KEY` (+ `POSTHOG_HOST`) | Client-only; CSP `connect-src` already allows PostHog (AECI-89). |
| Data-quality digest (7.6) | `DATA_QUALITY_EMAIL_FROM`, `SUPPORT_EMAIL` | `SUPPORT_EMAIL` is `support@aecintegrations.com` on every tier (it was `DATA_QUALITY_EMAIL_TO` before AECI-1220). The digest sends from production only; cron already scheduled on prod. |
| WAF → Datadog (7.7) | `CF_ANALYTICS_API_TOKEN` | Zone Analytics: Read (AECI-262) — for `aeci.waf.ratelimit.blocked`. |
| Toxicity (Phase 5/6 dep) | `ANTHROPIC_API_KEY_PRODUCTION` | AECI-258; fail-open null until set. |
| Search (prod) | `ALGOLIA_APP_ID`, `ALGOLIA_ADMIN_KEY_PRODUCTION` | **Fail-closed** on prod promote — must be set. |
| Form→Linear pipeline (6.4/6.5) | `LINEAR_API_KEY`, `LINEAR_WEBHOOK_SIGNING_SECRET` | AECI-851. Both un-suffixed, pushed to the prod **API** Worker by `promote-to-prod.yml`, **production only** (a non-prod key files fixture claims as real issues in the shared board). `LINEAR_API_KEY` is **fail-closed** on the prod promote — its absent-key path emits no metric and no log, so a vendor claim routes to nobody and only the 60-minute reconciliation-sweep email notices. The webhook secret is warn-and-skip; without it the Linear→site status sync stops (every delivery 401s). **This row was missing from the original checklist, which is why production launched without either.** |

- [ ] All required secrets set (`gh secret set …`) and a `promote-to-prod.yml` run has pushed them to the prod Workers + passed `/api/health`.

> **Record the `INDEXNOW_KEY` value somewhere you can read it back. Nothing else can.**
>
> Cloudflare and GitHub both store secrets **write-only**. `wrangler secret list` and
> `gh secret list` return names, never values, and the SSR Worker serves the verification
> file only at the exact `/{key}.txt` path. So once the key is set, the only ways back to
> its value are your own password manager or a **key rotation**. Put it in the password manager
> at the moment you generate it.
>
> **Corrected 2026-09-09 (AECI-826).** This sentence used to offer a third route, "the Bing
> Webmaster Tools IndexNow panel". **That route does not exist.** IndexNow never requires
> registering a key with Bing — the engine verifies ownership by fetching `<key>.txt` from our own
> host at submission time — so a key generated outside BWT was never visible there. Verified on
> 2026-09-09: with the property registered, the BWT IndexNow page shows only its introductory copy
> and no key list. **The current production key value is unrecoverable, and rotation is the only
> way back to a known value.**
>
> **Verified 2026-09-08 (AECI-801).** The 2026-07 cutover *did* complete this step, contrary
> to the issue's premise. `INDEXNOW_KEY_PRODUCTION` was `gh secret set` at
> `2026-07-05T14:11:37Z` and has never been updated. `wrangler secret list --env production`
> shows `INDEXNOW_KEY` on **both** `aeci-api-production` and `aeci-web-production`, and the
> 2026-09-07 `promote-to-prod` run (`34070763150`) logs `✨ Success! Uploaded secret
> INDEXNOW_KEY` twice, once per Worker. The two values match by construction: both push
> steps read the same `${{ secrets.INDEXNOW_KEY_PRODUCTION }}` in the same run and pipe it
> with `printf '%s'`, so neither adds a trailing newline. That is the strongest available
> proof of match, because neither store returns a value to compare.
>
> **Why the doubt arose, and the fix for next time.** Every checkbox in this runbook is
> still unticked, so the document records the *procedure* and not the *outcome*. Combined
> with a fail-open integration that logs a handled failure rather than an error, that left
> no way to tell "provisioned" from "silently skipped" without going to the two stores.
> The same shape burned us on the cache-purge secrets (AECI-589). **At the next environment
> cutover, tick these boxes and paste the `wrangler secret list` output into the issue.**

### 2a. Rotating `INDEXNOW_KEY` (AECI-826)

Rotation is a normal operation, not a repair. IndexNow supports it by design — the engine
verifies ownership by fetching `<key>.txt` from our host at submission time, so a new key
becomes valid the moment the SSR Worker starts serving the new file.

**Rotate when you need a key value you can actually read back.** That is the situation
AECI-826 left us in: the 2026-07 key was provisioned correctly and its value was never
recorded, and no store returns it. It is also the only way to test the key *at all* — a
rate-limited submission returns HTTP 429 **before** IndexNow fetches `<key>.txt`, so a wrong
key and a throttle are indistinguishable from our side.

```
openssl rand -hex 16
gh secret set INDEXNOW_KEY_PRODUCTION
gh workflow run promote-to-prod.yml
```

Then approve the run's `deploy-prod-workers` job in the Actions UI. It waits for Chris (AECI-1239).

Then verify the file-serving half by hand — this is the check the key's unreadability used
to make impossible:

```
curl -sI https://www.aecintegrations.com/<newkey>.txt
```

- [ ] Value recorded in the password manager **at the moment of generation**.
- [ ] `promote-to-prod` run pushed it to **both** prod Workers (`aeci-api-production`,
      `aeci-web-production`) — they must match, and they do only because both push steps read
      the same `${{ secrets.INDEXNOW_KEY_PRODUCTION }}` in the same run.
- [ ] `<key>.txt` returns `200` on `www.aecintegrations.com`.
- [ ] `aeci.indexnow.submit{source:runner,outcome:ok}` goes non-zero after the next promote
      and the next 00:20 UTC `indexnow-send` run (`source:cron` before AECI-1476).
      **Nothing before this line proves the channel works.**

**In-flight submissions are unaffected.** URLs live in the `indexnow_queue` D1 table until the
daily send (00:20 UTC from a GitHub Actions runner since AECI-1476) takes them, and the batch route reads
the key from the API Worker at that moment and hands it to the runner — so a rotation between a promote
and the send simply sends under the new key. The runner holds no copy of the key.

---

## 3. Cutover procedure (ordered)

Run top to bottom. Steps 1–3 are config on the prod Worker; step 4 is the DNS flip; step 5 extends the WAF to the new host; step 6 is the broadcast.

1. [ ] **Indexing is ON in config.** The production web Worker ships `ALLOW_INDEXING="true"` (AECI-247/277) — removes `x-robots-tag: noindex`, lets the SEO header set + sitemap go crawlable. Nothing to flip by hand; it takes effect on the deploy below. (Provision the launch-only `INDEXNOW_KEY` secret FIRST per §2 — pinging for a still-noindex site is the bug the secret's absence guards against. The Google Indexing secrets that used to sit here were removed in AECI-747.)
2. [ ] **API points at `www.` in config.** The API Worker ships `PUBLIC_SITE_URL=https://www.aecintegrations.com` (canonical host is `www.` per the ADR 0011 amendment 2026-07-05) so promote-time IndexNow pings + canonical/OG absolute URLs use `www.`. Takes effect on the deploy below.
3. [ ] **Merge the cutover PR, then run `promote-to-prod`** with the standard `COMMIT_SHA`/`DEPLOYED_AT` vars (AGENTS.md version-reporting rule). This deploy applies steps 1–2 **and** reconciles the apex + `www` custom domains onto `aeci-web-production` — **it is the DNS flip** (see step 4). Before it, **verify on the tier's existing served host** — at the time of the cutover this was the internal `prod.aecintegrations.com`, which was unaffected by the apex move; that host has since been retired (AECI-807), so a future re-run of this step has no pre-flip hostname to use and must verify on demo instead: home, search, a detail page, `/legal/*`, `/about`, `/contact` all render; dual version gate green; `robots`/canonical now indexable.
4. [ ] **The apex + www move onto the app** as a side effect of step 3's deploy: `custom_domain: true` on the apex + `www` routes reassigns both hostnames off the (now retired) landing Worker onto `aeci-web-production`. The SSR Worker 301s the bare apex→`www` so the canonical host is `www.` (ADR 0011 amendment 2026-07-05). **After the flip deploys, purge the Cloudflare edge cache** so no stale `www`→apex 301 (≤24h `s-maxage`) lingers and loops against the new direction. (The `LANDING_CF_HEADERS` geo continuity was handled in AECI-275; the app home renders the closing-CTA capture + real OG card per AECI-277 parity.) If you must stage it separately from the code deploy, reassign the custom domains via the Cloudflare dashboard per `environments.md`.
5. [ ] **Extend the WAF host set to the new production host.** The rate-limit and scraper rules on the `aecintegrations.com` zone are **host-scoped** (`docs/waf-rate-limits.md` → Scope) and **DNS does not carry them** — a hostname that starts serving the app is unprotected until its name is added to all three expressions. Run `scripts/ops/2026-09-waf-host-scope/` (snapshot → dry run → `--apply` → `verify.mjs`) and expect `403` scraper / `200` browser on every app host. **This step is the one the 2026-07 cutover omitted** (AECI-659): production ran with no rate limiting and no scraper block for months, and the §5 check below could not have caught it — `aeci.waf.ratelimit.blocked` reads ~0 for "no rules" exactly as it does for "no attacks". Do this before the broadcast, not after.
6. [ ] **Send the waitlist broadcast** (§4) — one-time Resend broadcast to the entire `mailing_list` with the `?ref=waitlist&token=…` link that lights the welcome banner (AECI-243).

---

## 4. Waitlist launch broadcast — drafted, ready to send (AECI-246 AC6)

> Provider is **Resend**, not Loops (the AC wording is stale — AECI-240 / `docs/email.md`). Send to the entire D1 `mailing_list`. Each recipient link carries `?ref=waitlist&token=<per-subscriber-token>` so the on-site welcome banner + `page_views` attribution fire (AECI-243, §11.2). Copy is in AECi editorial voice (`PRODUCT.md`) — trust-first, no hype. Confirm counsel is OK with the launch claims before send.

**Subject:** `AEC Integrations is live — explore the directory`

**Preview text:** `The independent directory of AEC software integrations you waited for.`

**Body (plain-text / Resend template):**

```
Hi there,

Thanks for waiting. AEC Integrations is live.

You can now search and browse the directory of software integrations across
the Architecture, Engineering, and Construction industry — dual-vendor-verified
reviews, AEC-native categories, and no pay-for-placement. Rankings are earned,
never bought.

Explore the directory:
https://www.aecintegrations.com/?ref=waitlist&token={{token}}

A few places to start:
- Search by the tool you already use
- Browse by category, project phase, or audience
- Read reviews that separate product quality from onboarding experience

As a founding subscriber you'll see a short welcome when you arrive. If you spot
a missing integration or an inaccuracy, there's a request/correction path on
every listing — we'd genuinely like to hear it.

— The AEC Integrations team

You're receiving this because you joined the waitlist at aecintegrations.com.
Unsubscribe: {{unsubscribe_url}}
```

- [ ] Broadcast reviewed (copy + counsel + unsubscribe/CAN-SPAM footer) and sent via Resend.

---

## 5. Post-cutover verification

- [ ] **The app serves the public home** — `https://www.aecintegrations.com` returns the Angular SSR home (not the coming-soon page), and `https://aecintegrations.com` 301s to it (canonical host is `www.`).
- [ ] **Dual version gate** — `/api/version` and `/_version` both report the target SHA (stale-SSR guard, AGENTS.md).
- [ ] **Indexable** — `curl -sI https://www.aecintegrations.com/` (the served host) shows no `x-robots-tag: noindex`; `/robots.txt` + `/sitemap.xml` are present and reference `www.`; canonical/OG are absolute `www.` URLs (the apex 301s to `www.`, verified above).
- [ ] **IndexNow fired** — a promote (or the first crawl-worthy write) buffers URLs into `indexnow_queue`, and the next daily send (00:20 UTC from the `indexnow-send` GitHub Actions run since AECI-1476; 00:05 from the cron before) records `aeci.indexnow.submit{source:runner,outcome:ok}`; the `<key>.txt` file resolves at the root. **Wait for the next 00:20 UTC run before reading it** — since AECI-826 the promote itself makes no submission. **Absence of that metric does not mean the key is missing** (AECI-801): the drain emits nothing when `INDEXNOW_KEY`/`PUBLIC_SITE_URL` are absent and nothing when the buffer is empty, plus the metrics transport itself can be silent. Read it beside `aeci.indexnow.drain`, which is emitted on **every** run and so distinguishes "quiet" from "dead". Check the secret at the store per §2; use this metric only to confirm a submission that did happen was accepted, and see §2a if you need to prove the key value itself.
- [ ] **Analytics + email** — a PostHog pageview lands with `locale`/`theme` dims; a test transactional email sends via Resend; the 04:00 UTC data-quality digest arrives next cycle.
- [ ] **Field CWV** — Datadog RUM (the `aeci` app, us5) shows field LCP/CLS/INP within budget on real production traffic (re-read after a day of real sample — `PERFORMANCE_AUDIT.md`). *(ADR 0024 dual-run: PostHog `$web_vitals` is the second source and the eventual sole one — captured on the Tier 2 anonymous slice, so it covers every visitor including DNT/GPC. Datadog RUM is deleted at AECI-651; read whichever is live.)*
- [ ] **WAF** — `scripts/ops/2026-09-waf-host-scope/verify.mjs` reports `403` scraper / `200` browser on every app host (this is what §3 step 5 enables — the metric below cannot substitute for it), then within ~2 h `aeci.waf.ratelimit.blocked` reports for the `www.` host (the AECI-262 cron host-scopes on `PUBLIC_SITE_URL`); legitimate review/request submits are not throttled.
- [ ] **Welcome banner** — arriving via a `?ref=waitlist&token=…` link shows the dismissible banner and logs attribution to `page_views`.

---

## 6. Rollback

There is **no automatic rollback** — but the flip is reversible at the DNS layer within minutes if go-live goes wrong:

- **Revert the apex + www** custom-domain routes back to the landing Worker — restores the coming-soon page. **The landing Worker's SOURCE (`apps/landing`) is removed from the repo, but the deployed `landing-page` Worker persists on Cloudflare** (removing the source does not undeploy it), so the reassignment is a dashboard/DNS action and works for the whole rollback window. Do this first if the app home is broken at the apex. (Only after go-live is stable and rollback is no longer wanted should the `landing-page` Worker be intentionally decommissioned with `wrangler delete` — a separate, deliberate step, NOT part of this cutover.)
- **Re-set `ALLOW_INDEXING="false"`** on prod web and re-deploy if you need to pull the app back out of the index while you fix forward (then request re-crawl once resolved).
- **Hold the broadcast** — do not send §4 until the apex is confirmed healthy (§5); an unsent broadcast is the cheapest rollback.
- Landing lead-capture (`feedback`/`mailing_list`) already writes to D1 via the API Worker (AECI-257), so subscriber capture survives either side of the flip.

---

## 7. Appendix — why the order matters

- **Indexing + `PUBLIC_SITE_URL` before the apex move** so the very first apex request is already crawlable and pings the correct host — avoids a window where the app is at the apex but still `noindex` or pinging `prod.`.
- **`demo` promote before `prod`** (already done pre-launch per `environments.md`) so `demo.aecintegrations.com` reassigns cleanly off the old production Worker without downtime.
- **Broadcast last** so no subscriber can arrive before the apex serves the app.
