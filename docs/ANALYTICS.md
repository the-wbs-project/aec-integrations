# Product Analytics

**Status:** the source of truth for AECi's **product** analytics — the event
catalogue, the naming and privacy rules, the activation funnel, and the identity
model. Introduced by AECI-649 (§AW8 of `POSTHOG_MIGRATION_SPEC.md`).

**Scope.** This is the product companion to [`OBSERVABILITY.md`](./OBSERVABILITY.md).
The split is by question, not by vendor — both land in PostHog:

| Ask | Doc |
|---|---|
| "Is the system healthy?" — logs, metrics, errors, alerts, crons | `OBSERVABILITY.md` |
| "Are people getting value?" — events, funnels, retention, flags | **this file** |

The third surface is the `page_views` D1 table + `/admin` (§14.2), which needs
**no consent banner** and sees the Cloudflare request context PostHog cannot. It
honours DNT/GPC by storing an anonymous counter row (§5, AECI-1386).
When the two disagree on a count, `page_views` is the authoritative number and
PostHog is the authoritative *funnel* — see "Consent shapes every number" below.
Cloudflare's own record of every request at the edge is kept in R2 by Logpush
(§11a, ADR 0045), from 2026-10-22, when AECI-1447 started the jobs. It is a store only: the Ray ID join to `page_views`, the daily
rollup and consent tiers proposed in
[`design/edge-log-and-page-views.md`](./design/edge-log-and-page-views.md) are
deferred.

---

## 1. Naming conventions

These describe what the codebase already does. AECI-649 codified them rather
than changing anything, because the only alternative was renaming shipped
events, and that is the one thing you must not do.

- **Events are `snake_case`, `object_verb`.** `product_viewed`, not
  `viewProduct` or `Product Viewed`. The object first is what makes the event
  list sort into something readable once there are forty of them.
- **Properties are `snake_case`.** `results_count`, not `resultsCount`.
- **Never rename a shipped event.** PostHog has no rename-and-backfill. A rename
  does not move history — it **splits the series**, so every funnel, insight and
  alert built on the old name silently stops counting on deploy day while the
  chart still renders. If a name is wrong, the cheap fix is to leave it and
  document what it means; the expensive fix is to add the new name, run both,
  and retire the old one on a stated date.
- **Feature-flag keys are `kebab-case` and feature-scoped** (AECI-650). Different
  namespace, different convention, deliberately — so a flag key never reads like
  an event name.

## 2. Never in a property

**Record identifiers and shapes. Never contents.** A property is a
long-retained, queryable, exportable string attached to a person. Treat
every one as if it will be read by someone who should not have seen it, because
eventually it will be.

| Never send | Send instead | Why |
|---|---|---|
| Review body text | `product_id`, `review_id` | Free text is unbounded, may quote a vendor, and is the thing a review-moderation dispute turns on. Read it from D1 with an audit trail. |
| Reviewer or claimant email address | nothing, or the Supabase `user.id` via `identify()` | An email is a direct identifier. `identify()` already links the person; duplicating the email into a property makes it searchable by anyone with project read. |
| Request / correction description text | `request_id`, `target_type`, `slug` | Same as review bodies. The description frequently names individuals at a vendor. |
| Vendor contact names, phone numbers | `vendor_id` | Direct identifiers with no analytical use. |
| Anything from a form the user typed | the outcome of the submission | If you find yourself wanting the input, what you actually want is a funnel step. |
| A raw URL containing a token | the route pattern | Unsubscribe, digest-mute and magic-link URLs carry credentials. The SDK's own URL properties are scrubbed for you: a `before_send` hook (`apps/web/src/app/analytics/posthog-url-sanitizer.ts`) strips the `token` query parameter from `$current_url`, `$referrer`, `$pathname`, their `$initial_*` copies and the `$session_entry_*` copies the SDK puts on every event of a session. It also removes a `token` held inside the path of a `return` or `next` parameter, which is how the claim offer sign-in round trip carries it (AECI-2428). It also strips every `ng.form*` parameter, the name Signal Forms gives a field, so a form answer that reached the address never reaches PostHog (AECI-1919). A `return` or `next` value that is a bare product page becomes `/products/:slug`, because only the signed-out "Add to my stack" button sends one (AECI-2550, §4 "My stack events and the page address"). It does not scrub a URL you put in a property of your own. |

**The "How did you find us?" follow-up is form input (AECI-1063).** The channel
enum may ride an event as `found_via`. The free-text answer (`found_via_detail`)
never does: not in an event, not in audit metadata, and not in the PostHog Logs
forward. It stays in D1. §11b is the contract.

**One grandfathered exception: `search_performed.query`.**

This one *is* the search term the visitor typed, and it ships. It is documented
here rather than quietly tolerated because it is a real exception to the rule
above, and the reasoning has to survive the next reader:

- It is the single highest-value analytics property AECi has. "What did people
  search for and not find" is the demand signal the whole catalogue-growth loop
  runs on, and there is no identifier-shaped substitute for it.
- It is consent-gated (Tier 3 — see §5), so it is only ever recorded for a
  visitor who accepted the banner.
- It is a search term for **software integrations**, not a health condition or a
  legal question. The sensitivity profile of the corpus is genuinely low.

That is the whole case. It does not generalise: it is not a licence to send
other free text, and a second exception needs its own written argument here.

## 3. Required context

Two dimensions ride **every** event, merged in by `analyticsDimensions()`
(`apps/web/src/app/analytics/analytics-dimensions.ts`) for custom events and
registered as PostHog super-properties before the first auto-pageview:

- **`locale`** — from `<html lang>`, set by the SSR Worker's URL-prefix locale
  dispatch. `en-US` today.
- **`theme`** — from `<html data-theme>`. Always `light` today (dark was removed
  in AECI-226) and emitted anyway, so the schema is already correct on the day
  dark returns with the Stage 2 vendor portal.

Beyond those, an event carries the identifiers needed to join it back to the
catalogue and nothing else. If a property is not going to be used in a
breakdown, a filter, or a funnel step definition, it should not be sent.

## 4. Event catalogue

Every shipped product event. **A new event is not shipped until it has a row
here** — see §7.

| Event | Fired from | Properties | Notes |
|---|---|---|---|
| `$pageview` | automatic (`capture_pageview: 'history_change'`) | PostHog defaults + the two super-properties | Covers SPA navigations, because the Angular Router drives `history.pushState`. Consented visitors only. |
| `$identify` | automatic, on `identify(user.id)` after consented sign-in (AECI-649) | PostHog defaults | The Supabase user id and nothing else — **never** the email (§2). Consent-gated: a signed-in visitor who declined, or who sends DNT/GPC, stays anonymous. |
| `$groupidentify` | automatic, on `group('vendor', vendor_id, { name })` at vendor-dashboard entry | `vendor_id`, `name` | The B2B piece — it is what makes "how many **vendors** activated" answerable. One vendor with four seats is one activated vendor. |
| ~~`app_started`~~ | **Retired 2026-12-17 (AECI-2568). Not sent at any tier.** Was: app bootstrap (AECI-643) | the two dimensions | Was **Tier 2**: it fired for every visitor before consent and under DNT/GPC, carrying the page address and referrer. The Privacy Policy limits pre-consent telemetry to error reports and performance measurements, and this was neither. No reader was left: AECI-1460 removed the digest and `/admin/overview` reads on 2026-10-23. Production holds rows from 2026-09-07 until this change was promoted to production, and none after. The note below is history. |

**`app_started` was read back, and what it means is narrower than it looks (AECI-870).**
History only: the event was retired on 2026-12-17 (AECI-2568), so nothing below describes a live signal.
For "does the bundle run in real browsers", read D1 `page_views.browser_evidence` (`ran` / `interacted`, AECI-1713).
As-built 2026-10-23 (AECI-1460): neither the digest nor `/admin/overview` reads it any more, and
`posthog-query.ts` and `posthog-browser-starts.ts` are deleted. Read it in PostHog. What it means, below, still holds.
`apps/api/src/lib/posthog-query.ts` counts it for the digest's UTC day and this
environment's `$host`, and both the email and the `/admin/overview` measurement
envelope print it as **"browser starts"**, beside the `$pageview` figure and never
summed with it.

- **What it means.** A successful execution of the browser bundle. A `curl`, a
  headless fetch or a proxy pool that never runs JavaScript cannot produce one,
  which is what makes it the only client-side figure a request-shaped residual
  cannot be inflated into.
- **What it does not mean.** It is **not a person count** and no surface may turn
  it into one. Tier 2 runs `persistence: 'memory'`, so every full page load mints
  a fresh anonymous distinct id and PostHog resolves a fresh person behind it —
  measured over Sep 7–10 2026, persons ≈ starts. It is also **not proof of
  humanity**: a real headless browser produces a start, and about one start a day
  is tagged `AI Agent` by PostHog's own `$virt_traffic_type`.
- **It has a blocker-shaped hole.** The client posts straight to
  `us.i.posthog.com` with no reverse proxy, so any browser running a tracker
  blocker emits nothing at all. Treat it as a floor with an unmeasured gap, never
  as a census.
- **It exists in production only from 2026-09-07.** The event reached prod with
  the Stage 2 promote; there are zero production rows before that date. A
  year-over-year or month-over-month comparison across that boundary is not a
  trend, it is the deploy.
- **The numbers it started at.** Sep 7: 24 · Sep 8: 21 · Sep 9: 34 · Sep 10: 21,
  on `www.aecintegrations.com`. The D1 unresolved residual on Sep 8/9/10 was
  364 / 699 / 680, so non-operator bundle executions were 2–5% of the headline.
  That gap is the finding, and it is why the two are printed as separate
  observations with no arithmetic between them.
| `search_performed` | `search-controller.ts`, once per distinct non-empty query when the root stats settle | `query`, `results_count`, `results_products`, `results_vendors`, `filters_applied[]`, `status`, `duration_ms`, `results_bucket` | The empty initial `/search` load is skipped. `status` / `duration_ms` / `results_bucket` arrived in AECI-643, absorbing the `aeci.search.query` Datadog RUM action (§3.9), which AECI-651 then deleted — so this event is the only carrier, and search *latency* is now a consented-slice number where RUM saw every search. The header autocomplete has its own event, `autocomplete_searched`, so this one keeps meaning one `/search` search (AECI-717). `results_products` / `results_vendors` split the federated total, because 8 hits being 8 products or 8 vendors are different demand signals. Only two indexes: `/search` does not search integrations. |
| `autocomplete_searched` | `autocomplete-controller.ts` via `search-autocomplete.ts`, once per debounced Algolia round-trip from the header search box (AECI-717) | `status`, `duration_ms`, `results_bucket`, `superseded` | Restores the autocomplete half of the retired `aeci.search.query` RUM action, which `search_performed` never covered. A distinct event so `search_performed` still counts one `/search` search, the funnel's first step (§6). Tier 3: consented slice only. **No `query`**: the §2 exception is `search_performed.query` alone. `duration_ms` is the **client round-trip** around the Algolia call, not `processingTimeMS`, so it is not comparable with `search_performed.duration_ms`. It is `0` on error. `results_bucket` buckets the true total `nbHits`, not the five-per-entity suggestion lists. A response that was never shown still fires, with `superseded: true`, because it was a real query with real latency. That covers a newer query overtaking it, a cleared box, and leaving the page. Filter `superseded = false` for the suggestions a visitor saw. Volume is about one event per typing pause, not per keystroke (180 ms debounce). |
| `product_viewed` | `products/product-detail.ts` (`afterNextRender`) | `product_id`, `source` | `source` is `search` / `browse` / `direct`, derived from the previous in-app route. |
| `integration_viewed` | `products/products-pair.ts` (`afterNextRender`), once per pair-page render (AECI-935) | `product_a_id`, `product_b_id`, `source` | The pair page's view event. The two ids are in canonical order (`canonicalPairIds`), so both URL orientations emit the same pair, and `product_a_id:product_b_id` equals the pair `source_entity_id` on `external_link_clicked`. `source` is derived like `product_viewed`'s. It is the consented-slice denominator for pair-page outbound clicks, **never a total**: pair-page volume comes from `page_views`. Events before AECI-935 do not exist; the old `integration_id` shape never fired after AECI-294. |
| `external_link_clicked` | the `[aecTrackExternalLink]` directive on outbound detail-page anchors | `destination`, `source`, `owner_vendor_id`, `link_origin`, `source_entity_type`, `source_entity_id`, `link_purpose` | **The one that matters most.** The outbound click to a vendor is what the product actually sells; see §6. `source` is `product_detail`, `vendor_detail`, `vendor_detail_social` or `pair_detail`. The five ownership properties arrived in AECI-933 and are always present: an unknown owner is `null`, never omitted. A pair's `source_entity_id` is its canonical `a:b` key. The values and the owner rule per surface are `VENDOR_PERFORMANCE_SPEC.md` §3.2. Events before AECI-933 shipped carry only `destination` and `source`. Since AECI-940 a GitHub Actions job exports the event daily, as totals only, to `outbound_click_daily` in D1 for the vendor Performance report (`VENDOR_PERFORMANCE_SPEC.md` §3.8). It counts production (`$host` = `www.aecintegrations.com`), PostHog's bot verdict and the §9 internal-user filter, which removes the operator only. Vendor staff clicking their own links stay in the count. The project key is public, so anyone can send this event with any properties. The export bounds it (malformed groups fold into `unattributed`, a day is cut at 5,000 rows, a row naming an id not in the catalog is dropped), and click totals are never presented as unforgeable the way server-counted views are. |
| `review_submitted` | `reviews/review-form.ts` on submit success | `product_id` | Body text deliberately absent (§2). |
| `review_update_submitted` | the "Add an update" form on `/account`, on submit success (AECI-1613) | `product_id`, `rerated` | `rerated` is `true` when the update carries new ratings. Body text deliberately absent (§2), as for `review_submitted`. A consented-slice count: `review_updates` is the full count. |
| `stack_item_added` | `account/stack/my-stack-store.ts`, when a My stack save succeeds: "Add a product" on `/account/stack` (AECI-2218), and each item its Undo saves again. **Since AECI-2550 (2026-12-15) a save from the product hero sends nothing**, nor does the hero's save after sign-in: see "My stack events and the page address" below | `surface`, `first_save`, `item_count`, `group_count` | `surface` is `stack_page`. `product_page` events before 2026-12-15 came from staging only, and none reached PostHog (My stack was off on demo and production). `first_save` is `true` when the first-save notice showed with this save (`MY_STACK_SPEC.md` §6). The counts are the list's size after the save. **Counts only:** never the product id, a group id or a group label (`MY_STACK_SPEC.md` §4.4, §5). `Analytics` copies each key by name, so a wider object cannot leak one. A consented-slice count: `stack_items` is the full count, read as counts only (§4.2). |
| `stack_edited` | `account/stack/my-stack-page.ts`, when an edit on `/account/stack` succeeds (AECI-2218). The product hero's "Remove from my stack" and its group moves (`item_removed`, `item_moved`, AECI-2508, AECI-2565) call it too, but send nothing since AECI-2550 | `change`, `item_count`, `group_count` | `change` is `item_removed`, `item_moved`, `group_created`, `group_renamed`, `group_deleted` or `groups_reordered`. The counts are the list's size after the edit. Counts only, as `stack_item_added`. Never the label typed or the group moved. |
| `stack_deleted` | `account/stack/my-stack-page.ts`, when "Delete my stack" is confirmed and succeeds (AECI-2218) | `item_count`, `group_count` | The counts are what was deleted. Counts only. |
| `stack_downloaded` | `account/stack/my-stack-page.ts`, on a click of "Download CSV" or "Download JSON" (AECI-2218) | `format`, `item_count`, `group_count` | `format` is `csv` or `json`. It counts clicks, not completed downloads. Counts only. |
| `stack_totals_switch_changed` | `account/stack/stack-totals-control.ts`, when the vendor-totals control ("Leave me out" / "Count me in") saves (AECI-2218, AECI-2501) | `excluded` | `excluded` is the new value. The name predates the control, which replaced a switch. `profiles.stack_excluded_from_totals` is the full state. |
| `stack_filter_changed` | `account/stack/stack-browse-filter.ts`, when "Works with my stack" on `/products` or a taxonomy page is turned on or off, or a group is ticked or unticked (AECI-2219, AECI-2564) | `enabled`, `scope`, `item_count`, `group_count` | `enabled` is the filter's new state. `scope` is `stack`, `group` or, since AECI-2564 (2026-12-16), `groups`: whether it matches against the whole stack, one group or several, never which groups or how many. The "any" or "all" choice and the "Most matches with my stack" sort send nothing. The counts are the list's size. **Counts and on/off only:** never a product id from the list or the match set, a group id or a group label (`MY_STACK_SPEC.md` §4.4, §5). The match count each row shows sends nothing. `Analytics` copies each key by name. |
| `onboarding_completed` | `welcome/welcome.ts` on save, and `account/account.ts` on the first "About you" save while onboarding is pending (AECI-1296) | `source`, `company_type`, `company_size`, `primary_role`, `audience_count`, `found_via` | `source` is `welcome` or `account`. **Since AECI-2208 (2026-11-26)** it carries `found_via`: the "How did you find us?" channel from the About you form, on `/welcome` or `/account`, or `null`. Never the follow-up text (§11b). The answers are the stored slugs (`ACCOUNT_ONBOARDING_SPEC.md` §2.1) or `null`. `undisclosed` ("I'd rather not say") is a legal slug and differs from `null` (not answered). **The firm name and LinkedIn URL are never sent** (§2): `Analytics.onboardingCompleted` copies the allowed keys only. A consented-slice count: `profile_details.onboarding_completed_at` is the full count. |
| `onboarding_skipped` | "Skip for now" on `/welcome`, and "Not now" on the `/account` onboarding card (AECI-1296) | Same keys as `onboarding_completed` | The answers are `null` and `audience_count` is 0, because a skip stores none. `profile_details.onboarding_skipped_at` is the full count. |
| `claim_requested` | `requests/request-form-body.ts` (the claim page and drawer) and `shared/claim-dialog/claim-dialog-flow.ts` (the claim dialog, AECI-1293), on submit success | `target_type`, `slug`, `request_id`, `confirmation_required`, `found_via` | See the deviation note below. From AECI-1293 to AECI-1365 (2026-10-12 to 2026-10-15) the event also carried `plan_interest` (`free`, `managed`, `not_sure` or `none`). AECI-1365 removed the plan question, so events after it carry no key. **Since AECI-1435 (2026-10-21)** it carries `confirmation_required`. `true` means the claim waits on the emailed link, so the event counts a submit, not a sent claim, and `request_id` is the pending id the claim takes on confirm. `claim_confirmed` counts the clicks. Events before 2026-10-21 carry no key and were all sent claims. **Since AECI-1063 (2026-10-29)** it carries `found_via`: the "How did you find us?" channel, or `null` when not answered. Only the allow-listed enum is copied, never the follow-up text (§11b). Events before 2026-10-29 carry no key. |
| `claim_confirmed` | `claims/claim-confirm.ts`, when the "Confirm and send" button on `/claims/confirm` gets an answer (AECI-1435) | `kind`, `outcome` | `kind` is `claim`, `listing`, or `null` when the link resolved to nothing. `outcome` is `confirmed`, `already_confirmed`, `rejected`, `expired`, `not_found`, `gone` or `error`. `rejected` (2026-10-21) is a claim the AECI-1420 account check refused at confirm. Never the token, the email, or the other company's name (§2). The URL's `token` is stripped by the `before_send` sanitizer. Funnel: `claim_requested` with `confirmation_required: true` → `claim_confirmed` with `outcome: confirmed`. `request_confirmations` and `vendor_requests` are the full count. |
| `claim_dialog_step` | `shared/claim-dialog/claim-dialog-flow.ts`, once each time a step is shown, including the first (AECI-1293, `VENDOR_PROGRAM_PAGE_SPEC.md` §15.7) | `step`, `page`, `entry`, `path` (optional) | `step` is `find`, `you`, `comments` or `done`. AECI-1365 (2026-10-15) removed the `plan` step, so read events before and after it apart. `page` is `vendor_program`, `docs_plans` or, since AECI-1474 (2026-10-24), `list_your_product` (`/vendor-program/list-your-product`). `entry` is the control that opened the dialog: a `plan_cta_clicked` placement, or `list_page` for the listing request page, which embeds the flow and opens it on the typed-in You step. There the first event is `step: you`, `path: typed`, with no `find` before it. `path` is `found` (a catalog listing) or `typed` ("Not listed? Ask us to add it", "Type it in" until AECI-1705), absent on `find`. Never the search text, a typed name, a website or an email (§2). Funnel: `find` → `you` → `comments` → `done`, split by `entry` and `path`. Since 2026-10-24 an open on `/vendor-program?vendor=` starts at `you` with `path: 'found'` and emits no `find` (`VENDOR_PROGRAM_PAGE_SPEC.md` §2.4), so count opens with `plan_cta_clicked`, not with `find`. |
| `listing_requested` | `shared/claim-dialog/claim-dialog-flow.ts`, when `POST /api/requests/listing` answers 201 (AECI-1293) | `page`, `confirmation_required`, `found_via` | A typed-in listing request. `page` is `list_your_product` when it came from the listing request page (AECI-1474), so those submits split from the dialog's. Only the page: the name, website and email never leave the form (§2). It carried `plan_interest` too until AECI-1365 (2026-10-15) removed the plan question. The `listing_requests` table is the full count. **Since AECI-1435 (2026-10-21)** it carries `confirmation_required`, as `claim_requested` does. **Since AECI-1063 (2026-10-29)** it carries `found_via`, as `claim_requested` does (§11b). |
| `correction_requested` | `requests/request-form-body.ts` on submit success | `target_type`, `slug`, `request_id` | Same. |
| `mailing_list_signup` | the shared signup band + `/updates`, on every successful submit | `source`, `found_via` | `mailing_list_band` / `updates_page`; `home_closing_cta` is a retained value the home no longer emits (AECI-1564). **Since AECI-2426 (2026-12-07)** re-submitting an address already on the list is counted too: the API answers it like a new signup, so the page cannot tell them apart. The audience panel counts subscribers from `mailing_list` rows, so its numbers are unchanged. **Since AECI-1063 (2026-10-29)** it carries `found_via`: the "How did you find us?" channel, or `null`. Never the follow-up text (§11b). The feedback form's opt-in subscribe fires no event. |
| `plan_cta_clicked` | `shared/plan-cta/` (the button pair, the plan cards, the rail card, the phone bar and the closing panel), on the vendor guide's Plans page (`/docs/vendors/plans`) and the vendor program page (`/vendor-program`, `VENDOR_PROGRAM_PAGE_SPEC.md` §9) | `plan`, `placement`, `page` | **Since AECI-1293 every tracked button opens the claim dialog** (`VENDOR_PROGRAM_PAGE_SPEC.md` §15): `plan` is `free` for "Claim your listing" (the hero, the Free card, the closing panel). It is `managed` for the Managed card, the rail and the phone bar, labelled "Start with Managed" until E8.2 retired that label on 2026-10-19. They now read "Claim your listing" too. It preselected Managed in the dialog until AECI-1365 removed the plan step; it now opens the same dialog as "Claim your listing". Before 2026-10-12, `managed` counted "Talk to us about Managed" clicks, which opened the plan inquiry dialog; read the two periods apart. The "Questions? Contact us" text link, a plain link to `/contact`, is not tracked. It replaced the inquiry link on 2026-10-19 (E8.1). A signed-in vendor's "Go to your portal" is not tracked. `placement` is `top` (the button pair under the docs intro or in the vendor program hero), `card` (a plan card), `rail` (the sticky rail card, docs Plans page only since 2026-10-12), `mobile_bar` (the bar fixed to the bottom of a phone screen), or `bottom` (the closing panel). `page` is `docs_plans` or `vendor_program` (AECI-1288). It exists to compare placements and pages. It counts dialog opens, not claims: `claim_dialog_step` follows each open through the steps, and `claim_requested` / `listing_requested` count the ones sent. |
| ~~`plan_inquiry_submitted`~~ | Removed 2026-10-19 (E8.1, AECI-1398). Was `shared/plan-inquiry/plan-inquiry-form.ts`, when `POST /api/plan-inquiries` answered 201 (AECI-1279) | `topic`, `placement`, `page` (optional) | **Removed 2026-10-19 (E8.1):** the form, its route and the event are gone, so no event fires after that date. Read past events with the AECI-1279 text: `topic` is `managed`. `placement` is the "Questions about Managed or pricing? Talk to us" link that opened the dialog (`top`, `card` or `bottom` since AECI-1293; before it, any `plan_cta_clicked` value) or `contact` (the form on `/contact?topic=managed`). `page` is the page that button sat on, `docs_plans` or `vendor_program`. The `/contact` form sends no `page` key (AECI-1288). No typed field is sent (§2). A consented-slice count: the `plan_inquiries` table was the full count until migration `0091` dropped it on 2026-10-27 (AECI-1403). Since AECI-1293 `plan_cta_clicked{plan:managed}` opens the claim dialog, not this form, so it is no longer this event's denominator. |
| `deployment` | CI (`scripts/ci/posthog-deploy-marker.sh`, AECI-640) | `env`, `service`, `version`, `deploy_kind`, `app`, `workflow`, `run_url` | Not a user event — `$process_person_profile: false`, `distinct_id: aeci-ci`. It exists so "which deploy introduced this" is a query rather than a memory. |
| `chat_message_gated` | `apps/agent/src/lib/chat-guard.ts`, once per message the internal catalog chat Worker guards (AECI-2490, AECI-2492) | `conversation_id`, `submission_id`, `outcome`, `refusal_reason`, `http_status`, `message_chars`, `prior_turns`, `gate_ran`, `gate_decision`, `gate_reason`, `gate_error_type`, `gate_duration_ms`, `on_topic`, `instruction_attack`, `question_type`, `question_type_confidence`, `gate_input_tokens`, `gate_cost_usd` | Not a user event: `$process_person_profile: false`, `distinct_id: aeci-agent`, plus `app`, `service`, `env`, `version`. The Clef-flash gate's scores and decision, and the input caps. **Never the message text** (§2): only its length. `outcome` is `admitted`, `refused` or `rejected`. `rejected` is a send Flue refused, or one the guard answered 503 because it could not check the software list against the catalog (AECI-2667, `http_status: 503`, `gate_ran: false`). A refused message has `submission_id: null` and no `chat_question_settled`. Pair the two events on `submission_id`. `conversation_id` is the random id the test page mints, not a person. Every agent tier, production included, reports to the dev project `aec-integrations-dev` while Phase A is internal. |
| `chat_answer_checked` | `apps/agent/src/routes/check.ts`, once per checker each time the internal catalog chat test page or the eval suite asks for an accuracy check of a settled answer (AECI-2496) | `conversation_id`, `submission_id`, `checker`, `model`, `verdict`, `error_type`, `unsupported_count`, `claims_checked`, `evidence_count`, `answer_chars`, `duration_ms`, `input_tokens`, `output_tokens`, `cost_usd` | Not a user event, as `chat_message_gated`. `checker` is `clef` or `sonnet`. `verdict` is `pass`, `fail` or `error`. Cost is the checker's own, at list price: Clef input tokens, or Sonnet's usage. **Never the answer or the unsupported claims** (§2): only their counts. Pair with `chat_question_settled` on `submission_id`. Dev project only, as `chat_message_gated`. |
| `chat_question_settled` | `apps/agent/src/lib/usage-observer.ts`, from Flue's runtime events, once per question when its submission settles (AECI-2492) | `conversation_id`, `submission_id`, `agent_name`, `outcome`, `error_type`, `started_at`, `latency_ms`, `time_to_first_token_ms`, `model`, `effort`, `model_calls`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_write_tokens`, `total_tokens`, `cost_usd`, `input_cost_usd`, `output_cost_usd`, `cache_read_cost_usd`, `cache_write_cost_usd`, `tool_count`, `tool_names`, `tool_calls`, `usage_complete` | Not a user event, as `chat_message_gated`. Tokens and cost are summed from Flue's per-turn usage. The answer's own steps come from Flue's durable `response.usage`, so they survive a Durable Object restart. `usage_complete` is false after a restart mid-answer: a compaction call before it, `model_calls` and the latencies may then be short (AECI-2667). Cost is Flue's estimate at catalog list price, not the AI Gateway bill. `model` is the id the binding received: `anthropic/claude-sonnet-5.5`, or `anthropic/claude-opus-5.5` for the test page's comparison column (AECI-2557). `effort` is `low`, `medium` or `high`, or null when Flue sent none. `tool_calls` holds each lookup's name, `duration_ms` and `is_error`, never its arguments or result. **No question or answer text** (§2, catalog chat plan question 18). `error_type` is a code, never an error message. Dev project only, as `chat_message_gated`. |

**Documented deviation — the claim/correction identifier.** The Stage 1 spec
§14.1 names `vendor_id` / `product_id` on these two events. The request form
holds only `(target_type, slug)` by design and the submit response returns only
`request_id` — the client never sees the UUID. So the events record the honest
client-available identifier. The slug is 1:1 with the entity and joins back
fine; resolving the UUID would cost a round-trip for no analytical gain.

### My stack events and the page address (AECI-2550)

The Privacy Policy says "neither your list nor your group names are sent to our search
provider or our analytics provider". The `stack_*` properties are counts, but posthog-js
adds the page address to every event (`$current_url`, `$pathname`, `$referrer`, the
`$session_entry_*` and `$initial_*` copies). Until AECI-2550 a save on `/products/<slug>`
therefore told PostHog which product the reader saved. These rules keep the sentence true.

1. **A `stack_*` event is sent only from a page that shows no single product.** The
   allowlist is `/account/stack`, `/account`, `/products` and the four taxonomy browse
   pages (`/categories/:slug`, `/audiences/:slug`, `/phases/:slug`, `/trades/:slug`).
   Anywhere else the `before_send` step `scrubStackEvent`
   (`apps/web/src/app/analytics/posthog-stack-scrubber.ts`) drops it. Scrubbing the
   address on a product page is not enough. The `$pageview` and `product_viewed` a second
   earlier name the product, and `$pageview_id`, `$session_id` and the time join them.
2. **An allowed stack event reports a route template.** `$current_url` and `$pathname`
   become the template with no query string (`/categories/:slug`). The referrer,
   session-entry, previous-page and first-touch URLs are removed from it.
3. **Every stack event goes through `Analytics.captureStack`, and its name starts with
   `stack_`.** The scrubber keys on the name. `posthog-stack-scrubber.spec.ts` reads the
   source and fails when a `stack*` method, or My stack code, skips that path.
4. **A return path to a product page is a template.** A signed-out "Add to my stack"
   opens the sign-in dialog over the product page (AECI-2477). The dialog sends no event
   and does not change the address. Its methods come back through
   `/auth/callback?return=/products/<slug>`. With no script the button is a link to
   `/auth/login?return=/products/<slug>`, and so is the product page's "Sign in again"
   after a session ended (AECI-2551). The header "Sign in" on a product page sends the
   same `return`. The URL sanitizer reports every `return` (or `next`) value that is a
   bare product page as `/products/:slug`, on whichever page carries it. The dialog
   opened from "Add to my stack" names the product, so its panel carries `ph-no-capture`.
5. **No automatic capture can see a stack control.** Heatmaps and dead clicks are off
   before consent. They record where a visitor clicked, which is usage data, and the
   Privacy Policy says that depends on consent. Until AECI-2550 nothing held them back,
   so the production project's setting sent them for every visitor. `TIER_2_OPERATIONAL_CONFIG`
   sets both to `false`, and `TIER_3_PRODUCT_ANALYTICS_CONFIG` sets both to `null`, which
   hands them back to the project setting (posthog-js's `set_config` skips `undefined`,
   so `null` it must be). After consent they follow the project setting (production
   has heatmaps on), except on a product page
   (`/products/:slug`) and `/account/stack`. There the `before_send` step
   `scrubPrivatePageCapture` (`posthog-heatmap-scrubber.ts`) drops them. A heatmap
   ignores `ph-no-capture`, so the page is the test. This rests on `posthog-js@1.393.0`
   (`src/heatmaps.ts`): each point is buffered under the page address it was taken on,
   and the buffer leaves only as one `$$heatmap` event through `capture()`, so
   `before_send` sees it. The step removes each private-page entry from
   `$heatmap_data`, drops the event when none is left, and scrubs each kept address as
   the URL sanitizer scrubs `$current_url`. It drops a `$dead_click`, `$rageclick` or
   `$autocapture` whose `$pathname` is a private page. The SDK's own dead-click check
   also skips anything inside `ph-no-capture`. A posthog-js upgrade that changes how
   heatmaps are sent must re-check this, and `my-stack-analytics.spec.ts` fails if a
   private page's point gets through. Autocapture and replay were already pinned off.
   Every My stack control and the whole `/account/stack` page carry `ph-no-capture`.
   A web-vitals target inside that class is left out of `$web_vitals`. One gap is known.
   A mouse-move point is taken 500 ms after the mouse stops, under the address at that
   moment. A reader who leaves a product page within that time leaves one mouse-move
   point under the next page. It is a position, not a click, and names no control.
6. **The server forwards no item write.** `stack.item_added`, `stack.item_removed`,
   `stack.item_moved` and `stack.notice_seen` stay in D1 and are not forwarded to PostHog
   Logs (`STACK_UNFORWARDED_ACTIONS` in `apps/api/src/routes/my-stack.ts`). The forward
   carries the reader's id and the time, which would pair with the product page view.

**What is still sent, on purpose.** A signed-in reader's page view of `/products/<slug>`
and its `product_viewed` are ordinary browsing, which the policy covers under "Usage and
analytics data". They say the reader looked at the product, not that it is on a list.

**Residual inference, open for a ruling (AECI-2550).** Two navigation sequences still
hint at a list. First, a signed-out save goes through sign-in and comes back to the
product page. The callback page view no longer names the product, but the next page view
does. The header "Sign in" on a product page makes the same sequence, so the sequence
alone does not say the reader pressed "Add to my stack". Second, a click on a product from `/account/stack` is a page
view of that product right after the stack page. Rows there link to products on the list
and to products that work with it. Neither sequence carries a list action or a count.

## 5. Consent shapes every number

AECi runs a **two-mode** PostHog client (AECI-643 / §3.3). This is the single
most important thing to understand before reading any chart here.

| Tier | Runs for | Carries | Persistence |
|---|---|---|---|
| **1 — server** | always, no consent concept | Worker logs, all metrics, audit forwards, deploy markers | n/a |
| **2 — browser operational** | **every visitor, including DNT/GPC** | errors (`$exception`) and `$web_vitals`, and nothing else. These are the Privacy Policy's "error reports" and "performance measurements". AECI-2568 retired `app_started` from this tier on 2026-12-17 | **memory only** — no identifier, no localStorage, no cookie |
| **3 — product analytics** | consented visitors only; DNT/GPC are a hard deny | `$pageview` + the event catalogue above, `identify`, groups | localStorage |
| **`page_views` (D1, not PostHog)** | every visitor; DNT/GPC become an anonymous counter row | page, hour, country, coarse verdicts, and the browser report (`browser_evidence`, AECI-1713), which is a column on this row and never a PostHog event. For DNT/GPC: no UA hash, network, Ray ID, referrer host, link token, browser report or raw envelope | none in the browser |

Consequences you must hold in your head when reading a number:

- **Every event in §4 except `deployment` is a
  consented-slice count, not a total.** It is a funnel, not a census.
- The authoritative counts live elsewhere: page views in the `page_views` D1
  table, mailing-list signups in the `mailing_list` table, reviews and requests in
  their own tables. When a stakeholder asks "how many", answer from D1. When they
  ask "how many *converted*", answer from PostHog.
- `page_views` needs no consent banner, but it does honour DNT/GPC (AECI-1386).
  A request with `Sec-GPC: 1` or `DNT: 1` still adds a row, so the count stays a
  census. That row has `privacy_signal = true`. It keeps the page, the country and
  the verdicts (`is_bot`, `referrer_source`, `client_verdict`). It stores no UA
  hash, ASN, colo, Ray ID, referrer host, link token, request-shape facts or dedupe
  key. Its `created_at` is cut to the UTC hour. It writes no raw envelope (§11).
  Such a row is never de-duplicated. In a distinct-visitor count, all privacy rows
  in a window collapse into one empty-key visitor (`DATABASE_SCHEMA.md` §9.1).
- **The Turnstile bot check runs before any consent (AECI-1457, ADR 0049).** On
  public pages the browser loads Cloudflare's invisible Turnstile script. It reads
  browser and device signals and returns a single-use token. The API keeps only the
  verdict (`pass`, `fail` or `unknown`) in `page_views.turnstile_verdict`. It is
  never a PostHog property. It never runs for a DNT/GPC visitor, whose verdict stays
  null, and never on `/admin` or `/account`. The browser loads the Turnstile module
  lazily, only when the tier has a site key, so a dark tier ships no Turnstile code.
  An excluded visitor (below) does not download it either.
  Cloudflare's frame stores one random identifier, `cf.turnstile.u`, in its own local
  storage on `challenges.cloudflare.com`. We never read or receive it. The cookie choice does not gate it,
  because it is classifier evidence for the census row, not product analytics. The
  lawful basis for running it pre-consent is pending counsel (AECI-1458). Until that
  ruling it does not run for visitors in the EU, EEA, UK or Switzerland, or for a
  visitor with no known location (AECI-1581, `CACHE_STRATEGY.md` §4a.1). Their verdict
  stays null. Staging and demo sit behind Cloudflare Access, so only allowlisted
  visitors run the check there. AECI-1529 removes the exclusion after AECI-1458 closes.
- **The browser report (AECI-1714, epic AECI-1711).** The page tracker tells us
  whether our page script ran and whether a person then touched the page. It posts
  one word per page load, `ran` or `interacted`, with that load's Ray ID, to
  `POST /api/page-views/browser-evidence` (`API_CONTRACTS.md` §6.9). The API stores it
  in `page_views.browser_evidence` on the row that ray names. It is a column on our own
  census row. **It is never a PostHog event or property**, so the telemetry sentence in
  the privacy policy stays true. Code: `app/core/browser-evidence-config.ts` and
  `PageViewTracker`.
  - **What it posts.** A landing view posts `ran` once the app has started, with the
    document's `Server-Timing: cfray` ray. It posts `interacted` on the first
    `pointerdown`, `keydown`, `wheel` or `touchstart`, once per view. An in-app view
    posts only `interacted`, because its `browser-spa` row is written with `ran`. Its
    ray comes from the `Server-Timing` header of its own `POST /api/page-views`
    response. No ray means nothing is posted for that view, which is always the case
    in local dev. At most one post per word per view, through `fetch` with `keepalive`.
  - **The input that opens an in-app view counts for it (AECI-1987, ruled 2026-11-20).**
    A visitor's click, tap or key press that starts an in-app navigation marks the view
    it opens. That view posts `interacted` once its beacon ray arrives, with no second
    touch. The tie is one browser task. A trusted `pointerdown`, `click` or `keydown`
    marks the task, and a router navigation started in that task carries the mark. The
    mark clears on the next task. So a redirect, a timer or a script's navigation is
    never marked, and neither is a script's `element.click()`. Back and Forward are
    never marked, because the page sees no input for them. A landing view is never
    marked this way. A link opened in a new tab is the next bullet. `scroll` is not an
    interaction event.
  - **A link the visitor opens in a new tab counts for the new tab (AECI-1988, ruled
    2026-11-20).** Ctrl-click, Cmd-click, Shift-click, middle click, "Open link in new
    tab" and a plain click on a `target="_blank"` link all open a landing view in a new
    tab. The proof is a trusted input in the opening tab. The referrer is never read,
    because crawlers that run our bundle send one. Code: `app/core/new-tab-evidence.ts`.
    - *The opening tab.* A trusted `click`, `auxclick` or `contextmenu` on one of our
      links leaves an in-memory record of the link's path and query. A click record
      lasts `NEW_TAB_OPEN_WINDOW_MS` (30 s). A context-menu record lasts
      `NEW_TAB_MENU_WINDOW_MS` (60 s), because the visitor still has to pick from the
      menu. A row Ctrl-click that our code opens with `window.open` records through
      `recordNewTabOpen`, with the click as proof. Another origin, an untracked route
      and a `download` link record nothing. At most `NEW_TAB_OPEN_LIMIT` (8) records
      are kept.
    - *The new tab.* Its landing view, once it has posted `ran`, asks on the same-origin
      `BroadcastChannel` `aeci-browser-evidence` whether a tab just opened its address.
      It asks only after a plain navigation, never after a reload or Back and Forward.
      It listens for `NEW_TAB_ANSWER_WAIT_MS` (5 s). On a yes it posts `interacted`.
    - *One open, one mark.* A tab answers only from a fresh record with the same path
      and query, and the answer uses the record up. So one open can mark at most one
      tab. A question carries a random tag that names the asker, so a yes reaches only
      it. Inputs on one address within 1 s are one open.
    - *What it misses.* An opening tab that closed or loaded a new document before the
      new tab asked has lost its record. So has one that is frozen or discarded. A
      server redirect changes the new tab's address, so it does not match. A link from
      another site, a private window opened from a normal one, and a browser with no
      `BroadcastChannel` get no answer. Each of these stays `ran` until the visitor
      touches the page. Two tabs that both opened the same address both answer the
      first question, so the second new tab can miss.
    - *Same gates, both tabs.* Only a tab whose three gates pass (below) listens, asks
      or answers. A gated tab opens no channel. The channel is open only while a record
      or a question is live.
    - *Known limit.* A client that runs our script can open a second same-origin
      context and answer itself. That is the same class as a client that reads its own
      ray and posts `interacted`. AECI-1716's shadow run checks the floor against the
      other evidence. This change claims no more than that.
  - **Three gates, all checked before any post.** (1) The tier's switch: the SSR
    Worker injects `window.__AECI_BROWSER_EVIDENCE__ = { enabled: true }` only when the
    wrangler var `BROWSER_EVIDENCE_ENABLED` is `"true"` (`docs/environments.md`).
    It is `"true"` on every tier. Production turned on only after Privacy Policy 1.2
    was in force (AECI-1715). (2) No
    DNT or GPC signal. (3) No `Server-Timing: geo;desc="eu"` stamp, so nothing is sent
    from the EEA, the UK or Switzerland (ruling 21). A browser that exposes no
    `serverTiming` sends nothing. The DNT/GPC and region checks are the same functions
    Turnstile uses (`turnstile-config.ts`). The API refuses privacy and held-region
    rows as well.
  - **Nothing is written to the browser.** No `localStorage`, `sessionStorage`, cookie
    or IndexedDB. Not on `/admin` or `/account`. The new-tab record and question live
    in the two tabs' memory only, and nothing is added to the URL (AECI-1988).
  - `ran` is never human evidence. Crawlers run our bundle (AECI-1710). The planned
    human floor is `interacted` (`BOT_TRAFFIC_CLASSIFICATION.md` §2.11).
- Tier 2 writes no identifier, so each page load is a fresh anonymous id. Error
  counts are therefore **occurrence** counts, not affected-visitor counts. That
  is the accepted price of running ops telemetry without asking permission.
- **Session replay is off** (D5). Enabling it is a separate privacy review, not
  a config toggle.
- **Heatmaps and dead clicks are Tier 3 only** (AECI-2563). They record where a
  visitor clicked, which is usage data, and the Privacy Policy says that depends on
  consent. `TIER_2_OPERATIONAL_CONFIG` sets `capture_heatmaps` and
  `capture_dead_clicks` to `false`. On consent, `TIER_3_PRODUCT_ANALYTICS_CONFIG` sets
  both to `null`, which hands them back to the project setting. It must be `null`:
  posthog-js's `set_config` skips `undefined`. Production's project has heatmaps on.
  Before this fix nothing in the client held them back, so the production client sent
  heatmap points for visitors who had not consented, from the Tier 2 launch until
  AECI-2563. A project setting never decides what runs before consent: the Tier 2
  config does. `e2e/analytics-consent.spec.ts` runs the production project config and
  fails on any pre-consent request that is not an operational event.
- **Who uses the product, per signed-in user per day, is first-party D1, not
  PostHog** (AECI-1208). `user_activity_daily` (`DATABASE_SCHEMA.md` §9.11) records
  each signed-in user's days, surfaces and arrival `utm_source` / `utm_campaign` /
  `n`. It is **consent-independent**: it is part of running a signed-in account, so
  neither the cookie choice nor DNT/GPC affects it, and the privacy policy says so
  (AECI-1211). The browser side, `ArrivalCaptureService`, writes no localStorage,
  no sessionStorage and no cookie, so it stays inside the tier 2 storage rule
  above. The table is operator-only and is never joined to `page_views`.
- **The email link params (AECI-1209).** Every site link in a transactional email
  carries three query params. `utm_source=email`. `utm_campaign` is the template's
  registry id, for example `claim-approved` (`docs/NOTIFICATIONS.md`). `n` is the
  `notification_sends.id` of that one send, so a landing joins back to the exact email
  and recipient hash. Only the signed-in arrival beacon reads them, into
  `user_activity_daily`. PostHog does not get `n` as a property, and `page_views`
  gets `utm_source` only through AECI-762. Opt-out links, `mailto:` and off-site links
  are never tagged. The edge cache key and the canonical drop all three. The rules are
  in `docs/email.md` §Link tagging.

## 6. The activation funnel

`search_performed` → `product_viewed` → `external_link_clicked`

That is the product thesis expressed as three events. Someone arrives with a
question, finds a candidate, and leaves for the vendor — the outbound click is
the moment AECi delivered what it promised, which is why `external_link_clicked`
is the terminal step and not `product_viewed`.

Since AECI-933 the outbound step also says whose site the click went to
(`owner_vendor_id`) and whose link it was (`link_origin`). That lets a funnel
split clicks delivered to a vendor from clicks to the counterparty or a
connector. The split rule is `VENDOR_PERFORMANCE_SPEC.md` §3.2. Clicks sent
before AECI-933 shipped carry no ownership. A funnel that groups by owner must
start at the ship date, or it reads the older clicks as unowned.

Two deeper-commitment steps sit past it, measured separately because they are
contribution rather than consumption:

- `review_submitted` — the visitor gave something back to the catalogue.
- `claim_requested` — a **vendor** found their own listing, which is the Stage 2
  vendor-portal top of funnel.

All five events exist, and both reads are committed (AECI-1054). They sit on
the `AECi — Activation` board in `observability/posthog/insights.json`, and
`apply.sh` applies them to both projects:

| Key | What it is |
|---|---|
| `activation-funnel` | Native `FunnelsQuery` over the three steps above. Ordered, 14-day conversion window, last 90 days |
| `contribution-over-time` | Native `TrendsQuery`, weekly counts of `review_submitted`, `claim_requested` and `correction_requested`, last 90 days |

Both were built by hand in production on 2026-08-24 (AECI-649) and adopted in
place, so their ids and links did not change. Both filter internal users (§9).
The operator tag exists only from 2026-09-23, so any window that reaches back
before that date still counts the operator.

## 7. Adding an event — the checklist

1. **Check it doesn't already exist.** Read §4. An event that nearly fits is
   almost always better than a new one, because a new name splits the analysis
   even when it doesn't split a series.
2. **Name it `object_verb`, `snake_case`**, and pick the name as if you can
   never change it — because you can't (§1).
3. **Check every property against §2.** Identifiers and shapes, never contents.
   If you want free text, you want a funnel step instead.
4. **Add a row to the catalogue in §4 in the same PR.** Not "later", not a
   follow-up issue. An event that ships without its row is an event that, in
   eight months, nobody can explain, and that is how event catalogues rot —
   one reasonable exception at a time.

## 8. Identity and vendor groups

The vendor portal exists on `stage-2`, so identity is Stage-2-native rather than
retrofitted (§3.10).

- **`identify(user.id)` after Supabase auth.** The Supabase user id and nothing
  else — never the email (§2). This is what turns a stream of anonymous events
  into "this person searched, then reviewed".
- **`group('vendor', vendor_id, { name })` on vendor-dashboard entry.** This is
  the B2B piece and it is the reason groups exist here at all: it makes "how
  many **vendors** activated" answerable, which a per-person count cannot
  approximate. One vendor with four seats is one activated vendor, not four.
- **`setPersonProperties({ is_internal: true })` for admin-role profiles
  (AECI-1053).** The one person property the client sends, and only for
  `role = 'admin'`. See §9 for why it exists and how it is gated.
- **`posthog.reset()` on logout.** Without it, the next anonymous session on
  that browser is attributed to the person who just left — which is both wrong
  and, on a shared machine, a privacy problem.

  Two consequences worth knowing, both established by reading the SDK source
  rather than assuming (AECI-649):

  1. **`reset()` clears the super-properties**, so the `locale` and `theme`
     dimensions §3 says ride *every* event would silently stop riding the
     automatic ones (`$pageview`, `$exception`, `$web_vitals`) after a logout.
     Custom events survive because `capture()` merges them per call — which is
     exactly what would make the bug hard to spot. The reset path therefore
     re-registers the dimensions immediately, and a test pins the order.
  2. **The client stays on Tier 3 after logout**, with a fresh anonymous id.
     That is correct, not an oversight: signing out does not withdraw consent,
     and a consented signed-out visitor is simply a consented anonymous
     visitor. Downgrading to Tier 2 would stop `$pageview` for someone who is
     still consented.
- **Server-side events fall back to the service slug (`aeci-api`) as
  `distinct_id`.** Never mint a per-request id: a synthetic id creates a bogus
  person on every request and corrupts every person-linked view in the project.
  The same rule governs `posthogDistinctId` on logs (AECI-644) — emit it only
  where a genuine Supabase user id is in hand, and omit the attribute entirely
  otherwise.

**How long PostHog keeps it (AECI-2384).** Read on 2026-12-06. The Privacy
Policy's "Analytics and monitoring data" retention line names both periods.

| Data | Period | Source |
|---|---|---|
| Product analytics events | 2 years | PostHog's pricing page: 1 year on free plans, 2 years on pay-as-you-go. Our billing page says we are on the Pay-as-you-go plan. |
| Logs, including the audit forwards | 14 days | Our PostHog billing page: "Logs ingestion (14-day retention)". Custom retention is not bought. |

The 2-year period depends on the Pay-as-you-go plan. The free plan makes it
1 year. A plan change or a custom retention purchase is a trigger-map row in
`docs/LEGAL_IMPACT_REVIEW.md` §3. `OBSERVABILITY.md` "How long PostHog keeps
it" has the same table.

**Erasure does not delete the person.** An operator deletes the person and events
by hand (`docs/runbooks/account-requests.md` "Step C: PostHog"). Product analytics
events otherwise remain for up to the period above. The account id survives erasure
on the `account.deleted` audit row,
which is how the operator finds the person. There is no API path: it would need
a personal key in a Worker (ADR 0024). AECI-2240 revisits it.

## 9. Operator hygiene

- **Exclude internal users.** Chris's consented browser feeds the production
  project, while the `page_views` table already excludes him via his verified
  admin session (verified live 2026-08-24). Until the exclusion is configured,
  production product analytics carry operator traffic and `page_views` does not
  — so the two surfaces disagree for a reason that looks like a bug. Configure
  PostHog's "filter internal and test users" on project 354071.
- **How the operator is marked internal: by code, since 2026-09-23 (AECI-1053).**
  Both projects gained the person-property rule "`is_internal` is not set" in
  their internal-user filter on **2026-09-23** (AECI-1053). It sits beside each
  project's existing rule:

  | Project | Rules in "filter internal and test users" |
  |---|---|
  | 354071 (prod) | event `$host` not matching `localhost` / `127.0.0.1`, **and** person `is_internal` is not set |
  | 525793 (dev) | not in cohort 432998 "Internal / Test users", **and** person `is_internal` is not set |

  ~~AECI-858 closed on 2026-09-22 with the operator excluded by a hand-set
  `is_internal` person tag.~~ **Superseded on 2026-09-23 (AECI-1053).** An API
  read that day found no `is_internal` rule in either project, so that exclusion
  was never in effect (correction comment on AECI-858). A hand tag would not
  have lasted anyway: a newly seated admin, a person deleted or merged in
  PostHog, or a new project each produces an untagged person.

  Cohort 432998 matches person `$internal_or_test_user = true` or an email
  containing `@thewbsproject.com`. The client sends neither (§2 forbids the
  email), so on its own that cohort excludes nobody the app identifies.

  Now `AnalyticsIdentity` reads the header's existing `GET /api/account` probe.
  When the live profile has `role = 'admin'` in D1, it calls
  `Analytics.markInternal()`, which sends `setPersonProperties({ is_internal: true })`.
  The rules:

  - **Admin only.** No other role is ever tagged, and the client never writes
    `false`.
  - **Same consent gate as `identify()`.** A declined, DNT or GPC admin sends
    nothing.
  - **Bound to the identified user, and sent after `identify()`,** so the tag
    lands on that person.
  - **Its own `$set`, not a rider on `identify()`.** `identify()` sends no
    `$identify` when the distinct id is unchanged, so a rider would fire once
    per browser and never reach an admin identified before this shipped. The
    SDK dedupes the `$set` within a page load, so it costs one event per admin
    page load at most.
  - **Never the email** (§2).

  Limits. Both projects store person properties on each event at capture time,
  so events captured before the tag landed stay unfiltered, and every number
  before 2026-09-23 includes the operator. The project filter reaches a
  committed SQL insight only when that insight sets `filterTestAccounts: true`
  (see the next bullet). An admin who never grants consent is never tagged, but
  also sends no product events, so there is nothing to filter.
- **Which committed insights apply that filter (AECI-858).** The project setting
  reaches a PostHog UI insight through its "Filter out internal and test users"
  toggle. It reaches a committed SQL insight only through a `{filters}` placeholder
  plus `filters.filterTestAccounts: true`, and `observability/posthog/apply.sh`
  refuses either half without the other. The flag excludes only what the
  project's test-account filter defines. If that filter is empty on a project,
  both tiles stay unfiltered there, and `apply.sh --verify` cannot see it,
  because it checks the flag and not the project setting.

  | Filters internal users | Does not |
  |---|---|
  | `search-browser-latency`, `search-browser-error-rate` (both read `search_performed`). `autocomplete-browser-latency`, `autocomplete-browser-error-rate` (both read `autocomplete_searched`, AECI-717). `activation-funnel`, `contribution-over-time` (native insights, §6, AECI-1054) | all 55 `posthog.metrics` insights: traffic, search sync, home stats, auth, moderation, Linear, cron, retention, and the 25 alert sources |

  The rule is **person-linked events filter, server metrics do not**. A metric has
  no person, so there is nothing to exclude. A health tile should count every
  request, including ours. A native insight (`queryNode`) carries the flag as
  `source.filterTestAccounts: true` instead. `apply.sh` refuses a native insight
  without it, and `--verify` reports the flag switched off in the UI (AECI-1054).
- **Demo does not report to production.** Since AECI-640, local / staging /
  demo all report to `aec-integrations-dev` (525793) and production is
  the only tier on `aec-integrations` (354071). Events in 354071 from **before**
  that change carry mixed tiers — filter by `$host` when reading history.
- **The digest excluded the operator itself, with a `$identify` retro-join
  (AECI-870). The read was removed by AECI-1460 on 2026-10-23, and the event itself by AECI-2568 on
  2026-12-17. The trap below still applies to any HogQL read of the historical `app_started` rows.** The project-level "filter internal and test users" setting above
  governs the PostHog UI; it does not govern a HogQL read through the query API.
  So `fetchPosthogBrowserStarts` does the exclusion in the query: it resolves the
  PostHog persons behind the Supabase user ids of every `profiles` row with
  `role = 'admin'`, from their `$identify` events over a 30-day trailing window,
  and excludes those persons from the count. That is the PostHog analogue of the
  D1 `NOT_INTERNAL` exclusion, and it is not optional decoration — measured over
  Sep 7–10 2026 the operator was **41 of 109 starts**.

  **It has to be a retro-join, and this is the trap.** On the operator's own
  `app_started` rows `$is_identified` is **FALSE**: the Tier 2 beacon fires at
  bootstrap and the `$identify` merge happens later in the same session. An
  exclusion keyed on `$is_identified`, or on country, or on a `distinct_id`
  match against the raw event would exclude **nothing** and look like it worked.
  Where there are no admin rows at all the subquery is omitted entirely rather
  than emitted as `NOT IN ()`, and the count is honestly unfiltered.
- **PostHog's own bot verdict is applied too.** `$virt_traffic_type = 'Regular'`
  removes the clients PostHog flagged (`AI Agent` is the value seen here). It is
  their classification, not ours, and it narrows the population without ever
  making the result a human count.

## 10. Feature flags

Flags are the *other* thing PostHog does for AECi, and they are governed here
because they share the browser client, the consent posture and the key
namespace with events. Introduced by AECI-650 (§AW9). The mechanism lives in
`apps/web/src/app/analytics/feature-flags.ts`; that file's header is the
long-form version of everything below.

### 10.1 The catalogue is the type

`featureFlagDefaults` is a committed map of every flag key to the value the app
must behave correctly under when PostHog has not answered:

```ts
export const featureFlagDefaults = {
  'example-placeholder': false,
} as const satisfies Record<string, boolean>;

export type FeatureFlag = keyof typeof featureFlagDefaults;
```

`FeatureFlag` is *derived from* the catalogue, so `flags.flag('serch-v2')` is a
**compile error** rather than a flag that quietly reads `false` forever. That
inversion is the point: at runtime an unknown key and a switched-off flag are
indistinguishable, which is the most common way flag plumbing fails silently.

**User-visible flags default to `false`** — the unflagged path is the shipped
path, so a PostHog outage degrades to today's behaviour rather than to a
half-rolled-out one.

`example-placeholder` is exactly what it says. AECI-650 delivered the mechanism
before there was a surface to gate; the row exists only because an empty map
types `FeatureFlag` as `never` and makes every call site a compile error.
Delete it in the PR that adds the first real flag.

### 10.2 There is no `undefined` third state

`flag(key)` returns `Signal<boolean>`, never `Signal<boolean | undefined>`. The
signal is *created* at the committed default and is only ever replaced by a
real evaluation once the `/flags` response lands. There is no window in which a
caller can observe `undefined`.

That is a deliberate narrowing of the SDK, which does have a third state:
`posthog.isFeatureEnabled(key)` returns `undefined` both before flags load and
for a key the project does not define. Exposing it would force every call site
to handle "not loaded yet", and they would not; they would write `if (flag())`
and ship the wrong branch for the first few hundred milliseconds of every page
load. The collapse to a boolean therefore happens once, at the seam.

Three behaviours follow from the same rule:

- **A flip propagates without a redeploy.** The service subscribes to
  `onFeatureFlags`, which fires when `/flags` first answers *and* on every later
  change, so toggling a flag in the PostHog UI moves a live page.
- **Late subscribers adopt the current value.** A component that mounts after
  the response landed is seeded from the loaded client, not left on the default
  until the next change (which may never come).
- **Signal identity is stable.** Repeated `flag('x')` calls return the same
  signal instance, so a template binding does not churn.

Reads pass `send_event: false`, mirroring `sendFeatureFlagEvents: false` on the
Worker seam: reading a flag must not capture a `$feature_flag_called` event
into the Tier 2 pre-consent slice, and AECi runs no PostHog experiments, which
are the only consumer of those events.

### 10.3 Keyless tiers are deterministic

With no `window.__AECI_POSTHOG__` (bare local dev, an unprovisioned tier) the
client boot resolves `null`, nothing subscribes, and every flag stands at its
default. **Nothing is fetched.** Local dev behaves identically on every machine
and never depends on the network, which is the browser-side twin of the
transport's "no project key means total no-op" invariant
(`POSTHOG_MIGRATION_SPEC.md` §2, invariant 3).

### 10.4 Flags never alter cacheable SSR output

**This is the AECi-specific rule, and it is the one that will hurt if it is
forgotten.**

The Workers Cache is keyed by **URL** and nothing about the visitor
(`CACHE_STRATEGY.md` §4a, `STAGE_1_SPEC.md` §9.1a). If a flag reached an SSR
render decision, the **first visitor's flag evaluation would be baked into the
cached HTML and served to everyone**, including every visitor in the other
variant. It is the same trap as the theme cookie, with a worse failure mode: a
mis-served theme is visible, a mis-served variant is not, so the experiment
just reports nonsense.

Two consequences:

1. **Flag-gated UI reconciles post-hydration** — the pattern `ReviewCta`
   (`apps/web/src/app/reviews/review-cta.ts`) and `ConsentBanner` already use:
   render the visitor-neutral default during SSR, let the browser move it
   afterwards. Follow that pattern; do not invent a second mechanism. Here it
   costs nothing extra, because §10.2 already guarantees the signal starts at
   the default, which is also what keeps hydration matching (server render and
   first client render read the identical value).
2. **Server-side flag checks are for API-Worker behaviour only** — never for an
   SSR render decision.

The rule is enforced **by construction**, not by discipline: `FeatureFlags`
resolves no value on the server (the constructor returns early, and the SDK is
browser-only), so an SSR pass can only ever see defaults. The one way to break
it is to call the Worker-side helper from SSR code, which is what rule 2
forbids.

### 10.5 Server-side evaluation, and its price

`isFeatureEnabled(env, key, distinctId, fallback)` in
`packages/shared/src/posthog.ts` (AECI-642) is the Worker-side check. Two
things to know before reaching for it:

- **It costs a network round-trip per call.** Local evaluation would require a
  personal API key (`phx_`) or a project secret key inside the client, and
  neither may ever become a Worker secret — a publishable-token-only telemetry
  surface is one of the properties this migration bought. So the round trip is
  **genuinely unavailable, not merely unimplemented**. Budget for it at the call
  site; do not reach for `secretKey`.
- **It returns `fallback` on anything going wrong** — missing project key,
  evaluation error, or a flag the project does not define. Same no-third-state
  discipline as the browser side.

Server-side flags have no catalogue equivalent today because the type lives in
`apps/web`. Pass the same kebab-case key and the same default you would use in
the browser.

### 10.6 Conventions

- **Keys are `kebab-case` and feature-scoped** (`vendor-seat-invites`, not
  `newFlag` or `flag_2`). A different namespace from events (`snake_case
  object_verb`) on purpose, so a flag key never reads like an event name (§1).
- **Check a flag at route or feature level, never in a leaf component.** One
  check that picks a branch is reviewable; twenty checks sprinkled through a
  component tree are a permanent second code path.
- **Flags are scaffolding, not architecture.** Remove the flag, its catalogue
  row and the dead branch **within weeks of full rollout**. A flag that outlives
  its rollout has become architecture, and nobody ever deletes architecture.
- **Never gate a security or authorization decision on a flag.** Authorization
  is `docs/AUTH_AND_RLS.md`'s three layers; a client-evaluated boolean is a
  presentation detail.

### 10.7 Adding a flag — the checklist

1. **Check the flag is the right tool.** If the branch will live forever it is
   configuration, not a flag. If it varies by entitlement it is a capability
   (`STAGE_2_PAID_TIERS_SPEC.md` §8), not a flag.
2. **Name it `kebab-case` and feature-scoped**, and decide the default as "what
   must happen when PostHog is unreachable". User-visible means `false`.
3. **Add it to `featureFlagDefaults` in the same PR.** Not "later", not a
   follow-up issue: the catalogue is the type, so a flag that is not in it does
   not compile, and a flag added without a row here is one nobody can explain in
   eight months.
4. **Put the check at route or feature level**, and make the flagged branch
   reconcile post-hydration if it renders on a cacheable route (§10.4).
5. **Create the flag in BOTH PostHog projects** — `aec-integrations-dev`
   (525793) for local / staging / demo and `aec-integrations`
   (354071) for production. A flag that exists only in prod reads as its default
   everywhere else, which looks exactly like a broken rollout.
6. **Write down the removal trigger** in the issue: what has to be true before
   the flag and its branch are deleted.

## 11. The raw page-view store

**Answer first.** Every page-view capture the API receives also writes one raw JSON envelope to R2.
It is a backup beside `page_views`, so a change to what the row stores can be back-filled from source.
It is not a reporting surface. Decision, divergence and privacy debt: ADR 0041.

**What it is.** A Cloudflare Pipelines stream (schema-less) with an `r2` sink writing Parquet, zstd,
under `page_views/year=%Y/month=%m/day=%d/`, rolled every 300 seconds. One bucket per environment:
`aeci-page-views-raw-staging` and `aeci-page-views-raw-production`. Demo has none. Retention is an R2
lifecycle delete at 400 days. That is known privacy debt, reviewed in AECI-1385 (due 2027-04-01).

**Outcomes.** One envelope per capture that reaches `capturePageView`. A payload that fails validation
is a 400 before that point and writes nothing.

| `outcome` | Meaning | `page_view_id` |
|---|---|---|
| `inserted` | A `page_views` row was written | the row's id |
| `conflict` | The insert hit the `dedupe_key` UNIQUE index | null |
| `deduped` | The dedupe probe found a row in the window | null |
| `sampled_out` | Below the `PAGE_VIEWS_MIN_BOT_SCORE` floor | null |
| `failed` | Something threw; `outcome_detail` holds the message (500 characters at most) | null |

**What is in an envelope.** `schema_version` (1), `captured_at`, `env`, `writer`, `page_view_id`,
`outcome`, `outcome_detail`, `body`, `eyeball_url`, `cf`, `headers`, `ip_hash` and `derived`.

- `cf` is the whole `request.cf`. `headers` is every header the API received, minus the ones below.
- `eyeball_url` is set for arrival writes only. For `browser-spa` it is null and the page URL is
  `headers.referer`.
- `derived` holds what the API worked out at ingest: user-agent hash, bot flags, the bot's purpose
  (`bot_purpose`, AECI-762, absent on envelopes written before it), referrer source and
  host, client signals, dedupe keys, operator and owner flags, the resolved entity ids, the locale and
  `turnstile_verdict` (AECI-1457). That verdict is set only on a `browser-spa` capture that carried a
  token. A landing view's verdict arrives later by UPDATE on the D1 row, so it is never in an envelope.
- `ip_hash` is `HMAC(HMAC(secret, 'YYYY-MM'), ip)`. The same address matches within a UTC month and not
  across months. It is null when the secret or the IP is absent.
  No month key is stored, so "monthly rotation" destroys nothing: every past month's hash can be
  recomputed while `PAGE_VIEW_IP_HASH_SECRET` survives. A litigation hold therefore keeps that secret
  unchanged, and copies the affected objects out of the 400-day lifecycle (`docs/runbooks/legal.md`
  "Subpoena or legal process for a reviewer's identity", AECI-1622). The litigation hold switch on
  `/admin/legal` (AECI-1638, ADR 0058) stops only the legal retention prune of audit and
  acceptance records. It does not stop this lifecycle, so the copy-out step still applies.

**What is never in it.** `cookie`, `authorization` and every `cf-access-*` header (the
Cloudflare Access session JWT, user email and service token on gated tiers). Every IP-bearing header
(`cf-connecting-ip`, `cf-connecting-ipv6`, `cf-pseudo-ipv4`, `true-client-ip`, `x-forwarded-for`,
`x-real-ip`, `x-aeci-client-ip`). The raw IP. Secret query parameters in `eyeball_url` and
`headers.referer` (`code`, `token`, `access_token`, `refresh_token`, `state`, `key`, `api_key`,
`session`, and any name containing `secret`, `password` or `auth`). Since AECI-2428 (2026-12-07) `stripSecretQueryParams` also strips these inside a `return` or `next` same-site path value, so `/auth/login?return=/claims/offer?token=…` no longer keeps the claim token in `eyeball_url` or `headers.referer`. The body's `turnstile_token`, a
single-use credential, which `buildRawEnvelope` strips (AECI-1457). The stream has no declared schema, so
adding `derived.turnstile_verdict` and dropping the token needed no operator step.

**Join keys to D1.** `page_view_id` equals `page_views.id`, for `inserted` only. `cf.ray` equals
`page_views.cf_ray`, for every outcome. Use the ray for the others. `DATABASE_SCHEMA.md` §9.1.

**Reading it.** R2 SQL reads Iceberg tables only, so it cannot read this sink. Use DuckDB over R2's S3
API. Create an R2 API token with read access to the bucket, then:

```sql
INSTALL httpfs;
LOAD httpfs;

CREATE SECRET r2 (
  TYPE s3,
  KEY_ID '<r2 access key id>',
  SECRET '<r2 secret access key>',
  ENDPOINT '<account id>.r2.cloudflarestorage.com',
  URL_STYLE 'path',
  REGION 'auto'
);

SELECT
  json_extract_string(value, '$.outcome') AS outcome,
  json_extract_string(value, '$.cf.country') AS country,
  count(*) AS captures
FROM read_parquet(
  's3://aeci-page-views-raw-production/page_views/year=2026/month=10/day=16/*.parquet'
)
GROUP BY ALL
ORDER BY captures DESC;
```

The stream has no schema, so the sink has one `value` column holding the envelope as JSON text. Query it
with `json_extract_string(value, '$.path')`. Do not paste real keys into a shared file.

**Health.** Metric `aeci.pageviews.raw`, alert `pageviews-raw-unsent`, runbook "Raw page-view store missed
a capture" in `docs/runbooks/alerts.md`. Locally the binding is absent and the write is counted `skipped`
(`local-dev.md`).

**Consent.** A capture with `DNT: 1` or `Sec-GPC: 1` writes no envelope, on any outcome (AECI-1386). It
emits `aeci.pageviews.raw{outcome:privacy_signal}` instead, so the gap is counted. That tag is not
`skipped`, so `pageviews-raw-unsent` stays quiet. The SSR Worker sends no raw-store headers for such a
request. The D1 row is still written, as an anonymous counter (§5). This store therefore cannot rebuild
privacy rows.

## 11a. The edge request log

**Answer first.** Cloudflare's per-request record for the whole zone is copied to R2 by two Logpush
jobs and kept 400 days. Nothing reads it automatically. Read it by hand with DuckDB. ADR 0045 is the
decision. AECI-1447 created the bucket and the jobs on 2026-10-22. The first full day is `20261023`.
Its row count matched Cloudflare's own count within 0.2% (day-two check of 2026-10-23, run 2026-10-24).

**What it is.** One bucket, `aeci-edge-log-prod-us`, on The WBS Project account. Gzip NDJSON, one
JSON object per line, under `http_requests/{DATE}/` and `firewall_events/{DATE}/`, with `{DATE}` as
`YYYYMMDD`. A job covers the whole zone, so `www.`, the apex, `demo.`, `staging.`, the review app on `review.` and
the PostHog ingest proxy (`ClientRequestHost` `us.i.posthog.com`) are all in it.
Filter on `ClientRequestHost`. It keeps a non-default port (`www.aecintegrations.com:2082`), so strip
the port or match with `LIKE 'www.aecintegrations.com%'`.

**How it differs from §11.** §11 holds only captures that reach `capturePageView`, with a monthly IP
hash and secret query parameters removed. This log holds every request: pages, assets, API calls,
redirects, errors, and every WAF decision in `firewall_events`. It has no visitor IP in any form. `OriginIP` and `EdgeServerIP` are our origin and Cloudflare's server, not the visitor. The URL and the
referer keep their query strings as sent. It has no Bot Management score. `VerifiedBotCategory` is
there, and `RequestHeaders` carries nine client hints (`sec-gpc`, `dnt`, `sec-fetch-*`,
`accept-language`, `sec-ch-ua*`).

**Reading it.** Create an R2 API token with read access to `aeci-edge-log-prod-us` (a token scoped to the
§11 bucket cannot read it), run the same `CREATE SECRET` as §11, then `read_json` over the gzip files:

```sql
SELECT
  VerifiedBotCategory AS category,
  count(*) AS requests
FROM read_json(
  's3://aeci-edge-log-prod-us/http_requests/20261101/*.log.gz',
  format = 'newline_delimited'
)
WHERE ClientRequestHost = 'www.aecintegrations.com'
GROUP BY ALL
ORDER BY requests DESC;
```

**Days before 2026-10-22.** They are under `graphql-backfill/` in the same bucket: Cloudflare GraphQL
pulls as CSV, most of it gzip. A row is one GraphQL group (an hour or a day) with a sample-adjusted
count, not one request (AECI-1448). Read them with `read_csv` instead of `read_json`. Columns and caveats
are in `scripts/ops/2026-10-traffic-history/README.md` and, for the AI-assistant fetches,
`scripts/ops/2026-10-ai-assistant-fetch-history/README.md`.

**Joins.** `RayID` equals `page_views.cf_ray` and the §11 envelope's `cf.ray`. No join is built
(AECI-1304). A privacy-signal row stores no `cf_ray`, so it never joins.

**Privacy signals.** This log ignores DNT and GPC. It holds every request, signal or not, because it
is the security record. Since AECI-1386 it is also the only record of request detail for a DNT/GPC
visit. The privacy policy says so.

**Health.** Cloudflare's "Logpush job disabled" email to Chris. Runbook "Logpush job disabled" in
`docs/runbooks/alerts.md`. A missed day is lost unless a GraphQL pull fills it in time.

## 11b. Self-reported attribution

**Answer first.** Five forms, on seven surfaces, ask one optional question: "How did you find AEC Integrations?". Some
answers open a short follow-up text box. The answers live in D1 on the row each form writes. PostHog
gets the channel enum only. AECI-1063 built it on four forms. Chris ruled the scope on 2026-10-29.
AECI-2208 added the About you form, on `/welcome` and `/account`, on 2026-11-26, reversing that
scope's onboarding exclusion.

**Why.** Automatic attribution records UTM tags and the referrer (`buildAttribution` in
`apps/web/src/app/shared/landing/landing-api.ts`). AI answer engines, word of mouth, LinkedIn and
events mostly arrive with neither. The visitor is the only source for those. The AI prompts feed
AECI-1057.

**Where it is asked.**

| Form | Endpoint | Table |
|---|---|---|
| Claim (drawer, routed page, claim dialog) | `POST /api/requests/claim` | `vendor_requests` (kind `claim`) |
| Typed-in listing (claim dialog) | `POST /api/requests/listing` | `listing_requests` |
| Mailing band, `/updates` | `POST /api/subscribe` | `mailing_list` |
| Feedback form | `POST /api/feedback` | `feedback` |
| About you on `/welcome` and `/account` (AECI-2208) | `PATCH /api/account` | `profile_details` |

A correction does not ask. On `/account` the field shows the stored answer
(`ACCOUNT_ONBOARDING_SPEC.md` §2, question 8). `GET /api/account` returns the pair in `details`.

**The About you differences.** `PATCH /api/account` has present-key semantics, so the two fields
are `.optional()`, not `.default('')`. When `found_via` is present the server runs
`normalizeFoundVia` and writes both columns. A `found_via_detail` without `found_via` is a 400.
The `profile.updated` audit row keeps the channel by value in its before and after state, and
names `found_via_detail` in `metadata.about_you_fields` without its text. That is the one
exception to the AECI-1869 rule that no About-you value enters the audit record (Chris's ruling 1
of 2026-11-26). The Privacy Policy's Retention list says the audit record keeps the choice, not
the typed text. `onboarding_completed` carries the enum.

**The contract.**

| Item | Value |
|---|---|
| Channel wire values | `search`, `ai_tool`, `linkedin`, `colleague`, `vendor`, `event`, `other` |
| Choices with a follow-up | `ai_tool` ("What did you ask it?"), `search` ("What did you search for?"), `vendor`, `event`, `other` ("Tell us more") |
| Follow-up length | 200 characters after trimming. Longer is `400 VALIDATION_FAILED`. |
| Wire fields | `found_via: '' \| <channel>` and `found_via_detail: string`. The four original forms default both to `''`; account PATCH accepts optional, nullable fields with present-key semantics as described above. |
| Columns | `found_via text NULL`, `found_via_detail text NULL` on each of the five tables. No CHECK. `profile_details` gained them in migration `0137`. |
| Shared code | `packages/shared/src/api/found-via.ts`: `FOUND_VIA`, `FoundViaSchema`, `FOUND_VIA_FOLLOW_UP`, `FOUND_VIA_DETAIL_MAX`, `foundViaFields`, `normalizeFoundVia` |

**Normalisation.** The server runs `normalizeFoundVia` before every write.

- `''` stores NULL in both columns.
- An unknown channel is `400 VALIDATION_FAILED`.
- A detail is kept only when the choice has a follow-up. A detail sent with `linkedin`, `colleague`
  or no choice is dropped, not rejected.
- A blank detail stores NULL.

**Re-subscribe never overwrites.** `POST /api/subscribe` on an address already on the list fills the
answer only when the row has none (`found_via IS NULL`). The pair moves together: `found_via` takes
`COALESCE`, and the detail is written only in the same case. This holds for an active row and for a
reactivation. An active address that sends no answer makes no new write, as before.

**Erasure.** Deleting an account nulls `found_via_detail` on every row of the four tables whose
address matches the session email, case-insensitively. The match columns are `mailing_list.email`,
`feedback.email`, `vendor_requests.submitter_email` and `listing_requests.submitter_email`. The
channel enum stays, so the counts survive. It runs in the erasure batch (`AUTH_AND_RLS.md` §8).
The About you answer is different: `profile_details` is deleted with the profile by
`ON DELETE CASCADE`, so the person drops out of the `account` counts. The `profile.updated` audit
rows keep the channel, never the detail, for the audit record's retention period. A
pending anonymous claim carries the answer in `request_confirmations.payload`. Erasure deletes that row
already.

**D1 is the source of truth.** The columns are the record. The enum may ride `claim_requested`,
`listing_requested`, `mailing_list_signup` and `onboarding_completed` as `found_via` (§4). It never carries the detail. The
`vendor_request.created` and `listing_request.created` audit rows carry `found_via` (the enum, or
`null`) in their metadata, and never the detail, because audit rows are forwarded to PostHog Logs.
The `profile.updated` row carries it in `before_state` / `after_state` instead (AECI-2208).

**Where operators read it.**

- Per row: "Found us via" on the claim detail and queue, the listing-request queue, the
  `/admin/subscribers` roster, the feedback inbox and the admin user detail (AECI-2208). The admin responses carry `found_via` and
  `found_via_detail`.
- In aggregate: the `found_via` block on `GET /api/admin/audience` (`API_CONTRACTS.md` §6.10). It
  counts each channel per form inside the window, plus an unanswered row. It lists the latest 100
  `ai_tool` and `search` answers with their form and date. Each form is windowed on its own
  `created_at`. A subscriber counts on the signup day, even when a later re-subscribe filled the
  answer. The `account` form (AECI-2208) is `profile_details`, windowed on the row's `created_at`:
  the first save or skip of the About you form. Its unanswered row counts every About you row
  without an answer, including skips and `/account` saves.

**Why no CHECK.** A CHECK change on SQLite is a drizzle-kit table recreate. `vendor_requests` and
`listing_requests` have `SET NULL` children that hold the vendor terms evidence, and a recreate would
cut them (`migrations.md` §0). Zod validates every write instead. Migration `0097` is 8 plain
`ADD COLUMN`s.

## 11c. The `page_views` archive

**Answer first.** Every `page_views` day is copied to R2 at 371 days old and kept indefinitely. The 400-day
prune refuses a day the archive has not confirmed. So the D1 row survives the prune in the archive.
Decision: ADR 0050. Contract: `ADMIN_PANEL_SPEC.md` §7.4 rule 5.

**What it is.** Gzip NDJSON, one object per UTC day per table, written by the 03:00 retention job
(`apps/api/src/lib/page-views-archive.ts`). Buckets `aeci-page-views-archive-staging` and
`aeci-page-views-archive-production`, with no lifecycle rule. Demo and local dev have none.

| Key | Holds |
|---|---|
| `page_views/day=YYYY-MM-DD/page_views.ndjson.gz` | Every `page_views` row of that day |
| `page_view_classifications/day=YYYY-MM-DD/page_view_classifications.ndjson.gz` | The classification rows of those views, every classifier version |

Each line is one `SELECT *` row. Column names and values are D1's, so booleans are 0 and 1 and the JSON
columns are text. An empty day is an empty object. Each object's `customMetadata` holds `rows` and
`sha256`. The ledger `page_views_archive_days` (`DATABASE_SCHEMA.md` §9.15) lists the confirmed days.

**How it differs from §11.** The raw store keeps the capture envelope for 400 days. The archive keeps the
D1 row, with the classifier's columns and the later Turnstile verdict, indefinitely. Privacy-signal rows
are in the archive, because they are D1 rows. The archive holds no user linkage (`AUTH_AND_RLS.md` §8).

**Reading it.** No live request reads the archive. Use DuckDB over R2's S3 API with the same secret as
§11, and a read token on the archive bucket:

```sql
SELECT
  substr(created_at, 1, 10) AS day,
  count(*) FILTER (WHERE is_bot = 0) AS human_views,
  count(*) AS all_views
FROM read_json(
  's3://aeci-page-views-archive-production/page_views/day=2026-07-*/page_views.ndjson.gz',
  format = 'newline_delimited'
)
GROUP BY ALL
ORDER BY day;
```

Join a classification to its view on `page_view_classifications.page_view_id = page_views.id`. Read the
classification objects with the same `read_json` call and their own path.

**Health.** Metric `aeci.pageviews.archive`, alert `pageviews-archive-failed`, runbook "page_views
archive failed" in `docs/runbooks/alerts.md`.

## 11d. Plan-change ranking snapshots

**Answer first.** Every time a plan starts or ends on a product, AECi writes two JSON snapshots of that
product's ranking to R2: one at the event and one 30 days later. They are kept at least four years under
an R2 bucket lock, so nobody can delete or overwrite them. They are the records behind the Terms'
"Payment never changes the order in which products are listed or returned in search"
(`SEARCH_RANKING.md` §7a, counsel Q23). Decision: ADR 0056.

**What it is.** One JSON object per snapshot, written by the 15-minute `plan-snapshot` sweep
(`apps/api/src/lib/plan-snapshot-sweep.ts`) into the existing `UPLOADS` bucket of each tier:
`aeci-uploads-staging`, `aeci-uploads-demo` and `aeci-uploads-production`. Local dev writes the local
emulated bucket. The ledger `plan_change_snapshots` (`DATABASE_SCHEMA.md` §9.16) lists every snapshot
and its key.

| Key | Holds |
|---|---|
| `evidence/plan-snapshots/product=<product id>/<event_at>-<start\|end>-<event\|followup>-<row id>.json` | One snapshot |

Listing one product's prefix returns its snapshots in date order. Each object's `customMetadata` holds
`schema`, `sha256`, `product_id`, `kind` and `phase`.

**The snapshot.** `schema` (1), the ledger row (`snapshot_id`, `product_id`, `kind`, `phase`, `cause`,
`license_id`, `event_at`), `taken_at`, `commit_sha`, and:

- `plan_now`: whether a live license is on the product at `taken_at`. Context, not an input.
- `product`: slug, name, hidden, promotion status. NULL with `reason: "product_missing"` for a
  retracted product.
- `inputs`: `listing_tier` and its inputs (`productListingTier`), review count, both rating averages,
  `created_at`, integration count, and `algolia_record`, the record the sync would write now
  (`toAlgoliaProduct`), or NULL when the sync would delete it. If the transform throws,
  `algolia_record_error` says why and the rest of the snapshot is kept.
- `positions`: one entry per list, `{ list, sort, rank, of }`. `/products` and each taxonomy page the
  product is on, under the default `created` order through `buildProductsWhere` and
  `resolveProductOrderBy`, and `home:most-integrated` under the home stat's own order. `rank` is
  1-based, NULL when the product is not in the list.

Positions are computed from live D1 at `taken_at`, not from cached pages or the Algolia index.
Algolia's Newest replica uses whole-second timestamps and different tie breakers, and its sync can
lag D1, so a saved D1 position is not a search position. `algolia_record` is the record the sync
would write, not the stored index record. See `SEARCH_RANKING.md` §7a.

No personal data: no actor, no email, no billing account. The vendor's company name rides in the
search record, as on the public page.

**The lock.** One rule per bucket on the prefix `evidence/`, retention 1461 days (4 years). Chris adds
it by hand after the first deploy (`docs/environments.md` "Logo storage deployment"). R2 refuses an
overwrite or a delete of a locked object, so the sweep checks for the key before it writes, and adopts
an object an earlier run left behind. A lock rule on the bucket also stops anyone emptying the bucket.

**Reading it.** No live request reads a snapshot. `runbooks/legal.md` "Pull the ranking evidence for a
product" gives the D1 query and the `wrangler r2 object get` command.

**Health.** Metric `aeci.plan_snapshot.run` (the liveness heartbeat), the `plan-snapshot` row on
`/admin/system`, and the `plan_snapshot_overdue` data-quality check for a row still unwritten 24 hours
after it was due. Runbook "Plan-change snapshot sweep" in `docs/runbooks/alerts.md`.

## 11e. The acceptance chain

**Answer first.** Each night AECi writes the SHA-256 fingerprints of the agreement acceptance and
license grant rows that changed to one hash-chained JSON file in R2, and DigiCert timestamps it. The
files are held by an indefinite R2 bucket lock. They prove an acceptance was not edited after the
fact (counsel Q5(c), ruling 15). They are not a backup: they hold fingerprints, not rows. Decision:
ADR 0057.

**What it is.** One JSON file a night, written by the daily `acceptance-chain` job
(`apps/api/src/lib/acceptance-chain-export.ts`, 18:00 UTC) into the existing `UPLOADS` bucket of each
tier. Local dev writes the local emulated bucket. The ledger tables `acceptance_chain_exports` and
`acceptance_chain_rows` (`DATABASE_SCHEMA.md` §9.17) record each file and each row's last fingerprint.

| Key | Holds |
|---|---|
| `evidence/acceptance-chain/<seq, 6 digits>.json` | One night's file |
| `evidence/acceptance-chain/<seq, 6 digits>.tsr` | DigiCert's RFC 3161 reply for that file's SHA-256 |

Each file's `customMetadata` holds `schema`, `seq`, `sha256` and `prev_sha256`.

**The file.** Canonical JSON, keys sorted, one trailing newline: `schema`
(`aeci.acceptance-chain/1`), `seq`, `day`, `created_at`, `prev_sha256` (NULL at seq 1),
`fingerprint_version` (1), `entries` and `state_sha256`. Each entry is `{ table, id, op, fingerprint,
fields }`, where `op` is `upsert` or `delete` and a `delete` has no `fields`. `fields` holds only
columns that are not personal: ids, versions, dates, statuses and `text_sha256`. `state_sha256` is one
hash over every live row's `table:id:fingerprint` line, sorted.

**No personal data.** No email, name, title, IP address or browser. The fingerprint covers the email
and the signer's name, so a fingerprint stays in R2 after the D1 row is deleted. Chris accepted that
(ruling 1A). `ip` and `user_agent` are not in the fingerprint at all.

**The lock.** One rule per bucket on the prefix `evidence/acceptance-chain/`, held indefinitely. Chris
adds it by hand after the deploy (`docs/environments.md` "Acceptance chain lock"). The job checks for
the key before it writes, and adopts a file an earlier attempt left behind.

**Reading it.** No live request reads the chain. `ops:verify-acceptance-chain` checks it end to end,
and `runbooks/legal.md` "Prove an acceptance was not edited" gives the steps for one acceptance.

**Health.** Metric `aeci.acceptance_chain.run` (the liveness heartbeat), the log line
`aeci.acceptance_chain.timestamp_failed`, and the `acceptance-chain` row on `/admin/system`. Runbook
"Acceptance chain export" in `docs/runbooks/alerts.md`.

## 11f. The per-product daily rollup

**Answer first.** The 07:00 home-stats ranking of "Most viewed" and trending reads closed days from
`page_view_product_daily`, a daily count per attributed product (AECI-2262, `DATABASE_SCHEMA.md` §9.18).
Only the partial first day and today come from raw `page_views`. The numbers are the same as the raw
read on the same data. A spec proves it. The refresh after a catalog write reads neither table: it
re-hydrates the stored ranking (AECI-2379).

**What it holds.** Views per day, product, `human`, `owner_visit` and traffic class, for rows that pass
`NOT_INTERNAL`. No visitor identifier, no path and no network. It adds no personal data. It is pruned at
400 days with the raw rows.

**When it changes.** The 00:45 `traffic-classify` run rebuilds the 32 closed days ending yesterday. A
classification backfill rebuilds each day it classifies. Between rebuilds, a late row and a new
operator anchor reach the raw read first and the rollup the next night.

**In-app navigation counts (AECI-940, ruled 2026-12-16).** From the AECI-940 deploy, an in-app
(SPA) view of a product or vendor page carries its `product_id` or `vendor_id`, resolved at ingest
by the slug in its path, as an arrival's is. Before it, ingest named the product on arrivals only,
so this rollup, "Most viewed" and trending counted an in-app view of a product page for nobody.
Pair-page views were never affected. Per-product counts therefore rise from the deploy day with no
change in traffic, and `POST_LAUNCH_MONITORING.md` §3d dates it per tier. The SPA backfill in
`scripts/ops/2026-12-spa-entity-backfill/` fills older rows. The nightly rebuild then picks them up
for the last 32 days, and its README says how to rebuild older days.

**What still reads raw.** The per-day series, the digest, the `/admin/traffic` panels and vendor
performance (AECI-2262's later slices). Distinct visitors and the ASN and country filters stay live
reads bounded to the window (Chris, 2026-11-29).

## 12. Related

- [`OBSERVABILITY.md`](./OBSERVABILITY.md) — logs, metrics, alerts, the metric
  catalogue and its cardinality budget.
- [`POSTHOG_MIGRATION_SPEC.md`](./POSTHOG_MIGRATION_SPEC.md) — the migration
  contract, the consent decision record, and the project topology.
- [`ANALYTICS_BASELINE.md`](./ANALYTICS_BASELINE.md) — the AECI-326
  starting-numbers snapshot and the weekly read procedure.
- [`ADMIN_PANEL_SPEC.md`](./ADMIN_PANEL_SPEC.md) §7 — the consent-independent
  operator console over `page_views`.
- [`adr/0041-raw-page-view-store.md`](./adr/0041-raw-page-view-store.md) — the raw
  page-view store in R2 (§11).
- [`adr/0045-edge-request-log-via-logpush-to-r2.md`](./adr/0045-edge-request-log-via-logpush-to-r2.md)
  — the edge request log in R2 (§11a).
- [`API_CONTRACTS.md`](./API_CONTRACTS.md) §6.7, §6.13 and §6.10, and
  [`DATABASE_SCHEMA.md`](./DATABASE_SCHEMA.md) §2a, §8.1 and §8.1a — the wire fields, the columns
  and the admin read of self-reported attribution (§11b).
