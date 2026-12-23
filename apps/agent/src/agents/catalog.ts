'use agent';
import { env } from 'cloudflare:workers';
import {
  useInitialData,
  useInstruction,
  useModel,
  useResponseFinish,
  useTool,
  type AgentProps,
} from '@flue/runtime';

import type { Env } from '../env';
import { useCatalogRecords } from '../lib/catalog-records';
import { CATALOG_INSTRUCTION } from '../lib/instruction';
import {
  CatalogInitialDataSchema,
  stackInstruction,
  stackOf,
  type CatalogInitialData,
} from '../lib/stack';
import { currentAnswerUsage } from '../lib/usage-observer';
import { conversationModel } from '../model';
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
 * AECI-2557: a conversation may be created on Opus 5.5 and at its own effort,
 * through `initialData` (`src/lib/stack.ts`). Flue records `initialData` once,
 * on the creating send, so the choice is fixed for the conversation's life.
 * One export serves both models. A second export would be a second Durable
 * Object class and a storage migration, and buys nothing here.
 *
 * ── COST ON THE TEST PAGE ───────────────────────────────────────────────────
 * AECI-2556: at the response's true end, `useResponseFinish` attaches the
 * answer's model usage as `metadata.usage`. AECI-2667: the answer's own steps
 * come from Flue's `response.usage`, which Flue rebuilds from durable records
 * after a restart. It is written into the same collector entry the PostHog
 * usage record is finished from (`src/lib/usage-observer.ts`), so the two match.
 *
 * ── INSTRUCTION ─────────────────────────────────────────────────────────────
 * Built in `src/lib/instruction.ts` from one list of profile fields and one
 * line per lookup (AECI-2495). It holds nothing per request, so the prompt
 * cache holds. The software list is the one per-conversation addition.
 */

/** The catalog agent. Mounted at `/agents/catalog` in `src/app.ts`. */
export function CatalogClaude({ id }: AgentProps) {
  const deps = env as unknown as Env;
  const data = useInitialData<CatalogInitialData>();
  // AECI-2557: model and effort, fixed when the conversation was created.
  const { model, effort } = conversationModel(data, deps.MODEL_EFFORT);
  useModel(model.specifier, { thinkingLevel: effort });
  // AECI-2491: every lookup is observed, so the record list and the
  // catalog-use label come from what the tools returned (`lib/catalog-records.ts`).
  for (const tool of useCatalogRecords(createCatalogTools(deps))) useTool(tool);
  // AECI-2494: the typed product list, fixed when the conversation was created.
  const stackText = stackInstruction(stackOf(data));
  if (stackText) useInstruction(stackText);
  // AECI-2556: the answer's tokens and cost for the test page. Synchronous, as the hook requires.
  useResponseFinish(({ response }) => {
    const usage = currentAnswerUsage(id, response.usage);
    return usage ? { usage } : undefined;
  });
  // AECI-2495: built once from the profile field list, the same bytes every call.
  return CATALOG_INSTRUCTION;
}
// Validated once, on the send that creates the conversation (`lib/stack.ts`).
CatalogClaude.initialData = CatalogInitialDataSchema;
