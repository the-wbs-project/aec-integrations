// pg-reader.mjs: the ops lanes' connection to the app database on Postgres
// (AECI-2636, DRAFT for the AECI-2594 move, pending the go ruling AECI-2600).
//
// It replaces `wrangler d1 execute --remote` in the strand audit (read-only) and in the
// retraction consumer (`../2026-09-retraction-consumer/consume.mjs`, which writes). Both
// stay plain `.mjs` run by `node`, so they cannot import the TypeScript helper
// `apps/api/scripts/lib/pg-script.ts`. This file follows that helper's rules instead:
//
//   - The connection string comes from `AECI_PG_URL_<TIER>_<ROLE>`, the name the helper
//     builds. The audit reads as `readonly`. The consumer reads as `readonly` and writes
//     as `app`, the role the Worker writes domain rows as.
//   - The string is never printed. An unset or malformed variable is named, not echoed, and
//     a driver error is scrubbed of the string and its password before it is shown.
//   - `int8` (every `count(*)`) and `numeric` read as JavaScript numbers, as the app's own
//     client reads them (`apps/api/src/db/pg-client.ts`). D1 returned numbers, and the
//     lanes add counts together.
//   - A write runs in one SERIALIZABLE transaction, retried whole on a serialization
//     failure or a deadlock, the way `runBatch` does (ADR 0065 §7.1). A throw rolls every
//     statement back, so a partial batch never commits.
//
// The production refusal (`--allow-production`) and the dry-run default stay in each
// script's own argument parser, as they were.
//
// `pg` is a dependency of `apps/api`, not of the repo root, so it is resolved from there.

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const API_PACKAGE = join(HERE, '..', '..', '..', 'apps', 'api', 'package.json');

/** The tiers the lanes can reach. `local` replaced the retired D1 `preview` name. */
export const PG_AUDIT_TIERS = ['local', 'staging', 'demo', 'production'];

/** The roles, as `pg-script.ts` names them. */
export const PG_ROLES = ['app', 'migrator', 'readonly'];

/** The env var holding the connection string for `tier` and `role`. */
export function pgUrlEnvVar(tier, role) {
  return `AECI_PG_URL_${tier.toUpperCase()}_${role.toUpperCase()}`;
}

/** The env var holding the read-only connection string for `tier`. */
export function readonlyUrlEnvVar(tier) {
  return pgUrlEnvVar(tier, 'readonly');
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

/** The checked connection string for `tier` and `role`. Throws, naming the variable, when
 *  it is unset or is not a postgres URL. */
export function pgConnectionString(tier, role, env = process.env) {
  if (!PG_AUDIT_TIERS.includes(tier)) {
    throw new Error(`Unknown tier "${tier}". Use one of ${PG_AUDIT_TIERS.join(', ')}.`);
  }
  if (!PG_ROLES.includes(role)) {
    throw new Error(`Unknown role "${role}". Use one of ${PG_ROLES.join(', ')}.`);
  }
  const name = pgUrlEnvVar(tier, role);
  const value = env[name]?.trim();
  const what = role === 'readonly' ? 'read-only' : role;
  if (!value) {
    throw new Error(
      `${name} is not set. It holds the ${what} connection string for ${tier}. ` +
        'Export it in this shell, or map the GitHub environment secret of the same name in CI.',
    );
  }
  if (!/^postgres(ql)?:\/\//.test(value)) {
    throw new Error(`${name} is not a postgres:// or postgresql:// URL. Its value is not shown.`);
  }
  return value;
}

/** The checked read-only connection string for `tier`. */
export function readonlyConnectionString(tier, env = process.env) {
  return pgConnectionString(tier, 'readonly', env);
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
const JSON_OID = 114;
const JSONB_OID = 3802;

/** SQLSTATEs that mean "run the whole transaction again": serialization failure, deadlock. */
const RETRY_SQLSTATES = new Set(['40001', '40P01']);
/** Attempts per transaction, as `runBatch` makes (ADR 0065 §7.1). */
export const TRANSACTION_ATTEMPTS = 3;

/**
 * Open one connection to `tier` as `role`. Returns `{ rows(sql, params), transaction(statements),
 * end() }`. Every failure is an Error whose message holds no part of the connection string.
 *
 * - `readOnly` sets `default_transaction_read_only`, on top of the role's own grants.
 * - `rawJson` reads `json` and `jsonb` as their text, as the app's client does, so a row
 *   read for a rollback file can be written back verbatim.
 * - `transaction(statements)` runs each statement in order in one SERIALIZABLE
 *   transaction and commits. A throw rolls back. A serialization failure or deadlock
 *   reruns the whole list, up to {@link TRANSACTION_ATTEMPTS} times.
 */
export async function openPgSession(
  tier,
  { role, env = process.env, applicationName = 'aeci-ops', readOnly = false, rawJson = false },
) {
  const connectionString = pgConnectionString(tier, role, env);
  const envVar = pgUrlEnvVar(tier, role);
  const require = createRequire(API_PACKAGE);
  const pg = require('pg');
  const numeric = (value) => Number(value);
  const text = (value) => value;
  const types = {
    getTypeParser(oid, format) {
      if (oid === INT8_OID || oid === NUMERIC_OID) return numeric;
      if (rawJson && (oid === JSON_OID || oid === JSONB_OID)) return text;
      return pg.types.getTypeParser(oid, format);
    },
  };
  const client = new pg.Client({
    connectionString,
    application_name: applicationName,
    connectionTimeoutMillis: 15_000,
    types,
  });
  client.on('error', () => {});
  const what = role === 'readonly' ? 'the read-only role' : `role ${role}`;
  try {
    await client.connect();
    if (readOnly) await client.query('SET default_transaction_read_only = on');
  } catch (err) {
    await client.end().catch(() => {});
    // No `cause`: a driver error printed through `util.inspect` could show the string.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(
      `could not connect to ${tier} as ${what} (${envVar}): ${redact(
        err?.message ?? err,
        connectionString,
      )}`,
    );
  }
  const fail = (prefix, err) => {
    const scrubbed = new Error(`${prefix}: ${redact(err?.message ?? err, connectionString)}`);
    scrubbed.code = err?.code;
    return scrubbed;
  };
  return {
    async rows(sql, params = []) {
      try {
        return (await client.query(sql, params)).rows;
      } catch (err) {
        throw fail(`query failed on ${tier}`, err);
      }
    },
    async transaction(statements) {
      for (let attempt = 1; ; attempt += 1) {
        try {
          await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
          for (const statement of statements) await client.query(statement);
          await client.query('COMMIT');
          return;
        } catch (err) {
          await client.query('ROLLBACK').catch(() => {});
          if (RETRY_SQLSTATES.has(err?.code) && attempt < TRANSACTION_ATTEMPTS) continue;
          throw fail(`transaction rolled back on ${tier}, nothing in it was written`, err);
        }
      }
    },
    end: () => client.end().catch(() => {}),
  };
}

/**
 * Open one read-only connection to `tier`. Returns `{ rows(sql), end() }`. Every failure
 * is an Error whose message holds no part of the connection string; the caller's handler
 * routes it to exit 2 ("could not check").
 */
export async function openAuditReader(tier, env = process.env) {
  const session = await openPgSession(tier, {
    role: 'readonly',
    env,
    applicationName: 'strand-audit',
    readOnly: true,
  });
  return { rows: (sql) => session.rows(sql), end: session.end };
}
