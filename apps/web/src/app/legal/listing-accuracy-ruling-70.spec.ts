/**
 * AECI-2312 — the Listing Accuracy Policy 1.1 and `/methodology` carry ruling 70: ruling 65's
 * ranking wording, a listing is not an endorsement in either direction, and the policy is part
 * of a claiming company's Vendor Terms. AECI-2315 applied ruling 70's deferred part: the
 * correction timetable covers every listing, since the value hide works on a record AECi holds.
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

  it('applies the correction timetable to every listing, keeping each Q21 element (AECI-2315)', () => {
    const section = POLICY.slice(
      POLICY.indexOf('## Requesting a correction'),
      POLICY.indexOf('## Contesting an integration detail'),
    );
    const [general, vendorOnly] = section
      .split('\n\n')
      .filter((p) => p.includes('This timetable') || p.startsWith('If a listing a vendor'));
    expect(general).toContain(
      'This timetable applies to every listing, whether a vendor maintains it or we do.',
    );
    for (const sentence of [
      'a public source that shows a value is wrong, we hide or flag that value within two business days of receiving it.',
      'Hiding is an interim step while we verify, not a finding that the value is false.',
      'If our review confirms the error against that source, we correct it within five business days, and sooner where verification is immediate.',
      'Where a value is genuinely disputed, we tell you within five business days what further verification we need and when we expect to decide.',
      'Business days are Monday to Friday, excluding US federal holidays.',
      'We keep a record of when we received the request, what we verified, when we hid the value and what we decided.',
    ]) {
      expect(general).toContain(sentence);
      expect(vendorOnly).not.toContain(sentence);
    }
    // The vendor paragraph keeps only what is specific to a vendor-maintained listing.
    expect(vendorOnly).toContain(
      'If a listing a vendor maintains is inaccurate, we ask the vendor to correct it.',
    );
    expect(vendorOnly).toContain(
      'A correction we make ourselves is marked as ours, with its source and date.',
    );
    expect(vendorOnly).toContain('We tell the vendor what we changed and why.');
    expect(vendorOnly).toContain('the vendor can dispute it by writing to us');
    expect(vendorOnly).not.toContain('two business days');
    expect(POLICY).toContain('We aim to respond promptly.');
  });

  it('opens both "we may correct" sentences with "Separately," (AECI-2315)', () => {
    expect(POLICY).toContain(
      'Separately, if our review shows the value on record is a factual error we can verify against a public source, we may correct it under Requesting a correction above.',
    );
    expect(POLICY).toContain(
      'Separately, if our review shows a data flow is a factual error we can verify against a public source, we may still act under Requesting a correction above.',
    );
  });

  it('claims no counsel approval: the read was waived (ruling 73, AECI-2315)', () => {
    expect(POLICY).toContain(
      '> **Draft.** This document is a draft and is not yet in force. It takes effect on its published effective date.',
    );
    expect(POLICY).not.toMatch(/approved by counsel|pending legal review/i);
    expect(POLICY).toContain('counsel_approved_by: not approved; final attorney read waived');
    expect(POLICY).not.toContain('pending sign-off');
    expect(POLICY).toMatch(/^effective_date:\s*$/m);
  });
});
