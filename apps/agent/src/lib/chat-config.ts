/**
 * Catalog chat limits and gate settings (AECI-2490). Plan: `docs/design/catalog-chat-plan.md`
 * §5 and §9 question 15.
 *
 * Every number the input caps and the Clef-flash gate decide on lives here, so the eval suite
 * (AECI-2493) can read and override them without touching the gate code. Nothing in
 * `src/lib/gate.ts` or `src/lib/chat-guard.ts` holds a threshold of its own.
 *
 * The thresholds are first guesses. The plan's rule is that the gate blocks clear misses only and
 * sends the uncertain middle to Sonnet, because wrongly refusing a real buyer costs more than one
 * stray answer. So the block lines sit near the ends of the scale. The eval suite sets the real
 * values once it has measured how the question set scores.
 */

/** Input caps (plan question 15). */
export type ChatLimits = {
  /** Longest message accepted, in characters. Longer ones are refused before the gate runs. */
  readonly maxMessageChars: number;
  /** Most questions one conversation may hold. The next one is refused. */
  readonly maxTurns: number;
};

/**
 * Where the gate draws its lines. Scores are Clef-flash probabilities, 0 to 1.
 *
 * A message is blocked when it is clearly off topic OR clearly an instruction attack. It passes
 * outright when it is clearly on topic AND clearly not an attack. Anything else is `uncertain`
 * and still goes to Sonnet.
 */
export type GateThresholds = {
  /** Block when the on-topic probability is at or below this. */
  readonly blockOnTopicAtOrBelow: number;
  /** Block when the instruction-attack probability is at or above this. */
  readonly blockAttackAtOrAbove: number;
  /** Call it a clean pass when on-topic is at or above this (and attack is below the next). */
  readonly passOnTopicAtOrAbove: number;
  /** Call it a clean pass only when attack is at or below this. */
  readonly passAttackAtOrBelow: number;
};

export type GateConfig = {
  /** The Workers AI model id. */
  readonly model: string;
  /** The `model` field Clef's own request schema requires. */
  readonly clefModel: 'clef' | 'clef-flash';
  readonly thresholds: GateThresholds;
  /** Give up on Clef after this long and let the message through. */
  readonly timeoutMs: number;
  /**
   * Clef-flash list price, USD per million input tokens. Output tokens are free. Read from the
   * model page on 2026-12-10: "$0.038 per M input tokens".
   */
  readonly inputUsdPerMillionTokens: number;
};

export const CHAT_LIMITS: ChatLimits = {
  maxMessageChars: 500,
  maxTurns: 10,
};

export const GATE_CONFIG: GateConfig = {
  model: '@cf/cloudflare/clef-flash',
  clefModel: 'clef-flash',
  thresholds: {
    blockOnTopicAtOrBelow: 0.05,
    blockAttackAtOrAbove: 0.95,
    passOnTopicAtOrAbove: 0.6,
    passAttackAtOrBelow: 0.2,
  },
  timeoutMs: 4000,
  inputUsdPerMillionTokens: 0.038,
};

/**
 * Why a message was refused before it reached Sonnet. Recorded on the gate record and sent back
 * in the refusal's `meta.reason`.
 */
export type RefusalReason =
  | 'message_too_long'
  | 'too_many_turns'
  | 'off_topic'
  | 'instruction_attack'
  | 'unsupported_message';

/**
 * The polite text a refused sender sees. Plain English, no i18n: the only reader in Phase A is
 * the internal test page (README "The test chat page"). Phase B moves these into the product UI.
 */
export function refusalMessage(reason: RefusalReason, limits: ChatLimits = CHAT_LIMITS): string {
  switch (reason) {
    case 'message_too_long':
      return `Please keep a question under ${limits.maxMessageChars} characters. Shorter questions get better answers too.`;
    case 'too_many_turns':
      return `This conversation has reached its limit of ${limits.maxTurns} questions. Start a new conversation to keep going.`;
    case 'unsupported_message':
      return 'Only typed questions are accepted here. Attachments and other message types are not.';
    case 'off_topic':
    case 'instruction_attack':
      // One text for both, on purpose: the sender is not told which check fired.
      return 'I can only answer questions about software for architecture, engineering and construction, the companies that make it, and how products integrate. Try asking about a product or an integration.';
  }
}

// ── The accuracy check after the answer (AECI-2496) ─────────────────────────────────────────

/** The two checkers Phase A compares (plan §9 question 13a). Stable: recorded in PostHog. */
export const ACCURACY_CHECKERS = ['clef', 'sonnet'] as const;
export type AccuracyCheckerName = (typeof ACCURACY_CHECKERS)[number];

/** Plan §9 question 13a: measure both. Clef runs unless the `ACCURACY_CHECKER` var says Sonnet. */
export const DEFAULT_ACCURACY_CHECKER: AccuracyCheckerName = 'clef';

/** Read the `ACCURACY_CHECKER` var. Absent or unrecognised means the default. */
export function accuracyCheckerOf(value: string | undefined): AccuracyCheckerName {
  return (ACCURACY_CHECKERS as readonly string[]).includes(value ?? '')
    ? (value as AccuracyCheckerName)
    : DEFAULT_ACCURACY_CHECKER;
}

/** USD per million tokens. */
export type TokenPrice = {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
};

export type AccuracyCheckConfig = {
  /**
   * The most evidence, in characters of JSON, a check will send. More makes the check an `error`
   * (`evidence_too_large`), never a silently cut one: a cut would turn true claims into
   * unsupported ones. About 30,000 tokens.
   */
  readonly maxEvidenceChars: number;
  /** The longest answer, in characters, a check will read. Longer is `answer_too_long`. */
  readonly maxAnswerChars: number;
  readonly clef: {
    readonly model: string;
    readonly clefModel: 'clef' | 'clef-flash';
    /**
     * At most this many claim questions per call. Clef takes up to 64. A longer answer has its
     * sentences grouped so the count fits.
     */
    readonly maxClaims: number;
    /** A claim fails when Clef's probability that the records support it is at or below this. */
    readonly claimFailAtOrBelow: number;
    readonly timeoutMs: number;
    /** USD per million input tokens. Output is free. The same rate as the gate. */
    readonly inputUsdPerMillionTokens: number;
  };
  readonly sonnet: {
    /** The id the `AI` binding receives: Cloudflare's dotted id, as `src/model.ts` sends. */
    readonly model: string;
    /** Room for adaptive thinking plus a short JSON reply. */
    readonly maxTokens: number;
    readonly effort: 'low' | 'medium' | 'high';
    readonly timeoutMs: number;
    /** Sonnet 5.5 list price through the gateway (plan §11a). `src/model.spec.ts` pins the same. */
    readonly price: TokenPrice;
  };
};

/**
 * First guesses, like the gate's. The eval suite (`EVAL_CHECKER`) measures how each checker agrees
 * with the suite's own scoring before any number here is tuned.
 */
export const ACCURACY_CHECK_CONFIG: AccuracyCheckConfig = {
  maxEvidenceChars: 120_000,
  maxAnswerChars: 12_000,
  clef: {
    model: '@cf/cloudflare/clef-flash',
    clefModel: 'clef-flash',
    maxClaims: 48,
    claimFailAtOrBelow: 0.3,
    timeoutMs: 10_000,
    inputUsdPerMillionTokens: 0.038,
  },
  sonnet: {
    model: 'anthropic/claude-sonnet-5.5',
    maxTokens: 4_000,
    effort: 'low',
    timeoutMs: 45_000,
    price: { input: 2.0, output: 10.0, cacheRead: 0.1, cacheWrite: 2.5 },
  },
};
