# ADR 0052: A listing hide is a column and a log, and liveness includes endpoint visibility

- Status: Accepted. Built as AECI-1238 PR 1 (the whole-listing hide). Amended 2026-11-09 by AECI-1238 PR 2 (the single-value hide).
- Date: 2026-11-09
- Issue: AECI-1238. Counsel's Q20 and Q21 answers (2026-11-04, follow-up 2026-11-05) and Chris's rulings of 2026-11-09.
- Relates to: ADR 0030 (no delete inferred from absence), ADR 0035 (integration ownership and the lossless retire), ADR 0039 (field corrections), ADR 0042 (record ownership), ADR 0044 (the review mirror); `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.6, §11d.6 and §11d.7, `STAGE_1_5_SPEC.md` §13.5, `docs/runbooks/catalog.md` "Removal requests"

## Context

AECi could not take a company or a product off the public site. Every row in D1 was public. The Listing Accuracy Policy draft already promises it: "When we remove a listing, we hide it". Counsel's Q20 answer says a reversible hidden state "will normally meet the practical purpose of removal". The listing must leave the site and search, and its data must stay so a restore is exact.

Three existing tools did not fit.

1. **A delete** loses the data. It also cascades through claims and attestations, so a restore could not be exact.
2. **`promotion_status`** cannot hold a hide. Promote resets it on every push.
3. **A new status value under a CHECK** on `vendors` or `products` forces a drizzle-kit table recreate. On D1 the recreate's `DROP` fires `ON DELETE CASCADE` two levels deep (`docs/migrations.md` §0).

An integration also names two products, and a connector-powered row names a third. A pair page about a hidden product would still name the listing AECi took down.

## Decision

1. **The hide is two columns on the row.** `vendors` and `products` gain `hidden_at` and `hidden_hide_id`. Both are a plain `ADD COLUMN` with no CHECK (migration `0113_listing_hides.sql`). A partial index on `(id) WHERE hidden_at IS NOT NULL` serves the hidden set. A row is **visible** when `hidden_at IS NULL`.
2. **The history is a log table.** `listing_hides` holds one row per hide, and it is never deleted. A restore stamps `restored_by`, `restored_at` and `restore_reason` on it. The row also records `kind`, the vendor reason, the internal note, `received_at` and `source_url`. It has no FK and no CHECK, on the `field_overrides` precedent. Zod owns the vocabulary in `packages/shared/src/api/listing-hides.ts`.
3. **A company hide covers every joined product** (ruled 2026-11-09). That includes a product shared with a live company. Each product gets a child `listing_hides` row, linked by `parent_id`. A product already hidden by its own hide keeps that hide and gets no child row.
4. **A restore clears only what its hide set.** A company restore re-shows only its child products. A child still joined to another hidden company is re-homed under that company's hide, never shown. A product restore refuses with `409 LISTING_HIDDEN_WITH_VENDOR` while its active hide is a child row, or while any joined company is hidden.
5. **Liveness includes endpoint visibility.** `liveIntegrationOn` and `liveEvidencedPairOn` gain a `NOT EXISTS` clause over hidden products. For an integration it checks the source, target and connector. For a pair it checks product A, product B and the connector. Every count, id set and public read that already filtered retired rows inherits the clause at once. The raw-SQL twins in `@aeci/shared/live-integration` carry the same clause.
6. **A retire guard is not a liveness test.** A write that asks only "has this been retired?" uses `notRetiredIntegrationOn`. The portal keeps working while a listing is hidden, so the owner can still edit a row that touches a hidden product.
7. **Promote never writes `hidden_*`.** A hidden record that promote updates stays hidden. A new product joined to a hidden company is skipped at plan time.
8. **A hidden builder leaves its integration live, unnamed.** A company hide hides the company's own products, so every edge between them leaves the site. A third-party builder of an edge between two visible products is not an endpoint, so the edge stays live. Every public read then drops the builder: `built_by_vendor` is `null`, and no "Maintained by" caption names it (`visibleBuilder` in `lib/drizzle-helpers.ts`). A caption that names attesting vendors leaves out a hidden one too. The pair page renders the row as it does a row with no known builder. The Algolia integration record never carried the builder, so search needs no change.
9. **The review mirror does not carry the hide.** `hidden_at` and `hidden_hide_id` are banned from the mirror (`review-mirror-fields.spec.ts`). A `REVIEW - ` follow-up covers showing the hide state to curators.

## Rejected

- **A delete or a soft-delete table.** It loses the claims and attestations, or moves them, so a restore is not exact.
- **A `promotion_status` value.** Promote resets it.
- **A CHECK-constrained status column.** It forces a recreate that cascades on D1.
- **Hiding a product by reading its company's column.** A shared product would need a join on every read. The cascade writes the product's own column instead, so every product read tests one column.

## Consequences

- Every public read of a company or product filters through `lib/listing-visibility.ts`. The raw-SQL twin is `packages/shared/src/listing-visibility.ts`, for the datatool, the agent and the scripts.
- The DDL-probed `liveIntegrationSqlIf` and `liveEvidencedPairSqlIf` take a third required flag, `hasHiddenColumn`. A tool that queries a tier before migration `0113` degrades the clause to always-true.
- Algolia membership is promoted **and** visible. The hide route syncs every changed record by id after commit, because the orphan sweep's 50-delete cap would refuse a bulk hide.
- A new data-quality check, `product_live_under_hidden_vendor` (severity `error`), backstops the promote race window. A second arm lists a product still hidden by a restored hide.
- A company restore re-checks its read in the batch: each re-home target's hide, its own child set, and the count of children shared with another hidden company. Two concurrent restores then cannot strand a shared product under a restored hide.
- A hidden record keeps its data in D1. Counsel's Q20 answer notes that retained data "remains discoverable", and that hiding "does not meet an order or duty requiring deletion of the underlying data". Such an order needs a separate decision.

## Amendment 2026-11-09 (AECI-1238 PR 2): the value hide is its own table

**Context.** The Listing Accuracy Policy draft promises to hide one disputed value within two business days of a public source, and to keep a record of when AECi received the request, what it verified, when it hid the value and what it decided. A whole-listing hide is too blunt for one wrong headquarters or description. ADR 0039's `field_overrides` already keys a row by entity and field, so it was the obvious host.

**Decision.**

1. **A new table, `field_hides`, not a `field_overrides` kind.** One row per hide, never deleted. A clear stamps `cleared_by`, `cleared_at`, `clear_kind` and `clear_reason`. The partial unique index `field_hides_active_key` on `(entity_type, entity_id, field) WHERE cleared_at IS NULL` allows one active hide per field. No FK and no CHECK, on the `field_overrides` precedent (migration `0114_field_hides.sql`, a plain `CREATE TABLE` and two `CREATE INDEX`).
2. **A hide is not a lock.** The field stays editable. The vendor's own save that changes the field ends the hide (`clear_kind 'vendor_edit'`) in that write's batch. An admin restore (`restored`) and an AECi correction of the field (`corrected`) end it too.
3. **Vendor-held records only**, by ADR 0039's held test. Promote writes everything else, so the fix belongs upstream.
4. **The fields are ADR 0039's lockable fields plus the company and product descriptions**, minus the four taxonomy facets and the three required integration fields. A hidden facet would still decide browse, taxonomy and search membership. A pair page cannot render without a name, a mechanism kind or a direction.
5. **The public read masks the value to `null`** and lists the field in `under_review`. Only the field name is public, never the reason, the note or the source. Search records mask it too.
6. **A hide is interim, not a finding.** The public marker says AECi is checking the detail and never implies the value is false.

**Why not a `kind` column on `field_overrides`.** Every lock reader, the lock sentinel `fieldsUnlockedSentinel` and the index `field_overrides_active_key` filter `lifted_at IS NULL` and read the row as an edit lock. A hide row there would lock the field until each one learned a `kind` filter, and a missed reader would refuse the very vendor edit that should end the hide. A field could also not carry a lock and a hide at once under the shared unique index. Adding the column to the index is a recreate on D1 (`docs/migrations.md` §0). A separate table touches no lock reader at all.

**Consequences.**

- An AECi correction of a hidden field clears the hide in its own batch, so a correction and a hide never stand on the same value.
- Every vendor writer of a hideable field ends a hide through one helper, `vendorEditHideClears` in `apps/api/src/lib/field-hides.ts`, the same writers ADR 0039's lock guards.
- A hide set between a vendor's read and its batch survives on the vendor's new value. The admin set it after the save began, and the admin list shows it.
- The clocks are computed, not stored: `hide_due` and `decide_due` come from `received_at` through `businessWindowEnd`. A data-quality warning, `field_hide_decision_overdue`, fires on an active hide past `decide_due` with no recorded status reply.

## Amendment 2026-12-01 (AECI-2315): the value hide covers AECi-held records, read-side

**Context.** Chris ruled on 2026-12-01 (ruling 70) that the Listing Accuracy Policy's two-day hide and five-day decision cover every listing, including the ones AECi maintains. Decision 3 above limited the value hide to vendor-held records, because promote writes everything else. AECi's own text has no Section 230 shield (counsel Q20, Q21), so the clock matters most there. The brief for AECI-2315 preferred masking on the public read to any change inside the promote ingest.

**Decision.**

1. **Decision 3 is reversed.** A hide works on any company, product, integration or evidenced pair. An AECi-held hide has `vendor_id` NULL, and no vendor is told. `FIELD_HIDE_NOT_VENDOR_HELD` is removed.
2. **The hide stores a snapshot of its value.** A new nullable column, `field_hides.hidden_value`, holds `json_quote()` of the live value. It is written in SQL from the record in the hide's own INSERT, so it matches the live value byte for byte.
3. **Every reader masks only while the live value equals the snapshot.** One predicate, `hideMasksSql` in `apps/api/src/lib/field-hides.ts`, serves the public reads, the Algolia transforms, the vendor portal, the admin list and `field_hide_decision_overdue`. A row with no snapshot, set before this amendment, masks until it is cleared.
4. **Promote is untouched.** On an AECi-held record a promote of the same value keeps the hide, and a promote of a new value ends it on every reader. Promote's own purge and Algolia sync publish the new value. Promote never reads or writes `field_hides`, and the ledger, the ordering and the absence rule are unchanged.
5. **A hide ended by a new value stays uncleared, and the request stays open.** A new value is not a recorded decision, and the policy promises one. The admin list marks the row "Ended: the value changed" and keeps its decide-by clock. The overdue check keeps listing it. **Record the decision**, the restore route on such a row, closes it as `corrected` with the admin's note and `metadata.cause = 'value_changed'`. A new hide on the field also clears it in its own batch, the same way.
6. **Both integration tables are one id space for a hide.** A promote's cross-table move keeps the row's id and changes its table, so every integration-like read and clear matches either entity type. The two tables name every hideable column alike.
7. **Claim and return.** A vendor that claims a hidden record inherits the hide with no notice and no reason, and its own changing save ends it. A held record returned to AECi keeps its hide, and promote's next new value ends it.

**Rejected.**

- **Clearing the hide inside the promote batch.** It changes the ingest step, which the brief ruled out, and it needs a before-read of every hidden column inside promote.
- **A nightly sweep that clears hides whose value changed.** Chris chose the read-side state alone on 2026-12-01. A sweep would also record a decision nobody made: the admin records it instead.

**Consequences.**

- An integration's `pricing_url` is never written by promote, so on an AECi-held row only a restore ends a hide on it.
- A product with no company has no admin page to hide from. The runbook says to hide the whole listing instead.
- Migration 0141 is one plain `ADD COLUMN`.

## Note 2026-12-07 (AECI-2395): the endpoint probe reads the partial index by name

Decision 5's `NOT EXISTS` read `products` through its primary key, three seeks per edge. D1 counts each seek as a row read, so every live read paid about six rows per edge. Chris ruled on 2026-12-07 to make the probe use the partial index from decision 1, not to store a flag on the edge tables.

The probe now reads `FROM products lh_hp INDEXED BY products_hidden_idx`. The alias rule is unchanged. The answer is unchanged: a parity test compares every live and not-live form with and without the hint. On a production-sized local catalog the live integration count fell from 13,670 rows read to 8,933.

The cost is a hard dependency on the index name and its predicate. A statement that names a missing index fails to prepare. Migration `0113` adds the index in the same file as `hidden_at`, so the column probe in the DDL-probed tools also proves the index. `listing-visibility-index.spec.ts` pins the name, the column and the predicate. The rule is rule 4 in the header of `packages/shared/src/listing-visibility.ts`. Migration `0143` keeps its original text, because an applied migration is never edited.
