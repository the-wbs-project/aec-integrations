# AEC Integrations — Documentation

This directory holds the planning, architecture, and operational documentation for AEC Integrations (AECi). For source code, see `apps/` and `packages/` at the repo root. For user-facing legal pages, see `apps/web/src/content/legal/`.

## Reading order for new contributors

1. **`STAGE_1_SPEC.md`** — master spec for the Stage 1 launch. Start here. Other documents are referenced from this one.
2. **`DATABASE_SCHEMA.md`** — full application-database schema (PlanetScale Postgres on the flip branch, ADR 0065) and the promotion pipeline that fills it.
3. **`API_CONTRACTS.md`** — Zod schemas, error codes, and TypeScript types for every API endpoint.
4. **`CICD_PLAN.md`** — GitHub Actions pipeline, environments, deployment, and rollback strategy.
5. **`TESTING_STRATEGY.md`** — high-level testing philosophy and tooling.
6. **`UNIT_TESTING_GUIDE.md`** — read before writing tests.
7. **`CODE_REVIEW_CHECKLIST.md`** — read before reviewing a PR.

## Documents

### Architecture and planning

| Document | Status | Description |
|---|---|---|
| [`STAGE_1_SPEC.md`](./STAGE_1_SPEC.md) | Active | Master specification for the Stage 1 launch. References every other document. |
| [`STAGE_1_PHASE_2_SPEC.md`](./STAGE_1_PHASE_2_SPEC.md) | Active | Phase 2 scope and specification. Supersedes §16 Phase 2 of the Stage 1 spec. |
| [`ROADMAP.md`](./ROADMAP.md) | Active | Index of the Linear projects that replaced the stages: Pilot, Managed, SEO, Insights, Enhanced, Platform, and the standing projects. Each project's admission test and exit criterion, the plan version convention, and the map of retired spec sections to projects. |
| [`VENDOR_SIGNUP_PROCESS.md`](./VENDOR_SIGNUP_PROCESS.md) | Agreed, not built (2026-10-14) | How a vendor goes from claiming a company to Managed subscriptions and back to Free: the decisions, the two agreements, and epics E1 to E10 (AECI-1331 to AECI-1340). Other docs must match it. |
| [`STAGE_2_5_SPEC.md`](./STAGE_2_5_SPEC.md) | Retired as a stage (2026-10-14) | Former Stage 2.5 hardening interlude. Section numbers are frozen. §7.1, §11, §12 and §14 govern shipped code. Other sections govern the open issues that cite them. `ROADMAP.md` §4.1 maps them. |
| [`STAGE_3_SPEC.md`](./STAGE_3_SPEC.md) | Retired as a stage (2026-10-14) | Former Stage 3 scope outline: trust ladder, pSEO, the §2.6 rebrand survey and the §5 open decisions. Section numbers are frozen. `ROADMAP.md` §4.2 maps them. |
| [`DATABASE_SCHEMA.md`](./DATABASE_SCHEMA.md) | Active | Complete application-database (PlanetScale Postgres, ADR 0065) schema: all tables, columns, indexes, constraints, and the promote-side data migration. §12 is the app-layer authorization model. App tables have no RLS. |
| [`migrations.md`](./migrations.md) | Active | Migration workflow — generating Postgres SQL via drizzle-kit and applying it via `db:migrate:pg` (`apps/api/scripts/pg-migrate.ts`). The legacy Supabase-CLI body is retained as auth-project-only history. |
| [`API_CONTRACTS.md`](./API_CONTRACTS.md) | Active | Endpoint shapes, request/response types via Zod schemas, error codes, validation rules. |
| [`REVIEW_APP_PROMOTE_API.md`](./REVIEW_APP_PROMOTE_API.md) | Active | Review-app → app-database promotion push: `POST /api/promote` payload/response, idempotency, integration rule. |
| [`AUTH_AND_RLS.md`](./AUTH_AND_RLS.md) | Active | The complete authorization source of truth. The API Worker request guard is the only layer for app tables (ADR 0016); §5 and §6 keep the retired Postgres GRANT/RLS design as history, in the past tense. Includes GDPR erasure. |
| [`CICD_PLAN.md`](./CICD_PLAN.md) | Active | GitHub Actions pipeline, environments, deployments, rollback, secrets management. |
| [`environments.md`](./environments.md) | Active | Environment topology, promotion model, secrets, and bootstrap checklist across all tiers. |
| [`access.md`](./access.md) | Active | Cloudflare Access runbook for non-prod environments — allowlist management, service-token rotation, lockout recovery. |
| [`CACHE_STRATEGY.md`](./CACHE_STRATEGY.md) | Active | Edge caching: tag vocabulary, TTLs, `POST /admin/purge` invalidation, SEO header set. |
| [`OBSERVABILITY.md`](./OBSERVABILITY.md) | Active | The custom-metric catalogue, cardinality budget, dashboards and alerts. **PostHog only** — the AECI-639 dual-run ended when AECI-651 deleted the Datadog leg. |
| [`local-dev.md`](./local-dev.md) | Active | Local development: build/test commands, the SSR to API service binding, parallel Conductor workspaces (`dev:conductor` vs `dev:agent` ports, isolated wrangler registry, stale-`dist` rebuild, orphaned `workerd` recovery), version reporting, and the checked-in agent skills and MCP servers. Moved out of `CLAUDE.md` 2026-09-23. |
| [`local-tracing.md`](./local-tracing.md) | Active | Local dev tracing (AECI-548): the `wrangler dev` Local Explorer SQL endpoint, `spans`/`logs` schema, and debugging recipes. Dev-only and ephemeral — distinct from the PostHog pipes. |
| [`ANALYTICS.md`](./ANALYTICS.md) | Active | Product analytics: event catalogue, naming + privacy rules, the consent-tier caveat, the activation funnel, and the identity/vendor-group model (AECI-649). |
| [`ANALYTICS_BASELINE.md`](./ANALYTICS_BASELINE.md) | Active | Pre-marketing measurement baseline (AECI-326): what PostHog and Datadog RUM instrument, the starting-numbers snapshot, and the weekly read procedure. Carries an AECI-648 addendum correcting the stale "prod is dark" state. |
| [`runbooks/README.md`](./runbooks/README.md) | Active | Index of every runbook, by the event that sends you to it. |
| [`runbooks/alerts.md`](./runbooks/alerts.md) | Active | Incident runbooks, keyed by alert. PostHog alerts (hourly) + the CI liveness sweep are what page. Subscription, catalog and legal procedures moved to their own files on 2026-11-12. The retired Datadog thresholds are in `observability/posthog/README.md`. (Realizes the formerly-planned `OPERATIONAL_RUNBOOKS.md`.) |
| [`runbooks/catalog.md`](./runbooks/catalog.md) | Active | Catalog procedures: promote jobs, the strand audit, retractions, the review-app ownership mirror, removal requests and live slug renames. Split out of `docs/runbooks/alerts.md` on 2026-11-12. |
| [`runbooks/subscriptions.md`](./runbooks/subscriptions.md) | Active | Operator procedures for vendor subscriptions: Stripe refunds, opt-outs, webhook endpoint and secret, turning on Stripe, the reconcile alert, pilot and granted terms, vendor suspension and termination. Split out of `docs/runbooks/alerts.md` on 2026-11-12. |
| [`runbooks/legal.md`](./runbooks/legal.md) | Active | Legal events with a deadline (AECI-1622, AECI-1673, AECI-1674): data breach under Fla. Stat. 501.171 with its recorded checks, accessibility barrier report and demand letter, subpoena for a reviewer's identity, litigation hold notice. |
| [`POST_LAUNCH_MONITORING.md`](./POST_LAUNCH_MONITORING.md) | Active | Post-launch daily/weekly monitoring runbook (AECI-279 / Phase 8.1): the operate-and-tune procedure over the shipped dashboards, monitors, and scheduled crons. |
| [`POST_LAUNCH_HEALTH_REPORT.md`](./POST_LAUNCH_HEALTH_REPORT.md) | Log | Dated first-week/first-month health-report log fed by the monitoring runbook (AECI-279 / Phase 8.1). |
| [`VENDOR_PERFORMANCE_SPEC.md`](./VENDOR_PERFORMANCE_SPEC.md) | Build contract | Vendor Performance page (Stage 2.5 §10): the measurement contract (views, crawls by purpose, outbound-click ownership, pair pages credited to both endpoints), the `GET /api/vendor/performance` read behind `analytics.view`, the search-console channel, the page and its states, and the privacy-policy sentence. Three epics; AECI-929 is the first blocker. |
| [`VENDOR_PROGRAM_PAGE_SPEC.md`](./VENDOR_PROGRAM_PAGE_SPEC.md) | Build contract | Public vendor landing page `/vendor-program` (Stage 2.5 §14): claim and Managed calls to action shared with `/docs/vendors/plans`, the claim dialog, the browser-only signed-in variants, the `plan_*` analytics extensions, and where the 2026-10-12 marketing draft and the code disagreed. |
| [`ADMIN_PANEL_SPEC.md`](./ADMIN_PANEL_SPEC.md) | Active (v1.0) | Operator console over the data AECi already collects (traffic, audience, catalog, moderation, system health) — the consent-independent read surface for `page_views` plus a screen for the two cron digests. Build contract: **Phase 8.3**, `main` line, epic AECI-572 integrating on the `admin-panel` branch. |
| [`TESTING_STRATEGY.md`](./TESTING_STRATEGY.md) | Active | Testing tools (Vitest, Playwright, axe-core, Lighthouse CI), coverage targets, flaky test policy. |
| [`UNIT_TESTING_GUIDE.md`](./UNIT_TESTING_GUIDE.md) | Active | Practitioner manual for writing unit tests. Scope, workflow, what to test, anti-patterns. |
| [`linear-issue-conventions.md`](./linear-issue-conventions.md) | Active | How an AECi Linear issue is written so an agent can resolve what governs it: the `**Spec section:**` anchor grammar and its `n/a` form, the three-repo title-prefix routing, the checked-in mirror of the team's Linear issue templates (AECI-601), and §6's close rules: every `Closes AECI-N` belongs in the PR description, and an epic closes only when every sub-issue is closed. |
| [`CODE_REVIEW_CHECKLIST.md`](./CODE_REVIEW_CHECKLIST.md) | Active | Pre-merge review checklist for LLM and human reviewers. Severity model, output format. |
| [`LEGAL_IMPACT_REVIEW.md`](./LEGAL_IMPACT_REVIEW.md) | Active | Whether a change needs a legal page to change: trigger map per `/legal/*` section, the `none` / `text` / `decision` verdict every plan and PR states. |
| [`CODE_REVIEW_EXEMPTIONS.md`](./CODE_REVIEW_EXEMPTIONS.md) | Active | Accepted/deferred review findings and their expiry rules. Loaded alongside the checklist on every review. |
| [`STAGE_2_1_REHEARSAL.md`](./STAGE_2_1_REHEARSAL.md) | Active (script, no run yet) | Stage 2.1 dress rehearsal (AECI-1103): the numbered vendor-lifecycle script from claim to seat revoke, with the surface, expected state, evidence and vendor-guide page per step. Defines what counts as manual DB intervention and holds the run log for the staging and dark-production sittings. |
| [`SEARCH_RANKING.md`](./SEARCH_RANKING.md) | Active | Canonical search-ranking spec: per-index searchable attributes, custom ranking signals, mechanism-kind priority, tie-breakers, and the post-launch tuning/feedback loop. Lifts `STAGE_1_SPEC.md` §7.3. |

### Design and brand

| Document | Status | Description |
|---|---|---|
| [`BRAND_GUIDELINES.md`](./BRAND_GUIDELINES.md) | Active | Brand palette, contrast, visual principles, DOCX export. |
| [`design/workflow.md`](./design/workflow.md) | Active | v0.dev → Angular design workflow: the loop from idea to shipped UI. |
| [`design/v0-porting-rules.md`](./design/v0-porting-rules.md) | Active | v0.dev → Angular porting rules + token map. The contract a port is reviewed against. |
| [`design/v0-system-prompt.md`](./design/v0-system-prompt.md) | Active | v0.dev account-level aesthetic directives / custom instructions. |
| [`design/LESSONS.md`](./design/LESSONS.md) | Log | Append-only log of design-workflow lessons from ported screens. |
| [`design/vendor-performance-direction.md`](./design/vendor-performance-direction.md) | Discovery record | The vendor performance proposal and the 2026-09-14 repository verification that shaped it (pair-page attribution gap, traffic scale, crawler labelling, console data). The build contract is `VENDOR_PERFORMANCE_SPEC.md`. |

> Visual-system tokens live in the repo-root `DESIGN.md`; product/brand strategy in `PRODUCT.md`; Angular/TypeScript conventions in `ANGULAR_STYLE_GUIDE.md`; logo construction in `branding/logo-construction.md`. The root `AGENTS.md` source-of-truth table is the complete index, including these root-level docs.

### Validation and reference

| Document | Status | Description |
|---|---|---|
| [`STACK_VALIDATION_TEST.md`](./STACK_VALIDATION_TEST.md) | Historical | Phase 1 foundation stack test plan (Angular SSR + Cloudflare Workers + Spartan UI). Ran once in May 2026. Its theme items are retired (AECI-226). |

### Architecture Decision Records (`adr/`)

Short, dated records explaining *why* specific decisions were made. Use the [ADR format](https://adr.github.io/) — Context, Decision, Consequences. Add a new ADR when a decision could surprise someone six months from now. See [`adr/README.md`](./adr/README.md) for the live index.

ADRs 0001–0006 are written (Cloudflare Workers, Prisma Accelerate, Linear, Pro-plan Cache-Tag purge, Spartan, Algolia). 0007 documents the retired `prisma migrate` approach (superseded by AECI-72).

### Archive (`archive/`)

Historical, superseded documents kept for reference — see [`archive/README.md`](./archive/README.md). **Not a source of truth.**

## Document conventions

- **Markdown only.** No proprietary formats.
- **Single source of truth per topic.** If two documents disagree, fix the disagreement in the same PR that surfaced it.
- **Version and date** at the top of each document.
- **Cross-references** use the document filename and section anchor (e.g. `STAGE_1_SPEC.md §5.2`).
- **Updates ship with code.** Spec changes go in the same PR as the code they govern. Reviewer verifies they agree.

## How to propose changes

1. Open a branch from `main` (post-launch base-branch rule, ADR 0019 / `CICD_PLAN.md` §10: doc changes and hotfixes branch from `main`; docs shipping *with* Stage 2 code branch from `stage-2` alongside that code)
2. Edit the relevant document(s)
3. Open a PR with a clear description of what's changing and why
4. Link any related Linear issues using `Closes AECI-N`
5. Request review from Chris or Bill
6. Merge after approval

For legal documents (`apps/web/src/content/legal/*.md`), see the lifecycle in `STAGE_1_SPEC.md` §27 — counsel review is required before merge. Whether a code change needs one is decided by `LEGAL_IMPACT_REVIEW.md` (trigger map and the `Legal impact` verdict every plan and PR carries).

## Non-developer edits

If a non-developer (e.g. counsel) needs to propose changes without working in git:

1. Provide the redlined content via email or document
2. Chris or Bill opens the PR
3. Standard review process applies

A simple admin UI for legal page editing may be built in Stage 2+ if this becomes a friction point.

## Related external resources

- **Linear workspace:** issues, sprints, vendor requests
- **Review app** (`aec-integrations-review`, on its own Cloudflare D1): curator workspace for vendor and product research, upstream of `POST /api/promote`
- **Figma:** design system, page layouts, marketing assets
- **PostHog:** Worker logs + metrics, browser errors and web vitals, audit-log
  forwarding, and product analytics — one vendor for all of it (ADR 0024)
- **Datadog:** retired. It carried the performance/error/audit surface through
  launch and the AECI-639 dual-run; **AECI-651** removed it.
