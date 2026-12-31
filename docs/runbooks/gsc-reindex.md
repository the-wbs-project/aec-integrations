# GSC Re-index Queue Playbook

Runbook for draining the Google re-crawl queue against Google Search Console (GSC). It has two parts:

1. **Step 0, the automated inspection.** A daily cron (`gsc-inspect`, 13:00 UTC, AECI-1236) asks the Search Console URL Inspection API about every queued URL. It removes the rows Google has already re-crawled since the page last changed, and tags the rest with what Google said. `scripts/gsc-reindex-triage.mjs` is the manual fallback when the cron did not run.
2. **The manual loop.** Google accepts no re-index request by API, so every row left is requested by hand via URL Inspection.

The queue side of the loop runs through the admin MCP tools (AECI-2585): `reindex_status`, then `reindex_next`, then the Search Console steps, then `reindex_mark_done`, and `reindex_record_quota_stop` at a quota stop. The `/admin/reindex` page is the fallback when the tools are not connected ("Fallback: the admin page" below). No tool requests indexing. That step stays in the browser.

Tag this file into a prompt (e.g. "follow @docs/runbooks/gsc-reindex.md") and go — no further instructions needed.

## Pages and tools involved

- Admin MCP server `aeci-admin`: `https://www.aecintegrations.com/api/mcp/admin` (ADR 0064, `docs/API_CONTRACTS.md` §6.16a).
- Google Search Console: `https://search.google.com/search-console?resource_id=sc-domain%3Aaecintegrations.com`
- Admin queue, fallback only: `https://www.aecintegrations.com/admin/reindex`

| Tool | What it does |
|---|---|
| `reindex_status` | Queue size per tier, the last `gsc-inspect` run, manual requests in the last 24 hours, the last quota stop |
| `reindex_next` | The top row (or up to 20), in the admin page's order, with the absolute `url` to paste into GSC and its `id` |
| `reindex_mark_done` | Clears one row by `id` with `outcome` `requested` or `not_requested` and an optional `note`. Returns `cleared` or `already_cleared`, and the `next` row |
| `reindex_record_quota_stop` | Records a "Quota Exceeded" stop: the refused `url`, the time, and how many were accepted this run |
| `reindex_submissions` | The submission history, with the admin page's filters |

## Setup

1. Connect the `aeci-admin` MCP server, as `docs/runbooks/claim-offers.md` "Connect once a day" describes. In Claude Code, run the command below. Sign in as an admin and approve. Access lasts 24 hours.

```bash
claude mcp add --transport http aeci-admin https://www.aecintegrations.com/api/mcp/admin
```

2. Open GSC (resource `sc-domain:aecintegrations.com`) in a browser tab.
3. Confirm GSC is already signed into the account with access to this property (it should be — no login step needed in practice).
4. **Browser-agent runs (claude-in-chrome): the agent's tab group must sit in its own Chrome window**, not share a window with the operator's other tabs. When the group shares a window, the window loses the foreground within 3–30 minutes: the tab reports `document.visibilityState === 'hidden'`, screenshots time out, and clicks and typing are silently dropped. Moving the group to its own window fixed this for a full run (2026-09-28).

## Step 0 — check that today's inspection ran, and the quota

Call `reindex_status` before starting the loop.

- `last_inspect_run.started_at` should be today, after 13:00 UTC. `cleared` is how many rows the run removed. `halted: "quota"` means Google's inspection quota stopped it early.
- `manual_requests_24h` is how many requests were recorded in the last 24 hours, and when the oldest was. Search Console's quotas behave like a rolling 24-hour window, so wait until the oldest is 24 hours old if the count is high.
- `last_quota_stop` is the last "Quota Exceeded". Wait a full 24 hours after it before a new run ("Reliability notes").

If the run happened, go straight to the loop. If it did not, run the triage script below, then the loop.

**What the inspection removes.** A row is removed only when Google reports the page indexed AND its last crawl is after the page's last change (`last_changed_at`). A page Google could not fetch (404 and the like) is tagged, never removed. Removed rows are listed in one `reindex.auto_cleared` audit row per batch.

### The triage script (fallback)

`scripts/gsc-reindex-triage.mjs` applies the same rule as the cron. It clears through `DELETE /api/admin/reindex/:id`, the same call as the **Done** button, so each clear writes an `audit_log` row attributed to the admin whose session is supplied. Never clear rows with a direct D1 delete instead. Before migration 0064 is in production it clears nothing, because it cannot tell which change Google saw.

**What it needs.**

- The GSC service-account key in the `GSC_SA_KEY_JSON` environment variable, as the JSON text of the key file. Set it in `~/.zshrc` so every shell has it. Failing that, the script reads the file at `GSC_SA_KEY`, default `~/.config/aeci/gsc-sa.json`. The account needs read access to the `sc-domain:aecintegrations.com` property. The script uses the read-only scope.
- An admin session, as either `AECI_ADMIN_TOKEN` (the Supabase access token) or `AECI_ADMIN_COOKIE` (the `Cookie` request header). To get the cookie: open `https://www.aecintegrations.com/admin/reindex` signed in, open DevTools → Network, select any `/api/admin/...` request, and copy its `Cookie` request header. It expires about an hour after sign-in, so copy it just before the run.

**One authorized exception (2026-10-08).** Migration 0064 stamped `last_changed_at` = 2026-10-05 07:30 UTC on every row then queued, not the page's real last change. So rows Google had already re-crawled read "crawled before the change". With the operator's written authorization, 411 such rows were cleared by one direct SQL run. The run wrote a single `reindex.bulk_cleared` audit row listing every cleared row and the rule used. The rule: Google reports the page indexed and last crawled it at least an hour after its real last change, taken from `audit_log`. This was a one-off. It is not a pattern to repeat. The 919 rows left still carry the placeholder date.

**Dry run without a session.** `--from-d1` reads the worklist from production D1 with a read-only `SELECT` through wrangler, so a dry run needs no admin session. It uses your wrangler OAuth login on The WBS Project account, and drops `CLOUDFLARE_API_TOKEN` for that call because the token in Conductor's environment reaches only the old account. `--apply` still needs the admin session, because rows are only ever cleared through the audited Done call. It reads `aeci-app-production-us`, the live production database in ENAM. It runs wrangler from the OS temp dir, so the name is looked up on the account. There the old name `aeci-app-production` is the retired APAC copy. `AECI_D1_DATABASE` overrides the name. Before it reads the queue, the script checks that the database wrote a `job_runs` row in the last 48 hours. If not, it stops with "is not the live production database" rather than report an empty queue (AECI-1941).

```bash
node scripts/gsc-reindex-triage.mjs --from-d1
```

**How to run it.** Run a dry run first. It prints one line per row and writes a JSON report to `.context/gsc-triage/`. Nothing is cleared.

```bash
AECI_ADMIN_COOKIE='paste the Cookie header here' node scripts/gsc-reindex-triage.mjs
```

If the summary looks right, run it again with `--apply` to clear the done rows.

```bash
AECI_ADMIN_COOKIE='paste the Cookie header here' node scripts/gsc-reindex-triage.mjs --apply
```

**Saved results.** The script saves each inspection in `.context/gsc-triage/state.json`, keyed by row id, and does not re-inspect a row checked within the last 72 hours, or whose page changed since. A done row is cleared from its saved result. So the `--apply` run after a dry run inspects nothing again, and several runs a day stay inside the inspection quota. A URL queued again gets a new row id and is always inspected fresh.

Other flags: `--limit N` inspects only the first N rows, `--priority N` only one tier, `--recheck-hours N` changes the 72-hour window, `--fresh` ignores saved results, `--out PATH` moves the report.

**When it stops.**

- **"is not the live production database"** (`--from-d1` only): the name reached a database with no `job_runs` row in 48 hours, such as the retired APAC copy. Unset `AECI_D1_DATABASE`, or set it to `aeci-app-production-us`, and re-run. Nothing was read or cleared.
- **Admin API 401 or 403**: the session expired or is not an admin. Copy a fresh `Cookie` header and re-run. Re-running is safe: a row already cleared answers 404 and counts as cleared.
- **"usually a Cloudflare challenge"**: the zone's bot protection blocked the script. Run the manual loop without step 0 and report it.
- **Search Console 401 or 403**: the service account lost access to the property. Nothing was cleared. Run the manual loop without step 0 and report it.
- **"quota is spent for today"**: Search Console still answered 429 after two waits. Rows already decided are still cleared with `--apply`. Rows not reached stay queued for the manual loop.

Record the script's summary (`inspected`, `done`, `cleared`, `request`, `error`) in the run report. Then start the loop on what is left. The URL Inspection API's own quota (2,000 calls a day per property, 600 a minute) is separate from the Request Indexing quota, so step 0 does not eat into the requests. The cron spends up to 1,500 of those calls a day, so run the script only on a day the cron did not run, or with `--limit`. Both run four inspections at a time.

## Home page and site name

Google decides the site name shown above every result (today `aecintegrations.com`, the fallback) from the home page only. After a deploy that changes the home `WebSite` JSON-LD, `og:site_name` or the home `<title>` (`docs/STAGE_1_SPEC.md` §20.3), the home page is the run's priority.

1. Inspect `https://www.aecintegrations.com/` first. Inspection is free; only requests count against the quota. Note the "Last crawl" date.
2. If that crawl is before the deploy, request indexing for the home page **as the first click of a fresh quota window**, before row 1 of the queue. If the previous run hit "Quota exceeded", wait the full 24 hours first (see Reliability notes), or the home request is the one that fails.
3. The home page is not in the admin queue, so there is no Done to click. Record the request in the run report.
4. Check the result one week and three weeks after the request: search Google for `site:aecintegrations.com` and read the name above the results. Record what it shows in the run report.

The site-name change of 2026-10-15 is the first use of this. Before it shipped, the home page was last crawled on 2026-10-13 with `WebSite.name` already present, so a recrawl alone had not been enough. The home request was made on 2026-10-16 as the first click of that day's window. Check the shown name about 2026-10-23 and again about 2026-11-06.

## Loop — one row at a time

The queue is sorted for this loop: inside each priority, rows Google says need a request come first, and among those, pages Google has never crawled ("Not known to Google", "Discovered, not indexed") come before indexed pages with a stale crawl. Working top-down spends the request quota where it gains most. `reindex_next` returns rows in exactly that order.

Each row's `inspect_reason` and `coverage_state` are what the last inspection found. Every row whose `inspect_reason` is not `page_fetch_failed` needs a request, so go straight to step 6 for it after confirming the URL in Search Console. A null `inspect_reason` means the row is new or its page changed since the last inspection: request it.

1. Call `reindex_next`. Note the row's `id` and `url`. The `url` is absolute and paste-ready.
2. Switch to the GSC tab. If a dialog from the previous row is still on screen, dismiss it first (see step 6). Click the search bar at the top, select all (Cmd+A), type the full URL, press Enter.
3. Wait **~15–18s** for the "URL Inspection" result to load. It is rarely ready in 3–4s, and a click made while "Retrieving data from Google Index" is still showing does nothing. Confirm the URL printed at the top of the result matches the row before deciding.
4. If the "Page indexing" panel is collapsed, click it to expand and reveal "Last crawl".
5. Decide based on status.
   - **`inspect_reason` is `page_fetch_failed`** → open **View live test** first. If the live page is a 404, the page was removed. Mark the row done with `not_requested` and a note, and list it in the report. If the live page loads, request indexing (step 6).
   - **"URL is on Google" with a recent last crawl** → only possible on a row the inspection has not seen. Request it anyway, because nothing shows when the page last changed. Go to step 6.
   - **Anything else** (crawled before the change, not on Google, discovered but not indexed) → reindex needed. Go to step 6.
6. Click **REQUEST INDEXING** (or **REQUEST AGAIN** if already requested once this session).
   - "Testing if live URL can be indexed" takes **20–60s**, not 8s. Do not click anywhere while it is showing: a click on the backdrop cancels the test.
   - The "Indexing requested" dialog then fades in slowly. Once it is fully visible, dismiss it by clicking an empty area of the page backdrop (bottom-right corner). **Escape does not close it.** Avoid clicking where the dialog *was* after it has gone, because the "Referring page" links sit underneath.
   - Success is confirmed by the inline "✓ Indexing requested" label beside **REQUEST AGAIN**. That label persists after the dialog closes, so use it rather than the dialog.
   - If instead you see **"Quota Exceeded"**, stop the whole run. Call `reindex_record_quota_stop` with the refused `url`, the time, and how many requests were accepted this run. Do **not** mark that row done: it stays queued, so the next run starts there. A quota error on a *second* click does not undo the first; if the inline "Indexing requested" label is showing, the row was requested and can be marked done.
   - If instead you see **"Indexing request rejected"**, click **View live test**. If the live page returns **Not found (404)**, the page was removed and a request cannot help. Mark the row done with `not_requested` and a note such as "404", and list it in the report. This is expected for vendors or products that were retracted (e.g. `/vendors/nemetschek-group`, 2026-09-25). Any other rejection reason: leave the row, and report it. On 2026-10-15 `/products/box/integrations/microsoft-sharepoint` was rejected because the live page carries a `noindex` tag. Such a row stays at the top of the queue, so call `reindex_next` with a `limit` above 1 and work the next row for the rest of the run.
7. Call `reindex_mark_done` with the row's `id`:
   - `outcome: "requested"` when the inline "✓ Indexing requested" label showed. Only this outcome writes a `recrawl_submissions` row.
   - `outcome: "not_requested"` for a removed page (live test 404) or another clear without a request. Add a short `note` saying why, e.g. "404 noindex".
   - `status: "already_cleared"` is not an error. The daily inspection can remove a row mid-run.
   - The response's `next` is the next row. Use it as step 1 of the next row instead of calling `reindex_next` again. `next: null` means the queue is empty.
8. Return to step 2 with the next row.

A tool error comes back with a code. `RATE_LIMITED` means more than 30 writes in 60 seconds: wait a minute and repeat the call. A `401` or `403` from the server means the 24-hour access ended or the account is no longer an admin: reconnect (Setup step 1).

## Browser-agent mechanics (claude-in-chrome)

These apply when an agent drives the GSC tab. The items marked **(fallback)** apply only when the admin page stands in for the tools.

- **Activate a tab before clicking in it.** Taking a screenshot of a tab brings it to the front. Wait ~1s after that before clicking; a click sent immediately after switching tabs is dropped.
- **Click by screen coordinates. (fallback)** Clicking Done through a `find`/`read_page` element reference did nothing, and clicking it via page JavaScript is blocked by the agent's permission layer. Reading the page with JavaScript is fine and is the reliable way to get the top row's URL and GSC's status text.
- **Re-measure coordinates whenever the window size changes.** The screenshot frame changed several times mid-run (1244×952, 1380×868, 1438×840, 1450×840, 1310×924), and the two tabs can report different frames at the same moment. Take a screenshot of each tab at the start of a run and after any size change. On 2026-10-17 the window also narrowed to 1016 CSS px, which pushed the admin Done column off-screen; stop and restore the width rather than scrolling sideways. The frame can also flip to 1:1 CSS pixels for a single screenshot (1256×734); a click then fails as "outside the coordinate frame", which is safe, so re-screenshot and repeat it.
- **Screenshot coordinates are not CSS pixels.** On 2026-10-12 the screenshot frame was 1309×924 while the page's `innerWidth` was 1535. To find a button, read its `getBoundingClientRect()` with JavaScript and multiply by `frame width / innerWidth`. The admin tab's viewport switched between 1535×1084 and 1535×1140 several times in that run, which moves the Done and dialog buttons. Check `innerWidth` and `innerHeight` before every click and stop the batch if they changed.
- **Prefer JavaScript `.click()` over coordinate clicks.** On 2026-10-21 the GSC tab reported a 1400×846 frame while a coordinate click still landed 1:1 in CSS pixels, so neither scaling rule could be trusted. Clicking the button element with JavaScript, after checking its text and the row's URL, works for Request indexing, Dismiss, Done and the confirm dialog. Type the URL only after `focus()` on `input[aria-label^="Inspect any URL"]` succeeds. A background tab also paints only when it is screenshotted, so read dialog state from the DOM, not from the image.
- **Read the next row from the queue table only. (fallback)** The page has two tables. When the loaded queue page empties, the first `tbody tr` on the page is the Submission history's newest row. On 2026-10-21 that sent one already-requested URL to GSC a second time.
- **The Done dialog's confirm button moves. (fallback)** "Requested indexing in Search Console" sat at 553 px on one row and 545 px on the next, because the dialog height follows the URL length. Guard on a range, and click near its middle.
- **A reload moves the Done buttons. (fallback)** On 2026-10-15 the top row's Done sat at 435 px before a reload and 536–539 px after. Re-measure after every reload.
- **Guard every Done click. (fallback)** Once, after a Done, the queue page scrolled itself 211 px down, and the next Done click at the usual spot opened the dialog for the fourth row. Before clicking, check with JavaScript that the top row's URL is the one you requested and that its Done button sits where you will click. Reloading the page resets the scroll.
- **Tool time limits.** A single JavaScript call fails after 45 s, and a `browser_batch` reports "did not respond in time" after roughly 90 s. A batch that times out keeps running in the background. Re-read both tabs before acting, or you will repeat or skip a step. Keep each batch to one row's worth of steps. The split that fits is below.
- **Poll with JavaScript, not fixed waits.** Read `document.body.innerText` for the result: "URL was added to a priority crawl queue" (requested), "Quota Exceeded", or "Indexing request rejected". Match the quota text case-insensitively. The dialog title is "Quota Exceeded" with a capital E, so a check for "Quota exceeded" misses it. Make the call throw on anything else so the batch stops before Done.
- **Do not hold a JavaScript call open during the live test.** On 2026-10-16 a JavaScript loop that polled for 38 s while "Testing if live URL can be indexed" showed failed at the 45 s limit with "renderer may be frozen". Instead, alternate `wait` 8 s and a screenshot of the GSC tab three times, then read the page once with a call that returns at once. The screenshots also keep the test moving: the page reported `visibilityState === 'hidden'` for the whole run, yet each test finished in 20 to 40 s.
- **One batch per row fits.** On 2026-10-16 this batch stayed under the tool limit: wait for the previous row's result, dismiss, guarded Done, then inspect and request the next row. The next batch starts by waiting for that request's result.
- **The queue page loads 25 rows. (fallback)** When the rendered rows run out, reload the page to fetch the next 25.
- **Read the queue length from the Re-index entry's own badge in the Operations panel. (fallback)** The closed Operations badge leaves this queue out. The number can rise during a run as new rows are enqueued.

## Reliability notes

- **GSC hangs mid-inspection**: if a screenshot/action times out repeatedly waiting on the URL Inspection panel, don't keep retrying indefinitely — close and reopen the GSC tab (or navigate it back to the base GSC URL) and resume. If *both* tabs time out, the window is hidden rather than GSC being slow; see Setup step 4.
- **"Something went wrong. If the issue persists, try again in a few hours"**: GSC showed this once on an inspection (2026-10-12). Dismissing it and inspecting the same URL again worked at once. Stop only if it repeats.
- **Live test that never ends**: when both tabs report `document.visibilityState === 'hidden'`, Chrome throttles the page. On 2026-10-12, "Testing if live URL can be indexed" ran for more than 4 minutes and JavaScript timers ran slow. Stop and report, leaving that row queued. This is the Setup step 4 problem: the window needs to be in front.
- **Quota exceeded**: Google caps indexing requests for the property. When you hit it, stop the run. Retrying does not work until the quota resets. Two quotas stop runs, and their dialogs differ: "Quota Exceeded" on the Request indexing step is the indexing-request cap, and "You have exceeded your property's URL inspection quota" on the inspect step is the inspection quota. Neither is a fixed daily number. Both behave like a rolling 24-hour window, not a midnight reset, so **wait a full 24 hours after a quota error before the next run**. One "Quota Exceeded" followed by an accepted retry minutes later is not the cap. The dated observations behind this rule are in "Quota log" at the end of this file.

## Stopping / reporting

When you stop (quota exceeded, window hidden, told to stop, or queue empty), call `reindex_status` once more and report:
- Step 0: the `gsc-inspect` run from `reindex_status`, or the triage script's summary (rows inspected, cleared, left for requests, errors) if you ran it.
- How many rows were marked done this run.
- How many of those were actual **reindex requests** (`requested`) and how many were cleared without one.
- Any rows **rejected** by Google, with the live-test reason.
- The next row still in the queue, and any row that was requested but not yet marked done.
- How many rows remain in the queue (`queue.total`).
- On a quota stop: that `reindex_record_quota_stop` was called, with the count accepted.

## Fallback: the admin page

When the `aeci-admin` tools are not connected, work the queue side on `https://www.aecintegrations.com/admin/reindex` instead:

- Step 0: open `/admin/system`. The `gsc-inspect` row should show a run today. A run is several rows, one per chunk of 100 URLs. On `/admin/reindex`, the **Google says** column should be filled for most rows.
- Loop step 1: read the URL from the top row of the queue table.
- Loop step 7: click **Done** on that row. The dialog asks "Did you request indexing?" (AECI-1185). Choose **Requested indexing in Search Console** when the inline "✓ Indexing requested" label showed, or **Cleared without a request** for a removed page. **Cancel** leaves it queued. Check that the URL printed in the dialog matches the row before you answer.
  - If the row shows "Something went wrong. Please try again." after Done, reload the page and click Done again on the same row. It is a transient error.
  - If the reload shows a 404 page and a **Sign in** button, the admin session ended. Stop, have the operator sign in again, then mark the row done.
  - The table can take a few seconds to re-render. Before inspecting the next row, re-read the top row.
- A quota stop: add a dated line to "Quota log" below, since nothing records it otherwise.
- **Empty-looking queue table**: occasionally the page renders with zero rows while the count shows remaining items. Reload before concluding the queue is done.

## Quota log

Dated observations of the Search Console quotas, oldest first, to 2026-11-26. They support the
rule in "Reliability notes" above. Since AECI-2585 a quota stop is recorded with
`reindex_record_quota_stop`, as a `reindex.quota_stopped` audit row, and `reindex_status` reads the
last one back. Add a line here only for a run worked from the admin page fallback, or for a
finding the tool does not capture.

- Observed runs got 11, then 1, then 22, then about 33 accepted requests on consecutive days (2026-09-25 to 2026-09-28).
- On 2026-10-12, 49 requests were accepted before the 50th hit the cap.
- On 2026-10-15, 10 were accepted and 1 rejected before the 12th hit the cap.
- On 2026-10-16, 14 were accepted (the home page and 13 rows) before the 15th hit the cap.
- On 2026-10-17, 78 were accepted between 08:25 and 14:10 UTC before the 79th hit the cap; that run started 37 minutes after the previous day's quota error, and one request in between failed with "Oops! Something went wrong" and was accepted on the retry.
- On 2026-10-19, 42 hours after that error, 30 were accepted between 08:58 and 10:07 UTC before the 31st hit the cap.
- On 2026-10-21, 48 hours after that error, 59 were accepted before the 60th hit the cap at 09:27 UTC: two at 04:01 UTC from a separate session, then 57 between 07:22 and 09:26 UTC.
- On 2026-10-22, 18.5 hours after that error, 106 were accepted between 03:54 and 07:42 UTC. The run then stopped on a different dialog, "You have exceeded your property's URL inspection quota", which appeared on the inspect step before any Request indexing click. That is the inspection quota, not the indexing-request quota, so the indexing cap was not reached that day.
- On 2026-10-23 the inspection quota was still blocked at 03:12 UTC and worked again at 06:51 UTC, about 23 hours after it tripped. That run got 66 accepted between 06:53 and 08:46 UTC before the 67th hit the indexing cap. Two "something went wrong" errors that day, one on submit and one on inspect, each cleared on a single retry.
- On 2026-10-26, 65 hours after that error, only 11 were accepted between 02:01 and 02:17 UTC before the 12th hit the cap. A long rest did not buy a bigger allowance. A single retry at 07:35 UTC the same day, 5 hours later, still got Quota Exceeded.
- On 2026-10-27, 24.5 hours after that error, 11 were accepted again, between 02:43 and 02:59 UTC, before the 12th hit the cap. The cron had inspected only 7 URLs the day before, so cron load did not cause the low count.
- On 2026-10-28 a try at 00:40 UTC, 21.7 hours after that error, was still capped. A run at 06:17 UTC got 11 accepted before the 12th hit the cap, for the third day running.
- On 2026-10-29, 24.7 hours after that error, the cap lifted: 100 were accepted between 07:16 and 10:24 UTC. The run then stopped on the URL-inspection quota, not the indexing cap, as on 2026-10-22.
- On 2026-10-31, 39.5 hours after that stop, 33 were accepted between 01:55 and 02:53 UTC before the 34th got Quota Exceeded. A retry minutes later was accepted, and 23 more followed, for 56 by 09:33 UTC. That run ended on a browser disconnect, not a quota error, so one Quota Exceeded does not always mean the cap is reached.
- On 2026-11-02, 41.5 hours after that run ended, 100 were accepted between 03:07 and 09:08 UTC. The 95th got Quota Exceeded at about 08:28 UTC, and a retry minutes later was accepted. The run then stopped on the URL-inspection quota at about 09:08 UTC, the third such stop after 100 to 106 accepted requests (2026-10-22, 2026-10-29). The cron inspected 25 URLs normally about four hours later, so manual runs did not block it that day.
- On 2026-11-03 the inspection quota had cleared by 05:08 UTC, 20 hours after it tripped. 101 were accepted between 05:09 and 07:52 UTC before the same URL-inspection quota stop, a fourth stop at this level.
- On 2026-11-04, 22.8 hours after that stop, 11 were accepted between 06:40 and 07:20 UTC before the 12th got Quota Exceeded. A retry about 5 minutes later still got Quota Exceeded, so a retry does not always clear it.
- On 2026-11-05, 24.5 hours after that retry, 11 were accepted again before the 12th got Quota Exceeded. A retry minutes later also failed. Five of the last nine run days have now capped at exactly 11.
- On 2026-11-07, 11 were accepted between 02:50 and 03:43 UTC before the 12th got Quota Exceeded. That makes six of the last ten run days at exactly 11.
- On 2026-11-08, 29 hours after that error, the refused row was accepted on the first try. 8 were accepted between 08:57 and 10:15 UTC, and the run ended on a network outage, not a quota error.
- On 2026-11-09, 65 were accepted between 10:23 and 13:00 UTC. The 66th got "Oops! Something went wrong", and its single retry got Quota Exceeded. The gsc-inspect cron started at 13:00 UTC, a minute or two before that, and inspected 50 URLs. We do not know whether the timing is a coincidence.
- On 2026-11-10, 19 hours after that error, the run opened with a repeat of the refused row, which had already been marked Done at 00:29 UTC outside this run. Google accepted it, and 34 more were accepted between 08:05 and 08:49 UTC. The 36th stopped on the URL-inspection quota at the inspect step. The ledger shows exactly 100 manual requests since 09:00 UTC the day before, so the inspection quota counts across a rolling 24 hours rather than resetting at midnight. It has now stopped runs at about 100 to 106 inspections five times.
- On 2026-11-11, the day after a full 1,500-inspection cron run, 101 were accepted before the 102nd stopped on the URL-inspection quota. So a heavy cron day does not cap the next manual run at 11, and the cause of the 11-caps is still unknown.
- On 2026-11-13, 101 were accepted between 06:51 and 09:21 UTC before the 102nd stopped on the URL-inspection quota, a seventh stop at this level.
- On 2026-11-15, 101 were accepted from 03:37 UTC before the 102nd stopped on the same URL-inspection quota, an eighth stop. The admin session expired after the 9th, which showed as "Something went wrong" on Done, and the run resumed after a new sign-in.
- On 2026-11-16, about 29 hours after the last request on 11-15, Search Console was unreachable until about 13:30 UTC. Once it was back, 11 were accepted (`/vendors/salus` to `/vendors/ukg`) before the 12th, `/vendors/wrike`, got Quota Exceeded on the Request indexing step at about 13:44 UTC. This was an indexing-request cap, not the URL-inspection quota, and the day before had been a full 101.
- On 2026-11-17, about 22 hours after that error, the refused row (`/vendors/wrike`) was accepted on the first try. The next row, `/vendors/xero`, got Quota Exceeded at about 11:53 UTC, so that day allowed 1 request.
- On 2026-11-18, about 18.5 hours after that error, 11 were accepted between about 06:18 and 06:29 UTC (`/vendors/xero` to `/vendors/bigtime-software`) before the 12th, `/vendors/cherry-bekaert`, got Quota Exceeded. That is 11 again, the eighth capped day at that count.
- On 2026-11-19, about 25 hours after that error, 11 were accepted between about 07:43 and 07:53 UTC (the two `origin-arc` pages, then `/vendors/cherry-bekaert` to `/vendors/floqast`) before the 12th, `/vendors/graphisoft`, got Quota Exceeded. That is the ninth capped day at 11.
- On 2026-11-20, 10 were accepted (three `archiboost` product pages and `/products/shackleton`, then `/vendors/archiboost-ai` and five `archiboost` pair pages) with no quota error. The run first stalled for over 90 seconds on "Retrieving data from Google Index" twice, then ended on a browser-extension disconnect mid-row on `/vendors/graphisoft`.
- On 2026-11-21 the run resumed at about 00:57 UTC. A fresh page cannot show a request from an earlier session, so `/vendors/graphisoft` was requested again. It and two more rows (`/vendors/kantiv`, `/vendors/limble`) were accepted before `/vendors/microsoft` got Quota Exceeded at about 01:04 UTC. That gives 13 or 14 accepted in that window, depending on whether the interrupted graphisoft request went through.
- On 2026-11-22, about 26 hours after that error, 11 were accepted between about 03:13 and 03:24 UTC (`/vendors/microsoft` to `/vendors/servicenow`) before the 12th, `/vendors/servicetitan`, got Quota Exceeded at about 03:25 UTC. That is the tenth capped day at 11. `/vendors/nemetschek-group`, rejected as a 404 on 2026-09-25, is live and indexed again and was accepted normally.
- On 2026-11-24, about 52 hours after that error, 29 rows were accepted between about 07:30 and 08:03 UTC (`/products/microstation` to `/vendors/companycam`) before the 30th, `/vendors/concntric`, got Quota Exceeded at about 08:04 UTC. A browser disconnect mid-row may have sent `/vendors/servicetitan` twice, so Google counted 29 or 30 requests. This was the first day above 11 since 2026-11-15. A 65-hour rest on 2026-10-26 still gave only 11, so the rest alone does not explain it.
- On 2026-11-26, about 42 hours after that error, 12 were accepted between about 01:49 and 02:01 UTC (`/products/constructiviq` to `/products/procore-project-management/integrations/viewpoint-vista`) before the 13th, `/vendors/concntric`, got Quota Exceeded again at about 02:02 UTC. Twelve new product and pair pages had joined the top of the queue since the last run, so the run worked them before concntric.
- On 2026-12-04, the first logged run since 2026-11-26, 13 were accepted between about 05:10 and 05:23 UTC (`/products/pegbo` to `/products/vizbase`) before the 14th, `/products/evolve-electrical`, got Quota Exceeded at about 05:24 UTC. Nine of the 13 showed "URL is on Google" at inspection although the queue's last check said "Not known to Google".
- On 2026-12-05, about 19.3 hours after that error, 3 were accepted between about 00:45 and 01:41 UTC (`/products/specset`, `/products/infragrid-3d`, `/products/fieldpulse`) before the 4th, `/products/datablend`, got Quota Exceeded at about 01:42 UTC. The run was started before the full 24 hours on the operator's instruction. A browser-extension disconnect paused it after the second request.
- On 2026-12-06, about 26.7 hours after that error, 11 were accepted between about 04:24 and 04:34 UTC (`/products/datablend` to `/vendors/trackerplus`) before the 12th, `/vendors/titanbq`, got Quota Exceeded at about 04:35 UTC. That is 11 again after a full 24-hour rest.
- On 2026-12-07, about 25.2 hours after that error, 11 were accepted between about 05:46 and 05:57 UTC (`/vendors/titanbq` to `/products/anyware-apps`) before the 12th, `/products/sage-intacct`, got Quota Exceeded at about 05:58 UTC. The previous day's `gsc-inspect` run finished in 151 ms, so it likely inspected nothing.
- On 2026-12-09, about 43 hours after that error (no run on 12-08), 11 were accepted between about 00:52 and 01:02 UTC (`/products/procore-project-management` to `/products/amazon-s3`) before the 12th, `/products/autocad`, got Quota Exceeded at about 01:03 UTC. The 12-08 `gsc-inspect` run took 159 s, so the 12-06 151 ms run was a one-off.
- On 2026-12-10, about 30 hours after that error, 11 were accepted between about 07:29 and 07:42 UTC (`/products/autocad` to `/products/dropbox-sign`) before the 12th, `/products/egnyte`, got Quota Exceeded at about 07:43 UTC. The 12-09 `gsc-inspect` run took 108 s. The queue went from 1,701 to 1,690.
- On 2026-12-13, about 68 hours after that error (no runs on 12-11 or 12-12), 11 were accepted between about 03:53 and 04:05 UTC (`/products/egnyte` to `/products/microsoft-project`) before the 12th, `/products/navisworks`, got Quota Exceeded at about 04:06 UTC. A longer gap did not raise the cap. One inspect returned "Something went wrong" and worked on retry. The 12-12 `gsc-inspect` run took 84 s. The queue went from 1,580 to 1,569.
- On 2026-12-15, about 49 hours after that error (no run on 12-14), 11 were accepted between about 05:02 and 05:15 UTC (`/products/smoothx` to `/products/autodesk-platform-services`) before the 12th, `/products/assignar`, got Quota Exceeded at about 05:16 UTC. Newly added product rows sat at the top of the queue. `/products/helmate` was first rejected, but View live test showed the 404 live test of the previous URL, `/products/paychex-payroll-integration-by-flexspring`. A fresh inspect of helmate was accepted, and the rejection did not use up one of the 11. The paychex page returns 404 with `noindex`, yet Google accepted its request. The 12-14 `gsc-inspect` run took 71 s. The queue went from 1,653 to 1,642.
- On 2026-12-16, about 25 hours after that error, 16 were accepted between about 06:24 and 06:40 UTC (`/products/assignar` to `/products/plangrid`) before the 17th, `/products/quickbooks-desktop`, got Quota Exceeded at about 06:41 UTC. That is the first day above 11 since 2026-11-15, so the cap is not fixed at 11. The 12-15 `gsc-inspect` run took 135 s. The queue went from 1,609 to 1,593.
- On 2026-12-17, about 26 hours after that error, 12 were accepted between about 08:20 and 08:32 UTC (`/products/gradon` to `/products/sketchup`) before the 13th, `/products/snowflake`, got Quota Exceeded at about 08:33 UTC. The queue had grown overnight from 1,593 to 2,935. The 12-16 `gsc-inspect` run took 163 s. One admin Done save was slow, so wait for the next row to reach the top instead of checking after a fixed delay. The queue went from 2,935 to 2,923.
- On 2026-12-19, about 42 hours after that error (no run on 12-18), the admin session had expired and the operator signed in again. 11 were accepted between about 02:22 and 02:33 UTC (`/products/bidaya` to `/products/workato`) before the 12th, `/products/xero`, got Quota Exceeded at about 02:34 UTC. The 12-18 `gsc-inspect` run took only 20 s, against 71 to 163 s on the days before. The queue went from 2,923 to only 2,915 across the two days, so that run cleared few rows. The queue went from 2,915 to 2,904 in this run.
- On 2026-12-19 a second run, from the admin page, got Quota Exceeded on its first row, `/products/xero`, at about 09:13 UTC, so 0 were accepted. It started 6.7 hours after that day's 02:34 UTC stop because the log here was stale, which is why a run must read `reindex_status` first. The admin Submission history shows UTC times, not the browser's local time.
- On 2026-12-21, about 48.7 hours after that error (no run on 12-20), 11 were accepted between about 09:44 and 09:53 UTC (`/products/slack` to `/products/simpro`) before the 12th, `/products/sumoquote`, got Quota Exceeded at about 09:54 UTC. This was the first run through the `aeci-admin` tools, and the stop is recorded with `reindex_record_quota_stop`. The 12-20 `gsc-inspect` run took 2,465 s: a full 1,500 inspections in 15 chunks, clearing 58. The queue went from 2,908 to 2,897.
- On 2026-12-23, about 39.5 hours after that error (no run on 12-22), the `aeci-admin` tools would not connect (HTTP 401), so this run used the admin page. 10 were accepted between about 00:38 and 01:22 UTC (`/vendors/retrolux` to `/products/truein`) before the 11th, `/products/servicetitan`, got Quota Exceeded at about 01:23 UTC. The first click of the run did nothing because the GSC page held two Request indexing elements and the first was hidden, so click the one with a non-zero width. `/products/procore` got "Oops! Something went wrong" on the request after a stall of about 30 minutes, and its retry was accepted. The last `gsc-inspect` row on 12-22 took 164 s and succeeded. The queue had grown from 2,897 to 3,820 since 12-21, and went from 3,820 to 3,810 in this run.
- On 2026-12-26, about 72 hours after that error (no runs on 12-24 or 12-25), the `aeci-admin` tools still returned HTTP 401, so this run used the admin page again. 11 were accepted between about 01:20 and 01:30 UTC (`/products/openspace` to `/products/hcss-equipment360`) before the 12th, `/products/arcgis`, got Quota Exceeded at about 01:31 UTC. A three-day rest did not raise the cap. One inspect, of `/products/coupa`, returned "Something went wrong" and worked on retry. `/products/servicetitan`, refused on 12-23, was no longer at the top of the queue. The queue fell from 3,810 to 3,360 between runs, so the daily inspection had cleared many rows. The 12-25 `gsc-inspect` row took 160 s and succeeded. The queue went from 3,360 to 3,349 in this run.
