# Plan: My stack epics C and D

**Both epics can be built now, with no change to a legal page, if you take the recommendations in
`RULINGS.md`.** Epic D can reach readers first. Epic C can be built and checked in the admin tab, but no
vendor sees it until the Performance page is handed to vendors (AECI-2499). That handoff waits on the
Insights plan, its price and its agreement text.

Production has `MY_STACK_ENABLED` off today. Neither epic does anything there until it is on.

**Legal impact:** `none` for the plan as recommended. AECI-2520 put the text for both epics in force on
December 16. The balancing test in `docs/MY_STACK_SPEC.md` §17 must be reviewed, but it is not a public page.
**Help impact:** `text`. The My stack help page and the vendor guide change when each switch goes on.

## What each epic delivers

| Epic | A reader gets | A vendor gets |
|---|---|---|
| C | Nothing new to do. The "Leave me out" button starts to matter | A monthly range of accounts for each of its products |
| D | An email when software on their list gains or loses an integration, or is no longer listed | Nothing. No vendor pays for an email, picks its content or sees who gets it |

## What the live legal text rules out

These are the designs a builder would reach for first. Each one breaks a sentence in force.

| Natural design | Sentence it breaks | What the plan does |
|---|---|---|
| Show "Fewer than 5" | "never when fewer than 5 accounts list the product" | "No range yet" (ruling 5) |
| Keep and show past months | "we update the totals they counted toward" | Keep one range per product (ruling 6) |
| Send digests through the staging redirect | "Only you see your list" | Staging never sends one. Today it would deliver real lists to our support inbox |
| Put campaign tags on product links | "neither your list nor your group names are sent to ... our analytics provider" | No tags on those links. A tag would mark the product as one on the reader's list |
| Read digests in the Resend dashboard | "Our team does not look at it unless" | Rule 9 extends to Resend (ruling 11) |
| Say "at most one a week" | No sentence allows a schedule | Do not publish it (ruling 8) |
| Keep change emails after a marketing unsubscribe | "using it stops all marketing email from us" | It stops both (ruling 12) |
| Store the reader's country for the EU check | The policy does not list it | Confirm everyone (ruling 7) |

## Build order

Each issue is sized for one builder. C and D do not depend on each other. C1 and D1 both add a migration, so
merge one before starting the other.

| Order | Issue | Spec section | Needs | Legal | Help |
|---|---|---|---|---|---|
| 1 | **C1. Rulings, totals table, ranges and the switch** | §10, §12, §15, §17 | Rulings 1 to 6 | `none` | `none` |
| 2 | **C2. The totals job** | §10.2, §11.2 | C1 | `none` | `none` |
| 3 | **C3. The section on the Performance page, admin tab first** | §10.1; `VENDOR_PERFORMANCE_SPEC.md` §5 | C2 | `none` | `none` |
| 4 | **D1. Rulings, consent record, API and the switch** | §7, §8, §11, §15 | Rulings 7 to 12. C1 merged, or not started | `none` | `none` |
| 5 | **D2. The box, its states and the link in the notice** | §7, §6 | D1 | `none` | `none` |
| 6 | **D3. Confirm and unsubscribe: email, pages, one-click** | §9.1, §9.3, §9.4 | D1. Runs beside D2 | `none` | `none` |
| 7 | **D4. The change finder and the weekly email** | §9.2, §9.3, §9.5 | D3 | `none` | `none` |
| 8 | **D5. Rehearsal, help page, switch on** | §12, §16 D | D2, D4, My stack on in production | `none` | `text` |
| 9 | **C4. Vendor view, help page, switch on** | §10.4; `VENDOR_PERFORMANCE_SPEC.md` §1.2 | C3, AECI-2499, My stack on in production | `none` for this part | `text` |

AECI-2499 carries its own legal text through AECI-942. That verdict is `text` and belongs to that issue. D2 and
D3 together meet AECI-2032, the Canada rules.

### What each issue contains

- **C1.** Edit the spec to the rulings. Create `stack_usage_snapshots`. Put the ranges in `@aeci/shared`. Add
  `MY_STACK_TOTALS_ENABLED`, off everywhere but local. Review the balancing test against the final rules. Add
  the table to the exempt list in ADR 0022.
- **C2.** The job, its queue on each tier, its exclusions, the held rise and the lower-only recount. Update the
  employer and restore steps in `docs/runbooks/legal.md`.
- **C3.** One table in the shared Performance component, with every state in mock-ups C1, C3 and C4. The admin tab
  shows the same range a vendor would see, never the exact count. The CSV leaves it out.
- **D1.** Create `stack_email_consents`. Add the token column. Build tick, resend, cancel and withdraw. Move the
  postal address constant to `@aeci/shared`. Add the consent rows to account deletion and to the never-copy
  list in `apps/datatool/src/copy.ts`. Add `MY_STACK_EMAILS_ENABLED`, off everywhere but local.
- **D2.** One card component, used on `/account/stack` and `/account`. Mock-ups D1, D3, D4 and D5.
- **D3.** Mock-ups D6, D9 and D10. Both pages stay up when the switch is off.
- **D4.** Mock-ups D7 and D8. Includes the new delivery rule that keeps digests off staging.
- **D5.** Check that open and click tracking is off at Resend. `docs/email.md` says nobody has checked it. Send the
  first digest to our own accounts. Then switch on.
- **C4.** The vendor endpoint field, the plan card wording (mock-up C5), the plans row and the vendor help page.

## Switches

| Switch | Off means | Local | Staging | Demo | Production |
|---|---|---|---|---|---|
| `MY_STACK_TOTALS_ENABLED` | No job runs. The API sends no totals field, so the page shows no section | on | off until C3 is reviewed | off | **off** |
| `MY_STACK_EMAILS_ENABLED` | No box, no new consent, no sends | on | off until D4 is reviewed | off | **off** |

Both live on the API Worker. The web pages follow what the API returns. Each also needs `MY_STACK_ENABLED`.

**The way out is never switched.** Unsubscribe and withdraw work whatever the switches say. Counsel requires each
unsubscribe link to work for 60 days, so turning the feature off must not break one.

## Data model

All changes add something. None recreates a table.

**`stack_usage_snapshots`** (C1). One row per product, overwritten each month.

| Column | Holds |
|---|---|
| `product_id` | Primary key. Goes when the product is deleted |
| `period` | The month counted, `YYYY-MM` |
| `counted_band` | The range this count gave. Null when there is not enough to show. Never sent to a vendor |
| `shown_band` | The lower of this month's and last month's range |
| `computed_at` | When the job ran |

The spec keys this table on product and month. Ruling 6 makes it one row per product.

**`stack_email_consents`** (D1). The columns in spec §8, plus these.

| Column | Holds |
|---|---|
| `confirm_token_hash` | A hash of the one-time link. The link itself is never stored |
| `confirm_expires_at` | Seven days after the send |

`withdrawn_via` gains `marketing_unsubscribe` and `spam_complaint`.

**`notification_preferences`** (D1) gains one nullable column, `stack_email_token`, with a unique index. The token
belongs to the account and never changes. A token per consent would fail a reader who stops, ticks again and then
uses an old email's link.

**D1 hazards** (`docs/migrations.md` §0):

- Read the generated SQL. If drizzle-kit writes a table recreate, stop and write the `ALTER` by hand.
- Put no `CHECK` on the ranges or on `withdrawn_via`. Changing a `CHECK` forces a recreate.
- Both tables hang off `products` or `profiles` with a cascade. A later recreate of either parent would empty
  them. Emptying the consent table destroys our proof of consent.
- Take the migration number at merge time, not now.

## Epic C: how a total is computed

A daily job on a Cloudflare Queue does one of three things.

1. **New month:** a full count.
2. **An employer deletion since the last count:** a recount that can only lower a range.
3. **Neither:** nothing.

A daily check also repairs a missed month without an operator.

**The count, for each product:**

1. Count each account once, however many groups hold the product.
2. Leave out accounts that chose "Leave me out", accounts with a vendor role or seat, banned accounts and hidden
   products.
3. Leave out accounts on the email domain of the product's own vendor.
4. Give no range below 5 accounts, or below 3 email domains.
5. Turn the count into a range. Compare it with last month's. Store the lower one as `shown_band`.

Email addresses are in the sign-in service, not in our database. The job reads them through the existing
whole-project read, `listAllAuthUserRecords`. If that read fails, the job writes nothing and retries. It never
counts without the exclusions.

**Nothing per account leaves the job.** Counts, account ids and domains live in memory. The log, the `job_runs` row
and the metrics hold two numbers: products counted and ranges shown. No operator queries a stack table.

A retry in the same month must not compare the month with itself. The write is guarded on `period`.

**What changes a total, and when:**

| Event | Effect |
|---|---|
| "Leave me out" | Out of the next monthly count. The held rise cannot keep them in, because a fall shows at once |
| Reader deletes the list or the account | The same |
| Employer's verified notice | Recount within a day. It covers every product, so no log names the products on the deleted lists |
| Past totals | None are kept, so none are stale |

**Audit.** The range is derived data, so it writes no audit row, like `metrics_daily`. The employer deletion already
writes one `stack.employer_deleted` row per account with no products in it. That row is kept four years. The recount
must not add products to it.

**A restore can undo a "Leave me out".** A D1 Time Travel restore brings back old column values. The restore runbook
replays list deletions but not this choice. C2 adds it.

**Cost.** This is an estimate, not a measurement, because nobody may count these rows. At 5,000 accounts with 25
products each, one count reads about 250,000 rows. It runs once a month, so the weekly budget report ignores it. The
vendor page reads one row per product.

**Ranking.** `ranking-firewall.spec.ts` gains the new table, so no ranking code can read it.

**Before a vendor sees a range**, its company must have accepted Vendor Terms 1.5. The portal already blocks the screen
until then, but the API still answers reads. C4 leaves the totals out of the response until an acceptance exists.

## Epic C: can a vendor work out who is behind a range?

Less easily with these controls, but not never. The vendor's promise in the Vendor Terms is the last line of defence.

| Risk | What stops it | What is left |
|---|---|---|
| **A new firm signs up, then the range rises** | The held rise breaks the month-by-month match | The vendor may still guess across two months |
| **Comparing months** | One range shown, no history, no CSV | A vendor can write each one down |
| **Planted accounts.** A vendor adds accounts until the range flips, and learns the real count | Seat holders and own-domain accounts are left out. Each test takes two months | Free email accounts still work. The Vendor Terms forbid it |
| **A niche product with one customer firm** | Three email domains are needed | A vendor with three known customers may guess |
| **A drop after an employer's notice** | The recount covers every product and uses the same "No range yet" words | A vendor that knows of the notice may link it |

**The two controls you were told about:**

- **Own email domain: recommended.** It is cheap and stops the easy case. It does not stop a determined vendor.
- **Hold for a month after first reaching 5: recommended, but widened to every rise.** The narrow version leaves the
  later steps open.

**Not recommended:** a higher floor, because counsel said it does not fix the leak. Random noise, because a range that
moves for no reason misleads a paying vendor.

## Epic D: how the emails work

**Three things trigger a line in the email:**

- a listed product starts to work with a product it did not work with before;
- a listed product no longer has any listed integration with a product;
- a listed product is hidden from the directory.

The finder works on pairs of products, not on integration rows. A re-import, a move between tables or a vendor that
removes and re-adds an integration then sends nothing. A pair is mentioned at most once in 90 days, so a vendor cannot
use edits to reach inboxes.

It counts only changes after the reader saved the product and confirmed the emails. Products are listed A to Z. The email
never gives a reason for a removal and never says who paid.

| Choice | Plan |
|---|---|
| Digest or immediate | One digest a week, Tuesday 14:00 UTC |
| Cap | One a week for each reader. At most 25 lines, then "and 14 more on My stack" |
| Quiet week | Nothing is sent |
| Missed run | The next run covers the gap, up to four weeks |

**The consent wording.** This is the exact text, stored on every tick.

> Email me when something changes for software on my list.

> These emails come from AEC Integrations, operated by The WBS Project, Inc. We write when a product on your list gains
> an integration, loses one or is no longer listed.
>
> We first send one email to confirm. You can stop at any time, from a link in any email or on your account page.
>
> Contact: support@aecintegrations.com, or The WBS Project, Inc., 315 SE Saint Lucie Blvd, Stuart, FL 34996, USA. Privacy
> Policy

It holds the four Canadian items and the UK privacy link (Q72). It is the same in every country.

**The consent record** keeps who ticked, when, where, the exact words, a hash of them, and when they confirmed or
withdrew. It lasts as long as the account, including after a withdrawal, and is deleted with the account. That is what
the policy says. Audit rows hold the record's id and never the words.

**How it meets CAN-SPAM, the US email law, as counsel described it** (Q30, Q56):

| Rule | How |
|---|---|
| Honest sender and subject | From AEC Integrations. The subject counts the changes |
| Postal address | In the house footer, on every email |
| Working opt-out for 30 days, 60 in Canada | The token never changes |
| Act within 10 business days | At once |
| Free, with no sign-in | One button on one page, or the mail app's own button |
| "Advertisement" label | Not needed. A tick on an empty box is affirmative consent |

**Privacy of the list:**

- The subject and preview line give counts and name no product.
- The body names products, because that is the point of it. It says so for anyone who forwards it.
- The unsubscribe page shows no name, address or product, because a forwarded email carries the link.
- A person who gets a forwarded email can stop the reader's emails. The reader can turn them back on.
- Queue messages hold an account id and a week, never a product. The worker looks the products up at send time.
- No blind copy goes to us.

**Other ways out.** A marketing unsubscribe or a spam complaint after the tick also stops these emails. Deleting the list
leaves the consent in place, but there is nothing to write about.

**A restore can undo a withdrawal.** The same Time Travel problem would restart emails to someone who stopped them. D3 adds
withdrawals to the restore replay. Emails stay switched off until the replay has run.

**Resend's paid option.** Resend stops keeping message copies for $50 a month. The team must have paid for a month, sent
over 3,000 emails and have under 5% bounces.
[Resend's page](https://resend.com/docs/knowledge-base/how-do-i-ensure-sensitive-data-isnt-stored-on-resend) lists this.

**Registry entries** (`apps/api/src/lib/notifications/registry.ts`, ADR 0038):

| Id | Sent when | Repeat guard | Opt-out | Can be paused |
|---|---|---|---|---|
| `my-stack-email-confirm` | The box is ticked, or a new link is asked for | One per link. At most 3 a day | None. It is the confirmation | No |
| `my-stack-digest` | Weekly job | `my-stack-digest:{profileId}:{week}` | New kind, `stack-email-withdrawal` | Yes |

`my-stack-digest` needs a new delivery rule: production sends it, staging refuses it, and other tiers send only to our own
addresses. The send record names the email and never the products.

## Tests that must exist

Spec §16 lists the base set. This plan adds these.

- **C:** a second run in the same month changes nothing. A failed email read writes nothing. A rise waits and a fall does
  not. Below the floor and held back look the same in the API. No totals without an acceptance.
- **D:** a digest never reaches the staging inbox. No product link carries a tag. Unsubscribe works with the switch off. An
  old email's link stops a newer consent. A marketing unsubscribe stops the digest.

## What I did not check

- No stack table was read on any tier.
- The Mobbin anchor step was not done for these screens. The vendor section follows the Shopify anchor you ruled for
  the Performance page. D2 should record its anchor before building.
- The mock-ups were not run through axe.
- Counsel has not seen rulings 2, 3 or 4, or the sentences AECI-2520 added.

## Summary

- Answer `RULINGS.md`. "Take all recommendations" is enough.
- File C1 to C4 under AECI-2210 and D1 to D5 under AECI-2211 once you have.
- Start with C1, then D1. Epic D can then go live before epic C.
- No legal page changes if you take the recommendations.
- Vendors see epic C only when AECI-2499 ships.
- Both switches stay off in production until you say otherwise.
