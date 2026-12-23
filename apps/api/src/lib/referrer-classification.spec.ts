/**
 * Unit tests for `classifyReferrer` (AECI-526 follow-up) — the traffic-source label
 * derived from each page view's `Referer` header.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { pageViews } from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  AI_REFERRER_HOSTS,
  aiAssistantOfHost,
  attributedReferrerSource,
  classifyReferrer,
} from './referrer-classification';

const SELF = ['aecintegrations.com', 'thewbsproject.workers.dev'];

describe('classifyReferrer', () => {
  it('names common social + search referrers by host', () => {
    expect(classifyReferrer('https://www.linkedin.com/feed/', SELF)).toEqual({
      source: 'LinkedIn',
      host: 'www.linkedin.com',
    });
    expect(classifyReferrer('https://lnkd.in/abc', SELF)).toEqual({
      source: 'LinkedIn',
      host: 'lnkd.in',
    });
    expect(classifyReferrer('https://t.co/xyz', SELF)).toEqual({
      source: 'Twitter/X',
      host: 't.co',
    });
    expect(classifyReferrer('https://x.com/someone/status/1', SELF)).toEqual({
      source: 'Twitter/X',
      host: 'x.com',
    });
    expect(classifyReferrer('https://www.google.com/search?q=aec', SELF).source).toBe('Google');
    expect(classifyReferrer('https://news.google.com/', SELF).source).toBe('Google');
    expect(classifyReferrer('https://www.bing.com/search?q=x', SELF).source).toBe('Bing');
    expect(classifyReferrer('https://duckduckgo.com/', SELF).source).toBe('DuckDuckGo');
    expect(classifyReferrer('https://www.reddit.com/r/aec', SELF).source).toBe('Reddit');
  });

  it('treats no / malformed referrer as Direct', () => {
    expect(classifyReferrer(null, SELF)).toEqual({ source: 'Direct', host: null });
    expect(classifyReferrer('', SELF)).toEqual({ source: 'Direct', host: null });
    expect(classifyReferrer('not a url', SELF)).toEqual({ source: 'Direct', host: null });
  });

  it('treats same-origin / self hosts as Direct (in-app navigation)', () => {
    expect(classifyReferrer('https://www.aecintegrations.com/products', SELF)).toEqual({
      source: 'Direct',
      host: null,
    });
    expect(classifyReferrer('https://aecintegrations.com/', SELF)).toEqual({
      source: 'Direct',
      host: null,
    });
    expect(classifyReferrer('https://aeci-web.thewbsproject.workers.dev/', SELF)).toEqual({
      source: 'Direct',
      host: null,
    });
  });

  it('labels an unknown external host as Other, keeping the host', () => {
    expect(classifyReferrer('https://some-blog.example.com/post', SELF)).toEqual({
      source: 'Other',
      host: 'some-blog.example.com',
    });
  });
});

describe('AI assistant referrers (AECI-2544)', () => {
  const MATCHES: readonly (readonly [string, string])[] = [
    ['chatgpt.com', 'ChatGPT'],
    ['www.chatgpt.com', 'ChatGPT'],
    ['chat.openai.com', 'ChatGPT'],
    ['perplexity.ai', 'Perplexity'],
    ['www.perplexity.ai', 'Perplexity'],
    ['gemini.google.com', 'Gemini'],
    ['claude.ai', 'Claude'],
    ['copilot.microsoft.com', 'Copilot'],
    ['www.copilot.com', 'Copilot'],
    ['copilot.cloud.microsoft', 'Copilot'],
  ];
  const MISSES = [
    'chatgpt.com.evil.example',
    'notchatgpt.com',
    'chatgpt.com-login.example',
    'chatgpt.co',
    'www.www.chatgpt.com',
    'docs.perplexity.ai',
    'openai.com',
    'anthropic.com',
    'google.com',
    'www.google.com',
    'gemini.google.com.evil.example',
    'www.bing.com',
    'microsoft.com',
    'constructor',
    '',
  ];

  it.each(MATCHES)('%s is %s', (host, assistant) => {
    expect(aiAssistantOfHost(host)).toBe(assistant);
  });

  it.each(MISSES)('%s is not an assistant', (host) => {
    expect(aiAssistantOfHost(host)).toBeNull();
  });

  it('ignores case, and a missing host is not an assistant', () => {
    expect(aiAssistantOfHost('ChatGPT.com')).toBe('ChatGPT');
    expect(aiAssistantOfHost(null)).toBeNull();
  });

  it('lists each host once, lower-cased, without www, with a source', () => {
    const hosts = AI_REFERRER_HOSTS.map((h) => h.host);
    expect(new Set(hosts).size).toBe(hosts.length);
    for (const h of AI_REFERRER_HOSTS) {
      expect(h.host).toMatch(/^(?!www\.)[a-z.]+$/);
      expect(h.source).toMatch(/^https:\/\//);
      expect(MATCHES.some(([m]) => m === h.host || m === `www.${h.host}`)).toBe(true);
    }
  });

  it('leaves what ingest stores alone, so the classification is read-time only', () => {
    expect(classifyReferrer('https://ChatGPT.com/c/abc?x=1', SELF)).toEqual({
      source: 'Other',
      host: 'chatgpt.com',
    });
    expect(classifyReferrer('https://gemini.google.com/app', SELF)).toEqual({
      source: 'Google',
      host: 'gemini.google.com',
    });
  });

  describe('in SQL', () => {
    let t: TestDb;
    beforeEach(async () => {
      t = await makeTestDb();
    });
    afterEach(() => t.dispose());

    it('gives the same answer as aiAssistantOfHost for every host', async () => {
      const hosts = [...MATCHES.map(([h]) => h), ...MISSES];
      await t.db
        .insert(pageViews)
        .values(hosts.map((referrer) => ({ path: '/', referrer, referrerSource: 'Stored' })));
      const rows = await t.db
        .select({ host: pageViews.referrer, source: attributedReferrerSource })
        .from(pageViews);
      expect(rows).toHaveLength(hosts.length);
      for (const r of rows) {
        expect([r.host, r.source]).toEqual([
          r.host,
          aiAssistantOfHost(r.host) ? 'AI assistants' : 'Stored',
        ]);
      }
    });

    // A privacy-signal row, and an arrival whose browser sent no referrer. Neither can be
    // recovered: `page_views` stores no `utm_source` (`ref_source` holds the waitlist tag).
    it('keeps the stored source when no host was stored, a campaign label included', async () => {
      await t.db.insert(pageViews).values([
        { path: '/', referrer: null, referrerSource: 'Other', privacySignal: true },
        { path: '/', referrer: null, referrerSource: 'Direct', refSource: 'waitlist' },
        { path: '/', referrer: null, referrerSource: null },
      ]);
      const rows = await t.db.select({ source: attributedReferrerSource }).from(pageViews);
      expect(rows.map((r) => r.source)).toEqual(['Other', 'Direct', null]);
    });
  });
});
