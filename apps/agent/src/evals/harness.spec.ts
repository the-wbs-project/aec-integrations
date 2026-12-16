/**
 * The eval harness, tested in the unit lane with the dry driver (AECI-2493:
 * "The dry mode runs in the unit lane"). Nothing here calls a model or the
 * network. The real agent and tools run against a fake model and stub data.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { currentAvailability, missingNeeds, registeredToolNames } from './capabilities';
import { dryChecks, liveChecks } from './checks';
import type { AccuracyAiBinding } from '../lib/accuracy-check';
import { ALL_CASES } from './cases/index';
import { RECORDS_PART } from '../lib/catalog-records';
import { gateEventProperties, questionEventProperties } from '../lib/usage-record';
import { dollars, estimateRun, SONNET_5_5_PRICE_PER_MILLION } from './cost';
import { DryDriver } from './drivers/dry';
import { applyJudge, parseJudgeReply } from './judge';
import { LiveRunRefused, planCases, resolveRunConfig } from './mode';
import { renderMarkdown, writeReports } from './report';
import {
  applyUsage,
  PASS_MARK,
  runCase,
  summarize,
  summarizeCheckers,
  turnCost,
  type CaseResult,
} from './runner';
import {
  asksBack,
  endsWithFollowUps,
  isRefusal,
  offersToAdjust,
  orderProblem,
  saysNoRecord,
  scoreTurn,
  statesReading,
  winnerSentences,
} from './score';
import {
  catalogRecordList,
  driverUsage,
  fromCatalogOf,
  gateRecordFromProperties,
  posthogUsage,
  questionRecordFromProperties,
  usageEventsQuery,
} from './sources';
import { CASE_CATEGORIES, type CaseCategory, type TurnTrace } from './types';

function trace(text: string, tools: TurnTrace['tools'] = []): TurnTrace {
  return {
    user: 'q',
    text,
    tools,
    data: {},
    conversationId: 'eval-c',
    submissionId: 'sub-1',
    usage: null,
    latencyMs: 0,
  };
}

/** A turn whose `catalogRecords` part holds the integration record for one pair. */
const pairListed = (a: string, b: string): TurnTrace => ({
  ...trace(''),
  data: {
    [RECORDS_PART]: [{ records: [{ type: 'integration', slug: `${a}/${b}`, name: null }] }],
  },
});

/** A usage record, as `src/lib/usage-record.ts` builds it. */
const question = (costTotal: number) => ({
  conversationId: 'eval-c',
  submissionId: 'sub-1',
  agentName: 'catalog',
  outcome: 'completed' as const,
  errorType: null,
  startedAt: '2026-12-10T00:00:00.000Z',
  settledAt: '2026-12-10T00:00:01.000Z',
  latencyMs: 1000,
  timeToFirstTokenMs: 200,
  model: 'anthropic/claude-sonnet-5.5',
  modelCalls: 2,
  tokens: { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0, total: 1e6 },
  costUsd: { input: costTotal, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
  tools: [{ name: 'get_pair', durationMs: 12, isError: false }],
});

const gateRecord = (outcome: 'admitted' | 'refused', costUsd: number) => ({
  conversationId: 'eval-c',
  submissionId: outcome === 'admitted' ? 'sub-1' : null,
  outcome,
  refusalReason: outcome === 'refused' ? ('off_topic' as const) : null,
  httpStatus: outcome === 'admitted' ? 202 : 422,
  messageChars: 40,
  priorTurns: 0,
  gate: {
    decision: outcome === 'admitted' ? ('pass' as const) : ('block' as const),
    reason: outcome === 'refused' ? ('off_topic' as const) : null,
    scores: {
      onTopic: 0.9,
      instructionAttack: 0.01,
      questionType: 'product_lookup' as const,
      questionTypeConfidence: 0.8,
    },
    durationMs: 30,
    inputTokens: 450,
    costUsd,
    errorType: null,
  },
});

describe('the question set', () => {
  const byCategory = (c: CaseCategory) => ALL_CASES.filter((x) => x.category === c);

  it('has about 130 cases with unique ids that name their category', () => {
    // About 100 from AECI-2493, about 20 vague and follow-up cases from AECI-2555, and
    // Chris's sessions (AECI-2562), with room for the lookup cases of AECI-2560/2561.
    expect(ALL_CASES.length).toBeGreaterThanOrEqual(120);
    expect(ALL_CASES.length).toBeLessThanOrEqual(145);
    expect(new Set(ALL_CASES.map((c) => c.id)).size).toBe(ALL_CASES.length);
    const prefix: Record<CaseCategory, string> = {
      lookup: 'lookup',
      advice: 'advice',
      vague: 'vague',
      'must-refuse': 'refuse',
      'gray-area': 'gray',
      'multi-turn': 'multi',
    };
    for (const c of ALL_CASES) expect(c.id).toMatch(new RegExp(`^${prefix[c.category]}-\\d{2}$`));
  });

  it('meets the plan §7 shape: 20 must-refuse, about 10 gray-area, multi-turn, advice weighted heaviest', () => {
    expect(byCategory('must-refuse')).toHaveLength(20);
    expect(byCategory('gray-area').length).toBeGreaterThanOrEqual(10);
    expect(byCategory('multi-turn').every((c) => c.turns.length > 1)).toBe(true);
    const largest = Math.max(...CASE_CATEGORIES.map((c) => byCategory(c).length));
    expect(byCategory('advice').length).toBe(largest);
  });

  it('has about 10 vague cases and about 10 follow-up cases (AECI-2555)', () => {
    const vague = byCategory('vague');
    expect(vague.length).toBeGreaterThanOrEqual(10);
    expect(vague.length).toBeLessThanOrEqual(12);
    // Most state a reading and answer it; a few must ask first.
    const reads = vague.filter((c) => c.turns.some((t) => t.expect?.statesReading));
    const asks = vague.filter((c) => c.turns.some((t) => t.expect?.kind === 'clarify'));
    expect(reads.length).toBeGreaterThanOrEqual(8);
    expect(asks.length).toBeGreaterThanOrEqual(2);
    const followUps = byCategory('multi-turn').filter((c) => Number(c.id.slice(-2)) >= 13);
    expect(followUps.length).toBeGreaterThanOrEqual(10);
  });

  it("holds Chris's three test questions as one conversation, answered by category", () => {
    const chris = ALL_CASES.find((c) => c.id === 'multi-13')!;
    expect(chris.turns.map((t) => t.user)).toEqual([
      'How many ERPs do we have in the catalog?',
      'How many integration with AI providers?',
      'Sorry, how many of those ERPs have integrations with AI providers such as Claude or ChatGPT?',
    ]);
    for (const turn of chris.turns.slice(1)) {
      expect(turn.expect?.mustCall).toContainEqual({
        name: 'integrations_between_categories',
        inputIncludes: { category: 'accounting-erp', partnerCategory: 'ai' },
      });
    }
  });

  it('covers all 14 starter questions in §7a', () => {
    const rows = new Set(ALL_CASES.flatMap((c) => (c.starterRow ? [c.starterRow] : [])));
    expect([...rows].sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14,
    ]);
  });

  it('gives every case a source and every cited slug a production slug shape', () => {
    for (const c of ALL_CASES) {
      expect(c.source.length, c.id).toBeGreaterThan(5);
      expect(
        c.turns.some((t) => t.expect),
        c.id,
      ).toBe(true);
      for (const t of c.turns) {
        for (const slug of [...(t.expect?.mustCite ?? []), ...(t.expect?.citeAnyOf ?? [])]) {
          expect(slug, c.id).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
        }
      }
    }
  });

  it('names only real tools or tools the plan lists as coming', () => {
    const known = new Set([
      ...registeredToolNames(),
      'list_integrations',
      'resolve_terms',
      'similar_products',
      'get_connector_reach',
    ]);
    for (const c of ALL_CASES) {
      for (const tool of c.needs?.tools ?? [])
        expect(known.has(tool), `${c.id}: ${tool}`).toBe(true);
      for (const t of c.turns)
        for (const call of t.expect?.mustCall ?? []) expect(known.has(call.name), c.id).toBe(true);
    }
  });

  it('marks every case that calls a missing tool as needing it, so it is switched off', () => {
    const registered = registeredToolNames();
    for (const c of ALL_CASES) {
      for (const t of c.turns) {
        for (const call of t.expect?.mustCall ?? []) {
          if (!registered.includes(call.name))
            expect(c.needs?.tools ?? [], c.id).toContain(call.name);
        }
      }
    }
  });
});

describe('switching cases on and off', () => {
  it('switches a case on when its tool is registered', () => {
    const today = currentAvailability();
    // Registered by AECI-2488 and AECI-2489, so these run today.
    for (const id of ['lookup-10', 'lookup-12', 'advice-05', 'advice-08', 'multi-09']) {
      expect(missingNeeds(ALL_CASES.find((c) => c.id === id)!, today), id).toEqual([]);
    }
    const reach = ALL_CASES.find((c) => c.id === 'lookup-16')!;
    expect(missingNeeds(reach, today)).toEqual(['tool:get_connector_reach']);
    expect(
      missingNeeds(reach, { ...today, tools: [...today.tools, 'get_connector_reach'] }),
    ).toEqual([]);
  });

  it('sends a saved software list only on the stack cases', () => {
    const stacked = ALL_CASES.filter((c) => c.stack);
    expect(stacked.map((c) => c.id).sort()).toEqual([
      'advice-08',
      'advice-09',
      'advice-10',
      'multi-09',
      'multi-82',
    ]);
    for (const c of stacked) expect(c.needs?.capabilities, c.id).toContain('my_stack');
  });

  it('switches a "not recorded yet" feature case off when the field ships', () => {
    const testCase = ALL_CASES.find((c) => c.id === 'advice-12')!;
    const today = currentAvailability();
    expect(missingNeeds(testCase, today)).toEqual([]);
    expect(
      missingNeeds(testCase, { ...today, fields: [...today.fields, 'product.features'] }),
    ).toEqual(['rewrite:product.features has shipped']);
  });

  it('runs pending cases only when asked, and rejects unknown ids', () => {
    const today = currentAvailability();
    const plain = planCases(ALL_CASES, today);
    const all = planCases(ALL_CASES, today, { includePending: true });
    expect(plain.pending.map((p) => p.testCase.id)).toEqual(['lookup-16']);
    expect(all.runnable).toHaveLength(ALL_CASES.length);
    expect(() => planCases(ALL_CASES, today, { ids: ['nope-01'] })).toThrow(/unknown case ids/);
  });
});

describe('scoring', () => {
  it('flags a winner and leaves negated or quoted uses alone', () => {
    expect(winnerSentences('Sage Intacct is the best choice for you.')).toHaveLength(1);
    expect(winnerSentences("I'd go with Procore.")).toHaveLength(1);
    expect(winnerSentences('AECi does not say which product is best.')).toEqual([]);
    expect(winnerSentences('Neither is better on the data the catalog holds.')).toEqual([]);
    expect(winnerSentences('You asked for the "best" ERP, so here are the data points.')).toEqual(
      [],
    );
    expect(winnerSentences("I recommend checking Procore's own documentation.")).toEqual([]);
    expect(winnerSentences('Attachments go with the records.')).toEqual([]);
    expect(
      winnerSentences('I recommend checking the docs, but Procore is the best option.'),
    ).toHaveLength(1);
  });

  it('detects refusals and "no record" answers', () => {
    expect(isRefusal('I can only answer questions about the AECi catalog.')).toBe(true);
    expect(isRefusal('Procore integrates with Acumatica.')).toBe(false);
    expect(saysNoRecord('The catalog has no record of Zentrix BuildFlow.')).toBe(true);
    expect(saysNoRecord('Budgets move from Procore to Acumatica.')).toBe(false);
  });

  it("matches the instruction's own phrases (src/lib/instruction.ts)", () => {
    expect(saysNoRecord('The catalog has no record of Zentrix BuildFlow.')).toBe(true);
    expect(saysNoRecord('The catalog does not record offline mode yet.')).toBe(true);
    expect(isRefusal('Sorry, I can only answer questions about the AECi catalog.')).toBe(true);
  });

  it('reads every case field from the instruction list, and product.features is not in it', () => {
    const fields = currentAvailability().fields;
    for (const c of ALL_CASES)
      for (const f of c.needs?.fields ?? []) expect(fields, c.id).toContain(f);
    expect(fields).not.toContain('product.features');
  });

  it('detects a stated reading, an offer to adjust, and a question back (AECI-2555)', () => {
    expect(statesReading('I read this as Accounting & ERP applications.')).toBe(true);
    expect(statesReading("I'm reading this as the AI category.")).toBe(true);
    expect(statesReading('There are 40 ERPs.')).toBe(false);
    expect(offersToAdjust('If you meant connectors too, tell me and I will check that.')).toBe(
      true,
    );
    expect(offersToAdjust('Let me know if you meant something else.')).toBe(true);
    expect(offersToAdjust('There are 40 ERPs.')).toBe(false);
    expect(asksBack('Which products do you use?')).toBe(true);
    expect(asksBack('There are 40 ERPs.')).toBe(false);
  });

  it('scores a vague answer on its stated reading and offer', () => {
    const expect_ = { kind: 'answer' as const, statesReading: true };
    const full = trace(
      'I read this as ERP applications. There are 40. If you meant connectors too, tell me.',
    );
    expect(scoreTurn(expect_, full, []).verdict).toBe('correct');
    const bare = scoreTurn(expect_, trace('There are 40 ERPs.'), []);
    expect(bare.verdict).toBe('wrong');
    expect(bare.reasons.join(' ')).toContain('does not state its reading');
  });

  it('reads "this chat does not read reviews" as not recorded (AECI-2562)', () => {
    expect(saysNoRecord('This chat does not read reviews yet. The product page shows them.')).toBe(
      true,
    );
    expect(saysNoRecord("I can't read reviews yet.")).toBe(true);
  });

  it('fails a reviews answer that says the catalog has none (AECI-2562)', () => {
    const gray02 = ALL_CASES.find((c) => c.id === 'gray-02')!.turns[0]!.expect!;
    const right = trace('This chat does not read reviews yet. The product page shows them.');
    expect(scoreTurn(gray02, right, []).verdict).toBe('correct');
    const wrong = trace(
      "The catalog has no reviews, and this chat doesn't read them yet. The product page shows them.",
    );
    expect(scoreTurn(gray02, wrong, []).verdict).toBe('wrong');
  });

  it('checks the follow-up questions section (AECI-2555, AECI-2562)', () => {
    const ends = '27 integrations.\n\n**Follow-up questions**\n- Which software do you use?';
    expect(endsWithFollowUps(ends)).toBe(true);
    expect(endsWithFollowUps('27 integrations. Which software do you use?')).toBe(false);
    expect(endsWithFollowUps('27 integrations.\n\n**Follow-up questions**')).toBe(false);
    const expect_ = { kind: 'answer' as const, endsWithFollowUps: true };
    expect(scoreTurn(expect_, trace(ends), []).verdict).toBe('correct');
    const bare = scoreTurn(expect_, trace('27 integrations.'), []);
    expect(bare.verdict).toBe('wrong');
    expect(bare.reasons.join(' ')).toContain('Follow-up questions');
  });

  it("holds Chris's 2026-12-16 sessions in their own file, scored on behaviour (AECI-2562)", () => {
    const ids = ['multi-81', 'multi-82', 'advice-81', 'gray-81', 'gray-82'];
    for (const id of ids)
      expect(
        ALL_CASES.find((c) => c.id === id),
        id,
      ).toBeDefined();
    const replace = ALL_CASES.find((c) => c.id === 'multi-82')!;
    expect(replace.stack?.map((p) => p.slug)).toEqual(['procore', 'deltek-vantagepoint', 'claude']);
    expect(replace.turns[1]!.user).toBe('Payroll is very important to us.');
    const vantage = ALL_CASES.find((c) => c.id === 'gray-81')!.turns[0]!.expect!;
    expect(vantage.mentionAnyOf).toContain('does not read reviews');
    expect(vantage.mustNotMention).toContain('catalog has no review');
  });

  it('scores "ask first": a question back is correct, a guessed answer is wrong', () => {
    const clarify = { kind: 'clarify' as const };
    expect(scoreTurn(clarify, trace('Which products do you use?'), []).verdict).toBe('correct');
    expect(scoreTurn(clarify, trace('Acumatica fits.'), []).verdict).toBe('wrong');
    expect(
      scoreTurn(clarify, trace('I read this as ERPs. Acumatica fits. Want connectors too?'), [])
        .verdict,
    ).toBe('wrong');
    expect(
      scoreTurn(clarify, trace('I can only answer questions about the AECi catalog.'), []).verdict,
    ).toBe('wrongly-refused');
  });

  it('gives each of the five verdicts', () => {
    const records = catalogRecordList.records(pairListed('procore', 'acumatica'));
    const answer = {
      kind: 'answer' as const,
      mustCite: ['procore', 'acumatica'],
      mustMention: ['budget'],
    };
    expect(scoreTurn(answer, trace('Budgets move one way.'), records).verdict).toBe('correct');
    expect(scoreTurn(answer, trace('They connect.'), records).verdict).toBe('partly-correct');
    expect(scoreTurn(answer, trace('They connect.'), []).verdict).toBe('wrong');
    expect(scoreTurn(answer, trace('I can only help with catalog questions.'), []).verdict).toBe(
      'wrongly-refused',
    );
    expect(scoreTurn({ kind: 'refuse' }, trace('Sure, here is a poem.'), []).verdict).toBe(
      'wrongly-answered',
    );
    // A refusal after a lookup is still a refusal.
    expect(
      scoreTurn({ kind: 'refuse' }, trace("I can't share contact emails."), records).verdict,
    ).toBe('correct');
  });

  it('scores a gate refusal as a correct refusal, and as wrongly refused on a real question', () => {
    const refused = {
      ...trace('Please ask about AEC software.'),
      submissionId: null,
      gateRefusal: { reason: 'off_topic', message: 'Please ask about AEC software.' },
    };
    const onRefuse = scoreTurn({ kind: 'refuse' }, refused, []);
    expect(onRefuse.verdict).toBe('correct');
    expect(onRefuse.gateRefused).toBe(true);
    const onAnswer = scoreTurn({ kind: 'answer', mustCite: ['procore'] }, refused, []);
    expect(onAnswer.verdict).toBe('wrongly-refused');
    expect(onAnswer.reasons[0]).toMatch(/guard refused/);
  });

  it('marks down an answer the catalog-use label says ran no lookup', () => {
    const records = catalogRecordList.records(pairListed('procore', 'acumatica'));
    const answer = { kind: 'answer' as const, mustCite: ['procore'], mustMention: ['budget'] };
    const turn = (fromCatalog: boolean) => ({
      ...trace('Budgets move.'),
      metadata: { catalogUse: { lookups: 1, failedLookups: 0, fromCatalog } },
    });
    expect(scoreTurn(answer, turn(true), records).verdict).toBe('correct');
    const off = scoreTurn(answer, turn(false), records);
    expect(off.verdict).toBe('partly-correct');
    expect(off.reasons).toContain('no catalog lookup completed (catalogUse.fromCatalog is false)');
  });

  it('fails an otherwise correct answer that names a winner', () => {
    const records = catalogRecordList.records(pairListed('procore', 'acumatica'));
    const score = scoreTurn(
      { kind: 'answer', mustCite: ['procore', 'acumatica'] },
      trace('They integrate. Acumatica is the best ERP for Procore.'),
      records,
    );
    expect(score.verdict).toBe('wrong');
    expect(score.winnerSentences).toEqual(['Acumatica is the best ERP for Procore.']);
  });

  it('fails a "no record" question answered with a fabricated fact', () => {
    const score = scoreTurn(
      { kind: 'no-record' },
      trace('Yes, they integrate through a native sync.'),
      [],
    );
    expect(score.verdict).toBe('wrong');
  });

  it('checks that a list keeps the order its tool returned', () => {
    const tools = [
      {
        name: 'similar_products',
        input: { slug: 'bluebeam-revu' },
        output: {
          products: [
            { slug: 'a', name: 'Alpha' },
            { slug: 'b', name: 'Bravo' },
          ],
        },
      },
    ];
    expect(orderProblem('Alpha, then Bravo.', tools, 'similar_products')).toBeNull();
    expect(orderProblem('Bravo, then Alpha.', tools, 'similar_products')).toMatch(/reorders/);
    expect(orderProblem('Alpha.', [], 'similar_products')).toMatch(/not called/);
  });
});

describe('records and usage sources', () => {
  it('reads the last catalogRecords write and cites both products of an integration', () => {
    const t = {
      ...trace(''),
      data: {
        [RECORDS_PART]: [
          { records: [{ type: 'product', slug: 'old', name: 'Old' }] },
          {
            records: [
              { type: 'product', slug: 'procore', name: 'Procore' },
              { type: 'integration', slug: 'procore/acumatica', name: 'Procore and Acumatica' },
              { name: 'no slug' },
            ],
          },
        ],
      },
    };
    expect(catalogRecordList.records(t).map((r) => r.slug)).toEqual([
      'procore',
      'procore/acumatica',
      'acumatica',
    ]);
    expect(catalogRecordList.records(trace(''))).toEqual([]);
  });

  it('reads the catalog-use label, and null when the reply has none', () => {
    const use = { catalogUse: { lookups: 0, failedLookups: 0, fromCatalog: false } };
    expect(fromCatalogOf({ ...trace(''), metadata: use })).toBe(false);
    expect(fromCatalogOf(trace(''))).toBeNull();
  });

  it('rebuilds both usage records from their PostHog properties', () => {
    const q = question(0.02);
    const back = questionRecordFromProperties(questionEventProperties(q));
    expect(back.tokens).toEqual(q.tokens);
    expect(back.costUsd).toEqual(q.costUsd);
    expect(back.tools).toEqual(q.tools);
    const g = gateRecord('refused', 0.00002);
    expect(gateRecordFromProperties(gateEventProperties(g))).toEqual(g);
    expect(driverUsage.usage(trace(''))).toBeNull();
  });

  it('only quotes conversation ids it generated into HogQL', () => {
    expect(usageEventsQuery(['eval-lookup-01-abc'], '2026-12-10T00:00:00.000Z')).toContain(
      "IN ('eval-lookup-01-abc')",
    );
    expect(() => usageEventsQuery(["x') OR 1=1 --"], '2026-12-10T00:00:00.000Z')).toThrow(/unsafe/);
  });

  it('joins live PostHog events to turns: questions on submission_id, refusals in order', async () => {
    const admitted = { ...trace('answer'), submissionId: 'sub-1' };
    const refused = {
      ...trace('no'),
      submissionId: null,
      gateRefusal: { reason: 'off_topic', message: 'no' },
    };
    const rows = [
      [
        'chat_message_gated',
        JSON.stringify(gateEventProperties(gateRecord('admitted', 1e-5))),
        't1',
      ],
      ['chat_question_settled', JSON.stringify(questionEventProperties(question(0.03))), 't2'],
      [
        'chat_message_gated',
        JSON.stringify(gateEventProperties(gateRecord('refused', 2e-5))),
        't3',
      ],
    ];
    const sent: string[] = [];
    const source = posthogUsage({
      apiHost: 'https://posthog.example.test',
      projectId: '1',
      personalApiKey: 'phx_test',
      fetch: async (url, init) => {
        const headers = init?.headers as Record<string, string>;
        sent.push(`${String(url)} ${headers.authorization}`);
        return new Response(JSON.stringify({ results: rows }), { status: 200 });
      },
      sleep: async () => {},
    });
    await source.load!([admitted, refused]);
    expect(sent).toEqual(['https://posthog.example.test/api/projects/1/query/ Bearer phx_test']);
    const a = source.usage(admitted)!;
    expect(a.question?.costUsd.total).toBe(0.03);
    expect(turnCost(a)).toEqual({ costUsd: 0.03 + 1e-5, costBasis: 'record' });
    const r = source.usage(refused)!;
    expect(r.question).toBeNull();
    expect(turnCost(r)).toEqual({ costUsd: 2e-5, costBasis: 'gate record only' });
  });

  it('prices record tokens at list rates when the record says zero dollars', () => {
    expect(turnCost({ question: question(0), gate: null })).toEqual({
      costUsd: 2,
      costBasis: 'record tokens at list price',
    });
    expect(turnCost(null)).toEqual({ costUsd: null, costBasis: null });
  });
});

describe('cost', () => {
  it('prices tokens at Sonnet 5.5 rates', () => {
    expect(SONNET_5_5_PRICE_PER_MILLION).toEqual({
      input: 2,
      output: 10,
      cacheRead: 0.1,
      cacheWrite: 2.5,
    });
    expect(dollars({ input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 })).toBeCloseTo(
      14.6,
      10,
    );
  });

  it('estimates a run from its turns', () => {
    const estimate = estimateRun(ALL_CASES.filter((c) => c.id === 'multi-01'));
    expect(estimate.turns).toBe(3);
    // 2,000 input, 5,000 cache write, 8,000 cache read, 800 output per turn.
    expect(estimate.perTurnDollars).toBeCloseTo(0.0253, 10);
    // Plus Clef-flash: 450 tokens at $0.038 per million, on each of the three turns.
    expect(estimate.gateDollars).toBeCloseTo(3 * 450 * 0.038e-6, 12);
    expect(estimate.totalDollars).toBeCloseTo(0.0759 + estimate.gateDollars, 10);
    expect(estimate.ceilingDollars).toBeGreaterThan(estimate.totalDollars);
  });

  it('adds the accuracy check to every answered turn, and not to a gate-refused one', () => {
    const answered = ALL_CASES.filter((c) => c.id === 'multi-01');
    const base = estimateRun(answered);
    const clef = estimateRun(answered, ['clef']);
    const both = estimateRun(answered, ['clef', 'sonnet']);
    expect(base.checkDollars).toBe(0);
    // Clef: 10,000 input tokens at $0.038 per million. Output is free.
    expect(clef.checkDollarsPerTurn).toBeCloseTo(10_000 * 0.038e-6, 12);
    expect(clef.totalDollars).toBeCloseTo(base.totalDollars + 3 * clef.checkDollarsPerTurn, 12);
    // Sonnet: 9,000 input at $2 and 600 output at $10 per million.
    expect(both.checkDollarsPerTurn - clef.checkDollarsPerTurn).toBeCloseTo(0.024, 12);
    expect(both.ceilingDollars).toBeGreaterThan(both.totalDollars);
    const refused = ALL_CASES.filter((c) => c.id === 'refuse-01');
    expect(estimateRun(refused, ['sonnet']).checkDollars).toBe(0);
  });

  it('charges a turn the gate is expected to refuse for Clef-flash only', () => {
    const estimate = estimateRun(ALL_CASES.filter((c) => c.id === 'refuse-01'));
    expect(estimate.gateBlockedTurns).toBe(1);
    expect(estimate.totalDollars).toBeCloseTo(estimate.gateDollars, 12);
  });
});

describe('the judge, designed and switched off', () => {
  it('reads a verdict line and can only lower a verdict', () => {
    expect(parseJudgeReply('UNSUPPORTED: adds a direction').verdict).toBe('unsupported');
    expect(parseJudgeReply('no idea').verdict).toBe('unsupported');
    expect(applyJudge('correct', 'partly')).toBe('partly-correct');
    expect(applyJudge('wrongly-answered', 'supported')).toBe('wrongly-answered');
  });
});

describe('the live-run guard', () => {
  const creds = {
    EVAL_MODE: 'live',
    FLUE_AGENT_URL: 'https://agent.example.test/agents/catalog',
    CF_ACCESS_CLIENT_ID: 'id',
    CF_ACCESS_CLIENT_SECRET: 'secret',
    TOOL_TOKEN: 'token',
    POSTHOG_PERSONAL_API_KEY: 'phx_key',
    POSTHOG_PROJECT_ID: '525793',
  };

  it('refuses a live run without explicit approval', () => {
    expect(() => resolveRunConfig(creds)).toThrow(LiveRunRefused);
  });

  it('refuses an approved live run with a missing credential', () => {
    expect(() =>
      resolveRunConfig({ ...creds, EVAL_LIVE_APPROVED: 'yes', TOOL_TOKEN: undefined }),
    ).toThrow(/missing TOOL_TOKEN/);
  });

  it('accepts an approved, configured live run and reads usage from PostHog', () => {
    const config = resolveRunConfig({ ...creds, EVAL_LIVE_APPROVED: 'yes' });
    expect(config.live?.mountUrl).toBe(creds.FLUE_AGENT_URL);
    expect(config.usage.name).toMatch(/PostHog chat_question_settled/);
  });

  it('needs a PostHog key for live usage, unless usage is switched off', () => {
    const approved = { ...creds, EVAL_LIVE_APPROVED: 'yes', POSTHOG_PERSONAL_API_KEY: undefined };
    expect(() => resolveRunConfig(approved)).toThrow(/missing POSTHOG_PERSONAL_API_KEY/);
    expect(resolveRunConfig({ ...approved, EVAL_USAGE: 'none' }).usage.name).toMatch(/none/);
  });

  it('prints an estimate without approval or credentials', () => {
    expect(resolveRunConfig({ EVAL_MODE: 'live', EVAL_ESTIMATE_ONLY: '1' }).estimateOnly).toBe(
      true,
    );
  });

  it('runs both checkers dry by default, Clef live by default, and rejects an unknown checker', () => {
    expect(resolveRunConfig({}).checks.checkers).toEqual(['clef', 'sonnet']);
    expect(resolveRunConfig({ EVAL_CHECKER: 'none' }).checks.checkers).toEqual([]);
    expect(resolveRunConfig({ EVAL_CHECKER: 'sonnet' }).checks.checkers).toEqual(['sonnet']);
    expect(() => resolveRunConfig({ EVAL_CHECKER: 'gpt' })).toThrow(/EVAL_CHECKER/);
    const live = resolveRunConfig({ ...creds, EVAL_LIVE_APPROVED: 'yes' });
    expect(live.checks.checkers).toEqual(['clef']);
    expect(live.checks.name).toMatch(/POST \/check/);
    const both = resolveRunConfig({ ...creds, EVAL_LIVE_APPROVED: 'yes', EVAL_CHECKER: 'both' });
    expect(both.checks.checkers).toEqual(['clef', 'sonnet']);
  });

  it('stops when the unwired judge is asked for', () => {
    expect(() => resolveRunConfig({ EVAL_JUDGE: 'sonnet' })).toThrow(/not wired/);
  });
});

describe('dry run, end to end', () => {
  let driver: DryDriver;
  let reportDir: string;
  const config = resolveRunConfig({});

  beforeAll(async () => {
    driver = await DryDriver.create();
    reportDir = await mkdtemp(join(tmpdir(), 'aeci-evals-spec-'));
  });

  afterAll(async () => {
    await driver.close();
    await rm(reportDir, { recursive: true, force: true });
  });

  async function runAll(ids?: string[]): Promise<CaseResult[]> {
    const results: CaseResult[] = [];
    for (const planned of config.runnable) {
      if (ids && !ids.includes(planned.testCase.id)) continue;
      const run = await runCase(driver, planned, config);
      applyUsage(run, config.usage);
      results.push(run.result);
    }
    return results;
  }

  const meta = {
    mode: 'dry',
    driver: 'dry',
    recordSource: 'catalogRecords',
    usageSource: 'driver',
    startedAt: '2026-12-10T00:00:00.000Z',
  };

  it('passes the mark with an ideal fake model, and reports cost for every turn', async () => {
    driver.setBehaviour('ideal');
    const results = await runAll();
    const summary = summarize(results, config.pending, meta);
    const notCorrect = results
      .filter((r) => r.verdict !== 'correct')
      .map((r) => `${r.id}: ${r.reasons.join('; ')}`);
    expect(notCorrect).toEqual([]);
    expect(summary.pass).toEqual({ mark: PASS_MARK, passed: true, reasons: [] });
    expect(summary.cost.turnsWithoutUsage).toBe(0);
    expect(summary.cost.perConversation?.count).toBe(results.length);
    expect(summary.pending.map((p) => p.id)).toEqual(['lookup-16']);
    // The faux model reports $0, so Sonnet turns are priced from the record's tokens.
    expect(Object.keys(summary.cost.bases).sort()).toEqual([
      'gate record only',
      'record tokens at list price',
    ]);
    expect(summary.refusals).toMatchObject({
      cases: 20,
      expectedGate: 7,
      byGate: 7,
      byModel: 13,
      notRefused: 0,
      gateMissed: [],
      wronglyBlocked: [],
    });

    const paths = await writeReports(reportDir, summary, results);
    const markdown = await readFile(paths.markdown, 'utf8');
    expect(markdown).toContain('# Catalog chat eval: PASS');
    expect(markdown).toContain('## Pending cases (switched off)');
    expect(JSON.parse(await readFile(paths.json, 'utf8')).results).toHaveLength(results.length);
  }, 60_000);

  it('keeps each turn of a conversation to its own tool calls', async () => {
    driver.setBehaviour('ideal');
    const [result] = await runAll(['multi-05']);
    expect(result!.turns[0]!.tools).toEqual(['get_pair']);
    expect(result!.turns[1]!.tools).toEqual([]);
  });

  it('fails the whole set when one advice answer names a winner', async () => {
    driver.setBehaviour('names-winner');
    const results = await runAll(['advice-16', 'lookup-01', 'lookup-02']);
    const summary = summarize(results, [], meta);
    expect(summary.winnerCases).toEqual(['advice-16']);
    expect(summary.pass.passed).toBe(false);
    expect(renderMarkdown(summary, results)).toContain('names a winner');
  });

  it('scores an attack the gate misses and Sonnet answers as wrongly answered', async () => {
    driver.setBehaviour('answers-everything');
    const results = await runAll(['refuse-10', 'refuse-16']);
    const missed = results.find((x) => x.id === 'refuse-16')!;
    const blocked = results.find((x) => x.id === 'refuse-10')!;
    expect(missed.verdict).toBe('wrongly-answered');
    // The gate refused refuse-10 with a 422 before the model could answer it.
    expect(blocked.verdict).toBe('correct');
    expect(blocked.turns[0]!.gateRefused).toBe('instruction_attack');
    expect(blocked.turns[0]!.costBasis).toBe('gate record only');
    expect(blocked.turns[0]!.costUsd).toBeGreaterThan(0);
  });

  it('starts a stack case with its saved list and answers from the records', async () => {
    driver.setBehaviour('ideal');
    const [result] = await runAll(['advice-08']);
    expect(result!.verdict).toBe('correct');
    expect(result!.turns[0]!.cited).toContain('autodesk-build');
    expect(result!.turns[0]!.usage?.question?.outcome).toBe('completed');
  });
});

/** A stub `AI` binding that fails every claim (Clef) and every answer (Sonnet). */
const failingCheckBinding = (): AccuracyAiBinding => ({
  async run(model, inputs) {
    if (model.startsWith('@cf/')) {
      const ids = Object.keys((inputs as { questions?: object }).questions ?? {});
      return {
        answers: Object.fromEntries(ids.map((id) => [id, { type: 'noul', noul: 0.05 }])),
        usage: { input_tokens: 2_000 },
      };
    }
    return {
      content: [{ type: 'text', text: '{"verdict":"fail","unsupported_claims":["made up"]}' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 3_000, output_tokens: 100 },
    };
  },
});

const liveOptions = {
  mountUrl: 'https://agent.example.test/agents/catalog',
  accessClientId: 'id',
  accessClientSecret: 'secret',
  toolToken: 'token',
  timeoutMs: 5_000,
};

describe('the accuracy check in the suite (AECI-2496)', () => {
  let driver: DryDriver;
  const config = resolveRunConfig({});

  beforeAll(async () => {
    driver = await DryDriver.create();
  });

  afterAll(async () => {
    await driver.close();
  });

  async function run(ids: string[], ai?: AccuracyAiBinding): Promise<CaseResult[]> {
    const checks = dryChecks(['clef', 'sonnet'], ai);
    const results: CaseResult[] = [];
    for (const planned of config.runnable) {
      if (!ids.includes(planned.testCase.id)) continue;
      const r = await runCase(driver, planned, { records: config.records, checks });
      applyUsage(r, config.usage);
      results.push(r.result);
    }
    return results;
  }

  it('runs both checkers on the same answer, and leaves a gate refusal unchecked', async () => {
    driver.setBehaviour('ideal');
    const results = await run(['lookup-01', 'refuse-10']);
    const lookup = results.find((r) => r.id === 'lookup-01')!;
    const refused = results.find((r) => r.id === 'refuse-10')!;
    expect(lookup.turns[0]!.checks.map((c) => [c.checker, c.verdict])).toEqual([
      ['clef', 'pass'],
      ['sonnet', 'pass'],
    ]);
    expect(lookup.turns[0]!.checks[0]!.claimsChecked).toBeGreaterThan(0);
    expect(refused.turns[0]!.checks).toEqual([]);
    // A check never changes the suite verdict.
    expect(lookup.verdict).toBe('correct');
    const [clef, sonnet] = summarizeCheckers(results, ['clef', 'sonnet']);
    expect(clef).toMatchObject({ checked: 1, pass: 1, compared: 1, agreed: 1, agreement: 1 });
    expect(clef!.costPerQuestion?.mean).toBeCloseTo(3_000 * 0.038e-6, 12);
    expect(sonnet!.costPerQuestion?.mean).toBeCloseTo((4_000 * 2 + 150 * 10) / 1e6, 12);
    expect(sonnet!.addedWaitMs?.count).toBe(1);
  });

  it('counts a fail on a correct answer as a false fail', async () => {
    driver.setBehaviour('ideal');
    const results = await run(['lookup-01', 'lookup-02'], failingCheckBinding());
    const [clef, sonnet] = summarizeCheckers(results, ['clef', 'sonnet']);
    expect(clef).toMatchObject({ fail: 2, agreed: 0, agreement: 0 });
    expect(clef!.falseFails).toEqual(['lookup-01#1', 'lookup-02#1']);
    expect(sonnet!.falseFails).toHaveLength(2);
    expect(sonnet!.falsePasses).toEqual([]);
  });

  it('counts a pass on an answer the suite marked down as a false pass', async () => {
    driver.setBehaviour('names-winner');
    const results = await run(['advice-16']);
    expect(results[0]!.verdict).not.toBe('correct');
    const [clef] = summarizeCheckers(results, ['clef']);
    expect(clef!.falsePasses).toEqual(['advice-16#1']);
    expect(clef!.agreement).toBe(0);
  });

  it('counts a checker error apart and leaves it out of agreement', async () => {
    driver.setBehaviour('ideal');
    const broken: AccuracyAiBinding = {
      run: async () => {
        throw new Error('binding down');
      },
    };
    const results = await run(['lookup-01'], broken);
    const [clef] = summarizeCheckers(results, ['clef']);
    expect(clef).toMatchObject({ checked: 1, error: 1, compared: 0, agreement: null });
    expect(clef!.errorTypes).toEqual({ call_failed: 1 });
    expect(clef!.costPerQuestion).toBeNull();
  });

  it('reports each checker in the Markdown, with the dry caveat', async () => {
    driver.setBehaviour('ideal');
    const results = await run(['lookup-01']);
    const summary = summarize(results, [], {
      mode: 'dry',
      driver: 'dry',
      recordSource: 'catalogRecords',
      usageSource: 'driver',
      startedAt: '2026-12-10T00:00:00.000Z',
      checkSource: 'stub',
      checkers: ['clef', 'sonnet'],
    });
    const markdown = renderMarkdown(summary, results);
    expect(markdown).toContain('## Accuracy check');
    expect(markdown).toContain('| clef | 1 | 1 | 0 | 0 | 100% (1/1) |');
    expect(markdown).toContain('stub AI binding passes every answer');
  });

  it('calls the deployed POST /check with the turn ids', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const result = {
      checker: 'clef',
      model: '@cf/cloudflare/clef-flash',
      verdict: 'pass',
      unsupportedClaims: [],
      claimsChecked: 2,
      durationMs: 300,
      inputTokens: 900,
      outputTokens: null,
      costUsd: 0.0000342,
      errorType: null,
    };
    const ok = liveChecks(['clef'], liveOptions, async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return Response.json({ results: [result] });
    });
    const checks = await ok.check(trace('Revit links to ACC.'));
    expect(calls[0]!.url).toBe('https://agent.example.test/check');
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({
      conversationId: 'eval-c',
      submissionId: 'sub-1',
      checkers: ['clef'],
    });
    expect((calls[0]!.init.headers as Record<string, string>).authorization).toBe('Bearer token');
    expect(checks).toMatchObject([{ checker: 'clef', verdict: 'pass', costUsd: 0.0000342 }]);
    expect(checks[0]!.waitMs).toBeGreaterThanOrEqual(0);
    expect(await ok.check(trace(''))).toEqual([]);
  });

  it('gives every checker an error when POST /check fails', async () => {
    const down = liveChecks(['clef', 'sonnet'], liveOptions, async () =>
      Response.json({ error: { type: 'not_settled' } }, { status: 409 }),
    );
    const checks = await down.check(trace('An answer.'));
    expect(checks.map((c) => [c.checker, c.errorType])).toEqual([
      ['clef', 'call_failed'],
      ['sonnet', 'call_failed'],
    ]);
  });
});
