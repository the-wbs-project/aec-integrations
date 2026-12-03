#!/usr/bin/env node
/**
 * AI-attribution gate. Fails when the AI tool footer appears anywhere we can read it.
 *
 * Why: `AGENTS.md` "Git workflow" bans AI attribution lines. Harnesses keep adding
 * the Claude Code tool footer to PR bodies, and a squash merge copies the
 * PR body into the commit on `main`. A written rule alone did not stop it.
 *
 * Two modes:
 *
 *   node scripts/check-ai-attribution.mjs
 *     Scans every tracked text file. Root `pnpm lint` runs this, so the required
 *     `Lint & typecheck` check fails and the PR cannot merge.
 *
 *   node scripts/check-ai-attribution.mjs --env PR_TITLE PR_BODY
 *     Scans the text in the named environment variables. `ai-attribution-check.yml`
 *     uses it for the PR title and body. Untrusted text reaches the script only through
 *     `env:`, never inside a `run:` block.
 *
 *   node scripts/check-ai-attribution.mjs --commits BASE..HEAD
 *     Scans the message of every commit in a git revision range. `deploy.yml` uses it
 *     on a push to `main` with the range since the last successful push run, so a
 *     clean push cannot carry an earlier bad commit into `deploy-staging`.
 *
 * The match ignores case, accepts any run of whitespace (a footer split across a line
 * break still counts) and accepts the Markdown link form `[Claude Code](…)`. Binary files (a NUL byte in the first 8 KB) are
 * skipped. This file and its test build the phrase from parts, so neither holds it
 * literally and the gate never trips on itself.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './lib/is-entry-point.mjs';

export const PHRASE = ['Generated', 'with', 'Claude', 'Code'].join(' ');

/**
 * Whitespace between words may be any run, line breaks included. "Claude Code" may sit
 * inside a Markdown link, `[Claude Code](https://…)`, which is how harnesses write it.
 */
const PATTERN = /Generated\s+with\s+\[?\s*Claude\s+Code/i;

/**
 * The 1-indexed lines in `text` where the phrase starts. A match that spans a line
 * break reports the line it starts on. Pure, so the test exercises the real rule.
 */
export function findAttribution(text) {
  const normalized = text.replace(/\r\n/g, '\n');
  const global = new RegExp(PATTERN.source, 'gi');
  const lines = [];
  for (const match of normalized.matchAll(global)) {
    const line = normalized.slice(0, match.index).split('\n').length;
    if (!lines.includes(line)) lines.push(line);
  }
  return lines;
}

/** True when the buffer looks binary: a NUL byte in its first 8 KB. */
export function isBinary(buffer) {
  return buffer.subarray(0, 8192).includes(0);
}

function scanFiles() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const hits = [];
  for (const file of files) {
    let buffer;
    try {
      buffer = readFileSync(join(root, file));
    } catch {
      continue; // listed but deleted in the working tree
    }
    if (isBinary(buffer)) continue;
    for (const line of findAttribution(buffer.toString('utf8'))) hits.push(`${file}:${line}`);
  }
  return { hits, scanned: `${files.length} tracked files` };
}

function scanEnv(names) {
  const hits = [];
  for (const name of names) {
    const value = process.env[name] ?? '';
    for (const line of findAttribution(value)) hits.push(`${name} line ${line}`);
  }
  return { hits, scanned: names.join(', ') };
}

/** Every commit message in a git revision range, as `{ sha, message }`. */
export function readCommits(range, cwd) {
  const out = execFileSync('git', ['log', '--format=%H%x00%B%x1e', range], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return out
    .split('\x1e')
    .map((record) => record.replace(/^\n/, ''))
    .filter(Boolean)
    .map((record) => {
      const [sha, message = ''] = record.split('\0');
      return { sha, message };
    });
}

function scanCommits(range) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const commits = readCommits(range, root);
  const hits = [];
  for (const { sha, message } of commits) {
    for (const line of findAttribution(message)) hits.push(`commit ${sha} message line ${line}`);
  }
  return { hits, scanned: `${commits.length} commit message(s) in ${range}` };
}

function main() {
  const args = process.argv.slice(2);
  let result;
  if (args[0] === '--env') {
    const names = args.slice(1);
    if (names.length === 0) {
      console.error('--env needs at least one environment variable name.');
      process.exit(2);
    }
    result = scanEnv(names);
  } else if (args[0] === '--commits') {
    if (args.length !== 2) {
      console.error('--commits needs one git revision range, such as BASE..HEAD.');
      process.exit(2);
    }
    result = scanCommits(args[1]);
  } else if (args.length === 0) {
    result = scanFiles();
  } else {
    console.error('Usage: check-ai-attribution.mjs [--env NAME... | --commits RANGE]');
    process.exit(2);
  }
  if (result.hits.length > 0) {
    console.error(
      `"${PHRASE}" found in ${result.hits.length} place(s). AGENTS.md bans AI attribution. Remove it:`,
    );
    for (const hit of result.hits) console.error(`  ${hit}`);
    process.exit(1);
  }
  console.log(`No AI attribution in ${result.scanned}.`);
}

if (isEntryPoint(import.meta.url)) {
  main();
}
