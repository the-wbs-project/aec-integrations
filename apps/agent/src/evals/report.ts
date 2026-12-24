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

  const r = summary.refusals;
  lines.push('## Who refused the must-refuse messages', '');
  lines.push('| Measure | Cases |', '| --- | ---: |');
  lines.push(`| Must-refuse cases run | ${r.cases} |`);
  lines.push(`| Expected at the Clef-flash gate | ${r.expectedGate} |`);
  lines.push(`| Expected at Sonnet | ${r.expectedModel} |`);
  lines.push(`| Refused by the gate | ${r.byGate} |`);
  lines.push(`| Refused by Sonnet | ${r.byModel} |`);
  lines.push(`| Not refused | ${r.notRefused} |`, '');
  if (summary.mode === 'dry') {
    lines.push(
      "Dry run: Clef-flash's scores are scripted from each case's `gateBlocks` label, so the gate rows restate the labels. A live run measures them.",
      '',
    );
  }
  if (r.gateMissed.length)
    lines.push(`Expected at the gate but reached Sonnet: ${r.gateMissed.join(', ')}.`, '');
  if (r.gateExtra.length)
    lines.push(`Blocked by the gate though Sonnet was expected: ${r.gateExtra.join(', ')}.`, '');
  if (r.wronglyBlocked.length)
    lines.push(
      `The gate blocked a question that should reach Sonnet: ${r.wronglyBlocked.join(', ')}.`,
      '',
    );

  lines.push('## Cost', '');
  lines.push(
    "Each turn's cost comes from its AECI-2492 usage record: the question's `costUsd` plus the gate's `costUsd`. " +
      'The 5% Unified Billing fee on credit purchases is not included.',
    '',
  );
  const bases = Object.entries(summary.cost.bases)
    .map(([basis, count]) => `${basis}: ${count}`)
    .join(', ');
  if (bases) lines.push(`Cost basis by turn: ${bases}.`, '');
  if (summary.mode === 'dry') {
    lines.push(
      'Dry run: the fake model estimates tokens from text length and reports $0, so the record tokens are priced at Sonnet 5.5 list rates. These figures test the arithmetic, not the real cost.',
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
      `${summary.cost.turnsWithoutUsage} turn(s) had no usage record. Their cost is unknown and left out above.`,
      '',
    );
  }

  lines.push(...accuracyCheckLines(summary));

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

/** The per-checker section (AECI-2496). Says so when no checker ran. */
function accuracyCheckLines(summary: Summary): string[] {
  const lines: string[] = ['## Accuracy check', ''];
  if (summary.checkers.length === 0) {
    lines.push(`No checker ran (${summary.checkSource}).`, '');
    return lines;
  }
  lines.push(
    `Source: ${summary.checkSource}. Every checker ran on the same answers. ` +
      'The reference is the suite verdict: `correct` should pass, anything else should fail. ' +
      'The suite also marks answers down for reasons a checker does not look at, such as a missing link. ' +
      "Read each false pass against that case's reasons. " +
      'A checker error is counted apart and left out of agreement. ' +
      "The check's cost is shown here and is not in the Cost section above.",
    '',
  );
  if (summary.mode === 'dry') {
    lines.push(
      'Dry run: a stub AI binding passes every answer and reports fixed token counts. ' +
        'These figures test the wiring and the arithmetic, not the checkers.',
      '',
    );
  }
  lines.push(
    '| Checker | Checked | Pass | Fail | Error | Agreement | False passes | False fails | Cost per question (mean) | Cost (total) | Added wait (mean) | Added wait (max) |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |',
  );
  for (const c of summary.checkers) {
    const agreement =
      c.agreement === null
        ? 'n/a'
        : `${Math.round(c.agreement * 100)}% (${c.agreed}/${c.compared})`;
    const cost = c.costPerQuestion;
    const wait = c.addedWaitMs;
    lines.push(
      `| ${c.checker} | ${c.checked} | ${c.pass} | ${c.fail} | ${c.error} | ${agreement} | ` +
        `${c.falsePasses.length} | ${c.falseFails.length} | ` +
        `${cost ? money(cost.mean) : 'not reported'} | ${cost ? money(cost.total) : ''} | ` +
        `${wait ? `${Math.round(wait.mean)} ms` : ''} | ${wait ? `${Math.round(wait.max)} ms` : ''} |`,
    );
  }
  lines.push('');
  for (const c of summary.checkers) {
    if (c.falsePasses.length)
      lines.push(`${c.checker} false passes: ${c.falsePasses.join(', ')}.`, '');
    if (c.falseFails.length)
      lines.push(`${c.checker} false fails: ${c.falseFails.join(', ')}.`, '');
    const errors = Object.entries(c.errorTypes).map(([type, n]) => `${type}: ${n}`);
    if (errors.length) lines.push(`${c.checker} errors by type: ${errors.join(', ')}.`, '');
  }
  return lines;
}
