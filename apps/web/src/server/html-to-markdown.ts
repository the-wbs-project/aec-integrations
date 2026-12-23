/**
 * Convert a rendered SSR page into its Markdown copy (AECI-1433,
 * `docs/STAGE_2_5_SPEC.md` §7.3).
 *
 * The copy is made from the page's own HTML, not from the API JSON. The HTML already
 * applies every plan gate, publication floor and caption, so the copy can never show
 * something the page hides, and it matches the page on the same deploy.
 *
 * Only the content of `<main>` is converted. The header, footer and consent band sit
 * outside it. Inside it, interactive chrome is dropped: buttons, forms, inputs, SVG
 * icons, anything `hidden` or `aria-hidden="true"`, and any element a template marks
 * `data-md-skip`. `hidden="until-found"` is the exception: it marks content the page
 * folds away, such as the rows behind "Show more", so it stays in the copy. Images are
 * dropped too: the only images are logos, whose alt text repeats the heading beside them.
 *
 * The output opens with a YAML front-matter block (title, canonical URL, description)
 * read from `<head>`. The keys are machine field names, not prose.
 *
 * A pure function over a string, so it runs in workerd and in plain-Node Vitest alike.
 * `htmlparser2` is a SAX parser: one pass, no DOM.
 */
import { Parser } from 'htmlparser2';

export type MarkdownCopy = {
  /** The Markdown document, front matter included. Ends with one newline. */
  markdown: string;
  /** The page's `<link rel="canonical">` href, or `null` when it has none. */
  canonical: string | null;
  /** True when the page's `<meta name="robots">` carries `noindex`. */
  noindex: boolean;
};

/** Elements whose whole subtree is dropped. */
const SKIPPED_ELEMENTS: ReadonlySet<string> = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'button',
  'form',
  'input',
  'select',
  'textarea',
  'label',
  'dialog',
  'iframe',
  'img',
  'picture',
  'video',
  'audio',
  'canvas',
]);

/** Elements that start and end a block of text. */
const BLOCK_ELEMENTS: ReadonlySet<string> = new Set([
  'address',
  'article',
  'aside',
  'details',
  'div',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'header',
  'hgroup',
  'main',
  'nav',
  'p',
  'section',
  'summary',
]);

const HEADING = /^h([1-6])$/;

type ListFrame = { ordered: boolean; next: number };
type InlineMark = { tag: string; start: number; href?: string };
type TableState = { rows: string[][]; row: string[] | null; cell: string | null };

function attr(attrs: Record<string, string>, name: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : undefined;
}

function isSkipped(name: string, attrs: Record<string, string>): boolean {
  if (SKIPPED_ELEMENTS.has(name)) return true;
  // `until-found` is folded content a reader can still find, not hidden chrome (AECI-2670).
  const hidden = attr(attrs, 'hidden');
  if (hidden !== undefined && hidden.toLowerCase() !== 'until-found') return true;
  if (attr(attrs, 'aria-hidden') === 'true') return true;
  if (attr(attrs, 'data-md-skip') !== undefined) return true;
  // A responsive pair renders the same content twice: `hidden lg:block` from a
  // breakpoint up, `block lg:hidden` below it. The copy keeps the wide-screen one.
  if (
    (attr(attrs, 'class') ?? '').split(/\s+/).some((c) => /^(?:sm|md|lg|xl|2xl):hidden$/.test(c))
  ) {
    return true;
  }
  return false;
}

/** Escape the characters that would turn plain text into Markdown syntax. */
function escapeText(text: string): string {
  return text.replace(/([\\`*_[\]<>])/g, '\\$1');
}

function absoluteUrl(href: string, origin: string): string | null {
  const trimmed = href.trim();
  if (trimmed === '' || trimmed.startsWith('#') || /^javascript:/i.test(trimmed)) return null;
  try {
    return new URL(trimmed, origin).toString();
  } catch {
    return null;
  }
}

function yamlString(value: string): string {
  // A JSON string is a valid YAML double-quoted scalar.
  return JSON.stringify(value);
}

/**
 * Convert one rendered page. `origin` resolves relative links (`https://www.…`), so
 * every link in the copy is absolute.
 */
export function htmlToMarkdown(html: string, options: { origin: string }): MarkdownCopy {
  const { origin } = options;

  // ── Head state ──
  let inTitle = false;
  let title = '';
  let canonical = null as string | null;
  let description = null as string | null;
  let noindex = false;

  // ── Body state ──
  let mainDepth = 0; // > 0 while inside <main>
  let skipDepth = 0; // > 0 while inside a dropped subtree
  let preDepth = 0;
  // `item` blocks (list items, definition rows) sit on consecutive lines; every other
  // block is separated by a blank line.
  const blocks: { text: string; item: boolean; endsList?: boolean }[] = [];
  const push = (text: string, item = false): void => {
    blocks.push({ text, item });
  };
  let buffer = '';
  let prefix = '';
  const lists: ListFrame[] = [];
  const marks: InlineMark[] = [];
  // The outermost open link, while it may still wrap a whole block (a card link).
  let pendingLink: (InlineMark & { applied: boolean }) | null = null;
  let liDepth = 0;
  let quoteDepth = 0;
  let table: TableState | null = null;
  let term: string | null = null;

  const listIndent = (): string => '  '.repeat(Math.max(0, lists.length - 1));

  /** End the current block of text and push it to the output. */
  const flush = (): void => {
    let text = buffer
      .replace(/[ \t]+\n/g, '\n')
      .replace(/ {2,}/g, ' ')
      .replace(/ ([,.;:!?)])/g, '$1')
      .trim();
    buffer = '';
    const linkStart = pendingLink?.start ?? -1;
    for (const mark of marks) mark.start = 0;
    if (text === '') return;
    const blockPrefix = prefix;
    prefix = '';
    if (pendingLink && !pendingLink.applied && linkStart === 0) {
      // A card link wraps blocks (`<a><h3>Name</h3><p>…</p></a>`): link its first block.
      text = `[${text}](${pendingLink.href})`;
      pendingLink.applied = true;
    }
    const quote = '> '.repeat(quoteDepth);
    const lines = text.split('\n').map((line, i) => {
      if (i === 0) return `${quote}${blockPrefix}${line}`;
      return `${quote}${' '.repeat(blockPrefix.length)}${line}`;
    });
    push(lines.join('\n'), /^\s*(?:- |\d+\. )/.test(blockPrefix));
  };

  const append = (text: string): void => {
    if (table?.cell != null) {
      table.cell += text;
      return;
    }
    buffer += text;
  };

  /**
   * Inline siblings with no whitespace between them (chips, a count beside a label)
   * would glue together. A link or `span` boundary adds a space unless one is there.
   */
  const softBreak = (): void => {
    const text = table?.cell != null ? table.cell : buffer;
    if (text !== '' && !/\s$/.test(text)) append(' ');
  };

  const currentText = (): string => (table?.cell != null ? table.cell : buffer);

  /** Wrap the text written since `start` in `before` + `after`, if any was written. */
  const wrapSince = (start: number, before: string, after: string): boolean => {
    const text = currentText();
    const inner = text.slice(start);
    if (inner.trim() === '') return false;
    const lead = inner.match(/^\s*/)?.[0] ?? '';
    const trail = inner.match(/\s*$/)?.[0] ?? '';
    const wrapped = `${text.slice(0, start)}${lead}${before}${inner.trim()}${after}${trail}`;
    if (table?.cell != null) table.cell = wrapped;
    else buffer = wrapped;
    return true;
  };

  const parser = new Parser(
    {
      onopentag(name, attrs) {
        if (mainDepth === 0) {
          if (name === 'title') inTitle = true;
          if (name === 'link' && (attr(attrs, 'rel') ?? '').split(/\s+/).includes('canonical')) {
            canonical = attr(attrs, 'href') ?? null;
          }
          if (name === 'meta') {
            const metaName = (attr(attrs, 'name') ?? '').toLowerCase();
            const content = attr(attrs, 'content') ?? '';
            if (metaName === 'description') description = content;
            if (metaName === 'robots' && /\bnoindex\b/i.test(content)) noindex = true;
          }
          if (name === 'main') mainDepth = 1;
          return;
        }
        mainDepth++;
        if (skipDepth > 0) {
          skipDepth++;
          return;
        }
        if (isSkipped(name, attrs)) {
          skipDepth = 1;
          return;
        }

        const heading = HEADING.exec(name);
        if (table && (name === 'tr' || name === 'td' || name === 'th')) {
          if (name === 'tr') table.row = [];
          else table.cell = '';
          return;
        }
        if (table?.cell != null) {
          // Inside a cell everything stays inline.
          if (name === 'br') table.cell += ' ';
          if (name === 'a') {
            const href = absoluteUrl(attr(attrs, 'href') ?? '', origin);
            if (href) marks.push({ tag: 'a', start: table.cell.length, href });
          }
          return;
        }
        if (liDepth > 0 && (heading || BLOCK_ELEMENTS.has(name))) {
          // Inside a list item everything stays on the item's line. A heading there
          // (a card title) reads as bold.
          append(' ');
          if (heading) marks.push({ tag: name, start: currentText().length });
        } else if (heading) {
          flush();
          prefix = `${'#'.repeat(Number(heading[1]))} `;
        } else if (name === 'ul' || name === 'ol') {
          flush();
          lists.push({ ordered: name === 'ol', next: Number(attr(attrs, 'start') ?? 1) || 1 });
        } else if (name === 'li') {
          flush();
          liDepth++;
          const list = lists[lists.length - 1];
          const marker = list?.ordered ? `${list.next++}. ` : '- ';
          prefix = `${listIndent()}${marker}`;
        } else if (name === 'table') {
          flush();
          table = { rows: [], row: null, cell: null };
        } else if (name === 'dt' || name === 'dd') {
          flush();
        } else if (name === 'blockquote') {
          flush();
          quoteDepth++;
        } else if (name === 'pre') {
          flush();
          preDepth++;
        } else if (name === 'hr') {
          flush();
          push('---');
        } else if (name === 'br') {
          append('\n');
        } else if (BLOCK_ELEMENTS.has(name)) {
          // A block inside a list item continues that item's text.
          if (prefix === '') flush();
        } else if (name === 'a') {
          softBreak();
          const href = absoluteUrl(attr(attrs, 'href') ?? '', origin);
          if (href) {
            const mark = { tag: 'a', start: currentText().length, href };
            marks.push(mark);
            if (!pendingLink) {
              pendingLink = Object.assign(mark, { applied: false });
            }
          } else {
            marks.push({ tag: 'a', start: -1 });
          }
        } else if (name === 'span') {
          softBreak();
        } else if (name === 'strong' || name === 'b') {
          marks.push({ tag: name, start: currentText().length });
        } else if (name === 'em' || name === 'i') {
          marks.push({ tag: name, start: currentText().length });
        } else if (name === 'code' && preDepth === 0) {
          marks.push({ tag: name, start: currentText().length });
        }
      },

      ontext(text) {
        if (mainDepth === 0) {
          if (inTitle) title += text;
          return;
        }
        if (skipDepth > 0) return;
        if (preDepth > 0) {
          append(text);
          return;
        }
        const collapsed = text.replace(/\s+/g, ' ');
        if (collapsed === '') return;
        append(escapeText(collapsed));
      },

      onclosetag(name) {
        if (mainDepth === 0) {
          if (name === 'title') inTitle = false;
          return;
        }
        mainDepth--;
        if (mainDepth === 0) {
          flush();
          return;
        }
        if (skipDepth > 0) {
          skipDepth--;
          return;
        }

        if (table) {
          if (name === 'td' || name === 'th') {
            const cell = (table.cell ?? '').replace(/\s+/g, ' ').trim().replace(/\|/g, '\\|');
            table.row?.push(cell);
            table.cell = null;
            return;
          }
          if (name === 'tr') {
            if (table.row && table.row.some((c) => c !== '')) table.rows.push(table.row);
            table.row = null;
            return;
          }
          if (name === 'table') {
            const rows = table.rows;
            table = null;
            if (rows.length > 0) {
              const width = Math.max(...rows.map((r) => r.length));
              const pad = (r: string[]) => [...r, ...Array(width - r.length).fill('')];
              const line = (r: string[]) => `| ${pad(r).join(' | ')} |`;
              push(
                [
                  line(rows[0]),
                  `| ${Array(width).fill('---').join(' | ')} |`,
                  ...rows.slice(1).map(line),
                ].join('\n'),
              );
            }
            return;
          }
          if (table.cell == null) return;
        }

        if (liDepth > 0 && HEADING.test(name)) {
          const index = marks.map((m) => m.tag).lastIndexOf(name);
          if (index !== -1) wrapSince(marks.splice(index, 1)[0].start, '**', '**');
          append(' ');
        } else if (liDepth > 0 && BLOCK_ELEMENTS.has(name)) {
          append(' ');
        } else if (name === 'li') {
          flush();
          liDepth = Math.max(0, liDepth - 1);
        } else if (HEADING.test(name)) {
          flush();
        } else if (name === 'ul' || name === 'ol') {
          flush();
          lists.pop();
          // Two lists in a row must not run together into one.
          const last = blocks[blocks.length - 1];
          if (lists.length === 0 && last) last.endsList = true;
        } else if (name === 'dt') {
          term = buffer.replace(/\s+/g, ' ').trim();
          buffer = '';
        } else if (name === 'dd') {
          const value = buffer.replace(/\s+/g, ' ').trim();
          buffer = '';
          if (term || value) push(term ? `- **${term}:** ${value}`.trimEnd() : `- ${value}`, true);
        } else if (name === 'dl') {
          term = null;
        } else if (name === 'blockquote') {
          flush();
          quoteDepth = Math.max(0, quoteDepth - 1);
        } else if (name === 'pre') {
          const code = buffer.replace(/^\n+|\n+$/g, '');
          buffer = '';
          preDepth = Math.max(0, preDepth - 1);
          if (code !== '') push(`\`\`\`\n${code}\n\`\`\``);
        } else if (BLOCK_ELEMENTS.has(name)) {
          if (prefix === '') flush();
        } else if (name === 'span') {
          softBreak();
        } else if (
          name === 'a' ||
          name === 'strong' ||
          name === 'b' ||
          name === 'em' ||
          name === 'i' ||
          name === 'code'
        ) {
          const index = marks.map((m) => m.tag).lastIndexOf(name);
          if (index === -1) return;
          const [mark] = marks.splice(index, 1);
          if (name === 'a') {
            const applied = pendingLink === mark && pendingLink.applied;
            if (mark.href && mark.start >= 0 && !applied) {
              wrapSince(mark.start, '[', `](${mark.href})`);
            }
            if (pendingLink === mark) pendingLink = null;
            softBreak();
          } else if (name === 'strong' || name === 'b') {
            wrapSince(mark.start, '**', '**');
          } else if (name === 'em' || name === 'i') {
            wrapSince(mark.start, '_', '_');
          } else {
            wrapSince(mark.start, '`', '`');
          }
        }
      },
    },
    { decodeEntities: true, lowerCaseTags: true },
  );
  parser.write(html);
  parser.end();

  const front: string[] = ['---'];
  const cleanTitle = title.replace(/\s+/g, ' ').trim();
  if (cleanTitle) front.push(`title: ${yamlString(cleanTitle)}`);
  if (canonical) front.push(`canonical: ${yamlString(canonical)}`);
  if (description)
    front.push(`description: ${yamlString(description.replace(/\s+/g, ' ').trim())}`);
  front.push('---');

  let body = '';
  blocks.forEach((block, i) => {
    const prev = blocks[i - 1];
    if (prev) body += block.item && prev.item && !prev.endsList ? '\n' : '\n\n';
    body += block.text;
  });
  return {
    markdown: `${front.join('\n')}\n\n${body}\n`,
    canonical,
    noindex,
  };
}
