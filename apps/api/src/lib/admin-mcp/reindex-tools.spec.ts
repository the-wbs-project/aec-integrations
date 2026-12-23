/**
 * The re-crawl worklist MCP tools (AECI-2585) against the in-memory D1 harness.
 *
 * What these tests hold in place:
 *
 *  1. `reindex_mark_done` and the screen's Done button (`DELETE /api/admin/reindex/:id`)
 *     run the same batch, statement for statement. The order is load-bearing
 *     (`buildClearReindexBatch` in `lib/reindex-worklist.ts`).
 *  2. A row that is already gone answers `already_cleared` and writes nothing.
 *  3. The audit row names the admin, carries source `admin-mcp`, and keeps the note.
 *  4. Only an active admin's token reaches a tool, and a write spends the `write` budget.
 *  5. The reads return the screen's order, the status figures, and the quota stop.
 */

import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { auditLog, gscRecrawlQueue, jobRuns, profiles, recrawlSubmissions } from '../../db/schema';
import type { Env } from '../../env';
import { errorHandler } from '../../errors';
import { createClearReindexRowHandler } from '../../routes/admin-reindex';
import { makeTestDb, type TestDb } from '../../test/d1';
import { fakeExecutionContext, TEST_ENV } from '../../test/helpers';
import type { AuthzVariables } from '../authz';
import { REINDEX_CLEARED_ACTION, REINDEX_QUOTA_STOPPED_ACTION } from '../reindex-worklist';
import { createAdminMcpHandler } from './server';

vi.mock('../../posthog', () => ({
  logToPosthog: vi.fn(),
  logBatchToPosthog: vi.fn(),
  submitCount: vi.fn(),
  submitDistribution: vi.fn(),
  submitGauge: vi.fn(),
}));

const ADMIN_ID = '44444444-4444-4444-8444-444444444444';
const READER_ID = '55555555-5555-4555-8555-555555555555';
const BASE = 'https://www.aecintegrations.com';

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(profiles).values([
    { id: ADMIN_ID, role: 'admin' },
    { id: READER_ID, role: 'reviewer' },
  ]);
});
afterEach(() => {
  vi.restoreAllMocks();
  t.dispose();
});

interface SeedRow {
  url: string;
  priority: number;
  queuedAt: string;
  reason?: string;
  inspectReason?: string | null;
  lastCrawlAt?: string | null;
  coverageState?: string | null;
}

async function seed(rows: readonly SeedRow[]): Promise<number[]> {
  const out = await t.db
    .insert(gscRecrawlQueue)
    .values(rows.map((r) => ({ source: 'promote', reason: 'product_updated', ...r })))
    .returning({ id: gscRecrawlQueue.id });
  return out.map((r) => r.id);
}

function ctxFor(userId: string | null): ExecutionContext {
  const ctx = fakeExecutionContext();
  (ctx as unknown as { props: unknown }).props = userId ? { userId } : {};
  return ctx;
}

let rpcId = 0;
function rpc(method: string, params: unknown = {}): Request {
  return new Request(`${BASE}/api/mcp/admin`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
  });
}

type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

async function callTool(
  name: string,
  args: Record<string, unknown> = {},
  opts: { userId?: string | null; env?: Env } = {},
): Promise<Response> {
  const handler = createAdminMcpHandler(t.factory);
  return handler.fetch(
    rpc('tools/call', { name, arguments: args }),
    opts.env ?? TEST_ENV,
    ctxFor(opts.userId === undefined ? ADMIN_ID : opts.userId),
  );
}

async function tool<T = Record<string, unknown>>(
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const res = await callTool(name, args);
  expect(res.status).toBe(200);
  const { result } = (await res.json()) as { result: ToolResult };
  expect(result.isError ?? false).toBe(false);
  return result.structuredContent as T;
}

/** The screen's Done button, mounted bare with the admin as the session. */
function doneButton(id: number, outcome: string) {
  const a = new Hono<{ Bindings: Env; Variables: AuthzVariables }>();
  a.onError(errorHandler());
  a.use('*', async (c, next) => {
    c.set('auth', {
      userId: ADMIN_ID,
      email: undefined,
      role: 'admin',
      vendorId: null,
      entitlementTier: 'unclaimed',
      entitlement: null,
    });
    await next();
  });
  a.delete('/api/admin/reindex/:id', createClearReindexRowHandler(t.factory));
  return a.request(
    `/api/admin/reindex/${id}?outcome=${outcome}`,
    { method: 'DELETE' },
    TEST_ENV,
    fakeExecutionContext(),
  );
}

const auditRows = () => t.db.select().from(auditLog);

// ─── 1. One batch for both callers ────────────────────────────────────────────

describe('reindex_mark_done and the Done button', () => {
  /** The SQL of every statement in every batch transaction, in order. */
  function captureBatches() {
    const seen: string[][] = [];
    let open: string[] | null = null;
    t.onStatement((text) => {
      if (/^BEGIN/.test(text)) open = [];
      else if (text === 'COMMIT' || text === 'ROLLBACK') {
        if (open) seen.push(open);
        open = null;
      } else open?.push(text);
    });
    return seen;
  }

  for (const outcome of ['requested', 'not_requested'] as const) {
    it(`run the same statements in the same order (${outcome})`, async () => {
      const [a, b] = await seed([
        { url: `${BASE}/products/a`, priority: 1, queuedAt: '2026-12-01T00:00:00.000Z' },
        { url: `${BASE}/products/b`, priority: 1, queuedAt: '2026-12-02T00:00:00.000Z' },
      ]);

      const seen = captureBatches();
      expect((await doneButton(a!, outcome)).status).toBe(204);
      await tool('reindex_mark_done', { id: b, outcome });

      const writes = seen.filter((stmts) => stmts.some((sql) => sql.startsWith('delete')));
      expect(writes).toHaveLength(2);
      expect(writes[1]).toEqual(writes[0]);
      expect(writes[0]!.length).toBe(outcome === 'requested' ? 5 : 3);
    });
  }
});

// ─── 2 and 3. The tool's write ────────────────────────────────────────────────

describe('reindex_mark_done', () => {
  it('clears a requested row, logs the request, audits the note, and returns the next row', async () => {
    const [first, second] = await seed([
      { url: `${BASE}/products/a`, priority: 1, queuedAt: '2026-12-01T00:00:00.000Z' },
      { url: `${BASE}/products/b`, priority: 2, queuedAt: '2026-11-01T00:00:00.000Z' },
    ]);

    const result = await tool<{
      status: string;
      url: string;
      next: { id: number; url: string } | null;
    }>('reindex_mark_done', { id: first, outcome: 'requested', note: '  GSC accepted  ' });

    expect(result.status).toBe('cleared');
    expect(result.url).toBe(`${BASE}/products/a`);
    expect(result.next?.id).toBe(second);

    const queue = await t.db.select().from(gscRecrawlQueue);
    expect(queue.map((r) => r.id)).toEqual([second]);

    const subs = await t.db.select().from(recrawlSubmissions);
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({
      url: `${BASE}/products/a`,
      channel: 'gsc_manual',
      outcome: 'requested',
    });

    const audits = await auditRows();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      actorId: ADMIN_ID,
      actorType: 'admin',
      action: REINDEX_CLEARED_ACTION,
      entityType: 'gsc_recrawl_queue',
      entityId: String(first),
    });
    expect(audits[0]!.metadata).toMatchObject({
      source: 'admin-mcp',
      outcome: 'requested',
      note: 'GSC accepted',
      batchId: subs[0]!.batchId,
    });
  });

  it('answers already_cleared for a row that is gone, and writes nothing', async () => {
    const [only] = await seed([
      { url: `${BASE}/products/a`, priority: 1, queuedAt: '2026-12-01T00:00:00.000Z' },
    ]);
    await t.db.delete(gscRecrawlQueue);

    const result = await tool<{ status: string; url: string | null; next: unknown }>(
      'reindex_mark_done',
      { id: only, outcome: 'requested' },
    );
    expect(result).toMatchObject({ status: 'already_cleared', url: null, next: null });
    expect(await auditRows()).toHaveLength(0);
    expect(await t.db.select().from(recrawlSubmissions)).toHaveLength(0);
  });

  it('refuses a bad outcome as a validation error', async () => {
    const res = await callTool('reindex_mark_done', { id: 1, outcome: 'indexed' });
    const { result } = (await res.json()) as { result: ToolResult; error?: unknown };
    expect(result?.isError ?? true).toBe(true);
    expect(await auditRows()).toHaveLength(0);
  });

  it('spends the write budget first, and a refusal writes nothing', async () => {
    const [only] = await seed([
      { url: `${BASE}/products/a`, priority: 1, queuedAt: '2026-12-01T00:00:00.000Z' },
    ]);
    const limit = vi.fn(async () => ({ success: false }));
    const env = { ...TEST_ENV, WRITE_RATE_LIMIT: { limit } } as unknown as Env;

    const res = await callTool('reindex_mark_done', { id: only, outcome: 'requested' }, { env });
    const { result } = (await res.json()) as { result: ToolResult };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ code: 'RATE_LIMITED' });
    expect(limit).toHaveBeenCalledWith({ key: expect.stringContaining(ADMIN_ID) });
    expect(await t.db.select().from(gscRecrawlQueue)).toHaveLength(1);
    expect(await auditRows()).toHaveLength(0);
  });
});

// ─── 4. Who may call ──────────────────────────────────────────────────────────

describe('the token guard on the reindex tools', () => {
  it('answers 401 with no caller on the token', async () => {
    expect((await callTool('reindex_status', {}, { userId: null })).status).toBe(401);
  });

  it('answers 403 to a caller who is not an admin', async () => {
    expect((await callTool('reindex_status', {}, { userId: READER_ID })).status).toBe(403);
    expect(
      (
        await callTool(
          'reindex_mark_done',
          { id: 1, outcome: 'requested' },
          {
            userId: READER_ID,
          },
        )
      ).status,
    ).toBe(403);
  });

  it('answers an admin', async () => {
    expect((await callTool('reindex_status')).status).toBe(200);
  });
});

// ─── 5. The reads ─────────────────────────────────────────────────────────────

describe('reindex_next', () => {
  it('returns the screen order, with coverage state, limited and filtered', async () => {
    const ids = await seed([
      { url: `${BASE}/p/late-tier`, priority: 3, queuedAt: '2026-01-01T00:00:00.000Z' },
      { url: `${BASE}/p/new`, priority: 1, queuedAt: '2026-12-03T00:00:00.000Z' },
      {
        url: `${BASE}/p/inspected`,
        priority: 1,
        queuedAt: '2026-12-05T00:00:00.000Z',
        inspectReason: 'crawl_predates_change',
        lastCrawlAt: '2026-11-01T00:00:00Z',
        coverageState: 'Submitted and indexed',
      },
    ]);

    const one = await tool<{ rows: { id: number; coverage_state: string | null }[] }>(
      'reindex_next',
    );
    expect(one.rows.map((r) => r.id)).toEqual([ids[2]]);
    expect(one.rows[0]!.coverage_state).toBe('Submitted and indexed');

    const all = await tool<{ rows: { id: number }[] }>('reindex_next', { limit: 20 });
    expect(all.rows.map((r) => r.id)).toEqual([ids[2], ids[1], ids[0]]);

    const tier3 = await tool<{ rows: { id: number }[] }>('reindex_next', {
      limit: 5,
      priority: 3,
    });
    expect(tier3.rows.map((r) => r.id)).toEqual([ids[0]]);
  });

  it('refuses a limit over 20', async () => {
    const res = await callTool('reindex_next', { limit: 21 });
    const body = (await res.json()) as { result?: ToolResult; error?: unknown };
    expect(body.result?.isError ?? Boolean(body.error)).toBe(true);
  });
});

describe('reindex_record_quota_stop and reindex_status', () => {
  it('records the stop as an audit row and reads it back with the other figures', async () => {
    await seed([
      { url: `${BASE}/p/a`, priority: 1, queuedAt: '2026-12-01T00:00:00.000Z' },
      { url: `${BASE}/p/b`, priority: 1, queuedAt: '2026-12-02T00:00:00.000Z' },
      { url: `${BASE}/p/c`, priority: 2, queuedAt: '2026-12-03T00:00:00.000Z' },
    ]);
    const now = Date.now();
    const iso = (msAgo: number) => new Date(now - msAgo).toISOString();
    await t.db.insert(jobRuns).values([
      {
        job: 'gsc-inspect',
        startedAt: iso(3_600_000),
        finishedAt: iso(3_500_000),
        outcome: 'ok',
        detail: {
          job: 'gsc-inspect',
          runId: 'r2',
          inspected: 100,
          closed: 40,
          tagged: 60,
          errors: 0,
        },
      },
      {
        job: 'gsc-inspect',
        startedAt: iso(3_400_000),
        finishedAt: iso(3_300_000),
        outcome: 'ok',
        detail: {
          job: 'gsc-inspect',
          runId: 'r2',
          inspected: 50,
          closed: 10,
          tagged: 39,
          errors: 1,
          halted: 'quota',
        },
      },
      {
        job: 'gsc-inspect',
        startedAt: iso(90_000_000),
        finishedAt: iso(89_000_000),
        outcome: 'ok',
        detail: { job: 'gsc-inspect', runId: 'r1', inspected: 9, closed: 9, tagged: 0, errors: 0 },
      },
    ]);
    await t.db.insert(recrawlSubmissions).values([
      {
        url: `${BASE}/p/x`,
        channel: 'gsc_manual',
        outcome: 'requested',
        submittedAt: iso(7_200_000),
        batchId: 'b1',
      },
      {
        url: `${BASE}/p/y`,
        channel: 'gsc_manual',
        outcome: 'requested',
        submittedAt: iso(600_000),
        batchId: 'b2',
      },
      {
        url: `${BASE}/p/old`,
        channel: 'gsc_manual',
        outcome: 'requested',
        submittedAt: iso(90_000_000),
        batchId: 'b3',
      },
      {
        url: `${BASE}/p/bing`,
        channel: 'indexnow',
        outcome: 'accepted',
        submittedAt: iso(600_000),
        batchId: 'b4',
      },
    ]);

    const stop = await tool<{ recorded: boolean; audit_log_id: string }>(
      'reindex_record_quota_stop',
      {
        url: `${BASE}/p/a`,
        at: '2026-12-19T08:00:00Z',
        accepted_this_run: 12,
        note: 'Quota exceeded',
      },
    );
    expect(stop.recorded).toBe(true);
    const audits = await auditRows();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      id: stop.audit_log_id,
      actorId: ADMIN_ID,
      actorType: 'admin',
      action: REINDEX_QUOTA_STOPPED_ACTION,
    });
    expect(audits[0]!.metadata).toMatchObject({
      source: 'admin-mcp',
      url: `${BASE}/p/a`,
      at: '2026-12-19T08:00:00.000Z',
      accepted_this_run: 12,
      note: 'Quota exceeded',
    });
    // A quota stop leaves the row queued.
    expect(await t.db.select().from(gscRecrawlQueue)).toHaveLength(3);

    const status = await tool<{
      queue: { total: number; by_priority: { priority: number; count: number }[] };
      last_inspect_run: Record<string, unknown> | null;
      manual_requests_24h: { count: number; oldest_at: string | null };
      last_quota_stop: Record<string, unknown> | null;
    }>('reindex_status');

    expect(status.queue).toEqual({
      total: 3,
      by_priority: [
        { priority: 1, count: 2 },
        { priority: 2, count: 1 },
      ],
    });
    expect(status.last_inspect_run).toMatchObject({
      run_id: 'r2',
      chunks: 2,
      inspected: 150,
      cleared: 50,
      tagged: 99,
      errors: 1,
      halted: 'quota',
      started_at: iso(3_600_000),
      finished_at: iso(3_300_000),
      duration_ms: 300_000,
    });
    expect(status.manual_requests_24h).toEqual({ count: 2, oldest_at: iso(7_200_000) });
    expect(status.last_quota_stop).toMatchObject({
      url: `${BASE}/p/a`,
      at: '2026-12-19T08:00:00.000Z',
      accepted_this_run: 12,
      note: 'Quota exceeded',
    });
  });

  it('reports nothing run and nothing stopped on an empty store', async () => {
    const status = await tool<Record<string, unknown>>('reindex_status');
    expect(status).toMatchObject({
      queue: { total: 0, by_priority: [] },
      last_inspect_run: null,
      manual_requests_24h: { count: 0, oldest_at: null },
      last_quota_stop: null,
    });
  });
});

describe('reindex_submissions', () => {
  it('returns the history with the route filters', async () => {
    await t.db.insert(recrawlSubmissions).values([
      {
        url: `${BASE}/p/x`,
        channel: 'gsc_manual',
        outcome: 'requested',
        submittedAt: '2026-12-18T10:00:00.000Z',
        batchId: 'b5',
      },
      {
        url: `${BASE}/p/y`,
        channel: 'indexnow',
        outcome: 'accepted',
        submittedAt: '2026-12-18T11:00:00.000Z',
        batchId: 'b6',
      },
    ]);

    const all = await tool<{ data: { url: string }[]; total: number }>('reindex_submissions');
    expect(all.total).toBe(2);

    const manual = await tool<{ data: { url: string; channel: string }[]; total: number }>(
      'reindex_submissions',
      { channel: 'gsc_manual', from: '2026-12-18', to: '2026-12-18' },
    );
    expect(manual.total).toBe(1);
    expect(manual.data[0]).toMatchObject({ url: `${BASE}/p/x`, channel: 'gsc_manual' });
  });

  it('refuses from after to, as the route does', async () => {
    const res = await callTool('reindex_submissions', { from: '2026-12-19', to: '2026-12-18' });
    const { result } = (await res.json()) as { result: ToolResult };
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ code: 'VALIDATION_FAILED' });
  });
});
