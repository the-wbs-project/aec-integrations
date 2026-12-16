import { describe, expect, it } from 'vitest';

import { guardedFetch, isLocalUrl, takeBlockedHosts } from './network-guard';

describe('API unit-lane network guard (AECI-2073)', () => {
  it('is the global fetch in every spec file', () => {
    expect(globalThis.fetch).toBe(guardedFetch);
  });

  it('rejects an external fetch with a message naming the host, and records it', async () => {
    await expect(fetch('https://ssl.bing.com/webmaster/api.svc/json/GetUrlInfo')).rejects.toThrow(
      /real network call to ssl\.bing\.com/,
    );
    await expect(fetch(new URL('https://api.resend.com/emails'))).rejects.toThrow(
      /api\.resend\.com/,
    );
    await expect(fetch(new Request('https://abc.supabase.co/auth/v1/user'))).rejects.toThrow(
      /abc\.supabase\.co/,
    );
    // Drain what this test recorded, or `afterEach` fails it, as it would a real leak.
    expect(takeBlockedHosts()).toEqual(['ssl.bing.com', 'api.resend.com', 'abc.supabase.co']);
  });

  it('keeps the port in the reported host', async () => {
    await expect(fetch('https://example.com:8443/x')).rejects.toThrow(/example\.com:8443/);
    expect(takeBlockedHosts()).toEqual(['example.com:8443']);
  });

  it.each([
    ['http://localhost:8787/api/health', true],
    ['http://127.0.0.1:8789/x', true],
    ['http://[::1]:8789/x', true],
    ['http://0.0.0.0:8790/', true],
    ['http://api.localhost/x', true],
    ['https://localhost.example.com/', false],
    ['https://us.i.posthog.com/batch', false],
  ])('treats %s as local: %s', (url, local) => {
    expect(isLocalUrl(new URL(url))).toBe(local);
  });
});
