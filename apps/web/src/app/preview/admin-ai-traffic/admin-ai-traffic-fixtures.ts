import type { AdminAiCrawler, AdminAiTrafficQuery, AdminAiTrafficResponse } from '@aeci/shared';

const DAY = 86_400_000;

/** Synthetic AI traffic for the window a query asks for. No figure comes from a tier. */
export function aiTrafficFixture(
  { from, to }: AdminAiTrafficQuery,
  empty = false,
): AdminAiTrafficResponse {
  const days: string[] = [];
  for (let d = Date.parse(from); d <= Date.parse(to); d += DAY) {
    days.push(new Date(d).toISOString().slice(0, 10));
  }
  const daily = (base: number, seed: number, start = 0, end = days.length) =>
    days.map((_, i) =>
      i < start || i >= end ? 0 : Math.round(base * (1 + 0.35 * Math.sin(i * 0.9 + seed))),
    );
  const total = (v: readonly number[]) => v.reduce((a, b) => a + b, 0);
  const crawler = (
    bot_name: string,
    purpose: AdminAiCrawler['purpose'],
    values: number[],
  ): AdminAiCrawler => {
    const n = total(values);
    const share = (f: number) => Math.max(1, Math.round(n * f));
    return {
      bot_name,
      purpose,
      total: n,
      daily: values,
      top_pages: [
        { path: '/products/northwind-takeoff', count: share(0.06) },
        { path: '/products/northwind-takeoff/integrations/summit-field', count: share(0.04) },
        { path: '/categories/estimating', count: share(0.03) },
        { path: '/vendors/summit', count: share(0.02) },
        { path: '/', count: share(0.01) },
      ],
    };
  };
  const split = Math.max(0, days.length - 3);
  const visit = (every: number, offset: number) =>
    days.map((_, i) => (i % every === offset ? 1 : 0));
  const assistants = (
    [
      ['ChatGPT', visit(2, 1)],
      ['Perplexity', visit(5, 2)],
      ['Gemini', visit(6, 4)],
      ['Claude', visit(29, 3)],
      ['Copilot', days.map(() => 0)],
    ] as const
  ).map(([assistant, values]) => ({
    assistant,
    total: empty ? 0 : total(values),
    daily: empty ? days.map(() => 0) : values,
  }));
  const visits = total(assistants.map((a) => a.total));
  return {
    window: {
      from: `${from}T00:00:00.000Z`,
      to: new Date(Date.parse(to) + DAY).toISOString(),
      timezone: 'UTC',
      days: days.length,
    },
    generated_at: `${to}T05:00:00.000Z`,
    notes: [
      { code: 'crawl_coverage_is_gateway_arrivals', severity: 'info', message: '' },
      { code: 'referrer_source_is_unverified', severity: 'info', message: '' },
      { code: 'partial_day', severity: 'info', message: '', params: { day: to } },
    ],
    days,
    crawlers: empty
      ? []
      : [
          crawler('PerplexityBot', 'index', daily(210, 1)),
          crawler('ClaudeBot (Anthropic)', 'training', daily(160, 3)),
          crawler('OpenAI', 'mixed', daily(80, 5, 0, split)),
          crawler('GPTBot (OpenAI)', 'training', daily(75, 2)),
          crawler('OAI-SearchBot (OpenAI)', 'index', daily(70, 4, split)),
          crawler('ChatGPT-User (OpenAI)', 'assistant_fetch', daily(24, 6, split)),
          crawler('Claude-User (Anthropic)', 'assistant_fetch', daily(3, 0)),
        ].sort((a, b) => b.total - a.total),
    visits: {
      total: visits,
      assistants,
      top_pages:
        visits === 0
          ? []
          : [
              { path: '/products/northwind-takeoff', count: Math.ceil(visits / 2) },
              { path: '/categories/estimating', count: Math.floor(visits / 2) },
            ].filter((p) => p.count > 0),
    },
  };
}
