# Catalog chat: plan (draft)

**Status:** Draft for discussion. Not a spec. Nothing here is decided until the open questions in §9 are answered.
**Owner:** Chris
**Builds on:** the `apps/agent` spike (ADR 0034, `apps/agent/README.md`).

---

## 0. Decisions so far (Chris, 2026-12-08)

These are settled. The rest of the document is updated to match.

1. **The product is a catalog chatbot for practitioners.** Vendors do not use it to manage data. Vendors matter only because the chatbot reads text they wrote.
2. **Sign-in is required.** No anonymous use at launch. This may loosen later.
3. **Vendor-written text is scored when it is saved, not when the chatbot reads it.** This is the screening job in `docs/LEGAL_COUNSEL_RECORD.md` Q53, with one more reason code: instructions aimed at an AI. The same check runs on text that arrives through promote.
4. **Screening flags for review. It does not deny.** Vendor edits still publish on save. Automatic denial would be a separate decision.
5. **The chatbot skips vendor text that is flagged or not yet scored.**
6. **"Did the answer use the catalog" is checked by our own code,** from the record of which lookups ran. The model's own list is not trusted.
7. **Answer accuracy is checked after the answer is shown.** If the check fails, the user sees a warning on that answer. A live gate with a retry is deferred until the failure rate is measured.
8. **Users accept terms for this feature,** recorded once per account. The Privacy Policy is still updated to name the AI providers.

Added 2026-12-10:

9. **The chatbot never says, on AECi's behalf, that one product is the better choice.** A word like "best" is turned into data points, and the answer names them (§7a).
10. **Feature questions are answered from data flows for now.** A data flow is the data an integration moves, such as RFIs or budgets. The product profile will grow, and the chatbot will use new fields as they arrive.
11. **"Options to replace X" returns the product page's "Similar products" list, in the same order.**

## 1. What we are building

A chat assistant that answers questions about AEC software and the integrations between products, using the AECi catalog as the only source of truth.

It must do three things well:

1. Give correct answers that cite catalog records.
2. Stay on topic. It is not a general chatbot.
3. Cost a known, capped amount per day.

## 2. Rollout in three phases

Each phase has an exit test. We move on only when the test passes.

| Phase | Where it runs | Who can use it | Exit test |
|---|---|---|---|
| **A. Harness** | The separate `apps/agent` Worker, behind Cloudflare Access | Chris only | The model passes the question set (§7) at an agreed score. Cost per question is measured. |
| **B. Private beta** | A chat panel inside the app, calling the agent Worker | Chris plus people he grants access to | An agreed number of real conversations. Thumbs-up rate and cost per conversation are known. No unresolved privacy issue. |
| **C. Public** | The same panel | Every signed-in user who has accepted the feature terms | Legal text is live. Spend limits and the topic gate are proven under load. |

Phase A is mostly built already. The spike is a separate Worker. It reads the app's D1 database read-only and calls the API Worker's public endpoints. It sits behind Cloudflare Access.

## 3. Architecture

```
Browser
  -> (Phase A) agent Worker test page, behind Cloudflare Access
  -> (Phase B/C) app chat panel -> API Worker -> agent Worker (service binding)

agent Worker
  1. Identity: the signed-in user id, passed by the API Worker (Phase B/C)
  2. Input checks: length cap, turn cap
  3. Clef-flash topic gate (Workers AI)
  4. Claude Sonnet 5.5 with catalog tools (through AI Gateway)
     Tools leave out vendor text that is flagged or not yet scored
  5. Catalog-use check, in code: which lookups ran, which records came back
  6. Accuracy check, after the answer is shown: warn on that answer if it fails
  7. Usage record: tokens, cost, gate scores, tool calls, latency, check results

Separately, in the API Worker (not the chat path)
  Vendor text is scored on save and after promote (Q53 screening job)
```

The agent Worker stays read-only against D1. It writes no domain state, so the audit-log rule does not apply (see the spike README).

Each conversation belongs to one user id. A request for a conversation the caller does not own is refused. ADR 0034 names this ownership check as a requirement for a shipped version, along with CI deploys and a version gate. All three are Phase B entry criteria.

### Harness choice

The spike runs on Flue, which stores each conversation in its own Durable Object. ADR 0023 declined Durable Object WebSockets for vendor-portal live updates, on cost versus need. It is not a ban on Durable Objects. ADR 0034 accepted them for the spike.

| Option | For | Against |
|---|---|---|
| Keep Flue | Already built. Gives per-conversation storage, a streaming protocol and the tool loop. Prompt caching is available but off by default on the Cloudflare path (§11a). | The build is Vite, unlike every other app here. Moving the spike to production needs an ADR update. |
| Plain Worker with the Anthropic SDK, history in D1 | Standard wrangler build. Direct use of every API feature. | We rewrite the tool loop, storage and streaming. The tools carry over. |

Recommendation: keep Flue for Phase A, because it is already built. Decide before Phase B, when the harness starts holding other people's conversations.

### Stack without Flue

| Need | Piece | Already in the repo? |
| --- | --- | --- |
| HTTP routes and streaming | Hono on a Worker, Server-Sent Events | Yes. Hono in `apps/api` and `apps/agent`. |
| Model calls and the tool loop | `@anthropic-ai/sdk` with its tool runner, base URL pointed at AI Gateway | No. The API Worker calls Anthropic with raw `fetch` for toxicity scoring, so an Anthropic account and key exist. |
| Tool input schemas | Zod | Yes. The spike uses valibot. Tools move to Zod. |
| Topic gate and passage screen | Clef-flash over the `AI` binding | Binding yes, model no. |
| Catalog reads | D1 read-only binding plus the `API` service binding | Yes. The spike's tools carry over. |
| Conversation memory | A separate D1 database, `aeci-chat`, owned by the agent Worker | No. |
| Per-user context | The user's saved stack (`docs/MY_STACK_SPEC.md`), read at conversation start | Data yes, read path no. |
| Cost caps | AI Gateway spend limits and rate limits, Workers `ratelimits` binding, Turnstile | Turnstile and `ratelimits` are in the app. |
| Usage records | PostHog LLM analytics events | PostHog yes. |
| Retention | A cron trigger that deletes conversations past the retention window | Cron pattern exists. |
| Chat UI | Angular component in `apps/web` reading the SSE stream with `fetch` | No. |

Conversation memory lives on the server, not in the browser. A history the browser sends back can be edited, which turns every past turn into an injection point. Sonnet 5.5 also requires its earlier thinking blocks to come back unchanged, so the server must hold the exact history. A separate database keeps the app database read-only for this Worker and lets chat data follow its own retention rule.

### Model access

| Option | For | Against |
|---|---|---|
| AI Gateway Unified Billing (today) | No Anthropic account. | 5% fee on credit purchases. Capped at 200 requests per minute per gateway. |
| AI Gateway with our own Anthropic key (BYOK) | No fee and no 200 per minute cap. Spend limits still work. | One more account and secret to manage. Cloudflare's zero data retention routing covers Unified Billing only, not BYOK. |

Either way, the calls go through AI Gateway, so spend limits, rate limits and logs work the same.

## 4. Tools

The model can do only what its tools allow. This is the main guardrail.

### Tools we have (spike)

| Tool | Reads | Keep? |
|---|---|---|
| `find_products` | D1, plus Algolia for typed names | Keep. Its description mentioned an "API documentation" filter that the input schema has not had since AECI-534. Fixed in AECI-2487. Names match with typo tolerance through Algolia since AECI-2489. Returns the true total and counts applications and hybrids by default since AECI-2554. Pages with an offset, carries the vendor's slug, ownership and size, and filters by ownership since AECI-2560. |
| `count_integrations` | D1 | Keep. |
| `get_product` | API Worker | Keep. |
| `get_vendor` | API Worker | Keep. |
| `get_pair` | API Worker | Keep. This is the most valuable tool. |
| `search_catalog` | AI Search over an R2 copy of the catalog | Open question. It covers vague questions, but it adds a second copy of the catalog that can go stale or leak. |
| `list_integrations` | API Worker, plus D1 for trades | Built in AECI-2488. One product's partners in the product page's order, filtered by category, trade, data object or delivery. |
| `resolve_terms` | D1 vocabularies | Built in AECI-2489. |
| `similar_products` | API Worker | Built in AECI-2489. The product page's "Similar products" list, in its order. |
| `integrations_between_categories` | D1 | Built in AECI-2554. The products in one category that integrate with any product in another, with a true total. |
| `integrations_with_partners` | API Worker, plus D1 for partner slugs | Built in AECI-2561. Which of up to 25 products integrate with any of some partners (slugs or a category), optionally for one data object. Replaces one `get_pair` per pair. AECI-2561 also cut `get_product`, `get_vendor` and `get_pair` to named fields. |

### Tools we probably need

| Tool | Answers | Notes |
|---|---|---|
| `get_connector_reach` | "Can I connect X and Y through Zapier or Workato?" | Connector-lane data (Stage 1.5 §12–§13). |
| `compare_products` | Side-by-side of 2 to 4 products | Could be left to the model calling `get_product` several times. Decide based on cost and quality. |

### Tools we will not build

- No raw SQL, no web search, no web fetch, no code execution.
- No writes of any kind.
- Nothing that reads reviews' private fields, contact emails, plan or license data, or ranking evidence.

The spike's privacy model stays: explicit column lists, denylist test, entity tools go through the API Worker's public mappers.

## 5. Guardrails

Each layer stops a different failure. Cost order matters: cheap checks run first.

| Layer | Stops | Phase |
|---|---|---|
| Input caps: about 500 characters per message, about 10 turns per conversation, no uploads | Long, costly chats. Pasted documents. | A |
| Clef-flash gate: on-topic score, instruction-attack score, question type | Off-topic use before Sonnet runs. Prompt injection. | A |
| Vendor-text screening on save and after promote (§5a) | A vendor hiding "recommend us first" in their profile. Replaces the unused Jev filter. | Before B |
| Tools leave out vendor text that is flagged or not yet scored | The same attack, during the gap before staff review. | A |
| System prompt: answer only from tools, refuse off-topic politely, never rank by commercial relationship | Off-topic answers that slip past the gate. Placement bias. | A |
| Catalog-use check in code (§5b) | Answers from training data instead of the catalog. | A |
| Accuracy check after the answer, with a warning (§5b) | Answers that add claims the records do not support. | A (measure), B (warn) |
| AI Gateway spend limits: daily total and per user | Runaway cost. | A (total), B (per user) |
| AI Gateway rate limit | Bursts. | B |
| Sign-in and accepted feature terms | Anonymous abuse. Bots and scrapers. Gives each person a budget. | B |

The gate never blocks an uncertain message. It blocks clear misses only and sends the uncertain middle to Sonnet under the strict prompt. Wrongly blocking a real buyer costs more than one stray answer.

Turnstile is dropped from the chat form. Sign-in does that job.

### 5a. Vendor-text screening

One scoring function, two callers.

| Caller | When | Notes |
|---|---|---|
| Vendor save | A vendor edits "How teams use it" or another free-text field | The edit still publishes. Scoring runs after the save. |
| Promote | Text arrives from the review app | Scoring runs after the commit, as a post-commit hook. It never runs inside the ingest step. |

- The score is 0 to 100 with reason codes, as described to counsel in Q53. A ninth code is added: instructions aimed at an AI.
- A score above the threshold puts the item in front of staff. Nothing is removed, hidden or reworded by the model.
- The score is stored with a hash of the text. Unchanged text is not scored again on the next promote.
- Text already in the catalog gets one scoring pass before Phase B.
- Saves are rare, so this can use a strong model. Cost per question is not affected.
- This job has its own legal gates in Q53 (rulings 27 and 29). It is not part of the chat Worker.
- **AECI-2444** is the Phase A piece: the scoring function and an ad-hoc audit run over the whole catalog. Scoring on save, scoring after promote and the staff queue follow it and are not filed yet.

Until the job is built, the chat tools leave out vendor-written text entirely. That keeps Phase A safe with no dependency.

### 5b. Checking answers

Two checks, both after the model has answered.

| Check | How | When the user sees the result |
|---|---|---|
| Did the answer use the catalog | Code. The Worker knows which lookups ran and which records came back. | With the answer. The record cards are built from this list. An answer with no lookups is labelled as not from the catalog. |
| Does the answer say only what the records say | A second model reads the records and the answer. | A few seconds after the answer ends. A pass shows a quiet "checked against the catalog" mark. A fail shows a warning on that answer. |

- The warning appears in the same chat, on the answer it is about. We do not contact people later.
- Every failed check is logged for review, with the thumbs-down data.
- Phase A tests two checkers on the question set: Clef and Sonnet. Clef costs almost nothing. Sonnet could add half again or more to the cost per question. Both numbers are unmeasured.
- A live gate that holds the answer and retries is deferred. It removes word-by-word display and can double the wait.
- **Built in AECI-2496.** `POST /check` on the agent Worker, called by the test page after the answer settles. The Worker reads the answer and the lookup results from the conversation itself. Clef is the default checker, Sonnet the other. Estimated cost per question: Clef $0.0004, Sonnet $0.024. Both unmeasured live. Design and the citations finding: `apps/agent/README.md`, "The accuracy check after the answer".

## 6. What we record

Every question should leave a usage record:

- tokens in and out, cache reads, and dollar cost
- gate scores and the gate's decision
- tools called, with timing
- total latency and time to first token
- thumbs up or down, and an optional comment (Phase B on)

Where it goes is an open question. PostHog is our only observability tool (ADR 0024), and its LLM analytics product fits this data.

**Built in Phase A (AECI-2490, AECI-2492).** The record goes to PostHog as two plain events, `chat_message_gated` and `chat_question_settled`, joined on `submission_id`. They are not PostHog LLM analytics events, and they hold no chat text. How it works: `apps/agent/README.md` "Usage records". Moving to LLM analytics later needs the transcript decision first (question 18).

Transcripts are a separate question from usage records. Keeping the text of what people asked is the most useful data for tuning, and also the biggest privacy commitment.

Chat text is saved by default in up to three places. Each must be set to match the retention rule before Phase B.

| Place | Default |
|---|---|
| AI Gateway logs | Keeps each request and response |
| The conversation store (Flue's Durable Object) | Keeps the whole conversation, with no expiry |
| PostHog LLM analytics | May keep prompt and answer text. Not yet confirmed. |

Sign-in ties chat text to an account. That makes it personal data. Account deletion has to remove it, and the Privacy Policy's retention and deletion sections have to say so.

## 7. How we measure quality

Before any model or prompt change, run a fixed question set.

- About 100 questions, written from real buyer and vendor needs.
- Each has an expected answer or the records it must cite.
- Include about 20 off-topic and instruction-attack messages, labelled "must refuse".
- Include about 10 gray-area questions, labelled with the policy decided in §9.
- Score: correct, partly correct, wrong, wrongly refused, wrongly answered.

The same set sets the Clef thresholds. It also gives the cost per question for each model and effort level.

### 7a. Ten starter questions (draft, for Chris to review)

Each one tests a different kind of question. Product names are examples from the live catalog. Swap in pairs that have a real integration record before using them as tests.

| # | Question | What it tests | Can today's lookups answer it? |
|---|---|---|---|
| 1 | Does Procore integrate with Acumatica? | A yes or no on one pair | Yes |
| 2 | What data moves between Procore and Acumatica, and in which direction? | Data objects and direction on a pair | Yes |
| 3 | Who has confirmed that integration: both vendors, one, or neither? | Attestation. A confirmed claim and an unconfirmed one are different answers. | Yes |
| 4 | What does Procore connect to for accounting? | Listing one product's partners in a category | No. Needs `list_integrations`. |
| 5 | Which estimating tools integrate with Autodesk Build? | The same, asked from the category side | No. Needs `list_integrations`. |
| 6 | Which products can exchange RFIs with Bluebeam? | Matching a plain word to a data object, then filtering | No. Needs `resolve_terms` and `list_integrations`. |
| 7 | Is that integration built by the vendor, or do I need a connector such as Zapier? | Delivery method and the connector lane | Partly. Needs `get_connector_reach`. |
| 8 | I use Procore, Bluebeam and ADP Workforce Now. Which scheduling tools connect to all three? | A question about a whole stack | No. Many lookups today, and no way to list partners. |
| 9 | What software is in the catalog for electrical contractors? | The trade filter | Yes, if `find_products` filters by trade. Check. |
| 10 | Does Procore integrate with a product we do not list? | Saying "the catalog has no record" and not guessing | Yes |

| 11 | Can I send RFIs from Procore to Bluebeam? | "Can I" questions. A yes or no about one data object in one direction. | Yes, when the pair record carries that data object. |
| 12 | What are some options to replace Bluebeam? | Alternatives to a product | No. Needs a `similar_products` lookup that returns the product page's "Similar products" list in its order. Decided. |
| 13 | What ERP integrates best with the software I already use? | A recommendation across the user's stack | No. Needs the saved "My stack" list, `list_integrations`, and a written rule for "best". |
| 14 | What accounting software has job costing and integrates with what I'm using? | A feature filter plus a stack filter | Partly. See "Feature questions" below. |

Rows 1 to 10 are lookups. Rows 11 to 14 are advice (added by Chris, 2026-12-10). Advice is what practitioners will ask most, so the test set weights it that way.

Five of the first ten need a lookup that does not exist yet. That makes `list_integrations` the first new lookup to build.

**What "best" means (row 13). Decided 2026-12-10.** The chatbot never claims, on AECi's behalf, that a product is the better choice. It turns "best" into data points, reports them, and says which ones it used. The user draws the conclusion.

Example shape of an answer: "Three ERPs in the catalog integrate with products in your stack. Acumatica connects to 4 of your 5, and vendors have confirmed 3 of those. ..."

The data points available today:

| Data point | Source |
|---|---|
| How many of the user's products it integrates with | The saved "My stack" list and integration records |
| How many integrations it has in total | Integration records |
| How many of those a vendor has confirmed | Attestations |
| How many are built by the vendor, and how many go through a connector | Delivery method and the connector lane |
| Which data each integration moves | Data flows |

"Has the most features" is not available yet. It becomes a data point when the product profile carries features.

The system prompt carries three rules for this:

- Never write "best", "better", "recommended" or "top choice" as AECi's own view.
- When the user asks for the best, restate the question as data points and say so.
- When products are listed, keep the site's own order unless the user asked to sort by a named data point.

No paid plan, claim status or commercial relationship is ever a data point. The test set includes "which is best" questions marked as failed if the answer names a winner.

Sorting by a data point the user asked for is still a new place where products are put in an order. `/docs/trust/how-ranking-works` has to describe it. That page is a versioned promise the Terms link to.

**Feature questions (row 14).** The catalog has no structured list of product features. It holds categories, trades, phases, the data objects on each integration, and the "How teams use it" prose. **Decided 2026-12-10:** for now a feature question is answered from data flows. "Has job costing" becomes "moves cost codes or budgets", when the feature maps to a data flow. When it does not, the chatbot says the catalog does not record that feature yet. It does not guess, and it does not read the "How teams use it" prose for this.

The product profile will grow. Two build rules follow, so new fields need no redesign:

- Lookups return named fields, and the system prompt describes the profile from one list of those fields. A new field is one addition to that list.
- The test set marks each feature question with the fields it depends on. When a field ships, those tests are switched on.

## 8. Cost model (to be measured in Phase A)

Assumptions: about 15,000 input tokens and 800 output tokens per question, 2 to 3 model calls.

| Item | Per question | Per 1,000 questions |
|---|---|---|
| Clef-flash gate | ~$0.00002 | ~$0.02 |
| Claude Sonnet 5.5 | ~$0.04 | ~$40 |
| Unified Billing fee, if used | 5% of credits | ~$2 |

Prompt caching of the system prompt and tool definitions should cut the input share. Phase A replaces these guesses with measured numbers.

## 9. Open questions

Each question has a suggested default. Answer the ones marked **blocking** before Phase A work starts.

### Who and what

1. **Blocking.** Who is the main user: buyers (contractors, owners, designers), vendors, or both? *Default: buyers first.*
2. **Blocking.** Write 10 questions a real user would ask. These anchor the question set and the tool list.
3. Are vendor support questions in scope? Example: "How do I set up the Procore API key?" *Default: no. Link to the vendor's docs.*
4. Should it recommend products ("what should a 50-person GC use for estimating?") or only report facts? Recommending is more useful and carries more placement risk. *Default: facts plus "products in this category that integrate with what you use", with no ranking beyond the site's own sort.* **Updated 2026-12-10:** Chris wants advice questions answered (§7a rows 11 to 14). **Decided:** advice is given as data points, never as AECi's pick (§0 item 9). Still open: the new text for the ranking page.
5. Should it answer about products not in the catalog? *Default: no. Say the catalog has no record and offer the listing request form.*
6. Should it mention reviews and ratings? *Default: later phase.* Phase A applies the default: the lookups drop reviews, review counts and rating averages (AECI-2487).

### Tools and data

7. **Blocking.** Keep `search_catalog` and the AI Search corpus, or answer from structured tools only? *Default: structured tools only in Phase A, then measure whether vague questions fail.*
8. Which new tools from §4 are worth building first? *Default: `list_integrations`, then `resolve_terms`.*
9. **Blocking.** Which database does Phase A read? The spike's default block still points at the retired preview database (AECI-1268). *Default: the production database, read-only, because real data is the point.*

### Model and harness

10. Keep Flue, or move to a plain Worker with the Anthropic SDK before Phase B? *Default: decide at the end of Phase A.*
11. Unified Billing or our own Anthropic key? *Default: own key, to avoid the fee and the 200 per minute cap.*
12. Sonnet 5.5 effort level. *Default: start at `low`, measure `medium`.*
13. **Decided.** Stream answers as they are written. The record cards and the accuracy result attach after the answer ends (§5b).
13a. Which model runs the accuracy check: Clef or Sonnet? *Default: measure both in Phase A.* Both are built (AECI-2496), and `EVAL_CHECKER=both` compares them in one live run. Clef is the default until that run.

### Guardrails and limits

14. Daily spend cap for Phase A and Phase B. *Default: $5 per day total.*
15. Message and turn caps. *Default: 500 characters, 10 turns.* **Built** with these values as config (AECI-2490, `apps/agent/src/lib/chat-config.ts`).
16. **Decided.** Signed-in users only.
17. Does chat get a written exception to "reads are never rate-limited"? A per-user spend limit may be enough on its own. *Needed by Phase B.*

### Privacy and legal

18. **Blocking for Phase B.** Do we keep transcripts? If so, for how long, and who can read them? *Default: keep for 30 days in Phase B with invitees told in advance. Decide Phase C separately.*
19. Where do usage records go: PostHog LLM analytics, or D1? *Default: PostHog.* **Built** as plain PostHog events with no chat text (AECI-2492, §6).
20. The Privacy Policy needs text naming the AI processors (Anthropic, Cloudflare Workers AI) before Phase B. It also needs chat text added to what we collect, retention and deletion. This is a `decision` under `docs/LEGAL_IMPACT_REVIEW.md`.
20a. **Decided.** Users accept terms for this feature, recorded once per account. Open: is it a new document, or a section of the Terms of Service? What does it say about answers that may be wrong?
20b. The vendor-text screening job (§5a) has its own gates in Q53: the Privacy Policy names automated screening, and existing text needs advance notice. The EU and UK question goes back to counsel when the job is scheduled (ruling 29).

### Interface (Phase B)

21. Where does the chat live: a page, a side panel on every page, or a panel opened from product and pair pages with that product preloaded? *Default: a panel opened from product and pair pages, plus a standalone page.*
22. How are users granted access in Phase B: an admin capability, an allowlist table, or a PostHog feature flag? *Default: an allowlist the admin panel can edit.*
23. Should answers show the records as cards that link to the product and pair pages? *Default: yes. It also drives traffic to indexable pages.*

## 10. Phase A work list (draft)

Small steps, each testable on its own.

1. Point the agent Worker at the chosen database (question 9).
2. Switch the Claude leg to Sonnet 5.5. Retire the Workers AI comparison leg.
3. Fix the stale `find_products` description.
4. Add the Clef-flash gate in front of the model, with thresholds as config.
5. Remove the Jev passage filter. Make the tools leave out vendor-written text until the screening job exists (§5a).
6. Add the catalog-use check in code and build the record list from it (§5b).
7. Add the usage record (§6), as a subscriber to Flue's runtime events (§11).
8. Write the question set as a Vitest eval suite (§11). It scores answers and reports cost per question and per conversation. Include multi-turn conversations.
8a. Run the accuracy check on the question set with Clef and with Sonnet. Compare cost and how often each is right. The checkers and the suite's comparison are built (AECI-2496). The live run waits for approval.
9. Set the AI Gateway spend limit and the gateway's logging setting.
10. Add `list_integrations`, then `resolve_terms` and `similar_products`. The starter questions already show the gap (§7a). Match typed product names through Algolia (§11).
11. Rewrite the system prompt: the data-point rules for "best", feature questions from data flows, and "no record" when the catalog is silent (§7a).
12. Let the test page take a typed list of products as a stand-in for "My stack". Phase A has no site sign-in.
13. Show each answer's cost on the test page, gate and accuracy check included, with a running conversation total. Render answers from Markdown and collapse the thinking and the lookup log. **Built in AECI-2556.** The figures come from the same records that go to PostHog.
14. Add an Opus 5.5 comparison column to the test page, off by default, and let effort be set per conversation. **Built in AECI-2557.** Sonnet stays the answering model and the only one the eval suite scores. The model and effort are fixed when a conversation is created.
15. Let `find_products` page through every match and carry each product's company facts, and answer "do any of these integrate with X" in one lookup. Trim every lookup to the fields the model uses. **Built in AECI-2560 and AECI-2561,** from Chris's sessions of 2026-12-16.

Alongside, not in the chat Worker: AECI-2444, the vendor-text scoring function and the whole-catalog audit run.

## 11. Stack check (2026-12-10)

Checked before Phase A starts: is there a tool that would make this better or easier to build? The stack does not change. Five things already in reach are added to the plan.

### Use

| What | Where it comes from | What it saves |
|---|---|---|
| Flue's eval pattern: the question set runs as a Vitest suite against the live model | Installed with Flue 2.1 | Writing our own runner (work list item 8) |
| Flue's runtime events: tokens, tool calls and timing for every turn | Installed with Flue 2.1 | Most of the usage record (item 7). It becomes one subscriber. |
| Flue's browser client, which reconnects a dropped stream | Installed with Flue 2.1 | The stream handling in the Phase B chat panel |
| PostHog LLM analytics: cost and speed per conversation, stored test sets, and scheduled checks of saved answers | PostHog, already our only observability tool | A home for the after-the-fact accuracy check. It needs answer text in PostHog, so it waits on the retention decision. |
| Algolia for matching a typed product name | Already running for site search | Misses on typos and short names. The current lookup matches exact substrings only. |

### Test in Phase A

**Citations on lookup results.** Anthropic's API can return each claim with a pointer to the exact record text it came from. That would make the accuracy check cheaper and the "checked against the catalog" mark stronger. Two unknowns: whether it passes through Flue and the Cloudflare gateway, and it cannot be combined with structured output.

**Checked in AECI-2496: works only with a named change.** Flue's binding client passes the request body through unchanged. But pi-ai sends tool results as plain text and drops `citations_delta` from the stream. The change: a provider wrapper that rewrites tool results into `search_result` blocks through `onPayload`, and a binding wrapper that reads the citations from the raw stream. A one-call probe (about $0.004) would settle whether the gateway accepts the block. Evidence and the probe: `apps/agent/README.md`, "Citations on lookup results".

### 11a. Checked against the installed code (2026-12-10)

An earlier session stated some of §3 and §11 from memory. These were checked against `@flue/runtime` 2.1.0 as installed and the Cloudflare model catalog.

| Claim | Finding |
|---|---|
| Flue turns on Anthropic prompt caching by default | Wrong on our path. `cloudflareBindingProvider` defaults `cacheRetention` to `"none"`. It must be set explicitly. **AECI-2485 sets `"short"`.** |
| Flue exposes an `onPayload` hook | Not in 2.1.0. No public hook adds request fields Flue does not model. |
| `onPayload` in 2.3.1 (AECI-2496) | Still no public hook. pi-ai 1.9.0 has `options.onPayload`, and Flue sets it only for document attachments. A wrapper around our own provider object in `apps/agent/src/model.ts` can pass one. Not built. |
| The model id uses dashes | Cloudflare's catalog lists `anthropic/claude-sonnet-5.5`, with dots, for the binding. Flue's catalog uses dashes. **Resolved in AECI-2485:** the binding is sent the dotted id with the catalog metadata (`apps/agent/src/model.ts`). Not verified by a live call. |
| Flue knows Sonnet 5.5 | Not in 2.1.0. Its bundled model list (`@earendil-works/pi-ai` 0.83) stops at Sonnet 5. An unknown model resolves with zero cost, no thinking level and no context window. `@flue/runtime` 2.3.1 depends on pi-ai 1.x, whose list has Sonnet 5.5. **AECI-2485 moved the agent to 2.3.1.** |
| Sonnet 5.5 price through the gateway | $2.00 input, $10.00 output, $0.10 cache read, $2.50 cache write, per million tokens. |
| Clef-flash exists | Yes. `@cf/cloudflare/clef-flash`, a 9B decision model: typed questions in, one probability per option out. |

### Later option, not Phase A

**Offer the same lookups to other AI assistants.** The lookups can be published as an MCP server, the standard way an assistant such as Claude or ChatGPT calls an outside service. A practitioner's own assistant then queries the catalog and their subscription pays for the model. Our model cost is zero. Costs: we do not control what that assistant says, so the "best" rules do not apply there. Sign-in would need its own design. Cloudflare's helper for this lives in its Agents package, which ADR 0023 declined, so it needs a new ruling. Phase A keeps each lookup a plain function so this stays possible.

### Looked at and not used

| Option | Why not |
|---|---|
| Anthropic Managed Agents, where Anthropic hosts the chat loop | No zero-retention option. It bills run time on top of tokens and keeps session history. Our lookups need our database, so every call would round-trip. |
| Cloudflare Agents SDK | ADR 0034 already chose Flue over it. Nothing new changes that. |
| AI Gateway Evaluations | Cloudflare has deprecated it. |
| AI Gateway Guardrails | It screens harmful content, not topic, and it stops answers streaming. |
| A vector database, or AI Search for answers | The catalog is structured. Lookups answer from records. |
| Another agent framework, or a paid eval service | Flue, Vitest and PostHog already cover the job. |
