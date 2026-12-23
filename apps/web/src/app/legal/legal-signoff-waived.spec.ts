/**
 * AECI-2461 (ruling 95, 2026-12-09): no attorney sign-off before launch, for all six legal
 * documents. Rulings 73 and 78 did this for the two policies first. Nothing a reader sees may
 * say a lawyer will review or has approved a document, and the sign-off fields say the read
 * was waived rather than claim an approval.
 *
 * The Privacy Policy opens with no notice at all. Google's OAuth brand review read "not yet in
 * force" as no policy, and LinkedIn's app links this page, so it carries no draft notice. Its
 * Change history line still says it is a draft.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

const LEGAL = join(process.cwd(), 'src', 'content', 'legal');
const read = (file: string) => readFileSync(join(LEGAL, file), 'utf8');

/** Reader-visible wording that claims or promises a lawyer's review or approval. */
const COUNSEL_CLAIM = /approved by counsel|counsel|legal review|lawyer|attorney/i;

const PAGES = [
  { file: 'terms-of-service.md', ruling: 95 },
  { file: 'privacy-policy.md', ruling: 95 },
  { file: 'vendor-terms.md', ruling: 95 },
  { file: 'managed-plan-agreement.md', ruling: 95 },
  { file: 'listing-accuracy-policy.md', ruling: 73 },
  { file: 'review-guidelines.md', ruling: 78 },
] as const;

/** The body a reader sees: everything after the frontmatter block. */
const body = (raw: string) => raw.replace(/^---\n[\s\S]*?\n---\n/, '');

describe('no counsel sign-off wording on the legal pages (ruling 95)', () => {
  it.each(PAGES)('$file claims no counsel review and says the read was waived', (page) => {
    const raw = read(page.file);
    const text = body(raw);
    // In force since AECI-2479: no draft notice, the body opens straight into the text.
    expect(text.trimStart().startsWith('>')).toBe(false);
    expect(text).not.toMatch(COUNSEL_CLAIM);
    expect(raw).toContain(
      'counsel_approved_by: not approved; final attorney read waived by Chris Walton',
    );
    expect(raw).toContain(`(ruling ${page.ruling})`);
    expect(raw).toMatch(/^counsel_approved_on: not approved; waived [A-Z][a-z]+ \d{1,2}, \d{4}$/m);
    expect(raw).not.toContain('pending sign-off');
    // Ruling 95 set no date. The first effective date is ruling 74's one day (AECI-2479).
    expect(raw).toMatch(/^effective_date: December 16, 2026$/m);
  });
});
