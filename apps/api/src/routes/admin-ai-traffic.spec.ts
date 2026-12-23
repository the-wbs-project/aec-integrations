/** `GET /api/admin/traffic/ai` (AECI-2544) against the in-memory D1 harness. */
import { AdminAiTrafficResponseSchema, type AdminAiTrafficResponse } from '@aeci/shared';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pageViews } from '../db/schema';
import { utcRangeWindow } from '../lib/admin-analytics';
import { automationClassFilterForWindow } from '../lib/admin-classification';
import {
  AI_TOP_PAGES,
  aiCrawlerPurpose,
  aiCrawlsPerDayQuery,
  aiCrawlTopPagesQuery,
  aiVisitsQuery,
} from '../lib/ai-traffic';
import { AI_CRAWLER_LABELS } from '../lib/bot-classification';
import { makeTestDb, type TestDb } from '../test/d1';
import { buildAppWithHandler, fakeExecutionContext, TEST_ENV } from '../test/helpers';
import { createAdminAiTrafficHandler } from './admin-ai-traffic';

const NOW = new Date('2026-12-23T05:00:00.000Z');
const D1 = '2026-12-21';
const D2 = '2026-12-22';
const RANGE = `from=${D1}&to=${D2}`;

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
});
afterEach(() => t.dispose());

function call(query: string) {
  return buildAppWithHandler({
    method: 'get',
    path: '/api/admin/traffic/ai',
    handler: createAdminAiTrafficHandler(t.factory, { now: () => NOW }),
  }).request(`/api/admin/traffic/ai?${query}`, {}, TEST_ENV, fakeExecutionContext());
}

async function read(query = RANGE): Promise<AdminAiTrafficResponse> {
  const res = await call(query);
  expect(res.status).toBe(200);
  return AdminAiTrafficResponseSchema.parse(await res.json());
}

type Row = typeof pageViews.$inferInsert;
const crawl = (
  botName: string,
  day: string,
  concretePath = '/a',
  extra: Partial<Row> = {},
): Row => ({
  path: '/products/:slug',
  concretePath,
  isBot: true,
  botName,
  createdAt: `${day}T01:00:00.000Z`,
  ...extra,
});
const visit = (referrer: string | null, day: string, extra: Partial<Row> = {}): Row => ({
  path: '/products/:slug',
  concretePath: '/products/revit',
  isBot: false,
  navigation: 'arrival',
  referrer,
  referrerSource: 'Other',
  createdAt: `${day}T01:00:00.000Z`,
  ...extra,
});

describe('GET /api/admin/traffic/ai', () => {
  it('counts AI crawlers per label and day, and no other bot', async () => {
    await t.db.insert(pageViews).values([
      crawl('ClaudeBot (Anthropic)', D1),
      crawl('ClaudeBot (Anthropic)', D2),
      crawl('ClaudeBot (Anthropic)', D2, '/b'),
      crawl('ChatGPT-User (OpenAI)', D2),
      crawl('OpenAI', D1),
      crawl('Googlebot', D1),
      // Outside the window on each side.
      crawl('GPTBot (OpenAI)', '2026-12-20'),
      crawl('GPTBot (OpenAI)', '2026-12-23'),
    ]);
    const r = await read();
    expect(r.days).toEqual([D1, D2]);
    expect(r.crawlers.map((c) => [c.bot_name, c.purpose, c.total, c.daily])).toEqual([
      ['ClaudeBot (Anthropic)', 'training', 3, [1, 2]],
      ['ChatGPT-User (OpenAI)', 'assistant_fetch', 1, [0, 1]],
      ['OpenAI', 'mixed', 1, [1, 0]],
    ]);
    expect(r.crawlers[0]!.top_pages).toEqual([
      { path: '/a', count: 2 },
      { path: '/b', count: 1 },
    ]);
  });

  it('keeps the top pages per crawler, inside the window only', async () => {
    const rows: Row[] = [];
    for (let i = 0; i < AI_TOP_PAGES + 3; i += 1) {
      const path = `/p${String(i).padStart(2, '0')}`;
      rows.push(crawl('PerplexityBot', D1, path));
      rows.push(crawl('PerplexityBot', '2026-11-01', path));
    }
    rows.push(crawl('PerplexityBot', D2, '/p12'), crawl('GPTBot (OpenAI)', D2, '/only'));
    await t.db.insert(pageViews).values(rows);
    const r = await read();
    const pages = r.crawlers.find((c) => c.bot_name === 'PerplexityBot')!.top_pages;
    expect(pages).toHaveLength(AI_TOP_PAGES);
    expect(pages.slice(0, 2)).toEqual([
      { path: '/p12', count: 2 },
      { path: '/p00', count: 1 },
    ]);
    expect(r.crawlers.find((c) => c.bot_name === 'GPTBot (OpenAI)')!.top_pages).toEqual([
      { path: '/only', count: 1 },
    ]);
  });

  it('counts arrivals by people from an assistant, and lists every assistant', async () => {
    await t.db.insert(pageViews).values([
      visit('chatgpt.com', D1),
      visit('www.perplexity.ai', D2, { concretePath: '/products/procore' }),
      visit('gemini.google.com', D2, { referrerSource: 'Google', navigation: null }),
      // Not counted: a lookalike, a search, no host, a bot, an in-app hop, our own visit.
      visit('chatgpt.com.evil.example', D1),
      visit('www.google.com', D1, { referrerSource: 'Google' }),
      visit(null, D1, { privacySignal: true }),
      visit('chatgpt.com', D1, { isBot: true, botName: 'Other bot' }),
      visit('chatgpt.com', D1, { navigation: 'spa' }),
      visit('chatgpt.com', D1, { isOperator: true }),
    ]);
    const { visits } = await read();
    expect(visits.total).toBe(3);
    expect(visits.assistants.map((a) => [a.assistant, a.total, a.daily])).toEqual([
      ['ChatGPT', 1, [1, 0]],
      ['Perplexity', 1, [0, 1]],
      ['Gemini', 1, [0, 1]],
      ['Claude', 0, [0, 0]],
      ['Copilot', 0, [0, 0]],
    ]);
    expect(visits.top_pages).toEqual([
      { path: '/products/revit', count: 2 },
      { path: '/products/procore', count: 1 },
    ]);
  });

  it('drops a visit classed as automation, and notes days with no classes', async () => {
    const [a] = await t.db
      .insert(pageViews)
      .values([visit('chatgpt.com', D1), visit('claude.ai', D2)])
      .returning({ id: pageViews.id });
    t.raw
      .prepare(
        `INSERT INTO page_view_classifications
           (page_view_id, class, reason_codes, classifier_version, evaluated_at,
            evidence_from, evidence_to, view_day, created_at)
         VALUES (?, 'suspected_automation', '[]', 'tc-1', ?, ?, ?, ?, ?)`,
      )
      .run(a!.id, `${D2}T00:45:00.000Z`, `${D1}T00:00:00.000Z`, `${D2}T00:00:00.000Z`, D1, D2);
    const r = await read();
    expect(r.visits.total).toBe(1);
    expect(r.notes.find((n) => n.code === 'days_unclassified')?.params).toEqual({
      days: 1,
      days_with_views: 1,
    });
  });

  it('answers an empty window with zeros and no gated note', async () => {
    const r = await read();
    expect(r.crawlers).toEqual([]);
    expect(r.visits.total).toBe(0);
    expect(r.notes.map((n) => n.code)).toEqual([
      'crawl_coverage_is_gateway_arrivals',
      'referrer_source_is_unverified',
    ]);
  });

  it('notes a window that includes today, and refuses a bad one', async () => {
    const r = await read('from=2026-12-22&to=2026-12-23');
    expect(r.notes.map((n) => n.code)).toContain('partial_day');
    expect((await call('from=2026-12-22')).status).toBe(400);
    expect((await call('from=2026-12-22&to=2026-12-21')).status).toBe(400);
    expect((await call('from=2024-01-01&to=2026-12-21')).status).toBe(400);
  });
});

describe('aiCrawlerPurpose', () => {
  it('gives every current label a purpose, and only the retired one is mixed', () => {
    const mixed = AI_CRAWLER_LABELS.filter((l) => aiCrawlerPurpose(l) === 'mixed');
    expect(mixed).toEqual(['OpenAI']);
  });
});

describe('query plans', () => {
  const W = utcRangeWindow('2026-11-24', D2);
  const plan = (q: { toSQL: () => { sql: string; params: unknown[] } }) => {
    const { sql, params } = q.toSQL();
    expect(params.length).toBeLessThan(100);
    return (t.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[])
      .map((r) => r.detail)
      .join('\n');
  };

  it('serves both crawl reads from the covering crawl index', () => {
    for (const q of [aiCrawlsPerDayQuery(t.db, W), aiCrawlTopPagesQuery(t.db, W)]) {
      const p = plan(q);
      expect(p).toContain(
        'SEARCH page_views USING COVERING INDEX page_views_crawl_path_idx (bot_name=?',
      );
      expect(p).not.toContain('SCAN page_views');
    }
  });

  it('seeks the window on an index for the visits read, never a full scan', async () => {
    const classes = await automationClassFilterForWindow(t.db, W.fromDay, W.toDay);
    const p = plan(aiVisitsQuery(t.db, W, classes.predicate));
    expect(p).toMatch(/SEARCH page_views USING INDEX page_views_(bot|created_at)_idx/);
    expect(p).toContain('created_at>? AND created_at<?');
    expect(p).not.toContain('SCAN page_views');
  });
});
