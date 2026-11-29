#!/usr/bin/env node
/**
 * AECI-2272: build the served `/third-party-notices.txt`.
 *
 * The site links one notices file in the footer. Its first part is hand-written
 * (`public/third-party-notices.txt`: the Lucide and Feather icon licenses and the
 * two fonts). Its second part is the license list the Angular production build
 * writes to `dist/3rdpartylicenses.txt`. Angular writes that file beside
 * `dist/browser`, and the Worker serves only `dist/browser` (the `assets` block in
 * `apps/web/wrangler.jsonc`), so on its own it never ships. esbuild also strips
 * license comments from the built scripts. This script joins the two parts and
 * writes the result over the copy of the hand-written file in `dist/browser`.
 *
 * It runs after `ng build` in the `build` and `build:stats` scripts of
 * `apps/web/package.json`. Every CI build calls one of those. A build with no
 * generated license file fails here: it must never ship the short file. The
 * `development` configuration turns license extraction off (`angular.json`), and
 * `ng serve` does not call this script, so local dev serves the hand-written part
 * alone.
 *
 * Every entry must end with a license name and license text. Four packages need
 * help to get there. `LICENSE_OVERRIDES` below says why for each one. An
 * incomplete entry with no override fails the build, so a new gap is never shipped
 * quietly. An override that is no longer needed prints a warning.
 *
 * Copyright lines. An entry can be complete and still name no copyright holder,
 * when the package keeps that line only in source file headers the build strips.
 * An override's `copyright` puts the line above the license text. It applies
 * whether or not the entry is incomplete, and is skipped once the text already
 * carries the line. A skipped `copyright` counts as no longer needed.
 *
 * NOTICE files. Apache-2.0 section 4(d) says a NOTICE file must travel with
 * copies. For every Apache-2.0 entry the script looks for one in the package's
 * folder in `node_modules` and appends it. On 2026-11-29 none of rxjs, htm,
 * @swc/helpers, beasties, hogan.js or posthog-js shipped one, in the package or
 * upstream.
 *
 * Tailwind. Angular lists only packages that reach the JavaScript bundles. The
 * built stylesheet also carries Tailwind's own CSS (Preflight, the theme
 * variables and the utilities), and Tailwind's MIT license asks for its notice in
 * copies. `CSS_PACKAGES` adds that entry from the package's own files.
 *
 * The date is the HEAD commit's date, in UTC. CI rebuilds the same commit when it
 * promotes it, so every tier serves the same file.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO_ROOT = join(WEB_ROOT, '..', '..');

/** The line Angular puts between entries, and the one this file uses. */
export const SEPARATOR = '-'.repeat(80);

/**
 * Entries the Angular extractor leaves incomplete, and how each is completed.
 * `license` replaces a missing or "SEE LICENSE IN" name. `textFile` (relative to
 * this folder) supplies text when the package ships none. Those two apply only
 * while the generated entry is incomplete. `copyright` is a line placed above the
 * license text when the text does not already contain it, complete or not.
 */
export const LICENSE_OVERRIDES = {
  // package.json has no `license` field and the package ships no LICENSE file.
  // Its README says "MIT". The text is the LICENSE file at the root of the
  // upstream repo, github.com/spartan-ng/spartan, last changed in commit
  // 90b4b402f57480362383ce323dcbcf41149e6ea8 (git blob c8cfc20).
  '@spartan-ng/brain': {
    license: 'MIT',
    textFile: 'third-party-licenses/spartan-ng-brain.LICENSE',
  },
  // package.json uses the old `licenses` array (`[{ "type": "Apache-2.0" }]`),
  // which the extractor does not read. The package's LICENSE file is the
  // Apache-2.0 text, and the extractor already includes it. That file is the
  // generic Apache text with no copyright holder. The line below is the header of
  // lib/template.js in hogan.js 3.0.2, read from node_modules on 2026-11-29.
  'hogan.js': { license: 'Apache-2.0', copyright: 'Copyright 2011 Twitter, Inc.' },
  // package.json says "SEE LICENSE IN LICENSE". That file licenses posthog-js and
  // the Mixpanel code in it under Apache-2.0, and names some files under MIT. The
  // extractor already includes the whole file as the text.
  'posthog-js': { license: 'Apache-2.0 AND MIT' },
  // package.json says "MIT", but the package ships no LICENSE file, so the
  // extractor has no text. It is built from packages/core of
  // github.com/PostHog/posthog-js. That repo's root LICENSE is the file PostHog
  // ships in its other packages, and it states "The @posthog/core package in
  // packages/core is licensed under the MIT License below". The text is that file
  // as of commit c356c819e2dd632fad6db5fcea09050a565d3749 (git blob dd16ba3).
  '@posthog/core': { textFile: 'third-party-licenses/posthog-core.LICENSE' },
};

/** Packages whose code ships in the built CSS rather than the JavaScript. */
export const CSS_PACKAGES = ['tailwindcss'];

/**
 * Parse the extractor's `3rdpartylicenses.txt`. Each entry is
 * `Package: <name>`, `License: <JSON string or undefined>`, a blank line, the text.
 * @param {string} raw
 */
export function parseGeneratedLicenses(raw) {
  const entries = [];
  for (const chunk of raw.split(new RegExp(`^${SEPARATOR}$`, 'm'))) {
    const block = chunk.replace(/^\n+/, '');
    if (block.trim() === '') continue;
    const m = /^Package: (.+)\nLicense: (.*)\n?([\s\S]*)$/.exec(block);
    if (!m) throw new Error(`Unreadable entry in 3rdpartylicenses.txt:\n${block.slice(0, 200)}`);
    const rawLicense = m[2].trim();
    let license = null;
    if (rawLicense !== '' && rawLicense !== 'undefined') {
      license = rawLicense.startsWith('"') ? JSON.parse(rawLicense) : rawLicense;
    }
    entries.push({ name: m[1].trim(), license, text: m[3].trim() });
  }
  return entries;
}

/** Whitespace-insensitive, so a reflowed line still counts as present. */
function hasLine(text, line) {
  const squash = (s) => s.replace(/\s+/g, ' ').trim();
  return squash(text).includes(squash(line));
}

function isIncomplete(entry) {
  return !entry.license || /^SEE LICEN[CS]E IN/i.test(entry.license) || entry.text === '';
}

/**
 * Complete every entry, or throw naming the ones that cannot be completed.
 * @param {{name: string, license: string | null, text: string}[]} entries
 * @param {{ overrides?: typeof LICENSE_OVERRIDES, readOverrideText?: (file: string) => string, warn?: (msg: string) => void }} [opts]
 */
export function repairEntries(entries, opts = {}) {
  const overrides = opts.overrides ?? LICENSE_OVERRIDES;
  const readOverrideText =
    opts.readOverrideText ?? ((file) => readFileSync(join(WEB_ROOT, 'scripts', file), 'utf8'));
  const warn = opts.warn ?? ((msg) => console.warn(msg));
  const failures = [];
  const repaired = entries.map((entry) => {
    const override = overrides[entry.name];
    if (!override && !isIncomplete(entry)) return entry;
    const next = { ...entry };
    const stale = [];
    if (isIncomplete(entry)) {
      if (override?.license && (!next.license || /^SEE LICEN[CS]E IN/i.test(next.license))) {
        next.license = override.license;
      }
      if (override?.textFile && next.text === '')
        next.text = readOverrideText(override.textFile).trim();
      if (isIncomplete(next)) failures.push(entry.name);
    } else {
      if (override.license) stale.push('license');
      if (override.textFile) stale.push('textFile');
    }
    if (override?.copyright) {
      if (hasLine(next.text, override.copyright)) stale.push('copyright');
      else next.text = `${override.copyright}\n\n${next.text}`;
    }
    if (stale.length > 0) {
      warn(
        `third-party-notices: the ${stale.join(', ')} override for ${entry.name} is no longer needed. Remove it.`,
      );
    }
    return next;
  });
  if (failures.length > 0) {
    throw new Error(
      `third-party-notices: no license name or text for ${failures.join(', ')}. ` +
        "Read the package's own license file and add an entry to LICENSE_OVERRIDES in " +
        'apps/web/scripts/build-third-party-notices.mjs.',
    );
  }
  return repaired;
}

/**
 * Every folder in `node_modules` that holds `name`, in pnpm's layout or a hoisted one.
 * @param {string} name
 */
export function findPackageDirs(name, roots = { web: WEB_ROOT, repo: REPO_ROOT }) {
  const dirs = new Set();
  for (const base of [roots.web, roots.repo]) {
    const direct = join(base, 'node_modules', name);
    if (existsSync(join(direct, 'package.json'))) dirs.add(realpathSync(direct));
  }
  const store = join(roots.repo, 'node_modules', '.pnpm');
  if (existsSync(store)) {
    const prefix = `${name.replace('/', '+')}@`;
    for (const entry of readdirSync(store)) {
      if (!entry.startsWith(prefix)) continue;
      const dir = join(store, entry, 'node_modules', name);
      if (existsSync(join(dir, 'package.json'))) dirs.add(realpathSync(dir));
    }
  }
  return [...dirs];
}

/** NOTICE file contents found in a package folder. */
function readNotices(dir) {
  return readdirSync(dir)
    .filter((f) => /^NOTICE(\.(md|txt))?$/i.test(f))
    .map((f) => readFileSync(join(dir, f), 'utf8').trim());
}

/**
 * Append each Apache-2.0 package's NOTICE file. Throws when such a package
 * cannot be found, because then the NOTICE duty cannot be checked.
 */
export function appendNotices(entries, find = findPackageDirs) {
  return entries.map((entry) => {
    if (!/Apache/i.test(entry.license ?? '')) return entry;
    const dirs = find(entry.name);
    if (dirs.length === 0) {
      throw new Error(
        `third-party-notices: cannot find ${entry.name} in node_modules to check for a NOTICE file.`,
      );
    }
    const notices = [...new Set(dirs.flatMap(readNotices))];
    if (notices.length === 0) return entry;
    return { ...entry, text: `${entry.text}\n\nNOTICE\n\n${notices.join('\n\n')}` };
  });
}

/** Build an entry from a package's own package.json and LICENSE file. */
export function entryFromPackage(name, find = findPackageDirs) {
  const dir = find(name)[0];
  if (!dir) throw new Error(`third-party-notices: cannot find ${name} in node_modules.`);
  const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
  const file = readdirSync(dir).find((f) => /^LICEN[CS]E(\.(md|txt))?$/i.test(f));
  if (typeof pkg.license !== 'string' || !file) {
    throw new Error(`third-party-notices: ${name} has no license field or no LICENSE file.`);
  }
  return { name, license: pkg.license, text: readFileSync(join(dir, file), 'utf8').trim() };
}

/** "November 29, 2026", from a Date, in UTC. */
export function formatDate(date) {
  return date.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * The served file: the hand-written part with the date under its title, then
 * every package entry.
 * @param {{ handWritten: string, entries: {name: string, license: string, text: string}[], date: Date }} input
 */
export function renderNotices({ handWritten, entries, date }) {
  const [title, ...rest] = handWritten.replace(/\r\n/g, '\n').trimEnd().split('\n');
  const head = [title, '', `Last updated: ${formatDate(date)}`, ...rest].join('\n');
  const intro = [
    '',
    '',
    '='.repeat(70),
    '',
    'Open-source software',
    '',
    'The packages below are compiled into the JavaScript and the stylesheet',
    'the site sends to browsers, or run in its server. Each entry gives the',
    'package name, its license and the license text, as the package',
    'publishes them.',
    '',
  ].join('\n');
  const body = entries
    .map((e) => `${SEPARATOR}\nPackage: ${e.name}\nLicense: ${e.license}\n\n${e.text}\n`)
    .join('');
  return `${head}${intro}\n${body}${SEPARATOR}\n`;
}

function commitDate() {
  try {
    const seconds = execFileSync('git', ['log', '-1', '--format=%ct', 'HEAD'], {
      cwd: WEB_ROOT,
      encoding: 'utf8',
    }).trim();
    if (/^\d+$/.test(seconds)) return new Date(Number(seconds) * 1000);
  } catch {
    // Fall through to today.
  }
  console.warn('third-party-notices: no git commit date, so "Last updated" is today.');
  return new Date();
}

function main() {
  const generated = join(WEB_ROOT, 'dist', '3rdpartylicenses.txt');
  const browser = join(WEB_ROOT, 'dist', 'browser');
  const source = join(WEB_ROOT, 'public', 'third-party-notices.txt');
  const out = join(browser, 'third-party-notices.txt');
  if (!existsSync(browser)) {
    console.error(`third-party-notices: ${browser} does not exist. Run ng build first.`);
    process.exit(1);
  }
  if (!existsSync(generated)) {
    console.error(
      `third-party-notices: ${generated} does not exist. The production build writes it ` +
        '(extractLicenses). Refusing to ship the notices without the package licenses.',
    );
    process.exit(1);
  }
  try {
    const parsed = parseGeneratedLicenses(readFileSync(generated, 'utf8'));
    if (parsed.length === 0)
      throw new Error('third-party-notices: 3rdpartylicenses.txt lists no packages.');
    const css = CSS_PACKAGES.filter((n) => !parsed.some((e) => e.name === n)).map((n) =>
      entryFromPackage(n),
    );
    const entries = appendNotices(repairEntries([...parsed, ...css]));
    const text = renderNotices({
      handWritten: readFileSync(source, 'utf8'),
      entries,
      date: commitDate(),
    });
    writeFileSync(out, text);
    console.log(`third-party-notices: wrote ${out} (${entries.length} packages).`);
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

/**
 * Run only when called as a script, not when the spec imports it. Node resolves
 * symlinks in `import.meta.url` but not in `process.argv[1]`, so both sides are
 * compared as real paths. Comparing them raw made the script do nothing and exit
 * 0 when reached through a symlinked folder, such as macOS `/tmp` (AECI-2273).
 */
function isEntryPoint() {
  if (!process.argv[1]) return false;
  return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1]);
}

if (isEntryPoint()) main();
