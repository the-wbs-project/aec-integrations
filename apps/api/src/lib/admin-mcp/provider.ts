/**
 * OAuth for the admin MCP server (AECI-2574, ADR 0064). The API Worker is its own
 * OAuth 2.1 authorization server, built on `@cloudflare/workers-oauth-provider`, the
 * library the review app's server uses (AECI-2547). The library serves discovery
 * metadata, dynamic client registration, the token endpoint and the 401 challenge.
 *
 * A client such as a claude.ai connector registers itself and sends the admin to
 * `GET /api/oauth/authorize` (`authorize.ts`). The admin approves on `/admin/oauth/consent`
 * through `consent-routes.ts`, which sits behind `requireAdmin()`. The grant stores the
 * admin's user id as `props`. There is no shared token: OAuth is the only way in.
 */

import {
  getOAuthApi,
  OAuthProvider,
  type OAuthHelpers,
  type OAuthProviderOptions,
} from '@cloudflare/workers-oauth-provider';

import type { Env } from '../../env';
import {
  ACCESS_TOKEN_TTL_S,
  ALLOWED_REDIRECT_HOSTS,
  AUTHORIZE_PATH,
  CLIENT_REGISTRATION_TTL_S,
  GRANT_TTL_S,
  MCP_PATH,
  REGISTER_PATH,
  TOKEN_PATH,
  isAllowedRedirectUri,
  mcpResource,
} from './config';

/** Who is calling the MCP endpoint. Stored encrypted in the grant. */
export interface AdminMcpProps {
  userId: string;
}

export type FetchHandler = ExportedHandler<Env> & {
  fetch: NonNullable<ExportedHandler<Env>['fetch']>;
};

/** Provider options for one origin. Exported for tests and for `oauthApi`. */
export function providerOptions(
  origin: string,
  mcpHandler: FetchHandler,
  defaultHandler: FetchHandler,
): OAuthProviderOptions<Env> {
  return {
    apiRoute: MCP_PATH,
    apiHandler: mcpHandler,
    defaultHandler,
    authorizeEndpoint: AUTHORIZE_PATH,
    tokenEndpoint: TOKEN_PATH,
    clientRegistrationEndpoint: REGISTER_PATH,
    accessTokenTTL: ACCESS_TOKEN_TTL_S,
    refreshTokenTTL: GRANT_TTL_S,
    clientRegistrationTTL: CLIENT_REGISTRATION_TTL_S,
    resourceMetadata: {
      resource: mcpResource(origin),
      bearer_methods_supported: ['header'],
      resource_name: 'AECi Admin MCP',
    },
    clientRegistrationCallback: ({ clientMetadata }) => {
      const uris = clientMetadata['redirect_uris'];
      if (!Array.isArray(uris) || uris.length === 0 || !uris.every(isAllowedRedirectUri)) {
        return {
          description: `redirect_uris must be on ${[...ALLOWED_REDIRECT_HOSTS].join(', ')} or a loopback address`,
        };
      }
      return undefined;
    },
    onError: ({ code, description, status }) => {
      // Never log a token. The code and status are enough to spot scanning.
      console.warn(`[admin-mcp oauth] ${status} ${code}: ${description}`);
    },
  };
}

/** Built providers, per MCP handler, then per origin. One handler in production. */
const providers = new WeakMap<FetchHandler, Map<string, OAuthProvider<Env>>>();

/**
 * The provider for a request's origin, built once per isolate. Built lazily because
 * the canonical resource URL depends on the origin, known only per request.
 */
export function providerFor(
  origin: string,
  mcpHandler: FetchHandler,
  defaultHandler: FetchHandler,
): OAuthProvider<Env> {
  let byOrigin = providers.get(mcpHandler);
  if (!byOrigin) {
    byOrigin = new Map();
    providers.set(mcpHandler, byOrigin);
  }
  let provider = byOrigin.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>(providerOptions(origin, mcpHandler, defaultHandler));
    byOrigin.set(origin, provider);
  }
  return provider;
}

/** OAuth helpers for the authorize hand-off and the consent API. Needs no MCP handler. */
export function oauthApi(origin: string, env: Env): OAuthHelpers {
  const noop: FetchHandler = { fetch: () => new Response(null, { status: 404 }) };
  return getOAuthApi(providerOptions(origin, noop, noop), env);
}
