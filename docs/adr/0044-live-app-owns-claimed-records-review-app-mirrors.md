# ADR 0044: The live app owns claimed records, and the review app mirrors them

- Status: Accepted
- Date: 2026-10-22
- Issue: AECI-1413 (epic). Contract: AECI-1452. Producer and builder: AECI-1454. Drift check and
  production enable: AECI-1413 sub-issue 4. Receiver: the review repo's `REVIEW - Ownership
  receiver v2` issue.
- Rulings: Chris, 2026-10-22, on AECI-1413 (four, listed under Decision)
- Extends: ADR 0042 (record ownership and its 2026-10-20 amendment, the ownership record)
- Relates to: ADR 0021 (async promote), ADR 0030 (promote never infers a delete), ADR 0035
  (integrations are vendor-owned), `docs/REVIEW_APP_PROMOTE_API.md` §4a and §4d

## Context

ADR 0042 made ownership stored. Once a company is claimed (`vendors.owned_at` set), its vendor
row, its products and every integration touching them are edited only in the live app. Promote
refuses them.

So the review app's copy of a claimed company goes stale from the day of the claim. That copy
is still read. The review app, its MCP and the catalog agents use it to judge other products
and to plan new research. Two kinds of product are missing from it entirely: a product a
vendor created in the portal (AECI-1424 ruling, 2026-10-20) and a product a proposal accept
created (AECI-1417).

AECI-1418 already sends the review app each owned vendor's ownership record, ids and owners
only, through a queue, a consumer that reads D1 at delivery, and an idempotent `PUT` per
vendor (`REVIEW_APP_PROMOTE_API.md` §4d). The review receiver (AECI-1412) is live on
production.

## Decision

**The live app is the source of truth for every vendor-owned record. The review app holds a
read-only mirror of it.** The direction of flow follows ownership:

| Ownership state | Who edits | Flow |
|---|---|---|
| Unowned (`owned_at` null) | The review app's curators | Review → live, by promote. Unchanged. |
| Owned | The vendor in the portal, or an AECi admin in the live app | Live → review, by the mirror. Promote refuses the record (§4a). |
| Returned ("Return records to AECi") | The review app again | The last mirrored values are the review app's starting point. Promote writes it again. |

The rulings of 2026-10-22:

1. **Pointer message, record read at delivery.** The queue message stays
   `{ vendorId, reason, enqueuedAt }`. It never carries the record. `version` is the epoch
   milliseconds of the D1 read.
2. **Extend the existing `/vendors/{id}` record to `schemaVersion: 2`.** Same queue, consumer,
   ledger and secrets. No second pipeline.
3. **Drift reads the review app through one new batched read**, `GET {base}/vendors?ids=…`,
   at most 100 ids, answering each vendor's `version` and `recordHash`.
4. **Attestations ride inside each integration**, keyed by the natural key
   `{ dataObject, direction, source }`, because their ids are not stable.

### Pointer plus read

Every send is the vendor's whole current state, read when the consumer runs. A replay, a retry
or an out-of-order delivery all converge, because the receiver keeps the highest `version` and
replaces what it holds. A message enqueued before a later edit still sends the later edit. A
lost message is repaired by the next edit or by `ops:backfill-ownership-sync`. A message that
carried the record would need ordered, exactly-once delivery to stay correct, which Queues
does not give.

### What v2 carries

v2 adds `vendor` content, product `content` for each owned product, integration `content` and
`claims[]` for each owned integration, and `recordHash`. Field names are the promote wire names,
so the review app reverses its own promote mapping. Fields promote never carries are listed as
live-only, each with a reason, in `apps/api/src/lib/review-mirror-fields.ts`. That module is
the one map from live columns to wire fields, and its parity spec fails when a vendor-editable
field has no mirror decision. Derived and aggregate columns, timestamps and the review app's
own curation columns are left out. The contract is `packages/shared/src/api/review-app-ownership.ts`
and `REVIEW_APP_PROMOTE_API.md` §4d.

v1 told the receiver to ignore an id it never stored. v2 reverses that: the receiver creates a
read-only mirror row. That is how vendor-created and proposal-accepted products reach the
review side. A mirror write never starts a promote.

### Hash drift, not `updated_at`

The drift check, `review_mirror_drift`, compares a SHA-256 of each owned vendor's v2 content
with the hash the review app last stored. The issue text asked for a comparison of `updated_at`
with the record version. That was not used. `updated_at` moves on writes the mirror does not
carry, such as a `verified` flip by a subscription writer or a review-count recompute. Those would
read as drift and page every day. A content hash moves only when a mirrored field moves.

The hash is over canonical JSON: keys in UTF-16 code-unit order at every depth, set-like arrays
sorted by id or natural key, and `version`, `asOf` and `reason` excluded. Binary order, not the
`compareText` collator, because every sorted value is a key, an id or a slug, and a collator
would tie the hash to the runtime's ICU data.

### The `REVIEW_APP_MIRROR_SCHEMA` flag

The producer sends v2 only where the per-env wrangler var `REVIEW_APP_MIRROR_SCHEMA` is `"2"`.
It is `"1"` on every tier by default. The live receiver answers `400` to a shape it does not
parse, and the live app classifies `400` as permanent. So a v2 send before the review receiver
accepts v2 would drop every message silently. The flag lets the producer merge to `main` and
stay promotable, and production flips only after the receiver ships, followed by a backfill.
The new `vendor_edit` and `admin_edit` reasons are sent only under `"2"` for the same reason.

**Status 2026-10-27 (AECI-1455):** production flipped to `"2"` once the review receiver v2
(AECI-1453, AECI-1491) was live there. The v2 backfill follows the deploy. Staging, demo and local
stay `"1"`.

## Alternatives declined

- **Merge the two apps, so there is one copy.** Declined. The review app is a curation tool
  with its own store (ADR 0029), its own deploy and its own agents. The live app is the
  production site with its own authorization model. Merging them would put curation research
  inside the production trust boundary and couple two deploy cadences, to fix a staleness that
  a one-way mirror fixes.
- **Send the record in the queue message.** Declined by ruling 1, for the convergence reason
  above.
- **A second endpoint and queue for content.** Declined by ruling 2. The ownership record
  already reaches every owned vendor with versioning, retries and a ledger.
- **Let the review app write back through promote.** Declined. ADR 0042 makes the live app the
  only editor of an owned record. Two editors would need merge rules nobody has asked for.

## Consequences

- The review app's copy of an owned company is current within one queue delivery of each
  edit, and complete after the v2 backfill.
- Every live write path that changes a mirrored field must enqueue a sync. One hook in
  `afterVendorWrite` covers the vendor portal. Admin paths that bypass it call the dispatcher
  themselves (AECI-1454).
- A new vendor-editable field cannot ship without a mirror decision: the parity spec fails.
- The review receiver must accept both schema versions and must never promote from a mirror
  write.

## Revisit

When a second consumer needs the live content, or when the review app needs field-level
history rather than the latest state.

## Amendments

**Amendment 2026-10-27 (AECI-1488):** A matching hash no longer proves the mirror is whole.
The review receiver can accept a record and still not apply every part of it, for example a
product it cannot bind. Each entry on the versions read may now carry `skipped`, the count of
parts the receiver accepted without applying. It is optional, and absent reads as 0, so a
receiver that predates it keeps working. A matching hash with `skipped > 0` is a new drift
outcome, `partial`, and it counts like missing, no v2 record, hash differs and `build_failed`.
Which parts were skipped lives on the review side (AECI-1490). The causes are not fixed here.

**Amendment 2026-10-27 (AECI-1489):** Every v2 product entry carries `fromProposalRef`: the
`ref` of the accepted product proposal that created the product, else `null`. It is on every
entry, owned or not, and in every vendor's record that lists the product. Only the proposer's
record lists the proposal in `proposals[]`, so without it a co-owner's record could reach the
receiver first and create a second row for a product the receiver already holds as `p:rec…`.
The receiver binds an unknown product id to the held row its `fromProposalRef` names, and a
later `proposals[]` bind for the same pair is a no-op. The builder reads it with one batched
read of `product_proposals`. It is inside `recordHash`, and the canonical JSON needed no
change. It is not in the field map, which covers content only. The review receiver must
accept it before any tier sends v2 (AECI-1491).

**Amendment 2026-11-24 (AECI-2047):** The v2 record gains an optional `deliveredPairs[]`. A
Sync Service owns the pairs it delivers (`built_by_vendor_id`), but `integrations[]` lists only
pairs where the vendor's product is an endpoint, so an owner's edits to its own delivered pairs
never reached the review side. Each entry has the v2 integration shape on
`connector_evidenced_pairs`. Its `owner` is the per-row hold (claimed or vendor-created, the
promote fence of `REVIEW_APP_PROMOTE_API.md` §4b), and content and claims ride exactly when it is
`vendor`. The key is additive and is left out when the list is empty, so no existing meaning
changes and the hash of every vendor without delivered pairs is unchanged. An edit to a pair
re-sends its owned builder's record too. The review receiver must accept and ignore the key until
it mirrors it (§4d rule 9, a `REVIEW - ` issue), and production needs a backfill of the affected
vendors after the deploy.

**Amendment 2026-11-24 (AECI-2039 follow-up):** An owned v2 integration entry, in either list,
gains an optional `ownerFlows`. Since AECI-2039 the owner of a claimed Sync Service pair adds,
confirms and removes its data flows, and the answers live in `claim_owner_answers`, not in
`attestations`. The claim slots are attestation-based, so they could not carry an owner answer
or a flow the owner added. `ownerFlows` lists every claim on such a row (`dataObject`,
`direction`, `origin`) with the owner's counted answer (`yes`, `no` or `null`). It rides only on
an entry that already has `content` and whose row the owner maintains. No existing field or
claim slot changes meaning, and every other entry hashes as before. An owner flow write already
re-sends the builder's record. The receiver must accept and ignore the key until it mirrors it
(§4d rule 10), and production needs a backfill of the affected vendors after the deploy.

**Amendment 2026-11-26 (AECI-2139):** An `ownerFlows` entry gains an optional `aeciCorrected: true`
when AEC Integrations corrected that flow on a public source (`claim_aeci_corrections`,
`STAGE_2_ATTESTATIONS_SPEC.md` §14.10). No public page shows a corrected flow, whatever `answer`
says. The key is absent on every other flow, so no existing meaning changes and only the owners of
corrected flows get a new hash. A correction and its lift re-send the owner's record. The receiver
must accept and ignore the key until it mirrors it (§4d rule 10).

**Amendment 2026-12-02 (AECI-1651):** The daily drift check repairs what a re-send can fix. On
the 04:00 UTC cron it re-sends each owned vendor whose review copy holds another hash or no v2
record, as `backfill`. The check still reports that day, so a change to the record's shape
pages once instead of until an operator runs the backfill. The loop guard is the ledger: a
vendor whose current hash already shows `delivered` is not re-sent, because the receiver took
it and still holds another hash. The admin recompute only reports (ADMIN_PANEL_SPEC.md §13 D8).
The §23.1 suite stays report-only for every other check.
