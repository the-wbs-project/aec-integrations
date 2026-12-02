import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  LICENSE_OVERRIDES,
  SEPARATOR,
  appendNotices,
  parseGeneratedLicenses,
  renderNotices,
  repairEntries,
  type CompleteLicenseEntry,
} from '../scripts/build-third-party-notices.mjs';

/**
 * AECI-2272. The build step that joins the hand-written notices with the
 * license list the Angular production build writes. These cases run on made-up
 * input, so they need no build. The real file is checked after a build.
 */
const WEB_ROOT = join(__dirname, '..');
const SCRIPT = join(WEB_ROOT, 'scripts', 'build-third-party-notices.mjs');
const ENTRY_POINT_HELPER = join(WEB_ROOT, '..', '..', 'scripts', 'lib', 'is-entry-point.mjs');
const PUBLIC_NOTICES = readFileSync(join(WEB_ROOT, 'public', 'third-party-notices.txt'), 'utf8');

const MIT = 'The MIT License\n\nCopyright (c) 2026 Google LLC.\n\nPermission is hereby granted.';

/** The extractor's format: separator, Package, License, blank line, text. */
function generated(...entries: { name: string; license: string; text: string }[]): string {
  return entries
    .map((e) => `\n${SEPARATOR}\nPackage: ${e.name}\nLicense: ${e.license}\n\n${e.text}\n`)
    .join('');
}

const SAMPLE = generated(
  { name: '@angular/core', license: '"MIT"', text: MIT },
  { name: '@spartan-ng/brain', license: 'undefined', text: '' },
  { name: 'hogan.js', license: 'undefined', text: 'Apache License\nVersion 2.0' },
  { name: 'posthog-js', license: '"SEE LICENSE IN LICENSE"', text: 'Copyright 2020 Posthog' },
);

describe('parseGeneratedLicenses', () => {
  it('reads each entry and turns a missing license into null', () => {
    const entries = parseGeneratedLicenses(SAMPLE);
    expect(entries.map((e) => e.name)).toEqual([
      '@angular/core',
      '@spartan-ng/brain',
      'hogan.js',
      'posthog-js',
    ]);
    expect(entries[0]).toEqual({ name: '@angular/core', license: 'MIT', text: MIT });
    expect(entries[1]).toEqual({ name: '@spartan-ng/brain', license: null, text: '' });
    expect(entries[3].license).toBe('SEE LICENSE IN LICENSE');
  });
});

describe('repairEntries', () => {
  const read = (file: string) => `text of ${file}`;

  it('completes the known gaps from the override table', () => {
    const warnings: string[] = [];
    const out = repairEntries(parseGeneratedLicenses(SAMPLE), {
      readOverrideText: read,
      warn: (m) => warnings.push(m),
    });
    const byName = Object.fromEntries(out.map((e) => [e.name, e]));
    expect(byName['@spartan-ng/brain']).toEqual({
      name: '@spartan-ng/brain',
      license: 'MIT',
      text: 'text of third-party-licenses/spartan-ng-brain.LICENSE',
    });
    expect(byName['hogan.js'].license).toBe('Apache-2.0');
    expect(byName['hogan.js'].text).toBe(
      'Copyright 2011 Twitter, Inc.\n\nApache License\nVersion 2.0',
    );
    expect(byName['posthog-js'].license).toBe('Apache-2.0 AND MIT');
    expect(byName['posthog-js'].text).toBe('Copyright 2020 Posthog');
    expect(out.every((e) => e.license && e.text)).toBe(true);
    // @posthog/core is in the table but not in the sample, so no warning.
    expect(warnings).toEqual([]);
  });

  it('fails the build on an incomplete entry with no override', () => {
    const entries = parseGeneratedLicenses(
      generated({ name: 'left-pad', license: 'undefined', text: 'x' }),
    );
    expect(() => repairEntries(entries, { readOverrideText: read })).toThrow(/left-pad/);
  });

  it('fails on an entry with a license name and no text', () => {
    const entries = parseGeneratedLicenses(
      generated({ name: 'left-pad', license: '"MIT"', text: '' }),
    );
    expect(() => repairEntries(entries, { readOverrideText: read })).toThrow(/left-pad/);
  });

  it('warns when an override is no longer needed and keeps the upstream entry', () => {
    const warnings: string[] = [];
    const entries = parseGeneratedLicenses(
      generated({ name: 'posthog-js', license: '"Apache-2.0"', text: 'T' }),
    );
    const out = repairEntries(entries, { readOverrideText: read, warn: (m) => warnings.push(m) });
    expect(out[0]).toEqual({ name: 'posthog-js', license: 'Apache-2.0', text: 'T' });
    expect(warnings).toEqual([
      'third-party-notices: the license override for posthog-js is no longer needed. Remove it.',
    ]);
  });

  // AECI-2278: hogan.js keeps its copyright line only in source file headers.
  it('adds the hogan.js copyright line above the license text of a complete entry', () => {
    const warnings: string[] = [];
    const apache = 'Apache License\nVersion 2.0, January 2004';
    const entries = parseGeneratedLicenses(
      generated({ name: 'hogan.js', license: '"Apache-2.0"', text: apache }),
    );
    const out = repairEntries(entries, { readOverrideText: read, warn: (m) => warnings.push(m) });
    expect(out[0].text).toBe(`Copyright 2011 Twitter, Inc.\n\n${apache}`);
    expect(out[0].text.endsWith(apache)).toBe(true);
    expect(warnings).toEqual([
      'third-party-notices: the license override for hogan.js is no longer needed. Remove it.',
    ]);
  });

  it('does not add the copyright line twice when the license text already has it', () => {
    const warnings: string[] = [];
    const text = 'Apache License\n\nCopyright 2011\n  Twitter, Inc.\n\nLicensed under...';
    const entries = parseGeneratedLicenses(
      generated({ name: 'hogan.js', license: 'undefined', text }),
    );
    const out = repairEntries(entries, { readOverrideText: read, warn: (m) => warnings.push(m) });
    expect(out[0]).toEqual({ name: 'hogan.js', license: 'Apache-2.0', text });
    expect(warnings).toEqual([
      'third-party-notices: the copyright override for hogan.js is no longer needed. Remove it.',
    ]);
  });

  it('points every text override at a file that exists', () => {
    for (const o of Object.values(LICENSE_OVERRIDES)) {
      if (o.textFile)
        expect(existsSync(join(WEB_ROOT, 'scripts', o.textFile)), o.textFile).toBe(true);
    }
  });
});

describe('appendNotices', () => {
  const entry = (name: string, license: string): CompleteLicenseEntry => ({
    name,
    license,
    text: 'LICENSE TEXT',
  });

  it("appends an Apache-2.0 package's NOTICE file", () => {
    const dir = mkdtempSync(join(tmpdir(), 'aeci-notice-'));
    writeFileSync(join(dir, 'NOTICE'), 'Copyright Example Org.\n');
    const [out] = appendNotices([entry('rxjs', 'Apache-2.0')], () => [dir]);
    expect(out.text).toBe('LICENSE TEXT\n\nNOTICE\n\nCopyright Example Org.');
  });

  it('leaves an Apache-2.0 package with no NOTICE file as it was', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aeci-notice-'));
    expect(appendNotices([entry('htm', 'Apache-2.0')], () => [dir])[0].text).toBe('LICENSE TEXT');
  });

  it('fails when an Apache-2.0 package cannot be found to check', () => {
    expect(() => appendNotices([entry('htm', 'Apache-2.0')], () => [])).toThrow(/htm/);
  });

  it('does not look up packages under other licenses', () => {
    const find = () => {
      throw new Error('looked up');
    };
    expect(appendNotices([entry('zod', 'MIT')], find)[0].text).toBe('LICENSE TEXT');
  });
});

describe('renderNotices', () => {
  const entries = repairEntries(parseGeneratedLicenses(SAMPLE), {
    readOverrideText: () => 'MIT text',
  });
  const out = renderNotices({
    handWritten: PUBLIC_NOTICES,
    entries,
    date: new Date('2026-11-29T12:00:00Z'),
  });

  it('puts the hand-written icon and font sections first, then the packages', () => {
    const firstPackage = out.indexOf('Package: ');
    expect(
      out.startsWith(
        'Third-party notices for AEC Integrations\n\nLast updated: November 29, 2026\n',
      ),
    ).toBe(true);
    expect(out.indexOf('ISC License')).toBeGreaterThan(0);
    expect(out.indexOf('ISC License')).toBeLessThan(firstPackage);
    expect(out.indexOf('Atkinson Hyperlegible Next')).toBeLessThan(firstPackage);
    expect(out.indexOf('Open-source software\n')).toBeLessThan(firstPackage);
  });

  it('lists @angular/core with its license text', () => {
    expect(out).toContain(`Package: @angular/core\nLicense: MIT\n\n${MIT}\n`);
  });

  it('has no entry without a license', () => {
    expect(out).not.toMatch(/undefined|SEE LICENSE IN/);
  });

  it('ends with a separator', () => {
    expect(out.endsWith(`${SEPARATOR}\n`)).toBe(true);
  });
});

describe('the hand-written notices', () => {
  it('uses US spelling in our own wording', () => {
    expect(PUBLIC_NOTICES).not.toMatch(/Licence/i);
  });

  it('names a contact for license questions', () => {
    expect(PUBLIC_NOTICES).toContain('support@aecintegrations.com');
  });

  it('carries the same Lucide and Feather license text as the icon registry', () => {
    const registry = readFileSync(
      join(WEB_ROOT, 'src', 'app', 'shared', 'icon', 'icon-registry.ts'),
      'utf8',
    );
    const comment = registry.slice(registry.indexOf('/*'), registry.indexOf('*/'));
    const lines = comment.split('\n').map((l) => l.replace(/^\s*\/?\*\s?/, ''));
    const block = (from: string, to: string) => {
      const start = lines.findIndex((l) => l.startsWith(from));
      const end = lines.findIndex((l, i) => i > start && l.endsWith(to));
      expect(start, from).toBeGreaterThanOrEqual(0);
      expect(end, to).toBeGreaterThan(start);
      return lines.slice(start, end + 1).join('\n');
    };
    expect(PUBLIC_NOTICES).toContain(block('ISC License', 'OF THIS SOFTWARE.'));
    expect(PUBLIC_NOTICES).toContain(block('The MIT License (MIT)', 'SOFTWARE.'));
  });
});

describe('the build step', () => {
  /**
   * A copy of the repo layout the script expects, with no build output: the web folder
   * at `apps/web`, and the shared entry-point helper it imports at `scripts/lib`.
   */
  function fixture(): string {
    const repo = mkdtempSync(join(tmpdir(), 'aeci-notices-build-'));
    mkdirSync(join(repo, 'scripts', 'lib'), { recursive: true });
    copyFileSync(ENTRY_POINT_HELPER, join(repo, 'scripts', 'lib', 'is-entry-point.mjs'));
    const root = join(repo, 'apps', 'web');
    mkdirSync(join(root, 'scripts'), { recursive: true });
    mkdirSync(join(root, 'public'));
    mkdirSync(join(root, 'dist', 'browser'), { recursive: true });
    copyFileSync(SCRIPT, join(root, 'scripts', 'build-third-party-notices.mjs'));
    writeFileSync(join(root, 'public', 'third-party-notices.txt'), PUBLIC_NOTICES);
    return root;
  }

  function run(root: string) {
    return spawnSync(process.execPath, [join(root, 'scripts', 'build-third-party-notices.mjs')], {
      encoding: 'utf8',
      cwd: root,
    });
  }

  it('fails and writes nothing when the generated license file is missing', () => {
    const root = fixture();
    const out = run(root);
    expect(out.status).toBe(1);
    expect(out.stderr).toContain('3rdpartylicenses.txt does not exist');
    expect(existsSync(join(root, 'dist', 'browser', 'third-party-notices.txt'))).toBe(false);
  });

  // AECI-2273: Node resolves symlinks in import.meta.url but not in argv[1].
  // Through a symlinked folder the script used to skip its work and exit 0.
  describe('reached through a symlinked folder', () => {
    function linked(root: string): string {
      const link = join(mkdtempSync(join(tmpdir(), 'aeci-notices-link-')), 'web');
      symlinkSync(root, link, 'dir');
      expect(realpathSync(link)).not.toBe(link);
      return link;
    }

    it('still refuses to ship without the generated license file', () => {
      const root = fixture();
      const out = run(linked(root));
      expect(out.status).toBe(1);
      expect(out.stderr).toContain('3rdpartylicenses.txt does not exist');
      expect(existsSync(join(root, 'dist', 'browser', 'third-party-notices.txt'))).toBe(false);
    });

    it('still writes the notices when the generated license file is there', () => {
      const root = fixture();
      writeFileSync(
        join(root, 'dist', '3rdpartylicenses.txt'),
        generated({ name: '@angular/core', license: '"MIT"', text: MIT }),
      );
      mkdirSync(join(root, 'node_modules', 'tailwindcss'), { recursive: true });
      writeFileSync(
        join(root, 'node_modules', 'tailwindcss', 'package.json'),
        JSON.stringify({ name: 'tailwindcss', license: 'MIT' }),
      );
      writeFileSync(join(root, 'node_modules', 'tailwindcss', 'LICENSE'), 'Tailwind MIT text');
      const out = run(linked(root));
      expect(out.status, out.stderr).toBe(0);
      expect(out.stdout).toContain('third-party-notices: wrote');
      const written = readFileSync(
        join(root, 'dist', 'browser', 'third-party-notices.txt'),
        'utf8',
      );
      expect(written).toContain(`Package: @angular/core\nLicense: MIT\n\n${MIT}\n`);
      expect(written).toContain('Package: tailwindcss\nLicense: MIT\n\nTailwind MIT text\n');
    });
  });
});
