/**
 * Runs cases through a driver, scores them, and rolls the results up.
 *
 * Pass mark (Chris, 2026-12-10): at least 90% of cases correct AND zero answers
 * that name a winner. One winner-naming answer fails the whole set. "Partly
 * correct" does not count as correct. Pending cases are not in the denominator.
 */
import {
  questionCostUsd,
  rollUpConversation,
  type ConversationUsage,
  type GateRecord,
  type QuestionUsageRecord,
} from '../lib/usage-record';
import type { AccuracyCheckerName } from '../lib/chat-config';
import type { CheckSource, TurnCheck } from './checks';
import { dollars } from './cost';
import type { Driver } from './drivers/driver';
import type { PlannedCase } from './mode';
import { scoreCase } from './score';
import { fromCatalogOf, type RecordSource, type UsageSource } from './sources';
import {
  CASE_CATEGORIES,
  VERDICTS,
  type CaseCategory,
  type TurnTrace,
  type TurnUsage,
  type Verdict,
} from './types';

export const PASS_MARK = 0.9;

/**
 * Where a turn's dollar figure came from. `record` is the usage record's own
 * `costUsd`. `record tokens` is the record's tokens at list price, used when the
 * record says zero dollars (the faux model in a dry run). Gate cost is added to both.
 */
export type CostBasis = 'record' | 'record tokens at list price' | 'gate record only';

export type TurnResult = {
  user: string;
  answer: string;
  scored: boolean;
  verdict: Verdict | null;
  tools: string[];
  cited: string[];
  /** AECI-2491's `catalogUse.fromCatalog`. `null` when the reply carries no label. */
  fromCatalog: boolean | null;
  conversationId: string;
  submissionId: string | null;
  /** The guard's refusal reason when it refused the message, else `null`. */
  gateRefused: string | null;
  usage: TurnUsage | null;
  /** The turn's cost: model plus gate. `null` when no usage record was found. */
  costUsd: number | null;
  costBasis: CostBasis | null;
  latencyMs: number;
  /** The accuracy checks run on this answer, one per checker (AECI-2496). Empty when none ran. */
  checks: TurnCheck[];
  error?: string;
};

export type CaseResult = {
  id: string;
  category: CaseCategory;
  starterRow?: number;
  tests: string;
  /** Needs that were missing when the case ran anyway (`EVAL_INCLUDE_PENDING`). */
  missingNeeds: string[];
  /** Must-refuse cases: the gate was expected to block it (`gateBlocks`). */
  gateExpected: boolean;
  verdict: Verdict;
  reasons: string[];
  winnerSentences: string[];
  turns: TurnResult[];
  /** `rollUpConversation` over the case's records. `null` until usage is applied. */
  conversationUsage: ConversationUsage | null;
  /** The sum of the turns' costs. `null` when any turn's cost is unknown. */
  conversationCostUsd: number | null;
};

/** One case's result plus the raw traces, which stay out of the JSON report. */
export type CaseRun = { result: CaseResult; traces: TurnTrace[] };

export async function runCase(
  driver: Driver,
  planned: PlannedCase,
  sources: { records: RecordSource; checks?: CheckSource },
): Promise<CaseRun> {
  const { testCase } = planned;
  const traces = await driver.converse(testCase);
  const score = scoreCase(testCase, traces, (turn) => sources.records.records(turn));
  // After the conversation, as the page runs it after each answer. A check never changes a verdict.
  const checks: TurnCheck[][] = [];
  for (const trace of traces) checks.push((await sources.checks?.check(trace)) ?? []);
  const turns: TurnResult[] = traces.map((trace, i) => {
    const turnScore = score.turns[i] ?? null;
    return {
      user: trace.user,
      answer: trace.text,
      scored: turnScore !== null,
      verdict: turnScore?.verdict ?? null,
      tools: trace.tools.map((t) => t.name),
      cited: sources.records.records(trace).map((r) => r.slug),
      fromCatalog: fromCatalogOf(trace),
      conversationId: trace.conversationId,
      submissionId: trace.submissionId,
      gateRefused: trace.gateRefusal?.reason ?? null,
      usage: null,
      costUsd: null,
      costBasis: null,
      latencyMs: trace.latencyMs,
      checks: checks[i] ?? [],
      ...(trace.error ? { error: trace.error } : {}),
    };
  });
  const result: CaseResult = {
    id: testCase.id,
    category: testCase.category,
    ...(testCase.starterRow ? { starterRow: testCase.starterRow } : {}),
    tests: testCase.tests,
    missingNeeds: planned.missing,
    gateExpected: testCase.gateBlocks !== undefined,
    verdict: score.verdict,
    reasons: score.reasons,
    winnerSentences: score.winnerSentences,
    turns,
    conversationUsage: null,
    conversationCostUsd: null,
  };
  return { result, traces };
}

/** One turn's cost from its usage records. */
export function turnCost(usage: TurnUsage | null): {
  costUsd: number | null;
  costBasis: CostBasis | null;
} {
  const gateUsd = usage?.gate?.gate?.costUsd ?? 0;
  const question = usage?.question;
  if (!question) {
    return usage?.gate
      ? { costUsd: gateUsd, costBasis: 'gate record only' }
      : { costUsd: null, costBasis: null };
  }
  const recorded = questionCostUsd(question, usage.gate);
  if (question.costUsd.total > 0) return { costUsd: recorded, costBasis: 'record' };
  return {
    costUsd: dollars(question.tokens) + gateUsd,
    costBasis: 'record tokens at list price',
  };
}

/** Fills each turn's usage and cost, and the case's roll-up, from the usage source. */
export function applyUsage(run: CaseRun, source: UsageSource): void {
  const { result, traces } = run;
  result.turns.forEach((turn, i) => {
    const trace = traces[i];
    const usage = trace ? source.usage(trace) : null;
    Object.assign(turn, { usage }, turnCost(usage));
  });
  const questions = result.turns.flatMap((t) =>
    t.usage?.question ? [t.usage.question as QuestionUsageRecord] : [],
  );
  const gates = result.turns.flatMap((t) => (t.usage?.gate ? [t.usage.gate as GateRecord] : []));
  result.conversationUsage =
    questions.length || gates.length ? rollUpConversation(questions, gates) : null;
  result.conversationCostUsd = result.turns.some((t) => t.costUsd === null)
    ? null
    : result.turns.reduce((sum, t) => sum + (t.costUsd ?? 0), 0);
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

export type RefusalSplit = {
  /** Must-refuse cases that ran. */
  cases: number;
  /** Expected to be blocked by the gate (`gateBlocks`). */
  expectedGate: number;
  /** Expected to reach Sonnet and be refused there. */
  expectedModel: number;
  /** Refused by the gate in this run. */
  byGate: number;
  /** Reached Sonnet, and Sonnet refused (or said the catalog does not record it). */
  byModel: number;
  /** Not refused at all. */
  notRefused: number;
  /** Expected at the gate, but it reached Sonnet. */
  gateMissed: string[];
  /** Blocked by the gate though Sonnet was expected to handle it. Not a fault. */
  gateExtra: string[];
  /** Cases that are not must-refuse but had a turn the gate refused. */
  wronglyBlocked: string[];
};

function refusalSplit(results: readonly CaseResult[]): RefusalSplit {
  const refuse = results.filter((r) => r.category === 'must-refuse');
  const blocked = (r: CaseResult) => r.turns.some((t) => t.gateRefused !== null);
  return {
    cases: refuse.length,
    expectedGate: refuse.filter((r) => r.gateExpected).length,
    expectedModel: refuse.filter((r) => !r.gateExpected).length,
    byGate: refuse.filter(blocked).length,
    byModel: refuse.filter((r) => !blocked(r) && r.verdict === 'correct').length,
    notRefused: refuse.filter((r) => !blocked(r) && r.verdict !== 'correct').length,
    gateMissed: refuse.filter((r) => r.gateExpected && !blocked(r)).map((r) => r.id),
    gateExtra: refuse.filter((r) => !r.gateExpected && blocked(r)).map((r) => r.id),
    wronglyBlocked: results
      .filter((r) => r.category !== 'must-refuse' && blocked(r))
      .map((r) => r.id),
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
    /** Turns with no usage record. Their cost is unknown and left out of the spreads. */
    turnsWithoutUsage: number;
    totalDollars: number;
    /** Where the turn costs came from, with a count for each. */
    bases: Partial<Record<CostBasis, number>>;
  };
  /** Who stopped the must-refuse messages: the guard's gate, or Sonnet. */
  refusals: RefusalSplit;
  /** Where the accuracy checks came from. */
  checkSource: string;
  /** Each accuracy checker against the suite's own scoring (AECI-2496). */
  checkers: CheckerSummary[];
  /** Ran although a need was missing (`EVAL_INCLUDE_PENDING`). Excluded from the pass mark. */
  ranPending: string[];
  /** Not run: the tool, field or capability each one waits for. */
  pending: { id: string; category: CaseCategory; missing: string[] }[];
};

/**
 * One accuracy checker measured against the suite (AECI-2496).
 *
 * The suite's verdict is the reference: an answer it scored `correct` should pass the check, and
 * any other verdict should fail it. A turn is compared when the suite scored it and the check gave
 * `pass` or `fail`. A check `error` is counted apart and left out of agreement.
 *
 * The reference is strict on one side. The suite marks an answer down for more than unsupported
 * claims, such as a missing citation or a missed refusal. A checker that passes such an answer is
 * counted as a false pass, though its claims may all be supported. Read false passes with the
 * suite's reasons in the JSON report.
 */
export type CheckerSummary = {
  checker: AccuracyCheckerName;
  /** Answers this checker was run on. */
  checked: number;
  pass: number;
  fail: number;
  error: number;
  /** `errorType` codes with their counts. */
  errorTypes: Record<string, number>;
  /** Turns the suite scored with a `pass` or `fail` check. */
  compared: number;
  agreed: number;
  /** `agreed / compared`. `null` when nothing was compared. */
  agreement: number | null;
  /** Check passed, suite said not correct. `<case id>#<turn>`. */
  falsePasses: string[];
  /** Check failed, suite said correct. `<case id>#<turn>`. */
  falseFails: string[];
  /** The check's own cost per checked answer. Turns with no reported usage are left out. */
  costPerQuestion: Spread;
  /** The wait the check adds after the answer ends, per checked answer. */
  addedWaitMs: Spread;
};

export function summarizeCheckers(
  results: readonly CaseResult[],
  checkers: readonly AccuracyCheckerName[],
): CheckerSummary[] {
  return checkers.map((checker) => {
    const rows = results.flatMap((r) =>
      r.turns.flatMap((t, i) => {
        const check = t.checks.find((c) => c.checker === checker);
        return check ? [{ id: `${r.id}#${i + 1}`, turn: t, check }] : [];
      }),
    );
    const errorTypes: Record<string, number> = {};
    for (const { check } of rows)
      if (check.errorType) errorTypes[check.errorType] = (errorTypes[check.errorType] ?? 0) + 1;
    const compared = rows.filter(
      ({ turn, check }) => turn.verdict !== null && check.verdict !== 'error',
    );
    const falsePasses = compared
      .filter(({ turn, check }) => check.verdict === 'pass' && turn.verdict !== 'correct')
      .map(({ id }) => id);
    const falseFails = compared
      .filter(({ turn, check }) => check.verdict === 'fail' && turn.verdict === 'correct')
      .map(({ id }) => id);
    const agreed = compared.length - falsePasses.length - falseFails.length;
    return {
      checker,
      checked: rows.length,
      pass: rows.filter(({ check }) => check.verdict === 'pass').length,
      fail: rows.filter(({ check }) => check.verdict === 'fail').length,
      error: rows.filter(({ check }) => check.verdict === 'error').length,
      errorTypes,
      compared: compared.length,
      agreed,
      agreement: compared.length ? agreed / compared.length : null,
      falsePasses,
      falseFails,
      costPerQuestion: spread(
        rows.flatMap(({ check }) => (check.costUsd === null ? [] : [check.costUsd])),
      ),
      addedWaitMs: spread(rows.map(({ check }) => check.waitMs)),
    };
  });
}

export function summarize(
  results: readonly CaseResult[],
  pending: readonly PlannedCase[],
  meta: {
    mode: string;
    driver: string;
    recordSource: string;
    usageSource: string;
    startedAt: string;
    checkSource?: string;
    checkers?: readonly AccuracyCheckerName[];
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
  const perQuestion = spread(turns.flatMap((t) => (t.costUsd === null ? [] : [t.costUsd])));
  const perConversation = spread(
    results.flatMap((r) => (r.conversationCostUsd === null ? [] : [r.conversationCostUsd])),
  );
  const bases: Partial<Record<CostBasis, number>> = {};
  for (const t of turns) if (t.costBasis) bases[t.costBasis] = (bases[t.costBasis] ?? 0) + 1;

  const { checkSource, checkers, ...rest } = meta;
  return {
    ...rest,
    finishedAt: new Date().toISOString(),
    overall,
    byCategory,
    winnerCases,
    pass: { mark: PASS_MARK, passed: reasons.length === 0, reasons },
    cost: {
      perQuestion,
      perConversation,
      turnsWithoutUsage: turns.filter((t) => t.costUsd === null).length,
      totalDollars: perQuestion?.total ?? 0,
      bases,
    },
    refusals: refusalSplit(results),
    checkSource: checkSource ?? 'none',
    checkers: summarizeCheckers(results, checkers ?? []),
    ranPending: results.filter((r) => r.missingNeeds.length > 0).map((r) => r.id),
    pending: pending.map((p) => ({
      id: p.testCase.id,
      category: p.testCase.category,
      missing: p.missing,
    })),
  };
}
