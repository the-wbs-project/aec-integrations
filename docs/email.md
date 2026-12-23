# Email — transactional sends + magic-link sender (Resend)

Source of truth for AECi email. Governs `STAGE_1_SPEC.md` §11.1 (which originally
said "Loops" — see the decision below). Companion to `CICD_PLAN.md` (secret matrix)
and `AUTH_AND_RLS.md` §8 (the account-deletion erasure the confirmation email pairs
with).

## Provider decision (AECI-240 / Phase 7.5)

§11.1 originally specced **Loops**. The build standardized on **Resend** instead:

- The landing app already shipped a working, tested Resend integration
  (`apps/landing/src/services/email.ts`), so Resend was already the de-facto
  transactional provider and domain-auth (SPF/DKIM/DMARC) was already set up for it.
- Mailboxes are **Microsoft 365** (`@thewbsproject.com` / `@aecintegrations.com`).
- One provider, one verified domain, one mental model beats adding a second vendor.

No Loops client was ever written. The docs (§11.1, `AGENTS.md`, `CICD_PLAN.md`,
`API_CONTRACTS.md`) were corrected to Resend in this issue. This file is the
decision record; no separate ADR.

> **As-built note (2026-10-04, AECI-1161).** The `aecintegrations.com` zone moved to **The WBS Project** Cloudflare account at the cutover ([ADR 0036](./adr/0036-move-to-the-wbs-project-cloudflare-account.md)). The mail DNS records moved with it: the M365 MX, the Resend `send.` MX and SPF, `resend._domainkey` and `_dmarc`. Resend and Microsoft 365 did not move. Re-verified 2026-10-04: Resend shows the domain `verified` in `us-east-1`, and the DKIM value on the new zone matches Resend's byte for byte. Any "Cloudflare dashboard" step below means the WBS account.

## Architecture

- **Transport:** `apps/api/src/lib/email.ts` — a single Resend client in the API
  Worker. Modeled on `lib/toxicity.ts` (the canonical third-party-client posture):
  - **Never throws.** Every failure mode resolves to an `EmailOutcome`
    (`'sent' | 'failed' | 'unknown' | 'skipped' | 'suppressed' | 'duplicate' | 'paused'`).
    `failed` is a non-2xx from Resend, so the mail did not go. `unknown` is a timeout or a
    thrown call, so the mail may or may not have gone (AECI-1197 review). `suppressed` is
    the tier delivery policy below. `duplicate` is the send ledger's dedupe refusal, below.
    `paused` is an operator's sending switch (AECI-1224, §Sending switches below).
  - **Fire-and-forget.** Every call site dispatches via `ctx.waitUntil` so a send
    never blocks (or fails) the action that triggered it (§11.1).
  - **Fail-open / absent-key → `'skipped'`.** No `RESEND_API_KEY` (or no
    `EMAIL_FROM`, or an unresolved recipient) is a silent skip — the expected
    local `dev:bound` state, mirroring `ANTHROPIC_API_KEY` /
    `LINEAR_API_KEY`.
  - `POST https://api.resend.com/emails` (Bearer auth, `from/to/subject/text/html`,
    `AbortSignal.timeout`). A keyed send adds Resend's `Idempotency-Key` header, below.
  - **Operator blind copy.** Both transports (`sendTransactionalEmail` and the cron
    `sendEmail`) add a Resend `bcc` from the `EMAIL_BCC` var when it is set. **`EMAIL_BCC` is unset on every
    tier since AECI-1220**, so no send carries a `bcc` today (§Secrets & vars says why and how to
    turn it back on). The code path stays. The point of it is to see exactly what users
    receive. The exceptions are `attestation-digest`, below, and `claim-confirm` (AECI-1435),
    whose body holds a single-use link: a copy would be a second working link, so the send
    sets `withholdOperatorCopy` and never carries a `bcc`. A paused support-copy
    switch drops the `bcc` from every send (AECI-1224, §Sending switches). An address already in `to` is not copied again. The magic-link
    email is not covered: Supabase sends it over SMTP, outside this code (see
    §Magic-link sender below).
  - **Separate copy for unsubscribable sends.** A send with a `List-Unsubscribe`
    header never gets a `bcc`. Today that is `mailing-list-welcome` and
    `attestation-digest`. The digest passes no `operatorCopy`, so the operator gets no
    copy of it at all. A `bcc` is
    the same message, so the operator's copy would carry the subscriber's one-click
    opt-out, and Outlook's Unsubscribe button on it would remove the real subscriber.
    Instead, after the subscriber's send succeeds, `sendOperatorCopy` sends a second
    message to the `EMAIL_BCC` list. Its subject is `COPY: ` plus the original. It
    has no unsubscribe headers. Its body is the same template rendered with the dud
    token `operator-copy`, which matches no subscriber, so the link is inert. The copy
    is not counted in `aeci.email.send`, and a failed copy only warns. No copy goes
    out when the subscriber's send fails. A paused support-copy switch skips it too, and
    writes a `paused` ledger row per copy address instead (AECI-1224).
  - **Attachments (AECI-1620).** `SendInput.attachments` (`{ filename, content, contentType }[]`,
    content in base64 from `bytesToBase64`, which encodes in chunks so a 5 MB file cannot overflow
    the stack) goes to Resend as `attachments`, each with its `content_type`. Every notice PDF
    sends `application/pdf` (`PDF_CONTENT_TYPE`, AECI-1992): without it Resend labelled the file
    `application/octet-stream`, and a mail app may not offer to preview it. It is inside the request body, so the `Idempotency-Key` body
    hash covers it. A send with an attachment waits 30 seconds for Resend instead of 5. It never
    carries a `bcc`, for the same reason an unsubscribable send does not: a blind copy is the same
    message and would carry the file. When the template passes an `operatorCopy`, the separate
    `COPY:` goes after the recipient's send lands, and it never carries the attachment. Today the
    senders are `legal-terms-change`, `legal-account-change` (AECI-1637) and
    `entitlement-expiring` when it carries a new Managed Plan Agreement version (AECI-1690). The
    two legal notices pass no `operatorCopy`, so they copy no one. `entitlement-expiring` passes
    `entitlement-expiring-operator-copy`.
  - **Resend tags (AECI-1222).** Every Resend call carries `tags`: `tier` (`tierLabel(env)`)
    and `notification_id` (the registry id). That covers the transactional send, the operator
    `COPY:` (under its own `-operator-copy` id) and the digest `sendEmail`. A BCC copy rides
    the same message, so it carries the same tags. The values are sanitized to Resend's tag
    charset (`[A-Za-z0-9_-]`, at most 256) by `lib/notifications/resend-tags.ts`. Today's
    tier labels and registry ids pass unchanged. The delivery webhook below depends on them.
    Because the tags are in the request body, they are also inside the `Idempotency-Key`
    body hash. A keyed retry that straddles the deploy which added them gets a new key.
  - **Send ledger (AECI-1202).** Every send writes `notification_sends` rows
    (`DATABASE_SCHEMA.md` §9.9), one per addressed recipient, through
    `lib/notifications/send-ledger.ts`. The Resend response body is now read on a 2xx:
    its `{ "id": … }` is stored as `provider_message_id`. A body that does not parse
    still counts as `sent`, with a null id. Every non-2xx body is still drained or read,
    so no connection is held (AECI-666).
    - `sendTransactionalEmail` reserves a `sending` row before the Resend call and
      settles it to `sent`, `failed` or `unknown` after. A `skipped` or `suppressed` send gets one
      settled row. The registry id is `notification_id`.
    - `SendInput.dedupeKey` (optional) is the at-most-once guard. A key already held
      returns `'duplicate'` with no Resend call and no operator copy, and writes a
      `duplicate` row. A `failed` send (Resend answered non-2xx) releases its key. An
      `unknown` send (a timeout or a thrown call, AECI-1197 review) keeps it, because the
      request may have reached Resend and a retry would then mail twice. A crash mid-send
      keeps it too. The caller builds the key, because only the caller knows what "the
      same event" means. The keys in use (AECI-1203, AECI-1204, AECI-1205):

      | Template | Key | Effect |
      |---|---|---|
      | `claim-submitted-alert` | `claim-submitted-alert:{requestId}`, shared by the submit and the reconcile sweep | At most one claim alert per request. The sweep's send goes out only when Resend refused the submit's |
      | `review-approved`, `review-rejected` | `review-decision:{reviewId}` (shared) | One decision email per review |
      | `review-update-approved`, `review-update-rejected` | `review-update-decision:{updateId}` (shared, AECI-1613) | One decision email per update |
      | `review-removed` | `review-removed:{reviewId}` (AECI-2331) | One removal email per review. Its own key, because the approve email holds the decision key |
      | `review-withdrawn` | `review-withdrawn:{reviewId}` (AECI-2339) | One withdrawal confirmation per review. Its own key, because the approve email holds the decision key |
      | `review-update-removed` | `review-update-removed:{updateId}` (AECI-2331) | One removal email per update |
      | `correction-decided` | `correction-decided:{requestId}` (AECI-1948) | One outcome email per correction. A lost two-admin race sends nothing, because the UPDATE returned no row |
      | `stuck-request-alert` | `stuck-request-alert:{requestId}:{bandIndex}` | One email per band |
      | `seat-login-refused-alert` | `seat-login-refused-alert:{userId}:{YYYY-MM-DD}` (AECI-2405) | One alert per refused account per UTC day |
      | `stale-claim-ticket-alert` | `stale-claim-ticket-alert:{requestId}:{bandIndex}` | One email per band |
      | `mailing-list-welcome` | `mailing-list-welcome:{recipientHash}:{YYYY-MM}` | One welcome per address per UTC month |
      | `landing-signup` | `landing-signup:{recipientHash}:{YYYY-MM}` | One signup alert per address per UTC month |
      | `attestation-digest` | `attestation-digest:{vendorId}:{profileId}:{YYYY-MM-DD}` | One digest per seat per day |
      | `attestation-ops-digest` | `attestation-ops-digest:{YYYY-MM-DD}:{hash prefix}` | One digest per ops address per day |
      | `protest-submitted-alert` | `protest-submitted-alert:{contestId}:{protestedAt}` | One alert per protest |
      | `contest-protest-opened` | `contest-protest-opened:{contestId}:{protestedAt}:{profileId}` | One email per seat per protest |
      | `contest-protest-reply-reminder` | `contest-protest-reply-reminder:{contestId}:{protestedAt}:{profileId}` | One reminder per seat per protest |
      | `contest-declined-protest-window` | `contest-declined-protest-window:{contestId}:{profileId}` | One email per seat per declined contest |
      | `contest-submitted-owner` | `contest-submitted-owner:{contestId}:{profileId}` | One email per owner seat per owner-routed contest (AECI-1942) |
      | `pair-report-submitted-owner` | `pair-report-submitted-owner:{reportId}:{profileId}` | One email per owner seat per owner-routed Sync Service data flow report (AECI-2229) |
      | `claim-owner-review` | `claim-owner-review:{requestId}:{profileId}` | One email per owner seat per routed claim (AECI-1368). A per-vendor per-day count of routed claims also stops the fan-out past 5 |
      | `claim-owner-fallback-alert` | `claim-owner-fallback-alert:{sorted requestIds}` | One digest per fallback run (AECI-1368). The run clears what it reported, so a second run sends nothing |
      | `claim-owner-review-reminder` | `claim-owner-review-reminder:{requestId}:{profileId}` | One reminder per owner seat per routed claim (AECI-1513). Sent only to an owner whose `claim-owner-review` key is held |
      | `license-unassigned-reminder` | `license-unassigned-reminder:{billingAccountId}:{grantDay}:{profileId}` | One reminder per owner seat per billing account per grant day (AECI-1512) |
      | `vendor-claim-nudge` | `vendor-claim-nudge:{profileId}` | Once per account, ever (AECI-1305). Only accounts 3 to 365 days old are scanned, so the key outlives the 400-day ledger prune |
      | `legal-terms-change` | `legal-terms-change:{document}:{version}:{vendorId}:{recipientHash}` | One notice per address per company per version (AECI-1620). The company id is there on purpose: a billing email shared by two companies gets one notice for each. A queue retry or an admin re-send reaches only addresses whose send failed |
      | `legal-account-change` | `legal-account-change:{document}:{version}:{profileId}` | One notice per account per version (AECI-1637). The key is the account, not the address, because the audience is every unbanned account and each has one sign-in email. A queue retry or an admin re-send reaches only accounts whose send failed, and a re-send skips every account already `delivered` |
      | `legal-first-effective` | `legal-first-effective:{YYYY-MM-DD}:{profileId}` | One notice per account per effective moment (AECI-1870, ruling 69). The day covers every document whose first in-force version took effect then. The job's `first_effective_notice_enqueued_at` marker stops a second fan-out, and a queue retry reaches only accounts whose send failed |

      The two band alerts are digests. Their key lists every row as
      `{requestId}:{bandIndex}`, sorted and joined by `,` (`bandDigestKey`,
      `lib/alert-bands.ts`). `bandIndex` is 0 for the first band, 1 for the second, then
      one more per daily boundary past the last band.
    - **`Idempotency-Key` (AECI-1197 review).** Every keyed transactional send also
      sends Resend's `Idempotency-Key` header, built by `resendIdempotencyKey`. The value is
      `{tier}:{dedupeKey}:{body hash}`. The tier is there because every tier sends from one
      Resend account and keys are account-wide. The body hash is the first 16 hex of the
      SHA-256 of the request body. A value over 256 characters, or outside printable ASCII, is sent as its
      SHA-256 hex. Resend's own docs
      (`https://resend.com/docs/dashboard/emails/idempotency-keys`, read 2026-10-01): up to
      256 characters, kept 24 hours, a repeat with the same body returns the first id
      without mailing, a repeat with a different body is a 409. The header goes on whether the
      ledger is up or down, because Resend dedupes only when both attempts carry the same
      key. An identical retry across a ledger outage is stopped by Resend. A re-send with a
      changed body after a refused send (as with the claim alert's sweep send) gets a new
      key, so it never meets a 409. The cost: a changed-body retry across a ledger outage
      can mail twice (ADR 0038, Consequences).
    - The digest `sendEmail` makes one Resend call and writes one row per recipient,
      sharing the id. A thrown call writes `unknown` rows. It reads `DB` from its env. The cron passes its whole `Env`.
    - The operator copy gets one row per operator address under its own registry id.
      A BCC copy gets no row.
    - A ledger DB error logs a warning and the mail still goes. Every caller sends inside
      `waitUntil` or a cron, so the ledger adds no latency to a route response.
    - The address is never stored. `recipient_hash` is the same unsalted SHA-256 the
      suppression log uses, so "what did we send to X" is a hash of X and an index seek.
      Unsalted means linkable: it is a pseudonymous identifier and personal data, kept
      400 days (`DATABASE_SCHEMA.md` §9.9).
- **Observability:** every attempt emits `aeci.email.send` (count) tagged
  `outcome:sent|failed|unknown|skipped|suppressed|duplicate` + `template:<id>`; failures also
  `warn` with `source: 'email'`. Telemetry is wrapped so it can never turn a send into a
  throw. Since AECI-1202 the send ledger above is the durable per-send record, and the
  telemetry is the aggregate view. The ledger fails open too, so on a database outage the
  telemetry is again the only evidence a send was attempted. That backstop is
  **PostHog** (ADR 0024; the Datadog leg was removed at AECI-651). Whichever
  console you are in, the query is the same shape: the `aeci.email.send` count broken
  down by `outcome` and `template`.
  **Alerts (AECI-1206):** `email-failure-rate`, `email-volume-spike` and
  `email-suppressed-in-production` watch this metric in production. Thresholds and their
  basis are in `docs/OBSERVABILITY.md` §Alerts. The failure-rate alert counts `unknown`
  as failed.
- **Recipient emails** for reviewers come from `fetchAuthUserEmails()`
  (`lib/supabase-admin.ts`, the GoTrue Admin API) — the app database has no `auth.users` (ADR
  0016). The submission email uses the verified `session.email` directly; the
  account-deletion email captures `session.email` **before** the `auth.users` row
  is erased. Note this lookup needs `SUPABASE_SERVICE_ROLE_KEY`, which CI pushes to
  the API Worker on staging, demo and production (AECI-530). It still resolves to
  `null` on **local dev**, where the key is absent by design
  (`AUTH_AND_RLS.md` §3.1).

## Link tagging (AECI-1209)

Every link in a transactional email that points at our own site carries three params:

| Param | Value | Read by |
|---|---|---|
| `utm_source` | `email` | the arrival beacon |
| `utm_campaign` | the registry id of the template, for example `claim-approved` | the arrival beacon |
| `n` | the `notification_sends.id` of this one send (§Send ledger above) | the arrival beacon |

A signed-in user who lands on a tagged link sends `POST /api/activity/arrival` once the app
hydrates. The beacon writes the three values onto that day's `user_activity_daily` row
(AECI-1208, `DATABASE_SCHEMA.md` §9.11). A signed-out click on a portal, admin or account link
is bounced through sign-in, and the bounce carries the three params through, and nothing
else. The first arrival of the day wins.

**How it works.** `lib/notifications/link-tag.ts` holds the one tagger, `tagLink(url)`.

1. `sendTransactionalEmail` reserves the ledger row first. A duplicate stops here, with no
   render and no fetch.
2. It builds a tagger from the template id and the reserved row id, and calls the
   template's `render(link)` callback with it.
3. Each template passes every site URL it builds through `link(...)`: the CTA, linked table
   values, the pair-page rows, and the inline links inside blocks.
4. The layout then escapes each URL once. So the button, its Outlook VML twin, the
   pasteable URL row and the text part all show the same tagged URL.

Tagging at render time is deliberate. A rewrite of the finished HTML would meet escaped
`&amp;` hrefs, two copies of each CTA, and URLs shown as visible text.

**Rules.**

- Only URLs on the `PUBLIC_SITE_URL` origin are tagged. Without `PUBLIC_SITE_URL` nothing is.
- Tagging is idempotent. A second pass gives the same URL. Other query params and the
  fragment are kept.
- A recorded URL that we did not build stays as it came. That is the `Referrer` row of the
  `landing-signup` and `landing-feedback` alerts, which reports where a visitor came from.

**Never tagged.** The tagger refuses these whoever calls it:

- `/api/*`. This covers `/api/unsubscribe`, `/api/notifications/nudges/mute` and
  `/api/notifications/marketing/mute`, the `List-Unsubscribe` one-click targets. Headers are
  never passed through the tagger anyway.
- The opt-out pages: `/unsubscribe?token=` in the mailing-list welcome,
  `/notifications/mute?token=` in the attestation digest footer, and
  `/notifications/mute?token=&list=marketing` in the `vendor-claim-nudge` footer (AECI-1305).
  An opt-out click is not an arrival.
- `mailto:` links, and every other off-origin URL. That includes the Linear permalinks and
  the claimant's LinkedIn URL in operator alerts.
- Image sources. The logo is on the production origin, but it is an `<img src>`, never a link.

**When there is no `n`.**

- The ledger write failed open. The links keep `utm_source` and `utm_campaign` and omit
  `n`. The send is never blocked.
- The operator copy of `mailing-list-welcome` (`sendOperatorCopy`). It is one Resend call
  to the whole `EMAIL_BCC` list, and its ledger rows are written after the send. Its links
  carry `utm_campaign=mailing-list-welcome-operator-copy` and no `n`.

**`Idempotency-Key` ignores `n`.** Each attempt reserves its own row, so each attempt's `n`
differs. An attempt during a ledger outage has none. So the key hashes the body rendered
without `n`. An identical retry across a ledger outage still dedupes at Resend.

**BCC copies carry the recipient's tag.** A `bcc` is the same message as the recipient's.
So when the operator clicks a link in the support inbox copy, the beacon records the
recipient's `n` on **the operator's own** activity row. That row has role `admin`, and
reports filter admin rows out. The vendor's numbers stay clean. AECI-1220 turned `EMAIL_BCC` off on every tier, so today there is no such copy. The rule applies again if it is set.

**Out of scope.**

- The two cron digests (§Cron digests). They go through `sendEmail`, with several recipients
  per Resend call, and contain no site links today. A link added to one later would need a
  per-recipient send before it could carry `n`.
- The Supabase sign-in email (§Magic-link sender). It is a sign-in step, not a notification,
  and its link is a Supabase verify URL. Decision 6 of the AECI-1207 plan, 2026-10-02.

**Tests.** `lib/email-link-tags.spec.ts` renders every `EmailTemplate` id from a fixture.
It checks every URL in the HTML, the VML and the text part, and fails on a template that has
no fixture. `lib/notifications/link-tag.spec.ts` covers `tagLink` itself. The cache side,
where `n` must not fork an edge entry, is in `docs/CACHE_STRATEGY.md` §4a.

## Tier delivery policy (AECI-1198)

**The rule: an email to an outside recipient reaches its inbox from production only.**
Staging delivers every email to the support inbox instead. Demo and local send
only to internal addresses and suppress the rest.

Why it exists. Every tier shares one Supabase auth project, so staging and demo resolve
real vendor seat addresses. Staging, demo and agent workspaces also hold a live
`RESEND_API_KEY`. Without this gate, a staging sweep emails real vendors.

How it works. The policy is `apps/api/src/lib/notifications/delivery-policy.ts`. Both
transports in `lib/email.ts` apply it before they call Resend.

| | Production | Staging | Demo, local, missing or unknown `ENV` |
|---|---|---|---|
| Who counts as this tier | `ENV` is exactly `production` | `ENV` is exactly `staging` | `development`, `demo`, a missing `ENV`, or any unknown value |
| Outside recipient | Sent | Sent to `support@aecintegrations.com` instead | Suppressed. No Resend call. |
| Internal recipient | Sent | Sent to `support@aecintegrations.com` instead | Sent |
| A `production-only` notification | Sent | Suppressed, whatever the recipient | Suppressed, whatever the recipient |
| A `production-and-demo` notification | Sent | Suppressed, whatever the recipient | Sent on demo. Suppressed on the rest, whatever the recipient |
| `EMAIL_BCC` addresses | All copied | No blind copy. The operator `COPY:` is sent to the support inbox | Outside addresses dropped |
| Subject | Unchanged | `[staging → x@gmail.com] Your claim …` | Prefixed with the tier, e.g. `[demo] [AECi] New vendor claim: …`. Local dev sends `[development]` (it was `[preview]` until 2026-10-10, AECI-1268). |

- **The staging redirect (2026-10-09, ruled by Chris for the AECI-1103 dress rehearsal).**
  The rehearsal's test identities are gmail.com addresses. Under the allowlist their claim
  decisions, seat invites and nudges never arrived. So staging now delivers every app email
  to `support@aecintegrations.com`, whoever it was for. The rules:
  - **Staging only.** `isRedirectTier` is true when `ENV` is exactly `staging`. Every other
    non-production tier keeps the allowlist.
  - **The address is the code constant `STAGING_REDIRECT_RECIPIENT`**, not an env var, so a
    bad var cannot point staging mail at an outside inbox.
  - **The tier rule still wins.** `refusedByTierRule` runs first in both transports, so a
    `production-only` or `production-and-demo` entry is still suppressed on staging.
  - **The subject names the intended recipient**, bare and lowercased:
    `[staging → x@gmail.com] <subject>`. A send to several recipients lists them, joined by
    `, `. The inbox is internal, so the raw address in the mail is acceptable. Logs still
    carry only `recipientHash`.
  - **Only the envelope changes.** The `notification_sends` row, the dedupe key, the
    `Idempotency-Key`, the unsubscribe token and every tagged link are computed for the
    intended recipient, exactly as on production. A second send with the same dedupe key
    is still a `duplicate`. The outcome is `sent`, not `suppressed`, and `aeci.email.send`
    gets no extra tag: every staging send is redirected, so the tier already says so.
  - **One Resend call per production call.** A digest to several recipients stays one call,
    to the support inbox, with every intended address in the subject and one ledger row per
    intended address. Both cron digests are tier-limited today, so staging sends none.
  - **No blind copy on staging.** The envelope already goes to the support inbox, so a
    `bcc` would mail it twice. A blind copy writes no ledger row, so no row changes. The
    separate operator `COPY:` of an unsubscribable send still goes, to the support inbox,
    subject `[staging → <operator address>] COPY: …`, with its rows under the operator
    addresses. `EMAIL_BCC` is unset on every tier today, so neither path fires.
  - **The unsubscribe header and link still work.** They carry the intended recipient's
    token. Clicking one in the support inbox opts that staging recipient out.
  - **Delivery webhooks.** A staging event names the support inbox, not the recipient. When
    it names that one address, `recordDeliveryEvent` reads the recipient from the ledger
    rows for the message id instead (§Delivery webhooks).
- **The `production-only` rule (AECI-1220).** A registry entry with `envRule: 'production-only'`
  is operator email that sends from production alone, to anyone. Every other tier suppresses
  it, even to an internal address. `refusedByTierRule` in `delivery-policy.ts` decides, and
  both transports in `lib/email.ts` call it before the recipient filter. A refused send
  returns `'suppressed'`, writes one `notification_sends` row per recipient with outcome
  `suppressed`, and logs `email: suppressed — this notification does not send on <tier>`.
  Two entries carry it: `digest-analytics` and `stale-claim-ticket-alert`. Their content is
  only true of production: real traffic and real vendors waiting. The sibling rule
  `production-and-demo` also sends on demo. `digest-data-quality` carries it, because demo
  holds a promoted catalog worth checking and staging holds synthetic data. It replaced unsetting a recipient var per tier, which
  stopped working once one `SUPPORT_EMAIL` named the inbox everywhere. Every other
  operator alert stays `any-tier`.
- **The allowlist is two domains:** `thewbsproject.com` and `aecintegrations.com`. It
  applies on every non-production tier but staging. It is
  the code constant `INTERNAL_RECIPIENT_DOMAINS`, not an env var, so a bad var cannot
  widen it. The match is exact on the part after the last `@`, case-insensitive. A
  subdomain such as `mail.thewbsproject.com` is outside. So are lookalikes such as
  `evilthewbsproject.com`.
- **One address per value (AECI-1197 review).** Resend reads a `to` string as a list, so a
  value that hides a second address would mail it. A value is outside when it has a `,` or
  `;`, whitespace inside the address, more than one `@` in the address, more than one `<`
  or `>`, or an `@` outside the angle brackets. `x@gmail.com,support@aecintegrations.com`
  and `"a@x.com"@aecintegrations.com` are both suppressed.
- **Fail closed.** A missing or unknown `ENV` is non-production, never staging. Its subject
  prefix is `[non-production]`, and it keeps the allowlist.
- **What a suppressed send leaves.** `sendTransactionalEmail` returns `'suppressed'` and
  counts `aeci.email.send` with `outcome:suppressed`. It writes a `console.warn` with the
  template, the tier and `recipientHash`. The hash is an unsalted SHA-256 of the trimmed,
  lowercased address (`lib/hash.ts`). The raw address is never logged. A suppressed
  recipient gets no operator `COPY:` either.
- **The cron `sendEmail` transport** filters its `to` list. It sends to whoever is left
  and returns `'suppressed'` only when nobody is left. It logs the same hash for each
  dropped address, with the digest's registry id as `template` (AECI-1199).
- **How callers treat `suppressed`.** It never counts as delivered. The attestation
  sweep treats a seat whose send was `suppressed` like a muted seat. If every seat was
  muted or suppressed, it writes the portal row and counts the finding `portal-only`, since
  AECI-1204. A mix of suppressed and failed sends writes no row. The entitlement sweep
  counts it per channel and does not stamp the fence. The analytics digest records a
  `skipped` job run.
- **Linear noise on non-production tiers.** `LINEAR_API_KEY` is set on production only.
  So on any other tier without the key, the reconciliation sweep skips the
  `stuck-request-alert` email. The metric and the error log still fire. The
  `claim-submitted-alert` row reads `not created, Linear is not configured on this tier`
  there, not the "sweep retries it" line.
- **Supabase sign-in mail is outside this gate.** Supabase sends the magic-link and
  invite emails itself, over the Resend SMTP relay (§Magic-link sender below). No code
  in this repo touches that path, so this policy cannot stop it. It also carries no Resend
  tags, which is how the delivery webhook tells it apart (§Delivery webhooks).
- **Testing a template on a non-production tier.** On staging, send it to anyone and read
  `support@aecintegrations.com`. On demo or locally, send it to an internal address. It
  arrives with the tier prefix.

### Operating notes (moved from CLAUDE.md, 2026-09-23)

- Lead capture (`feedback` and `mailing_list`) lives in the app database (AECI-257). It is written by `POST /api/feedback` and `POST /api/subscribe`.
- `sendTransactionalEmail` takes an optional `replyTo`, sent to Resend as `reply_to` (added by AECI-1279). The listing request alert and the claimant receipts use it today. The Managed plan inquiry form that first used it, and its two emails, were removed on 2026-10-19 (E8.1, AECI-1398).
- The caller is the shared mailing-list signup band in `apps/web`, through the SSR Worker's `/api/*` passthrough. The pre-launch `apps/landing` Worker was retired at the apex cutover (AECI-247/277).
- Unsubscribe (AECI-537) is a tokenized soft-delete through `POST /api/unsubscribe`, with the RFC 8058 one-click header.
- The `/unsubscribe` page confirms, then POSTs. A GET never mutates. The page is noindex and non-cacheable.

## Notification catalogue

**The list of everything AECi sends is [`docs/NOTIFICATIONS.md`](./NOTIFICATIONS.md).** It is
generated from the notification registry, `apps/api/src/lib/notifications/registry.ts`
(AECI-1199), by `pnpm docs:notifications`, and root `pnpm lint` fails when it is stale
(AECI-1200). It covers every channel: Resend email, the cron digests, the Supabase sign-in
email, vendor portal rows and Linear writes, plus the PostHog monitoring alerts. For each
entry it gives the trigger, audience, tier rule, dedupe, ledger, opt-out and governing doc.

This file keeps the transport, the house layout, the per-template copy notes below, secrets,
the magic-link sender and deliverability. To add an email, add its registry entry first, then
name the id at the sender, regenerate the catalogue, and add a row to §Template content notes.

## House layout (the shared shell)

**`apps/api/src/lib/email-layout.ts` is the standard every transactional email renders
into.** It exports `renderEmailHtml(layout)` and `renderEmailText(layout)` over one
`EmailLayout` object: `preheader`, `heading`, `blocks[]`, an optional `cta`, an optional
`note`.

It is a port of the sign-in email in `docs/email-templates/magic-link.html`, which was
the only brand-correct email in the product and the only one **not** sent by
`lib/email.ts`. What it carries:

| Element | Spec |
|---|---|
| Page background | `#F4F4F5` |
| Card | 600px max, `#FFFFFF`, `1px solid #D4D4D8`, `border-radius: 6px`, `overflow: hidden` |
| Preheader | Hidden `<div>` (`mso-hide: all`). The line the client shows in the message list |
| Logo band | Full-bleed Forest `#1E3A2F` `<td>`, the 300x49 banner image on a **transparent** field, `alt="AEC Integrations"` |
| Text wordmark | "AEC Integrations", 14px / 600, Forest, on the white card below the band |
| Heading | 22px / 600 / 1.3, `#0A0A0A` |
| Blocks | 15px / 1.6, `#52525B`. First block sits at 12px, later ones at 16px |
| Detail table | Optional `table` rows. Label 13px `#71717A` at `width="35%"`, value 14px `#0A0A0A`, rows separated by a 1px `#D4D4D8` hairline, no outer box. A value that is a bare `https://` URL renders as a Forest link, unless the row passes `{ plain: true }` as its third element. **Every vendor-written value that reaches another vendor must be `plain`** (AECI-1197 review): the contest emails' proposed value, value on record, integration name, protest reason (`Their reason`) and decline note (`Their note`). AECi must not hand one vendor a clickable link another vendor chose |
| Sections | Optional `sections`: the same table repeated under a 15px/600 `#0A0A0A` heading per item, for an alert about N things. Set `table` **or** `sections`, never both |
| CTA | Forest fill, `#FFFFFF` label, 6px radius, plus the `[if mso]` `v:roundrect` twin Outlook for Windows needs |
| Paste-able URL | Always rendered under a CTA. Corporate gateways strip buttons routinely |
| Hairline | 1px `#D4D4D8` |
| Note | 13px / 1.6, `#71717A` |
| Footer | Centered "AEC Integrations" wordmark and, on a second row, the operator's postal address (`OPERATOR_POSTAL_ADDRESS`), 12px, `#71717A`, outside the card. The text part ends with the same address |

Six rules the module holds, each because of a specific failure or requirement:

- **The logo URL is hardcoded to production** (`EMAIL_LOGO_URL`), never derived from
  `PUBLIC_SITE_URL`. Non-prod tiers sit behind Cloudflare Access (`docs/access.md`), so a
  staging-derived URL would 403 in the recipient's mail client and show nothing. It is a
  **PNG**, not an SVG, because Outlook and Gmail do not render SVG at all, which is why
  the already-served `monogram-light.svg` is unusable here. The asset is
  `apps/web/public/branding/email-logo-banner.png`; renaming or moving it breaks the
  header of every email already delivered.
- **That PNG's background is transparent, and has to stay transparent (AECI-924).** It
  shipped with a baked Forest field and the header rendered as two different greens the
  same day. A client applying a dark-mode transform shifts the band `<td>`'s CSS
  `#1E3A2F` (measured: to `#334D42`) and cannot touch pixels inside an image, so the logo
  sat in a darker rectangle of its own. `color-scheme: light only` is a hint those
  clients ignore. Alpha removes the seam, because whatever the band becomes shows
  through. A re-export with a background fill brings the two-tone header straight back.
- **The brand appears twice, as an image and as text.** The band's `<td>` carries the
  Forest fill and Bone `#F5F2EA` type styling so the alt text renders legibly *inside*
  the band when images are blocked, and the wordmark row repeats it on the card. An email
  that never names its sender in text reads as phishing, and this audience sits behind
  mail security that blocks images by default.
- **A CTA always ships its URL as paste-able text.** Same reason the sign-in email does.
- **There is no "The AEC Integrations team" sign-off.** The footer wordmark is what names
  the sender. Dropping it also removes an em dash, which PRODUCT.md bans and which the
  lint does not catch here (`eslint.config.base.mjs`'s em-dash rule is scoped to
  `apps/web`).
- **Every house-layout email carries the operator's postal address (AECI-1591).** CAN-SPAM
  requires a physical postal address in commercial email. Chris ruled (2026-11-03, AECI-308)
  that the house footer carries it on every email from this layout, transactional included:
  one rule, no per-template judgement. It is `OPERATOR_POSTAL_ADDRESS` in `email-layout.ts`, rendered as the footer's
  second row and as the last paragraph of the text part, and it must stay identical to the
  operator line in `/legal/privacy` and `/legal/terms`. Only the two cron digests are still
  off the house layout (§Migration status), and they are internal operator mail. Every
  email that reaches an external reader carries the address since AECI-1611 moved
  `account-deleted` and `mailing-list-welcome` (2026-11-06).

### The twin file

`docs/email-templates/magic-link.html` is the Supabase/GoTrue sign-in template. GoTrue
runs Go templates and cannot import TypeScript, so **the two are hand-kept twins: change
the shell in one and change it in the other in the same PR**, or the sign-in email drifts
from every other email. That file additionally has to be pasted into the Supabase
dashboard to take effect — into **two** slots, Magic Link and Confirm signup, per the
magic-link section below.

### Migration status

`claim-approved` was the first template on the layout (2026-09-14, AECI-914). AECI-924
then migrated **the whole claim-to-activation path**: `claim-submitted-alert`,
`claim-rejected`, `vendor-seat-invite`, `stuck-request-alert` and
`stale-claim-ticket-alert`. The `claim-denied` pair followed: the vendor counterparty
half (`attestation-claim-denied`) and the ops half (`attestation-ops-alert`) moved off
the legacy `toText`/`toHtml` and `opsText`/`opsTable` formatters onto the house layout.
**AECI-1204 (2026-10-01) then retired all five per-finding attestation ids** in favour of two
digests, `attestation-digest` and `attestation-ops-digest`, both on the house layout. The text
above about the older ids is history.
`landing-signup` followed on 2026-09-16: the lead-capture path's operator alert, whose
`Referrer` row now auto-links and whose CTA is `/admin/audience`, the screen equivalent
AECI-586 gave it. `landing-feedback` followed on 2026-09-18 with the same CTA, which
lands on that screen's Feedback inbox.
The review trio (`review-submitted`, `review-approved`, `review-rejected`) followed on
2026-09-29, moved together as a decision set, alongside the new `review-submitted-alert`.
**AECI-1611 (2026-11-06) moved the last two, `account-deleted` and `mailing-list-welcome`,**
so every external email carries the postal address. The welcome's directory link became its
CTA and its unsubscribe link became the note link, the shape `vendor-claim-nudge` uses. The
legacy `toText` / `toHtml` formatters, an unbranded `<body>` of `<p>` tags at an off-palette
`#27272a` with an em-dash sign-off, are **gone**. Every template `lib/email.ts` sends is now
on the house layout. Only the two cron digests are off it (below).

| Formatter | Templates | Count |
|---|---|---|
| **`renderEmailHtml` / `renderEmailText`** (house layout) | `review-submitted`, `review-approved`, `review-rejected`, `review-submitted-alert`, `review-update-submitted`, `review-update-submitted-alert`, `review-update-approved`, `review-update-rejected`, `review-removed`, `review-withdrawn`, `review-update-removed`, `claim-approved`, `claim-rejected`, `claim-submitted-alert`, `contest-submitted-alert`, `protest-submitted-alert`, `contest-protest-opened`, `contest-protest-reply-reminder`, `contest-declined-protest-window`, `contest-submitted-owner`, `pair-report-submitted-owner`, `vendor-seat-invite`, `stuck-request-alert`, `stale-claim-ticket-alert`, `attestation-digest`, `attestation-ops-digest`, `landing-signup`, `landing-feedback`, `vendor-review-published`, `listing-request-alert`, `claim-owner-review`, `claim-owner-fallback-alert`, `claim-received`, `claim-confirm`, `product-request-alert`, `product-request-decided`, `correction-decided`, `license-release-request-alert`, `entitlement-expiring`, `entitlement-expiring-admin`, `licenses-granted`, `license-grant-pending`, `license-grant-pending-reminder`, `managed-ended`, `vendor-suspended`, `vendor-suspension-lifted`, `vendor-terminated`, `claim-owner-review-reminder`, `license-unassigned-reminder`, `payment-failed`, `stripe-reconcile-alert`, `litigation-hold-reminder`, `thread-help-requested`, `vendor-claim-nudge`, `account-deleted`, `mailing-list-welcome`, `legal-terms-change`, `legal-account-change`, `legal-first-effective`, `seat-login-refused-alert` | 60 |

`opsSectionsText` / `opsSectionsHtml` are **gone**: the two templates that used them were
the last, and a dead private formatter is how the old shell comes back. `opsText` /
`opsTable` went the same way on 2026-10-16, when the subscription and billing set
(`entitlement-expiring`, `entitlement-expiring-admin`, `licenses-granted`,
`managed-ended`) moved onto the house layout together, the process rule below.

Migrating a reader-facing template means re-cutting its copy around a heading, short
blocks and **one** CTA, and it drops that template's sign-off. **The decision pair moves
together.** `claim-rejected` was migrated with no other reason than that
`claim-approved` had been: one claimant getting a branded approval and an unbranded
rejection reads as carelessness exactly where they are being told no. It is also the
worked example of a migration with **no** CTA, since the layout's button is optional and
a rejection has no action the §9 AC permits.

**The operator alerts are no longer a separate question.** AECI-914 left all seven on
`opsTable` on the argument that a data table for one reader is not a brand surface.
AECI-924 rejected that. What made the migration possible is the layout's optional
`table` and `sections`: an operator alert is a dozen labelled facts, or N groups of them,
and until then the shell could only carry prose. Migrating the remaining ones is now
mechanical — move the rows into `table`, promote the one actionable link to the `cta`,
and leave the plain-text part alone, since `renderEmailText` emits exactly the
`Key: value` block `opsText` did. The `attestation-ops-alert` migration (since replaced by `attestation-ops-digest`) followed this
pattern: the facts moved into `table`, the pair-page URL auto-links as a row value, and
there is no CTA because the action (correcting curation) happens in the review app, not
on a page the email can link to.

**Migrate by process, not by formatter.** AECI-924 took the claim path end to end
(intake alert, both decision emails, the seat invite, and the two escalations) rather
than every `opsTable` caller, because what a person actually experiences is one journey,
not one rendering function. The `claim-denied` pair extended that to the attestation
sweep's denial path: the vendor counterparty nudge and its ops copy moved together,
because a denying vendor's in-portal acknowledgement says the other vendor is told on
the next daily check, and the email that tells them has to read as the same product.
No template is left on `opsText`. Both lead-capture alerts have migrated.

The two cron digests are still unmigrated and are a larger job: `lib/analytics-digest.ts`
carries its own 640px card and its own `#2e4a3d` accent, which is not a DESIGN.md token.

## Template content notes

What each transactional email says and how it renders: subject, layout, CTA, and what it
deliberately leaves out. Who gets it, what triggers it, its dedupe and its tier rule are in
[`docs/NOTIFICATIONS.md`](./NOTIFICATIONS.md), generated from the registry. The vendor portal
rows that send no email are listed there too.

**Corrected 2026-09-23 (AECI-1108):** the `claim-approved`, `claim-rejected` and `vendor-seat-invite` rows now state their subject lines, as their siblings do. The subjects are quoted from `apps/api/src/lib/email.ts`.

| `template` id | Content and design notes |
|---|---|
| `review-submitted` | Subject: `Your review of ${product} is in moderation`. House layout since 2026-09-29. Names the product in subject and heading, and repeats the submission as a detail table: ratings, headline, a 400-character excerpt of the body, and role, firm, years and recommendation when given. The CTA is the product page when `PUBLIC_SITE_URL` is set. |
| `review-submitted-alert` | Subject: `[AECi] New review to moderate: ${product}`. Operator alert that a review is waiting, so moderation does not depend on someone opening `/admin/reviews`. House layout. The table carries the reviewer's email, the full review, the toxicity score (`not scored` when the classifier failed open), the review id, the deployment host and the listing. The single CTA is `/admin/reviews`. Recipient `SUPPORT_EMAIL` (since AECI-1220). Absent → `skipped`, and the queue stays the durable record. |
| `review-approved` | House layout since 2026-09-29. CTA "View your review" to `/products/{slug}` when `PUBLIC_SITE_URL` set. Shares the `review-decision:{reviewId}` key with `review-rejected` (AECI-1203), so a reviewer gets one decision email. Two admins racing on one review: the loser's batch rolls back on a `changes()` sentinel, it answers `409 REVIEW_ALREADY_MODERATED`, and it sends nothing. |
| `review-rejected` | House layout since 2026-09-29. Subject "Your review of {product} was not published". Includes the moderator's reason. Since AECI-1257 the copy does not invite a resubmission: a rejected review is still the reviewer's one review of that product, and reviews cannot be edited. CTA "Read the review guidelines" when `PUBLIC_SITE_URL` set. Same key and race rule as `review-approved`. An approved review can take a dated update (AECI-1613), but a rejected one cannot, so this copy stays true. Not sent when a ban rejects the review (`reject_pending`, AECI-1949, ruling 1 of 2026-11-26). |
| `review-removed` | **AECI-2331** (ruling 79). Subject: `Your review of ${product} was removed`. House layout. Sent after commit when an admin removes a published review (`ADMIN_PANEL_SPEC.md` §5.21). Names the review by product and title, says it was removed and no longer appears on the product page, and gives the moderator's reason as "Moderator note". Reply-to is `SUPPORT_EMAIL`, and only then does it say "If you have a question, reply to this email." It promises no appeal. CTA "Read the review guidelines" when `PUBLIC_SITE_URL` is set. Key `review-removed:{reviewId}`, its own because the approve email holds `review-decision:{reviewId}`. A deleted account or no address is `skipped`, and the removal still succeeds. The Review Guidelines promise it: "When we remove a published review, we tell you why." |
| `review-update-submitted` | **AECI-1613** (`STAGE_1_SPEC.md` §4.7a). The reviewer's receipt for an update to a published review. Subject: `Your review update for ${product} is in moderation`. House layout. Says the update is in moderation, that we check every update by hand, and that once approved it shows under the review with its own date while the original stays as it is. The table: product, the review's headline, the new overall and onboarding ratings (`n of 5`) or "Ratings: Unchanged", and a 400-character excerpt of the update. CTA "View {product}" when `PUBLIC_SITE_URL` is set. |
| `review-update-submitted-alert` | **AECI-1613.** Operator alert that an update is waiting. Subject: `[AECi] New review update to moderate: ${product}`. House layout. The table carries the reviewer's email, the review's headline, the ratings, the full update, the toxicity score (`not scored` when the classifier failed open), the update and review ids, the deployment host and the listing. The single CTA is "Open the review updates queue", `/admin/review-updates`. Recipient `SUPPORT_EMAIL`. Absent → `skipped`, and the queue stays the durable record. |
| `review-update-approved` | **AECI-1613.** Subject: `Your review update for ${product} is now live`. House layout. Says the update is published under the original review with its own date. CTA "View your review" to `/products/{slug}` when `PUBLIC_SITE_URL` is set. Shares the `review-update-decision:{updateId}` key with `review-update-rejected`. The loser of a moderation race (`409 REVIEW_UPDATE_WRONG_STATE`) sends nothing. |
| `review-update-rejected` | **AECI-1613.** Subject: `Your review update for ${product} was not published`. House layout. Carries the moderator's reason, then says the original review is still published, unchanged, and that a new update can be added from the account page. CTA "Read the review guidelines" when `PUBLIC_SITE_URL` is set. Same key and race rule as `review-update-approved`. A later removal sends `review-update-removed`. Also sent, after commit, for each pending update a ban rejects (`reject_pending`, AECI-1949, ruling 1a of 2026-11-26). The Review Guidelines promise to say why an update was declined, and a banned person cannot open `/account`. That email carries the fixed `BAN_REJECTION_REASON`, never the operator's ban reason, on the same `review-update-decision:{updateId}` key. It drops the sentence about adding a new update from the account page (`afterBan`), because a banned person cannot open it. A failed send warns and is swallowed. |
| `review-withdrawn` | **AECI-2339** (ruling 83). Subject: `Your review of ${product} was withdrawn`. House layout. Sent after commit when an admin withdraws a pending or published review at the reviewer's request (`ADMIN_PANEL_SPEC.md` §5.21). Names the review by product and title and says it was withdrawn as they asked. For a published review it adds that the review no longer appears on the product page or in its ratings. It gives no reason and never shows the operator's note. It says a record is kept unpublished and that the reviewer cannot post a new review of the product. Reply-to is `SUPPORT_EMAIL`, and only then does it say "If you did not ask for this, reply to this email." CTA "Read the review guidelines" when `PUBLIC_SITE_URL` is set. Key `review-withdrawn:{reviewId}`. A deleted account or no address is `skipped`, and the withdrawal still succeeds. The Review Guidelines promise the withdrawal in "Withdrawing your review". |
| `review-update-removed` | **AECI-2331.** Subject: `Your review update for ${product} was removed`. House layout. Sent after commit when an admin removes a published update. Names the review by product and title, says the update was removed, and gives the moderator's reason. Says the original review is still published, unchanged, only when the review is still `approved`. Reply-to is `SUPPORT_EMAIL`, and only then does it say the reviewer can reply. Promises no appeal. CTA "Read the review guidelines" when `PUBLIC_SITE_URL` is set. Key `review-update-removed:{updateId}`. An anonymized reviewer or no address is `skipped`. A failed send never undoes the removal. |
| `vendor-review-published` | **AECI-1180** (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.12). To every unbanned `vendor_admin` seat of every owning vendor (each vendor in `product_vendors`, primary or not), on every plan, after a review approve commits. Subject: `New review of ${product} on AEC Integrations`. House layout. Says a new review was approved and is published, then a table with the headline (quoted, rendered `plain` because it is the reviewer's text), the overall rating and the onboarding rating, `n of 5`. No reviewer data. CTA "Read the review" to `/vendor/{vendorSlug}/products/{productSlug}/reviews` (§11c.16), omitted when `PUBLIC_SITE_URL` is unset. One message per seat, keyed `vendor-review-published:{reviewId}:{profileId}`, so a replayed approve is a `duplicate`. The loser of a moderation race (`409 REVIEW_ALREADY_MODERATED`) sends nothing. Vendors fan out under `mapWithConcurrency(…, WORKER_CONNECTION_LIMIT, …)` and a vendor's seats send in sequence. A failure warns and never changes the moderation response. The `portal-review` feed row is written in the approve batch whether or not any email goes. The attestation nudge mute does not cover it. |
| `account-deleted` | GDPR confirmation. Subject and heading: `Your AEC Integrations account has been deleted`. House layout since AECI-1611, with no CTA, because there is no account left to act on. |
| `mailing-list-welcome` | Subscriber welcome / first touch (AECI-327). Links to `/products` when `PUBLIC_SITE_URL` set. **Promises no future mail since AECI-1205.** No newsletter sender exists, so no line says "We'll also email you as new tools and reviews land". **House layout since AECI-1611:** heading `Welcome to AEC Integrations`, CTA "Browse the directory" to `/products`, and the small print reads "You are on the AEC Integrations mailing list." with an "Unsubscribe" note link. No host means no CTA, and no host or token means no small print. The unsubscribe mechanics are unchanged. Not sent on the still-active already-listed no-op. **Once per address per UTC calendar month** (AECI-1203): an unsubscribe then resubscribe in the same month re-activates the row but sends no second welcome, and no operator `COPY:`. Before that it re-welcomed every time. Sibling of the operator `landing-signup` alert. Unsubscribe (AECI-537): with a public host + the subscriber's token, the note link and `List-Unsubscribe` header point at the tokenized `/unsubscribe` flow and set RFC 8058 one-click (`List-Unsubscribe-Post`). Without them there is no opt-out line and no header. That happens only on local dev. Since AECI-1220 there is no `unsubscribe@` mailto fallback (see List-Unsubscribe section below). The one marketing email to accounts, `vendor-claim-nudge` (AECI-1305), honours a mailing-list unsubscribe: an address that left the list never gets it. |
| `stuck-request-alert` | §6.2 persistent-failure digest. **On the house layout since AECI-924**, through the layout's `sections` (added for this shape), one section per stuck request, carrying the failure **cause** and its plain-English gloss, whether a retry actually ran, and the listing link when `PUBLIC_SITE_URL` is set. `/admin/requests` was a row repeated in every section and is now the single CTA, which is honest because the queue is one page whatever N is. The cause gloss joins with a colon, not the em dash it used to. The subject names the cause when every row shares one, e.g. `[AECi] 1 request stuck in the Linear pipeline (no_api_key)`. **Band-throttled since AECI-854** — one email at 60 min, one at 6 h, then one a day, not one per 15-minute sweep. Unthrottled it sent 96 a day per stuck row, against the same Resend account the Supabase magic-link sender uses, which is a sign-in hazard and not just noise. The `persistent_failure` metric and error log are deliberately **not** throttled. **Not sent on a non-production tier without `LINEAR_API_KEY`** (AECI-1198): the key is production-only, so every request there is stuck by design and the email was daily noise. The metric and error log still fire. **Keyed per row and band since AECI-1203**, because the bands are stateless and a queue retry or a double cron tick in one window crossed the same band twice. The key is `stuck-request-alert:{requestId}:{bandIndex}`, one pair per row in the digest. |
| `landing-signup` | Operator "new mailing-list signup" (AECI-247/277 — replaces the retired `apps/landing` Worker's own send). Not sent on the idempotent already-listed no-op. Once per subscriber address per UTC month, keyed like the welcome (AECI-1203). **Screen equivalent since AECI-586: `/admin/audience`.** House layout since 2026-09-16, with `/admin/audience` as its CTA. |
| `landing-feedback` | Operator "new feedback submitted" (AECI-247/277). **Screen equivalent since AECI-586: `/admin/audience` → Feedback inbox, over `GET /api/admin/feedback`.** House layout since 2026-09-18, with `/admin/audience` as its CTA. |
| `claim-confirm` | **AECI-1435, ADR 0043.** The confirm link for an anonymous claim or typed-in listing request, to the typed `submitter_email`, sent after the pending row commits (`POST /api/requests/claim` or `/listing`). Subject: `Confirm your claim for ${company}` (the company collapsed to one line), or `Confirm your listing request` with no typed text in the subject. House layout. Three paragraphs: someone asked to claim the company with this address (and "from the <Product> page. A claim covers the whole company." when it came from a product page), confirm it was you and we send the claim for review; "This link works for 7 days."; and "If you did not send this, ignore this email. Nothing happens unless you click." The table carries the company and the product, or the typed listing name (`plain`). The CTA, "Confirm your claim" or "Confirm your request", is the only link: `/claims/confirm?token=…`, a single-use token stored only as its hash. **Never blind-copied** (`withholdOperatorCopy`). Key `claim-confirm:{pendingId}`, plus at most 3 per address per UTC day, counted from `notification_sends` by recipient hash; over the bound the send is a `duplicate` row and nothing goes. `production-external`, not pausable. A signed-in claimant whose verified email is the typed address never gets it. |
| `claim-received` | **AECI-1366.** The claimant's receipt for a claim (`POST /api/requests/claim`) or a typed-in listing request (`POST /api/requests/listing`), `VENDOR_PROGRAM_PAGE_SPEC.md` §15.3 and §15.4. Sent after commit, after the operator alert in the same `waitUntil`, to the typed `submitter_email`. Subject: `We received your claim for ${company}` (the company collapsed to one line), or `We received your listing request` with no typed text in the subject. House layout, no CTA. Three paragraphs: thanks and what was claimed (the company, and "You submitted it from the <Product> page. A claim covers the whole company, not one product." when it came from a product page); what happens next (a member of our team reviews every claim, access is never granted automatically, we compare the email domain with the company website and review the LinkedIn profile, we email the decision); and "If you did not make this request, you can ignore this email." **Listing variant**: the middle paragraph says a member of our team reviews every request, confirms that the sender works for the company, and may add the product if it meets our listing conditions. It emails the sender if we add it, and otherwise emails to explain why. Since AECI-1705 (2026-11-12) its not-you line reads "If you did not make this request, you can ignore this email. Nothing happens unless we add the listing.", it has no vendor terms row (a listing request accepts no terms), and its two link rows are "How claiming works after we add it" (`/docs/vendors/claiming-your-listing`) and "Listing conditions" (`/docs/trust/listing-submissions`). **Routed variant** when the claim went to the company's owners (AECI-1368): "The team at <Company> has been asked to confirm you. If they accept, you get an invitation email to join. If nobody answers within 7 days, we review your claim and write to you." (AECI-1333: no possessive on the company name.) The table carries the company and the product (or the typed listing name, `plain`), then, on a claim, two link rows: the vendor terms they accepted (`/legal/vendor-terms`) and "How claims work" (`/docs/vendors/claiming-your-listing`). **No link that grants anything**: no sign-in, no portal, no token. Reply-to is `SUPPORT_EMAIL` when set. **Bounded**: the address is typed, not verified, so the key is `claim-received:{recipientHash}:{YYYY-MM-DD}`, one receipt per address per UTC day across both routes. A request has one address and sends once, so it is also the per-request bound. Not pausable: it is the claimant's record of accepting the vendor terms. `production-external`. **Since AECI-1435 (2026-10-21)** an anonymous claim or listing request sends it after the emailed link is confirmed, from `POST /api/requests/confirm`, so the visitor gets `claim-confirm` first and this second. |
| `listing-request-alert` | **AECI-1293.** Operator alert for a typed-in listing from the claim dialog (`POST /api/requests/listing`, `VENDOR_PROGRAM_PAGE_SPEC.md` §15.4), to `SUPPORT_EMAIL`. Subject: `[AECi] Listing request: ${name}`, the name collapsed to one line of at most 80 characters. House layout. One line: "<email> asked us to add <name>, so they can claim it. Add the listing, then reply to this email." Reply-to is the submitter. **The working record since AECI-1705 (2026-11-12)**: there is no admin queue, so the table carries every field the form collects. Listing name, website, submitter email, name, title (the title, else the role of a request from before AECI-1649, via `claimantTitle`), LinkedIn, company legal name, company country (the name and the code, "United Kingdom (GB)"), the comments (`(none)` when blank), "Found us via" (the channel and its follow-up, or "Not answered"), the `listing_requests` id and the deployment host. Every visitor-typed value is plain, never linked. No CTA: the "Open the requests queue" button went with the queue. Key `listing-request-alert:{requestId}`. Not pausable since AECI-1705: a paused alert would leave the request with no screen to find it on. Since AECI-1366 the submitter gets `claim-received` after it. Absent `SUPPORT_EMAIL` → `skipped`. AECI-1365 (2026-10-15) removed its "Plan interest" row, and the same row from `claim-submitted-alert`. |
| `product-request-alert` | **AECI-1377.** Operator alert when a seated vendor asks us to add the other product of an integration (`POST /api/vendor/product-requests`, `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.7.6), to `SUPPORT_EMAIL`. Subject: `[AECi] Product request: ${name}`, the name collapsed to one line of at most 80 characters. House layout. One line: which vendor asked us to add what, and to add and promote the product, or find it, then decide the request. Reply-to is the requesting seat's session email. The table carries the product name, the maker, the website (`not supplied` when blank), the vendor, the product it asked from, the seat's email, the note (`(none)` when blank), the `product_requests` id and the deployment host. Every vendor-typed value is plain, never linked. The CTA "Open the requests queue" goes to `/admin/requests` when `PUBLIC_SITE_URL` is set. Key `product-request-alert:{requestId}`. Pausable: the request waits in `/admin/requests` either way. Absent `SUPPORT_EMAIL` → `skipped`. |
| `product-request-decided` | **AECI-1377.** Tells the seat that asked (`product_requests.requested_by`) what AECi decided (`PATCH /api/admin/product-requests/:id`, §4.7.6). One template, three variants, one key `product-request-decided:{requestId}`. **Added:** subject `${product} is now listed on AEC Integrations`, body "${product} is now listed. Add your integration." **Already listed:** subject `${name} is already listed on AEC Integrations`, body "${name} was already listed as ${catalog name}. Add your integration." Both carry the CTA "Add the integration", the deep link `/vendor/{vendorSlug}/products/{slug}/integrations?create=open&counterpart={productSlug}` (`vendorProductIntegrationsUrl`), omitted when `PUBLIC_SITE_URL` is unset or the vendor or its product is gone. **Declined:** subject `We will not add ${name} to AEC Integrations`, body "We will not add ${name}.", "Our reason: ${reason}" and a line that they can ask again. No button. The decline reason is shown on purpose (ruled 2026-10-15), unlike `claim-rejected`; an internal note never is. House layout. Not sent when the seat is gone: no longer an unbanned `vendor_admin` of the vendor, or `fetchAuthUserEmails` has no address for it. The portal row is then the record. `production-external`. Always on. |
| `correction-decided` | **AECI-1948** (ruled 2026-12-03, `ADMIN_PANEL_SPEC.md` §5.17b). Tells the person who sent a correction what AECi decided (`PATCH /api/admin/requests/:id`), to the address typed on the form. Sent after commit in `waitUntil`, only when the request's guarded UPDATE moved the row. **Resolved:** subject `We reviewed your correction to ${listing}`, body "We reviewed your correction to ${listing}, sent on ${date}, and closed it." and "Our note: ${note}" when the operator wrote one. **Rejected:** subject `We did not change ${listing} on AEC Integrations`, body "… and did not change the listing." and "Our reason: ${reason}". With no listing (the row is gone) it says "the correction you sent us". Reply-to is `SUPPORT_EMAIL`, and only then does it close with "If you have a question, reply to this email." (resolved) or "If you have a public source we have not seen, reply to this email." (rejected). CTA "View the listing" to the public page when `PUBLIC_SITE_URL` is set and the listing exists. The note and reason are operator text written for the sender, and the panel says they are emailed. House layout. `production-external`. Always on: a decision. Key `correction-decided:{requestId}`. The sender is `sendCorrectionReplyEmail`, through `lib/correction-replies.ts`, built for AECI-1195's reply box to reuse. A failed send never undoes the decision. |
| `claim-submitted-alert` | Operator alert that a claim landed, so intake does not depend on someone watching Linear. **On the house layout since AECI-924** (the second template on it, and the first operator alert): the facts ride the layout's `table` rather than an unbranded `border="1"` grid, and the `/admin/claims/:id` deep link is the single Forest CTA ("Review the claim") rather than an `Administer` row, because reviewing the claim is the one action the email exists to prompt. No `PUBLIC_SITE_URL` means no button and no link rows, exactly as it previously meant no link rows. The plain-text part is unchanged. Carries the claimed target, the submitter's email/name/title, the claimant's LinkedIn profile when they supplied one (AECI-847 — the row reads `not supplied` rather than disappearing, because a missing row in an ops table reads as a rendering bug), and the two §6.8 admin signals the reviewer would otherwise look up by hand — `domain_match` and the duplicate-probe id — plus links to `/admin/claims` and the listing when `PUBLIC_SITE_URL` is set. **Since AECI-861 it is SEQUENCED AFTER the Linear issue, not fired beside it**, so it carries the issue permalink, the deployment host, and the `/admin/claims/:id` deep link to the row rather than the queue. A failed creation renders `Linear issue: not created yet. The reconciliation sweep retries it, and the link appears on the request in the admin console. No second email is sent.` rather than omitting the row, because "no ticket yet" is itself what the operator needs to know. **At most one claim alert per request (AECI-1203, amended in the AECI-1197 review).** Two senders share the key `claim-submitted-alert:{requestId}`: the submit, and the reconcile sweep when its retry creates the issue (with the link). AECI-861 had the sweep re-send unkeyed, so every rescued claim mailed the inbox twice. AECI-1203 removed that send, which lost the only alert whenever the submit send failed. Now the ledger decides. A delivered or `unknown` submit alert holds the key, so the sweep's send is a `duplicate` and the "No second email is sent" line stays true. A submit alert Resend refused released the key, so the sweep's send is the operator's first word of the claim. `stuck-request-alert` covers a create that never succeeds. On a non-production tier with no `LINEAR_API_KEY`, no retry can ever succeed, so the row reads `not created, Linear is not configured on this tier` instead (AECI-1198). **Since AECI-1364 a claim is on the company**: the `Claimed` row names the vendor, and a claim sent from a product page adds a `Came from: <Product> (product)` row and a `Product page` link row. **Since AECI-1367 (2026-10-15) the body adds a line when the target's vendor is a pure connector vendor** (the primary vendor, for a product claim): "Connector vendor: contact them directly. Every product this vendor lists is a connector." The check is `claimTargetIsPureConnector`, which never throws. A failed read omits the line. Both senders, the intake route and the reconcile sweep, carry it. **Since AECI-1366 (2026-10-15) the claimant gets `claim-received` at submit time**, sent after this alert in the same `waitUntil` (the row below). Before it, their only mail was the decision pair. **Since AECI-1366 the body also adds "Sent to the owners at <Company>; AECi steps in on <date>."** when the claim was routed to the company's owners (AECI-1368). The date is `routed_to_owners_at` plus 7 days, as an instant in UTC. Both senders carry it. Corrections deliberately do not alert: they share `createRequest`, but a correction is a low-stakes data fix while a claim asserts control of a listing. The scope lives in `NOTIFIED_REQUEST_KINDS` (`lib/request-links.ts`), read by both send sites, so admitting corrections is one edit. **Since AECI-2573 a claim that used a claim offer (AECI-2428) waits for the approval on submit before the alert goes**, and adds `Status` and `Claim offer` rows at the top of the table. An offer-approved claim changes the subject to `[AECi] Vendor claim already approved (claim offer): <Company>`, the heading to "Claim already approved for <Company>", leads the body with a bold "ALREADY APPROVED" line, reads `Linear issue: none` and labels the button "View the approved claim". The operator must never go looking for a claim to review that is already done. A failed approval leads with a bold "NEEDS REVIEW" line. A `queue` offer, or an offer on a company with owners, says the offer does not approve on submit. |
| `contest-submitted-alert` | Operator alert that a vendor filed an integration field contest AECi must decide. An AECi-routed contest has no vendor on the other side, so it writes no portal notification, and without this nobody learned of it until someone opened `/admin/contests`. Same inbox as `claim-submitted-alert`, because an `owner` contest is the owner-unknown claim path (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.5). House layout. The table carries the integration, the field, the current and proposed values (an `owner` value as the vendor's name, `none` for no owner), the submitting vendor, its reason, why AECi decides (the named owner says it does not own the integration, owner field, unclaimed row, owner seat lapsed, or owner cannot decide on a connector-powered row), the contest id, the deployment host and the pair page. The single CTA is `/admin/contests`. The subject is `[AECi] Ownership contest: <integration>` or `[AECi] Field contest: <field> on <integration>`. **Since AECI-1225** a self-disclaim (route reason `owner-self-disclaim`, checked first, shown as "The vendor named as owner says it does not own this integration") has subject `[AECi] Not ours: <integration>`, heading `Not ours: <integration>` and intro "<vendor> says it does not own <integration>. AECi decides it." The template id is unchanged. An owner-routed contest sends nothing. A contest submit still emails no vendor (§11b.8). The protest and decline emails below are the vendor-facing contest mail (AECI-1205). |
| `thread-help-requested` | **AECI-1535.** Operator alert that a seat on a private row thread asked AEC Integrations to look (`STAGE_2_ATTESTATIONS_SPEC.md` §15.3). Modelled on `contest-submitted-alert`: house layout, `SUPPORT_EMAIL`. Subject: `[AECi] Help requested: <data object> on <source> and <target>`. The table carries the integration, the data row, the asking company, the other company, the message count, the thread id, the claim id, the deployment host and the pair page. **It never carries message text.** The CTA, "Open the thread", opens `/admin/threads/:id` (AECI-1539). Sent once per thread: `claim_threads.help_requested_at` fences it, and the key is `thread-help-requested:{threadId}`. |
| `protest-submitted-alert` | **AECI-1205.** Operator alert that a vendor filed a protest, which AECi must decide in `/admin/contests`. Modelled on `contest-submitted-alert`: house layout, same inbox (`SUPPORT_EMAIL`), single CTA `/admin/contests`. Subject: `[AECi] Protest: <field> on <integration>`, with the raw field id. The table carries the integration, the field, the current and proposed values, the filing vendor, the owner, the basis (the owner declined, or did not answer for 30 days), the protest reason, the evidence-link count, the owner's reply deadline, the contest id, the deployment host and the pair page. Key `protest-submitted-alert:{contestId}:{protestedAt}`. |
| `contest-protest-opened` | **AECI-1205.** To every unbanned `vendor_admin` seat of the owner vendor, when a protest is filed. Before this the 14-day reply deadline reached the owner only as a portal row. Subject: `Reply by <deadline>: review requested on <integration>`. House layout. The lead says who protested and why (a decline, or 30 days of silence), then "You can reply once, by <deadline>", then that AECi's view is advice and nothing about the review is public. The table carries the integration, the field (a vendor-facing label, e.g. `how you get it`; since AECI-1262 the labels match the portal's, and a sentence quotes one as `the "how you get it" detail of <integration>`), the value on record, the proposed value, the pair page, the protest reason and the deadline. The single CTA "Reply in Messages" opens `/vendor/{slug}/messages`. Every deadline shows its time of day in UTC, e.g. `Sep 3, 2026, 2:30 PM UTC` (`formatDeadline`). The nudge mute does not apply. Key `contest-protest-opened:{contestId}:{protestedAt}:{profileId}`. |
| `contest-protest-reply-reminder` | **AECI-1205.** The daily 12:00 UTC `protest-reply-reminder` cron sends it to the owner's seats when an open protest has no reply and its deadline falls within the next 3 days. Subject: `Reminder: reply by <deadline> on <integration>`. Heading "Your reply closes soon". Says the owner has not replied, and that after the deadline the reply closes and AECi decides on what it has. Same table and CTA as `contest-protest-opened`. Key `contest-protest-reply-reminder:{contestId}:{protestedAt}:{profileId}`, so the three daily runs inside the window send once per seat. A replied, withdrawn, decided or past-due protest gets none. |
| `contest-declined-protest-window` | **AECI-1205.** To every unbanned `vendor_admin` seat of the submitting vendor, when the OWNER declines its contest. Subject: `<owner> declined your change request on <integration>`. Says the value on record stays, and that the vendor can ask AECi to review it until the filing deadline (30 days), from Change requests in Messages ("Field contests" until AECI-1262). The table adds the owner's note (`none` when blank) and the closing instant. CTA "Open Messages" to `/vendor/{slug}/messages`. An AECi decline sends nothing, because it cannot be protested. Key `contest-declined-protest-window:{contestId}:{profileId}`. |
| `contest-submitted-owner` | **AECI-1942.** To every unbanned `vendor_admin` seat of the owner vendor, when a contest routed to the owner is submitted (`POST /api/vendor/integrations/:id/contests`, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.8). Before this the owner learned of a contest only from a portal row, while its 30-day answer window ran. Subject: `Answer by <deadline>: change requested on <integration>`, the deadline being the contest's `created_at` plus 30 days. House layout. The lead says which vendor asked to change which detail and that the owner decides. Then: accept or decline it under Change requests in Messages, after the deadline the submitter may ask AECi to review it, and until it does the owner can still answer. Then that the listing keeps the value on record and does not show a request exists. The table carries the integration, the field, both values, the pair page, the submitter's reason and the deadline. CTA "Answer in Messages" to `/vendor/{slug}/messages`. An AECi-routed contest sends nothing here (AECi gets `contest-submitted-alert`). No mute: it carries a deadline. Key `contest-submitted-owner:{contestId}:{profileId}`. |
| `pair-report-submitted-owner` | **AECI-2229.** To every unbanned `vendor_admin` seat of the owner vendor, when a Sync Service data flow report routed to the owner is submitted (`POST /api/vendor/integrations/:id/pair-contests`, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11e.7). Before this the owner learned of a report only from a portal row, while its 30-day answer window ran. Subject: `Answer by <deadline>: data flow report on <integration>`, the deadline being the report's `created_at` plus 30 days. House layout. The lead says which vendor says which data flow on which integration is wrong, and that the owner decides because it maintains the data flows. Then: accept or decline it under Data flow reports you received in Messages, after the deadline the submitter may ask AECi to review it, and until it does the owner can still answer. Then that the listing keeps the data flow as it is and does not show a report exists. The table carries the integration, the data flow, the direction on record, what the submitter says is right (a direction in words, or `It should not be listed`), the pair page, the submitter's reason and the deadline. CTA "Answer in Messages" to `/vendor/{slug}/messages`. An existence report, or a data flow report on an unclaimed pair, routes to AECi and sends nothing here (AECi gets `contest-submitted-alert`). No mute: it carries a deadline. Key `pair-report-submitted-owner:{reportId}:{profileId}`. |
| `claim-owner-review` | **AECI-1368.** Someone claimed a company that already has an unbanned owner seat (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11a.10). Sent from `POST /api/requests/claim` after the insert commits, to every unbanned owner seat, addresses from the GoTrue by-id seam. Subject: `<claimant> wants to join <company> on AEC Integrations`, the claimant name and the company each collapsed to one line of at most 80 characters (`subjectSafe`), because both are typed text. House layout. Says the claimant asked to manage the company and the owner is asked first, what Accept and Decline do (Accept invites them as a member seat, never an owner), and that AECi reviews it if no owner decides by the deadline. The table carries name, title, work email, LinkedIn, "Came from" and their note, every claimant value plain, never linked, then "Decide by" (`routed_to_owners_at` + 7 days). CTA "Review in Seats" to `/vendor/<slug>/seats`. Key `claim-owner-review:{requestId}:{profileId}`. Past 5 routed claims on one vendor in a UTC day, no owner email is sent (`waf-rate-limits.md` §6.2). External, production only, always on. Since AECI-1435 an anonymous claim sends it only after its emailed link is confirmed (`POST /api/requests/confirm`). |
| `claim-owner-fallback-alert` | **AECI-1368.** Operator digest from the daily 14:00 UTC `claim-owner-fallback` cron, to `SUPPORT_EMAIL`: the routed claims the owners left undecided for 7 days, now back with AECi. Subject: `[AECi] N claim(s) not decided by the owners in 7 days`. House layout with `sections`, one per claim: claimant, name, submitted, sent to owners, request id and the `/admin/claims/:id` link. CTA "Open the claim queue". Key `claim-owner-fallback-alert:{sorted requestIds}`. Sent after the batch that moves the claims commits, so a failed send does not put them back. Pausable. |
| `claim-owner-review-reminder` | **AECI-1513.** The owners of a routed claim have not decided and the 7-day deadline is 2 days away or less (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11a.10). Sent by the daily 14:00 UTC `claim-owner-fallback` cron, before its fallback step, to each unbanned owner seat whose `claim-owner-review` key is held in `notification_sends`. Subject: `Reminder: decide by <deadline> whether <claimant> joins <company>`, both typed values collapsed by `subjectSafe`. House layout. Says no owner has decided, that AECi reviews the claim if no owner decides by the deadline, and what Accept and Decline do. Same plain fact table as `claim-owner-review`. CTA "Review in Seats". Key `claim-owner-review-reminder:{requestId}:{profileId}`. External, production only, always on. |
| `stale-claim-ticket-alert` | Stale-claim escalation: claim tickets that **exist** in Linear and that nobody has started after 24 hours. **Since AECI-1421 it also lists a claim whose ticket is Done or Canceled while the claim is still undecided**, with a "Closed in Linear" row saying to Grant or Reject it on AECi, because closing a claim's ticket no longer decides it. A separate message from `stuck-request-alert`: that one means the pipeline is broken, this means the pipeline worked and the humans did not, so merging them would bury a business-response problem inside an infrastructure alert. **Since AECI-1220 it goes to `SUPPORT_EMAIL`** (it went to `founders@thewbsproject.com` before) **and sends from production only** (`envRule: 'production-only'`): staging and demo create no Linear issues, so a stale row there is a rehearsal. The intro says so in as many words ("nothing is broken"). **On the house layout since AECI-924**, through `sections`, one per ticket, carrying the Linear identifier and title, how long it has waited, the state it is stuck in, the claimant, and **both** links: Linear is where you accept the work, `/admin/claims/:id` is where the claimant's evidence is. Those stay in the rows because with N tickets there is no single one to promote; the CTA is `/admin/claims`, the same page whatever N is. `Ticket` split into `Ticket` + `Title`, which drops a banned em dash and separates the key you paste into Linear from the title you read. Band-throttled by the caller (`lib/alert-bands.ts`) — once as the ticket crosses 24 h, then once a day, never four times a day. Keyed `stale-claim-ticket-alert:{requestId}:{bandIndex}` per row since AECI-1203, so a double tick in one window sends once. Staleness is read from **Linear**, not `vendor_requests.status`, because the local status depends on the §6.3 inbound webhook, which is not confirmed to be delivering. |
| `claim-approved` | Subject: `Your claim for ${name} is approved`. **One variant since AECI-1367 (2026-10-15).** ~~Two variants since AECI-1215, Managed and Free, by the plan the operator chose.~~ Every approval lands on Free, so the plan variants are gone (`STAGE_2_VENDOR_PORTAL_SPEC.md` §3.2, §9). `${name}` is the granted vendor's company name, even for a product claim. The single CTA is "Sign in", linking to `/auth/login?return=%2Fvendor`. It is never a one-time link. Three blocks. Sign in: an `invited` claimant reads "We created an account for this email address. Sign in from the sign-in page with this address..." and a `linked` claimant reads "Sign in with your existing account...". **Since AECI-1437 (2026-10-21)** both then read "Later, open your vendor portal from the account menu at the top right of any page. On a phone, it is in the menu at the top right. You can also go to {site}/vendor", an inline tagged link, so Sign in stays the one button. With no `PUBLIC_SITE_URL` the line names the account menu only. AECI-1775 (2026-11-14) moved the phone menu from the top left to the top right, and this line with it. What Free includes: company details, and each product's description, website, logo and categories, plus a prompt to check the integration list and confirm it looks right. How Managed works: subscriptions sit on the company's billing account, each is assigned to one product, and an owner seat puts one on a product later, from Billing in the vendor portal. Since AECI-2435 (2026-12-09) the line names the owner seat, because a claimant who joins as a member cannot see Billing. It names no price. The old "attestations" line is gone. Sign-in copy still branches on the `invited` (just-provisioned) vs `linked` identity outcome. Verification framed as an account status, never ranking/placement. **The first template on the house layout (2026-09-14)** — the portal moved from an inline link inside a sentence to the single Forest CTA, since it is the one action the email exists to prompt, and the copy re-cut into a heading plus three short blocks. No `PUBLIC_SITE_URL` means no button, exactly as it previously meant no link. Every §9 AC is unchanged. **Since AECI-1283** a fourth block links the public vendor page: "See what each plan includes on our page for software vendors", an inline tagged link to `/vendor-program` (`VENDOR_PROGRAM_PAGE_SPEC.md` §2.4). It is a text link, so the portal stays the one button, and it is omitted when `PUBLIC_SITE_URL` is unset. `claim-rejected` and `claim-submitted-alert` carry no such link. |
| `claim-rejected` | Subject: `Your claim for ${name} was not approved`. `${name}` is the vendor name, or the product name for a product claim. The email **never carries the reviewer's reason** (§9 AC). The plain variant, for a hand decision by AECi or an owner, names the vendor, states the claim wasn't approved, invites resubmission. The reviewer's decision `reason` is an **internal audit note** (recorded in `audit_log`, admin-visible) and is **never emailed**, so nothing a reviewer types can leak to the claimant. **Reasoned variant (AECI-1420, 2026-10-19).** When the system declines a claim, at submit or on an owner's Accept, because the address already holds a seat on another vendor, the body reads "Your address already manages ${other} on AEC Integrations. One account belongs to one company, so this request to manage ${name} was declined automatically." then "To manage ${name} as well, send the request from a different work address." A staff account is told it is an AEC Integrations staff account and cannot hold a vendor seat. Both reasoned variants end "If you did not send this, you can ignore this email. Nothing changed on any account.", because at submit they go to a typed address nobody has verified, the same reason `claim-received` carries its ignore line. Same subject. The reason is a fact about the recipient's own account from a closed list, never free text. At submit it replaces `claim-received` and is keyed `claim-rejected-auto:{recipientHash}:{day}`. **On the house layout since AECI-924**, migrated with its `claim-approved` sibling rather than after it, because one claimant receiving a branded approval and an unbranded rejection is worse than either alone. It ships **no CTA**: the Forest button is the layout's one action and a rejection has none the AC permits, so a layout with no `cta` renders no button and no paste-able URL. That makes it the reference for a CTA-less migration. |
| `vendor-seat-invite` | Subject: `You're invited to manage ${name} on AEC Integrations`, where `${name}` is the vendor name. **The only template a CUSTOMER triggers**, which is why that endpoint carries the tightest rate limit on the surface — a 24 h cap of 10 per vendor, plus an AECI-773 burst bucket keyed per vendor rather than per seat so five seats cannot buy five times the sends. (Since AECI-773 it is no longer the *only* rate-limited endpoint — see `waf-rate-limits.md` §6 — but it is still the only one that mails a third party on a customer's command, which is what earns the daily cap.) **AECI-927 added a second trigger** and capped it separately rather than reusing the daily count: a re-send is bounded per INVITE, by a 5-minute cooldown on `last_sent_at` plus a lifetime 4 sends on `send_count`. The lifetime cap is the one that bounds mail volume — pending invites accumulate for 14 days, so a cooldown alone leaves the daily total in the thousands. The re-send re-uses the ORIGINAL sender's name, not the caller's, because the recipient recognises the name on the first copy. Names the inviter and the company (a cold "you have been granted access" from a directory the recipient may not know is indistinguishable from phishing), states the address the link is bound to (redeeming requires signing in as exactly that address, so saying it up front turns the likeliest failure into an instruction), and says the link expires. Carries the redeem link — safe in a URL because the token identifies an invite and never authorizes one (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11a). No `PUBLIC_SITE_URL` → the whole send is `skipped` rather than mailing an invite with nowhere to act on it. **On the house layout since AECI-924, and of the migrated set this is the one that most needed it.** Every point above is a defence against reading as phishing, and the legacy shell undercut all of them: bare grey paragraphs, no logo, the sender named nowhere but the `From:`, and the redeem link as a naked inline anchor. The house shell names the sender in the body twice (logo alt text and the wordmark row, so it survives images-off corporate mail security), and the redeem link is the single Forest CTA with its URL spelled out beneath it, which matters more here than anywhere else because the recipient is being asked to trust a link from a directory they may not know. The binding and expiry lines stay prose rather than becoming table rows: they are instructions, not facts to scan. The binding line's em dash became a full stop. |
| `attestation-digest` | **AECI-1204, 2026-10-01.** Replaces `attestation-silent-counterparty`, `attestation-open-conflict`, `attestation-stale-version` and `attestation-claim-denied`. One email per unmuted `vendor_admin` seat per day, listing every due finding for that seat's vendor. Subject: the finding's own title when there is one, else `${n} integration records for ${company} need a look`. Since AECI-1537 the digest also carries one line per seat, "{N} discussions have new messages" (`STAGE_2_ATTESTATIONS_SPEC.md` §15.8, worded "conversations" until AECI-1952). A seat with no due finding but an unread thread still gets the digest. Its subject, heading and preheader are then that line. The line never quotes a message and writes no ledger row. House layout, one section per finding (title, the integration pair, what to do, the pair page), up to 25 (`DIGEST_LIST_LIMIT`). Any further findings are counted in a closing line and live in the portal's Messages list. The single Forest CTA is the vendor portal. **Never fires on a connector-powered edge** (AECI-705 / `STAGE_2_ATTESTATIONS_SPEC.md` §14): the sweep drops those vendor-addressed findings before the digest is built. Per-finding copy carries over from the retired ids. A silent counterparty says plainly that one-sided renders as one-sided (`STAGE_2_SPEC.md` §8.1(4)). An open conflict is non-accusatory, a difference in description and not a defect. A stale version asks two ways, re-confirm or withdraw, because withdraw is a legitimate answer. It does not ask for product versions, because no vendor can create one yet (AECI-1263). A claim-denied item states the stance only, never the denier's note (AECI-1139), and says the flow stays listed as unverified until AECi acts. **No operator copy**, since the send carries `List-Unsubscribe` and such a send never blind-copies the operator. **Unsubscribe:** `List-Unsubscribe` is RFC 8058 one-click to `POST /api/notifications/nudges/mute?token=`, with `List-Unsubscribe-Post`. The footer link goes to the `/notifications/mute?token=` confirm page. Both need `PUBLIC_SITE_URL` and the seat's mute token. The mute covers this digest only. Unmuting in the portal rotates the token, so the links in older digests stop working. Dedupe key: `attestation-digest:{vendorId}:{profileId}:{YYYY-MM-DD}` (UTC). Needs `SUPABASE_SERVICE_ROLE_KEY` for seat addresses, so it resolves `skipped` locally, and no ledger row is written then. A seat whose send is `unknown` (a timeout or thrown call) counts as emailed, so the portal row is written: its key stays held and a retry would be a `duplicate` anyway. |
| `attestation-ops-digest` | **AECI-1204, 2026-10-01.** Replaces `attestation-ops-alert`. The AECi-facing half: every ops-routed finding of the day in one email per `SUPPORT_EMAIL` address. Two detectors route here and each section names its own. `claim-denied`: every voting vendor denies a claim, which then computes `unverified` and is invisible on every surface without this mail. `open-conflict`: the ops escalation of a standing disagreement. House layout, with each finding's facts in a section table. **No CTA and no display cap**: the action, correcting the curation, happens in the review app, and an ops row not listed here is seen nowhere else. Dedupe key: `attestation-ops-digest:{YYYY-MM-DD}:{first 16 hex of the recipient hash}`. It is per address because several addresses would otherwise collide on one key. |
| `entitlement-expiring` | The 45-day notice (`VENDOR_SIGNUP_PROCESS.md` §3 step 8, rebuilt by AECI-1406, 45 days since AECI-1596), sent once per term as a subscription's `ends_at` comes within `EXPIRY_WARNING_DAYS` (45). It states the charge when paid subscriptions renew. A paid term the vendor cancelled reads as ending, with no further charge. A term is one billing account's live subscriptions on one end date, so an account gets one notice, not one per subscription. **Recipients:** every unbanned seat and `billing_accounts.billing_email` when set, each address once (decision 16, `lib/billing-recipients.ts`). Without `SUPABASE_SERVICE_ROLE_KEY` no seat resolves and only the billing email gets it; with neither it resolves `skipped`. Subject: "Your {company} plan runs until {date}", or "…was due to end {date}" once past. The date reads `November 14, 2026`, never a day count (Paid Tiers §7.3 ruling). The body, in order: the end date; the subscription count and the products those subscriptions are on; the list price, "Managed is $25 a month or $250 a year per product", built from `MANAGED_LIST_PRICE_CENTS` and `MANAGED_ANNUAL_PRICE_CENTS`, left out when any subscription in the term is invoice-sourced because an invoice deal may carry a different price (ruling B, 2026-10-19; one invoice subscription drops it for a mixed term), with the ask to reply to continue or if the dates look wrong; what happens on the date by source (complimentary and invoice end unless renewed and the products move to Free with seats and entered data kept; Stripe renews for another year; a mixed term says which does which); how to opt out or reduce (an owner chooses Release subscription on the Billing tab, or a reply; when the term holds a paid subscription (by card), it also says an owner can cancel the card renewal from Manage billing in Stripe, or reply, AECI-1516); a terms-change line when any subscription's `terms_version` is set and differs from the version in force (decision 9, AECI-1689), with a link to `/legal/managed-plan-agreement`; and a link to `/docs/vendors/plans` rather than a list of Free features. The arrangement stays admin-side (`STAGE_2_PAID_TIERS_SPEC.md` §8): no agreed amount, payer, invoice or PO reference. Past-term copy (reached only when the lapse did not end the term) drops the release line, says products without a renewed subscription move to Free, and names no grace period. **Replies go to `SUPPORT_EMAIL`** (`reply_to`). It never threatens removal. A one-month pilot term is inside the 30-day window from its first day, so the notice goes out the day after the grant. House layout: heading is the subject, the CTA is **See your plan** (`/vendor`), the plans page and the agreement stay inline links, and the ranking stance is the small print. **A new agreement version (AECI-1690).** When card subscriptions renew and the renewal binds a published Managed Plan Agreement version above what one of them carries, the terms-change line gives way to a block straight after the lead: "Version {v} of the Managed Plan Agreement takes effect on {date}. It applies to your subscriptions from the renewal on {date}.", "What changes:" and the summary bullets (HTML-escaped), "Read version {v}:" linking `/legal/managed-plan-agreement/v{v}`, and "A PDF copy of version {v} is attached so you can save it." with the PDF attached as `aeci-managed-plan-agreement-v{v}.pdf`. The PDF must match the published `pdf_sha256`. A missing or changed file drops the attachment and its sentence and logs `aeci.entitlement.expiry.pdf_refused`. A send with the PDF is not blind-copied: the operator gets the separate `entitlement-expiring-operator-copy`, same body, no PDF. |
| `entitlement-expiring-admin` | The operator copy, and the reason there are two ids for one event: the vendor half can degrade to `skipped`, while renewal is an offline, human, invoice-driven act somebody has to actually perform. House layout since 2026-10-16, a detail table carrying vendor, **subscription count**, term end, and the subscriptions' **source and reference** (invoice number, PO or grant note; AECI-1356 replaced tier, payer and invoice ref) — this is the admin-side surface where the arrangement belongs. The last row is the vendor half's own outcome, named explicitly so "the vendor was told" is never assumed: `skipped` there is the normal local state and a real misconfiguration on a deployed tier. Since AECI-1406 the intro no longer says the sweep "warns and never lapses": it says the subscriptions lapse on the date unless the term is extended, and a past-term copy says to check that day's `entitlement_expiry` run. The CTA is **Open admin vendors** (`/admin/vendors`): the detail page is keyed by id, and the email has only the slug. |
| `licenses-granted` | **AECI-1370.** Tells a vendor that AECi granted it N complimentary or invoice Managed subscriptions (`POST /api/admin/vendors/:id/licenses`, `VENDOR_SIGNUP_PROCESS.md` §3 step 5). *Since AECI-1615 (2026-11-10) it goes when the grant activates, at an owner's in-portal accept or a recorded signed deal, not when AECi grants it. The ban-term grant sends one per end date at the accept.* To every unbanned seat and to `billing_accounts.billing_email` when set, each address once. Since AECI-1500 the Stripe subscription sync sends it too, for a `stripe`-sourced grant. Subject: `You have {N} Managed subscriptions until {date}` (singular for one), or `You have {N} Managed subscriptions` with no date on a monthly Stripe subscription. Wording keyed by source: complimentary says there is nothing to pay and no card is needed; invoice says the subscriptions are covered by the invoice and names the reference; stripe says they are paid through your billing, which renews monthly or on the date, and replaces the end-date sentence with "If your billing ends, the subscriptions end and the products move to the Free plan". It says no subscription is on a product yet, that an owner on the team can assign them from Billing in the vendor portal (E5, `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.21), or reply with the products it wants on Managed "and we will help". The reply stays because the email reaches every seat, and only owners see Billing. Then the end date and the move to Free unless renewed. House layout since 2026-10-16: heading is the subject, the CTA is **Open the vendor portal**, and the ranking stance is the small print. Reply-to `SUPPORT_EMAIL`. Keyed `licenses-granted:{grantId}:{recipientHash}`; a replayed grant sends nothing. Without `SUPABASE_SERVICE_ROLE_KEY` no seat resolves and only the billing email (when set) gets it. `production-external`. Always on. |
| `license-grant-pending` | **AECI-1615, 2026-11-10.** Tells each unbanned owner seat that AECi granted the company N Managed subscriptions that wait for an owner's accept (`VENDOR_SIGNUP_PROCESS.md` §3 step 5). Subject: `{N} Managed subscriptions waiting for your accept` (singular for one). The body names the count and the end date, says the subscriptions are complimentary with nothing to pay or covered by the invoice, says they do not start until an owner accepts the Managed Plan Agreement at the pinned version on the Billing tab, and says the grant ends unused if nobody accepts by the end date. House layout: heading is the subject, the CTA is **Open Billing** (`/vendor/{slug}/billing`), and the small print says the reader holds an owner seat. Reply-to `SUPPORT_EMAIL`. Sent post-commit at create, and by the 11:00 sweep as a catch-up for an owner with no send yet. Keyed `license-grant-pending:{grantId}:{profileId}`. Not to members or the billing email, because only an owner can accept. Always on: it is a contractual prompt. |
| `license-grant-pending-reminder` | **AECI-1615, 2026-11-10.** The one reminder (ruling R4), from the 11:00 sweep 7 days after the grant, to each unbanned owner seat while the grant is still pending. Subject: `Reminder: {N} Managed subscriptions waiting for your accept`. Same body as `license-grant-pending`, with the opening line "still has … waiting for an owner to accept". Keyed `license-grant-pending-reminder:{grantId}:{profileId}`, so it goes once. |
| `payment-failed` | **AECI-1500, E9.** Sent by the Stripe webhook on `invoice.payment_failed` to every unbanned seat and to `billing_accounts.billing_email` when set, each address once. Subject: `Your Managed plan payment did not go through`. The body says nothing has changed yet and Stripe retries the card over the next few days; that an owner can update the card from Billing in the vendor portal through **Manage billing in Stripe** (the "If you want to keep…, you will need to…" form, never an imperative upsell); and that if every retry fails the Stripe subscription ends and the products move to Free with seats and entered data kept. House layout: heading is the subject, the single CTA is **Open Billing** (`/vendor/{slug}/billing`), dropped when `PUBLIC_SITE_URL` is unset. Reply-to `SUPPORT_EMAIL`. Keyed `payment-failed:{invoiceId}:{recipientHash}`, so a redelivered event sends nothing. `production-external`. |
| `stripe-reconcile-alert` | **AECI-1503, E9.** Operator alert from the daily Stripe reconcile (`STAGE_2_PAID_TIERS_SPEC.md` §7.6 point 2) when it changed at least one Stripe subscription, which means a webhook or the termination's cancel was missed. One email per run to `SUPPORT_EMAIL`; absent, `skipped`. Subject: `[AECi] Stripe reconcile changed {N} Stripe plan(s)`. House layout, one section per Stripe subscription: Stripe status, subscriptions granted and ended, a **Ban cancel** line ("cancelled now, the vendor is banned") when the reconcile cancelled a ban-dead Stripe subscription, an **Acceptance** line ("backfilled from the Checkout Session") and a **Billing email** line ("set from the Checkout Session") when it recorded what a missed `checkout.session.completed` lost, and an **Administer** link to `/admin/vendors/{id}`. No CTA. The intro says the subscriptions now match Stripe and to check the webhook endpoint; the triage steps are `docs/runbooks/subscriptions.md` "Stripe reconcile changed subscriptions". Keyed on the UTC day and the sorted Stripe subscription ids. `production-and-demo`. |
| `seat-login-refused-alert` | **AECI-2405.** Operator alert when a seat grant was refused because the account has a sign-in we could not confirm (`AUTH_AND_RLS.md` §3.2). Production only, to the support inbox, at most once per account per UTC day. House layout. A detail table names the vendor, the path (invite accept, claim approve, admin provision or seat unban), the reason, the account id and the number of flagged sign-ins. It carries no email address. The last row points at the runbook, `docs/runbooks/account-requests.md`. The CTA is **Open the vendor** (`/admin/vendors/:id`). |
| `litigation-hold-reminder` | **AECI-1638.** Operator reminder from the daily legal retention job (ADR 0058, `ADMIN_PANEL_SPEC.md` §5.22b) for each litigation hold open more than 90 days, at most once every 30 days per hold: the job reads `notification_sends` for a `sent` or `unknown` send of this template younger than 30 days. To `SUPPORT_EMAIL`; absent, `skipped`. Subject: `[AECi] Litigation hold open for {N} days`. House layout: scope, reason, matter, placed time, age, environment and the runbook. CTA **Open the legal page** to `/admin/legal`. Keyed `litigation-hold-reminder:{holdId}:{YYYY-MM-DD}`. `production-only`, not pausable. |
| `vendor-claim-nudge` | **AECI-1305, 2026-10-29.** The first marketing email to accounts (`ACCOUNT_ONBOARDING_SPEC.md` §1.1). **Switched off since 2026-10-31:** production sets `VENDOR_CLAIM_NUDGE_ENABLED="false"`, so the job skips as `disabled`. **Every gate has landed (2026-11-06):** the Privacy Policy text (AECI-1583), the postal address (AECI-1591), and the opening-line fix and counsel Q30 conditions (AECI-1595). Turning it on is Chris's call (§1.1 there). **Production only:** on every other tier the job returns `skipped` before it reads anything, so staging redirects none to the support inbox. Sent once per account by the daily 15:00 UTC `vendor-claim-nudge` cron, at least 3 days after sign-up, to a `software_vendor` account with no seat, claim, pending listing request, pending confirmation or pending seat invite. At most 50 a run. Subject and heading: "Your company's listing on AEC Integrations". House layout. Five paragraphs, written for a reader who has forgotten the site. First the advertisement label, "This is an advertisement from AEC Integrations." (counsel Q30, AECI-1595). Then: that they have an account on AEC Integrations, what it is, and that when they signed up they said they work at an AEC software company, with no account age; that their products and integrations may already be listed, that a vendor can take over those listings, that this is called claiming and is free; that a claim is made for the company by someone who can act for it, what a claimed company's team can correct, confirm and describe, and that until then the listings show what we found on our own; and that the vendor program page explains how claiming works. The copy never says the reader can claim. The preheader is the claiming paragraph. CTA "See how claiming works" to `/vendor-program`. Footer note: "We send this email once, and only because you said you work at an AEC software company. Unsubscribing stops all marketing email from us." with an "Unsubscribe from marketing email" link to `/notifications/mute?token=&list=marketing`. Names no paid feature and makes no imperative ask. **No operator copy** (`withholdOperatorCopy`). **Unsubscribe:** `List-Unsubscribe` is RFC 8058 one-click to `POST /api/notifications/marketing/mute?token=`, with `List-Unsubscribe-Post`. The token is the account's `marketing_mute_token`, minted by the sweep before the send. Skips an account that opted out, and an address that unsubscribed from the mailing list. Key `vendor-claim-nudge:{profileId}`. Needs `SUPABASE_SERVICE_ROLE_KEY` for addresses, so locally every candidate is skipped for no address. `production-external`. Pausable. |
| `renewal-cancelled` | **AECI-1596.** A Stripe subscription is newly set to cancel at period end, monthly or annual, by an owner in the portal or by an operator after an email. It names the end date and says no further charge will be made. **Recipients:** every unbanned seat and the billing email, each address once. Key `renewal-cancelled:{subscriptionId}:{canceled_at}:{recipient hash}`. An immediate cancel does not send it. On a `past_due` subscription it says Stripe may still retry the unpaid invoice. |
| `legal-terms-change` | **AECI-1620, counsel Q3.** The change notice for a published material version of the Vendor Terms or the Managed Plan Agreement and, since AECI-1969 (counsel Q68, ruling 54), of the Listing Accuracy Policy or the Review Guidelines (the Vendor Terms audience and recipients, closing `vendor-policy`: "The Vendor Terms make this policy part of your company's agreement with us. If you keep using the portal after {date}, the new version applies to your company. If you do not agree, give up your claim before that date."), sent by the `aeci-legal-notice-{env}` consumer (`lib/legal-notice.ts`). Subject: `Version {v} of the {title} takes effect on {date}`. Heading: `A new version of the {title}` (not the subject again). Blocks: the lead (`Version {v} of the AEC Integrations {title} takes effect on {date}. Until then the current version applies.`; since AECI-2234, for the document's first version in force, `… takes effect on {date}. It is the first version of the {title} to take effect.`), `What changes:` and the summary as a list, escaped in HTML, a `Read version {v}` link to the absolute `/legal/<slug>/v<version>`, `A PDF copy is attached so you can save it.`, for an expedited Vendor Terms version one sentence giving the reason (the law, or an error), then the closing line per case: continued use binds unless the claim is given up; an owner seat will be asked to accept and the last accepted version applies until then (a first version in force drops that last sentence); applies from the next renewal or purchase; or, for a Managed plan version that needs acceptance and a company with a live monthly card subscription, an owner seat is asked to accept, with no word on what happens without one, and when that company also holds other subscriptions one more sentence: `For your other subscriptions it applies from your next renewal or your next purchase, whichever comes first.` The two accept cases carry the CTA `Open the vendor portal` to `/vendor/{slug}`. The note: this agreement covers your company's account, it is a legal notice so it has no unsubscribe link, reply with any question. Attachment `aeci-<slug>-v<version>.pdf`, the published PDF after its hash matched. Reply-To is `SUPPORT_EMAIL`. No `bcc`, no operator copy. `production-external`: staging delivers to the support inbox, demo and local only to internal addresses. A version is a first version in force (`legalNoticeIsFirstInForce`, `packages/shared`) when, at send time, no other `legal_versions` row of the document has reached its moment and the build's current version has no effective day, so no email of a first publish names a current or earlier version. |
| `legal-account-change` | **AECI-1637, counsel Q34, ruling 12.** The account twin of `legal-terms-change`: the change notice for a published material version of the Terms of Service or the Privacy Policy, sent to every unbanned account on the tier, vendor seats included, by the same `aeci-legal-notice-{env}` consumer (`lib/legal-notice.ts`). The queue message is `{ kind: 'reader', legalVersionId, profileIds }` (25 accounts). The consumer looks up each account's sign-in email, sends one at a time, and retries the whole message when the lookup is unavailable. It re-hashes the PDF first and sends nothing on a mismatch. Same subject, heading, lead (first-version lead included), summary list, version link and attached PDF as `legal-terms-change`. The closing is one of three (`LegalTermsChangeClosing`): `reader-terms`, `If you keep using the service after {date}, the new version applies to you.`; `reader-terms-accept` for a Terms version that needs acceptance, `Because this change reduces your rights, it applies to your account only after you accept it. The next time you sign in, we will ask you to tick a box to accept it. Until you do, the earlier version applies. It never applies to a claim that arose before {date}.`, without `Until you do, the earlier version applies.` for a first version in force; `reader-privacy`, `The new version applies from {date}.` No portal button. The note: `You are receiving this notice because you have an account on AEC Integrations. It is a legal notice, so it has no unsubscribe link. Reply to this email with any question.` Ignores the marketing mute and cannot be paused. Attachment `aeci-<slug>-v<version>.pdf`. Reply-To is `SUPPORT_EMAIL`. No `bcc`, no operator copy. `production-external`: staging delivers to the support inbox, demo and local only to internal addresses. Ledgered as `legal-account-change` in `notification_sends` (key above) and per account in `legal_notice_reader_deliveries` (`DATABASE_SCHEMA.md` §8.6l). |
| `legal-first-effective` | **AECI-1870, counsel Q60, rulings 28 and 69.** The short notice on the day the first in-force versions of the legal documents take effect, to every unbanned account on the tier, vendor seats included, one per account. A billing email with no account gets none. Queued by the daily `legal_first_effective_notice` job from the 12:00 UTC tick and sent by the `aeci-legal-notice-{env}` consumer (`lib/legal-first-effective-notice.ts`). The queue message is `{ kind: 'first-effective', effectiveAt, legalVersionIds, profileIds }` (25 accounts). The consumer refuses a message before the moment. Subject and heading: `Our legal documents are now in force`. Preheader: `Our legal documents took effect on {date}.` Lead: `At 12:00 UTC on {date}, the first in-force versions of our legal documents took effect. Before today each was published as a draft.` Then a list, one line per document that took effect at that moment, its title linked to the absolute `/legal/<slug>`: `{Title}, version {v}, in force from {date}.` An owner seat, when the Vendor Terms are in the list: `The next time you sign in to the vendor portal, it will ask an owner seat to accept the Vendor Terms. Your listing stays claimed while it waits.` then `Apart from that, there is nothing you need to do. If a later version reduces your rights, we will ask you to accept it the next time you sign in.` Everyone else: `There is nothing you need to do. If a later version reduces your rights, we will ask you to accept it the next time you sign in.` `{date}` is `formatLongDay`, as in the other legal emails. House layout with the postal footer, no note, no CTA, no attachment. A service email: no unsubscribe, ignores the marketing mute, cannot be paused. Reply-To is `SUPPORT_EMAIL`. `production-external`. Ledgered in `notification_sends` (key above). |
| `license-unassigned-reminder` | **AECI-1512.** A week after a grant, a subscription from it is still on no product while the vendor owns a product on Free (`STAGE_2_PAID_TIERS_SPEC.md` §7.7). Sent by the daily 11:00 UTC `entitlement-expiry` cron after the 45-day notice, to unbanned **owner** seats only, because only an owner can assign. Subject: `{N} Managed subscriptions are not on a product yet` (singular for one). House layout. Says how many subscriptions are on no product, names up to five products still on Free ("and N more" past that), says each subscription puts one product on Managed and an owner can assign from Billing, or reply and we will do it, and, when the subscriptions have an end date, that they run until it whether or not they are assigned. No upsell. CTA "Assign in Billing" to `/vendor/<slug>/billing`. Reply-to `SUPPORT_EMAIL`. Key `license-unassigned-reminder:{billingAccountId}:{grantDay}:{profileId}`. `production-external`. Pausable. |
| `managed-ended` | **AECI-1371.** `VENDOR_SIGNUP_PROCESS.md` §3 step 10: tells a vendor that Managed has ended for a product. Sent by the admin revoke (`PATCH /api/admin/licenses/:id`) only when the subscription was on a product, to every unbanned seat and to `billing_accounts.billing_email` when set, each address once. Since AECI-1404 the 11:00 term-end lapse sends it too (`STAGE_2_PAID_TIERS_SPEC.md` §7.6): one email per term and cause, listing the products, with `cause` `lapsed` or `released` (released at renewal), keyed `managed-ended:term:{billingAccountId}:{endsAt}:{cause}:{recipientHash}`. A pool subscription that lapses sends nothing. A product carried onto a pool subscription (decision 12, AECI-1405) stays Managed and is not in the email. When the pool ran short, the `lapsed` email adds "You had fewer subscriptions than products. The products assigned longest kept theirs." (`fewerLicenses`), but only when every product in that email lost the carry-over. A mixed email drops the line. The sender takes several products and a `cause` (`revoked`, `lapsed`, `released`). Subject: `Managed has ended for {products}`. The body says the product is on Free from today and the vendor's other products keep their plans. Then why: a revoke names AECi and carries the vendor-visible reason, never the internal note. Then the hand-back (decision 14): everything entered stays live, nothing is deleted, the Managed fields stay just as the team left them, and changing them in the future needs a purchased subscription (revised 2026-10-20, AECI-1419: "AECi may update them" was withdrawn 2026-10-19, AECI-1341). Then the way back (AECI-1515, 2026-11-10): an owner assigns a subscription to the product from Billing in the vendor portal, or buys one there, or the vendor replies and we help. House layout since 2026-10-16: the product pages are one block of named inline links (a table would print the tagged URLs). The CTA is **Open Billing**, linking `/vendor/{slug}/billing` (it was **Open the vendor portal** until AECI-1515), and is omitted when `PUBLIC_SITE_URL` is unset. Every caller passes `vendorSlug`. Reply-to `SUPPORT_EMAIL`. A revoke is keyed `managed-ended:{licenseId}:{recipientHash}`. `production-external`. Always on. |
| `vendor-suspended` | **AECI-1623, 2026-11-05.** `VENDOR_SIGNUP_PROCESS.md` §2 decision 15: the written notice of a suspension. It names the rule and the evidence, says every seat and all editing are locked, states the window of 7 business days (Monday to Friday, US federal holidays excluded) with its last day, and what follows if it is not resolved: the subscriptions end, billing is cancelled, and the unused term is refunded less documented cost. It says the listing stays public and billing is unchanged, and that the vendor can cancel by replying or with Manage billing in Stripe. Stage 2 (a false-claim finding) sends a second notice with the finding and a further 7 business days to prove identity and authority. Sent by `POST /api/admin/vendors/:id/suspend`, `.../suspension/stage-2` and `.../suspension/resend-notice`, to the owner seats and the billing email, each address once. Its first confirmed send (`sent`, and `suppressed` outside production, never `unknown` or `duplicate`) starts the window. Before that, each resend carries its own dedupe key, because a timed-out send holds its key. Once the clock runs, a resend reaches only an address not yet confirmed. House layout, reply-to `SUPPORT_EMAIL`. It never prints the internal reason. Keyed `vendor-suspended:{suspensionId}:{stage}:{recipient hash}`. `production-external`, not pausable. |
| `vendor-suspension-lifted` | **AECI-1623, 2026-11-05.** Tells the same addresses that the suspension is lifted, access is back and billing did not change. Sent by `POST /api/admin/vendors/:id/suspension/lift`. House layout, reply-to `SUPPORT_EMAIL`. Keyed `vendor-suspension-lifted:{suspensionId}:{recipient hash}`. `production-external`, not pausable. |
| `vendor-terminated` | **AECI-1623, 2026-11-05. Replaces `vendor-banned` (AECI-1589).** Tells a vendor its subscriptions ended, its seats are locked out, its products are on Free and its billing is cancelled, and carries the itemized statement: each payment, the unused part, each logged cost line and the refund. The refund line states the real outcome (`paid`, `pending` or `manual`, or none). The card line states the cancel's real outcome: the email goes after `stripeBanCancelNowHook` and the refunds in one `waitUntil` chain. When any cancel failed, or the hook's 15 s Stripe deadline passed first, it says "Your billing will be cancelled within a day". It says the vendor keeps ownership of what it wrote and that a statement is disputed by replying. Sent post-commit by `POST /api/admin/vendors/:id/suspension/terminate`, and again by `.../suspension/refunds/retry`, to every seat **including banned ones** and the billing email, each address once. House layout, no CTA, reply-to `SUPPORT_EMAIL`. It never prints the internal reason. Replaces `managed-ended` for that event. Keyed `vendor-terminated:{suspensionId}:{refund state}:{recipient hash}`, so a retry that pays a failed refund sends it again. `production-external`, not pausable. |

**The two `landing-*` operator alerts got a screen behind them for a stronger reason
than the digests did (AECI-586).** A digest is a summary of data that stays in the database
either way, so its screen is a convenience. These two were the **only** record: the
`feedback` table had no read path anywhere in the product, so a filtered, deleted or
undelivered alert was a permanently lost submission, recoverable only by querying the database
by hand. `/admin/audience` makes the table readable and the email a notification
rather than an archive. Both sends are unchanged and still fire, fail-open, on the
same conditions (`ADMIN_PANEL_SPEC.md` §13 **D2** — push and pull are complementary).

Copy is en-US, built inline in `lib/email.ts` (emails are not i18n'd at launch — the
AGENTS.md i18n rule is for rendered `apps/web` templates). Migrated templates render
through the house layout above; the rest are still plain text + minimal HTML.

## Cron digests (the low-level `sendEmail` layer)

The table above is the **transactional** layer (`sendTransactionalEmail`, one `template`
id each, on the `aeci.email.send` metric). Two **scheduled digests** ride the separate
low-level `sendEmail` transport (`lib/email.ts`, AECI-241) instead, multi-recipient and
with their own metric. Since AECI-1199 each also counts on `aeci.email.send`, tagged
`template:digest-data-quality` or `template:digest-analytics`. `sendEmail` holds no
ExecutionContext, so the digest job emits that count beside its own. Their crons and
recipient is `SUPPORT_EMAIL` (AECI-1220). Analytics sends from production only, data quality from production and demo (§Tier delivery policy). Their crons are in [`docs/NOTIFICATIONS.md`](./NOTIFICATIONS.md). Their links are not
tagged, and today they hold none (§Link tagging).

| Registry id | Builder | Metric | Screen equivalent |
|---|---|---|---|
| `digest-data-quality` | `lib/data-quality-email.ts` (`scheduled.ts` `runDataQualityJob`) | `aeci.data_quality.email` | **`/admin/system` → "Run data-quality checks"** (AECI-580) |
| `digest-analytics` (AECI-526) | `lib/analytics-digest.ts` (`scheduled.ts` `runAnalyticsDigestJob`). Its 05:00 UTC cron is noon in Jakarta. | `aeci.analytics_digest.email` | **`/admin/overview`** (AECI-576) over `GET /api/admin/overview` (AECI-574). `?day=YYYY-MM-DD` reads any UTC day, defaulting to the digest's prior complete day; `?recompute=1` refreshes the two network-dependent status items and **sends no email** |
| `digest-weekly` (AECI-2532) | `lib/analytics-digest.ts` `buildWeeklyDigest` (`scheduled.ts` `sendWeeklyDigest`, inside `runAnalyticsDigestJob` on Mondays) | none of its own: `aeci.email.send` with `template:digest-weekly`, and the `weekly` field of the analytics-digest `job_runs` row | none |

**Neither email is retired by its screen** (`ADMIN_PANEL_SPEC.md` §13 **D2**): push and pull are
complementary, and no cron is being removed. What the screen adds is *on demand* — the §23.1
checks used to be visible only in the 04:00 send, so a defect fixed at 10:00 could not be confirmed
until the next morning. `GET /api/admin/system?recompute=1` re-runs the suite live and is a **pure
read**: it writes no row and, in particular, **sends no email** (§13 **D8** draws the line at side
effects, not manual-ness). Running a digest *for real* stays deferred.

The analytics digest summarizes the **prior complete UTC day** as a styled HTML email
(with a plain-text fallback).

**As-built 2026-12-03 (AECI-2364): the email is a short summary.** It prints one table and one
list. The sections described under "History" below are no longer in the email. The collector still
reads them, because `/admin/overview` shares it and `job_runs.detail` records them.

- **Subject.** `AECi daily, <day>: N new products, N likely people, N listing requests`. When the
  reported day has no classes, the people part reads `likely people NOT CLASSIFIED`. When the class
  read failed, it reads `likely people UNAVAILABLE`. A zero is never printed in their place. Then
  ` · N need you` when work is waiting. Then the unchanged ` · NO NETWORK TELEMETRY` suffix. The
  ` · UNRESOLVED CLIENT ABOVE 5%` suffix was removed in AECI-2390, when the PostHog alert
  `unresolved-client-share` took over the Unresolved-client alert.
- **The table.** Eleven rows over rolling 24h, 7d and 30d windows. Every window ends with the last
  full UTC day (`lib/digest-summary.ts`, `collectDigestSummary`). The table prints the figures only.
  It shows no up or down arrows and no percentages (removed 2026-12-04).

  | Row | Source |
  |---|---|
  | New products | `products.promoted_at`, the first promote |
  | Listing requests | `listing_requests.created_at` |
  | Visitors (likely people) | class `browser_with_human_evidence`, non-internal, from `readClassificationSeries` |
  | Unclear visitors | class `unresolved` |
  | Google crawls | `page_views` with `is_bot = 1` and `bot_name = 'Googlebot'`, `NOT_INTERNAL_BEFORE_RETRO_JOIN`. Google-InspectionTool is excluded |
  | New sign-ups | `profiles.created_at` |
  | Mailing list sign-ups | `mailing_list.created_at`, every new row, unsubscribed since or not. A resubscribe reuses its row, so it is not counted again |
  | Free plans | net change in Free vendors: the count at the window's end minus the count at its start. Free is claimed (`owned_at` set, `claim_ended_at` unset or later, `lib/claimed-vendors.ts`) with no live license. A move to Managed is -1 here |
  | Managed plans | net change in live licenses, one per product slot: licenses started (`created_at`) minus licenses ended (`ended_at`). A renewal re-terms its row and changes nothing. `created_at`, not `starts_at`, because an admin grant may date its term away from the day it lands |
  | Total plans | Free plus Managed. It adds vendors to licenses, so a vendor with three Managed products counts three times |
  | Vendors that edited | distinct `audit_log.vendor_id` over `actor_type = 'user'` rows whose action is in `VENDOR_DATA_EDIT_ACTIONS`: products a vendor creates, company and product edits, versions, integrations, connector mappings, claims, attestations and accepted change requests. "Looks right" reviews, filed contests, review replies, seats, billing and licenses do not count. An AECi admin acting for a vendor does not count |

  The three plan rows (`readPlanNetChanges`) print a signed change: `+1` in green, `-3` in red, `0`
  in ink. A note under the table says what they count. Past counts are rebuilt from stored dates,
  so "Return records to AECi" (clears `owned_at`) and a returning seat (clears `claim_ended_at`)
  lose a little history.

  A `*` marks a window that holds unclassified days. A part that failed to read prints dashes, and a
  note says so. Zero is never printed in place of a failed read.

  Until 2026-12-04 each cell also compared the window with the one before it and printed an arrow
  for a large change. That comparison, and the prior-window and seam reads behind it, are gone.

  The class read covers 30 days. It runs in chunks of `CLASS_SERIES_CHUNK_DAYS` (15) because each
  classified day binds two parameters, and D1 refused a statement with more than 100. Postgres has
  no such cap, but the chunking stays until the D1 workarounds come out (ADR 0065 phase 4).
- **"Needs you".** One line per item, each shown only when non-zero. In order: the telemetry outage
  line (AECI-869), then reviews pending, vendor replies pending
  (`/admin/review-responses`), review updates pending (`/admin/review-updates`), open claims, open
  contests and protests, and open vendor requests. Every line counts toward ` · N need you`. The queue counts come from `readAdminQueueCounts`. A link to
  `/admin/overview` follows, built from `PUBLIC_SITE_URL`. Open listing requests are not listed
  (removed 2026-12-04). The support inbox agent works them from the listing request alert email.
- **`job_runs.detail.metrics`** keeps every earlier field and adds `summary24h`, the 24h figures
  (null where that part failed to read). `mailingListSignUps` and `vendorsEditing` were added
  2026-12-04, and `freePlans` and `managedPlans` 2026-12-14, so older rows lack them.
- **The weekly digest (AECI-2532).** On Mondays the same job builds `buildWeeklyDigest` after the
  daily and sends it to `WEEKLY_DIGEST_TO` (Chris and Bill), production only. The week is Monday to
  Sunday: the job sends it when the reported day is a Sunday (`isWeeklyDigestDay`). It reads
  `collectDigestSummary` with `WEEKLY_WINDOWS`, so the columns are 7d, 30d and All time. The rows are
  the daily's without Unclear visitors, plus New vendors (`vendors.created_at`; only promote inserts
  a vendor) and Reviews published (`reviews.moderated_at` where `status = 'approved'`). It has no
  "Needs you" section. All time reads every row the table still holds (`ALL_TIME_START`). For the plan
  rows it is the count now. Visitors (likely people) and Google crawls reach back only as far as `page_views` is
  kept, 400 days, and the Visitors row's all time starts at the first classified day. A note under the
  table says so. Its outcome is the `weekly` field of the analytics-digest `job_runs` row: `not_due`
  on other days, `crashed` when its read or build threw. A weekly failure never changes the daily's
  outcome.
- **Not emailed any more.** The class breakdown, the three Unresolved lists, the top products and
  traffic sources tables, the sign-ins and moderation sections and the crawler table. The Unresolved
  lists are recorded as counts in `job_runs` and shown nowhere else yet.
- **Not emailed since AECI-2390: the Unresolved-client alert.** Until 2026-12-07 "Needs you" also
  carried one alert sentence per row above 5%, a line when the check could not run, and the subject
  suffix ` · UNRESOLVED CLIENT ABOVE 5%`. The PostHog alert `unresolved-client-share` (AECI-2365)
  now delivers it, from the gauge `aeci.analytics_digest.unresolved_top_share` that the same job
  sends. `docs/OBSERVABILITY.md` "Digest alert: one Unresolved client above 5% of traffic".

**History: the layout from AECI-1346 to AECI-2363.** The notes below describe what the email
printed before AECI-2364. They stay because the collector, the screen and the audit steps still
refer to these figures.

**Since AECI-1346 it led with the four traffic classes** (`ADMIN_PANEL_SPEC.md` §13 **D19**,
Phase 3). The section order is:

1. **Traffic by class (requests).** The classifier version, and "Counts are requests, not
   people." Then four lines in D19(b) order: identified automation, suspected automation,
   browser activity with supporting human evidence, unresolved. Each has views, visitors (§9.8
   pairs) and a day delta. The heuristic caveat sits under the human-evidence line, never in the
   footer. The unresolved-share warning prints when unresolved is above 50% of the classified
   views. Internal traffic is its own line, with the operator-leak figure.
2. **Top Unresolved clients (requests)** (AECI-1579). Up to ten `(user_agent_hash, cf_asn)` pairs
   from the day's Unresolved class: hash prefix, ASN, holder, views, share of the day's classified
   non-internal requests, distinct URLs, reason codes. Requests with no User-Agent header print as
   one "no user agent" client per network, and privacy-signal rows are not listed. A client strictly
   above 5% gets a red callout
   and the subject suffix `· UNRESOLVED CLIENT ABOVE 5%`, which never names the client. A day with no
   clients and a failed read each print their own sentence. A day with no classes omits the section,
   because the class section already says why. `POST_LAUNCH_MONITORING.md` §3b.
3. **The same browser across many networks** (AECI-1644). Up to five browser identities from the
   same population, each summed across every network it used: views, share of the same
   denominator, distinct networks, and the 8-character hash prefix labelled "reference" for
   `ops:identify-traffic-client`. It closes the gap a residential proxy pool opens in list 2, where
   each network holds a small part. A row with no user agent never joins an identity, so privacy
   rows drop out too. The copy is plain words, with no ASN, hash or reason code named. An identity
   strictly above 5% gets its own red callout that says it is the count across networks. A day
   with none, a failed read and a day with no classes behave as in list 2.
4. **Several browsers, one main network** (AECI-1647). Up to three groups of browser identities
   from the same population. An identity's main network is its busiest one, the network that
   carried more of its visits than any other, and identities that share one form a group of three or more. Each line gives the
   group's views on every network, its share of the same denominator, its member count, and the
   main network's holder and number, with the part of the views that network carried. The number
   is printed because `ops:identify-traffic-client --asn` needs it. It closes the gap a program
   opens by rotating its browser name, where each identity holds a small part. The copy is plain
   words and calls a group a lead, not a verdict. A group strictly above 5% gets its own red
   callout. A day with none, a failed read and a day with no classes behave as in list 2.
5. "Most viewed products (excluding classed automation)" and "Traffic sources (excluding classed
   automation)". They drop views classed identified or suspected automation at the day's latest
   classifier version (`automationClassFilterForDay` in `admin-classification.ts`). Views with no
   class are kept. On a day with no classification rows, or when the filter read fails, the
   headings read "(not filtered by class)" and the email prints: "This day has no traffic classes,
   so the product and source tables are not filtered for automation."
6. Sign-ins, moderation, crawler activity, footnotes. Unchanged.

The subject suffix `· UNRESOLVED CLIENT ABOVE 5%` fires when list 2, list 3 or list 4 has a row
above the line (AECI-1644, AECI-1647). There is one suffix for all three, and it never names the
client or the network.

**As-built 2026-10-23 (AECI-1460).** The "Previous measure: requests of unresolved origin" section
is removed, with the PostHog `$pageview` line, the browser-starts line, the corroborated floor and
the automation-signal line. The digest makes no PostHog query. The operator-leak count stays on the
internal line.

The subject never falls back to the residual. The `· NO NETWORK TELEMETRY` suffix stays on every form.

| State | Subject after the day label |
|---|---|
| Classified | `412 with human evidence · 1203 unresolved · 9880 automation (tc-2026.10.2), …` where automation is identified plus suspected |
| Not classified | `· NOT CLASSIFIED`, with no count |
| Class read failed | `· CLASSES UNAVAILABLE`, with no count |

The class section has three states that never look alike. A classified day prints the counts.
A day the classifier did not run prints "The classifier did not run for this day" and no
counts. A failed read prints "The traffic classes could not be read for this day". None of them
prints zeros in place of missing data.

Two seam rules suppress deltas. Both follow D19(c): days counted differently are flagged, never
blended.

- **Classifier seam.** When the reported day and the prior day have different latest versions,
  a line names both versions and the change day. Every class delta prints "not comparable with
  the prior day (classifier changed)" and no arithmetic. A prior day that was not classified
  prints the same with its own reason.
- **Collection-method seam.** When a `POST_LAUNCH_MONITORING.md` §3d row for this tier falls
  between the start of the prior day and the end of the reported day, a line names the change.
  On a row marked not comparable, every class delta prints
  "not comparable with the prior day (collection method changed)". On a row marked comparable,
  the line says the counts stay comparable and the deltas print normally.

The digest's `job_runs.detail` records `classifierVersion`, `classViews`, `classificationSeam`
and `classificationReadFailed` beside the existing fields. Since AECI-1460 it also records
`tablesUnclassified`, and no longer records the `posthog*`, `swarm*`, `verdictFlaggedViews`,
`nonBrowser*`, `pageViewsHumanNetAutomation` or `corroborated*` fields. The raw `pageViewsHuman`
stays. Since AECI-1579 it records `unresolvedClients` (`listed`, `aboveLine`, `topViews`, or null
when the read failed), counts only. Since AECI-1644 it records `unresolvedIdentities` (`listed`,
`aboveLine`, `topViews`, `topNetworks`, or null when the read failed), counts only. Since AECI-1647
it records `unresolvedNetworkGroups` (`listed`, `aboveLine`, `topViews`, `topIdentities`, or null
when the read failed), counts only.

Until AECI-2364 the email also carried top products, a **Traffic sources** breakdown (human arrivals grouped by
`referrer_source` — LinkedIn / Twitter/X / Google / other search engines / Direct /
Other), new sign-ins (`profiles` created) + total registered users, the live
pending-moderation depth (`reviews` where `status='pending'`), and a **Crawler
activity** section listing every bot/crawler and its crawl count for the day
(`is_bot = 1`, grouped by `bot_name`) — all with day-over-day deltas. The human/bot
split is classified at ingest from the raw User-Agent + Cloudflare ASN
(`lib/bot-classification.ts`), because the CF Pro plan yields no `cf_bot_score` and
`user_id` is never captured; the traffic source is classified from the forwarded
eyeball `Referer` (`lib/referrer-classification.ts`, best-effort — Referrer-Policy
strips it, so external sources under-count) (AECI-526 follow-up).

**The residual was qualified in the email itself, and that took four tickets.** It was the
headline until AECI-1346 and was removed by AECI-1460 on 2026-10-23. The list below is history. The history is worth knowing, because the figure read as
authoritative for weeks while being roughly an order of magnitude too high:

- **AECI-575 / §13 D13** — every read excludes the operator-only routes (`/admin/*`,
  `/account`) **and**, since 2026-08-19, any row carrying a verified admin session
  (`is_operator`). The operator's own browsing was 15% of all human public-page views.
- **AECI-582** — the one-time bot backfill **ran on all four tiers on 2026-08-13**. No row
  on any tier is `is_bot IS NULL` any more; production's "reads as human" total fell
  18,322 → 2,096. (The sentence that used to sit here, saying the backfill was still
  pending, was stale from that date.)
- **AECI-658 / AECI-660** — the subject line says **"up to N human views"**, the body labels
  the count an UPPER bound, a PostHog **lower bound** is printed beside it
  (`lib/posthog-query.ts`; absent credentials print an "unavailable" note, never a
  fabricated `0`), and an **Automation signal** line appears when the swarm detectors flag
  anything.
- **AECI-683** — a **corroborated floor** (views arriving with a named external search or
  social referrer, plus the §9.8 visitors behind them) is printed as a third figure, and
  `operatorLeakViews` reports the rows a *lapsed* admin session left unflagged, which the
  `is_operator` flag alone cannot see. The corroborated figure is the only one of the three
  a rotating-proxy pool cannot inflate — a proxy sends no `Referer` at all.
- **AECI-869** — the headline **stopped calling itself human**. Subject and primary stat read
  "N requests of unresolved origin"; the word *human* now appears on the corroborated line
  alone, which names its own evidence. Three further changes travel with it, all in
  `lib/analytics-digest.ts` and all mirrored on `/admin/overview`
  (`ADMIN_PANEL_SPEC.md` §13 **D20**):
  - a **telemetry-health line** in the subject, the body and the HTML tile when fewer than
    `ARRIVAL_CF_COVERAGE_MIN` of the day's full-document arrivals carried a `cf_asn` —
    *"Arrival network telemetry unavailable for this day; network-based exclusions did not
    run."* Absent when healthy, and absent on a day with no arrivals;
  - the **day-over-day delta is suppressed, not hedged**, when either day was blind. Sign-ins
    are exempt: `profiles.created_at` reads no network column;
  - the **PostHog and referrer lines are separate observations**. PostHog is no longer called
    a lower bound — its HogQL filters event, date and host only, and `uniq(person_id)` is an
    identity count, so twice in August its "1 person" was the operator. The email now says
    outright that no figure may be added to or subtracted from another.
- **AECI-870** — a **browser-starts line**, from the `app_started` Tier 2 beacon that has
  fired for every visitor since AECI-643 and that nothing read back until now. It is a
  **second PostHog query** on the same run (two per digest, never more), and it prints as
  *"Browser starts: N (M search-referred)"* beside the `$pageview` line, in the subject-free
  body and the HTML tile. Four things travel with it, all stated on the figure itself:
  - the **operator is excluded**, via a `$identify` retro-join on the admins' Supabase user
    ids — necessary because `$is_identified` is FALSE on the operator's own start rows, and
    the operator was 41 of 109 starts over Sep 7–10;
  - **PostHog-detected bots are excluded** (`$virt_traffic_type`), which is their verdict and
    not ours;
  - it counts **bundle executions, not people** (memory persistence mints a fresh anonymous
    id per page load), and a tracker blocker silences it entirely, so it is a floor with an
    unmeasured gap;
  - it is **never summed** with anything. A `0` renders as `0`, because zero starts on a day
    with arrivals is a broken bundle or a blocked collector rather than a quiet day; a failed
    read prints *"unavailable"* with the reason, never a fabricated zero.

  The event has **no production rows before 2026-09-07**, so it is not charted, not delta'd
  and carries no `metrics_daily` key. `ADMIN_PANEL_SPEC.md` §13 **D21**.

**Read `is_bot = 0` as "not known to be a bot", not "human"**: the ASN half of the ingest
classifier is a hand-maintained list. The absence of a bot match is not evidence of a person, which
is the whole of AECI-869 and why the D19 classes put such rows in Unresolved. See
[`POST_LAUNCH_MONITORING.md`](./POST_LAUNCH_MONITORING.md#3b-traffic-classification--auditing-the-digests-humans-aeci-526-follow-up)
§3b for the weekly audit and the widen/backfill procedure. The detector thresholds are in
`BOT_TRAFFIC_CLASSIFICATION.md` §2.15.
`/admin/overview` renders the same numbers from the same collector, so the screen and the
05:00 email cannot disagree on the figures they share. The top Unresolved clients list (AECI-1579), the cross-network
browser identity list (AECI-1644) and the main-network group list (AECI-1647) sit outside the
collector. Until AECI-2364 only the email showed them. Since then nothing shows them, and only
their alert sentences are emailed (AECI-2365 moves the alert to PostHog). The table in
the email comes from `lib/digest-summary.ts`, not from the collector. Report-only reads; fail-open (absent key/recipient →
`skipped`). The cron runs in **every** deploy env (staging/demo/production)
for liveness. The analytics digest sends from **production only** (`envRule:
'production-only'`, AECI-1220). The data-quality digest sends from **production and demo**
(`'production-and-demo'`). It sends only when a run has something to read. Production sends on an
`error` or `warn` finding, or on a check that failed to run. Demo sends on an `error` finding or a check that failed to run,
never on `warn` alone, because its `warn` findings repeat every day. A clean run sends nothing and records
`aeci.data_quality.email{outcome:not_needed}` and `email: 'not_needed'` in `job_runs`. The rule is
`shouldSendDataQualityDigest` in `lib/data-quality-email.ts`. Suppressed sends write a `notification_sends` row per recipient.
The analytics job records a suppressed send as `skipped` in `job_runs`. Until AECI-1220 the
analytics digest was production-only because its recipient var was unset elsewhere, and
staging also sent a data-quality digest a day about synthetic data.

## Delivery webhooks (AECI-1222)

**`sent` in `notification_sends` means Resend accepted the request. It does not mean the mail
arrived.** Resend reports what happened next through a webhook. `POST /api/webhooks/resend`
on the API Worker records it in `notification_delivery_events` (`DATABASE_SCHEMA.md` §9.9a)
and counts it on `aeci.email.delivery`. Contract: `API_CONTRACTS.md` §6.11.

**Which events.** `email.sent`, `email.delivered`, `email.delivery_delayed`, `email.bounced`
and `email.complained`. Nothing else is stored. Any other type gets a 200 and is counted as
`outcome:ignored`.

- **No opens and no clicks (ruling 2026-10-02).** Apple Mail and corporate link scanners fire
  them on their own, so the data is mostly noise. It is also tracking data that the
  trust-first positioning argues against. Do not subscribe the endpoint to them.
- **Open and click tracking off for `aecintegrations.com`.** Check it in the Resend dashboard
  (Domains → `aecintegrations.com` → Configuration). Record the date and who checked here.
  **Not yet checked: 2026-10-02, AECI-1222 had no dashboard access.**

**How a request is checked.** Resend signs webhooks with Svix. The handler reads the raw body
once and verifies it before parsing (`lib/resend-webhook-auth.ts`, WebCrypto, no dependency):

- The key is the base64-decoded part of `RESEND_WEBHOOK_SECRET` after `whsec_`.
- The signed content is `{svix-id}.{svix-timestamp}.{raw body}`, HMAC-SHA256, base64.
- `svix-signature` holds space-separated `v1,<base64>` entries. Any match passes, which is how
  Svix rotates a secret. The compare is constant-time.
- A `svix-timestamp` more than 5 minutes from the Worker clock is rejected.
- A body over 256 KB is a 413 before the signature is checked. A declared `Content-Length`
  over the cap is refused unread. A body with no declared length is read up to the cap, then
  cancelled.
- A missing header, a bad signature or a stale timestamp is a 401. An unset or malformed
  secret is a 401 for every request plus a `warn` log, once per isolate. Each 401 counts
  `aeci.webhooks.resend.signature_failure{reason}`.

**The shared-account trap.** One Resend team and one key serve every tier, and a webhook
endpoint receives the events of the whole team. Staging's events reach production's
endpoint. So each tier keeps only its own:

| The event's `tier` tag | Production | Staging, demo |
|---|---|---|
| This tier | Recorded | Recorded |
| Another tier | Dropped, `outcome:other_tier` | Dropped, `outcome:other_tier` |
| Absent, and subject `Sign in to AEC Integrations` from `aecintegrations.com` or a subdomain | Recorded as tier `auth`, `supabase-sign-in` | Dropped, `outcome:untagged` |
| Absent, anything else | Dropped, `outcome:untagged` | Dropped, `outcome:untagged` |

**Two Resend teams exist (AECI-1438, 2026-10-23).** A webhook sees only the team it is
registered on, and an endpoint on the wrong team records nothing.

| Team | How to recognise it | What sends through it |
|---|---|---|
| **Worker team** | Owns the `aecintegrations.com` domain with id `a5c5c0cd-1517-42ec-8cfe-b62f4970437d` (us-east-1) | `RESEND_API_KEY`, every transactional send and digest. Since AECI-1438, Supabase sign-in SMTP too |
| **Auth team** | The dashboard that showed only "Sign in to AEC Integrations" mail before AECI-1438 | Nothing, once Supabase SMTP is moved. Do not register webhooks here |

Every delivery webhook is registered on the **Worker team**. The `auth` row in the table above
depends on Supabase SMTP using a Worker-team key (§Magic-link sender). If sign-in mail goes
back to another team, production stops recording it, with no error.

The sign-in stream is matched by subject and sender because Supabase sends it and cannot tag
it. Every tier shares one Supabase project, so it is one stream, and production alone records
it. The subject is the one both GoTrue slots carry (§Magic-link sender). Change the subject
there and `SIGN_IN_SUBJECT` in `lib/notifications/delivery-events.ts` in the same PR, or
sign-in events start dropping as `untagged`.

**One row per event.** Resend's docs describe `data.to` on every email event, `email.sent`
included, as the "Array of impacted recipient email addresses"
(https://resend.com/docs/webhooks/emails/bounced). They do not say an event is sent per
recipient, and they say nothing about BCC. So an event that names more than one address cannot
be pinned on any one of them. The handler stores every event as exactly one row and counts the
metric once:

- **One address named:** the row carries that address's `recipientHash` and joins the ledger.
- **Several addresses, or none:** the row is unattributed. `recipient_hash` is `''`,
  `notification_send_id` is NULL, and there is no ledger join. The `notification_id` comes from
  the message's tag. An address search never finds it.
- `EMAIL_BCC` addresses are set aside before counting. See the BCC rule below.

**The join.** `data.email_id` is the ledger's `provider_message_id`. A single-address event picks
its ledger row by `recipientHash`, and the earliest matching row wins:

- A digest makes one Resend call for several recipients. If Resend reports per recipient, each
  recipient finds its own row. If it reports one event naming all of them, the event is
  unattributed.
- The operator `COPY:` writes one row per operator address. Same rule.
- A retried keyed send can get the first send's id back through `Idempotency-Key`. The
  earliest row is the send that went.
- **A BCC copy has no ledger row, and no event is ever attributed to it.** Resend's docs do
  not say whether a BCC address appears in `data.to`. So the handler sets the tier's `EMAIL_BCC`
  addresses aside (none today, since AECI-1220) before counting, parsed as the send path parses them, with no tier refusal
  filter. A bounce to `[user, support]` with support in `EMAIL_BCC` joins the user's row. If
  only one BCC address is named, the event is attributed to it only when that address has a
  ledger row for the message: the operator `COPY:` send, which goes to support and keeps its
  own rows. Otherwise it is stored unattributed. No ledger row is invented.
- **Staging redirects every send to the support inbox (2026-10-09, §Tier delivery policy).**
  So a staging event names `support@aecintegrations.com`, while the ledger rows sit under
  the intended recipients. When the event names exactly that one address, the handler reads
  the rows for the message id instead. Rows under one recipient hash attribute the event to
  that recipient and join the earliest row. Rows under several hashes, such as a digest to
  two addresses, or no rows at all, leave it unattributed. Only staging passes the redirect
  address in, so production still reads a support event as the support address.
- **An event that lands before `finalizeSend` stores the message id stays unjoined.** The ledger
  row gets `provider_message_id` only after Resend's send call returns. An event that arrives
  first, in practice only `email.sent`, finds no row and is stored with `notification_send_id`
  NULL. Nothing re-joins it later.
- A ledger outage leaves the same NULL. Only `sent` rows carry an id, so `failed`, `unknown`
  and unparsed sends never get events.

**Idempotent.** The UNIQUE `(svix_id, recipient_hash)` index makes a Resend retry insert
nothing. A retry carries the same body, so an unattributed event lands on `(svix_id, '')` again. The handler still answers 200 and counts `outcome:replay`.

**Failure.** A database error is a 500, so Resend retries the delivery. This is the opposite of the
send ledger, which fails open, because here the retry is the only copy of the event. Telemetry
never changes the response.

**Not built here.** Resend already keeps a suppression list for hard bounces and complaints,
so AECi keeps no second one.

**Where to look now (AECI-1223).** `/admin/email` (Operations → Email, `ADMIN_PANEL_SPEC.md`
§5.14) reads both tables. It shows a per-template summary for 7 and 30 days, every send newest
first with its latest delivery report, and on production the sign-in stream's counts. To answer
"did this person get our email", type their full address into the search: the API hashes it
and matches the ledger. A partial address finds nothing, by design (ADR 0038). The address
search also lists the person's delivery reports with no ledger row, which is where a sign-in
link or a blind copy shows when Resend's event names that address alone. The summary's delivery
columns count events, so a multi-address event counts once. Each row links to the message in the Resend dashboard. Open Resend
only for what our tables do not hold: the rendered message and Resend's own suppression list.

**Operator steps per tier** (`environments.md` has the per-tier table):

1. In the Resend dashboard of the **Worker team** (the one owning domain `a5c5c0cd…`), add a
   webhook endpoint `https://<host>/api/webhooks/resend` with the five events above.
   Production is `www.aecintegrations.com`, demo `demo.aecintegrations.com`, staging
   `staging.aecintegrations.com`.
2. Copy that endpoint's signing secret into the GH secret `RESEND_WEBHOOK_SECRET_PRODUCTION`,
   `_DEMO` or `_STAGING`. The next deploy or promote pushes it. On production the secret is
   required (AECI-1438): a promote without it fails preflight. If you replace the production
   endpoint, update the GH secret before the next promote.
3. Staging sits behind Cloudflare Access, which would refuse Resend's request. See
   `access.md` §Resend delivery webhook before registering staging.
4. Send a test event from the Resend dashboard and look for `outcome:recorded` or
   `outcome:other_tier` on `aeci.email.delivery`.
5. After the next real send, check that `notification_delivery_events` holds a row for it.
   Zero rows while sends carry a Resend id means the secret is missing or the endpoint is on
   the wrong team. A steady `aeci.webhooks.resend.signature_failure{reason:missing_secret}`
   is the first; silence on both metrics is the second.

## Sending switches (AECI-1224)

Before AECI-1224, stopping a misbehaving email or the support copy took a `wrangler.jsonc`
change and a deploy. Now an operator pauses it on `/admin/email` (`ADMIN_PANEL_SPEC.md`
§5.14 "Sending switches", §13 D24). Switches cover our own sending only. Resend account
settings, such as tracking and domains, stay in the Resend dashboard, and the Worker never
holds a full-access Resend key (ruling 2026-10-02).

**What can be paused.** `pausable` on each registry entry decides
(`apps/api/src/lib/notifications/registry.ts`, the Pausable column of `NOTIFICATIONS.md`).
Only `email` and `email+portal` entries may be pausable. Anything security- or
obligation-bearing stays on: seat invites, claim and review decisions, the account-deleted
confirmation, and every vendor email that carries a deadline. Operator alerts, the two cron
digests, receipts and the attestation nudge digest are pausable. The Supabase sign-in email
is sent by Supabase, so no switch here can stop it. The support copy has its own switch,
the reserved key `support-copy`.

**Where it is stored.** `notification_settings` (`DATABASE_SCHEMA.md` §9.13), one row per
switch an operator has touched, in each tier's own database. A missing row means enabled. A
switch on staging pauses staging only.

**What the transport does.** Both layers in `lib/email.ts` read the switches once per send
call: one database query, for the template and `support-copy`, after the `skipped`
check. Nothing is cached across calls, so a pause stops the very next send.

| Switch | Effect on a send |
|---|---|
| Template paused | No Resend call. One `paused` ledger row per recipient, `aeci.email.send{outcome:paused}` (the digests count it through `recordEmailSend`), and a log line with the template, the tier and a recipient hash, never the address. Returns `'paused'` |
| Support copy paused | The `bcc` field is dropped. The separate `COPY:` of an unsubscribable send is not sent, and each copy address gets a `paused` ledger row under the `-operator-copy` id. The recipient's own email is unchanged |
| Row for a non-pausable entry | Ignored. A row left from before an entry became always-on cannot stop it |
| Read fails | **Fail open.** The send goes ahead as if every switch were on. It warns (the transactional layer to PostHog with `source: 'email'`, the digest layer to the console) and counts `aeci.email.switches.unavailable{layer}`. A database hiccup must not drop a seat invite |

**What a pause means to each caller.** A paused send holds no dedupe key, so a later run can
send it after a resume. Resuming does not replay what was skipped. The attestation sweep
treats a paused digest like a mute: the finding still gets its portal row and its 30-day
dedupe. The entitlement-expiry sweep never stamps its fence on `paused`. The data-quality
and analytics digest jobs record a paused send as a `skipped` `job_runs` row, so liveness
still shows in `/admin/system`.

**Who can change it.** An admin, through `PUT /api/admin/email/switches/:key`
(`API_CONTRACTS.md` §6.10, "Sending switches"). Pausing a non-pausable entry is a `400
NOTIFICATION_NOT_PAUSABLE`. Every change writes a `notification_settings.updated` audit row
in the same batch. It is not the per-seat nudge mute in `notification_preferences`, which is
a seat's own choice about the attestation digest.

## Secrets & vars

| Name | Kind | Where | Notes |
|---|---|---|---|
| `RESEND_API_KEY` | Wrangler **secret** | API Worker, staging + production | CI pushes it from a **single shared, un-suffixed** `RESEND_API_KEY` GH secret — one Resend account/key spans every env (like `SUPABASE_ANON_KEY`); `deploy.yml`, `promote-to-demo.yml`, and `promote-to-prod.yml` all push the same secret. Graceful warn-and-skip; absent → sends `'skipped'`. |
| `RESEND_WEBHOOK_SECRET` | Wrangler **secret** | API Worker, staging + demo + production | The Svix signing secret of that tier's Resend webhook endpoint (§Delivery webhooks). **Per tier, not shared**: each endpoint has its own, so CI pushes `RESEND_WEBHOOK_SECRET_STAGING` (`deploy.yml`), `_DEMO` (`promote-to-demo.yml`) and `_PRODUCTION` (`promote-to-prod.yml`) under this one name. **Required on production since AECI-1438**: preflight fails without it and the post-deploy Worker check asserts it. Staging and demo are warn-and-skip. Absent → every event 401s. Never in local dev or on the web Worker. |
| `EMAIL_FROM` | plain `var` | API Worker, per env (`wrangler.jsonc`) | Resend `from`; `Name <addr>` on the verified sending domain. **One value on every tier: `AEC Integrations <notifications@aecintegrations.com>`.** |
| `EMAIL_BCC` | plain `var` | API Worker, per env (`wrangler.jsonc`) | **Unset on every tier since AECI-1220.** When set, it is a Resend `bcc` on every send from both transports, except a send with a `List-Unsubscribe` header, which gets a separate `COPY:` message instead (see the transport notes above). Comma/whitespace-separated list (`parseRecipients`). An address already in `to` is dropped. Absent → no `bcc` field. **Why it is off:** the send ledger `notification_sends` records each send, and the copies kept personal data in Microsoft 365 after an account deletion. **To turn it back on:** add one plain `EMAIL_BCC` var line per tier in `apps/api/wrangler.jsonc` and deploy. The code path, the operator `COPY:`, the support-copy switch on `/admin/email` and the delivery-events BCC handling all stay in place. |
| `DATA_QUALITY_EMAIL_FROM` | plain `var` | API Worker, staging / demo / production | `from` for the daily data-quality digest (AECI-241). **Same address as `EMAIL_FROM`** — see the note below. |
| `PUBLIC_SITE_URL` | plain `var` | API Worker, per env | Builds absolute links in emails; absent → link omitted. |
| `SUPPORT_EMAIL` | plain `var` | API Worker, staging + demo + production | **`support@aecintegrations.com` on all three tiers (AECI-1220).** The one recipient of every operator email: moderation, lead capture, feedback, new claim, contest and protest alerts, the stuck-request alert, the `entitlement-expiring-admin` term warnings, the stale-claim alert, the `attestation-ops-digest`, and the two cron digests. **One address only.** The digests parse it as a list, but the transactional alerts pass it to Resend verbatim, and on demo and locally the tier policy refuses a value with a comma in it. Staging delivers it to the support inbox whatever it holds. Absent → every operator send is a `skipped` no-op and the triggering action still succeeds. The metric and log line each sender emits are the backstop. It replaced `ADMIN_ALERT_EMAIL`, `CLAIM_ALERT_EMAIL`, `FOUNDER_ALERT_EMAIL`, `DATA_QUALITY_EMAIL_TO` and `ANALYTICS_DIGEST_EMAIL_TO`. `digest-analytics` and `stale-claim-ticket-alert` send from production only, and `digest-data-quality` from production and demo, whatever this var says (§Tier delivery policy). |
| `WEEKLY_DIGEST_TO` | secret | API Worker, production | **The one exception to `SUPPORT_EMAIL` as the only operator recipient (AECI-2532).** Chris and Bill, comma-separated, for the Monday weekly digest. A secret so the personal addresses stay out of the repo: `wrangler secret put WEEKLY_DIGEST_TO --env production`. Absent → the weekly send is `skipped` and the daily is unaffected. |

> **Every `_FROM` in the repo is `notifications@aecintegrations.com`, deliberately (2026-08-26).**
> `aecintegrations.com` is the Resend-verified sending domain (§Deliverability below), and it is
> the only domain a `_FROM` may use. Until 2026-08-26 `DATA_QUALITY_EMAIL_FROM` read
> `AECi Data Quality <support@thewbsproject.com>` on **staging and demo** while production
> already used the `aecintegrations.com` address, and two `wrangler.jsonc` comments asserted that
> `thewbsproject.com` was the verified domain — directly contradicting §Deliverability. That
> divergence is now removed: all four tiers carry the identical address for both vars.
>
> `thewbsproject.com` still appears in the repo, but never as a Resend sender. Nothing sends
> **from** it. It used to appear as a published contact, the `reviews@` mailto link on the legal
> pages. There is no reviews@ mailbox, so since 2026-10-09 (AECI-1265) review reports go to the
> same address as everything else. The public contact address on the contact, legal, methodology
> and help pages is `support@aecintegrations.com`.

**One-time ops step (not in CI):** provision the keys —

```bash
gh secret set RESEND_API_KEY     # single shared key from the Resend dashboard (all envs)
```

Until these exist, deploys still succeed and email simply no-ops (`'skipped'`).
Local dev: set `RESEND_API_KEY` + `EMAIL_FROM` in `apps/api/.dev.vars` to exercise
real sends (see `.dev.vars.example`). Local runs as a non-production tier, so mail
reaches internal addresses only (§Tier delivery policy).

## Magic-link sender (Supabase Auth → Resend SMTP) — ops, no app code

**Not link-tagged (AECI-1209).** The sign-in email carries no `utm_*` or `n`. It is a
sign-in step, not a notification, its one link is a Supabase verify URL, and no ledger row
exists for it. See §Link tagging.

Supabase Auth sends magic links itself; to send them **from Resend** (rather than
Supabase's rate-limited built-in sender, which 429s `over_email_send_rate_limit`),
configure **custom SMTP** in the Supabase project's dashboard
(Authentication → Emails → SMTP). There is no app code for this.

Per [ADR 0017](./adr/0017-single-supabase-auth-project-across-environments.md) there
is now **one** shared auth project across all environments, so custom SMTP is
configured **once**, on that project (ref `ktuhnlypztujpsseujzx`):

- **Host:** `smtp.resend.com`  **Port:** `465` (TLS; `587` STARTTLS also works)
- **Username:** `resend`  **Password:** a **sending-only** Resend API key (`re_…`) created on
  the **Worker team** (§Delivery webhooks, "Two Resend teams exist"). Use its own key, not
  `RESEND_API_KEY`, so either can be rotated alone. It must be on the Worker team because the
  production delivery webhook sees only that team's events. A key from any other team still
  sends, but the sign-in stream disappears from `/admin/email` (AECI-1438).
- **Sender:** the `EMAIL_FROM` address/name on the verified domain — use a
  **dedicated subdomain** (e.g. `mail.aecintegrations.com`) so its SPF/MX records
  don't conflict with the apex's Microsoft 365 mail.
- Keep Supabase's default rate limits sane; Resend handles delivery. (The built-in
  sender 429s `over_email_send_rate_limit` — that's why custom SMTP is required.)

### The template itself lives in `docs/email-templates/magic-link.html`

The dashboard is where it **runs**; that file is where it is **reviewed**. Edit both in the
same PR, or the repo copy becomes a lie. Paste it into Authentication → Emails → **Magic
Link** *and* Authentication → Emails → **Confirm signup** — the same HTML in both, and the
same subject in both. The next subsection is why.

What the template does beyond the GoTrue default, and why:

| Element | Why it is there |
|---|---|
| "AEC Integrations" wordmark + brand in the `h1` | An auth email that never names its sender reads as phishing, especially to this audience, who sit behind aggressive corporate mail security. |
| `{{ .Email }}` named in the body | Tells a recipient with several addresses which account the link opens, and is a quiet anti-phishing cue. |
| **A specific expiry** ("60 minutes"), not "shortly" | Vagueness makes people hesitate and then act too late, and every "my link didn't work" is avoidable support load. **This number must match Authentication → Emails → Email OTP Expiration.** `supabase/config.toml`'s `otp_expiry = 3600` mirrors it locally only. |
| Paste-able `{{ .ConfirmationURL }}` under the button | Corporate gateways rewrite or strip buttons routinely; this is the escape hatch. |
| "If you did not request this…" | Anyone can type someone else's address into the sign-in form. That person needs to know it is safe to ignore. |
| The operator's postal address under the wordmark | Twin of the house footer's second row (AECI-1591). It must match `OPERATOR_POSTAL_ADDRESS`. |
| VML `roundrect` in an `[if mso]` block | Outlook for Windows does not render a padded `<a>` as a button. |
| `color-scheme: light only` | The email counterpart of the Stage 1 light-only rule (AECI-226). A client hint, not a guarantee. |
| Tables, inline styles, 600px | Email clients, not browsers. No flex, no grid, no classes. |

**Subject line:** `Sign in to AEC Integrations`. It names the brand, which is what makes the
message findable later by search.

### Two templates, one file (AECI-984)

`apps/web`'s `sendMagicLink` calls `signInWithOtp({ shouldCreateUser: true })`
(`apps/web/src/app/auth/auth.service.ts`), so one visible button — "Email me a sign-in
link" — covers first-time and returning users alike. **GoTrue does not treat them alike.**
While **Confirm email** is on, it sends:

| The address is | GoTrue sends | Dashboard slot |
|---|---|---|
| already in `auth.users` | the sign-in link | Authentication → Emails → **Magic Link** |
| never seen before | a signup confirmation | Authentication → Emails → **Confirm signup** |

Until AECI-984 only Magic Link was customised, so the **first** email anyone ever received
from AECi was the Supabase default, worded as account registration, for a page that never
mentioned registration. Both slots now carry `docs/email-templates/magic-link.html`
verbatim, with the subject `Sign in to AEC Integrations` on both. `{{ .Email }}` and
`{{ .ConfirmationURL }}` are valid in either context, so the HTML needs no variant — and a
single file is deliberate, because two near-identical auth templates drifting apart is the
defect being fixed.

**Read the live setting** — this is the one value that decides which slot fires, and it is
dashboard state no repo check can see:

```bash
curl -s "https://ktuhnlypztujpsseujzx.supabase.co/auth/v1/settings" -H "apikey: $SUPABASE_ANON_KEY"
```

`mailer_autoconfirm: false` means **Confirm email is on** and both slots are live. Verified
`false` on 2026-09-16. If it ever reads `true`, only Magic Link fires and Confirm signup
becomes dead config — do not delete it, because the setting can be flipped back from the
dashboard without a deploy.

**Why not just turn Confirm email off.** It would collapse the two slots into one, and
AECI-984 rejected it. With `mailer_autoconfirm: true` GoTrue's public
`POST /auth/v1/signup` returns an **immediately usable password account for any address**,
including one the caller does not own (`disable_signup` is `false`). Vendor claim grants
resolve claimants by email — `AUTH_AND_RLS.md` §3.1 seam #4a — so a squatted address could
later inherit a vendor seat. One dashboard paste is cheaper than that exposure.

**Known gap, deliberately not solved here.** Corporate link scanners (Mimecast, Proofpoint,
Defender) prefetch URLs to inspect them, and a magic link is single-use, so a scanner can
consume the token before the human clicks. The symptom is users reporting "invalid or expired
link" on a first click. The fix is offering the 6-digit `{{ .Token }}` as an alternative
(`otp_length = 6`), which needs an OTP entry route in `apps/web` calling `verifyOtp` — a
feature, not a template edit. Build it if that symptom appears.

**Second known gap, narrowed by AECI-1222: AECi still has no record that a magic link was
sent.** Every send in `lib/email.ts` emits `aeci.email.send{outcome,template}` and writes a
ledger row. GoTrue mail bypasses that path entirely. Since AECI-1222, production records what
happened to it after Resend took it: delivered, delayed, bounced or marked as spam, as
tier `auth` in `notification_delivery_events` and on `aeci.email.delivery` (§Delivery
webhooks). A sign-in email that GoTrue never handed to Resend still leaves no trace in AECi.

`supabase/config.toml` is **local-only** (magic links land in Inbucket at
`:54324` during `supabase start`); deployed SMTP lives in the dashboard.

Custom SMTP is configured at the **project** level, so it carries *every*
GoTrue-originated mail (magic link, confirm signup, recovery, invite) — not just magic
links. AECi triggers **two** of those four: magic link for a known address and confirm
signup for an unknown one, which is why both slots carry the same template (above).
Recovery and invite are never triggered — there is no password-reset flow, and vendor
claimants are provisioned silently (below). *(Corrected 2026-09-16, AECI-984. This
paragraph previously ended "Today magic link is the only one AECi actually triggers",
which is what let the Confirm-signup default ship unnoticed.)*

### The vendor-claim account is provisioned WITHOUT a GoTrue email (AECI-527)

When a vendor claim is approved for a claimant who has no account, seam #4b
(`AUTH_AND_RLS.md` §3.1) creates the `auth.users` row with
`POST /auth/v1/admin/users` + `email_confirm: true` — **silently**. No GoTrue invite
email is sent. Onboarding is the `claim-approved` template above (§9 of
`STAGE_2_VENDOR_PORTAL_SPEC.md` / AECI-528) plus the ordinary magic-link login, both
of which we control and instrument.

**Call site (AECI-519 / AECI-528).** The `claim-approved` / `claim-rejected` sends
fire post-commit (`waitUntil`) from `PATCH /api/admin/claims/:id`
(`routes/admin-claims.ts`) — approve and reject respectively, to the claim's
`submitter_email`. AECI-519 shipped the send as an **injectable seam**
(`SendClaimDecisionEmail`) defaulting to a no-op; **AECI-528 injects the real
`lib/email.ts` `sendClaimDecisionEmail`** at the route registration (`index.ts`) and
widened the seam to carry the claimed target's display name (`targetName`, resolved via
`resolveRequestTargets`) + the `invited`/`linked` `identityOutcome` the approved
template branches on. Fail-open like every send: absent `RESEND_API_KEY`/`EMAIL_FROM`
→ `'skipped'`.

**Why not `POST /auth/v1/invite`:** its email links to
`/auth/v1/verify?type=invite&redirect_to=…`, which hands back the session in a URL
**fragment**, and `apps/web`'s `/auth/callback` requires a PKCE `?code=` — so the link
dead-ends. It would also emit **no** `aeci.email.send` metric (GoTrue sends it, not
`lib/email.ts`), so a failure would be invisible. Reconsidering it means clearing all
four of these first:

1. **Customize the "Invite user" template** (Authentication → Emails → Invite user).
   The Supabase default mentions neither AECi nor the vendor being claimed.
2. **Allow-list the `redirect_to`.** Supabase only honours it if it matches the
   project's Redirect-URLs list; otherwise it **silently** falls back to the Site URL
   (see `environments.md`) — so a staging invite would land the claimant on
   demo/prod.
3. **One shared project ⇒ one template and one Site URL for every environment**
   (ADR 0017). Editing the template edits production.
4. **A landing page that consumes a fragment session** (or an `/auth/callback` that
   accepts `token_hash`) — otherwise see the dead-end above.

Also note **DMARC is `p=quarantine` on a young domain** (below): for an *invite* that
is materially worse than for a receipt, because spam-filing blocks onboarding
outright and there'd be no metric to notice. Locally, GoTrue mail lands in Inbucket at
`:54324` during `supabase start`.

## Deliverability

The sending domain (`aecintegrations.com`) must have, in DNS (Resend sends via Amazon SES):

- **SPF** — on the `send.aecintegrations.com` return-path subdomain: `v=spf1 include:amazonses.com ~all` (aligns to the org domain under relaxed DMARC).
- **DKIM** — the `resend._domainkey` record Resend issues; it signs as `d=aecintegrations.com` (DMARC-aligned).
- **DMARC** — a `_dmarc` policy record. Currently `p=quarantine` with a `rua` for aggregate reports. `quarantine` means receivers **junk** on any DMARC doubt.

**Verify the domain in the Resend dashboard before provisioning prod keys**, or every send returns `403 domain not verified` (the app fail-opens, so nothing bounces to the user, but nothing arrives either — the AECI-327 welcome-email symptom).

**Gmail vs. Microsoft 365 placement.** With `p=quarantine` and a brand-new sending domain (no reputation), Gmail will often route mail to **spam** while M365 tenants inbox it — even when SPF/DKIM/DMARC all pass. This is reputation/warm-up, not an auth failure. Levers: consistent low volume + recipient engagement (mark "not spam"), a `List-Unsubscribe` header (below), and DMARC `rua` reports to watch pass/fail per receiver.

**List-Unsubscribe (AECI-537).** The `mailing-list-welcome` template now sets a true one-click opt-out when it has both a public host (`PUBLIC_SITE_URL`) and the subscriber's `unsubscribe_token`:

```
List-Unsubscribe: <https://<host>/api/unsubscribe?token=…>
List-Unsubscribe-Post: List-Unsubscribe=One-Click
```

The https target is the public SSR host, which forwards `POST /api/unsubscribe` to the private API Worker via the `/api/*` passthrough; the header carries no other value. The in-body opt-out link points at the human-facing `/unsubscribe?token=…` page (which confirms, then POSTs the same endpoint). When the host or token is missing (local only, since every deployed tier sets `PUBLIC_SITE_URL`), there is **no opt-out line and no header**. Until AECI-1220 the header also carried an `unsubscribe@<sender-domain>` mailto and the no-host footer named that mailbox. Nobody owned the mailbox, so both are gone. See `POST /api/unsubscribe` in `docs/API_CONTRACTS.md` §6.13 and the `/unsubscribe` page (`apps/web/src/app/unsubscribe/`).

**The attestation digest is the second unsubscribable send (AECI-1204).** `attestation-digest`
sets the same two headers, with a different target: `List-Unsubscribe: <https://<host>/api/notifications/nudges/mute?token=…>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. There is no mailto fallback. The target is the seat's mute token, a bearer capability, so it appears only in the header and the footer link and is never logged. An unmute in the portal rotates it, so the header and link in an earlier digest answer `{ ok: false }`. The web client strips `token` query parameters from every PostHog URL property before capture, and the confirm page drops the token from the address bar once it has read it (AECI-1197 review). The footer link goes to the `/notifications/mute` confirm page, which mutes only on a click. Without `PUBLIC_SITE_URL` or a token, the digest sends without the headers and without the link. Contract: `API_CONTRACTS.md`, `POST /api/notifications/nudges/mute`.

**The vendor claim nudge is the third unsubscribable send (AECI-1305).** `vendor-claim-nudge` sets the same two headers, with its own target: `List-Unsubscribe: <https://<host>/api/notifications/marketing/mute?token=…>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. The target is the account's marketing token (`notification_preferences.marketing_mute_token`), a bearer capability kept apart from the nudge `mute_token`. A nudge unmute rotates `mute_token` and leaves the marketing token alone, so the link in a sent nudge email keeps working. The footer link goes to `/notifications/mute?token=…&list=marketing`, the marketing variant of the confirm page. The opt-out covers marketing email only. Contract: `API_CONTRACTS.md`, `POST /api/notifications/marketing/mute`.

## Testing

- `apps/api/src/lib/email-layout.spec.ts` — the house layout in isolation: the card, the
  hardcoded production logo URL, the alt-text-on-Forest fallback, the Forest CTA and its
  VML twin, the paste-able URL, escaping, the postal address in both parts, and that the
  text half carries no sign-off.
- `apps/api/src/lib/email.spec.ts` — mocks `fetch`; asserts each template's POST
  payload + the `sent` / `failed` / `skipped` / `suppressed` outcomes (fail-open, never
  throws).
- `apps/api/src/lib/email-ledger.spec.ts` and
  `apps/api/src/lib/notifications/send-ledger.spec.ts` — the send ledger against the
  Postgres test harness: the Resend id stored, the dedupe refusal with no fetch, a failed
  send releasing its key, suppressed and skipped rows, one digest row per recipient, and
  the fail-open path. Its fixture defaults `ENV` to `production`; the AECI-1198 suites override it.
- `apps/api/src/lib/notifications/delivery-policy.spec.ts` — the tier policy on every
  tier, against internal, outside, mixed-case and lookalike addresses. The
  `claim-approved` suite additionally asserts the layout markup, so a regression off the
  house layout fails rather than quietly shipping.
- `apps/api/src/lib/notifications/resend-tags.spec.ts` — the tag sanitizer, and the `tier`
  and `notification_id` tags on all three Resend call sites (AECI-1222).
- `apps/api/src/lib/resend-webhook-auth.spec.ts` — Svix verification, including Svix's
  published test vector, rotation, a changed body, a swapped id and the 5-minute window.
- `apps/api/src/lib/notifications/delivery-events.spec.ts` — the tier filter and the
  sign-in stream match.
- `apps/api/src/routes/resend-webhook.spec.ts` — the route against the Postgres test harness: the
  join, a replay recorded once, the tier drops, ignored types, and no address or hash in
  any metric or log.
- `lib/admin-alert.spec.ts` — the sweep seam delegates to the transport.
- `routes/{reviews,admin-reviews,account}.spec.ts` — assert the right send fires
  (mocked `lib/email`) with the correct recipient/payload, and that a send never
  affects the response.

**There is still no way to look at an email.** No preview route, no render script, no
snapshot. The specs assert on the POST payload and never render anything, so a layout
regression that keeps the strings intact passes. Rendering one means calling
`renderEmailHtml` from a throwaway script and opening the output; note the logo will
404 locally, because `EMAIL_LOGO_URL` is fixed to production.
