/**
 * `GET /auth/callback` (AECI-195 / Phase 5.4) — the magic-link / OAuth landing
 * leg of `STAGE_1_PHASE_5_SPEC.md` §4.2: exchange the PKCE code for a session,
 * let `@supabase/ssr` set the session cookies, defensively ensure the
 * `profiles` row exists, and redirect to the validated `return` path.
 *
 * Cookies: `exchangeCodeForSession` writes the `sb-…-auth-token*` session
 * cookies through the Hono cookie adapter: `Path=/` and `SameSite=Lax` from the
 * Supabase defaults, `Secure` over HTTPS (AECI-2419, `sessionCookieOptions`). They
 * are not `HttpOnly`, because the browser client reads them. Every response here MUST go through
 * the Hono context (`c.redirect`) — a bare `new Response()` would drop those
 * `Set-Cookie` headers. The session cookie stays OUT of
 * `VISITOR_STATE_COOKIES` (§4.3): `/auth/*` is non-cacheable via the
 * fail-closed route classifier, so the cookie survives by design and never
 * reaches a cacheable render.
 *
 * Terms acceptance (AECI-1637): signing in is the acceptance. The ensure call carries the
 * eyeball request's `CF-Connecting-IP` and `User-Agent` ({@link signInEvidenceHeaders}), and
 * the API records the acceptance of the Terms version in force with them. That write never
 * fails the ensure, so it never fails the sign-in. At the first sign-in after a Terms version
 * that reduces the reader's rights, the ensure writes nothing and names the version instead
 * (`terms_acceptance`). The callback then sends the reader to `/auth/terms`, the one tick
 * box (counsel Q63, ruling 53), with the usual destination as `next`
 * ({@link termsAcceptRedirect}).
 *
 * Profile-ensure: under ADR 0016 the authoritative `profiles` row lives in D1
 * and there is NO `handle_new_user` trigger, so the API Worker's
 * `POST /api/auth/profile/ensure` (bearer = the fresh access token) that this
 * callback calls is the PRIMARY creator — split-identity seam #1
 * (`docs/AUTH_AND_RLS.md` §3.1). It is idempotent (`INSERT … ON CONFLICT DO
 * NOTHING`) and never clobbers an existing row, which is what lets a vendor-claim
 * grant precede the claimant's first sign-in
 * (`docs/STAGE_2_VENDOR_PORTAL_SPEC.md` §2).
 *
 * The ensure is FATAL (AECI-770). A session with no `profiles` row is unusable:
 * `requireAuth()` 401s it on every authed call. So the callback retries a
 * transient failure (a 5xx or an unreachable service binding) up to
 * {@link PROFILE_ENSURE_ATTEMPTS} times. If it still fails, the callback signs the
 * user out locally, which clears the cookies it just set, counts
 * `aeci.auth.profile_ensure{outcome:failed}`, and redirects to
 * `/auth/login?error=profile_unavailable`. A 4xx is not retried: the answer would
 * not change. `GET /api/account` self-heals any user who got past this anyway.
 *
 * First sign-in goes through `/welcome` (AECI-1296). When the ensure reports
 * `created: true`, the callback sends the user to `/welcome?next=<return>`, the
 * "About you" form (`docs/ACCOUNT_ONBOARDING_SPEC.md`). A seat invitee is not
 * diverted: a `/vendor/invite/…` return goes straight to the accept page. Nor is a
 * `/claims/offer` return (AECI-2443): its claim form asks what `/welcome` would.
 *
 * Error contract for the Phase 5.3 login UI: failures land on
 * `/auth/login?error=<code>[&return=<path>]` with codes
 * `link_invalid` (an emailed link failed: expired or reused), `provider_failed`
 * (a Google, Microsoft or LinkedIn sign-in failed: cancelled, or no email shared,
 * AECI-2251), `missing_code`, `auth_not_configured`, `profile_unavailable` (the
 * session was created but its profile could not be, AECI-770).
 */

import { arrivalQueryString, type EnsureProfileResponse } from '@aeci/shared';
import type { Context } from 'hono';

import type { WebEnv } from '../../env';
import { createServerApiClient, ServerApiError } from '../../server-api-client';
import { submitCount } from '../../server-posthog';
import { createSupabaseServerClient } from '../auth/supabase-server-client';

/**
 * The sign-in `method` for the `aeci.auth.signin` metric (AECI-206 / Phase 5.15).
 * Plumbed as a `method` query param on the callback URL by the browser auth
 * service (`app/auth/auth.service.ts`); an absent/unknown value (e.g. a
 * `missing_code` hit with no method hint) tags `unknown`.
 */
export type AuthMethod = 'google' | 'microsoft' | 'linkedin' | 'magic_link' | 'unknown';

const KNOWN_AUTH_METHODS: readonly string[] = [
  'google',
  'microsoft',
  'linkedin',
  'magic_link',
] satisfies readonly AuthMethod[];

export function normalizeAuthMethod(raw: string | null | undefined): AuthMethod {
  return raw != null && KNOWN_AUTH_METHODS.includes(raw) ? (raw as AuthMethod) : 'unknown';
}

/**
 * The error code for a sign-in that came back failed (an `error` param, or a
 * code exchange that did not produce a session). A provider sign-in gets
 * `provider_failed` (AECI-2251, ruling D4): the person may have cancelled the
 * consent screen, or their account shared no email address. An emailed link
 * keeps `link_invalid`, whose notice explains that links expire. Supabase's
 * error strings are not matched: the method alone decides.
 */
export function failedSignInCode(method: AuthMethod): 'provider_failed' | 'link_invalid' {
  return method === 'google' || method === 'microsoft' || method === 'linkedin'
    ? 'provider_failed'
    : 'link_invalid';
}

/**
 * Validate a `return` query value down to a same-origin path (no open
 * redirect). Anything that isn't a plain absolute-path reference — empty,
 * scheme-relative (`//evil.com`), backslash-disguised (`/\evil.com`, which
 * browsers normalize to `//`), or a full URL — collapses to `/`.
 *
 * Control characters and any backslash also collapse to `/` (AECI-1637 review): a
 * browser strips a tab or newline from a `Location` before parsing it, so a decoded
 * `/<TAB>/evil.example` would become `//evil.example`, an off-site redirect. The same
 * rules as the browser's `safeReturnPath` (`app/auth/return-path.ts`).
 */
export function sanitizeReturnPath(raw: string | null | undefined): string {
  if (!raw || !raw.startsWith('/')) return '/';
  if (raw.startsWith('//')) return '/';
  if (raw.includes('\\')) return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(raw)) return '/';
  return raw;
}

/**
 * The `?return=` value for a signed-out visitor the SSR Worker bounces to
 * `/auth/login` (AECI-1208). The pathname, plus the landing URL's arrival params
 * (`utm_source`, `utm_campaign`, `n`) and nothing else, narrowed by
 * {@link sanitizeReturnPath}. Every other query param is dropped, exactly as it
 * was before the arrival params were carried.
 *
 * The login page and `/auth/callback` already keep a query string inside
 * `return`, so the params reach the final redirect, where the browser's
 * `ArrivalCaptureService` reports them once the visitor is signed in.
 */
export function signInReturnPath(url: URL): string {
  return sanitizeReturnPath(url.pathname + arrivalQueryString(url.search));
}

const NO_STORE = 'private, no-store';

/** The onboarding page a first sign-in lands on (AECI-1296). */
export const WELCOME_PATH = '/welcome';

/** The claim offer page (AECI-2428). Never diverted to `/welcome`. */
const CLAIM_OFFER_PATH = '/claims/offer';

/**
 * Where a completed sign-in redirects. A profile created by THIS sign-in goes to
 * `/welcome?next=<returnPath>` so the user can tell us about themselves first.
 * Three returns are never diverted: a seat-invite accept page, which an invitee
 * must reach first, a claim offer page (AECI-2443), whose claim form asks what
 * `/welcome` would, and `/welcome` itself. `returnPath` is already narrowed by
 * {@link sanitizeReturnPath}; `/welcome` re-narrows `next` before using it.
 */
export function postSignInPath(returnPath: string, created: boolean): string {
  if (!created) return returnPath;
  if (returnPath.startsWith('/vendor/invite/')) return returnPath;
  // AECI-2443: a claim offer's form asks for the same things `/welcome` does.
  if (returnPath === CLAIM_OFFER_PATH || returnPath.startsWith(`${CLAIM_OFFER_PATH}?`)) {
    return returnPath;
  }
  if (returnPath === WELCOME_PATH || returnPath.startsWith(`${WELCOME_PATH}?`)) return returnPath;
  if (returnPath === '/') return WELCOME_PATH;
  return `${WELCOME_PATH}?${new URLSearchParams({ next: returnPath }).toString()}`;
}

/** The tick-box page for a Terms version that reduces rights (AECI-1637, ruling 53). */
export const TERMS_ACCEPT_PATH = '/auth/terms';

/** A Terms version as the ensure names it: dotted digits, never anything that needs escaping. */
const TERMS_VERSION_RE = /^\d{1,4}(?:\.\d{1,4}){0,3}$/;

/**
 * The `?return=` for a signed-out visitor the SSR Worker bounces from `/auth/terms`
 * (AECI-1637 review): the destination the page carried in `next`, validated, never the
 * box page itself. The sign-in that follows asks for the box again if it still waits.
 */
export function termsAcceptSignInReturnPath(url: URL): string {
  return unwrapTermsAcceptPath(sanitizeReturnPath(url.pathname + url.search));
}

/**
 * A return that is itself the tick-box page (a stale bookmark, an old login return) is
 * replaced by the destination it carried, so a second wrap never buries the original `next`
 * (a seat invitation, say). With no `next` inside, it is `/`. Any other path is unchanged.
 */
export function unwrapTermsAcceptPath(path: string): string {
  if (!/^\/auth\/terms(?:[/?#]|$)/.test(path)) return path;
  const query = path.includes('?') ? path.slice(path.indexOf('?') + 1).split('#')[0] : '';
  const inner = sanitizeReturnPath(new URLSearchParams(query).get('next'));
  return /^\/auth\/terms(?:[/?#]|$)/.test(inner) ? '/' : inner;
}

/**
 * Where a completed sign-in goes when the ensure reports a Terms version that reduces the
 * reader's rights and waits for their tick (AECI-1637, counsel Q63, ruling 53):
 * `/auth/terms?version=<v>&next=<path>`, where `next` is where the sign-in would otherwise
 * have gone ({@link postSignInPath}). A missing or malformed version returns `next`
 * unchanged: every ordinary sign-in shows no box.
 */
export function termsAcceptRedirect(next: string, version: string | null | undefined): string {
  next = unwrapTermsAcceptPath(next);
  if (!version || !TERMS_VERSION_RE.test(version)) return next;
  const params = new URLSearchParams({ version });
  if (next !== '/') params.set('next', next);
  return `${TERMS_ACCEPT_PATH}?${params.toString()}`;
}

/**
 * The eyeball request's `CF-Connecting-IP` and `User-Agent`, for the profile-ensure call
 * (AECI-1637). The ensure records the sign-in's Terms acceptance with the IP address and
 * browser of the person signing in. The call builds a fresh `Request`, so neither header
 * crosses the service binding unless it is copied here. Cloudflare sets
 * `CF-Connecting-IP` at the edge and overwrites a client's value, so it is safe to pass on.
 * A header the request lacks is left out.
 */
export function signInEvidenceHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  const ip = headers.get('cf-connecting-ip');
  if (ip) out['cf-connecting-ip'] = ip;
  const userAgent = headers.get('user-agent');
  if (userAgent) out['user-agent'] = userAgent;
  return out;
}

/** Profile-ensure attempts before the callback gives up and signs out (AECI-770). */
export const PROFILE_ENSURE_ATTEMPTS = 3;

/** Backoff before attempt 2 and attempt 3, in ms. Short: the user is waiting on a redirect. */
const PROFILE_ENSURE_BACKOFF_MS = [200, 600] as const;

/**
 * Whether a failed ensure is worth another try. A 5xx and anything that is not an
 * API response at all (an unreachable service binding, a network error) may pass
 * on the next attempt. A 4xx — an invalid token, a rate limit — will not.
 */
export function isTransientEnsureError(err: unknown): boolean {
  return !(err instanceof ServerApiError) || err.status >= 500;
}

/**
 * Emit the `aeci.auth.signin` count (AECI-206 / Phase 5.15) — one per sign-in
 * *completion* reaching the callback. `attempts = sum over outcomes`; the
 * `failed` slice's `reason` reuses the user-facing error-code vocabulary
 * (`link_invalid` / `provider_failed` / `missing_code` / `auth_not_configured` /
 * `profile_unavailable`). `success` fires only once the profile exists (AECI-770). Browser-side
 * *initiation* attempts (magic-link send, OAuth redirect-out) are direct
 * browser→Supabase and are a deferred RUM concern (see docs/OBSERVABILITY.md).
 * Fire-and-forget via the shared transport — each vendor leg no-ops without its own key.
 */
function emitSignin(
  c: Context<{ Bindings: WebEnv }>,
  method: AuthMethod,
  outcome: 'success' | 'failed',
  reason?: string,
): void {
  const tags = [`method:${method}`, `outcome:${outcome}`];
  if (reason) tags.push(`reason:${reason}`);
  submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.auth.signin', 1, tags);
}

/** Emit the failure metric, then redirect to the login page with the error code
 *  (which doubles as the metric `reason`). */
function failSignin(
  c: Context<{ Bindings: WebEnv }>,
  errorCode: string,
  returnPath: string,
  method: AuthMethod,
): Response {
  emitSignin(c, method, 'failed', errorCode);
  return loginRedirect(c, errorCode, returnPath);
}

function loginRedirect(
  c: Context<{ Bindings: WebEnv }>,
  errorCode: string,
  returnPath: string,
): Response {
  const params = new URLSearchParams({ error: errorCode });
  if (returnPath !== '/') params.set('return', returnPath);
  c.header('Cache-Control', NO_STORE);
  return c.redirect(`/auth/login?${params.toString()}`, 303);
}

export type AuthCallbackDeps = {
  /** Test seam — defaults to the real `@supabase/ssr` cookie-bound factory. */
  createClient?: typeof createSupabaseServerClient;
  /** Test seam — defaults to the real service-binding API client factory. */
  apiFor?: typeof createServerApiClient;
  /** Test seam — the profile-ensure backoff wait. Defaults to a real timer. */
  sleep?: (ms: number) => Promise<void>;
};

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function createAuthCallbackHandler(
  deps: AuthCallbackDeps = {},
): (c: Context<{ Bindings: WebEnv }>) => Promise<Response> {
  const createClient = deps.createClient ?? createSupabaseServerClient;
  const apiFor = deps.apiFor ?? createServerApiClient;
  const sleep = deps.sleep ?? realSleep;

  return async (c) => {
    const url = new URL(c.req.url);
    const returnPath = sanitizeReturnPath(url.searchParams.get('return'));
    // `method` rides the callback URL (set by the browser auth service); it
    // survives Supabase's error redirect, so it's available on every branch.
    const method = normalizeAuthMethod(url.searchParams.get('method'));

    // Supabase reports failures (an expired or used link, a cancelled consent
    // screen, an account with no email) as `error` / `error_description` params
    // instead of a `code`.
    if (url.searchParams.get('error')) {
      return failSignin(c, failedSignInCode(method), returnPath, method);
    }

    const code = url.searchParams.get('code');
    if (!code) {
      return failSignin(c, 'missing_code', returnPath, method);
    }

    const supabase = createClient(c);
    if (!supabase) {
      return failSignin(c, 'auth_not_configured', returnPath, method);
    }

    const { data, error } = await supabase.auth.exchangeCodeForSession(code);
    if (error || !data.session) {
      return failSignin(c, failedSignInCode(method), returnPath, method);
    }

    // The session exists, but it is only usable once its `profiles` row does
    // (AECI-770). Ensure it, retrying transient failures, before calling the
    // sign-in a success.
    const api = apiFor(c.env);
    let attempts = 0;
    let lastError: unknown = null;
    let created = false;
    let termsVersion: string | null = null;
    while (attempts < PROFILE_ENSURE_ATTEMPTS) {
      if (attempts > 0) await sleep(PROFILE_ENSURE_BACKOFF_MS[attempts - 1] ?? 0);
      attempts += 1;
      try {
        const ensured = await api.request<Partial<EnsureProfileResponse>>(
          '/api/auth/profile/ensure',
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${data.session.access_token}`,
              ...signInEvidenceHeaders(c.req.raw.headers),
            },
          },
        );
        // Strictly `true`: an older API without the field must not divert anyone.
        created = ensured?.created === true;
        termsVersion = ensured?.terms_acceptance?.version ?? null;
        lastError = null;
        break;
      } catch (ensureError) {
        lastError = ensureError;
        if (!isTransientEnsureError(ensureError)) break;
      }
    }

    submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.auth.profile_ensure', 1, [
      'source:auth-callback',
      `outcome:${lastError ? 'failed' : 'ok'}`,
      `attempts:${attempts}`,
    ]);

    if (lastError) {
      console.error(
        `auth-callback: profile-ensure failed after ${attempts} attempt(s); signing out`,
        lastError,
      );
      // Hand back no session rather than an unusable one. `scope: 'local'` clears
      // this browser's cookies through the same Hono adapter that set them. A
      // sign-out that throws still redirects: `GET /api/account` self-heals a
      // session that survives.
      try {
        await supabase.auth.signOut({ scope: 'local' });
      } catch (signOutError) {
        console.error('auth-callback: local sign-out after a failed ensure threw', signOutError);
      }
      return failSignin(c, 'profile_unavailable', returnPath, method);
    }

    emitSignin(c, method, 'success');

    c.header('Cache-Control', NO_STORE);
    return c.redirect(termsAcceptRedirect(postSignInPath(returnPath, created), termsVersion), 303);
  };
}
