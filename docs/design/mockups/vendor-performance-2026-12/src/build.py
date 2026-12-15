"""Build the vendor Performance wireframes (AECI-939).

Usage, from this folder:  python3 -I build.py
Reads the shared part of mock-up 11's CSS (tokens, base, buttons, chips, fields, card,
header, footer) and the wordmark from ../../redesign-2026-11/mockups/src/, adds perf.css,
and writes ../performance.html.

One file. The URL picks what it shows:
  ?host=vendor|admin   the frame: the vendor portal tab, or the admin vendor detail tab
  &state=<key>         one of STATES below
  &strip=0             hides the wireframe control strip (the screenshots use it)

The page body is built ONCE per state by body(). JavaScript moves that one body into the
chosen host's slot, so the two hosts cannot differ in anything but their frame. The ruled
differences (Chris, 2026-12-10 and 2026-12-15): the admin host shows exact counts in the
small-group cells with a marker, totals on the source and country tables, the "What is in
Other" crawler table, and suggestions as plain text. Both versions are in the body; CSS
shows the one for the host (.v-only, .a-only, .a-only-b, .a-only-r, .oponly).

The vendor is the portal's preview fixture, Summit BIM (apps/web/src/app/vendor/
vendor-fixtures.ts). The counterpart products are real catalog products (Procore,
Autodesk Revit, Bluebeam Revu, Acumatica, Autodesk Construction Cloud, Zapier). Every
count is invented, sized for a small vendor in its first months.
"""

import random
from datetime import date, timedelta
from html import escape
from pathlib import Path

HERE = Path(__file__).parent
SRC11 = HERE.parent.parent / "redesign-2026-11" / "mockups" / "src"
CSS11 = (SRC11 / "11.css").read_text()
CSS11 = CSS11[: CSS11.index("/* ======")]
CSS = CSS11 + (HERE / "perf.css").read_text()
WORDMARK = (SRC11 / "10-wordmark.svg").read_text()

COMPANY = "Summit BIM"
SLUG = "summit-bim"


def e(s):
    return escape(str(s), quote=True)


def n(v):
    return f"{v:,}"


ICONS = """
  <symbol id="i-search" viewBox="0 0 24 24"><circle cx="11" cy="11" r="7"/><path d="m20 20-4-4"/></symbol>
  <symbol id="i-chev" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></symbol>
  <symbol id="i-right" viewBox="0 0 24 24"><path d="m9 6 6 6-6 6"/></symbol>
  <symbol id="i-menu" viewBox="0 0 24 24"><path d="M4 7h16M4 12h16M4 17h16"/></symbol>
  <symbol id="i-check" viewBox="0 0 24 24"><path d="m5 12 5 5L20 7"/></symbol>
  <symbol id="i-ext" viewBox="0 0 24 24"><path d="M7 17 17 7M8 7h9v9"/></symbol>
  <symbol id="i-user" viewBox="0 0 24 24"><circle cx="12" cy="8" r="4"/><path d="M4 20c1.5-4 4.5-6 8-6s6.5 2 8 6"/></symbol>
  <symbol id="i-alert" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 8v4.5M12 16h.01"/></symbol>
  <symbol id="i-clock" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></symbol>
  <symbol id="i-pen" viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4Z"/><path d="m13.5 6.5 4 4"/></symbol>
  <symbol id="i-down" viewBox="0 0 24 24"><path d="M12 4v12M6 11l6 6 6-6M5 20h14"/></symbol>
  <symbol id="i-print" viewBox="0 0 24 24"><path d="M7 9V4h10v5"/><rect x="4" y="9" width="16" height="8" rx="2"/><path d="M7 14h10v6H7z"/></symbol>
  <symbol id="i-up" viewBox="0 0 24 24"><path d="M12 19V5M6 11l6-6 6 6"/></symbol>
  <symbol id="i-dn" viewBox="0 0 24 24"><path d="M12 5v14M6 13l6 6 6-6"/></symbol>
  <symbol id="i-refresh" viewBox="0 0 24 24"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 5v6h-6"/></symbol>
  <symbol id="i-eye" viewBox="0 0 24 24"><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z"/><circle cx="12" cy="12" r="3"/></symbol>
  <pattern id="hatch" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="8" height="8" fill="#FFFFFF"/><line x1="0" y1="0" x2="0" y2="8" style="stroke:var(--border-field);stroke-width:2"/></pattern>
  <symbol id="i-lock" viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></symbol>
"""


def ico(name, size=""):
    cls = "ico" + (f" {size}" if size else "")
    return f'<svg class="{cls}" aria-hidden="true" focusable="false"><use href="#i-{name}"/></svg>'


NEW_TAB = '<span class="sr"> (opens in a new tab)</span>' + ico("ext", "xs")

# ------------------------------------------------------------------ site chrome

HEADER = f"""<a class="skip" href="#main">Skip to main content</a>
<header class="site-head">
  <div class="wrap">
    <a class="wordmark" href="#" aria-label="AEC Integrations home"><svg viewBox="0 0 196 30" aria-hidden="true" focusable="false"><use href="#wm"/></svg></a>
    <div class="head-search" role="search">
      <label class="sr" for="header-search">Search directory</label>
      {ico("search")}
      <input id="header-search" type="search" placeholder="Search directory">
      <kbd aria-hidden="true">Ctrl /</kbd>
    </div>
    <nav class="head-nav" aria-label="Primary">
      <a href="#">Browse {ico("chev", "s")}</a>
      <a href="#">How we rank</a>
      <a href="#">For vendors</a>
    </nav>
    <div class="head-actions">
      <button class="acct" type="button" aria-expanded="false" aria-haspopup="true">{ico("user")}<span class="sr">Account menu</span></button>
      <button class="menu-btn" type="button" aria-expanded="false">{ico("menu")}<span class="sr">Menu</span></button>
    </div>
  </div>
</header>"""

FOOTER = """<footer class="foot">
  <div class="wrap">
    <div class="foot-top">
      <div>
        <a class="wordmark" href="#" aria-label="AEC Integrations home"><svg viewBox="0 0 196 30" aria-hidden="true" focusable="false"><use href="#wm"/></svg></a>
        <p class="tag">The independent directory of AEC software integrations.</p>
      </div>
    </div>
  </div>
  <div class="foot-base"><div class="wrap"><p>© 2026 AEC Integrations.</p></div></div>
</footer>"""

# ------------------------------------------------------------------ the two hosts

VENDOR_TABS = ["Vendor Overview", "Profile", "Products", "Performance", "Messages", "Conversations",
               "Changes", "Seats", "Billing", "Proposed products"]

def tab_lis(items, current):
    cur = ' aria-current="page"'
    return "".join(f'<li><a href="#"{cur if t == current else ""}>{e(t)}</a></li>' for t in items)


VENDOR_FRAME = f"""<div class="host host-vendor">
  <div class="ph">
    <div class="wrap">
      <nav class="bc" aria-label="Breadcrumb"><ol><li><a href="#">Vendor portal</a></li><li><span aria-current="page">{COMPANY}</span></li></ol></nav>
      <div class="ph-title">
        <span class="tile" aria-hidden="true">S</span>
        <h1>{COMPANY}</h1>
        <a class="link" href="#" target="_blank" rel="noopener">View public page{NEW_TAB}</a>
      </div>
    </div>
  </div>
  <div class="wrap">
    <nav class="tabs" aria-label="Vendor sections"><ul role="list">{tab_lis(VENDOR_TABS, "Performance")}</ul></nav>
    <div class="slot" data-slot="vendor"></div>
  </div>
</div>"""

ADMIN_TABS = ["Vendor", "Billing", "Products", "Integrations", "Insights", "Audit trail"]

ADMIN_FRAME = f"""<div class="host host-admin">
  <div class="wrap adm">
    <h1 class="adm-h1">Admin</h1>
    <nav class="secrow" aria-label="Admin sections"><ul>
      <li><button type="button" class="sec-trigger" aria-expanded="false">Insights {ico("chev", "s")}</button></li>
      <li><button type="button" class="sec-trigger" aria-expanded="false">Catalog {ico("chev", "s")}</button></li>
      <li><button type="button" class="sec-trigger" aria-expanded="false" aria-current="true">Operations {ico("chev", "s")}</button></li>
    </ul></nav>
    <nav class="acrumbs" aria-label="Breadcrumb"><ol><li><a href="#">Admin</a></li><li class="sep" aria-hidden="true">›</li><li>Operations</li><li class="sep" aria-hidden="true">›</li><li><a href="#">Vendors</a></li><li class="sep" aria-hidden="true">›</li><li><span aria-current="page">{COMPANY}</span></li></ol></nav>
    <div class="adm-head"><h2>{COMPANY}</h2></div>
    <div class="idrow"><span class="tile lg" aria-hidden="true">S</span><span class="chip dense" data-tone="positive">Account active</span><a class="link" href="#">View page{NEW_TAB}</a></div>
    <nav class="vtabs" aria-label="Vendor sections"><ul>{tab_lis(ADMIN_TABS, "Insights")}</ul></nav>
    <section class="opnote" aria-label="About this tab">
      {ico("eye")}
      <div>
        <p><strong>This is the Performance page {COMPANY} will see</strong> at /vendor/{SLUG}/performance, built from the same data. Three things differ here:</p>
        <ul class="opdiff">
          <li>Where the vendor sees "fewer than 5", you see the exact count, marked "Vendor sees fewer than 5".</li>
          <li>You see what is inside the "Other" crawler line. The vendor sees only its count.</li>
          <li>Suggestions under "Worth a look" are plain text here. The vendor gets them as links.</li>
        </ul>
      </div>
    </section>
    <div class="slot" data-slot="admin"></div>
  </div>
</div>"""

# ------------------------------------------------------------------ data

TODAY = date(2026, 12, 10)
W_FROM, W_TO = date(2026, 11, 10), date(2026, 12, 9)
P_FROM, P_TO = date(2026, 10, 11), date(2026, 11, 9)
MEASURED_SINCE = date(2026, 7, 14)
CLAIMED = date(2026, 10, 20)


def d(x, year=False):
    s = x.strftime("%b ") + str(x.day)
    return s + (x.strftime(", %Y") if year else "")


def series(seed, days, lo, hi, weekend_drop=True, start=W_FROM):
    rnd = random.Random(seed)
    out = []
    for i in range(days):
        day = start + timedelta(days=i)
        v = rnd.randint(lo, hi)
        if weekend_drop and day.weekday() >= 5:
            v = max(0, v - rnd.randint(1, 3))
        out.append(v)
    return out


def fit(vals, total):
    """Nudge a series so it sums to the stated total, keeping it non-negative."""
    vals = list(vals)
    i = 0
    while sum(vals) != total:
        k = i % len(vals)
        if sum(vals) < total:
            vals[k] += 1
        elif vals[k] > 0:
            vals[k] -= 1
        i += 7
    return vals


CUR = fit(series(11, 30, 0, 5), 71)
PREV = fit(series(5, 30, 0, 4, start=P_FROM), 58)

PRODUCTS = [
    # name, views, prev, pair views, prev, clicks, prev
    ("Summit Model Coordination", 48, 37, 38, 26, 6, 4),
    ("Summit Field Issues", 21, 19, 15, 9, 3, 2),
    ("Summit Coordinate", 2, 2, 0, 0, 0, 0),
]

PAIRS = [
    # a, b, kind line, views, prev, crawls, assistant fetches, to you, shared, elsewhere
    ("Summit Model Coordination", "Procore", "Native integration", 15, 11, 38, 3, 3, 1, 4),
    ("Summit Model Coordination", "Autodesk Revit", "Native integration, an add-in", 9, 6, 31, 1, 1, 0, 2),
    ("Summit Model Coordination", "Bluebeam Revu", "Native integration", 6, 5, 22, 0, 0, 0, 1),
    ("Summit Field Issues", "Procore", "Reachable through Zapier", 8, 4, 19, 2, 1, 2, 3),
    ("Summit Model Coordination", "Summit Field Issues", "Both products are yours. Counted once in your totals.", 7, 3, 12, 0, 0, 0, 0),
    ("Summit Model Coordination", "Acumatica", "Buildable with the Acumatica API", 1, 2, 9, 0, 0, 0, 0),
    ("Summit Field Issues", "Autodesk Construction Cloud", "Native integration", 0, 1, 14, 1, 0, 0, 0),
]

ASSIST_NOTE = "Each one means a person asked an AI assistant a question and the assistant opened your page to answer it."
OTHER_WHO = "Every crawler we do not name"

# The crawler lists are deliberate (Chris, 2026-12-15). Search indexing names Google and Bing
# only. The three AI groups are PROPOSED, not ruled. There is no preview or social group:
# LinkedInBot, Slackbot and the like fold into Other, with AhrefsBot and SemrushBot.
# In production, Other is about four fifths of all automated requests over 30 days.
CRAWLS = [
    # purpose, count, crawlers, note.  The last row is always Other.
    ("Search indexing", 59, "Googlebot 38, Bingbot 21", ""),
    ("AI search indexing", 11, "OAI-SearchBot 6, Claude-SearchBot 3, PerplexityBot 2", ""),
    ("AI training", 14, "GPTBot (OpenAI) 9, ClaudeBot (Anthropic) 5", ""),
    ("On-demand assistant fetch", 7, "ChatGPT-User 4, Claude-User 2, Perplexity-User 1", ASSIST_NOTE),
    ("Other", 321, OTHER_WHO, ""),
]
CRAWLS_BY_NAME = [("Googlebot", 38), ("Bingbot", 21), ("GPTBot (OpenAI)", 9), ("OAI-SearchBot", 6), ("ClaudeBot (Anthropic)", 5),
                  ("ChatGPT-User", 4), ("Claude-SearchBot", 3), ("Claude-User", 2), ("PerplexityBot", 2), ("Perplexity-User", 1),
                  ("Other", 321)]

# Admin only: what is inside Other. Vendors never see this table.
OTHER_PARTS = [
    # name, what it is, count
    ("Unnamed bots", "Automated clients that send no recognisable name", 112),
    ("Datacenter traffic, Amazon Web Services", "No crawler name. Judged automated by its network", 41),
    ("Datacenter traffic, Google Cloud", "No crawler name. Judged automated by its network", 22),
    ("Datacenter traffic, Microsoft Azure", "No crawler name. Judged automated by its network", 14),
    ("Datacenter traffic, other networks", "No crawler name. Judged automated by its network", 19),
    ("PetalBot", "Huawei Petal search", 24),
    ("Amazonbot", "Amazon", 19),
    ("SEO tools", "AhrefsBot, SemrushBot and others", 15),
    ("YandexBot", "Yandex search", 13),
    ("Meta", "meta-externalagent, facebookexternalhit", 12),
    ("Baiduspider", "Baidu search", 9),
    ("Bytespider", "ByteDance", 8),
    ("Link previews", "LinkedInBot, Slackbot and others", 7),
    ("CCBot", "Common Crawl", 6),
]
assert sum(c for _, _, c in OTHER_PARTS) == CRAWLS[-1][1]

SOURCES = [("Google", 27), ("Direct or not recorded", 18), ("Bing", 7), ("linkedin.com", 4), ("chatgpt.com", 3), ("procore.com", 2)]
COUNTRIES = [("United States", 38), ("Canada", 9), ("United Kingdom", 6), ("Australia", 4), ("Germany", 2), ("Not recorded", 2)]

TOTALS = {
    "profile": (19, 14), "product": (71, 58), "pair": (46, 31),
    "clicks": (9, 6), "crawls": (412, 388), "assist": (7, 3),
}

# ------------------------------------------------------------------ pieces


def H(level, text, cls="", hid=""):
    """A heading whose tag depends on the host's outline, with the same look in both.
    The vendor portal's tab owns h2; inside the admin tab the vendor name is h2, so
    every heading in the body sits one level lower there. body() is built with the
    vendor levels; the JS shifts them for the admin host (data-hl)."""
    a = f' id="{hid}"' if hid else ""
    return f'<h{level} class="{cls}" data-hl="{level}"{a}>{text}</h{level}>'


def change_text(cur, prev, compare=True):
    if not compare:
        return '<span class="muted">Not compared</span>'
    if prev == 0 and cur == 0:
        return '<span class="muted">No change</span>'
    diff = cur - prev
    if diff == 0:
        return "Same as before"
    word = "more" if diff > 0 else "fewer"
    glyph = "up" if diff > 0 else "dn"
    return f'{ico(glyph, "xs")}<span>{n(abs(diff))} {word}</span>'


def frm(pv, compare=True):
    return f'<span class="sub">from {n(pv)}</span>' if compare else ""


def floor_cell(v):
    """The §2.4 small-group floor. The vendor host shows the words; the admin host
    shows the count and a marker that says what the vendor sees."""
    if v >= 5:
        return n(v)
    return (f'<span class="v-only">fewer than 5</span>'
            f'<span class="a-only"><span class="num">{v}</span> <span class="mark">Vendor sees fewer than 5</span></span>')


def meter(v, maxv):
    pct = 0 if maxv == 0 else max(1.5, 100 * v / maxv)
    return f'<span class="bar" aria-hidden="true"><span style="width:{pct:.1f}%"></span></span>'


def panel(inner, cls="", label_id=""):
    lab = f' aria-labelledby="{label_id}"' if label_id else ""
    return f'<section class="card pcard {cls}"{lab}>{inner}</section>'


def notes(items):
    if not items:
        return ""
    lis = "".join(f'<li><span class="chip dense" data-tone="{t}">{lab}</span><p>{txt}</p></li>' for t, lab, txt in items)
    return f'<section class="notes" aria-labelledby="{{p}}-notes-h"><h4 class="sr" id="{{p}}-notes-h">About these numbers</h4><ul>{lis}</ul></section>'


def load_fail(p, what, when):
    return f"""<div class="fail" role="alert">
  <p><strong>{what} did not load.</strong> Showing the figures from {when}.</p>
  <button class="btn btn-secondary btn-compact" type="button">{ico("refresh", "s")}Try again</button>
</div>"""


def skel(h=16, w="100%", cls=""):
    return f'<span class="sk {cls}" style="height:{h}px;width:{w}" aria-hidden="true"></span>'


# The small-numbers threshold is not ruled yet. 20 is a placeholder, marked as one.
PH20 = '<span class="wfph">20<span class="wfph-t">placeholder, not ruled</span></span>'

# ------------------------------------------------------------------ section 1: period and scope


ACT = ' class="act"'


def picker(p, o, product):
    """The product filter. Ten products or fewer: a plain select. More: a searchable
    picker (combobox), ruled 2026-12-15. The open variant lists matches for what was typed."""
    mode = o.get("picker")
    if not mode:
        return f"""<div class="tgroup">
      <label class="lbl" for="{p}-prod">Product</label>
      <button class="field select" id="{p}-prod" type="button" aria-haspopup="listbox" aria-expanded="false"><span>{e(product)}</span>{ico("chev", "s")}</button>
    </div>"""
    count = o.get("product_count", 100)
    is_open = mode == "open"
    typed = "fie" if is_open else ""
    pop = ""
    if is_open:
        opts = [("All products", "")] + [(nm, f"{v:,} views") for nm, v in o.get("picker_matches", [])]
        lis = "".join(
            f'<li role="option" id="{p}-po{i}" aria-selected="{"true" if i == 0 else "false"}"{ACT if i == 1 else ""}><span>{e(nm)}</span><span class="pv">{e(meta)}</span></li>'
            for i, (nm, meta) in enumerate(opts))
        pop = f"""<div class="pop" role="presentation">
        <ul role="listbox" id="{p}-plist" aria-label="Products">{lis}</ul>
        <p class="pop-foot">{len(opts) - 1} of {count} products match "{typed}"</p>
      </div>"""
    return f"""<div class="tgroup pick">
      <label class="lbl" for="{p}-prod">Product</label>
      <div class="combo">
        {ico("search", "s sg")}
        <input class="field" id="{p}-prod" type="text" role="combobox" aria-autocomplete="list" aria-expanded="{"true" if is_open else "false"}" aria-controls="{p}-plist"{f' aria-activedescendant="{p}-po1"' if is_open else ""} placeholder="All {count} products. Type to search" value="{typed}">
        {ico("chev", "s cv")}
        {pop}
      </div>
    </div>"""


def s1(p, o):
    periods = ["Yesterday", "7 days", "30 days", "90 days", "Custom"]
    sel = o.get("period", "30 days")
    segs = "".join(
        f'<button type="button" aria-pressed="{"true" if x == sel else "false"}">{ico("check", "s tick")}{e(x)}</button>'
        for x in periods)
    product = o.get("product", "All products")
    custom = ""
    if sel == "Custom":
        custom = f"""<div class="tgroup">
      <span class="lbl" id="{p}-range-l">Dates</span>
      <div class="range" role="group" aria-labelledby="{p}-range-l">
        <label class="sr" for="{p}-from">From</label><input class="field" id="{p}-from" type="text" value="{o['from']}">
        <span aria-hidden="true">to</span>
        <label class="sr" for="{p}-to">To</label><input class="field" id="{p}-to" type="text" value="{o['to']}">
      </div>
      <p class="help">Earliest available: {o['earliest']}. Days older than 400 days are not kept here.</p>
    </div>"""
    facts = o.get("facts") or [
        ("Showing", f"{d(W_FROM)} to {d(W_TO, True)}"),
        ("Compared with", f"{d(P_FROM)} to {d(P_TO, True)}"),
        ("Dates", "UTC days"),
        ("Measured since", d(MEASURED_SINCE, True)),
        ("You claimed this listing", d(CLAIMED, True)),
        ("Last updated", "Dec 10, 2026, 00:52 UTC"),
        ("How we filter automation", "Version 3, since Oct 21, 2026"),
    ]
    if o.get("loading"):
        dl = "".join(f'<div><dt>{e(k)}</dt><dd>{skel(14, "7rem", "mt8")}</dd></div>' for k, _ in facts)
    else:
        dl = "".join(f"<div><dt>{e(k)}</dt><dd>{e(v)}</dd></div>" for k, v in facts)
    narrowed = ""
    if product != "All products":
        narrowed = f'<p class="narrowed">{ico("check", "s")}<span>The page now shows <strong>{e(product)}</strong> only. Company profile views belong to no product, so they show as not applicable.</span> <button class="link" type="button">Show all products</button></p>'
    return f"""<section class="s1" aria-labelledby="{p}-s1-h">
  {H(3, "Period and products", "sr", f"{p}-s1-h")}
  <div class="toolbar">
    <fieldset class="tgroup">
      <legend class="lbl">Period</legend>
      <div class="seg" role="group">{segs}</div>
    </fieldset>
    {custom}
    {picker(p, o, product)}
  </div>
  {narrowed}
  <dl class="facts">{dl}</dl>
</section>"""


# ------------------------------------------------------------------ section 2: attention and actions


def metric(label, cur, prev, unit_note="", compare=True, small=False, zero_words=None, mid="", nc="Not compared."):
    if zero_words and cur == 0:
        fig = f'<p class="fig zero">{zero_words}</p>'
    else:
        fig = f'<p class="fig">{n(cur)}</p>'
    if compare:
        sup = f'<p class="sup"><span>Previous period: <span class="num">{n(prev)}</span></span><span class="chg">{change_text(cur, prev)}</span></p>'
    else:
        sup = f'<p class="sup"><span>{nc}</span></p>'
    note = f'<p class="mnote">{unit_note}</p>' if unit_note else ""
    return f'<div class="metric" {mid}><p class="mlabel">{label}</p>{fig}{sup}{note}</div>'


def na_metric(label):
    return (f'<div class="metric na"><p class="mlabel">{label}</p><p class="fig zero">Not applicable</p>'
            f'<p class="mnote">Your company profile is not a product page. Show all products to see this count.</p></div>')


def s2(p, o):
    t = o.get("totals", TOTALS)
    cmp_ = o.get("compare", True)
    zw = o.get("zero_words")
    nc = o.get("nc", "Not compared.")
    if o.get("loading"):
        def ph():
            return f'<div class="metric">{skel(14, "40%")}{skel(36, "30%", "mt8")}{skel(14, "70%", "mt8")}</div>'
        groups = f"""<div class="mgrid">
  <section class="card pcard grp g-views">{skel(18, "50%")}<div class="mrow3">{ph()}{ph()}{ph()}</div></section>
  <section class="card pcard grp">{skel(18, "60%")}{ph()}</section>
  <section class="card pcard grp">{skel(18, "60%")}<div class="mrow2">{ph()}{ph()}</div></section>
</div>"""
    else:
        groups = f"""<div class="mgrid">
  <section class="card pcard grp g-views" aria-labelledby="{p}-g1">
    {H(4, "People viewing your pages", "gh", f"{p}-g1")}
    <div class="mrow3">
      {na_metric("Company profile views") if o.get("product") else metric("Company profile views", *t["profile"], compare=cmp_, zero_words=zw, nc=nc)}
      {metric("Product page views", *t["product"], compare=cmp_, zero_words=zw, nc=nc)}
      {metric("Integration page views", *t["pair"], compare=cmp_, zero_words=zw, nc=nc)}
    </div>
  </section>
  <section class="card pcard grp" aria-labelledby="{p}-g2">
    {H(4, "Visits sent to your sites", "gh", f"{p}-g2")}
    {metric("Outbound clicks to you", *t["clicks"], unit_note="Counted only for visitors who accepted analytics, so the true number is higher.", compare=cmp_, zero_words=zw, nc=nc)}
  </section>
  <section class="card pcard grp" aria-labelledby="{p}-g3">
    {H(4, "Automated requests", "gh", f"{p}-g3")}
    <div class="mrow2">
      {metric("Crawls", *t["crawls"], compare=cmp_, zero_words=zw, nc=nc)}
      {metric("Assistant fetches", *t["assist"], compare=cmp_, zero_words=zw, nc=nc)}
    </div>
  </section>
</div>"""
    return f"""<section class="sec" aria-labelledby="{p}-s2-h">
  {H(3, "Attention and actions", "sh", f"{p}-s2-h")}
  <p class="sdesc">Views, clicks and crawls are different things, so each sits in its own group. None of them is a lead or a customer.</p>
  {groups}
</section>"""


# ------------------------------------------------------------------ section 3: activity over time


def chart(p, cur, prev, labels, o):
    """One metric. Columns for the period, a thin line for the previous period on the
    same axis. Gaps are hatched bands, never zero. A boundary is a dashed rule."""
    days = len(cur)
    vmax = max([v for v in cur if v is not None] + [v for v in prev if v is not None] + [1])
    top = 2 if vmax <= 2 else (4 if vmax <= 4 else (6 if vmax <= 6 else (8 if vmax <= 8 else (10 if vmax <= 10 else ((vmax + 9) // 10) * 10))))
    ticks = [0, top // 2, top] if top <= 10 else [0, top // 4, top // 2, 3 * top // 4, top]
    W, Hh = 1000, 240
    bw = W / days
    gap = max(2, bw * 0.45)
    parts = []
    for t_ in ticks:
        y = Hh - Hh * t_ / top
        parts.append(f'<line class="grid" x1="0" x2="{W}" y1="{y:.1f}" y2="{y:.1f}"/>')
    # bands first
    for (a, b, kind) in o.get("bands", []):
        x = a * bw
        w = (b - a + 1) * bw
        cls = "band-gap" if kind == "gap" else "band-pre"
        parts.append(f'<rect class="{cls}" x="{x:.1f}" y="0" width="{w:.1f}" height="{Hh}"/>')
    for i, v in enumerate(cur):
        if v is None or v == 0:
            continue
        x = i * bw + gap / 2
        h = Hh * v / top
        parts.append(f'<rect class="col" x="{x:.1f}" y="{Hh - h:.1f}" width="{bw - gap:.1f}" height="{h:.1f}"/>')
    # previous: one short tick per day at that day's previous value, on the same axis.
    # A different shape from the column, so the two never rely on colour alone.
    if o.get("show_prev", True):
        for i, v in enumerate(prev):
            if v is None:
                continue
            y = Hh - Hh * v / top
            x1 = i * bw + gap / 4
            x2 = (i + 1) * bw - gap / 4
            parts.append(f'<line class="prev-halo" x1="{x1:.1f}" x2="{x2:.1f}" y1="{y:.1f}" y2="{y:.1f}"/>')
            parts.append(f'<line class="prev" x1="{x1:.1f}" x2="{x2:.1f}" y1="{y:.1f}" y2="{y:.1f}"/>')
    for (i, _lab) in o.get("seams", []):
        x = i * bw
        parts.append(f'<line class="seam" x1="{x:.1f}" x2="{x:.1f}" y1="0" y2="{Hh}"/>')
    svg = f'<svg class="plot" viewBox="0 0 {W} {Hh}" preserveAspectRatio="none" aria-hidden="true" focusable="false">{"".join(parts)}</svg>'
    yl = "".join(f'<span style="bottom:{100 * t_ / top:.2f}%">{t_}</span>' for t_ in ticks)
    xl = "".join(
        f'<span class="{c}" style="left:{100 * (i + 0.5) / days:.2f}%">{e(lab)}</span>' for i, lab, c in labels)
    band_labels = "".join(
        f'<span class="blab {"gap" if kind == "gap" else "pre"}" style="left:{100 * a / days:.2f}%;width:{100 * (b - a + 1) / days:.2f}%"><span>{e(text)}</span></span>'
        for (a, b, kind), text in zip(o.get("bands", []), o.get("band_text", [])))
    seam_labels = "".join(
        f'<span class="slab" style="left:{100 * i / days:.2f}%">{e(lab)}</span>' for i, lab in o.get("seams", []))
    return f"""<div class="chart">
  <div class="yax" aria-hidden="true">{yl}</div>
  <div class="pwrap">{svg}{band_labels}{seam_labels}</div>
  <div class="xax" aria-hidden="true">{xl}</div>
</div>"""


def s3(p, o):
    metrics = ["Company profile views", "Product page views", "Integration page views", "Outbound clicks to you"]
    sel = o.get("metric", "Product page views")

    def seg_b(x):
        if o.get("product") and x == "Company profile views":
            return f'<button type="button" aria-pressed="false" aria-disabled="true" aria-describedby="{p}-na-d">{e(x)}</button>'
        return f'<button type="button" aria-pressed="{"true" if x == sel else "false"}">{ico("check", "s tick")}{e(x)}</button>'
    segs = "".join(seg_b(x) for x in metrics)
    if o.get("product"):
        segs += f'<span class="sr" id="{p}-na-d">Not applicable while one product is picked.</span>'
    if o.get("loading"):
        body = f'<div class="chart-sk">{skel(240, "100%")}</div>'
        return f"""<section class="sec" aria-labelledby="{p}-s3-h">{H(3, "Activity over time", "sh", f"{p}-s3-h")}
{panel(f'<div class="ctrlrow"><div class="seg" role="group" aria-label="Metric">{segs}</div></div>{body}')}</section>"""
    cur = o.get("cur", CUR)
    prev = o.get("prev", PREV)
    start = o.get("start", W_FROM)
    step = o.get("step", 1)
    n_ = len(cur)
    labels = []
    every = o.get("label_every", 7)
    for i in range(n_):
        day = start + timedelta(days=i * step)
        if (i % every == 0 and n_ - 1 - i >= every // 2 + 1) or i == n_ - 1:
            cls = "last" if i == n_ - 1 else ("thin" if (i // every) % 2 else "")
            labels.append((i, o.get("xfmt", lambda x: d(x))(day), cls))
    legend_cur = o.get("legend_cur", f"{d(W_FROM)} to {d(W_TO)}, per day")
    legend_prev = o.get("legend_prev", f"Previous period, {d(P_FROM)} to {d(P_TO)}")
    extra_leg = o.get("extra_legend", "")
    leg = f"""<ul class="legend">
  <li><span class="sw col" aria-hidden="true"></span>{e(legend_cur)}</li>
  {f'<li><span class="sw line" aria-hidden="true"></span>{e(legend_prev)}</li>' if o.get("show_prev", True) else ""}
  {extra_leg}
</ul>"""
    total_line = o.get("total_line", f'<p class="ctotal"><span class="num">{n(sum(v for v in cur if v))}</span> product page views in this period. <span class="num">{n(sum(v for v in prev if v))}</span> in the previous period.</p>')
    table = ""
    if o.get("table"):
        rows = []
        for i in range(n_):
            day = start + timedelta(days=i * step)
            pv = prev[i]
            cv = cur[i]
            rows.append(f'<tr><th scope="row">{d(day)}</th><td class="num">{"Not measured" if cv is None else cv}</td><td class="num">{"Not measured" if pv is None else pv}</td></tr>')
        table = f"""<div class="tw" role="region" aria-labelledby="{p}-ct-cap" tabindex="0">
  <table class="ct" style="min-width:24rem"><caption id="{p}-ct-cap" class="sr">Product page views per day</caption>
  <thead><tr><th scope="col">Day</th><th scope="col" class="num">This period</th><th scope="col" class="num">Previous period, same day number</th></tr></thead>
  <tbody>{"".join(rows[:10])}<tr><td colspan="3" class="more">20 more days</td></tr></tbody></table></div>"""
    view = "table" if o.get("table") else "chart"
    toggle = f'<button class="btn btn-secondary btn-compact" type="button" aria-pressed="{"true" if view == "table" else "false"}">Show as table</button>'
    inner = f"""<div class="ctrlrow">
  <div class="seg" role="group" aria-label="Metric">{segs}</div>
  {toggle}
</div>
{total_line}
{leg if view == "chart" else ""}
{chart(p, cur, prev, labels, o) if view == "chart" else table}
{o.get("chart_after", "")}"""
    return f"""<section class="sec" aria-labelledby="{p}-s3-h">
  {H(3, "Activity over time", "sh", f"{p}-s3-h")}
  <p class="sdesc">One measure at a time. The grey mark on each day is the previous period's count for the same day, on the same scale. A day we could not measure is a gap, never a zero.</p>
  {panel(inner)}
</section>"""


# ------------------------------------------------------------------ section 4: products


def sort_th(label, active=False, desc=True, num=True):
    cls = ' class="num"' if num else ""
    aria = f' aria-sort="{"descending" if desc else "ascending"}"' if active else ""
    arrow = ico("dn" if desc else "up", "xs") if active else '<span class="arr-sp" aria-hidden="true"></span>'
    return f'<th scope="col"{cls}{aria}><button class="sortb" type="button">{e(label)}{arrow}</button></th>'


def s4(p, o):
    if o.get("loading"):
        return f"""<section class="sec" aria-labelledby="{p}-s4-h">{H(3, "Products", "sh", f"{p}-s4-h")}
{panel("".join(f'<div class="skrow">{skel(16, "36%")}{skel(16, "10%")}{skel(16, "10%")}{skel(16, "10%")}</div>' for _ in range(3)))}</section>"""
    sel = o.get("product")
    cmp_ = o.get("compare", True)
    rows = []
    allp = o.get("products", PRODUCTS)
    big = len(allp) > LIST_CAP
    shown_rows, tail = paged(allp, o.get("shown", LIST_CAP), lambda r: r[1], 5, "product", "products", "no views")
    for name, v, pv, pr, ppr, c, pc in shown_rows:
        selected = name == sel
        rows.append(f"""<tr{' class="sel"' if selected else ""}>
  <th scope="row"><button class="rowpick" type="button" aria-pressed="{"true" if selected else "false"}">{e(name)}</button>{'<span class="sub">Showing only this product</span>' if selected else ""}</th>
  <td class="num" data-l="Views">{n(v)}</td><td class="num" data-l="Integration page views">{n(pr)}</td><td class="num" data-l="Outbound clicks to you">{n(c)}</td>
  <td class="chgc" data-l="Change in views">{change_text(v, pv, cmp_)}{frm(pv, cmp_)}</td>
</tr>""")
    table = f"""<div class="tw" role="region" aria-labelledby="{p}-pt-cap" tabindex="0">
<table class="ct stk" style="min-width:44rem">
  <caption id="{p}-pt-cap" class="sr">Products, with views, integration page views and outbound clicks in this period</caption>
  <thead><tr>{sort_th("Product", num=False)}{sort_th("Views", True)}{sort_th("Integration page views")}{sort_th("Outbound clicks to you")}<th scope="col">Change in views</th></tr></thead>
  <tbody>{"".join(rows)}{tail}</tbody>
</table></div>
<p class="tfoot">Select a product to narrow the whole page to it. An integration page counts once for each of your products on it, so this column adds up to more than your total.{f" Totals, the chart and the CSV always cover all {len(allp)} products." if big else ""}</p>"""
    tools = tbl_search(p, "ps", f"Search {len(allp)} products") if big else ""
    return f"""<section class="sec" aria-labelledby="{p}-s4-h">
  {H(3, "Products" + count_tag(len(shown_rows), len(allp)) if big else "Products", "sh", f"{p}-s4-h")}
  {panel(tools + table)}
</section>"""


LIST_CAP = 10
MORE_STEP = 25


def count_tag(shown, total):
    return f'<span class="sr">,</span> <span class="hcount">{min(shown, total)} of {total:,}</span>'


def tbl_search(p, key, placeholder):
    return f"""<div class="tsearch" role="search">
  <label class="sr" for="{p}-{key}">{e(placeholder)}</label>
  {ico("search", "s")}
  <input class="field" id="{p}-{key}" type="search" placeholder="{e(placeholder)}">
</div>"""


def paged(rows, shown, views, cols, one, many, none_words):
    """Ruled 2026-12-15. Ten rows or fewer: every row, no controls. More: the top rows by
    the active sort, then "Show 25 more", then one folded line for the rows with no views."""
    if len(rows) <= LIST_CAP:
        return rows, ""
    active = [r for r in rows if views(r) > 0]
    idle = len(rows) - len(active)
    out = active[:shown]
    left = len(active) - len(out)
    tail = ""
    if left:
        step = min(MORE_STEP, left)
        tail += (f'<tr class="tmore"><td colspan="{cols}"><button class="btn btn-secondary btn-compact" type="button">Show {step} more</button>'
                 f'<span class="muted">{left:,} more {many if left != 1 else one} with views</span></td></tr>')
    if idle:
        tail += (f'<tr class="tfold"><td colspan="{cols}"><span><span class="num">{idle:,}</span> {many if idle != 1 else one} had {none_words} in this period.</span>'
                 f'<button class="link" type="button" aria-expanded="false">Show them</button></td></tr>')
    return out, tail


# ------------------------------------------------------------------ section 5: integrations


def s5(p, o):
    if o.get("loading"):
        return f"""<section class="sec" aria-labelledby="{p}-s5-h">{H(3, "Integrations", "sh", f"{p}-s5-h")}
{panel("".join(f'<div class="skrow">{skel(16, "44%")}{skel(16, "8%")}{skel(16, "8%")}{skel(16, "8%")}{skel(16, "8%")}</div>' for _ in range(5)))}</section>"""
    opened = o.get("open_pair")
    cmp_ = o.get("compare", True)
    pairs = o.get("pairs", PAIRS)
    sel = o.get("product")
    if sel:
        pairs = [x for x in pairs if sel in (x[0], x[1])]
    big = len(pairs) > LIST_CAP
    shown_rows, tail = paged(pairs, o.get("shown", LIST_CAP), lambda r: r[3], 7, "integration", "integrations", "no views by people")
    if tail and "tfold" in tail:
        tail = tail.replace(" in this period.</span>", " in this period. Their crawls still count in the totals.</span>")
    rows = []
    for i, (a, b, kind, v, pv, cr, af, to_you, shared, elsewhere) in enumerate(shown_rows):
        is_open = opened == i
        rid = f"{p}-pr{i}"
        clicks = to_you + elsewhere + shared
        if clicks == 0:
            rows.append(f"""<tr>
  <td class="disc"></td>
  <th scope="row"><span class="pair"><span>{e(a)}</span><span class="hair" aria-hidden="true"></span><span>{e(b)}</span></span><span class="sub">{e(kind)}</span></th>
  <td class="num" data-l="Views">{n(v)}</td><td class="num" data-l="Crawls">{n(cr)}</td><td class="num" data-l="Assistant fetches">{n(af)}</td><td class="num" data-l="Outbound clicks">0</td>
  <td class="chgc" data-l="Change in views">{change_text(v, pv, cmp_)}{frm(pv, cmp_)}</td>
</tr>""")
            continue
        rows.append(f"""<tr{' class="open"' if is_open else ""}>
  <td class="disc"><button class="ib" type="button" aria-expanded="{"true" if is_open else "false"}" aria-controls="{rid}">{ico("chev")}<span class="disc-l" aria-hidden="true">Where its clicks went</span><span class="sr">Outbound clicks for {e(a)} and {e(b)}</span></button></td>
  <th scope="row"><span class="pair"><span>{e(a)}</span><span class="hair" aria-hidden="true"></span><span>{e(b)}</span></span><span class="sub">{e(kind)}</span></th>
  <td class="num" data-l="Views">{n(v)}</td><td class="num" data-l="Crawls">{n(cr)}</td><td class="num" data-l="Assistant fetches">{n(af)}</td><td class="num" data-l="Outbound clicks">{n(clicks)}</td>
  <td class="chgc" data-l="Change in views">{change_text(v, pv, cmp_)}{frm(pv, cmp_)}</td>
</tr>""")
        detail = ""
        if is_open:
            detail = f"""<div class="xin split">
  <p class="xlead">{clicks} outbound clicks from this integration page, split by who owns the site the link leads to.</p>
  <dl class="splitdl">
    <div><dt>To you</dt><dd><span class="num big">{to_you}</span><span>Your own website and docs links. These count in "Outbound clicks to you".</span></dd></div>
    <div><dt>Shared</dt><dd><span class="num big">{shared}</span><span>A link AEC Integrations shows on this page that leads to Procore's listing. Shown beside yours, never added to it.</span></dd></div>
    <div><dt>Elsewhere</dt><dd><span class="num big">{elsewhere}</span><span>Procore's own website and docs links.</span></dd></div>
  </dl>
</div>"""
        rows.append(f'<tr class="xrow" id="{rid}"{"" if is_open else " hidden"}><td colspan="7">{detail}</td></tr>')
    empty_note = ""
    if o.get("zero_pairs"):
        empty_note = '<p class="tfoot">No integration page was viewed by a person in this period. Crawls still count, and they show here.</p>'
    table = f"""<div class="tw" role="region" aria-labelledby="{p}-it-cap" tabindex="0">
<table class="ct stk" style="min-width:54rem">
  <caption id="{p}-it-cap" class="sr">Integration pages that name one of your products, with views, crawls, assistant fetches and outbound clicks</caption>
  <thead><tr><th scope="col" class="disc"><span class="sr">Details</span></th>{sort_th("Integration", num=False)}{sort_th("Views", True)}{sort_th("Crawls")}{sort_th("Assistant fetches")}{sort_th("Outbound clicks")}<th scope="col">Change in views</th></tr></thead>
  <tbody>{"".join(rows)}{tail}</tbody>
</table></div>
{empty_note}
<p class="tfoot">Both page orientations count as one integration. Open a row to see where its outbound clicks went.{f" Totals, the chart and the CSV always cover all {len(pairs):,} integrations." if big else ""}</p>"""
    tools = tbl_search(p, "is", f"Search {len(pairs):,} integrations") if big else ""
    return f"""<section class="sec" aria-labelledby="{p}-s5-h">
  {H(3, "Integrations" + count_tag(len(shown_rows), len(pairs)) if big else "Integrations", "sh", f"{p}-s5-h")}
  <p class="sdesc">Every integration page that names one of your products. Buyers often meet you here first, so it carries the same weight as your product pages.</p>
  {panel(tools + table)}
</section>"""


# ------------------------------------------------------------------ section 6: crawlers and discovery

CRAWL_DISCLAIMER = ("A crawl is one request for one of your pages by an automated client. It does not mean the page "
                    "was indexed, used to train a model, or cited in an answer.")


def crawl_block(p, o):
    if o.get("fail_crawls"):
        return f"""<div class="sub-block">{H(4, "Crawls by purpose", "bh", f"{p}-cr-h")}
<p class="disc-box">{CRAWL_DISCLAIMER}</p>
{load_fail(p, "Crawl counts", "Dec 9, 2026, 00:48 UTC")}
<div class="stale">
<div class="tw" role="region" aria-labelledby="{p}-cr-cap" tabindex="0"><table class="ct" style="min-width:30rem"><caption id="{p}-cr-cap" class="sr">Crawls by purpose, from Dec 9</caption>
<thead><tr><th scope="col">Purpose</th><th scope="col" class="num">Crawls</th></tr></thead>
<tbody>{"".join(f'<tr><th scope="row">{e(pu)}</th><td class="num">{n(c - 6 if c > 10 else c)}</td></tr>' for pu, c, _, _ in CRAWLS)}</tbody></table></div></div>
</div>"""
    if o.get("no_purpose"):
        named = CRAWLS_BY_NAME[:-1]
        other = CRAWLS_BY_NAME[-1][1]
        mx = max(c for _, c in named)
        rows = "".join(f'<tr><th scope="row">{e(nm)}</th><td class="barc">{meter(c, mx)}</td><td class="num">{n(c)}</td></tr>' for nm, c in named)
        rows += other_row(other, sum(c for _, c in CRAWLS_BY_NAME), 3, with_who=False)
        return f"""<div class="sub-block">{H(4, "Crawls by crawler", "bh", f"{p}-cr-h")}
<p class="disc-box">{CRAWL_DISCLAIMER}</p>
<p class="inline-note">{ico("alert", "s")}<span><strong>Purpose not available yet.</strong> We cannot yet tell search indexing from AI training or assistant fetches, so this lists the crawlers we name, one by one. Everything else is one "Other" line.</span></p>
{share_strip(p, sum(c for _, c in named), other)}
<div class="tw" role="region" aria-labelledby="{p}-cr-cap" tabindex="0"><table class="ct" style="min-width:30rem"><caption id="{p}-cr-cap" class="sr">Crawls by crawler name</caption>
<thead><tr><th scope="col">Crawler</th><th scope="col" class="barc"><span class="sr">Share</span></th><th scope="col" class="num">Crawls</th></tr></thead><tbody>{rows}</tbody></table></div>
{other_parts(p, other)}
</div>"""
    crawls = o.get("crawls", CRAWLS)
    named, other = crawls[:-1], crawls[-1][1]
    mx = max([c for _, c, _, _ in named] + [1])
    total = sum(c for _, c, _, _ in crawls)
    rows = []
    for pu, c, who, note in named:
        extra = f'<span class="sub">{e(note)}</span>' if note else ""
        cls = ' class="hl"' if note else ""
        rows.append(f'<tr{cls}><th scope="row">{e(pu)}{extra}<span class="sub who-n">{e(who)}</span></th><td class="who">{e(who)}</td><td class="barc">{meter(c, mx)}</td><td class="num">{n(c)}</td></tr>')
    rows.append(other_row(other, total, 4))
    return f"""<div class="sub-block">{H(4, "Crawls by purpose", "bh", f"{p}-cr-h")}
<p class="disc-box">{CRAWL_DISCLAIMER}</p>
{share_strip(p, total - other, other)}
<div class="tw" role="region" aria-labelledby="{p}-cr-cap" tabindex="0"><table class="ct crt"><caption id="{p}-cr-cap" class="sr">Crawls by purpose</caption>
<thead><tr><th scope="col">Purpose</th><th scope="col" class="who">Crawlers</th><th scope="col" class="barc"><span class="sr">Share</span></th><th scope="col" class="num">Crawls</th></tr></thead><tbody>{"".join(rows)}</tbody></table></div>
<p class="tfoot">The bars compare the named groups with each other. Other is left out of the bars so it does not flatten them. Its count is exact. AI crawler history starts Sep 9, 2026.</p>
{other_parts(p, other)}
</div>"""


def share_strip(p, named, other):
    """Named crawlers against Other, as one honest part-to-whole bar. Other is the larger
    part in production, so it is shown at its true size here, once, and never hidden."""
    total = named + other
    if total == 0:
        return ""
    pn = 100 * named / total
    po = 100 - pn
    share = round(po / 10) * 10
    words = {80: "about four in five", 70: "about seven in ten", 90: "about nine in ten", 60: "about three in five", 50: "about half"}.get(share, f"about {share}%")
    return f"""<div class="share">
  <p class="share-t"><span class="num">{n(named)}</span> of <span class="num">{n(total)}</span> crawls came from crawlers we name. The rest, {words}, came from the many we do not, and sit in "Other".</p>
  <div class="share-bar" aria-hidden="true"><span class="sn" style="width:{pn:.1f}%"></span><span class="so" style="width:{po:.1f}%"></span></div>
  <ul class="share-leg" aria-hidden="true"><li><span class="sw col"></span>Named crawlers {n(named)}</li><li><span class="sw oth"></span>Other {n(other)}</li></ul>
</div>"""


def other_row(other, total, cols, with_who=True):
    pct = 0 if total == 0 else round(100 * other / total)
    who = f'<td class="who">{e(OTHER_WHO)}</td>' if with_who else ""
    return (f'<tr class="oth"><th scope="row">Other<span class="sub">{"" if with_who else OTHER_WHO + ". "}{pct}% of all crawls. Too large to share the bars.</span></th>'
            f'{who}<td class="barc"><span class="nobar">Not on this scale</span></td><td class="num">{n(other)}</td></tr>')


def other_parts(p, other):
    """Admin only. Vendors never see this table, here or in the CSV."""
    parts = OTHER_PARTS
    if other != sum(c for _, _, c in parts):
        # Rescale to the state's Other count, keeping the order.
        tot = sum(c for _, _, c in parts) or 1
        parts = [(a, b, round(c * other / tot)) for a, b, c in parts]
        parts[0] = (parts[0][0], parts[0][1], parts[0][2] + other - sum(c for _, _, c in parts))
    mx = max([c for _, _, c in parts] + [1])
    rows = "".join(f'<tr><th scope="row">{e(a)}<span class="sub">{e(b)}</span></th><td class="barc">{meter(c, mx) if c else ""}</td><td class="num">{n(c)}</td></tr>' for a, b, c in parts)
    return f"""<div class="oponly a-only-b">
  <p class="optag">{ico("eye", "s")}<span><strong>Operator only.</strong> What is inside "Other". The vendor sees only the Other count, here and in the CSV.</span></p>
  <div class="tw" role="region" aria-labelledby="{p}-oth-cap" tabindex="0"><table class="ct otht"><caption id="{p}-oth-cap">What is in Other</caption>
  <thead><tr><th scope="col">Crawler or source</th><th scope="col" class="barc"><span class="sr">Share</span></th><th scope="col" class="num">Crawls</th></tr></thead>
  <tbody>{rows}<tr class="tot"><th scope="row">Other, total</th><td class="barc"></td><td class="num">{n(other)}</td></tr></tbody></table></div>
</div>"""


def breakdown(p, key, title, col, rows_, o):
    if o.get("withhold"):
        return f"""<div class="bd">{H(5, title, "bh2", f"{p}-{key}-h")}
<p class="withheld">Too few visits in this period to break down. Breakdowns show once a period has {PH20} or more arrivals. This one has {o.get("arrivals", 11)}.</p></div>"""
    if o.get("zero_people"):
        return f"""<div class="bd">{H(5, title, "bh2", f"{p}-{key}-h")}<p class="withheld">No visits by people in this period.</p></div>"""
    mx = max(v for _, v in rows_)
    trs = "".join(
        f'<tr><th scope="row">{e(k)}</th><td class="barc">{meter(v, mx) if v >= 5 else ""}</td><td class="num fl">{floor_cell(v)}</td></tr>'
        for k, v in rows_)
    # Ruled 2026-12-15: no total in the vendor host. A total would let a vendor subtract
    # the shown rows and recover a "fewer than 5" cell. The admin host may show one.
    trs += f'<tr class="tot a-only-r"><th scope="row">Total</th><td class="barc"></td><td class="num">{n(sum(v for _, v in rows_))}</td></tr>'
    return f"""<div class="bd">{H(5, title, "bh2", f"{p}-{key}-h")}
<div class="tw" role="region" aria-labelledby="{p}-{key}-cap" tabindex="0"><table class="ct bdt"><caption id="{p}-{key}-cap" class="sr">{e(title)}</caption>
<thead><tr><th scope="col">{e(col)}</th><th scope="col" class="barc"><span class="sr">Share</span></th><th scope="col" class="num">Arrivals</th></tr></thead><tbody>{trs}</tbody></table></div></div>"""


def sources_block(p, o):
    return f"""<div class="sub-block">{H(4, "Where visitors came from", "bh", f"{p}-src-h")}
<p class="bdesc">Arrivals by people, by the site their browser said they came from and by country. A source is what the browser reported, so it can be wrong. "Direct or not recorded" mixes typed addresses, bookmarks and browsers that send nothing.</p>
<div class="bdgrid">
{breakdown(p, "src", "Claimed source", "Source", o.get("sources", SOURCES), o)}
{breakdown(p, "cty", "Country", "Country", o.get("countries", COUNTRIES), o)}
</div>
<p class="tfoot a-only-b"><span class="mark">Vendor sees fewer than 5</span> marks a count under 5. The vendor page and its CSV show those cells as "fewer than 5". You see the exact count here, and a total row. The vendor gets no total, because it would reveal those cells.</p>
</div>"""


def search_block(p, o):
    mode = o.get("search", "off")
    if mode == "off":
        inner = f"""<div class="sc-off">
  <p><strong>Search engine data is not connected yet.</strong> When it is, this shows how often your pages appeared in Google and in Bing results, how often people clicked, and whether each page is indexed. Google and Bing are shown apart, never added together.</p>
  <p class="help">Nothing for you to do. AEC Integrations connects it for every listing.</p>
</div>"""
    elif mode == "fail":
        inner = load_fail(p, "Search engine data", "Dec 8, 2026")
    else:
        stale = mode == "stale"
        g_when = "Nov 28, 2026" if stale else "Dec 9, 2026"
        stale_note = ""
        if stale:
            stale_note = f'<p class="inline-note">{ico("clock", "s")}<span><strong>Google data is out of date.</strong> The last pull was Nov 28, more than 7 days ago. The figures below stop on Nov 26.</span></p>'
        def eng(name, imp, clk, pos, idx, when, lag):
            return f"""<section class="eng" aria-labelledby="{p}-{name[:2]}-h">
  {H(5, name, "bh2", f"{p}-{name[:2]}-h")}
  <dl class="engdl">
    <div><dt>Shown in results</dt><dd class="num">{imp}</dd></div>
    <div><dt>Clicks from results</dt><dd class="num">{clk}</dd></div>
    <div><dt>Average position</dt><dd class="num">{pos}</dd></div>
    <div><dt>Pages indexed</dt><dd>{idx}</dd></div>
  </dl>
  <p class="help">Last pulled {when}. {lag}</p>
</section>"""
        pages = [("Summit Model Coordination", "412", "9", "14.2", "Indexed"),
                 ("Summit Model Coordination and Procore", "296", "6", "11.8", "Indexed"),
                 ("Summit BIM (company)", "188", "4", "22.5", "Indexed"),
                 ("Summit Field Issues and Procore", "121", "2", "19.0", "Not indexed: crawled, not yet added")]
        prow = "".join(f'<tr><th scope="row">{e(a)}</th><td class="num">{b}</td><td class="num">{c}</td><td class="num">{d_}</td><td>{e(s)}</td></tr>' for a, b, c, d_, s in pages)
        inner = f"""{stale_note}
<div class="enggrid">
{eng("Google", "1,284", "23", "18.4", "11 of 14 pages", g_when, "Google's data runs 2 to 3 days behind.")}
{eng("Bing", "212", "4", "9.6", "12 of 14 pages", "Dec 8, 2026", "Bing reports by week.")}
</div>
<div class="tw" role="region" aria-labelledby="{p}-gp-cap" tabindex="0" style="margin-top:16px"><table class="ct" style="min-width:40rem"><caption id="{p}-gp-cap">Your pages in Google results</caption>
<thead><tr><th scope="col">Page</th><th scope="col" class="num">Shown</th><th scope="col" class="num">Clicks</th><th scope="col" class="num">Position</th><th scope="col">Index status</th></tr></thead><tbody>{prow}<tr><td colspan="5" class="more"><button class="link" type="button">Show all 9 pages and their top searches</button></td></tr></tbody></table></div>"""
    return f"""<div class="sub-block">{H(4, "Search engines", "bh", f"{p}-sc-h")}{inner}</div>"""


SUGGESTIONS = [
    ("Summit Model Coordination and Procore had 15 views. You have not confirmed its 3 data flows.", "Review the data flows"),
    ("Outbound clicks on Summit Field Issues and Procore go through Zapier, and your side of it has no docs link.", "Add a docs link"),
    ('Summit Coordinate had 2 views. Its "How teams use it" field is empty.', "Edit the product profile"),
]


def suggest_block(p, o):
    items = o.get("suggestions", SUGGESTIONS)
    if not items:
        return ""
    # Ruled 2026-12-15: the vendor host links each action. The admin host shows it as plain
    # text: an operator reading the vendor's page should not land in the vendor's editor.
    lis = "".join(
        f'<li>{ico("pen", "s")}<div><p>{e(t)}</p>'
        f'<a class="link v-only-b" href="#" target="_blank" rel="noopener">{e(a)}{NEW_TAB}</a>'
        f'<p class="a-only-b plain">Vendor action: {e(a)}</p></div></li>' for t, a in items)
    return f"""<div class="sub-block">{H(4, "Worth a look", "bh", f"{p}-sg-h")}
<ol class="sugg">{lis}</ol>
<p class="tfoot">Each one comes from the figures above. None of them changes where your listings rank, and we cannot promise they bring more visitors.</p>
</div>"""


def s6(p, o):
    if o.get("loading"):
        return f"""<section class="sec" aria-labelledby="{p}-s6-h">{H(3, "Crawlers and discovery", "sh", f"{p}-s6-h")}
{panel(f'{skel(18, "30%")}{skel(48, "100%", "mt16")}' + "".join(f'<div class="skrow">{skel(16, "30%")}{skel(16, "40%")}{skel(16, "8%")}</div>' for _ in range(4)))}</section>"""
    return f"""<section class="sec" aria-labelledby="{p}-s6-h">
  {H(3, "Crawlers and discovery", "sh", f"{p}-s6-h")}
  {panel(crawl_block(p, o))}
  {panel(sources_block(p, o))}
  {panel(search_block(p, o))}
  {panel(suggest_block(p, o)) if o.get("suggestions", SUGGESTIONS) else ""}
</section>"""


# ------------------------------------------------------------------ section 7: download and definitions

DEFS = [
    ("View", "One page load or in-site move to one of your pages by a person. Visits we judge to be automated are left out, and so are visits by AEC Integrations staff and by people signed in to your portal seats."),
    ("Your own visits", "We leave out visits by your team only while they are signed in. We cannot recognise your team when they are signed out, so those visits count."),
    ("Integration page view", "A view of a page about an integration that names one of your products. It counts once for each of your products on it, and once in your total."),
    ("Outbound click", "A click from one of our pages to another site, recorded only for visitors who accepted analytics. To you: your own site or docs. Shared: a link we show that leads to someone else. Elsewhere: everything else."),
    ("Crawl", "One request by an automated client. We name a few crawlers and group them by what they are for: search indexing (Google and Bing), AI search indexing, AI training and on-demand assistant fetch. Every other crawler is counted in Other. A crawl is not indexing, not inclusion in a model, and not a citation."),
    ("Assistant fetch", "A request an AI assistant made while answering someone's question. It is the closest thing we can see to an AI answer sending you a reader."),
    ("Previous period", "The same number of days just before the period shown. Changes are counts, never a percentage when the previous period is zero."),
    ("Unknown is not zero", "A day we could not measure is a gap in the chart. Zero means we measured and found nothing."),
    ("Before you claimed", 'Days before you claimed a listing are labelled "Before you claimed this listing". Growth after a claim is not caused by the claim.'),
    ("Automation filter", "We judge each visit with a set of checks. The checks are a heuristic. When they change, we date the change here and do not compare across it. Version 3 has applied since Oct 21, 2026."),
    ("Small groups", 'A source or country with fewer than 5 arrivals shows as "fewer than 5", here and in the CSV. These tables have no total row, because a total would reveal those cells.'),
    ("Dates and history", "Days are UTC days. This page keeps 400 days."),
]


def s7(p, o):
    dl = "".join(f'<div><dt>{e(k)}</dt><dd>{e(v)}</dd></div>' for k, v in DEFS)
    inner = f"""<div class="dlrow">
  <p>The CSV has one row per day per measure, and the dates, notes and definitions at the top, so it reads on its own.</p>
  <div class="btns"><button class="btn btn-secondary" type="button">{ico("down", "s")}Download CSV</button><button class="btn btn-secondary" type="button">{ico("print", "s")}Print report</button></div>
</div>
{H(4, "How we count", "bh", f"{p}-def-h")}
<dl class="defs">{dl}</dl>"""
    return f"""<section class="sec" id="{p}-defs" aria-labelledby="{p}-s7-h">
  {H(3, "Download and definitions", "sh", f"{p}-s7-h")}
  {panel(inner)}
</section>"""


# ------------------------------------------------------------------ the body


def head(p, o):
    return f"""<div class="phead">
  {H(2, "Performance", "ptitle", f"{p}-h")}
  <p class="pdesc">What attention your listings received and what visitors did next. Your own counts only, never compared with other companies.{"" if o.get("noent") else f' <a class="inlink" href="#{p}-defs">How we count</a>'}</p>
</div>"""


BASE_NOTES = [
    ("neutral", "Note", "Views leave out visits we judged to be automated. That judgement is a heuristic, so a few automated visits may remain and a few people may be left out."),
    ("neutral", "Note", 'Sources and countries with fewer than 5 arrivals show as "fewer than 5".'),
]


def body(p, o):
    if o.get("noent"):
        return noent(p, o)
    top = o.get("top", "")
    if o.get("zero"):
        sections = [s1(p, o), notes(o.get("notes", BASE_NOTES[:1])).replace("{p}", p), zero_block(p), s2(p, o), s5(p, o), s6(p, o), s7(p, o)]
    else:
        sections = [s1(p, o), notes(o.get("notes", BASE_NOTES)).replace("{p}", p), top, s2(p, o), s3(p, o), s4(p, o), s5(p, o), s6(p, o), s7(p, o)]
    busy = ' aria-busy="true"' if o.get("loading") else ""
    return f'<div class="perf"{busy}>{head(p, o)}{"".join(sections)}</div>'


def zero_block(p):
    return f"""<section class="card pcard zerocard" aria-labelledby="{p}-z-h">
  {H(3, "No recorded activity by people in this period", "zt", f"{p}-z-h")}
  <p>We measured every day from {d(W_FROM)} to {d(W_TO, True)} and found no views of your pages by people, and no outbound clicks. That is normal for a new listing. Crawlers did visit, and they are counted below.</p>
  <p>A complete profile gives a reader more to go on when they find you.</p>
  <a class="btn btn-secondary" href="#">Review your company profile</a>
</section>"""


def noent(p, o):
    connector = o.get("connector")
    if connector:
        txt = (f"<p>Performance reports on product listings: the pages buyers open to read about a product and its integrations. "
               f"{COMPANY}'s account holds a connector catalog only, so there is no product listing to report on.</p>"
               "<p>Your catalog and its integrations stay as they are in the rest of the portal.</p>")
        act = '<a class="btn btn-secondary" href="#">Go to Vendor Overview</a>'
    else:
        txt = ("<p>Performance shows the views, clicks and crawls your listings receive. It is part of the Insights plan. "
               "Your listings, your portal and your place in search results do not depend on it.</p>")
        act = '<div class="btns"><a class="btn btn-secondary" href="#">See plans</a><a class="link" href="#">Go to Vendor Overview</a></div>'
    return f"""<div class="perf">{head(p, o)}
<section class="card pcard noent" aria-labelledby="{p}-ne-h">
  {ico("lock")}
  <div>
    {H(3, "Performance is not part of your plan", "zt", f"{p}-ne-h")}
    {txt}
    {act}
  </div>
</section></div>"""


# ------------------------------------------------------------------ states

FIRST_SINCE = date(2026, 12, 4)


def first_state():
    cur = [None] * 24 + [1, 0, 2, 1, 0, 3]
    facts = [("Showing", f"{d(FIRST_SINCE)} to {d(W_TO, True)}"), ("Compared with", "Nothing yet"), ("Dates", "UTC days"),
             ("Measured since", d(FIRST_SINCE, True)), ("Last updated", "Dec 10, 2026, 00:52 UTC"),
             ("How we filter automation", "Version 3, since Oct 21, 2026")]
    top = f"""<section class="card pcard firstcard" aria-labelledby="first-h">
  {H(3, "Your first full report is ready on Jan 3, 2027", "zt", "first-h")}
  <p>We started measuring your listings on {d(FIRST_SINCE, True)}. Until there are 30 complete days, this page shows the days so far, with no comparison.</p>
</section>"""
    t = {"profile": (2, 0), "product": (7, 0), "pair": (3, 0), "clicks": (0, 0), "crawls": (57, 0), "assist": (1, 0)}
    return dict(top=top, cur=cur, prev=[None] * 30, show_prev=False, facts=facts, totals=t, compare=False,
                total_line='<p class="ctotal"><span class="num">7</span> product page views in 6 days.</p>',
                legend_cur="Dec 4 to Dec 9, per day", seams=[(24, "Measurement started Dec 4")], arrivals=9,
                notes=BASE_NOTES[:1], withhold=True, nc="No previous period yet.",
                products=[("Summit Model Coordination", 5, 0, 2, 0, 0, 0), ("Summit Field Issues", 2, 0, 1, 0, 0, 0), ("Summit Coordinate", 0, 0, 0, 0, 0, 0)],
                pairs=[(a, b, k, min(v, 1), 0, c // 6, 0, 0, 0, 0) for a, b, k, v, pv, c, af, ty, sh, el in PAIRS],
                crawls=[(pu, c // 7, w, nt) for pu, c, w, nt in CRAWLS], suggestions=[])


def zero_state():
    t = {"profile": (0, 0), "product": (0, 0), "pair": (0, 0), "clicks": (0, 0), "crawls": (183, 141), "assist": (0, 0)}
    return dict(zero=True, totals=t, zero_words="None recorded", zero_people=True, zero_pairs=True,
                pairs=[(a, b, k, 0, 0, c // 2, 0, 0, 0, 0) for a, b, k, v, pv, c, af, ty, sh, el in PAIRS],
                crawls=[("Search indexing", 24, "Googlebot 15, Bingbot 9", ""), ("AI search indexing", 3, "OAI-SearchBot 2, Claude-SearchBot 1", ""),
                        ("AI training", 8, "GPTBot (OpenAI) 5, ClaudeBot (Anthropic) 3", ""),
                        ("On-demand assistant fetch", 0, "None recorded", ASSIST_NOTE),
                        ("Other", 148, OTHER_WHO, "")],
                suggestions=[])


def small_state():
    t = {"profile": (3, 2), "product": (9, 6), "pair": (4, 4), "clicks": (1, 0), "crawls": (162, 150), "assist": (2, 0)}
    cur = fit(series(3, 30, 0, 1, False), 9)
    prev = fit(series(4, 30, 0, 1, False, start=P_FROM), 6)
    return dict(totals=t, cur=cur, prev=prev, withhold=True,
                notes=[BASE_NOTES[0], ("neutral", "Note", f"Small numbers. With fewer than {PH20} views in a period, this page shows counts only: no percentages and no breakdowns by source or country.")],
                total_line='<p class="ctotal"><span class="num">9</span> product page views in this period. <span class="num">6</span> in the previous period.</p>',
                products=[("Summit Model Coordination", 6, 4, 3, 3, 1, 0), ("Summit Field Issues", 3, 2, 1, 1, 0, 0), ("Summit Coordinate", 0, 0, 0, 0, 0, 0)],
                pairs=[(a, b, k, [2, 1, 0, 1, 0, 0, 0][i], [1, 1, 1, 1, 0, 0, 0][i], c // 3, [1, 0, 0, 0, 0, 0, 0][i], [1, 0, 0, 0, 0, 0, 0][i], 0, 0) for i, (a, b, k, v, pv, c, af, ty, sh, el) in enumerate(PAIRS)],
                crawls=[(pu, c * 2 // 5, w, nt) for pu, c, w, nt in CRAWLS],
                suggestions=SUGGESTIONS[2:])


def degraded_state():
    cur = list(CUR)
    for i in (11, 12, 13):
        cur[i] = None
    notes_ = BASE_NOTES + [("attention", "Caveat", "3 days, Nov 21 to Nov 23, were measured with part of our recording down. They are marked in the chart and left out of the comparison.")]
    leg = '<li><span class="sw hatch" aria-hidden="true"></span>Not fully measured</li>'
    return dict(cur=cur, bands=[(11, 13, "gap")], band_text=["Not fully measured"], notes=notes_, extra_legend=leg,
                total_line=f'<p class="ctotal"><span class="num">{sum(v for v in cur if v)}</span> product page views on the 27 days fully measured. <span class="num">58</span> in the previous period.</p>',
                totals={**TOTALS, "product": (sum(v for v in cur if v), 58)})


def long_state():
    weeks = 57
    rnd = random.Random(9)
    cur = []
    for i in range(weeks):
        base = 3 + i * 0.5
        cur.append(max(0, int(base + rnd.randint(-3, 4))))
    start = date(2026, 8, 6)
    # weekly bins, Mondays. claim Oct 20 2026 is week 10; seam Nov 18 week 14.
    facts = [("Showing", "Aug 6, 2026 to Sep 9, 2027"), ("Compared with", "Not compared: the period is the whole history"),
             ("Dates", "UTC days, shown by week"), ("Measured since", "Jul 14, 2026"), ("Earliest available", "Aug 6, 2026"),
             ("You claimed this listing", "Oct 20, 2026"), ("Last updated", "Sep 10, 2027, 00:51 UTC"),
             ("How we filter automation", "Version 4, since Nov 18, 2026. Version 3 before it.")]
    notes_ = [BASE_NOTES[0], ("attention", "Caveat", "How we filter automation changed on Nov 18, 2026. Counts on either side of that date are not compared."),
              ("neutral", "Note", "Days before Aug 6, 2026 are no longer kept on this page.")]
    leg = ('<li><span class="sw pre" aria-hidden="true"></span>Before you claimed this listing</li>'
           '<li><span class="sw seam" aria-hidden="true"></span>How we filter automation changed</li>')
    t = {"profile": (512, 0), "product": (1906, 0), "pair": (1240, 0), "clicks": (231, 0), "crawls": (11536, 0), "assist": (196, 0)}
    return dict(period="Custom", **{"from": "Aug 6, 2026", "to": "Sep 9, 2027", "earliest": "Aug 6, 2026"},
                facts=facts, notes=notes_, cur=cur, prev=[None] * weeks, show_prev=False, start=start, step=7,
                label_every=8, xfmt=lambda x: x.strftime("%b %Y"), bands=[(0, 10, "pre")],
                band_text=["Before you claimed this listing"], seams=[(15, "Filter changed")], extra_legend=leg,
                legend_cur="Product page views per week", compare=False, totals=t, nc="The whole history. Not compared.",
                total_line='<p class="ctotal"><span class="num">1,906</span> product page views in 57 weeks. No previous period: the window is the whole history kept.</p>',
                products=[("Summit Model Coordination", 1302, 0, 896, 0, 158, 0), ("Summit Field Issues", 561, 0, 402, 0, 70, 0), ("Summit Coordinate", 43, 0, 9, 0, 3, 0)],
                pairs=[(a, b, k, v * 27, 0, c * 28, af * 30, ty * 25, sh * 20, el * 24) for a, b, k, v, pv, c, af, ty, sh, el in PAIRS],
                crawls=[(pu, c * 28, w, nt) for pu, c, w, nt in CRAWLS], search="on")


def drill_state():
    sel = "Summit Model Coordination"
    return dict(product=sel, open_pair=0, table=True, facts=None,
                total_line='<p class="ctotal"><span class="num">48</span> product page views of Summit Model Coordination in this period. <span class="num">37</span> in the previous period.</p>',
                totals={"profile": (19, 14), "product": (48, 37), "pair": (38, 26), "clicks": (6, 4), "crawls": (312, 290), "assist": (4, 2)},
                crawls=narrow_crawls([45, 8, 11, 4, 244]), suggestions=SUGGESTIONS[:1])


def narrow_crawls(counts):
    """The crawl groups for one product: same names, the state's counts."""
    whos = ["Googlebot, Bingbot", "OAI-SearchBot, Claude-SearchBot, PerplexityBot", "GPTBot (OpenAI), ClaudeBot (Anthropic)",
            "ChatGPT-User, Claude-User, Perplexity-User", OTHER_WHO]
    return [(pu, c, w, nt) for (pu, _, _, nt), c, w in zip(CRAWLS, counts, whos)]


def product_state():
    sel = "Summit Field Issues"
    cur = fit(series(21, 30, 0, 2), 21)
    prev = fit(series(22, 30, 0, 2, start=P_FROM), 19)
    return dict(product=sel, cur=cur, prev=prev,
                total_line=f'<p class="ctotal"><span class="num">21</span> product page views of {sel} in this period. <span class="num">19</span> in the previous period.</p>',
                totals={"profile": (19, 14), "product": (21, 19), "pair": (15, 9), "clicks": (3, 2), "crawls": (100, 98), "assist": (2, 1)},
                crawls=narrow_crawls([14, 3, 3, 2, 78]),
                sources=[("Google", 12), ("Direct or not recorded", 8), ("Bing", 4), ("procore.com", 3), ("linkedin.com", 2)],
                countries=[("United States", 17), ("Canada", 5), ("United Kingdom", 4), ("Australia", 2), ("Not recorded", 1)],
                suggestions=SUGGESTIONS[1:2])


# A large vendor, ruled 2026-12-15. Production today: the largest vendor has 24 products.
# This one has 100 products and 400 integrations, so every large-list control shows.
LG_A = ["Model", "Field", "Site", "Cost", "Bid", "Plan", "Clash", "Punch", "Survey", "Quantity",
        "Schedule", "Submittal", "Safety", "Asset", "Drawing", "Point Cloud", "Energy", "Structural", "MEP", "Takeoff"]
LG_B = ["Coordination", "Issues", "Review", "Tracker", "Viewer"]
LG_OTHER = ["Procore", "Autodesk Revit", "Bluebeam Revu", "Autodesk Construction Cloud", "Acumatica", "Navisworks",
            "Oracle Primavera P6", "Microsoft Teams", "Trimble Connect", "Egnyte", "Sage Intacct", "SharePoint",
            "Autodesk Civil 3D", "Tekla Structures", "Microsoft Project", "Smartsheet", "Box", "Dropbox", "Zapier", "Power BI"]
LG_KIND = ["Native integration", "Reachable through Zapier", "Native integration, an add-in", "Buildable with the API"]


def large_data():
    rnd = random.Random(77)
    names = [f"Summit {a} {b}" for b in LG_B for a in LG_A]
    rnd.shuffle(names)
    prods = []
    for i, nm in enumerate(names):
        if i < 47:
            v = max(1, int(1400 * (0.86 ** i)) + rnd.randint(0, 6))
            pv = max(0, v + rnd.randint(-v // 4 - 1, v // 4 + 1))
            pr = int(v * rnd.uniform(0.4, 0.9))
            prods.append((nm, v, pv, pr, max(0, pr + rnd.randint(-5, 5)), int(v * rnd.uniform(0.03, 0.09)), 0))
        else:
            prods.append((nm, 0, rnd.choice([0, 0, 0, 1, 2]), 0, 0, 0, 0))
    prods = [(a, b, c, d_, e_, f, max(0, f + rnd.randint(-3, 3))) for a, b, c, d_, e_, f, _ in prods]
    prods.sort(key=lambda r: -r[1])
    pairs = []
    k = 0
    for i in range(400):
        a = names[i % 100]
        b = LG_OTHER[(i * 7 + i // 100) % len(LG_OTHER)]
        if i < 188:
            v = max(1, int(300 * (0.965 ** i)) + rnd.randint(0, 4))
            pv = max(0, v + rnd.randint(-v // 3 - 1, v // 3 + 1))
            ty = int(v * rnd.uniform(0.02, 0.06)); sh = rnd.randint(0, 2); el = int(v * rnd.uniform(0.01, 0.05))
        else:
            v = 0; pv = rnd.choice([0, 0, 1]); ty = sh = el = 0
        cr = rnd.randint(40, 260) if v else rnd.randint(3, 60)
        af = int(v * rnd.uniform(0, 0.02))
        pairs.append((a, b, LG_KIND[i % 4], v, pv, cr, af, ty, sh, el))
    pairs.sort(key=lambda r: -r[3])
    return prods, pairs


LG_PRODS, LG_PAIRS = large_data()


def large_state(shown=LIST_CAP, open_picker=False):
    cur = fit(series(31, 30, 160, 300), sum(r[1] for r in LG_PRODS))
    prev = fit(series(32, 30, 140, 280, start=P_FROM), sum(r[2] for r in LG_PRODS))
    pv_now = sum(r[3] for r in LG_PAIRS)
    pv_prev = sum(r[4] for r in LG_PAIRS)
    t = {"profile": (1240, 1104), "product": (sum(cur), sum(prev)), "pair": (pv_now, pv_prev),
         "clicks": (sum(r[5] for r in LG_PRODS), sum(r[6] for r in LG_PRODS)), "crawls": (48911, 46230), "assist": (214, 171)}
    crawls = [("Search indexing", 6120, "Googlebot 3,980, Bingbot 2,140", ""),
              ("AI search indexing", 1338, "OAI-SearchBot 702, Claude-SearchBot 391, PerplexityBot 245", ""),
              ("AI training", 1982, "GPTBot (OpenAI) 1,240, ClaudeBot (Anthropic) 742", ""),
              ("On-demand assistant fetch", 214, "ChatGPT-User 131, Claude-User 52, Perplexity-User 31", ASSIST_NOTE),
              ("Other", 39257, OTHER_WHO, "")]
    matches = [r for r in LG_PRODS if "Fie" in r[0] or "fie" in r[0]][:5]
    return dict(products=LG_PRODS, pairs=LG_PAIRS, shown=shown, totals=t, cur=cur, prev=prev, crawls=crawls,
                picker="open" if open_picker else "closed", product_count=len(LG_PRODS),
                picker_matches=[(r[0], r[1]) for r in matches],
                sources=[("Google", 1904), ("Direct or not recorded", 1210), ("Bing", 388), ("linkedin.com", 141), ("chatgpt.com", 96),
                         ("procore.com", 52), ("autodesk.com", 31), ("perplexity.ai", 4)],
                countries=[("United States", 2369), ("Canada", 402), ("United Kingdom", 371), ("Australia", 288), ("Germany", 166),
                           ("India", 104), ("Not recorded", 82), ("Netherlands", 41), ("Iceland", 3)],
                suggestions=[(f"{LG_PAIRS[0][0]} and {LG_PAIRS[0][1]} had {LG_PAIRS[0][3]:,} views. You have not confirmed its 3 data flows.", "Review the data flows"),
                             ('53 of your products had no views in this period. 41 of them have an empty "How teams use it" field.', "Open the product list"),
                             (f"{LG_PAIRS[3][0]} and {LG_PAIRS[3][1]} had {LG_PAIRS[3][3]:,} views, and your side of it has no docs link.", "Add a docs link")])


PARTIAL = dict(fail_crawls=True,
               notes=BASE_NOTES + [("attention", "Caveat", "Crawl counts did not load. That section shows its last figures, from Dec 9. The rest of the page is current.")])

STATES = [
    ("default", "Normal: a small vendor, last 30 days", {}),
    ("first", "First use", first_state()),
    ("zero", "Valid zero (the normal launch state)", zero_state()),
    ("small", "Small sample", small_state()),
    ("loading", "Loading", dict(loading=True, notes=[])),
    ("partial", "Partial failure", PARTIAL),
    ("degraded", "Degraded telemetry", degraded_state()),
    ("search-on", "Search engines connected", dict(search="on")),
    ("search-stale", "Search engines stale", dict(search="stale")),
    ("no-purpose", "Crawl purpose unavailable", dict(no_purpose=True)),
    ("long", "Long history (400 days, custom range)", long_state()),
    ("drill", "A product selected, a pair opened, the chart as a table", drill_state()),
    ("product", "One product selected: everything narrows except company profile views", product_state()),
    ("large", "Large vendor: 100 products, 400 integrations, product picker open", large_state(open_picker=True)),
    ("large-more", 'Large vendor, "Show 25 more" pressed once on both tables', large_state(shown=LIST_CAP + MORE_STEP)),
    ("noent", "No entitlement (low priority)", dict(noent=True)),
    ("noent-connector", "No entitlement, connector-only vendor (low priority)", dict(noent=True, connector=True)),
]


def strip():
    sopts = "".join(f'<option value="{k}">{e(t)}</option>' for k, t, _ in STATES)
    return f"""<div class="wf-strip" role="region" aria-label="Wireframe controls">
  <span class="t">AECI-939 wireframe</span>
  <label>Host <select id="wf-host"><option value="vendor">Vendor portal: /vendor/{SLUG}/performance</option><option value="admin">Admin: /admin/vendors/:id?tab=insights</option></select></label>
  <label>State <select id="wf-state">{sopts}</select></label>
  <span class="wf-label" id="wf-label"></span>
</div>"""


SCRIPT = """<script>
(function () {
  var q = new URLSearchParams(location.search);
  var host = q.get('host') === 'admin' ? 'admin' : 'vendor';
  var state = q.get('state') || 'default';
  var root = document.documentElement;
  if (q.get('strip') === '0') root.dataset.strip = 'off';
  root.dataset.host = host;
  var bodies = document.querySelectorAll('[data-state-body]');
  var chosen = null;
  bodies.forEach(function (b) { if (b.getAttribute('data-state-body') === state) chosen = b; });
  if (!chosen) { chosen = bodies[0]; state = chosen.getAttribute('data-state-body'); }
  var slot = document.querySelector('[data-slot="' + host + '"]');
  var node = chosen.content.cloneNode(true);
  if (host === 'admin') {
    node.querySelectorAll('[data-hl]').forEach(function (h) {
      var lvl = Math.min(6, parseInt(h.getAttribute('data-hl'), 10) + 1);
      var nh = document.createElement('h' + lvl);
      for (var i = 0; i < h.attributes.length; i++) nh.setAttribute(h.attributes[i].name, h.attributes[i].value);
      nh.innerHTML = h.innerHTML;
      h.replaceWith(nh);
    });
  }
  slot.appendChild(node);
  var hs = document.getElementById('wf-host'), ss = document.getElementById('wf-state');
  hs.value = host; ss.value = state;
  document.getElementById('wf-label').textContent = chosen.getAttribute('data-title');
  function go() { var u = new URLSearchParams(location.search); u.set('host', hs.value); u.set('state', ss.value); location.search = u.toString(); }
  hs.addEventListener('change', go); ss.addEventListener('change', go);
  // The current tab scrolls into view in a tab row that scrolls sideways.
  document.querySelectorAll('.tabs ul, .vtabs').forEach(function (row) {
    var c = row.querySelector('[aria-current]');
    if (c && row.scrollWidth > row.clientWidth) row.scrollLeft = c.offsetLeft - 24;
  });
  // Disclosure rows and toggles work, so the wireframe can be clicked through.
  document.addEventListener('click', function (ev) {
    var b = ev.target.closest('.ib[aria-controls]');
    if (b) {
      var open = b.getAttribute('aria-expanded') !== 'true';
      b.setAttribute('aria-expanded', String(open));
      var r = document.getElementById(b.getAttribute('aria-controls'));
      if (r) { r.hidden = !open; if (r.previousElementSibling) r.previousElementSibling.classList.toggle('open', open); }
      return;
    }
    var s = ev.target.closest('.seg button');
    if (s) { s.parentElement.querySelectorAll('button').forEach(function (x) { x.setAttribute('aria-pressed', String(x === s)); }); }
  });
  // The screenshot script reads the full height from here (src/shoot.sh).
  window.addEventListener('load', function () { root.setAttribute('data-h', String(root.scrollHeight)); });
})();
</script>"""


def page():
    tpls = "".join(
        f'<template data-state-body="{k}" data-title="State: {e(t)}">{body("pf", o)}</template>\n' for k, t, o in STATES)
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Performance · {COMPANY} · wireframe (AECI-939) | AEC Integrations</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Atkinson+Hyperlegible+Next:ital,wght@0,400..700;1,400..700&family=Source+Serif+4:opsz,wght@8..60,400;8..60,600&display=swap">
<!--
  Wireframes for the vendor Performance page (AECI-939, docs/VENDOR_PERFORMANCE_SPEC.md §5).
  GENERATED by src/build.py from mock-up 11's shared CSS and src/perf.css. Edit those, then rebuild.
  ?host=vendor|admin picks the frame, ?state= the state, ?strip=0 hides the controls.
  Vendor: the Summit BIM preview fixture. Counterparts: real catalog products. Counts: invented.
-->
<style>
{CSS}</style>
</head>
<body>
<svg width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false">
{WORDMARK}{ICONS}</svg>
{strip()}
{HEADER}
<main id="main" tabindex="-1">
{VENDOR_FRAME}
{ADMIN_FRAME}
</main>
{FOOTER}
{tpls}
{SCRIPT}
</body>
</html>
"""


out = HERE.parent / "performance.html"
out.write_text(page())
print("wrote", out)
