/**
 * pg-script.ts: the one way a Node ops script reaches a Postgres app database
 * (AECI-2636, DRAFT for the AECI-2594 move, pending the go ruling AECI-2600).
 *
 * The Worker reaches Postgres through Hyperdrive (ADR 0065 §2.1). An ops script runs on a
 * laptop or a CI runner and connects directly, with `pg`, as a named database role. This
 * module is the only place that turns a tier and a role into a connection string, so every
 * script gets the same three guards:
 *
 *   1. Named env var per tier and role. The connection string comes from
 *      `AECI_PG_URL_<TIER>_<ROLE>`, for example `AECI_PG_URL_STAGING_MIGRATOR`. The tier is
 *      chosen on the command line, so a production string can never be used by accident by
 *      a run that said `--env staging`. Tiers: `local`, `staging`, `demo`, `production`.
 *      Roles: `app` (the Worker's role, for scripts that write domain rows), `migrator`
 *      (DDL and the reference seeds), `readonly` (reports and dry runs). The roles match the
 *      three AECI-2642 creates per database.
 *   2. Production is refused unless the operator passes `--allow-production`. The refusal
 *      holds for every role and for a dry run too: a production connection is always a
 *      deliberate act.
 *   3. The connection string is never printed. Errors name the env var, never its value,
 *      and any driver error text is scrubbed of the string and its password before it is
 *      shown.
 *
 * A script that supports a dry run gets one by default: `dryRun` is true unless `--apply`
 * is passed (the convention every `ops:*` script already follows).
 *
 * Lint confines these env var names to `scripts/` (`apps/api/eslint.config.mjs`).
 */
import pg from 'pg';

export const PG_TIERS = ['local', 'staging', 'demo', 'production'] as const;
export type PgTier = (typeof PG_TIERS)[number];

export const PG_ROLES = ['app', 'migrator', 'readonly'] as const;
export type PgRole = (typeof PG_ROLES)[number];

/** The env var that holds the connection string for one tier and role. */
export function pgUrlEnvVar(tier: PgTier, role: PgRole): string {
  return `AECI_PG_URL_${tier.toUpperCase()}_${role.toUpperCase()}`;
}

/** An operator-facing failure. Its message never holds a connection string. */
export class PgScriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PgScriptError';
  }
}

export interface PgScriptOptions {
  /** The role this script connects as unless `--role` overrides it. */
  role: PgRole;
  /** True when the script has a dry run. It then defaults to one, and `--apply` writes. */
  supportsDryRun: boolean;
}

export interface PgScriptArgs {
  tier: PgTier;
  role: PgRole;
  envVar: string;
  allowProduction: boolean;
  /** Always false for a script without a dry run. */
  dryRun: boolean;
  /** Every argument this module did not consume, in order, for the script's own parser. */
  rest: string[];
}

export type ParseResult = { ok: true; args: PgScriptArgs } | { ok: false; error: string };

function isTier(v: string): v is PgTier {
  return (PG_TIERS as readonly string[]).includes(v);
}

function isRole(v: string): v is PgRole {
  return (PG_ROLES as readonly string[]).includes(v);
}

/**
 * Parse the shared flags: `--env <tier>` (or `--env=<tier>`, or `--local`), `--role <role>`,
 * `--allow-production`, and, for a script with a dry run, `--apply` and `--dry-run`.
 * Refuses production without `--allow-production`.
 */
export function parsePgScriptArgs(argv: readonly string[], opts: PgScriptOptions): ParseResult {
  let tier: string | undefined;
  let role: string = opts.role;
  let allowProduction = false;
  let apply = false;
  let explicitDryRun = false;
  const rest: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const eq = a.indexOf('=');
    const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a;
    const inline = a.startsWith('--') && eq > 0 ? a.slice(eq + 1) : undefined;
    const value = (): string | undefined => inline ?? argv[++i];

    if (a === '--') {
      continue; // pnpm passes the separator through
    } else if (flag === '--env') {
      const v = value();
      if (v === undefined) return { ok: false, error: '--env needs a value.' };
      if (tier !== undefined && tier !== v)
        return { ok: false, error: `Two tiers given: ${tier} and ${v}.` };
      tier = v;
    } else if (a === '--local') {
      if (tier !== undefined && tier !== 'local')
        return { ok: false, error: `Two tiers given: ${tier} and local.` };
      tier = 'local';
    } else if (flag === '--role') {
      const v = value();
      if (v === undefined) return { ok: false, error: '--role needs a value.' };
      role = v;
    } else if (a === '--allow-production') {
      allowProduction = true;
    } else if (opts.supportsDryRun && a === '--apply') {
      apply = true;
    } else if (opts.supportsDryRun && a === '--dry-run') {
      explicitDryRun = true;
    } else {
      rest.push(a);
    }
  }

  if (tier === undefined) {
    return { ok: false, error: `Set --env ${PG_TIERS.join('|')} (or --local).` };
  }
  if (!isTier(tier)) {
    return { ok: false, error: `Unknown tier "${tier}". Use one of ${PG_TIERS.join(', ')}.` };
  }
  if (!isRole(role)) {
    return { ok: false, error: `Unknown role "${role}". Use one of ${PG_ROLES.join(', ')}.` };
  }
  if (apply && explicitDryRun) {
    return { ok: false, error: '--apply and --dry-run contradict each other. Pass one.' };
  }
  if (tier === 'production' && !allowProduction) {
    return {
      ok: false,
      error:
        'Refusing to connect to production without --allow-production. Re-run with it if you mean production.',
    };
  }
  return {
    ok: true,
    args: {
      tier,
      role,
      envVar: pgUrlEnvVar(tier, role),
      allowProduction,
      dryRun: opts.supportsDryRun ? !apply : false,
      rest,
    },
  };
}

/** One line that says where the script connects, without the connection string. */
export function describePgTarget(args: Pick<PgScriptArgs, 'tier' | 'role' | 'envVar'>): string {
  return `${args.tier} as role ${args.role} (connection string from ${args.envVar})`;
}

/**
 * Read and check the connection string. Throws a `PgScriptError` that names the env var
 * when it is unset or is not a `postgres://` / `postgresql://` URL. The value is never put
 * in the message.
 */
export function resolvePgConnectionString(
  args: Pick<PgScriptArgs, 'tier' | 'role' | 'envVar'>,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const value = env[args.envVar]?.trim();
  if (!value) {
    throw new PgScriptError(
      `${args.envVar} is not set. It holds the ${args.role} connection string for ${args.tier}. ` +
        'Export it in this shell, or map the GitHub environment secret of the same name in CI.',
    );
  }
  if (!/^postgres(ql)?:\/\//.test(value)) {
    throw new PgScriptError(
      `${args.envVar} is not a postgres:// or postgresql:// URL. Its value is not shown.`,
    );
  }
  return value;
}

/** Replace the connection string, its password and its percent-decoded password in `text`. */
export function redactConnectionString(text: string, connectionString: string): string {
  const secrets = new Set<string>([connectionString]);
  try {
    const url = new URL(connectionString);
    if (url.password) {
      secrets.add(url.password);
      secrets.add(decodeURIComponent(url.password));
    }
  } catch {
    // Not parseable: the whole string is still scrubbed.
  }
  let out = text;
  for (const s of [...secrets].sort((a, b) => b.length - a.length)) {
    if (s) out = out.split(s).join('[redacted]');
  }
  return out;
}

/** The message of any thrown value, scrubbed of the connection string. */
export function redactedErrorMessage(err: unknown, connectionString: string): string {
  const message = err instanceof Error ? err.message : String(err);
  return redactConnectionString(message, connectionString);
}

export interface ConnectOptions {
  env?: Readonly<Record<string, string | undefined>>;
  /** Shown in `pg_stat_activity.application_name`, so an operator can see who is connected. */
  applicationName: string;
  /** Override the database name in the connection string (used to reach `postgres`). */
  database?: string;
  connectionTimeoutMillis?: number;
}

/**
 * Open one connected `pg.Client` for the target. The caller ends it (`withPgClient` does).
 * A connect failure is rethrown as a `PgScriptError` with the string scrubbed out. The
 * driver's own error stays on `cause`, so a retry loop can still read its `code`.
 */
export async function connectPg(
  args: Pick<PgScriptArgs, 'tier' | 'role' | 'envVar'>,
  opts: ConnectOptions,
): Promise<pg.Client> {
  const connectionString = resolvePgConnectionString(args, opts.env);
  // `pg` lets the connection string win over a `database` option, so swap the path instead.
  let target = connectionString;
  if (opts.database) {
    const url = new URL(connectionString);
    url.pathname = `/${encodeURIComponent(opts.database)}`;
    target = url.toString();
  }
  const client = new pg.Client({
    connectionString: target,
    application_name: opts.applicationName,
    connectionTimeoutMillis: opts.connectionTimeoutMillis ?? 15_000,
  });
  // An idle client that loses its socket emits 'error'. Unhandled, that crashes Node with
  // the raw error. The next query fails with its own error, which the caller handles.
  client.on('error', () => {});
  try {
    await client.connect();
  } catch (err) {
    await client.end().catch(() => {});
    const wrapped = new PgScriptError(
      `Could not connect to ${describePgTarget(args)}: ${redactedErrorMessage(err, connectionString)}`,
    );
    (wrapped as Error & { cause?: unknown }).cause = err;
    throw wrapped;
  }
  return client;
}

/** Connect, run `fn`, and always end the client. */
export async function withPgClient<T>(
  args: Pick<PgScriptArgs, 'tier' | 'role' | 'envVar'>,
  opts: ConnectOptions,
  fn: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = await connectPg(args, opts);
  try {
    return await fn(client);
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * The database locale for a database this tooling creates (local and CI only; the deployed
 * databases are created by an operator, AECI-2642). Read from `AECI_PG_LOCALE`.
 *
 * OPEN: Chris ruled on 2026-12-21 to wait for PlanetScale's answer (AECI-2596) before
 * choosing between libc `LOCALE 'C'` and the built-in `C.UTF-8`. Both are supported here.
 * The `C` default is a PROVISIONAL TEST-ONLY DEFAULT, pending AECI-2596. Nothing may depend
 * on which one wins. At merge this folds into the single exported locale setting that the
 * schema and test-harness port owns.
 */
export const PG_LOCALES = ['C', 'C.UTF-8'] as const;
export type PgLocale = (typeof PG_LOCALES)[number];

export function pgLocale(
  env: Readonly<Record<string, string | undefined>> = process.env,
): PgLocale {
  const raw = env.AECI_PG_LOCALE?.trim();
  if (!raw) return 'C'; // Provisional test-only default, pending AECI-2596.
  if ((PG_LOCALES as readonly string[]).includes(raw)) return raw as PgLocale;
  throw new PgScriptError(`AECI_PG_LOCALE must be one of ${PG_LOCALES.join(', ')}. Got "${raw}".`);
}

/** `CREATE DATABASE` for `name` under `locale`. `name` must be a plain identifier. */
export function createDatabaseSql(name: string, locale: PgLocale): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) {
    throw new PgScriptError(`Database name "${name}" must match [a-z_][a-z0-9_]* (63 bytes max).`);
  }
  const clause =
    locale === 'C'
      ? `LOCALE_PROVIDER libc LOCALE 'C'`
      : `LOCALE_PROVIDER builtin BUILTIN_LOCALE 'C.UTF-8'`;
  return `CREATE DATABASE "${name}" TEMPLATE template0 ENCODING 'UTF8' ${clause}`;
}

// ─── Shared I/O for the ported ops scripts (AECI-2636) ─────────────────────────
//
// Most ops scripts keep their own argv parser (each one's spec pins it) and only swap
// `wrangler d1 execute` for Postgres. These helpers are the one way they do that, so the
// production refusal, the role, the transaction and the row shape are the same in each.

/** Where a script connects: what `connectPg` and `withPgClient` need. */
export type PgTarget = Pick<PgScriptArgs, 'tier' | 'role' | 'envVar'>;

/** The target for a tier and role. `undefined` is `local`, the old `--local` default. */
export function pgTargetFor(tier: PgTier | undefined, role: PgRole): PgTarget {
  const t = tier ?? 'local';
  return { tier: t, role, envVar: pgUrlEnvVar(t, role) };
}

/**
 * The production refusal for a script with its own parser. Every connection to
 * production needs `--allow-production`, a dry run and a read-only run included (the same
 * rule `parsePgScriptArgs` applies). Returns the operator message, or null when allowed.
 */
export function productionRefusal(
  tier: PgTier | undefined,
  allowProduction: boolean,
): string | null {
  if (tier !== 'production' || allowProduction) return null;
  return 'Refusing to connect to production without --allow-production. Re-run with it if you mean production.';
}

/** Anything that runs one SQL statement: a `pg.Client`, the app's `AppPgClient`, a pool. */
export interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
}

/** Run one statement and return its rows. */
export async function pgRows<T>(c: PgQueryable, text: string, values?: unknown[]): Promise<T[]> {
  return (await c.query(text, values)).rows as T[];
}

/** Run one write and return the rows it changed (`rowCount`). */
export async function pgChanges(c: PgQueryable, text: string, values?: unknown[]): Promise<number> {
  return (await c.query(text, values)).rowCount ?? 0;
}

/**
 * Run `fn` in one SERIALIZABLE transaction, the isolation `runBatch` uses. A throw rolls
 * every statement back and rethrows. This replaces a `wrangler d1 execute --file` run,
 * which D1 applied atomically. Not retried: an ops script reports a serialization failure
 * and the operator re-runs the dry run first.
 */
export async function pgTransaction<T>(
  c: PgQueryable,
  fn: () => Promise<T>,
  opts: { readSnapshot?: boolean } = {},
): Promise<T> {
  // `readSnapshot`: a read-only REPEATABLE READ transaction, so several reads see one
  // consistent state and none can write.
  const begin = opts.readSnapshot
    ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
    : 'BEGIN ISOLATION LEVEL SERIALIZABLE';
  // An `AppPgClient` retries a lone read on a fresh connection after a transient error.
  // Inside a transaction that retry would run outside it, so hold the connection the way
  // `runBatch` does: a statement inside `exclusive` is never retried.
  const exclusive = (c as Partial<Exclusive>).exclusive;
  if (typeof exclusive === 'function') {
    return exclusive.call(c, () => transactionBody(c, begin, fn)) as Promise<T>;
  }
  return transactionBody(c, begin, fn);
}

interface Exclusive {
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
}

async function transactionBody<T>(c: PgQueryable, begin: string, fn: () => Promise<T>): Promise<T> {
  await c.query(begin);
  try {
    const out = await fn();
    await c.query('COMMIT');
    return out;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  }
}
