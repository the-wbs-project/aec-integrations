import { describe, expect, it } from 'vitest';

import { HEADER_ITEM_WIDTH, HEADER_NAV_MIN_WIDTH } from './header-link-classes';

/** The rem value inside an arbitrary Tailwind width class, `w-[7.5rem]` → 7.5. */
function rem(cls: string): number {
  const match = /\[(\d+(?:\.\d+)?)rem\]$/.exec(cls);
  if (!match) throw new Error(`no rem value in ${cls}`);
  return Number(match[1]);
}

describe('HEADER_NAV_MIN_WIDTH (AECI-2571)', () => {
  it('is the three nav links plus the two gap-1 gaps between them', () => {
    const links =
      rem(HEADER_ITEM_WIDTH.browse) +
      rem(HEADER_ITEM_WIDTH.howWeRank) +
      rem(HEADER_ITEM_WIDTH.forVendors);
    const gaps = 2 * 0.25;
    expect(HEADER_NAV_MIN_WIDTH.startsWith('lg:')).toBe(true);
    expect(rem(HEADER_NAV_MIN_WIDTH)).toBe(links + gaps);
  });
});
