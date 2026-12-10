/**
 * The three controlled vocabularies the lookups filter on (AECI-2489):
 * categories, trades (`docs/TRADES_VOCABULARY.md`) and data objects
 * (`docs/DATA_OBJECT_VOCABULARY.md`).
 *
 * Read from the `taxonomy_*` tables in D1, not from the docs' JSON mirrors.
 * The tables are what the catalog's rows point at, so a slug found here is a
 * slug every filter accepts. Categories have no mirror at all. Every slug this
 * module returns comes from a row; none is built from the model's words.
 *
 * Nothing here is vendor-written. The terms and their aliases are AECi's seeds.
 * Descriptions are not read.
 */
import { compareText } from '@aeci/shared/text-sort';

/** The facets, in the order results report them. */
export const FACETS = ['category', 'trade', 'data_object'] as const;
export type Facet = (typeof FACETS)[number];

/** One fixed statement per facet. Table names are ours, never the model's. */
const TERMS_SQL: Record<Facet, string> = {
  category: 'SELECT t.slug AS slug, t.name AS name, NULL AS aliases FROM taxonomy_categories t',
  trade: 'SELECT t.slug AS slug, t.name AS name, t.aliases AS aliases FROM taxonomy_trades t',
  data_object:
    'SELECT t.slug AS slug, t.name AS name, t.aliases AS aliases FROM taxonomy_data_objects t',
};

const SLUG_EXISTS_SQL: Record<Facet, string> = {
  category: 'SELECT t.slug AS slug FROM taxonomy_categories t WHERE t.slug = ?',
  trade: 'SELECT t.slug AS slug FROM taxonomy_trades t WHERE t.slug = ?',
  data_object: 'SELECT t.slug AS slug FROM taxonomy_data_objects t WHERE t.slug = ?',
};

export type Term = { facet: Facet; slug: string; name: string; aliases: string[] };

/** How a plain word matched a term. */
export type MatchStrength = 'exact' | 'partial';

export type TermMatch = {
  facet: Facet;
  slug: string;
  name: string;
  match: MatchStrength;
  /** The slug, name or alias the word matched. */
  matched_on: string;
};

/** Partial matching needs at least this many characters, so "a" matches nothing. */
const MIN_PARTIAL_LENGTH = 3;

function parseAliases(value: unknown): string[] {
  if (typeof value !== 'string' || value === '') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((a): a is string => typeof a === 'string') : [];
  } catch {
    return [];
  }
}

/** Every term of the requested facets. */
export async function loadTerms(db: D1Database, facets: readonly Facet[]): Promise<Term[]> {
  const out: Term[] = [];
  for (const facet of facets) {
    const { results } = await db
      .prepare(TERMS_SQL[facet])
      .all<{ slug: string; name: string; aliases: unknown }>();
    for (const row of results) {
      out.push({ facet, slug: row.slug, name: row.name, aliases: parseAliases(row.aliases) });
    }
  }
  return out;
}

/** Whether a slug is a real term of the facet. */
export async function slugExists(db: D1Database, facet: Facet, slug: string): Promise<boolean> {
  const row = await db.prepare(SLUG_EXISTS_SQL[facet]).bind(slug).first<{ slug: string }>();
  return row !== null;
}

/** Lower case, `&` as "and", punctuation and hyphens as spaces. */
export function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** A crude singular: "rfis" → "rfi", "budgets" → "budget". Enough for matching. */
function singular(value: string): string {
  return value.length > 3 && value.endsWith('s') ? value.slice(0, -1) : value;
}

function sameWord(a: string, b: string): boolean {
  return a === b || singular(a) === singular(b);
}

/** Whether `needle` appears in `haystack` as whole words. */
function containsWords(haystack: string, needle: string): boolean {
  return (
    ` ${haystack} `.includes(` ${needle} `) || ` ${haystack} `.includes(` ${singular(needle)} `)
  );
}

function matchTerm(term: Term, query: string): TermMatch | null {
  const keys = [term.slug, term.name, ...term.aliases];
  for (const key of keys) {
    if (sameWord(normalize(key), query)) {
      return {
        facet: term.facet,
        slug: term.slug,
        name: term.name,
        match: 'exact',
        matched_on: key,
      };
    }
  }
  if (query.length < MIN_PARTIAL_LENGTH) return null;
  for (const key of keys) {
    const k = normalize(key);
    if (k.length >= MIN_PARTIAL_LENGTH && (containsWords(k, query) || containsWords(query, k))) {
      return {
        facet: term.facet,
        slug: term.slug,
        name: term.name,
        match: 'partial',
        matched_on: key,
      };
    }
  }
  return null;
}

/**
 * The terms a plain word could mean. Exact matches first, then partial ones.
 * Inside each, facets in {@link FACETS} order, then A to Z by name (case never
 * decides, AECI-825), then slug.
 */
export function matchTerms(terms: readonly Term[], word: string): TermMatch[] {
  const query = normalize(word);
  if (query === '') return [];
  const facetRank = (f: Facet) => FACETS.indexOf(f);
  return terms
    .map((term) => matchTerm(term, query))
    .filter((m): m is TermMatch => m !== null)
    .sort(
      (a, b) =>
        Number(a.match === 'partial') - Number(b.match === 'partial') ||
        facetRank(a.facet) - facetRank(b.facet) ||
        compareText(a.name, b.name) ||
        (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0),
    );
}
