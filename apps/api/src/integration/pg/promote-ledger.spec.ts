/**
 * AECI-2634: the promote ledger invariant on real Postgres, through the production client
 * and the real promote path (`runPromoteWorkflow`, which runs `runPromoteIngest` or
 * `runConnectorCatalogIngest` inside its commit step).
 *
 * ADR 0021 (amendment 2026-08-13) and ADR 0065 §2.3 item 6: the `promote_jobs` insert is
 * the FIRST statement of the promote's batch, it never carries `ON CONFLICT DO NOTHING`,
 * and a replay trips the primary key and returns the recorded result.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { PromoteConnectorPagePayloadSchema, PromotePayloadSchema } from '@aeci/shared';
import ts from 'typescript';
import { beforeEach, describe, expect, it } from 'vitest';

import { withDbInvocation } from '../../db/client';
import type { Env } from '../../env';
import { fakeExecutionContext } from '../../test/helpers';
import {
  runPromoteWorkflow,
  type PromoteStepRunner,
  type PromoteWorkflowDeps,
  type PromoteWorkflowParams,
} from '../../workflows/promote-workflow';
import {
  clearStatements,
  connectionName,
  envFor,
  hookConnection,
  isBegin,
  race,
  resetDatabase,
  sqlQuery,
  statements,
  type StatementEvent,
} from './harness';

const SOURCE_URL = 'http://localhost:8787/api/promote';
const CONNECTOR_ID = '11111111-1111-4111-8111-111111111111';
const PROCORE_ID = '22222222-2222-4222-8222-222222222222';

const PRODUCT_BUNDLE = PromotePayloadSchema.parse({
  vendors: [{ ref: 'v1', companyName: 'Autodesk' }],
  product: { ref: 'p1', name: 'Revit' },
  integrations: [],
});

const CONNECTOR_PAGE = PromoteConnectorPagePayloadSchema.parse({
  catalog: { id: 'recIT2634Catalog', connectorProductId: CONNECTOR_ID },
  page: { index: 0, of: 1 },
  stubs: [
    {
      id: 'recIT2634Stub001',
      slug: 'procore',
      label: 'Procore',
      firstSeenAt: '2026-08-27T06:10:37.867Z',
      lastSeenAt: '2026-08-27T06:11:54.977Z',
    },
  ],
});

/** `step.do` that runs its callback once, as the engine does on a healthy run. */
const fakeStep: PromoteStepRunner = {
  do: (async (_name: string, second: unknown, third?: unknown) => {
    const callback = (typeof second === 'function' ? second : third) as () => Promise<unknown>;
    return callback();
  }) as PromoteStepRunner['do'],
};

/** Every transport seam a no-op. `dbFor` is left out on purpose: the default, `getDb`. */
const deps: PromoteWorkflowDeps = {
  syncAlgolia: async () => {},
  notifyIndexNow: async () => {},
  refreshHomeStats: async () => {},
  notifyProposalOwners: async () => {},
  dispatchHooks: () => {},
  dispatchConnectorHooks: () => {},
};

type Kind = 'product' | 'connector';

/** One promote job through the real Workflow run, as its own invocation. */
async function promote(env: Env, jobId: string, kind: Kind): Promise<unknown> {
  const params = (
    kind === 'product'
      ? { jobId, sourceUrl: SOURCE_URL, payload: PRODUCT_BUNDLE }
      : { kind: 'connector', jobId, sourceUrl: SOURCE_URL, payload: CONNECTOR_PAGE }
  ) as PromoteWorkflowParams;
  return withDbInvocation(undefined, () =>
    runPromoteWorkflow(
      env,
      fakeExecutionContext(),
      { payload: params, instanceId: jobId },
      fakeStep,
      deps,
    ),
  );
}

/** The rows a promote of each kind writes, so a second commit would show. */
async function rowCounts(): Promise<Record<string, number>> {
  const [row] = await sqlQuery<Record<string, number>>(`SELECT
    (SELECT count(*) FROM promote_jobs)::int AS promote_jobs,
    (SELECT count(*) FROM vendors)::int AS vendors,
    (SELECT count(*) FROM products)::int AS products,
    (SELECT count(*) FROM connector_stubs)::int AS connector_stubs,
    (SELECT count(*) FROM audit_log)::int AS audit_log`);
  return row!;
}

/**
 * The runtime half of "no ON CONFLICT on the ledger": every ledger insert a connection
 * sent is the first statement after its BEGIN, and none carries ON CONFLICT.
 */
function expectLedgerInsertsFirstAndPlain(events: StatementEvent[]): number {
  let inserts = 0;
  for (const connection of new Set(events.map((e) => e.connection))) {
    const mine = events.filter((e) => e.connection === connection);
    mine.forEach((e, i) => {
      if (!/insert into "promote_jobs"/i.test(e.sql)) return;
      inserts += 1;
      expect(e.sql).not.toMatch(/on\s+conflict/i);
      expect(isBegin(mine[i - 1]?.sql ?? '')).toBe(true);
    });
  }
  return inserts;
}

beforeEach(async () => {
  await resetDatabase();
  clearStatements();
  await sqlQuery(
    `INSERT INTO products (id, slug, name, product_role, created_at, updated_at) VALUES
      ($1, 'mindcloud', 'MindCloud', 'connector', now()::text, now()::text),
      ($2, 'procore', 'Procore', 'application', now()::text, now()::text)`,
    [CONNECTOR_ID, PROCORE_ID],
  );
});

describe.each<Kind>(['product', 'connector'])('a %s promote replay', (kind) => {
  it('returns the recorded result from the pre-read and writes nothing', async () => {
    const jobId = `it2634-pre-${kind}`;
    const first = await promote(envFor(), jobId, kind);
    const after = await rowCounts();
    const name = connectionName('replay');
    const second = await promote(envFor(name), jobId, kind);
    expect(second).toEqual(first);
    expect(await rowCounts()).toEqual(after);
    expect(after.promote_jobs).toBe(1);
    // The replay never opened a batch.
    expect(statements(name).some((e) => isBegin(e.sql))).toBe(false);
  });

  it('trips the primary key inside the batch and returns the recorded result', async () => {
    const jobId = `it2634-pk-${kind}`;
    const nameA = connectionName('first');
    const nameB = connectionName('replay');
    // B reads the ledger (a miss) and plans, then waits at its BEGIN until A has
    // committed. Its pre-read missed, so only the in-batch primary key can stop it.
    let bAtBegin!: () => void;
    const bReady = new Promise<void>((r) => {
      bAtBegin = r;
    });
    let aDone!: () => void;
    const aCommitted = new Promise<void>((r) => {
      aDone = r;
    });
    const unhookA = hookConnection(nameA, {
      before: async (text) => {
        if (isBegin(text)) await bReady;
      },
    });
    let waited = false;
    const unhookB = hookConnection(nameB, {
      before: async (text) => {
        if (isBegin(text) && !waited) {
          waited = true;
          bAtBegin();
          await aCommitted;
        }
      },
    });
    try {
      const a = promote(envFor(nameA), jobId, kind).finally(aDone);
      const b = promote(envFor(nameB), jobId, kind);
      const [ra, rb] = await Promise.all([a, b]);
      expect(rb).toEqual(ra);
    } finally {
      unhookA();
      unhookB();
    }
    const counts = await rowCounts();
    expect(counts.promote_jobs).toBe(1);
    expect(counts.vendors + counts.connector_stubs).toBe(1);
    const wireB = statements(nameB);
    // The pre-read missed, the batch began, and the ledger insert hit the key.
    expect(wireB[0]!.sql).toMatch(/from "promote_jobs"/i);
    const ledgerInsert = wireB.find((e) => /insert into "promote_jobs"/i.test(e.sql));
    expect(['23505', '40001']).toContain(ledgerInsert?.errorCode);
    // Nothing after the failed ledger insert in that attempt reached the server.
    const insertAt = wireB.indexOf(ledgerInsert!);
    expect(wireB[insertAt + 1]!.sql).toMatch(/^ROLLBACK/i);
    expect(expectLedgerInsertsFirstAndPlain(statements(nameA))).toBe(1);
    expect(expectLedgerInsertsFirstAndPlain(wireB)).toBeGreaterThanOrEqual(1);
  });
});

describe('a duplicate promote kick-off sent at the same moment', () => {
  it.each<Kind>(['product', 'connector'])(
    'commits one %s promote and both runs return the recorded result',
    async (kind) => {
      for (let round = 0; round < 3; round += 1) {
        await resetDatabase();
        await sqlQuery(
          `INSERT INTO products (id, slug, name, product_role, created_at, updated_at) VALUES
            ($1, 'mindcloud', 'MindCloud', 'connector', now()::text, now()::text),
            ($2, 'procore', 'Procore', 'application', now()::text, now()::text)`,
          [CONNECTOR_ID, PROCORE_ID],
        );
        const jobId = `it2634-dup-${kind}-${round}`;
        // Both runs read the ledger (a miss) and plan before either begins its batch.
        const result = await race(
          (env) => promote(env, jobId, kind),
          (env) => promote(env, jobId, kind),
          { pauseBefore: isBegin },
        );
        expect(result.barrierMet).toBe(true);
        expect(result.a.status).toBe('fulfilled');
        expect(result.b.status).toBe('fulfilled');
        const [va, vb] = [result.a, result.b].map((r) =>
          r.status === 'fulfilled' ? r.value : null,
        );
        expect(vb).toEqual(va);
        const counts = await rowCounts();
        expect(counts.promote_jobs).toBe(1);
        expect(counts.vendors + counts.connector_stubs).toBe(1);
        // Exactly one of the two hit the ledger key.
        const loser = [result.statsA, result.statsB].filter(
          (s) => s.uniqueViolations + s.serializationFailures > 0,
        );
        expect(loser).toHaveLength(1);
      }
      expect(expectLedgerInsertsFirstAndPlain(statements())).toBeGreaterThanOrEqual(2);
    },
  );
});

// ─── The static half: no promote path puts ON CONFLICT on the ledger ─────────

const API_ROOT = join(__dirname, '..', '..', '..');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return entry === 'node_modules' ? [] : sourceFiles(path);
    return path.endsWith('.ts') && !path.endsWith('.spec.ts') ? [path] : [];
  });
}

interface LedgerFinding {
  file: string;
  line: number;
  text: string;
}

/** Every `.insert(promoteJobs)` chain and every SQL string naming `promote_jobs`. */
function scanLedgerWrites(): { inserts: LedgerFinding[]; conflicts: LedgerFinding[] } {
  const inserts: LedgerFinding[] = [];
  const conflicts: LedgerFinding[] = [];
  const files = [...sourceFiles(join(API_ROOT, 'src')), ...sourceFiles(join(API_ROOT, 'scripts'))];
  for (const path of files) {
    const text = readFileSync(path, 'utf8');
    if (!text.includes('promoteJobs') && !text.includes('promote_jobs')) continue;
    const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const at = (node: ts.Node): LedgerFinding => ({
      file: relative(API_ROOT, path),
      line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      text: node.getText().slice(0, 160),
    });
    const visit = (node: ts.Node): void => {
      // `x.insert(promoteJobs)`, then walk up the method chain it heads.
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'insert' &&
        node.arguments.some((a) => ts.isIdentifier(a) && a.text === 'promoteJobs')
      ) {
        inserts.push(at(node));
        let chain: ts.Node = node;
        while (
          (ts.isPropertyAccessExpression(chain.parent) && chain.parent.expression === chain) ||
          (ts.isCallExpression(chain.parent) && chain.parent.expression === chain)
        ) {
          chain = chain.parent;
          if (ts.isPropertyAccessExpression(chain) && /^onConflict/.test(chain.name.text)) {
            conflicts.push(at(chain));
          }
        }
      }
      // Raw SQL text that names the ledger table alongside ON CONFLICT.
      if (
        (ts.isStringLiteral(node) ||
          ts.isNoSubstitutionTemplateLiteral(node) ||
          ts.isTemplateExpression(node)) &&
        /promote_jobs/i.test(node.getText()) &&
        /on\s+conflict/i.test(node.getText())
      ) {
        conflicts.push(at(node));
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { inserts, conflicts };
}

describe('no promote path uses ON CONFLICT on the promote_jobs ledger (static)', () => {
  const { inserts, conflicts } = scanLedgerWrites();

  it('finds the ledger inserts of both promote arms, so the check is not vacuous', () => {
    const files = new Set(inserts.map((i) => i.file));
    expect(files).toContain(join('src', 'routes', 'promote.ts'));
    expect(files).toContain(join('src', 'routes', 'promote-connector.ts'));
  });

  it('no ledger insert chains an onConflict call, and no SQL text adds ON CONFLICT', () => {
    expect(conflicts).toEqual([]);
  });

  it('every ledger insert is unshifted to the front of its batch', () => {
    for (const insert of inserts) {
      const text = readFileSync(join(API_ROOT, insert.file), 'utf8').split('\n');
      // The insert sits inside a `stmts.unshift(` call that opens on its line or the one
      // before (Prettier breaks long calls).
      const window = text.slice(Math.max(0, insert.line - 3), insert.line).join('\n');
      expect(window, `${insert.file}:${insert.line}`).toMatch(/stmts\.unshift\(/);
    }
  });
});
