/**
 * The database locale: the ONE setting that says how a Postgres database is created
 * (ADR 0065 §2.2 item 5, §5.1, AECI-2596).
 *
 * The choice is open. Chris ruled on 2026-12-21 to wait for PlanetScale's answer before
 * picking between libc `LOCALE 'C'` and the built-in provider's `C.UTF-8`. Both keep byte
 * order for ids, slugs and timestamps. They differ only in how `lower()` and `upper()`
 * treat non-ASCII letters: libc `C` folds ASCII only, built-in `C.UTF-8` folds all of
 * Unicode. So nothing in the code, the DDL, the tests or the docs may depend on which one
 * wins. No column carries a `COLLATE` clause, and no test asserts non-ASCII case folding.
 *
 * Every tool that creates a database (the test harness, local dev, the migration runner)
 * reads the locale from here, and only from here. It comes from the env var
 * `AECI_PG_LOCALE`, which takes `C` or `C.UTF-8`.
 *
 * This module runs in Node tooling only, never in the Worker: the Worker connects to a
 * database that already exists.
 */

/** The two locales ADR 0065 keeps open. */
export const PG_LOCALES = ['C', 'C.UTF-8'] as const;
export type PgLocale = (typeof PG_LOCALES)[number];

/** The env var that names the locale. */
export const PG_LOCALE_ENV = 'AECI_PG_LOCALE';

/**
 * PROVISIONAL TEST-ONLY DEFAULT, pending AECI-2596. A local run needs some value, so an
 * unset `AECI_PG_LOCALE` reads as `C`. This is not the production choice. Change it, or
 * remove it, when PlanetScale answers.
 */
const PROVISIONAL_TEST_ONLY_DEFAULT: PgLocale = 'C';

/** The locale named by `AECI_PG_LOCALE`. Throws on any other value, so a typo is loud. */
export function pgLocale(
  env: Readonly<Record<string, string | undefined>> = process.env,
): PgLocale {
  const raw = env[PG_LOCALE_ENV]?.trim();
  if (!raw) return PROVISIONAL_TEST_ONLY_DEFAULT;
  if ((PG_LOCALES as readonly string[]).includes(raw)) return raw as PgLocale;
  throw new Error(`${PG_LOCALE_ENV} must be one of ${PG_LOCALES.join(', ')}, got "${raw}".`);
}

/**
 * The `CREATE DATABASE` options for a locale. `template0` because the server's own
 * template may have been made with another locale, and Postgres copies a template's
 * locale unless it is `template0`. A database cloned FROM a database made here inherits
 * its locale, so a clone needs no options of its own.
 */
export function createDatabaseOptions(locale: PgLocale = pgLocale()): string {
  return locale === 'C'
    ? `TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER libc LOCALE 'C'`
    : `TEMPLATE template0 ENCODING 'UTF8' LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8' LOCALE 'C'`;
}

/** `initdb` flags for a local server. The server locale stays `C` under both choices:
 *  each database states its own locale when it is created. */
export const INITDB_FLAGS: readonly string[] = ['--encoding=UTF8', '--locale=C'];
