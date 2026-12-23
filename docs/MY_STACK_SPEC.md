# My stack: the saved software list build spec

**Issue:** AECI-2034. **Status:** build contract, written 2026-11-26. Step A's tables and API are built
(AECI-2216, `API_CONTRACTS.md` §6.8a), and so are the match and filter endpoints (AECI-2217, §13), and
`/account/stack`, "Add to my stack", the first-save notice and the totals control (AECI-2218,
`apps/web/src/app/account/stack/`), and the browse filter and match count (AECI-2219, §13), all
behind the off switch in §1.
**Replaces:** `docs/MY_STACK_PLAN.md` as the contract. The plan keeps the reasoning behind each decision.
**Legal source of truth:** `docs/LEGAL_COUNSEL_RECORD.md`, Q55 to Q59 and Q72, and rulings 16, 28, 32, 37
to 40, 56, 57, 94 and 96. Where this spec and the record differ, the record wins. Raise the difference.

"My stack" is the reader-facing name. It is the private list of catalog products a signed-in reader says
their firm uses. Counsel's questions call it the "saved software list". Both names mean this feature.

## 1. Scope

Three build steps. Each ships alone, and each stays switched off until the legal text that covers it is
live (§12).

| Step | Scope | Sections | Project |
|---|---|---|---|
| A | The list, groups, the "Works with my stack" filter, the match count, "Download my stack", the first-save notice, the control that leaves the vendor totals | §3 to §6, §11, §13 | Insights |
| C | Monthly vendor totals, shown as bands in the vendor portal | §10 | Insights |
| D | Emails about changes to listed software: the opt-in box, the consent record, the confirmation email, unsubscribe | §7 to §9 | Insights |

**The off switch (AECI-2216, AECI-2474).** Step A is switched by the var `MY_STACK_ENABLED`, set to
the same value on both Workers. Only `"true"` is on. Off, the feature looks absent to anyone, signed
in or out:

- Every `/api/account/stack` route answers `404 NOT_FOUND` before the session guard, the same
  answer as a route that does not exist.
- `/account/stack` answers like `/account/nope`: a 404 with the not-found page and title, no
  "My stack" text in the server HTML, and no sign-in redirect.
- No page renders an `aec-stack-*` element, and the browser never asks for the list. The SSR
  Worker writes `window.__AECI_MY_STACK__` into the page only when the switch is on. The browser
  still treats an API `404` as off, for the moment a deploy leaves the two Workers apart.

It is `"true"` on local dev, staging and demo, and `"false"` on production until the step A text is
live there and Chris has tested the feature. Demo went on 2026-12-16 by Chris's ruling (AECI-2464),
the day its step A text took effect (`docs/environments.md` "My stack per tier"). Turning it on changes both
`wrangler.jsonc` files in one PR. `apps/web/src/my-stack-enabled.spec.ts` fails when they differ.
Steps C and D add their own gates when they are built.

Step B, the public "used by N accounts" count, is gone (ruling 39). No public page shows anything drawn
from a stack. A sort by match count is not a step. It returns only as its own `decision`, and the ranking
page changes first (plan finding 5.1).

## 2. Decisions this spec builds on

| Topic | Rule | Source |
|---|---|---|
| Owner | One personal account. No firm record and no shared lists in v1 | Plan §3, 2026-11-13 |
| Who sees a list | Only its owner. Our team looks at one only in the three cases the Privacy Policy names (§4 rule 8). We disclose one to others only where the law compels us | Plan §3, finding 5.9. Ruling 96 |
| Operators | No operator page, endpoint, export or script displays a list. Admin reports show counts only. Direct database access is forbidden outside the three named cases (§4 rule 9) | Plan §3, 2026-11-13. Ruling 96 |
| Access requests | Self-serve "Download my stack" | Plan §3, 2026-11-13 |
| Catalog only | A reader can add only catalog products in v1 | Plan §3 |
| Matches | Every integration counts toward a match | Plan §3 |
| Co-usage | None. No "accounts that use X also use Y" | Plan §3 |
| Legal basis | A notice, not consent. Contract for the reader's own filtering. Legitimate interests for the vendor total, with the balancing test in §17 | Ruling 37 (Q55) |
| Leaving the totals | A control on the account page. Since 2026-12-10 a sentence and a button, not a switch (§6) | Ruling 37. Chris, 2026-12-10 |
| First notice | Names the vendor total from day one. The totals control ships in the same step | Ruling 57 |
| Groups | General groups with a free-text label. Not an office list. Labels never leave the account | Ruling 38 (Q59) |
| Retention | Kept while the account exists. Deleted when the reader deletes it or the account | Ruling 56 |
| Vendor totals | Monthly, never live. A floor of 5. Bands, never the exact number. A vendor promise not to identify accounts | Rulings 32, 40 (Q57) |
| Emails | One unticked box. Full wording beside it. A record of the tick | Q56, Q72 |

## 3. Data model (proposed)

The columns below are the contract's shape. Final names land in `apps/api/src/db/schema.ts` and
`docs/DATABASE_SCHEMA.md` §7 with the build. Every table keys to `profiles(id)` with `ON DELETE CASCADE`
and is also deleted explicitly in the erasure batch (§11.1). Read `docs/migrations.md` §0 before any
migration that recreates a table here.

| Table | Step | Columns |
|---|---|---|
| `stack_groups` | A | `id`, `profile_id`, `label` (text, trimmed, then NFC, 1 to 40 characters counted in code points, at least one visible character, AECI-2551), `position`, `created_at`, `updated_at` |
| `stack_items` | A | `id`, `profile_id`, `product_id`, `group_id` (null means "no group"), `added_at`. Unique on (`profile_id`, `product_id`, `group_id`). A plain index on (`profile_id`, `group_id`) serves every read by account (AECI-2468) |
| `profiles.stack_excluded_from_totals` | A | Integer boolean, default `0`. `1` leaves the list out of every vendor total (§10) |
| `profiles.stack_notice_seen_at` | A | When the first-save notice was shown (§6). Null until then |
| `stack_email_consents` | D | §8 |
| `stack_usage_snapshots` | C | `product_id`, `period` (`YYYY-MM`), `band` (text from §10.3, or null below the floor), `computed_at`. Primary key (`product_id`, `period`). Holds no account id and no exact count |

A product the reader saved can later leave the catalog, in one of two ways (corrected by AECI-2468).

- **Hidden.** AECi hides the product and the product row stays. The item row stays too. The list shows it
  as "No longer listed", and it counts toward no match and no total (`stackListedOn`). It reads as listed
  again if the product is unhidden.

"Listed" is the public product page's own rule: `hidden_at IS NULL` (`visibleProductOn`, ADR 0052). It
does not read `promotion_status` (AECI-2551). No public read does, because promote resets that column. A
D1 row whose status is not `promoted` still has a public page, so the stack lists it too, and the page's
"In my stack" and the list never disagree.
- **Retracted.** A retraction deletes the product row (`apps/api/src/lib/retract-product.ts`). The item
  rows cascade away with it, through `stack_items.product_id`. The reader's list simply no longer holds
  the product. Nothing shows as "No longer listed", and nothing records that the item was there.

Only a hidden product ever shows as "No longer listed". The retraction plan never names or counts the
item rows it removes, because no ops path may read list rows (§4 rule 2).

Caps: 200 items and 20 groups per account. They stop abuse and bound the match query. A write over a cap
returns `422 STACK_LIMIT`. The page takes both numbers from `STACK_MAX_ITEMS` and `STACK_MAX_GROUPS` in
`@aeci/shared`.

## 4. Access controls (Q59, plan finding 5.9)

Counsel said a firm's software list is useful to an attacker and a leak is a negligence claim of its own.
These rules are the "real access controls".

1. **The owner comes from the session.** Every stack route reads the profile id from the authenticated
   session. No route takes a profile id in its path, query or body. There is no route that reads another
   account's list. `docs/AUTH_AND_RLS.md` §4 is the guard model.
2. **No operator surface. Rule 9 governs direct database access.** No admin page, admin endpoint, export, data-quality check or ops script reads
   list rows or labels. Admin reports may show counts of lists and items, never their contents.
   **A copy between tiers never carries a list (AECI-2468).** The data tool (`apps/datatool`) copies the
   database from one tier to another. It never loads `stack_items` or `stack_groups`. It clears the
   destination's rows and leaves both tables empty, and no option turns that off (`NEVER_COPY_TABLES` in
   `apps/datatool/src/copy.ts`). A copy on staging or demo would outlive the owner's account deletion and
   an employer's notice (§11). Every later `stack_*` table that holds per-reader data joins that list.
   `stack_email_consents` (step D) will. `stack_usage_snapshots` (step C) holds no account id, so it is
   copied with the catalog. A test in `apps/datatool/src/copy.spec.ts` fails until a new `stack_*` table
   is put on one list or the other.
3. **Audit rows record the change, not the contents.** Each write is domain state, so it emits an
   `audit_log` row in the same `db.batch` (`apps/api/src/lib/audit.ts`). The row's action says what kind of
   change it was, for example `stack.item_added`. It holds no product id, no group id and no label. This
   keeps the AECI-1869 gap out of the stack (plan finding 5.7).
4. **Analytics gets counts only.** PostHog events may carry item and group counts and outcomes. They never
   carry a product id from a list, a group label, or the match set. `docs/ANALYTICS.md` §2.
   **Nor the page they were sent from (AECI-2550).** posthog-js adds the page address to every event, so a
   save on `/products/<slug>` named the product. A My stack event is therefore sent only from a page that
   shows no single product (`/account/stack`, `/account`, `/products`, a taxonomy browse page), with its
   address reduced to a route template. A save, removal, move or undo in the product hero sends no event.
   No heatmap point, dead click, rage click or autocapture event from a product page or `/account/stack` is sent (other pages keep heatmaps), every stack control and the stack page carry `ph-no-capture`,
   and a web-vitals target inside one is dropped. On a page that keeps heatmaps, a point on a stack
   control is dropped too, and an event from `/account/stack` does not name the page the reader came from
   (AECI-2681). On the server, item writes and the notice stamp are not
   forwarded to PostHog Logs. Their D1 audit rows are unchanged. A product page view by a signed-in reader
   still reaches PostHog, as browsing. `docs/ANALYTICS.md` §4 "My stack events and the page address" is the
   mechanism, and names the navigation sequences left open for a ruling.
5. **Nothing public reads it.** The stack never reaches Algolia, the sitemap, an SSR render or a cached
   response. Browse pages fetch it after hydration and render visitor-state-neutral HTML
   (`docs/CACHE_STRATEGY.md` §6.1). Every stack response is `Cache-Control: private, no-store`.
6. **Logs hold no contents.** No `console.*` line, trace attribute or error report includes list contents
   or labels.
7. **Access requests are self-serve.** "Download my stack" on `/account/stack` returns the owner's own
   list as a JSON or CSV file. Support answers an access request by pointing at it. Support looks at a
   list only when its owner asks for help with it, under rule 9.
8. **Our team looks at a list in three named cases only (ruling 96, AECI-2473).** The Privacy Policy says:
   "Only you see your list. Our team does not look at it unless you ask us to help with it, we need to fix
   a fault or protect the service, or the law requires it. We disclose it to others only where the law
   compels us to." (§12). So the cases are the owner's request for help, a fault or a threat to the
   service, and a legal requirement. Disclosure to anyone outside our team has one case: the law compels
   it. The earlier wording, "Our team does not read it", was absolute and nothing technical backed it.
9. **Nobody queries the stack tables on a deployed tier outside rule 8.** This binds every person and
   every agent that holds a database token, on staging, demo and production. Do not query `stack_items`,
   `stack_groups` or any later `stack_*` table that holds account data. Not to debug something else, not
   to check a migration, and not even to count rows. The one standing path is
   `ops:stack-employer-delete` (§11.2), which prints account ids and counts only. The rule covers every
   route to the data: `wrangler d1 execute`, the Cloudflare dashboard and MCP, D1 Time Travel and exports.
   When a rule 8 case applies, open or use a Linear issue first, and record on it who looked, when, which
   case applied and which accounts. Read the fewest rows that settle the matter, and prefer ids and counts
   to contents. Never paste a product, a group label or a list into the issue, a log or a chat. The
   exceptions cover direct database access only. They add no operator page, endpoint, export or script
   (rule 2). Local dev databases hold seed data and are not covered. `docs/AUTH_AND_RLS.md` §4.5a repeats
   this rule for anyone working from that document.

Rate limits follow `docs/waf-rate-limits.md` §6: writes only, after the guard. Reads are never limited.

## 5. Groups (ruling 38)

- A reader groups products however they like, under a free-text label they type.
- A group is a general tool. Labels, placeholders, examples and help text never suggest an office, a
  location or a deal. Use neutral examples such as "Preconstruction" or "Field tools".
- A label never leaves the account. It appears in no total, report, email, notification, analytics event,
  audit row or log line. "Download my stack" is the one place it leaves the page, to its own owner.
- The filter and the match count can apply to the whole stack, to one group or to several (AECI-2564).
  A group is chosen by its id, never by its label. The filter's API call may carry the group ids
  (`group_ids`, §13). A label never goes in a URL, an API call or a response other than the owner's own
  read and download.

## 6. Step A: the first-save notice and the totals control (Q55, rulings 37 and 57)

The design is the mock-up set Chris signed off on 2026-12-10, `docs/design/mockups/my-stack-2026-12/`.
Its screenshots are the reference, and its `PLAN.md` records the reasoning. AECI-2476 builds it.

The first time a reader saves a product, the page shows one short notice. It is the privacy notice for the
stack (Art. 13). It is not consent, so it has no tick box and blocks nothing. The save goes through. The
notice sits at normal weight beside the save, and `profiles.stack_notice_seen_at` records that it was shown.

It names, in plain words:

1. that only the reader sees the list;
2. that we use it to filter and annotate the directory for them;
3. that vendors on a paid plan see a monthly total of how many accounts list each of their own products,
   shown as a range, never below 5, never who;
4. the control that leaves their list out of those totals, which the notice holds itself and which is
   also on the account page. On the stack page the notice names the page's own copy instead (below);
5. a link to the Privacy Policy section on the stack.

Use 3 is named from day one even though totals are off until step C (ruling 57). Step C then adds no new
use and needs no second notice (Q60).

**The notice (option B, mock-ups 1e and 2).** Two sentences, then the totals control, a "Privacy
details" link (item 5) and a "Got it" button:

> Only you see your stack. We use it to show what works with your software.
> Vendors on a paid plan may see a monthly range of how many accounts list each of their products, never
> for fewer than 5 accounts and never who.

- It stays until the reader closes it with "Got it". Nothing closes it on a timer. It stays open across
  pages and on both surfaces: every page that holds the notice shows it while it is open (AECI-2508).
- "Got it" only closes it. It records nothing the save has not already recorded. `notice_seen_at` is
  stamped when the notice is shown, so the server already knows it was shown, and "closed" is kept in this
  browser only: the local-storage key `aeci.myStack.noticeOpen` (`'1'`) keeps it open across a reload,
  and "Got it" removes the key. The key is written once the stamp lands and read back only for a list
  whose `notice_seen_at` is set. It holds no id, is never sent to us and is never in a server render. A
  reader who reloads in another browser does not see the notice again there (AECI-2508).
- On the product page it sits under the save row. On the stack page it renders under the list, so the
  product just added stays in view.
- On the stack page the notice does not hold the totals control (item 4). The page's Privacy card
  already holds it, and two copies read back to back on a phone. In its place the notice says where the
  control is: "You can leave the totals under Privacy on this page." The card sits beside the list on a
  wide screen and below it on a phone, so the sentence names no direction. The notice on the product
  page keeps its control. Both copies name all five items (AECI-2476).

**The totals control (Chris, 2026-12-10).** A sentence that says the state, and one button that changes it.
It is not a switch: a switch that was off but meant "counted" read as opt-in.

| State | Sentence | Button |
|---|---|---|
| Counted, the default | "Your stack counts toward vendor totals." | "Leave me out" |
| Left out | "Your stack is left out of vendor totals." | "Count me in" |

- The help text under it: "Vendors on a paid plan may see roughly how many accounts list each of their
  products. They never see who. This applies from the next monthly total."
- One component, `aec-stack-totals-control` (`apps/web/src/app/account/stack/`). It renders in the
  first-save notice, in the "My stack" card on `/account` (mock-up 6a) and in the stack page's privacy
  card. Every copy reads and writes the same setting through `MyStackStore`.
- The button sets `profiles.stack_excluded_from_totals` through `PATCH /api/account/stack/settings`. The
  default and the column do not change. A change takes effect at the next monthly snapshot.
- The sentence changes the moment the button is pressed. On a failed save it changes back and an error
  says the setting did not change. A visible status line says when it is saving and when it has saved,
  and a screen reader hears it politely. The sentence is the button's description.
- It ships in step A.

**Finding the feature.** These show only while the tier's switch is on (§1, `MY_STACK_ON`).

- "My stack" sits in the header account menu and the mobile menu, between "Account" and the portal
  doors (mock-ups 6b and 6c).
- A signed-out reader sees "Add to my stack" on the product page (mock-up 1a). It opens the sign-in
  dialog over the product page (mock-up 1b, AECI-2477). After sign-in the reader returns to the product
  and the product is saved without a second click.
  - **The cached page (AECI-2508).** While the switch is on, the server renders one neutral control for
    every visitor, as `ReviewCta` does: "Add to my stack", a link to `/auth/login?return=/products/<slug>`.
    It reads nothing about the visitor, so the HTML is the same signed in or out. After hydration it
    becomes the signed-in button (below) for a signed-in reader, stays the link for a signed-out one, and goes for a
    signed-in reader whose list is off or failed. For a signed-out reader a press opens the sign-in
    dialog (AECI-2477), titled "Sign in to save your stack", with the same return path. A modified click
    still follows the link to `/auth/login`.
  - **The save intent.** A press while signed out records the product in the local-storage key
    `aeci.myStack.saveIntent` (the public product id and the time). The return path stays the plain
    product path. A flag in the URL would reach the analytics pageview with the product saved (§4 rule
    4), and a bookmarked or shared copy would save the product for whoever opened it later. Back on the
    product page and signed in, the hero takes the intent: it saves the product once, with the same
    status line and, on a first save, the notice. The intent lasts 30 minutes, names one product, and is
    removed by the first signed-in product page that reads it, whichever product that page shows.
    Cancelling the sign-in dialog before any sign-in method starts removes it too (AECI-2477). It
    therefore survives Google, Microsoft and LinkedIn sign-in, the emailed link opened in the same
    browser, the Terms tick box and `/welcome`. An emailed link opened in another browser signs the
    reader in but saves nothing: the reader presses the button again. So does a press before the page
    has hydrated: the server's link goes to sign-in like the no-script link and records nothing.
  - **Local storage is legal text.** The Privacy Policy names every local-storage key ("Cookies and
    similar technologies", `docs/LEGAL_IMPACT_REVIEW.md` §3). These two keys join the step A text gate
    in §12.

**The product page (Chris's ruling of 2026-12-16, AECI-2565).** This supersedes mock-ups 1c and 1d. A
press on "In my stack" removed the product at once, so a stray click lost it, and a group could only be
picked after the save. The mock-up folder is unchanged and still draws the old toggle. One status line
sits under the button: "Saved to your stack. View my stack". It holds no group control.

- Built by AECI-2508 and rebuilt by AECI-2565 (`account/stack/stack-save-button.ts`,
  `stack-save-menu.ts`, `stack-save-status.ts`, `stack-save-state.ts`). `DESIGN.md` "My stack split
  button" is the pattern. For a signed-in reader the status row reserves one 44px line from the moment
  the list loads, so saving and removing move nothing under it.
- **Not saved: "Add to my stack".** A press saves at once, in no group, with or without groups. A reader
  with groups also gets an attached arrow button, "Choose a group" (`aria-haspopup="menu"`). It opens a
  list: "Add to Field tools" for each group, in the reader's order, then "Ungrouped". Choosing one saves
  the product there, and the line reads "Saved to Field tools.".
  - The arrow opens the list by click, tap, Enter, Space or the down arrow, and moves focus to its first
    item. The up arrow opens it on the last item.
  - With a mouse (`(hover: hover) and (pointer: fine)`), resting on the button or the arrow for 200ms
    opens the same list without moving focus. It stays while the pointer is over the button or the list,
    and closes 260ms after the pointer leaves both. Focus alone never opens it. Escape anywhere closes it
    and leaves focus where it is (WCAG 1.4.13). The list opens below the button, or above it when there
    is no room, never over it, so a quick click still saves in no group.
  - Both menus fit the screen (AECI-2681). When neither side of the button holds the whole menu, it takes
    the side with more room, is cut to that room and scrolls. A long group name wraps and is never cut.
  - The arrow is not in the server HTML, so the cached page stays the same for every visitor
    (`CACHE_STRATEGY.md` §6.1). It appears once the list has loaded and shows at least one group, and it
    moves nothing beside or under the row. Below `md` the button fills its share of the row, so the arrow
    takes its 44px from the main button, whose label then never wraps. From `md` to `lg` it extends the
    button into the empty end of the row. From `lg` it sits out of flow just past the button, in the
    column gap, because 44px more could wrap the row there. `e2e/my-stack.spec.ts` checks the hero lays
    out the same with and without groups at eight widths from 320 to 1440. Signed-out visitors and readers
    without groups never see it.
- **Saved: "In my stack".** A menu button with a check mark and a down chevron (`aria-haspopup="menu"`,
  `aria-expanded`). A press opens the menu and never removes. The menu holds, in order:
  1. when the reader has groups, a "Group" set: each group, then "Ungrouped", one choice each
     (`menuitemradio`), the product's current place ticked. Choosing another moves the product, and the
     line reads "Moved to Field tools." or "Moved to Ungrouped.";
  2. "Remove from my stack". It removes the product from every group it is in. The line reads "Removed
     from your stack. Undo", and Undo saves it again in each group it was in;
  3. "View my stack", a link to `/account/stack`.

  With no groups the menu is "Remove from my stack" and "View my stack" only.

  The menu opens with focus on the ticked place. With nothing ticked, focus goes to "View my stack". So
  Enter pressed twice never moves or removes the product (AECI-2681). The up arrow still opens the menu on
  its last item.
- **A product in more than one group.** `stack_items` is unique on (account, product, group), so a
  product can sit in two groups, or in a group and in no group. The stack page's add box can do this. The
  menu then ticks no choice, and the set's name says where the product is, in place of "Group": "In 2
  groups", "In 1 group and Ungrouped" or "In 2 groups and Ungrouped". Ungrouped is never counted as a
  group (AECI-2681). Choosing one leaves
  the product in that group only: one placement moves there, or stays when it is already there, and the
  others are removed. The line reads "Moved to Field tools.". The page reads the placements from the
  list, so the menu is right after a change in another tab.
- **The menu keys** are the WAI-ARIA menu button pattern's. The down and up arrows move and wrap, Home
  and End jump, Enter and Space choose. Escape closes the menu and returns focus to the button that
  opened it. Tab closes it and moves on from that button. A choice closes the menu and puts focus on the
  main button, which stays the same element as it changes between "Add to my stack" and "In my stack".
- **Save after sign-in** lands in no group. The reader chose no group before signing in.
- The line's sentence is a polite live region. It also says "Saving…", that the stack is full, or that a
  save, removal or move failed. Undo and "View my stack" sit beside the region, not in it, so their labels
  are not read as part of the line. Undo goes away as it acts, so focus moves to the main button
  (AECI-2476).
- Every part carries `ph-no-capture`, the menus too. The overlay draws them at the end of the page,
  outside the button's host, so the menu carries the class itself (§4 rule 4).

**The stack page (mock-ups 3a to 3i, 4).**

- Layout: the title, a one-line lead and a help link. The add box, full width. The list. A sidebar with a
  privacy card holding the totals control, then the downloads. "Delete my stack" is a quiet link at the
  bottom of the page.
- Empty: `aec-empty-state` with "Add the software your firm uses." The add box takes focus. The downloads
  are disabled.
- The add box searches the catalog with name-prefix matches first, then names that contain the text
  (`sort=name_prefix`, `API_CONTRACTS.md` §6.1). A result shows its tile, name and vendor. A saved product
  shows as "In your stack" and cannot be added again. Enter on it adds nothing, and the line under the
  box reads "Already in your stack." (AECI-2476). After adding, the text clears and focus stays in
  the box. Once the reader has groups, the box keeps a group picker.
- A row: the logo or initial tile, the name, the vendor name, and one actions menu (`RowActionsMenu`)
  with "Move to" each group, then "Remove". An unclaimed product shows its initial tile, never a logo.
  The stack read applies the public card's claimed test before it sends `logo_url`, so the row shows
  what the read sends (AECI-2510, `API_CONTRACTS.md`).
- A group header: the label, a product count and one actions menu: "Rename", "Move up", "Move down",
  "Delete group" (mock-up 3d). "New group" sits in the list header and opens the input in place, with the placeholder
  "Preconstruction" (§5).
- A label the reader already uses is refused, ignoring case: "You already have a group called Field
  tools." The page checks first, and the API refuses it too (`409 STACK_GROUP_DUPLICATE`).
- Products in no group sit under "Ungrouped". The heading shows only once a group exists.
- Remove turns the row into "Removed Revit. Undo" in place. It clears on the next action or when the
  reader leaves the page. Undo saves the product again, so its "added" date is the undo's. Deleting an
  empty group is immediate, with the same undo line. Deleting a group that holds products asks first:
  "Its 9 products move to Ungrouped."
- A move confirms on the moved row, "Moved to Field tools.", and focus follows the row to its new place.
- Every save shows a visible status line, not only a screen-reader one.
- Each row shows "Works with 6 others in your stack", from the matches endpoint (§13). A row with none
  shows nothing. A "Filter your list" box shows once the list holds 15 or more products. While it
  filters, each group header reads "2 of 4 products". When the list drops below 15 the box hides and its
  text clears, so it never filters out of sight (AECI-2476).

**At a cap (AECI-2551).** Each disabled control says why, in a visible sentence that is its
`aria-describedby`.

- At 200 products the add box is disabled, and its hint reads "Your stack is full. Remove a product to add
  another." in place of "Keep typing to add the next one.".
- At 20 groups "New group" stays focusable with `aria-disabled`, and a line under the list header reads
  "You can have up to 20 groups.".

**Group names (AECI-2551).** The page checks a name by the API's rule (`stackGroupLabelProblem` in
`@aeci/shared`): trimmed, then NFC, 1 to 40 characters counted in code points, at least one visible
character, no control character. The input sets no `maxlength`, because that counts UTF-16 units and cut
an emoji name mid-character. A name over 40 says so as the reader types: "Group names can be up to 40
characters. This one has 41.". It is never cut. A name with nothing visible reads "Enter a group name with
at least one letter, number or symbol.". A name another tab took reads "You already have a group called
Field tools.", with the stored spelling from a fresh read. When that read does not find it, the sentence
names no group: "You already have a group with that name.".

**When a save fails (AECI-2551).** One sentence per kind of failure, the same on the stack page, its two
dialogs, the product page and the totals control (`account/stack/stack-failure.ts`).

| Failure | What the reader sees |
|---|---|
| The page was out of date: `404` (an item or group another tab removed), `409`, `422` | The store reads the list again first, so counts, groups and the add box show the server's list. A `404` then reads "Your stack changed in another tab. This page now shows the latest version." |
| `422 STACK_LIMIT` | "Your stack is full. Remove a product to add another." or "You can have up to 20 groups." |
| `429` | "Too many changes in a short time. Wait a minute, then try again." The `write` bucket sends no `Retry-After` (`docs/waf-rate-limits.md` §6.1) |
| `401`, and the browser cannot repair the session | "Your session has ended. Sign in again", a link to `/auth/login?return=<this page>`. It is the page, not the sign-in dialog, because every expired-session prompt goes to the page (`AUTH_AND_RLS.md` §3.1d). The header turns to "Sign in", which opens the dialog. Either way the reader comes back to this page. The stack page shows it once, at the top. On the product page a failed save or Undo is kept as the save intent, so the save completes after sign-in, as the signed-out flow does. Cancelling a dialog the header opened leaves that intent alone: only the dialog "Add to my stack" opened clears its own. A browse page with "Works with my stack" on shows the same step in place of the list, and the filter stays on (AECI-2681) |
| Anything else | "Could not save that change. Try again." The totals control adds "Your setting has not changed." (above) |

A `401` follows the rule of the authenticated reads (`auth/session-recovery.ts`, AECI-954). The browser
first tries to repair its session. When one survives, the write runs once more. A `401` comes from the
session guard before any write, so the retry cannot write twice. A retry that still answers `401` is a
plain failure, because signing in again would not fix it.

Some failures are not failures. Removing a product another tab already removed (`404`, and the fresh read
no longer holds it) reads as removed. Undo of a product already saved is a `200` that writes nothing. On
the product page a failed Undo keeps its Undo button, so the reader can try again. A failed move leaves the
product where the API holds it, and the "In my stack" menu offers the move again (AECI-2565).

**Download (AECI-2551).** "Download CSV" and "Download JSON" fetch the file in script, then hand it to
the browser under the API's own file name. A plain link saved the API's error body as the file when the
session had ended. A `401` shows the session step above, and any other failure "Could not download your
stack. Try again." under the buttons. The API's `private, no-store` is unchanged.

**Terms sentence.** The Terms gain a sentence in which the reader confirms they may share this
information. Counsel called it weak protection (Q59). We keep it.

## 7. Step D: the email opt-in box (Q56, Q72)

The box appears in the first-save notice once step D ships. Readers who saved before step D find the same
box on `/account/stack`. It is the same component in both places.

**The box.** One checkbox, unticked by default, never pre-ticked by any code path:

> Email me when something changes for software on my list.

**Beside it, always visible, the same text for every reader in every country:**

- who we are: AEC Integrations, operated by The WBS Project, Inc.;
- what the emails cover: changes to products on the list, such as a new integration;
- that the reader can withdraw at any time, from any email or from the account page;
- our postal address and `support@aecintegrations.com`. The address string is `OPERATOR_POSTAL_ADDRESS`.
  It lives in `apps/api/src/lib/email-layout.ts` today. The build moves it into `@aeci/shared` and
  re-exports it there, so the box and the email footer render one string;
- a link to the Privacy Policy.

The four CASL items (name, purpose, withdrawal, address plus one other contact point) are all required.
Removing any of them breaks Canadian consent (Q72). A link to a contact page that shows both the address
and the email also meets the rule, but the default is the text itself.

The wording is not localised by country. Every reader sees the same words.

## 8. Step D: the consent record (Q56, Q72, ruling 16)

Table `stack_email_consents`, one row per tick. Columns:

| Column | Holds |
|---|---|
| `id` | Row id |
| `profile_id` | Who ticked |
| `consented_at` | When the box was ticked and saved |
| `source` | `first_save` or `account_page` |
| `label_text` | The box label, exactly as shown |
| `disclosure_text` | The text beside the box, exactly as shown, including the address line and the contact email |
| `text_sha256` | SHA-256 (lowercase hex, UTF-8) of `label_text` and `disclosure_text` joined by `\n` |
| `started_unticked` | Integer boolean. Always `1`. A test holds it |
| `confirmed_at` | When the confirmation link was used (§9.1). Null until then |
| `withdrawn_at` | When the reader withdrew. Null while active |
| `withdrawn_via` | `email_link`, `one_click` or `account_page` |

This follows ruling 16: store the text itself, with the hash beside it. The client sends the text it
rendered. The API compares it with the server's own copy of the current wording and refuses a mismatch with
`409 STALE_WORDING`. The stored text is the server's copy.

A withdrawal updates the row and never deletes it. A new tick after a withdrawal writes a new row. Only
the latest row decides whether we send.

Retention: the rows are kept for as long as the account exists, as proof of consent. They are deleted in
the erasure batch. The Privacy Policy names this.

Each write emits its `audit_log` row in the same batch. The audit row holds the consent row id, not the
text.

## 9. Step D: the emails (Q56, Q72, CAN-SPAM)

### 9.1 Confirmation before the first send

Counsel requires a confirmation email before the first send for EU readers (Q56). Canada and the UK do not
need one, and counsel said one does no harm there (Q72).

**Who gets it is not decided (Chris, 2026-11-26: "TBD later").** Step D cannot be built until he rules.
The two choices are every reader, which needs no country check, or EU readers only. For EU only, the
country comes from `request.cf.country` at tick time and is stored on the consent row. A VPN or travel can
put a reader in the wrong group.

The confirmation email names what the reader asked for and has one button, "Confirm these emails". The link
is single-use and lasts 7 days, the same lifetime as the existing confirmation links named in the Privacy
Policy. Using it sets `confirmed_at`. No change email goes out until `confirmed_at` is set. An unconfirmed
consent never sends anything else, and the reader can ask for a new link from the account page.

### 9.2 What a change email is

**A weekly digest, at most one email a week per reader (Chris, 2026-11-26).** The digest
lists every qualifying change since the last digest for products on the reader's list. A week with no
change sends nothing.

Qualifying changes in v1:

- a new published integration between a listed product and any product;
- a published integration of a listed product retired;
- a listed product leaving the catalog.

**The third change needs its trigger before the retraction cascade (AECI-2468).** A retraction deletes
the product row, and the reader's item rows cascade away in the same statement (§3). After it, nothing
says which readers had saved the product. So step D must capture who to tell before the delete runs. A
hidden product keeps its item rows, so that case can be read afterwards. Step D's build issue owns the
design. Anything it stores per reader is per-reader data, so the copy rule in §4 rule 2 applies to it.

The email names products and integrations. It never names a group label. It never says how many other
readers list a product. We write and send it. No vendor pays for it, picks its content or receives the
reader's address (Q56).

### 9.3 Every email

- Uses the house layout, so it carries `OPERATOR_POSTAL_ADDRESS` in the footer (`docs/email.md`).
- Has an honest from line and a subject that says what changed.
- Carries an unsubscribe link in the body and an RFC 8058 `List-Unsubscribe` one-click header, on the
  same token pattern as the marketing mute (`notification_preferences`).
- Has no advertisement label. The tick is affirmative consent under CAN-SPAM (Q56).
- Never blind-copies the operator, as for every send with `List-Unsubscribe`.

### 9.4 Unsubscribe

- **Every unsubscribe link works for at least 60 days after its email was sent** (Q72). The token behind
  it must not rotate inside that window. A token rotation, if any, keeps the old token valid for 60 days.
  A test holds this.
- An unsubscribe takes effect at once. It sets `withdrawn_at` and stops the next digest. The legal limit
  is 10 business days (CAN-SPAM, CASL). We do not use it.
- The confirm page is noindex and non-cacheable. A GET never changes state. The one-click POST does.
- Withdrawing from the account page has the same effect.

### 9.5 Plumbing

- Registry entry in `apps/api/src/lib/notifications/registry.ts`, then `pnpm docs:notifications` to
  regenerate `docs/NOTIFICATIONS.md`.
- Cron enqueues, a Queue consumer sends, with `sendBatch()` for producers and `mapWithConcurrency` for
  fan-out.
- Each send writes its `notification_sends` ledger row. The dedupe key is per reader per week.
- `production-external` delivery, as for other reader mail.

## 10. Step C: vendor totals (Q57, rulings 32 and 40)

### 10.1 What a vendor sees

For each of its own products, a band such as "10 to 24 accounts list this product". Nothing else: never an
exact number, never who, never which firm, never a group label, never what else those accounts list.

It is shown on `/vendor/:slug/performance` behind `analytics.view`, the Insights capability
(`docs/VENDOR_PERFORMANCE_SPEC.md`, `docs/STAGE_2_PAID_TIERS_SPEC.md` §3). The figure's caveat says it is
self-reported and counts accounts, not firms.

### 10.2 How it is computed

- A monthly cron enqueues one snapshot job. The consumer computes every product's count and writes
  `stack_usage_snapshots` for the new period in one batch. The total never updates live, so a vendor cannot
  watch it move (ruling 32).
- An account counts once per product, however many groups hold it.
- Left out: accounts with `stack_excluded_from_totals = 1`, accounts with a vendor role or a seat, banned
  accounts, and products no longer in the catalog.
- Below 5, the band is null and the portal shows "Fewer than 5". The exact count is not stored.
- Only the band leaves the job. The exact count exists only in the job's memory.

### 10.3 Bands (ruling 40)

| Count | Band |
|---|---|
| 0 to 4 | Fewer than 5 |
| 5 to 9 | 5 to 9 |
| 10 to 24 | 10 to 24 |
| 25 to 49 | 25 to 49 |
| 50 or more | Not decided. Chris will set the bands above 49 before step C is built (2026-11-26) |

### 10.4 What must be in place before a vendor sees a band

- The Vendor Terms promise not to try to identify the accounts behind a total (ruling 32).
- The Privacy Policy's public commitment that we do not try to re-identify the accounts behind a total and
  that totals are shown only as ranges. Counsel said the promise counts toward the "deidentified"
  definition of Cal. Civ. Code 1798.140(m) together with a public commitment and technical measures (Q57
  follow-up). The bands, the floor and the monthly refresh are the technical measures.
- The written legitimate-interests balancing test, on file (ruling 37, §17). The Privacy Policy states the basis.

## 11. Retention and deletion (ruling 56, Q59)

### 11.1 The reader's own deletion

- Deleting an item or group deletes the rows at once.
- Deleting the whole list deletes every `stack_items` and `stack_groups` row for the account.
- Deleting the account deletes all stack rows and consent rows in the erasure batch (`docs/AUTH_AND_RLS.md`
  §8), explicitly, not only by cascade.
- A deleted list stops counting from the next monthly snapshot. A snapshot holds no account id, so nothing
  in it needs deleting.
- Deleted rows stay in D1 Time Travel for up to 30 days (`docs/DATABASE_SCHEMA.md` §15). The Privacy
  Policy already states that window for backups.

### 11.2 An employer's notice (Q59)

Once an employer gives notice, we have actual knowledge. Counsel said deletion must then be fast and
complete: the lists, the totals they fed, caches and backups.

1. Verify the employer's identity, as `docs/runbooks/listing-submissions.md` verifies a company.
2. Within 10 business days of verification (Chris, 2026-11-26), delete every list whose owner's sign-in email is at the
   employer's verified domain, or whose owner the employer names. The operator runs
   `pnpm --filter @aeci/api ops:stack-employer-delete` (`apps/api/scripts/stack-employer-delete.ts`,
   AECI-2220). It takes account ids or a domain, and prints account ids and counts only. It never
   displays list contents. Since AECI-2468 a domain run on a remote tier reads the sign-in project
   from the shell environment only and prints its host. It fails when the domain matches no sign-in
   account, and it refuses a free mailbox domain such as `gmail.com`.
3. Recompute the current period's snapshot for every product those lists held, at once, outside the monthly
   cycle. This is the one exception to the monthly rule, and it only ever lowers a band.
4. Purge any cache that holds a vendor performance response for those products.
5. Write one `audit_log` row per account, with no contents: `stack.employer_deleted`, in the same batch
   as that account's deletes. Steps 3 and 4 arrive with epic C (AECI-2210). Until then no total exists.
6. Reply to the employer that the lists are deleted and that backups age out within 30 days.

A Time Travel restore inside those 30 days would bring deleted lists back. After any restore, re-run every
whole-list, account and employer deletion recorded in `audit_log` after the restore point. Those rows carry
the account id, which is all a replay needs. Single-item edits carry no product id (§4.3), so they are lost
like any other write after the restore point. The restore also removes those audit rows, so the replay
list is read before the restore (`--replay-since`). A replay writes `stack.restore_replayed` per account.
An account erasure (`account.deleted`) replays through `ops:account-erase --reason restore-replay`, which
runs the app's own erasure batch (AECI-2463).
The step is `docs/runbooks/legal.md` "After a D1 Time Travel restore: re-run recorded deletions". The
restore procedures in `docs/environments.md` and `docs/CICD_PLAN.md` §6.2 point at it.

The operator steps are `docs/runbooks/legal.md` "Employer asks us to delete its staff's software
lists".

## 12. Legal text gates (Q60)

No step switches on until its text is live. Each step's PR states its verdict
(`docs/LEGAL_IMPACT_REVIEW.md`).

| Step | Text that must be live first | Expected verdict |
|---|---|---|
| A | Privacy Policy: the stack and its groups under "What we collect"; filtering on contract; the vendor total on legitimate interests; leaving the totals on the account page, worded to name no kind of control (ruling 98, AECI-2500); the two local-storage keys of §6 under "Cookies and similar technologies", `aeci.myStack.saveIntent` and `aeci.myStack.noticeOpen` (AECI-2508, text owed by AECI-2512); only the reader sees it; our team looks at it only in three named cases, and we disclose it to others only where the law compels us (ruling 96, AECI-2473); kept while the account exists, deleted with it, out of backups within 30 days. Terms: the reader confirms they may share the information. `LEGAL_IMPACT_REVIEW.md` §3 gains a trigger row for personal lists and per-user filtering. The balancing test (§17) is on file. Written by AECI-2215 | `text` |
| C | Vendor Terms: the promise not to identify accounts. Privacy Policy: the public re-identification commitment and the bands. Balancing test on file. **Written by AECI-2520 (ruling 100):** the Vendor Terms promise ("Personal data") and the Privacy Policy commitment ("Saved software list"). The existing range sentence already says a total is a range, never below 5, never who. **Still open:** the bands above 49 (§10.3). If they stay ranges, no new text is needed. Anything else needs its own text | `text` |
| D | Privacy Policy: list emails, the consent record and its retention, the confirmation email, how to withdraw. **Written by AECI-2520 (ruling 100):** the "Emails about your list" bullet (the address we send to, the consent record and how long it is kept, "We may ask you to confirm by email before the first one", how to stop), the Consent basis, and the Retention bullet. **Still open:** the email schedule (§9.2, weekly, not in the text) and who gets a confirmation email (§9.1). The "may" covers either answer to §9.1. A published schedule needs its own text | `text` |

**Every sentence is conditional (ruling 94, 2026-12-09).** The text reads "If you save a list of the
software your firm uses…", so it is true on any day, built or not, switched on or off. A step's text can
then land in the first version without holding up the first effective date, which ruling 74 shares across
all six documents. The vendor total is worded as something we "may" do, because it does not exist until
step C.

The "Download my stack" line on `/docs/account/your-data` is a help page, not legal text. It ships with
AECI-2464 (A7), the issue that switches My stack on in demo and production. The download button itself
shipped in AECI-2218 (A4) behind the off switch, with no help text (corrected by AECI-2468).

Text added before the first effective date is part of the first version and owes no 30-day notice (Q60).
Text added after it is a material change and needs the notice and the `legal-account-change` email.

## 13. Browse behaviour (step A)

- **Filter.** "Works with my stack" shows only products that integrate with at least one product in the
  stack, or in the ticked groups. It changes which products appear, never their order. The one thing
  that orders by the stack is the reader's own "Most matches with my stack" sort (ruling 14).
- **Match count.** Each row shows how many stack products it integrates with and names them, each with its
  integration's verification state, so a reader can check the number (plan finding 5.2).
- **Who sees the filter.** Only a signed-in reader with at least one saved product. A signed-out reader, or
  a reader with an empty stack, sees no filter and no match count (Chris, 2026-11-26). This is a ruled
  exception to `DESIGN.md` "The Same-Behavior Rule", which says a page that differs goes to Chris. It
  keeps the help page sentence "Browsing the directory needs no account" true.
- **The empty-stack prompt (ruling 9, amends ruling 4).** A signed-in reader whose stack is empty sees one
  line on the browse pages: "Save the software you use to see what works with it." It links to
  `/account/stack`. On a wide screen it sits in the filter panel where the filter would be. On a phone it
  sits above the product list, not inside the filter drawer (mock-up 5d). The filter itself stays hidden,
  and a signed-out reader sees neither. Like the filter, it appears only after hydration.
- **What counts as a match.** A live edge with the product at one end and a listed stack product at the
  other: an `integrations` row or a connector-evidenced pair, either way round (§2, "Every integration
  counts toward a match"). A retired or vetoed edge, or one with a hidden endpoint, never counts
  (`apps/api/src/lib/live-integration.ts`). A product that only powers an edge as its connector is not an
  endpoint of it. A saved product that is no longer listed matches nothing (§3).
- **Two endpoints compute it (AECI-2217).** Both are reads behind `requireAuth()` and the switch, never
  rate-limited, and `Cache-Control: private, no-store`. The cached HTML never changes. The browse pages load
  one page at a time from `GET /api/products`, and Algolia records hold no partner ids, so the filter cannot
  run in the browser alone (§4.5 keeps the stack out of Algolia).
  - `GET /api/account/stack/matches?product_ids=` takes up to 100 product ids from the loaded page. For
    each, it names the stack products it integrates with, each with its agreement state from
    `computeAgreement`. It takes no group. The page scopes the count to the ticked groups from its own
    read.
  - `GET /api/account/stack/products` takes the same params and returns the same shape as
    `GET /api/products`, with the same paging, sort and facet filters, through the same query builder. It
    keeps only the products that match the stack. `group_ids` (1 to 20 of the reader's group ids,
    comma-separated) narrows it to those groups. `group_match=any`, the default, keeps a product that
    works with any of them. `group_match=all` keeps one that works with at least one product in each
    ticked group that holds a listed product. A ticked group with no listed product is left out of
    "all", so one empty group never empties the list. An id that is not the caller's answers
    `404 NOT_FOUND` with `field: 'group_ids'`, the same as an id that does not exist (AECI-2564).
  - `stack_sort=matches` on the same read orders by the number of distinct stack products in scope each
    product works with, highest first, then by name (`textAsc`), then `id ASC`. It replaces `sort`. The
    count runs once per page as two CTEs (common table expressions, named subqueries) over the live
    edges, not per row (ruling 14).
  - A third read, `GET /api/account/stack/products/facets` (AECI-2219), gives the sidebar's counts
    while the filter is on. It runs the public facets builder with the same stack clause, so each
    count is what the filtered list shows under that term. It takes `group_ids` and `group_match`, not
    `stack_sort`.
  - None of the responses carries a group label. `API_CONTRACTS.md` §6.8a has the shapes.
- **Rulings (Chris, 2026-11-26).** The filter's on/off state is not in the page URL. `/search` is out of
  v1: the filter runs on the browse pages only.
- **How the pages show it (AECI-2219).** `/products` and the four taxonomy term pages.
  - "Works with my stack" is the first group of the filter panel, a checkbox drawn like the other
    filter rows. When the reader has groups that hold a listed product, "Match against" lists them as
    checkboxes, by the reader's own label, under the hint "Leave all unticked to match your whole
    stack." Nothing ticked is the whole stack. One ticked is that group. With two or more ticked, two
    radios appear: "Works with any of these" (the default) and "Works with all of these". They
    disappear, and the choice goes back to "any", when fewer than two are ticked. There is no
    "Ungrouped" box and no "My whole stack" box: the hint carries the whole-stack case. The choice
    also scopes the match count (AECI-2564, ruling 14).
  - A ticked group always means the filter is on (AECI-2681). Ticking a group turns "Works with my
    stack" on. Turning the filter off, from its checkbox, the phone chip, "Show all products" or "Clear
    filters", unticks every group and drops "all" and the stack sort. Unticking the last group leaves
    the filter on for the whole stack.
  - While the filter is on, the sort menu gains "Most matches with my stack" (ruling 14). It is in
    memory only, like the filter. It is never in the URL, and `?sort=stack_matches` in a URL is
    ignored. A reload clears it. Turning the filter off drops it, and the list goes back to the
    URL's sort. Choosing any other sort drops it too. Featured cards hide under it. It is not offered
    while the filter is off, to a signed-out reader, or in the server HTML.
  - With the filter on, the list reads `GET /api/account/stack/products` through the same paged
    list as `GET /api/products`, with the same paging, sort and filters. The sidebar counts read
    the facets twin. "Clear filters" turns the filter off with the rest.
  - The on/off state, the ticked groups, "any" or "all" and the stack sort live in the browser tab's
    memory (`StackBrowseFilter`). They
    follow the reader between the browse pages and survive Back. A reload starts with the filter
    off. They are never in the URL, storage, a cookie or a server render.
  - Each row shows "Works with N products in your stack", "in this group" with one group ticked, or
    "in these groups" with several. It shows with the filter on or off, and reads "in your stack" while
    the filter is off, because no group is ticked then (AECI-2681). It names each matched product with `aec-agreement-badge`. A match with no flow to agree
    on (`agreement: null`) shows "Listed by AEC Integrations". A row with no match shows nothing.
  - Everything appears after hydration. The server HTML and the edge cache are the same for every
    reader (`CACHE_STRATEGY.md` §6.1).
  - This is a second ruled difference from `DESIGN.md` "The Same-Behavior Rule": the other filters
    live in the URL and this one does not. Ruling 7 in §15 sets it. One result is that a shared or
    bookmarked link never carries anything from a reader's stack.
- **The rebuild (mock-ups 5a to 5e, signed off 2026-12-10, AECI-2476).** Copy and markup on the same
  data. No new request, and nothing moves into the server render.
  - A count line above the list while the filter is on: "42 products work with your stack", or
    "1 product works with your stack". With a group chosen it names the group: "12 products work
    with Field tools". With several ticked it names them: "with Field tools or Office" under "any",
    "with both Field tools and Office" under "all", and for three or more "with all of A, B, and C".
    Past three it names the first three and "1 more group" or "N more groups". The number is the
    total the filtered list already returns. It is a polite live
    region, so a change is announced once the list answers. It stays empty until the filtered list
    first answers, so the public total never shows under it. It hides at zero (AECI-2509).
  - Two zero-results messages. With only the stack filter on: "No listed product has a recorded
    integration with your stack yet." and "Show all products", which turns the filter off. On a
    taxonomy term page the term narrows the list too, so that sentence names it: "No listed product
    in BIM Authoring has a recorded integration with your stack yet." With other filters on too:
    "Nothing that works with your stack matches these filters." and "Clear the other filters", which
    clears every filter in the URL but the page's own term and keeps the stack filter. Sort and view
    are kept. Each button moves focus to the filter's checkbox, or on a phone to the "Filters" button.
    With a group chosen, each message names the group as the count line does: "No listed product has
    a recorded integration with Field tools yet." (AECI-2476). Several ticked groups are named the same
    way as on the count line. When "all" empties the list, the stack-only message also offers "Match
    any of these groups", which switches to "any" and moves focus to its radio (AECI-2564).
  - A ticked group deleted in another tab answers `404`. The page reads the stack again, the group
    drops out of the ticked set, and the list reads again with what is left (AECI-2564).
  - A change to the products in scope while the filter is on, on any page, reads the filtered list,
    its total and the sidebar counts again. That holds on a Back to the browse page too: a list kept
    for Back from before the change is never shown after it. A move between groups that leaves the
    whole stack the same reads nothing again (AECI-2476).
  - Compact match names. A row names one product, two joined by "and", or two then "and 3 more",
    which expands the full list in place with each match's verification label, then "Show fewer". A
    row with one or two matches has a "Details" button that expands the same way. The verification
    labels show only once expanded. Opening moves focus to the list. Closing moves it back to the
    button. The open state is the row's own, in memory, and sends nothing to analytics.
  - An "In your stack" mark, with a check, on a card or table row of a listed product the reader
    saved, with the filter on or off. On a card it sits under the vendor line. In a table row it
    sits under the name.
  - The empty-stack prompt (ruling 9) sits under a "My stack" heading at the top of the filter
    panel from the `md` breakpoint up, and above the list below it. It never shows while the tier's
    switch is off.
  - On a phone, a "Works with my stack" chip above the list while the filter is on. Its close button
    turns the filter off and moves focus to the "Filters" button (mock-up 5e). The chip does not name
    the ticked groups. The count line above the list already does.
  - The ordering rule does not change: the filter, the marks and the counts never move a product.
    The reader's own "Most matches with my stack" sort is the one exception, and only for that reader
    (ruling 14).
- **Most matches is a reader's sort, not a ranking change (ruling 14).** It orders one signed-in
  reader's filtered list by their own saved products. Nobody else sees it. It is not in the cached
  HTML, Algolia, or any public list. It reads nothing a vendor can pay for, so "No pay-for-placement"
  holds. It lives in `apps/api/src/lib/my-stack-matches.ts`, outside the ranking firewall's modules.
- **D1 read cost (AECI-2564).** Measured `rows_read` on a local D1 sized like production (527 products,
  2,233 integrations, 1,560 evidenced pairs). The whole-stack list is unchanged. The new reads:

  | Read | 40 items, 5 groups | 200 items, 20 groups |
  |---|---|---|
  | List, whole stack (unchanged) | 7,705 | 34,705 |
  | List, one group (unchanged) | 1,776 | 3,617 |
  | List, two groups, any | 3,076 | 5,541 |
  | List, two groups, all | 2,937 | 6,472 |
  | List, every group, all | 5,883 | 18,880 |
  | Most matches, whole stack | 7,724 | 35,231 |
  | Most matches, two groups, all | 4,219 | 8,886 |
  | Facets, two groups, all | 8,384 | 18,691 |

  The most-matches page costs about what the plain list costs. Some statements on a dense stack were
  already above the 5,000-row budget of AECI-2475 before this change.

## 14. Issue map

Each step is its own epic in the Insights project. Build issues are filed as sub-issues of the epic when
the step is broken down.

| Step | Epic |
|---|---|
| A | AECI-2209 |
| C | AECI-2210 |
| D | AECI-2211. AECI-2032 (the Canada box rules) relates to it |

## 15. Rulings and open questions

Chris ruled on 2026-11-26:

| # | Question | Ruling |
|---|---|---|
| 1 | Who gets the confirmation email before the first send | Not decided. Blocks step D (§9.1) |
| 2 | Email cadence | A weekly digest (§9.2) |
| 3 | Bands above 49 | Not decided. Blocks step C (§10.3) |
| 4 | How a signed-out reader sees the filter | Hidden (§13) |
| 5 | Project and structure | Each step is its own epic, in Insights (§14) |
| 6 | Deadline to delete lists after an employer's verified notice | 10 business days (§11.2) |
| 7 | Is the filter's on/off state in the page URL | No (§13) |
| 8 | Does the filter run on `/search` in v1 | No. The browse pages only (§13) |

Chris ruled on 2026-12-10, when he signed off the UI mock-ups (`docs/design/mockups/my-stack-2026-12/`):

| # | Question | Ruling |
|---|---|---|
| 9 | Does a signed-in reader with an empty stack see anything on the browse pages | One prompt line, "Save the software you use to see what works with it.", linking to the stack page. On a phone it sits above the list, not in the filter drawer. The filter stays hidden. This amends ruling 4 for signed-in readers only (§13) |
| 10 | How does a reader leave the vendor totals | A sentence and a button, not a switch: "Leave me out" and "Count me in". The same control in the notice, on `/account` and on the stack page (§6) |
| 11 | Which first-save notice | Option B: two sentences, the totals control, "Privacy details" and "Got it". It stays until closed (§6) |
| 12 | Does a signed-out reader see "Add to my stack" | Yes. It opens the sign-in dialog, and the product is saved on return (§6) |
| 13 | Two groups with the same label | Refused, ignoring case, by the page and the API (§6, `409 STACK_GROUP_DUPLICATE`) |

Chris ruled on 2026-12-16, after his first staging test (AECI-2564):

| # | Question | Ruling |
|---|---|---|
| 14 | Can a reader match several groups, and order by the stack | Yes. "Match against" becomes checkboxes, with "any" (the default) or "all" once two are ticked. While the filter is on, the sort gains "Most matches with my stack", ordered on the server, ties by name then id. It is in memory only, never in the URL, and gone after a reload. It is a reader's own sort, not a ranking change (§13) |

Step A has no open question.

## 16. Tests each step owes

- **A:** an API test that no stack route accepts a profile id from the request; an audit-row test that no
  product id or label is written; a PostHog payload test with no label; an erasure test that every stack
  row goes; a component spec that the notice names the vendor total and links the policy.
- **C:** a snapshot test for the floor, the bands, each exclusion and the one-count-per-account rule; a
  test that no exact count is stored or returned; a test that the employer recompute only lowers a band.
- **D:** a component spec that the box is unticked and that the postal address, the contact email and the
  Privacy Policy link render beside it (AECI-2032); a test that the stored text matches the rendered text
  and the hash; a test that nothing sends before `confirmed_at`; a test that an unsubscribe link still works
  60 days after its send.

## 17. Legitimate-interests balancing test: the vendor total (ruling 37, Q55)

Written 2026-12-09 (AECI-2215), as counsel advised at Q55. It covers use 3 of §6, the monthly total a
vendor sees for its own products (§10). The reader's own filtering rests on contract and needs no test.
Review it when step C is built and whenever §10 changes.

**1. Purpose.** Show a vendor on a paid plan how many readers say their firm uses each of its products. It
tells the vendor whether its product is in use among the directory's readers. It is part of what the
Insights plan sells (`docs/STAGE_2_PAID_TIERS_SPEC.md` §3). Readers benefit indirectly: the directory is
funded without selling placement or advertising.

**2. Necessity.** The total is the least data that serves the purpose.

- It is a range, never an exact number (§10.3).
- It is never shown below 5 accounts.
- It is computed once a month, so a vendor cannot watch it move after one save (ruling 32).
- It counts accounts per product only. It names no account, firm, group label or co-used product.
- Only the band is stored. The exact count exists only in the job's memory (§10.2).

There is no less intrusive way to give a usage figure.

**3. Balance.**

| Factor | Assessment |
|---|---|
| What the data is | Which catalog products a reader says their firm uses. Commercial, not sensitive under any state law or GDPR Art. 9 (Q55). |
| Reasonable expectation | The reader is told at first save, before any total exists, that the total is made (§6, ruling 57). The Privacy Policy says so too. |
| Effect on the reader | Small. The total names nobody. The one effect is the inference in the next row: a vendor that already suspects one firm uses its product may read a band change as a sign that the firm listed it. |
| Re-identification risk | Low, not zero. The total never names an account. It can still leak membership at a band boundary. If a band moves from "5 to 9" to "10 to 24", a vendor that knows one firm joined that month can infer the firm's staff listed the product. The same holds for a drop below 5. The employer recompute (§11.2) adds one more signal: a band that falls between monthly totals tells the vendor that some lists were deleted on notice. What limits it: only bands are shown, never the exact count; the floor of 5 hides small counts; the monthly refresh pools every save, deletion and switch of the month into one change, so a single reader's action rarely stands alone; the recompute can only lower a band. Before any vendor sees a band, the Vendor Terms forbid trying to identify the accounts behind it, and the Privacy Policy commits us publicly not to (§10.4, Q57). The inference needs outside knowledge of one firm, and it reveals only that someone there listed the product, which counsel called commercial, not sensitive (Q55). |
| Who is left out | Accounts with a vendor role or seat, banned accounts, and readers who use the switch (§10.2). |
| Control | The account-page switch leaves a list out from the next monthly total, without leaving the feature (ruling 37). Deleting the list or the account has the same effect. |
| Security | Only the reader sees the list. No operator surface displays it. Our team looks at it in the database only when the reader asks for help with it, to fix a fault or protect the service, or where the law requires it, and each use is recorded (§4 rules 8 and 9). Labels never leave the account (§5). |
| Children | The service is for people 18 and over (Terms of Service). |

**4. Outcome.** Our interest in the total does not override the reader's interests or rights, given the
safeguards above. The band-boundary inference is the residual risk. It is accepted, because it needs outside
knowledge, reveals only a commercial fact, and the reader can leave the totals with the switch. Legitimate interests (GDPR Art. 6(1)(f)) is the basis for the vendor total. The test
holds only while every safeguard in step 3 is built. A change to the floor, the bands, the refresh or the
switch reopens it.

