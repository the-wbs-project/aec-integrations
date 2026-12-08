# ADR 0062: A claim offer can approve a claim on submit

- Status: **Accepted.** Built.
- Date: 2026-12-07
- Issue: AECI-2428
- Rulings: Chris, 2026-12-07 (the Vendor Terms 1.4 and Privacy Policy 1.1 drafts are edited in place, because no acceptance of 1.4 exists)
- Relates to: ADR 0043 (the emailed confirm link), ADR 0061 (the seat-grant sign-in check), ADR 0022 (the audit invariant); `docs/STAGE_2_VENDOR_PORTAL_SPEC.md` §3, `docs/VENDOR_SIGNUP_PROCESS.md` §3, `docs/ADMIN_PANEL_SPEC.md` §5.7, `docs/API_CONTRACTS.md` §6.16, `docs/DATABASE_SCHEMA.md` §8.1d, `docs/runbooks/claim-offers.md`

## Context

We invite vendors to claim their company by email. Few of them answer. The path from the invitation to a seat is long. The vendor opens the email, finds the company page, opens the claim form and fills it in. They then wait for the confirm email, click it, press "Confirm and send" and wait for AECi to approve. That is about seven steps and two emails. Most of the loss is before the form is sent.

We already know who we invited. When an admin has checked the address and the company, the review that follows adds a wait and no information.

## Decision

1. **A claim offer is a link for one address at one vendor.** An admin makes it on `/admin/vendors/:id`, in the "Claim offers" section of the Vendor tab. It has a mode, an optional label of at most 40 characters, and a 30-day life (`CLAIM_OFFER_DAYS`). There is one live offer per address per vendor. A second one is `409 CLAIM_OFFER_EXISTS`.
2. **Two modes.** `approve` approves the claim when it is sent. `queue` skips only the confirm email and leaves the claim in AECi's queue.
3. **The offer is used only by a claim sent signed in as the offered address.** The page behind the link (`/claims/offer`) asks the visitor to sign in as that address. Signed in as another address, the visitor can sign out or make a normal claim. A claim whose session email equals the offer's, for the offer's vendor, while the offer is live, takes the signed-in path of `POST /api/requests/claim`. No confirm email is sent, and `vendor_requests.claim_offer_id` is set. Any other claim is a normal claim and the offer is untouched.
4. **Every normal check still runs.** The AECI-1420 account check still auto-rejects a staff address or an address that holds a seat at another company. A company that already has an owner seat still routes the claim to its owners. In both cases an `approve` offer does not approve.
5. **Approval is a second batch.** The claim commits first, with `claim_offer.claimed` and the guarded offer update in the same batch. Then `approveClaim` (exported from `routes/admin-claims.ts`) runs in a second batch. Its actor is the admin who made the offer, with `actorType` `system`, and its sign-in check path is `claim_offer` (ADR 0061). It is the code an admin's Approve runs, so nothing is skipped.
6. **A failed approval falls back to the queue.** The claim stays open. The claimant gets the ordinary receipt email, and the §6.7 reconciliation sweep files the Linear issue the submit held back. The response says `approved: false`. When the approval works, no Linear issue and no receipt are sent, and the response says `approved: true`. The page then sends the claimant to `/vendor/:slug`.
7. **A replay fails.** The offer's guarded update rides the claim batch. A second submit, or a cancel that commits first, aborts the batch and the claim is not written. The answer is `409 INVALID_STATE_TRANSITION`.
8. **Refuse early, not late.** The create refuses a staff address or an address that holds a seat at another vendor (`409 GRANT_CONFLICT`, `details.reason`). A vendor with a parent company or a subsidiary needs the admin to tick that they checked who owns it (`parent_ack`, else `422 CLAIM_OFFER_PARENT_UNACKNOWLEDGED`).
9. **The link is shown once.** Only the token's SHA-256 is stored, as with the confirm link. A lost link is cancelled and made again. The audit rows and the public answers never carry the address, the token or its hash.
10. **A mail scanner cannot use an offer.** Opening the page stamps `opened_at` and nothing else. The browser calls `POST /api/claim-offers/peek` after render, and `POST /api/claim-offers/start` only on the button. `opened_at` is never read as interest. The page is never cacheable, is `noindex`, and removes the token from the address bar after render. The PostHog URL sanitizer also strips a token nested in a `return` or `next` parameter.
11. **The state is derived, not stored.** `claimOfferState` reads the stamps: cancelled, claimed, expired, then the furthest of signed in, started and opened. The admin list reads counts per label, which is the measure of two invitation wordings.
12. **Retention.** An offer that led to no claim is deleted 400 days after it expired or was cancelled, by the daily request-confirmation-expiry job (cap 500, one `claim_offer.pruned` audit row, job detail `offersPruned`). A claimed offer stays with its claim. Account erasure deletes offers by email.

## Consequences

- An invited vendor goes from about seven steps and two emails to a link, a sign-in and one form.
- A `claim_offers` row is a durable promise that an address may skip review. The create route is the only gate, so an `approve` offer to a wrong address is a wrong approval. The admin form checks the address first, and the runbook says to check the company.
- The offer makes the Vendor Terms "Who may claim" sentence true only for an invited claimant. Vendor Terms 1.4 and Privacy Policy 1.1 carry the text, edited in place with Chris's ruling (`apps/web/src/content/legal/README.md`).
- The funnel stamps `opened_at`, `started_at` and `signed_in_at` write no audit row. They are telemetry and join ADR 0022's exemption list. Create, cancel, claim and prune are domain state and audit.
- An approval after the claim commit can fail. The fallback is the queue, so a failure costs the claimant a wait, not the claim.
- A vendor that gains an owner seat after the offer was made turns an `approve` offer into a request to the owners. The admin list shows `has_owner` to say so.
- No FK and no CHECK on the new table and column. `vendor_requests` has FK children, so either would recreate it (`docs/migrations.md` §0).

## Alternatives rejected

- **Approve on the click of the link alone.** A mail scanner opens links and the address is not proven. The sign-in is the proof.
- **Skip the check rules for an offer.** The seat is the most valuable thing an account can hold. The AECI-1420 and AECI-2405 checks run for an offer as for any claim.
- **Store the link.** A database read would then be a set of working claim links.

## Amendment 2026-12-07 (AECI-2428): who may be emailed, opt-outs, erase

The legal agent's ruling and Chris's three rules the same day added these decisions (`docs/LEGAL_COUNSEL_RECORD.md` ruling 92).

1. **Every offer records its basis.** `claim_offers.basis` is required: `us`, `group_b` or `contacted` (Zod only, no CHECK). The form asks "Why may we email this address?" and has no default. No choice, no link. The audit row carries the basis. The rules for each basis, and the country table, are in `docs/runbooks/claim-offers.md`. The table is operator policy and the code does not read a country.
2. **The create refuses an opted-out address.** `findEmailOptOuts` (`apps/api/src/lib/email-opt-outs.ts`) reads four stores: `email_opt_outs`, `mailing_list.unsubscribed_at`, the account's `notification_preferences.marketing_muted_at` and `notification_delivery_events` with `event_type = 'complained'`. Any hit is `409 CLAIM_OFFER_OPTED_OUT` with `details.sources`. A sentinel in the create batch aborts when an `email_opt_outs` row appeared after the check.
3. **One override.** Basis `contacted` with a non-empty `opt_out_override_note` makes the offer anyway. The note is stored on the offer. The audit metadata says `opt_out_override: true` and never holds the note.
4. **A reply opt-out is recorded where the check reads it.** A new table, `email_opt_outs` (`DATABASE_SCHEMA.md` §8.1e), holds the address, a required note and the offer it answered. "They replied no" on an offer row calls `POST /api/admin/email-opt-outs`, which records it and cancels the live offer in one batch. It has no FK and no CHECK, as `claim_offers` has none.
5. **The opt-out is kept until the person asks us to delete it.** Account erasure does not delete it, because deleting it would let us email the person again. This is the one place where erasure leaves an address behind, and the Privacy Policy says so (two sentences the legal agent has not yet seen).
6. **An operator can erase for a person with no account.** `POST /api/admin/claim-offers/erase` deletes the offers for an address at every vendor and its opt-out row, with one `claim_offer.erased` audit row of counts and no address. This makes the Retention sentence "If you have no account, email us and we delete it" true.
7. **The request log scrubber strips a token inside `return` or `next`.** `stripSecretQueryParams` (`packages/shared/src/api/page-view-raw.ts`) now removes secret parameters inside a same-site path value, so the claim token no longer survives in `/auth/login?return=/claims/offer?token=…`. The Privacy Policy says that log holds addresses with sign-in and one-time-link tokens removed.

Consequences: two more admin write routes join the forty-fourth §2 family (sixty-nine in all). The email opt-out is audited domain state (`email_opt_out.created`, entity type `email_opt_out`). Alternatives rejected: a CHECK or FK on the new columns (the recreate hazard above), and reading a country in code (no verified list exists).
