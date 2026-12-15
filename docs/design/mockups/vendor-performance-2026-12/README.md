# Vendor Performance wireframes, December 2026

Wireframes for AECI-939: the vendor Performance page, `docs/VENDOR_PERFORMANCE_SPEC.md` §5.
Made on 2026-12-10 and updated on 2026-12-15 to Chris's rulings of that day. They are for Chris to
review before AECI-941 builds the page. They are not a build contract, and nothing here is built.

Open `performance.html` in a browser. The strip at the top picks the host and the state. Every
choice is also a URL parameter:

- `?host=vendor` shows the page in the vendor portal, as a **Performance** tab at
  `/vendor/:vendorSlug/performance`.
- `?host=admin` shows it in the admin vendor detail page, as an **Insights** tab at
  `/admin/vendors/:id?tab=insights` (Chris's ruling of 2026-12-10: operator-only first).
- `?state=` picks one of the states in the table below. `?strip=0` hides the strip.

## One body, two frames

The page body is built once per state. A script moves that one body into the chosen frame, so the
two hosts cannot drift. These things differ, and all are deliberate:

- **Small groups.** In the source and country tables the vendor sees "fewer than 5". The admin
  host shows the exact count with a dashed "Vendor sees fewer than 5" marker.
- **Totals on source and country.** The vendor host has no total row. A total would let a vendor
  subtract the shown rows and recover a "fewer than 5" cell. The admin host shows a total.
- **What is in Other.** The admin host adds an operator-only table under the crawl table, inside a
  dashed box labelled "Operator only". It breaks Other into unnamed bots, datacenter traffic by
  network, PetalBot, Amazonbot, YandexBot, Baiduspider, Meta, Bytespider, SEO tools and the rest.
  Vendors never see it, here or in the CSV. In the wireframe it is hidden by CSS. The build must
  not send it to the vendor at all.
- **Suggestions.** "Worth a look" links each action in the vendor host. The admin host shows the
  same action as plain text, with no link.
- **Heading levels.** The portal tab owns `h2`. In the admin tab the vendor name is `h2`, so every
  heading in the body is one level lower. The look is the same.

The admin frame carries one note above the body. It says this is the vendor's page and lists the
three differences a reader can see: exact numbers in floored cells, the Other breakdown, and
unlinked suggestions.

## Rulings applied (Chris, 2026-12-15)

1. **Large vendors.** Products and Integrations show the top 10 rows by the active sort, then
   "Show 25 more". The heading carries the full count, for example "Products 10 of 100". A search
   box appears once a table has more than 10 rows. Rows with no views fold into one line with a
   "Show them" control. Totals, the chart and the CSV always cover everything. The product filter
   becomes a searchable picker. A vendor with 10 rows or fewer sees none of these controls. The
   largest vendor in production today has 24 products.
2. **Crawler groups are deliberate.** Search indexing names Google and Bing only. Everything not
   named is one "Other" line. AhrefsBot, SemrushBot and the link-preview bots are in Other. There
   is no preview or social group.
3. **Admin-only "What is in Other" table.** See above.
4. **No total on source and country in the vendor host.** See above.
5. **The country table stays.** The product filter narrows everything except company profile
   views. Those show "Not applicable" when a product is picked, and that chart measure is disabled.
6. **Suggestions in the admin host are plain text.** See above.
7. **The admin banner lists all three differences.**
8. **Names stay.** Admin tab "Insights", page heading "Performance", vendor tab after Products.
   The vendor tab position is provisional.
9. **Anchor and chart.** See "Anchor" below. A chart in the vendor portal is allowed: one measure
   at a time, with a table view.
10. **The small-numbers threshold is open.** 20 stays, marked in the wireframe with a pink dashed
    "placeholder, not ruled" tag. That tag is a wireframe note, not product UI.

### Proposed, not ruled: the AI crawler groups

The three AI groups are a proposal for Chris to rule on:

| Group | Named crawlers |
|---|---|
| AI search indexing | OAI-SearchBot, Claude-SearchBot, PerplexityBot |
| AI training | GPTBot (OpenAI), ClaudeBot (Anthropic) |
| On-demand assistant fetch | ChatGPT-User, Claude-User, Perplexity-User |

### How Other is drawn

In production, Other is about four in five of all automated requests over 30 days. Drawn on the
same bars as the named groups, it would flatten them to slivers. Hiding it would misstate the
total. So the crawl section shows it twice, honestly:

- One part-to-whole bar above the table: named crawlers against Other, at true size, with the
  counts and a sentence ("The rest, about four in five, came from the many we do not").
- In the table, the named groups share one bar scale. Other sits last, below a stronger rule, with
  its exact count and its share in words, and "Not on this scale" where its bar would be.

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
| 17 | `large` | Large vendor: 100 products, 400 integrations. Top 10 rows, search boxes, folded no-view rows, the product picker open with "fie" typed |
| 18 | `large`, admin | The same in the admin frame, with the Other breakdown and source and country totals |
| 19 | `large-more` | Large vendor with "Show 25 more" pressed once on both tables: 35 rows each |
| 20 | `large-more`, admin | The same in the admin frame |
| 21 | `product` | One product picked: everything narrows except company profile views, which show "Not applicable" |

Every state changed on 2026-12-15, because the crawl section, the admin banner and the
suggestions changed in all of them. States 17 to 21 are new.

## Data

The vendor is the portal's preview fixture, Summit BIM, with three products. The other side of each
integration is a real catalog product: Procore, Autodesk Revit, Bluebeam Revu, Acumatica and
Autodesk Construction Cloud. Every count is invented, sized for a small vendor in its first months.
Other is about four fifths of all crawls in every state, as in production.

The large-vendor states give Summit BIM 100 invented products, 47 of them with views, and 400
integrations, 188 of them with views. Their counterparts are well-known AEC and office products,
picked for realism and not checked against the catalog.
The long-history state is dated September 2027, because 400 days of history do not exist yet.

## Baseline

The portal was booted with `pnpm dev:agent` and `/preview/vendor-dashboard` was captured on
2026-12-10. `npx impeccable detect` against the running route found two advisory stragglers and no
warnings. The new body reuses the portal's frame, its white card, the console table recipe, the
segmented toggle and the admin notes pattern, so it adds no new component family except the chart.

## Anchor

Ruled by Chris on 2026-12-15: **Shopify admin Analytics**. Components for this surface come from
that anchor (`DESIGN.md` "The Anchor-Site Rule"). The large-list controls here have not yet been
checked against Shopify's own screens. Do that before AECI-941 builds them.

## Rebuilding

```bash
python3 -I src/build.py
bash src/shoot.sh
```

`src/build.py` reads mock-up 11's shared CSS and the wordmark from
`../redesign-2026-11/mockups/src/`, adds `src/perf.css`, and writes `performance.html`.
`src/shoot.sh` takes the screenshots with headless Google Chrome. Pass state names to shoot only
those.
