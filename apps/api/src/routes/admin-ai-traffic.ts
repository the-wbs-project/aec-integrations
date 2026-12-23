/**
 * `GET /api/admin/traffic/ai` (AECI-2544): AI crawler requests and AI-referred visits
 * over a UTC window. Source of truth: `docs/ADMIN_PANEL_SPEC.md` §5.3a,
 * `docs/API_CONTRACTS.md` §6.10.
 *
 * Admin-gated (`requireAdmin()` in `index.ts`), read-only: no `audit_log` row, no caching.
 */
import {
  AdminAiTrafficQuerySchema,
  AdminAiTrafficResponseSchema,
  type AdminAiTrafficResponse,
  type AdminNote,
} from '@aeci/shared';
import type { Context } from 'hono';

import { getDb } from '../db/client';
import type { Env } from '../env';
import { json } from '../http';
import { isPartial, note, toAdminWindow, utcRangeWindow } from '../lib/admin-analytics';
import { readAiTraffic } from '../lib/ai-traffic';
import { validateResponseInDev, type DbFactory } from '../lib/handler-utils';

type AdminContext = Context<{ Bindings: Env }>;

export function createAdminAiTrafficHandler(
  dbFor: DbFactory = getDb,
  deps: { now?: () => Date } = {},
): (c: AdminContext) => Promise<Response> {
  const clock = deps.now ?? (() => new Date());

  return async (c) => {
    const query = AdminAiTrafficQuerySchema.parse(
      Object.fromEntries(new URL(c.req.url).searchParams),
    );
    const now = clock();
    const w = utcRangeWindow(query.from, query.to);
    const { visitDays, unclassifiedVisitDays, ...read } = await readAiTraffic(dbFor(c.env).db, w);

    const notes: AdminNote[] = [
      note(
        'crawl_coverage_is_gateway_arrivals',
        'A crawl counts when the site answered with a page. A blocked, failed or redirected request is not recorded.',
      ),
      note(
        'referrer_source_is_unverified',
        'The referring site is what the browser claimed. It cannot be verified.',
      ),
    ];
    if (unclassifiedVisitDays > 0) {
      notes.push(
        note(
          'days_unclassified',
          `${unclassifiedVisitDays} of the ${visitDays} days with visits have no traffic classes yet, so those visits are not filtered for automation.`,
          { days: unclassifiedVisitDays, days_with_views: visitDays },
        ),
      );
    }
    if (isPartial(w, now)) {
      notes.push(
        note(
          'partial_day',
          'The window includes the current UTC day, whose counts are still filling.',
          { day: w.toDay },
        ),
      );
    }

    const body: AdminAiTrafficResponse = {
      window: toAdminWindow(w),
      generated_at: now.toISOString(),
      notes,
      ...read,
    };
    validateResponseInDev(c.env, () => {
      AdminAiTrafficResponseSchema.parse(body);
    });
    return json(body);
  };
}
