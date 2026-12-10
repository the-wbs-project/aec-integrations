import type { EvalCase, TurnTrace } from '../types';

/**
 * Runs one case as one conversation and returns a trace per user turn.
 *
 * A driver never throws for a failed turn: it records `error` on the trace, so
 * one bad case cannot stop the run or hide the cases after it.
 */
export interface Driver {
  readonly name: string;
  converse(testCase: EvalCase): Promise<TurnTrace[]>;
  close(): Promise<void>;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
