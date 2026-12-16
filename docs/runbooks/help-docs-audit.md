# Help docs audit

Not an alert. A manual check that finds help pages under `/docs/*` the code has made wrong. It is
the backstop for the help impact rule (`docs/HELP_IMPACT_REVIEW.md`). That rule asks every PR to
fix the page it affects. This audit catches what the rule missed. Run it in an agent session in
this repo. Nothing schedules it.

The procedure is the one that worked on 2026-12-07 (AECI-2433). That run found 12 of 28 pages
contradicted by the code.

## When to run it

- Once a month, in the first week.
- After any large epic merges, before the next one starts.

Open a Linear issue for the run before you start (step 1). The issue is the record.

## What it checks, and what it skips

It checks every live help page: every `.md` file under `apps/web/src/content/docs/`. It reads
each claim against `apps/web/src`, `apps/api/src` and `packages/shared`.

Skipped on purpose:

- **The frozen archives** under `versions/`. They record what a page said on a past date. They are
  never corrected.
- **Style.** Voice, length and wording are not findings unless a sentence is false.
- **Legal pages** under `apps/web/src/content/legal/`. They have their own review
  (`docs/LEGAL_IMPACT_REVIEW.md`). The audit reports only where a help page and a legal page
  disagree.

## 1. Open the run issue

File one Linear issue on the AECi team, in the **Bugs** project, assigned to Chris. Title it
`Help docs audit: YYYY-MM` with the year and month. The findings go into it in step 5.

## 2. List the live pages and split them into five groups

This lists every live page:

```bash
find apps/web/src/content/docs -name '*.md' -not -path '*/versions/*' | sort
```

Split the list into five groups of about the same size. Keep a guide section together where you
can. The 2026-12-07 split was:

| Group | Pages |
|---|---|
| A | `account/*`, `reviewers/*`, `trust/agreement-states.md`, `trust/listing-submissions.md` |
| B | `getting-started/*` |
| C | `vendors/plans.md`, `trust/how-ranking-works.md`, `vendors/billing.md`, `vendors/checklists.md`, `vendors/overview.md`, `vendors/_index.md` |
| D | `vendors/your-seat.md`, `vendors/claiming-your-listing.md`, `vendors/your-dashboard.md`, `vendors/editing-profile-and-products.md`, `vendors/notifications-and-messages.md`, `vendors/change-history.md`, `vendors/replying-to-reviews.md` |
| E | `vendors/owning-an-integration.md`, `vendors/confirming-integration-data.md`, `vendors/requesting-changes-and-appeals.md`, `vendors/connector-vendors.md` |

A page added since then joins the group of its guide section.

## 3. Run one read-only agent per group

Start five agents at once, one per group. Each is read-only: it edits nothing, commits nothing and
calls no Linear or MCP write tool. Give each the prompt below with its group's pages filled in.

```text
You are auditing help pages for AEC Integrations. Read AGENTS.md first. You are read-only: do not
edit, commit, stash or run formatters, and make no Linear or MCP writes.

Your pages, under apps/web/src/content/docs/: {PAGES}

The help impact map, docs/HELP_IMPACT_REVIEW.md §3, names the code that decides what each page
says. Start there, but do not trust it: follow the code wherever the page's claims lead.

For each page:

1. Read the page in full.
2. Verify every factual claim against the code in apps/web/src, apps/api/src and packages/shared:
   labels, limits, time windows, plan gates, who may do what, which emails are sent, and list
   orders. Grep every UI string the page quotes in bold or double quotes, and confirm it exists
   verbatim.
3. Work the other direction. Run git log --since with the page's last_updated date over
   apps/web/src/app, apps/api/src and packages/shared/src. For each commit that changed behaviour
   the page describes, check whether the page still holds. Also look for shipped behaviour a
   reader of the page now needs and the page does not mention.
4. Check every internal link and #fragment resolves.
5. Where the page overlaps a page in apps/web/src/content/legal/, check that they agree.

Ignore style. Ignore the frozen versions/ archives. Do not report a feature that has not shipped.

Report each finding, most serious first, with:
- the page and line (page.md:NN)
- the quoted sentence
- the code evidence (file:line)
- the commit that caused it, if you can find it
- CONFIRMED (you read the code) or LIKELY (you inferred it)

Then list what you checked and found accurate, and what you could not verify. Say which sources
the page depends on that HELP_IMPACT_REVIEW.md §3 does not list.
```

## 4. Spot-check the top findings

The agents can be wrong. Before anything is filed, open the code for the most serious findings in
each group and confirm them yourself. Drop a finding that does not hold up. Mark any finding you
did not check as unchecked.

## 5. File the findings

Put every finding into the run issue: page, line, quoted sentence, evidence, cause, and CONFIRMED
or LIKELY. Group them by page. Note which pages are versioned: `vendors/plans.md` and
`trust/how-ranking-works.md`.

## 6. Fix the pages

- **Non-versioned pages.** Fix them in one PR, under the run issue. Follow
  `docs/STAGE_2_PRODUCT_DOCS_SPEC.md` §4. The fix agent verifies each finding against the code
  again before writing, and fixes CONFIRMED findings only. A LIKELY finding is verified first.
- **Versioned pages.** Plans and How ranking works wait for Chris and the legal agent. A change to
  either is a legal `text` verdict and a version bump (`docs/LEGAL_IMPACT_REVIEW.md` "Cross-document
  triggers"). Put the proposed wording on the run issue and ask.

## 7. Correct the map

Where an agent named a source that `docs/HELP_IMPACT_REVIEW.md` §3 does not list, add it to that
page's row. Where a finding came from a change §3 would not have flagged, add the source to the
reverse index too. Do this in the same PR as the page fixes.

## When something looks wrong

- **An agent reports a whole page as wrong.** Check it read the live page and not an archive under
  `versions/`.
- **A quoted string is missing from the code but the page looks right.** The string may be built
  from parts, or be a `$localize` message with a placeholder. Read the template before calling it
  drift.
- **`git log -S` fails with a missing-object error.** The workspace is a partial clone. Use
  `git log --since` with file paths instead, which worked on 2026-12-07.
