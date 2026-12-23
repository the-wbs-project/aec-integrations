# Local tracing — agent-queryable OTel traces in `wrangler dev`

Since **wrangler 4.118.0**, `wrangler dev` captures OpenTelemetry traces for every local
Worker invocation with no SDK, no config, and no code change. `workerd` auto-instruments
handler lifecycle, outbound `fetch()`, and **binding calls (KV, R2, Queues, Workflows, and a
`hyperdrive_connect` span per database connection)**; Miniflare assembles them into a SQLite-backed trace store and exposes a
**read-only SQL endpoint** over the Local Explorer API.

This repo pins **wrangler ^4.170.0** (^4.123.0 since AECI-548), which additionally brings batched trace
writes (4.120.0 — lower per-request overhead) and the improved Local Explorer Observability
views, including trace lookup by ID (4.119.0).

**Why it matters here.** The debug loop for a 500 used to be: add a `console.log` → rebuild →
re-curl → read text. With tracing you query the runtime directly.

**The database since the Postgres move (AECI-2631, DRAFT pending AECI-2600).** The API Worker
reaches Postgres through its `HYPERDRIVE` binding over a TCP socket. The runtime traces only the
connection, as a `hyperdrive_connect` span with no attributes. It does not trace statements, so
the D1-era `d1_*` spans with `db.query.text` are gone. Two records replace them:

- **The query log in the `logs` table.** `apps/api/src/db/query-log.ts` writes a
  `Starting DB Query` and a `Finished DB Query` line for every statement, with its text cut to
  160 characters, its `outcome` and its `duration_ms`. Bound values are never logged. The one
  exception is the `GET /api/health` probe, which writes no lines (AECI-2418). Recipes 2, 4 and
  5 read it.
- **The Postgres server log.** A failing statement is logged there with its full text, by
  Postgres's default `log_min_error_statement = error`. `pnpm --filter @aeci/api db:local-pg
  status` prints the log path (`docs/local-dev.md` §1a).

> **Dev-only.** These traces live in the dev process, are wiped when it exits, and are never
> shipped anywhere. They are unrelated to the PostHog production pipes — see
> `docs/OBSERVABILITY.md`.

---

## 1. Getting the endpoint URL — never hardcode 8787

Cloudflare's blog post and docs use `http://localhost:8787`. **That is wrong for this repo.**
`pnpm dev:agent` auto-scans for a free SSR/API port pair starting at **8790/8789**; only
`pnpm dev:conductor` pins **8788/8787**, and that pair belongs to the human's workspace.
Querying `8787` from an agent workspace reads *someone else's* dev server.

**Primary source — wrangler prints it.** When the dev session is running inside a coding
agent, each Worker prints its own hint on boot with the port it actually bound:

```
apps/web dev:preview: Wrangler detected this dev session is running in an AI agent.
apps/web dev:preview: The Local Explorer API is available at http://localhost:8790/cdn-cgi/local/explorer/api
apps/api dev:preview: The Local Explorer API is available at http://localhost:8789/cdn-cgi/local/explorer/api
```

`scripts/dev-launch.sh` also prints the pair it chose. If a port race forced a retry, the last
such line is the live pair (`docs/local-dev.md` §3.1):

```
▶ dev:agent → SSR http://localhost:8790  ·  API :8789 (proxied via http://localhost:8790/api/*)
```

**Fallback — re-derive it** when the dev server was backgrounded and the banner has scrolled
away:

```bash
lsof -nP -iTCP -sTCP:LISTEN | grep workerd   # the two ports this workspace owns
```

The canonical path is **`/cdn-cgi/local/explorer/api`**. The older `/cdn-cgi/explorer/api`
from the blog post still resolves (wrangler 4.117.0 added a transparent rewrite), but prefer
the canonical form.

---

## 2. Two Workers means two trace stores — verified

`pnpm dev:bound` (what both `dev:agent` and `dev:conductor` run) starts **two separate
`wrangler dev` processes** via `pnpm --parallel`. Two processes means two Miniflare
instances, and therefore **two independent trace stores on two different ports**:

| Store | Endpoint base | Contains |
|---|---|---|
| SSR Worker | `http://localhost:<WEB_PORT>/cdn-cgi/local/explorer/api` | `service = aeci-web` — the browser-facing request, the WC-4 gateway→`Renderer` hop, and the **outbound** `env.API` fetch |
| API Worker | `http://localhost:<API_PORT>/cdn-cgi/local/explorer/api` | `service = aeci-api` — the **inbound** API request, every `hyperdrive_connect` and KV span beneath it, and the query log |

**A request crossing the `env.API` service binding produces two traces, not one.** Trace
context does *not* propagate across the cross-process dev-registry hop. Verified by clearing
both stores, issuing a single `GET /api/health`, and reading back:

```
SSR store  trace_id = 00ac386e1a7901f930e00921497d3701
API store  trace_id = d670913dcb6708877cfab6cd280c6aae
```

So: **when you don't find what you expect, you are probably querying the wrong port.** Database
spans and the query log are always on the API store. Recipe 6 below joins the two halves.

---

## 3. Request and response shape

```bash
curl -sX POST "http://localhost:8789/cdn-cgi/local/explorer/api/local/observability/query" \
  -H 'Content-Type: application/json' \
  -d '{"sql":"SELECT service, name, outcome, duration_ms FROM spans WHERE parent_id IS NULL LIMIT 20"}'
```

Body is `{"sql": "...", "params": [...]}` (`params` binds `?` placeholders). The response is
the Cloudflare API envelope:

```jsonc
{
  "success": true,
  "errors": [],
  "messages": [],
  "result": {
    "columns": ["service", "name", "outcome", "duration_ms"],
    "rows": [["aeci-api", "GET", "ok", 540]]
  }
}
```

**`rows` are positional arrays, not objects** — zip them against `result.columns`. A rejected
query comes back as `{"success": false, "errors": [{"code": 10131, "message": "..."}]}` with
HTTP 400.

There is one mutation, useful for isolating a repro:

```bash
curl -sX POST "http://localhost:8789/cdn-cgi/local/explorer/api/local/observability/clear"
```

### A tiny helper

Most of this file's recipes are easier to read through a formatter. Drop this anywhere
(it is not checked in — deliberately, per AECI-548 scope):

```python
# /tmp/q.py — usage: python3 /tmp/q.py 8789 "SELECT ..."
import json, sys, urllib.request
port, sql = sys.argv[1], sys.argv[2]
req = urllib.request.Request(
    f"http://localhost:{port}/cdn-cgi/local/explorer/api/local/observability/query",
    data=json.dumps({"sql": sql}).encode(), headers={"Content-Type": "application/json"})
d = json.load(urllib.request.urlopen(req))
if not d.get("success"):
    print("ERROR:", json.dumps(d["errors"])); raise SystemExit(1)
r = d["result"]
print(" | ".join(r["columns"]))
for row in r["rows"]:
    print(" | ".join("" if v is None else str(v)[:70] for v in row))
```

---

## 4. Schema

```sql
spans(trace_id TEXT, span_id TEXT, parent_id TEXT, service TEXT, name TEXT, kind TEXT,
      start_ms INTEGER, duration_ms INTEGER,   -- NULL while the span is still open
      outcome TEXT, error TEXT, attributes BLOB, created_at TEXT,
      PRIMARY KEY (trace_id, span_id))

logs(trace_id TEXT, span_id TEXT, seq INTEGER, ts_ms INTEGER, level TEXT,
     message TEXT, operation TEXT, created_at TEXT,
     PRIMARY KEY (trace_id, seq))
```

A trace is the root span (`parent_id IS NULL`) plus its subtree. Request-level facts — HTTP
status, CPU/wall time, trigger — live on the **root span's `attributes`**.

`kind` values seen in this repo: `http` (handler invocations), `fetch` (outbound requests,
including the `env.API` binding call and the telemetry `ctx.waitUntil` forwards to PostHog),
`span` (`hyperdrive_connect`), `kv` and `queue`.

`hyperdrive_connect` carries no attributes. Its `duration_ms` is about one second even when
`/api/health` reports a 38 ms database round trip, so it measures the socket's life, not the
connect. Do not read it as query time.

### Reading `attributes`

`attributes` is **JSONB** — wrap it in `json()` first. Attribute keys contain dots, so the
JSON path segment must be quoted or SQLite reads it as a nested path:

```sql
-- correct
json_extract(json(attributes), '$."http.response.status_code"')
-- WRONG: parses as $.http → .response → .status_code, silently returns NULL
json_extract(json(attributes), '$.http.response.status_code')
```

Attributes worth knowing:

| Attribute | On | Value |
|---|---|---|
| `url.full`, `http.request.method` | `http`, `fetch` | Request line |
| `http.response.status_code` | `http`, `fetch` | **The real status** |
| `faas.invocation_id` | `http` | Distinguishes the WC-4 gateway span from the `Renderer` span |
| `error.type` | any | **The failure message** |

### ⚠️ Failures do not land in `spans.outcome` / `spans.error`

This is the single biggest trap. A request that returned **HTTP 500 because a query threw**
still records `outcome = 'ok'` and `error = NULL` on **every** span, and no span carries an
`error.type`. Checked 2026-12-23 with the `products` table renamed away: the 500's spans were
`GET`, two `fetch` and one `hyperdrive_connect`, all `ok`. The failure shows in three places:

- the root span's `http.response.status_code` attribute, `500`;
- the query log line, `"outcome":"error"`, and the `Unhandled error in /api/products` line in
  `logs`;
- the Postgres server log, `ERROR: relation "products" does not exist` plus the statement.

So filter on `$."http.response.status_code"` and read `logs`. **A `WHERE outcome <> 'ok'` query
returns zero rows and looks like "no failures".**

### Guardrails

- `SELECT` / `WITH` only, **one statement**, no embedded `;` (a single trailing `;` is fine).
- A keyword blacklist rejects `INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|PRAGMA|ATTACH|VACUUM|
  ANALYZE|BEGIN|COMMIT|…`; quoted strings and comments are stripped before the check, so
  `WHERE name LIKE '%DELETE%'` is fine but an unquoted alias `AS create` is not.
- Every statement runs inside a transaction that is always rolled back — the real read-only
  barrier.
- At most **10,000 rows** per response.

---

## 5. Recipes

Substitute your own ports; `8790` = SSR, `8789` = API in these examples. Recipes 1, 2 and 6 were
re-run against a Postgres-backed `pnpm dev:agent` session on 2026-12-23, and so were the sample
outputs of recipes 3 and 4. Recipe 5 ran in that session too, but no domain write was made, so
it found only exempt page-view writes.

### 1. Last failed invocations

Catches both a non-2xx status and a swallowed error deeper in the trace.

```sql
SELECT r.trace_id,
       json_extract(json(r.attributes), '$."http.request.method"')       AS method,
       json_extract(json(r.attributes), '$."url.full"')                  AS url,
       json_extract(json(r.attributes), '$."http.response.status_code"') AS status,
       r.duration_ms,
       (SELECT substr(l.message, 1, 120)
          FROM logs l
         WHERE l.trace_id = r.trace_id AND l.level = 'error'
         ORDER BY l.seq
         LIMIT 1)                                                        AS first_error
FROM spans r
WHERE r.parent_id IS NULL
  AND (json_extract(json(r.attributes), '$."http.response.status_code"') >= 400
       OR r.outcome <> 'ok'
       OR EXISTS (SELECT 1 FROM logs l
                   WHERE l.trace_id = r.trace_id AND l.level = 'error'))
ORDER BY r.start_ms DESC
LIMIT 10
```

```
trace_id                         | method | url                                        | status | duration_ms | first_error
a7640c653482b9d70d0be810b0673995 | GET    | http://localhost:8789/api/products?limit=1 | 500    | 1008        | ["Unhandled error in /api/products:","Error: Failed query: select \"products\"…
```

### 2. Slowest database statements in one request

The query log, not a span. `message` is a JSON array whose first element holds the fields.

```sql
SELECT json_extract(message, '$[0].query_id')              AS id,
       json_extract(message, '$[0].op')                    AS op,
       json_extract(message, '$[0].outcome')               AS outcome,
       json_extract(message, '$[0].duration_ms')           AS ms,
       substr(json_extract(message, '$[0].sql'), 1, 60)    AS sql_head
FROM logs
WHERE trace_id = '<TRACE_ID>' AND message LIKE '%Finished DB Query%'
ORDER BY ms DESC
LIMIT 10
```

```
id | op      | outcome | ms | sql_head
6  | connect | ok      | 5  |
8  | query   | error   | 4  | select count(*) from "products" where "products"."hidden_at"
7  | query   | error   | 1  | select "products"."id", "products"."slug", "products"."name"
```

`op = 'connect'` is the lazy connect before the first statement. A `Starting DB Query` line
with no matching `Finished` line is a statement still waiting. Drop the `trace_id` predicate to
rank across the whole session.

### 3. Every span in one trace, as a tree

```sql
WITH RECURSIVE tree(span_id, parent_id, name, kind, duration_ms, depth, ord) AS (
  SELECT span_id, parent_id, name, kind, duration_ms, 0, start_ms
    FROM spans WHERE trace_id = '<TRACE_ID>' AND parent_id IS NULL
  UNION ALL
  SELECT s.span_id, s.parent_id, s.name, s.kind, s.duration_ms, t.depth + 1, s.start_ms
    FROM spans s JOIN tree t ON s.parent_id = t.span_id
   WHERE s.trace_id = '<TRACE_ID>'
)
SELECT printf('%s%s', substr('                ', 1, depth * 2), name) AS span,
       kind, duration_ms
FROM tree ORDER BY depth, ord
```

```
span                 | kind  | duration_ms
GET                  | http  | 1008
  hyperdrive_connect | span  | 1003
  fetch              | fetch | 990
  fetch              | fetch | 995
```

Statements do not appear in the tree. Recipe 2 lists them.

### 4. Console output for a trace

`console.*` from the Worker is captured in `logs` — you can read logs that already exist
without re-running anything.

```sql
SELECT l.seq, l.level, s.name AS span, l.message
FROM logs l
LEFT JOIN spans s ON s.trace_id = l.trace_id AND s.span_id = l.span_id
WHERE l.trace_id = '<TRACE_ID>'
ORDER BY l.seq
```

```
seq | level | span | message
0   | info  | GET  | [{"message":"Starting DB Query - …","query_id":6,"op":"connect","sql":""}]
1   | info  | GET  | [{"message":"Finished DB Query …","query_id":6,"op":"connect","sql":"","outcome":"ok","duration_ms":5}]
…
5   | error | GET  | ["Unhandled error in /api/products:","Error: Failed query: select \"products\".\"id\", …"]
```

### 5. The audit-row invariant (§26.1)

Every state-changing write must carry its `audit_log` insert in the **same** transaction as the
mutation (`runBatch`). With no batch span, check it from the query log: a write request whose
log has a mutation but no `insert into "audit_log"` breaks the rule.

```sql
SELECT trace_id,
       SUM(json_extract(message, '$[0].sql') LIKE 'insert into "audit_log"%')     AS audit_rows,
       SUM(json_extract(message, '$[0].sql') LIKE 'insert%'
           OR json_extract(message, '$[0].sql') LIKE 'update%'
           OR json_extract(message, '$[0].sql') LIKE 'delete%')                    AS writes,
       SUM(json_extract(message, '$[0].outcome') = 'error')                        AS failed
FROM logs
WHERE message LIKE '%Finished DB Query%'
GROUP BY trace_id
HAVING writes > 0
ORDER BY MAX(ts_ms) DESC
LIMIT 10
```

Log-class writes are exempt (ADR 0022's list), so a row for `page_views` alone is expected: on
2026-12-23 the only hits were page-view inserts and browser-report updates. Read `sql_head` from
recipe 2 before calling a row a violation. The log does not show transaction boundaries, so it
proves the audit row was written in the same request, not in the same transaction. The unit
specs over `runBatch` hold the transaction half.

### 6. Correlating the two Workers across `env.API`

The trace IDs differ, but the SSR Worker's **outbound `fetch` span** and the API Worker's
**root span** share `url.full` and overlap in `start_ms`. That is the join key.

Step 1 — on the **SSR** store, find the binding call:

```sql
SELECT trace_id, name, kind, duration_ms, start_ms,
       json_extract(json(attributes), '$."url.full"')                  AS url,
       json_extract(json(attributes), '$."http.response.status_code"') AS status
FROM spans
WHERE kind = 'fetch'
  AND json_extract(json(attributes), '$."url.full"') LIKE 'https://api/%'
ORDER BY start_ms DESC LIMIT 10
```

Step 2 — on the **API** store, match the URL and window:

```sql
SELECT trace_id, name, duration_ms, start_ms,
       json_extract(json(attributes), '$."url.full"')                  AS url,
       json_extract(json(attributes), '$."http.response.status_code"') AS status
FROM spans
WHERE parent_id IS NULL
  AND json_extract(json(attributes), '$."url.full"') = '<url from step 1>'
ORDER BY start_ms DESC LIMIT 5
```

One `GET /products/fixture-procore`, both halves:

```
SSR (:8790)  fetch  https://api/api/products/fixture-procore  200  17ms   start_ms 1786678922241
API (:8789)  GET    https://api/api/products/fixture-procore  200  532ms  start_ms 1786678922243
```

Two URL forms show up, and they are not interchangeable:

- The SSR `/api/*` **passthrough** forwards the request untouched, so the API root span's
  `url.full` is the browser-facing `http://localhost:<WEB_PORT>/api/...`.
- An SSR **resolver's** internal API call goes out as `https://api/api/...`.

Take the URL from step 1 rather than assuming which form applies.

---

## 6. Turning it off

Capture is on by default (wrangler 4.118.0+). Set `X_LOCAL_OBSERVABILITY=false` to disable
it — the upstream escape hatch for multi-process dev-registry setups, which is exactly what
`pnpm dev:bound` is:

```bash
DEV_SKIP_BUILD=1 X_LOCAL_OBSERVABILITY=false pnpm dev:agent
```

With capture disabled the query endpoint answers HTTP 404:

```jsonc
{"success": false, "errors": [{"code": 10130,
  "message": "Local observability is not enabled for this dev session."}], "result": null}
```

**Measured cost.** Measured on D1 before the Postgres move, not re-measured since.
`pnpm dev:agent`, warm, 20× `GET /api/health` (crosses the `env.API` binding and runs a
`SELECT 1`):

| | median | min |
|---|---|---|
| capture on | 6.1 ms | 4.2 ms |
| capture off | 4.0 ms | 3.0 ms |

≈2 ms per request, and boot time was indistinguishable. Trace writes have been batched since
wrangler 4.120.0, and the store held only ~120 span rows across a full manual exploration
session. The overhead is not something you need to manage — reach for the flag only if the
collector actually misbehaves.

`X_LOCAL_EXPLORER=false` disables the Local Explorer (UI **and** API) entirely.

---

## 7. Local traces vs. the production stack

| | Local tracing (this doc) | PostHog (`docs/OBSERVABILITY.md`) |
|---|---|---|
| Where | Inside the `wrangler dev` process | Deployed tiers |
| Lifetime | Wiped when the dev server exits | 7–15 day retention |
| Transport | None — never leaves the machine | HTTP intake, `ctx.waitUntil` |
| Content | Every span of every local request | Curated `aeci.*` metric catalog + gated logs |
| Configured by | Nothing — automatic | `wrangler.jsonc` vars. PostHog needs **no Worker secret at all** — the publishable `POSTHOG_PROJECT_KEY` is a committed var (AECI-640) |

Deployed tiers also run Cloudflare Workers traces since 2026-11-03, a separate record from this local
store. `docs/OBSERVABILITY.md` §Not a pipe: production traces and D1 query logs.
For CPU or memory on a deployed Worker, capture an on-demand profile instead.
`docs/OBSERVABILITY.md` §Not a pipe: on-demand profiling of a deployed Worker.

They are complementary, not alternatives. Do not add local-trace assumptions to a PostHog
dashboard, and do not expect a local span to explain deployed behaviour.

One overlap is worth knowing: because the telemetry forwards run through `ctx.waitUntil`, they
show up in local traces as **outbound `fetch` spans to the intake host**. That is a handy way to
confirm the §26.5 forwards actually fire without reading any vendor UI.

Which host you look for depends on which leg you are checking — during the ADR 0024 dual-run
both fire from the same request:

| Leg | Outbound span host | Status |
|---|---|---|
| PostHog (OTLP logs / metrics, events) | `us.i.posthog.com` | where this is going — the §26.5 forward re-targets here (§3.7) |

```sql
SELECT name, json_extract(json(attributes), '$."url.full"') AS url, duration_ms
FROM spans
WHERE kind = 'fetch'
  AND json_extract(json(attributes), '$."url.full"') LIKE '%posthog.com%'
ORDER BY start_ms DESC LIMIT 20;
```

Two reminders that bite here. **Run this against the API store** (`:<API_PORT>`) for an
API-Worker write — the two Workers keep separate trace stores. And a forward that failed still
records `outcome = 'ok'`; read `error.type` / `http.response.status_code` out of `attributes`
(§"Reading `attributes`") rather than filtering on `outcome`.

---

## References

- `AGENTS.md` §"Build and dev workflow" — the short version and the port rules
- `docs/OBSERVABILITY.md` — the production PostHog pipes
- [Local Explorer](https://developers.cloudflare.com/workers/local-development/local-explorer/) ·
  [Your agent can now debug Workers with local tracing](https://blog.cloudflare.com/local-tracing/)
- AECI-548
