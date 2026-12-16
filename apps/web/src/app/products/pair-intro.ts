/**
 * The direction-framed intro of a pair page with an integration (AECI-340,
 * `docs/STAGE_1_5_SPEC.md` §11.2).
 *
 * Both orientations of a real pair are indexable, so each page must read as its
 * own answer, not a mirror of the other. The intro is built from the page's data,
 * framed from the context product: how many integrations connect the two, of
 * which kinds, and what the context product sends, receives and syncs.
 *
 * The resolver uses it as the meta description and the component renders it as
 * the hero lede. One pure function feeds both, so the two cannot drift.
 *
 * Counting follows `sync_headline` (`toProductPairResponse`): a claim whose
 * `version_status` is `removed`, or which is `refuted`, is left out. A data object
 * is counted once. When it flows one way on one integration and the other way on
 * another, it counts as both ways.
 */
import type { ContextDirection, ProductPairResponse } from '@aeci/shared';

import { mechanismKindLabel } from '../search/mechanism-labels';

/** The intro's sentences, in reading order. Join with a space to render. */
export function pairIntroSentences(pair: ProductPairResponse, locale: string): string[] {
  const context = pair.context_product.name;
  const other = pair.other_product.name;
  const sentences: string[] = [];

  const n = pair.mechanisms.length;
  if (n === 0) return sentences;

  const kinds = [
    ...new Set(pair.mechanisms.map((m) => mechanismKindLabel(m.mechanism_kind)).filter(Boolean)),
  ];
  const kindList = kinds.length
    ? new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(kinds)
    : '';
  if (n === 1) {
    sentences.push(
      kindList
        ? $localize`:@@pair.intro.connects.one.kinds:${context}:context: connects to ${other}:other: through 1 integration: ${kindList}:kinds:.`
        : $localize`:@@pair.intro.connects.one:${context}:context: connects to ${other}:other: through 1 integration.`,
    );
  } else {
    sentences.push(
      kindList
        ? $localize`:@@pair.intro.connects.other.kinds:${context}:context: connects to ${other}:other: through ${n}:count: integrations: ${kindList}:kinds:.`
        : $localize`:@@pair.intro.connects.other:${context}:context: connects to ${other}:other: through ${n}:count: integrations.`,
    );
  }

  const { sends, receives, both } = countFlows(pair);
  if (sends + receives + both > 0) {
    if (sends > 0) sentences.push(sendsSentence(context, other, sends));
    if (receives > 0) sentences.push(receivesSentence(context, other, receives));
    if (both > 0) sentences.push(bothSentence(both));
    return sentences;
  }

  // No counted claims: fall back to the integrations' own directions.
  const direction = mergeDirections(pair.mechanisms.map((m) => m.effective_direction ?? null));
  // Framed from the context product, so the reverse page reads the other way round.
  if (direction === 'outbound') {
    sentences.push(
      $localize`:@@pair.intro.moves.outbound:${context}:context: sends data to ${other}:other:.`,
    );
  } else if (direction === 'inbound') {
    sentences.push(
      $localize`:@@pair.intro.moves.inbound:${context}:context: receives data from ${other}:other:.`,
    );
  } else if (direction === 'both') {
    sentences.push(
      $localize`:@@pair.intro.moves.both:${context}:context: and ${other}:other: sync data both ways.`,
    );
  }
  return sentences;
}

/** The intro as one line, or `''` for an empty pair. */
export function pairIntroText(pair: ProductPairResponse, locale: string): string {
  return pairIntroSentences(pair, locale).join(' ');
}

/**
 * The meta description: the intro's sentences, whole, while they fit `max`. Whole
 * sentences only, so a count is never cut from its noun. When even the first
 * sentence is too long, it is returned whole and `MetaService` cuts it at a word.
 */
export function pairIntroDescription(
  pair: ProductPairResponse,
  locale: string,
  max: number,
): string {
  const sentences = pairIntroSentences(pair, locale);
  let out = sentences[0] ?? '';
  for (const sentence of sentences.slice(1)) {
    const next = `${out} ${sentence}`;
    if (next.length > max) break;
    out = next;
  }
  return out;
}

interface FlowCounts {
  sends: number;
  receives: number;
  both: number;
}

function countFlows(pair: ProductPairResponse): FlowCounts {
  const byObject = new Map<string, ContextDirection>();
  for (const mechanism of pair.mechanisms) {
    for (const claim of mechanism.claims) {
      if (claim.version_status === 'removed' || claim.refuted === true) continue;
      const seen = byObject.get(claim.data_object_slug);
      byObject.set(
        claim.data_object_slug,
        seen === undefined || seen === claim.direction ? claim.direction : 'both',
      );
    }
  }
  const counts: FlowCounts = { sends: 0, receives: 0, both: 0 };
  for (const direction of byObject.values()) {
    if (direction === 'outbound') counts.sends += 1;
    else if (direction === 'inbound') counts.receives += 1;
    else counts.both += 1;
  }
  return counts;
}

function mergeDirections(
  directions: readonly (ContextDirection | null)[],
): ContextDirection | null {
  let merged: ContextDirection | null = null;
  for (const direction of directions) {
    if (direction === null) continue;
    merged = merged === null || merged === direction ? direction : 'both';
  }
  return merged;
}

function sendsSentence(context: string, other: string, count: number): string {
  return count === 1
    ? $localize`:@@pair.intro.sends.one:${context}:context: sends 1 type of data to ${other}:other:.`
    : $localize`:@@pair.intro.sends.other:${context}:context: sends ${count}:count: types of data to ${other}:other:.`;
}

function receivesSentence(context: string, other: string, count: number): string {
  return count === 1
    ? $localize`:@@pair.intro.receives.one:${context}:context: receives 1 type of data from ${other}:other:.`
    : $localize`:@@pair.intro.receives.other:${context}:context: receives ${count}:count: types of data from ${other}:other:.`;
}

function bothSentence(count: number): string {
  return count === 1
    ? $localize`:@@pair.intro.both.one:1 type of data syncs both ways.`
    : $localize`:@@pair.intro.both.other:${count}:count: types of data sync both ways.`;
}
