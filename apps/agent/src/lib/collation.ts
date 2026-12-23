/**
 * Case-insensitive text ordering for this Worker's hand-written SQL (AECI-825).
 *
 * ── WHY THIS IS A MIRROR AND NOT AN IMPORT ───────────────────────────────────
 * `apps/api/src/lib/collation.ts` is the source of truth for this rule, but its
 * helpers return Drizzle `SQL` fragments and Drizzle is deliberately not a
 * dependency of `@aeci/agent` — the agent's catalog tools are hand-written
 * parameterised statements over one `pg` client (`lib/catalog-db.ts`). So the
 * rule is mirrored here as SQL text. `collation.spec.ts` pins the emitted text,
 * and the API module's docblock is the explanation; read it before changing
 * anything here.
 *
 * ── THE RULE, IN ONE PARAGRAPH ───────────────────────────────────────────────
 * The database sorts text by byte value, so a bare `ORDER BY name` puts every
 * capital before every lowercase letter. On this catalog that puts
 * `ADP Workforce Now` above `Access Coins Evo` and sorts `eSUB`, `iSqFt` and
 * `openBIM` after `Zoho`. Sorting on `lower(<column>)` folds ASCII case for the
 * comparison only. (On D1 this was `COLLATE NOCASE`. Postgres has no such
 * collation, and ADR 0065 keeps the database locale open, so no column-level
 * `COLLATE` is written. `lower()` folds ASCII the same under both locales.)
 * `NULLS FIRST` is written out because Postgres puts NULLs last under `ASC`, and
 * the API's `textAsc` states SQLite's old order (AECI-2610).
 *
 * ── THE OBLIGATION THAT COMES WITH IT ────────────────────────────────────────
 * Folding makes ties possible where byte order had none: it reports `ADP` and
 * `adp` as EQUAL. A list with `LIMIT` and no unique trailing term can therefore
 * drop or duplicate a row (AECI-99). **Every folded sort here is followed by an
 * `id` tiebreaker**, and {@link orderByTextThenId} is the only exported form so
 * that it cannot be forgotten.
 *
 * Scope: text a HUMAN READS — names, titles, company names. Not slugs, ids,
 * enum tokens or ISO timestamps, where byte order is already correct and cheaper.
 *
 * Postgres allows only output column names in the `ORDER BY` of a `UNION`, not
 * an expression such as `lower(name)`. A union that sorts by name is therefore
 * wrapped in an outer `SELECT` that does the sort.
 */

/**
 * `ORDER BY lower(<textColumn>) ASC NULLS FIRST, <idColumn> ASC` — the only
 * name-ordering this Worker emits.
 *
 * Both arguments are SQL identifiers written by US, never by the model. Nothing
 * a tool receives from a model reaches this function; model input is bound
 * values only.
 */
export function orderByTextThenId(textColumn: string, idColumn: string): string {
  return `ORDER BY ${textThenIdTerms(textColumn, idColumn)}`;
}

/**
 * The same pair of ORDER BY TERMS, without the `ORDER BY` keyword.
 *
 * Exists for the one shape {@link orderByTextThenId} cannot express: a query
 * that must GROUP rows by an owning id before it sorts them by name — the corpus
 * builder reads every promoted product's taxonomy and integrations in one
 * statement, so its ordering is `product_id ASC` and then this. Splitting the
 * terms out keeps that query on the same rule instead of hand-writing a second
 * spelling of the folded sort next to a forgotten tiebreaker.
 */
export function textThenIdTerms(textColumn: string, idColumn: string): string {
  return `lower(${textColumn}) ASC NULLS FIRST, ${idColumn} ASC`;
}
