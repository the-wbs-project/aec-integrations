# AEC Integrations — Code Review Checklist

> Draft for the Postgres flip (AECI-2594), pending the go ruling AECI-2600. Production runs on D1 until the cutover (`docs/runbooks/postgres-cutover.md`).

**Audience:** LLMs and humans performing pre-merge code review.
**Scope:** All changes in this branch against the base branch.
**Companion documents:** `STAGE_1_SPEC.md` (intent), `API_CONTRACTS.md` (contracts), `DATABASE_SCHEMA.md` (data layer), `AGENTS.md` (stack constraints), `ANGULAR_STYLE_GUIDE.md` (Angular + TypeScript conventions, lint enforcement), `UNIT_TESTING_GUIDE.md` (test standards), `CODE_REVIEW_EXEMPTIONS.md` (findings the team has consciously accepted or deferred).

**Pre-implementation half:** this document reviews a **diff**. The **plan** gets reviewed earlier, by step 4.5 of the `spec-anchor` skill (`.agents/skills/spec-anchor/plan-check.md`), which rates findings 🔴 CRITICAL / 🟡 MAJOR / 🔵 MINOR against the same governing docs. The vocabulary is deliberately different so you can tell at a glance which reviewer produced a block.

---

## Approach

Before flagging anything, read the surrounding context of each changed file — not just the diff lines. The diff alone hides intent and context.

Then:

0. **Load `CODE_REVIEW_EXEMPTIONS.md`.** Any finding the rest of this document would otherwise produce gets cross-checked against the active entries there. Matching findings are dropped silently from the output (do not list them, do not mention the exemption ID). Expired entries — where the linked Linear issue has closed or the date has passed — do **not** suppress findings; report the underlying issue normally and add one line at the bottom of the review noting the expired exemption ID. See `CODE_REVIEW_EXEMPTIONS.md` §"How this file works" for the active/expired rules.
1. Find the Linear issue this PR claims to address. Read the issue and the linked spec section. Does the diff implement what was asked? Implementation that doesn't match intent is the most expensive defect class.
2. Walk the diff file by file. For each, ask the questions in the categories below.
3. Compile findings into the output format at the bottom.

Severity is binary: blocker or major. Anything else does not get reported. Style nits, formatting, micro-optimizations, naming preferences — skip them. The CI gate handles formatting; the unit testing guide handles coverage. Reviewers handle correctness, security, and intent.

**Items tagged `Lint: ✅` are enforced mechanically — do not hand-check them.** They fail `pnpm lint` (the `lint-and-types` CI job, a required check on `main`), so a PR that reaches review cannot be violating them. Spending review attention there is wasted; spend it on the untagged items, which are the ones a machine cannot decide. The tag mirrors the `Lint: ✅` / `Lint: 🟡 review-only` convention in `ANGULAR_STYLE_GUIDE.md` §24, which holds the full rule-to-constraint matrix. If you believe a tagged item is genuinely violated in a diff, the lint rule has a gap — that's a defect in the rule, so report it as such rather than as a one-off review finding.

---

## Categories to check

### Spec alignment

The most distinctive concern for this codebase. Code that diverges from the spec is a defect even if it works.

- Does the diff implement what the linked spec section describes?
- If the diff modifies behavior covered by a spec section, does the spec get updated in the same PR?
- If the PR adds or renames a `docs/*.md` (or root doc) that governs work, is it added to the `AGENTS.md` source-of-truth table in the same PR? (No orphaned governing docs — see AECI-106.)
- If the diff changes how traffic is classified, does `docs/BOT_TRAFFIC_CLASSIFICATION.md` change in the same PR, including Part 1 where it is affected? `classification-doc-check.yml` goes red when a watched file (`WATCHED_FILES` in `scripts/ci/check-classification-doc.mjs`) changes without the doc, but it cannot judge the edit or the opt-out. Missing, or a `**Classification doc:** no rule impact` line on a change that has one, is a **MAJOR**.
- If the diff changes a surface the product docs describe (`apps/web/src/content/docs/**`, rendered at `/docs/*`), does the matching docs page change in the same PR? The vendor guide names portal controls by their labels, so a relabelled button makes it wrong. Walk the diff against the `docs/HELP_IMPACT_REVIEW.md` §3 trigger map and read the PR's `**Help impact:**` line (`none` / `text`). A diff that makes a help page wrong with no page change, or a missing or placeholder verdict, is **MAJOR**; `help-impact-check.yml` reads the line, not the diff. A `text` verdict on Plans or How ranking works is also a legal `text` verdict (see "Legal documents"). This is the sync rule of `STAGE_2_PRODUCT_DOCS_SPEC.md` §4 (vendor tranche AECI-1104; verdict AECI-2441).
- Does the code use the entity types, error codes, and field names defined in `API_CONTRACTS.md` and `DATABASE_SCHEMA.md`?
- Does the code respect the constraints in `AGENTS.md` (DB access is Drizzle `node-postgres` over the `HYPERDRIVE` binding via `getDb(env)`: no Prisma, no Accelerate, no D1 or SQLite driver, no `DATABASE_URL`; atomic writes use `runBatch(db, [...])` from `apps/api/src/db/batch.ts`, never `db.batch` directly; cacheable SSR responses set `Cache-Tag` via the AECI-56 helper; zoneless; light theme only; no pay-for-placement; i18n strings wrapped)? `Lint: ✅` for the statically-checkable half — no Prisma / Accelerate / D1 or SQLite driver / connection vars, no `zone.js` or `NgZone`, no `dark:` variant or `.theme-dark` block, no forbidden `Vary` (AECI-549). The rest — `db.batch([...])` atomicity, `Cache-Tag` emission, no pay-for-placement, i18n wrapping — is `Lint: 🟡 review-only` and still needs your eyes.

- Does the diff add a form opened from a button in a list row, a table row or a card, and show it inline under that row or card? It opens in a dialog instead, in the vendor portal and the admin console alike (`DESIGN.md` "The Detached-Form Rule", ruled 2026-11-27, extended to the console by AECI-2482). The model is a Spartan `BrnDialog` that opens on its title, cannot be dismissed while it sends, closes on success and announces once closed (`vendor/components/vendor-logo-field.ts`). In the console, reuse the shared `AdminFormDialog` (`admin/console/admin-form-dialog.ts`, AECI-2483), never a hand copy. A new inline one is **MAJOR**. A confirmation that asks for no entry may stay inline beside its button.

- Does a page the diff touches behave like the other pages with the same pattern (paging, filters, sort, view toggle, empty/loading/error states)? A difference nobody has ruled on is **MAJOR**: raise it with Chris rather than fixing or accepting it silently. `DESIGN.md` "The Same-Behavior Rule".

- If a `## Spec Review` block exists for this issue (posted in the conversation, a Linear comment, or the PR body), were its findings addressed or explicitly waived? An unaddressed plan-time **CRITICAL** is a **BLOCKER** here; an unaddressed **MAJOR** stays **MAJOR**. If the plan check was never run and the diff contradicts its spec section, say so.

If the spec is wrong, that's also a defect — flag it. Do not silently work around it. Note that the docs are stale in known places: cite the code as well as the doc before calling a divergence a defect.

### Legal documents

The `/legal/*` pages are public promises, and the two vendor agreements are accepted at a recorded version. `docs/LEGAL_IMPACT_REVIEW.md` is the governing doc; its §3 trigger map says which behaviour each section describes, and its §5 is the diff-time procedure.

- Does the PR description carry a `**Legal impact:**` line with a verdict (`none` / `text` / `decision`) and a reason? Missing, placeholder, or `none` with no classes named is **MAJOR** on its own. `legal-impact-check.yml` reports this too, but it reads the body, not the diff.
- Walk the diff against the §3 trigger map. Does the change make a sentence on a live legal page false? That is 🔴 **BLOCKER** until the text that fixes it is in the same PR: a new field collected, a new email purpose, a new log or third-party script, a moderation or contest flow that differs from the policy, a price, refund, renewal or subscription rule that differs from the agreement.
- Does the change add a fact a legal page should state but does not contradict one? **MAJOR** until the text is in the PR or a linked legal issue exists under §27.2.
- Did the plan carry a `decision` verdict, and is Chris's ruling recorded on the issue? An unruled `decision` is a **BLOCKER**: the work was not his to approve by building it.
- Unsure whether a sentence is made false? Ask the legal agent (`docs/LEGAL_IMPACT_REVIEW.md` §6) and quote its answer in the finding. Its read does not replace Chris's ruling or counsel.
- If the diff touches `apps/web/src/content/legal/`: `last_updated` moved; a version bump with archive and `## Change history` line when the document is in force; `LEGAL_AGREEMENT_CURRENT_VERSIONS` for the two agreements; Chris's ruling on the issue, and sign-off fields that claim no counsel approval (ruling 95, `legal/README.md`). `docs/PRICING_RULES.md` and the Managed Plan Agreement still agree.

### Bugs and logic errors

- Off-by-one errors, wrong operators, inverted conditions
- Race conditions, async/await misuse, unhandled promise rejections
- Null/undefined dereferences that will throw at runtime
- Wrong handling of empty arrays, zero values, missing optional fields
- Incorrect handling of pagination edges (last page, empty result set)
- State machine transitions that allow invalid `from_state → to_state` paths
- Incorrect denormalized count maintenance (review_count, integration_count drift from truth)

### Security

- Unsanitized user input rendered to DOM or passed to `innerHTML` / `eval` / `bypassSecurityTrust*`
- Auth checks missing on protected Worker endpoints
- Authorization checks missing (authenticated but not the right role/owner)
- Sensitive data (tokens, emails, personal info) logged or returned in error responses
- API responses that leak more data than the contract requires
- Missing CSRF protection on state-changing endpoints
- CORS policy too permissive
- Webhook handlers without HMAC signature verification
- Secrets in code (API keys, tokens, passwords) — even commented out
- `.dev.vars` or `.env` files added to commits
- SQL constructed via string concatenation (use Drizzle's query builder or parameterized `sql` templates, never interpolation)
- Banned-user enforcement missing on write paths
- A `<form>` that is not `method="dialog"` or `method="get" action="/search"`, or a form `(submit)` handler that calls `preventDefault` without a replay guard (use `(aecSubmit)`). Before hydration a GET form submits natively and GETs the page with every answer in the address, which the edge log and PostHog keep. A form the component submits takes `method="dialog"`. A no-JS search form takes `method="get" action="/search"`. A new form component gets a route in `e2e/forms-before-hydration.spec.ts`. A new page that reuses a listed component needs none (DESIGN.md "Forms are inert before hydration", AECI-1919). The lint guard `form-declares-method` catches the attribute, not the missing spec line.

### Authorization model

- Does the change touch a table covered by RLS policies? If so, has the policy been verified for the new access pattern?
- Worker code using the Supabase service role key without justification (defeats RLS)
- Role check missing or wrong (`role === 'admin'` vs `role === 'vendor_admin'` mix-up)
- Vendor-scoped operations not checking `vendor_id` matches the authenticated user
- Does the diff add a **new** `/api/vendor/*` write? Its domain rules and its `runBatch` call belong in a function under `apps/api/src/lib/` that takes `db` and the actor as plain values, so a caller that is not a web route can reach the same rules. The handler parses the body, runs the ownership or seat check and calls it. The model is `applyMappingEdit` in `lib/connector-mapping-edit.ts`, which the vendor and admin routes share. Where the function must stamp a vendor audit row, pass the stamp in as `commitVetoChange` does, and take `metadata.source` as a parameter, not a constant. A new vendor write whose rules live only in the handler is **MINOR**. Existing writes are not rewritten for this. The reason is the parked vendor API and MCP server (AECI-2337): the 2026-12-15 audit found 71 vendor writes and none callable without the request context.
- Worker route writes to a table that has a permissive RLS policy for the calling user but the code uses the Supabase service-role key instead of the user's JWT (defeats RLS, masks auth-model violations). See `AUTH_AND_RLS.md` §3.1 (the split-identity seam register) for the operations that legitimately require service role — anything outside that list should use a JWT-scoped client, and a new service-role call should be added to that register in the same PR.

### Performance

- N+1 query patterns: fetching a list, then making a query per item
- Missing pagination on list endpoints (no implicit "return everything")
- Missing indexes for new query patterns (check `DATABASE_SCHEMA.md` — was the new index added?)
- Synchronous blocking work in Worker request handlers (heavy CPU on the request path)
- Missing debounce/throttle on high-frequency event handlers (search-as-you-type, scroll, resize)
- Heavy computation inside Angular templates (move to computed signals or pipes) — see `ANGULAR_STYLE_GUIDE.md` §8, §11
- Large data structures loaded into memory when streaming would work
- Cache headers missing or wrong TTL on cacheable responses
- `ctx.waitUntil()` missing on fire-and-forget side effects (writes that block the response unnecessarily)

#### Operating notes (moved from CLAUDE.md, 2026-09-23)

Connection budget and fan-out (AECI-666, ADR 0021's 2026-08-27 amendment). `Lint: 🟡 review-only`.

- A Worker invocation may hold only about 6 connections waiting for response headers. `fetch`, KV, R2, the Cache API, Queues `send()` and outbound WebSockets all count. A `fetch` whose body is never consumed keeps holding one.
- Past the limit the runtime cancels stalled responses. A cancelled `fetch` returns a promise that never settles, so the caller's own `catch` never fires and the work is lost with no log line. The invocation is eventually killed as hung (`"your Worker's code had hung and would never generate a response"`), taking every other in-flight task with it. That is how the promote post-commit hooks silently dropped Algolia upserts and cache purges on about 8% of production promotes.
- AECI-651 halved the cost of every emission: one `logToPosthog` call is now one connection, not two. The budget is still a budget.
- Flag any path that does not read a response body and does not call `discardResponseBody(res)` from `@aeci/shared/response-drain`. Error paths that only inspect `res.status` count.
- Flag any unbounded `Promise.all` of `fetch`. If the upstream takes a batch, send one request (the §26.5 audit forwards go through `logBatchToPosthog`: N entries, one request). If it genuinely has no batch endpoint (Google Indexing, the GoTrue per-id and per-email lookups), it must run through `mapWithConcurrency(items, WORKER_CONNECTION_LIMIT, fn)` from `@aeci/shared/concurrency`.
- Flag a Queue producer that sends more than one message with one `send()` per message. It must use `queue.sendBatch()`.
- Batching beats bounding. Bounding beats nothing.
- Fire-and-forget `waitUntil` work in the promote path must go through `dispatchHook`. Its 20s watchdog turns a wedged transport into a `console.warn` instead of a dead invocation. It is 20s and not 30s because `waitUntil` extends execution only up to 30s, so a 30s watchdog races teardown and its warning never lands.

### Error handling

- Unhandled promise rejections
- Silent catch blocks: `try { ... } catch {}` with no logging or rethrow
- Errors caught but the original error context lost (`throw new Error('failed')` loses the cause)
- API or Worker responses that return 200 with an error payload instead of the right HTTP status code
- No fallback when an external dependency (Algolia, Linear, Resend) fails
- Errors thrown from `ctx.waitUntil()` work that silently fail and never reach the observability plane
- New code path that can throw but doesn't include the error in audit log

### Data integrity and audit

- Write path that mutates state but emits no `audit_log` row at all (the builders are `auditInsert` / `workflowTransitionInsert` in `apps/api/src/lib/audit.ts`)
- Write path that mutates an entity and writes `audit_log` outside the **same** `runBatch(db, [...])` call — both must commit together (see `DATABASE_SCHEMA.md` §18). `runBatch` is the one transaction. A statement outside it commits on its own
- Cache purge (`POST /admin/purge`) fired inside the `runBatch(db, [...])` call instead of after it commits, or not wrapped in `ctx.waitUntil()` on the response path
- Write path that affects cached pages but doesn't purge the relevant cache tags (see `CACHE_STRATEGY.md` §5)
- Migration that's not forward-only safe (drops a column the old code still reads)
- Schema change without corresponding migration file
- Schema change without `DATABASE_SCHEMA.md` updated in the same PR
- Denormalized counts updated in one place but not the corresponding place (review approval doesn't increment `review_count`)
- Foreign key constraints missing where the relationship is required
- Soft-delete pattern violated (hard deletion where the spec calls for `status = 'archived'`)

### Observability

> **Two vendors are live right now** (ADR 0024 dual-run). PostHog is where the migration is
> going. **AECI-651 has since deleted the Datadog leg**, so PostHog is the only plane; a PR
> that reintroduces a Datadog dependency is wrong.

- Telemetry dispatched **without** `ctx.waitUntil(...)` — a forward must never block the response
- A forwarding failure that can **throw**. Every transport leg must `console.warn` and swallow;
  a telemetry outage must not become a 500
- Telemetry emitted only on one vendor's leg where the fan-out expects both (during the dual-run,
  call sites emit once and the per-Worker adapter fans out — a call site that reaches a vendor
  client directly has bypassed the seam)
- A **metric** tagged with a concrete path instead of the matched route pattern, or tagged with
  raw `status` instead of `status_class` (the code belongs on the error log). Route patterns
  contain colons, so `key:value` tag strings split on the **first** colon only
- **A user / person / session id on a metric** — never. Ids belong on logs and events, and only
  where a genuine Supabase user id is in hand (`posthogDistinctId`; omit the attribute entirely
  otherwise, never mint a per-request id)
- **A new metric tag added without redoing the cardinality arithmetic.** PostHog guardrails at
  1,000 series per window and series identity includes resource attributes — `version` alone
  doubles every dimension while two deploy versions are live. The standing rule is in
  `OBSERVABILITY.md`; adding a dimension is a budget decision, not a one-line change
- Failure and liveness collapsed into one signal — emit on **every** run with an `outcome` tag,
  and never alert below-threshold on a failure-only slice (it is empty on healthy days, so the
  alert fires constantly)
- A new **product event** shipped without its row in `ANALYTICS.md` §4, or a **renamed** shipped
  event (a rename splits the series; there is no rename-and-backfill)
- Free text in an event property (§2 of `ANALYTICS.md`) — identifiers and shapes, never contents
- A browser capture placed in the wrong consent tier: errors + web vitals are Tier 2, and
  nothing else is (every visitor, DNT/GPC included, memory persistence, no identifier). The
  Privacy Policy names exactly those two, so any other event before consent is a defect: AECI-2568
  retired `app_started` for that reason. Pageviews, the event catalogue and `identify`/groups are
  Tier 3 (consented only). Writing anything persistent pre-consent is a defect
- A new `page_views` column that does not say what a privacy-signal row stores in it. A DNT/GPC
  row (`privacy_signal = true`, AECI-1386) is an anonymous counter. A column that identifies the
  browser, network or link must be added to `PRIVACY_NULLED` in `routes/page-views.ts`, and the
  privacy policy checked

### API contract integrity

- New endpoint without a Zod schema in `packages/shared/`
- Response shape that doesn't match the documented contract
- Error code that doesn't exist in the documented error code table
- Endpoint that returns sensitive data not in its documented response shape
- HTTP status code that doesn't match the conventions in `API_CONTRACTS.md` §4.1
- Breaking change to a contract without updating both the schema and the consumers

### Postgres SQL and transactions (draft, ADR 0065)

These replace the D1 limits (5 compound-SELECT terms, the bound-parameter cap, expression depth
100, the table-recreate cascade). None of those limits exist on Postgres. The checks below do.

- **MAJOR**: A check-then-write guard that is safe only because writes run one at a time. `runBatch`
  runs one SERIALIZABLE transaction and retries the whole unit up to 3 times on SQLSTATE 40001 or
  40P01 (`apps/api/src/db/batch.ts`). Code inside the unit must be safe to re-run: no side effect
  (a `fetch`, a queue send, a purge) may sit between its statements.
- **MAJOR**: A guard that aborts by any means other than the abort helpers (`abortIf`,
  `abortIfNoChange`, `abortIfChangeCountIsNot`). They raise SQLSTATE `AE001` with the guard token.
  The caller detects it with `isAbortError(error)`, passing the error itself, not its message text.
- **MAJOR**: Constraint errors matched on message text. Use `isUniqueViolation`,
  `isForeignKeyViolation` or `constraintViolation` from `apps/api/src/db/errors.ts`. They read
  SQLSTATE 23505, 23503, 23514 and 23502.
- **MAJOR**: A SQLite-only form in SQL. `apps/api/scripts/check-sqlite-only-sql.mjs` refuses
  `json_extract`, `group_concat`, `strftime`, `GLOB`, `INDEXED BY`, `PRAGMA` and `NOCASE` in lint.
  It does not catch `INSERT OR IGNORE` or a two-argument `min(a, b)` / `max(a, b)`, so review must.
  Dialect differences go through `apps/api/src/db/dialect.ts` (`scalarMin`, `scalarMax`).
- **MAJOR**: A boolean column compared to `1` or `0`, or written as an integer. Booleans are
  `boolean` on Postgres.
- **MAJOR**: An integer that can pass 2^31 on an `integer` column: epoch milliseconds, sort keys,
  ASNs. Use `bigint`.
- **MAJOR**: An `INSERT ... SELECT` that writes an explicit `NULL` into an identity column. Postgres
  refuses it. Omit the column or draw `nextval`.
- **MINOR**: A read with no `ORDER BY` whose result a test compares in order. Postgres returns heap
  order, and the test harness's `DELETE` reset reuses slots, so the test flakes.
- **MINOR**: A query that fans out with `Promise.all` on one request. All queries share one `pg`
  connection per invocation, so they run one after another.

### Text sorting and collation (AECI-825)

Every default in this stack sorts by byte or code unit, so case decides the order unless something
overrides it. Every regression below is **silent** — the sort still returns 200 and still
looks sorted, so nothing but review or a test catches them.

- **MAJOR** — An `ORDER BY` on a name/title/label column that is not `textAsc` / `textDesc` /
  `textDir` (`apps/api/src/lib/collation.ts`). Byte order ranks `ADP Workforce Now` above
  `Access Coins Evo`. Slugs, ids, enum tokens and ISO timestamps are exempt: byte order is correct
  and cheaper there. A column-level `COLLATE` is never the fix (the database locale is open, ADR 0065
  §5.1).
- **MAJOR** — A sort on a column or expression that can be NULL, written as a bare `asc` /
  `desc`, with no `WHERE` or earlier term that places the NULLs. Use `ascNullsFirst` /
  `descNullsLast` (`apps/api/src/lib/collation.ts`). Postgres puts NULLs last ascending, where
  SQLite put them first, so a bare sort flips the order silently (AECI-2610, `API_CONTRACTS.md` §3.2
  "NULL order"). Never `asc nulls last` or `desc nulls first`: each changes the established order.
- **MAJOR** — A case-folded `ORDER BY` on a `LIMIT`/`OFFSET` query with no unique trailing term.
  `lower()` reports `ADP` and `adp` as equal, so the AECI-99 `id ASC` tiebreaker is now load-bearing:
  without it, a row on a page boundary can appear twice or not at all.
- **MAJOR** — An in-memory sort of display text using a bare `.sort()`, `a < b`, or an unpinned
  `localeCompare`. Use `compareText` from `@aeci/shared/text-sort`. An unpinned `localeCompare`
  resolves against the ambient locale, which can differ between the SSR Worker and the browser.
- **MAJOR** — An Algolia replica `ranking` pointed at a display attribute (`asc(name)`) rather than
  the folded key (`asc(name_sort)`). Adding a new sort-key attribute also requires a **full reindex
  per environment** — the incremental sync is watermarked on `updated_at` and will not backfill it.

### Caching

- Cacheable response without `Cache-Control` headers
- Non-cacheable response (user-specific, write) without `Cache-Control: private, no-store`
- Write path that purges the wrong set of cache tags, or fails to call `POST /admin/purge` after a write that affects cached pages (consult the tag vocabulary in `CACHE_STRATEGY.md` §2; the `STAGE_1_SPEC.md` §9.3 URL-invalidation map is superseded)
- Cache key that includes user-specific data, fragmenting the cache
- **BLOCKER** — Cached SSR route reads a request cookie and bakes the value into rendered HTML (cookie/cache pollution). Visitor-state cookies must be stripped before forwarding to SSR for cacheable routes, or the route must not be cached. See `STAGE_1_SPEC.md` §9.1a.
- **BLOCKER** — 404 / not-found returns HTTP 200 with a long TTL (the "pinned 404" trap). 404 must return status 404 with TTL ≤60s. See `STAGE_1_SPEC.md` §9.1b.
- **MAJOR** — `Lint: ✅` Response emits a forbidden `Vary` header (`Vary: Cookie`, `Vary: User-Agent`, etc.) that fragments the edge cache without a corresponding `Cache-Tag` advantage. `Vary: Accept-Language` is permitted (URL-prefix locale dispatch already handles the variance); any other `Vary` value is rejected unless there's an explicit, documented reason. Use URL-prefix segmentation instead. Enforced by `no-restricted-syntax` on `headers.set`/`append` and the object-literal form (AECI-549); test files are exempt because fixtures legitimately build a forbidden `Vary` to prove the middleware strips it.
- **MAJOR** — `CLOUDFLARE_API_TOKEN` scope broadened beyond `Zone.Cache Purge` on `aecintegrations.com`.

### Accessibility

- New interactive element without keyboard support
- New form input without a `<label>` (placeholder is not a label)
- Color used as the only signal (error states need icons + text, not just red)
- New text that doesn't pass contrast against the theme background (Clay used for body text — see `STAGE_1_SPEC.md` §2a.4)
- Heading hierarchy broken (h1 → h3 with no h2)
- Decorative images without `alt=""`
- Spartan UI component overridden in a way that breaks its built-in a11y
- Reduced motion not respected on new animation
- ARIA attributes used where semantic HTML would suffice

### Internationalization

- `Lint: 🟡 review-only` Hardcoded English string in a template (must be wrapped in `i18n` attribute). AECI-549 evaluated `@angular-eslint/template/i18n` and rejected it: its attribute check flagged 53 sites in this codebase and **none** were real copy (`d`, `stroke-linecap`, `rel`, `inputmode`, `aria-labelledby`, `selectionMode`, …), because the rule is configured by denylist and the allowlist we would need is inexpressible. A rule with that false-positive rate is worse than no rule. This stays the reviewer's job.
- Hardcoded English string in code (must use `$localize` tagged template)
- Date or number formatted without locale awareness
- New entity that should accept localized variants but doesn't write to `translations`
- `Lint: ✅` Logical CSS properties (margin-inline-start) NOT used in directional contexts — important for future RTL languages. Enforced by the `logical-properties` rule in `apps/web/scripts/check-source-constraints.mjs` (AECI-153), which scans `.ts` and `.html` for `ml-*` / `mr-*` / `pl-*` / `pr-*` / `text-left` / `text-right`.
- **MAJOR** — New locale added without updating both `angular.json` `i18n.locales` and the SSR Worker's `LOCALES` constant. The two must stay in lockstep; an out-of-sync `LOCALES` means the Worker can't dispatch the new prefix or purge across it.
- **MAJOR** — Translation merge code path that doesn't apply per-field fallback to canonical (missing overlay field → blank instead of canonical value). See `STAGE_1_SPEC.md` §7a.2.

### Theming

- `Lint: ✅` Dark-theme surface reintroduced: a `dark:` Tailwind variant, a `.theme-dark` block, a `@custom-variant dark` re-declaration, a `prefers-color-scheme: dark` query, or `[data-theme]` switching. AECi ships a single light theme (AECI-226) and dark theme is not roadmapped — the Stage 2 reintroduction was dropped (`STAGE_2_SPEC.md` §9); if it is ever revisited it returns as a semantic-token block, not as scattered utilities. Enforced two ways (AECI-549): `no-restricted-syntax` covers `.ts` including inline templates, and `apps/web/scripts/check-source-constraints.mjs` covers external `.html` and `.css`, which ESLint structurally cannot read as class strings. (This item previously read "renders correctly in light but not dark" — that predates AECI-226 and no longer applies.)
- `Lint: ✅` Color hardcoded instead of using a theme token (`--surface-base`, `--text-primary`, etc.) — a hex literal, `rgb()`/`hsl()`/`oklch()`, a raw Tailwind palette class (`bg-zinc-100`), or `text-white`/`bg-black`. See `ANGULAR_STYLE_GUIDE.md` §20. Enforced two ways since AECI-597, the same split as the dark-theme item above: `no-restricted-syntax` covers `.ts` including inline templates, and `apps/web/scripts/check-source-constraints.mjs` covers external `.html` and `.css`. Scoped to **apps/web** — `apps/api`'s transactional email HTML is legitimately hex, because email clients don't support CSS custom properties. (This item read `Lint: 🟡 review-only` between AECI-549 and AECI-597, and before AECI-549 `STAGE_1_PHASE_2_SPEC.md` claimed an enforcement that did not exist.)
- Still your job here: **which** token. `rgb(0 0 0 / α)`, `bg-transparent`, and `border-transparent` are deliberately allowed, and lint cannot tell you that Clay is over its 5%-of-a-screen budget, that Bone is being used as a page background, or that an accent pairing fails WCAG AA. See `DESIGN.md` §Named Rules.
- Vendor-uploaded content not wrapped in the neutral media block container
- Brand accent (Clay, Forest) used in a low-contrast context that fails WCAG AA
- **BLOCKER** — A `data-theme`-dependent value is rendered in SSR for a cacheable route (same cookie/cache pollution rule as Caching above). Theme must be applied on the client after hydration for cached routes; server-rendered HTML is theme-neutral.

### Tests

- New logic path with no corresponding test in this PR
- Existing tests rendered stale by this change but not updated
- **Changed text not searched for in the e2e specs.** For every user-visible string, heading, element `id`, accessible name or route the diff changes in `apps/web`, search `apps/web/e2e/` for the **old** value (`grep -rn "<old text>" apps/web/e2e/`). Run each spec that matches against `pnpm dev:agent` before reporting done. E2E is not in `pnpm test` and does not block the merge, so a stale assertion is otherwise found only by CI after the PR opens. In zsh, an unquoted `--include=*.ts` fails with "no matches found" and searches nothing. Quote the glob, and never read an errored search as "no hits".
- Tests that pass for the wrong reason (mock returns success regardless of input)
- Test names that don't match the assertion body (refer to `UNIT_TESTING_GUIDE.md`)
- Audit log calls without a corresponding test asserting the log was made
- Cache invalidation calls without a test asserting the helper was invoked
- Hallucinated test utilities or test imports (especially in AI-authored code)

### Correctness

- Business logic that contradicts the apparent intent of the issue
- State mutations that propagate incorrect data downstream
- Missing cleanup of subscriptions, timers, observers, or event listeners
- API request payload that doesn't match the documented contract
- **A merge left git conflict markers** (AECI-1720). A merge of `main` into a long-lived branch once left them in a published archive of "How ranking works", and no gate read that file. `pnpm lint` now runs `scripts/check-conflict-markers.mjs` over every tracked file. Still check by eye that a PR with a merge commit changes no archived version file (`apps/web/src/content/legal/versions/`, `apps/web/src/content/docs/*/versions/`). The freeze specs hold their hashes, and an edit there is a **BLOCKER**.
- Promote mappings (review app → app database) that break the overwrite rules in `DATABASE_SCHEMA.md` §13.4. No column is protected by name. A push overwrites a field it sends, leaves an omitted key untouched, and clears on an explicit `null` (`REVIEW_APP_PROMOTE_API.md` §3.1, §5). What protects a value set in the app database is the per-record fences: owned vendors (§4a), claimed and vendor-created integrations (§4b, §4c). Two columns also carry their own fence: `logo_source` and `usefulness_source` (§3.2, §3.3). Flag a change that weakens any of them.

### AI-authored code red flags

Be especially vigilant about these in AI-authored PRs. They are easy to miss because the code looks plausible.

- **Fabricated imports.** `import { useQuery } from '@aeci/something-that-doesnt-exist'`. Verify every import resolves.
- **Hallucinated APIs.** Code that calls `productService.fetchAll()` when the real method is `productService.list()`. Cross-check against the actual file.
- **Made-up Zod methods.** `z.text()`, `z.uuid()` (this one exists; just an example shape) — verify against Zod's actual API.
- **Plausible but wrong configuration.** A `tailwind.config.ts` value that looks like the documented format but uses an option that doesn't exist.
- **Doc/code drift introduced in the PR.** The code does X, but a doc updated in the same PR says it does Y.
- **Copy-paste from outside this codebase.** Style, naming, or patterns that don't match the rest of the codebase signal copy-paste from training data — review extra carefully.
- **Comments that confidently describe wrong behavior.** "// This handles the bot-score check" on code that doesn't check bot score.
- **Stub or placeholder code committed.** `// TODO: implement actual logic` left in alongside passing tests — the tests are testing the stub, not real behavior.
- **DB client reached by any path other than the Hyperdrive binding.** `Lint: ✅` Any reach for Prisma / Accelerate / a D1 or SQLite driver / Postgres.js / a `DATABASE_URL` is wrong. DB access is `drizzle-orm/node-postgres` over `pg`, connected through the `HYPERDRIVE` binding via `getDb(env)` (ADR 0065, draft). See `DATABASE_SCHEMA.md` §1a. Enforced by `no-restricted-imports` (`@prisma/*`, `postgres`, `@neondatabase/serverless`, `drizzle-orm/postgres-js`, `drizzle-orm/d1`, `drizzle-orm/sqlite-core`, `drizzle-orm/better-sqlite3`) plus `no-restricted-syntax` on the `getPrisma` / `PrismaClient` identifiers and the `DATABASE_URL` / `DIRECT_URL` vars (AECI-549). Unlike the value bans, this one applies to test files too. *(Draft, AECI-2633/2636, pending AECI-2600: files under a `scripts/` folder may import `pg` and `drizzle-orm/node-postgres` and read an `AECI_PG_URL_<TIER>_<ROLE>` connection string through `apps/api/scripts/lib/pg-script.ts`. Lint refuses an `AECI_PG_URL_*` name anywhere else.)*
- **Module-level DB client or a pool.** Constructed once at import time and reused across requests. Should be one lazy `pg` connection per invocation via the `getDb(env)` factory, scoped by `withDbInvocation` (`apps/api/src/db/client.ts`). Breaks request isolation and testability.
- **Angular-decorator carryover.** `@HostBinding` / `@HostListener` / `@Input` / `@Output` / `ngClass` / `ngStyle` / `*ngIf` / `*ngFor` / `*ngSwitch` / `[(ngModel)]` in a form context — all banned. Use the `host: { ... }` metadata object, `input()` / `output()` / `model()`, `[class.X]` / `[style.X]` bindings, `@if` / `@for` / `@switch`, and reactive forms. `pnpm lint` catches most of these; if one slips past lint, flag it as a BLOCKER. See `ANGULAR_STYLE_GUIDE.md` for the full enforcement matrix.

---

## Severity labels

Use exactly one of these. Nothing in between.

🔴 **BLOCKER** — must be fixed before merge.
- Will throw in production
- Security hole (auth bypass, secret leak, injection)
- Data loss or corruption risk
- Breaks an existing functioning feature
- Schema migration that's not forward-only safe
- Audit log missing on a state-changing write
- Cache invalidation missing on a write that affects cached content
- Hardcoded secret committed
- A live `/legal/*` page made false, or a `decision` legal verdict built without a ruling (`docs/LEGAL_IMPACT_REVIEW.md` §2)

🟡 **MAJOR** — should be fixed before merge unless explicitly deferred.
- Likely runtime bug not caught by tests
- Performance regression on a hot path
- Spec divergence with no spec update
- Missing test for new logic
- Accessibility violation that axe-core would catch
- Error handling gap that will silently swallow real errors
- A legal page that should state a new fact and does not, with no text step or linked legal issue; a PR with no `**Legal impact:**` verdict
- A `/docs/*` help page made wrong with no page change in the PR; a PR with no `**Help impact:**` verdict (`docs/HELP_IMPACT_REVIEW.md`)
- New endpoint missing rate limiting where the spec requires it (`docs/waf-rate-limits.md` §6.2 is the endpoint map, and §6.3 names the two invariants — reads are never limited, and `rateLimit()` goes after the authz guard, never globally)

Below MAJOR is not reported. Don't suggest renaming variables, optimizing trivial code paths, or making style adjustments. The CI gate handles formatting.

---

## What to skip entirely

- Style and formatting (CI enforces this)
- Variable naming preferences
- "Could be more idiomatic" suggestions
- Micro-optimizations not on a hot path
- "I would have done this differently" without a concrete defect
- Things already covered by existing tests passing
- Comments and docstring nits
- Test naming preferences (handled by `UNIT_TESTING_GUIDE.md`)
- Asking for tests to be expanded beyond the diff's scope

---

## Output format

If issues are found:

```
## Code Review

🔴 BLOCKERS
- `apps/api/src/reviews/submit.ts:42` — Missing auth check. Anonymous users can POST and create reviews. Section §5.1 of the spec requires authenticated insert with reviewer_id = auth.uid.
- `apps/api/migrations/0007_add_locale.sql:8` — Migration adds `NOT NULL` column without default; will fail on existing rows. Either add a default or use a two-phase migration (nullable, backfill, then NOT NULL).

🟡 MAJOR
- `apps/api/src/routes/reviews.ts:112` — Review insert commits without an audit row in the same `runBatch(db, [...])` call. Audit trail for review submissions is required and must be atomic with the write (STAGE_1_SPEC.md §26.1; `apps/api/src/lib/audit.ts` `auditInsert`).
- `packages/shared/src/api/reviews.ts:34` — New error code 'REVIEW_TOO_LONG' added but not in the documented error code table in API_CONTRACTS.md §4.
- `apps/web/src/app/product-page/reviews-tab.component.html:12` — New "Submit review" button has no accessible name (icon-only, no aria-label).

❌ Issues found — do not merge.
```

If no issues are found:

```
## Code Review

Reviewed: 8 files changed across apps/web, apps/api, packages/shared. Diff implements AECI-42 (review submission form). Spec section §4.7 references match the implementation. Tests cover the new validation rules and the auth-gated path.

✅ Approved.
```

---

## Reviewer self-check

Before posting the review, verify:

1. You actually read the spec section the PR references
2. You actually opened each changed file beyond the diff window
3. You did not flag anything below MAJOR
4. Each blocker or major issue cites a specific file and line
5. Each issue explains *why* it matters, not just what it is
6. The summary matches what you actually checked
7. You loaded `CODE_REVIEW_EXEMPTIONS.md` and applied every active entry before composing the review — and you noted any expired entries at the bottom
8. You read the PR's `**Legal impact:**` line and walked the diff against `docs/LEGAL_IMPACT_REVIEW.md` §3, and the summary says so
9. You read the PR's `**Help impact:**` line and walked the diff against `docs/HELP_IMPACT_REVIEW.md` §3

A review that flags 30 minor things and misses the real bug is worse than a review that says "approved" with no thought. Calibrate.