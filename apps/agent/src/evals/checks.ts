/**
 * The accuracy checkers in the eval suite (AECI-2496). Plan: `docs/design/catalog-chat-plan.md`
 * §5b, §9 question 13a, §10 item 8a.
 *
 * The suite scores every answer itself. This module runs one or both checkers on the same
 * answers, and the runner compares each checker's verdict with the suite's. So the suite is the
 * reference and the checker is what is measured. A checker never changes a case's verdict.
 *
 * | `EVAL_CHECKER` | Runs |
 * | --- | --- |
 * | `clef` | Clef-flash only |
 * | `sonnet` | Sonnet 5.5 only |
 * | `both` | Both, on the same answer, at the same time. The comparison run. |
 * | `none` | No check |
 *
 * - **Dry.** The checkers run in process, on the turn's own text and lookup results, against a
 *   stub `AI` binding that passes every answer. That proves the wiring and the arithmetic, not a
 *   checker. Cost comes from the stub's token counts.
 * - **Live.** The suite calls the deployed Worker's `POST /check` with the turn's ids, as the
 *   test page does, and asks for the checkers by name. The Worker reads the answer and records
 *   from the conversation itself. Each check costs real money, so `cost.ts` adds it to the
 *   estimate printed before the run.
 */
import {
  runAccuracyChecks,
  type AccuracyAiBinding,
  type AccuracyCheckResult,
} from '../lib/accuracy-check';
import { ACCURACY_CHECKERS, type AccuracyCheckerName } from '../lib/chat-config';
import type { TurnTrace } from './types';

/** One checker's result on one turn, plus the wait the suite saw. */
export type TurnCheck = AccuracyCheckResult & {
  /** Time from asking for the check to having its verdict. Live: the HTTP round trip. */
  waitMs: number;
};

export interface CheckSource {
  readonly name: string;
  readonly checkers: readonly AccuracyCheckerName[];
  /** One result per checker, in order. Empty when the turn has no answer to check. */
  check(turn: TurnTrace): Promise<TurnCheck[]>;
}

export const CHECKER_MODES = ['none', 'clef', 'sonnet', 'both'] as const;
export type CheckerMode = (typeof CHECKER_MODES)[number];

export function checkersFor(mode: CheckerMode): AccuracyCheckerName[] {
  if (mode === 'both') return [...ACCURACY_CHECKERS];
  if (mode === 'none') return [];
  return [mode];
}

/** A turn has an answer to check when the agent answered it, as the test page decides. */
export function checkable(turn: TurnTrace): boolean {
  return turn.submissionId !== null && !turn.gateRefusal && !turn.error && turn.text.trim() !== '';
}

export const noChecks: CheckSource = {
  name: 'none (EVAL_CHECKER=none)',
  checkers: [],
  check: async () => [],
};

/** Stub token counts for the dry checkers, so cost arithmetic runs. Guesses, not measurements. */
export const DRY_CHECK_TOKENS = { clefInput: 3_000, sonnetInput: 4_000, sonnetOutput: 150 };

/**
 * A stub `AI` binding that passes every claim (Clef) and every answer (Sonnet). Exported so the
 * unit lane can build a failing one.
 */
export function passingCheckBinding(): AccuracyAiBinding {
  return {
    async run(model, inputs) {
      if (model.startsWith('@cf/')) {
        const ids = Object.keys((inputs as { questions?: object }).questions ?? {});
        return {
          answers: Object.fromEntries(ids.map((id) => [id, { type: 'noul', noul: 0.9 }])),
          usage: { input_tokens: DRY_CHECK_TOKENS.clefInput },
        };
      }
      return {
        content: [{ type: 'text', text: '{"verdict":"pass"}' }],
        stop_reason: 'end_turn',
        usage: {
          input_tokens: DRY_CHECK_TOKENS.sonnetInput,
          output_tokens: DRY_CHECK_TOKENS.sonnetOutput,
        },
      };
    },
  };
}

/** Dry: the real checkers in process, on the turn's own text and successful lookup results. */
export function dryChecks(
  checkers: readonly AccuracyCheckerName[],
  ai: AccuracyAiBinding = passingCheckBinding(),
): CheckSource {
  return {
    name: `in process, stub AI binding that passes every answer (${checkers.join(' + ')})`,
    checkers,
    async check(turn) {
      if (checkers.length === 0 || !checkable(turn)) return [];
      const evidence = turn.tools.flatMap((t) =>
        t.isError || t.output === undefined ? [] : [{ lookup: t.name, result: t.output }],
      );
      const started = Date.now();
      const results = await runAccuracyChecks(
        checkers,
        ai,
        { answer: turn.text, evidence },
        { gatewayId: 'eval-dry' },
      );
      const waitMs = Date.now() - started;
      return results.map((r) => ({ ...r, waitMs }));
    },
  };
}

export type LiveCheckOptions = {
  /** The agent mount URL. `/check` is on the same origin. */
  mountUrl: string;
  accessClientId: string;
  accessClientSecret: string;
  toolToken: string;
  timeoutMs: number;
};

/** An error result for every checker, when the route itself could not answer. */
function routeFailed(checkers: readonly AccuracyCheckerName[], waitMs: number): TurnCheck[] {
  return checkers.map((checker) => ({
    checker,
    model: 'unknown',
    verdict: 'error',
    unsupportedClaims: [],
    claimsChecked: null,
    durationMs: waitMs,
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    errorType: 'call_failed',
    waitMs,
  }));
}

/** Live: the deployed Worker's `POST /check`, as the test page calls it. */
export function liveChecks(
  checkers: readonly AccuracyCheckerName[],
  options: LiveCheckOptions,
  fetcher: typeof fetch = fetch,
): CheckSource {
  const url = `${new URL(options.mountUrl).origin}/check`;
  return {
    name: `deployed Worker POST /check (${checkers.join(' + ')})`,
    checkers,
    async check(turn) {
      if (checkers.length === 0 || !checkable(turn)) return [];
      const started = Date.now();
      try {
        const res = await fetcher(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${options.toolToken}`,
            'CF-Access-Client-Id': options.accessClientId,
            'CF-Access-Client-Secret': options.accessClientSecret,
          },
          body: JSON.stringify({
            conversationId: turn.conversationId,
            submissionId: turn.submissionId,
            checkers,
          }),
          signal: AbortSignal.timeout(options.timeoutMs),
        });
        const body = (await res.json()) as { results?: AccuracyCheckResult[] };
        const waitMs = Date.now() - started;
        if (!res.ok || !Array.isArray(body.results)) return routeFailed(checkers, waitMs);
        return body.results.map((r) => ({ ...r, waitMs }));
      } catch {
        return routeFailed(checkers, Date.now() - started);
      }
    },
  };
}
