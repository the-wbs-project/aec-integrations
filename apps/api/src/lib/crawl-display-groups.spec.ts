/**
 * AECI-940: the crawl display allow-list (`VENDOR_PERFORMANCE_SPEC.md` §1.1, 2026-12-15).
 *
 * The load-bearing test is the first one. The list keys on stored `bot_name` labels, so
 * a label renamed in `bot-classification.ts` would silently move every row of that
 * crawler into Other. Checking each listed label against the labels the classifier
 * writes today turns that rename into a failing build.
 */
import { describe, expect, it } from 'vitest';

import { CRAWL_DISPLAY_GROUPS } from '@aeci/shared/api/vendor-performance-rules';

import {
  botPurposeEntries,
  datacenterAsnEntries,
  GENERIC_BOT_LABEL,
  namedBotEntries,
  RETIRED_NAMED_BOT_LABELS,
} from './bot-classification';
import {
  CRAWL_DISPLAY_ALLOW_LIST,
  crawlDisplayGroupOf,
  crawlDisplayLabels,
} from './crawl-display-groups';

/** Every label `classifyTraffic` writes today. */
const CURRENT_LABELS = new Set<string>([
  ...namedBotEntries().map(([, , label]) => label),
  GENERIC_BOT_LABEL,
  ...datacenterAsnEntries().map(([, label]) => label),
]);

describe('CRAWL_DISPLAY_ALLOW_LIST', () => {
  it('names only labels bot-classification.ts writes today', () => {
    const unknown = Object.keys(CRAWL_DISPLAY_ALLOW_LIST).filter((l) => !CURRENT_LABELS.has(l));
    expect(unknown).toEqual([]);
  });

  it('names no retired merged label, so their stored rows count as Other (ruled 2026-12-16, ruling L)', () => {
    for (const label of RETIRED_NAMED_BOT_LABELS) {
      expect(Object.hasOwn(CRAWL_DISPLAY_ALLOW_LIST, label)).toBe(false);
      expect(crawlDisplayGroupOf(label)).toBe('other');
    }
  });

  it('maps every listed label to a named group, never to other', () => {
    const named = new Set(CRAWL_DISPLAY_GROUPS.filter((g) => g !== 'other'));
    for (const group of Object.values(CRAWL_DISPLAY_ALLOW_LIST)) {
      expect(named.has(group)).toBe(true);
    }
  });

  it('names Google and Bing, and only them, under search indexing (ruled 2026-12-15)', () => {
    expect(crawlDisplayLabels('search_indexing')).toEqual(['Googlebot', 'Bingbot']);
  });

  it('keeps the SEO tools and the link previewers in Other (ruled 2026-12-15)', () => {
    for (const label of [
      'AhrefsBot',
      'SemrushBot',
      // Ruled 2026-12-16 (ruling K).
      'MJ12bot',
      'DotBot',
      'DataForSeoBot',
      'Facebook (link preview)',
      'LinkedIn (link preview)',
      'Telegram (link preview)',
      'Applebot',
      'Google-InspectionTool',
    ]) {
      expect(CURRENT_LABELS.has(label)).toBe(true);
      expect(crawlDisplayGroupOf(label)).toBe('other');
    }
  });

  it('keys on the label, not on the stored purpose', () => {
    // Applebot stores `index` and still shows under Other.
    expect(botPurposeEntries()).toContainEqual(['Applebot', 'index']);
    expect(crawlDisplayGroupOf('Applebot')).toBe('other');
  });

  it('puts the AI lists in their ruled groups (ruled 2026-12-16, ruling J)', () => {
    expect(crawlDisplayLabels('ai_training')).toEqual(['GPTBot (OpenAI)', 'ClaudeBot (Anthropic)']);
    expect(crawlDisplayLabels('assistant_fetch')).toEqual([
      'ChatGPT-User (OpenAI)',
      'Claude-User (Anthropic)',
      'Perplexity-User',
    ]);
    expect(crawlDisplayLabels('ai_search_indexing')).toEqual([
      'OAI-SearchBot (OpenAI)',
      'Claude-SearchBot (Anthropic)',
      'PerplexityBot',
    ]);
  });
});

describe('crawlDisplayGroupOf', () => {
  it('reads a NULL label, an unknown label and a prototype key as other', () => {
    expect(crawlDisplayGroupOf(null)).toBe('other');
    expect(crawlDisplayGroupOf('Some new crawler')).toBe('other');
    expect(crawlDisplayGroupOf('constructor')).toBe('other');
    expect(crawlDisplayGroupOf('toString')).toBe('other');
  });

  it('matches labels exactly, case included', () => {
    expect(crawlDisplayGroupOf('Googlebot')).toBe('search_indexing');
    expect(crawlDisplayGroupOf('googlebot')).toBe('other');
  });
});

describe('crawlDisplayLabels', () => {
  it('lists no label for other', () => {
    expect(crawlDisplayLabels('other')).toEqual([]);
  });
});
