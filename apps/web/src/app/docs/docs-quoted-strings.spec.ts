/**
 * AECI-2441: the quoted-string spec. Fails when a UI label a help page quotes
 * in **bold** or "double quotes" no longer exists in the source, so a renamed
 * label is caught in the PR that renames it. Strings that are quoted but are
 * not UI text sit in an allow-list. Plain Vitest, cwd = apps/web, no build, no
 * network.
 *
 * What is checked. Every live help page under `src/content/docs` (not the
 * frozen archives under `versions/`). From its body, every **bold** span and
 * every "double-quoted" span (straight or curly quotes). Not read: the
 * frontmatter, code spans and fenced code, link targets, heading lines, and
 * the `## Versions` section (it describes earlier versions on purpose). Both
 * sides are normalised: one space for any whitespace, straight quotes and
 * apostrophes, no trailing `. , ; :`.
 *
 * Lead-ins. A bold span that ends in its own punctuation opens a paragraph or
 * a list item. It can be a label (`- **Published.** Live on the product
 * page.`) or the page's own words (`**If we approve it,**`). The markup does
 * not say which, so a lead-in is checked like any other bold span. One that
 * is the page's own words is listed under its page in `PROSE_LEAD_INS`.
 *
 * What it is checked against. The corpus is the text the source can render:
 * every string and template literal (comments skipped) in `src/app/**`,
 * `packages/shared/src/**` and `apps/api/src/**` (emails), split into
 * segments at tags, `{`/`}` and control-flow blocks, plus attribute values in
 * templates. Left out: spec, harness, `.d.ts`, test, fixture and mock files;
 * the `demo/` and `preview/` pages, which hold sample copy; and every
 * `admin/` directory. The help pages document the public site and the vendor
 * portal, never the operator console, and the console's own words would
 * vouch for a stale label: it says "Pending" where the reply chip says
 * "Pending approval". The help pages are Markdown outside the corpus, so a
 * page cannot vouch for itself. A span passes when:
 *
 *   1. it equals a whole segment, the literal run between a segment's
 *      interpolations, or one sentence of a segment; or
 *   2. it has 4 or more words and appears inside a segment at word
 *      boundaries (a page quoting part of a long message); or
 *   3. it is a quoted span equal to a heading on a live help page: a
 *      cross-reference such as See "Logos" below; or
 *   4. it is in `ALLOWED_QUOTES`; or
 *   5. it is a lead-in listed under its own page in `PROSE_LEAD_INS`.
 *
 * A short span never matches part of a segment: "Pending" fails against
 * "Pending approval". Case matters, except that a page may lower-case a
 * label's first letter mid-sentence.
 *
 * Placeholder convention. Where the UI interpolates a value, the page writes a
 * placeholder, and it matches the source's `${...}`, `{{ ... }}` or `{$X}`:
 *
 *   - a parenthesised run of one to three words: "(Company) confirms this",
 *     "Confirmed by (your company), which offers this integration",
 *     "Maintained by (company) · updated (date)";
 *   - a bare `N` or `x` for a number: "And N more";
 *   - a number is an example value: "2 change requests are waiting for your
 *     answer".
 *
 * A placeholder also matches its own literal text, so "Note (optional)"
 * still matches a label that really says "(optional)". It never matches other
 * words. A page that writes a real example name ("Through Procore") cannot
 * match; use the placeholder or allow-list it as `name`.
 *
 * What it cannot catch. A rename whose old text still appears elsewhere in
 * the corpus passes: the check is "this text exists somewhere a vendor or a
 * buyer could see it", not "on the screen this page describes". A quoted
 * label that is also a help heading passes on the heading. An allow-list
 * entry passes its text on every page, not only the page it was added for.
 * Plain prose and unquoted labels are not checked at all.
 *
 * When it fails. Either the label was renamed: update the help page in the
 * same PR (`docs/HELP_IMPACT_REVIEW.md`). Or the span is not UI text: add it to
 * `ALLOWED_QUOTES` with a reason, or to `PROSE_LEAD_INS` when it is a lead-in.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { compareText } from '@aeci/shared/text-sort';
import { describe, expect, it } from 'vitest';

import { ALLOWED_QUOTES, KNOWN_STALE, PROSE_LEAD_INS } from './docs-quoted-strings.allowlist';
import {
  type QuotedSpan,
  SLOT,
  buildCorpus,
  corpusHas,
  extractSpans,
  headingTexts,
  normaliseText,
  sourceSegments,
  textSegments,
  tsStringLiterals,
} from './docs-quoted-strings.harness';

const WEB = process.cwd();
const REPO = join(WEB, '..', '..');
const DOCS = join(WEB, 'src', 'content', 'docs');

/** Files under `dir` that `keep` accepts; a directory is offered with a trailing `/`. */
function walk(dir: string, keep: (path: string) => boolean): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return keep(`${path}/`) ? walk(path, keep) : [];
    return keep(path) ? [path] : [];
  });
}

const SOURCE_ROOTS = [
  join(WEB, 'src', 'app'),
  join(REPO, 'packages', 'shared', 'src'),
  join(REPO, 'apps', 'api', 'src'),
];
const SKIPPED_DIR =
  /\/(test|tests|testing|fixtures|__fixtures__|e2e|demo|preview|seed-reviews|admin)\/$/;
const SKIPPED_FILE = /(\.(spec|harness|allowlist|d)\.ts|fixtures?\.ts|-fixture\.ts|mocks?\.ts)$/;

const pageFiles = walk(DOCS, (path) =>
  path.endsWith('/') ? !path.endsWith('/versions/') : path.endsWith('.md'),
);
const pages = pageFiles.map((file) => {
  const markdown = readFileSync(file, 'utf8');
  return {
    file: relative(WEB, file),
    key: relative(DOCS, file),
    spans: extractSpans(markdown),
    headings: headingTexts(markdown),
  };
});
const sourceFiles = SOURCE_ROOTS.flatMap((root) =>
  walk(root, (path) =>
    path.endsWith('/')
      ? !SKIPPED_DIR.test(path)
      : /\.(ts|html)$/.test(path) && !SKIPPED_FILE.test(path),
  ),
);
const corpus = buildCorpus(
  sourceFiles.flatMap((file) => sourceSegments(file, readFileSync(file, 'utf8'))),
);
const headings = new Set(pages.flatMap((page) => page.headings));
const allowed = new Set(
  [...ALLOWED_QUOTES, ...KNOWN_STALE].map((entry) => normaliseText(entry.text)),
);

const proseLeadIns = new Map(
  Object.entries(PROSE_LEAD_INS).map(([page, texts]) => [page, new Set(texts.map(normaliseText))]),
);

type Verdict = 'source' | 'heading' | 'allowed' | 'prose' | 'missing';

function verdict(span: QuotedSpan, page: string): Verdict {
  if (corpusHas(corpus, span.text)) return 'source';
  if (span.kind === 'quoted' && headings.has(span.text)) return 'heading';
  if (allowed.has(span.text)) return 'allowed';
  if (span.kind === 'lead-in' && proseLeadIns.get(page)?.has(span.text)) return 'prose';
  return 'missing';
}

const checked = pages.flatMap((page) =>
  page.spans.map((span) => ({
    ...span,
    file: page.file,
    page: page.key,
    verdict: verdict(span, page.key),
  })),
);

describe('help pages quote UI text that still exists', () => {
  it('every bold or quoted label is in the source, a help heading, or the allow-list', () => {
    const missing = checked
      .filter((span) => span.verdict === 'missing')
      .map((span) => `${span.file}:${span.line} ${span.kind} "${span.text}"`);
    expect(
      missing,
      'A help page quotes text the source no longer has. Either the label was renamed: ' +
        'update the help page in the same PR (see docs/HELP_IMPACT_REVIEW.md). Or it is not ' +
        'UI text: add it to apps/web/src/app/docs/docs-quoted-strings.allowlist.ts, under ' +
        'ALLOWED_QUOTES with a reason, or under PROSE_LEAD_INS when it is a lead-in.',
    ).toEqual([]);
  });

  it('has no allow-list entry that no page quotes any more, and no duplicate', () => {
    const quoted = new Set(checked.map((span) => span.text));
    const entries = [...ALLOWED_QUOTES, ...KNOWN_STALE].map((entry) => normaliseText(entry.text));
    const unused = entries.filter((text) => !quoted.has(text));
    expect(unused, 'Remove these allow-list entries: no live help page quotes them.').toEqual([]);
    expect(new Set(entries).size, 'An allow-list entry is listed twice.').toBe(entries.length);
  });

  // An entry the source does vouch for is dead weight, and would hide a rename.
  it('has no allow-list entry the source or a help heading already vouches for', () => {
    const redundant = [...ALLOWED_QUOTES, ...KNOWN_STALE]
      .map((entry) => normaliseText(entry.text))
      .filter((text) => corpusHas(corpus, text) || headings.has(text))
      .sort(compareText);
    expect(redundant, 'Remove these allow-list entries: they now match.').toEqual([]);
  });

  it('keeps the allow-list small enough to maintain', () => {
    expect(ALLOWED_QUOTES.length + KNOWN_STALE.length).toBeLessThanOrEqual(150);
    expect(Object.values(PROSE_LEAD_INS).flat().length).toBeLessThanOrEqual(120);
  });

  // A listed lead-in excuses one page only, and only while that page still opens with it.
  it('has no prose lead-in entry its page no longer opens with, and none the source vouches for', () => {
    const leadIns = new Set(
      checked.filter((span) => span.kind === 'lead-in').map((span) => `${span.page}: ${span.text}`),
    );
    const entries = Object.entries(PROSE_LEAD_INS).flatMap(([page, texts]) =>
      texts.map((text) => ({ page, text: normaliseText(text) })),
    );
    const keys = entries.map((entry) => `${entry.page}: ${entry.text}`);
    expect(
      keys.filter((key) => !leadIns.has(key)),
      'Remove these PROSE_LEAD_INS entries: the page has no such lead-in.',
    ).toEqual([]);
    expect(
      entries.filter((entry) => corpusHas(corpus, entry.text)).map((e) => `${e.page}: ${e.text}`),
      'Remove these PROSE_LEAD_INS entries: they now match the source.',
    ).toEqual([]);
    expect(new Set(keys).size, 'A PROSE_LEAD_INS entry is listed twice.').toBe(keys.length);
  });

  // The review finding on PR #1735: `- **Published.**` is a label, and was once skipped.
  it('checks a label written as a lead-in, so renaming it fails', () => {
    const replies = checked.filter((span) => span.page === 'vendors/replying-to-reviews.md');
    for (const label of ['Published', 'Rejected']) {
      expect(
        replies.filter((span) => span.kind === 'lead-in' && span.text === label),
        label,
      ).toEqual([expect.objectContaining({ verdict: 'source' })]);
    }
    const renamed: QuotedSpan = { kind: 'lead-in', text: 'Published live', line: 1 };
    expect(verdict(renamed, 'vendors/replying-to-reviews.md')).toBe('missing');
    // A listed lead-in is excused on its own page only.
    const prose: QuotedSpan = { kind: 'lead-in', text: 'Not in search', line: 1 };
    expect(verdict(prose, 'trust/agreement-states.md')).toBe('prose');
    expect(verdict(prose, 'vendors/replying-to-reviews.md')).toBe('missing');
    expect(verdict({ ...prose, kind: 'bold' }, 'trust/agreement-states.md')).toBe('missing');
  });
});

describe('the corpus (guard the guard)', () => {
  it('reads the pages and a non-trivial source corpus', () => {
    expect(pageFiles.length).toBeGreaterThanOrEqual(20);
    expect(checked.length).toBeGreaterThanOrEqual(500);
    expect(sourceFiles.length).toBeGreaterThanOrEqual(1000);
    expect(corpus.segmentCount).toBeGreaterThanOrEqual(30_000);
    for (const root of SOURCE_ROOTS) {
      expect(sourceFiles.filter((file) => file.startsWith(root)).length, root).toBeGreaterThan(50);
    }
  });

  it('never reads a help page or a spec into the corpus', () => {
    expect(sourceFiles.filter((file) => /\.(md|spec\.ts)$/.test(file))).toEqual([]);
    expect(sourceFiles.some((file) => file.includes('/content/docs/'))).toBe(false);
    expect(sourceFiles.some((file) => file.includes('/admin/'))).toBe(false);
  });

  it('finds live labels', () => {
    expect(corpusHas(corpus, 'Pending approval')).toBe(true);
    expect(corpusHas(corpus, 'Products built within')).toBe(true);
    expect(corpusHas(corpus, 'Confirmed by both companies')).toBe(true);
    expect(corpusHas(corpus, 'Confirmed by (company), which offers this integration')).toBe(true);
    // An email line, from apps/api.
    expect(corpusHas(corpus, '2 change requests are waiting for your answer')).toBe(true);
  });

  it('fails a made-up label, a renamed one and a short fragment of a real one', () => {
    // Before 2026-12-07, replying-to-reviews.md called the reply chip **Pending**; it reads
    // "Pending approval". Only the operator console says "Pending", and it is not in the corpus.
    expect(corpusHas(corpus, 'Pending')).toBe(false);
    expect(corpusHas(corpus, 'Extensions built within')).toBe(false);
    expect(corpusHas(corpus, 'Approve the quarterly zebra')).toBe(false);
  });
});

describe('extractSpans', () => {
  const page = [
    '---',
    'title: "Not a span"',
    '---',
    '',
    '## Confirmed by **both**',
    '',
    'Choose **Save changes**. The chip reads "Pending approval".',
    '**If we approve it,** you get mail. **Not in search.** It stays.',
    'Code `"quoted"` and [a **link**](/docs/x "title") and curly “Done”.',
    '- **"Saved"** shows, and the label’s **Owner’s   seat**.',
    '```',
    '**Inside fence**',
    '```',
    '## Versions',
    '- [Version 1.1](/v1.1): said "Pending".',
    '## After',
    'Back to **Normal**.',
  ].join('\n');

  it('reads bold and quoted spans from the body only, with line numbers', () => {
    expect(extractSpans(page)).toEqual([
      { kind: 'bold', text: 'Save changes', line: 7 },
      { kind: 'quoted', text: 'Pending approval', line: 7 },
      { kind: 'lead-in', text: 'If we approve it', line: 8 },
      { kind: 'lead-in', text: 'Not in search', line: 8 },
      { kind: 'bold', text: 'link', line: 9 },
      { kind: 'quoted', text: 'Done', line: 9 },
      { kind: 'bold', text: "Owner's seat", line: 10 },
      { kind: 'quoted', text: 'Saved', line: 10 },
      { kind: 'bold', text: 'Normal', line: 17 },
    ]);
  });

  it('reads headings, without the frontmatter', () => {
    expect(headingTexts(page)).toEqual(['Confirmed by both', 'Versions', 'After']);
  });
});

describe('source segments', () => {
  it('reads $localize text with its interpolations as slots, and skips comments', () => {
    const source = [
      '// "Old label" in a comment',
      '/* "Another old label" */',
      'const a = $localize`:@@x.y:Confirmed by ${name}:company:, which offers this integration`;',
      "const b = 'Save changes'; const re = /'/g; const c = \"Pending approval\";",
      'function f(x) { return /"/.test(x) ? `Yes` : `No`; }',
    ].join('\n');
    expect(tsStringLiterals(source)).toEqual([
      `:@@x.y:Confirmed by ${SLOT}, which offers this integration`,
      'Save changes',
      'Pending approval',
      'Yes',
      'No',
    ]);
  });

  it('splits a template at tags and blocks, reads attributes, and keeps inline text whole', () => {
    const segments = textSegments(
      '<button aria-label="Close dialog">Close</button>@if (x) {<p>Read <strong>{{ n }}</strong> rows&nbsp;now</p>}',
    );
    expect(segments).toEqual(
      expect.arrayContaining([
        'Close dialog',
        'Close',
        'Read',
        'rows now',
        `Read ${SLOT} rows now`,
      ]),
    );
    expect(segments.filter((segment) => segment.includes('x)'))).toEqual([]);
  });

  it('reads a tag whose attribute value holds a > (AECI-2464)', () => {
    const html = '<a [attr.href]="n > 0 ? url : null" i18n="@@a">Download JSON</a>';
    expect(sourceSegments('x.html', html)).toContain('Download JSON');
  });

  it('treats an .html file as one template', () => {
    expect(sourceSegments('x.html', '<h2 i18n="@@a" class="b">Pending approval</h2>')).toEqual([
      'Pending approval',
    ]);
  });
});

describe('corpusHas', () => {
  const sample = buildCorpus([
    'Pending approval',
    `${SLOT} confirms this`,
    `Confirmed by ${SLOT}, which offers this integration`,
    `And ${SLOT} more products with missing fields`,
    'Hidden from your public page while we check it. Saving a change ends the hide.',
    'Note to the sender (optional)',
  ]);

  it('matches a whole segment, an interpolation-free run, or a sentence', () => {
    expect(corpusHas(sample, 'Pending approval')).toBe(true);
    expect(corpusHas(sample, 'confirms this')).toBe(true);
    expect(corpusHas(sample, 'Saving a change ends the hide.')).toBe(true);
  });

  it('matches part of a segment only from four words up', () => {
    expect(corpusHas(sample, 'Pending')).toBe(false);
    expect(corpusHas(sample, 'from your public page')).toBe(true);
    expect(corpusHas(sample, 'from your public pag')).toBe(false);
  });

  it('matches placeholders against interpolations, never against other words', () => {
    expect(corpusHas(sample, '(Company) confirms this')).toBe(true);
    expect(corpusHas(sample, 'Confirmed by (your company), which offers this integration')).toBe(
      true,
    );
    expect(corpusHas(sample, 'And N more products')).toBe(true);
    expect(corpusHas(sample, 'And 3 more products with missing fields')).toBe(true);
    expect(corpusHas(sample, 'Note to the sender (optional)')).toBe(true);
    expect(corpusHas(sample, 'Pending (status)')).toBe(false);
    expect(corpusHas(sample, 'Acme confirms this')).toBe(false);
  });

  it('is case-sensitive past the first letter, and normalises quotes and whitespace', () => {
    expect(corpusHas(sample, 'pending approval')).toBe(true);
    expect(corpusHas(sample, 'Pending Approval')).toBe(false);
    expect(corpusHas(buildCorpus(['pending']), 'Pending')).toBe(false);
    expect(corpusHas(buildCorpus(['Owner’s seat']), "Owner's  seat")).toBe(true);
  });
});
