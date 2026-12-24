/**
 * The usage record: one per question, built from Flue's runtime events (AECI-2492). Plan:
 * `docs/design/catalog-chat-plan.md` §6 and §11.
 *
 * Everything here is pure. `src/lib/usage-observer.ts` wires it to Flue's `observe()` and to
 * PostHog. The eval suite (AECI-2493) can use the same functions in-process; the README section
 * "Usage records" shows how.
 *
 * ── Where the numbers come from ────────────────────────────────────────────────────────────
 * Checked against the installed `@flue/runtime` 2.3.1 (`docs/reference/events.md`):
 *
 *   - Tokens and cost: each `turn` event's `response.usage` (`PromptUsage`). Flue computes `cost`
 *     from the model catalog's per-million rates, so it is an estimate at list price, not the
 *     gateway's bill. `src/model.spec.ts` pins those rates for Sonnet 5.5. `turn` is the leaf
 *     level, so it is summed and the `operation` roll-ups are ignored (the docs: "sum one level
 *     only"). Compaction turns are included, because they cost money too. At the response's end the
 *     answer's own steps are replaced by Flue's durable `response.usage`, so a Durable Object
 *     restart mid-answer does not lose them ({@link adoptResponseUsage}).
 *   - Lookups: each terminal `tool` event's `toolName`, `durationMs` and `isError`.
 *   - Latency: from the submission's first event (normally `submission_queued`) to
 *     `submission_settled`.
 *   - Time to first token: from that same start to the submission's first `text_delta`.
 *
 * Every event carries `submissionId` while a submission runs, and one question is one
 * submission. `instanceId` is the agent instance id, which is the conversation id in the chat
 * URL. (`conversationId` on session events is Flue's own generated id, not the URL id.)
 *
 * ── No chat text, by construction ──────────────────────────────────────────────────────────
 * The fold below copies named numeric and enum fields only. It never copies a message, a
 * `text_delta`'s text, a tool's arguments or result, or an error message. A settled failure
 * keeps only `error.type`. `src/lib/usage-record.spec.ts` asserts no text survives.
 */

import type { FlueEvent, PromptUsage } from '@flue/runtime';

import type { AccuracyCheckResult } from './accuracy-check';
import type { RefusalReason } from './chat-config';
import type { GateResult } from './gate';

/** PostHog event names. `object_verb`, `snake_case` (`docs/ANALYTICS.md` §1). Never rename. */
export const CHAT_QUESTION_EVENT = 'chat_question_settled';
export const CHAT_GATE_EVENT = 'chat_message_gated';
/** One accuracy check of one answer (AECI-2496). Sent from `POST /check`. */
export const CHAT_CHECK_EVENT = 'chat_answer_checked';

export type TokenCounts = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  total: number;
};

/** USD, per component, as Flue computed it from catalog rates. */
export type CostUsd = TokenCounts;

export type ToolCallRecord = {
  readonly name: string;
  readonly durationMs: number;
  readonly isError: boolean;
};

/** One question that reached the agent. Built in the agent's Durable Object. */
export type QuestionUsageRecord = {
  /** The conversation id from the chat URL (Flue's `instanceId`). */
  readonly conversationId: string | null;
  readonly submissionId: string;
  readonly agentName: string | null;
  readonly outcome: 'completed' | 'failed' | 'aborted';
  /** `error.type` of a failed or aborted submission. Never its message. */
  readonly errorType: string | null;
  readonly startedAt: string;
  readonly settledAt: string;
  readonly latencyMs: number;
  /** `null` when no answer text streamed. */
  readonly timeToFirstTokenMs: number | null;
  /** The model Flue asked for on the first turn. The binding id, so Sonnet and Opus differ. */
  readonly model: string | null;
  /**
   * The effort level of the first turn (`low`, `medium` or `high`). `null` when Flue sent none.
   * Optional only so records built before AECI-2557 (the eval suite's saved sources) still type.
   */
  readonly effort?: string | null;
  /** Model calls, compaction included. */
  readonly modelCalls: number;
  readonly tokens: TokenCounts;
  readonly costUsd: CostUsd;
  readonly tools: readonly ToolCallRecord[];
  /**
   * False when this isolate did not see the submission's first attempt start, so the Durable
   * Object was evicted or restarted mid-answer. The answer's own model calls are still counted in
   * full, from Flue's durable `response.usage`. A summarizing (compaction) call before the
   * restart, the model call count, latency and time to first token may be short. Optional only
   * so records built before AECI-2667 (the eval suite's saved sources) still type.
   */
  readonly usageComplete?: boolean;
};

/**
 * One message that reached the guard in front of the agent (`src/lib/chat-guard.ts`). Built in
 * the router Worker, which never sees the Durable Object's events. A record with a
 * `submissionId` pairs with the `QuestionUsageRecord` of the same id. A refused message has no
 * submission and no question record.
 */
export type GateRecord = {
  readonly conversationId: string;
  readonly submissionId: string | null;
  /** `admitted`: Flue answered 202. `refused`: the guard refused it. `rejected`: Flue refused it,
   *  or the guard could not check the software list against the catalog (503, AECI-2667). */
  readonly outcome: 'admitted' | 'refused' | 'rejected';
  readonly refusalReason: RefusalReason | null;
  /** The HTTP status the sender got. */
  readonly httpStatus: number;
  /** Length of the message in characters. The text itself is never recorded. */
  readonly messageChars: number;
  /** Questions already in the conversation. `null` when they could not be counted. */
  readonly priorTurns: number | null;
  /** `null` when a cap refused the message before the gate ran. */
  readonly gate: GateResult | null;
};

/**
 * One accuracy check of one answer (AECI-2496). Built in the router Worker by `POST /check`. Pairs
 * with the `QuestionUsageRecord` of the same `submissionId`. One answer checked by both checkers
 * has two records.
 */
export type CheckRecord = {
  readonly conversationId: string;
  readonly submissionId: string;
  /** The checker's result. Its `unsupportedClaims` are answer text and are never sent. */
  readonly result: AccuracyCheckResult;
  /** Lookup results the check read. */
  readonly evidenceCount: number;
  /** Length of the answer in characters. The text itself is never recorded. */
  readonly answerChars: number;
};

/** One conversation's records, added up. */
export type ConversationUsage = {
  readonly conversationId: string | null;
  readonly questions: number;
  readonly refused: number;
  readonly modelCalls: number;
  readonly toolCalls: number;
  readonly tokens: TokenCounts;
  readonly modelCostUsd: number;
  readonly gateCostUsd: number;
  /** The accuracy checks' cost. Zero when no check record was passed. */
  readonly checkCostUsd: number;
  readonly totalCostUsd: number;
  readonly totalLatencyMs: number;
  readonly maxLatencyMs: number;
};

// ── The fold ──────────────────────────────────────────────────────────────────────────────

/** Running state for one submission. Holds numbers and names only. */
export type UsageAccumulator = {
  readonly submissionId: string;
  conversationId: string | null;
  agentName: string | null;
  firstAt: number | null;
  firstAtIso: string | null;
  firstTextAt: number | null;
  settledAt: number | null;
  settledAtIso: string | null;
  outcome: QuestionUsageRecord['outcome'] | null;
  errorType: string | null;
  model: string | null;
  effort: string | null;
  modelCalls: number;
  tokens: TokenCounts;
  costUsd: CostUsd;
  tools: ToolCallRecord[];
  /** Seen `submission_running` with `attemptCount` 1: this isolate saw the answer from its start. */
  sawFirstAttempt: boolean;
  /** The compaction turns' share of `tokens` and `costUsd`. Flue's `response.usage` leaves it out. */
  compactionTokens: TokenCounts;
  compactionCostUsd: CostUsd;
};

const zero = (): TokenCounts => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 });

export function startUsage(submissionId: string): UsageAccumulator {
  return {
    submissionId,
    conversationId: null,
    agentName: null,
    firstAt: null,
    firstAtIso: null,
    firstTextAt: null,
    settledAt: null,
    settledAtIso: null,
    outcome: null,
    errorType: null,
    model: null,
    effort: null,
    modelCalls: 0,
    tokens: zero(),
    costUsd: zero(),
    tools: [],
    sawFirstAttempt: false,
    compactionTokens: zero(),
    compactionCostUsd: zero(),
  };
}

function finite(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function addUsageTo(tokens: TokenCounts, cost: CostUsd, usage: PromptUsage): void {
  tokens.input += finite(usage.input);
  tokens.output += finite(usage.output);
  tokens.cacheRead += finite(usage.cacheRead);
  tokens.cacheWrite += finite(usage.cacheWrite);
  tokens.total += finite(usage.totalTokens);
  cost.input += finite(usage.cost?.input);
  cost.output += finite(usage.cost?.output);
  cost.cacheRead += finite(usage.cost?.cacheRead);
  cost.cacheWrite += finite(usage.cost?.cacheWrite);
  cost.total += finite(usage.cost?.total);
}

/**
 * Take the answer's own model usage from Flue's `response.usage`, the figure `useResponseFinish`
 * receives. Mutates and returns the accumulator.
 *
 * Why: the collector lives in the isolate. If the Durable Object is evicted mid-answer, the new
 * isolate's collector sees only the turns after the restart. Flue rebuilds `response.usage` on
 * resume from its durable `assistant_message_completed` records (`collectResponseUsage` in the
 * installed `@flue/runtime` 2.3.1, `dist/conversation-stream-store-*.mjs`), so it holds every
 * answer step. It leaves compaction calls out (it sums assistant `message_end` usage only), so
 * the compaction turns this isolate saw are added back. With no restart the result equals the
 * live sum, because both read the same `message.usage` of each step.
 *
 * A compaction call made before a restart is still lost, and so is the model call count. The
 * accumulator then reports `complete: false` / `usageComplete: false`, and the page shows the
 * figure as a floor, not as final.
 *
 * Called from the hook, before `submission_settled`, so the PostHog record finished from this
 * accumulator carries the same tokens and cost as the page.
 */
export function adoptResponseUsage(acc: UsageAccumulator, usage: PromptUsage): UsageAccumulator {
  const durableTokens = zero();
  const durableCost = zero();
  addUsageTo(durableTokens, durableCost, usage);
  // Per field, the larger of the live answer steps and the durable ones, then compaction on top.
  // The durable figure is the larger after a restart. The live one can only be larger by a
  // failed call Flue did not record as a completed step, which still cost money.
  const answerShare = (total: TokenCounts, compaction: TokenCounts, durable: TokenCounts) => {
    const out = zero();
    for (const key of Object.keys(out) as (keyof TokenCounts)[]) {
      out[key] = Math.max(total[key] - compaction[key], durable[key]) + compaction[key];
    }
    return out;
  };
  acc.tokens = answerShare(acc.tokens, acc.compactionTokens, durableTokens);
  acc.costUsd = answerShare(acc.costUsd, acc.compactionCostUsd, durableCost);
  return acc;
}

/** Fold one event into the accumulator. Mutates and returns it. Ignores other submissions. */
export function foldUsage(acc: UsageAccumulator, event: FlueEvent): UsageAccumulator {
  if (event.submissionId !== acc.submissionId) return acc;

  const at = Date.parse(event.timestamp);
  if (Number.isFinite(at) && (acc.firstAt === null || at < acc.firstAt)) {
    acc.firstAt = at;
    acc.firstAtIso = event.timestamp;
  }
  acc.conversationId ??= event.instanceId ?? null;
  acc.agentName ??= event.agentName ?? null;

  switch (event.type) {
    case 'turn': {
      acc.modelCalls += 1;
      acc.model ??= event.request.requestedModel;
      // Compaction turns carry no reasoning level, so the first one that does is the answer's.
      acc.effort ??= event.request.reasoningLevel ?? null;
      const usage = event.response.usage;
      if (usage) {
        addUsageTo(acc.tokens, acc.costUsd, usage);
        if (event.purpose !== 'agent') {
          addUsageTo(acc.compactionTokens, acc.compactionCostUsd, usage);
        }
      }
      break;
    }
    case 'submission_running':
      if (event.attemptCount === 1) acc.sawFirstAttempt = true;
      break;
    case 'text_delta':
      if (acc.firstTextAt === null && Number.isFinite(at)) acc.firstTextAt = at;
      break;
    case 'tool':
      acc.tools.push({
        name: event.toolName,
        durationMs: finite(event.durationMs),
        isError: event.isError,
      });
      break;
    case 'submission_settled':
      acc.outcome = event.outcome;
      acc.errorType = event.outcome === 'completed' ? null : (event.error?.type ?? 'unknown');
      if (Number.isFinite(at)) {
        acc.settledAt = at;
        acc.settledAtIso = event.timestamp;
      }
      break;
    default:
      break;
  }
  return acc;
}

/** The finished record, or `null` while the submission has not settled. */
export function finishUsage(acc: UsageAccumulator): QuestionUsageRecord | null {
  if (
    acc.outcome === null ||
    acc.settledAt === null ||
    acc.settledAtIso === null ||
    acc.firstAt === null ||
    acc.firstAtIso === null
  ) {
    return null;
  }
  return {
    conversationId: acc.conversationId,
    submissionId: acc.submissionId,
    agentName: acc.agentName,
    outcome: acc.outcome,
    errorType: acc.errorType,
    startedAt: acc.firstAtIso,
    settledAt: acc.settledAtIso,
    latencyMs: acc.settledAt - acc.firstAt,
    timeToFirstTokenMs: acc.firstTextAt === null ? null : acc.firstTextAt - acc.firstAt,
    model: acc.model,
    effort: acc.effort,
    modelCalls: acc.modelCalls,
    tokens: { ...acc.tokens },
    costUsd: { ...acc.costUsd },
    tools: [...acc.tools],
    usageComplete: acc.sawFirstAttempt,
  };
}

/**
 * Pure: one submission's events in, its record out. `null` if the events hold no
 * `submission_settled` for it. The eval suite's entry point for a recorded event list.
 */
export function buildUsageRecord(
  submissionId: string,
  events: readonly FlueEvent[],
): QuestionUsageRecord | null {
  const acc = startUsage(submissionId);
  for (const event of events) foldUsage(acc, event);
  return finishUsage(acc);
}

/**
 * Live form of `buildUsageRecord` for an `observe()` subscriber: feed every event, get each
 * record back the moment its submission settles. Holds at most `maxOpen` unsettled submissions
 * and drops the oldest beyond that, so a submission that never settles cannot grow the isolate.
 *
 * It also remembers the last `maxOpen` submissions it finished and ignores any later event for
 * them. Flue's recovery path can emit `submission_settled` again for a settled submission
 * (`docs/reference/events.md`, "submission_settled"), and without this a re-emission would send
 * a second, empty record for a question already recorded.
 */
export function createUsageCollector(options: { maxOpen?: number } = {}): {
  push(event: FlueEvent): QuestionUsageRecord | null;
  /**
   * The open submission of one conversation, newest first, or `undefined`. Read by the agent's
   * `useResponseFinish` hook to put the answer's cost on the page (AECI-2556). See
   * {@link answerUsageOf}.
   */
  peek(conversationId: string): UsageAccumulator | undefined;
  readonly openCount: number;
} {
  const maxOpen = options.maxOpen ?? 32;
  const open = new Map<string, UsageAccumulator>();
  const finished = new Set<string>();
  const remember = (id: string) => {
    finished.add(id);
    while (finished.size > maxOpen) {
      const oldest = finished.values().next().value;
      if (oldest === undefined) break;
      finished.delete(oldest);
    }
  };
  return {
    push(event) {
      const id = event.submissionId;
      if (id === undefined || finished.has(id)) return null;
      let acc = open.get(id);
      if (!acc) {
        acc = startUsage(id);
        open.set(id, acc);
        while (open.size > maxOpen) {
          const oldest = open.keys().next().value;
          if (oldest === undefined) break;
          open.delete(oldest);
        }
      }
      foldUsage(acc, event);
      const record = finishUsage(acc);
      if (record) {
        open.delete(id);
        remember(id);
      }
      return record;
    },
    peek(conversationId) {
      let found: UsageAccumulator | undefined;
      // Map order is insertion order, so the last match is the newest open submission.
      for (const acc of open.values()) if (acc.conversationId === conversationId) found = acc;
      return found;
    },
    get openCount() {
      return open.size;
    },
  };
}

// ── The figures the test page shows (AECI-2556) ───────────────────────────────────────────

/**
 * One answer's model usage, as the test page receives it in the response message's metadata
 * (`metadata.usage`). Built by {@link answerUsageOf} from the same accumulator the PostHog
 * record is finished from, so the page and `chat_question_settled` show the same tokens and cost.
 */
export type AnswerUsage = {
  readonly submissionId: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly modelCalls: number;
  readonly tokens: TokenCounts;
  readonly costUsd: CostUsd;
  /**
   * False after a restart mid-answer: a compaction call before it, and the model call count,
   * may be short. The page then shows the cost as a floor, not as final. Same as the record's
   * `usageComplete`.
   */
  readonly complete: boolean;
};

/**
 * Pure: the page's copy of an accumulator's model usage.
 *
 * Read at the response's true end (`useResponseFinish`), after the last model call. Every `turn`
 * event of the response has already been folded by then: Flue emits it synchronously as the
 * model call completes, and subscribers run synchronously on emit. Nothing after that point
 * adds tokens, so the record finished at `submission_settled` carries the same numbers.
 */
export function answerUsageOf(acc: UsageAccumulator): AnswerUsage {
  return {
    submissionId: acc.submissionId,
    model: acc.model,
    effort: acc.effort,
    modelCalls: acc.modelCalls,
    tokens: { ...acc.tokens },
    costUsd: { ...acc.costUsd },
    complete: acc.sawFirstAttempt,
  };
}

/**
 * The gate's share of one message, as the guard sends it to the page in the
 * {@link GATE_USAGE_HEADER} response header. Built from the same `GateResult` as the
 * `chat_message_gated` record. `null` cost means the gate did not run or Clef reported no usage.
 */
export type GateUsage = {
  readonly ran: boolean;
  readonly inputTokens: number | null;
  readonly costUsd: number | null;
};

/** Response header on the guarded `POST /agents/catalog/:id`, admitted or refused. JSON. */
export const GATE_USAGE_HEADER = 'X-Chat-Gate-Usage';

/** Pure: the header's value. Numbers and a boolean only, so it is plain ASCII. */
export function gateUsageOf(gate: GateResult | null): GateUsage {
  return {
    ran: gate !== null,
    inputTokens: gate?.inputTokens ?? null,
    costUsd: gate?.costUsd ?? null,
  };
}

// ── Cost per question and per conversation ─────────────────────────────────────────────────

/** The checks' cost. A check with no reported usage adds nothing. */
export function checkCostUsd(checks: readonly Pick<CheckRecord, 'result'>[]): number {
  return checks.reduce((sum, c) => sum + (c.result.costUsd ?? 0), 0);
}

/**
 * Model cost plus, when known, the gate's cost for the same message and the cost of the accuracy
 * checks run on the answer.
 */
export function questionCostUsd(
  question: QuestionUsageRecord,
  gate?: GateRecord | null,
  checks: readonly Pick<CheckRecord, 'result'>[] = [],
): number {
  return question.costUsd.total + (gate?.gate?.costUsd ?? 0) + checkCostUsd(checks);
}

/**
 * Pure: add up one conversation. `gates` may include refused messages, which add gate cost and
 * a `refused` count but no model cost. `checks` adds the accuracy checks' cost.
 */
export function rollUpConversation(
  questions: readonly QuestionUsageRecord[],
  gates: readonly GateRecord[] = [],
  checks: readonly Pick<CheckRecord, 'result'>[] = [],
): ConversationUsage {
  const tokens = zero();
  let modelCostUsd = 0;
  let modelCalls = 0;
  let toolCalls = 0;
  let totalLatencyMs = 0;
  let maxLatencyMs = 0;
  for (const q of questions) {
    tokens.input += q.tokens.input;
    tokens.output += q.tokens.output;
    tokens.cacheRead += q.tokens.cacheRead;
    tokens.cacheWrite += q.tokens.cacheWrite;
    tokens.total += q.tokens.total;
    modelCostUsd += q.costUsd.total;
    modelCalls += q.modelCalls;
    toolCalls += q.tools.length;
    totalLatencyMs += q.latencyMs;
    maxLatencyMs = Math.max(maxLatencyMs, q.latencyMs);
  }
  const gateCostUsd = gates.reduce((sum, g) => sum + (g.gate?.costUsd ?? 0), 0);
  const checksUsd = checkCostUsd(checks);
  return {
    conversationId: questions[0]?.conversationId ?? gates[0]?.conversationId ?? null,
    questions: questions.length,
    refused: gates.filter((g) => g.outcome === 'refused').length,
    modelCalls,
    toolCalls,
    tokens,
    modelCostUsd,
    gateCostUsd,
    checkCostUsd: checksUsd,
    totalCostUsd: modelCostUsd + gateCostUsd + checksUsd,
    totalLatencyMs,
    maxLatencyMs,
  };
}

// ── PostHog properties ─────────────────────────────────────────────────────────────────────

/** `chat_question_settled` properties. `snake_case`, identifiers and numbers only. */
export function questionEventProperties(record: QuestionUsageRecord) {
  return {
    conversation_id: record.conversationId,
    submission_id: record.submissionId,
    agent_name: record.agentName,
    outcome: record.outcome,
    error_type: record.errorType,
    started_at: record.startedAt,
    latency_ms: record.latencyMs,
    time_to_first_token_ms: record.timeToFirstTokenMs,
    model: record.model,
    effort: record.effort ?? null,
    model_calls: record.modelCalls,
    input_tokens: record.tokens.input,
    output_tokens: record.tokens.output,
    cache_read_tokens: record.tokens.cacheRead,
    cache_write_tokens: record.tokens.cacheWrite,
    total_tokens: record.tokens.total,
    cost_usd: record.costUsd.total,
    input_cost_usd: record.costUsd.input,
    output_cost_usd: record.costUsd.output,
    cache_read_cost_usd: record.costUsd.cacheRead,
    cache_write_cost_usd: record.costUsd.cacheWrite,
    tool_count: record.tools.length,
    tool_names: record.tools.map((t) => t.name),
    tool_calls: record.tools.map((t) => ({
      name: t.name,
      duration_ms: t.durationMs,
      is_error: t.isError,
    })),
    usage_complete: record.usageComplete ?? null,
  };
}

/** `chat_message_gated` properties. Scores and codes only, never the message. */
export function gateEventProperties(record: GateRecord) {
  const gate = record.gate;
  return {
    conversation_id: record.conversationId,
    submission_id: record.submissionId,
    outcome: record.outcome,
    refusal_reason: record.refusalReason,
    http_status: record.httpStatus,
    message_chars: record.messageChars,
    prior_turns: record.priorTurns,
    gate_ran: gate !== null,
    gate_decision: gate?.decision ?? null,
    gate_reason: gate?.reason ?? null,
    gate_error_type: gate?.errorType ?? null,
    gate_duration_ms: gate?.durationMs ?? null,
    on_topic: gate?.scores?.onTopic ?? null,
    instruction_attack: gate?.scores?.instructionAttack ?? null,
    question_type: gate?.scores?.questionType ?? null,
    question_type_confidence: gate?.scores?.questionTypeConfidence ?? null,
    gate_input_tokens: gate?.inputTokens ?? null,
    gate_cost_usd: gate?.costUsd ?? null,
  };
}

/**
 * `chat_answer_checked` properties. Verdict, counts and cost only. Never the answer, the records
 * or the unsupported claims, which are answer text: only how many there were.
 */
export function checkEventProperties(record: CheckRecord) {
  const r = record.result;
  return {
    conversation_id: record.conversationId,
    submission_id: record.submissionId,
    checker: r.checker,
    model: r.model,
    verdict: r.verdict,
    error_type: r.errorType,
    unsupported_count: r.unsupportedClaims.length,
    claims_checked: r.claimsChecked,
    evidence_count: record.evidenceCount,
    answer_chars: record.answerChars,
    duration_ms: r.durationMs,
    input_tokens: r.inputTokens,
    output_tokens: r.outputTokens,
    cost_usd: r.costUsd,
  };
}
