import { z } from 'zod';

/**
 * The admin MCP server's OAuth consent page (AECI-2574, ADR 0064). An admin approves or
 * denies an MCP client's sign-in on `/admin/oauth/consent`. Both calls sit behind
 * `requireAdmin()`. The handle alone is not enough to answer: the API also requires
 * the binding cookie the authorize step set in this browser, and a handle works once.
 */

/** `GET /api/admin/oauth/consent?handle=…`: what the page shows. */
export const AdminOAuthConsentViewSchema = z.object({
  /** Self-asserted by the client at registration. Never proof of who it is. */
  client_name: z.string(),
  client_uri: z.string().nullable(),
  /** Where the tokens will be sent. The page must show it. */
  redirect_host: z.string(),
  /** The tokens go to a program on the admin's own computer. */
  redirect_is_loopback: z.boolean(),
});
export type AdminOAuthConsentView = z.infer<typeof AdminOAuthConsentViewSchema>;

/** `POST /api/admin/oauth/consent`. */
export const AdminOAuthConsentDecisionSchema = z.object({
  handle: z.string().trim().min(1).max(500),
  decision: z.enum(['approve', 'deny']),
});
export type AdminOAuthConsentDecision = z.infer<typeof AdminOAuthConsentDecisionSchema>;

/** Where the browser goes next: back to the client, with a code or an error. */
export const AdminOAuthConsentResultSchema = z.object({ redirect_to: z.string() });
export type AdminOAuthConsentResult = z.infer<typeof AdminOAuthConsentResultSchema>;
