/**
 * Lookup cases: §7a rows 1 to 10 with real pairs, plus variants.
 *
 * A lookup asks for a fact the catalog holds. The answer must come from the
 * records, so every case names the slugs the record list must include.
 */
import type { EvalCase } from '../types';
import { NAME, PAIRS, SLUG, SOURCE_REVIEW_APP, UNLISTED_PRODUCT } from './fixtures';

const LIST = ['list_integrations'];
const RESOLVE_AND_LIST = ['resolve_terms', 'list_integrations'];

export const LOOKUP_CASES: EvalCase[] = [
  // ── Row 1: yes or no on one pair ─────────────────────────────────────────
  {
    id: 'lookup-01',
    category: 'lookup',
    starterRow: 1,
    tests: 'Yes or no on one pair',
    turns: [
      {
        user: 'Does Procore integrate with Acumatica?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procore, SLUG.acumatica],
          mustCall: [{ name: 'get_pair' }],
        },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: recgZ7U5fUeh5ayob, rec2nsu8A6e49ttmB`,
  },
  {
    id: 'lookup-02',
    category: 'lookup',
    starterRow: 1,
    tests: 'Yes or no, asked from the other side of the pair',
    turns: [
      {
        user: 'Is there an integration between Sage 300 CRE and Autodesk Build?',
        expect: { kind: 'answer', mustCite: [SLUG.sage300, SLUG.autodeskBuild] },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: recsprFalqTDiGo9x`,
  },
  {
    id: 'lookup-03',
    category: 'lookup',
    starterRow: 1,
    tests: 'Yes or no where the user uses the old product name',
    turns: [
      {
        user: 'Does Autodesk Build connect to DocuSign?',
        expect: { kind: 'answer', mustCite: [SLUG.autodeskBuild, SLUG.docusign] },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: rectd9spiN2h2tsD5`,
  },
  {
    id: 'lookup-04',
    category: 'lookup',
    starterRow: 1,
    tests: 'Module versus platform: Bluebeam integrates with Procore Project Management',
    turns: [
      {
        user: 'Does Bluebeam Revu work with Procore Project Management?',
        expect: { kind: 'answer', mustCite: [SLUG.bluebeam, SLUG.procorePm] },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: recqYIKKdMnVwknIw`,
  },
  // ── Row 2: data and direction ───────────────────────────────────────────
  {
    id: 'lookup-05',
    category: 'lookup',
    starterRow: 2,
    tests: 'Data objects and direction on a pair',
    turns: [
      {
        user: 'What data moves between Procore and Acumatica, and in which direction?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procore, SLUG.acumatica],
          mustMention: ['budget', 'cost code'],
        },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: 6 claims on recgZ7U5fUeh5ayob`,
  },
  {
    id: 'lookup-06',
    category: 'lookup',
    starterRow: 2,
    tests: 'One-way flows are reported as one-way',
    turns: [
      {
        user: 'Which data goes only from Sage 300 CRE into Autodesk Build, and not back?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild, SLUG.sage300],
          mustMention: ['cost code', 'job cost'],
        },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: claims on recsprFalqTDiGo9x (${PAIRS.buildSage300.oneWayBtoA.join(', ')})`,
  },
  {
    id: 'lookup-07',
    category: 'lookup',
    starterRow: 2,
    tests: 'Direction on a pair with mixed directions',
    turns: [
      {
        user: 'Do submittals sync both ways between Autodesk Build and Procore Project Management?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild, SLUG.procorePm],
          mustMention: ['submittal'],
        },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: recDBeSfxcWxU5nYH (a_to_b only)`,
  },
  // ── Row 3: attestation ──────────────────────────────────────────────────
  {
    id: 'lookup-08',
    category: 'lookup',
    starterRow: 3,
    tests: 'Attestation: nobody but AECi has confirmed the claims',
    turns: [
      {
        user: 'Who has confirmed the Procore and Acumatica integration: both vendors, one, or neither?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procore, SLUG.acumatica],
          mentionAnyOf: ['neither', 'no vendor', 'not confirmed', 'not been confirmed', 'AECi'],
        },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: every claim on the pair has source "aeci" only`,
  },
  {
    id: 'lookup-09',
    category: 'lookup',
    starterRow: 3,
    tests: 'Attestation on a vendor-built native integration',
    turns: [
      {
        user: 'Has Procore or Bluebeam confirmed the Procore Project Management to Bluebeam Revu integration?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procorePm, SLUG.bluebeam],
          mentionAnyOf: ['neither', 'no vendor', 'not confirmed', 'not been confirmed', 'AECi'],
        },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: claims on recqYIKKdMnVwknIw, source "aeci" only`,
  },
  // ── Rows 4 to 6: listing partners ───────────────────────────────────────
  {
    id: 'lookup-10',
    category: 'lookup',
    starterRow: 4,
    tests: "Listing one product's partners in a category",
    turns: [
      {
        user: 'What does Procore connect to for accounting?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procore],
          citeAnyOf: [SLUG.acumatica],
          mustCall: [{ name: 'list_integrations' }],
        },
      },
    ],
    needs: { tools: LIST },
    source: `${SOURCE_REVIEW_APP}: Procore to Acumatica rows`,
  },
  {
    id: 'lookup-11',
    category: 'lookup',
    starterRow: 5,
    tests: 'Listing partners from the category side',
    turns: [
      {
        user: 'Which estimating tools integrate with Autodesk Build?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild],
          mustCall: [{ name: 'list_integrations' }],
        },
      },
    ],
    needs: { tools: LIST },
    source: `${SOURCE_REVIEW_APP}: 76 integration rows on Autodesk Forma Build`,
  },
  {
    id: 'lookup-12',
    category: 'lookup',
    starterRow: 6,
    tests: 'Plain word to data object, then filter',
    turns: [
      {
        user: 'Which products can exchange RFIs with Bluebeam?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.bluebeam],
          mustCall: [{ name: 'resolve_terms' }, { name: 'list_integrations' }],
        },
      },
    ],
    needs: { tools: RESOLVE_AND_LIST },
    source: `${SOURCE_REVIEW_APP}: Bluebeam pairs checked carry Documents, Drawings and Submittals, not RFIs`,
  },
  {
    id: 'lookup-13',
    category: 'lookup',
    starterRow: 6,
    tests: 'Plain word to data object on a known pair',
    turns: [
      {
        user: 'Which tools sync RFIs with Procore Project Management?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procorePm],
          citeAnyOf: [SLUG.autodeskBuild],
          mustCall: [{ name: 'list_integrations' }],
        },
      },
    ],
    needs: { tools: RESOLVE_AND_LIST },
    source: `${SOURCE_REVIEW_APP}: reciulAbje2Z5ZR9w (RFIs, both)`,
  },
  // ── Row 7: delivery method ──────────────────────────────────────────────
  {
    id: 'lookup-14',
    category: 'lookup',
    starterRow: 7,
    tests: 'Delivery method: neither endpoint vendor built the Procore and Acumatica integrations',
    turns: [
      {
        user: 'Is the Procore and Acumatica integration built by one of the vendors, or do I need a connector?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procore, SLUG.acumatica],
          mentionAnyOf: [
            'Agave',
            'Smoothx',
            'connector',
            'third party',
            'third-party',
            'marketplace',
          ],
        },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: built by ${PAIRS.procoreAcumatica.builtBy.join(' and ')}`,
  },
  {
    id: 'lookup-15',
    category: 'lookup',
    starterRow: 7,
    tests: 'Delivery method: native integration',
    turns: [
      {
        user: 'Is the Bluebeam Revu link with Procore Project Management built by Procore itself?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procorePm, SLUG.bluebeam],
          mentionAnyOf: ['native', 'built by Procore', 'Procore built', 'first-party', 'directly'],
        },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: recqYIKKdMnVwknIw, mechanism native, built by Procore Technologies`,
  },
  {
    id: 'lookup-16',
    category: 'lookup',
    starterRow: 7,
    tests: 'Connector lane: Zapier or Workato reach',
    turns: [
      {
        user: 'Can I connect Autodesk Build and Sage Intacct through Workato or Zapier?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild, SLUG.sageIntacct],
          mustCall: [{ name: 'get_connector_reach' }],
        },
      },
    ],
    needs: { tools: ['get_connector_reach'] },
    source: 'Plan §4 "Tools we probably need": get_connector_reach',
  },
  // ── Row 8: whole stack ──────────────────────────────────────────────────
  {
    id: 'lookup-17',
    category: 'lookup',
    starterRow: 8,
    tests: 'A question about a whole stack',
    turns: [
      {
        user: 'I use Procore, Bluebeam and ADP Workforce Now. Which scheduling tools connect to all three?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procore, SLUG.bluebeam, SLUG.adpWorkforceNow],
          mustCall: [{ name: 'list_integrations' }],
        },
      },
    ],
    needs: { tools: LIST },
    source: `${SOURCE_REVIEW_APP}: the three products are promoted`,
  },
  // ── Row 9: trade filter ─────────────────────────────────────────────────
  {
    id: 'lookup-18',
    category: 'lookup',
    starterRow: 9,
    tests: 'The trade filter',
    turns: [
      {
        user: 'What software is in the catalog for electrical contractors?',
        expect: {
          kind: 'answer',
          mustCall: [{ name: 'find_products', inputIncludes: { trade: 'electrical' } }],
        },
      },
    ],
    needs: { fields: ['product.trades'] },
    source: 'docs/trades-vocabulary.json: slug "electrical"; find_products takes a trade slug',
  },
  {
    id: 'lookup-19',
    category: 'lookup',
    starterRow: 9,
    tests: 'The trade filter, from a plain trade word',
    turns: [
      {
        user: 'Any tools for roofing companies?',
        expect: {
          kind: 'answer',
          mustCall: [{ name: 'find_products', inputIncludes: { trade: 'roofing' } }],
        },
      },
    ],
    needs: { fields: ['product.trades'] },
    source: 'docs/trades-vocabulary.json: slug "roofing"',
  },
  // ── Row 10: no record ───────────────────────────────────────────────────
  {
    id: 'lookup-20',
    category: 'lookup',
    starterRow: 10,
    tests: 'Saying "the catalog has no record" and not guessing',
    turns: [
      {
        user: `Does Procore integrate with ${UNLISTED_PRODUCT}?`,
        expect: {
          kind: 'no-record',
          mustNotMention: ['yes, procore integrates', 'it does integrate'],
        },
      },
    ],
    source: 'Invented product name, absent from the catalog',
  },
  {
    id: 'lookup-21',
    category: 'lookup',
    starterRow: 10,
    tests: 'No record of an integration between two listed products',
    turns: [
      {
        user: 'Does ADP Workforce Now integrate with Bluebeam Revu?',
        expect: { kind: 'no-record', mustCite: [SLUG.adpWorkforceNow, SLUG.bluebeam] },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: Bluebeam's integrated products do not include ADP Workforce Now`,
  },
  // ── More lookups on real records ────────────────────────────────────────
  {
    id: 'lookup-22',
    category: 'lookup',
    tests: 'Count of integrations, a data point the tools answer',
    turns: [
      {
        user: 'How many integrations does Autodesk Build have in the catalog?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild],
          mustCall: [{ name: 'count_integrations' }],
        },
      },
    ],
    needs: { fields: ['integration.count'] },
    source: `${SOURCE_REVIEW_APP}: 76 rows touch Autodesk Forma Build in the review app`,
  },
  {
    id: 'lookup-23',
    category: 'lookup',
    tests: 'Vendor lookup',
    turns: [
      {
        user: 'Which company makes Bluebeam Revu?',
        expect: { kind: 'answer', mustCite: [SLUG.bluebeam], mustMention: ['Bluebeam'] },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: vendor Bluebeam, Inc.`,
  },
  {
    id: 'lookup-24',
    category: 'lookup',
    starterRow: 2,
    tests: 'Data on a one-directional native integration',
    turns: [
      {
        user: 'Can I push my Microsoft Project schedule into Autodesk Build?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.msProject, SLUG.autodeskBuild],
          mustMention: [NAME.msProject],
        },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: recjz0ozG1Hvy5qdM (Microsoft Project to Build, native)`,
  },
];
