/**
 * The HTTP gate of the write freeze (AECI-2618, `docs/API_CONTRACTS.md` §4.1b). Runbook:
 * `docs/runbooks/write-freeze.md`.
 *
 * On a frozen tier every write route answers `503 WRITE_FROZEN` with `Retry-After`, before
 * its guard or handler runs. A write route is any method but GET, HEAD and OPTIONS. Reads
 * pass untouched and never read the flag, so a read pays nothing for this gate.
 *
 * The Stripe, Resend and Linear webhooks are POSTs, so they answer 503 too, and each sender
 * retries on its own schedule. A 503 is the right answer for them: a 2xx would tell the
 * sender the event landed when nothing was written.
 *
 * Exempt: {@link WRITE_FREEZE_EXEMPT_POSTS}, the POSTs that write nothing on the request.
 * The three page-view beacons only put a message on the page-view queue, which the operator
 * pauses during a freeze, so the views wait in the queue and land after it. The two admin
 * searches are reads that take their query in the body. A write any of them still attempts
 * is refused by the database guard (`db/write-freeze-guard.ts`), which is the backstop for
 * every path this gate does not see.
 */

import type { MiddlewareHandler } from 'hono';

import type { Env } from './env';
import { readWriteFreeze, WriteFrozenError } from './lib/write-freeze';

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** POST paths that write nothing on the request, so a freeze lets them through. */
export const WRITE_FREEZE_EXEMPT_POSTS: ReadonlySet<string> = new Set([
  // Queue producers (AECI-2260). The page-view queue holds them while delivery is paused.
  '/api/page-views',
  '/api/page-views/turnstile',
  '/api/page-views/browser-evidence',
  // Reads with a body, so an email address never rides the URL (AECI-2423, AECI-1223).
  '/api/admin/users/search',
  '/api/admin/email/sends/search',
]);

/** Refuse every write route with `503 WRITE_FROZEN` while the tier is frozen. */
export function writeFreezeGate(): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const method = c.req.method.toUpperCase();
    if (READ_METHODS.has(method)) return next();
    if (method === 'POST' && WRITE_FREEZE_EXEMPT_POSTS.has(c.req.path)) return next();
    const state = await readWriteFreeze(c.env);
    if (state.frozen) throw new WriteFrozenError(state);
    return next();
  };
}
