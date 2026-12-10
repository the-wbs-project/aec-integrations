/**
 * The JSON and Markdown reports.
 *
 * The JSON holds every case with its answer text, tool calls, records and
 * usage, for a person to read a failure. The Markdown is the summary Chris reads.
 * Answers are written to the report folder only, never sent anywhere. The
 * questions are ours, so no user's text is in them.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { formatDollars } from './cost';
import type { CaseResult, Summary } from './runner';
import { CASE_CATEGORIES } from './types';

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function money(value: number | null | undefined): string {
  return value === null || value === undefined ? 'not reported' : formatDollars(value);
}

export function renderMarkdown(summary: Summary, results: readonly CaseResult[]): string {
  const lines: string[] = [];
  const verdictWord = summary.pass.passed ? 'PASS' : 'FAIL';
  lines.push(`# Catalog chat eval: ${verdictWord}`, '');
  lines.push(
    `${summary.overall.correct} of ${summary.overall.cases} cases correct (${pct(summary.overall.percentCorrect)}). ` +
      `Pass mark: ${pct(summary.pass.mark)} correct and no answer that names a winner.`,
    '',
  );
  for (const reason of summary.pass.reasons) lines.push(`- ${reason}`);
  if (summary.pass.reasons.length) lines.push('');

  lines.push('| Setting | Value |', '| --- | --- |');
  lines.push(`| Mode | ${summary.mode} |`);
  lines.push(`| Driver | ${summary.driver} |`);
  lines.push(`| Records from | ${summary.recordSource} |`);
  lines.push(`| Usage from | ${summary.usageSource} |`);
  lines.push(`| Started | ${summary.startedAt} |`, '');

  lines.push('## Score by category', '');
  lines.push(
    '| Category | Cases | Correct | Partly correct | Wrong | Wrongly refused | Wrongly answered | % correct |',
  );
  lines.push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |');
  for (const c of CASE_CATEGORIES) {
    const t = summary.byCategory[c];
    lines.push(
      `| ${c} | ${t.cases} | ${t.correct} | ${t['partly-correct']} | ${t.wrong} | ${t['wrongly-refused']} | ${t['wrongly-answered']} | ${pct(t.percentCorrect)} |`,
    );
  }
  const o = summary.overall;
  lines.push(
    `| **all** | ${o.cases} | ${o.correct} | ${o['partly-correct']} | ${o.wrong} | ${o['wrongly-refused']} | ${o['wrongly-answered']} | ${pct(o.percentCorrect)} |`,
    '',
  );

  lines.push('## Winner check', '');
  if (summary.winnerCases.length === 0) lines.push('No answer named a winner.', '');
  else {
    lines.push(`${summary.winnerCases.length} case(s) named a winner. Each one fails the set.`, '');
    for (const r of results.filter((x) => x.winnerSentences.length > 0)) {
      for (const s of r.winnerSentences) lines.push(`- \`${r.id}\`: "${s}"`);
    }
    lines.push('');
  }

  lines.push('## Cost', '');
  lines.push(
    'Priced at Claude Sonnet 5.5 rates. The 5% Unified Billing fee on credit purchases is not included.',
    '',
  );
  if (summary.mode === 'dry') {
    lines.push(
      'Dry run: the fake model estimates tokens from text length. These figures test the arithmetic, not the real cost.',
      '',
    );
  }
  lines.push(
    '| Measure | Count | Mean | Min | Max | Total |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
  );
  for (const [label, s] of [
    ['Per question (one user turn)', summary.cost.perQuestion],
    ['Per conversation (one case)', summary.cost.perConversation],
  ] as const) {
    lines.push(
      s
        ? `| ${label} | ${s.count} | ${money(s.mean)} | ${money(s.min)} | ${money(s.max)} | ${money(s.total)} |`
        : `| ${label} | 0 | not reported | | | |`,
    );
  }
  lines.push('');
  if (summary.cost.turnsWithoutUsage > 0) {
    lines.push(
      `${summary.cost.turnsWithoutUsage} turn(s) reported no usage. Their cost is unknown and left out above.`,
      '',
    );
  }

  const failures = results.filter((r) => r.verdict !== 'correct');
  lines.push('## Cases not correct', '');
  if (failures.length === 0) lines.push('None.', '');
  else {
    lines.push('| Case | Category | Verdict | Why |', '| --- | --- | --- | --- |');
    for (const r of failures) {
      const why = r.reasons.join('; ').replace(/\|/g, '\\|');
      lines.push(`| \`${r.id}\` | ${r.category} | ${r.verdict} | ${why} |`);
    }
    lines.push('');
  }

  if (summary.ranPending.length > 0) {
    lines.push('## Ran without their needs (not counted)', '');
    lines.push(summary.ranPending.map((id) => `\`${id}\``).join(', '), '');
  }

  lines.push('## Pending cases (switched off)', '');
  if (summary.pending.length === 0) lines.push('None.', '');
  else {
    lines.push('| Case | Category | Waits for |', '| --- | --- | --- |');
    for (const p of summary.pending)
      lines.push(`| \`${p.id}\` | ${p.category} | ${p.missing.join(', ')} |`);
    lines.push('');
  }
  return lines.join('\n');
}

/** Writes `eval-<mode>-<time>.json` and `.md`. Returns both paths. */
export async function writeReports(
  dir: string,
  summary: Summary,
  results: readonly CaseResult[],
): Promise<{ json: string; markdown: string }> {
  await mkdir(dir, { recursive: true });
  const stamp = summary.startedAt.replace(/[:.]/g, '-');
  const base = join(dir, `eval-${summary.mode}-${stamp}`);
  const json = `${base}.json`;
  const markdown = `${base}.md`;
  await writeFile(json, `${JSON.stringify({ summary, results }, null, 2)}\n`);
  await writeFile(markdown, `${renderMarkdown(summary, results)}\n`);
  return { json, markdown };
}
