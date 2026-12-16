/**
 * `find_products` — the agent's catalog filter, straight over the `DB` binding.
 *
 * ── THE SQL RULES THIS FILE OBEYS (all four are non-negotiable) ──────────────
 *  1. **Hand-written, parameterised, explicit column list.** No `SELECT *`. The
 *     model never supplies SQL, a table name, a column name, or a sort
 *     direction — its input reaches the statement only as bound values.
 *  2. **`COLLATE NOCASE` plus an `id` tiebreaker** on the name ordering
 *     (AECI-825 / `lib/collation.ts`). `NOCASE` calls `ADP` and `adp` EQUAL, so
 *     a capped list with no unique trailing term can drop or duplicate a row.
 *  3. **A hard row cap**, {@link MAX_ROWS}, applied as a bound `LIMIT` on every
 *     call. The model can ask for fewer, never for more. The TRUE number of
 *     matches still comes back, as `total`: a `COUNT(*) OVER ()` window column
 *     is computed before `LIMIT` applies (AECI-2554). Without it the model
 *     could only report "25", the size of the page. A bound `OFFSET` pages
 *     through the rest (AECI-2560), in the same order, so the model can read
 *     every match and not only the first page.
 *  4. **Only public columns leave.** The row is the short shape the tool
 *     documents; nothing on `src/lib/columns.ts`'s denylist is returned, and
 *     `tools/index.spec.ts` asserts that over the real output. The provenance
 *     columns the display rule reads are dropped before the row leaves.
 *
 * Only promoted rows that are not hidden are visible (`visibleProductSql`,
 * AECI-1238, the rule `count_integrations` already applies). That is the same
 * membership rule the public site and the Algolia index use, so the agent
 * cannot answer from, or count, a record the site would not show.
 *
 * ── APPLICATIONS BY DEFAULT (AECI-2554) ──────────────────────────────────────
 * A category holds connectors too: "Accounting & ERP" lists Celigo and Agave
 * ERP Sync. "How many ERPs?" must not count them. So a list or count with no
 * name and no `productRole` counts {@link DEFAULT_ROLES}: applications and
 * hybrids. A hybrid is an application that also powers integrations (AnyWare
 * Apps, Datagrid). The site treats it as an endpoint product
 * (`STAGE_1_5_SPEC.md` §13.6, AECI-1087), so it stays in. Only pure
 * connectors drop out. With a typed NAME, every role matches unless a role is
 * passed: a name lookup resolves one product, and "Zapier" must still resolve.
 * Every result says which roles it counted, in `roles_counted`.
 *
 * ── COMPANY FACTS ON EACH ROW (AECI-2560) ────────────────────────────────────
 * "ERPs built by a public company" took one `get_product` call per product
 * when the row carried only the vendor's name. Each row now carries the
 * primary vendor's slug and the two facts the product page's vendor card
 * shows, `company_size` and `ownership_type` (`ProductDetail.vendor_facts`).
 * They pass the same rule as that card (`STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §6.23): `publicCompanyFact` from `@aeci/shared/company-facts-display`, with
 * no corrections read (the card reads none), and a fact AECi hid while it
 * checks it is `null`, as `maskProductDetail` masks it. A fact the rule hides
 * is `null`, never "Unknown".
 *
 * The ownership filter matches the value a reader would see, not the stored
 * one. SQL narrows to the stored value; the rule then runs on each row in
 * TypeScript, and the total and the page are taken after it. So a filtered
 * call reads every row with that stored ownership, with no `LIMIT`. The rule
 * is not written a second time in SQL.
 */
import { defineTool } from '@flue/runtime';
import * as v from 'valibot';

import {
  OWNERSHIP_TYPES,
  type CompanySizeBand,
  type OwnershipType,
} from '@aeci/shared/company-fact-vocabularies';
import { publicCompanyFact } from '@aeci/shared/company-facts-display';
import { visibleProductSql } from '@aeci/shared/listing-visibility';

import { ALGOLIA_MAX_HITS, algoliaProductSlugs, type AlgoliaCaller } from '../lib/algolia';
import { orderByTextThenId } from '../lib/collation';
import { slugExists, type Facet } from '../lib/vocabulary';

/** Hard ceiling on rows returned, whatever the model asks for. */
export const MAX_ROWS = 25;

/** Hard ceiling on the offset. Far past the catalog's size; it only bounds the bind. */
export const MAX_OFFSET = 10_000;

/** `promotion_status` value that marks a row live on the public site. */
const PROMOTED = 'promoted';

/** The closed product-role vocabulary (`products_product_role_check`). */
export const PRODUCT_ROLES = ['application', 'connector', 'hybrid'] as const;
export type ProductRole = (typeof PRODUCT_ROLES)[number];

/** What the model may pass as a role: one role, or `all`. */
export const ROLE_CHOICES = [...PRODUCT_ROLES, 'all'] as const;
export type RoleChoice = (typeof ROLE_CHOICES)[number];

/**
 * The roles a list or count covers when the model names none. Applications
 * and hybrids: the products a practitioner means by "ERPs" or "estimating
 * tools". Pure connectors (Zapier, Celigo, Agave ERP Sync) are left out.
 */
export const DEFAULT_ROLES: readonly ProductRole[] = ['application', 'hybrid'];

/**
 * The roles one call counts. An explicit choice wins. With none, a name
 * lookup matches every role and a list or count gets {@link DEFAULT_ROLES}.
 */
export function rolesFor(choice: RoleChoice | undefined, hasName: boolean): ProductRole[] {
  if (choice === 'all') return [...PRODUCT_ROLES];
  if (choice !== undefined) return [choice];
  return hasName ? [...PRODUCT_ROLES] : [...DEFAULT_ROLES];
}

/** The `p.product_role IN (?, …)` clause and its binds. Roles are bound, never interpolated. */
export function roleClause(
  alias: string,
  roles: readonly ProductRole[],
): { sql: string; binds: string[] } {
  return {
    sql: `${alias}.product_role IN (${roles.map(() => '?').join(', ')})`,
    binds: [...roles],
  };
}

const ROLE_DESCRIPTION =
  'Which product roles to count: "application", "connector" (such as Zapier), "hybrid" or ' +
  '"all". Leave it out for applications and hybrids, which is what a person means by ' +
  '"ERPs" or "estimating tools". With a name, every role matches unless you pass one.';

export const FindProductsInput = v.object({
  name: v.optional(
    v.pipe(v.string(), v.description('Case-insensitive substring of the product name.')),
  ),
  category: v.optional(
    v.pipe(v.string(), v.description('Category taxonomy slug, e.g. "estimating".')),
  ),
  trade: v.optional(v.pipe(v.string(), v.description('Trade taxonomy slug, e.g. "roofing".'))),
  productRole: v.optional(v.pipe(v.picklist(ROLE_CHOICES), v.description(ROLE_DESCRIPTION))),
  ownershipType: v.optional(
    v.pipe(
      v.picklist(OWNERSHIP_TYPES),
      v.description(
        'Only products whose company has this ownership, as the product page shows it: ' +
          '"public", "private", "subsidiary" or "nonprofit". A company with no ownership ' +
          'shown never matches.',
      ),
    ),
  ),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_ROWS))),
  offset: v.optional(
    v.pipe(
      v.number(),
      v.integer(),
      v.minValue(0),
      v.maxValue(MAX_OFFSET),
      v.description('Rows to skip, for the next page. Use the "next_offset" a result gives.'),
    ),
  ),
});

export type FindProductsArgs = v.InferOutput<typeof FindProductsInput>;

export type ProductRow = {
  slug: string;
  name: string;
  product_role: string;
  vendor_name: string | null;
  vendor_slug: string | null;
  /** The primary vendor's ownership, under the §6.23 display rule. `null` when not shown. */
  ownership_type: OwnershipType | null;
  /** The primary vendor's size band, under the same rule. */
  company_size: CompanySizeBand | null;
};

/** One row as the statement returns it, with what the display rule reads. */
type RawRow = {
  slug: string;
  name: string;
  product_role: string;
  vendor_name: string | null;
  vendor_slug: string | null;
  owned_at: string | null;
  ownership_type: string | null;
  ownership_source_url: string | null;
  ownership_checked_at: string | null;
  ownership_hidden: number;
  company_size: string | null;
  company_size_source_url: string | null;
  company_size_checked_at: string | null;
  company_size_hidden: number;
  total_count: number;
};

/**
 * An active hide on one vendor field that still masks: the API's
 * `noActiveHideSql` for a vendor, with `hideMasksSql`'s snapshot test
 * (`apps/api/src/lib/field-hides.ts`). `field` and `column` are constants
 * written here, never model input.
 */
function vendorFieldHiddenSql(field: 'ownership_type' | 'company_size'): string {
  return (
    'EXISTS (SELECT 1 FROM field_hides fh WHERE fh.entity_type = ' +
    `'vendor' AND fh.entity_id = v.id AND fh.field = '${field}' AND fh.cleared_at IS NULL ` +
    `AND (fh.hidden_value IS NULL OR fh.hidden_value IS json_quote(v.${field})))`
  );
}

/** The row a caller sees: the two facts under the display rule, provenance dropped. */
export function toProductRow(raw: RawRow): ProductRow {
  const ownership = raw.ownership_hidden
    ? null
    : publicCompanyFact(raw.ownership_type, {
        sourceUrl: raw.ownership_source_url,
        checkedAt: raw.ownership_checked_at,
        ownedAt: raw.owned_at,
      });
  const size = raw.company_size_hidden
    ? null
    : publicCompanyFact(raw.company_size, {
        sourceUrl: raw.company_size_source_url,
        checkedAt: raw.company_size_checked_at,
        ownedAt: raw.owned_at,
      });
  return {
    slug: raw.slug,
    name: raw.name,
    product_role: raw.product_role,
    vendor_name: raw.vendor_name,
    vendor_slug: raw.vendor_slug,
    ownership_type: ownership as OwnershipType | null,
    company_size: size as CompanySizeBand | null,
  };
}

/**
 * Escape a model-supplied substring for `LIKE`. `%`, `_` and the escape
 * character itself are the wildcards; without this, a search for `100%` matches
 * everything. The value still travels as a BOUND parameter — this only stops it
 * being read as a pattern.
 */
function likeContains(value: string): string {
  return `%${value.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/** One page of rows, and how many rows match in all. */
export type ProductPage = {
  rows: ProductRow[];
  /** Every matching row, not just this page. */
  total: number;
  /** Rows skipped before this page. */
  offset: number;
  roles: ProductRole[];
};

/**
 * The query. Exported separately from the tool so it is testable without a Flue
 * agent session, and so the SQL is readable in one piece.
 *
 * `total` is a `COUNT(*) OVER ()` window column. SQLite computes the window
 * over every row the WHERE clause keeps, before `LIMIT` cuts the page, so it is
 * the true number of matches in the same statement and the same snapshot.
 */
export async function findProductsPage(
  db: D1Database,
  args: FindProductsArgs,
  algoliaSlugs: readonly string[] = [],
): Promise<ProductPage> {
  // The first bind belongs to the vendor subquery, which precedes the WHERE
  // clause in the statement; placeholders are positional, so its value goes first.
  const joinBinds: unknown[] = [PROMOTED];
  const where: string[] = ['p.promotion_status = ?', visibleProductSql('p')];
  const binds: unknown[] = [PROMOTED];

  const name = args.name?.trim() ?? '';
  const hasName = name !== '';
  if (hasName) {
    // AECI-2489: a name matches by substring OR because Algolia matched it
    // (typos, short names). The slugs travel as bound values, one placeholder
    // each. With no Algolia slugs this is the substring match alone.
    const slugs = algoliaSlugs.slice(0, ALGOLIA_MAX_HITS);
    const slugClause = slugs.length > 0 ? ` OR p.slug IN (${slugs.map(() => '?').join(', ')})` : '';
    where.push(`(p.name LIKE ? ESCAPE '\\'${slugClause})`);
    binds.push(likeContains(name), ...slugs);
  }
  if (args.category !== undefined && args.category.trim() !== '') {
    where.push(
      'EXISTS (SELECT 1 FROM product_categories pc ' +
        'JOIN taxonomy_categories tc ON tc.id = pc.category_id ' +
        'WHERE pc.product_id = p.id AND tc.slug = ?)',
    );
    binds.push(args.category.trim());
  }
  if (args.trade !== undefined && args.trade.trim() !== '') {
    where.push(
      'EXISTS (SELECT 1 FROM product_trades pt ' +
        'JOIN taxonomy_trades tt ON tt.id = pt.trade_id ' +
        'WHERE pt.product_id = p.id AND tt.slug = ?)',
    );
    binds.push(args.trade.trim());
  }
  // Bound, not interpolated. The picklist means only the three
  // CHECK-constrained tokens (or `all`, expanded to them) can get here.
  const roles = rolesFor(args.productRole, hasName);
  const role = roleClause('p', roles);
  where.push(role.sql);
  binds.push(...role.binds);

  // The ownership filter narrows on the stored value here. The display rule
  // runs per row below, and the page is cut after it (see the file header).
  const ownershipFilter = args.ownershipType;
  if (ownershipFilter !== undefined) {
    where.push('COALESCE(v.ownership_type, v.public_private) = ?');
    binds.push(ownershipFilter);
  }

  const limit = Math.min(args.limit ?? MAX_ROWS, MAX_ROWS);
  const offset = Math.min(Math.max(args.offset ?? 0, 0), MAX_OFFSET);
  const pageBinds = ownershipFilter === undefined ? [limit, offset] : [];

  // The primary vendor is picked in a subquery, restricted to promoted vendors
  // so an unpromoted company can never ride out on a promoted product. A
  // subquery, not a JOIN on `product_vendors`: `is_primary` defaults to 1 and
  // has no unique index, so a co-owned product can have two primary rows. A
  // JOIN would list it twice and the window would count it twice. The
  // subquery takes one, A to Z by company name, so each product is one row.
  const sql = [
    'SELECT p.slug AS slug, p.name AS name, p.product_role AS product_role,',
    '       v.company_name AS vendor_name, v.slug AS vendor_slug, v.owned_at AS owned_at,',
    '       COALESCE(v.ownership_type, v.public_private) AS ownership_type,',
    '       v.public_private_source_url AS ownership_source_url,',
    '       v.public_private_checked_at AS ownership_checked_at,',
    `       ${vendorFieldHiddenSql('ownership_type')} AS ownership_hidden,`,
    '       v.company_size AS company_size,',
    '       v.company_size_source_url AS company_size_source_url,',
    '       v.company_size_checked_at AS company_size_checked_at,',
    `       ${vendorFieldHiddenSql('company_size')} AS company_size_hidden,`,
    '       COUNT(*) OVER () AS total_count',
    'FROM products p',
    'LEFT JOIN vendors v ON v.id = (SELECT pv.vendor_id FROM product_vendors pv',
    '          JOIN vendors pvv ON pvv.id = pv.vendor_id AND pvv.promotion_status = ?',
    '          WHERE pv.product_id = p.id AND pv.is_primary = 1',
    `          ${orderByTextThenId('pvv.company_name', 'pvv.id')} LIMIT 1)`,
    `WHERE ${where.join(' AND ')}`,
    orderByTextThenId('p.name', 'p.id'),
    ...(ownershipFilter === undefined ? ['LIMIT ? OFFSET ?'] : []),
  ].join('\n');

  const { results } = await db
    .prepare(sql)
    .bind(...joinBinds, ...binds, ...pageBinds)
    .all<RawRow>();

  if (ownershipFilter === undefined) {
    // An offset past the end returns no row, so no row carries the window
    // count. Read the total from the first page instead.
    const total =
      results.length === 0 && offset > 0
        ? (await findProductsPage(db, { ...args, offset: 0, limit: 1 }, algoliaSlugs)).total
        : (results[0]?.total_count ?? 0);
    return { rows: results.map(toProductRow), total, offset, roles };
  }
  // Every row with the stored value is here, in order. Keep the ones a reader
  // would see with that value, then cut the page.
  const shown = results.map(toProductRow).filter((row) => row.ownership_type === ownershipFilter);
  return {
    rows: shown.slice(offset, offset + limit),
    total: shown.length,
    offset,
    roles,
  };
}

/** The page's rows alone. The stack resolver and the older specs read this shape. */
export async function findProducts(
  db: D1Database,
  args: FindProductsArgs,
  algoliaSlugs: readonly string[] = [],
): Promise<ProductRow[]> {
  return (await findProductsPage(db, args, algoliaSlugs)).rows;
}

/** How a name was matched, reported so a miss can be read correctly. */
export type NameMatch = 'typo-tolerant' | 'exact-substring';

export type FindProductsResult = {
  /** Rows on this page. */
  count: number;
  /** Every product that matches, not just this page (AECI-2554). */
  total: number;
  /** True when the list is not the whole match: other pages exist. */
  truncated: boolean;
  /** Rows skipped before this page. */
  offset: number;
  /** The offset of the next page, or `null` on the last page. */
  next_offset: number | null;
  /** The product roles the list and the total cover. */
  roles_counted: ProductRole[];
  name_match?: NameMatch;
  /** A category or trade slug that is not in the vocabulary. No query ran. */
  unknown_filters?: { facet: Facet; slug: string }[];
  note?: string;
  products: ProductRow[];
};

/** Category and trade slugs the vocabulary does not hold. A guessed slug gets "unknown", not a false 0. */
async function unknownFilters(
  db: D1Database,
  args: FindProductsArgs,
): Promise<{ facet: Facet; slug: string }[]> {
  const asked: { facet: Facet; slug: string }[] = [];
  const category = args.category?.trim();
  const trade = args.trade?.trim();
  if (category) asked.push({ facet: 'category', slug: category });
  if (trade) asked.push({ facet: 'trade', slug: trade });
  const unknown: { facet: Facet; slug: string }[] = [];
  for (const filter of asked) {
    if (!(await slugExists(db, filter.facet, filter.slug))) unknown.push(filter);
  }
  return unknown;
}

/**
 * What the model is told about the page. It names the next offset, so reading
 * the whole list is one call per page with no arithmetic (AECI-2560).
 */
export function pageNote(page: ProductPage, nextOffset: number | null): string | undefined {
  const { total, offset } = page;
  const count = page.rows.length;
  if (count === 0 && offset > 0 && total > 0) {
    return `The offset ${offset} is past the end. There are ${total} in all; the last page starts before it.`;
  }
  if (total <= count) return undefined;
  const shown = `Showing ${offset + 1} to ${offset + count} of ${total}, A to Z. The total is ${total}.`;
  return nextOffset === null
    ? `${shown} This is the last page.`
    : `${shown} For the next page, call find_products again with the same filters and offset ${nextOffset}.`;
}

function resultOf(page: ProductPage, nameMatch?: NameMatch): FindProductsResult {
  const count = page.rows.length;
  const truncated = page.total > count;
  const end = page.offset + count;
  const nextOffset = count > 0 && end < page.total ? end : null;
  const note = pageNote(page, nextOffset);
  return {
    count,
    total: page.total,
    truncated,
    offset: page.offset,
    next_offset: nextOffset,
    roles_counted: page.roles,
    ...(nameMatch ? { name_match: nameMatch } : {}),
    ...(note ? { note } : {}),
    products: page.rows,
  };
}

/**
 * The tool's whole run: check the filter slugs, ask Algolia for the slugs a
 * typed name could mean, then read the rows from D1. Algolia failing in any
 * way leaves the substring match.
 */
export async function runFindProducts(
  deps: { DB: D1Database } & AlgoliaCaller,
  args: FindProductsArgs,
): Promise<FindProductsResult> {
  const name = args.name?.trim();
  const unknown = await unknownFilters(deps.DB, args);
  if (unknown.length > 0) {
    return {
      count: 0,
      total: 0,
      truncated: false,
      offset: args.offset ?? 0,
      next_offset: null,
      roles_counted: rolesFor(args.productRole, Boolean(name)),
      unknown_filters: unknown,
      note: 'No such term in the catalog vocabulary. Use resolve_terms to find a real slug.',
      products: [],
    };
  }
  if (!name) return resultOf(await findProductsPage(deps.DB, args));
  const algolia = await algoliaProductSlugs(deps, name);
  const page = await findProductsPage(deps.DB, args, algolia.ok ? algolia.slugs : []);
  return resultOf(page, algolia.ok ? 'typo-tolerant' : 'exact-substring');
}

export const findProductsTool = (deps: { DB: D1Database } & AlgoliaCaller) =>
  defineTool({
    name: 'find_products',
    description:
      'Find AEC software products in the AECi catalog by name, category slug, trade slug, ' +
      "product role and the company's ownership. Every filter is optional. Without a name or a " +
      'role it counts applications and hybrids only, not connectors; "roles_counted" says which ' +
      'roles it counted. Names match with typo tolerance when site search is reachable, else by ' +
      'exact substring; "name_match" says which. Returns "total", the number of products that ' +
      'match, and a page of short rows, A to Z by name: slug, name, product role, the primary ' +
      'vendor\'s name and slug, and its "ownership_type" and "company_size" as the product page ' +
      'shows them (null when the page shows none). Not the full record. At most ' +
      `${MAX_ROWS} rows a page; "truncated" says other pages exist, and "next_offset" is the ` +
      'offset of the next one (null on the last page). Answer "how many" from "total". Use ' +
      'get_product with a returned slug for detail. A category or trade slug the vocabulary ' +
      'lacks comes back in "unknown_filters"; get real slugs from resolve_terms.',
    input: FindProductsInput,
    async run({ data }) {
      return { output: await runFindProducts(deps, data) };
    },
  });
