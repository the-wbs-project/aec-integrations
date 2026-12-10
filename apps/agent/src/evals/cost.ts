/**
 * Dollar cost of a run, from token counts.
 *
 * A turn's cost is the usage record's own `costUsd` (AECI-2492), which Flue
 * prices from its model catalog. The faux model in a dry run reports zero
 * dollars, so there the record's tokens are priced with the table below, the
 * same Sonnet 5.5 rates `src/model.spec.ts` pins for Flue's catalog. The
 * table also prices the estimate printed before a live run.
 *
 * Prices: Claude Sonnet 5.5 through AI Gateway, per million tokens (plan §11a).
 * The 5% Unified Billing fee is on credit purchases, not per call, so it is
 * left out here and named in the report.
 */
import { clefCheckCostUsd } from '../lib/accuracy-check';
import {
  ACCURACY_CHECK_CONFIG,
  type AccuracyCheckerName,
  type TokenPrice,
} from '../lib/chat-config';
import { gateCostUsd } from '../lib/gate';
import type { EvalCase } from './types';

export const SONNET_5_5_PRICE_PER_MILLION = {
  input: 2.0,
  output: 10.0,
  cacheRead: 0.1,
  cacheWrite: 2.5,
} as const;

export type Price = TokenPrice;

/** The four token counts a price applies to. A `TokenCounts` from a usage record fits. */
export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };

/** Dollars for some tokens at the given prices. */
export function dollars(usage: Tokens, price: Price = SONNET_5_5_PRICE_PER_MILLION): number {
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

/** Clef-flash tokens per message: the three gate questions plus a short message. A guess. */
export const GATE_TOKENS_PER_MESSAGE = 450;

/**
 * Planning tokens for one accuracy check of one answer (AECI-2496). Guesses: the records a
 * typical answer looked up, the answer, and the check's own prompt. Sonnet's output includes its
 * adaptive thinking at `low` effort. A live run replaces them with the reported usage.
 */
export const CHECK_TOKENS_ESTIMATE = {
  clef: { input: 10_000 },
  sonnet: { input: 9_000, output: 600 },
} as const;

/** The worst case for one check: the evidence cap (about 30,000 tokens) and every output token. */
export const CHECK_TOKENS_CEILING = {
  clef: { input: 34_000 },
  sonnet: { input: 34_000, output: ACCURACY_CHECK_CONFIG.sonnet.maxTokens },
} as const;

/** Dollars for one check by one checker. */
export function checkDollars(
  checker: AccuracyCheckerName,
  tokens: { input: number; output?: number },
): number {
  if (checker === 'clef') return clefCheckCostUsd(tokens.input);
  return dollars(
    { input: tokens.input, output: tokens.output ?? 0, cacheRead: 0, cacheWrite: 0 },
    ACCURACY_CHECK_CONFIG.sonnet.price,
  );
}

export type RunEstimate = {
  cases: number;
  turns: number;
  /** Turns the gate is expected to refuse (`gateBlocks`). They cost Clef only, not Sonnet. */
  gateBlockedTurns: number;
  /** Clef-flash for every turn. Every message passes the gate first. */
  gateDollars: number;
  perTurnDollars: number;
  perTurnCeilingDollars: number;
  /** The accuracy checkers the run measures, and their cost on every answered turn. */
  checkers: readonly AccuracyCheckerName[];
  checkDollarsPerTurn: number;
  checkDollars: number;
  totalDollars: number;
  ceilingDollars: number;
};

/** What a live run of these cases is expected to cost, before it starts. */
export function estimateRun(
  cases: readonly EvalCase[],
  checkers: readonly AccuracyCheckerName[] = [],
): RunEstimate {
  const turns = cases.reduce((sum, c) => sum + c.turns.length, 0);
  const gateBlockedTurns = cases.reduce((sum, c) => sum + (c.gateBlocks ? c.turns.length : 0), 0);
  const gateDollars = gateCostUsd(GATE_TOKENS_PER_MESSAGE) * turns;
  const perTurnDollars = dollars(TOKENS_PER_TURN_ESTIMATE);
  const perTurnCeilingDollars = dollars(TOKENS_PER_TURN_CEILING);
  const checkDollarsPerTurn = checkers.reduce(
    (sum, c) => sum + checkDollars(c, CHECK_TOKENS_ESTIMATE[c]),
    0,
  );
  const checkCeilingPerTurn = checkers.reduce(
    (sum, c) => sum + checkDollars(c, CHECK_TOKENS_CEILING[c]),
    0,
  );
  const answeredTurns = turns - gateBlockedTurns;
  return {
    cases: cases.length,
    turns,
    gateBlockedTurns,
    gateDollars,
    perTurnDollars,
    perTurnCeilingDollars,
    checkers,
    checkDollarsPerTurn,
    checkDollars: checkDollarsPerTurn * answeredTurns,
    totalDollars: (perTurnDollars + checkDollarsPerTurn) * answeredTurns + gateDollars,
    // The ceiling assumes the gate catches nothing, so every turn reaches Sonnet and is checked.
    ceilingDollars: (perTurnCeilingDollars + checkCeilingPerTurn) * turns + gateDollars,
  };
}

export function formatDollars(value: number): string {
  // A gate-only turn costs a few thousandths of a cent. Show it, not $0.0000.
  if (value > 0 && value < 0.0001) return `$${value.toPrecision(2)}`;
  return `$${value.toFixed(value < 1 ? 4 : 2)}`;
}

/** The line a live run prints before it spends anything. */
export function describeEstimate(estimate: RunEstimate): string {
  return [
    `Live eval run: ${estimate.cases} cases, ${estimate.turns} user turns, Claude Sonnet 5.5.`,
    `Prices per million tokens: $2.00 input, $10.00 output, $0.10 cache read, $2.50 cache write.`,
    `Planning estimate: ${formatDollars(estimate.perTurnDollars)} per Sonnet turn, ${formatDollars(estimate.totalDollars)} for the run. ` +
      `It assumes the Clef-flash gate refuses ${estimate.gateBlockedTurns} turns before Sonnet sees them.`,
    `Ceiling with no cache hits and no gate refusals: ${formatDollars(estimate.perTurnCeilingDollars)} per turn, ${formatDollars(estimate.ceilingDollars)} for the run.`,
    `Clef-flash gate on every turn: ${formatDollars(estimate.gateDollars)}, included above.`,
    estimate.checkers.length
      ? `Accuracy check (${estimate.checkers.join(' + ')}) on every answered turn: ${formatDollars(estimate.checkDollarsPerTurn)} per turn, ${formatDollars(estimate.checkDollars)} for the run, included above.`
      : 'Accuracy check: off (EVAL_CHECKER=none).',
    'AI Gateway Unified Billing adds 5% on credit purchases. A judge model, when switched on, is extra.',
  ].join('\n');
}
