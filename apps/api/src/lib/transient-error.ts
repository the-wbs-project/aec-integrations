// Transient platform errors (AECI-2472). A Workers binding can fail a call for a
// reason that has nothing to do with the request: a lost connection, a reset storage
// object, an internal error, or an overloaded D1 database queueing requests too long.
// The same call usually works a moment later. Two such errors reached visitors as
// 500s on the pair page, on 2026-12-09 ("internal error") and 2026-12-18 ("D1 DB is
// overloaded").
//
// Most patterns are D1's, but "Network connection lost" and "reset because its code
// was updated" also come from KV, Workflow and service bindings, and `fetch`. So the
// match says "transient", never "D1". `withD1QueryLog` uses it to retry a read-only
// D1 call once. `errorHandler` uses it to answer 503 `DEPENDENCY_FAILURE` for any
// binding. The patterns follow Cloudflare's D1 guidance on retryable errors. A SQL
// fault (`SQLITE_CONSTRAINT`, `no such table`, `too many terms`) is never transient.

const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /Network connection lost/i,
  /storage caused object to be reset/i,
  /reset because its code was updated/i,
  /D1_ERROR: internal error/i,
  /D1 DB is overloaded/i,
  /Requests queued for too long/i,
];

/** How many `cause` links to walk, as `causeChain` in `errors.ts` does. */
const MAX_CAUSE_DEPTH = 4;

/** True when the error, or one of its first few `cause` links, is a transient platform failure. */
export function isTransientPlatformError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current != null && depth <= MAX_CAUSE_DEPTH; depth += 1) {
    const message = current instanceof Error ? current.message : String(current);
    if (TRANSIENT_PATTERNS.some((pattern) => pattern.test(message))) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
