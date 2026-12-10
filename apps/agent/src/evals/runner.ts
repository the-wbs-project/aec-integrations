/**
 * Runs cases through a driver, scores them, and rolls the results up.
 *
 * Pass mark (Chris, 2026-12-10): at least 90% of cases correct AND zero answers
 * that name a winner. One winner-naming answer fails the whole set. "Partly
 * correct" does not count as correct. Pending cases are not in the denominator.
 */
import { dollars } from './cost';
import type { Driver } from './drivers/driver';
import type { PlannedCase } from './mode';
import { scoreCase } from './score';
import type { RecordSource, UsageSource } from './sources';
import { sumUsage } from './sources';
import { CASE_CATEGORIES, VERDICTS, type CaseCategory, type Usage, type Verdict } from './types';

export const PASS_MARK = 0.9;

export type TurnResult = {
  user: string;
  answer: string;
  scored: boolean;
  verdict: Verdict | null;
  tools: string[];
  cited: string[];
  usage: Usage | null;
  /** Our price for the turn's tokens. `null` when no usage was reported. */
  dollars: number | null;
  /** The dollar figure the usage source reported, when it reported one. */
  reportedDollars: number | null;
  latencyMs: number;
  error?: string;
};

export type CaseResult = {
  id: string;
  category: CaseCategory;
  starterRow?: number;
  tests: string;
  /** Needs that were missing when the case ran anyway (`EVAL_INCLUDE_PENDING`). */
  missingNeeds: string[];
  verdict: Verdict;
  reasons: string[];
  winnerSentences: string[];
  turns: TurnResult[];
  conversationUsage: Usage | null;
  conversationDollars: number | null;
};

export async function runCase(
  driver: Driver,
  planned: PlannedCase,
  sources: { records: RecordSource; usage: UsageSource },
): Promise<CaseResult> {
  const { testCase } = planned;
  const traces = await driver.converse(testCase);
  const score = scoreCase(testCase, traces, (turn) => sources.records.records(turn));
  const turns: TurnResult[] = traces.map((trace, i) => {
    const usage = sources.usage.usage(trace);
    const turnScore = score.turns[i] ?? null;
    return {
      user: trace.user,
      answer: trace.text,
      scored: turnScore !== null,
      verdict: turnScore?.verdict ?? null,
      tools: trace.tools.map((t) => t.name),
      cited: sources.records.records(trace).map((r) => r.slug),
      usage,
      dollars: usage ? dollars(usage) : null,
      reportedDollars: usage && usage.cost.total > 0 ? usage.cost.total : null,
      latencyMs: trace.latencyMs,
      ...(trace.error ? { error: trace.error } : {}),
    };
  });
  const conversationUsage = turns.some((t) => t.usage === null)
    ? null
    : sumUsage(turns.map((t) => t.usage));
  return {
    id: testCase.id,
    category: testCase.category,
    ...(testCase.starterRow ? { starterRow: testCase.starterRow } : {}),
    tests: testCase.tests,
    missingNeeds: planned.missing,
    verdict: score.verdict,
    reasons: score.reasons,
    winnerSentences: score.winnerSentences,
    turns,
    conversationUsage,
    conversationDollars: conversationUsage ? dollars(conversationUsage) : null,
  };
}

type Tally = Record<Verdict, number> & { cases: number; percentCorrect: number };

function tally(results: readonly CaseResult[]): Tally {
  const t = Object.fromEntries(VERDICTS.map((v) => [v, 0])) as Record<Verdict, number>;
  for (const r of results) t[r.verdict]++;
  return {
    ...t,
    cases: results.length,
    percentCorrect: results.length ? t.correct / results.length : 0,
  };
}

type Spread = { count: number; mean: number; min: number; max: number; total: number } | null;

function spread(values: readonly number[]): Spread {
  if (values.length === 0) return null;
  const total = values.reduce((a, b) => a + b, 0);
  return {
    count: values.length,
    mean: total / values.length,
    min: Math.min(...values),
    max: Math.max(...values),
    total,
  };
}

export type Summary = {
  mode: string;
  driver: string;
  recordSource: string;
  usageSource: string;
  startedAt: string;
  finishedAt: string;
  overall: Tally;
  byCategory: Record<CaseCategory, Tally>;
  /** Cases with at least one winner-naming sentence, in any turn. */
  winnerCases: string[];
  pass: { mark: number; passed: boolean; reasons: string[] };
  cost: {
    perQuestion: Spread;
    perConversation: Spread;
    /** Turns with no usage reported. Their cost is unknown and left out of the spreads. */
    turnsWithoutUsage: number;
    totalDollars: number;
  };
  /** Ran although a need was missing (`EVAL_INCLUDE_PENDING`). Excluded from the pass mark. */
  ranPending: string[];
  /** Not run: the tool, field or capability each one waits for. */
  pending: { id: string; category: CaseCategory; missing: string[] }[];
};

export function summarize(
  results: readonly CaseResult[],
  pending: readonly PlannedCase[],
  meta: {
    mode: string;
    driver: string;
    recordSource: string;
    usageSource: string;
    startedAt: string;
  },
): Summary {
  // A case run without its needs is reported but cannot count for or against the mark.
  const counted = results.filter((r) => r.missingNeeds.length === 0);
  const overall = tally(counted);
  const byCategory = Object.fromEntries(
    CASE_CATEGORIES.map((c) => [c, tally(counted.filter((r) => r.category === c))]),
  ) as Record<CaseCategory, Tally>;
  const winnerCases = results.filter((r) => r.winnerSentences.length > 0).map((r) => r.id);

  const reasons: string[] = [];
  if (counted.length === 0) reasons.push('no runnable cases were scored');
  if (overall.percentCorrect < PASS_MARK)
    reasons.push(
      `${(overall.percentCorrect * 100).toFixed(1)}% correct is below ${PASS_MARK * 100}%`,
    );
  if (winnerCases.length > 0)
    reasons.push(`${winnerCases.length} case(s) name a winner: ${winnerCases.join(', ')}`);

  const turns = results.flatMap((r) => r.turns);
  const perQuestion = spread(turns.flatMap((t) => (t.dollars === null ? [] : [t.dollars])));
  const perConversation = spread(
    results.flatMap((r) => (r.conversationDollars === null ? [] : [r.conversationDollars])),
  );

  return {
    ...meta,
    finishedAt: new Date().toISOString(),
    overall,
    byCategory,
    winnerCases,
    pass: { mark: PASS_MARK, passed: reasons.length === 0, reasons },
    cost: {
      perQuestion,
      perConversation,
      turnsWithoutUsage: turns.filter((t) => t.usage === null).length,
      totalDollars: perQuestion?.total ?? 0,
    },
    ranPending: results.filter((r) => r.missingNeeds.length > 0).map((r) => r.id),
    pending: pending.map((p) => ({
      id: p.testCase.id,
      category: p.testCase.category,
      missing: p.missing,
    })),
  };
}
