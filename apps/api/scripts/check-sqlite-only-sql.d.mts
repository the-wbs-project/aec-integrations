/**
 * Types for `check-sqlite-only-sql.mjs` (AECI-2601). The gate stays plain `.mjs` because the
 * `lint` script runs it with bare `node`. This declaration lets
 * `src/sqlite-only-sql-guard.spec.ts` import it under `tsc --noEmit`.
 */

export interface SqliteOnlyToken {
  readonly id: string;
  readonly pattern: RegExp;
}

export const DIALECT_FILE: string;
export const BATCH_FILE: string;
export const BAN_DB_BATCH: boolean;
/** AECI-2607: the one file that may read SQLite constraint error text. */
export const ERRORS_FILE: string;
export const CONSTRAINT_TEXT: RegExp;
export const HARNESS_FILE: string;
export const BAN_SYNC_TEST_HANDLE: boolean;
export const SYNC_HANDLE_ALLOWLIST: Readonly<Record<string, number>>;
export const SQLITE_ONLY_TOKENS: readonly SqliteOnlyToken[];

/** True when the gate reads this `apps/api`-relative path. */
export function isScanned(rel: string): boolean;

/** Token counts from string and template literals, the lines of `db.batch(` calls, and
 *  the lines of literals holding SQLite constraint error text (AECI-2607). */
export function scanSource(
  rel: string,
  contents: string,
): { tokens: Record<string, number>; batchLines: number[]; constraintTextLines: number[] };

/** True when the synchronous-test-handle rule (AECI-2617) reads this path. */
export function isSyncHandleScanned(rel: string): boolean;

/** Lines that use the synchronous test handle: `t.raw`, or `.raw.prepare|exec|pragma|transaction`. */
export function syncHandleLines(rel: string, contents: string): number[];

/** One message when a file's synchronous-handle uses differ from its allowance. */
export function compareSyncHandle(rel: string, lines: number[], allowed?: number): string[];

/** One message per token whose count differs from the allowlist entry. */
export function compareToAllowlist(
  rel: string,
  found: Record<string, number>,
  allowed?: Record<string, number>,
): string[];
