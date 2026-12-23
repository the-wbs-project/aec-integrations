/**
 * In-Worker authentication for the agent Worker's routes, defense in depth on top
 * of the edge Cloudflare Access gate (so a direct origin hit can't bypass it).
 * Two accepted credentials, fail-closed to 403 otherwise:
 *
 *   1. Cloudflare Access JWT in `Cf-Access-Jwt-Assertion` (the normal browser
 *      path — the edge injects it on every request to the gated host), verified
 *      against the team JWKS with the `AECi Non-Prod` app's AUD (mirrors the
 *      Supabase-JWT verification in apps/api `lib/user-auth.ts`).
 *   2. An optional `Authorization: Bearer <TOOL_TOKEN>` shared secret (constant-
 *      time), for curl/CI/local-dev where the Access assertion isn't present.
 *
 * The UI page itself isn't gated here (the edge Access gates it; it carries no
 * secrets) — only the mutating `/api/*` routes are.
 *
 * Every non-GET request also has to look like it came from this Worker's own
 * page (AECI-2422), checked before either credential. The browser sends the
 * Access cookie on a POST from any site, and sibling `*.thewbsproject.workers.dev`
 * Workers count as the same site, so SameSite alone does not stop them. Two rules:
 *
 *   - An `Origin` header, when sent, must equal this request's own origin. A
 *     browser always sends it on a POST. curl and CI send none and pass.
 *   - The body must be declared `application/json`. A cross-site form can only
 *     send the three CORS-safe types, so a forged form post fails here even if
 *     the `Origin` check were ever loosened.
 */
import { timingSafeEqual } from '@aeci/shared/timing-safe-equal';
import type { MiddlewareHandler } from 'hono';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

import type { Env } from './env';

export type AccessVariables = {
  /** Who authenticated: the Access email, or `tool-token`. For op logging. */
  operator: string;
};

function extractBearer(header: string | undefined): string | null {
  if (!header) return null;
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) return null;
  return token;
}

/** One remote JWKS per team domain, shared across requests in this isolate. */
const jwksByTeam = new Map<string, JWTVerifyGetKey>();
function teamJwks(teamDomain: string): JWTVerifyGetKey {
  let keySet = jwksByTeam.get(teamDomain);
  if (!keySet) {
    keySet = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`));
    jwksByTeam.set(teamDomain, keySet);
  }
  return keySet;
}

function teamConfigured(teamDomain: string | undefined): teamDomain is string {
  return !!teamDomain && !teamDomain.startsWith('REPLACE_WITH_');
}

/** Verify a Cloudflare Access JWT and return the user's email (or `access-user`).
 * Throws on any failure (signature, expiry, issuer, audience). */
export async function verifyAccessJwt(
  token: string,
  teamDomain: string,
  aud: string,
  getKey?: JWTVerifyGetKey,
): Promise<string> {
  const { payload } = await jwtVerify(token, getKey ?? teamJwks(teamDomain), {
    issuer: `https://${teamDomain}`,
    audience: aud,
  });
  return typeof payload['email'] === 'string' ? payload['email'] : 'access-user';
}

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The rejection for a non-GET request that did not come from this Worker's own
 * page, or `null` when it may proceed (AECI-2422). */
export function crossSiteRejection(
  method: string,
  requestUrl: string,
  origin: string | undefined,
  contentType: string | undefined,
): { status: 403 | 415; code: string; message: string } | null {
  if (SAFE_METHODS.has(method.toUpperCase())) return null;
  if (origin !== undefined && origin !== new URL(requestUrl).origin) {
    return {
      status: 403,
      code: 'CROSS_SITE_REQUEST',
      message: "Requests must come from this tool's own page",
    };
  }
  const mediaType = (contentType ?? '').split(';')[0]?.trim().toLowerCase();
  if (mediaType !== 'application/json') {
    return {
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
      message: 'Send the request with content-type: application/json',
    };
  }
  return null;
}

/** Hono middleware gating the mutating routes. Sets `c.get('operator')`. */
export function requireAccess(): MiddlewareHandler<{
  Bindings: Env;
  Variables: AccessVariables;
}> {
  return async (c, next) => {
    const env = c.env;

    // 0. Same-origin JSON only for anything that is not a read (AECI-2422).
    const rejected = crossSiteRejection(
      c.req.method,
      c.req.url,
      c.req.header('Origin'),
      c.req.header('Content-Type'),
    );
    if (rejected) {
      return c.json({ error: { code: rejected.code, message: rejected.message } }, rejected.status);
    }

    // 1. Shared-secret bearer (curl / CI / local dev).
    const bearer = extractBearer(c.req.header('Authorization'));
    if (env.TOOL_TOKEN && bearer && timingSafeEqual(bearer, env.TOOL_TOKEN)) {
      c.set('operator', 'tool-token');
      return next();
    }

    // 2. Cloudflare Access JWT (the normal browser path).
    const assertion = c.req.header('Cf-Access-Jwt-Assertion');
    if (assertion && teamConfigured(env.ACCESS_TEAM_DOMAIN) && env.ACCESS_AUD) {
      try {
        const email = await verifyAccessJwt(assertion, env.ACCESS_TEAM_DOMAIN, env.ACCESS_AUD);
        c.set('operator', email);
        return next();
      } catch {
        // fall through to 403 — fail closed, leak nothing
      }
    }

    return c.json(
      {
        error: { code: 'FORBIDDEN', message: 'Cloudflare Access (or a valid tool token) required' },
      },
      403,
    );
  };
}
