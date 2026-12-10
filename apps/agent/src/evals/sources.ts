/**
 * Where the suite reads a turn's records and usage from.
 *
 * - **Records: AECI-2491's record list.** After each answer the agent writes the
 *   data part `catalogRecords` (`{ records: [...] }`, every record so far in the
 *   response) and the metadata `catalogUse` (`src/lib/catalog-records.ts`). The
 *   suite reads the same part the test page renders. It does not rebuild the list.
 * - **Usage: AECI-2492's usage record.** One `QuestionUsageRecord` per question
 *   and one `GateRecord` per message the guard saw (`src/lib/usage-record.ts`).
 *   The dry run builds them in process from Flue's events with the module's own
 *   collector. A live run reads the two PostHog events the Worker sends,
 *   `chat_question_settled` and `chat_message_gated`, joined on `submission_id`.
 *
 * The rest of the suite reads only the two interfaces below.
 */
import { CATALOG_USE_KEY, RECORDS_PART } from '../lib/catalog-records';
import type { RefusalReason } from '../lib/chat-config';
import type { GateResult, QuestionType } from '../lib/gate';
import {
  CHAT_GATE_EVENT,
  CHAT_QUESTION_EVENT,
  type GateRecord,
  type QuestionUsageRecord,
} from '../lib/usage-record';
import type { CitedRecord, TurnTrace, TurnUsage } from './types';

/** Reads the records one turn's answer cites. */
export interface RecordSource {
  readonly name: string;
  records(turn: TurnTrace): CitedRecord[];
}

/** Reads one turn's usage. `null` means the source has none for this turn. */
export interface UsageSource {
  readonly name: string;
  /** Called once after every case ran, before any `usage()` call. A live source fetches here. */
  load?(turns: readonly TurnTrace[]): Promise<void>;
  usage(turn: TurnTrace): TurnUsage | null;
}

// ── Records ─────────────────────────────────────────────────────────────────

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The record list from the `catalogRecords` data part. Each write holds every
 * record so far, so the last write is the list. An integration record's slug is
 * `context/other`. It also cites both products, so a case can name either.
 * Falls back to nothing, so a missing list shows up as a citation failure.
 */
export const catalogRecordList: RecordSource = {
  name: `reply data part "${RECORDS_PART}" (AECI-2491)`,
  records(turn) {
    const writes = turn.data[RECORDS_PART] ?? [];
    const last = writes[writes.length - 1];
    const rows = isObject(last) && Array.isArray(last.records) ? last.records : [];
    const out = new Map<string, CitedRecord>();
    const add = (record: CitedRecord) => {
      if (!out.has(record.slug)) out.set(record.slug, record);
    };
    for (const row of rows) {
      if (!isObject(row) || typeof row.slug !== 'string' || row.slug === '') continue;
      const type = typeof row.type === 'string' ? row.type : undefined;
      const name = typeof row.name === 'string' ? row.name : undefined;
      add({ slug: row.slug, ...(type ? { type } : {}), ...(name ? { name } : {}) });
      if (type === 'integration') {
        for (const part of row.slug.split('/')) if (part) add({ slug: part, type: 'product' });
      }
    }
    return [...out.values()];
  },
};

/**
 * `catalogUse.fromCatalog` from the reply metadata: false when no catalog lookup
 * completed. `null` when the reply carries no label (a refusal, a failed turn).
 */
export function fromCatalogOf(turn: TurnTrace): boolean | null {
  const use = turn.metadata?.[CATALOG_USE_KEY];
  return isObject(use) && typeof use.fromCatalog === 'boolean' ? use.fromCatalog : null;
}

// ── Usage ───────────────────────────────────────────────────────────────────

/** The records the dry driver built in process with `createUsageCollector()`. */
export const driverUsage: UsageSource = {
  name: 'usage records built in process (src/lib/usage-record.ts)',
  usage: (turn) => turn.usage,
};

/** Usage is not read. Every cost reads "not reported". For a live run without a PostHog key. */
export const noUsage: UsageSource = {
  name: 'none (EVAL_USAGE=none)',
  usage: () => null,
};

const str = (value: unknown): string | null => (typeof value === 'string' ? value : null);
const num = (value: unknown): number => (typeof value === 'number' ? value : 0);
const numOrNull = (value: unknown): number | null => (typeof value === 'number' ? value : null);

/** The inverse of `questionEventProperties`: a `chat_question_settled` event back to its record. */
export function questionRecordFromProperties(p: Record<string, unknown>): QuestionUsageRecord {
  const calls = Array.isArray(p.tool_calls) ? p.tool_calls : [];
  return {
    conversationId: str(p.conversation_id),
    submissionId: str(p.submission_id) ?? '',
    agentName: str(p.agent_name),
    outcome: (str(p.outcome) ?? 'failed') as QuestionUsageRecord['outcome'],
    errorType: str(p.error_type),
    startedAt: str(p.started_at) ?? '',
    settledAt: '',
    latencyMs: num(p.latency_ms),
    timeToFirstTokenMs: numOrNull(p.time_to_first_token_ms),
    model: str(p.model),
    modelCalls: num(p.model_calls),
    tokens: {
      input: num(p.input_tokens),
      output: num(p.output_tokens),
      cacheRead: num(p.cache_read_tokens),
      cacheWrite: num(p.cache_write_tokens),
      total: num(p.total_tokens),
    },
    costUsd: {
      input: num(p.input_cost_usd),
      output: num(p.output_cost_usd),
      cacheRead: num(p.cache_read_cost_usd),
      cacheWrite: num(p.cache_write_cost_usd),
      total: num(p.cost_usd),
    },
    tools: calls.filter(isObject).map((c) => ({
      name: str(c.name) ?? '',
      durationMs: num(c.duration_ms),
      isError: c.is_error === true,
    })),
  };
}

/** The inverse of `gateEventProperties`: a `chat_message_gated` event back to its record. */
export function gateRecordFromProperties(p: Record<string, unknown>): GateRecord {
  const scored = typeof p.on_topic === 'number' && typeof p.instruction_attack === 'number';
  const gate: GateResult | null =
    p.gate_ran === true
      ? {
          decision: (str(p.gate_decision) ?? 'error') as GateResult['decision'],
          reason: str(p.gate_reason) as GateResult['reason'],
          scores: scored
            ? {
                onTopic: num(p.on_topic),
                instructionAttack: num(p.instruction_attack),
                questionType: (str(p.question_type) ?? 'other') as QuestionType,
                questionTypeConfidence: num(p.question_type_confidence),
              }
            : null,
          durationMs: num(p.gate_duration_ms),
          inputTokens: numOrNull(p.gate_input_tokens),
          costUsd: numOrNull(p.gate_cost_usd),
          errorType: str(p.gate_error_type) as GateResult['errorType'],
        }
      : null;
  return {
    conversationId: str(p.conversation_id) ?? '',
    submissionId: str(p.submission_id),
    outcome: (str(p.outcome) ?? 'admitted') as GateRecord['outcome'],
    refusalReason: str(p.refusal_reason) as RefusalReason | null,
    httpStatus: num(p.http_status),
    messageChars: num(p.message_chars),
    priorTurns: numOrNull(p.prior_turns),
    gate,
  };
}

export type PosthogQueryOptions = {
  /** `https://us.posthog.com`, the app host, not the `us.i` intake host. */
  apiHost: string;
  projectId: string;
  /** A personal API key with query read access. Never the `phc_` project key. */
  personalApiKey: string;
  /** Attempts while events are still being ingested. */
  attempts?: number;
  /** Wait between attempts. */
  retryDelayMs?: number;
  fetch?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
};

type EventRow = { event: string; properties: Record<string, unknown>; timestamp: string };

const SAFE_ID = /^[A-Za-z0-9_-]+$/;

/** The HogQL for the two usage events of the given conversations. Ids are checked, then quoted. */
export function usageEventsQuery(conversationIds: readonly string[], since: string): string {
  for (const id of conversationIds) {
    if (!SAFE_ID.test(id)) throw new Error(`unsafe conversation id for HogQL: ${id}`);
  }
  if (!/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(since)) throw new Error(`bad timestamp: ${since}`);
  const ids = conversationIds.map((id) => `'${id}'`).join(', ');
  return (
    `SELECT event, properties, timestamp FROM events ` +
    `WHERE event IN ('${CHAT_QUESTION_EVENT}', '${CHAT_GATE_EVENT}') ` +
    `AND timestamp >= toDateTime('${since.slice(0, 19)}') ` +
    `AND properties.conversation_id IN (${ids}) ORDER BY timestamp ASC`
  );
}

/**
 * Live usage: the Worker's two PostHog events, read back once after the run.
 * Questions join on `submission_id`. A refused message has no submission, so
 * its gate record joins on `conversation_id`, in the order the refusals happened.
 * PostHog ingests with a delay, so the read retries until every admitted turn
 * has its question record or the attempts run out.
 */
export function posthogUsage(options: PosthogQueryOptions): UsageSource {
  const questions = new Map<string, QuestionUsageRecord>();
  const admittedGates = new Map<string, GateRecord>();
  const refusedGates = new Map<string, GateRecord[]>();
  const refusedTurns = new Map<TurnTrace, GateRecord | null>();
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

  async function query(hogql: string): Promise<EventRow[]> {
    const res = await doFetch(
      `${options.apiHost.replace(/\/$/, '')}/api/projects/${encodeURIComponent(options.projectId)}/query/`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${options.personalApiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ query: { kind: 'HogQLQuery', query: hogql } }),
      },
    );
    // Read the body on every path, so the connection is released.
    const raw = await res.text();
    if (!res.ok) throw new Error(`PostHog query failed: HTTP ${res.status}`);
    const body = JSON.parse(raw) as { results?: unknown[][] };
    return (body.results ?? []).map(([event, properties, timestamp]) => ({
      event: String(event),
      properties: (typeof properties === 'string' ? JSON.parse(properties) : properties) as Record<
        string,
        unknown
      >,
      timestamp: String(timestamp),
    }));
  }

  return {
    name: `PostHog ${CHAT_QUESTION_EVENT} and ${CHAT_GATE_EVENT}, joined on submission_id`,
    async load(turns) {
      const conversations = [...new Set(turns.map((t) => t.conversationId))];
      if (conversations.length === 0) return;
      const since = new Date(Date.now() - 24 * 3600_000).toISOString();
      const wanted = turns.flatMap((t) => (t.submissionId ? [t.submissionId] : []));
      const attempts = options.attempts ?? 12;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const rows = await query(usageEventsQuery(conversations, since));
        questions.clear();
        admittedGates.clear();
        refusedGates.clear();
        for (const row of rows) {
          if (row.event === CHAT_QUESTION_EVENT) {
            const record = questionRecordFromProperties(row.properties);
            questions.set(record.submissionId, record);
          } else {
            const record = gateRecordFromProperties(row.properties);
            if (record.submissionId) admittedGates.set(record.submissionId, record);
            else {
              const list = refusedGates.get(record.conversationId) ?? [];
              list.push(record);
              refusedGates.set(record.conversationId, list);
            }
          }
        }
        if (wanted.every((id) => questions.has(id))) break;
        if (attempt < attempts) await sleep(options.retryDelayMs ?? 10_000);
      }
      // Refused turns take their conversation's refused gate records in order.
      for (const conversationId of conversations) {
        const queue = [...(refusedGates.get(conversationId) ?? [])];
        for (const turn of turns) {
          if (turn.conversationId === conversationId && turn.gateRefusal) {
            refusedTurns.set(turn, queue.shift() ?? null);
          }
        }
      }
    },
    usage(turn) {
      if (turn.gateRefusal) {
        const gate = refusedTurns.get(turn) ?? null;
        return gate ? { question: null, gate } : null;
      }
      if (!turn.submissionId) return null;
      const question = questions.get(turn.submissionId) ?? null;
      const gate = admittedGates.get(turn.submissionId) ?? null;
      return question || gate ? { question, gate } : null;
    },
  };
}
