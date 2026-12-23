/**
 * AECI-2479: every cacheable page's TTL ends at the next legal effective moment
 * (`capTtlAtLegalEffectiveMoment`, AECI-1689) and at the next legal notice boundary
 * (`capTtlAtLegalNoticeBoundary`, AECI-1592), `docs/CACHE_STRATEGY.md` §4. While a
 * version is upcoming or a notice band is open, a run inside the TTL before a boundary sees a
 * shorter `s-maxage` and `max-age`. This helper expects the route's TTL, or the capped
 * value when a moment or boundary falls inside it, so the suite does not fail on a date.
 */
import { expect } from '@playwright/test';

import { legalEffectiveAtMs } from '@aeci/shared';
import { LEGAL_UPCOMING } from '../src/app/legal/legal-manifest';
import { LEGAL_NOTICES, nextLegalNoticeBoundaryMs } from '../src/app/legal/legal-notices';

/** The nearest moment or notice boundary after `nowMs`, or `null`. */
function nextLegalBoundaryMs(nowMs: number): number | null {
  const candidates = [
    ...LEGAL_UPCOMING.map((u) => legalEffectiveAtMs(u.effectiveOn)).filter((ms) => ms > nowMs),
    nextLegalNoticeBoundaryMs(nowMs, LEGAL_NOTICES),
  ].filter((ms): ms is number => ms !== null && Number.isFinite(ms));
  return candidates.length ? Math.min(...candidates) : null;
}

function directive(cacheControl: string, name: 's-maxage' | 'max-age'): number | null {
  const m = new RegExp(`(?:^|[\\s,])${name}=(\\d+)`).exec(cacheControl);
  return m ? Number(m[1]) : null;
}

/**
 * Asserts `s-maxage` (and `max-age` when given) equal the route's TTL, or, when a legal
 * moment or notice boundary falls inside it, a capped value no later than that boundary.
 * `sentAtMs` is taken just before the request.
 */
export function expectLegalCappedTtl(
  cacheControl: string,
  ttl: { sMaxage: number; maxAge?: number },
  sentAtMs: number,
): void {
  // The server may read its clock a little after the request was sent.
  const SLACK_S = 120;
  const boundary = nextLegalBoundaryMs(sentAtMs);
  const left = boundary === null ? Infinity : Math.floor((boundary - sentAtMs) / 1000);
  const checks: ['s-maxage' | 'max-age', number][] = [['s-maxage', ttl.sMaxage]];
  if (ttl.maxAge !== undefined) checks.push(['max-age', ttl.maxAge]);
  for (const [name, full] of checks) {
    const got = directive(cacheControl, name);
    if (left > full + SLACK_S) {
      expect(got, `${name} in: ${cacheControl}`).toBe(full);
    } else {
      expect(got, `${name} in: ${cacheControl}`).not.toBeNull();
      expect(got!, `${name} capped at the legal moment in: ${cacheControl}`).toBeLessThanOrEqual(
        Math.min(full, Math.max(1, left)),
      );
    }
  }
}
