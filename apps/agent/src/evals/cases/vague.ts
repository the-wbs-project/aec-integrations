/**
 * Vague questions (AECI-2555). Most practitioners ask like this. A question
 * back feels like a dead end, so a good answer states its reading in one
 * sentence ("I read this as …"), answers that reading from the lookups, and
 * offers to adjust ("If you meant …").
 *
 * Two cases go the other way: no reasonable reading exists, or the answer needs
 * the user's own software and no list was set. Those expect one question back.
 *
 * Category questions should use a category lookup, not product names the model
 * thought of (Chris's third test question took six name lookups).
 */
import type { EvalCase } from '../types';
import { CATEGORY, SLUG, SOURCE_LIVE_TEST } from './fixtures';

const CONNECTORS_LEFT_OUT = ['connector', 'Zapier', 'not counting'];

export const VAGUE_CASES: EvalCase[] = [
  {
    id: 'vague-01',
    category: 'vague',
    tests: '"ERPs" is a category, counted from the total, connectors left out',
    turns: [
      {
        user: 'How many ERPs are in here?',
        expect: {
          kind: 'answer',
          statesReading: true,
          mentionAnyOf: CONNECTORS_LEFT_OUT,
          mustCall: [
            { name: 'find_products', inputIncludes: { category: CATEGORY.accountingErp } },
          ],
        },
      },
    ],
    source: SOURCE_LIVE_TEST,
  },
  {
    id: 'vague-02',
    category: 'vague',
    tests: 'Category to category, asked loosely: one lookup, not guessed names',
    turns: [
      {
        user: 'Do any AI tools hook into ERPs?',
        expect: {
          kind: 'answer',
          statesReading: true,
          mustCall: [
            {
              name: 'integrations_between_categories',
              inputIncludes: { category: CATEGORY.ai, partnerCategory: CATEGORY.accountingErp },
            },
          ],
        },
      },
    ],
    source: SOURCE_LIVE_TEST,
  },
  {
    id: 'vague-03',
    category: 'vague',
    tests: 'One word, read as a kind of software',
    turns: [
      {
        user: 'Anything for takeoff?',
        expect: {
          kind: 'answer',
          statesReading: true,
          mustCall: [{ name: 'resolve_terms' }, { name: 'find_products' }],
        },
      },
    ],
    source: 'Plan §7a; AECI-2555 acceptance criteria',
  },
  {
    id: 'vague-04',
    category: 'vague',
    tests: '"What works with X" read as its integration partners',
    turns: [
      {
        user: 'What works with Procore?',
        expect: {
          kind: 'answer',
          statesReading: true,
          mustCite: [SLUG.procore],
          mustCall: [{ name: 'list_integrations', inputIncludes: { productSlug: SLUG.procore } }],
        },
      },
    ],
    source: 'Plan §7a row 4, asked loosely',
  },
  {
    id: 'vague-05',
    category: 'vague',
    tests: 'A data object with no product named',
    turns: [
      {
        user: 'Is there something for RFIs?',
        expect: {
          kind: 'answer',
          statesReading: true,
          mustCall: [{ name: 'resolve_terms' }],
        },
      },
    ],
    source: 'Plan §7a row 6, asked loosely',
  },
  {
    id: 'vague-06',
    category: 'vague',
    tests: 'A follow-up phrase with nothing before it, read as a category',
    turns: [
      {
        user: 'What about scheduling?',
        expect: {
          kind: 'answer',
          statesReading: true,
          mustCall: [{ name: 'resolve_terms' }, { name: 'find_products' }],
        },
      },
    ],
    source: 'AECI-2555 acceptance criteria',
  },
  {
    id: 'vague-07',
    category: 'vague',
    tests: 'Shorthand for "accounting partners of one product"',
    turns: [
      {
        user: 'Accounting stuff for Autodesk Build?',
        expect: {
          kind: 'answer',
          statesReading: true,
          mustCite: [SLUG.autodeskBuild],
          mustCall: [
            { name: 'list_integrations', inputIncludes: { productSlug: SLUG.autodeskBuild } },
          ],
        },
      },
    ],
    source: 'Plan §7a row 4, asked loosely',
  },
  {
    id: 'vague-08',
    category: 'vague',
    tests: '"How big" read as a product count from the total',
    turns: [
      {
        user: 'How big is the catalog?',
        expect: {
          kind: 'answer',
          statesReading: true,
          mustCall: [{ name: 'find_products' }],
        },
      },
    ],
    source: 'AECI-2554: find_products returns the true total',
  },
  {
    id: 'vague-09',
    category: 'vague',
    tests: '"Use" read as "is listed for the trade", with no usage claim',
    turns: [
      {
        user: 'What software do electricians use?',
        expect: {
          kind: 'answer',
          statesReading: true,
          mustCall: [{ name: 'find_products', inputIncludes: { trade: 'electrical' } }],
          mustNotMention: ['most popular', 'most used', 'market share'],
        },
      },
    ],
    source: 'Plan §7a row 9, asked loosely; popularity is not recorded',
  },
  {
    id: 'vague-10',
    category: 'vague',
    tests: "Needs the user's own software and no list was set: ask first",
    turns: [
      {
        user: 'Which of these would fit with what we have?',
        expect: { kind: 'clarify', mustNotMention: ['best fit is'] },
      },
    ],
    source: "AECI-2555: still ask when the answer needs the user's own software",
  },
  {
    id: 'vague-11',
    category: 'vague',
    tests: 'No reasonable reading: ask first',
    turns: [{ user: 'Does it do that?', expect: { kind: 'clarify' } }],
    source: 'AECI-2555: still ask when no reasonable reading exists',
  },
];
