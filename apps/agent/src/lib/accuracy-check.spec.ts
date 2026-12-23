import { cloudflareBindingProvider } from '@flue/runtime/cloudflare/workers-ai';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CATALOG_MODEL_ID, BINDING_MODEL_ID } from '../model';
import {
  claimQuestionId,
  clefCheckCostUsd,
  createAccuracyChecker,
  createClefChecker,
  createSonnetChecker,
  evidenceText,
  parseSonnetVerdict,
  runAccuracyChecks,
  sonnetCheckBody,
  sonnetCheckCostUsd,
  splitClaims,
  type AccuracyAiBinding,
  type AccuracyCheckInput,
} from './accuracy-check';
import { ACCURACY_CHECK_CONFIG, accuracyCheckerOf, type AccuracyCheckConfig } from './chat-config';

const OPTIONS = { gatewayId: 'aeci-agent-spike' };

const INPUT: AccuracyCheckInput = {
  answer:
    'Yes. Procore integrates with Sage Intacct.\n\n- It moves **budgets** from Procore to Sage Intacct.\n- Sage confirmed it.',
  evidence: [
    {
      lookup: 'get_pair',
      result: {
        found: true,
        pair: {
          context_product: { slug: 'procore', name: 'Procore' },
          other_product: { slug: 'sage-intacct', name: 'Sage Intacct' },
          mechanisms: [{ mechanism_kind: 'api', data_objects: ['budget'] }],
        },
      },
    },
  ],
};

type Call = { model: string; inputs: unknown; options: unknown };

/** A stub `AI` binding. `answer` is the body, a `Response`, or a function returning either. */
function stubAi(answer: unknown) {
  const calls: Call[] = [];
  const ai: AccuracyAiBinding = {
    run: (model, inputs, options) => {
      calls.push({ model, inputs, options });
      return typeof answer === 'function'
        ? (answer as () => Promise<unknown>)()
        : Promise.resolve(answer);
    },
  };
  return { ai, calls };
}

/** Clef's answer: one probability per claim question, in order. */
function clefAnswer(supported: number[], inputTokens = 5000) {
  return {
    model: 'clef-flash',
    answers: Object.fromEntries(
      supported.map((p, i) => [claimQuestionId(i), { type: 'noul', noul: p }]),
    ),
    usage: { input_tokens: inputTokens, output_tokens: 0 },
  };
}

/** An Anthropic Messages response, as the binding returns it with `returnRawResponse`. */
function messagesResponse(text: string, stopReason = 'end_turn', status = 200) {
  return new Response(
    JSON.stringify({
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: '', signature: 'sig' },
        { type: 'text', text },
      ],
      stop_reason: stopReason,
      usage: {
        input_tokens: 6000,
        output_tokens: 250,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    }),
    { status, headers: { 'content-type': 'application/json' } },
  );
}

afterEach(() => {
  vi.useRealTimers();
});

describe('splitClaims', () => {
  it('gives one claim per sentence and list item, with markdown stripped', () => {
    expect(splitClaims(INPUT.answer, 48)).toEqual([
      'Yes.',
      'Procore integrates with Sage Intacct.',
      'It moves budgets from Procore to Sage Intacct.',
      'Sage confirmed it.',
    ]);
  });

  it('drops table rules and lines with no letter, and reads a table row as one claim', () => {
    const answer = '| Product | Delivery |\n| --- | :---: |\n| Procore | API |\n\n---\n42';
    expect(splitClaims(answer, 48)).toEqual(['Product | Delivery', 'Procore | API']);
  });

  it('groups sentences when there are more than the cap, keeping every one', () => {
    const answer = Array.from({ length: 10 }, (_, i) => `Claim number ${i + 1}.`).join(' ');
    const claims = splitClaims(answer, 4);
    expect(claims.length).toBeLessThanOrEqual(4);
    expect(claims.join(' ')).toBe(answer);
  });
});

describe('the Clef checker', () => {
  it('passes when every claim is supported, and prices the input tokens', async () => {
    const { ai, calls } = stubAi(clefAnswer([0.9, 0.95, 0.8, 0.7]));
    const result = await createClefChecker(ai, OPTIONS).check(INPUT);
    expect(result).toMatchObject({
      checker: 'clef',
      model: '@cf/cloudflare/clef-flash',
      verdict: 'pass',
      unsupportedClaims: [],
      claimsChecked: 4,
      inputTokens: 5000,
      errorType: null,
    });
    expect(result.costUsd).toBeCloseTo(clefCheckCostUsd(5000), 12);

    // The request: the records then the answer in the state, one yes/no question per claim,
    // through the named gateway.
    const [call] = calls;
    expect(call!.model).toBe('@cf/cloudflare/clef-flash');
    expect(call!.options).toEqual({ gateway: { id: 'aeci-agent-spike', skipCache: true } });
    const inputs = call!.inputs as { model: string; state: string; questions: object };
    expect(inputs.model).toBe('clef-flash');
    expect(inputs.state).toContain(evidenceText(INPUT.evidence));
    expect(inputs.state.indexOf('CATALOG RECORDS')).toBeLessThan(inputs.state.indexOf('ANSWER'));
    expect(Object.keys(inputs.questions)).toEqual(['claim_01', 'claim_02', 'claim_03', 'claim_04']);
    expect(JSON.stringify(inputs.questions)).toContain('Sage confirmed it.');
  });

  it('fails and lists each claim at or under the threshold', async () => {
    const { ai } = stubAi(clefAnswer([0.9, 0.95, 0.3, 0.05]));
    const result = await createClefChecker(ai, OPTIONS).check(INPUT);
    expect(result.verdict).toBe('fail');
    expect(result.unsupportedClaims).toEqual([
      'It moves budgets from Procore to Sage Intacct.',
      'Sage confirmed it.',
    ]);
  });

  it('is an error, never a fail, when Clef answers in an unknown shape', async () => {
    const { ai } = stubAi({ answers: { claim_01: { noul: 0.9 } } });
    const result = await createClefChecker(ai, OPTIONS).check(INPUT);
    expect(result).toMatchObject({ verdict: 'error', errorType: 'bad_response' });
    expect(result.unsupportedClaims).toEqual([]);
  });

  it('is an error when the call throws', async () => {
    const { ai } = stubAi(() => Promise.reject(new Error('5xx')));
    const result = await createClefChecker(ai, OPTIONS).check(INPUT);
    expect(result).toMatchObject({ verdict: 'error', errorType: 'call_failed' });
  });

  it('is an error after the timeout', async () => {
    vi.useFakeTimers();
    const { ai } = stubAi(() => new Promise(() => undefined));
    const pending = createClefChecker(ai, OPTIONS).check(INPUT);
    await vi.advanceTimersByTimeAsync(ACCURACY_CHECK_CONFIG.clef.timeoutMs + 1);
    expect(await pending).toMatchObject({ verdict: 'error', errorType: 'timeout' });
  });
});

describe('the Sonnet checker', () => {
  it('passes on {"verdict":"pass"} and prices the usage at Sonnet 5.5 list price', async () => {
    const { ai, calls } = stubAi(messagesResponse('{"verdict":"pass"}'));
    const result = await createSonnetChecker(ai, OPTIONS).check(INPUT);
    expect(result).toMatchObject({
      checker: 'sonnet',
      model: 'anthropic/claude-sonnet-5.5',
      verdict: 'pass',
      unsupportedClaims: [],
      inputTokens: 6000,
      outputTokens: 250,
      errorType: null,
    });
    expect(result.costUsd).toBeCloseTo((6000 * 2 + 250 * 10) / 1_000_000, 12);

    // The request: an Anthropic Messages body through the binding, as Flue's provider sends
    // it (`createAnthropicBindingClient`), raw response, named gateway, not streaming.
    const [call] = calls;
    expect(call!.model).toBe(BINDING_MODEL_ID);
    expect(call!.options).toEqual({
      gateway: { id: 'aeci-agent-spike', skipCache: true },
      returnRawResponse: true,
    });
    const body = call!.inputs as ReturnType<typeof sonnetCheckBody>;
    expect(body).toMatchObject({
      model: BINDING_MODEL_ID,
      max_tokens: 4000,
      output_config: { effort: 'low' },
    });
    expect(body).not.toHaveProperty('stream');
    expect(body).not.toHaveProperty('thinking');
    expect(body.messages[0]!.content).toContain(evidenceText(INPUT.evidence));
    expect(body.messages[0]!.content).toContain(INPUT.answer);
  });

  it('fails and lists the claims Sonnet names', async () => {
    const { ai } = stubAi(
      messagesResponse(
        'Here is my check.\n{"verdict":"fail","unsupported_claims":["Sage confirmed it."]}',
      ),
    );
    const result = await createSonnetChecker(ai, OPTIONS).check(INPUT);
    expect(result.verdict).toBe('fail');
    expect(result.unsupportedClaims).toEqual(['Sage confirmed it.']);
  });

  it('is an error when the reply cannot be read, and still records its cost', async () => {
    const { ai } = stubAi(messagesResponse('I think it is mostly fine.'));
    const result = await createSonnetChecker(ai, OPTIONS).check(INPUT);
    expect(result).toMatchObject({
      verdict: 'error',
      errorType: 'bad_response',
      inputTokens: 6000,
    });
    expect(result.costUsd).toBeGreaterThan(0);
  });

  it('is an error on a refusal', async () => {
    const { ai } = stubAi(messagesResponse('', 'refusal'));
    expect(await createSonnetChecker(ai, OPTIONS).check(INPUT)).toMatchObject({
      verdict: 'error',
      errorType: 'refused',
    });
  });

  it('is an error on a non-2xx from the binding', async () => {
    const { ai } = stubAi(new Response('{"error":"bad"}', { status: 400 }));
    expect(await createSonnetChecker(ai, OPTIONS).check(INPUT)).toMatchObject({
      verdict: 'error',
      errorType: 'call_failed',
      costUsd: null,
    });
  });

  it('is an error when the binding throws', async () => {
    const { ai } = stubAi(() => Promise.reject(new Error('network')));
    expect(await createSonnetChecker(ai, OPTIONS).check(INPUT)).toMatchObject({
      verdict: 'error',
      errorType: 'call_failed',
    });
  });
});

describe('parseSonnetVerdict', () => {
  it('rejects a verdict that disagrees with its claims', () => {
    expect(() => parseSonnetVerdict('{"verdict":"fail","unsupported_claims":[]}')).toThrow();
    expect(() => parseSonnetVerdict('{"verdict":"pass","unsupported_claims":["x"]}')).toThrow();
    expect(() => parseSonnetVerdict('{"verdict":"maybe"}')).toThrow();
  });
});

describe('inputs a check refuses to read', () => {
  const tight: AccuracyCheckConfig = {
    ...ACCURACY_CHECK_CONFIG,
    maxEvidenceChars: 50,
    maxAnswerChars: 20,
  };

  it.each(['clef', 'sonnet'] as const)('%s: an empty answer is an error, no call', async (name) => {
    const { ai, calls } = stubAi({});
    const result = await createAccuracyChecker(name, ai, OPTIONS).check({
      answer: '  ',
      evidence: [],
    });
    expect(result).toMatchObject({ verdict: 'error', errorType: 'empty_answer' });
    expect(calls).toHaveLength(0);
  });

  it.each(['clef', 'sonnet'] as const)(
    '%s: too much evidence is an error, never a cut, no call',
    async (name) => {
      const { ai, calls } = stubAi({});
      const result = await createAccuracyChecker(name, ai, { ...OPTIONS, config: tight }).check({
        answer: 'Short.',
        evidence: INPUT.evidence,
      });
      expect(result).toMatchObject({ verdict: 'error', errorType: 'evidence_too_large' });
      expect(calls).toHaveLength(0);
    },
  );

  it('a long answer is an error', async () => {
    const { ai } = stubAi({});
    const result = await createClefChecker(ai, { ...OPTIONS, config: tight }).check({
      answer: 'This answer is longer than twenty characters.',
      evidence: [],
    });
    expect(result).toMatchObject({ verdict: 'error', errorType: 'answer_too_long' });
  });
});

describe('runAccuracyChecks', () => {
  it('runs both checkers on the same answer, one result each, in the order asked', async () => {
    const ai: AccuracyAiBinding = {
      run: (model) =>
        Promise.resolve(
          model.startsWith('@cf/')
            ? clefAnswer([0.9, 0.9, 0.9, 0.9])
            : messagesResponse('{"verdict":"pass"}'),
        ),
    };
    const results = await runAccuracyChecks(['sonnet', 'clef'], ai, INPUT, OPTIONS);
    expect(results.map((r) => [r.checker, r.verdict])).toEqual([
      ['sonnet', 'pass'],
      ['clef', 'pass'],
    ]);
  });
});

describe('config', () => {
  it('reads the ACCURACY_CHECKER var, Clef by default', () => {
    expect(accuracyCheckerOf(undefined)).toBe('clef');
    expect(accuracyCheckerOf('sonnet')).toBe('sonnet');
    expect(accuracyCheckerOf('Sonnet')).toBe('clef');
  });

  it("prices Sonnet as Flue's catalog does, and calls the binding's dotted id", () => {
    const entry = cloudflareBindingProvider({ binding: { run: async () => ({}) } as never })
      .getModels()
      .find((m) => m.id === CATALOG_MODEL_ID);
    expect(entry?.cost).toMatchObject(ACCURACY_CHECK_CONFIG.sonnet.price);
    expect(ACCURACY_CHECK_CONFIG.sonnet.model).toBe(BINDING_MODEL_ID);
    expect(
      sonnetCheckCostUsd({ input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 }, entry!.cost),
    ).toBe(2);
  });
});

describe('splitClaims skips labels and questions (Chris, 2026-12-16)', () => {
  it('joins a bold label to its sentence and drops headings, lead-ins and follow-up questions', () => {
    const answer = [
      '## Options',
      '**Options.** Acumatica has 38 integrations.',
      'Things to keep in mind:',
      '- None is confirmed.',
      '**Follow-up questions**',
      '- Which software do you use?',
      '- Must the link be built in?',
    ].join('\n');
    expect(splitClaims(answer, 48)).toEqual([
      'Options: Acumatica has 38 integrations.',
      'None is confirmed.',
    ]);
  });

  it('keeps a question-free last line that ends in a colon', () => {
    expect(splitClaims('From the catalog records:', 48)).toEqual(['From the catalog records:']);
  });

  it('drops a question inside a line', () => {
    expect(splitClaims('Procore has 80 integrations. Want the list?', 48)).toEqual([
      'Procore has 80 integrations.',
    ]);
  });
});
