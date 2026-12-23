/**
 * Referrer classification for `page_views` (AECI-526 follow-up).
 *
 * So the daily digest can answer "did we get traffic from LinkedIn / Twitter / Google
 * / other search engines?", each capture is tagged with a coarse traffic **source**
 * derived from the eyeball's HTTP `Referer`. The SSR Worker forwards that header on
 * full-document loads (`server-runtime.ts` `firePageView`) — the arrival path where an
 * external referrer actually exists; in-app SPA navigations are same-origin and fold
 * into "Direct".
 *
 * `classifyReferrer(referrer, selfHosts)` returns `{ source, host }`, persisted onto
 * each row as `referrer_source` (the digest group key) + `referrer` (the host only —
 * never the full URL/query, for privacy). `source` is never null: no/malformed/
 * same-origin referrer → "Direct"; a known host → its label; anything else → "Other".
 *
 * Best-effort by nature: browser Referrer-Policy and privacy tools strip or downgrade
 * the header, so real external traffic is UNDER-counted (a stripped LinkedIn click
 * lands in "Direct"). Historical rows captured before this shipped have no referrer
 * data and are simply excluded from the digest table (there is nothing to backfill —
 * the header was never stored).
 *
 * AI assistants (AECI-2544) are classified at READ time from the stored host, by
 * {@link aiAssistantOfHost} and {@link attributedReferrerSource}. `classifyReferrer`
 * does not know them, so `referrer_source` still stores `Other` for `chatgpt.com` and
 * `Google` for `gemini.google.com`. That covers every row that kept its host, with no
 * backfill, and stores nothing new. A Do Not Track or Global Privacy Control row keeps
 * no host (`PRIVACY_NULLED` in `routes/page-views.ts`), so it is never counted as an
 * assistant visit.
 */

import { AI_ASSISTANT_SOURCE_KEY } from '@aeci/shared/api/vendor-performance-rules';
import type { AdminAiAssistant } from '@aeci/shared';
import { sql, type SQL } from 'drizzle-orm';

import { pageViews } from '../db/schema';

export interface ReferrerClass {
  /** Coarse traffic source: "Direct", a named site ("LinkedIn"), or "Other". */
  source: string;
  /** The external referrer host (lower-cased, no `www.`-strip), or null for Direct/self. */
  host: string | null;
}

/** Known referrer hosts → source label (first hit wins). Matched against the full
 *  hostname so subdomains (news.google.com, m.facebook.com) still resolve. */
const SOURCES: ReadonlyArray<readonly [RegExp, string]> = [
  [/(^|\.)google\./i, 'Google'],
  [/(^|\.)bing\.com$/i, 'Bing'],
  [/(^|\.)duckduckgo\.com$/i, 'DuckDuckGo'],
  [/(^|\.)yahoo\.com$|(^|\.)search\.yahoo\./i, 'Yahoo'],
  [/(^|\.)ecosia\.org$/i, 'Ecosia'],
  [/(^|\.)search\.brave\.com$/i, 'Brave Search'],
  [/(^|\.)yandex\./i, 'Yandex'],
  [/(^|\.)baidu\.com$/i, 'Baidu'],
  [/(^|\.)linkedin\.com$|(^|\.)lnkd\.in$/i, 'LinkedIn'],
  [/(^|\.)t\.co$|(^|\.)twitter\.com$|(^|\.)x\.com$/i, 'Twitter/X'],
  [/(^|\.)facebook\.com$|(^|\.)fb\.com$|(^|\.)fb\.me$/i, 'Facebook'],
  [/(^|\.)instagram\.com$/i, 'Instagram'],
  [/(^|\.)youtube\.com$|(^|\.)youtu\.be$/i, 'YouTube'],
  [/(^|\.)reddit\.com$|(^|\.)redd\.it$/i, 'Reddit'],
  [/(^|\.)news\.ycombinator\.com$/i, 'Hacker News'],
  [/(^|\.)github\.com$/i, 'GitHub'],
  [/(^|\.)t\.me$|(^|\.)telegram\./i, 'Telegram'],
  [/(^|\.)bsky\.app$|(^|\.)bluesky\./i, 'Bluesky'],
];

/** Classify one page-view capture's traffic source from its `Referer` header.
 *  `selfHosts` are the site's own hostnames (arrivals from these are same-origin
 *  internal navigation → "Direct"). */
export function classifyReferrer(
  referrer: string | null,
  selfHosts: readonly string[],
): ReferrerClass {
  if (!referrer) return { source: 'Direct', host: null };

  let host: string;
  try {
    host = new URL(referrer).hostname.toLowerCase();
  } catch {
    return { source: 'Direct', host: null }; // malformed / relative → treat as Direct
  }
  if (!host) return { source: 'Direct', host: null };

  const bare = host.replace(/^www\./, '');
  if (selfHosts.some((h) => host === h || bare === h || host.endsWith(`.${h}`))) {
    return { source: 'Direct', host: null }; // same-origin / internal navigation
  }

  for (const [re, name] of SOURCES) {
    if (re.test(host)) return { source: name, host };
  }
  return { source: 'Other', host };
}

/** One reviewed referring host of an AI assistant, and where the host was checked. */
export interface AiReferrerHost {
  host: string;
  assistant: AdminAiAssistant;
  source: string;
}

/**
 * The AI assistant referrer allow-list (AECI-2544). Kept on purpose, not exhaustive: a
 * host joins it only after a review, with a source.
 *
 * **PENDING RULING 2026-12-23:** the assistants named here. AECI-762 names ChatGPT,
 * Perplexity, Gemini, Claude and Copilot. No other assistant is counted.
 *
 * A row matches when its stored host is one of these, or one of these behind `www.`.
 * Other subdomains do not match: `docs.perplexity.ai` is documentation, not an answer.
 * Google's AI Overviews and Bing's chat send the plain search host, so they cannot be
 * told apart from a search and stay under Google and Bing.
 */
export const AI_REFERRER_HOSTS: readonly AiReferrerHost[] = [
  {
    host: 'chatgpt.com',
    assistant: 'ChatGPT',
    source: 'https://help.openai.com/en/articles/12627856-publishers-and-developers-faq',
  },
  {
    // ChatGPT's address before it moved to chatgpt.com.
    host: 'chat.openai.com',
    assistant: 'ChatGPT',
    source: 'https://www.terminusapp.com/blog/ai-traffic-channel-in-ga4/',
  },
  {
    host: 'perplexity.ai',
    assistant: 'Perplexity',
    source: 'https://www.perplexity.ai/help-center/en/collections/12702161-getting-started',
  },
  {
    host: 'gemini.google.com',
    assistant: 'Gemini',
    source: 'https://www.terminusapp.com/blog/ai-traffic-channel-in-ga4/',
  },
  {
    host: 'claude.ai',
    assistant: 'Claude',
    source: 'https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account',
  },
  {
    host: 'copilot.microsoft.com',
    assistant: 'Copilot',
    source: 'https://linear.app/aec-integrations/issue/AECI-762',
  },
  {
    host: 'copilot.com',
    assistant: 'Copilot',
    source:
      'https://support.microsoft.com/en-us/microsoft-365-copilot/what-is-microsoft-copilot-app',
  },
  {
    host: 'copilot.cloud.microsoft',
    assistant: 'Copilot',
    source: 'https://learn.microsoft.com/en-us/copilot/code/get-started',
  },
];

const ASSISTANT_BY_HOST: ReadonlyMap<string, AdminAiAssistant> = new Map(
  AI_REFERRER_HOSTS.flatMap(({ host, assistant }) => [
    [host, assistant] as const,
    [`www.${host}`, assistant] as const,
  ]),
);

/** The AI assistant behind a stored `page_views.referrer` host, or null. */
export function aiAssistantOfHost(host: string | null): AdminAiAssistant | null {
  return host === null ? null : (ASSISTANT_BY_HOST.get(host.toLowerCase()) ?? null);
}

/**
 * The hosts {@link aiAssistantOfHost} matches, as SQL literals. Inlined, not bound: the
 * same expression appears in a SELECT and its GROUP BY, and SQLite does not treat two
 * bound copies as equal. The values are this module's constants, never input.
 */
const AI_HOST_LITERALS = sql.raw(
  [...ASSISTANT_BY_HOST.keys()].map((h) => `'${h.replaceAll("'", "''")}'`).join(', '),
);

/** Rows whose stored referrer host is an AI assistant's. Same answer as
 *  {@link aiAssistantOfHost}: ingest stores the host lower-cased. */
export const AI_ASSISTANT_REFERRED: SQL = sql`${pageViews.referrer} in (${AI_HOST_LITERALS})`;

/**
 * `referrer_source` with every AI assistant host folded into one source,
 * `AI_ASSISTANT_SOURCE_KEY`. The vendor Performance report groups on it.
 */
export const attributedReferrerSource = sql<
  string | null
>`case when ${AI_ASSISTANT_REFERRED} then ${sql.raw(`'${AI_ASSISTANT_SOURCE_KEY}'`)} else ${pageViews.referrerSource} end`;
