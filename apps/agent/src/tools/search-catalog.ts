/**
 * `search_catalog` — semantic retrieval over the R2 corpus, via AI Search.
 *
 * ── NOT REGISTERED IN PHASE A ───────────────────────────────────────────────
 * AECI-2487 took this tool out of the agent's tool set (`src/tools/index.ts`).
 * The corpus it reads copies vendor-written text verbatim, such as the
 * description and "How teams use it", and Phase A leaves vendor text out of
 * every lookup until the screening job exists (`docs/design/catalog-chat-plan.md`
 * §5a, plan question 7). The code stays for a later measurement of whether
 * vague questions fail without it. Registering it again needs the corpus to
 * leave vendor text out first.
 *
 * ── PASSAGES, NOT AN ANSWER ─────────────────────────────────────────────────
 * AI Search (the service formerly called AutoRAG) exposes two shapes. `search()`
 * retrieves scored CHUNKS with their source references. `chatCompletions()` runs
 * retrieval AND generation, returning prose. We call `search()`.
 *
 * That is not a style preference. The answering model here IS the agent — Flue
 * has already chosen it, given it the system instruction, and given it five other
 * tools. Calling the generation form would put a SECOND, unbriefed model between
 * the corpus and the agent: its answer would arrive as an opaque paragraph with
 * no per-passage provenance, the agent would have to trust or re-derive it, and
 * any measurement of the agent would be measuring a second model nobody chose.
 * So this tool returns passages and the agent does the answering.
 *
 * Docs read for the call shape:
 *   https://developers.cloudflare.com/ai-search/api/search/workers-binding/
 *   https://developers.cloudflare.com/changelog/post/2026-04-16-ai-search-namespace-binding/
 *
 * ── WHY THE BINDING IS NARROWED HERE AND NOT IN `Env` ───────────────────────
 * `src/env.ts` types `AI_SEARCH` as `unknown` because
 * `@cloudflare/workers-types` ships no type for it yet. Widening `Env` to hold a
 * hand-written shape would make every other consumer of `Env` trust a guess. So
 * the interface lives here, next to the one call site that depends on it, and
 * {@link asAiSearch} is the single narrowing point: if the runtime shape turns
 * out to differ, exactly one function is wrong.
 *
 * ── NO `fetch` IN THIS MODULE ───────────────────────────────────────────────
 * The AECI-666 rule is "release every `fetch` response body you do not read".
 * There is no `fetch` here: the binding call is an RPC that returns a decoded
 * object, with no `Response` and no body to release. `search-catalog.spec.ts`
 * asserts that by scanning the source, so the rule stays discharged if someone
 * later adds an HTTP fallback — they will have to make the drain explicit.
 */
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';

import { CORPUS_PREFIX } from '../lib/corpus';

/** Hard ceiling on passages returned, whatever the model asks for. AI Search's
 *  own `max_num_results` accepts 1-50; this is the tool's own, tighter cap. */
export const MAX_PASSAGES = 8;

/**
 * Minimum similarity for a chunk to be returned. AI Search's own default is 0.4;
 * this is not lowered, because a retrieval tool that always returns something is
 * a fabrication surface — "the catalog has no record of it" must stay reachable.
 */
export const MATCH_THRESHOLD = 0.4;

/**
 * The AI Search instance this Worker queries.
 *
 * The binding is a NAMESPACE binding on `default` (`wrangler.jsonc`
 * `ai_search_namespaces`), which is why an instance id is needed at call time —
 * a namespace binding reaches every instance in the namespace, so the caller
 * says which. Preview and production bind the same namespace on the same
 * account, so the id is tier-scoped: sharing one index across tiers would let a
 * preview reindex answer production questions.
 */
export function aiSearchInstanceId(tier: string | undefined): string {
  return `aeci-catalog-${tier === 'production' ? 'production' : 'preview'}`;
}

// ───────────────────────────────────────────────────────────────────────────
// The hand-written binding interface. See the docblock above for why it is here.
// ───────────────────────────────────────────────────────────────────────────

type AiSearchChunk = {
  id?: string;
  score?: number;
  text?: string;
  item?: { key?: string; metadata?: Record<string, unknown> };
};

type AiSearchResponse = { search_query?: string; chunks?: AiSearchChunk[] };

type AiSearchInstance = {
  search(options: {
    query: string;
    ai_search_options?: { retrieval?: { max_num_results?: number; match_threshold?: number } };
  }): Promise<AiSearchResponse>;
};

type AiSearchNamespace = { get(instanceId: string): AiSearchInstance };

/** The ONE place the `unknown` binding is narrowed. Returns null when absent. */
function asAiSearch(binding: unknown): AiSearchNamespace | null {
  if (binding === null || typeof binding !== 'object') return null;
  const candidate = binding as { get?: unknown };
  return typeof candidate.get === 'function' ? (binding as AiSearchNamespace) : null;
}

// ───────────────────────────────────────────────────────────────────────────
// Tool
// ───────────────────────────────────────────────────────────────────────────

/** One retrieved passage, with enough provenance for the agent to cite it. */
export type CatalogPassage = {
  /** Product slug, from the document's `slug` metadata or its R2 key. */
  slug: string | null;
  /** The document's `# ` heading when the chunk carries one, else null. */
  title: string | null;
  /** Primary vendor slug, from document metadata. */
  vendor: string | null;
  /** `application` | `connector` | `hybrid`, from document metadata. */
  role: string | null;
  score: number | null;
  text: string;
};

export const SearchCatalogInput = v.object({
  query: v.pipe(
    v.string(),
    v.description(
      'A natural-language question or phrase, e.g. "which estimating tools sync budgets to Sage".',
    ),
  ),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_PASSAGES))),
});

export type SearchCatalogArgs = v.InferOutput<typeof SearchCatalogInput>;

export type SearchCatalogResult = {
  query: string;
  count: number;
  passages: CatalogPassage[];
  /** Set only when retrieval could not run at all. */
  message?: string;
};

/** Recover a slug from a corpus object key (`products/<slug>.md`). */
function slugFromKey(key: string | undefined): string | null {
  if (!key || !key.startsWith(CORPUS_PREFIX)) return null;
  const rest = key.slice(CORPUS_PREFIX.length);
  return rest.endsWith('.md') ? rest.slice(0, -'.md'.length) : rest;
}

/**
 * Recover the document title from the passage text.
 *
 * The title is NOT in metadata, and that is a hard constraint rather than an
 * oversight: AI Search allows five custom metadata fields per instance and
 * `src/lib/corpus.ts` spends all five (`type`, `slug`, `vendor`, `role`,
 * `updated_at`). A chunk that does not contain the document's `# ` heading
 * therefore has no title, and the agent cites the slug instead.
 */
function titleFromText(text: string): string | null {
  for (const line of text.split('\n')) {
    if (line.startsWith('# ')) return line.slice(2).trim() || null;
  }
  return null;
}

function metaString(metadata: Record<string, unknown> | undefined, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === 'string' && value !== '' ? value : null;
}

export async function searchCatalog(
  binding: unknown,
  tier: string | undefined,
  args: SearchCatalogArgs,
): Promise<SearchCatalogResult> {
  const query = args.query.trim();
  if (query === '') {
    return { query, count: 0, passages: [], message: 'An empty query retrieves nothing.' };
  }

  const namespace = asAiSearch(binding);
  if (!namespace) {
    return {
      query,
      count: 0,
      passages: [],
      message: 'Catalog search is unavailable: the AI Search binding is not configured.',
    };
  }

  const limit = Math.min(args.limit ?? MAX_PASSAGES, MAX_PASSAGES);

  let response: AiSearchResponse;
  try {
    response = await namespace.get(aiSearchInstanceId(tier)).search({
      query,
      ai_search_options: {
        retrieval: { max_num_results: limit, match_threshold: MATCH_THRESHOLD },
      },
    });
  } catch (error) {
    // Fail soft and say so. A thrown tool turns into an agent turn that cannot
    // recover; a message the model can read lets it fall back to find_products.
    return {
      query,
      count: 0,
      passages: [],
      message: `Catalog search failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const passages: CatalogPassage[] = (response.chunks ?? []).slice(0, limit).map((chunk) => {
    const text = typeof chunk.text === 'string' ? chunk.text : '';
    const metadata = chunk.item?.metadata;
    return {
      slug: metaString(metadata, 'slug') ?? slugFromKey(chunk.item?.key),
      title: titleFromText(text),
      vendor: metaString(metadata, 'vendor'),
      role: metaString(metadata, 'role'),
      score: typeof chunk.score === 'number' ? chunk.score : null,
      text,
    };
  });

  return { query, count: passages.length, passages };
}

/** Build the tool. Not registered in Phase A; see the docblock above. */
export const searchCatalogTool = (binding: unknown, tier: string | undefined) =>
  defineTool({
    name: 'search_catalog',
    description:
      'Search the AECi catalog by meaning rather than by exact name. Takes a natural-language ' +
      'question and returns passages from product documents: description, taxonomy, the ' +
      'vendor-authored "how teams use it" narrative, and the integration list. Each passage names ' +
      'the product slug it came from, so follow up with get_product or get_pair for exact facts. ' +
      'Use this when you do not know which product to look up; use find_products when you already ' +
      `know the name. At most ${MAX_PASSAGES} passages.`,
    input: SearchCatalogInput,
    async run({ data }) {
      return { output: await searchCatalog(binding, tier, data) };
    },
  });
