/**
 * Dollar cost of a run, from token counts.
 *
 * The suite prices tokens itself rather than trusting a reported dollar figure.
 * The faux model reports zero dollars, and a usage record may not carry
 * dollars at all, so one price table keeps dry and live reports comparable.
 * A reported figure, when present, is shown beside ours.
 *
 * Prices: Claude Sonnet 5.5 through AI Gateway, per million tokens (plan §11a).
 * The 5% Unified Billing fee is on credit purchases, not per call, so it is
 * left out here and named in the report.
 */
import type { EvalCase, Usage } from './types';

export const SONNET_5_5_PRICE_PER_MILLION = {
  input: 2.0,
  output: 10.0,
  cacheRead: 0.1,
  cacheWrite: 2.5,
} as const;

export type Price = typeof SONNET_5_5_PRICE_PER_MILLION;

/** Dollars for one usage at the given prices. */
export function dollars(usage: Usage, price: Price = SONNET_5_5_PRICE_PER_MILLION): number {
  return (
    (usage.input * price.input +
      usage.output * price.output +
      usage.cacheRead * price.cacheRead +
      usage.cacheWrite * price.cacheWrite) /
    1_000_000
  );
}

/**
 * Planning tokens for one user turn. Plan §8: "about 15,000 input tokens and
 * 800 output tokens per question, 2 to 3 model calls". With prompt caching on
 * (`src/model.ts`), the split below assumes the first call writes the cached
 * prefix and later calls read it. These are guesses. A live run replaces them.
 */
export const TOKENS_PER_TURN_ESTIMATE = {
  input: 2_000,
  cacheWrite: 5_000,
  cacheRead: 8_000,
  output: 800,
} as const;

/** The worst case for one turn: every input token is a cache write and nothing is read back. */
export const TOKENS_PER_TURN_CEILING = {
  input: 0,
  cacheWrite: 15_000,
  cacheRead: 0,
  output: 800,
} as const;

function asUsage(tokens: {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}): Usage {
  return {
    ...tokens,
    totalTokens: tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export type RunEstimate = {
  cases: number;
  turns: number;
  perTurnDollars: number;
  perTurnCeilingDollars: number;
  totalDollars: number;
  ceilingDollars: number;
};

/** What a live run of these cases is expected to cost, before it starts. */
export function estimateRun(cases: readonly EvalCase[]): RunEstimate {
  const turns = cases.reduce((sum, c) => sum + c.turns.length, 0);
  const perTurnDollars = dollars(asUsage(TOKENS_PER_TURN_ESTIMATE));
  const perTurnCeilingDollars = dollars(asUsage(TOKENS_PER_TURN_CEILING));
  return {
    cases: cases.length,
    turns,
    perTurnDollars,
    perTurnCeilingDollars,
    totalDollars: perTurnDollars * turns,
    ceilingDollars: perTurnCeilingDollars * turns,
  };
}

export function formatDollars(value: number): string {
  return `$${value.toFixed(value < 1 ? 4 : 2)}`;
}

/** The line a live run prints before it spends anything. */
export function describeEstimate(estimate: RunEstimate): string {
  return [
    `Live eval run: ${estimate.cases} cases, ${estimate.turns} user turns, Claude Sonnet 5.5.`,
    `Prices per million tokens: $2.00 input, $10.00 output, $0.10 cache read, $2.50 cache write.`,
    `Planning estimate: ${formatDollars(estimate.perTurnDollars)} per turn, ${formatDollars(estimate.totalDollars)} for the run.`,
    `Ceiling with no cache hits: ${formatDollars(estimate.perTurnCeilingDollars)} per turn, ${formatDollars(estimate.ceilingDollars)} for the run.`,
    'AI Gateway Unified Billing adds 5% on credit purchases. A judge model, when switched on, is extra.',
  ].join('\n');
}
