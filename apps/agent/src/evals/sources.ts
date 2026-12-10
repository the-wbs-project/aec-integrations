/**
 * Where the suite reads a turn's records and usage from.
 *
 * Two other Phase A issues own the real data, and neither has landed:
 *
 * - **AECI-2491, the record list.** "After each answer, the Worker emits the list
 *   of records the lookups returned: type, name, slug, page link." Until it
 *   lands, {@link toolTraceRecords} derives the list from the tool calls the
 *   conversation stream recorded. That is the same evidence AECI-2491 will use
 *   ("the list comes from tool results the Worker saw"), read on our side.
 * - **AECI-2492, the usage record.** Until it lands over HTTP, a live run reads
 *   usage from reply metadata if the agent attaches any ({@link replyMetadataUsage}),
 *   and reports "not reported" when it does not. The dry run reads Flue's own
 *   `turn` events in process, which is what AECI-2492 subscribes to.
 *
 * Wiring either one is a new adapter here plus one line in `mode.ts`. The rest
 * of the suite reads only the two interfaces.
 */
import type { CitedRecord, ToolTrace, TurnTrace, Usage } from './types';

/** Reads the records one turn's answer cites. */
export interface RecordSource {
  readonly name: string;
  records(turn: TurnTrace): CitedRecord[];
}

/** Reads one turn's usage. `null` means the source has none for this turn. */
export interface UsageSource {
  readonly name: string;
  usage(turn: TurnTrace): Usage | null;
}

// ── Records ─────────────────────────────────────────────────────────────────

const SLUG_KEY = /(^|_)slug$|Slug$/;
const MAX_DEPTH = 4;

/** True when a tool's output says it found nothing. */
function foundNothing(output: unknown): boolean {
  return (
    typeof output === 'object' && output !== null && (output as { found?: unknown }).found === false
  );
}

function collectSlugs(value: unknown, depth: number, into: Set<string>): void {
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) collectSlugs(item, depth + 1, into);
    return;
  }
  for (const [key, child] of Object.entries(value)) {
    if (SLUG_KEY.test(key) && typeof child === 'string' && child !== '') into.add(child);
    else collectSlugs(child, depth + 1, into);
  }
}

/** The slugs one tool call looked up and got back. A call that found nothing cites nothing. */
export function slugsFromToolCall(call: ToolTrace): string[] {
  if (call.isError || call.output === undefined || foundNothing(call.output)) return [];
  const slugs = new Set<string>();
  collectSlugs(call.input, 0, slugs);
  collectSlugs(call.output, 0, slugs);
  return [...slugs];
}

/**
 * STUB for AECI-2491. The records are every slug a successful lookup was asked
 * for or returned, in first-seen order. Over-inclusive on purpose: a product
 * page lookup returns its partners' slugs too. That can only make a "must cite"
 * check pass, never fail, so the check stays strict on what was not looked up.
 */
export const toolTraceRecords: RecordSource = {
  name: 'tool-trace (stub until AECI-2491)',
  records(turn) {
    const seen = new Map<string, CitedRecord>();
    for (const call of turn.tools) {
      for (const slug of slugsFromToolCall(call)) {
        if (!seen.has(slug)) seen.set(slug, { slug, type: call.name });
      }
    }
    return [...seen.values()];
  },
};

/**
 * AECI-2491 adapter, ready for when the Worker emits the record list as a
 * `useDataWriter` part. Pass the part name it ships with. Entries without a
 * string `slug` are skipped. Falls back to nothing, not to the trace, so a
 * missing list shows up as a citation failure.
 */
export function replyDataRecords(partName: string): RecordSource {
  return {
    name: `reply data part "${partName}"`,
    records(turn) {
      const out: CitedRecord[] = [];
      for (const write of turn.data[partName] ?? []) {
        const items = Array.isArray(write) ? write : [write];
        for (const item of items) {
          if (typeof item !== 'object' || item === null) continue;
          const { slug, type, name } = item as Record<string, unknown>;
          if (typeof slug !== 'string' || slug === '') continue;
          out.push({
            slug,
            ...(typeof type === 'string' ? { type } : {}),
            ...(typeof name === 'string' ? { name } : {}),
          });
        }
      }
      return out;
    },
  };
}

// ── Usage ───────────────────────────────────────────────────────────────────

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** Accepts a Flue `PromptUsage`-shaped value. Anything else is `null`. Cost may be absent. */
export function toUsage(value: unknown): Usage | null {
  if (typeof value !== 'object' || value === null) return null;
  const v = value as Record<string, unknown>;
  if (!isNumber(v.input) || !isNumber(v.output)) return null;
  const cacheRead = isNumber(v.cacheRead) ? v.cacheRead : 0;
  const cacheWrite = isNumber(v.cacheWrite) ? v.cacheWrite : 0;
  const cost = (typeof v.cost === 'object' && v.cost !== null ? v.cost : {}) as Record<
    string,
    unknown
  >;
  const pick = (key: string) => (isNumber(cost[key]) ? (cost[key] as number) : 0);
  return {
    input: v.input,
    output: v.output,
    cacheRead,
    cacheWrite,
    totalTokens: isNumber(v.totalTokens)
      ? v.totalTokens
      : v.input + v.output + cacheRead + cacheWrite,
    cost: {
      input: pick('input'),
      output: pick('output'),
      cacheRead: pick('cacheRead'),
      cacheWrite: pick('cacheWrite'),
      total: pick('total'),
    },
  };
}

/** Adds usages together. `null` entries are skipped. All `null` gives `null`. */
export function sumUsage(usages: readonly (Usage | null)[]): Usage | null {
  let total: Usage | null = null;
  for (const u of usages) {
    if (!u) continue;
    total ??= {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    };
    total.input += u.input;
    total.output += u.output;
    total.cacheRead += u.cacheRead;
    total.cacheWrite += u.cacheWrite;
    total.totalTokens += u.totalTokens;
    total.cost.input += u.cost.input;
    total.cost.output += u.cost.output;
    total.cost.cacheRead += u.cost.cacheRead;
    total.cost.cacheWrite += u.cost.cacheWrite;
    total.cost.total += u.cost.total;
  }
  return total;
}

/** The usage the driver itself captured (dry run: Flue `turn` events in process). */
export const driverUsage: UsageSource = {
  name: 'Flue turn events (in process)',
  usage: (turn) => turn.usage,
};

/**
 * STUB for AECI-2492 over HTTP. Reads a `PromptUsage`-shaped object at
 * `metadata[key]`, which is where a `useResponseFinish` hook would put it. The
 * key is a guess until AECI-2492 names it; change it in `mode.ts`.
 */
export function replyMetadataUsage(key: string): UsageSource {
  return {
    name: `reply metadata "${key}" (stub until AECI-2492)`,
    usage: (turn) => toUsage(turn.metadata?.[key]),
  };
}
