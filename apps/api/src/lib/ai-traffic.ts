/**
 * The reads behind `GET /api/admin/traffic/ai` (AECI-2544, `ADMIN_PANEL_SPEC.md` §5.3a):
 * AI crawler requests per crawler and day, each crawler's top pages, and visits by
 * people whose referring site was an AI assistant.
 *
 * Read-only over `page_views`, a log-class table (ADR 0022).
 */
import {
  AdminAiAssistantSchema,
  type AdminAiCrawler,
  type AdminAiCrawlerPurpose,
  type AdminAiTrafficResponse,
} from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';
import { and, gte, inArray, lt, sql, type SQL } from 'drizzle-orm';

import type { Db } from '../db/client';
import { pageViews } from '../db/schema';
import { enumerateDays, type UtcWindow } from './admin-analytics';
import { automationClassFilterForWindow } from './admin-classification';
import { AI_CRAWLER_LABELS, botPurposeOf, RETIRED_NAMED_BOT_LABELS } from './bot-classification';
import { HUMAN, NOT_INTERNAL } from './page-view-predicates';
import { AI_ASSISTANT_REFERRED, aiAssistantOfHost } from './referrer-classification';

/** Rows in each "top pages" list. **PENDING RULING 2026-12-23.** */
export const AI_TOP_PAGES = 10;

/**
 * The purpose shown for a crawler's stored label. **PENDING RULING 2026-12-23.**
 *
 * It reads the label, as the vendor Performance report does (`crawl-display-groups.ts`),
 * so the two never disagree on a crawler they both name. The retired label `OpenAI` held
 * a search crawler and an assistant fetcher, so it is `mixed`. `PerplexityBot` and
 * `ClaudeBot` rows from before their assistant fetchers got their own labels
 * (`LEGACY_MERGED_LABELS`) keep today's purpose. The screen says so.
 */
export function aiCrawlerPurpose(label: string): AdminAiCrawlerPurpose {
  if (RETIRED_NAMED_BOT_LABELS.includes(label)) return 'mixed';
  const purpose = botPurposeOf(label);
  return purpose === 'training' || purpose === 'index' || purpose === 'assistant_fetch'
    ? purpose
    : 'mixed';
}

// `INDEXED BY` for the reason `crawledPathsQuery` in `seo-queue.ts` records: left alone,
// SQLite takes `page_views_bot_idx` and reads every bot row of the window from the table.
// This index covers both reads, and holds only bot rows. Its two WHERE terms are spelled
// out as literals so the partial index applies, and the statement fails if they drift.
const CRAWL_ROWS = sql`${pageViews} INDEXED BY page_views_crawl_path_idx`;

function aiCrawlRows(w: UtcWindow): SQL {
  return and(
    sql`${pageViews.isBot} = 1`,
    sql`${pageViews.concretePath} is not null`,
    inArray(pageViews.botName, [...AI_CRAWLER_LABELS]),
    gte(pageViews.createdAt, w.startIso),
    lt(pageViews.createdAt, w.endIso),
  ) as SQL;
}

const day = sql<string>`substr(${pageViews.createdAt}, 1, 10)`;

/** Requests per crawler label and UTC day. Exported for the plan spec. */
export function aiCrawlsPerDayQuery(db: Db, w: UtcWindow) {
  return db
    .select({
      botName: sql<string>`${pageViews.botName}`,
      day: day.as('day'),
      n: sql<number>`count(*)`,
    })
    .from(CRAWL_ROWS)
    .where(aiCrawlRows(w))
    .groupBy(pageViews.botName, day);
}

/** Each crawler label's {@link AI_TOP_PAGES} most requested paths. Exported for the plan spec. */
export function aiCrawlTopPagesQuery(db: Db, w: UtcWindow) {
  const ranked = db
    .select({
      botName: sql<string>`${pageViews.botName}`.as('bot'),
      path: sql<string>`${pageViews.concretePath}`.as('path'),
      n: sql<number>`count(*)`.as('n'),
      rank: sql<number>`row_number() over (partition by ${pageViews.botName} order by count(*) desc, ${pageViews.concretePath})`.as(
        'rank',
      ),
    })
    .from(CRAWL_ROWS)
    .where(aiCrawlRows(w))
    .groupBy(pageViews.botName, pageViews.concretePath)
    .as('ranked');
  return db
    .select({ botName: ranked.botName, path: ranked.path, n: ranked.n })
    .from(ranked)
    .where(sql`${ranked.rank} <= ${AI_TOP_PAGES}`)
    .orderBy(sql`${ranked.botName}`, sql`${ranked.rank}`);
}

/**
 * Arrivals by people from an AI assistant, per host, day and page. The population is the
 * vendor Performance report's, without its owner-visit rule: not a bot, not our own
 * traffic, not classed as automation. An in-app hop is not an arrival. A row from before
 * the `navigation` flag counts as one. Exported for the plan spec.
 */
export function aiVisitsQuery(db: Db, w: UtcWindow, classPredicate: SQL | undefined) {
  const path = sql<string>`coalesce(${pageViews.concretePath}, ${pageViews.path})`;
  return db
    .select({ host: pageViews.referrer, day, path, n: sql<number>`count(*)` })
    .from(pageViews)
    .where(
      and(
        gte(pageViews.createdAt, w.startIso),
        lt(pageViews.createdAt, w.endIso),
        HUMAN,
        AI_ASSISTANT_REFERRED,
        sql`${pageViews.navigation} is not 'spa'`,
        NOT_INTERNAL,
        classPredicate,
      ),
    )
    .groupBy(pageViews.referrer, day, path);
}

export interface AiTrafficRead extends Pick<
  AdminAiTrafficResponse,
  'days' | 'crawlers' | 'visits'
> {
  /** Days with a counted visit, and how many of them have no traffic classes yet. */
  visitDays: number;
  unclassifiedVisitDays: number;
}

export async function readAiTraffic(db: Db, w: UtcWindow): Promise<AiTrafficRead> {
  const [perDay, topPages, visits] = await Promise.all([
    aiCrawlsPerDayQuery(db, w),
    aiCrawlTopPagesQuery(db, w),
    automationClassFilterForWindow(db, w.fromDay, w.toDay).then(async (classes) => ({
      rows: await aiVisitsQuery(db, w, classes.predicate),
      unclassified: new Set(classes.unclassifiedDays),
    })),
  ]);

  const days = enumerateDays(w);
  const dayIndex = new Map(days.map((d, i) => [d, i]));
  const emptyDaily = () => days.map(() => 0);

  const crawlers = new Map<string, AdminAiCrawler>();
  for (const r of perDay) {
    let c = crawlers.get(r.botName);
    if (!c) {
      c = {
        bot_name: r.botName,
        purpose: aiCrawlerPurpose(r.botName),
        total: 0,
        daily: emptyDaily(),
        top_pages: [],
      };
      crawlers.set(r.botName, c);
    }
    c.total += r.n;
    c.daily[dayIndex.get(r.day)!]! += r.n;
  }
  for (const r of topPages) {
    crawlers.get(r.botName)?.top_pages.push({ path: r.path, count: r.n });
  }

  const assistants = new Map(
    AdminAiAssistantSchema.options.map((assistant) => [
      assistant,
      { assistant, total: 0, daily: emptyDaily() },
    ]),
  );
  const pages = new Map<string, number>();
  const visitDays = new Set<string>();
  let total = 0;
  for (const r of visits.rows) {
    const a = assistants.get(aiAssistantOfHost(r.host)!)!;
    a.total += r.n;
    a.daily[dayIndex.get(r.day)!]! += r.n;
    pages.set(r.path, (pages.get(r.path) ?? 0) + r.n);
    visitDays.add(r.day);
    total += r.n;
  }

  return {
    days,
    crawlers: [...crawlers.values()].sort(
      (a, b) => b.total - a.total || compareText(a.bot_name, b.bot_name),
    ),
    visits: {
      total,
      assistants: [...assistants.values()],
      // Paths compare BINARY, as the SQL top-pages read orders them (API_CONTRACTS §3.2).
      top_pages: [...pages.entries()]
        .sort(([pa, a], [pb, b]) => b - a || (pa < pb ? -1 : 1))
        .slice(0, AI_TOP_PAGES)
        .map(([path, count]) => ({ path, count })),
    },
    visitDays: visitDays.size,
    unclassifiedVisitDays: [...visitDays].filter((d) => visits.unclassified.has(d)).length,
  };
}
