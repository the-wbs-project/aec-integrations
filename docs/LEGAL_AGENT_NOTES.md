# Legal agent: saved notes

What the first legal agent knew on 2026-12-17 that no governing document records. It ran from
2026-11-28 to 2026-12-17 in the `quebec-v1` Conductor workspace. The role moved to a Conductor,
since renamed Larry The Lawyer, on 2026-12-19. Its role is described in
`docs/LEGAL_AGENT_HANDOFF.md`.

A note here is a pointer or a lesson, not a rule. When a note and a governing doc disagree, the doc
wins and the note is fixed or deleted.

## 1. State at handoff (checked 2026-12-17, 06:00 UTC)

All six documents took effect on December 16, 2026 at 12:00 UTC, on one date (ruling 74).

| Document | Version in force | Last updated |
|---|---|---|
| Terms of Service | 1.2 | 2026-12-11 |
| Privacy Policy | 1.2 | 2026-12-11 |
| Vendor Terms | 1.5 | 2026-12-11 |
| Managed Plan Agreement | 1.2 | 2026-12-11 |
| Listing Accuracy Policy | 1.2 | 2026-12-11 |
| Review Guidelines | 1.2 | 2026-12-11 |

The Plans page is at 1.10. The live pages and the files on `main` agreed on that day.

Flags in `apps/api/wrangler.jsonc` on `main`:

| Flag | Staging | Demo | Production |
|---|---|---|---|
| `LEGAL_PUBLISH_ENABLED` | true | true | true |
| `STRIPE_CHECKOUT_ENABLED` | true | true | true |
| `BROWSER_EVIDENCE_ENABLED` | true | true | true |
| `MY_STACK_ENABLED` | true | false | false |

The production flag for browser evidence merged on 2026-12-17 (PR #1452, AECI-1715). `main` was four
commits ahead of production at the check, so confirm it was promoted before relying on it.

The counsel record held 74 questions (Q1 to Q74) and rulings 1 to 101. There is no ruling 99. The
number was skipped.

## 2. Standing rulings a new agent must know on day one

| Ruling | What it says |
|---|---|
| 95 | No attorney sign-off before launch. Revisit once the product has revenue |
| 74 | One effective date for all six documents |
| 65 | The ranking sentence: payment never changes order, and a paid plan lets a vendor edit more of its listing |
| 76 | No per-listing "paid" disclosure. The co-pilot's suggestion was declined |
| 97 | A document's first in-force version may take any future date. Later versions keep the 30-day window |
| 24, 25, 53 | The Vendor Terms acceptance screen, and acceptance for rights-reducing changes |
| 54, 62 | Which change emails go to vendors |
| 101 | The first in-force versions: numbers, publish answers, summaries, launch order |

Two things Chris said that are not rulings in the record:

- The Terms of Service ask for no acceptance at publish. Chris: "No on Terms of Service."
- "Basic, not gold-plated." Chris asked on 2026-11-26 why the legal build went past the industry
  norm. He set a review for after the first effective date. That review is AECI-2240 and it is open.
  Until he rules there, recommend the basic option first and add no new legal process.

## 3. Open items

| Item | State | What to do |
|---|---|---|
| AECI-2240 | Open | The review of how much legal process to keep. The first effective date has passed, so it is due |
| AECI-2429 | Backlog | A reader account can be pre-registered by someone else. Seat grants are protected (AECI-2405). Reader accounts are not |
| Supabase Auth report | Handed elsewhere by Chris | The write-up was done from source and never reproduced. Do not chase it |
| AECI-2396 | Merged, never reviewed by the legal agent | Read the diff: Linear and mailbox copies, clearing names in audit rows, storage keys. Confirm the Privacy Policy sentences match the build |
| Enhanced plan audit | Eight decisions wait for Chris | See §5 |
| My stack | Off in demo and production. PRs #1875 and #1831 open | Before production launch, read the live Privacy Policy for the conditional saved-list sentence (rulings 94, 96, 100). The previous agent did not confirm it by reading |
| Vendor claim from 2026-12-15 | Recorded a draft Vendor Terms version | An acceptance of a draft covers nothing (Q42). The owner must accept 1.5. The approval code path across the switch was not read |

## 4. The counsel queue at handoff

Six questions are queued on AECI-1363. None blocks anything today.

1. Automated screening of vendor content, the EU and UK side (ruling 29).
2. One paid-plan agreement with schedules, in place of one agreement per plan.
3. Whether a moderation rejection is a ground for a refund.
4. The "No pay-for-placement" tagline, now that a paid plan can put a product on more category
   pages. Drafted as Q75 under ruling 68 and never sent.
5. Unsolicited claim invitations outside the United States. The EU is on hold.
6. A read of the sentences counsel never saw. The legal README marks them.

The counsel record's "Open items for the next counsel batch" holds four more follow-ups, on Q66,
Q75, ruling 48 and Q27c. Merge the two lists when the queue is next worked.

## 5. Enhanced plan: the eight pending decisions

The audit of `docs/ENHANCED_PROFILE_PLAN.md` against the record left these for Chris. The plan was
not edited.

1. Adopt the Q49 rules for a vendor naming its customers.
2. Whether the vendor warranty says "a customer's name".
3. The wording of the video notice (Q51, Q52).
4. Hold the language-model screening (Q53, Q54) or build it.
5. One agreement with schedules. This is also queue item 2.
6. Refunds after a moderation rejection. This is also queue item 3.
7. The 90-day period the plan proposes.
8. The bands for reporting demo clicks.

## 6. Outreach, in one paragraph

The rules live in `docs/runbooks/claim-offers.md`. Group A is the United States: send. Group B is the
UK, Canada, Australia, Singapore and Hong Kong: send with conditions, and the rows are not verified
against the regulators. Group C is the EU and every unlisted country: hold. A prior contact or an
opt-out overrides the group. Chris chose not to research the countries further.

## 7. Mistakes the first agent made

Each one cost Chris a round trip. The lesson is the same each time: read the code or the source.

| What went wrong | Lesson |
|---|---|
| Said the catalog runbook already applied the removal clock to every value. A table row was misread | Check the build before saying a legal sentence is true. Put a stop condition in the build prompt |
| Said the account id is gone after self-deletion. The audit row keeps it | Read the table before calling a step infeasible |
| Repeated another agent's account of the Supabase takeover path. It was wrong | Verify a security claim in the source before passing it on |
| Blamed an agent for a `Co-authored-by` line. GitHub adds it on squash when the commit author is "Claude" | The fix is the git author name, not a prompt rule |
| Wrote "advertising" where the policy says "third-party advertising" | Quote the page. Do not paraphrase a promise |
| Approved a Plans bullet that was false when a daily send is full | Test each sentence against the limits in the code, not the happy path |
| Asked for the "now in force" band before publish. The build accepts a current version only | Check what the build accepts before sequencing launch steps |
| "US only" as an outreach rule | A blunt rule gets pushed back. Offer groups with conditions |
| A 3,500-word co-pilot prompt | Keep prompts near 250 words and attach the document |
| Assumed "waitlist" and "mailing list" were two lists. The build has one | Count the tables |
| Reported a PR as merged when it had merged into a batch branch | Check the base branch of a merge |

## 8. Practical notes

- **PR lines.** The legal-impact check wants `**Legal impact:** none — <reason of 12 characters or
  more>`. A bare `none` fails. So does `none.` with a period. A Help impact line is checked too.
- **Git author.** Commits are authored as Christopher Walton. A commit authored as "Claude" makes
  GitHub add a co-author line on squash, and the attribution check then fails.
- **Linear.** When the Linear MCP server does not register, call `https://mcp.linear.app/mcp`
  directly with the `LINEAR_API_KEY` from the environment. It is JSON-RPC `tools/call`, the reply is
  SSE-framed, and the `MCP-Protocol-Version: 2025-06-18` header is required. Never print the key.
- **Staging and demo sit behind Cloudflare Access.** An unauthenticated fetch returns 302. Only
  production can be read from outside. Chris does the click-throughs on staging.
- **Staging email.** Staging redirects every email to the support inbox. That is the safeguard that
  let the launch rehearsal run against real addresses.
- **Review from `origin/main`.** Read merged work with `git show origin/main:<path>`. Quote the ref
  and the path as one string with braces around the variable, or the shell mangles it.
- **Production version.** `GET /_version` on the production host returns the deployed commit. Compare
  it with `origin/main` before saying a change is live.
- **Legal hashes.** `LEGAL_AGREEMENT_TEXT_SHA256` is the hash of the whole file. Any edit to an
  agreement, even a typo, changes it and a test fails until it is regenerated.
- **Draft acceptances.** An acceptance of a version that was never published covers nothing (Q42).
  Every vendor who accepted a draft is asked again for the in-force version.

## 9. Never verified

Say "we do not know" on these until someone checks.

- The group B country rows in the outreach runbook.
- The Supabase Auth flaw was read in source at one commit and never reproduced.
- Whether the audit-name scrub has run in production. On 2026-12-06 production held no
  `account.deleted` row to run it on.
- The EU and UK position on bot checks before consent beyond what Q29 and Q37 say.
