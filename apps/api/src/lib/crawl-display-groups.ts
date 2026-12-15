/**
 * The crawl display allow-list (AECI-940, `VENDOR_PERFORMANCE_SPEC.md` §1.1 amendment
 * of 2026-12-15, points 5 and 6).
 *
 * The Performance report groups crawls for display. A crawler counts in a named group
 * only if this table names its stored `page_views.bot_name` label. Every other label,
 * and a NULL label, counts as `other`. A crawler leaves Other only by a deliberate
 * ruling, never to fill space.
 *
 * It keys on `bot_name`, not on `bot_purpose` (AECI-762). The stored purpose stays
 * finer than the display, so a stored `index` row from Applebot still shows under
 * Other. Editing this table changes no stored row: it is read at report time.
 *
 * Rows stored under a retired merged label (`RETIRED_NAMED_BOT_LABELS` in
 * `bot-classification.ts`: `OpenAI`, `Meta`) are not named here, so they count as
 * Other. PENDING RULING 2026-12-15: that is the recommended default. Naming one would
 * put rows of mixed purpose in a named group.
 *
 * `crawl-display-groups.spec.ts` checks that every label here is one
 * `bot-classification.ts` writes today, so a label rename fails the build instead of
 * dropping a crawler into Other.
 */
import type { CrawlDisplayGroup } from '@aeci/shared/api/vendor-performance-rules';

type NamedGroup = Exclude<CrawlDisplayGroup, 'other'>;

/** Stored `bot_name` label → display group. One row per named crawler. */
export const CRAWL_DISPLAY_ALLOW_LIST: Readonly<Record<string, NamedGroup>> = {
  // Search indexing: Google and Bing only (ruled 2026-12-15).
  Googlebot: 'search_indexing',
  Bingbot: 'search_indexing',

  // AI search indexing. PENDING RULING 2026-12-15: a fourth group, or Other.
  'OAI-SearchBot (OpenAI)': 'ai_search_indexing', // PENDING RULING 2026-12-15
  'Claude-SearchBot (Anthropic)': 'ai_search_indexing', // PENDING RULING 2026-12-15
  PerplexityBot: 'ai_search_indexing', // PENDING RULING 2026-12-15

  // AI training.
  'GPTBot (OpenAI)': 'ai_training', // PENDING RULING 2026-12-15
  'ClaudeBot (Anthropic)': 'ai_training', // PENDING RULING 2026-12-15

  // On-demand assistant fetch.
  'ChatGPT-User (OpenAI)': 'assistant_fetch', // PENDING RULING 2026-12-15
  'Claude-User (Anthropic)': 'assistant_fetch', // PENDING RULING 2026-12-15
  'Perplexity-User': 'assistant_fetch', // PENDING RULING 2026-12-15
};

/** The display group of a stored `bot_name`. Unlisted and NULL labels are `other`. */
export function crawlDisplayGroupOf(botName: string | null): CrawlDisplayGroup {
  if (botName === null) return 'other';
  // `hasOwn` first, so a label such as `constructor` cannot read the prototype.
  return (
    (Object.hasOwn(CRAWL_DISPLAY_ALLOW_LIST, botName) && CRAWL_DISPLAY_ALLOW_LIST[botName]) ||
    'other'
  );
}

/** The labels a group names, in table order. Empty for `other`. The reader binds these
 *  into its `bot_name IN (...)` grouping. */
export function crawlDisplayLabels(group: CrawlDisplayGroup): readonly string[] {
  return Object.entries(CRAWL_DISPLAY_ALLOW_LIST)
    .filter(([, g]) => g === group)
    .map(([label]) => label);
}
