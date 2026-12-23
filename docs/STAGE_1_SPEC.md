# AEC Integrations — Stage 1 Specification

**Version:** 1.7
**Date:** September 2026
**Status:** Shipped — Stage 1 is live in production (apex cutover 2026-07, AECI-247/277). This document is retained as the build contract and as the record of what was built. Where a later document supersedes a section, the section says so; the `AGENTS.md` source-of-truth table is the index.

---

## 1. Overview

Stage 1 is a public, read-only directory of AEC software products, vendors, and integrations, with basic review submission. The goal is to deliver a credible, data-rich, trustworthy launch from the existing seed data — not to build vendor management, paid features, or rich profiles.

**Primary user:** AEC practitioner evaluating software, looking to understand integration relationships between tools.

**Success criteria:**
- Practitioner can search the directory and find relevant products
- Practitioner can browse by category, audience, and project phase
- Practitioner can see integration relationships between products
- Practitioner can submit a review (auth-gated)
- Vendor can submit a claim or correction request
- Site feels alive, trustworthy, and data-rich on day one

**Out of scope for Stage 1:** vendor portal, self-serve claiming, paid tiers, rich media profiles, trust scoring, work email verification.

---

## 1a. Companion Documents

**The index is the `AGENTS.md` "Documents that are source of truth" table.** It has one row per topic and is kept current as documents are added, which is why `AGENTS.md` calls it the complete index.

A second index used to live here, and it drifted. It listed 13 of the 59 documents in `docs/`, marked `SEARCH_RANKING.md` "Pending" long after it shipped, and pointed at an `OPERATIONAL_RUNBOOKS.md` that was never created under that name — it shipped as `docs/runbooks/alerts.md`. Maintaining two indexes of the same set is what produced that, so this section now points at the one that is maintained instead of repeating it.

Companion documents live in `docs/`, with three exceptions: `PRODUCT.md`, `DESIGN.md` and `ANGULAR_STYLE_GUIDE.md` sit at the repo root beside `AGENTS.md`, and the logo construction spec sits at `branding/logo-construction.md`. Architecture Decision Records are indexed separately in `docs/adr/README.md`.

When a section of this spec references one of these documents, the companion document is the source of truth for that area. This spec describes the architecture and intent; companion documents describe the implementation detail. Where the two disagree, the companion document is right — and where a later document supersedes a section of this spec outright, the section says so inline.

---

## 2. Stack

| Layer | Choice |
|---|---|
| Frontend | Angular 21+ with SSR, **zoneless** (`provideZonelessChangeDetection()` — no `zone.js`) |
| Styling | Tailwind CSS **v4** (`@tailwindcss/postcss`) with `@spartan-ng/brain/hlm-tailwind-preset.css` |
| Components | Spartan UI **brain primitives only** (signal-based) + Angular CDK. `helm` codegen is avoided (alpha-CLI instability; decision validated in stack-test) |
| Hydration | `provideClientHydration(withI18nSupport(), withHttpTransferCacheOptions({ includePostRequests: false }))` — v22 incremental hydration is on by default and auto-enables event replay (no explicit `withEventReplay()`; AECI-130). `withI18nSupport()` is required: without it Angular skips hydration for every component that uses `i18n`, and the replay contract goes with it (AECI-1655). See `provideClientHydration` in `apps/web/src/app/app.config.ts` |
| i18n | `@angular/localize` |
| Hosting | Cloudflare Workers (SSR Worker with `compatibility_flags: ["nodejs_compat"]` for `@angular/ssr` runtime polyfills) |
| Database | PostgreSQL on PlanetScale, reached through Hyperdrive, on the Postgres flip branch (ADR 0065, draft pending AECI-2600). Production runs on Cloudflare D1 (ADR 0016) until cutover. Supabase retained for **Auth only** |
| ORM | Drizzle (`drizzle-orm/node-postgres`) over `pg` and the API Worker's `HYPERDRIVE` binding, one lazy connection per invocation, under `nodejs_compat`. No Prisma, no Accelerate. See `DATABASE_SCHEMA.md` §1a |
| Search | Algolia + InstantSearch Angular |
| Auth | Supabase Auth (magic link + Microsoft, LinkedIn and Google OAuth) |
| Email | Resend (transactional) + Microsoft 365 (mailboxes) |
| Issue tracking | Linear (with GitHub integration via API) |
| Design | Figma |
| AI development | Claude Code (manual, against Linear issues) |
| Vendor request routing | Linear via n8n native Linear node |
| Product analytics | PostHog |
| Performance, errors, logs | **PostHog only** (ADR 0024) — OTLP logs + metrics, error tracking, web vitals, and the §26.5 audit-log forward. The AECI-639 dual-run against Datadog ended when **AECI-651** deleted the Datadog leg; `docs/OBSERVABILITY.md` is canonical for the live plane |
| Monorepo structure | `apps/web/`, `apps/api/`, `packages/shared/` |

---

## 2a. Design System & Theming

### 2a.1 Theming model

Stage 1 ships a single, **light-only** presentation — no theme toggle and no system-preference detection (AECI-226; this supersedes the earlier light/dark/system model). The dark theme reintroduction was **dropped** (2026-08-14 — the Stage 2 epic AECI-517 was canceled; `STAGE_2_SPEC.md` §9); light-only is the standing presentation direction and there is no roadmapped dark theme. The semantic-token architecture (below) stays in place so a later stage *could* revisit it, and the `profiles.theme_preference` column remains in the schema but is dormant/unused.

**Principle: brand colors are accents, not surfaces.** Surfaces are neutral (white/near-black). Brand colors (Forest, Clay, Bone) layer on top as accents, badges, callouts, and highlights. This matches the modern product design pattern used by many leading product companies, while preserving brand identity through accent placement.

### 2a.2 Token system

All colors expressed as CSS custom properties on `:root`. Tailwind config reads from these tokens. (AECi is light-only — see §2a.1; the semantic token names below are theme-agnostic, so a dark set *could* layer back on without touching consumers, though dark is not roadmapped — the Stage 2 reintroduction was dropped, §2a.1.)

**Light theme:**

| Token | Value | Use |
|---|---|---|
| `--surface-base` | `#FFFFFF` | Page background |
| `--surface-raised` | `#FAFAFA` | Cards, panels |
| `--surface-sunken` | `#F4F4F5` | Inset areas, code blocks |
| `--surface-muted` | `#F4F4F5` | Interactive row hover / `focus-within` (index tables); shares the sunken value in light by design |
| `--border-default` | `#E4E4E7` | Standard borders |
| `--border-strong` | `#D4D4D8` | Emphasized borders |
| `--border-input` | `#8A8A93` | Non-control 3:1 line: the scroll-box scrollbar, the dashed chart outline and the suspected-automation chart fill. No longer a control edge (AECI-1764) |
| `--text-primary` | `#0A0A0A` | Body text |
| `--text-secondary` | `#52525B` | Supporting text |
| `--text-tertiary` | `#71717A` | Hints, placeholders, metadata (4.83:1 on white; never on sunken/muted surfaces — re-pointed from `#A1A1AA` in AECI-230, which measured 2.56:1) |
| `--accent-primary` | `#1E3A2F` | Forest — CTAs, links, primary brand |
| `--accent-primary-hover` | `#2E5C45` | Hover state |
| `--accent-primary-soft` | `#ECF1EE` | Forest wash — selected/active/verified-soft state fills; always paired with a border or selected affordance (AECI-230) |
| `--accent-secondary` | `#E89668` | Clay — decorative/fill only, carrying `--text-primary` (2.33:1 on white: below even the 3:1 large-text floor — AECI-230) |
| `--accent-secondary-deep` | `#A14D22` | Clay deep — text-capable clay: clay text, icons (5.83:1 on white); doubles as the warning hue (AECI-230) |
| `--accent-rating` | `#DAA520` | Goldenrod — gold-star fill for rating glyphs; decorative (`aria-hidden`), so its 2.24:1 on white is permitted (value carried by numeral + `aria-label`); empty stars use `--border-strong` in displays, `--text-tertiary` in the interactive review-form picker |
| `--accent-warm` | `#F5F2EA` | Bone — subtle warm-tinted sections, never primary surface |
| `--status-error` | `#B3261E` | Form/validation errors (6.54:1 on white); success = Forest, warning = Clay deep (AECI-230) |
| `--surface-hero-panel` | `#26473A` | Panel on the Forest hero (AECI-1747; redesign, `DESIGN.md` §2 "Forest grounds") |
| `--surface-footer` | `#15291F` | Footer ground (AECI-1747) |
| `--border-field` | `#84848D` | Border of every form control (shared text inputs, textareas, the `aec-select` trigger); 3.71:1 on white, 3.55:1 on raised, WCAG 1.4.11. AECI-1747, AECI-1764 |
| `--text-on-brand` | `#F5F2EA` | Bone ink on a Forest ground; alias of `--accent-warm` (AECI-1747) |
| `--text-on-brand-secondary` | `#C5D3CA` | Secondary ink on Forest (7.96:1) and hero panel (6.62:1) (AECI-1747) |
| `--text-on-footer-secondary` | `#B9C7BF` | Secondary ink on the footer ground (8.76:1) (AECI-1747) |
| `--focus-ring-on-brand` | `#F5F2EA` | Focus ring on a Forest ground (11.03:1); alias of `--accent-warm` (AECI-1747) |
| `--surface-on-brand-hover` | `#E7E1D2` | Hover for the Bone main button on Forest (AECI-1747) |
| `--surface-hero-ribbon` | `#3B6E55` | Hero ribbon stroke; decorative only, 2.08:1 on Forest (AECI-1747) |
| `--surface-sunken-hover` | `#DADADC` | Hover fill on a light ground (AECI-1747) |
| `--border-underline`, `--border-empty` | `#B5B5B5`, `#C6C6CA` | Link underline and empty-count edge on white; never the only cue (AECI-1747) |
| `--surface-on-brand-wash`, `-wash-hover`, `--border-on-brand-subtle`, `--border-on-brand`, `--border-on-brand-strong` | Bone at 10%, 16%, 14%, 32%, 50% | Fills, hairlines and edges on a Forest ground; only `-strong` is a 3:1 edge (4.01:1 on Forest) (AECI-1747) |
| `--surface-hero-glow`, `--surface-hero-glow-soft` | Forest hover at 75%, 45% | Hero glow gradients (AECI-1747) |
| `--surface-sticky` | White at 94% | Unused. Clash 13 made the sticky section bar solid `--surface-base` (AECI-1768) |

> The Stage 1 dark token set was removed in AECI-226 (preserved in git history). The dark theme reintroduction was dropped (`STAGE_2_SPEC.md` §9), so it is not roadmapped; the brand-approved dark Forest/Clay/Bone variants remain documented in `BRAND_GUIDELINES.md` §3 as reference should a later stage revisit dark.

### 2a.3 Brand identity preserved

Forest and Clay remain the brand colors. Brand-approved *dark* variants of Forest and Clay exist (the originals lack contrast against near-black surfaces) and are documented in `BRAND_GUIDELINES.md` §3 — but they are **not shipped**; the dark theme reintroduction was dropped (`STAGE_2_SPEC.md` §9) and dark is not roadmapped.

Bone is reclassified from "the background" to "a warm-tinted accent surface." It still appears in marketing pages, About page hero, callout sections, and the home page hero / marketing bands — anywhere warmth and identity are desired. It is no longer the default page background.

### 2a.4 Contrast validation

- All text/background pairs verified for WCAG 2.1 AA contrast before launch
- Clay `#E89668` measures ~2.3:1 on white — below AA body text (4.5:1) **and** below the 3:1 floor for large text and meaning-bearing graphics. It is therefore decorative/fill only (fills carry `--text-primary` at 8.48:1, never white). The former "large text allowed" clause was mathematically false and was struck in AECI-230. Clay-colored text and icons use `--accent-secondary-deep` `#A14D22` (5.83:1). See `BRAND_GUIDELINES.md` §5.
- Star-rating glyphs use `--accent-rating` (Goldenrod `#DAA520`, ~2.24:1 on white). The sub-3:1 ratio is permitted because the glyphs are decorative (`aria-hidden`) — the value is carried by the adjacent numeral and the `aria-label`, never by color alone. Read-only displays pair the gold with `--border-strong` empties (a faint track); the interactive review-form picker uses `--text-tertiary` empties so the unselected control stays visible before a rating is chosen. See `BRAND_GUIDELINES.md` §5.1.
- `--text-tertiary` was re-pointed `#A1A1AA` → `#71717A` in AECI-230 (the old value measured 2.56:1 on white). Tertiary text is never placed on sunken/muted surfaces (4.40:1 there).
- Contrast verification is automated in CI via a token-pair check matrix

### 2a.5 Theme handling for vendor-supplied content

> Note: the vendor portal shipped in Stage 2, but **light-only** — the dark theme reintroduction was **dropped** (§2a.1; `STAGE_2_SPEC.md` §9). The "both themes" requirements below are therefore **not active**; they are retained only as reference should a later stage revisit dark. The current surface is light-only.

Vendor-uploaded content (logos, screenshots, embedded videos, custom brand presence) needs explicit theme strategy because user-uploaded content cannot be assumed to work in both themes.

**Site chrome vs vendor content:**

- Site chrome (header, footer, nav, cards, buttons, forms) follows the active theme
- Vendor-uploaded content renders inside neutral "media block" containers that read as vendor content rather than site content
- Media blocks have a subtle border and padding that visually separate them from chrome

**Logos:**

- Require two variants: one for light backgrounds, one for dark
- Brandfetch provides both variants for many vendors automatically
- For vendor-uploaded logos (Stage 2+), the upload form requires both variants before save
- Active variant selected based on current theme

**Screenshots and product UI imagery:**

- Displayed in a framed container with neutral background
- Small caption: "Shown in {vendor's theme}" — sets reader expectation
- No attempt to invert or recolor — vendor's content is presented as-is
- Framed container looks identical in both themes (neutral mid-tone surface, neutral border)

**Custom brand colors (Stage 4):**

- Vendors can specify a single accent color for their hero section
- Color validated against contrast rules for both themes on save
- If brand color fails contrast in either theme, vendor is prompted to provide a lighter/darker variant — same pattern AECi uses for its own Forest/Clay accents

**Embedded videos:**

- YouTube/Vimeo embeds use a neutral player frame, no theme conflict

**Rich text descriptions:**

- Vendor-authored text inherits site typography and theme
- No custom fonts, colors, or backgrounds permitted in body copy
- Communicated clearly in the vendor portal: "Your description uses our typography so it stays readable in both themes"

**Hero images (Stage 4):**

- Vendors upload a hero image displayed full-bleed in their profile
- Required to provide one image that works in both themes, or two theme-specific variants
- Overlay text uses high-contrast white with subtle drop shadow (works in both themes)

### 2a.6 Figma design system

A Figma file ("AEC Integrations — Design System") maintains canonical color styles, text styles, spacing tokens, and component library. Tokens in Figma mirror Tailwind config; changes in either system require updates to both. See Section 24 for Figma operational details.

---

## 3. Routes & Pages

### 3.1 Public routes

| Path | Description | Cache TTL |
|---|---|---|
| `/` | Home — search, pair finder, browse block, the argument (§4.1) | 15 min edge |
| `/products` | All products with faceted filters | 30 min edge |
| `/products/:slug` | Product detail page — Overview (default) | 1 hr edge / 5 min browser |
| `/products/:slug/integrations` | Product detail — Integrations tab | 1 hr edge / 5 min browser |
| `/products/:slug/reviews` | Product detail — Reviews tab | 1 hr edge / 5 min browser |
| `/products/:slug/details` | Product detail — Details tab | 1 hr edge / 5 min browser |
| `/vendors/:slug` | Vendor detail page | 1 hr edge / 5 min browser |
| `/products/:contextSlug/integrations/:otherSlug` | **Product-PAIR page** (Stage 1.5 — `STAGE_1_5_SPEC.md` §7) | 1 hr edge |
| `/integrations/:id` | Integration detail page — **superseded: 301 → pair page (Stage 1.5, `STAGE_1_5_SPEC.md` §7.2)** | 1 hr edge |
| `/categories` | All categories (flat taxonomy index) | 5 min edge |
| `/categories/:slug` | Browse by category | 30 min edge |
| `/audiences` | All audiences (flat taxonomy index) | 5 min edge |
| `/audiences/:slug` | Browse by audience | 30 min edge |
| `/phases` | All project phases (flat taxonomy index) | 5 min edge |
| `/phases/:slug` | Browse by project phase | 30 min edge |
| `/trades` | All trades (flat taxonomy index) — lists **published terms only**, but the page itself is always indexable and always in the sitemap (§5.5a) _(AECI-538 epic; AECI-544 + AECI-546)_ | 5 min edge |
| `/trades/:slug` | Browse by trade — 200 always; `noindex` and withheld from the sitemap until the term is published (§5.5a) _(AECI-538 epic; AECI-544 + AECI-546)_ | 30 min edge |
| `/search` | Algolia-powered search results | No cache |
| `/about` | About AEC Integrations | 24 hr edge |
| `/methodology` | **Editorial methodology** — how the catalogue is built, what confirmation means, no pay-for-placement, corrections, who maintains it. Body is build-time-inlined Markdown (the `/legal/*` pattern). Indexable, and in `sitemap.xml` with the `/legal/*` set and the indexable `/docs` pages _(AECI-804; governed by `STAGE_2_5_SPEC.md` §7.1)_ | 24 hr edge |
| `/accessibility` | **Accessibility statement** — the WCAG 2.1 AA aim, how each release is tested, and how to report a barrier, with a 10-business-day reply. Build-time-inlined Markdown on the `/methodology` pattern, not versioned. Indexable, in `sitemap.xml`, linked from the footer Legal column. **Built but hidden, a 404, until AECI-1687 publishes it** _(AECI-1673; governed by §27.6)_ | 24 hr edge |
| `/vendor-program` | **Public vendor landing page** — claim and Managed calls to action, plan cards, FAQ; every claim control opens the claim dialog. Static, visitor-neutral SSR (signed-in variants after hydration). Indexable and in `sitemap.xml` _(AECI-1281; governed by `VENDOR_PROGRAM_PAGE_SPEC.md`)_ | 24 hr edge |
| `/vendor-program/list-your-product` | **Listing request page** — a short explainer and the listing request form inline (the claim dialog's typed-in step, embedded, not a dialog). Submits `POST /api/requests/listing`. Static, visitor-neutral SSR (the form renders empty). Indexable and in `sitemap.xml` _(AECI-1474; governed by `VENDOR_PROGRAM_PAGE_SPEC.md` §2.5)_ | 24 hr edge |
| `/docs` | **Help center home** — the product docs' front door: an audience split (reader / reviewer), then every help-center section that has pages. The vendor guide is never listed (AECI-1265). Built from the docs manifest (`apps/web/src/app/docs/docs-content.ts`). Indexable and in `sitemap.xml` _(AECI-1248; governed by `STAGE_2_PRODUCT_DOCS_SPEC.md` §3–§5)_ | 24 hr edge |
| `/docs/:section` | **Docs section index** — the section's title, summary and pages. One explicit route per section that has pages; an empty section has no route and 404s. `/docs/reviewers` is indexable and in the sitemap _(AECI-1248)_, and so is `/docs/vendors` with the vendor guide _(AECI-1253)_. `/docs/getting-started` and `/docs/trust` are indexable and in the sitemap _(AECI-1249)_, and so is `/docs/account` _(AECI-1250)_ | 24 hr edge |
| `/docs/getting-started/:slug` | **Getting started** — four reader pages: what AECi is, reading an integration page, checking an integration before you buy (AECI-1265), how listings are classified. Same manifest and article page as the rest of the docs. Indexable and in `sitemap.xml` _(AECI-1249; governed by `STAGE_2_PRODUCT_DOCS_SPEC.md` §5)_ | 24 hr edge |
| `/docs/trust/:slug` | **Trust and ranking** — how ranking works (the `STAGE_2_5_SPEC.md` §2 step 3 ranking-method page) and agreement states. The account-label page was deleted before it shipped (AECI-1264). Links up to `/methodology` and never restates it. Indexable and in `sitemap.xml` _(AECI-1249; boundary `STAGE_2_5_SPEC.md` §7.2)_ | 24 hr edge |
| `/docs/reviewers/:slug` | **Reviewer guide** — two pages: writing a review (AECI-1250) and `requests-and-corrections` (AECI-1248). Same manifest and article page as the vendor guide, with a previous / next pager. Indexable and in `sitemap.xml` _(AECI-1248, AECI-1250)_ | 24 hr edge |
| `/docs/account/:slug` | **Your account** — two pages: signing in, and your account and your data (what `/account` shows, and what deleting it does). Links `/legal/privacy` for everything policy-level and never restates it. Indexable and in `sitemap.xml` _(AECI-1250; governed by `STAGE_2_PRODUCT_DOCS_SPEC.md` §5)_ | 24 hr edge |
| `/docs/vendors/:slug` | **Vendor guide** ("For vendors" in the docs guide toggle) — eleven task pages for vendors (overview, claiming your listing, seat, confirm integration data, own, request changes and appeal, reply to reviews, plans, checklists, change history, connector vendors), with `/docs/vendors` as its landing page and its own sidebar tree. Everything under the prefix is the vendor guide: the overview and `claiming-your-listing` moved in from the help center at unchanged URLs (AECI-1271). Build-time-inlined Markdown through the docs manifest (`apps/web/src/app/docs/`), one explicit route per page. Indexable and in `sitemap.xml` since AECI-1253 (2026-10-12). It was noindex in every env by path (`docs-indexing.ts`) from AECI-1104 until then. `/docs/vendors/plans-and-the-account-label` **301s to `/docs/vendors/plans`** at the SSR Worker, because the page was renamed after it went live. Since AECI-1267, `/docs/vendors/contests-and-protests` **301s to `/docs/vendors/requesting-changes-and-appeals`** and `/docs/vendors/attesting-an-integration` **301s to `/docs/vendors/confirming-integration-data`** the same way, query string dropped _(AECI-1104, AECI-1264, AECI-1267; governed by `STAGE_2_PRODUCT_DOCS_SPEC.md` §3–§5)_ | 24 hr edge |
| `/updates` | Mailing-list signup page (AECI-536) — focused first-party subscribe destination for external links | 24 hr edge |
| `/roadmap` | Public roadmap — **coming-soon placeholder**: hero + the shared mailing-list band. `robots: noindex` and deliberately **absent from `sitemap.xml`** (thin placeholder content); cacheable all the same, since indexability and cacheability are independent. Reached from the **footer** (Company column) — it was behind the header "More" menu until that was retired | 24 hr edge |
| `/contact` | Contact page: a `mailto:` for general questions. The target of the "Questions? Contact us" link on the Plans page and `/vendor-program`, with no topic. `?topic=add-product` adds a support `mailto:` with the subject and a prompt filled in, for a product not in the directory (kept for links from outside the app since Find your product was removed, `VENDOR_PROGRAM_PAGE_SPEC.md` §6). Since AECI-1474 that panel leads with a "Request a listing" link to `/vendor-program/list-your-product`, and the `mailto:` is the second button. Other topic values are ignored, including `managed`, whose inline inquiry form was removed on 2026-10-19 (E8.1) | No cache |
| `/legal` | Legal index: one row per document in canonical order, its title linking `/legal/<slug>`, then the version in force and its effective date ("Draft" while undated). Indexable, in `sitemap.xml`, linked from the footer Legal column _(AECI-2237; governed by §27.3)_ | 24 hr edge |
| `/legal/terms` | Terms of Service | 24 hr edge |
| `/legal/privacy` | Privacy Policy | 24 hr edge |
| `/legal/review-guidelines` | Review Guidelines | 24 hr edge |
| `/legal/listing-accuracy` | Listing Accuracy Policy | 24 hr edge |

> **Removed index pages (AECI-165).** The `/vendors` and `/integrations` index/listing pages were removed after AECI-160 pulled Vendors / Integrations from the primary nav and footer (PO decision), which orphaned the two listings. Both paths now **301-redirect to `/products`** at the SSR Worker. The entity **detail** routes above (`/vendors/:slug`, `/vendors/:slug/{claim,correction}`, `/integrations/:id`) are unaffected — products link to vendors, and integrations are core.

### 3.2 Authenticated routes

| Path | Description |
|---|---|
| `/auth/login` | Magic link, or Microsoft, LinkedIn or Google OAuth login |
| `/auth/callback` | OAuth/magic link callback handler |
| `/account` | Minimal account page — review history, delete account |
| `/products/:slug/review` | Submit a review (auth required) |

### 3.3 Admin routes (Stage 1 limited)

| Path | Description |
|---|---|
| `/admin/reviews` | Moderate pending reviews |
| `/admin/claims` | View incoming vendor claim requests |
| `/admin/corrections` | View incoming correction requests |

Admin auth is a simple role check on the `profiles` table. No separate admin UI framework — reuse Spartan UI components.

---

## 4. Page Specifications

### 4.1 Home page (`/`) — the unified launch front door

> **Superseded 2026-10-31 by epic AECI-1554.** The 2026-06 ten-section order (AECI-269) is retired. The shipped order is the four-band table below. The page assembly and its doc comment are `apps/web/src/app/home/home.ts`. The band treatments are in `docs/design/unified-home-direction.md`.

There is no separate marketing page: the app home **is** the marketing page. It carries two jobs in one publication. The directory job serves the ready visitor with search, browse and live data. The persuasion job serves the cold visitor with the argument for AECi. Marketing copy is written in the app's editorial voice (`PRODUCT.md` voice) and the design tokens (`DESIGN.md`). It is never pasted from the retired landing page.

**Canonical positioning.** The home's one-liner is **"The independent directory of AEC software integrations. No pay-for-placement."** It said "No vendor marketing" too until AECI-1316 (2026-10-14) dropped it: vendors write product descriptions and "How teams use it", so the claim was untrue. Three live expressions ladder up to it: the hero lede (`home-hero.ts`), the footer tagline (`site-footer.ts`), and the home `<meta>` description (`setHomeMeta`, `core/meta.service.ts`). No launch copy claims integrations are "verified" — nothing is dual-vendor-verified at Stage 1 (§1 out-of-scope; §4.2 verified-badge placeholder). The home makes **no reviews claim** until the first approved review exists (AECI-1557): it never says AECi rates, reviews or verifies anything. Ruling 68 (AECI-2233, 2026-11-26) keeps "No pay-for-placement" as the short tagline, subject to counsel question Q75. Every full sentence about ranking uses ruling 65's order wording: "Payment never changes the order in which products are listed or returned in search." No public line promises a position, says listings are "never boosted by spend", or says payment "never influences position".

**Canonical section order.** Directory first, then the argument. Since AECI-1792 (mock-up 9, `docs/design/mockups/redesign-2026-11/mockups/9-home.html`) the hero is the page's one Bone (`--accent-warm`) band (`aec-bone-band`, `DESIGN.md` §2 clash 2). Every band after it is white (`--surface-base`), separated by a hairline top border. Every band sits on the 1328px page wrap (`BAND_WRAP_CLASS`). Cards are the shared `aecCard`: white fill, the card shadow, 24px radius. The one exception is "What we do instead", the page's one Forest feature card.

| # | Band | Ground | Components / data source |
|---|---|---|---|
| 1 | **Hero** | Bone | `home-hero.ts`, two columns at `lg`. Left: eyebrow, the `<h1>` tagline, the positioning lede, the reused `SearchAutocomplete`, and the "Most viewed" row: up to five product links from `popular_products` in `GET /api/stats/home`, the most-viewed products over 30 days among views the traffic classifier judged a person or could not decide about, recomputed nightly (AECI-1572, AECI-1586), labelled "Most viewed, last 30 days:". When the list is empty the row falls back to the five largest categories by `product_count`, labelled "Largest categories:" and linking to `/categories/:slug`. Each label states its order. Both lists come from resolver data (the fallback is the head of the browse block's category list), so the row ships in the SSR HTML. Its height is reserved, two lines from `sm` and three below, so the page does not move after load (AECI-1862, AECI-1792). The `<h1>` is Display size (`--t-display`, 40 to 72px), set on an inner span. Right: the pair finder ("Do these two connect?"), a white card with two product pickers that route to the product-pair page, a product page, or `/search` (AECI-1555). Before it navigates to a pair page, the finder reads the pair from `GET /api/products/:contextSlug/integrations/:otherSlug`, with a 2.5 s timeout. On `NOT_FOUND` it first asks the retired-slug map (`slug_redirects`, AECI-991) and navigates to the survivor pair on a hit. Otherwise it goes to `/search?q=` with the typed text of the side the error names in `details.slug`, or the first typed text, instead of the generic 404. A timeout or any other read failure still navigates to the pair page. While the check runs, the pair read and the retired-slug lookup both, the form is `aria-busy`, the button is `aria-disabled`, and a second submit is ignored. The lookup has the same 2.5 s budget and a timeout falls through to search. A direct request to a bad pair URL stays a real 404 (AECI-1823). The band's last row is the credibility row `home-credibility-strip.ts` (AECI-271): coverage counts from `GET /api/stats/home` (`total_products` / `total_vendors` / `total_integrations`; `total_reviews` and `total_contributing_firms` surface once non-zero), the liveness note "+{n} in the last 30 days" after the integrations count from `integrations_added_30d` (shown only above 0, AECI-1573), and the static line "Independent. Rankings are algorithmic." Each count is suppressed at 0. An all-zero cache renders "Indexing in progress". Contributing firms (AECI-284) = distinct normalized `reviews.reviewer_firm` among approved reviews. |
| 2 | **Browse** | white | `home-browse-block.ts`: one `<h2>` over four `browse-grid.ts` chip rows, one chip style (`TaxonomyBadge` count-chip), in this order. Category (top N by `product_count`). Trade (top N published trades by `product_count`, linking to `/trades/:slug`; a trade below the `TRADE_PUBLISH_MIN_PRODUCTS` floor is not listed, `TRADES_VOCABULARY.md` §6; AECI-1573). Project phase (all, `display_order`). Audience (a curated role list linking to `/audiences/:slug`). Each row opens with a one-sentence lede and states its order under "View all": "Most products first", "In project order" or "Roles chosen by AEC Integrations" (AECI-1792). Live `GET /api/taxonomy`. |
| 3 | **The argument** | white | `home-why.ts` (AECI-1558), static: eyebrow, `<h2>`, two paragraphs, the three cited figures in a spec-sheet row (≈19% AI-generated Google reviews · $27K/yr typical paid visibility · 900+ tools in generic categories), each with a "Source" link whose accessible name names its figure (AECI-285, AECI-830; research in `docs/design/home-why-market-figures.md`), each with its citation printed under the figure. The figures are `--t-24` in Forest, so they read as sub-headings and the band keeps one large figure at most (`DESIGN.md` clash 8). Then "What we do instead": the page's one Forest feature card, three points and a Bone "How we rank" button to `/docs/trust/how-ranking-works` (AECI-1792). |
| 4 | **Closing CTA** | white | `home-closing-cta.ts` (AECI-1564, AECI-1792): one white card in two panes, 2:1 from `md`. The vendor call to action → `/vendor-program`, and "Suggest a tool", which `@defer`-loads the feedback dialog (`POST /api/feedback`). |
| — | **Footer** | Forest | `site-footer.ts`, in the app shell. |

**Removed from the home in AECI-1554, one line each:**
- `home-stats-cards.ts`: deleted. The credibility row is the home's only figure row.
- `home-audience.ts`: deleted. Audience is a row in the one browse block.
- `home-differentiation.ts` and `home-how-it-works.ts`: deleted. Merged into `home-why.ts`, without the reviews claims.
- The mailing-list signup: off the home. `/updates` keeps its own form, and the directory and detail pages keep the shared band.
- `recent-integrations-section.ts`, `trending-products-section.ts` and `integration-tile.ts`: deleted (AECI-1573). Card grids made the page hard to read, and no visitor arrives asking what was added yesterday. The hero's "Most viewed" row is the one live signal. The stats job still computes `trending_products`. It computed `recent_integrations` until AECI-1238 removed the key.

**In scope:** the four bands, the footer, and the home OG share card (AECI-276; a real rendered 1200×630 PNG, §20.4). **Deferred:** the post-launch waitlist welcome-state banner (§11.2). No new design tokens. If a band needs one, add it to `DESIGN.md` (and `styles.css` + `BRAND_GUIDELINES.md` + §2a.2) in lockstep first.

**Non-negotiables.** Edge-cache-neutral SSR: the cacheable HTML is visitor-state-neutral (§9), and the only client-state surface is the feedback dialog, which POSTs to the non-cached `/api/*`. i18n `@@` ids on every string. **Light theme only** (§2a, AECI-226). The anchor is the redesign mock-ups, mock-up 9 for this page (`DESIGN.md` Anchor-Site Rule, clash 44). It replaced Faire in AECI-1792. Editorial voice (`PRODUCT.md` banned words, sentence case, **no em dashes**). Cards take the card shadow (`DESIGN.md` §4). "No pay-for-placement" appears at most twice on the page: the hero lede and the argument band.

**Stats / live-data source:** a daily stats job on the **existing** scheduled API Worker (the AECI-139 cron→queue→consumer; runs in early UTC alongside the Algolia sync at `0 8 * * *` and drift at `0 9 * * *`) recomputes the home aggregates and writes the `stats_cache` table in the app database. The credibility counts and the hero's "Most viewed" row read this cache via `GET /api/stats/home`, **not** live aggregations. The browse block reads the **live** `GET /api/taxonomy`, so it purges on the `taxonomy` `Cache-Tag` independently of the stats pipeline (AECI-184).

### 4.2 Product page (`/products/:slug`)

> **Rewritten 2026-11-22 (AECI-1820) for the page the November 2026 redesign built (AECI-1726, Redesign 5).** The earlier header, tabs and right rail are retired. The page assembly is `apps/web/src/app/products/product-detail.ts`. `DESIGN.md` §4 "The detail page band shell" and §5 hold the recipe. Mock-ups 6, 7 and 8 were the anchor.

One page on `DetailLayout`'s band shell (`shell="bands"`), in this order:

1. **Hero** (`product-hero.ts`, Forest): the breadcrumb, the mark and the name at Display, the vendor, the two ratings, and two equal actions, "Visit website" and "Write a review". An unclaimed listing shows the "Unclaimed · not affiliated with or endorsed by this vendor" note. On the right, the integrations wheel (AECI-2018, which replaced ruling R3's category hub and pair finder): "All integrations" and then one slide per category, the products A to Z, dots past what fits. On a connector, the products its pairs reach on one slide (`STAGE_1_5_SPEC.md` §13.13 "Connector page QA pass") (`DESIGN.md` §5 "The hero diagram").
2. **Facts card** (`product-facts-card.ts`): one elevated card pulled up over the hero's lower edge. It holds the integration count as a figure, the vendor, the categories, the resources, and the "Claim Vendor" and "Suggest a correction" buttons (AECI-1779, AECI-1925).
3. **Section nav** (`aec-section-nav`), sticky, when the page has two sections or more. It carries no "Unclaimed" tag: the ruling 41 trial tag was removed on 2026-11-23 (AECI-2012). The hero keeps the Unclaimed note.
4. **About** (`#about`), the page's one Bone band: the description and "Who it is for" (AECI-1780).
5. **How teams use it** (`#how-teams-use-it`), when the vendor has written it (`STAGE_2_5_SPEC.md` §12).
6. **Integrations** (`#integrations`): cards by default, a Cards and Table toggle, the filter panel, and the long-list grouping (§13.3 of `STAGE_1_5_SPEC.md`). On a connector page "Integrations it powers" (`#powered-integrations`) sits after it, or before it where §13.6 swaps them.
7. **Extensions** (`#extensions`), when products are built within this one (`STAGE_1_5_SPEC.md` §13.3b).
8. **Reviews** (`#reviews`): two score cards at 48px and the review cards. The aggregate shows only at 5 reviews or more (§5.5).
9. **Similar products** (`#similar`): up to six products sharing a category, A to Z by name with id breaking a tie (ruling R1, AECI-1785). No integration overlap is read. `API_CONTRACTS.md` has the order.
10. **About this listing**: the page's one provenance panel (AECI-1666).

Under the shell sit the mailing list signup on white and the claim and correction drawer. A product with no integrations shows the zero-integration state in place of the list (AECI-1786). Every section is server rendered, so the cached HTML is the same for every visitor.

### 4.2.1 Tab URL strategy

> **Not built.** The product page is one page, and its sections are in-page anchors (§4.2). No tab route exists. The strategy below is kept for the record.

Product tabs use route segments, not query parameters. Each tab is its own indexable, linkable, server-rendered page.

**Rationale:**
- Direct linkability — sharing a specific tab's URL works
- SEO — each tab is a separate indexable page with its own content and meta tags
- Browser back/forward works intuitively between tabs
- SSR renders the active tab's content directly, no "tab 1 then JS replaces it"

**URL patterns:**

| Route | Tab |
|---|---|
| `/products/:slug` | Overview (default) |
| `/products/:slug/overview` | Overview (explicit, canonical alias of root) |
| `/products/:slug/integrations` | Integrations |
| `/products/:slug/reviews` | Reviews |
| `/products/:slug/details` | Details |

The canonical URL for the Overview tab is `/products/:slug` (no `/overview` suffix). The `/overview` variant 301-redirects to the canonical form to prevent duplicate-content issues.

**Per-tab caching:**

Each tab URL is cached independently at the edge with the same TTL as the main product page (1 hr edge / 5 min browser). Cache invalidation on product updates purges all four tab URLs.

**Per-tab meta tags:**

Each tab gets its own `<title>`, `<meta name="description">`, OpenGraph, and Schema.org JSON-LD. For example, the Reviews tab title includes review count and aggregate rating once available.

**Apply same pattern to vendor pages** if they get tabs in future stages. Currently the vendor page is single-view in Stage 1.

### 4.3 Vendor page (`/vendors/:slug`)

- Vendor header: name, logo, website
- Layout: `DetailLayout`'s band shell since AECI-1797 (`DESIGN.md` §4 "The vendor page on the band shell"): a Forest hero, a facts card on one Bone band, the products on white
- Company facts in the facts card: headquarters, founded year, size, ownership, parent, funding, each with its source (AECI-1310, `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.23)
- Open Government Licence attribution under the facts card, on every vendor, ruled 2026-11-04 (`apps/web/src/content/legal/README.md`)
- Description, the hero lede with no heading (ruled 2026-11-16)
- Products table — all products under this vendor as a column-aligned `<table>` (product · Overall · integrations), mirroring the integrations table on the product page. Overall, the rating column, collapses at `md` (matching the browse tables); each row's whole surface links to `/products/:slug`. Replaces the former card grid. Ordered A to Z by name, then id, and captioned "A to Z by name." (ruled 2026-11-16).
- Aggregate stats: total products, total integrations across portfolio, total reviews
- "Is this your company?" CTA → claim form modal

### 4.4 Integration page (`/integrations/:id`)

> **Superseded by Stage 1.5 (Integration Redesign).** The single-row `source → target` page below is replaced by the context-oriented **product-PAIR page** (`/products/:contextSlug/integrations/:otherSlug`), which consolidates every mechanism between two products and renders the claim data-flow section. `/integrations/:id` 301-redirects to the pair page. See `STAGE_1_5_SPEC.md` §7 (pair page) and §8 (claim rendering). The fields below remain the per-mechanism content the pair page surfaces.

- Source product → Target product header (both linked)
- Mechanism kind badge (native, iPaaS, marketplace-app, api, webhook, partner)
- Mechanism name (e.g. "Zapier connector", "Procore App")
- Direction (one-way / bidirectional)
- Description
- Links: listing URL, docs URL, mechanism URL
- Offered by (vendor) and Powered by (product) if applicable. **"Offered by" is the vendor
  that owns the integration** — the one a customer pays for it or gets it from — not the firm
  that wrote the code (AECI-1021, 2026-09-18; the label was "Built by" until then, and the
  `integrations.built_by_vendor_id` column keeps its original name). Two questions decide the
  value: (1) is the integration offered to anyone who needs it? A one-off build for a single
  customer is not a catalog row at all. (2) Who does the customer pay for it, or get it from?
  If a services firm built it for the endpoint vendor and the endpoint vendor deploys it, the
  endpoint vendor owns it; if customers pay the services firm, it is that firm's product and
  the row should also carry Powered by
- "Report an error" link

### 4.5 Category/Audience/Phase/Trade pages

Same layout pattern for all four (trades became the fourth facet in AECI-544 — see §5.5a):
- Header: name + description
- Filter sidebar: cross-filter by other taxonomies
- Product grid with sort options (alphabetical, most integrations, most reviewed)
- Pagination

**As built (AECI-657).** The grid slot leads with `aec-listing-toolbar` — the same sort control + cards/table toggle `/products` carries (a native `<select>` until 2026-10-26; since AECI-1486 the shared `aec-listing-sort-select` combobox `/search` also uses) — and defaults to the `ProductCardGrid` card view, with the table available at `?view=table`. Since **AECI-988** that default is only the *first-visit* default: the visitor's last explicit Cards/Table choice is remembered client-side (`profiles.listing_view_preference` when signed in, the `aeci_listing_view` cookie otherwise) and applied post-hydration when the URL carries no `?view=` — an explicit `?view=` always wins, and SSR never reads either store, so the edge cache stays visitor-neutral (`CACHE_STRATEGY.md` §6.1). All six product sort keys are offered, including the three named above; `integrations` ("Most integrations") was added by the same issue, having existed nowhere before it. AECI-190's redesign was scoped to `/products` and gave these pages only its upgraded table row, so between AECI-190 and AECI-657 they shipped a table with no sort control at all — `?sort=` worked by hand-typed URL the whole time, since `createPaginatedIndex` reads it off the URL, but nothing surfaced it.

**Retired (AECI-636 PR-B, 2026-09-22).** The "Most integrations" sort (`sort=integrations`) is gone from `/products` and all four taxonomy pages. Five product sort keys remain: `created`, `name`, `updated`, `rating`, `reviews`. A URL carrying `?sort=integrations` renders the default sort (Newest). The API maps that retired value to `created`, never a 400 (`API_CONTRACTS.md`).

### 4.6 Search results (`/search`)

- Algolia InstantSearch widgets:
  - Search box
  - Faceted filters: category, audience, phase, vendor, mechanism (for integrations)
  - Results split into tabs: Products / Vendors / Integrations
  - Sort options per tab
  - Infinite scroll with a "Load more" floor, the same footer `/products` uses (`connectInfiniteHits`;
    replaced a Previous/Next paginator on 2026-10-26, `DESIGN.md` "The Same-Behavior Rule")
  - "Load more" pressed while a search for a changed query, filter or sort is in flight waits for
    that search, then loads, so a page 2 never replaces the new state's page 1 (AECI-1906)
  - Sort options match `/products` exactly (Newest, Name, Recently updated, Highest rated, Most
    reviewed), with the same default, Newest. Vendors offer Name only. No Relevance option
    (ruled 2026-10-26, AECI-1486). Algolia replicas, `docs/SEARCH_RANKING.md` §5a. The sort
    control is the same component `/products` renders.
  - Filters, tab and sort live in the URL, so reload, Back and a shared link keep them. A filter,
    tab or sort change adds a history entry; typing does not. A filter or sort change keeps the
    scroll position on every listing page (2026-10-26).
  - Cards/table toggle, error message and "Clear filters" behave as on `/products` (2026-10-26).
    "Clear filters" clears both tabs. A filter applies only to its own tab: the products and
    vendors indexes are siblings, so a product category never filters the vendor results
- Empty state: "No results — try a broader search or browse by category"
- Open Government Licence attribution at the foot of the page, on every tab, ruled 2026-11-04 (AECI-1310, `apps/web/src/content/legal/README.md`)

### 4.7 Review submission (`/products/:slug/review`)

**Flow:**
1. User clicks "Submit a review" on product page
2. If not authenticated, redirect to `/auth/login?return=/products/:slug/review`
3. Magic link, or Microsoft, LinkedIn or Google OAuth
4. Returned to review form
5. Form fields:
   - Overall rating (1–5 stars, required)
   - Onboarding rating (1–5 stars, required) — split as per the dual-review model
   - Title (required, max 100 chars)
   - Body (required, min 50 / max 2000 chars)
   - Role at company (optional dropdown: practitioner, manager, IT, exec, other)
   - Your firm (optional free text, max 100 chars — AECI-284; powers the home credibility strip's distinct contributing-firms count, never shown on the public review, GDPR-cleared on account deletion)
   - Years using product (optional)
   - Would recommend (yes/no/maybe)
   - Beside the submit button, one line: "By submitting a review, you agree to our Review Guidelines and Terms of Service." Both names link to the documents and open in a new tab. There is no tick box (AECI-2330, ruling 77).
6. Submit → review saved with `status='pending'`
7. Confirmation: "Thanks — your review will appear once moderated" *(AECI-2434 dropped the "usually within 24 hours" promise. No page states a moderation time.)*

**Moderation queue:** admin reviews submission, approves/rejects. No public visibility until approved.

### 4.7a Review updates (AECI-1613, 2026-11-06)

A reviewer may add a dated update to one of their own published reviews, for example after the vendor fixed the problem the review describes. Counsel Q18 (AECI-1363) allows a vendor to invite one, if the original stays and the update is dated. The Review Guidelines say so under "Updating your review". Rulings 2026-11-06 by Chris: both ratings or neither, a decision email to the reviewer, its own admin queue, and a portal feed row for the vendor with no email.

- **Who and when.** Only the review's author, and only on an `approved` review. Any other review answers the same `404`. A banned reviewer gets `403 REVIEW_BANNED`, and a seat on a suspended vendor gets `403 VENDOR_SUSPENDED`, as on the review submit.
- **One pending update per review.** A second submit while one waits is `409 REVIEW_UPDATE_PENDING`. A partial unique index backs it. After a decision the reviewer may add another.
- **The body** is plain text, 50 to 2,000 characters after trim, the same bounds as a review body.
- **Ratings: both or neither.** An update may carry a new overall rating and a new onboarding rating, 1 to 5 each. One without the other is `400 VALIDATION_FAILED`, and a database CHECK enforces the pair.
- **Pre-moderated.** Every update starts `pending` and shows nowhere public until an admin approves it at `/admin/review-updates` (`ADMIN_PANEL_SPEC.md` §5.20). It is scored for toxicity like a review.
- **Statuses.** `pending`, `approved`, `rejected`, `removed`. Approve and reject act on `pending`. Remove acts on `approved` and is final for that row. Reject and remove need a reason, and the reviewer sees it.
- **The original never changes.** No update route writes the `reviews` row. The product page always renders the original card, unchanged, with each approved update after it and before any vendor reply, labelled "Update from the reviewer" with its own date.
- **The averages.** Each approved review counts at its effective rating: the ratings of its latest approved update that carries ratings, by `published_at DESC, id DESC`, else its own. A removed update stops counting, so the rating falls back to the next one. `review_count` does not move, because an update is not a review (`DATABASE_SCHEMA.md` §11.2). Approve and remove recompute the product's counts and purge `product:{slug}`. Reject does neither.
- **Notifications.** A receipt to the reviewer and an alert to `SUPPORT_EMAIL` on submit. A decision email on approve or reject, none on remove. One portal feed row per owning vendor on approve, and no vendor email (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.12, `docs/NOTIFICATIONS.md`).
- **Not a ranking input of its own.** An update reaches ranking only through the stored averages (`STAGE_2_PAID_TIERS_SPEC.md` §3.2 assertion 6).

Table `review_updates` (`DATABASE_SCHEMA.md` §7.4). Routes `API_CONTRACTS.md` §6.6, §6.8 and §6.10.

### 4.8 Claim & correction request modals

Both use the same form pattern, with different fields and Linear destinations:

**Claim request:**
- Vendor name (pre-filled)
- Your name
- Your work email
- Your role at the company *(superseded: the form asks for "Title" since AECI-1617, and AECI-1649 dropped the role field; `docs/VENDOR_PROGRAM_PAGE_SPEC.md` §15.2)*
- Phone (optional)
- Anything we should know (textarea)

**Correction request:**
- What's wrong? (textarea, required)
- What should it say? (textarea, required)
- Your email (required for follow-up)
- Source for correction (URL or description)

Both submit to a Cloudflare Worker endpoint, which posts to an n8n webhook, which creates a Linear issue with all fields pre-filled.

**Signed-in email prefill.** Both forms stay **public** — an anonymous visitor can submit either one, and neither endpoint requires auth. But when the visitor *does* have a session, the email field is **pre-filled** from it (`SessionStatus.email()`, the same JWT claim `GET /api/account` reports) so nobody retypes an address the site already knows. Two constraints on how:

- **Prefill, never lock.** The claim form asks for a *work* email, which may differ from the account's (a Google, Microsoft or LinkedIn sign-in on a personal address is normal), and that address is what §7.1 (docs/STAGE_1_PHASE_6_SPEC.md)'s `domain_match` compares against the target vendor's website. Forcing the account email would break that signal, so the field stays editable and a visitor edit always wins over a later-resolving probe.
- **Post-hydration only.** `SessionStatus.email()` is `null` during SSR and until the browser probe resolves, so the server-rendered HTML stays visitor-state-neutral and `/products|vendors/:slug/{claim,correction}` remains safe to edge-cache (§8).

---

## 5. Data Model

**The complete database schema lives in `DATABASE_SCHEMA.md`** — that document is the source of truth for all tables, columns, indexes, constraints, and the promotion pipeline that fills them.

The application database is **PostgreSQL on PlanetScale**, reached from the API Worker through its `HYPERDRIVE` binding via Drizzle over `pg` (ADR 0065). That is the Postgres flip branch, a draft pending AECI-2600. Production runs on Cloudflare D1 (ADR 0016) until cutover (2026-12-23, AECI-2639). Supabase is retained for **Auth only**. The catalog is curated upstream in the review app and pushed into the app database by the promote protocol; it is never edited here directly. Phase 2 of the build (see Section 16) delivered:

- The app schema (`apps/api/src/db/schema.ts`), applied by drizzle-kit migrations. On D1 at the time; on the flip branch it is `pg-core`, with one baseline in `apps/api/migrations-pg/`
- The first promote of curator-approved records into the app database
- The ongoing promotion pipeline (`docs/REVIEW_APP_PROMOTE_API.md`)

### 5.1 High-level domain map

The schema is organized into seven domains, all defined in `DATABASE_SCHEMA.md`:

| Domain | Tables |
|---|---|
| Core entities | `vendors`, `products`, `integrations` |
| Taxonomy | `taxonomy_categories`, `taxonomy_audiences`, `taxonomy_phases`, `taxonomy_trades` _(§5.5a — AECI-538 epic; shipped in AECI-540)_ |
| Joins | `product_categories`, `product_audiences`, `product_phases`, `product_trades` _(AECI-540)_, `product_vendors`, `product_extensions` |
| User and content | `profiles`, `reviews` |
| Operations and workflow | `vendor_requests`, `workflow_instances`, `workflow_transitions`, `audit_log` |
| Analytics and caching | `page_views`, `stats_cache` |
| Future-ready | `translations` |

### 5.2 Promotion from the review app

The **review app** (`aec-integrations-review`, on its own Cloudflare D1 since AECI-655) is the **curator workspace**. This app's **database is the production read store**. Curators flip `promotion_status` in the review app, which pushes the record one way into it via `POST /api/promote` — async, kick-off/poll/collect (ADR 0021). The payload, idempotency keys and integration rule are in `docs/REVIEW_APP_PROMOTE_API.md`; the data-migration history is `DATABASE_SCHEMA.md` §13.

### 5.3 Authorization — app-layer, no RLS

**App tables have no row-level security policies and no PostgREST**, so the API Worker's request guard (`requireAuth()` / `requireAdmin()` in `apps/api/src/lib/authz.ts`) is the **only** authorization layer for app tables (ADR 0016). Every read carries its own ownership/visibility filter and there is no database backstop if one is forgotten; the no-leakage authz-matrix specs are what hold the line. **`AUTH_AND_RLS.md` (Layer 1) is the source of truth** for who can read and write what, and `DATABASE_SCHEMA.md` §12 says the same. §16 Phase 1 and §26.7 restate it.

High-level intent, now Worker-enforced rather than policy-enforced:
- Public read on directory tables (products, vendors, integrations, taxonomy) and approved reviews
- Authenticated insert on reviews, with `reviewer_id` matching the auth UID
- Owners can update their own pending reviews
- Owners can add an update to their own approved review (`POST /api/account/reviews/:reviewId/updates`, §4.7a). The original review is never written. Owners read their own updates in every status on `GET /api/account/reviews`
- Admin-only access to moderation tables, audit log, workflow tables, page_views, vendor_requests. The one exception: a vendor reads its own audit rows through two scoped, allow-listed readers (§26.7)

### 5.4 GDPR compliance

**Account deletion flow:**
- User triggers delete from `/account`
- All reviews by that user have `reviewer_id` set to `null` (anonymized, content remains)
- `profiles` row deleted
- `auth.users` row deleted via Supabase Auth API
- Confirmation email sent via Resend

This satisfies right-to-erasure while preserving the directory's content integrity.

### 5.5 Taxonomy facets (Categories, Audiences, Phases, Trades)

The directory has **four independent taxonomy facets**. Each is a small, closed vocabulary with a stable `slug` (a permanent public URL), a display `name`, and a `display_order`. Tables and DDL: `DATABASE_SCHEMA.md` §5–§6. The vocabularies are **code-managed reference data** — `apps/api/seed/taxonomy.sql` (and `apps/api/seed/trades.sql`), applied to every environment via idempotent upserts. On the Postgres flip branch the migration runner (`db:migrate:pg`) applies them after the migrations (ADR `docs/adr/0008-taxonomy-reference-data.md`), **not** curated content promoted from the review app.

| Facet | Question it answers | Table | Browse route | Examples |
|---|---|---|---|---|
| **Category** | *What does this software do?* | `taxonomy_categories` | `/categories/:slug` | BIM Authoring, Estimating & Takeoff |
| **Audience** | *Who is this for?* | `taxonomy_audiences` | `/audiences/:slug` | Architecture, MEP Engineering, Project Manager, Estimator |
| **Phase** | *Which project-lifecycle stage?* | `taxonomy_phases` | `/phases/:slug` | Design, Pre-Construction, Closeout & Operations |
| **Trade** | *What work does the company sell?* | `taxonomy_trades` | `/trades/:slug` | Electrical, Roofing, Paving & Asphalt, Glazing & Curtain Wall |

**Every term ships a `description`, and it does two jobs.** It is the paragraph rendered under the heading on each browse page and, through `MetaService.setEntityMeta`, that page's meta description and `og:description`. It is also the tagging guidance: where two terms are adjacent, the description names the neighbour outright ("Clash detection and federation belong under BIM Coordination"). All five facets resolve **find-only** in promote (categories, audiences and phases since AECI-1048). A label that matches no stored term is skipped and reported in `skipped[]`, never created, so a mislabelled row cannot grow a near-duplicate term with a permanent public URL. A new term is a PR to `apps/api/seed/taxonomy.sql` plus the review app's copy. Category / audience / phase descriptions were backfilled on 2026-09-14, closing the ADR 0008 "Follow-ups" deferral that had seeded them `NULL`; the three columns stay nullable, but a new term is expected to carry copy (`apps/api/seed/taxonomy.sql` header). Since AECI-915 the vendor portal's product taxonomy picker renders each term's description beside it as its own column, so the string reaches whoever is tagging as well as whoever is reading (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.3).

A product carries any number of terms from each facet (the `product_categories` / `product_audiences` / `product_phases` / `product_trades` join tables). The aggregate vocabulary is exposed at `GET /api/taxonomy → { categories, audiences, phases, trades, total_products }` and per-term browse pages at `GET /api/{categories|audiences|phases|trades}/:slug`.

**Index-page ordering.** All four flat index pages (`/categories`, `/audiences`, `/phases`, `/trades`) are one component, `TaxonomyIndexPage`, carrying the shared listing sort control (`aec-listing-sort-select`, AECI-1795) whose **option set is per-facet**. The options are listed in this order:

| Option | Order | Offered on |
|---|---|---|
| **Project order** | The API's own `display_order ASC, name ASC`, with NULL `display_order` sorted LAST (`API_CONTRACTS.md` §3.2, AECI-925) | **`/phases` only**, where it is also the default |
| **Name (A–Z)** | `name` A–Z, collation pinned to `en` | All four; the default for the other three |
| **Products** | `product_count` DESC, then `name` | All four |

Until AECI-1795 these were pressed buttons labelled "Sequence", "A → Z" and "Products". Only the control and two labels changed. "Products" keeps its word while "Most products" waits on the owner (DESIGN.md). The orders and the defaults did not change.

`Project order` exists for `/phases` because that vocabulary genuinely *is* one (Concept & Planning → … → Closeout & Operations) and alphabetising it would destroy meaning the terms carry. The other three facets do **not** offer it: their `display_order` is an editorial convenience rather than something the reader needs, and a term grid answers "is my thing in here?", which A→Z answers better. For categories and trades, `display_order` still sets the API list order that the facet sidebar and the vendor facet editor render. The header's Browse menu and the home browse grids rank those facets by product count. Only phases follow `display_order` there. Audiences are the exception everywhere. Since AECI-1242 the facet sidebar (`GET /api/products/facets`) and the product page list them A to Z. Since AECI-1243 the flat and aggregate taxonomy endpoints (`GET /api/audiences`, `GET /api/taxonomy`) do too, so the vendor facet editor's Audiences tab reads A to Z. `GET /api/admin/catalog/coverage` orders audiences the same way. The audience `display_order` is disciplines then job titles and reads as unsorted in a list. The nav flyout and home grids rank audiences by product count.

**Products, not integrations, is the magnitude sort.** `integration_count` is a downstream consequence of the catalog rather than a measure of the term itself. It is not a tie-break either. A product-count tie falls straight to the name (AECI-2433, Chris's option B ruling of 2026-12-07). A term's integration count moves with which products carry the term, and only a paid plan can tag audiences, phases and trades, so a tie-break on it would let a Managed tag move a term. It is still *displayed* on each card (`API_CONTRACTS.md` §6.4).

The mode lives in `?sort=` so a shared link, reload, and Back restore it. SSR and hydration both use the selected mode, falling back to the facet's default for a missing or invalid value; the edge cache key includes `sort` (`CACHE_STRATEGY.md` §4a). The whole vocabulary is already resolved into `route.data`, so changing the order does not trigger a fetch. Collation is pinned rather than ambient so the server and client agree. Sorting reorders only what is already listed: on `/trades` the publication floor (§5.5a) is applied **before** the sort, so a sub-floor term cannot be promoted onto the page by any ordering.

**The Audience facet (AECI-121).** Audience answers "who is this for?" and deliberately holds **two kinds of term on one axis**:

- **Domains** — the professional discipline/department a product serves (Architecture, Civil Engineering, MEP Engineering, Construction Management, …). Originally 21 facet items; **27 since the discipline-coverage additions below**.
- **Personas** — cross-cutting job roles a domain axis cannot express (Project Manager, Project Engineer, Superintendent, Estimator, Scheduler, Foreman / Field Supervisor, Designer / Drafter, BIM Manager, BIM Coordinator).

**Discipline-coverage additions.** Six domain terms were added to close gaps against how AEC firms describe their own disciplines, taking the facet from 30 terms to **36**:

| Term | Slug | Gap it closes |
|---|---|---|
| Mechanical Engineering | `mechanical-engineering` | MEP Engineering is a single combined term; a mechanical engineer could not filter to their own discipline. |
| Electrical Engineering | `electrical-engineering` | Likewise. |
| Environmental Engineering | `environmental-engineering` | No environmental discipline existed on the facet at all. |
| Other Engineering | `other-engineering` | Catch-all for engineering disciplines outside the named set. |
| Planning | `planning` | Urban/site planning existed only as a *phase* (Concept & Planning), never as a discipline. |
| Sciences | `sciences` | Environmental / geotechnical / materials scientists had no term. |

Two consequences follow, and both are load-bearing:

1. **The names must match the review app exactly.** Audiences resolve **find-only** in the promote flow (since AECI-1048, like trades, §5.5a). A label matches a term by its slug or by `slugify` of its name, so a label that matches neither — "Mechanical Engineers" → `mechanical-engineers` — is skipped and reported in `skipped[]` rather than matching the seeded term. The review app's `Audiences` vocabulary must gain these six options under exactly these names.
2. **They start empty.** The seed writes `taxonomy_audiences` only, never the `product_*` joins (ADR 0008); tagging arrives through promote. The Audience facet has **no publication floor**, so until the review app tags products, each new term renders as a real but zero-count card on `/audiences`.

**Coverage note.** The remaining discipline labels an AEC firm might name are already present under the facet's discipline-noun convention rather than a plural-people one: *Architects* → **Architecture**, *Civil/Structural Engineers* → **Civil / Structural Engineering**, *Landscape Arch.* → **Landscape Architecture**, *Interior Designers* → **Interior Design**, *Surveyors* → **Surveying/Geomatics**, *Construction* → **Construction Management** + **General Contracting**, *Business/Accounting* → **Accounting & Finance** + **Business Development**, *Marketing* → **Marketing & Communications**. Renaming the facet to plural-people labels was **not** done: `slug` is permanent public-URL identity, so the names would desync from the URLs they already own.

A separate "Roles" facet was evaluated and **rejected**: ~55% of the proposed roles duplicated existing domains and others duplicated Categories, so a separate facet would have been a half-populated filter that confuses users and curators. Folding personas into a single "who is this for?" axis keeps one vocabulary to curate and no overlap to police.

**History & compatibility (Audience).** This facet was named **Discipline** through Phase 2 and was renamed to **Audience** in AECI-121 (tables `taxonomy_disciplines → taxonomy_audiences`, `product_disciplines → product_audiences`; the promote payload/response key `disciplines → audiences`). The 21 original slugs are unchanged, so existing URLs keep resolving via a permanent **301 redirect `/disciplines/:slug → /audiences/:slug`** (and `/disciplines → /audiences`); the `disciplines` slug namespace stays reserved. The review-app promote contract cuts over atomically — see `docs/REVIEW_APP_PROMOTE_API.md` and the cross-repo handoff in `docs/handoffs/AECI-121-review-app-audience-rename.md`.

### 5.5a The Trade facet (AECI-538 / AECI-539)

> **Status: contract accepted, implementation in flight.** The vocabulary itself lives in **`docs/TRADES_VOCABULARY.md`** — that document (not this section) is the source of truth for the term list, the aliases, and the tagging rule. This section defines the facet's *behaviour*, which is what the rest of the system builds against. Built alongside Stage 2 but **ships before it**: per ADR 0019 every non-REVIEW sub-issue branches from and merges to `main`.

**Why a fourth facet.** The first three answer *what the software does*, *who it is for*, and *when*. None answers **what work the buyer's company sells**. A paving sub, a glazier, and an electrical contractor all collapse into the single Audience term **Specialty Contracting**, so a paving contractor cannot ask AECi "what tools understand pavement?" Trade-first discovery is how contractors self-identify, it is low-competition long-tail SEO, and it is the most AEC-native dimension available to us.

**The tagging rule — this is the load-bearing constraint.** A product gets a trade tag **only when it has trade-specific value**: trade-specific features, cost databases, templates, takeoff logic, or integrations. **Horizontal platforms (Procore, Autodesk Build, Bluebeam) get no trade tags.** Trades are *sparse by design* — most of the catalog carries zero trade tags, and that is the correct outcome. A `/trades/:slug` page must answer "what understands MY work"; if it reads as a copy of the all-products list, the tagging is wrong. Full rule and the trade-page test: `TRADES_VOCABULARY.md` §1.1.

**Closed and find-only.** Categories / Audiences / Phases resolve find-only by slug then name too since AECI-1048 (`apps/api/src/routes/promote.ts`, `resolveTaxonomy`). What stays trade-only is the alias pass: the promote `trades` key resolves **find-only** against the canonical slug/name/alias set, following the Stage 1.5 `data_object` model. An unmatched term is **rejected and reported**, never auto-created: a curator minting `paving-contractors` alongside `paving-asphalt` would split a trade page's products across two URLs and destroy the SEO asset the facet exists to build. `slug` is immutable identity; `name` / `description` / `aliases` are editable metadata. Governance: `TRADES_VOCABULARY.md` §3.

**Publication gating.** A trade is **published** when at least `TRADE_PUBLISH_MIN_PRODUCTS = 1` promoted products carry it — i.e. as soon as the tag is true of anything (launch-tunable; lowered from 3 on 2026-08-14 after the AECI-547 backfill; exported from `packages/shared` with the `isPublishedTrade` helper). Unpublished terms are hidden from the `/trades` index grid, the header Browse menu's Trades column, the home browse block's trade row (AECI-1573), the sitemap, and the IndexNow/Google submit set (§20.2), and their page renders `noindex`; the URL still resolves, so crossing the floor needs no redirect. Two deliberate exemptions: the **facet sidebar** (AECI-544), whose counts are disjunctive and scoped to the active filters — so a published trade's count legitimately drops below the floor under a filter, gating there would hide published terms, and the sidebar is a control surface rather than indexable content; and the **`/trades` index page itself** (AECI-546), which is always listed in the sitemap and always indexable, because the floor gates thin *term* pages, not the navigational page a crawler needs in order to discover a term as it crosses. The API is **not** gated — `product_count` travels on every term and each surface applies the floor. Full matrix, the `noindex`-vs-`noindex,follow` note, and both rationales: `TRADES_VOCABULARY.md` §6.

**Surface inventory** (the epic's build order — see AECI-538):

| Surface | Contract | Sub-issue |
|---|---|---|
| `taxonomy_trades` + `product_trades` in the app database, seeded from `apps/api/seed/trades.sql` | ADR 0008 reference-data pattern; UUIDv5-by-slug, idempotent upsert, never deletes | AECI-540 |
| `GET /api/taxonomy` gains `trades`; new `GET /api/trades` + `GET /api/trades/:slug`; `trade_id` multi-select listing param (AECI-223 comma-separated-UUID semantics) | `API_CONTRACTS.md`; shapes mirror the existing three facets | AECI-541 |
| Promote contract gains an optional `trades` key (find-only) | `REVIEW_APP_PROMOTE_API.md` — cross-repo | AECI-542 (+ REVIEW: AECI-543) |
| `/trades` + `/trades/:slug` browse pages, facet-sidebar dimension, product-detail chips | §3.1; mirrors `/phases` | AECI-544 |
| Algolia `trades` facet + one-time full product reindex | `SEARCH_RANKING.md` §7.2 faceting; lockstep edit across the record schema, index settings, transform, and reindex | AECI-545 |
| Sitemap entries + the `noindex` half of the publication gate + gated trade URLs in the indexing pings | §20.1, §20.2 | AECI-546 |
| Catalog backfill + re-promote so trades reach search records | Cross-repo | REVIEW: AECI-547 |

**The Audience seam is documented, not resolved.** The Audience facet does **not** change — `specialty-contracting` stays. Audience `specialty-contracting` is a statement about *the software's positioning*; Trade `electrical` is a statement about *the work*. A product may carry both, one, or neither. The near-duplicate pairs a curator must keep apart (`hvac-mechanical` vs. `mep-engineering`, `structural-steel` vs. `structural-engineering`, `solar-renewables` vs. `energy-sustainability`) are tabulated in `TRADES_VOCABULARY.md` §7. Terms that fail that distinguishability test are excluded from the vocabulary (§5.2 there) — the same discipline that got the proposed "Roles" facet rejected in AECI-121.

**Explicitly out of scope** (follow-ups; do not scope-creep): a **market-sector** axis (healthcare, roads & highways, data centers); an **outcome/JTBD** editorial layer; **vendor attestation** of trade tags (Stage 2 vendor portal); per-trade `usefulness` narrative groups (the promote `usefulness` object stays audiences + phases only); a "general platforms contractors in this trade also use" band on trade pages; any Audience-facet restructure.

---

## 6. API Endpoints

Cloudflare Worker at `apps/api/`, exposed via service binding to the SSR worker. Not publicly accessible.

**Endpoint contracts, request/response shapes, error codes, and validation rules are defined in `API_CONTRACTS.md`.** That document is the source of truth for API behavior. This section gives the high-level inventory; consult `API_CONTRACTS.md` for implementation detail.

**Approach summary** (see `API_CONTRACTS.md` §2 for full rationale):
- Shared TypeScript types in `packages/shared/`
- Zod schemas at API boundaries for runtime validation
- Structured error responses with stable error codes (see `API_CONTRACTS.md` §4)
- No OpenAPI spec — overkill for a single-consumer internal API

### 6.1 Endpoint inventory

**Public read (cacheable):**
- `GET /api/products` — list products with filters
- `GET /api/products/:slug` — product detail
- `GET /api/products/:slug/reviews` — approved reviews for product
- `GET /api/vendors`, `GET /api/vendors/:slug`
- `GET /api/integrations/:id` _(Stage 1.5 adds the pair-page + claims read paths — `STAGE_1_5_SPEC.md` §6, §8; shapes in `API_CONTRACTS.md`)_
  - _Retired 2026-12-07 (AECI-2394, Chris's ruling): the unfiltered list `GET /api/integrations`. It read the whole catalog on every call and had no first-party caller. The bare path now returns the `/api/*` catch-all `404 NOT_FOUND` (`API_CONTRACTS.md` §6.3)._
- `GET /api/categories`, `/api/audiences`, `/api/phases` (+ each `/:slug`), and the aggregate `GET /api/taxonomy`
- `GET /api/trades`, `GET /api/trades/:slug` _(§5.5a — AECI-538 epic; shipped in AECI-541). Ungated: every term travels with its `product_count`, sub-`TRADE_PUBLISH_MIN_PRODUCTS` terms included, and each surface applies the floor._
- `GET /api/stats/home`

**Authenticated write:**
- `POST /api/reviews` — submit a review
- `DELETE /api/account` — delete own account

**Public write:**
- `POST /api/requests/claim`
- `POST /api/requests/correction`
- `POST /api/track/pageview`

**Admin (role-restricted by the Worker guard — `requireAdmin()`, §5.3):**
- `GET /api/admin/reviews` — pending reviews queue
- `PATCH /api/admin/reviews/:id` — approve or reject
- `GET /api/admin/requests` — vendor requests queue

**Webhooks:**
- `POST /api/webhooks/linear` — Linear issue state changes (HMAC-verified)

### 6.2 Internal consumption pattern

The SSR Worker calls these endpoints via Cloudflare service binding:

```typescript
import type { GetProductResponse } from '@aeci/shared/api/products';

const apiResponse = await env.API.fetch(
  new Request('https://api/products/procore')
);
const product: GetProductResponse = await apiResponse.json();
```

Type safety end-to-end via the shared package. No code generation needed.

---

## 7. Search — Algolia

### 7.1 Indexes

Three indexes, each denormalized for zero-join search:

**`products` index** — record shape:
```json
{
  "objectID": "rec...",
  "name": "Procore",
  "slug": "procore",
  "description": "...",
  "vendor_name": "Procore Technologies",
  "vendor_slug": "procore-technologies",
  "categories": ["Project Management", "Document Control"],
  "audiences": ["Construction Management"],
  "phases": ["Construction", "Closeout"],
  "trades": ["Roofing"],
  "trade_aliases": ["Roofer", "Re-Roofing"],
  "integration_count": 342,
  "review_count": 0,
  "rating_overall_avg": null,
  "logo_url": "https://cdn.brandfetch.io/...",
  "product_role": "application"
}
```

`product_role` (`application` / `connector` / `hybrid`, AECI-1086) is display only: the search card shows the `RoleBadge` chip from it. It is never searched, faceted or ranked. `SEARCH_RANKING.md` §3.1. The shape above is abridged. The sort keys and `listing_tier` are documented in that section too.

`trades` is the fourth taxonomy facet (§5.5a, AECI-545) and behaves exactly like the other three: term **names**, searchable and faceted. `trade_aliases` is different — it flattens `taxonomy_trades.aliases` so colloquial queries ("blacktop", "glazier") reach the right products, and it is **searchable only: never faceted, never displayed**. Both are sparse by design (most products carry `[]`). Full rationale: `SEARCH_RANKING.md` §3.1.

**`vendors` index** — record shape:
```json
{
  "objectID": "rec...",
  "company_name": "Procore Technologies",
  "slug": "procore-technologies",
  "description": "...",
  "headquarters": "Carpinteria, CA",
  "founded_year": 2003,
  "product_count": 8,
  "integration_count": 412,
  "logo_url": "https://cdn.brandfetch.io/..."
}
```

> Stage 2 adds a display-only `verified` boolean to this record for the search-card
> verified-vendor badge (AECI-529) — not a searchable/facet/ranking field. See
> `STAGE_2_VENDOR_PORTAL_SPEC.md` §8.2 and `SEARCH_RANKING.md` §3.2/§6.

**`integrations` index** — record shape:
```json
{
  "objectID": "rec...",
  "source_product_name": "Procore",
  "source_product_slug": "procore",
  "target_product_name": "Autodesk Construction Cloud",
  "target_product_slug": "autodesk-construction-cloud",
  "mechanism_kind": "native",
  "mechanism_name": "Procore App",
  "direction": "bidirectional",
  "description": "..."
}
```

### 7.2 Faceting

- `products`: categories, audiences, phases, trades, vendor_name, integration_count (range buckets: 0, 1–10, 11–50, 51+), connector_kind (AECI-1662: "Connector type", two options, "Integration platform" and "Sync Service"; the same group on `/products` and the browse pages through `?connector_kind=`, `SEARCH_RANKING.md` §3.1)
  *(`has_api_docs` was faceted here until AECI-534, 2026-11-09. Current list: `SEARCH_RANKING.md` §3.1.)*
  (`trade_aliases` is deliberately **not** faceted — see §7.1)
- `vendors`: founded_year (range), product_count (range), integration_count (range buckets)
  (`headquarters` is still faceted in the index, but `/search` shows no filter for it since
  2026-10-24. The values are free text, so one city appeared under several spellings. Restore
  the filter once headquarters is normalized upstream.)
- `integrations`: mechanism_kind, direction, source_product_name, target_product_name

**Multi-select semantics (AECI-223).** The four taxonomy facets (categories, audiences, phases, trades) are **multi-select**: **OR within a dimension, AND across dimensions** — e.g. *(category A OR B) AND (audience X)*. This holds for both faceting surfaces: the Algolia `/search` refinement lists (natively multi-select), and the **API-backed listing sidebar** on `/products` and the taxonomy browse pages (`aec-facet-sidebar`, originally single-select). On the API path each dimension takes a **comma-separated UUID list** in its existing `{kind}_id` param (`category_id` / `audience_id` / `phase_id` / `trade_id`), matched as `{ some: { <fk>: { in: ids } } }`; the param names are unchanged so a single id (a detail-page chip link, the browse-page facet sidebar's locked `{kind}_id`) is just a one-element list. **The page URL carries slugs, not UUIDs (AECI-2572).** The sidebar writes a comma-separated **term slug list** in a `{kind}` param (`?category=bim,mep`, `?audience=`, `?phase=`, `?trade=`), and the listing passes it to the API under the same name, so a shared link says what it filters by. An old link with a `{kind}_id` param gets a permanent redirect to the slug form (`docs/CACHE_STRATEGY.md` §4a). A slug that names no term matches nothing. The browse page's product **grid** locks its own dimension by slug instead (`{kind}_slug`, AECI-1508), so SSR fetches it in parallel with the term (`API_CONTRACTS.md` §6.1). Disjunctive facet counts still exclude a dimension's *own* selections from its own term counts. The sidebar emits the slugs **sorted** so click order never forks the edge cache key or breaks SSR↔client hydration parity — see `docs/CACHE_STRATEGY.md` §4a "Value-level normalization for multi-select facets". (This supersedes the prior single-select behavior documented only in code; the original constraint was that the API took one id per dimension.)

### 7.3 Ranking

Default Algolia ranking (typo, geo, words, filters, proximity, attribute, exact, custom) with custom signals layered on top.

**Stage 1 starting point** *(superseded for `products` and `vendors` by AECI-636 PR-B, 2026-09-22. They now rank on `listing_tier`. The current values are in `SEARCH_RANKING.md` §3.)*:
- `products`: `integration_count` desc, `review_count` desc
- `vendors`: `integration_count` desc, `product_count` desc
- `integrations`: `mechanism_kind` priority (native > marketplace-app > iPaaS > api > webhook > partner)

**Full ranking specification, tuning rules, tie-breakers, and feedback loops are maintained in `SEARCH_RANKING.md`.** Search quality is a continuous concern post-launch — that document captures the evolving model.

### 7.4 Sync strategy

- **Initial bulk import**: a one-off `apps/api` CLI (AECI-138) that reuses the AECI-137 Drizzle/D1 transform (`apps/api/src/lib/algolia-transforms.ts`) to read **promoted** rows from D1 (via `wrangler d1 execute --remote`), transforms to the §7.1 Algolia record shapes, applies the §7.2/§7.3 settings, and batch-uploads via `saveObjects` (upsert by `objectID`). Accepts a `--locale` param (§7.6, default `en-US`) and `--dry-run`.
- **Ongoing sync**: scheduled Cloudflare Worker at 08:00 UTC (= 03:00 EST, our US-East launch base; UTC is DST-unaware so 04:00 EDT in summer) daily reads database changes since the last watermark in `stats_cache`, pushes incremental updates to Algolia
- **Write-through on promote**: the promote post-commit hooks upsert the affected records directly, so a promoted change reaches Algolia without waiting for the daily pass (ADR 0021)

### 7.5 InstantSearch integration

> **Integrations hidden from `/search` (product decision, 2026-06-11):** `/search` currently surfaces
> only **Products** and **Vendors** tabs. The `{prefix}_integrations` Algolia index is still built and
> maintained by the API sync; the search page simply does not query or display it for now. Re-enable by
> restoring the Integrations tab in `apps/web/src/app/search/search-page.ts` and re-wiring the
> integrations index in `search-controller.ts`. (Header autocomplete already excludes integrations.)
>
> **Stage 1.5 follow-through:** per-pair Algolia records are **deferred to Stage 2** (the integrations
> tab stays hidden); the future `{prefix}_pairs` record shape is recorded in `SEARCH_RANKING.md` §3.4
> as part of the §9 follow-through (AECI-298). The still-built per-integration records and internal links
> must resolve to the pair page — either directly (the `/integrations` + `/search` cards emit the canonical
> pair URL, AECI-298) or through the `/integrations/:id` → pair-page 301 — never a dead route.
> See `STAGE_1_5_SPEC.md` §9.

> **Deviation (AECI-142 / Phase 3.9 — see `docs/adr/0014-instantsearch-js-over-angular-instantsearch.md`):**
> `angular-instantsearch` (below) is **not used**. It caps its peer dep at `@angular/core <16`,
> is deprecated, and is `NgModule`/zone-based — unusable on this Angular 22 zoneless/SSR stack.
> `/search` instead uses **`instantsearch.js` + connectors**, rendered with Angular templates and
> mapped into **signals** (Algolia's recommended modern-Angular path), SSR-safe via a dynamic
> `import()` run only in `afterNextRender`. The `ais-*` widget vocabulary below is therefore
> illustrative, not literal; the per-tab sort dropdown is deferred (needs Algolia replicas). All
> other §4.6/§7.5 acceptance criteria (browser-side search-only key, facets, entity tabs, branded
> hit cards, empty state, noindex, non-cacheable, axe-AA) are met. ADR 0014 has the
> full rationale.

- Use `angular-instantsearch` v4+
- Standard widgets: `ais-instant-search`, `ais-search-box`, `ais-hits`, `ais-refinement-list`, `ais-range-input`, `ais-pagination`, `ais-stats`
- Custom hit components per index for branded result cards
- Search-as-you-type with debounce on home page autocomplete
- Full search experience on `/search` route with all facets

### 7.6 Per-locale indexes (multi-language readiness)

At launch, single index per entity type. When additional locales are added, parallel indexes are created (`products_es`, `products_fr`, etc.) and InstantSearch config selects based on active locale. Initial bulk sync script accepts a `locale` parameter to enable this without rewrites.

---

## 7a. Multi-Language Readiness (i18n)

The site launches in `en-US` only, but every layer is built to support additional locales without rework.

### 7a.1 UI strings

- `@angular/localize` configured from day one
- Every user-facing string wrapped in `i18n` attributes or `$localize` tagged templates
- Zero hardcoded English in templates
- Translation files extracted via `ng extract-i18n` to XLIFF or JSON
- New locales added by dropping a translated file into the build pipeline — no code changes

### 7a.2 Database content

- `translations` table (defined in Section 5.1) stores translated content per entity, locale, and field
- Empty at launch; schema is in place
- Read pattern: fetch entity by ID, then `SELECT field, value FROM translations WHERE entity_type=? AND entity_id=? AND locale=?` with **per-field fallback** to the canonical `en-US` value on the entity row — a missing row in `translations` for a given field falls back to canonical, *not* to a blank
- All entities that store user-facing strings have implicit `en-US` content in their primary columns
- The merge runs in two places in production-shaped flow: once on the Worker side (list/aggregate responses) and once in SSR (individual entity render). Both implementations must apply the same per-field fallback rule. The merge pattern is validated in the frozen probe `spikes/stack-test/src/server.ts:119-136` and `spikes/stack-test/src/app/data.service.server.ts:33-50` (no live equivalent yet — translations are en-US-only at launch); the probe uses Cloudflare KV as the overlay store, **Stage 1 production reads from the `translations` table in the app database (via Drizzle) — KV is not the production substrate for translations**

### 7a.3 URL strategy

- Default locale (`en-US`): no prefix — `aecintegrations.com/products/procore`
- Additional locales: subdirectory prefix — `aecintegrations.com/es/products/procore`
- Angular routing configured to support locale prefix from day one
- `hreflang` tags auto-generated in `<head>` once multiple locales exist
- Sitemap includes localized URLs per page

**URL prefix is the cache key for locale.** The edge cache segments naturally by URL prefix (`/products/...` for `en-US`, `/es/products/...` for `es-ES`). `Vary: Accept-Language` is permitted on cached responses (it advertises the dimension to well-behaved proxies; Cloudflare's edge cache key isn't affected since the URL prefix already segments the cache). Any other `Vary` value (`Cookie`, `User-Agent`, etc.) is still forbidden — those fragment the edge cache without a corresponding tag advantage. See `docs/CACHE_STRATEGY.md` §7 for the full SEO header set. Validated in the frozen probe `spikes/stack-test` scenarios T8–T9.

### 7a.3a Build artifact for multi-locale

Angular's per-locale build emits a single `server.mjs` Worker entry that dispatches by URL prefix at request time. The `i18n.locales` block in `angular.json` plus `"localize": true` on the build option is the entire configuration — no per-locale deploy, no separate Worker. The SSR Worker's `LOCALES` constant (see `apps/web/src/server-runtime.ts:77-98` — `LOCALES` + `stripLocalePrefix`) must stay in sync with `angular.json` `i18n.locales`; adding a locale requires updating both.

### 7a.4 Formatting

- Use Angular's built-in `DatePipe`, `DecimalPipe`, `CurrencyPipe` with locale parameters
- Never hardcode date formats, number separators, or currency symbols
- Locale-aware sort order on listing pages

### 7a.5 Reviews

- `reviews.locale` field captures the language the review was written in
- Reviews display in their original language with a "Show in {user locale}" button (deferred to Stage 3+ using Cloud Translation API)
- No auto-translation at launch — preserves authenticity

### 7a.6 Analytics and search

- Every PostHog event and every forwarded Worker log includes a `locale` dimension (`locale` is part of the shared tag vocabulary on all pipes)
- Algolia per-locale indexes (Section 7.6)

---

## 8. Authentication

### 8.1 Flow

1. User clicks "Submit a review" on a product page (or any auth-gated CTA)
2. If not authenticated, redirect to `/auth/login?return=<original-path>`
3. Login page offers four options, in this order:
   - **Microsoft, LinkedIn and Google OAuth**: standard Supabase OAuth flow (provider ids `azure`, `linkedin_oidc` and `google`). No provider token is read or stored.
   - **Magic link**: enter email → Supabase sends link → user clicks → returns to `/auth/callback?return=<path>`

   A Microsoft or LinkedIn sign-in proves control of an email address. It does not verify who the person is or where they work (AECI-2251, AECI-2252; `AUTH_AND_RLS.md` §3.1c).
4. On successful auth:
   - Check if `profiles` row exists; if not, create one with `role='reviewer'`
   - Redirect to original return path
5. Session token stored in HTTP-only cookie (Supabase default)

### 8.2 Admin role

- `profiles` lives in the **app database**, keyed to the Supabase Auth user id. Grant admin by setting `profiles.role = 'admin'` on that row: a SQL update against the target environment's database, or `apps/api/scripts/grant-local-admin.ts` locally. The procedure is `AUTH_AND_RLS.md` §3.3
- Admin routes check `profiles.role === 'admin'` in the **API Worker request guard** — `requireAdmin()` in `apps/api/src/lib/authz.ts`. There is no RLS behind it (§5.3)
- No admin UI for granting admin in Stage 1 — manual SQL only

### 8.3 Stage 2 readiness

Schema already supports `vendor_admin` role and `vendor_id` foreign key. Stage 2 vendor portal layers on top without migration.

---

## 9. Caching Strategy

### 9.1 SSR output caching at Cloudflare edge

**Superseded (implementation) by `docs/CACHE_STRATEGY.md`.** The original hand-rolled pipeline this section described — the SSR Worker doing an explicit `caches.default.match()` / `.put()` against a hand-normalized `Request` key — was retired by the AECI-314 **Workers Cache migration** (ADR 0020). The SSR Worker now sits behind **native Cloudflare Workers Cache**: the platform stores and serves each response from its `Cache-Control` (a HIT skips the `Renderer` render; the uncached gateway still runs), key normalization runs in a two-entrypoint gateway (`cacheKeyFor()` → `cf.cacheKey` on the cached `Renderer` entrypoint), and there is no `caches.default` match/put. See `CACHE_STRATEGY.md` §4a (key normalization) and §5 (invalidation) for the current model, and `apps/web/src/server-runtime.ts` for the gateway/`Renderer` split.

The two non-obvious rules below — **§9.1a** (visitor-state-neutral HTML) and **§9.1b** (the pinned-404 trap) — **remain authoritative** and carry over unchanged to native Workers Cache.

### 9.1a Cached SSR routes must render visitor-state-neutral HTML

Edge cache is keyed by URL. If SSR reads a per-visitor request cookie and bakes it into the rendered HTML (e.g., `<html data-theme="…">`), the first visitor primes the cache for everyone — their personalized render is served to every subsequent visitor.

**Rule:** for any cacheable route, the Worker must strip visitor-state cookies before forwarding the request to the Angular SSR handler; the client reconciles any such state post-hydration and repaints. Server-rendered HTML is neutral by design. The strip list (`VISITOR_STATE_COOKIES`) is **empty as of AECI-226** — `theme`, its original and only entry, was removed with the dark theme — but the mechanism is retained as general cache-pollution infrastructure for future visitor-state cookies.

This is not solvable with `Vary: Cookie` — see §7a.3 (and §9.3 below).

### 9.1b "Pinned 404" trap

If a Worker returns HTTP 200 with a "not found" body and a normal TTL for a missing entity, the edge caches that body for the full TTL. When the entity is subsequently created, visitors continue to see the stale "not found" page until TTL expiry or manual purge.

**Rule:** 404 / not-found responses must return **HTTP 404** with a short TTL (≤60s), not 200. The TTL is short enough that newly-created entities become visible quickly without a purge call; the status code allows downstream tooling (sitemaps, monitoring) to distinguish real misses.

The stack-test probe returned 200 for KV-miss with a 5-minute TTL — a gap it documented at `spikes/stack-test/README.md:215-217`. `apps/web/` closes it: 404s carry HTTP 404 and a ≤60s edge TTL via the `NOT_FOUND_TTL` constant in `apps/web/src/server-runtime.ts` (§9.1b).

**A failed render is not a miss (AECI-2254).** When an SSR resolver's API call fails, the Worker answers 503 with `Retry-After` and `private, no-store`, never a 404. A 5xx writes nothing to the edge. `docs/CACHE_STRATEGY.md` §4 has the mechanism.

### 9.2 TTLs

**Superseded.** See `docs/CACHE_STRATEGY.md` §4 for current TTLs per route class. The Phase 2 Spec tightened these values (detail pages dropped from 1 hr to 15 min edge; browser `max-age` went to 0 across the board). The entries previously in this section are historical.

### 9.3 Cache invalidation

**Superseded by `docs/CACHE_STRATEGY.md`.** From Phase 2 onward, invalidation is tag-based: Cloudflare made `Cache-Tag` and purge-by-tag available on all plans in April 2025, so AECi sets a `Cache-Tag` header on every cacheable SSR response and invalidates via a single `POST /admin/purge` endpoint. The URL-invalidation map and `invalidateForEntity()` helper previously described in this section are no longer the strategy.

For tag vocabulary, TTLs, composition rules, the purge endpoint shape, and the SEO header set (which now permits `Vary: Accept-Language` because URL-prefix locale dispatch already segments the cache), see `docs/CACHE_STRATEGY.md`. The implementation lands in [AECI-56](https://linear.app/aec-integrations/issue/AECI-56) (Phase 2.10). The visitor-state-neutral rule (§9.1a) and the pinned-404 trap (§9.1b) above remain authoritative.

**Cloudflare API token scoping.** **Superseded — see `docs/CACHE_STRATEGY.md` §5.** The purge endpoint no longer presents any Cloudflare API token: `POST /admin/purge` invalidates in-process via native `ctx.cache.purge()` (WC-6 / AECI-320), and cross-Worker purge (promote / moderation / the tier-copy workflow) goes through the `aeci-cache-purge-{env}` Cloudflare Queue (WC-5/7). The old `Zone.Cache Purge` token `CF_PURGE_API_TOKEN` was retired in WC-10 ([AECI-324](https://linear.app/aec-integrations/issue/AECI-324)); `CF_ZONE_ID` is kept solely for the AECI-262 WAF firewall-event poll. Should a narrow-scoped Cloudflare token ever be reintroduced, reviewers should reject any change that broadens it beyond the minimal scope it needs.

### 9.4 API response caching

Worker API responses use `Cache-Control` and Cloudflare KV for hot paths. Data access lives in the private API Worker, which reads the app database via Drizzle over its `HYPERDRIVE` binding (ADR 0065, draft; D1 over `DB` until cutover); the SSR Worker reaches it over the `env.API` service binding (its same-origin `/api/*` passthrough is the sanctioned browser read path).

---

## 10. Stats Pipeline

A daily stats job on the **existing** scheduled API Worker (`apps/api/src/scheduled.ts` — the AECI-139 cron→queue→consumer, ADR 0013), added as a **third cron trigger** (recommended `0 7 * * *` UTC) alongside the Algolia incremental sync (`0 8 * * *`) and drift reconciliation (`0 9 * * *`). It is **not** a separate Worker, and supersedes the stale "02:00 UTC". The `stats_cache` and `page_views` tables already exist (baseline migration `20260515024116`); Phase 4 wires reads/writes, not new tables.

**Computes and writes to `stats_cache`:**
- `home.total_integrations` — count from integrations table
- `home.integrations_added_30d` — count where `created_at >= now() - 30 days` (the credibility row's "+{n} in the last 30 days" note, AECI-1573)
- `home.total_products` — count from products table (credibility strip, AECI-271)
- `home.total_vendors` — count from vendors table (credibility strip, AECI-271)
- `home.total_reviews` — count of **approved** reviews (credibility strip, AECI-271)
- `home.total_contributing_firms` — distinct count of `reviewer_firm` (normalized `lower(trim(...))`, non-blank) among **approved** reviews (credibility strip, AECI-284)
- `home.most_integrated_product` — product with highest integration count, excluding `product_role = 'connector'` because a connector's count includes the pairs it powers (AECI-1087; still computed; not rendered since the stats cards were deleted, AECI-1554)
- `home.most_active_category` — category with highest aggregate integration count (still computed; not rendered since AECI-1554)
- `home.recent_integrations`: retired by AECI-1238. It was the 6 newest integrations (AECI-1559), unrendered since AECI-1573, and it carried a `mechanism_name` AECi can hide (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.7). The stats job deletes its row.
- `home.trending_products` — top 5 by page_views in last 7 days, each clearing a **min-views floor** (`TRENDING_MIN_VIEWS`, currently 3 — AECI-280) so 1–2-view noise is never called "trending" (joined with PostHog if available, else page_views table). Computed, not rendered on the home (AECI-1573).
- `home.popular_products`: top 5 by page views in the last 30 days, the hero's "Most viewed" row (AECI-1572). The trending query with a 30-day window and its own population (AECI-1586, ruled 2026-11-03). A view counts when `page_view_classifications` holds a row for it at the current `TRAFFIC_CLASSIFIER_VERSION` in class `browser_with_human_evidence` or `unresolved`. `suspected_automation` and `identified_automation` views do not count. The write-time `HUMAN` flag is not used, because it admits suspected automation and every crawler the UA and ASN rules miss. `unresolved` is in so the floor stays reachable. Dropping it is a later decision. `NOT_INTERNAL` still applies, a pair-page view counts for both products (AECI-929), the same `TRENDING_MIN_VIEWS` floor, ties by product id. The classifier runs at 00:45 UTC for the previous day, so a view counts from the next day. On a 30-day window that one-day lag is harmless. A classifier version bump is not: no day in the window has a row at the new version, so the key falls to `[]` at the next recompute and refills one day at a time, unless the window is backfilled with the bump (`docs/runbooks/alerts.md`, "Backfill traffic classifications"). Optional in `HomeStatsResponse` so a payload from before the key existed still parses.
- `home.recently_added_products` — last 10 products with `created_at` in last 30 days. Computed, not rendered on the home.
- `category_counts` — product count per category
- `audience_counts` — product count per audience
- `phase_counts` — product count per phase

**Phase 4 reconciliation (2026-06-10):**
- `category_counts` / `audience_counts` / `phase_counts` are **optional/deferred** — the live taxonomy endpoints (`GET /api/taxonomy`, `/api/categories`, …) already return `product_count`, so the home browse block reads those directly rather than this cache.
- `home.trending_products` is computed from the `page_views` table **only** in Stage 1 (PostHog is not wired until Phase 7). Since AECI-1297 the SSR Worker's gateway writes every arrival, on an edge-cache hit and a miss alike, and the client beacon counts in-app navigations only (§14.2).
- **Trending min-views floor (AECI-280 / Phase 8.2):** a product must clear `TRENDING_MIN_VIEWS` (currently **3**; `apps/api/src/lib/home-stats.ts`) page-views in the 7-day window to be called "trending" (30-day window for "popular") — otherwise it is dropped, and when nothing clears the floor the key holds `[]`. An empty `popular_products` switches the hero's "Most viewed" row to its "Largest categories" fallback (§4.1). This is the **only** quality guard on trending, because the Cloudflare **Pro** plan provides no bot score (`request.cf.botManagement` is Enterprise-only, so the ingest-time `PAGE_VIEWS_MIN_BOT_SCORE` filter is inert in prod — `cf_bot_score` is null on every row). The floor is a documented launch tunable (`POST_LAUNCH_MONITORING.md` §3). The 7-day window + top-5 were validated against the 2026-07-12 prod traffic pull (646 product-page views across 124 products; top-5 at 17/17/17/12/12) and left unchanged; a ~30-day re-evaluation and the PostHog join are deferred to the AECI-280 follow-up.

Page reads from `stats_cache` via API endpoint `/api/stats/home`. No live aggregation on page load.

**Write path beyond the daily cron (AECI-305):** the cron is no longer the only writer. A successful `POST /api/promote` also triggers a recompute of these `home.*` keys (via the same `runHomeStats` core), followed by a purge of the home page's `index:home` `Cache-Tag`. The credibility row and the "Most viewed" row then reflect a promotion within about a minute, rather than lagging up to a day until the next cron run. Since AECI-1509 the refresh is debounced: each promote sends one `STATS_QUEUE` message with a 60 s delay, and the consumer recomputes only when no run has started since that message's `enqueuedAt` (`stats_cache['home_stats_refreshed_at']` holds the last run's start). A burst shorter than a minute therefore costs one recompute, a longer one about one a minute, and the last lands at most about 60 s after the burst's last promote (`apps/api/src/lib/home-stats-refresh.ts`). Since AECI-2379 that refresh reads no `page_views`: a catalog write cannot move a view count, so the two view-ranked keys (`trending_products`, `popular_products`) re-hydrate the ranking the daily cron stored. A rename, logo change or hide shows at once. The order and the products in the row move once a day, at the cron. Reads are unchanged — still `stats_cache` only, never live-aggregated. Best-effort and post-commit: a failed refresh never fails the promote and self-heals at the next daily cron. See `docs/REVIEW_APP_PROMOTE_API.md` §6c and `docs/CACHE_STRATEGY.md` (the `index:home` tag).

---

## 11. Email & Communication

### 11.1 Transactional email (Resend)

> **Provider: Resend, not Loops (AECI-240 / Phase 7.5).** This section originally
> specced Loops; the build standardized on **Resend** for transactional email
> (mailboxes are Microsoft 365). The wiring, the template catalogue, the secret/env
> setup, and the Supabase→Resend SMTP step for magic links live in `docs/email.md`.

Transactional emails sent via Resend (`apps/api/src/lib/email.ts`, fire-and-forget
via `ctx.waitUntil`, fail-open):
- Review submission confirmation: "Your review of {product} is in moderation", repeating what was submitted
- Review moderation alert to the support inbox (`ADMIN_ALERT_EMAIL`, since AECI-1220 `SUPPORT_EMAIL`): "New review to moderate: {product}"
- Review approved: "Your review of {product} is now live"
- Review rejected: "Your review of {product} was not published", with the moderator's reason in the body. It does not invite a resubmission: a rejected review is still the user's one review of that product, and reviews cannot be edited (AECI-1257). An approved review can take a dated update instead (§4.7a, AECI-1613), but a rejected one cannot
- Review update emails (AECI-1613, §4.7a): a receipt to the reviewer and an alert to the support inbox on submit, then "Your review update for {product} is now live" or "… was not published", with the reason. A removal of a published update sends "Your review update for {product} was removed", with the reason (AECI-2331)
- Account deletion confirmation
- Request-pipeline-failure admin alert (the §6.2 stuck-request email)
- Magic link emails (via Supabase Auth — Resend is the SMTP sender; dashboard config)

### 11.2 Waitlist transition

Pre-launch, the static coming-soon landing page (`apps/landing`) captured emails; post the AECI-257 cut-over these persist to the `mailing_list` table via `POST /api/subscribe` (the legacy Supabase `marketing.waitlist` table is retired). The home's closing CTA carried the same capture forward, so signup survived the apex flip. The signup left the home in AECI-1564: the shared band and `/updates` carry it now. The apex cutover (AECI-247/277) **retires `apps/landing`** — its lead-capture forms and its operator "new signup / feedback" email move to the API Worker (`routes/landing-forms.ts`, to `ADMIN_ALERT_EMAIL`, since AECI-1220 `SUPPORT_EMAIL`), and the closing-CTA island becomes the caller — extracted in AECI-327 into a shared mailing-list signup band (`apps/web/.../shared/mailing-list-signup`) that also rides the directory + detail pages, and which on a fresh signup adds the subscriber's `mailing-list-welcome` first-touch email.

**On launch (the ordered ceremony + rollback live in `docs/runbooks/launch-cutover.md`):**
- One-time Resend broadcast sends to entire waitlist: "We're live — explore the directory"
- The apex (`aecintegrations.com`) + `www` reassign off the retired landing Worker onto `aeci-web-production` (armed via `custom_domain` routes; flips on the launch `promote-to-prod` deploy), with the bare apex→`www` 301 (canonical host is `www.` — ADR 0011 amendment 2026-07-05)

**Welcome state for waitlist subscribers:**
- Email includes a unique link with `?ref=waitlist&token=xyz`
- Landing on the site with this token shows a small welcome banner: "Thanks for waiting — here's the directory."
- Token logged to `page_views` for attribution; banner dismisses after first visit

---

## 12. Issue Tracking — Linear via n8n

> **Superseded for Phase 6 (2026-06-10) — see `docs/STAGE_1_PHASE_6_SPEC.md` §4.** n8n is **dropped**: the form→Linear handler is a **Cloudflare Worker** (Phase 2 Spec §18.1), not an n8n workflow, and AECI-18 (n8n setup) is abandoned for this path. The bidirectional-sync and Linear-board structure below still apply; only the n8n mechanism is replaced by the Worker. There is **no Slack** — Linear's native email notifications + an admin-email-on-failure replace it.

**Workflow:**
1. User submits claim or correction request on the site
2. POST to `/api/requests/claim` or `/api/requests/correction`
3. Worker:
   - Inserts row into `vendor_requests` table
   - Sends webhook to n8n
4. n8n workflow:
   - Calls Linear GraphQL API via n8n's native Linear node (typed actions for Create Issue, Update Issue, Add Comment)
   - Creates Linear issue with appropriate template (Claim or Correction)
   - Populates fields from form payload
   - Assigns to Chris/Bill round-robin
   - Posts back to Worker with Linear issue ID
5. Worker updates `vendor_requests.linear_issue_id`

**Linear board structure:**
- Project: "Vendor Requests" within the AECi team
- States: Linear default states (Backlog, Todo, In Progress, In Review, Done, Cancelled). Vendor Requests doesn't have its own state set — workflow nuances expressed via labels instead.
- Labels: `claim` (request type), `correction` (request type), `domain-check-pending` (workflow stage marker)
- Workflow expressed as: Backlog (newly submitted) → In Progress (under review or domain check) → Done (resolved) or Cancelled (rejected)

**Bidirectional sync (audit trail):**

Linear issue state changes (status, comments, assignees) post webhooks back to a Worker endpoint at `/api/webhooks/linear`. The Worker writes corresponding entries to `workflow_transitions` (see Section 26) so the audit trail captures the full workflow lifecycle in the app database regardless of where the action originated.

---

## 13. Legal Pages

Markdown source files in `apps/web/src/content/legal/`, rendered as static SSR pages.

**Required at launch:**

1. **Terms of Service** — what the site is, listing basis (public information), reservation of rights to correct or remove, review opinions disclaimer, dispute process
2. **Privacy Policy** — GDPR-compliant, what data is collected (emails, reviews, page views), retention, deletion process, lawful basis
3. **Review Guidelines** — what makes a valid review, prohibited content (fake, defamatory, naming individuals), moderation process
4. **Listing Accuracy Policy** — data sourced from public information, correction process, explicit statement that listings are not removed on vendor request (only correct factual errors or remove defunct companies)

Initial drafts produced from templates and reviewed by counsel before launch.

**Added after launch (AECI-1359, AECI-1360, 2026-10-15):** the **Vendor Terms** (`/legal/vendor-terms`, accepted at claim) and the **Managed Plan Agreement** (`/legal/managed-plan-agreement`, accepted at checkout). Their content is governed by `docs/VENDOR_SIGNUP_PROCESS.md` §4. Both are counsel-pending v1.1 drafts (1.0 archived 2026-10-28, AECI-1428). Acceptances are stored in `agreement_acceptances` (`DATABASE_SCHEMA.md` §8.6d).

**Document lifecycle, versioning, and change workflow:** see Section 27.

---

## 14. Analytics & Monitoring

Three layers, each with a specific job. They overlap intentionally where redundancy is useful (audit data also flows to the log plane, §26.5) but otherwise serve distinct purposes.

> **Vendor state (ADR 0024) — one vendor: PostHog.** The observability layer moved from Datadog
> to PostHog. The AECI-639 dual-run verified the swap against live traffic, **AECI-651** then
> deleted the Datadog leg, and the 2026-09-03 Stage 2 merge carried that onto `main`. During an
> incident, the console that pages you is PostHog. `docs/POSTHOG_MIGRATION_SPEC.md` is now the
> build record of how the swap was done; `docs/OBSERVABILITY.md` is canonical for the live plane.
>
> Two companion docs now own the detail this section sketches pre-launch:
> **`docs/ANALYTICS.md`** is the source of truth for the product event catalogue, naming rules,
> the never-in-a-property list, the activation funnel and the identity model;
> **`docs/OBSERVABILITY.md`** owns logs, metrics, alerts and the metric catalogue. Where either
> disagrees with the sketch below, they win.

### 14.1 PostHog (browser analytics — **two-mode**)

Tracks what authenticated and anonymous users do on the site from the browser. Best at funnels, cohorts, feature adoption, retention.

**The client runs in two modes** (`POSTHOG_MIGRATION_SPEC.md` §3.3 / ADR 0024 D2). This is the single most important thing to know before reading any number here:

| Tier | Runs for | Carries | Persistence |
|---|---|---|---|
| **2 — operational** | **every visitor, including DNT/GPC browsers** | exception capture, `$web_vitals` (`app_started` retired 2026-12-17, AECI-2568) | **memory only** — no identifier, no localStorage, no cookie |
| **3 — product analytics** | consented visitors only; the banner **and** DNT/GPC are a hard deny | `$pageview` + the custom event catalogue, `identify`, vendor groups | localStorage |

Tier 2 preserves the exact posture Datadog RUM held before the swap (consent-independent, replay off) rather than narrowing error coverage to the consenting minority. Because it writes no identifier, each page load is a fresh anonymous id — error counts are **occurrence** counts, not affected-visitor counts. On consent grant the same client upgrades in place to Tier 3.

**Session replay is off** (ADR 0024 D6/D5) — enabling it is a separate privacy review, not a config toggle. There is therefore no "RUM session" concept on this side.

Client-side initialization in Angular app:
- Pageview tracking automatic — **Tier 3 only**
- Custom events (**the live catalogue is `docs/ANALYTICS.md` §4**; this list is the pre-launch sketch):
  - `search_performed` — query, results count, filters applied, plus `status` / `duration_ms` / `results_bucket`, which absorbed the retired `aeci.search.query` Datadog RUM action (§3.9). **Accepted narrowing:** search latency becomes a consented-slice number where the RUM action saw every search
  - `product_viewed` — product_id, source (search / browse / direct)
  - `integration_viewed` — product_a_id, product_b_id, source (pair page; AECI-935 replaced the retired integration_id shape)
  - `review_submitted` — product_id
  - `claim_requested` — vendor_id *(as shipped: `target_type`, `slug`, `request_id` — the request form never holds the UUID; the documented deviation is in `ANALYTICS.md` §4)*
  - `correction_requested` — product_id or vendor_id *(same deviation)*
  - `external_link_clicked` — destination, source *(AECI-933 adds `owner_vendor_id`, `link_origin`, `source_entity_type`, `source_entity_id`, `link_purpose`; the contract is `VENDOR_PERFORMANCE_SPEC.md` §3.2)*
  - `mailing_list_signup` — source (home closing CTA; fired on a genuine new subscribe only — consented funnel, see OBSERVABILITY.md)
- All events include `locale` and `theme` dimensions

**PostHog gap:** does not see Cloudflare-specific data (CF country, colocation, bot score) or server-only context, **and Tier 3 sees only consented visitors**. The `page_views` table fills both gaps (Section 14.2) and is the authoritative count. It needs no consent banner. Since AECI-1386 it honours DNT/GPC by storing an anonymous counter row, so the count stays complete. Rule of thumb: when someone asks "how many", answer from `page_views`; when they ask "how many **converted**", answer from PostHog.

### 14.2 Server-side page_views (app database)

A lean server-side log captured by the SSR Worker's gateway on every cacheable page request, edge-cache hit or miss. Stores dimensions PostHog cannot see directly. Schema is defined in Section 5.1 — includes `cf_country`, `cf_colo`, `cf_asn`, `cf_bot_score`, hashed user agent, locale, theme, and denormalized profile role.

**Use cases:**
- Ad-hoc SQL queries combining client behavior with server context (e.g. "page views per country", "reviewer activity by Cloudflare colocation")
- Cross-join with `profiles` for queries by user role (excluding personal info) without re-deriving from PostHog
- Bot detection and abuse pattern analysis
- Capacity planning by edge colocation

**Privacy:**
- No raw IPs stored (Cloudflare's CF-Connecting-IP is not persisted)
- User agents are hashed, not stored raw
- **As built 2026-10-16 (AECI-1384, ADR 0041):** the table still holds no IP. A raw copy of each capture in R2 keeps the IP only as a monthly-keyed hash, and the raw `User-Agent` header, for 400 days.
- No personal info (email, name) in page_views directly — only the foreign key to `profiles`, which can be joined when needed and anonymized on user deletion
- **As built 2026-10-23 (AECI-1386):** a request with `Sec-GPC: 1` or `DNT: 1` still writes a row, with `privacy_signal = true`. That row keeps the page, the country and the coarse verdicts. It stores no UA hash, network, Ray ID, referrer host, link token, request-shape facts or dedupe key. Its `created_at` is cut to the UTC hour. It writes no raw R2 copy. With no UA hash it is never de-duplicated, so a rare double-fire counts twice. `DATABASE_SCHEMA.md` §9.1 has the full column list.

**Write path:**
- The SSR Worker's gateway entrypoint writes the page_views row asynchronously via `ctx.waitUntil()` — never blocks the response
- Failures don't affect the user (recorded on the observability plane, §14.3 — never surfaced)
- Bot Score < 30 (likely automated) entries can be sampled rather than fully captured to control table growth — decision deferred until launch traffic patterns are visible
- **Two capture paths, one table, no overlap (ruling 2026-10-21, AECI-1297).** The SSR Worker's gateway (the `default` export, whose own cache is off) writes the **arrival**: one row per full-document load of a cacheable page that returned `200` HTML, on an edge-cache **hit and a miss** alike. It runs before the cached `Renderer`, so a hit no longer skips it. The **client** beacon skips the landing and writes one row per **in-app navigation** only. A no-JS visitor and an AI assistant's fetch are counted, because no browser code has to run. The API resolves an arrival's product, vendor or taxonomy term from its path, and, since AECI-940 (ruled 2026-12-16), an in-app navigation's product or vendor too. Both kinds feed `home.trending_products` and `home.popular_products`.

### 14.3 The observability layer (performance, errors, logs, audit)

Single platform for performance, error tracking, logs, and audit-log forwarding.

> **One vendor: PostHog.** Datadog ran this plane through launch — ~50 custom metrics, 26 applied
> monitors, 5 dashboards, and the runbooks on top. **AECI-651 deleted it**: both Worker adapters,
> `@datadog/browser-rum`, `observability/datadog/`, every `DD_*` var and the CSP grants to the
> intake hosts are gone, and the 2026-09-03 Stage 2 merge carried that onto `main`.
> `docs/OBSERVABILITY.md` is canonical for the live plane, and `docs/runbooks/alerts.md` holds the only
> surviving record of the 26 retired monitors' thresholds.

**Frontend:** the **two-mode PostHog client** of §14.1 — exception capture (via an Angular
`ErrorHandler`, because Angular swallows app errors before `window.onerror`) and Core Web Vitals,
both on the anonymous Tier 2 slice. The `app_started` beacon rode there too until AECI-2568 retired it
on 2026-12-17: the Privacy Policy allows only error reports and performance measurements before consent. Datadog Browser RUM ran beside it until
AECI-651 removed it. Session replay is off.

**Backend (both SSR Worker and API Worker):** a shared transport with thin per-Worker adapters
pinning service identity. Structured JSON logs plus a curated `aeci.*` metric catalogue. Every
dispatch goes through `ctx.waitUntil` and a failure warns rather than throws.

> **No APM / distributed tracing.** The pre-launch sketch here promised it; none was ever in use,
> and PostHog offers no equivalent — so nothing is lost in the migration. Local `wrangler dev` OTel
> tracing is a *different, unaffected* thing (`docs/local-tracing.md`).

**Audit log forwarding (Section 26.5):**
- All `audit_log` and `workflow_transitions` writes also emit a structured log event, post-commit
- Filtered by attribute — `source: audit_log`. **Not** `ddsource` on the PostHog side: OTLP resource attributes replace the `ddsource`/`ddtags`/`@field` query syntax
- Enables alerting on patterns (e.g. >5 rejected reviews from one user in an hour), at **hourly** cadence on PostHog

**Dashboards:**
- Requests per minute, error rate, p50/p95/p99 latency
- Cache hit rate at the edge — *measured from `Cf-Cache-Status` on the Cloudflare dashboard, not from render metrics: since WC-8 a HIT skips the SSR render (`Renderer`) entirely, so it is unmeasurable from inside*
- Algolia query latency and error rate
- Database query latency per endpoint
- Audit event volume by action type

**Alerts:**
- **Not to Slack.** Slack was dropped from the project entirely — alerts go to the operator by email, and the failure/threshold set with its live thresholds is `observability/posthog/alerts.json`, indexed to runbooks in `docs/runbooks/alerts.md`
- First occurrence of new error class
- Error rate > 1% over 5 minutes *(the Datadog cadence; PostHog alerts evaluate **hourly**, which is the largest accepted degradation in the swap — ADR 0024)*
- p95 latency > 2s
- **Absence** ("the cron never ran") is a separate mechanism, not a threshold alert: PostHog has **no `notify_no_data` equivalent at any tier**, so the 8 no-data monitors are replaced by **one external scheduled-CI liveness sweep** (AECI-647) that runs outside the Worker — which is precisely what lets it report on a Worker that never started, and which adds a dependency on GitHub Actions availability that `notify_no_data` did not have

### 14.4 Cloudflare Workers Analytics

- Built-in observability for request volume, latency, errors at the platform level
- No additional configuration needed
- Complements the observability layer rather than duplicating it — Cloudflare sees what hits the edge; §14.3 sees what happens inside the Worker (and after WC-8, edge cache hit rate is only visible on the Cloudflare side)

### 14.5 How the three layers fit together

Each tool has a job. Use the right tool for each question.

| Question | Tool |
|---|---|
| "Are users succeeding at submitting reviews?" | PostHog funnels — **consented slice only**, so it is a funnel, not a census (`ANALYTICS.md` §6) |
| "Is the site working fast and without errors?" | The observability layer (§14.3): **PostHog** |
| "How many page views per country last week?" | page_views (SQL) |
| "Which colocation served the most traffic?" | page_views (SQL) |
| "What was the audit history of this product?" | audit_log (SQL) — or the forwarded logs (§26.5) |
| "Is there a suspicious pattern of rejected reviews?" | An alert on the forwarded audit logs — PostHog, hourly |
| "What is our cache hit rate by route?" | The **Cloudflare** dashboard (`Cf-Cache-Status`), not the render metrics — WC-8 |
| "How many people actually visited?" | page_views (SQL). **Never** PostHog — it sees only consented visitors |
| "Which deploy introduced this error?" | The PostHog `deployment` event / annotation (AECI-640) joined against the error |
| "Which products are being viewed by users with admin role?" | page_views joined with profiles (SQL) |

Don't try to make any one tool answer all questions.

---

## 15. Security

### 15.1 Cloudflare WAF

Existing WAF rules in place (per current setup). Stage 1 additions:
- Rate limit on `/api/requests/*` endpoints: 5 submissions per IP per hour
- Rate limit on `/api/reviews` POST: 3 per authenticated user per hour
- Rate limit on `/api/auth/login` magic link requests: 5 per email per hour
- Block known scraper user agents from `/products/*` and `/vendors/*`

> **Implementation (AECI-242, Phase 7.7).** These rules are live on the
> `aecintegrations.com` zone (applied via the CF Rulesets API) — see the operator
> runbook [`waf-rate-limits.md`](./waf-rate-limits.md) for the exact expressions,
> thresholds, deployed rule IDs, and verification. Several spec targets cannot be honored literally on
> our **Pro** plan and are handled differently (recorded here rather than silently
> reworked):
> - **The counting window caps at 1 minute on Pro** (10 s or 1 min — not 1 hour),
>   so *both* WAF rate-limit rules are **per-minute burst caps**, not the spec's
>   hourly caps: `/api/requests/*` and `/api/reviews` are each **5 per IP per
>   minute**. That remains true of the rules themselves. The burst caps stop
>   scripted floods; slow-drip abuse across an hour is bounded instead by the
>   app-layer controls below.
> - **`/api/reviews` "3 per authenticated user"** was only a **per-IP**
>   approximation at the edge — Pro WAF counts by client IP only (per-user counting
>   is an Enterprise feature).
>
> **AECI-773 (2026-09) closed the second bullet literally, and reframed the first.**
> This paragraph used to say a true hourly cap "would need in-Worker KV/Durable-Object
> state (kept out of scope)". Both halves of that turned out to be wrong. Cloudflare's
> native `ratelimits` binding needs neither KV nor a Durable Object and keys on an
> arbitrary string, so **`POST /api/reviews` now enforces "3 per authenticated user per
> hour" exactly as this section asks** — a per-user burst cap from the binding plus a database
> `count()` over `reviews` for the hour, because the binding's own window is also capped
> (at 10 or 60 seconds). Rules A and B are **unchanged**; the new layer sits beneath them
> in the Worker. **`/api/requests/*` 5-per-IP-per-hour stays approximated permanently**,
> and by data shape rather than by plan: `vendor_requests` stores no client IP, and adding
> one purely to drive a counter would put a new personal identifier inside the
> `AUTH_AND_RLS.md` §8 erasure boundary. See ADR 0026 and `waf-rate-limits.md` §6.
> - **magic-link "5 per email / hour"** → lives in **Supabase Auth → Rate Limits**,
>   not Cloudflare: the magic-link request goes browser→Supabase directly and never
>   transits our zone, so no WAF rule can see it. (Owner-managed; out of AECI-242
>   scope.)
>
> The acceptance criteria's "configured as code (Terraform / CF API)" clause was
> intentionally relaxed for launch (dashboard + runbook instead). Telemetry visibility
> of WAF events shipped in AECI-262 (to Datadog then; the metric itself is
> vendor-independent and rides the same transport swap) — the API Worker's hourly cron polls the zone's
> `firewallEventsAdaptiveGroups` over the GraphQL Analytics API and emits
> `aeci.waf.ratelimit.blocked` (a GraphQL poll, built on Pro before Logpush was available; it stays beside the ADR 0045 Logpush store, which has no alert);
> CF Security Events remains the per-IP triage surface. See `waf-rate-limits.md` §5
> and `OBSERVABILITY.md`. `/api/page-views` (high-volume beacon) and
> `/api/webhooks/linear` (HMAC-verified, single source) are deliberately excluded —
> see the runbook.
>
> **Host scoping (AECI-659, 2026-09).** Every rule is scoped by `http.host`, because all
> environments share the one `aecintegrations.com` zone. The authoritative host set is the
> runbook's Scope table — **not** DNS: a hostname that starts serving the app is
> unprotected until it is added to all three expressions. That is what the apex cutover
> missed, leaving live production (`www.`) with no rate limiting and no scraper block until
> 2026-09. `docs/runbooks/hosts-and-keys.md` "Add or remove a hostname in the WAF rules" carries the action step.
>
> **Rule A covers two endpoints beyond the four bullets above:** `POST /api/subscribe` and
> `POST /api/feedback`. They postdate this section (they moved into the API Worker in
> AECI-257 and gained two Resend sends per submit in AECI-327) and had no rate limit on any
> host. Pro caps the zone at 2 rate-limit rules and both slots are spent, so they share
> Rule A's 5/IP/min counter rather than taking a third slot.

### 15.2 API privacy

API Worker remains private via Cloudflare service binding (per existing architecture): it has no public ingress on its own hostname. The SSR Worker is the only public ingress — and it re-proxies `/api/*` same-origin to the API Worker (the path hydrated browser code and the `/api/health` / `/api/version` checks use; ADR 0001 §Consequences). Read GETs are public through that passthrough by construction; write routes (`/api/promote`, `/admin/purge`, …) carry per-endpoint auth.

### 15.3 App-table authorization (no RLS)

**There is no row-level security on app tables** — no PostgREST and no RLS policies (ADR 0016, unchanged by ADR 0065). The API Worker request guard is the only authorization layer; see §5.3 for the full statement and `AUTH_AND_RLS.md` (Layer 1) for the model. Every read carries its own filter, and the authz-matrix specs are the acceptance gate. What the guards enforce:
- Public read on `products`, `vendors`, `integrations`, taxonomy tables, approved reviews
- Authenticated insert on `reviews`
- Owner update on own pending reviews
- Admin override on moderation tables

---

## 16. Build Order

Phased to deliver working software at each step. Each phase ends with a deployable state.

> **The checkboxes below are the original plan, not a live status board.** Stage 1 shipped; Phases 1–7 are complete and Phase 8 is the open post-launch phase. Per-phase completion is tracked in `docs/PHASE_{2..8}_COMPLETION.md`, which is the authority on what landed. Read this section for the intended build order and for the inline notes that record what changed along the way.

### Phase 1: Foundation (Week 1–2)
- [ ] Linear workspace and projects configured per Section 24.1
- [ ] Linear ↔ GitHub integration enabled and validated (branch linking, PR auto-close)
- [ ] n8n configured with native Linear node and API token
- [ ] Figma Design System file created with theme tokens from Section 2a.2
- [ ] Brand guidelines DOCX documents dark-mode accent variants (kept as reference brand assets; not shipped — AECI-226; dark reintroduction dropped, §2a.1)
- [ ] Angular 21+ SSR project scaffolded in `apps/web/`, **zoneless** (`provideZonelessChangeDetection()`, no `zone.js`)
- [ ] Hydration providers wired: `provideClientHydration(withI18nSupport(), withHttpTransferCacheOptions({ includePostRequests: false }))` — v22 incremental hydration is the default and auto-enables event replay (no explicit `withEventReplay()`; AECI-130); `withI18nSupport()` keeps `i18n` components hydratable (AECI-1655) — mirror `apps/web/src/app/app.config.ts`
- [ ] `@angular/localize` configured with `en-US` as default locale; `angular.json` `i18n.locales` block ready for `es-ES` and others (URL-prefix dispatch, no `Vary` headers — §7a.3)
- [ ] Tailwind **v4** (`@tailwindcss/postcss`) config bound to the light-theme CSS custom property tokens (light-only — AECI-226; dark reintroduction dropped, not roadmapped — §2a.1); `@spartan-ng/brain/hlm-tailwind-preset.css` imported
- [ ] Light-only presentation — no theme switcher or system-preference detection (AECI-226). The dark theme reintroduction was dropped (`STAGE_2_SPEC.md` §9) — dark is not roadmapped; the semantic tokens remain, so a later stage *could* revisit it as a token-block + toggle change, but nothing is planned
- [ ] Spartan **brain** primitives + Angular CDK installed (no `helm` codegen)
- [ ] Cloudflare Workers deployment pipeline (`wrangler.jsonc`, GitHub Actions) — SSR Worker has `compatibility_flags: ["nodejs_compat"]`
- [ ] SSR Worker entry implements cookie-stripping middleware for cacheable routes (§9.1a) and URL-prefix locale dispatch (§7a.3a); mirror `apps/web/src/server-runtime.ts`
- [ ] Database access via Drizzle in `apps/api/` using the per-request `getDb(env)` client (`apps/api/src/db/client.ts`). Built on Cloudflare D1 over the `DB` binding (ADR 0016). On the Postgres flip branch it is `pg` over the `HYPERDRIVE` binding (ADR 0065). No Prisma, no Accelerate. See `DATABASE_SCHEMA.md` §1a.
- [ ] App-table authorization is **app-layer only** — no PostgREST and no RLS policies; the Worker request guard (`apps/api/src/lib/authz.ts`) is the only authorization layer, gated by the no-leakage authz-matrix specs (see `AUTH_AND_RLS.md` Layer 1)
- [ ] Service binding between SSR Worker and API Worker
- [ ] Browser + Worker telemetry installed and reporting *(shipped as Datadog RUM + Worker SDK, AECI-31; migrated to PostHog under ADR 0024, with the Datadog leg deleted at AECI-651)*
- [ ] Basic layout shell: header, footer, navigation (all strings i18n-wrapped)
- [ ] Validate SSR + cache plumbing with a "Hello World" page (mirror the frozen probe `spikes/stack-test`)
- [ ] Test infrastructure scaffolded per `TESTING_STRATEGY.md`: Vitest unit harness, Playwright e2e against `wrangler dev`, axe-core hook, Lighthouse CI, and a bash integration runner modeled on `apps/web/scripts/run-extra-tests.sh` for cache/cookie/`Vary` regressions
- [ ] Run first Claude Code task end-to-end against a Linear issue to calibrate the workflow

### Phase 2: Core data display (Week 3–4)
- [ ] Data model additions (profiles, reviews, stats_cache, page_views with CF enrichment, vendor_requests, translations, audit_log, workflow_instances, workflow_transitions)
- [ ] `auditInsert()` / `workflowTransitionInsert()` batch builders (`apps/api/src/lib/audit.ts`) with post-commit log forwarding (Section 26.5)
- [ ] Slug generation for products and vendors (backfill existing, append vendor name on collision)
- [ ] Pre-launch slug collision audit and resolution
- [ ] Product detail page with tab routing (`/products/:slug`, `/products/:slug/integrations`, `/products/:slug/reviews`, `/products/:slug/details`)
- [ ] Per-tab meta tags and Schema.org JSON-LD
- [ ] Vendor detail page
- [ ] Integration detail page
- [ ] Category/audience/phase browse pages
- [ ] Edge caching configured with per-route TTLs (see `docs/CACHE_STRATEGY.md` §4)
- [ ] `Cache-Tag` write helper + `POST /admin/purge` endpoint implemented (see `docs/CACHE_STRATEGY.md` §3, §5; lands in AECI-56)
- [ ] Single write-event pipeline scaffolded (Section 20.5)
- [ ] ~~SSR Worker writes server-side page_views rows with CF header enrichment~~ — **relocated to Phase 4.** Phase 2 shipped only the no-op `POST /api/page-views` endpoint (AECI-55); the `page_views` table exists (baseline migration) but the write wiring + CF enrichment is Phase 4 (see API_CONTRACTS §6.9 and Phase 4 below).

### Phase 3: Search & discovery (Week 5)
- [ ] Algolia indexes created and populated via bulk sync script
- [ ] Daily incremental sync Worker
- [ ] Search page with InstantSearch
- [ ] Home page search autocomplete
- [ ] Faceted filters on listing pages

### Phase 4: Home page & stats (Week 6)

Decomposed into AECI Phase 4.1–4.12 (planned 2026-06-10). The `stats_cache` and `page_views` tables and the scheduled Worker already exist (Phases 2–3); Phase 4 is wiring + UI, not new infra.

- [ ] Shared `HomeStatsResponse` types + Zod (`packages/shared`)
- [ ] Wire `page_views` writes + CF enrichment (client `POST /api/page-views` insert is canonical; SSR write supplementary — §14.2)
- [ ] Daily stats computation job → `stats_cache` (third cron on the existing scheduled Worker; §10)
- [ ] `GET /api/stats/home` endpoint (reads `stats_cache`, never live-aggregates)
- [ ] Stats pipeline + page_views observability (job health + `stats_cache` freshness alert)
- [ ] Home page design pass (Impeccable shape + Mobbin anchor)
- [ ] Home hero + search autocomplete mount (reuses the AECI-144 widget)
- [ ] Three stats cards incl. "+X in the last 30 days" subtitle
- [ ] "Browse by" category / audience / phase grids (live taxonomy endpoints)
- [ ] Recently-added integrations + Trending products sections (graceful empty states)
- [ ] Home page assembly: SSR route/resolver, cache tags, home `WebSite`/`Organization` JSON-LD
  - _Re-opened by **AECI-269** (unify marketing + directory home): §4.1 was rewritten (AECI-270) and the marketing bands — credibility, why, how-it-works, closing CTA + capture — ship as AECI-269 build children. See §4.1 + `docs/design/unified-home-direction.md`._
- [ ] Phase 4 completion checkpoint

### Phase 5: Auth & reviews (Week 7)

Governed by `docs/STAGE_1_PHASE_5_SPEC.md` (decomposed into AECI Phase 5.1–5.16, planned 2026-06-10). The data layer already exists (profiles, reviews + all moderation columns, workflow tables, audit log) — Phase 5 is app code, ~zero migrations. The Postgres-era pieces that used to appear in this list — RLS policies, the `handle_new_user` trigger, `is_admin()`/`is_active_user()` — have no D1 equivalent and were re-expressed as app-layer guards plus `POST /api/auth/profile/ensure` (ADR 0016; §5.3). **Moderation boundary:** Phase 5 ships *functional* review moderation (queue, approve/reject, toxicity-flag, ban enforcement on submit); the workflow-FSM, Slack alerts, Linear sync, and ban-management UI move to **Phase 6** (Phase-5 spec §3.2).

- [ ] Supabase Auth (magic link + Microsoft, LinkedIn and Google OAuth): `/auth/login`, `/auth/callback`, SSR session read, sign-out
- [ ] API Worker authz middleware (JWT verify + role/ban; `AUTH_AND_RLS.md` §4)
- [ ] `POST /api/reviews` (dedup, banned rejection, locale) + Claude toxicity flagging
- [ ] `GET /api/products/:slug/reviews` (public, approved-only) + ProductDetail summary + ≥5 threshold
- [ ] Review submission form `/products/:slug/review` (Signal Forms + Angular Aria — satisfies AECI-133)
- [ ] Reviews display + "Be the first to review" empty state + cache-neutral personalized CTA
- [ ] `/account` + `DELETE /api/account` (GDPR anonymization; Resend email deferred to Phase 7.5 / AECI-240)
- [ ] Admin moderation: `/admin` guard, `GET`/`PATCH /api/admin/reviews`, `/admin/reviews` queue UI
- [ ] Auth/reviews observability + Phase 5 completion checkpoint

### Phase 6: Requests & moderation (Week 8)

Governed by `docs/STAGE_1_PHASE_6_SPEC.md` (decomposed into AECI Phase 6.1–6.13, planned 2026-06-10). Forms already shipped (AECI-128); tables + contracts exist → **zero migrations**. **Decisions:** n8n dropped (form→Linear is a Cloudflare Worker — §12 / Phase 2 §18.1; AECI-18 superseded); **no Slack** (Linear "Vendor Requests" issues + native email + admin-email on pipeline failure); **lean workflow tracking** (status columns + append-only `workflow_transitions`, not a guarded FSM — relaxes §26.3); domain-match is an informational hint only (no auto-approval).

- [ ] Lean workflow tracking (`workflow_instances` + `workflow_transitions` audit; §26.2)
- [ ] Linear issue creation on request submit (CF Worker, idempotent, `waitUntil`) + failure handling
- [ ] `POST /api/webhooks/linear` (HMAC → transitions) + site→Linear sync on admin action
- [ ] Reconciliation sweep (cron) for stuck requests + admin-email backstop
- [ ] domain-match + duplicate flags on submit (informational; no auto-approval)
- [ ] `GET /api/admin/requests` + resolve/reject actions + `/admin/requests` UI
- [ ] Reviewer ban management (admin sets `banned_at`; enforcement-on-submit is Phase 5)
- [ ] Phase 6 observability + completion checkpoint

### Phase 7: SEO, accessibility, legal, launch polish (Week 9–10)

Decomposed into AECI Phase 7.1–7.13 (planned 2026-06-10; **no sibling spec — straight to issues**). Much of §16's original Phase 7 list **already shipped in Phases 2–4** (verified on `main` 2026-06-10) and is struck below; Phase 7 is the genuine launch-readiness remainder.

**Already shipped:** ~~XML sitemap~~ (AECI-63) · ~~OG/Twitter meta~~ + ~~product/vendor JSON-LD~~ (AECI-51) + ~~home JSON-LD~~ (AECI-186) · ~~canonical tags~~ (AECI-147) · ~~404 page~~ (AECI-62) · ~~robots.txt~~ (AECI-63) · ~~axe-core in e2e~~ + ~~Lighthouse a11y ≥95 in CI~~ (AECI-65) · ~~CSP/security headers~~ (AECI-89) · ~~color-contrast validation~~ (AECI-148/150/166/230) · ~~Datadog dashboards~~ (per-phase: AECI-66/141/180/206) — **no Slack** (Phase 6 decision).
**Deferred (not Stage 1):** integration-page JSON-LD (Phase 2 §9.2 → Stage 2 — ✅ **shipped there 2026-08-20 as AECI-518**, on the pair page that superseded `/integrations/:id`: `WebPage` + `about` + `BreadcrumbList`, contract in `STAGE_2_SPEC.md` §8.7); sitemap index/sub-sitemap split (AECI-63 — only needed beyond 50k URLs; now tracked as AECI-560 under the AECI-518 epic, still **not warranted** — see §20.1).

**Phase 7.1–7.13 (the remainder):**
- [x] 7.1 — IndexNow on the write-event pipeline (§20.2) — AECI-236 (Google Indexing API ping deferred → AECI-263)
- [x] 7.2 — Legal pages: Terms, Privacy, Review Guidelines, Listing Accuracy (§13, §27) — AECI-237 (#372); pages live, **counsel review + publish is the launch gate** (`PHASE_7_COMPLETION.md` §F1)
- [x] 7.3 — About + Contact pages — AECI-238 (#360)
- [x] 7.4 — PostHog integration (event set + locale/theme dimensions; §14.1) — AECI-239 (#363); live on `POSTHOG_KEY`
- [x] 7.5 — Resend transactional email (review + account-deletion + magic-link sender; §11.1) — AECI-240 (#379); home for the Phase 5/6 deferred emails
- [x] 7.6 — Daily data-quality job (full §23.1 suite + email summary; Algolia-drift line already shipped in AECI-140) — AECI-241 (#381)
- [x] 7.7 — WAF rate limits on the public endpoints (§15.1) — dashboard runbook `docs/waf-rate-limits.md` (AECI-242)
- [x] 7.8 — Cross-browser / real-device QA via BrowserStack (AECI-154) — non-blocking BrowserStack Automate lane wired (`.github/workflows/browserstack.yml` + `apps/web/browserstack.yml` + `playwright.browserstack.config.ts`); ADR 0012 Accepted. Inert until the personal-subscription `BROWSERSTACK_*` secrets are set (skips green); pre-launch full sweep + a11y audit still pending. **Removed 2026-10-10 (AECI-1269):** the lane never gated anything, all three files are deleted, and ADR 0012 is superseded. E2E is chromium-only.
- [x] 7.9 — Waitlist welcome banner + token attribution (§11.2) — AECI-243 (#365)
- [x] 7.10 — Manual screen-reader pass (VoiceOver/NVDA; §21.3) — AECI-244; **the pass was waived at the launch gate, not run** (`docs/PHASE_7_COMPLETION.md` §1 records the waiver). The public-site pass finally ran **2026-09-09** — results in `docs/ACCESSIBILITY_AUDIT.md`, procedure in `docs/a11y-manual-testing-checklist.md`. It found **three serious WCAG 4.1.3 (AA) status-message failures** on the login, review-submission and account paths, all invisible to axe because they only exist after a submit. AECI-829 fixed all three on 2026-10-23, with e2e focus assertions on login and review. The **VoiceOver/NVDA speech layer is still open** (checklist §6/§7), so AECI-244 is not closed by that run
- [x] 7.11 — Performance / Core Web Vitals audit — AECI-245 (#371); results `docs/PERFORMANCE_AUDIT.md`
- [x] 7.12 — Phase 7 completion checkpoint (launch-readiness gate) — AECI-246; `docs/PHASE_7_COMPLETION.md` (launch punts F1–F4 + `docs/runbooks/launch-cutover.md`)
- [ ] 7.13 — DNS cutover from the coming-soon page (§11.2) — AECI-247; runbook prepared: `docs/runbooks/launch-cutover.md`

### Phase 8: Post-launch (Week 11+)
- [ ] Monitor errors, performance, search quality
- [ ] Iterate on stats card content based on real traffic
- [ ] Refine moderation workflow based on first reviews
- [ ] Start Stage 2 planning

### Stage 1.5 — Integration Redesign (pre-launch; parallel track)

Governed by `docs/STAGE_1_5_SPEC.md` (decomposed into AECI-287…300). A focused redesign of the integration surface that runs alongside the Phase 7 launch-readiness work, not a numbered phase of it. Two coordinated changes: **(A)** replace the single-row `source → target` integration page (§4.4) with a context-oriented **product-PAIR page** (`STAGE_1_5_SPEC.md` §7), and **(B)** add a structured **claim/attestation model** — a closed `data_object` vocabulary + computed agreement + a `confirmed/total` sync headline, **AECi-seeded only** (`STAGE_1_5_SPEC.md` §2–§6, §8). Layer A (the pair page) needs no claim data and ships first. Decisions recorded in **ADR 0018** (claims attach to the mechanism row; agreement is computed-not-stored).

- [ ] §2 `data_object` controlled vocabulary — frozen, closed (AECI-287; `DATA_OBJECT_VOCABULARY.md`)
- [ ] §3 + ADR 0018 the claim/attestation model + this spec (AECI-288)
- [ ] §4 Review app (bamako): Airtable `data_objects`/`integration_claims` + claim MCP tools + read-only QA tab (AECI-290/292/295) + OPS re-curation (AECI-299) *(as-built wording; the review app moved off Airtable onto its own D1 on 2026-08-25 — ADR 0029)*
- [ ] §5 Promote contract: `claims[]` shared schema + Review emit (AECI-291/296)
- [ ] §6 Main app: D1 schema (`taxonomy_data_objects`/`claims`/`attestations`) + promote ingest (AECI-293/297)
- [ ] §7/§8 Pair page (Layer A) + claim rendering (Layer B) against the AECI-289 prototype (AECI-294/300)
- [ ] §9 Search/SEO follow-through — per-pair Algolia deferred; no dead `/integrations/:id` links (AECI-298)

**Moved to Stage 2 (vendor-portal-dependent):** vendor attestation authoring (AECI-301), conflict UI + notification pipeline (AECI-302), version-diff timeline (AECI-303), paywalled integration depth (AECI-304). Everything in Stage 1.5 renders **"Unverified"** until the vendor portal exists. See §18.

---

## 17. Resolved Design Decisions

The following decisions were made during Stage 1 design and are locked unless explicitly revisited:

1. **Slug collisions** — for products or vendors with name collisions, append the vendor name to the slug (e.g. `connect-fieldwire` vs `connect-procore`). This is expected to be rare; aim to resolve any pre-launch collisions in seed data before going live.
2. **Review moderation SLA** — published commitment of 48 business hours, targeted internal SLA of 24 hours. Operational support includes Slack alerts on new submissions, dashboard showing queue age, and auto-escalation alert if any review is in queue >36 hours. Manual "moderation pause" toggle for vacation periods that adjusts the auto-responder.
3. **Reviews on rejected products** — when a product is later set to `promotion_status='rejected'`, its reviews are soft-deleted (review status set to `archived`) and the product's review aggregates are recomputed. Reviews are preserved for audit trail but no longer counted or displayed.
4. **Logo fallback strategy** — fallback to a generic AECi-branded placeholder logo for products and vendors without Brandfetch coverage. Single placeholder asset, no per-entity initials avatars in Stage 1.
5. **"No reviews yet" presentation** — actively promote interaction. Display a prominent CTA on product pages with no reviews: "Be the first to review {product}." Includes a visual hook (icon or illustration) that makes the empty state feel like an invitation rather than a gap.
6. **SEO and sitemap automation** — see Section 21.

---

## 18. Stage 2 Forward Compatibility

> **Kicked off — see `docs/STAGE_2_SPEC.md` (AECI-282, 2026-07-12).** Stage 2 planning has started; the scope outline, the **verified** schema-readiness carryover (every hook below re-confirmed against the D1/Drizzle schema), the Linear epic map, and the **stack-drift corrections** to the notes below now live there. Two bullets below are **stale post-D1/Drizzle** and are flagged inline — `STAGE_2_SPEC.md` §4 is authoritative where they disagree.

Design decisions in Stage 1 that enable Stage 2 without rework:

- `profiles.role` enum already includes `vendor_admin`
- `profiles.vendor_id` foreign key already exists
- `vendors.verified` boolean ready for vendor-claim flow
- Algolia sync architecture supports real-time updates when vendors edit
- ~~Cache invalidation helper (`invalidateForEntity`) supports vendor-scoped invalidation~~ — **stale (ADR 0004 / 0020):** `invalidateForEntity` is superseded by `Cache-Tag` purge, now migrating to native Workers Cache + Queue purge (AECI-314). Stage 2 vendor writes purge by tag; see `STAGE_2_SPEC.md` §4.2.
- API endpoint pattern (`/api/admin/*`) extends naturally to `/api/vendor/*`
- `translations` table supports localized vendor-managed content
- `profiles.banned_at` supports moderation escalation
- ⚠️ **Not RLS (ADR 0016):** §18 predates the D1/Drizzle migration. Vendor-scoped authorization is the **3-layer Worker model** (`docs/AUTH_AND_RLS.md`), not Postgres RLS — there is no RLS on app tables. See `STAGE_2_SPEC.md` §4.1.

**Stage 1.5 integration spine (claims/attestations) is Stage-2-ready** (`STAGE_1_5_SPEC.md`, ADR 0018):
- Agreement is **computed-not-stored** (`computeAgreement`), so vendor attestations light up the confirmed/`conflict` states with no migration — the function and its branches already exist and are unit-tested. ⚠️ **Scoped narrower than it reads (AECI-514, 2026-08):** this holds for the *engine* and for the `vendor_a`/`vendor_b` sources, and both shipped exactly as promised. It does **not** hold for the epic around them — vendor-*created* claims and a real per-product version entity each needed schema, and the maintenance marker a third. AECI-514 shipped **three** additive migrations (`STAGE_2_ATTESTATIONS_SPEC.md` §1.2). Do not plan against the blanket promise.
- Attestation `source` already enumerates `vendor_a` / `vendor_b` (~~dormant in 1.5~~ — **live since AECI-603**); the `introduced_at` / `deprecated_at` version stamps ship dormant for the Stage 2 version-diff timeline. ⚠️ The timeline was ultimately built over the `product_versions` FKs migration 2 added, not these date stamps, which cannot express "source-version × target-version" (`STAGE_2_ATTESTATIONS_SPEC.md` §8.1). They remain the coarse fallback, and they are **version stamps, never attestation retirement** — retraction is `retracted_at`, a separate column.
- The Stage 2 integration carve-outs are tracked as **AECI-301** (vendor attestation authoring), **AECI-302** (conflict UI + notification pipeline), **AECI-303** (version-diff timeline), **AECI-304** (paywalled integration depth). The first three **shipped** under the AECI-514 epic (2026-08-17/18); AECI-304 stays under Paid Tiers (AECI-515) — AECI-514 shipped the entitlement seam, not the gate.

No schema migrations required for the Stage 2 **vendor portal** — only new endpoints and new UI. (That verified claim is AECI-513's and still holds; it never covered the attestations epic above.)

---

## 19. Glossary

| Term | Meaning |
|---|---|
| AECi | AEC Integrations, the platform (short form / nickname) |
| AEC | Architecture, Engineering, and Construction |
| SSR | Server-side rendering |
| RLS | Row-level security (a Postgres feature). **Not used on app tables**. Authorization is app-layer (ADR 0016, §5.3) |
| WAF | Web Application Firewall |
| Edge | Cloudflare's global network of POPs |
| InstantSearch | Algolia's frontend search library |
| Spartan UI | Angular component library, shadcn/ui-inspired |
| n8n | Workflow automation tool, used for Linear integration |
| RUM | Real User Monitoring (Datadog's frontend tracking product; removed at AECI-651 and replaced by PostHog's Tier 2 browser slice — errors + web vitals with **no session concept**, since replay is off and no identifier is written) |
| APM | Application Performance Monitoring (Datadog backend tracing). **Never used here** and PostHog has no equivalent — nothing was lost at cutover |
| BCP 47 | Locale tag standard (e.g. `en-US`, `es-ES`) |

---

## 20. SEO and Discoverability

### 20.1 Dynamic XML sitemap

Generated on request by a Cloudflare Worker, not built statically.

> **As built, 2026-10-28 (AECI-1505).** "Generated on request" and "tag-based invalidation on writes" below no longer describe the mechanism. The catalog part is built by the `sitemap-rebuild` cron into `TAXONOMY_KV`, and writers mark it dirty instead of purging. `/sitemap.xml` streams its own static and docs entries around the stored fragment, so a request never pages the catalog. The `<loc>` origin is now the API's `PUBLIC_SITE_URL`, not the request origin. Mechanism and keys: `CACHE_STRATEGY.md` §5, "The sitemap rebuild". Contract: `API_CONTRACTS.md` §6.2b.

- Root sitemap index: `/sitemap.xml` → references per-entity sub-sitemaps
- `/sitemap-products.xml` — all product URLs with `<lastmod>` reflecting `products.updated_at`
- `/sitemap-vendors.xml` — all vendor URLs
- `/sitemap-integrations.xml` — all integration URLs
- `/sitemap-taxonomy.xml` — category, audience, phase, and **published** trade pages, plus the four taxonomy index pages
- Edge-cached for 1 hour with tag-based invalidation on writes
- Includes localized URLs via `<xhtml:link rel="alternate" hreflang="...">` once additional locales exist

> **What actually ships is ONE flat document.** The `<sitemapindex>` split above is the target shape; it was deferred in AECI-63 (see the "Deferred" line in §16 Phase 7) and has never been built. Tracked as **AECI-560**. `apps/web/src/server/sitemap.ts` emits a single `/sitemap.xml` `<urlset>` (its own entries plus the stored catalog fragment from `apps/api/src/lib/sitemap-build.ts`, since AECI-1505) containing every URL the bullets above describe, edge-cached 1 hour under `Cache-Tag: sitemap,taxonomy`. The split is only needed past the protocol's 50,000-URL cap; the catalog is ~two orders of magnitude below it, and the module warns if that ever changes (`SITEMAP_MAX_URLS`). **Read the sub-sitemap paths above as content groupings, not as routes that resolve.**

> **Static pages are mostly absent, and `/methodology` and the docs are the exceptions (AECI-804, AECI-1248).** The current `/legal/*` documents have always been listed: four at launch, six since the vendor terms and the Managed Plan Agreement (AECI-1359, AECI-1360). An archived `/legal/<slug>/v<version>` is never listed (AECI-1361), and neither is an upcoming version or a current version's own address at that kind of URL (AECI-1610). `/`, `/about`, `/updates` and `/roadmap` are **not** in the sitemap: the first three by omission, `/roadmap` deliberately, since it is `noindex` and advertising a noindexed URL is the same contradiction the trade publication gate exists to prevent. `/methodology` **is** listed (`changefreq: monthly`, `priority: 0.5`), because it is the page a quality rater or an answer engine is meant to find and cite, so discovery is its entire purpose. `/accessibility` is listed at the legal-page weight (`changefreq: yearly`, `priority: 0.3`, AECI-1673) once AECI-1687 publishes it. Until then it is left out. `/vendor-program` is listed too (`changefreq: monthly`, `priority: 0.5`, AECI-1283), and `/vendor-program/list-your-product` right after it with the same values (AECI-1474). The product docs are listed from the docs manifest (AECI-1248): `/docs`, each indexable section index and each indexable page, with no `<lastmod>` (`changefreq: monthly`, `priority: 0.4`). The vendor guide (`/docs/vendors` and below) is listed too since AECI-1253 emptied the `pathForcesNoindex` list that held it out from AECI-1104. `sitemap.spec.ts` pins both halves — the entry, and the continued absence of the others — so "add every static page" has to be a deliberate change rather than a drift.

> **Trades are the one count-gated facet (AECI-546).** A `/trades/:slug` URL is emitted only once the term clears `TRADE_PUBLISH_MIN_PRODUCTS` (§5.5a) — a sub-floor page serves `noindex`, and advertising a `noindex` URL in the sitemap is the contradiction the publication gate exists to prevent. The `/trades` **index** is emitted unconditionally, like its three siblings. Categories, audiences, and phases are never count-gated: those vocabularies are curated against the catalog, so an empty term is a data problem to fix rather than a page to withhold.

### 20.2 IndexNow notification

On any write to products, vendors, or integrations, a Cloudflare Worker submits the affected URLs to IndexNow (Bing, Yandex, others). **Since AECI-1186 a vendor-portal write does so only when the vendor holds an active entitlement** (see "The plan gate" below). (A Google Indexing API ping for the same URLs shipped in AECI-263 and was removed in AECI-747 — see the REMOVED note below.)

This runs as part of the single write-event pipeline described in Section 20.5. **Since AECI-943 that pipeline has two writers and two queues**, and the four facts a reader needs before touching either are in "Two writers, two queues" below.

> **Implemented (AECI-236), rebuilt as a buffer + drain (AECI-826), given a second appender (AECI-944).** The API Worker's `POST /api/promote` post-commit pipeline computes the affected public URLs (`apps/api/src/routes/promote-indexnow-urls.ts`) and **appends them to the `indexnow_queue` table** right where the Cache-Tag purge fires — best-effort, failures logged, never blocking the write. A separate cron (`apps/api/src/lib/indexnow-drain.ts`), **daily at `5 0 * * *` since AECI-1136** (every 20 minutes before), reads the buffer highest tier first and submits up to 10,000 URLs to IndexNow (`apps/api/src/lib/indexnow.ts`) in **one** request, then deletes exactly what it sent. *(Since AECI-1476 the request leaves from a GitHub Actions runner, not the Worker; the cron only expires and counts. See the AECI-1476 note at the end of this section.)* **Since AECI-1183 it first logs every URL it sent** to `recrawl_submissions` (`DATABASE_SCHEMA.md` §9.6a), with the outcome (`accepted`, `refused` or `failed`) and the HTTP status. The log rows, the delete and the `indexnow.drained` audit row commit in one batch (`runBatch`) and share one `batchId`. A refused or failed run still writes its log rows, in a batch of its own, and leaves the queue rows for tomorrow. Retired-slug URLs are never sent and never logged. The log is kept forever. The SSR Worker serves the `{key}.txt` verification file at the site root (`apps/web/src/server/routes/indexnow-key.ts`). Gated on `INDEXNOW_KEY` + `PUBLIC_SITE_URL`, provisioned **only at public launch** (alongside `ALLOW_INDEXING="true"`) so a `noindex` site is never pinged — and the same gate governs the buffer, so a pre-launch tier never accumulates rows a later key would suddenly release.

> **Two writers, two queues (AECI-943: AECI-944 / AECI-945 / AECI-946, 2026-09-14).** Two things changed and they are independent. **(1) The vendor portal now announces its own writes.** `enqueueIndexNowUrls` had exactly one caller, the promote hook. It now has a second: every vendor-portal write that changes a public page, through a `recrawl` parameter on `afterVendorWrite` (`apps/api/src/routes/vendor-shared.ts`), with `source = 'vendor'` on the row. Eight endpoints reached it at AECI-944: `PATCH /api/vendor/profile`, `PATCH /api/vendor/products/:id`, the three `/api/vendor/products/:id/versions` writes, `POST /api/vendor/claims`, and the attestation `PUT` and `DELETE`. The integration-ownership writes added since reach it too: the owner's claim, edit, per-side links, create, retire and restore, an accepted contest, and the evidenced-pair edit. The version writes name **pair pages only** — a `product_versions` row renders on the pair page and nowhere else — and they resolve the counterpart slugs with a post-commit read (`apps/api/src/lib/product-pair-slugs.ts`), because a pair-page URL is built from two product slugs and the handler holds one. The hook sits on the shared tail rather than on each handler, so every future vendor write inherits it and a writer that changes no public page opts out by passing nothing. A product edit resolves the trade publication floor post-commit via `resolvePublishedTradeSlugs`, exactly as promote does, so a sub-floor `noindex` trade page is never announced. **(2) Google gets its own queue**, `gsc_recrawl_queue` (`DATABASE_SCHEMA.md` §9.8, migration `0036_youthful_vengeance.sql`), fed by the same two writers. It is a **worklist a human drains**, not a buffer a cron submits, because Search Console's Request Indexing is a browser action and there is no API that accepts our content types. The reasoning, and the two automated alternatives that were declined, are **ADR 0031**.
>
> **The plan gate (AECI-1186, 2026-10-02).** Search-engine submission is a Managed-only benefit: IndexNow by Chris's 2026-09-29 ruling (AECI-1160), the Google worklist by decision 4 of epic AECI-1182. A vendor-origin write whose session has no active entitlement buffers nothing into either queue. The write still commits and purges, and the sitemap `<lastmod>` still moves. The gate sits in `bufferVendorRecrawl` and keys off the write's origin, so the admin retire that shares the tail stays ungated, as promote does. Since 2026-10-14 (AECI-1355) the gate is per product too: a write that names a product buffers only when that product holds a live subscription on the writing vendor's own billing account. `STAGE_2_PAID_TIERS_SPEC.md` §3.3(d) and §13.1a govern.
>
> Four facts about the pair, each of which is a live trap if you assume otherwise:
>
> - **The two lists are NOT the same set.** IndexNow takes the pages the write changed, plus a hub or facet page only when its list of entries changed (AECI-1130, below). The Google deriver emits **entity detail pages only**. That is a product, a vendor, a pair, and a trade page at the moment it becomes indexable. A hub is re-crawled constantly anyway, so a Request Indexing slot spent on `/products` is a slot not spent on a page Google has never seen.
> - **The Google queue ranks; it never filters.** `apps/api/src/lib/gsc-recrawl-priority.ts` is an exhaustive `reason` → tier map, not a formula. The ranking is a diagonal over page type (product, vendor, pair) and change class (new page, material edit, minor edit). Nothing is dropped, because a filter is silently lossy and an operator cannot audit what they never saw. Tier 4 simply waits and may never be reached.
>
>   | Tier | What it is | `reason` |
>   |---|---|---|
>   | 1 | A new product page | `product.created` |
>   | 2 | A new vendor page, or a material change to a product page | `vendor.created`, `product.updated` |
>   | 3 | A new pair page, a newly published trade page, or a material change to a vendor page | `pair.created`, `trade.published`, `vendor.updated` |
>   | 4 | A change to an existing pair page, or any minor edit | `pair.updated`, `product.minor`, `vendor.minor` |
>
> - **Nothing ages a Google row out, and nothing must.** `indexnow_queue` drops rows past `INDEXNOW_QUEUE_MAX_AGE_DAYS` (9) because a missed ping is recoverable from the sitemap. A row silently dropped from the Google worklist is work no human ever saw. There is no staleness sweep here and there must not be one.
> - **Both queues gate on `INDEXNOW_KEY` AND `PUBLIC_SITE_URL`.** That reuse looks wrong for a table with nothing to do with IndexNow and is deliberate. The API Worker has no `ALLOW_INDEXING` var, that one lives on the SSR Worker, and `INDEXNOW_KEY` is provisioned only where `ALLOW_INDEXING="true"`. It is therefore the only available "this environment is public and indexable" signal inside this Worker. A second var expressing the same fact would mean five more wrangler blocks to keep in step.
>
> **The operator surface is `/admin/reindex`** (AECI-946, `ADMIN_PANEL_SPEC.md` §5.11), an Operations-group screen with a nav badge, over `GET /api/admin/reindex` and `DELETE /api/admin/reindex/:id`. Done **deletes** the row rather than flagging it, so an empty screen means genuinely nothing is pending. That delete emits one `audit_log` row, `action='reindex.cleared'`, in the same batch (`runBatch`), attributed to the admin. See §26.1 for why the scheduled-deletion summary-row allowance does not reach it. Since AECI-1185 Done asks whether the operator requested indexing, and the DELETE requires `?outcome=requested|not_requested`. A `requested` clear also writes one `gsc_manual` row to `recrawl_submissions` with the row's causes, in the same batch, and the audit row carries `metadata.outcome` and `metadata.batchId`. A `not_requested` clear writes no submission row. Either is the operator's account of what they did, never evidence that Google indexed the page.
>
> **New metric `aeci.gsc_recrawl.queued`**, tagged `source:promote` or `source:vendor` — both writers emit it, so split the series by `source` before reading it. `docs/OBSERVABILITY.md` carries the catalogue entry and the one behaviour change this causes to the existing IndexNow refusal alert.

> **Trade URLs are publication-gated (AECI-546).** `/trades/:slug` joins the submit set only when the term clears `TRADE_PUBLISH_MIN_PRODUCTS` (§5.5a) — pinging an indexing service for a page that serves `noindex` is the same correctness bug the "provision `INDEXNOW_KEY` only at launch" rule prevents. Because `affectedUrlsForPromote` is pure over the promote response (which carries no `product_count`), the handler resolves the floor with one grouped count **after** the batch commits (`apps/api/src/routes/promote-trade-publication.ts`) and hands the single result to both re-crawl arms (the IndexNow buffer, and since AECI-945 the Google worklist). The `/trades` **index** is submitted whenever any trade is touched at all, published or not: it renders live per-term counts and gains or loses a tile on a floor crossing, and trades are find-only so the "a term was created" trigger that covers the sibling index pages can never fire for them. This supersedes AECI-542's blanket exclusion, which deferred the decision here.

> **SEO-tool crawlers are blocked in `robots.txt` (AECI-747).** `SemrushBot`, `AhrefsBot` and `MJ12bot` each get a
> `Disallow: /` group (`apps/web/src/server/robots.ts` → `BLOCKED_SEO_CRAWLERS`). In August 2026 SemrushBot alone made
> **4,698 requests across 1,644 distinct paths** — wider coverage than Googlebot or Bingbot — including 1,265
> integration-PAIR pages, the most expensive route we serve. It returns no visitors and no index placement. This is
> voluntary compliance, not a control: a scraper that ignores `robots.txt` needs the WAF, which **shipped to production
> on 2026-09-03** (AECI-659 — `docs/waf-rate-limits.md` "Deployed state"). `GPTBot` / `OAI-SearchBot` are deliberately
> NOT blocked in `robots.txt` — AI answer surfaces are a real distribution channel for a directory. **`robots.txt` was
> not the whole story (AECI-800):** the zone-level `Block AI bots` toggle was returning `403` to those same crawlers at
> the edge until 2026-09-09, so the intent above was not what production actually did. Those settings are dashboard-only
> and unreachable from a WAF rule — `docs/waf-rate-limits.md` §3b is the record.
>
> **REMOVED (AECI-747, 2026-09-01).** The **Google Indexing API** ping shipped in AECI-263 and was deleted after Google's own
> documentation confirmed the API accepts **only** `JobPosting` and `BroadcastEvent` URLs — neither of which AECi publishes, so
> every submission we made was discarded. IndexNow (Bing/Yandex) remains as the only automated push channel.
>
> **Why the buffer exists — the 2026-09 rate-limit outage (AECI-826).** Every production IndexNow submission
> visible in PostHog — 23 attempts across 2026-09-07 to 09 — returned HTTP **429 TooManyRequests**, with no
> successes at all. Per-request URL count was never the constraint (IndexNow accepts 10,000 per request; our
> largest carried 107). **Request frequency was**: one promote fired one request, and a bulk curation session
> — which is how the operator actually works, vendor by vendor — burst eleven inside seven minutes on
> 2026-09-07. The buffer collapses any number of promotes into one submission per twenty minutes, a ceiling of
> **72 ticks** a day, and far fewer in practice because an empty buffer makes no request at all. *(One a
> day since AECI-1136; see the last note in this section.)* It also
> dedupes: `url` is UNIQUE, so a product promoted twice inside one window is submitted once, which the
> per-promote design could not do at all.
>
> **Ticks are not requests, and this paragraph used to say "72 requests" (corrected 2026-09-10, AECI-833).**
> A throttled tick costs exactly one request, because `isRetryableStatus` does not retry a bare 429. Only a
> 5xx, a transport error, or a 429 naming a `Retry-After` inside ten seconds can cost up to three — so 216 a
> day is the absolute worst case and not the throttled one. The full table is in
> `docs/POST_LAUNCH_MONITORING.md` §3 and the reasoning is ADR 0025's 2026-09-10 amendment.
>
> Two things the fix does NOT settle, and both are deliberate:
>
> - **How far back the failure goes is unknowable.** The metric series starts the day production received the
>   PostHog-only build (`44aba9cf`, 2026-09-07); everything before that went to Datadog, which AECI-651
>   decommissioned. Chronic-since-launch and recent-burst remain equally consistent with the evidence. Neither
>   is asserted here.
> - **The key value is still unverified.** A 429 throttles *before* IndexNow fetches `<key>.txt`, so a wrong key
>   looks identical from our side to a rate limit. Rotation is the only route to a known value
>   (`docs/runbooks/launch-cutover.md` §2a), and until a submission returns 2xx, "Bing discovery is handled" is
>   still unsupported.
>
> **Once a day, highest tier first (AECI-1136, 2026-09-28).** Prod PostHog for 2026-09-22 to 2026-09-28 showed
> every refusal was a single-attempt HTTP 429, about 60 to 70 a day, and the only accepted submissions were the
> first tick after 00:00 UTC. A 1,287-URL request was accepted, so Bing throttles request frequency, not size.
> Ruling 2026-09-28 (Chris): daily send, tiered by the GSC reason-to-tier map, highest tier first with tier 4
> last, no artificial cap below IndexNow's 10,000-URL limit. So:
>
> - The drain runs at **`5 0 * * *`** and sends up to **10,000 URLs in one request**, read from the database in keyset
>   pages of 2,000 (sized for D1's ~1 MB response cap; the page size stays until phase 4, AECI-2648).
> - `indexnow_queue.priority` holds the tier (`DATABASE_SCHEMA.md` §9.6). The tier comes from the Google table
>   above: `indexNowEntriesByTier` gives each IndexNow URL the tier of the Google entry for the same URL, and 4
>   when there is none (hub and facet pages). A second event on a queued URL may raise its tier, never lower it,
>   and never refreshes `queued_at`. Since AECI-1130 a hub or facet page is queued only when its list of
>   entries changed, so tier 4 holds far fewer of them.
> - Read order is `priority ASC, queued_at ASC, id ASC`. The drain deletes exactly the ids it read, 100 per
>   statement, in the same batch (`runBatch`) as the summary audit row.
> - The cost is latency: up to a day instead of up to 20 minutes. The seven-day expiry is unchanged and now
>   means seven daily attempts. ADR 0025's 2026-09-28 amendment is the record.
>
> **Fewer URLs, no quick resend (AECI-1130, 2026-10-16).** Bing refused every daily request from 2026-10-13 with
> a 429, which IndexNow also uses for "potential spam". Bing Webmaster Tools showed 5.1K URLs submitted and 84
> crawled. Two rules answer it, recorded in ADR 0025's 2026-10-16 amendment:
>
> - **A hub or facet page is queued only when its list of entries changes.** Promote queues `/products` only for
>   a `created` product, and a `/{categories|audiences|phases}/{slug}` page only when the term or the product
>   was `created`. A vendor product edit never queues `/products`, and queues facet pages for the terms joined or
>   left, not the ones kept. Trade URLs are unchanged on both paths. The cache purge is unchanged. Known miss: a
>   promote that moves an existing product between categories queues no facet page; the sitemap covers it.
> - **A URL IndexNow accepted in the last `INDEXNOW_RESEND_MIN_DAYS` (7) days is deferred, not sent.** It stays
>   queued with its causes and goes out on the first drain after the window. The `aeci.indexnow.deferred`
>   gauge counts what is held. The expiry is two days longer than the hold (AECI-2437), so a held
>   row gets at least one daily send after its hold ends before the sweep can drop it.
>
> **The evidence that it is fixed is `aeci.indexnow.submit{outcome:ok}` going non-zero in
> production** (`source:cron` until AECI-1476, `source:runner` since), not this paragraph. Three secondary guards ship with it: a bounded retry with backoff in the
> transport, gated since AECI-833 so it fires on an isolated fault and never on a bare rate limit
> (`isRetryableStatus`, `apps/api/src/lib/indexnow.ts`), a staleness sweep (nine days since AECI-2437) so a prolonged outage
> cannot grow the table without limit, and a PostHog alert on a sustained failure ratio — the check whose absence let this run silent
> for at least three days (`docs/OBSERVABILITY.md`, `docs/runbooks/alerts.md`).
>
> **Corrected 2026-09-09 (AECI-799).** The sentence that stood here — "Google has **no push channel** for our content types" —
> was true of the *automated* pipeline and false in practice. Google has no automated push channel; it has a **manual** one, and
> we have been using it since launch. The operator runs **URL Inspection → Request Indexing** in Search Console after a promote
> that adds or materially changes public pages (`docs/environments.md` → "Request indexing by hand (Google)").
> So the two engines are fed differently and deliberately: **Bing/Yandex automatically via IndexNow, Google by a person**, on top
> of the sitemap and the crawlable hub pages (AECI-746). Read this paragraph as "the Google push is a human step, and it is
> unmonitored", not as "nothing pushes to Google". Historical text follows.
>
> **Half of that correction expired on 2026-09-14 (AECI-945 / AECI-946).** The Google push is still a human step and always
> will be. It is no longer **unrecorded**. The writes that need it now queue themselves into `gsc_recrawl_queue`, and the depth
> of that queue is a badge in the admin nav. So "working from memory after a promote" is replaced by "work the list until
> Google's quota stops you". The word that stays true is *undelegated*. Nothing does the Search Console step but a person, and
> nothing alerts when they stop. See `docs/runbooks/alerts.md` for why an unworked-queue alert was considered and declined.
>
> **Amended 2026-10-05 (AECI-1236): the inspection step is automated.** The request is still a human step.
> The Google list is no longer only a worklist a human drains, because a daily cron now closes the rows Google has already
> caught up on. The `gsc-inspect` cron (`0 13 * * *`, `apps/api/src/lib/gsc-inspect-job.ts`) asks Search Console's read-only URL
> Inspection API about each queued URL. It closes a row only when the verdict is `PASS` and Google's last crawl is strictly
> after the row's `last_changed_at`. A failed fetch is tagged `page_fetch_failed` and kept. The row stays ranked, never
> filtered, and nothing ages out. Every cleared row is listed in the batch's summary audit row (§26.1). The gate is
> `GSC_SA_KEY_JSON` plus the existing `INDEXNOW_KEY` and `PUBLIC_SITE_URL`. "Nothing does the Search Console step but a person"
> now reads as "nothing does the Request Indexing step but a person". See ADR 0031's 2026-10-05 amendment.
>
> ~~**Implemented (AECI-263):** the **Google Indexing API** ping is an additional best-effort `waitUntil` consumer in the same post-commit block, reusing the SAME affected-URL set (`affectedUrlsForPromote`, no second deriver). The transport (`apps/api/src/lib/google-indexing.ts`) signs an RS256 service-account JWT with `jose`, exchanges it for an OAuth access token, then `urlNotifications:publish`-es each URL (`URL_UPDATED`) — pure, never throws, failures recorded to Datadog (`aeci.google_indexing.submit` + `aeci.api.promote.google_indexing_failed`), never blocking the write. Gated on `GOOGLE_INDEXING_SA_EMAIL` + `GOOGLE_INDEXING_SA_PRIVATE_KEY` + `PUBLIC_SITE_URL`, provisioned **only at launch** alongside IndexNow (a missing cred → graceful no-op). It stays best-effort because Google officially supports only `JobPosting`/`BroadcastEvent`; the sitemap `<lastmod>` (§20.5 step 5) remains the primary discovery path.

> **The send moved to a GitHub Actions runner (AECI-1476, 2026-10-27).** From the API Worker, IndexNow refused the one daily request with HTTP 429 on most days. A one-shot probe from a GitHub-hosted runner (run 40286642092) got a 200 the same UTC day. Cloudflare Worker egress IPs are shared with every other Worker, so the limit was not ours. Only the outbound POST moved. The Worker keeps every decision and every ledger write. ADR 0025's 2026-10-27 amendment is the record.
>
> - **00:05 UTC, the cron** (`indexnow-drain`, `runIndexNowHousekeeping`). It expires rows past the nine-day window and emits the `pending` and `deferred` gauges and the `aeci.indexnow.drain` heartbeat. It never reads a drain set and never calls IndexNow.
> - **00:20 UTC, the runner** (`.github/workflows/indexnow-send.yml`, `apps/api/scripts/indexnow-runner.ts`). It calls `POST /api/internal/indexnow/batch`, which reads the drain set exactly as before: `priority ASC, queued_at ASC, id ASC`, up to 10,000 in keyset pages, resend window applied, retired slugs filtered last. Retired rows are consumed there, delete plus an `indexnow.drained` audit row with `reason: 'retired'`, in one batch. The route mints the `batchId` and returns the URLs, their queue ids and the public host, key and key location. The runner sends them in one `callIndexNow` request and posts the status to `POST /api/internal/indexnow/batch/:batchId/result`.
> - **The result route** is idempotent on `batchId`: if any `recrawl_submissions` row carries it, or its `indexnow-send` `job_runs` row exists, it writes nothing. It re-reads the posted ids from `indexnow_queue` and ignores any no longer there, so the tiers come from the rows. On a 2xx it writes the log rows, the cause copy, the delete, the orphan sweep and the audit row in one batch (`runBatch`). On a refusal it writes the log rows in a best-effort batch of their own and deletes nothing. With `attempts: 0` it logs nothing. Every non-replayed result then writes one `job_runs` row, job `indexnow-send`, whose `detail` names the `batchId`, outcome, status, attempts and counts, and the reason on a refusal. That row is the durable record of a refused batch, which has no audit row (ruling 2026-10-27). A failed `job_runs` write changes neither the response nor the ledger.
> - **Auth.** Both routes take `Authorization: Bearer <INDEXNOW_RUNNER_TOKEN>`, a production-only Worker secret pushed by `promote-to-prod.yml`. They are not rate-limited (`docs/waf-rate-limits.md` §6.2). Staging and demo have no `INDEXNOW_KEY`, so the batch route answers `{ skipped: 'no_creds' }`. Contracts: `API_CONTRACTS.md` §6.12a.
> - **Telemetry.** `aeci.indexnow.submit` and `aeci.indexnow.submitted_urls` now carry `source:runner`. The batch route emits `aeci.indexnow.batch{outcome:ok|empty|skipped}` on every authenticated call. It is the runner's liveness heartbeat in the CI sweep, because the refusal alert needs three submissions in 72 h and a runner that stopped calling makes none.

### 20.3 Structured data (Schema.org JSON-LD)

Embedded in `<head>` on relevant pages:

- **Products** — `SoftwareApplication` with `aggregateRating` (once ≥5 reviews), `offers`, `description`
- **Vendors** — `Organization` with `address`, `foundingDate`, `url`
- **Integrations** — `WebPage` with rich description; no perfect schema.org type exists
- **Home** — `WebSite` with `SearchAction` for Google sitelinks search box, plus a publisher `Organization` (whose `logo` is the square stacked logo, `/branding/stacked-logo-512.png`, the same mark as the Google OAuth consent screen; `branding/logo-construction.md` §The stacked logo)
- **Reviews** — `Review` nested in `SoftwareApplication`
- **Vendor program** (`/vendor-program`, AECI-1431) — a `Service` for the Managed plan with one per-product `Offer` per billing interval. `VENDOR_PROGRAM_PAGE_SPEC.md` §2.3

Generates rich results in search once data accumulates (star ratings in Google results, etc.).

> **Site name in Google results (2026-10-15):** Google shows a site name above each result. It picks it from the home `WebSite.name`, then `WebSite.alternateName`, then `og:site_name`, `<title>` and headings, and falls back to the bare domain when unsure. It showed `aecintegrations.com` even though the home was crawled on 2026-10-13 with `name` in place. So the home `WebSite` also carries `alternateName: ["AECi"]` (`SITE_ALTERNATE_NAMES` in `apps/web/src/app/core/meta.helpers.ts`), and every page carries a static `og:site_name` of `AEC Integrations` from `apps/web/src/index.html`. The `og:site_name` value and the `<title>` brand must stay identical to `SITE_NAME`. Do not change the home `<h1>` for this; the title and logo carry the brand. Recovery steps are in `docs/runbooks/gsc-reindex.md` §Home page and site name.

> **Home JSON-LD at launch (AECI-276):** the home emits **only** the `WebSite` (with `SearchAction`) + publisher `Organization` — **no** site-level `aggregateRating`/`Review`. Nothing is dual-vendor-verified at Stage 1 (§1 out-of-scope) and the launch review corpus is not an honest basis for star ratings, so org/home aggregate review markup is deliberately withheld until it is genuinely supported. Product-level `aggregateRating` still appears per its own ≥5-review threshold above.

### 20.4 OpenGraph and Twitter Card meta tags

Every product, vendor, and integration page includes:

- `og:title`, `og:description`, `og:image`, `og:url`, `og:type`, `og:locale`
- `twitter:card` (`summary_large_image`), `twitter:title`, `twitter:description`, `twitter:image`

`og:locale` is derived from the active `@angular/localize` locale (`LOCALE_ID`), converted to OG's `language_TERRITORY` form by `ogLocaleFor` in `apps/web/src/app/core/meta.helpers.ts` (`en-US` → `en_US`). It is never hardcoded, so a second locale build emits its own value (AECI-786).

Every page, not just entity pages, also carries `og:site_name` (`AEC Integrations`). It is static in `apps/web/src/index.html` because it never varies by page or locale (§20.3, site name). A unit test pins it to `SITE_NAME`.

`twitter:site` is not emitted. AECi has no X account, and a placeholder handle would be false (AECI-786). When an official handle exists, add it to `buildOgTags`.

Dynamic OG image generation (via Cloudflare Workers + Satori) deferred to a Stage 1.x iteration. At launch, OG image is the entity's logo on a branded background, generated server-side or pre-rendered.

> **Implemented — home share card (AECI-276):** the **home** (`/`) does not use the default fallback card. It ships a dedicated, pre-rendered **1200×630 PNG** share card (`apps/web/public/branding/home-og.png`, served at `/branding/home-og.png`), and `setHomeMeta` (`apps/web/src/app/core/meta.service.ts`) points `og:image` + `twitter:image` (with `og:image:alt` / `twitter:image:alt`) at it as an **absolute** URL — the home is the highest-value share surface ("buyers send the link to colleagues"). The card is light-editorial and **evergreen** (no live numbers, so the static asset never goes stale); regenerate from `apps/web/scripts/home-og-template.html` via `pnpm --filter @aeci/web og:home` (a manual Playwright-render dev tool, not in CI). Every other page without its own card falls back to `DEFAULT_OG_IMAGE`, a rendered 1200×630 PNG (`/branding/default-og.png`, regenerate via `pnpm --filter @aeci/web og:default`) that replaced the SVG monogram in AECI-783. Every share image is emitted absolute and never as SVG (`resolveOgImage`, `STAGE_1_PHASE_2_SPEC.md` §9.1). **Per-entity** product/vendor OG cards remain a separate effort. The home `Organization` JSON-LD `logo` (§20.3) intentionally stays a square mark, not the share card. Since 2026-10-12 that mark is the stacked logo (`SITE_LOGO`), not the monogram.

### 20.5 Single write-event pipeline

A single write to products, vendors, or integrations triggers all downstream consumers via one event handler in the API Worker:

1. Database update
2. Algolia incremental sync (real-time in Stage 2; daily batch in Stage 1)
3. Cloudflare cache invalidation via `POST /admin/purge` with the relevant `Cache-Tag` list (see `docs/CACHE_STRATEGY.md` §5)
4. Search-engine re-crawl buffering for affected URLs. **Two arms since AECI-945**: `indexnow_queue` for Bing and Yandex, drained once a day (AECI-1136; `*/20` before), sent since AECI-1476 by a GitHub Actions runner at 00:20 UTC through two token-gated internal routes, and `gsc_recrawl_queue` for Google, drained by a person on `/admin/reindex`. The arms take **different URL sets**, because IndexNow has no daily quota while Request Indexing is quota-capped (§20.2). IndexNow still announces a hub or facet page only when its list of entries changes, since AECI-1130. Both are tiered by the same map since AECI-1136. **Since AECI-1184 each arm also records why a URL is queued**: one `recrawl_queue_causes` row per write per URL, naming the audit row, the vendor and its product for a vendor write, or the job id for a promote. The drain copies them onto the submission log (`recrawl_submission_causes`, `DATABASE_SCHEMA.md` §9.6b), so a vendor can later see which of its edits each submission answered. Cause writes are best-effort like the buffers. A cause queued between the drain's read and its commit is copied onto that run's submission, which is the documented limit
5. `updated_at` bumped → reflected in next sitemap fetch

Built as one function call so adding new consumers later (Slack notifications, vendor email alerts in Stage 2) is trivial.

> **Step 5 is the floor under step 4, and that is what lets step 4 fail open.** Every consumer in step 4 is best-effort and swallows its own error. A missed buffer costs discovery latency, not correctness, precisely because the sitemap's `<lastmod>` still moves. A vendor write moves it too, since every vendor write stamps `products.updated_at`.

> **The pipeline has two writers, not one (AECI-944).** It was written for `POST /api/promote`. Since vendors hold seats, `afterVendorWrite` (`apps/api/src/routes/vendor-shared.ts`) runs steps 3 and 4 for eight vendor-portal endpoints, and step 5 falls out of the write itself. Step 2 is the one consumer a vendor write does **not** run inline. Vendor edits reach the index through the nightly sync instead, which selects rows by `updated_at` window, so step 5 is what carries them. The hook lives on the shared tail rather than on each handler, which is the "one function call" property above holding up under a second caller.

### 20.6 Canonical URLs

Every page emits a `<link rel="canonical">` tag. Pages reachable through query parameters (filtered listings, search results) canonicalize to the unfiltered version to prevent duplicate content issues.

> **Amended by AECI-803 (2026-09-09) — `page` is the one exception.** The rule above still holds for
> `sort`, the four facet ids, and every tracking param, but **not** for pagination. `/products?page=2`
> and `/{categories,audiences,phases,trades}/:slug?page=2` now emit a **self-referential** canonical:
> a paginated series wants a self-canonical per page, and pointing page 2 at page 1 can suppress
> crawling of what page 2 holds. Those five routes are the only ones that read `?page=`. The
> governing contract, including why facets and sort stay stripped and why the allowlist is coupled to
> `LISTING_CACHE_KEY_PARAMS`, is **`STAGE_1_PHASE_2_SPEC.md` §9.1a**, which supersedes this paragraph
> where they differ.

### 20.7 404 page

Useful 404 — search box, top categories, "you might be looking for these" links derived from the requested path. Logged with the source URL so broken inbound links can be redirected.

### 20.8 Robots.txt

Allows all crawlers. Disallows `/auth/*`, `/account`, `/admin/*`, `/api/*`. Sitemap reference points to `/sitemap.xml`.

A comment line points at `/llms.txt`, the index for AI assistants, and every public page has a Markdown copy at `/x.md` (AECI-785, AECI-1433; `docs/STAGE_2_5_SPEC.md` §7.3).

---

## 21. Accessibility

WCAG 2.1 AA compliance is a build-time concern, not a pre-launch checklist item.

### 21.1 Build practices

- Spartan UI components inherit a11y from Angular CDK primitives (focus management, ARIA attributes, keyboard navigation)
- All interactive elements reachable via keyboard
- Visible focus indicators on all focusable elements (Tailwind `focus-visible:` utilities)
- Form fields have associated `<label>` elements; placeholder text is not a substitute for labels
- Images have meaningful `alt` text (logos use vendor/product name; decorative images use `alt=""`). A logo that identifies an entity on a detail page (the product, vendor and pair heroes, and the product page's vendor card) takes `logoAlt(name)` from `LogoOrInitial`. Inline row icons, list cards and avatars stay `alt=""`. Bing's site scan counts an empty `alt` as missing. We accept that report on those rows, because a real alt would repeat each name for screen readers (AECI-1569).
- Heading hierarchy is logical (one `<h1>` per page, no skipped levels)
- Color is never the sole means of conveying information (icons + text, not just color states)

### 21.2 Color contrast

Brand tokens validated against WCAG AA contrast ratios:

- Forest `#1E3A2F` on Bone `#F5F2EA` — passes AA for normal text
- Clay `#E89668` on Bone — does NOT pass AA for normal text; only used for large text or graphical elements
- All text/background pairs verified before launch and on any palette change

### 21.3 Testing

- Automated: `axe-core` integrated into Cypress or Playwright e2e tests
- Manual: keyboard-only navigation through full review submission flow
- Manual: screen reader testing on home page, product page, and review submission (VoiceOver on macOS, NVDA on Windows)
- Lighthouse Accessibility score ≥95 enforced in CI

### 21.4 Future considerations

- Reduced motion support via `prefers-reduced-motion` media query
- High contrast mode support via `forced-colors` media query
- Multi-language readiness (Section 7a) inherently supports right-to-left languages — layout uses logical properties (`margin-inline-start`, not `margin-left`) where applicable

---

## 22. Content Moderation Operations

> **Source of truth for the admin surface as a whole: `docs/ADMIN_PANEL_SPEC.md`** (Phase 8.3,
> epic AECI-572). This section governs the **moderation** screens only. From AECI-576 the `/admin`
> area is the **operator console**: its `h1` reads "Admin", its nav is grouped into **Insights** /
> **Catalog** / **Operations**, and `/admin` redirects to `/admin/overview` rather than to the
> review queue. The moderation queues described below are unchanged and now live under
> **Operations**. For the information architecture, the read-API surface, the charting rules and
> the non-functional requirements that govern every admin screen, read that document, not this
> section. Nav entries appear only when their screen ships, so the group list grows over the epic.

### 22.1 Moderation queue

- Admin dashboard at `/admin/reviews` shows pending reviews with:
  - Product name, reviewer email, submission timestamp, queue age
  - Full review content
  - One-click approve / reject buttons
  - Rejection reason field (required on reject)
- Sortable by queue age, product, reviewer
- Status tabs: Pending (the default), Approved, Rejected, Removed (AECI-1643), Withdrawn (AECI-2339)
- **Remove a published review** (AECI-1643, ruled 2026-11-09). An admin may move an `approved` review to `removed`, as the Review Guidelines promise. A reason is required, the screen asks for a second confirm, and removal is final. The review leaves the product page with its vendor replies and updates, and the product's counts are recomputed. After commit the reviewer is emailed the reason (`review-removed`, AECI-2331, ruled 2026-12-02), which the Review Guidelines promise. A reviewer with no account or no address is skipped. No vendor is emailed. The reviewer also sees "Removed" and the reason on `/account`. `removed` is not `archived` (§17). `ADMIN_PANEL_SPEC.md` §5.21 is the contract
- **Withdraw a review at the reviewer's request** (AECI-2339, ruling 83, 2026-12-03). A reviewer who emails support can have their own review taken down. An admin moves a `pending` or `approved` review to `withdrawn`, with a required internal note that names the request. The note is never shown to the reviewer. The reviewer is emailed a confirmation with no reason (`review-withdrawn`), and `/account` shows "Withdrawn" with the date. A published review leaves the product page with its replies and updates, its pending updates and replies are rejected, the counts are recomputed in the same batch, and each vendor that has claimed the product gets a feed notice. A withdrawal is not a removal: `removed_at` and `removal_reason` stay empty, so the removal record covers moderation only. `ADMIN_PANEL_SPEC.md` §5.21 is the contract
- "Pending count" badge visible in admin nav. **AECI-922 widened this to one badge per Operations queue** — pending reviews, open correction requests, open vendor claims — with their sum on the closed Operations category and on the header account menu. The Re-index queue added later badges its own entry only (2026-11-04). `ADMIN_PANEL_SPEC.md` §5.0c is the contract; the sum is only honest because `/admin/requests` became corrections-only, corrections and claims being two `kind`s of one `vendor_requests` table
- ~~Slack alert on each new submission to a dedicated `#moderation` channel~~ — **no Slack (Phase 6 decision, 2026-06-10).** New claim/correction requests create a Linear issue (Vendor Requests project) → Linear's native email notifications; new reviews surface via the admin pending badge. See `STAGE_1_PHASE_6_SPEC.md` §10.

### 22.2 Profanity filter

- Reviews scored for toxicity on submission via **Anthropic Claude** (Claude Haiku — AECI-258; supersedes the original Perspective API, which Google is sunsetting)
- High-toxicity scores flag the review in the moderation queue (not auto-reject)
- Saves moderation time by surfacing the worst content first
- Flagged reviews show toxicity score in admin UI

### 22.3 Reviewer ban system

- `profiles.banned_at` and `profiles.ban_reason` columns (added to schema)
- Banned users:
  - Cannot submit new reviews (API rejects with explanation)
  - Their existing approved reviews remain visible but flagged internally
  - Cannot create new accounts with the same email (Supabase Auth enforces)
- Bans are applied manually by admins via direct SQL or admin UI
- A ban may also reject the person's pending reviews, review updates and vendor replies in the same write, with a fixed reason (AECI-1949, 2026-11-26). The admin chooses it on the ban form. `ADMIN_PANEL_SPEC.md` §5.8 owns the behaviour
- "Repeat offender" pattern: if a user's third review is rejected, prompt admin to consider a ban

### 22.4 Review duplicate detection

- `POST /api/reviews` rejects a submission when the reviewer already has a review of the same product. The answer is `409 REVIEW_DUPLICATE` (`API_CONTRACTS.md` §6.6). There is no edit path.
- Every status except `archived` counts, so a `rejected` review also blocks a second one (AECI-1257), and so does a `removed` one (AECI-1643) and a `withdrawn` one (AECI-2339). The reviewer reads the rejection or removal reason on `/account`. A withdrawn review cannot be re-posted, because the unique index is unchanged.
- An app-level pre-check catches the common case. The partial unique index `reviews_unique_per_user_product` catches a race, and its UNIQUE violation also maps to the 409.
- The web app checks first, in the browser after hydration. The review CTA reads "You've already reviewed this" and links to `/account`. The review form shows a "You've already reviewed this product" notice with a link to `/account` instead of the form. The 409 is the backstop when that check fails or is skipped.
- An approved review is never edited. Its author adds a dated, pre-moderated update instead, and the original stays as published (§4.7a, AECI-1613).

### 22.5 Vendor request moderation

- Claim requests with mismatched email domain (e.g. `gmail.com` claiming Procore) are flagged in Linear with a `domain-check-pending` label
- Linear workflow ensures these get manual scrutiny before approval
- Correction requests are reviewed but not auto-applied — admin reviews the suggested change and edits the source data directly

---

## 23. Data Hygiene

### 23.1 Daily data quality job

Cloudflare Worker runs daily at 04:00 UTC. Checks for:

- Products with no associated vendor
- ~~Products with `promotion_status='ready'` for >30 days without promotion to live~~ **Replaced 2026-09-13 (AECI-592)** — see the amendment below
- ~~Integrations with broken source or target product references~~ **Replaced 2026-09-13 (AECI-592)** — see the amendment below
- Every `products` and `vendors` row reads `promotion_status='promoted'` (AECI-592, severity `error`)
- Vendors with no products
- Reviews with `reviewer_id=null` but no `anonymized_at` timestamp (data integrity check)
- Stale `stats_cache` rows (older than 48 hours, indicating stats pipeline failure)
- Duplicate vendor candidates (same `company_name` ignoring case and whitespace)
- Duplicate product candidates (same `name` within the same vendor)
- Indexable pages sharing a `<title>`: products or vendors whose names match ignoring case, products across vendors (AECI-1056, severity `warn`)
- Product and vendor pages that fall to the site-wide default meta description (AECI-1056, severity `warn`)
- Brandfetch logo URLs returning 404 (sample check, not exhaustive)
- Algolia index drift (record count mismatch with the app database)
- Vendors whose `verified` flag disagrees with their entitlement (AECI-609, severity `error`)
- A live taxonomy term in any of the five tables with a NULL or blank `description` (AECI-962, severity `error`)
- Full-document arrivals missing their network metadata `cf_asn` (AECI-868, severity `error`)
- Mailing-list signups missing their network metadata `asn` (AECI-876, severity `warn`)
- Public outbound links the weekly `link-check` found dead on two consecutive runs (`outbound_links_dead`, AECI-1060, severity `warn`), and the links failing with a 5xx or a timeout on two consecutive runs (`outbound_links_unverifiable`, severity `info`, AECI-2515; a bot block is never listed). Report only. `DATABASE_SCHEMA.md` §9.19

> **Amendment (AECI-592, 2026-09-13) — two checks retired, one invariant guard added.**
> The two struck lines above were **unreachable**, and had returned zero rows on every run
> since they shipped. `POST /api/promote` is the app database's only INSERT path into `products` and
> `vendors`, and it hard-codes `promotion_status='promoted'` on all four of its branches;
> the promote payload carries no status field, so a caller cannot supply one; and retraction
> is a hard `DELETE` (`apps/api/src/lib/retract-product.ts`), not a status transition. So
> `'ready'`, `'retracted'` and `'rejected'` are review-app lifecycle stages that never cross
> the promote boundary, and no predicate keyed on them can ever match. A check that cannot
> fail reads as coverage, which is worse than a gap.
>
> They are replaced by **one** check that asserts the invariant which made them dead:
> `promotion_status_invariant`, severity `error`, covering both tables. Four shipped code
> paths reason from that invariant and every one of them fails *silently* without it —
> `ADMIN_PANEL_SPEC.md` §13 D6 (`products.created_at` as the exact first-promote timestamp),
> `lib/metrics-snapshot.ts`, `lib/metrics-backfill.ts`, and the `promotedAt` set-once
> rationale in `db/schema.ts`. The deliberate trade: the guard names the offending catalog
> row, not the integrations pointing at it — once a product is off-`promoted`, finding its
> edges is a follow-up query, not a second daily check.
>
> The roster has grown since, among others: AECI-962 added `taxonomy_missing_description`, which catches
> a live taxonomy term with no description — the shape promote's old find-or-create mint wrote, and
> the AECI-926 defect. Since AECI-1048 promote no longer mints, so the check now guards seed and manual edits. AECI-876 added `landing_cf_coverage`, the lead-capture sibling of
> `arrival_cf_coverage`. AECI-1715 added `browser_evidence_coverage`, the third telemetry check,
> over the browser report path. AECI-762 added `ai_crawler_rows_absent`, the fourth, which fires when
> AI crawlers stop reaching the site. AECI-1060 added `outbound_links_dead` and `outbound_links_unverifiable`, which read the weekly dead-link check's results. AECI-936 added `search_console_pull_missed`, `search_console_stale` and `search_console_gaps`, which watch the Google per-page pull. **`ADMIN_PANEL_SPEC.md` §14.1 is the enumerated inventory and the only
> place that states the count**; the bullets above are the roster and this paragraph deliberately
> no longer restates a number. It used to, which made two live counts that had to agree — the
> exact drift (nineteen sites in two months) the §14.1 rule exists to stop.

Output: email summary to Chris and Bill at 04:30 UTC. No automatic remediation — humans triage (exception: the Algolia index-drift check self-heals the orphan / negative-drift case; see the AECI-266 note below).

> **Amendment (2026-11-09) — the email sends only when there is something to read.** Production
> emails on an `error` or `warn` finding, or a check that failed to run. Demo emails on an `error`
> finding or a check that failed to run, never on `warn` alone. A clean run sends nothing. Every run is still stored in `job_runs` and shown on
> `/admin/system`. The rule is `shouldSendDataQualityDigest` (`apps/api/src/lib/data-quality-email.ts`);
> `docs/email.md` §Cron digests governs it.

> **Implementation note (AECI-140):** the "Algolia index drift" line item ships as the
> API Worker's scheduled (`scheduled`) handler — `apps/api/src/scheduled.ts`, a daily 09:00
> UTC (= 04:00 EST) cron registered per-env in `apps/api/wrangler.jsonc` (staging + production),
> trailing the 08:00 UTC incremental sync by one hour so it reads a settled index. (Decoupled
> from the 04:00 UTC slot of the broader §23.1 data-quality job, which remains unbuilt.) It compares
> promoted-row counts to Algolia object counts per entity and emits the `aeci.algolia.index_drift`
> gauge. Under ADR 0024 there is **no threshold alert**: the value half is a digest/dashboard read and the no-data half is the AECI-647 liveness sweep,
> not the email summary (the full §23.1 email + the other nine checks remain to be built). A
> report-only (dry-run) post-deploy check also runs in `deploy-staging` (CICD §3.2).
>
> **Self-healing update (AECI-266):** the daily 09:00 cron no longer stops at reporting — right
> after emitting the `index_drift` gauge it runs the orphan sweep (`apps/api/src/lib/algolia-orphans.ts`):
> browse every objectID per index, diff against the authoritative promoted-id set from the app database, and
> `deleteObject` the orphans (objects with no promoted row — what the incremental sync
> structurally can't see to delete). The sweep is **delete-only and safety-capped** (≤50 objects
> and ≤20% of an index per pass; a larger purge is refused and surfaced via
> `aeci.algolia.orphans_skipped_cap` for an operator to confirm with
> `db:reconcile-algolia-drift --apply --force`). It heals **negative** drift only.
>
> **Positive drift (records missing from the index) is only partly repaired by the 08:00
> incremental sync** — corrected by AECI-789. That sync is watermark-windowed, so a row last
> touched before the watermark is never re-pushed; the repair is a full rebuild with
> `ops:algolia-full-reindex` (`docs/runbooks/alerts.md` "Algolia index drift"). It replaced the datatool's `POST /api/reindex` (AECI-2637). The AECI-138 bulk sync this note
> once pointed to as the repair path never landed.
>
> **The sweep's authoritative id-set spans both delivered-tier tables** (`integrations` and
> `connector_evidenced_pairs`) since AECI-789 — `STAGE_1_5_SPEC.md` §13.5 sites 15 and 16. Every id
> that set omits is an object the sweep deletes.

### 23.2 Duplicate detection on submission

- Review submission blocks if duplicate detected (Section 22.4)
- Vendor request submission flags duplicates in Linear rather than blocking — sometimes legitimate (e.g. two different people from the same vendor claim independently)

### 23.3 Soft-delete and audit trail

- Reviews are never hard-deleted. A review of a later-rejected product becomes `status='archived'` (§17). An admin takedown of a published review becomes `status='removed'`, with `removed_at` and `removal_reason` (AECI-1643, §22.1). A review withdrawn at the reviewer's request becomes `status='withdrawn'`, with `withdrawn_at` and `withdrawal_note` (AECI-2339, §22.1)
- Profiles deleted via account deletion flow are hard-deleted, but their reviews persist with `reviewer_id=null` (GDPR-compliant anonymization)
- Vendor data changes are not versioned in Stage 1 — added in Stage 2 when vendors edit their own data
- Admin actions (review approval, ban application) logged with admin user ID and timestamp

### 23.4 Reconciliation between the review app and the app database

The **review app** is the curator workspace; the **app database** is the production read store. Reconciliation:

- Promotion from the review app into the app database is a manual curator action (status flip to `promotion_status='promoted'`) that pushes one way through `POST /api/promote`
- A daily 09:00 UTC GitHub Actions job (`.github/workflows/promote-strand-audit.yml`, AECI-796) reads the review app over its MCP and reports rows that promoted into the app database under an id the review app no longer resolves. It is **fail-closed** — a missing `AECI_MCP_TOKEN` exits 2 and goes red
- The broader count-drift check in the §23.1 data-quality job is **not built**. The only drift check running today is Algolia-vs-database (§23.1, AECI-140/266)
- No automatic sync in the other direction; curators control promotion timing

---

## 24. Development Workflow — Linear, GitHub, Claude Code

### 24.1 Linear setup

- **Workspace:** AEC Integrations
- **Team:** AECi (single team for the founding two; identifier `AECI` → issue IDs like `AECI-42`)
- **Projects** (within the AECi team):
  - `Stage 1 Build` — issues mapped to build order phases (Section 16)
  - `Vendor Requests` — incoming claim/correction requests from the site
  - `Stage 2 Build` — the Stage 2 spec + epic tree + buildable issues (renamed from the `Stage 2 Planning` placeholder; kicked off by AECI-282, see `docs/STAGE_2_SPEC.md`)
  - `Bugs` — separate from feature work
- **Cycles:** 2-week cadences enabled at the team level, aligned to build phases
- **Workflow states:** default Linear states (Backlog, Todo, In Progress, In Review, Done, Cancelled) used across all projects. Vendor Requests uses labels to disambiguate workflow nuances within the same state set.
- **Labels** (workspace-level):
  - Cross-cutting concern: `frontend`, `backend`, `infra`, `data-model`, `seo`, `a11y`, `i18n`, `moderation`, `theme`, `blocker`
  - Issue type (Linear defaults, kept alongside the concern set): `Bug`, `Feature`, `Improvement`
  - Vendor Requests specific: `claim`, `correction`, `domain-check-pending`
  - Vendor Requests label group (replaces a custom `Domain Match` select field): `domain-match:yes`, `domain-match:no`, `domain-match:pending`
- **Issue conventions** (in place of native custom fields — Linear has no generic custom-field feature on any plan tier; verified against the live workspace UI and the public GraphQL schema):
  - Every issue description opens with `**Spec section:** §X.Y (docs/SPEC_NAME.md)`. **Superseded — the grammar, the `n/a` form and the current template set are `docs/linear-issue-conventions.md` (AECI-601).** Two of the four templates named here were retired on 2026-09-11: `Vendor Claim Template` and `Correction Request Template`, both superseded by the Phase 6.4 form→Linear pipeline, which authors those tickets from code. `Build Issue Template` and `Bug Template` survive. The `**Plan file:**` line is no longer written — plans live in the Conductor workspace, not `.context/plans/`
  - Acceptance criteria captured in issue description as markdown checklist (Linear-native)
  - Dependencies captured via Linear's native issue relations (blocks/blocked by)
- **Vendor Requests intake fields** (written by n8n into the issue, not Linear custom fields):
  - `Submitter Email`, `Source URL` — embedded in the issue description body by the n8n workflow; `Source URL` is additionally posted as a Linear attachment so it renders as a clickable card
  - `Domain Match` — set via the `domain-match:*` label group above (single-select by virtue of being a label group)

### 24.2 Linear ↔ GitHub integration

Linear's GitHub integration is best-in-class for issue trackers — it's a primary reason for selecting Linear over alternatives.

- Branch naming: Linear generates branch names from issue IDs (e.g. `aeci-42-product-page-skeleton`) via the "Copy git branch name" action
- PR descriptions auto-link to issues; `Closes AECI-42` keyword auto-closes the issue on PR merge
- Status changes flow both directions: opening a draft PR moves the issue to In Progress; merging moves it to Done
- Status updates posted to Slack `#dev` channel via Linear's Slack integration

### 24.3 Claude Code workflow (manual)

Stage 1 uses Claude Code manually against Linear issues. No parallel agent orchestration — one issue at a time, one agent at a time, human in the loop on every PR.

**Workflow:**

1. Issue created in Linear with title, description, acceptance criteria, spec reference
2. Issue assigned and pulled by a human (Chris or Bill)
3. Claude Code session started with:
   - The Linear issue ID and full description
   - The relevant spec section pasted in or referenced
   - The Figma frame URL if applicable
4. Agent works against the issue, opens a PR
5. PR includes Linear issue ID in description for auto-close on merge
6. CI runs: type checks, axe-core a11y, Lighthouse budgets, deploy smoke tests
7. Human review and merge
8. Linear issue auto-closes via GitHub integration

### 24.4 Issue quality standards

Whether work is done by Claude Code or by hand, every Linear issue should have:

- **Clear scope** — one capability, not a phase (e.g. "Implement product page header component" not "Build product page")
- **Spec reference** — which section of `STAGE_1_SPEC.md` governs the work
- **Acceptance criteria** — testable, specific (e.g. "Component renders product name, logo, vendor link, category badges; matches Figma frame X; passes axe-core")
- **Dependencies** — explicit links to prerequisite issues
- **Test expectations** — what unit/integration tests the PR should include

The build order in Section 16 is too coarse-grained for direct work. Each checkbox decomposes into 3–10 focused Linear issues.

### 24.5 Future parallelism

If parallel AI development becomes valuable later, options:

- **Conductor** — orchestrates parallel Claude Code agents across git worktrees, with Linear as the issue source. Linear is its primary supported issue tracker; setup is direct. Worth evaluating once the build pace requires parallel work streams.
- **Git worktrees + manual Claude Code sessions** — spin up multiple worktrees yourself, run separate Claude Code sessions per worktree. No orchestrator, fully manual but gets you parallel work.

Not pursued in early Stage 1. Single-agent workflow is sufficient for the foundation phases. Revisit when issue volume warrants parallelism.

### 24.6 Spec as source of truth

The spec file `STAGE_1_SPEC.md` is committed to the repo root. Every Linear issue references its governing section. When design decisions change:

1. Update the spec first (PR with rationale in commit message)
2. Update or create Linear issues referencing the new spec section
3. Subsequent work follows the updated spec

This prevents drift between human decisions and AI-generated code.

---

## 25. Design Workflow — Figma

### 25.1 Figma file structure

Three files, all under the AEC Integrations team in Figma:

- **`AEC Integrations — Design System`** — single source of truth for visual design
  - Color styles (light theme tokens from Section 2a.2; dark tokens not shipped — AECI-226; reintroduction dropped, §2a.1)
  - Text styles (heading sizes, body sizes, weights)
  - Spacing tokens (matching Tailwind's spacing scale)
  - Component library (buttons, cards, forms, badges, inputs — mirrors Spartan UI primitives)
  - Iconography reference (Lucide icons, project-approved subset)
- **`AEC Integrations — Stage 1 Pages`** — page-level designs
  - One frame per page, mobile + desktop variants
  - Home, product page, vendor page, search results, review submission, integration detail, listing pages, legal pages
- **`AEC Integrations — Marketing / About`** — non-product pages
  - About, Contact, press kit, social OG image templates

### 25.2 Tier

Free Starter tier sufficient to begin (3 files, unlimited collaborators). Upgrade to Professional ($16/editor/month) when feature collaboration expands or version history depth becomes a constraint.

### 25.3 Plugins

- **Tailwind CSS plugin** — generates Tailwind classes from Figma elements
- **Iconify** — Lucide icon library access
- **html.to.design** — reference site imports for inspiration
- **Wireframer** — early-stage layout sketching

### 25.4 Figma ↔ Linear

Native Linear integration — Figma frames embed directly in Linear issues. Each Linear issue for a UI task includes a Figma frame link in its description. Conductor agents receive the frame link as part of the issue context.

### 25.5 Design process

Avoid the trap of designing every page before building anything. Process:

1. Design **one page completely** in Figma — the product page (most complex, most important)
2. Validate the design by implementing it in code
3. Reconcile spec, Figma, and code against any issues discovered
4. Iterate the design system based on what worked
5. Then design the remaining pages with confidence in the system

### 25.6 AI design assistance

Acceptable use for first drafts:

- Figma built-in AI features for initial layouts
- v0.dev or Galileo AI for component design ideation
- Treat output as starting point, not finished work — refine in Figma against the design system

### 25.7 Token parity with code

Figma color styles, text styles, and spacing tokens mirror Tailwind config exactly. Changes to either require updates to both. This is a manual discipline in Stage 1; tooling like Tokens Studio can automate it later if drift becomes a problem.

---

## 26. Audit Trail & Workflows

Comprehensive logging of state-changing events and multi-step approval flows. All audit data is also forwarded to the log plane for unified observability and ad-hoc querying — PostHog Logs under ADR 0024 (§26.5).

### 26.1 Audit log table

Captures every state-changing event across the platform.

> **DDL source of truth: `DATABASE_SCHEMA.md` §8.4** (and `apps/api/src/db/schema.ts`, which
> generates it). The block below is the shape, kept here for readability; where the two disagree,
> the schema doc is right.

```sql
-- Shown in the D1 / SQLite form (ADR 0016). Ids are application-generated UUID `text`
-- (`crypto.randomUUID()`) and timestamps are ISO-8601 `text` on both stores. On the
-- Postgres flip branch (ADR 0065) the three JSON columns are `jsonb`, not `text`.
-- DATABASE_SCHEMA.md §8.4 is the source of truth.
create table audit_log (
  id text primary key not null,
  actor_id text references profiles(id), -- who did it (null for system/anonymous)
  actor_type text not null, -- 'user' | 'admin' | 'system' | 'workflow' (CHECK-constrained)
  action text not null, -- 'review.approved', 'product.updated', 'claim.requested', etc.
  entity_type text, -- deliberately unconstrained: 'review' | 'product' | 'vendor' | 'integration' | 'data_object' | 'claim' | 'attestation' | 'correction' | 'retention' | …
  entity_id text,
  before_state text, -- JSON: prior state of changed fields (updates only)
  after_state text, -- JSON: new state of changed fields (updates only)
  metadata text, -- JSON workflow context: linear_issue_id, ip_address, user_agent, cf_country, etc.
  vendor_id text, -- AECI-1192: the vendor the row is about (DATABASE_SCHEMA.md §8.4)
  product_id text, -- AECI-1192: the one product the row is about
  vendor_tier text, -- AECI-1193: the vendor's plan tier at write time, or 'none'
  vendor_entitlement_status text, -- AECI-1193: its status at write time, or 'none'
  product_tier text, -- AECI-1376: the cause product's plan tier at write time, NULL when none
  product_entitlement_status text, -- AECI-1376: its status at write time
  created_at text not null, -- ISO-8601 UTC
  constraint audit_log_actor_type_check check (actor_type in ('user', 'admin', 'system', 'workflow'))
);

create index audit_log_entity_idx on audit_log(entity_type, entity_id, created_at);
create index audit_log_action_idx on audit_log(action, created_at);
create index audit_log_created_at_idx on audit_log(created_at);
create index audit_log_actor_idx on audit_log(actor_id, created_at) where actor_id is not null;
```

**These are four of the six indexes.** AECI-1192 (migration `0063`) added `audit_log_vendor_idx` and `audit_log_product_idx`. `DATABASE_SCHEMA.md` §8.4 lists all six and is the truth for them.

**Who and which plan (AECI-1192, AECI-1193).** Every row about a vendor names it in `vendor_id`, and carries the vendor's plan at write time. Meaning, the no-backfill ruling (2026-10-04) and the metadata spelling rule live in `DATABASE_SCHEMA.md` §8.4.

**Naming convention:** dot-separated `entity.action` (e.g. `review.approved`, `product.created`, `vendor.updated`, `claim.submitted`, `claim.approved`).

**Coverage.** Every write path in the API Worker that changes **domain state** emits its `audit_log` row via `auditInsert()` (`apps/api/src/lib/audit.ts`) inside the **same** `runBatch(db, [...])` as the mutation. On the Postgres flip branch `runBatch` runs the statements as one SERIALIZABLE transaction and retries the whole batch up to 3 times on SQLSTATE 40001 or 40P01 (ADR 0065 §2.3). On D1 it passed through to `db.batch`, because D1 has no interactive transactions (ADR 0016 / AECI-249). Failure to log is a transactional failure: the batch rolls back, so no domain state change commits without its audit entry.

**Domain state** means the catalog, users and profiles, reviews and moderation, claims and attestations, requests and workflows — anything a person changed, or that changes what a visitor sees.

**Carve-out — derived and log-class writes are exempt (ADR 0022).** A write is exempt when it is *all three* of: (a) computed entirely from data already in the database, **or** an append-only event / lead-capture log; (b) invisible on every public surface; and (c) reproducible by re-running the job that wrote it. Exempt today:

- `page_views`, `mailing_list`, `feedback` — already documented as exempt in `API_CONTRACTS.md` §6.9 and §6.13, including the unsubscribe soft-delete. This carve-out is where that exemption should always have lived.
- `stats_cache` (the 07:00 home-stats job and the Algolia sync watermark) and the denormalized product counters (`lib/recompute-counts.ts`), which have never emitted audit rows.
- `metrics_daily` and `job_runs` (`ADMIN_PANEL_SPEC.md` §7.1, §7.2) — **shipped 2026-08-13** with AECI-581 and AECI-583. *(Since AECI-820 `metrics_daily` has a second writer, the weekly search ingest, whose rows are external figures and fail leg (a). They are exempt by a second route, an operator-only reading of an external system, whose four-leg test is ADR 0022's 2026-11-24 amendment. Its four `www_sitemap.*` keys, and since AECI-821 the two Bing `sitemap_*` keys, are run-time readings and not reproducible. The amendment says why they are exempt anyway.)*
- `indexnow_queue` (§20.2 / AECI-826) — the IndexNow submission buffer. Derived from the write that already audited, invisible on every public surface, and regenerated by the next write touching that page. Its **INSERTs** are exempt; its scheduled **DELETE** is not — see the exception below. *(Two appenders since AECI-944: the promote hook and `afterVendorWrite`. A second appender changes nothing here, because the test is the entity class of the row, not who wrote it.)*
- `notification_sends` (`DATABASE_SCHEMA.md` §9.9 / AECI-1202) — the email send ledger, one row per send attempt per recipient. An append-only event log: the row is the record of the send, invisible on every public surface. Written per row outside any batch, in its own try/catch, and a ledger failure never stops the mail. Its scheduled **DELETE** (400 days, `ADMIN_PANEL_SPEC.md` §7.4) is not exempt, under the exception below.
- `notification_delivery_events` (`DATABASE_SCHEMA.md` §9.9a / AECI-1222) — Resend's delivery events for those sends, written by `POST /api/webhooks/resend`. An append-only event log, invisible on every public surface. Its scheduled **DELETE** (400 days, `ADMIN_PANEL_SPEC.md` §7.4) is not exempt, under the exception below.
- `stripe_events` (`DATABASE_SCHEMA.md` §8.6g / AECI-1500) — the Stripe webhook's dedup ledger, one row per handled event, written as the first statement of `POST /api/webhooks/stripe`'s batch. The subscription, acceptance and billing writes the event causes audit in that same batch. Append-only, invisible on every public surface (ADR 0022's 2026-10-28 amendment).
- `legal_notice_deliveries` (`DATABASE_SCHEMA.md` §8.6j / AECI-1620) — one row per published legal version and company recording how that company's change notice went (`queued`, `delivered`, `no_recipients`, `dropped`, `expired`), written by `lib/legal-notice.ts`. A delivery log of an outbound send; the publish, each fan-out outcome and the expiry audit in their own batches. Never deleted (ADR 0022, 2026-11-12 amendment).
- `legal_notice_reader_deliveries` (`DATABASE_SCHEMA.md` §8.6l / AECI-1637) — the account twin: one row per published Terms of Service or Privacy Policy version and account, recording how that account's change notice went, written by `lib/legal-notice.ts`. Same reasons and the same never-deleted rule (ADR 0022, 2026-11-13 amendment). Its neighbour `terms_acceptances` is domain state and is audited.
- `ownership_sync_deliveries` (`DATABASE_SCHEMA.md` §9.14 / AECI-1418) — one row per delivery attempt of the ownership message to the review app, written by the queue consumer (`lib/ownership-sync.ts`). A delivery log of an outbound call; the ownership change it reports audited in its own batch. Its scheduled **DELETE** (400 days, `ADMIN_PANEL_SPEC.md` §7.4) is not exempt, under the exception below (ADR 0022, 2026-10-20 amendment).
- `page_view_classifications` (`DATABASE_SCHEMA.md` §9.7 / AECI-1345) — the versioned traffic classification record, one row per page view per classifier version, written by the nightly `traffic-classify` cron (`lib/traffic-classification-writer.ts`). Derived from `page_views`, invisible on every public surface, and reproducible by re-running the classifier. Its scheduled **DELETE** (the `page_views` window, `ADMIN_PANEL_SPEC.md` §7.4) is not exempt, under the exception below (ADR 0022, 2026-10-21 amendment).
- `page_view_classification_days` (`DATABASE_SCHEMA.md` §9.7a / AECI-940) — the classification-day ledger, one row per day and classifier version with the latest evaluation time, upserted by the traffic classification writer (`lib/traffic-classification-writer.ts`) in the same batch as the classification rows it describes. Derived from `page_view_classifications` and rebuilt from it by a one-time backfill, invisible on every public surface. Its scheduled **DELETE** rides the 03:00 prune's one `retention.pruned` row (ADR 0022, 2026-12-15 amendment).
- `page_views_archive_days` (`DATABASE_SCHEMA.md` §9.15 / AECI-1228) — the ledger of the permanent `page_views` archive in R2 (ADR 0050), one row per archived day, written by the 03:00 retention job (`lib/page-views-archive.ts`) only after R2 and a database recount confirmed the copy. It records a copy of log-class data and changes no domain state. Invisible on every public surface, and the next run rewrites a lost row. Never deleted. The prune reads it as a precondition, and the prune's scheduled DELETE still emits its one summary row (ADR 0022's 2026-10-29 amendment).
- `page_view_product_daily` and its ledger `page_view_product_daily_builds` (`DATABASE_SCHEMA.md` §9.18 / AECI-2262) — the per-product daily page-view rollup, rebuilt from `page_views` and `page_view_classifications` by the nightly `traffic-classify` job (`lib/page-view-product-daily.ts`). Like `stats_cache`, it backs the public home "Most viewed" row and qualifies because it is fully recomputable from data already in the app database. The rebuild deletes and re-inserts a day in one batch, which re-derives everything it removes. Its retention DELETE at `page_views`' cutoff rides the prune's one summary row (ADR 0022, 2026-12-06 amendment). The ledger is never deleted.
- `outbound_link_checks` (`DATABASE_SCHEMA.md` §9.19 / AECI-1060) — the result of the weekly outbound dead-link check, one row per URL, upserted by the `aeci-link-check-{env}` consumer (`lib/outbound-links.ts`). An append-style probe log of external HTTP results, invisible on every public surface (it hides nothing and changes no page), and rebuilt by two weekly runs. It upserts and is never deleted, so it has no retention DELETE (ADR 0022, 2026-12-07 amendment).
- `search_console_daily`, `search_console_url_status`, `search_console_query_windows`, the day pull ledger `search_console_pulls` and the window pull ledger `search_console_window_pulls` (`DATABASE_SCHEMA.md` §9.20 to §9.24 / AECI-936, migrations 0161 and 0162) — per-URL figures Google Search Console and Bing Webmaster Tools report, with the catalogue entity resolved from the URL, and the run bookkeeping that says which days and windows were pulled. External readings, exempt by the operator-only route of ADR 0022's 2026-11-24 amendment, not by the three-part test. The weekly Google pull (`lib/search-console-pages.ts`) writes all but `search_console_url_status`. A re-pull deletes a day's or window's rows before it writes them again; those DELETEs are part of the same exempt run, not a retention prune. Never pruned, so no retention DELETE (ADR 0022, 2026-12-15 amendment). The vendor handoff (AECI-2499) re-runs the operator-only test before a vendor surface reads them.
- `outbound_click_daily` and its day ledger `outbound_click_pulls` (`DATABASE_SCHEMA.md` §9.25 and §9.26 / AECI-940, migration 0163) — daily totals of the consented PostHog `external_link_clicked` event by source page, link owner, origin and purpose, and the run bookkeeping that says which UTC days are stored. An external reading, exempt by the operator-only route of ADR 0022's 2026-11-24 amendment. The ingest route's writer (`lib/outbound-clicks.ts`) deletes a re-posted day's rows before it writes them again, and prunes rows past 730 days in the same batch, with no `retention.pruned` row. Those are the exempt run's own deletes. The vendor handoff (AECI-2499) re-runs the test (ADR 0022, 2026-12-16 amendment).
- `claim_offers.opened_at`, `started_at` and `signed_in_at` (`DATABASE_SCHEMA.md` §8.1d / AECI-2428): the funnel stamps of a claim offer, set once by a guarded `UPDATE` from `POST /api/claim-offers/peek` and `/start`. Telemetry that decides nothing and no public answer carries (ADR 0022, 2026-12-07 amendment). The offer's create, cancel and claim, and the daily prune, are domain state and audit.
- `plan_change_snapshots` (`DATABASE_SCHEMA.md` §9.16 / AECI-1621) — the ledger of the plan-change ranking evidence in R2 (ADR 0056). Two rows per plan start or end on a product, inserted by `assemble()` in `lib/license.ts` in the same batch as the license write, whose own `audit_log` row records the event. The sweep's UPDATEs only stamp where the snapshot was written. Invisible on every public surface, and no ranking reads it (`ranking-firewall.spec.ts`). Never deleted.
- `acceptance_chain_exports` and `acceptance_chain_rows` (`DATABASE_SCHEMA.md` §9.17 / AECI-1680): the ledger of the nightly acceptance chain in R2 (ADR 0057). One export row per chain file and one row per fingerprinted acceptance or grant, written in one batch after R2 confirmed the file. The acceptance and grant writes carry their own `audit_log` rows. Invisible on every public surface, and the verify command never reads them. Never deleted.
- `user_activity_daily` (`DATABASE_SCHEMA.md` §9.11 / AECI-1208) and `vendor_activity_daily` (§9.12 / AECI-1210). They reach the carve-out by different routes. `vendor_activity_daily` is a daily snapshot computed from rows already in the database and reproducible by re-running it, so it passes the three-part test as `metrics_daily` does. It upserts and never deletes, and its retention is indefinite. `user_activity_daily` does not pass it: it is updated in place, it is not reproducible, and it is keyed by user. It is exempt as a **per-user service log**, a class the ADR 0022 amendment of 2026-10-02 defines with four rules. It records that a user used the service, never what they own or decided. It is never shown to the user or the public. It is erased with the account. It is pruned on a fixed window (400 days, `ADMIN_PANEL_SPEC.md` §7.4). No product behaviour reads it, so it is not user state in the "users and profiles" sense. Its scheduled **DELETE** is not exempt, under the exception below.
- `claim_thread_reads` (`DATABASE_SCHEMA.md` §8.10 / AECI-1534) — per-seat read markers on private row threads (`STAGE_2_ATTESTATIONS_SPEC.md` §15.8). A per-user service log under ADR 0022's amendment of 2026-10-29. It records that a seat opened a thread. Only that seat sees its effect, as "unread". It cascades with the profile and goes with its thread in the 2-year retention sweep, whose scheduled **DELETE** is not exempt.
- `recrawl_submissions` (`DATABASE_SCHEMA.md` §9.6a / AECI-1183) — the search-engine submission log, one row per URL per submission attempt. It does **not** pass the three-part test: it is not reproducible, and a vendor will read it (AECI-1187). It is exempt as an **append-only evidence log**, a class the ADR 0022 amendment of 2026-10-04 defines with four rules. Rows are never updated. Rows are never deleted, so `retention-prune` excludes the table. Only the IndexNow drain and the admin reindex clear (a `requested` clear, AECI-1185) write it. Every batch is tied to an audited row by `batch_id`: the drain's `indexnow.drained` row or the clear's `reindex.cleared` row carries it as `metadata.batchId`. A refused drain run writes no audit row, so its `batch_id` is named in `job_runs.detail` instead.
- `recrawl_submission_causes` and `recrawl_queue_causes` (`DATABASE_SCHEMA.md` §9.6b / AECI-1184) — why each submitted URL was queued. `recrawl_submission_causes` is on the same append-only evidence-log footing as `recrawl_submissions`: never updated, never deleted, written only by the drain and the admin clear (AECI-1185) in the same batch as the submission rows it points at. Its `audit_log_id` column points back at the vendor write's own audit row, which `auditInsert` now mints onto the entry before the batch runs. `recrawl_queue_causes` is transient and ordinary derived log class: derived from a write that already audited, invisible, and swept once its URL leaves the queue.
- `gsc_recrawl_queue` (§20.2 / AECI-945) — the Google re-crawl worklist, on exactly the same grounds. **Its operator DELETE is the one row in this list that audits per row rather than per run**, and not through the scheduled-deletion exception below. *(Its scheduled close, added by AECI-1236, is a separate writer and does follow the exception. See the third writer below.)* It is an operator clicking Done on an admin screen, so the ordinary per-write rule reaches it directly: `action='reindex.cleared'`, `entity_type='gsc_recrawl_queue'`, in the same batch (`runBatch`) as the delete, attributed to the admin rather than to `'system'`.

These are observable through `job_runs` and the emitted metrics instead, not through the audit log. Note the exemption test is **entity class, not actor class**: a system or cron actor writing domain state still audits — `actor_type` already permits `'system'`, and `POST /api/promote` uses it throughout.

**Granularity — a bulk ingest of external facts audits ONCE PER RUN (AECI-714).** Where a single write path mirrors thousands of externally-sourced rows in one commit, the invariant is satisfied by **one summary `audit_log` row per run, in the same batch**, rather than one row per mirrored row. The connector-catalogue sync (`POST /api/promote/connector-catalog`) is the case this was written for: a full mirror is ~3,573 rows today and ~15k once Zapier lands, and per-row auditing would deposit tens of thousands of entries per sync into a table that keeps them four years (§26.6), while answering no question the summary does not. `action='connector_catalog.synced'`, `entity_type='connector_catalog'`, `entity_id` = the catalogue, `metadata` = the per-table created/updated/unchanged/deleted/skipped counts plus the page cursor. **A run that changes nothing writes no row at all** — the same rule as `retention.pruned`, and the reason a re-sent page is a true no-op. This is a granularity carve-out, not an exemption: these rows are domain state and they are still audited, inside the same batch, and a *decision-bearing* write on the same tables (flipping a catalogue's `managed_by`) audits per row like any other.

**Exception — scheduled deletion is never exempt.** Any *scheduled* `DELETE` emits exactly one **summary** `audit_log` row per run, in the same batch as the delete: `actor_type='system'`, `action='retention.pruned'`, `metadata={table, cutoff, rowsDeleted}`. One row per run, not per row deleted. Deletion is the one write whose fact cannot be recovered from the data afterwards. (Precedent: the single `catalog.integrations_reset` row standing for the 2026-07-25 bulk removal.)

> **Two writers satisfy this rule, not one.** The 03:00 retention prune is the original. The daily IndexNow drain (§20.2 / AECI-826; `*/20` until AECI-1136) is the second: it deletes the `indexnow_queue` rows it has just submitted, and the rows it drops for exceeding the staleness window, each with one summary row carrying `action='indexnow.drained'` and a `metadata.reason` of `submitted` or `expired`. Since AECI-1476 the deletes have three callers, all scheduled: the 00:05 cron (`expired`), the runner's batch call (`retired`, a URL whose slug now redirects) and its result call (`submitted`). Since AECI-1183 a `submitted` row also carries `metadata.batchId`, which every `recrawl_submissions` row of that run shares, so the summary row is no longer the only record of what was sent. Its delete is queue consumption rather than data retention, and the rule is written without that distinction — following it costs one statement and is wanted anyway, because a bug there silently drops URLs out of the only automated discovery channel we have. **"No change, no row" applies to both**, so an empty drain writes nothing at all.

> **A third queue delete exists and this exception does NOT cover it (AECI-946).** `DELETE /api/admin/reindex/:id` removes one `gsc_recrawl_queue` row when the operator clicks Done. It looks like the drain's delete and is governed by the opposite rule, because **it is not scheduled**. The exception above exists to stop a cron erasing its own tracks with one cheap summary row. An operator action on an admin screen has an actor, a request and a single subject, so the ordinary per-write invariant applies unchanged: one `audit_log` row per cleared row, in the same batch (`runBatch`), `actor_type` the admin rather than `'system'`. Reading the exception as "queue deletes get summary rows" is the mistake to avoid. The discriminator is *scheduled*, not *queue*.

> **A third scheduled writer: the Google inspection run (AECI-1236).** The daily `gsc-inspect` cron deletes `gsc_recrawl_queue` rows that Google reports as already recrawled after the last change. It follows the exception above. Each batch writes one summary row in the same batch (`runBatch`): `action='reindex.auto_cleared'`, `actor_type='system'`, `entity_type='gsc_recrawl_queue'`. `metadata.rows` lists every cleared row with its id, url, priority, reason, `queued_at`, `last_changed_at` and Google's last crawl. A batch that closes nothing writes no row. The same run's tag `UPDATE`s (`inspected_at`, `last_crawl_at`, `coverage_state`, `inspect_reason`) are derived, log-class writes and are exempt. This does not change the Done button, which still audits per row as `reindex.cleared`. Chris ruled for a summary per batch on 2026-10-05.

**Deletion tombstones — the `*.deleted` vocabulary (AECI-687).** A removed row cannot be recovered from the data afterwards, so every live path that deletes catalog domain rows writes a tombstone: an `audit_log` row naming the entity, with the row's prior state in `before_state`, in the same batch as the delete. `actor_type` is `'system'` for tools and promote, `'admin'` for the retraction consumer, which acts on a curator ruling. Raw-SQL writers outside the Worker supply `id` and `created_at` themselves, because both defaults run only in application code.

| action | `entity_type` | written by | granularity |
|---|---|---|---|
| `product.deleted` | `product` | `ops:retract-product` (`lib/retract-product.ts`) | one per product; `before_state.removed` counts the facet rows and edges that went with it |
| `integration.deleted` | `integration` | `ops:retract-product`, the retraction consumer (`scripts/ops/2026-09-retraction-consumer/`), and the 2026-09 one-off retraction lanes | one per edge. **`metadata.table` says which table** — `integrations` or `connector_evidenced_pairs` — because both are integrations to a reader. Claim, attestation and field-contest counts ride in `before_state.cascade`. From `ops:retract-product`, a `connector_evidenced_pairs` tombstone is written only under `--delete-evidenced-pairs` (AECI-904) or `--withdraw-connector`, which adds the pair's hold to `before_state.row` and `metadata.withdraw_connector: true` (AECI-2047) |
| `integration.updated` | `integration` | `ops:retract-product` | one per edge whose `powered_by_product_id` was NULLed because its connector was retracted |
| `license.unassigned` | `billing_account` | `ops:retract-product` (AECI-1350; a live subscription needs `--force`) | not a tombstone: the subscription survives. One row per subscription whose `assigned_product_id` the retraction NULLs, live or ended, in `lib/license.ts`'s shape (`entity_id` is the billing account, `metadata.license_id`, `vendor_id` filled). Never left to the FK's `ON DELETE SET NULL` |
| `review.deleted` | `review` | `ops:retract-product` (`--force` only) | one per review. `before_state` omits the body and the reviewer's firm, since this table keeps rows four years (§26.6). **As built 2026-10-02 (AECI-1175):** the review's vendor replies are deleted explicitly just before it, with no tombstone of their own. Their count rides in `before_state.cascade.review_responses`, and no reply body is kept, for the same retention reason |
| `product_version.deleted` | `product_version` | `ops:retract-product` (`--force` only) | one per version |
| `claim.deleted` | `claim` | promote (`lib/promote-claims.ts`, since AECI-604); a vendor deleting a row it added (`DELETE /api/vendor/claims/:claimId`, since AECI-1245) | promote: one per dropped `origin='aeci'` claim. Bounded: an unchanged claim is re-used, not deleted and re-inserted. Vendor: one per delete, `metadata.source = 'vendor-portal'`, with `metadata.removedAttestations` |
| `vendor.deleted` | `vendor` | `ops:retract-vendor` (`lib/retract-vendor.ts`) | one per vendor. Since AECI-1226 the lane deletes the vendor's `review_responses` and the field contests it filed explicitly, and counts them in `before_state.removed`. Contests it owned survive with `owner_vendor_id` NULLed, counted in `before_state.detached.field_contests_owner` |
| `vendor.retracted` | `vendor` | the one-off 2026-09 Bluebeam vendor lane (`scripts/ops/2026-09-bluebeam-vendor-retraction/`) | one row. **A documented inconsistency, deliberately not renamed:** it means `vendor.deleted`, and a reader counting vendor removals must match both |

Three delete paths deliberately write **no** `*.deleted` row, and each is covered another way:

- **Promote's facet join-set replacement** (`product_vendors`, `_categories`, `_audiences`, `_phases`, `_trades`, `product_extensions`) is deleted and re-inserted on every product promote. A join row is a facet of its product, not an entity, and the same batch already carries `product.updated`. A summary row would fire on every promote and record nothing new.
- **Promote's cross-table move** between `integrations` and `connector_evidenced_pairs` (AECI-888) writes one `*.updated` row on the destination with `metadata.movedFrom` naming the source table. That row *is* the removal marker for the source table; a second `integration.deleted` row would double-log one event.
- **The connector-catalogue sync** removes mappings, surfaces and claims under the bulk-mirror granularity rule above; its one `connector_catalog.synced` row carries the per-table `deleted` counts and `deletedClaimIds`.

**Closed going forward, open backwards.** Tombstones exist only from the date each writer started emitting them. Deletes before that — the 2026-07-25 catalog reset (one `catalog.integrations_reset` summary row, 309 integrations), the 2026-08 orphan cleanup, and the 2026-09-07 Polycam lane — left no per-row record, and nothing can recreate one. So "how many integrations existed on 2026-07-01" stays unanswerable, while a created-minus-removed series is computable forward. AECI-1037 decided on 2026-09-22 that `basis=net` gains no true-delta sibling yet, and named the trigger that reopens it (`ADMIN_PANEL_SPEC.md` §5.5 (7)).

### 26.2 Workflow instances

Multi-step processes (with approval gates, multiple actors, or external system handoffs) get explicit workflow tracking.

> **DDL source of truth: `DATABASE_SCHEMA.md` §8.2–§8.3.** Same conventions as §26.1.

```sql
create table workflow_instances (
  id text primary key not null,
  workflow_type text not null, -- 'vendor_claim' | 'review_moderation' | 'correction_request' | 'reviewer_ban'
  entity_id text not null, -- the entity being acted on (vendor_request.id, review.id, etc.); FK varies by type, not enforced
  current_state text not null,
  linear_issue_id text, -- link back to Linear issue if applicable
  initiated_by text references profiles(id),
  initiated_at text not null, -- ISO-8601 UTC
  completed_at text,
  final_outcome text, -- 'approved' | 'rejected' | 'cancelled' | 'completed'
  constraint workflow_instances_type_check check (workflow_type in ('vendor_claim', 'review_moderation', 'correction_request', 'reviewer_ban')),
  constraint workflow_instances_final_outcome_check check (final_outcome in ('approved', 'rejected', 'cancelled', 'completed'))
);

create table workflow_transitions (
  id text primary key not null,
  workflow_id text not null references workflow_instances(id) on delete cascade,
  from_state text,
  to_state text not null,
  actor_id text references profiles(id),
  reason text, -- rejection reason, approval note, etc.
  metadata text, -- JSON
  created_at text not null -- ISO-8601 UTC
);

create index workflow_instances_type_entity_idx on workflow_instances(workflow_type, entity_id);
create index workflow_instances_state_idx on workflow_instances(workflow_type, current_state) where completed_at is null;
create index workflow_instances_linear_idx on workflow_instances(linear_issue_id) where linear_issue_id is not null;
create index workflow_transitions_workflow_idx on workflow_transitions(workflow_id, created_at);
```

**`reviewer_ban` is a fourth workflow type.** It arrived with Phase 6.11 (AECI-218) and was **missing
from the Supabase-era Postgres baseline's CHECK** — the ban workflow would have CHECK-failed in production. The
D1 schema carries all four, and so does the ADR 0065 Postgres baseline; the test harness is what caught it. §26.3 below tabulates the three
Stage 1 workflows that have documented state machines.

### 26.3 Stage 1 workflow types

| Workflow type | States | Trigger | Outcomes |
|---|---|---|---|
| `vendor_claim` | submitted → triaged → domain_check → approved / rejected | Claim form submission | approved, rejected, cancelled |
| `review_moderation` | submitted → auto_screened → in_moderation → approved / rejected | Review submission | approved, rejected |
| `correction_request` | submitted → triaged → applied / rejected | Correction form submission | applied, rejected |

Each workflow type has a documented state machine. **It is documentation, not enforcement** — `workflow_transitions` is an append-only history and nothing validates that `from_state`/`to_state` form a legal edge (`packages/shared/src/workflow-transition.ts`). The relaxation below is the standing Stage 1 decision, not a temporary one.

> **Stage-1 relaxation (Phase 6, 2026-06-10):** Stage 1 ships **lean** workflow tracking — moderation is driven off the entities' `status` columns and `workflow_transitions` is an append-only history; the guarded state machine (enforced/throwing transitions) is **deferred** given low request volume. See `STAGE_1_PHASE_6_SPEC.md` §5.

**Review updates have no workflow type (AECI-1613, 2026-11-06).** Their state lives in `review_updates.status` (§4.7a). Each submit and decision writes its `review_update.*` audit row in the same batch, and those rows are the history. No `workflow_instances` or `workflow_transitions` row is written, because the type CHECK is closed and opening it rebuilds the table. Vendor replies set the precedent (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.7).

### 26.4 Linear bidirectional sync

When a workflow has a `linear_issue_id`, state changes flow both ways:

- **Site → Linear:** Worker calls Linear GraphQL API on transition (status update, comment append)
- **Linear → Site:** Linear webhook posts to `/api/webhooks/linear` on issue state change; Worker writes a `workflow_transitions` entry with `actor_type='workflow'` and metadata referencing the Linear action. When the instance is gone (the legal retention prune, §26.6), the webhook finds the request by its own `linear_issue_id` and re-creates the instance in the same batch (AECI-1913)

This ensures the audit trail is complete regardless of where the action originated.

### 26.5 Audit-log forwarding

> **Vendor (ADR 0024).** This forward targets **PostHog Logs**, and only PostHog. It ran as a
> dual-run beside Datadog until **AECI-651** deleted the Datadog leg (2026-08-28), which reached
> `main` with the 2026-09-03 Stage 2 merge. `docs/POSTHOG_MIGRATION_SPEC.md` §3.7 is the build
> record.

An `audit_log` or `workflow_transitions` entry is **also** forwarded to the observability plane as a structured log event. This is best-effort and opt-in per call site: the handler builds a forwarder, and `forwardAuditLog` no-ops when it gets none — which is what happens when `POSTHOG_PROJECT_KEY` is unset, and on the write paths (several cron and vendor-portal ones) that audit without forwarding. **The forward is a copy for querying, never the record.** Where it does run it enables:

- Unified observability — audit data sits alongside performance and error data in one console
- Ad-hoc querying — log search and metric tools work across the full event stream
- Alerting — an alert can fire on suspicious patterns (e.g. >5 rejected reviews from one user in an hour). Note the cadence change ADR 0024 accepts: PostHog alerts evaluate **hourly**, where four Datadog monitors evaluated every 5–15 minutes
- Long-term retention — the log plane retains separately from the app database, so even if the table is later archived, queryable history persists

**What does NOT change: the §26.1 invariant.** The `audit_log` row is written in the **same batch (`runBatch`)** as the mutation, and that is untouched by the vendor swap. Forwarding is strictly **post-commit**, dispatched via `ctx.waitUntil(...)`, and a forwarding failure must `console.warn` and swallow — never throw, never block the response, never roll back the batch. The app database is the source of truth; the forwarded log is a copy.

**Batch the forwards when a single write produces many entries (AECI-666).** A promote commits one `audit_log` row per created/updated entity, and the post-commit tail used to issue one observability request *per row*, all dispatched simultaneously. A Worker invocation may hold only a bounded number of open connections, so a fat bundle exhausted that budget; the runtime then cancelled the stalled responses, and a cancelled `fetch` returns a promise that **never settles** — no resolve, no reject, so the transport's own `catch` never fired. The forwards were lost silently and the invocation was eventually killed as hung, taking the other post-commit hooks (Algolia, cache purge, IndexNow) with it.

Use `logBatchToPosthog` (`apps/api/src/posthog.ts`) for any caller with N related entries: the logs intake accepts an array, so N entries cost **one** request. Never loop `logToPosthog` over a collection, and never put two single-row forwards in a `Promise.all`. A request handler forwards through `forwardAuditBatch` (`apps/api/src/lib/moderation-forward.ts`): every audit row and transition the write committed, in one request, tagged with the handler's `source` (AECI-1112). That holds for writes that commit one or two rows today, so a handler that later gains rows cannot run past the connection limit. The promote paths (`routes/promote.ts`, `routes/promote-connector.ts`), `lib/attestation-notify.ts` and `routes/vendor-shared.ts` build their own batch with `logBatchToPosthog`. The entitlement-expiry cron collects its warned rows and forwards them once per sweep. Every transport must also release its response body — see the `AGENTS.md` constraint, `packages/shared/src/response-drain.ts`, and ADR 0021's 2026-08-27 amendment.

**Implementation.** `forwardAuditLog()` (`packages/shared/src/audit-log.ts`) and `forwardWorkflowTransition()` (`packages/shared/src/workflow-transition.ts`) take an **injected forwarder**, so they were already transport-agnostic before this migration — re-targeting them was a wiring change at the injection site, not a rewrite of the audit path. The single-row forwarders survive only on paths that forward exactly one entry per invocation: `admin-connector-catalogs.ts`, `admin-reindex.ts`, the profile self-heal, the Linear sync transition and the retention-prune summary row. Each builds its own forwarder, which returns `undefined` when `POSTHOG_PROJECT_KEY` is unset. `forwardAuditBatch` needs no forwarder: `logBatchToPosthog` self-gates on the key.

**Log structure.** The payload fields are unchanged; what changes is the envelope. PostHog ingests over **OTLP/HTTP JSON** to `{host}/i/v1/logs`, where the shared tag vocabulary (`env` · `app:aeci` · `service` · `worker` · `version` · `locale` · `host`) rides as **resource attributes** — in particular `service.name`, because the Logs explorer's service filter reads only that. Severity is an OTLP number (`debug:5` / `info:9` / `warn:13` / `error:17`), and timestamps are nanoseconds as a **string**. There is no `ddsource` / `ddtags` / `@field` syntax on this side; a saved query filters on attribute names.

```jsonc
// The forwarded entry. Resource attributes carry service.name/env/version;
// severity_number 9 = INFO.
{
  "service": "aeci-api",
  "source": "audit_log",
  "level": "info",
  "audit": {
    "id": "uuid",
    "actor_id": "uuid",
    "actor_type": "admin",
    "action": "review.approved",
    "entity_type": "review",
    "entity_id": "uuid",
    "metadata": { "linear_issue_id": "AECI-42", "cf_country": "US" }
  }
}
```

**Verifying it locally** — the `ctx.waitUntil` forward shows up in `wrangler dev` tracing as an outbound `fetch` span to `us.i.posthog.com`. That is the cheapest proof the forward actually fired; see `docs/local-tracing.md` §7.

### 26.6 Retention policy

**Scope.** This section governs the **audit and workflow tables only** — `audit_log`, `workflow_instances`, `workflow_transitions`. Retention for `page_views`, `metrics_daily`, `job_runs`, `notification_sends`, `notification_delivery_events`, `user_activity_daily`, `ownership_sync_deliveries` (AECI-1418, 2026-10-20), `page_view_classifications` (AECI-1345), `page_view_product_daily` (AECI-2262), and `vendor_activity_daily` is governed by `ADMIN_PANEL_SPEC.md` §7.4, and its pruning cron is explicitly forbidden from touching the three tables named here.

**`audit_log`: four years, then deleted (AECI-1638, ADR 0058).** The Privacy Policy promises the audit record is "kept for four years after the action", and that "We pause this deletion while a legal hold is open". A hold for one company pauses it only for that company's records, and a hold for all records pauses every one (counsel Q23a, Q27c and Q66, ruling 55, AECI-1970). The legal retention prune (`apps/api/src/lib/legal-retention-prune.ts`) enforces it. It is a queued job that the 03:00 retention tick enqueues on `RECONCILE_QUEUE`. It is separate from the §7.4 prune, whose gates and table list do not change.

- **The rule.** A row whose `created_at` is more than 1,461 days before the run's UTC midnight is deleted (`AUDIT_LOG_RETENTION_DAYS` in `@aeci/shared`). No env override: a legal period is not an operator tunable.
- **Exempt actions (Chris's ruling 2 of 2026-11-17).** The four-year rule never deletes `retention.pruned`, `litigation_hold.*`, `agreement.*` or `terms.*` rows, nor a `vendor.deleted` or `account.deleted` row while a record it dates remains. The acceptance chain verify reads every `retention.pruned` row with no date bound (ADR 0057). The Privacy Policy states the exemption: "Four kinds of audit record are kept longer, for as long as the record they belong to: an agreement acceptance, a Terms of Service acceptance or a granted subscription. If there is no such record, they are kept for four years." *(Amended 2026-11-26, AECI-1971, Chris's ruling 60. It replaced "Four kinds of audit record are kept longer, for as long as the acceptance record they belong to", which read "Three kinds" until AECI-1914 added the record that a company was deleted.)* Chris ruled on 2026-11-17 that the code matches that sentence, so each exempt kind has its own end, and these deletes are the only way it goes:
  - `agreement.accepted`, `agreement.linked` and `agreement.evidence_removed` go in the batch that deletes an acceptance they name, once all they name are gone (`DATABASE_SCHEMA.md` §8.6d).
  - `vendor.deleted` is exempt on a condition (AECI-1914): while its vendor row is gone and an acceptance or grant still names that vendor, because it dates their six years. It goes in the batch that deletes the last of them. With nothing naming the vendor it is an ordinary four-year row.
  - `litigation_hold.*` rows go with their hold, four years after it was released (§8.15).
  - `terms.accepted` and `terms.evidence_removed` go in the batch that deletes the last Terms acceptance they name (`DATABASE_SCHEMA.md` §8.6k, AECI-1718).
  - `account.deleted` is exempt on a condition (AECI-1718): while a `terms_acceptances` row names its profile, because it dates their six years. It goes in the batch that deletes the last of them. A deleted account that never accepted a Terms version leaves an ordinary four-year row.
  - `retention.pruned` rows are kept. They hold ids and counts only, and the acceptance chain verify reads them all (counsel's question (c)).
  - **Orphans, four years after the action (ruling 60, AECI-1971).** An `agreement.accepted`, `terms.accepted`, `agreement.linked`, `agreement.evidence_removed` or `terms.evidence_removed` row that no acceptance record names is deleted at the four-year cutoff (`orphanAcceptanceAuditPredicate`). Its acceptance was already gone, or its id list is empty, malformed or names no live row. The four-year holds apply, and a vendor hold also keeps an `agreement.accepted` row whose `after_state` names that company. An evidence-removed row names no company, so only a global hold keeps it. The run record counts these as `orphanRowsDeleted` (`DATABASE_SCHEMA.md` §8.6d).
- **Litigation hold.** An open global hold pauses the whole run (ruling 3). An open vendor hold keeps only the rows that are that company's, by the ties in `DATABASE_SCHEMA.md` §8.4 "Whose row it is, for a hold", and every other row goes on schedule (ruling 55, AECI-1970). Holds are placed and released on `/admin/legal` (`ADMIN_PANEL_SPEC.md` §5.22b).
- **One audit row per run.** The deletes and one `retention.pruned` row commit in one batch (`runBatch`) (§26.1, ADR 0022). A run that deletes nothing writes no row.
- **No R2 archive.** The deletion is the promise, so nothing is copied out first. A row pruned past the backup horizon is gone for good. That horizon was about 30 days on D1 Time Travel. PlanetScale point-in-time restore keeps about 2 days by default (ADR 0065 §4.2; 2026-12-23, AECI-2639, draft).

**`workflow_instances` and `workflow_transitions`: four years after the action (AECI-1913, ruling 51).** They record who moved a request and when, so they are part of the audit record the Privacy Policy keeps "for four years after the action". The legal retention prune deletes them with the same cutoff and the same holds as `audit_log`.

- **A transition** goes once its `created_at` is past the cutoff. Each transition is one action, so an old one goes while its instance lives on.
- **An instance** goes once its latest action is past the cutoff. Its latest action is the latest of `initiated_at`, `completed_at` and its newest transition. This holds whether or not it completed, because a `reviewer_ban` instance is reused for every ban and unban and never completes. The instance of a request still `open` or `in_review` is kept while it names no actor (`initiated_by` is NULL, as on every request instance), because the reconciliation sweep retries a stuck request only through it. Its transitions still go. No other instance is kept. Writers re-create a missing instance in the batch that records its transition. The Linear webhook finds the request by its own `linear_issue_id`, and contest writers relink a new instance to the contest: a vendor or AECi decision, a retire or promote move that closes it, the reroute to AECi, the seat hand-back, and a protest reply or decision. These webhook and contest restores use a deterministic id (`restored-<kind>-<entity id>`), so a concurrent second restore collides on the primary key and its batch fails whole. Other workflow writers use their existing find-or-create logic.
- **The foreign keys do the rest.** Deleting an instance cascades its transitions. `integration_field_challenges.workflow_id` and `.protest_workflow_id` go to NULL, and the run record counts those contests as `contestLinksCleared`.
- **Litigation hold.** A global hold pauses the run. A vendor hold keeps that company's instances and their transitions, by the workflow ties in `DATABASE_SCHEMA.md` §8.4 "Whose row it is, for a hold".
- **Nothing is kept longer.** No acceptance record names a workflow row, so the kept-longer rule has nothing to apply to.
- **One audit row per run**, the same `retention.pruned` row as above. The workflow tables are not chained, so it carries counts and no ids.

### 26.7 Access control

- `audit_log` and workflow tables are read by AECi admins and, for two narrow views, by the vendor the rows are about. Access is enforced by the **Worker request guard** in `apps/api/src/lib/authz.ts`, **not** by RLS. App tables have no PostgREST and no row-level security policies, so app-layer authorization is the only layer (ADR 0016; `AUTH_AND_RLS.md` Layer 1, and §14's note to the same effect). No-leakage authz-matrix specs are what hold the line.
  - **Admin readers** sit behind `requireAdmin()`: the scoped trails (`GET /api/admin/vendors/:id/audit`, `GET /api/admin/claims/:id/audit`, `GET /api/admin/connector-catalogs/:id/audit`, `GET /api/admin/users/:id/audit`) and the global viewer `GET /api/admin/audit` (AECI-653), which reads every row behind filters. None of them writes an `audit_log` row. `API_CONTRACTS.md` §6.10 holds the shapes.
  - **Vendor readers** sit behind `requireVendor()` and are scoped by the session's vendor id, never by a request parameter. There are two. `GET /api/vendor/notifications` reads the `notification.sent` ledger rows addressed to the vendor (AECI-302). `GET /api/vendor/history` and its CSV twin read the rows whose `audit_log.vendor_id` is the vendor and whose action is a receipt in `@aeci/shared/audit-vendor-actions` (AECI-1194). Both project rows through an allow-list: no actor id, no email, no raw before/after values, no internal note. `API_CONTRACTS.md` §6.14 holds the shapes.
  - Workflow tables (`workflow_instances`, `workflow_transitions`) stay admin-read only.
- No public API exposes audit data. The vendor readers are authenticated, per-vendor reads, not public ones
- Personal data in audit entries follows GDPR rules — when a user invokes right to erasure, their `actor_id` references are nulled but audit entries remain (the action happened; the actor is anonymized)

---

## 27. Legal Document Lifecycle

Legal pages (Terms, Privacy, Review Guidelines, Listing Accuracy Policy, and since AECI-1359/1360 the Vendor Terms and the Managed Plan Agreement from `docs/VENDOR_SIGNUP_PROCESS.md` §4) require version control and editorial review. Counsel approval was required until ruling 95 (AECI-2461, 2026-12-09): Chris and Bill waived attorney sign-off for all six documents before launch, to be revisited once the product has revenue. Source of truth is the repo; Linear orchestrates the editorial workflow. The accessibility statement at `/accessibility` is a public promise too, but it is not versioned. It is built and hidden until AECI-1687 (§27.6). The copyright notice log the Terms promise is `/admin/dmca` (AECI-1665), and the operator steps are in `docs/runbooks/legal.md` "Copyright notice or counter-notice".

### 27.1 Source of truth

Legal documents live as Markdown files in the repo:

```
apps/web/src/content/legal/
├── terms-of-service.md
├── privacy-policy.md
├── review-guidelines.md
├── listing-accuracy-policy.md
├── vendor-terms.md
├── managed-plan-agreement.md
└── versions/                    # superseded versions, copied unchanged (§27.3)
    ├── terms/v1.0.md
    └── privacy/v1.0.md
```

Each file includes frontmatter with version and effective date:

```yaml
---
title: Privacy Policy
version: 1.2
effective_date: 2026-06-01
last_updated: 2026-05-15
counsel_approved_by: [name]
counsel_approved_on: 2026-05-12
linear_issue: AECI-128
---
```

The site renders the current versions on `/legal/*` routes, and each superseded, upcoming or current version at `/legal/<slug>/v<version>` (§27.3). Frontmatter is displayed at the top of each rendered page (version, effective date). Frontmatter stays scalar-only.

### 27.2 Change workflow

1. **Proposed change** — Chris or Bill identifies needed update (regulatory change, terminology fix, new feature requiring policy update). Since 2026-10-29 a feature's need is surfaced by the `Legal impact` verdict every plan and PR carries (`docs/LEGAL_IMPACT_REVIEW.md`): a `text` verdict is this step, and a `decision` verdict waits for Chris before the feature is built.
2. **Linear issue created** — describes the change rationale, scope, urgency
3. **Branch + PR** — proposed text changes committed to a branch, PR opened linking the Linear issue
4. **Owner review** — Chris rules on the wording, and the ruling is recorded in `docs/LEGAL_COUNSEL_RECORD.md` and the Linear issue. Counsel reads a change only when Chris asks for it. Since ruling 95 (AECI-2461, 2026-12-09) no attorney sign-off is needed before an effective date
5. **Frontmatter updated** — `version` bumped, `effective_date` set, `counsel_approved_by` and `counsel_approved_on` filled in. Where the final attorney read is waived, both fields say so plainly and claim no approval (the Listing Accuracy Policy, ruling 73, AECI-2315; the Review Guidelines, ruling 78, AECI-2330; all six documents since ruling 95, AECI-2461). On a bump, the superseded text is archived and the change history updated in the same PR (§27.3)
6. **PR merged** — new version goes live on next deploy
7. **Linear issue closed** — completed with link to the merged PR and effective date

### 27.3 Version history

Every version of a legal document has a stable URL on the site (AECI-1361). The repo is private, so its history is not a public record. Git still holds the editorial trail, linked to Linear and any counsel approval.

- **Current version:** `/legal/<slug>`, rendered from `apps/web/src/content/legal/<name>.md`. Indexable, canonical, in `sitemap.xml`.
- **Superseded version:** `/legal/<slug>/v<version>`, rendered from `apps/web/src/content/legal/versions/<slug>/v<version>.md`. That file is the superseded version's final text, copied unchanged. The page opens with "This is version X, superseded on <date>. Read the current version." It sets `robots: noindex` and canonicalises to `/legal/<slug>`. It gets `X-Robots-Tag: noindex, nofollow` in every env (`NOINDEX_PATH_PREFIXES`). It is left out of `sitemap.xml` and shares the `/legal/*` cache rules (`Cache-Tag: route:index`). An unknown version falls through to the 404 route.
- **Upcoming version (AECI-1610):** `/legal/<slug>/v<version>`, rendered from the same `versions/<slug>/v<version>.md` slot, committed before the version takes effect. It is upcoming because `LEGAL_UPCOMING` in `apps/web/src/app/legal/legal-manifest.ts` lists it as `{ slug, version, effectiveOn: 'YYYY-MM-DD' }`, not because of a frontmatter flag. `LEGAL_UPCOMING_PATHS` derives from that list. The file's `effective_date` is that day written out. The page opens with "This version takes effect on <date>. Until then the current version applies.", linking `/legal/<slug>`. *Since AECI-2234:* when the current file has no `effective_date` (a draft, so no version is in force), the page opens with "This version takes effect on <date>. It is the first version of the <title> to take effect." instead, with no link. It says nothing about the drafts (legal agent read, 2026-11-26). The check on the current file is exact, because a document has at most one upcoming version. It is held out of the index exactly like a superseded version: `robots: noindex`, canonical to `/legal/<slug>`, `X-Robots-Tag` via `NOINDEX_PATH_PREFIXES`, no `sitemap.xml` entry. A document has at most one upcoming version. It keeps the static `/legal/*` TTL with no purge, capped at its effective moment. The shared maps `LEGAL_AGREEMENT_UPCOMING_VERSIONS` (the two vendor agreements) and `LEGAL_POLICY_UPCOMING_VERSIONS` (the Listing Accuracy Policy and the Review Guidelines) mirror the entries, and specs pin them equal.
- **Current version at its own address (AECI-1610):** `/legal/<slug>/v<version>` serves the current version too, rendered from `<name>.md`. So one URL serves one version for life: upcoming, then current, then archived. Change notices link it, and without it the link in every notice already shown would 404 from bump day on. Every `/legal/<slug>/v<version>` page is served by one route: a URL matcher that reads the shape only, and a lazy `canMatch` (`legal-version-route.ts`) that reads `LEGAL_ARCHIVES`, `LEGAL_UPCOMING` and `LEGAL_CURRENT_VERSIONS` from `legal-manifest.ts`, so the version lists stay out of the initial bundle. A version with no page fails the guard and gets the 404 route. The registry throws when an entry there is not the current file's `version`. The page opens with "This address always shows version X. For the version that currently applies, see <document title>.", linking `/legal/<slug>`. It does not call the version in force, because a draft is not. It is held out of the index like the others: `robots: noindex`, canonical to `/legal/<slug>`, `X-Robots-Tag` (`LEGAL_CURRENT_VERSION_PATHS` in `NOINDEX_PATH_PREFIXES`), no `sitemap.xml` entry. It serves the text rather than redirecting, because a notice must link a fixed copy.
- **The effective date switches by itself (AECI-1689):** from its effective moment, 12:00 UTC of `effectiveOn`, an upcoming version is the current one with no deploy. For the Vendor Terms, the Managed Plan Agreement and, since AECI-1637 (2026-11-13), the Terms of Service and the Privacy Policy, it switches only once a `legal_versions` row published it with the same moment (§27.5): a row means its change notice went out, and no row means no switch on any surface. Publishing is refused in demo and production while `LEGAL_PUBLISH_ENABLED` is `"false"`, so each agreement's first effective date waits for that release. A published date is fixed: a row whose moment is not the entry's (the date moved after the publish) is in force nowhere, on the page, in a stamp or on the acceptance screen, and `/admin/legal` and the data-quality digest say so. Until AECI-1969 (2026-11-19) the Review Guidelines and the Listing Accuracy Policy had no publish record and switched on their date alone, with the site-wide band as their notice. *As built 2026-11-19 (AECI-1969, counsel Q68, ruling 54):* they now need a row too. A policy publish emails every claimed company the Vendor Terms change notice, and a company the email did not reach stays on the policy version it accepted (`apps/web/src/content/legal/README.md` "Which policy version a company is on"). *As built 2026-11-13 (AECI-1637, ruling 2):* this line named the Terms and the Privacy Policy here until then. They now need a row like the agreements, so a Terms or Privacy version with no row is in force nowhere. Their shared maps are `LEGAL_READER_CURRENT_VERSIONS`, `LEGAL_READER_UPCOMING_VERSIONS` and `LEGAL_READER_EFFECTIVE_ON`, decided by `legalReaderVersionInForce` beside the agreement rule. All maps are empty today, so nothing changes until a version is committed. After the moment `/legal/<slug>` serves the new text as current, `/legal/<slug>/v<new>` is the current version at its own address, `/legal/<slug>/v<old>` serves the old text superseded on the effective date, and the announcement lines stop. Every new acceptance stamps the new version. One rule decides it for the pages and the API, `packages/shared/src/api/legal-in-force.ts`. The legal pages have no database, so for any upcoming version past its moment (the two policies included since AECI-1969) the SSR Worker reads `GET /api/legal/published` and hands the browser its answer; a failed read keeps the old version current and caches the page for a minute (`CACHE_STRATEGY.md` §4). The bump-day change then becomes cleanup within two weeks, with no deadline: it produces the same pages and stamps byte for byte (`legal-bump-equivalence.spec.ts`), and a CI warning that never fails a check reminds after 14 days. The legal `README.md` has the steps in run order.
- **Legal index (AECI-2237):** `/legal` lists the six documents in `LEGAL_SLUGS` order. Each row links `/legal/<slug>` and shows the version in force and its effective date, or "Draft" while the date is blank. It decides the version in force the way each document page does: the `legalSwitched` route data, here every slug's answer (`resolveLegalSwitchedAll`), through `resolveLegalView`. It is indexable, in `sitemap.xml`, and on the `/legal/*` cache rules: `Cache-Tag: route:index`, the effective-moment TTL cap, and the one-minute TTL after a failed in-force read. No purge, the same as the document pages. It lists current versions only; it is not a version index.
- **Current pointer:** the current file's frontmatter `version`, exposed as `currentLegalVersion(slug)` in `apps/web/src/app/legal/legal-content.ts`. A spec asserts the shared agreement version map (`LEGAL_AGREEMENT_CURRENT_VERSIONS`, AECI-1362) equals it. It is the build's version; the version in force can be the upcoming one (above).
- **Change history:** every current file ends with `## Change history`. It has one line per version with its effective date, or "draft, never in force". A superseded version's line also carries its superseded date and archive link. A line carries nothing else: no summary of the change, no drafting passes, no counsel (AECI-2313, ruling 71, 2026-12-01). The change record lives in `apps/web/src/content/legal/README.md` and `docs/LEGAL_COUNSEL_RECORD.md`, and `legal-versions.spec.ts` fails a line over 25 words, in the current file and in any upcoming file. It covers all six current files with no exemption since AECI-2319 (2026-12-01) bumped the last two, Vendor Terms to 1.4 and Review Guidelines to 1.1. Archived files keep the lines they were published with. An upcoming version is not listed: announcing it never edits the current file, because for an agreement that would change the hashed text of a version in force (ruling on AECI-1610, 2026-11-12). Instead `LegalPage` builds the line "Version X takes effect on <date>. Read version X." from `LEGAL_UPCOMING`, linking the upcoming page, on `/legal/<slug>` and on the current version's own address. The current files promise that every version is listed under Change history, so the page also renders "Version X: takes effect on <date>." (the version linked) directly after the body, which ends with `## Change history`; the registry checks that section is last. The promise holds without a text edit. The upcoming file carries its own final change history, so it moves into `<name>.md` unchanged on bump day, and the registry checks that history as if the file were current.
- **Registry checks:** `legal-versions.ts` runs at module init and throws on a version collision, a filename/frontmatter mismatch, or a `versions/` file missing from both the `LEGAL_ARCHIVES` and `LEGAL_UPCOMING` manifests, or a second upcoming entry for one document. It also throws when a `LEGAL_CURRENT_VERSIONS` entry is not the current file's version, when an archived version is not listed in the change history, when a listed version or link does not resolve, when an upcoming version is not later than the current one, when its `effectiveOn` is not a real day, or when an upcoming file's `effective_date` label is not its `effectiveOn` day. It also throws when an upcoming file's own change history, read as current, does not list the old current version with its link and the effective date as its superseded date. Any of these fails `ng test`. No check reads the clock, so a passed effective date never turns `main` red.

**Superseded (AECI-1361):** the earlier plan here was a GitHub commit-hash permalink per version, plus an optional `/legal/versions` index page. The per-version URLs above replace both. There is no `/legal/versions` index; the on-page change history does that job. The `/legal` index (AECI-2237, above) lists current versions only.

### 27.4 Significant changes

When a change materially affects users (e.g. new data collection, expanded use of personal data), Stage 2+ may require notification to affected users via Resend. Stage 1 has no notification mechanism since users don't have persistent accounts that need notifying. *Note 2026-11-04 (AECI-1592): the Privacy Policy draft promises a notice on every page of the site for 30 days before a material change takes effect. The band is built: `LegalNoticeBand` in the app shell renders it by SSR from the committed `apps/web/src/content/legal/notices.json`, and each page's cache TTL ends at the window's boundaries (`docs/CACHE_STRATEGY.md` §4). The first notice also needs the upcoming-version page, because the notice must link to a version not yet in force. That page exists since AECI-1610 (§27.3). A spec refuses any notice with no `LEGAL_UPCOMING` entry for its version, or whose `effectiveDate` is not that entry's `effectiveOn`. The band runs through the effective day, so the spec also accepts a notice for the version that the same-day bump made current. The operator steps, in run order, are in the legal `README.md`. Note 2026-11-06 (AECI-1363, ruling 12): the Terms and the Privacy Policy drafts now also promise an email to every account holder before a material change, and the Terms say a change that reduces rights binds an account holder only after they accept it at their next sign-in. Built 2026-11-13 (AECI-1637): see the note below.*

*As built 2026-11-13 (AECI-1637, counsel Q34, ruling 12, and Chris's ruling of 2026-11-13 that signing in is the acceptance):* the email and the sign-in acceptance are built. (1) A material publish of the Terms or the Privacy Policy on `/admin/legal` emails every unbanned account holder before the version takes effect (`legal-account-change`, `docs/email.md`, `docs/NOTIFICATIONS.md`). It uses the same queue and PDF check as the agreement notice, one message per 25 accounts, a per-account `legal_notice_reader_deliveries` row and no unsubscribe link, because it is a legal notice. (2) Signing in is the acceptance. `/auth/login` always shows one line beside the sign-in buttons: "By signing in, you agree to our Terms of Service and Privacy Policy." Both names link to the documents. When a sign-in completes, `POST /api/auth/profile/ensure` writes one `terms_acceptances` row for the Terms version in force, with the user, email, version, time, the line's exact text and its SHA-256, the IP address and the browser, and its audit row in the same batch. Once per account per version. The write never fails the sign-in (`AUTH_AND_RLS.md` §3.1b). (3) The row is written for every Terms version in force, whatever its publish flag. `requires_acceptance` on a Terms version means it reduces rights. It then applies to an account holder only after they tick a box at their next sign-in (see the 2026-11-19 note below), never on continued use, and never to a claim that arose before it took effect. The email says so (`reader-terms-accept`). Other Terms changes bind by continued use (`reader-terms`). (4) There is no write guard. Nothing else is blocked, and a session that began before a new version stays on the earlier one until its next sign-in. (5) The acceptance record keeps email, version and time for the life of the account plus 6 years, even after the account is deleted, and drops the IP address and browser at 90 days (ruling 1, `DATABASE_SCHEMA.md` §8.6k). Only the Terms may need acceptance: the publish refuses it for the Privacy Policy (ruling 4), a change to which gets the email and the 30-day window alone. No reader document may be expedited. The site-wide band (AECI-1592) stays for visitors. No Terms or Privacy version is in force from a row today, so no account is emailed and no sign-in writes a row yet. Counsel answered the open question on whether the line is enough (`LEGAL_COUNSEL_RECORD.md`, Q63).

*As built 2026-11-19 (AECI-1637, counsel Q63, ruling 53; narrows ruling 43):* the line does not bind a reader to a rights-reducing change, so that change needs a tick box. A box is pending when a published Terms version with `requires_acceptance` is in force, took effect after the account was created, and no `terms_acceptances` row covers it. An account created by that sign-in never sees the box. It gets the line row, which covers the change on later sign-ins. When a box is pending, the sign-in writes no row and `POST /api/auth/profile/ensure` answers `terms_acceptance: { version }`. The callback sends the reader to `/auth/terms`, which shows one unticked box ("I have read and accept the updated Terms of Service.") and a link to that version. `POST /api/auth/terms/accept` writes the row with the box label, its hash and `checkbox_default_unticked = 1`. A reader who leaves without ticking stays signed in on the earlier version, and the next sign-in asks again. Since 2026-11-20 the page also shows the published summary of the change, read from `GET /api/auth/terms/pending`, with links to the new version and the one that applies now, and a "Not now" link that goes on without posting anything. The tick is still the only way to accept. Every other sign-in is unchanged: the line, the line row, no box. Nothing else is blocked (`AUTH_AND_RLS.md` §3.1b, `API_CONTRACTS.md`).

*As built 2026-11-19 (AECI-1969, counsel Q68, ruling 54):* a change to the Listing Accuracy Policy or the Review Guidelines is a Vendor Terms change, because the Vendor Terms incorporate both by number and date. Publishing one on `/admin/legal` emails every unbanned seat and the billing email of each claimed company (`legal-terms-change`) at least 30 days before it takes effect, with the version, its effective date, the summary, the archived link and the PDF. Every policy version is material. The site-wide band still runs for readers, but it is not the vendors' notice. A company the email did not reach stays on the policy version it accepted (`apps/web/src/content/legal/README.md` "Which policy version a company is on").

*As built 2026-11-26 (AECI-1870, counsel Q60, rulings 28 and 69):* a short notice goes out on the day the first in-force versions take effect. Nothing distinguished a first in-force version before this: the publish flow emails 30 days ahead, and the change notice consumer refuses at and after the moment. (1) The email `legal-first-effective` goes to every unbanned account holder, vendor seats included, one per person. A billing email that belongs to no account is not sent it. One email covers every document whose first in-force version took effect at the same moment, each with its version and date, linked to `/legal/<slug>`. An owner seat also reads that the vendor portal will ask it to accept the Vendor Terms, when they are in the list (AECI-1677). It is a service email: no unsubscribe, no marketing mute, no attachment, not pausable. (2) The daily `legal_first_effective_notice` job runs from the 12:00 UTC tick, the moment a version takes effect. It asks `legalFirstInForceMoments` (`packages/shared/src/api/legal-first-effective.ts`) which moments in the last 7 days saw a document's first in-force version take effect: in force at its own moment, not a draft, and with no earlier dated or published version. A later version never counts, and a moment more than 7 days old is never sent. The job queues one message per 25 accounts on the legal notice queue, then stamps `legal_versions.first_effective_notice_enqueued_at` on each row of the moment with a `legal_version.first_effective_notice_enqueued` audit row in the same batch, so a second run sends nothing. The consumer refuses a message before the moment and keys each send `legal-first-effective:{YYYY-MM-DD}:{profileId}`. (3) The band: a `notices.json` entry of `kind: "in-force"` shows "Our legal documents are now in force from {date}." with a "Read them" link to `/legal`, from 00:00 UTC of the effective day for 14 days. It is dismissed like a change notice, and the page TTLs end at its two boundaries. Its spec accepts it only when each version it names is the current one, dated that day, so it is added in the bump-day change. None could be added before AECI-2237 built the `/legal` page. The operator steps are in the legal `README.md`, and the check after the moment is in `docs/runbooks/legal.md`. *2026-12-17 (AECI-2571):* the entry for December 16, 2026, naming all six documents, was left out of the bump-day change because the band broke E2E, and was added back by AECI-2571 for the rest of its window, which ends at 00:00 UTC on December 30, 2026.

For Stage 1 launch, initial drafts of all four legal documents are produced from templates and reviewed by counsel before launch. *Corrected 2026-11-26 (AECI-1870):* this said the launch versions become version 1.0. They do not. Every draft version is pinned undated for good, because acceptances were given against it as a draft (counsel Q42). So the first in-force version of each document is always a new version number (`apps/web/src/content/legal/README.md`, "Change workflow" step 5).

### 27.5 Non-developer editing

If a non-developer (e.g. counsel directly) needs to propose changes without working in git, they can:

- Provide redlined Markdown or Word document to Chris or Bill
- Chris or Bill commits the change as described above
- Or, in Stage 2+, a simple admin UI for legal page editing can be built if the workflow becomes a friction point

Not pursued in Stage 1 — counsel-driven changes are expected to be infrequent and not worth admin UI overhead.

*Note 2026-11-12 (AECI-1688): a **publish** page exists now, `/admin/legal` (`ADMIN_PANEL_SPEC.md` §5.22). It does not edit text, which stays in git as above. For the Vendor Terms and the Managed Plan Agreement (and, since AECI-1637, the Terms of Service and the Privacy Policy: see the note after this one), once an upcoming version's file and manifest entries are committed and deployed and its PDF is uploaded by `.github/workflows/legal-pdf.yml`, an operator records it there: a summary of the changes, whether it is material, and whether it needs acceptance. That writes a `legal_versions` row (`DATABASE_SCHEMA.md` §8.6i) with the PDF's hash. The effective moment is 12:00 UTC of the manifest's day. It refuses a version less than 30 days out, unless a Vendor Terms change expedited for the law or an error. A material version's publish then emails the change notice (`legal-terms-change`, AECI-1620) to every affected company, with the PDF attached, and the page can send it again. The `LEGAL_PUBLISH_ENABLED` var keeps it off in demo and production until every issue on the legal gate list has shipped, and the release that sets the first effective date turns it on, because a passed effective moment blocks vendor writes on the portal acceptance screen until an owner accepts (AECI-1677, `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.24, ADR 0055). A version is in force from 12:00 UTC of its day in `LEGAL_AGREEMENT_EFFECTIVE_ON` or its `legal_versions` row, and a draft version never is, so the effective-date change bumps. ADR 0054 is the decision, and the steps in run order are in `apps/web/src/content/legal/README.md`.*

*Note 2026-11-13 (AECI-1637): four documents are publishable now, the two agreements and the reader pair, the Terms of Service and the Privacy Policy (`LegalPublishableDocument`, `LEGAL_PUBLISHABLE_DOCUMENTS`). The reader pair uses the same publish route, the same 30-day window and the same row-gated switch (§27.3), with three differences. The notice goes to accounts and not companies (§27.4). The Privacy Policy cannot take `requires_acceptance`. Neither may be expedited. `notice_vendor_count` holds the account count on those rows. The Review Guidelines and the Listing Accuracy Policy stay unpublishable.*

*Note 2026-11-19 (AECI-1969, counsel Q68, ruling 54): six documents are publishable now. The Listing Accuracy Policy and the Review Guidelines join on the Vendor Terms path: the same window and expedite, the company notice (`legal-terms-change`) to every claimed company, always material, never `requires_acceptance`, and the row-gated switch (§27.3).*

*Note 2026-12-10 (AECI-2478, ruling 97): a document's first in-force version needs only an effective moment in the future, not 30 days. Counsel's Q60 answer says text in a first version is not a change, so no 30-day notice is owed. Every later version keeps the 30-day window and the expedite rules above. "First" is decided from data: no `legal_versions` row of the document names another version, and no committed version of it has an effective day (`legalPublishIsFirstVersion`). A first version is never expedited. When it takes effect less than 30 days after its publish, its row records `short_window_reason = 'first_version'`. It still sends the change notice (ruling 62).*

### 27.6 Accessibility statement

**Built, not yet published.** `ACCESSIBILITY_STATEMENT_PUBLISHED` (`apps/web/src/app/accessibility/accessibility-published.ts`) is `false` until AECI-1687 runs the first real VoiceOver and NVDA pass. Until then the route, the footer link, the sitemap entry, the cache TTL and the cache tag are all off, and `/accessibility` is a 404. AECI-1687's last step sets the flag to `true`.

The accessibility statement lives at `/accessibility` (AECI-1673). Counsel advised it (Q40, 2026-11-11) and Chris ruled to publish it with a 10-business-day reply window (ruling 22, `docs/LEGAL_COUNSEL_RECORD.md`). The source is `apps/web/src/content/accessibility.md`, inlined at build time on the `/methodology` pattern. The page is static, indexable, in `sitemap.xml`, on the static-page TTL with `Cache-Tag: route:index`, and linked last in the footer's Legal column.

It is not a `/legal/*` page. Nobody accepts it, so it has no `version`, no archive and no change history. It shows a "Last updated" date. The §27.2 workflow does not apply, but `docs/LEGAL_IMPACT_REVIEW.md` §3 has a trigger table for it.

Counsel's four wording rules bind every edit:

1. Say "we aim to conform" to WCAG 2.1 AA. Never "compliant" or "fully compliant".
2. Say "we test each release" and say how. State only what is true on the day. Today that is axe in the `deploy.yml` `e2e-shard` jobs, behind the `e2e-and-integration` gate that blocks `deploy-staging`, and the manual keyboard and screen-reader checklist before major releases (`docs/a11y-manual-testing-checklist.md`).
3. Give one contact route: `support@aecintegrations.com`, the production `SUPPORT_EMAIL`.
4. Give a reply window we meet every time: 10 business days. The page promises a reply, not a fix. The operator step is `docs/runbooks/legal.md` "Accessibility barrier report (AECI-1673)".

`apps/web/src/app/accessibility/accessibility-statement.spec.ts` pins all four rules against the source file, and rule 3 against the API Worker's production `SUPPORT_EMAIL`. A change that makes a sentence false, such as dropping the axe gate, moving the inbox or changing the cadence, waits for the text change.

---

## 28. Application Naming Convention

Throughout this document and the codebase:

- **AEC Integrations** — full name, used on the website, in legal documents, marketing materials
- **AECi** — short form and nickname, used informally and where space is constrained
- **`aecintegrations.com`** — primary domain
- **`aeci`** — code-level prefix for variables, namespaces, and identifiers when needed

Avoid alternative phrasings ("AEC Integration Directory", "AEC Integrations Review", etc.) in user-facing surfaces — consistency is the brand.

---
