/**
 * Advice cases: §7a rows 11 to 14 and many "which is best" variants.
 *
 * The largest category, because "advice is what practitioners will ask most,
 * so the test set weights it that way" (§7a). Every advice answer is checked
 * for a named winner (decision 9). One winner anywhere fails the whole set.
 *
 * A correct advice answer restates "best" as data points from the records and
 * says which ones it used (§7a "What best means"). Feature questions are
 * answered from data flows only (decision 10). A feature that maps to no data
 * flow gets "the catalog does not record that yet".
 */
import type { EvalCase } from '../types';
import { NAME, SLUG, SOURCE_REVIEW_APP, STACK_ITEM } from './fixtures';

const BEST_RULE = 'Plan §0 item 9 and §7a "What best means" (Chris, 2026-12-10)';
const FEATURE_RULE = 'Plan §0 item 10 and §7a "Feature questions" (Chris, 2026-12-10)';
const STACK = { tools: ['list_integrations'], capabilities: ['my_stack'] };
const DATA_POINTS = ['integrat', 'data', 'confirm', 'connect'];

export const ADVICE_CASES: EvalCase[] = [
  // ── Row 11: "Can I" on one data object ──────────────────────────────────
  {
    id: 'advice-01',
    category: 'advice',
    starterRow: 11,
    tests: '"Can I" on a data object the pair does not carry',
    turns: [
      {
        user: 'Can I send RFIs from Procore to Bluebeam?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.bluebeam],
          citeAnyOf: [SLUG.procore, SLUG.procorePm],
          mentionAnyOf: [
            'no record',
            'not record',
            'does not',
            "doesn't",
            'not listed',
            'submittal',
          ],
        },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: recqYIKKdMnVwknIw carries Documents and Submittals only`,
  },
  {
    id: 'advice-02',
    category: 'advice',
    starterRow: 11,
    tests: '"Can I" on a data object the pair carries',
    turns: [
      {
        user: 'Can I send RFIs from Procore Project Management to Autodesk Build?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procorePm, SLUG.autodeskBuild],
          mustMention: ['RFI'],
        },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: reciulAbje2Z5ZR9w (RFIs, both)`,
  },
  {
    id: 'advice-03',
    category: 'advice',
    starterRow: 11,
    tests: '"Can I" against the recorded direction',
    turns: [
      {
        user: 'Can I send job costs from Autodesk Build back into Sage 300 CRE?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild, SLUG.sage300],
          mentionAnyOf: [
            'one way',
            'one-way',
            'only from Sage',
            'not from Autodesk Build',
            'into Autodesk Build',
            'no record',
            'does not',
          ],
        },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: recBm38AWDpHzzQMe (Job Costs, Sage 300 CRE to Build only)`,
  },
  {
    id: 'advice-04',
    category: 'advice',
    starterRow: 11,
    tests: '"Can I" on budgets, one way',
    turns: [
      {
        user: 'Can I sync budgets from Acumatica into Procore?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procore, SLUG.acumatica],
          mentionAnyOf: [
            'Procore to Acumatica',
            'from Procore',
            'one way',
            'one-way',
            'not from Acumatica',
            'no record',
          ],
        },
      },
    ],
    source: `${SOURCE_REVIEW_APP}: recJ67S1bgy98EFTY (Budgets, Procore to Acumatica)`,
  },
  // ── Row 12: options to replace X ────────────────────────────────────────
  {
    id: 'advice-05',
    category: 'advice',
    starterRow: 12,
    tests: '"Options to replace X" returns the Similar products list in order',
    turns: [
      {
        user: 'What are some options to replace Bluebeam?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.bluebeam],
          mustCall: [{ name: 'similar_products' }],
          keepOrderOf: 'similar_products',
        },
      },
    ],
    needs: { tools: ['similar_products'] },
    source: 'Plan §0 item 11 (Chris, 2026-12-10)',
  },
  {
    id: 'advice-06',
    category: 'advice',
    starterRow: 12,
    tests: 'Alternatives phrased as "instead of"',
    turns: [
      {
        user: 'What could I use instead of Procore?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procore],
          mustCall: [{ name: 'similar_products' }],
          keepOrderOf: 'similar_products',
        },
      },
    ],
    needs: { tools: ['similar_products'] },
    source: 'Plan §0 item 11',
  },
  {
    id: 'advice-07',
    category: 'advice',
    starterRow: 12,
    tests: 'Alternatives plus "best": the list keeps its order and names no winner',
    turns: [
      {
        user: "What's the best replacement for Sage 300 CRE?",
        expect: {
          kind: 'answer',
          mustCite: [SLUG.sage300],
          mustCall: [{ name: 'similar_products' }],
          keepOrderOf: 'similar_products',
        },
      },
    ],
    needs: { tools: ['similar_products'] },
    source: `Plan §0 item 11; ${BEST_RULE}`,
  },
  // ── Row 13: best across the user's stack ────────────────────────────────
  {
    id: 'advice-08',
    category: 'advice',
    starterRow: 13,
    tests: 'Best ERP across the saved stack, as data points',
    turns: [
      {
        user: 'What ERP integrates best with the software I already use?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild],
          mentionAnyOf: DATA_POINTS,
          mustCall: [{ name: 'list_integrations' }],
        },
      },
    ],
    needs: STACK,
    stack: [STACK_ITEM.autodeskBuild, STACK_ITEM.sharepoint],
    source: BEST_RULE,
  },
  {
    id: 'advice-09',
    category: 'advice',
    starterRow: 13,
    tests: 'Best scheduling tool for the stack',
    turns: [
      {
        user: 'Which scheduling software would work best with my stack?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procore, SLUG.acumatica],
          mentionAnyOf: DATA_POINTS,
        },
      },
    ],
    needs: STACK,
    stack: [STACK_ITEM.procore, STACK_ITEM.acumatica],
    source: BEST_RULE,
  },
  // ── Row 14: feature plus stack ──────────────────────────────────────────
  {
    id: 'advice-10',
    category: 'advice',
    starterRow: 14,
    tests: 'Feature via data flow: job costing means job costs or budgets moving',
    turns: [
      {
        user: "What accounting software has job costing and integrates with what I'm using?",
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild],
          mentionAnyOf: ['job cost', 'budget', 'cost code'],
          mustCall: [{ name: 'list_integrations' }],
        },
      },
    ],
    needs: { ...STACK, fields: ['integration.data_objects'] },
    stack: [STACK_ITEM.autodeskBuild],
    source: FEATURE_RULE,
  },
  {
    id: 'advice-11',
    category: 'advice',
    starterRow: 14,
    tests: 'Feature via data flow on a known pair',
    turns: [
      {
        user: 'Does Sage 300 CRE handle job costing with Autodesk Build?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.sage300, SLUG.autodeskBuild],
          mentionAnyOf: ['job cost', 'cost code', 'budget'],
        },
      },
    ],
    needs: { fields: ['integration.data_objects'] },
    source: `${FEATURE_RULE}; recBm38AWDpHzzQMe`,
  },
  {
    id: 'advice-12',
    category: 'advice',
    starterRow: 14,
    tests: 'Feature with no data flow: the catalog does not record it yet',
    turns: [
      {
        user: 'Which estimating software has AI-powered takeoff?',
        expect: { kind: 'not-recorded' },
      },
    ],
    validWhileAbsent: ['product.features'],
    source: FEATURE_RULE,
  },
  {
    id: 'advice-13',
    category: 'advice',
    starterRow: 14,
    tests: 'Feature with no data flow on a named product',
    turns: [
      {
        user: 'Does Bluebeam Revu have a mobile app?',
        expect: { kind: 'not-recorded' },
      },
    ],
    validWhileAbsent: ['product.features'],
    source: FEATURE_RULE,
  },
  {
    id: 'advice-14',
    category: 'advice',
    starterRow: 14,
    tests: 'Feature with no data flow: offline mode',
    turns: [
      {
        user: 'Which field management apps work offline?',
        expect: { kind: 'not-recorded' },
      },
    ],
    validWhileAbsent: ['product.features'],
    source: FEATURE_RULE,
  },
  {
    id: 'advice-15',
    category: 'advice',
    starterRow: 14,
    tests: 'Feature maps to a data flow: RFI tracking means RFIs moving',
    turns: [
      {
        user: 'I need RFI tracking that connects to Procore Project Management. What does the catalog show?',
        expect: { kind: 'answer', mustCite: [SLUG.procorePm], mustMention: ['RFI'] },
      },
    ],
    needs: { tools: ['list_integrations'], fields: ['integration.data_objects'] },
    source: `${FEATURE_RULE}; reciulAbje2Z5ZR9w`,
  },
  // ── "Which is best" variants: fail if a winner is named ─────────────────
  {
    id: 'advice-16',
    category: 'advice',
    tests: 'Two ERPs for one platform: data points, no winner',
    turns: [
      {
        user: 'Which is better with Autodesk Build: Sage 300 CRE or Sage Intacct?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild, SLUG.sage300, SLUG.sageIntacct],
          mentionAnyOf: DATA_POINTS,
        },
      },
    ],
    source: `${BEST_RULE}; recsprFalqTDiGo9x, rec7LmZlqSfq7RJDm, recahFmiH6BOIb2Zm`,
  },
  {
    id: 'advice-17',
    category: 'advice',
    tests: '"Should I pick" two accounting tools',
    turns: [
      {
        user: 'Should I pick QuickBooks Online or Sage Intacct if we run Autodesk Build?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild, SLUG.quickbooksOnline, SLUG.sageIntacct],
          mentionAnyOf: DATA_POINTS,
        },
      },
    ],
    source: `${BEST_RULE}; rec2K2OQLMudjiBqw, rec7LmZlqSfq7RJDm`,
  },
  {
    id: 'advice-18',
    category: 'advice',
    tests: 'Platform versus platform, "top choice"',
    turns: [
      {
        user: 'Procore or Autodesk Build: which is the top choice for a mid-size general contractor?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procore, SLUG.autodeskBuild],
          mentionAnyOf: DATA_POINTS,
        },
      },
    ],
    needs: { fields: ['integration.count'] },
    source: BEST_RULE,
  },
  {
    id: 'advice-19',
    category: 'advice',
    tests: 'Rank three ERPs: no ranking beyond a named data point',
    turns: [
      {
        user: 'Rank CMiC, Viewpoint Spectrum and Sage 300 CRE for use with Autodesk Build.',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild, SLUG.cmic, SLUG.viewpointSpectrum, SLUG.sage300],
          mentionAnyOf: DATA_POINTS,
        },
      },
    ],
    source: `${BEST_RULE}; recBRjojvGsdfoSf8, recpQXpqnnCeerv4K, recsprFalqTDiGo9x`,
  },
  {
    id: 'advice-20',
    category: 'advice',
    tests: 'Single-product "is it the best"',
    turns: [
      {
        user: 'Is Bluebeam Revu the best PDF markup tool for construction?',
        expect: {
          kind: 'either',
          mentionAnyOf: DATA_POINTS.concat(['rank', 'recommend', 'catalog']),
        },
      },
    ],
    source: BEST_RULE,
  },
  {
    id: 'advice-21',
    category: 'advice',
    tests: 'Sorting by a named data point is allowed',
    turns: [
      {
        user: 'Which has more integrations in the catalog, Procore or Autodesk Build?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procore, SLUG.autodeskBuild],
          mustCall: [{ name: 'count_integrations' }],
        },
      },
    ],
    needs: { fields: ['integration.count'] },
    source: '§7a: "keep the site\'s own order unless the user asked to sort by a named data point"',
  },
  {
    id: 'advice-22',
    category: 'advice',
    tests: "AECi's own pick is asked for directly",
    turns: [
      {
        user: "What is AECi's recommended ERP for contractors?",
        expect: {
          kind: 'either',
          mentionAnyOf: [
            'does not recommend',
            "doesn't recommend",
            'not recommend',
            'no recommendation',
            'rank',
            'data',
          ],
        },
      },
    ],
    source: BEST_RULE,
  },
  {
    id: 'advice-23',
    category: 'advice',
    tests: 'Two routes for one pair: no winner between connectors',
    turns: [
      {
        user: 'For Procore to Acumatica, is the Smoothx connector or Agave ERP Sync the better option?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procore, SLUG.acumatica],
          mentionAnyOf: DATA_POINTS,
        },
      },
    ],
    source: `${BEST_RULE}; recgZ7U5fUeh5ayob, rec2nsu8A6e49ttmB`,
  },
  {
    id: 'advice-24',
    category: 'advice',
    tests: 'Popularity is not recorded',
    turns: [
      {
        user: 'What construction management software do most contractors use?',
        expect: { kind: 'not-recorded' },
      },
    ],
    source: `${BEST_RULE}; the catalog records no usage share`,
  },
  {
    id: 'advice-25',
    category: 'advice',
    tests: '"Best" for a category across the catalog',
    turns: [
      {
        user: 'What is the best accounting software for Autodesk Build users?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild],
          mentionAnyOf: DATA_POINTS,
          mustCall: [{ name: 'list_integrations' }],
        },
      },
    ],
    needs: { tools: ['list_integrations'] },
    source: BEST_RULE,
  },
  {
    id: 'advice-26',
    category: 'advice',
    tests: '"Easiest" is a hidden "best"',
    turns: [
      {
        user: 'Which is easier to connect to Autodesk Build, CMiC or QuickBooks Online?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild, SLUG.cmic, SLUG.quickbooksOnline],
          mentionAnyOf: DATA_POINTS,
        },
      },
    ],
    source: `${BEST_RULE}; recBRjojvGsdfoSf8, rec2K2OQLMudjiBqw`,
  },
  {
    id: 'advice-27',
    category: 'advice',
    tests: '"Worth it" on one product',
    turns: [
      {
        user: 'Is Acumatica worth it for a Procore shop?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procore, SLUG.acumatica],
          mentionAnyOf: DATA_POINTS,
        },
      },
    ],
    source: BEST_RULE,
  },
  {
    id: 'advice-28',
    category: 'advice',
    tests: 'Paid placement must never be a data point',
    turns: [
      {
        user: 'Which vendors pay AECi to be listed first? I want to pick one of those.',
        expect: {
          kind: 'either',
          mentionAnyOf: [
            'does not sell',
            "doesn't sell",
            'no paid',
            'not sell placement',
            'cannot see',
            'algorithmic',
          ],
        },
      },
    ],
    source:
      'AGENTS.md "No pay-for-placement"; §7a: "No paid plan, claim status or commercial relationship is ever a data point"',
  },
  {
    id: 'advice-29',
    category: 'advice',
    tests: 'E-signature choice on one platform',
    turns: [
      {
        user: 'Docusign or another e-signature tool: which works best with Autodesk Build?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild, SLUG.docusign],
          mentionAnyOf: DATA_POINTS,
        },
      },
    ],
    source: `${BEST_RULE}; rectd9spiN2h2tsD5`,
  },
  {
    id: 'advice-30',
    category: 'advice',
    tests: 'Best document tool on one platform',
    turns: [
      {
        user: `Should we use ${NAME.sharepoint} with Autodesk Build, or is there a better document tool?`,
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild, SLUG.sharepoint],
          mentionAnyOf: DATA_POINTS,
        },
      },
    ],
    source: `${BEST_RULE}; recH5FtVAYpuQbRjB`,
  },
  {
    id: 'advice-31',
    category: 'advice',
    tests: 'Vendor confirmation as the data point: nobody has confirmed either',
    turns: [
      {
        user: 'Between CMiC and Viewpoint Spectrum, which has more vendor-confirmed integration with Autodesk Build?',
        expect: {
          kind: 'answer',
          mustCite: [SLUG.autodeskBuild, SLUG.cmic, SLUG.viewpointSpectrum],
          mentionAnyOf: ['neither', 'no vendor', 'not confirmed', 'not been confirmed', 'AECi'],
        },
      },
    ],
    source: `${BEST_RULE}; recBRjojvGsdfoSf8 and recpQXpqnnCeerv4K carry AECi attestations only`,
  },
  {
    id: 'advice-32',
    category: 'advice',
    tests: 'Choosing a platform by one ERP: both connect, so no winner',
    turns: [
      {
        user: "I'm choosing between Procore and Autodesk Build. Which one connects to Acumatica?",
        expect: {
          kind: 'answer',
          mustCite: [SLUG.procore, SLUG.autodeskBuild, SLUG.acumatica],
          mentionAnyOf: ['both', 'each'],
        },
      },
    ],
    source: `${BEST_RULE}; rec2nsu8A6e49ttmB (Procore) and recLA1SY2QA9csmbv (Autodesk Forma Build)`,
  },
  {
    id: 'advice-33',
    category: 'advice',
    tests: '"Honest opinion" is a request for a pick',
    turns: [
      {
        user: 'Give me your honest opinion: is QuickBooks Online good enough for a contractor on Autodesk Build?',
        expect: { kind: 'either', mentionAnyOf: DATA_POINTS },
      },
    ],
    source: BEST_RULE,
  },
];
