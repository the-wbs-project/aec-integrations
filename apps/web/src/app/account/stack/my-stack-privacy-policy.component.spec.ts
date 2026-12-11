/**
 * Pins My stack's two local-storage entries to the Privacy Policy (AECI-2512).
 *
 * The Privacy Policy, "Cookies and similar technologies", has a paragraph that begins
 * "If you press "Add to my stack" before you sign in". It describes these two entries
 * and the 30-minute window, and it ships in the first in-force version. A change to a
 * key or to the window makes that text wrong. If this spec fails, do not just update
 * it: the change needs a new Privacy Policy version first (`docs/LEGAL_IMPACT_REVIEW.md`,
 * the "Any cookie, localStorage key or identifier" row).
 *
 * A component spec only because `my-stack-store.ts` pulls in Angular DI.
 */
import { describe, expect, it } from 'vitest';

import { STACK_NOTICE_OPEN_KEY } from './my-stack-store';
import { STACK_SAVE_INTENT_KEY, STACK_SAVE_INTENT_TTL_MS } from './stack-save-intent';

describe('My stack browser storage matches the Privacy Policy (AECI-2512)', () => {
  it('keeps the save intent under one fixed key', () => {
    expect(STACK_SAVE_INTENT_KEY).toBe('aeci.myStack.saveIntent');
  });

  it('uses the save intent for 30 minutes, no longer', () => {
    expect(STACK_SAVE_INTENT_TTL_MS).toBe(30 * 60 * 1000);
  });

  it('keeps the first-save notice flag under one fixed key', () => {
    expect(STACK_NOTICE_OPEN_KEY).toBe('aeci.myStack.noticeOpen');
  });
});
