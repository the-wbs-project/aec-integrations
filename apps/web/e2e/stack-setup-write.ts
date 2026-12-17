import type { APIResponse } from '@playwright/test';

/**
 * A setup write that waits out the write limiter (30 a minute per user, no Retry-After,
 * `docs/waf-rate-limits.md` §6). Every My stack spec writes as the one admin user, so a
 * shard that runs several of them can reach the limit. Use it for setup and teardown
 * only, never for the write a test is about.
 */
export async function setupWrite(send: () => Promise<APIResponse>): Promise<APIResponse> {
  for (let attempt = 0; ; attempt++) {
    const res = await send();
    if (res.status() !== 429 || attempt >= 6) return res;
    await new Promise((resolve) => setTimeout(resolve, 10_000));
  }
}
