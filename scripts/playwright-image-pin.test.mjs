/**
 * AECI-2372: the Playwright container image must match `@playwright/test`.
 *
 * The E2E shards, the accessibility nightly and the legal PDF job run inside
 * `mcr.microsoft.com/playwright:v<version>-<codename>`. The image ships the Chromium
 * build for exactly that Playwright version, at `/ms-playwright`, and no job installs
 * a browser. So a bump of `@playwright/test` without a bump of the image tag breaks
 * every browser launch with "Executable doesn't exist". This file fails the unit lane
 * first.
 *
 * It also keeps the apt route closed. Before AECI-2372 each job ran
 * `playwright install --with-deps` or `install-deps`. Those run apt against the Azure
 * Ubuntu mirror, and a slow mirror took 9 to 13.5 minutes and cancelled E2E shards at
 * their 15-minute limit. The browser cache key used `env.ImageOS`, which is empty on
 * the `ubuntu-26.04` runner.
 *
 * To bump Playwright: change the exact version in apps/web/package.json, run
 * `pnpm install`, and change the image tag in every workflow this file names.
 * Runs under `node --test` from root `pnpm test:scripts`.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WORKFLOWS_DIR = join(ROOT, '.github', 'workflows');

/** Workflows whose jobs launch Playwright Chromium. Each must run in the image. */
const BROWSER_WORKFLOWS = ['deploy.yml', 'a11y-nightly.yml', 'legal-pdf.yml'];

/** Ubuntu 26.04, the release of the `ubuntu-26.04` host runner. */
const IMAGE_CODENAME = 'resolute';

const IMAGE_RE = /mcr\.microsoft\.com\/playwright:([^\s'"]+)/g;

const read = (path) => readFileSync(path, 'utf8');
const workflowFiles = readdirSync(WORKFLOWS_DIR).filter((f) => /\.ya?ml$/.test(f));
const workflow = (name) => read(join(WORKFLOWS_DIR, name));

/** Drop full-line YAML comments, so prose that names an old command does not count. */
const code = (text) =>
  text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .join('\n');

const webPackage = JSON.parse(read(join(ROOT, 'apps', 'web', 'package.json')));
const declared = webPackage.devDependencies['@playwright/test'];

/** The version pnpm resolved for apps/web's `@playwright/test`. */
function lockedVersion() {
  const lock = read(join(ROOT, 'pnpm-lock.yaml'));
  const importer = lock.indexOf('\n  apps/web:\n');
  assert.ok(importer >= 0, 'pnpm-lock.yaml has no apps/web importer');
  const entry = lock
    .slice(importer)
    .match(/\n {6}'@playwright\/test':\n {8}specifier: ([^\n]+)\n {8}version: ([^\n(]+)/);
  assert.ok(entry, "pnpm-lock.yaml has no '@playwright/test' entry under apps/web");
  return { specifier: entry[1].trim(), version: entry[2].trim() };
}

test('apps/web pins @playwright/test to an exact version', () => {
  assert.match(
    declared,
    /^\d+\.\d+\.\d+$/,
    `apps/web/package.json declares @playwright/test as "${declared}". Pin an exact version: the container image tag must match it.`,
  );
});

test('the lockfile resolves @playwright/test to the declared version', () => {
  const { specifier, version } = lockedVersion();
  assert.equal(specifier, declared, 'run `pnpm install` after changing apps/web/package.json');
  assert.equal(version, declared);
});

test('every browser workflow runs in the Playwright image for that version', () => {
  const expected = `v${declared}-${IMAGE_CODENAME}`;
  for (const name of BROWSER_WORKFLOWS) {
    const tags = [...code(workflow(name)).matchAll(IMAGE_RE)].map((m) => m[1]);
    assert.ok(tags.length > 0, `${name} names no mcr.microsoft.com/playwright image`);
    for (const tag of tags) {
      assert.equal(
        tag,
        expected,
        `${name} uses mcr.microsoft.com/playwright:${tag}, but apps/web/package.json pins @playwright/test ${declared}. Change the tag to ${expected}.`,
      );
    }
  }
});

test('no other workflow names a different Playwright image', () => {
  const expected = `v${declared}-${IMAGE_CODENAME}`;
  for (const name of workflowFiles) {
    for (const m of code(workflow(name)).matchAll(IMAGE_RE)) {
      assert.equal(m[1], expected, `${name}: mcr.microsoft.com/playwright:${m[1]}`);
    }
  }
});

test('no workflow installs Playwright browsers or their apt packages', () => {
  for (const name of workflowFiles) {
    const body = code(workflow(name));
    assert.doesNotMatch(
      body,
      /playwright\s+install(-deps)?\b/,
      `${name} runs \`playwright install\`. Run the job in the Playwright image instead (AECI-2372).`,
    );
  }
});

test('no cache key reads env.ImageOS, which is empty on ubuntu-26.04', () => {
  for (const name of workflowFiles) {
    assert.doesNotMatch(code(workflow(name)), /env\.ImageOS/, name);
  }
});
