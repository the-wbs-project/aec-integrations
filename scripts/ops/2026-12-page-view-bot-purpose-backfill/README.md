# Bot purpose backfill (AECI-762)

Sets `page_views.bot_purpose` on bot rows written before migration 0154. Since 0154,
ingest stores each bot label's purpose beside it (`botPurposeOf` in
`apps/api/src/lib/bot-classification.ts`, `VENDOR_PERFORMANCE_SPEC.md` §3.5). This script
applies the same map to the rows that came before it.

**Not run on any deployed tier in AECI-762.** Run it after the API Worker that writes the
column is live on the tier.

```bash
scripts/ops/2026-12-page-view-bot-purpose-backfill/run.sh --env local
```

```bash
scripts/ops/2026-12-page-view-bot-purpose-backfill/run.sh --env production --apply --allow-production
```

The first command is a dry run against the local D1. The second writes production.

## What it does

- Reads bot rows (`is_bot = 1`) with a label and a NULL `bot_purpose`.
- Gives each the purpose `botPurposeOf` gives its label today. A label not in the map is a
  datacenter or scanner label, and reads `other`.
- Writes 20,000 rows per statement, lowest ids first, and repeats while `remaining.sql`
  finds a row left. It does not loop on the change count, because local wrangler does not
  report one.

## Rows it leaves NULL

Six labels mixed two purposes on stored rows (`LEGACY_MERGED_LABELS`). The raw user agent
was never stored, so nothing can split them.

| Label | What it mixed |
|---|---|
| `OpenAI` | OAI-SearchBot (index) and ChatGPT-User (assistant fetch) |
| `Meta` | Meta-ExternalAgent and FacebookBot (training) and facebookexternalhit (preview) |
| `PerplexityBot` | PerplexityBot (index) and Perplexity-User (assistant fetch) |
| `ClaudeBot (Anthropic)` | ClaudeBot (training) and Claude-User forms carrying `claudebot@`, before AECI-1626 |
| `DuckDuckBot` | DuckDuckBot (index) and DuckAssistBot (assistant fetch) |
| `Googlebot` | Googlebot (index) and Google-InspectionTool (a live test), before AECI-2061 |

`Googlebot` and `ClaudeBot (Anthropic)` rows written after AECI-2061 and AECI-1626
reached a tier are not mixed. The deploy dates differ per tier, so this script leaves them
too. A reader that needs them reads `bot_name`, with the caveat the search console already
carries (`crawler_label_includes_inspection_tool`).

The `OpenAI` rows could be split later by hashing known ChatGPT-User and OAI-SearchBot user
agent strings and matching `user_agent_hash`, the AECI-582 and AECI-1626 method. That needs
the exact strings from Cloudflare's logs, and is not part of this script.

Rows that read as human (`is_bot = 0`) stay NULL. Claude-User forms without a "bot" token,
before AECI-1626, and every MistralAI-User row before AECI-762, are among them.

## What it never does

- It writes only where `bot_purpose` is NULL. A re-run changes nothing.
- It never touches `is_bot`, `bot_name` or any other column, and never deletes a row.
- It writes no audit row. `page_views` is log-class (ADR 0022).
- It does not reclassify stored days. The traffic classifier does not read `bot_purpose`.

## Files

| File | Role |
|---|---|
| `backfill.sql` | The chunked `UPDATE`. One statement. |
| `projection.sql` | The dry-run count, by label, with the same exclusion list. |
| `remaining.sql` | 1 while a row is left to write, else 0. Same predicate as the write. |
| `run.sh` | Preflight, before counts, projection, `--apply` in chunks, after counts. |

`apps/api/src/lib/bot-purpose-backfill.spec.ts` runs the three SQL files against the
migrated test harness. It checks that the CASE and the exclusion list match the code, that
a backfilled row gets the purpose ingest would give it, and that a re-run changes nothing.
`run.sh` was run with `--apply` against a local D1 on 2026-12-10.
