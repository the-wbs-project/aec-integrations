/**
 * The test page's helpers (`public/chat-render.js`, AECI-2556), run under Node the way the page
 * runs them: as a classic script that sets `ChatRender` on its global.
 */
import { runInNewContext } from 'node:vm';

import { describe, expect, it } from 'vitest';

import source from '../../public/chat-render.js?raw';

type Cost = {
  known: boolean;
  answerKnown: boolean;
  gateKnown: boolean;
  checkKnown: boolean;
  modelUsd: number;
  gateUsd: number;
  checkUsd: number;
  totalUsd: number;
  tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
};

type ChatRender = {
  renderMarkdown(text: string): string;
  answerCost(usage: unknown, gate: unknown, checks: unknown[], noAnswer?: boolean): Cost;
  addCosts(costs: Cost[]): Cost;
  formatUsd(value: number): string;
};

function load(): ChatRender {
  const sandbox: { ChatRender?: ChatRender } = {};
  runInNewContext(source, sandbox);
  return sandbox.ChatRender!;
}

const { renderMarkdown: md, answerCost, addCosts, formatUsd } = load();

describe('renderMarkdown: the forms the answers use', () => {
  it('renders a pipe table', () => {
    const html = md(
      ['| Product | Integrates |', '|---|:---:|', '| Procore | **Yes** |', '| Sage | No |'].join(
        '\n',
      ),
    );
    expect(html).toBe(
      '<table><thead><tr><th>Product</th><th>Integrates</th></tr></thead>' +
        '<tbody><tr><td>Procore</td><td><strong>Yes</strong></td></tr>' +
        '<tr><td>Sage</td><td>No</td></tr></tbody></table>',
    );
  });

  it('renders bold, italic and inline code', () => {
    expect(md('A **bold** and *quiet* `slug-1` word')).toBe(
      '<p>A <strong>bold</strong> and <em>quiet</em> <code>slug-1</code> word</p>',
    );
  });

  it('leaves snake_case and a lone star alone', () => {
    expect(md('use data_object and 5 * 3')).toBe('<p>use data_object and 5 * 3</p>');
  });

  it('renders bulleted and numbered lists', () => {
    expect(md('- one\n- **two**')).toBe('<ul><li>one</li><li><strong>two</strong></li></ul>');
    expect(md('1. first\n2. second')).toBe('<ol><li>first</li><li>second</li></ol>');
  });

  it('renders headings below the page title, paragraphs and rules', () => {
    expect(md('## Options\n\nFirst line\nsecond line\n\n---')).toBe(
      '<h4>Options</h4><p>First line<br>second line</p><hr>',
    );
  });

  it('renders an http(s) link that opens in a new tab', () => {
    expect(md('See [Procore](https://www.aecintegrations.com/products/procore).')).toBe(
      '<p>See <a href="https://www.aecintegrations.com/products/procore" target="_blank" ' +
        'rel="noopener noreferrer">Procore</a>.</p>',
    );
  });

  it('renders a code span inside a link label', () => {
    expect(md('See [the `get_pair` page](https://x.com/a).')).toBe(
      '<p>See <a href="https://x.com/a" target="_blank" rel="noopener noreferrer">' +
        'the <code>get_pair</code> page</a>.</p>',
    );
  });

  it('renders a code span inside an unlinked label', () => {
    expect(md('[run `x`](javascript:void)')).toBe('<p>run <code>x</code></p>');
  });

  it('renders fenced code as escaped text', () => {
    expect(md('```\n<b>x</b>\n```')).toBe('<pre><code>&lt;b&gt;x&lt;/b&gt;</code></pre>');
  });
});

describe('renderMarkdown: model text is sanitised', () => {
  it('escapes HTML in text, so no tag the model writes is markup', () => {
    const html = md('<img src=x onerror=alert(1)> <script>alert(1)</script> **<b>x</b>**');
    expect(html).not.toMatch(/<img|<script|<b>/);
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;');
    expect(html).toContain('<strong>&lt;b&gt;x&lt;/b&gt;</strong>');
  });

  it.each([
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '//evil.example/x',
    'vbscript:x',
  ])('does not link %s', (href) => {
    const html = md(`[click](${href})`);
    expect(html).not.toContain('<a ');
    expect(html).toContain('click');
  });

  it('cannot break out of the href attribute', () => {
    const html = md('[x](https://a.example/"onmouseover="alert(1))');
    expect(html).not.toMatch(/"\s*onmouseover=/);
  });

  it('escapes HTML inside table cells and link labels', () => {
    const html = md('| a |\n|---|\n| <svg onload=x> |\n\n[<i>x</i>](https://a.example)');
    expect(html).not.toMatch(/<svg|<i>/);
  });

  it('keeps a code span in a link label escaped', () => {
    const html = md('[`<img src=x onerror=alert(1)>`](https://a.example)');
    expect(html).not.toMatch(/<img/);
    expect(html).toContain('<code>&lt;img src=x onerror=alert(1)&gt;</code>');
    expect(html).not.toMatch(/[\uE000\uE001]/);
  });

  it('ignores placeholder characters the model sends', () => {
    const html = md('0 [x](https://a.example)');
    expect(html).not.toContain('');
    expect(html).toContain('<a href="https://a.example"');
  });
});

describe('answerCost and addCosts: the figures the page shows', () => {
  const usage = {
    submissionId: 'sub_01',
    model: 'anthropic/claude-sonnet-5.5',
    effort: 'low',
    modelCalls: 2,
    tokens: { input: 13500, output: 750, cacheRead: 11000, cacheWrite: 11000, total: 36250 },
    costUsd: { input: 0.027, output: 0.0075, cacheRead: 0.0011, cacheWrite: 0.0275, total: 0.0631 },
  };
  const gate = { ran: true, inputTokens: 400, costUsd: 0.0000152 };
  const checks = [{ checker: 'clef', costUsd: 0.0004 }];

  it('adds the gate and the accuracy check to the model cost', () => {
    const cost = answerCost(usage, gate, checks);
    expect(cost.known).toBe(true);
    expect(cost.modelUsd).toBe(0.0631);
    expect(cost.gateUsd).toBe(0.0000152);
    expect(cost.checkUsd).toBe(0.0004);
    expect(cost.totalUsd).toBeCloseTo(0.0635152, 12);
    expect(cost.tokens).toEqual({ input: 13500, output: 750, cacheRead: 11000, cacheWrite: 11000 });
  });

  it('is not known until the usage arrives, and ignores a check with no cost', () => {
    const cost = answerCost(null, gate, [{ costUsd: null }]);
    expect(cost.known).toBe(false);
    expect(cost.totalUsd).toBe(0.0000152);
  });

  it('keeps a running conversation total, refusals included', () => {
    // A refusal is complete: it has a gate cost and nothing else.
    const refusal = answerCost(null, gate, [], true);
    expect(refusal.known).toBe(true);
    const total = addCosts([answerCost(usage, gate, checks), answerCost(usage, gate, []), refusal]);
    expect(total.totalUsd).toBeCloseTo(0.0631 * 2 + 0.0000152 * 3 + 0.0004, 12);
    expect(total.tokens.input).toBe(27000);
    expect(total.known).toBe(true);
  });

  it('counts a gate that ran with no reported cost as unknown, not $0', () => {
    const silentGate = { ran: true, inputTokens: null, costUsd: null };
    const answer = answerCost(usage, silentGate, []);
    expect(answer.gateKnown).toBe(false);
    expect(answer.known).toBe(false);
    expect(answer.totalUsd).toBe(0.0631);
    // A refused or rejected send keeps the same rule.
    expect(answerCost(null, silentGate, [], true).known).toBe(false);
    expect(addCosts([answerCost(usage, gate, []), answer]).known).toBe(false);
  });

  it('counts a gate that did not run as a known $0', () => {
    const cost = answerCost(null, { ran: false, inputTokens: null, costUsd: null }, [], true);
    expect(cost.known).toBe(true);
    expect(cost.gateUsd).toBe(0);
  });

  it.each(['timeout', 'call_failed', 'bad_response', 'refused'])(
    'counts a check that reached its model and failed with %s, no cost reported, as unknown',
    (errorType) => {
      const cost = answerCost(usage, gate, [{ verdict: 'error', errorType, costUsd: null }]);
      expect(cost.checkKnown).toBe(false);
      expect(cost.known).toBe(false);
    },
  );

  it('counts a check that passed with no reported cost as unknown', () => {
    expect(
      answerCost(usage, gate, [{ verdict: 'pass', errorType: null, costUsd: null }]).known,
    ).toBe(false);
  });

  it.each(['empty_answer', 'answer_too_long', 'evidence_too_large'])(
    'counts a check that stopped before its model with %s as a known $0',
    (errorType) => {
      const cost = answerCost(usage, gate, [{ verdict: 'error', errorType, costUsd: null }]);
      expect(cost.checkKnown).toBe(true);
      expect(cost.known).toBe(true);
    },
  );

  it('counts an answer whose usage is incomplete after a restart as unknown', () => {
    const cost = answerCost({ ...usage, complete: false }, gate, checks);
    expect(cost.answerKnown).toBe(false);
    expect(cost.known).toBe(false);
    expect(cost.modelUsd).toBe(0.0631);
    expect(answerCost({ ...usage, complete: true }, gate, checks).known).toBe(true);
  });

  it('formats small figures so a gate cost is not shown as zero', () => {
    expect(formatUsd(0.0631)).toBe('$0.0631');
    expect(formatUsd(0.0000152)).toBe('$0.000015');
    expect(formatUsd(0)).toBe('$0.0000');
  });
});

describe('the page source', () => {
  it('cannot end the inline script it is placed in', () => {
    expect(source.toLowerCase()).not.toContain('</script');
    expect(source).not.toContain('<!--');
  });
});
