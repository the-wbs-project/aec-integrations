/**
 * The write-freeze operator tool (AECI-2618). The tested core of
 * `apps/api/scripts/write-freeze.ts` (`pnpm --filter @aeci/api ops:write-freeze`). Runbook:
 * `docs/runbooks/write-freeze.md`.
 *
 * Commands, each for one tier (`--env staging|demo|production`):
 *
 * | Command    | What it does |
 * |---|---|
 * | `status`   | Reads the `ops:write-freeze` flag, each queue's backlog and oldest message, and the promote Workflow's running, queued and paused instances |
 * | `pause`    | `wrangler queues pause-delivery` on every queue the API Worker consumes |
 * | `resume`   | `wrangler queues resume-delivery` on the same queues |
 * | `flag-on`  | `wrangler kv key put ops:write-freeze` in the tier's `TAXONOMY_KV` |
 * | `flag-off` | `wrangler kv key delete ops:write-freeze` |
 *
 * Every command is a dry run unless `--execute` is passed: it prints the exact commands and
 * requests and runs none. A production change also needs `--allow-production`.
 *
 * The queue list is read from `apps/api/wrangler.jsonc`, the env's `queues.consumers`. Every
 * consumer there writes to the database: each scheduled job writes a `job_runs` row, and the
 * page-view, ownership-sync, legal-notice and link-check consumers write their own rows. On
 * 2026-12-21 that is 15 queues per deployed tier. The dead-letter queues have no consumer,
 * so they are not paused, but `status` reports their depth.
 *
 * Queue depth comes from the Queues REST metrics endpoint (`backlog_count`,
 * `oldest_message_timestamp_ms`). Messages expire after the queue's retention period, 4 days
 * by default. `status` prints each oldest message's age, so the operator sees nothing is close.
 *
 * Pure apart from the injected {@link WriteFreezeOpsDeps}: the CLI owns `spawnSync`, `fetch`
 * and `console`.
 */

import { MAX_WRITE_FREEZE_RETRY_AFTER_SECONDS, WRITE_FREEZE_KEY } from './write-freeze';

export const WRITE_FREEZE_TIERS = ['staging', 'demo', 'production'] as const;
export type WriteFreezeTier = (typeof WRITE_FREEZE_TIERS)[number];

export const WRITE_FREEZE_COMMANDS = ['status', 'pause', 'resume', 'flag-on', 'flag-off'] as const;
export type WriteFreezeCommand = (typeof WRITE_FREEZE_COMMANDS)[number];

/** Queues retain a message 4 days unless configured otherwise. */
export const DEFAULT_QUEUE_RETENTION_MS = 4 * 24 * 60 * 60 * 1000;

export interface WriteFreezeArgs {
  command: WriteFreezeCommand;
  env: WriteFreezeTier;
  execute: boolean;
  allowProduction: boolean;
  reason?: string;
  retryAfterSeconds?: number;
}

export const WRITE_FREEZE_USAGE = [
  'Usage: ops:write-freeze <status|pause|resume|flag-on|flag-off> --env <staging|demo|production>',
  '         [--execute] [--allow-production] [--reason "<text>"] [--retry-after <seconds>]',
  'Dry run by default: prints the commands and runs none. --execute runs them.',
  'A production change (pause, resume, flag-on, flag-off) also needs --allow-production.',
].join('\n');

export function parseWriteFreezeArgs(
  argv: readonly string[],
): { ok: true; args: WriteFreezeArgs } | { ok: false; error: string } {
  const rest = argv.filter((a) => a !== '--');
  const command = rest[0];
  if (!command || !(WRITE_FREEZE_COMMANDS as readonly string[]).includes(command)) {
    return { ok: false, error: `Unknown command "${command ?? ''}".\n${WRITE_FREEZE_USAGE}` };
  }
  let env: string | undefined;
  let execute = false;
  let allowProduction = false;
  let reason: string | undefined;
  let retryAfterSeconds: number | undefined;
  for (let i = 1; i < rest.length; i += 1) {
    const arg = rest[i]!;
    const value = rest[i + 1];
    if (arg === '--env') {
      env = value;
      i += 1;
    } else if (arg === '--execute') {
      execute = true;
    } else if (arg === '--allow-production') {
      allowProduction = true;
    } else if (arg === '--reason') {
      reason = value;
      i += 1;
    } else if (arg === '--retry-after') {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 1 || n > MAX_WRITE_FREEZE_RETRY_AFTER_SECONDS) {
        return {
          ok: false,
          error: `--retry-after must be a whole number of seconds from 1 to ${MAX_WRITE_FREEZE_RETRY_AFTER_SECONDS}.`,
        };
      }
      retryAfterSeconds = n;
      i += 1;
    } else {
      return { ok: false, error: `Unknown argument "${arg}".\n${WRITE_FREEZE_USAGE}` };
    }
  }
  if (!env || !(WRITE_FREEZE_TIERS as readonly string[]).includes(env)) {
    return {
      ok: false,
      error: `--env must be staging, demo or production.\n${WRITE_FREEZE_USAGE}`,
    };
  }
  if ((reason !== undefined || retryAfterSeconds !== undefined) && command !== 'flag-on') {
    return { ok: false, error: '--reason and --retry-after apply to flag-on only.' };
  }
  return {
    ok: true,
    args: {
      command: command as WriteFreezeCommand,
      env: env as WriteFreezeTier,
      execute,
      allowProduction,
      ...(reason === undefined ? {} : { reason }),
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    },
  };
}

/** What the tool reads from `apps/api/wrangler.jsonc` for one tier. */
export interface WriteFreezeTierConfig {
  accountId: string;
  /** Queues the API Worker consumes. Each one's consumer writes to the database. */
  consumerQueues: string[];
  /** Their dead-letter queues. No consumer, so never paused; depth only. */
  deadLetterQueues: string[];
  /** The tier's Workflow names (the promote Workflow). */
  workflows: string[];
}

interface RawConsumer {
  queue?: unknown;
  dead_letter_queue?: unknown;
}

/** Whole-line comments and trailing commas only, as `wrangler-page-view-queue.spec.ts`. */
function parseJsonc(raw: string): unknown {
  return JSON.parse(
    raw
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n')
      .replace(/,(\s*[}\]])/g, '$1'),
  );
}

export function readTierConfig(wranglerJsonc: string, env: WriteFreezeTier): WriteFreezeTierConfig {
  const config = parseJsonc(wranglerJsonc) as {
    account_id?: unknown;
    env?: Record<
      string,
      { queues?: { consumers?: RawConsumer[] }; workflows?: { name?: unknown }[] }
    >;
  };
  const block = config.env?.[env];
  if (!block) throw new Error(`wrangler.jsonc has no env.${env} block`);
  if (typeof config.account_id !== 'string') throw new Error('wrangler.jsonc has no account_id');
  const consumers = block.queues?.consumers ?? [];
  const names = (values: unknown[]) =>
    values.filter((v): v is string => typeof v === 'string' && v.length > 0);
  return {
    accountId: config.account_id,
    consumerQueues: names(consumers.map((c) => c.queue)),
    deadLetterQueues: names(consumers.map((c) => c.dead_letter_queue)),
    workflows: names((block.workflows ?? []).map((w) => w.name)),
  };
}

/** The flag's value for `flag-on`. */
export function flagValue(args: Pick<WriteFreezeArgs, 'reason' | 'retryAfterSeconds'>, now: Date) {
  return JSON.stringify({
    since: now.toISOString(),
    ...(args.reason === undefined ? {} : { reason: args.reason }),
    ...(args.retryAfterSeconds === undefined
      ? {}
      : { retry_after_seconds: args.retryAfterSeconds }),
  });
}

/** One `wrangler` call, as argv after `wrangler`. Run from `apps/api`. */
export type WranglerArgv = readonly string[];

const kvTarget = (env: WriteFreezeTier) => ['--binding', 'TAXONOMY_KV', '--env', env, '--remote'];

export function flagGetArgv(env: WriteFreezeTier): WranglerArgv {
  return ['kv', 'key', 'get', WRITE_FREEZE_KEY, '--text', ...kvTarget(env)];
}

export function flagPutArgv(env: WriteFreezeTier, value: string): WranglerArgv {
  return ['kv', 'key', 'put', WRITE_FREEZE_KEY, value, ...kvTarget(env)];
}

export function flagDeleteArgv(env: WriteFreezeTier): WranglerArgv {
  return ['kv', 'key', 'delete', WRITE_FREEZE_KEY, ...kvTarget(env)];
}

export function deliveryArgv(action: 'pause' | 'resume', queue: string): WranglerArgv {
  return ['queues', action === 'pause' ? 'pause-delivery' : 'resume-delivery', queue];
}

export const WORKFLOW_STATUSES = ['running', 'queued', 'paused'] as const;

export function workflowListArgv(workflow: string, status: string): WranglerArgv {
  return ['workflows', 'instances', 'list', workflow, '--status', status, '--json'];
}

export const AUTH_TOKEN_ARGV: WranglerArgv = ['auth', 'token', '--json'];

/** A command line an operator can paste, run from `apps/api`. */
export function shellLine(argv: WranglerArgv): string {
  const quote = (a: string) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`);
  return ['pnpm', 'exec', 'wrangler', ...argv].map(quote).join(' ');
}

export function queuesListUrl(accountId: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/queues?per_page=100`;
}

export function queueMetricsUrl(accountId: string, queueId: string): string {
  return `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/queues/${encodeURIComponent(queueId)}/metrics`;
}

export interface CommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

export interface WriteFreezeOpsDeps {
  /** Run `wrangler <argv>` from `apps/api`. */
  runWrangler(argv: WranglerArgv): Promise<CommandResult>;
  /** GET a Cloudflare API URL with a bearer token; resolves the parsed JSON body. */
  getJson(url: string, token: string): Promise<{ ok: boolean; status: number; body: unknown }>;
  log(line: string): void;
  now(): Date;
}

function failed(r: CommandResult): string {
  return (r.stderr || r.stdout).trim().split('\n').slice(-3).join(' | ');
}

/** `wrangler auth token --json` prints `{ "type": ..., "token": ... }`. */
function parseToken(stdout: string): string | null {
  try {
    const body = JSON.parse(stdout) as { token?: unknown };
    return typeof body.token === 'string' && body.token ? body.token : null;
  } catch {
    return null;
  }
}

/** `workflows instances list --json` prints an array, or an API envelope holding one. */
export function countInstances(stdout: string): number | null {
  try {
    const body = JSON.parse(stdout) as unknown;
    if (Array.isArray(body)) return body.length;
    const result = (body as { result?: unknown } | null)?.result;
    if (Array.isArray(result)) return result.length;
    return null;
  } catch {
    return null;
  }
}

function formatAge(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = minutes / 60;
  return hours < 48 ? `${hours.toFixed(1)} h` : `${(hours / 24).toFixed(1)} d`;
}

async function reportFlag(env: WriteFreezeTier, deps: WriteFreezeOpsDeps): Promise<boolean> {
  const r = await deps.runWrangler(flagGetArgv(env));
  const out = r.stdout.trim();
  if (r.status !== 0 && !/not found/i.test(`${r.stdout}${r.stderr}`)) {
    deps.log(`✗ flag: could not read ${WRITE_FREEZE_KEY}: ${failed(r)}`);
    return false;
  }
  if (r.status !== 0 || out === '' || /value not found/i.test(out)) {
    deps.log(`Flag: ${WRITE_FREEZE_KEY} is absent. The tier is NOT frozen.`);
  } else {
    deps.log(`Flag: ${WRITE_FREEZE_KEY} = ${out}. The tier is FROZEN.`);
  }
  return true;
}

async function reportQueues(
  config: WriteFreezeTierConfig,
  deps: WriteFreezeOpsDeps,
): Promise<boolean> {
  const tokenRun = await deps.runWrangler(AUTH_TOKEN_ARGV);
  const token = tokenRun.status === 0 ? parseToken(tokenRun.stdout) : null;
  if (!token) {
    deps.log(`✗ queues: no API token from \`wrangler auth token\`: ${failed(tokenRun)}`);
    return false;
  }
  const list = await deps.getJson(queuesListUrl(config.accountId), token);
  const rows = (list.body as { result?: { queue_id?: string; queue_name?: string }[] } | null)
    ?.result;
  if (!list.ok || !Array.isArray(rows)) {
    deps.log(`✗ queues: listing queues failed, HTTP ${list.status}`);
    return false;
  }
  const ids = new Map(rows.map((q) => [q.queue_name, q.queue_id]));
  const now = deps.now().getTime();
  let ok = true;
  let total = 0;
  deps.log('Queues (backlog · oldest message age · consumer):');
  const queues = [
    ...config.consumerQueues.map((name) => ({ name, dlq: false })),
    ...config.deadLetterQueues.map((name) => ({ name, dlq: true })),
  ];
  for (const { name, dlq } of queues) {
    const id = ids.get(name);
    if (!id) {
      deps.log(`  ✗ ${name}: not on the account`);
      ok = false;
      continue;
    }
    const metrics = await deps.getJson(queueMetricsUrl(config.accountId, id), token);
    const result = (
      metrics.body as {
        result?: { backlog_count?: number; oldest_message_timestamp_ms?: number | null };
      } | null
    )?.result;
    if (!metrics.ok || typeof result?.backlog_count !== 'number') {
      deps.log(`  ✗ ${name}: metrics failed, HTTP ${metrics.status}`);
      ok = false;
      continue;
    }
    total += dlq ? 0 : result.backlog_count;
    const oldest = result.oldest_message_timestamp_ms;
    const age = typeof oldest === 'number' && oldest > 0 ? now - oldest : null;
    const warn =
      age !== null && age > DEFAULT_QUEUE_RETENTION_MS / 2
        ? '  ⚠ over half the 4-day retention'
        : '';
    deps.log(
      `  ${name}: ${result.backlog_count} · ${age === null ? 'empty' : formatAge(age)} · ${dlq ? 'dead-letter, none' : 'API Worker'}${warn}`,
    );
  }
  deps.log(`Backlog on the ${config.consumerQueues.length} consumer queues: ${total}`);
  return ok;
}

async function reportWorkflows(
  config: WriteFreezeTierConfig,
  deps: WriteFreezeOpsDeps,
): Promise<boolean> {
  let ok = true;
  for (const workflow of config.workflows) {
    const counts: string[] = [];
    let active = 0;
    for (const status of WORKFLOW_STATUSES) {
      const r = await deps.runWrangler(workflowListArgv(workflow, status));
      const n = r.status === 0 ? countInstances(r.stdout) : null;
      if (n === null) {
        deps.log(`✗ ${workflow} ${status}: ${failed(r) || 'unreadable output'}`);
        ok = false;
        continue;
      }
      active += n;
      counts.push(`${n} ${status}`);
    }
    deps.log(
      `Workflow ${workflow}: ${counts.join(', ')}${active === 0 ? '. None active.' : '. Wait for none before the cutover.'}`,
    );
  }
  return ok;
}

/** The commands `status` runs, for the dry run. */
function statusPlan(config: WriteFreezeTierConfig, env: WriteFreezeTier): string[] {
  const lines = [shellLine(flagGetArgv(env)), shellLine(AUTH_TOKEN_ARGV)];
  lines.push(`GET ${queuesListUrl(config.accountId)}`);
  for (const q of [...config.consumerQueues, ...config.deadLetterQueues]) {
    const url = queueMetricsUrl(config.accountId, 'QUEUE_ID').replace('QUEUE_ID', `{id of ${q}}`);
    lines.push(`GET ${url}`);
  }
  for (const w of config.workflows) {
    for (const s of WORKFLOW_STATUSES) lines.push(shellLine(workflowListArgv(w, s)));
  }
  return lines;
}

/** The wrangler calls a changing command makes. */
export function changePlan(
  args: WriteFreezeArgs,
  config: WriteFreezeTierConfig,
  now: Date,
): WranglerArgv[] {
  switch (args.command) {
    case 'pause':
    case 'resume':
      return config.consumerQueues.map((q) => deliveryArgv(args.command as 'pause' | 'resume', q));
    case 'flag-on':
      return [flagPutArgv(args.env, flagValue(args, now))];
    case 'flag-off':
      return [flagDeleteArgv(args.env)];
    case 'status':
      return [];
  }
}

/** Run one command. Returns the process exit code: 0 clean, 1 a step failed or was refused. */
export async function runWriteFreezeOps(
  args: WriteFreezeArgs,
  config: WriteFreezeTierConfig,
  deps: WriteFreezeOpsDeps,
): Promise<number> {
  const mode = args.execute ? 'EXECUTE' : 'DRY RUN';
  deps.log(`── write-freeze ${args.command} · ${args.env} · ${mode} ──`);
  deps.log(
    `${config.consumerQueues.length} consumer queues, ${config.deadLetterQueues.length} dead-letter queues, workflows: ${config.workflows.join(', ') || 'none'}`,
  );

  if (args.command === 'status') {
    if (!args.execute) {
      deps.log('Dry run. From apps/api, status would run:');
      for (const line of statusPlan(config, args.env)) deps.log(line);
      return 0;
    }
    const results = [
      await reportFlag(args.env, deps),
      await reportQueues(config, deps),
      await reportWorkflows(config, deps),
    ];
    return results.every(Boolean) ? 0 : 1;
  }

  const plan = changePlan(args, config, deps.now());
  if (!args.execute) {
    deps.log('Dry run. Nothing changed. From apps/api, --execute would run:');
    for (const argv of plan) deps.log(shellLine(argv));
    return 0;
  }
  if (args.env === 'production' && !args.allowProduction) {
    deps.log('✗ Refused: a production change needs --allow-production.');
    return 1;
  }
  let failures = 0;
  for (const argv of plan) {
    const r = await deps.runWrangler(argv);
    if (r.status === 0) {
      deps.log(`✓ ${shellLine(argv)}`);
    } else {
      failures += 1;
      deps.log(`✗ ${shellLine(argv)}: ${failed(r)}`);
    }
  }
  deps.log(failures === 0 ? 'Done.' : `${failures} of ${plan.length} failed. Re-run to retry.`);
  return failures === 0 ? 0 : 1;
}
