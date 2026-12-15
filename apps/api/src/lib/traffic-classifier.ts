/**
 * The versioned, evidence-preserving traffic classifier (AECI-872 /
 * `ADMIN_PANEL_SPEC.md` §13 D19).
 *
 * ─── What this is ───────────────────────────────────────────────────────────
 *
 * One pure function, {@link classifyPageView}, that places a stored `page_views`
 * row in one of four reporting classes and says why. It reads only what the row
 * already holds plus a few per-window facts the caller computes once
 * ({@link ClassifierContext}). It touches no binding, issues no query and reads no clock. That is what lets
 * the offline shadow runner (`scripts/traffic-classification-shadow.ts`) and the
 * later Phase 2 cron writer (AECI-1345) share it byte for byte.
 *
 * ─── What this is NOT ───────────────────────────────────────────────────────
 *
 * It is **report-only**. Nothing here writes `is_bot`, and no ASN joins
 * `DATACENTER_ASNS` on its evidence (D14, D19(h)). Phase 1 changes no reported
 * number: the shadow runner prints its classes beside the current verdict and
 * the cut-over is Chris's decision (`POST_LAUNCH_MONITORING.md` §3c).
 *
 * ─── Precedence, first match wins ───────────────────────────────────────────
 *
 *   1. identified_automation — the edge verified the bot, or the stored
 *      `bot_name` is a crawler the UA named. A claim, not an inference.
 *   2. suspected_automation — automation signals from at least
 *      {@link SUSPECTED_MIN_SIGNAL_FAMILIES} DIFFERENT families. Network ownership
 *      is one family however many network facts agree (D19(b)).
 *   3. browser_with_human_evidence — our app was observed executing, and no
 *      automation signal or stored bot verdict contradicts it. Never a row with
 *      `privacy_signal` (AECI-1386): that row keeps no UA hash or network, so
 *      nothing on it could be checked. Its human evidence reads as
 *      `no_corroboration`.
 *   4. unresolved — everything else, always with at least one reason code.
 *
 * Internal traffic is a FLAG beside the class, never a class (D19(b)). The class
 * is computed for internal rows too, so the operator slice can measure false
 * exclusions.
 *
 * ─── Versioning ─────────────────────────────────────────────────────────────
 *
 * {@link TRAFFIC_CLASSIFIER_VERSION} names the rules. {@link classifierFingerprint}
 * hashes every rule input. `traffic-classifier.spec.ts` pins both as literals, so
 * editing any input without bumping the version fails the spec. A version is
 * recorded on every classification, and days under two versions are flagged,
 * never blended (D19(c)).
 */

import { UNTRACKED_ROUTE_PREFIXES } from '@aeci/shared';
import { compareText } from '@aeci/shared/text-sort';

import { networkClassEntries, type AsnNetworkClass } from './asn-registry';
import {
  datacenterAsnEntries,
  GENERIC_BOT_LABEL,
  genericBotRule,
  namedBotEntries,
  RETIRED_NAMED_BOT_LABELS,
} from './bot-classification';
import { OPERATOR_PAIR_LOOKBACK_DAYS } from './page-view-predicates';
import {
  ASN_ROTATOR_MIN_UA_RATIO,
  ASN_ROTATOR_MIN_VIEWS,
  NON_BROWSER_VERDICTS,
  SWARM_MAX_CANDIDATES,
  SWARM_MIN_ASN_RATIO,
  SWARM_MIN_VIEWS,
  SWARM_PRIOR_LOOKBACK_DAYS,
  SWARM_PRIOR_MIN_FLAGGED_DAYS,
  SWARM_RECURRING_ASN_RATIO,
  SWARM_RECURRING_MIN_VIEWS,
} from './swarm-detection';

/**
 * The rules' name. Bump it on ANY change to a rule input, including a constant in
 * `swarm-detection.ts`, a `DATACENTER_ASNS` entry or a `NAMED_BOTS` pattern. The
 * spec's pin tells you when. Update `docs/BOT_TRAFFIC_CLASSIFICATION.md` in the same PR.
 */
export const TRAFFIC_CLASSIFIER_VERSION = 'tc-2026.12.1';

/** The four D19(b) reporting classes, in precedence order. Stable: stored later. */
export const TRAFFIC_CLASSES = [
  'identified_automation',
  'suspected_automation',
  'browser_with_human_evidence',
  'unresolved',
] as const;
export type TrafficClass = (typeof TRAFFIC_CLASSES)[number];

/**
 * Every reason code the classifier can emit. Short and STABLE: Phase 2 stores them
 * and they are compared across versions months later, so renaming one is a data
 * migration, not a refactor. Ordered by group; a row's codes come back in this
 * order so two runs compare as strings.
 */
export const REASON_CODES = [
  // identified_automation: how the bot is known.
  'verified_edge',
  'ua_self_declared',
  'ua_generic_token',
  // identified_automation: what it is for. Exactly one per identified row.
  'purpose_indexing',
  'purpose_ai_training',
  'purpose_assistant_retrieval',
  'purpose_preview',
  'purpose_monitoring',
  'purpose_unknown',
  // Automation signals. Each belongs to one family in SIGNAL_FAMILIES.
  'asn_datacenter',
  'asn_non_eyeball',
  'verdict_non_browser',
  'verdict_inconsistent',
  'swarm_member',
  'asn_rotator_member',
  'crawl_shape_member',
  'burst_member',
  // Human evidence.
  'app_executed',
  'spa_followup',
  'search_referred',
  'referred_external',
  // Why a row is unresolved.
  'no_corroboration',
  'conflicting_signals',
  'bot_label_unmapped',
  'single_signal_network',
  'single_signal_request_shape',
  'single_signal_swarm',
  'single_signal_rotator',
  'single_signal_crawl_shape',
  'single_signal_burst',
  // Evidence the row lacks. Attached to any class; drives evidenceComplete.
  'evidence_no_asn',
  'evidence_no_tls',
  'evidence_pre_provenance',
  // AECI-1386. A DNT/GPC counter row: the raw inputs were never stored. Replaces
  // `evidence_no_asn` and `evidence_no_tls`, which would misstate why they are gone.
  'evidence_privacy_signal',
] as const;
export type ReasonCode = (typeof REASON_CODES)[number];

/** A crawler's purpose, as the D19(b) table splits identified automation. */
export type CrawlerPurpose =
  | 'purpose_indexing'
  | 'purpose_ai_training'
  | 'purpose_assistant_retrieval'
  | 'purpose_preview'
  | 'purpose_monitoring'
  | 'purpose_unknown';

/**
 * Stored `bot_name` label → purpose. A label that merges purposes gets
 * `purpose_unknown`, never the likelier guess: `OpenAI` covers OAI-SearchBot and
 * ChatGPT-User, `PerplexityBot` covers Perplexity-User, `Meta` covers a training
 * agent and a link previewer. Any label missing here is `purpose_unknown`.
 *
 * AECI-762 (tc-2026.12.1) split those agents into their own labels at ingest, and
 * the new labels map below. The old labels keep `purpose_unknown`, because this map
 * reads every stored row and their history stays mixed (`LEGACY_MERGED_LABELS` in
 * `bot-classification.ts`). A new `PerplexityBot` or `ClaudeBot (Anthropic)` row is
 * no longer mixed, but this map cannot tell it from an old one. The precise purpose
 * of a new row is its stored `bot_purpose`, which this classifier does not read.
 *
 * AhrefsBot and SemrushBot stay `purpose_indexing` here, while their stored
 * `bot_purpose` is `other` (Chris, 2026-12-15, `botPurposeOf` in `bot-classification.ts`).
 * The difference is deliberate. This map is a rule input: moving them would change
 * reason codes and need a version bump. The vendor panel reads `bot_purpose`, not this.
 */
export const BOT_PURPOSE_BY_LABEL: Readonly<Record<string, CrawlerPurpose>> = {
  Googlebot: 'purpose_indexing',
  // AECI-2061. An on-demand test a site owner runs, not an index crawl.
  'Google-InspectionTool': 'purpose_monitoring',
  Bingbot: 'purpose_indexing',
  Applebot: 'purpose_indexing',
  DuckDuckBot: 'purpose_indexing',
  YandexBot: 'purpose_indexing',
  Baiduspider: 'purpose_indexing',
  PetalBot: 'purpose_indexing',
  AhrefsBot: 'purpose_indexing',
  SemrushBot: 'purpose_indexing',
  MJ12bot: 'purpose_indexing',
  DotBot: 'purpose_indexing',
  DataForSeoBot: 'purpose_indexing',
  'GPTBot (OpenAI)': 'purpose_ai_training',
  'Bytespider (ByteDance)': 'purpose_ai_training',
  'Claude-User (Anthropic)': 'purpose_assistant_retrieval',
  // AECI-762, tc-2026.12.1. Labels first written by this version, so no history mixes them.
  'OAI-SearchBot (OpenAI)': 'purpose_indexing',
  'ChatGPT-User (OpenAI)': 'purpose_assistant_retrieval',
  'Claude-SearchBot (Anthropic)': 'purpose_indexing',
  'Perplexity-User': 'purpose_assistant_retrieval',
  'MistralAI-User': 'purpose_assistant_retrieval',
  DuckAssistBot: 'purpose_assistant_retrieval',
  'CCBot (Common Crawl)': 'purpose_ai_training',
  'Meta-ExternalAgent (Meta)': 'purpose_ai_training',
  'Facebook (link preview)': 'purpose_preview',
  OpenAI: 'purpose_unknown',
  'ClaudeBot (Anthropic)': 'purpose_unknown',
  PerplexityBot: 'purpose_unknown',
  Amazonbot: 'purpose_unknown',
  Meta: 'purpose_unknown',
  'Censys (scanner)': 'purpose_unknown',
  'Uptime monitor': 'purpose_monitoring',
  [GENERIC_BOT_LABEL]: 'purpose_unknown',
};

/**
 * Cloudflare `verifiedBotCategory` → purpose, matched case-insensitively. Used
 * only when the edge verified the bot, and preferred over the label because it is
 * a check rather than a claim. `cf_verified_bot_category` had no reader before
 * this, so the shadow report lists the values it actually saw.
 */
export const BOT_PURPOSE_BY_CF_CATEGORY: Readonly<Record<string, CrawlerPurpose>> = {
  'search engine crawler': 'purpose_indexing',
  'search engine optimization': 'purpose_indexing',
  'ai search': 'purpose_indexing',
  'ai crawler': 'purpose_ai_training',
  'ai assistant': 'purpose_assistant_retrieval',
  'page preview': 'purpose_preview',
  'monitoring & analytics': 'purpose_monitoring',
};

/** `referrer_source` values that are search engines (`referrer-classification.ts`). */
export const SEARCH_REFERRER_SOURCES = [
  'Google',
  'Bing',
  'DuckDuckGo',
  'Yahoo',
  'Ecosia',
  'Brave Search',
  'Yandex',
  'Baidu',
] as const;

/**
 * How long after an arrival a `browser-spa` hop on the same
 * `(user_agent_hash, cf_asn)` pair still counts as that arrival's app executing.
 */
export const SPA_FOLLOWUP_WINDOW_MINUTES = 30;

/**
 * Days before the reported one that crawl shape counts. A separate constant from
 * `SWARM_PRIOR_LOOKBACK_DAYS` although the values match, because the two read
 * different populations and will be tuned apart.
 */
export const CRAWL_SHAPE_LOOKBACK_DAYS = 14;

/** Arrivals one `(user_agent_hash, cf_asn)` pair needs, on the day or across the window, to have a crawl shape. */
export const CRAWL_SHAPE_MIN_VIEWS = 15;

/** Distinct `concrete_path` values ÷ arrivals, on the same span, at or above which a pair reads as crawling. */
export const CRAWL_SHAPE_MIN_DISTINCT_PATH_RATIO = 0.8;

/** Views of one `(concrete_path, cf_asn, user_agent_hash)` in a sliding window that make a burst. */
export const BURST_MIN_VIEWS = 20;

/** The sliding burst window. Two views exactly this far apart are not in one window. */
export const BURST_WINDOW_SECONDS = 60;

/**
 * The grouping rules as data, so they are part of the fingerprint. As with
 * {@link CLASS_PRECEDENCE}, a change to {@link findCrawlShapeRows},
 * {@link findBurstRows} or `readCrawlShapeWindows` must also change this text, or
 * the pin cannot see it.
 */
export const BEHAVIOUR_RULES = {
  crawlShape:
    'arrival rows with non-null user_agent_hash, cf_asn and concrete_path, same pair, passes when the reported UTC day alone or the reported UTC day plus the lookback days meets both thresholds, a browser-verified browser-spa hop for the pair in the window or the SPA follow-up margin stops both tests, only arrivals on the reported day carry the signal',
  burst:
    'rows with non-null cf_asn and concrete_path, same concrete_path, cf_asn and user_agent_hash (a null hash groups with null hashes), inside one sliding window, reading back across the previous UTC midnight and never forward, only rows on the reported day carry the signal',
} as const;

/**
 * Automation signals grouped by what they observe. Suspected automation needs
 * signals from {@link SUSPECTED_MIN_SIGNAL_FAMILIES} families, so two network facts
 * about one ASN never add up to two signals (D19(b): network ownership alone never
 * settles identity).
 */
export const SIGNAL_FAMILIES = {
  network: ['asn_datacenter', 'asn_non_eyeball'],
  request_shape: ['verdict_non_browser', 'verdict_inconsistent'],
  swarm: ['swarm_member'],
  rotator: ['asn_rotator_member'],
  crawl_shape: ['crawl_shape_member'],
  burst: ['burst_member'],
} as const satisfies Record<string, readonly ReasonCode[]>;
type SignalFamily = keyof typeof SIGNAL_FAMILIES;

/** Distinct signal families needed for `suspected_automation`. */
export const SUSPECTED_MIN_SIGNAL_FAMILIES = 2;

const SINGLE_SIGNAL_CODE: Readonly<Record<SignalFamily, ReasonCode>> = {
  network: 'single_signal_network',
  request_shape: 'single_signal_request_shape',
  swarm: 'single_signal_swarm',
  rotator: 'single_signal_rotator',
  crawl_shape: 'single_signal_crawl_shape',
  burst: 'single_signal_burst',
};

/**
 * The precedence table as data, so it is part of the fingerprint. The fingerprint
 * hashes data, not code: a change to the branching in {@link classifyPageView}
 * must also change this text, or the pin cannot see it.
 */
export const CLASS_PRECEDENCE = [
  [
    'identified_automation',
    'verified_edge (cf_verified_bot = true, or any non-null cf_verified_bot_category) | ua_self_declared (not when the ASN rule could have written the label) | ua_generic_token',
  ],
  ['suspected_automation', `signal families >= ${SUSPECTED_MIN_SIGNAL_FAMILIES}`],
  [
    'browser_with_human_evidence',
    'app_executed and no automation signal or stored bot verdict, and privacy_signal is not true',
  ],
  ['unresolved', 'otherwise; always carries a code'],
] as const;

/**
 * The stored `page_views` columns the classifier reads. The raw UA is never
 * stored, so a crawler is known by its `bot_name` label.
 */
export interface ClassifierRow {
  id: number;
  createdAt: string;
  /** The real URL path. NULL on rows older than AECI-585. */
  concretePath: string | null;
  navigation: string | null;
  writerProvenance: string | null;
  clientVerdict: string | null;
  isBot: boolean | null;
  botName: string | null;
  cfAsn: number | null;
  cfVerifiedBot: boolean | null;
  cfVerifiedBotCategory: string | null;
  hasSecChUa: boolean | null;
  hasAcceptLanguage: boolean | null;
  secFetchDest: string | null;
  tlsVersion: string | null;
  referrerSource: string | null;
  isOperator: boolean | null;
  userAgentHash: string | null;
  /** AECI-1386. NULL on history, read as false. */
  privacySignal: boolean | null;
}

/**
 * Per-window facts the caller computes once and hands to every row. Each comes
 * from existing code, never a re-derivation: swarm and rotator membership from
 * `detectSwarms`, network class from `networkClassOf` over `asn_registry`,
 * internal ids from `NOT_INTERNAL`, follow-ups from {@link findSpaFollowups},
 * crawl shape from {@link findCrawlShapeRows}, bursts from {@link findBurstRows}.
 */
export interface ClassifierContext {
  /** `user_agent_hash` values `detectSwarms` flagged for this window. */
  swarmUaHashes: ReadonlySet<string>;
  /** `cf_asn` values `detectSwarms` flagged as user-agent rotators. */
  rotatorAsns: ReadonlySet<number>;
  /** `asn_registry` network class per ASN. Absent = unknown to the registry. */
  networkClassByAsn: ReadonlyMap<number, AsnNetworkClass>;
  /** Row ids `NOT_INTERNAL` excludes. `is_operator` is also read off the row. */
  internalRowIds: ReadonlySet<number>;
  /** Arrival ids whose pair had a browser-verified SPA hop soon after. */
  spaFollowupRowIds: ReadonlySet<number>;
  /** The reported day's arrival ids whose pair crawled the day or the window and whose app never ran. */
  crawlShapeRowIds: ReadonlySet<number>;
  /** The reported day's row ids inside a sliding-window burst on one path. */
  burstRowIds: ReadonlySet<number>;
}

export interface PageViewClassification {
  class: TrafficClass;
  /** In {@link REASON_CODES} order. Never empty: every class carries at least one code. */
  reasonCodes: ReasonCode[];
  /** Excluded by identity (`NOT_INTERNAL`). A flag beside the class, never a class. */
  internal: boolean;
  /** False when the row lacks an input the classifier needs. Never quiet (D19(g)). */
  evidenceComplete: boolean;
  version: string;
}

// AECI-762: retired labels stay named, so stored `OpenAI` and `Meta` rows stay self-declared.
const NAMED_BOT_LABELS: ReadonlySet<string> = new Set([
  ...namedBotEntries().map(([, , l]) => l),
  ...RETIRED_NAMED_BOT_LABELS,
]);
const DATACENTER_ASN_SET: ReadonlySet<number> = new Set(datacenterAsnEntries().map(([a]) => a));
const DATACENTER_LABEL_BY_ASN: ReadonlyMap<number, string> = new Map(datacenterAsnEntries());
const DATACENTER_LABELS: ReadonlySet<string> = new Set(DATACENTER_LABEL_BY_ASN.values());
const SEARCH_SOURCES: ReadonlySet<string> = new Set(SEARCH_REFERRER_SOURCES);
const REASON_ORDER: ReadonlyMap<ReasonCode, number> = new Map(REASON_CODES.map((c, i) => [c, i]));

/**
 * Whether the stored label could have come from the ASN rule rather than the UA.
 * `Censys (scanner)` is both a `NAMED_BOTS` label and a `DATACENTER_ASNS` label, so
 * on a Censys ASN the label alone cannot say the client declared itself. Such a
 * row is judged on its network signal instead, never as self-declared.
 *
 * A privacy-signal row (AECI-1386) stores no ASN, so the check cannot run. Any
 * label the ASN rule can write is then treated as possibly ASN-derived.
 */
function labelCouldBeFromAsn(row: ClassifierRow): boolean {
  if (row.cfAsn === null) {
    return row.privacySignal === true && row.botName !== null && DATACENTER_LABELS.has(row.botName);
  }
  return DATACENTER_LABEL_BY_ASN.get(row.cfAsn) === row.botName;
}

/** Whether a stored `bot_name` is one a `NAMED_BOTS` pattern writes. */
export function isNamedBotLabel(label: string | null): boolean {
  return label !== null && NAMED_BOT_LABELS.has(label);
}

function isArrival(row: ClassifierRow): boolean {
  return row.navigation === 'arrival' || row.writerProvenance === 'ssr-arrival';
}

/**
 * Whether Cloudflare verified this bot. Cloudflare sets `verifiedBotCategory` only
 * for verified bots, so a non-null category is verification on its own. Measured
 * 2026-10-14: the category was populated on 2,937 arrivals since 2026-10-01 while
 * `cf_verified_bot` was NULL on every row. It is always NULL: Bot Management is
 * absent (AECI-1300), nothing writes it since AECI-1348, and the category is the
 * signal. The `=== true` arm is kept so the rule inputs, and the version, stay put.
 */
export function isEdgeVerified(
  row: Pick<ClassifierRow, 'cfVerifiedBot' | 'cfVerifiedBotCategory'>,
): boolean {
  return row.cfVerifiedBot === true || Boolean(row.cfVerifiedBotCategory);
}

function purposeOf(row: ClassifierRow): CrawlerPurpose {
  if (isEdgeVerified(row) && row.cfVerifiedBotCategory) {
    const byCategory = BOT_PURPOSE_BY_CF_CATEGORY[row.cfVerifiedBotCategory.toLowerCase()];
    if (byCategory) return byCategory;
  }
  return (row.botName && BOT_PURPOSE_BY_LABEL[row.botName]) || 'purpose_unknown';
}

function evidenceGaps(row: ClassifierRow): ReasonCode[] {
  // A privacy row lacks the ASN and TLS facts by design, not by a capture gap.
  if (row.privacySignal === true) return ['evidence_privacy_signal'];
  const gaps: ReasonCode[] = [];
  if (isArrival(row) && row.cfAsn === null) gaps.push('evidence_no_asn');
  if (isArrival(row) && !row.tlsVersion) gaps.push('evidence_no_tls');
  if (row.writerProvenance === null) gaps.push('evidence_pre_provenance');
  return gaps;
}

function automationSignals(row: ClassifierRow, ctx: ClassifierContext): ReasonCode[] {
  const out: ReasonCode[] = [];
  if (row.cfAsn !== null && DATACENTER_ASN_SET.has(row.cfAsn)) out.push('asn_datacenter');
  if (row.cfAsn !== null && ctx.networkClassByAsn.get(row.cfAsn) === 'non_eyeball') {
    out.push('asn_non_eyeball');
  }
  if (row.clientVerdict === 'non-browser') out.push('verdict_non_browser');
  if (row.clientVerdict === 'inconsistent') out.push('verdict_inconsistent');
  if (row.userAgentHash !== null && ctx.swarmUaHashes.has(row.userAgentHash)) {
    out.push('swarm_member');
  }
  if (row.cfAsn !== null && ctx.rotatorAsns.has(row.cfAsn)) out.push('asn_rotator_member');
  if (ctx.crawlShapeRowIds.has(row.id)) out.push('crawl_shape_member');
  if (ctx.burstRowIds.has(row.id)) out.push('burst_member');
  return out;
}

function familiesOf(signals: readonly ReasonCode[]): SignalFamily[] {
  return (Object.keys(SIGNAL_FAMILIES) as SignalFamily[]).filter((family) =>
    (SIGNAL_FAMILIES[family] as readonly ReasonCode[]).some((code) => signals.includes(code)),
  );
}

function humanEvidence(row: ClassifierRow, ctx: ClassifierContext): ReasonCode[] {
  const executedHere = row.writerProvenance === 'browser-spa' && row.clientVerdict === 'browser';
  const followedUp = isArrival(row) && ctx.spaFollowupRowIds.has(row.id);
  if (!executedHere && !followedUp) return [];
  const out: ReasonCode[] = ['app_executed'];
  if (followedUp) out.push('spa_followup');
  return out;
}

export function referralCodes(row: Pick<ClassifierRow, 'referrerSource'>): ReasonCode[] {
  const source = row.referrerSource;
  if (!source || source === 'Direct') return [];
  return [SEARCH_SOURCES.has(source) ? 'search_referred' : 'referred_external'];
}

function finish(
  cls: TrafficClass,
  codes: ReasonCode[],
  row: ClassifierRow,
  ctx: ClassifierContext,
  gaps: readonly ReasonCode[],
): PageViewClassification {
  const unique = [...new Set([...codes, ...gaps])];
  unique.sort((a, b) => (REASON_ORDER.get(a) ?? 0) - (REASON_ORDER.get(b) ?? 0));
  return {
    class: cls,
    reasonCodes: unique,
    internal: row.isOperator === true || ctx.internalRowIds.has(row.id),
    evidenceComplete: gaps.length === 0,
    version: TRAFFIC_CLASSIFIER_VERSION,
  };
}

/** Classify one stored page view. Pure; see the module header for precedence. */
export function classifyPageView(
  row: ClassifierRow,
  ctx: ClassifierContext,
): PageViewClassification {
  const gaps = evidenceGaps(row);

  // 1. Identified: the edge checked it, or the UA said so at ingest.
  const identity: ReasonCode[] = [];
  if (isEdgeVerified(row)) identity.push('verified_edge');
  if (row.isBot === true && isNamedBotLabel(row.botName) && !labelCouldBeFromAsn(row)) {
    identity.push('ua_self_declared');
  }
  if (row.isBot === true && row.botName === GENERIC_BOT_LABEL) identity.push('ua_generic_token');
  if (identity.length > 0) {
    return finish('identified_automation', [...identity, purposeOf(row)], row, ctx, gaps);
  }

  const signals = automationSignals(row, ctx);
  const families = familiesOf(signals);

  // 2. Suspected: independent families agree.
  if (families.length >= SUSPECTED_MIN_SIGNAL_FAMILIES) {
    return finish('suspected_automation', signals, row, ctx, gaps);
  }

  // A stored `is_bot` the current rules cannot reproduce: an older label, or a
  // datacenter label whose ASN the row no longer carries. Evidence against a
  // human verdict, but not a signal family of its own.
  const unmappedBot = row.isBot === true && !signals.includes('asn_datacenter');
  const human = humanEvidence(row, ctx);
  const referral = referralCodes(row);
  // AECI-1386. A privacy row's evidence cannot be corroborated, so it never earns
  // the class. Nothing CONTRADICTS that evidence either, so it is not a conflict:
  // with no signal it falls through to `no_corroboration` below.
  const privacy = row.privacySignal === true;

  // 3. Browser with human evidence: the app ran and nothing contradicts it.
  if (human.length > 0 && signals.length === 0 && !unmappedBot && !privacy) {
    return finish('browser_with_human_evidence', [...human, ...referral], row, ctx, gaps);
  }

  // 4. Unresolved, always with a reason.
  const why: ReasonCode[] = [...signals, ...human, ...referral];
  if (unmappedBot) why.push('bot_label_unmapped');
  if (human.length > 0 && (signals.length > 0 || unmappedBot)) {
    why.push('conflicting_signals');
  } else if (families.length === 1) {
    why.push(SINGLE_SIGNAL_CODE[families[0] as SignalFamily]);
  } else if (!unmappedBot) {
    why.push('no_corroboration');
  }
  return finish('unresolved', why, row, ctx, gaps);
}

/** The fields {@link findSpaFollowups} needs from a row. */
export type FollowupRow = Pick<
  ClassifierRow,
  | 'id'
  | 'createdAt'
  | 'navigation'
  | 'writerProvenance'
  | 'clientVerdict'
  | 'cfAsn'
  | 'userAgentHash'
>;

/**
 * Arrival ids whose `(user_agent_hash, cf_asn)` pair produced a browser-verified
 * `browser-spa` hop within {@link SPA_FOLLOWUP_WINDOW_MINUTES} after the arrival.
 * Rows with a NULL hash or ASN never pair: an unknown is not a match.
 *
 * `rows` must reach {@link SPA_FOLLOWUP_WINDOW_MINUTES} past the last arrival, or a
 * late follow-up is missed. The shadow runner pulls that margin.
 */
export function findSpaFollowups(
  rows: readonly FollowupRow[],
  windowMinutes: number = SPA_FOLLOWUP_WINDOW_MINUTES,
): Set<number> {
  const key = (r: FollowupRow) => `${r.userAgentHash}|${r.cfAsn}`;
  const hops = new Map<string, number[]>();
  for (const r of rows) {
    if (r.userAgentHash === null || r.cfAsn === null) continue;
    if (r.writerProvenance !== 'browser-spa' || r.clientVerdict !== 'browser') continue;
    const list = hops.get(key(r)) ?? [];
    list.push(Date.parse(r.createdAt));
    hops.set(key(r), list);
  }
  const windowMs = windowMinutes * 60_000;
  const out = new Set<number>();
  for (const r of rows) {
    if (r.userAgentHash === null || r.cfAsn === null) continue;
    if (r.navigation !== 'arrival' && r.writerProvenance !== 'ssr-arrival') continue;
    const at = Date.parse(r.createdAt);
    if ((hops.get(key(r)) ?? []).some((t) => t >= at && t <= at + windowMs)) out.add(r.id);
  }
  return out;
}

/** The fields {@link findCrawlShapeRows} needs from a row. */
export type CrawlShapeRow = Pick<
  ClassifierRow,
  'id' | 'concretePath' | 'navigation' | 'writerProvenance' | 'cfAsn' | 'userAgentHash'
>;

/** One pair's counts over the crawl-shape window, from `readCrawlShapeWindows`. */
export interface CrawlShapeWindow {
  userAgentHash: string;
  cfAsn: number;
  /** Arrivals with a `concrete_path`, up to the end of the reported day. */
  arrivals: number;
  /** True distinct `concrete_path` values across the window, not a sum of days. */
  distinctPaths: number;
  /** Days of the window with at least one such arrival. */
  activeDays: number;
  /** The arrivals that fall on the reported UTC day. */
  dayArrivals: number;
  /** True distinct `concrete_path` values on the reported UTC day. */
  dayDistinctPaths: number;
  /** Browser-verified `browser-spa` hops anywhere in the window or the margin. */
  verifiedHops: number;
}

function meetsCrawlThresholds(arrivals: number, distinctPaths: number): boolean {
  return (
    arrivals >= CRAWL_SHAPE_MIN_VIEWS &&
    distinctPaths / arrivals >= CRAWL_SHAPE_MIN_DISTINCT_PATH_RATIO
  );
}

/** Which span's counts meet the thresholds, before the hop veto. */
export function crawlShapeTests(w: CrawlShapeWindow): { day: boolean; trailing: boolean } {
  return {
    day: meetsCrawlThresholds(w.dayArrivals, w.dayDistinctPaths),
    trailing: meetsCrawlThresholds(w.arrivals, w.distinctPaths),
  };
}

/**
 * Whether a pair has a crawl shape: either span meets the thresholds and the app
 * never ran. Both tests are needed. A crawler revisiting a finite catalog lowers the
 * window's ratio with every pass, while a slow one never fills a single day.
 */
export function isCrawlShape(w: CrawlShapeWindow): boolean {
  const { day, trailing } = crawlShapeTests(w);
  return w.verifiedHops === 0 && (day || trailing);
}

/**
 * The reported day's arrival ids on every pair with a crawl shape: many different
 * pages on the day or across the window while our app never ran. Alone this stays
 * Unresolved, so a shared home or office network cannot reach Suspected on it
 * (D19(b)).
 *
 * `rows` is the reported day. A day is judged only on what came at or before it, so
 * a client's earlier quiet days are never re-judged. A NULL hash, ASN or path never
 * groups: an unknown is not a match. That also keeps every privacy-signal row out,
 * because those rows store no hash or ASN (AECI-1386).
 */
export function findCrawlShapeRows(
  rows: readonly CrawlShapeRow[],
  windows: readonly CrawlShapeWindow[],
): Set<number> {
  const key = (hash: string, asn: number) => `${hash}|${asn}`;
  const flagged = new Set(windows.filter(isCrawlShape).map((w) => key(w.userAgentHash, w.cfAsn)));
  const out = new Set<number>();
  for (const r of rows) {
    if (r.userAgentHash === null || r.cfAsn === null || r.concretePath === null) continue;
    if (r.navigation !== 'arrival' && r.writerProvenance !== 'ssr-arrival') continue;
    if (flagged.has(key(r.userAgentHash, r.cfAsn))) out.add(r.id);
  }
  return out;
}

/** The fields {@link findBurstRows} needs from a row. */
export type BurstRow = Pick<
  ClassifierRow,
  'id' | 'createdAt' | 'concretePath' | 'cfAsn' | 'userAgentHash'
>;

/**
 * Ids of the reported day's rows inside a burst: {@link BURST_MIN_VIEWS} views of
 * one path by one client inside a sliding {@link BURST_WINDOW_SECONDS}. Only the
 * rows inside such a window carry the signal, not the client's whole day.
 *
 * `priorTail` is the last window before the day began, so a burst across midnight
 * is seen. Its rows count and never get an id back. The day after is never read: a
 * day's rows that reach the floor only with the next day's views stay unflagged.
 *
 * A NULL hash groups with other NULL hashes, because a blank user agent is the
 * shape this exists to catch. A NULL ASN never groups. A privacy-signal row has no
 * ASN and its `created_at` is cut to the hour (AECI-1386), so without that guard
 * every DNT/GPC visit to a page in one hour would read as one burst.
 *
 * Ingest dedupe uses this same tuple, so a hashed non-bot row cannot reach the
 * floor. In practice a burst is a bot row or a blank user agent.
 */
export function findBurstRows(
  rows: readonly BurstRow[],
  priorTail: readonly BurstRow[] = [],
): Set<number> {
  const groups = new Map<string, { at: number; id: number | null }[]>();
  const add = (r: BurstRow, id: number | null) => {
    if (r.cfAsn === null || r.concretePath === null) return;
    // JSON, because a path may hold any separator a joined key would use.
    const key = JSON.stringify([r.concretePath, r.cfAsn, r.userAgentHash]);
    const list = groups.get(key) ?? [];
    list.push({ at: Date.parse(r.createdAt), id });
    groups.set(key, list);
  };
  for (const r of priorTail) add(r, null);
  for (const r of rows) add(r, r.id);

  const windowMs = BURST_WINDOW_SECONDS * 1000;
  const out = new Set<number>();
  for (const list of groups.values()) {
    if (list.length < BURST_MIN_VIEWS) continue;
    list.sort((a, b) => a.at - b.at);
    let start = 0;
    let marked = 0;
    for (let end = 0; end < list.length; end += 1) {
      while ((list[end]?.at ?? 0) - (list[start]?.at ?? 0) >= windowMs) start += 1;
      if (end - start + 1 < BURST_MIN_VIEWS) continue;
      for (let i = Math.max(start, marked); i <= end; i += 1) {
        const id = list[i]?.id;
        if (id !== null && id !== undefined) out.add(id);
      }
      marked = end + 1;
    }
  }
  return out;
}

/** JSON with object keys sorted, so the same inputs always hash the same. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort(
      (a, b) => compareText(a, b) || (a < b ? -1 : a > b ? 1 : 0),
    );
    const body = keys.map(
      (k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`,
    );
    return `{${body.join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * Every rule input, as plain data. Printed in the shadow report header and hashed
 * by {@link classifierFingerprint}. Adding a rule input means adding it here.
 */
export function classifierRuleInputs() {
  return {
    classes: TRAFFIC_CLASSES,
    reasonCodes: REASON_CODES,
    precedence: CLASS_PRECEDENCE,
    signalFamilies: SIGNAL_FAMILIES,
    suspectedMinSignalFamilies: SUSPECTED_MIN_SIGNAL_FAMILIES,
    namedBots: namedBotEntries(),
    retiredNamedBots: RETIRED_NAMED_BOT_LABELS,
    genericBot: genericBotRule(),
    datacenterAsns: [...datacenterAsnEntries()].sort((a, b) => a[0] - b[0]),
    networkClassByInfoType: networkClassEntries(),
    nonBrowserVerdicts: NON_BROWSER_VERDICTS,
    swarm: {
      SWARM_MIN_VIEWS,
      SWARM_MIN_ASN_RATIO,
      SWARM_PRIOR_LOOKBACK_DAYS,
      SWARM_PRIOR_MIN_FLAGGED_DAYS,
      SWARM_RECURRING_ASN_RATIO,
      SWARM_RECURRING_MIN_VIEWS,
      ASN_ROTATOR_MIN_VIEWS,
      ASN_ROTATOR_MIN_UA_RATIO,
      SWARM_MAX_CANDIDATES,
    },
    internal: {
      untrackedRoutePrefixes: UNTRACKED_ROUTE_PREFIXES,
      operatorPairLookbackDays: OPERATOR_PAIR_LOOKBACK_DAYS,
    },
    purposeByLabel: BOT_PURPOSE_BY_LABEL,
    purposeByCfCategory: BOT_PURPOSE_BY_CF_CATEGORY,
    searchReferrerSources: SEARCH_REFERRER_SOURCES,
    spaFollowupWindowMinutes: SPA_FOLLOWUP_WINDOW_MINUTES,
    behaviour: {
      rules: BEHAVIOUR_RULES,
      CRAWL_SHAPE_LOOKBACK_DAYS,
      CRAWL_SHAPE_MIN_VIEWS,
      CRAWL_SHAPE_MIN_DISTINCT_PATH_RATIO,
      BURST_MIN_VIEWS,
      BURST_WINDOW_SECONDS,
    },
  };
}

/** SHA-256 (hex) over the canonical JSON of {@link classifierRuleInputs}. */
export async function classifierFingerprint(): Promise<string> {
  const bytes = new TextEncoder().encode(canonicalJson(classifierRuleInputs()));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
