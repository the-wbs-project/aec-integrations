import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import app from '../app';
import type { Env } from '../env';
import type { AccuracyCheckResult } from '../lib/accuracy-check';
import type { CheckRecord } from '../lib/usage-record';
import { answerFromSnapshot, createCheckRoutes } from './check';

const JSON_TYPE = { 'content-type': 'application/json' };
const TOOLS = new Set(['get_pair', 'find_products']);
const CONVERSATION = 'web-abc-123';
const SUB = 'sub_02';

const ANSWER = 'Procore integrates with Sage Intacct. It moves budgets.';
const PAIR_RESULT = {
  found: true,
  pair: {
    context_product: { slug: 'procore', name: 'Procore' },
    other_product: { slug: 'sage-intacct', name: 'Sage Intacct' },
  },
};

/** A Flue conversation snapshot with an earlier answer, then the one under check. */
function snapshot(outcome: 'completed' | 'failed' | null = 'completed') {
  return {
    v: 1,
    conversationId: CONVERSATION,
    offset: '0000_0009',
    messages: [
      { id: 'm1', role: 'user', purpose: 'user', display: 'visible', parts: [] },
      {
        id: 'm2',
        role: 'assistant',
        submissionId: 'sub_01',
        parts: [{ type: 'text', text: 'An earlier answer.', state: 'done' }],
      },
      { id: 'm3', role: 'user', purpose: 'user', display: 'visible', parts: [] },
      {
        id: 'm4',
        role: 'assistant',
        submissionId: SUB,
        parts: [
          { type: 'text', text: 'Let me look that up.', state: 'done' },
          {
            type: 'dynamic-tool',
            toolName: 'get_pair',
            toolCallId: 't1',
            state: 'output-available',
            input: { slug: 'model-typed-slug' },
            output: PAIR_RESULT,
          },
          {
            type: 'dynamic-tool',
            toolName: 'find_products',
            toolCallId: 't2',
            state: 'output-error',
            input: {},
            errorText: 'boom',
          },
          {
            type: 'dynamic-tool',
            toolName: 'not_a_catalog_tool',
            toolCallId: 't3',
            state: 'output-available',
            input: {},
            output: { secret: true },
          },
          { type: 'data-catalogRecords', data: { records: [] } },
          { type: 'text', text: ANSWER, state: 'done' },
        ],
      },
    ],
    settlements: [
      { submissionId: 'sub_01', outcome: 'completed' },
      ...(outcome ? [{ submissionId: SUB, outcome }] : []),
    ],
  };
}

describe('answerFromSnapshot', () => {
  it("takes that submission's text and only its catalog lookups that returned", () => {
    const found = answerFromSnapshot(snapshot(), SUB, TOOLS);
    expect(found).toEqual({
      found: true,
      input: {
        // "Let me look that up." came before a lookup. The page moved it into the workings.
        answer: ANSWER,
        // Never the tool arguments, never a failed lookup, never an unknown tool.
        evidence: [{ lookup: 'get_pair', result: PAIR_RESULT }],
      },
    });
  });

  it('reads only the text after the last lookup, failed or not, as the page shows it', () => {
    const parts = [
      { type: 'text', text: 'First I will check the pair.', state: 'done' },
      {
        type: 'dynamic-tool',
        toolName: 'get_pair',
        toolCallId: 't1',
        state: 'output-available',
        input: {},
        output: PAIR_RESULT,
      },
      { type: 'text', text: 'Now the products.', state: 'done' },
      {
        type: 'dynamic-tool',
        toolName: 'find_products',
        toolCallId: 't2',
        state: 'output-error',
        input: {},
        errorText: 'boom',
      },
      { type: 'text', text: 'Part one.', state: 'done' },
      { type: 'text', text: 'Part two.', state: 'done' },
    ];
    const snap = snapshot();
    snap.messages[3] = { ...snap.messages[3]!, parts } as (typeof snap.messages)[number];
    const found = answerFromSnapshot(snap, SUB, TOOLS);
    expect(found).toMatchObject({
      found: true,
      input: { answer: 'Part one.\n\nPart two.', evidence: [{ lookup: 'get_pair' }] },
    });
  });

  it('keeps every text part of an answer that made no lookup', () => {
    const snap = snapshot();
    snap.messages[3] = {
      ...snap.messages[3]!,
      parts: [
        { type: 'text', text: 'One.', state: 'done' },
        { type: 'text', text: 'Two.', state: 'done' },
      ],
    } as (typeof snap.messages)[number];
    expect(answerFromSnapshot(snap, SUB, TOOLS)).toEqual({
      found: true,
      input: { answer: 'One.\n\nTwo.', evidence: [] },
    });
  });

  it('refuses an answer that has not settled, or did not complete', () => {
    expect(answerFromSnapshot(snapshot(null), SUB, TOOLS)).toMatchObject({
      found: false,
      status: 409,
      reason: 'not_settled',
    });
    expect(answerFromSnapshot(snapshot('failed'), SUB, TOOLS)).toMatchObject({
      found: false,
      status: 409,
      reason: 'not_completed',
    });
  });

  it('is not found for an unknown submission or a body that is not a snapshot', () => {
    const settledElsewhere = snapshot();
    settledElsewhere.settlements.push({ submissionId: 'sub_99', outcome: 'completed' });
    expect(answerFromSnapshot(settledElsewhere, 'sub_99', TOOLS)).toMatchObject({
      found: false,
      status: 404,
    });
    expect(answerFromSnapshot({ nope: true }, SUB, TOOLS)).toMatchObject({
      found: false,
      status: 404,
    });
  });
});

describe('POST /check on the app', () => {
  it('403s with no credential', async () => {
    // Guards: registration order in `src/app.ts`. The gate must run ahead of this mount.
    const res = await app.request(
      '/check',
      {
        method: 'POST',
        headers: JSON_TYPE,
        body: JSON.stringify({ conversationId: CONVERSATION, submissionId: SUB }),
      },
      { TOOL_TOKEN: 'secret' } as Env,
    );
    expect(res.status).toBe(403);
  });
});

/** A stand-in for Flue's agent router: answers `GET /:id` with a snapshot. */
function routerWith(status: number, body: unknown) {
  const router = new Hono();
  const reads: string[] = [];
  router.get('/:id', (c) => {
    reads.push(c.req.param('id'));
    return c.json(body as object, status as 200);
  });
  return { router, reads };
}

/** The `AI` binding: Clef passes every claim, Sonnet fails one. Records every call. */
function aiStub() {
  const models: string[] = [];
  const ai = {
    run: async (model: string, inputs: { questions?: object }) => {
      models.push(model);
      if (model.startsWith('@cf/')) {
        const ids = Object.keys(inputs.questions ?? {});
        return {
          answers: Object.fromEntries(ids.map((id) => [id, { noul: 0.9 }])),
          usage: { input_tokens: 3000 },
        };
      }
      return new Response(
        JSON.stringify({
          content: [
            { type: 'text', text: '{"verdict":"fail","unsupported_claims":["It moves budgets."]}' },
          ],
          stop_reason: 'end_turn',
          usage: { input_tokens: 4000, output_tokens: 100 },
        }),
      );
    },
  };
  return { ai, models };
}

function mount(routerStatus = 200, routerBody: unknown = snapshot()) {
  const { router, reads } = routerWith(routerStatus, routerBody);
  const sent: CheckRecord[] = [];
  const routes = createCheckRoutes({
    router,
    gatewayId: 'aeci-agent-spike',
    sendCheckRecord: async (_env, record) => {
      sent.push(record);
    },
  });
  const outer = new Hono<{ Bindings: Env }>();
  outer.route('/check', routes);
  return { app: outer, reads, sent };
}

async function post(target: ReturnType<typeof mount>, body: unknown, env: Partial<Env>) {
  return target.app.request(
    '/check',
    { method: 'POST', headers: JSON_TYPE, body: JSON.stringify(body) },
    env as Env,
  );
}

type CheckResponse = { results: AccuracyCheckResult[] };

describe('POST /check', () => {
  it('runs the checker the var names, Clef by default, and records the result', async () => {
    const target = mount();
    const { ai, models } = aiStub();
    const res = await post(
      target,
      { conversationId: CONVERSATION, submissionId: SUB },
      { AI: ai as never },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as CheckResponse;
    expect(body.results.map((r) => [r.checker, r.verdict])).toEqual([['clef', 'pass']]);
    expect(models).toEqual(['@cf/cloudflare/clef-flash']);
    expect(target.reads).toEqual([CONVERSATION]);
    expect(target.sent).toHaveLength(1);
    expect(target.sent[0]).toMatchObject({
      conversationId: CONVERSATION,
      submissionId: SUB,
      evidenceCount: 1,
    });
    // One claim per sentence of the answer the page showed. The text before the lookups is not
    // part of it.
    expect(body.results[0]!.claimsChecked).toBe(2);
    expect(target.sent[0]).toMatchObject({ answerChars: Array.from(ANSWER).length });
  });

  it('runs Sonnet when the var says so, and returns its unsupported claims', async () => {
    const target = mount();
    const { ai } = aiStub();
    const res = await post(
      target,
      { conversationId: CONVERSATION, submissionId: SUB },
      { AI: ai as never, ACCURACY_CHECKER: 'sonnet' },
    );
    const body = (await res.json()) as CheckResponse;
    expect(body.results).toHaveLength(1);
    expect(body.results[0]).toMatchObject({
      checker: 'sonnet',
      verdict: 'fail',
      unsupportedClaims: ['It moves budgets.'],
    });
  });

  it('runs both checkers on the same answer when asked (the eval suite)', async () => {
    const target = mount();
    const { ai, models } = aiStub();
    const res = await post(
      target,
      { conversationId: CONVERSATION, submissionId: SUB, checkers: ['clef', 'sonnet'] },
      { AI: ai as never },
    );
    const body = (await res.json()) as CheckResponse;
    expect(body.results.map((r) => r.checker)).toEqual(['clef', 'sonnet']);
    expect(models.sort()).toEqual(['@cf/cloudflare/clef-flash', 'anthropic/claude-sonnet-5.5']);
    expect(target.sent).toHaveLength(2);
  });

  it('answers 200 with an error verdict when the checker fails, never a fail', async () => {
    const target = mount();
    const ai = { run: async () => Promise.reject(new Error('down')) };
    const res = await post(
      target,
      { conversationId: CONVERSATION, submissionId: SUB },
      { AI: ai as never },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as CheckResponse;
    expect(body.results[0]).toMatchObject({ verdict: 'error', errorType: 'call_failed' });
  });

  it('409s before any model call when the answer has not settled', async () => {
    const target = mount(200, snapshot(null));
    const { ai, models } = aiStub();
    const res = await post(
      target,
      { conversationId: CONVERSATION, submissionId: SUB },
      { AI: ai as never },
    );
    expect(res.status).toBe(409);
    expect(models).toEqual([]);
    expect(target.sent).toEqual([]);
  });

  it('404s for a conversation the router does not have', async () => {
    const target = mount(404, { error: { type: 'not_found' } });
    const { ai } = aiStub();
    const res = await post(
      target,
      { conversationId: 'nope', submissionId: SUB },
      { AI: ai as never },
    );
    expect(res.status).toBe(404);
  });

  it('400s a body that fails the schema', async () => {
    const target = mount();
    const { ai } = aiStub();
    for (const body of [
      {},
      { conversationId: CONVERSATION },
      { conversationId: CONVERSATION, submissionId: SUB, checkers: ['gpt'] },
      { conversationId: CONVERSATION, submissionId: SUB, checkers: ['clef', 'clef'] },
      { conversationId: CONVERSATION, submissionId: SUB, checkers: [] },
    ]) {
      const res = await post(target, body, { AI: ai as never });
      expect(res.status).toBe(400);
    }
  });
});
