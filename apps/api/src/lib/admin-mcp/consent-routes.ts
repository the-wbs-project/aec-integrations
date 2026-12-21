/**
 * `/api/admin/oauth/consent`: the admin MCP consent page's API (AECI-2574, ADR 0064).
 * Mounted after `requireAdmin()`, so every call carries a verified session of an AECi
 * admin. That is the whole authorization rule: an admin can sign an MCP client in as
 * themselves, and nobody else can.
 *
 *   GET  ?handle=…                          → `AdminOAuthConsentView`, what to show
 *   POST { handle, decision: approve|deny } → `{ redirect_to }` for the browser
 *
 * The handle alone is not enough. `approveConsent` and `denyConsent` also require the
 * `__Host-` binding cookie that `GET /api/oauth/authorize` set in this browser, and each
 * handle works once.
 *
 * An approval writes one `admin_mcp.grant_approved` audit row before the grant is made,
 * so the record exists even if the grant write fails. It names the admin and the
 * client, never a token.
 */

import {
  AdminOAuthConsentDecisionSchema,
  AdminOAuthConsentResultSchema,
  AdminOAuthConsentViewSchema,
  ApiErrorCode,
  type AdminOAuthConsentResult,
  type AdminOAuthConsentView,
} from '@aeci/shared';
import type { AuditLogEntry } from '@aeci/shared/audit-log';
import { AuthorizationError } from '@cloudflare/workers-oauth-provider';
import type { Context } from 'hono';

import { getDb } from '../../db/client';
import type { Env } from '../../env';
import { ApiError } from '../../errors';
import { json } from '../../http';
import { auditInsert } from '../audit';
import type { AuthzVariables } from '../authz';
import { validateResponseInDev, type DbFactory } from '../handler-utils';
import { forwardAuditBatch } from '../moderation-forward';
import { consentViewKey } from './authorize';
import { adminMcpEnabled, oauthOrigin } from './config';
import { oauthApi, type AdminMcpProps } from './provider';
import { runBatch } from '../../db/batch';

type AdminContext = Context<{ Bindings: Env; Variables: AuthzVariables }>;

export const ADMIN_MCP_AUDIT_SOURCE = 'admin-mcp';
export const ADMIN_MCP_GRANT_APPROVED_ACTION = 'admin_mcp.grant_approved';

function consentStore(c: AdminContext): KVNamespace {
  // Off on this tier: the page has nothing to answer.
  if (!adminMcpEnabled(c.env)) throw new ApiError(404, ApiErrorCode.NOT_FOUND, 'Route not found');
  const kv = c.env.OAUTH_KV;
  if (!kv) {
    throw new ApiError(
      503,
      ApiErrorCode.DEPENDENCY_FAILURE,
      'The sign-in store is not configured.',
    );
  }
  return kv;
}

function invalidConsent(oauthError: string): ApiError {
  return new ApiError(
    400,
    ApiErrorCode.OAUTH_CONSENT_INVALID,
    'This sign-in request has expired or was opened in another browser. Start again from the app.',
    { details: { oauth_error: oauthError } },
  );
}

/** `GET /api/admin/oauth/consent?handle=…`. */
export function createAdminOAuthConsentViewHandler(): (c: AdminContext) => Promise<Response> {
  return async (c) => {
    const kv = consentStore(c);
    const handle = c.req.query('handle') ?? '';
    if (!handle) throw invalidConsent('missing_handle');
    const view = await kv.get<AdminOAuthConsentView>(consentViewKey(handle), 'json');
    if (!view) throw invalidConsent('expired');
    validateResponseInDev(c.env, () => AdminOAuthConsentViewSchema.parse(view));
    return json(view);
  };
}

/** `POST /api/admin/oauth/consent`. */
export function createAdminOAuthConsentDecisionHandler(
  dbFor: DbFactory = getDb,
): (c: AdminContext) => Promise<Response> {
  return async (c) => {
    const kv = consentStore(c);
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new ApiError(400, ApiErrorCode.MALFORMED_REQUEST, 'Request body is not valid JSON');
    }
    const { handle, decision } = AdminOAuthConsentDecisionSchema.parse(raw);
    const session = c.get('auth');
    const oauth = oauthApi(oauthOrigin(c.req.url), c.env);

    let redirectTo: string;
    let headers: Headers;
    try {
      if (decision === 'deny') {
        const denied = await oauth.denyConsent(c.req.raw, handle);
        redirectTo = denied.redirectTo;
        headers = denied.headers;
      } else {
        const approved = await oauth.approveConsent(c.req.raw, handle);
        const clientId = approved.request.clientId;
        const audit: AuditLogEntry = {
          actorId: session.userId,
          actorType: 'admin',
          action: ADMIN_MCP_GRANT_APPROVED_ACTION,
          entityType: 'oauth_client',
          entityId: clientId,
          metadata: { source: ADMIN_MCP_AUDIT_SOURCE, scope: approved.request.scope },
        };
        const { db } = dbFor(c.env);
        await runBatch(db, [auditInsert(db, audit)]);
        forwardAuditBatch(c, [audit], [], ADMIN_MCP_AUDIT_SOURCE);
        const props: AdminMcpProps = { userId: session.userId };
        ({ redirectTo } = await oauth.completeAuthorization({
          request: approved.request, // from storage, never from the body
          userId: session.userId,
          metadata: { approvedAt: new Date().toISOString() },
          scope: approved.request.scope,
          props,
        }));
        headers = approved.headers;
      }
    } catch (error) {
      if (error instanceof AuthorizationError) throw invalidConsent(error.code);
      throw error;
    }
    await kv.delete(consentViewKey(handle));

    const body: AdminOAuthConsentResult = { redirect_to: redirectTo };
    validateResponseInDev(c.env, () => AdminOAuthConsentResultSchema.parse(body));
    const res = json(body);
    // Forward the cookie-clearing headers. Drop Location: the page navigates.
    for (const cookie of headers.getSetCookie()) res.headers.append('Set-Cookie', cookie);
    return res;
  };
}
