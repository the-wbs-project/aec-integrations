/**
 * `GET /api/oauth/authorize`: the start of an admin MCP sign-in (AECI-2574).
 *
 * The Worker cannot tell here whether the browser holds an admin session, and it does
 * not need to. It validates the request, opens a consent transaction, and redirects to
 * the admin consent page. That page sits behind the admin route guard, so a signed-out
 * visitor signs in first and comes back. The page reads and answers the transaction
 * through `consent-routes.ts`, behind `requireAdmin()`.
 *
 * `beginConsent` sets a short-lived `__Host-` cookie that binds the handle to this
 * browser. A handle copied into another browser does not work.
 */

import {
  AuthorizationError,
  CimdFetchError,
  type ConsentDescription,
} from '@cloudflare/workers-oauth-provider';
import type { AdminOAuthConsentView } from '@aeci/shared';

import type { Env } from '../../env';
import { CONSENT_PAGE_PATH, CONSENT_VIEW_TTL_S, isAllowedRedirectUri, oauthOrigin } from './config';
import { oauthApi } from './provider';

export function consentViewKey(handle: string): string {
  return `admin-mcp-consent-view:${handle}`;
}

export function toConsentView(details: ConsentDescription): AdminOAuthConsentView {
  return {
    client_name: details.clientName,
    client_uri: details.clientUri ?? null,
    redirect_host: details.redirectHost,
    redirect_is_loopback: details.redirectIsLoopback,
  };
}

export async function handleAuthorize(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'GET') {
    return new Response('Method Not Allowed', { status: 405, headers: { Allow: 'GET' } });
  }
  const kv = env.OAUTH_KV;
  if (!kv) return plainError(503, 'The sign-in store is not configured.');
  const oauth = oauthApi(oauthOrigin(request.url), env);
  try {
    const authRequest = await oauth.parseAuthRequest(request);
    // Registration already refuses other hosts. Check again, so a client registered
    // before the allow-list changed cannot use a host it no longer covers. Never
    // redirect to a host we refuse.
    if (!isAllowedRedirectUri(authRequest.redirectUri)) {
      return plainError(400, 'This app sends sign-ins to a host AECi does not allow.');
    }
    // describeConsent first: a failed lookup leaves nothing in KV.
    const details = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);
    await kv.put(consentViewKey(consent.handle), JSON.stringify(toConsentView(details)), {
      expirationTtl: CONSENT_VIEW_TTL_S,
    });
    consent.headers.set('Location', `${CONSENT_PAGE_PATH}/${encodeURIComponent(consent.handle)}`);
    consent.headers.set('Cache-Control', 'no-store');
    return new Response(null, { status: 302, headers: consent.headers });
  } catch (error) {
    // Redirect back to the client only when the library validated its redirect URI.
    if (error instanceof AuthorizationError && error.redirectTo) {
      // Never `Response.redirect`: it sets no `Cache-Control`, and this redirect carries
      // the client's `state`.
      return new Response(null, {
        status: 302,
        headers: { Location: error.redirectTo, 'Cache-Control': 'no-store' },
      });
    }
    if (error instanceof AuthorizationError) return plainError(400, error.description);
    if (error instanceof CimdFetchError) {
      console.warn(`[admin-mcp oauth] client metadata fetch failed: ${error.detail}`);
      return plainError(400, 'This app could not be verified.');
    }
    throw error;
  }
}

function plainError(status: number, message: string): Response {
  // text/plain, so a client-chosen string in the message cannot run as HTML.
  return new Response(`Sign-in failed: ${message}`, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}
