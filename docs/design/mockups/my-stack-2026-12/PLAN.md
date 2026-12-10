# My stack: UI improvement plan

Written 2026-12-10 from the Epic A review. Chris signed off the mock-ups in this folder the same day.
The build is AECI-2476 and its sub-issues. The screenshots of the UI before the rebuild were kept in
the review workspace and are not in the repo.

## Rulings after sign-off (Chris, 2026-12-10)

These came after the plan below was written. They win where the plan's text differs, and the
sections below are amended to match. `docs/MY_STACK_SPEC.md` §6, §13 and §15 record them as the
contract.

| # | Ruling | Replaces |
|---|---|---|
| R1 | The totals control is a sentence and a button, not a switch. Counted, the default: "Your stack counts toward vendor totals." with "Leave me out". Left out: "Your stack is left out of vendor totals." with "Count me in". The same control renders in the notice, on `/account` and in the stack page's privacy card. The default and the `stack_excluded_from_totals` column do not change. A switch that was off but meant "counted" read as opt-in. | Section 5's switch with a visible word, and the switch in section 3's draft copy |
| R2 | The first-save notice is option B (mock-up 2): two sentences, the totals control, "Privacy details" and a "Got it" button. It stays until the reader closes it. | Section 3's draft copy |
| R3 | The stack page's add box keeps a group picker once the reader has groups. | Nothing. The plan did not say |
| R4 | A move confirms on the moved row: "Moved to Field tools." Focus follows the row. | Section 4's "A visible line confirms" |
| R5 | On a phone the empty-stack prompt sits above the product list, not inside the filter drawer. The filter itself stays hidden. | Section 1's "One line in the browse filter panel" on a phone |

## What "world class" means here

Three tests. Every change below serves one of them.

1. **A new reader builds a 15-product stack in under two minutes** without reading help.
2. **Every action shows what happened and can be reversed** from where it was taken.
3. **The page pays the reader back.** It shows what the stack is for, not only what is in it.

## Constraints the plan respects

- Ruling 7 stands. The filter is not in the page URL.
- The browse bundle is 0.04 kB under its limit (AECI-2465). Browse changes must be copy and markup only.
- The design system has no toast. The plan uses an inline undo line, not a new overlay.
- Drag and drop is not in the app, and the CDK module would cost bundle size. It is phase 3.
- Per-row menus reuse `RowActionsMenu`, as `DESIGN.md` requires.
- An unclaimed product shows an initial tile, never a logo. `aec-logo-or-initial` already does this.

## Phase 1: before launch

### 1. Finding the feature

| Change | Detail |
|---|---|
| Account menu link | "My stack" between Account and Admin portal, on desktop and mobile. Shown only while the API serves the feature. |
| Signed-out button (decision 1) | "Add to my stack" on the product page for signed-out readers. It goes to sign-in and returns to the product. |
| Empty-stack prompt (decision 2) | One line in the browse filter panel for a signed-in reader with an empty stack: "Save the software you use to see what works with it." It links to the stack page. On a phone it sits above the product list, outside the filter drawer (R5). |

### 2. Product page

| Today | Planned |
|---|---|
| After saving, the button becomes plain text. No way to remove. | One toggle button. "Add to my stack" becomes "In my stack" with a check mark. Pressing it again removes the product. |
| Status text is tiny and bold. The row changes height. | A fixed-height action row. One status line under it: "Saved to your stack. View my stack". |
| No group choice at save time. | When the reader has groups, the status line adds a small "Add to a group" select. |
| The notice is three paragraphs with no close button. It vanishes on leaving the page. | See section 3. |

### 3. First-save notice (decision 3, legal verdict `text`)

Option B was chosen (R2, mock-up 2).

- Two sentences that still name all five items spec §6 requires.
- The totals control sits inside the notice, so the reader acts where the choice is explained (R1).
- A "Got it" button closes it. It stays until closed.
- On the stack page it renders under the list, so the product just added stays visible.

Signed-off copy:

> Only you see your stack. We use it to show what works with your software.
> Vendors on a paid plan may see a monthly range of how many accounts list each of their products, never for fewer than 5 accounts and never who.
> Your stack counts toward vendor totals. [Leave me out] · Privacy details · [Got it]

### 4. The stack page

**Layout, top to bottom**

1. Title, one-line lead, and a "How My stack works" help link.
2. The add box, full width, with keyboard focus on arrival when the stack is empty.
3. The list.
4. Sidebar: a privacy card with the totals control (decision 5, R1), then download. "Delete my stack" becomes a quiet link at the bottom of the page.

**Adding**

| Today | Planned |
|---|---|
| Results sort A to Z. "rev" lists pyRevit above Revit. | Name-starts-with matches first, then contains, then A to Z. |
| Result rows show the name only. | Tile, name and vendor name. |
| Saved products are hidden from results. | They show with "In your stack", so the reader knows why they can't add them. |
| Not specified where focus goes after adding. | Focus stays in the box and the text clears, so the reader adds ten in a row. |
| "No products match." | "No products match. Ask us to list it." with the existing request link. |
| A group picker beside the box. | Kept once the reader has groups (R3). |

**Rows**

| Today | Planned |
|---|---|
| Name, a full group dropdown, and Remove on every row. | Tile, name, vendor name, and one actions button. |
| 27 dropdowns on a 27-item list. | The actions menu holds "Move to" each group, then Remove. |
| Name link is 18px tall. | The whole name cell is a 44px target. |
| Rows wrap to three lines on a phone. | One line on a phone: tile, name, actions. |

**Groups**

| Today | Planned |
|---|---|
| Four text buttons per group. They wrap raggedly on a phone. | The group name, a product count, and one actions button: Rename, Move up, Move down, Delete. |
| "New group" sits at the bottom of a long list. | A "New group" button in the list header opens the input in place. Placeholder "Preconstruction". |
| Two groups can share a name. | Refused, ignoring case: "You already have a group called Field tools." API and page both check. |
| "No group" shows even with no groups. | Hidden until a group exists. Renamed "Ungrouped". |

**Feedback and undo (decision 4)**

| Action | Planned behaviour |
|---|---|
| Remove a product | The row becomes "Removed Revit. Undo" in place. It clears on the next action or after leaving the page. |
| Delete an empty group | Deletes at once, with the same undo line. |
| Delete a group with products | A confirm dialog: "Its 9 products move to Ungrouped." |
| Move a product | Focus follows the row to its new place. The moved row itself confirms: "Moved to Field tools." (R4) |
| Any save | A visible status line, not only a screen-reader one. |

**Empty state**

- Uses `aec-empty-state`. Headline: "Add the software your firm uses."
- One sentence of payoff: "Then turn on Works with my stack on any products page to see what connects to it."
- The add box is the call to action.
- Download buttons are disabled.

### 5. Totals control (R1)

- A sentence that says the state, and one button that changes it. Counted: "Your stack counts toward vendor totals." with "Leave me out". Left out: "Your stack is left out of vendor totals." with "Count me in". Mock-up 6a.
- Plainer help text: "Vendors on a paid plan may see roughly how many accounts list each of their products. They never see who. This applies from the next monthly total."
- The same component renders in the first-save notice, on `/account` and on the stack page.

### 6. Browse filter

| Today | Planned |
|---|---|
| Zero results always blames "these filters". | Two messages. With other filters on: "Nothing that works with your stack matches these filters. Clear the other filters." With only the stack filter on: "No listed product has a recorded integration with your stack yet. Show all products." |
| No count. | "42 products work with your stack" above the list. |
| Every match repeats a "Listed by AEC Integrations" pill. | Two names shown, then "and 3 more" to expand. The verification label shows on expand. |
| On a phone the filter state is hidden in the drawer. | A "Works with my stack" chip above the list, with a close button. |

## Phase 2: at launch if time allows

- **Payoff on the stack page.** Each row shows "Works with 6 others in your stack", from the existing matches endpoint. A header line shows how many integrations the stack has in total.
- **"In your stack" mark** on browse cards and table rows.
- **Filter box** above the list once it holds 15 or more products.
- **Help links** from the page and the notice, once AECI-2464 publishes the help section.

## Phase 3: later

- Select several rows, then move or remove them together.
- Drag to reorder groups and move products.
- Paste a list of product names to add them in one step.
- Collapse and expand groups.

## How to keep the first test from failing

1. **Mock-ups first (decision 6).** Static screens of the product page, stack page and browse filter at 1440 and 390, for sign-off before any build.
2. **Pick the anchor site.** Mobbin was not available to the build session or to this one. Candidates to check: GitHub star lists, Linear favourites, Spotify library.
3. **Critique and polish passes.** `/impeccable critique` before, `/impeccable polish` after, on the rendered pages.
4. **The same walk-through that found today's defects.** An evidence run with screenshots of every state, plus axe, before Chris sees it.
5. **A first-test script** written into the issue, so the build is checked against the three tests at the top.

## Decisions needed

| # | Decision | Recommendation |
|---|---|---|
| 1 | Show "Add to my stack" to signed-out readers? | Yes. It is the main way a new reader learns the feature exists. |
| 2 | Show a one-line prompt to signed-in readers with an empty stack? It amends ruling 4. | Yes, prompt only. The filter itself stays hidden. |
| 3 | Shorten the first-save notice and put the switch in it? Legal verdict `text`. | Yes. |
| 4 | Inline undo line, not a new toast component? | Yes. No new design-system pattern. |
| 5 | Put the totals switch on the stack page as well as `/account`? | Yes. |
| 6 | Mock-ups for sign-off before the build? | Yes. |
| 7 | Is phase 2 in the launch or after it? | Payoff line and "In your stack" mark in. The rest after. |

## API changes the plan needs

- Stack read returns each product's vendor name.
- Product search ranks prefix matches first.
- Group create and rename refuse a duplicate name with a new error code.
- Undo of a remove re-adds the product. The "added" date resets unless the API accepts the original.
