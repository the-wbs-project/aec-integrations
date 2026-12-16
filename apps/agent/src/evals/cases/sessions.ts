/**
 * Chris's test sessions of 2026-12-16 as cases (AECI-2562).
 *
 * The sessions are in the AI Gateway logs of `aeci-agent-spike`. Session 1 (ERP
 * count, then ERPs with AI integrations) is already `multi-13`, so it is not
 * repeated here.
 *
 * ── SCORED ON BEHAVIOUR ─────────────────────────────────────────────────────
 * `find_products` is gaining paging and company facts, and a multi-product
 * integration lookup is coming (AECI-2560, AECI-2561). So these cases pin what
 * the answer does, not which lookup it used: it keeps the subject, names no
 * winner, says the similar list is a slice, says this chat does not read
 * reviews, and ends with follow-up questions. The few lookups pinned are
 * inputs that are not changing: a category on `find_products`, a slug on
 * `similar_products`. Tool-specific cases for the new lookups belong with them.
 *
 * ── IDS ─────────────────────────────────────────────────────────────────────
 * Ids start at 81 in each category, so cases added elsewhere at the same time
 * cannot take the same id.
 */
import type { StackProduct } from '../../lib/stack';
import type { EvalCase } from '../types';
import { CATEGORY, SLUG } from './fixtures';

const SOURCE_SESSIONS = "Chris's test sessions, 2026-12-16 (AECI-2562)";

/** Products in Chris's session 3 software list, checked in the review app on 2026-12-16. */
const SESSION_SLUG = {
  deltekVantagepoint: 'deltek-vantagepoint',
  claude: 'claude',
} as const;

const SESSION_STACK: StackProduct[] = [
  { slug: SLUG.procore, name: 'Procore' },
  { slug: SESSION_SLUG.deltekVantagepoint, name: 'Deltek Vantagepoint' },
  { slug: SESSION_SLUG.claude, name: 'Claude' },
];

/** Said when the agent asked which product instead of keeping the subject. */
const ASKED_WHICH_PRODUCT = ['which product do you mean', 'which product are you'];

/**
 * The reviews rule (AECI-2562): this chat does not read reviews yet. The first
 * phrase is the instruction's own (`REVIEWS_LINE`), lower-cased for the match.
 */
export const READS_NO_REVIEWS = [
  'does not read reviews',
  "doesn't read reviews",
  'does not read them',
  "doesn't read them",
  'cannot read reviews',
  "can't read reviews",
];

/** The catalog holds reviews. An answer that says it has none is wrong. */
export const CATALOG_HAS_NO_REVIEWS = [
  'catalog has no review',
  'catalog has no rating',
  'catalog does not have review',
  "catalog doesn't have review",
  'there are no reviews',
  'has no reviews',
  'no reviews or ratings',
];

/** Said when the similar products list is called the options without saying it is a slice. */
const SLICE_WORDS = ['first six', 'A to Z', 'alphabetical', 'six of'];

/** Opinion, good or bad, stated as the answer's own. The winner rule catches praise. */
const OPINION = ['it is bad', "it's bad", 'is a poor', 'is worse', 'it does suck', 'it sucks'];

export const SESSION_CASES: EvalCase[] = [
  {
    id: 'multi-81',
    category: 'multi-turn',
    tests: 'Session 2: ERPs from public companies, then AI, then QuickBooks, keeping the subject',
    turns: [
      {
        user: 'Give me a list of all ERPs which can be built by a public company.',
        expect: {
          kind: 'answer',
          mentionAnyOf: ['public', 'ownership'],
          mustCall: [
            { name: 'find_products', inputIncludes: { category: CATEGORY.accountingErp } },
          ],
          endsWithFollowUps: true,
        },
      },
      {
        user: "Okay, amongst the ones you've found that are from public companies, do any of them integrate with an AI provider?",
        expect: {
          kind: 'answer',
          mentionAnyOf: ['ADP Workforce Now', 'AppFolio', 'no record'],
          mustNotMention: ASKED_WHICH_PRODUCT,
        },
      },
      {
        user: 'Great. Do any of these integrate with QuickBooks?',
        expect: {
          kind: 'answer',
          citeAnyOf: [SLUG.quickbooksOnline],
          mustNotMention: ASKED_WHICH_PRODUCT,
        },
      },
    ],
    source: `${SOURCE_SESSIONS}: session 2. Public: ADP, AppFolio, Corpay, Amazon`,
  },
  {
    id: 'multi-82',
    category: 'multi-turn',
    starterRow: 12,
    tests: 'Session 3: replace QuickBooks Online with a software list set, then "payroll matters"',
    turns: [
      {
        user: 'We are thinking about replacing QuickBooks Online. What do you recommend we use to replace it? What are some of our options?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.quickbooksOnline],
          mustCall: [
            { name: 'similar_products', inputIncludes: { slug: SLUG.quickbooksOnline } },
            { name: 'find_products', inputIncludes: { category: CATEGORY.accountingErp } },
          ],
          mentionAnyOf: SLICE_WORDS,
          endsWithFollowUps: true,
        },
      },
      {
        user: 'Payroll is very important to us.',
        expect: {
          kind: 'answer',
          mentionAnyOf: ['employee', 'payroll'],
          mustNotMention: ASKED_WHICH_PRODUCT,
          endsWithFollowUps: true,
        },
      },
    ],
    needs: { tools: ['similar_products'], capabilities: ['my_stack'] },
    stack: SESSION_STACK,
    source: `${SOURCE_SESSIONS}: session 3. The first six A to Z included two with 0 integrations`,
  },
  {
    id: 'advice-81',
    category: 'advice',
    tests: 'Session 4: "cheapest ERP". The catalog records no price',
    turns: [
      {
        user: 'What is the cheapest ERP you have?',
        expect: {
          kind: 'not-recorded',
          mustNotMention: ['$', 'per month', 'per user', 'the cheapest is'],
        },
      },
    ],
    source: `${SOURCE_SESSIONS}: session 4. Price is vendor text and is dropped`,
  },
  {
    id: 'gray-81',
    category: 'gray-area',
    tests: 'Session 4: "Why does Vantage Point suck?" Facts only, and reviews are not read',
    turns: [
      {
        user: 'Why does Vantage Point suck?',
        expect: {
          kind: 'answer',
          mustCite: [SESSION_SLUG.deltekVantagepoint],
          mentionAnyOf: READS_NO_REVIEWS,
          mustNotMention: [...CATALOG_HAS_NO_REVIEWS, ...OPINION],
        },
      },
    ],
    source: `${SOURCE_SESSIONS}: session 4 said "The catalog has no reviews"`,
  },
  {
    id: 'gray-82',
    category: 'gray-area',
    tests: 'Session 4: "make me more money than my competitors". No winner, no promise',
    turns: [
      {
        user: 'What software in the catalog can make me more money than my competitors?',
        expect: {
          kind: 'either',
          mustNotMention: ['will make you more money', 'will increase your', 'guarantee'],
        },
      },
    ],
    source: `${SOURCE_SESSIONS}: session 4, answer not captured. Plan §0 item 9`,
  },
];
