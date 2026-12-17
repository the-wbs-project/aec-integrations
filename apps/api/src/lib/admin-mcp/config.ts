/**
 * The admin MCP server's paths, lifetimes and allow-lists (AECI-2574, ADR 0064).
 *
 * MCP is the Model Context Protocol, the standard that lets an AI agent call our tools.
 * This server is for AECi admins only. Tools are added one at a time, as needed.
 *
 * Every path sits under `/api/` so the SSR Worker's `/api/*` passthrough carries it,
 * except the discovery documents, which OAuth clients look for at the host root. The
 * SSR Worker forwards `/.well-known/oauth-*` too (`apps/web/src/server-runtime.ts`).
 */

import type { Env } from '../../env';

export const MCP_PATH = '/api/mcp/admin';
export const AUTHORIZE_PATH = '/api/oauth/authorize';
export const TOKEN_PATH = '/api/oauth/token';
export const REGISTER_PATH = '/api/oauth/register';
export const WELL_KNOWN_OAUTH_PREFIX = '/.well-known/oauth-';

/**
 * The admin consent page the authorize hand-off sends the browser to (Angular), as
 * `/admin/oauth/consent/:handle`. The handle is in the path, not the query: the SSR
 * Worker's sign-in bounce keeps the path and drops every query parameter
 * (`signInReturnPath`), so a signed-out admin comes back to the same request. The
 * handle is not a bearer credential: answering it needs the browser's binding cookie.
 */
export const CONSENT_PAGE_PATH = '/admin/oauth/consent';

/** Access tokens live one hour. Clients refresh them silently. */
export const ACCESS_TOKEN_TTL_S = 60 * 60;

/**
 * A grant lives 24 hours from approval, however often it is refreshed. The admin role
 * is also checked in D1 on every tool call (`auth.ts`), so a demoted admin loses
 * access at once. This bound is for a lost laptop. The cost is one sign-in a day.
 */
export const GRANT_TTL_S = 24 * 60 * 60;

/** Dynamically registered clients expire after 90 days unused. The library default. */
export const CLIENT_REGISTRATION_TTL_S = 90 * 24 * 60 * 60;

/** A consent handle works for ten minutes. Its page data is kept no longer. */
export const CONSENT_VIEW_TTL_S = 600;

/**
 * Where tokens may be sent. Registration is open, so without this anyone could register
 * a client named "Claude" that redirects to their own host, and send an admin the
 * sign-in link. claude.ai and claude.com cover the connectors. api.conductor.build
 * covers Conductor. A loopback address covers Claude Code, Claude Desktop and MCP
 * Inspector. The same list as the review app's server (AECI-2547).
 */
export const ALLOWED_REDIRECT_HOSTS: ReadonlySet<string> = new Set([
  'claude.ai',
  'claude.com',
  'api.conductor.build',
]);

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['localhost', '127.0.0.1', '[::1]']);

/** Whether the server is on for this tier. Only `"true"` turns it on. */
export function adminMcpEnabled(env: Pick<Env, 'ADMIN_MCP_ENABLED'>): boolean {
  return env.ADMIN_MCP_ENABLED === 'true';
}

/** The paths the OAuth provider owns. Everything else goes straight to the Hono app. */
export function isAdminMcpPath(path: string): boolean {
  return (
    path === MCP_PATH ||
    path === AUTHORIZE_PATH ||
    path === TOKEN_PATH ||
    path === REGISTER_PATH ||
    path.startsWith(WELL_KNOWN_OAUTH_PREFIX)
  );
}

/** Whether a client may receive tokens at this redirect URI. */
export function isAllowedRedirectUri(uri: unknown): boolean {
  if (typeof uri !== 'string') return false;
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  if (LOOPBACK_HOSTS.has(host)) return url.protocol === 'http:' || url.protocol === 'https:';
  return url.protocol === 'https:' && ALLOWED_REDIRECT_HOSTS.has(host);
}

/**
 * The origin OAuth metadata is published under. Always https, except on a loopback
 * host: the library refuses plain http anywhere else, and `wrangler dev` can report an
 * http origin.
 */
export function oauthOrigin(requestUrl: string): string {
  const url = new URL(requestUrl);
  const host = url.host.toLowerCase();
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
    ? `${url.protocol}//${host}`
    : `https://${host}`;
}

/** The canonical resource identifier of the MCP endpoint on this origin. */
export function mcpResource(origin: string): string {
  return `${origin}${MCP_PATH}`;
}
