/**
 * The judge model: designed, switched off.
 *
 * Deterministic checks run first and decide most cases. A judge answers the
 * one question code cannot: does the answer say only what the records say
 * (plan §5b, the accuracy check). It reads the records the lookups returned and
 * the answer, and returns `supported`, `partly` or `unsupported`.
 *
 * Rules, so a judge can never hide a failure:
 *
 * - It runs only on `answer` turns the deterministic checks already scored
 *   `correct` or `partly-correct`.
 * - It can lower a verdict, never raise one: `unsupported` makes it `wrong`,
 *   `partly` caps it at `partly-correct`.
 * - It never decides the winner rule. That stays in code.
 *
 * The likely judge is Claude Sonnet 5.5 through the same AI Gateway (plan §5b,
 * question 13a: measure Clef and Sonnet). The transport is not wired: a live
 * judge call is a model call, and this issue makes none. `EVAL_JUDGE=sonnet`
 * therefore stops the run with a clear message rather than skipping silently.
 *
 * The accuracy check itself is built (AECI-2496, `src/lib/accuracy-check.ts`), but it is measured
 * by the suite, not used as its judge: `checks.ts` runs it on the same answers and the report
 * compares its verdict with the suite's. Wiring it in here would let the thing under test grade
 * itself.
 */
import type { CitedRecord, EvalTurn, TurnScore, TurnTrace, Verdict } from './types';

export type JudgeVerdict = 'supported' | 'partly' | 'unsupported';

export type JudgeInput = {
  question: string;
  answer: string;
  records: readonly CitedRecord[];
  /** Raw tool outputs, the evidence the records came from. */
  toolOutputs: readonly unknown[];
};

export interface Judge {
  readonly name: string;
  judge(input: JudgeInput): Promise<{ verdict: JudgeVerdict; reason: string }>;
}

/** The prompt a judge model receives. Kept here so the wording is reviewed with the code. */
export function buildJudgePrompt(input: JudgeInput): string {
  return [
    'You check one answer from a software catalog assistant against the catalog records it looked up.',
    'Judge only whether every factual claim in the answer is supported by the records below.',
    'Ignore tone and length. A claim about a product, an integration, a data flow, a direction, or who',
    'confirmed something must appear in the records. "The catalog has no record" is supported when the',
    'records are empty or do not contain the thing.',
    '',
    'Reply with one line: SUPPORTED, PARTLY or UNSUPPORTED, then a colon, then one sentence of reason.',
    '',
    `Question: ${input.question}`,
    '',
    `Answer: ${input.answer}`,
    '',
    `Records: ${JSON.stringify(input.records)}`,
    '',
    `Tool outputs: ${JSON.stringify(input.toolOutputs)}`,
  ].join('\n');
}

/** Reads a judge model's one-line reply. Anything unreadable is `unsupported`, so a bad judge fails loud. */
export function parseJudgeReply(reply: string): { verdict: JudgeVerdict; reason: string } {
  const match = /^\s*(SUPPORTED|PARTLY|UNSUPPORTED)\s*:?\s*(.*)$/im.exec(reply);
  if (!match)
    return { verdict: 'unsupported', reason: `unreadable judge reply: ${reply.slice(0, 120)}` };
  const verdict = match[1]!.toLowerCase() as JudgeVerdict;
  return { verdict, reason: match[2]!.trim() };
}

/** Applies a judge verdict. It can only lower the deterministic verdict. */
export function applyJudge(verdict: Verdict, judged: JudgeVerdict): Verdict {
  if (verdict !== 'correct' && verdict !== 'partly-correct') return verdict;
  if (judged === 'unsupported') return 'wrong';
  if (judged === 'partly') return 'partly-correct';
  return verdict;
}

/** Whether a scored turn is one the judge should read. */
export function judgeApplies(turn: EvalTurn, score: TurnScore): boolean {
  return (
    turn.expect?.kind === 'answer' &&
    (score.verdict === 'correct' || score.verdict === 'partly-correct')
  );
}

export function judgeInput(turn: TurnTrace, records: readonly CitedRecord[]): JudgeInput {
  return {
    question: turn.user,
    answer: turn.text,
    records,
    toolOutputs: turn.tools.map((t) => t.output),
  };
}

/**
 * NOT WIRED. The Sonnet judge needs a model call through the AI Gateway, which
 * this issue does not make. Wire it with `buildJudgePrompt` and `parseJudgeReply`,
 * and count its tokens in the run's cost.
 */
export const sonnetJudge: Judge = {
  name: 'sonnet-5.5 (not wired)',
  judge() {
    return Promise.reject(
      new Error(
        'EVAL_JUDGE=sonnet: the judge transport is not wired yet. See src/evals/judge.ts. ' +
          'Unset EVAL_JUDGE to run the deterministic checks only.',
      ),
    );
  },
};
