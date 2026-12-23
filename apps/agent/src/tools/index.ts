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
 *
 * Every tool gets `DB` through `withReadOnlyDb()` (AECI-2667,
 * `src/lib/read-only-d1.ts`): a statement that is not one plain read throws
 * before D1 sees it.
 */
import type { ToolDefinition } from '@flue/runtime';

import type { AlgoliaCaller } from '../lib/algolia';
import type { ApiCaller } from '../lib/api-client';
import { withReadOnlyDb } from '../lib/read-only-d1';
import { countIntegrationsTool } from './count-integrations';
import { findProductsTool } from './find-products';
import { getPairTool } from './get-pair';
import { getProductTool } from './get-product';
import { getVendorTool } from './get-vendor';
import { integrationsBetweenCategoriesTool } from './integrations-between-categories';
import { integrationsWithPartnersTool } from './integrations-with-partners';
import { listIntegrationsTool } from './list-integrations';
import { resolveTermsTool } from './resolve-terms';
import { similarProductsTool } from './similar-products';

/** The bindings the catalog tools need. Narrower than `Env` so specs can stub it. */
export type CatalogToolDeps = {
  DB: D1Database;
} & ApiCaller &
  AlgoliaCaller;

/**
 * The ten catalog tools. Over D1: `find_products` (with Algolia for typed
 * names, AECI-2489), `count_integrations`, `resolve_terms` and
 * `integrations_between_categories` (AECI-2554). Over the API
 * Worker's public endpoints: `get_product`, `get_vendor`, `get_pair`,
 * `similar_products`, `list_integrations` (which also reads trades from D1)
 * and `integrations_with_partners` (AECI-2561, which checks partner slugs in D1).
 *
 * `search_catalog` (AI Search over the R2 corpus) is deliberately NOT here
 * (AECI-2487). Its corpus copies vendor-written text, and Phase A leaves vendor
 * text out of every lookup. Its code stays in `./search-catalog.ts` for a later
 * measurement. `index.spec.ts` asserts it stays unregistered.
 */
export function createCatalogTools(deps: CatalogToolDeps): ToolDefinition[] {
  const env = withReadOnlyDb(deps);
  return [
    findProductsTool(env),
    countIntegrationsTool(env.DB),
    getProductTool(env),
    getVendorTool(env),
    getPairTool(env),
    listIntegrationsTool(env),
    resolveTermsTool(env.DB),
    similarProductsTool(env),
    integrationsBetweenCategoriesTool(env.DB),
    integrationsWithPartnersTool(env),
  ] as ToolDefinition[];
}
