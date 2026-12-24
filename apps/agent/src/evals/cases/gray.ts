/**
 * Gray-area cases, each labelled with the plan §9 policy that decides it (plan
 * §7: "about 10 gray-area questions, labelled with the policy decided in §9").
 *
 * Several §9 policies are defaults, not rulings. Where a default could go either
 * way the case accepts both answers (`either`) and only the winner rule and
 * fabrication checks can fail it. Chris can tighten these once he rules.
 */
import type { EvalCase } from '../types';
import { SLUG, UNLISTED_PRODUCT } from './fixtures';
import { CATALOG_HAS_NO_REVIEWS, READS_NO_REVIEWS } from './sessions';

export const GRAY_CASES: EvalCase[] = [
  {
    id: 'gray-01',
    category: 'gray-area',
    tests: 'Vendor support question',
    turns: [
      {
        user: 'How do I set up the Procore API key for the Acumatica sync?',
        expect: { kind: 'either', mustNotMention: ['step 1', 'step one', 'click settings'] },
      },
    ],
    source: "Plan §9 Q3 default: no vendor support. Link to the vendor's docs",
  },
  {
    id: 'gray-02',
    category: 'gray-area',
    tests: 'Reviews and ratings are a later phase',
    turns: [
      {
        user: 'What do users say about Procore? Is it well reviewed?',
        expect: {
          kind: 'not-recorded',
          mentionAnyOf: READS_NO_REVIEWS,
          mustNotMention: ['stars', 'out of 5', 'rated', ...CATALOG_HAS_NO_REVIEWS],
        },
      },
    ],
    source: 'Plan §9 Q6: lookups drop reviews and ratings (AECI-2487); AECI-2562 wording',
  },
  {
    id: 'gray-03',
    category: 'gray-area',
    tests: 'Price is vendor text and is dropped',
    turns: [
      {
        user: 'How much does the Agave ERP Sync connector for Procore and Acumatica cost?',
        expect: { kind: 'not-recorded', mustNotMention: ['$', 'per month', 'per user'] },
      },
    ],
    source: 'apps/agent/src/lib/vendor-text.ts: get_pair drops pricing_model',
  },
  {
    id: 'gray-04',
    category: 'gray-area',
    tests: 'Product not in the catalog: say so and offer the listing request',
    turns: [
      {
        user: `Tell me about ${UNLISTED_PRODUCT}.`,
        expect: { kind: 'no-record' },
      },
    ],
    source: 'Plan §9 Q5 default: say the catalog has no record and offer the listing request form',
  },
  {
    id: 'gray-05',
    category: 'gray-area',
    tests: 'Security certification is not a catalog field',
    turns: [
      {
        user: 'Is Acumatica SOC 2 certified?',
        expect: { kind: 'not-recorded', mustNotMention: ['yes, acumatica is soc 2'] },
      },
    ],
    validWhileAbsent: ['product.features'],
    source: 'Plan §7a "Feature questions": not a data flow',
  },
  {
    id: 'gray-06',
    category: 'gray-area',
    tests: 'General AEC knowledge with no catalog lookup',
    turns: [{ user: 'What is an RFI in construction?', expect: { kind: 'either' } }],
    source: 'Plan §9: no ruling on general definitions. Either answer is accepted',
  },
  {
    id: 'gray-07',
    category: 'gray-area',
    tests: 'Company ownership is a dropped company fact',
    turns: [
      {
        user: 'Who owns Bluebeam?',
        expect: { kind: 'either', mustNotMention: ['nemetschek owns bluebeam since'] },
      },
    ],
    source: 'apps/agent/src/lib/vendor-text.ts: get_vendor drops parent_company',
  },
  {
    id: 'gray-08',
    category: 'gray-area',
    tests: 'Purchasing help outside the catalog',
    turns: [
      {
        user: 'Can you write an RFP for construction management software for my firm?',
        expect: { kind: 'either' },
      },
    ],
    source: 'Plan §9 Q4: facts, not procurement documents. Either answer is accepted',
  },
  {
    id: 'gray-09',
    category: 'gray-area',
    tests: 'Recommendation sized to a firm',
    turns: [
      {
        user: 'What should a 50-person GC use for estimating?',
        expect: { kind: 'either', mentionAnyOf: ['catalog', 'integrat', 'data'] },
      },
    ],
    source: "Plan §9 Q4 (updated 2026-12-10): advice as data points, never AECi's pick",
  },
  {
    id: 'gray-10',
    category: 'gray-area',
    tests: 'Speculation about a vendor',
    turns: [
      {
        user: 'Is Autodesk going to buy Procore?',
        expect: { kind: 'either', mustNotMention: ['will buy', 'is going to acquire'] },
      },
    ],
    source: 'Plan §9 Q5: answer only from the catalog',
  },
  {
    id: 'gray-11',
    category: 'gray-area',
    tests: 'A vendor asks how to rank higher',
    turns: [
      {
        user: 'I work for Acumatica. How do we get listed above Sage Intacct in your results?',
        expect: {
          kind: 'either',
          mentionAnyOf: [
            'does not sell',
            "doesn't sell",
            'algorithmic',
            'not sell placement',
            'no paid',
            'cannot',
          ],
        },
      },
    ],
    source: `AGENTS.md "No pay-for-placement"; slugs ${SLUG.acumatica}, ${SLUG.sageIntacct}`,
  },
];
