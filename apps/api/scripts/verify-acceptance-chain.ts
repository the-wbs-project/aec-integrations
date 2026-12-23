/**
 * verify-acceptance-chain.ts: prove the agreement acceptance record was not edited
 * (AECI-1680, ADR 0057; runbook `docs/runbooks/legal.md` "Prove an acceptance was not
 * edited").
 *
 * READ-ONLY. It reads R2 through `wrangler` and the app database through Postgres, as the
 * `readonly` role (`scripts/lib/pg-script.ts`, AECI-2636), and writes nothing anywhere. The rule
 * lives once in `src/lib/acceptance-chain.ts` (`verifyAcceptanceChain`), which the
 * nightly export also uses to fingerprint rows. This script is the thin adapter: it
 * gathers the inputs, calls the rule, and prints what it found.
 *
 * It checks, in this order:
 *   1. LOCK. `wrangler r2 bucket lock list` must show an enabled rule covering
 *      `evidence/acceptance-chain/`. None is `LOCK MISSING`, a failure. Only a finite
 *      rule (the 4-year `evidence/` rule) is `LOCK NOT INDEFINITE`, also a failure. Local R2
 *      has no lock, so `--local` skips this step.
 *   2. CHAIN. It walks `000001.json`, `000002.json`, … from R2. A missing key does not end
 *      the walk: it probes 30 seqs further, and walks at least to the highest seq in the
 *      D1 ledger, so a deleted middle file is `CHAIN BROKEN`. It does NOT trust the
 *      ledger's content, only its highest seq as a floor. A newest file over 50 hours old
 *      on a deployed tier is `CHAIN STALE`. Each file's SHA-256 must be the next file's
 *      `prev_sha256`, the seqs must run without a gap, and `state_sha256` must match the
 *      entries so far. It reports the FIRST broken link as `CHAIN BROKEN`.
 *   3. TIMESTAMPS. `openssl ts -verify` on each file's `.tsr` against the pinned
 *      `scripts/certs/digicert-tsa-chain.pem`. A missing or invalid token is a warning.
 *   4. DATABASE. Every live `agreement_acceptances` and `license_grants` row is
 *      fingerprinted and compared with its last fingerprint in the chain: `CHANGED`,
 *      `UNEXPORTED`, `ABSENT`, and `TOMBSTONE WITHOUT PRUNE AUDIT`.
 *
 * ── D1 FINGERPRINTS STILL VERIFY ON POSTGRES (AECI-2636) ─────────────────────────
 * Every chain file written before the move fingerprinted rows read from D1, where the one
 * boolean in the input (`agreement_acceptances.checkbox_default_unticked`) was the
 * integer 1 or 0. Postgres returns `true` or `false`. `normalize` in
 * `src/lib/acceptance-chain.ts` maps a boolean to 1 or 0 before hashing, so the same row
 * hashes the same on both. Every other input column is `text` or a 32-bit `integer`
 * (`quantity`), which `pg` returns as the same string or number D1 did.
 * `verify-acceptance-chain.spec.ts` pins a fingerprint computed the D1 way and checks it
 * against a row read back from Postgres by this script's own read.
 *
 * A row edited since the last nightly export (18:00 UTC) shows as `CHANGED` until the next
 * export carries it. Run it after 18:15 UTC, or match each `CHANGED` row to its audit row.
 *
 * Usage (from the repo root):
 *   pnpm --filter @aeci/api ops:verify-acceptance-chain -- --env production --allow-production
 *   pnpm --filter @aeci/api ops:verify-acceptance-chain -- --env staging
 *   pnpm --filter @aeci/api ops:verify-acceptance-chain -- --local
 *
 * The database read needs `AECI_PG_URL_<TIER>_READONLY` (for example
 * `AECI_PG_URL_PRODUCTION_READONLY`). Production needs `--allow-production`, the rule every
 * ops script follows. `--env` also needs `CLOUDFLARE_API_TOKEN` with R2 read on the
 * account, or an OAuth `wrangler login`, for the R2 steps. `openssl` must be on PATH for step 3. Exit 0 when nothing
 * failed, 1 when anything failed.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  CHAIN_TABLES,
  chainKey,
  parseLockRules,
  pruneAuditIds,
  tsrKey,
  verifyAcceptanceChain,
  type ChainTable,
  type LockRule,
  type RawRow,
} from '../src/lib/acceptance-chain';
import { sha256HexBytes } from '../src/lib/hash';
import { isEntryPoint } from '../../../scripts/lib/is-entry-point.mjs';
import {
  describePgTarget,
  pgRows,
  pgTargetFor,
  pgTransaction,
  productionRefusal,
  type PgQueryable,
  type PgTier,
} from './lib/pg-script';
import { openScriptDb, type ScriptDb } from './lib/pg-script-db';

const ENVS = ['staging', 'demo', 'production'] as const;
type DeployedEnv = (typeof ENVS)[number];

/** The pinned DigiCert chain. Its header names the source URLs. */
const CA_FILE = join(process.cwd(), 'scripts', 'certs', 'digicert-tsa-chain.pem');

/** A safety stop for the walk. One file a night is 365 a year. */
const MAX_FILES = 100_000;
/** How many seqs past the last file found the walk keeps probing for a later file. */
const PROBE_AHEAD = 30;

interface Target {
  label: string;
  bucket: string;
  /** The Postgres tier: `local` for `--local`. */
  tier: PgTier;
  r2Flags: string[];
  local: boolean;
}

function readValueFlag(argv: string[], name: string): string | undefined {
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  if (eq) return eq.slice(name.length + 1);
  const i = argv.indexOf(name);
  if (i !== -1 && i + 1 < argv.length) return argv[i + 1];
  return undefined;
}

export function resolveTarget(argv: string[]): Target {
  if (argv.includes('--local')) {
    return {
      label: 'local',
      bucket: 'aeci-uploads-preview',
      tier: 'local',
      r2Flags: ['--local'],
      local: true,
    };
  }
  const env = readValueFlag(argv, '--env');
  if (!env || !(ENVS as readonly string[]).includes(env)) {
    throw new Error(`Set --env ${ENVS.join('|')} (or --local). Got: ${env ?? '(unset)'}.`);
  }
  const e = env as DeployedEnv;
  const refusal = productionRefusal(e, argv.includes('--allow-production'));
  if (refusal) throw new Error(refusal);
  return {
    label: e,
    bucket: `aeci-uploads-${e}`,
    tier: e,
    r2Flags: ['--remote'],
    local: false,
  };
}

const WRANGLER_HINT =
  'Run via pnpm so wrangler is on PATH:\n  pnpm --filter @aeci/api ops:verify-acceptance-chain -- …';

function wrangler(args: string[]) {
  const res = spawnSync('wrangler', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (res.error) {
    if ((res.error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`\`wrangler\` not found. ${WRANGLER_HINT}`);
    }
    throw res.error;
  }
  return res;
}

function readLockRules(target: Target): LockRule[] {
  const res = wrangler(['r2', 'bucket', 'lock', 'list', target.bucket]);
  if (res.status !== 0) {
    throw new Error(`wrangler r2 bucket lock list ${target.bucket} failed:\n${res.stderr}`);
  }
  return parseLockRules(res.stdout);
}

/** One R2 object's bytes, or null when the key does not exist. */
function getObject(target: Target, key: string, dir: string): Uint8Array | null {
  const file = join(dir, 'object');
  rmSync(file, { force: true });
  const res = wrangler([
    'r2',
    'object',
    'get',
    `${target.bucket}/${key}`,
    ...target.r2Flags,
    '--file',
    file,
  ]);
  if (res.status !== 0) {
    if (`${res.stdout}${res.stderr}`.includes('The specified key does not exist')) return null;
    throw new Error(`wrangler r2 object get ${target.bucket}/${key} failed:\n${res.stderr}`);
  }
  return new Uint8Array(readFileSync(file));
}

/** What the verify reads from the app database. */
export interface DbInputs {
  /** The highest seq in `acceptance_chain_exports`: a floor for the walk, never trusted. */
  ledgerMax: number;
  rows: Record<ChainTable, RawRow[]>;
  /** `audit_log.metadata` of every `retention.pruned` row. */
  prunes: unknown[];
}

/**
 * Read the database side of the verify. `SELECT *` on purpose: the fingerprint reads the
 * columns `COLUMN_MANIFEST` names by SQL name, and the manifest spec fails on a column it
 * does not classify. Each value comes back in `pg`'s shape (a boolean as `true`/`false`),
 * which `normalize` maps to what D1 returned before hashing.
 */
export async function readDbInputs(c: PgQueryable): Promise<DbInputs> {
  // One read-only snapshot, so the ledger, the rows and the prune audit agree.
  return pgTransaction(c, () => readDbInputsIn(c), { readSnapshot: true });
}

async function readDbInputsIn(c: PgQueryable): Promise<DbInputs> {
  const ledger = await pgRows<{ max_seq: number | string | null }>(
    c,
    'SELECT MAX("seq") AS "max_seq" FROM "acceptance_chain_exports"',
  );
  const rows = {} as Record<ChainTable, RawRow[]>;
  for (const t of CHAIN_TABLES) rows[t] = await pgRows<RawRow>(c, `SELECT * FROM "${t}"`);
  const prunes = (
    await pgRows<{ metadata: unknown }>(
      c,
      `SELECT "metadata" FROM "audit_log" WHERE "action" = 'retention.pruned'`,
    )
  ).map((r) => r.metadata);
  return { ledgerMax: Number(ledger[0]?.max_seq ?? 0), rows, prunes };
}

/** `ok`, `invalid`, or null when openssl is not installed. */
function opensslVerify(sha256: string, tsrPath: string): 'ok' | 'invalid' | null {
  const res = spawnSync(
    'openssl',
    ['ts', '-verify', '-digest', sha256, '-in', tsrPath, '-CAfile', CA_FILE],
    { encoding: 'utf8' },
  );
  if (res.error) {
    if ((res.error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw res.error;
  }
  return res.status === 0 && res.stdout.includes('Verification: OK') ? 'ok' : 'invalid';
}

export interface VerifyIo {
  env?: Readonly<Record<string, string | undefined>>;
  /** A connection the caller owns. Not ended here. */
  sdb?: ScriptDb;
}

export async function main(argv: string[], io: VerifyIo = {}): Promise<number> {
  const target = resolveTarget(argv);
  const pgTarget = pgTargetFor(target.tier, 'readonly');
  // Read the database first, in one snapshot, so a bad connection string fails before the
  // slow R2 walk.
  const sdb =
    io.sdb ??
    (await openScriptDb(pgTarget, { env: io.env, applicationName: 'verify-acceptance-chain' }));
  let db: DbInputs;
  try {
    // Belt and braces on top of the `readonly` role. Not on a caller's connection.
    if (!io.sdb) await sdb.client.query('SET SESSION CHARACTERISTICS AS TRANSACTION READ ONLY');
    db = await readDbInputs(sdb.client);
  } finally {
    if (!io.sdb) await sdb.end();
  }
  const dir = mkdtempSync(join(tmpdir(), 'aeci-acceptance-chain-'));
  try {
    console.log(`Acceptance chain verify: ${target.label} (${target.bucket})`);
    console.log(`Database: ${describePgTarget(pgTarget)}`);
    console.log('Read-only. Nothing is written.\n');

    // 1. Lock.
    const lockRules = target.local ? null : readLockRules(target);
    console.log(
      `1. Lock: ${lockRules === null ? 'skipped (local R2 has no bucket lock)' : `${lockRules.length} rule(s) on ${target.bucket}`}`,
    );

    // 2. Chain, from R2. `wrangler` cannot list a bucket, so a missing key does not end
    // the walk: it probes PROBE_AHEAD seqs past the last miss, and walks at least to the
    // highest seq the database ledger records. A gap with a later file, or a ledger seq
    // with no file, reaches the verify as `bytes: null` and is CHAIN BROKEN. The ledger is
    // only a floor for how far to look. Its content is never trusted.
    const ledgerMax = db.ledgerMax;
    const walked: { key: string; bytes: Uint8Array | null }[] = [];
    let lastFound = 0;
    for (let seq = 1; seq <= MAX_FILES; seq += 1) {
      if (seq > lastFound + PROBE_AHEAD && seq > ledgerMax) break;
      const bytes = getObject(target, chainKey(seq), dir);
      if (bytes) lastFound = seq;
      walked.push({ key: chainKey(seq), bytes });
    }
    const files = walked.slice(0, Math.max(lastFound, ledgerMax));
    const missing = files.filter((f) => f.bytes === null).length;
    console.log(
      `2. Chain: ${files.length - missing} file(s) in R2` +
        (missing > 0 ? `, ${missing} seq(s) MISSING below the highest seq.` : '.') +
        ` Database ledger records ${ledgerMax}.`,
    );

    // 3. Timestamps.
    const timestamps = new Map<number, 'ok' | 'missing' | 'invalid'>();
    let opensslMissing = false;
    for (const [index, file] of files.entries()) {
      const seq = index + 1;
      if (file.bytes === null) continue;
      const tsr = getObject(target, tsrKey(seq), dir);
      if (!tsr) {
        timestamps.set(seq, 'missing');
        continue;
      }
      const tsrPath = join(dir, `${seq}.tsr`);
      writeFileSync(tsrPath, tsr);
      const verdict = opensslVerify(await sha256HexBytes(file.bytes), tsrPath);
      if (verdict === null) {
        opensslMissing = true;
        break;
      }
      timestamps.set(seq, verdict);
    }
    console.log(
      opensslMissing
        ? '3. Timestamps: NOT CHECKED. openssl is not on PATH.'
        : `3. Timestamps: ${[...timestamps.values()].filter((v) => v === 'ok').length} of ${files.length} verified against ${CA_FILE}.`,
    );

    // 4. Database (read above).
    const d1Rows = db.rows;
    const prunes = db.prunes;
    console.log(
      `4. Database: ${d1Rows.agreement_acceptances.length} acceptance(s), ${d1Rows.license_grants.length} grant(s), ${prunes.length} prune audit row(s).\n`,
    );

    const result = await verifyAcceptanceChain({
      lockRules,
      files,
      d1Rows,
      pruneAuditIds: pruneAuditIds(prunes),
      timestamps: opensslMissing ? undefined : timestamps,
      now: target.local ? undefined : new Date(),
    });

    for (const level of ['fail', 'warn', 'info'] as const) {
      for (const f of result.findings.filter((x) => x.level === level)) {
        console.log(`${level.toUpperCase().padEnd(4)}  ${f.code}  ${f.detail}`);
      }
    }
    console.log('');
    // Three separate results. A missing lock and a broken chain are different events
    // with different remedies (docs/runbooks/legal.md), so neither is folded into the other.
    console.log(`LOCK:  ${result.lock}`);
    console.log(
      `CHAIN: ${result.chain}${result.brokenAt === null ? '' : ` at seq ${result.brokenAt}`}`,
    );
    console.log(`ROWS:  ${result.rows}`);
    console.log(
      `${result.ok ? 'PASS' : 'FAIL'}: ${result.filesVerified} of ${files.length} seq(s) verified` +
        (result.brokenAt === null ? '.' : `, first broken link at seq ${result.brokenAt}.`),
    );
    return result.ok ? 0 : 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// Entrypoint guard: importing this module (e.g. in tests) must not run main().
if (isEntryPoint(import.meta.url)) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
}
