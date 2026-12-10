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
