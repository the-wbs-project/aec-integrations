/**
 * `GET /api/admin/data-objects` (AECI-2353): the closed `data_object` vocabulary, for the
 * data list correction on `/admin/vendors/:id` ("Field corrections"). The same body as
 * `GET /api/vendor/data-objects`, behind `requireAdmin()`. A read: no rate limit, no audit
 * row, `private, no-store` like every admin read.
 */
import { ListDataObjectsResponseSchema, type ListDataObjectsResponse } from '@aeci/shared';
import type { Context } from 'hono';

import { getDb } from '../db/client';
import type { Env } from '../env';
import { json } from '../http';
import type { AuthzVariables } from '../lib/authz';
import { listDataObjectTerms } from '../lib/data-object-vocabulary';
import { validateResponseInDev, type DbFactory } from '../lib/handler-utils';

export function createAdminListDataObjectsHandler(
  dbFor: DbFactory = getDb,
): (c: Context<{ Bindings: Env; Variables: AuthzVariables }>) => Promise<Response> {
  return async (c) => {
    const { db } = dbFor(c.env);
    // An unseeded vocabulary is an empty list, never a 500, as on the vendor route.
    const body: ListDataObjectsResponse = { data_objects: await listDataObjectTerms(db) };
    validateResponseInDev(c.env, () => ListDataObjectsResponseSchema.parse(body));
    return json(body);
  };
}
