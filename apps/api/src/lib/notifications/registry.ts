/**
 * The notification registry (AECI-1199): the one list of everything AECi sends.
 *
 * Every sender names an entry here. The types make that so: `sendTransactionalEmail`
 * takes a transactional email id, the cron `sendEmail` takes a digest id, every
 * `notification.sent` audit builder takes a portal (or attestation) id, and every
 * Linear write that notifies a person takes a Linear id. `registry-coverage.spec.ts`
 * scans `apps/api/src` and fails on a sender that names no entry, so a new sender
 * cannot ship without a row here.
 *
 * **Id scheme.**
 *
 *   - Email rows keep their existing `template` ids. The id is the `template:` tag on
 *     the `aeci.email.send` metric. Two triggers that send the same template from a
 *     different trigger get their own id with a suffix, for example `-resend` (an
 *     owner's re-send). The exception is a second trigger that shares the first one's
 *     dedupe key, so that at most one of the two ever sends: it keeps the same id.
 *     `claim-submitted-alert` is the one case (the submit and the reconcile sweep). The operator `COPY:` of an unsubscribable
 *     send is `<template>-operator-copy`.
 *   - Cron digests on the low-level `sendEmail` transport are `digest-<name>`.
 *   - Portal-only `notification.sent` rows are `portal-<kind>[-<event>]`.
 *   - Linear writes are `linear-<subject>-<what>`.
 *   - The Supabase sign-in email, which no app code sends, is `supabase-sign-in`.
 *
 * **What the fields describe is TODAY's behaviour.** `dedupe` and `ledger` record what
 * the code does now, including the gaps the 2026-10-01 inventory found. Change an entry
 * in the same commit that changes the behaviour it describes.
 *
 * **Monitoring alerts are not entries.** The PostHog alerts in
 * `observability/posthog/alerts.json` notify the operator about the system, not a
 * person about an event in the product, so they are listed there and not here.
 *
 * This module is pure data with no imports, so anything can depend on it.
 */

/** Where the notification lands. `email+portal` is one notification on both. Since
 *  AECI-1204 the portal row is written when a seat was emailed or every seat muted or
 *  was refused by the tier policy, so a muted seat's vendor still sees it. A failed or
 *  unconfigured send writes no row, so the next sweep retries it. */
export type NotificationChannel = 'email' | 'portal' | 'email+portal' | 'linear' | 'supabase-email';

/** `external` is a person outside AECi. `operator` is an AECi inbox or the AECi team. */
export type NotificationAudience = 'external' | 'operator';

export type NotificationTriggerKind = 'route' | 'cron' | 'sweep' | 'supabase';

/**
 * Which tiers may deliver it.
 *
 *   - `production-external`: email to an outside person sends from production only.
 *     Every other tier sends to the internal allowlist alone (AECI-1198,
 *     `delivery-policy.ts`).
 *   - `production-only`: operator email that sends from production alone, to anyone
 *     (AECI-1220). Every other tier suppresses it whatever the recipient, because its
 *     content is only true of production: real traffic, real catalog data, real
 *     vendors waiting. It replaced unsetting a recipient var per tier, once one
 *     `SUPPORT_EMAIL` named the support inbox on every tier.
 *   - `production-and-demo`: the same, but demo sends too (AECI-1220). Demo is the
 *     rehearsal tier with a promoted catalog worth checking. Staging and every other
 *     tier suppress it.
 *   - `any-tier`: no tier gate of its own. For email this is operator mail, whose
 *     recipients are internal inboxes. For a portal row or a Linear write there is no
 *     outbound message for the gate to act on.
 */
export type NotificationEnvRule =
  | 'production-external'
  | 'production-only'
  | 'production-and-demo'
  | 'any-tier';

/**
 * A durable record that proves this specific send happened, as of today. An entry lists
 * every one that applies. Every Resend email writes `notification_sends` (AECI-1202),
 * and lists it first. The others are older records the sender also keeps: the invite
 * row, the expiry fence, the attestation `notification.sent` row, the digest's
 * `job_runs` detail.
 */
export type NotificationLedger =
  | 'notification_sends'
  | 'audit_log'
  | 'fence-column'
  | 'invite-row'
  | 'job_runs'
  | 'linear-issue-id'
  | 'none';

/**
 * `nudge-mute` is the per-seat mute of the attestation digest (AECI-1204): a portal
 * toggle and a one-click footer link, stored in `notification_preferences`.
 *
 * `marketing-mute` is the per-account marketing opt-out (AECI-1305): a one-click footer
 * link and `List-Unsubscribe` header, stored in `notification_preferences` beside the
 * nudge mute with its own token. A sender that honours it also honours a
 * `mailing_list` unsubscribe of the same address.
 */
export type NotificationOptOut =
  | 'none'
  | 'mailing-list-unsubscribe'
  | 'nudge-mute'
  | 'marketing-mute';

export interface NotificationEntry {
  channel: NotificationChannel;
  audience: NotificationAudience;
  trigger: { kind: NotificationTriggerKind; ref: string };
  envRule: NotificationEnvRule;
  /** Today's mechanism that stops a repeat, in words. */
  dedupe: string;
  /** Every durable record of the send. `['none']` when there is none. */
  ledger: readonly NotificationLedger[];
  optOut: NotificationOptOut;
  /**
   * Whether an operator may pause it on one tier from `/admin/email` (AECI-1224,
   * `lib/notifications/switches.ts`). Only an entry sent through `lib/email.ts` (`email`,
   * `email+portal`) may be `true`; `registry.spec.ts` enforces it. Anything security- or
   * obligation-bearing stays `false`. The entry's `note` says why, either way.
   */
  pausable: boolean;
  /** `docs/<file>.md §<number or heading>`. `registry.spec.ts` resolves it. */
  doc: string;
  summary: string;
  note?: string;
}

/** Per-template subject, layout and copy notes. */
const CATALOGUE = 'docs/email.md §Template content notes';

export const NOTIFICATIONS = {
  // ─── Email: transactional (`sendTransactionalEmail`) ──────────────────────
  'review-submitted': {
    channel: 'email',
    audience: 'external',
    trigger: { kind: 'route', ref: 'POST /api/reviews (routes/reviews.ts)' },
    envRule: 'production-external',
    dedupe: 'None on the send. A partial-unique index blocks a duplicate review.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: CATALOGUE,
    summary: 'Tells a reviewer their review is in moderation.',
    note: 'Pausable: a courtesy receipt. No action or deadline depends on it.',
  },
  'review-submitted-alert': {
    channel: 'email',
    audience: 'operator',
    trigger: { kind: 'route', ref: 'POST /api/reviews (routes/reviews.ts)' },
    envRule: 'any-tier',
    dedupe: 'None.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: CATALOGUE,
    summary: 'Tells SUPPORT_EMAIL a review is waiting for moderation.',
    note: 'Pausable: operator alert. The review waits in /admin/reviews either way.',
  },
  'review-approved': {
    channel: 'email',
    audience: 'external',
    trigger: { kind: 'route', ref: 'PATCH /api/admin/reviews/:id (routes/admin-reviews.ts)' },
    envRule: 'production-external',
    dedupe:
      'Key review-decision:{reviewId}, shared with the other decision email: one decision email per review. A losing concurrent moderation gets 409 REVIEW_ALREADY_MODERATED and sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: CATALOGUE,
    summary: 'Tells a reviewer their review was approved.',
    note: 'Always on: a review decision to its author.',
  },
  'review-rejected': {
    channel: 'email',
    audience: 'external',
    trigger: { kind: 'route', ref: 'PATCH /api/admin/reviews/:id (routes/admin-reviews.ts)' },
    envRule: 'production-external',
    dedupe:
      'Key review-decision:{reviewId}, shared with the other decision email: one decision email per review. A losing concurrent moderation gets 409 REVIEW_ALREADY_MODERATED and sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: CATALOGUE,
    summary: "Tells a reviewer their review was not published, with the moderator's reason.",
    note: 'Always on: a review decision to its author, with the reason it was not published. Not sent when a ban rejects the review (PATCH /api/admin/reviewers/:id reject_pending, AECI-1949).',
  },
  'review-removed': {
    channel: 'email',
    audience: 'external',
    trigger: { kind: 'route', ref: 'PATCH /api/admin/reviews/:id (routes/admin-reviews.ts)' },
    envRule: 'production-external',
    dedupe:
      'Key review-removed:{reviewId}: one removal email per review. Its own key, because the approve email already holds review-decision:{reviewId}. A losing concurrent removal gets 409 REVIEW_ALREADY_MODERATED and sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: CATALOGUE,
    summary: "Tells a reviewer their published review was removed, with the moderator's reason.",
    note: 'Always on: the Review Guidelines promise the reason for a removal (AECI-2331, ruling 79). Skipped when the review has no reviewer (account deleted) or the address lookup finds none.',
  },
  'review-withdrawn': {
    channel: 'email',
    audience: 'external',
    trigger: { kind: 'route', ref: 'PATCH /api/admin/reviews/:id (routes/admin-reviews.ts)' },
    envRule: 'production-external',
    dedupe:
      'Key review-withdrawn:{reviewId}: one withdrawal email per review. A losing concurrent decision gets 409 REVIEW_ALREADY_MODERATED and sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: CATALOGUE,
    summary: 'Confirms to a reviewer that we withdrew their review at their request.',
    note: "Always on: it confirms the reviewer's own request (AECI-2339, ruling 83). It is not a removal and carries no reason; the operator's note stays internal. Skipped when the review has no reviewer (account deleted) or the address lookup finds none.",
  },
  'review-update-submitted': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/account/reviews/:reviewId/updates (routes/account-review-updates.ts)',
    },
    envRule: 'production-external',
    dedupe: 'None on the send. A partial-unique index allows one pending update per review.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: CATALOGUE,
    summary: 'Tells a reviewer their update to a published review is in moderation.',
    note: 'Pausable: a courtesy receipt, as for review-submitted.',
  },
  'review-update-submitted-alert': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'route',
      ref: 'POST /api/account/reviews/:reviewId/updates (routes/account-review-updates.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'None.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: CATALOGUE,
    summary: 'Tells SUPPORT_EMAIL an update to a published review is waiting for moderation.',
    note: 'Pausable: operator alert. The update waits in /admin/review-updates either way.',
  },
  'review-update-approved': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/review-updates/:id (routes/admin-review-updates.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'Key review-update-decision:{updateId}, shared with the other decision email: one decision email per update. A losing concurrent decision gets 409 REVIEW_UPDATE_WRONG_STATE and sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: CATALOGUE,
    summary: 'Tells a reviewer their update to a published review was approved.',
    note: 'Always on: a moderation decision to its author, as for review-approved. A later removal sends review-update-removed.',
  },
  'review-update-rejected': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/review-updates/:id (routes/admin-review-updates.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'Key review-update-decision:{updateId}, shared with the other decision email: one decision email per update. A losing concurrent decision gets 409 REVIEW_UPDATE_WRONG_STATE and sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: CATALOGUE,
    summary:
      "Tells a reviewer their update to a published review was not published, with the moderator's reason.",
    note: 'Always on: a moderation decision to its author, with the reason. A ban with reject_pending (PATCH /api/admin/reviewers/:id, AECI-1949) also sends it for each update it rejects, after commit, with the fixed BAN_REJECTION_REASON and the same key.',
  },
  'review-update-removed': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/review-updates/:id (routes/admin-review-updates.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'Key review-update-removed:{updateId}: one removal email per update. Its own key, because the approve email already holds review-update-decision:{updateId}. A losing concurrent decision gets 409 REVIEW_UPDATE_WRONG_STATE and sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: CATALOGUE,
    summary:
      "Tells a reviewer their published update to a review was removed, with the moderator's reason.",
    note: 'Always on: the Review Guidelines say "remove a published one, and we tell you why" (AECI-2331). Skipped when the review has no reviewer (account deleted) or the address lookup finds none.',
  },
  'vendor-review-published': {
    channel: 'email',
    audience: 'external',
    trigger: { kind: 'route', ref: 'PATCH /api/admin/reviews/:id (routes/admin-reviews.ts)' },
    envRule: 'production-external',
    dedupe:
      'Key vendor-review-published:{reviewId}:{profileId}, one per seat. A losing concurrent moderation gets 409 REVIEW_ALREADY_MODERATED and sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11c.12',
    summary:
      'Tells every unbanned seat of each owning vendor that a review of its product was approved.',
    note: 'Sent beside the portal-review row, on every plan. The attestation nudge mute does not cover it. Always on until ruled: it reached main after AECI-1224 set the pausable list.',
  },
  'account-deleted': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: "DELETE /api/account (routes/account.ts), and POST /api/admin/users/:id/erase (routes/admin-user-erasure.ts) when an operator erases a banned account at its owner's request",
    },
    envRule: 'production-external',
    dedupe: 'None.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: CATALOGUE,
    summary: 'Confirms to a user that their account was deleted.',
    note: 'Always on: confirms an erasure, a legal obligation. Both routes send it from runAccountErasure. The operator route reads the address from GoTrue before the erasure (AECI-2356).',
  },
  'mailing-list-welcome': {
    channel: 'email',
    audience: 'external',
    trigger: { kind: 'route', ref: 'POST /api/subscribe (routes/landing-forms.ts)' },
    envRule: 'production-external',
    dedupe:
      'Not sent to an address that is already active. Key mailing-list-welcome:{recipientHash}:{YYYY-MM} (UTC), so an unsubscribe then resubscribe welcomes once per calendar month.',
    ledger: ['notification_sends'],
    optOut: 'mailing-list-unsubscribe',
    pausable: true,
    doc: CATALOGUE,
    summary: 'Welcomes a new mailing-list subscriber.',
    note: 'The mailing_list row is a log-class record of the subscription, not of the send. Pausable: a welcome. No obligation rides on it.',
  },
  'mailing-list-welcome-operator-copy': {
    channel: 'email',
    audience: 'operator',
    trigger: { kind: 'route', ref: 'POST /api/subscribe (routes/landing-forms.ts)' },
    envRule: 'any-tier',
    dedupe: 'Sent only after mailing-list-welcome was sent, so a duplicate welcome sends no copy.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/email.md §Architecture',
    summary: 'Sends the EMAIL_BCC list a COPY: of the welcome, with an inert unsubscribe link.',
    note: 'Not counted in aeci.email.send. A failed copy only warns. Always on as an entry: the support-copy switch is its control, not a switch of its own.',
  },
  'landing-signup': {
    channel: 'email',
    audience: 'operator',
    trigger: { kind: 'route', ref: 'POST /api/subscribe (routes/landing-forms.ts)' },
    envRule: 'any-tier',
    dedupe:
      'Not sent for an address that is already active. Key landing-signup:{recipientHash}:{YYYY-MM} (UTC), keyed on the subscriber.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: CATALOGUE,
    summary: 'Tells SUPPORT_EMAIL someone joined the mailing list.',
    note: 'Pausable: operator alert. /admin/audience lists the subscriber either way.',
  },
  'landing-feedback': {
    channel: 'email',
    audience: 'operator',
    trigger: { kind: 'route', ref: 'POST /api/feedback (routes/landing-forms.ts)' },
    envRule: 'any-tier',
    dedupe: 'None. Every submit sends.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: CATALOGUE,
    summary: 'Tells SUPPORT_EMAIL someone submitted feedback.',
    note: 'The feedback row records the submission, not the send. Pausable: operator alert. /admin/audience lists the feedback either way.',
  },
  'claim-submitted-alert': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'route',
      ref: 'POST /api/requests/confirm (routes/request-confirmations.ts) or POST /api/requests/claim on the signed-in path (routes/requests.ts); and the */15 request-reconcile sweep (lib/reconciliation-sweep.ts) when its retry creates the issue',
    },
    envRule: 'any-tier',
    dedupe:
      'Claims only, not corrections. Both senders use key claim-submitted-alert:{requestId}, so at most one alert per request. A delivered or unknown submit alert holds the key and the sweep send is a duplicate. A submit alert Resend refused released it, so the sweep send goes out with the issue link.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: CATALOGUE,
    summary: 'Tells SUPPORT_EMAIL a vendor claimed a listing, after the Linear attempt.',
    note: 'LINEAR_API_KEY is set on production only. On staging and demo no issue is created, so the Linear row reads "not created, Linear is not configured on this tier" (AECI-1198). When every product of the claimed vendor is a connector, the body adds "Connector vendor: contact them directly", the same flag as the /admin/claims row (AECI-1367). When the claim was routed to the company\'s owners, the body adds "Sent to the owners at <Company>; AECi steps in on <date>" (AECI-1366). When the submit-time account check stored the claim rejected, the body adds "Rejected automatically: the address already holds a seat on <Company>", or the staff-account wording, and the Linear row says no issue is created (AECI-1420). When the claim used a claim offer, the alert waits for the approval on submit and adds a Status and a Claim offer row. An offer-approved claim also changes the subject to "Vendor claim already approved (claim offer)", leads with "ALREADY APPROVED", says no Linear issue is created and labels the button "View the approved claim". A failed approval leads with "NEEDS REVIEW" (AECI-2573). Pausable: operator alert. The claim waits in /admin/claims either way.',
  },
  'claim-confirm': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/requests/claim (routes/requests.ts) and POST /api/requests/listing (routes/listing-requests.ts), on an anonymous submit or one whose session email is not the typed address',
    },
    envRule: 'production-external',
    dedupe:
      'Key claim-confirm:{pendingId}, so one mail per submit. Plus at most 3 per address per UTC day, counted from notification_sends by recipient hash; over the bound the send is a duplicate row and nothing goes.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/VENDOR_PROGRAM_PAGE_SPEC.md §15.3',
    summary:
      'Asks the typed address to confirm a claim or listing request before it is sent, with a 7-day single-use link to /claims/confirm.',
    note: 'AECI-1435, ADR 0043. Nothing reaches AECi until the link is clicked and the page button pressed. Never blind-copied to the operator list, because the copy would be a second working link. Always on: without it no anonymous claim can be sent at all. A signed-in claimant whose verified email is the typed address skips it.',
  },
  'claim-received': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/requests/confirm (routes/request-confirmations.ts), and POST /api/requests/claim or /listing when the signed-in email is the typed address',
    },
    envRule: 'production-external',
    dedupe:
      'Key claim-received:{recipientHash}:{YYYY-MM-DD}: at most one receipt per address per UTC day, across claims and listing requests. A request has one address and sends once post-commit, so the key is also the per-request bound.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/VENDOR_PROGRAM_PAGE_SPEC.md §15.3',
    summary:
      'Tells the person who sent a claim or a typed-in listing request that we have it, what they claimed, and what happens next.',
    note: "Sent after the operator alert, in the same waitUntil, once the request is in: at confirm for an anonymous visitor (AECI-1435), at submit for a signed-in one whose verified email is the typed address. No link that grants anything: a claim's links the vendor terms they accepted and the help page. Listing variant (AECI-1705): no terms row, because a listing request accepts no terms, and it links how claiming works after we add the listing and the listing conditions. Routed variant (AECI-1368) when the company has an owner seat: their team has been asked to confirm the claimant and AECi steps in after 7 days. Always on: it is the claimant's record that they accepted the vendor terms, and the only notice that a claim or request was sent in their name. The address is typed, not verified, so the daily key bounds what a stranger can make us send to it.",
  },
  'listing-request-alert': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'route',
      ref: 'POST /api/requests/confirm (routes/request-confirmations.ts) or POST /api/requests/listing on the signed-in path (routes/listing-requests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'Key listing-request-alert:{requestId}, so at most one alert per saved request.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/VENDOR_PROGRAM_PAGE_SPEC.md §15.4',
    summary:
      'Tells SUPPORT_EMAIL a visitor asked us to add a product or company we do not list, with every field the form collects and reply-to set to them.',
    note: 'The working record since AECI-1705: there is no admin queue for listing requests, so the email carries every field and has no call to action. Not pausable for the same reason: a paused alert would leave the request with no screen to find it on. The visitor gets claim-received, bounded per address per day (AECI-1366).',
  },
  'product-request-alert': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/product-requests (routes/vendor-product-requests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'Key product-request-alert:{requestId}, so at most one alert per saved request.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §4.7.6',
    summary:
      'Tells SUPPORT_EMAIL a seated vendor asked us to add a product it integrates with, with reply-to set to the seat.',
    note: 'Pausable: an operator alert. The request waits in /admin/requests either way.',
  },
  'product-request-decided': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/product-requests/:id (routes/admin-product-requests.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'Key product-request-decided:{requestId}. A request is decided once, so one email per request. A lost concurrent decision rolls back and sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §4.7.6',
    summary:
      'Tells the seat that asked whether AECi added the product, found it already listed, or declined it with the reason.',
    note: 'Always on: a decision, like claim-rejected and the review decisions. One template with three outcome variants. Not sent when the seat is gone, and the portal row is then the record.',
  },
  // AECI-1948: the outcome of a correction, to the address typed on the form.
  'correction-decided': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/requests/:id (routes/admin-requests.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'Key correction-decided:{requestId}. A correction is decided once, so one email per request. A lost two-admin race changes no row and sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/ADMIN_PANEL_SPEC.md §5.17b',
    summary:
      'Tells the person who sent a correction that AECi resolved or rejected it, with the operator note when one was written.',
    note: 'Always on: a decision, like product-request-decided. The note is the optional note on a resolve or the reason on a reject, and the panel says it is sent. The address is typed, not verified, but only an admin decision sends, once per request. Sent after commit in waitUntil, so a failed send never undoes the decision. Reply-to is SUPPORT_EMAIL. AECI-1195 reuses the sender for its reply box under its own id.',
  },
  // AECI-1373 (E4.4): an owner seat asks AECi to take a license off its product early.
  'license-release-request-alert': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/licenses/:id/release-request (routes/vendor-license-release.ts)',
    },
    envRule: 'any-tier',
    dedupe:
      'Key license-release-request-alert:{requestId}, so at most one alert per saved request.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/ADMIN_PANEL_SPEC.md §5.17',
    summary:
      'Tells SUPPORT_EMAIL an owner seat asked to free a subscription early, with the reason and reply-to set to the seat.',
    note: 'Pausable: an operator alert. The request waits in /admin/requests either way.',
  },
  'contest-submitted-alert': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/integrations/:id/contests (routes/vendor-contests.ts); since AECI-2042 also POST /api/vendor/integrations/:id/pair-contests (routes/vendor-pair-contests.ts); since AECI-2192 also POST /api/vendor/vetoes/:id/objections (routes/vendor-sync-service-vetoes.ts); since AECI-2449 also POST /api/vendor/integrations/:id/move-requests (routes/vendor-integration-move-requests.ts)',
    },
    envRule: 'any-tier',
    dedupe:
      'None. Sent only when the contest or Sync Service pair report routes to AECi, on every objection to a removal (which always routes to AECi), and on every move request (AECI-2449, which always routes to AECi).',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.8',
    summary: 'Tells SUPPORT_EMAIL a vendor filed a contest that AECi must decide.',
    note: 'Pausable: operator alert. The contest waits in /admin/contests either way.',
  },
  'thread-help-requested': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/claims/:claimId/thread/help (routes/vendor-threads.ts)',
    },
    envRule: 'any-tier',
    dedupe:
      'claim_threads.help_requested_at: a thread asks once. Key `thread-help-requested:{threadId}`.',
    ledger: ['notification_sends', 'fence-column'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/STAGE_2_ATTESTATIONS_SPEC.md §15.8',
    summary: 'Tells SUPPORT_EMAIL a vendor asked AECi to look at a private row thread.',
    note: 'Pausable: operator alert. The thread keeps help_requested_at either way.',
  },
  'protest-submitted-alert': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/contests/:id/protest (routes/vendor-contest-protests.ts)',
    },
    envRule: 'any-tier',
    dedupe:
      'Key protest-submitted-alert:{contestId}:{protestedAt}. A replay of the same protest is a duplicate. A later protest on the same contest is a new send.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.12.10',
    summary: 'Tells SUPPORT_EMAIL a vendor filed a protest that AECi must decide.',
    note: 'Pausable: operator alert. The protest waits in /admin/contests either way.',
  },
  'contest-protest-opened': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/contests/:id/protest (routes/vendor-contest-protests.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'One per seat per protest: key contest-protest-opened:{contestId}:{protestedAt}:{profileId}.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.12.10',
    summary:
      "Tells the owner's seats a submitter asked AECi to review a contest, with the 14-day reply deadline.",
    note: 'Sent beside the portal-contest-protested row. The attestation nudge mute does not cover it: missing it costs the owner its reply. Always on: carries the 14-day reply deadline.',
  },
  'contest-submitted-owner': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/integrations/:id/contests (routes/vendor-contests.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'One per seat per contest: key contest-submitted-owner:{contestId}:{profileId}. A contest is submitted once.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.8',
    summary:
      "Tells the owner's seats a vendor contested a field on its integration, and the date after which its silence counts as a decline.",
    note: 'AECI-1942. Owner-routed submits only, sent beside the portal-contest-submitted row. The attestation nudge mute does not cover it: missing it can cost the owner the field. Always on: carries the 30-day answer date.',
  },
  'pair-report-submitted-owner': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/integrations/:id/pair-contests (routes/vendor-pair-contests.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'One per seat per report: key pair-report-submitted-owner:{reportId}:{profileId}. A report is submitted once.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11e.7',
    summary:
      "Tells the owner's seats an endpoint vendor reported a wrong data flow on its Sync Service pair, and the date after which its silence lets the vendor ask AECi to review it.",
    note: 'AECI-2229. Owner-routed data flow reports only, sent beside the portal-sync-service-pair-report row. An existence report routes to AECi and sends nothing here. The attestation nudge mute does not cover it: missing it can cost the owner the flow. Always on: carries the 30-day answer date.',
  },
  'contest-protest-reply-reminder': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'cron',
      ref: '0 12 protest reply reminder (lib/contest-protest-emails.ts runProtestReplyReminderSweep)',
    },
    envRule: 'production-external',
    dedupe:
      'One per seat per protest: key contest-protest-reply-reminder:{contestId}:{protestedAt}:{profileId}. The daily runs inside the 3-day window send it once.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.12.10',
    summary:
      "Reminds the owner's seats, 2 to 3 days before the deadline, that they have not replied to a protest.",
    note: 'Skips a protest that has a reply, is no longer open, or is past its deadline. Always on: warns of the reply deadline.',
  },
  'contest-declined-protest-window': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/contests/:id/decision (routes/vendor-contests.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'One per seat per contest: key contest-declined-protest-window:{contestId}:{profileId}. A contest is declined once.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.12.10',
    summary:
      "Tells the submitter's seats the owner declined its contest, and until when it can ask AECi to review it.",
    note: 'Owner declines only. An AECi decline cannot be protested and sends nothing. Always on: carries the 30-day protest deadline.',
  },
  'claim-approved': {
    channel: 'email',
    audience: 'external',
    trigger: { kind: 'route', ref: 'PATCH /api/admin/claims/:id (routes/admin-claims.ts)' },
    envRule: 'production-external',
    dedupe: 'Re-approving an already-seated claim is a no-op and sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §9',
    summary: 'Tells a claimant their claim was approved.',
    note: 'One variant since AECI-1367: every approval lands on Free. It names the vendor and has three blocks: sign in (the button is the sign-in page, never a one-time link; an invited claimant is told the account exists; since AECI-1437 a line says the portal is in the account menu, inside the menu at the top right on a phone, or at /vendor), what Free includes, and how Managed works (subscriptions on the billing account, one per product, put on a product later by an owner seat from Billing; no price). It ends with one link to /vendor-program, the public vendor page (AECI-1283). Always on: a claim decision, and the first the vendor hears of its seat.',
  },
  'claim-rejected': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/claims/:id (routes/admin-claims.ts), POST /api/vendor/seats/claims/:id/decline and the POST /api/vendor/seats/claims/:id/accept auto-reject (routes/vendor-seat-claims.ts), and the claim auto-reject at POST /api/requests/confirm or the signed-in POST /api/requests/claim (routes/requests.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'Status guard: open or in-review claims only. The submit-time auto-reject adds the key claim-rejected-auto:{recipientHash}:{YYYY-MM-DD}, at most one per address per UTC day, because the address is typed on an anonymous form.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §9',
    summary: 'Tells a claimant their claim was not approved, without the reviewer reason.',
    note: "Reasoned variant (AECI-1420): when the system declines a claim because the address already holds a seat on another company, at submit or on an owner's Accept, the email names that company and says to send the request from a different work address. A staff account is told it cannot hold a vendor seat. The subject is the same. A hand decision by AECi or an owner gets the plain variant, which never carries the reviewer's reason. Sent instead of claim-received at submit. Always on: a claim decision.",
  },
  'vendor-seat-invite': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/seats/invites (routes/vendor-seat-invites.ts)',
    },
    envRule: 'production-external',
    dedupe: '10 per vendor per day, plus a per-vendor burst bucket.',
    ledger: ['notification_sends', 'invite-row'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11a.5',
    summary: 'Invites a colleague, typed by a vendor owner, to take a seat.',
    note: 'Always on: an invite is the only way the colleague can take the seat.',
  },
  'vendor-seat-invite-resend': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/seats/invites/:id/resend (routes/vendor-seat-invites.ts)',
    },
    envRule: 'production-external',
    dedupe: '5-minute cooldown on last_sent_at, 4 sends per invite on send_count.',
    ledger: ['notification_sends', 'invite-row'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11a.9',
    summary: 'Re-sends a pending seat invite.',
    note: 'Same template as vendor-seat-invite. Always on: an owner asked for it again.',
  },
  'claim-owner-review': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/requests/confirm (routes/request-confirmations.ts) or the signed-in POST /api/requests/claim (routes/requests.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'One per owner seat per claim: key claim-owner-review:{requestId}:{profileId}. Per vendor per UTC day, only the first 5 routed claims send it (OWNER_REVIEW_DAILY_LIMIT, a D1 count of routed_to_owners_at); later claims still route and still list in Seats.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11a.10',
    summary:
      "Asks each unbanned owner seat of a company to accept or decline someone who claimed it, with the claimant's details and the 7-day deadline.",
    note: 'Sent only when the claimed company has an unbanned owner seat, after the claim insert commits. Addresses come from the GoTrue by-id seam (loadVendorOwnerRecipients). The claim route is anonymous, so the daily per-vendor bound caps what a stranger can make us send to a company. Always on: the owners have 7 days to decide, and pausing it would hand every claim to the fallback.',
  },
  'claim-owner-review-reminder': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'cron',
      ref: '0 14 claim owner fallback, before the fallback step (lib/claim-owner-reminder.ts runClaimOwnerReviewReminderSweep)',
    },
    envRule: 'production-external',
    dedupe:
      'One per owner seat per claim: key claim-owner-review-reminder:{requestId}:{profileId}. The daily runs inside the 2-day window send it once. Only an owner whose claim-owner-review key is held in notification_sends is reminded, so the daily bound carries over.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11a.10',
    summary:
      'Reminds each owner seat that got claim-owner-review, 2 days or less before the 7-day deadline, that no owner has decided the claim.',
    note: 'Skips a claim that is decided or already fell back to AECi. An owner the daily bound skipped, or whose first email failed, holds no key and gets no reminder. Always on: carries the 7-day deadline.',
  },
  'product-proposal-owner-review': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/promote, post-commit hook (routes/promote.ts dispatchPromoteHooks, lib/product-proposal-notify.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'One per owner seat per proposal: key product-proposal-owner-review:{proposalId}:{profileId}. A replayed promote hook finds the key and sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §6.22',
    summary:
      'Tells each unbanned owner seat of a company that owns its record that AEC Integrations proposed a new product for it, to accept or decline.',
    note: 'Sent once the promote batch that stored the proposal commits, never on the request. Addresses come from the GoTrue by-id seam (loadVendorOwnerRecipients). Pausable: no deadline rides on it, and the proposal waits on the Proposed products tab whether or not the mail goes.',
  },
  'stuck-request-alert': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'sweep',
      ref: '*/15 reconciliation sweep (lib/reconciliation-sweep.ts, lib/admin-alert.ts)',
    },
    envRule: 'any-tier',
    dedupe:
      'Stateless age bands: 60 minutes, 6 hours, then daily (lib/alert-bands.ts). Key stuck-request-alert:{requestId}:{bandIndex}, one pair per row in the digest.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/STAGE_1_PHASE_6_SPEC.md §6.4',
    summary: 'Tells SUPPORT_EMAIL which requests are stuck in the Linear pipeline.',
    note: 'LINEAR_API_KEY is set on production only, so every staging and demo request stays unlinked. The sweep skips this email there. The metric and error log still fire (AECI-1198). Pausable: operator alert. The metric and error log still fire.',
  },
  'stale-claim-ticket-alert': {
    channel: 'email',
    audience: 'operator',
    trigger: { kind: 'cron', ref: '25 */6 claim-stale-check (lib/claim-stale-check.ts)' },
    envRule: 'production-only',
    dedupe:
      'Stateless bands: 24 hours, then daily. Key stale-claim-ticket-alert:{requestId}:{bandIndex}, one pair per row in the digest.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/STAGE_1_PHASE_6_SPEC.md §6.4a',
    summary:
      'Tells SUPPORT_EMAIL which claim tickets nobody has started after 24 hours, and which were closed in Linear while the claim is still undecided.',
    note: 'Production only since AECI-1220. Staging and demo create no Linear issues, so a stale ticket there is a rehearsal row. Before AECI-1220 it went to founders@. Pausable: operator alert.',
  },
  'claim-owner-fallback-alert': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'cron',
      ref: '0 14 claim owner fallback (lib/claim-owner-fallback.ts runClaimOwnerFallback)',
    },
    envRule: 'any-tier',
    dedupe:
      'One digest per run, keyed claim-owner-fallback-alert:{sorted requestIds}, so each claim is named once. The run moves the claims out of the routed state in the same batch as their audit rows, so a second run reads nothing and sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11a.10',
    summary:
      "Tells SUPPORT_EMAIL which claims the company's owners left undecided for 7 days, now in the claim queue for AECi.",
    note: 'Sent after the batch commits, so a failed send does not put the claims back with the owners. Pausable: operator digest. The claims wait in /admin/claims either way, and claim-stale-check counts them again.',
  },
  // AECI-1587: one email per scheduled-job failure, with the reason.
  'cron-job-failed-alert': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'cron',
      ref: 'any scheduled job, from withJobRun (lib/cron-failure-alert.ts sendCronFailureAlert)',
    },
    envRule: 'production-only',
    dedupe:
      'One alert per job, UTC day and failure reason, keyed cron-job-failed-alert:{job}:{YYYY-MM-DD}:{reason hash}. A throw alerts only on the last queue attempt, so a retry that recovers sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/OBSERVABILITY.md §Alerts',
    summary: 'Tells SUPPORT_EMAIL which scheduled job failed and why.',
    note: 'Always on: it is the alert for a failed job, so pausing it would hide the failure. Sent in waitUntil, so a failed send changes nothing about the job. A send that did not go out reaches the PostHog backstop alert through aeci.cron.failure_email.',
  },
  // AECI-2405: a vendor seat refused for a sign-in we could not confirm.
  'seat-login-refused-alert': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'route',
      ref: 'POST /api/seat-invites/:token/accept, PATCH /api/admin/claims/:id approve, POST /api/admin/vendors/:id/seats and the seat-holder unban on PATCH /api/admin/reviewers/:id (assertGrantableAccount in lib/authz.ts)',
    },
    envRule: 'production-only',
    dedupe:
      'One alert per target account per UTC day, keyed seat-login-refused-alert:{targetUserId}:{YYYY-MM-DD}. Every refusal still writes its vendor_seat.grant_refused audit row.',
    ledger: ['notification_sends', 'audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/AUTH_AND_RLS.md §3.2',
    summary:
      'Tells SUPPORT_EMAIL a vendor seat was refused because the account has a sign-in we could not confirm, with the vendor, the path and the target user id.',
    note: 'Always on: it is the only prompt to run the runbook, and the refused person is waiting on it. Production only: the other tiers share the production Supabase project, so a refusal there is a test. It never names an email address. Runbook: docs/runbooks/account-requests.md "A seat was refused for a sign-in we could not confirm".',
  },
  // AECI-1638: a litigation hold left open too long.
  'litigation-hold-reminder': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'cron',
      ref: '0 3 legal retention prune, queued (lib/litigation-hold-reminder.ts runLitigationHoldReminders)',
    },
    envRule: 'production-only',
    dedupe:
      'One per hold at most every 30 days: the job skips a hold whose last sent or unknown send of this template is under 30 days old in notification_sends. Key litigation-hold-reminder:{holdId}:{YYYY-MM-DD}, so a queue retry the same day is a duplicate.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/ADMIN_PANEL_SPEC.md §5.22b',
    summary:
      'Tells SUPPORT_EMAIL that a litigation hold has been open more than 90 days, with its scope, vendor, reason, matter and age, so it is released or kept on purpose.',
    note: 'Always on: a forgotten hold keeps personal data past the Privacy Policy period, and this is the only prompt. Production only: holds on other tiers are test data. It names an internal reason and a vendor id, never a person.',
  },
  // AECI-1503 (E9.5): the backstop for a missed Stripe webhook.
  'stripe-reconcile-alert': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'cron',
      ref: '15 1 Stripe reconcile (lib/stripe-reconcile.ts runStripeReconcile)',
    },
    envRule: 'production-and-demo',
    dedupe:
      'One alert per run that changed anything, keyed stripe-reconcile-alert:{YYYY-MM-DD}:{sorted subscription ids}. A queue retry finds the subscriptions already in step with Stripe, so it changes nothing and sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/STAGE_2_PAID_TIERS_SPEC.md §7.6',
    summary:
      'Tells SUPPORT_EMAIL which Stripe plans the daily reconcile had to fix, because a Stripe webhook or a ban or unban hook was missed.',
    note: 'Sent after the fixes commit, so a failed send changes nothing: the subscriptions already match Stripe. Production and demo only: the staging webhook endpoint is unreachable by design, so every staging Stripe plan would look like a missed webhook. The run checks the rule before it builds the alert, and records the counts in job_runs on every tier. Pausable: operator alert. The job_runs row on /admin/system carries the same counts. Runbook: docs/runbooks/subscriptions.md "Stripe reconcile changed subscriptions".',
  },
  'attestation-digest': {
    channel: 'email+portal',
    audience: 'external',
    trigger: { kind: 'cron', ref: '0 10 attestation sweep (lib/attestation-notify.ts)' },
    envRule: 'production-external',
    dedupe:
      'One per seat per day: attestation-digest:{vendorId}:{profileId}:{YYYY-MM-DD}. Each finding is listed once per 30 days per (claim, detector, vendor), read from the notification.sent rows.',
    ledger: ['notification_sends', 'audit_log'],
    optOut: 'nudge-mute',
    pausable: true,
    doc: 'docs/STAGE_2_ATTESTATIONS_SPEC.md §7.2',
    summary:
      'Sends each unmuted vendor seat one daily digest of every due attestation finding for its vendor, plus a line counting its unread private row threads, a line counting the change requests waiting for its answer and a line counting the data flow reports waiting for its answer.',
    note: 'Replaced four per-finding templates in AECI-1204. AECI-1537 added the thread line, now "{N} discussions have new messages" (AECI-1952 renamed it): open threads that still have their claim (AECI-1542), with a live message from the other company newer than the seat\'s read marker. The line alone is enough to send, and writes no portal row. AECI-1942 added the contest line, "{N} change requests are waiting for your answer": open owner-routed field contests whose owner is the seat\'s vendor. It follows the same rules as the thread line. AECI-2229 added the data flow report line, "{N} data flow reports are waiting for your answer": open owner-routed Sync Service data flow reports whose owner is the seat\'s vendor, with the same rules. A due finding gets its portal row when a seat was emailed or every seat was muted or refused by the tier policy. A failed or unconfigured send writes no row, so the next sweep retries it. metadata.emailedSeats says how many seats got it. Never lists a vendor finding on a connector-powered edge (AECI-705). Pausable: a nudge. A pause behaves like a mute: the portal row is still written.',
  },
  'attestation-ops-digest': {
    channel: 'email',
    audience: 'operator',
    trigger: { kind: 'cron', ref: '0 10 attestation sweep (lib/attestation-notify.ts)' },
    envRule: 'any-tier',
    dedupe:
      'One per address per day: attestation-ops-digest:{YYYY-MM-DD}:{recipient hash}. Each finding is listed once per 30 days per (claim, detector, ~ops).',
    ledger: ['notification_sends', 'audit_log'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/STAGE_2_ATTESTATIONS_SPEC.md §7.2',
    summary:
      'Tells SUPPORT_EMAIL about every denied claim and standing conflict of the day, in one email.',
    note: 'Replaced attestation-ops-alert, one email per finding, in AECI-1204. Its notification.sent rows carry vendorId null, so no vendor portal shows them. Pausable: operator digest. The notification.sent rows are still written.',
  },
  'entitlement-expiring': {
    channel: 'email',
    audience: 'external',
    trigger: { kind: 'cron', ref: '0 11 entitlement-expiry sweep (lib/entitlement-expiry.ts)' },
    envRule: 'production-external',
    dedupe:
      'licenses.expiry_notice_sent_at fence: one notice per billing account and end date, 45 days out.',
    ledger: ['notification_sends', 'fence-column'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_PAID_TIERS_SPEC.md §7.2',
    summary:
      "The 45-day notice to a vendor's seats and its billing email: the end date, the subscription count and products, the list price (left out for an invoice term), the charge when card subscriptions renew, any new Managed Plan Agreement version, and how to opt out or reduce. A card term the vendor cancelled reads as ending, with no further charge. When a published agreement version binds at the renewal, the notice names it and its effective date, lists its summary, links /legal/managed-plan-agreement/v<version> and attaches its PDF.",
    note: "Always on: warns of the end of a vendor's subscription term, paid or pilot. Recipients are deduped per address (VENDOR_SIGNUP_PROCESS.md decision 16). The PDF is attached only when its bytes match the published hash. A missing or changed file sends the notice without it and logs an error naming the version (AECI-1690). A send with the PDF blind-copies no one, so the operator gets entitlement-expiring-operator-copy instead.",
  },
  'entitlement-expiring-operator-copy': {
    channel: 'email',
    audience: 'operator',
    trigger: { kind: 'cron', ref: '0 11 entitlement-expiry sweep (lib/entitlement-expiry.ts)' },
    envRule: 'any-tier',
    dedupe:
      'Sent only after an entitlement-expiring send with the agreement PDF attached was sent.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_PAID_TIERS_SPEC.md §7.2',
    summary:
      'Sends the EMAIL_BCC list a COPY: of a renewal notice that carries a new Managed Plan Agreement version, without the PDF.',
    note: 'AECI-1690. Not counted in aeci.email.send. A failed copy only warns. Always on as an entry: the support-copy switch is its control, not a switch of its own.',
  },
  'entitlement-expiring-admin': {
    channel: 'email',
    audience: 'operator',
    trigger: { kind: 'cron', ref: '0 11 entitlement-expiry sweep (lib/entitlement-expiry.ts)' },
    envRule: 'any-tier',
    dedupe: 'Same fence as entitlement-expiring.',
    ledger: ['notification_sends', 'fence-column'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/STAGE_2_PAID_TIERS_SPEC.md §7.2',
    summary:
      'Tells SUPPORT_EMAIL a vendor term ends soon, with the subscription count, source and reference.',
    note: 'Pausable: operator alert. The vendor notice alone stamps the fence.',
  },
  'licenses-granted': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/license-grants/:id/accept when an owner accepts an AECi grant (routes/vendor-license-grants.ts); POST /api/admin/vendors/:id/licenses and /licenses/ban-term when a recorded signed deal activates the grant at once (routes/admin-licenses.ts); and POST /api/webhooks/stripe when a Stripe sync grants licenses (lib/stripe-licenses.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'Key licenses-granted:{grantId}:{recipient hash}, so one email per address per grant. A Stripe grant uses stripe:{subscriptionId}:{first new license id} as its grant id. A replayed grant or webhook sends nothing.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/VENDOR_SIGNUP_PROCESS.md §3',
    summary:
      "Tells a vendor's seats and its billing email that it has N new Managed subscriptions: complimentary, invoiced or paid by card through Stripe, with the end date or that they renew monthly.",
    note: 'Always on: the vendor learns of its subscriptions and their end date only here. Wording keyed by source. A monthly Stripe plan has no end date, so the copy says it renews monthly (AECI-1500). Since AECI-1615 an AECi grant sends it at activation, not at grant: a pending grant has no licenses yet.',
  },
  // AECI-1615 (counsel Q5): an AECi grant waits for an owner's in-portal accept.
  'license-grant-pending': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/vendors/:id/licenses and /licenses/ban-term, post-commit, for a grant with no signed deal (routes/admin-licenses.ts); and the 0 11 entitlement_expiry catch-up for an owner seat with no send yet, while the grant is under 7 days old (lib/license-grant-sweep.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'Key license-grant-pending:{grantId}:{profileId}, one email per owner seat per grant. The create send and the sweep catch-up share the key, so at most one of the two ever sends.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/VENDOR_SIGNUP_PROCESS.md §3',
    summary:
      "Tells a vendor's owner seats that AECi granted N Managed subscriptions that start only when an owner accepts the Managed Plan Agreement on the Billing tab.",
    note: 'Always on: a contractual prompt, and the subscriptions never start without the accept. Owner seats only, because only an owner can accept. A signed-deal grant activates at once and sends licenses-granted instead.',
  },
  'license-grant-pending-reminder': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'cron',
      ref: '0 11 entitlement_expiry, after the expiry, for a grant still pending 7 or more days after it was made (lib/license-grant-sweep.ts runLicenseGrantSweep)',
    },
    envRule: 'production-external',
    dedupe:
      'Key license-grant-pending-reminder:{grantId}:{profileId}, so each owner seat gets it once per grant (ruling R4 of 2026-11-10).',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/VENDOR_SIGNUP_PROCESS.md §3',
    summary:
      "Reminds a vendor's owner seats, once, that granted Managed subscriptions still wait for an owner to accept them on the Billing tab.",
    note: 'Always on, as license-grant-pending. A grant accepted, withdrawn or expired before day 7 is never reminded about.',
  },
  // AECI-1500 (E9.2): decision 13, a failed payment changes no license.
  'payment-failed': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/webhooks/stripe event invoice.payment_failed (routes/webhooks.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'Key payment-failed:{invoiceId}:{recipient hash}, one email per address per failed invoice. A Stripe retry of the same invoice that fails again sends nothing more.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/VENDOR_SIGNUP_PROCESS.md §3',
    summary:
      "Tells a vendor's billing email and every seat that a Managed plan payment failed, that nothing has changed yet, and how to update the card.",
    note: 'Always on: a missed card update ends the billing and the subscriptions when Stripe stops retrying. No subscription changes when it is sent (decision 13).',
  },
  // AECI-1596 (counsel Q7): the chargeback defence for both cancel routes.
  'renewal-cancelled': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/webhooks/stripe when a sync newly flags a subscription cancel_at_period_end (lib/stripe-licenses.ts); and the 15 1 stripe-reconcile cron when the webhook missed it (lib/stripe-reconcile.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'Key renewal-cancelled:{subscriptionId}:{canceled_at}:{recipient hash}, one email per address per cancel request. A replay or a later sync finds the flag set and sends nothing. A cancel after an undo sends again.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/VENDOR_SIGNUP_PROCESS.md §3',
    summary:
      "Tells a vendor's seats and its billing email that its monthly or annual card billing is cancelled, the date it ends, and that no further charge will be made.",
    note: 'Always on: the record a vendor holds of its own cancel. The portal route and the email route (an operator cancels at period end in Stripe) both arrive as cancel_at_period_end, so one sync sends for both. An immediate cancel (a refund, a ban) sets no such flag and does not send it. A past_due Stripe subscription says Stripe may still retry the unpaid invoice.',
  },
  'legal-terms-change': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/legal-versions (a material version, post-commit) and POST /api/admin/legal-versions/:id/notice (the re-send), each enqueuing one message per company on aeci-legal-notice-{env}; the queue consumer sends (lib/legal-notice.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'One email per address per company per version: key legal-terms-change:{document}:{version}:{vendorId}:{recipient hash}. A failed send releases its key, so a queue retry or an admin re-send reaches only the addresses not yet sent. An address that is a seat or billing email of two companies gets one notice per company.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/VENDOR_SIGNUP_PROCESS.md §3',
    summary:
      "The change notice for a published material version of the Vendor Terms (every unbanned seat and the billing email of every company with a seat), of the Listing Accuracy Policy or the Review Guidelines (AECI-1969, ruling 54: the same audience, because the Vendor Terms incorporate both, and every policy version is material), or of the Managed Plan Agreement (owner seats and the billing email of every company with a live subscription of any kind). Since AECI-1977 (ruling 62) every Vendor Terms and Managed Plan Agreement version is material too, so every published version of those four documents sends it. It names the version and its effective date, lists the summary of changes, links the fixed copy at /legal/<slug>/v<version> and attaches that version's PDF.",
    note: 'Always on: a legal notice both agreements promise, so it has no unsubscribe and cannot be paused. The consumer re-hashes the PDF on every message and sends nothing on a mismatch. A seat-email lookup that is unavailable retries the message rather than sending to part of the company. The send carries an attachment, so it blind-copies no one, and it passes no operator copy. Each company has a legal_notice_deliveries row, and /admin/legal lists every company not reached with its reason. A policy version does not take effect for a company its notice did not reach: that company stays on the policy version it accepted (companyPolicyVersion, shown on the admin Billing tab).',
  },
  // AECI-1637 (counsel Q34, ruling 12): the account twin of `legal-terms-change`.
  'legal-account-change': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/legal-versions (a material Terms of Service or Privacy Policy version, post-commit) and POST /api/admin/legal-versions/:id/notice (the re-send), each enqueuing one message per 25 accounts on aeci-legal-notice-{env}; the queue consumer sends (lib/legal-notice.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'One email per account per version: key legal-account-change:{document}:{version}:{profileId}. A failed send releases its key, so a queue retry or an admin re-send reaches only the accounts not yet sent, and a re-send skips every account already delivered.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_1_SPEC.md §27',
    summary:
      "The change notice for a published material version of the Terms of Service or the Privacy Policy, to every unbanned account on the tier, vendor seats included. It names the version and its effective date, lists the summary of changes, links the fixed copy at /legal/<slug>/v<version>, attaches that version's PDF, and says whether the version applies by continued use, only after the account holder ticks the acceptance box at their next sign-in, or (Privacy Policy) from its date.",
    note: 'Always on: a service notice the Terms promise, so it has no unsubscribe, ignores the marketing mute and cannot be paused. Same template and checks as legal-terms-change: the consumer re-hashes the PDF on every message and sends nothing on a mismatch, and an account email lookup that is unavailable retries the whole message. The send carries an attachment, so it blind-copies no one. Each account has a legal_notice_reader_deliveries row, and /admin/legal counts and lists the accounts not reached.',
  },
  // AECI-1870 (counsel Q60, rulings 28 and 69): the day the first versions take effect.
  'legal-first-effective': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'cron',
      ref: '0 12 legal_first_effective_notice job (lib/legal-first-effective-notice.ts runLegalFirstEffectiveNotice), enqueuing one message per 25 accounts on aeci-legal-notice-{env}; the queue consumer sends',
    },
    envRule: 'production-external',
    dedupe:
      'One email per account per effective moment: key legal-first-effective:{YYYY-MM-DD}:{profileId}. The job stamps legal_versions.first_effective_notice_enqueued_at on every row of the moment once the fan-out is queued, so a second run sends nothing. A failed send releases its key, so a queue retry reaches only the accounts not yet sent.',
    ledger: ['notification_sends', 'fence-column'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_1_SPEC.md §27',
    summary:
      'Tells every unbanned account on the tier, vendor seats included, that the first in-force versions of the legal documents took effect. One email per account per effective moment, listing each document whose first in-force version took effect then, linked to its page. An owner seat also reads that the vendor portal will ask it to accept the Vendor Terms, when they are in the list. A billing email that belongs to no account is not sent it.',
    note: 'Always on: a service notice (ruling 69), so it has no unsubscribe, ignores the marketing mute and cannot be paused. No attachment. Sent only for a first in-force version, never for a later one, and never before the moment or more than 7 days after it. The consumer refuses a message before the moment, and an account email lookup that is unavailable retries the whole message.',
  },
  'license-unassigned-reminder': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'cron',
      ref: '0 11 entitlement-expiry sweep, after the 45-day notice (lib/license-unassigned-reminder.ts runLicenseUnassignedReminderSweep)',
    },
    envRule: 'production-external',
    dedupe:
      'One per owner seat per billing account per grant day: key license-unassigned-reminder:{billingAccountId}:{YYYY-MM-DD}:{profileId}. A subscription is due 7 to 10 days after its created_at, so the daily runs inside that window send it once.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/STAGE_2_PAID_TIERS_SPEC.md §7.7',
    summary:
      "Tells a vendor's owner seats, a week after a grant, that N Managed subscriptions are still on no product and which products are on Free.",
    note: 'Owner seats only: only an owner can assign. Skips a subscription that ended or is set to end at term end, and sends nothing when every owned product already holds a live subscription. Pausable: no deadline rides on it, and the Billing tab shows the unassigned subscriptions either way.',
  },
  // AECI-1305: the first marketing email to accounts. Replaced the in-form "Claim your
  // listing" note that the 2026-10-13 /welcome audit removed (ACCOUNT_ONBOARDING_SPEC.md §1).
  'vendor-claim-nudge': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'cron',
      ref: '0 15 vendor-claim-nudge sweep (lib/vendor-claim-nudge.ts runVendorClaimNudgeSweep)',
    },
    envRule: 'production-external',
    dedupe:
      'Once per account: key vendor-claim-nudge:{profileId}. Only accounts created 3 to 365 days ago are scanned, and a ledger row outlives that window (400-day prune), so the key never lapses while the account is still eligible.',
    ledger: ['notification_sends'],
    optOut: 'marketing-mute',
    pausable: true,
    doc: 'docs/ACCOUNT_ONBOARDING_SPEC.md §1.1',
    summary:
      'Tells a software_vendor account with no seat, claim, pending listing request or pending seat invite that its company can claim a listing, and links to /vendor-program.',
    note: 'Marketing. Switched off: production sets VENDOR_CLAIM_NUDGE_ENABLED="false" (ruling 2026-10-31) and the job skips as disabled. Every gate has landed (2026-11-06): the Privacy Policy text (AECI-1583), the postal address in the house footer (AECI-1591), and the opening-line fix and counsel Q30 conditions (AECI-1595). The Vendor Terms half does not apply (Chris, 2026-11-06). Chris decides when to turn it on. The first paragraph labels it an advertisement. Once per account with no follow-up, and the opt-out stops all marketing email. Production only: on every other tier the job returns skipped before it reads anything, so staging redirects none to the support inbox. At most 50 sends a run. Skips an account that opted out of marketing email or whose address unsubscribed from the mailing list. No operator copy. Pausable: a marketing email. Nothing depends on it.',
  },
  // AECI-1371 (E4.2). The E6 term-end lapse (AECI-1404) reuses the sender. Its dedupe
  // key differs, but a license ends once, so at most one of the two ever sends about it.
  'managed-ended': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/licenses/:id action revoke (routes/admin-licenses.ts); the 0 11 entitlement-expiry cron, its term-end lapse pre-step (lib/license-lapse.ts); and POST /api/webhooks/stripe when a Stripe sync ends licenses on products (lib/stripe-licenses.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'Revoke: key managed-ended:{licenseId}:{recipient hash}, one email per address per ended subscription. Lapse: key managed-ended:term:{billingAccountId}:{endsAt}:{cause}:{recipient hash}, one email per address per term and cause. Stripe: key managed-ended:stripe:{subscriptionId}:{first ended license id}:{cause}:{recipient hash}, one email per address per sync and cause.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/VENDOR_SIGNUP_PROCESS.md §3',
    summary:
      "Tells a vendor's seats and its billing email that Managed has ended for one or more products, why, and that their content stays live.",
    note: 'Sent only when an ended subscription was on a product: an unassigned subscription changes no plan. A revoke carries the vendor-visible reason. A lapse sends one email per term for the products that lapsed, and a separate one for the products released at renewal. Always on: the vendor learns its product left Managed only here and in portal messages.',
  },
  // AECI-1623 (counsel's Q13, Chris's ruling 1 of 2026-11-05): suspend, written notice,
  // then end with a refund. These replace AECI-1589's `vendor-banned`.
  'vendor-suspended': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/vendors/:id/suspend, .../suspension/stage-2 and .../suspension/resend-notice (routes/admin-vendor-suspension.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'One email per address per stage per suspension: key vendor-suspended:{suspensionId}:{stage}:{recipient hash}. Before a send is confirmed, each resend adds :retry:{attempt time}, because a timed-out send holds its key. Once the clock runs, a resend reaches only an address not yet reached.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/VENDOR_SIGNUP_PROCESS.md §2',
    summary:
      "The written notice to a suspended vendor's owner seats and billing email: the rule, the evidence and the window of 7 business days to cure or rebut (stage 1), or a further 7 to prove identity and authority on a false-claim finding (stage 2). It says how to cancel.",
    note: "The first confirmed send starts that stage's window, so a failed send leaves no clock and the operator re-sends. Never prints the internal reason. Replies go to SUPPORT_EMAIL. Not pausable: a paused notice would hold up a legal clock.",
  },
  'vendor-suspension-lifted': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/vendors/:id/suspension/lift (routes/admin-vendor-suspension.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'One email per address per suspension: key vendor-suspension-lifted:{suspensionId}:{recipient hash}.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/VENDOR_SIGNUP_PROCESS.md §2',
    summary:
      "Tells a vendor's owner seats and billing email that the suspension is lifted, access is back and billing did not change.",
    note: 'Not pausable: the vendor learns access is back only here. Replies go to SUPPORT_EMAIL.',
  },
  'vendor-terminated': {
    channel: 'email',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/vendors/:id/suspension/terminate and .../suspension/refunds/retry (routes/admin-vendor-suspension.ts)',
    },
    envRule: 'production-external',
    dedupe:
      'One email per address per refund state: key vendor-terminated:{suspensionId}:{refund state}:{recipient hash}. A retry that pays a failed refund sends it again with the refund made.',
    ledger: ['notification_sends'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/VENDOR_SIGNUP_PROCESS.md §2',
    summary:
      "Tells every seat of a terminated vendor, banned seats included, and its billing email that its subscriptions ended and its billing is cancelled, and carries the itemized statement with the refund's real outcome. The vendor keeps ownership of what it wrote.",
    note: 'Sent after the Stripe cancel and the refunds, so it states what they did. managed-ended is not sent: this email covers the products. Replies go to SUPPORT_EMAIL, which is how a statement is disputed. Not pausable: the statement goes with the refund.',
  },

  // ─── Email: cron digests (`sendEmail`) ────────────────────────────────────
  'digest-data-quality': {
    channel: 'email',
    audience: 'operator',
    trigger: { kind: 'cron', ref: '0 4 data-quality job (scheduled.ts runDataQualityJob)' },
    envRule: 'production-and-demo',
    dedupe:
      'None. Sends only when a run has findings worth reading: production on an error or warn finding or a check that failed to run, demo on an error finding or a check that failed to run only. A clean run sends nothing.',
    ledger: ['notification_sends', 'job_runs'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/email.md §Cron digests',
    summary: 'Sends SUPPORT_EMAIL the daily data-quality check results.',
    note: 'Production and demo only since AECI-1220. Since 2026-11-09 a run with nothing to report sends nothing, and demo ignores warn findings because they repeat daily (shouldSendDataQualityDigest). Before it, staging also sent one a day about synthetic data. Pausable: operator digest. job_runs still records each run, so liveness does not depend on the mail.',
  },
  'digest-analytics': {
    channel: 'email',
    audience: 'operator',
    trigger: { kind: 'cron', ref: '0 5 analytics digest (scheduled.ts runAnalyticsDigestJob)' },
    envRule: 'production-only',
    dedupe: 'None.',
    ledger: ['notification_sends', 'job_runs'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/email.md §Cron digests',
    summary:
      'Sends SUPPORT_EMAIL a short daily summary: an eleven-row table over 24h, 7d and 30d, then what needs attention.',
    note: 'Production only: only production traffic is real. Pausable: operator digest. Since AECI-2364 the email prints a short table and a "Needs you" list, not the traffic breakdown. Since 2026-12-04 the table has eight rows with no arrows, and "Needs you" leaves out open listing requests. /admin/overview still shows the traffic classes. The Unresolved-client alert (AECI-1579, AECI-1644, AECI-1647) is delivered only by this email until AECI-2365 moves it to PostHog.',
  },

  'digest-weekly': {
    channel: 'email',
    audience: 'operator',
    trigger: {
      kind: 'cron',
      ref: '0 5 analytics digest, Mondays only (scheduled.ts sendWeeklyDigest)',
    },
    envRule: 'production-only',
    dedupe: 'None. One per Monday run.',
    ledger: ['notification_sends', 'job_runs'],
    optOut: 'none',
    pausable: true,
    doc: 'docs/email.md §Cron digests',
    summary:
      'Sends WEEKLY_DIGEST_TO (Chris and Bill) a Monday summary: the daily table over 7d, 30d and all time, with no "Needs you".',
    note: 'AECI-2532. Rides the 05:00 analytics job on Mondays, after the daily, so it has no cron or job_runs row of its own: its outcome is the `weekly` field of the analytics-digest row. Production only: only production traffic is real. Absent WEEKLY_DIGEST_TO → skipped. Pausable: operator digest.',
  },

  // ─── Supabase Auth email ──────────────────────────────────────────────────
  'supabase-sign-in': {
    channel: 'supabase-email',
    audience: 'external',
    trigger: {
      kind: 'supabase',
      ref: 'signInWithOtp (apps/web/src/app/auth/auth.service.ts)',
    },
    envRule: 'any-tier',
    dedupe: "GoTrue's own rate limits.",
    ledger: ['none'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/email.md §Magic-link sender',
    summary: 'The magic-link or confirm-signup email for anyone who signs in.',
    note: 'Supabase sends it over the Resend SMTP relay. No app code sends it, so the tier gate cannot stop it. It carries no Resend tags. Since AECI-1222 production records its delivery events (tier auth) in notification_delivery_events, matched by subject and sender; no tier records the send itself. Not pausable: Supabase sends it, so no switch here can stop it.',
  },

  // ─── Vendor portal feed (`notification.sent` rows, no email) ──────────────
  'portal-contest-submitted': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/integrations/:id/contests (routes/vendor-contests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per transition, in the transition batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.8',
    summary: 'Tells the owner a vendor contested a field on its integration.',
    note: 'Since AECI-1942 the contest-submitted-owner email carries it too, and the attestation-digest counts the open ones. Not pausable: a portal row, not email.',
  },
  'portal-contest-withdrawn': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/contests/:id/withdraw (routes/vendor-contests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per transition, in the transition batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.8',
    summary: 'Tells the owner a contest on its integration was withdrawn.',
    note: 'Not pausable: a portal row, not email.',
  },
  'portal-contest-decided-by-owner': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/contests/:id/decision (routes/vendor-contests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per transition, in the transition batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.8',
    summary: 'Tells the submitter the owner accepted or declined its contest.',
    note: 'A decline carries the 30-day protest deadline. Since AECI-1205 the contest-declined-protest-window email carries it too. Not pausable: a portal row, not email.',
  },
  'portal-contest-decided-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: { kind: 'route', ref: 'PATCH /api/admin/contests/:id (routes/admin-contests.ts)' },
    envRule: 'any-tier',
    dedupe: 'One row per transition, in the transition batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.8',
    summary: 'Tells the submitter AECi accepted or declined its contest.',
    note: 'Not pausable: a portal row, not email.',
  },
  'portal-contest-closed-by-retire': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/{vendor,admin}/integrations/:id/retire (routes/integration-retire-write.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per closed contest, in the retire batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.8',
    summary: 'Tells the other side of an open contest that a retire closed it.',
    note: 'Not pausable: a portal row, not email.',
  },
  'portal-contest-closed-by-move': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/promote → PromoteWorkflow (routes/promote-contests.ts); POST /api/vendor/integrations/:id/move (lib/integration-move-write.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per closed contest, in the promote or move batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.9',
    summary:
      'Tells the submitter a promote moved the edge to a connector and closed its open mechanism_kind contest, or that a move to another product closed the contest it filed as the company that left.',
    note: 'Not pausable: a portal row, not email.',
  },
  'portal-contest-protested': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/contests/:id/protest (routes/vendor-contest-protests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per protest step, in the step batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.12.10',
    summary: 'Tells the owner a submitter asked AECi to review a contest.',
    note: 'Carries the 14-day reply deadline. Since AECI-1205 the contest-protest-opened email carries it too. Not pausable: a portal row, not email.',
  },
  'portal-contest-protest-replied': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/contests/:id/protest/reply (routes/vendor-contest-protests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per protest step, in the step batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.12.10',
    summary: 'Tells the submitter the owner replied to its protest.',
    note: 'Not pausable: a portal row, not email.',
  },
  'portal-contest-protest-withdrawn': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/contests/:id/protest/withdraw (routes/vendor-contest-protests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per protest step, in the step batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.12.10',
    summary: 'Tells the owner a protest on its integration was withdrawn.',
    note: 'Not pausable: a portal row, not email.',
  },
  'portal-contest-protest-decided': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/contests/:id/protest (routes/admin-contest-protests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per side, in the decision batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.12.10',
    summary: 'Tells both vendors whether AECi upheld or rejected a protest.',
    note: 'Not pausable: a portal row, not email.',
  },
  'portal-integration-claim': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/integrations/:id/claim (routes/vendor-integration-claims.ts); owner accept in routes/admin-contests.ts',
    },
    envRule: 'any-tier',
    dedupe: 'One row per recipient, in the claim batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §4.5',
    summary: 'Tells the other endpoint vendors that a vendor now owns an integration.',
    note: 'Not pausable: a portal row, not email.',
  },
  'portal-integration-retire': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/{vendor,admin}/integrations/:id/{retire,restore} (routes/integration-retire-write.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per recipient, in the write batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §4.6',
    summary: 'Tells the endpoint vendors an integration was retired or restored.',
    note: "On an AECi retire or restore the owner is told too, and since AECI-1159 the owner's row carries AECi's vendor-visible reason. Endpoint vendors' rows stay generic. Not pausable: a portal row, not email.",
  },
  'portal-integration-update': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/vendor/integrations/:id (routes/vendor-integration-edits.ts, routes/vendor-evidenced-pair-edits.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per recipient, in the edit batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §4.5.6',
    summary: 'Tells the other endpoint vendors the owner edited an integration.',
    note: 'Not pausable: a portal row, not email.',
  },
  'portal-integration-move': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/integrations/:id/move (routes/vendor-integration-move.ts, lib/integration-move-write.ts); since AECI-2452 also POST /api/admin/integrations/:id/move and PATCH /api/admin/move-requests/:id (routes/admin-integration-move.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per recipient, in the move batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §4.9.7',
    summary:
      'Tells the vendors of the product left, the product joined and the unchanged product that an integration moved to another product, and what of theirs was kept or cleared.',
    note: '`metadata.kind` is `integration_move`. The owner is never told of its own move. On the AECi move (AECI-2452, `metadata.source` `admin`) the owner gets `portal-integration-moved-by-aeci` instead, and this row stays generic: it never carries the reason. The portal feed renders it as kind `integration_move` since AECI-2453. Not pausable: a portal row, not email.',
  },
  'portal-move-request-submitted': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/integrations/:id/move-requests (routes/vendor-integration-move-requests.ts)',
    },
    envRule: 'any-tier',
    dedupe:
      'One row per request, in the submit batch, only on a `not_owner` request on a claimed row.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §4.9.8',
    summary:
      'Tells the owner of a claimed integration that another company asked AEC Integrations to move it to another product.',
    note: '`metadata.kind` is `integration_move_request`, event `submitted`. It names the two products and the asking company, never the note. Not pausable: a portal row, not email.',
  },
  'portal-move-request-moved': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/move-requests/:id (routes/admin-integration-move.ts), through moveRequestDecisionNotice (lib/integration-move-requests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per decision, in the decision batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §4.9.8',
    summary:
      'Tells the company that asked that AEC Integrations moved the integration to the product it named.',
    note: '`metadata.kind` is `integration_move_request`, event `moved`. Defined by AECI-2449; AECI-2452 sends it, in the batch of the move. Not pausable: a portal row, not email.',
  },
  'portal-move-request-declined': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/move-requests/:id (routes/admin-integration-move.ts), through moveRequestDecisionNotice (lib/integration-move-requests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per decision, in the decision batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §4.9.8',
    summary:
      'Tells the company that asked that AEC Integrations declined its move request, with the reason.',
    note: '`metadata.kind` is `integration_move_request`, event `declined`. Carries the decline reason, never an internal note. Defined by AECI-2449; AECI-2452 sends it. Not pausable: a portal row, not email.',
  },
  'portal-integration-create': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/integrations (routes/vendor-integration-create.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per recipient, in the create batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §4.7',
    summary: 'Tells the other endpoint vendors a vendor created an integration on their product.',
    note: 'Not pausable: a portal row, not email.',
  },
  'portal-sync-service-pair-create': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/sync-service-pairs (routes/vendor-sync-service-pair-create.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per recipient, in the create batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §4.7.7',
    summary:
      'Tells the vendors of both products a Sync Service added a pair it delivers between them (ruling 11 on AECI-2035).',
    note: 'Not pausable: a portal row, not email. Same `integration_create` kind as the vendor create, so the feed renders it alike.',
  },
  'portal-sync-service-veto': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/integrations/:id/veto and POST /api/vendor/vetoes/:id/withdraw (routes/vendor-sync-service-vetoes.ts); POST /api/admin/vetoes/:id/lift and PATCH /api/admin/veto-objections/:id (routes/admin-sync-service-vetoes.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per recipient, in the write batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11e',
    summary:
      'Tells the owner of a Sync Service pair, and the other endpoint vendors, that an endpoint vendor removed it from its product, withdrew a removal, or that AECi ended one (rulings 8 and 66 on AECI-2035). The removal row to the owner names the vendor and the time, and gives the fixed reason as a statement by that vendor ("{vendor} gave this reason"). The portal shows how to object. An AECi end names its ground and note. A declined objection tells the objecting vendor why.',
    note: 'Not pausable: a portal row, not email. No vendor is emailed: the Sync Service with a seat reads it in its portal at once, and one with no seat has nobody to read it (the operator steps are in docs/runbooks/listing-submissions.md §6c). An end also tells the vendor whose removal ended and, on an accepted objection, the objecting vendor. A removal is keyed to the pair, so the owner of every other row on the same connector and endpoint pair is told as an owner too.',
  },
  'portal-sync-service-pair-report': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/integrations/:id/pair-contests and the /api/vendor/pair-contests/:id routes (routes/vendor-pair-contests.ts); PATCH /api/admin/pair-contests/:id and its /protest (routes/admin-pair-contests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per recipient, in the write batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11e',
    summary:
      'Tells the owner when a data flow report on its Sync Service pair is filed or withdrawn, and the filing vendor when a report it filed is decided or its protest is answered (rulings 9 and 10 on AECI-2035).',
    note: 'Since AECI-2229 the pair-report-submitted-owner email carries the report_submitted event too, and the attestation-digest counts the open ones. Not pausable: a portal row, not email. An existence report routes to AECi, so its filing tells no vendor.',
  },
  'portal-claim-added': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/claims (routes/vendor-attestations.ts); the Sync Service owner adding a flow, POST /api/vendor/owned-integrations/:id/flows and PATCH /api/vendor/owned-flows/:claimId (routes/vendor-owner-flows.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per recipient, in the attestation batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_ATTESTATIONS_SPEC.md §7.6',
    summary: 'Tells a vendor another vendor added a data row to an integration on its product.',
    note: 'Not pausable: a portal row, not email.',
  },
  'portal-thread-message': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/vendor/claims/:claimId/thread/messages (routes/vendor-threads.ts)',
    },
    envRule: 'any-tier',
    dedupe:
      'One row per message, in the post batch. The Messages list shows only the newest row per thread.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_ATTESTATIONS_SPEC.md §15.8',
    summary:
      "Tells the other company a seat wrote on a private row thread, and links the thread's page by id.",
    note: 'Not pausable: a portal row, not email. The row carries ids, never the message.',
  },
  'portal-thread-closed': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'Every thread close: retire, withdrawn row, vendor row delete, promote claim delete, stale-twin delete and move, retract-product, ops:prune-integrations and the retraction consumer (lib/claim-thread-lifecycle.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per company per close, in the close batch. A thread closes once.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_ATTESTATIONS_SPEC.md §15.8',
    summary: "Tells both companies a private row thread closed, and links the thread's page by id.",
    note: "Not pausable: a portal row, not email. Sent for every close reason, so a thread whose row is later deleted keeps a link back. The company's Discussions list (AECI-1551, renamed in AECI-1952) is the path past the 90-day feed. The row carries ids and names, never a message. Since AECI-2452 the AECi move (POST /api/admin/integrations/:id/move, PATCH /api/admin/move-requests/:id) closes a thread with the company that left as `claim_removed` and adds `metadata.cause = 'integration_moved'`, so the portal says the integration moved.",
  },
  'portal-review': {
    channel: 'portal',
    audience: 'external',
    trigger: { kind: 'route', ref: 'PATCH /api/admin/reviews/:id (routes/admin-reviews.ts)' },
    envRule: 'any-tier',
    dedupe: 'One row per owning vendor, in the approve batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11c.12',
    summary: 'Tells each owning vendor that a review of its product was approved.',
    note: 'Written for a vendor with no seat too, so the feed is complete once it is seated. A reject writes none. Not pausable: a portal row, not email.',
  },
  'portal-review-withdrawn': {
    channel: 'portal',
    audience: 'external',
    trigger: { kind: 'route', ref: 'PATCH /api/admin/reviews/:id (routes/admin-reviews.ts)' },
    envRule: 'any-tier',
    dedupe: 'One row per owning vendor, in the withdraw batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11c.12',
    summary:
      'Tells each vendor that has claimed the product that a published review of it was withdrawn by its reviewer.',
    note: 'The Review Guidelines promise it (AECI-2339, ruling 83). Written only when the review was published: a review withdrawn in moderation was never shown to the vendor. Same feed kind as portal-review, with metadata.event withdrawn. No email. Not pausable: a portal row, not email.',
  },
  'portal-review-response': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/review-responses/:id (routes/admin-review-responses.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per decision, in the decision batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11c.12',
    summary: 'Tells a vendor that AECi approved, rejected or removed its reply to a review.',
    note: 'metadata.event names the decision. Reject and remove carry the reason. A ban with reject_pending (PATCH /api/admin/reviewers/:id, AECI-1949) writes the reject row too, with the fixed BAN_REJECTION_REASON. So does Terminate (POST /api/admin/vendors/:id/suspension/terminate, AECI-2231) for every pending reply on the vendor. No email, as for contests. Not pausable: a portal row, not email.',
  },
  'portal-review-update': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/review-updates/:id (routes/admin-review-updates.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per owning vendor, in the approve batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11c.12',
    summary:
      'Tells each owning vendor that a reviewer published an update to a review of its product.',
    note: 'Written for a vendor with no seat too, as portal-review. No vendor email. Reject and remove write none. Not pausable: a portal row, not email.',
  },
  'portal-product-request-decided': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/product-requests/:id (routes/admin-product-requests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per decision, in the decision batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §4.7.6',
    summary:
      'Tells a vendor that AECi added, found already listed, or declined a product it asked us to add.',
    note: 'Goes to the requesting vendor on every plan. Carries the decline reason, never an internal note. Not pausable: a portal row, not email.',
  },
  'portal-field-overridden-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: { kind: 'route', ref: 'PATCH /api/admin/contests/:id (routes/admin-contests.ts)' },
    envRule: 'any-tier',
    dedupe: 'One row per decision, in the decision batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11d',
    summary:
      "Tells an integration's owner that AECi accepted a contest that changed a field it holds, and why. On an Owner accept it tells the old owner it no longer holds the integration.",
    note: 'Sent only when the accept overwrites a value the owner holds, to an owner that is not the submitter. Since AECI-2045 also sent by PUT /api/admin/integrations/:id/owner (routes/admin-integration-owner.ts) to the owner of a claimed pair the admin re-owns, with the admin reason. Every plan, no tier rule. Carries the reason, never the internal note. Not pausable: a portal row, not email.',
  },
  'portal-logo-overridden-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/{vendors,products}/:id/logo (routes/logos.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per overwrite, in the write batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11d',
    summary:
      'Tells a vendor that AECi replaced or removed its company logo or a product logo, and why.',
    note: "Goes to the vendor itself, or to the product's holding vendor. None when no vendor holds the record. Every plan, no tier rule. Carries the reason, never the internal note. Not pausable: a portal row, not email.",
  },
  'portal-seat-revoked-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'DELETE /api/admin/vendors/:id/seats/:userId (routes/admin-vendors.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per revoke, in the revoke batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11d',
    summary: "Tells a vendor's remaining seats that AECi removed one of its seats, and why.",
    note: 'Not written when the revoke leaves no seat: nobody could read it, and the audit row is the record. Every plan, no tier rule. Carries the reason, never the internal note. Not pausable: a portal row, not email.',
  },
  'portal-field-corrected-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/field-overrides (routes/admin-field-overrides.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per correction, in the correction batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11d.5',
    summary:
      'Tells a vendor that AECi corrected a field on a record it holds and locked it, with the new value and why.',
    note: 'Goes to the vendor holding the record when the lock was set. None when no vendor holds it, which the route refuses anyway. Every plan, no tier rule. Carries the reason, never the internal note. On a product taxonomy facet (AECI-1382) the value is the term names joined by commas, and no value when AECi removed every term. Not pausable: a portal row, not email.',
  },
  'portal-field-lock-lifted-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/field-overrides/:id/lift (routes/admin-field-overrides.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per lift, in the lift batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11d.5',
    summary:
      'Tells a vendor that AECi lifted a field lock, so it can edit the field again, and why.',
    note: 'Goes to the vendor named on the lock when it was set. Every plan, no tier rule. Carries the lift reason, never the internal note. Not pausable: a portal row, not email.',
  },
  // AECI-2139 (§14.10): AECi corrects one data flow on a claimed Sync Service pair.
  'portal-flow-corrected-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/flows/:claimId/correction (routes/admin-flow-corrections.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per correction, in the correction batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_ATTESTATIONS_SPEC.md §14.10',
    summary:
      'Tells the owner of a Sync Service integration that AECi removed or corrected one of its data flows, with the reason and the public source.',
    note: 'Goes to the owner of the row when the correction was made. The rest of the integration stays listed. The owner cannot undo the correction. Every plan, no tier rule. Carries the reason and the source, never the internal note. Not pausable: a portal row, not email.',
  },
  'portal-flow-correction-lifted-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/flow-corrections/:id/lift (routes/admin-flow-corrections.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per lift, in the lift batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_ATTESTATIONS_SPEC.md §14.10',
    summary:
      'Tells the owner of a Sync Service integration that AECi lifted its correction of a data flow, so the owner maintains it again, and why.',
    note: 'Goes to the owner of the row at the lift. Every plan, no tier rule. Carries the lift reason, never the internal note. Not pausable: a portal row, not email.',
  },
  // AECI-2452 (§4.9.9): AECi moves an integration a vendor maintains.
  'portal-integration-moved-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/integrations/:id/move and PATCH /api/admin/move-requests/:id (routes/admin-integration-move.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per move, in the move batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §4.9.9',
    summary: "Tells an integration's owner that AECi moved it to another product, and why.",
    note: '`metadata.kind` is `aeci_override`, event `integration_moved`. Goes to the owner on file. None when the row has no owner. The other vendors of the old and new pair get the generic `portal-integration-move` row. Every plan, no tier rule. Carries the reason, never the internal note. Not pausable: a portal row, not email.',
  },
  // AECI-1238 (§11d.6): the admin listing hide and its restore.
  'portal-listing-hidden-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/vendors/:id/hide, POST /api/admin/products/:id/hide (routes/admin-listing-hide.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per recipient and record, in the hide batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11d.6',
    summary:
      'Tells a vendor that AECi took one of its listings off the public site, and why. The portal keeps working.',
    note: 'Goes to the hidden company when it is claimed, and to every other claimed vendor of a product the hide covers. A company hide covers every product joined to the company. Every plan, no tier rule. Carries the reason, never the internal note. No email (§11d.3). Not pausable: a portal row, not email.',
  },
  'portal-listing-restored-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/vendors/:id/restore, POST /api/admin/products/:id/restore (routes/admin-listing-hide.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per recipient and record, in the restore batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11d.6',
    summary: 'Tells a vendor that AECi put one of its listings back on the public site, and why.',
    note: 'Goes to the same recipients as the hide notice: the restored company when claimed, and every other claimed vendor of a product the restore re-shows. Every plan, no tier rule. Carries the restore reason, never the internal note. Not pausable: a portal row, not email.',
  },
  // AECI-1238 (§11d.7): the admin value hide, and its end by AECi.
  'portal-field-hidden-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/field-hides (routes/admin-field-hides.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per hide, in the hide batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11d.7',
    summary:
      'Tells a vendor that AECi hid one value on its listing while it checks it, and why. The field stays editable.',
    note: 'Goes to the vendor that holds the record. Every plan, no tier rule. Carries the reason and the dispute route, never the internal note. No email (§11d.3). Not pausable: a portal row, not email.',
  },
  'portal-field-hide-cleared-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'POST /api/admin/field-hides/:id/restore (routes/admin-field-hides.ts), POST /api/admin/field-overrides (routes/admin-field-overrides.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per hide, in the restore or correction batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11d.7',
    summary:
      'Tells a vendor that a hidden value is back on its public page, or that AECi corrected it, and why.',
    note: 'Goes to the vendor named on the hide. Written by an admin restore and by an AECi correction of the hidden field. A vendor edit that ends the hide writes none. Every plan, no tier rule. Carries the reason, never the internal note. Not pausable: a portal row, not email.',
  },
  // AECI-1371 (E4.2): the admin license revoke.
  'portal-license-revoked-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/licenses/:id action revoke (routes/admin-licenses.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per revoke, in the revoke batch.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/VENDOR_SIGNUP_PROCESS.md §3',
    summary:
      'Tells a vendor that AECi ended one of its Managed subscriptions now, which product it was on, and why.',
    note: 'Goes to the vendor whose billing account held the subscription, on every revoke, assigned or not. Carries the reason, never the internal note. The managed-ended email goes too when the subscription was on a product. Not pausable: a portal row, not email.',
  },
  // AECI-1373 (E4.4): the admin decision on an early-unassign request.
  'portal-license-release-approved-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/license-release-requests/:id (routes/admin-license-release-requests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per approve, in the approve batch. A request is decided once.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/ADMIN_PANEL_SPEC.md §5.17',
    summary:
      'Tells a vendor that AECi took a subscription off its product early, as it asked, and that the subscription is back in its pool.',
    note: "Goes to the vendor that asked. Every plan, no tier rule. Echoes the owner's own request reason. Not pausable: a portal row, not email.",
  },
  'portal-license-release-declined-by-aeci': {
    channel: 'portal',
    audience: 'external',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/license-release-requests/:id (routes/admin-license-release-requests.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'One row per decline, in the decline batch. A request is decided once.',
    ledger: ['audit_log'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/ADMIN_PANEL_SPEC.md §5.17',
    summary:
      'Tells a vendor that AECi declined its early-unassign request, so the subscription stays on the product until renewal, and why.',
    note: 'Goes to the vendor that asked. Every plan, no tier rule. Carries the decline reason. Not pausable: a portal row, not email.',
  },

  // ─── Linear (Linear then notifies its own subscribers) ────────────────────
  'linear-request-issue': {
    channel: 'linear',
    audience: 'operator',
    trigger: {
      kind: 'route',
      ref: 'POST /api/requests/{claim,correction} (routes/requests.ts), and POST /api/requests/confirm for an anonymous claim (routes/request-confirmations.ts); retried by lib/reconciliation-sweep.ts',
    },
    envRule: 'any-tier',
    dedupe: 'Read-guard on the linked issue id, then a compare-and-set persist.',
    ledger: ['linear-issue-id'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_1_PHASE_6_SPEC.md §6.1',
    summary: 'Files a Linear issue for a vendor claim or correction.',
    note: 'LINEAR_API_KEY is set on production only, so staging and demo file no issues. A claim the submit-time account check stored rejected files no issue, and the sweep never retries it because it reads only open rows (AECI-1420). Not pausable: a Linear write, not email.',
  },
  'linear-request-duplicate-comment': {
    channel: 'linear',
    audience: 'operator',
    trigger: { kind: 'route', ref: 'POST /api/requests/{claim,correction} (routes/requests.ts)' },
    envRule: 'any-tier',
    dedupe: 'Once per issue create.',
    ledger: ['none'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_1_PHASE_6_SPEC.md §7.2',
    summary: 'Comments on a new request issue that it may duplicate an open request.',
    note: 'Production only: it needs the issue that linear-request-issue creates. Not pausable: a Linear write, not email.',
  },
  'linear-contest-issue': {
    channel: 'linear',
    audience: 'operator',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/contests/:id accept (routes/admin-contests.ts); retried by lib/reconciliation-sweep.ts',
    },
    envRule: 'any-tier',
    dedupe: 'Read-guard on the linked issue id, then a compare-and-set persist.',
    ledger: ['linear-issue-id'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_2_VENDOR_PORTAL_SPEC.md §11b.6',
    summary: 'Files the REVIEW - issue that carries an accepted contest to the review lane.',
    note: 'LINEAR_API_KEY is set on production only, so staging and demo file no issues. Not pausable: a Linear write, not email.',
  },
  'linear-owner-write-issue': {
    channel: 'linear',
    audience: 'operator',
    trigger: {
      kind: 'route',
      ref: 'PUT /api/admin/integrations/:id/owner on an unclaimed row (routes/admin-integration-owner.ts)',
    },
    envRule: 'any-tier',
    dedupe:
      'None. Each committed owner write on an unclaimed row files once; a failure is not retried.',
    ledger: ['none'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/ADMIN_PANEL_SPEC.md §5.7',
    summary:
      'Files the REVIEW - issue that asks the review lane to record an owner AECi set on an unclaimed connector-delivered pair, so the next promote does not undo it.',
    note: 'LINEAR_API_KEY is set on production only, so staging and demo file no issues. Not pausable: a Linear write, not email.',
  },
  'linear-request-resolution': {
    channel: 'linear',
    audience: 'operator',
    trigger: {
      kind: 'route',
      ref: 'PATCH /api/admin/requests/:id (routes/admin-requests.ts), PATCH /api/admin/claims/:id (routes/admin-claims.ts), and POST /api/vendor/seats/claims/:id/accept or /decline, including the accept auto-reject (routes/vendor-seat-claims.ts)',
    },
    envRule: 'any-tier',
    dedupe: 'None. Each committed decision pushes once.',
    ledger: ['none'],
    optOut: 'none',
    pausable: false,
    doc: 'docs/STAGE_1_PHASE_6_SPEC.md §6.5',
    summary:
      "Moves a request's Linear issue to Done or Canceled when the request is decided on AECi, and comments who decided and why.",
    note: 'The site-linear-sync workflow_transitions row records the sync, not a send. Production only: other tiers have no linked issue to move. Not pausable: a Linear write, not email.',
  },
} as const satisfies Record<string, NotificationEntry>;

export type NotificationRegistry = typeof NOTIFICATIONS;

/** Every registry id. */
export type NotificationId = keyof NotificationRegistry;

/** The ids whose channel is one of `C`. */
export type NotificationIdFor<C extends NotificationChannel> = {
  [K in NotificationId]: NotificationRegistry[K]['channel'] extends C ? K : never;
}[NotificationId];

/** Every id that sends a Resend email, through either transport. */
export type EmailNotificationId = NotificationIdFor<'email' | 'email+portal'>;

/** The cron digests: the ids the low-level `sendEmail` transport takes. */
export type DigestNotificationId = Extract<EmailNotificationId, `digest-${string}`>;

/** The ids `sendTransactionalEmail` takes. `EmailTemplate` in `lib/email.ts` aliases it. */
export type TransactionalEmailId = Exclude<EmailNotificationId, DigestNotificationId>;

/** The attestation sweep's ids: its `notification.sent` ledger rows name one of these. */
export type AttestationNotificationId = Extract<EmailNotificationId, `attestation-${string}`>;

/** Portal-only `notification.sent` rows. */
export type PortalNotificationId = NotificationIdFor<'portal'>;

/** The contest and protest events of the portal feed. */
export type ContestPortalNotificationId = Extract<PortalNotificationId, `portal-contest-${string}`>;

/** The ids an operator may pause (AECI-1224). */
export type PausableNotificationId = {
  [K in NotificationId]: NotificationRegistry[K]['pausable'] extends true ? K : never;
}[NotificationId];

/** Linear writes that notify the AECi team. */
export type LinearNotificationId = NotificationIdFor<'linear'>;

/** The entry for an id. */
export function getNotification<Id extends NotificationId>(id: Id): NotificationRegistry[Id] {
  return NOTIFICATIONS[id];
}
