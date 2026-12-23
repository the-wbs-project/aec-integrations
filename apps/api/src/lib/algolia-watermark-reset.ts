/**
 * The tested core of `db:algolia-reset-watermark` (AECI-1960): force ONE full sweep of
 * ONE entity in the nightly Algolia sync, without emptying the index.
 *
 * `algolia-sync.ts` keeps one `stats_cache` row, `algolia_sync_watermark`, holding a
 * per-entity ISO timestamp. The 08:00 UTC cron pushes only rows whose `updated_at` is
 * past that field, and reads the epoch as "sweep everything". Writing the epoch into one
 * field schedules one catch-up pass over that entity (`SEARCH_RANKING.md` §1.2).
 *
 * This replaces `scripts/ops/2026-09-algolia-integration-watermark-reset/` (AECI-880,
 * AECI-636), which still offered the retired `preview` tier. The rules are the same:
 *   - `--entity` is required and names one entity. Two entities means two runs.
 *   - Dry run unless `--apply`. Any production run needs `--allow-production`, a dry run
 *     too (AECI-2636: every production connection is a deliberate act).
 *   - Unknown flags are refused.
 *   - The write is a compare-and-swap on the JSON read (`jsonb` equality), so a sync that
 *     ran in between makes it write nothing instead of clobbering a newer fence.
 *   - It never stamps `computed_at` (the admin panel's "sync last ran" signal) and never
 *     writes an audit row (`stats_cache` is derived state, ADR 0022).
 *   - It refuses a missing row: that already reads as epoch for all three entities.
 *
 * The UPDATE's row count says whether it wrote, and the verify read says what. (On D1 the
 * count was unreliable: production reported `changes: 2` for this single-row UPDATE on
 * 2026-09-14. Postgres reports the rows the statement matched.)
 *
 * `stats_cache.value` is `jsonb`, so Postgres hands back its own normalised text: keys
 * reordered and a space after each colon. The script compares parsed values, never text.
 *
 * Pure: no I/O. `scripts/algolia-reset-watermark.ts` owns the connection and `console`.
 */
import { INDEX_ENTITIES, type IndexEntity } from '@aeci/shared/algolia';

import { ALGOLIA_WATERMARK_KEY, EPOCH_ISO } from './algolia-sync';

export const WATERMARK_ENVS = ['staging', 'demo', 'production'] as const;
export type WatermarkEnv = (typeof WATERMARK_ENVS)[number];

export type ParsedWatermarkArgs =
  | { kind: 'help' }
  | { kind: 'error'; message: string }
  | { kind: 'run'; env: WatermarkEnv | undefined; entity: IndexEntity; apply: boolean };

const VALUE_FLAGS = ['--env', '--entity'];
const BOOLEAN_FLAGS = ['--apply', '--allow-production', '--local', '--help', '-h'];

export function parseWatermarkArgs(argv: readonly string[]): ParsedWatermarkArgs {
  const values: Record<string, string> = {};
  const booleans = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') continue; // pnpm passes the separator through
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if (VALUE_FLAGS.includes(name)) {
      const value = eq === -1 ? argv[++i] : arg.slice(eq + 1);
      if (value === undefined || value.trim() === '' || value.startsWith('--')) {
        return { kind: 'error', message: `${name} needs a value.` };
      }
      if (name in values) return { kind: 'error', message: `${name} was given more than once.` };
      values[name] = value.trim();
      continue;
    }
    if (BOOLEAN_FLAGS.includes(arg)) {
      booleans.add(arg);
      continue;
    }
    return { kind: 'error', message: `Unknown argument: ${arg}` };
  }
  if (booleans.has('--help') || booleans.has('-h')) return { kind: 'help' };

  let env: WatermarkEnv | undefined;
  if (booleans.has('--local')) {
    if (values['--env'] !== undefined) {
      return { kind: 'error', message: 'Pass --env or --local, not both.' };
    }
  } else {
    const e = values['--env'];
    if (e === undefined || !(WATERMARK_ENVS as readonly string[]).includes(e)) {
      return {
        kind: 'error',
        message: `--env must be one of: ${WATERMARK_ENVS.join(', ')} (or pass --local). Got: ${e ?? '(unset)'}`,
      };
    }
    env = e as WatermarkEnv;
  }

  const entity = values['--entity'];
  if (entity === undefined || !(INDEX_ENTITIES as readonly string[]).includes(entity)) {
    return {
      kind: 'error',
      message: `--entity must be one of: ${INDEX_ENTITIES.join(', ')}. Got: ${entity ?? '(unset)'}`,
    };
  }

  const apply = booleans.has('--apply');
  if (env === 'production' && !booleans.has('--allow-production')) {
    return {
      kind: 'error',
      message: 'Refusing to connect to PRODUCTION without --allow-production, a dry run too.',
    };
  }
  return { kind: 'run', env, entity: entity as IndexEntity, apply };
}

/** The read, before and after. One statement, no user input. */
export const WATERMARK_READ_SQL = `SELECT "value", "computed_at" FROM "stats_cache" WHERE "key" = '${ALGOLIA_WATERMARK_KEY}'`;

/** The app's type parser hands `jsonb` back as text. A parsed value is accepted too. */
export function rawValueOf(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export type ResetPlan =
  | { kind: 'missing' }
  | { kind: 'invalid'; message: string }
  | { kind: 'already'; before: Record<string, unknown> }
  | {
      kind: 'reset';
      before: Record<string, unknown>;
      next: Record<string, unknown>;
      rawBefore: string;
      rawNext: string;
    };

/**
 * What the reset would do to the row read. Every other field, including any key a
 * future entity adds, keeps its value. Only `entity` moves.
 */
export function planReset(row: { value: unknown } | undefined, entity: IndexEntity): ResetPlan {
  if (!row) return { kind: 'missing' };
  const rawBefore = rawValueOf(row.value);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBefore);
  } catch {
    return { kind: 'invalid', message: `The watermark value is not valid JSON: ${rawBefore}` };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { kind: 'invalid', message: `The watermark value is not a JSON object: ${rawBefore}` };
  }
  const before = parsed as Record<string, unknown>;
  if (before[entity] === EPOCH_ISO) return { kind: 'already', before };
  const next = { ...before, [entity]: EPOCH_ISO };
  return { kind: 'reset', before, next, rawBefore, rawNext: JSON.stringify(next) };
}

/**
 * The compare-and-swap UPDATE, with its parameters. It matches nothing if the row changed
 * since the read. `jsonb` equality compares values, so the normalised text Postgres
 * returned matches the stored row.
 */
export function buildResetSql(
  rawBefore: string,
  rawNext: string,
): { text: string; values: string[] } {
  return {
    text:
      'UPDATE "stats_cache" SET "value" = $1::jsonb ' + 'WHERE "key" = $2 AND "value" = $3::jsonb',
    values: [rawNext, ALGOLIA_WATERMARK_KEY, rawBefore],
  };
}

/** What the verify read says is wrong, or `null` when only `entity` moved, to the epoch. */
export function verifyReset(
  before: Record<string, unknown>,
  afterValue: unknown,
  entity: IndexEntity,
): string | null {
  let after: Record<string, unknown>;
  try {
    after = JSON.parse(rawValueOf(afterValue)) as Record<string, unknown>;
  } catch {
    return 'the row read back is not valid JSON';
  }
  if (after?.[entity] !== EPOCH_ISO) return `"${entity}" is not at the epoch sentinel`;
  for (const other of INDEX_ENTITIES) {
    if (other !== entity && after[other] !== before[other]) {
      return `"${other}" changed: expected ${String(before[other])}, got ${String(after[other])}`;
    }
  }
  return null;
}

/** The fields as lines for the before and after blocks. */
export function formatWatermark(value: Record<string, unknown>, marked?: IndexEntity): string[] {
  const lines = INDEX_ENTITIES.map(
    (e) =>
      `  ${e.padEnd(12)}: ${String(value[e] ?? '(absent, already epoch)')}${e === marked ? '   ← reset' : ''}`,
  );
  const extras = Object.keys(value).filter(
    (k) => !(INDEX_ENTITIES as readonly string[]).includes(k),
  );
  if (extras.length > 0) lines.push(`  (other fields, kept: ${extras.join(', ')})`);
  return lines;
}

/** What stays manual after a successful write, in run order. */
export function watermarkFollowUps(env: WatermarkEnv | undefined, entity: IndexEntity): string[] {
  const where = env ? `--env ${env}` : '--local';
  return [
    `Wait for the next 08:00 UTC algolia-sync cron. It sweeps the whole "${entity}" membership.\n` +
      '     Nothing can run the sync sooner: the cron is its only producer.',
    'Then measure drift. It should read 0 for this entity:\n' +
      `     pnpm --filter @aeci/api db:reconcile-algolia-drift -- ${where}`,
    "Watch the 04:00 UTC data-quality run's algolia_index_drift line. The first run that\n" +
      '     can be clean is the one on the day after the sweep.',
  ];
}
