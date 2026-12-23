import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

import { normalizeJobMessage } from '../scheduled';
import {
  describeInspectionBudget,
  INSPECTION_D1_IDS,
  parseSearchConsoleReinspectArgs,
  readRemoteInspectionUsage,
  searchConsoleReinspectMessage,
} from './search-console-reinspect';
import { searchConsoleReinspectCommand } from './search-console-urls-health';

const WWW = 'https://www.aecintegrations.com';
const parse = (...argv: string[]) => parseSearchConsoleReinspectArgs(argv);

describe('parseSearchConsoleReinspectArgs', () => {
  it('takes paths and www URLs, once each, dry run by default', () => {
    expect(
      parse('--env', 'staging', '--urls', `/products/a, ${WWW}/vendors/b,/products/a`),
    ).toEqual({
      ok: true,
      env: 'staging',
      queue: 'aeci-reconcile-staging',
      target: { kind: 'urls' },
      urls: [`${WWW}/products/a`, `${WWW}/vendors/b`],
      apply: false,
    });
  });

  it('takes a vendor, everything, or the sweep', () => {
    expect(parse('--env=demo', '--vendor=acme')).toMatchObject({
      target: { kind: 'vendor', slug: 'acme' },
    });
    expect(parse('--env', 'demo', '--all')).toMatchObject({ target: { kind: 'all' } });
    expect(parse('--env', 'demo', '--sweep')).toMatchObject({ target: { kind: 'sweep' } });
  });

  it('takes a cut-off for a vendor or everything, as a day or a time', () => {
    expect(parse('--env', 'demo', '--all', '--older-than', '2026-12-20')).toMatchObject({
      target: { kind: 'all', olderThan: '2026-12-20T00:00:00.000Z' },
    });
    expect(
      parse('--env', 'demo', '--vendor', 'a', '--older-than=2026-12-20T22:00:00+02:00'),
    ).toMatchObject({ target: { slug: 'a', olderThan: '2026-12-20T20:00:00.000Z' } });
  });

  it.each([
    [
      'a cut-off with the sweep',
      ['--env', 'demo', '--sweep', '--older-than', '2026-12-20'],
      '--all',
    ],
    ['a cut-off with no value', ['--env', 'demo', '--all', '--older-than'], '(unset)'],
    [
      'a cut-off with no zone',
      ['--env', 'demo', '--all', '--older-than', '2026-12-20T10:00'],
      'zone',
    ],
    ['a future cut-off', ['--env', 'demo', '--all', '--older-than', '2199-01-01'], 'past'],
    ['no environment', ['--all'], '--env'],
    ['no form', ['--env', 'demo'], 'exactly one'],
    ['two forms', ['--env', 'demo', '--all', '--vendor', 'a'], 'exactly one'],
    ['an empty list', ['--env', 'demo', '--urls'], 'comma-separated'],
    ['another host', ['--env', 'demo', '--urls', 'https://evil.test/a'], 'evil.test'],
    ['a protocol-relative host', ['--env', 'demo', '--urls', '//evil.test/a'], ''],
    ['a vendor with no slug', ['--env', 'demo', '--vendor', '--apply'], 'slug'],
    [
      'more than one budget',
      ['--env', 'demo', '--urls', Array.from({ length: 301 }, (_, i) => `/p/${i}`).join(',')],
      'at most 300',
    ],
    ['production without the flag', ['--env', 'production', '--all', '--apply'], 'PRODUCTION'],
  ])('refuses %s', (name, argv, message) => {
    const got = parse(...argv);
    if (name === 'a protocol-relative host') {
      // It becomes a path on our own host, never another site.
      expect(got).toMatchObject({ ok: true, urls: [`${WWW}//evil.test/a`] });
      return;
    }
    expect(got.ok).toBe(false);
    expect((got as { error: string }).error).toContain(message);
  });

  it('accepts every command the alerts print', () => {
    for (const cmd of [
      searchConsoleReinspectCommand({ urls: [`${WWW}/products/a`] }),
      searchConsoleReinspectCommand({ vendor: 'acme' }),
      searchConsoleReinspectCommand({ all: true }),
      searchConsoleReinspectCommand({ sweep: true }),
      searchConsoleReinspectCommand({ all: true, olderThan: '2026-12-20T22:00:00.000Z' }),
    ]) {
      expect(parse(...cmd.split(' -- ')[1]!.split(' '))).toMatchObject({
        ok: true,
        env: 'production',
        apply: true,
      });
    }
  });
});

describe('searchConsoleReinspectMessage', () => {
  it('is one manual message the consumer keeps whole', () => {
    const message = searchConsoleReinspectMessage(
      { target: { kind: 'urls' }, urls: [`${WWW}/products/a`] },
      new Date('2026-12-23T10:00:00.000Z'),
      'reinspect-1',
    );
    expect(message).toEqual({
      job: 'search_console_urls',
      trigger: 'manual',
      enqueuedAt: '2026-12-23T10:00:00.000Z',
      searchConsoleUrls: {
        runId: 'reinspect-1',
        chunk: 0,
        startedAt: '2026-12-23T10:00:00.000Z',
        target: { kind: 'urls' },
        urls: [`${WWW}/products/a`],
      },
    });
    expect(normalizeJobMessage(message, 'x')).toEqual(message);
  });
});

describe('the budget the script prints', () => {
  const NOW = new Date('2026-12-20T23:00:00.000Z');
  const swept = [{ hour: '2026-12-20T22', lane: 'sweep' as const, requests: 270 }];

  it('says what the run can send, or when', () => {
    expect(describeInspectionBudget(swept, { kind: 'urls' })).toBe(
      '270 of 300 requests used in 20 hours. This run can send 30 now.',
    );
    expect(describeInspectionBudget(swept, { kind: 'sweep' })).toContain(
      'can send none before 2026-12-21T19:00:00.000Z.',
    );
  });

  it('reads the tier’s own ledger, and never throws', async () => {
    const f = vi.fn(async (_url: string, _init?: RequestInit) =>
      Response.json({ result: [{ results: swept }] }),
    );
    const read = (fetchImpl: unknown) =>
      readRemoteInspectionUsage({
        fetch: fetchImpl as typeof fetch,
        accountId: 'acct',
        apiToken: 'tok',
        env: 'staging',
        now: NOW,
      });
    expect(await read(f)).toEqual({ ok: true, rows: swept });
    expect(f.mock.calls[0]![0]).toContain(`/d1/database/${INSPECTION_D1_IDS.staging}/query`);
    expect(await read(async () => new Response('denied', { status: 403 }))).toMatchObject({
      ok: false,
      error: expect.stringContaining('HTTP 403'),
    });
    expect(await read(async () => Response.json({ result: [] }))).toMatchObject({ ok: false });
  });

  it('names the databases wrangler.jsonc binds, tier by tier', () => {
    const config = readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8');
    for (const [env, id] of Object.entries(INSPECTION_D1_IDS)) {
      expect(config).toMatch(
        new RegExp(`"database_name": "aeci-app-${env}",\\s*"database_id": "${id}"`),
      );
    }
  });
});
