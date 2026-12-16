import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import {
  findLeaks,
  isCheckedValue,
  isPostHogHost,
  outsideOriginPattern,
  postHogAnswer,
  postHogEvents,
  postHogRequestText,
} from './outside-hosts';

// AECI-1996 / AECI-2092: the decisions the shared e2e fixture makes on every request.
describe('outsideOriginPattern', () => {
  const local = outsideOriginPattern('http://localhost:8790');

  it('passes the stack under test and every loopback host', () => {
    for (const url of [
      'http://localhost:8790/products',
      'http://localhost:8789/api/health',
      'http://127.0.0.1:8790/',
      'http://[::1]:8790/x',
      'http://localhost',
      'http://localhost?x=1',
    ]) {
      expect(local.test(url), url).toBe(false);
    }
  });

  it('matches every other http(s) origin', () => {
    for (const url of [
      'https://us.i.posthog.com/flags/?v=2',
      'https://abc.algolia.net/1/indexes/*/queries',
      'https://challenges.cloudflare.com/turnstile/v0/api.js',
      'https://ktuhnlypztujpsseujzx.supabase.co/auth/v1/user',
      'http://localhost.example.com/',
      'https://www.aecintegrations.com/',
    ]) {
      expect(local.test(url), url).toBe(true);
    }
  });

  it('passes a deployed base URL host as the stack', () => {
    const staging = outsideOriginPattern('https://staging.aecintegrations.com');
    expect(staging.test('https://staging.aecintegrations.com/products')).toBe(false);
    expect(staging.test('https://www.aecintegrations.com/products')).toBe(true);
  });

  it('leaves non-http schemes alone', () => {
    expect(local.test('data:image/png;base64,AAAA')).toBe(false);
    expect(local.test('blob:http://localhost:8790/abc')).toBe(false);
  });
});

describe('isPostHogHost', () => {
  it('matches posthog.com and its subdomains only', () => {
    expect(isPostHogHost('us.i.posthog.com')).toBe(true);
    expect(isPostHogHost('us-assets.i.posthog.com')).toBe(true);
    expect(isPostHogHost('posthog.com')).toBe(true);
    expect(isPostHogHost('notposthog.com')).toBe(false);
    expect(isPostHogHost('posthog.com.example.net')).toBe(false);
  });
});

describe('postHogAnswer', () => {
  it('answers flags with no flags, config with an empty object and a script with nothing', () => {
    const flags = postHogAnswer(new URL('https://us.i.posthog.com/flags/?v=2&config=true'));
    expect(JSON.parse(flags.body)).toEqual({
      featureFlags: {},
      featureFlagPayloads: {},
      errorsWhileComputingFlags: false,
    });
    expect(postHogAnswer(new URL('https://us.i.posthog.com/array/phc_x/config')).body).toBe('{}');
    expect(postHogAnswer(new URL('https://us-assets.i.posthog.com/array/phc_x/config.js'))).toEqual(
      { contentType: 'application/javascript', body: '' },
    );
    expect(JSON.parse(postHogAnswer(new URL('https://us.i.posthog.com/e/')).body)).toEqual({
      status: 1,
    });
  });
});

describe('postHogAnswer with a project config (AECI-2550)', () => {
  it("answers the project config with the spec's setting, and nothing else changes", () => {
    const config = { heatmaps: true, captureDeadClicks: true };
    const url = new URL('https://us-assets.i.posthog.com/array/phc_x/config');
    expect(JSON.parse(postHogAnswer(url, config).body)).toEqual(config);
    expect(JSON.parse(postHogAnswer(new URL('https://us.i.posthog.com/e/'), config).body)).toEqual({
      status: 1,
    });
  });
});

describe('postHogRequestText', () => {
  it('decodes the URL, a gzip body and a base64 data field', () => {
    const typed = 'Jane Example';
    const url = `https://us.i.posthog.com/e/?q=${encodeURIComponent(typed)}`;
    expect(postHogRequestText(url, null)).toContain(typed);
    expect(postHogRequestText('https://us.i.posthog.com/e/', gzipSync(typed))).toContain(typed);
    const data = `data=${encodeURIComponent(Buffer.from(typed).toString('base64'))}`;
    expect(postHogRequestText('https://us.i.posthog.com/e/', Buffer.from(data))).toContain(typed);
  });
});

describe('isCheckedValue', () => {
  it('skips short values and short digit runs, which turn up by chance', () => {
    expect(isCheckedValue('abc')).toBe(false);
    expect(isCheckedValue('  ab ')).toBe(false);
    expect(isCheckedValue('2026')).toBe(false);
    expect(isCheckedValue('1234567')).toBe(false);
    expect(isCheckedValue('Jane')).toBe(true);
    expect(isCheckedValue('jane@procore.com')).toBe(true);
    expect(isCheckedValue('555 123 4567')).toBe(true);
  });
});

describe('findLeaks', () => {
  const requests = [
    {
      line: 'POST https://us.i.posthog.com/flags/',
      text: '{"distinct_id":"abc","q":"Jane Example"}',
    },
  ];

  it('reports a typed value found in a PostHog request', () => {
    expect(findLeaks(['Jane Example'], requests)).toEqual([
      '"Jane Example" in POST https://us.i.posthog.com/flags/',
    ]);
  });

  it('ignores values it does not check, and values that are absent', () => {
    expect(findLeaks(['abc', 'Someone Else'], requests)).toEqual([]);
  });

  it('trims a typed value before looking for it', () => {
    expect(findLeaks(['  Jane Example  '], requests)).toHaveLength(1);
  });
});

describe('postHogEvents (AECI-2550)', () => {
  const event = { event: 'stack_edited', properties: { change: 'group_created' } };

  it('reads a raw array, a gzipped batch and a base64 data field', () => {
    const raw = postHogRequestText(
      'https://us.i.posthog.com/e/',
      Buffer.from(JSON.stringify([event])),
    );
    expect(postHogEvents(raw)).toEqual([event]);
    const gz = postHogRequestText(
      'https://us.i.posthog.com/batch/',
      gzipSync(Buffer.from(JSON.stringify({ batch: [event] }))),
    );
    expect(postHogEvents(gz)).toEqual([event]);
    const b64 = Buffer.from(JSON.stringify(event)).toString('base64');
    const form = postHogRequestText(
      'https://us.i.posthog.com/e/',
      Buffer.from(`data=${encodeURIComponent(b64)}`),
    );
    expect(postHogEvents(form)).toEqual([event]);
  });

  it('skips text that is not an event', () => {
    expect(postHogEvents('GET /flags\n{"featureFlags":{}}\nnot json')).toEqual([]);
  });
});
