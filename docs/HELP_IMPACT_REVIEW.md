# Help impact review

**Audience:** anyone planning, building or reviewing a change in this repo, human or agent.
**Companions:** `docs/STAGE_2_PRODUCT_DOCS_SPEC.md` §4 (how help pages are written, and the sync
rule), `docs/LEGAL_IMPACT_REVIEW.md` (the same check for `/legal/*`), `.agents/skills/spec-anchor/plan-check.md`
(plan time), `.github/pull_request_template.md` (diff time), `docs/runbooks/help-docs-audit.md` (the
monthly backstop).

## 1. Why this exists

The help pages under `/docs/*` say what the site does, in the words the site uses. An audit on
2026-12-07 (AECI-2433) found 12 of 28 public help pages contradicted by the code. Most of the drift
came from changes that touched no help page, because nothing told the author which page described
the code they were changing. This document is that map, and the rule that makes every plan and PR
use it.

## 2. The rule

**Every plan and every PR states its help impact, in this form:**

```
**Help impact:** none | text — <one sentence>
```

| Verdict | Meaning | What must follow |
|---|---|---|
| `none` | No help page describes the behaviour, label or limit the change touches. | The sentence names the areas of §3 that were checked ("vendor guide: billing, plans; no public label changed"). "n/a" alone is not a verdict. |
| `text` | A help page states something the change makes wrong, or the change ships something a reader of that page needs. | Name the page or pages. The help page changes in the same PR. |

The verdict goes in two places, and it is the same verdict in each:

1. **The plan.** The spec-anchor plan check states it (`.agents/skills/spec-anchor/plan-check.md`).
2. **The PR description.** The `## Help impact` section of `.github/pull_request_template.md`.
   `.github/workflows/help-impact-check.yml` reads that line. It reports and does not block, so a
   red run is the signal.

**There is no `decision` verdict.** A help page describes what the site does. It never needs
Chris's ruling by itself. If the change alters a promise, that is a legal verdict, not a help one.

**Two pages are versioned.** A `text` verdict on `vendors/plans.md` or `trust/how-ranking-works.md`
is also a legal `text` verdict and a version bump. Read `docs/LEGAL_IMPACT_REVIEW.md` "Cross-document
triggers" and `docs/STAGE_2_PRODUCT_DOCS_SPEC.md` §4 for the steps. The Plans page snapshot also
takes in the comparison table and the plan card copy (the widget files in the Plans row of §3). A
change to either is a Plans bump even when no `.md` file changes.

## 3. Trigger map

Read this at plan time. Find each file the change touches in the third column. Open the page in the
first column and find the sentence that would become wrong. Page paths are under
`apps/web/src/content/docs/`. Code paths are from the repo root. The frozen `versions/` archives
are never edited.

### Getting started

| Page | What it describes | Code that decides what it says |
|---|---|---|
| `getting-started/about-aec-integrations.md` | What we list, where listings come from, who confirms, how order is worked out | `apps/web/src/app/products/agreement-badge.ts`, `apps/web/src/app/products/claim-provenance.ts`, `apps/web/src/app/shared/listing-provenance/listing-provenance.ts`, `apps/api/src/lib/sort.ts`, `packages/shared/src/listing-tier.ts`, `apps/web/src/app/requests/` |
| `getting-started/checking-before-you-buy.md` | Agreement labels as buying advice, what "Listed by AEC Integrations" means, the "About this listing" lines | `apps/web/src/app/products/agreement-badge.ts`, `packages/shared/src/api/product-pairs.ts`, `apps/web/src/app/products/claim-provenance.ts`, `apps/web/src/app/shared/listing-provenance/listing-provenance.ts`, `apps/web/src/app/shared/field-caption/field-caption.ts`, `apps/web/src/app/products/products-pair.ts` |
| `getting-started/extensions-and-modules.md` | "Built within", "Part of", the "Through" group, "Data it holds" and its lock | `apps/web/src/app/products/product-extensions.ts`, `apps/api/src/lib/product-extensions.ts`, `apps/web/src/app/products/product-integrations-section.ts`, `apps/web/src/app/products/connector-lane-grouping.ts`, `apps/api/src/lib/platform-shared-rows.ts`, `apps/web/src/app/shared/figure/figure.ts`, `apps/web/src/app/shared/field-caption/correction-labels.ts`, `apps/web/src/app/vendor/components/vendor-product-data-editor.ts` |
| `getting-started/reading-an-integration-page.md` | Every part of a pair page, the empty pair page, a product's Integrations section | `apps/web/src/app/products/products-pair.ts`, `apps/web/src/app/products/agreement-badge.ts`, `apps/web/src/app/products/claim-provenance.ts`, `apps/web/src/app/shared/listing-provenance/listing-provenance.ts`, `apps/web/src/app/shared/field-caption/field-caption.ts`, `apps/web/src/app/shared/unclaimed-note/unclaimed-note.ts`, `apps/web/src/app/products/pair-empty-alternatives.ts`, `apps/web/src/app/products/product-integrations-section.ts`, `apps/web/src/app/products/connector-kind-labels.ts`, `packages/shared/src/version-diff.ts` |
| `getting-started/taxonomy.md` | The four facets, kinds of integration and connector, types of data, directions, filters | `apps/web/src/app/taxonomy/`, `apps/web/src/app/shared/facets/facet-sidebar.ts`, `apps/web/src/app/search/mechanism-labels.ts`, `apps/web/src/app/products/role-badge.ts`, `packages/shared/src/api/trade-publish.ts`, `packages/shared/src/api/connector-kind.ts`, `docs/DATA_OBJECT_VOCABULARY.md`, `docs/TRADES_VOCABULARY.md` |

### Trust

| Page | What it describes | Code that decides what it says |
|---|---|---|
| `trust/agreement-states.md` | The six agreement labels, the Sources popover, where labels appear | `apps/web/src/app/products/agreement-badge.ts`, `apps/web/src/app/products/claim-provenance.ts`, `packages/shared/src/api/product-pairs.ts`, `apps/web/src/app/products/product-integration-card.ts`, `apps/web/src/app/products/product-integration-row.ts`, `apps/web/src/app/products/connector-lane-grouping.ts`, `apps/web/src/app/products/pair-empty-alternatives.ts` |
| `trust/how-ranking-works.md` (versioned) | The order of search results and of every public list | `apps/api/src/lib/sort.ts`, `packages/shared/src/listing-tier.ts`, `packages/shared/src/algolia.ts`, `packages/shared/src/algolia-records.ts`, `apps/api/src/lib/home-stats.ts`, `apps/web/src/app/core/taxonomy/browse-menu-model.ts`, `apps/web/src/app/taxonomy/taxonomy-index.ts`, `apps/api/src/lib/drizzle-helpers.ts`, `apps/web/src/app/search/search-facet-order.ts`, `apps/web/src/app/products/integration-category-groups.ts`, `apps/api/src/lib/pair-mechanism-order.ts`, `apps/api/src/routes/product-reviews.ts`, `apps/api/src/lib/recompute-counts.ts`, the registries in `apps/api/src/lib/on-page-ordering-firewall.spec.ts` and `apps/web/src/app/products/on-page-ordering-firewall.spec.ts`; prose truth `docs/SEARCH_RANKING.md` |
| `trust/listing-submissions.md` | Suggesting a product, the listing conditions, how a new listing reads, suggesting versus claiming | `apps/web/src/app/vendor-program/list-your-product.ts`, `packages/shared/src/api/requests.ts` (`REQUEST_CONFIRMATION_DAYS`), `apps/api/src/routes/requests.ts`, `apps/web/src/app/shared/listing-provenance/listing-provenance.ts`, `packages/shared/src/entitlements.ts`; operator process `docs/runbooks/listing-submissions.md` |

### Reviewers

| Page | What it describes | Code that decides what it says |
|---|---|---|
| `reviewers/requests-and-corrections.md` | Requesting an integration, suggesting a correction, what we hide and correct, the outcome email | `apps/web/src/app/requests/`, `apps/api/src/routes/requests.ts`, `packages/shared/src/api/field-overrides.ts`, `packages/shared/src/api/field-hides.ts` (`FIELD_HIDE_DUE_BUSINESS_DAYS`, `FIELD_HIDE_DECIDE_BUSINESS_DAYS`), `apps/api/src/lib/field-hides.ts`, `apps/web/src/app/shared/field-caption/field-caption.ts`, `apps/api/src/lib/notifications/registry.ts` |
| `reviewers/writing-a-review.md` | The review form, moderation, what readers see, updates, withdrawal, vendor replies | `apps/web/src/app/reviews/review-form.html`, `apps/web/src/app/reviews/`, `apps/api/src/routes/reviews.ts` (`REVIEW_HOURLY_LIMIT`), `packages/shared/src/api/reviews.ts` (`SubmitReviewSchema`, `RATING_VISIBILITY_MIN_REVIEWS`), `apps/api/src/routes/product-reviews.ts`, `apps/api/src/lib/notifications/registry.ts` |

### Account

| Page | What it describes | Code that decides what it says |
|---|---|---|
| `account/signing-in.md` | The four sign-in methods, the sign-in dialog, first sign-in, the Terms page, sign-in errors, signing out | `apps/web/src/app/auth/login.html`, `apps/web/src/app/auth/sign-in-form.html`, `apps/web/src/app/auth/sign-in-dialog/`, `apps/web/src/app/auth/auth.service.ts`, `apps/web/src/app/auth/last-sign-in-method.ts`, `apps/web/src/app/auth/return-path.ts`, `apps/web/src/app/auth/terms-accept.ts`, `apps/web/src/server/routes/auth-callback.ts` |
| `account/your-data.md` | The account page, About you, your reviews, the My stack card (gated passages), what deletion removes and keeps | `apps/web/src/app/account/account.html`, `apps/web/src/app/account/account.ts`, `apps/web/src/app/account/stack/stack-totals-control.ts`, `apps/api/src/routes/account.ts`, `apps/web/src/app/account/profile-details/profile-details-form.ts`, `packages/shared/src/api/profile-details.ts`, `packages/shared/src/api/found-via.ts`; overlaps the Privacy Policy "Deletion" |
| `account/my-stack.md` (`needs: my-stack`) | My stack: saving, the button's menus, groups, limits, the browse filter and its sort, the first-save notice, the vendor totals control, download, delete, failure messages | `apps/web/src/app/account/stack/`, `apps/web/src/app/auth/sign-in-dialog/`, `packages/shared/src/api/my-stack.ts`, `apps/api/src/lib/my-stack.ts`, `apps/api/src/routes/my-stack.ts`; contract `docs/MY_STACK_SPEC.md`; its privacy sentences repeat the Privacy Policy "Saved software list" |

### Vendor guide

| Page | What it describes | Code that decides what it says |
|---|---|---|
| `vendors/_index.md` | "Current limits": what the portal does not do yet | `apps/api/src/routes/vendor-attestations.ts`, `apps/web/src/app/vendor/components/vendor-connector-catalogue.ts`, `apps/api/src/routes/vendor-contests.ts` |
| `vendors/overview.md` | What claiming is, Free and Managed at a glance, what no plan changes | `packages/shared/src/entitlements.ts` (`TIER_CAPABILITIES`, `PRODUCT_FIELD_CAPABILITIES`), `apps/api/src/lib/indexnow-queue.ts` |
| `vendors/plans.md` (versioned) | What each plan gives, the comparison table, prices, renewal, plan end | Widgets in the snapshot: `apps/web/src/app/docs/plans-comparison-groups.ts`, `apps/web/src/app/docs/plans-actions-copy.ts`, `apps/web/src/app/shared/plan-cta/plan-card-copy.ts`, `apps/web/src/app/shared/plan-cta/plan-cta-copy.ts`. Behaviour: `packages/shared/src/entitlements.ts` (`TIER_CAPABILITIES`, `MANAGED_ANNUAL_PRICE_CENTS`, `MANAGED_LIST_PRICE_CENTS`), `apps/api/src/lib/indexnow-queue.ts`, `apps/api/src/lib/stripe.ts`, `apps/api/wrangler.jsonc` (`STRIPE_CHECKOUT_ENABLED`), `packages/shared/src/api/connector-kind.ts` (`productTakesSubscription`), `apps/api/src/routes/vendor-removal-election.ts` |
| `vendors/billing.md` | Prices, paying by card, adding subscriptions, the Stripe portal, renewal, refunds, the Billing tab | `apps/api/src/lib/stripe.ts`, `apps/api/src/routes/vendor-billing-stripe.ts`, `apps/api/src/routes/vendor-billing.ts`, `apps/web/src/app/vendor/sections/vendor-billing-section.ts`, `apps/web/src/app/vendor/components/vendor-billing-stripe-panel.ts`, `apps/web/src/app/vendor/components/vendor-billing-licenses.ts`, `packages/shared/src/entitlements.ts`, `apps/api/wrangler.jsonc` (`STRIPE_CHECKOUT_ENABLED`) |
| `vendors/change-history.md` | The Changes tab, its rows and filters, the download, how long rows are kept, search follow-up | `apps/api/src/lib/vendor-history.ts`, `apps/api/src/routes/vendor-history.ts`, `apps/api/src/routes/vendor-shared.ts`, `apps/web/src/app/vendor/history/vendor-history-page.ts`, `apps/web/src/app/vendor/history/vendor-history-labels.ts`, `apps/web/src/app/vendor/history/vendor-history-follow-up.ts`, `apps/api/src/lib/legal-retention-prune.ts`, `packages/shared/src/api/litigation-holds.ts` (`AUDIT_LOG_RETENTION_DAYS`) |
| `vendors/checklists.md` | The company and product checklists, "Looks right" | `apps/api/src/lib/vendor-checklist.ts`, `apps/api/src/routes/vendor-checklist.ts`, `apps/web/src/app/vendor/checklist-rows.ts`, `apps/web/src/app/vendor/components/vendor-checklist.ts` |
| `vendors/claiming-your-listing.md` | The claim form, what we check, approval, who becomes an owner, connector companies | `apps/web/src/app/shared/claim-dialog/`, `apps/web/src/app/requests/`, `apps/web/src/app/claims/claim-confirm.ts`, `apps/api/src/routes/requests.ts`, `apps/api/src/routes/admin-claims.ts`, `apps/api/src/lib/vendor-grant.ts`, `apps/api/src/routes/vendor-seat-claims.ts`, `apps/api/src/lib/claim-owner-routing.ts`, `apps/api/src/lib/account-logins.ts`, `apps/api/src/lib/notifications/registry.ts` |
| `vendors/confirming-integration-data.md` | Yes and No on a data flow, adding a flow, conversations, what readers see | `apps/api/src/routes/vendor-attestations.ts`, `packages/shared/src/api/vendor-attestations.ts`, `packages/shared/src/attestation-thresholds.ts`, `apps/web/src/app/vendor/components/vendor-attestation-labels.ts`, `apps/web/src/app/products/agreement-badge.ts`, `apps/api/src/lib/claim-threads.ts`, `apps/api/wrangler.jsonc` (`THREADS_ENABLED`), `apps/api/src/lib/integration-move.ts` |
| `vendors/connector-vendors.md` | Connector kinds, the connector seat, the Catalog tab, Sync Service integrations, removals and reports | `packages/shared/src/api/connector-kind.ts`, `apps/web/src/app/vendor/components/vendor-connector-catalogue.ts`, `apps/api/src/routes/vendor-connector-catalog.ts`, `apps/api/src/lib/sync-service-pair-create.ts`, `apps/web/src/app/vendor/components/vendor-sync-service-pair-create.ts`, `packages/shared/src/api/sync-service-pair-rights.ts`, `packages/shared/src/api/sync-service-removal.ts`, `apps/web/src/app/vendor/components/vendor-plan-panel.ts`, `apps/web/src/app/vendor/components/vendor-pair-protest.ts`, `apps/api/src/lib/flow-corrections.ts`, `apps/api/src/lib/integration-move.ts`, `apps/api/src/lib/integration-move-write.ts` |
| `vendors/editing-profile-and-products.md` | Company profile, logos, product fields per plan, "Data it holds", company facts, fields AECi set | `packages/shared/src/entitlements.ts` (`PRODUCT_FIELD_CAPABILITIES`), `apps/web/src/app/vendor/components/vendor-profile-form.ts`, `apps/web/src/app/vendor/components/vendor-logo-field.ts`, `apps/api/src/lib/logo-validation.ts`, `apps/web/src/app/vendor/sections/`, `apps/web/src/app/vendor/components/vendor-product-data-editor.ts`, `packages/shared/src/api/field-overrides.ts`, `apps/api/src/lib/company-facts.ts`, `packages/shared/src/api/usefulness.ts`, `apps/api/src/lib/product-proposals.ts`, `apps/api/src/routes/vendor-removal-election.ts` |
| `vendors/notifications-and-messages.md` | The Messages tab, which notices arrive by email, the reminder switch | `apps/api/src/lib/notifications/registry.ts` (generates `docs/NOTIFICATIONS.md`), `apps/web/src/app/vendor/sections/vendor-messages-page.ts`, `apps/web/src/app/vendor/components/vendor-pair-rights-list.ts`, `apps/web/src/app/vendor/components/vendor-move-requests-list.ts` |
| `vendors/owning-an-integration.md` | Claiming, editing, retiring and adding an integration, change requests received | `apps/api/src/lib/integration-claims.ts`, `apps/api/src/routes/vendor-integration-claims.ts`, `apps/api/src/routes/vendor-integration-edits.ts`, `apps/api/src/routes/vendor-integration-retire.ts`, `apps/api/src/routes/vendor-integration-create.ts`, `apps/api/src/lib/integration-create.ts`, `apps/web/src/app/vendor/components/vendor-integration-create.ts`, `apps/web/src/app/vendor/integration-detail/integration-overview.ts`, `apps/web/src/app/vendor/integration-detail/owned-integration-overview.ts`, `apps/web/src/app/vendor/components/vendor-owned-flows.ts`, `packages/shared/src/api/field-overrides.ts`, `apps/api/src/lib/integration-move.ts`, `apps/api/src/lib/integration-move-write.ts`, `apps/api/src/routes/vendor-integration-move.ts`, `apps/api/src/routes/vendor-integration-move-check.ts`, `packages/shared/src/api/integration-move.ts`, `apps/web/src/app/vendor/integration-detail/integration-settings.ts` and the Change product dialog in `apps/web/src/app/vendor/integration-detail/`, `apps/web/src/app/vendor/integration-detail/integration-move-panel.ts` (Report wrong product, the open request and Withdraw), `apps/api/src/routes/vendor-integration-move-requests.ts`, the AECi move: `apps/api/src/routes/admin-integration-move.ts`, `packages/shared/src/api/admin-integration-move.ts`, the `integration_moved` close in `apps/api/src/lib/claim-thread-lifecycle.ts` |
| `vendors/replying-to-reviews.md` | Who can reply, moderation, what readers see, edit and withdraw | `apps/api/src/routes/vendor-review-responses.ts`, `apps/api/src/lib/review-responses.ts`, `packages/shared/src/api/review-responses.ts`, `apps/web/src/app/vendor/components/vendor-reviews-list.ts`, `apps/web/src/app/vendor/components/vendor-review-labels.ts` |
| `vendors/requesting-changes-and-appeals.md` | Change requests, who decides, the review by AECi, hides of a listing or one detail | `packages/shared/src/api/integration-contests.ts` (the `CONTEST_*` windows), `apps/api/src/lib/integration-contests.ts`, `apps/api/src/routes/vendor-contests.ts`, `apps/api/src/routes/vendor-contest-protests.ts`, `apps/api/src/lib/contest-protests.ts`, `apps/api/src/lib/contest-protest-emails.ts`, `apps/web/src/app/vendor/components/vendor-contest-labels.ts`, `apps/web/src/app/vendor/components/protest-form-dialog.ts`, `apps/web/src/app/vendor/components/vendor-pair-protest.ts`, `packages/shared/src/api/sync-service-pair-rights.ts`, `packages/shared/src/api/field-hides.ts`, `apps/api/src/lib/listing-hide.ts`, `apps/web/src/app/vendor/components/vendor-hidden-note.ts`, `apps/api/src/lib/integration-move-write.ts` |
| `vendors/your-dashboard.md` | The portal tabs, the Vendor Overview, a product's overview, plan-end banners, live updates | `apps/web/src/app/vendor/vendor-nav.ts`, `apps/web/src/app/vendor/vendor.routes.ts`, `apps/web/src/app/vendor/sections/vendor-overview-section.ts`, `apps/web/src/app/vendor/overview/vendor-overview-model.ts`, `apps/web/src/app/vendor/sections/vendor-product-overview-page.ts`, `apps/web/src/app/vendor/components/vendor-plan-ended-banner.ts`, `packages/shared/src/api/vendor-updates.ts`, `apps/web/src/app/vendor/vendor-live-sync.ts` |
| `vendors/your-seat.md` | Signing in to the portal, how seats are granted, invites, join requests, what a seat can do per plan | `packages/shared/src/entitlements.ts` (`TIER_CAPABILITIES`, `PRODUCT_FIELD_CAPABILITIES`), `apps/web/src/app/vendor/vendor-nav.ts`, `apps/web/src/app/vendor/vendor-invite-page.ts`, `apps/api/src/lib/vendor-grant.ts`, `apps/api/src/lib/account-logins.ts`, `apps/api/src/lib/vendor-seat-invites.ts`, `apps/web/src/app/vendor/components/vendor-seat-roster.ts`, `apps/api/src/routes/vendor-seat-claims.ts`, `apps/web/src/app/vendor/components/vendor-legal-acceptance.ts`, `apps/web/src/app/vendor/vendor-suspended-notice.ts`, `apps/web/src/app/vendor/components/vendor-plan-ended-banner.ts` |

### If you change X, check these pages

Some sources feed several pages at once. A change to one of them is a prompt to open every page
listed.

| If you change | Check these pages |
|---|---|
| The capability registry: `packages/shared/src/entitlements.ts` (`TIER_CAPABILITIES`, `PRODUCT_FIELD_CAPABILITIES`) | `vendors/overview.md`, `vendors/plans.md` (bump), `vendors/your-seat.md`, `vendors/editing-profile-and-products.md`, `vendors/your-dashboard.md`, `vendors/connector-vendors.md`, `trust/listing-submissions.md` |
| The notification registry: `apps/api/src/lib/notifications/registry.ts` | `vendors/notifications-and-messages.md`, then any page that names the email: `reviewers/writing-a-review.md`, `reviewers/requests-and-corrections.md`, `vendors/claiming-your-listing.md`, `vendors/your-seat.md`, `vendors/requesting-changes-and-appeals.md`, `vendors/editing-profile-and-products.md` |
| Agreement badge labels: `apps/web/src/app/products/agreement-badge.ts`, `apps/web/src/app/products/claim-provenance.ts` | `trust/agreement-states.md`, `getting-started/checking-before-you-buy.md`, `getting-started/reading-an-integration-page.md`, `getting-started/about-aec-integrations.md`, `vendors/confirming-integration-data.md`, `vendors/connector-vendors.md` |
| Field captions and the "About this listing" panel: `apps/web/src/app/shared/field-caption/`, `apps/web/src/app/shared/listing-provenance/listing-provenance.ts` | `getting-started/reading-an-integration-page.md`, `getting-started/checking-before-you-buy.md`, `getting-started/extensions-and-modules.md`, `getting-started/about-aec-integrations.md`, `trust/listing-submissions.md`, `vendors/editing-profile-and-products.md`, `vendors/claiming-your-listing.md`, `vendors/owning-an-integration.md`, `vendors/requesting-changes-and-appeals.md`, `vendors/checklists.md` |
| What AECi may correct and lock: `packages/shared/src/api/field-overrides.ts` | `reviewers/requests-and-corrections.md`, `vendors/editing-profile-and-products.md`, `vendors/owning-an-integration.md`, `getting-started/extensions-and-modules.md` |
| Listing tier and completeness: `packages/shared/src/listing-tier.ts` | `trust/how-ranking-works.md` (bump), `getting-started/about-aec-integrations.md`, `vendors/plans.md` (bump) |
| Sort and ordering code: `apps/api/src/lib/sort.ts`, `apps/web/src/app/taxonomy/taxonomy-index.ts`, `apps/web/src/app/search/search-facet-order.ts`, `apps/api/src/lib/pair-mechanism-order.ts`, `apps/web/src/app/products/integration-category-groups.ts`, `apps/web/src/app/core/taxonomy/browse-menu-model.ts`, `apps/api/src/lib/home-stats.ts`, `packages/shared/src/algolia.ts`, an entry in `apps/api/src/lib/on-page-ordering-firewall.spec.ts` or `apps/web/src/app/products/on-page-ordering-firewall.spec.ts` | `trust/how-ranking-works.md` (bump), `getting-started/about-aec-integrations.md` |
| Taxonomy facets and filters: `apps/web/src/app/shared/facets/facet-sidebar.ts`, `packages/shared/src/api/trade-publish.ts`, `docs/TRADES_VOCABULARY.md`, `docs/DATA_OBJECT_VOCABULARY.md` | `getting-started/taxonomy.md`, `trust/how-ranking-works.md` (bump), `trust/listing-submissions.md`, `vendors/editing-profile-and-products.md` |
| Stripe billing: `apps/api/src/lib/stripe.ts`, `apps/api/src/routes/vendor-billing-stripe.ts`, `STRIPE_CHECKOUT_ENABLED` in `apps/api/wrangler.jsonc`, the `MANAGED_*_PRICE_CENTS` constants | `vendors/billing.md`, `vendors/plans.md` (bump), `vendors/your-seat.md` |
| The search-engine notice queue: `apps/api/src/lib/indexnow-queue.ts` (daily send, 7-day hold, 9-day expiry) | `vendors/plans.md` (bump), `vendors/overview.md`, `vendors/change-history.md` |
| Contest, protest and Sync Service windows: `packages/shared/src/api/integration-contests.ts`, `packages/shared/src/api/sync-service-pair-rights.ts`, `packages/shared/src/api/sync-service-removal.ts`, `apps/api/src/lib/contest-protest-emails.ts` | `vendors/requesting-changes-and-appeals.md`, `vendors/connector-vendors.md`, `vendors/owning-an-integration.md` |
| The integration move: `apps/api/src/lib/integration-move.ts` (the status check and its lanes), `apps/api/src/lib/integration-move-write.ts`, `apps/api/src/routes/vendor-integration-move.ts`, `apps/api/src/routes/vendor-integration-move-check.ts`, `packages/shared/src/api/integration-move.ts`, the Change product dialog in `apps/web/src/app/vendor/integration-detail/`, and the AECi move (`apps/api/src/routes/admin-integration-move.ts`, `packages/shared/src/api/admin-integration-move.ts`) | `vendors/owning-an-integration.md`, `vendors/connector-vendors.md`, `vendors/confirming-integration-data.md`, `vendors/requesting-changes-and-appeals.md` |
| The request to AECi to move an integration: `packages/shared/src/api/integration-move-requests.ts`, `apps/api/src/routes/vendor-integration-move-requests.ts`, `apps/api/src/lib/integration-move-requests.ts`, `apps/web/src/app/vendor/integration-detail/integration-move-panel.ts`, `apps/web/src/app/vendor/integration-detail/integration-move-dialog.ts`, `apps/web/src/app/vendor/components/vendor-move-requests-list.ts` | `vendors/owning-an-integration.md` ("Ask AEC Integrations to move it"), `vendors/notifications-and-messages.md`, `vendors/requesting-changes-and-appeals.md`, `vendors/connector-vendors.md` |
| Correction and hide clocks: `packages/shared/src/api/field-hides.ts`, `apps/api/src/lib/business-days.ts` | `reviewers/requests-and-corrections.md`, `vendors/requesting-changes-and-appeals.md`, `trust/listing-submissions.md` |
| Attestation thresholds: `packages/shared/src/attestation-thresholds.ts` | `vendors/confirming-integration-data.md`, `vendors/your-dashboard.md` |
| Seat invite limits and seat grants: `apps/api/src/lib/vendor-seat-invites.ts`, `apps/api/src/lib/vendor-grant.ts`, `apps/api/src/lib/account-logins.ts` | `vendors/your-seat.md`, `vendors/claiming-your-listing.md`, `account/signing-in.md` |
| My stack: `apps/web/src/app/account/stack/`, `packages/shared/src/api/my-stack.ts` | `account/my-stack.md`, and the gated passages of `account/your-data.md`, `account/signing-in.md`, `getting-started/taxonomy.md` |
| The legal retention prune: `apps/api/src/lib/legal-retention-prune.ts`, `AUDIT_LOG_RETENTION_DAYS` | `vendors/change-history.md`, `account/your-data.md` |
| The portal tabs: `apps/web/src/app/vendor/vendor-nav.ts`, `apps/web/src/app/vendor/vendor.routes.ts` | `vendors/your-dashboard.md`, `vendors/your-seat.md`, every vendor page that names a tab |

## 4. How to check

The same steps work at plan time and at diff time. At plan time, use the files the plan will touch.
At diff time, use the files in the diff.

1. **Walk the files against §3.** For every file that appears in the third column of a page row, or
   in the reverse index, open that page. Find the sentence that describes what you change, and
   quote it. Paraphrase is how pages drift.
2. **Grep the help pages for what the change renames or changes.** Take every UI string the diff
   adds, removes or edits, and the nouns of the behaviour ("invite", "refund", "Pending approval").
   Run this once per string:

   ```bash
   grep -rn "Pending approval" apps/web/src/content/docs --include='*.md' --exclude-dir=versions
   ```

3. **Ask the reader's question.** Does the change ship something a reader of one of those pages now
   needs, such as a new refusal, a new email or a new limit? If so, that is `text` too.
4. **Write the verdict.** For `none`, name the §3 areas you checked. For `text`, name the pages and
   change them in the same PR. If one is `vendors/plans.md` or `trust/how-ranking-works.md`, follow
   the versioned-page rule in §2.

**The mechanical backstop covers labels only.** `apps/web/src/app/docs/docs-quoted-strings.spec.ts`
fails when a UI label a help page quotes in bold or in double quotes no longer exists in the source.
It has an allow-list for quotes that are not UI labels. A bold phrase that opens a paragraph or a
list item is checked too, so one that is the page's own words is listed there under its page. It
cannot tell that a limit, a plan gate or a time window changed. Steps 1 to 3 are how those are caught.

## 5. Writing the fix

`docs/STAGE_2_PRODUCT_DOCS_SPEC.md` §4 is the contract: assemble, never invent; say what the reader
can do, not how the plumbing works; set `last_updated`; keep `## Related` last. Read it before you
write. This document does not restate it.

## 6. What is not a help impact

These are `none`, and the verdict sentence may say so in a few words:

- Internal tooling, CI, lint, dependency bumps, test-only changes.
- The admin console (`/admin/*`) and operator runbooks, unless the change alters what a reader or
  vendor sees or is told. `trust/listing-submissions.md` quotes the reply time in
  `docs/runbooks/listing-submissions.md`, so that runbook is the exception.
- API-only changes with no effect a reader or vendor can see.
- Catalog data values: a vendor, product or integration row changing content.
- Anything not shipped: a flag that stays off, a spec, a draft. Write the help text when it ships.
  A feature that is on in some tiers only can have its text now, behind `needs` or `docs:if`
  (`STAGE_2_PRODUCT_DOCS_SPEC.md` §4 "A page can wait for a feature"). That is still a `text`
  verdict: the gated text must be true of the tiers that show it.
  Turning a production flag on or off is a help impact when a page describes the feature, as
  `STRIPE_CHECKOUT_ENABLED` is for `vendors/billing.md` and `vendors/plans.md`.
- **Owed by the PR that turns My stack on in production (AECI-2464).** The gated text appears by
  itself. That PR still updates `last_updated` on `account/your-data.md` and
  `getting-started/taxonomy.md`, whose production text changes that day. It also bumps
  `trust/how-ranking-works.md`, which lists the browse sort options: it gains "Most matches with my
  stack", described as the reader's own ordering and not a ranking. The bump waits because that
  page is versioned and public, and production does not show the sort yet.

## 7. Maintaining this document

- A new help page adds its §3 row in the same PR. A page that moves or is removed updates its row.
- A new source file that decides what a page says joins that page's row in the same PR.
- The monthly audit (`docs/runbooks/help-docs-audit.md`) corrects the map. Where it finds drift
  that §3 did not predict, it adds the missing source to the row.
