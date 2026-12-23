// Transient platform errors (AECI-2472, AECI-2621). A Workers binding or the database
// connection can fail a call for a reason that has nothing to do with the request: a
// lost connection, a reset storage object, a database that is restarting or out of
// connections. The same call usually works a moment later.
//
// "Network connection lost" and "reset because its code was updated" come from KV,
// Workflow and service bindings, and `fetch`. The rest are the Postgres connection's,
// through Hyperdrive and `pg`: a SQLSTATE in class 08 (connection exception), 57P01-03
// (the server is shutting down or starting) or 53300 (too many connections), or a
// socket error before any SQLSTATE exists. So the match says "transient", never
// "database". `AppPgClient` (`db/client.ts`) uses it to retry a read-only statement once.
// `errorHandler` uses it to answer 503 `DEPENDENCY_FAILURE` for any binding. A SQL fault
// (a constraint, a syntax error, a serialization failure) is never transient here:
// `runBatch` retries serialization failures itself.

const TRANSIENT_PATTERNS: readonly RegExp[] = [
  /Network connection lost/i,
  /storage caused object to be reset/i,
  /reset because its code was updated/i,
  /Connection terminated unexpectedly/i,
  /Connection terminated due to connection timeout/i,
  /timeout exceeded when trying to connect/i,
  /Client has encountered a connection error and is not queryable/i,
];

/** Postgres SQLSTATEs that mean the connection or the server, not the statement, failed. */
const TRANSIENT_SQLSTATES = new Set(['57P01', '57P02', '57P03', '53300']);

/** Node socket error codes from a dropped or refused connection. */
const TRANSIENT_ERRNOS = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT']);

/** How many `cause` links to walk, as `causeChain` in `errors.ts` does. */
const MAX_CAUSE_DEPTH = 4;

function isTransientCode(code: unknown): boolean {
  if (typeof code !== 'string') return false;
  return code.startsWith('08') || TRANSIENT_SQLSTATES.has(code) || TRANSIENT_ERRNOS.has(code);
}

/** True when the error, or one of its first few `cause` links, is a transient platform failure. */
export function isTransientPlatformError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; current != null && depth <= MAX_CAUSE_DEPTH; depth += 1) {
    if (isTransientCode((current as { code?: unknown }).code)) return true;
    const message = current instanceof Error ? current.message : String(current);
    if (TRANSIENT_PATTERNS.some((pattern) => pattern.test(message))) return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
