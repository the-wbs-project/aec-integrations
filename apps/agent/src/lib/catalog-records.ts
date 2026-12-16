/**
 * The catalog-use check and the record list (AECI-2491,
 * `docs/design/catalog-chat-plan.md` §0 item 6, §5b).
 *
 * ── OUR CODE DECIDES, NOT THE MODEL ─────────────────────────────────────────
 * Whether an answer used the catalog is decided here, from what the Worker
 * itself saw: which lookups ran and what they returned. The model's text is
 * never read. A model can say "according to the catalog" about something it
 * made up; it cannot make a lookup run that did not.
 *
 * ── HOW EACH HALF REACHES THE CLIENT ────────────────────────────────────────
 * Both channels are documented Flue 2.3.1 surfaces
 * (`docs/guide/agent-hooks.md`, `docs/reference/agent-hooks-api.md`):
 *
 *  - **The record list** is a named data part, `data-catalogRecords`, written
 *    by `useDataWriter` from inside each lookup's `run`. The wrapper sees the
 *    tool's own return value, so the records are taken from the result the
 *    Worker produced, before the model reads it. Flue keeps ONE part per name
 *    per response and a later write replaces the earlier one, so every write
 *    carries the whole list so far. The list so far lives in persistent state
 *    ({@link LEDGER_STATE}) because the agent function re-renders before every
 *    model call and a closure would not survive that.
 *  - **The catalog-use label** is response metadata, `catalogUse`, returned by
 *    `useResponseFinish`. Its `response.toolCalls` is Flue's own aggregate of
 *    every tool call in the response, so it is right even when no lookup ran
 *    and nothing was ever written.
 *
 * On the wire the part arrives as a `data-part` chunk and the label as a
 * `message-metadata` chunk (`docs/reference/streaming-protocol.md`). A caller
 * of `handle.read()`, such as the eval suite, gets them as
 * `reply.data.catalogRecords` and `reply.metadata.catalogUse`.
 *
 * ── WHAT COUNTS AS A RECORD ─────────────────────────────────────────────────
 * The top-level record a lookup returned: the products `find_products` listed,
 * the product `get_product` fetched, the vendor `get_vendor` fetched, the pair
 * `get_pair` fetched. Nested references, such as a product's integration
 * partners, are not records the lookup was asked for, so they are not listed.
 * Each extractor is explicit about its tool's output shape. A tool with no
 * extractor still counts as a lookup for the label, and adds no records.
 */
import {
  useAgentStart,
  useDataWriter,
  usePersistentState,
  useResponseFinish,
  type AgentResponseToolCall,
  type ToolDefinition,
} from '@flue/runtime';
import * as v from 'valibot';

/**
 * Where record links point. The agent reads PRODUCTION data on every tier
 * (AECI-2486, README "Both tiers read production data"), so a record's page is
 * the production page.
 */
export const SITE_ORIGIN = 'https://www.aecintegrations.com';

/** The data part's name. On the wire it is `data-catalogRecords`. */
export const RECORDS_PART = 'catalogRecords';

/** The response-metadata key the label rides under. */
export const CATALOG_USE_KEY = 'catalogUse';

/** The persistent-state name of the list so far for the current response. */
export const LEDGER_STATE = 'catalogRecordLedger';

/** The words the test page shows when no lookup succeeded. */
export const NOT_FROM_CATALOG_LABEL = 'Not from the catalog';

/**
 * `category`, `trade` and `data_object` are taxonomy terms from `resolve_terms`.
 * A category and a trade have a public page. A data object has none, so its
 * `href` is `null`.
 */
export const RECORD_TYPES = [
  'product',
  'vendor',
  'integration',
  'category',
  'trade',
  'data_object',
] as const;
export type CatalogRecordType = (typeof RECORD_TYPES)[number];

export const CatalogRecordSchema = v.object({
  type: v.picklist(RECORD_TYPES),
  /** The catalog name. `null` only when the lookup returned a slug and no name. */
  name: v.nullable(v.string()),
  /** The slug. For an integration, `context/other`, the pair page's two segments. */
  slug: v.string(),
  /** The public page, absolute. `null` for a record with no page (a data object). */
  href: v.nullable(v.string()),
});
export type CatalogRecord = v.InferOutput<typeof CatalogRecordSchema>;

/** The data part's payload: every record so far in this response, in first-seen order. */
export const CatalogRecordsPartSchema = v.object({
  records: v.array(CatalogRecordSchema),
});
export type CatalogRecordsPart = v.InferOutput<typeof CatalogRecordsPartSchema>;

/** The response metadata under {@link CATALOG_USE_KEY}. */
export type CatalogUse = {
  /** Catalog lookups that ran, failed ones included. */
  lookups: number;
  /** Catalog lookups that threw. */
  failedLookups: number;
  /** False when no catalog lookup completed. The page shows {@link NOT_FROM_CATALOG_LABEL}. */
  fromCatalog: boolean;
};

// ── Extraction ──────────────────────────────────────────────────────────────

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function productRecord(slug: string, name: string | null): CatalogRecord {
  return {
    type: 'product',
    name,
    slug,
    href: `${SITE_ORIGIN}/products/${encodeURIComponent(slug)}`,
  };
}

/** A `{ slug, name }` object, as every product reference in the payloads carries. */
function productRef(value: unknown): CatalogRecord | null {
  if (!isObject(value)) return null;
  const slug = text(value.slug);
  return slug ? productRecord(slug, text(value.name)) : null;
}

/** The integration record for a pair, linked to its pair page. */
function integrationRecord(context: CatalogRecord, other: CatalogRecord): CatalogRecord {
  return {
    type: 'integration',
    name: context.name && other.name ? `${context.name} and ${other.name}` : null,
    slug: `${context.slug}/${other.slug}`,
    href:
      `${SITE_ORIGIN}/products/${encodeURIComponent(context.slug)}` +
      `/integrations/${encodeURIComponent(other.slug)}`,
  };
}

/** The taxonomy pages the site has (`apps/web/src/app/app.routes.ts`). */
const TERM_PAGES: Readonly<Partial<Record<CatalogRecordType, string>>> = {
  category: 'categories',
  trade: 'trades',
};

/** A `resolve_terms` candidate: `{ facet, slug, name, … }`. */
function termRecord(value: unknown): CatalogRecord | null {
  if (!isObject(value)) return null;
  const slug = text(value.slug);
  const facet = value.facet;
  if (!slug || (facet !== 'category' && facet !== 'trade' && facet !== 'data_object')) return null;
  const page = TERM_PAGES[facet];
  return {
    type: facet,
    name: text(value.name),
    slug,
    href: page ? `${SITE_ORIGIN}/${page}/${encodeURIComponent(slug)}` : null,
  };
}

type Extractor = (output: unknown) => CatalogRecord[];

/**
 * One extractor per lookup, keyed by tool name. Each reads only the shape its
 * tool documents and returns nothing for a "not found" result.
 */
export const RECORD_EXTRACTORS: Readonly<Record<string, Extractor>> = {
  // `{ count, total, next_offset, products: [{ slug, name, vendor_slug, ownership_type, … }] }`
  find_products(output) {
    if (!isObject(output) || !Array.isArray(output.products)) return [];
    return output.products.flatMap((row) => productRef(row) ?? []);
  },

  // `{ product_slug, found, total, by_mechanism }`. No name in the result.
  count_integrations(output) {
    if (!isObject(output) || output.found !== true) return [];
    const slug = text(output.product_slug);
    return slug ? [productRecord(slug, null)] : [];
  },

  // `{ found: true, product: { slug, name, … } }`
  get_product(output) {
    if (!isObject(output) || output.found !== true) return [];
    const record = productRef(output.product);
    return record ? [record] : [];
  },

  // `{ found: true, vendor: { slug, company_name, … } }`
  get_vendor(output) {
    if (!isObject(output) || output.found !== true || !isObject(output.vendor)) return [];
    const slug = text(output.vendor.slug);
    if (!slug) return [];
    return [
      {
        type: 'vendor',
        name: text(output.vendor.company_name),
        slug,
        href: `${SITE_ORIGIN}/vendors/${encodeURIComponent(slug)}`,
      },
    ];
  },

  // `{ found: true, pair: { context_product, other_product, mechanisms, … } }`.
  // With mechanisms, the record is the integration and its pair page. With
  // none, there is no integration on record, so the records are the two
  // products the lookup did return.
  get_pair(output) {
    if (!isObject(output) || output.found !== true || !isObject(output.pair)) return [];
    const context = productRef(output.pair.context_product);
    const other = productRef(output.pair.other_product);
    if (!context || !other) return [];
    const mechanisms = output.pair.mechanisms;
    if (!Array.isArray(mechanisms) || mechanisms.length === 0) return [context, other];
    return [integrationRecord(context, other)];
  },

  // `{ product_slug, found: true, product_name, integrations: [{ partner: { slug, name } }] }`.
  // The product, then one integration per returned row, in the page's order.
  // A result with unknown filters carries no `found` and gives nothing.
  list_integrations(output) {
    if (!isObject(output) || output.found !== true) return [];
    const slug = text(output.product_slug);
    if (!slug) return [];
    const product = productRecord(slug, text(output.product_name));
    const rows = Array.isArray(output.integrations) ? output.integrations : [];
    const integrations = rows.flatMap((row) => {
      const partner = isObject(row) ? productRef(row.partner) : null;
      return partner ? [integrationRecord(product, partner)] : [];
    });
    return [product, ...integrations];
  },

  // `{ term, count, truncated, candidates: [{ facet, slug, name, match, matched_on }] }`.
  // Every candidate is a taxonomy term the lookup returned.
  resolve_terms(output) {
    if (!isObject(output) || !Array.isArray(output.candidates)) return [];
    return output.candidates.flatMap((candidate) => termRecord(candidate) ?? []);
  },

  // `{ found: true, slug, name, products: [{ slug, name, … }] }`.
  // The product asked about, then its "Similar products" in the page's order.
  similar_products(output) {
    if (!isObject(output) || output.found !== true) return [];
    const subject = productRef(output);
    const products = Array.isArray(output.products) ? output.products : [];
    return [...(subject ? [subject] : []), ...products.flatMap((row) => productRef(row) ?? [])];
  },

  // `{ found: true, total, products: [{ slug, name, partner_count, partners: [{ slug, name }] }] }`.
  // Each listed product, then one integration per listed partner, in the
  // result's order. A result with unknown categories carries no `found`.
  integrations_between_categories(output) {
    if (!isObject(output) || output.found !== true || !Array.isArray(output.products)) return [];
    return output.products.flatMap((row) => {
      const product = productRef(row);
      if (!product || !isObject(row)) return [];
      const partners = Array.isArray(row.partners) ? row.partners : [];
      return [
        product,
        ...partners.flatMap((partner) => {
          const other = productRef(partner);
          return other ? [integrationRecord(product, other)] : [];
        }),
      ];
    });
  },

  // `{ found: true, products: [{ slug, name, integrations: [{ partner: { slug, name } }] }],
  //   without_match: [{ slug, name }] }` (AECI-2561). Each product with a match, then one
  // integration per listed row, in the result's order; then each product checked
  // with none, since the lookup returned it too. A refused call carries `found: false`.
  integrations_with_partners(output) {
    if (!isObject(output) || output.found !== true) return [];
    const matched = Array.isArray(output.products) ? output.products : [];
    const without = Array.isArray(output.without_match) ? output.without_match : [];
    return [
      ...matched.flatMap((row) => {
        const product = productRef(row);
        if (!product || !isObject(row)) return [];
        const rows = Array.isArray(row.integrations) ? row.integrations : [];
        return [
          product,
          ...rows.flatMap((integration) => {
            const partner = isObject(integration) ? productRef(integration.partner) : null;
            return partner ? [integrationRecord(product, partner)] : [];
          }),
        ];
      }),
      ...without.flatMap((row) => productRef(row) ?? []),
    ];
  },
};

/** The records one lookup's result holds. A tool with no extractor holds none. */
export function recordsFromToolResult(toolName: string, output: unknown): CatalogRecord[] {
  const extract = RECORD_EXTRACTORS[toolName];
  return extract ? extract(output) : [];
}

/**
 * The identity a record is merged on. For an integration, the two product
 * slugs in either order: `procore/sage` and `sage/procore` are one pair, so a
 * `get_pair` asked the other way round from `list_integrations` does not list
 * it twice (AECI-2495).
 */
export function recordKey(record: CatalogRecord): string {
  if (record.type !== 'integration') return `${record.type}:${record.slug}`;
  return `integration:${record.slug.split('/').sort().join('/')}`;
}

/**
 * Append `next` to `previous`, once per {@link recordKey}, keeping first-seen
 * order. The first sighting's slug and link win. A later sighting fills in a
 * name the first one lacked, so a `count_integrations` slug picks up its name
 * from a later `get_product`.
 */
export function mergeRecords(
  previous: readonly CatalogRecord[],
  next: readonly CatalogRecord[],
): CatalogRecord[] {
  const merged = previous.map((record) => ({ ...record }));
  for (const record of next) {
    const key = recordKey(record);
    const existing = merged.find((r) => recordKey(r) === key);
    if (!existing) merged.push({ ...record });
    else if (existing.name === null && record.name !== null) existing.name = record.name;
  }
  return merged;
}

/**
 * The catalog-use label, from Flue's aggregate of the response's tool calls.
 * Only calls to `catalogToolNames` count. An answer with no completed catalog
 * lookup is not from the catalog: a lookup that threw returned nothing the
 * answer could have used.
 */
export function catalogUseOf(
  toolCalls: readonly AgentResponseToolCall[],
  catalogToolNames: ReadonlySet<string>,
): CatalogUse {
  const calls = toolCalls.filter((call) => catalogToolNames.has(call.tool));
  const failedLookups = calls.filter((call) => call.isError).length;
  return {
    lookups: calls.length,
    failedLookups,
    fromCatalog: calls.length - failedLookups > 0,
  };
}

/** What a tool's `run` returned, reduced to its output value. */
function outputOf(returned: unknown): unknown {
  if (typeof returned === 'string') return returned;
  return isObject(returned) ? returned.output : undefined;
}

/**
 * Wrap a tool so every successful run hands its output to `onOutput`. The
 * return value passes through untouched, and a throw passes through without
 * calling `onOutput`. Exported for tests; the agent uses
 * {@link useCatalogRecords}.
 */
export function withOutputObserver(
  tool: ToolDefinition,
  onOutput: (toolName: string, output: unknown) => void,
): ToolDefinition {
  const run = tool.run.bind(tool) as (context: unknown) => unknown;
  return {
    ...tool,
    async run(context: unknown) {
      const returned = await run(context);
      onOutput(tool.name, outputOf(returned));
      return returned;
    },
  } as ToolDefinition;
}

/**
 * The agent hook. Call it unconditionally in the agent body with the catalog
 * tools, and mount what it returns.
 *
 *  - The data writer is declared on every render, as Flue requires.
 *  - The list so far is reset when a message is delivered (`useAgentStart`,
 *    the documented place to write state before the model runs). A message
 *    that joins a response already running resets it too, so the list then
 *    covers the lookups after that message. The test page never sends while a
 *    response runs, so it does not meet that case.
 *  - Every successful lookup merges its records into the list and writes the
 *    whole list, even when it is empty: "lookups ran and found nothing" is a
 *    different answer from "no lookup ran".
 *  - `useResponseFinish` stamps the label from Flue's own tool-call aggregate.
 */
export function useCatalogRecords(tools: readonly ToolDefinition[]): ToolDefinition[] {
  const writeRecords = useDataWriter(RECORDS_PART, { schema: CatalogRecordsPartSchema });
  const [, setLedger] = usePersistentState<CatalogRecord[]>(LEDGER_STATE, []);
  const names = new Set(tools.map((tool) => tool.name));

  useAgentStart(() => {
    setLedger([]);
  });

  useResponseFinish(({ response }) => ({
    [CATALOG_USE_KEY]: catalogUseOf(response.toolCalls, names),
  }));

  const onOutput = (toolName: string, output: unknown) => {
    const found = recordsFromToolResult(toolName, output);
    let records: CatalogRecord[] = [];
    // The updater runs at call time against the attempt's latest write, so two
    // lookups in one tool batch cannot drop each other's records.
    setLedger((previous) => (records = mergeRecords(previous, found)));
    writeRecords({ records });
  };

  return tools.map((tool) => withOutputObserver(tool, onOutput));
}
