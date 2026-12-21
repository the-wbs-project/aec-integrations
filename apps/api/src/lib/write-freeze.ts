/**
 * The write freeze (AECI-2618, ADR 0065 §2.5 item 3). Runbook: `docs/runbooks/write-freeze.md`.
 *
 * **The switch.** One KV key, `ops:write-freeze`, in the tier's `TAXONOMY_KV` namespace. Present
 * means frozen; deleted means not. An operator flips it with `wrangler kv key put` or
 * `wrangler kv key delete` (`pnpm --filter @aeci/api ops:write-freeze`), so it changes
 * without a deploy. Wrangler `vars` and secrets cannot do that: changing either uploads a
 * new Worker version. A D1 settings row cannot either: the freeze refuses the write that
 * would lift it, and the cutover replaces the database it would live in. KV is outside both.
 * `TAXONOMY_KV` is reused because every tier already binds it, so no namespace has to be
 * created (`docs/environments.md` "KV namespaces").
 *
 * The value is optional JSON: `{ "reason": "...", "retry_after_seconds": 300 }`. Any other
 * non-empty value still freezes, with the defaults. Delete the key to lift the freeze.
 *
 * **What a read costs.** Only a write asks. The HTTP gate asks on non-GET requests, the
 * database guard asks before a write statement, the queue consumer and the cron inline
 * path ask once per invocation. A read request never reads the flag. Each isolate keeps
 * the answer for {@link WRITE_FREEZE_CACHE_MS}, so a busy isolate reads KV about six times
 * a minute. KV's own edge cache adds up to 60 s, so a flip takes up to about 70 s to reach
 * every isolate. The runbook waits 90 s.
 *
 * **When KV fails.** The read fails open: not frozen, with a warning. A KV blip must not
 * take every write on the tier down. The cost is that a write can slip through during the
 * freeze while KV is failing, which the cutover's row-count check would catch.
 */

import { ApiErrorCode } from '@aeci/shared';

import type { Env } from '../env';
import { ApiError } from '../errors';

/** The flag's key in `TAXONOMY_KV`. */
export const WRITE_FREEZE_KEY = 'ops:write-freeze';

/** How long one isolate trusts its last read of the flag. */
export const WRITE_FREEZE_CACHE_MS = 10_000;

/** `Retry-After` and the queue retry delay when the flag names none. */
export const DEFAULT_WRITE_FREEZE_RETRY_AFTER_SECONDS = 300;

/** The longest delay a Queues `retry()` accepts (12 hours). Caps `retry_after_seconds`. */
export const MAX_WRITE_FREEZE_RETRY_AFTER_SECONDS = 43_200;

export interface WriteFreezeState {
  frozen: boolean;
  /** Whole seconds. Sent as `Retry-After`, and used as the queue retry delay. */
  retryAfterSeconds: number;
  /** The operator's note from the flag, for logs. */
  reason?: string;
}

const NOT_FROZEN: WriteFreezeState = Object.freeze({
  frozen: false,
  retryAfterSeconds: DEFAULT_WRITE_FREEZE_RETRY_AFTER_SECONDS,
});

/** Read the flag's raw KV value. Absent or blank is not frozen; anything else is frozen. */
export function parseWriteFreeze(raw: string | null | undefined): WriteFreezeState {
  if (raw === null || raw === undefined || raw.trim() === '') return NOT_FROZEN;
  let retryAfterSeconds = DEFAULT_WRITE_FREEZE_RETRY_AFTER_SECONDS;
  let reason: string | undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      const seconds = record.retry_after_seconds;
      if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 1) {
        retryAfterSeconds = Math.min(Math.ceil(seconds), MAX_WRITE_FREEZE_RETRY_AFTER_SECONDS);
      }
      if (typeof record.reason === 'string') reason = record.reason.slice(0, 200);
    }
  } catch {
    // Not JSON. The operator still wrote a value, so the tier is frozen with the defaults.
  }
  return { frozen: true, retryAfterSeconds, ...(reason === undefined ? {} : { reason }) };
}

interface CachedRead {
  state: WriteFreezeState;
  expiresAt: number;
}

/** Keyed by the namespace object, so each test's fake KV starts cold. */
let cache = new WeakMap<KVNamespace, CachedRead>();
const inFlight = new WeakMap<KVNamespace, Promise<WriteFreezeState>>();

/** Forget every cached read. Tests only. */
export function resetWriteFreezeCacheForTests(): void {
  cache = new WeakMap();
}

/**
 * The cached state, or `undefined` when this isolate has to ask KV. Synchronous, so the
 * database guard adds no `await` to a write while the answer is fresh.
 */
function cachedWriteFreeze(
  env: Pick<Env, 'TAXONOMY_KV'>,
  now: number,
): WriteFreezeState | undefined {
  const kv = env.TAXONOMY_KV;
  if (!kv) return NOT_FROZEN;
  const hit = cache.get(kv);
  return hit && hit.expiresAt > now ? hit.state : undefined;
}

async function fetchWriteFreeze(kv: KVNamespace, now: number): Promise<WriteFreezeState> {
  let state: WriteFreezeState;
  try {
    state = parseWriteFreeze(await kv.get(WRITE_FREEZE_KEY));
  } catch (error) {
    console.warn({
      message: 'aeci.write_freeze.read_failed',
      reason: error instanceof Error ? error.message : String(error),
    });
    state = NOT_FROZEN;
  }
  cache.set(kv, { state, expiresAt: now + WRITE_FREEZE_CACHE_MS });
  return state;
}

/** Is this tier in a write freeze? Cached per isolate for {@link WRITE_FREEZE_CACHE_MS}. */
export async function readWriteFreeze(
  env: Pick<Env, 'TAXONOMY_KV'>,
  now: number = Date.now(),
): Promise<WriteFreezeState> {
  const cached = cachedWriteFreeze(env, now);
  if (cached) return cached;
  const kv = env.TAXONOMY_KV as KVNamespace;
  // One KV read per isolate at a time, however many writes ask at once.
  let pending = inFlight.get(kv);
  if (!pending) {
    pending = fetchWriteFreeze(kv, now).finally(() => inFlight.delete(kv));
    inFlight.set(kv, pending);
  }
  return pending;
}

/**
 * The 503 a frozen tier answers. An `ApiError`, so `errorHandler()` renders it with
 * `Retry-After` when it reaches a handler unwrapped. Drizzle wraps a failed query in a
 * `DrizzleQueryError` whose `cause` is this error, so `errorHandler()` also looks for it
 * down the cause chain ({@link findWriteFrozenError}).
 */
export class WriteFrozenError extends ApiError {
  constructor(state: Pick<WriteFreezeState, 'retryAfterSeconds'>) {
    super(503, ApiErrorCode.WRITE_FROZEN, 'Writes are paused for maintenance. Try again later.', {
      retryAfterSeconds: state.retryAfterSeconds,
    });
    this.name = 'WriteFrozenError';
  }
}

/** The {@link WriteFrozenError} in `error` or its `cause` chain, or null. */
export function findWriteFrozenError(error: unknown): WriteFrozenError | null {
  let current: unknown = error;
  for (let depth = 0; current != null && depth < 6; depth += 1) {
    if (current instanceof WriteFrozenError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * A check the database guard runs before each write statement. Returns `undefined` when
 * the cached answer is "not frozen" (no `await` added), throws when it is "frozen", and
 * returns a promise only when this isolate has to read KV.
 */
export function writeFreezeCheck(env: Pick<Env, 'TAXONOMY_KV'>): () => Promise<void> | undefined {
  return () => {
    const cached = cachedWriteFreeze(env, Date.now());
    if (cached) {
      if (cached.frozen) throw new WriteFrozenError(cached);
      return undefined;
    }
    return readWriteFreeze(env).then((state) => {
      if (state.frozen) throw new WriteFrozenError(state);
    });
  };
}
