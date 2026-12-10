/**
 * `resolve_terms` — a plain word to the taxonomy slugs it could mean (AECI-2489).
 *
 * "takeoff", "RFIs" or "electrical" become category, trade and data-object
 * slugs the other lookups filter on. Every slug returned is read from a
 * `taxonomy_*` row (`src/lib/vocabulary.ts`), so the model never has to guess
 * one, and an empty result means the vocabulary has no such term.
 *
 * Returns slugs, names and the slug, name or alias that matched. No
 * descriptions and no vendor-written text: the vocabularies are AECi's.
 */
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';

import { FACETS, loadTerms, matchTerms, type TermMatch } from '../lib/vocabulary';

/** Hard ceiling on candidates returned. */
export const MAX_TERMS = 10;

export const ResolveTermsInput = v.object({
  term: v.pipe(
    v.string(),
    v.minLength(1),
    v.maxLength(80),
    v.description('One plain word or short phrase, e.g. "takeoff", "RFIs", "electrical".'),
  ),
  facets: v.optional(
    v.pipe(
      v.array(v.picklist(FACETS)),
      v.description('Limit the search to these vocabularies. Default: all three.'),
    ),
  ),
});

export type ResolveTermsArgs = v.InferOutput<typeof ResolveTermsInput>;

export type ResolveTermsResult = {
  term: string;
  count: number;
  truncated: boolean;
  candidates: TermMatch[];
};

export async function resolveTerms(
  db: D1Database,
  args: ResolveTermsArgs,
): Promise<ResolveTermsResult> {
  const facets = args.facets && args.facets.length > 0 ? args.facets : FACETS;
  const matches = matchTerms(await loadTerms(db, facets), args.term);
  return {
    term: args.term,
    count: Math.min(matches.length, MAX_TERMS),
    truncated: matches.length > MAX_TERMS,
    candidates: matches.slice(0, MAX_TERMS),
  };
}

export const resolveTermsTool = (db: D1Database) =>
  defineTool({
    name: 'resolve_terms',
    description:
      'Match a plain word such as "takeoff", "RFIs" or "MEP" to the catalog\'s controlled ' +
      'vocabularies: categories, trades and data objects (the kinds of data an integration ' +
      'moves). Returns candidate slugs with their names, exact matches first. Use a returned ' +
      'slug as the category, trade or dataObject filter of find_products or list_integrations. ' +
      'Never invent a slug: if this returns nothing, the catalog has no such term. ' +
      `At most ${MAX_TERMS} candidates.`,
    input: ResolveTermsInput,
    async run({ data }) {
      return { output: await resolveTerms(db, data) };
    },
  });
