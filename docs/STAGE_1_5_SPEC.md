# AEC Integrations — Stage 1.5 Specification (Integration Redesign)

**Status:** Approved — ready for build
**Supersedes:** the integration portions of `STAGE_1_SPEC.md` — §4.4 (the single-row source→target integration page), the `/integrations/:id` row of the §3.1 route table, and the integration note in §7.5
**Inherits from:** Stage 1 (Phases 1–7 — foundation, data display, search, home, auth/reviews, requests, polish)
**Companion docs:** `DATA_OBJECT_VOCABULARY.md` (frozen vocab — source of truth for §2), `REVIEW_APP_PROMOTE_API.md` (promote contract — §5), `API_CONTRACTS.md` (endpoint shapes — §6), `DATABASE_SCHEMA.md` (table conventions — §6.1), `CACHE_STRATEGY.md` (cache tags — §7), `SEARCH_RANKING.md` (Algolia — §9)
**ADR:** `docs/adr/0018-claims-attach-to-mechanism-row-agreement-computed.md`

> **Data-layer note (ADR 0065, draft).** On the Postgres flip branch the application database is **PostgreSQL on PlanetScale, reached through Hyperdrive, with Drizzle over `pg`**. Production runs on Cloudflare D1 (ADR 0016) until cutover (AECI-2600). Supabase is auth-only. Every write in this spec goes through `getDb(env)` and, for multi-statement writes, a single `runBatch(db, [...])` that includes the `audit_log` row (the §26.1 invariant of `STAGE_1_SPEC.md`). On Postgres `runBatch` is one SERIALIZABLE transaction, retried up to 3 times on SQLSTATE 40001 or 40P01. On D1 it passed through to `db.batch`. There is no Prisma and no RLS on app tables (2026-12-23, AECI-2639, draft for the Postgres flip pending AECI-2600).

---

## 1. Overview & phasing

Stage 1.5 — **Integration Redesign** — is a focused, pre-launch redesign of the one surface in Stage 1 that misleads: the integration page. It lands two coordinated changes.

- **(A) The product-PAIR page.** Today an integration is rendered as a standalone `source → target` row at `/integrations/:id`. Two products can be connected by several mechanisms (a native connector _and_ a Zapier app _and_ a partner API), and the directionality of each is buried. Stage 1.5 replaces the per-row page with a single **context-oriented pair page** nested under a product — `/products/:contextSlug/integrations/:otherSlug` — that consolidates **every** mechanism between the two products into one view.
- **(B) The claim/attestation model.** Stage 1.5 adds a structured answer to _"what actually flows between these two products, and in which direction?"_ A **claim** is the unit: a closed-vocabulary `data_object` (RFIs, Budgets, Models…) moving in a `direction`, attached to a specific integration (mechanism) row. Claims carry **attestations** (who says so). In Stage 1.5 the only attestor is **AECi itself** (staff curation); vendor attestations — and everything that depends on them — are Stage 2.

The redesign is deliberately split into **two layers** so visible value ships before any data exists:

| Layer | What                                                          | Needs claim data?      | Ships                     |
| ----- | ------------------------------------------------------------- | ---------------------- | ------------------------- |
| **A** | The pair page — routing, 301 consolidation, SEO (§7)          | **No**                 | First (AECI-294)          |
| **B** | Claim rendering on the pair page — the data-flow section (§8) | Yes (seeded via §4–§6) | After the spine is seeded |

### 1.1 The 1.5 ⇄ Stage 2 split

Everything in Stage 1.5 is **AECi-seeded and read-only to the public**. The dividing line is the **vendor portal**: anything that requires a vendor to log in and assert something is Stage 2.

| In Stage 1.5                                                       | Deferred to Stage 2                                                                                           |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| Pair page + 301 consolidation (§7)                                 | Vendor attestation authoring (AECI-301)                                                                       |
| Claim model + AECi attestations (§3)                               | Conflict UI + notification pipeline (AECI-302)                                                                |
| `data_object` closed vocabulary (§2)                               | Version-diff timeline (AECI-303) — **shipped**, over the `product_versions` FKs rather than these date stamps |
| `computeAgreement` (vendor-vs-vendor; AECi-never-red) (§3.4)       | Paywalled integration depth (AECI-304)                                                                        |
| Read-only claim rendering — everything shows **"Unverified"** (§8) | Per-pair Algolia records + integrations search tab (§9)                                                       |

Because no vendor can attest in 1.5, **every claim renders "Unverified"** and the agreement engine can never produce a red "conflict" state (§3.4). The version stamps (`introduced_at`/`deprecated_at`) and the `vendor_a`/`vendor_b` attestation sources ship **additive and dormant** — present in the schema, exercised by Stage 2.

### 1.2 Issue map (the anchors this doc is the contract for)

Every Stage 1.5 issue opens with `**Spec section:** §X.Y (docs/STAGE_1_5_SPEC.md)`. The subsection numbering below is load-bearing — it must not be renumbered without updating the issues.

| Anchor              | Issue                                                     | Surface                                                                                                                                                   |
| ------------------- | --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| §2                  | AECI-287 _(done)_                                         | `data_object` controlled vocabulary                                                                                                                       |
| §3                  | —                                                         | Claim/attestation model (foundational; no single issue)                                                                                                   |
| §4.1                | AECI-290                                                  | Review app: Airtable `data_objects` + `integration_claims`                                                                                                |
| §4.2                | AECI-292                                                  | Review app: claim MCP tools + seeding playbook                                                                                                            |
| §4.3                | AECI-299                                                  | OPS: re-curate the catalog into claims                                                                                                                    |
| §4.4                | AECI-295                                                  | Review app: read-only Claims tab (QA)                                                                                                                     |
| §5                  | AECI-291                                                  | Promote contract: add `claims[]` (shared schema)                                                                                                          |
| §5.2                | AECI-296                                                  | Review app: emit `claims[]` from `buildPromotePayload`                                                                                                    |
| §6.1                | AECI-293                                                  | Main app: D1 schema (`taxonomy_data_objects` / `claims` / `attestations`)                                                                                 |
| §6.2                | AECI-297                                                  | Main app: `POST /api/promote` ingests `claims[]`                                                                                                          |
| §7                  | AECI-294                                                  | Pair page (Layer A) — routing / 301 / SEO                                                                                                                 |
| §8                  | AECI-300                                                  | Claim rendering (Layer B)                                                                                                                                 |
| §9                  | AECI-298                                                  | Search / SEO / Algolia follow-through                                                                                                                     |
| §11                 | AECI-339                                                  | Addendum A — search-intent pair indexing (this addendum)                                                                                                  |
| §11.2               | AECI-340                                                  | Dual-orientation indexable pair pages                                                                                                                     |
| §11.3               | AECI-341                                                  | Closest matches                                                                                                                                           |
| §11.4               | AECI-342                                                  | "Meaningful no" pair pages — scoring / template / tiered indexing                                                                                         |
| §11.5               | AECI-343                                                  | Per-pair "report a missing integration" CTA                                                                                                               |
| §11.6               | AECI-344                                                  | GSC measurement loop — gate + quarterly tier review                                                                                                       |
| §12                 | —                                                         | Addendum B — connector-role product detail: powered integrations (`integrations_as_connector` + hub view)                                                 |
| §12.7               | —                                                         | Catalog-scope note under both populated integration lists                                                                                                 |
| §13                 | AECI-708                                                  | Addendum C — connector presentation contract (this addendum)                                                                                              |
| §13.2 / §13.3       | AECI-713 _(done)_                                         | Endpoint Integrations split — direct lane + "Via {connector}" groups                                                                                      |
| §13.3b              | AECI-710                                                  | "Built within {host}" and the reciprocal Extensions section; never an integration, never counted                                                          |
| §13.4(1) / §13.4(3) | AECI-713 _(done)_                                         | Contract addition the split needs (`powered_by` on the product-detail embed; the endpoint read's union with the evidenced tier) + the connector cache tag |
| §13.4(2)            | AECI-707 _(done)_                                         | Powered-section self-exclusion — shipped with the role-varied template, because 707 promotes that section to the top of a connector page                  |
| §13.5               | AECI-721, AECI-789, AECI-1010                             | Count invariants — §12.5 resolved as B; the lockstep (26 expressions plus four exclusions since AECI-1010, asserted as `LOCKSTEP_SITES`)                  |
| §13.6               | AECI-707                                                  | Connector / hybrid role-varied product-detail template                                                                                                    |
| §13.7               | AECI-715 / AECI-716 (first bullet: **AECI-892** _(done)_) | Connector coverage surface + reachable-lane publication boundary; AECI-892 shipped the endpoint reach line only                                           |
| §14                 | AECI-2341 (epic AECI-2340)                                | Addendum D: product relations (`extension` / `module` / `member`) and the "Through {platform}" lane. §14.16 maps the build issues                         |

Prototypes (AECI-289) gate §7/§8 — build the production pair page and claim rendering **against the approved I3 prototype**. The §11 rows are **post-launch Addendum A** work (project "Pair-Page Search Intent (pSEO)"), not part of the original 1.5 critical path.

### 1.3 Critical path

```
287 (vocab) → 288 (this spec) → 291 (promote claims[] shared schema)
            → 293 (D1 schema) → 297 (promote ingest) → 300 (claim rendering)
```

The Review-app lane (290 → 292 → 295/296) and the OPS re-curation (299) run in parallel; the pair page (294, Layer A) needs none of them and ships first. The two locked architectural decisions — _claims attach to the mechanism row_ and _agreement is computed-not-stored_ — are recorded in **ADR 0018**.

---

## 2. `data_object` vocabulary

The `data_object` controlled vocabulary is **frozen** and lives in **`docs/DATA_OBJECT_VOCABULARY.md`** (with a generated machine-readable mirror, `docs/data-object-vocabulary.json`). **That document is the source of truth — this spec references it and does not duplicate the 33-term table** (one source of truth; the table drifts the moment it is copied).

A `data_object` is the **noun that flows between two integrated products** — the _what_ of an integration (RFIs, Budgets, Models…). It is the load-bearing middle term of claim identity (§3.1). The vocabulary mirrors the existing taxonomy vocabularies (`taxonomy_categories` / `taxonomy_audiences` / `taxonomy_phases`) in shape — `slug` / `name` / `description` / `display_order` — and adds one field, **`aliases`**.

The rules every consumer must honour (full detail in `DATA_OBJECT_VOCABULARY.md` §2–§5):

- **Closed and frozen.** Adding/removing/renaming a term is a deliberate vocabulary change — a PR that edits the doc and re-seeds **both** apps. Curators cannot mint a term by typing one.
- **Find-only resolution.** During promote (§5, §6.2) a free-text `data_object` value is matched against the canonical `slug` set, directly or via an alias. **An unmatched term is rejected, not auto-created** — it lands in the promote response's `skipped[]` with `kind: "claim"`, never a 500.
- **`slug` is the immutable identity key.** Renaming a slug would orphan existing claims. `name` / `description` / `aliases` / `display_order` may be edited freely (presentation/matching metadata, not identity).
- **`aliases` is resolver metadata.** A case-insensitive synonym list the seeding AI and the promote resolver map onto a canonical slug ("Requests for Information" → `rfis`). Whether D1 materialises an `aliases` column or keeps the map beside the seeder is a §6.1 decision; either way the doc is the source of the mapping.
- **Deterministic ids + idempotent seed.** Ids are **UUIDv5 derived from the `slug`** (the convention `apps/api/seed/taxonomy.sql` already uses), so they are stable across re-runs and across both apps and are **not stored** in the doc/JSON. Seeding is an UPSERT keyed on `slug` (`ON CONFLICT(slug) DO UPDATE`); it never deletes.

### 2.1 Naming across the two apps

The vocabulary is one logical list seeded into two stores with each store's own naming convention. **This spec sets the canonical names** (reconciling a `data_objects` shorthand that appears in some issue drafts):

| Store               | Table / file                         | Convention it mirrors                                                         |
| ------------------- | ------------------------------------ | ----------------------------------------------------------------------------- |
| Review app (own D1) | **`data_objects`** lookup table      | sibling lookup tables `categories` / `disciplines` (no prefix)                |
| Main app (D1)       | **`taxonomy_data_objects`**          | the existing `taxonomy_categories` / `taxonomy_audiences` / `taxonomy_phases` |
| Main app seed       | **`apps/api/seed/data-objects.sql`** | `apps/api/seed/taxonomy.sql`                                                  |

The relational claim tables are **not** taxonomy and carry no prefix: D1 `claims` + `attestations` (§6.1); the review app's authoring table is `claims` (§4.1).

---

## 3. Claim/attestation model

This section is the conceptual heart. It is implemented in the review app (§4), travels over promote (§5), is stored in AECi's D1 (§6), and is rendered on the pair page (§8). It is the same model in every layer.

### 3.1 Claim identity — claims attach to the mechanism row

A **claim** asserts that a particular `data_object` flows in a particular `direction` through a **specific integration (mechanism) row**. Its identity is the triple:

```
(integration_id, data_object_id, direction)
```

The **integration row is the anchor** (ADR 0018). Consequences:

- A pair of products connected by **two mechanisms** (e.g. a native connector and a Zapier app) that both move RFIs yields **two claims** — one per integration row. The pair page (§8) groups them under the pair but they remain distinct rows. _(The §3.5 headline counts that data_object once — AECI-1042.)_
- Consolidation onto the pair page needs **no `integrations`-table migration**: there is no unique pair index today (`apps/api/src/db/schema.ts` integrations table — only non-unique `source`/`target` indexes and a distinct-endpoints check), and Stage 1.5 adds none. The pair page is a _query-time_ grouping (§7), not a stored entity.
- The unique index `(integration_id, data_object_id, direction)` (§6.1) makes promote ingest an idempotent upsert (§6.2). _(Intended from the start; actually true only since AECI-604 — the 1.5 ingest shipped as delete-and-reinsert. See the §6.2 note.)_

**Amended by AECI-721 (2026-08-31): the anchor is polymorphic, the identity is not.** "The mechanism row" now means a row of _either_ delivered-tier table — `integrations`, or `connector_evidenced_pairs` for an edge an iPaaS delivers (§13.1). `claims` carries both FKs, nullable, with a CHECK that exactly one is set, and the identity triple becomes `(anchor_id, data_object_id, direction)` where `anchor_id` is a STORED generated `coalesce` of the two.

Nothing above changes in substance. The anchor is still the mechanism row, still not the pair, and the identity is still immutable — the migration passed each moved edge's id verbatim to its evidenced pair, so all 85 production claims kept the same `anchor_id` value and only changed which column holds it. The generated column is load-bearing rather than cosmetic: a nullable `integration_id` in the unique index would break the identity outright, because SQLite treats NULLs as distinct. ADR 0018 carries the dated amendment.

**Amended again by AECI-891 (operator ruling, 2026-09-13): a claim can anchor to a REACHED pair, and AECi carries it.** The anchor gains a third arm, `claims.connector_pair_id` → `connector_pairs(id)` (`DATABASE_SCHEMA.md` §9a.5), and this arm is not like the other two. `integrations` and `connector_evidenced_pairs` are both **delivered**: somebody built the integration. `connector_pairs` is the **reachable** tier: nobody built anything, and the two ends are merely joinable through that connector. Say which one you mean wherever you describe an anchor, because a surface that renders all three the same way turns reach into a delivery claim — the exact error Addendum C's I24 ruling exists to prevent.

Three consequences, and only the first is a code shape:

- **The CHECK is a sum, not a chain of `<>`.** With two terms `a <> b` said "exactly one"; with three, `a <> b <> c` parses as `(a <> b) <> c` and is TRUE when all three are set. `claims_anchor_check` sums the three `IS NOT NULL` booleans and compares to `1`. The identity triple is unchanged — `anchor_id` simply coalesces three columns instead of two, and the id spaces cannot collide because `connector_pairs.id` is a review-app record id while the other two are UUIDs minted here.
- **The alternative was rejected on the same grounds.** Translating the upstream anchor onto `connector_evidenced_pairs` at promote time would have minted a _delivered_ row for a pair nobody built, which is worse than carrying the reach anchor honestly.
- **Nothing renders it, and that is a stated carve-out.** A pair-anchored claim can land; no surface reads one. The reachable pair page is **AECI-716** and is unbuilt, and §13.7's endpoint summary line enumerates nothing. Attestation is closed to it by construction, because the authority read scopes on `integration_id IS NOT NULL` (ADR 0018's 2026-08-31 amendment).

### 3.2 Direction encoding — stored vs context-relative

Direction is stored **relative to the integration row's own two endpoints**, and exposed at the API **relative to the page's context product**. Keep the two representations distinct.

**Stored (AECi D1 `claims.direction` — and, since AECI-921, `integrations.direction` too; plus the review app's own claims table):** one of

| Stored value | Meaning                                     |
| ------------ | ------------------------------------------- |
| `a_to_b`     | flows from endpoint **A** to endpoint **B** |
| `b_to_a`     | flows from endpoint **B** to endpoint **A** |
| `both`       | bidirectional                               |

where **A = the integration's `source_product_id`** and **B = its `target_product_id`** (the stored endpoint order on the row). This is canonical and never depends on which product the visitor is viewing.

> **Amendment (AECI-996, 2026-09-17) — the evidenced-pair anchor.** A claim anchored on a `connector_evidenced_pairs` row is stored relative to **that** row's endpoints, where **A = `product_a_id`** and **B = `product_b_id`**, the id-sorted canonical order (`DATABASE_SCHEMA.md` §9a.6). The same holds for its attestations' `vendor_a` / `vendor_b` slots. The payload still speaks source → target (`REVIEW_APP_PROMOTE_API.md` §3.5), so when the integration's source is B the writer flips every one-way direction and every vendor slot (`both` and `aeci` are unchanged), swapping contents in place where a flip would collide with a unique index. The rule is `apps/api/src/lib/claim-frame.ts`, and it runs on ingest and on both cross-table moves. Before AECI-996 the writers copied claims across unchanged, so one-way claims on reversed pairs rendered backwards on the product page. The `connector_pairs` anchor (AECI-891) is unaffected: its wire direction is already relative to the pair's stub A/B.

**Context-relative (API / `packages/shared`):** the pair page is viewed _from_ a context product. The API translates the stored direction into the visitor's frame:

| Stored   | Context product = A | Context product = B |
| -------- | ------------------- | ------------------- |
| `a_to_b` | `outbound`          | `inbound`           |
| `b_to_a` | `inbound`           | `outbound`          |
| `both`   | `both`              | `both`              |

So a claim stored `a_to_b` reads as **"outbound"** on product A's pair page and **"inbound"** on product B's. The translation is a pure function in `packages/shared` (the same place `defaultIntegrationContext` lives — §7); the stored value is never rewritten.

> **Amended 2026-09-14 by AECI-921 — the mechanism ROW uses this vocabulary too.**
>
> `integrations.direction` was `one-way | bidirectional`, and §7.1 below described a second,
> parallel translation for it. There is now only one. `one-way` became `a_to_b` and `bidirectional`
> became `both` (migration `0034`, a pure re-spelling that changed no row's meaning), so
> `integrationDirectionForContext` is a null-tolerant delegate to `claimDirectionForContext` rather
> than a second implementation of the same table above.
>
> **Why it had to change.** The two-value form could not express "flows from B to A". That is not a
> gap you can route around, because the review app orders an integration's endpoints by **who built
> the connector**, not by which way data moves. When the builder is the data _consumer_ — Power BI
> reading BigQuery, Tableau reading Snowflake, ArcGIS reading a CDE — the row had no correct value
> to store, wrote `one-way`, and the pair page rendered the exact reverse of the truth. AECI-920
> confirmed 14 such rows from a single keyword probe and holds the upstream correction; this spec
> change is what gives that correction somewhere to land.
>
> **One spelling survives, and only outside this section.** `one-way | bidirectional` is now a
> **context-free presentation** vocabulary, used where a list has no context product to frame an
> arrow against — the Algolia `direction` facet, and the `?direction=` filter on
> `GET /api/integrations` until AECI-2394 retired that list (2026-12-07). `presentedDirection()` in `integration-context.ts` is the only bridge to
> it and is deliberately lossy. So there are now **three** representations, not two: **stored**
> (`a_to_b`…), **context-relative** (`outbound`…), and **context-free** (`one-way`…). Keep all
> three distinct. Because the Algolia record keeps only the context-free spelling, its endpoint
> order carries the flow: on a `one-way` record `source` is the sender, for both row kinds
> (AECI-1939, `SEARCH_RANKING.md` §3.3). A card with no context product names both products
> instead of printing "One-way": `pairFlowSentence()` (`products/pair-direction-labels.ts`) says
> "{A} sends to {B}" or "{A} and {B} sync both ways".

### 3.3 Attestation shape

An **attestation** records _who asserts a claim_. Attestations hang off a claim (AECi D1: relationally in `attestations`; review app: as a JSON array on the claim row — §4.1).

| Field           | Type                                 | Notes                                                                                                                                                                                                                                                                                                         |
| --------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `source`        | `'aeci' \| 'vendor_a' \| 'vendor_b'` | who attests. `vendor_a` / `vendor_b` map to the integration's endpoint-A / endpoint-B vendors. **In Stage 1.5 only `aeci` is ever written.**                                                                                                                                                                  |
| `asserted`      | boolean                              | `true` = this source affirms the claim; `false` = denies it. AECi seeds `true`.                                                                                                                                                                                                                               |
| `introduced_at` | date \| null                         | **dormant in 1.5** — a coarse version stamp. AECI-303 ships the §9 diff over the PRECISE `introduced_version_id`/`deprecated_version_id` FKs (Stage 2 migration 2) instead; these dates remain the fallback for the claims promote writes, and a claim with neither is **always present** at every selection. |
| `deprecated_at` | date \| null                         | **dormant in 1.5** — version stamp.                                                                                                                                                                                                                                                                           |
| `note`          | string \| null                       | optional provenance/source note. **Audience: never public.** An `aeci` note is curation-internal (AECI-779). A vendor note, affirm or deny, is seen only by the other company and AECi (AECI-1139). See the notes below.                                                                                                                                        |

`vendor_a` / `vendor_b` and the version stamps are **additive and dormant**: present in schema and contract, written by no 1.5 code path.

> **Stage 2 update (AECI-603, 2026-08-14).** `vendor_a` / `vendor_b` are no longer dormant, and the table above is no longer the whole row. Migration 1 of the AECI-514 epic added **`attested_by_vendor_id`** (which vendor identity filled the slot — `confirmed` requires two _distinct_ ones) and **`retracted_at`** (supersession, which is **not** what `introduced_at`/`deprecated_at` mean — those stay version stamps exactly as defined above). Which slot a caller may write derives from product ownership in `product_vendors`, never from the request. See `docs/STAGE_2_ATTESTATIONS_SPEC.md` §2 and `docs/DATABASE_SCHEMA.md` §5a.2.

> **Audience of `note` (AECI-779, 2026-09-04).** The row above assigned `note` a type but never an
> **audience**, and that gap shipped: the AECI-300 provenance popover rendered the AECi seed note to
> readers, publishing AECI-299's machine-prefixed research annotations (`ai_seed: …`, the URL a fact
> was scraped from, notes-to-self about how `direction` was set) as AECi's own account of an
> integration. **§8 — the render contract AECI-300 was built against — specifies the claim section in
> full and never mentions a popover or a note;** both were introduced in implementation (commit
> `2c54be78`). The apparent authorization in `API_CONTRACTS.md` ("for the annotated provenance (§8)")
> was written by that same commit, citing a section that contains no such requirement — so do not
> read it as one.
>
> The rule, now explicit: **an `aeci`-sourced note is curation-internal.** It is accepted on promote
> and stored for curator QA (§4.4's Claims tab is a read-only curator view — that is the audience it
> was always for), and it is suppressed at every reader mapper. AECI-779 let a **vendor**-authored
> note render. AECI-1139 withdrew that carve-out; see the next note.
>
> **As-built (2026-09-24).** The `ClaimProvenance` popover no longer renders the History section:
> its `timeline` input and `historyRequested` output are gone, and the pair page no longer calls
> `GET …/integrations/:otherSlug/timeline` from the browser. `toClaimTimelineEntry` is unchanged and
> still deployed (`API_CONTRACTS.md` §6.3) — there is just no web consumer left to call the endpoint.

> **No note is public (AECI-1139, 2026-09-28).** Ruling (Chris): "No notes at all." A vendor note,
> affirm or deny, is private to the other company and AECi, exactly like the seed note is private to
> AECi. The public pair read and the timeline read return `note: null` on every attestation, and
> their read configs in `apps/api/src/lib/drizzle-helpers.ts` do not select the column. Both mappers
> are covered, `toPairClaimAttestation` (the popover) and `toClaimTimelineEntry` (the timeline). They
> are reached from different routes, so a rule on one alone would leave the note published by the
> other. That lockstep is pinned by a test in each route spec. The `readerFacingNote` filter that
> AECI-779 added is gone, because the ruling left it nothing to decide. The vendor portal still shows
> the note to the other company and its author, and the audit row keeps it for AECi. The governing
> rule is `STAGE_2_ATTESTATIONS_SPEC.md` §4.3.

### 3.4 Computed agreement — `computeAgreement` and the AECi-never-red rule

Agreement is **computed from the attestation set, never stored** (ADR 0018). A single pure function owns it:

```
computeAgreement(attestations) → AgreementState
```

It lives at **`packages/shared/src/agreement.ts`** (AECI-300) so the API, SSR, and tests share one implementation.

Rules:

- **Only vendor attestations vote.** Agreement is a _vendor-vs-vendor_ signal: it asks whether the two vendors of a pair agree about a data flow. **The AECi attestation is excluded from the vote** — it is the baseline/seed, not a party to the disagreement.
- **AECi-never-red.** Because AECi never votes, an AECi-only claim can **never** produce a `conflict` state. The conflict (red) state requires two distinct vendors to disagree — impossible until the Stage 2 portal exists.
- **Distinct vendor identities** _(added by AECI-605 — `STAGE_2_ATTESTATIONS_SPEC.md` §4)_. Votes are deduped by `attestations.attested_by_vendor_id`, and **`confirmed` requires two of them**. `product_vendors` is many-to-many, so one company can own _both_ endpoints of an integration and fill both attestation slots; without the dedupe it could affirm both and manufacture "Vendor-confirmed" on its own intra-portfolio integrations. A single vendor affirming alone resolves **`single_source`**, never `confirmed`. Retracted attestations (`retracted_at IS NOT NULL`) do not vote — note that `deprecated_at` is a _version stamp_ (§3.3), not retraction, and never gates the read.
- **Denying only stays `unverified`.** A claim every voting vendor denies is not a conflict. Since AECI-1140 (ruling 2026-10-27) it is **refuted** (`isClaimRefuted`): it keeps the `unverified` state but reads "A company says no" and leaves the §3.5 counts. `STAGE_2_ATTESTATIONS_SPEC.md` §4.2–§4.3.
- **Stage 1.5 reality.** With only an `aeci` attestation present, every claim resolves to an **"Unverified"** state and renders as such (§8). The agreement engine ships fully but, by construction, only ever returns the unverified branch in 1.5.

`AgreementState` is enumerated in `agreement.ts` as `unverified | single_source | confirmed | conflict` (ascending verification); the 1.5-reachable value is the unverified one. The other three branches are implemented and unit-tested against synthetic vendor attestations so Stage 2 inherits a proven function. The full outcome matrix lives in `STAGE_2_ATTESTATIONS_SPEC.md` §4.2, and the render contract for each state in §4.3.

### 3.5 The `confirmed / total` sync headline

> **Ruling 2026-09-28 (Chris): the summary band and ratio line are replaced by the per-card At a
> glance row.** (AECI-1142.) The pair page now leads its data section with a plain `h2`, **"N
> types of data shared"**, built from `total` alone. There is no Bone summary band, no
> `confirmed / total` ratio line, no "confirmed by one company only" clause, no band subline and no
> ratio `i` popover: the per-row agreement badges already say who confirmed what, claim by claim.
> Each mechanism card instead carries an **"At a glance"** strip (see the AECI-1142 note at the end
> of this section). Everything below that describes the rendered ratio, the subline and the
> popover is **historical**. The three counts are still computed and still on the wire, and the
> rules for them below still hold, but the web renders `total` only.

The pair page leads its data-flow section with a headline of the form **"N types of data shared"** (worded "N data objects sync" until AECI-1142, see the note below). Until AECI-1142 it also carried a verification ratio **`confirmed / total`**:

- **`total`** — the number of distinct **data objects** on the pair: distinct `data_object` slugs across every live claim, all directions, all mechanisms, both delivered anchors (`integrations` and `connector_evidenced_pairs`). A **refuted** claim (every voting vendor denies it, `isClaimRefuted`) is not counted (AECI-1140, ruling 2026-10-27). An object with one refuted claim and one live claim still counts.
- **`confirmed`** — data objects with at least one claim whose computed agreement is vendor-confirmed.
- **`single_source`** _(added by AECI-605 — `STAGE_2_ATTESTATIONS_SPEC.md` §4.3)_ — data objects with at least one claim exactly one vendor affirms with the counterparty silent, and **no** confirmed claim. An object is in at most one of the two counts, so `confirmed + single_source ≤ total`.

> **Amendment (AECI-1042, 2026-09-22) — the headline counts objects, not claim rows.** Until this change `total` was the distinct **claim** count, so a data_object moving through two mechanisms counted twice (the §3.1 consequence carried straight into the headline). The header reads "N data objects sync", so a pair with a native connector and a Zapier app that both move RFIs over-stated its coverage, and a duplicate integration row doubled it. The count is now taken over distinct `data_object` slugs, in `computeSyncHeadline` (`packages/shared/src/agreement.ts`). §3.1 is unchanged: those remain **two claims**, and both still render under their own mechanism. Only the headline de-duplicates. `removed` claims stay excluded before the count (AECI-303).

_(Historical: the ratio line was removed by the 2026-09-28 ruling above.)_ `single_source` is reported as its **own clause**, never added into `confirmed` — folding a one-sided assertion into the bilateral figure is the overstatement `STAGE_2_SPEC.md` §8.1(4) forbids. The rendered line reads e.g. "3 of 12 confirmed by both vendors · 4 confirmed by one vendor only", and the second clause is omitted entirely at zero rather than rendered as "0".

> **As-built (2026-09-24).** The numerator clause was reworded from "N of M vendor-confirmed" to
> "N of M confirmed by both vendors" (`@@pair.dataflow.ratio` → `@@pair.dataflow.ratio.bothVendors`):
> a pair page always shows two vendors, and "vendor-confirmed" read as a count of vendors rather
> than of data objects. A new `i` popover, `apps/web/src/app/products/confirmed-ratio-info.ts`
> (`aec-confirmed-ratio-info`), sits beside the ratio and names the two vendors who must both sign
> off, falling back to generic "both vendors" copy when a vendor name is missing or both endpoints
> share one vendor. Its "Until then, a flow comes from AECi's own research" line renders only under
> the same `awaitingVendors` gate as the band subline, so it never credits AECi once a vendor has
> attested. The "confirmed by one vendor only" clause is unchanged.
>
> **Removed by AECI-1142 (2026-09-28).** The ratio line went with the band, so `confirmed-ratio-info.ts`
> and its spec had no consumer left and were deleted. Its `@@pair.dataflow.ratio.*` and
> `@@pair.dataflow.subline.aeciAsserted` ids no longer exist in the source.

In Stage 1.5 **both counts are 0** for every pair (no vendor attestations), so the headline communicates breadth ("12 types of data shared") with an honest **"Listed by AEC Integrations"** posture, never a fake trust signal. _(The ratio these counts fed is no longer rendered; see the ruling at the top of this section.)_

> **As-built (AECI-1142, 2026-09-28) — plain buyer words, and At a glance.** The pair
> page stopped speaking in the data model's terms. The reader copy now reads:
>
> | Surface | Before | Now |
> |---|---|---|
> | Headline | N data objects sync | N types of data shared |
> | Ratio | N of M confirmed by both vendors · N confirmed by one vendor only | removed |
> | Band subline | These flows are asserted by AECi. | removed |
> | Header chip, vendor branch | Vendor-maintained · Updated {date} | Vendor maintained (no date on the pair page; each card states its own) |
> | Header chip, AECi branch | Maintained by AEC Integrations | AEC Integrations maintained |
> | Popover title | Provenance | Sources |
> | Popover lines | {Vendor} asserts / disputes this flow; AECi asserts this flow | {Vendor} confirms this; {Vendor} says this is not accurate; Listed by AEC Integrations |
> | Conflict footer | The two vendors describe this flow differently. We show both accounts rather than pick one. | {A} and {B} disagree about this. We show both answers and do not take sides. |
> | Badges | Unverified · AECi, Both vendors confirmed, Vendors disagree | Listed by AEC Integrations, Confirmed by both companies, Companies disagree |
> | Card chip | N data objects | N types of data |
>
> The i18n ids are unchanged except where a string gained a placeholder or split
> (`@@pair.claim.provenance.aeciListed`, `@@pair.claim.provenance.closing.conflict.named`).
>
> **Ruling 2026-09-28 (Chris): the summary band and ratio line are replaced by the per-card At a
> glance row.** Two layouts were compared behind a dev-only `?band=` param, which is now removed
> (code, cache key and tests). What shipped:
>
> - **The heading.** "N types of data shared" is a plain `h2` above the mechanism cards
>   (`data-testid="pair-data-heading"`). With no claims it carries the AECI-919 empty copy (§8)
>   instead. The version-diff summary and "Show the latest versions" sit under it.
> - **At a glance, per card.** Price (`pricing_model`; since AECI-1158 it links to the owner's
>   `pricing_url` when that is an `http(s)` URL, reads "See pricing" when only the URL is set, and
>   is hidden when neither is), Release stage (`maturity`), How you get it
>   (the kind, plus "Offered by {owner}" or "Through {connector}", or both), and Last checked (the
>   row's own `last_reviewed_at`, UTC, `MMMM d, y`). Per card because each is a column of one
>   integration row: a pair with a native connector and a Zapier app has two prices. An empty
>   fact is left out, and the strip is left out when all four are empty. It renders in Basic and
>   Detailed alike. The contract fields are in `API_CONTRACTS.md` (additive, `.optional()`).
> - **No repetition.** The kind chip and the "Offered by / Powered by" byline moved into "How you
>   get it", so the card header shows the mechanism name alone. The header maintenance chip drops
>   its date, because each card states its own.
> - **The tint.** The strip takes the removed band's ground, Bone (`--accent-warm`), with a
>   `border-default` border and no shadow. The strip only, never the whole card: the claim lanes
>   below are already tinted boxes. Labels stay `text-secondary`; axe reports no contrast issue.
> - **The header chip (maintenance marker, `STAGE_2_ATTESTATIONS_SPEC.md` §13.5).** **Ruling 2026-09-28 (Chris): the maintenance chip uses exactly two labels everywhere, "AEC Integrations maintained" and "Vendor maintained".**
>   That covers the pair page, product detail, vendor detail and every other consumer of
>   `maintenance-marker.ts`. The company is never in the visible label. Where the page can
>   prove who wrote (product and vendor pages), an sr-only suffix names it: "Vendor maintained:
>   Procore Technologies keeps this up to date". The pair page passes no name and no date.
>   *Since AECI-1666 (2026-11-17) the chip is retired. Its wording is the record line that opens
>   the page's "About this listing" panel, as plain text (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5.8).*
---

## 4. Review app (bamako) — authoring & re-curation

The Review app (`aec-integrations-review`, codename _bamako_) is the **system of record** for claims, exactly as it is for products/vendors/integrations. AECi staff (and Claude via MCP) author claims there; they reach the main app only through promote (§5). Authoring is **MCP-first** in 1.5 — the Review app has no integration editor UI today, and building one is out of scope. A cross-repo handoff for the bamako team lives at **`docs/stage-1-5-review-app-handoff.md`**.

### 4.1 Airtable `data_objects` + `integration_claims` tables (AECI-290)

> **Historical, kept as built (AECI-797, 2026-09-13).** This subsection records what AECI-290 shipped, when the review app ran on an Airtable base. The review app moved onto its own Cloudflare D1 on **2026-08-25** (ADR 0029) — the two tables are D1 tables now, and the claims table is named `claims`. The _model_ below is unchanged; only the store is.

- **`data_objects`** — a new lookup table mirroring the existing `categories` / `disciplines` lookups: `Name`, `slug`, `description`, `display_order`, `aliases`, `deprecated_at`. **Seed it from the frozen vocabulary** (`DATA_OBJECT_VOCABULARY.md` §4 / the JSON mirror).
- **`integration_claims`** — the authoring table for claims. Each row **links to one integration record** (the mechanism anchor — §3.1) and carries:
  - a link to one `data_objects` row,
  - `direction` (`a_to_b` / `b_to_a` / `both`, stored relative to the integration's source/target — §3.2),
  - **`attestations` as a JSON array** (the §3.3 shape), mirroring the existing JSON-on-a-row pattern used by `integrations_discovery_candidates` — not a separate Airtable table.

Keeping attestations as JSON in Airtable (relational in D1 — §6.1) matches each store's grain: Airtable authors a compact editable blob; D1 normalises it for query.

### 4.2 Claim MCP tools + seeding playbook (AECI-292)

MCP is the authoring seam. Add `server/mcp/tools/claim-tools.ts` exposing:

- `list_claims`, `get_claim` — read.
- `create_claim` — resolves its `data_object` **find-only** against the seeded `data_objects` (slug or alias; a miss is an error to the caller, never an auto-create), attaches to an integration row, sets `direction`.
- `update_claim` — edit direction / data_object.
- `add_attestation` — append an attestation (in 1.5, `source: 'aeci'`).

Ship a **`seed-claims-from-integrations.md` playbook** that drives staff/Claude through converting an existing integration's free-text description into structured claims via these tools. This is the instrument AECI-299 runs at scale.

### 4.3 OPS — re-curate the catalog into claims (AECI-299)

A **tracked work item, not a code change.** Staff run the §4.2 playbook over the existing catalog so the pair page (§8) has data to render. Long-running; **overlaps the main-app build** (the pair page ships first without it). The output is AECi attestations only — everything stays "Unverified" until Stage 2.

### 4.4 Read-only Claims tab in product-detail (AECI-295)

Give curators a read-only view to QA the §4.3 seeding. In the Review app's Angular product-detail page, add a **"Claims" tab** that reads the product's claims (via `GET /api/claims` or an extension of `routes/integrations.ts`) and lists them grouped by integration, showing `data_object`, direction, and attestation sources. **No editor** — authoring stays in MCP for 1.5.

---

## 5. Promote contract extension — `claims[]` (AECI-291)

Claims travel from the Review app to the main app over the **existing** `POST /api/promote` pipeline (`docs/REVIEW_APP_PROMOTE_API.md`; main-app contract `docs/API_CONTRACTS.md` §6.12). This is the **cross-repo pivot** — land the shared schema early; it unblocks both the Review emit (§5.2) and the main ingest (§6.2). The contract types live in `packages/shared` and are consumed by both repos.

### 5.1 The `claims[]` shape (shared schema)

Add to `packages/shared/src/api/promote.ts`:

- **`PromoteClaimSchema`** — one claim:
  - `dataObject`: string (slug **or** name/alias; resolved find-only — §2),
  - `direction`: `'a_to_b' \| 'b_to_a' \| 'both'`,
  - `attestations`: `PromoteAttestationSchema[]`.
- **`PromoteAttestationSchema`** — `source` (`'aeci' \| 'vendor_a' \| 'vendor_b'`), `asserted` (boolean), optional `introducedAt` / `deprecatedAt` / `note` (dormant fields accepted but unused in 1.5).
- Claims are nested **under each integration** in the payload (claims attach to the mechanism row — §3.1): each `integrations[]` entry gains an optional `claims: PromoteClaim[]`.

**Withhold rule (reuses the existing integration rule).** A claim is only emitted/ingested when its integration is — i.e. when **both** of the integration's endpoints are promoted. A claim whose integration is withheld (other endpoint not promoted yet) is itself withheld, and a claim whose `dataObject` fails find-only resolution lands in the promote response's **`skipped[]` with `kind: "claim"`** (never a 500), consistent with how unresolved integrations/usefulness are reported today.

### 5.2 Review-app emit from `buildPromotePayload` (AECI-296)

In the Review app (`server/services/promote.ts`):

- Define `ClaimPayload` / `AttestationPayload` (matching the §5.1 shared shape).
- In `buildPromotePayload`, assemble `claims[]` under each integration from the `integration_claims` rows (§4.1).
- **Withhold a claim** when its integration's endpoints aren't both promoted — reuse the existing integration-withholding logic rather than duplicating it.

---

## 6. Main-app D1 schema + promote ingest

### 6.1 D1 schema — `taxonomy_data_objects` / `claims` / `attestations` (AECI-293)

Additive migration only (drizzle-kit `pnpm db:generate`, then the migration apply. That was `wrangler d1 migrations apply` when built. On the Postgres flip branch it is `db:migrate:pg`. See `docs/migrations.md`). **No change to the `integrations` table.** Edit `apps/api/src/db/schema.ts`:

- **`taxonomy_data_objects`** — mirror `taxonomyCategories` exactly (`id` UUID PK, `slug` unique, `name`, `description`, `display_order`, `created_at`, `updated_at`); optionally an `aliases` column (resolver metadata — §2; a §6.1 implementation choice). Seeded from `apps/api/seed/data-objects.sql` (UUIDv5-by-slug, idempotent upsert — §2).
- **`claims`** — `id` PK; `integration_id` → `integrations(id)` `on delete cascade`; `data_object_id` → `taxonomy_data_objects(id)`; `direction` (`a_to_b` / `b_to_a` / `both`, check-constrained); timestamps. **Unique index `(integration_id, data_object_id, direction)`** — the §3.1 identity, and the upsert key for ingest.
- **`attestations`** — `id` PK; `claim_id` → `claims(id)` `on delete cascade`; `source` (`aeci` / `vendor_a` / `vendor_b`, check-constrained); `asserted` (boolean); **dormant** `introduced_at` / `deprecated_at` (the §3.3 version stamps); optional `note`; timestamps.

Index `claims.integration_id` and `claims.data_object_id` for the pair-page read (§8). The `vendor_a`/`vendor_b` sources and the version-stamp columns ship dormant (§1.1).

### 6.2 `POST /api/promote` ingests `claims[]` (AECI-297)

Extend the existing plan-then-batch promote flow (`apps/api/src/routes/promote.ts`):

- **Resolve** each claim's `dataObject` **find-only** by slug (then alias) against the seeded `taxonomy_data_objects`. A miss → `skipped[]` `{ kind: 'claim', … }`; **never a 500** (§2, §5.1).
- **Upsert** each claim by the identity unique index `(integration_id, data_object_id, direction)` (§6.1) — re-promote is idempotent.
- **Replace** the claim's attestations to exactly match the payload (same merge-by-replacement semantics promote already uses for join sets — `REVIEW_APP_PROMOTE_API.md` §5).

> **Superseded in part by AECI-604 (`STAGE_2_ATTESTATIONS_SPEC.md` §3), 2026-08-18.** As
> shipped, AECI-297 implemented the first bullet as a wholesale delete-and-reinsert rather
> than a true upsert, and the second bullet replaced **all** attestations. Both became wrong
> once vendors could author claims and attestations (AECI-301): the cascade through
> `attestations.claim_id ON DELETE CASCADE` destroyed vendor rows, and the re-insert churned
> every claim id. Promote now merges **by origin** — an identity match re-uses the row, only
> `origin = 'aeci'` claims are deleted, only `source = 'aeci'` attestations are replaced, and
> a dropped claim a vendor attests is converted rather than deleted. The atomicity and audit
> bullet below is unchanged. See §3 of the attestations spec and `REVIEW_APP_PROMOTE_API.md`
> §5.2.

- **Audit + atomicity.** Claim/attestation writes go in the **same `runBatch(db, [...])`** as the rest of the promote transaction and emit their `audit_log` row in that batch (the §26.1 invariant of `STAGE_1_SPEC.md`). Edge-cache purge for affected pair pages reuses the existing promote→purge path (`affectedUrlsForPromote`; ADR 0028) extended with the pair URLs (§7).

---

## 7. Pair page (Layer A) — routing, 301, SEO (AECI-294)

The pair page is **Layer A**: it ships first, needs **no** claim data, and delivers the visible consolidation on day one. Build it against the AECI-289 prototype.

### 7.1 Context + routing

- **The arrow vocabulary is closed (AECI-919, 2026-09-14).** On the pair page an arrow glyph means
  **data-flow direction and nothing else**, and every arrow is framed to the context product. Three
  consequences, all shipped:
  - **The rail separator is a hairline rule, not a glyph.** It rendered a hardcoded `⇄` at
    `text-3xl` between the two logos — the same character `directionGlyph('both')` emits into a
    bidirectional mechanism's lane, and louder than it. Two meanings, one character, one page. `+`
    was rejected as the replacement because `DESIGN.md` already spends it on the version-diff
    `added` marker. **AECI-1798 (mock-up 12):** the rail is now the hero diagram, two white cards
    joined by a Clay ribbon. The ribbon is still not a glyph. Its badge repeats the data h2's count
    in words and carries no arrow, because the hero states no direction.
  - **The mechanism card heading never carries a directional pair title.** `mechanism_name` on
    `ProductPairMechanism` is the _mechanism's own label_, resolved by `toMechanismHeading`
    (`apps/api/src/lib/drizzle-helpers.ts`): `integrations.mechanism_name` first, falling back to
    `integrations.name` **only when that name carries no directional glyph**, else `null` (the
    template then promotes the kind label, which it already did for rows with neither). The mapper
    previously read `name ?? mechanismName` — name first — and `integrations.name` is the _pair's_
    title, written source-first by the review app's authorship convention, so **56% of rows** put an
    absolute "A → B" heading directly above a context-relative lane pointing the other way, with
    nothing marking the frame switch. Measured on a 200-row sample of `native` rows: 112 names carry
    an arrow, 7 have no `mechanism_name` at all (those keep their name — "Autodesk Revit export"
    survives, "AviontéBOLD ↔ Adobe Acrobat Sign" does not), and 5 carry an arrow inside
    `mechanism_name` itself, which is the curator's own label and renders verbatim.
  - **A navigation affordance is a chevron.** See §13.3a for the product-detail table row.

  The binding design rule is `DESIGN.md` §"Named Rules" → **The Arrow Rule**.

- **`defaultIntegrationContext(a, b)`** in `packages/shared` (e.g. `packages/shared/src/integration-context.ts`) — given two product slugs, returns the canonical **context product** for the default pair URL: the **alphabetically-first slug** is the context. Deterministic, pure, shared by SSR and the 301.
- **Nested route:** `/products/:contextSlug/integrations/:otherSlug`. The page resolves the two products, finds **all** integration rows between them (either source/target orientation), and renders one consolidated view. Multiple mechanisms → multiple rows on one page (§3.1), not multiple pages.
- **Per-mechanism direction (Layer A).** Each mechanism card shows a context-relative arrow. In Layer A this is the **integration row's own** stored direction translated to the context product's frame. **Amended 2026-09-14 by AECI-921:** that used to be a _second_ translation — the row stored `one-way`/`bidirectional` and this sentence said it was "_not_ the claim-level `a_to_b`/`b_to_a`/`both` translation of §3.2". It is now exactly that translation, because the row stores exactly that vocabulary; `a_to_b` reads `outbound` when the context product is the row's `source`, `b_to_a` is the mirror, `both` reads `both`. Both translations live in the same pure `packages/shared` helper module (`integration-context.ts`: `defaultIntegrationContext` + `integrationDirectionForContext`). The **product-detail page** (`/products/:slug`) — the entry point into the pair pages — lists a product's integrations as a **column-aligned table** (partner · connection, with direction on a meta line under the partner name — **amended 2026-09-10 by AECI-853**, which superseded the original "direction · partner · connection; direction leads the row so the relationship reads at a glance"; §13.3a carries the reasoning) rather than a card stack, one row per integration, the whole row clickable through to the pair page with the _other_ product linked separately. **Amended 2026-10-08:** the row is no longer a stretched `absolute inset-0` overlay link. Safari before 27 computes `position: relative` on a `<tr>` as `static`, so every row's overlay covered the whole viewport and a click near the page title opened a random integration. The pair-page link is now the row's trailing chevron, a real `<a>` with its own accessible name, and a click elsewhere on the row is forwarded to it (`apps/web/src/app/shared/row-link/row-link-click.ts`). The vendor page's products table (`VendorProductRow`) uses the same pattern. Its **direction** readout is the **effective, claims-aware** context-relative direction, `effectiveContextDirection` (`integration-context.ts`): it prefers the aggregate of the mechanism's `data_object` claim directions — the richer signal the pair page surfaces, where any `both` (or an opposing `a_to_b`+`b_to_a` pair) reads `both` — and falls back to the row's own stored `a_to_b`/`b_to_a`/`both` (AECI-921), both framed to this product and now in the same vocabulary, so the aggregate and the fallback can no longer disagree about what an endpoint ordering means; `null` (em-dash) only when there is **neither** a claim nor a stored direction. It is **precomputed server-side** and carried on `ProductDetail.integrations_as_*[]` as `context_direction` (the `ProductIntegrationItem` shape — see `API_CONTRACTS.md`), so the table renders it verbatim and can **never contradict** the pair page (which, once a mechanism has claims, shows those claim lanes and hides its own bare Layer-A arrow). **This supersedes** the earlier "Direction = the row's stored direction, translated" framing: that promise that the two surfaces couldn't drift did **not** hold when a mechanism's stored `direction` was null while its claims flowed both ways (the reported bug — the table showed "–" while the pair page said "Syncs both ways"). The endpoint (`GET /api/products/:slug/integrations/:otherSlug`) returns `{ context_product, other_product, mechanisms[], sync_headline }`; `context_product`/`other_product` hydrate as the pair subject (`ProductPairSubject`: `ProductListItem` plus `claim_status`, `categories`, `audiences`, `phases`, `trades`, `api_docs_url` and `tool_integrations_url`, AECI-1822), the two links `null` while AECi has them hidden (AECI-1238), and `sync_headline` is `{ total: 0, confirmed: 0 }` until claims land (§8). An empty pair (both products exist, no integration between them) is a **200** with `mechanisms: []`; the page renders but is `noindex`. **One exception since AECI-953 (§7.2a):** an empty pair whose edges were re-pointed onto another product answers `moved_to` and **301s** to the pair that now holds them.
- **Row order on the product-detail table: alphabetical by partner name** (2026-08-24). The `integrations_as_source` / `integrations_as_target` buckets **interleave** into one alphabetized list rather than concatenating — the split is invisible to the reader (every row shows `context_direction`, never its bucket), so concatenating would surface a distinction they cannot see as an unexplained break in the alphabet. Ties (one partner reachable by more than one mechanism) fall back to the integration name, then `id`, so the order is **total** and cannot reshuffle between renders. Before this the list carried **no** ordering at all — neither the `sourceIntegrations` / `targetIntegrations` read configs nor the client sorted — so rows arrived in D1 row order (effectively promote order) and the 20-row `@defer` cut fell at an arbitrary point. The sort lives in `product-detail.ts`, not SQL: those relations can only `ORDER BY` columns of `integrations` itself (the partner name is on the joined product), and ordering each bucket separately still would not interleave them. Contrast the sibling powered-hub section, which has always sorted (§12.3).

- **Mechanism links are per side (AECI-1007, 2026-09-22).** Each endpoint vendor may set its own listing and docs link on an integration (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5.7), carried on `ProductPairMechanism.vendor_links` as `{ context, other }`, framed like every other pair field. The card renders, **per kind**, each side's own link labelled with that side's product name, context side first: "Procore listing", "Revit listing". It was the vendor name until AECI-1141 (ruled 2026-09-28). One company owning both products then showed the same label twice, which fails link purpose (WCAG 2.4.4). Only when **neither** side has set that kind does it fall back to AECi's curated `listing_url` / `docs_url` under the old unlabelled copy ("View listing", "Documentation"). So a vendor link replaces the curated one for its kind rather than sitting beside it, which is what keeps the card from showing two listing links that disagree. All of them are external links: `target="_blank"`, `rel="noopener nofollow"` and `aecTrackExternalLink="pair_detail"`, so `external_link_clicked` keeps firing. Since AECI-933 each link also carries its owner in `[aecLinkContext]`. A side's own link is owned by that side's product's primary vendor, with `link_origin: 'vendor'`. A curated fallback is owned by `built_by_vendor`, else the connector's vendor, else `null`, with `link_origin: 'aeci'` (`VENDOR_PERFORMANCE_SPEC.md` §3.2). A connector-evidenced pair carries no vendor links (decision 9). Labels are `$localize` (`@@pair.mechanism.listingBy`, `@@pair.mechanism.docsBy`).

### 7.2 301 consolidation from the legacy route

- `/integrations/:id` (the Stage 1 §4.4 page) **301-redirects** to the pair URL for that integration's two products, using `defaultIntegrationContext` to pick the context slug. The redirect is permanent and preserves link equity (the SEO follow-through in §9 ensures internal links and Algolia records resolve through it rather than 404).

#### 7.2a The moved-pair 301 (AECI-953, 2026-09-15)

**A promote that re-points an endpoint moves the pair page's URL, and the old one now 301s to the new one.** Before this it served 200 + `noindex` with no redirect — the indexed page decayed over weeks while the new one started from nothing.

The cause is structural rather than a defect in the promote: an edge's identity is its id, which a re-point preserves and updates in place, but a pair page is keyed by the **two product slugs** in its URL. [AECI-726](https://linear.app/aec-integrations/issue/AECI-726) moved 37 live edges off `procore-project-management` onto the new `procore` platform record on 2026-09-14 and [AECI-950](https://linear.app/aec-integrations/issue/AECI-950) moved 15 more, so 52 URLs on the catalog's most-linked product went quiet at once.

**This is not the slug-alias problem.** A renamed product is a different mechanism and stays with `STAGE_3_SPEC.md` §2.6, whose option survey is still open. Here both slugs are unchanged; the edge is what moved between them.

**The record.** `integration_endpoint_moves` (`DATABASE_SCHEMA.md` §4.3a) holds one row per `(edge, pair it left)` — keyed on the two **slugs** since AECI-991 — written by the promote ingest in the **same batch** (`runBatch`) as the endpoint update, with an `integration.endpoint_moved` `audit_log` row beside it (§26.1). A re-promote that restates the same endpoints plans nothing at all — neither statement, nor audit row. A source/target **swap** likewise plans nothing: the two endpoints are compared as an unordered pair, so AECI-920's direction corrections never mint a redirect to the page they are already on. Both anchor tables write it, because §13.1's delivered tier spans both and a pair page renders both.

**Only the `from` side is stored, deliberately.** There is no `moved_to` column. The destination is read live from the moved edge's current row, which removes three problems rather than handling them: a chain of moves resolves to its end with no chain-walking code, a deleted edge has no destination and correctly falls back to the empty page, and the target is guaranteed to hold the edge because it _is_ the edge's row.

**`moved_to` is set only on an empty pair.** Since AECI-1506 the move lookup runs on every pair request, in the same batch (`runBatch`) as the pair reads, because one indexed lookup costs less than a second round trip. Only its answer is gated. `GET /api/products/:slug/integrations/:otherSlug` answers `moved_to: { context_slug, other_slug }` when — and only when — both anchor tables returned nothing for the pair AND a move record resolves to a live edge elsewhere. A pair that lost one edge of two is **smaller, not moved**: Smartsheet kept its second Procore Project Management edge through AECI-726, and redirecting that URL would hide live rows. The move row for it exists and stays inert, which is the correct behaviour and needs no special case.

**Orientation is preserved, not canonicalised.** The endpoint that did not move stays in the reader's frame, so `/products/procore-project-management/integrations/okta` lands on `/products/procore/integrations/okta` rather than flipping to the alphabetical context. §7.1's alphabetical rule is a `<link rel=canonical>` concern and the destination page applies it itself; a redirect that also changed the frame would read as two changes.

**The 301 is emitted from the resolver via `RESPONSE_INIT`, not via Angular's `RedirectCommand`.** `@angular/ssr`'s `createRedirectResponse` unconditionally sets `Vary: X-Forwarded-Prefix`; `AGENTS.md` permits no `Vary` value but `Accept-Language`, and the SSR Worker's `applySeoHeaders` — the thing that strips a forbidden one — runs on 2xx and 404 only. The Worker drops the rendered body on any 3xx, so the redirect ships bodyless. On a client-side navigation the equivalent is a `replaceUrl` navigation, so Back does not land on the page that just redirected.

**Cache.** The 301 carries its own `public, max-age=3600, s-maxage=86400` — the same directive the SSR Worker's other permanent redirects use — plus the **old** pair's `pair:{min}__{max}` tag. `withCacheHeaders` applies neither a route TTL nor a path-derived tag to a 3xx, so without them the mapping would be `private, no-store` with no purge handle. The promote purges that same tag, which is how the old page stops serving its cached 200. See `CACHE_STRATEGY.md` §2 and §3 rule 4.

**The 52 pre-existing moves** predate the ingest change and are seeded once by `scripts/ops/2026-09-pair-endpoint-move-backfill/`, keyed on pair-URL slug triples rather than edge ids (the Linear comments name upstream `rec…` ids, which are not app-DB ids).

#### 7.2b A retired ENDPOINT SLUG rewrites the pair path (AECI-991, 2026-09-16)

§7.2a covers an edge that moved between two products that both still exist. It does **not** cover the product itself going away, and that gap was live: `moved_to` can only ride a **200**, so a pair URL whose endpoint product has been deleted 404s before anything is consulted. Worse, the record was gone too — `integration_endpoint_moves` keyed its two `from_product_*` columns as foreign keys to `products` with `ON DELETE CASCADE`, and a redirect keyed on the thing it points _away from_ cannot survive a cascade on that thing.

**What it cost.** AECI-809 merged Autodesk Construction Cloud into Autodesk Forma: re-point the 44 edges, consume the retractions, retract the ACC record last. That order is correct for the retraction consumer and is exactly what fires the cascade. Production was left with 44 `integration.endpoint_moved` audit rows, **0** move rows, and every `/products/autodesk-construction-cloud/integrations/*` URL serving 404 — while `/products/autodesk-construction-cloud` itself still 301'd correctly via AECI-978. Nothing logged any of it. It is not specific to AECI-809: **it fires on every merge-then-retire.**

**Three changes, and each is load-bearing on its own:**

1. **The move record is keyed on slugs, with no foreign keys** (`0041_shocking_maggott.sql`). A slug has no owning row, so it cannot cascade, and the row stays readable after either endpoint is deleted. `resolveMovedPair` takes two slugs rather than two product rows — it never needed the ids, and needing them was what made it unreachable exactly when it mattered.
2. **`slug_redirects` applies to the pair route as a path-PREFIX rewrite.** `/products/{from_slug}/integrations/{x}` 301s to `/products/{to_slug}/integrations/{x}` whenever `{from_slug}` is mapped, on the pair route's **not-found branch only** — the same "a live page always beats a mapping" rule the detail resolvers follow (`STAGE_3_SPEC.md` §2.6 option B). **Both** URL slugs are looked up, because §11.2 makes both orientations of a real pair indexable and the retired endpoint is the second segment in half the indexed URLs. This is what covers every merge-then-retire **without per-pair rows**: one retired slug fixes every pair page under it, where a per-pair record would mean writing 44 rows to say one thing and re-deriving them at the next merge. A rewrite that would collapse the two slugs into one product is **refused** — `/products/x/integrations/x` is a guaranteed 404 and a 301 onto one is worse than the 404 already being served.
3. **The lost rows are rebuilt from `audit_log`** by `scripts/ops/2026-09-endpoint-move-rebuild/`. The audit row carries the edge and the pair it left, so the derived state is recoverable. The one thing it could not carry was the _slug_ of a deleted product — a pre-AECI-991 row names ids — so the ingest now records `productSlugs` alongside `productIds` in both states, and the one-off script closes the historical gap with a committed, sourced id→slug ruling rather than a guess.

**Cache.** The rewrite 301 carries the same `public, max-age=3600, s-maxage=86400` as §7.2a's, and four tags: **both** pair tags plus `product:` for each slug that changed. The old pair tag is the one that matters — it is what clears the redirect if the retired slug ever comes back. See `CACHE_STRATEGY.md` §3 rule 6.

**What still 404s, deliberately.** A pair whose endpoint was retracted with **no** `slug_redirects` mapping — an ordinary retraction rather than a merge — has no successor page to name, and inventing one would be worse than the 404. Seeding the mapping is the operator action that turns it into a 301, and it can be seeded before or after the retraction: a live row always wins.

### 7.3 SEO

> **Superseded in part by §11 (Addendum A, 2026-07-08).** The single-canonical rule below was the shipped Layer-A behaviour until AECI-340 landed (2026-12-16). Now **pairs with ≥1 mechanism carry a self-referential canonical on each orientation** (two indexable URLs per real pair, each direction-framed). Empty pairs are unchanged (render + `noindex`). See §11.2 for the replacement contract and §11.1 for why the alphabetical default survives everywhere else.

- **Canonical** uses the serving origin (ADR 0011) — the default-context pair URL is the canonical; the non-default orientation (viewing from the other product) is a secondary entry that canonicalises to the default. Avoid two indexable URLs for one pair. _(Superseded by §11.2 for pairs with mechanisms, shipped by AECI-340. Only an empty pair still canonicalises to the default orientation.)_
- JSON-LD and per-pair meta describe the product pair. _(Per-pair meta shipped with the page in 1.5. **JSON-LD did not** — Phase 2 §9.2 had deferred integration structured data to Stage 2, so this line described an intent rather than the build for as long as the page has existed. ✅ **Closed 2026-08-20 by AECI-518**: a `schema.org/WebPage` whose `about` names both endpoint products, plus a `BreadcrumbList` mirroring the visible trail, emitted only when the page is indexable. Contract: `STAGE_2_SPEC.md` §8.7.)_
- **Cache tags** per `CACHE_STRATEGY.md` — tag the pair page by both product slugs so a promote touching either product (or its claims) purges it (§6.2).

---

## 8. Claim rendering (Layer B) — the data-flow section (AECI-300)

**Layer B** renders claims on the pair page. Build against the AECI-289 prototype; it is _the_ integration point of the project.

- **`computeAgreement`** — `packages/shared/src/agreement.ts` (pure; vendor-vs-vendor; AECi excluded → never `conflict` — §3.4), unit-tested against synthetic vendor attestations so the Stage 2 branches are proven now.
- **Data-flow section.** For the pair, list each claim as a **`data_object` + direction** row, with the direction shown **context-relative** to the page's context product (`outbound` / `inbound` / `both` — §3.2). Group by integration (mechanism) so a pair connected by two connectors reads clearly.
- **"Unverified" pills.** Every claim shows the **`unverified`** state in 1.5 (§3.4), labelled **"Listed by AEC Integrations"** since AECI-1142 (the accessible name adds "Neither company has confirmed it yet"). The pill styling and copy must read as _"not yet vendor-confirmed"_, not as a warning/defect. _(AECI-605 added the other three states to the same `AgreementBadge`; their tone and copy are specified in `STAGE_2_ATTESTATIONS_SPEC.md` §4.3/§4.5. `unverified` is unchanged and still the only 1.5-reachable one.)_
- **The empty band has two copies, and the Layer-A arrow picks between them (AECI-919).** The band
  counts **Layer-B claims**, while the standalone Layer-A direction arrow renders whenever
  `!hasClaims && direction` — so on a mechanism with a stored direction and no claims the band went
  empty _directly above a documented direction_ and read "Data flows aren't documented yet". The
  band was right about the claims and wrong about the page. Copy now forks:

  | Condition                                                                | Headline                                | Subline                                                         |
  | ------------------------------------------------------------------------ | --------------------------------------- | --------------------------------------------------------------- |
  | `viewMode === 'detailed'` **and** some mechanism renders a Layer-A arrow | We haven't listed the types of data yet | The direction is shown below. The types of data aren't listed yet. |
  | otherwise (no direction anywhere, an unconnected pair, or Basic view)    | We haven't listed what's shared yet     | We're listing what each integration shares.                     |

  A third fork (AECI-1140) wins over both, in either view. When `total` is 0 but a claim still
  renders because every one is refuted (`PairView.hasRefutedOnly`), the heading reads "No type of
  data is confirmed" and the subline "A company says the types of data listed for these products
  aren't shared." "Haven't listed" would deny the rows below it.

  Worded by AECI-1142. The copy moved from template `i18n` attributes into `emptyBandCopy()` in
  `products-pair.ts` with the same ids. Since the 2026-09-28 ruling there is no band: the copy is
  the data section's `h2` and its subline.

  The gate is `PairView.hasLayerADirection`, and it applies **the same predicate the per-mechanism
  card gates its arrow on**. If the two drift the band promises a direction "below" that no card
  renders, which is the original defect inverted. Basic is excluded deliberately: it hides the
  standalone arrow, so "below" would name nothing there and the original copy is the honest one.
  i18n ids: `@@pair.dataflow.empty.directional` / `@@pair.dataflow.empty.subline.directional`; the
  original two ids keep their copy and their meaning.

- **Claims render from both delivered-tier tables (AECI-1035).** A pair's mechanisms come from
  `integrations` **and** `connector_evidenced_pairs` (§13.1), and each carries its own claims on the
  polymorphic anchor (§3.1). Until AECI-1035 the evidenced arm returned `claims: []`, so every
  connector-powered pair page showed the empty band with its claims hidden. The frame differs by
  table: an `integrations` row's claims are read against its source, an evidenced pair's against
  canonical endpoint A (`product_a_id`), never the oriented source. The pair timeline reads both
  tables the same way.
- **Sync headline.** Lead with the "N types of data shared" heading (§3.5). **Ruling 2026-09-28 (Chris): the summary band and ratio line are replaced by the per-card At a glance row.** The `confirmed / total` ratio is no longer rendered; the per-row badges carry confirmation.
- API: a pair-page read (extend the integrations read path / a `GET /api/claims` for a pair) returns claims with context-relative direction already translated (§3.2) and the computed agreement state — the browser does not re-derive identity.
- **Basic / Detailed disclosure toggle.** The consolidated page carries a lot of per-mechanism detail; a segmented **Basic / Detailed** control beside the data heading (AECI-1798, ruling 11 of 2026-11-16; it sat in the page header before) lets readers collapse it. **Detailed** (the default) is the full page above. **Basic** ("Overview") keeps the rail, the sync headline, and each mechanism's name + At a glance strip + description + external links (the kind moved into the strip with AECI-1142), and hides the granular data transfers — the Layer-B `data_object` claim lanes **and** the standalone Layer-A direction arrow. State is a **content-affecting URL param** `?view=basic|detailed` (absent ⇒ `detailed`), so the page stays deep-linkable, SSR-correct, and visitor-state-neutral; it is **added to the pair route's `cacheKeyParams`** (`CACHE_STRATEGY.md` §4a), mirroring `/products ?view=table` (AECI-190). The default (param-absent) URL renders the full claim set, so the crawler-indexed page and the canonical are unaffected. The toggle is suppressed when no mechanism has a claim lane or a direction arrow (nothing to collapse).
  - **Remembered default (cookie).** The reader's last explicit choice is persisted in a client-only cookie (`aeci_pair_view`, 1-year) so it becomes the default on the next pair-page visit. **Cache-neutrality is non-negotiable:** the cookie is written only on a toggle click and read only **post-hydration** (`afterNextRender`, browser-only), so SSR never reads it and it is deliberately **not** in `VISITOR_STATE_COOKIES`. The `?view=` URL param stays the source of truth — an explicit param always wins (deep-link + cache-key fork); the cookie only supplies the default when the URL carries no `?view=`, reconciled in the browser after hydration (same pattern as the analytics-consent banner). See `CACHE_STRATEGY.md` §6.1.

---

## 9. Search / SEO / Algolia follow-through (AECI-298)

Follow-through after the pair page lands.

- **Defer per-pair Algolia records.** The `/search` integrations tab is already hidden (`STAGE_1_SPEC.md` §7.5). Stage 1.5 does **not** add a per-pair search record; document the deferral in `SEARCH_RANKING.md` and record the **future `{prefix}_pairs` record shape** there for Stage 2. (The existing per-integration index continues to be built/maintained by the sync; it is simply not surfaced.)
- **No dead `/integrations/:id` links.** Ensure the still-built per-integration Algolia records and any internal links resolve **through the §7.2 301** to the pair page, never to a dead route. Audit internal link generation and the sitemap so they emit pair URLs (or 301-safe legacy URLs), not orphaned integration URLs.
- **Sitemap.** Pair pages are the canonical integration surface; reflect them in the sitemap per the existing generator, dropping standalone `/integrations/:id` entries in favour of (canonical) pair URLs. _(Extended by §11.2: since AECI-340 the sitemap emits **both** orientations per real pair; §11.4 later adds scored "meaningful no" pairs.)_

---

## 10. Out of scope / Stage 2 carve-outs

Recorded so the boundary is explicit (see §1.1). These were **placeholders** when 1.5 shipped; three of them have now **shipped** under the AECI-514 epic, specified in **`docs/STAGE_2_ATTESTATIONS_SPEC.md`** (kickoff 2026-08-14, swept closed by AECI-608 2026-08-18):

- **AECI-301** — vendor attestation authoring (the portal seam that makes `vendor_a`/`vendor_b` attestations real). ✅ **Shipped** (`STAGE_2_ATTESTATIONS_SPEC.md` §5 + §5.4 as-built): four `/api/vendor/*` endpoints, authority derived from `product_vendors` ownership and never from the request. This is what makes the dormant sources real — every attestation in D1 before it was `source='aeci'`.
- **AECI-302** — conflict UI + notification pipeline (activates the red/`conflict` branch of `computeAgreement`). ✅ **Shipped** (§4 surfacing + §7 pipeline, §7.5 as-built): email-only (Resend), four cron-driven detectors deduped through an `audit_log` ledger rather than a notifications table. _("Email-only" was the launch shape pending the then-open real-time transport question, which **resolved 2026-08-19** — `STAGE_2_SPEC.md` §8.6 / ADR 0023 / `docs/STAGE_2_REALTIME_SPEC.md`, the AECI-516 epic. The answer adds **no second channel**: the portal polls a per-vendor freshness cursor and re-reads this same `audit_log`-backed endpoint, surfacing new rows as a session-scoped count. **Email stays primary**, and nothing AECI-302 shipped changes.)_ **Four detectors** (`silent-counterparty`, `open-conflict`, `stale-version`, `claim-denied` — renamed from `aeci-denied` by AECI-961, which also widened it to notify the counterparty); the `cross-grain` detector `STAGE_2_SPEC.md` §2.4 also listed was **dropped at build** (§7.1 / §11) because its only proposed definition described legitimate data — two mechanisms genuinely can move the same `data_object` in opposite directions.
- **AECI-303** — version-diff timeline. ✅ **Shipped** (`STAGE_2_ATTESTATIONS_SPEC.md` §9 + §9.4 as-built): over the `product_versions` FKs from §8, not the dormant `introduced_at`/`deprecated_at` dates, which could not express "source-version × target-version". Also fixed a pre-existing TransferState orientation bug on the pair resolver that §11.2 (AECI-340) would have surfaced.
- **AECI-304** — paywalled integration depth. Stays under the Paid Tiers epic (AECI-515); AECI-514 ships the entitlement **seam** only (§9.3).

The Stage 1.5 schema and contract are forward-compatible with all four in the sense that matters — the dormant `vendor_a`/`vendor_b` sources and the computed-not-stored agreement need no change.

> **Two corrections from the AECI-514 kickoff**, recorded here because they touch §3's definitions:
>
> 1. **`introduced_at`/`deprecated_at` are version _stamps_, per §3.3 — not attestation retirement.** ✅ **Resolved by AECI-603** (2026-08-14; migration `0021`, shipped as `0016`). As shipped in 1.5, `attestations_active_idx` was partial on `deprecated_at IS NULL` with a comment describing it as retirement. §3.3's definition won (AECI-303 depends on it): supersession got its own `retracted_at` column and the index predicate moved onto it, with the shared `liveAttestationsWhere` (`apps/api/src/lib/drizzle-helpers.ts`) as the one definition every read applies. _(AECI-608 found one read that had kept the old predicate — the admin panel's claim-coverage count — and corrected it. Nothing reads `deprecated_at` as a gate now.)_
> 2. **`computeAgreement` needs a `single_source` state.** ✅ **Resolved by AECI-605** (2026-08-14; `STAGE_2_ATTESTATIONS_SPEC.md` §4.5). As originally shipped (§3.4), a _single_ vendor affirming with the counterparty silent resolved to `confirmed`. That branch was unreachable in 1.5, so the gap was latent — but it would have rendered one-sided assertion as agreement, which `STAGE_2_SPEC.md` §8.1(4) forbids. `confirmed` is now narrowed to **two distinct vendor identities** and §3.4 above reflects the shipped rule.
>
> Also: "no migration is required to light them up" was **too strong**. It holds for the agreement engine and the attestation sources; it does not hold for vendor-created claims or for real per-product version selectors, which need a version entity that §6.1 never defined. AECI-514 shipped **three** additive migrations (`STAGE_2_ATTESTATIONS_SPEC.md` §1.2): `0016` claim provenance + attestation authority, `0017` the product-version model, and `0018` the maintenance marker's `last_reviewed_at` / `maintained_by` (AECI-616, scoped in after kickoff).

---

## 11. Addendum A — Search-intent pair indexing (AECI-339, 2026-07-08)

**Status:** Approved — post-launch growth play (Linear project _"Pair-Page Search Intent (pSEO)"_). **Supersedes** the single-alphabetical-canonical rule of §7.3 (for pairs with mechanisms) and **extends** the §9 sitemap contract. Everything else in §7–§9 stands.

**Goal.** Make AECi the search result for _"does [Tool A] integrate with [Tool B]"_ — in **both directions** of the question and for **both "yes" and "no"** answers — without triggering Google's thin-content / duplicate-content systems on a young domain.

**Why the orientation matters.** A pair's two URL orientations answer two different questions: _"I own Revit — does Bluebeam fit us?"_ is not the question the Bluebeam owner is asking in reverse. The existence answer and mechanism list are symmetric; the **framing, context-relative direction, and (future) suggestions are not**. §7.3's alphabetical canonical resolved that asymmetry by ignoring it — the searcher of the non-alphabetical direction was served a page framed for the other side. This addendum resolves it by **indexing both orientations**, gated on genuinely differentiated content.

### 11.1 Decision record

1. **Orientation is respected in search.** For pairs with **≥1 mechanism**, both orientations become independently indexable, each with a **self-referential canonical**. (Supersedes §7.3's "avoid two indexable URLs for one pair".)
2. **Dual indexing is gated on differentiated content.** The direction-framed `<title>`/H1/intro (§11.2) ships in the **same change** as the canonical split. Two near-mirror pages get folded by Google as duplicates ("Google chose different canonical than user"), forfeiting control of which orientation survives — the worst outcome.
3. **No demand-chosen canonical.** `defaultIntegrationContext` (alphabetical, `packages/shared/src/integration-context.ts`) survives as the **default orientation only**: orientation-neutral link builders (home tiles, search cards, integration cards), the §7.2 legacy 301 target, the `pair:{min}__{max}` cache tag, and sitemap dedupe keys. Its purity is load-bearing — client-side link builders construct pair URLs from two slugs alone and have no demand data; a demand-driven canonical would also churn the index whenever demand shifts. Rejected.
4. **"No" pages are tiered, never blanket-indexed.** Every combination keeps rendering for humans (§7.1's empty-pair 200 stands). Only **"meaningful no"** pairs clearing the §11.4 scoring bar are promoted to indexable, and only carrying unique data-derived content. The combinatorial long tail (~990 pairs at today's 45 products; six figures at catalog scale) stays `noindex` **permanently**. This is the defence against a site-wide Helpful-Content penalty.
5. **Google Search Console is the demand signal.** Pair-level, per-direction demand exists nowhere else — the review app's `compute_product_search_demand` is per-product and is a tie-breaker input only. GSC gates the §11.2 flip (folding/cannibalization check) and drives §11.4 tier promotion.
6. **No referrer/cookie-based reframing.** One URL renders one document. Cached SSR routes are visitor-state-neutral (hard Stage-1 constraint), and per-visitor reframing drifts toward cloaking.

### 11.2 Dual-orientation indexing for real pairs (AECI-340)

Scope — must ship as one change:

- **Direction-framed meta + hero per orientation.** `<title>` / H1 / meta description framed from the context product (not the current near-symmetric "{Context} and {Other} integrations"), plus a short **data-derived intro block**: mechanism count, kinds, context-relative sync summary (from `sync_headline` + claim lanes). Enough unique per-orientation prose that the two pages do not read as mirrors.
- **Canonical:** self-referential on each orientation **iff `mechanisms.length > 0`**; empty pairs keep `noindex` (canonical moot).
- **Sitemap:** both orientations per real pair (~90 pairs → ~180 URLs today — trivially within limits).
- **Unchanged:** alphabetical default orientation everywhere per §11.1(3); empty-pair behaviour; orientation-independent cache tags (a `pair:{min}__{max}` purge already hits both cached URLs).
- **Reversible:** rollback = restore the cross-canonicals + single sitemap entry.

**Shipped by AECI-340 (2026-12-16).** As built:

- **Wording (ruling by Chris, 2026-12-16, asked on AECI-340).** The `<title>` and the h1 read "{context} integrations with {other}" (`@@pair.meta.title.directional`, `@@pair.heading.directional`). This replaces "How {A} and {B} exchange data", which ruling 8 of the 2026-11 redesign had kept. The title's shorter rungs are "{context} + {other} integrations", then "{context} + {other}".
- **Intro.** `apps/web/src/app/products/pair-intro.ts` builds it, and both the hero lede and the meta description use it. Sentences: "{context} connects to {other} through {n} integrations: {kinds}." Then what the context product sends, receives and syncs both ways, counted per distinct `data_object` with the `sync_headline` filter (no `removed`, no refuted claim). With no counted claim, one sentence from the integrations' `effective_direction`, framed from the context product ("{context} sends data to {other}."). The meta description keeps whole sentences while they fit 155 characters.
- **Canonical.** The resolver builds both URLs before its fetch and picks the page's own orientation when `mechanisms.length > 0`. An empty pair, a 404 and a 301 keep the alphabetical one. JSON-LD takes the same canonical.
- **Sitemap and console.** `listCatalogUrls` emits the A-to-Z orientation, then the reverse, with the same `lastmod`. The search console counts each orientation as its own URL (`ADMIN_PANEL_SPEC.md` §5.24.5).
- **Re-crawl.** Promote, the vendor writes and the listing hide buffer both orientations for IndexNow and Google (`pairUrls`, `apps/api/src/lib/public-urls.ts`). Email links keep the default orientation (`pairUrl`).

### 11.3 Closest matches (AECI-341)

_Rewritten 2026-11-14 by AECI-1821. It replaces the earlier "Other tools that connect to {context product}" suggestions module._ The page layout is in `docs/design/mockups/redesign-2026-11/PLAN.md` §5.1. The mock-up is `mockups/5-statement-first.html`. PLAN.md §10 lists the mock-up's known defects. The build must not copy them.

The empty pair page is the first place this module ships. **Ruling 2026-11-14 (Chris, asked on AECI-1821): "C, but create a ticket to address later".** Closest matches also render on pair pages that have an integration, as AECI-341 planned. §11.2 relies on suggestions that differ by orientation, so that requirement stands. A page for a real pair keeps its mechanism list. The position of the module on such a page is decided in AECI-1837. Not built yet: the alternatives read runs for an empty pair only, so a pair page with an integration shows no closest matches today.

**What the module is.**

- One lane shows at a time. The lane switch picks it, directly under the intro: a two-option control named for the lanes, "{A} integrations" and "{B} integrations" (AECI-1835, the owner's ruling of 2026-11-18; it was "Keep {A}" and "Keep {B}"). It is the lane's heading too: a visually hidden `h3` repeats the selected lane's name.
- The default is the first product's lane, "{A} integrations". The lane lists products that the kept product connects to.
- Under the switch, one filter panel: the search (product and vendor names), then the categories of the product that is swapped out as toggle chips. All are on by default. Turning one off narrows what "similar" means. The long lane heading that restated the categories ("Construction accounting or ERP products that Bluebeam Revu connects to") is gone.
- A product appears when it shares a category that is on and has an integration on record with the kept product.
- The list row sits under the panel, immediately above the cards: the live count ("Showing {n} of {total}") and "Clear filters" at the start, the Cards and Table toggle at the end, as on the product page's Integrations section. Each empty result has its own message.
- Cards are the default view. A table is the alternative.
- Each card shows the product, vendor, both ratings, review count, shared categories, the data objects moved, the direction, and the agreement state where there is one. It links to that pair page.

**Ordering (ruling R1, AECI-1732, Chris, 2026-11-14).**

- Closest matches are a new list. A new list is A to Z by name, with the id as the tie-break. Use `textAsc` for a database sort and `compareText` from `@aeci/shared/text-sort` in memory, never a bare `.sort()`. The list has no cap, or a cap taken from the A to Z order only.
- Nothing in the order reads a rating, a review count, a plan, a license or a claim state.
- The mock-up orders by data objects in common, then shared categories, then product quality, then review count. That order must not ship (PLAN.md §7.3).
- The "How these are ordered" disclosure is required. It must say the list is A to Z by name. The mock-up's wording must not be copied.
- The same text goes on the "How ranking works" help page before the code ships (PLAN.md §8.3). Since AECI-1894 (the legal agent's verdict of 2026-11-20, ranking page version 1.2) the disclosure carries the page's search sentence and its three sentences about plans, word for word, in place of the absolute "Plan or license status has no effect on who appears or the order.". The legal agent's second pass that day changed the disclosure's heading "No paid places" to "No paid positions" and its sentence "No vendor pays for a place here." to "No vendor pays for a position in this list.".
- Existing orders stay as they are. That covers the pair page's own list, which keeps integrations first, then evidenced pairs. Since AECI-2043 (ruling 14 on AECI-2035) a Sync Service's cards come after both, A to Z by the offering vendor (§13.13).
- "Confirmed by both companies" is a label on a card or row only. There is no filter or sort on it.
- The ordering is algorithmic. No pay-for-placement, ever. The legal verdict for the ordered lists is `none`.

**Position and data object filter (ruling R6, AECI-1737, Chris, 2026-11-14: "However the mockup had it. I liked the mockup").**

- Closest matches sit where mock-up 5 puts them. That is after the hero, the interest card and "What you would be moving", and before the side-by-side facts. They do not move up under the hero.
- The data object filter is the set of data object chips in "What you would be moving". Every chip is off by default. The caption reads "Showing every match. Pick the data you need to narrow the list." (AECI-1835, the owner's wording of 2026-11-18; it was "Nothing picked. Matches can move any data.").
- When chips are on, a product must move every picked data object to appear. The caption reads "Showing only matches that move {objects}." with Clear, and the lane shows "must move {objects}" with a Clear control.
- A search box filters the list by product and vendor name (AECI-1835), with the Integrations section's recipe and rules: it removes and never reorders, it never reaches the URL, and "Clear filters" clears it with the categories and the picked data. The web ordering firewall registers it under `pair-page-closest-matches`.
- The AECI-1816 measurement ran on 2026-11-14 against production. Production has 0 Managed integrations. All 2,227 data-object rows are AECi seeds. 509 of 1,572 live integrations (32.4%) have no data object. The filter cannot hide Free vendors' rows unevenly today, and it is cleared to build.
- The filter's count and its empty state must say that rows with no recorded data objects are left out. They must not say those products do not move the object. The copy points at AECi's records, never at a vendor's plan.
- Re-run the AECI-1816 query once a licensed vendor owns integrations. The AECI-1814 test keeps the filter from becoming an order.

**Data.** The payload for each side carries categories, audiences, phases, trades, `api_docs_url` and `tool_integrations_url` (AECI-1822, merged), and since AECI-1827 each side's captions and `under_review`. The closest-matches read needs the kept product's integrations with each partner's categories, ratings and data objects. AECI-1829 and AECI-1830 built it as `GET /api/products/:slug/integrations/:otherSlug/alternatives` (`API_CONTRACTS.md`): both lanes and "What you would be moving" in one response, read by the SSR resolver for an empty pair only, so the first lane is in the cached HTML. Every match joins the pair page's embedded cache tags. "How ranking works" version 1.2 describes this list under "A pair page with no integration". The legal agent approved its wording with edits on 2026-11-20 (AECI-1894, #1434). Its recorded date is set on the day it reaches production.

### 11.4 Tiered indexing for empty pairs — the "meaningful no" (AECI-342)

The searcher whose true answer is _no_ currently gets nothing from us. A good "no" page is the trust-first positioning made concrete. It gives an honest answer and then somewhere useful to go. The anti-thin-content moat is that it is **data-derived and unique per pair**.

**No bridges (ruling by Chris, comments on AECI-342 dated 2026-11-11 and 2026-11-14).**

- There is no two-step route through a third product on the empty pair page. That is all this ruling covers.
- **Ruling 2026-11-14 (Chris, asked on AECI-1821): "C, but create a ticket to address later".** Both older plans stand. §13.7's connector comparison on curated reachable pair pages stands. AECI-1837 settles the combined template. The 2026-11-11 comment on AECI-342 also said the ruling removed connector-platform modules. The later ruling governs, and AECI-1837 reconciles the two.
- There is no "data-object bridge" sentence. The earlier template said "X and Y both handle _cost codes_, a CSV/manual bridge is viable". That sentence is removed.
- Data objects still appear as facts. "What you would be moving" lists what each product already exchanges. It never says a connection is viable or could be built.

**Page template.** Sections run in this order. The layout and mock-up are in PLAN.md §5.1. The hero also shows a product card for each side, with name, vendor, logo and categories.

1. **Statement and caveat.** A "Not on record" pill, the statement and the caveat. The pair has zero mechanisms.
2. **Correction entry.** "Know of one?" with the button "It does exist". It opens the existing correction request (§11.5).
3. **Interest card.** The look-up count, "I need this too" and "Watch this pair". Not built: the captures wait until after go-live (Chris, 2026-11-18), and the page renders without this card.
4. **What you would be moving.** Data objects in three groups: only {A}, both, only {B}. They come from each product's other integrations on record.
5. **Closest matches.** See §11.3.
6. **Side by side ("How the two products compare").** A facts table and "Who each product is for", each the full row. The facts table shows integration counts, reviews, ratings and claim state. "Who each is for" shows audiences, phases and trades.
7. **Look it up yourself.** Each vendor's API docs and integrations directory links, and its own list on AEC Integrations. Only what we have: no line says something is missing, and a vendor with nothing to list has no card.

**Exact copy, fixed by the legal review (`docs/design/mockups/redesign-2026-11/records/legal-review-2026-11-12.md`) and PLAN.md §5.1.** Use these strings exactly. Do not reword them.

| Element | Exact copy |
| --- | --- |
| Status pill | Not on record |
| Statement | We have no integration between {A} and {B} on record. |
| Caveat | Not on record means we have not found one. It is not proof that none exists. |
| Correction heading | Know of one? |
| Correction body | Tell us where you saw it and we will look at it. |
| Correction button | It does exist |
| Look-up count | Looked up {n} times in the last 90 days. Visits we identified as automated are not counted. |
| Need button | I need this too |
| Need caption | One click. No account needed. |
| Watch heading | Watch this pair |
| Watch promise | One email if we add an integration for this pair. Nothing else. |
| Look it up intro | Linked as each vendor publishes them. What they say about building a connection is theirs, not ours. |
| API sentence | An API is not an integration. We list an integration only when we can show that one exists. |
| No directory page | Retired on the empty pair page (AECI-1835, the owner's ruling of 2026-11-18: list only what we have for each vendor). The product page's zero state still uses: We have not found an integrations page published by {vendor}. |
| Unclaimed note | Unclaimed · not affiliated with or endorsed by this vendor |
| Hero medallion | No integration on record (source: mock-up 5, `.medal-label`, not the legal review) |
| Under review flag | Under review (source: Chris's ruling of 2026-11-14, asked on AECI-343, not the legal review) |
| Ordering note, heading | No paid positions (source: the legal agent's second pass of 2026-11-20 on AECI-1894; it was "No paid places") |
| Ordering note, paid places | No vendor pays for a position in this list. (source: the same pass; it was "No vendor pays for a place here.") |
| Ordering note, search | Searching narrows the list. It does not change the order. (source: the legal agent's verdict of 2026-11-20 on AECI-1894, the ranking page's words) |
| Ordering note, plans | The order never reads a vendor's plan. Who appears depends only on the integrations and data on record. A vendor on a paid plan can add data to its own integrations, so its product can match a data filter it would not match otherwise. (source: the same verdict; it replaced "Plan or license status has no effect on who appears or the order.") |

- Never write that a product "does not integrate".
- The caveat also appears in the page title and the meta description. The legal review asked for this.
- The unclaimed note uses the shared component.
- Every string needs an i18n id.

**Correction entry style (ruling R6, AECI-1737).** The build follows mock-up 5 in its default state. The default is the inline strip. It sits in the hero under the lede. It shows the heading, the body and the button. The "Is this right?" prompt is an alternate in the mock-up's Options panel. It is not built.

**Interest card.** Ruled, not built. The captures wait until after go-live (Chris, 2026-11-18), and none ships before the Privacy Policy text (AECI-1825).

- **Look-up count (ruling R7, AECI-1738).** It counts pair page views over 90 days with identified automated visits removed. It is hidden below a floor of 10. When it is hidden, the other two controls fill the card. A Privacy Policy line about published aggregate look-up counts is needed first.
- **"I need this too" (R7).** It shows its count above the same floor of 10. The repeat-click guard is server-side, keyed on a hashed IP and the day. It uses no browser storage, so no cookie line is needed. It is a new server-side store of a keyed IP hash and a day. Under `docs/LEGAL_IMPACT_REVIEW.md` §3 it needs a "What we collect" line and a "Retention" line with a stated period in the Privacy Policy. The live policy names a keyed IP hash for visit statistics only. That text is AECI-1825, and the captures do not ship before it.
- **"Watch this pair" (R7).** A watch address is deleted when the email is sent, or at 12 months, whichever comes first. The address never joins the mailing list.
- **Shipping (R7).** The captures ship separately from the empty pair page. They do not ship before the Privacy Policy text is live (AECI-1825). Cached HTML is the same for every visitor. A visitor's own click or watch state is reconciled in the browser after hydration.
- **Unclaimed products (R7).** They get no brand colours. An unclaimed product shows an initial tile.

**Look it up yourself.** The links come from `api_docs_url` and `tool_integrations_url` on each side. The payload masks either link to null when AECi has hidden it (AECI-1822). AECI-1827 added each side's corrections, its Managed "Maintained by" caption and its `under_review` list to the pair payload (`docs/API_CONTRACTS.md`). A link shows exactly as on the product page's facts card: a corrected link with "Corrected by", a hidden link as "Under review", a removed link as "Removed by" with no link. Never write that an API means a connection could be built.

**Title and description (AECI-1827, ruling 97 of 2026-11-17).** The `<title>` is "{A} and {B}: " followed by the caveat, word for word. It runs past the 60-character title budget on purpose: truncation cuts from the end, so a cut title still reads "{A} and {B}: Not on record…". The description is the statement and the caveat while both fit 155 characters, then the title's wording, then the caveat alone. The app never cuts a rung, so no tag carries the statement without the full caveat. `og:` and Twitter tags copy both.

**States.**

| State | Behaviour |
| --- | --- |
| Neither product has reviews | The reviews row and both rating rows are absent from the facts table. |
| Look-ups below the floor | The count is hidden. The other two controls fill the card. |
| No closest matches | A designed empty message. The page still shows the sections above and below it. |
| One product unclaimed | It shows an initial tile and no brand colour. |

**Rules that stay as they are.**

- The page returns 200 with `noindex`.
- No JSON-LD. The resolver skips it on the same condition.
- No sitemap entry.
- A pair whose integration moved still redirects with a 301 (AECI-953).
- A pair finder pick whose slug does not resolve goes to `/search?q={typed name}` (AECI-1823, #1277). The finder first checks the retired-slug map (AECI-991), then falls back to search.

**Tiering for qualifying pairs.**

- **Scoring function** (pure, `packages/shared`): an empty pair qualifies on same category cluster + `data_object` overlap + demonstrated GSC demand (§11.6). Data object overlap is a score input only. It is never shown as a bridge. Below the bar, the pair stays `noindex`.
- **Content template** for qualifying pairs: the page template above. Nothing is added to it.
- **Indexing flip:** qualifying pairs lose `noindex` and enter the sitemap. Dual-orientation only where scoring shows demand in both directions. Until a pair is promoted, the rules above hold.
- **Internal links (required):** a "commonly asked about" module on product-detail pages links each product to its qualifying no-pairs. Indexable pages must not be sitemap-only orphans. This list is a new on-page list. The score decides indexing eligibility only. Any `data_object` input to the score counts rows with `origin = 'aeci'` only (PLAN.md §7.6 option 2), because a Managed vendor can change the other rows. The list itself is A to Z by name with the id as the tie-break (R1). It has no cap, or a cap taken from the A to Z order only. It is in scope for the AECI-1814 firewall test.
- **Batched rollout:** first batch tens of pages. Widen only on GSC evidence (§11.6). Gated behind the §11.2 GSC gate passing.

### 11.5 Per-pair "report a missing integration" CTA (AECI-343)

The entry point reads "Know of one?" with the button "It does exist". The exact copy is in §11.4. The button opens the **existing** correction request. It is not a new pipeline.

- The report carries **both** products. A request must identify the pair, with distinguishable type or metadata, so per-pair report counts are queryable.
- **Built by AECI-1828.** The button sends the pair's other product as `pair_slug` on the existing correction request (`docs/API_CONTRACTS.md`). The request keeps the product target and records the other product in `vendor_requests.context_product_id`. The audit row carries `pair_product_id` and `pair_product_slug`. `/admin/requests` and the Linear issue show it as "Pair with". `RequestKindSchema` still allows only `claim` and `correction`, so a pair correction is told apart by `kind = 'correction'` with a non-null `context_product_id`.
- The dialog opens with a prefilled body that names both products. It asks for a public source, as the Listing Accuracy Policy requires.
- A report through this button is a correction request. The Listing Accuracy Policy sets its response time. A value is hidden or flagged within two business days of receiving a source. The build must not create a second, slower route. **Ruling 2026-11-14 (Chris, asked on AECI-343): "A".** The "No integration on record" statement on that pair page is flagged. It shows "Under review" beside it until AECi adds the integration or declines the report. The policy's two-business-day clock applies. The policy already says "we hide or flag that value within two business days of receiving" a public source, so the flag uses its existing words. The page says "Under review" and never says the statement is false.
- The report count doubles as a coverage-gap demand signal that feeds the §11.4 scoring.
- Writes obey the §26.1 audit-batch invariant. The `audit_log` row goes in the same batch (`runBatch`) as the write.
- Rate limits go on the write only, after the authz guard.

### 11.6 Measurement, gates & rollback (AECI-344)

- **Phase-1 gate (4–6 weeks after AECI-340):** GSC Page-indexing report shows no systematic folding of one orientation ("Google chose different canonical than user"), and per-query results show no same-SERP cannibalization between a pair's two orientations. **§11.4's indexing flip does not proceed until this gate passes.** Fail → fix differentiation or roll back per §11.2.
- **Steady-state loop (quarterly):** pull pair-shaped queries per direction from GSC → promote qualifying "no" pairs into §11.4 batches, review dead indexed pairs. The long tail stays `noindex` regardless.

### 11.7 Out of scope

- Indexing every combination (rejected — §11.1(4)).
- Demand-chosen canonical (rejected — §11.1(3)).
- Per-visitor reframing of one URL (rejected — §11.1(6)).
- Per-pair Algolia records (still deferred to Stage 2 per §9).

---

## 12. Addendum B — Connector-role product detail: powered integrations (2026-08-04)

**Status:** Shipped. **Extends** §7.5 / the product-detail contract of §3.1 — §7.1's product-detail
framing is endpoint-only and never specified what a **connector-role** product's own page shows.
Nothing in §3–§11 is superseded.

**The defect this closes.** `/products/agave-erp-sync` — a `product_role: 'connector'` whose entire
purpose is linking PM platforms to ~14 ERPs — rendered **"Integrations (0) — No integrations
recorded yet."** The product-detail pipeline surfaces only edges where the product is a **source or
target endpoint**; edges where it is the **mechanism** (`integrations.powered_by_product_id`) were
unreachable end to end: no inverse Drizzle relation, no API field, no UI section. The page asserted
the exact opposite of the truth about the most-connected class of product in the catalog.

### 12.1 Why the data model did not change

The obvious "industry standard" fix is to model the connector as an **endpoint** — hub-and-spoke
edges (`agave ↔ procore`, `agave ↔ acumatica`) instead of a pair edge carrying a `powered_by`
pointer. Rejected, deliberately:

- **Pair-level truth.** The user-facing question is _"does Procore integrate with Acumatica?"_ The
  pair edge answers it directly; hub-spoke edges only imply it transitively and can never express
  what actually syncs **between the two endpoints**.
- **Claims anchoring.** `claims` / `attestations` (§3) hang off the pair edge and are asserted about
  the two endpoints' `data_object` flow. A hub-spoke edge has no coherent claim subject.
- So the model was already right; it was simply **never surfaced**. Addendum B is a read/presentation
  change plus one relation — **no migration**.

### 12.2 Contract: `ProductDetail.integrations_as_connector`

- **Field:** `integrations_as_connector: IntegrationListItem[]` on `ProductDetailSchema`
  (`packages/shared/src/api/products.ts`), beside `integrations_as_source` / `_as_target`.
  It is `PoweredIntegrationItem[]` since AECI-1080. See the hydration bullet.
- **Row shape is the bare `IntegrationListItem`, deliberately** — _not_
  `ProductIntegrationItem`. `context_direction` (§3.2) is meaningless here: the page product is
  **neither endpoint**, so there is no context frame to translate a direction into. The row's
  `direction` remains between `source` and `target`.
- **Hydration:** `products` gains the inverse relation
  `poweredIntegrations: many(integrations, { relationName: 'IntegrationPoweredByProduct' })`
  (`apps/api/src/db/schema.ts`). Relations file only — the FK column and its partial index already
  existed, so **no migration**. `productDetailConfig.with` reuses the plain `integrationListConfig`
  (no claims join — the pair page owns claim depth). _Amended by AECI-1080 (2026-09-24): both arms
  now load each claim's `data_object` slug, and nothing else, so the hub can show the §13.3 depth
  axis. The row shape became `PoweredIntegrationItem` (`IntegrationListItem` + `data_object_slugs`).
  Still no direction, no attestations and no `context_direction`: the pair page owns the rest of
  claim depth._
- **The API stays a flat edge list.** Grouping is a presentation concern (§12.3), so no shape churn
  if the presentation changes.
- **Amended by §13.4(2) — the relation has no self-exclusion.** `poweredIntegrations` selects on
  `powered_by_product_id` alone, so an edge whose connector is also one of its own endpoints (the
  review app's Convention A, §13.2a) is hydrated into **both** this bucket and the endpoint
  buckets, and renders twice on that connector's page. Latent while `powered_by` is un-backfilled
  (§12.6); **AECI-706 activates it.** §13.4(2) is the governing rule.
- ✅ **Fixed by AECI-707 (2026-08-31) at the PRESENTATION layer, not here.** The field still carries
  every powered edge, unchanged; `groupPoweredIntegrations(edges, selfSlug)`
  (`apps/web/src/app/products/powered-hub-grouping.ts`) drops the self-referencing ones on the way
  into the section. That split is required, not stylistic: §13.6's hero count reads the **raw** list
  (a Convention-A connector reaches 43 products while sitting in the middle of 0 pairs), so filtering
  in the payload would destroy the number the hero renders. **`API_CONTRACTS.md` and
  `DATABASE_SCHEMA.md` are therefore unchanged**, and so is `pushEmbedded`'s cache-tag walk.

### 12.3 Presentation: the grouped hub view

`apps/web/src/app/products/product-powered-hub.ts` (+ the pure heuristic in
`powered-hub-grouping.ts`), rendered from `product-detail.ts` as `id="powered-integrations"`,
between `#integrations` and `#reviews`, with a matching "Integrations it powers" section-nav entry
(label identical to the section heading minus the count).

- **Edges collapse to distinct PAIRS first.** Two products can be joined by several rows —
  different mechanism kinds, or (in live data today) plain duplicates. One pair renders one row.
  Each pair is normalized to the canonical `orderedPairSlugs` orientation (`a` = alphabetically
  -first slug, matching `defaultIntegrationContext`), so the arbitrary stored source/target
  orientation never leaks into the UI. Per pair we keep the distinct `mechanism_kind` set (in enum
  order) and a merged direction; two opposing one-ways merge to a round trip.
- **The hub is decided per PRODUCT, not per edge.** Source/target orientation on a powered edge is
  arbitrary — it records how the row was authored, not a hub/spoke truth — so the hub is derived.
  Deriving it per _edge_ (the original heuristic: file each edge under its more frequent endpoint)
  is locally correct and globally incoherent: given `ACC↔QuickBooks` and `QuickBooks↔Roofr`, ACC
  wins the first and QuickBooks wins the second, so **QuickBooks renders as a partner row AND as a
  hub heading in the same section** — it reads as a data error. Deciding once per product makes
  that impossible. Greedy, highest-degree-first, ties on slug (alphabetical): count each product's
  unclaimed pairs while **skipping products already spent as a partner** (that exclusion is what
  enforces the invariant); the winner becomes a hub if it clears **`MIN_PAIRS_FOR_HUB` = 2** and
  claims every unclaimed pair it touches. Groups sort by partner count desc then hub name;
  partners sort by name.
- **Pairs that clear no hub are rendered flat**, in a trailing card, as whole `A → B` rows — rather
  than forced under a one-partner heading (all chrome, no content). When there are no hub cards at
  all, that card is titled "Connections"; below hub cards it is "Other connections".
- **Presentation: cards with rows, not a fragment heading over chips.** The first cut rendered
  "Connects {hub} with" + name-only chips. That heading was a sentence fragment — screen readers
  announced a trailing preposition, and a string split around a list can't hold word order under
  translation — and the chips carried none of the mechanism/direction detail the sibling endpoint
  table shows for the same edges (they also sat at 1.03:1 on `--surface-base`, visually absent).
  Now: one bordered card per hub, header = logo + hub name as a plain **noun-phrase** heading
  (linked to the hub product) + the group size; body = full-width partner rows carrying logo,
  partner name, **hub-relative direction** (`integrationDirectionForContext`, mirrored when the hub
  is endpoint B — the same vocabulary the endpoint table frames, since AECI-1720 restore C `→ Sends to {partner} / ← Receives from {partner} / ⇄ Syncs both ways` (was `Outbound / Inbound / Both`), framed
  relative to _its_ page product), the mechanism badge, and a chevron. **Amended 2026-09-10
  (AECI-853): direction is no longer a slot on the right of the row.** It moved into a muted meta
  line under the partner name, present at every width, with the mechanism joining that same line
  below `md`. The mechanism badge still folds at `md`. This tracks `ProductIntegrationRow`, which
  this row is pinned to for exactly this reason: fold one and not the other and the same page shows
  direction as a column in one section and a sublabel in the other. §13.3a carries the measured
  reasoning. One link per row (the pair page), so no stretched-link overlay: the partner's own
  product page is one hop further, from the pair page.
  **Amended 2026-11-17 (AECI-1788): the rows are cards.** The endpoint section became cards in
  AECI-1782, so this section followed it. Each partner row is now a nested card in the shared card
  grid inside its hub card, as the Via lane cards are, and the head, filter panel and list row take the Integrations section's mock-up 6 recipe (ruled 2026-11-17, "align them"). Each card is still the row's one link to the pair page with the same
  accessible name. The content, the hub-relative direction, the order and the counts are
  unchanged. The mechanism badge and the data-object count no longer fold at `md`: a card has room
  for both chips at every width. `DESIGN.md` §5 "Open values (components)" carries the values.
  **Amended 2026-11-18 (AECI-1924): Cards or Table.** One Cards and Table toggle in the section's
  filter panel, the Integrations section's control, sets every hub card and the hubless card to
  cards or a table, as that section's one toggle sets every Via lane. One toggle rather than one
  per hub was the builder's choice under the Same-Behavior Rule (2026-11-18). Chris reviewed it
  on 2026-11-19 and raised no objection, so it stands (`DESIGN.md` §5). Since that review the
  table also shows Direction, How it connects and Types of data as columns, from the payload
  alone, and a table inside a group card has no rounded frame of its own. Each group card's table is
  named by its heading and takes the Integrations table's recipe and header words. The table lists
  the same rows in the same order as the cards, under the same filter and counts. Cards are the
  default and the only view in the server HTML. The choice is component state, not the URL.
- **A full compatibility-matrix page archetype** (platforms × ERPs grid) was considered and is
  noted as a possible **Stage 2** evolution; the hub view is the Stage 1.5 answer.
- **Render condition:** `product_role !== 'application' || integrations_as_connector.length > 0`.
  Connector/hybrid always show the section (empty state included — "none recorded yet" is
  information, and Agave's own edges are un-backfilled today); an application shows it only when
  it actually powers edges, a data-driven safety net for a mis-roled product.
  - ⚠️ **Amended by AECI-707 (2026-08-31): a third branch sits FIRST, and one case now hides the
    section.** The condition is evaluated against the **post-§13.4(2)** view, in this order:
    _(1)_ the view renders anything → show, whatever the role; _(2)_ the view is empty **but the raw
    `integrations_as_connector` is not** → **hide**; _(3)_ the raw list is empty too → the empty
    state above, for connector/hybrid.
    Branch 2 is the Convention-A case. Those edges were not lost, they are rendering in
    `#integrations`, where §13.2(a) keeps them direct — so the empty state's claim ("no integrations
    are recorded as running on this connector yet") would be false, and its correction CTA would be
    soliciting data already on the page. Worse, §13.6's hero line sits directly above it: _"Connects
    43 products in the AEC Integrations catalog"_ over _"powers 0, none recorded yet"_ is a plain-English
    contradiction. This is not a corner: **every one of Aquifer's 43 and Kroo's 44 powered edges is
    Convention A**, and both are promoted.
    The rule this preserves is §12.3's own. The always-render rule exists so a connector page never
    reads as "integrates with nothing"; on a page whose endpoint table carries every one of those
    edges, that purpose is already met. Branch 3 keeps the empty state exactly where it still earns
    its place — a connector that genuinely powers nothing (Extractus by Smoothx, MYOB Connector by
    0link), where inviting a correction is the right ask.
- **Empty state** mirrors the endpoint one, with connector wording and the same `aecRequestTrigger`
  suggest-a-correction link (`@@products.detail.body.powers.empty`). The **populated** branch
  carries the catalog-scope note of §12.7.
- **The endpoint section says nothing false beside a populated powered list (AECI-2050,
  2026-11-24).** A connector that powers pairs and is an endpoint of none has an empty
  `#integrations` section next to a populated "Integrations it powers". That section does not
  print "No integrations recorded yet" or its correction link, because the page lists
  integrations. It keeps its heading, the §13.3b "runs inside {host}" sentence when the product has
  a host, and the §13.7 reach line. The test is the page's powered view having at least one pair
  (the post-§13.4(2) pair count), passed to the section as `poweredPairCount`. A product with no
  rows of either kind keeps its empty state.
  ⚠️ **Amended by AECI-2046 (ruled 2026-11-24):** with no host and no reach line either, the
  section left only a bare heading. It is now hidden, with its nav link (§13.13 "Connector page
  fixes").
- **Heading: "Integrations it powers (N)"** (`@@products.detail.body.powers.heading`). A noun
  phrase, parallel to the endpoint "Integrations (N)" heading directly above it, because on a
  connector page **both sections can be populated at once** — NetSuite Connector by Appficiency
  carries its own endpoint integration _and_ powered edges — so the two headings must be tellable
  apart. The former "Powers these integrations" failed at that: verb-first (breaking the
  `About` / `How teams use it` / `Integrations` / `Reviews` heading grammar), "these" pointed
  forward at nothing, and "powers" is vendor marketing voice rather than the neutral catalog voice
  PRODUCT.md asks for. The pronoun in "it powers" does the disambiguating work "these" was not.
  (Renaming the _sibling_ endpoint heading to "Direct integrations (N)" on connector/hybrid pages
  was considered as a matching pair and is **not** adopted — the pronoun carries it alone.)
- **N counts distinct pairs** — i.e. the rows actually rendered — not raw edges and not groups.
  Counting edges made the heading lie: live data carries duplicate rows for one pair (that same
  NetSuite connector: 4 edges, 2 pairs) and several mechanisms between one pair collapse to a
  single row, so a reader counting rows found fewer than the heading promised. `product-detail.ts`
  owns the `groupPoweredIntegrations()` call and passes the result down as `[view]`, so the count
  and the rendered rows are provably the same set.
- **`RoleBadge` in the hero**, beside the "Product" eyebrow. It self-hides for `application`, so
  only connectors/hybrids are flagged. The endpoint "Integrations (0)" section is left as-is — for
  a pure connector that number is factually correct. (Its _populated_ branch does gain the §12.7
  scope note.)
- **Pair page (Stage 1 §4.4).** The mechanism card's "Built by {vendor} · Powered by {product}"
  byline (relabelled "Offered by" in AECI-1021 — the vendor that owns the edge) is now **linked** (it rendered as plain text), so a via-connector mechanism navigates to
  the connector's own page — the return path into this surface.

⚠️ **Amended by AECI-841 (2026-09-10): the cards collapse, the section filters, and the hub name
moved off the heading.** Three changes to this subsection's presentation rules, none to its
grouping, counting or render-condition rules.

1. **Every card is a disclosure.** The card shape moved into a shared
   `apps/web/src/app/products/integration-group-card.ts`, which §13.3's endpoint lanes now use too —
   the two sections were describing the same object in two different shapes, which is what this
   change closes. Each card header is a `<button aria-expanded aria-controls>` inside the `<h3>`,
   over a `role="region"` panel named by that heading. **Cards open by default and the panel content
   is in the DOM in every state**, hidden with the `hidden` attribute rather than removed. That is
   not a style preference: these rows are every internal link from a product page to its pair pages,
   the `internal-link-graph` e2e crawler walks them, and §13.3's `@defer (hydrate on viewport)` block
   needs them SSR-rendered.
2. **NOT the Angular Aria accordion**, even though `DESIGN.md` §5 names Aria as the provider for
   accordions. `AccordionPanel` renders its content through `DeferredContent`, which creates the
   embedded view inside an `afterRenderEffect`, and Angular documents `afterRenderEffect` as running
   **only on the client**. `preserveContent` does not help — it stops a created view being
   destroyed, and on the server it is never created. An Aria panel here would ship an empty
   `<section>` to every crawler. The carve-out is recorded in `docs/adr/0010-angular-aria-alongside-spartan.md`.
3. **The hub link moved out of the heading and into a trailing "View product" anchor** in the same
   header bar. A link cannot nest inside a button, and the header is now the disclosure control.
   This subsection's requirement was the return path into the hub product, not the element carrying
   it, and the return path survives one Tab away with an accessible name that names the hub.
   ~~**That anchor opens in a new tab** (`target="_blank"` + `rel="noopener"`, a plain `href` rather
   than a `routerLink`), because the link is a lookup rather than a destination, with the new tab
   announced in the accessible name.~~ **Reversed 2026-09-25 (AECI-1125): the anchor is an ordinary
   in-app link.** It is a `routerLink` with no `target`, no `rel`, no `aec-new-tab-icon` and no
   "(opens in a new tab)" in its name. The new tab contradicted `DESIGN.md` → "The Link Treatment
   Rule", which allows a new tab in two cases only: a third-party destination, or a reader mid-task
   on an editing surface. A product page is neither. It holds no unsaved state, and it is a
   read-only public page linking to another public page, which that rule calls a destination. The
   "has not finished with the page" reasoning did not hold either. Back returns the reader to the
   same scroll position, because the router's scroll restoration already does that
   (`withInMemoryScrolling` and `ScrollBehaviorManager`). Checked by hand on the reversal. This was
   also the only same-site new-tab link on a public page, so the exception cost more than it saved.
   The accessible name stays, minus the new-tab clause: "View product: {name}"
   (`@@products.detail.group.link.name`, replacing `@@products.detail.group.link.aria`). It still
   has to name the product, because the visible "View product" repeats on every card, and it still
   begins with the visible text so WCAG 2.5.3 Label in Name holds. The anchor keeps the
   standalone-link role (AECI-980) and its 28px target (AECI-1079).
4. **The section gains a name filter at ten or more rows** (`INTEGRATION_FILTER_MIN_ROWS`).
   _Superseded by the AECI-848 amendment below: the threshold is gone and the constant is deleted._
   It matches partner names — **and, since AECI-966 (2026-09-15), the pair's `mechanism_name`
   labels as well**, collected across the collapsed edges as `PoweredConnection.mechanismNames`.
   **That is a field this section does not render**, and deliberately so: a hub card summarises a
   pair's mechanisms as a kind label or a count ("3 connection types"), never as the curator's free
   text, because the per-mechanism detail belongs to the pair page. So the widening adds an
   _invisible_ match here rather than fixing a _visible_ miss, which is the reverse of §13.3's case.
   It was widened anyway for the reason item 2 of the AECI-848 amendment below gives: the two
   sections sit side by side on a connector page, and one filter finding "DWG" while its neighbour
   does not is exactly the inconsistency that amendment spent a threshold to remove. The placeholder
   moved to "Filter by product or connection" in lockstep with §13.3's. And a hub whose _own_ name
   matches keeps every partner under it —
   typing the hub name is a request for that card, not for a partner that happens to share the
   name. The query is **component state and never a route query param**: `/products/:slug` is a
   cacheable SSR route keyed on path + query, so a `?q=` would mint an edge-cache entry per
   keystroke for HTML that does not vary with it. An active filter opens every surviving card,
   whatever the reader had closed; clearing it restores their collapsed set.
5. **The counting rule is unchanged and that is the point.** The `<h2>`'s `N` still counts the
   distinct pairs the UNFILTERED section renders, because the heading is a fact about the product
   and a filter is a reader's temporary view of it. The filter's own `role="status"` line reports
   "Showing 3 of 12", and each card's size reads as a fraction while a query is active. Filtering
   recomputes `pairCount` from the rows it kept, so §12.3's "the count and the rendered rows are
   provably the same set" holds inside the filtered view as well.

⚠️ **Amended again by AECI-848 (2026-09-10): the filter moved into the heading row and lost its row
threshold, and this section became a component.** Presentation and composition only; the grouping,
counting and render-condition rules above are all still in force.

1. ⚠️ **Superseded by AECI-1788 (2026-11-17).** Both product-page sections now put the search box
   in a Bone filter panel under the `<h2>`, with the status line and "Clear filters" in a row under
   the panel (`integration-filter-recipe.ts`). The heading-row filter component is deleted.
   `DESIGN.md` §5 "Open values (components)" carries the values. The text below is the history.
   **The filter sits in the section heading row, right-aligned opposite the `<h2>`**, rather than in
   a band beneath it. Below `sm` it drops to a full-width second line. It stays right-aligned when a
   long `<h2>` wraps it onto a second line at `sm` and above, via `sm:ms-auto` on its host — the
   row's `justify-between` would otherwise place a lone wrapped item at flex-start. The
   `role="status"` result line sits immediately left of the input and is `whitespace-nowrap`, so the
   row never wraps internally.
2. **`INTEGRATION_FILTER_MIN_ROWS` is deleted. Any section that renders rows renders a filter.**
   The ten-row gate in item 4 above was reverted on reader feedback: this section and §13.3's
   `#integrations` sit next to each other on a connector page, and the same control appearing over
   one and not the other reads as a bug rather than as restraint. A reader who learns the box exists
   on one product page should not have to relearn whether the next page earned one. The move to the
   heading row is what makes this free — an idle filter now costs no vertical space, which is the
   only cost the threshold was buying back. The one remaining gate is emptiness: a section with no
   rows shows its empty state and no filter.
   ⚠️ **Superseded for §13.3's `#integrations` by AECI-2021 (ruled 2026-11-23).** That section's
   panel now shows a control only when it can change the list: the search box from 5 rows, Cards
   and Table from 2, a chip only while it would hide a row. "Integrations it powers" keeps this
   item. `DESIGN.md` §5 and its Same-Behavior Rule note carry the ruling.
3. **`ProductPoweredHub` is now the whole section**, reached through an **attribute selector on the
   page's existing `<section>`** (`section[aec-product-powered-hub]`) — the same form §13.3's
   endpoint section already takes. It owns the `<h2>`, the empty state, the filter, the cards and
   §12.7's catalog-scope note. The heading had to come down into the component for the filter to sit
   beside it in one row; the empty state needs the heading too, so it followed. The grouped view is
   still computed by the page and passed in, because `showPowered()`, `leadWithPowered()` and the
   section-nav all read the same pair count. The attribute form leaves the emitted DOM unchanged at
   the section boundary, so `#powered-integrations`, its `aria-labelledby`, the section-nav entry
   and the cache tags are all untouched.

⚠️ **Amended by AECI-1117 (2026-09-24): the row's accessible name, its trailing mark, and the card
header at narrow widths.** Presentation and accessibility only. Grouping, counting, direction values
and the render condition are unchanged.

1. **The row link's accessible name restates what the row shows.** Each row is one `<a>`, and its
   `aria-label` replaces everything inside it as the name. So the `sr-only` "Direction:" prefix, the
   direction word and the mechanism badge were never announced. The name is now built in
   `ProductPoweredHub.rowAriaLabel()` as "View the {A} and {B} integration", then, each only when the
   row shows it: the direction, the mechanism summary, and the AECI-1080 object count. Example:
   "View the Procore and Sage integration, direction Sends to Sage, API, 2 data objects" (the
   words since AECI-1720 restore C; "direction Outbound" before).
   - **A hub row** says the hub-relative words it shows ("direction Sends to Sage"). The name opens with
     the hub, which is what that word is relative to.
   - **A flat "Other connections" row** says which way a one-way pair flows. Since AECI-1788 it uses
     the shared words read from endpoint A, the name it prints first: "direction Receives from
     Fieldwire" on the Bluebeam and Fieldwire card ("direction One-way from Fieldwire to Bluebeam"
     before). The visible card prints the same words, so a bare "One-way" never drops the half the
     `A → B` glyph carries.
   - **An unknown direction** reads "direction not listed", because the row shows a dash for it.
   - The separator is its own `$localize` message (`@@products.detail.body.powers.row.aria.part`),
     so a translation can change it. The AECI-1080 id `…row.aria.objects` is retired.
2. **The trailing mark is the Lucide `chevron-right`, not `→`.** This section already said "a
   chevron" above. The code had kept the character. DESIGN.md "The Arrow Rule" (AECI-919) reserves
   the arrow for data-flow direction, and every hub row already carries a direction arrow on its meta
   line. The chevron is the same inlined SVG `ProductIntegrationRow` uses: `aria-hidden`, `size-4`,
   `rtl:-scale-x-100`.
3. **The card header wraps on its own width.** At 375px the count and the "View product" link took the
   whole bar and the hub name truncated to zero width. The header bar is now `flex-wrap` and the `<h3>`
   takes `basis-72`, so the link drops to its own line when the bar is narrower than about 18rem plus
   the link. Inside the button, the name wraps instead of truncating, and the count drops under the
   name when both do not fit. No viewport breakpoint is involved, because the card sits in the body
   column, whose width is not the viewport's. This is `IntegrationGroupCard`, so §13.3's endpoint lane
   cards get the same behaviour. The count follows the name directly. Before, `justify-between`
   parked it beside the "View product" link at desktop widths, where it read as that link's caption.
4. **The hub rows now match `ProductIntegrationRow`** (from the `/impeccable critique` pass on this change).
   Product names are `text-sm` and wrap rather than truncate, in hub rows and flat rows alike. A long
   partner name used to end in an ellipsis at 375px. The meta line is tertiary at rest and steps to
   secondary on hover and focus, when the row fill goes muted. That follows DESIGN.md "Tertiary",
   which says never on muted.

### 12.4 Cache-tag composition

- **SSR (resolver, `product-detail.resolver.ts`):** each powered edge contributes
  `integration:{id}` **plus both** endpoint `product:{slug}` tags — this product is the connector,
  so neither endpoint is "self" and both are rendered (hub heading + chip).
- **Promote (`promote-cache-tags.ts`):** `PromoteIntegrationResult` gains optional
  `poweredBySlug`, and the deriver emits `product:{poweredBySlug}`. Without it, a promote touching
  an Agave-powered edge left `/products/agave-erp-sync` stale until TTL — the connector is neither
  endpoint, so no other rule reached it. **Bounded gap:** a re-pointed powered product purges only
  the new connector (the response carries the post-update slug), same shape as the endpoint-move gap.
  ✅ **The endpoint-move half of that gap closed 2026-09-15 (AECI-953, §7.2a).** The response now
  also carries `movedFromSlugs` — the two endpoint slugs the edge left — and the deriver emits the
  OLD `pair:{min}__{max}` plus a `product:` tag for each. The connector half above is unchanged and
  still bounded.

### 12.5 Open decision — count semantics

`integration_count` remains **endpoint-only** (`recompute-counts.ts`), so a connector's browse card
still reads "0 integrations" while its page lists ~13, and connectors rank low on a signal they
should dominate. Three options — (A) keep endpoint-only, (B) count powered edges too, (C) a separate
`powered_integration_count` — are recorded with pros/cons in the implementation plan.
**Recommendation: B, as its own follow-up after the data backfill**, so the numbers change once and
the Algolia products reindex (custom ranking + numeric facet buckets + sort replica, see
`docs/SEARCH_RANKING.md`) happens once. `affectedProducts` in `promote.ts` is deliberately
**unchanged** here. _(AECI-636 PR-B, 2026-09-22: the custom-ranking and sort-replica parts of that
reindex no longer exist. See the note below.)_

✅ **Resolved by §13.5 (Addendum C, 2026-08-31): option B, scheduled into the AECI-721 migration**
rather than shipped ahead of it, so the numbers move once and the Algolia reindex happens once —
which is what the recommendation above was asking for. Two things this section did not anticipate
are recorded there: B **is** a ranking change (it lifts connectors up `desc(integration_count)` on
both indices), and the count rule is duplicated across **ten** sites that must move in lockstep —
including the Algolia _vendor_ count, which is a different rule, and the `metrics_daily` cron,
which is a time series.
_(AECI-636 PR-B, 2026-09-22: the ranking half no longer holds. `desc(integration_count)` left both indices' custom ranking, replaced by `listing_tier`, and both "Most integrations" sort replicas were retired. The count still feeds the numeric facet. See `SEARCH_RANKING.md` §3 and §5a.)_

### 12.6 Known data state

**Superseded 2026-08-31 (AECI-706).** As first written this section read "only **5 of 421** prod
integrations carry `powered_by_product_id`; all ~13 Agave edges have it NULL". Both numbers were a
2026-08 snapshot and the AECI-671/698 promotes have since overtaken them. Measured against
`aeci-app-production` on 2026-08-31: **946** integrations, **79** carrying the FK, and the **Agave
gap is closed** — all 12 upstream Agave powered edges carry it, so Agave's hub view is live.

The residual gap is **promotion coverage, not a D1 data defect**. Of the 325 upstream powered
edges: 79 are correct in prod, 62 are edges whose _connector_ is not promoted (Zapier, Workato,
et al — the `on_hold` set), and 184 are edges never promoted at all. Zero prod rows have a NULL FK
whose connector _is_ promoted, so there is nothing for a D1 backfill to do today. The ruling above
still stands for how a row gets fixed — **fix it upstream in the review app, then re-promote**, no D1 stopgap — with one
narrow, audited exception now tooled in `scripts/ops/2026-08-powered-by-backfill/`: a row whose FK
is the _only_ difference from upstream. That sweep is also the detector; see its README for the
bucket definitions and the standing measurement.

**Root cause closed 2026-09-01 (AECI-730).** The gap re-accrued because promote dropped an
unresolvable `poweredByProduct` with no report of any kind, and on an _update_ actively cleared a
correct FK. Both are fixed: the drop is now reported on the response as `unresolvedLinks[]`
(`REVIEW_APP_PROMOTE_API.md` §3.4/§4) and as `aeci.api.promote.unresolved_link{field}` in PostHog,
and the column is left untouched rather than nulled when the link doesn't resolve. So the
`connectorUnpromoted` population is visible **at promote time** instead of only in an offline
sweep. AECI-700 parked Zapier and Workato permanently, which made their share of that bucket a
floor. **Reversed 2026-09-23 (AECI-1064):** both are promoted under the `product_role: connector`
admission test, so the floor drains once each endpoint is re-promoted. At the ruling, 39 live
production edges carried the dropped FK (Zapier 23, Workato 16). The same guard covers `builtByVendor`.

Separately tracked follow-ups: 22 exact-duplicate integration rows; connector discovery in
search/browse (`product_role` on Algolia records, a Connectors facet, `RoleBadge` on search
cards). **AECI-1086 (2026-11-09) landed the record field and the search-card chip.**
**AECI-1662 (2026-11-24) closed the facet**, re-scoped by the AECI-2035 rulings: a "Connector
type" filter with two options, "Integration platform" and "Sync Service", on `/search`,
`/products` and the browse pages together (§13.13, `SEARCH_RANKING.md` §3.1).

**Which numbers live where (reconciled 2026-09-02, AECI-750).** The figures above are the
**production app-DB** state — measured against `aeci-app-production`, and current as of the AECI-706
/ AECI-730 dates on each block. §13.9's figures are the **review-catalogue** state (what the
curation app holds, promoted or not), which is why the two sets do not add up to each other and
neither supersedes the other. Read §13.9 for connector-lane coverage, this section for what prod
actually serves. The discovery follow-ups named above are all closed: the Connectors facet
shipped as the "Connector type" filter (AECI-1662).

### 12.7 Catalog-scope note on both integration lists (2026-08-05)

**Status:** Shipped. Applies to **both** product-detail integration sections, so it also amends the
endpoint-table presentation inherited from §7.5 / Stage 1 §3.1.

**The asymmetry it closes.** An `integrations` row only exists once **both** endpoints are promoted
products (product-driven promotion, `docs/REVIEW_APP_PROMOTE_API.md`), so every list on the page is
bounded by the directory rather than by the vendor's real partner set. The **empty** branch of each
section already hedges that ("Vendor data is curated; if you know of one, suggest a correction");
the **populated** branch did not, and it is the branch that renders an authoritative count in an
`<h2>`. The miss is worst on a connector, whose entire value proposition is breadth:
"Integrations it powers (4)" for a product marketing ~14 ERP connections understates the vendor in
the page's loudest element. That is the mirror image of the defect §12 opened with, and on a
directory that refuses pay-for-placement an understatement is as much a trust failure as an
overstatement.

- **One line per section, on the populated branch only.** `text-xs text-(--text-secondary)`, below
  the list, no callout box, no icon, never repeated per card or per hub.
  - `#integrations` (`@@products.detail.body.integrations.scope`): "Only partners listed on AEC
    Integrations appear here. If one is missing, suggest a correction." ("listed on AECi" until AECI-1262.)
  - `#powered-integrations` (`@@products.detail.body.powers.scope`): "Only integrations between
    products listed on AEC Integrations appear here. If one is missing, suggest a correction."
- **Both sections carry it, deliberately.** The boundary is identical for the two lists; caveating
  only the powered one would imply the endpoint table is complete.
- **Scope, not apology.** It states the boundary and ends in the same `aecRequestTrigger`
  suggest-a-correction link the empty states use, so the caveat is a contribution loop rather than
  a dead disclaimer. The heading count is deliberately **not** reworded, tooltipped, or asterisked.
- **Not repeated on the empty branch** — "No integrations recorded yet. Vendor data is curated…"
  already says it. (Since AECI-2050 that sentence is absent when the page powers pairs, §12.3. The
  note is still not repeated there: the populated powered section carries its own.)
- **`ProductPoweredHub` gains `host: { class: 'block' }`.** A custom element is `display: inline`
  by default, so the section's `space-y-4` margin was landing on an inline box and being dropped.
  Invisible while the hub was the section's last child; the note directly below it made the missing
  16px obvious.
- **Coverage:** `product-detail.component.spec.ts` asserts both notes render on the populated
  branch (each linking the correction drawer) and that neither renders on an empty list. The
  connector page was re-run through the Phase 2 axe (WCAG AA) sweep with both notes present: zero
  violations.

---

## 13. Addendum C — Connector presentation contract (AECI-708, 2026-08-31)

**Status:** Approved — the build contract for AECI-707 / 713 / 715 / 716. **AECI-707 shipped
2026-08-31** (§13.6 plus §13.4(2)) and **AECI-713 shipped 2026-09-02** (§13.3 plus §13.4(1) and
§13.4(3)); **AECI-892 shipped §13.7's endpoint summary line on 2026-09-14** — that line is
AECI-716's first bullet and is the only part of 716 that exists. 715 and the rest of 716 are unbuilt.
**Extends** §12 (Addendum B) and the endpoint-table presentation inherited from `STAGE_1_SPEC.md`
§7.5 / §3.1. **Amends** §12.2 / §12.3 with the self-exclusion rule of §13.4(2). **Resolves** §12.5's open
count decision. Nothing in §3–§12 is superseded.

**Why this exists.** Addendum B gave a **connector** its own page. This addendum governs the
mirror-image surface — what an **endpoint**'s page says about the connectors that reach it — plus
the role-varied template and the boundary around the reachable tier. The four issues above each
open with _"governed by the Stage 1.5 addendum"_ and, until now, pointed at nothing; the recurring
code-review finding on this repo is docs trailing the build, and a contract written after the build
is a description, not a contract.

**Scope boundary — this repo renders, the review app curates.** Connector catalogues, stubs and
stub↔product mappings live in `aec-integrations-review` (`docs/connector-vendors.md` is their
source of truth, and the epic is AECI-695, spanning all three repos). Addendum C governs
**presentation in this repo only**, and names the app-DB contract elements the presentation needs.

**Two of the originating issue's own premises are corrected here rather than transcribed** — the
split key (§13.2a) and the "no ranking change" cross-reference (§13.5). Both corrections are
load-bearing; each is argued where it lands.

### 13.1 The three-tier vocabulary

The spine every other subsection references. It is written down because it existed only in session
notes, and the words were already drifting between issues.

| Tier          | What it asserts                                                                                                                                                                             | Where it lives                                                                                                                                  | Counts as an integration? |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------- |
| **Delivered** | A working integration exists **today**. Two sub-kinds: _accountable-party_ — a vendor or SI built it and maintains it — and _via-connector_ — an iPaaS ships a listing covering both sides  | `integrations`; after AECI-721, also the connector lane's **evidenced pairs**                                                                   | **Yes — both sub-kinds**  |
| **Reachable** | Both sides appear in the same connector's catalogue, so a connector **could** deliver it with configuration and no code. Computed from stub↔product mappings; **never stored as delivered** | derived at read time from `connector_stubs` + `connector_stub_mappings`, gated for publication by `connector_pairs.surface` (AECI-714 — §13.10) | **No, ever**              |
| **Buildable** | Both sides expose an API, so somebody **could** write it. True of very nearly every pair in the catalog                                                                                     | nowhere — deliberately not modelled                                                                                                             | **No**                    |

- **Delivered is a tier, not a column.** There is **no `integrations.status`** and no delivered
  flag anywhere in the schema; `recompute-counts.ts` counts with no status predicate at all.
  Membership in `integrations` **is** the delivered assertion. Read "delivered-only" throughout
  this addendum as _"the delivered tier"_, never as a filter to be added — no migration is implied
  or wanted.
- **Buildable is named specifically so it can be refused.** It is the claim connector marketing
  makes, and it is the reason AECI-670 separated capability from delivery. Publishing it would make
  AECi a larger directory and a worse one: an answer true of every pair answers nothing.
- **Reachable is publishable, but only when labelled.** Reach evidence scraped from a published
  spec is _spec-published_, not _exercised_ — a schema page proves a connector published a spec,
  not that the connector has ever run for that pair. Every reachable-tier claim therefore renders
  with visible provenance and an "as of" date. **An incomplete coverage list is acceptable; an
  unlabelled one is not.**

### 13.2 The split rule — routing a delivered edge to a lane

Two phases, with the boundary named, because the routing key has a **known expiry** and a doc that
describes only one side of that boundary is stale whichever way the work sequences.

**Phase 1 — today until AECI-721.** Three clauses, applied in order:

- **(a) Self-reference carve-out. An edge whose `powered_by_product_id` equals _either of its own
  endpoints_ stays in the DIRECT list.** Review-side **Convention A** (settled 2026-08-27,
  `record-integrity-checks` I10) stores _"product X ships a connector on platform C"_ as **one**
  edge — source `X`, target `C`, `powered_by` = `C` — and the self-reference is deliberate, not
  dirt. That is roughly **144 of the 308** `iPaaS` rows (57 Zapier/Make/Workato/Boomi/Celigo, 43
  Aquifer, 44 Kroo). Without this clause each routes into a "Via C" group whose only partner _is_
  C, rendering **"Via Aquifer → Aquifer"**. Half the connector rows, misfiled.
  _(Corrected 2026-08-31, AECI-707: this read "152 … 52 Kroo". `list_integrations({powered_by_product_id: Kroo})`
  returns `total: 44`, and a Convention-A row carries `powered_by` by definition, so 52 was not
  reachable. The ratio claim is unaffected; the arithmetic is 57 + 43 + 44.)_
- **(b) Otherwise, the Via lane is `powered_by_product_id IS NOT NULL` OR
  `mechanism_kind = 'iPaaS'`.** The FK leads deliberately. `mechanism_kind` is the dirty column —
  nullable with no default (`apps/api/src/db/schema.ts`), and AECI-712 counts 478 unset-or-`partner`
  rows, 19% of the review catalogue. The FK is the fact; the kind is an annotation.
- **(c) Everything else is direct**, explicitly including an **unset-mechanism edge carrying no
  `powered_by`**. Unset is not a kind (AECI-698); filing it under "Via" would invent an attribution
  the data does not make. An `iPaaS` edge with a null `powered_by` (4 known) groups under an
  unnamed **"Via a connector"** heading — **never invent a connector name**. That group being
  non-empty is a data-integrity signal, not a design state, and should be watched rather than
  styled.

**SETTLED by AECI-721 (2026-08-31): the residue MIGRATES.** The routing key is
`powered_by_product_id IS NOT NULL AND <> source AND <> target`, **regardless of
`mechanism_kind`** — so the ~20 accountable `marketplace-app`-with-`powered_by` rows move into the
evidenced tier alongside the `iPaaS` ones, carrying `built_by_vendor_id`. Read the originating
issue's "`integrations` keeps only accountable-party edges" as _"no connector intermediary"_, not
_"no named builder"_: `connector_evidenced_pairs.built_by_vendor_id` exists on day one precisely so
this residue would not be pre-decided (`DATABASE_SCHEMA.md` §9a.6). **AECI-713's Via lane therefore
composes ONE source, not two.** In production that is 17 of the 19 migrating edges — Agave's 11,
Cherry Bekaert's 2, ClearPlan's 2, Appficiency's 2. The cost accepted with it: those rows lose
`mechanism_kind` (the destination has no such column), and `mechanism_name` carries the label
instead. The paragraph below is retained as the record of what was open.

**The `powered_by` ≠ `iPaaS` residue was recorded here as OPEN, not settled.** The two sets differ
in both directions: ~326 edges carry `powered_by` against 308 marked `iPaaS`. The ~20-row
difference is real and **accountable** — AnyWare Apps' two Ramp↔Sage edges are `marketplace-app`
**with** a `powered_by`, built and maintained by Cherry Bekaert. AECI-721 says both that it
"migrates the ~326 `powered_by` edges" **and** that "`integrations` keeps only accountable-party
edges"; those two clauses disagree about exactly this residue, and this addendum does not get to
settle a question inside another issue's scope. **If the residue stays behind, the Via lane
composes two sources after the migration, not one** — which changes §13.3's sourcing, so AECI-721
must answer it before AECI-713 finalises.

**Phase 2 — after AECI-721.** The lane **is** the source table: direct = `integrations`, via =
evidenced connector pairs. No key, no heuristic, no dirty column — the structure carries what the
predicate used to, **for every edge that could be routed**.

**Which means the routing key is now a TRANSITION rule, not only a placement rule (AECI-888).**
Membership _is_ the assertion (§13.1), so when `powered_by_product_id` changes on an already-promoted
edge, the edge has to **move tables** — it cannot be re-placed by writing a second row, because
identity here is table-scoped. Promote does that move in one batch, in both directions, preserving
the id and re-homing the claims before dropping the source. Before AECI-888 only the `integrations`
→ evidenced direction existed, and clearing the key stranded the original row permanently (AECI-798,
the Roofr → QuickBooks Online orphan). Two consequences worth carrying: only an **explicit**
`poweredByProduct: null` de-routes — an omitted or unresolvable key leaves the edge where it is — and
the move out is **lossy on `mechanism_kind`**, because the evidenced table has no such column.

**One correction to this paragraph, from the build.** `mechanism_kind` DOES still contain `iPaaS`.
53 production edges are `iPaaS` with a NULL `powered_by` because their connector is not a promoted
product, `connector_evidenced_pairs.connector_product_id` is NOT NULL, and AECI-700 parked Zapier and
Workato (reversed 2026-09-23 by AECI-1064) — so they cannot be routed, and they are 53 of the 132 edges
`isConnectorPoweredEdge` gates for AECI-705. **Those two figures are the 2026-08-31 measurement; the
`iPaaS` half reads 57 as of 2026-09-07 (AECI-766 re-promoted four more onto it). `SEARCH_RANKING.md`
§4.3 carries the maintained count — this paragraph is not it.** Dropping the value would have
silently re-opened vendor attestation prompts on every one. Clause (b) is therefore still reachable, and clause (a) still
matters for the ~60 Convention-A rows that stay.

**Closed by AECI-735 (2026-09-02): `iPaaS` is retained PERMANENTLY, not deferred.** AECI-730
shipped and the question it gated came back no. The unroutable population does not merely persist,
it cannot drain — those edges need `connector_evidenced_pairs.connector_product_id`, which is NOT
NULL, and AECI-700 parked Zapier and Workato (reversed 2026-09-23 by AECI-1064; Make, n8n and Boomi
stay unpromoted, so the conclusion stands) — while ~144 of the 308 upstream `iPaaS`
rows are Convention-A self-references that stay in `integrations` by design. Meanwhile the value
became load-bearing in **three** shipped predicates, not one: `isConnectorPoweredEdge` (AECI-705's
attestation gate), `routeIntegrationLane` clause (c) below (AECI-713's Via lane — the only thing
keeping those edges off the direct lane), and `MECHANISM_ORDER`, which `freeze()` uses as a
**filter** so a gap drops badges silently. Retiring it would need a replacement marker and there is
none short of a new `integrations` column, which buys vocabulary tidiness at the cost of breaking
three predicates. `iPaaS` is a marker; treat clause (c) and `CONNECTOR_MECHANISM_KINDS` as siblings
that change together or not at all. Only `partner` is still a pending retirement, gated on
AECI-712's row-level upstream re-key (117 `partner` / 0 `integrator` upstream as of 2026-09-02).

**A hard prerequisite under both phases: AECI-706**, the prod `powered_by` backfill. Splitting on a
half-populated FK misfiles connector edges as direct, which is worse than today's honest mixed list.

### 13.3 Presentation: the split endpoint Integrations section

Deliberately written **source-agnostically**, so that Phase 2 changes nothing in this subsection.
`#integrations` stays **one** section with one anchor and one section-nav entry; the split is
within it.

⚠️ **Amended by the November 2026 redesign (AECI-1782, AECI-1783, AECI-1891, AECI-1720 restores,
#1392).** The lane order, the row identity rules, the reach line and one `<table>` per lane in the
table view all stand. What renders changed, and the amendments below are history where they differ:

- **Cards are the default view.** Each row is an integration card. A Cards and Table toggle sits in
  the filter panel, and the table view keeps one table per lane.
- **The `<h2>` "Integrations" carries no count** (ruled 2026-11-16). The rendered rows still equal
  the per-lane counts, and the "Showing n of m" status line counts them while a filter is on.
- **The filter is a Bone panel under the heading**, with direction, data and partner category chips.
- **A long single-lane list groups by partner category** (13 rows or more, and fewer groups than
  half the rows), with a jump rail and "Show more" per group (ruling R5).
- **The card view has no `@defer` cut.** The 20-row cut applies to the table view only (AECI-1891).
- `DESIGN.md` §5 "The integrations section" and "The long integration list" hold the recipe.

- **Order: the direct lane first, then one group per connector.** Connector groups sort by row
  count desc, then connector name. Direct-first because an accountable-party integration is a
  stronger answer to _"does A integrate with B"_ than a configurable one — someone is on the hook
  for it.
- **Group heading: "Via {connector}"**, the connector name linking `/products/{connectorSlug}`.
  That link is the return path into Addendum B's hub, mirroring §12.3's linked hub heading in the
  opposite direction. No "Via" copy exists in the app today; the new ids belong beside the
  single-sourced labels in `apps/web/src/app/search/mechanism-labels.ts`, not inline.
- **Row identity is per lane.** The direct lane keeps today's **one row per edge**, unchanged. Via
  groups collapse to **one row per (connector, partner)** — the same pair collapse
  `powered-hub-grouping.ts` already performs, inverted: grouped by the connector the edge names
  rather than by a derived hub. §12.3's reasons for collapsing (duplicate rows, several mechanisms
  between one pair) apply identically.
- **The heading count `N` is the rows actually rendered, across both lanes**, with per-group
  sub-counts that sum to it. This is §12.3's "the count and the rendered rows are provably the same
  set" rule applied to a split section — a reader counting rows must never find fewer than the
  heading promised. It remains the delivered tier only.
- **Reachable pairs are never enumerated here.** They get one summary line (§13.7) and nothing else.
- **Accessibility: one `<table>` per lane**, not group-header rows interleaved into a single
  `<tbody>`. A header row inside a table body has no accessible name relationship to the rows
  beneath it, so a screen-reader user gets the grouping visually and not at all otherwise. Each
  table keeps the `md` column collapse and the per-row pair-page link. **Amended 2026-09-10
  (AECI-853): the column set is Integrates with / Connection, not Direction / Integrates with /
  Connection.** Direction moved into a muted meta line under the partner name, present at every
  width; below `md` the mechanism joins that same line rather than stacking a second sublabel. See
  the §13.3a note below for why.
- **The `@defer (on viewport)` cut applies to the flattened render order**, so it still lands after
  20 visible rows rather than 20 rows into each lane.
- **The §12.7 catalog-scope note renders once per section** on the populated branch — not once per
  group. The boundary it describes is the same for every lane, and repeating it per group would
  turn a scope note into chrome.
- **Empty state unchanged**, and the section-nav label stays `Integrations` — one section, two
  lanes, one anchor, so no link, sitemap or cache-tag churn.

✅ **Shipped by AECI-713 (2026-09-02), and one thing this subsection did not
anticipate.** The section renders `<h3>` + one `<aec-product-integrations-table>`
per lane, the group heading's connector name linking `/products/{slug}`, and the
table named by `aria-labelledby` pointing at that heading rather than by a second
copy of the string — so heading and table cannot drift. Group sub-counts render as
`(N)` beside each heading, matching the section heading's own idiom, and they sum
to `Integrations (N)` by construction (`IntegrationLaneView.rowCount` is the value
the heading reads).

Three notes on what the build had to decide:

- **A page with NO connector edges renders exactly what it did before**: one
  unheaded table, still named `aria-label="Integrations"` by the section heading.
  The lane structure appears only when there is a second lane to distinguish, so
  the split costs nothing on the overwhelming majority of pages. This subsection
  is silent on the single-lane case; adding a "Direct integrations" heading over
  the only table would have been chrome over a fact the `<h2>` already states.
- **The `@defer` cut is one budget spent across the lanes in render order**, not
  a boundary re-applied per table (`applyDeferCut`). A 15-row direct lane leaves
  five for the first group, and a lane wholly past the boundary defers in one
  piece. Tested separately from the grouping because the arithmetic is the kind
  that looks right and is off by a lane.
- **A collapsed Via row needed the row component generalised, not faked.**
  `ProductIntegrationRow` renders one `ProductIntegrationItem`, but a collapsed
  row stands for several edges with a merged direction and possibly several
  mechanism kinds. It gained two optional inputs (`mergedMechanismKinds`,
  `mergedDirection`) whose `undefined` default means "this row is one edge".
  Synthesising a fake wire object with merged fields was rejected: it would put a
  value on a `ProductIntegrationItem` that no API ever returned.

⚠️ **Amended by AECI-841 (2026-09-10): the lanes became collapsible cards, the section gained a
filter, and the section moved into its own component.** The lane split, the row identity rules, the
count invariant and the one-table-per-lane requirement are all untouched. What changed:

- **Each lane renders inside the shared `IntegrationGroupCard`** — the same bordered card with the
  tinted header bar that §12.3's hub cards use, now with a disclosure button in the header. The two
  sections were rendering the same object in two shapes; this is that fixed. Every rule the card
  carries is stated in §12.3's own AECI-841 amendment, including why it is not the Angular Aria
  accordion and why the panel content stays in the DOM when collapsed.
- **The `<h3>` is now the disclosure button, so the connector name is no longer the link.** "Via
  {connector}" is built in TS (`@@products.detail.body.integrations.lane.via.named`) rather than as
  a template message wrapping an `<a>`, and the connector link moved to the card's trailing "View
  product" anchor. It is an ordinary in-app link since AECI-1125. See §12.3's amendment for why
  it once opened a new tab and no longer does, and for the accessible-name and Label-in-Name rules
  it carries. This subsection asked for the return path into
  Addendum B's hub, and the return path survives; only the element carrying it changed. §13.2(c)'s
  unnamed group still gets no link and no invented name.
- **Group sub-counts read "2 integrations" rather than "(2)"**, and "3 of 12" while a filter is
  active. The idiom is now shared with §12.3's cards; the sum invariant is unchanged.
- **A page with NO connector edges is deliberately untouched**: one unheaded table, no card, no
  toggle. This subsection already rejected a "Direct integrations" heading over the only table as
  chrome over a fact the `<h2>` states, and a collapsible card would be that same chrome with a
  button on it. It **does** get the filter when it is long, which is exactly the list a filter is
  for. _Superseded by the AECI-848 amendment below: it gets the filter whatever its length._
- **The filter turns the `@defer` cut off.** With a query active the cut limit becomes the filtered
  row count. A filtered list is short by construction, and a collapsed card's deferred block would
  otherwise never reach the viewport that triggers it, so a match hiding past row 20 would render
  nothing.
- **The section is its own component**, `apps/web/src/app/products/product-integrations-section.ts`,
  reached through an **attribute selector on the page's existing `<section>`**
  (`section[aec-product-integrations-section]`). A wrapper custom element would have pushed
  `#integrations` one level deeper and demoted the labelled region to a plain div; the attribute form
  leaves the emitted DOM byte-identical at the section boundary, so the anchor, the section-nav
  entry, the sitemap and the cache tags are all unchanged.

⚠️ **Amended again by AECI-848 (2026-09-10):** the filter moved into this section's heading row,
right-aligned opposite the `<h2>` (superseded by AECI-1720 and AECI-1788: the filter is now a Bone
panel under the `<h2>`, `DESIGN.md` §5), and `INTEGRATION_FILTER_MIN_ROWS` was deleted — **any section
that renders rows renders a filter**, including the single-lane page above. Both changes and the
reasoning behind them are stated once in §12.3's AECI-848 amendment; the sibling section adopted the
same component shape there. ⚠️ **Superseded by AECI-2021 (ruled 2026-11-23):** this section's panel
shows a control only when it can change the list. The search box needs 5 rows, the Cards/Table toggle
2, and a chip shows only while it would hide a row. A one-row section has no panel. The section also
lost its list heading and states its order as "A to Z by product name." (`DESIGN.md` §5).

⚠️ **Amended again by AECI-966 (2026-09-15): the filter matches the mechanism label as well as the
partner name.** Matching only `other.name` broke the filter's own promise against text the reader
could see. This section renders `mechanism_name` in the **Connection** column, which is visible
from `md` up. (Below `md` that column is hidden and only the mechanism _kind_ joins the meta line —
§13.3a — so on a narrow viewport a label match is an invisible one, the same trade §12.3 makes at
every width.) Typing `DWG` on the AutoCAD Architecture page returned nothing while a row on screen
read "Navisworks DWG file reader". The mechanism label is where the
specific, memorable detail lives — a file format, a protocol, a named connector — and it is often
the exact word the reader has in mind. Algolia's integrations index already made it searchable
(`SEARCH_RANKING.md`, third searchable attribute), so site search found these rows and the on-page
filter did not.

- **The placeholder is now "Filter by product or connection"**, in both this section and §12.3's.
  The `sr-only` labels ("Search these integrations" / "Search these connections") were already
  field-agnostic and are unchanged. The `w-96` width this string once justified went with the heading-row filter
  (superseded by AECI-1788). The search box now fills its column in the filter panel, `DESIGN.md` §5.
- **A collapsed Via row is matched on its REPRESENTATIVE edge's label, not on every collapsed
  edge's.** The row renders exactly one label (`ProductIntegrationRow` binds
  `integration().mechanism_name`), so testing the representative is what keeps the filter and the
  screen agreeing. Matching the whole collapsed set would surface a row whose visible Connection
  cell does not contain the query — the same broken promise, inverted.
- **A null or blank label never matches.** A blank normalizes to the empty string, which is a
  substring of every query's target, so one whitespace-only label would make its row match whatever
  the reader typed.
- **Nothing else moved.** Substring-not-token matching, accent folding, the pinned
  `TEXT_SORT_LOCALE`, the group-name-matches-keeps-every-row rule, the `@defer` cut's
  filter-lifts-the-limit behaviour, the query staying out of the URL, and the unfiltered heading
  count are all as stated above. The `role="status"` "Showing N of M" line remains the only thing
  that reports the filtered view.

**Depth axis (AECI-711, 2026-09-23).** Depth is orthogonal to mechanism. Before it, a one-way read
of one object and a two-way sync of twelve rendered identically. Two surfaces now carry it, on both
delivered-tier tables alike. The pair page's mechanism card header shows a direction chip (the
`contextDirectionLabel` glyph, `aria-hidden`, behind an `sr-only` "Direction:" prefix) and an "N data
objects" chip, at the kind badge's weight, in Basic and Detailed views. The chip reads the new
`effective_direction`, the claims-aware value the row's `context_direction` uses. It never reads the
stored direction, which this page already hides once claims exist. In Detailed view with no claims
the chip is omitted, because the Layer-A line states the same direction in that card. Three
rulings from 2026-09-23 apply. First, on a pair with one mechanism whose section heading already
reads "N types of data shared" (the AECI-1142 wording), the card's object chip is hidden, because it would repeat the headline.
Second, on a Via-lane row with no mechanism kind, the "–" placeholder is dropped when the object chip
shows, because the lane heading already names the connector. Third, the card header keeps its chips
on one line with the heading at 1280px. This section's rows show the
"N data objects" chip beside the Connection badge, and on the meta line below `md`. Direction on
rows was already there (§13.3a) and did not change. The count is the AECI-1042 rule,
`distinctDataObjectSlugs` in `packages/shared/src/agreement.ts`, the same function
`computeSyncHeadline` counts with. The pair card excludes `removed` claims, as the headline does. The
row reads the new `ProductIntegrationItem.data_object_slugs`, which counts every claim on the edge.
The two differ only on a pair whose version diff drops a claim. A collapsed Via row shows the
**union** of its edges' slugs, which is why the wire carries slugs and not a count. **Ruling
(2026-09-22): each chip renders only when present.** There is no "not specified" marker. A null
direction with no claims renders byte-identically to before, pinned by
`depth-axis-null.component.spec.ts`. The row's existing `–` direction placeholder is part of that
unchanged render. AECI-1066 investigates why ~55% of rows carry no direction and does not block
this. **The powered hub (§12.3) shows the count too (AECI-1080, 2026-09-24).** Its payload now
loads each claim's `data_object` slug on both arms, as `PoweredIntegrationItem.data_object_slugs`.
A collapsed hub row shows the union of its edges' slugs, the same rule as a collapsed Via row. The
chip sits beside the mechanism badge from `md` up and joins the meta line below `md`. On a flat
"Other connections" row there is no meta line, so the chip shows from `md` up only. The row link's
`aria-label` replaces its content as the accessible name, so the count is appended to that label
("…integration, 3 data objects"), and only when present. A pair with no claims renders
byte-identically to before, pinned by the hub case in `depth-axis-null.component.spec.ts`.
AECI-1117 re-recorded that snapshot once for its own changes (chevron, header wrap, and direction and
mechanism in the row name, §12.3). The depth axis still adds nothing to the null case.

**Partner categories, agreement and data-object names (AECI-1781, 2026-11-14).** The site redesign's
integrations section filters by partner category and shows an agreement state on its cards
(`docs/design/mockups/redesign-2026-11/PLAN.md` §6.2). Each `ProductIntegrationItem` in the two
endpoint buckets now carries three more fields, on direct, Via and `powered_by` rows alike. The
powered hub's `PoweredIntegrationItem` does not: its rows have no single partner. **AECI-2021
(ruled 2026-11-23):** product-page cards and table rows omit the `unverified` label; other
agreement states still appear, and the pair page keeps every label.

- **`partner_categories`**: the categories of the endpoint that is not the page product, in the
  order a product's own categories take (AECI-1242): curated `display_order`, then name, then slug.
  `[]` for a partner with none.
- **`partner_vendor_name`** (AECI-1720): the partner's primary vendor, the company the partner's
  own product card names. The card prints it as "by {vendor}". `null` with no vendor on record.
  `partner_vendor_slug` is that vendor's slug, read only for the page's `vendor:{slug}` Cache-Tag.
- **`data_objects`**: the objects in `data_object_slugs`, each with its name, in the order the pair
  page's claim lanes use: curated `display_order`, then name, then slug. Same claims, same set. The
  names come from `taxonomy_data_objects`, the source the pair page's claim lanes read.
- **`agreement`**: ruling 2026-11-14 (Chris, asked on AECI-1781): "A". The weakest flow decides.
  The row's claims are rolled up by `integrationAgreement` (`packages/shared/src/agreement.ts`). Any `conflict` wins. Otherwise the weakest claim decides, in `unverified < single_source <
  confirmed`. So a row reads `confirmed` only when every flow it lists is confirmed by two
  companies. One confirmed flow never lends its standing to flows nobody confirmed. It covers the
  claims `data_objects` lists: refuted and unbacked claims are out, as they are out of the depth
  axis. `null` when the row lists no claim. A flow every voting company denied is left out of the
  roll-up. A rolled-up `single_source` names no vendor, so its card says "Confirmed by one company".
  The attributed "Confirmed by {vendor}" form (`STAGE_2_ATTESTATIONS_SPEC.md` §4.3) is for a single
  claim. The state is a label only. A claim marked `removed` on a versioned pair still counts on the product row, as
  `data_object_slugs` has since AECI-711.

All three are row data. None orders anything on the server, and the rows stay unordered on the
wire. Until ruling R1 (AECI-1732), PLAN.md §7.8 orders every list of products and integrations A to
Z by name. The two term lists are chips, not such lists, and `display_order` is set by AECi seeds
only. A sort or filter on `agreement` would read an input only a Managed vendor can move, which
PLAN.md §7.7 calls placement. The fields ride nested relations of the product read, so the read is the same 16
statements in one batch (`runBatch`) for a product with 1 row or 58. The page's existing tags cover every
change: an attestation write purges both `product:{slug}` tags, and a partner's category edit purges
`product:{partnerSlug}`, which the page embeds for every partner (`CACHE_STRATEGY.md` §5).

⚠️ **Amended by AECI-1782 (2026-11-16): cards by default, the table as the alternative, and a
filter panel.** The lane split, the lane orders, the row identity rules, the heading count, the
reach line and the scope note are unchanged.

- **Cards are the default view, and the server always renders them.** Each row is one card in the
  server HTML, so a crawler sees every row. A Cards/Table toggle switches to the table above. The
  view is component state, not `?view=`, for the filter's own reason: the page is cached by URL.
- **One named list per lane** is the card view's version of one table per lane. A one-lane page
  renders one list named "Integrations". A Via page wraps each lane's list in its group card, and
  the list is named by that card's `<h3>`.
- **A card shows what a row shows,** plus the partner's categories, the data-object names and the
  agreement badge, unattributed. The badge is a label only.
- **The filters sit in one panel of their own** under the `<h2>` (ruling R5, AECI-1736): the name
  filter, direction chips and partner-category chips. They AND together, and the chips in one group
  OR together. They remove rows and never reorder. The status line reports any active filter. No
  control reads `agreement` (ruling R1), and there is no sort control (R5).
- **Data-object chips are not built yet.** The filter model already leaves out rows with no data
  object on record. The chips wait for an approved label and the sentence that says those rows are
  left out (AECI-1816).

#### 13.3a Direction is a meta line, not a column (AECI-853, 2026-09-10)

This subsection records a **reversal**. §13.3 originally required a Direction column and said
direction should lead the row "so the relationship reads at a glance". It no longer does. The
reason is layout arithmetic, and the numbers are recorded here so the trade is not re-litigated
from taste.

`DetailLayout` (`apps/web/src/app/layouts/detail-layout.ts`) docks the metadata sidebar in a
`2fr / 1fr` grid. The body column is `(content - 48px gap) * 2/3`, which is **608px** at a 1024px
viewport and **778px** at 1280px. A body-column table whose `min-width` exceeds that figure does
not wrap — it overflows its own `overflow-x-auto` wrapper and scrolls inside a narrow well. The
integrations table asked for `44rem` (704px), so only `xl` cleared it, and the page dropped to a
single column at any width below 1280px.

Measured intrinsic cell widths, worst-case realistic data ("Autodesk Construction Cloud" partner,
a "Marketplace app" badge, a long `mechanism_name`):

| column                       | width | composition                                                 |
| ---------------------------- | ----- | ----------------------------------------------------------- |
| Direction                    | 121px | 32 padding + 20 glyph + 8 gap + 61 label ("Outbound")       |
| Integrates with              | 261px | 32 padding + 32 logo + 12 gap + 185 name                    |
| Connection                   | 258px | 32 padding + widest of badge (118) / `mechanism_name` (226) |
| Details (the decorative `→`) | 46px  | 32 padding + 14 glyph                                       |

666px total, which is where the `44rem` floor came from. Only 61 of Direction's 121px was
information; the rest was padding and a decorative glyph.

Four dispositions were measured before choosing:

| variant                                       | table width | row height w/ `mechanism_name` | row height badge-only |
| --------------------------------------------- | ----------- | ------------------------------ | --------------------- |
| keep the column                               | 666px       | 67px                           | 57px                  |
| **meta line under the partner name (chosen)** | **545px**   | 67px                           | 63px                  |
| glyph inline, label `sr-only`                 | 577px       | 67px                           | 57px                  |
| glyph + label inline after the name           | 656px       | 67px                           | 57px                  |

The chosen fold is close to free vertically: a row carrying a `mechanism_name` is already two lines
tall, because the Connection cell stacks the badge over the name, so the meta line costs nothing
there and 6px on badge-only rows. 545px fits the 608px body column with 63px of slack, which is
what let the dock move from `xl` to **`lg`**.

Three rules that come with it:

- **The meta line opens with an `sr-only` "Direction:" prefix.** Removing the `<th>` removed the
  only thing that told a screen reader what "Outbound" was a property of. Without the prefix it
  reads as a bare word trailing the partner name. The mechanism half needs no prefix — it appears
  only below `md`, beside a direction that is already labelled.
- **The powered hub (§12.3) moved in lockstep.** §12.3 pins its partner rows to "the same
  breakpoint behaviour as `ProductIntegrationRow`". Folding one and not the other would show
  direction as a column in one section of a page and a sublabel in another.
- **`34rem` is a ceiling, not a preference.** Raising any body-column table's `min-width` back
  above **38rem** re-breaks the `lg` dock into a horizontal scroll. Check a new value against
  608px, not against the viewport.

Unchanged by all of this: the value is still the server-precomputed, claims-aware
`context_direction` (§3.2), so it still cannot contradict the pair page, and `–` still means
unknown (no claims and no stored direction).

> **Amended 2026-09-14 by AECI-919 — the row's trailing affordance is a chevron, not `→`.** Putting
> direction on the meta line above gave the row **two arrow glyphs**: a context-relative direction
> `→` in the first cell, and a decorative navigation `→` in the third. Same character, one row, two
> unrelated meanings — an artefact of folding the column, since before the fold the two arrows sat in
> different cells with a labelled `<th>` between them. The trailing cell is now a hand-inlined Lucide
> `chevron-right` (`aria-hidden`, `rtl:-scale-x-100`), which is the site's existing "there is more
> this way" mark and carries no direction vocabulary. None of the arithmetic above changes: the cell
> is `text-end` with a `size-4` glyph, the same box the character occupied. Binding rule: `DESIGN.md`
> §"Named Rules" → **The Arrow Rule**.

#### 13.3b "Built within {host}": extensions are not edges (AECI-710, 2026-09-23)

**What `extension_of` means.** An extension is a product built **inside** a host product: a Revit
add-in, a Dynamics 365 vertical, a NetSuite SuiteApp. It runs in the host's process or tenant, so
there is no boundary for data to cross. The review app's integrity rubric (`record-integrity-checks`
**I3** in `aec-integrations-review`, not this document's I3 prototype) therefore bars an integration
edge between an extension and its host. The relationship is stored as a row in `product_extensions`
(`DATABASE_SCHEMA.md` §6.5). Promote writes it from the payload's `extensionOf` list
(`REVIEW_APP_PROMOTE_API.md` §3) and replaces the product's host set on every push. A product
proposal accept also inserts rows, and a retraction deletes them (corrected 2026-12-03, §14.3).
Since Addendum D the table also holds `module` rows (§14.3).

**Where it renders.** Both directions, on the product detail page only:

- **On the extension's page: a "Built within" group in the metadata sidebar**, directly under
  Vendor. It holds one linked host card per host (logo plus name, linking `/products/{hostSlug}`),
  in the same card shape as the vendor card. It is metadata about what the product is, like its
  vendor, so it sits with the metadata. Omitted when the product has no host.
- **On the extension's page, the EMPTY Integrations state names the host in one sentence**, first
  inside the empty-state box: _"{product} runs inside {host}; see Built within."_ Several hosts
  join as prose ("Revit and Forma"). An extension usually has no integrations with its host, so
  without this the body shows a bare "Integrations (0)" while the one fact that explains it sits
  in the sidebar. The sentence names the host but never links it or counts it; the sidebar card
  stays the only link. It renders only on the empty branch: a section with rows needs no pointer.
  The existing "No integrations recorded yet" copy and its correction link follow it unchanged,
  except on a page that powers pairs, where the host sentence stands alone (AECI-2050, §12.3).
- **On the host's page: a "Products built within {product}" body section**, `id="extensions"`,
  placed after `#integrations` and before `#reviews`, with its own section-nav entry
  ("Products built within"). Ruled by Chris on 2026-12-04 (AECI-2382): the heading read
  "Extensions built within {product}" and the nav entry "Extensions" until then. The listed things
  are products, and "Extension" names the kind of link, so the kind keeps its name in this
  document, in code, in the API fields and on the help page. The `id` stays `extensions` so
  existing links keep working. The nav entry keeps "built within" so a product that is both a host
  and a platform never shows two "Products" entries (§14.10). It renders a grid of linked tiles (logo, name, vendor), one per extension, sorted
  by name through `textAsc`. One sentence under the heading says what the products are, in the
  reader's terms ("Add-ins and apps that run inside {product} rather than connecting to it"). One
  verb, _built within_, names the relation in both directions. Omitted when the product has no
  extensions.

**It is visually distinct from Integrations and never counted in it.**

- **A different element, not a lane.** It is never a third lane of §13.3's split, never a row in
  an integrations table, and never an `IntegrationGroupCard`. Tiles and a sidebar card, not table
  rows, so a reader cannot mistake it for the delivered tier (§13.1).
- **No count reaches the integration numbers.** `integration_count`, the `Integrations (N)`
  heading, the lane sub-counts, the hero `IntegrationStat`, the §13.7 reach line and the meta
  description are all untouched. **The §13.5 lockstep does not change**: no site in
  `LOCKSTEP_SITES` reads `product_extensions`, and this subsection adds none. The Extensions
  heading carries no `(N)`, so the page never shows two counts that look like the same kind.
- **No pair page.** An extension and its host get no `/products/{a}/integrations/{b}` link from
  this surface. There is no edge to describe.

**Contract.** `ProductDetail` gains two arrays of `ProductListItem`, both defaulted to `[]`:
`extension_of` (the hosts this product is built within) and `extensions` (the products built
within this one). They ride the existing `GET /api/products/:slug` fetch and the existing product
detail resolver, so there is no new request, route or chain fetch. `API_CONTRACTS.md` §5.1 carries
the shape.

**Cache.** Two halves, the same shape as `CACHE_STRATEGY.md` §3 rule 4:

- **(a) Embedded tags.** The resolver pushes `product:{slug}` for every host and every extension it
  renders (§3 rule 2). That already covers an edit to a rendered neighbour, and it covers a
  relation being **removed**, because the page that loses the tile still carries the tag.
- **(b) Promote emits the host.** A relation being **added** is the case (a) cannot reach: the
  host's cached page does not yet carry the new extension's tag. So a promote that writes a
  product also purges `product:{hostSlug}` for each host the product now names. The hook reads the
  post-commit host set; the ledger shape does not change.

**Data at build time (2026-09-23, read-only).** Production holds **13** `product_extensions` rows:
13 extensions across **7** hosts, each extension naming exactly one host. The largest host lists
three (Autodesk Revit, Microsoft Dynamics 365). The local seed held **0**, so AECI-710 added
`apps/api/seed/extension-fixtures.sql` to the `db:seed:local` chain: Dynamo for Revit (Autodesk)
and pyRevit (no vendor), both built within Revit. `db:setup:local` now renders both directions and
the host-naming empty state. One production extension, `extractus-by-smoothx` on Procore, **also** carries
an `integrations` edge to its host. That is an I3 violation upstream. This page renders both
facts as stored and does not hide either one.

### 13.4 Contract elements the split needs and does not have

Named here because each is a real gap in shipped code, and a build issue that discovers them
mid-flight will make a local decision about a cross-cutting contract.

1. **`ProductIntegrationItem` carries no connector, so the split is not implementable on today's
   payload.** `IntegrationListItemSchema` (`packages/shared/src/api/integrations.ts`) carries
   `mechanism_kind` / `mechanism_name` / `direction` / `source` / `target` and **no `powered_by`**;
   only `IntegrationDetailSchema` and the pair-page read have it. On product detail the FK is
   expressed _implicitly_ — by an edge appearing in `integrations_as_connector`, which is the
   **connector's** own page, not the endpoint's. **Contract:** add
   `powered_by_product: ProductLink | null` to **`ProductIntegrationItemSchema`** — the
   product-detail embed — and **not** to the bare list item, which the home rail did not need
   (nor `/api/integrations`, retired by AECI-2394). Hydration: add `poweredByProduct: { columns: productLinkColumns }` to
   `productDetailIntegrationConfig.with` (`apps/api/src/lib/drizzle-helpers.ts`), which today reuses
   `integrationListConfig` and omits it. `API_CONTRACTS.md` moves in the same PR. Still no
   migration — the column and its partial index have existed since `0000_init`.

   ✅ **Shipped by AECI-713 (2026-09-02) — and AECI-721 had already discharged
   the harder half.** PR-A added `via: ProductLink | null` to
   `IntegrationListItemSchema`, so the product-detail embed already named the
   connector for every row that MIGRATED. What this issue added is the field for
   the rows that did **not**: `powered_by_product` on
   `ProductIntegrationItemSchema`, hydrated by `poweredByProduct` on
   `productDetailIntegrationConfig`, exactly as written above.

   It was built rather than declared redundant for two reasons, and both are
   about rows this addendum already knew would stay in `integrations`.
   **Convention A** (§13.2(a)) is 60 production rows whose `powered_by` equals one
   of their own endpoints; the router must SEE that FK to keep them in the direct
   lane and to withhold the §13.4(3) cache tag from a connector the page never
   names. And **an un-migrated database can still exist**: the
   claim here originally read "preview and staging D1 are not migrated by CI",
   which was wrong about staging — staging has been CI-migrated since AECI-256
   (`docs/CICD_PLAN.md` §3.2) — and was wrong about preview too, which
   `deploy.yml`'s `migrate-preview` job owned from AECI-828 until the preview
   tier was retired on 2026-10-10 (AECI-1268; `docs/migrations.md` §0). The _shape_ of the failure is what to keep: on any
   tier where `0026`/`0027` have not landed, the evidenced table is empty while
   the powered edges sit in `integrations`, so without the field every connector
   edge there misfiles as direct — the failure §13.2's last paragraph names
   AECI-706 as the guard against.

   **A second, unnamed gap closed with it.** AECI-721 unioned the evidenced tier
   into `integrations_as_connector` — the CONNECTOR's page — but not into
   `integrations_as_source` / `integrations_as_target`, the endpoint's.
   `productDetailConfig` read `evidencedPairsAsConnector` and nothing from
   `evidencedPairsAsA` / `evidencedPairsAsB`, though both relations existed. Every
   migrated edge had therefore disappeared from both endpoints' Integrations
   tables while `integration_count` kept counting it — a §13.5 invariant break
   ("regardless of which table holds them") that no count site could catch,
   because the count sites were all correct. AECI-713 loads both relations and
   files each row by its ORIENTED source, not by which column matched.

   The claims join needed one schema fix to work at all: `claimsRelations` had no
   inverse for `connectorEvidencedPairsRelations.claims`, so Drizzle threw
   _"not enough information to infer relation"_ the first time a read config asked
   for it — which nothing did until the endpoint read hydrated claims on an
   evidenced pair. A `relations()` addition, no DDL.

2. **Self-exclusion — a latent double-render that AECI-706 is about to switch on.** This amends
   §12.2 / §12.3. `poweredIntegrations` (`apps/api/src/db/schema.ts`) is a plain `many(...)` with
   **no `where`**: it selects on `powered_by_product_id` alone. A Convention-A edge (§13.2a) has the
   connector as **both** an endpoint and the `powered_by` target, so on that connector's page it
   lands in `sourceIntegrations`/`targetIntegrations` **and** in `poweredIntegrations` — rendering
   **twice**, once in `#integrations` and once in `#powered-integrations`. Production is blind to
   this today only because `powered_by` is un-backfilled (§12.6, since remeasured by AECI-706). **AECI-706 turns it
   on**, and 706 lands _before_ AECI-721 removes the class — Aquifer's 43 and Kroo's 44 duplicate on
   the day the backfill ships. **Rule: the powered section excludes edges where the page product is
   also an endpoint.** Those edges belong to the endpoint lane, where §13.2(a) already keeps them
   direct. Stated in the spec rather than in a build issue because it governs a surface that is
   already live.

   ✅ **Shipped by AECI-707 (2026-08-31), in the WEB layer.** `groupPoweredIntegrations` takes the
   page slug as a **required** second argument and drops self-referencing edges before the pair
   collapse (`apps/web/src/app/products/powered-hub-grouping.ts`); required rather than optional so
   the rule cannot be dropped by a future caller. **The payload is deliberately untouched** — no
   `where` was added to the Drizzle relation, and `ProductDetail.integrations_as_connector` keeps its
   §12.2 contract — because §13.6's hero count reads the raw list: a Convention-A connector reaches
   43 products while sitting in the middle of 0 renderable pairs, and both numbers are true of the
   same edges. Filtering server-side would collapse them into one and lose the useful one. Two
   consequences this addendum promised and kept: `API_CONTRACTS.md` / `DATABASE_SCHEMA.md` are
   unchanged (§13.8), and §12.4's cache-tag walk still sees every powered edge. Applying it also
   forced a third branch into §12.3's render condition — see the amendment there.

3. **Cache-tag composition — the connector becomes a rendered entity on the endpoint's page.**
   `product-detail.resolver.ts` pushes `integration:{id}` plus the partner's `product:{slug}` for
   endpoint edges. A linked "Via {connector}" heading renders the connector, so it must push
   `product:{connectorSlug}` too — otherwise editing a connector leaves every endpoint page naming
   it stale until TTL. This is `CACHE_STRATEGY.md` §3's embedded-entity rule applied, not a new
   rule, and it is §12.4's first bullet pointing the other way.

   ✅ **Shipped by AECI-713 (2026-09-02)**, and the tag is derived from the
   ROUTING decision rather than from the raw FK. A Convention-A edge carries a
   `powered_by` and renders no heading, so tagging on the field would tag an
   entity the page never mentions — every Aquifer edit purging 31 pages that do
   not name it. `pushConnector` calls the same `routeIntegrationLane` the render
   does; one rule, one place. `CACHE_STRATEGY.md` needed no edit, as §13.8
   predicted.

4. **No promote-deriver change is needed.** `promote-cache-tags.ts` already emits
   `product:{poweredBySlug}` (§12.4), which covers the reverse purge.

### 13.5 Count invariants

> **Liveness includes the endpoint veto (AECI-2042, 2026-11-24).** Both tables carry `vetoed_at`.
> A row an endpoint vendor vetoed is not live, exactly as a retired row is not: every count, id
> set and public read below that drops a retired row drops a vetoed one, through the same
> predicates (`liveIntegrationOn` / `liveEvidencedPairOn`, `liveIntegrationSql` /
> `liveEvidencedPairSql`). `vetoed-public-reads.spec.ts` covers the readers.
> `STAGE_2_VENDOR_PORTAL_SPEC.md` §11e.2.

- **The section count** is §13.3's: rows rendered across both lanes, delivered tier only.
- **`integration_count` semantics do not change — and that is a requirement, not an observation.**
  It is endpoint-only and entirely unfiltered (`apps/api/src/lib/recompute-counts.ts`: "integrations
  where the product is source OR target"), so a delivered-via-connector edge **already counts for
  its two endpoints today** and must keep counting after the split and after the migration. Stated
  as the invariant that survives both: **`integration_count` counts delivered edges regardless of
  which table holds them.**
- **§12.5 is resolved: option B**, counting powered edges toward the **connector's own** count, is
  adopted — **and scheduled into the AECI-721 migration** rather than shipped before it, so the
  numbers move once and the Algolia products reindex happens once, which is exactly what §12.5's
  recommendation asked for. Post-migration the expression becomes AECI-713's recorded rule:
  headline = direct + evidenced-connector.
  - **Shipped 2026-08-31.** The expression is `count(integrations WHERE src=p OR tgt=p) +
count(evidenced_pairs WHERE a=p OR b=p OR connector=p)`; the third disjunct IS option B. The
    `affectedProducts` comment in `apps/api/src/routes/promote.ts` no longer cites it as open, and
    the connector joins `affectedProducts` on the routing branch, where the row it counts is
    written. Prod effect: Agave ERP Sync 0 → 12, ClearSync 0 → 2, Be.Smart 0 → 1, NetSuite
    Connector 1 → 3, AnyWare 1 → 3. Endpoint counts are unchanged by construction.
  - **The home "most integrated product" stat excludes connectors (AECI-1087, 2026-11-09).**
    Option B makes a connector's count its reach, so `home.most_integrated_product` skips
    `product_role = 'connector'` rows. `hybrid` stays eligible, as in §13.6. The count itself
    does not change. AECI-636 retired the count-based search sorts, so this stat was the last
    surface that picked a product by raw count.
  - **Evidenced only, never derived.** Only the delivered tier reaches a count. MindCloud's
    catalogue alone is ~3,411 stubs, and the `integration_count` facet buckets
    (`0 / 1–10 / 11–50 / 51+`) were calibrated against a catalogue topping out near 52 — letting
    derived pairs into the count would not so much shift the numbers as destroy the scale.
- **Correction to this addendum's originating issue: §12.5-B _is_ a ranking change.** AECI-708
  cross-referenced `SEARCH_RANKING.md` as "no ranking change". That is true of Addendum C in
  isolation — §4's `MECHANISM_RANK` / `mechanism_rank` are untouched here — and **false of option
  B**, which lifts connectors up `desc(integration_count)` on **both** the products and vendors
  indices, in a numeric facet and in two sort replicas. The `SEARCH_RANKING.md` edit belongs to
  AECI-721, alongside AECI-698's enum revision. Ranking stays purely algorithmic throughout — this
  is a change in a signal's inputs, never in who can buy position.
  _(AECI-636 PR-B, 2026-09-22: the ranking half no longer holds. `desc(integration_count)` left both indices' custom ranking, replaced by `listing_tier`, and both "Most integrations" sort replicas were retired. The count still feeds the numeric facet. See `SEARCH_RANKING.md` §3 and §5a.)_
  - **Landed 2026-08-31, with one clause of this bullet overturned by the data.** `iPaaS` does NOT
    leave §4's rank table. AECI-721 adds `integrator` (tied with the `partner` it replaces, so the
    upstream re-key is rank-neutral) and pins connector-evidenced pairs to a fixed rank of **4**
    rather than letting a structurally-absent kind fall through to the unknown-kind `0`. Removing
    `iPaaS` is deferred: 53 production edges (2026-08-31; 57 as of 2026-09-07 — see
    `SEARCH_RANKING.md` §4.3) are `iPaaS` with a NULL `powered_by` because their
    connector is unpromoted and AECI-700 parked Zapier and Workato (reversed 2026-09-23 by
    AECI-1064), they cannot migrate
    (`connector_product_id` is NOT NULL), and they are 53 of the 132 edges `isConnectorPoweredEdge`
    gates — so nulling their kind would silently re-open AECI-705's attestation prompts on every
    one. `SEARCH_RANKING.md` §4.1–§4.3 records all three decisions.
  - **AECI-735 (2026-09-02) turned that deferral into a permanent retention.** `iPaaS` never
    leaves the vocabulary — see §13.2's Phase 2 correction for the three predicates that key off
    it. `partner` remains the one open retirement, re-gated from AECI-698 (which revised the
    vocabulary) onto **AECI-712** (which re-keys the rows, and has not run). The same issue added
    the lockstep tests holding the vocabulary's **six** spellings together — the three TS lists in
    `@aeci/shared`, `VALID_MECHANISM_KINDS`, `MECHANISM_ORDER`, and the database CHECK — because two of
    the six degrade silently on drift.
- **The lockstep set is 26 expressions plus four deliberate exclusions** (AECI-1010, 2026-09-22).
  It was ten, then sixteen: AECI-721 PR-A found four more while implementing, and AECI-789 found
  two after they had already gone wrong in production. AECI-1010's read-path inventory then found
  that the sixteen numbered items resolve to more independent expressions than sixteen, and that
  ten more outside the list express the same rule. **The authoritative list is now code, not this
  prose**: `LOCKSTEP_SITES` in `apps/api/src/lib/count-lockstep.spec.ts`, asserted (see the
  AECI-1010 bullet below). The numbering here is kept as history, and the spec reuses it.
  Migrating powered edges out of `integrations` without moving every one of them silently drops the
  edges and re-ranks the catalog as a side effect of a data migration. Enumerated so it cannot be
  half-done. The rule each site expresses, post-AECI-721:

  ```
  product: count(integrations WHERE (src=p OR tgt=p) AND retired_at IS NULL)
         + count(evidenced_pairs WHERE (a=p OR b=p OR connector=p)
                 AND retired_at IS NULL)                            ← §12.5 option B
  vendor:  count(integrations WHERE (src IN P(v) OR tgt IN P(v)) AND retired_at IS NULL)
         + count(evidenced_pairs WHERE (a IN P(v) OR b IN P(v) OR connector IN P(v))
                 AND retired_at IS NULL)                            ← reach (AECI-1897)
         P(v) = the vendor's visible products (product_vendors)
  owner:   count(integrations WHERE built_by=v AND retired_at IS NULL)
         + count(evidenced_pairs WHERE built_by=v AND retired_at IS NULL)  ← 14b only
  total:   count(integrations WHERE retired_at IS NULL)
         + count(evidenced_pairs WHERE retired_at IS NULL)
  ```

  **Ruling 2026-11-23 (Chris): the public vendor count is reach, not built-by (AECI-1897).**
  Autodesk showed 48 integrations while its Autodesk Forma row alone showed 54. Both numbers
  were right, but they counted different things. The vendor figure counted the edges Autodesk
  built. The product figure counted every edge touching the product. Readers come to learn what
  connects to a vendor's tools, so the public vendor figure now counts the distinct live
  delivered edges that touch any of the vendor's visible products. The label stays
  "Integrations". An edge between two of the vendor's own products counts once. So the vendor
  figure is at least every product row's figure on its page, and at most their sum. The
  connector disjunct matches the product rule, so a connector vendor's count is its reach. One
  builder holds the rule, `vendorReachCountSql` in `apps/api/src/lib/live-integration.ts`, used
  by sites 6a and 14a. Site 6b, the datatool reindex, carried the same text as raw SQL until the datatool was deleted (AECI-2637). `ops:algolia-full-reindex` now runs the shared builders. **The
  owner rule (14b) is unchanged.** `vendor-owned-integrations.ts` still counts by
  `built_by_vendor_id`, because ownership is built-by by definition (`STAGE_2_SPEC.md` §8.10).
  The lockstep spec holds the two as separate rules.

  The `retired_at IS NULL` terms on the `integrations` arm are AECI-1010's. The evidenced arm
  took them in AECI-1091, when the owner and AECi gained a retire on `connector_evidenced_pairs`
  (see the AECI-1010 bullet below, rule 2).
  1. `apps/api/src/lib/recompute-counts.ts` — `computeExpected`, the canonical definition.
  2. and 3. **the same rule as raw SQL, twice**, in `apps/api/scripts/reconcile-product-counts.ts`
     (`DRIFT_QUERY` and `RECOMPUTE_SQL`). Miss these and the daily `reconcile-counts.yml` cron
     reports 100% drift every morning and `--fix` silently reverts the new rule.
  3. `apps/datatool/src/prune-integrations.ts` — the prune-path repair copy. Deleted with the datatool (AECI-2637). `ops:prune-integrations` recomputes with `integrationCountRecomputeStmts` from `recompute-counts.ts`.
  4. `apps/api/src/lib/algolia-transforms.ts` — the product record (reads the denormalized column).
  5. **The Algolia _vendor_ count is a different rule** — a correlated subquery, not a read of
     the product column (`algolia-transforms.ts` and, independently,
     `apps/datatool/src/algolia-reindex.ts`). It was keyed on `built_by_vendor_id` until
     AECI-1897 made it the vendor's reach (the ruling above). It is not downstream of the
     product column, so it drops every migrated edge on its own and connector vendors' counts
     collapse. Named nowhere before this addendum.
  6. `apps/datatool/src/algolia-reindex.ts` — datatool's independent copy of the _product_ rule. Deleted with the datatool (AECI-2637).
  7. Four expressions in `apps/api/src/lib/home-stats.ts`: the total, the added-in-30-days figure,
     most-active-category, and the recent-integrations rail.
  8. `apps/api/src/lib/admin-catalog.ts` — `integrations_total` / `_with_claims` /
     `_without_claims` on the operator console. Named nowhere before this addendum.
  9. **`apps/api/src/lib/metrics-snapshot.ts` — `catalog.integrations_total`**, written daily into
     `metrics_daily` by cron (AECI-581). This one is a **time series**: an unadjusted migration
     writes a permanent, unexplained step-change into recorded history, and it is the only site on
     this list where the damage cannot be repaired after the fact.

     **Resolved: no backfill is needed, and that is the point of doing it this way.** Summing both
     tables makes the series _continuous across the migration_ — the migration moves rows between
     two tables that are already added together and creates none, so there is no step to annotate
     and no recorded history to rewrite. That is how AECI-721 discharges this item's "backfill or
     annotate deliberately"; the alternative, editing `metrics_daily` after the fact, would have
     been the less honest of the two. Recorded in `DATABASE_SCHEMA.md` §9.3.

  **Four further sites, found during AECI-721 PR-A and unnamed above** — the enumeration was
  written from the `integration_count` name, and these express the rule without using it:
  11. `apps/api/src/routes/admin-overview.ts` — a **module-local `catalogTotals`** that shadows the
      exported one in `admin-catalog.ts`. Two independent implementations of the same operator
      number; if only one moved, the overview and the catalog screen would disagree with each other,
      which is worse than either being wrong alone.
  12. `apps/api/src/lib/admin-catalog.ts` — the **exported `catalogTotals`**, keyed `integrations`
      rather than `integrations_total`. That naming is exactly why item 9 missed it.
  13. `apps/api/src/lib/algolia-drift-deps.ts` — the Algolia↔database drift guard's integration count.
      **The one with teeth**: a live alarm surface, so it must ship in the ADDITIVE PR, not with the
      migration — otherwise it reports drift for the whole window between the migration and the
      reindex, drift that is an artifact of its own single-table definition. Its membership rule
      must stay byte-for-byte the rule `algolia-sync.ts` applies, because any divergence between
      those two _is_ the alarm.
  14. Three more copies of the **vendor `built_by_vendor_id` rule outside Algolia** —
      `apps/api/src/lib/drizzle-helpers.ts` (`vendorListConfig`, feeding the public vendor list —
      the ADMIN list dropped its Integrations column on 2026-09-03 and no longer selects this
      extra, which is why the lockstep is asserted on the config rather than on a reader) and
      `apps/api/src/routes/admin-vendors.ts` (vendor detail). Item 6 names only the two
      Algolia copies; there are five, and connector vendors' counts collapse on all five.
      _(AECI-1897, 2026-11-23: the public copy in `vendorListConfig` is now the reach rule,
      with the two Algolia copies. The admin vendor detail and the `/admin/claims` owner test
      read `vendor-owned-integrations.ts` (14b), which keeps the built-by rule.)_

  **Two further sites, found by AECI-789 — and these two have DELETE authority.** Items 1-14 are
  counts and reads: getting one wrong produces a wrong number. These two express the identical
  membership rule as an id **SET**, and `sweepAlgoliaOrphans` removes every object in the
  `integrations` index whose id is absent from the set. An omission here is not a wrong number, it
  is a deleted record. Both were still single-table after AECI-721 shipped, because item 13 (the
  count) lived in `lib/` and the set lived elsewhere — which is why they now share a file.
  15. `apps/api/src/lib/algolia-drift-deps.ts` — **`drizzlePromotedIds`**, the 09:00 orphan sweep's
      injected `PromotedIdProvider`. It ran with `apply: true`, so for the whole window between
      AECI-721 and AECI-789 any environment whose `<env>_integrations` index held connector-evidenced
      pairs would have lost them at 09:00 — permanently, because the watermark-windowed 08:00 sync
      never re-adds a row whose `updated_at` an Algolia delete did not touch. The gauge would have
      read `+19` every day until an operator rebuilt the index. It was a private function in
      `apps/api/src/scheduled.ts`; AECI-789 moved it
      beside item 13 so the count and the set cannot be edited apart.
  16. `apps/api/scripts/reconcile-algolia-drift.ts` — **`INTEGRATION_IDS_SQL`**, the same set as raw
      SQL for the operator CLI, whose `--apply` deletes against a deployed index. Unlike the raw-SQL
      twins at items 2 and 3, this one is **executed** by the lockstep spec rather than trusted to a
      comment.

  Plus two things that are not `integration_count` but move with it: the rendered section heading
  (computed from the payload, not the stored column — §13.3), and the Algolia settings themselves —
  custom ranking on both indices, the numeric facet, both sort replicas
  (`packages/shared/src/algolia.ts`, `docs/SEARCH_RANKING.md` §5a). _(AECI-636 PR-B, 2026-09-22:
  only the numeric facet still moves with the count. The custom ranking no longer names
  `integration_count`, and both "Most integrations" replicas were retired.)_

  **The lockstep is regression-tested, not just enumerated.** `apps/api/src/lib/count-lockstep.spec.ts`
  seeds `connector_evidenced_pairs` and leaves `integrations` untouched, then asserts each
  expression returns direct + evidenced. Sites 15 and 16 are covered as **site E** (the Drizzle set)
  and **site F** (the raw SQL, run against the test D1), and site E is asserted in both directions:
  a promoted pair is IN the set, and a pair with an unpromoted endpoint is OUT of it. The second
  half is what pins the set to `algolia-sync`'s delete arm rather than letting it drift into a
  harmless superset. That shape is deliberate: `stage-2` is not the production
  line, so the two AECI-721 PRs reach prod D1 **together** at the `stage-2` → `main` promote, and at
  that boundary count-neutrality stops being a deployment-order property and becomes a code
  property. The spec is the artifact that survives the promote.

- **A retired integration counts nowhere and is in no id set (AECI-1010, 2026-09-22).** The owner
  of a claimed integration can retire it (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.6). Retire is not
  retract (ADR 0030): nothing is deleted, claims and attestations are kept, and a restore is
  lossless. What changes is `integrations.retired_at`, and **every lockstep site filters on
  `retired_at IS NULL` through one shared predicate**: `liveIntegrationWhere` /
  `liveIntegrationOn()` in `apps/api/src/lib/live-integration.ts` for Drizzle, and
  `liveIntegrationSql(alias)` in `@aeci/shared/live-integration` for raw SQL (the
  catalog agent and the operator scripts). `scripts/ops/**` is plain `.mjs` and carries the literal.
  Three rules, each with a failure behind it:
  1. **`IS NULL`, never `= NULL`.** `eq(col, null)` binds a NULL and is never true. On the sweep's
     id set that empties the set, every record looks orphaned, and the 50-delete cap then refuses
     every pass, so retired records are never swept either.
  2. **Both arms (AECI-1091, 2026-09-23).** The owner of an evidenced pair, and AECi, can retire
     it since AECI-1091 (the AECI-1040 carve-out and ruling D, `STAGE_2_VENDOR_PORTAL_SPEC.md`
     §4.6). So every evidenced arm filters `retired_at` too, through its own names for the same
     predicate: `liveEvidencedPairWhere` / `liveEvidencedPairOn()` for Drizzle and
     `liveEvidencedPairSql(alias)` / `liveEvidencedPairSqlIf` for raw SQL, and a filter named
     `evidencedLiveFilter` in `.mjs`. Separate names so the lockstep spec can prove each site
     carries BOTH arms rather than one. Tools that probe the DDL probe the pair table on its own,
     because migration `0049` reaches a tier at a different promote than `0044`. (Until
     AECI-1091 this rule was "the `integrations` arm only", because no route could retire a
     pair.)
  3. **Never key membership on `claimed_at` or `origin`.** Only `retired_at` removes a row. A
     predicate that drops a small live subset sits under the sweep's cap and deletes it for good.

  **The Algolia sync's delete arm is the primary remover** of a retired record, and it is the exact
  complement of the upsert arm: `either endpoint unpromoted OR retired`. The 09:00 orphan sweep is
  the backstop, and it refuses a pass above 50 deletes, so a bulk retire left to the sweep would stay
  searchable. The retire route also re-indexes the integration, both products, the owner vendor
  and every vendor of an endpoint or connector by id after commit, because the vendor record's
  count has no other refresh path. Since AECI-1897 that count is reach, so an edge moves the
  count of every vendor whose product it touches.

  **Tools that query a deployed database probe the column first.** The datatool prune and
  reindex (deleted by AECI-2637), the retraction consumer and both reconcile CLIs read the `integrations` DDL and use
  `liveIntegrationSqlIf` (`@aeci/shared/live-integration`), which degrades to `1 = 1` on a tier
  without migration `0044`. `reconcile-product-counts.ts` runs daily against production, so an
  unprobed filter would fail it every morning between the merge and the next prod promote.
  *(Draft, AECI-2636, pending the go ruling AECI-2600: on Postgres every tier starts from one
  baseline migration with every column, so `reconcile-product-counts.ts` and `ops:retract-product`
  no longer probe. They pass the migrated column set.)*

  **The asserted list** (`LOCKSTEP_SITES`). **Both arms at every site (AECI-1091).** Each entry
  names the arms it reads (`arms`), and every counting site reads both except X3 (below).
  `executed` = run against the test database seeded with a live and a retired row in EACH table
  between the same promoted endpoints (`i1`/`r1` in `integrations`, `e1`/`er1` in
  `connector_evidenced_pairs`), so every two-arm site must answer exactly `i1 + e1`: an
  unfiltered arm reads 3, a lost evidenced arm reads 1. The completeness case fails if an
  executed site has an arm no case proves. `scan` = cannot run in the api suite, so a source scan
  requires each arm's own predicate within 60 lines of the named marker (the evidenced arm by its
  own names, so one predicate cannot stand in for both), except at X5, X6 and X7, where the SQL
  template is scanned one `FROM` at a time and every subquery over either table must carry its
  own arm's filter (the AECI-1091 review showed a window could be satisfied by one branch while a
  sibling had none); `excluded` = deliberately unfiltered,
  with its reason recorded. Only X8 is scanned for the predicates' ABSENCE, on both arms, because
  it is the one exclusion where adding a filter would break something (a vendor delete would
  proceed into a foreign-key failure). The other two are held by their reasons alone. Delete
  authority on three. Sites 4, 6b, 7 and X2 were the datatool's copies and left the list with it (2026-12-23, AECI-2637; AECI-2639, draft for the Postgres flip pending AECI-2600):

  | Id    | Site                                                                                                                               | Proof                                                   |
  | ----- | ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
  | 1     | `recompute-counts.ts` `computeExpected`                                                                                            | executed                                                |
  | 2, 3  | `scripts/reconcile-product-counts.ts` `DRIFT_QUERY`, `RECOMPUTE_SQL`                                                               | executed                                                |
  | 5     | `algolia-transforms.ts` product record                                                                                             | excluded: reads the stored column                       |
  | 6a    | `algolia-transforms.ts` `algoliaVendorConfig`                                                                                      | executed                                                |
  | 8a-8c | `home-stats.ts` total, 30-day window, most-active category (8d, the recent rail, was removed by AECI-1238)                        | executed                                                |
  | 9     | `admin-catalog.ts` `claimCoverage` (numerator restricted to live anchors too)                                                      | executed                                                |
  | 10    | `metrics-snapshot.ts` `catalog.integrations_total`                                                                                 | scan                                                    |
  | 11    | `admin-overview.ts` module-local `catalogTotals`                                                                                   | scan                                                    |
  | 12    | `admin-catalog.ts` exported `catalogTotals`                                                                                        | executed                                                |
  | 13    | `algolia-drift-deps.ts` `drizzleDriftCounter`                                                                                      | executed                                                |
  | 14a   | `drizzle-helpers.ts` `vendorListConfig`                                                                                            | executed                                                |
  | 14b   | `vendor-owned-integrations.ts` `selectOwnedIntegrationGroups` (vendor detail and, since AECI-1041, the `/admin/claims` owner test) | executed                                                |
  | 15    | `algolia-drift-deps.ts` `drizzlePromotedIds` (**deletes**)                                                                         | executed                                                |
  | 16    | `scripts/reconcile-algolia-drift.ts` `INTEGRATION_IDS_SQL` (**deletes**)                                                           | executed                                                |
  | X1    | `algolia-sync.ts` `buildIntegrationRequests` upsert and delete arms (**deletes**)                                                  | executed                                                |
  | X3    | `packages/shared/src/taxonomy-counts.ts` `termIntegrationCountSql` (stored taxonomy term counts since AECI-2257; `integrations` arm only, the gap below) | executed                                                |
  | X4    | `admin-analytics.ts` `CATALOG_NET_SOURCE` net series (both tables since AECI-1074)                                                 | executed                                                |
  | X5    | `scripts/ops/2026-09-retraction-consumer/derived-repair.mjs` recount (in each delete batch since AECI-2224)                        | scan                                                    |
  | X6    | `apps/agent/src/tools/count-integrations.ts` `COUNT_SQL`                                                                           | scan                                                    |
  | X7    | `apps/agent/src/lib/corpus.ts` `EDGES_SQL`                                                                                         | scan                                                    |
  | X8    | `retract-vendor.ts` footprint                                                                                                      | excluded: a foreign-key blocker must count retired rows |
  | X9    | the three spent 2026-09 one-off `retract.mjs` scripts                                                                              | excluded: never re-run                                  |

  The same predicate also filters the public reads that are not counts: the sitemap (and, until
  AECI-2394 retired it, the integrations list), the pair page and its timeline, `resolveMovedPair`, the product page's three
  integration relations, `readPairCounterpartSlugs`, and the §7 detector sweep
  (`apps/api/src/routes/retired-public-reads.spec.ts` runs each against a retired row). It deliberately does
  **not** filter `GET /api/integrations/:id`, which only the legacy `/integrations/:id` 301 reads
  (ruled 2026-09-22). For a retired row that route answers the two endpoint slugs and nothing
  else (`RetiredIntegrationDetailSchema`): the redirect keeps working, and the pair page it lands on falls to its
  existing `noindex` branch when no live mechanism is left. Two pre-existing gaps surfaced: X3 and
  X4 read `integrations` alone, so evidenced pairs never counted toward a taxonomy term or the net
  additions series. **AECI-1074 closed X4** (2026-09-22): the net series now reads both tables,
  each bucketed by its own `created_at`, and the X4 case executes it against the card. X3 is
  unchanged.

  **The evidenced arm of the public reads (AECI-1091).** The same reads filter a retired
  evidenced pair through `liveEvidencedPairWhere`: the sitemap (and, until AECI-2394 retired it, the
  integrations list), the pair page and its timeline, the product page's evidenced relations as endpoint
  (`evidencedPairsAsA`/`AsB`) and as connector (`evidencedPairsAsConnector`),
  `readPairCounterpartSlugs`, `resolveMovedPair`, the vendor portal's Connectors section
  (AECI-1013, which reads the product-detail config) and the admin connector screens (the
  per-catalogue `evidenced_pairs` tally and the evidenced lane). The §7 detector sweep reads no
  pair at all. `apps/api/src/routes/retired-evidenced-public-reads.spec.ts` runs each against a
  retired pair beside a live one.

- **An integration that touches a hidden product is not live (AECI-1238, 2026-11-09, ADR 0052).**
  AECi can hide a company or product from the public site (`STAGE_2_VENDOR_PORTAL_SPEC.md`
  §11d.6). A company hide sets `products.hidden_at` on every joined product, so the predicate
  tests products only. **Liveness now includes endpoint visibility.** `liveIntegrationOn()` adds
  `NOT EXISTS` a hidden product among `source_product_id`, `target_product_id` and
  `powered_by_product_id`. `liveEvidencedPairOn()` adds the same over `product_a_id`,
  `product_b_id` and `connector_product_id`. The raw-SQL twins in `@aeci/shared/live-integration`
  carry the same clause. So every lockstep site, `integrationCountSql`, the pair page and its
  timeline, the sitemap pair rows and the Algolia integration arm drop the row at once, with no
  per-site change. A hidden endpoint's pair page answers 404, and so does the legacy
  `GET /api/integrations/:id`. Three rules come with it:
  1. **A retire guard is not a liveness test.** A write that asks only "has this been retired?"
     uses `notRetiredIntegrationOn()` (`notRetiredIntegrationSql` in raw SQL). The portal keeps
     working while a listing is hidden, so the owner can still edit or retire the row.
  2. **The subquery uses its own raw alias.** Drizzle re-aliases every Column inside a relation
     `where`, including a `products` column in a subquery. `noHiddenEndpointOn()` in
     `apps/api/src/lib/listing-visibility.ts` names `products` under a raw alias and interpolates
     only the outer row's columns. Since AECI-2395 the subquery reads `products` through
     `INDEXED BY products_hidden_idx`, so a visible endpoint costs no primary-key seek
     (`DATABASE_SCHEMA.md` §4.2).
  3. **Probed tools take a third flag.** `liveIntegrationSqlIf(alias, hasRetiredColumn,
     hasHiddenColumn)` and `liveEvidencedPairSqlIf` require `hasHiddenColumn`, which probes
     `products.hidden_at` (migration `0113`). A tier without it degrades that clause to `1 = 1`.
     The flag is required so a tool cannot forget the probe.

  The counterpart's `integration_count` drops in the hide's own batch, which recomputes every
  counterpart and connector. A restore recomputes them back.

- **Reachable never counts** — not in the heading, not in `integration_count`, not in a facet, not
  in the home stats. Publishing the tail buries the products with real integrations underneath it.

#### 13.12 What AECI-724 landed (2026-09-23)

The lane's first **writer** of mapping content on the AECi side. §13.11 closed with "authoring
lands at AECI-724 time"; this is that authoring, plus the connector seat it was for.

**Two routes, one module.** `PATCH /api/admin/connector-stub-mappings/:id` (behind
`requireAdmin()`) and `PATCH /api/vendor/connector-stub-mappings/:id` (behind `requireVendor()` and
`rateLimit('write')`) both compose `apps/api/src/lib/connector-mapping-edit.ts`. They differ only in
authorization, in what `decided_by` says, and in the echo: the seat's route answers in the vendor
mapping shape, without the curation `notes` (AECI-1127). Contracts in `API_CONTRACTS.md` §6.10 and
§6.14.

**The columns chosen: the product pointer and the depth.** `product_id` + `status` move together
under §9a.4's two-column invariant. `confidence` and `evidence_url` are the depth of the assertion.
`decided_by`, `decided_at` and `checked_at` are stamped. `notes`, `stub_id` and `catalog_id` are
not writable. `DATABASE_SCHEMA.md` §9a.4 has the table.

**`decided_by` widened, and that is the publication consequence.** Before, only the review app
wrote it. Now an admin edit writes `aeci-operator` and a seat edit writes `vendor:{vendor slug}`.
Both clear the provenance gate, so an edited `mapped` row reaches §13.7's reach line. The edit
therefore purges, with AECI-892's tag shape: `product:{slug}` for the product losing the row, the
product gaining it, and the connector. It purges only when the row was or becomes publishable,
because nothing public reads a row that is neither. AECI-892's bounded gap (partners that lost a
reach are not purged) applies unchanged.

**The gate is the exact complement of AECI-720's promote refusal**, and that is the whole
no-clobber argument:

| Catalogue `managed_by` | Promote page                     | Mapping edit                     |
| ---------------------- | -------------------------------- | -------------------------------- |
| `review`               | writes                           | **409 `CATALOG_REVIEW_MANAGED`** |
| `vendor`               | **409 `CATALOG_VENDOR_MANAGED`** | writes                           |

So the sync needs no skip guard, and AECI-731's "every row `unchanged`" criterion stays reachable
on every catalogue. `lib/connector-mapping-lanes.spec.ts` drives the planner and the edit over one
database in both states to pin the pair. The edit's gate is also re-checked **inside** its batch
by a `json()` sentinel (the `contestStillOpenSentinel` pattern), so a lane reclaimed between the
read and the write rolls the batch back with its audit row.

**The promote side's race is closed too (AECI-1084, 2026-09-24).** The promote side used to read
`managed_by` only when it planned a page. A page planned while a catalogue was `review` and
committed after an operator flipped it to `vendor` could overwrite a seat's edit. Now every page
that writes carries `catalogNotVendorManagedSentinel` (`lib/promote-connector-catalog.ts`) as
the first planner statement. It aborts the batch if the catalogue is `vendor`-managed at commit
time. The `promote_jobs` ledger insert stays statement 0, so the ADR 0021 replay guard is
unchanged. An abort writes nothing: no rows, no ledger row, no `audit_log` row. The ingest then
re-reads the flag and fails the job with `CATALOG_VENDOR_MANAGED`, the same code as the plan-time
refusal. It is not a `skipped[]` entry, for the reason `REVIEW_APP_PROMOTE_API.md` §3a gives. A
page that changes nothing emits no statement, sentinel included. `lib/connector-mapping-lanes.spec.ts`
pins the race over the seeded fixture.

**The seat authorizes on ownership, never on an entitlement.** `requireVendor()`, then the caller's
`vendor_id` must hold the catalogue's `connector`-role product through `product_vendors`. No
`requireCapability`, no capability id, no `vendor_entitlements` read (`STAGE_2_SPEC.md` §8.9(2)).
Every ownership miss is the same 404, asked before the managed-by 409 and before the body, so a
non-owner cannot learn whether a catalogue was handed over. `AUTH_AND_RLS.md` §4.4 has the rows.

**§8.9(5) is closed.** The vendor plan panel has a `catalogue` state for a seat with no entitlement
row whose vendor holds a `connector`-role product. It replaces the `none` upsell rather than
softening it: no call to action, no "not active" chip, no account framing. The signal is data
`GET /api/vendor/me` already carries. **The read-only notices follow it (AECI-1082, 2026-09-24).**
For the same seat, the overview's "Editing is paused" row and the profile, product and facet form
notices say that profile and product details stay with the AECi team. They no longer say access
comes "back on" or point at a renewal path. The rule is one function, `isCatalogueSeat` in
`apps/web/src/app/vendor/vendor-capabilities.ts`, which the plan panel reads too. An ordinary
never-arranged or lapsed vendor keeps the paused copy. **Narrowed by AECI-2044 (2026-11-24).**
Since AECI-1367 every Free vendor has no license, so "a `connector`-role product" alone matched
every Free vendor with one, a mixed vendor such as Rivets included. The seat's product is now
`isCatalogueProduct`: a `connector` that is not a Sync Service AND that AECi holds a catalogue for
(`VendorProduct.has_connector_catalog`). A Sync Service gets the ordinary panel and may buy Managed
(ruling 6 on AECI-2035, `STAGE_2_PAID_TIERS_SPEC.md` §13.14). **Narrowed again by AECI-2206
(2026-11-26):** the catalogue must also be vendor-managed (`VendorProduct.connector_catalog_managed_by
= 'vendor'`). Before the handover the seat's product has no Catalog tab and no `catalogue` state.

**The seat's screen landed (AECI-1083, 2026-09-24).** A Catalogue tab on the connector product in the
vendor portal lists the catalogue's listings through a new read,
`GET /api/vendor/products/:id/connector-catalog`, and edits a mapping through the PATCH above. It is
read-only while the catalogue is `review`-managed, and it sits in the AECI-516 cursor as the
`catalogue` scope (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.16). Since AECI-2206 (2026-11-26) the tab
shows only once the catalogue is vendor-managed, so a `review`-managed catalogue has no tab at all.

**What is still not built.** Adding a mapping to a listing that has none: the PATCH edits existing
rows and there is no create (AECI-1126). Stub and per-app depth editing beyond the mapping
row (§8.9(1) names "stubs, mappings, and per-app depth"; the stub's action inventory stays
review-side). And AECI-1065's endpoint-vendor mapping proposals, which were preconditioned on this.

### Operating notes (moved from CLAUDE.md, 2026-09-23)

- **The two DELETE-authority sites do not share a file.** `drizzlePromotedIds` sits beside the drift counter in `apps/api/src/lib/algolia-drift-deps.ts`. `INTEGRATION_IDS_SQL` is in `apps/api/scripts/reconcile-algolia-drift.ts`, the CLI caller, which reaches a deployed database directly as the tier's read-only Postgres role because a Node process has no Worker binding (AECI-2636). What holds them together is `apps/api/src/lib/count-lockstep.spec.ts`, not proximity.
- **AECI-721 PR-A also added `integrator` to the AECI-705 attestation gate**, alongside the enums and `MECHANISM_RANK`.
- **"Reach never counts" is guarded by a source scan** in `count-lockstep.spec.ts` (AECI-892).

### 13.6 Role-varied product detail for `connector` / `hybrid` (AECI-707)

- **Section order — `connector` only.** Today the body renders
  `about → how-teams-use-it → integrations → powered-integrations → reviews`. On
  `product_role = 'connector'` the two integration sections **swap**, so "Integrations it powers"
  leads: for a pure connector the endpoint table is legitimately sparse and the powered set is the
  page's entire subject. **`hybrid` keeps today's order**, and the catalog settles that more
  cleanly than `STAGE_2_SPEC.md` §8.8's hybrid-counts-as-endpoint analogy does: there are exactly **two** hybrids
  catalog-wide — AnyWare Apps (2 endpoint edges, both `native` first-party apps; 2 powered) and
  Datagrid (3 endpoint, 0 powered). Swapping hybrids too would demote a surface that is half of
  AnyWare's real content and unambiguously its own product. A data-driven "swap when powered
  exceeds endpoint" rule was also rejected: at 2 vs 2 the only page it exists for does not trip it,
  while the cost — page order changing under readers as data moves — applies catalog-wide.
  `application` is unchanged. **Section-nav follows render order and no anchor ids change**, so
  there is no link, sitemap or cache-tag churn.
  - ⚠️ **Amended in build (AECI-707, 2026-08-31): the swap is guarded on the powered section having
    content** — `leadWithPowered = product_role === 'connector' && poweredView().pairCount > 0`.
    Written unguarded, this bullet leads with an **empty section on four of the eight promoted
    connector pages** (§13.9): Aquifer and Kroo are emptied by §13.4(2), and Extractus and MYOB 0link
    carry no powered edges at all. On Aquifer the empty state would sit directly beneath this
    section's own hero line reading _"Connects 43 products in the AEC Integrations catalog"_, above a populated
    endpoint table.
    This is **not** the data-driven rule rejected above. That one was _comparative_ — powered versus
    endpoint, re-ordering a populated page as counts move, which is the churn the paragraph objects
    to. This is the degenerate empty/non-empty case, and a section with nothing in it cannot lead a
    page under any reading of "the powered set is the page's entire subject". Under the guard the
    only pages that swap are the four this bullet was written for.
    Implementation note: the section is declared once as an `<ng-template>` and placed by an
    `ngTemplateOutlet` on whichever side wins, so the swap moves **real DOM order**. CSS `order`
    would leave screen readers and crawlers on the old sequence (WCAG 1.3.2).
- **Hero.** `RoleBadge` is already there (§12.3). Add one data-derived line — "Connects N products
  in the AEC Integrations catalog" ("AECi catalog" until AECI-1262) — where `N` counts **distinct endpoint products**, not pairs, and excludes
  self-references per §13.4(2). It renders only when `N > 0` and carries §12.7's catalog-scope
  framing rather than implying the vendor's full partner set.
  - **`N` is computed over the RAW edge list** (`connectedProductCount`, `powered-hub-grouping.ts`):
    the distinct union of both endpoints across `integrations_as_connector`, minus the page product.
    Not over the §13.4(2)-filtered set the section renders — and that difference is exactly why
    "excludes self-references" is in this bullet. Under Convention A the distinct-endpoint set is
    `{43 partners} ∪ {Aquifer}`, so dropping the self-reference turns **44 into 43**, not into 0.
    The two figures answer different questions about the same edges — _how many products does this
    reach_ (hero) versus _how many pairs does it sit in the middle of_ (section heading, §12.3) —
    and on a Convention-A connector the honest answers are 43 and 0.
  - **AECI-2046:** the hero has no pair finder on a `connector`, and its category hub reads the
    categories of the products the connector reaches (§13.13 "Connector page fixes"). AECI-2018
    later replaced the hub and the finder with the integrations wheel. A Sync
    Service page also gains the "What it syncs" block (§13.13).
  - **The wheel on a `connector` shows this bullet's `N` products** (QA pass on AECI-2035,
    §13.13 "Connector page QA pass"): the hero line and the wheel's count line are one number.
  - **No role gate.** This bullet states only the `N > 0` condition and the build honours that
    literally: a mis-roled `application` that powers edges is described just as accurately by the
    line, which is the same data-driven reading §12.3's render condition already takes. Contrast the
    order bullet above, which is `connector`-only and says so.
- **Meta description variant.** `product-detail.resolver.ts` sets one shape for every role. The
  connector variant targets _"«connector» for construction"_-class queries. **Pair-shaped queries
  stay on pair pages**, which Addendum A §11.2 owns — stated as a boundary so the two addenda do
  not compete for the same SERP with two different pages.
  - ⚠️ **Amended by AECI-802 (2026-09-09): "one shape for every role" is no longer true, and the
    fallback is no longer the vendor's blurb.** The description is now a four-rung ladder
    (`STAGE_1_PHASE_2_SPEC.md` §9.1). **This variant is rung 1 and is unchanged** — same gate, same
    message id, same reasoning, and it still wins over everything below it. What changed is what a
    non-connector page falls to: rung 2 composes a sentence from the product's own integration data
    (_"Connecteam has 5 integrations in the AEC stack, including Jobber, QuickBooks Online and
    Xero."_), and only a product with nothing to count reaches the vendor blurb at rung 3. The
    sub-bullet below that reads "it falls back to the `STAGE_1_PHASE_2_SPEC.md` §9.1 default" is
    still correct by reference — that default is now the ladder, not the blurb.
    **The JSON-LD carve-out survives intact and applies to the new rung too**: rung 2 varies the
    SERP snippet and never `SoftwareApplication.description`. AECI-802 added the same rule on the
    vendor side, where `buildVendorJsonLd` keeps `Organization.description` raw.
  - **Gated on `product_role === 'connector' && N > 0`.** Unlike the hero line this one _is_
    role-scoped, as written, and it reduces to a decision about a single page: Datagrid has no
    powered edges so it never trips `N > 0`, leaving AnyWare Apps as the only hybrid in range — and
    AnyWare is half first-party `native` apps, which connector-shaped SERP copy would misrepresent.
    The `N > 0` half is a quality floor: with nothing to count, the variant asserts less than the
    vendor's own description, so it falls back to the `STAGE_1_PHASE_2_SPEC.md` §9.1 default.
  - **The JSON-LD is deliberately NOT varied.** `buildProductJsonLd` keeps `product.description` as
    `SoftwareApplication.description`: that is a factual entity property, this is a SERP snippet.
    (§7.3's pair page reuses one string for both, because a pair has no vendor-written description to
    diverge from.) `STAGE_1_PHASE_2_SPEC.md` §9.1 carries a pointer back here, since it is the doc
    that says descriptions come from the entity.
- **Explicitly not in scope: a `/connectors/:slug` namespace or a separate entity.** Connectors stay
  products. Dual reviews, claims, vendor linkage and Algolia records all hang off `products`, and
  forking the entity breaks all four. §12.3's compatibility-matrix archetype remains a possible
  later evolution, and §12.6's discovery follow-up is half closed. **AECI-1086 (2026-11-09) put
  `product_role` on the Algolia product record**, display only, and the search card now carries
  the `RoleBadge`. **AECI-1662 (2026-11-24) built the facet** as the "Connector type" filter,
  by kind rather than by role (§13.13). **AECI-2090 (2026-11-27) made a connector findable by the
  products it connects** (§13.13).

### 13.7 The reachable-lane boundary (AECI-715 / AECI-716)

> **Ruling 2026-11-14 (Chris, asked on AECI-1821): "C, but create a ticket to address later".** This section stands. The no-bridge ruling covers only two-step routes through a third product on the empty pair page (§11.4). A curated reachable pair is also an empty pair, so it must carry both the honest "not on record" statement and the connector comparison below. How one template does both is AECI-1837.

Presentation only; the data lands in AECI-714 and the curation in the review app.

- **One line on the endpoint page**, below the Integrations section: _"N more pairs reachable via
  connectors"_, linking **our** filtered view. Never a list, never a table row, never part of the
  §13.3 heading count.
  - ✅ **Shipped by AECI-892 (2026-09-14), unlinked, and the link is deferred to AECI-716.** The
    "filtered view" this bullet names has never existed as a route — `/admin/connectors` is the only
    connector surface and `/admin/*` is deliberately uncacheable — and the only lawful target would
    have been the curated pair set, which would have made this one sentence inherit every clause of
    the publication gate below. It does not, so AECI-889's sweep waits on the count alone. The line
    is `ProductIntegrationsSection`'s `reachLabel()`, fed by `ProductDetail.reachable_pair_count`.
  - **Four message ids, not two.** On a section with **no** delivered rows there is nothing for the
    reach to be _more_ than, so the copy drops the word: _"N pairs reachable via connectors"_. That
    is not an edge case — it is exactly the page the I24 sweep creates, a product whose only
    connector-delivered edge has just been retired, and shipping _"3 more pairs"_ above an
    empty-integrations notice would contradict the screen it sits on.
  - **Hidden at zero**, so the overwhelming majority of pages render nothing new.
- **Never link out to a connector's own generated pair pages.** MindCloud publishes 104,186 of them;
  they carry no attribution, no comparison and nothing the reader cannot get better from us.
- **Which reachable pairs publish** — the selection rule AECI-716 asks this addendum to own. A pair
  publishes only when all four hold: **(a)** both products are in the AECi catalog; **(b)** the pair
  is undelivered — a delivered edge takes the page over the moment one ships; **(c)** it clears
  Addendum A §11.4's "meaningful no" bar, deliberately reusing that scoring rather than standing up
  a second parallel bar for the same thin-content risk; and **(d)** it carries §13.1's provenance
  and "as of" label.
- **A `derived` pair never publishes here. It feeds the reach count only (AECI-906, 2026-09-13).**
  `connector_pairs.surface` gained a fourth value, `derived` — a pair the vendor never published a
  page for, enumerated by us from a closed and published connector list. It **fails clause (d) by
  construction**: the label points at the vendor's own page, and there is no page. So a `derived`
  pair counts toward the one summary line above — _"N more pairs reachable via connectors"_ — and
  toward §13.10's coverage numbers, and it renders nothing that implies the vendor said anything.
  No pair page, no comparison column, no outbound link. **Publication still means the `curated`
  set**; the other three values are unchanged. Upstream wrote the first 669 of these on
  2026-09-13 for **Kroo Connector** and **Trimble AppXchange** (AECI-890, review-repo PR #110).
  Read the value as _enumerated by AECi_, not as §13.1's "derived at read time", which is about
  the reachable tier not being a table. _(Amended the same day by AECI-891, and this bullet
  originally read "no claim": a claim **may** anchor to a `connector_pairs` row, including a
  `derived` one, because the anchor carries no `surface` predicate. Nothing reader-facing moves —
  a reach claim renders nowhere at all until AECI-716 — so read the list above as a rendering rule
  and not as a structural bar on anchoring.)_
- **Comparison requires at least two connectors.** A one-column comparison is an advertisement, and
  publishing one would undercut the no-pay-for-placement posture on the exact surface where a
  connector has the most to gain. This is why AECI-716 blocks on the second catalogue (AECI-701).
- **The coverage surface (AECI-715) is bounded by our catalog, not the connector's marketing
  graph** — expressed as **apps reached, not pairs possible** (linear in the catalog, where the
  pair cross-product is quadratic), and linking into the filtered pair view rather than enumerating.

**Epic 2 re-reads this section as a precondition, not a presentation task (AECI-883, 2026-09-13).**
The I24 ruling retires the delivered rows these surfaces replace, so the order is fixed and the
gate is production rather than merge:

1. **Done 2026-09-13.** The review app materialised `connector_pairs` for **Kroo Connector** and
   **Trimble AppXchange** (AECI-890, review-repo PR #110). Both held stubs and mappings and **zero**
   pairs, so the 210 pairs AECI-852 had already retired out of `integrations` resolved to nothing and
   could anchor no claim. 669 rows written; all 210 now resolve; Trimble's reachable pair count went
   0 → 323 and Kroo held at 366.
2. **AECI-906, and it is the current gate.** Every one of those 669 rows carries a **new surface
   value, `derived`** — a pair the vendor never published a page for, enumerated from a closed and
   published connector list. This app rejects it twice, at the `CONNECTOR_PAIR_SURFACES` Zod enum and
   at the `connector_pairs_surface_check` database CHECK, and the Zod failure is synchronous, so it 400s
   the **whole page** rather than skipping a row. Three admin count sites additionally treat the
   surfaces as a fixed triple and would drop a `derived` row **silently**. The CHECK change is a
   destructive table recreate, but nothing holds a foreign key to `connector_pairs`, so it has no
   cascade children and migration `0027`'s shape does not repeat. _(That last clause was true when
   `0032` was written and stopped being true the same day: step 4's AECI-891 adds
   `claims.connector_pair_id` **ON DELETE cascade**, putting `attestations` two levels below this
   table. The **next** recreate of `connector_pairs` is the dangerous class —
   `DATABASE_SCHEMA.md` §9a, `docs/migrations.md` §3.3a.)_
3. Those two catalogues re-sync. `POST /api/promote/connector-catalog` is what carries `pairs[]`
   into the app-side table (`REVIEW_APP_PROMOTE_API.md` §3a); nothing else writes it.
4. AECI-891 and AECI-892 ship **and reach production**. _(Both merged: AECI-891 on 2026-09-13,
   AECI-892 on 2026-09-14. AECI-892's done-when is production, not merge, because the point is that
   the reach renders before the delivered row is deleted.)_
5. Only then does AECI-889 retire the remaining 113 duplicates, one catalogue per batch, each batch
   followed by a run of the AECI-882 retraction consumer.

Retiring a row before its reach renders deletes the answer to "does X integrate with Y" rather than
moving it to a better shelf. AECI-852 stopped the first sweep for exactly that reason.

- ✅ **AECI-892 shipped 2026-09-14, re-scoped: it was never a predicate change, and what it asked
  for is AECI-716's first bullet above.**
  `routeIntegrationLane` (`apps/web/src/app/products/connector-lane-grouping.ts`) routes rows that
  are already in the payload, and **both of its inputs are delivered-tier** — `via` from
  `connector_evidenced_pairs`, `powered_by_product` from `integrations`. Delete the delivered row
  and there is nothing left to route, so no predicate can recover it. The fact needed a new
  **derived** reach read (`connector_stub_mappings` joined to `connector_pairs`) and a scalar on
  `ProductDetail`, and that is what was built. **`connector-lane-grouping.ts` is untouched.**
  - **It came back as the summary line, not as a Via card.** AECI-892's original acceptance
    criterion said the page should "still show reachable via Kroo Connector", and this section
    forbids that: a per-connector group is a list, renders a table row, and enters the §13.3 heading
    count, which is three of the first bullet's three prohibitions. The sanctioned form names **no
    connector** — _"N more pairs reachable via connectors"_, unattributed, outside the count. A Via
    card that survives its own delivered row would assert a delivery that I24 has just ruled does
    not exist. The issue was retitled and its AC rewritten rather than closed as a duplicate,
    because the sequencing gate onto AECI-889 lives on it.
  - **Attribution:** the endpoint line is **AECI-716**'s first bullet, whose own title is "endpoint
    summary line + curated undelivered pair pages"; AECI-892 built that bullet and nothing else of 716. AECI-715 is the _connector's_ page, reads `catalogs → stubs → mappings` and never touches
    `connector_pairs`, and counts apps rather than pairs. The two share one predicate,
    `publishableMapping` in `apps/api/src/lib/admin-connectors.ts`, and nothing else — which is why
    that function was widened to `publishableMappingOn(t)` over an `alias()` rather than copied.
  - **The count carries no `surface` predicate; publication always filters to `curated`.** Two call
    sites, two rules, and both failures are silent: a `surface` filter leaking into the count
    reports Kroo Connector and Trimble AppXchange as **zero**, because all 669 of their pairs are
    `derived`; a missing filter on publication ships a page citing a vendor URL that does not exist.
    As built, the count is `reachablePartnerProductIds` in `apps/api/src/lib/connector-reach.ts`
    (product detail batches its query, `reachablePartnerProductIdsQuery`, AECI-1507) and carries no `surface` clause at all; publication is unbuilt and belongs to AECI-716.
  - **The read is two `UNION` branches and never an `OR`.** `connector_pairs` stores a canonical
    pair (`stub_a_id < stub_b_id`), so roughly half of any product's reach sits on the b side, and
    `stub_a_id = ? OR stub_b_id = ?` uses **neither** index. Split, the branches use
    `connector_pairs_pair_idx` and `connector_pairs_stub_b_idx`. Two arms is well inside D1's
    `SQLITE_MAX_COMPOUND_SELECT` of **5** (not better-sqlite3's 500); count the arms before adding
    a third. A one-branch read returns a plausible, halved number and fails nothing.
  - **"N MORE" means more, and the subtraction spans both delivered tables in both orientations.**
    The delivered partners are read off `integrations_as_source` + `integrations_as_target`, which
    already union `integrations` with `connector_evidenced_pairs` and are already oriented per
    endpoint. A hand-written two-table, two-orientation `NOT EXISTS` would satisfy the same rule
    while being a **fourth** independent copy of it — AECI-882 lost the table half and AECI-795 the
    orientation half, both silently — so the subtraction reuses the arrays the page renders instead.
  - **Resolved, and it is why the I24 sweep waits only for the count:** the first bullet's
    "our filtered view" has no route, so the line ships **unlinked**. An unlinked line inherits
    nothing from the publication gate. See that bullet for the record.
- ✅ **The first per-connector reach surface is private (AECI-1013, 2026-09-18).** The vendor
  portal's read-only Connectors section (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.13) names the connector,
  which the public line above must not. It can, because it is not a publication. It sits behind a
  vendor seat and the product-ownership check, and it is `noindex` and uncacheable like the rest of
  `/vendor/*`. It still keeps every rule this section sets for the tier. Reach renders under its own
  "Reachable" label, apart from "Delivered", and always with an "as of" date. It never counts, and it
  links to no connector page. Its read is `reachablePartnersByConnector` in
  `apps/api/src/lib/connector-reach.ts`. That is the public count's two-branch query with the same
  predicates and still no `surface` filter, grouped by `(connector, partner)` instead of by partner.
  It is the third caller of `publishableMappingOn`. The delivered subtraction reuses the same
  `deliveredPartnerIdsOf` set the public line uses, so the two-table, two-orientation rule still has
  one copy. **This does not open the publication gate.** A public, per-connector reach list is still
  AECI-716's, and it still filters to `curated`.
- **A claim CAN anchor to reach, and AECi carries it (AECI-891, operator ruling 2026-09-13).**
  This bullet previously said the opposite, and the asymmetry it recorded is closed the mirroring
  way: `claims` gains a third anchor, `connector_pair_id` → `connector_pairs(id)` (§3.1's second
  amendment, `DATABASE_SCHEMA.md` §5a.1). The rejected option was translating the upstream anchor
  onto `connector_evidenced_pairs` at promote time, which would have minted a delivered row for a
  pair nobody built. **Landing is not rendering.** The two delivered anchors mean somebody built
  the integration; this one means only that the two ends are joinable through that connector, so
  nothing above changes — a reach claim reaches no surface until **AECI-716** builds one, and the
  summary line in the first bullet still enumerates nothing and still names no connector.

### 13.8 Cross-references and no-change declarations

Stated explicitly so a reviewer can check them rather than infer them:

- **`DATABASE_SCHEMA.md` — no schema change in this addendum.** §13.4's additions are a Drizzle read
  config plus a Zod field; no DDL, no migration. The AECI-721 migration is governed by AECI-714 and
  rides the `stage-2` migration lane after that set settles (a D1 CHECK change is a destructive
  table recreate). **It landed 2026-08-31** as `0027_powerful_killraven.sql`: the `integrations`
  CHECK gains `integrator`, `claims` gains the polymorphic anchor (§3.1's amendment), and the 19
  production powered edges move. §5a.1, §9.3 and §9a.6 of that document carry the as-built detail.
- **`SEARCH_RANKING.md` — no ranking _rule_ change from Addendum C**, with the §12.5-B correction
  recorded in §13.5 rather than the originating issue's blanket claim. §4's rank table changes with
  AECI-698 / AECI-721 — **landed 2026-08-31**: `integrator` added at 1, the connector-evidenced pin
  at 4, `iPaaS` retained (§4.1–§4.3), and §5's `integration_count` tie-break re-scoped to both
  delivered-tier tables.
- **Pair page claims (AECI-1035).** A connector-evidenced pair's claims render on the pair page and
  in its timeline exactly as an `integrations` row's do (§8). This is a claims change only. No
  `integration_count` lockstep site (§13.5) reads claims, so none changed.
- **`CACHE_STRATEGY.md`** — §13.4(3) applies its existing §3 embedded-entity rule; no new rule.
- **`API_CONTRACTS.md`** — changes with AECI-713 (the §13.4(1) field), not with this addendum.
  Confirmed by AECI-707: it shipped §13.4(2) **and** §13.6 with no edit here, because the
  self-exclusion landed in the web layer rather than in the payload (see §13.4(2)).
- **`REVIEW_APP_PROMOTE_API.md`** — unchanged _by this addendum_; the connector-coverage payload
  extension was AECI-714's, and it **landed 2026-08-31** as §3a of that document. See §13.10.

### 13.9 Known data state (2026-08-30/31)

Dated like §12.6, because every number here moves. Figures are **review-catalogue** (pipeline-side),
which is materially larger than the promoted app DB — the _ratios_ are the durable claim:

- **308 of 2,428** integration edges are `mechanism_kind = 'iPaaS'` (12.7%); ~**326** carry
  `powered_by_product_id`. The two sets are not the same set (§13.2).
- ≈**144** of the `iPaaS` rows are Convention-A self-references (57 Zapier/Make/Workato/Boomi/Celigo,
  43 Aquifer, 44 Kroo) — the rows §13.2(a) and §13.4(2) exist for. _(Kroo re-counted 2026-08-31; see
  §13.2(a).)_
- **Of the 8 promoted connector-role products, §13.4(2) empties the powered section on two and finds
  it already empty on two more** — the count that decided §13.6's order guard. Agave ERP Sync (12
  powered edges, 0 Convention A), NetSuite Connector by Appficiency (2/0), ClearSync: AP (2/0) and
  Be.Smart Connector (1/0) keep a populated section; Aquifer (43/43) and Kroo Connector (44/44) are
  emptied by self-exclusion; Extractus by Smoothx and MYOB AccountRight / Business Connector by 0link
  carry no powered edges at all. These are review-catalogue figures — the app DB only holds an edge
  once **both** endpoints are promoted, so prod's numbers are smaller. The _structure_ (powered = 0,
  direct > 0) is what the guard keys on, and it is invariant under that gap.
- ~**20** accountable `marketplace-app`-with-`powered_by` rows are the open residue of §13.2;
  **4** `iPaaS` rows carry no `powered_by`.
- **86** connector-role products, of which **8 promoted + 2 `on_hold`** are in play; **2** hybrids
  catalog-wide (§13.6); **144** curated reachable pairs (§13.7).

The prod app-DB subset is gated on **AECI-706** (the `powered_by` backfill) and **AECI-700** (the
Zapier/Workato `on_hold` decision — 110 and 44 powered edges respectively ride on parked products).
Until AECI-700 resolves, the "Via" lane reads mostly-Agave; that is expected, not a defect in the
split. **Resolved 2026-09-23 (AECI-1064):** Zapier and Workato are promoted, so their powered edges
join the "Via" lane as each endpoint is re-promoted. These are **review-catalogue** figures; §12.6 carries the **production app-DB** counterpart
(946 integrations, 79 with the FK, as of AECI-706) — different populations, not a supersession. The
"5 of 421" snapshot §12.6 once carried was itself superseded there by AECI-706.

**2026-09-23 (AECI-1085): production connector catalogues.** Read-only against
`aeci-app-production`. AECI-1064 reversed AECI-700 the same day, so the "Via" lane is no longer
mostly-Agave by design.

| Catalogue          | Live since                                                      | Pages | `connector_stubs` | `connector_pairs` |
| ------------------ | --------------------------------------------------------------- | ----- | ----------------- | ----------------- |
| Agave ERP Sync     | 2026-09-10 (AECI-764)                                           | 1     | 24                | 19                |
| Aquifer            | 2026-09-10 (AECI-764)                                           | 1     | 71                | 69                |
| Kroo Connector     | 2026-09-10 (AECI-764)                                           | 1     | 89                | 498               |
| Trimble AppXchange | 2026-09-10 (AECI-764)                                           | 1     | 19                | 171               |
| MindCloud          | 2026-09-21 (AECI-902)                                           | 12    | 3,395             | 2,016             |
| Zapier             | product live 2026-09-23 (AECI-1064), catalogue sync in progress | 26    | n/a               | n/a               |

Workato went live as a product on 2026-09-23 and has no tracked catalogue. Production holds 34
connector-role products.

### 13.10 What AECI-714 landed (2026-08-31)

The data half of this addendum. §13.1 named "derived pairs (AECI-714)" and §13.7 said "the data
lands in AECI-714"; this is what that turned out to be, recorded here so the four unbuilt
presentation issues anchor to something concrete rather than to a promise.

**Six app-DB tables**, migration `apps/api/migrations/0026_overconfident_selene.sql`, documented in
`DATABASE_SCHEMA.md` **§9a**. Five are a field-for-field **projection** of the review app's model
(AECI-719) — `connector_catalogs`, `connector_catalog_surfaces`, `connector_stubs`,
`connector_stub_mappings`, `connector_pairs` — and the sixth, `connector_evidenced_pairs`, is the
delivered tier §13.1's table names, **created empty**.

**AECI-714 created new tables only.** Every change to an existing table stayed AECI-721's: the
`integrations_mechanism_kind_check` enum revision, the powered-edge move, the claims re-home, and
the `integration_count` lockstep sites of §13.5. That split is what kept the destructive D1
recreate to **one** migration, and it is why `0021` is `CREATE TABLE` / `CREATE INDEX` only.

**AECI-721 landed 2026-08-31, in two PRs.** The split is expand→contract (`docs/migrations.md`
§3.2): PR-A is additive and inert — every read surface and all fourteen count sites known at the
time read the union of both tables, so PR-B could not move a number — and PR-B is the single destructive migration
`0027_powerful_killraven.sql` plus the promote-path routing that stops the migration undoing
itself. Three things worth carrying forward:

- **`connector_evidenced_pairs` is no longer written by nothing.** `POST /api/promote` routes
  connector-powered edges here. The catalogue sync still does not touch it.
- **`iPaaS` did not leave the mechanism enum**, against this section's own expectation — see
  §13.2's Phase 2 correction. Neither did `partner`. **AECI-735 then closed the question
  asymmetrically:** `iPaaS` is retained permanently (three shipped predicates key off it, over a
  population that structurally cannot drain), and `partner` is the only sequenced follow-up left,
  gated on AECI-712.
- **The lockstep is fourteen sites, not ten** (§13.5), and it is regression-tested rather than
  only enumerated. **Corrected again by AECI-789 (2026-09-11): sixteen.** The two it missed express
  the membership rule as an id SET rather than a count, so they are not reachable by grepping for
  `integration_count` — and both hold delete authority, which is why the miss was a live defect and
  not a reporting bug.

**Every read surface now unions the two delivered-tier tables.** AECI-721 covered all but one:
the ENDPOINT product-detail read still saw only `integrations`, so the migrated edges vanished from
both endpoints' pages. AECI-713 closed it (§13.4(1)), and with it the last single-table read.

**The reachable tier is still not a table**, exactly as §13.1 requires. Reachability derives at
read time from `connector_stubs` + `connector_stub_mappings`. `connector_pairs` is projected not
because reachability needs it but because **publication** does: §13.7 publishes the _curated_ set,
and `curated | generated | unknown` is a classification on the vendor's own published pair row
(AECI-677) that exists nowhere in the mapping graph. Without it the only derivable thing is the
auto-generated cross-product this addendum refuses to publish. _(**Four values since AECI-906,
2026-09-13**: `derived` joined the enum for a pair with no vendor page at all. It is the one value
that classifies nothing the vendor published, and §13.7 settles that it never publishes.)_

**A paged sync**, `POST /api/promote/connector-catalog` (`REVIEW_APP_PROMOTE_API.md` §3a). AECi
holds the **full** mirror — every stub, including the ~3,342 that map to nothing — because the
question the lane answers is _"is this new listing one of ours?"_, because AECI-720's cutoff is
only a lane freeze if AECi's copy is complete, and because those rows **are** AECI-722's triage
queue. One page is one complete ADR 0021 job; there is no atomicity across pages, and every
statement is an idempotent upsert keyed on the review record id.

**The `managed_by` cutoff is enforced (AECI-720, 2026-08-31).** The sync no longer writes
`managed_by` at all — the field left the wire, so a catalogue starts `review` by column default and only
`PATCH /api/admin/connector-catalogs/:id` moves it. While it reads `vendor` the planner refuses every page
for that catalogue with `CATALOG_VENDOR_MANAGED`, before building a statement. This is what makes the
handover a lane freeze rather than a data migration, per the full-mirror argument above.

**Nothing counts it, and until AECI-892 nothing rendered it.** The sync dispatches no Algolia
sync, no IndexNow or Google ping and no home-stats refresh — §13.5 holds unchanged, and those three
absences are permanent for this arm. ⚠️ **The fourth absence ended on 2026-09-14**: AECI-892 added
the cache purge, because §13.7's summary line is now a cacheable route's output reading these rows.
`dispatchConnectorHooks` has three hooks, not two, and `CACHE_STRATEGY.md` §3 rule 5 records the
transfer it predicted.

**What is still open.** The publication gate is provenance rather than confidence
(`decided_by <> 'auto-name-match'`), so today's **13 confirmed** stubs are what would publish
against 212 machine proposals — the coverage surface is real but thin until somebody confirms.
And a catalogue whose connector platform is unpromoted cannot land at all (`connector_product_id`
is NOT NULL): Zapier and Workato are `on_hold` review-side, so their pages report in `skipped[]`.
**Reversed 2026-09-23 (AECI-1064):** both are promoted, and Zapier's 26-page catalogue now lands
(§13.9). Make, n8n and Boomi remain unpromoted.
Whether an evidenced pair may name a connector with no `products` row is AECI-721's question, and
it now applies to catalogues too.

**Corrected 2026-12-08 (AECI-2439): the id is not the whole identity.** The review app re-keys a
mapping when it deletes and re-creates one, and it pages deletions after every insert. Trimble
AppXchange and Kroo Connector were blocked from 2026-09-15 by exactly that: the new row tripped the
unique index on the stale one, a page earlier than its delete. Promote now replaces a same-catalogue
mapping or surface on its natural key and reports it in `replaced[]`
(`REVIEW_APP_PROMOTE_API.md` §3a). Stubs and pairs are never replaced. Since AECI-2440 (ruled
2026-12-16) a reach claim is replaced the same way on `(pair, data object, direction)`, except
when the stored claim is vendor-origin or has an open private thread.

### 13.11 What AECI-722 landed (2026-08-31)

The first **reader** of the lane. §13.10 closed with "nothing renders it yet"; this is what
started to.

**Five admin `GET`s and two screens** — `/admin/connectors` and `/admin/connectors/:id`, behind
`requireAdmin()`, documented as `ADMIN_PANEL_SPEC.md` §5.9 and `API_CONTRACTS.md` §6.10. They
write nothing. The one write the screen drives is AECI-720's `managed_by` flip, which it renders a
control for rather than re-implementing.

**The `relations()` block is discharged.** `apps/api/src/db/schema.ts` recorded the six tables'
missing relations as a _deferral_ — "whichever issue builds the first read config adds the
relations and the inverse entries on `productsRelations`". That is now done, and AECI-715 / 716
inherit them.

**The cache-tag obligation is NOT discharged, and now has a second reason to stay parked.**
§13.10 said the coverage surfaces would need a tag set. `/admin/*` is deliberately uncacheable
(`CACHE_STRATEGY.md` §4 — _"Do not add an `/admin` entry to `ROUTE_CACHE_PATTERNS`"_), so an
admin-only reader renders nothing cacheable. The obligation belongs to AECI-715 / 716, the first
**public** reader. `CACHE_STRATEGY.md` is unchanged by this issue — recorded here explicitly, in
the §13.8 spirit, so a reviewer can check the claim rather than infer it.

⚠️ **Discharged 2026-09-14 by AECI-892**, which built the first public reader: §13.7's endpoint
summary line. `dispatchConnectorHooks` now enqueues `product:{connectorSlug}` plus `product:{slug}`
for each endpoint whose reach moved, and **never** `pair:*` (§13.7 forbids enumerating them) or
`sitemap` (reachable pairs create no URLs). Three things about that emission are worth knowing
before touching it:

- **A page that writes nothing purges nothing.** The purge set is collected at the points a
  statement is emitted, so §13.10's _"a re-sent page writes nothing at all"_ extends to the cache.
  Without that, a nightly six-catalogue re-sync would repaint the whole catalog.
- **A pair row moving purges both its endpoints, even with no mapping on the page.** AECI-890 wrote
  669 pair rows and touched not one mapping, so a mapping-only collector would have purged nothing
  on the largest reach change made to date.
- **Bounded gap, stated rather than left to be found.** Deleting a mapping purges the product that
  lost it, not the partners that lost _it_. Closing that needs a pairs-by-stub read plus a mappings
  read per partner stub — three round trips to repaint pages whose only change is one line's
  integer. Same shape and same disposition as Addendum B's re-pointed-connector gap: those pages go
  stale until TTL.

**The publication gate is now inspectable, and still not decided here.** §13.10's "13 confirmed
against 212 machine proposals" is exactly the number an operator can now see per catalogue:
`mappings_publishable` is the §9a.4 predicate evaluated server-side, and the pairs view shows
which side of a published pair clears it. What the screen does **not** do is evaluate §13.7 —
clause (b) (undelivered) and clause (c) (Addendum A §11.4's scoring) are AECI-716's, and a
`publication_gate_inputs_only` advisory says so on the wire so the screen cannot be read as a
publish decision.

**Triage is read-only, and that answers rather than defers the question.** The originating issue
asked the screen to approve and adjust mapping proposals. It cannot: the sync upserts
`connector_stub_mappings` wholesale, so an AECi-authored decision is precisely the row the next
page overwrites — and guarding the sync would make AECI-731's "every row `unchanged`" acceptance
criterion unachievable per catalogue. Authoring lands at **AECI-724** time as
`PATCH /api/admin/connector-stub-mappings/:id` gated on `managed_by = 'vendor'`, the one state in
which the lane is frozen and the row is safe. `ADMIN_PANEL_SPEC.md` §5.9 carries the full
argument.

**Still nothing counts it.** §13.5 holds unchanged: the screen reports pair-page counts per
`surface` under a `reachable_never_counted` advisory, and no reachable figure reaches a heading,
`integration_count`, a facet or the home stats.

### 13.13 Connector kind: Integration platform and Sync Service (AECI-2036, 2026-11-24)

**Status:** the field is built (AECI-2036), and the public labels read it (AECI-2037, below).
Every other child of the epic AECI-2035 reads this field too.

**Why it exists.** Nothing could tell a Sync Service from an Integration platform.
`products.product_role` was the only marker, and both kinds are `connector`. Catalogue existence
fails as a marker too: Agave has a catalogue and Workato has none.

**The two kinds.** Chris ruled on 2026-11-24 (AECI-2035):

> **Ruling 1.** Two public kinds under the one `connector` role. The labels are "Integration
> platform" and "Sync Service".
>
> **Ruling 3.** The kind is a new field on products, set by an AECi admin. Trimble AppXchange is
> undecided and stays blank.

| Stored value | Label | What it is | Examples |
|---|---|---|---|
| `integration_platform` | Integration platform | The customer builds the connection from a catalogue of apps | Zapier, Workato, MindCloud |
| `sync_service` | Sync Service | The vendor sells, runs and supports a fixed list of finished pairs | Rivets Sync, Agave, SyncEzy |
| NULL | Connector | Unclassified. Trimble AppXchange stays here until Chris rules | |

**The contract.**

- **Column.** `products.connector_kind`, nullable text, no table-level CHECK, added by a bare
  `ADD COLUMN` (migration `0130`, `DATABASE_SCHEMA.md` §4.2). A CHECK would recreate `products`, and
  the recreate cascades (`docs/migrations.md` §0). `ConnectorKindSchema` validates the value.
- **Role stays single.** `product_role` keeps its three values. The kind refines `connector`
  and `hybrid` only. An `application` never carries one.
- **One writer.** `PATCH /api/admin/products/:id/connector-kind`, from the Products tab of
  `/admin/vendors/:id` (`ADMIN_PANEL_SPEC.md` §5.7, `API_CONTRACTS.md` §6.10). It refuses an
  `application` with `409 CONNECTOR_KIND_NOT_CONNECTOR`, writes its `product.updated` audit row
  in the same batch and purges `product:{slug}` and `index:products`.
- **Promote never writes or clears it.** The promote payload has no field for it, and the review
  app does not carry it. A role change by promote leaves the stored value, and readers then show
  NULL (next bullet). `promote.spec.ts` pins this.
- **Promote reads it for one decision (AECI-2041, ruling 7 on AECI-2035).** A pair whose
  connector is a Sync Service may be written on an owned endpoint (`REVIEW_APP_PROMOTE_API.md`
  §4a). So setting Sync Service on a connector opens that exception, and clearing it closes it
  for the next promote. A promote in flight when the kind changes aborts with
  `VENDOR_OWNED_DURING_PROMOTE`.
- **Readers.** `ProductListItem` (so `ProductDetail` too), the admin roster row and the vendor
  portal's `VendorProduct` carry `connector_kind`. Each maps through `connectorKindFor`, which
  returns NULL on an `application` and on a value outside the vocabulary.
- **One helper for later issues.** `isSyncService(role, kind)` in the zod-free
  `packages/shared/src/api/connector-kind.ts` is true for role `connector` or `hybrid` with kind
  `sync_service`. Public pages may import it without loading zod.
- **On the Algolia record since AECI-1662 (2026-11-24).** The product record carries
  `connector_kind`, read through `connectorKindFor`, for the "Connector type" filter and the
  search card chip. It is faceted only, never searched or ranked (`SEARCH_RANKING.md` §3.1). The
  admin write re-indexes the product by id after commit. A record indexed before then has no key
  and reads NULL until it is rewritten (`docs/runbooks/catalog.md`).

**The public labels (AECI-2037, 2026-11-24).** One helper,
`apps/web/src/app/products/connector-kind-labels.ts`, holds every word that varies by kind. Each
variant is a whole message with its own id. Callers resolve the kind with `connectorKindFor`.

| Surface | Integration platform | Sync Service | NULL |
|---|---|---|---|
| Role chip (hero, browse tile) | "Integration platform" | "Sync Service" | "Connector" |
| Search card chip (AECI-1662) | "Integration platform" | "Sync Service" | "Connector" |
| "Connector type" filter option (AECI-1662) | "Integration platform" | "Sync Service" | no option |
| Powered section heading and nav (§12.3) | "Integrations it powers" | "Integrations it delivers" | "Integrations it powers" |
| Powered section empty state | "…running on this integration platform yet." | "…recorded for this Sync Service yet." | "…running on this connector yet." |
| Hero reach line (§13.6) | "Connects N products…" | "Syncs N products…" | "Connects N products…" |
| Meta description variant (§13.6) | "{name} is an integration platform for N…" | "{name} is a Sync Service that syncs N…" | unchanged |

- **`hybrid` keeps "Hybrid"** on the chip whatever its kind. Its powered section reads the kind.
- **No anchor id changes.** `#powered-integrations` stays, so there is no link or sitemap churn.
- **Not varied, on purpose.** These sentences use "connector" as the noun for every kind, and
  stay true for both: the "Via {name}" and "Via a connector" lane headings (§13.3, order
  unchanged), "N more pairs reachable via connectors" (§13.7, whose catalogues include a
  Sync Service's and an unclassified one's), "delivered through a connector", and the Vendor
  Terms term "connector vendor". The lane's connector carries no kind on `ProductLink`.
- **JSON-LD is not varied.** `SoftwareApplication` names no role.
- **Portal.** "a connector service" became "a connector product", so the generic noun cannot be
  read as "Sync Service". The Connectors section intro says "Connectors that list this
  product", because a Sync Service with a catalogue lists products there too.
- **Admin.** The kind select reads the same two labels. The role column and the payer-test role
  counts keep the data role.

**The filter (AECI-1662, 2026-11-24).** One "Connector type" checkbox group, last in the
filter panel, on `/search`, `/products` and every taxonomy browse page. It filters by what a
product is and orders nothing.

- **Two options:** "Integration platform" and "Sync Service", always in that order. A product
  matches when `connectorKindFor` reads that kind, so a hybrid Sync Service matches "Sync
  Service" while its chip keeps "Hybrid". No "Application" option: it would select almost the
  whole catalog. No unclassified "Connector" option: it would need a sentinel on the record and
  would hold one real product.
- **The same behaviour on every page** (`DESIGN.md` "The Same-Behavior Rule"): multi-select, OR
  within the group, counts under the other filters, a zero-count option hidden unless checked,
  counted in the active-filter badge, and cleared by "Clear filters". `/products` and the browse
  pages write `?connector_kind=` as a sorted comma-separated list, as the taxonomy ids are.
  `/search` writes one repeated param per value, as its other groups do. An unknown value is a
  400 from the API, as a bad taxonomy id is, and is ignored on `/search`.
- **Sources.** `/search` facets the Algolia record's `connector_kind`. The others read
  `GET /api/products?connector_kind=` and the `connector_kinds` group of `/api/products/facets`
  (`API_CONTRACTS.md` §6.1). `connector_kind` is in the listing cache key (`CACHE_STRATEGY.md`
  §4a).
- **Finding a Sync Service by the products it connects (AECI-2090, 2026-11-27).** Out of scope
  for AECI-1662 and built since. The Algolia product record carries `connected_product_names`:
  the names of the endpoints of its live delivered rows, both arms, minus itself. It is the
  §13.6 hero line's product set. Searching "Procore Acumatica" finds the Sync Services that
  deliver that pair. The field is searchable only, never faceted or ranked
  (`SEARCH_RANKING.md` §3.1).

**Local data.** `apps/api/seed/connector-fixtures.sql` sets the MindCloud fixture to
`integration_platform` and the Agave fixture to `sync_service`. Since AECI-2043 a second Sync
Service, `fx-aardvark-sync` (vendor "aardvark Systems (fixture)"), shares the
`fx-procore` and `fx-viewpoint-vista` pair with Agave, so that pair page shows two Sync Service
cards. Every other fixture connector stays NULL.

**The pair page (AECI-2043, 2026-11-24).** Chris ruled on 2026-11-24 (AECI-2035):

> **Ruling 12.** Every Sync Service pair page says it is not offered or endorsed by the two
> endpoint vendors.
>
> **Ruling 14.** Two Sync Services on one pair order A to Z by vendor.

- **The payload.** `ProductPairMechanism.connector_kind` carries the kind of the card's
  connector (`powered_by_product` or `via`) on both arms of the pair read (`API_CONTRACTS.md`).
- **The line.** Every card whose connector is a Sync Service shows one plain sentence under its
  heading, for example "Offered by Rivets. Not offered or endorsed by Procore Technologies or
  Acumatica." The offering vendor is the card's "Offered by" vendor, `built_by_vendor`.
  `syncServiceEndorsementLine` in `connector-kind-labels.ts` builds it:
  - one vendor behind both endpoints is named once;
  - an endpoint with no vendor on record reads "the vendor of {product}";
  - an unknown offering vendor drops the "Offered by" sentence;
  - an endpoint vendor that offers the card, or owns the Sync Service, is left out;
  - no line when the Sync Service is itself an endpoint, or no endpoint vendor is left to name.
  It never shows on a native card, an Integration platform or an unclassified connector.
- **The order.** The read's order stays for every other card: integrations A to Z by name then id,
  then evidenced pairs the same way (ruling R1). Sync Service cards from either table come last,
  A to Z by the offering vendor's name, case folded, an unknown vendor last, then id
  (`apps/api/src/lib/pair-mechanism-order.ts`). The kind is admin-set and a vendor cannot rename
  itself, so no plan moves a card. `on-page-ordering-firewall.spec.ts` covers it under
  `pair-page-mechanisms`. `how-ranking-works` 1.2 states the rule (edited in place: 1.2 is
  provisional).
- **Not on endpoint pages.** The "Via {name}" lane groups an endpoint's rows by connector. Its
  connector is a bare `ProductLink` with no kind, and the sentence would repeat on every row of a
  group. The lane keeps no line for now. Adding one needs the kind on
  `ProductIntegrationItem` and a group-level wording Chris has not ruled on.
- **Legal impact: text.** The line applies the Terms of Service sentence "we are not affiliated
  with, endorsed by, or acting on behalf of the vendors we list" to a card. No `/legal` page
  changes. The ranking page gains the order rule.

**The "What it syncs" block (AECI-2046, 2026-11-24).** Chris ruled on 2026-11-24 (AECI-2035):

> **Ruling 15.** A "What it syncs" block is added, with frequency, support and setup. AECi
> curates it at first.

- **Where.** On a Sync Service's product page (`isSyncService`), as `#what-it-syncs`, after
  About and "How teams use it" and before "Integrations it delivers". It has a section-nav
  entry, "What it syncs", on the same render test. Component:
  `apps/web/src/app/products/product-what-it-syncs.ts`.
- **What it syncs.** `ProductDetail.what_it_syncs`, rolled up by the API
  (`apps/api/src/lib/what-it-syncs.ts`) from the pairs the product delivers, both tables.
  The pair set is the one "Integrations it delivers" counts: a row with the Sync Service as
  an endpoint is left out (§13.4(2)), and two rows for one pair are one pair. The flows are
  the public ones, after the owner's answers and `publicClaims`, minus refuted flows
  (`STAGE_2_ATTESTATIONS_SPEC.md` §14.10). So a flow the owner removed is named nowhere.
  Each record type reads its `data_object` vocabulary name, which way it moves, and on how
  many pairs: "Both ways, on all 8 integrations", "One way, on 3 of 8 integrations", or
  "Both ways on 5 and one way on 3 of 8 integrations". Per pair a record type is both ways
  when a flow says `both`, or both one-way flows are there. A note says how many pairs list
  no record type yet, so partial data never reads as "does not sync". The confirmed badge
  is not repeated here: the block summarises, and the pair page carries each flow's state.
- **The order.** A new list, so ruling R1: A to Z by name through `compareText`, the slug
  breaking a tie. Nothing is cut. The counts describe and never order. No plan input reaches
  it. `on-page-ordering-firewall.spec.ts` covers it as `product-page-what-it-syncs`.
- **Three curated facts.** `ProductDetail.sync_facts`: how often it syncs, who supports it,
  how setup works. Three nullable text columns on `products` (`sync_frequency`,
  `sync_support`, `sync_setup`), plain `ADD COLUMN`s with no CHECK (`DATABASE_SCHEMA.md`
  §4.2). Zod caps them at 120, 160 and 280 characters. One writer:
  `PATCH /api/admin/products/:id/sync-facts`, from the Products tab of `/admin/vendors/:id`
  (`ADMIN_PANEL_SPEC.md` §5.7, `API_CONTRACTS.md`). It refuses any product that is not a
  Sync Service with `409 SYNC_FACTS_NOT_SYNC_SERVICE`, writes its `product.updated` audit
  row in the same batch and purges `product:{slug}`. The vendor cannot write them: a
  vendor-editable version is a legal `decision` nobody has ruled on. Promote never writes or
  clears them (`promote.spec.ts`).
- **Marked as ours, with its source and date.** The Terms say "Where we write or correct
  text on a listing a vendor maintains, that text is marked as ours, with its source and
  date." A claimed Sync Service is such a listing. So the write takes a required https
  `source_url` while any fact is set, stamps `sync_facts_recorded_at`, and the block prints
  "Recorded by AEC Integrations on {date}." with a Source link under the facts. Both clear
  with the last fact. Columns `sync_facts_source_url` and `sync_facts_recorded_at`.
- **A blank renders nothing.** A blank fact is not shown. A block with no record type and no
  fact is not rendered, and has no nav entry.
- **A kind change keeps the facts.** The columns keep their values, and readers show them,
  and the roll-up, only while the product is a Sync Service. Both are `null` on any other
  product, as `connectorKindFor` hides a stale kind.
- **Cache.** Visitor-neutral: product data only. The page's tags already cover it: every
  delivered row adds `integration:{id}` and both endpoint `product:` tags (§12.4), an owner
  flow write purges the connector's `product:` tag (§14.10), and the facts write purges it
  too. `Vary` stays `Accept-Language`.
- **SEO.** The meta description and JSON-LD are unchanged (§13.6). The block claims nothing
  for the endpoint vendors.
- **Legal impact: text.** The facts are AECi's statements, not a vendor's, so no new
  vendor-published field. No `/legal` page changes. The help pages say AEC Integrations
  records these facts and how a vendor asks for a correction. The provisional ranking page
  1.2 gains the block's order rule, edited in place (`apps/web/src/content/legal/README.md`).

**Connector page fixes (AECI-2046, 2026-11-24).**

- **No bare "Integrations" heading** (ruled by Chris 2026-11-24, after AECI-2050). A page
  that lists pairs under "Integrations it powers" or "Integrations it delivers" hides
  `#integrations` and its nav link when that section has no endpoint row, no §13.3b
  "runs inside {host}" sentence and no §13.7 reach line. The test is data-driven, like the
  powered section's own render rule, so it holds for any role. A product with no
  integrations of any kind keeps the section and its empty state.
- **No hero pair finder on a `connector`.** "Does {product} connect to...?" routed to a pair
  page with the connector as an endpoint, which is almost always an empty `noindex` page.
  The smaller of the two options was taken: the finder is not rendered on a `connector`
  product. A `hybrid` keeps it, because it is an endpoint too. With no category hub either,
  the hero has no panel. *Since AECI-2018 no product page has a pair finder: the
  integrations wheel replaced the finder and the hub.*
- **The category hub reads the products it reaches.** On a connector page the hub also
  counts the pairs the product powers: each pair once under each category either endpoint
  carries (`PoweredIntegrationItem.endpoint_categories`), with the §13.4(2) rows left out.
  The order stays A to Z. *Superseded by AECI-2018:* the hub is gone. *Superseded again by
  the QA pass below:* a connector's wheel shows the products its pairs reach, and
  `endpoint_categories` is removed from the payload.
- **The pair page shows the Sync Service's rating.** A Sync Service card prints the Sync
  Service product's rating beside the two endpoint cards' ratings, with the same accessible
  name, from `ProductPairMechanism.connector_rating`. Like theirs, it shows only above the
  five-review floor. The page already carries the connector's `product:` tag, so a review
  decision on it purges the page.

**Connector page QA pass (epic AECI-2035, 2026-11-24).** A screenshot pass after the epic
merged main's redesign found four defects on the public side. The fixes, and the definitions
they rest on:

- **Every count on a connector page means one stated thing.**
  - The facts card's "N integrations" is the stored `integration_count` (§13.5 option B): the
    integrations the product is part of, as an endpoint or as the connector. Fixture Agave: 3.
  - The hero reach line "Syncs N products" is §13.6's `N`: distinct products the raw
    `integrations_as_connector` list reaches, minus the page product. Fixture Agave: 3.
  - The wheel's count line on a `connector` is the same `N` from the same function
    (`connectedProducts`). Its dots, shown only when there are too many products for tiles,
    are one per product.
  - "Integrations it delivers (N)" and "Integrations (N)" are §12.3's and §13.3's row counts.
    Fixture Agave: 2 and 1, which sum to the facts card's 3.
- **The hero wheel on a connector** (`heroWheelSource`, `integration-wheel.ts`). A
  `connector` shows the products its pairs reach, A to Z by name, id on a tie, on one slide
  titled "Products it syncs" (Sync Service) or "Products it connects" (the other kinds). A
  tile links to that product's page, because the connector is not one of the pair's two
  products. With no pair it falls back to its endpoint rows. A `hybrid` or an `application`
  shows its endpoint rows and falls back to the products it reaches. A `connector` with
  neither shows the panel with the powered section's empty sentence, so its right half is
  never blank. Logos come from `wheel_marks`, which now carries every endpoint of the powered
  rows (ruling 64's rule, `publicLogoOf`).
- **A powered row's `direction` is claims-aware.** It is the public flows' direction when the
  row has any, else the stored one (`effectiveContextDirection`, read from the row's source).
  The pair page and the endpoint rows already used this rule. The connector page used the
  stored direction alone, so fixture Agave read "Sends to Viewpoint Vista" beside a pair page
  that said "Syncs both ways". The connector's list now names both products in each sentence:
  "Procore sends to Viewpoint Vista", "Procore and Viewpoint Vista sync both ways"
  (`pairFlowSentence`). The page is read from neither product, so "Sends to {B}" had no subject.
- **The pair page's card title** is one rule for every card (`products-pair.ts`): the
  mechanism name, else the kind label, else "Integration". Both fixture Sync Services carry a
  mechanism name ("Unified API" on Agave, "Job cost sync" on Aardvark Sync), so both cards are
  titled by it, and "Offered by {vendor}, through {product}" names the product under it. No
  change.
- **A connector card's zero** reads "No integrations delivered yet" (Sync Service) or "No
  integrations powered yet" (the other kinds), never "Not yet connected".
- **The local seed.** `connector-fixtures.sql` inserted its products at `integration_count = 0`
  and never recomputed, so `/products` showed the three fixture connectors at zero. It now
  recomputes by the §13.5 rule, and `seed-data-quality.spec.ts` checks every seeded product
  against `findProductCountDrift`. The live write paths (the AECI-2040 create, the AECI-2042
  veto, promote) already recompute all three products of a pair.

### Operating notes (moved from CLAUDE.md, 2026-09-23)

- **The connector lane is split across all three repos, and almost none of it is here.** `docs/connector-vendors.md` in `aec-integrations-review` is the source of truth for tracked catalogues, stub and mapping state, and the pair-page classifier.
- **The MindCloud call brief and outcome record** (AECI-703, epic AECI-695) live in `aec-integrations-marketing` at `docs/outreach/connector-lane-mindcloud-call.md`. It holds the trade, the AECI-702 fence on what may be said, the questions, and the workstream-D decision table.
- **Posture as of 2026-08-31: the call is deferred.** We scrape what we can get ourselves first. An incomplete coverage list is explicitly acceptable, so workstream D is not blocked on a MindCloud feed.
- **`relations()` split.** AECI-722 discharged the remaining deferral, which covered the five non-evidenced tables. AECI-721 had already added the evidenced-pairs block.
- **The AECI-892 reach read applies `publishableMappingOn` at both ends** of the pair.
- **The `dispatchConnectorHooks` purge is live on staging, demo and production.** *(Preview was retired 2026-10-10, AECI-1268. AECI-1443 cached demo on 2026-10-21, then production.)* See `CACHE_STRATEGY.md` §3 rule 5.
- **AECI-1013's vendor-portal reader** reads through `GET /api/vendor/products/:id/connectors`. It dates every reach and sits outside the live-update cursor.
- **The first production sync (AECI-764, 2026-09-10) followed the review-side sender, AECI-731, shipping.** It loaded Agave, Trimble AppXchange, Aquifer and Kroo, each in one page. Three things it left open have since moved:
  - **MindCloud is live in production since 2026-09-21.** AECI-1029 promoted the product at `04:48Z`. AECI-902 synced its catalogue at `10:14–10:19Z`: 12 pages, 3,395 stubs, 2,016 pairs, 52 mappings, with 79 mappings skipped because their product is unpromoted.
  - **Zapier and Workato are promoted since 2026-09-23** (AECI-1064, reversing AECI-700). Zapier's catalogue is 26 pages. Workato has no tracked catalogue.
  - **Not every catalogue fits in one page, and the KV spill path has still never run in production.** All 13 MindCloud page jobs inlined their payload. The largest was 193,311 bytes, 37% of the 512 KiB threshold. The evidence is the Workflow instance params: none carries `payloadRef: 'kv'` (AECI-1085).

---

## 14. Addendum D: Product relations and integrations shared through a platform (AECI-2341, 2026-12-03)

**Status:** partly built. Epic AECI-2340. Build issues anchor to the numbered subsections
below. §14.16 maps them. AECI-2343 built the storage, the promote ingest, the admin link route
and the API-side cache (§14.3, §14.4, §14.6, §14.7a, §14.11, §14.12(b) and (c)). AECI-2344 built
the public read, the lane and the cards (§14.5, §14.8, §14.9, §14.10, §14.12(a) and the §14.14
caption). AECI-2345 built the vendor edit of §14.7, less the AECi lock (see "As built" there).
AECI-2346 built the help text of §14.14 (see "As built" there). AECI-2345 built the hidden-row warning
(§14.7b, see "As built" there) and its help text. AECI-2406 let connector endpoint rows into the
lane (§14.8 step 3, ruled by Chris on 2026-12-07). AECI-2407 let connector-delivered pairs into
the lane as "Via {connector}" groups, with their own hide rule (§14.8 steps 4 and 7, §14.10,
ruled by Chris on 2026-12-07).

**Legal impact:** text. The change adds a vendor-maintained field and a new list on the product
page. The Terms of Service "maintained by that vendor" sentence needs a caption to stay true. The
ranking page must state the new list's order. §14.14 lists the required steps.

**What this addendum adds.** A product can be part of another product without being built inside
it. Procore Quality & Safety runs on Procore's API, in Procore's account, on Procore's projects.
An integration filed on Procore often moves data that Procore Quality & Safety holds. Today the
module's page shows none of it, so a reader concludes the module integrates with nothing. This
addendum gives the relation a kind and gives each module a list of the data it holds. It then shows
the platform's matching integrations on the module page, in their own lane.

**What it does not change.** No integration row moves. No count changes. No pair page is added.
The §13.7 reach line stays out: a module's reach line never inherits its platform's (§14.13).
Convention A endpoint rows joined the lane on 2026-12-07 (AECI-2406, §14.8 step 3). The
pairs in `connector_evidenced_pairs` joined it the same day (AECI-2407, §14.8 step 4).

### 14.1 Decision record

Chris ruled the following on the epic, AECI-2340. They are the contract. Do not change them
without a new ruling.

1. **One product-to-product relation with a kind.** The kind fixes the behaviour. There are no
   per-link switches.
2. **A product with its own API is not a module and is not linked.** A module belongs to exactly
   one platform.
3. **Each module has a list of the data objects it holds.** The values are slugs from
   `taxonomy_data_objects`. AECi seeds the list, and the vendor maintains it afterwards. AECi, not
   the vendor, sets the link itself.
4. **Platform-wide data is kept off every module's list.** For Procore that is directory and
   contacts, and projects. The module page must still show it (§14.5).
5. **An integration row is filed once,** on the record the evidence names.
6. **A module page shows a row filed on its platform, or on a sibling module,** when the row's
   claims include a data object the module holds.
7. **Those rows sit in their own lane titled "Through {platform name}".** The title is a fixed
   template. It never uses the word "platform".
8. **The lane has its own count.** `integration_count` and every existing count are unchanged.
9. **A row with no claims never matches.** It stays on the platform page.
10. **A shared row is hidden when the page already has a direct row for the same partner.** The
    vendor portal shows the hidden row as a warning. _Refined for connector-delivered pairs by
    Chris on 2026-12-07 (AECI-2407): such a pair is hidden only by the module's own row to the
    same partner through the same connector. Plain rows keep this ruling as written. §14.8
    step 7 states both._
11. **No new pair pages.** A shared row links to the pair page of the record it is filed on.
12. **When both ends are platforms, each side is worked out independently.** The partner name
    stays as filed.
13. **A handoff between two sibling modules is an ordinary integration.** A module has no
    integration row to its own platform. A row whose other end is in the same platform family is
    never shown in the shared lane.
14. **Build `module` now. `member` is specified and reserved, not built.** Today's scope is
    Procore and Autodesk Forma (Build, Data Management, Takeoff). Microsoft 365 and Google
    Workspace stay unlinked.

The epic's orchestrator made the storage, payload, edit, lane, cache and legal choices in §14.3 to
§14.14 on AECI-2341. They implement the rulings above.

### 14.2 The three kinds

| Kind | Child | Parent | Page phrase | Test question | Shares parent's integrations |
|---|---|---|---|---|---|
| `extension` | Extension | Host | "Built within {host}" (live, §13.3b) | Does it need the host installed to run at all? | No |
| `module` | Module | Platform | "Part of {platform}" | Does it run on the platform's API and tenant? | Yes, matched on data (§14.8) |
| `member` | Member | Suite | "Included in {suite}" | Is it only sold or branded with the others? | No |

- **Apply the tests in table order.** The first "yes" decides the kind. A product that answers no
  to all three is not linked.
- **A product with its own public API is never a module** (ruling 2). It is an ordinary product.
  Its integrations with the platform are ordinary rows.
- **`member` is reserved.** No code writes it and no reader renders it. The Drizzle enum does not
  list it (§14.3). Adding it later is a code change with no DDL, because the column has no CHECK.
  Its page phrase and test are fixed here so the review app can classify candidates now.
- **Platform family.** A platform and all of its modules form one family. A sibling is another
  module of the same platform.

### 14.3 Storage of the link: `product_extensions.kind`

**The table stays. It gains one column and one partial unique index.**

```ts
kind: text('kind', { enum: ['extension', 'module'] }).notNull().default('extension'),
// in the table's extra config:
uniqueIndex('product_extensions_module_key').on(t.productId).where(sql`"kind" = 'module'`),
```

- **No rename, no primary-key change, no recreate.** `host_product_id` keeps its name and means
  the parent for every kind. The primary key stays `(product_id, host_product_id)`, so one pair
  holds one kind.
- **No SQL CHECK on `kind`.** Drizzle's `enum` option emits none, and Zod validates the value. The
  precedents are `products.usefulness_source` (migration `0042`) and `products.connector_kind`
  (migration `0130`). Each is a bare `ALTER TABLE … ADD`.
- **The build issue inspects the generated migration and refuses a recreate.** The expected SQL is
  one `ALTER TABLE` that adds `kind` with its default and one `CREATE UNIQUE INDEX … WHERE`. If
  drizzle-kit emits a `__new_product_extensions` table, stop. `docs/migrations.md` §0 explains why
  a recreate is a data-loss risk.
- **Existing rows become `extension` through the default.** No backfill statement is needed.
- **A product may be an extension of one parent and a module of another.** The partial index allows
  one `module` row per child. It does not limit `extension` rows.
- **Nesting is refused.** A module's parent must not itself be a module. A product that has modules
  cannot become a module. Both link writers check this (§14.6, §14.7a).

**Every existing reader and writer, and what each needs.**

| Site | What it does today | Change |
|---|---|---|
| `productExtensionQueries` (`apps/api/src/lib/product-extensions.ts`) | Reads both directions for product detail | Scope both statements to `kind = 'extension'`. Add the module statements beside them (§14.9). Unscoped, a module renders as "Built within" |
| `extensionHostSlugs` (same file) | Reads the post-commit host slugs for the promote purge | Return the parents of every kind, plus a module's siblings (§14.12) |
| `toProductDetail` and `ProductExtensionRows` (`apps/api/src/lib/drizzle-helpers.ts`) | Maps the two directions | No change. It receives only `extension` rows once the queries are scoped |
| The set replace in `apps/api/src/routes/promote.ts` | Deletes every row with `product_id = pid`, then inserts `extensionOf` | **The delete must add `kind = 'extension'`.** Unscoped, every push silently drops the module link. The module write is separate (§14.6) |
| `apps/api/src/routes/vendor-proposal-accept.ts` | Inserts the `extensionOf` hosts of a new product | The insert takes the default kind and needs no change. It also applies `moduleOf` and `dataObjects` (§14.6) |
| `apps/api/src/lib/retract-product.ts` | Counts and deletes the rows on either side | No scope is needed, because a retracted product loses every relation of every kind. It must add `product_data_objects` (§14.4) |

**Correction (2026-12-03).** §13.3b and `DATABASE_SCHEMA.md` §6.5 said promote is the only writer
of `product_extensions`. That was wrong. Proposal accept also inserts rows, and retraction deletes
them. Both places now say so.

### 14.4 Storage of the data list: `product_data_objects`

A new join table, cloned from `product_trades`:

```ts
export const productDataObjects = sqliteTable(
  'product_data_objects',
  {
    productId: text('product_id')
      .notNull()
      .references(() => products.id, { onDelete: 'cascade' }),
    dataObjectId: text('data_object_id')
      .notNull()
      .references(() => taxonomyDataObjects.id, { onDelete: 'restrict' }),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.productId, t.dataObjectId] }),
    index('product_data_objects_data_object_idx').on(t.dataObjectId),
  ],
);
```

- **The product side cascades,** as every product join does. A deleted product takes its list.
- **The vocabulary side restricts,** as `claims.data_object_id` does. The vocabulary is closed
  (`DATA_OBJECT_VOCABULARY.md`). Deleting a term a vendor's list names should fail loudly, not
  empty the list. `claims` already blocks a recreate of `taxonomy_data_objects` the same way, so
  this adds no new hazard class.
- **Two new `products` columns.** Both are bare `ADD COLUMN`s with no CHECK.
  - `data_objects_source`, `enum: ['vendor', 'admin']`, nullable. It is the provenance fence, the
    same shape as `usefulness_source` (ADR 0033, `STAGE_2_5_SPEC.md` §12). `NULL` means promote
    owns the list. Non-null means a local editor wrote it, and promote stops writing it. The fence
    is one-way. Nothing clears it.
  - `data_objects_edited_at`, text, nullable. It is the vendor edit stamp the public caption reads
    (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5.8). Captions never read `updated_at`. A return to AECi
    keeps the stamp while `data_objects_source` is set, as it keeps `usefulness_edited_at`.
- **Who writes the list.** Promote writes it while the fence is open and the record is not owned
  (§14.6). The vendor PATCH writes it (§14.7). An AECi facet correction writes it through the
  AECI-1382 lock, because the field joins the facet set (§14.7).
- **Which products carry a list.** A module carries the data it holds. A platform carries the data
  every one of its modules shares (§14.5). A product in no family carries none, and every writer
  refuses one.
- **The ownership mirror (ADR 0044) carries the list.** Add a product entry to
  `apps/api/src/lib/review-mirror-fields.ts`: column `dataObjects`, wire `dataObjects`, joined
  `product_data_objects -> taxonomy_data_objects.slug`, inputs `['data_object_slugs']`. Add the
  field to the shared v2 product content schema. Without both, `review-mirror-fields.spec.ts`
  fails, because a vendor-input key has no mirror decision. The link itself is not mirrored. It is
  not vendor-editable, and the review app is its source.
- **Retraction.** Add `product_data_objects.product_id` to the table map in `retract-product.ts`,
  classed `facet`, and to the footprint count.

### 14.5 Platform-wide data

Ruling 4 keeps platform-wide data off every module's list and still requires the module page to
show it.

- **The platform's own list means "data every module shares".** For Procore that is directory and
  contacts, and projects. AECI-2347 confirms the slugs against the vocabulary.
- **A module's effective list is its stored list minus the platform's list.** Readers compute it
  that way. Writers also refuse an overlap (§14.6, §14.7). Readers still subtract, so a platform
  list that grows later never double-counts.
- **The module page shows the shared data in its "Part of {platform}" group** (§14.10). One line
  names it and links to the platform page's integrations.
- **A row that moves only platform-wide data stays on the platform page.** It cannot match, because
  no module's effective list holds that data.

### 14.6 Promote payload and ingest

**Two optional fields on `PromoteProductSchema`** (`packages/shared/src/api/promote.ts`). Both
follow the optional-field pattern of `summary` and `usefulness`. A payload that omits them still
validates and changes nothing.

| Field | Shape | Absent | `null` | A value |
|---|---|---|---|---|
| `moduleOf` | `EntityRefSchema.nullish()` | Leaves the link untouched | Deletes the link | Sets the link to that platform |
| `dataObjects` | `z.array(z.string().min(1)).optional()` | Leaves the list untouched | Not accepted | Replaces the list with the slugs that resolve |

- **`extensionOf` is unchanged.** It still defaults to `[]` and still replaces the extension set on
  every push. Only its delete gains `kind = 'extension'` (§14.3).
- **`moduleOf` must name the platform by `supabaseId`,** as `extensionOf` must. The payload's
  `superRefine` refuses a `ref`. It also refuses a `moduleOf` id that is in `extensionOf`, because
  one pair holds one kind. Both are a `400 VALIDATION_FAILED` before any job starts.
- **Some `moduleOf` values go to `skipped[]` with `kind: 'module'` and a reason.** That is a value
  that does not resolve, names the product itself, or names a module. It is also any value sent
  for a product that has modules. The stored link stays as it was. This is the AECI-730 rule: an
  unresolved link never clears a correct one.
- **`dataObjects` resolves find-only,** by slug then alias, the claim resolver's rule (§6.2). A miss
  goes to `skipped[]` with `kind: 'data_object'`. On a module, a slug in its platform's list goes
  there too, with a "platform-wide" reason. A platform's own list has no such check. A product with no family link after the push skips the whole field in
  one entry.
- **The fence is enforced inside the SQL,** as the usefulness fence is. The delete and the insert
  each carry `(SELECT data_objects_source FROM products WHERE id = ?) IS NULL`. The planning read
  adds a `preserved[]` entry with `kind: 'data_objects'` and the product's `ref`. Like the
  usefulness entry, it is advisory, and the SQL is authoritative.
- **An owned record is refused whole, as today** (`REVIEW_APP_PROMOTE_API.md` §4a). So promote can
  never set the link on a product whose vendor owns its record. AECi sets that link through the
  admin route instead (§14.7a).
- **Batch order rules are unchanged.** The `promote_jobs` ledger row stays the first statement. The
  new statements sit with the other product joins, in this order: the scoped extension delete, the
  module delete, the extension insert, the module insert, then the list delete and insert. The
  module insert has no `ON CONFLICT DO NOTHING`. Zod and the planning checks make a conflict
  impossible, so a conflict is a bug, and failing the job is the right answer.
- **An `extensionOf` host that is the product's platform is refused** (AECI-2343). When the payload
  omits `moduleOf`, or restates it, and the stored module row names a host that `extensionOf` also
  names, that host goes to `skipped[]` with `kind: 'extension'` and a reason saying one pair holds
  one kind. The module link stays. Without this the extension insert's `ON CONFLICT DO NOTHING`
  would drop the host silently.
- **Nesting is checked again at commit.** Promote and a proposal accept push the commit-time
  nesting sentinel (`moduleNestingSentinel`, `apps/api/src/lib/product-relations.ts`) just before
  the module insert, as the admin route does. It aborts the batch when the platform became a module,
  or the product gained a module, after the planning read. In promote the job fails with
  `409 MODULE_LINK_CHANGED_DURING_PROMOTE`, the way the ownership sentinels fail it: nothing is
  written, the ledger insert is untouched, and a re-push refuses the link into `skipped[]`. A
  proposal accept answers `409 MODULE_LINK_REFUSED` with `reason: platform_is_module`.
- **Audit rows go in the same batch.** `product.extension_created` stays as it is. Add
  `product.module_linked` with metadata `{ platformId }` when the link is set or changed. Add
  `product.module_unlinked` with the same metadata when it is cleared. Add
  `product.data_objects_updated` with metadata `{ slugs }` when the list is written. That row is an
  `INSERT … SELECT` gated on the same fence as the list write, so a vendor edit between the plan and
  the commit leaves neither the list change nor its audit row. A push that
  restates the same link or list writes no row. Each action gets a label in
  `apps/web/src/app/admin/audit/audit-action-labels.ts`.
- **Proposal accept applies both fields with the same checks.** A proposal is a promote that the
  owner approved. Without them a proposed module lands unlinked and needs a second round.

### 14.7 Vendor edit

**The list is one more field on `PATCH /api/vendor/products/:id`.**

```ts
data_object_slugs: z.array(termSlug).max(DATA_OBJECT_VOCABULARY_SIZE).optional(),
```

`DATA_OBJECT_VOCABULARY_SIZE` is new: the term count of the closed vocabulary. A spec pins it to
`docs/data-object-vocabulary.json`, so it moves with the vocabulary. The facet lists' cap of 10 is
too small for a platform.

- **It joins `FACETS` in `apps/api/src/routes/vendor.ts`,** as `trade_slugs` did. That brings the
  join rewrite, the AECI-1382 facet lock and the field-override path with it.
- **The write also sets `data_objects_source = 'vendor'` and `data_objects_edited_at`** in the same
  batch. A usefulness write sets `usefulness_source` the same way. The usual maintenance transfer
  applies.
- **Capability: `product.listing.edit`, on the Free plan.** Add
  `data_object_slugs: 'product.listing.edit'` to `PRODUCT_FIELD_CAPABILITIES`. Ruling 14 of the
  Paid Tiers spec applies: a correction is never bought (`STAGE_2_PAID_TIERS_SPEC.md`, the
  AECI-2038 amendment). The list says what a product holds. That is accuracy, not promotion.
- **No new capability, so no Plans version bump.** The Plans snapshot is keyed on capabilities, and
  this field maps to one that Free already holds. §14.17 rules that the Plans page does not name
  the list.
- **Three refusals,** each a `400 VALIDATION_FAILED` with `field: 'data_object_slugs'`. A slug that
  is not in the vocabulary. On a module, a slug in its platform's list. A product with no family
link.
- **One exception to the last refusal** (orchestrator ruling on AECI-2345, 2026-12-03). An unlink
  leaves the list stored (§14.7a). So a product with no family link may send `[]` while it still
  stores a list, and the write clears it. A non-empty list, or `[]` with nothing stored, is still
  refused.
- **The vendor never sets the link.** A vendor that wants it changed sends a correction request
  through the existing queue (Listing Accuracy Policy, "Requesting a correction"). No new route.
- **The portal editor shows a data-object picker on a module or a platform only.** A module's
  picker leaves out the platform's list and says why in one line.

**As built (AECI-2345, 2026-12-03).** Three departures from the text above.

- **It does not join `FACETS`.** `FACETS` entries are uniform term tables. They feed the taxonomy
  count recompute, the browse-page purge tags, the recrawl list and the AECI-1382 lock. The data
  list has alias resolution, family refusals and its own fence columns, and no browse page. So
  `data_object_slugs` is its own block beside `FACETS` in `apps/api/src/routes/vendor.ts`, with the
  same set-replacement semantics, the same pre-batch resolution and the same audit shape.
- **The AECI-1382 lock covered the list from AECI-2353 (2026-12-05), not at first.** AECI-2345
  shipped the vendor edit without it. AECI-2353 added `data_object_slugs` to
  `PRODUCT_FACET_OVERRIDE_FIELDS`, so AECi corrects and locks a list through
  `POST /api/admin/field-overrides` as it does a facet. The correction runs the vendor PATCH's
  three refusals (`planVendorDataObjectList`), stores the canonical slugs, writes the list with
  `dataObjectsReplaceStmts` and sets `data_objects_source = 'admin'` in the same batch. It does
  not move `data_objects_edited_at`: the page marks the list "Corrected by AEC Integrations"
  with its source and date instead. A locked list compares as a set in the vendor PATCH's
  `screenLockedPatch`, and the lock sentinel guards the write. The portal's Data tab reads
  only while the lock stands. "Field corrections" on `/admin/vendors/:id` offers the field on a
  module or a platform, or on a product that still stores a list, with the vocabulary from
  `GET /api/admin/data-objects`.
- **The relation fields never name a hidden product another vendor owns** (security review on
  AECI-2345). `module_of` and `modules` on `VendorProduct` list a related product only when the
  public page would show it (`visibleProductWhere`) or the calling vendor owns it. A dropped
  platform takes `platform_shared_data_objects` with it. The write's checks still read the hidden
  relation, so a hidden platform's list still refuses a platform-wide term.
- **Each refusal names its reason** in `details.reason`: `no_family`, `unknown` or
  `platform_wide` (`DATA_OBJECT_LIST_REFUSAL_REASONS` in `packages/shared/src/api/product-relations.ts`).

The portal puts the editor on its own product tab, "Data", shown only on a module or a platform.
The tab also carries the read-only "Part of {platform}" line, with a correction link, or a
platform's list of its modules. `VendorProduct` gains `data_object_slugs`, `module_of`, `modules`
and `platform_shared_data_objects`, named as in §14.9 (`docs/API_CONTRACTS.md`, the vendor product
PATCH). A module whose stored list holds a term its platform's list later gained seeds the editor
without that term, so the next save drops it rather than answering `platform_wide`.

#### 14.7a The admin link route

Promote cannot write an owned record (§14.6), and ruling 3 makes the link AECi's. So AECi needs a
direct write.

- `PUT /api/admin/products/:id/module-of`, body `{ platform_product_id: string | null }`. It is
  modelled on `PATCH /api/admin/products/:id/connector-kind`.
- It runs promote's checks. The platform exists and is visible. It is not the product and not a
  module. The product has no modules. It writes the same audit actions. It is rate-limited after
  the authz guard, as every admin write is.
- It also refuses a pair that already holds an `extension` row (`pair_is_extension`), because one
  pair holds one kind. Promote converts such a pair in one push (§14.15).
- An unlink leaves the product's data list as stored. Readers show a list only inside a family
  (§14.4). Orchestrator decision on AECI-2343.
- After commit it purges the §14.12(c) set.

#### 14.7b The hidden-row warning

Ruling 10 hides a shared row when the page has a direct row for the same partner. The vendor sees
what was hidden. Since AECI-2407 a connector-delivered pair follows the connector hide rule of
§14.8 step 7, and its warning names the connector.

- **A read computed on demand:** `GET /api/vendor/products/:id/shared-integrations`, modelled on
  the `/connectors` read (AECI-1013). It returns the lane as the public page shows it. It adds the
  rows a direct row hid, each with the direct row that hid it.
- **Display only.** No stored state, no notification registry entry and no email. The
  `/api/vendor/updates` cursor is not widened, as it was not for `/connectors`.
- **The warning copy names the partner and the record the hidden row is filed on.** It asks the
  vendor to check that the two rows agree.

**As built (AECI-2345, 2026-12-03).** The read, the warning, a save-time preview and a way to
clear a leftover list.

- **The read** is the route above, contract in `docs/API_CONTRACTS.md`. It reuses
  `platformSharedCandidateQueries` (`apps/api/src/lib/product-module-read.ts`) and
  `matchPlatformSharedRows` (`apps/api/src/lib/platform-shared-rows.ts`). There is no second copy
  of the match or of the public-claim rule. `matchPlatformSharedRows` takes a direct row's id and
  endpoint ids only (`DirectRowEnds`), so the portal passes ids from both delivered-tier tables.
- **The warning** sits on the product's Data tab, below the editor, on a module only. One line
  gives the lane's count: "N integrations show on your product page under "Through {platform}"."
  When ruling 10 hid a row, a calm portal notice (`aecPortalNotice`) follows, headed "Hidden by
  your own integrations". It says "Your page already lists an integration with each partner below,
  so the matching integration filed on {platform} does not show under "Through {platform}". Check
  that the two rows agree." Each item reads "{partner}: "{row name}", filed on {record}, is hidden
  because your own row with this partner shows instead." It links "See the hidden row" and "See
  your row", the two pair pages, each in a new tab.
- **The preview** is the same read with the staged list. While a module's list has unsaved
  changes, the editor asks for it 400 ms after the last change and shows: "If you save this list,
  under "Through {platform}" on your product page:", then "Would show:" and "Would no longer
  show:" lists of "{partner}, from the integration filed on {record}". With no change to the lane
  it reads "Nothing changes. The same integrations show." Nothing is written until Save.
- **A leftover list.** The Data tab also shows on a product with no family link that still stores
  a list. A notice headed "A data list with no effect" says "{product} is no longer part of a
  platform, so the data list still on its record does not change its product page. You can clear
  it." Its "Clear the list" button sends `{ data_object_slugs: [] }`, which §14.7 allows only then.
- **Visibility.** Every product the read names is one the public page shows, the rule the
  security review of AECI-2345 set for `VendorProduct`.
- **Connector-delivered pairs (AECI-2407).** The read covers them through the same candidate
  queries and the same match. Each row carries `via`, the connector the public page groups it
  under, or `null` on a plain row. A hidden pair's item reads "{partner}: "{row name}", filed on
  {record}, is hidden because your own row with this partner through {connector} shows
  instead." A preview line for a pair reads "{partner} through {connector}, from the
  integration filed on {record}". The notice heading and body are unchanged.

### 14.8 The lane: which rows match

Take a module `M` with platform `P`, siblings `S` and effective list `D(M)` (§14.5).

1. **Candidates** are live `integrations` rows with one end in `{P} ∪ S`, and live
   `connector_evidenced_pairs` rows with one canonical end in `{P} ∪ S` (step 4). Live means
   `liveIntegrationOn` and `liveEvidencedPairWhere`, so retired rows and rows an endpoint
   vendor vetoed are out (§13.5). That includes a Sync Service pair removed under
   `STAGE_2_VENDOR_PORTAL_SPEC.md` §11e, which therefore shows in no lane.
2. **Out:** a row whose other end is `M`, `P` or a sibling (ruling 13).
3. **In:** a connector endpoint row. That is a Convention A row, whose `powered_by_product_id`
   equals one of its own endpoints (§13.2(a)), such as "Procore → DataBlend" powered by
   DataBlend. Ruled by Chris on 2026-12-07 (AECI-2406). It is matched by data like any other
   row, under steps 5 to 7. Its partner is the connector: the endpoint that is not the record it
   is filed on. Step 7 therefore hides it when the module has its own row to that connector.
   It renders flat in the lane, as it does in the platform's Direct lane, never as a "Via"
   group. Its link is the pair page of the record it is filed on and the connector.
   _Until 2026-12-07 this step left these rows out, and said connector-powered rows between
   two applications stayed in. That was wrong. Since AECI-721, promote moves a row powered by
   a third product into `connector_evidenced_pairs`. Until AECI-2407 step 4 kept that table
   out, so no such row reached the lane._
4. **In:** a connector-delivered pair, a live `connector_evidenced_pairs` row. Ruled by Chris on
   2026-12-07 (AECI-2407). The record it is filed on is its canonical end in `{P} ∪ S`. Its
   partner is the other end. It is matched by data under steps 5 to 7, like any row. Its
   claims are read through the evidenced-pair item builder, so they are flipped out of the
   canonical A/B frame and framed on the filed-on record, exactly as on that record's own
   page. Its connector is never its partner, because the table cannot hold a Convention A row
   (§13.2(a)). Every reach (§13.7) stays out.
5. **Out:** a row whose partner or filed-on record is hidden, and a pair whose connector is
   hidden (`visibleProductWhere`, through the two live predicates).
6. **Match:** the row's qualifying claims include at least one slug in `D(M)`. Qualifying claims are
   the set that builds `data_object_slugs` today. They are public (`isClaimPubliclyBacked`, after
   the owner's answers) and not refuted. A row with no qualifying claim never matches (ruling 9).
7. **Hide.** `M`'s own rows are everything in its `integrations_as_source` and
   `integrations_as_target`, from both tables. That is its Direct lane and its Via groups
   together, as the page builds them (§13.3). A row's **connector** is the one the page groups
   it under: an evidenced pair's connector, or a powering product that is not one of the row's
   own endpoints (`rowConnectorId` in `apps/api/src/lib/platform-shared-rows.ts`, the twin of
   `routeIntegrationLane` clauses (a) and (b)). A Convention A row and an `iPaaS` row with no
   connector have none.
   - **A plain row,** one with no connector, is hidden when `M` has any own row to the same
     partner, in its Direct lane or in a Via group (ruling 10, unchanged).
   - **A connector row** is hidden only when `M` has an own row to the same partner through the
     same connector, that is, a row in `M`'s own "Via {connector}" group for that partner.
     A native or direct row of `M`'s to that partner does not hide it. Neither does a row of
     `M`'s to that partner through a different connector. Ruled by Chris on 2026-12-07
     (AECI-2407).

   The hidden row names the own row that hid it, the lowest id when several, for §14.7b.

**How the read runs.**

- **Inside the one product-detail batch** (`runBatch`) in `apps/api/src/routes/products.ts`. Every new
  statement keys on the slug subquery, as the 16 existing ones do, so none adds a round trip.
- **SQL selects a superset, and TypeScript decides.** The SQL filter is steps 1 to 5, plus "has any
  claim whose data object is in `D(M)`". The public and refuted rules live in TypeScript today
  (`publicClaims`, `isClaimRefuted`). So step 6 runs there, on the row's hydrated claims. Do not
  write a second SQL copy of the public-claim rule.
- **Two statements, one per side,** like `integrations_as_source` and `integrations_as_target`, so
  each uses its endpoint index. Use `= ANY (ARRAY(subquery))` for the family, never a compound
  `SELECT`. On Postgres that is an index condition. An `IN (subquery)` joined by `OR` is a hashed
  subplan over every row (AECI-2635, `public-read-plans.spec.ts`).
  The pairs take two more, one per canonical slot (`sharedPairsAsA`, `sharedPairsAsB`), keyed
  the same way. Their claim test is a correlated `EXISTS` over `claims` written as a raw
  template, so the relational builder maps the pair id to its root alias (AECI-2407).
- **Respect D1's limits.** At most 100 bound parameters per statement, D1's own cap. At most 5
  terms in a compound `SELECT` (`docs/TESTING_STRATEGY.md` §6.3). Add a query-shape spec that asserts both,
  because a result-level test passed on better-sqlite3 and failed on D1. Postgres has neither low cap. The rule and its spec stay until the D1 workarounds come out in phase 4 (AECI-2648), because production runs on D1 until cutover (2026-12-23, AECI-2639, draft).
- **Hides apply.** The `integrationHidesQuery` key widens to the shared rows. An AECi value hide
  masks a shared row exactly as it masks a direct one. The `evidencedPairHidesQuery` and
  `evidencedPairCorrectionsQuery` keys widen to the family the same way (AECI-2407), so a hide
  or a correction on a pair filed on the platform or a sibling applies on the module page.
- **Order.** By partner name through `compareText`, then integration `id`, across both tables.
  The sort runs in TypeScript after the match, because the match is in TypeScript. The page
  then lays the rows out by §14.10.
- **Where it lives (AECI-2344).** The SQL is `productModuleQueries` in
  `apps/api/src/lib/product-module-read.ts`. Steps 6 and 7 and the order are
  `matchPlatformSharedRows(input): { shown, hidden }` in `apps/api/src/lib/platform-shared-rows.ts`.
  It is pure, and `hidden` names the direct row that hid each row, for §14.7b. A hidden platform is
  no family: every family subquery names a visible platform only, so its modules read as ordinary
  products. `products-through-platform.spec.ts` asserts the D1 limits on the emitted SQL,
  the two pair statements included. The vendor read (§14.7b) runs the same four candidate
  statements and the same match.
- **When both ends are platforms** (ruling 12), each side runs this independently. A Procore module
  matches against its own list, and an Autodesk Forma module against its own. The partner is shown
  as filed: the other platform, never one of its modules.

### 14.9 Contract: new `ProductDetail` fields

Every field has a default, so an older client parses a newer response and the reverse.

| Field | Shape | Meaning |
|---|---|---|
| `module_of` | `ProductListItem \| null`, default `null` | The platform this product is a module of |
| `modules` | `ProductListItem[]`, default `[]` | This product's modules, A to Z by `textAsc`, then `id` |
| `sibling_module_slugs` | `string[]`, default `[]` | The other modules of this module's platform. For cache tags only (§14.12) |
| `data_objects_held` | `{ slug, name }[]`, default `[]` | This product's effective list (§14.5), in vocabulary `display_order` |
| `platform_shared_data_objects` | `{ slug, name }[]`, default `[]` | On a module, the platform's list |
| `integrations_through_platform` | `SharedIntegrationItem[]`, default `[]` | The lane's rows, matched, de-duplicated and sorted (§14.8) |

`SharedIntegrationItem` is `ProductIntegrationItem` plus `filed_on: ProductLink`, the record the row
is filed on. Every relative field takes `filed_on` as its context, not the page product. That
covers `context_direction`, the partner, `partner_categories` and `partner_vendor_name`. It is what
lets the lane title name the platform (§14.10).

The lane's count is `integrations_through_platform.length`. No other field carries it.

Since AECI-2407 the array also holds connector-delivered pairs. Each carries `via`, its
connector, and `powered_by_product: null`, as on its record's own page. No field is added.

### 14.10 The lane and the cards on the page

**The lane.** Built by AECI-2344 in `apps/web/src/app/products/product-integrations-section.ts`.

**As built (AECI-2344, kept by the epic's orchestrator on 2026-12-03).**

1. **A Through lane is a second lane.** As on a page with a Via lane, a page with a Through lane
   puts its direct rows in their own "Direct integrations" card (§13.3). That also turns off the
   long-list category grouping on that page, as a Via lane does.
2. **The "Products" nav entry carries the tile count,** as the "Products built within" entry does (the "Extensions" entry until AECI-2382).
3. **The lane takes no `@defer` cut.** Every row renders in both views. The lane is short, and the
   cut is spent on the direct and Via rows only.
4. **A hidden platform is no family on the public page.** Every family read names a visible
   platform only. A module whose platform AECi hid shows no "Part of" card, no lane and no list, and
   reads as an ordinary product.

**The facts card at zero on a module (ruled by Chris on 2026-12-03).** A module with no rows filed
on it whose lane has rows keeps the zero figure. The sentence "We have no integrations for
{product} on record" is replaced by "No integrations are filed on {product}." and a link to the
lane, `#integrations-through`: "{N} reach it through {platform name}." The singular and plural are
two message ids, as the §13.7 reach line's are (`@@shared.figure.zero.integrations.through.one`,
`@@shared.figure.zero.integrations.through`). The caveat stays. The sentence names the platform and
never the word "platform". "Know of one?" stays off in this state. The meta description is
unchanged. Built in `aec-figure` (`through` input) and `product-facts-card.ts`.

- **Placement.** Inside `#integrations`, after the direct lane and every Via lane, before the §13.7
  reach line. Hidden when the array is empty.
- **Shape.** One `IntegrationGroupCard`, as a Via lane uses. The heading is "Through {platform
  name}", built in TypeScript beside the Via label, with id
  `@@products.detail.body.integrations.lane.through.named`. The card's trailing link goes to
  `/products/{platformSlug}`. The sub-count reads "N integrations", from the lane's own length.
- **Rows.** The same card and table row components as the other lanes. Direction and partner are
  framed relative to the filed-on record. A row filed on a sibling adds a muted meta line "On
  {sibling name}", because the lane title names only the platform.
- **The row link** goes to `/products/{filedOnSlug}/integrations/{partnerSlug}` (ruling 11). No pair
  page and no sitemap URL is added.
- **"Via {connector}" groups inside the lane (AECI-2407, ruled by Chris on 2026-12-07).** Each
  lane row is routed by `routeIntegrationLane` (§13.2), the rule of the section's own lanes.
  - **Plain rows first,** as before: the rows it lists flat, a Convention A row among them, in
    the server's order (§14.8 "Order").
  - **Then one "Via {connector}" group per connector,** a nested `IntegrationGroupCard` with
    an `h4` heading inside the lane card. It is built by `splitIntegrationLanes`, the section's
    own Via grouping (`throughPlatformLanes` in `through-lane-grouping.ts`). So it orders as
    a Via lane does: row count, then connector name, the unnamed "Via a connector" group last
    (§13.2(c)). Rows are A to Z by partner name, then edge name, then id. The group carries the
    connector's logo and a "View product" link to its page, as a Via lane does. Its cards take
    an `h5`. Its region is named by the lane heading, then its own (`contextHeadingId`), so it
    never repeats the name of the section's own Via region for the same connector.
  - **A row is framed on the record it is filed on** and links that record's pair page. A
    collapsed Via row collapses on the filed-on record and the partner, never across records,
    so each row keeps one pair page. A row filed on a sibling shows "On {sibling name}".
  - **The lane count** on the lane card counts the plain rows and every group's rows. Each
    group shows its own count. Under a filter each reads "n of m".
  - **The filter** narrows the lane through `filterIntegrationLanes`, the section's own
    filter: the plain rows and every group, and a search for a connector's name keeps its whole
    group. A group no row passes drops, and the lane drops when nothing passes. The panel's
    options and the "Showing n of m" line still read the page's own Direct and Via rows only.
  - **The facts-card pointer** ("{N} reach it through {platform}") counts the whole array, so
    it includes the pairs. A named connector's pairs never collapse (one pair per connector
    and endpoints, a unique index), so the pointer and the lane card agree. They could differ
    only for two unnamed `iPaaS` rows filed on one record to one partner.
  - A row in the unnamed group is an `integrations` row, so §14.8 step 7 hides it by the
    plain rule.
- **Outside every count.** The lane is not in the §13.3 lane sum or the "Showing n of m" line. It is
  not in the facts-card figure, the wheel, the meta description, closest matches (§11.3) or
  `LOCKSTEP_SITES`. This is the §13.7 reach line's carve-out, applied to a list.
- **The filter panel narrows the lane as it narrows every other lane.** Chris ruled this on
  2026-12-03 under the Same-Behavior Rule (`DESIGN.md`). A shared row is tested by the same
  predicates as a direct row. The panel's options are still computed from the direct and Via rows
  only, so a shared row adds no option. The "Showing n of m" line still counts the direct and Via
  rows only. The lane card shows its own count of the rows that pass the filter, and the lane hides
  when none pass.
- **The under-review count counts the lane's markers.** `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5.8 makes
  that count equal the markers the page renders, and a hidden value in a shared row renders one.
- **A lane row carries its corrections and counts toward the note (AECI-2344, orchestrator decision
  on 2026-12-03).** A lane row behaves like a direct row. The `integrationCorrectionsQuery` key
  widens to the module family as the hides key does, inside the same batch, so a lane row carries
  AECi's still-true corrections. "About this listing" shows "Each integration's page says who
  maintains it." when any direct, Via or lane row carries a caption or a correction.
- **The section renders when only the lane has rows.** The "has integrations content" predicate in
  `apps/web/src/app/products/product-detail.ts` gains the lane.
- **Copy.** Every string goes through `i18n` or `$localize`. Light theme only.
- **The lane opens with a help line (AECI-2380).** The first thing in the card's panel is one
  muted sentence: "These rows match a type of data {product} holds. They are not confirmed for
  {product} itself. Read how these rows are chosen." The last words link the help page's
  "Integrations "Through" a platform" heading, in the same tab, with the in-text link recipe
  (`DESIGN.md`, the Link Treatment Rule). It never says "platform" in its words.

**The help link on the four relations (AECI-2380).** "Built within", "Part of", "Products on
{product}" and "Products built within {product}" each carry the same sentence: "Read how we link
products." The last four words link the help page's "Two kinds of link, and one case we do not
link" heading, in the same tab, with the in-text link recipe. One component draws it,
`ProductRelationHelp` in `apps/web/src/app/products/product-relation-help.ts`, which also holds
the page path and both fragments. Its spec fails when the page moves or a heading id changes.

- On the two body sections the sentence ends the lead paragraph, in the lead's own type.
- On the two facts-card groups it is a muted 13px line under the card. When both show, only "Part
  of" carries it, so the sidebar shows the line once.
- Anchor reference: the "Part of" card's own "See {platform}'s integrations." line, an in-text
  link at the end of a muted help sentence. No new anchor site: Faire, as for the cards.
- "Built within" takes the link too, so the four relations behave alike. Its card predates this
  epic, and Chris may still rule it out.

**The empty state.** A module may have no direct or Via rows while the lane has rows. Then the
empty box reads one sentence in place of "No integrations recorded yet": "No integrations are
recorded for {product} itself. The ones below run through {platform}." The correction link stays.
With no shared rows either, the empty state is today's.

**The "Part of {platform}" group on a module page.** It sits in the facts card
(`apps/web/src/app/products/product-facts-card.ts`), under "Built within" when both show.

- A label "Part of", then one linked platform card in the "Built within" card shape.
- "Data it holds": the module's effective list as chips. Omitted when empty.
- One line naming the platform's shared data: "Shares {names} with every {platform} product. See
  {platform}'s integrations." It links `/products/{platformSlug}#integrations`. The names join as
  prose ("projects and directory"). Omitted when the platform's list is empty.

**The "Products on {platform}" section on a platform page.** It is modelled on "Products built
within" (§13.3b, "Extensions built within" until Chris's ruling of 2026-12-04, AECI-2382).

- `id="modules"`, before every integrations section: after "How teams use it" and "What it syncs",
  before `#powered-integrations` and `#integrations`. Its section-nav entry reads "Products" and
  follows render order. Ruled by Chris on 2026-12-04: the products on a platform matter more than
  the platform's integrations. This deliberately differs from `#extensions`, which stays after the
  integrations sections (§13.3b). The section takes no `@defer`, as before.
- The heading reads "Products on {product}". A grid of linked tiles shows logo, name and vendor, A
  to Z by `textAsc`, then `id`.
- One sentence under the heading says what the products are, in the reader's terms. It never uses
  the word "platform". When the platform has a shared list, a second sentence names that data.
- No count in the heading. Omitted when the product has no modules.

### 14.11 Count invariants

- **Nothing in §13.5 changes.** `integration_count`, the vendor reach count, the owner count, the
  totals, the Algolia records and `LOCKSTEP_SITES` read no shared row. None reads the `kind` column.
  This addendum adds no lockstep site.
- **The lane count is its own.** It is the length of one array, shown on the lane card and, on a
  module at zero, in the facts card's link to the lane (ruled by Chris on 2026-12-03, §14.10). It is
  never added to `integration_count` or to the facts-card figure, which stays 0.
- **A shared row is counted once, on the record it is filed on.** That is ruling 5 seen from the
  counts. The platform's `integration_count` already includes the row.
- **Connector-delivered pairs change none of this (AECI-2407).** A pair in the lane is counted
  once, on its two endpoints and its connector, as before. `LOCKSTEP_SITES` is unchanged. The
  reach line and `reachable_pair_count` are untouched, and the reach subtraction still uses the
  page's own delivered partners only (§14.13).

### 14.12 Cache

Three parts. No new tag vocabulary.

- **(a) Embedded tags.** On a module page the product-detail resolver pushes `product:{slug}` for the
  platform and for every sibling (`sibling_module_slugs`). For every shared row it pushes
  `integration:{id}`, the partner's `product:{slug}` and the partner's `vendor:{slug}`
  (`CACHE_STRATEGY.md` §3 rules 2 and 10). A platform page pushes `product:{slug}` for every
  module tile. The API response cache tags the slugs in the body (ADR 0060). It reads `{ slug }`
  objects, so `module_of`, `modules`, each `filed_on` and each partner are tagged as they stand.
  `sibling_module_slugs` is a bare string list, so `apiCacheTags` tags it by name through the
  `PRODUCT_SLUG_LISTS` exception in `apps/api/src/lib/api-cache.ts`. That is why the body carries
  the sibling slugs.
  **Connector-delivered pairs (AECI-2407).** A pair in the lane also pushes `product:{connector}`
  through `pushConnector`, the helper a Via lane uses, because its group names and links the
  connector. The group shows no connector vendor, so no connector `vendor:` tag is pushed, as on
  a Via lane. The API response cache tags `via` with the other slug objects.
  **Known limit (AECI-2344).** `sibling_module_slugs` lists visible siblings only. When AECi unhides
  a sibling, its restore purges `product:{sibling}`, but a cached module page does not carry that
  tag yet. That page can miss the sibling's rows in its lane until its cache entry expires.
- **(b) Writers of rows and claims need no fan-out code.** Each already purges the `product:{slug}`
  of both endpoints. Part (a) puts every family member's tag on every module page. So an endpoint
  purge on the platform or a sibling reaches every module page in the family. The build issue
  checks this for each writer below. It adds one test per writer class that asserts both endpoint
  tags.

  | Class | Writers |
  |---|---|
  | Promote | the ingest's post-commit hook (`edgeProductSlugs`, `CACHE_STRATEGY.md` §3 rule 4b). For an evidenced pair it purges both endpoints and the connector (AECI-2407, `promote.spec.ts`) |
  | Vendor | `vendor-integration-create`, `vendor-integration-edits`, `vendor-integration-claims`, `vendor-integration-links`, `vendor-integration-retire` through `integration-retire-write`, `vendor-attestations`, `vendor-owner-flows`, `vendor-contests` (accept) |
  | AECi | `admin-contests`, `admin-integration-owner`, `admin-flow-corrections`, `admin-field-overrides`, `admin-field-hides`, `admin-listing-hide` |
  | Retraction | `retract-product.ts` and the retraction consumer |

  A writer that does not purge both endpoint tags is fixed in that writer, not worked around here.
  AECI-2343 fixed `retract-product.ts`, which purged the other endpoint only for evidenced pairs.
  **One exception stands:** the retraction consumer in `scripts/ops/2026-09-retraction-consumer`
  enqueues no purge. It prints the tags for the operator to purge by hand. Tracked in AECI-2352.
- **(c) A link or list change purges the family.** A promote that writes a product purges its
  post-commit parents of every kind. For a module it also purges the siblings, through the widened
  `extensionHostSlugs` (§14.3). The admin link route (§14.7a) purges the old platform, the new one,
  and both families. A list write purges the product itself, which reaches every page that carries
  its tag. A removed link needs nothing more, because the old family's pages still carry the
  module's tag.
- **Chunking.** Any new emission sends at most `CACHE_PURGE_QUEUE_MAX_TAGS` (100) tags per message.
- **Tag budget.** A module page adds one tag per family member and about three per shared row. The
  AECI-2025 rules apply unchanged. A dropped `integration:` tag is Tier A. A dropped `product:` tag
  is Tier B.

### 14.13 Readers that do not read shared rows in v1

Stated so a reviewer can check them:

- The vendor page and its product list.
- My stack (`MY_STACK_SPEC.md`).
- Vendor Performance (`VENDOR_PERFORMANCE_SPEC.md`).
- The vendor portal integrations tab. The §14.7b read is the portal's only view of shared rows.
- Data-quality checks.
- Search and Algolia, the sitemap, IndexNow and the recrawl queue.
- The pair page, closest matches (§11.3) and the empty-pair template (§11.4).
- The §13.7 reach line. A module's "N more pairs reachable via connectors" never inherits its
  platform's reach. The catalogue lists the platform, not the module, so the number would
  overstate. `reachable_pair_count` is computed from the module's own mappings, less its own
  delivered partners (AECI-2407, the issue's open question, decided as recommended).

### 14.14 Legal impact and required text steps

**Verdict: `text`** (`docs/LEGAL_IMPACT_REVIEW.md` §2). Checked against the Terms of Service, the
Listing Accuracy Policy, the ranking page, the Plans page and the methodology page. No personal
data, billing or moderation behaviour changes. No promise is altered, so it is not `decision`.

Each step below belongs to a build issue. Code and text merge together, or the code waits.

| Document | What becomes wrong or missing | Step | Issue |
|---|---|---|---|
| Terms of Service, "How listings are sourced" | "Those fields are marked on the page as maintained by that vendor, with the date it last updated them." A vendor-written list with no caption makes it false | A "Data it holds" group line in the "About this listing" panel, reading `data_objects_edited_at` through `apps/api/src/lib/field-captions.ts`. A matching entry in `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5.8. No Terms text change | AECI-2344 |
| `/docs/trust/how-ranking-works` | "A product page" states the order of each list. The lane and "Products on {product}" are new lists with no stated order | Two sentences, and a version bump (`ranking-page-versions.ts`, a new archive file) | AECI-2346 |
| `apps/web/src/content/methodology.md` | It does not say a module page shows rows filed on its platform | One line | AECI-2346 |
| `docs/getting-started/reading-an-integration-page.md` | "On a product's page" does not describe the lane | One line | AECI-2346 |
| `docs/vendors/editing-profile-and-products.md` | It lists every editable field | Add the list. Built by AECI-2346. AECI-2345 added the warning, the save-time preview and "Clear the list" when its UI shipped | AECI-2346, AECI-2345 |

This addendum's PR edits no legal or help content.

**As built (AECI-2346, 2026-12-03).** Every AECI-2346 row above is built, and the Terms of Service text is unchanged.

- **The help page** is `/docs/getting-started/extensions-and-modules`, "Extensions, modules and shared integrations", a General page. It names Member as a kind we do not link, never as a live "Included in" label. It names no product as a module until AECI-2347 seeds the first links (Chris, 2026-12-03). Since AECI-2380 the public product page links it from "Built within", "Part of", "Products on", "Products built within" and the Through lane (§14.10).
- **`/docs/trust/how-ranking-works` is version 1.3,** not a fold into 1.2, because 1.2 reached production on 2026-11-30. 1.3 states the order of the lane, of "Products on {product}" and of the "Data it holds" chips. It says the wheel and the long-list category groups leave out the lane, and that the data list never changes where a listing appears. 1.2's file is frozen by hash, which Chris approved on 2026-12-03.
- **`/methodology`** gains the lane paragraph under "What we list", "Data it holds" as a caption group, and the data list beside the Free-plan edit list.
- **`reading-an-integration-page`** describes the lane under "On a product's page".
- **AECI-2345's help text (2026-12-03).** "The data a product holds" in
  `docs/vendors/editing-profile-and-products.md` now describes the save-time preview, the "Hidden
  by your own integrations" notice and "Clear the list", in the portal's own words. It names no
  product as part of another. The portal's Data tab links the page with the vendor guide's
  "Learn more" link (`aec-vendor-docs-link`).
- **The vendor guide** gains "The data a product holds" on `editing-profile-and-products` and the Data tab on `your-dashboard`.
- **Links to the help page.** The portal's Data tab links it with `aec-vendor-docs-link` (AECI-2345). The public product page links it from the four relations and the Through lane (AECI-2380, §14.10).
- **Named examples restored after seeding (AECI-2340, 2026-12-07).** AECI-2347 seeded the Procore and Autodesk Forma links, and production shows them. The sentences held back on 2026-12-03 are back, each checked against `/api/products/<slug>` first. The help page names Procore Quality & Safety and Autodesk Forma Takeoff as modules and "Through Procore" as a group title. `reading-an-integration-page`, `/methodology` and `editing-profile-and-products` say "such as a module of Procore". The help page's "Through" section gains a worked example: GCPay's integration with Procore matches Procore Project Financials on Change Orders and Invoices & Payments. It also gains a case that does not appear: DroneDeploy's integration with Procore moves only data Financials does not hold. No row count is stated, and neither Procore Pay nor Procore Analytics is named. `/docs/trust/how-ranking-works` is unchanged and stays at 1.3.

**As built (AECI-2407, 2026-12-07).** Connector-delivered pairs join the lane.

- **Verdict: `text`** (`docs/LEGAL_IMPACT_REVIEW.md` §2). The ranking page's **Through** bullet
  states no order for the new "Via" groups. No input a plan buys decides membership: the family
  link is AECi's, the data list is a Free-plan field, confirming flows is on every plan, and a
  Sync Service adds pairs on any plan. A pair an endpoint vendor removed (§11e) is not live, so
  it shows in no lane, and the Listing Accuracy Policy's "taken off the public site at once"
  stays true. No agreement text changes.
- **`/docs/trust/how-ranking-works` is version 1.4.** 1.3 is frozen by its hash. 1.4 adds one
  sentence to the **Through** bullet: the connector groups come after the other rows, in the
  order of the section's connector groups.
- **Help text.** `extensions-and-modules` gains "Integrations a connector delivers" and a worked
  example (Rivets Sync, QuickBooks Online and Procore Project Financials, shown on Procore
  Resource Management under "Via Rivets Sync"). Its AECI-2406 bullet that said rows grouped
  under "Via" are not listed under "Through" is removed, and the own-integration bullet states
  the connector hide rule. `reading-an-integration-page` and `/methodology` gain one sentence
  each. The vendor guide's "The data a product holds" names the connector in the preview and
  warning lines.

### 14.15 Scope today and known data state

- **Procore and its modules.** AECI-2347 names the modules and seeds their lists. Live since
  2026-12-07: Project Management, Project Financials, Quality & Safety, Preconstruction and
  Resource Management. Procore Pay is an extension of Project Financials, and Procore Analytics is
  not linked (Chris's rulings on AECI-2347).
- **Autodesk Forma,** with Autodesk Forma Build (`autodesk-build`), Data Management and Autodesk
  Forma Takeoff (`autodesk-forma-takeoff`). Read from the review app on 2026-12-03. AECI-2347
  confirmed the Data Management slug, `forma-data-management`, live since 2026-12-07. Takeoff's
  "Through Autodesk Forma" group is empty today, because no live platform row moves quantities.
  So the help page's worked example uses Procore.
- **Microsoft 365 and Google Workspace stay unlinked.**
- **Connector endpoint rows (AECI-2406, read from production on 2026-12-07).** Ten live rows
  in the two families are filed with a connector as an endpoint. After §14.8 step 3 they reach
  these lanes. Project Financials gets Aquifer, DataBlend and Kroo Connector. Project
  Management gets Aquifer and Kroo Connector. Resource Management gets DataBlend. Autodesk
  Forma Build gets 360 Sync, filed on Forma Data Management. The rows with no public data
  objects reach no module, CDE Sync on Procore among them. Their data is a review-repo fix under
  AECI-2327.
- **Connector-delivered pairs (AECI-2407, predicted from the public API on 2026-12-07).** 39
  placements across 7 modules, by the new hide rule. None is hidden. The old rule would have
  hidden 2, both on Autodesk Forma Build.

  | Module | Pairs under "Through" | By connector |
  |---|---|---|
  | Procore Resource Management | 15 | Agave ERP Sync 8, Rivets Sync 4, Flexspring 2, SyncEzy 1 |
  | Procore Project Financials | 6 | Zapier, Flexspring 2, PlusApps, Dropbox Sign, SyncEzy |
  | Procore Quality & Safety | 3 | SyncEzy 2, ProjectReady WorkBridge 1 |
  | Procore Project Management | 2 | Zapier, PlusApps |
  | Procore Preconstruction | 0 | |
  | Forma Data Management | 8 | Workato 3, and one each of five others |
  | Autodesk Forma Build | 5 | Workato 2, and one each of three others |
  | Autodesk Forma Takeoff | 0 | |

  Agave's 8 pairs are filed on Project Financials today and show on Resource Management.
  Chris ruled on 2026-12-07 that they move to the Procore platform record after this ships.
- **An existing extension row for a future module converts in one push.** The payload drops the
  parent from `extensionOf` and sends it as `moduleOf`. The scoped extension delete runs before the
  module insert in the same batch, so the primary key never collides.
- **A stored row between a module and its own platform breaks ruling 13.** The page renders it in
  the direct lane as stored, as §13.3b does for `extractus-by-smoothx`. It never enters the shared
  lane. AECI-2347 retires such rows upstream.

### 14.16 Issue map

| Subsection | Issue | Repo |
|---|---|---|
| §14.2, §14.6 (the sender) | AECI-2342, `REVIEW - `: review app kind field and payload sender | review |
| §14.3, §14.4, §14.6, §14.7a, §14.11, §14.12 | AECI-2343: schema, promote ingest, admin link route, cache | this |
| §14.5, §14.8, §14.9, §14.10, §14.14 (the caption) | AECI-2344: product-detail lane and cards | this |
| §14.7, §14.7b | AECI-2345: vendor portal editor and hidden-row warning | this |
| §14.14 (help, methodology, ranking page) | AECI-2346: help page | this |
| §14.2, §14.15 | AECI-2347, `REVIEW - `: playbook and seed | review |
| §14.2 (classification) | AECI-2349, `REVIEW - `: AI helper, later | review |
| §14.8 step 3 (connector endpoint rows) | AECI-2406 | this |
| §14.8 steps 4 and 7, §14.10 Via groups, §14.12(a) connector tag (connector-delivered pairs) | AECI-2407 | this |

### 14.17 Rulings on the questions this addendum raised

1. **The filter panel acts on the lane.** Ruled by Chris on 2026-12-03 (§14.10).
2. **Two shared rows to the same partner,** one filed on the platform and one on a sibling, both
   show, one card per row, as the direct lane does. Each is a different record with its own pair
   page. Decided in AECI-2341.
3. **The Plans page does not name the list.** Its Free bullet stays as it is, so no Plans version
   bump is needed. The help page in §14.14 lists every editable field. Decided in AECI-2341.
4. **Proposal accept applies `moduleOf` and `dataObjects`,** so a proposed module does not land
   unlinked. Decided in AECI-2341.
