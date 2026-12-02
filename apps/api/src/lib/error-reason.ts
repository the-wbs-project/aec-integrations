/**
 * One short, readable line for an error a scheduled job records (AECI-2326).
 *
 * ─── Why `error.message` alone is not enough ────────────────────────────────
 *
 * Drizzle wraps every failed statement in an error whose message is the SQL and
 * then a `params:` dump of every bound value. The driver's own error, which says
 * what went wrong (`D1_ERROR: …`, `SQLITE_BUSY`, a reset connection), is one link
 * down on `error.cause`. A `job_runs` detail carries a ~20 KB JSON param, so the
 * message alone filled the PostHog log attribute and the real cause never showed.
 * That hid the cause of every `aeci.job_runs.write_failed` up to 2026-12-02.
 *
 * So this puts the cause chain first, keeps the failed statement for context,
 * drops the params dump, and caps the whole line. Never throws.
 */

/** The longest line {@link errorReason} returns. */
export const ERROR_REASON_MAX_CHARS = 600;

/** The longest slice of the failed statement kept beside its cause. */
const STATEMENT_MAX_CHARS = 200;

/** How many `cause` links to follow. A rogue or cyclic chain cannot hang this. */
const MAX_CAUSE_DEPTH = 4;

function messageText(value: unknown): string {
  if (value instanceof Error) return value.message;
  try {
    return String(value);
  } catch {
    return 'unprintable error';
  }
}

/** The message without Drizzle's trailing `params:` dump. */
function withoutParams(message: string): string {
  const at = message.indexOf('\nparams:');
  return (at === -1 ? message : message.slice(0, at)).trim();
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * `"<deepest cause>: <next cause> [during: <statement>]"` when the error has a
 * cause chain, else the message without its params dump. Collapsed to one line.
 */
export function errorReason(error: unknown): string {
  try {
    const top = withoutParams(messageText(error));
    const causes: string[] = [];
    const seen = new Set<unknown>([error]);
    let current: unknown = (error as { cause?: unknown } | null)?.cause;
    while (current != null && !seen.has(current) && causes.length < MAX_CAUSE_DEPTH) {
      seen.add(current);
      const text = withoutParams(messageText(current));
      if (text && !causes.includes(text) && text !== top) causes.push(text);
      current = (current as { cause?: unknown } | null)?.cause;
    }
    const line =
      causes.length > 0
        ? `${causes.reverse().join(': ')} [during: ${clip(top, STATEMENT_MAX_CHARS)}]`
        : top;
    return clip(line.replace(/\s+/g, ' ').trim() || 'unknown error', ERROR_REASON_MAX_CHARS);
  } catch {
    return 'unknown error';
  }
}
