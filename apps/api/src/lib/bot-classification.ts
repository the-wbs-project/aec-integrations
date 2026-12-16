/**
 * Traffic classification for `page_views` (AECI-526 follow-up).
 *
 * The daily analytics digest must separate human visitors from crawlers/bots, but
 * the two clean signals are unavailable: the zone has no Bot Management, so there is no
 * bot score (`cf_bot_score` is always null — see `home-stats.ts`) and the ingest path never
 * captures an authenticated `user_id`. So we classify from what we DO have at
 * ingest: the raw User-Agent (which names the crawler) and the Cloudflare ASN (which
 * unmasks headless scrapers that spoof a browser UA from a datacenter).
 *
 * `classifyTraffic(ua, asn)` returns `{ isBot, botName }`, persisted onto each
 * `page_views` row (`is_bot` / `bot_name`). `botPurposeOf(botName)` is stored beside
 * them as `bot_purpose` (AECI-762). The digest reads `bot_name` for its
 * "Google crawls" row (AECI-2364) and excludes bots from the rest. The raw UA is discarded
 * after hashing, so this MUST run at ingest — historical rows can only be
 * re-classified by ASN alone (`classifyTraffic(null, asn)`, which is what the
 * `scripts/ops/backfill-page-view-bots.sql` one-time backfill mirrors).
 *
 * This is a maintained heuristic, not ground truth: a residential-proxy botnet can
 * read as human, and a real visitor on a corporate VPN / cloud egress can read as a
 * bot. It is decisive against the search / SEO / LLM crawlers that dominate
 * pre-launch traffic; the eventual human source of truth is the PostHog join
 * (AECI-239).
 */

export interface TrafficClass {
  /** True when the request looks automated (named crawler UA, generic bot UA, or datacenter ASN). */
  isBot: boolean;
  /** Human-readable source when `isBot` — a crawler name ("Googlebot") or a datacenter
   *  org ("Datacenter (AWS)"); null for humans. Used as the digest's crawler group key. */
  botName: string | null;
}

/** Named crawlers, matched against the User-Agent (first hit wins). Ordered by
 *  specificity so a UA carrying several tokens gets the most useful label.
 *
 *  One label, one purpose (AECI-762). A label that mixed an index crawler with an
 *  on-demand assistant fetch could not be split later, because the raw UA is not kept.
 *  So each operator's agents get their own label where they differ in purpose, and
 *  {@link botPurposeOf} maps every label to exactly one {@link BotPurpose}. The labels
 *  `OpenAI` and `Meta` are retired by that split: they stay on stored rows, and no new
 *  row gets them ({@link LEGACY_MERGED_LABELS}). */
const NAMED_BOTS: ReadonlyArray<readonly [RegExp, string]> = [
  // Before Googlebot (AECI-2061): Search Console's URL Inspection and the Rich Results Test
  // send this on demand. It is a live test, not a crawl, so the §5.24.4 crawl predicate
  // (`bot_name = 'Googlebot'`) must not count it.
  [/google-inspectiontool/i, 'Google-InspectionTool'],
  // `Google-Extended` is a robots.txt token, not a User-Agent Google sends.
  [/googlebot|storebot-google|google-extended|apis-google/i, 'Googlebot'],
  [/bingbot|bingpreview|adidxbot|msnbot/i, 'Bingbot'],
  [/applebot/i, 'Applebot'],
  // Before DuckDuckBot (AECI-762): DuckAssistBot's UA carries a duckduckgo.com address.
  [/duckassistbot/i, 'DuckAssistBot'],
  [/duckduckbot|duckduckgo/i, 'DuckDuckBot'],
  [/yandex(bot|images|webmaster)/i, 'YandexBot'],
  [/baiduspider/i, 'Baiduspider'],
  [/gptbot/i, 'GPTBot (OpenAI)'],
  // AECI-762: OAI-SearchBot and ChatGPT-User shared the label `OpenAI` before classifier
  // tc-2026.12.1. One builds a search index. The other fetches a page a person asked about.
  [/oai-searchbot/i, 'OAI-SearchBot (OpenAI)'],
  [/chatgpt-user/i, 'ChatGPT-User (OpenAI)'],
  // Before the crawler rule: one Claude-User form carries `claudebot@` as its contact address.
  [/claude-user/i, 'Claude-User (Anthropic)'],
  // AECI-762. Also above the crawler rule, in case its contact address carries `claudebot@`.
  [/claude-searchbot/i, 'Claude-SearchBot (Anthropic)'],
  // `claude-web` and `anthropic-ai` are Anthropic's retired agent names.
  [/claudebot|claude-web|anthropic-ai/i, 'ClaudeBot (Anthropic)'],
  // AECI-762: Perplexity-User shared the label `PerplexityBot` before tc-2026.12.1.
  [/perplexity-user/i, 'Perplexity-User'],
  [/perplexitybot/i, 'PerplexityBot'],
  // AECI-762. Its UA carries no "bot" token, so it read as human before.
  [/mistralai-user/i, 'MistralAI-User'],
  [/ccbot/i, 'CCBot (Common Crawl)'],
  [/amazonbot/i, 'Amazonbot'],
  [/bytespider|bytedance/i, 'Bytespider (ByteDance)'],
  // AECI-762: all three shared the label `Meta` before tc-2026.12.1. Meta-ExternalAgent
  // and FacebookBot collect pages for Meta's AI models. facebookexternalhit draws the
  // preview card when someone shares a link.
  [/meta-externalagent|facebookbot/i, 'Meta-ExternalAgent (Meta)'],
  [/facebookexternalhit/i, 'Facebook (link preview)'],
  [/ahrefsbot/i, 'AhrefsBot'],
  [/semrushbot/i, 'SemrushBot'],
  [/mj12bot/i, 'MJ12bot'],
  [/dotbot/i, 'DotBot'],
  [/petalbot/i, 'PetalBot'],
  [/dataforseobot/i, 'DataForSeoBot'],
  [/censysinspect|censys/i, 'Censys (scanner)'],
  [/uptimerobot|pingdom|statuscake|site24x7|newrelicpinger/i, 'Uptime monitor'],
];

/** Generic automation tokens for anything left that self-identifies as non-human.
 *  Intentionally excludes "preview" (matches "Safari Technology Preview") and bare
 *  "scan" (over-broad); "bot" is broad but browser UAs never contain it. */
const GENERIC_BOT_RE =
  /bot|crawl|spider|scraper|slurp|headless|phantom|python-requests|python-urllib|go-http-client|node-fetch|okhttp|libwww|httpclient|scanner|facebookexternalhit|curl\/|wget\//i;

/**
 * Cloudflare ASNs that are cloud / hosting / VPN / scanner networks — never consumer
 * eyeball ISPs. A browser-looking UA from one of these is a headless scraper, not a
 * visitor. The value is the label surfaced in the digest. Not exhaustive; extend as
 * new offenders appear, and keep `scripts/ops/backfill-page-view-bots.sql` in sync
 * (a spec asserts the two match exactly, so drift fails CI).
 *
 * Membership rule — the ASN's registered holder must be a hosting / cloud / CDN / VPN
 * / scanning business, so that NO residential subscriber can sit behind it. Verify a
 * candidate before adding it:
 *   curl -s "https://stat.ripe.net/data/as-overview/data.json?resource=AS<n>" | jq .data.holder
 * Deliberately EXCLUDED, with reasons, because each carries real humans:
 *   - AS714 Apple — Applebot self-names in its UA, and iCloud Private Relay egresses here.
 *   - AS22616 Zscaler and other corporate security proxies — that IS the office's browser.
 *   - AS208323 Applied Privacy / Tor exits — anonymity ≠ automation.
 *   - AS16591 Google Fiber, AS9808 China Mobile, AS58466 CHINANET IDC and every other
 *     mixed consumer/IDC network — a false positive deletes a human from the digest.
 *   - Tier-1 transit (AS3356 Lumen, AS6762 Sparkle, AS5511 Orange) — carries everyone.
 * The list below was assembled from the prod `page_views` ASN census on 2026-08-04
 * (every offender with recorded traffic) plus the major clouds/CDNs seen elsewhere.
 */
const DATACENTER_ASNS: ReadonlyMap<number, string> = new Map([
  // — Hyperscale clouds —
  [16509, 'Datacenter (AWS)'],
  [14618, 'Datacenter (AWS)'],
  [7224, 'Datacenter (AWS)'],
  [8987, 'Datacenter (AWS)'],
  [15169, 'Datacenter (Google)'],
  [19527, 'Datacenter (Google)'],
  [396982, 'Datacenter (Google Cloud)'],
  [139070, 'Datacenter (Google Cloud)'],
  [8075, 'Datacenter (Microsoft)'],
  [8068, 'Datacenter (Microsoft)'],
  [8069, 'Datacenter (Microsoft)'],
  [12076, 'Datacenter (Microsoft)'],
  [13335, 'Datacenter (Cloudflare)'],
  [31898, 'Datacenter (Oracle Cloud)'],
  [36351, 'Datacenter (IBM Cloud)'],
  [45102, 'Datacenter (Alibaba)'],
  [37963, 'Datacenter (Alibaba)'],
  [24429, 'Datacenter (Alibaba)'],
  [132203, 'Datacenter (Tencent)'],
  [45090, 'Datacenter (Tencent)'],
  [133478, 'Datacenter (Tencent)'],
  [55990, 'Datacenter (Huawei Cloud)'],
  [136907, 'Datacenter (Huawei Cloud)'],
  // — CDN / edge networks —
  [20940, 'Datacenter (Akamai)'],
  [63949, 'Datacenter (Akamai/Linode)'],
  [54113, 'Datacenter (Fastly)'],
  [60068, 'Datacenter (CDN77/DataCamp)'],
  [212238, 'Datacenter (CDN77/DataCamp)'],
  [202422, 'Datacenter (G-Core)'],
  // — Mainstream VPS / dedicated hosting —
  [16276, 'Datacenter (OVH)'],
  [24940, 'Datacenter (Hetzner)'],
  [213230, 'Datacenter (Hetzner)'],
  [212317, 'Datacenter (Hetzner)'],
  [14061, 'Datacenter (DigitalOcean)'],
  [20473, 'Datacenter (Vultr)'],
  [12876, 'Datacenter (Scaleway)'],
  [51167, 'Datacenter (Contabo)'],
  [197540, 'Datacenter (netcup)'],
  [214996, 'Datacenter (netcup)'],
  [8560, 'Datacenter (IONOS)'],
  [47583, 'Datacenter (Hostinger)'],
  [19318, 'Datacenter (InterServer)'],
  [22612, 'Datacenter (Namecheap)'],
  [26496, 'Datacenter (GoDaddy)'],
  [60781, 'Datacenter (Leaseweb)'],
  [16265, 'Datacenter (Leaseweb)'],
  [30633, 'Datacenter (Leaseweb)'],
  [395954, 'Datacenter (Leaseweb)'],
  [49981, 'Datacenter (WorldStream)'],
  [9009, 'Datacenter (M247)'],
  [62610, 'Datacenter (Zenlayer)'],
  [21859, 'Datacenter (Zenlayer)'],
  [36352, 'Datacenter (ColoCrossing)'],
  [47007, 'Datacenter (Colocation America)'],
  [46261, 'Datacenter (QuickPacket)'],
  [8100, 'Datacenter (QuadraNet)'],
  [18779, 'Datacenter (EGIHosting)'],
  [202425, 'Datacenter (IP Volume)'],
  [46475, 'Datacenter (Limestone Networks)'],
  [26548, 'Datacenter (PureVoltage)'],
  [42708, 'Datacenter (Glesys)'],
  [39351, 'Datacenter (31173 Services)'],
  [51747, 'Datacenter (Internet Vikings)'],
  [204770, 'Datacenter (Cherry Servers)'],
  [60404, 'Datacenter (Liteserver)'],
  [34343, 'Datacenter (Eweka)'],
  [14956, 'Datacenter (RouterHosting)'],
  [64286, 'Datacenter (LogicWeb)'],
  [203020, 'Datacenter (HostRoyale)'],
  [207990, 'Datacenter (HostRoyale)'],
  [200373, 'Datacenter (3xK Tech)'],
  [47890, 'Datacenter (Unmanaged Ltd)'],
  [51852, 'Datacenter (Private Layer)'],
  [51396, 'Datacenter (pfcloud)'],
  [210644, 'Datacenter (Aeza)'],
  [57523, 'Datacenter (Chang Way)'],
  // — Smaller VPS / proxy networks seen crawling prod —
  [142430, 'Datacenter (DIGI VPS)'],
  [150303, 'Datacenter (SoloRDP)'],
  [48090, 'Datacenter (DMZHost)'],
  [213790, 'Datacenter (Limited Network)'],
  [211590, 'Datacenter (Bucklog)'],
  [219502, 'Datacenter (Storm Industries)'],
  [213250, 'Datacenter (ITP-Solutions)'],
  [211693, 'Datacenter (NolimitCloud)'],
  [203919, 'Datacenter (LumaDock)'],
  [203363, 'Datacenter (Kuroit)'],
  [43180, 'Datacenter (Trunk Networks)'],
  [202412, 'Datacenter (Omegatech)'],
  [197769, 'Datacenter (VPS Dedicated)'],
  [62240, 'Datacenter (Clouvider)'],
  [62164, 'Datacenter (Heymman)'],
  [137409, 'Datacenter (GSL Networks)'],
  [135377, 'Datacenter (UCloud HK)'],
  [206804, 'Datacenter (EstNOC)'],
  [50245, 'Datacenter (Serverel)'],
  [22295, 'Datacenter (Advin Services)'],
  [197170, 'Datacenter (TechTies)'],
  [400529, 'Datacenter (Infraly)'],
  [399629, 'Datacenter (BL Networks)'],
  [205759, 'Datacenter (Ghosty Networks)'],
  [141039, 'Datacenter (PacketHub)'],
  [136787, 'Datacenter (PacketHub)'],
  [53514, 'Datacenter (UHQ Services)'],
  // — Internet-wide scanners / research crawlers —
  [398324, 'Censys (scanner)'],
  [398722, 'Censys (scanner)'],
  [213412, 'ONYPHE (scanner)'],
  [211298, 'Driftnet (scanner)'],
  // — Link-preview fetchers (a bot, but not a datacenter) —
  [40793, 'LinkedIn (link preview)'],
  [62041, 'Telegram (link preview)'],
]);

/** The label `classifyTraffic` writes for a UA that matched only {@link GENERIC_BOT_RE}. */
export const GENERIC_BOT_LABEL = 'Other bot';

/**
 * What a crawler fetches a page for (AECI-762, `VENDOR_PERFORMANCE_SPEC.md` §2.3 rule 2).
 * Stored as `page_views.bot_purpose` beside `bot_name`. NULL on a row that is not a bot.
 *
 * - `index`: builds a search index, AI search included (Googlebot, OAI-SearchBot).
 * - `training`: collects pages to train a model (GPTBot, ClaudeBot).
 * - `assistant_fetch`: fetches one page because a person asked an assistant about it
 *   (ChatGPT-User, Claude-User, Perplexity-User).
 * - `preview`: draws a link preview when someone shares the address.
 * - `other`: anything else, and every client whose purpose we cannot tell.
 */
export const BOT_PURPOSES = ['index', 'training', 'assistant_fetch', 'preview', 'other'] as const;
export type BotPurpose = (typeof BOT_PURPOSES)[number];

/**
 * `bot_name` label → purpose, for every label `classifyTraffic` writes. A label absent
 * here reads `other`: the datacenter labels other than the two link previewers. A spec
 * asserts every `NAMED_BOTS` label is listed.
 *
 * AhrefsBot and SemrushBot read `other` (Chris, 2026-12-15). They crawl for SEO-tool
 * customers, not for a search engine a buyer types into. A vendor must not see them
 * counted beside Googlebot as search indexing. This deliberately differs from the
 * traffic classifier, which still gives them `purpose_indexing` (`BOT_PURPOSE_BY_LABEL`
 * in `traffic-classifier.ts`). That map is a classifier rule input, and moving it
 * changes reason codes and needs a version bump. MJ12bot, DotBot and DataForSeoBot read
 * `other` too (Chris, 2026-12-16, ruling K), the same way and for the same reason.
 */
const PURPOSE_BY_LABEL: Readonly<Record<string, BotPurpose>> = {
  'Google-InspectionTool': 'other',
  Googlebot: 'index',
  Bingbot: 'index',
  Applebot: 'index',
  DuckAssistBot: 'assistant_fetch',
  DuckDuckBot: 'index',
  YandexBot: 'index',
  Baiduspider: 'index',
  'GPTBot (OpenAI)': 'training',
  'OAI-SearchBot (OpenAI)': 'index',
  'ChatGPT-User (OpenAI)': 'assistant_fetch',
  'Claude-User (Anthropic)': 'assistant_fetch',
  'Claude-SearchBot (Anthropic)': 'index',
  'ClaudeBot (Anthropic)': 'training',
  'Perplexity-User': 'assistant_fetch',
  PerplexityBot: 'index',
  'MistralAI-User': 'assistant_fetch',
  'CCBot (Common Crawl)': 'training',
  Amazonbot: 'other',
  'Bytespider (ByteDance)': 'training',
  'Meta-ExternalAgent (Meta)': 'training',
  'Facebook (link preview)': 'preview',
  AhrefsBot: 'other',
  SemrushBot: 'other',
  MJ12bot: 'other',
  DotBot: 'other',
  PetalBot: 'index',
  DataForSeoBot: 'other',
  'Censys (scanner)': 'other',
  'Uptime monitor': 'other',
  [GENERIC_BOT_LABEL]: 'other',
  'LinkedIn (link preview)': 'preview',
  'Telegram (link preview)': 'preview',
};

/**
 * Labels a `NAMED_BOTS` rule wrote before classifier tc-2026.12.1 and no rule writes now
 * (AECI-762). A stored row with one was still named by its own User-Agent, so the
 * traffic classifier keeps reading it as self-declared (`isNamedBotLabel`). Without
 * this, a backfill at the new version would demote every stored `OpenAI` and `Meta`
 * row from Identified to Unresolved.
 */
export const RETIRED_NAMED_BOT_LABELS: readonly string[] = ['OpenAI', 'Meta'];

/**
 * Labels whose stored rows mix purposes, so a stored row with one of them has no
 * knowable purpose. `classifyTraffic` no longer writes `OpenAI` or `Meta`. It still
 * writes the other four, but each covered an agent that has its own label now:
 *
 * - `OpenAI`: OAI-SearchBot and ChatGPT-User.
 * - `Meta`: Meta-ExternalAgent, FacebookBot and facebookexternalhit.
 * - `PerplexityBot`: Perplexity-User, before tc-2026.12.1.
 * - `ClaudeBot (Anthropic)`: Claude-User forms carrying `claudebot@`, before AECI-1626.
 * - `DuckDuckBot`: DuckAssistBot, before tc-2026.12.1.
 * - `Googlebot`: Google-InspectionTool, before AECI-2061.
 *
 * The backfill (`scripts/ops/2026-12-page-view-bot-purpose-backfill/`) leaves rows with
 * these labels NULL. Never give them a purpose from today's map.
 */
export const LEGACY_MERGED_LABELS: ReadonlySet<string> = new Set([
  'OpenAI',
  'Meta',
  'PerplexityBot',
  'ClaudeBot (Anthropic)',
  'DuckDuckBot',
  'Googlebot',
]);

/**
 * The labels of crawlers run by AI model and assistant operators, current and retired.
 * The `ai_crawler_rows_absent` data-quality check watches them. When all of them go
 * quiet for three days, the edge has most likely started blocking AI crawlers
 * (`VENDOR_PERFORMANCE_SPEC.md` §2.3 rule 4, `waf-rate-limits.md` §3b). `Meta` is left
 * out, because most of its stored rows are link previews.
 */
export const AI_CRAWLER_LABELS: readonly string[] = [
  'GPTBot (OpenAI)',
  'OAI-SearchBot (OpenAI)',
  'ChatGPT-User (OpenAI)',
  'OpenAI',
  'ClaudeBot (Anthropic)',
  'Claude-User (Anthropic)',
  'Claude-SearchBot (Anthropic)',
  'PerplexityBot',
  'Perplexity-User',
  'MistralAI-User',
  'DuckAssistBot',
  'CCBot (Common Crawl)',
  'Bytespider (ByteDance)',
  'Meta-ExternalAgent (Meta)',
];

/**
 * The purpose of a label `classifyTraffic` just wrote, stored as the same row's
 * `bot_purpose`. NULL when the row is not a bot. Call it at ingest, on a fresh label.
 * A label read back from a stored row may be in {@link LEGACY_MERGED_LABELS}, and then
 * this answer would be a guess.
 */
export function botPurposeOf(botName: string | null): BotPurpose | null {
  if (botName === null) return null;
  return PURPOSE_BY_LABEL[botName] ?? 'other';
}

/** The label → purpose pairs, for the backfill spec and the docs. */
export function botPurposeEntries(): ReadonlyArray<readonly [string, BotPurpose]> {
  return Object.entries(PURPOSE_BY_LABEL);
}

/**
 * The named-crawler rules as plain data: `[pattern source, flags, label]`, in match
 * order. Exposed for the versioned traffic classifier (AECI-872), which reads stored
 * `bot_name` labels and fingerprints the rules that produced them. The regexes stay
 * private so nothing outside this module can match against a UA with them.
 */
export function namedBotEntries(): ReadonlyArray<readonly [string, string, string]> {
  return NAMED_BOTS.map(([re, label]) => [re.source, re.flags, label] as const);
}

/** The generic-automation rule as plain data, for the same fingerprint (AECI-872). */
export function genericBotRule(): readonly [string, string, string] {
  return [GENERIC_BOT_RE.source, GENERIC_BOT_RE.flags, GENERIC_BOT_LABEL];
}

/** The `[asn, label]` pairs of `DATACENTER_ASNS`, in declaration order. Exposed so the
 *  spec can assert `scripts/ops/backfill-page-view-bots.sql` mirrors this table exactly
 *  (and so an ops script can regenerate that SQL) without exporting a mutable Map. */
export function datacenterAsnEntries(): ReadonlyArray<readonly [number, string]> {
  return [...DATACENTER_ASNS.entries()];
}

/** Classify one page-view capture as human or bot from its User-Agent + ASN. */
export function classifyTraffic(ua: string | null, asn: number | null): TrafficClass {
  if (ua) {
    for (const [re, name] of NAMED_BOTS) {
      if (re.test(ua)) return { isBot: true, botName: name };
    }
    if (GENERIC_BOT_RE.test(ua)) return { isBot: true, botName: GENERIC_BOT_LABEL };
  }
  if (asn !== null) {
    const label = DATACENTER_ASNS.get(asn);
    if (label) return { isBot: true, botName: label };
  }
  return { isBot: false, botName: null };
}
