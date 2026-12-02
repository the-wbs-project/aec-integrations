/**
 * `scripts/lib/is-entry-point.mjs` (AECI-2274): the shared "am I the entry point"
 * check. Runs under `node --test` from root `pnpm test:scripts`.
 *
 * The old check compared `import.meta.url` with `process.argv[1]`. Node resolves
 * symlinks in the first and not the second, so a script reached through a symlinked
 * folder did nothing and exited 0. For a lint gate that is a false pass. These tests
 * pin the helper, run a real lint gate through a symlinked path, and keep the old
 * comparison from coming back.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isEntryPoint } from './lib/is-entry-point.mjs';

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(SCRIPTS, '..');

const scratch = mkdtempSync(join(tmpdir(), 'aeci-entry-point-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

/** A real folder plus a symlink to it, both under the scratch folder. */
function realAndLinked(name) {
  const real = join(scratch, `${name}-real`);
  const linked = join(scratch, `${name}-link`);
  mkdirSync(real, { recursive: true });
  symlinkSync(real, linked, 'dir');
  return { real, linked };
}

test('a module is the entry point when started by its own path', () => {
  const { real } = realAndLinked('own');
  const file = join(real, 'main.mjs');
  writeFileSync(file, '');
  assert.equal(isEntryPoint(pathToFileURL(file).href, file), true);
});

test('a module is still the entry point when started through a symlinked folder', () => {
  const { real, linked } = realAndLinked('via-link');
  writeFileSync(join(real, 'main.mjs'), '');
  // Node reports the module URL resolved and argv[1] as typed: one side each.
  const moduleUrl = pathToFileURL(join(real, 'main.mjs')).href;
  assert.equal(isEntryPoint(moduleUrl, join(linked, 'main.mjs')), true);
});

test('a path with a space still matches', () => {
  const { real } = realAndLinked('with space');
  const file = join(real, 'main.mjs');
  writeFileSync(file, '');
  assert.equal(isEntryPoint(pathToFileURL(file).href, file), true);
});

test('another script, a missing path, or no argv[1] is not the entry point', () => {
  const { real } = realAndLinked('other');
  writeFileSync(join(real, 'main.mjs'), '');
  writeFileSync(join(real, 'other.mjs'), '');
  const moduleUrl = pathToFileURL(join(real, 'main.mjs')).href;
  assert.equal(isEntryPoint(moduleUrl, join(real, 'other.mjs')), false);
  assert.equal(isEntryPoint(moduleUrl, join(real, 'gone.mjs')), false);
  assert.equal(isEntryPoint(moduleUrl, undefined), false);
  assert.equal(isEntryPoint(moduleUrl, ''), false);
});

/**
 * Builds a throwaway git repo holding the conflict-marker gate and the helper at their
 * repo paths, plus one tracked file. Returns the real root and a symlink to it.
 */
function gateRepo(name, trackedText) {
  const { real, linked } = realAndLinked(name);
  mkdirSync(join(real, 'scripts', 'lib'), { recursive: true });
  copyFileSync(
    join(SCRIPTS, 'check-conflict-markers.mjs'),
    join(real, 'scripts', 'check-conflict-markers.mjs'),
  );
  copyFileSync(
    join(SCRIPTS, 'lib', 'is-entry-point.mjs'),
    join(real, 'scripts', 'lib', 'is-entry-point.mjs'),
  );
  writeFileSync(join(real, 'page.md'), trackedText);
  execFileSync('git', ['init', '-q'], { cwd: real });
  execFileSync('git', ['add', '-A'], { cwd: real });
  return { real, linked };
}

function runGate(root) {
  return spawnSync(process.execPath, [join(root, 'scripts', 'check-conflict-markers.mjs')], {
    cwd: root,
    encoding: 'utf8',
  });
}

test('a lint gate run through a symlinked path still reports a violation', () => {
  const START = '<'.repeat(7);
  const END = '>'.repeat(7);
  const conflicted = ['# Page', `${START} HEAD`, 'ours', '='.repeat(7), 'theirs', `${END} main`];
  const { linked } = gateRepo('gate-dirty', `${conflicted.join('\n')}\n`);

  const result = runGate(linked);

  assert.equal(result.status, 1, `expected the gate to fail, got:\n${result.stdout}`);
  assert.match(result.stderr, /Git conflict markers in 1 place\(s\)/);
  assert.match(result.stderr, /page\.md:2/);
});

test('a clean tree through a symlinked path runs the gate, not a silent skip', () => {
  const { linked } = gateRepo('gate-clean', '# Page\n\nNo conflict here.\n');

  const result = runGate(linked);

  assert.equal(result.status, 0, result.stderr);
  // The old check printed nothing and exited 0. The gate's own line proves it ran.
  assert.match(result.stdout, /No git conflict markers in \d+ tracked files\./);
});

/** Comparisons that break through a symlink or on a path with a space. */
const RAW_CHECKS = [
  /===\s*process\.argv\[1\]/,
  /process\.argv\[1\]\s*===/,
  /pathToFileURL\(\s*process\.argv\[1\]\s*\)/,
  /file:\/\/\$\{\s*process\.argv\[1\]\s*\}/,
];

/**
 * Vendored skill code is refreshed from upstream and is not ours to edit. The helper and
 * this test name the old forms in prose and patterns.
 */
const EXEMPT = [
  /^\.agents\//,
  /^scripts\/lib\/is-entry-point\.mjs$/,
  /^scripts\/is-entry-point\.test\.mjs$/,
];

test('no tracked script compares import.meta.url with process.argv[1] directly', () => {
  const files = execFileSync(
    'git',
    ['ls-files', '-z', '--', '*.mjs', '*.cjs', '*.js', '*.ts', '*.mts'],
    { cwd: REPO_ROOT, encoding: 'utf8' },
  )
    .split('\0')
    .filter((f) => f && !EXEMPT.some((re) => re.test(f)));

  const offenders = [];
  for (const file of files) {
    let text;
    try {
      text = readFileSync(join(REPO_ROOT, file), 'utf8');
    } catch {
      continue; // listed but deleted in the working tree
    }
    if (!text.includes('process.argv[1]')) continue;
    text.split('\n').forEach((line, i) => {
      if (RAW_CHECKS.some((re) => re.test(line))) offenders.push(`${file}:${i + 1}`);
    });
  }

  assert.deepEqual(
    offenders,
    [],
    'Use isEntryPoint(import.meta.url) from scripts/lib/is-entry-point.mjs instead.',
  );
});
