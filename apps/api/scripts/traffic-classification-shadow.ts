/**
 * traffic-classification-shadow.ts — run the AECI-872 classifier in shadow over
 * a window of `page_views`, read-only (`ADMIN_PANEL_SPEC.md` §13 D19,
 * `POST_LAUNCH_MONITORING.md` §3c step 2).
 *
 * The Node shell around the tested core (`src/lib/traffic-shadow.ts`). It:
 *   1. pulls `page_views` and `asn_registry` from a tier's Postgres as the `readonly`
 *      role (`scripts/lib/pg-script.ts`, AECI-2636), every statement passing a
 *      SELECT-only guard, on a session set to read-only;
 *   2. loads them into a throwaway local Postgres (the `embedded-postgres` binaries the
 *      test harness uses), built from the real `migrations-pg/`, and deleted at the end;
 *   3. runs the existing detectors unchanged, classifies every row, and sets the
 *      new class beside today's digest verdict;
 *   4. writes a JSON and a Markdown report to `<repo>/.context/aeci-872/`, which
 *      is gitignored. Reports are never committed.
 *
 * WHY A SCRATCH DATABASE: the detectors read every row of `page_views` they can see. On
 * the scratch copy they see exactly the pulled windows, so the result is the digest's for
 * those days. Running them on the source would read far more and could not be bounded.
 *
 * SAFETY:
 *   - Read-only. Every statement is a single SELECT (`assertSelectOnly`), the session runs
 *     with `default_transaction_read_only`, and the role is `readonly`. Nothing is written
 *     to the source database, and nothing writes `is_bot`.
 *   - The default target is production, which needs `--allow-production`, as every
 *     production connection does.
 *
 * USAGE (from the repo root; needs AECI_PG_URL_<TIER>_READONLY):
 *   pnpm --filter @aeci/api ops:traffic-shadow -- --allow-production --from 2026-09-13 --to 2026-10-13
 *   pnpm --filter @aeci/api ops:traffic-shadow -- --env staging --from 2026-10-01 --to 2026-10-14
 *   pnpm --filter @aeci/api ops:traffic-shadow -- --local --from 2026-10-01 --to 2026-10-14
 *
 * Flags:
 *   --from / --to YYYY-MM-DD   reported days, inclusive (required)
 *   --env <tier> | --local     the source tier. Default production
 *   --allow-production         required when the source is production
 *   --labels <path>            labels file; default `.context/aeci-872/labels.json` if present.
 *                              Shape: `scripts/traffic-shadow-labels.example.json`.
 *   --chunk <n>                rows per pull statement (default 5000)
 *   --capture-from <instant>   AECI-1716. When the tier began capturing browser reports, as
 *                              YYYY-MM-DD (00:00 UTC) or a UTC ISO instant. Every NULL report
 *                              before it reads "capture off". Default: the first `ssr-arrival`
 *                              in the pulled rows that carries a report.
 *   --exclude-ids <ranges>     AECI-1716. Ids or inclusive ranges, such as 492-537, left out of
 *                              the browser-report sections only. The digest columns keep them.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import pg from 'pg';

import { AppPgClient } from '../src/db/pg-client';
import { parseIdRanges } from '../src/lib/traffic-shadow-browser-evidence';
import {
  assertSelectOnly,
  buildAsnRegistrySql,
  buildPageViewChunkSql,
  evidenceWindows,
  loadPulledRows,
  parseLabelsFile,
  renderShadowMarkdown,
  runShadow,
  type LabelsFile,
  type PulledAsnRow,
  type PulledPageView,
  type ShadowMeta,
} from '../src/lib/traffic-shadow';
import {
  classifierFingerprint,
  classifierRuleInputs,
  TRAFFIC_CLASSIFIER_VERSION,
} from '../src/lib/traffic-classifier';
import {
  dbName,
  ensureBaselineDatabase,
  startEmbeddedPg,
  withDatabase,
} from '../src/test/pg-server';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import {
  describePgTarget,
  PG_TIERS,
  pgRows,
  pgTargetFor,
  productionRefusal,
  type PgTarget,
  type PgTier,
} from './lib/pg-script';
import { openScriptDb, scriptDbOver, type ScriptDb } from './lib/pg-script-db';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function readValueFlag(argv: string[], name: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  return i !== -1 && i + 1 < argv.length ? argv[i + 1] : undefined;
}

function requireDay(argv: string[], name: string): string {
  const v = readValueFlag(argv, name);
  if (!v || !DAY_RE.test(v))
    throw new Error(`${name} YYYY-MM-DD is required. Got: ${v ?? '(unset)'}`);
  return v;
}

/**
 * The source tier: `--local`, `--env <tier>`, or production by default. Production needs
 * `--allow-production`. Returns the target, or the operator message for a refusal.
 */
export function resolveShadowSource(
  argv: readonly string[],
): { ok: true; target: PgTarget; tier: PgTier } | { ok: false; error: string } {
  const env = readValueFlag([...argv], '--env');
  const local = argv.includes('--local');
  if (local && env !== undefined && env !== 'local') {
    return { ok: false, error: `Two tiers given: local and ${env}.` };
  }
  const tier = local ? 'local' : (env ?? 'production');
  if (!(PG_TIERS as readonly string[]).includes(tier)) {
    return { ok: false, error: `Unknown tier "${tier}". Use one of ${PG_TIERS.join(', ')}.` };
  }
  const refusal = productionRefusal(tier as PgTier, argv.includes('--allow-production'));
  if (refusal) return { ok: false, error: refusal };
  return { ok: true, target: pgTargetFor(tier as PgTier, 'readonly'), tier: tier as PgTier };
}

/** Run one guarded SELECT on the source. */
function selectOnly<T>(source: ScriptDb, statement: string): Promise<T[]> {
  return pgRows<T>(source.client, assertSelectOnly(statement));
}

/** A throwaway local Postgres with the baseline schema. `stop()` deletes its data. */
async function startScratch(): Promise<{ sdb: ScriptDb; stop: () => Promise<void> }> {
  const server = await startEmbeddedPg();
  try {
    const name = dbName('aeci_traffic_shadow');
    await ensureBaselineDatabase(server.url, name);
    const url = withDatabase(server.url, name);
    const sdb = scriptDbOver(new AppPgClient(() => new pg.Client({ connectionString: url })));
    return {
      sdb,
      stop: async () => {
        await sdb.end().catch(() => {});
        await server.stop();
      },
    };
  } catch (err) {
    await server.stop().catch(() => {});
    throw err;
  }
}

async function pullChunked(
  source: ScriptDb,
  window: { from: string; to: string },
  chunk: number,
  operatorOnly: boolean,
): Promise<PulledPageView[]> {
  const out: PulledPageView[] = [];
  let afterId = 0;
  for (;;) {
    const rows = await selectOnly<PulledPageView>(
      source,
      buildPageViewChunkSql({
        fromIso: window.from,
        toIso: window.to,
        afterId,
        limit: chunk,
        operatorOnly,
      }),
    );
    out.push(...rows);
    const last = rows.at(-1);
    process.stdout.write(
      `\r  pulled ${out.length} ${operatorOnly ? 'operator anchor' : 'page view'} rows`,
    );
    if (!last || rows.length < chunk) break;
    afterId = Number(last.id);
  }
  process.stdout.write('\n');
  return out;
}

function gitSha(): string {
  const sha = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const dirty = spawnSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).stdout.trim();
  return `${sha || 'unknown'}${dirty ? '-dirty' : ''}`;
}

/** `--capture-from` as a UTC ISO instant, or undefined to derive it. */
function readCaptureFrom(argv: string[]): string | undefined {
  const v = readValueFlag(argv, '--capture-from');
  if (v === undefined) return undefined;
  const iso = DAY_RE.test(v) ? `${v}T00:00:00.000Z` : v;
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/.test(iso) ||
    !Number.isFinite(Date.parse(iso))
  )
    throw new Error(`--capture-from must be YYYY-MM-DD or a UTC ISO instant. Got: ${v}`);
  return new Date(Date.parse(iso)).toISOString();
}

function readLabels(argv: string[], outDir: string): { labels: LabelsFile; path: string | null } {
  const explicit = readValueFlag(argv, '--labels');
  const path = explicit ? resolve(explicit) : join(outDir, 'labels.json');
  if (!existsSync(path)) {
    if (explicit) throw new Error(`Labels file not found: ${path}`);
    console.log(`  no labels file at ${path}; labelled slices will be empty`);
    return { labels: parseLabelsFile({}), path: null };
  }
  return { labels: parseLabelsFile(JSON.parse(readFileSync(path, 'utf8'))), path };
}

export async function main(argv: string[]): Promise<number> {
  const apiDir = process.cwd();
  if (!existsSync(join(apiDir, 'migrations-pg'))) {
    throw new Error('Run from apps/api:  pnpm --filter @aeci/api ops:traffic-shadow -- …');
  }
  const fromDay = requireDay(argv, '--from');
  const toDay = requireDay(argv, '--to');
  const chunk = Number(readValueFlag(argv, '--chunk') ?? 5000);
  if (!Number.isSafeInteger(chunk) || chunk < 1)
    throw new Error('--chunk must be a positive integer.');
  const resolved = resolveShadowSource(argv);
  if (!resolved.ok) throw new Error(resolved.error);
  const { target, tier } = resolved;

  const outDir = resolve(apiDir, '..', '..', '.context', 'aeci-872');
  mkdirSync(outDir, { recursive: true });
  const { labels, path: labelsPath } = readLabels(argv, outDir);
  const windows = evidenceWindows(fromDay, toDay);
  const captureFrom = readCaptureFrom(argv);
  const excludeSpec = readValueFlag(argv, '--exclude-ids');
  const excludeIds = excludeSpec === undefined ? [] : parseIdRanges(excludeSpec);
  const label = describePgTarget(target);

  console.log(`Shadow run ${fromDay} to ${toDay} against ${label}`);
  const source = await openScriptDb(target, { applicationName: 'traffic-classification-shadow' });
  let readAt: string;
  let views: PulledPageView[];
  let anchors: PulledPageView[];
  let asns: PulledAsnRow[];
  try {
    // A second guard under the SELECT check: the session refuses any write.
    await source.client.query('SET default_transaction_read_only = on');
    // Before the first pull, so a row counts as settled only if it was settled when read.
    readAt = new Date().toISOString();
    views = await pullChunked(source, windows.rows, chunk, false);
    anchors = await pullChunked(source, windows.operatorAnchors, chunk, true);
    asns = await selectOnly<PulledAsnRow>(
      source,
      buildAsnRegistrySql(windows.rows.from, windows.rows.to),
    );
  } finally {
    await source.end();
  }

  console.log('  starting a throwaway local Postgres for the classifier');
  const scratch = await startScratch();
  try {
    const db = scratch.sdb.db;
    const pulled = await loadPulledRows(db, [...views, ...anchors], asns);
    console.log(
      `  loaded ${pulled.pageViews} page views and ${pulled.asnRegistry} ASNs; classifying`,
    );
    const result = await runShadow(db, {
      fromDay,
      toDay,
      labels,
      browserEvidence: { readAt, captureFrom, excludeIds },
    });

    const generatedAt = new Date().toISOString();
    const meta: ShadowMeta = {
      classifierVersion: TRAFFIC_CLASSIFIER_VERSION,
      fingerprint: await classifierFingerprint(),
      gitSha: gitSha(),
      generatedAt,
      target: label,
      window: { fromDay, toDay },
      evidenceWindows: windows,
      pulled,
      labelsPath,
      heldOutDays: labels.heldOutDays,
      ruleInputs: classifierRuleInputs(),
    };

    const tag = tier === 'production' ? 'prod' : tier;
    const base = join(
      outDir,
      `traffic-shadow-${tag}-${fromDay}_${toDay}-${generatedAt.replace(/[:.]/g, '')}`,
    );
    writeFileSync(`${base}.json`, `${JSON.stringify({ meta, ...result }, null, 2)}\n`);
    writeFileSync(`${base}.md`, renderShadowMarkdown(meta, result));
    console.log(`  wrote ${base}.json`);
    console.log(`  wrote ${base}.md`);

    const notReproduced = result.days.filter((d) => !d.reproducesDigest).map((d) => d.day);
    if (notReproduced.length > 0) {
      console.log(
        `  WARNING: the digest headline was not reproduced on ${notReproduced.join(', ')}`,
      );
    }
  } finally {
    await scratch.stop();
  }
  return 0;
}

// Entrypoint guard — importing this module must not run main().
if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
