/**
 * What the agent can do today, so cases that need more are switched off.
 *
 * Three kinds of need, each with one source:
 *
 * - **Tools** come from the live registry, `createCatalogTools()`. A case that
 *   needs `list_integrations` switches on the moment that tool is registered.
 *   Nothing here has to change.
 * - **Fields** are the named profile fields the lookups return. Plan §7a says
 *   "the test set marks each feature question with the fields it depends on.
 *   When a field ships, those tests are switched on." The list below is that
 *   switch. When the system prompt gains its one list of profile fields
 *   (§7a build rule 1), read it here instead.
 * - **Capabilities** are harness features that are not tools. `my_stack` is the
 *   typed saved software list (AECI-2494): the agent's `initialData`
 *   (`src/lib/stack.ts`), which both drivers send from a case's `stack`.
 */
import { createCatalogTools, type CatalogToolDeps } from '../tools/index';
import type { EvalCase } from './types';

/**
 * Profile fields the lookups return today. Data flows are the only feature
 * source for now (decision 10). `product.features` is absent on purpose.
 */
export const AVAILABLE_FIELDS: readonly string[] = [
  'product.categories',
  'product.trades',
  'integration.data_objects',
  'integration.direction',
  'integration.attestations',
  'integration.mechanism_kind',
  'integration.count',
];

/** Harness capabilities switched on today. `my_stack` shipped with AECI-2494. */
export const AVAILABLE_CAPABILITIES: readonly string[] = ['my_stack'];

/** Names of the tools the agent registers. Building the tools reads no binding. */
export function registeredToolNames(): string[] {
  const unused = {} as CatalogToolDeps;
  return createCatalogTools(unused).map((tool) => tool.name);
}

export type Availability = {
  tools: readonly string[];
  fields: readonly string[];
  capabilities: readonly string[];
};

export function currentAvailability(): Availability {
  return {
    tools: registeredToolNames(),
    fields: AVAILABLE_FIELDS,
    capabilities: AVAILABLE_CAPABILITIES,
  };
}

/** What stops a case running, one entry per missing need. Empty means it runs. */
export function missingNeeds(testCase: EvalCase, available: Availability): string[] {
  const missing: string[] = [];
  for (const tool of testCase.needs?.tools ?? []) {
    if (!available.tools.includes(tool)) missing.push(`tool:${tool}`);
  }
  for (const field of testCase.needs?.fields ?? []) {
    if (!available.fields.includes(field)) missing.push(`field:${field}`);
  }
  for (const capability of testCase.needs?.capabilities ?? []) {
    if (!available.capabilities.includes(capability)) missing.push(`capability:${capability}`);
  }
  for (const field of testCase.validWhileAbsent ?? []) {
    if (available.fields.includes(field)) missing.push(`rewrite:${field} has shipped`);
  }
  return missing;
}
