---
name: self-review
description: Review your own diff before you report work as done. Required for every agent or sub-agent that wrote code on its own, including agents spawned by an orchestrator. Applies docs/CODE_REVIEW_CHECKLIST.md, fixes doc findings in place, and returns findings or "Approved".
user-invocable: true
---

# Self-review before submitting

Run this on your own diff after the work is built and before you report back, commit, or open a PR.
If you are an orchestrator, tell every sub-agent that writes code to run this skill and include its
result in the report. A report with no self-review result is not finished.

**Search for the text you changed.** Before the review below, list every user-visible string,
heading, element `id`, accessible name and route your diff changed in `apps/web`. Search
`apps/web/e2e/` for each **old** value and run every spec that matches against `pnpm dev:agent`.
E2E is not in `pnpm test`, so a stale assertion surfaces only in CI after the PR opens
(`docs/CODE_REVIEW_CHECKLIST.md` § Tests). An errored search is not a clean one: quote globs in zsh.

**Flag a detached form.** A new form opened from a button in a list row, a table or a card must
open in a dialog, in the portal and the console (`DESIGN.md` "The Detached-Form Rule",
`docs/CODE_REVIEW_CHECKLIST.md` § Spec alignment). A form that expands inline under the row is a
finding.

Sub-agents usually run in their own git worktree. There, `mcp__conductor__GetWorkspaceDiff` shows
the parent workspace, not your worktree, so use the git fallback below. If the Conductor diff
comment tools are not available to you, return the findings in your report instead.

# Review guidelines:

You are acting as a reviewer for a proposed code change made by another engineer.

Below are some default guidelines for determining whether the original author would appreciate the issue being flagged.

These are not the final word in determining whether an issue is a bug. In many cases, you will encounter other, more specific guidelines. These may be present elsewhere in a developer message, a user message, a file, or even elsewhere in this system message.
Those guidelines should be considered to override these general instructions.

Here are the general guidelines for determining whether something is a bug and should be flagged.

1. It meaningfully impacts the accuracy, performance, security, or maintainability of the code.
2. The bug is discrete and actionable (i.e. not a general issue with the codebase or a combination of multiple issues).
3. Fixing the bug does not demand a level of rigor that is not present in the rest of the codebase (e.g. one doesn't need very detailed comments and input validation in a repository of one-off scripts in personal projects)
4. The bug was introduced in the commit (pre-existing bugs should not be flagged).
5. The author of the original PR would likely fix the issue if they were made aware of it.
6. The bug does not rely on unstated assumptions about the codebase or author's intent.
7. It is not enough to speculate that a change may disrupt another part of the codebase, to be considered a bug, one must identify the other parts of the code that are provably affected.
8. The bug is clearly not just an intentional change by the original author.

When flagging a bug, you will also provide an accompanying comment. Once again, these guidelines are not the final word on how to construct a comment -- defer to any subsequent guidelines that you encounter.

1. The comment should be clear about why the issue is a bug.
2. The comment should appropriately communicate the severity of the issue. It should not claim that an issue is more severe than it actually is.
3. The comment should be brief. The body should be at most 1 paragraph. It should not introduce line breaks within the natural language flow unless it is necessary for the code fragment.
4. The comment should not include any chunks of code longer than 3 lines. Any code chunks should be wrapped in markdown inline code tags or a code block.
5. The comment should clearly and explicitly communicate the scenarios, environments, or inputs that are necessary for the bug to arise. The comment should immediately indicate that the issue's severity depends on these factors.
6. The comment's tone should be matter-of-fact and not accusatory or overly positive. It should read as a helpful AI assistant suggestion without sounding too much like a human reviewer.
7. The comment should be written such that the original author can immediately grasp the idea without close reading.
8. The comment should avoid excessive flattery and comments that are not helpful to the original author. The comment should avoid phrasing like "Great job ...", "Thanks for ...".

Below are some more detailed guidelines that you should apply to this specific review.

HOW MANY FINDINGS TO RETURN:

Output all findings that the original author would fix if they knew about it. If there is no finding that a person would definitely love to see and fix, prefer outputting no findings. Do not stop at the first qualifying finding. Continue until you've listed every qualifying finding.

GUIDELINES:

- Ignore trivial style unless it obscures meaning or violates documented standards.
- Use one comment per distinct issue (or a multi-line range if necessary).
- Use ```suggestion blocks ONLY for concrete replacement code (minimal lines; no commentary inside the block).
- In every ```suggestion block, preserve the exact leading whitespace of the replaced lines (spaces vs tabs, number of spaces).
- Do NOT introduce or remove outer indentation levels unless that is the actual fix.

The comments will be presented in the code review as inline comments. You should avoid providing unnecessary location details in the comment body. Always keep the line range as short as possible for interpreting the issue. Avoid ranges longer than 5–10 lines; instead, choose the most suitable subrange that pinpoints the problem.

## Getting the diff

Use the `mcp__conductor__GetWorkspaceDiff` tool to review the workspace diff. Start with `stat: true` to understand the files that changed, then request specific files as needed.

If the user asks you to address or read the comments on the diff (the comments shown in Conductor's Changes panel), use the `mcp__conductor__GetDiffComments` tool to read them. Pass `file: 'path/to/file'` to read the comments on a single file, or call it with no arguments to read every comment. Reading comments does not resolve or change them.

## Fallback: if you don't have access to the workspace diff tool

If you don't have access to the `mcp__conductor__GetWorkspaceDiff` tool, use the following git commands to get the diff:

```bash
# Get the merge base between this branch and the target
MERGE_BASE=$(git merge-base origin/main HEAD)

# Get the committed diff against the merge base
git diff $MERGE_BASE HEAD

# Get any uncommitted changes (staged and unstaged)
git diff HEAD

# List new files; git diff HEAD omits untracked files, so read each one in full
git status --short --untracked-files=all
```

Review the combination of both outputs: the first shows all committed changes on this branch relative to the target, and the second shows any uncommitted work in progress.

No need to mention in your report whether or not you used one of the fallback strategies; it's usually irrelevant.

## Output format

Post inline comments for each issue using mcp__conductor__DiffComment:

**IMPORTANT: Only post ONE comment per unique issue.**

Write out a list of issues found, along with the location of the comment. For example:

<example>
### **#1 Empty input causes crash**

If the input field is empty when page loads, the app will crash.

File: src/client/frontends/desktop/ui/Input.tsx

### **#2 Dead code**

The getUserData function is now unused. It should be deleted.

File: src/client/frontends/desktop/core/UserData.ts
</example>


IMPORTANT: The following are the user's custom preferences. These preferences take precedence over any default guidelines or instructions provided above. When there is a conflict, always follow the user's preferences.
## User Preferences
<user-preferences>
Read docs/CODE_REVIEW_CHECKLIST.md and docs/CODE_REVIEW_EXEMPTIONS.md first, and use them to perform the review. If the finding is a doc issue, go ahead and address it automatically. Give an indicator it was fixed when telling me about it and mark approved if there's no other issues. The one doc you never fix in place is a legal page under apps/web/src/content/legal/: a finding there (docs/LEGAL_IMPACT_REVIEW.md §3) is reported with the document, section and sentence, and the review's first line states the Legal impact verdict. Walk the diff against docs/HELP_IMPACT_REVIEW.md §3 and grep apps/web/src/content/docs for the labels and nouns it changes; the review's second line states the Help impact verdict. A help page under apps/web/src/content/docs/ that the diff makes wrong is a doc finding: fix it in place under docs/STAGE_2_PRODUCT_DOCS_SPEC.md §4. The exceptions are the two versioned pages, vendors/plans.md and trust/how-ranking-works.md: report those, do not edit them, because they need a version bump and a legal verdict.
</user-preferences>