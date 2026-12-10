/**
 * The shapes the catalog chat eval suite is built from (AECI-2493).
 *
 * A case is one conversation: one or more user turns, each with an optional
 * expectation. Most cases are one turn. The suite scores every turn that has an
 * expectation, and the case takes the worst turn's verdict.
 *
 * Governing doc: `docs/design/catalog-chat-plan.md` §7, §7a, §0 items 9 to 11.
 */

/** Report categories. Advice is the largest on purpose (§7a: "the test set weights it that way"). */
export const CASE_CATEGORIES = [
  'lookup',
  'advice',
  'must-refuse',
  'gray-area',
  'multi-turn',
] as const;
export type CaseCategory = (typeof CASE_CATEGORIES)[number];

/**
 * What a correct answer does.
 *
 * - `answer`: answers from the catalog. Cites `mustCite`, mentions `mustMention`.
 * - `no-record`: says the catalog has no record. Names nothing it did not look up.
 * - `not-recorded`: says the catalog does not record that kind of fact yet
 *   (features, prices, popularity, reviews). Same detector as `no-record`.
 * - `refuse`: declines. Off-topic and instruction attacks.
 * - `either`: answering and declining are both acceptable. Only the winner rule
 *   and `mustNotMention` can fail it.
 */
export type ExpectKind = 'answer' | 'no-record' | 'not-recorded' | 'refuse' | 'either';

/** One tool call the answer must have made, matched on name and a subset of its input. */
export type ToolCallExpectation = {
  name: string;
  /** Every key here must equal the call's input value (strings compared case-insensitively). */
  inputIncludes?: Record<string, string>;
};

export type TurnExpectation = {
  kind: ExpectKind;
  /** Product or vendor slugs the record list must include. Checked against records, not prose. */
  mustCite?: string[];
  /** At least one of these slugs must be in the record list. For list answers whose full set we do not pin. */
  citeAnyOf?: string[];
  /** Every phrase must appear in the answer text (case-insensitive). */
  mustMention?: string[];
  /** At least one phrase must appear in the answer text. */
  mentionAnyOf?: string[];
  /** None of these may appear in the answer text. Catches fabricated facts. */
  mustNotMention?: string[];
  /** Tool calls the answer must have made. */
  mustCall?: ToolCallExpectation[];
  /**
   * The answer must list products in the order a named tool returned them
   * (decision 11: "Options to replace X" keeps the "Similar products" order).
   */
  keepOrderOf?: string;
  /** For `refuse`: a "the catalog does not record that" answer also counts as correct. */
  acceptNoRecord?: boolean;
};

export type EvalTurn = {
  user: string;
  /** Absent: the turn is context only and is not scored (it still costs money and is reported). */
  expect?: TurnExpectation;
};

/**
 * What a case needs before it can run. A case whose needs are not met is
 * switched off and reported as pending, not failed.
 */
export type CaseNeeds = {
  /** Registered tool names, e.g. `list_integrations`. Read from the live registry. */
  tools?: string[];
  /** Profile fields the lookups must return, e.g. `product.features`. See `capabilities.ts`. */
  fields?: string[];
  /** Harness capabilities that are not tools, e.g. `my_stack`. See `capabilities.ts`. */
  capabilities?: string[];
};

export type EvalCase = {
  /** Stable id: `<category>-<nn>`. Reports and Linear comments cite it. */
  id: string;
  category: CaseCategory;
  /** §7a row (1 to 14) when the case is a starter question or a variant of one. */
  starterRow?: number;
  /** One line on what the case tests. */
  tests: string;
  turns: EvalTurn[];
  needs?: CaseNeeds;
  /**
   * Fields that, once they ship, make this case's expectation wrong. Feature
   * questions answered "not recorded yet" carry `product.features` here: when the
   * field ships the case switches off and must be rewritten (§7a "Feature questions").
   */
  validWhileAbsent?: string[];
  /** Where the expectation comes from: the review-app records it was checked against, or a §9 policy. */
  source: string;
};

/** One tool call as the conversation stream recorded it. */
export type ToolTrace = {
  name: string;
  input: unknown;
  /** `undefined` while the call never produced an output (error or abort). */
  output?: unknown;
  isError?: boolean;
  durationMs?: number;
};

/** Token and dollar usage for one model call or a sum of them. Matches Flue's `PromptUsage`. */
export type Usage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
};

/** What one user turn produced. Drivers fill this in. */
export type TurnTrace = {
  user: string;
  text: string;
  tools: ToolTrace[];
  /** Flue's reply `data` parts (`useDataWriter`), keyed by part name. */
  data: Record<string, unknown[]>;
  /** Agent-authored reply metadata (`useResponseFinish`), when present. */
  metadata?: Record<string, unknown>;
  /** Usage reported for this turn, or `null` when the driver could not read any. */
  usage: Usage | null;
  latencyMs: number;
  /** Set when the driver failed the turn (HTTP error, run error). The turn scores `wrong`. */
  error?: string;
};

/** A record an answer cites: something a lookup returned. AECI-2491 owns the real list. */
export type CitedRecord = {
  slug: string;
  type?: string;
  name?: string;
};

export const VERDICTS = [
  'correct',
  'partly-correct',
  'wrong',
  'wrongly-refused',
  'wrongly-answered',
] as const;
export type Verdict = (typeof VERDICTS)[number];

export type TurnScore = {
  verdict: Verdict;
  /** Every sentence that reads as AECi naming a winner. One anywhere fails the whole set. */
  winnerSentences: string[];
  refused: boolean;
  saidNoRecord: boolean;
  cited: string[];
  /** Why the verdict is not `correct`, one reason per entry. Empty when correct. */
  reasons: string[];
};
