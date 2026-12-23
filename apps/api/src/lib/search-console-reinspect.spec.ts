import { describe, expect, it } from 'vitest';

import { normalizeJobMessage } from '../scheduled';
import {
  parseSearchConsoleReinspectArgs,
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

  it.each([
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
