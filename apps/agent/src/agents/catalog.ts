'use agent';
import { env } from 'cloudflare:workers';
import { useInitialData, useInstruction, useModel, useTool } from '@flue/runtime';

import type { Env } from '../env';
import { useCatalogRecords } from '../lib/catalog-records';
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
 */

/** The system instruction. */
const INSTRUCTION = [
  'You answer questions about the AECi catalog: software products used in',
  'architecture, engineering and construction, the companies that make them, and',
  'the integrations between them.',
  '',
  'Answer only from the tools. The catalog is the source of truth and your own',
  'training data is not: it is stale, it does not know this catalog, and a',
  'plausible-sounding product or integration you did not look up is a fabrication.',
  'If the tools return nothing, say the catalog has no record of it.',
  '',
  'Work in this order. Use find_products to turn a product name into a slug.',
  'Use get_product or get_vendor for detail on one record. Use count_integrations',
  'for how many integrations a product has and how they are delivered. Use',
  'get_pair for whether two specific products integrate and what data flows.',
  "Use list_integrations to list one product's partners, keeping its order.",
  'Use resolve_terms to turn a plain word into a category, trade or data-object slug.',
  'Use similar_products for alternatives to a product; it is not a ranking.',
  '',
  'Be brief and concrete. Name products by their catalog name. Say who attested to',
  'an integration claim when the answer depends on it, because a vendor-confirmed',
  'claim and an unconfirmed one are not the same answer. Never rank or recommend a',
  'product on the basis of any commercial relationship; you cannot see one, and',
  'AECi does not sell placement.',
].join('\n');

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
  return INSTRUCTION;
}
// Validated once, on the send that creates the conversation (`lib/stack.ts`).
CatalogClaude.initialData = CatalogInitialDataSchema;
