# AEC Integrations — Stage 2: Integration Attestations & Conflict (build spec)

**Version:** 1.0 — **build contract** for the AECI-514 epic
**Date:** August 2026 (epic review / kickoff 2026-08-14)
**Spec parent:** `docs/STAGE_2_SPEC.md` §2.4 (scope outline) — **this doc supersedes it as the build contract**
**Inherits from:** `docs/STAGE_1_5_SPEC.md` §3 (the claim/attestation model), `docs/STAGE_2_VENDOR_PORTAL_SPEC.md` (the vendor seam this builds on)
**Base branch:** `aeci-514` (long-lived epic integration branch — see §1.4)

> **Data-layer note (ADR 0065, superseding ADR 0016 for the database path when the flip merges; ADR 0017).** On the flip branch the application database is **PlanetScale Postgres through Hyperdrive, with Drizzle**. Supabase is **auth-only**. Every write in this epic goes through `getDb(env)`. A multi-statement write is one `runBatch(db, [...])` call that includes its `audit_log` row (the §26.1 invariant of `STAGE_1_SPEC.md`). `runBatch` runs one SERIALIZABLE transaction and retries it up to 3 times on SQLSTATE 40001 or 40P01. A batch guard aborts it by raising SQLSTATE `AE001`. There is **no RLS on app tables**. Authorization is the 3-layer Worker model in `docs/AUTH_AND_RLS.md`. Production still runs on D1 until the cutover. D1 notes below are the record of why a rule was written. (2026-12-23, AECI-2639, draft for the Postgres flip pending AECI-2600)

---

## 1. Overview & the launch model

Stage 1.5 shipped the claim/attestation spine **AECi-seeded and dormant**: `attestations.source`
reserves `vendor_a`/`vendor_b`, `introduced_at`/`deprecated_at` ride unused, and `computeAgreement`
can only ever return its `unverified` branch because AECi does not vote (the **AECi-never-red**
rule, `STAGE_1_5_SPEC.md` §3.4). AECI-513 shipped the vendor portal on 2026-07-25. **This epic is
where a vendor's word finally enters the model.**

The reader-facing invariant that governs every decision below is `STAGE_2_SPEC.md` §8.1(4):
**one-sided states are visibly labeled — absence of a vendor attestation is never rendered as
agreement.** Everything in §4 exists to make that structurally true rather than a copy promise.

**Capability gate.** Attestation authoring is a **Verified-vendor** capability (`STAGE_2_SPEC.md`
§8.1(3)). It gates **capability only, never ranking, placement, or badge trust** — no
pay-for-placement. **As built (AECI-623):** the gate is the `attestation.author` capability
(`STAGE_2_PAID_TIERS_SPEC.md` §3.3(a), §4), and a miss is `403 ENTITLEMENT_REQUIRED`. Since the
2026-10-14 ruling it is per product on every write: the version writes check the versioned
product, and the claim attestation writes check the caller's own endpoint product, through
`requireProductCapability`. A co-owned product counts only for the vendor whose billing account
holds its subscription. This epic originally read the `vendors.verified` mirror through a
placeholder, `assertVerifiedVendor`, which answered `403 FORBIDDEN`; that placeholder is deleted.

> **Amended 2026-11-24 (AECI-2038): confirming data flows is on every plan.** Chris ruled that confirming data flows is accuracy, not promotion (ruling 5 on epic AECI-2035, no counsel question). `TIER_CAPABILITIES.unclaimed` now holds `attestation.author`, so a Free endpoint vendor confirms, denies, clears and adds data flows exactly as a Managed one does. The three claim attestation writes keep the gate, so an unknown tier still fails closed. Product versions stay Managed: the three §8 version writes moved to `product.versions.edit` (`STAGE_2_PAID_TIERS_SPEC.md` §3.1). A Free product's attestation may still stamp a version that already exists. The "Verified-vendor capability" sentence above is superseded. Authority is unchanged: only an endpoint vendor attests, and connector-powered edges stay refused (§14; a Sync Service's own authority is AECI-2039). §4's agreement engine needs no change, and the "Residual risk" in `STAGE_2_SPEC.md` §8.1(3), that coverage skews toward payers, is closed.

### 1.1 Issue map & critical path

This doc is the contract for the AECI-514 sub-issues. Each opens with
`**Spec section:** §X (docs/STAGE_2_ATTESTATIONS_SPEC.md)` — the canonical form in `docs/linear-issue-conventions.md`. (The older doc-name-first spelling survives in existing issues and still resolves; write new ones this way.)
**The subsection numbering below is load-bearing — do not renumber without updating the issues.**

| Anchor | Issue | Surface |
|---|---|---|
| §2 | AECI-603 | Attestation authority + claim provenance schema (**migration 1**) |
| §3 | AECI-604 | Promote coexistence — stop clobbering vendor attestations |
| §4 | AECI-605 | Agreement engine: `single_source` + the conflict / one-sided read path |
| §5 | AECI-301 | Vendor attestation authoring API (`/api/vendor/*`) |
| §6 | AECI-606 | Vendor portal — Integrations / attestations tab |
| §7 | AECI-302 | Detector + notification pipeline (email-only) |
| §8 | AECI-607 | Product-version model (**migration 2**) |
| §9 | AECI-303 | Version-diff timeline + per-product version selectors |
| §10 | AECI-608 | Docs: attestation authz + API/schema contract sweep |
| §13 | AECI-616 | Maintenance marker: real `last_reviewed_at` + vendor-maintained branch (**migration 3**) |
| §13.9 | AECI-981 | Every vendor-authorized catalog write transfers maintenance; the promote review-signal fence (Stage 2.1, not an AECI-514 sub-issue) |
| §14 | AECI-705 | Connector-powered edges are not attestable (gate over the shipped epic; no migration) |
| §6.2 | AECI-961 | The outcome contract: what each position does next, and the `claim-denied` widening of §7.1 (no migration) |

**Build order.**

```
§2 authority + schema (603) ──┬─→ §3 promote coexistence (604)
                              ├─→ §5 write API (301) ──→ §6 dashboard tab (606)
                              └─→ §7 notification pipeline (302)

§4 agreement engine (605) ──── independent of §2; MUST land before §5 is enabled in
                               any public environment (see the gate note below)

§8 product-version model (607) ──→ §9 version-diff UI (303)

§10 docs sweep (608) — runs alongside

§13 maintenance marker (616) ── needs §5's write path to light its vendor branch

§14 connector gate (705) ────── a review-and-gate pass over §2/§5/§6/§7 once all
                                four had shipped; MUST land before Stage 2 launch
```

> **Release gate.** §4 changes what a *reader* sees. §5 is what first creates a vendor
> attestation. Shipping §5 before §4 would render a single vendor's self-assertion as
> "Vendor-confirmed" on the public pair page — the exact failure §8.1(4) forbids. **§4 must be
> merged to `stage-2` before §5 reaches staging.** §4 needs no vendor data to build or test: the
> engine's non-`unverified` branches have been unit-tested against synthetic vendor attestations
> since AECI-300.

### 1.2 Schema deltas — **three deliberate migrations**

`STAGE_2_SPEC.md` §2.4 claimed this epic needs **no migration**. That was true of the *agreement
engine* (computed-not-stored) and remains true of the `vendor_a`/`vendor_b` sources. It is **not**
true of the epic as scoped at kickoff: two decisions (§1.3(1) and §1.3(3)) each require schema, and
§13 (AECI-616, added after kickoff) requires a third. §2.4 has been corrected. All three migrations
are **additive** — no column is dropped or retyped, so they are safe to apply ahead of the code that
reads them (`docs/migrations.md`: edit `apps/api/src/db/schema.ts` → `pnpm db:generate` →
`wrangler d1 migrations apply` at the time; `pnpm db:migrate:pg` on the Postgres flip branch).

**Migration 1 (§2)** — claim provenance + attestation authority:

| Table | Change |
|---|---|
| `claims` | `+ origin TEXT NOT NULL DEFAULT 'aeci'` CHECK `IN ('aeci','vendor')` |
| `claims` | `+ created_by_vendor_id TEXT NULL` → `vendors(id)` `ON DELETE SET NULL` |
| `attestations` | `+ attested_by_vendor_id TEXT NULL` → `vendors(id)` `ON DELETE SET NULL` |
| `attestations` | `+ retracted_at TEXT NULL` (supersession — **not** the version stamp, see below) |
| index | `+ attestations_slot_key` — **partial unique** on `(claim_id, source)` `WHERE retracted_at IS NULL` |
| index | `attestations_active_idx` predicate changes `deprecated_at IS NULL` → `retracted_at IS NULL` |

**Migration 2 (§8)** — the product-version model: a new `product_versions` table plus
`attestations.introduced_version_id` / `deprecated_version_id`. **Shipped as `0008_slim_iron_lad.sql`,
renumbered to `0017` by AECI-619 and to `0022_slim_iron_lad.sql` by AECI-750** (see §1.4), and the two `ALTER`s are
hand-authored for the reason §2.5 documents; see §8.4.

**Migration 3 (§13)** — the maintenance marker: `last_reviewed_at` + `maintained_by` on `vendors`,
`products`, and `integrations`. Shipped as `0023_chilly_joseph.sql`, additive, **hand-authored for
the reason §2.5 documents** — see §13.4. Scoped in after this section was originally written
(AECI-616 postdates kickoff), which is why several docs briefly said "two"; AECI-608 swept that.

> **⚠️ `deprecated_at` is a version stamp, not a retraction — the shipped schema comment says
> otherwise.** `STAGE_1_5_SPEC.md` §3.3 defines `introduced_at`/`deprecated_at` as **version
> stamps for the Stage 2 timeline** ("this flow existed until …"). But `schema.ts`'s
> `attestations_active_idx` comment reads *"partial on the dormant version stamp so Stage 2 can
> retire an attestation without deleting its history"* — i.e. it treats `deprecated_at` as
> retirement. Conflating the two would make an attestation vanish from the read path the moment a
> vendor records that a data flow was deprecated in v6, which is the opposite of what §9 needs.
> **§3.3's definition wins** (AECI-303 depends on it). Supersession gets its own column,
> `retracted_at`, and the index predicate moves onto it.

### 1.3 Decisions taken at the epic review (2026-08-14, Chris)

Promoted into `STAGE_2_SPEC.md` §8.4; restated here because they are the contract.

1. **Vendors may CREATE claims, not just attest to AECi-seeded ones.** A vendor knows its own
   integration surface better than AECi's curation does; attest-only would cap coverage at what
   AECi happened to seed. Cost: claim provenance (`claims.origin`) and the §3 promote carve-out.
2. **Attestation authority derives from product ownership** (§2.1), never from anything the client
   sends — the AECI-520 `vendor_id`-scoping invariant, extended to a two-slot model.
3. **A real product-version model is added** (§8). The dormant date stamps alone cannot express
   "source-version × target-version", which is what AECI-303 asks for; there is no version entity
   anywhere in the schema today.
4. **Notifications ship email-only** (Resend) with cron-driven detectors and an in-portal list.
   Live in-portal delivery is AECI-516; nothing in this epic waited on it, and nothing it shipped
   changes. *(**Transport resolved 2026-08-19** — `STAGE_2_SPEC.md` §8.6 / ADR 0023 /
   `docs/STAGE_2_REALTIME_SPEC.md`: **scoped client revalidation**, not Durable-Object WebSockets or
   SSE. New nudges appear in-portal within one poll interval and surface as a session-scoped count,
   never a banner; **email stays the primary channel**. That §7 is cron-driven and daily is in fact
   the load-bearing input to that decision — a socket would have delivered a 24-hour-stale event
   with 50 ms of transport latency.)*
5. **`confirmed` requires two *distinct vendor identities*** — a `single_source` state is added so
   one vendor's affirmation is never rendered as bilateral agreement (§4).
6. **Notification dedupe uses `audit_log` as the ledger** — no notifications table (§7.3).
   *(As built, 2026-10-01 (AECI-1202, AECI-1204; ADR 0038): `audit_log` is still the portal ledger.
   Email dedupe is now the separate `notification_sends` send ledger, and the per-seat mute is
   `notification_preferences` (`DATABASE_SCHEMA.md` §9.9 and §9.10).)*

### 1.4 Branch model

`origin/aeci-514` is a **long-lived epic integration branch** (= `stage-2` + this kickoff commit).
Every sub-issue branches from and PRs into **`aeci-514`**, not `stage-2` — each sub-issue has to
*update this doc*, and this doc does not exist on `stage-2`. When the epic completes, `aeci-514`
merges to `stage-2`. **The Linear issue template's `**Base branch:** stage-2` line is stale for
this epic; the sub-issue descriptions override it.** (Same model as AECI-513 / `aeci-513`.)

#### As built: the `main` reconciliation (AECI-619, 2026-08-18) — **done**

At kickoff `stage-2` was 22 commits behind `main`, and this section carried a ⚠️ blocking §3 until
that was reconciled. It has been, as its own tracked task (AECI-619), in two merges:
`main → stage-2`, then `stage-2 → aeci-514`. By landing it was **29 commits / 79 files** touched on
both sides. **AECI-604 is unblocked.**

**The resolution rule, recorded because the next epic branch will need it:** `stage-2` wins on cache
architecture (ADR 0020 / WC-1…WC-11), `main` wins on promote structure (ADR 0021 / AECI-563, 571,
568). Neither branch was a superset. `promote.ts` was where they met head-on — `main` had rewritten
it (`createPromoteHandler` → `runPromoteIngest` + `dispatchPromoteHooks` over a `PromoteRunCtx`)
while still purging over HTTPS with `CF_PURGE_API_TOKEN`, which `stage-2` had **deleted** in WC-10.
`main`'s structure was kept and `purgeAfterPromote` re-implemented as a `CACHE_PURGE_QUEUE` enqueue;
`stage-2`'s claimed-vendor write block (AECI-520) was then re-applied onto the new ingest by hand.

**Migrations were renumbered.** `main` had reached `0015`, so this epic's two migrations moved:
`0006_lyrical_leper_queen` → **`0016`**, `0008_slim_iron_lad` → **`0017`**. The `0007` reservation
(§8.4) was never needed in the end, but it cost nothing. Critically, this was **not** the three-file
rename `docs/migrations.md` §0 describes — across a ten-migration gap the snapshots had to be
*regenerated* against the merged schema, with the hand-authored SQL bodies swapped back in, or the
newest snapshot would have omitted every table `main` added. That doc now carries the distinction.
`aeci-515` still holds a `0006` and takes `0018`+ when it reconciles.

**Six defects surfaced that were not merge conflicts** — each a place where the two branches were
individually correct and jointly wrong. Recorded because they are the class of thing a conflict-free
merge hides: `wrote` counting `promote.blocked` audit rows (a fully-blocked promote claimed a write);
`vendorEditableData` still writing `verified`, which AECI-520 made grant-only; `/trades` shipping
without the WC-3 resilience pair; duplicated `DD_*` keys in two workflow `env:` maps (invalid YAML);
three `stage-2` fixtures predating `main`'s `TaxonomyResponse.trades` / `VendorLinkSchema.verified`;
and a cache-HIT page-view spec driving a stub WC-3 had deleted. The §7 detector sweep also became a
first-class 11th cron (`AdminCronJob` / `CRON_SCHEDULES`), so it appears on `/admin/system`.

### 1.5 What already exists — reuse, don't rebuild

Verified against the tree at kickoff and **re-verified at close (AECI-608)** — every path below
still resolves, and the line numbers are refreshed to the epic's merge state. They are anchors, not
guarantees: check before editing.

- **Schema hooks** — `attestations.source` CHECK already allows `'aeci' | 'vendor_a' | 'vendor_b'`;
  `introduced_at` / `deprecated_at` columns present. `apps/api/src/db/schema.ts` (`claims` ~:469,
  `attestations` ~:523, and — added by §8 — `productVersions` ~:426). *(Kickoff cited ~:321 / ~:349;
  the shift is `main`'s tables arriving via the AECI-619 reconciliation, not a move.)*
- **Agreement engine** — `computeAgreement` / `computeSyncHeadline`, pure and unit-tested
  including the currently-unreachable `confirmed`/`conflict` branches.
  `packages/shared/src/agreement.ts`.
- **Pair read path, end to end** — `integrationPairConfig` → `toProductPairClaim` →
  `computeAgreement` → `toProductPairResponse`. `apps/api/src/lib/drizzle-helpers.ts`
  (`integrationPairConfig` ~:225, `toProductPairClaim` ~:995, `toProductPairResponse` ~:1077, and
  the shared `liveAttestationsWhere` §4 extracted at ~:168). Wire contract:
  `packages/shared/src/api/product-pairs.ts`.
- **Pair page render** — direction lanes + per-claim badge + provenance disclosure.
  `apps/web/src/app/products/products-pair.ts`, `agreement-badge.ts`, `claim-provenance.ts`.
  The badge **already carries `confirmed` / `conflict` copy** behind deliberately neutral styling.
- **The vendor write template** — `requireVendor()` + `sessionVendorId()` + one-`db.batch`
  write + `auditInsert` + `waitUntil(purgeTags + forwardAuditLog)` + the 404-not-403
  non-disclosure rule. `apps/api/src/routes/vendor.ts` is the file every §5 endpoint copies;
  `apps/api/src/lib/authz.ts` is the guard. **Since §8/AECI-607 those mechanics live in
  `apps/api/src/routes/vendor-shared.ts`** — `sessionVendorId`, `parseJsonBody`, `purgeTags`,
  `afterVendorWrite`, the audit source, plus `requireOwnedProduct()` (product-grain ownership,
  the sibling of §2.3's integration-grain `resolveAttestationSlots`) and `assertVerifiedVendor()`
  (the §1 capability gate; replaced by `requireCapability(c, 'attestation.author')` in AECI-623). **§5 imports them; it does not re-implement them.** *(As built: it
  did, and the only change it needed was an array overload on `afterVendorWrite`, because a
  claim write emits more than one audit row — §5.4.)*
- **`data_object` find-only resolution** — `loadDataObjectResolver` /`safeSlugify` in
  **`apps/api/src/lib/data-object-vocabulary.ts`**, shared by promote and §5 (extracted from
  `promote.ts` by AECI-301). §7's detectors should read the vocabulary through it too rather
  than re-deriving the slug-or-alias match.
- **Cache-Tag helpers** — `pairCacheTag(a, b)` / `sortedPairSlugs` (`apps/api/src/routes/promote-pair.ts`)
  and `cacheTagsForPromote` (`apps/api/src/routes/promote-cache-tags.ts`) already emit the exact
  `pair:{min}__{max}` tag the pair page sets. §5 purges through the same tag.
- **Cron → queue → consumer** — `apps/api/src/scheduled.ts` (ADR 0013): the cron enqueues, the
  queue consumer runs the job. Cron strings must stay **byte-equal** to `apps/api/wrangler.jsonc`
  `triggers.crons`. §7's detector sweep is a new entry in this pattern.
- **Resend client** — `apps/api/src/lib/email.ts`, fail-open, `EmailTemplate` +
  `docs/email.md` catalogue. §7 adds template ids here. Since AECI-1199 a template id is an entry in
  the notification registry, `apps/api/src/lib/notifications/registry.ts`, and `EmailTemplate` is
  derived from it. The catalogue is `docs/NOTIFICATIONS.md`, generated from the registry (AECI-1200).
- **`data_object` vocabulary** — frozen and closed (`docs/DATA_OBJECT_VOCABULARY.md`).
  Find-only resolution; **a vendor cannot mint a term** any more than promote can.

---

## 2. Attestation authority + claim provenance schema (AECI-603)

**Blocks §3, §5, §7.** Migration 1 (§1.2) plus the one helper every write path resolves through.

### 2.1 The authority rule — which slot is the caller's?

`vendor_a` / `vendor_b` are defined by `STAGE_1_5_SPEC.md` §3.3 as "the integration's endpoint-A /
endpoint-B vendors", where **A = `integrations.source_product_id`** and **B =
`target_product_id`** (§3.2). Product ownership lives in `product_vendors`. So, for a session
`vendorId` and an integration row:

| Ownership (`product_vendors` row exists for…) | Result |
|---|---|
| the integration's `source_product_id` | may attest **`vendor_a`** |
| the integration's `target_product_id` | may attest **`vendor_b`** |
| **both** endpoints | may attest **both slots** — but see the distinct-identity rule below |
| neither | **404**, not 403 |

**Ownership is necessary, not sufficient (AECI-705 / §14).** A second question runs immediately
after this one: *may this EDGE be attested at all?* A **connector-powered** edge — `powered_by_product_id`
set, or `mechanism_kind = 'iPaaS'` — answers no with a **403**, because neither endpoint built the
plumbing. It is deliberately not folded into the table above or into `ownedEndpointJoin`: that join
is the scoping predicate the AECI-627 freshness cursor must match exactly, and narrowing it would
silently change what a vendor's portal considers fresh.

**404, not 403** is the AECI-520 non-disclosure rule (`apps/api/src/routes/vendor.ts` header): a
vendor must not be able to probe for the existence of another vendor's integration. The check runs
**before** any other read or write, in its own wave, for the reason documented on
`createUpdateVendorProductHandler` — folding it into a `Promise.all` lets a validation error win
the race and answer a request that should have been a flat 404.

**The distinct-identity rule.** `product_vendors` is many-to-many and `profiles.vendor_id` is
many-to-one, so (a) one vendor can own *both* endpoints of an integration, and (b) two different
vendor accounts can own the *same* product and target the same slot. Consequences:

- **`confirmed` requires two distinct `attested_by_vendor_id` values** (§4). One company owning
  both endpoints can affirm both slots and will still render `single_source` — it is not a
  bilateral signal, and pretending otherwise would let a vendor manufacture "Vendor-confirmed" on
  its own intra-portfolio integrations.
- **One live attestation per slot**, enforced by the partial unique index
  `(claim_id, source) WHERE retracted_at IS NULL`. Two accounts on the same vendor overwrite each
  other's slot; two accounts on *different* vendors owning the same product is a data-quality
  problem for AECi, not something this epic resolves — the index makes last-write-win explicit
  instead of silently accumulating duplicate votes.
- **Supersession is retract-then-insert**, never `UPDATE` — both statements in the same
  `db.batch` as the audit row. The history stays append-only, which is what §9's timeline reads.

### 2.2 Claim provenance

`claims` gains `origin` (`'aeci' | 'vendor'`, default `'aeci'`) and `created_by_vendor_id`.
Invariants:

- `origin = 'vendor'` ⟺ `created_by_vendor_id IS NOT NULL`. Enforced in application code; a database
  CHECK across two columns is possible but keep it in one place (the §5 handler + a unit test).
- Existing rows backfill to `'aeci'` via the column default — every claim in the database at the time came from
  promote.
- `origin` is what §3 filters on so promote can replace AECi curation without touching vendor rows.
- **Provenance is not trust.** A vendor-created claim is *not* automatically more or less credible
  than an AECi-seeded one; it renders through the same §4 agreement states. `origin` exists for
  write arbitration (§3) and for the AECi ops view, not as a reader-facing badge.
  One exception gates visibility, never a label (AECI-1314). A vendor-created claim with no live
  `aeci` attestation and no live affirming vendor vote is withheld from every public read. Nobody
  stands behind it, so no badge would be true. The predicate is `isClaimPubliclyBacked` in
  `packages/shared/src/agreement.ts`. The claim returns once any company affirms it or AECi
  seeds it. The vendor portal and the §7 detectors still read it.

### 2.3 The helper seam

`resolveAttestationSlots(db, vendorId, integrationId)` in
**`apps/api/src/lib/attestation-authority.ts`** returns the caller's permitted slots for one
integration (or throws `notFoundError('integration', …)`), and a batched variant for the §5 list
endpoint that resolves slots for many integrations in one query. Every §5 write and the §7
detectors resolve through it — nothing re-derives the rule inline. Unit tests must cover all four
ownership cases in the §2.1 table plus the both-endpoints case.

### 2.4 Acceptance

- Migration 1 generated by `pnpm db:generate` and applied locally + to preview (the preview tier was retired 2026-10-10, AECI-1268); `schema.ts` is the
  source of truth and `docs/DATABASE_SCHEMA.md` is updated to match.
- The partial unique index rejects a second live attestation on the same `(claim_id, source)`.
- `resolveAttestationSlots` unit-tested across the ownership matrix.
- No behavior change on any public surface — this sub-issue is schema + helper only.

### 2.5 As built (AECI-603 — 2026-08-14)

Shipped as **migration 1 of two**: `apps/api/migrations/0021_lyrical_leper_queen.sql` (shipped as
`0006_*`, renumbered by AECI-619 — §1.4), generated from
`apps/api/src/db/schema.ts` (`claims` / `attestations` + their `relations`), plus the helper seam
`apps/api/src/lib/attestation-authority.ts` and its spec. Constraint coverage lives in
`apps/api/src/test/d1.spec.ts` (the harness applies the real migration files, so the CHECK, the
partial unique index and the SET NULL FKs are genuinely exercised). `docs/DATABASE_SCHEMA.md` §5a is
brought forward to match. Decisions taken at build that this section did not pre-specify:

- **The migration body is hand-authored, and it had to be.** drizzle-kit answers a new CHECK
  constraint on SQLite with a full table recreate — `PRAGMA foreign_keys=OFF` → `CREATE __new_claims`
  → `INSERT…SELECT` → `DROP TABLE claims` → `RENAME`. All three parts fail here: its
  `INSERT…SELECT origin, created_by_vendor_id … FROM claims` reads columns that do not exist yet
  (the statement errors outright); D1 does not support `PRAGMA foreign_keys = on|off`, only
  `defer_foreign_keys`; and with FKs enforced `DROP TABLE claims` fires
  `attestations.claim_id ON DELETE CASCADE`, deleting **every attestation in the database**.
  Separately, `ALTER TABLE … ADD COLUMN … .references()` emits a bare `REFERENCES vendors(id)` with
  **no `ON DELETE` clause**, silently dropping the SET NULL this section specifies. So: generate for
  the snapshot, then replace the SQL body with additive `ALTER`s. Drift-check still passes — it
  diffs `schema.ts` against `meta/0006_snapshot.json`, never the database — and a re-run of
  `db:generate` reports "No schema changes". The general rule is now recorded in `docs/migrations.md` §0.
- **The 404 is structural, not a branch.** `resolveAttestationSlots` runs one `INNER JOIN` of
  `integrations` against `product_vendors` scoped to the caller's vendor, so "this integration does
  not exist" and "you own neither endpoint" produce the *same empty result*. There is no code path
  that could distinguish them, which is stronger than remembering to return the same error from two
  branches. Pinned by a spec that asserts the two responses are byte-identical in shape.
- **Both endpoint ids come back with the slots.** `AttestationAuthority` carries `sourceProductId` /
  `targetProductId` alongside `slots`, because every §5 caller needs them anyway — for the
  `pairCacheTag` purge and for translating stored direction into the caller's frame — and re-reading
  the integration row would be a second D1 hop on the Worker.
- **The batched variant is vendor-keyed, not id-keyed.** `resolveAttestationSlotsForVendor(db,
  vendorId, { integrationIds? })`: omit the scope and it returns the caller's *entire* attestable
  surface, which is precisely what `GET /api/vendor/integrations` (§5.1) is. Passing ids scopes it.
  One private `loadAuthorities()` backs both entry points so the §2.1 table is computed in one place.
- **`slotsForOwnership(ownsSource, ownsTarget)` is exported** as a pure function. §7's detectors need
  the *inverse* lookup (slot → which vendors to notify), which is deliberately **not** built here —
  AECI-302 should build it on this function rather than as a second copy of the ownership table.
- **Provenance is a type, not a checked pair.** `claimProvenance(vendorId | null)` returns a
  discriminated union, so `origin='vendor'` without a vendor id is unrepresentable rather than
  merely rejected; `assertClaimProvenance()` is defence in depth for paths that assemble the two
  columns by hand, and raises **500 `INTERNAL_ERROR`** — a violation is a programming fault and must
  never be blamed on the caller. An empty-string vendor id resolves to `'aeci'`, not to a
  `'vendor'` row with no vendor.
- **`ON DELETE SET NULL`, not cascade, on both new FKs.** Losing a vendor row must not delete the
  claim or erase its historical assertion; the claim survives as an orphan for AECi to re-curate and
  the attestation stays readable by §9's timeline.
- **One three-line guard added to `promote.ts` — the only production code this issue touched.**
  `attestations_slot_key` is enforced against the *existing* writer too, so a payload repeating a
  source on one claim (nothing in `PromoteAttestationSchema` prevents it) would newly fail the
  **whole** `db.batch`, turning a duplicated vote into a 500 on the entire promote. The claims loop
  already collapses in-payload identity duplicates for exactly this reason; the attestation loop now
  does the same, first-occurrence-wins, with a regression spec. This is the "don't ship an index
  without the guard that keeps the current writer working" half of the change — the real
  replace-by-origin rework is still §3/AECI-604's.
- **Pre-flight before any tier with data.** `CREATE UNIQUE INDEX attestations_slot_key` fails if a
  tier already holds two live rows for one `(claim_id, source)`. Run against all four tiers on
  2026-08-14: **zero duplicates everywhere** — demo and production each carry 951 claims / 951
  attestations (a clean 1:1, since promote has only ever written one `aeci` row per claim); preview
  and staging hold none. Re-run before the epic merges, because the count moves with every promote:

  ```sql
  SELECT claim_id, source, COUNT(*) c FROM attestations
  WHERE retracted_at IS NULL GROUP BY 1,2 HAVING c > 1;
  ```

- **Applied to remote `aeci-app-preview` by hand — moot since the preview tier was retired
  (2026-10-10, AECI-1268).** When this shipped, CI applied migrations remotely for staging, demo
  and production only, so nothing migrated remote preview and it drifted silently (AECI-828 added
  a `migrate-preview` CI job). The preview tier, its remote D1 and that job are gone. Staging is
  the review environment and CI migrates it. See `docs/environments.md` "Operator steps after
  merge (AECI-1268)".

> **✅ Handoff to §4 (AECI-605) — discharged.** At the time of writing,
> `integrationPairConfig` (`apps/api/src/lib/drizzle-helpers.ts`) had **no `where`** on its
> `attestations` sub-query, so every attestation still reached `computeAgreement` — harmless while
> no code could create a retracted row, but a latent hole once §5 ships the retract endpoint.
> §4 closed it: both claim-loading read configs now apply the shared `liveAttestationsWhere`
> (`isNull(attestations.retractedAt)`), and `computeAgreement` re-checks `retractedAt` itself so
> the shared engine is safe for callers that assemble attestations another way. See §4.4.

**Why no public surface moved:** both read configs use an explicit column allowlist
(`claims: { id, direction }`, `attestations: { source, asserted, note, introducedAt, deprecatedAt }`),
so the new columns cannot leak into a response; and promote's inserts omit them, so SQLite applies
the `origin` default. Every pre-existing spec — including the promote and product-pair suites —
passes **unmodified**; the only test files this issue touched are the new
`attestation-authority.spec.ts` and four added cases in `d1.spec.ts` (`pnpm test:unit`: 72 files /
914 tests green in `apps/api`, 23 / 311 in `packages/shared`).

---

## 3. Promote coexistence — stop clobbering vendor attestations (AECI-604)

**Blocks §5 reaching any environment that promotes.** This is a **live defect**, not a new feature.

### 3.1 The defect

`POST /api/promote` replaces claims by wholesale delete-and-reinsert:

```
db.delete(claims).where(eq(claims.integrationId, integrationId))   // apps/api/src/routes/promote.ts ~:1295
```

Attestations cascade via `attestations.claim_id ON DELETE CASCADE`. The review app (bamako) only
ever emits `source: 'aeci'` attestations. So **the first re-promote of a claimed product silently
deletes every vendor attestation on it**, and — because the re-insert mints fresh
`crypto.randomUUID()` claim ids — churns every claim id even for claims whose identity triple
never changed.

No spec mentions this. It is the exact analogue of `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.2 ("claimed
vendors are not promote-writable") and needs the same treatment: **AECi keeps curating; the vendor's
word survives.**

### 3.2 Replace-by-origin semantics

Promote's merge-by-replacement stays, but scoped:

1. **Upsert claims by identity, don't delete-and-reinsert.** Use the existing
   `claims_identity_key` unique index `(anchor_id, data_object_id, direction)` — the anchor being the mechanism row in either delivered-tier table since AECI-721, and a **reachable** `connector_pairs` row since AECI-891 (2026-09-13), which the product promote arm never writes — as the
   `ON CONFLICT` target so a surviving claim keeps its id — and therefore keeps the attestations
   hanging off it. This alone fixes the id churn.
2. **Delete only AECi claims the payload dropped** — `WHERE integration_id = ? AND origin = 'aeci'
   AND id NOT IN (<upserted ids>)`. Vendor-origin claims are never in the payload and are never
   deleted.
3. **Replace only AECi attestations** — `DELETE FROM attestations WHERE claim_id = ? AND source =
   'aeci'`, then insert the payload's. `vendor_a`/`vendor_b` rows are untouched.
4. **Retiring an AECi claim that a vendor has attested → convert, don't delete.** When step 2
   would drop a claim carrying ≥1 non-retracted vendor attestation, instead set
   `origin = 'vendor'`, `created_by_vendor_id = <the attesting vendor>`, and delete only its
   `aeci` attestation. AECi has withdrawn its curation; the vendor's assertion still stands on its
   own authority and renders `single_source`. Lossless, and it keeps the pair page honest.

All of it stays inside the existing single batch with its `audit_log` rows (§26.1). On D1 that was
`db.batch([...])`, because D1 had no interactive transactions. On the Postgres flip branch it is one
`runBatch([...])` call: one SERIALIZABLE transaction, retried up to 3 times on 40001 or 40P01 (2026-12-23, AECI-2639, draft for the Postgres flip pending AECI-2600).
Statement order stays FK-safe:
integration → claim upserts → claim deletes → attestation deletes → attestation inserts → audits.

### 3.3 Contract + review-app follow-through

- `docs/REVIEW_APP_PROMOTE_API.md` §5's merge-by-replacement text needs the carve-out spelled out:
  **`claims[]` replaces AECi curation only.** A claim absent from the payload is no longer a
  guaranteed delete.
- The bamako-facing note (analogue of vendor-portal §4.2): once an integration carries vendor
  attestations, the review app is no longer the sole author of its claim set. Re-curation is still
  safe; it just cannot assume it owns every row.
- The promote **response** should surface what it preserved — extend `skipped[]` or add a
  `preserved[]` counter so an operator re-promoting a claimed product can see that vendor rows
  survived rather than inferring it. (Shape decided in the sub-issue.)

### 3.4 Acceptance

- A promote that drops a claim carrying a live vendor attestation converts it to `origin='vendor'`
  and preserves the attestation — regression test with a seeded vendor attestation.
- Re-promoting an unchanged payload leaves every claim id stable (assert on ids before/after).
- Existing promote specs stay green; the claims-ingest specs gain the origin-scoped cases.
- **Rebase note:** this sub-issue must be written against the post-`main`-merge `promote.ts`
  (§1.4) — the file was restructured by AECI-563 / AECI-571 / AECI-568 on `main`. *(Discharged:
  AECI-619 landed first; this was built on `promote.ts` @ `f2c9249e`.)*

### 3.5 As built (AECI-604 — 2026-08-18)

The rule lives in a new module, **`apps/api/src/lib/promote-claims.ts`**, exporting one function:
`planClaimIngest(db, resolveDataObject, items)` → `{ statements, audits, skipped, preserved }`.
It executes nothing — `runPromoteIngest` splices the statements into the same atomic
`db.batch([...])` that already carries the integration writes and their audit rows, so the §26.1
invariant is unchanged. The call site is eight lines. Decisions taken at build that §3.2 did not
pre-specify:

- **The upsert needs a pre-read; `ON CONFLICT` alone cannot do it.** §3.2(1) says to use
  `claims_identity_key` as the `ON CONFLICT` target, and the insert does — but D1 has no
  interactive transactions and `db.batch` cannot feed one statement's result into the next, so the
  surviving claim's **id** has to be known before the batch is built or the attestation inserts
  have nothing to point at. One batched read up front (`inArray` over the **anchor** ids, chunked —
  `integration` ids before AECI-721 made the anchor polymorphic) is what actually delivers id
  stability; the `onConflictDoUpdate` is a race guard behind it. Mechanism rows this promote
  *created* are excluded from the read, so a first-time promote pays nothing.
  - **The `ON CONFLICT` target had to move with the index** (AECI-721). `claims_identity_key` is
    now `(anchor_id, …)`, and `anchor_id` is a generated column — so targeting `integration_id`
    would name no index at all and SQLite would reject the statement rather than degrade to an
    insert. The race guard would have become a hard batch failure on the first genuine race.
    Postgres rejects an `ON CONFLICT` target with no matching unique index the same way.
- **An identity match emits no claim statement at all** — not even an `UPDATE`. The claim row's
  content *is* its identity; there is no other editable column, so an update would move
  `updated_at` and nothing else while adding an audit row per claim per promote. Production
  carries ~950 claims, so that churn is the thing §3.1 was complaining about, one level down.
- **Promote may write only `source: 'aeci'`, enforced at ingest.** `PromoteAttestationSchema`
  permits `vendor_a`/`vendor_b` and always has. Inserting one now collides with a live vendor row
  on the `attestations_slot_key` partial unique index and rolls back the **entire** promote, so a
  non-`aeci` source is dropped into `skipped[]` (`kind: 'claim'`) instead — the same
  degrade-and-report shape the unresolved-`dataObject` path already uses. Tightening the Zod enum
  was rejected: a 400 on the whole bundle for a field bamako never sends is a harsher contract
  change than a per-claim skip.
- **A payload claim matching a vendor-created claim does not seize it.** The row is re-used and
  `origin`/`created_by_vendor_id` are left alone — provenance records who *created* the claim, and
  that is still the vendor. Seizing it would also strip the §3.2(2) protection on the next promote.
- **The conversion has a null-vendor branch.** `attestations.attested_by_vendor_id` is
  `ON DELETE SET NULL`, so the attesting vendor can be unknown; converting then would write
  `origin='vendor'` with a null `created_by_vendor_id`, which `assertClaimProvenance` (§2.5) raises
  a **500** on. Instead the `aeci` attestation is dropped, the row stays `origin='aeci'`, and a
  later promote retries — reported as its own `preserved[]` reason. Unreachable while §5 is the
  only vendor writer (it always stamps the vendor); it exists so a data anomaly degrades instead of
  becoming an outage. `vendor_a` is preferred over `vendor_b` purely for determinism.
- **`preserved[]` is a new top-level array, not more `skipped[]` kinds** (§3.3 left the shape
  open). The two carry opposite signals: `REVIEW_APP_PROMOTE_API.md` §4 tells the review app to
  inspect `skipped[]` and act, whereas `preserved[]` is never actionable — it is the operator's
  receipt. Folding them together would make every claimed product's re-promote look like it had
  problems. Entries are `{ ref, kind: 'claim' | 'attestation', reason, count }` aggregated per
  `(ref, kind, reason)`, `ref` being the enclosing integration's. `PromoteJobLedger.response`
  stores the whole response, so it survives an AECI-571 replay with no ledger change.
- **Two new audit actions, closing a real §26.1 gap.** `claim.deleted` (with `beforeState`) and
  `claim.converted` (with `before`/`afterState`). The wholesale delete this replaces emitted **no**
  audit row for the rows it destroyed — every one of those 951 production claims could have
  vanished unlogged. `DATABASE_SCHEMA.md`'s action catalogue already reads `'claim.*'`, so no
  catalogue edit was needed; `ADMIN_PANEL_SPEC.md` and the `catalog.claims_created` metric row did
  need one, because both cited the claim-spine churn as the reason catalog counts are
  unreconstructable.
- **Duplicate `supabaseId` across two payload entries is handled explicitly.** The old
  delete-then-reinsert absorbed it (each delete cleared the previous insert, last entry winning);
  an id-reusing planner would instead emit two inserts for one identity and fail the batch. Items
  are de-duplicated by `integrationId`, last wins, matching the previous net effect.
- **Residual race, accepted and documented.** Two concurrent promotes of the same integration can
  interleave between the pre-read and the batch; the loser's attestation insert references a claim
  id that never landed, the FK rejects it, and D1 rolls back: a retryable 500, the same posture as
  the existing `409 SLUG_CONFLICT`. Closing it needed a transaction D1 did not offer. On the
  Postgres flip branch the pre-read still runs outside the `runBatch` transaction, so the race
  stays. Its outcome on Postgres is not re-tested (2026-12-23, AECI-2639, draft for the Postgres flip pending AECI-2600).

**Tests.** Nine cases in `runPromoteIngest — replace-by-origin claim coexistence (AECI-604)`
(`apps/api/src/routes/promote.spec.ts`), against the real-migration D1 harness so the cascade, the
FK and both unique indexes are genuinely exercised. Eight were confirmed by mutation testing —
breaking identity matching, the vendor-attestation check, and the `origin='vendor'` guard each
failed the expected subset. Every pre-existing promote spec passes unmodified; the only edits to
old tests were `preserved: []` added to 23 hand-built `PromoteResponse` fixtures.

---

## 4. Agreement engine + the reader-facing states (AECI-605)

**Independent of §2; gates §5 (see §1.1).** This is where the §8.1(4) one-sided invariant becomes
structural.

### 4.1 The gap in the shipped engine

`computeAgreement` (`packages/shared/src/agreement.ts`) returns `confirmed` when **any** vendor
affirms and none deny:

```
if (affirms && denies) return 'conflict';
return affirms ? 'confirmed' : 'unverified';
```

With one vendor affirming and the counterparty silent, that renders **"Vendor-confirmed"** — which
is precisely "absence of a vendor attestation rendered as agreement", the thing `STAGE_2_SPEC.md`
§8.1(4) and AECI-304 forbid. In Stage 1.5 the branch was unreachable, so the gap was latent. §5
makes it reachable.

### 4.2 The state set

`AGREEMENT_STATES` gains **`single_source`**. Votes are non-`aeci` attestations with
`retracted_at IS NULL`, **deduped by `attested_by_vendor_id`** (§2.1):

| Distinct vendor voters | Outcome |
|---|---|
| 0 | `unverified` — the Stage 1.5 baseline, unchanged |
| 1, affirming | **`single_source`** *(new)* |
| ≥1, denying only | `unverified` — a denied-but-unconfirmed claim is not a conflict (`STAGE_1_5_SPEC.md` §3.4, preserved). The claim is **refuted**; see below |
| ≥2 distinct, all affirming | `confirmed` — bilateral, the only state that earns the word |
| ≥2 distinct, affirm **and** deny | `conflict` |

A public reader meets the zero-voter and denying-only `unverified` rows only on claims AECi
stands behind. A zero-voter row reads "Listed by AEC Integrations".

**A denying-only row is refuted (AECI-1140, ruling 2026-10-27, Chris).** It keeps the `unverified`
state, so the state set stays at four and nothing that reads the state moves (the detectors, the
vendor portal, the Zod enums). `isClaimRefuted` (`packages/shared/src/agreement.ts`) tells it apart
from a zero-voter row. The pair read ships the result as `ProductPairClaim.refuted`, computed by
the API, because the engine dedupes voters by `attested_by_vendor_id` and the wire never carries
that id. A refuted row reads "A company says no" (§4.3) and leaves every object count (§4.3,
`STAGE_1_5_SPEC.md` §3.5). An unbacked vendor-created claim never
reaches a public reader (§2.2, AECI-1314), so that label is never a false attribution.

`AgreementAttestation` widens to carry the voter identity and the retraction flag. The
**AECi-never-red** rule is unchanged and now doubly true: AECi never votes, and `conflict` needs
two distinct vendors.

### 4.3 Render contract

- **`conflict` is the only red state.** It is a genuine vendor-vs-vendor disagreement and should
  read as "these two vendors describe this differently", not as a defect in either product. The
  existing `AgreementBadge` copy (`Needs review`) is a placeholder — the tone is a design decision
  in this sub-issue.
- **`single_source` is neutral and attributed** — "Confirmed by {vendor}" with the counterparty's
  silence visible, not implied. It must never borrow `confirmed`'s affirmative treatment.
- **`confirmed` earns the positive treatment.** Bilateral only.
- **`unverified`** keeps its Stage 1.5 neutral "not yet vendor-confirmed" reading (§8) — never a
  warning.
  - **Refuted** (§4.2, AECI-1140, ruling 2026-10-27). The badge reads **"A company says no"**. Its
    accessible name is "One of these companies says this does not happen. Neither company has
    confirmed it." It names no company: the Sources popover already shows who said No. It gives no
    reason (the no-notes rule below). Tone stays the neutral chip, with `single_source`'s stronger
    dot because a company has spoken. Never red: a lone No is not a vendor-vs-vendor conflict.
  - **Refuted claims leave every object count.** The sync headline `total`, the pair card's "N
    types of data" chip and the product-detail depth axis (`data_object_slugs`) skip them, by the
    same call-site filter that skips `removed` claims. An object with one refuted claim and one
    live claim still counts. The row itself still renders under its mechanism.
- **Sync headline** (`STAGE_1_5_SPEC.md` §3.5; **ruling 2026-09-28 (Chris): the summary band and
  ratio line are replaced by the per-card At a glance row**, so the page renders `total` only and
  the rest of this bullet is historical) widens from `{ total, confirmed }` to
  `{ total, confirmed, single_source }` — additive on the Zod object. `confirmed` stops being
  structurally 0 for the first time; the headline copy must distinguish the two.
- Surfaces to update in lockstep: the pair page claim lanes
  (`apps/web/src/app/products/products-pair.ts`), `agreement-badge.ts`, `claim-provenance.ts`, and
  the product-detail integrations table's `context_direction` (`effectiveContextDirection`,
  `packages/shared/src/integration-context.ts`) — a **denied** claim must not keep contributing its
  direction to the table, or the table and the pair page contradict each other again (the bug
  `STAGE_1_5_SPEC.md` §7.1 already had to fix once). **Since AECI-1781** the product-detail row
  also carries `agreement`. **Ruling 2026-11-14 (Chris, asked on AECI-1781): "A".** The weakest flow
  decides. The claims are rolled up by `integrationAgreement` (`packages/shared/src/agreement.ts`).
  Any `conflict` makes the row `conflict`. Otherwise the row reads `confirmed` only when every flow
  it lists is confirmed by both companies. A flow every voting company denied is left out of the
  roll-up, as it is out of the depth axis. A row at `single_source` names no vendor, so its card
  says "Confirmed by one company". The attributed "Confirmed by {vendor}" form above is for a
  single claim. The row-level roll-up uses the unattributed copy. The state is a label only:
  nothing sorts or filters by it. A claim marked `removed` on a versioned pair still counts on the
  product row, as `data_object_slugs` has since AECI-711. That is existing behaviour, not part of
  the ruling. The four states and the per-claim engine are unchanged.

- **The provenance disclosure renders no note at all** (AECI-1139, superseding AECI-779's
  vendor-note carve-out). **Ruling 2026-09-28 (Chris): "No notes at all."** No attestation note is
  public, from any source, affirm or deny. The popover shows who spoke and their stance, then the
  closing line. The rule is enforced on the read side, so it covers notes already stored:
  - The public pair read (`GET /api/products/:slug/integrations/:otherSlug`) and the timeline read
    (`…/timeline`, §9.1) return `note: null` on every attestation. Their read configs
    (`pairClaimsConfig`, `integrationTimelineConfig`, `connectorEvidencedPairTimelineConfig` in
    `apps/api/src/lib/drizzle-helpers.ts`) do not select the column, and both wire schemas type
    the field `z.null()`. The key stays so the wire shape does not move. The note is therefore
    absent from the SSR TransferState blob too, not just from the popover.
  - `ClaimProvenance` has no note slot in its template.
  - **Who still reads a vendor note:** the other company, as `counterparty` on
    `GET /api/vendor/integrations`. Its author, as `mine` on the same read. AEC Integrations, in the
    `attestation.*` audit row's `before_state` / `after_state`. None of these changed.
  - **The portal says so.** Every note field carries helper text naming the audience: "Only
    {other company} and AEC Integrations see this.", or "Only AEC Integrations sees this." when the
    vendor owns both products (`noteAudienceHint`, `vendor-attestation-labels.ts`).

  Why: a "No" reason is one company's free-text objection to another company's product, published
  under its name. Withholding only "No" reasons would leave a disputed row showing one side's reason
  and not the other's, which reads as AECi taking a side. One rule for both stances avoids that.

  History: AECI-779 first made the `aeci` seed note curation-internal, because it was data occupying
  a copy slot that nobody had assigned an audience (`STAGE_1_5_SPEC.md` §3.3). Its
  `readerFacingNote(source, note)` filter let vendor notes through. AECI-1139 removed the filter,
  because the ruling left it nothing to decide. **As-built (2026-09-24):** the History section was
  removed from the `ClaimProvenance` popover (see below). The timeline route still runs, with no web
  consumer, and it carries no note either.

**UI-touching, so the `AGENTS.md` design checklist applies:** critique → the pair page's existing
Mobbin anchor site (the anchor-site rule — do not introduce a second site for badge states) →
craft/refine → polish → `npx impeccable detect` zero P0 → **light theme only** (no `dark:`
variants) → axe pass. All copy through `$localize` / `i18n` attributes.

### 4.4 Acceptance

- `computeAgreement` unit tests cover the full §4.2 matrix, including the both-endpoints
  same-vendor case resolving `single_source`.
- No claim anywhere renders `confirmed` without two distinct attesting vendors — assert it.
- The pair page renders all five states from fixtures with no vendor data in the DB.
- `?view=basic` still collapses the lanes; cache-key behavior unchanged.

### 4.5 As built (AECI-605 — 2026-08-14)

Shipped **after** AECI-603, so the vendor identity and the retraction column were real and every
state is exercised end-to-end in the API's database test harness rather than only in shared unit tests. No
migration. Decisions taken at build that §4.1–§4.4 did not pre-specify:

- **A voter's stance is `affirm` only if *every* one of its live votes asserts — any deny wins.**
  `attestations_slot_key` is unique per `(claim, slot)`, **not** per vendor, so one company owning
  both endpoints can affirm one slot and deny the other. §4.2's matrix has no row for it. That is
  self-contradiction — neither bilateral agreement nor a vendor-vs-vendor conflict — so it resolves
  `unverified`. Failing toward "not verified" is the safe direction, and it collapses the matrix
  back to exactly five outcomes.
- **Unattributable votes collapse into ONE voter bucket.** `attested_by_vendor_id` is
  `ON DELETE SET NULL` (§2.1), so deleting a vendor row leaves a *live* attestation with a null
  identity. Two such orphans must not read as two distinct vendors. All null-identity votes fold
  into a single module-private sentinel, which makes `confirmed` unreachable without provable
  distinctness — the §4.4 acceptance criterion enforced structurally rather than by convention.
- **`isClaimRefuted()` is a second exported predicate, not a sixth state.** The §4.3
  denied-claim carve-out cannot be read off `AgreementState`: `unverified` conflates "nobody voted"
  (an AECi-seeded claim that still describes a real flow) with "every vendor denies". Only the
  latter may stop feeding `effectiveContextDirection`. Both functions share one private
  `tallyVoters()` so the dedupe rule has a single implementation.
- **`effectiveContextDirection` takes claims, not bare directions.** Its second parameter widened
  from `readonly ClaimDirection[]` to `readonly DirectionalClaim[]` (`{ direction, attestations }`)
  and it filters refuted claims itself. Filtering at the call site was the alternative; putting it
  in `integration-context.ts` keeps the rule in the single home for direction framing, which is
  what §7.1's drift bug argues for. A `conflict` claim still counts — disputed is not withdrawn.
- **Attribution ships as a context-relative `attestor`, not a vendor id.**
  `PairClaimAttestation` gains `attestor: 'aeci' | 'context' | 'other'`, resolved server-side by the
  new `attestorForContext()` (the same A/B mirror as `claimDirectionForContext`). The pair page
  renders "Confirmed by {vendor}" against the two `ProductListItem.vendor` links the response
  already hydrates — **no join through `attested_by_vendor_id`, and no new query cost**. The raw
  vendor UUID is deliberately not exposed: attribution is a display concern.
- **`sync_headline.single_source` carries `.default(0)`.** The SSR and API Workers deploy
  per-commit but not atomically, so the SSR schema must still parse a response from an API Worker
  that predates the field (the same reason `claims` uses `.default([])`).
- **The product-detail read got wider, deliberately.** `productDetailIntegrationConfig` now
  hydrates each claim's attestations (`source`, `asserted`, `attestedByVendorId`, `retractedAt` —
  no `note`, no version stamps) to feed the refuted-claim filter. That is roughly
  integrations × claims × attestations rows on an edge-cached product-detail read; the column list
  is kept minimal because none of it is serialised.
- **Copy and tone (the design decision §4.3 left open).** `conflict` → **"Vendors disagree"**;
  `single_source` → **"Confirmed by {vendor}"** (falling back to "Confirmed by one vendor" when the
  product has no `product_vendors` row); `confirmed` → **"Both vendors confirmed"**; `unverified`
  unchanged. `conflict` is the only red state and uses `--status-error` — **`DESIGN.md`'s Error
  token was widened** from "form/validation error text and icons" to cover it. It also carries an
  `✕` glyph so it survives greyscale and CVD (WCAG 1.4.1); every state has a distinct visible label
  and `aria-label`, and `single_source`'s aria states the counterparty's silence outright.
  `single_source` shares the neutral chip with `unverified` — by design, so a lone affirmation can
  never borrow the affirmative treatment.
- **Reworded by AECI-1142 (2026-09-28).** The labels above are superseded for readers:
  `conflict` → **"Companies disagree"**, `confirmed` → **"Confirmed by both companies"**,
  `single_source` → "Confirmed by {vendor}" (unattributed: "Confirmed by one company"),
  `unverified` → **"Listed by AEC Integrations"**. The provenance popover is titled "Sources" and
  its lines read "{Vendor} confirms this" / "{Vendor} says this is not accurate". The tonal ladder,
  the glyph and the ids are unchanged. `STAGE_1_5_SPEC.md` §3.5 carries the full before/after table.
- **The badge stays a `rounded.sm` chip.** Its agreement-specific wording and tonal ladder keep it
  distinct from `VendorAccountBadge`, which describes active account access rather than a claim.
  *(2026-10-09, AECI-1264: `VendorAccountBadge` is deleted, so no public chip reports account
  access now.)*
- **`@@pair.dataflow.subline`** ("Vendor confirmation arrives with the vendor portal") is now
  conditional on no vendor having attested at all — keyed off the presence of a vendor attestation,
  not off the agreement state, because a claim every vendor *denied* is still `unverified` yet the
  subline would be false. **Amended 2026-09-04 (AECI-781):** the vendor portal shipped with the
  Stage 2 dark launch on 2026-09-03, so all three strings on this page that described it as
  forthcoming were retired and re-keyed —
  `@@pair.claim.provenance.closing` → `@@pair.claim.provenance.closing.unverified`
  ("No vendor has confirmed this flow."),
  `@@pair.dataflow.subline` → `@@pair.dataflow.subline.aeciAsserted` (removed with the band by
  AECI-1142, 2026-09-28)
  ("These flows are asserted by AECi."), and
  `@@pair.dataflow.empty.subline` → `@@pair.dataflow.empty.subline.cataloguing`
  (the trailing sentence dropped — with zero claims there is nothing to be unconfirmed about).
  The replacement copy states who has and has not spoken without promising a feature or implying a
  refusal, per §3.4's never-a-warning rule. **The `awaitingVendors` gate above was unchanged here**
  (both the gate and the `confirmedRatio` line were later removed from the pair page by AECI-1142,
  2026-09-28; see `STAGE_1_5_SPEC.md` §3.5's before/after table); only its
  justification moves — a vendor that has spoken to deny makes "asserted by AECi" no longer the
  whole provenance of the pair. **The band subline says *who asserted*, never *how many are
  confirmed*:** the `confirmedRatio` line directly beneath it always reads "0 of N
  confirmed by both vendors" (reworded 2026-09-24, see `STAGE_1_5_SPEC.md` §3.5's as-built note) in
  exactly the state the subline renders, so a subline phrased around the absence of confirmation
  would restate it verbatim. The provenance popover's closing line has no ratio beneath it and so
  keeps the confirmation phrasing.
- **No Mobbin anchor exists for the pair page.** DESIGN.md and the AECI-289/294/300 commits name
  none, so the anchor-site rule had nothing to anchor to. No second site was introduced: the badge
  states reuse the in-repo chip vocabulary without borrowing the account-status label's meaning.

**Test coverage:** the §4.2 matrix plus the both-endpoints, null-identity, self-contradiction and
retraction cases in `packages/shared/src/agreement.spec.ts`; the refuted-claim carve-out and
`attestorForContext` in `integration-context.spec.ts`; all five outcomes end-to-end (real vendor
rows, real `retracted_at`) in `apps/api/src/routes/product-pair.spec.ts`; the direction fallback in
`products.spec.ts`; and all five rendered from fixtures — plus the `?view=basic` collapse — in the
three `apps/web/src/app/products/*.component.spec.ts` files. Suites green at merge: `packages/shared`
23 files / 328 tests (`agreement.spec.ts` 20, `integration-context.spec.ts` 23), `apps/api` 72 / 926
(`product-pair.spec.ts` 19), `apps/web` 107 / 754 under `ng test` plus 37 / 570 under plain Vitest.

---

## 5. Vendor attestation authoring API (AECI-301)

**Needs §2. Gated by §4 (§1.1).** The `/api/vendor/*` surface a vendor with active attestation access writes through.
`apps/api/src/routes/vendor.ts` is the template: `requireVendor()`, the ban gate, `vendorId` from
`c.get('auth')` and **never** from the request, one `db.batch` per write carrying its `audit_log`
row, `waitUntil(purge + §26.5 audit forward)`.

### 5.1 Endpoints

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/vendor/integrations` | The caller's attestable surface: every integration touching a product the vendor owns, with its claims, current agreement, the counterparty's state, and **which slot is the caller's** |
| `POST` | `/api/vendor/claims` | Create a claim (`origin='vendor'`) **and** the caller's affirming attestation, in one batch |
| `PUT` | `/api/vendor/claims/:claimId/attestation` | Assert or deny — upsert the caller's slot (retract-then-insert, §2.1) |
| `DELETE` | `/api/vendor/claims/:claimId/attestation` | Retract the caller's attestation (sets `retracted_at`; the row survives for §9's timeline) |
| `DELETE` | `/api/vendor/claims/:claimId` | Delete a row the caller added, while no other company or AECi has a live answer on it. Its attestations go with it (§5.2, **added by AECI-1245**) |
| `GET` | `/api/vendor/data-objects` | The closed `data_object` vocabulary the §6 picker offers — **added by AECI-606**, see §6.1 |

The last row shipped with §6/AECI-606, not with AECI-301; §5.4 remains an accurate record of what
AECI-301 built. It lives in this table because §5.1 is the epic's only inventory of the
`/api/vendor/*` attestation surface.

**`POST` and `PUT` additionally answer 403 on a connector-powered edge** (AECI-705 / §14); the two
`DELETE`s and the two `GET`s do not. Retract stays open because an edge can *become* powered after a vendor has
attested, and a vendor must always be able to withdraw a position it holds.

Shapes, Zod schemas and error codes go in `packages/shared/src/api/` and are documented in
`docs/API_CONTRACTS.md` (new subsection alongside the AECI-520 `/api/vendor/*` section).

### 5.2 Rules

- **`data_object` is find-only.** Resolve the slug against the frozen `taxonomy_data_objects`
  vocabulary, directly or via `aliases` (`docs/DATA_OBJECT_VOCABULARY.md` §2). A vendor cannot
  mint a term. Unlike promote — which lands a miss in `skipped[]` because it is a batch job — this
  is an interactive caller, so an unmatched term is a **`400 VALIDATION_FAILED`** naming the field.
  The UI (§6) should offer the closed list rather than free text in the first place.
- **Authority through §2.3 only.** No handler re-derives the slot rule. A claim on an integration
  the caller touches neither endpoint of is a **404**.
- **Capability gate.** Authoring requires the `attestation.author` capability (§1). Without it →
  `403 ENTITLEMENT_REQUIRED` with `details: { capability, tier }` and copy that points at
  activation, never at ranking. *(As built, AECI-623: `requireCapability` over the session tier.
  Until then the gate read `vendors.verified` through `assertVerifiedVendor` and answered
  `403 FORBIDDEN`.)*
- **Connector gate, and it runs FIRST of the two 403s** (AECI-705 / §14). A connector-powered edge is
  `403 FORBIDDEN` on `POST` / `PUT` whatever the caller's tier, with copy that points at the
  connector and never at account access — no tier will ever unlock it. Order:
  authority → 404, powered → `403 FORBIDDEN`, capability → `403 ENTITLEMENT_REQUIRED`.
- **Direction is stored canonically** (`a_to_b` / `b_to_a` / `both`, relative to the integration
  row's own endpoints — `STAGE_1_5_SPEC.md` §3.2) and translated to the caller's frame at the API
  boundary. The vendor UI speaks "inbound/outbound"; the DB never does.
- **Audit** — `claim.created`, `attestation.created`, `attestation.retracted`, each with
  `metadata.source = 'vendor-portal'` (the tag that distinguishes a vendor's write from promote's,
  since `actor_type` is `'user'` for reviewers and vendor admins alike) plus `vendorId` and the
  resolved slot.
- **Cache-Tag purge**, post-commit via `waitUntil` → `CACHE_PURGE_QUEUE` (WC-5 / ADR 0020). Tags:
  `pairCacheTag(sourceSlug, targetSlug)` — the **same** tag the pair page emits, via
  `apps/api/src/routes/promote-pair.ts`, keep them in lockstep — plus `product:{sourceSlug}` and
  `product:{targetSlug}` (the detail pages carry the claims-aware direction readout). Best-effort:
  a purge failure must never fail a committed write.
- **No Algolia reindex.** Claims do not feed the index today; vendor edits reach search on the
  nightly watermark sync (`STAGE_2_SPEC.md` §8.3(5)). **UI copy must not promise instant search.**
- **A deny needs a reason (AECI-1151, specified 2026-09-28; server side built).** `PUT
  /api/vendor/claims/:claimId/attestation` with `asserted: false` must carry a non-empty `note`
  after trimming. Otherwise it answers **`400 ATTESTATION_NOTE_REQUIRED`** with `field: 'note'`
  and writes nothing (`API_CONTRACTS.md` §4). A bare No tells the other company nothing it can act
  on, and the integration page asks for a reason on every No (`STAGE_2_VENDOR_PORTAL_SPEC.md`
  §6.17.4). The rule is one shared pure function, `attestationNoteProblem(asserted, note)` in
  `packages/shared/src/api/vendor-attestations.ts`, which the portal form and the handler both
  call. It is **not** a Zod refinement on `UpsertVendorAttestationSchema`: a refinement would
  surface as the generic `VALIDATION_FAILED` before the handler could name the rule. The shape
  schema is unchanged. Gate order: authority `404` → edge `403 FORBIDDEN` → retired `409` →
  capability `403 ENTITLEMENT_REQUIRED` → body shape `400` → `context_product_id` `400` → **the
  note rule** → version stamps. So a caller who may not write never learns the rule. What it does
  not touch:
  - **An affirm** (`asserted: true`) still takes an optional note.
  - **`POST /api/vendor/claims`** always affirms, so its note stays optional.
  - **`DELETE`** carries no body and clears the position. It needs no note.
  - **Promote's `aeci` rows** are not vendor writes and are not checked.
- **A vendor may delete a row it added (AECI-1245, ruled 2026-11-02 by Chris).** `DELETE
  /api/vendor/claims/:claimId` answers `204`. Gate order: authority `404` → capability `403
  ENTITLEMENT_REQUIRED` → not the adder `403 FORBIDDEN` → another live answer `409
  CLAIM_NOT_DELETABLE`. The adder is `origin = 'vendor'` and `created_by_vendor_id` = the caller, so a
  row promote converted to the vendor (`claim.converted`, §3.5) counts as added by that vendor. A
  live answer blocks unless it is the caller's own: a live No blocks as a Yes does, a live `aeci` row
  blocks, and so does a live row with a null `attested_by_vendor_id`. Like a retract, it has no edge
  gate and no retired gate, because taking back what a vendor added is a withdrawal. Rules:
  - **It is a hard delete, and it amends §5.1's "the row survives".** The cascade removes every
    attestation on the claim, retracted rows included and the other company's among them, so §9's
    timeline loses them. `audit_log` keeps the record: one `claim.deleted` tombstone with
    `metadata.removedAttestations`, and one `attestation.retracted` per live row the caller held.
  - **One batch, guarded.** The batch opens with a `json()` abort that repeats the rule at commit
    time, so an answer landing after the handler's read cannot cascade away. A lost race answers the
    same `409` and writes nothing. The rest, in order: the §15.10 thread detach, the claim `DELETE`,
    an `integrations.updated_at` bump (a delete moves no `MAX(updated_at)`, so the `/api/vendor/updates`
    cursor needs it to reach the other company's open portal), the AECi-maintained flip when no live
    vendor answer remains on the integration, and the audit rows.
  - **Purge and recrawl** are the other claim writes': the three tags above, through
    `afterVendorWrite`.
  - **`can_delete` on `VendorClaim`** carries the same rule to the portal, because a live `aeci` row
    never crosses the wire. It defaults to `false` for deploy skew.
- **Existing deny rows with no note are grandfathered on read and required on the next write.**
  Nothing is backfilled or rewritten. A live deny with a `null` or empty note keeps rendering: the
  counterparty sees the stance with "They have not given a reason", and the author sees "You have
  not given a reason" with an "Add my reason" action. Because a `PUT` replaces the whole position
  (§5.4), the next deny the author writes on that claim, including a re-send of the same stance,
  must carry a note. We have not queried production. It holds no seated vendor yet
  (`STAGE_2_1_SPEC.md` §2), so it likely holds no vendor deny at all. Local and staging
  fixtures may.
- **Who reads a note (ruled 2026-09-28 by Chris, AECI-1139: "No notes at all").** A vendor's
  attestation note, affirm or deny, is private to the **other company on the integration** and to
  **AEC Integrations**. The other company reads it through `counterparty.note` on `GET
  /api/vendor/integrations`. AEC Integrations reads it in the `attestation.created` audit row. No
  public read carries it: AECI-1139 removed the `readerFacingNote` filter, and the public read
  configs no longer select `attestations.note`, so the pair read and the pair timeline return
  `null` for every vendor note (`PairClaimAttestationSchema.note` is `z.null()`). That also covers
  notes already written. The note
  on an added row (`POST /api/vendor/claims`) follows the same rule. The portal's helper text says
  so: "Only {other company} and AEC Integrations see this.", or "Only AEC Integrations sees this."
  when the author holds both endpoints. The public-read change is recorded in §4.3.

### 5.3 Acceptance

- Authz matrix spec (mirroring `vendor.authz-matrix.spec.ts`): anonymous / reviewer / admin /
  banned vendor / unverified vendor / non-owning vendor / owning vendor, per endpoint.
- A non-owning vendor gets 404 (never 403, never a 400 that leaks existence).
- Every write emits its audit row **in the same batch** — assert on the batch contents, not on a
  follow-up read.
- Retract-then-insert never violates the §2 partial unique index.

### 5.4 As built (AECI-301 — 2026-08-17)

Shipped as **API only** (the §6 dashboard tab is AECI-606) and with **no migration** — §2 and §8
had already landed every column and index it needs. The handlers are
`apps/api/src/routes/vendor-attestations.ts`, the wire contract is
`packages/shared/src/api/vendor-attestations.ts`, and the surface is mounted on the existing
`authVendor` sub-router in `apps/api/src/index.ts`. `docs/API_CONTRACTS.md` §6.14,
`docs/AUTH_AND_RLS.md` §4.2a/§4.4 and `docs/CACHE_STRATEGY.md` §5(b2) are brought forward to match.

Decisions taken at build that §5.1–§5.3 did not pre-specify:

- **A vendor owning BOTH endpoints writes ALL the slots it owns.** `product_vendors` is
  many-to-many, so one company can hold `vendor_a` *and* `vendor_b` on one integration, and §5 never
  said which to write. Writing only `vendor_a` was the cheaper option and is wrong: it cannot
  retract a pre-existing `vendor_b` row from the same company, so a claim could carry two live rows
  from one vendor that disagree — exactly the self-contradiction §4.5 had to add a special case for
  — and `DELETE` would leave half the position standing. Writing every owned slot changes nothing
  for the reader (§4 dedupes voters by `attested_by_vendor_id`, so one company is one voter and
  still renders `single_source`) and keeps the slot off the wire, which §2.1 requires. The
  alternative of letting the request name its slot was rejected on that last point alone.
- **`GET /api/vendor/integrations` is ownership-gated but NOT Verified-gated**, exactly as §8.4
  settled for the version list. Authoring is the Verified capability; reading your own surface is
  not, so the §6 tab renders read-only and explains what verification unlocks rather than 403-ing a
  vendor out of its own data.
  **Superseded 2026-09-23 (AECI-1108):** authoring is no longer "the Verified capability". Since
  AECI-623 it is `requireCapability('attestation.author')`, which refuses with
  `403 ENTITLEMENT_REQUIRED`. The read stays ungated. See the AECI-623 note at the end of this section.
- **The gate ORDER needed one adaptation, and it is load-bearing.** §8.3's rule — prove ownership
  first, in its own wave, parse the body last — assumes the id is a path param. `POST
  /api/vendor/claims` carries its `integration_id` in the **body**, so authority cannot be resolved
  before the body is read. The order is: shape-only Zod parse (touches no DB, so a 400 from it is
  existence-independent and leaks nothing) → authority alone in its wave, with only the caller's own
  `vendors` row alongside → everything else. Folding vocabulary resolution or the duplicate check
  into the authority wave is the precise mistake `createUpdateVendorProductHandler` warns about: a
  400 naming a bad `data_object` would win the race and answer a request that should have been a
  flat 404. A spec asserts a non-owner still gets 404 when the body is *also* invalid.
- **The claim-grain 404 needed its own helper, to close a real existence leak.**
  `resolveClaimAuthority(db, vendorId, claimId)` was added to `lib/attestation-authority.ts`. The
  obvious composition — load the claim, then call `resolveAttestationSlots` on its `integration_id`
  — answers `details.resource: 'claim'` for a claim that does not exist and `'integration'` for one
  belonging to another vendor. Those are **distinguishable** 404s, so a vendor could walk claim ids
  and learn which are real. One join collapses both into the same empty result, exactly as §2.5 did
  one grain up; the indistinguishability is structural, not a branch someone has to remember to
  write identically twice. It reuses `slotsForOwnership` — the §2.3 rule is not re-derived.
- **`data_object` resolution was extracted rather than copied.** Promote's find-only slug-or-alias
  matcher was a closure inside `promote.ts`, unimportable. It now lives in
  `apps/api/src/lib/data-object-vocabulary.ts` (`loadDataObjectResolver` + `safeSlugify`) and
  promote was refactored onto it — the matching rule is identical for both callers and only the
  failure mode differs (`skipped[]` for a batch job, `400 VALIDATION_FAILED` for an interactive
  one). The resolver returns the whole term, not just the id, so the vendor path echoes
  `data_object_name` without re-reading the row it just matched. Every promote spec passes
  unmodified.
- **A duplicate claim identity is a `400` carrying `details.claim_id`.** `claims_identity_key` is
  the guarantee; the pre-check exists so a vendor gets a field-keyed 400 instead of a constraint
  violation surfacing as a 500 (the `assertLabelFree` discipline from §8.4). Returning the existing
  id is what lets the §6 UI pivot to `PUT` instead of dead-ending. Note the collision is narrower
  than it looks: claims anchor to the **mechanism row** (`STAGE_1_5_SPEC.md` §3.1 / ADR 0018), so
  two mechanisms moving the same `data_object` between the same products are two independent claims.
- **`claimDirectionFromContext` is a new shared pure function**, the exact inverse of the shipped
  `claimDirectionForContext`, added to `packages/shared/src/integration-context.ts`. Every read path
  so far only needed the outward translation because the DB was the only author; this is the first
  *writer* that speaks the caller's frame. It lives beside its inverse because that module is the
  single home for direction framing — the two surfaces drifted once already (`STAGE_1_5_SPEC.md`
  §7.1). A round-trip property test pins them together in both frames.
- **The retract `UPDATE` filters on slot, not on vendor id.** `attestations_slot_key` is unique per
  `(claim, slot)` among live rows, so an incoming write must clear whatever holds a slot it owns —
  including a row another vendor co-owning the product wrote (§2.1's data-quality case, which the
  index deliberately makes last-write-wins). `DELETE` is the exception: it retracts only the
  caller's OWN rows, because withdrawing your position must never silently withdraw someone else's.
- **`DELETE` with nothing to retract is a 404, not an idempotent 204.** §26.1 wants no audit row
  without a state change, and a 204 would claim one happened.
- **One audit row per attestation row**, not one per request: `attestation.created` /
  `attestation.retracted` each carry their own `entityId` and `metadata.slot`, which is what §7.3's
  `audit_log`-as-ledger dedupe will read. `POST` therefore emits `claim.created` plus one
  `attestation.created` per owned slot, all in the same batch. `afterVendorWrite` gained an array
  overload so every row is forwarded (§26.5), not just the headline one.
- **`attestation.retracted` is a new action string** — it did not exist in the tree.
  `errors.ts` gained `claim` and `attestation` resource kinds so the 404 envelope names the right
  thing.
- **Version stamps are enforced per slot.** §8.2's "the referenced version always belongs to the
  attesting side's own endpoint product" cannot be expressed by the FK, so the handler checks it: a
  version outside the caller's owned endpoints is a `400` naming the field, and an *unknown* id
  answers identically so the response cannot be used to probe another product's release history. For
  a both-slot caller the stamp lands only on the slot whose endpoint owns that version; the other
  slot's stays null.
- **The list endpoint queries by owned PRODUCT ids, not by integration ids.** The authority map
  already holds the integration ids, but every one would become a bound parameter, and D1's
  per-query ceiling is far below what a large vendor's surface would need. The owned-product list is
  bounded by the vendor's own catalog (single digits, typically) and expresses the same set. The
  authority map remains the authority — a row it does not know about is filtered out.
- **The response is composed in memory, never re-read.** `PUT` builds the post-write attestation set
  from the pre-read live rows minus the slots it superseded, plus what it wrote — the `vendor.ts`
  discipline ("re-reading would only cost a round-trip — and could 404 a write that actually
  succeeded"). `agreement` is recomputed and echoed so the dashboard never re-derives it.
- **The counterparty view is keyed off vendor identity, not off the slot**, and is reduced to
  `asserted` + `note`. Usually that is the other endpoint's vendor; it can also be a second vendor
  holding the caller's own slot. Both are genuinely someone else's assertion, and hiding the second
  would make the vendor's dashboard disagree with the public pair page. The AECi seed is never the
  counterparty, and version stamps / `attested_by_vendor_id` are deliberately not exposed.

**Test coverage:** `apps/api/src/routes/vendor-attestations.spec.ts` (50 cases — the four endpoints,
both-endpoint slot writes, the agreement matrix end-to-end through real rows, retract-then-insert
run three times against the real partial unique index, direction round-trip, find-only vocabulary,
version-stamp authority, the purge tag set, and the §26.1 rollback proved by a ghost `actor_id` that
makes `auditInsert` throw *inside* the batch); the four routes added to every cell of
`vendor.authz-matrix.spec.ts` plus its own Verified-gate and cross-vendor 404 blocks (117 cases
total; **superseded 2026-09-23, AECI-1108:** the Verified-gate block is now the `attestation.author`
capability-gate block, `/api/vendor/claims* — the attestation.author gate (AECI-301, AECI-623)`); `resolveClaimAuthority` in `attestation-authority.spec.ts`; the round-trip property in
`integration-context.spec.ts`; the extracted resolver in `data-object-vocabulary.spec.ts`; and the
wire contract in `packages/shared/src/api/vendor-attestations.spec.ts`. Suites green at merge:
`apps/api` 75 files / 1110 tests (was 72 / 926), `packages/shared` 26 / 390 (was 23 / 328). Every
pre-existing spec passes **unmodified**.

> **⚠️ Release gate, restated.** §4/AECI-605 is merged on `aeci-514`, so the §1.1 gate is discharged
> *on this branch*. It is still the reason this must not be cherry-picked anywhere §4 is absent.

> **As built (AECI-623 — 2026-09-23): the gate is the capability.** The three writes above
> (`POST /api/vendor/claims`, `PUT` and `DELETE /api/vendor/claims/:claimId/attestation`) and the
> three §8 version writes call `requireCapability(c, 'attestation.author')` in place of
> `assertVerifiedVendor`, which is deleted. The wire change is the `code`: `403 FORBIDDEN` became
> `403 ENTITLEMENT_REQUIRED` with `details: { capability: 'attestation.author', tier }`. The
> connector-powered 403 stays `FORBIDDEN`, so a client tells the two apart by `code`. The portal's
> write gate moved in the same change (`STAGE_2_REALTIME_SPEC.md` §6.1), and its two write
> components show the access message only for `ENTITLEMENT_REQUIRED`. Gate order is unchanged.
>
> **As built (AECI-1355 — 2026-10-14).** The three §8 version writes now call `requireProductCapability(c, productId, 'attestation.author')`: the product's own live subscription decides, not the vendor tier. Status, `code` and `details` shape are unchanged. `details.tier` on a version write is the product's tier. *Since AECI-2038 (2026-11-24) the capability is `product.versions.edit`, so `details.capability` on a refused version write reads `product.versions.edit`. It stays Managed.*
>
> **Ruled 2026-10-14: the claim attestation writes are per product too.** The three writes above call `requireAttestationCapability` (`routes/vendor-attestations.ts`), which is `requireProductCapability` on the caller's own endpoint product: the product of the slot the caller holds. Gate order is unchanged: authority 404, then the connector-powered `FORBIDDEN`, then this. A caller owning BOTH endpoints passes when EITHER endpoint product holds the capability for it. The write fills both slots and §4 counts the company as one voter, so the one vote is a right it has paid for on a product the integration is about. `details.tier` is the endpoint product's tier (endpoint A's when neither is subscribed). Only the payer gets Managed rights: a co-owned endpoint subscribed on the other owner's account is Free for this caller. The portal's detail page reads the same rule (`integrationCanAuthor` in `vendor-capabilities.ts`). `DELETE /api/vendor/claims/:claimId` (AECI-1245, §5.2) calls the same gate, with its own order and no edge check.

---

## 6. Vendor portal — Integrations tab (AECI-606)

**Needs §5.** The authoring surface, added to the existing tabbed dashboard.

- New tab in `apps/web/src/app/vendor/vendor-dashboard-tabbed.ts` — extend the `Tab` union, the
  `tabs` array, and the `@switch`. The component is presentational and takes its payload as an
  input; keep it that way (it renders both the dev preview and the gated `/vendor` route).
  *(As built that is where it landed. **The three edit points moved** when the portal gained real
  URLs — `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.2: there is no `Tab` union or `@switch` any more, and a
  section is now one entry in `vendor/vendor-nav.ts` plus one lazy child route in
  `vendor/vendor.routes.ts`. The shell is still presentational and still takes only `me`, and the
  section component itself is unchanged.)*
  *(**And moved again** — `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.5, 2026-08-27: Integrations is no
  longer a vendor-level tab at all. It is a section of a PRODUCT
  (`…/products/:productSlug/integrations`), listed in `VENDOR_PRODUCT_NAV_ITEMS`. Three
  consequences for this spec: `GET /api/vendor/integrations` emits **one entry per owned
  endpoint** rather than one per integration, so `id` is no longer unique in the response and the
  key is `(id, context_product.id)`; an owns-both integration is listed under **both** products,
  framed each way, still sharing ONE position (`slots`/`mine`/`counterparty`/`agreement` identical
  on both, per §2.1 and §4); and the §5 write paths take an optional `context_product_id`, which
  is load-bearing on `POST /api/vendor/claims` because the old endpoint-A default stored the
  reverse flow for a vendor authoring from its other product's tab. The read is still ONE
  vendor-wide call — only the view narrows.)*
- **Per integration:** the counterpart product, the mechanism, and each `data_object` claim lane
  with the caller's control (**Affirm / Deny / Clear**) alongside the counterparty's current state.
  *(Since AECI-999 these render as a three-level drill-down, grouped by counterpart and collapsed
  on arrival, with a health summary and filters. See §6.3.)*
  A conflict must be legible from the vendor's side, with the counterparty's position shown.
- **Add a data flow:** `data_object` picker over the closed vocabulary + direction control +
  optional note and version stamps (§8). Per ADR 0010, new discrete-choice controls use
  **Angular Aria** (`@angular/aria`) — combobox/listbox stand in for the `select`/`radio` Aria@22
  does not ship — and bridge into Signal Forms via `[(value)]` + `(valueChange)`, not
  `[formField]`.
  *(2026-09-17, ADR 0010 deviation (d): the add form's `data_object` picker and every version picker,
  in the add form and in each lane editor, are now **native `<select>` elements**, not `AecSelect`
  comboboxes. The combobox looked out of place in a plain form, and a native dropdown adds type-to-find.
  The closed-list property is unchanged, because a select still cannot submit a free-text term. Direction stays an Aria listbox, now ordered
  **Sends to → / Syncs both ways ⇄ / Receives from ←** with the glyph shown on each button, so the
  arrows read left to right. `DIRECTION_ORDER` still governs lane order everywhere else.)*
- **Copy discipline:** no instant-search promise (§5.2); no implication that attesting affects
  ranking or placement; "Verified" framed as an account status.
- Design checklist as in §4.3 — same anchor site as the rest of the vendor portal, light theme
  only, axe clean, all strings `$localize`d.

### 6.1 As built (AECI-606 — 2026-08-18)

**No migration** — §2 and §8 had already landed every column. One **new endpoint**, because §6 as
written could not be built: it requires the picker to "offer the closed list rather than free
text", and nothing served `taxonomy_data_objects` to a browser. `GET /api/taxonomy` carries only
the four product facets, and the one surface exposing the vocabulary
(`/api/admin/catalog/coverage`) is admin-gated.

Decisions taken at build that §6 did not pre-specify:

- **`GET /api/vendor/data-objects` is its own module** (`apps/api/src/routes/vendor-data-objects.ts`),
  not a fifth handler in `vendor-attestations.ts`. That file's first rule is "AUTHORITY IS DERIVED,
  NEVER SENT" and every handler in it resolves `product_vendors` before reading anything; this one
  resolves nothing. Sitting it among four handlers that all prove ownership is how a reviewer comes
  to assume a check that is not there. `vendor-notifications.ts` is the one-read-endpoint-per-module
  precedent.
- **It is the surface's only route with no `vendor_id` filter, and that is a contract rather than an
  omission.** The vocabulary is AECi-curated, has no `vendor_id` column and no vendor-owned rows, so
  the filter would be *vacuous*. `docs/AUTH_AND_RLS.md` §4.4 obligation 1 states the scoping rule as
  an absolute, so it now carries an explicit carve-out naming this route — without it the next
  reviewer either flags the handler as a bug or cites it as precedent somewhere it matters. A spec
  asserts two seats get byte-identical bodies, so a later "restore the missing filter" edit fails
  loudly instead of reading as a fix.
- **Not Verified-gated**, following `GET /api/vendor/integrations` and `/notifications`: 403-ing the
  vocabulary would leave the read-only tab unable to label its own claims. `assertVerifiedVendor` is
  deliberately not imported there, keeping its call sites at one-per-authoring-handler. *(Since
  AECI-623 the gate is `requireCapability(c, 'attestation.author')`, and this read still does not
  call it.)*
- **`aliases` is off the wire, and it is the load-bearing exclusion.** The picker submits a
  canonical slug, which always resolves, so alias matching buys nothing; shipping them would invite
  a client-side match that reimplements `safeSlugify`, and a second matcher is exactly the drift
  `lib/data-object-vocabulary.ts` was extracted from `promote.ts` to eliminate. They are also raw
  curation metadata ("ITB", "P6", "AP"), not translatable copy. `id` is off the wire because nothing
  takes one, and `display_order` because the array arrives ordered.
- **The ordering is NULLs-last, matching the claim sort.** `createListVendorIntegrationsHandler`
  coerces a null `display_order` to `MAX_SAFE_INTEGER` in JS; SQLite sorts NULLs *first*. Without
  the explicit `IS NULL` term the endpoint's rows and the tab's lanes would disagree on any
  hand-inserted row — invisible today, since all 27 seeded terms carry an order, which is what would
  make it expensive later. Pinned by a test in both the route and lib specs.
- **The picker renders the vocabulary ALPHABETICALLY, not in `display_order` (2026-08-26).** A
  later change, and the one place in the portal that re-sorts the vocabulary — `dataObjectOptions`
  in `vendor-add-claim-form.ts`. The bullet above still holds for the wire and for the lanes; only
  this control diverges. The lanes are **read**, and `display_order`'s project-lifecycle sequence
  (Projects & Jobs → Models → … → Compliance Documents) is the information in them. The picker is
  **searched**: the vendor already knows they want "Submittals", and `AecSelect` is a non-editable
  Aria combobox with no type-to-filter, so an unfamiliar semantic order makes finding a known label
  a 33-item linear scan with no anchor. *(Since 2026-09-17 the picker is a native `<select>`, not
  `AecSelect`. The alphabetical sort still holds for the same reason.)* Sorted client-side on the rendered `name` via `compareText`
  (`@aeci/shared/text-sort`) rather than in SQL, because the terms are translatable copy and the
  rendered label is what the vendor scans. That comparator pins its locale to `'en'` instead of
  taking the ambient one (AECI-825), so the SSR Worker and the browser cannot order the picker
  differently. Both halves are pinned — sorted in the component spec, unsorted in the route spec —
  so "restoring" the wire order in the picker fails rather than quietly reverting the decision.
  Recorded in `docs/DATA_OBJECT_VOCABULARY.md` §4.1.
- **An unseeded vocabulary is `200 { data_objects: [] }`, never a 500** — a fresh local database without
  `seed/data-objects.sql` would otherwise take the whole tab down. The UI degrades the
  "add a data flow" affordance instead. **No audit row** (a pure read), no `Cache-Tag`, no purge.
- **The tab's data-loading lives in the SECTION, not the dashboard shell.** §6's "presentational,
  payload as an input" holds for `vendor-dashboard-tabbed.ts`, which still takes only `me`; the rule
  lands one level down exactly as it already does for `vendor-seat-roster.ts` and
  `vendor-products-section.ts` — the child injects `VendorApi`, and the preview shadows `VendorApi`
  through DI. So the same component runs verbatim on both surfaces with no conditional code, and the
  heavier read stays off every other tab's SSR path. `@switch` also means it only fires when a
  vendor opens the tab — and a lazy child route means the same thing after the §6.2 routing change,
  since the component is not instantiated until its route is active.
- **`DELETE` triggers a targeted re-read; the claim is never reconstructed locally.** A `204` echoes
  nothing, and `counterparty` is a *lossy* reduction of every other voter — with a third vendor in
  play, dropping the caller's own row can leave a genuine `conflict` that a local guess renders as
  `single_source`. `POST`/`PUT` reconcile from their echo, so only the retract path re-reads.
- **The PUT-replaces-not-patches hazard is closed in the type system.** `VendorAttestationPosition`
  (`vendor-api.ts`) makes every field required — the inverse of `UpsertVendorAttestationSchema`'s
  `.nullable().optional()` — so an incomplete body is a compile error rather than silent data loss.
  It is a live hazard because every neighbouring write on this dashboard is a PATCH of
  only-changed-fields. Three more layers back it up: one `position()` builder, a note field that
  renders inline and populated (never a collapsed empty disclosure), and a named regression test.
- **The owns-both divergence warning covers `note` and `asserted` only.** Version stamps
  legitimately differ across slots — §8.2 lands a stamp on the one slot whose endpoint owns that
  version — so treating that as divergence would fire on every stamped both-endpoints claim.
- **Affirm / Deny / Clear are plain buttons, not an Aria listbox.** ADR 0010 governs discrete-choice
  *form controls*; these are commands that fire a write on activation, map to two different HTTP
  verbs, and Clear is a withdrawal rather than a third value. Aria is used where §6 asks for it: the
  `data_object` combobox, the direction listbox, and the version pickers. *(Since 2026-09-17 only the direction
  listbox remains Aria. The data-object and version pickers are native selects, per ADR 0010 deviation (d).)*
- **The add form is hand-rolled signals validated against the shared `CreateVendorClaimSchema`**,
  matching its two siblings in `vendor/` rather than Signal Forms. Signal Forms does not materialise
  a field seeded `undefined`, which is the shape of both required choices here (there is no valid
  "nothing chosen yet" member of `ContextDirection`). One Zod schema still owns validity either way.
- **`admin/admin-select.ts` was promoted to `shared/aec-select/aec-select.ts`** (`AecSelect`) rather
  than copied, gaining `placeholder` / `disabled` / `idPrefix` / `layout` / `describedBy`, all
  additive. Note Aria **soft-disables**: the trigger keeps `tabindex="0"` and carries
  `aria-disabled="true"` without ever taking the native attribute, so the obvious `disabled:`
  Tailwind variant silently never fires — style off `aria-disabled:`.
- **`products-pair.ts`'s direction copy was lifted to `products/pair-direction-labels.ts`** with the
  `@@pair.direction.*` ids unchanged, so the vendor's frame and the public pair page cannot drift
  into two wordings and the tab's highest-traffic copy adds no new translation units.
- **Per-instance ids derive from entity ids** (`vendor-claim-{id}-*`, `vendor-integration-{id}-*`),
  never a module counter — the tab renders one control set per claim.
- **One polite live region for the whole tab, many assertive ones.** Success mutates a single
  persistent `role="status"` at the section (which can name the subject, "RFIs · position saved");
  failures are lane-local `role="alert"` beside the control that failed. Never both for one event.
  *(Superseded 2026-08-19 by AECI-631: the region moved **out of this section** to the dashboard
  shell, because the shell destroys this component mid-announcement on a tab switch — an `@switch`
  branch then, a `<router-outlet/>` swap now — and the integration card carried a second
  `role="status"` of its own. The tab now announces through
  `VendorPortalAnnouncer` — the wording still originates here, only the channel moved.
  `STAGE_2_REALTIME_SPEC.md` §6.3.)*
- **§7.2's in-portal notification list now has its first UI consumer**, rendered as a **collapsed**
  disclosure. These rows are a 90-day archive of what was *emailed* (since AECI-1204, 2026-10-01, of what
  the sweep recorded, emailed or not, §7.3), not live state, so rendered
  prominently a stale "Vendors disagree" nudge would sit above a lane whose badge reads `confirmed`.
  The ops-only `aeci-denied` detector is filtered defensively even though its ledger rows carry
  `vendorId: null` and can never match a caller.
  *(**Superseded 2026-09-15, AECI-961.** That detector is now `claim-denied` and carries a
  **counterparty** finding, so its vendor-addressed rows are an expected part of this list and have
  real copy. The filter that remains is on an empty title, not on a detector name — see §6.2.)*
  *(**Relocated by `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.5**, 2026-08-27: it moved out of the
  Integrations tab — which followed the product down a level — into the new vendor-level
  **Messages** section, alongside claim/correction status. So §7.2's "surfaced on the §6 tab" now
  reads "surfaced on the Messages section". Still a collapsed disclosure, still a session-scoped
  "N new" count, still no banner, badge, auto-expand or mark-as-read: giving the archive a findable
  home is a findability change, not a promotion of historical rows to live assertions, which is
  what `STAGE_2_REALTIME_SPEC.md` §6.2 actually forbids. Nothing about the endpoint, the
  `audit_log` ledger, or decision §1.3(6) changes.)*
- **No new Mobbin anchor was picked, deliberately** — the same call `ADMIN_PANEL_SPEC.md` §9.10 made
  for the operator console. The tab inherits the vendor dashboard's own language (bordered
  `--surface-raised` cards, eyebrow-then-heading headers, the `vendor-profile-form.ts` field
  classes) and reuses `products/agreement-badge.ts` verbatim so the vendor's view of a claim cannot
  disagree with the public pair page's. One publication, one voice. The `/vendor` surface had no
  `DESIGN.md` section at all, so this PR adds one and retro-records the AECI-522 anchor decision.
- **Copy discipline as §6 requires it**, and asserted by spec rather than by review: no wording
  implies ranking or placement, the only search reference is "search refreshes within a day"
  (`STAGE_2_SPEC.md` §8.3(5)), and "Verified" is framed as an account status arranged with AEC
  Integrations. The conflict disclosure uses `--surface-sunken`/`--border-strong`, **not**
  `--status-error`: red on this surface belongs to the agreement badge alone. *(2026-11-07: the
  profile and product save copy now names AEC Integrations' own search and says outside search
  engines update on their own schedule, `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.1. This tab's copy did
  not change.)*

**Test coverage:** `apps/api/src/routes/vendor-data-objects.spec.ts` (8 — the exact key set, both
ordering rules incl. NULLs-last, the empty vocabulary, the deliberate cross-vendor *sameness*, an
unverified caller, and the response-schema contract); `lib/data-object-vocabulary.spec.ts` +4 for
`listDataObjectTerms`; the route added to every cell of `vendor.authz-matrix.spec.ts` plus its own
unverified-read and sameness cases (134 total, was 117); `packages/shared/src/api/vendor-attestations.spec.ts`
+8 for the two new schemas, incl. the positive assertion that `aliases`/`id`/`display_order` are
*stripped*. On the web side, five new `*.component.spec.ts` files (92 vendor cases): the
PUT-replaces regression, the duplicate-400 pivot **and its negative** (a `data_object` error with no
`claim_id` must not pivot), the unverified read-only state driven by `me.vendor.verified` rather
than an error, the vendor-frame direction cases including the `vendor_b`-only integration and a
no-`a_to_b` assertion, the collapsed-combobox-only Aria convention, and the notification list's four
states. `apps/web/e2e/vendor-dashboard.spec.ts` gains the tab's live axe pass and an
affirm→assert→clear round-trip against the real endpoints, backed by a claim seeded into
`apps/api/seed/phase2-fixtures.sql` (every environment had zero claims, so the tab rendered
correctly but empty). Suites green: `apps/api` 104 files / 1825 tests, `packages/shared` 26 / 458,
`apps/web` 134 component files / 1146 tests + 43 / 741 under plain vitest.

---

### 6.2 The outcome contract — what each position does next (AECI-961 — 2026-09-15)

**Needs §7.** No migration, no new surface, no new route. One sentence per claim lane, plus the
matching change to what the write announces.

**The defect.** A seated vendor clicked Deny and the lane said `Your position: You say this flow
does not exist`. Nothing said whether the counterparty was told, whether AECi was told, or what the
public listing showed meanwhile. The §7 pipeline was real and entirely invisible. Correcting bad
catalog data is the most valuable thing a seated vendor does for us, and the action had no receipt.
That loop is the whole of the Stage 2.1 rehearsal (`STAGE_2_1_SPEC.md` §1).

**Two operator decisions taken with it, both widening §7.1** — see §7.5's 2026-09-15 correction for
the detector side:

1. **A denial now notifies the counterparty vendor**, not only AECi ops.
2. **`aeci-denied` is renamed `claim-denied` and loses its AECi-origin gate.** Any claim every live
   voter denies raises a finding.

#### The nine states

The states are **not** the four agreement states. Agreement answers what the directory believes;
this answers what the pipeline will do. Two claims can both read `unverified` while one is waiting
on the vendor and the other has a denial queued for the next sweep, and rendering those two
identically is exactly what this section fixes.

| Outcome | Reached when | Sentence |
|---|---|---|
| `no-position` | no own vote, `unverified`, counterparty silent | Nothing is sent to anyone until you affirm or deny this flow. |
| `denied-by-them` | no own vote, `unverified`, counterparty denied | We review denied flows and correct the listing. Until we act, this flow still shows as unverified on the public listing. Record your own position if you disagree. |
| `awaiting-you` | no own vote, `single_source` | You have not answered. We email you a reminder after 14 days. |
| `awaiting-them` | own affirmation, `single_source`, counterparty slot not ours | We ask {Other} to answer after 14 days. |
| `awaiting-them-own-both` | own affirmation, we hold both slots | Nobody else holds this flow, so there is no one for us to ask. It shows on the public listing as confirmed by one vendor. |
| `confirmed`, unstamped | `confirmed`, no version stamps | We ask you to re-confirm after 12 months. |
| `confirmed`, stamped | `confirmed`, version stamps present | Nothing further is needed. |
| `conflict` | `conflict` | If neither position changes within 7 days we email both vendors and review the listing ourselves. |
| `denied` | refuted, counterparty slot not ours | We review denied flows and correct the listing, and we tell {Other} on the next daily check. Until we act, this flow still shows as unverified on the public listing. |
| `denied-own-both` | refuted, we hold both slots | We review denied flows and correct the listing. Until we act, this flow still shows as unverified on the public listing. |

**Every sentence starts at the consequence and never restates the stance.** The lane prints
`Your position: …` directly below it and the agreement badge directly above it, and the
announcement prefixes its own "you denied this flow" — so a sentence opening "You confirm this
flow" said the same thing twice in a row out loud. That was caught in the browser, not in a test,
which is why `vendor-claim-outcome.component.spec.ts` now asserts it. Read a new sentence back in
both places before adding one.

Three agreement/stance pairs are unreachable and deliberately have no state: a lone affirmation is
always `single_source` and a lone denial is always `unverified` (§4.2), so `denied` can never pair
with `single_source` or `confirmed`.

**Two of the nine are splits of a neighbour, and both exist because the shorter list promised mail
nobody sends or denied mail already in flight.** `denied-by-them` is the one unvoted state the sweep
acts on: a lone counterparty denial refutes the claim, so `detectClaimDenied` addresses *this* vendor
on its unvoted slot, and `no-position`'s "nothing is sent to anyone" would have been printed on the
same day we emailed them. `awaiting-them-own-both` is the affirm-side twin of `denied-own-both`: both
slots are occupied, `unvotedSlots` is empty, `detectSilentCounterparty` skips the claim, and the
`awaiting-them` sentence would have named the vendor's own other product as the party being chased.

#### Rules the copy is held to

- **The thresholds are the detector's own.** `SILENT_COUNTERPARTY_DAYS`, `OPEN_CONFLICT_DAYS` and
  `STALE_VERSION_MONTHS` moved to `packages/shared/src/attestation-thresholds.ts`;
  `apps/api/src/lib/attestation-detectors.ts` re-exports all three under their existing names, and
  `apps/web/src/app/vendor/components/vendor-claim-outcome.ts` interpolates the same values. A
  number written into the copy, or rounded into words, is the bug this arrangement exists to make
  impossible. Retuning a threshold now also edits what the portal says — read this table first.
- **A denial does not remove the flow.** `isClaimRefuted` only stops the claim steering the
  product-detail arrow (`packages/shared/src/integration-context.ts`); the pair page still renders
  it as `unverified`. The copy says so rather than implying a deletion that never happens.
- **§6's copy discipline applies unchanged.** No ranking or placement implication, no search
  promise, "Verified" stays an account status. Sentence case, no em dashes.
- **The own-both states exist because the detector has no counterparty to tell.** A write applies one
  position to every slot the caller owns (§5.2), so two own rows mean two owned slots, `unvotedSlots`
  is empty, and no counterparty mail is sent. `mine.length > 1` is how the lane knows, which is the
  same signal the retired `vendor-attestation-control.ts` read for `divergentSlots` (AECI-1156 replaced
  it with the integration detail page; `integration-detail-model.ts` reads `mine.length` directly). **Both** detectors that
  name a counterparty read `unvotedSlots`, so the guard is read on the affirm branch
  (`awaiting-them-own-both`, no `silent-counterparty` mail) as well as the deny branch
  (`denied-own-both`, no `claim-denied` counterparty mail).

#### Two known imprecisions, accepted rather than closed

- **The version-stamp branch reads only what is on the wire.** `VendorOwnAttestation` carries
  `introduced_version_id` and `deprecated_version_id`; the server's `hasVersionData` also counts the
  dormant `introduced_at` / `deprecated_at` columns, which have no authoring path and no backfill
  (§8.4) and are null in practice. The gap can only over-promise a re-confirm nudge, never deny one.
  Widening `VendorOwnAttestationSchema` for it was judged not worth a wire change.
- **`denied` says the counterparty is told even when their product has no seated vendor.**
  `detectClaimDenied` yields no vendor finding in that case and the ops finding still fires. The
  sentence describes the intent, which is accurate about what AECi does; whether we can reach them
  is our outreach problem, not something to qualify in a vendor's receipt.

#### Where it renders

- **On the lane, as plain text, in every state.** Not a live region. Standing state on this surface
  is plain text and events go through the shell's one `VendorPortalAnnouncer` channel
  (`STAGE_2_REALTIME_SPEC.md` §6.3; the reasoning was written out at the `divergentSlots` block in
  `vendor-attestation-control.ts`, retired by AECI-1156, and the successor announces through
  `integration-detail-state.ts`). It renders on a read-only lane too: the consequence is not an
  authoring detail.
- **In the announcement, appended to a stance.** `vendor-integrations-section.ts` replaced
  `@@vendor.attest.live.saved` ("position saved") with `@@vendor.attest.live.affirmed` /
  `@@vendor.attest.live.denied`, each followed by the same `claimOutcomeLine` string the lane
  prints, so the spoken and printed receipts cannot drift. The counterparty name is resolved from
  `VendorPortalStore` by `integration_id`; an echo naming an unloaded integration degrades to the
  stance alone rather than announcing a sentence with a hole in it.
- **In the notification list.** `claim-denied` now has a vendor-facing title
  (`@@vendor.attest.notify.claimDenied`), and `vendor-notifications-list.ts` no longer filters the
  detector by name. It filters on an empty title instead, which is what still protects the list from
  a detector added before its copy is written.

**Acceptance.** Every state names its consequence, quoting the real thresholds. No second
`role="status"`. Affirm and deny announce different sentences. The denial copy never promises
removal. `docs/POST_LAUNCH_MONITORING.md` §3 records that a retune now moves portal copy.

**Test coverage:** `apps/web/src/app/vendor/components/vendor-claim-outcome.component.spec.ts` (21 —
all nine states, both confirmed branches, every threshold assertion interpolating the shared
constant so a hardcoded number fails, the no-removal promise on a denial from EITHER side, the two
own-both states asserting that no counterparty is named or chased, and the
ranking/placement/search sweep); `vendor-claim-lane.component.spec.ts` +4 (the four seeded states,
the denial sentence, the no-live-region property, the read-only lane);
`vendor-integrations-section.component.spec.ts` +2 (affirm vs deny, and the unloaded-integration
degradation);
`vendor-notifications-list.component.spec.ts` two tests inverted from "filters the ops detector" to
"renders and counts a `claim-denied` row". API side in §7.5.

### 6.3 The tab becomes a three-level drill-down (AECI-999 — 2026-09-17)

> **Levels 2 and 3 are superseded by the integration detail page (specified 2026-09-28,
> AECI-1147).** Each integration row now links to its own page, where the data rows, answers and
> the add form live (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.17.1, §6.17.4). The search, the "Integrates
> with" filter, the grouping and the URL state below stay on the list. The status chips move to the
> page's status set (§6.17.2 there). §6.2's outcome sentences stay the contract for what each
> position does next, and the page quotes them verbatim.
>
> **Built 2026-09-28 (AECI-1149, AECI-1156).** The "Health" subsection and the status-chip table
> below it are retired along with `vendor-integration-health.ts`, `vendor-claim-lane.ts`,
> `vendor-integration-card.ts` and `vendor-counterpart-group.ts`'s drill-down. The list's status
> chips read the §6.17.2 set from `vendor-integration-list-model.ts`, not the `health` values this
> section describes, and an old `?status=` value (`conflict`, `needs_you`, `confirmed`, `responded`,
> `empty`) maps to its nearest §6.17.2 key. The body below is history: it describes the drill-down as
> it shipped on 2026-09-17, eleven days before it was retired.

**No migration, no API change, no new route.** The tab rendered every data flow of every
integration fully open: direction, provenance, badge, stance, the outcome sentence, the note and
versions disclosure and Affirm/Deny/Clear, once per flow. One pair with six data objects was six
screens. A vendor could not tell which integrations were healthy without reading all of them.

**The shape.** Three disclosure levels, all collapsed on arrival.

| Level | Component | Collapsed row shows | Open shows |
|---|---|---|---|
| 1. Counterpart product | `vendor-counterpart-group.ts` (`<h2>`) | Logo, name, health pill, counts ("2 integrations · 5 data flows · 1 in conflict · 1 needs your input · 1 confirmed by both vendors"), and the pair-page link beside the button | Level 2 |
| 2. Integration | `vendor-integration-card.ts` (`<h3>`) | Mechanism, source ("On record from AEC Integrations" or "Via {connector}"), "You own both sides" when true, counts, health pill | Level 3 and the add-a-data-flow form |
| 3. Data flow | `vendor-claim-lane.ts` | Data object, direction, your stance, agreement badge. A flow counted as waiting (`claimWaitsOnVendor`) shows its stance as the "Needs your input" pill's chip: Clay dot, never red | Provenance, counterparty line, the §6.2 outcome sentence, the conflict box, the attestation control |

**One integration skips level 2.** When a counterpart has exactly one integration on record (counted
before any filter, `CounterpartGroup.totalIntegrations`) the card renders in
`direct` mode: no second disclosure, and a label reading "The only integration on record with
{product}" followed by the mechanism and source. Opening level 1 lands on the flows. The label is
what tells the vendor there is nothing else to open. Only a counterpart with several integrations
(for example native plus a connector) shows collapsed level-2 rows. It keeps them while a filter hides
all but one, because "the only integration on record" would then be false.

**Health.** `vendor-integration-health.ts`, pure functions, read verbatim from `claim.agreement`. The
portal still never recomputes agreement. States, most urgent first:

| Health | Pill | When |
|---|---|---|
| `conflict` | Conflict (red, with the ✕ shape) | Any flow is `conflict`. Outranks `connector`. |
| `needs_you` | Needs your input | Attestable edge, and a flow with no position of the vendor's own. |
| `responded` | None. The row shows no pill, because nothing waits on the vendor. The status filter chip still reads "You have responded". | Every flow answered, not all `confirmed`. An owns-both edge settles here, because `confirmed` needs two distinct vendors. |
| `confirmed` | Fully confirmed (Forest wash) | Every flow `confirmed`. |
| `connector` | Via connector | `attestable: false` (§14). |
| `empty` | No data flows | No claims. |

A counterpart takes its most urgent integration's state, and its counts are the sum. Pill tones reuse
the overview's "What needs you" pills (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.10). Since AECI-1811
they are `aec-chip` tones, and the old unlayered pill border classes are gone (AECI-1729). The copy says "data flows", not "data points", to match
every other sentence on the tab.

**Order is alphabetical by counterpart, never by health.** An Affirm is optimistic and changes health
on click. A health-sorted list would move the row under the pointer, which
`STAGE_2_REALTIME_SPEC.md` §6.3 forbids.

**Filters.** A search box, status chips and an "Integrates with" select, above the list.

- **Search** matches, per term and case-insensitively, the counterpart name, the integration name,
  the mechanism, the connector, and every data object name. Searching "RFIs" finds the integrations
  that move RFIs.
- **Status chips** are one per health state, each with the count choosing it would give. A chip with
  zero results is hidden unless it is the one selected. Every chip matches the rolled-up health
  except **Needs your input**, which matches any integration with a waiting flow
  (`matchesHealth`). That is the flow-level predicate of the overview's `waitingByProduct`, so a
  waiting row's `?status=needs_you` link still finds a waiting flow on an integration whose health
  is `conflict`. The chips can therefore overlap, and "All" is counted directly, not summed.
- **Integrates with** is Any product, Your own products (`slots.length === 2`), or Other vendors'
  products.
- Filtering is **per integration**. A counterpart shows only its matching integrations, and its row's
  health and counts follow what is shown. "Showing N of M products" and Clear filters appear while a
  filter is active.
- **A new filter closes every group.** It is a new question, and a group left open would keep
  non-matching rows listed.
- **An opened group is pinned.** Its integrations stay listed until the filter changes, even if a write
  stops them matching. Without the pin, Affirm under "Needs your input" would remove the control
  mid-write and take its busy state and any rollback error with it.
- The result count is announced through `VendorPortalAnnouncer`, debounced 600 ms. The filter bar is
  not a live region.

**URL state, so a view can be shared with another vendor administrator.** The routed page sets
`urlState`. The section reads `q`, `status` (a health value), `side` (`own` | `other`) and `open`
(comma-separated counterpart slugs) once on init, and writes them back with
`Location.replaceState`, **never a router navigation**: a navigation trips `withInMemoryScrolling` and
would scroll to the top on every keystroke and every opened row. Unknown values fall back to the
default rather than rendering an empty list. The single-page concept leaves `urlState` off. Back and
Forward restore the filter, because a tab switch is an ordinary router navigation from the replaced
URL.

**The overview links in pre-filtered.** "What needs you" conflict rows and the glance band's "In
conflict" tile add `?status=conflict`. Waiting rows add `?status=needs_you`
(`linkQueryParams` in `vendor-overview-model.ts`).

**What collapsing must not break.**

- Panels hide with the `hidden` attribute, never `@if`, at every level. A collapsed lane keeps its
  attestation control, so a half-typed note survives and an in-flight write still reconciles.
- Disclosure is the hand-rolled WAI-ARIA pattern from `integration-group-card.ts` (ADR 0010
  deviation (c)), not the Aria accordion.
- The pair-page link moved from the card to the group, because the pair page is per product pair.
  It still sits beside the heading button, never inside it, and keeps its destination-specific
  accessible name (§6.7 of the portal spec, the A4 guard).
- Every focus path opens what it targets first. The duplicate-claim pivot and the post-create focus
  open the lane (and a nested card), then focus Affirm after the render that un-hides it.
- Headings are `<h2>` then `<h3>` under the product `<h1>`. The old card's `<h3>` skipped a level,
  which axe reports as `heading-order`.

**Fixture.** `INTEGRATION_PROCORE_VIA_CONNECTOR` gives the Procore pair a second, connector-powered
integration. It is appended last, so index-based spec references to the fixture still hold. It is the
only fixture that renders a nested level 2.

**Test coverage:** `vendor-integration-health.component.spec.ts` (25: every health state and its
precedence, roll-up, grouping and its stable order across a write, search across data objects and
connectors, the side filter, chip tallies, the needs_you chip matching a waiting flow under a conflict, the unfiltered integration
total, URL round-trip and fallbacks);
`vendor-integrations-section.component.spec.ts` (+11 drill-down: all collapsed, the row summary,
direct and nested modes, open state across a store update, the status, text and side filters, the
pin, `replaceState` with and without `urlState`; the six §6.7 link tests moved from the card to the
group, plus a link-outside-the-button test); `vendor-overview-model.spec.ts` +2 (the query params);
`vendor-glance-band.component.spec.ts` (the conflict href carries `?status=conflict`);
`vendor-claim-lane.component.spec.ts` (the read-only lane now has exactly one button, its toggle).
axe on `/preview/vendor-dashboard/products/summit-model-coordination/integrations` with every level
open reports 0 violations.

---

## 7. Detector + notification pipeline (AECI-302)

**Needs §2 and §4.** Turns conflict and staleness into outbound vendor nudges. **Email-only at
launch** (decision §1.3(4)); live in-portal delivery is AECI-516 — **transport resolved 2026-08-19**
as scoped client revalidation, not sockets (`STAGE_2_SPEC.md` §8.6 / ADR 0023 /
`STAGE_2_REALTIME_SPEC.md` §6.2). **Email remains primary**; the portal gains a faster read of the
same ledger, not a second channel.

### 7.1 Detectors

Run as one daily sweep. Each yields `(claim, recipient vendor, detector kind)`.

| Detector | Fires when |
|---|---|
| **silent-counterparty** | a claim sits at `single_source` for > N days — nudge the *silent* slot's vendor |
| **open-conflict** | a claim is at `conflict` for > N days, unresolved — nudge **both** vendors and raise it to AECi ops |
| **stale-version** | an attestation is older than N months with no version stamps, or its `deprecated_version` has passed — nudge the attesting vendor to re-confirm |
| **claim-denied** | every live voter **denies** a claim — raise it to AECi ops **and** tell the counterparty vendor, since a denial-only claim renders `unverified` (§4.2) and would otherwise be invisible. No age threshold: it fires on the next sweep |

*(**Amended 2026-09-15, AECI-961.** The row above read `aeci-denied`: "a vendor denies an
**AECi-seeded** claim — this is a correction signal to AECi, **not a vendor nudge**; route it to the
ops surface". Both halves were withdrawn by operator decision, and the detector was renamed while
production held zero attestation notifications. The origin gate left a dead state — retraction
withdraws a position, no vendor route deletes a claim, so a vendor-origin claim every voter denied
reached nobody at all. Ops-only left the denier with no receipt, because the honest answer the
portal could give was "the other side is never told". The counterparty nudge is un-thresholded for
the same reason: a delay would only make §6.2's acknowledgement vaguer. §7.5 carries the as-built
detail, and **§6.2 is the vendor-facing half — the lane's sentences quote these thresholds
verbatim, so the two cannot be changed independently.** *AECI-1245 (2026-11-02) added the route
that deletes a vendor's own added row, while no other company or AECi has a live answer (§5.2). A
row another company has denied has that live answer, so its adder still cannot delete it, and the
reasoning above stands for it.*)*

> **✅ `cross-grain` is DROPPED (resolved at build, AECI-302, 2026-08-17).** The callout below is
> kept because the reasoning is the decision. `STAGE_2_SPEC.md` §2.4 listed "cross-grain" as a
> fourth detector and `docs/DATA_OBJECT_VOCABULARY.md` §1 says cross-grain detection "keys off
> these terms" — but **no doc in this repo defined it**, and the external concept doc AECI-302
> cited (§4.5/§7) is not in the tree. The **proposed definition** was: because claims anchor to
> the *mechanism* row (`STAGE_1_5_SPEC.md` §3.1, ADR 0018), the same `data_object` between the
> same product **pair** can be claimed with contradictory directions through different mechanisms
> — the native connector says `a_to_b`, the Zapier app says `b_to_a` — so the *pair-level* picture
> is inconsistent while no individual claim is in `conflict`.
>
> **Why it was dropped rather than adopted:** that definition fires on legitimate data. Two
> mechanisms genuinely can move the same object in opposite directions — a native connector that
> pushes and a Zapier app that pulls is a true description of both, not a contradiction, and the
> pair page renders them as the separate mechanism lanes they are. The detector therefore has no
> false-positive floor, and a detector operators learn to ignore is worse than none. Recorded in
> §11 as an explicit deferral, not silently omitted. **Nothing undefined shipped** (the §7 AC).

**Every vendor-addressed finding on a connector-powered edge is dropped (AECI-705 / §14)**, by one
filter in `runAttestationDetectors` rather than four edits inside four detectors. The **ops-routed**
findings survive — both `claim-denied`'s and `open-conflict`'s AECi findings, alongside their
suppressed vendor nudges — because those are AECi's correction signal on its own curation, not a
nudge to a vendor who built nothing. *(Amended 2026-09-15: `claim-denied` used to survive the gate
**entirely**, being ops-only. Its AECI-961 counterparty nudge is vendor-addressed and is dropped
here, correctly — a vendor who did not build the plumbing cannot answer for it either.)*

Thresholds (`N`) are launch-tunable constants, documented in `docs/POST_LAUNCH_MONITORING.md`
alongside the other tunables. **Since AECI-961 they live in
`packages/shared/src/attestation-thresholds.ts`**, re-exported from
`apps/api/src/lib/attestation-detectors.ts` under their existing names, because §6.2's lane copy
quotes them verbatim and the browser bundle cannot import the detector module. Retuning one still
means editing a number and deploying; it now also edits what the vendor portal says.

### 7.2 Delivery

**As amended by AECI-1204 (2026-10-01):** the sweep sends a daily digest, not one email per
finding. The first draft of this section (three per-detector email ids, one email per finding per
seat) is history. See the as-built note at the end of §7.3.

- **Resend**, through `apps/api/src/lib/email.ts`, fail-open like every other send. Two registry
  ids carry the mail: **`attestation-digest`** (vendor seats) and **`attestation-ops-digest`**
  (AECi operators). **Since AECI-1199 there is no hand-written union.** A new id is an entry in
  `apps/api/src/lib/notifications/registry.ts`, and `EmailTemplate` is derived from it. The
  `notification.sent` ledger row records the digest's registry id as `metadata.notificationId`.
- **One digest per seat per day.** The sweep groups the due vendor findings by vendor, then sends
  one `attestation-digest` to each unmuted `vendor_admin` seat. The email lists up to 25 findings
  (`DIGEST_LIST_LIMIT`), counts the rest, and links to the vendor portal. It carries no operator
  copy. The send's dedupe key is `attestation-digest:{vendorId}:{profileId}:{YYYY-MM-DD}` (UTC),
  so a queue retry cannot send a second digest to a seat the same day.
- **Unread threads (AECI-1537, §15.8).** The digest also carries one line per seat, "{N}
  discussions have new messages" (worded "conversations" until AECI-1952). It counts the open threads on the seat's company that still have their claim (AECI-1542) and hold a
  non-deleted message from the other company newer than the seat's `claim_thread_reads.read_at`, or
  any such message when the seat has no marker. Closed threads do not count: they take no reply,
  and a closed thread is reached from its own close notice (§15.8, AECI-1548). The line alone is enough to
  send a digest. It writes no `notification.sent` row, because the portal has its own
  `portal-thread-message` notices. It never quotes a message.
- **Open change requests (AECI-1942).** The digest also carries one line per seat, "{N} change
  requests are waiting for your answer". It counts the open field contests routed to the seat's
  company as owner (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.8). With no finding it leads the digest,
  ahead of the thread line, because the contest's 30-day answer window runs against it. Like the
  thread line it is enough to send a digest alone, writes no `notification.sent` row, and never
  quotes the request.
- **Open data flow reports (AECI-2229).** The digest also carries one line per seat, "{N} data flow
  reports are waiting for your answer". It counts the open Sync Service data flow reports routed to
  the seat's company as owner (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11e.7). With no finding it leads the
  digest when there is no change requests line, and ahead of the thread line. It follows the same
  rules as the change requests line.
- **Ops findings** go out as one `attestation-ops-digest` per `ADMIN_ALERT_EMAIL` address per day (since AECI-1220: `SUPPORT_EMAIL`).
  The key is `attestation-ops-digest:{YYYY-MM-DD}:{first 16 hex of the recipient hash}`. It is per
  address because several addresses would otherwise collide on one key.
- **Unsubscribe.** The digest carries `List-Unsubscribe` (RFC 8058 one-click, pointing at
  `POST /api/notifications/nudges/mute?token=`) and `List-Unsubscribe-Post`. Its footer links to
  the `/notifications/mute?token=` confirm page. Since AECI-1305 that page also has a marketing
  variant, `?list=marketing`, for the `vendor-claim-nudge` opt-out. It uses its own token and
  endpoint, so the two never cross. The mute covers this digest only. Seat invites,
  claim decisions and entitlement-expiry mail still send. The preference lives in
  `notification_preferences` (`DATABASE_SCHEMA.md` §9.10). The contract is in `API_CONTRACTS.md`
  (`/api/vendor/notification-preferences` and `/api/notifications/nudges/mute`). A muted seat is
  not looked up in `auth.users` and gets no token minted. Unmuting in the portal rotates the
  seat's mute token, in the same batch as the update and its audit row, so a mute link in an
  earlier digest stops working and cannot re-mute the seat (AECI-1197 review).
- **In-portal list** — `GET /api/vendor/notifications`, scoped to the caller's vendor, surfaced on
  the §6 tab. Reads the same ledger as §7.3; no separate store. The Messages page puts a "Daily
  reminder email" switch above the list. ON means email me. It is optimistic with a visible
  rollback. The list's framing copy says the digest is the email and this list is the full record.
- Recipient is the vendor's seats (`profiles` with `role='vendor_admin'` + `vendor_id`), emails via
  the existing `fetchAuthUserEmails` seam (degrades to no-send without
  `SUPABASE_SERVICE_ROLE_KEY`).
- **No real-time in this epic.** The §2.3 / AECI-516 surfacing is additive later; nothing here
  assumes it. **As decided 2026-08-19** (ADR 0023 / `STAGE_2_REALTIME_SPEC.md`) that later work adds
  **no channel at all** — it re-reads *this* endpoint on a poll and renders new rows as a
  session-scoped count. So there is no push contract for this section to anticipate, and the
  `audit_log` ledger below stays the single source for both the email and the in-portal view.

### 7.3 Dedupe ledger — `audit_log`, no new table

A daily sweep must not re-nag daily. Suppression uses the existing `audit_log`:
`action: 'notification.sent'`, `entity_type: 'claim'`, `entity_id: <claim id>`,
`metadata: { detector, vendorId, emailedSeats, … }`. Before sending, query the ledger for a
matching row inside the detector's suppression window (30 days per claim, detector and vendor,
unchanged). Rows are written after delivery, by the rule below. This keeps the epic to two
migrations and gives the in-portal list its backing query for free. The same row is the portal
row, so "recorded" and "shown in the portal" mean one thing.

**When a row is written (decided AECI-1204, 2026-10-01).** One row per due finding, decided from
the seat outcomes for that finding's vendor (or the ops addresses):

| Seat outcomes                                                                   | Row | Finding outcome |
| ------------------------------------------------------------------------------- | --- | --------------- |
| At least one seat `sent`, `duplicate` or `unknown`                              | yes | `sent`          |
| Otherwise, and any send `failed`                                                | no  | `failed`        |
| Otherwise, no send `skipped`, and at least one seat muted or tier-suppressed    | yes | `portal-only`   |
| Otherwise (no seat, no address, no `RESEND_API_KEY`)                            | no  | `skipped`       |

Why. A mute is the seat's final answer, and the tier policy refuses on purpose. In both cases the
vendor still sees the finding in the portal, so it is recorded. A Resend failure or a missing key is
not an answer, even beside a muted seat. Writing the row would use up the nudge for 30 days without
anyone being told, so nothing is written and tomorrow retries. A failed send releases its dedupe
key. A seat with no address is not a retry case: it will not have one tomorrow either. So a muted
or suppressed seat beside seats with no address is `portal-only`, and `no-address` alone stays
`skipped` (AECI-1197 review).

- `metadata.emailedSeats` counts the seats with `sent`, `duplicate` or `unknown`. Zero means portal
  only. It is not on the wire for `GET /api/vendor/notifications`.
- `unknown` counts as emailed (AECI-1197 review). The Resend call timed out or threw after the
  request may have reached Resend, so the seat most likely got the digest. Its dedupe key stays
  held, so a same-day retry would be a `duplicate` anyway. Not writing the row would re-list the
  finding tomorrow under a new day key, which is the double nudge the key exists to stop.
- `duplicate` counts as emailed. The key is held by an earlier send of today's digest, which is the
  replay after a ledger write failed. The edge cost is a finding that first appears in a same-day
  re-run. It is recorded as emailed though the earlier digest did not list it. The sweep runs once a
  day, so only a queue retry reaches that window.
- Nothing is recorded if the run aborts before the first send. Every read, and the lazy creation of
  preference rows, happens before it.
- Staging now writes `portal-only` rows with `emailedSeats: 0`, because the tier policy suppresses
  outside seats there. Before AECI-1204 it wrote none.
- `NOTIFY_BATCH_CAP = 200` stays, and so does the per-detector gauge including zero.

**As built (AECI-1204, 2026-10-01).** Before this change each finding was its own email to every
seat. Forty findings meant forty emails per seat in one morning, on the Resend account that also
sends sign-in links, so a complaint spike could have blocked sign-in. The digest and the mute
replace that. Retired ids: `attestation-silent-counterparty`, `attestation-open-conflict`,
`attestation-stale-version`, `attestation-claim-denied`, `attestation-ops-alert`. Added:
`attestation-digest`, `attestation-ops-digest`. The registry held 43 entries after this change. AECI-1203 and AECI-1205 took it to 46, and
`docs/NOTIFICATIONS.md` has the live count. The new metric
outcome is `portal-only` (`OBSERVABILITY.md`). The job-run detail for `attestation-notify` gains
optional `portalOnly` and `digestsSent`. A future drizzle-kit recreate of `profiles` would cascade
into `notification_preferences` and wipe every mute (`docs/migrations.md` §0).

### 7.4 Cron wiring

New daily trigger following ADR 0013 (cron enqueues, queue consumer runs). Add the constant to
`apps/api/src/scheduled.ts` and the **byte-equal** string to `triggers.crons` in
`apps/api/wrangler.jsonc` — for **every** env block that carries triggers, staging and production
both. Pick a slot that does not collide with the existing sweeps (04:00 data-quality, 06:00
moderation, 07:00 stats, 08:00 Algolia sync, 09:00 drift, `*/15` reconciliation, hourly WAF) — and
re-check against `main`, which has added crons since `stage-2` forked (§1.4). Emit a
metric per detector per run (`docs/OBSERVABILITY.md`), including the zero case, so the cron's
liveness is observable. **The zero case is not optional** — a failure-only series is empty on
healthy days, so anything watching it can never distinguish "nothing to detect" from "the cron
never ran". That distinction is why absence detection is a separate mechanism entirely: under
ADR 0024 it is an **external CI liveness sweep** (AECI-647), because PostHog has no
`notify_no_data` equivalent.

### 7.5 As built (AECI-302 — 2026-08-17)

**No migration** (the ledger is `audit_log`, as §7.3 designed), and `0007` stays reserved for the
`aeci-514` / `aeci-515` collision. Decisions taken at build that §7.1–§7.4 did not pre-specify:

- **Thresholds: silent-counterparty 14d, open-conflict 7d, stale-version 12mo, suppression 30d.**
  Exported constants in `apps/api/src/lib/attestation-detectors.ts` /
  `attestation-notify.ts`, documented in `docs/POST_LAUNCH_MONITORING.md` §3. `open-conflict` is
  the tightest because it is the lowest-volume, highest-signal state; `stale-version` is annual
  because **nothing in D1 carries version stamps** (AECI-607 shipped the columns, no backfill), so
  a 6-month N would turn the entire vendor corpus into re-confirm mail six months after the portal
  opens.
- **`cross-grain` dropped** — see the §7.1 callout for the reasoning, §11 for the deferral.
- **The sweep is near-free until vendors actually attest.** Every detector keys off a vendor's
  word, so the shared read pre-filters to claims carrying ≥1 live non-`aeci` attestation:
  `claim_id IN (SELECT claim_id FROM attestations WHERE retracted_at IS NULL AND source <> 'aeci')`.
  That is **zero rows** in every environment today (promote has only ever written `source='aeci'`;
  prod holds 951 claims / 951 attestations), so the job's cost scales with adoption rather than
  with catalog size. It is an `IN (SELECT …)` and not a fetch-ids-then-`inArray` round trip
  because **D1 caps bound parameters per query** — an id list would break silently once adoption
  outgrew the cap.
- **Where each detector measures age from, and why the two directions differ.**
  `silent-counterparty` measures from the **oldest** live affirmation (how long the claim has
  actually been one-sided; using the newest would let the *affirming* vendor's re-confirmation
  reset a clock the silent side never touched). `open-conflict` measures from the **newest** live
  vendor vote — the moment the disagreement came into being. **Both** of `stale-version`'s
  clauses (aged-and-stampless, and deprecation-has-passed) are restricted to **affirmations**: the
  re-confirm email describes the flow as one the vendor recorded, so chasing a denial would invert
  its position, and a denial of a flow that ended needs no re-confirming regardless. The
  deprecation clause additionally carries **no** age threshold — "the version this ended in is
  gone" is a fact, not a duration. Either way the vendor's remedy (retract or extend) removes the
  row from the detector, so it terminates rather than nagging forever.
- **`open-conflict` notifies the *attesting* vendors, not the slot occupants.** `conflict` means
  two identities took opposing positions and those identities are on the rows; a co-owner of the
  same product who never voted is not party to the dispute. An orphaned vote
  (`attested_by_vendor_id` nulled by `ON DELETE SET NULL`) has nobody to notify and is skipped —
  the ops finding still fires, which is precisely why §7.1 pairs the two.
- **`silent-counterparty` is silent in ~~two~~ THREE cases, all correct.** One company owning both
  endpoints affirms both slots → §4.5 collapses it to one voter, so the state *is* `single_source`
  but there is no silent slot and nobody to nudge. A silent product with no `product_vendors`
  row has no seat to email — that is AECi's outreach problem, not a nudge. And, **since AECI-705**,
  the edge is connector-powered, so the silent slot's vendor is silent about plumbing it did not
  build (§14.4). The third is the only one of the three enforced *outside* the detector.
- **`claim-denied` uses `isClaimRefuted`, not an `unverified` check.** `unverified` conflates
  "nobody voted" with "everybody said no"; only the second is a signal, and the whole reason the
  detector exists is that the model renders the two identically. ~~*and excludes `origin = 'vendor'`
  claims: a vendor denying a claim it created itself is a self-correction the §5 retract path
  handles, not an error in AECi's curation.*~~
  *(**Corrected 2026-09-15, AECI-961 — and the detector renamed from `aeci-denied`.** The origin
  exclusion was wrong on its own premise: the §5 retract path withdraws a **position**, and no
  vendor route deletes a **claim**. A vendor-origin claim every live voter denied therefore reached
  nobody — not ops, not the counterparty — and sat on the pair page as `unverified` indefinitely.
  Any refuted claim now raises ops. The same change made the detector emit a **counterparty**
  finding alongside the ops one, so it is no longer ops-routed by definition, and the name stopped
  being true on both counts. Three no-counterparty cases still yield ops only, all from
  `unvotedSlots`: the denier owns both endpoints, the counterparty product has no `product_vendors`
  row, or the counterparty vendor is the denier itself through co-ownership. §6.2 is the
  vendor-facing contract this feeds.)*
- **The inverse slot→vendors lookup landed where §2.5 asked for it.**
  `vendorsForIntegrationSlots(db, integrationIds)` in `apps/api/src/lib/attestation-authority.ts`
  — a different query from the forward resolver (it has no vendor to filter on) but folded through
  the same `slotsForOwnership`, so the §2.1 table still has one implementation. The 404
  non-disclosure rule does not apply: a cron has no caller to disclose anything to, so an unowned
  endpoint is an empty slot rather than an error.
- **`liveAttestationsWhere` is now exported** from `lib/drizzle-helpers.ts` rather than restated —
  the detector read builds its own config (it does not want the pair page's render payload) but
  must apply the identical `retracted_at IS NULL` predicate.
- ~~**Per-item ops emails, and a FOURTH template id.**~~ **Superseded by AECI-1204 (2026-10-01).**
  Struck text is history. The five per-finding ids (`attestation-silent-counterparty`,
  `attestation-open-conflict`, `attestation-stale-version`, `attestation-claim-denied`,
  `attestation-ops-alert`) are retired. Vendor findings now ride `attestation-digest` and ops
  findings ride `attestation-ops-digest`, one email per recipient per day (§7.2). What survives from
  the original decision: the id is the metric tag and the catalogue key, so ops mail keeps its own
  id. What survives from AECI-961: `claim-denied` has a counterparty half and an ops half, and the
  counterparty half still quotes the stance and never the denier's note (AECI-1139). The digest
  lists a `claim-denied` finding with the same rule.
- **The ledger metadata carries more than `{ detector, vendorId }`** — also `integrationId`,
  `dataObject`, `counterpartProduct` and `pairSlugs`. This is what makes §7.2's "gives the
  in-portal list its backing query for free" literally true: `GET /api/vendor/notifications`
  renders from the snapshot with **zero joins**, and a year-old notification stays legible after
  the claim it names has been re-curated or deleted.
- ~~**A ledger row is written only after a successful send**~~ **Amended by AECI-1204
  (2026-10-01).** The row is still written after delivery and never on attempt, and it is still
  written in `db.batch` chunks of 25. The condition changed. A row is now also written when every
  seat was deliberately not emailed (muted, or tier-suppressed). The full rule is the table in
  §7.3. A missing `SUPABASE_SERVICE_ROLE_KEY` (so no resolvable seat address) is still `skipped`
  **with no ledger row**.
- **Banned seats are excluded** — `role='vendor_admin' AND vendor_id=? AND banned_at IS NULL`.
  Deliberately unlike `seatsOf` in `routes/vendor.ts`, which keeps banned seats on the roster so
  co-admins can see a colleague is locked out; a banned seat fails every `/api/vendor/*` call and
  so cannot act on a nudge.
- **`NOTIFY_BATCH_CAP = 200` findings per run** (sends before AECI-1204), ordered most-signal-first (open-conflict →
  claim-denied → silent-counterparty → stale-version) so the cap drops the least urgent work, and
  **logging the dropped count** — no silent truncation. Suppression is applied *before*
  the cap so a suppressed backlog cannot starve findings that need sending.
- **Cron slot `0 10 * * *`** (10:00 UTC = 05:00 EST), last of the daily jobs so a nudge describes
  the state the site is serving. Verified free on this branch **and** on `main` (which has added
  00:15, 03:00 and 05:00 since `stage-2` forked). Queue-backed —
  `aeci-attestation-notify-{staging,demo,production}` + the `ATTESTATION_NOTIFY_QUEUE` binding,
  provisioned by the three deploy workflows — unlike the queue-less read-only gauges, because this
  job sends mail and writes the database. It is also the one job that **rethrows** on an unexpected failure,
  so the consumer retries: a sweep that never ran is a nudge nobody is ever told about, and the
  ledger makes the re-run idempotent for everything already delivered.
- **`GET /api/vendor/notifications` is the codebase's first production read of `audit_log`.**
  Everything else only ever wrote to it. `audit_log_action_idx (action, created_at)` carries the
  scan over a 90-day window (deliberately longer than the 30-day suppression window, so a vendor
  can see the nudge currently suppressing a repeat), capped at 50 rows; the vendor filter is a
  `json_extract` on unindexed `metadata`, which is a considered trade — indexing JSON needs a
  migration and a generated column, and the window already bounds the predicate. Not
  verified-gated (reading is not the capability). Ops rows store `vendorId: null`, so they can
  never match a caller — the isolation is structural, not a clause someone must remember. The
  mapper is tolerant: an unreadable snapshot is skipped, because these rows outlive the code that
  wrote them.
- **Since AECI-1008 (2026-09-18) the feed also carries contest rows.** The contest handlers write
  `notification.sent` rows with `metadata.kind = 'contest'` and `entity_type =
  'integration_field_challenge'`, in the same batch as the contest transition, addressed through
  `metadata.vendorId` to the other side of the contest (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.8).
  They have no `detector`, so the sweep's suppression read (`loadSuppressed`) skips them and they
  can never suppress a nudge. The wire list is now a union on `kind`
  (`VendorAttestationNotification | VendorContestNotification`); the mapper recognises a contest
  row by `kind`, never by the absence of `detector`. The scoping predicate
  (`vendorNotificationLedgerWhere`) is unchanged, so the `notifications` cursor is too. There is no
  email behind a contest row; the portal feed is the whole delivery. The portal's archive
  (`vendor-notifications-list.ts`) renders them with a title per event since AECI-1008 PR B, and
  its framing sentence no longer says every row was emailed (`STAGE_2_VENDOR_PORTAL_SPEC.md`
  §11b.10).
- **Since AECI-1009 (2026-09-22) contest rows include five protest events**: `protested` (to the
  owner, with `metadata.basis` and `metadata.replyDueAt`), `protest_replied` (to the submitter),
  `protest_withdrawn` (to the owner), and `protest_upheld` / `protest_rejected`, which reach
  **both** sides, told apart by `metadata.recipientRole`; a rejected one carries
  `metadata.cooldownUntil` for the submitter. An owner `declined` row carries
  `metadata.protestClosesAt`. The feed exposes these as `recipient_role`, `reply_due_at`,
  `cooldown_until` and `protest_closes_at`, each `null` on older rows, and the portal renders an
  unknown event with a fallback title (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.12.10).
- **⚠️ Merge hazard for `stage-2` / `main`.** `main` carries
  `apps/api/src/lib/cron-schedules.ts` — a `CRON_SCHEDULES` / `ADMIN_CRON_JOB` registry with a
  spec that asserts **byte-equality against `wrangler.jsonc`**. That file does not exist on
  `aeci-514`. When this epic reaches `main`, the new cron must be registered there too (all three
  records plus the display-order array) or that spec fails.

**Test coverage:** `apps/api/src/lib/attestation-detectors.spec.ts` (27 — every detector with its
zero-result case, both threshold boundaries, the both-endpoints and orphaned-vote cases, the
aged-and-stampless denial carve-out, and the `origin='vendor'` carve-out),
`attestation-notify.spec.ts` (18 — the suppression window incl.
per-recipient and per-detector scoping, the Resend-outage and missing-key fail-open paths asserting
**no** ledger row, banned-seat exclusion, ops routing, the cap, and the always-emitted per-detector
gauge), `routes/vendor-notifications.spec.ts` (9 — shape, ordering, window, page cap, cross-vendor
and ops isolation, unreadable-snapshot degradation), plus the new endpoint added to
`routes/vendor.authz-matrix.spec.ts` (85), the inverse lookup in `lib/attestation-authority.spec.ts`
(25), the four templates in `lib/email.spec.ts` (39), and the cron/queue/ack/retry cells in
`scheduled.spec.ts` (27). Suites green: `apps/api` 76 files / 1084 tests, `packages/shared` 25 /
360.

### 7.6 A row the other company added: the `claim_added` notification and the unanswered count (AECI-1153, specified 2026-09-28; built)

> **As built (2026-09-28).** The archive link below is real: `vendor-notifications-list.ts`'s
> `pageLink()` resolves a `claim_added` row against the caller's own `integrations` list and renders
> "Answer it on the integration page" to `…/integrations/:integrationId#change-requests` when it is
> on that list, and nothing when it is not (an owned-only row, or one the read has not settled yet).

**The gap.** When one endpoint vendor adds a data row (`POST /api/vendor/claims`, §5.1), the other
endpoint vendor learns of it only if it opens the right lane, or 14 days later through
`silent-counterparty` mail. The integration page (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.17.2, §6.17.6)
lists "{Company} added {data}. Is this right?" as something that needs the vendor, so the portal
needs the event and the count.

**Who added a row is already stored.** `claims.origin = 'vendor'` with `created_by_vendor_id`
(§2.2). A **counterpart-added row**, from a caller's seat, is a claim with `origin = 'vendor'` and
a non-null `created_by_vendor_id` that is not the caller's vendor. It is **unanswered** while the
caller holds no live attestation on it (`mine = []`), the integration is attestable (§14) and not
retired. No column is added.

**The event: a new notification kind, `claim_added`.** Not a detector, and not in
`ATTESTATION_DETECTORS`. It is an event row like `integration_create` (`STAGE_2_VENDOR_PORTAL_SPEC.md`
§4.7.1), because the thing it reports happened at a moment, not a state that ages.

| Rule | Contract |
| -- | -- |
| Written by | `POST /api/vendor/claims`, **in the same `db.batch`** as the claim, its attestations and their audit rows |
| Row | `audit_log` `action = 'notification.sent'`, `entity_type = 'claim'`, `entity_id` = the claim id, `metadata { kind: 'claim_added', vendorId: <recipient>, addedByVendorId, integrationId, claimId, dataObject: { slug, name }, direction, counterpartProduct: { slug, name }, integrationName, pairSlugs }`. Every field is a snapshot, as §7.5 requires of the ledger. `direction` is framed against the recipient's own product. |
| Recipients | Every vendor holding the **other** endpoint's product through `product_vendors`, minus the vendor that added the row. A caller holding both endpoints tells nobody, the same no-counterparty cases §7.5 lists for `claim-denied`. A product with no `product_vendors` row tells nobody. |
| Never carried | **The note.** The added row's note is private to the other company and AEC Integrations (§5.2), and `audit_log` rows are forwarded to PostHog Logs (`AGENTS.md` §"Audit logging"). The page reads the note live from `counterparty.note`. |
| Connector-powered edges | Nothing to write: `POST` is refused there before the batch (§14). |
| Email | None. The portal feed is the whole delivery, as for contest rows (§7.5). `silent-counterparty` still emails the silent side after 14 days, unchanged. |
| The detector sweep | Unaffected. `loadSuppressed` skips any ledger row without a `detector`, so a `claim_added` row neither suppresses a nudge nor is suppressed. `runAttestationDetectors` reads claims, not the ledger, and needs no change. |
| Feed shape | `GET /api/vendor/notifications` gains a union member `VendorClaimAddedNotificationSchema`: `{ kind: 'claim_added', id, claim_id, integration_id, integration_name, data_object: { slug, name }, direction, added_by_name, counterpart_product, pair_path, created_at }` (`API_CONTRACTS.md` §6.14). **`isAttestationNotification` must name the new kind.** It classifies by naming every non-attestation kind, because a pre-AECI-1008 row carries no `kind`, so a kind it does not name is read as an attestation. |
| Archive copy | Title "{Company} added {data} to an integration on your product". Note line "Tell them whether it is right on the integration page." The row links to `…/products/:productSlug/integrations/:integrationId#change-requests` when the integration is on the recipient's list. |

**The count: `counterpart_added_unanswered` on `GET /api/vendor/integrations`.** A non-negative
integer on the response, beside `integrations` and `owned`, `.default(0)` for deploy skew
(`API_CONTRACTS.md` §6.14). It counts **distinct claim ids** that are counterpart-added and
unanswered from the caller's seat, across the whole vendor, **while the adder's live answer is
Yes** (AECI-1315). Once the adder cancels, clears its answer or says No, no "Confirmed by
{Company}" badge stands behind the row, so it is not counted. The rule is the shared
`isAwaitingCounterpartAnswer` in `packages/shared/src/api/vendor-attestations.ts`. It is computed server-side from the
same rows the list returns, so it can never disagree with them. It exists so the overview's "What
needs you" (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.10) gets one total without re-deriving the AECI-993
dedupe: an owns-both integration is listed twice, and a client sum would count its rows twice.
The integration page derives its per-integration items from each claim with the same rule.
The overview gains one Needs-you-now row, "{N} rows another company added need your answer",
shown while the count is above zero.

**Freshness: no new cursor term** (`STAGE_2_REALTIME_SPEC.md` §2.2).

- The recipient's `integrations` scope moves, because the new claim's `updated_at` is under
  `ownedEndpointJoin` for both endpoint vendors. That refetch carries the new row and the new count.
- The recipient's `notifications` scope moves, because the ledger row matches
  `vendorNotificationLedgerWhere` for the recipient's `vendorId`.
- The adding vendor's own scopes move the same way, and no other vendor's does.

**Tests.** `vendor-attestations.spec.ts`: one `claim_added` row per other-endpoint vendor in the
batch, none for an owns-both caller, none for an endpoint with no vendor, no note in the metadata,
and the batch rolled back whole when the audit insert fails. `vendor-notifications.spec.ts`: the
new member's shape and its isolation from other vendors. `attestation-notify.spec.ts`: a
`claim_added` row suppresses nothing. `vendor-updates.spec.ts`: both scopes move for the recipient
and nothing moves for a third vendor. The count: an owns-both integration counted once, a retired
or connector-powered row not counted, an answered row not counted.

---

## 8. Product-version model (AECI-607)

**Blocks §9.** Migration 2. This is the piece `STAGE_2_SPEC.md` §2.4 assumed was already dormant
in the schema and is not.

### 8.1 Why the dormant stamps are not enough

`introduced_at` / `deprecated_at` are plain ISO dates on an attestation. AECI-303 asks for
"per-product version selectors" and a "source-version × target-version" diff — that needs a
**version entity per product**, which exists nowhere in the schema. Dates cannot answer "what
flowed between Procore 2026.1 and BIM 360 v5"; only a version can.

### 8.2 Shape

`product_versions`:

| Column | Notes |
|---|---|
| `id` | UUID PK |
| `product_id` | → `products(id)` `ON DELETE CASCADE` |
| `label` | e.g. `2026.1`, `v5.2` — vendor-authored, free text |
| `released_at` / `sunset_at` | ISO date, nullable |
| `sort_key` | **INTEGER NOT NULL** — the load-bearing column |
| `created_at` / `updated_at` | conventions as elsewhere |

Indexes: unique `(product_id, label)`, plus `(product_id, sort_key)` for the ordered read.

> **`sort_key` is not optional.** Version labels do not sort lexically — `'2026.10' < '2026.9'` as
> strings, and `'v10' < 'v9'`. Every ordering, every "is this version before that one" comparison
> in §9, and the "latest" default all key off `sort_key`, never off `label` or `released_at`
> (which is nullable). The API must never expose an ordering derived from the label.

`attestations` gains `introduced_version_id` / `deprecated_version_id` → `product_versions(id)`
`ON DELETE SET NULL`, **alongside** the existing date stamps, which stay as the coarse fallback for
claims with no version data. **The referenced version always belongs to the attesting side's own
endpoint product** — a `vendor_a` attestation stamps versions of product A. That keeps versioning
inside the same authority boundary as §2.1, so no vendor can make claims about the counterparty's
release history.

### 8.3 Authoring

Vendor-authored only at launch: `/api/vendor/products/:id/versions` (CRUD), scoped by the same
ownership check `PATCH /api/vendor/products/:id` already uses — ownership proven first, miss is a
404. **Promote does not ingest versions** at launch: that would need a review-app table, a
`claims[]` contract extension and a bamako change for a capability only vendors with active attestation access can use
anyway. Recorded as a deferral (§10), not an oversight.

### 8.4 As built (AECI-607 — 2026-08-14)

Shipped as **migration 2 of two**: `apps/api/migrations/0022_slim_iron_lad.sql` (shipped as
`0008_*`, renumbered by AECI-619 — §1.4), plus the pure
ordering primitive `packages/shared/src/version-sort.ts`, the wire contract
`packages/shared/src/api/product-versions.ts`, the CRUD handlers
`apps/api/src/routes/vendor-product-versions.ts`, and a new shared guard seam
`apps/api/src/routes/vendor-shared.ts`. Constraint coverage lives in
`apps/api/src/test/d1.spec.ts` alongside §2.5's. `docs/DATABASE_SCHEMA.md` §5a.2/§5a.3,
`docs/API_CONTRACTS.md` §6.14, `docs/AUTH_AND_RLS.md` §4.4 and `docs/CACHE_STRATEGY.md` §5(b2) are
brought forward to match. Decisions taken at build that §8.1–§8.3 did not pre-specify:

- **The migration shipped as `0008`, and the gap was deliberate.** (It is `0017` now — AECI-619
  moved both of this epic's migrations to the end of the chain when `main`, already at `0015`,
  merged in. The reservation still did its job: nothing had to be squeezed into a gap.)
  `origin/aeci-514` and
  `origin/aeci-515` (Paid Tiers) each independently generated a **different** `0006_*.sql` —
  `0006_lyrical_leper_queen` here, `0006_easy_sandman` (`vendor_entitlements`, AECI-609) there.
  They collide when both epics merge to `stage-2` and whichever merges second must renumber;
  leaving `0007` free gives that reconciliation somewhere to land without touching this file.
  Verified that the gap is inert: `db:generate` still reports "No schema changes" (drizzle-kit
  reads `meta/_journal.json`, not the file sequence), `wrangler d1 migrations apply` applies in
  filename order, and the test harness sorts `*.sql`. **The `aeci-514`/`aeci-515` `0006` collision
  itself is unresolved and is not this issue's to fix.**
- **The two `ALTER`s are hand-authored — §2.5's finding reproduced exactly.** `drizzle-kit
  generate` emitted `ALTER TABLE attestations ADD introduced_version_id text REFERENCES
  product_versions(id)` with **no `ON DELETE` clause at all**, silently dropping the SET NULL §8.2
  specifies. Left as generated, SQLite's default RESTRICT would have made deleting a version
  *fail outright* rather than degrade the stamp. The `CREATE TABLE` + indexes are untouched
  generator output (`CREATE TABLE` does emit the full FK clause). The `d1.spec.ts` case
  "degrades an attestation version stamp to NULL on version delete" is the regression guard — it
  runs the real migration files, so a future regeneration silently reverting the clause fails CI.
- **`sort_key` is derived from the label, and overridable.** `deriveVersionSortKey` packs the first
  three numeric runs into one base-100000 integer — `2026.9` → 20_260_000_900_000, `2026.10` →
  20_260_001_000_000 — maxing out at `MAX_VERSION_SORT_KEY` (999,999,999,999,999), an order of
  magnitude under `Number.MAX_SAFE_INTEGER`, so the value survives JSON, D1's INTEGER column and JS
  arithmetic intact. Segments beyond the third are ignored and an oversized run clamps; both are
  lossy on purpose, since the alternative is a key that leaves the safe-integer range. A digit-free
  label (`'LTS'`, `'Fall release'`) derives **0**, which is why the create API accepts an explicit
  `sort_key` — the derivation is the default, not the rule.
- **The tiebreak is `created_at`, then `id` — never `label`.** Ties are legal (the unique index is
  on `(product_id, label)`, not `sort_key`, and every digit-free label derives 0), and §9's
  "previous version pair" needs a *total* order. Falling back to the label would reintroduce
  precisely the lexical ordering this section forbids; insertion order is arbitrary but honest.
  `compareProductVersions` and the SQL `ORDER BY` are the same rule written twice and say so.
- **`PATCH` never re-derives `sort_key` implicitly.** Changing `label` alone leaves the key where it
  is; explicit `sort_key: null` means "recompute from the (new) label"; a number sets it. A silent
  re-derive would discard a deliberate override the moment a vendor fixed a typo in a label. This
  is the only field on the `/api/vendor/*` surface where `null` means *recompute* rather than
  *clear*, and it is called out in the schema doc-comment for that reason.
- **Writes are Verified-gated; the read is not.** §8.3 named only the ownership check, but §1 makes
  authoring a Verified-vendor capability and versions exist solely to stamp attestations, so
  `POST`/`PATCH`/`DELETE` require `vendors.verified` (**403**) while `GET` needs only ownership —
  gating the read would 403 a vendor out of its own data instead of letting §6's tab render
  read-only and explain what verification unlocks. **Ownership (404) is evaluated before
  verification (403)**, so a non-owner never gets the 403 that would confirm the product exists.
  The check is `assertVerifiedVendor()`, deliberately ONE function with ONE call site per handler:
  it is a stand-in for `requireCapability('attestation.author')`, whose registry AECI-610 has
  already shipped on `aeci-515` (`@aeci/shared/entitlements` declares the id) and whose guard
  AECI-611 adds. Swapping it at the `stage-2` merge is mechanical. It **reads** `vendors.verified`
  and never writes it — `aeci-515` lints that column's writes down to the entitlement mirror.
  *(Swapped in AECI-623: the version writes now answer `403 ENTITLEMENT_REQUIRED`.)*
- **A shared vendor-route seam was extracted, and §5 should build on it.**
  `routes/vendor-shared.ts` now owns `sessionVendorId` / `parseJsonBody` / `purgeTags` /
  `afterVendorWrite` / the audit source, plus `requireOwnedProduct()` — the **product-grain**
  counterpart to §2.3's integration-grain `resolveAttestationSlots()`. Same `product_vendors`
  source, same 404-never-403 property, different question; neither re-derives the other.
  `createUpdateVendorProductHandler` was refactored onto it so the ownership rule has exactly one
  implementation. `requireOwnedProduct` returns the caller's `vendors` row alongside the product
  precisely so the capability gate costs no extra D1 hop.
- **The purge is `product:{slug}` and nothing else.** The pair page embeds `product:{slug}` for
  both endpoints (`CACHE_STRATEGY.md` §3 rule 2), so one tag also drops every pair page the product
  appears on — where §9's selectors will render. `index:products` is omitted because versions never
  appear on the catalog. And `products.updated_at` is deliberately **not** stamped: versions do not
  feed the Algolia record, so bumping it would drag the product through the nightly sync for
  nothing — the exact inverse of the taxonomy-edit case, whose comment explains why the bump *is*
  mandatory there.
- **`errors.ts` gained a `product_version` resource kind** so the 404 envelope names the right
  thing. `audit_log.entity_type` needed nothing — it is deliberately unconstrained.
- **Duplicate labels are pre-checked, with the index as the backstop.**
  `product_versions_label_key` is the guarantee; the read before the batch exists so a vendor gets
  a `400` naming `label` instead of a constraint violation surfacing as a 500 — the same
  resolve-everything-that-can-fail-first discipline as taxonomy-term resolution.
- **Applied to remote `aeci-app-preview` by hand**, per `docs/migrations.md` §0 — which at the time
  was the only way, because CI migrated staging/demo/production only. **Moot since 2026-10-10
  (AECI-1268):** the preview tier and its `migrate-preview` job (AECI-828) were retired.

---

## 9. Version-diff timeline + per-product selectors (AECI-303)

**Needs §8.** The reader-facing payoff, and the first concretely gateable paid capability.

### 9.1 The view

- Two selectors on the pair page — **context-product version × other-product version** — defaulting
  to **latest × latest**.
- For a selected version pair, each claim resolves to **added / removed / unchanged** relative to
  the previous version pair. Presence rule: a claim is present at (vA, vB) when, for each attesting
  side, `introduced_version.sort_key <= selected.sort_key` and (`deprecated_version` is null **or**
  `selected.sort_key < deprecated_version.sort_key`). **A claim with no version stamps is always
  present** — that is the Stage 1.5 baseline and it must not vanish from the default view.
- Per-claim timeline from the append-only attestation rows (§2.1 retract-then-insert + the version
  stamps). It lists only the claims the pair read shows. An unbacked vendor-created claim (§2.2,
  AECI-1314) has no public timeline until any company affirms it or AECi seeds it.

### 9.2 Two things that are easy to miss

- **Cache key.** The selectors are **content-affecting URL params**, so they belong in
  `PAIR_PAGE_CACHE_KEY_PARAMS` in `apps/web/src/app/core/route-cache-key.ts` — exactly as `?view` was for
  the Basic/Detailed toggle (`STAGE_1_5_SPEC.md` §8, `CACHE_STRATEGY.md` §4a). Omitting this
  serves one visitor's version selection to everyone.
- **SEO.** A non-default version selection must be **`noindex`** and canonicalise to the default
  pair URL. Otherwise every (vA × vB) combination is an indexable near-duplicate — a combinatorial
  explosion against the canonical discipline of `STAGE_1_5_SPEC.md` §7.3 / §11.2.

### 9.3 The entitlement seam (for AECI-304 / AECI-515)

The hard invariant from `STAGE_2_SPEC.md` §8.1(4): **the latest-version view — and the latest
conflict / single-source state — are always free and full-fidelity to readers.** Only the
*historical* diff depth is gateable.

Implement it as **one seam**, `canViewVersionDiff(...)`, consulted in the pair resolver and the API
— **not** as entitlement branches scattered through the render path (`STAGE_2_SPEC.md` §2.2:
"entitlements are data, not code branches scattered across the app"). Design checklist applies as
in §4.3.

**Built (AECI-304, 2026-08-19).** The seam no longer defaults to `true`: it forks on **the pair's
two endpoint vendors' tiers**, and historical depth is open when *either* holds
`'integration.version_diff'`. The `!historical → 'full'` early return is untouched and still runs
first, so the free latest view is decided before any entitlement is consulted. Exactly the two
consult sites AC5 fixed remain — `resolveDiffAccess` (`apps/api/src/lib/pair-version-diff.ts`) and
the web pair resolver's `gateHistoricalDepth` — asserted by `version-diff.consult-sites.spec.ts`.
Tiers are derived by `vendorTiersFromMirror` off `vendors.verified`, because
`STAGE_2_PAID_TIERS_SPEC.md` §2.5 forbids a public read path from querying the entitlement table;
the mirror exists precisely so reads do not have to. See the two resolved ⚠️ notes in §9.4.

**As revised (AECI-1266, 2026-10-12): AC5 reopened, one consult site.** `canViewVersionDiff` now has
exactly **one** consult site repo-wide: the API wrapper `resolveDiffAccess`
(`apps/api/src/lib/pair-version-diff.ts`). The web re-gate `gateHistoricalDepth` in
`apps/web/src/app/products/products-pair.resolver.ts` is deleted.
`version-diff.consult-sites.spec.ts` now sanctions only the API file.

- **Why.** The web re-gate read `verified` off the public payload. AECI-1266 drops `verified` from
  `VendorLink`, because it told any reader which vendors pay. So the web resolver has nothing to
  gate on. The API already clamps, and its `diff_access` enum is the authority. The web renders
  what the API returns.
- **Rejected alternative.** A pair-level "entitled" field on the payload would let the web keep its
  re-gate. It would also re-publish the paid flag under a new name, so it was not added.
- **Where tiers come from now.** `vendorTiersFromMirror` still reads `vendors.verified`. It reads
  it off the raw vendor row inside the API, through `pickPrimaryVendorRow`
  (`apps/api/src/lib/drizzle-helpers.ts`). It no longer reads it off `ProductListItem.vendor`.
  `pickPrimaryVendor` wraps the same helper, so the gate and the payload name the same primary
  vendor.
- **Rollback caveat.** The web re-gate only guarded against an API Worker older than AECI-304,
  which shipped 2026-08-19. Only a rollback of more than about seven weeks brings that case back.
  With no vendor entitled today, it is harmless anyway.
- **Deploy-order window.** If the API deploys before the SSR Worker, the old SSR Worker sees
  `verified` as undefined. Its re-gate then strips the version diff on entitled pairs until the web
  deploy lands. This is harmless today, because no production vendor is entitled.

### 9.4 As built (AECI-303 — 2026-08-18)

**No migration.** Every column already existed: `product_versions` and the two attestation FKs
landed with §8/AECI-607. The work is a pure read + render layer, plus one new public endpoint.

Shipped as the pure rule module `packages/shared/src/version-diff.ts` (reached as
`@aeci/shared/version-diff`), the row-shaped glue `apps/api/src/lib/pair-version-diff.ts`, the wire
additions in `packages/shared/src/api/product-pairs.ts`, the widened pair read + the new timeline
handler in `apps/api/src/routes/integrations.ts`, and on the web the selector component
`apps/web/src/app/products/pair-version-select.ts` plus changes to `products-pair.ts`,
`products-pair.resolver.ts`, `claim-provenance.ts`, `app.routes.ts` and `server-runtime.ts`.
`docs/API_CONTRACTS.md` §6.3/§6.14, `docs/CACHE_STRATEGY.md` §4a/§7.2, `docs/AUTH_AND_RLS.md` §4.4,
`docs/DATABASE_SCHEMA.md` and `docs/STAGE_1_5_SPEC.md` are brought forward to match.

Decisions taken at build that §9.1–§9.3 did not pre-specify:

- **The params carry a version LABEL, not an id** — `?context_version=2026.1&other_version=v5`.
  Labels are unique per product (`product_versions_label_key`), so they are a natural key, and the
  whole value of the feature is a link somebody sends a colleague. It also let the wire drop both
  `id` **and** `sort_key`: the browser has nothing to compare because the API resolved everything,
  and withholding `sort_key` is what structurally stops it re-deriving the ordering §8.2 forbids.
  Accepted cost: a rename rots an old link. It degrades to latest, and §9.2 keeps such URLs out of
  the index anyway. Names live in `@aeci/shared/version-diff` because **four** places across three
  packages must agree on the spelling — including the SSR Worker's `cacheKeyParams`, which cannot
  import them (it is the Worker entry) and so carries a literal, asserted in `cache-key-url.spec.ts`.
- **A bad label degrades to latest; it never 404s.** Unknown, renamed, empty, or over-60-char all
  resolve to latest, and `version_diff.selected` echoes what was actually used. A 404 would render
  the NotFound shell for a page that exists. Matching is exact and **case-sensitive** — the unique
  index has no `NOCASE` collation, so a case-insensitive match could be ambiguous, and ambiguity
  here silently shows a different diff.
- **"The previous version pair" steps each side back ONE release, independently** (§9.1 leaves it
  undefined). A side with no predecessor holds its current version; `null` when *neither* can step
  back, and then every present claim reads `unchanged` — the earliest pair is a baseline, not a wave
  of additions. Two rejected alternatives, both worth naming because both look reasonable:
  *step only the context side* breaks orientation symmetry (the same pair from its two URLs would
  compute different diffs from identical data), and *merge the two timelines and step back the
  globally-newer version* requires comparing `sort_key` **across products**, which is meaningless
  arithmetic that looks like it works — the key is packed from each product's own labels
  (Procore `2026.1` → 20_260_000_100_000, Revit `v5.2` → 50_000_200_000). A third option, walking
  back until the claim set actually differs so the diff is never a no-op, is nicer UX but O(|A|×|B|)
  and makes "added" mean "added at some unspecified earlier point"; noted, not built.
- **Presence compares through `compareProductVersions`, not raw `sort_key`.** §9.1 words the rule in
  terms of `sort_key <= sort_key`, which is the same thing whenever keys are distinct. The
  comparator is used anyway because ties are legal (the unique index is on `(product_id, label)`,
  and every digit-free label derives 0) and §8.4 records that the `created_at`/`id` tiebreak exists
  *precisely* so §9's previous-pair has a total order. One comparator, not two that agree by luck.
- **A claim present at NEITHER the selected nor the previous pair is dropped from the response.**
  The rule §9.1 omits, and without it a pair with a long release history renders every flow it ever
  had. `removed` claims (absent now, present before) DO render, struck through — and are excluded
  from `sync_headline`, because "N data objects sync" must not count a flow that has stopped. That
  filter sits at the single `computeSyncHeadline` call site rather than inside the shared engine,
  which stays a pure function of `{ agreement }` and owes the diff contract nothing.
- **The diff applies uniformly, INCLUDING at latest × latest** (confirmed with the PO). Once a vendor
  stamps a deprecation, that flow stops rendering as live on the free, indexable view and stops
  counting in the headline. §8.1(4) demands the latest view be *full-fidelity*, and rendering a flow
  the vendor says is gone is the opposite of fidelity. The alternative — diff only on non-default
  selections — would make the default the one place presence is not enforced.
- **`version_diff` is `null` unless a release exists AND a live attestation is stamped**, and that
  single null is the entire browser-side suppression rule: no selectors, no markers, no summary, no
  history affordance. Both facts are server-side only, which is what turns "renders identically to
  today" from a rendering discipline into a structural guarantee. A side with fewer than two
  releases additionally renders no selector — a one-option combobox is the no-op control `hasDetail`
  already exists to suppress, and a *disabled* control is worse than none.
- **`noindex` follows the RESPONSE, not the request** (`version_diff.is_default === false`). A stale
  or garbage label degrades to latest, so the page *serves* canonical content and marking it
  `noindex` would describe a page nobody is being shown; the already-query-stripped canonical
  dedupes the URL. More importantly it keeps `applyResolvedMeta` a pure function of the payload,
  which both resolver branches already call with nothing else — making SSR/client divergence
  **structurally** impossible rather than test-enforced. That is strictly stronger than the
  `taxonomy-browse.resolver.ts` precedent it follows, which has to keep `kind` in scope. The
  canonical itself needed no code: it was already orientation-normalised and query-stripped.
- **The route needs an explicit `runGuardsAndResolvers`, and it must be the PREDICATE form.**
  Angular's default policy is `paramsChange`, which its own typedoc says "does not include query
  parameters" — so copying the `?view` pattern verbatim gives selectors that rewrite the URL and
  refetch *nothing*, dead until a reload. `paramsOrQueryParamsChange` would fix that and regress
  `?view` into an API round trip on every Basic/Detailed toggle. The predicate fires only when a
  version selector moves. Both halves are pinned in `products-pair.spec.ts`.
- **A pre-existing TransferState orientation bug was fixed here** (in scope by the PO's call, since
  AECI-303 touches the same line). The key was `orientation-independent` (`{min}__{max}`) and the
  resolver's comment described the shared slot as a feature — but the payload is
  orientation-**dependent** (`context_product`/`other_product`, the context-relative `direction`,
  `attestor`), `TransferState.get()` never deletes, nothing clears the store after hydration, and
  only ONE of a pair's two URLs is SSR'd per document. So the shared slot could only ever produce a
  **false** hit, reachable in two clicks: SSR from revit, rail-link to `/products/procore`, then
  into the procore-context pair — path params changed, the resolver re-ran, `hasKey` was still true,
  and the page rendered the two products swapped relative to its URL. The key now carries every axis
  the payload depends on: `contextSlug|otherSlug` **in URL order**, plus the selection. Both
  regressions have their own test. `STAGE_1_5_SPEC.md` §11.2 (AECI-340, dual-orientation indexing)
  is the issue that would have surfaced this loudly; it inherits the fix.
- **The timeline is a separate, lazy, browser-only endpoint** — `GET
  …/integrations/:otherSlug/timeline` — not inline on the pair response. The decisive argument is
  the cache, not payload size: history is the gateable depth, and the pair page lands in a shared,
  URL-keyed 900s edge entry, so baking it in would break `STAGE_1_SPEC.md` §9.1a the moment AECI-304
  makes the gate visitor-dependent. An `/api/*` response is `private, no-store`, a legal home for
  per-reader content. It is also the only unbounded payload in the system. Pair-scoped rather than
  claim-scoped so one fetch serves every popover, which is why `ProductPairClaim` gained an
  `id` — exposing nothing new in kind, since `ProductPairMechanism.id` is already a UUID on the wire
  and AECI-604 guarantees claim ids survive a re-promote.
- **The timeline is the ONE endpoint in the system that omits `liveAttestationsWhere`.** It reads
  two configs: `integrationTimelineConfig`, and its evidenced-pair twin
  `connectorEvidencedPairTimelineConfig`, added by AECI-1035 so claims on a connector-evidenced pair
  have a history too. Retracted rows are the point. Their doc comment says so loudly and
  forbids calling `computeAgreement` on its output — routing history through the vote engine is
  exactly how a withdrawn assertion finds its way back into a tally, the hazard §2.5 handed to §4.
  The one allowed call is `isClaimPubliclyBacked` (AECI-1314). It hides the history of a claim the
  pair read hides. It computes no agreement and counts only live rows.
- **The seam clamps; it never 403s.** A 403 would make the gate a control-flow branch (§2.2 forbids
  that) and the SSR resolver treats a non-200 as the NotFound shell — so a shared historical link
  would cost the reader the **free** latest view, inverting §8.1(4). Gated ⇒ 200, selection clamped
  to latest, `previous: null`, no `version_status`, `diff_access: 'latest_only'`. The web renders a
  locked state from that one enum.
- **The seam lives in `version-diff.ts`, NOT `entitlements.ts`.** That path is already taken on
  `origin/aeci-515` by AECI-610, whose `CAPABILITIES` list already declares
  `'integration.version_diff'` — a same-path file would be a merge conflict at the `stage-2`
  reconciliation. The `!historical → 'full'` early return **is** §8.1(4) written as a labelled line
  of code; AECI-304 must replace only the line below it. Taking `historical` as an input, rather
  than asking the seam a bare entitlement question, is what makes the invariant
  unremovable-by-accident. `aeci-515` also adds a file-scoped `no-restricted-imports` for its
  zod-free domain modules; `version-diff.ts` was added to that rule at the merge — **done**, see the
  last bullet below.
- **AC5's "exactly two places" needed a wrapper.** Two API handlers need the access answer (the pair
  read, whose `historical` depends on the selection, and the timeline read, which is always
  history), so a direct call in each would make three. `resolveDiffAccess` in
  `lib/pair-version-diff.ts` is the sole `canViewVersionDiff` importer in `apps/api`; the web pair
  resolver is the other. The `assertVerifiedVendor` precedent — "ONE function with ONE call site per
  handler" — is a looser rule that would not have satisfied the literal AC. *(As revised
  (AECI-1266, 2026-10-12): the web consult is deleted, so `resolveDiffAccess` is the only consult
  site repo-wide. See §9.3.)*
- **✅ The cache constraint AECI-304 inherited — discharged by construction.** This note warned that
  the clamp was edge-cache-safe only while the seam returned a constant, and named three escape
  routes if it started depending on a cookie or session. **None were needed:** AECI-304 kept the
  gate **URL-derived.** The pair's two endpoint vendors are a function of the two product slugs in
  the URL, so a gated pair page is still storable in the shared, URL-keyed entry and still
  shareable — no cookie, no session, no `Cache-Control: private`, no new cache-key axis, and
  `cacheKeyParams` is unchanged. Invalidation needed nothing new either: an entitlement flip already
  purges `vendor:{slug}` for every product an entitled vendor owns
  (`apps/api/src/lib/vendor-cache-tags.ts`), and the pair route embeds both endpoints' `product:`
  tags (`apps/web/src/server/cache-tags.ts`). *(As revised (AECI-1266, 2026-10-12): the tag set is
  unchanged. The `product:` tags are now the ones that guard this gate, since the claim CTA no
  longer reads the mirror.)* **The one place it still bites:** SSR `TransferState`
  is serialized into the cached document, so the gate must run **before** `transferState.set` —
  clamping after would ship the full payload inside the cached HTML.
- **✅ Whose entitlement is this? Resolved: the PAIR'S VENDORS, never the reader.**
  `entitlements.ts` puts `'integration.version_diff'` in the **vendor** tier ladder, §9.3 puts the
  seam in the **public reader** path, and `STAGE_2_SPEC.md` §8.1(4) says vendors pay, always —
  viewer-pays tooling is out of scope. Only one reading satisfies all three, and it is the one that
  shipped: historical depth opens when **either endpoint vendor of the pair** holds the capability.
  A reader never pays, is never identified, and is never asked to sign in. The weak
  `viewerTier: string | null` parameter is **gone** — the request carries **no viewer axis at all**,
  which is simultaneously the §8.1(4) guarantee and the reason the page stays cacheable.
  `VersionDiffRequest` now takes `{ historical, pairVendorTiers }`.
- **The zod-free lint rule landed.** `packages/shared/eslint.config.mjs` carries a
  `NO_ZOD_IN_VERSION_DIFF` block scoped to `src/version-diff.ts`, banning `zod` and `api/*` for the
  same reason as `entitlements.ts`: the module ships in the lazy product-pair route, and
  `api/product-pairs.ts` imports **from** it, so the dependency must stay one-way. See
  `ANGULAR_STYLE_GUIDE.md` §24 "Package-local guards".
- **The selector is the first SSR-rendered Angular Aria combobox in the repo**, and that forced one
  divergence from `admin-select.ts`: **static ids derived from the side, never a module counter.**
  Both existing instances carry `let nextId = 0`, justified in their own comments by being
  browser-only; module state persists per Worker isolate, so a counter would emit ids that differ
  between the server render and the client and break `aria-labelledby` after hydration. Verified
  live: two separate SSR requests emit identical `pair-version-trigger-{context,other}`, the listbox
  is **not** in the SSR payload (it lives inside `[cdkConnectedOverlayOpen]`), and the page hydrates
  with zero console errors. A shared `choice-select` extraction covering all three call sites is a
  real consolidation signal but needs its own issue.
- **No cookie counterpart to `aeci_pair_view`.** That cookie works because Basic/Detailed is a
  global, product-independent preference. A remembered `2026.1` is meaningless on another pair,
  §9.3's invariant is that a reader lands on the LATEST view, "latest × latest is the default" must
  track newly-published releases, and the cookie's cache-safety proof (written on click, read only
  post-hydration) would mean a **content** change plus a robots-tag flip *after* the crawler read
  the head.
- **Diff markers sit at the row START, never in the right-hand cluster.** Separation by position is
  what stops them competing with the agreement badge: left = what changed in this version, right =
  who agrees about it. `added` takes a Forest **start rule** (not the `--accent-primary-soft` wash,
  which is the `confirmed` chip's and would read as "confirmed" by proximity); `removed` takes a
  neutral strong rule plus a strikethrough and a step to `--text-secondary` — **never**
  `--status-error`, since `conflict` is the only red and a second one would collapse "vendors
  disagree" into "no longer supported". Clay is excluded on both counts. `unchanged` renders
  nothing, which is both the majority state and what keeps the default view byte-identical. Each
  state carries a glyph **and** a visible text label, so nothing is colour-only (WCAG 1.4.1).
- **No Mobbin anchor was picked, deliberately** — the same call §6's as-built recorded and the
  standing precedent for anchorless surfaces (`DESIGN.md` §"Named Rules"; the Phase 8.3 admin
  console). The pair page has three shipped layers and a settled chip/token vocabulary, which this
  surface inherits. **The Linear AC's phrase "the pair page's existing Mobbin anchor site" is not
  satisfiable as written** and should be amended to name the inherited vocabulary instead.
- **History dates are UTC-pinned**, per the `maintenance-marker` precedent. The stamps are date-only
  (`2026-01-15`, which `Date` parses as UTC midnight), so ambient-zone formatting would render
  **January 14** for every reader in the Americas *and* drift from the UTC SSR render. The version
  **label** is the primary token in each entry and the date a secondary clause, because the ordering
  axis is the version, never the nullable `released_at`.
- **The pair page had no row in the axe sweep at all** (`apps/web/e2e/phase2-a11y.spec.ts`), which is
  how the design checklist's axe step went unenforced in CI for the surface that owns the claim
  lanes. Added — and it passes, as does a dedicated `products-pair.spec.ts`. That file's interaction
  block is **self-skipping** on whether any pair has a stamped attestation (the `search.spec.ts`
  shape), because no environment has one; `apps/api/seed/version-diff-fixtures.sql` +
  `pnpm --filter @aeci/api db:seed:version-diff:local` is the reproducible local input that makes it
  run. It is deliberately NOT part of `db:seed:local` — every other pair page should keep showing
  the launch-reality default so a regression there stays visible.

> **As-built (2026-09-24) — the History section was removed from the pair page.** The
> `ClaimProvenance` popover no longer embeds a per-claim History section: its `timeline` input and
> `historyRequested` output are gone, `products-pair.ts` dropped its lazy `loadTimeline()` browser
> fetch, and `fetchPairTimeline` was deleted from `apps/web/src/app/core/api/product-pairs.ts`
> (`pairPath` also lost its `suffix` param). Everything else this section describes is unchanged
> and still deployed: `GET …/integrations/:otherSlug/timeline`, `integrationTimelineConfig`,
> `toClaimTimelineEntry` (which since AECI-1139 returns `note: null` for every row, §4.3), and
> `resolveDiffAccess`'s gating all still run — the endpoint simply has no web consumer left to call it. The version-diff **markers**
> on the claim rows (added/removed/unchanged, the diff-marker bullet above) are a separate
> mechanism from the History section and are unaffected. `docs/API_CONTRACTS.md`'s timeline section
> and `docs/AUTH_AND_RLS.md` §4.4 carry the matching note.

---

## 10. Docs: attestation authz + API/schema contract sweep (AECI-608)

Runs alongside; finishes what each sub-issue seeds (the AECI-525 pattern).

- **`docs/AUTH_AND_RLS.md`** — ✅ **done by AECI-301**: the four `/api/vendor/claims*` rows are in
  the §4.4 endpoint table, and §4.2a carries the two-slot authority rule plus the claim-grain 404
  uniformity note. *(The four `/api/vendor/products/:id/versions` rows and the
  ownership-before-verified precedence landed with AECI-607 — §8.4; AECI-606 added the
  `/api/vendor/data-objects` row **and** the obligation-1 carve-out naming it as the one route with
  no `vendor_id` filter — §6.1.)* Verify rather than re-add.
- **`docs/API_CONTRACTS.md`** — ✅ **done by AECI-301**: the §5 endpoint shapes, Zod schemas and
  error codes are the §6.14 "Attestations" subsection. *(§8.3's landed with AECI-607, in the §6.14
  "Product versions" subsection; AECI-606 extended §6.14 with the `data-objects` route, its schemas
  and the source-of-truth handler list.)* Verify rather than re-add.
- **`DESIGN.md`** — ✅ **done by AECI-606**: the vendor portal had no §5 Components subsection at
  all, so the Anchor-Site Rule's own "record the anchor site with the surface" had never been
  satisfied for `/vendor`. §6.1 adds one, retro-recording the AECI-522 decision.
- **`docs/DATA_OBJECT_VOCABULARY.md`** — ✅ **done by AECI-606**: the vocabulary gained its first
  wire surface, so §1's consumer list, §2's governance note (it is now an exhaustive vendor-facing
  picker) and §3's settled `aliases` hedge are brought forward.
- **`docs/STAGE_2_VENDOR_PORTAL_SPEC.md`** — ✅ **done by AECI-606**: §6.1's component inventory and
  its "shared by both" clause are extended for the new tab.
- **`docs/TESTING_STRATEGY.md`** — ✅ **done by AECI-606**: §8.2's axe list gains the vendor
  dashboard, with the same authorized-session caveat `/admin/traffic` carries.
- **The §13 surfaces** — ✅ **done by AECI-616**, and listed here because §10 predates that section
  entirely (§13 was scoped in after kickoff): `DATABASE_SCHEMA.md` §4.1/§4.2/§4.3 for the
  `last_reviewed_at` + `maintained_by` columns and the three rules governing them,
  `REVIEW_APP_PROMOTE_API.md` §3.6 for the `lastReviewedAt` promote signal (absence = untouched),
  and `API_CONTRACTS.md` §6 for the `maintenance` object on the two detail responses.
- **`docs/DATABASE_SCHEMA.md`** — all **three** migrations (it trails `schema.ts`; bring it
  forward). *(§5a.2's provenance/authority columns landed with AECI-603, §5a.3 `product_versions`
  with AECI-607, §4.1/§4.2/§4.3's `last_reviewed_at` + `maintained_by` with AECI-616, and AECI-301
  added the writer/statement-order notes to §5a.1–§5a.2 and the `attestation.retracted` action to
  §8.4; verify rather than re-add.)* **AECI-608 closed the residue**: §8.4's consolidated
  action/`entity_type` lists were the one place enumerating every action, and they still named only
  `attestation.retracted` from this epic.
- **`docs/REVIEW_APP_PROMOTE_API.md`** — ✅ **done by AECI-604**: the replace-by-origin carve-out
  is **§5.2** ("`claims[]` replaces AECi curation only"), not the §3.3 this list originally
  guessed — §3.3 is the `product` request-body section. §3.6 additionally carries AECI-616's
  `lastReviewedAt` signal, and §4's `skipped[]` gained the `vendor-origin claim left untouched`
  reason. Verify rather than re-add.
- **`docs/CACHE_STRATEGY.md`** — ✅ **done.** The §5.2 attestation purge tag set landed with
  AECI-301 in §5(b2), alongside the AECI-607 version-write tag; the §9.2 `cacheKeyParams`
  addition landed with AECI-303 (the §4a pair row now carries `context_version` /
  `other_version`, plus the inverse `MULTI_VALUE_CACHE_KEY_PARAMS` rule and the §7.2
  URL-derived-`noindex` qualification). Verify rather than re-add.
- **`docs/email.md`** — ✅ **done by AECI-302**: §7.2's catalogue carries all four `attestation-*`
  template rows, and §9's `ADMIN_ALERT_EMAIL` row (since AECI-1220: `SUPPORT_EMAIL`) records that an unset address resolves those
  findings `skipped` (retried next sweep, no ledger row). Verify rather than re-add.
- **`docs/OBSERVABILITY.md`** + **`docs/POST_LAUNCH_MONITORING.md`** — ✅ **done by AECI-302** for
  the §7.4 detector metrics (§4's four `aeci.attestation.*` rows) and the launch-tunable thresholds
  (`POST_LAUNCH_MONITORING.md` §"Attestation detector tunables", every default matching its
  constant). **AECI-608 closed the residue**: the sweep became this system's **eleventh** cron, and
  `OBSERVABILITY.md`'s cron ↔ `job_runs` reconciliation table had no row for it — directly under a
  paragraph asserting "every cron emits both" as a reviewer-checkable invariant — while
  `POST_LAUNCH_MONITORING.md`'s `0 10 * * *` row was a cell short of its four-column table, so its
  monitor text rendered in the `job_runs.job` column. `ADMIN_PANEL_SPEC.md` said "ten crons" in
  four places; those too.
- **`docs/STAGE_1_5_SPEC.md`** §10 — mark the carve-outs activated, pointing at this doc.
  **AECI-608**: AECI-303 was marked shipped by its own issue; AECI-301 and AECI-302 were not, and
  the §3.3 `retracted_at` correction still read as future tense after `0016` landed it.
- **`docs/STAGE_2_SPEC.md`** §2.4 + **`docs/STAGE_1_SPEC.md`** §16 — **AECI-608**, outside the
  issue's original list. §2.4's bullet list still read AECI-301/302/303 as future work, and
  `STAGE_1_SPEC.md` carried the last unqualified "vendor attestations light up … with no migration".
  The acceptance criterion is worded doc-wide, so scope followed it rather than the list.

### 10.1 As built (AECI-608 — 2026-08-18)

**The sweep was mostly a verification, and that is the finding.** The AECI-525 pattern held: every
doc in the list above except `DATABASE_SCHEMA.md` §8.4 had already been brought forward by the
sub-issue that made it stale. `AUTH_AND_RLS.md` §4.4 carries all thirteen `/api/vendor/*` rows;
`API_CONTRACTS.md` §6.14 carries the attestation, version and `data-objects` shapes;
`CACHE_STRATEGY.md`, `email.md`, `OBSERVABILITY.md`'s metric catalogue and
`POST_LAUNCH_MONITORING.md`'s tunables all match their constants. Those were re-read against the
files they cite and left untouched. **Proving that is the deliverable**, and it is worth stating
plainly so the next epic's sweep budgets for verification rather than rewriting.

Four things it did change, and one of them was not a doc:

1. **A live code defect** — `apps/api/src/lib/admin-catalog.ts` computed the admin panel's
   `claims_with_active_attestation` as `deprecated_at IS NULL`: the exact conflation §1.2's ⚠️
   callout forbids, left behind when `0016` moved `attestations_active_idx` onto `retracted_at`.
   Inert while every attestation in D1 was `source='aeci'` — wrong the first time a vendor either
   retracts (coverage over-counts) or stamps the release that deprecated a flow (under-counts).
   Swapped onto the shared `liveAttestationsWhere`, with a regression test for the *inverse* case
   (deprecated-but-not-retracted still counts) that fails under the old predicate. **This is what
   makes `DATABASE_SCHEMA.md` §5a.2's flat claim "Nothing reads `deprecated_at` as a gate" true** —
   it was false when written, by one call site. Documenting the deviation instead would have meant
   weakening a correct invariant in a second doc, which is the wrong direction.
2. **§8.4's consolidated audit lists.** They named only `attestation.retracted` from this epic and
   were missing `product_version.created`/`.updated`/`.deleted` (§8), `claim.converted` (§3) and
   `notification.sent` (§7.3), plus the `product_version` `entity_type`. Each action *was*
   documented in its topical home — `API_CONTRACTS.md`, `AUTH_AND_RLS.md`, here — so the gap was
   narrower than "undocumented": §8.4 is the one place that enumerates them all, and a consolidated
   list that silently omits four is worse than no list.
3. **The eleventh cron.** §7's sweep became a first-class `AdminCronJob` (§1.4), which made four
   "ten crons" claims in `ADMIN_PANEL_SPEC.md` wrong and left two tables in a state their own prose
   contradicted — see the `OBSERVABILITY.md` bullet above. Neither was caught by review because
   neither doc is on this epic's scope list; the epic still made them stale.
4. **This doc.** §1.2's heading said "two deliberate migrations" against three shipped, §1.5's line
   anchors had drifted by ~150 lines (the AECI-619 reconciliation inserting `main`'s tables, not
   anything moving), and §10 above listed the promote carve-out as "still open" pointing at a §3.3
   that was never where it landed.

**The one generalizable lesson.** Three of the four items are *cross-doc* staleness — a doc nobody
on the issue thought to open. The sub-issue pattern reliably updates the doc a change is *about*;
it does not catch the doc that merely *counts* things (`ten crons`, `two migrations`) or the
consolidated list that enumerates them. Grep for the artifact across `**/*.md`, not for the topic.

---

## 11. Out of scope / deferred

- **Live in-portal notification delivery** — AECI-516. §7 ships email + the in-portal list only.
  **Transport resolved 2026-08-19** (`STAGE_2_SPEC.md` §8.6 / ADR 0023 /
  `docs/STAGE_2_REALTIME_SPEC.md`, decomposed into AECI-626…632): **scoped client revalidation**
  over a per-vendor freshness cursor, **not** Durable-Object WebSockets or SSE. The follow-on epic
  adds no delivery channel — it polls a cursor whose `notifications` scope reuses **this** section's
  exact `audit_log` predicate (`routes/vendor-notifications.ts:132-140`) and refetches the same
  endpoint. **Email stays primary**, and new rows surface as a session-scoped count rather than a
  banner, for the reason `vendor-notifications-list.ts:11-26` argues: these rows are the history of
  a nudge that was sent, not a claim's current state.
- **The `cross-grain` detector** — **dropped at build** (AECI-302; see the §7.1 callout). The only
  definition ever proposed — contradictory directions for one `data_object` across different
  mechanism rows on the same product pair — describes legitimate data, since two mechanisms
  genuinely can move the same object in opposite directions. Reviving it needs a definition with a
  false-positive floor, not just a query. *(AECI-608: the two docs that referenced it without
  defining it now record the drop — `STAGE_2_SPEC.md` §2.4 names it as the dropped fifth detector,
  and `DATA_OBJECT_VOCABULARY.md` §1 no longer lists it as a consumer of the vocabulary. This
  bullet previously said both "reference it", which stopped being the useful statement once the
  decision was final.)*
- ~~**Paywall *enforcement*** — AECI-304 under the Paid Tiers epic (AECI-515). §9.3 ships the seam,
  not the gate.~~ **SHIPPED 2026-08-19.** §9.3 shipped the seam and AECI-303 unblocked the gate, so
  AECI-304 landed on the `aeci-515` branch: `canViewVersionDiff` forks on the **pair's endpoint
  vendors' tiers**, never the reader's, at the same two consult sites. Both §9.4 ⚠️ notes are
  resolved there. *(As revised (AECI-1266, 2026-10-12): one consult site now, `resolveDiffAccess`.
  See §9.3.)* The free latest view, the never-paywalled dispute, and the visible labeling of
  one-sided states are unchanged.
- **Promote ingest of version stamps / `product_versions`** — §8.3; vendor-authored only at launch.
- **Per-pair Algolia records / claims in the search index** — still deferred
  (`STAGE_1_5_SPEC.md` §9); attestation state does not reach search in this epic.
- **Self-serve seat invite/revoke**, **dark theme**, **a public/partner write API** — unchanged
  deferrals from `STAGE_2_VENDOR_PORTAL_SPEC.md` §11 and `STAGE_2_SPEC.md` §9.
- **A `powered_by`-vendor attestation seat** — the connector's own voice on the edges it delivers.
  AECI-705 (§14) gates endpoint vendors off those edges precisely *because* no such seat exists; it
  deliberately does not invent one. Owned by **AECI-704** / `STAGE_2_SPEC.md` §8.8(2), and bounded by
  two constraints: `vendors.verified` mirrors off `vendor_entitlements.status` rather than `tier`, so
  "a seat but no badge" is not expressible through the entitlement table as built; and a per-edge
  operator override — for the ~10 edges an endpoint vendor genuinely built on an iPaaS, which §14.2's
  union over-includes on purpose — is a separate, untracked opportunity rather than part of the seat.
- **Trust scoring / weighting attestations by vendor reputation** — Stage 3.
- **A reply between the two companies** — specified 2026-10-29 as §15 (AECI-1145, Pilot). Built on `batch/aeci-1145`, not yet on `main`. Release waits on counsel review of the AECI-1540 legal drafts.

---

## 12. Cross-references

| Topic | Doc |
|---|---|
| Claim/attestation model, direction encoding, `computeAgreement`, the sync headline | `STAGE_1_5_SPEC.md` §3 (+ ADR 0018) |
| Vendor authz seam, `requireVendor()`, the 404-not-403 rule, seat/ban model | `STAGE_2_VENDOR_PORTAL_SPEC.md` §4 / §7; `AUTH_AND_RLS.md` |
| Stage 2 scope, the epic map, decisions | `STAGE_2_SPEC.md` §2.4, §7, §8.4 |
| `data_object` closed vocabulary + find-only resolution | `DATA_OBJECT_VOCABULARY.md` |
| Promote contract + merge-by-replacement semantics | `REVIEW_APP_PROMOTE_API.md` |
| Cache-Tag vocabulary, TTLs, `cacheKeyParams` | `CACHE_STRATEGY.md` (+ ADR 0020) |
| Transactional email | `email.md` |
| Cron → queue → consumer | ADR 0013; `apps/api/src/scheduled.ts` |
| Migration workflow (drizzle-kit + `db:migrate:pg` on the flip branch) | `migrations.md` |
| Branch model (post-launch `main` / `stage-2`) | ADR 0019; `CICD_PLAN.md` §10 |
| Connector lane, `product_role`, the powered hub, who pays | `STAGE_1_5_SPEC.md` §12 Addendum B; `STAGE_2_SPEC.md` §8.8, §8.10 |
| Private row threads: contests, retire, erasure precedents | §15; `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.6, §11b, §11c |

---

*This is the build contract for AECI-514. As each sub-issue lands, keep this doc current with the
code (per the "update all documents" rule) and add an "As built" subsection under its anchor — the
file/line references in §1.5 are anchors, not guarantees; verify them before editing the cited
files.*

---

## 13. Maintenance marker — real `last_reviewed_at` + the vendor branch (AECI-616)

> Numbered §13 rather than §11 because §11/§12 were already taken when this landed, and §1.1's
> anchors are load-bearing (they are what the Linear issues cite). The issue's own
> `**Spec section:** §2.4 (docs/STAGE_2_SPEC.md)` line predates this section; §2.4 defers the whole
> pillar here, and this is where the contract lives.

Stage 1 shipped the marker component to `main` as **attribution only** — `Maintained by AEC
Integrations.` on product detail, vendor detail, and the pair page, mounted with no inputs at all.
The component already contains both dormant branches (the `Reviewed <date>.` clause and the
`Vendor maintained` branch, UTC-pinned). This issue is the **data + plumbing** that reaches them.

### 13.1 Why the date was withheld, and why that reasoning is the spec

The tempting source, `products.updated_at`, is unusable on two counts, and the reasoning generalises
to `created_at` and `promoted_at`:

1. It is declared `.$onUpdate(...)` in `schema.ts`, so **any** write restamps it.
2. Promote re-asserts `promotion_status: 'promoted'` on every re-promote, and `product.updated`
   outnumbers `product.created` roughly 2.7:1.

Production settles it: as of 2026-08-17, **60 products share a single `updated_at` day, 40 share
another, 26 a third.** That is a bulk-sweep timestamp, not a review timestamp. A date that refreshes
itself without anyone re-checking the record is worse than no date, because readers believe it —
and a marker whose entire purpose is to be a falsifiable claim cannot be built on one.

Hence the two hard rules, which are constraints and not preferences:

- **`last_reviewed_at` is a plain column.** No `$defaultFn`, and above all **no `$onUpdate`**.
- **No backfill, ever.** Migration `0023` (shipped as `0018`) carries no backfill statement. Existing rows stay `NULL`
  and render bare attribution. Seeding them from any existing timestamp would manufacture exactly
  the fake freshness the feature exists to expose.

### 13.2 Schema (migration 3)

| Table | Change |
|---|---|
| `vendors` / `products` / `integrations` | `+ last_reviewed_at TEXT NULL` — plain, no `$onUpdate` |
| `vendors` / `products` / `integrations` | `+ maintained_by TEXT NOT NULL DEFAULT 'aeci'` CHECK `IN ('aeci','vendor')` |

`vendors` is included even though the issue named only `products` / `integrations`: the marker
renders on vendor detail too, and the issue asks for the vendor read path to be threaded. Neither
column is indexed — both are read with the row.

### 13.3 Who writes what

| Column | Written by | Never written by |
|---|---|---|
| `last_reviewed_at` | `lastReviewedAt` in the promote payload (`REVIEW_APP_PROMOTE_API.md` §3.6), **and only on an AECi-maintained row** (§13.9); a vendor attestation (§5); **any vendor-authorized catalog write** (§13.9); the three **"Looks right"** routes (AECI-1216, `STAGE_2_PAID_TIERS_SPEC.md` §13.8), the integration-list one only on rows the caller already maintains | anything else — no default, no trigger, no derivation |
| `maintained_by` | the §5 vendor attestation path; **any vendor-authorized catalog write** (§13.9), including the company and product "Looks right" routes (AECI-1216); **back to `'aeci'`** by an attestation retraction (§13.4) and by the admin return of records to AECi (§13.9, AECI-1415; the last-seat hand-back of AECI-989 is superseded) | **promote** — the payload does not accept it; the integration-list "Looks right", which stamps only rows already `'vendor'` |

> **Updated by AECI-981 (2026-09-16).** This table read "the §5 vendor attestation
> path only" for four weeks while the vendor portal shipped a profile editor, a
> product editor and version authoring — none of which wrote either column. The
> consequence was the reported defect: a vendor saved its product and the public
> listing still read `AEC Integrations maintained`. §13.9 is the ruling.

**Absence is the contract.** The promote projections run through `compact()`, which drops
`undefined`, so omitting `lastReviewedAt` leaves the stored value untouched on both the insert and
update branches. That is what makes a plain re-promote a no-op for the marker, and it is why the
field is a caller-supplied timestamp rather than a server-side `now()`: a `now()` stamp would
advance on replay, and Workflows are at-least-once.

**`maintained_by` is excluded from promote deliberately**, for the reason AECI-520 excluded
`verified` and AECI-604 stopped wholesale claim replacement: a routine promote push must not be
able to take a record back off a vendor's name.

### 13.4 The vendor branch

`integrations.maintained_by` flips in `apps/api/src/routes/vendor-attestations.ts`, always inside
the **same `db.batch`** as the attestation mutation, each flip carrying its own `integration.updated`
audit row (§26.1):

- **→ `'vendor'`**, unconditionally, on claim-create and attestation-upsert, together with
  `last_reviewed_at = now`. Unconditional because even a repeat assertion IS a review — that is the
  event the date records.
- **→ `'aeci'`**, conditionally, on retract: only when no live vendor attestation survives **anywhere
  on the integration**. The check is integration-grain, not claim-grain (`hasLiveVendorAttestation`),
  because retracting one claim's attestation must not un-vendor an integration the vendor still
  speaks for through nine others. Returning `null` when the flip is a no-op is what keeps the batch
  from carrying an audit row for a state change that did not happen.
- **`last_reviewed_at` is never cleared on retraction.** Withdrawing an assertion does not un-happen
  the review; blanking the date would make a record that HAS been checked read as one that never was.

`AttestationAuthority` carries `maintainedBy` alongside the two endpoint ids, for the same reason
§2.5 gives for those: the write paths need it and must not pay a second D1 hop.

### 13.5 Read path

> **Ruling 2026-09-28 (Chris): the maintenance chip uses exactly two labels everywhere, "AEC Integrations maintained" and "Vendor maintained".** (AECI-1142.) Visible text is `AEC Integrations maintained` or `Vendor
> maintained`, each with an optional ` · Reviewed <date>` / ` · Updated <date>` clause. The
> company name appears only in an sr-only suffix, and only on product and vendor pages. The pair
> page shows neither a name nor a date. `STAGE_1_5_SPEC.md` §3.5 carries the full note.
>
> **Since AECI-1666 (2026-11-17) the marker is not a header chip.** Its wording is the record line
> that opens each page's "About this listing" panel (`aec-listing-provenance`), as plain text. An
> unclaimed listing always reads the AECi form. The wire shape and the fold below are unchanged.
> `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5.8 holds the panel's contract.

`MaintenanceSchema` (`packages/shared/src/api/common.ts`) is `{ maintained_by, last_reviewed_at }`,
carried as a `maintenance` object on `ProductDetail`, `VendorDetail`, and `ProductPairResponse`.
Both fields carry `.default(...)` for the **same reason `SyncHeadlineSchema.single_source` does**
(§4.3): SSR and API deploy per-commit but not atomically.

The pair page is the interesting one — N mechanisms, one header marker. `computePairMaintenance`
(`drizzle-helpers.ts`) folds them:

- `maintained_by` is `'vendor'` if **any** mechanism is. A page carrying even one vendor-authored
  mechanism is no longer purely AECi's word.
- the date is the max **within the winning branch only**. A global max would let an AECi mechanism
  reviewed in July supply the date for a header reading `Vendor maintained · Updated <date>` —
  attributing AECi's review to the vendor. Scoping keeps both halves of the sentence about the same
  records.

### 13.6 The marker and the agreement pill coexist

They answer different questions at different grains and both render: the marker is a **page-header**
attribution ("who is on the hook for this page"), the `unverified` ("Listed by AEC Integrations") pill is **per claim**, on
the mechanism cards ("do the two vendors agree about this one `data_object`"). `DESIGN.md` already
keeps their wording and tones distinct. The marker and agreement state were both `rounded.sm`
chips until AECI-1666 made the marker the panel's plain-text record line. Merging them would collapse two separate signals into one. **As revised (AECI-1131,
2026-09-24):** `aec-vendor-account-badge` no longer renders on the pair page at all — a reader
comparing products gains nothing from a vendor's plan state — so the badge is no longer a third
signal to keep distinct here. AECI-1264 deleted the component on 2026-10-09.

### 13.7 Acceptance

- [x] `last_reviewed_at` + `maintained_by` on `vendors` / `products` / `integrations`; neither uses
      `$onUpdate`.
- [x] A re-promote carrying no review signal leaves `last_reviewed_at` byte-stable while
      `updated_at` moves (`promote.spec.ts`).
- [x] A promote carrying the signal advances it on all three entities.
- [x] Promote cannot write `maintained_by`.
- [x] The marker renders a date only for records that have one.
- [x] No migration backfills `last_reviewed_at` from any existing timestamp column.
- [x] `DATABASE_SCHEMA.md`, `REVIEW_APP_PROMOTE_API.md`, `STAGE_2_SPEC.md` §2.4, `API_CONTRACTS.md`,
      `DESIGN.md`, and `AGENTS.md` updated.

### 13.8 As built (AECI-616 — 2026-08-18)

Shipped as **migration 3 of three**: `apps/api/migrations/0023_chilly_joseph.sql`. Decisions taken
at build that this section did not pre-specify:

- **The migration body is hand-authored, and the issue's own note was wrong about why it had to be.**
  AECI-616 said a `check()` "triggers a drizzle-kit table recreate on D1… At 176 products / 515
  integrations that is survivable." It is not. The generated SQL was inspected before applying, as
  the issue advised, and it does three fatal things: its `INSERT…SELECT` reads `last_reviewed_at` /
  `maintained_by` **from the pre-migration table**, where they do not exist; `DROP TABLE products`
  fires `integrations.source_product_id`/`target_product_id` `ON DELETE CASCADE`, which would delete
  **every integration in the database**; and `DROP TABLE vendors` likewise reaches
  `claims.created_by_vendor_id` and `attestations.attested_by_vendor_id`. D1 does not honour the
  `PRAGMA foreign_keys=OFF` guard drizzle-kit wraps the drop in. Replaced with six additive `ALTER`s
  in the `0016` form; `db:generate` re-runs clean and drift-check passes.
- **`vendors` got the columns too**, on the same reasoning as §13.2 — the issue's scope named only
  two tables but asked for three read paths.
- **The review signal is a caller-supplied timestamp, not a boolean.** A `reviewed: true` flag
  stamping `now()` server-side would advance on a Workflow replay (at-least-once) and on any retry,
  re-manufacturing the freshness this feature exists to prevent. The timestamp is idempotent: the
  same payload written twice produces the same value.
- **Validation is stricter here than the rest of the promote contract.** URL-ish and version-stamp
  fields stay loose strings because over-strict validation would reject legitimate curated values.
  This field gets a parseability `refine`, because an unparseable value renders as *no date* and is
  then indistinguishable from "never reviewed" — a silent failure, which a 400 is strictly better
  than.
- **The audit row for a flip is `integration.updated`, not a new action.** `maintained_by` is
  catalog state on an existing entity (ADR 0022), so it uses the existing vocabulary with
  `metadata.reason = 'maintenance-marker'` to make the cause greppable.
- **Two pre-existing specs were updated, not worked around.** `POST /api/vendor/claims` and the
  supersede path both assert their batch's exact audit-action set; each now legitimately carries an
  extra `integration.updated`. Cache invalidation needed no change — `attestationEditTags` already
  purges the pair tag plus both `product:` tags.
- **No `preserved[]` / `skipped[]` entry for the untouched timestamp.** Leaving `last_reviewed_at`
  alone is the *normal* path for essentially every promote, not an exception worth reporting; a
  receipt would fire on every push and mean nothing.

**Test coverage:** `promote.spec.ts` (re-promote stability, advance-on-signal, promote-can't-write-
`maintained_by`), `d1.spec.ts` (the three CHECKs against the real migration, the ADD-COLUMN default,
and a no-`$onUpdate` regression), `vendor-attestations.spec.ts` (8 cases: both flip directions,
integration-grain vs claim-grain, counterparty survival, the no-op-no-audit rule),
`product-pair.spec.ts` (5 aggregate cases including the branch-scoped date), `products.spec.ts` /
`vendors.spec.ts` (detail surfaces), and `packages/shared` (`lastReviewedAt` validation).

---

### 13.9 As built — every vendor write transfers maintenance (AECI-981 — 2026-09-16)

§13.4 gave the vendor branch exactly one door: an attestation, on `integrations`
alone. The vendor portal then shipped three more write surfaces onto `vendors` and
`products` and none of them touched either column, so the reported defect was
structural rather than a bug in any one handler — **nothing in the repo ever wrote
`vendors.maintained_by`, `vendors.last_reviewed_at`, `products.maintained_by` or
`products.last_reviewed_at`.** A vendor could save its product and the public
listing still read `AEC Integrations maintained`.

Everything downstream of that write already worked: the columns, the CHECKs, the
`MaintenanceSchema` carriers, `toMaintenance`, `computePairMaintenance`, the
component's four branches and all three mount sites. This is a write-path fix and a
ruling. **No migration, no new endpoint, no new cache tag, no Algolia change** — the
index carries neither column.

#### The rule

**Any vendor-authorized catalog write transfers maintenance.** It sets
`maintained_by = 'vendor'` and stamps `last_reviewed_at = now` on the affected row,
unconditionally. That is §13.4's own reasoning applied to the rest of the surface —
*"even a repeat assertion IS a review — that is the event the date records"* — and
the marker's vendor branch renders `Vendor maintained · Updated <date>` (worded
`Vendor-maintained · Updated <date>` until AECI-1142), so
"Updated" is the accurate verb for a save.

The twelve write sites are the complete list (five at AECI-981; AECI-1008 added the sixth, AECI-1005 the seventh, AECI-1006 the eighth, AECI-1007 the ninth, AECI-1216 the last three):

| Endpoint | Row | Shape |
|---|---|---|
| `PATCH /api/vendor/profile` | `vendors` | folded into `writeColumns` |
| `PATCH /api/vendor/products/:id` | `products` | folded into `writeColumns` |
| `POST /api/vendor/products/:id/versions` | `products` | own statement + own audit row |
| `PATCH …/versions/:versionId` | `products` | own statement + own audit row |
| `DELETE …/versions/:versionId` | `products` | own statement + own audit row |
| `POST /api/vendor/contests/:id/decision` with `accept` (AECI-1008) | `integrations`, or `connector_evidenced_pairs` since AECI-1092 | folded into the field write; one `integration.updated` row (entity type `connector_evidenced_pair` on a pair, and the `connectorPowered`/`anchor` markers on a connector-powered row, as the AECI-1090 edit writes) with before/after, `metadata.reason = 'contest-accepted'`. On a connector-powered row it needed an active entitlement until ruling 14 (2026-11-09, AECI-1663). A seat is the gate now (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.13) |
| `POST /api/vendor/integrations/:id/claim` (AECI-1005) | `integrations` | folded into the claim write (`claimed_at` + the transfer in one statement); one `integration.claimed` row with before/after, `metadata.reason = 'owner-claim'` |
| `PATCH /api/vendor/integrations/:id` (AECI-1006) | `integrations` | folded into the field write (the changed columns + the transfer in one statement); one `integration.updated` row with before/after, `metadata.reason = 'owner-edit'` |
| `PUT` / `DELETE /api/vendor/integrations/:id/links/:productId/:kind` (AECI-1007) | `integrations` | own statement in the link batch (the link lives in `integration_vendor_links`); one `integration.link_set` / `integration.link_removed` row carrying the link's before/after. A DELETE of an unset link writes nothing and transfers nothing |
| `POST /api/vendor/profile/review` (AECI-1216) | `vendors` | the transfer IS the write; one `vendor.reviewed` row whose before/after is the maintenance pair, `metadata.reason = 'looks-right'` |
| `POST /api/vendor/products/:id/review` (AECI-1216) | `products` | `productMaintenanceTransfer` under its own labels; one `product.reviewed` row, same shape |
| `POST /api/vendor/products/:id/integrations/review` (AECI-1216) | `integrations`, `connector_evidenced_pairs` | stamps `last_reviewed_at` only, and only on live rows touching the product with `built_by_vendor_id` = the caller and `maintained_by = 'vendor'`. **It never transfers maintenance**: every row it touches is already the caller's. One set-based UPDATE per table, plus `products.integrations_reviewed_at`; one `product.integrations_reviewed` row keyed to the product, the stamped ids in its metadata (`STAGE_2_PAID_TIERS_SPEC.md` §13.9) |

The sixth is the owner of an integration accepting another vendor's contest
(`STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.6). It writes the contested column and the
transfer in one statement, and marks `metadata.maintenanceTransfer: true` only when
the row changes hands, like the other five. It went live with AECI-1005, which made an
integration claimable, because only a claimed integration routes a contest to an
owner. An **AECi** accept of a contest (`PATCH /api/admin/contests/:id`) is not on this
list: it is an AECi write, not a vendor-authorized one. Since AECI-1005 it does write the
catalog on a claimed row, and it transfers nothing for a content value. The one AECi write
that DOES transfer maintenance is the owner approval (an `owner` contest accepted for the
submitting vendor), because it is the claim itself made by an admin act: it writes the
same `claimColumns` the owner's own claim does (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.6).

The seventh is the owner's claim itself (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5, ADR 0035).
It is the act that makes a row vendor-owned, so it is the clearest case of "who is on
the hook for this page" changing hands. What it does NOT change: `maintained_by` is
still only the display marker. The promote fence keys on `claimed_at IS NOT NULL OR origin = 'vendor'`
(the `origin` arm since AECI-1011), never on `maintained_by` (AECI-1003 decision 13), because an attestation also flips
`maintained_by` and an attestation is not ownership.

Two shapes, because each is the right one for its batch. The two `PATCH`es already
carry a `vendor.updated` / `product.updated` audit row on the row they are writing,
so the transfer rides the existing statement and marks the existing row. The three
version handlers write `product_versions`, a different entity, so the transfer needs
a statement and an audit row of its own — the shape `vendorMaintainedFlip` already
uses in `routes/vendor-attestations.ts`, reusing its `metadata.reason =
'maintenance-marker'` so one grep finds every maintenance flip whatever caused it.
Those three also pass **both** rows to `afterVendorWrite`, so the §26.5 forward
carries the transfer as well as the version write; `logBatchToPosthog` posts the
whole list in one request, so the second entry opens no extra Worker connection
(AECI-666).

Four consequences worth stating, because each is a thing someone will otherwise
"fix":

1. **Kept out of the audit before/after diff**, exactly as `updated_at` is. That
   diff records what the vendor *sent*; a server-derived transfer is not that. The
   transition instead sets `metadata.maintenanceTransfer: true`, and only on the
   write that actually changes hands — flagging every later save would make the
   flag useless for finding the ones that mattered. The key is **omitted**, not
   set to `false`, on every later save, and identically on every site: a
   key-presence query over `audit_log.metadata` has to mean the same thing
   whichever surface wrote the row.
2. **Per row, never transitive.** A vendor editing its company profile does not flip
   its products, and a product edit does not flip the vendor. Each row's marker
   answers "who is on the hook for *this* page". Likewise an attestation still flips
   only the integration (§13.4) and never the endpoint products: a vendor speaking
   for one edge is not maintaining the whole product record.
3. **A logo upload is not a write.** `POST /api/vendor/logo` touches no database row
   (`STAGE_2_5_SPEC.md` §11.1); the parent form's save is the write, and it inherits
   the rule with no special-casing. The **admin** logo PATCH
   (`routes/logos.ts`) transfers nothing — swapping a logo is not authorship of the
   record's content, and admin is otherwise under the `ADMIN_PANEL_SPEC.md` §2
   catalog lockout. So `maintained_by: 'vendor'` with `logo_source: 'admin'` is a
   valid and expected state; the two columns answer different questions.
4. **The version path moves `products.updated_at` and that is accepted.** The
   intent was to leave it alone — the Algolia index carries neither maintenance
   column, so the resync it triggers is redundant — but `updatedAt()` is declared
   `.$onUpdate(...)`, so any `update(products)` restamps it and the only way to stop
   that is to write the stale value back. That would make the row's last-modified
   wrong for every other reader to save one upsert. A test pins the restamp as a
   fact so a later change to it is deliberate.

#### The invariant and its check (AECI-1908 — 2026-11-17)

**`maintained_by = 'vendor'` on a vendor or product implies an owner.** A vendor row needs its own
`owned_at`; a product needs at least one joined vendor with `owned_at` set. Every write in the table
above needs a seat, and a seat implies `owned_at`. The return to AECi and Terminate clear `owned_at`
and reset the marker in one batch. **A claim end does not break the invariant.** The last-seat revoke
and an erasure set `claim_ended_at` and keep both `owned_at` and the marker (ADR 0042 decision 3,
ADR 0051 decision 1), and the promote fence below keys on the marker. The public record line reads
the AECi form on any unclaimed listing (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5.8), so a frozen row
shows nothing wrong. The 04:00 data-quality check `maintained_by_without_owner` (severity `warn`)
reports a breach. The one known path is a vendor save that read the seat before a concurrent return
or Terminate, because vendor writes carry no commit-time seat sentinel. Attestations never write
the product or vendor marker (§13.4).

#### The promote fence

**Promote never advances `last_reviewed_at` on a vendor-maintained row.** The marker
renders the *same column* with different verbs per branch — `Reviewed <date>` for
AECi, `Updated <date>` for a vendor — so an AECi review date landing on a
vendor-maintained row credits AECi's work to the vendor. That is precisely the
mis-attribution §13.5 branch-scopes `computePairMaintenance` to prevent; the fence
closes the same hole at the row grain, on the write side.

`maintained_by` itself was already safe: promote does not accept it (§13.3) and the
column never appears in any projection. Two holes survived that:

- **`integrations` had no claimed-vendor block.** AECI-520 refuses to write a seated
  vendor's row or any product it owns, and until AECI-1005 nothing equivalent guarded
  edges, while an edge is vendor-maintainable through §13.4. This is the arm that fires
  in production. **Since AECI-1005 a CLAIMED edge is blocked wholesale** (the ownership
  fence, `REVIEW_APP_PROMOTE_API.md` §4b), so this `last_reviewed_at` fence now does its
  work on the unclaimed-but-attested edge only.
- **The vendor set was seat-derived until AECI-1415.** Then a ban of every `vendor_admin` seat lifted the
  block while `maintained_by` stayed `'vendor'`, and AECI-989's last-seat revoke handed the marker back.
  Since AECI-1415 (2026-10-19) the promote block reads stored ownership (`vendors.owned_at`) and seat
  loss moves nothing, so the block never lifts on a ban, a revoke or an erasure. The `vendors` and
  `products` arms of this fence stay as a backstop for a record the ownership block does not refuse.
  The fence itself is unchanged: it keys on `maintained_by`, which the freeze keeps.

Implemented as a `CASE` inside the UPDATE (`fencedLastReviewedAt` in
`routes/promote.ts`), on all four tables that carry the column — `vendors`,
`products`, `integrations`, `connector_evidenced_pairs`. Tested in SQL rather than
read-then-branch for the reason `logo_source` is (`STAGE_2_5_SPEC.md` §11.2): the
plan and the commit are not atomic with each other, so a vendor save landing in
between must still win. INSERT branches are untouched — a new row is `'aeci'` by
column default, so there is nothing to protect.

**The refusal is reported, not silent.** A `kind: 'review-signal'` entry goes into
`skipped[]`, whose own definition is "something you sent was not written" and which
the review app is told to inspect (`REVIEW_APP_PROMOTE_API.md` §4). This is not the
§13.8 case that was refused a receipt: that was the *absent* field on the normal
path, which fires on every push and means nothing. This is an explicitly supplied
value that was refused, it is actionable, and re-sending will not clear it. An edge
promote skips whole (the claim fence or a `VENDOR_OWNED_TWIN` skip) earns no receipt:
its own `skipped[]` entry is its only one (AECI-1101, `REVIEW_APP_PROMOTE_API.md` §3.6a).

#### The cross-table move carry

A `powered_by` re-route re-INSERTs the edge under its existing id in the other
anchor table (AECI-798 / AECI-888). An INSERT that names neither column takes the
`'aeci'` default, so **an ordinary promote could un-vendor a vendor-maintained edge
through a routing change** — the failure §13.3 exists to prevent, through a door it
did not cover. `locateEdge` now carries `maintained_by` / `last_reviewed_at` on both
its selects, and `carriedMaintenance` puts them on the destination INSERT in both
directions. The fence cannot cover this: it guards UPDATEs, and a move is an insert
plus a drop. `created_at` rides the same carry since AECI-1076, so a moved edge keeps
the date it arrived.

#### The seat hand-back (AECI-989 — 2026-09-23), now the admin return (AECI-1415 — 2026-10-19)

> **As built 2026-10-19 (AECI-1415, ADR 0042): seat loss no longer hands a record back.** Ownership is stored in `vendors.owned_at`. It flips to the vendor at claim approval and at the admin seat provision, and it never flips on a revoke, a ban, an account erasure or a subscription lapse. The records stay vendor-owned and frozen: `owned_at`, `maintained_by` and `claimed_at` all stay. The last-seat revoke and the erasure now run the seat lapse (`planOwnerSeatLapse`, below) exactly as a last-seat ban always did (until AECI-1623 refused it, 2026-11-05), so a later seat grant gets the contests back.
>
> The hand-back builder, `planVendorHandback`, now has one caller: the admin action "Return records to AECi" (`POST /api/admin/vendors/:id/return-to-aeci`, `API_CONTRACTS.md` §6.10). It exists for a mistaken approval, and it is refused while the vendor holds any `vendor_admin` seat, banned or not. Its audit rows say `cause` / `reason` `records-returned-to-aeci`. Rows from before AECI-1415 say `owner-seat-revoked`. Open owner contests move to AECi unstamped, so they do not return on a later seat grant. A product co-owned with another **owned** vendor keeps its marker. The text below describes what the builder writes. Read "revoke" and "erasure" in it as the history of AECI-989 and AECI-1106.

**Until AECI-1415, revoking a vendor's last seat handed its record back to AECi.** Before AECI-989 the
transfer was one-way. Once the last seat was gone, AECI-520's block lifted and promote
wrote the vendor and its products again, but `maintained_by` stayed `'vendor'` forever.
Worse, every integration the vendor had claimed stayed fenced by `claimed_at`, so nobody
could write it at all: not promote, and not a vendor with no seat. AECI-989 was pulled
forward from Stage 2.5 into Stage 2.1 on 2026-09-23 because it gates seating a pilot
vendor AECi might need to revoke (`STAGE_2_1_SPEC.md` §3.3.1).

**The trigger was "no `vendor_admin` profile left", banned or not (superseded by AECI-1415, see above).** Two writers reached it.
One was the admin revoke, `DELETE /api/admin/vendors/:id/seats/:userId`. The other was
account erasure, `DELETE /api/account` (AECI-1106), when the erased profile is the
vendor's last seat. The vendor portal's own remove cannot reach it, because it refuses
self-removal. Both call the same builder, `planVendorHandback` in
`apps/api/src/lib/vendor-handback.ts`, which is exported and takes no request context for
that reason.

What the builder puts in the batch, each write with its own audit row
(§26.1). Before AECI-1415 that was the last revoke's or the erasure's batch. Now it is the return's:

| Row | Change | Audit row |
|---|---|---|
| `vendors` | `maintained_by` → `'aeci'` | `vendor.updated`, `metadata.reason = 'maintenance-marker'`, `cause = 'owner-seat-revoked'` |
| each owned `products` row (`product_vendors`, any role) | `maintained_by` → `'aeci'`, unless another owning vendor still holds a seat | `product.updated`, same metadata |
| each LIVE owned integration (`built_by_vendor_id` = vendor, `claimed_at` set) | `claimed_at` → NULL | `integration.updated`, `metadata.reason = 'owner-seat-revoked'`; on a connector-powered row also `connectorPowered: true, anchor: 'integration'`, the claim's markers |
| the same integration | `maintained_by` → `'aeci'`, only when no live vendor attestation survives on it (§13.4) | `integration.updated`, `reason = 'maintenance-marker'`, `cause = 'owner-seat-revoked'` |
| each LIVE owned evidenced pair (`connector_evidenced_pairs`, AECI-1089) | `claimed_at` → NULL | `integration.updated` on entity type `connector_evidenced_pair`, `metadata.connectorPowered = true`, `metadata.anchor = 'evidenced_pair'`, `reason = 'owner-seat-revoked'` |
| the same pair | `maintained_by` → `'aeci'`, only when no live vendor attestation survives on a claim anchored on it (§13.4) | as above, `reason = 'maintenance-marker'`, `cause = 'owner-seat-revoked'` |
| each open contest routed to this owner | `routed_to` → `'aeci'`, for good (unstamped) | `integration.contest.rerouted`, plus an `open → open` transition |
| each open Sync Service data flow report routed to this owner (AECI-2558) | `routed_to` → `'aeci'`, for good; `owner_vendor_id` kept | `integration.pair_contest.rerouted`, `metadata.reason = 'records-returned-to-aeci'`, plus an `open → open` transition (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11e.4) |

The rules behind the table:

1. **Ownership returns the way ADR 0035 already defines it.** Clearing `claimed_at` is
   what the owner-reassignment accept does (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5.3), for
   the same reason: nobody who has acted owns the row now. The promote fence
   (`REVIEW_APP_PROMOTE_API.md` §4b) lifts, so promote writes the row again.
   `built_by_vendor_id` stays, so the review app's owner of record is unchanged. **The same
   holds for evidenced pairs** (AECI-1089, which made them claimable): each rule below
   applies to a `connector_evidenced_pairs` row exactly as to an `integrations` row, and the
   §4b fence on that table lifts the same way.
2. **Nothing is deleted, and claims, attestations, links and contests are all kept.**
3. **A vendor-created row stays fenced** (ruled 2026-09-23). Its claim clears, but
   `origin = 'vendor'` keeps the fence on, because the review app has no record to write
   it from. It then shows in the `vendor_integration_unclaimed` data-quality warning, and
   an admin can still retire it (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.6.4).
4. **A retired row keeps its claim.** It is already off the public record. The claim is
   what lets a re-seated vendor restore its own withdrawal. Clearing it would also break
   "retired implies vendor-held" on an `origin = 'aeci'` row.
5. **A co-owned product with another owned co-owner keeps its marker** (a seated co-owner until AECI-1415).
   The ownership block still refuses promote on that product, so AECi is not curating it again.
6. **`last_reviewed_at` is never touched in either direction** (§13.4).
7. **The entitlement and `vendors.verified` are untouched.** Seat and entitlement stay
   orthogonal (`STAGE_2_PAID_TIERS_SPEC.md` §5.2). Clearing the entitlement is its own
   action.
8. **A no-op writes nothing.** A row already at `'aeci'`, or an integration with no
   claim, gets no statement and no audit row, as `aeciMaintainedFlip` returns `null`.
9. **The purge covers only what changed on a public page:** `vendor:{slug}` for the vendor
   flip, `product:{slug}` plus `index:products` for each product flip, and the pair tag
   plus both product tags for each integration whose marker flipped, plus its `powered_by`
   product's tag when it has one. An evidenced pair whose
   marker flipped also purges its connector's `product:` tag, because the connector's page
   lists the pair (AECI-1089). `claimed_at` is not
   rendered publicly, so an un-claim alone purges nothing.

**A ban that leaves another unbanned seat hands nothing back, and since AECI-1415 neither does a revoke or an erasure.** `claimed_at` and the
marker stay as they are. **Terminate is the exception (AECI-1589, ruled 2026-11-03; moved by AECI-1623, ruled 2026-11-05: the ban of the last unbanned seat is now refused with `409 VENDOR_LAST_SEAT_USE_SUSPEND`).** It bans every seat and returns the records in its own batch, moves
every open owner contest to AECi unstamped, ends every live subscription and revokes the vendor's pending seat
invites (`STAGE_2_PAID_TIERS_SPEC.md` §5.2, ADR 0042). The unban re-stamps `owned_at`, and those contests stay with AECi. The rest of this section is the revoke and the erasure, and contests already stamped: a vendor with no unbanned seat cannot answer a contest. So
while the vendor has no unbanned `vendor_admin`:

- **Open owner contests move to AECi's queue.** A revoke or an erasure that leaves the vendor with no unbanned seat (the last unbanned seat, or a revoke that leaves only banned seats) re-routes them in the same batch, each stamped with
  `integration_field_challenges.owner_seat_lapsed_at` (migration `0048`). Audit
  `integration.contest.rerouted` with `metadata.reason = 'owner-seat-lapsed'`
  (`planOwnerSeatLapse`).
- **New contests route there too.** The contest submit routes to AECi, stamped, when the
  owner has no unbanned seat, and sends the owner no notice.
- **They route back as soon as the vendor has an unbanned seat again** (`planOwnerSeatReturn`, `reason = 'owner-seat-restored'`, ruled 2026-09-23). That is an unban, or a new seat grant by any of the three seat writers: the admin provision, the claim grant and the invite redeem (`planSeatGrantReturn`). A new seat whose own profile is banned returns nothing. On a connector-powered row a `mechanism_kind` contest never returns. Until ruling 14 (2026-11-09, AECI-1663) a contest there also returned only to an owner with an active entitlement. The rest stay with AECi and lose the stamp (AECI-1092, reconciled 2026-09-23, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.13).
  It returns every open, stamped contest whose row is live and has been claimed by that
  vendor since before the stamp, and clears the stamp. "Since before the stamp" is what
  stops a contest the admin return took for good from returning after a re-seated vendor
  re-claims the row. A contest AECi decided during the lapse stays decided.
- **The silence clock does not pause.** It runs from `created_at`
  (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.12.2). A contest that sat with AECi through a
  long lapse can come back already protestable for silence. Accepted: the owner's own
  seat was the cause.

**Races are guarded in SQL.** Whether a revoke or ban is the last one is read before
the batch, so the batch re-checks it. Two sentinels sit straight after the profile UPDATE
(`seatRaceSentinels`). One aborts when the UPDATE matched no row, such as a double-click.
The other aborts when the seats left do not match the plan. That covers a seat provisioned
in the gap and two seats revoked or banned at once. A lost race writes nothing and answers
`409 VENDOR_SEATS_CHANGED`. A retry then plans against the real seats. Without the first,
the loser of a double-click would commit every hand-back audit row for writes its guarded
UPDATEs never made.

**Account erasure is a seat loss too (AECI-1106, 2026-09-24).** A `vendor_admin` seat is
a `profiles` row, so `DELETE /api/account` removes a seat. The erasure makes the revoke's
decision with the same read (`seatLossOutcome`). Since AECI-1415 no unbanned seat left runs `planOwnerSeatLapse`, and an unbanned seat left changes nothing. Before it, no seat left at all ran `planVendorHandback`.
A self-erased user is never banned, because `requireAuth()` rejects a banned session. The
operator erasure (`POST /api/admin/users/:id/erase`, AECI-2356) runs the same code on a **banned**
seat at the person's request. `seatLossOutcome` excludes the erased seat, so the decision is about
the other seats, and a vendor that already lapsed re-plans to a no-op. There the lapse rows carry the
admin as actor and `metadata.source = 'admin'`, so the first bullet below holds for self-deletion
only. It differs from the revoke in four ways:

- **Every lapse audit row and contest transition has a `null` actor.** The actor's own
  profile is deleted in the same batch, and `audit_log.actor_id` and
  `workflow_transitions.actor_id` are NO ACTION foreign keys (`AUTH_AND_RLS.md` §8 step 3).
  `metadata.source` is `'account'`, which is how the audit viewer tells an erasure from a
  revoke.
- **The purge goes out with `source: 'vendor'`.** The tags are the builder's, as for the
  revoke.
- **A lost race retries instead of failing.** The race guards sit straight after the
  profile delete. When they abort, the handler re-reads the seats and re-plans, up to three
  attempts (`ERASURE_SEAT_ATTEMPTS`). Only three lost races in a row answer
  `409 VENDOR_SEATS_CHANGED`, with nothing written. An erasure is a legal obligation, so a
  colleague's seat changing at the same moment must not be the reason it fails.
- **The `auth.users` delete is unchanged.** It still runs after the batch commits. A skip
  when the service-role key is absent still leaves the auth row behind, and since AECI-531
  it logs at error and is counted (`AUTH_AND_RLS.md` §8 step 4).

**Lookups are chunked.** The `IN (...)` reads over a vendor's products, claimed
integrations and claimed evidenced pairs run in groups of 80 ids, because D1 allows 100 bound parameters per query.

**Test coverage (as of AECI-989, before AECI-1415 re-pointed the hand-back at the admin return):** `routes/vendor-handback.spec.ts` covers the last seat against a seat
that is not the last and against only banned seats remaining. It also covers each
integration case, kept claims and attestations, and the audit set with its reasons. It
checks the purge set, and that the real promote ingest writes a handed-back edge it
fenced a moment earlier. For bans it covers ban, unban, a decided contest, and a
hand-back contest that must never return. Two cases cover the return on a new seat grant, and none when that seat's profile is banned. Three race cases cover a double-click, a seat
provisioned mid-revoke, and two seats revoked at once. The evidenced-pair block (AECI-1089)
covers the pair un-claim, the attested and retired pairs, kept claims and attestations, the
pair audit rows with their anchor, the connector tag in the purge, a seat race that writes
nothing to the pairs, and a revoke that is not the last. `routes/vendor-contests.spec.ts`
covers the stamped submit. `routes/account-handback.spec.ts` covers erasure (AECI-1106): the last
seat, a seat with an unbanned colleague, a seat with only banned colleagues, an account
with no seat, a second vendor left untouched, the AECI-531 skip, a seat provisioned
mid-erasure, and three lost races in a row.

#### Acceptance

- [x] `PATCH /api/vendor/profile` and `PATCH /api/vendor/products/:id` set
      `maintained_by = 'vendor'` and advance `last_reviewed_at`, including on a
      taxonomy-only and a logo-only save.
- [x] All three version writes transfer maintenance of the parent product, each in
      the same `db.batch` as its own mutation (§26.1).
- [x] The transfer stays out of the audit diff; `metadata.maintenanceTransfer: true`
      marks the transition only, and is absent rather than `false` afterwards.
- [x] A product edit does not flip the vendor row, and vice versa.
- [x] `GET /api/products/:slug` and `GET /api/vendors/:slug` report the vendor
      branch. Cache purge was already correct — `afterVendorWrite` fires
      `vendor:{slug}` / `productEditTags(...)` / `versionEditTags(...)` and the
      marker rides the pages those tags already repaint (`CACHE_STRATEGY.md` §(b2)).
- [x] A promote cannot un-vendor a product or a vendor, and cannot advance the date
      on any vendor-maintained record; the refusal appears in `skipped[]`.
- [x] A cross-table move preserves both columns.
- [x] The rendered marker is asserted at the product-detail and vendor-detail mount
      sites, which had no test at all before this issue.
- [x] ~~Revoking the last seat hands the vendor, its solely-owned products and its live
      claimed integrations back to AECi in the revoke's batch, keeping claims,
      attestations and `last_reviewed_at` (AECI-989, "The seat hand-back" above).~~ **Superseded by AECI-1415 (2026-10-19):** the admin "Return records to AECi" action does this, and a revoke does not.
- [x] ~~Erasing the account of a vendor's last seat hands the record back the same way,
      in the erasure batch (AECI-1106).~~ **Superseded by AECI-1415:** an erasure runs the seat lapse only.

**Test coverage:** `vendor.spec.ts` (9 cases across both PATCHes),
`vendor-product-versions.spec.ts` (transfer, the `updated_at` fact, the
transition-only flag, plus three updated audit-count assertions that now
legitimately carry a second row), `promote.spec.ts` (the products/vendors
un-vendor guarantee, the three fence cases, the move carry), `products.spec.ts` /
`vendors.spec.ts` (the vendor branch on each detail response), and
`product-detail.component.spec.ts` / `vendor-detail.component.spec.ts` (the rendered
string, on the `ng test` lane).

---

## 14. Connector-powered edges are not attestable (AECI-705)

> Numbered §14 for the same reason §13 is numbered §13 — §11/§12 were taken and §1.1's anchors are
> what the Linear issues cite. AECI-705's own `**Spec section:** §2.4 (docs/STAGE_2_SPEC.md)` line
> predates this doc; §2.4 defers the whole pillar here, and this is where the contract lives.
>
> **This is a review-and-gate pass over a shipped epic, not a rebuild.** No migration, no new
> endpoint, no new binding or cron, no change to `computeAgreement` or to any public render path.
>
> **Amended 2026-11-24 (AECI-2039, §14.10):** the owner of a Sync Service pair now confirms its
> flows. §14.1 to §14.9 still govern every endpoint vendor.

### 14.1 The gap

§2.1 derives attestation authority from `product_vendors` on the edge's `source_product_id` /
`target_product_id`, and §4.2 makes `confirmed` require two *distinct* vendor identities. Both
presume the edge has **two accountable endpoint vendors**. On a **connector-powered** edge it does
not: Zapier, Workato or Agave built the plumbing, the connector holds no attestation seat, and the
endpoint vendor's honest answer is "not ours". `STAGE_2_SPEC.md` §8.8(5) records the same gap from
the commercial side and names this issue as its owner.

Opening the portal without a rule fails in two directions at once:

- **False prompts.** `silent-counterparty` (§7.1) emails an endpoint vendor asking it to confirm a
  Zapier connection it never wrote, and the tab's own summary line counts that claim as "waiting on
  your confirmation".
- **Rendered conflicts on true facts.** An endpoint vendor denying a real connector-powered edge
  drops the claim from the product-detail direction readout (`isClaimRefuted`, §4.5) and fires the
  `claim-denied` ops signal against curation that was correct. *(Since AECI-961 the same detector
  would also nudge the counterparty — except that half is vendor-addressed and this section's gate
  drops it, which is the right answer for the same reason.)*

**Acceptance:** no vendor is ever prompted to confirm or deny plumbing it did not build, and powered
edges render the AECi-curated state unchanged.

### 14.2 The predicate — a union, and why neither half alone

```ts
// apps/api/src/lib/connector-powered.ts
isConnectorPoweredEdge({ poweredByProductId, mechanismKind })
  === (poweredByProductId !== null || ['iPaaS', 'integrator'].includes(mechanismKind))
```

Two columns describe connector delivery and **nothing cross-validates them**:
`integrations.mechanism_kind` is a property of the **edge**, `products.product_role` a property of
the **product**, and `powered_by_product_id` is the only link between them. Measured against
**production D1 on 2026-08-31** (946 edges):

| predicate | edges | share |
|---|---|---|
| `powered_by_product_id IS NOT NULL` | 79 | 8.4% |
| `mechanism_kind = 'iPaaS'` | 114 | 12.1% |
| both | 61 | 6.4% |
| **union — the rule** | **132** | **14.0%** |

- **53 edges are `iPaaS` with a NULL FK** — Zapier (23), Workato, n8n, Make, Boomi, Trimble
  AppXchange. The FK is NULL because the review app only sends `poweredByProduct` once the connector
  is itself a promoted product, and these are not. **AECI-706's sweep puts `backfillable` at 0**: the
  gap is promotion coverage blocked on the `on_hold` connector decision, not a data defect any script
  can repair. An FK-only gate — which is what AECI-705's scope line proposed — would therefore keep
  prompting on exactly the edges where "we didn't build it" is least arguable, and would keep doing
  it indefinitely. **Reversed 2026-09-23 (AECI-1064):** Zapier and Workato are promoted, and the
  endpoint re-promote moved their 39 live edges into `connector_evidenced_pairs` with the FK set.
  7 NULL-FK `iPaaS` rows remained on 2026-09-24 (Make, n8n, Boomi and others).
- **18 edges carry the FK but are typed `marketplace-app` (17) or `partner` (1).** All 79 FK targets
  are `product_role` `connector` (77) or `hybrid` (2), so those are provably connector-powered
  whatever the edge is typed. An `iPaaS`-only gate misses every one.

**The union over-includes, deliberately.** Roughly ten edges are an endpoint vendor's own product
built on an iPaaS (Autodesk's Forma Construction Connect on Workato); those vendors lose an
attestation they could legitimately have made. That is the accepted direction: over-inclusion costs
coverage, under-inclusion breaks the acceptance criterion. It is the same fail-safe choice §4.5 made
when it resolved a self-contradicting voter to `unverified` rather than guessing.

**`integrator` joined the kind disjunct in AECI-721, before it had a single row.** AECI-698 defines
it as *"an SI/consultancy built and maintains it, **neither vendor did**"* — this predicate's
question, word for word — and such an edge carries no `powered_by` by definition, because there is no
connector platform to name. So it would fall through both halves. It was added in the same change
that added the value to the enums rather than afterwards: the day the review app promotes its ~117
re-keyed `partner` rows (AECI-712), an unguarded gate starts asking endpoint vendors to confirm work
an integrator did. The app-DB CHECK has accepted `integrator` since
`0027_powerful_killraven.sql`; only the upstream re-key is outstanding. Zero impact on the numbers
above; correct at re-key time.

**The `iPaaS` disjunct is PERMANENT (AECI-735).** It reads as a transitional accommodation for
edges whose FK has not been backfilled yet, and it is not one. Those 53 edges cannot acquire the FK
— `connector_evidenced_pairs.connector_product_id` is NOT NULL and AECI-700 parked Zapier and Workato
(reversed 2026-09-23 by AECI-1064; Make, n8n and Boomi stay unpromoted) — so AECI-735 asked whether `iPaaS` could leave the mechanism vocabulary now that the
connector lane has its own tables, and closed it as **no**. There is no replacement marker short of a
new `integrations` column. This predicate has a sibling that reads the same value for the same
population: `routeIntegrationLane` clause (c) in
`apps/web/src/app/products/connector-lane-grouping.ts`, which keeps those edges on the product page's
"Via" lane. The two change together or not at all.

**`partner` is deliberately NOT in the disjunct.** It is the dumping ground AECI-698 exists to empty
— a sample of six held a Concur app-center listing, a Procore support tutorial and a partnerpage.io
directory entry — so treating it as third-party delivery would suppress attestation on 55 production
edges an endpoint vendor may well have built (2026-08-31; the count reads 54 as of 2026-09-07 —
`SEARCH_RANKING.md` §4.3 carries the maintained figure). Those rows earn `integrator`, or `native`,
or `marketplace-app`, one at a time, upstream, under the rubric. They do not inherit it by proximity.

**AECI-721 also shrinks the FK disjunct's population, without changing the rule.** 19 of the 79
FK-carrying prod edges leave `integrations` for `connector_evidenced_pairs`, so they stop reaching
this predicate at all — an evidenced pair is structurally connector-delivered and has no attestation
seat to gate. The 60 that remain are Convention-A self-references (Aquifer 31, Kroo 29), which keep
their `powered_by` and keep matching here.

**There is no SQL form of the predicate, and that is deliberate.** Every caller already holds the
integration row, so nothing filters *on* it in a `WHERE`. Two forms of one rule is how the direction
helpers drifted once already (`STAGE_1_5_SPEC.md` §7.1), and a SQL form would invite folding this
into `ownedEndpointJoin` — which is the exact predicate the AECI-627 freshness cursor must match
(`STAGE_2_REALTIME_SPEC.md` §2.2). **Ownership and attestability are separate questions and stay
separate.**

### 14.3 The write gate

`AttestationAuthority` (§2.3) gains `poweredByProductId` / `mechanismKind`, carried for the same
reason the two endpoint ids and `maintainedBy` already are: every §5 caller needs them immediately,
and re-reading the integration row would be a second D1 hop on the Worker.

`assertAttestableEdge(authority)` in `routes/vendor-attestations.ts` throws **403 `FORBIDDEN`**:

| Endpoint | Gated? |
|---|---|
| `POST /api/vendor/claims` | **yes** |
| `PUT /api/vendor/claims/:claimId/attestation` | **yes** |
| `DELETE /api/vendor/claims/:claimId/attestation` | **no — see below** |
| `GET /api/vendor/integrations` | no; rows are flagged, not filtered (§14.5) |

Three properties of that table are load-bearing.

1. **403, not the 404 §2.1 returns.** The non-disclosure rule exists so a vendor cannot probe for
   another vendor's integration — but by the time this runs the caller has already proven it owns an
   endpoint, and powered-ness is public on the pair page. There is nothing left to conceal, and a 404
   would be a lie the caller can disprove by loading its own page. It reuses the existing `FORBIDDEN`
   code rather than minting a new one: the portal already knows from `attestable: false`, so the 403
   is a backstop for direct API callers and a new code would cost an `API_CONTRACTS.md` §4 row for no
   reader.
2. **The order is authority → 404, powered → 403 `FORBIDDEN`, capability → 403
   `ENTITLEMENT_REQUIRED`** (the last gate was `vendors.verified` → `FORBIDDEN` until AECI-623; the
   two 403s now differ by `code`). Reversed, an unverified vendor on
   a powered edge is told to get verified in order to author — a promise verification will never
   keep, because the edge stays closed to it afterwards. The copy points at the connector and never
   at verification, ranking or placement (§5.2).
3. **`DELETE` stays open.** An edge can *become* powered after a vendor has attested: promote sets
   `powered_by_product_id` late, and AECI-706's `backfill.sh` writes it onto rows that already exist.
   Gating retract would trap a vendor holding a position it can no longer withdraw, which is a worse
   failure than the one the gate prevents. **Withdrawing is always allowed; only taking a new
   position is not.**

### 14.4 The prompt gate — one filter, at the registry

`loadDetectorClaims` (§7) hydrates the two columns, and `runAttestationDetectors` drops every
**vendor-addressed** finding on a powered edge:

```
drop when  finding.vendorId !== null && poweredEdges.has(finding.integrationId)
```

One post-filter at the registry rather than four edits inside four detectors. It is a literal
transcription of the acceptance criterion, any detector added later inherits it without anyone
remembering to, and the property is checkable by reading one function.

**`vendorId === null` means AECi ops, and those findings survive on purpose.** Both `claim-denied`
and `open-conflict` raise an ops finding alongside their vendor nudges.
*(Amended 2026-09-15: `claim-denied` was `aeci-denied` and was ops-routed **by definition**, so it
survived this gate whole. AECI-961 gave it a counterparty nudge, and that half is dropped here.)* Those are AECi's correction signal on its *own* curation, not a nudge to someone who built
nothing — suppressing them would hide precisely the case an operator needs to see, which is a vendor
disputing an edge that became powered after it attested.

The filter runs **inside** the registry's `try`, so the per-detector gauge
(`aeci.attestation.detector`, `docs/OBSERVABILITY.md`) reports what is actually sent rather than what
was found. `attestation-notify.ts`, the email templates and the §7.3 ledger need no change at all —
they act on findings.

### 14.5 The portal — read-only, not hidden

`VendorIntegrationSchema` gains `attestable: z.boolean().default(true)` and
`powered_by: ProductLinkSchema.nullable().default(null)`. Powered rows stay in
`GET /api/vendor/integrations`; the card renders read-only with one line naming the connector.

- **Hiding was rejected on three grounds**, in order of weight: filtering would change the list's
  scoping predicate and force a matching edit to the `/api/vendor/updates` `integrations` cursor,
  which — with no RLS behind `/api/vendor/*` — *is* the authorization boundary; the vendor's own
  public pair page still shows the edge, so a hole in the portal reads as data loss; and §5.4 already
  set the precedent for unverified vendors ("renders read-only and explains … rather than 403-ing a
  vendor out of its own data").
- **The server computes `attestable`; the client never re-derives it.** The union is non-obvious, and
  a browser-side copy would drift and show controls that collect a 403.
- **`powered_by` is a `ProductLink`, not a raw id** (§4.5, "attribution is a display concern"). It is
  `null` on 53 of the 132 production edges (2026-08-31; 57 as of 2026-09-07 after AECI-766 — see
  `SEARCH_RANKING.md` §4.3), where the copy falls back to the free-text
  `mechanism_name` — that fallback is the majority path, not an edge case.
- **`.default(true)`, not `false`.** The SSR and API Workers deploy per-commit but not atomically
  (the same reason `sync_headline.single_source` carries `.default(0)`, §4.5). `true` is what an
  older API implies, so the skew window degrades to pre-AECI-705 behaviour instead of blanking the
  tab; the write is refused server-side regardless.
- **The "waiting on your confirmation" count excludes powered edges** while the total does not. The
  total is what is *readable*; only an attestable edge can be waiting on anyone. That phrase is the
  in-portal half of the prompt this issue forbids.
- **The per-card explanation is silent when the vendor is merely unverified.** The section already
  states that reason once, above the list; a second per-card reason would read as two separate
  problems. The card answers only the question the section cannot: why *this* integration stays
  read-only even after verification.

### 14.6 What deliberately did NOT change

- **`computeAgreement` and every public render path.** Powered edges keep whatever attestations exist
  — which is none, anywhere, today — and render exactly as they do now. A connector concept inside a
  claim-grain engine would leak an edge-level column into shared code for no reader.
- **`ownedEndpointJoin` and the `/api/vendor/updates` `integrations` cursor.** Unchanged by
  construction, because the list is not filtered. **Accepted consequence:** the cursor keys off
  `claims.updated_at` ∪ `attestations.updated_at`, so a promote that flips `powered_by_product_id`
  moves neither and an open tab keeps offering the controls until reload. The write is still refused
  server-side; only the affordance is stale. Widening the cursor to notice it would mean editing the
  authorization boundary, which is the trade §14.5 already declined.
- **`vendor.authz-matrix.spec.ts` cells.** That matrix is role × endpoint; this gate is
  resource-scoped, so it adds no cell. The powered variants of "non-owner still gets 404" and "the
  unverified vendor gets the *connector* 403" live in `vendor-attestations.spec.ts`, where the
  fixtures can make an edge powered.
- **`attestation.author` remains a declared capability with no server-side consumer**
  (`STAGE_2_REALTIME_SPEC.md` §6.1). This issue does not promote it.

### 14.7 Out of scope — the connector attestation seat

A `powered_by`-vendor attestation seat is **explicitly future work**, recorded in §11 and owned by
**AECI-704** / `STAGE_2_SPEC.md` §8.8(2). Two constraints bind whoever builds it: `vendors.verified`
mirrors off `vendor_entitlements.status`, not `tier`, so "a seat but no badge" is not expressible
through the entitlement table as built; and a per-edge operator override (for the ~10 vendor-built
iPaaS edges §14.2 over-includes) is a separate, untracked opportunity, not part of that seat.

### 14.8 Acceptance

- The union predicate has one implementation, unit-tested across the full FK × `mechanism_kind`
  truth table including the nullable kind.
- `POST` and `PUT` answer 403 on a powered edge by **either** signal; `DELETE` still answers 204 on
  an edge that became powered after the attestation.
- A non-owning vendor on a powered edge still gets a flat 404, indistinguishable from a resource that
  does not exist.
- An unverified vendor on a powered edge gets the **connector** 403, not the verified one.
- No vendor-addressed detector finding survives on a powered edge, for any of the three vendor
  detectors; the `claim-denied` and `open-conflict` **ops** findings do.
- The portal renders a powered card with no attestation control and no add-claim form, names the
  connector (or falls back to `mechanism_name`), and excludes its claims from the awaiting count —
  while the direct cards beside it stay fully writable.

### 14.9 As built (AECI-705 — 2026-08-31)

Shipped on `stage-2` with **no migration**. New module `apps/api/src/lib/connector-powered.ts`
(the predicate and the census that justifies it); `AttestationAuthority` widened in
`lib/attestation-authority.ts`; `assertAttestableEdge` plus the two response fields in
`routes/vendor-attestations.ts`; the registry filter in `lib/attestation-detectors.ts`; the wire
fields in `packages/shared/src/api/vendor-attestations.ts`; and the read-only branch in
`apps/web/src/app/vendor/components/vendor-integration-card.ts` +
`vendor-integrations-section.ts`.

Notes worth keeping:

- **Production held 0 non-`aeci` attestations at merge** (1,697 claims / 1,697 attestations), so the
  gate is **purely prospective**: no backfill, no retraction sweep, no render migration. The volume
  it suppresses is **179 claims across 67 edges and 41 distinct vendors**, every one of which has a
  `product_vendors` row on an endpoint — so all 179 would have become live prompts on the day the
  portal opened.
- **The route-spec fixtures make an edge powered by each signal separately**, and the `fk` case
  deliberately sets a *non*-`iPaaS` mechanism alongside the FK. Setting both signals together would
  let the tests pass against either half of the union and prove nothing about the union itself.
- **The detector tests assert on `runAttestationDetectors`, never on a detector directly.** Calling a
  detector in isolation bypasses the gate — which is exactly the property that lets the ops findings
  survive it — so a direct-call test would be asserting the wrong thing.
- **`toEqual` on `AttestationAuthority` broke in two places** in `attestation-authority.spec.ts` when
  the interface widened. That is the assertion doing its job: the shape is part of the seam's
  contract, and two more fields on it is a change a reader should see.

**Test coverage:** `lib/connector-powered.spec.ts` (5 — the truth table, both real production
populations, the nullable kind); `lib/attestation-detectors.spec.ts` (+6 — both signals on
silent-counterparty, the open-conflict ops survivor, the `claim-denied` ops survivor (whose
counterparty nudge AECI-961 added and this gate drops), stale-version, and a
direct edge left alone); `routes/vendor-attestations.spec.ts` (+9 — POST and PUT 403 by both signals,
the DELETE carve-out, the gate order against an unverified vendor, the non-owner 404, and the two
list shapes); `packages/shared/src/api/vendor-attestations.spec.ts` (+2 — the fields and their
skew-window defaults); `vendor-integrations-section.component.spec.ts` (+6 — read-only card, both
copy fallbacks, the neighbouring direct cards still writable, and the awaiting count). Suites green
at merge: `apps/api` 123 files / 2,335 tests, `packages/shared` 34 / 639, `apps/web` 155 / 1,632
under `ng test` plus 45 / 773 under plain Vitest.


### 14.10 Amendment: a Sync Service owner confirms its own flows (AECI-2039 — 2026-11-24)

> Amends §14 for ONE party. Ruling 4 on epic AECI-2035 (Chris, 2026-11-24, final; legal
> impact `decision`, ruled, no counsel question): a Sync Service confirms its own data flows,
> because it runs both sides. The public label names the Sync Service's vendor as the
> confirmer. It never says "both companies". §14.1 to §14.9 stand as history and still
> govern every endpoint vendor: AECI-705's gate is unchanged for them.

**Who may write.** The OWNER of a row (`built_by_vendor_id` = the caller's vendor) whose
connector product is a Sync Service (`isSyncService`, AECI-2036), once the row is claimed,
on either delivered table. On `integrations` the row must be connector-powered and its
`powered_by` product a Sync Service. On `connector_evidenced_pairs` the connector product
must be one. A seat is the whole remaining gate, on any plan (AECI-2038). The gate,
`resolveOwnerFlowTarget` in `apps/api/src/lib/owner-flows.ts`, asks in this order:

| Step | Refusal |
|---|---|
| unknown row, or the caller neither owns it nor holds an endpoint | `404` (a claim id reads as the claim's 404) |
| an endpoint vendor that is not the owner | `403 INTEGRATION_NOT_OWNER` (or `409 INTEGRATION_OWNER_UNKNOWN`) |
| the connector is an Integration platform, its kind is blank, or no connector delivers the row | `403 FORBIDDEN` |
| not claimed | `409 INTEGRATION_NOT_CLAIMED` |
| retired | `409 INTEGRATION_RETIRED` |

The kind step precedes the claim step, so an owner is never told to claim a row whose flows
a claim would not open. Endpoint vendors still get §14.3's `403` on `POST /api/vendor/claims`
and `PUT …/attestation`. Its message lost its second sentence ("AEC Integrations maintains
what it moves"), which was false on a claimed row.

**Storage: a table of its own, not a fourth `source`.** `attestations_source_check` is a
CHECK. Changing it recreates the table on D1, and a recreate fires `ON DELETE CASCADE`
(`docs/migrations.md` §0). The three options were weighed:

| Option | Verdict |
|---|---|
| (a) a nullable marker column on `attestations` | Rejected. The answer still needs a `source` under the CHECK. In `vendor_a`/`vendor_b` it reads as an endpoint vendor's vote in every reader that ignores the marker. In `aeci` it collides with AECi's live seed on `attestations_slot_key`. |
| (b) a new table, `claim_owner_answers` (migration 0131, plain `CREATE TABLE`) | **Chosen.** Every existing reader of `attestations` stays exactly as it was. A reader that does not know the table fails safe. |
| (c) reuse a slot with a marker | Rejected for the same reasons as (a). An unmarked `aeci` row would say AECi said it. |

`claim_owner_answers` holds one live row per claim (`claim_owner_answers_live_key`, partial on
`retracted_at IS NULL`). Supersession is retract-then-insert, as on `attestations`. An answer
**counts** only while the connector is a Sync Service, the row is claimed, the answer's
`vendor_id` is the row's owner now, and it is live (`ownerAnswerCounts`). So an old owner's
answer never speaks for a new one, and a handback stops every answer at once.

**Agreement.** The read paths append the counting answer to the claim's attestation list as
an in-memory entry with `source = 'owner'` (`OWNER_ANSWER_SOURCE`, never stored).
`packages/shared/src/agreement.ts` then reads it:

- `computeAgreement`: a Yes gives the new state `owner_confirmed`.
- `tallyVoters` skips it, so it never votes as an endpoint vendor, never refutes a claim, and
  never enters `conflictSince`.
- `isClaimPubliclyBacked`: a Yes stands behind the claim (an owner-added claim is public). A No
  removes the claim from every public read, AECi-seeded or not.
- `integrationAgreement` ranks `owner_confirmed` between `single_source` and `confirmed`.

**No public "disputed" state.** The owner maintains the listing, so its No is a correction: the
flow leaves the page. The owner can add the row again to bring it back, or change the direction.
_Since AECI-2213 (2026-11-26) the portal shows a removed flow nowhere in the owner's table and
never clears an answer. Add a row confirms the existing claim (`200`). `DELETE …/answer` stays for
API clients (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.15.3)._

**Public wording.** Badge: "Confirmed by {vendor}, which offers this integration", the vendor
being the mechanism's `built_by_vendor`. Its accessible name is the same sentence with a full stop.
The provenance popover adds "{vendor} confirms this" and closes "{vendor} offers and runs this
integration, so it confirms what moves." (`@@pair.claim.provenance.closing.ownerConfirmed.runs`).
The owner's flows panel opens "Your company offers and runs this integration, so you confirm
what it moves." (`@@vendor.ownedFlows.intro.claimed.actions`). Until the legal read of 2026-11-25
both said the Sync Service "runs both sides of it". That was wrong: a Sync Service built and
runs the integration, not the two products at its ends. An unanswered flow on a Sync
Service pair keeps "Listed by AEC Integrations", and its accessible name and closing line say
that the company offering the integration has not confirmed it yet, never "Neither company".
The owner's answer is not on the wire as an attestation row (`PairClaimAttestationSchema.source`
is unchanged).

**Writes** (`apps/api/src/routes/vendor-owner-flows.ts`, `API_CONTRACTS.md` §6.15a): add a flow
(adding confirms it), set Yes or No, clear the answer, change the direction (the old flow is
answered No and the new one confirmed, in one batch; `claims.direction` is never rewritten).
Each write is one `db.batch`: the guarded row `UPDATE` (`updated_at`, `vendor_edited_at`, the
"Maintained by" stamp of `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5.8) and `ownerWriteSentinel`, the
claim insert for an added flow, the answer rows, and the audit rows (`integration.updated`
with `reason: 'owner-flow'`, `claim.created`, `claim_owner_answer.created` /
`.retracted`). An added flow writes one `portal-claim-added` notification per endpoint vendor.
After commit it purges the pair tag, both endpoint tags and the connector's tag.

**Readers checked.**

| Reader | Result |
|---|---|
| `attestations_slot_key` | Untouched: no owner row is in `attestations`. |
| `isClaimPubliclyBacked`, `computeAgreement`, `isClaimRefuted`, `integrationAgreement` | Extended as above. Unchanged for any set without an `owner` entry. |
A flow the owner removed must show nowhere public. Every reader of `claims` and `attestations`
was checked on 2026-11-24 (follow-up). "Reads" means it joins the owner's answers with
`withOwnerVote(s)` before any other rule reads the claims.

| Reader | Result |
|---|---|
| `attestations_slot_key` | Untouched: no owner row is in `attestations`. |
| `isClaimPubliclyBacked`, `computeAgreement`, `isClaimRefuted`, `integrationAgreement` | Extended as above. Unchanged for any set without an `owner` entry. |
| Pair page, product page rows (both arms), `data_object_slugs`, `data_objects`, the row agreement, the product page's object filter | Reads. Append the owner entry before `publicClaims`. The wire drops it. |
| Connector page, `integrations_as_connector` (the powered hub) and its object filter | Reads, since the follow-up. It loaded the slug only and counted every claim, so a removed flow still named its data type there. It now loads `origin`, live attestations and the owner's answers and applies `publicClaims` (`poweredPublicClaims`). |
| Connector page "What it syncs" roll-up (`ProductDetail.what_it_syncs`, AECI-2046) | Reads. `whatItSyncsFlows` runs the hub's `poweredPublicClaims` (owner answers joined) and drops refuted flows before `rollUpWhatItSyncs` counts a record type, so a removed flow names no record type there (`STAGE_1_5_SPEC.md` §13.13). |
| Pair alternatives (`moving`, both lanes) | Reads, since the follow-up. `laneDataObjects` joins the answers before `publicClaims`. |
| Pair timeline (`GET …/timeline`) | Reads, since the follow-up. The visibility rule joins the live answer, so a removed flow's history is withheld whole. The owner's answers are history entries with `attestor: 'owner'`, live and retracted. Only the current owner's are listed, and only while it maintains the row's flows. So an added flow has a history, and a previous owner's answers never appear under the new owner's name. |
| Version-diff paywall (§9), `hasVersionStamps` | Reads, since the follow-up. A removed flow's stamps cannot open selectors. Owner answers carry no stamps themselves. |
| Endpoint vendor list (`GET /api/vendor/integrations`) | Agreement includes it. `owner_answer` and `flows_maintained_by_owner` say who keeps the rows. It is never `mine` or `counterparty`. On a row the caller owns, `owner_flows` carries the owner's flows (§6.17.4 of the portal spec). |
| Ownership record (§4d `ownerFlows`) | Reads, since the follow-up. See "The ownership record" below. |
| §7 detectors and nudges, vendor checklist | Safely ignore it. Both drop every connector-powered edge (§14.4), and an owner-added claim has no attestation to nudge on. |
| Data-quality suite | Safely ignores it. No check reads claims by source for these rows. |
| Algolia records, JSON-LD, sitemap, IndexNow, home stats | Safely ignore it. None of them carries a claim or a data object. JSON-LD and the pair page's meta read the pair response, which already applies the answers. |
| Admin counts, metrics snapshot, admin catalog usage, vendor snapshot | Safely ignore it. Operator-only totals of every claim row, not a public statement. |
| Private row threads, retention prune, handback, promote | Safely ignore it. Threads are between the two companies. Promote writes nothing to a claimed row. A promote delete of a claim on an unclaimed row cascades its answers, which no longer count there. |
| Retraction lanes | `retract-product` deletes the answers explicitly before the claims. `retract-vendor` nulls `vendor_id`. Both CLIs name it behind a table flag (`claimOwnerAnswersTable`), the convention for every table a later migration added. Since AECI-2612 the flag comes from the Drizzle schema, and a preflight read proves the tier has the table. |

**AECi corrects one flow (AECI-2139 — 2026-11-26).** Ruled by Chris on 2026-11-26: a public
caption, an admin lift, and the Listing Accuracy Policy 1.0 draft edited in place. Before this,
a flow a public source showed to be wrong on a claimed Sync Service pair could only come off the
site with the whole integration. Now AECi removes that one flow, or lists it in the right
direction. The rest of the integration stays listed. The owner is told why and cannot undo it.

- **Storage.** `claim_aeci_corrections` (migration 0138, a plain `CREATE TABLE`, `DATABASE_SCHEMA.md`
  §5a.2c). One live row per claim. A lift stamps `retracted_*`. No CHECK on `claims` or
  `attestations` changed. `claim_owner_answers` could not hold it: an answer counts only while
  its vendor is the owner now.
- **Effect.** A live correction withholds its claim from every public read, whoever owns the row,
  whatever its claim state and whatever the owner answered. `withOwnerVote(s)` appends one more
  in-memory entry, `source = AECI_CORRECTION_SOURCE` (`'aeci_correction'`, never stored, never on
  the wire). `isClaimPubliclyBacked` returns false on it, before the owner's answer. `tallyVoters`,
  `conflictSince` and `computeAgreement` skip it. `isOwnerVote` drops it from the wire with the
  owner entry, so `PairClaimAttestationSchema.source` is unchanged.
- **A direction correction** removes the old claim and makes the right-direction claim public.
  No claim has that identity: a new one with `origin 'aeci'`, which reads "Listed by AEC
  Integrations". A public one has it: nothing more. One that nobody backs: a live `aeci`
  attestation on it. The owner answered No on it: `409 FLOW_DIRECTION_REMOVED_BY_OWNER`, and AECi
  removes instead. `claims.direction` is never rewritten. The owner may answer the replacement.
  A lift ends the correction only: the replacement claim, or the `aeci` attestation the redirect
  added, stays, so after a lift both directions can be public. To take the replacement down too,
  correct it with a removal.
- **The gate** (`resolveAdminFlowTarget`, `lib/flow-corrections.ts`): `404`, then
  `403 FLOW_CORRECTION_NOT_AVAILABLE` (not a Sync Service), `409 INTEGRATION_NOT_CLAIMED` (the
  review app holds those flows), `409 INTEGRATION_RETIRED`, `409 INTEGRATION_VETOED`,
  `409 FLOW_ALREADY_CORRECTED`. `pairCorrectionSentinel` re-asserts the row at commit, and the
  partial unique index re-asserts the last.
- **The owner cannot undo it.** Set or clear the answer, change the direction, an add on the
  corrected identity and the owner's accept of a data flow report (`planOwnerFlowChange`) each
  answer `409 FLOW_CORRECTED_BY_AECI` and write nothing. The owner batch carries
  `noLiveCorrectionSentinel`, so a correction that lands mid-request aborts it.
- **What the public page says.** The pair card's "About this listing" panel lists "A data flow:
  Removed by AEC Integrations on {date} · Source", or "Corrected by…" for a redirect
  (`flowCorrections`, `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5.8). It names no data type.
- **Writes**, API, notices and the admin form: `API_CONTRACTS.md` §6.15c, `ADMIN_PANEL_SPEC.md`
  §5.12a. The owner reads the correction on its flows panel (§6.15.3 of the portal spec) and in
  Messages (`portal-flow-corrected-by-aeci`, `portal-flow-correction-lifted-by-aeci`).

Every reader in the table above joins the correction through the same `withOwnerVote(s)` call,
so it drops a corrected flow as it drops one the owner removed. Three readers read it by hand:
the endpoint vendor list sets `aeci_corrected` (its pill reads "Removed by AEC Integrations"),
the owner's flows panel sets `aeci_correction`, and the ownership record adds `aeciCorrected: true`
to the flow's `ownerFlows` entry. `retract-product` deletes corrections before the claims.

**The ownership record (follow-up).** `REVIEW_APP_PROMOTE_API.md` §4d `ownerFlows`, ADR 0044
amendment. An owned entry of either list whose row the owner maintains (claimed, Sync Service)
carries `ownerFlows`: every claim on the row with its counted owner answer. It is additive: no
existing field or claim slot changes meaning, and every other entry hashes as before. An owner
flow write already re-sends the builder's record, because its `integration.updated` audit entry
names the row. `claim_owner_answer` entries resolve the same way.

**The owner that also makes an endpoint (follow-up).** An `integrations` row whose owner also
makes one of its endpoint products is on the owner's ordinary integrations list, not under
"Integrations your company offers". Its list entry carries `owner_flows`, and "Data that's
shared" renders the owned card's flow controls on it (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.17.4).
The endpoint Yes and No stay closed. A `connector_evidenced_pairs` row never reaches that list,
so an owner that makes an endpoint already gets its pairs on the owned card.

Promote is untouched and still writes nothing to a claimed row.

---

## 15. Private row threads between the two companies (AECI-1145)

> Specified 2026-10-29 from Chris's rulings on the issue's open questions. **Built, not shipped:**
> every §15.14 issue is built on `batch/aeci-1145`. Release waits on counsel review of the AECI-1540
> legal drafts. Until then production runs with the §15.16 switch off. Project: **Pilot** (Stage 2.5 is retired, `ROADMAP.md`). The build issues are listed
> in §15.14. Column truth is in `DATABASE_SCHEMA.md` §8.10.

### 15.1 The gap

Each company gets one note per data row. The note is `attestations.note`, validated by
`attestationNote` (`packages/shared/src/api/vendor-attestations.ts:68`): trimmed, 2000 characters at
most. The other company sees it as `counterparty.note` (`CounterpartyAttestationSchema`, `:207`). A
new answer replaces the note. Nobody can reply.

The integration detail page marks where a reply would go with the plain line "Replies coming soon"
(`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.17.6). It sits on four item types in
`apps/web/src/app/vendor/integration-detail/integration-change-requests.ts`: received contests,
rows the other company added, disagreements, and rows the caller added.

When the two companies disagree, the only move today is to change an answer. A short private
exchange can settle a row without AECi.

### 15.2 What a thread is attached to

**One thread per data row**, keyed on `claims.id`. It is created on the first message, never in
advance.

A claim gets a thread only when it is **attestable by two companies**:

- The edge is not connector-powered. `isConnectorPoweredEdge` (§14.2) is false. A vendor must not be
  drawn into a conversation about plumbing it never built, for the reason §14.1 gives.
- Both endpoint products resolve to a vendor through `product_vendors` (§2.1), and the two vendors
  are distinct.

Any other claim answers `409 THREAD_NOT_ATTESTABLE` on a write.

**Contests get no thread.** An integration field contest (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11b)
keeps its own reason, decision note and protest fields. Ruled 2026-10-29: data rows only.

### 15.3 Who reads and writes

| Reader | Reads | Writes |
|---|---|---|
| A seat of either endpoint vendor | Every message on the thread | Posts, deletes its own messages, asks AECi for help |
| AECi (admin) | Every thread, including the text of soft-deleted messages, until the 2-year delete | Nothing in v1 |
| Anyone else, and every public read | Nothing | Nothing |

- **No capability gate.** Like contests (`STAGE_2_PAID_TIERS_SPEC.md` §3.1, "Integration actions are deliberately outside this registry"), a thread needs a seat and
  nothing more. It has no effect on ranking or on any public render.
- **The vendor guard is the usual one.** `requireVendor()` plus the endpoint check that
  `GET /api/vendor/integrations` already applies. A caller with no endpoint on the claim gets `404`,
  never `403` (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4).
- **Access follows the two companies stamped on the thread.** Ruled 2026-10-29. A seat may read a
  thread when its vendor is `vendor_a_id` or `vendor_b_id`. To write, its vendor must also still be
  an endpoint of the claim. A thread is stamped with the claim's two endpoint vendors when it is
  created. If a product later changes company, the old pair keeps read access and the new company
  does not inherit the thread. Every read and the cursor (§15.9) use one shared filter.
- **AECi reads every thread and acts only when asked.** Ruled 2026-10-29. There is no operator
  queue. "Ask AEC Integrations" on a thread sets `claim_threads.help_requested_at` and emails the
  support inbox, as an AECi-routed contest does (AECI-1132, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.8).
  A thread asks once. A second ask while `help_requested_at` is set is a no-op `200`. Both companies
  see that AEC Integrations was asked to look.
- **Never public.** No public read carries a message, a count or a flag, for the same reason
  AECI-1139 typed the public note `z.null()` (§4.3). `ClaimProvenance` gains no field.
- **The warning** sits under the thread's heading on every thread render, open or closed, inline
  or on the thread's own page: "Only {Company} and AEC Integrations can read this conversation. It is
  not confidential from either of them." It replaced the composer's audience line (counsel Q9,
  AECI-1616, §15.17).

### 15.4 Messages

- **Plain text**, 1 to 2000 characters after trim. URLs render as text and are never linked. This is
  the review-reply rule (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11c).
- **Each message records its company.** The author's vendor is stored on the message, so the thread
  reads "{Company} · {date}" even after the author leaves the seat.
- **No edits.** A correction is a new message.
- **The author may delete their own message.** It is a soft delete. `deleted_at` is set, the body
  leaves every vendor read, and the thread shows "Message deleted" in its place. The text stays in the
  messages table, where AECi can still read it, until the 2-year delete (§15.10). Deleting someone else's message answers
  `403 MESSAGE_NOT_AUTHOR`, after the 404 guard has passed.
- **No moderation.** Ruled 2026-10-29. There is no pre-moderation, no report button and no AECi hide.
  Abuse goes to the support inbox by email and is handled outside the product. The Terms' acceptable
  use rules cover messages. AECI-1540 added them to the v1.1 draft (§15.15). Revisit moderation only
  if a real abuse case arrives.

### 15.5 Schema

Two tables, plus the read markers of §15.8 and the acknowledgments of §15.17. Columns here are the contract's shape. Their truth is
`DATABASE_SCHEMA.md` §8.10 since AECI-1534 (migration `0100`).

- **`claim_threads`**
  - `id`, a UUID primary key.
  - `claim_id`, nullable and unique where not null, references `claims.id` **`ON DELETE SET NULL`**.
    It is not a cascade. See below.
  - `vendor_a_id` and `vendor_b_id`, the two companies, stamped when the thread is created. Access
    to a thread whose claim is gone reads these. A vendor reaches such a thread by its id, from the
    close notice (§15.8) or the Conversations list (§15.11): `GET /api/vendor/threads/:threadId`
    (AECI-1548).
  - `anchor_snapshot`, the claim's anchor id and its data object, written whenever the claim is
    deleted, on an open thread and on one already closed, so the admin read can still name the row.
  - `closed_at`, `closed_reason` (`retired`, `withdrawn`, `claim_removed`, `not_attestable`),
    `help_requested_at`, `created_at`.
- **`claim_thread_messages`**
  - `id`, `thread_id` (cascade to `claim_threads`), `author_profile_id` (`ON DELETE SET NULL`),
    `author_vendor_id`, `body`, `created_at`, `deleted_at`.
  - Index on `(thread_id, created_at, id)` for the read.

**Why `SET NULL` and not cascade.** Ruling 5 keeps the messages when a row goes. Claims do get
deleted:

- `promote-claims.ts` deletes an AECi claim that no vendor speaks for.
- The connector-catalog arm deletes claims by id (`promote-connector-catalog.ts`).
- `retract-product.ts` deletes a retracted product's claims.
- `ops:prune-integrations` (the datatool prune until AECI-2637), the retraction consumer and promote's stale-twin DELETEs remove claims
  with their anchor row (AECI-1542).

A cascade would silently delete the thread with any of them.

**Every claim delete detaches and closes the thread.** Ruled 2026-10-29: a private conversation
never changes a public read, so a thread never keeps a claim AECi dropped. Promote's reconcile and
the connector-catalog delete remove a claim exactly as they did before threads existed. In the
same batch, before the claim DELETE, every thread on the claim is detached: `claim_id` is NULLed
and `anchor_snapshot` is written. An open thread also closes `claim_removed`, with one
`thread.closed` row. A thread already closed keeps its reason. The messages stay, so the thread
is read-only with its messages kept, as every close is. `retract-product.ts` does the same when
it deletes a retracted product's claims. Its `CASCADE_CHILD_HANDLING` map
classifies every child FK, and `retract-product-fk-coverage.spec.ts` fails until the new tables are
in it. The three vendor FKs (`vendor_a_id`, `vendor_b_id`, `author_vendor_id`) also need a row in
`retract-vendor.ts`'s map, checked by `retract-vendor-fk-coverage.spec.ts`.

As built (AECI-1536):

- **Both promote arms** read every thread on each claim they will delete
  (`loadThreadsOnClaims`, `lib/claim-thread-lifecycle.ts`), then put
  `planClaimRemovedThreadCloses` before the claim DELETEs. Its first statement is a guard that
  aborts the batch unless the claim still carries exactly the threads the plan read, with the
  same ones open. On the product arm it runs on a claim with no thread too, so a thread opened in
  between cannot be detached by the FK's SET NULL with no close. The connector-catalog arm guards
  only a claim that has a thread, because no thread can open on a reach claim. A race ends the job with
  `THREAD_CHANGED_DURING_PROMOTE` (409). A thread the same promote's move, or its in-place
  connector-powered flip (§15.10, AECI-1541), already closed `not_attestable` keeps that
  reason. The connector-catalog path cannot fire today, because a reach claim sits on a
  connector-powered edge, which gets no thread (§15.2).
- **`retract-product.ts`** does the same in raw SQL before its claims DELETE (outcome
  `detach`), set-based, so it needs no race guard. Behind the `claimThreadsTable` flag. Its
  `thread.closed` rows carry `metadata.claimId` and `metadata.closedReason`, the keys every
  other close writes (AECI-1544).
- **A thread write that loses to a claim delete** re-reads the thread by its own id, because
  the delete NULLed `claim_id`. It answers `409 THREAD_CLOSED` with reason `claim_removed`. A
  first post answers the claim `404` (AECI-1544, `API_CONTRACTS.md` §6.14).
- **`retract-vendor.ts`** counts every thread that names the vendor, on either side or as a
  message author, in its footprint. Any thread refuses in the dry run, so the apply never meets
  the FK. The count reads `0` on a tier without `0100`.
- **The other deleters** (AECI-1542) do the same, set-based, in the delete's batch, before
  the claims go. Each writes one `thread.closed` row per open thread, and one
  `portal-thread-closed` notice per company on it (AECI-1548, §15.8), the same rows
  `threadClosedNoticeStatements` writes. None needs a race guard, because the batch reads the
  threads at commit time.
  - Promote's two stale-twin DELETEs, one in each table, call `claimRemovedThreadDetachWhere`
    (`lib/claim-thread-lifecycle.ts`). It is scoped by the DELETE's own vendor-held predicate.
    These audit rows are minted in SQL, so the post-commit forward does not carry them.
  - `ops:prune-integrations` (`apps/api/src/lib/prune-integrations.ts`) uses the API's own
    `claimRemovedThreadDetachWhere` in the same `runBatch` transaction as its deletes. It replaced
    the datatool prune and its raw-SQL copy in AECI-2637.
  - The retraction consumer (`claimThreadDetachSql`, `scripts/ops/2026-09-retraction-consumer/vendor-held.mjs`)
    carries a raw-SQL copy, because it cannot import `apps/api`. It probes for `claim_threads`.
  - The retired one-off ops scripts that delete claims do not detach. Each refuses on a tier
    that has `claim_threads`.
  - `apps/api/src/test/claim-delete-thread-coverage.spec.ts` fails when a file deletes `claims`,
    or a table that cascades into it, without being on its allow-list.
  - The vendor digest counts no thread with a null `claim_id` (`loadUnreadThreadCounts`). This
    is a stopgap for a thread some older path left open.

**Recreate hazard.** A drizzle-kit recreate of `claims` nulls `claim_threads.claim_id` on the DROP,
and a recreate of `claim_threads` cascades away every message. Either recreate must carry the child
out through a `__carry_*` table (`docs/migrations.md` §3.3a). The schema PR adds both tables to the
child lists pinned in `apps/api/src/test/d1.spec.ts`. Hand-written CHECKs go on the column, not the
table, so drizzle-kit does not render a recreate.

**Account erasure.** The `DELETE /api/account` batch nulls `claim_thread_messages.author_profile_id`
explicitly, as `STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.12.13 does for contest authors. The body and the
company stay. The thread shows "Former member of {Company}". As built (AECI-1536): the null is in
`routes/account.ts`. The person's read markers are not deleted by a statement of their own:
`claim_thread_reads.profile_id` cascades with the profile, like `profile_details`.

### 15.6 API

All under the vendor portal guard. Shapes are Zod schemas in
`packages/shared/src/api/vendor-threads.ts`. Error codes go in `API_CONTRACTS.md` §4.

| Route | Does |
|---|---|
| `GET /api/vendor/claims/:claimId/thread` | The thread and its messages, oldest first. `200 { thread: null }` when none exists yet |
| `GET /api/vendor/integrations/:id/threads` | A summary of every thread on the integration's rows, with no text and no read marker (AECI-1546) |
| `POST /api/vendor/claims/:claimId/thread/messages` | Posts a message. Creates the thread on the first one |
| `DELETE /api/vendor/claims/:claimId/thread/messages/:messageId` | Soft-deletes the caller's own message |
| `POST /api/vendor/claims/:claimId/thread/help` | Asks AECi to look |
| `GET /api/vendor/threads/:threadId` | One thread by its id, its row deleted or not (AECI-1548). The stamped pair is the gate. A stranger and a missing id get one `404`. `can_write` says whether the claim write routes would accept a post (AECI-1551) |
| `GET /api/vendor/threads` | Every thread the caller's company is stamped on, open and closed, newest activity first, paged, with no text and no read marker (AECI-1551) |

| Code | Status | When |
|---|---|---|
| `THREAD_NOT_ATTESTABLE` | 409 | §15.2 fails |
| `THREAD_CLOSED` | 409 | A write to a closed thread |
| `MESSAGE_NOT_AUTHOR` | 403 | Deleting another author's message |
| `VALIDATION_FAILED` | 400 | Body empty or over 2000 characters |
| `THREAD_ACK_REQUIRED` | 409 | A company's first post to the other company on the integration carries no acknowledgment (§15.17) |

- **Each write route** takes a per-route `rateLimit()` after the authz guard (`waf-rate-limits.md`
  §6). The `GET` is never limited.
- **Rulings at build (2026-10-29).** A post or a help ask on a retired integration answers
  `409 INTEGRATION_RETIRED`, like every other vendor write. A help ask before the first message
  answers `404`, because no thread exists yet. When an endpoint product has several owners, the
  thread stamps the first vendor on the other side who is not the caller. Accepted for v1 (Chris,
  2026-10-30): a co-owner that posts first owns that row's one thread with the other side, and the
  product's other owners cannot open it. The composer names the real recipient, so the author
  always knows who reads the thread.
- **The read is not cached.** It sits behind the vendor session like every `/api/vendor/*` read, and
  nothing about a thread reaches a cached SSR page, so no `Cache-Tag` and no purge apply.

**As built (AECI-1535).** Handlers in `apps/api/src/routes/vendor-threads.ts`. Every write answers
`{ thread }`: `201` on a post, `200` on a delete or a help ask. The post and the help ask also
answer `409 INTEGRATION_RETIRED` on a retired row. Since AECI-1544 both batches open with a
guard that the claim's `integrations` row still exists and is live. A retire that lands between
the read and the batch gets the same `409`. A promote move into the connector tier that lands
there deletes the row and gets the claim `404`. Neither writes anything. A help ask before the
first message is a `404`.
Reads follow the two stamped companies and writes also need a current endpoint, per the
2026-10-29 ruling (`lib/claim-threads.ts`). Anyone else gets the endpoint `404`. The check order and the race handling are in `API_CONTRACTS.md` §6.14.
The `GET` also answers `counterparty`, the company the caller's messages go to (AECI-1545). With a
thread it is the stamped company that is not the caller's. Before the first message it is the
vendor the first post would stamp, from the same function. The delete and `is_own` require the
author's profile and the company stamped on the message, so a person re-seated at another company
does not own their old company's messages.

### 15.7 Audit and the forward

Messages are **domain state**: speech between the two companies about a claim. Every write emits
its `audit_log` row in the same `db.batch` as the mutation, through `auditInsert`
(`apps/api/src/lib/audit.ts`).

| Action | Entity | After-state |
|---|---|---|
| `thread.message.posted` | `claim_thread_message` | `{ threadId, claimId, vendorId, length }` |
| `thread.message.deleted` | `claim_thread_message` | `{ deletedAt }`. A new row, never an update of the post's row |
| `thread.help_requested` | `claim_thread` | `{ helpRequestedAt }` |
| `thread.acknowledged` | `claim_thread_acknowledgment` | `{ vendorId, integrationId, otherVendorId, textVersion }`, plus `supersedesVersion` when it replaces an acceptance older than the material version (AECI-1641). In the batch of the first post that carries it (§15.17) |
| `thread.closed` | `claim_thread` | `{ closedAt, closedReason }` |
| `thread.retention_deleted` | `claim_thread` | `{ count, threadIds }`. One summary row per page of the 2-year sweep (§15.10) |

**No audit row carries message text.** Ruled 2026-10-29, replacing the earlier ruling that put the
body in the database row. Nothing prunes `audit_log`, so a body there would outlive the 2-year delete
(§15.10), and the post-commit forward would copy it into PostHog Logs under PostHog's retention. The
text lives only in `claim_thread_messages`, which the sweep deletes. The audit row keeps ids, actor,
time and length. That is the "audit record for abuse prevention" the Privacy Policy's deletion
exception describes (the Google section called it "a limited audit record" until AECI-2392). The post-commit forward (`packages/shared/src/audit-log.ts`) sends action, entity type
and ids only, following `ANALYTICS.md` §2, "Record identifiers and shapes. Never contents".

### 15.8 Notifications

Four registry entries in `apps/api/src/lib/notifications/registry.ts`. `docs/NOTIFICATIONS.md` is
regenerated from it in the same PR.

| Entry | Channel | To | Rule |
|---|---|---|---|
| `portal-thread-message` | portal | Every seat of the other company | One row per message, written in the post's batch, like `portal-contest-submitted`. It links the thread's page by id (AECI-1551). The Messages list shows only the newest row per thread, so a busy thread cannot push other notices past the 50-row cap. The ledger keeps every row |
| `attestation-digest` (extended) | email + portal | Every seat with an unread thread | One line, "{N} discussions have new messages", in the existing once-per-seat-per-day digest (§7.1). Same `envRule`, same `nudge-mute` opt-out |
| `thread-help-requested` | email | The support inbox | One per thread, on the ask |
| `portal-thread-closed` | portal | Every seat of both companies | One row per company per close, written in the close's batch, for every close reason. It links the thread's page by id (AECI-1548) |

No message is emailed on its own. Ruled 2026-10-29: a portal notice plus a digest line. The digest line counts open threads that still have their claim (AECI-1542) only. A closed thread takes no reply, and its close is announced on its own by `portal-thread-closed` (§7.2).

**The close notice (AECI-1548).** Ruled 2026-10-30 (Chris): vendors keep read access to a thread
whose row was deleted. Every vendor read before it found a thread by `claim_id`, which the detach
nulls, so the notice is the way back. It is written for **every** close reason, not only
`claim_removed` and `not_attestable`. A `retired` or `withdrawn` thread still sits on the
integration page, but its row can be deleted later, and that detach writes no new close. Without
the notice from the first close, the vendor would then have no path to the thread. Both companies
get it, the one whose action closed the thread included, for the same reason. As built: each
row is an `INSERT … SELECT … FROM claim_threads` through `threadClosedNoticeStatements`
(`lib/claim-thread-lifecycle.ts`), so the recipients are the stamped pair and the names are read at
commit time. It sits in the close's batch beside the `thread.closed` row: after the close in the
abort form, before the guarded UPDATE with the same open-thread guard in the `'skip'` form, and
after the detach on a promote claim delete. `retract-product.ts` writes the raw-SQL twin. The
metadata is `{ kind: 'thread_closed', notificationId, vendorId, otherVendorId, otherVendorName,
threadId, claimId, closedReason, dataObject }`, never message text. The feed maps it to
`kind: 'thread_closed'` (`API_CONTRACTS.md` §6.14). The notice is not forwarded post-commit: the
close's `thread.closed` row already is. The feed's 90-day window bounds that path. Past it, the
Conversations list (§15.11, AECI-1551) lists every thread the company is on, detached ones
included.

"Unread" needs a read marker. The schema PR adds `claim_thread_reads (thread_id, profile_id,
read_at)`, written when a seat opens the thread. It is a derived service write, exempt from audit
under ADR 0022 like `user_activity_daily`. The schema PR records the exemption in ADR 0022 and
in the `AGENTS.md` exempt list. `AGENTS.md` sits within a few bytes of its 30,000-byte gate, so that
PR trims a line elsewhere to make room.

### 15.9 Live updates

The other company sees a new message through the freshness cursor (`STAGE_2_REALTIME_SPEC.md` §2). Add a
`threads` scope: a schema key in `VendorRevisionsSchema`, an entry in `SCOPE_INDEX`
(`packages/shared/src/api/vendor-updates.ts`), and one SELECT of
`max(coalesce(deleted_at, created_at))` over the caller's threads in the `routes/vendor-updates.ts`
batch. The web side mirrors AECI-1176's `reviews` scope in `vendor-portal-store.ts` and
`vendor-live-sync.ts`. `STAGE_2_REALTIME_SPEC.md` gains the scope row.

As built (AECI-1538): "the caller's threads" is `vendor_a_id` or `vendor_b_id` equal to the session
vendor. The same statement also takes `max(closed_at)` and `max(help_requested_at)` over those
threads, so a close and a help request move the cursor too. Neither writes a message. The store
gains a `threadsRevision` tick for the thread view (AECI-1539) to re-read on.

### 15.10 Lifecycle

**A thread closes read-only and never reopens.** Messages are kept. Ruled 2026-10-29, the contest
rule (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.6).

| Event | Effect |
|---|---|
| The integration is retired, by the owner or by AECi (§4.6) | Every open thread on it closes `retired` in the retire batch, beside the contest close in `buildRetireBatch` (`routes/integration-retire-write.ts`). A restore reopens none |
| A vendor-added row is withdrawn: the adder no longer says Yes (AECI-1315) | The thread closes `withdrawn` in the batch that writes the adder's change. It does not reopen if the adder says Yes again |
| The claim is deleted (promote's reconcile, the connector-catalog delete, a stale-twin delete, `retract-product.ts`, `ops:prune-integrations`, the retraction consumer, a vendor deleting a row it added, AECI-1245) | The thread closes `claim_removed` in the same batch. `claim_id` goes null. AECi and both vendors keep read access through `vendor_a_id` / `vendor_b_id`, the vendors by thread id from the close notice (AECI-1548) |
| A promote cross-table move | Claims keep their id and are re-homed (`REVIEW_APP_PROMOTE_API.md` §3.4a), so the thread follows with nothing to re-anchor. If the move makes the edge connector-powered, the thread closes `not_attestable`, as AECI-1110 withdraws a `mechanism_kind` contest |
| A promote makes an `integrations` row connector-powered in place: an iPaaS or integrator `mechanism_kind`, or a self-referential `powered_by_product_id` (AECI-1541) | The thread closes `not_attestable` in the promote's batch, as on a move. The row and its claims stay where they are |
| An AECi accept of a `mechanism_kind` contest sets `iPaaS` or `integrator` on a claimed `integrations` row (AECI-1661) | The thread closes `not_attestable` in the accept's batch, as in place. The row and its claims stay where they are |
| Anyone other than the adder of a vendor-added row clears its answer | Nothing. Clear is a change of position on a live row, not a withdrawal of the row. The adder's own clear is a withdrawal (row above, AECI-1315) |

Promote never deletes a thread, and never infers anything about one from absence (ADR 0030). It
closes one only as a consequence of a claim delete, a move, or a connector-powered flip it was
told to make (AECI-1541). The other write that flips a row is the AECi contest accept (AECI-1661).

As built (AECI-1536). Every close is a guarded `UPDATE … WHERE closed_at IS NULL`, so a closed
thread never changes reason, plus one `thread.closed` row with after-state
`{ closedAt, closedReason }` and `metadata.claimId`. The helpers are in
`lib/claim-thread-lifecycle.ts`.

- **Retire.** `buildRetireBatch` and `buildPairRetireBatch` close the open threads the route read
  (`openThreadsOnAnchor`), each with a `changes() = 0` sentinel, then
  `noOpenThreadsOnAnchorSentinel`. Both raise the retire's race token, so a thread opened or
  closed in between answers `409 INTEGRATION_CHANGED_WHILE_SAVING`, as a contest race does. The
  owner retire and the AECi retire share the batch.
- **Withdrawn.** The adder's `PUT …/attestation` with `asserted: false`, and its
  `DELETE …/attestation`, close the claim's open thread in the same batch. "The adder" is the
  vendor in `claims.created_by_vendor_id` on a vendor-origin claim. A clear by the adder counts
  as a withdrawal, as AECI-1315 defines it (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.17.4). Ruled
  2026-10-29. The close's audit row is an
  `INSERT … SELECT` that lands only while the thread is still open, so a race never fails the
  vendor's answer. A thread opened between the read and the batch stays open. The answer's
  post-commit forward re-reads the close's audit id and forwards it only if the row landed
  (`landedAuditEntries`, `lib/audit.ts`, AECI-1544).
- **Move.** On a promote move from `integrations` into `connector_evidenced_pairs`, the open
  threads on the edge's claims close `not_attestable`. A race rolls the promote back with
  `THREAD_CHANGED_DURING_PROMOTE` (409). The no-open-thread sentinel is planned on every such
  move, one that read no open thread included (AECI-1544), so a first post that lands in
  between cannot leave an open thread on the moved row. In the other order, a move that
  commits after a post read the row and before its batch, the post's row guard answers the
  claim `404` (§15.6). The contest move does the same with
  its no-contest-left sentinel.
- **In place (AECI-1541).** A promote UPDATE can make an ordinary `integrations` row
  connector-powered without a move. It sets an `iPaaS` or `integrator` `mechanism_kind`, or a
  `powered_by_product_id` that is one of the endpoints, so the edge stays in `integrations`.
  The thread routes refuse every write on such an edge (§15.2), so its open threads close
  `not_attestable` in the same batch, after the row UPDATE. The closes, sentinels and
  `THREAD_CHANGED_DURING_PROMOTE` race are the move's (`planThreadMoveCloses` with
  `cause: 'became_connector_powered'`). The `thread.closed` row carries
  `metadata.cause = 'became_connector_powered'` in place of the move's anchors. A flip is
  judged on the values the UPDATE stores: an omitted or unresolvable key keeps the stored
  value, so absence never closes a thread (ADR 0030). A row that was connector-powered
  before the push is not a flip and closes nothing.
- **Contest accept (AECI-1661).** The AECi accept of a `mechanism_kind` contest proposing
  `iPaaS` or `integrator` writes the column on a claimed row (`planAcceptWrites`,
  `routes/admin-contests.ts`). Its batch closes the row's open threads `not_attestable` with the
  same helper, closes and sentinels as in place, planned even when no thread is open. The
  `thread.closed` rows and both close notices name the deciding admin, not `system`. They carry
  the owner's audit stamp, as the decision row does (AECI-1192), where promote's rows carry none.
  A thread opened or closed between the read and the batch rolls the accept back with
  `409 CONTEST_INTEGRATION_CHANGED` and a thread-specific message. A lock refusal is named
  first. The race aborts rather than skips, so a just-opened thread never stays open on a
  connector-powered row. The owner accept and the owner edit refuse a connector kind, so no
  other route flips a row.
- **Retention.** The sweep is a pre-step of the daily 10:00 UTC `attestation-notify` job, on its
  cron and its queue (`ATTESTATION_NOTIFY_QUEUE`). It adds no trigger and no binding. It runs
  before the digest, so the digest never counts a thread the same run deletes. The cutoff is
  2 calendar years before the run. A page is 50 threads, at most 20 pages a run. Each page is one
  batch: the DELETE, re-guarded on the age predicate, a sentinel that rolls the page back if a
  message landed in between, and the `thread.retention_deleted` row. The DELETE cascades the
  messages and read markers. Its counts ride the job's `job_runs` detail
  (`OBSERVABILITY.md`). A failed sweep is logged and never fails the digest.

**Retention: 2 years after the last message.** Ruled 2026-10-29. A thread is deleted 2 years after
its newest message, whether it is open or closed. The thread row, its messages and its read markers
go together. Retire, row removal and erasure do not shorten this. The Privacy Policy states the same
period (§15.15).

- **The delete is scheduled.** A daily cron enqueues the sweep, and a queue consumer deletes in
  bounded pages (ADR 0013).
- **It is not exempt from audit.** Scheduled `DELETE`s never are (ADR 0022). Each page writes one
  `thread.retention_deleted` summary row in its own batch. The row carries the count and the thread
  ids, never message text.
- **"Last message" counts deleted messages too.** It is `max(created_at)` over the thread's
  messages, so a soft delete does not restart the clock.

A thread whose claim is gone has no row on the integration page. The vendor reaches it from the
notification that announced its close, or from the Conversations list (§15.11). AECi reaches it in
the admin panel.

**As built (AECI-1548).** Every close writes `portal-thread-closed` to both companies in its batch
(§15.8). The notice links `/vendor/:vendorSlug/threads/:threadId`, the thread's portal page over
`GET /api/vendor/threads/:threadId` (§15.11). The page names the row from the claim's data object,
else `anchor_snapshot`. A closed thread shows the messages and the close sentence with no composer.
The read sets the seat's read marker, as the claim read does. The set-based deleters of §15.5
(promote's stale-twin DELETEs, `ops:prune-integrations`, the retraction consumer) write the same notice,
as an `INSERT … SELECT` for every thread open on the claims they delete. The retired ops scripts
refuse on a tier with threads, so no delete path closes a thread without telling both companies.

### 15.11 Portal UI

- On disagreement items and on both kinds of added-row item, the thread replaces the "Replies coming
  soon" line. It shows the messages oldest first, the warning (§15.17), a composer, and "Ask AEC
  Integrations".
- Received contests drop the line, since contests get no thread (§15.2).
- A closed thread shows its messages with no composer, and one sentence on why it closed.
- Every string uses `i18n` or `$localize`.
- The `AGENTS.md` design checklist applies to the build.

**As built (AECI-1539).** The thread is its own component, `aec-integration-row-thread`
(`apps/web/src/app/vendor/integration-detail/integration-row-thread.ts`). It sits at the end of each
added-row and disagreement item in Change requests, after the item's own actions, so the answer
buttons stay next to the row they answer. Since AECI-1546 the page reads one summary,
`GET /api/vendor/integrations/:id/threads`, and each row starts closed. A closed row shows the
heading, "{N} messages · latest {date}" or "No messages yet.", "Read-only" on a closed thread, and
a "Show the conversation" or "Write a message" button. The row reads `GET …/thread` only when the
seat opens it, so the read marker means the messages were shown. Each `threadsRevision` tick
re-reads the summary once and only the open threads. A write re-reads the summary. Before
AECI-1546 every row read its thread on render and on every tick: N requests and up to N marker
writes per tick. The thread's page by id (AECI-1548) has no summary row: its thread is
open from the start and re-reads on each tick. A re-read never touches the draft. The heading, the warning (the audience line before AECI-1616) and
the composer label name the `GET`'s `counterparty`, never the page's endpoint list, and a first post
re-reads so the name is the stamped one (AECI-1545). A row with no thread and no counterparty shows
one sentence and no composer. Messages read "{Company} · {date}",
"Message deleted" or "Former member of {Company}". The composer is a plain textarea with
`maxlength="2000"`, a "{N} of 2000 characters" count, and Send, which needs 1 to 2,000 characters
after trim. "Ask AEC Integrations" appears once a thread exists, because an ask before the first
message is a `404` (§15.6). Once `help_requested_at` is set, both companies read "AEC Integrations
was asked to look at this conversation on {date}." A seat deletes its own message behind an inline
"Yes, delete it" / "Keep it" confirmation. A closed thread, or a row on a retired integration, shows
no composer, no help ask and no delete. A closed thread adds one sentence per `closed_reason`. The
portal notification list renders `kind: 'thread_message'` as "{Company} sent a message about {data
object}". Since AECI-1548 it renders `kind: 'thread_closed'` as "Your conversation with {Company}
about {data object} closed", with one sentence per reason. The design checklist ran in its minimal
form for review: no critique or craft pass, an axe pass on the rendered surface.

**Every thread has one permanent page (AECI-1551, ruled 2026-10-30).** It is
`/vendor/:vendorSlug/threads/:threadId`, over `GET /api/vendor/threads/:threadId`. Both thread
notifications link there with "Read the conversation". A `thread_message` no longer links the
integration page.

- **Writable when the server says so.** The by-id read answers `can_write`. The server computes it
  from the checks the claim write routes run, in their order: the thread is open, its claim exists,
  `requireAttestableRow` passes (a current endpoint, then the §15.2 test), and the integration is
  live. When it is true, the page shows the composer, the delete and the help ask, and every write
  goes through the claim routes with the thread's `claim_id`. Each write re-reads by id, so
  `can_write` stays current. Otherwise the page is read-only, with the close sentence on a closed
  thread. The page reuses `aec-integration-row-thread` by `threadId`.
- **Not found.** A `404` shows "This conversation was not found", and the page title reads
  "Conversation not found". It offers no retry. Any other failure still offers "Try again".
- **The draft is keyed by claim id** in `VendorPortalStore` (`threadDraft` / `setThreadDraft`). A
  Change requests item is re-created when its row changes kind, for example when an answer of No
  turns an added row into a disagreement. The half-typed draft survives that, and a row that mounts
  with a draft opens itself. The inline thread and the thread's page share the draft. A send clears
  it.
- **Focus.** After a send, focus returns to the composer. After a delete it moves to the thread's
  heading, which carries `tabindex="-1"`. After a help ask it moves to the "AEC Integrations was
  asked" line.
- **Conversations list.** `/vendor/:vendorSlug/threads` (`sections/vendor-threads-page.ts`), linked
  from the portal nav as "Conversations", between Messages and Changes. It reads
  `GET /api/vendor/threads`: every thread the company is stamped on, open and closed, its row
  deleted or not, newest activity first. Activity is the newest of the thread's creation, its
  newest message, its help ask and its close. Each row names the other company and the data row,
  and shows the last activity, Open or Closed, the message count, and "AEC Integrations was asked
  to look" when it was. It links the thread's page. The filter chips (All, Open, Closed) and
  Previous / Next copy the Changes page (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.19), the portal's other
  paged list, so the same-behavior rule holds. The list writes no read marker and re-reads its page
  on each `threadsRevision` tick. It outlasts the 90-day notification list.

### 15.12 Admin

A read-only list of threads with a "Help requested" filter, and a read-only thread view. There is no
admin integration page to hang it on today, so AECI-1539 places it under `/admin` and adds its
section to `ADMIN_PANEL_SPEC.md`. It is a list, not a queue: nothing in it waits on AECi.

**As built (AECI-1539).** `/admin/threads` and `/admin/threads/:id`, behind
`GET /api/admin/threads` (`?help=all|requested`) and `GET /api/admin/threads/:id`
(`API_CONTRACTS.md` §6.10). The detail shows the text of soft-deleted messages, marked as deleted.
Neither read writes an audit row or a read marker. `ADMIN_PANEL_SPEC.md` §5.19 records the screen.
The vendor side gained its own list in AECI-1551, the Conversations list (§15.11). It shows only the
company's own threads, never message text, and filters by Open and Closed, not by help asked. The
admin list and detail are unchanged.

### 15.13 Out of scope

Threads on contests, attachments, edits, moderation tools, a report button, per-message email, and any
public display.

### 15.14 Build issues

All in Pilot, parented to AECI-1145, each citing `§15.x (docs/STAGE_2_ATTESTATIONS_SPEC.md)`:

| Issue | Scope | Sections |
|---|---|---|
| AECI-1534 | Schema, migration, carry-table child lists, `DATABASE_SCHEMA.md` | §15.5 |
| AECI-1535 | Routes, Zod, error codes, rate limits, audit rows | §15.6, §15.7 |
| AECI-1536 | Promote preservation, retire and move closes, erasure, the 2-year retention sweep | §15.5, §15.10 |
| AECI-1537 | Notification entries, the digest line, read markers | §15.8 |
| AECI-1538 | The `threads` cursor scope | §15.9 |
| AECI-1539 | Portal UI and the admin read. Blocked by AECI-1540 | §15.11, §15.12 |
| AECI-1540 | Legal draft edits | §15.15 |
| AECI-1544 | Race guards: first post, help ask, promote move and withdrawn close (added after the build, 2026-10-30) | §15.6, §15.10 |
| AECI-1545 | The real recipient (`counterparty`) and the author's company on delete (added after the build, 2026-10-30) | §15.6 |
| AECI-1547 | The vendor guide pages: `confirming-integration-data` and `notifications-and-messages` (`STAGE_2_PRODUCT_DOCS_SPEC.md` §4 sync rule) | §15.8, §15.11 |
| AECI-1548 | The close notice and the read-only read by thread id (ruled 2026-10-30) | §15.5, §15.8, §15.10 |
| AECI-1550 | Writes that race a claim delete, and the retraction audit key (second review, 2026-10-30) | §15.6, §15.10 |
| AECI-1551 | A thread's permanent page, draft loss, focus, preview mock (second review, 2026-10-30) | §15.11 |
| AECI-1553 | The `THREADS_ENABLED` release switch, so the feature merges to `main` dark | §15.16 |
| AECI-1616 | Counsel Q9 and Q10: the header warning, the first-use acknowledgment, the deletion-screen notice (2026-11-04) | §15.17 |
| AECI-1641 | A material acknowledgment version asks every company again (`THREAD_ACK_MATERIAL_SINCE`, migration `0128`) | §15.17 |

### 15.15 Legal prerequisites

Threads do not ship to vendors until three legal drafts cover them. AECI-1540 holds the edits. All three
drafts are version 1.1 and not in force, so the edits go in place with no version bump
(`STAGE_1_SPEC.md` §27.2).

**Status, 2026-10-29: the edits are in all three drafts and await counsel.** AECI-1540 wrote them in
place. `version`, the archives and `LEGAL_AGREEMENT_CURRENT_VERSIONS` did not change. The table below
records the gap each edit closes.

| Document | Gap |
|---|---|
| `vendor-terms.md` | "Do not submit anything confidential. The portal is for information you want published." Threads are private by design |
| `privacy-policy.md` | Private messages are not a listed category. Sharing them with the other company, and keeping the body after erasure (§15.5), are not disclosed |
| `terms-of-service.md` | Acceptable use covers reviews, requests and corrections, not messages |

The policy's retention line states the 2-year rule in §15.10. Counsel is asked whether a body may
be kept after its author's erasure. If the answer is no, §15.5
changes to blank the body in the erasure batch.

### 15.16 The release switch

Threads merge to `main` dark. The API var `THREADS_ENABLED` (`apps/api/wrangler.jsonc`) turns them
on. Only `"true"` is on. Absent, empty or any other value is off. It is `"true"` on local dev only.
Staging, demo and production are `"false"` for now (Chris, 2026-10-31). Production also waits for
the §15.15 drafts to be in force. `environments.md`
records the tiers.

- **API.** Every vendor thread route in §15.6 takes `requireThreadsEnabled()`
  (`lib/claim-threads.ts`) right after `requireVendor()`. Off, it answers `404 NOT_FOUND`, the
  catch-all's own answer, before the write limiter and the handler. Nothing is read, written,
  audited or rate-limited. The admin reads (§15.12) stay on.
- **Entry payload.** `GET /api/vendor/me` carries `threads_enabled`. The portal learns the switch
  there, never from a `404`.
- **Portal.** Off, Change requests renders no thread panel and reads no summary. Each added-row
  and disagreement item shows the pre-thread line "Replies coming soon" in the panel's place
  (§15.1), so production reads as it did before threads. Received contests show no line. The nav drops
  Conversations. The Conversations list and a thread's page show a not-found state. None of them
  calls a thread route. SSR has no var of its own.
- **Not gated.** The `threads` cursor scope (§15.9), the `thread_message` and `thread_closed`
  notifications and the digest's unread line (§15.8) read `claim_threads` and its children. With
  the switch off from the first deploy, no vendor can create a thread, so those reads find nothing.
  A tier switched off after threads exist keeps showing their notifications. Their links reach the
  not-found page.
- **Switch-on gates (AECI-1616).** No deployed tier turns the switch on until all of these hold.
  The first three are built. `environments.md` repeats the list beside the tier table.
  1. The thread header shows the counsel warning on every thread render (§15.3, §15.17).
  2. The composer is disabled behind the first-use acknowledgment, and the API refuses a first
     post without one (§15.17).
  3. The account deletion screen says what happens to sent messages before the seat confirms
     (§15.17).
  4. Production only: the three §15.15 legal drafts are in force.
- **Help center.** The vendor guide pages (AECI-1547) are worded for both states, as the §15.15
  legal drafts are. They say conversations are not open yet, and describe them for when they are.
  The help center has no switch of its own. When production turns the switch on, remove the
  "not open yet" sentences from the four pages.

### 15.17 Counsel's gates: the warning, the acknowledgment, the deletion notice (AECI-1616)

Counsel (Q9 and Q10, 2026-11-04) asked for three things before threads are switched on. The v1.1
drafts already promise two of them. `vendor-terms.md` says "Before you first message another
company, the portal asks you to acknowledge these rules." `privacy-policy.md` says "The deletion
screen tells you what is kept before you confirm." Both drafts are not in force, so no legal text
changed.

- **The warning.** §15.3. On every thread render, under the heading: "Only {Company} and AEC
  Integrations can read this conversation. It is not confidential from either of them." The
  textarea is described by it. The collapsed summary row is not a thread render and shows none.
- **The first-use acknowledgment.** One per company, per integration, per other company. Ruled
  2026-11-06 (Chris): the text names the company the messages go to, and a co-owned endpoint can
  give two rows on one integration different counterparties. One seat's acknowledgment covers
  every seat of its company.
  - **Table.** `claim_thread_acknowledgments` (`DATABASE_SCHEMA.md` §8.10, migrations `0107` and
    `0128`): `vendor_id`, `integration_id`, `other_vendor_id` and `text_version`, unique together,
    plus `profile_id` (the acknowledging seat) and `acknowledged_at`. Migration `0128` (AECI-1641)
    added `text_version` to the key, so each accepted version is its own row. The three ids carry no FK. The row
    is the record that a company accepted the rules, so it outlives a deleted integration or
    vendor, like `audit_log.vendor_id`. `profile_id` is SET NULL and is nulled explicitly by the
    `DELETE /api/account` batch, as §15.5 does for message authors.
  - **API.** `POST …/thread/messages` takes an optional `acknowledgment_version`, the
    `THREAD_ACK_TEXT_VERSION` constant (`packages/shared/src/api/vendor-threads.ts`, today `"1"`).
    With no counting row for the caller's company and the recipient (see Versions), a post without it answers
    `409 THREAD_ACK_REQUIRED` and writes nothing. A post with it inserts the row and one
    `thread.acknowledged` audit row in the post's own batch. Once the row exists the field is
    ignored. Two seats acknowledging at once meet the unique index. The post's existing second
    attempt then finds the row and posts without a new one. The check runs after the thread state,
    so a closed thread answers `THREAD_CLOSED`, never the acknowledgment.
  - **Reads.** The claim `GET` and the by-id `GET` answer `acknowledged` for the caller's company
    and the counterparty. It is `false` when there is no counterparty, and on a thread whose claim
    is gone.
  - **Portal.** Until `acknowledged` is true, the composer shows the acknowledgment text, a link to
    the Vendor Terms and an "I understand" box. The textarea and Send stay disabled until the box
    is checked. The first send carries the version. A `THREAD_ACK_REQUIRED` answer shows the box
    again.
  - **The words of version `"1"`** (legal read, 2026-11-06): "Before you write to {Company}:
    messages here are shared only with {Company} and AEC Integrations, and we may disclose them
    where the law requires. AEC Integrations can read them. They are not confidential from AEC
    Integrations or {Company}. {Company} may use them only inside its own organization and only for
    this integration. We may remove a message that breaks the rules. The Vendor Terms rules for
    private messages apply." The text points to the Vendor Terms rather than quoting the clause.
    The checkbox and the link incorporate it.
  - **Versions.** The row stores the version, not the words. `integration-row-thread.component.spec.ts`
    pins the exact words of each version, so git history and that test reconstruct what a company
    saw. Change the words only with a new `THREAD_ACK_TEXT_VERSION`. Versions are positive-integer
    strings. A new version that only clarifies changes `THREAD_ACK_TEXT_VERSION` alone, so it is
    recorded on new rows only. A version that widens or narrows the rules must ask every company
    again (legal read, 2026-11-06). It also sets `THREAD_ACK_MATERIAL_SINCE`, beside it in the same
    file, to the new version (AECI-1641). Only a row whose `text_version` is at or after
    `THREAD_ACK_MATERIAL_SINCE` counts, compared as integers. With an older row only, both reads
    answer `acknowledged: false`, the post answers `409 THREAD_ACK_REQUIRED`, and the portal shows
    the box again. The acknowledging post writes a new row and keeps the old one. Its
    `thread.acknowledged` audit row adds `supersedesVersion`, the newest older version on record.
    Either kind of bump is a text change that goes through the legal agent.
- **The deletion notice.** `/account`, in the Delete account section and in its confirmation
  dialog: "If you sent messages to another company in a private conversation, they stay with the
  conversation for 2 years after its last message, with your name removed. The text may still
  identify you." The legal read (2026-11-06) asked for the last sentence, so the notice is not
  narrower than the policy. Backups and the retention exception stay in the policy. The section links the
  Privacy Policy page, not its Retention heading. Legal pages render through the Angular
  sanitizer, which strips heading ids. Every account sees the sentence. It is conditional, so it
  is true for a reviewer with no seat (ruled 2026-11-06). `ACCOUNT_ONBOARDING_SPEC.md` §9 records
  the screen.
