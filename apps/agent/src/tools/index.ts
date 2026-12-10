/**
 * The agent's tool set, in ONE place.
 *
 * Two reasons this is a registry rather than imports in the agent file:
 *
 *  1. **One list, one place.** The agent mounts exactly what this returns. When
 *     the spike ran two agents over one tool set, a second import list would
 *     have let them drift, and the same holds for any agent added later.
 *  2. **The privacy test is data-driven off this function.** `index.spec.ts`
 *     runs EVERY tool this returns and asserts no denied column name appears in
 *     its output (`src/lib/columns.ts`). A tool added here is covered
 *     automatically; a tool that bypasses the registry is not mounted either, so
 *     there is no way to ship one the test has not seen.
 *
 * Tools take their bindings by argument, never from module scope, so a spec can
 * pass the in-memory D1 shim and a stub fetcher.
 */
import type { ToolDefinition } from '@flue/runtime';

import type { ApiCaller } from '../lib/api-client';
import { countIntegrationsTool } from './count-integrations';
import { findProductsTool } from './find-products';
import { getPairTool } from './get-pair';
import { getProductTool } from './get-product';
import { getVendorTool } from './get-vendor';

/** The bindings the catalog tools need. Narrower than `Env` so specs can stub it. */
export type CatalogToolDeps = {
  DB: D1Database;
} & ApiCaller;

/**
 * The five catalog tools: two straight over D1 and three over the API Worker's
 * public endpoints.
 *
 * `search_catalog` (AI Search over the R2 corpus) is deliberately NOT here
 * (AECI-2487). Its corpus copies vendor-written text, and Phase A leaves vendor
 * text out of every lookup. Its code stays in `./search-catalog.ts` for a later
 * measurement. `index.spec.ts` asserts it stays unregistered.
 */
export function createCatalogTools(env: CatalogToolDeps): ToolDefinition[] {
  return [
    findProductsTool(env.DB),
    countIntegrationsTool(env.DB),
    getProductTool(env),
    getVendorTool(env),
    getPairTool(env),
  ] as ToolDefinition[];
}
