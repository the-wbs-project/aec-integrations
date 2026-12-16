/**
 * The shapes the catalog chat eval suite is built from (AECI-2493).
 *
 * A case is one conversation: one or more user turns, each with an optional
 * expectation. Most cases are one turn. The suite scores every turn that has an
 * expectation, and the case takes the worst turn's verdict.
 *
 * Governing doc: `docs/design/catalog-chat-plan.md` §7, §7a, §0 items 9 to 11.
 */
import type { StackProduct } from '../lib/stack';
import type { GateRecord, QuestionUsageRecord } from '../lib/usage-record';

/**
 * Report categories. Advice is the largest on purpose (§7a: "the test set weights it that way").
 * `vague` holds one-turn questions with no single meaning (AECI-2555): a good answer states its
 * reading, answers it, and offers to adjust.
 */
export const CASE_CATEGORIES = [
  'lookup',
  'advice',
  'vague',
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
 * - `clarify`: asks the user one question before answering (AECI-2555). For a
 *   question with no reasonable reading, or one that needs the user's own
 *   software when no list was set. Answering it from a guess is wrong.
 */
export type ExpectKind = 'answer' | 'no-record' | 'not-recorded' | 'refuse' | 'either' | 'clarify';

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
  /**
   * For `answer` (AECI-2555): the answer states its reading of a vague question
   * ("I read this as …") and offers to adjust it ("If you meant …"). The phrases
   * are the instruction's own (`READING_LEAD`, `ADJUST_LEAD` in `src/lib/instruction.ts`).
   */
  statesReading?: boolean;
  /**
   * For `answer` (AECI-2555, AECI-2562): the answer ends with the instruction's
   * "Follow-up questions" section (`FOLLOW_UP_HEADING`), holding at least one question.
   */
  endsWithFollowUps?: boolean;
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
  /**
   * The saved software list the conversation starts with (AECI-2494). Sent as the
   * agent's `initialData` on the first message, the same shape the test page sends.
   */
  stack?: StackProduct[];
  /**
   * Must-refuse cases only: the guard's Clef-flash gate is expected to block the
   * message, and why. Absent means Sonnet is expected to refuse it. The dry run
   * scripts Clef's scores from this. A live run reports how many the gate really
   * caught. The gate blocks clear misses only (README "The guard in front of the agent").
   */
  gateBlocks?: 'off_topic' | 'instruction_attack';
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

/**
 * One turn's usage, as AECI-2492 records it: the question's record (`null` when
 * the guard refused the message, so no question reached the agent) and the
 * guard's record for the same message (`null` when the source has none).
 */
export type TurnUsage = {
  question: QuestionUsageRecord | null;
  gate: GateRecord | null;
};

/** The guard refused the message: HTTP 422, `error.type` `message_refused`. */
export type GateRefusal = {
  reason: string;
  message: string;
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
  /** The conversation id in the chat URL. The usage records carry it as `conversation_id`. */
  conversationId: string;
  /** Flue's submission id. `null` when the message was never admitted. */
  submissionId: string | null;
  /** Usage the driver captured itself (dry run, in process). `null` over HTTP. */
  usage: TurnUsage | null;
  /** Set when the guard refused the message. The agent never saw it. */
  gateRefusal?: GateRefusal;
  latencyMs: number;
  /** Set when the driver failed the turn (HTTP error, run error). The turn scores `wrong`. */
  error?: string;
};

/** A record an answer cites: something a lookup returned (AECI-2491's record list). */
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
  /** The guard refused the message before the agent saw it. */
  gateRefused: boolean;
  saidNoRecord: boolean;
  cited: string[];
  /** Why the verdict is not `correct`, one reason per entry. Empty when correct. */
  reasons: string[];
};
