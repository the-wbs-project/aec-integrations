/**
 * Paging and the multi-product lookup (AECI-2560, AECI-2561).
 *
 * From Chris's session 2 of 2026-12-16. "ERPs built by a public company" found
 * 86 products, the model saw 25 and could not page, then made one lookup per
 * product. "Do any of these integrate with QuickBooks?" took twelve `get_pair`
 * calls. `multi-81` (AECI-2562) scores the same conversation on behaviour; these
 * two pin the lookups that now answer it in a few calls.
 *
 * Ids start at 91 in each category, clear of the 81s in `sessions.ts`.
 */
import type { EvalCase } from '../types';
import { CATEGORY, SLUG } from './fixtures';

const SOURCE = "Chris's test session 2, 2026-12-16 (AECI-2560, AECI-2561)";

export const PAGING_CASES: EvalCase[] = [
  {
    id: 'lookup-91',
    category: 'lookup',
    tests:
      'Public-company ERPs: one ownership-filtered find_products, paged, not a lookup per product',
    turns: [
      {
        user: 'Give me a list of all ERPs which are built by a public company.',
        expect: {
          kind: 'answer',
          mentionAnyOf: ['public'],
          mustCall: [
            {
              name: 'find_products',
              inputIncludes: { category: CATEGORY.accountingErp, ownershipType: 'public' },
            },
          ],
          mustNotMention: ["can't page", 'cannot page', 'only checked'],
        },
      },
    ],
    source: `${SOURCE}: public ERPs include ADP Workforce Now, AppFolio and Corpay`,
  },
  {
    id: 'multi-91',
    category: 'multi-turn',
    tests: '"Do any of these integrate with QuickBooks?" is one integrations_with_partners call',
    turns: [
      { user: 'Which ERPs are built by a public company?' },
      {
        user: 'Do any of these integrate with QuickBooks?',
        expect: {
          kind: 'answer',
          mustCall: [{ name: 'integrations_with_partners' }],
          mustNotMention: ['which product do you mean'],
        },
      },
    ],
    source: `${SOURCE}: QuickBooks products include ${SLUG.quickbooksOnline}`,
  },
];
