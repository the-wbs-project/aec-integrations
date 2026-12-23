/**
 * When a Google quota stop is not ordinary (AECI-937). Google uses the same error for a
 * spent daily quota, which is routine, and for a blocked project, which never clears by
 * itself. Two signs tell them apart: a run that got no answer at all, and a second run
 * in a row stopped the same way. Both inspection jobs record `failed` then, which sends
 * the `cron-job-failed-alert` email. Any other quota stop stays quiet.
 */

import { and, desc, eq, sql } from 'drizzle-orm';

import type { Db } from '../db/client';
import { jobRuns } from '../db/schema';

/** Whether the newest earlier run of `job` stopped on Google's quota. The last message
 *  of a run carries `detail.halted`. A failed read answers true: the alert errs loud. */
async function previousRunHaltedOnQuota(
  db: Db,
  job: 'gsc-inspect' | 'search-console-urls',
  runId: string,
): Promise<boolean> {
  try {
    const [row] = await db
      .select({ detail: jobRuns.detail })
      .from(jobRuns)
      .where(and(eq(jobRuns.job, job), sql`json_extract(${jobRuns.detail}, '$.runId') <> ${runId}`))
      .orderBy(desc(jobRuns.startedAt), desc(jobRuns.id))
      .limit(1);
    return (row?.detail as { halted?: unknown } | null | undefined)?.halted === 'quota';
  } catch {
    return true;
  }
}

/** Why this run's quota stop needs a person, or null for an ordinary one. `answered`
 *  is the whole run's count, over all its messages. */
export async function quotaHaltAlert(
  db: Db,
  run: { job: 'gsc-inspect' | 'search-console-urls'; runId: string; answered: number },
): Promise<'quota_no_answer' | 'quota_repeated' | null> {
  if (run.answered === 0) return 'quota_no_answer';
  return (await previousRunHaltedOnQuota(db, run.job, run.runId)) ? 'quota_repeated' : null;
}
