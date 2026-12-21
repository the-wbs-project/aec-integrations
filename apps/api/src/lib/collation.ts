/**
 * Case-insensitive text ordering for D1 (AECI-825).
 *
 * ── WHY THIS EXISTS ─────────────────────────────────────────────────────────────
 * **SQLite's default collation is `BINARY`, so a bare `ORDER BY name` sorts by
 * byte value and case decides the order.** Every capital letter (0x41–0x5A) beats
 * every lowercase one (0x61–0x7A), which on this catalog produced:
 *
 *   ADP Workforce Now · AEC Integrations · AEC Stack · Access Coins Evo · AccuLynx
 *
 * `ADP` outranks `Access` on `D` vs `c` alone, and `eSUB` / `iSqFt` / `openBIM`
 * land after `Zoho`. AEC product names carry interior capitals and lowercase
 * initials constantly, so this is most of the alphabet, not an edge case.
 *
 * ── THE FIX, AND ITS ONE OBLIGATION ─────────────────────────────────────────────
 * `COLLATE NOCASE` folds ASCII `A–Z` onto `a–z` for the comparison only; the
 * stored value is untouched. It is applied per-`ORDER BY` rather than per-column,
 * so no migration and no schema change is involved and nothing about equality,
 * uniqueness, or `WHERE` matching moves.
 *
 * **The obligation: `NOCASE` makes ties possible where `BINARY` had none.**
 * `BINARY` distinguishes `ADP` from `adp`; `NOCASE` calls them equal. Any list
 * paginated with `LIMIT`/`OFFSET` needs a total order or a row on a page boundary
 * can be dropped or duplicated (AECI-99) — so every `textAsc`/`textDesc` MUST be
 * followed by something unique, normally `asc(table.id)`. Where the ordering is a
 * `GROUP BY` readout with no id to fall back on, follow it with the raw column
 * (`asc(column)`), whose `BINARY` comparison settles the case-only tie.
 *
 * ── SCOPE ───────────────────────────────────────────────────────────────────────
 * For text a HUMAN READS: names, titles, company names, labels. Not for slugs
 * (lowercase by construction — `@aeci/shared/slug`), ids, enum tokens, ISO
 * timestamps or `sqlite_master` bookkeeping, where `BINARY` is already correct and
 * cheaper. The in-memory twin of this module is `compareText` from
 * `@aeci/shared/text-sort`; the two agree across the ASCII catalog.
 *
 * ── COST ────────────────────────────────────────────────────────────────────────
 * `products_name_idx` / `vendors_company_name_idx` are `BINARY` indexes, so a
 * `NOCASE` order can no longer read the order straight off them and SQLite builds
 * a transient b-tree instead. On a catalog of this size (low thousands) that is
 * microseconds, and the list queries already carry filter predicates that mostly
 * defeated the index anyway. If the catalog grows an order of magnitude, add a
 * `name COLLATE NOCASE` index rather than reverting this.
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
 * `<operand> COLLATE NOCASE` — the bare expression. Private: every call site wants
 * one of the three direction wrappers below, and a bare `COLLATE` dropped into an
 * arbitrary position is easy to get wrong.
 */
function nocase(column: SQLWrapper): SQL {
  return sql`${column} collate nocase`;
}

/**
 * A→Z, case-insensitive, NULLs first (SQLite's default for `ASC`). Takes a column OR
 * any SQL fragment, so a `UNION`'s output alias (`textAsc(sql\`"name"\`)`) folds the
 * same way a column does. Follow it with a unique tiebreaker — see the module docblock.
 */
export function textAsc(column: SQLWrapper): SQL {
  return ascNullsFirst(nocase(column));
}

/**
 * Z→A, case-insensitive, NULLs last (SQLite's default for `DESC`). Same tiebreaker
 * obligation as {@link textAsc}.
 */
export function textDesc(column: SQLWrapper): SQL {
  return descNullsLast(nocase(column));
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
 * The expression is 0/1, so it always sorts ascending and never flips with the
 * name's direction.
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
