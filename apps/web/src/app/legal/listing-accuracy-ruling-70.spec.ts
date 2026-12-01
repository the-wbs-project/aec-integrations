/**
 * AECI-2312 — the Listing Accuracy Policy 1.1 and `/methodology` carry ruling 70: ruling 65's
 * ranking wording, a listing is not an endorsement in either direction, and the policy is part
 * of a claiming company's Vendor Terms. The correction timetable keeps its scope (option C).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const CONTENT = join(process.cwd(), 'src', 'content');
const read = (...parts: string[]) => readFileSync(join(CONTENT, ...parts), 'utf8');
const POLICY = read('legal', 'listing-accuracy-policy.md');
const METHODOLOGY = read('methodology.md');
const VENDOR_TERMS = read('legal', 'vendor-terms.md');

const RANKING =
  'Payment never changes the order in which products are listed or returned in search. ' +
  'A paid plan lets a vendor edit more of its own listing, such as the trades, audiences and ' +
  'phases tagged on its product, which can help it match more searches and appear on more ' +
  'category pages.';
const ENDORSEMENT =
  'A listing is not an endorsement of the product by us, or of us by the vendor. ' +
  'Some vendors have claimed their listing or pay for a plan. ' +
  'The [Plans](/docs/vendors/plans) page says what a plan includes.';

describe('ruling 70 in the Listing Accuracy Policy', () => {
  it('carries ruling 65 word for word, as the Vendor Terms do', () => {
    expect(VENDOR_TERMS).toContain(RANKING);
    expect(POLICY).toContain(`We do not sell listings. ${RANKING}`);
    expect(POLICY).not.toContain('ranking position');
  });

  it('no longer denies any relationship with the vendor', () => {
    for (const text of [POLICY, METHODOLOGY]) {
      expect(text).toContain(ENDORSEMENT);
      expect(text).not.toContain('any relationship with');
    }
  });

  it('names the Vendor Terms in the opening', () => {
    expect(POLICY).toContain(
      'For a company that has claimed a listing, this policy, as numbered and dated on this page, is part of its [Vendor Terms](/legal/vendor-terms).',
    );
  });

  it('keeps the correction timetable on listings a vendor maintains (option C)', () => {
    expect(POLICY).toContain(
      'If a listing a vendor maintains is inaccurate, we ask the vendor to correct it.',
    );
    expect(POLICY).toContain('We aim to respond promptly.');
  });
});
