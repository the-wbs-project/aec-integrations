/**
 * AECI-2618: the write-freeze operator tool (`scripts/write-freeze.ts`). The command runner
 * and the HTTP client are mocks, so no test reaches a Cloudflare account. Covers: the dry
 * run runs nothing, the exact wrangler commands, the production guard, the queue list read
 * from the real `wrangler.jsonc`, and the status report.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { WRITE_FREEZE_KEY } from './write-freeze';
import {
  parseWriteFreezeArgs,
  readTierConfig,
  runWriteFreezeOps,
  shellLine,
  type CommandResult,
  type WranglerArgv,
  type WriteFreezeArgs,
  type WriteFreezeOpsDeps,
  type WriteFreezeTierConfig,
} from './write-freeze-ops';

const WRANGLER = readFileSync(join(__dirname, '..', '..', 'wrangler.jsonc'), 'utf8');
const NOW = new Date('2026-12-21T12:00:00.000Z');

function deps(
  respond: (argv: WranglerArgv) => CommandResult = () => ({ status: 0, stdout: '', stderr: '' }),
  getJson: WriteFreezeOpsDeps['getJson'] = vi.fn(),
) {
  const lines: string[] = [];
  const runWrangler = vi.fn(async (argv: WranglerArgv) => respond(argv));
  return {
    lines,
    runWrangler,
    getJson,
    d: { runWrangler, getJson, log: (l: string) => lines.push(l), now: () => NOW },
  };
}

function args(over: Partial<WriteFreezeArgs>): WriteFreezeArgs {
  return { command: 'status', env: 'staging', execute: false, allowProduction: false, ...over };
}

const SMALL: WriteFreezeTierConfig = {
  accountId: 'acct',
  consumerQueues: ['q-a', 'q-b'],
  deadLetterQueues: ['q-b-dlq'],
  workflows: ['aeci-promote-staging'],
};

describe('readTierConfig (the real wrangler.jsonc)', () => {
  it.each(['staging', 'demo', 'production'] as const)(
    'finds 15 consumer queues, 2 dead-letter queues and the promote Workflow on %s',
    (env) => {
      const config = readTierConfig(WRANGLER, env);
      expect(config.accountId).toBe('004dc1af737b22a8aa83b3550fa9b9d3');
      expect(config.consumerQueues).toHaveLength(15);
      expect(new Set(config.consumerQueues).size).toBe(15);
      for (const q of config.consumerQueues) expect(q.endsWith(`-${env}`), q).toBe(true);
      expect(config.consumerQueues).toContain(`aeci-page-view-ingest-${env}`);
      expect(config.deadLetterQueues).toEqual([
        `aeci-page-view-ingest-dlq-${env}`,
        `aeci-link-check-dlq-${env}`,
      ]);
      expect(config.workflows).toEqual([`aeci-promote-${env}`]);
    },
  );
});

describe('parseWriteFreezeArgs', () => {
  it('defaults to a dry run', () => {
    const parsed = parseWriteFreezeArgs(['pause', '--env', 'demo']);
    expect(parsed).toEqual({
      ok: true,
      args: { command: 'pause', env: 'demo', execute: false, allowProduction: false },
    });
  });

  it.each([
    [[]],
    [['freeze', '--env', 'staging']],
    [['pause']],
    [['pause', '--env', 'local']],
    [['pause', '--env', 'staging', '--force']],
    [['pause', '--env', 'staging', '--reason', 'x']],
    [['flag-on', '--env', 'staging', '--retry-after', '0']],
  ])('refuses %j', (argv) => {
    expect(parseWriteFreezeArgs(argv).ok).toBe(false);
  });

  it('takes a reason and a retry delay for flag-on', () => {
    const parsed = parseWriteFreezeArgs([
      '--',
      'flag-on',
      '--env',
      'production',
      '--reason',
      'PG cutover',
      '--retry-after',
      '600',
      '--execute',
      '--allow-production',
    ]);
    expect(parsed).toEqual({
      ok: true,
      args: {
        command: 'flag-on',
        env: 'production',
        execute: true,
        allowProduction: true,
        reason: 'PG cutover',
        retryAfterSeconds: 600,
      },
    });
  });
});

describe('runWriteFreezeOps, changing commands', () => {
  it('a dry run prints the exact pause commands and runs none', async () => {
    const { d, lines, runWrangler } = deps();
    const config = readTierConfig(WRANGLER, 'production');
    expect(await runWriteFreezeOps(args({ command: 'pause', env: 'production' }), config, d)).toBe(
      0,
    );
    expect(runWrangler).not.toHaveBeenCalled();
    for (const q of config.consumerQueues) {
      expect(lines).toContain(`pnpm exec wrangler queues pause-delivery ${q}`);
    }
  });

  it('pause --execute pauses every consumer queue and never a dead-letter queue', async () => {
    const { d, runWrangler } = deps();
    expect(await runWriteFreezeOps(args({ command: 'pause', execute: true }), SMALL, d)).toBe(0);
    expect(runWrangler.mock.calls.map((c) => c[0])).toEqual([
      ['queues', 'pause-delivery', 'q-a'],
      ['queues', 'pause-delivery', 'q-b'],
    ]);
  });

  it('resume --execute resumes them', async () => {
    const { d, runWrangler } = deps();
    await runWriteFreezeOps(args({ command: 'resume', execute: true }), SMALL, d);
    expect(runWrangler.mock.calls.map((c) => c[0][1])).toEqual([
      'resume-delivery',
      'resume-delivery',
    ]);
  });

  it('reports a failed queue, carries on, and exits 1', async () => {
    const { d, runWrangler, lines } = deps((argv) =>
      argv[2] === 'q-a'
        ? { status: 1, stdout: '', stderr: 'Queue not found' }
        : { status: 0, stdout: '', stderr: '' },
    );
    expect(await runWriteFreezeOps(args({ command: 'pause', execute: true }), SMALL, d)).toBe(1);
    expect(runWrangler).toHaveBeenCalledTimes(2);
    expect(lines.some((l) => l.includes('✗') && l.includes('Queue not found'))).toBe(true);
  });

  it('flag-on puts the key in the tier TAXONOMY_KV with the reason and delay', async () => {
    const { d, runWrangler } = deps();
    await runWriteFreezeOps(
      args({ command: 'flag-on', execute: true, reason: 'drill', retryAfterSeconds: 120 }),
      SMALL,
      d,
    );
    expect(runWrangler).toHaveBeenCalledWith([
      'kv',
      'key',
      'put',
      WRITE_FREEZE_KEY,
      JSON.stringify({ since: NOW.toISOString(), reason: 'drill', retry_after_seconds: 120 }),
      '--binding',
      'TAXONOMY_KV',
      '--env',
      'staging',
      '--remote',
    ]);
  });

  it('flag-off deletes the key', async () => {
    const { d, runWrangler } = deps();
    await runWriteFreezeOps(args({ command: 'flag-off', execute: true }), SMALL, d);
    expect(runWrangler).toHaveBeenCalledWith([
      'kv',
      'key',
      'delete',
      WRITE_FREEZE_KEY,
      '--binding',
      'TAXONOMY_KV',
      '--env',
      'staging',
      '--remote',
    ]);
  });

  it.each(['pause', 'resume', 'flag-on', 'flag-off'] as const)(
    'refuses %s on production without --allow-production',
    async (command) => {
      const { d, runWrangler } = deps();
      const code = await runWriteFreezeOps(
        args({ command, env: 'production', execute: true }),
        SMALL,
        d,
      );
      expect(code).toBe(1);
      expect(runWrangler).not.toHaveBeenCalled();
    },
  );
});

describe('runWriteFreezeOps, status', () => {
  it('a dry run prints the reads and runs none', async () => {
    const getJson = vi.fn();
    const { d, runWrangler, lines } = deps(undefined, getJson);
    expect(await runWriteFreezeOps(args({}), SMALL, d)).toBe(0);
    expect(runWrangler).not.toHaveBeenCalled();
    expect(getJson).not.toHaveBeenCalled();
    expect(lines).toContain(
      shellLine([
        'kv',
        'key',
        'get',
        WRITE_FREEZE_KEY,
        '--text',
        '--binding',
        'TAXONOMY_KV',
        '--env',
        'staging',
        '--remote',
      ]),
    );
    expect(lines).toContain(
      'pnpm exec wrangler workflows instances list aeci-promote-staging --status running --json',
    );
  });

  it('reports the flag, each queue depth and oldest age, and the Workflow instances', async () => {
    const { d, lines } = deps(
      (argv) => {
        if (argv[0] === 'kv') return { status: 0, stdout: '{"reason":"drill"}', stderr: '' };
        if (argv[0] === 'auth')
          return { status: 0, stdout: '{"type":"oauth","token":"tok"}', stderr: '' };
        if (argv[0] === 'workflows') {
          const n = argv[5] === 'running' ? 2 : 0;
          return {
            status: 0,
            stdout: JSON.stringify(Array.from({ length: n }, () => ({}))),
            stderr: '',
          };
        }
        return { status: 1, stdout: '', stderr: 'unexpected' };
      },
      vi.fn(async (url: string, token: string) => {
        expect(token).toBe('tok');
        if (url.endsWith('/queues?per_page=100')) {
          return {
            ok: true,
            status: 200,
            body: {
              result: [
                { queue_name: 'q-a', queue_id: 'id-a' },
                { queue_name: 'q-b', queue_id: 'id-b' },
                { queue_name: 'q-b-dlq', queue_id: 'id-dlq' },
              ],
            },
          };
        }
        const backlog: Record<
          string,
          { backlog_count: number; oldest_message_timestamp_ms: number | null }
        > = {
          'id-a': { backlog_count: 7, oldest_message_timestamp_ms: NOW.getTime() - 30 * 60_000 },
          'id-b': { backlog_count: 0, oldest_message_timestamp_ms: null },
          'id-dlq': {
            backlog_count: 1,
            oldest_message_timestamp_ms: NOW.getTime() - 3 * 86_400_000,
          },
        };
        const id = url.split('/queues/')[1]!.split('/')[0]!;
        return { ok: true, status: 200, body: { result: backlog[id] } };
      }),
    );
    expect(await runWriteFreezeOps(args({ execute: true }), SMALL, d)).toBe(0);
    expect(lines).toContain(`Flag: ${WRITE_FREEZE_KEY} = {"reason":"drill"}. The tier is FROZEN.`);
    expect(lines).toContain('  q-a: 7 · 30 min · API Worker');
    expect(lines).toContain('  q-b: 0 · empty · API Worker');
    expect(lines).toContain(
      '  q-b-dlq: 1 · 3.0 d · dead-letter, none  ⚠ over half the 4-day retention',
    );
    expect(lines).toContain('Backlog on the 2 consumer queues: 7');
    expect(lines).toContain(
      'Workflow aeci-promote-staging: 2 running, 0 queued, 0 paused. Wait for none before the cutover.',
    );
  });

  it('says the tier is not frozen when the key is absent, and fails on an unknown queue', async () => {
    const { d, lines } = deps(
      (argv) => {
        if (argv[0] === 'kv') return { status: 1, stdout: '', stderr: 'Value not found' };
        if (argv[0] === 'auth') return { status: 0, stdout: '{"token":"tok"}', stderr: '' };
        return { status: 0, stdout: '[]', stderr: '' };
      },
      vi.fn(async (url: string) =>
        url.endsWith('per_page=100')
          ? { ok: true, status: 200, body: { result: [{ queue_name: 'q-a', queue_id: 'id-a' }] } }
          : {
              ok: true,
              status: 200,
              body: { result: { backlog_count: 0, oldest_message_timestamp_ms: null } },
            },
      ),
    );
    expect(await runWriteFreezeOps(args({ execute: true }), SMALL, d)).toBe(1);
    expect(lines).toContain(`Flag: ${WRITE_FREEZE_KEY} is absent. The tier is NOT frozen.`);
    expect(lines).toContain('  ✗ q-b: not on the account');
    expect(lines).toContain(
      'Workflow aeci-promote-staging: 0 running, 0 queued, 0 paused. None active.',
    );
  });
});
