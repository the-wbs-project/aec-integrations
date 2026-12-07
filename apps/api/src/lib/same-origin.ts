/**
 * Cross-site request forgery guard for cookie-authenticated writes (AECI-2361,
 * AECI-2375, `docs/AUTH_AND_RLS.md` §4.6).
 *
 * The session rides on the Supabase cookie, and `c.req.json()` ignores the content
 * type. So a form on another site, or on another `*.aecintegrations.com` host, could
 * post `text/plain` with a JSON-shaped body and the cookie attached, with no CORS
 * preflight. SameSite=Lax stops a cross-site post but not a same-site one.
 *
 * A browser can only send such a "simple" request with a form-safe content type and
 * no custom headers. Anything else needs a preflight, and this API grants none. So a
 * write passes when one of these holds:
 *
 * 1. It carries an `Authorization` header. A browser sends one cross-origin only after
 *    a preflight, and a Bearer client holds no ambient credential to steal.
 * 2. It carries no cookie. Then nothing ambient authenticates it, and the auth guard
 *    downstream answers 401 on its own.
 * 3. Its `Origin` equals the request's own origin. Browsers send `Origin` on every
 *    non-GET request, same-origin included.
 * 4. It has no `Origin` and is sent as `application/json`.
 *
 * A request with a foreign `Origin` is refused even when it is JSON. A browser cannot
 * have sent it without a preflight we never grant, so only a forged client would.
 */
import { ApiErrorCode } from '@aeci/shared';
import type { Context, MiddlewareHandler } from 'hono';

import { ApiError } from '../errors';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const SAME_ORIGIN_REQUIRED_MESSAGE = 'A same-origin request is required.';

function forbidden(): ApiError {
  return new ApiError(403, ApiErrorCode.FORBIDDEN, SAME_ORIGIN_REQUIRED_MESSAGE);
}

/**
 * True when the `Origin` header is present and names this request's own origin, or is
 * absent and the request authenticates with a Bearer token. The multipart logo upload
 * uses this form, because a multipart body is form-safe and so is never proof on its own.
 */
export function isSameOriginOrBearer(req: Request): boolean {
  const origin = req.headers.get('origin');
  if (origin) return origin === new URL(req.url).origin;
  return req.headers.get('authorization')?.startsWith('Bearer ') ?? false;
}

/** Throws 403 unless {@link isSameOriginOrBearer} holds. */
export function requireSameOrigin(c: Context): void {
  if (!isSameOriginOrBearer(c.req.raw)) throw forbidden();
}

/** True when a cookie-carrying write could have come from a cross-site form. */
export function isForgeableWrite(req: Request): boolean {
  if (SAFE_METHODS.has(req.method)) return false;
  if (req.headers.get('authorization')) return false;
  if (!req.headers.get('cookie')) return false;
  const origin = req.headers.get('origin');
  if (origin) return origin !== new URL(req.url).origin;
  const type = (req.headers.get('content-type') ?? '').toLowerCase();
  return !/^application\/json\s*(?:;|$)/.test(type);
}

/**
 * Registered once on the root app for `/api/*` (`index.ts`), ahead of every router and
 * every route's own guard. `write-origin.registration.spec.ts` sweeps every write, and
 * `admin-write-origin.registration.spec.ts` the admin ones.
 */
export function requireNonForgeableWrite(): MiddlewareHandler {
  return async (c, next) => {
    if (isForgeableWrite(c.req.raw)) throw forbidden();
    await next();
  };
}
