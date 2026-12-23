/**
 * The database client (AECI-2620, ADR 0065 §2.1): one lazy `pg` connection per
 * invocation, closed after the invocation's `waitUntil` work settles, the batch lock,
 * the lone-read retry and the U+0000 strip. Runs over a stub `pg.Client`; the harness
 * specs run the same client against a real Postgres.
 */

import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../env';
import { AppPgClient, getDb, stripNulParams, withDbInvocation } from './client';
import { snapshotOpenDbCalls, withoutQueryLog } from './query-log';

function stub(answer?: (text: string) => Promise<unknown>) {
  const executed: string[] = [];
  const params: unknown[][] = [];
  const client = {
    connect: vi.fn(async () => {}),
    end: vi.fn(async () => {}),
    on: vi.fn(),
    query: vi.fn(async (config: { text: string; values?: unknown[] }) => {
      executed.push(config.text);
      params.push(config.values ?? []);
      if (answer) await answer(config.text);
      return { rows: [], rowCount: 0, command: '', fields: [], oid: 0 };
    }),
  };
  return { client, executed, params, pgClient: client as unknown as pg.Client };
}

const env = {
  ENV: 'staging',
  HYPERDRIVE: { connectionString: 'postgres://u:p@127.0.0.1:1/db' },
} as unknown as Env;

describe('getDb', () => {
  it('throws loudly when the HYPERDRIVE binding is missing', () => {
    expect(() => getDb({ ENV: 'staging' } as unknown as Env)).toThrow(/HYPERDRIVE/);
  });

  it('returns one client per invocation, and a fresh one in the next', async () => {
    const seen: unknown[] = [];
    await withDbInvocation(undefined, async () => {
      seen.push(getDb(env).db.$client, getDb(env).db.$client);
    });
    await withDbInvocation(undefined, async () => {
      seen.push(getDb(env).db.$client);
    });
    expect(seen[0]).toBe(seen[1]);
    expect(seen[2]).not.toBe(seen[0]);
  });

  it('closes the client only after tracked waitUntil work settles', async () => {
    let finish!: () => void;
    const late = new Promise<void>((r) => (finish = r));
    const waits: Promise<unknown>[] = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => waits.push(p),
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;
    let client!: AppPgClient;
    await withDbInvocation(ctx, async (scoped) => {
      client = getDb(env).db.$client;
      scoped!.waitUntil(late);
    });
    const end = vi.spyOn(client, 'end');
    expect(end).not.toHaveBeenCalled();
    finish();
    await Promise.all(waits);
    expect(end).toHaveBeenCalledTimes(1);
  });
});

describe('AppPgClient', () => {
  it('connects lazily, once', async () => {
    const s = stub();
    const open = vi.fn(() => s.pgClient);
    const client = new AppPgClient(open);
    expect(open).not.toHaveBeenCalled();
    await Promise.all([client.query('select 1'), client.query('select 2')]);
    expect(open).toHaveBeenCalledTimes(1);
    expect(s.client.connect).toHaveBeenCalledTimes(1);
  });

  it('holds other statements back while a batch owns the connection', async () => {
    const s = stub();
    const client = new AppPgClient(() => s.pgClient);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const batch = client.exclusive(async () => {
      await client.query('begin');
      await gate;
      await client.query('commit');
    });
    await new Promise((r) => setTimeout(r, 0));
    const outside = client.query('select outside');
    await new Promise((r) => setTimeout(r, 0));
    expect(s.executed).toEqual(['begin']);
    release();
    await Promise.all([batch, outside]);
    expect(s.executed).toEqual(['begin', 'commit', 'select outside']);
  });

  it('refuses a nested batch', async () => {
    const client = new AppPgClient(() => stub().pgClient);
    await expect(client.exclusive(() => client.exclusive(async () => 1))).rejects.toThrow(
      /inside another runBatch/,
    );
  });

  it('retries a lone read once on a transient error, and never a write', async () => {
    let calls = 0;
    const s = stub(async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('Connection terminated unexpectedly'), {});
    });
    const client = new AppPgClient(() => s.pgClient);
    await client.query('select 1');
    expect(s.executed).toEqual(['select 1', 'select 1']);

    calls = 0;
    const w = stub(async () => {
      calls += 1;
      if (calls === 1) throw new Error('Connection terminated unexpectedly');
    });
    const writer = new AppPgClient(() => w.pgClient);
    await expect(writer.query('insert into t values (1)')).rejects.toThrow(/terminated/);
    expect(w.executed).toHaveLength(1);
  });

  it('throws once ended', async () => {
    const client = new AppPgClient(() => stub().pgClient);
    await client.end();
    await expect(client.query('select 1')).rejects.toThrow(/closed/);
  });

  it('strips U+0000 from string parameters before they reach Postgres', async () => {
    const s = stub();
    const client = new AppPgClient(() => s.pgClient);
    await client.query({ text: 'insert into t values ($1, $2)', values: ['a\u0000b', 3] } as never);
    expect(s.params[0]).toEqual(['ab', 3]);
  });
});

describe('withoutQueryLog (AECI-2418)', () => {
  const dbLines = (log: { mock: { calls: unknown[][] } }) =>
    log.mock.calls.filter(([line]) =>
      /DB Query/.test((line as { message?: string } | undefined)?.message ?? ''),
    );

  it('writes no start or finish line, for the statement or the connect it opens', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const client = new AppPgClient(() => stub().pgClient);
    await withoutQueryLog(() => client.query('select 1'));
    expect(dbLines(log)).toEqual([]);
    log.mockRestore();
  });

  it('leaves a statement outside the scope logged, even one running at the same time', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const quiet = new AppPgClient(() => stub().pgClient);
    const loud = new AppPgClient(() => stub().pgClient);
    await Promise.all([withoutQueryLog(() => quiet.query('select 1')), loud.query('select 2')]);
    // The loud client's connect and query, each with a start and a finish line.
    expect(dbLines(log)).toHaveLength(4);
    expect(dbLines(log).every(([line]) => (line as { sql: string }).sql !== 'select 1')).toBe(true);
    log.mockRestore();
  });

  it('still shows in the open-call snapshot while it waits', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const client = new AppPgClient(() => stub(() => gate).pgClient);
    const pending = withoutQueryLog(() => client.query('select 1'));
    await new Promise((r) => setTimeout(r, 0));
    expect(snapshotOpenDbCalls().oldest?.sql).toBe('select 1');
    release();
    await pending;
    expect(snapshotOpenDbCalls().count).toBe(0);
    log.mockRestore();
  });
});

describe('stripNulParams', () => {
  it('removes a raw NUL and a JSON \\u0000 escape, and keeps an escaped backslash', () => {
    expect(stripNulParams(['a\u0000b'])).toEqual(['ab']);
    expect(stripNulParams([JSON.stringify({ x: 'a\u0000b' })])).toEqual(['{"x":"ab"}']);
    expect(stripNulParams([JSON.stringify({ x: 'a\\u0000b' })])).toEqual([
      JSON.stringify({ x: 'a\\u0000b' }),
    ]);
  });

  it('returns the same array when nothing changes', () => {
    const values = ['plain', 1, null];
    expect(stripNulParams(values)).toBe(values);
  });
});
