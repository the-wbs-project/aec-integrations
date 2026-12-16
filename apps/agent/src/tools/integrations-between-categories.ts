/**
 * `integrations_between_categories` — products in one category that integrate
 * with any product in another (AECI-2554).
 *
 * "How many of those ERPs integrate with AI providers?" took the model six
 * calls and still checked only the two AI products it guessed by name. This is
 * one call over the two categories, with the true total.
 *
 * ── WHICH EDGES COUNT ────────────────────────────────────────────────────────
 * The same delivered tier `count_integrations` counts, under the same rules,
 * read from the same helpers. Nothing here is a new visibility rule.
 *
 *  - **Both tables** (`STAGE_1_5_SPEC.md` §13.1): `integrations` (direct
 *    edges) and `connector_evidenced_pairs` (edges delivered through a
 *    connector). A single-table version passes a happy-path test and undercounts
 *    in production; see the docblock in `count-integrations.ts`.
 *  - **Live rows only**: `liveIntegrationSql` and `liveEvidencedPairSql` from
 *    `@aeci/shared/live-integration`. Retired, vetoed, and any row touching a
 *    hidden product or connector drop out.
 *  - **Both endpoints promoted and not hidden** (`visibleProductSql`), as
 *    `count_integrations` requires.
 *
 * An edge is read from both ends: each table contributes one branch per
 * direction, so a product on either side of an edge is found.
 *
 * ── ROLES ────────────────────────────────────────────────────────────────────
 * Both sides default to applications and hybrids, as `find_products` does
 * (`DEFAULT_ROLES`). "ERPs that integrate with AI tools" means products on
 * both sides, not Celigo or Zapier. The result says which roles it counted.
 *
 * ── ORDER ────────────────────────────────────────────────────────────────────
 * Products A to Z by name, then partners A to Z by name. Case never decides
 * the order, and the `id` tiebreaker keeps a capped page stable (AECI-825,
 * `lib/collation.ts`).
 *
 * ── TOTALS ───────────────────────────────────────────────────────────────────
 * `total` is `COUNT(*) OVER ()` over the grouped rows, computed before `LIMIT`,
 * so it is the true number of matching products. `partner_count` is the true
 * number of partners per product; the partner list is capped.
 *
 * ── WHAT A ROW CARRIES ───────────────────────────────────────────────────────
 * Slugs and names only. A product name is the one vendor-touched string the
 * lookups keep, because nothing can be identified without it
 * (`src/lib/vendor-text.ts`). No descriptions, no integration names, no notes.
 *
 * ── SQL RULES ────────────────────────────────────────────────────────────────
 * Hand-written, parameterised, explicit column lists, no `SELECT *`. The model
 * supplies two slugs, two role choices and a number, all as bound values.
 */
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';

import { liveEvidencedPairSql, liveIntegrationSql } from '@aeci/shared/live-integration';
import { visibleProductSql } from '@aeci/shared/listing-visibility';

import { orderByTextThenId } from '../lib/collation';
import { slugExists, type Facet } from '../lib/vocabulary';
import { roleClause, rolesFor, ROLE_CHOICES, type ProductRole } from './find-products';

/** Products returned when the model does not ask for a number. */
export const DEFAULT_ROWS = 25;

/** Hard ceiling on products returned, whatever the model asks for. */
export const MAX_ROWS = 50;

/** Partners listed per product. `partner_count` still gives the true number. */
export const MAX_PARTNERS = 10;

/** `promotion_status` value that marks a row live on the public site. */
const PROMOTED = 'promoted';

const ROLE_HELP =
  '"application", "connector", "hybrid" or "all". Leave it out for applications and hybrids.';

export const IntegrationsBetweenCategoriesInput = v.object({
  category: v.pipe(
    v.string(),
    v.description('Category slug of the products to list, e.g. "accounting-erp".'),
  ),
  partnerCategory: v.pipe(
    v.string(),
    v.description('Category slug the partners must be in, e.g. "ai".'),
  ),
  productRole: v.optional(
    v.pipe(v.picklist(ROLE_CHOICES), v.description(`Roles of the listed products: ${ROLE_HELP}`)),
  ),
  partnerRole: v.optional(
    v.pipe(v.picklist(ROLE_CHOICES), v.description(`Roles of the partners: ${ROLE_HELP}`)),
  ),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_ROWS))),
});

export type IntegrationsBetweenCategoriesArgs = v.InferOutput<
  typeof IntegrationsBetweenCategoriesInput
>;

/** How the pair is delivered: by the products themselves, through a connector, or both ways. */
export type PartnerDelivery = 'direct' | 'connector' | 'both';

export type BetweenPartner = { slug: string; name: string; delivery: PartnerDelivery };

export type BetweenProduct = {
  slug: string;
  name: string;
  /** Every partner in the partner category, not just the ones listed. */
  partner_count: number;
  partners: BetweenPartner[];
};

export type IntegrationsBetweenCategoriesResult =
  | {
      category: string;
      partner_category: string;
      unknown_filters: { facet: Facet; slug: string }[];
      message: string;
    }
  | {
      category: string;
      partner_category: string;
      found: true;
      roles_counted: ProductRole[];
      partner_roles_counted: ProductRole[];
      /** Every product in the category with at least one such partner. */
      total: number;
      returned: number;
      truncated: boolean;
      order: string;
      note?: string;
      products: BetweenProduct[];
    };

export const ORDER_NOTE =
  'Products A to Z by name. Partners A to Z by name, at most ' +
  `${MAX_PARTNERS} per product; "partner_count" is the full number.`;

/**
 * The shared `WITH` clause: every live edge read from both ends, the two
 * product sets, and the edges that join them. Returned with its binds, in
 * placeholder order.
 */
export function betweenCte(
  category: string,
  partnerCategory: string,
  roles: readonly ProductRole[],
  partnerRoles: readonly ProductRole[],
): { sql: string; binds: unknown[] } {
  const side = (alias: string, rs: readonly ProductRole[]) => {
    const role = roleClause('p', rs);
    return {
      sql:
        `${alias} AS (\n` +
        '  SELECT p.id AS id, p.slug AS slug, p.name AS name FROM products p\n' +
        `  WHERE p.promotion_status = ? AND ${visibleProductSql('p')} AND ${role.sql}\n` +
        '    AND EXISTS (SELECT 1 FROM product_categories pc\n' +
        '      JOIN taxonomy_categories tc ON tc.id = pc.category_id\n' +
        '      WHERE pc.product_id = p.id AND tc.slug = ?)\n' +
        ')',
      binds: [PROMOTED, ...role.binds],
    };
  };
  const a = side('side_a', roles);
  const b = side('side_b', partnerRoles);
  const sql = [
    'WITH edges AS (',
    "  SELECT i.source_product_id AS product_id, i.target_product_id AS partner_id, 'direct' AS lane",
    `  FROM integrations i WHERE ${liveIntegrationSql('i')}`,
    '  UNION ALL',
    "  SELECT i.target_product_id AS product_id, i.source_product_id AS partner_id, 'direct' AS lane",
    `  FROM integrations i WHERE ${liveIntegrationSql('i')}`,
    '  UNION ALL',
    "  SELECT cep.product_a_id AS product_id, cep.product_b_id AS partner_id, 'connector' AS lane",
    `  FROM connector_evidenced_pairs cep WHERE ${liveEvidencedPairSql('cep')}`,
    '  UNION ALL',
    "  SELECT cep.product_b_id AS product_id, cep.product_a_id AS partner_id, 'connector' AS lane",
    `  FROM connector_evidenced_pairs cep WHERE ${liveEvidencedPairSql('cep')}`,
    '),',
    `${a.sql},`,
    `${b.sql},`,
    'matches AS (',
    '  SELECT DISTINCT e.product_id AS product_id, e.partner_id AS partner_id, e.lane AS lane',
    '  FROM edges e',
    '  JOIN side_a a ON a.id = e.product_id',
    '  JOIN side_b b ON b.id = e.partner_id',
    ')',
  ].join('\n');
  return { sql, binds: [...a.binds, category, ...b.binds, partnerCategory] };
}

/** One page of products, with the true total in the same statement. */
function pageSql(cte: string): string {
  return [
    cte,
    'SELECT a.id AS id, a.slug AS slug, a.name AS name,',
    '       COUNT(DISTINCT m.partner_id) AS partner_count, COUNT(*) OVER () AS total_count',
    'FROM matches m',
    'JOIN side_a a ON a.id = m.product_id',
    'GROUP BY a.id, a.slug, a.name',
    orderByTextThenId('a.name', 'a.id'),
    'LIMIT ?',
  ].join('\n');
}

/** The partners of the page's products, A to Z. */
function partnersSql(cte: string, productCount: number): string {
  return [
    cte,
    'SELECT m.product_id AS product_id, b.slug AS slug, b.name AS name,',
    '       GROUP_CONCAT(DISTINCT m.lane) AS lanes',
    'FROM matches m',
    'JOIN side_b b ON b.id = m.partner_id',
    `WHERE m.product_id IN (${Array.from({ length: productCount }, () => '?').join(', ')})`,
    'GROUP BY m.product_id, b.id, b.slug, b.name',
    orderByTextThenId('b.name', 'b.id'),
  ].join('\n');
}

function deliveryOf(lanes: string | null): PartnerDelivery {
  const set = new Set((lanes ?? '').split(','));
  if (set.has('direct') && set.has('connector')) return 'both';
  return set.has('connector') ? 'connector' : 'direct';
}

export async function integrationsBetweenCategories(
  db: D1Database,
  args: IntegrationsBetweenCategoriesArgs,
): Promise<IntegrationsBetweenCategoriesResult> {
  const category = args.category.trim();
  const partnerCategory = args.partnerCategory.trim();

  const unknown: { facet: Facet; slug: string }[] = [];
  for (const slug of new Set([category, partnerCategory])) {
    if (!(await slugExists(db, 'category', slug))) unknown.push({ facet: 'category', slug });
  }
  if (unknown.length > 0) {
    return {
      category,
      partner_category: partnerCategory,
      unknown_filters: unknown,
      message: 'No such category in the catalog vocabulary. Use resolve_terms to find a real slug.',
    };
  }

  // A category is always a list, never a name lookup, so the default roles apply.
  const roles = rolesFor(args.productRole, false);
  const partnerRoles = rolesFor(args.partnerRole, false);
  const cte = betweenCte(category, partnerCategory, roles, partnerRoles);
  const limit = Math.min(args.limit ?? DEFAULT_ROWS, MAX_ROWS);

  const { results: page } = await db
    .prepare(pageSql(cte.sql))
    .bind(...cte.binds, limit)
    .all<{ id: string; slug: string; name: string; partner_count: number; total_count: number }>();

  const partnersByProduct = new Map<string, BetweenPartner[]>();
  if (page.length > 0) {
    const ids = page.map((row) => row.id);
    const { results } = await db
      .prepare(partnersSql(cte.sql, ids.length))
      .bind(...cte.binds, ...ids)
      .all<{ product_id: string; slug: string; name: string; lanes: string | null }>();
    for (const row of results) {
      const list = partnersByProduct.get(row.product_id) ?? [];
      if (list.length < MAX_PARTNERS) {
        list.push({ slug: row.slug, name: row.name, delivery: deliveryOf(row.lanes) });
      }
      partnersByProduct.set(row.product_id, list);
    }
  }

  const total = page[0]?.total_count ?? 0;
  const truncated = total > page.length;
  return {
    category,
    partner_category: partnerCategory,
    found: true,
    roles_counted: roles,
    partner_roles_counted: partnerRoles,
    total,
    returned: page.length,
    truncated,
    order: ORDER_NOTE,
    ...(truncated
      ? {
          note: `Showing the first ${page.length} of ${total}, A to Z. The total is ${total}. Say the list was cut.`,
        }
      : {}),
    products: page.map((row) => ({
      slug: row.slug,
      name: row.name,
      partner_count: row.partner_count,
      partners: partnersByProduct.get(row.id) ?? [],
    })),
  };
}

export const integrationsBetweenCategoriesTool = (db: D1Database) =>
  defineTool({
    name: 'integrations_between_categories',
    description:
      'List the products in one category that integrate with any product in a second category, ' +
      'for example accounting and ERP products that integrate with AI products. Takes two ' +
      'category slugs; get them from resolve_terms, never guess them. Counts applications and ' +
      'hybrids on both sides unless a role is passed; "roles_counted" and ' +
      '"partner_roles_counted" say which. Counts integrations the products make themselves and ' +
      'ones delivered through a connector. Returns "total", the number of matching products, ' +
      'and a page A to Z by name, each with its partners in the second category, their number ' +
      `and how each is delivered (direct, connector or both). Default ${DEFAULT_ROWS} products, ` +
      `at most ${MAX_ROWS}; "truncated" says when the page is smaller than the total. Answer ` +
      '"how many" from "total".',
    input: IntegrationsBetweenCategoriesInput,
    async run({ data }) {
      return { output: await integrationsBetweenCategories(db, data) };
    },
  });
