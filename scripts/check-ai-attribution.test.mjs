/**
 * `scripts/check-ai-attribution.mjs`: the AI-attribution gate in root `pnpm lint`, the
 * PR-text workflow and the push-to-main deploy lane. Runs under `node --test` from root
 * `pnpm test:scripts`. The phrase is built from parts, so this file never holds it
 * literally and never trips the gate.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { PHRASE, findAttribution, isBinary, readCommits } from './check-ai-attribution.mjs';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'check-ai-attribution.mjs');

test('finds the footer as a harness writes it: emoji, Markdown link and all', () => {
  const [a, b, c, d] = PHRASE.split(' ');
  const footer = `🤖 ${a} ${b} [${c} ${d}](https://claude.com/claude-code)`;
  assert.deepEqual(findAttribution(['## Summary', '', 'Text.', '', footer].join('\n')), [5]);
  assert.deepEqual(findAttribution(`🤖 ${PHRASE}`), [1]);
});

test('finds the phrase in any case and reports each line once', () => {
  const text = ['first', PHRASE.toLowerCase(), `${PHRASE} and ${PHRASE.toUpperCase()}`].join('\n');
  assert.deepEqual(findAttribution(text), [2, 3]);
});

test('finds the phrase split across a line break, and with CRLF endings', () => {
  const [a, b, c, d] = PHRASE.split(' ');
  assert.deepEqual(findAttribution(`x\r\n${a} ${b}\r\n${c}  ${d}`), [2]);
});

test('ignores near misses', () => {
  const [a, b, c] = PHRASE.split(' ');
  assert.deepEqual(findAttribution(`${a} ${b} ${c}. Code review follows.`), []);
  assert.deepEqual(findAttribution('Written with Claude Code'), []);
  assert.deepEqual(findAttribution(''), []);
});

test('isBinary spots a NUL byte in the first 8 KB only', () => {
  assert.equal(isBinary(Buffer.from([0x41, 0x00, 0x42])), true);
  assert.equal(isBinary(Buffer.from('plain text')), false);
  const late = Buffer.alloc(9000, 0x41);
  late[8500] = 0;
  assert.equal(isBinary(late), false);
});

test('--env mode fails on a PR body that carries the footer and passes a clean one', () => {
  const run = (body) => {
    try {
      execFileSync('node', [SCRIPT, '--env', 'PR_TITLE', 'PR_BODY'], {
        env: { ...process.env, PR_TITLE: 'AECI-1: title', PR_BODY: body },
        stdio: 'pipe',
      });
      return 0;
    } catch (error) {
      return error.status;
    }
  };
  assert.equal(run('Closes AECI-1\n\nAll good.'), 0);
  assert.equal(run(`Closes AECI-1\n\n🤖 ${PHRASE}`), 1);
});

test('readCommits returns each message in a range, multi-line bodies intact', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ai-attribution-'));
  try {
    const git = (...args) =>
      execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], {
        cwd: dir,
        encoding: 'utf8',
      }).trim();
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'base');
    const base = git('rev-parse', 'HEAD');
    git('commit', '-q', '--allow-empty', '-m', `bad\n\n🤖 ${PHRASE}`);
    git('commit', '-q', '--allow-empty', '-m', 'clean follow-up');
    const commits = readCommits(`${base}..HEAD`, dir);
    assert.equal(commits.length, 2);
    assert.equal(commits[0].message.trim(), 'clean follow-up');
    // The clean tip does not hide the earlier bad commit in the same range.
    assert.deepEqual(
      commits.map((c) => findAttribution(c.message)),
      [[], [3]],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the repo itself is clean', () => {
  execFileSync('node', [SCRIPT], { stdio: 'pipe' });
});
