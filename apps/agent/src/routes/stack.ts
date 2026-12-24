/**
 * `POST /stack/resolve` — turn the test page's typed product list into catalog
 * slugs before a conversation starts (AECI-2494).
 *
 * The page calls this, shows the names it could not resolve, and sends the
 * resolved list as the new conversation's `initialData.stack`. The agent never
 * calls it, and the model never sees the request.
 *
 * A read. It is behind the same access gate as every route on this Worker
 * (`src/app.ts`), and like every read here it is not rate-limited.
 *
 * Request:  `{ "names": ["Procore", "Bluebeam"] }`, 1 to 25 names.
 * Response: `200 { stack: [{ slug, name }], names: [{ input, status, … }] }`,
 *           or `400 { error }` for a body that fails the schema.
 */
import { Hono } from 'hono';
import * as v from 'valibot';

import type { AccessVariables } from '../access';
import type { Env } from '../env';
import { resolveStack, StackResolveRequestSchema } from '../lib/stack';

export const stackRoutes = new Hono<{ Bindings: Env; Variables: AccessVariables }>();

stackRoutes.post('/resolve', async (c) => {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: 'The body must be JSON: { "names": [ … ] }.' }, 400);
  }
  const parsed = v.safeParse(StackResolveRequestSchema, body);
  if (!parsed.success) {
    return c.json({ error: v.summarize(parsed.issues) }, 400);
  }
  // `c.env` carries `DB` and the Algolia settings; absent settings mean D1 only.
  return c.json(await resolveStack(c.env, parsed.output.names));
});
