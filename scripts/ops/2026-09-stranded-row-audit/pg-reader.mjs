// pg-reader.mjs: the strand audit's read-only connection to the app database on Postgres
// (AECI-2636, DRAFT for the AECI-2594 move, pending the go ruling AECI-2600).
//
// It replaces `wrangler d1 execute --remote`. The audit stays a plain `.mjs` run by `node`,
// so it cannot import the TypeScript helper `apps/api/scripts/lib/pg-script.ts`. This file
// follows that helper's rules instead:
//
//   - The connection string comes from `AECI_PG_URL_<TIER>_READONLY`, the same name the
//     helper builds for the `readonly` role. The audit never writes, so it never asks for
//     any other role.
//   - The string is never printed. An unset or malformed variable is named, not echoed, and
//     a driver error is scrubbed of the string and its password before it is shown.
//   - `int8` (every `count(*)`) and `numeric` read as JavaScript numbers, as the app's own
//     client reads them (`apps/api/src/db/pg-client.ts`). D1 returned numbers, and the
//     audit adds counts together.
//
// `pg` is a dependency of `apps/api`, not of the repo root, so it is resolved from there.

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const API_PACKAGE = join(HERE, '..', '..', '..', 'apps', 'api', 'package.json');

/** The tiers the audit can read. `local` replaced the retired D1 `preview` name. */
export const PG_AUDIT_TIERS = ['local', 'staging', 'demo', 'production'];

/** The env var holding the read-only connection string for `tier`. */
export function readonlyUrlEnvVar(tier) {
  return `AECI_PG_URL_${tier.toUpperCase()}_READONLY`;
}

/** Replace the connection string, its password and its decoded password in `text`. */
export function redact(text, connectionString) {
  const secrets = new Set([connectionString]);
  try {
    const url = new URL(connectionString);
    if (url.password) {
      secrets.add(url.password);
      secrets.add(decodeURIComponent(url.password));
    }
  } catch {
    // Not parseable: the whole string is still scrubbed.
  }
  let out = String(text);
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) {
    if (s) out = out.split(s).join('[redacted]');
  }
  return out;
}

/** The checked connection string for `tier`. Throws, naming the variable, when it is unset
 *  or is not a postgres URL. */
export function readonlyConnectionString(tier, env = process.env) {
  const name = readonlyUrlEnvVar(tier);
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(
      `${name} is not set. It holds the read-only connection string for ${tier}. ` +
        'Export it in this shell, or map the GitHub environment secret of the same name in CI.',
    );
  }
  if (!/^postgres(ql)?:\/\//.test(value)) {
    throw new Error(`${name} is not a postgres:// or postgresql:// URL. Its value is not shown.`);
  }
  return value;
}

/**
 * The SELECT-list fragment that projects the vendor-held columns of table alias `alias` as
 * `claimedAt` and `origin`, the names `isVendorHeld` reads
 * (`../2026-09-retraction-consumer/vendor-held.mjs`).
 *
 * The alias is QUOTED. Postgres folds an unquoted `AS claimedAt` to `claimedat`, which
 * `isVendorHeld` does not read, so an unquoted alias would silently report every
 * vendor-held row as AECi's to delete.
 */
export function vendorHeldSelectSql(alias) {
  return `${alias}.claimed_at AS "claimedAt", ${alias}.origin AS origin`;
}

const INT8_OID = 20;
const NUMERIC_OID = 1700;

/**
 * Open one read-only connection to `tier`. Returns `{ rows(sql), end() }`. Every failure
 * is an Error whose message holds no part of the connection string; the caller's handler
 * routes it to exit 2 ("could not check").
 */
export async function openAuditReader(tier, env = process.env) {
  const connectionString = readonlyConnectionString(tier, env);
  const require = createRequire(API_PACKAGE);
  const pg = require('pg');
  const numeric = (value) => Number(value);
  const types = {
    getTypeParser(oid, format) {
      if (oid === INT8_OID || oid === NUMERIC_OID) return numeric;
      return pg.types.getTypeParser(oid, format);
    },
  };
  const client = new pg.Client({
    connectionString,
    application_name: 'strand-audit',
    connectionTimeoutMillis: 15_000,
    types,
  });
  client.on('error', () => {});
  try {
    await client.connect();
    // Belt and braces on top of the read-only role: this session cannot write.
    await client.query('SET default_transaction_read_only = on');
  } catch (err) {
    await client.end().catch(() => {});
    // No `cause`: a driver error printed through `util.inspect` could show the string.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(
      `could not connect to ${tier} as the read-only role (${readonlyUrlEnvVar(tier)}): ${redact(
        err?.message ?? err,
        connectionString,
      )}`,
    );
  }
  return {
    async rows(sql) {
      try {
        return (await client.query(sql)).rows;
      } catch (err) {
        // eslint-disable-next-line preserve-caught-error -- see the connect error above
        throw new Error(
          `query failed on ${tier}: ${redact(err?.message ?? err, connectionString)}`,
        );
      }
    },
    end: () => client.end().catch(() => {}),
  };
}
