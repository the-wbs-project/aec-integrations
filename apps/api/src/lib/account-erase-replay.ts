/**
 * The pure half of `scripts/account-erase.ts` (AECI-2463): re-run the account erasures
 * recorded after a D1 Time Travel restore point. Runbook: `docs/runbooks/legal.md`
 * "After a D1 Time Travel restore: re-run recorded deletions".
 *
 * A restore brings back every row an erasure removed after the restore point, and the
 * `account.deleted` audit rows that record those erasures. The Privacy Policy promises the
 * deletion, so the replay must undo the restore for those accounts.
 *
 * ── ONE CODE PATH ────────────────────────────────────────────────────────────
 * The replay builds its batch from the app's own builders: `erasureStatements`
 * (`routes/account.ts`), the seat race sentinels and seat decision
 * (`lib/vendor-handback.ts`) and the ban close (`routes/admin-user-erasure.ts`). A new
 * erasure statement lands in `erasureStatements` and the replay gets it with no change
 * here. Only the reads differ: the app reads through the binding, the script over
 * `wrangler d1 execute`.
 *
 * ── THE ADDRESS ──────────────────────────────────────────────────────────────
 * Five of the erasure's statements match on the person's address (billing email, pending
 * confirmations, claim offers, found-via text). The app takes it from the session or
 * GoTrue. On production the original erasure deleted the `auth.users` row, so the replay
 * takes it from the newest `terms_acceptances` row of the profile. That row has no FK and
 * outlives the account for exactly this kind of evidence, and the operator erasure already
 * trusts it as the account's address (`admin-user-erasure.ts`). An account with no
 * recorded address is erased without those statements and listed, as the app does with no
 * session email.
 *
 * ── WHAT IT DOES NOT REPLAY ──────────────────────────────────────────────────
 *   - The last seat of a company. Its erasure also ends the claim (`planOwnerSeatLapse`),
 *     whose plan needs many reads the script cannot make faithfully over `wrangler`. Such
 *     an account is listed and left for an operator. A seat with another unbanned seat
 *     left plans nothing more, and is replayed with the app's sentinels.
 *   - The post-commit steps. The sign-in identity was deleted by the original erasure on
 *     production and is shared on every other tier (AECI-1468). The confirmation email
 *     was sent the first time. The audit forward copy went to PostHog the first time.
 *     A replayed erasure plans no claim end, so there is nothing to purge.
 */

import type { AuditLogEntry } from '@aeci/shared/audit-log';
import type { WorkflowTransitionEntry } from '@aeci/shared/workflow-transition';
import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import { auditLog, profiles } from '../db/schema';
import { closeBanStatements, BAN_ERASED_STATE } from '../routes/admin-user-erasure';
import { erasureStatements } from '../routes/account';
import type { BatchStmt } from './audit';
import { VENDOR_ADMIN_ROLE } from './claimed-vendors';
import { ONE_ROW } from './integration-claims';
import { ACCOUNT_DELETED_ACTION } from './legal-retention-prune';
import type { Tier } from './stack-employer-deletion';
import { seatLossOutcomeOf, seatRaceSentinels, type SeatLossOutcome } from './vendor-handback';

/** `metadata.source` on the replay's audit rows. */
export const REPLAY_SOURCE = 'restore-replay';

/**
 * The first line of a list written by `--replay-since`. `--ids-file` refuses a file
 * without it, so a whole-list replay file (`ops:stack-employer-delete`), which names
 * living accounts, can never be fed to an account erasure by mistake.
 */
export const REPLAY_LIST_HEADER = '# account-erase replay list: account.deleted rows only';

/** The batch's first statement aborts with this when the account changed since the read. */
export const REPLAY_TARGET_CHANGED_TOKEN = 'account-replay-target-changed';

const ACCOUNT_ID = /^[A-Za-z0-9_-]{1,100}$/;
const TIERS: readonly Tier[] = ['staging', 'demo', 'production'];

// ─── Arguments ───────────────────────────────────────────────────────────────

export interface AccountEraseArgs {
  /** `undefined` is the local D1. */
  env: Tier | undefined;
  apply: boolean;
  allowProduction: boolean;
  confirmCount: number | undefined;
  idsFile: string | undefined;
  /** `--replay-since`: list the ids to replay and stop. Read-only. */
  replaySince: string | undefined;
  operator: string | undefined;
  issue: string | undefined;
}

const KNOWN_FLAGS = new Set([
  '--local',
  '--env',
  '--apply',
  '--allow-production',
  '--confirm-count',
  '--ids-file',
  '--replay-since',
  '--reason',
  '--operator',
  '--issue',
]);
const VALUE_FLAGS = new Set(
  [...KNOWN_FLAGS].filter((f) => !/^--(local|apply|allow-production)$/.test(f)),
);

function values(argv: readonly string[], name: string): string[] {
  const out: string[] = [];
  for (const [i, a] of argv.entries()) {
    if (a.startsWith(`${name}=`)) out.push(a.slice(name.length + 1));
    else if (a === name && i + 1 < argv.length) out.push(argv[i + 1]!);
  }
  return out;
}

export type AccountEraseParse = { ok: true; args: AccountEraseArgs } | { ok: false; error: string };

/** Parses argv. Every refusal is a usage error, before anything is read. */
export function parseAccountEraseArgs(rawArgv: readonly string[]): AccountEraseParse {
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

  // The only reason the script exists for. Required, so the command says what it does.
  const reason = values(argv, '--reason')[0];
  if (reason !== REPLAY_SOURCE) {
    return {
      ok: false,
      error: `--reason restore-replay is required. This script only re-runs erasures recorded before a restore. Got: ${reason ?? '(unset)'}`,
    };
  }

  const local = argv.includes('--local');
  const envRaw = values(argv, '--env')[0];
  if (local === (envRaw !== undefined)) {
    return { ok: false, error: `Pass exactly one of --local or --env ${TIERS.join('|')}.` };
  }
  if (envRaw !== undefined && !(TIERS as readonly string[]).includes(envRaw)) {
    return { ok: false, error: `--env must be one of ${TIERS.join(', ')}. Got: ${envRaw}` };
  }

  const idsFile = values(argv, '--ids-file')[0];
  const replaySince = values(argv, '--replay-since')[0];
  if ((idsFile === undefined) === (replaySince === undefined)) {
    return {
      ok: false,
      error:
        'Pass exactly one of --replay-since <time> (before the restore, read-only) or --ids-file <path> (after it).',
    };
  }
  if (replaySince !== undefined && Number.isNaN(Date.parse(replaySince))) {
    return { ok: false, error: `--replay-since must be an ISO 8601 time. Got: ${replaySince}` };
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
      idsFile,
      replaySince: replaySince ? new Date(replaySince).toISOString() : undefined,
      operator,
      issue: values(argv, '--issue')[0],
    },
  };
}

/**
 * Reads a list written by `--replay-since`: the header line, then one id per line. Blank
 * lines and other `#` comments are skipped. A file without the header is refused.
 */
export function parseReplayList(
  text: string,
): { ok: true; ids: string[] } | { ok: false; error: string } {
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  if (lines[0] !== REPLAY_LIST_HEADER) {
    return {
      ok: false,
      error:
        'The ids file is not an account replay list: its first line must be the header that --replay-since writes. A whole-list replay file names living accounts and must never be used here. Nothing read.',
    };
  }
  const ids = lines.filter((l) => l && !l.startsWith('#'));
  const bad = ids.find((id) => !ACCOUNT_ID.test(id));
  if (bad !== undefined) return { ok: false, error: `Not an account id in the file: ${bad}` };
  return { ok: true, ids: [...new Set(ids)] };
}

// ─── The reads ───────────────────────────────────────────────────────────────

/**
 * The account ids of every erasure recorded after `since`, oldest first, so the replay
 * erases in the order the app did. An earlier replay writes `account.deleted` too, so a
 * second restore lists it again.
 */
export function accountReplayIdsQuery(db: Db, since: string) {
  return db
    .select({
      // Aliased: `wrangler --json` returns raw column names.
      id: sql<string>`${auditLog.entityId}`.as('id'),
      first: sql<string>`min(${auditLog.createdAt})`.as('first'),
    })
    .from(auditLog)
    .where(
      and(
        sql`${auditLog.entityType} = 'profile'`,
        eq(auditLog.action, ACCOUNT_DELETED_ACTION),
        gt(auditLog.createdAt, since),
      ),
    )
    .groupBy(auditLog.entityId)
    .orderBy(asc(sql`first`), asc(auditLog.entityId));
}

/**
 * One row per named id that has a profile on this tier: its role, company, ban, the
 * newest recorded sign-in address (lower-cased) and its `reviewer_ban` instance. Never
 * printed: the address goes into the statements only.
 */
export function replayTargetsQuery(db: Db, ids: readonly string[]) {
  return db
    .select({
      id: profiles.id,
      role: profiles.role,
      vendorId: sql<string | null>`${profiles.vendorId}`.as('vendor_id'),
      bannedAt: sql<string | null>`${profiles.bannedAt}`.as('banned_at'),
      // Qualified by hand: an unqualified "id" in a subquery binds to the inner table.
      email: sql<
        string | null
      >`(SELECT lower(trim("ta"."email")) FROM "terms_acceptances" "ta" WHERE "ta"."profile_id" = "profiles"."id" ORDER BY "ta"."accepted_at" DESC, "ta"."id" DESC LIMIT 1)`.as(
        'email',
      ),
      banWorkflowId: sql<
        string | null
      >`(SELECT "wi"."id" FROM "workflow_instances" "wi" WHERE "wi"."workflow_type" = 'reviewer_ban' AND "wi"."entity_id" = "profiles"."id" ORDER BY "wi"."initiated_at" DESC, "wi"."id" DESC LIMIT 1)`.as(
        'ban_workflow_id',
      ),
      banState: sql<
        string | null
      >`(SELECT "wi"."current_state" FROM "workflow_instances" "wi" WHERE "wi"."workflow_type" = 'reviewer_ban' AND "wi"."entity_id" = "profiles"."id" ORDER BY "wi"."initiated_at" DESC, "wi"."id" DESC LIMIT 1)`.as(
        'ban_state',
      ),
    })
    .from(profiles)
    .where(inArray(profiles.id, [...ids]))
    .orderBy(asc(profiles.id));
}

/** Every `vendor_admin` seat on the named companies, for the seat decision. */
export function seatsQuery(db: Db, vendorIds: readonly string[]) {
  return db
    .select({
      id: profiles.id,
      vendorId: sql<string>`${profiles.vendorId}`.as('vendor_id'),
      bannedAt: sql<string | null>`${profiles.bannedAt}`.as('banned_at'),
    })
    .from(profiles)
    .where(and(eq(profiles.role, VENDOR_ADMIN_ROLE), inArray(profiles.vendorId, [...vendorIds])))
    .orderBy(asc(profiles.id));
}

export interface ReplayTarget {
  id: string;
  role: string;
  vendorId: string | null;
  bannedAt: string | null;
  email: string | null;
  banWorkflowId: string | null;
  banState: string | null;
}

export interface Seat {
  id: string;
  vendorId: string;
  bannedAt: string | null;
}

const str = (v: unknown): string | null => (v === null || v === undefined ? null : String(v));

/** Normalises the rows of {@link replayTargetsQuery} as `wrangler --json` returns them. */
export function parseTargets(rows: readonly Record<string, unknown>[]): ReplayTarget[] {
  return rows.map((r) => ({
    id: String(r.id),
    role: String(r.role),
    vendorId: str(r.vendor_id),
    bannedAt: str(r.banned_at),
    email: str(r.email)?.trim() || null,
    banWorkflowId: str(r.ban_workflow_id),
    banState: str(r.ban_state),
  }));
}

/** Normalises the rows of {@link seatsQuery}. */
export function parseSeats(rows: readonly Record<string, unknown>[]): Seat[] {
  return rows.map((r) => ({
    id: String(r.id),
    vendorId: String(r.vendor_id),
    bannedAt: str(r.banned_at),
  }));
}

// ─── The plan ────────────────────────────────────────────────────────────────

export type ReplayPlan =
  | {
      kind: 'erase';
      target: ReplayTarget;
      /** The seat decision when the account is a company seat. Always `none` here. */
      seat: { vendorId: string; outcome: 'none' } | null;
      /** True when an open `reviewer_ban` instance is closed, as the operator erasure does. */
      closesBan: boolean;
    }
  | { kind: 'last-seat'; target: ReplayTarget; outcome: Exclude<SeatLossOutcome, 'none'> };

/** True for a profile the app treats as a company seat. */
function isSeat(t: ReplayTarget): t is ReplayTarget & { vendorId: string } {
  return t.role === VENDOR_ADMIN_ROLE && t.vendorId !== null;
}

/**
 * Plans one account the way `planErasureSeatLoss` does: a seat whose company keeps an
 * unbanned seat plans `none`, and anything else is the last seat. `erasedBefore` holds
 * the accounts this run erases first, read as already gone, so a dry run over two seats
 * of one company plans the second as the last seat, as the app did.
 */
export function planTarget(
  target: ReplayTarget,
  seats: readonly Seat[],
  erasedBefore: ReadonlySet<string> = new Set(),
): ReplayPlan {
  const closesBan =
    target.bannedAt !== null &&
    target.banWorkflowId !== null &&
    target.banState !== BAN_ERASED_STATE;
  if (!isSeat(target)) return { kind: 'erase', target, seat: null, closesBan };
  const remaining = seats.filter(
    (s) => s.vendorId === target.vendorId && s.id !== target.id && !erasedBefore.has(s.id),
  );
  const outcome = seatLossOutcomeOf(remaining);
  if (outcome !== 'none') return { kind: 'last-seat', target, outcome };
  return { kind: 'erase', target, seat: { vendorId: target.vendorId, outcome }, closesBan };
}

/** Plans every account in list order. */
export function planTargets(
  targets: readonly ReplayTarget[],
  seats: readonly Seat[],
): ReplayPlan[] {
  const erased = new Set<string>();
  return targets.map((t) => {
    const plan = planTarget(t, seats, erased);
    if (plan.kind === 'erase') erased.add(t.id);
    return plan;
  });
}

// ─── The write ───────────────────────────────────────────────────────────────

export interface ReplayContext {
  operator: string;
  issue?: string;
  now: string;
}

/** The `account.deleted` row of a replayed erasure. No address, no name. */
export function replayAuditEntry(
  plan: Extract<ReplayPlan, { kind: 'erase' }>,
  ctx: ReplayContext,
): AuditLogEntry {
  return {
    actorId: null,
    actorType: 'system',
    action: ACCOUNT_DELETED_ACTION,
    entityType: 'profile',
    entityId: plan.target.id,
    metadata: {
      source: REPLAY_SOURCE,
      initiated_by_self: false,
      operator_run: true,
      operator: ctx.operator,
      ...(ctx.issue ? { issue: ctx.issue } : {}),
      // Where the address-matched statements' address came from. Never the address.
      address_source: plan.target.email ? 'terms_acceptance' : 'none',
    },
  };
}

/**
 * The batch's first statement: abort when the profile is gone or its role, company or
 * ban changed since the read. The plan rests on that read.
 */
function targetUnchangedGuard(db: Db, t: ReplayTarget): BatchStmt {
  const same = sql`EXISTS (SELECT 1 FROM ${profiles} WHERE ${profiles.id} = ${t.id}
    AND ${profiles.role} = ${t.role}
    AND ${t.vendorId === null ? sql`${profiles.vendorId} IS NULL` : sql`${profiles.vendorId} = ${t.vendorId}`}
    AND ${t.bannedAt === null ? sql`${profiles.bannedAt} IS NULL` : sql`${profiles.bannedAt} IS NOT NULL`})`;
  return db
    .select({ guard: sql`CASE WHEN NOT ${same} THEN json(${REPLAY_TARGET_CHANGED_TOKEN}) END` })
    .from(ONE_ROW);
}

/**
 * One account's batch, in the app's order: the guard, the erasure (ending with the audit
 * row and the profile delete), the seat sentinels, then the ban close.
 */
export function replayStatements(
  db: Db,
  plan: Extract<ReplayPlan, { kind: 'erase' }>,
  ctx: ReplayContext,
): BatchStmt[] {
  const t = plan.target;
  const transition: WorkflowTransitionEntry | null =
    plan.closesBan && t.banWorkflowId
      ? {
          workflowId: t.banWorkflowId,
          fromState: t.banState,
          toState: BAN_ERASED_STATE,
          actorId: null,
          reason: null,
          metadata: { source: REPLAY_SOURCE, operator_run: true },
        }
      : null;
  return [
    targetUnchangedGuard(db, t),
    ...erasureStatements(db, t.id, t.email ?? undefined, replayAuditEntry(plan, ctx)),
    ...(plan.seat ? seatRaceSentinels(db, plan.seat.vendorId, plan.seat.outcome) : []),
    ...(transition && t.banWorkflowId
      ? closeBanStatements(db, t.banWorkflowId, transition, ctx.now)
      : []),
  ];
}

// ─── Output ──────────────────────────────────────────────────────────────────

/** One line per account: id and what the replay will do. No address, no name. */
export function formatReplayPlan(
  plans: readonly ReplayPlan[],
  notFound: readonly string[],
): string {
  const lines: string[] = [];
  for (const p of plans) {
    if (p.kind === 'last-seat') {
      lines.push(`  ${p.target.id}  NOT ERASED: last seat of its company (${p.outcome})`);
      continue;
    }
    const parts = [
      p.seat ? 'company seat' : p.target.role,
      p.target.email ? 'address recorded' : 'NO ADDRESS RECORDED',
      ...(p.closesBan ? ['closes ban'] : []),
    ];
    lines.push(`  ${p.target.id}  ${parts.join(', ')}`);
  }
  const erase = plans.filter((p) => p.kind === 'erase');
  const noAddress = erase.filter((p) => !p.target.email).length;
  const lastSeat = plans.length - erase.length;
  lines.push(
    `To erase: ${erase.length}. Without a recorded address: ${noAddress}. Last seats left for an operator: ${lastSeat}.`,
  );
  if (notFound.length > 0) {
    lines.push(`No profile on this tier (nothing to erase): ${notFound.length}`);
    for (const id of notFound) lines.push(`  ${id}`);
  }
  return lines.join('\n');
}
