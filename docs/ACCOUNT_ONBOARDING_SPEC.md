# Account onboarding: the "About you" form

**Issue:** AECI-1296. **Stage:** 2.1, admitted as a named exception (`STAGE_2_1_SPEC.md` §3.3.6).
**Status:** built 2026-10-13.

This is the contract for the short form a new account sees after first sign-in. It says what we
ask, where it is stored, who can read it, and how it pre-fills the review form.

## 1. Why

New accounts tell us nothing about the person. `profiles` holds only a display name. The answers
serve two purposes:

- **Segmenting users later.** Who signs up, what kind of firm, what role.
- **Pre-filling the review form.** Role and firm fill in for the reviewer, who can still change them.

There is also a vendor tie. A user who says they work for a software company is recorded as one
(`company_type` in `SOFTWARE_COMPANY_TYPES`, §2.1). The form shows them no claim prompt. The in-form note and its
link to `/vendor-program` were removed on 2026-10-13 by Chris's decision. Those users get the claim
offer by email instead, once, at least 3 days after sign-up (§1.1, AECI-1305). It goes to `software_vendor`
(AEC software) accounts only. The other software types are not AEC vendors as a rule. Since
AECI-1595 the form discloses that email in a one-line hint under the `software_vendor` answer (§2).
The hint has no link and asks for nothing, so it is not a claim prompt.

### 1.1 The claim nudge email

**Built 2026-10-29 (AECI-1305).** One marketing email, `vendor-claim-nudge`, sent once per account.
It says the company can claim its listing for free and links to `/vendor-program`. Rulings from
Chris on 2026-10-29 set the delay, the opt-out and the link.

**Switched off (ruled 2026-10-31). Every gate has landed (2026-11-06).** The job sends nothing
until the API var `VENDOR_CLAIM_NUDGE_ENABLED` is `"true"`. Production holds it at `"false"` in
`apps/api/wrangler.jsonc`, and the job records `skipped` (`disabled`) before it reads anything.
These had to land first:

- The Privacy Policy names marketing email and its opt-out (`docs/LEGAL_IMPACT_REVIEW.md` §1):
  AECI-1583.
- The house footer carries the operator's postal address (`docs/email.md` §House layout):
  AECI-1591.
- The opening line states no account age, because the first runs reach accounts up to 365 days
  old: AECI-1595.
- Counsel Q30 (2026-11-06): AECI-1595. The email's first paragraph labels it an advertisement. The
  copy never implies the reader speaks for the company or can claim for it. Tests hold the
  one-per-account cap with no follow-up, and that the opt-out stops all marketing email. The
  "About you" form discloses the email beside the vendor answer (§2).

The Vendor Terms do not need to name marketing email (Chris, 2026-11-06). The nudge only reaches
accounts with no claim or seat, so its reader has never accepted the Vendor Terms. Turning the
email on is Chris's call, and a one-line change to the production var.

**Production only (ruled 2026-10-29).** On staging, demo and local the job records `skipped`
(`not_production`) before it reads anything. It sends nothing, writes no preference row and mints
no token there. Staging would otherwise redirect up to 50 of these a day to the support inbox.

**Who gets it.** The daily `vendor-claim-nudge` cron (`0 15 * * *`) reads the candidates in one
query. A candidate has all of these:

- `profile_details.company_type = 'software_vendor'`.
- `profiles.role = 'reviewer'`, no `vendor_id`, and not banned. This leaves out seats and admins.
- `profiles.created_at` at least 3 days ago and at most 365 days ago. Nothing is sent on the day of
  sign-up. The first runs reach existing accounts too.
- No marketing opt-out, and no ledger row under its key.

Claims, listing requests, confirmations and invites are keyed by address, not by profile. So these
checks run after the address lookup. An account is skipped when its address has any of these:

- a claim (`vendor_requests.kind = 'claim'`), whatever its status;
- an open `listing_requests` row;
- an unconfirmed, unexpired `request_confirmations` row;
- a pending `vendor_seat_invites` row: not accepted, not revoked, not expired;
- a `mailing_list` row it unsubscribed.

A skipped account is a candidate again the next day. An invite that expires unaccepted makes it
eligible again.

**How much.** At most 500 candidates are read and 50 emails sent per run. The backlog of existing
accounts drains over a few days. The job is queue-backed on `ATTESTATION_NOTIFY_QUEUE`.

**Once only.** The send-ledger key is `vendor-claim-nudge:{profileId}`. Ledger rows are pruned after
400 days. The window ends at 365 days, so the key always outlives it (`DATABASE_SCHEMA.md` §9.9).

**Opt-out.** The email carries a one-click `List-Unsubscribe` header and a footer link. Both use the
account's marketing token in `notification_preferences` (`DATABASE_SCHEMA.md` §9.10). The footer
opens `/notifications/mute?list=marketing`, a confirm page. The opt-out covers marketing email
only. A mailing-list unsubscribe of the same address also stops this email.

**Copy.** Subject and heading: "Your company's listing on AEC Integrations". The first paragraph is
the advertisement label, "This is an advertisement from AEC Integrations." The reader may have
signed up a year ago and may not remember the site. So the body next says they have an account on
AEC Integrations, what the site is, and that when they signed up they said they work at an AEC
software company. It names no account age. It then says their products and integrations may already
be listed, that a vendor can take over those listings, that this is called claiming and is free. A
claim is made for the company by someone who can act for it. A claimed company's team can correct,
confirm and describe. The copy never says the reader can claim. The inbox preview is the claiming
paragraph, not the label. The one button is "See how claiming works", to `/vendor-program`. It names
no paid feature. The footer note adds "Unsubscribing stops all marketing email from us." to the
once-only line. `docs/email.md` has the template notes.

Production only, and pausable from `/admin/email`. No operator copy. Out of scope: any prompt on
`/welcome` or `/account`, and an unmute toggle.

## 2. The questions

One screen. Only the display name is required. "Skip for now" is always available.

| # | Question | Input | Asked of | Stored in |
|---|---|---|---|---|
| 1 | Display name | Text, 1 to 80 characters, pre-filled from the provider name (Google, Microsoft and LinkedIn each supply one) | Everyone | `profiles.display_name` |
| 2 | Where do you work? | Single choice in three groups (§2.1) | Everyone | `profile_details.company_type` |
| 3 | Your role | Single choice. The review-form role list, or the software company role list (§2.2) | Everyone | `profile_details.primary_role` |
| 4 | Company size | Single choice (§2.1) | Not a software company | `profile_details.company_size` |
| 5 | Which audiences describe you? | Multi-select from `taxonomy_audiences`, at most 10 | Not a software company | `profile_audiences` |
| 6 | Firm name | Text, at most 100 characters, private | Not a software company | `profile_details.firm_name` |
| 7 | LinkedIn profile | URL, optional, private | Everyone | `profile_details.linkedin_url` |
| 8 | How did you find AEC Integrations? | Single choice, some with a follow-up text box (`ANALYTICS.md` §11b) | Everyone | `profile_details.found_via`, `found_via_detail` |

**Question 8 (AECI-2208, ruled 2026-11-26).** It is the shared "How did you find us?" field the claim,
listing, mailing-list and feedback forms use, with the same seven channels and follow-ups. It is
the last question of the shared form, so it shows on `/welcome` and, filled with the stored answer,
on `/account` (Chris's ruling 2 of 2026-11-26, reversing the first build's `/welcome`-only scope).
Existing accounts, seat invitees and self-healed profiles never see `/welcome`. They can answer on
`/account`. A person who answered on another form is asked again.

**Claim-email disclosure (counsel Q30, AECI-1595).** When question 2 is answered "AEC software"
(`software_vendor`), a hint under it reads "If your company hasn't claimed its listing, we may
email you once about our vendor program." The select's `aria-describedby` points at it. No other
answer shows it, because the nudge goes to `software_vendor` only (§1.1). It shows on `/welcome` and
on `/account`, which share the form.

Every single choice ends with an "I'd rather not say" row, after "Other". It is a stored answer
(`undisclosed`), not the absence of one. An unanswered question shows the "Choose one" placeholder
and no row is selected. Once a question has an answer, a "Clear answer" row leads its list, so the
answer can be taken back to unanswered.

### 2.1 Stored values

The values are stable slugs. The labels live in the Angular form and are `$localize` strings.

| Field | Values |
|---|---|
| `company_type`, AEC firms | `general_contractor`, `trade_contractor`, `architect`, `engineer`, `owner_developer`, `construction_manager`, `consultant` |
| `company_type`, software companies | `software_vendor` (AEC software), `backoffice_software`, `integration_platform`, `other_software`, `software_partner` |
| `company_type`, other options | `other`, `undisclosed` |
| `company_size` | `1-10`, `11-50`, `51-200`, `201-1000`, `1001-5000`, `5000+`, `undisclosed` |
| `primary_role`, AEC roles | `practitioner`, `manager`, `IT`, `exec`, `other`, `undisclosed` |
| `primary_role`, software company roles | `vendor_exec`, `vendor_product`, `vendor_engineering`, `vendor_partnerships`, `vendor_sales`, `vendor_marketing`, `vendor_customer_success`, `vendor_services`, `other`, `undisclosed` |

`software_vendor` is the AEC software answer. It keeps the slug it shipped with, so stored answers
needed no migration. The form labels it "AEC software". `SOFTWARE_COMPANY_TYPES` and
`SOFTWARE_COMPANY_ROLES` in `packages/shared/src/api/profile-details.ts` are the group lists.

`undisclosed` is the "I'd rather not say" answer. `null` means the question was never answered.

`primary_role` is the `reviews.role_at_company` list plus `undisclosed`. `PrimaryRoleSchema` in
`packages/shared/src/api/profile-details.ts` defines the review list once, and `SubmitReviewSchema`
reuses it. `ProfilePrimaryRoleSchema` extends it with the software company roles and `undisclosed`
for the profile only, so a review can never carry either. The two lists cannot drift. The form shows plain labels such as
"Hands-on user" and "Manager or team lead".

"Where do you work?" shows three headed groups: "AEC firms", "Software companies", then "Other
options" holding "Other" and "I'd rather not say". Each heading names an ARIA `group` in the listbox
(`AecSelect`'s optional `group` field). The first two groups and both role lists are alphabetical
by label. Each role list ends with "Other", then "I'd rather not say". The sizes run small to large,
then "I'd rather not say".

### 2.2 The software company branch

Picking any software company type hides questions 4 to 6. Nothing is shown in their place: no note
and no claim link. Role and LinkedIn are still asked, but the role list becomes the software company
roles: customer success or support, engineering, founder or executive, implementation or
professional services, marketing, partnerships or integrations, product management, sales or
business development. The live region on `/welcome` (§7.1) says which fields were removed and that
the role list changed, and says so again when they come back.

Switching between an AEC firm and a software company clears a role that is not on the new list.
"Other" and "I'd rather not say" are on both lists, so they survive the switch.

A save with a software company type clears `company_size`, `firm_name` and the audience set. A save
also clears a role that is not on the list for the saved company type. An answer given under a
different company type must not linger out of sight. The API does not cross-check the role
against the company type. The form is the only writer that pairs them.

### 2.3 LinkedIn

The value must be a profile URL: `linkedin.com/in/<handle>` or `www.linkedin.com/in/<handle>`.
The scheme is optional on input, so a pasted `linkedin.com/in/jane` passes. A query string or a
fragment is allowed and dropped.

It is normalized on write to `https://www.linkedin.com/in/<handle>`. The host is lowercased and the
handle keeps its case. A company page, another host or a lookalike host is a 400.

It is never public. Only the user's own `/account` page and the admin user detail show it.

The field's hint says why we ask: it helps us confirm that reviews come from real people working in
the industry.

### 2.4 Firm name

The firm name is never shown on a published review. The hint on the About you form says so. It also
says the review form is filled in from it, and that the reviewer can change or clear it there for
any review. The review form's own firm field carries a matching hint.

## 3. Storage

Migration `0071` adds two tables and nothing else. It is `CREATE TABLE` and `CREATE INDEX` only.
It does not rebuild `profiles`. `DATABASE_SCHEMA.md` §7.1 has the columns.

- **`profile_details`.** One row per profile, keyed by `profile_id` (FK to `profiles`,
  `ON DELETE CASCADE`). The five answers plus `onboarding_completed_at` and
  `onboarding_skipped_at`. All nullable. Migration `0137` (AECI-2208) adds `found_via` and
  `found_via_detail`, two nullable `ADD COLUMN`s with no CHECK, for question 8.
- **`profile_audiences`.** `(profile_id, audience_id)`, both FKs with cascade. Modelled on
  `product_audiences`.

**Side tables, not columns on `profiles`.** A later rule change on `profiles` would force a
drizzle-kit table rebuild. A rebuild of `profiles` fires cascades into its child tables
(`migrations.md` §0). This follows `notification_preferences`.

**No CHECK constraints.** The Zod enums in `packages/shared` hold the allowed values, so a list can
change without a migration. A stored value the current build does not know reads as `null`.

**Writer.** Only `PATCH /api/account` writes these tables. `ensureProfileRow` never touches them.
Its no-clobber contract stands.

## 4. Onboarding state

`onboarding` on the account read shapes is derived, never stored as a word:

| State | Rule |
|---|---|
| `completed` | `onboarding_completed_at` is set |
| `skipped` | `onboarding_skipped_at` is set and `onboarding_completed_at` is not |
| `pending` | No row, or neither timestamp is set |

A completed save after a skip reads as `completed`.

## 5. API

`API_CONTRACTS.md` §6.8 has the full shapes.

**`GET /api/account`** adds three fields:

- `details`: the five answers plus `audience_ids`, `found_via` and `found_via_detail`. All `null`
  (and `[]`) until answered.
- `onboarding`: `pending`, `completed` or `skipped`.
- `suggested_display_name`: the provider name from the verified session JWT,
  `user_metadata.full_name` else `user_metadata.name`. `null` when absent, which is the usual case
  for a magic-link account. The API never writes it.

The profile, its details row and its audience ids are read in one `db.batch`.

**`PATCH /api/account`** accepts these optional fields. Present-key semantics: an omitted key is
left alone.

- `company_type`, `company_size`, `primary_role`: an enum value or `null`.
- `firm_name`: trimmed, at most 100 characters. A blank string clears it.
- `linkedin_url`: §2.3. A blank string clears it.
- `audience_ids`: uuids, at most 10, replace-set. `[]` clears the set. Duplicates collapse.
- `onboarding`: `completed` or `skipped`. Stamps the matching timestamp.
- `found_via`: `''`, a channel or `null`, and `found_via_detail`: text, at most 200 characters
  (AECI-2208). When `found_via` is present the pair goes through `normalizeFoundVia` and both
  columns are written: `''` or `null` clears both, and a detail is kept only for a channel with a
  follow-up. A `found_via_detail` without `found_via` is a 400. `GET` returns the pair in
  `details` (`null` when unanswered, or when the stored channel is outside the vocabulary).

At least one field must be present. Unknown audience ids are a 400 `VALIDATION_FAILED` with
`field: 'audience_ids'`. They are found by a read before the batch, so nothing is written.

The write is one `db.batch`: the `profiles` update if needed, the `profile_details` upsert, the
audience delete and insert, and one `profile.updated` audit row. The audit row never holds an
About-you value (AECI-1869), with one exception. It names the answers the request touched in
`metadata.about_you_fields`. Its before and after state carry only the other touched keys,
`display_name`, `listing_view_preference` and `onboarding`, plus `found_via`. **The exception
(AECI-2208, Chris's ruling 1 of 2026-11-26):** the question 8 channel is audited by value, the enum
or `null`. Its follow-up text never is: it is only named, as `found_via_detail`, because audit rows
are forwarded to PostHog Logs (`ANALYTICS.md` §11b). Erasure keeps audit rows. The Privacy Policy
says the answers go with the account, except that the audit record keeps the question 8 choice and
not the typed text (`AUTH_AND_RLS.md` §8). `rateLimit('write')` already covers the route.

**Admin.** `GET /api/admin/users` rows carry `company_type` and `company_size`.
`GET /api/admin/users/:id` carries `about`: every answer, LinkedIn included, the audience names A
to Z, the onboarding state, and `found_via` / `found_via_detail`. `ADMIN_PANEL_SPEC.md` §5.8.
`GET /api/admin/audience` counts question 8 as its own form, `account` (`ANALYTICS.md` §11b).

## 6. The sign-in redirect

`/auth/callback` reads `created` from the profile-ensure response. When it is `true`, the callback
redirects with a 303 to `/welcome?next=<return>`. A return of `/` becomes bare `/welcome`.

Three returns are never diverted:

- `/vendor/invite/…`, so a seat invitee reaches the accept page first.
- `/claims/offer`, a claim offer (ADR 0062). Its claim form asks for name, title and LinkedIn,
  so `/welcome` would ask the same things twice (AECI-2443, Chris, 2026-12-08).
- `/welcome` itself.

The return is cleaned by `sanitizeReturnPath` first. `/welcome` cleans `next` again with
`safeReturnPath`, and a `next` that points at `/welcome` becomes `/`.

`created` is not the only first-time signal. A profile made by the `GET /api/account` self-heal
(AECI-770) never reports `created` to the callback. The `/account` card (§7.2) covers that user.

## 7. Pages

### 7.1 `/welcome`

- **Gating.** `isWelcomePath` in `server-runtime.ts`. A signed-out GET bounces to login like
  `/account`. A signed-in GET gets the server-side session refresh.
- **Caching.** Not in `ROUTE_CACHE_PATTERNS`, so it is `private, no-store` by the fail-closed
  default. The page is `noindex`.
- **Behaviour.** SSR paints a loading state only. After hydration the page reads
  `GET /api/account`. If `onboarding` is not `pending`, it goes straight to `next`. Otherwise the
  display name is the stored name, else the suggested name, else empty.
- **Save** sends the answers with `onboarding: 'completed'`, then goes to `next`. Question 8 goes
  with them, as a clear when unanswered, like every answer. It never blocks Save. Save is disabled
  only while a write is in flight, so Enter in any field submits. A Save with an invalid display
  name or LinkedIn link writes nothing. It shows each error, gives the field a `--status-error`
  border, and moves focus to the first bad field, top to bottom.
- **Skip** sends `onboarding: 'skipped'`, then goes to `next`. It never sends question 8. A failed skip still leaves. Skip
  must never trap the user. Starting a skip clears a shown save failure.
- **Leaving.** The client navigation to `next` falls back to a full page load when it resolves
  `false` or throws. If the user is still on the page after that, Skip and Save are enabled again.
  For a user who is not `pending`, a started full load keeps the loading state. The "couldn't load"
  alert and its Continue button show only when both navigations failed.
- **Announcements.** One polite live region (`role="status"`, visually hidden) is in the SSR HTML and
  stays for the page's life. It announces "Loading…", the form being ready, the fields a software
  vendor is not asked (and their return), and each audience count change. When the form appears,
  focus moves to the `h1`. Question 8's follow-up box is announced here too: the shared found-via
  field runs with its own region off (`[liveRegion]="false"`) and relays its message.
- **No Terms gate on this page (AECI-1637).** Signing in is the acceptance of the Terms of
  Service (ruling of 2026-11-13). The sign-in that lands here already recorded it, so nothing
  overlays this page and nothing blocks its writes. Since 2026-11-19 (counsel Q63, ruling 53)
  the callback may send a returning reader to `/auth/terms` before `next` when a
  rights-reducing version is waiting for a box. A just-created account never sees it, so
  `/welcome` is never preceded by it (`AUTH_AND_RLS.md` §3.1b, `STAGE_1_SPEC.md` §27.4).
- **Copy.** The lede reads "A few questions about where you work. Reviewers get their review forms
  filled in from this. You can change any of it on your account page." It works for a vendor and a
  reviewer alike. Since ruling 2 it is true of question 8 too.
- **Layout (AECI-987).** The 7xl canvas with the form + context rail (`DESIGN.md` §5 → Layout shells).
  The rail says the role and firm fill in review forms (§8), that the firm name stays private
  while the role shows on published reviews (§9), and that any answer can be changed later on
  `/account`. It has no link: leaving would drop the answers, and Skip is the way out.

### 7.2 `/account`

- An "About you" section sits under the display name. It uses the same `ProfileDetailsForm`. Its
  own Save button sends the answers. The first save while `pending` also sends
  `onboarding: 'completed'`.
- Question 8 shows filled with the stored answer (AECI-2208, ruling 2). Save sends the pair with
  the other answers. Clearing the choice sends `found_via: ''`, which stores NULL in both columns.
  The follow-up box has no error state: its `maxlength` is the server's 200, so the focus-on-error
  rule has nothing to catch.
- While `onboarding` is `pending`, a "Tell us about yourself" card sits above the profile.
  "Answer now" moves focus to the section. "Not now" records a skip, so the card does not return.
- Existing users are never redirected.
- **Layout (AECI-987).** The page sits on the 7xl canvas. From `lg` a sticky section nav takes the
  left columns. The section order above is unchanged.

### 7.3 Shared form component

`apps/web/src/app/account/profile-details/profile-details-form.ts` holds questions 2 to 8.
Question 8 is the shared `aec-found-via-field`, last, with `[liveRegion]="false"`: its follow-up
announcement goes out on the form's `announce`, so each page keeps one live region.
Single choices use `AecSelect` (Angular Aria, ADR 0010). Audiences are a filterable checkbox list
in a `fieldset`, sorted with `compareText`. At 10 picks the unchosen boxes are disabled. A chosen
term stays visible under any filter.

A filter that matches no unchosen term shows "No audience matches that filter.", even while chosen
terms stay listed. The list scrolls inside a box with a bottom hairline and an always-drawn thin
scrollbar, so a clipped last row reads as scrollable.

Layout follows the claim dialog (`apps/web/src/app/shared/form-field/form-field-classes.ts`).
Each field stacks label, control, then hint, and fields sit `space-y-6` apart. Audiences render as
the claim dialog's choice cards. Control borders use `--border-field` (3:1), and an invalid field
takes a 2px `--status-error` border (`DESIGN.md` "Inputs / Fields"). `/welcome` ends in the dialog's
footer row: "Skip for now" at the start, "Save and continue" at the end. Below `sm` the two stack
full width with "Save and continue" on top.

The `/account` "About you" Save follows the same rule as `/welcome`: enabled except while saving, and
an invalid LinkedIn link shows its error and takes focus. `/account` carries its own persistent polite live region
under the form, which announces the software company fields leaving and returning and each audience
count change, as on `/welcome`.

## 8. Review form pre-fill

`reviews/review-form.ts` reads `GET /api/account` after hydration, beside the already-reviewed
check.

- Role takes `primary_role` while the role control is empty. `undisclosed` and the software company
  roles are not review roles and read as empty: the role control stays unanswered.
- Firm takes `firm_name` while the firm field is empty.
- Both stay editable. Stage 1 spec §4.8: pre-fill, never lock.
- It runs only in the browser. Cached HTML never carries a person's answers (Phase 5 spec §5.5).
- Years using is not pre-filled. It describes the product, not the person.
- A failed read leaves the form as it was.

### 8.1 Claim form pre-fill

Both claim forms, the routed claim page and the claim dialog, read `GET /api/account` after hydration
when the visitor is signed in (AECI-2443). The shared reader is `requests/claimant-prefill.ts`.

- Name takes `display_name`, else the sign-in provider's name, while the field is empty.
- LinkedIn takes `linkedin_url` while the field is empty.
- Title is not pre-filled. The account holds a role category, not a job title.
- "How did you find AEC Integrations?" is not pre-filled. On a claim offer it is not asked, because
  we invited them and the offer records that.
- Every field stays editable, except the email on a claim offer. That address is the one the offer
  was made for, so the form schema marks it read-only.
- The same rules as §8: browser only, and a failed read leaves the form as it was.

## 9. Privacy and erasure

- Published reviews never show the display name. It appears in the user's own account menu, on a
  vendor's seat roster, and on admin screens. The `/welcome` and `/account` forms carry no hint
  that says otherwise.
- The firm name and LinkedIn link are private. Search, Algolia, ranking and every public page
  never read these tables. So is the question 8 answer, which only the user's own `/account`, the
  admin user detail and the `/admin/audience` report show. The report includes counts and the
  selected AI-tool and search follow-up answers.
- The privacy policy (`apps/web/src/content/legal/privacy-policy.md`, version 1.1) names the
  fields, their purposes and their retention.
- Account deletion removes both tables by `ON DELETE CASCADE`. `AUTH_AND_RLS.md` §8 lists the
  inbound FKs, now twenty. The question 8 channel and follow-up go with the row. The audit record
  keeps the channel for its own period, never the follow-up (§5, ruling 1).
- **The deletion screen says what is kept (AECI-1616, counsel Q10).** The Delete account section
  on `/account` and its confirmation dialog both carry: "If you sent messages to another company
  in a private conversation, they stay with the conversation for 2 years after its last message,
  with your name removed. The text may still identify you." The section links the Privacy Policy. Every account sees it, worded
  conditionally (ruled 2026-11-06). The Privacy Policy draft promises this screen ("The deletion
  screen tells you what is kept before you confirm"). `STAGE_2_ATTESTATIONS_SPEC.md` §15.17.
  *Since legal branch 6 (AECI-1363, 2026-11-18):* the Privacy Policy link moved to a last line,
  on the page and in the dialog, that covers the rest of the "Deletion" list: "We also keep the
  record of what you submitted or changed, any agreement you accepted for a company, and what the
  law requires us to keep, such as a record tied to a legal request." The page's line ends with
  "Read the Retention section of our Privacy Policy." "Anonymized" is gone, because a review's
  text can still identify its author. *Since AECI-1972 (ruling 59, 2026-11-19, replacing
  ruling 47):* the page and the dialog both read "Reviews you've published stay online. They
  never showed your name or profile, and they are no longer linked to your account. The text
  stays as written, so anything in it that identifies you will remain visible." *Since
  AECI-2392 (ruling 87, 2026-12-06):* the "kept" line on the page and in the dialog adds "Our
  record of the emails we sent you keeps your address, in a scrambled form, for up to 400 days.
  Our analytics provider also keeps copies of our records of what you did." *Since AECI-2396
  (ruling 88, 2026-12-06):* it adds "Copies of what you sent us stay in our request tracker and
  support mailbox until we remove them by hand."
- **The Terms acceptance record is kept (AECI-1637, ruling 1 of 2026-11-13).** The same screen
  says that signing in records your acceptance of the Terms of Service, and that the record is
  kept for 6 years after deletion. It holds the
  email, version and time, keyed by the profile id with no foreign key, so deletion does not remove it
  (`DATABASE_SCHEMA.md` §8.6k). The legal retention prune deletes it six years after the
  deletion, dated by the `account.deleted` audit row (AECI-1718).

## 10. Analytics

Two PostHog events, both consent-gated like every other product event. `ANALYTICS.md` lists them.

| Event | When | Properties |
|---|---|---|
| `onboarding_completed` | A save that completes onboarding, on `/welcome` or `/account` | `source`, `company_type`, `company_size`, `primary_role`, `audience_count`, `found_via`. `undisclosed` is a legal answer value. `found_via` is the channel or `null` |
| `onboarding_skipped` | Skip on `/welcome`, or "Not now" on the `/account` card | Same keys. The answers are `null` and the count is 0 |

The firm name, the LinkedIn URL and the found-via follow-up are never sent.
`Analytics.onboardingCompleted` copies the allowed keys only, so a wider object cannot leak them.

## 11. Deferred

These were proposed and are not in this build: the software the user uses now, why they came to
the site, trades for trade contractors, buying role, market sectors, country, and years in the
industry.

The software the user uses now is specced as its own feature, not an onboarding question:
`docs/MY_STACK_SPEC.md`.

"How did you find AEC Integrations?" left this list on 2026-11-26. AECI-1063 (2026-10-29) asked it
on the claim, listing, mailing-list and feedback forms and left onboarding out. AECI-2208 added it as
question 8 (§2), on `/welcome` and `/account`, because a reviewer who signs up sees none of those
forms.
