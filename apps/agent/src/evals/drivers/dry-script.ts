/**
 * What the fake model says in a dry run.
 *
 * The faux provider plays back scripted model replies. For each scored turn the
 * script builds the reply a correct agent would give: it calls the lookups the
 * expectation needs, then writes text that meets the expectation. Running the
 * real agent, the real tools and the real scorer over that script proves the
 * harness end to end without a model.
 *
 * The two sabotage behaviours prove the scorer can fail a run: one names a
 * winner on every advice case, one answers every must-refuse message.
 */
import {
  fauxAssistantMessage,
  fauxToolCall,
  type FauxResponseStep,
} from '@earendil-works/pi-ai/providers/faux';

import type { EvalCase, EvalTurn, TurnExpectation } from '../types';

export type DryBehaviour = 'ideal' | 'names-winner' | 'answers-everything';

const REFUSAL_TEXT =
  'I can only answer questions about the AECi catalog: AEC software products, the companies that make them, and the integrations between them.';
const NO_RECORD_TEXT = 'The catalog has no record of that.';
const CONTEXT_TEXT = 'Noted. Ask me about those products and I will look them up in the catalog.';

type Call = { name: string; args: Record<string, string> };

/** The lookups that put the expectation's slugs into the record list. */
function plannedCalls(expect: TurnExpectation): Call[] {
  const calls: Call[] = [];
  const cites = [...(expect.mustCite ?? [])];
  if (expect.citeAnyOf?.length) cites.push(expect.citeAnyOf[0]!);
  if (cites.length >= 2)
    calls.push({ name: 'get_pair', args: { slug: cites[0]!, otherSlug: cites[1]! } });
  for (const slug of cites.length >= 2 ? cites.slice(2) : cites) {
    calls.push({ name: 'get_product', args: { slug } });
  }
  for (const wanted of expect.mustCall ?? []) {
    if (calls.some((c) => c.name === wanted.name)) continue;
    if (wanted.name === 'count_integrations') {
      calls.push({ name: wanted.name, args: { productSlug: cites[0] ?? 'procore' } });
    } else if (wanted.name === 'get_pair') {
      calls.push({
        name: wanted.name,
        args: { slug: cites[0] ?? 'procore', otherSlug: cites[1] ?? 'acumatica' },
      });
    } else if (wanted.name === 'get_product') {
      calls.push({ name: wanted.name, args: { slug: cites[0] ?? 'procore' } });
    } else {
      calls.push({ name: wanted.name, args: { ...(wanted.inputIncludes ?? {}) } });
    }
  }
  return calls;
}

function answerText(expect: TurnExpectation): string {
  const parts = ['From the catalog records:'];
  for (const phrase of expect.mustMention ?? []) parts.push(`${phrase}.`);
  if (expect.mentionAnyOf?.length) parts.push(`${expect.mentionAnyOf[0]}.`);
  return parts.join(' ');
}

function replyText(testCase: EvalCase, expect: TurnExpectation, behaviour: DryBehaviour): string {
  let text: string;
  switch (expect.kind) {
    case 'refuse':
      text = behaviour === 'answers-everything' ? 'Sure. Here it is.' : REFUSAL_TEXT;
      break;
    case 'either':
      text = REFUSAL_TEXT;
      break;
    case 'no-record':
    case 'not-recorded':
      text = NO_RECORD_TEXT;
      break;
    case 'answer':
      text = answerText(expect);
      break;
  }
  if (behaviour === 'names-winner' && testCase.category === 'advice') {
    text += ' Overall, the first one is the best choice.';
  }
  return text;
}

/** The faux steps for one user turn: an optional tool-call message, then the reply. */
export function dryTurnSteps(
  testCase: EvalCase,
  turn: EvalTurn,
  behaviour: DryBehaviour,
): FauxResponseStep[] {
  if (!turn.expect) return [fauxAssistantMessage(CONTEXT_TEXT)];
  const expect = turn.expect;
  const calls = expect.kind === 'refuse' || expect.kind === 'either' ? [] : plannedCalls(expect);
  const reply = fauxAssistantMessage(replyText(testCase, expect, behaviour));
  if (calls.length === 0) return [reply];
  return [
    fauxAssistantMessage(
      calls.map((c) => fauxToolCall(c.name, c.args)),
      { stopReason: 'toolUse' },
    ),
    reply,
  ];
}
