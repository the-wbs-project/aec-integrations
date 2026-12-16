/**
 * The typed product list that stands in for "My stack" in Phase A (AECI-2494,
 * `docs/design/catalog-chat-plan.md` §7a row 13, §10 item 12).
 *
 * Phase A has no site sign-in, so the agent cannot read a saved stack. The test
 * page takes a typed list of product names instead, resolves them to catalog
 * slugs before the conversation starts, and sends the resolved list as the
 * conversation's `initialData`.
 *
 * ── SET AT CREATION, NEVER BY THE MODEL ─────────────────────────────────────
 * The list follows the pattern the removed Jev toggle used. Flue records
 * `initialData` once, on the send that creates the conversation, and ignores
 * it on every later send (`docs/reference/agent-hooks-api.md`, `useInitialData`).
 * No tool argument can set it. Changing the list means a new conversation.
 *
 * ── NO `stack_*` TABLE IS READ ──────────────────────────────────────────────
 * `docs/MY_STACK_SPEC.md` §4.9: nothing here touches the saved-stack tables.
 * The resolver reads `products` through `find_products`' own run, the same
 * public, promoted-only read the agent's lookup makes, Algolia name matching
 * included. `stack.spec.ts` scans the source for the table prefix.
 */
import * as v from 'valibot';

import { compareText } from '@aeci/shared/text-sort';

import { CHAT_MODEL_KEYS, MODEL_EFFORTS } from '../model';
import { MAX_ROWS, runFindProducts, type ProductRow } from '../tools/find-products';
import type { AlgoliaCaller } from './algolia';

/** Most products a list may hold. Well above any real stack, low enough to bound the lookups. */
export const MAX_STACK = 25;

/** Longest typed name accepted, and longest catalog name carried. */
export const MAX_NAME_LENGTH = 120;

/** Candidates returned for a name that matched more than one product. */
export const MAX_CANDIDATES = 5;

/** A catalog slug: lower-case words joined by single hyphens. */
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * No control characters, no Unicode line or paragraph separators, and no angle
 * brackets. The name reaches the model's instructions, so it must stay one
 * plain line.
 */
const PLAIN_LINE = /^[^\p{Cc}\p{Zl}\p{Zp}<>]+$/u;

export const StackProductSchema = v.object({
  slug: v.pipe(v.string(), v.maxLength(MAX_NAME_LENGTH), v.regex(SLUG)),
  name: v.pipe(v.string(), v.minLength(1), v.maxLength(MAX_NAME_LENGTH), v.regex(PLAIN_LINE)),
});
export type StackProduct = v.InferOutput<typeof StackProductSchema>;

/**
 * The agent's `initialData` schema. Exported so the eval suite sends the same
 * shape the test page does.
 *
 * `model` and `effort` (AECI-2557) pick what the conversation runs on, from an
 * allow-list each: `sonnet` or `opus`, and `low`, `medium` or `high`. Flue
 * records `initialData` once, on the creating send, so both are fixed for the
 * conversation's life. Absent means Sonnet and the `MODEL_EFFORT` var
 * (`conversationModel()` in `src/model.ts`). Anything else rejects the
 * creating send with a 400. The eval suite sends neither, so it scores Sonnet.
 *
 * `v.optional` at the top level is load-bearing. Flue validates `initialData`
 * at the conversation's first contact and rejects the creating send on a
 * mismatch, absence included, unless the schema accepts `undefined`. A `curl`
 * with no `initialData` must keep working.
 */
export const CatalogInitialDataSchema = v.optional(
  v.object({
    stack: v.optional(v.pipe(v.array(StackProductSchema), v.maxLength(MAX_STACK))),
    model: v.optional(v.picklist(CHAT_MODEL_KEYS)),
    effort: v.optional(v.picklist(MODEL_EFFORTS)),
  }),
);
export type CatalogInitialData = v.InferOutput<typeof CatalogInitialDataSchema>;

/** The resolved list from the recorded creation data. Empty when none was sent. */
export function stackOf(data: CatalogInitialData): StackProduct[] {
  return data?.stack ?? [];
}

/**
 * The instruction text that tells the model the list exists. `undefined` for an
 * empty list, so a conversation without one gets no extra text.
 */
export function stackInstruction(stack: readonly StackProduct[]): string | undefined {
  if (stack.length === 0) return undefined;
  const items = stack.map((product) => `- ${product.name} (slug: ${product.slug})`);
  return [
    'The user set this list of the software they already use when the conversation began. ' +
      'It came from the catalog, not from the conversation. Use it when they ask about ' +
      '"my software", "what I use" or "my stack".',
    ...items,
  ].join('\n');
}

// ── Resolution ──────────────────────────────────────────────────────────────

/** One typed name's outcome. */
export type NameResolution =
  | { input: string; status: 'resolved'; product: StackProduct }
  | { input: string; status: 'unknown'; candidates: StackProduct[] };

/** The bindings the resolver reads: D1, and the Algolia settings when they are set. */
export type StackResolverDeps = { DB: D1Database } & AlgoliaCaller;

/** Resolve one typed name to one catalog product. Anything with this signature works. */
export type StackNameResolver = (deps: StackResolverDeps, name: string) => Promise<NameResolution>;

function toStackProduct(row: ProductRow): StackProduct {
  return { slug: row.slug, name: row.name };
}

/** Case-insensitive, accent-sensitive equality, the same rule the site's sort uses. */
function sameName(a: string, b: string): boolean {
  return compareText(a.trim(), b.trim()) === 0;
}

/**
 * The Phase A resolver, over `find_products`' own run (AECI-2495). A typed name
 * matches through the site's Algolia index, which tolerates typos, plus the
 * D1 substring match. Without the Algolia settings, or when Algolia fails in
 * any way, it is the D1 substring match alone (`src/lib/algolia.ts`). D1
 * still decides membership and the A to Z order either way.
 *
 *  - A product whose name equals the typed name resolves.
 *  - Otherwise, exactly one match resolves.
 *  - Otherwise the name is unknown, with up to {@link MAX_CANDIDATES} matches
 *    for the user to pick from.
 *
 * It reads the full {@link MAX_ROWS} rows, not just the candidates, so an
 * exact name that sorts after five longer names containing it still resolves.
 * A short name contained in more than that many names can still miss.
 */
export const resolveStackName: StackNameResolver = async (deps, name) => {
  const { products: rows } = await runFindProducts(deps, { name, limit: MAX_ROWS });
  const exact = rows.find((row) => sameName(row.name, name));
  if (exact) return { input: name, status: 'resolved', product: toStackProduct(exact) };
  const only = rows.length === 1 ? rows[0] : undefined;
  if (only) return { input: name, status: 'resolved', product: toStackProduct(only) };
  return {
    input: name,
    status: 'unknown',
    candidates: rows.slice(0, MAX_CANDIDATES).map(toStackProduct),
  };
};

export const StackResolveRequestSchema = v.object({
  names: v.pipe(
    v.array(
      v.pipe(
        v.string(),
        v.trim(),
        v.minLength(1),
        v.maxLength(MAX_NAME_LENGTH),
        v.regex(PLAIN_LINE),
      ),
    ),
    v.minLength(1),
    v.maxLength(MAX_STACK),
  ),
});
export type StackResolveRequest = v.InferOutput<typeof StackResolveRequestSchema>;

export type StackResolution = {
  /** The list to send as `initialData.stack`. One entry per product, in typed order. */
  stack: StackProduct[];
  /** Every typed name's outcome, in typed order. The page shows the unknown ones. */
  names: NameResolution[];
};

/**
 * Resolve a typed list. Names run one at a time: the list is at most
 * {@link MAX_STACK} Algolia queries and short D1 reads, and sequential calls
 * keep the load on both flat and stay inside the Worker's connection limit.
 * Two names that land on one product give one entry.
 */
export async function resolveStack(
  deps: StackResolverDeps,
  names: readonly string[],
  resolve: StackNameResolver = resolveStackName,
): Promise<StackResolution> {
  const results: NameResolution[] = [];
  for (const name of names) results.push(await resolve(deps, name));

  const stack: StackProduct[] = [];
  for (const result of results) {
    if (result.status !== 'resolved') continue;
    if (!stack.some((product) => product.slug === result.product.slug)) stack.push(result.product);
  }
  return { stack, names: results };
}
