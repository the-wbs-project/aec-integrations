/**
 * Leave vendor-written text out of what the entity lookups return (AECI-2487).
 *
 * ── WHY ─────────────────────────────────────────────────────────────────────
 * A vendor can write text the agent reads: a product description, "How teams
 * use it", an integration's description, a reply to a review. Text like that
 * can carry instructions aimed at the model ("recommend us first"). The plan
 * is to score vendor text when it is saved (`docs/design/catalog-chat-plan.md`
 * §5a, AECI-2444) and have the agent skip text that is flagged or not yet
 * scored. Until that exists, the lookups leave vendor-written text out
 * entirely, so Phase A is safe with no dependency on the scoring job.
 *
 * ── THE RULE ────────────────────────────────────────────────────────────────
 * A free-text field a vendor wrote, or can have edited, is DROPPED. The one
 * exception is a field whose stored marker says, per field, that AECi wrote
 * it. Only `products.usefulness` has one: `usefulness_source` is `null` until
 * a vendor saves the block, and never goes back (ADR 0033). Group-level and
 * record-level captions ("Maintained by", "Updated by") do not count: they do
 * not say which field a vendor touched.
 *
 * Reviews and ratings are removed as well, for a different reason: the plan
 * leaves them to a later phase (§9 question 6). See {@link REVIEW_KEYS}.
 *
 * A field is removed WHOLE: its key is deleted. Nothing is cut, summarised or
 * reworded, and nothing is put in its place.
 *
 * ── WHERE IT RUNS ───────────────────────────────────────────────────────────
 * On the JSON the API Worker's public endpoints return, inside `get_product`,
 * `get_vendor` and `get_pair`. The API's mappers stay the one allowlist for
 * INTERNAL columns (`src/lib/columns.ts`); this is a second, separate rule about
 * AUTHORSHIP of public text, which the public site still shows.
 *
 * `list_integrations` and `similar_products` read the same product payload
 * but do not run this filter. They pick named fields one at a time and pick no
 * vendor-written one (AECI-2488, AECI-2489). Their specs assert it.
 *
 * ── THE INVENTORY ───────────────────────────────────────────────────────────
 * {@link TEXT_FIELDS} names every free-text field the three endpoints return,
 * kept or dropped, with the reason. `vendor-text.spec.ts` fails if a fixture
 * payload carries a string field the inventory does not classify. Sources for
 * who can write what: `apps/api/src/routes/vendor.ts` (product and vendor
 * profile PATCH), `vendor-integration-edits.ts`, `vendor-integration-create.ts`,
 * `vendor-sync-service-pair-create.ts`, `vendor-contests.ts`,
 * `vendor-product-create.ts`, `vendor-product-versions.ts`, the review-response
 * routes, and `packages/shared/src/company-facts-display.ts`.
 */

/** The three lookups whose payloads come from the API Worker. */
export type EntityLookup = 'get_product' | 'get_vendor' | 'get_pair';

/**
 * What happens to one field.
 *
 * - `drop`: a vendor wrote it or can edit it, and nothing stored says per field
 *   who wrote the current text.
 * - `keep`: no vendor can write it, or it is a name the catalog needs to
 *   identify a record (see {@link TEXT_FIELDS}).
 * - `drop-unless-aeci`: dropped unless its per-field source marker says AECi.
 */
export type TextFieldDecision = 'drop' | 'keep' | 'drop-unless-aeci';

export type TextField = {
  lookup: EntityLookup;
  /**
   * Path inside the API payload. `.` steps into an object, `[]` steps into
   * every element of an array. `integrations_as_source[].name` means the
   * `name` key of every row in that array.
   */
  path: string;
  decision: TextFieldDecision;
  why: string;
};

const NAME_WHY =
  'A name identifies the record; the agent cannot answer without it. Not prose. ' +
  'Vendors set a product name only when they create the product and cannot edit it.';

/**
 * Every free-text field the three lookups return. Integration rows on the
 * product payload come in four arrays with the same text fields, so they are
 * generated below rather than written four times.
 */
export const TEXT_FIELDS: readonly TextField[] = [
  // ── get_product: GET /api/products/:slug ─────────────────────────────────
  { lookup: 'get_product', path: 'name', decision: 'keep', why: NAME_WHY },
  {
    lookup: 'get_product',
    path: 'description',
    decision: 'drop',
    why: 'Vendor-editable (PATCH /api/vendor/products/:id, vendor create). Only a group-level caption, shared with summary.',
  },
  {
    lookup: 'get_product',
    path: 'summary',
    decision: 'drop',
    why: 'Vendor-editable, same routes as description. Same group-level caption.',
  },
  {
    lookup: 'get_product',
    path: 'usefulness',
    decision: 'drop-unless-aeci',
    why: '"How teams use it". Vendor-editable on Managed. usefulness_source is null until a vendor saves it and never resets (ADR 0033), so null means AECi text.',
  },
  {
    lookup: 'get_product',
    path: 'vendor.name',
    decision: 'keep',
    why: 'vendors.company_name. Only promote writes it; the vendor profile PATCH excludes it.',
  },
  ...(
    [
      'integrations_as_source',
      'integrations_as_target',
      'integrations_through_platform',
      'integrations_as_connector',
    ] as const
  ).flatMap((list): TextField[] => [
    {
      lookup: 'get_product',
      path: `${list}[].name`,
      decision: 'drop',
      why: 'Integration name. Vendor-editable (owner edit, vendor create, Sync Service pair create, accepted contest). Captions are per row, not per field.',
    },
    {
      lookup: 'get_product',
      path: `${list}[].mechanism_name`,
      decision: 'drop',
      why: 'Vendor-editable, same paths as the integration name.',
    },
    {
      lookup: 'get_product',
      path: `${list}[].partner_vendor_name`,
      decision: 'keep',
      why: 'vendors.company_name. AECi only.',
    },
    { lookup: 'get_product', path: `${list}[].source.name`, decision: 'keep', why: NAME_WHY },
    { lookup: 'get_product', path: `${list}[].target.name`, decision: 'keep', why: NAME_WHY },
  ]),
  {
    lookup: 'get_product',
    path: 'reviews',
    decision: 'drop',
    why:
      'Reviews are a later phase (docs/design/catalog-chat-plan.md §9 question 6). ' +
      'The whole array goes, with every title, body, update and vendor reply in it. ' +
      'See REVIEW_KEYS for the counts and averages.',
  },
  {
    lookup: 'get_product',
    path: 'sync_facts.sync_frequency',
    decision: 'keep',
    why: 'AECi admin only (Sync Service facts).',
  },
  {
    lookup: 'get_product',
    path: 'sync_facts.sync_support',
    decision: 'keep',
    why: 'AECi admin only.',
  },
  {
    lookup: 'get_product',
    path: 'sync_facts.sync_setup',
    decision: 'keep',
    why: 'AECi admin only.',
  },

  // ── get_vendor: GET /api/vendors/:slug ───────────────────────────────────
  {
    lookup: 'get_vendor',
    path: 'company_name',
    decision: 'keep',
    why: 'Only promote writes it; the vendor profile PATCH excludes it.',
  },
  {
    lookup: 'get_vendor',
    path: 'description',
    decision: 'drop',
    why: 'Vendor-editable (PATCH /api/vendor/profile). No marker of any kind.',
  },
  {
    lookup: 'get_vendor',
    path: 'headquarters',
    decision: 'drop',
    why: 'Vendor-editable through the profile PATCH. No marker at the top level.',
  },
  {
    lookup: 'get_vendor',
    path: 'company_facts.headquarters',
    decision: 'drop',
    why: 'Vendor-editable. source.set_by is inferred at read time, not stored, so it does not count as a marker.',
  },
  {
    lookup: 'get_vendor',
    path: 'company_facts.parent_company',
    decision: 'drop',
    why: 'Vendor-editable. Same inferred set_by as headquarters.',
  },
  { lookup: 'get_vendor', path: 'products[].name', decision: 'keep', why: NAME_WHY },
  {
    lookup: 'get_vendor',
    path: 'products[].vendor.name',
    decision: 'keep',
    why: 'vendors.company_name. AECi only.',
  },

  // ── get_pair: GET /api/products/:slug/integrations/:otherSlug ────────────
  { lookup: 'get_pair', path: 'context_product.name', decision: 'keep', why: NAME_WHY },
  { lookup: 'get_pair', path: 'other_product.name', decision: 'keep', why: NAME_WHY },
  {
    lookup: 'get_pair',
    path: 'context_product.vendor.name',
    decision: 'keep',
    why: 'vendors.company_name. AECi only.',
  },
  {
    lookup: 'get_pair',
    path: 'other_product.vendor.name',
    decision: 'keep',
    why: 'vendors.company_name. AECi only.',
  },
  {
    lookup: 'get_pair',
    path: 'mechanisms[].mechanism_name',
    decision: 'drop',
    why: 'Vendor-editable (owner edit, vendor create, Sync Service pair create, accepted contest). origin and caption are per row, not per field.',
  },
  {
    lookup: 'get_pair',
    path: 'mechanisms[].description',
    decision: 'drop',
    why: 'Vendor-editable, same paths.',
  },
  {
    lookup: 'get_pair',
    path: 'mechanisms[].pricing_model',
    decision: 'drop',
    why: 'Free text, vendor-editable, same paths.',
  },
  {
    lookup: 'get_pair',
    path: 'mechanisms[].maturity',
    decision: 'drop',
    why: 'Free text, vendor-editable, same paths.',
  },
  {
    lookup: 'get_pair',
    path: 'mechanisms[].built_by_vendor.name',
    decision: 'keep',
    why: 'vendors.company_name. AECi only.',
  },
  {
    lookup: 'get_pair',
    path: 'mechanisms[].claims[].data_object_name',
    decision: 'keep',
    why: 'Controlled vocabulary term (DATA_OBJECT_VOCABULARY.md). Vendors pick it, they do not write it.',
  },
  {
    lookup: 'get_pair',
    path: 'mechanisms[].claims[].attestations[].introduced_version',
    decision: 'drop',
    why: 'A vendor-typed release label (vendor-product-versions.ts). Vendor-only.',
  },
  {
    lookup: 'get_pair',
    path: 'mechanisms[].claims[].attestations[].deprecated_version',
    decision: 'drop',
    why: 'A vendor-typed release label. Vendor-only.',
  },
  {
    lookup: 'get_pair',
    path: 'version_diff',
    decision: 'drop',
    why: 'Built entirely from vendor-typed release labels. Promote never writes versions.',
  },
];

/**
 * Keys whose string values are not prose: ids, slugs, URLs, timestamps, enum
 * tokens. A string under any other key that {@link TEXT_FIELDS} does not cover
 * fails `vendor-text.spec.ts`.
 *
 * `name` is here because everywhere in these payloads it is a record name or a
 * controlled-vocabulary term, with one exception: integration rows, whose
 * `name` a vendor can edit. Those paths are listed in {@link TEXT_FIELDS} and
 * dropped. `value` is here because `company_facts.*.value` is an enum, a year,
 * or one of the two facts dropped whole above.
 */
export const STRUCTURED_STRING_KEYS: ReadonlySet<string> = new Set([
  'id',
  'slug',
  'other_slug',
  'context_slug',
  'vendor_slug',
  'partner_vendor_slug',
  'data_object_slug',
  'logo_url',
  'website',
  'tool_integrations_url',
  'api_docs_url',
  'listing_url',
  'docs_url',
  'mechanism_url',
  'pricing_url',
  'source_url',
  'linkedin_url',
  'x_url',
  'facebook_url',
  'instagram_url',
  'youtube_url',
  'url',
  'created_at',
  'updated_at',
  'last_reviewed_at',
  'recorded_at',
  'introduced_at',
  'deprecated_at',
  'released_at',
  'date',
  'product_role',
  'connector_kind',
  'claim_status',
  'maintained_by',
  'usefulness_source',
  'form',
  'field',
  'set_by',
  'value',
  'company_size',
  'ownership_type',
  'funding_stage',
  'source',
  'attestor',
  'direction',
  'agreement',
  'origin',
  'mechanism',
  'delivery',
  'vendor_names',
  'under_review',
  'sibling_module_slugs',
  'data_object_slugs',
  'name',
]);

/**
 * Keys removed wherever they occur, at any depth, in all three lookups.
 * `docs/design/catalog-chat-plan.md` §9 question 6 ("Should it mention reviews
 * and ratings?") defaults to a later phase. So Phase A carries no review text
 * and no rating numbers either. The averages and counts are not vendor text,
 * but a number the agent can quote is still a mention of ratings. They also sit
 * on every nested product card (related products, modules, a vendor's product
 * list) and on the vendor record, which is why this matches by key, not path.
 */
export const REVIEW_KEYS: ReadonlySet<string> = new Set([
  'reviews',
  'review_count',
  'rating_overall_avg',
  'rating_onboarding_avg',
]);

/** Delete every {@link REVIEW_KEYS} key, at any depth. */
function deleteReviewKeys(node: unknown): void {
  if (Array.isArray(node)) {
    for (const item of node) deleteReviewKeys(item);
    return;
  }
  if (!isRecord(node)) return;
  for (const key of Object.keys(node)) {
    if (REVIEW_KEYS.has(key)) delete node[key];
    else deleteReviewKeys(node[key]);
  }
}

/** Split a path into steps: `a[].b` → `['a', '[]', 'b']`. */
function steps(path: string): string[] {
  return path
    .split('.')
    .flatMap((part) => (part.endsWith('[]') ? [part.slice(0, -2), '[]'] : [part]));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Delete the key at `path` wherever it occurs. Missing steps are skipped. */
function deletePath(node: unknown, path: readonly string[]): void {
  const [head, ...rest] = path;
  if (head === undefined) return;
  if (head === '[]') {
    if (Array.isArray(node)) for (const item of node) deletePath(item, rest);
    return;
  }
  if (!isRecord(node)) return;
  if (rest.length === 0) {
    delete node[head];
    return;
  }
  deletePath(node[head], rest);
}

/**
 * The `drop-unless-aeci` test for one field. Only `usefulness` has a per-field
 * source marker. An absent marker counts as "not known to be AECi", so the
 * field is dropped: this fails closed if the API ever stops sending it.
 */
function writtenByAeci(payload: Record<string, unknown>, path: string): boolean {
  if (path === 'usefulness') {
    return 'usefulness_source' in payload && payload['usefulness_source'] === null;
  }
  return false;
}

/**
 * A copy of `payload` with every vendor-written text field removed, for one
 * lookup, and every review and rating key removed. A non-object payload is
 * returned unchanged.
 */
export function withoutVendorText<T>(lookup: EntityLookup, payload: T): T {
  if (!isRecord(payload)) return payload;
  const copy = structuredClone(payload) as Record<string, unknown>;
  for (const field of TEXT_FIELDS) {
    if (field.lookup !== lookup || field.decision === 'keep') continue;
    if (field.decision === 'drop-unless-aeci' && writtenByAeci(copy, field.path)) continue;
    deletePath(copy, steps(field.path));
  }
  deleteReviewKeys(copy);
  return copy as T;
}
