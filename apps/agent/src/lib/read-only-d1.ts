/**
 * The runtime half of "the agent Worker writes nothing to D1" (AECI-2486, AECI-2667).
 *
 * The `DB` binding is the PRODUCTION app database on every tier, and D1 has no
 * read-only binding. `src/read-only.spec.ts` scans the source for write SQL. This
 * wrapper is the second layer: every D1 handle the Worker's code reaches goes
 * through {@link readOnlyD1}, and it refuses, before D1 sees it, any statement
 * that is not one plain read.
 *
 * A statement is a read when:
 *
 *  - its first keyword is `SELECT` or `WITH`;
 *  - it holds no write-shaped SQL ({@link WRITE_SQL}). A `WITH` can lead into an
 *    `INSERT`, `UPDATE` or `DELETE`, so the first keyword alone is not enough;
 *  - it is one statement. Nothing but whitespace follows a `;`.
 *
 * Values travel as bound parameters, never in the SQL text, so catalog data
 * cannot trip the check. `batch()`, `exec()`, `dump()` and `withSession()` throw:
 * none is needed for a read.
 *
 * Wrapped in two places: the tool registry (`src/tools/index.ts`), which covers
 * the agent's tools in their Durable Object, and the Worker's route middleware
 * (`src/app.ts`), which covers every route's `c.env.DB`.
 */

/**
 * SQL that writes data or schema, matched case-insensitively. The statement
 * shapes, not bare words, so English and method names (`.replace(`, `delete`,
 * "reindex the corpus") do not match. The bare keywords (`PRAGMA`, `ATTACH`,
 * `DETACH`, `VACUUM`, `REINDEX`, `TRUNCATE`) count at the start of a string
 * literal or a statement, where SQL would put them.
 */
export const WRITE_SQL = new RegExp(
  [
    String.raw`\bINSERT\s+(?:OR\s+\w+\s+)?INTO\b`,
    String.raw`\bREPLACE\s+INTO\b`,
    String.raw`\bUPDATE\s+(?:OR\s+\w+\s+)?\S+\s+SET\b`,
    String.raw`\bDELETE\s+FROM\b`,
    String.raw`\b(?:CREATE|DROP)\s+(?:TEMP(?:ORARY)?\s+|UNIQUE\s+|VIRTUAL\s+)?(?:TABLE|INDEX|VIEW|TRIGGER)\b`,
    String.raw`\bALTER\s+TABLE\b`,
    String.raw`\bON\s+CONFLICT\b`,
    String.raw`\bATTACH\s+DATABASE\b`,
    String.raw`(?:^|[;'"\x60(]\s*)(?:PRAGMA|ATTACH|DETACH|VACUUM|REINDEX|TRUNCATE)\b`,
  ].join('|'),
  'i',
);

/** The first keyword of a read. */
const READ_START = /^(?:SELECT|WITH)\b/i;

/** Leading whitespace and SQL comments, skipped before the first keyword. */
const LEADING_NOISE = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;

/** Why `sql` is not one plain read, or `null` when it is. */
export function readOnlyViolation(sql: string): string | null {
  const body = sql.replace(LEADING_NOISE, '');
  if (!READ_START.test(body)) return 'it does not start with SELECT or WITH';
  if (WRITE_SQL.test(body)) return 'it holds write SQL';
  const semicolon = body.indexOf(';');
  if (semicolon !== -1 && body.slice(semicolon + 1).trim() !== '') {
    return 'it holds more than one statement';
  }
  return null;
}

export class ReadOnlyD1Error extends Error {
  override readonly name = 'ReadOnlyD1Error';
}

function refuse(what: string): never {
  throw new ReadOnlyD1Error(`[agent] D1 is read-only here: ${what}.`);
}

const WRAPPED = Symbol('readOnlyD1');

/**
 * `db`, able only to prepare plain reads. Wrapping a wrapped handle returns it
 * unchanged.
 */
export function readOnlyD1(db: D1Database): D1Database {
  if ((db as unknown as Record<symbol, unknown>)[WRAPPED]) return db;
  const wrapped = {
    [WRAPPED]: true,
    prepare(sql: string) {
      const why = readOnlyViolation(sql);
      if (why) refuse(`refused a statement because ${why}`);
      return db.prepare(sql);
    },
    batch: () => refuse('batch() is not allowed'),
    exec: () => refuse('exec() is not allowed'),
    dump: () => refuse('dump() is not allowed'),
    withSession: () => refuse('withSession() is not allowed'),
  };
  return wrapped as unknown as D1Database;
}

/**
 * `env` with its `DB` replaced by the read-only handle. A Proxy, not a spread:
 * the Workers `env` object is not guaranteed to copy, and every other binding
 * must stay exactly as it was.
 */
export function withReadOnlyDb<T extends { DB: D1Database }>(env: T): T {
  if (!env.DB) return env;
  const db = readOnlyD1(env.DB);
  return new Proxy(env, {
    get: (target, key, receiver) => (key === 'DB' ? db : Reflect.get(target, key, receiver)),
  });
}
