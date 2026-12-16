/**
 * AECI-1621 (counsel Q23): the bump guard for `/docs/trust/how-ranking-works`.
 * Plain Vitest, cwd = apps/web.
 *
 * The Terms of Service and the Vendor Terms link the page, so every change to
 * it is a new dated version. The current version's file must be the live page
 * as it stands: its body with the `## Versions` section left out, under a
 * `title` / `version` / `recorded_on` frontmatter. So any edit to the page
 * fails here until the version is bumped. No hash: no acceptance stores it.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseFrontmatter } from '../legal/legal-frontmatter';
import { DOCS_ARCHIVE_PATHS, DOCS_PAGE_VERSIONS } from './docs-page-versions';
import { NOINDEX_PATH_PREFIXES, pathForcesNoindex } from './docs-indexing';
import {
  RANKING_ARCHIVE_PATHS,
  RANKING_PAGE_CURRENT_VERSION,
  RANKING_PAGE_KNOWN_VERSIONS,
  RANKING_PAGE_PATH,
  RANKING_PAGE_RECORDED_ON,
  rankingArchivePath,
} from './ranking-page-versions';

const TRUST = join(process.cwd(), 'src', 'content', 'docs', 'trust');
const SOURCE = join(TRUST, 'how-ranking-works.md');
const VERSIONS = join(TRUST, 'versions', 'how-ranking-works');
const versionFile = (version: string) => join(VERSIONS, `v${version}.md`);

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---\r?\n/;

/**
 * The version file the live page implies: the page with its frontmatter
 * replaced and its `## Versions` section (heading to the next `##`) removed.
 */
function rankingVersionMarkdown(source: string, version: string, recordedOn: string): string {
  const text = source.replace(/\r\n/g, '\n');
  const fence = text.match(FRONTMATTER_RE);
  const title = parseFrontmatter(text).data['title'] ?? '';
  const rest = fence ? text.slice(fence[0].length) : text;
  const withoutVersions = rest.replace(/^## Versions\n[\s\S]*?(?=^## )/m, '');
  return `---\ntitle: ${title}\nversion: ${version}\nrecorded_on: ${recordedOn}\n---\n${withoutVersions}`;
}

const source = readFileSync(SOURCE, 'utf8');
const expected = rankingVersionMarkdown(
  source,
  RANKING_PAGE_CURRENT_VERSION,
  RANKING_PAGE_RECORDED_ON[RANKING_PAGE_CURRENT_VERSION] ?? '',
);

const BUMP_HINT =
  'How ranking works changed. The Terms link it, so every change is a new version ' +
  '(apps/web/src/content/README.md, "Versioned pages"). Bump RANKING_PAGE_CURRENT_VERSION, add ' +
  'it to RANKING_PAGE_KNOWN_VERSIONS and RANKING_PAGE_RECORDED_ON (ranking-page-versions.ts), ' +
  'set how-ranking-works.md frontmatter `version`, add its "## Versions" line, write ' +
  'versions/how-ranking-works/v<version>.md as the page without its Versions section, and add ' +
  'the file to SOURCES in docs-archive-content.ts. Never edit an older version file.';

describe('How ranking works versions', () => {
  it('the current version file is the live page without its Versions section, byte for byte', () => {
    const path = versionFile(RANKING_PAGE_CURRENT_VERSION);
    expect(existsSync(path), `${path} is missing. ${BUMP_HINT}`).toBe(true);
    expect(readFileSync(path, 'utf8'), BUMP_HINT).toBe(expected);
  });

  it('has a file and a recorded date for every known version, and no other', () => {
    const files = readdirSync(VERSIONS)
      .filter((file) => /^v[\d.]+\.md$/.test(file))
      .map((file) => file.slice(1, -3))
      .sort();
    expect(files).toEqual([...RANKING_PAGE_KNOWN_VERSIONS].sort());
    expect(Object.keys(RANKING_PAGE_RECORDED_ON).sort()).toEqual(
      [...RANKING_PAGE_KNOWN_VERSIONS].sort(),
    );
    expect(RANKING_PAGE_KNOWN_VERSIONS.at(-1)).toBe(RANKING_PAGE_CURRENT_VERSION);
  });

  it.each([...RANKING_PAGE_KNOWN_VERSIONS])(
    'v%s frontmatter names its version, date and title',
    (version) => {
      const { data } = parseFrontmatter(readFileSync(versionFile(version), 'utf8'));
      expect(data['version']).toBe(version);
      expect(data['recorded_on']).toBe(RANKING_PAGE_RECORDED_ON[version]);
      expect(data['title']).toBe('How ranking works');
    },
  );

  it('the live page carries the current version and keeps the anchors other pages link', () => {
    expect(parseFrontmatter(source).data['version']).toBe(RANKING_PAGE_CURRENT_VERSION);
    // e2e/docs.spec.ts pins the footer link to #what-does-not-count.
    expect(source).toContain('\n## What does not count\n');
  });

  it('is registered as a versioned docs page', () => {
    expect(DOCS_PAGE_VERSIONS['trust/how-ranking-works']).toEqual({
      current: RANKING_PAGE_CURRENT_VERSION,
      known: RANKING_PAGE_KNOWN_VERSIONS,
      recordedOn: RANKING_PAGE_RECORDED_ON,
    });
  });
});

/**
 * AECI-1720: every recorded version file is frozen. A merge once left git conflict
 * markers in the published v1.1 archive, and the check above reads only the current
 * version, so nothing failed. Each file must exist, parse, hold no conflict markers and,
 * once frozen, keep the exact bytes recorded here.
 *
 * The current version, 1.5 (AECI-2433), is provisional: the byte-for-byte check
 * against the live page above holds it, and its hash is recorded here once a later
 * version supersedes it. 1.2 was provisional until 1.3 superseded it. It reached
 * production on November 30, 2026, and Chris approved freezing it on 2026-12-03. 1.3
 * was provisional until 1.4 superseded it. It went live on December 4, 2026, so its
 * file is frozen as it stood then, with AECI-2382's in-place rename. 1.4 (AECI-2407)
 * was provisional until 1.5 superseded it on 2026-12-08.
 */
const PROVISIONAL: ReadonlySet<string> = new Set(['1.5']);

const FROZEN_SHA256: Readonly<Record<string, string>> = {
  '1.0': '4dadf22cd0b341bb6338479202979ae4df099a7d9d5b61f0aa10a6160147868d',
  '1.1': '98f381219dcf5f586ead12f94f09e73ea162632e1422765d6067404f55e0d2f4',
  '1.2': '9ea619a60fd8bcec07a456fe23def516f3610db30ad910954461b7529903056d',
  '1.3': '2af75efa969560f9cd5dc0b870ca6f3adca1aca4bf7b46e01e166d02d482d7fd',
  '1.4': 'fe9640442e0e5fa4786f92eb20b1634e39769862cb650aa88f3e98703ae20a28',
};

/** A git conflict: a line opening with seven `<` closed by a later one with seven `>`. */
const CONFLICT_RE = /^<{7}(?: .*)?$[\s\S]*?^>{7}(?: .*)?$/m;

describe('How ranking works version files are frozen (AECI-1720)', () => {
  it.each([...RANKING_PAGE_KNOWN_VERSIONS])(
    'v%s exists, parses and holds no conflict markers',
    (version) => {
      const path = versionFile(version);
      expect(existsSync(path), `${path} is missing`).toBe(true);
      const text = readFileSync(path, 'utf8');
      expect(FRONTMATTER_RE.test(text), `${path} has no frontmatter`).toBe(true);
      expect(parseFrontmatter(text).data['version']).toBe(version);
      expect(CONFLICT_RE.test(text), `${path} holds git conflict markers`).toBe(false);
    },
  );

  it.each(Object.entries(FROZEN_SHA256))('v%s keeps its recorded bytes', (version, hash) => {
    const actual = createHash('sha256')
      .update(readFileSync(versionFile(version)))
      .digest('hex');
    expect(
      actual,
      `versions/how-ranking-works/v${version}.md changed. A recorded version is never edited ` +
        '(apps/web/src/content/README.md, "Versioned pages"). Restore it from git.',
    ).toBe(hash);
  });

  it('records a hash for every known version but the provisional ones', () => {
    expect(Object.keys(FROZEN_SHA256)).toEqual(
      RANKING_PAGE_KNOWN_VERSIONS.filter((v) => !PROVISIONAL.has(v)),
    );
  });

  it('the conflict check finds markers and ignores a setext heading', () => {
    const lt = '<'.repeat(7);
    const gt = '>'.repeat(7);
    const eq = '='.repeat(7);
    expect(CONFLICT_RE.test(['a', `${lt} HEAD`, 'x', eq, 'y', `${gt} main`].join('\n'))).toBe(true);
    expect(CONFLICT_RE.test(['Heading', eq, '', 'Body'].join('\n'))).toBe(false);
    expect(CONFLICT_RE.test([`${lt} HEAD`, 'x', eq].join('\n'))).toBe(false);
  });
});

describe('rankingVersionMarkdown', () => {
  it('a new Versions line does not change the version file', () => {
    const withLine = source.replace(
      '## Versions\n',
      '## Versions\n\n- [Version 9.9](/docs/trust/how-ranking-works/v9.9): recorded never.\n',
    );
    expect(withLine).not.toBe(source);
    expect(rankingVersionMarkdown(withLine, '1.0', 'X')).toBe(
      rankingVersionMarkdown(source, '1.0', 'X'),
    );
  });

  it('an edit to the body does change it', () => {
    const edited = source.replace('Ratings. They decide', 'Ratings. They only decide');
    expect(edited).not.toBe(source);
    expect(rankingVersionMarkdown(edited, '1.0', 'X')).not.toBe(
      rankingVersionMarkdown(source, '1.0', 'X'),
    );
  });

  it('leaves the Versions section out and keeps Related', () => {
    expect(expected).not.toContain('## Versions');
    expect(expected).toContain('## What does not count');
    expect(expected).toContain('\n## Related\n');
    expect(expected).not.toMatch(/\n{3,}/);
  });

  it('is the same with CRLF line endings', () => {
    expect(rankingVersionMarkdown(source.replace(/\n/g, '\r\n'), '1.0', 'X')).toBe(
      rankingVersionMarkdown(source, '1.0', 'X'),
    );
  });
});

describe('How ranking works archive routes', () => {
  it('are one exact noindex path per known version, below the live page', () => {
    expect(RANKING_ARCHIVE_PATHS).toEqual(
      RANKING_PAGE_KNOWN_VERSIONS.map((v) => `/docs/trust/how-ranking-works/v${v}`),
    );
    for (const path of RANKING_ARCHIVE_PATHS) {
      expect(DOCS_ARCHIVE_PATHS).toContain(path);
      expect(NOINDEX_PATH_PREFIXES).toContain(path);
      expect(pathForcesNoindex(path)).toBe(true);
    }
    expect(rankingArchivePath('1.0')).toBe('/docs/trust/how-ranking-works/v1.0');
    expect(pathForcesNoindex(RANKING_PAGE_PATH)).toBe(false);
  });
});
