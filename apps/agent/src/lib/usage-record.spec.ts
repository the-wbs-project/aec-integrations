import type { FlueEvent } from '@flue/runtime';
import { describe, expect, it } from 'vitest';

import { GATE_CONFIG } from './chat-config';
import type { GateResult } from './gate';
import {
  adoptResponseUsage,
  answerUsageOf,
  buildUsageRecord,
  checkEventProperties,
  createUsageCollector,
  gateEventProperties,
  gateUsageOf,
  GATE_USAGE_HEADER,
  questionCostUsd,
  questionEventProperties,
  rollUpConversation,
  type CheckRecord,
  type GateRecord,
} from './usage-record';

const QUESTION = 'Does Procore integrate with Sage Intacct for budgets?';
const ANSWER = 'Yes. The catalog lists a vendor-confirmed integration that moves budgets.';
const TOOL_ARGS = { query: 'Procore' };

const SUB = 'sub_01';
const CONVERSATION = 'web-abc-123';

let index = 0;
/** One event in the v3 envelope, stamped `ms` after the start of the question. */
function ev(ms: number, payload: Record<string, unknown>, submissionId: string = SUB): FlueEvent {
  return {
    v: 3,
    eventIndex: index++,
    timestamp: new Date(Date.UTC(2026, 11, 10, 12, 0, 0, ms)).toISOString(),
    instanceId: CONVERSATION,
    agentName: 'CatalogClaude',
    conversationId: 'conv_internal_generated',
    submissionId,
    ...payload,
  } as unknown as FlueEvent;
}

function usage(input: number, output: number, cacheRead: number, cacheWrite: number) {
  // Sonnet 5.5 catalog rates, USD per million: 2 / 10 / 0.10 / 2.50 (`src/model.spec.ts`).
  const cost = {
    input: (input * 2) / 1e6,
    output: (output * 10) / 1e6,
    cacheRead: (cacheRead * 0.1) / 1e6,
    cacheWrite: (cacheWrite * 2.5) / 1e6,
    total: 0,
  };
  cost.total = cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    totalTokens: input + output + cacheRead + cacheWrite,
    cost,
  };
}

/** A recorded sequence for one tool-calling question, in the order the events reference gives. */
function recordedQuestion(submissionId = SUB): FlueEvent[] {
  return [
    ev(0, { type: 'submission_queued', submissionId, kind: 'direct' }, submissionId),
    ev(
      5,
      { type: 'submission_running', submissionId, kind: 'direct', attemptCount: 1, maxAttempts: 3 },
      submissionId,
    ),
    ev(10, { type: 'operation_start', operationId: 'op1', operationKind: 'prompt' }, submissionId),
    ev(
      11,
      { type: 'message_end', turnId: 't0', message: { role: 'user', content: QUESTION } },
      submissionId,
    ),
    ev(20, { type: 'turn_start', turnId: 't1', purpose: 'agent' }, submissionId),
    ev(
      900,
      {
        type: 'turn',
        turnId: 't1',
        purpose: 'agent',
        durationMs: 880,
        isError: false,
        request: {
          providerId: 'cloudflare',
          providerName: 'cloudflare',
          requestedModel: 'anthropic/claude-sonnet-5.5',
          api: 'x',
          reasoningLevel: 'low',
        },
        response: {
          usage: usage(12000, 150, 0, 11000),
          output: { role: 'assistant', content: [{ type: 'text', text: ANSWER }] },
        },
      },
      submissionId,
    ),
    ev(
      905,
      { type: 'tool_start', toolName: 'find_products', toolCallId: 'c1', args: TOOL_ARGS },
      submissionId,
    ),
    ev(
      1100,
      {
        type: 'tool',
        toolName: 'find_products',
        toolCallId: 'c1',
        isError: false,
        durationMs: 190,
        result: { content: [{ type: 'text', text: 'Procore …' }] },
      },
      submissionId,
    ),
    ev(1200, { type: 'turn_start', turnId: 't2', purpose: 'agent' }, submissionId),
    ev(1700, { type: 'text_delta', text: ANSWER.slice(0, 4) }, submissionId),
    ev(1800, { type: 'text_delta', text: ANSWER.slice(4) }, submissionId),
    ev(
      2500,
      {
        type: 'turn',
        turnId: 't2',
        purpose: 'agent',
        durationMs: 1300,
        isError: false,
        request: {
          providerId: 'cloudflare',
          providerName: 'cloudflare',
          requestedModel: 'anthropic/claude-sonnet-5.5',
          api: 'x',
        },
        response: { usage: usage(1500, 600, 11000, 0) },
      },
      submissionId,
    ),
    ev(
      2510,
      {
        type: 'operation',
        operationId: 'op1',
        operationKind: 'prompt',
        durationMs: 2500,
        isError: false,
        usage: usage(99999, 99999, 0, 0),
      },
      submissionId,
    ),
    ev(2520, { type: 'idle' }, submissionId),
    ev(2600, { type: 'submission_settled', submissionId, outcome: 'completed' }, submissionId),
  ];
}

describe('buildUsageRecord', () => {
  it('builds one record from a recorded event sequence', () => {
    const record = buildUsageRecord(SUB, recordedQuestion());
    expect(record).toMatchObject({
      conversationId: CONVERSATION,
      submissionId: SUB,
      agentName: 'CatalogClaude',
      outcome: 'completed',
      errorType: null,
      latencyMs: 2600,
      timeToFirstTokenMs: 1700,
      model: 'anthropic/claude-sonnet-5.5',
      effort: 'low',
      modelCalls: 2,
      tokens: { input: 13500, output: 750, cacheRead: 11000, cacheWrite: 11000, total: 36250 },
      tools: [{ name: 'find_products', durationMs: 190, isError: false }],
    });
  });

  it('sums turn costs and ignores the operation roll-up (one level only)', () => {
    const record = buildUsageRecord(SUB, recordedQuestion())!;
    // Turn 1: 12,000 in at $2/M + 150 out at $10/M + 11,000 cache write at $2.50/M.
    // Turn 2: 1,500 in at $2/M + 600 out at $10/M + 11,000 cache read at $0.10/M.
    expect(record.costUsd.input).toBeCloseTo(0.027, 12);
    expect(record.costUsd.output).toBeCloseTo(0.0075, 12);
    expect(record.costUsd.cacheRead).toBeCloseTo(0.0011, 12);
    expect(record.costUsd.cacheWrite).toBeCloseTo(0.0275, 12);
    expect(record.costUsd.total).toBeCloseTo(0.0631, 12);
  });

  it('holds no question or answer text, no tool arguments and no tool results', () => {
    const events = recordedQuestion();
    const record = buildUsageRecord(SUB, events)!;
    const serialised = JSON.stringify([record, questionEventProperties(record)]);
    for (const text of [QUESTION, ANSWER, ANSWER.slice(0, 4), 'Procore …', TOOL_ARGS.query]) {
      expect(serialised).not.toContain(text);
    }
    // And the internal Flue conversation id is not mistaken for the chat URL id.
    expect(serialised).not.toContain('conv_internal_generated');
  });

  it('keeps only the error type of a failed question, never its message', () => {
    const events = recordedQuestion().slice(0, -1);
    events.push(
      ev(2600, {
        type: 'submission_settled',
        submissionId: SUB,
        outcome: 'failed',
        error: { type: 'model_error', message: `The model refused: ${QUESTION}` },
      }),
    );
    const record = buildUsageRecord(SUB, events)!;
    expect(record.outcome).toBe('failed');
    expect(record.errorType).toBe('model_error');
    expect(JSON.stringify(record)).not.toContain(QUESTION);
  });

  it('returns null until the submission settles', () => {
    expect(buildUsageRecord(SUB, recordedQuestion().slice(0, -1))).toBeNull();
  });

  it('reports no time to first token when no answer text streamed', () => {
    const events = recordedQuestion().filter((e) => e.type !== 'text_delta');
    expect(buildUsageRecord(SUB, events)!.timeToFirstTokenMs).toBeNull();
  });

  it("ignores another submission's events", () => {
    const mixed = [...recordedQuestion('sub_other'), ...recordedQuestion()];
    expect(buildUsageRecord(SUB, mixed)!.modelCalls).toBe(2);
  });
});

describe('createUsageCollector', () => {
  it('emits each record the moment its submission settles, and not before', () => {
    const collector = createUsageCollector();
    const events = recordedQuestion();
    const emitted = events.map((e) => collector.push(e));
    expect(emitted.slice(0, -1).every((r) => r === null)).toBe(true);
    expect(emitted.at(-1)).toMatchObject({ submissionId: SUB, modelCalls: 2 });
    expect(collector.openCount).toBe(0);
  });

  it('sends one record per question even when Flue re-emits the settlement', () => {
    const collector = createUsageCollector();
    for (const e of recordedQuestion()) collector.push(e);
    const again = ev(2700, { type: 'submission_settled', submissionId: SUB, outcome: 'completed' });
    expect(collector.push(again)).toBeNull();
    expect(collector.openCount).toBe(0);
  });

  it('ignores events outside a submission', () => {
    const collector = createUsageCollector();
    const loose = { ...ev(0, { type: 'idle' }), submissionId: undefined } as unknown as FlueEvent;
    expect(collector.push(loose)).toBeNull();
    expect(collector.openCount).toBe(0);
  });

  it('drops the oldest unsettled submission beyond its bound', () => {
    const collector = createUsageCollector({ maxOpen: 2 });
    for (const id of ['a', 'b', 'c']) {
      collector.push(ev(0, { type: 'submission_queued', submissionId: id, kind: 'direct' }, id));
    }
    expect(collector.openCount).toBe(2);
  });
});

describe('the figures the test page receives (AECI-2556)', () => {
  it('peeks the open answer of one conversation, and forgets it once it settles', () => {
    const collector = createUsageCollector();
    const events = recordedQuestion();
    for (const e of events.slice(0, -1)) collector.push(e);
    expect(collector.peek(CONVERSATION)?.submissionId).toBe(SUB);
    expect(collector.peek('another-conversation')).toBeUndefined();
    collector.push(events.at(-1)!);
    expect(collector.peek(CONVERSATION)).toBeUndefined();
  });

  it('gives the page the same tokens and cost the PostHog record carries', () => {
    // The page reads at the response's true end, before `submission_settled`. The record is
    // finished at `submission_settled`. Both come from one accumulator.
    const collector = createUsageCollector();
    const events = recordedQuestion();
    for (const e of events.slice(0, -1)) collector.push(e);
    const page = answerUsageOf(collector.peek(CONVERSATION)!);
    const record = collector.push(events.at(-1)!)!;
    const posthog = questionEventProperties(record);

    expect(page).toEqual({
      submissionId: SUB,
      model: 'anthropic/claude-sonnet-5.5',
      effort: 'low',
      modelCalls: 2,
      tokens: record.tokens,
      costUsd: record.costUsd,
      complete: true,
    });
    expect(record.usageComplete).toBe(true);
    expect(posthog.usage_complete).toBe(true);
    expect(page.costUsd.total).toBe(posthog.cost_usd);
    expect(page.tokens.input).toBe(posthog.input_tokens);
    expect(page.tokens.output).toBe(posthog.output_tokens);
    expect(page.tokens.cacheRead).toBe(posthog.cache_read_tokens);
    expect(page.tokens.cacheWrite).toBe(posthog.cache_write_tokens);
    expect(page.model).toBe(posthog.model);
    expect(page.effort).toBe(posthog.effort);
  });

  it('is a copy, so later folds do not change what the page was given', () => {
    const collector = createUsageCollector();
    const events = recordedQuestion();
    for (const e of events.slice(0, 6)) collector.push(e);
    const page = answerUsageOf(collector.peek(CONVERSATION)!);
    const before = page.costUsd.total;
    for (const e of events.slice(6)) collector.push(e);
    expect(page.costUsd.total).toBe(before);
  });

  it('carries no text', () => {
    const collector = createUsageCollector();
    for (const e of recordedQuestion().slice(0, -1)) collector.push(e);
    const serialised = JSON.stringify(answerUsageOf(collector.peek(CONVERSATION)!));
    for (const text of [QUESTION, ANSWER, 'Procore …', TOOL_ARGS.query]) {
      expect(serialised).not.toContain(text);
    }
  });

  it('gives the gate header the same cost as the gate record', () => {
    expect(GATE_USAGE_HEADER).toBe('X-Chat-Gate-Usage');
    const gate = gateResult(0.0000152);
    expect(gateUsageOf(gate)).toEqual({ ran: true, inputTokens: 400, costUsd: 0.0000152 });
    expect(gateUsageOf(gate).costUsd).toBe(
      gateEventProperties({
        conversationId: CONVERSATION,
        submissionId: SUB,
        outcome: 'admitted',
        refusalReason: null,
        httpStatus: 202,
        messageChars: 10,
        priorTurns: 0,
        gate,
      }).gate_cost_usd,
    );
    expect(gateUsageOf(null)).toEqual({ ran: false, inputTokens: null, costUsd: null });
  });
});

describe('the answer cost after a Durable Object restart (AECI-2667)', () => {
  // Flue's `response.usage` for the recorded question: its two answer steps, summed.
  const durable = () => {
    const a = usage(12000, 150, 0, 11000);
    const b = usage(1500, 600, 11000, 0);
    return {
      input: a.input + b.input,
      output: a.output + b.output,
      cacheRead: a.cacheRead + b.cacheRead,
      cacheWrite: a.cacheWrite + b.cacheWrite,
      totalTokens: a.totalTokens + b.totalTokens,
      cost: {
        input: a.cost.input + b.cost.input,
        output: a.cost.output + b.cost.output,
        cacheRead: a.cost.cacheRead + b.cost.cacheRead,
        cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
        total: a.cost.total + b.cost.total,
      },
    };
  };

  const compactionTurn = (ms: number) =>
    ev(ms, {
      type: 'turn',
      turnId: 'tc',
      purpose: 'compaction',
      durationMs: 300,
      isError: false,
      request: {
        providerId: 'cloudflare',
        providerName: 'cloudflare',
        requestedModel: 'anthropic/claude-sonnet-5.5',
        api: 'x',
      },
      response: { usage: usage(4000, 200, 0, 0) },
    });

  it('changes nothing when the isolate saw the whole answer', () => {
    const collector = createUsageCollector();
    const events = recordedQuestion();
    for (const e of events.slice(0, -1)) collector.push(e);
    const live = answerUsageOf(collector.peek(CONVERSATION)!);
    const adopted = answerUsageOf(adoptResponseUsage(collector.peek(CONVERSATION)!, durable()));
    expect(adopted.tokens).toEqual(live.tokens);
    expect(adopted.costUsd.total).toBeCloseTo(live.costUsd.total, 12);
    expect(adopted.complete).toBe(true);
  });

  it('counts the answer steps from before the restart, and marks the figure incomplete', () => {
    // The new isolate sees the second attempt start and only the second answer step.
    const collector = createUsageCollector();
    const events = recordedQuestion();
    const afterRestart = [
      ev(2000, {
        type: 'submission_running',
        submissionId: SUB,
        kind: 'direct',
        attemptCount: 2,
        maxAttempts: 3,
      }),
      ...events.slice(8),
    ];
    for (const e of afterRestart.slice(0, -1)) collector.push(e);
    const acc = collector.peek(CONVERSATION)!;
    // Before the fix the page got this partial figure as final.
    expect(answerUsageOf(acc).tokens.input).toBe(1500);

    const page = answerUsageOf(adoptResponseUsage(acc, durable()));
    expect(page.tokens).toEqual({
      input: 13500,
      output: 750,
      cacheRead: 11000,
      cacheWrite: 11000,
      total: 36250,
    });
    expect(page.costUsd.total).toBeCloseTo(0.0631, 12);
    expect(page.complete).toBe(false);

    // The PostHog record is finished from the same entry, so it matches the page.
    const record = collector.push(afterRestart.at(-1)!)!;
    expect(record.tokens).toEqual(page.tokens);
    expect(record.costUsd).toEqual(page.costUsd);
    expect(record.usageComplete).toBe(false);
    expect(questionEventProperties(record).usage_complete).toBe(false);
  });

  it('adds the compaction calls Flue leaves out of response.usage', () => {
    const collector = createUsageCollector();
    const events = recordedQuestion();
    // A compaction call between the two answer steps.
    const withCompaction = [...events.slice(0, 8), compactionTurn(1150), ...events.slice(8)];
    for (const e of withCompaction.slice(0, -1)) collector.push(e);
    const page = answerUsageOf(adoptResponseUsage(collector.peek(CONVERSATION)!, durable()));
    expect(page.tokens.input).toBe(13500 + 4000);
    expect(page.tokens.output).toBe(750 + 200);
    expect(page.modelCalls).toBe(3);
    expect(page.complete).toBe(true);
    const record = collector.push(withCompaction.at(-1)!)!;
    expect(record.tokens).toEqual(page.tokens);
  });

  it('keeps a live answer step Flue did not record, because it still cost money', () => {
    const collector = createUsageCollector();
    const events = recordedQuestion();
    for (const e of events.slice(0, -1)) collector.push(e);
    const firstStepOnly = usage(12000, 150, 0, 11000);
    const page = answerUsageOf(adoptResponseUsage(collector.peek(CONVERSATION)!, firstStepOnly));
    expect(page.tokens.input).toBe(13500);
  });

  it('marks a record built without the first attempt start as incomplete', () => {
    const events = recordedQuestion().filter((e) => e.type !== 'submission_running');
    expect(buildUsageRecord(SUB, events)!.usageComplete).toBe(false);
  });
});

describe('the model and effort on the record (AECI-2557)', () => {
  it('names Opus and its effort when the conversation runs on Opus', () => {
    const events = recordedQuestion().map((e) =>
      e.type === 'turn'
        ? ({
            ...e,
            request: {
              ...e.request,
              requestedModel: 'anthropic/claude-opus-5.5',
              reasoningLevel: 'medium',
            },
          } as FlueEvent)
        : e,
    );
    const props = questionEventProperties(buildUsageRecord(SUB, events)!);
    expect(props.model).toBe('anthropic/claude-opus-5.5');
    expect(props.effort).toBe('medium');
  });

  it('sends a null effort when Flue sent no reasoning level', () => {
    const events = recordedQuestion().map((e) =>
      e.type === 'turn'
        ? ({ ...e, request: { ...e.request, reasoningLevel: undefined } } as FlueEvent)
        : e,
    );
    expect(questionEventProperties(buildUsageRecord(SUB, events)!).effort).toBeNull();
  });
});

function gateResult(costUsd: number | null): GateResult {
  return {
    decision: 'pass',
    reason: null,
    scores: {
      onTopic: 0.9,
      instructionAttack: 0.01,
      questionType: 'integration_check',
      questionTypeConfidence: 0.7,
    },
    durationMs: 120,
    inputTokens: 400,
    costUsd,
    errorType: null,
  };
}

describe('cost per question and per conversation', () => {
  const q1 = buildUsageRecord(SUB, recordedQuestion())!;
  const q2 = buildUsageRecord('sub_02', recordedQuestion('sub_02'))!;
  const gateCost = (400 * GATE_CONFIG.inputUsdPerMillionTokens) / 1e6;
  const admitted = (submissionId: string): GateRecord => ({
    conversationId: CONVERSATION,
    submissionId,
    outcome: 'admitted',
    refusalReason: null,
    httpStatus: 202,
    messageChars: 40,
    priorTurns: 0,
    gate: gateResult(gateCost),
  });
  const refused: GateRecord = {
    ...admitted('unused'),
    submissionId: null,
    outcome: 'refused',
    refusalReason: 'off_topic',
    httpStatus: 422,
    gate: { ...gateResult(gateCost), decision: 'block', reason: 'off_topic' },
  };

  it('adds the gate cost to the model cost for one question', () => {
    expect(questionCostUsd(q1, admitted(SUB))).toBeCloseTo(0.0631 + gateCost, 12);
    expect(questionCostUsd(q1)).toBeCloseTo(0.0631, 12);
  });

  it('rolls a conversation up, counting refused messages and their gate cost', () => {
    const rollUp = rollUpConversation([q1, q2], [admitted(SUB), admitted('sub_02'), refused]);
    expect(rollUp).toMatchObject({
      conversationId: CONVERSATION,
      questions: 2,
      refused: 1,
      modelCalls: 4,
      toolCalls: 2,
      totalLatencyMs: 5200,
      maxLatencyMs: 2600,
    });
    expect(rollUp.tokens.total).toBe(72500);
    expect(rollUp.modelCostUsd).toBeCloseTo(0.1262, 12);
    expect(rollUp.gateCostUsd).toBeCloseTo(3 * gateCost, 12);
    expect(rollUp.totalCostUsd).toBeCloseTo(0.1262 + 3 * gateCost, 12);
    expect(rollUp.checkCostUsd).toBe(0);
  });

  const check = (costUsd: number | null): CheckRecord => ({
    conversationId: CONVERSATION,
    submissionId: SUB,
    evidenceCount: 2,
    answerChars: 300,
    result: {
      checker: 'sonnet',
      model: 'anthropic/claude-sonnet-5.5',
      verdict: 'fail',
      unsupportedClaims: ['Procore syncs invoices to Sage in real time.'],
      claimsChecked: null,
      durationMs: 2100,
      inputTokens: 6000,
      outputTokens: 300,
      costUsd,
      errorType: null,
    },
  });

  it('adds the accuracy checks to the question and conversation cost (AECI-2496)', () => {
    expect(questionCostUsd(q1, admitted(SUB), [check(0.015), check(null)])).toBeCloseTo(
      0.0631 + gateCost + 0.015,
      12,
    );
    const rollUp = rollUpConversation([q1], [admitted(SUB)], [check(0.015)]);
    expect(rollUp.checkCostUsd).toBeCloseTo(0.015, 12);
    expect(rollUp.totalCostUsd).toBeCloseTo(0.0631 + gateCost + 0.015, 12);
  });

  it('check event properties carry the verdict and counts, never the claims or the answer', () => {
    const props = checkEventProperties(check(0.015));
    expect(props).toMatchObject({
      conversation_id: CONVERSATION,
      submission_id: SUB,
      checker: 'sonnet',
      verdict: 'fail',
      unsupported_count: 1,
      evidence_count: 2,
      answer_chars: 300,
      cost_usd: 0.015,
    });
    expect(JSON.stringify(props)).not.toContain('Procore');
    expect(Object.keys(props).some((k) => /text|body|claims$|answer$/.test(k))).toBe(false);
  });

  it('gate event properties carry scores and codes, never message text', () => {
    const props = gateEventProperties(admitted(SUB));
    expect(props).toMatchObject({
      conversation_id: CONVERSATION,
      submission_id: SUB,
      gate_decision: 'pass',
      on_topic: 0.9,
      question_type: 'integration_check',
      message_chars: 40,
    });
    expect(Object.keys(props).some((k) => /text|body|message$/.test(k))).toBe(false);
  });
});
