/*
 * The test page's helpers: a small Markdown renderer and the cost sums (AECI-2556).
 *
 * INTERNAL TEST TOOL, like `index.html`. Plain JavaScript with no build step and no
 * dependency. `src/app.ts` inlines this file into the page at the `CHAT_RENDER` marker, so
 * the page makes no extra request: a `<script src>` could not carry the bearer token used in
 * local development. `src/lib/chat-render.spec.ts` runs it under Node.
 *
 * ── SAFETY ──────────────────────────────────────────────────────────────────────────────────
 * The model's text is escaped FIRST, every character that could open a tag or an attribute.
 * Only then are the few Markdown forms turned into tags this file writes itself. So no tag,
 * attribute or entity in the model's text survives as markup. A link is kept only when its
 * address starts with `http://` or `https://`; any other scheme (`javascript:`, `data:`) is
 * shown as its label, unlinked. Links open in a new tab with `rel="noopener noreferrer"`.
 *
 * ── WHAT IT RENDERS ─────────────────────────────────────────────────────────────────────────
 * Paragraphs, headings, bulleted and numbered lists (one level), pipe tables, fenced code,
 * horizontal rules, and inline bold, italic, code and links. Anything else stays as text.
 */
(function (root) {
  'use strict';

  function escapeHtml(text) {
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  // Placeholders keep code spans and finished links out of the later inline rules. The
  // private-use characters cannot come from escaped text, because the model's text has them
  // stripped first.
  var OPEN = '';
  var CLOSE = '';

  function stripPlaceholders(text) {
    return String(text).replace(/[]/g, '');
  }

  function emphasis(html) {
    return html
      .replace(/\*\*(?=\S)([^*]*?\S)\*\*/g, '<strong>$1</strong>')
      .replace(/__(?=\S)([^_]*?\S)__/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*(?=\S)([^*]*?\S)\*(?![*\w])/g, '$1<em>$2</em>');
  }

  /** One line of model text to safe inline HTML. */
  function renderInline(text) {
    var held = [];
    function hold(html) {
      held.push(html);
      return OPEN + (held.length - 1) + CLOSE;
    }
    var html = escapeHtml(stripPlaceholders(text));
    html = html.replace(/`([^`]+)`/g, function (_, code) {
      return hold('<code>' + code + '</code>');
    });
    html = html.replace(/\[([^\]]+)\]\(([^()\s]+)\)/g, function (_, label, href) {
      // `href` is already escaped, so it cannot close the attribute. Its scheme is read from
      // the decoded form, so an escaped `javascript&#58;` cannot pass for something else.
      var raw = href
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>');
      if (!/^https?:\/\/[^\s]+$/i.test(raw)) return emphasis(label);
      return hold(
        '<a href="' +
          href +
          '" target="_blank" rel="noopener noreferrer">' +
          emphasis(label) +
          '</a>',
      );
    });
    html = emphasis(html);
    // A held link can hold a held code span in its label, so one pass is not enough: restore
    // until no placeholder is left. Each pass opens at least one level, and nesting is never
    // deeper than the number of held pieces, so the loop is bounded.
    var placeholder = /(\d+)/g;
    for (var pass = 0; pass <= held.length && placeholder.test(html); pass++) {
      placeholder.lastIndex = 0;
      html = html.replace(placeholder, function (_, i) {
        return held[Number(i)];
      });
    }
    return html;
  }

  var TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
  var BULLET = /^\s*[-*+]\s+(.*)$/;
  var NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
  var HEADING = /^\s*(#{1,6})\s+(.*?)\s*#*\s*$/;
  var RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
  var FENCE = /^\s*```/;

  function cells(line) {
    var trimmed = line.trim();
    if (trimmed.charAt(0) === '|') trimmed = trimmed.slice(1);
    if (trimmed.charAt(trimmed.length - 1) === '|') trimmed = trimmed.slice(0, -1);
    return trimmed.split('|').map(function (cell) {
      return cell.trim();
    });
  }

  function isTableStart(lines, i) {
    return (
      lines[i].indexOf('|') !== -1 && i + 1 < lines.length && TABLE_RULE.test(lines[i + 1])
    );
  }

  /** Model text to safe HTML. */
  function renderMarkdown(text) {
    var lines = String(text == null ? '' : text)
      .replace(/\r\n?/g, '\n')
      .split('\n');
    var out = [];
    var paragraph = [];

    function flush() {
      if (paragraph.length) out.push('<p>' + paragraph.map(renderInline).join('<br>') + '</p>');
      paragraph = [];
    }

    var i = 0;
    while (i < lines.length) {
      var line = lines[i];

      if (FENCE.test(line)) {
        flush();
        var code = [];
        i++;
        while (i < lines.length && !FENCE.test(lines[i])) code.push(lines[i++]);
        i++; // the closing fence, or the end while it is still streaming
        out.push('<pre><code>' + escapeHtml(stripPlaceholders(code.join('\n'))) + '</code></pre>');
        continue;
      }

      if (!line.trim()) {
        flush();
        i++;
        continue;
      }

      var heading = HEADING.exec(line);
      if (heading) {
        flush();
        var level = Math.min(6, heading[1].length + 2);
        out.push('<h' + level + '>' + renderInline(heading[2]) + '</h' + level + '>');
        i++;
        continue;
      }

      if (RULE.test(line)) {
        flush();
        out.push('<hr>');
        i++;
        continue;
      }

      if (isTableStart(lines, i)) {
        flush();
        var head = cells(line);
        var table = '<table><thead><tr>';
        head.forEach(function (cell) {
          table += '<th>' + renderInline(cell) + '</th>';
        });
        table += '</tr></thead><tbody>';
        i += 2;
        while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') !== -1) {
          var row = cells(lines[i]);
          table += '<tr>';
          for (var c = 0; c < head.length; c++) {
            table += '<td>' + renderInline(row[c] || '') + '</td>';
          }
          table += '</tr>';
          i++;
        }
        out.push(table + '</tbody></table>');
        continue;
      }

      var listRule = BULLET.test(line) ? BULLET : NUMBERED.test(line) ? NUMBERED : null;
      if (listRule) {
        flush();
        var tag = listRule === BULLET ? 'ul' : 'ol';
        var items = [];
        while (i < lines.length && listRule.test(lines[i])) {
          items.push('<li>' + renderInline(listRule.exec(lines[i])[1]) + '</li>');
          i++;
        }
        out.push('<' + tag + '>' + items.join('') + '</' + tag + '>');
        continue;
      }

      paragraph.push(line);
      i++;
    }
    flush();
    return out.join('');
  }

  // ── Cost ─────────────────────────────────────────────────────────────────────────────────

  function num(value) {
    return typeof value === 'number' && isFinite(value) ? value : 0;
  }

  // A check that stopped before it called its model costs nothing. Any other check called it,
  // so a check with no reported cost there has an unknown cost, not a zero one.
  var CHECK_ERRORS_BEFORE_THE_CALL = ['empty_answer', 'answer_too_long', 'evidence_too_large'];

  function costReported(value) {
    return typeof value === 'number' && isFinite(value);
  }

  function checkCostKnown(check) {
    if (!check) return true;
    if (costReported(check.costUsd)) return true;
    return (
      check.verdict === 'error' && CHECK_ERRORS_BEFORE_THE_CALL.indexOf(check.errorType) !== -1
    );
  }

  /**
   * One answer's cost from the three figures the page receives:
   *   usage  - `metadata.usage` on the answer (the agent's usage record, `AnswerUsage`)
   *   gate   - the `X-Chat-Gate-Usage` header on the send (`GateUsage`)
   *   checks - the `results` of `POST /check` (`AccuracyCheckResult[]`)
   *   noAnswer - true for a send that never reached the model (refused or rejected), so no
   *              usage is coming
   * `known` is false while any part is missing or unreported:
   *   - the answer's usage has not arrived, or it is `complete: false` (the agent restarted
   *     mid-answer, so a summarizing call before the restart may be missing);
   *   - the gate ran but reported no cost;
   *   - a check called its model but reported no cost.
   * An unknown part adds nothing to the sums, so `totalUsd` is then a lower bound.
   */
  function answerCost(usage, gate, checks, noAnswer) {
    var tokens = (usage && usage.tokens) || {};
    var model = usage && usage.costUsd ? num(usage.costUsd.total) : 0;
    var gateUsd = gate ? num(gate.costUsd) : 0;
    var checkUsd = (checks || []).reduce(function (sum, check) {
      return sum + num(check && check.costUsd);
    }, 0);
    var answerKnown = !!noAnswer || (!!usage && usage.complete !== false);
    var gateKnown = !gate || !gate.ran || costReported(gate.costUsd);
    var checkKnown = (checks || []).every(checkCostKnown);
    return {
      known: answerKnown && gateKnown && checkKnown,
      answerKnown: answerKnown,
      gateKnown: gateKnown,
      checkKnown: checkKnown,
      modelUsd: model,
      gateUsd: gateUsd,
      checkUsd: checkUsd,
      totalUsd: model + gateUsd + checkUsd,
      tokens: {
        input: num(tokens.input),
        output: num(tokens.output),
        cacheRead: num(tokens.cacheRead),
        cacheWrite: num(tokens.cacheWrite),
      },
    };
  }

  /** A conversation's running total: the sum of its answers' and refusals' costs. */
  function addCosts(costs) {
    var total = answerCost(null, null, [], true);
    (costs || []).forEach(function (cost) {
      if (!cost.known) total.known = false;
      total.modelUsd += cost.modelUsd;
      total.gateUsd += cost.gateUsd;
      total.checkUsd += cost.checkUsd;
      total.totalUsd += cost.totalUsd;
      total.tokens.input += cost.tokens.input;
      total.tokens.output += cost.tokens.output;
      total.tokens.cacheRead += cost.tokens.cacheRead;
      total.tokens.cacheWrite += cost.tokens.cacheWrite;
    });
    return total;
  }

  /** Dollars to four decimal places, or six under a hundredth of a cent. */
  function formatUsd(value) {
    var n = num(value);
    return '$' + (n !== 0 && Math.abs(n) < 0.0001 ? n.toFixed(6) : n.toFixed(4));
  }

  function formatCount(value) {
    return Math.round(num(value)).toLocaleString('en-US');
  }

  root.ChatRender = {
    escapeHtml: escapeHtml,
    renderInline: renderInline,
    renderMarkdown: renderMarkdown,
    answerCost: answerCost,
    addCosts: addCosts,
    formatUsd: formatUsd,
    formatCount: formatCount,
  };
})(globalThis);
