/**
 * AECI-2216: the shared My stack pieces (`lib/my-stack.ts`).
 *
 * `MY_STACK_ENABLED` is a plain wrangler var. Vars are not inherited into a named env, so
 * a block that drops it reads as "off" with no error. This pins the value in all four
 * blocks (on for local, staging and demo, off for production, `MY_STACK_SPEC.md` §12)
 * and the rule that only `"true"` is on. It also pins the cap sentinel, which is what
 * holds the caps against two racing writes.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';

import { products, profiles, stackGroups, stackItems } from '../db/schema';
import { ApiError } from '../errors';
import { makeTestDb, type TestDb } from '../test/d1';
import { runBatch } from '../db/batch';
import type { BatchTuple } from './audit';
import {
  isStackLimitAbort,
  myStackEnabled,
  scrubStackError,
  stackErasureStatements,
  stackLimitSentinel,
} from './my-stack';

const RAW = readFileSync(join(__dirname, '..', '..', 'wrangler.jsonc'), 'utf8');

/** Whole-line comments and trailing commas only, as `threads-enabled-vars.spec.ts`. */
const config = JSON.parse(
  RAW.split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1'),
) as {
  vars?: Record<string, string>;
  env: Record<string, { vars?: Record<string, string> }>;
};

const VAR_BLOCKS = [
  { label: 'base (local dev)', vars: config.vars, value: 'true' },
  { label: 'staging', vars: config.env.staging?.vars, value: 'true' },
  { label: 'demo', vars: config.env.demo?.vars, value: 'true' },
  { label: 'production', vars: config.env.production?.vars, value: 'false' },
];

describe('MY_STACK_ENABLED in every wrangler block (AECI-2216)', () => {
  it.each(VAR_BLOCKS)('$label sets MY_STACK_ENABLED to "$value"', ({ vars, value }) => {
    expect(vars?.MY_STACK_ENABLED).toBe(value);
  });
});

describe('myStackEnabled', () => {
  it('is on only for exactly "true"', () => {
    expect(myStackEnabled({ MY_STACK_ENABLED: 'true' })).toBe(true);
    expect(myStackEnabled({ MY_STACK_ENABLED: 'false' })).toBe(false);
    expect(myStackEnabled({ MY_STACK_ENABLED: 'TRUE' })).toBe(false);
    expect(myStackEnabled({ MY_STACK_ENABLED: ' true' })).toBe(false);
    expect(myStackEnabled({ MY_STACK_ENABLED: '' })).toBe(false);
    expect(myStackEnabled({})).toBe(false);
  });
});

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ME = u(900);
const OTHER = u(901);

let t: TestDb;
beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(profiles).values([{ id: ME }, { id: OTHER }]);
});
afterEach(() => t.dispose());

describe('stackLimitSentinel', () => {
  it('rolls back a batch that takes the account past 20 groups', async () => {
    await t.db
      .insert(stackGroups)
      .values(
        Array.from({ length: 20 }, (_, i) => ({ profileId: ME, label: `G${i}`, position: i })),
      );
    let caught: unknown;
    try {
      await runBatch(t.db, [
        t.db.insert(stackGroups).values({ profileId: ME, label: 'Over', position: 20 }),
        stackLimitSentinel(t.db, ME, 'groups'),
      ] as BatchTuple);
    } catch (error) {
      caught = error;
    }
    expect(isStackLimitAbort(caught)).toBe(true);
    expect(await t.db.select().from(stackGroups)).toHaveLength(20);
  });

  it('lets a batch at the cap through, and counts only the caller', async () => {
    await t.db
      .insert(products)
      .values({ id: u(1), slug: 'p', name: 'P', promotionStatus: 'promoted' });
    await t.db.insert(stackItems).values({ profileId: OTHER, productId: u(1) });
    await runBatch(t.db, [
      t.db.insert(stackItems).values({ profileId: ME, productId: u(1) }),
      stackLimitSentinel(t.db, ME, 'items'),
    ] as BatchTuple);
    expect(await t.db.select().from(stackItems)).toHaveLength(2);
  });

  it('does not mistake another error for the cap', () => {
    expect(isStackLimitAbort(new Error('UNIQUE constraint failed'))).toBe(false);
  });
});

describe('stackErasureStatements', () => {
  it("deletes the account's items and groups and nobody else's", async () => {
    await t.db
      .insert(products)
      .values({ id: u(1), slug: 'p', name: 'P', promotionStatus: 'promoted' });
    await t.db.insert(stackGroups).values([
      { id: u(10), profileId: ME, label: 'A', position: 0 },
      { id: u(11), profileId: OTHER, label: 'B', position: 0 },
    ]);
    await t.db.insert(stackItems).values([
      { profileId: ME, productId: u(1), groupId: u(10) },
      { profileId: OTHER, productId: u(1), groupId: u(11) },
    ]);
    await runBatch(t.db, stackErasureStatements(t.db, ME) as BatchTuple);
    expect((await t.db.select().from(stackItems)).map((r) => r.profileId)).toEqual([OTHER]);
    expect((await t.db.select().from(stackGroups)).map((r) => r.profileId)).toEqual([OTHER]);
  });
});

describe('scrubStackError (§4.6, logs hold no contents)', () => {
  it('drops the query, its params and the cause chain', () => {
    const cause = new Error('UNIQUE constraint failed: stack_groups.id');
    const drizzle = new Error(
      'Failed query: update "stack_groups" set "label" = ? params: Preconstruction tools,x',
      { cause },
    );
    const scrubbed = scrubStackError(drizzle) as Error;
    expect(scrubbed.message).toBe(
      'My stack request failed: UNIQUE constraint failed: stack_groups.id',
    );
    expect(scrubbed.cause).toBeUndefined();
    expect(String(scrubbed.stack)).not.toContain('Preconstruction');
  });

  it('cuts params from a root message that carries them', () => {
    const scrubbed = scrubStackError(new Error('Failed query: select 1 params: Field tools'));
    expect((scrubbed as Error).message).not.toContain('Field tools');
  });

  it('turns a foreign key failure into a 404', () => {
    const scrubbed = scrubStackError(
      new Error('Failed query: insert params: x', {
        // The pg driver error: SQLSTATE 23503 is a foreign key violation.
        cause: Object.assign(
          new Error('insert or update on table "stack_items" violates foreign key constraint'),
          { code: '23503' },
        ),
      }),
    );
    expect(scrubbed).toBeInstanceOf(ApiError);
    expect((scrubbed as ApiError).status).toBe(404);
  });

  it('passes ApiError and ZodError through', () => {
    const api = new ApiError(422, 'STACK_LIMIT', 'cap');
    expect(scrubStackError(api)).toBe(api);
    const zod = new ZodError([]);
    expect(scrubStackError(zod)).toBe(zod);
  });
});
