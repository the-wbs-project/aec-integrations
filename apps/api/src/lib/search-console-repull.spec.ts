import { describe, expect, it, vi } from 'vitest';

import {
  parseSearchConsoleRepullArgs,
  resolveQueueId,
  searchConsoleRepullMessage,
} from './search-console-repull';

describe('parseSearchConsoleRepullArgs', () => {
  it('parses a day range for the reconcile queue, dry run by default', () => {
    expect(
      parseSearchConsoleRepullArgs([
        '--env',
        'staging',
        '--from',
        '2026-09-01',
        '--through',
        '2026-09-07',
      ]),
    ).toEqual({
      ok: true,
      env: 'staging',
      queue: 'aeci-reconcile-staging',
      repull: { days: { from: '2026-09-01', through: '2026-09-07' }, windows: null },
      apply: false,
    });
  });

  it('parses one window, a window range, both kinds together, and --all', () => {
    const one = parseSearchConsoleRepullArgs(['--env=demo', '--window', '2026-11-28']);
    expect(one).toMatchObject({
      ok: true,
      repull: { days: null, windows: { from: '2026-11-28', through: '2026-11-28' } },
    });
    const both = parseSearchConsoleRepullArgs([
      '--env',
      'staging',
      '--from',
      '2026-09-01',
      '--through',
      '2026-09-02',
      '--window-from',
      '2026-08-01',
      '--window-through',
      '2026-09-05',
    ]);
    expect(both).toMatchObject({
      ok: true,
      repull: {
        days: { from: '2026-09-01', through: '2026-09-02' },
        windows: { from: '2026-08-01', through: '2026-09-05' },
      },
    });
    expect(parseSearchConsoleRepullArgs(['--env', 'staging', '--all'])).toMatchObject({
      ok: true,
      repull: { days: { from: null, through: null }, windows: { from: null, through: null } },
    });
  });

  it.each([
    [['--from', '2026-09-01', '--through', '2026-09-02'], 'Set --env'],
    [['--env', 'local', '--all'], 'Set --env'],
    [['--env', 'staging'], 'Name what to re-pull'],
    [['--env', 'staging', '--from', '2026-09-01'], 'Set both ends'],
    [['--env', 'staging', '--from', '2026-9-1', '--through', '2026-09-02'], 'YYYY-MM-DD'],
    [['--env', 'staging', '--from', '2026-02-30', '--through', '2026-03-02'], 'YYYY-MM-DD'],
    [['--env', 'staging', '--from', '2026-09-03', '--through', '2026-09-02'], 'reversed'],
    [['--env', 'staging', '--from', '2026-06-01', '--through', '2026-06-30'], 'before the floor'],
    [['--env', 'staging', '--window', '2026-11-27'], 'is not a window end'],
    [['--env', 'production', '--all', '--apply'], 'without --allow-production'],
  ])('refuses %j', (argv, message) => {
    const r = parseSearchConsoleRepullArgs(argv);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toContain(message);
  });

  it('allows a production apply only with --allow-production, and a production dry run without it', () => {
    expect(
      parseSearchConsoleRepullArgs([
        '--env',
        'production',
        '--all',
        '--apply',
        '--allow-production',
      ]),
    ).toMatchObject({ ok: true, apply: true, queue: 'aeci-reconcile-production' });
    expect(parseSearchConsoleRepullArgs(['--env', 'production', '--all'])).toMatchObject({
      ok: true,
      apply: false,
    });
  });

  it('parses the alert command exactly as the alert prints it', async () => {
    const { searchConsoleRepullCommand } = await import('./search-console-health');
    const cmd = searchConsoleRepullCommand({
      days: { from: '2026-12-02', through: '2026-12-08' },
      windows: { from: '2026-12-05', through: '2026-12-12' },
    });
    const argv = cmd.split(' ').slice(cmd.split(' ').indexOf('--') + 1);
    expect(parseSearchConsoleRepullArgs(argv)).toMatchObject({
      ok: true,
      env: 'production',
      apply: true,
      repull: {
        days: { from: '2026-12-02', through: '2026-12-08' },
        windows: { from: '2026-12-05', through: '2026-12-12' },
      },
    });
  });
});

describe('searchConsoleRepullMessage', () => {
  it('is one manual search_console_pages message carrying the ranges, chunk 1, no cursor', () => {
    const repull = { days: { from: '2026-09-01', through: '2026-09-07' }, windows: null };
    expect(
      searchConsoleRepullMessage(repull, new Date('2026-12-16T10:00:00.000Z'), 'repull-1'),
    ).toEqual({
      job: 'search_console_pages',
      trigger: 'manual',
      enqueuedAt: '2026-12-16T10:00:00.000Z',
      searchConsolePages: {
        runId: 'repull-1',
        chunk: 1,
        daysAfter: null,
        windowsAfter: null,
        repull,
      },
    });
  });
});

describe('resolveQueueId', () => {
  const args = (fetchImpl: unknown) => ({
    fetch: fetchImpl as typeof fetch,
    accountId: 'acct',
    apiToken: 'tok',
    name: 'aeci-reconcile-production',
  });

  it('finds the queue by name', async () => {
    const f = vi.fn(async () =>
      Response.json({
        result: [
          { queue_id: 'a', queue_name: 'aeci-reconcile-staging' },
          { queue_id: 'b', queue_name: 'aeci-reconcile-production' },
        ],
      }),
    );
    expect(await resolveQueueId(args(f))).toEqual({ ok: true, queueId: 'b' });
    expect(f).toHaveBeenCalledWith(
      'https://api.cloudflare.com/client/v4/accounts/acct/queues?per_page=100',
      { headers: { authorization: 'Bearer tok' } },
    );
  });

  it('refuses a --queue-id that is another tier, or that it cannot check', async () => {
    const list = async () =>
      Response.json({
        result: [
          { queue_id: 'prod', queue_name: 'aeci-reconcile-production' },
          { queue_id: 'stag', queue_name: 'aeci-reconcile-staging' },
        ],
      });
    const staging = { ...args(list), name: 'aeci-reconcile-staging' };
    expect(await resolveQueueId({ ...staging, given: 'prod' })).toEqual({
      ok: false,
      error: '--queue-id prod is not aeci-reconcile-staging. Nothing sent.',
    });
    expect(await resolveQueueId({ ...staging, given: 'stag' })).toEqual({
      ok: true,
      queueId: 'stag',
    });
    expect(
      await resolveQueueId({
        ...args(async () => new Response('denied', { status: 403 })),
        given: 'prod',
      }),
    ).toMatchObject({ ok: false });
  });

  it('reports a missing queue, an HTTP error, and a network error without throwing', async () => {
    expect(await resolveQueueId(args(async () => Response.json({ result: [] })))).toMatchObject({
      ok: false,
      error: expect.stringContaining('No queue named'),
    });
    expect(
      await resolveQueueId(args(async () => new Response('denied', { status: 403 }))),
    ).toMatchObject({ ok: false, error: expect.stringContaining('HTTP 403') });
    expect(
      await resolveQueueId(
        args(async () => {
          throw new Error('offline');
        }),
      ),
    ).toEqual({ ok: false, error: 'offline' });
  });
});
