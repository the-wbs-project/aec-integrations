/**
 * Unit tests for `classifyTraffic` (AECI-526 follow-up) — the human/bot split written
 * onto each `page_views` row from the raw User-Agent + Cloudflare ASN.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { makeTestDb } from '../test/d1';

import {
  AI_CRAWLER_LABELS,
  BOT_PURPOSES,
  botPurposeEntries,
  botPurposeOf,
  classifyTraffic,
  datacenterAsnEntries,
  GENERIC_BOT_LABEL,
  LEGACY_MERGED_LABELS,
  namedBotEntries,
  RETIRED_NAMED_BOT_LABELS,
} from './bot-classification';

const CHROME =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const GOOGLEBOT = 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)';
const BINGBOT = 'Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)';
const APPLEBOT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)';

describe('classifyTraffic', () => {
  it.each([
    // The three forms Cloudflare saw on `www`, verbatim.
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +claudebot@anthropic.com)',
    'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +claude-user@anthropic.com)',
    'Claude-User (claude-code/2.1.316; +https://support.anthropic.com/)',
  ])('labels the assistant fetch %s as Claude-User, not as the crawler', (ua) => {
    expect(classifyTraffic(ua, null)).toEqual({
      isBot: true,
      botName: 'Claude-User (Anthropic)',
    });
  });

  it('keeps the crawler label on ClaudeBot itself', () => {
    expect(classifyTraffic('ClaudeBot/1.0; +claudebot@anthropic.com', null)).toEqual({
      isBot: true,
      botName: 'ClaudeBot (Anthropic)',
    });
  });

  it('names Claude-User on a datacenter network rather than the network', () => {
    expect(classifyTraffic('Claude-User/1.0; +claude-user@anthropic.com', 16509)).toEqual({
      isBot: true,
      botName: 'Claude-User (Anthropic)',
    });
  });

  it.each([
    // Google's documented forms (developers.google.com/search/docs/crawling-indexing/google-common-crawlers).
    'Mozilla/5.0 (Linux; Android 6.0.1; Nexus 5X Build/MMB29P) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.6778.204 Mobile Safari/537.36 (compatible; Google-InspectionTool/1.0;)',
    'Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)',
  ])('labels the URL Inspection test %s on its own, not as Googlebot (AECI-2061)', (ua) => {
    expect(classifyTraffic(ua, null)).toEqual({ isBot: true, botName: 'Google-InspectionTool' });
  });

  it('names Google-InspectionTool on a Google network rather than the network', () => {
    expect(classifyTraffic('Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)', 15169)).toEqual({
      isBot: true,
      botName: 'Google-InspectionTool',
    });
  });

  it('keeps the other Google agents under Googlebot', () => {
    for (const ua of [
      'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)',
      'Mozilla/5.0 (X11; Linux x86_64; Storebot-Google/1.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/79.0.3945.88 Safari/537.36',
      'APIs-Google (+https://developers.google.com/webmasters/APIs-Google.html)',
    ]) {
      expect(classifyTraffic(ua, null)).toEqual({ isBot: true, botName: 'Googlebot' });
    }
  });

  it('names common crawlers from the User-Agent', () => {
    expect(classifyTraffic(GOOGLEBOT, null)).toEqual({ isBot: true, botName: 'Googlebot' });
    expect(classifyTraffic(BINGBOT, null)).toEqual({ isBot: true, botName: 'Bingbot' });
    expect(classifyTraffic(APPLEBOT, 714)).toEqual({ isBot: true, botName: 'Applebot' });
    expect(classifyTraffic('GPTBot/1.2', null)).toEqual({
      isBot: true,
      botName: 'GPTBot (OpenAI)',
    });
    expect(classifyTraffic('ClaudeBot/1.0', null)).toEqual({
      isBot: true,
      botName: 'ClaudeBot (Anthropic)',
    });
  });

  it('falls back to a generic label for unnamed automation UAs', () => {
    expect(classifyTraffic('SomeRandomBot/3.0', null)).toEqual({
      isBot: true,
      botName: 'Other bot',
    });
    expect(classifyTraffic('python-requests/2.31', null)).toEqual({
      isBot: true,
      botName: 'Other bot',
    });
    expect(classifyTraffic('curl/8.4.0', null)).toEqual({ isBot: true, botName: 'Other bot' });
  });

  it('flags datacenter ASNs even when the UA looks like a real browser (headless scraper)', () => {
    expect(classifyTraffic(CHROME, 16509)).toEqual({ isBot: true, botName: 'Datacenter (AWS)' });
    expect(classifyTraffic(CHROME, 8075)).toEqual({
      isBot: true,
      botName: 'Datacenter (Microsoft)',
    });
    expect(classifyTraffic(CHROME, 396982)).toEqual({
      isBot: true,
      botName: 'Datacenter (Google Cloud)',
    });
  });

  it('flags the mid-tier hosting / VPN / scanner networks added in the 2026-08 census', () => {
    // The offenders that made the 2026-08-03 digest report 166 "humans": a colocation
    // provider, a Hetzner secondary ASN, and an internet-wide scanner.
    expect(classifyTraffic(CHROME, 47007)).toEqual({
      isBot: true,
      botName: 'Datacenter (Colocation America)',
    });
    expect(classifyTraffic(CHROME, 213230)).toEqual({
      isBot: true,
      botName: 'Datacenter (Hetzner)',
    });
    expect(classifyTraffic(CHROME, 213412)).toEqual({ isBot: true, botName: 'ONYPHE (scanner)' });
    expect(classifyTraffic(CHROME, 47583)).toEqual({
      isBot: true,
      botName: 'Datacenter (Hostinger)',
    });
  });

  it('classifies a real browser on a residential ASN as human', () => {
    expect(classifyTraffic(CHROME, 7922)).toEqual({ isBot: false, botName: null });
    expect(classifyTraffic(CHROME, null)).toEqual({ isBot: false, botName: null });
  });

  it('keeps the deliberately-excluded human-carrying networks human', () => {
    // Documented exclusions in bot-classification.ts — a false positive here deletes a
    // real visitor from the digest, which is worse than counting a crawler.
    expect(classifyTraffic(CHROME, 714)).toEqual({ isBot: false, botName: null }); // Apple / iCloud Private Relay
    expect(classifyTraffic(CHROME, 22616)).toEqual({ isBot: false, botName: null }); // Zscaler corporate proxy
    expect(classifyTraffic(CHROME, 3356)).toEqual({ isBot: false, botName: null }); // Lumen transit
    expect(classifyTraffic(CHROME, 16591)).toEqual({ isBot: false, botName: null }); // Google Fiber
    expect(classifyTraffic(CHROME, 23700)).toEqual({ isBot: false, botName: null }); // Linknet-Fastnet (ID)
  });

  it('does not misclassify Safari Technology Preview as a bot', () => {
    const stp =
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/618.1 (KHTML, like Gecko) Version/18.0 Safari/618.1 (Safari Technology Preview)';
    expect(classifyTraffic(stp, 7922)).toEqual({ isBot: false, botName: null });
  });

  it('re-classifies historical rows by ASN alone (UA discarded)', () => {
    expect(classifyTraffic(null, 15169)).toEqual({ isBot: true, botName: 'Datacenter (Google)' });
    expect(classifyTraffic(null, 7922)).toEqual({ isBot: false, botName: null });
    expect(classifyTraffic(null, null)).toEqual({ isBot: false, botName: null });
  });
});

/**
 * AECI-762: one label, one purpose. The UAs are the vendors' published forms (OpenAI,
 * Anthropic, Perplexity, Mistral, DuckDuckGo, Common Crawl and Meta crawler pages).
 */
describe('purpose split (AECI-762)', () => {
  it.each([
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot',
      'OAI-SearchBot (OpenAI)',
      'index',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; ChatGPT-User/1.0; +https://openai.com/bot',
      'ChatGPT-User (OpenAI)',
      'assistant_fetch',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.1; +https://openai.com/gptbot',
      'GPTBot (OpenAI)',
      'training',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +Claude-SearchBot@anthropic.com)',
      'Claude-SearchBot (Anthropic)',
      'index',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-SearchBot/1.0; +claudebot@anthropic.com)',
      'Claude-SearchBot (Anthropic)',
      'index',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Claude-User/1.0; +claudebot@anthropic.com)',
      'Claude-User (Anthropic)',
      'assistant_fetch',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; ClaudeBot/1.0; +claudebot@anthropic.com)',
      'ClaudeBot (Anthropic)',
      'training',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; Perplexity-User/1.0; +https://perplexity.ai/perplexity-user)',
      'Perplexity-User',
      'assistant_fetch',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot)',
      'PerplexityBot',
      'index',
    ],
    [
      'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko; compatible; MistralAI-User/1.0; +https://docs.mistral.ai/robots)',
      'MistralAI-User',
      'assistant_fetch',
    ],
    [
      'DuckAssistBot/1.2; (+http://duckduckgo.com/duckassistbot.html)',
      'DuckAssistBot',
      'assistant_fetch',
    ],
    ['DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)', 'DuckDuckBot', 'index'],
    ['CCBot/2.0 (https://commoncrawl.org/faq/)', 'CCBot (Common Crawl)', 'training'],
    [
      'meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)',
      'Meta-ExternalAgent (Meta)',
      'training',
    ],
    [
      'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)',
      'Facebook (link preview)',
      'preview',
    ],
    ['Mozilla/5.0 (compatible; Google-InspectionTool/1.0;)', 'Google-InspectionTool', 'other'],
    [GOOGLEBOT, 'Googlebot', 'index'],
    [
      'Mozilla/5.0 (compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)',
      'Uptime monitor',
      'other',
    ],
    ['python-requests/2.31.0', GENERIC_BOT_LABEL, 'other'],
    // Chris, 2026-12-15: SEO-tool crawlers are not search indexing.
    ['Mozilla/5.0 (compatible; AhrefsBot/7.0; +http://ahrefs.com/robot/)', 'AhrefsBot', 'other'],
    [
      'Mozilla/5.0 (compatible; SemrushBot/7~bl; +http://www.semrush.com/bot.html)',
      'SemrushBot',
      'other',
    ],
    // Chris, 2026-12-16 (ruling K): the other SEO-tool crawlers, the same way.
    ['Mozilla/5.0 (compatible; MJ12bot/v1.4.8; http://mj12bot.com/)', 'MJ12bot', 'other'],
    [
      'Mozilla/5.0 (compatible; DotBot/1.2; +https://opensiteexplorer.org/dotbot; help@moz.com)',
      'DotBot',
      'other',
    ],
    [
      'Mozilla/5.0 (compatible; DataForSeoBot/1.0; +https://dataforseo.com/dataforseo-bot)',
      'DataForSeoBot',
      'other',
    ],
  ] as const)('labels %s', (ua, botName, purpose) => {
    expect(classifyTraffic(ua, null)).toEqual({ isBot: true, botName });
    expect(botPurposeOf(botName)).toBe(purpose);
  });

  it('gives a datacenter label `other` and a link previewer `preview`', () => {
    expect(botPurposeOf(classifyTraffic(CHROME, 16509).botName)).toBe('other');
    expect(botPurposeOf(classifyTraffic(CHROME, 40793).botName)).toBe('preview');
    expect(botPurposeOf(classifyTraffic(CHROME, 62041).botName)).toBe('preview');
  });

  it('gives a human row no purpose', () => {
    expect(botPurposeOf(classifyTraffic(CHROME, 7922).botName)).toBeNull();
  });

  it('maps every label a NAMED_BOTS rule writes, each to one known purpose', () => {
    const mapped = new Map(botPurposeEntries());
    for (const [, , label] of namedBotEntries()) {
      expect(mapped.has(label), label).toBe(true);
    }
    expect(mapped.get(GENERIC_BOT_LABEL)).toBe('other');
    for (const purpose of mapped.values()) expect(BOT_PURPOSES).toContain(purpose);
  });

  it('no longer writes the retired labels, and the classifier still knows them', () => {
    const written = new Set(namedBotEntries().map(([, , label]) => label));
    for (const label of RETIRED_NAMED_BOT_LABELS) {
      expect(written.has(label), label).toBe(false);
      expect(LEGACY_MERGED_LABELS.has(label), label).toBe(true);
    }
  });

  it('watches only labels a rule writes or once wrote', () => {
    const known = new Set([
      ...namedBotEntries().map(([, , label]) => label),
      ...RETIRED_NAMED_BOT_LABELS,
    ]);
    for (const label of AI_CRAWLER_LABELS) expect(known.has(label), label).toBe(true);
    for (const label of LEGACY_MERGED_LABELS) expect(known.has(label), label).toBe(true);
    expect(AI_CRAWLER_LABELS).not.toContain('Meta');
  });
});

/**
 * Drift guard. `scripts/ops/backfill-page-view-bots.sql` re-classifies historical rows
 * by ASN alone and must stay a faithful mirror of `DATACENTER_ASNS` — otherwise a
 * widened list silently leaves old rows counted as human (which is exactly how the
 * 2026-08-03 digest came to report 166 "humans"). Parsing beats a comment.
 */
describe('backfill-page-view-bots.sql', () => {
  // cwd is the `apps/api` package when vitest runs (same assumption as src/test/d1.ts).
  const sql = readFileSync(
    join(process.cwd(), '../../scripts/ops/backfill-page-view-bots.sql'),
    'utf8',
  );

  /** Every `WHEN <asn> THEN '<label>'` arm of the CASE, in file order. */
  const caseArms = [...sql.matchAll(/WHEN (\d+) THEN '([^']+)'/g)].map(
    ([, asn, label]) => [Number(asn), label] as const,
  );
  /** The ASN list of the statement's `cf_asn IN (...)` predicate — anchored on the
   *  `WHERE is_bot IS NULL` guard so a `cf_asn IN (…)` inside a comment can't match. */
  const inList = [
    ...(sql.match(/WHERE is_bot IS NULL\s+AND cf_asn IN \(([\s\S]*?)\)/)?.[1] ?? '').matchAll(
      /\d+/g,
    ),
  ].map((m) => Number(m[0]));

  it('maps every classifier ASN to the same label', () => {
    expect(new Map(caseArms)).toEqual(new Map(datacenterAsnEntries()));
  });

  it('restricts the UPDATE to exactly those ASNs', () => {
    expect(new Set(inList)).toEqual(new Set(datacenterAsnEntries().map(([asn]) => asn)));
    expect(inList).toHaveLength(datacenterAsnEntries().length);
  });

  it('stays idempotent and leaves the rest human', () => {
    expect(sql).toContain('WHERE is_bot IS NULL');
    expect(sql).toContain('UPDATE page_views SET is_bot = false WHERE is_bot IS NULL;');
  });

  it('runs on Postgres: labels a listed ASN, marks the rest human, and is idempotent', async () => {
    const t = await makeTestDb();
    try {
      const at = '2026-08-01T00:00:00.000Z';
      await t.exec(`INSERT INTO page_views (path, cf_asn, is_bot, created_at) VALUES
        ('/aws', 16509, NULL, '${at}'), ('/google', 15169, NULL, '${at}'),
        ('/home', 7922, NULL, '${at}'), ('/none', NULL, NULL, '${at}'),
        ('/known', 16509, false, '${at}')`);
      const read = async () =>
        await t.all<{ path: string; is_bot: boolean; bot_name: string | null }>(
          'SELECT path, is_bot, bot_name FROM page_views ORDER BY path',
        );
      await t.transaction(() => t.exec(sql));
      const once = await read();
      expect(once).toEqual([
        { path: '/aws', is_bot: true, bot_name: 'Datacenter (AWS)' },
        { path: '/google', is_bot: true, bot_name: 'Datacenter (Google)' },
        { path: '/home', is_bot: false, bot_name: null },
        // A row already classified is never touched.
        { path: '/known', is_bot: false, bot_name: null },
        { path: '/none', is_bot: false, bot_name: null },
      ]);
      await t.transaction(() => t.exec(sql));
      expect(await read()).toEqual(once);
    } finally {
      t.dispose();
    }
  });
});
