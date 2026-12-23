import { z } from 'zod';

import { AdminNoteSchema, AdminWindowSchema } from './admin-panel';

/**
 * `GET /api/admin/traffic/ai` (AECI-2544), behind `requireAdmin()`: AI crawler requests
 * per crawler and purpose, and visits by people whose referring site was an AI assistant.
 *
 * Source of truth: `docs/ADMIN_PANEL_SPEC.md` §5.3a, `docs/API_CONTRACTS.md` §6.10.
 * Handler: `apps/api/src/routes/admin-ai-traffic.ts`. A read: no `audit_log` row
 * (ADR 0022) and no `rateLimit()` (ADR 0026).
 */

const utcDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD');
const count = z.number().int().nonnegative();

/** The assistants a visit can be attributed to. The hosts are in `AI_REFERRER_HOSTS`
 *  (`apps/api/src/lib/referrer-classification.ts`). */
export const AdminAiAssistantSchema = z.enum([
  'ChatGPT',
  'Perplexity',
  'Gemini',
  'Claude',
  'Copilot',
]);
export type AdminAiAssistant = z.infer<typeof AdminAiAssistantSchema>;

/** What a crawler fetches for. `mixed` is a retired label that held two purposes. */
export const AdminAiCrawlerPurposeSchema = z.enum([
  'training',
  'index',
  'assistant_fetch',
  'mixed',
]);
export type AdminAiCrawlerPurpose = z.infer<typeof AdminAiCrawlerPurposeSchema>;

/** Both ends inclusive, UTC, at most `ADMIN_METRICS_MAX_DAYS` days. */
export const AdminAiTrafficQuerySchema = z.object({ from: utcDate, to: utcDate });
export type AdminAiTrafficQuery = z.infer<typeof AdminAiTrafficQuerySchema>;

const AiPageCountSchema = z.object({ path: z.string(), count });

export const AdminAiCrawlerSchema = z.object({
  /** The stored `page_views.bot_name` label. */
  bot_name: z.string().min(1),
  purpose: AdminAiCrawlerPurposeSchema,
  total: count,
  /** One value per entry of the response's `days`. */
  daily: z.array(count),
  /** The most requested paths, most first. */
  top_pages: z.array(AiPageCountSchema),
});
export type AdminAiCrawler = z.infer<typeof AdminAiCrawlerSchema>;

export const AdminAiReferrerSchema = z.object({
  assistant: AdminAiAssistantSchema,
  total: count,
  daily: z.array(count),
});
export type AdminAiReferrer = z.infer<typeof AdminAiReferrerSchema>;

export const AdminAiTrafficResponseSchema = z.object({
  window: AdminWindowSchema,
  generated_at: z.string().datetime(),
  notes: z.array(AdminNoteSchema),
  /** Every UTC day of the window, oldest first. */
  days: z.array(utcDate),
  /** Crawlers with at least one request in the window, most requests first. */
  crawlers: z.array(AdminAiCrawlerSchema),
  visits: z.object({
    total: count,
    /** Every assistant, zeros included, in `AdminAiAssistantSchema` order. */
    assistants: z.array(AdminAiReferrerSchema),
    top_pages: z.array(AiPageCountSchema),
  }),
});
export type AdminAiTrafficResponse = z.infer<typeof AdminAiTrafficResponseSchema>;
