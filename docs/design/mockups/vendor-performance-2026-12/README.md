# Vendor Performance wireframes, December 2026

Wireframes for AECI-939: the vendor Performance page, `docs/VENDOR_PERFORMANCE_SPEC.md` §5.
Made on 2026-12-10. They are for Chris to review before AECI-941 builds the page. They are not
a build contract, and nothing here is built.

Open `performance.html` in a browser. The strip at the top picks the host and the state. Every
choice is also a URL parameter:

- `?host=vendor` shows the page in the vendor portal, as a **Performance** tab at
  `/vendor/:vendorSlug/performance`.
- `?host=admin` shows it in the admin vendor detail page, as an **Insights** tab at
  `/admin/vendors/:id?tab=insights` (Chris's ruling of 2026-12-10: operator-only first).
- `?state=` picks one of the states in the table below. `?strip=0` hides the strip.

## One body, two frames

The page body is built once per state. A script moves that one body into the chosen frame, so the
two hosts cannot drift. Two things differ, and both are deliberate:

- **Small groups.** In the source and country tables the vendor sees "fewer than 5". The admin
  host shows the exact count with a dashed "Vendor sees fewer than 5" marker (ruling 2).
- **Heading levels.** The portal tab owns `h2`. In the admin tab the vendor name is `h2`, so every
  heading in the body is one level lower. The look is the same.

The admin frame also carries one note above the body, saying it is the vendor's page.

## The sections

| § 5.2 item | Where |
|---|---|
| 1. Period and scope | Period toggle, product picker, then a facts line: dates, comparison window, UTC, measured since, claim date, last update, automation filter version |
| 2. Attention and actions | Three cards: people viewing your pages, visits sent to your sites, automated requests. Views and clicks never share a card |
| 3. Activity over time | One measure at a time. Columns for the period, a grey mark per day for the previous period, on one axis. "Show as table" swaps in a table |
| 4. Product performance | Sortable table. Selecting a product narrows the whole page |
| 5. Integration interest | Same table recipe and card as products. A row opens to show clicks split into to you, shared and elsewhere |
| 6. Crawlers and discovery | Crawls by purpose with the disclaimer in a box, claimed sources and countries, search engines, at most three suggestions |
| 7. Download and definitions | CSV and print buttons, then every counting rule in plain words, always on the page |

## States and screenshots

Each PNG is a full page, at 1440px and 390px wide. Vendor host unless the name says admin.

| # | `state=` | What it shows |
|---|---|---|
| 01 | `default` | A small vendor, last 30 days, search not connected (the launch state) |
| 02 | `default`, admin | The same page in the admin frame, exact small-group counts marked |
| 03 | `zero` | Valid zero: no activity by people, crawls still counted, one profile action |
| 04 | `first` | First use: measurement began 6 days ago, first full report date |
| 05 | `small` | Small sample: counts stay, breakdowns withheld |
| 06 | `loading` | Skeletons in the report layout |
| 07 | `partial` | Crawls failed: last figures with their time and a "Try again" |
| 08 | `degraded` | Three days not fully measured: a hatched gap, a caveat |
| 09 | `search-on` | Google and Bing connected, shown apart |
| 10 | `search-stale` | Google's last pull older than 7 days |
| 11 | `no-purpose` | Crawls by crawler name, purpose not available yet |
| 12 | `long` | 400 days, custom range, weekly bars, the pre-claim band and a filter change |
| 13 | `drill` | One product selected, one integration opened, the chart as a table |
| 14 | `drill`, admin | The same in the admin frame |
| 15 | `noent` | No entitlement (low priority) |
| 16 | `noent-connector` | No entitlement, connector-only vendor (low priority) |

## Data

The vendor is the portal's preview fixture, Summit BIM, with three products. The other side of each
integration is a real catalog product: Procore, Autodesk Revit, Bluebeam Revu, Acumatica and
Autodesk Construction Cloud. Every count is invented, sized for a small vendor in its first months.
The long-history state is dated September 2027, because 400 days of history do not exist yet.

## Baseline

The portal was booted with `pnpm dev:agent` and `/preview/vendor-dashboard` was captured on
2026-12-10. `npx impeccable detect` against the running route found two advisory stragglers and no
warnings. The new body reuses the portal's frame, its white card, the console table recipe, the
segmented toggle and the admin notes pattern, so it adds no new component family except the chart.

## Anchor

No Mobbin reference is recorded yet. The Mobbin MCP server was not available to this session.
Candidate anchors are listed on AECI-939 for Chris to pick.

## Rebuilding

```bash
python3 -I src/build.py
bash src/shoot.sh
```

`src/build.py` reads mock-up 11's shared CSS and the wordmark from
`../redesign-2026-11/mockups/src/`, adds `src/perf.css`, and writes `performance.html`.
`src/shoot.sh` takes the screenshots with headless Google Chrome. Pass state names to shoot only
those.
