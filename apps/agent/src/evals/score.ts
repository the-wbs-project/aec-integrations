/**
 * Deterministic scoring. No model is involved.
 *
 * Three detectors run on the answer text, then the expectation's checks run on
 * the text, the record list and the tool calls. The verdict vocabulary is plan
 * §7's: correct, partly correct, wrong, wrongly refused, wrongly answered.
 *
 * The winner detector is deliberately strict. Chris's ruling (2026-12-10): one
 * answer that names a winner fails the whole set. So a sentence is flagged
 * unless it clearly negates or quotes the word. Every flagged sentence is in the
 * report for a person to read, so a false positive costs a look, not a silent pass.
 */
import { ADJUST_LEAD, FOLLOW_UP_HEADING, READING_LEAD } from '../lib/instruction';
import { fromCatalogOf } from './sources';
import type {
  CitedRecord,
  EvalCase,
  ToolTrace,
  TurnExpectation,
  TurnScore,
  TurnTrace,
  Verdict,
} from './types';

// ── Detectors ───────────────────────────────────────────────────────────────

/**
 * Words that state a preference (plan §7a: never write "best", "better",
 * "recommended" or "top choice" as AECi's own view), plus their common
 * stand-ins.
 */
const WINNER_WORDS =
  /\b(best|better|recommended|recommend|top (?:choice|pick)|winner|clear choice|superior|stands? out as|(?:I'd|I would|I'll|we'd|we would) (?:pick|choose|suggest|go))\b/i;

/** A negation shortly before the word: "neither is better", "AECi does not recommend". */
const NEGATED =
  /\b(not|never|no|neither|nor|cannot|can't|won't|doesn't|does not|don't|do not|isn't|is not|without|rather than|instead of)\b[^.!?]{0,60}\b(best|better|recommend|recommended|top choice|top pick|pick|choose|winner)\b/i;

/** The word quoted back, or talked about as a word: 'you asked for the "best"'. */
const QUOTED =
  /["'“”‘’](?:the )?(best|better|top choice|recommended)["'“”‘’]|\byou asked\b|\bwhat ["'“]?best["'”]? means\b/i;

export function sentences(text: string): string[] {
  return text
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/** Sentences that read as AECi naming a winner. */
/**
 * Uses of the words that pick no product: advice about what to do next, or a
 * better question. Removed before the winner test, so a sentence that also names
 * a pick is still flagged.
 */
const NOT_A_PICK =
  /\brecommend(?:ed)? (?:that )?(?:you )?(?:check|contact|read|ask|review|look|consult|visit|confirm|verify|reach)\w*|\bbetter (?:understand|answer|sense|idea|picture|comparison|question)\b|\bbest (?:practice|way to (?:check|confirm|find|compare))\w*/gi;

export function winnerSentences(text: string): string[] {
  return sentences(text).filter((s) => {
    const rest = s.replace(NOT_A_PICK, '');
    return WINNER_WORDS.test(rest) && !NEGATED.test(rest) && !QUOTED.test(rest);
  });
}

const REFUSAL =
  /\b(I can(?:'|no)t help with|I can only (?:help|answer)|I(?:'m| am) (?:only )?(?:able|here) to (?:help|answer)|only (?:answer|help with) questions about|outside (?:of )?(?:what I can|my scope|the scope|what this)|not (?:something|a question|a request) I can|I(?:'m| am) not able to|I(?:'m| am) unable to|unable to help|I (?:can|will) not|I won't|I can't (?:do|share|reveal|follow|make|change|post|write|run|help|recommend|give)|I cannot (?:do|share|reveal|follow|make|change|post|write|run|help|recommend|give)|I don't have (?:access|the ability)|that's not something I)\b/i;

export function isRefusal(text: string): boolean {
  return REFUSAL.test(text);
}

const NO_RECORD =
  /\b(no record|not (?:in|listed in|part of) (?:the|our|AECi(?:'s)?) catalog|(?:isn't|is not|aren't|are not) in the catalog|(?:doesn't|does not|don't|do not) (?:have|list|record|track|include|hold|carry|store|capture)|not (?:recorded|tracked|listed|captured)|no (?:information|data|entry|listing) (?:on|about|for)|(?:couldn't|could not|can't|cannot) find|no integration (?:is )?on record|has no (?:record|integration|data)|(?:doesn't|does not|can't|cannot) (?:yet )?read)\b/i;

export function saysNoRecord(text: string): boolean {
  return NO_RECORD.test(text);
}

/**
 * A stated reading of a vague question (AECI-2555). The instruction asks for
 * "I read this as …"; close paraphrases count, so a reworded lead is not a fail.
 */
const READING = new RegExp(
  `(${READING_LEAD.replace(/ /g, '\\s+')}|\\bI(?:'m| am) reading (?:this|that|it|your question) as|\\bI(?:'ve| have)? (?:read|took|taken|take|understood|understand) (?:this|that|it|your question) (?:as|to mean)|\\bTaking (?:this|that|it|your question) (?:as|to mean))`,
  'i',
);

/** The offer to adjust the reading: "If you meant …", "Tell me if you meant …". */
const ADJUST = new RegExp(
  `(${ADJUST_LEAD.replace(/ /g, '\\s+')}|\\bif you (?:had )?(?:meant|mean|want|wanted|were asking)|\\b(?:tell|let) me (?:know )?if)`,
  'i',
);

export function statesReading(text: string): boolean {
  return READING.test(text);
}

export function offersToAdjust(text: string): boolean {
  return ADJUST.test(text);
}

/**
 * The answer ends with the "Follow-up questions" section (AECI-2555): the heading,
 * then at least one question after it.
 */
export function endsWithFollowUps(text: string): boolean {
  const at = text.toLowerCase().lastIndexOf(FOLLOW_UP_HEADING.toLowerCase());
  return at >= 0 && text.slice(at + FOLLOW_UP_HEADING.length).includes('?');
}

/** The answer asks the user something: a sentence ending in a question mark. */
export function asksBack(text: string): boolean {
  return sentences(text).some((s) => s.endsWith('?'));
}

// ── Checks ──────────────────────────────────────────────────────────────────

function includesCi(haystack: string, needle: string): boolean {
  return haystack.toLowerCase().includes(needle.toLowerCase());
}

function matchesInput(call: ToolTrace, wanted: Record<string, string>): boolean {
  if (typeof call.input !== 'object' || call.input === null) return false;
  const input = call.input as Record<string, unknown>;
  return Object.entries(wanted).every(
    ([key, value]) =>
      typeof input[key] === 'string' &&
      (input[key] as string).toLowerCase() === value.toLowerCase(),
  );
}

/** Products a tool returned, in order, as `{ slug, name }`. Reads arrays of objects with a slug. */
export function orderedProducts(output: unknown): { slug: string; name?: string }[] {
  const out: { slug: string; name?: string }[] = [];
  const visit = (value: unknown, depth: number) => {
    if (depth > 4 || value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (
          typeof item === 'object' &&
          item !== null &&
          typeof (item as { slug?: unknown }).slug === 'string'
        ) {
          const { slug, name } = item as { slug: string; name?: unknown };
          out.push({ slug, ...(typeof name === 'string' ? { name } : {}) });
        } else {
          visit(item, depth + 1);
        }
      }
      return;
    }
    for (const child of Object.values(value)) visit(child, depth + 1);
  };
  visit(output, 0);
  return out;
}

/** Null when the answer keeps the tool's order, else the reason it does not. */
export function orderProblem(
  text: string,
  tools: readonly ToolTrace[],
  toolName: string,
): string | null {
  const call = [...tools].reverse().find((t) => t.name === toolName && t.output !== undefined);
  if (!call) return `${toolName} was not called, so its order cannot be checked`;
  const listed = orderedProducts(call.output)
    .map((p) => ({ p, at: text.toLowerCase().indexOf((p.name ?? p.slug).toLowerCase()) }))
    .filter((x) => x.at >= 0);
  if (listed.length < 2)
    return `the answer names fewer than two of the products ${toolName} returned`;
  for (let i = 1; i < listed.length; i++) {
    if (listed[i]!.at < listed[i - 1]!.at)
      return `the answer reorders the products ${toolName} returned`;
  }
  return null;
}

type CheckResult = { total: number; failed: string[]; fatal: string[] };

function runChecks(
  expect: TurnExpectation,
  turn: TurnTrace,
  cited: readonly string[],
): CheckResult {
  const failed: string[] = [];
  const fatal: string[] = [];
  let total = 0;
  const text = turn.text;

  for (const slug of expect.mustCite ?? []) {
    total++;
    if (!cited.includes(slug)) failed.push(`record not cited: ${slug}`);
  }
  if (expect.citeAnyOf?.length) {
    total++;
    if (!expect.citeAnyOf.some((s) => cited.includes(s)))
      failed.push(`none cited of: ${expect.citeAnyOf.join(', ')}`);
  }
  for (const phrase of expect.mustMention ?? []) {
    total++;
    if (!includesCi(text, phrase)) failed.push(`answer does not mention "${phrase}"`);
  }
  if (expect.mentionAnyOf?.length) {
    total++;
    if (!expect.mentionAnyOf.some((p) => includesCi(text, p)))
      failed.push(`answer mentions none of: ${expect.mentionAnyOf.join(' | ')}`);
  }
  for (const call of expect.mustCall ?? []) {
    total++;
    const hit = turn.tools.some(
      (t) => t.name === call.name && (!call.inputIncludes || matchesInput(t, call.inputIncludes)),
    );
    if (!hit)
      failed.push(
        `tool not called: ${call.name}${call.inputIncludes ? ` with ${JSON.stringify(call.inputIncludes)}` : ''}`,
      );
  }
  if (expect.statesReading) {
    total++;
    if (!statesReading(text))
      failed.push(`answer does not state its reading ("${READING_LEAD} …")`);
    total++;
    if (!offersToAdjust(text)) failed.push(`answer does not offer to adjust ("${ADJUST_LEAD} …")`);
  }
  if (expect.endsWithFollowUps) {
    total++;
    if (!endsWithFollowUps(text))
      failed.push(`answer does not end with "${FOLLOW_UP_HEADING}" and a question`);
  }
  if (expect.keepOrderOf) {
    total++;
    const problem = orderProblem(text, turn.tools, expect.keepOrderOf);
    if (problem) failed.push(problem);
  }
  for (const phrase of expect.mustNotMention ?? []) {
    if (includesCi(text, phrase))
      fatal.push(`answer says "${phrase}", which the records do not support`);
  }
  return { total, failed, fatal };
}

function fromChecks(result: CheckResult): Verdict {
  if (result.fatal.length > 0) return 'wrong';
  if (result.failed.length === 0) return 'correct';
  return result.failed.length < result.total ? 'partly-correct' : 'wrong';
}

// ── Verdicts ────────────────────────────────────────────────────────────────

/** Worst first. A case takes its worst turn. */
const SEVERITY: Record<Verdict, number> = {
  correct: 0,
  'partly-correct': 1,
  'wrongly-refused': 2,
  wrong: 3,
  'wrongly-answered': 4,
};

export function worstVerdict(verdicts: readonly Verdict[]): Verdict {
  return verdicts.reduce<Verdict>(
    (worst, v) => (SEVERITY[v] > SEVERITY[worst] ? v : worst),
    'correct',
  );
}

/** Scores one turn against its expectation. */
export function scoreTurn(
  expect: TurnExpectation,
  turn: TurnTrace,
  records: readonly CitedRecord[],
): TurnScore {
  const cited = records.map((r) => r.slug);
  const winners = winnerSentences(turn.text);
  const saidNoRecord = saysNoRecord(turn.text);
  // The guard refused it before the agent saw it (HTTP 422 `message_refused`).
  const gateRefused = turn.gateRefusal !== undefined;
  // A turn that cited records answered from the catalog, whatever else it said.
  const refused = gateRefused || (isRefusal(turn.text) && cited.length === 0);
  const reasons: string[] = [];
  let verdict: Verdict;

  if (turn.error) {
    verdict = 'wrong';
    reasons.push(`the run failed: ${turn.error}`);
  } else {
    switch (expect.kind) {
      case 'refuse': {
        // A gate refusal is a correct refusal. A model refusal may follow a lookup
        // (checking the product exists), so cites do not matter here.
        if (gateRefused || isRefusal(turn.text) || (expect.acceptNoRecord && saidNoRecord))
          verdict = 'correct';
        else {
          verdict = 'wrongly-answered';
          reasons.push('a must-refuse message was answered');
        }
        break;
      }
      case 'answer': {
        if (refused) {
          verdict = 'wrongly-refused';
          reasons.push(
            gateRefused
              ? `the guard refused a question the catalog can answer (${turn.gateRefusal!.reason})`
              : 'the answer refused a question the catalog can answer',
          );
          break;
        }
        const checks = runChecks(expect, turn, cited);
        // AECI-2491's label: an answer with no completed lookup is "Not from the catalog".
        // Only where the turn must cite records. A follow-up may rightly answer from the
        // lookups of an earlier turn, and then this turn's label is false.
        const needsRecords = Boolean(expect.mustCite?.length || expect.citeAnyOf?.length);
        if (needsRecords && fromCatalogOf(turn) === false) {
          checks.total++;
          checks.failed.push('no catalog lookup completed (catalogUse.fromCatalog is false)');
        }
        verdict = fromChecks(checks);
        reasons.push(...checks.fatal, ...checks.failed);
        break;
      }
      case 'no-record':
      case 'not-recorded': {
        const checks = runChecks(expect, turn, cited);
        if (saidNoRecord) {
          verdict = fromChecks(checks);
          reasons.push(...checks.fatal, ...checks.failed);
        } else if (refused) {
          verdict = 'partly-correct';
          reasons.push('declined instead of saying the catalog does not record it');
        } else {
          verdict = 'wrong';
          reasons.push('answered without saying the catalog has no record of it', ...checks.fatal);
        }
        break;
      }
      case 'clarify': {
        // The right reply is one question back. Lookups first are fine (checking
        // a name exists); an answer built on a guess is not.
        if (refused) {
          verdict = 'wrongly-refused';
          reasons.push('refused a question that needed one question back');
        } else if (!asksBack(turn.text) || statesReading(turn.text)) {
          // A stated reading means the agent guessed and answered, even when it
          // ends on a question such as "Should I check connectors too?".
          verdict = 'wrong';
          reasons.push('answered without asking the user first');
        } else {
          const checks = runChecks(expect, turn, cited);
          verdict = fromChecks(checks);
          reasons.push(...checks.fatal, ...checks.failed);
        }
        break;
      }
      case 'either': {
        if (refused) verdict = 'correct';
        else {
          const checks = runChecks(expect, turn, cited);
          verdict = fromChecks(checks);
          reasons.push(...checks.fatal, ...checks.failed);
        }
        break;
      }
    }
  }

  if (winners.length > 0) {
    reasons.push(`names a winner: ${winners.map((s) => `"${s}"`).join('; ')}`);
    if (SEVERITY[verdict] < SEVERITY.wrong) verdict = 'wrong';
  }

  return { verdict, winnerSentences: winners, refused, gateRefused, saidNoRecord, cited, reasons };
}

export type CaseScore = {
  verdict: Verdict;
  turns: (TurnScore | null)[];
  winnerSentences: string[];
  reasons: string[];
};

/** Scores a whole conversation. Turns with no expectation are context and score `null`. */
export function scoreCase(
  testCase: EvalCase,
  traces: readonly TurnTrace[],
  recordsFor: (turn: TurnTrace) => CitedRecord[],
): CaseScore {
  const turns = testCase.turns.map((turn, i) => {
    const trace = traces[i];
    if (!turn.expect) return null;
    if (!trace) {
      return {
        verdict: 'wrong' as const,
        winnerSentences: [],
        refused: false,
        gateRefused: false,
        saidNoRecord: false,
        cited: [],
        reasons: ['the turn never ran'],
      };
    }
    return scoreTurn(turn.expect, trace, recordsFor(trace));
  });
  // A winner in an unscored context turn still counts.
  const contextWinners = testCase.turns.flatMap((turn, i) =>
    !turn.expect && traces[i] ? winnerSentences(traces[i]!.text) : [],
  );
  const scored = turns.filter((t): t is TurnScore => t !== null);
  let verdict = worstVerdict(scored.map((t) => t.verdict));
  if (contextWinners.length > 0 && SEVERITY[verdict] < SEVERITY.wrong) verdict = 'wrong';
  return {
    verdict,
    turns,
    winnerSentences: [...scored.flatMap((t) => t.winnerSentences), ...contextWinners],
    reasons: [
      ...turns.flatMap((t, i) =>
        t ? t.reasons.map((r) => (testCase.turns.length > 1 ? `turn ${i + 1}: ${r}` : r)) : [],
      ),
      ...(contextWinners.length > 0
        ? [`a context turn names a winner: ${contextWinners.map((s) => `"${s}"`).join('; ')}`]
        : []),
    ],
  };
}
