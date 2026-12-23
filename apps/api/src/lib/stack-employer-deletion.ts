/**
 * Deleting staff lists on an employer's notice, and the Time Travel replay (AECI-2220,
 * `docs/MY_STACK_SPEC.md` §11.2). The tested core of `scripts/stack-employer-delete.ts`.
 * The runbook is `docs/runbooks/legal.md` "Employer asks us to delete its staff's
 * software lists".
 *
 * What it builds:
 * - {@link employerDeletionStatements}: per account, the shared stack deletes
 *   ({@link stackErasureStatements}) then one `audit_log` row, all in one batch.
 * - {@link stackCountsQuery}: the one read. It returns an account id and two counts per
 *   account, and never a product id, a group id or a label (§4.2).
 * - {@link replayIdsQuery}: the account ids of every recorded whole-list, account and
 *   employer deletion after a restore point.
 * - {@link renderStatementsSql}: Drizzle statements as one SQL text for
 *   `wrangler d1 execute`, the way every other ops script reaches a deployed D1.
 *
 * Nothing here selects or prints list contents. Output is account ids and counts only.
 */

import { STACK_AUDIT_ACTIONS, type StackAuditAction } from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import { FREE_EMAIL_DOMAINS } from '@aeci/shared/free-email-domains';
import { and, asc, desc, gt, inArray, sql } from 'drizzle-orm';

import { abortExprText, ChangeCountGuard } from '../db/batch';
import type { Db } from '../db/client';
import { auditLog, profiles, stackGroups, stackItems } from '../db/schema';
import { auditInsert, type BatchStmt } from './audit';
import { ascNullsFirst } from './collation';
import { ACCOUNT_DELETED_ACTION } from './legal-retention-prune';
import { stackErasureStatements } from './my-stack';

// ─── Arguments ───────────────────────────────────────────────────────────────

/** Why the run deletes: an employer's notice, or a replay after a restore. */
export type DeletionReason = 'employer' | 'restore-replay';

export const DELETION_ACTION: Record<DeletionReason, StackAuditAction> = {
  employer: STACK_AUDIT_ACTIONS.employerDeleted,
  'restore-replay': STACK_AUDIT_ACTIONS.restoreReplayed,
};

/**
 * Every recorded deletion a restore can undo (§11.2): the reader's whole-list delete, an
 * account deletion, an employer deletion, and an earlier replay.
 */
export const REPLAY_ACTIONS: readonly string[] = [
  STACK_AUDIT_ACTIONS.deleted,
  ACCOUNT_DELETED_ACTION,
  STACK_AUDIT_ACTIONS.employerDeleted,
  STACK_AUDIT_ACTIONS.restoreReplayed,
];

/** Accounts per `wrangler d1 execute`. Keeps one command well under the 100 KB statement
 *  limit. A run over it goes in more than one batch, each with its own audit rows. */
export const ACCOUNTS_PER_BATCH = 100;

/** A profile id as an operator pastes it: a UUID, or any id of safe characters. */
const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,100}$/;
/** A registrable domain or subdomain, lowercase, at least one dot. */
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export type Tier = 'staging' | 'demo' | 'production';
const TIERS: readonly Tier[] = ['staging', 'demo', 'production'];

export interface EmployerDeletionArgs {
  /** `undefined` is the local D1. */
  env: Tier | undefined;
  apply: boolean;
  allowProduction: boolean;
  confirmCount: number | undefined;
  ids: string[];
  idsFile: string | undefined;
  domains: string[];
  /** `--replay-since`: list the ids to replay and stop. Read-only. */
  replaySince: string | undefined;
  reason: DeletionReason;
  operator: string | undefined;
  issue: string | undefined;
}

function values(argv: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (const [i, a] of argv.entries()) {
    if (a.startsWith(`${name}=`)) out.push(a.slice(name.length + 1));
    else if (a === name && i + 1 < argv.length) out.push(argv[i + 1]!);
  }
  return out;
}

const KNOWN_FLAGS = new Set([
  '--local',
  '--env',
  '--apply',
  '--allow-production',
  '--confirm-count',
  '--id',
  '--ids',
  '--ids-file',
  '--domain',
  '--replay-since',
  '--reason',
  '--operator',
  '--issue',
]);
const VALUE_FLAGS = new Set(
  [...KNOWN_FLAGS].filter((f) => !/^--(local|apply|allow-production)$/.test(f)),
);

export type ParseResult = { ok: true; args: EmployerDeletionArgs } | { ok: false; error: string };

/** Parses argv. Every refusal is a usage error, before anything is read. */
export function parseEmployerDeletionArgs(rawArgv: readonly string[]): ParseResult {
  // `pnpm --filter … script -- --flags` passes the bare `--` through.
  const argv = rawArgv.filter((a) => a !== '--');
  for (const [i, a] of argv.entries()) {
    if (!a.startsWith('--')) {
      if (i > 0 && VALUE_FLAGS.has(argv[i - 1]!)) continue;
      return { ok: false, error: `Unexpected argument: ${a}` };
    }
    const name = a.split('=')[0]!;
    if (!KNOWN_FLAGS.has(name)) return { ok: false, error: `Unknown flag: ${name}` };
  }

  const local = argv.includes('--local');
  const envRaw = values(argv, '--env')[0];
  if (local === (envRaw !== undefined)) {
    return { ok: false, error: `Pass exactly one of --local or --env ${TIERS.join('|')}.` };
  }
  if (envRaw !== undefined && !(TIERS as readonly string[]).includes(envRaw)) {
    return { ok: false, error: `--env must be one of ${TIERS.join(', ')}. Got: ${envRaw}` };
  }

  const ids = [...values(argv, '--id'), ...values(argv, '--ids').flatMap((v) => v.split(','))]
    .map((s) => s.trim())
    .filter(Boolean);
  const idsFile = values(argv, '--ids-file')[0];
  const domains = values(argv, '--domain').map((d) => d.trim().toLowerCase().replace(/^@/, ''));
  const replaySince = values(argv, '--replay-since')[0];

  const sources = [ids.length > 0, idsFile !== undefined, domains.length > 0, !!replaySince];
  if (sources.filter(Boolean).length !== 1) {
    return {
      ok: false,
      error:
        'Name the accounts one way: --id/--ids, --ids-file, --domain, or --replay-since (read-only).',
    };
  }
  const badId = ids.find((id) => !ACCOUNT_ID.test(id));
  if (badId !== undefined) return { ok: false, error: `Not an account id: ${badId}` };
  const badDomain = domains.find((d) => !DOMAIN.test(d));
  if (badDomain !== undefined) return { ok: false, error: `Not a domain: ${badDomain}` };
  // A free mailbox domain is no employer's own. It would name every reader who signs in
  // with a personal address (AECI-2468).
  const freeDomain = domains.find((d) => FREE_EMAIL_DOMAINS.has(d));
  if (freeDomain !== undefined) {
    return {
      ok: false,
      error: `--domain refuses a free mailbox domain: ${freeDomain}. An employer's notice covers its own domain. Name the people with --ids or --ids-file.`,
    };
  }
  if (replaySince !== undefined && Number.isNaN(Date.parse(replaySince))) {
    return { ok: false, error: `--replay-since must be an ISO 8601 time. Got: ${replaySince}` };
  }

  const reasonRaw = values(argv, '--reason')[0] ?? 'employer';
  if (reasonRaw !== 'employer' && reasonRaw !== 'restore-replay') {
    return { ok: false, error: `--reason must be employer or restore-replay. Got: ${reasonRaw}` };
  }
  if (domains.length > 0 && reasonRaw !== 'employer') {
    return { ok: false, error: '--domain is for an employer notice only.' };
  }

  const apply = argv.includes('--apply');
  if (replaySince && apply) {
    return { ok: false, error: '--replay-since only lists ids. Save them, then run --ids-file.' };
  }
  const operator = values(argv, '--operator')[0];
  if (apply && !operator) {
    return { ok: false, error: '--apply needs --operator <your email> for the audit row.' };
  }
  const confirmRaw = values(argv, '--confirm-count')[0];
  const confirmCount = confirmRaw === undefined ? undefined : Number(confirmRaw);
  if (confirmCount !== undefined && !Number.isInteger(confirmCount)) {
    return { ok: false, error: `--confirm-count must be an integer. Got: ${confirmRaw}` };
  }

  return {
    ok: true,
    args: {
      env: envRaw as Tier | undefined,
      apply,
      allowProduction: argv.includes('--allow-production'),
      confirmCount,
      ids: [...new Set(ids)],
      idsFile,
      domains: [...new Set(domains)],
      replaySince: replaySince ? new Date(replaySince).toISOString() : undefined,
      reason: reasonRaw,
      operator,
      issue: values(argv, '--issue')[0],
    },
  };
}

/** Reads an ids file: one id per line, blank lines and `#` comments skipped. */
export function parseIdsFile(
  text: string,
): { ok: true; ids: string[] } | { ok: false; error: string } {
  const ids = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'));
  const bad = ids.find((id) => !ACCOUNT_ID.test(id));
  if (bad !== undefined) return { ok: false, error: `Not an account id in the file: ${bad}` };
  return { ok: true, ids: [...new Set(ids)] };
}

// ─── The sign-in project ─────────────────────────────────────────────────────

export type SignInProject =
  | { ok: true; url: string; serviceRoleKey: string; host: string }
  | { ok: false; error: string };

/**
 * The Supabase project a `--domain` lookup reads. On a remote tier both values must be
 * in the shell environment, and `.dev.vars` is never read: it names the local project,
 * where a real employer's domain matches nobody and the run would look clean
 * (AECI-2468). A local run keeps the `.dev.vars` fallback. `host` is printed before the
 * plan so the operator sees which project answered.
 */
export function resolveSignInProject(
  remote: boolean,
  shell: Readonly<Record<string, string | undefined>>,
  readDevVar: (name: string) => string,
): SignInProject {
  const read = (name: string): string =>
    shell[name]?.trim() || (remote ? '' : readDevVar(name).trim());
  const url = read('SUPABASE_URL');
  const serviceRoleKey = read('SUPABASE_SERVICE_ROLE_KEY');
  const missing = [
    ...(url ? [] : ['SUPABASE_URL']),
    ...(serviceRoleKey ? [] : ['SUPABASE_SERVICE_ROLE_KEY']),
  ];
  if (missing.length > 0) {
    return {
      ok: false,
      error: remote
        ? `--domain on a remote tier needs ${missing.join(' and ')} in the shell environment. apps/api/.dev.vars is not read for a remote tier: it names the local sign-in project. Nothing read.`
        : `--domain needs ${missing.join(' and ')} in the shell environment or apps/api/.dev.vars. Nothing read.`,
    };
  }
  let host: string;
  try {
    host = new URL(url).host;
  } catch {
    host = '';
  }
  if (!host) return { ok: false, error: 'SUPABASE_URL is not a URL. Nothing read.' };
  return { ok: true, url, serviceRoleKey, host };
}

// ─── Domain → accounts ───────────────────────────────────────────────────────

/**
 * The account ids whose sign-in email is at one of `domains`, exactly. A subdomain does
 * not match: an employer that uses one names it with its own `--domain`. The caller never
 * prints the emails.
 */
export function accountIdsAtDomains(
  records: ReadonlyMap<string, { email: string | null }>,
  domains: readonly string[],
): string[] {
  const suffixes = domains.map((d) => `@${d.toLowerCase()}`);
  const out: string[] = [];
  for (const [id, record] of records) {
    const email = record.email?.trim().toLowerCase();
    if (email && suffixes.some((s) => email.endsWith(s))) out.push(id);
  }
  return out.sort();
}

// ─── The read ────────────────────────────────────────────────────────────────

export interface AccountCounts {
  id: string;
  items: number;
  groups: number;
}

/**
 * One row per account id that has a profile on this tier: the id and how many items
 * and groups it holds. It selects nothing else from `stack_items` or `stack_groups`.
 */
export function stackCountsQuery(db: Db, ids: readonly string[]) {
  return db
    .select({
      id: profiles.id,
      // Qualified by hand: Drizzle drops the table name in a one-table select, and an
      // unqualified "id" inside the subquery would bind to the inner table.
      items:
        sql<number>`(SELECT count(*) FROM ${stackItems} WHERE ${stackItems}."profile_id" = "profiles"."id")`.as(
          'items',
        ),
      groups:
        sql<number>`(SELECT count(*) FROM ${stackGroups} WHERE ${stackGroups}."profile_id" = "profiles"."id")`.as(
          'groups',
        ),
    })
    .from(profiles)
    .where(inArray(profiles.id, [...ids]))
    .orderBy(asc(profiles.id));
}

/** Normalises the rows of {@link stackCountsQuery} as `wrangler --json` returns them. */
export function parseCounts(rows: readonly Record<string, unknown>[]): AccountCounts[] {
  return rows.map((r) => ({
    id: String(r.id),
    items: Number(r.items ?? 0),
    groups: Number(r.groups ?? 0),
  }));
}

/** The account ids of every replayable deletion recorded after `since`, newest first. */
export function replayIdsQuery(db: Db, since: string) {
  return db
    .select({
      // Aliased: `wrangler --json` returns raw column names.
      id: sql<string>`${auditLog.entityId}`.as('id'),
      last: sql<string>`max(${auditLog.createdAt})`.as('last'),
    })
    .from(auditLog)
    .where(
      and(
        sql`${auditLog.entityType} = 'profile'`,
        inArray(auditLog.action, [...REPLAY_ACTIONS]),
        gt(auditLog.createdAt, since),
      ),
    )
    .groupBy(auditLog.entityId)
    .orderBy(desc(sql`last`), ascNullsFirst(auditLog.entityId));
}

// ─── The write ───────────────────────────────────────────────────────────────

export interface DeletionContext {
  reason: DeletionReason;
  /** Who ran it. Recorded in `metadata.operator`. */
  operator: string;
  /** How the accounts were named: by id, by email domain, or from a replay list. */
  basis: 'ids' | 'domain' | 'replay';
  /** The Linear matter, when given. */
  issue?: string;
}

/**
 * The audit row for one account. Entity is the profile, so a later replay can read the id
 * back (§11.2). Metadata is the reason, the basis, the operator, the issue and the counts.
 * No product id, no group id, no label, no domain and no email (§4.3).
 */
export function employerDeletionAuditEntry(
  account: AccountCounts,
  ctx: DeletionContext,
): AuditLogEntry {
  return {
    actorId: null,
    actorType: 'system',
    action: DELETION_ACTION[ctx.reason],
    entityType: 'profile',
    entityId: account.id,
    metadata: {
      source: ctx.reason === 'employer' ? 'employer_notice' : 'restore_replay',
      basis: ctx.basis,
      operator: ctx.operator,
      ...(ctx.issue ? { issue: ctx.issue } : {}),
      counts: { items: account.items, groups: account.groups },
    },
  };
}

/**
 * Every statement of one batch: for each account, its stack deletes, then its audit row.
 * An account with nothing saved still gets its row. The notice covers it, and a restore to
 * an earlier point could bring back a list it held then.
 */
export function employerDeletionStatements(
  db: Db,
  accounts: readonly AccountCounts[],
  ctx: DeletionContext,
): BatchStmt[] {
  return accounts.flatMap((account) => [
    ...stackErasureStatements(db, account.id),
    auditInsert(db, employerDeletionAuditEntry(account, ctx)),
  ]);
}

/** Splits accounts into batches of at most {@link ACCOUNTS_PER_BATCH}. */
export function chunkAccounts<T>(accounts: readonly T[], size = ACCOUNTS_PER_BATCH): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < accounts.length; i += size) out.push(accounts.slice(i, i + size));
  return out;
}

// ─── Rendering for wrangler ──────────────────────────────────────────────────

/** Any Drizzle builder: a select, insert or delete. */
interface SQLiteStatement {
  toSQL(): { sql: string; params: unknown[] };
}

function literal(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Cannot render a non-finite number');
    return String(value);
  }
  if (typeof value === 'bigint') return value.toString();
  // TRUE and FALSE read as booleans on Postgres and as 1 and 0 on SQLite.
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'string') return `'${value.replace(/'/g, "''")}'`;
  throw new Error(`Cannot render a ${typeof value} parameter`);
}

/**
 * One statement's SQL with its parameters written in as literals. A placeholder is a
 * SQLite `?`, taken in order, or a Postgres `$n`, taken by number. Placeholders inside a
 * quoted identifier or a string literal are left alone.
 */
export function inlineParams(query: { sql: string; params: unknown[] }): string {
  let out = '';
  let p = 0;
  const numbered = new Set<number>();
  let quote: string | null = null;
  const text = query.sql;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      out += ch;
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
    } else if (ch === '?') {
      if (p >= query.params.length) throw new Error('More placeholders than parameters');
      out += literal(query.params[p++]);
    } else if (ch === '$' && /\d/.test(text[i + 1] ?? '')) {
      const digits = /^\d+/.exec(text.slice(i + 1))![0];
      const n = Number(digits);
      if (n < 1 || n > query.params.length) {
        throw new Error('More placeholders than parameters');
      }
      numbered.add(n);
      out += literal(query.params[n - 1]);
      i += digits.length;
    } else {
      out += ch;
    }
  }
  if (p + numbered.size !== query.params.length) {
    throw new Error('More parameters than placeholders');
  }
  return out;
}

/**
 * The test a {@link ChangeCountGuard} makes, as SQL on `n`, the guarded statement's
 * changed-row count: true when the guard aborts. A guard holds only a predicate, so it
 * is read by probing: {@link abortIfNoChange} refuses 0 and accepts any other count, and
 * {@link abortIfChangeCountIsNot} accepts exactly one count.
 */
function guardAbortsWhen(guard: ChangeCountGuard): string {
  if (!guard.accepts(0) && guard.accepts(1) && guard.accepts(2)) return 'n = 0';
  for (let expected = 0; expected <= 100_000; expected += 1) {
    if (guard.accepts(expected)) {
      if (guard.accepts(expected + 1)) break;
      return `n <> ${expected}`;
    }
  }
  throw new Error('Cannot render a change-count guard as SQL');
}

/**
 * Drizzle statements as one SQL text, one statement per line, for one execute. A
 * change-count guard (`runBatch` checks those in JS) is folded into the statement before
 * it: that write runs in a CTE with `RETURNING 1`, and a one-row select over its count
 * calls `aeci_abort` when the guard would refuse it.
 */
export function renderStatementsSql(statements: readonly (BatchStmt | SQLiteStatement)[]): string {
  const out: string[] = [];
  for (const s of statements) {
    if (s instanceof ChangeCountGuard) {
      const guarded = out.pop();
      if (guarded === undefined)
        throw new Error('A change-count guard needs a statement before it');
      out.push(
        `WITH guarded AS (${guarded} RETURNING 1) SELECT CASE WHEN ${guardAbortsWhen(s)} THEN ${abortExprText(s.token)} END FROM (SELECT count(*) AS n FROM guarded) AS c`,
      );
      continue;
    }
    const toSQL = (s as Partial<SQLiteStatement>).toSQL;
    if (typeof toSQL !== 'function') throw new Error('Cannot render a statement with no toSQL()');
    out.push(inlineParams(toSQL.call(s)));
  }
  return out.map((line) => `${line};`).join('\n');
}

// ─── Output ──────────────────────────────────────────────────────────────────

/** The plan lines: one per account, id and counts only. */
export function formatPlan(
  accounts: readonly AccountCounts[],
  notFound: readonly string[],
): string {
  const lines = accounts.map((a) => `  ${a.id}  items=${a.items} groups=${a.groups}`);
  const items = accounts.reduce((n, a) => n + a.items, 0);
  const groups = accounts.reduce((n, a) => n + a.groups, 0);
  lines.push(`Accounts: ${accounts.length}. Items: ${items}. Groups: ${groups}.`);
  if (notFound.length > 0) {
    lines.push(`No profile on this tier (nothing to delete): ${notFound.length}`);
    for (const id of notFound) lines.push(`  ${id}`);
  }
  return lines.join('\n');
}
