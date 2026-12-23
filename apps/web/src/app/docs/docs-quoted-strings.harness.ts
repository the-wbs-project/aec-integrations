/**
 * AECI-2441: the extraction and matching helpers behind
 * `docs-quoted-strings.spec.ts`. The rules are documented in that spec's
 * header; this file is the mechanics.
 *
 *   - `extractSpans` reads one help page and returns its **bold** and
 *     "double-quoted" spans with their line numbers.
 *   - `sourceSegments` reads one source file and returns the UI text it can
 *     render: the contents of its string and template literals, split at
 *     tags, interpolations and ICU braces, plus attribute values in templates.
 *   - `buildCorpus` indexes those segments, and `corpusHas` decides whether a
 *     span is still UI text.
 *
 * Test helper, not a spec: `*.harness.ts`, so no runner collects it and the app
 * build excludes it (`tsconfig.app.json`).
 */

/** Marks an interpolation in a source segment: `${x}`, `{{ x }}`, `{$X}`. */
export const SLOT = '\uE000';

/**
 * Every kind is checked. A `lead-in` is a bold span that ends in its own
 * punctuation: a paragraph or list item's opening phrase. It can be a label
 * (`**Published.**`) or the page's own words (`**If we approve it,**`). Only a
 * lead-in can be excused by `PROSE_LEAD_INS`.
 */
export type SpanKind = 'bold' | 'quoted' | 'lead-in';

export interface QuotedSpan {
  readonly kind: SpanKind;
  /** Normalised text, see `normaliseText`. */
  readonly text: string;
  /** 1-based line in the `.md` file. */
  readonly line: number;
}

/**
 * One whitespace form, straight quotes and apostrophes, no trailing sentence
 * punctuation. Applied to both sides, so a page's `'` matches the code's `’`.
 */
export function normaliseText(text: string): string {
  return text
    .replace(/[\u2018\u2019\u201B\u2032]/g, "'")
    .replace(/[\u201C\u201D\u201F\u2033]/g, '"')
    .replace(/[\s\u00A0\u202F]+/g, ' ')
    .trim()
    .replace(/[.,;:]+$/, '')
    .trim();
}

/** The line text a span is taken from: no code, no link targets, no images. */
function proseOf(line: string): string {
  return line
    .replace(/`[^`]*`/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/<https?:[^>]*>/g, ' ')
    .replace(/https?:\/\/\S+/g, ' ');
}

const BOLD = /\*\*(?=\S)(.+?)(?<=\S)\*\*/g;
const QUOTED = /"([^"\n]+)"|\u201C([^\u201D\n]+)\u201D/g;
const WHOLLY_QUOTED = /^["\u201C].*["\u201D][.,;:]?$/;
const HEADING = /^(#{1,6})\s+(.*?)\s*(?:\{#[\w-]+\})?\s*$/;

interface BodyLine {
  readonly line: number;
  readonly text: string;
}

/**
 * The body lines of a help page that spans are read from, and its heading
 * texts. Skips the frontmatter, fenced code and the `## Versions` section,
 * whose lines describe earlier versions of the page and so quote labels that
 * no longer exist on purpose.
 */
function readPage(markdown: string): { body: BodyLine[]; headings: string[] } {
  const lines = markdown.split('\n');
  const body: BodyLine[] = [];
  const headings: string[] = [];
  let index = 0;
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((line, i) => i > 0 && line.trim() === '---');
    index = end === -1 ? lines.length : end + 1;
  }
  let fence: string | undefined;
  let inVersions = false;
  for (; index < lines.length; index++) {
    const raw = lines[index] ?? '';
    const fenceMark = /^\s*(```|~~~)/.exec(raw)?.[1];
    if (fence) {
      if (fenceMark === fence) fence = undefined;
      continue;
    }
    if (fenceMark) {
      fence = fenceMark;
      continue;
    }
    const heading = HEADING.exec(raw);
    if (heading) {
      const text = heading[2] ?? '';
      if ((heading[1] ?? '').length <= 2) inVersions = text === 'Versions';
      headings.push(normaliseText(text.replace(/\*\*|`/g, '')));
      continue;
    }
    if (!inVersions) body.push({ line: index + 1, text: proseOf(raw) });
  }
  return { body, headings };
}

/**
 * The bold and double-quoted spans in one help page's body: no frontmatter,
 * fenced or inline code, link targets, heading lines or `## Versions`
 * section. A bold span that is wholly a quotation (`**"Save"**`) is reported
 * once, as quoted.
 */
export function extractSpans(markdown: string): QuotedSpan[] {
  const spans: QuotedSpan[] = [];
  for (const { line, text: prose } of readPage(markdown).body) {
    for (const match of prose.matchAll(BOLD)) {
      const inner = (match[1] ?? '').trim();
      if (WHOLLY_QUOTED.test(inner)) continue;
      const text = normaliseText(inner);
      const kind = /[.,;:]$/.test(inner) ? 'lead-in' : 'bold';
      if (text) spans.push({ kind, text, line });
    }
    for (const match of prose.matchAll(QUOTED)) {
      const text = normaliseText((match[1] ?? match[2] ?? '').replace(/\*\*/g, ''));
      if (text) spans.push({ kind: 'quoted', text, line });
    }
  }
  return spans;
}

/**
 * A help page's heading texts. A quoted span that names a heading ("See
 * "Logos" below") is a cross-reference to a section, not UI text.
 */
export function headingTexts(markdown: string): string[] {
  return readPage(markdown).headings;
}

/**
 * The literal contents of every string and template literal in a TypeScript
 * file, with each `${...}` replaced by `SLOT` and a `$localize` placeholder
 * name (`${who}:company:`) dropped. Comments are skipped, so a comment that
 * quotes an old label cannot keep it alive. A small scanner, not a parser: a
 * `/` after an operator, an opening bracket or a keyword such as `return`
 * starts a regex literal, which is skipped whole.
 */
export function tsStringLiterals(source: string): string[] {
  const out: string[] = [];
  const n = source.length;

  // Reads a template literal starting after its opening backtick; returns the
  // index after the closing backtick.
  const readTemplate = (start: number): number => {
    let j = start;
    let text = '';
    while (j < n) {
      const c = source[j];
      if (c === '\\') {
        text += source[j + 1] ?? '';
        j += 2;
        continue;
      }
      if (c === '`') {
        out.push(text);
        return j + 1;
      }
      if (c === '$' && source[j + 1] === '{') {
        text += SLOT;
        j = skipCode(j + 2, '}');
        // A `$localize` placeholder name: `${who}:company:`.
        const name = /^:[A-Za-z_][\w]*:/.exec(source.slice(j, j + 64));
        if (name) j += name[0].length;
        continue;
      }
      text += c;
      j++;
    }
    out.push(text);
    return j;
  };

  // Walks code until the matching `close` at depth zero, collecting nested
  // literals on the way; returns the index after `close` (or the end).
  const skipCode = (start: number, close: string | undefined): number => {
    let j = start;
    let depth = 0;
    let last = '';
    while (j < n) {
      const c = source[j] ?? '';
      const next = source[j + 1];
      if (c === '/' && next === '/') {
        const end = source.indexOf('\n', j);
        j = end === -1 ? n : end;
        continue;
      }
      if (c === '/' && next === '*') {
        const end = source.indexOf('*/', j + 2);
        j = end === -1 ? n : end + 2;
        continue;
      }
      const regexMayStart =
        last === '' ||
        /[(,=:[!&|?{};+\-*%<>~^]/.test(last) ||
        /\b(?:return|typeof|case|do|else|in|of|yield|await)\s*$/.test(
          source.slice(Math.max(0, j - 12), j),
        );
      if (c === '/' && regexMayStart) {
        j = skipRegex(j + 1);
        last = '/';
        continue;
      }
      if (c === "'" || c === '"') {
        j = readQuoted(j + 1, c);
        last = c;
        continue;
      }
      if (c === '`') {
        j = readTemplate(j + 1);
        last = '`';
        continue;
      }
      if (close !== undefined) {
        if (c === '{') depth++;
        if (c === '}') {
          if (depth === 0) return j + 1;
          depth--;
        }
      }
      if (!/\s/.test(c)) last = c;
      j++;
    }
    return j;
  };

  const readQuoted = (start: number, quote: string): number => {
    let j = start;
    let text = '';
    while (j < n) {
      const c = source[j];
      if (c === '\\') {
        text += source[j + 1] ?? '';
        j += 2;
        continue;
      }
      if (c === quote || c === '\n') {
        out.push(text);
        return j + 1;
      }
      text += c;
      j++;
    }
    out.push(text);
    return j;
  };

  const skipRegex = (start: number): number => {
    let j = start;
    let inClass = false;
    while (j < n) {
      const c = source[j];
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === '\n') return j;
      if (c === '[') inClass = true;
      else if (c === ']') inClass = false;
      else if (c === '/' && !inClass) return j + 1;
      j++;
    }
    return j;
  };

  skipCode(0, undefined);
  return out;
}

/** Tags that sit inside a line of text rather than break it. */
const INLINE_TAG =
  /^<\/?(a|abbr|b|bdi|button|code|em|i|kbd|mark|q|s|small|span|strong|sub|sup|time|u)\b/i;

/** Attributes whose value is code, an id or a class list, never words on screen. */
const NOT_TEXT_ATTRIBUTE =
  /^(?:[[(*#@]|i18n|class$|id$|data-|type$|href$|src$|role$|for$|name$|style$|rel$|target$|aria-(?:hidden|controls|labelledby|describedby)$)/;

/**
 * One tag. A quoted attribute value may hold `<` or `>` (`[attr.x]="n > 0 ? '' : null"`),
 * so quoted values are skipped whole rather than ending the tag early.
 */
const TAG = /<(?:[^<>"]|"[^"]*")*>/g;

/** Splits text into segments: `BREAK` marks a hard boundary. */
const BREAK = '\uE001';

/**
 * The text segments of one literal or template, with `{{ ... }}` and `{$X}`
 * turned into `SLOT`. A literal `{{ ' ' }}` is a space. Text is split at block
 * tags, `{`/`}` (ICU and control-flow blocks) and `@if (...)`-style block
 * openers. Inline tags (`<strong>`, `<span>`, `<a>`, `<button>`) are read
 * both ways: as a split, so a label in its own `<span>` is a whole segment,
 * and as nothing, so a sentence with a bold word in it is one segment too. Attribute values inside tags
 * (`aria-label="..."`) are segments. A `$localize` prefix
 * (`:meaning|description@@id:`) is dropped.
 */
export function textSegments(literal: string): string[] {
  const segments: string[] = [];
  const text = literal
    .replace(/^:[^:]*:/, '')
    .replace(/\{\{\s*(['"])\s*\1\s*\}\}/g, ' ')
    .replace(/\{\{[\s\S]*?\}\}/g, SLOT)
    .replace(/\{\$[A-Z_0-9]+\}/g, SLOT)
    .replace(/&nbsp;|&#160;|&ngsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&rsquo;|&lsquo;/g, "'")
    .replace(/&ldquo;|&rdquo;|&quot;/g, '"')
    .replace(/&middot;/g, '\u00B7')
    .replace(/&hellip;/g, '\u2026')
    .replace(/<!--[\s\S]*?-->/g, BREAK);
  const split = (inline: string) =>
    text
      .replace(TAG, (tag) => {
        if (inline === '' && INLINE_TAG.test(tag)) return '';
        for (const attr of tag.matchAll(/([\w:.@[\]()*#-]+)\s*=\s*"([^"]*)"/g)) {
          if (!NOT_TEXT_ATTRIBUTE.test(attr[1] ?? '')) segments.push(attr[2] ?? '');
        }
        return BREAK;
      })
      .split(/[{}\uE001]|@(?:if|else if|else|for|switch|case|default|empty|defer)\b[^{]*/);
  segments.push(...split(BREAK));
  if (new RegExp(TAG.source).test(text)) segments.push(...split(''));
  // Words, or interpolations joined by literal text ("${SLOT} · ${SLOT}").
  return [...new Set(segments.map(normaliseText))].filter(
    (segment) => /[A-Za-z]/.test(segment) || /\uE000.*[^\s\uE000].*\uE000/.test(segment),
  );
}

/** Every UI text segment one source file holds. `.html` is a template whole. */
export function sourceSegments(file: string, source: string): string[] {
  const literals = file.endsWith('.html') ? [source] : tsStringLiterals(source);
  return literals.flatMap(textSegments);
}

export interface QuotedStringsCorpus {
  /** Whole segments, the literal runs between their slots, and their sentences. */
  readonly whole: ReadonlySet<string>;
  /** Every segment, one per line, for the word-run and placeholder searches. */
  readonly joined: string;
  readonly segmentCount: number;
}

/** Indexes the segments for `corpusHas`. */
export function buildCorpus(segments: Iterable<string>): QuotedStringsCorpus {
  const whole = new Set<string>();
  const all: string[] = [];
  const add = (value: string) => {
    const text = normaliseText(value);
    if (text) whole.add(text);
  };
  for (const segment of segments) {
    const text = normaliseText(segment);
    all.push(text);
    add(text);
    for (const piece of text.split(SLOT)) add(piece);
    for (const sentence of text.split(/(?<=[.!?])\s+(?=[A-Z"'])/)) add(sentence);
  }
  return { whole, joined: `\n${all.join('\n')}\n`, segmentCount: all.length };
}

/** Words of a span counted for the partial-match rule. */
function wordCount(text: string): number {
  return text.split(' ').filter((word) => word !== '').length;
}

/**
 * The placeholder convention. In a page's span:
 *
 *   - a parenthesised run of one to three words, `(company)`, `(a company)`,
 *     `(Company)`, `(date)`, `(your company)`, stands for an interpolation;
 *   - a bare `N` or `x` stands for a number;
 *   - a number, `2` or `12`, is an example value.
 *
 * Each matches an interpolation in the source (`${...}`, `{{ ... }}`,
 * `{$X}`) or its own literal text, never other words.
 */
const PLACEHOLDER = /\([A-Za-z]+(?: [A-Za-z]+){0,2}\)|\b[Nx]\b|\b\d+\b/;

/** Spans at least this long may match a run of words inside a longer segment. */
export const PARTIAL_MATCH_MIN_WORDS = 4;

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Whether the corpus still holds `span`:
 *
 *   1. it equals a whole segment, a literal run between a segment's slots, or
 *      one sentence of a segment; or
 *   2. with each placeholder standing for a source slot or itself, it equals
 *      a whole segment, give or take trailing punctuation; or
 *   3. it has `PARTIAL_MATCH_MIN_WORDS` or more words and appears inside a
 *      segment at word boundaries, placeholders as in 2 (a page quoting part
 *      of a long message).
 *
 * A short span never matches part of a segment, so "Pending" does not match
 * "Pending approval". Case matters, except that a page may lower-case a
 * label's first letter mid-sentence ("the **phone number**" matches "Phone
 * number"). Never the other way: "Pending" does not match the status value
 * `'pending'`.
 */
export function corpusHas(corpus: QuotedStringsCorpus, span: string): boolean {
  const text = normaliseText(span);
  const first = text.charAt(0);
  const upper = first.toUpperCase();
  return matches(corpus, text) || (upper !== first && matches(corpus, upper + text.slice(1)));
}

function matches(corpus: QuotedStringsCorpus, text: string): boolean {
  if (corpus.whole.has(text)) return true;
  const partial = wordCount(text) >= PARTIAL_MATCH_MIN_WORDS;
  if (!partial && !PLACEHOLDER.test(text)) return false;
  const body = text
    .split(new RegExp(`(${PLACEHOLDER.source})`))
    .map((part, i) => (i % 2 === 1 ? `(?:${SLOT}|${escapeRegex(part)})` : escapeRegex(part)))
    .join('');
  const pattern = partial
    ? `(?<![A-Za-z0-9'])${body}(?![A-Za-z0-9'])`
    : `(?<=\\n)${body}[.,;:]*(?=\\n)`;
  return new RegExp(pattern).test(corpus.joined);
}
