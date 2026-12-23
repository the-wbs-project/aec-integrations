/**
 * Case-insensitive text ordering (AECI-825).
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────────
 * **A `C` locale sorts by byte value, so a bare `ORDER BY name` lets case decide
 * the order.** (D1's `BINARY` collation did the same.) Every capital letter (0x41–0x5A) beats
 * every lowercase one (0x61–0x7A), which on this catalog produced:
 *
 *   ADP Workforce Now · AEC Integrations · AEC Stack · Access Coins Evo · AccuLynx
 *
 * `ADP` outranks `Access` on `D` vs `c` alone, and `eSUB` / `iSqFt` / `openBIM`
 * land after `Zoho`. AEC product names carry interior capitals and lowercase
 * initials constantly, so this is most of the alphabet, not an edge case.
 *
 * ── THE FIX, AND ITS ONE OBLIGATION ─────────────────────────────────────────────
 * Each ordering sorts on `lower(<operand>)`, so the comparison folds case and the
 * stored value is untouched. It is applied per-`ORDER BY` rather than per-column,
 * so no schema change is involved and nothing about equality, uniqueness, or
 * `WHERE` matching moves. On D1 this was `COLLATE NOCASE`. Postgres has no such
 * collation, and ADR 0065 keeps the database locale open (`AECI_PG_LOCALE`, `C` or
 * `C.UTF-8`) with no column-level `COLLATE`. `lower()` folds ASCII the same way
 * under both locales. Non-ASCII folding depends on the locale chosen in AECI-2596.
 *
 * **The obligation: folding makes ties possible where byte order had none.**
 * Byte order distinguishes `ADP` from `adp`; the folded key calls them equal. Any
 * list paginated with `LIMIT`/`OFFSET` needs a total order or a row on a page
 * boundary can be dropped or duplicated (AECI-99), so every `textAsc`/`textDesc`
 * MUST be followed by something unique, normally `asc(table.id)`. Where the
 * ordering is a `GROUP BY` readout with no id to fall back on, follow it with the
 * raw column (`asc(column)`), whose byte comparison settles the case-only tie.
 *
 * ── SCOPE ───────────────────────────────────────────────────────────────────────
 * For text a HUMAN READS: names, titles, company names, labels. Not for slugs
 * (lowercase by construction, `@aeci/shared/slug`), ids, enum tokens or ISO
 * timestamps, where byte order is already correct and cheaper. The in-memory twin
 * of this module is `compareText` from `@aeci/shared/text-sort`. The two agree
 * across the ASCII catalog.
 *
 * ── COST ────────────────────────────────────────────────────────────────────────
 * `products_name_idx` / `vendors_company_name_idx` index the raw column, so a
 * folded order cannot read the order straight off them and the planner sorts.
 * On a catalog of this size (low thousands) that is cheap, and the list queries
 * already carry filter predicates that mostly defeated the index anyway. If the
 * catalog grows an order of magnitude, add an expression index on `lower(name)`.
 *
 * ── NULL ORDER (AECI-2610, ADR 0065 §2.2) ───────────────────────────────────────
 * SQLite sorts NULL first under `ASC` and last under `DESC`. Postgres does the
 * opposite. So every sort on a column or expression that can be NULL states its NULL
 * order, and states SQLite's own default, so D1 returns the same rows in the same
 * order as before and Postgres will too.
 *
 * - {@link ascNullsFirst} and {@link descNullsLast} are `asc` and `desc` with the
 *   NULL order written out.
 * - {@link textAsc} emits `NULLS FIRST` and {@link textDesc} `NULLS LAST`, on every
 *   column, nullable or not.
 * - {@link blankLast} never yields NULL, so it needs no NULL order.
 *
 * SQLite parses `ASC NULLS FIRST` and `DESC NULLS LAST` to the same sort as a bare
 * `ASC` and `DESC`, so the query plan does not change and an index still serves the
 * order. The other two forms (`ASC NULLS LAST`, `DESC NULLS FIRST`) are not offered:
 * they change today's order. For NULLs last under `ASC`, lead with an `IS NULL` term,
 * as `displayOrderAsc` (`lib/display-order.ts`) does.
 *
 * The audit of every `ORDER BY` in `apps/api/src`, and the rule for when a sort needs
 * one of these, is `docs/API_CONTRACTS.md` §3.2 "NULL order".
 */

import { sql, type SQL, type SQLWrapper } from 'drizzle-orm';

/**
 * `lower(<operand>)`, the folded sort key. Private: every call site wants one of the
 * three direction wrappers below.
 */
function foldCase(column: SQLWrapper): SQL {
  return sql`lower(${column})`;
}

/**
 * A→Z, case-insensitive, NULLs first (SQLite's default for `ASC`). Takes a column OR
 * any SQL fragment, so a `UNION`'s output alias (`textAsc(sql\`"name"\`)`) folds the
 * same way a column does. Follow it with a unique tiebreaker — see the module docblock.
 */
export function textAsc(column: SQLWrapper): SQL {
  return ascNullsFirst(foldCase(column));
}

/**
 * Z→A, case-insensitive, NULLs last (SQLite's default for `DESC`). Same tiebreaker
 * obligation as {@link textAsc}.
 */
export function textDesc(column: SQLWrapper): SQL {
  return descNullsLast(foldCase(column));
}

/** `textAsc` or `textDesc`, chosen by an already-resolved direction flag. */
export function textDir(column: SQLWrapper, ascending: boolean): SQL {
  return ascending ? textAsc(column) : textDesc(column);
}

/**
 * Sort key that puts a NULL or empty-string value LAST (AECI-1243). Use it ahead
 * of {@link textAsc} / {@link textDir} on an optional name, so a row the UI shows
 * as "Unnamed" lands after the named rows in either direction. The key itself is
 * never NULL (`coalesce` first), so it needs no NULL order (AECI-2610):
 *
 * ```ts
 * .orderBy(blankLast(profiles.displayName), textAsc(profiles.displayName), asc(profiles.id))
 * ```
 *
 * The expression is a boolean (`false` sorts before `true`), so it always sorts
 * ascending and never flips with the name's direction.
 */
export function blankLast(column: SQLWrapper): SQL {
  return sql`coalesce(${column}, '') = ''`;
}

/**
 * `<operand> ASC NULLS FIRST` (AECI-2610). SQLite's default for `ASC`, written out so
 * Postgres, whose default is NULLs last, returns the same order. Use it for every
 * ascending sort on a column or expression that can be NULL, unless an earlier term
 * already puts the NULLs in place.
 */
export function ascNullsFirst(operand: SQLWrapper): SQL {
  return sql`${operand} asc nulls first`;
}

/**
 * `<operand> DESC NULLS LAST` (AECI-2610). SQLite's default for `DESC`, written out
 * so Postgres, whose default is NULLs first, returns the same order. Use it for every
 * descending sort on a column or expression that can be NULL, unless an earlier term
 * already puts the NULLs in place.
 */
export function descNullsLast(operand: SQLWrapper): SQL {
  return sql`${operand} desc nulls last`;
}
