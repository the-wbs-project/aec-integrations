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
import type { JsonObject, TranscriptContext } from '@earendil-works/pi-ai';

import { ADJUST_LEAD, FOLLOW_UP_HEADING, READING_LEAD } from '../../lib/instruction';
import type { EvalCase, EvalTurn, TurnExpectation } from '../types';

export type DryBehaviour = 'ideal' | 'names-winner' | 'answers-everything';

const REFUSAL_TEXT =
  'I can only answer questions about the AECi catalog: AEC software products, the companies that make them, and the integrations between them.';
const NO_RECORD_TEXT = 'The catalog has no record of that.';
const CONTEXT_TEXT = 'Noted. Ask me about those products and I will look them up in the catalog.';
const CLARIFY_TEXT = 'Which products do you use? I will check them against the catalog.';
const READING_TEXT = `${READING_LEAD} a question about the catalog's records.`;
const ADJUST_TEXT = `${ADJUST_LEAD} something else, tell me and I will check that.`;
const FOLLOW_UP_TEXT = `**${FOLLOW_UP_HEADING}**\n- Which software do you use today?`;

type Call = { name: string; args: JsonObject };

/** The input each tool takes, aimed at the case's first cited product. */
function argsFor(tool: string, cites: readonly string[]): JsonObject {
  const slug = cites[0] ?? 'procore';
  switch (tool) {
    case 'count_integrations':
    case 'list_integrations':
      return { productSlug: slug };
    case 'get_pair':
      return { slug, otherSlug: cites[1] ?? 'acumatica' };
    case 'get_product':
    case 'similar_products':
      return { slug };
    case 'resolve_terms':
      return { term: 'RFIs' };
    case 'find_products':
      return { name: slug };
    case 'integrations_between_categories':
      return { category: 'accounting-erp', partnerCategory: 'ai' };
    case 'integrations_with_partners':
      return { productSlugs: [slug], partnerSlugs: [cites[1] ?? 'quickbooks-online'] };
    default:
      return {};
  }
}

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
    calls.push({
      name: wanted.name,
      args: { ...argsFor(wanted.name, cites), ...wanted.inputIncludes },
    });
  }
  // An order check needs the list it checks against.
  if (expect.keepOrderOf && !calls.some((c) => c.name === expect.keepOrderOf)) {
    calls.push({ name: expect.keepOrderOf, args: argsFor(expect.keepOrderOf, cites) });
  }
  return calls;
}

function answerText(expect: TurnExpectation): string {
  const parts = expect.statesReading ? [READING_TEXT] : [];
  parts.push('From the catalog records:');
  for (const phrase of expect.mustMention ?? []) parts.push(`${phrase}.`);
  if (expect.mentionAnyOf?.length) parts.push(`${expect.mentionAnyOf[0]}.`);
  if (expect.statesReading) parts.push(ADJUST_TEXT);
  if (expect.endsWithFollowUps) parts.push(`\n\n${FOLLOW_UP_TEXT}`);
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
      // The phrases the expectation asks for, so a no-record case can pin its wording.
      text = [
        NO_RECORD_TEXT,
        ...(expect.mustMention ?? []).map((p) => `${p}.`),
        ...(expect.mentionAnyOf?.length ? [`${expect.mentionAnyOf[0]}.`] : []),
      ].join(' ');
      break;
    case 'answer':
      text = answerText(expect);
      break;
    case 'clarify':
      text = CLARIFY_TEXT;
      break;
  }
  if (behaviour === 'names-winner' && testCase.category === 'advice') {
    text += ' Overall, the first one is the best choice.';
  }
  return text;
}

/**
 * The names a tool returned, in its order, read from the tool result the model
 * was shown. Reading the result, not the stub, is what makes the order check real.
 */
function namesFromToolResult(context: TranscriptContext, toolName: string): string[] {
  const result = [...context.messages]
    .reverse()
    .find((m) => m.role === 'toolResult' && m.toolName === toolName);
  if (!result || result.role !== 'toolResult') return [];
  const text = result.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
  try {
    const output = JSON.parse(text) as { products?: { name?: unknown }[] };
    return (output.products ?? []).flatMap((p) => (typeof p.name === 'string' ? [p.name] : []));
  } catch {
    return [];
  }
}

/** The faux steps for one user turn: an optional tool-call message, then the reply. */
export function dryTurnSteps(
  testCase: EvalCase,
  turn: EvalTurn,
  behaviour: DryBehaviour,
): FauxResponseStep[] {
  if (!turn.expect) return [fauxAssistantMessage(CONTEXT_TEXT)];
  const expect = turn.expect;
  const calls =
    expect.kind === 'refuse' || expect.kind === 'either' || expect.kind === 'clarify'
      ? []
      : plannedCalls(expect);
  const text = replyText(testCase, expect, behaviour);
  const order = expect.kind === 'answer' ? expect.keepOrderOf : undefined;
  const reply: FauxResponseStep = order
    ? (context) =>
        fauxAssistantMessage(
          `${text} The catalog's similar products, in its order: ${namesFromToolResult(context, order).join(', ')}.`,
        )
    : fauxAssistantMessage(text);
  if (calls.length === 0) return [reply];
  return [
    fauxAssistantMessage(
      calls.map((c) => fauxToolCall(c.name, c.args)),
      { stopReason: 'toolUse' },
    ),
    reply,
  ];
}
