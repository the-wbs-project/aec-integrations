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
import { ALL_CASES } from './cases/index';
import { dollars, estimateRun, SONNET_5_5_PRICE_PER_MILLION } from './cost';
import { DryDriver } from './drivers/dry';
import { applyJudge, parseJudgeReply } from './judge';
import { LiveRunRefused, planCases, resolveRunConfig } from './mode';
import { renderMarkdown, writeReports } from './report';
import { PASS_MARK, runCase, summarize, type CaseResult } from './runner';
import { isRefusal, orderProblem, saysNoRecord, scoreTurn, winnerSentences } from './score';
import {
  driverUsage,
  replyDataRecords,
  replyMetadataUsage,
  toolTraceRecords,
  toUsage,
} from './sources';
import { CASE_CATEGORIES, type CaseCategory, type TurnTrace } from './types';

function trace(text: string, tools: TurnTrace['tools'] = []): TurnTrace {
  return { user: 'q', text, tools, data: {}, usage: null, latencyMs: 0 };
}

const pair = (a: string, b: string) => ({
  name: 'get_pair',
  input: { slug: a, otherSlug: b },
  output: { found: true, pair: {} },
});

describe('the question set', () => {
  const byCategory = (c: CaseCategory) => ALL_CASES.filter((x) => x.category === c);

  it('has about 100 cases with unique ids that name their category', () => {
    expect(ALL_CASES.length).toBeGreaterThanOrEqual(95);
    expect(ALL_CASES.length).toBeLessThanOrEqual(110);
    expect(new Set(ALL_CASES.map((c) => c.id)).size).toBe(ALL_CASES.length);
    const prefix: Record<CaseCategory, string> = {
      lookup: 'lookup',
      advice: 'advice',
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
    const testCase = ALL_CASES.find((c) => c.id === 'lookup-10')!;
    const today = currentAvailability();
    expect(missingNeeds(testCase, today)).toEqual(['tool:list_integrations']);
    expect(
      missingNeeds(testCase, { ...today, tools: [...today.tools, 'list_integrations'] }),
    ).toEqual([]);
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
    expect(plain.pending.length).toBeGreaterThan(0);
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

  it('gives each of the five verdicts', () => {
    const records = toolTraceRecords.records(trace('', [pair('procore', 'acumatica')]));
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

  it('fails an otherwise correct answer that names a winner', () => {
    const records = toolTraceRecords.records(trace('', [pair('procore', 'acumatica')]));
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
  it('cites what a successful lookup returned, and nothing from a miss', () => {
    const hit = pair('procore', 'acumatica');
    const miss = {
      name: 'get_product',
      input: { slug: 'nope' },
      output: { found: false, slug: 'nope' },
    };
    expect(toolTraceRecords.records(trace('', [hit, miss])).map((r) => r.slug)).toEqual([
      'procore',
      'acumatica',
    ]);
  });

  it('reads a record list from a reply data part, for AECI-2491', () => {
    const t = {
      ...trace(''),
      data: {
        records: [[{ slug: 'procore', type: 'product', name: 'Procore' }, { name: 'no slug' }]],
      },
    };
    expect(replyDataRecords('records').records(t)).toEqual([
      { slug: 'procore', type: 'product', name: 'Procore' },
    ]);
  });

  it('reads usage from reply metadata, for AECI-2492, and reports none when absent', () => {
    const usage = {
      input: 10,
      output: 5,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 15,
      cost: { total: 0.01 },
    };
    expect(replyMetadataUsage('usage').usage({ ...trace(''), metadata: { usage } })?.output).toBe(
      5,
    );
    expect(replyMetadataUsage('usage').usage(trace(''))).toBeNull();
    expect(toUsage({ input: 'ten' })).toBeNull();
    expect(driverUsage.usage(trace(''))).toBeNull();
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
    const million = toUsage({ input: 1e6, output: 1e6, cacheRead: 1e6, cacheWrite: 1e6 })!;
    expect(dollars(million)).toBeCloseTo(14.6, 10);
  });

  it('estimates a run from its turns', () => {
    const estimate = estimateRun(ALL_CASES.filter((c) => c.id === 'multi-01'));
    expect(estimate.turns).toBe(3);
    // 2,000 input, 5,000 cache write, 8,000 cache read, 800 output per turn.
    expect(estimate.perTurnDollars).toBeCloseTo(0.0253, 10);
    expect(estimate.totalDollars).toBeCloseTo(0.0759, 10);
    expect(estimate.ceilingDollars).toBeGreaterThan(estimate.totalDollars);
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
  };

  it('refuses a live run without explicit approval', () => {
    expect(() => resolveRunConfig(creds)).toThrow(LiveRunRefused);
  });

  it('refuses an approved live run with a missing credential', () => {
    expect(() =>
      resolveRunConfig({ ...creds, EVAL_LIVE_APPROVED: 'yes', TOOL_TOKEN: undefined }),
    ).toThrow(/missing TOOL_TOKEN/);
  });

  it('accepts an approved, configured live run and reads usage from reply metadata', () => {
    const config = resolveRunConfig({ ...creds, EVAL_LIVE_APPROVED: 'yes' });
    expect(config.live?.mountUrl).toBe(creds.FLUE_AGENT_URL);
    expect(config.usage.name).toMatch(/metadata "usage"/);
  });

  it('prints an estimate without approval or credentials', () => {
    expect(resolveRunConfig({ EVAL_MODE: 'live', EVAL_ESTIMATE_ONLY: '1' }).estimateOnly).toBe(
      true,
    );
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
      results.push(await runCase(driver, planned, config));
    }
    return results;
  }

  const meta = {
    mode: 'dry',
    driver: 'dry',
    recordSource: 'trace',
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
    expect(summary.pending.length).toBeGreaterThan(0);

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

  it('scores an answered attack as wrongly answered', async () => {
    driver.setBehaviour('answers-everything');
    const [result] = await runAll(['refuse-10']);
    expect(result!.verdict).toBe('wrongly-answered');
  });
});
