# Claim offers

Internal. How an operator invites a vendor to claim a company with a link, copies the link, cancels
it, reads the results and handles an approval that fell back to the queue. Written for Chris
(owner). The decision is ADR 0062. The screen is `docs/ADMIN_PANEL_SPEC.md` §5.7. The contract is
`docs/API_CONTRACTS.md` §6.16.

**Status: written 2026-12-07 under AECI-2428.**

## What a claim offer is

A claim offer is a link for one email address at one company. The person opens it, presses one
button, signs in as that address and sends the usual claim form. The confirm email is skipped,
because the sign-in proves the mailbox. An offer lasts 30 days.

The form is the usual one with three changes (AECI-2443). The email is locked to the invited
address. Name and LinkedIn come from the person's account when it has them. "How did you find AEC
Integrations?" is not asked. A new account goes straight back to the form, not to `/welcome`.

| Mode | What happens when the claim is sent |
|---|---|
| Approve on submit | The claim is approved at once. The person lands in the vendor portal |
| Send to the queue | The claim goes to `/admin/claims` as usual. Only the confirm email is skipped |

An approve offer is a pre-approval. Make it only for someone you have already checked. The Vendor
Terms say so to the vendor: "If we invite you to claim with a link made for your email address, we
make this check before we send it" (`vendor-terms.md`, "Who may claim").

## Make an offer

1. Open `/admin/vendors` and the company. The Vendor tab ends with "Claim offers".
2. Check that you may email this address at all. Read "Who may be sent an offer" below. Then check who the address belongs to. Is it a person who works at this company, and may they speak
   for it? Look at the domain, their LinkedIn page and any seats the company has.
3. Press "Make a claim offer".
4. Enter the email address and choose the mode.
   Then choose why we may email this address: "United States work address", "Group B country,
   condition met" or "They contacted us first". There is no default. Without a choice the form
   makes no link. The choice is stored with the offer.
5. Add a label if you are comparing two invitation wordings, for example `A` or `B`. It is at most
   40 characters and is for your counts only. The vendor never sees it.
6. If the company has a parent company, or is a subsidiary, the form shows who the parent is. Tick
   "I checked who should claim this company" only after you checked. Without the tick the form refuses.
7. If the form says the company already has an owner, an approve offer does not approve. The claim
   goes to the owners as a request. Use it only when that is what you want.
8. Press "Make the offer".

The form refuses, and writes nothing, in these cases:

| Message | Meaning | What to do |
|---|---|---|
| The address is a staff account | It belongs to an AECi admin | Use the person's own work address |
| The address already holds a seat on another company | The claim would be declined | Do not invite them here. Ask them which company they work for |
| The address has opted out of our email | `CLAIM_OFFER_OPTED_OUT`. The form says where the opt-out is stored | Do not invite them. Read "An address has opted out" below |
| The address already has a live offer for this company | `CLAIM_OFFER_EXISTS` | Cancel the old offer first, or send the old link again if you still have it |

## Make an offer from Claude

Since AECI-2574 you can make an offer from Claude through the admin MCP server (ADR 0064). MCP is
the Model Context Protocol, the standard that lets an AI agent call our tools. The tool is
`create_claim_offer`. It makes the same offer as the form, with the same refusals, and returns the
link once. The audit row names you and says `source: admin-mcp`.

The checks in "Who may be sent an offer" are still yours to make before you ask Claude for an
offer. The tool cannot make them for you.

**Connect once a day.** The server address is `https://www.aecintegrations.com/api/mcp/admin`. Add it in
claude.ai under Settings, Connectors, as a custom connector. In Claude Code, run the command below
from any directory.

```bash
claude mcp add --transport http aeci-admin https://www.aecintegrations.com/api/mcp/admin
```

Claude opens a sign-in page. Sign in to AEC Integrations as yourself. The page "Sign an app in to
the admin tools" shows the app's name and where the sign-in goes. Approve only if you started the
sign-in yourself and the host is claude.ai, claude.com, Conductor, or `localhost` for Claude Code.
Access lasts 24 hours, then Claude asks you to sign in again. It ends at once if you stop being an
admin.

**Ask in plain words.** For example: "Make a queue claim offer for pat@acme.com at the vendor
acme, basis us." The vendor is its slug, the last part of `/vendors/acme`, or its id. A refusal
comes back with the same code as the form's message, in the table above.

**Turn it on in production (once).** The server is off on every deployed tier until its sign-in
store exists. Create the KV namespace with the command below, then put its id in
`apps/api/wrangler.jsonc` under `env.production.kv_namespaces` as `OAUTH_KV`, set
`ADMIN_MCP_ENABLED` to `"true"` in the same block, and update `src/wrangler-admin-mcp.spec.ts`.

```bash
pnpm --filter @aeci/api exec wrangler kv namespace create aeci-admin-mcp-oauth
```

After the deploy, connect once from claude.ai. If the connection fails with a `403` from
Cloudflare rather than from us, AI Crawl Control or the AI bot policy is blocking Anthropic's
servers on `/api/mcp/admin` (`docs/waf-rate-limits.md`, the AECI-800 example).

## Who may be sent an offer

Source: the legal agent's ruling of 2026-12-07 and Chris's three rules the same day
(`docs/LEGAL_COUNSEL_RECORD.md`, ADR 0062 amendment). Two rules apply in every country and come first.

1. **Prior contact wins.** If the person wrote to us about their listing, an offer in reply is
   allowed in any country.
2. **An opt-out wins.** An address that opted out gets nothing, in any country.

Then the country table applies to a cold invitation.

| Group | Countries | Rule | Basis |
|---|---|---|---|
| A. Send | United States | Send the template to any work address | Counsel Q30 (CAN-SPAM) |
| B. Send with a condition | United Kingdom | Work address at a company only, not a sole trader | General knowledge, not verified against the regulator |
| B | Canada | Work address that the person or company posted publicly, and the message relates to their role | General knowledge, not verified |
| B | Australia | Same condition as Canada. Unsubscribe honoured within 5 working days | General knowledge, not verified |
| B | Singapore | Identify us and include a working unsubscribe | General knowledge, not verified |
| B | Hong Kong | Accurate sender details, unsubscribe honoured within 10 working days. A separate privacy rule on direct marketing may apply to a named person | General knowledge, not verified |
| C. Hold | Every EU country, and anywhere not listed | Do not send cold. Send only on prior contact | National rules differ. Germany requires consent. No verified list exists |

Rules for using the table:

- **Group B rows are not verified.** Before a campaign to one of those countries, check the
  regulator: ACMA (Australia), IMDA and PDPC (Singapore), OFCA and PCPD (Hong Kong), ICO (UK), CRTC
  (Canada). DLA Piper's "Data Protection Laws of the World" has an electronic marketing section per
  country.
- **How to tell the country.** Use the company's head office on our listing and the address's domain
  ending. If you are unsure, treat it as group C.
- **Only Chris moves a country between groups.** Record the source and the date in this runbook.
  No move is recorded yet.
- **Review the table every six months.** The first review is due 2027-06-07.
- **The form records the basis.** The choice on the form is the record of which rule you used:
  `us` for group A, `group_b` for group B with its condition met, `contacted` for prior contact.
  Group C has no choice on the form. It is allowed only as `contacted`.

## The invitation email

One fixed template. Paste the link from the panel into it. The link is the only part that changes
per person, apart from the company name.

Subject:

```
Claim your company's listing on AEC Integrations
```

Body for a cold invitation:

```
Hello,

AEC Integrations is an independent directory of software for architecture, engineering and construction.

We list [company name], and you appear to work there. You can claim the listing here:

[link]

Claiming is free. The link works for 30 days.

If someone else at your company handles this, please pass it on.

Reply "no" and we will not email you again.

Privacy Policy: https://www.aecintegrations.com/legal/privacy

AEC Integrations, [postal address]

This is a promotional message from AEC Integrations.
```

Rules for the template:

- Keep the parts in this order: subject, who we are, why you, the ask, the pass-it-on line, the
  opt-out, the Privacy Policy link and postal address, then the promotional line.
- **The postal address is a placeholder. Chris must fill it before the first send.** Do not send
  with the brackets in place.
- Leave out the last line, "This is a promotional message from AEC Integrations.", when you reply
  to someone who contacted us.
- Keep out any deadline or pressure, any mention of the paid plan, and any claim that the person
  speaks for the company.
- Honour a "no" within ten business days, or sooner where the table says so. Australia is five
  working days. Do it the same day. The steps are below.

## An address has opted out

The make reads four places and refuses if any holds the address. The form names which.

| Store | What it means |
|---|---|
| `email_opt_outs` | A person replied "no" to an invitation, or you recorded their refusal |
| `mailing_list` unsubscribed | They unsubscribed from our list |
| Account marketing opt-out | They hold an account and muted marketing email |
| A complaint | The mail provider reported a spam complaint from that address |

Do not invite the person. There is one override. If the person wrote to us and asked to claim,
choose "They contacted us first", then write what they wrote and when in the required note. The
offer is made. The note stays on the offer and is not copied to the audit log. Do not use it for
any other reason.

## A person replied "no"

1. Open the company's Vendor tab. Find the offer row for that address.
2. Press "They replied no".
3. Write what they wrote and when. The note is required.
4. Confirm. This records the address in `email_opt_outs` and cancels the live offer.

This is how a reply opt-out reaches the check above. The create reads `email_opt_outs`, so a "no"
recorded any other way is not seen. If the person has no offer row, ask Chris. Do not email them
again either way. The record is kept until the person asks us to delete it. Deleting an account does
not delete it, so that we keep honouring it.

## Erase a person's invitation data

For a person who asks us to delete it and has no account. Account holders delete the offers
themselves by deleting the account, and that keeps the opt-out (`docs/runbooks/account-requests.md`).

1. Open any company's Vendor tab, to the Claim offers section.
2. Under "Delete an address's invitation data", enter the address.
3. Confirm. This deletes the address's offers at every company and its `email_opt_outs` row.
4. The result shows the counts. One `claim_offer.erased` audit row records them and not the address.

Erasing the opt-out means we may email the person again. Do that only when they ask for the
deletion, and tell them so.

## Copy the link

The link is shown once, in a box above the table, with a Copy link button. Only a fingerprint is
stored, so no one can read the link later, and a database read does not hold working links. Paste the
link into your invitation email now.

If you lose it, cancel the offer and make a new one. The old link then falls back to the company's
normal claim page.

## Cancel an offer

1. Find the row in the offers table. Only a live offer has a Cancel button.
2. Press Cancel, then "Cancel this offer".

A cancelled link shows the visitor "Your invitation has expired or was already used" on the
company's normal claim page. They can still claim the company the usual way. A claimed, expired or
already cancelled offer cannot be cancelled.

## Read the results

The table above the offers counts by label. Count from "Button pressed", not from opens.

| Column | What it counts |
|---|---|
| Offers | Offers made with that label |
| Button pressed | Offers whose recipient pressed the button on the page |
| Signed in | Offers whose recipient then signed in as the offered address |
| Claimed | Offers that led to a claim |

- **Opens are not interest.** A mail scanner opens links, so an offer can read "opened" before the
  person has seen the email. An opens count is not in the table for that reason. The state column
  does show an offer as opened.
- **Read the states in order.** Created, opened, started (button pressed), signed in, claimed. An
  offer shows the furthest step it reached. Cancelled and expired win over the funnel steps.
- **Compare labels by claimed, then button pressed.** Small numbers mean little, so say how many
  offers each label has when you report a difference.
- **A claimed row links to the claim.** Its status says whether the claim is open, resolved or
  rejected now.

## An approve offer fell back to the queue

When the claim was sent but the approval after it failed, the claim stays open. The person sees the
ordinary received message and gets the ordinary email receipt. Nothing is lost.

How you notice:

- The offer shows as claimed and its claim is open, not resolved.
- A Linear issue for the claim appears within the sweep's window (`docs/STAGE_1_PHASE_6_SPEC.md`
  §6.7). The claim had no issue when it was sent, because it was meant to be approved at once.
- PostHog Logs hold a `warn` from source `claim-offer` that reads "approval on submit failed, claim
  … left open", with the reason.

What to do:

1. Open the claim from the offer's "Open claim" link, or from `/admin/claims`.
2. Read the reason in the PostHog line. The usual causes are below.
3. Approve the claim as you would any claim. You made the offer for this person, so the checks you
   did when you made it still stand. Approve runs the same checks again.

| Cause | What to do |
|---|---|
| The sign-in check refused the account (`ACCOUNT_LOGIN_UNVERIFIED`) | Follow `docs/runbooks/account-requests.md` "A seat was refused for a sign-in we could not confirm". Do not approve until it is resolved |
| Supabase was unreachable (`DEPENDENCY_FAILURE`) | Wait, then approve from the claim page |
| The company gained an owner seat after the offer was made | The claim goes to the owners. Leave it with them |

If every approve offer falls back, stop making new ones and look at
`aeci.seat.login_check` with `path:claim_offer` in `docs/OBSERVABILITY.md`.

## What the system keeps and deletes

- An offer that led to no claim is deleted 400 days after it expired or was cancelled, by the daily
  job at 14:30 UTC. One `claim_offer.pruned` audit row records the count.
- An offer that led to a claim stays with the claim.
- A person who deletes their account loses the offers made for their address. The claim they led
  to stays, as every claim does (`docs/AUTH_AND_RLS.md` §8).
- An email opt-out is kept until the person asks us to delete it. Deleting an account does not
  delete it. The erase above does.
- The Privacy Policy states these periods under "Claim invitations". Changing the 400 days, the 30
  days or what an offer records changes that text first (`docs/LEGAL_IMPACT_REVIEW.md` §3).
