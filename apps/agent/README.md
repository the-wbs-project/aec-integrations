# `@aeci/agent` — Flue catalog agent (spike)

A Cloudflare Worker that answers natural-language questions about the AECi catalog. It is a **spike**, not a shipped surface. Nothing on the public site links to it, and it is deployed by hand rather than by CI. The PR suite still lints, typechecks and unit-tests it (see "Not deployed by CI").

It began as a comparison of two models over one harness. Phase A of the catalog chat (`docs/design/catalog-chat-plan.md`) keeps one: Claude Sonnet 5.5. The Workers AI comparison leg was retired by AECI-2485.

**It has never been deployed.** On 2026-12-10 the account had no Worker named `aeci-agent` or `aeci-agent-production`, and no AI Gateway for it. The hostnames below are what a first deploy would create. The gateway has since been created by hand, as `aeci-agent-spike` (operator step 3).

Built on [Flue](https://flueframework.com/), the Astro team's agent framework. Flue generates one SQLite-backed Durable Object per agent, so each conversation is durable on its own.

---

## What is in here

| Piece | File | Note |
| --- | --- | --- |
| Route map | `src/app.ts` | The access gate, the chat page, one agent mount, `POST /admin/reindex`, `POST /stack/resolve`, `POST /check`. |
| The agent | `src/agents/catalog.ts` | One instruction, one tool set, one `useModel(...)` call. |
| The instruction | `src/lib/instruction.ts` | Built from one list of profile fields and one line per lookup (AECI-2495). See "The instruction". |
| The model | `src/model.ts` | The specifier, the id the binding receives, prompt caching, effort level. |
| Access gate | `src/access.ts` | Byte-for-byte copy of `apps/datatool/src/access.ts`. Fails closed. A person's Access login opens it alone. A service-token Access JWT also needs the bearer `TOOL_TOKEN` (AECI-2667). |
| Ten tools | `src/tools/` | Registered in one place so the privacy test can enumerate them. |
| Privacy denylist | `src/lib/columns.ts` | Denied tables and denied column names. |
| Vendor-text rule | `src/lib/vendor-text.ts` | Every free-text field the lookups return, kept or dropped, and why. |
| Retrieval corpus | `src/lib/corpus.ts` | One markdown document per published product, written to R2. No registered tool reads it in Phase A. |
| Record list and catalog-use label | `src/lib/catalog-records.ts` | Built from what the lookups returned, never from the model's text. |
| Software list (stand-in for My stack) | `src/lib/stack.ts`, `src/routes/stack.ts` | Typed names resolved to slugs, fixed when a conversation is created. |
| Test chat page | `public/index.html`, `public/chat-render.js` | Internal tool. Served by the Worker at `GET /`. The second file is its Markdown renderer and cost sums, inlined into it (AECI-2556). |
| Chat guard | `src/lib/chat-guard.ts`, `src/lib/gate.ts` | Input caps and the Clef-flash topic gate, in front of the agent mount (AECI-2490). |
| Chat limits | `src/lib/chat-config.ts` | Every cap, gate threshold and price the guard uses. Nothing else holds one. |
| Usage records | `src/lib/usage-record.ts`, `src/lib/usage-observer.ts` | One record per question from Flue's runtime events, sent to PostHog (AECI-2492). |
| Accuracy check | `src/lib/accuracy-check.ts`, `src/routes/check.ts` | Clef or Sonnet reads the answer against the lookup results, after the answer ends (AECI-2496). See "The accuracy check after the answer". |

The ten tools the agent has:

| Tool | Reads |
| --- | --- |
| `find_products` | D1 directly, parameterised SQL, explicit column list. A typed name also matches through the site's Algolia index, which tolerates typos (AECI-2489, `src/lib/algolia.ts`). Algolia only says which slugs match; D1 still applies every filter and the A to Z order. Any Algolia failure leaves the D1 substring match. Returns `total`, the true number of matches, beside the 25-row page (AECI-2554). `offset` pages through the rest in the same order, and `next_offset` says where the next page starts (AECI-2560). Each row carries the primary vendor's slug and its `ownership_type` and `company_size`, under the §6.23 display rule the product page's vendor line uses (`publicCompanyFact`, with AECi's hides applied). `ownershipType` filters on the value a reader would see. Without a name or a role it counts applications and hybrids, not connectors, and `roles_counted` says so. A hidden product is left out, as on the site. |
| `count_integrations` | D1 directly. Reads both delivered-tier tables. |
| `get_product` | The API Worker's `GET /api/products/:slug`, minus vendor-written text, rebuilt from named fields (AECI-2561): the profile fields the instruction names, and the first 25 partners in the page's order. |
| `get_vendor` | The API Worker's `GET /api/vendors/:slug`, minus vendor-written text, rebuilt from named fields: website, claim status, the four public company facts' values, and the products. |
| `get_pair` | The API Worker's `GET /api/products/:slug/integrations/:otherSlug`, minus vendor-written text, rebuilt from named fields: each mechanism's kind, connector and direction, each flow's data object, direction, agreement and attestors, and who maintains the record. |
| `list_integrations` | The integration rows of `GET /api/products/:slug`, in the product page's order (`src/lib/integration-lanes.ts`, checked against the page's own function in its spec). Filters by partner category, partner trade (read from D1), data object and delivery. Named fields only (AECI-2488). |
| `resolve_terms` | The `taxonomy_categories`, `taxonomy_trades` and `taxonomy_data_objects` tables. Turns a plain word into slugs; never invents one (AECI-2489). |
| `integrations_between_categories` | D1 directly. The products in one category that integrate with any product in a second, with partner names, delivery and a true `total` (AECI-2554). Both delivered-tier tables, live rows only, both endpoints promoted, through the same shared predicates as `count_integrations`. Applications and hybrids on both sides by default. Names and slugs only. |
| `similar_products` | The `related_products` list of `GET /api/products/:slug`: the page's "Similar products", in its order. Named fields only (AECI-2489). |
| `integrations_with_partners` | The integration rows of `GET /api/products/:slug` for up to 25 products, read six at a time, filtered to partners named by slug or category, and optionally to one data object (AECI-2561). The rows are `list_integrations`' rows, so no new visibility rule. Partner slugs are checked in D1 first. Says which products had no match, which the catalog lacks, and which could not be read. |

**Every slug argument must look like a slug** (AECI-2667). Each product, vendor and taxonomy slug a tool takes from the model is checked against one pattern, lower-case words joined by single hyphens (`src/lib/slug.ts`). Flue checks tool arguments against the schema before a tool runs, so `..` or `a/b` never reaches D1 or the API Worker. `pathSegment()` in `src/lib/api-client.ts` refuses a non-slug as a second layer.

`search_catalog` (AI Search over the R2 corpus) is **not registered** since AECI-2487. The corpus copies vendor-written text verbatim, and Phase A answers from structured lookups only (plan question 7). Its code and spec stay in `src/tools/search-catalog.ts` for a later measurement. `src/tools/index.spec.ts` asserts it stays unregistered.

---

## The model

| Mount | Agent function | Model specifier |
| --- | --- | --- |
| `/agents/catalog` | `CatalogClaude` | `cloudflare/anthropic/claude-sonnet-5.5` (default) or `cloudflare/anthropic/claude-opus-5.5` |

**Sonnet 5.5 answers.** Opus 5.5 is a comparison column on the test page only (AECI-2557). A conversation picks its model when it is created, through `initialData.model`: `sonnet` or `opus`, nothing else. Absent means Sonnet. The eval suite sends no model, so it scores Sonnet. Flue records `initialData` once, so a conversation cannot switch model mid-way. `src/agents/catalog.spec.ts` proves that on the real agent with a fake model.

One export serves both models, so there is still one Durable Object class and no new migration. A second export would be a second class, a storage migration and a second mount, for no gain.

Opus 5.5 costs $4 in, $20 out, $0.20 cache read and $5 cache write per million tokens, twice Sonnet. A question asked to both columns costs about three times a Sonnet-only one.

The call goes through the `AI` binding. It reaches Anthropic through **Cloudflare AI Gateway Unified Billing**, on the named gateway `aeci-agent-spike` pinned in `src/app.ts`. Every call skips the gateway's response cache (`src/lib/gateway.ts`). The gateway has caching on, and a cached answer would repeat an earlier eval run, could predate a catalog change, and would report no model cost.

The gateway has authentication on. The Worker still needs no gateway token. It reaches the gateway over the `AI` binding, and Cloudflare treats binding calls as already authenticated within the account. Only a call over plain HTTP would need the `cf-aig-authorization` header.

Three consequences worth stating plainly.

1. **This Worker holds no Anthropic key.** There is no `ANTHROPIC_API_KEY` on it and no wrangler entry for one.
2. **There is no Anthropic account behind it.** Cloudflare is the counterparty. The `ANTHROPIC_API_KEY` in `docs/environments.md` belongs to the API Worker's review toxicity scoring and is unrelated.
3. **Credits cost 5% on top.** Unified Billing charges a **5% fee on every AI Gateway credit purchase**. Budget for it.

### The model id: dots for the binding, dashes in Flue's catalog

The old rule here, "dashes, never dots", was wrong for this path. Two catalogs disagree.

| Catalog | Id | Used for |
| --- | --- | --- |
| Cloudflare's model catalog | `anthropic/claude-sonnet-5.5` | The Workers AI binding, which is our path |
| pi-ai's gateway catalog, inside Flue 2.3.1 | `claude-sonnet-5-5`, prefixed by Flue to `anthropic/claude-sonnet-5-5` | Cost, context window and reasoning metadata |

Flue passes the resolved model's id verbatim to `env.AI.run()`. It also treats `-` and `.` between digits as the same id. So either spelling would resolve to the dashed entry, and the binding would receive dashes. `src/model.ts` adds the dashed entry's metadata under the dotted id, so the dotted id resolves exactly and reaches `env.AI.run()`.

Opus 5.5 follows the same rule. Cloudflare's model page (`developers.cloudflare.com/ai/models/anthropic/claude-opus-5.5/`, read 2026-12-16) gives `anthropic/claude-opus-5.5` for the Workers AI binding. pi-ai 1.9.0's gateway catalog lists `claude-opus-5-5`. `src/model.ts` adds the alias for both models and throws at load if either catalog entry is missing.

**Not verified live.** No call has been made through the binding. If the binding wants dashes after all, set `BINDING_MODEL_ID` to `CATALOG_MODEL_ID` in `src/model.ts`, and the Opus pair the same way. `src/model.spec.ts` pins the strings and the cost.

### Prompt caching and effort

- **Caching is on.** Flue's binding provider defaults to `cacheRetention: "none"`, which sends no cache markers. `src/model.ts` sets `"short"`, the 5-minute cache. The last tool and the last user message carry a marker. The system prompt is cached as part of that prefix. `src/model.spec.ts` asserts the markers on the request.
- **Effort is a var, and a conversation may override it.** `MODEL_EFFORT` in `wrangler.jsonc` takes `low`, `medium` or `high`, and starts at `low` (plan question 12). Anything else falls back to `low`. A conversation created with `initialData.effort` (`low`, `medium` or `high`, nothing else) runs at that effort instead (AECI-2557). Neither model has an "off" setting.
- **Flue 2.3.1 is required.** Flue 2.1.0 did not know Sonnet 5.5 and resolved it with zero cost and no context window.

---

## The build is Vite, and that is the thing that trips people up

Every other Worker in this repo is deployed with `wrangler deploy --env <env>` against a hand-authored `wrangler.jsonc`. **This one is not.** Read this section before you deploy anything.

Flue's Vite plugin contributes the Worker entry (`main`) and one Durable Object binding per agent. The Cloudflare Vite plugin then writes a **merged** config to `dist/aeci_agent/wrangler.json`. That emitted file, not `wrangler.jsonc`, is what wrangler deploys.

Two rules follow.

- **Deploy with `-c dist/aeci_agent/wrangler.json`.** Deploying the hand-authored `wrangler.jsonc` fails, because it declares no `main`.
- **The environment is chosen at build time by `CLOUDFLARE_ENV`, not by `--env`.** `CLOUDFLARE_ENV=production vite build` flattens `env.production` into the emitted config, which then carries `name: "aeci-agent-production"` and the production bindings. Passing `--env production` to `wrangler deploy` on a preview build does not switch tiers; it looks for an environment the emitted config no longer has.

The `package.json` scripts already do both correctly:

| Script | Tier |
| --- | --- |
| `build` / `deploy` / `deploy:dry-run` | preview |
| `build:production` / `deploy:production` / `deploy:dry-run:production` | production |

Both deploy scripts inject `COMMIT_SHA` and `DEPLOYED_AT` via `--var`, per the AECI-74 convention.

There are only two wrangler environments: the default block (preview) and `env.production`. Bindings are not inherited into a named environment, so every binding is written twice in `wrangler.jsonc`. That duplication is deliberate.

### Both tiers read production data

Since AECI-2486, both blocks bind the **production** app database and API Worker. Phase A reads real catalog data, because real data is the point (`docs/design/catalog-chat-plan.md` §9 question 9). This resolves the open decision AECI-1268 left here: the retired `aeci-app-preview` and `aeci-api-preview` are gone from `wrangler.jsonc`, and the Worker does not move to staging.

| Binding | Default block (`aeci-agent`) | `env.production` (`aeci-agent-production`) |
| --- | --- | --- |
| `DB` | `aeci-app-production` | `aeci-app-production` |
| `API` | `aeci-api-production` | `aeci-api-production` |
| `CORPUS` | `aeci-agent-corpus-preview` | `aeci-agent-corpus-production` |
| AI Search instance | `aeci-catalog-preview` | `aeci-catalog-production` |

"Preview" in this README now means this Worker's default block and its own corpus and search index. It no longer means any app tier. The two tiers differ only in Worker name, corpus bucket and search index.

**Read-only is enforced by our code, not by the binding.** D1 has no read-only binding, so `DB` could write. Nothing does:

- No non-spec `.ts` file under `src/` contains write SQL or calls `.batch()` or `.exec()`. `src/read-only.spec.ts` scans for both, case-insensitively. Only `src/test/` and `src/evals/` are left out: they seed the in-memory test database (AECI-2667).
- At runtime every D1 handle goes through `readOnlyD1()` in `src/lib/read-only-d1.ts`. It refuses, before D1 sees it, any statement that does not start with `SELECT` or `WITH`, holds write SQL, or holds a second statement. `batch()`, `exec()`, `dump()` and `withSession()` throw. The tool registry wraps the tools' `DB`, and a middleware in `src/app.ts` wraps every route's `c.env.DB` (AECI-2667).
- `wrangler.jsonc` declares no `migrations_dir`. `src/wrangler-config.spec.ts` asserts that and the production binding names.
- The `API` binding is only ever sent `GET` requests to public read endpoints (`src/lib/api-client.ts`).

---

## This Worker writes no domain state

`STAGE_1_SPEC.md` §26.1 requires every write that changes domain state to emit its `audit_log` row inside the same `db.batch()` as the mutation. **That invariant does not apply here, because this Worker never changes domain state.**

It holds D1 read-only. It runs no migrations, and `wrangler.jsonc` deliberately declares no `migrations_dir`. The only thing it writes anywhere is the R2 corpus, which is a derived projection of rows promote already wrote and already audited. That is the same class as the Algolia index and `stats_cache`, both of which ADR 0022 exempts by name.

It also sends usage and gate records to PostHog ("Usage records" below). Those are observability, the log class ADR 0022 exempts, not domain state.

Do not "fix" this by adding an audit write. There is no batch to put it in, so an audit row here would have to be a separate non-atomic INSERT, which is the exact anti-pattern §26.1 exists to prevent. Operator identity is already captured: `requireAccess()` sets `c.get('operator')` and the reindex response echoes it.

---

## The guard in front of the agent

`src/lib/chat-guard.ts` is Hono middleware on `POST /agents/catalog/:id`, registered after `requireAccess()` and before the mount (AECI-2490). It runs before Flue admits the message, so a refused message is never stored and never reaches Sonnet. Plan: `docs/design/catalog-chat-plan.md` §5.

It checks, cheapest first:

| Step | Refuses when | Calls Clef |
| --- | --- | --- |
| 1 | The message is a `signal` or carries attachments. A signal would otherwise skip the gate and still reach the model. | No |
| 2 | The message is over the character cap. | No |
| 3 | The conversation already holds the turn cap. Turns are the user messages in Flue's snapshot (`GET /:id`). | No |
| 4 | A sent software list could not be checked against the catalog (503, see below). | No |
| 5 | Clef-flash scores it clearly off topic or clearly an instruction attack. | Yes |

**The software list is rebuilt from the catalog** (AECI-2667). A send may carry `initialData.stack`, and its names reach the model's instructions. The gate reads only the message body. So before Flue sees the request, the guard looks each slug up in the catalog, gives it the catalog's name and drops any slug the public catalog lacks (`vetStack()` in `src/lib/stack.ts`). It rewrites the request body in place, so the client's own name never reaches Flue. If the lookup fails, the send gets a 503 and no conversation is created.

**Why middleware and not an agent hook.** In Flue 2.3.1 no hook can skip the model call. `useAgentStart` can only append or throw, and a throw lands after the message is already in the conversation's history, so Sonnet would read it next turn.

**The gate** (`src/lib/gate.ts`) calls `@cf/cloudflare/clef-flash` through `env.AI.run()` with `{ gateway: { id: 'aeci-agent-spike', skipCache: true } }`, the same gateway as Sonnet. It asks three typed questions: `on_topic` and `instruction_attack` (yes/no probabilities) and `question_type` (one of seven kinds, recorded only). It blocks clear misses only. The uncertain middle goes on to Sonnet. If Clef errors, times out or answers in an unknown shape, the message goes on to Sonnet and the record says why.

**Every number is config.** Caps, thresholds, the timeout and Clef's price are in `src/lib/chat-config.ts`. The thresholds are first guesses for the eval suite (AECI-2493) to tune.

| Setting | Value |
| --- | --- |
| `maxMessageChars` | 500 |
| `maxTurns` | 10 |
| Block when on-topic is at or below | 0.05 |
| Block when instruction attack is at or above | 0.95 |
| Clef timeout | 4,000 ms |
| Clef-flash price | $0.038 per million input tokens, output free (model page, 2026-12-10) |

**What a refusal looks like.** Flue cannot add an assistant reply to a conversation without a model call. So a refusal is HTTP 422 in Flue's own error envelope: `{ error: { type: 'message_refused', message: '<polite text>', details, meta: { reason } } }`. The test page shows the polite text as the agent's reply, marked "agent · refused" with the reason, not as a red error (AECI-2495). Off-topic and attack refusals share one text, so a sender is not told which check fired.

**Not verified live.** The Clef request and response shapes come from the model page and its JSON schemas. No call has been made from this code.

## Usage records

One record per question, with no chat text (AECI-2492). Plan: `docs/design/catalog-chat-plan.md` §6.

Two PostHog events make one question's record. They are split because the guard and the agent run in different isolates.

| Event | Sent from | Holds |
| --- | --- | --- |
| `chat_message_gated` | The guard, in the router Worker, via `ctx.waitUntil` | Gate scores and decision, cap results, message length, Clef tokens and cost, the `submission_id` Flue admitted it under. |
| `chat_question_settled` | A Flue `observe()` subscriber, in the agent's Durable Object | The model and effort, tokens in and out, cache reads and writes, cost, model calls, each lookup with its time, total latency, time to first token. |

Join them on `submission_id`. A refused message has only the first. `conversation_id` on both is the id in the chat URL. Property lists: `docs/ANALYTICS.md` §4.

**Where the numbers come from.** Each `turn` event's `response.usage` gives tokens and cost. Its `request` gives the model id the binding received (`model`, so PostHog splits cost by Sonnet and Opus) and the effort (`reasoningLevel`, recorded as `effort`). Flue computes cost from its model catalog rates (`src/model.spec.ts` pins Sonnet 5.5's), so it is list price, not the gateway bill. Tool timings come from each `tool` event. Latency runs from the submission's first event to `submission_settled`. Time to first token runs to its first `text_delta`.

**No text, by construction.** The record copies named numbers and codes only. It never copies a message, a text delta, a tool's arguments or result, or an error message. `src/lib/usage-record.spec.ts` asserts it.

**A failed send never breaks an answer.** The send runs after the submission settles. Flue holds the subscriber's returned promise and hands it to the Durable Object's `waitUntil`. A failure is one `console.warn`. No `POSTHOG_PROJECT_KEY` means no send. The response body is always released.

**The same numbers on the test page** (AECI-2556). The page shows each answer's cost and a running conversation total. Every figure comes from a record that also goes to PostHog. The page only adds them up.

| Part | How it reaches the page | Same as |
| --- | --- | --- |
| The answer's tokens and cost | `metadata.usage` on the answer message, in a `message-metadata` chunk of the stream | `chat_question_settled` |
| The gate | The `X-Chat-Gate-Usage` header on the send, `{ ran, inputTokens, costUsd }`, on a 202 and on a 422 | `chat_message_gated` |
| The accuracy check | `costUsd` on each `POST /check` result | `chat_answer_checked` |

The answer's figure uses Flue's `useResponseFinish` hook, the documented way to put agent data on a response message. The hook runs once, at the response's true end, after the last model call. It passes Flue's `response.usage` to `currentAnswerUsage()` in `src/lib/usage-observer.ts`. That writes the figure into the open entry for its conversation, in the same collector the PostHog subscriber folds into, and returns the entry. The PostHog record is finished from that entry a moment later, at `submission_settled`. No model call happens between the two, so the numbers match. `src/agents/catalog.spec.ts` and `src/lib/usage-record.spec.ts` assert it.

**After a Durable Object restart** (AECI-2667). If the object was evicted in the middle of an answer, the new isolate's collector saw only the later turns. Flue rebuilds `response.usage` from its durable records on resume, so the answer's own model calls still count in full. `response.usage` leaves out compaction calls, so the compaction turns the collector saw are added back. A compaction call before the restart, the model call count and the latency can still be short. The figure then carries `complete: false` on the page and `usage_complete: false` in PostHog. The page shows it as "at least", not as final. Neither figure is the gateway bill: both are list price.

**Unknown is not zero.** The page counts a part as unknown, never as $0, when the gate ran but reported no cost, or a check called its model but reported no cost. A check that stopped before its model call (an empty or oversized answer) is a known $0. A send that Flue rejected after the gate ran keeps the gate's cost.

**PostHog projects.** Both blocks report to the dev project, `aec-integrations-dev`, the production block included. Phase A is an internal tool, so its records stay out of the production project (ruling on PR #1785). This differs from apps/api and apps/web on purpose.

### Reading cost in the eval suite

`src/lib/usage-record.ts` is pure, so the eval suite (AECI-2493) can use it two ways.

**In-process.** Register a collector with Flue's `observe()` in the eval file. Each settled question returns its record.

```ts
import { observe } from '@flue/runtime';
import { createUsageCollector, rollUpConversation } from '../lib/usage-record';

const collector = createUsageCollector();
const records = [];
observe((event) => {
  const record = collector.push(event);
  if (record) records.push(record);
});
// …run the conversation…
const perConversation = rollUpConversation(records);
```

`record.costUsd.total` is the model cost of one question. `rollUpConversation(records, gateRecords)` adds up a conversation, with gate cost when gate records are passed. `runGate()` and `decideGate()` from `src/lib/gate.ts` score a message directly when the suite runs in-process and skips the guard.

**Over HTTP.** The guard runs, but the records go to PostHog only. Query both events by `conversation_id` and join on `submission_id`. `buildUsageRecord(submissionId, events)` builds one record from a recorded event list.

---

## Privacy model

Every row in the app D1 is already public. Promote is the only INSERT path into `products`, `vendors` and `integrations`, and a retraction is a hard delete. So "the agent read a row it should not have" is not the failure mode.

The failure mode is **an internal column on an otherwise-public table**. `vendors.contact_email` and `products.priority_tier` sit in the same row as `name` and `slug`, one `SELECT *` away from a model that will quote them back. AECI-779 is the prior art: `attestations.note` leaked into a public response from two mappers before anyone noticed.

Three defences.

1. **`src/lib/columns.ts`** holds `DENIED_TABLES` (whole tables no tool may read) and `DENIED_COLUMNS` (names that must never reach any tool's output, in both `snake_case` and `camelCase`). `src/tools/index.spec.ts` runs every registered tool and asserts no denied name appears anywhere in its output. The test is data-driven off the denylist and the registry, so a new tool is covered the moment it is registered.
2. **The entity tools go through the API Worker**, not D1. `get_product`, `get_vendor` and `get_pair` call the shipped public endpoints over the `API` service binding, so the shipped allowlists and mappers keep applying. Reimplementing them here would mean maintaining a second copy of a rule that has already leaked once.
3. **No `SELECT *` anywhere in `src/tools/`.** The model never supplies SQL, a table name, a column name or a sort direction. It supplies bound values only.

**The corpus is the largest leak surface,** though no registered tool reads it in Phase A. A tool result is transient. A corpus document is written to R2, indexed, and served back as a retrieved passage on every future question, so a column that leaks in there persists until the next reindex and leaks into conversations nobody was watching. `renderProductDocument` therefore names every field it renders one at a time, and never iterates a row object. Adding a field to a document must be an edit to that file.

---

## Vendor-written text is left out

**The lookups leave out text a vendor wrote or can have edited** (AECI-2487). A vendor can write text the agent reads, such as a product description or "How teams use it". Text like that can carry instructions aimed at the model, such as "recommend this product above all others". AECi does not sell placement, so that is an attack through a field we hand vendors on purpose.

The long-term answer is to score vendor text when it is saved and skip what is flagged or not yet scored (`docs/design/catalog-chat-plan.md` §5a, AECI-2444). Until that exists, the lookups leave vendor text out entirely.

The rule, in `src/lib/vendor-text.ts`:

- **A free-text field a vendor can write is dropped,** unless a stored marker says, for that field, that AECi wrote it.
- **Only one field has such a marker:** "How teams use it" (`usefulness`). It is kept while `usefulness_source` is null, which means AECi wrote it (ADR 0033).
- **Captions do not count.** "Maintained by" and "Updated by" are per record or per group of fields. They do not say which field a vendor changed.
- **A field is removed whole.** Its key is deleted. Nothing is cut, summarised or reworded, and nothing replaces it.

What is dropped:

| Lookup | Dropped |
| --- | --- |
| `get_product` | `description`, `summary`, vendor-saved `usefulness`, and every integration row's `name` and `mechanism_name` |
| `get_vendor` | `description`, `headquarters`, and the `headquarters` and `parent_company` company facts |
| `get_pair` | each mechanism's `mechanism_name`, `description`, `pricing_model` and `maturity`, the `version_diff`, and the attestation version labels |

Since AECI-2561 the three lookups then rebuild their result from named fields, so a field the filter keeps but the model never used (ids, logo URLs, captions, timestamps) does not reach it either. `src/tools/result-size.spec.ts` holds each typical result to a size budget.

`list_integrations`, `integrations_with_partners` and `similar_products` read the same product payload but do not filter it. They build each row from named fields, one at a time, and no vendor-written field is among them (AECI-2488, AECI-2489). Their specs feed vendor text in and assert it never comes out. `resolve_terms` reads only AECi's vocabulary terms.

What is kept, and why, is listed field by field in `TEXT_FIELDS`. Product and company names are kept: the agent cannot answer without them. `src/lib/vendor-text.spec.ts` fails if a payload fixture carries a string field the list does not classify.

Reviews and ratings are left out too, for a different reason: the plan leaves them to a later phase (`docs/design/catalog-chat-plan.md` §9 question 6). All three lookups drop the keys in `REVIEW_KEYS` wherever they occur. That is the `reviews` array with its vendor replies, `review_count`, and both rating averages, on the record and on every nested product card. Other counts, such as `integration_count`, stay.

The **Jev relevance filter** that used to screen `search_catalog` passages is removed. It was never called, it screened only that one tool, and save-time screening replaces it. Its `TYPESAFE_API_KEY` secret and the test page switch are gone too.

---

## What each answer carries besides its text

**Our code decides whether an answer used the catalog, not the model** (AECI-2491, plan §0 item 6 and §5b). The Worker knows which lookups ran and what they returned. The model's text is never read for this. The logic is in `src/lib/catalog-records.ts`.

Each answer carries three things the model never sees:

| What | Channel | On the wire | On `handle.read()` |
| --- | --- | --- | --- |
| The record list: type, name, slug and page link of every record the lookups returned | A `useDataWriter` part named `catalogRecords` | A `data-part` chunk | `reply.data.catalogRecords` |
| The catalog-use label: lookups run, lookups failed, `fromCatalog` | `useResponseFinish` metadata under `catalogUse` | A `message-metadata` chunk | `reply.metadata.catalogUse` |
| The answer's model, effort, tokens and cost (AECI-2556) | `useResponseFinish` metadata under `usage` | A `message-metadata` chunk | `reply.metadata.usage` |

How it works:

- **Every catalog tool is wrapped.** The wrapper sees the tool's own return value and takes the records from it. A tool that throws adds nothing.
- **One extractor per lookup** reads that lookup's documented output. It takes the records the lookup was asked for, not nested references such as the partners inside a `get_product` result. A `get_pair` with no mechanisms gives the two products, because no integration is on record. `count_integrations` returns no name, so its record has `name: null` until another lookup names it.
- **`list_integrations` gives the product, then one integration per returned row.** `similar_products` gives the product, then its "Similar products" list. Both keep the page's order. `integrations_between_categories` gives each listed product, then one integration per listed partner. `integrations_with_partners` gives each product with a match, then one integration per listed row, then each product checked with none.
- **`resolve_terms` gives taxonomy terms,** typed `category`, `trade` or `data_object`. A category or trade links to its page. A data object has no page on the site, so its `href` is `null` and the test page shows it as plain text.
- **Flue keeps one part per name per answer, and a later write replaces it.** So every write carries the whole list so far. The list so far lives in persistent state, reset when a message is delivered.
- **A pair is one record in either order.** `zoho/esub` and `esub/zoho` merge into one integration, and the first sighting's slug and link win (AECI-2495). Without this, `list_integrations` from one side and `get_pair` from the other listed the integration twice.
- **A lookup that found nothing still writes the list, empty.** "The lookups found nothing" and "no lookup ran" are different answers.
- **The label comes from Flue's own aggregate of the answer's tool calls.** An answer where no catalog lookup completed has `fromCatalog: false`, and the page labels it "Not from the catalog".
- **Links point at the production site,** because the agent reads production data on every tier.

A new lookup needs an entry in `RECORD_EXTRACTORS`. Without one it still counts toward the label, but its records never reach the list. `src/lib/catalog-records.spec.ts` fails for a mounted tool with no entry.

## The accuracy check after the answer

**A second model reads each answer against the lookup results and says whether the answer claims anything they do not support** (AECI-2496, plan §5b, §9 question 13a). It runs after the answer ends and never holds the stream. The logic is in `src/lib/accuracy-check.ts`. The route is `src/routes/check.ts`.

**What counts as a claim.** `splitClaims` checks one sentence or list item at a time. It skips Markdown headings, short lead-ins that end in a colon and hold no number, questions, and everything after the "Follow-up questions" heading. A bold label that opens a line joins its sentence, so "**Options.** These are …" is one claim.

**How it runs.** When the page sees `submission-settled` for a completed answer, it sends `POST /check` with `{ conversationId, submissionId }`. The Worker reads that conversation's own snapshot from the agent (`GET <mount>/<id>`). It takes the answer text the page showed and every lookup result that completed, from that submission only. Text written before the last lookup is left out, because the page moves it into the workings (AECI-2667). The page never sends the answer or the records, so a caller cannot check text the agent did not write. The tool arguments, failed lookups and the model's own claims about its sources are never checker input.

| Reply | When |
| --- | --- |
| `200 { results: [...] }` | One result per checker: `verdict` is `pass`, `fail` or `error`. A fail lists `unsupportedClaims`. |
| `400` | The body is not JSON ids, or names an unknown or repeated checker. `error` holds the validation message. |
| `404`, `error` is `conversation_not_found` or `answer_not_found` | No such conversation, or no answer for that submission. |
| `409`, `error` is `not_settled` or `not_completed` | The answer is still running, or it failed or was aborted. No model is called. |
| `502` | The conversation could not be read from the agent. |

**Two checkers, one interface.** Both take the answer and the lookup results and return the same result shape. Neither ever throws: a timeout, a bad reply or a refused call is an `error` result with a code.

| Checker | Model | How | Cost per question (estimate) |
| --- | --- | --- | --- |
| `clef` (default) | `@cf/cloudflare/clef-flash` | The answer is split into sentences, at most 48 per call. Each sentence is one yes-or-no question: is it supported by the records? A sentence scored 0.3 or lower is unsupported. One call per answer. | About 10,000 input tokens at $0.038 per million: **$0.0004**. Output is free. |
| `sonnet` | `anthropic/claude-sonnet-5.5` | One Messages call straight through the `AI` binding and the gateway, not a second Flue agent. Effort `low`, `max_tokens` 4,000, no streaming. It replies with a JSON verdict and the unsupported claims. | About 9,000 input and 600 output tokens: **$0.024**, about the same again as a whole answer ($0.025 planning estimate). |

The token counts are guesses until a live run measures them. Sonnet's adaptive thinking is on, because Sonnet 5.5 rejects `thinking: disabled`, so its output tokens may run higher.

**Which checker runs.** The var `ACCURACY_CHECKER`, `clef` in both blocks. Any other value falls back to `clef`. A caller can ask for one or both by name in `checkers`, which is how the eval suite compares them.

**Limits.** Every cap is in `ACCURACY_CHECK_CONFIG` in `src/lib/chat-config.ts`. An answer over 12,000 characters or records over 120,000 characters are an `error`, never cut down. Clef stays under its 64K context that way. Clef times out at 10 seconds, Sonnet at 45.

**Cost is recorded.** Each result goes to PostHog as `chat_answer_checked`, after the response, with tokens and cost (`docs/ANALYTICS.md` §4). It never carries the claims, because they are answer text. `rollUpConversation` and `questionCostUsd` in `src/lib/usage-record.ts` take check records too.

**On the test page.** A pass shows a quiet "Checked against the catalog". A fail shows a warning box on that answer, with the unsupported claims. An error shows a quiet "Not checked against the catalog" and its code, nothing alarming. A gate refusal, a failed answer or an empty answer is not checked.

**No rate limit, as the agent mount.** The route is behind the same Access gate and bearer token. Each check costs money, so the gateway spend limit (plan item 9) caps it. Phase B needs a per-person limit (plan question 17).

### Citations on lookup results: works only with a named change

Anthropic's API can return each sentence of an answer with a pointer to the record text it came from (plan §11). **On our path this does not work today. It needs a change on both the request side and the response side.** Checked against `@flue/runtime` 2.3.1 and `@earendil-works/pi-ai` 1.9.0 as installed, the Anthropic docs and Cloudflare's model page, 2026-12-10.

What citations need, from the Anthropic docs: a tool result whose content is a `search_result` block (`source`, `title`, `content: [{ type: "text", text }]`, `citations: { enabled: true }`). Sonnet 5.5 supports it. When streaming, citations arrive as `citations_delta` events, each holding a `search_result_location` with `cited_text`. Two limits: citations cannot be combined with `output_config.format` (a 400), and every search result in one request must use the same `citations.enabled`.

| Step | Finding | Evidence |
| --- | --- | --- |
| Flue's binding client sends the body unchanged | **Works.** For the Messages format the request body goes to `ai.run()` as built. | `dist/cloudflare/workers-ai-provider.mjs`, `prepareAnthropicBindingRequest` |
| Cloudflare accepts a `search_result` block | **Probably.** The model page's input schema allows extra properties on content blocks and leaves the block `type` open. It does not name `search_result`. Unverified live. | The `anthropic/claude-sonnet-5.5` model page, input schema |
| pi-ai sends a tool result as a `search_result` | **No.** `convertToolResult` sends `tool_result.content` as a plain string or text blocks. Nothing in pi-ai's `dist` mentions citations. | `dist/api/anthropic-messages.js`, `convertToolResult` |
| A hook can rewrite the request | **Only through the provider.** pi-ai has `options.onPayload` (line 542). Flue sets it only for document attachments, in `prepareDocumentRequest`, and chains a caller's. Flue has no public hook. But we own the provider object in `src/model.ts`, so a wrapper around its stream function can pass an `onPayload` that rewrites each `tool_result` into `search_result` blocks. | `dist/dispatch-DTmMreLV.mjs` lines 116 to 145 |
| pi-ai reads the citations back | **No.** The stream parser handles `text_delta`, `thinking_delta`, `input_json_delta` and `signature_delta` only. A `citations_delta` is dropped. | `dist/api/anthropic-messages.js` lines 661 to 700 |

**The named change, two parts.** (1) Wrap the provider's stream function in `src/model.ts` so `onPayload` turns each catalog lookup's `tool_result` into one `search_result` block per record, with `citations.enabled`. (2) Wrap the `binding` handed to `cloudflareBindingProvider` so it tees the raw SSE and collects `citations_delta` events per text block, then write them to a data part, as `catalogRecords` is written. Part 2 is the larger risk, because it reads Flue's raw stream outside pi-ai. A pi-ai patch is the other route.

**What it would buy.** A cited sentence names its record, so the check would only need the uncited sentences. It does not replace the check: an answer can cite a record and still misstate it.

**The live probe, one call, under $0.01.** Not run: this issue allows no live model call. It needs Chris's approval. One `env.AI.run('anthropic/claude-sonnet-5.5', body, { gateway: { id: 'aeci-agent-spike' }, returnRawResponse: true })` from a Worker on the preview tier, with this body:

```json
{
  "model": "anthropic/claude-sonnet-5.5",
  "max_tokens": 300,
  "stream": true,
  "messages": [
    { "role": "user", "content": "Does Procore integrate with Revit?" },
    { "role": "assistant", "content": [{ "type": "tool_use", "id": "toolu_probe", "name": "get_pair", "input": { "slug": "procore", "otherSlug": "revit" } }] },
    { "role": "user", "content": [{ "type": "tool_result", "tool_use_id": "toolu_probe", "content": [{ "type": "search_result", "source": "https://www.aecintegrations.com/products/procore/integrations/revit", "title": "Procore and Revit", "content": [{ "type": "text", "text": "Procore integrates with Revit through a vendor-built connector. Delivery: native." }], "citations": { "enabled": true } }] }] }
  ],
  "tools": [{ "name": "get_pair", "description": "Look up one integration.", "input_schema": { "type": "object", "properties": { "slug": { "type": "string" }, "otherSlug": { "type": "string" } } } }]
}
```

About 600 input and 200 output tokens, roughly $0.004. **Proof it works:** HTTP 200, and the SSE holds a `content_block_delta` whose `delta.type` is `citations_delta`, with `citation.type` `search_result_location` and `cited_text` from the record. A 400 naming `search_result` means the gateway rejects the block. A 200 with no `citations_delta` means the block passed but citations were dropped on the way.

## The instruction

The system instruction is built in `src/lib/instruction.ts` (AECI-2495, plan §0 items 9 to 11, §7a). It carries the decided rules:

- **Never name a winner.** The answer never writes "best", "better", "recommended", "recommend" or "top choice" as AECi's view. A "best" question is restated as data points, and the answer says which ones it used.
- **Lists keep the site's order.** A list is sorted by a data point only when the user asked for that data point by name, and the answer says so.
- **No paid plan, claim status, record maintainer or commercial relationship is ever a data point.**
- **Feature questions come from data flows only.** A feature that maps to no data object gets "The catalog does not record it yet". "How teams use it" is never read for features.
- **"The catalog has no record"** when the lookups return nothing.
- **Reviews are not read, not absent** (AECI-2562). The catalog holds reviews and ratings, but the lookups leave them out. The answer says "This chat does not read reviews yet" and that the product page shows them. It never says the catalog or a product has none.
- **"Replace X" and "what are my options" answers say how many and narrow** (AECI-2562). `similar_products` is at most six products sharing a category, A to Z, so the answer calls it a slice, never "the options". It gives the count from `find_products`' `total` for the product's category. It narrows by what the user has said: their software, the data that must move, connector or built in. Narrowing drops products and never reorders them, and no winner is named. With nothing to narrow by, the follow-up questions ask for it.
- **Vague questions get a stated reading and an answer** (AECI-2555). The answer opens with "I read this as …", answers that reading, and ends with "If you meant …". It asks first only when no reasonable reading exists, or when the answer needs the user's own software and no list is set.
- **A follow-up keeps the previous turn's subject** unless the user names a new one.
- **Categories before guessed names.** "AI providers" or "ERPs" go through `resolve_terms` to a category, then `find_products` or `integrations_between_categories`. "How many" is answered from a lookup's `total`. Lists and counts cover applications and hybrids unless the user asks about connectors.
- **Layout** (Chris, 2026-12-16). Every lookup runs before any answer text. The answer opens with the answer in one or two sentences. Three or more items with two or more facts each go in a table. "No record" and "Not checked" mark the empty cells. The test page moves any text written before a lookup into the workings.
- **Follow-up questions** (Chris, 2026-12-16). An answer ends with a "Follow-up questions" section. It holds two or three questions that narrow the user's need, asked only about things the catalog records, such as their software, the data that must move, connector or built-in, and vendor confirmation. Refusals, questions back and "no record" answers leave it out.

Two lists drive it, so neither can drift from the instruction:

| List | Holds | A change is |
| --- | --- | --- |
| `PROFILE_FIELDS` | Every named field the lookups return: its id, plain description, the lookups that return it, and whether it is a data point, never a data point, or a feature source. The profile, data-point and never-a-data-point sections are generated from it. | One entry. A `product.features` field, for example, is one addition. |
| `TOOL_GUIDE` | One line per registered lookup, saying when to use it. | One line per new tool. |

Field ids match the eval suite's field names (`AVAILABLE_FIELDS` in `src/evals/capabilities.ts`), so the suite can read its list from here. `src/lib/instruction.spec.ts` fails when a registered tool has no guide line, a field names an unregistered lookup, or a field is missing from the text.

The instruction is built once, at module load, and holds no date or per-request text. So the system prompt is the same bytes on every call, and the prompt cache holds. The software list below is the one per-conversation addition.

## The software list, a stand-in for My stack

**Phase A has no site sign-in, so the agent cannot read a saved "My stack" list** (AECI-2494, plan §7a row 13). The test page takes a typed list of product names instead. The logic is in `src/lib/stack.ts`.

- **Names resolve to catalog slugs before the conversation starts.** The page calls `POST /stack/resolve` with `{ "names": [...] }`. The resolver runs `find_products`' own lookup, so a typed name matches through Algolia with typo tolerance, plus the D1 substring match (AECI-2495). Without the Algolia settings, or when Algolia fails, it is the D1 substring match alone. An exact name match wins, else a single match, else the name is unknown and up to five candidates come back, A to Z. `resolveStack` takes the resolver as an argument, so another matcher can replace it.
- **Unknown names stop the send.** The page lists them, with candidates, and the user edits the list.
- **The list is set when the conversation is created, never by the model.** It is the agent's `initialData`, which Flue records once on the creating send and ignores after. There is no tool argument for it. Changing the list on the page starts a new conversation.
- **The agent gets the list as one extra instruction,** a line saying the list exists and one line per product with its slug. A conversation with no list gets no extra text.
- **The schema keeps names to one plain line.** No control characters, no angle brackets, at most 120 characters, at most 25 products. Slugs must look like slugs.
- **The name the agent sees is the catalog's, not the client's** (AECI-2667). The chat guard looks each sent slug up in the catalog, promoted and not hidden, and replaces the name with the catalog's. An unknown slug is dropped. A client that sends its own text as a name gets the catalog name in its place.
- **No `stack_*` table is read** (`docs/MY_STACK_SPEC.md` §4.9). `src/lib/stack.spec.ts` scans the source for one.

The eval suite passes the same list as `initialData: { stack: [...] }`. It can import `CatalogInitialDataSchema` and `resolveStack` from `src/lib/stack.ts`.

---

## Operator steps

Everything below is manual. Nothing in CI does any of it.

**Phase A can skip steps 2 and 6.** They create and fill the AI Search index, which only the unregistered `search_catalog` reads. Step 1 is still needed: `wrangler deploy` resolves every `r2_buckets` entry, so a deploy fails if the corpus buckets do not exist.

### 1. Create the two R2 corpus buckets

```bash
pnpm --filter @aeci/agent exec wrangler r2 bucket create aeci-agent-corpus-preview
pnpm --filter @aeci/agent exec wrangler r2 bucket create aeci-agent-corpus-production
```

The deploy token needs `Workers R2 Storage: Edit`. `wrangler deploy` resolves every `r2_buckets` entry against the Cloudflare API before uploading, so a token without R2 access fails the deploy rather than degrading. A `code: 10000` authentication error is the token, not the bucket.

### 2. Create the two AI Search instances

The instance names are computed in `src/tools/search-catalog.ts` from the `ENV` var, so these names are not free choices.

```bash
pnpm --filter @aeci/agent exec wrangler ai-search create aeci-catalog-preview \
  --type r2 \
  --source aeci-agent-corpus-preview \
  --prefix products/ \
  --custom-metadata type:text \
  --custom-metadata slug:text \
  --custom-metadata vendor:text \
  --custom-metadata role:text \
  --custom-metadata updated_at:text
```

```bash
pnpm --filter @aeci/agent exec wrangler ai-search create aeci-catalog-production \
  --type r2 \
  --source aeci-agent-corpus-production \
  --prefix products/ \
  --custom-metadata type:text \
  --custom-metadata slug:text \
  --custom-metadata vendor:text \
  --custom-metadata role:text \
  --custom-metadata updated_at:text
```

Two things to know before running these.

- **Five metadata fields is the whole budget.** AI Search allows a maximum of five custom metadata fields per instance, and `src/lib/corpus.ts` spends all five. A sixth is not an addition, it is a design change: something has to come out first, and changing the schema triggers a full re-index of every document. There is deliberately no `title` field; a passage title is recovered from the document text.
- **All five are declared `text` because no shipped code filters on them.** `search_catalog` only reads the values off returned chunks. If range filtering on `updated_at` is ever wanted, `datetime` is the type, and changing it is a full re-index.

Both instances live in the `default` namespace, which is what the `ai_search_namespaces` binding in `wrangler.jsonc` addresses. The two are separate per tier on purpose: sharing one index would let a preview reindex answer production questions.

### 3. Create the AI Gateway

**This is dashboard-only. There is no wrangler command for AI Gateway.**

Cloudflare dashboard → **AI** → **AI Gateway** → **Create Gateway**. Name it exactly `aeci-agent-spike`. That string is the constant `AI_GATEWAY_ID` in `src/app.ts`. **Done:** the gateway exists, with authentication on and Unified Billing. Authentication needs no token on this Worker, because it calls the gateway over the `AI` binding.

The name is pinned rather than read from a var on purpose. An unset var would silently fall back to the account-default gateway, which is the outcome the pin exists to prevent, and it would do so with nothing logged.

### 4. Buy AI Gateway credits

**Dashboard-only. There is no command.**

Cloudflare dashboard → **AI** → **AI Gateway** → **Unified Billing**, then purchase credits. Credit purchases carry a **5% fee**. Without credits every model call fails at the gateway.

### 5. Set the access token and deploy

The Worker fails closed. With neither a `TOOL_TOKEN` nor a verifiable Cloudflare Access assertion, every request is 403.

A signed-in browser is verified against two plain vars in `wrangler.jsonc`, `ACCESS_AUD` and `ACCESS_TEAM_DOMAIN`. Both hold the `AECi Non-Prod` Access app values, the same as `apps/datatool`. If either is missing, the Worker skips the Access check and a signed-in user still gets a 403. `src/wrangler-config.spec.ts` fails if either block drops them. If the hostname is ever moved to its own Access app, `ACCESS_AUD` must change to that app's AUD tag.

```bash
pnpm --filter @aeci/agent build
pnpm --filter @aeci/agent exec wrangler secret put TOOL_TOKEN -c dist/aeci_agent/wrangler.json
pnpm --filter @aeci/agent deploy
```

**Do not deploy either tier before migration `0049` is applied to production D1.** Both tiers read it. Since AECI-1091 the agent's queries filter `connector_evidenced_pairs.retired_at` without probing for the column, so on a database without `0049` every catalog query fails.

**Optional: typo-tolerant name matching (AECI-2489).** `find_products` asks Algolia only when both `ALGOLIA_APP_ID` and `ALGOLIA_SEARCH_KEY` are set. Use the production search-only key, never the management key. Both are secrets only to keep the values out of git, as on `apps/web`; the site already ships both in every page. The index name is the plain var `ALGOLIA_PRODUCTS_INDEX`, `production_products` on both blocks. Without the two secrets the tool uses its D1 substring match. Set them after the build, the same way as `TOOL_TOKEN`:

```bash
pnpm --filter @aeci/agent exec wrangler secret put ALGOLIA_APP_ID -c dist/aeci_agent/wrangler.json
pnpm --filter @aeci/agent exec wrangler secret put ALGOLIA_SEARCH_KEY -c dist/aeci_agent/wrangler.json
```

The search key carries a cap of 500 queries per hour per IP address. Calls from this Worker share Cloudflare's addresses, so heavy use may hit the cap. The tool then falls back to D1.

For production, build the production config first so the secret and the deploy both target `aeci-agent-production`:

```bash
pnpm --filter @aeci/agent build:production
pnpm --filter @aeci/agent exec wrangler secret put TOOL_TOKEN -c dist/aeci_agent/wrangler.json
pnpm --filter @aeci/agent deploy:production
```

A first deploy creates the hostnames `https://aeci-agent.thewbsproject.workers.dev` and `https://aeci-agent-production.thewbsproject.workers.dev`. Both fall under the existing `AECi Non-Prod` Access app, which lists `aeci-*.thewbsproject.workers.dev` as a destination. No new Access app is needed, and per `docs/access.md` a second overlapping app has been observed to break Worker requests.

**Version preview URLs are off** (`"preview_urls": false` in both blocks, AECI-2506). A preview URL is a second hostname per uploaded version. Wrangler leaves an existing setting alone when the key is missing, so it is set explicitly. `src/wrangler-config.spec.ts` asserts it.

### 6. Build the corpus and index it

A `curl` has to clear **two** gates: Cloudflare Access at the edge, and `requireAccess()` in the Worker. A browser behind Access clears the first for free; a script needs the `aeci-gh-actions` service token. The service token does not clear the Worker's gate on its own. The script must also send the bearer `TOOL_TOKEN`, or it gets a 403 (AECI-2667).

```bash
curl -sS -X POST https://aeci-agent.thewbsproject.workers.dev/admin/reindex \
  -H "CF-Access-Client-Id: $CF_ACCESS_CLIENT_ID" \
  -H "CF-Access-Client-Secret: $CF_ACCESS_CLIENT_SECRET" \
  -H "Authorization: Bearer $TOOL_TOKEN" \
  -H "content-type: application/json"
```

The `content-type` header is required. Since AECI-2422 the gate refuses any non-GET request that is not declared JSON (415), or whose `Origin` is not this Worker's own (403). That stops another site from posting on an operator's Access cookie.

Read three numbers in the response: `products_read`, `documents_written`, and `stale_deleted`. A non-empty `skipped` or `failed` array returns HTTP 207, not 200, and stale deletion is suppressed on that run by design, because deleting "everything not in the live set" after a partial build would delete good documents.

AI Search indexes the bucket on its own schedule. Check it with:

```bash
pnpm --filter @aeci/agent exec wrangler ai-search get aeci-catalog-preview
```

### 7. Open the chat page

Open `https://aeci-agent.thewbsproject.workers.dev/` in a browser on the Access allowlist. Leave the token box empty; the edge injects the Access assertion.

---

## The test chat page

Two static files, `public/index.html` and its helpers `public/chat-render.js`. No build step, no framework, no npm dependency, and no import of anything in `apps/web`. `src/app.ts` inlines the helpers into the page at a marker, so the page makes no second request: a `<script src>` would not carry the bearer token used in local development.

**It is an internal test tool, so the rules that govern `apps/web` do not apply to it.** No `i18n` attributes, no Tailwind, no design system, no design checklist, no `/impeccable` pass. Basic keyboard access and visible focus states are there because they are cheap. There is no ARIA beyond what the native elements give.

It is served by the Worker at `GET /`, behind the same gate as everything else. It is inlined into the bundle at build time by a `?raw` import in `src/app.ts`, deliberately rather than through a Cloudflare `assets` binding: assets are served **ahead** of the Worker, which would put an ungated page on a Worker whose premise is that nothing on it is public. `vite.config.ts` sets `publicDir: false` so the file has exactly one delivery path. `src/app.spec.ts` asserts the 403 and the 200.

It speaks Flue's documented client protocol directly:

| Step | Request |
| --- | --- |
| Send | `POST <mount>/<conversationId>` with `{ "kind": "user", "body": "…" }`, answered `202 { streamUrl, offset, submissionId, uid }`. |
| Read | `GET <mount>/<conversationId>?view=updates&offset=<offset>&live=sse`. |

Sends are fire-and-forget. There is no wait-for-the-reply mode, and `?wait` is rejected. The page follows the `submission-settled` chunk whose `submissionId` matches its own admission.

SSE is read with `fetch` and a hand-written frame parser rather than `EventSource`, because `EventSource` cannot send an `Authorization` header and the bearer token is the only credential available outside Cloudflare Access.

It reads two more things from the same stream: the `catalogRecords` data part and the `catalogUse` metadata. It shows the records under the answer, with links to the production pages. It shows "Not from the catalog" when no lookup completed. See "What each answer carries besides its text".

**Answers are rendered from Markdown** (AECI-2556): tables, bold, italic, lists, headings, inline code, fenced code and links. `public/chat-render.js` escapes the model's text first, then writes its own tags, so no markup the model writes survives. Only `http` and `https` links become links, and they open in a new tab with `rel="noopener noreferrer"`. `src/lib/chat-render.spec.ts` runs it under Node.

**Thinking and the lookup log are collapsed** behind one "Show thinking and N lookups" toggle per answer. The records list is collapsed too, behind its own "Show the records" toggle. The page total for every column sits in the composer, which stays on screen.

**Each answer shows its cost** in dollars, with the answer's input, output, cache-read and cache-write tokens, the gate's cost and the accuracy check's cost. Each column shows a running total. A refused message adds its gate cost. See "Usage records" for where each figure comes from.

The page has four settings: the token, the software list, the effort and the Opus switch. The list is matched with `POST /stack/resolve` before the first message and sent once, as `initialData`, on the send that creates the conversation. The model (`sonnet` or `opus`) and the effort go in the same `initialData`. Changing any of them starts a new conversation, and the page says so. "New conversation" starts fresh conversation ids.

**The Opus switch is off by default** (AECI-2557). On, it adds an Opus 5.5 column beside Sonnet. Each question goes to both, at once. Each column is its own conversation with its own history, its own gate check, its own accuracy check and its own totals.

After a completed answer the page calls `POST /check` without waiting on it, and shows the result under the answer. See "The accuracy check after the answer".

A message the guard refuses (HTTP 422, `message_refused`) is shown as the agent's reply, marked "agent · refused", with a note that it was refused before the model and the reason. Any other non-202 send is still a red "Send rejected" error.

---

## Local development

```bash
pnpm --filter @aeci/agent dev
```

Set `TOOL_TOKEN` in `.dev.vars` first, or every request is 403 and the chat page will not load. Paste the same value into the page's token box.

### Local development reads production

**`vite dev` reads the production database and calls the production API Worker.** Both bindings carry `remote: true`, so Miniflare proxies them to the real resources instead of empty local ones. That is deliberate: Phase A is measured on real data.

What that means for whoever runs it:

- **You need Cloudflare credentials** for the account, through `wrangler login` or `CLOUDFLARE_API_TOKEN`. The `AI` binding already needed them.
- **The binding could write, and the code does not.** The same source scan that guards a deploy guards local dev. Do not add a tool or a script under this package that writes to `DB`, even "just locally". There is no local copy to protect you.
- **Every question costs real money and reads real rows.** Model calls go through the named gateway with Unified Billing credits.

To work against a local API Worker instead, set `API_BASE_URL` in `.dev.vars` (below). To work against local D1, set `remote` to `false` on `DB` in the default block for your session. The local database starts empty, with no schema, so the tools return errors until you load one. Do not commit that edit; `src/wrangler-config.spec.ts` fails on it.

### Using a local API Worker: the registry mismatch

With `remote: true` the `API` binding skips the local dev registry. The rest of this section applies only if you set `remote` to `false` to reach a local API Worker.

The `API` service binding does work under `vite dev`. `@cloudflare/vite-plugin` passes `unsafeDevRegistryPath` to Miniflare, so a `wrangler dev` API Worker registered under the same path resolves.

The catch is **which** path.

| Process | Variable it reads | Default |
| --- | --- | --- |
| Miniflare (this Worker under `vite dev`) | `MINIFLARE_REGISTRY_PATH` | `~/.config/.wrangler/registry` |
| This repo's `dev:bound` / `dev:agent` | `WRANGLER_REGISTRY_PATH` | a per-workspace directory |

Miniflare does not read `WRANGLER_REGISTRY_PATH`. So against a plain `wrangler dev` (default block) the binding resolves, and against `pnpm dev:agent` it does not, because the two processes look at different directories.

Two ways out, and the first is better.

1. Export `MINIFLARE_REGISTRY_PATH` to the same directory `dev:bound` uses, and the real service binding resolves.
2. Set `API_BASE_URL` in `.dev.vars` to the API Worker's origin, for example `http://localhost:8789`. The request then goes over plain `fetch` to that origin instead of the binding.

`API_BASE_URL` is **local development only**. No `wrangler.jsonc` env block declares it, so a deployed Worker always uses the binding.

AI Search has no local emulation. The binding carries `remote: true`, so `wrangler dev` proxies to the deployed service. Only `POST /admin/reindex` touches it in Phase A, because `search_catalog` is not registered.

### Checks

```bash
pnpm --filter @aeci/agent test:unit
pnpm --filter @aeci/agent typecheck
pnpm --filter @aeci/agent lint
pnpm --filter @aeci/agent deploy:dry-run
pnpm --filter @aeci/agent deploy:dry-run:production
```

Tests run under node against an in-memory `better-sqlite3` shim that applies the **real** `apps/api` migrations, so schema, foreign keys and CHECK constraints are real.

### The eval suite (AECI-2493)

The question set from `docs/design/catalog-chat-plan.md` §7 lives in `src/evals/`. It has its own Vitest config, `vitest.evals.config.ts`, which collects `*.eval.ts` only. `test:unit` and CI never run it.

```bash
pnpm --filter @aeci/agent evals
```

- **Dry mode is the default.** The real guard, agent and tools run against a fake model and spend nothing. Clef-flash is a stub with scripted scores. `src/evals/harness.spec.ts` runs the same dry path in the unit lane.
- **Live mode spends money.** It drives a deployed agent over HTTP and refuses to start without `EVAL_LIVE_APPROVED=yes`. `EVAL_ESTIMATE_ONLY=1` prints the expected cost and runs nothing. Every switch is listed in `src/evals/mode.ts`.
- **Records and cost come from the agent's own output.** Citations are read from the `catalogRecords` data part and the `catalogUse` label. Cost is the usage record of each question plus the gate record of each message. A dry run builds both in process. A live run reads them back from PostHog, so it also needs `POSTHOG_PERSONAL_API_KEY` and `POSTHOG_PROJECT_ID`, or `EVAL_USAGE=none` to run without cost figures.
- **A gate refusal counts.** A 422 `message_refused` scores as a correct refusal on a must-refuse case and as wrongly refused on a real question. The report says how many must-refuse messages the gate stopped and how many Sonnet did.
- **Vague and follow-up cases** (AECI-2555). The `vague` category holds one-turn questions with no single meaning. A case marked `statesReading` checks the answer for the instruction's "I read this as …" and "If you meant …" phrases. A `clarify` case expects one question back and scores a guessed answer as wrong. Multi-turn cases `multi-13` to `multi-22` check that follow-ups keep the subject; `multi-13` is Chris's three test questions from 2026-12-16.
- **Chris's sessions of 2026-12-16** (AECI-2562) are in their own file, `src/evals/cases/sessions.ts`, with ids from 81 so parallel work cannot take the same id: `multi-81` (public-company ERPs, then AI, then QuickBooks), `multi-82` (replace QuickBooks Online with his software list, then "Payroll is very important to us"), `advice-81` (cheapest ERP), `gray-81` (Vantagepoint and reviews) and `gray-82` ("make me more money"). They score behaviour, not lookups, because the lookup set is changing. A turn marked `endsWithFollowUps` checks for the "Follow-up questions" section with a question in it.
- **Cases switch on by themselves.** A case that needs a tool the registry does not have yet is reported as pending, not failed. A case with a `stack` starts its conversation with that saved software list.
- **The accuracy checkers are measured against the suite** (AECI-2496). `EVAL_CHECKER` is `clef`, `sonnet`, `both` or `none`. Dry runs `both` by default, in process against a stub binding that passes everything, so it proves the wiring, not the checkers. Live runs `clef` by default, through the deployed `POST /check`. `both` runs the two on the same answers, so one live run compares them. The report gives each checker's agreement with the suite, false passes, false fails, errors, cost per question and added wait. The reference is the suite verdict: `correct` should pass, anything else should fail. The suite also marks answers down for reasons a checker does not look at, so read false passes against the case's reasons. The live estimate includes the check.
- **Reports** are a JSON and a Markdown file in a folder under the OS temp dir, or `EVAL_REPORT_DIR`.

---

## Not deployed by CI

**This Worker is deployed by hand only, like `apps/datatool`.** No workflow builds it with Vite, deploys it, or verifies its version.

It is **not** outside the PR suite, though. `apps/*` is a pnpm workspace glob, and the root `pnpm lint`, `pnpm typecheck` and `pnpm test:unit` are `pnpm -r` fan-outs. So the required `Lint & typecheck` and `Unit tests` checks run this package's `lint`, `typecheck` and `test:unit` on every PR, and the root `format:check` covers its files. A lint, type, test or Prettier failure here blocks a merge to `main`. What CI does not catch is a broken Vite build or deploy config: run the two `deploy:dry-run` scripts above before merging anything that changes `vite.config.ts` or `wrangler.jsonc`, and re-deploy by hand afterwards. If this ever stops being a spike, wiring its build and deploy into `deploy.yml` is the first thing to do.

---

## Adding an agent

Always a triple, and all three are required:

1. A `'use agent'` file exporting the function.
2. A mount in `src/app.ts`.
3. A new, uniquely tagged `new_sqlite_classes` migration in `wrangler.jsonc`.

The exported function **name** is the agent's storage identity, not the file name and not the mount path. `CatalogClaude` becomes class `FlueCatalogClaudeAgent`. Renaming it is a storage migration (`renamed_classes`), not a rename. Moving a mount needs no migration at all, which is how `CatalogClaude` moved to `/agents/catalog`.

### Removing an agent

Removing one is also a triple: the export, the mount, and the migration. What happens to the migration depends on whether Cloudflare has ever seen the class.

- **Never deployed:** delete its `new_sqlite_classes` entry outright. A `deleted_classes` tag for a class Cloudflare never saw fails the deploy. This is how the scaffold's `Hello` and the spike's Workers AI agent `Catalog` (AECI-2485) were removed.
- **Deployed:** keep its old entry and append a new, uniquely tagged `deleted_classes` migration. That destroys every conversation the agent stored.
