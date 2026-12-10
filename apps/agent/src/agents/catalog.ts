'use agent';
import { env } from 'cloudflare:workers';
import { useInitialData, useInstruction, useModel, useTool } from '@flue/runtime';

import type { Env } from '../env';
import { useCatalogRecords } from '../lib/catalog-records';
import { CATALOG_INSTRUCTION } from '../lib/instruction';
import {
  CatalogInitialDataSchema,
  stackInstruction,
  stackOf,
  type CatalogInitialData,
} from '../lib/stack';
import { MODEL_SPECIFIER, modelEffort } from '../model';
import { createCatalogTools } from '../tools/index';

/**
 * The catalog agent: one model, one instruction, one tool set.
 *
 * ── ONE AGENT SINCE PHASE A ─────────────────────────────────────────────────
 * The spike mounted this agent twice, on a Workers AI model and on Claude, to
 * compare the two. Phase A of the catalog chat keeps Claude only
 * (`docs/design/catalog-chat-plan.md` §10 item 2). The Workers AI export
 * (`Catalog`) is gone.
 *
 * ── THE EXPORT NAME IS STORAGE IDENTITY ─────────────────────────────────────
 * Flue generates one Durable Object class and binding per agent from the
 * exported function NAME:
 *
 *     CatalogClaude  ->  class FlueCatalogClaudeAgent  binding FLUE_CATALOG_CLAUDE_AGENT
 *
 * The name keeps its spike-era "Claude" suffix on purpose. Renaming it is a
 * storage migration (`renamed_classes`), not a rename, and buys nothing.
 * Renaming this FILE changes nothing.
 *
 * ── MODEL ───────────────────────────────────────────────────────────────────
 * Claude Sonnet 5.5 through the `AI` binding and AI Gateway Unified Billing.
 * There is no Anthropic API key and no Anthropic account. The specifier, the
 * id the binding receives, prompt caching and the effort level all live in
 * `src/model.ts`. The named gateway is pinned once in `src/app.ts`.
 *
 * ── INSTRUCTION ─────────────────────────────────────────────────────────────
 * Built in `src/lib/instruction.ts` from one list of profile fields and one
 * line per lookup (AECI-2495). It holds nothing per request, so the prompt
 * cache holds. The software list is the one per-conversation addition.
 */

/** The catalog agent. Mounted at `/agents/catalog` in `src/app.ts`. */
export function CatalogClaude() {
  const deps = env as unknown as Env;
  useModel(MODEL_SPECIFIER, { thinkingLevel: modelEffort(deps.MODEL_EFFORT) });
  // AECI-2491: every lookup is observed, so the record list and the
  // catalog-use label come from what the tools returned (`lib/catalog-records.ts`).
  for (const tool of useCatalogRecords(createCatalogTools(deps))) useTool(tool);
  // AECI-2494: the typed product list, fixed when the conversation was created.
  const stackText = stackInstruction(stackOf(useInitialData<CatalogInitialData>()));
  if (stackText) useInstruction(stackText);
  // AECI-2495: built once from the profile field list, the same bytes every call.
  return CATALOG_INSTRUCTION;
}
// Validated once, on the send that creates the conversation (`lib/stack.ts`).
CatalogClaude.initialData = CatalogInitialDataSchema;
