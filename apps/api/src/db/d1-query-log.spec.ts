import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { snapshotOpenD1Calls, withD1QueryLog } from './d1-query-log';

function nativeStatement(result: unknown) {
  const statement = {
    bind: vi.fn(() => statement),
    first: vi.fn(() => Promise.resolve(result)),
    run: vi.fn(() => Promise.resolve(result)),
    all: vi.fn(() => Promise.resolve(result)),
    raw: vi.fn(() => Promise.resolve(result)),
  };
  return statement;
}

function sessionFor(statement: ReturnType<typeof nativeStatement>, batchResult: unknown = []) {
  return {
    prepare: vi.fn(() => statement),
    batch: vi.fn(() => Promise.resolve(batchResult)),
    getBookmark: vi.fn(() => null),
  } as unknown as D1DatabaseSession;
}

describe('withD1QueryLog', () => {
  let log: MockInstance<typeof console.log>;

  const messages = () => log.mock.calls.map((c) => (c[0] as { message: string }).message);
  const finishLine = () =>
    log.mock.calls.map((c) => c[0] as Record<string, unknown>).find((l) => 'outcome' in l);

  beforeEach(() => {
    log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('logs a start and a finish line, with the D1 meta, and returns the result', async () => {
    const result = {
      results: [],
      meta: { duration: 1.5, served_by_region: 'ENAM', served_by_primary: false },
    };
    const statement = nativeStatement(result);
    const session = withD1QueryLog(sessionFor(statement));

    await expect(session.prepare('select 1').bind('a').all()).resolves.toBe(result);

    expect(statement.bind).toHaveBeenCalledWith('a');
    expect(messages()[0]).toMatch(/^Starting D1 Query - \d{4}-/);
    expect(messages()[1]).toMatch(/^Finished D1 Query \d{4}-/);
    expect(finishLine()).toMatchObject({
      op: 'all',
      sql: 'select 1',
      outcome: 'ok',
      sql_duration_ms: 1.5,
      served_by_region: 'ENAM',
      served_by_primary: false,
    });
  });

  it('never logs bound values', async () => {
    const session = withD1QueryLog(sessionFor(nativeStatement(null)));

    await session.prepare('select ?').bind('secret-value').first();

    expect(JSON.stringify(log.mock.calls)).not.toContain('secret-value');
  });

  it('passes the native statements to batch, not the wrappers', async () => {
    const statement = nativeStatement(null);
    const raw = sessionFor(statement, [{ meta: { duration: 2 } }]);
    const session = withD1QueryLog(raw);

    await session.batch([session.prepare('insert a'), session.prepare('insert b')]);

    expect(raw.batch).toHaveBeenCalledWith([statement, statement]);
    expect(log.mock.calls[0]?.[0]).toMatchObject({ op: 'batch', sql: 'insert a', batch_size: 2 });
    expect(finishLine()).toMatchObject({ outcome: 'ok', sql_duration_ms: 2 });
  });

  it('logs the failure and rethrows it', async () => {
    const statement = nativeStatement(null);
    statement.run.mockRejectedValue(new Error('D1_ERROR'));
    const session = withD1QueryLog(sessionFor(statement));

    await expect(session.prepare('insert a').run()).rejects.toThrow('D1_ERROR');

    expect(finishLine()).toMatchObject({ outcome: 'error' });
    expect(snapshotOpenD1Calls().count).toBe(0);
  });

  it('reports a call still open, then forgets it once it is stale', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const statement = nativeStatement(null);
    statement.all.mockReturnValue(new Promise(() => undefined));
    const session = withD1QueryLog(sessionFor(statement));

    void session.prepare('select hung').all();

    expect(snapshotOpenD1Calls(1_009_000)).toEqual({
      count: 1,
      oldest: { op: 'all', sql: 'select hung', waitingMs: 9_000 },
    });
    expect(snapshotOpenD1Calls(1_000_000 + 5 * 60_000 + 1)).toEqual({ count: 0, oldest: null });
  });

  describe('retry on a transient D1 error (AECI-2472)', () => {
    const overloaded = () =>
      new Error('D1_ERROR: D1 DB is overloaded. Requests queued for too long.');

    beforeEach(() => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      vi.useFakeTimers();
    });

    it('retries a read-only batch once and returns the second result', async () => {
      const statement = nativeStatement(null);
      const raw = sessionFor(statement);
      const second = [{ results: [] }] as unknown as D1Result[];
      vi.mocked(raw.batch).mockRejectedValueOnce(overloaded()).mockResolvedValueOnce(second);
      const session = withD1QueryLog(raw);

      const pending = session.batch([session.prepare('select a'), session.prepare('SELECT b')]);
      await vi.runAllTimersAsync();

      await expect(pending).resolves.toBe(second);
      expect(raw.batch).toHaveBeenCalledTimes(2);
      expect(console.warn).toHaveBeenCalledWith(
        expect.objectContaining({ op: 'batch', sql: 'select a' }),
      );
    });

    it('retries a read-only statement found one link down the cause chain', async () => {
      const statement = nativeStatement({ results: [] });
      statement.all.mockRejectedValueOnce(
        new Error('D1_ERROR', { cause: new Error('Network connection lost.') }),
      );
      const session = withD1QueryLog(sessionFor(statement));

      const pending = session.prepare('select 1').all();
      await vi.runAllTimersAsync();

      await expect(pending).resolves.toEqual({ results: [] });
      expect(statement.all).toHaveBeenCalledTimes(2);
    });

    it('never retries a batch that holds a write', async () => {
      const raw = sessionFor(nativeStatement(null));
      vi.mocked(raw.batch).mockRejectedValue(overloaded());
      const session = withD1QueryLog(raw);

      await expect(
        session.batch([session.prepare('select a'), session.prepare('insert into b')]),
      ).rejects.toThrow('overloaded');
      expect(raw.batch).toHaveBeenCalledTimes(1);
    });

    it('never retries run()', async () => {
      const statement = nativeStatement(null);
      statement.run.mockRejectedValue(overloaded());
      const session = withD1QueryLog(sessionFor(statement));

      await expect(session.prepare('select 1').run()).rejects.toThrow('overloaded');
      expect(statement.run).toHaveBeenCalledTimes(1);
    });

    it('never retries an error that is not transient', async () => {
      const statement = nativeStatement(null);
      statement.all.mockRejectedValue(new Error('D1_ERROR: no such table: products'));
      const session = withD1QueryLog(sessionFor(statement));

      await expect(session.prepare('select 1').all()).rejects.toThrow('no such table');
      expect(statement.all).toHaveBeenCalledTimes(1);
    });

    it('rethrows when the retry fails too', async () => {
      const statement = nativeStatement(null);
      statement.first
        .mockRejectedValueOnce(overloaded())
        .mockRejectedValueOnce(new Error('D1_ERROR: internal error; reference = x'));
      const session = withD1QueryLog(sessionFor(statement));

      const pending = session.prepare('select 1').first();
      const settled = expect(pending).rejects.toThrow('internal error');
      await vi.runAllTimersAsync();

      await settled;
      expect(statement.first).toHaveBeenCalledTimes(2);
      expect(snapshotOpenD1Calls().count).toBe(0);
    });
  });
});
