import { describe, expect, it } from 'vitest';

import { htmlToMarkdown } from './html-to-markdown';

const ORIGIN = 'https://www.aecintegrations.com';

function page(main: string, head = ''): string {
  return `<!doctype html><html><head><title>Revit · AEC Integrations</title>
    <link rel="canonical" href="${ORIGIN}/products/revit">
    <meta name="description" content="Revit has 2 integrations.">${head}</head>
    <body><header><a href="/">Home</a> Site header</header>
    <main id="main">${main}</main>
    <footer>Site footer</footer></body></html>`;
}

function body(main: string): string {
  const { markdown } = htmlToMarkdown(page(main), { origin: ORIGIN });
  return markdown.split('---\n').slice(2).join('---\n').trim();
}

describe('htmlToMarkdown (AECI-1433)', () => {
  it('opens with front matter read from the head', () => {
    const copy = htmlToMarkdown(page('<p>Body</p>'), { origin: ORIGIN });
    expect(copy.markdown.startsWith('---\n')).toBe(true);
    expect(copy.markdown).toContain('title: "Revit · AEC Integrations"');
    expect(copy.markdown).toContain(`canonical: "${ORIGIN}/products/revit"`);
    expect(copy.markdown).toContain('description: "Revit has 2 integrations."');
    expect(copy.canonical).toBe(`${ORIGIN}/products/revit`);
    expect(copy.noindex).toBe(false);
  });

  it('converts only <main>', () => {
    const md = body('<p>Body</p>');
    expect(md).toBe('Body');
    expect(md).not.toContain('Site header');
    expect(md).not.toContain('Site footer');
  });

  it('reports a noindex robots meta', () => {
    const html = page('<p>x</p>', '<meta name="robots" content="noindex, follow">');
    expect(htmlToMarkdown(html, { origin: ORIGIN }).noindex).toBe(true);
  });

  it('writes headings, paragraphs and emphasis', () => {
    expect(body('<h1>Revit</h1><p>BIM <strong>authoring</strong> for <em>teams</em>.</p>')).toBe(
      '# Revit\n\nBIM **authoring** for _teams_.',
    );
  });

  it('makes links absolute and drops fragment-only links', () => {
    expect(
      body('<p>See <a href="/vendors/autodesk">Autodesk</a> and <a href="#x">here</a>.</p>'),
    ).toBe(`See [Autodesk](${ORIGIN}/vendors/autodesk) and here.`);
  });

  it('keeps adjacent links apart', () => {
    expect(body('<p><a href="/a">A</a><a href="/b">B</a></p>')).toBe(
      `[A](${ORIGIN}/a) [B](${ORIGIN}/b)`,
    );
  });

  it('writes lists on consecutive lines, nested lists indented', () => {
    expect(
      body(
        '<ul><li>One</li><li>Two<ul><li>Inner</li></ul></li></ul><ol><li>First</li><li>Second</li></ol>',
      ),
    ).toBe('- One\n- Two\n  - Inner\n\n1. First\n2. Second');
  });

  it('keeps a card in a list item on one line, its title bold and linked', () => {
    expect(
      body(
        '<ul><li><a href="/products/navisworks"><h3>Navisworks</h3><p>by Autodesk</p></a></li></ul>',
      ),
    ).toBe(`- [**Navisworks** by Autodesk](${ORIGIN}/products/navisworks)`);
  });

  it('links the first block of a card link that wraps blocks', () => {
    expect(body('<a href="/products/navisworks"><h3>Navisworks</h3><p>by Autodesk</p></a>')).toBe(
      `### [Navisworks](${ORIGIN}/products/navisworks)\n\nby Autodesk`,
    );
  });

  it('writes a table with a header row', () => {
    expect(
      body(
        '<table><thead><tr><th>Data</th><th>Direction</th></tr></thead><tbody><tr><td>Issues</td><td>Both | ways</td></tr></tbody></table>',
      ),
    ).toBe('| Data | Direction |\n| --- | --- |\n| Issues | Both \\| ways |');
  });

  it('writes a definition list as term and value', () => {
    expect(
      body('<dl><dt>Direction</dt><dd>Syncs both ways</dd><dt>Mechanism</dt><dd>API</dd></dl>'),
    ).toBe('- **Direction:** Syncs both ways\n- **Mechanism:** API');
  });

  it('drops interactive chrome, hidden content and data-md-skip', () => {
    const md = body(
      '<p>Kept</p><button>Save</button><form><input name="q"><label>Search</label></form>' +
        '<svg><text>icon</text></svg><img alt="Logo" src="/x.png"><div hidden>Hidden</div>' +
        '<span aria-hidden="true">Decor</span><div data-md-skip>Chrome</div>' +
        '<script>alert(1)</script><style>p{}</style>',
    );
    expect(md).toBe('Kept');
  });

  // AECI-2670: "Show more" marks its collapsed rows `hidden="until-found"`, and the copy
  // must hold every row the page holds. Plain `hidden` is chrome and stays out.
  it('keeps every row of a list collapsed behind "Show more"', () => {
    const rows = Array.from({ length: 9 }, (_, i) => {
      const hidden = i >= 6 ? ' hidden="until-found"' : '';
      return `<li${hidden}><a href="/products/claude/integrations/p${i}"><h4>P${i}</h4></a></li>`;
    });
    const md = body(
      `<h3>Productivity</h3><ul>${rows.join('')}</ul><button>Show 3 more</button>` +
        '<div hidden role="dialog">Menu</div><div hidden="hidden">Panel</div>',
    );
    expect(md.match(/\/products\/claude\/integrations\/p\d/g)).toHaveLength(9);
    expect(md).toContain(`- [**P8**](${ORIGIN}/products/claude/integrations/p8)`);
    expect(md).not.toMatch(/Show 3 more|Menu|Panel/);
  });

  it('keeps the wide-screen half of a responsive pair', () => {
    expect(
      body(
        '<div class="hidden lg:block"><p>Wide</p></div><div class="block lg:hidden"><p>Narrow</p></div>',
      ),
    ).toBe('Wide');
  });

  it('escapes Markdown syntax in text and keeps sr-only labels', () => {
    expect(body('<p><span class="sr-only">Direction:</span> 2*3 [x] _y_</p>')).toBe(
      'Direction: 2\\*3 \\[x\\] \\_y\\_',
    );
  });

  it('does not put a space before punctuation after an inline boundary', () => {
    expect(body('<h2>All integrations<span class="sr-only">, 2 products</span></h2>')).toBe(
      '## All integrations, 2 products',
    );
  });

  it('fences preformatted text', () => {
    expect(body('<pre><code>a  b\nc</code></pre>')).toBe('```\na  b\nc\n```');
  });
});
