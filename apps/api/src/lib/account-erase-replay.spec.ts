/**
 * `scripts/account-erase.ts` and `lib/account-erase-replay.ts` (AECI-2463): the replay of
 * recorded account erasures after a database restore. Runs `main()` over the test
 * Postgres through the same `runBatch` it uses on a tier (AECI-2636).
 */

import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { scriptDbOver } from '../../scripts/lib/pg-script-db';
import { main, safeErrorText, type Io } from '../../scripts/account-erase';
import {
  auditLog,
  billingAccounts,
  claimOffers,
  products,
  profiles,
  reviews,
  termsAcceptances,
  vendors,
  workflowInstances,
  workflowTransitions,
} from '../db/schema';
import { makeTestDb, type TestDb } from '../test/d1';
import {
  parseAccountEraseArgs,
  parseReplayList,
  planTargets,
  REPLAY_LIST_HEADER,
  type ReplayTarget,
} from './account-erase-replay';
import { ACCOUNT_DELETED_ACTION } from './legal-retention-prune';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const READER = u(900);
const SEAT_A = u(901);
const SEAT_B = u(902);
const BANNED = u(903);
const LIVING = u(904);
const NO_ADDRESS = u(905);
const VENDOR = u(1);
const VENDOR_2 = u(2);
const READER_EMAIL = 'reader@example.test';
const SINCE = '2026-12-01T00:00:00.000Z';
const NOW = '2026-12-16T00:00:00.000Z';

let t: TestDb;

async function accepted(profileId: string, email: string, acceptedAt: string, version = '1.0') {
  await t.db.insert(termsAcceptances).values({
    id: crypto.randomUUID(),
    document: 'terms',
    version,
    profileId,
    email,
    acceptedAt,
    checkboxLabel: 'By signing in, you agree to our Terms of Service and Privacy Policy.',
    checkboxLabelSha256: 'a'.repeat(64),
    checkboxDefaultUnticked: false,
  });
}

beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(vendors).values([
    { id: VENDOR, slug: 'acme', companyName: 'Acme' },
    { id: VENDOR_2, slug: 'beta', companyName: 'Beta' },
  ]);
  await t.db
    .insert(profiles)
    .values([
      { id: READER },
      { id: LIVING },
      { id: NO_ADDRESS },
      { id: SEAT_A, role: 'vendor_admin', vendorId: VENDOR },
      { id: SEAT_B, role: 'vendor_admin', vendorId: VENDOR },
      { id: BANNED, bannedAt: '2026-11-30T00:00:00.000Z' },
    ]);
  // An older address, then the newest. The newest is the one the replay uses.
  await accepted(READER, 'old@example.test', '2026-01-01T00:00:00.000Z', '0.9');
  await accepted(READER, 'Reader@Example.test ', '2026-06-01T00:00:00.000Z');
  for (const id of [SEAT_A, SEAT_B, BANNED, LIVING]) {
    await accepted(id, `${id.slice(-3)}@example.test`, '2026-06-01T00:00:00.000Z');
  }
  await t.db.insert(billingAccounts).values([
    { id: u(40), vendorId: VENDOR, name: 'A', billingEmail: READER_EMAIL },
    { id: u(41), vendorId: VENDOR_2, name: 'B', billingEmail: 'old@example.test' },
  ]);
  const offer = {
    vendorId: VENDOR,
    mode: 'queue',
    basis: 'us',
    createdAt: '2026-11-01T00:00:00.000Z',
    expiresAt: '2027-11-01T00:00:00.000Z',
  };
  await t.db.insert(claimOffers).values([
    { ...offer, id: u(50), email: READER_EMAIL, tokenHash: 'h1' },
    { ...offer, id: u(51), email: 'someone@example.test', tokenHash: 'h2' },
  ]);
  await t.db.insert(workflowInstances).values({
    id: u(60),
    workflowType: 'reviewer_ban',
    entityId: BANNED,
    currentState: 'banned',
  });
});

afterEach(() => t.dispose());

/**
 * The script's I/O over the test database. `calls` holds every statement the script ran,
 * with its parameters, and `opened` counts its connections.
 */
function io(file: string): Io & { out: string[]; calls: string[]; opened: number } {
  const out: string[] = [];
  const calls: string[] = [];
  const state = {
    openDb: async () => {
      state.opened += 1;
      t.onStatement((sqlText, params) => calls.push(`${sqlText} ${JSON.stringify(params)}`));
      // The test connection outlives the script, so the script's `end()` is a no-op.
      return { ...scriptDbOver(t.db.$client), end: async () => {} };
    },
    log: (l: string) => out.push(l),
    error: (l: string) => out.push(l),
    readFile: () => file,
    now: () => NOW,
    out,
    calls,
    opened: 0,
  };
  return state;
}

const list = (...ids: string[]) => [REPLAY_LIST_HEADER, ...ids].join('\n');
const BASE = ['--local', '--reason', 'restore-replay', '--ids-file', '/tmp/list.txt'];
const APPLY = [...BASE, '--apply', '--operator', 'ops@example.com'];

async function profileIds(): Promise<string[]> {
  return (await t.db.select({ id: profiles.id }).from(profiles)).map((r) => r.id).sort();
}

describe('account-erase main(): listing', () => {
  it('lists account.deleted ids after the restore point, oldest first, under the header', async () => {
    await t.db.insert(auditLog).values([
      // Before the restore point: not listed.
      {
        actorType: 'user',
        action: ACCOUNT_DELETED_ACTION,
        entityType: 'profile',
        entityId: u(1001),
        createdAt: '2026-11-30T00:00:00.000Z',
      },
      {
        actorType: 'user',
        action: ACCOUNT_DELETED_ACTION,
        entityType: 'profile',
        entityId: u(1003),
        createdAt: '2026-12-03T00:00:00.000Z',
      },
      {
        actorType: 'admin',
        action: ACCOUNT_DELETED_ACTION,
        entityType: 'profile',
        entityId: u(1002),
        createdAt: '2026-12-02T00:00:00.000Z',
      },
      // A whole-list delete names a living account: never listed here.
      {
        actorType: 'user',
        action: 'stack.deleted',
        entityType: 'profile',
        entityId: LIVING,
        createdAt: '2026-12-04T00:00:00.000Z',
      },
    ]);
    const x = io('');
    expect(await main(['--local', '--reason', 'restore-replay', '--replay-since', SINCE], x)).toBe(
      0,
    );
    expect(x.out).toEqual([
      `2 account erasure(s) after ${SINCE} on local.`,
      REPLAY_LIST_HEADER,
      u(1002),
      u(1003),
    ]);
  });
});

describe('account-erase main(): replay', () => {
  it('refuses a file without the replay header, so a whole-list file cannot erase living accounts', async () => {
    const x = io(`${LIVING}\n`);
    expect(await main([...APPLY, '--confirm-count', '1'], x)).toBe(2);
    expect(x.out.join('\n')).toContain('not an account replay list');
    expect(await profileIds()).toContain(LIVING);
  });

  it('a dry run erases nothing and prints no address', async () => {
    const x = io(list(READER, NO_ADDRESS, u(999)));
    expect(await main(BASE, x)).toBe(0);
    const text = x.out.join('\n');
    expect(text).toContain(`${READER}  reviewer, address recorded`);
    expect(text).toContain(`${NO_ADDRESS}  reviewer, NO ADDRESS RECORDED`);
    expect(text).toContain('No profile on this tier (nothing to erase): 1');
    expect(text).toContain('DRY RUN');
    expect(text).toContain('--confirm-count 2');
    expect(text).not.toContain('example.test');
    expect(await profileIds()).toContain(READER);
  });

  it('erases with the app statements and the newest recorded address, and writes the audit row', async () => {
    await t.db.insert(products).values({
      id: u(80),
      slug: 'acme-takeoff',
      name: 'Acme Takeoff',
      promotionStatus: 'promoted',
    });
    await t.db.insert(reviews).values({
      id: u(70),
      productId: u(80),
      reviewerId: READER,
      ratingOverall: 4,
      ratingOnboarding: 4,
      title: 'T',
      body: 'B',
      reviewerFirm: 'Acme Builders',
      status: 'approved',
    });
    const x = io(list(READER));
    expect(await main([...APPLY, '--confirm-count', '1', '--issue', 'AECI-1'], x)).toBe(0);

    expect(await profileIds()).not.toContain(READER);
    // The address-matched statements ran with the newest address, lower-cased.
    const billing = await t.db.select().from(billingAccounts);
    expect(billing.find((b) => b.id === u(40))?.billingEmail).toBeNull();
    expect(billing.find((b) => b.id === u(41))?.billingEmail).toBe('old@example.test');
    expect((await t.db.select().from(claimOffers)).map((o) => o.id)).toEqual([u(51)]);
    // An app erasure statement, unchanged: the review is anonymized.
    const review = (
      await t.db
        .select()
        .from(reviews)
        .where(eq(reviews.id, u(70)))
    )[0]!;
    expect(review.reviewerId).toBeNull();
    expect(review.reviewerFirm).toBeNull();
    expect(review.anonymizedAt).not.toBeNull();

    const audit = await t.db.select().from(auditLog).where(eq(auditLog.entityId, READER));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: ACCOUNT_DELETED_ACTION,
      actorId: null,
      actorType: 'system',
      entityType: 'profile',
    });
    expect(audit[0]!.metadata).toEqual({
      source: 'restore-replay',
      initiated_by_self: false,
      operator_run: true,
      operator: 'ops@example.com',
      issue: 'AECI-1',
      address_source: 'terms_acceptance',
    });
    expect(JSON.stringify(audit[0])).not.toContain(READER_EMAIL);
    // Terms evidence outlives the account, as in the app.
    expect(
      await t.db.select().from(termsAcceptances).where(eq(termsAcceptances.profileId, READER)),
    ).toHaveLength(2);
    expect(x.out.join('\n')).not.toContain('example.test');
  });

  it('erases an account with no recorded address and says so in the audit row', async () => {
    const x = io(list(NO_ADDRESS));
    expect(await main([...APPLY, '--confirm-count', '1'], x)).toBe(0);
    expect(await profileIds()).not.toContain(NO_ADDRESS);
    const row = (await t.db.select().from(auditLog).where(eq(auditLog.entityId, NO_ADDRESS)))[0]!;
    expect((row.metadata as Record<string, unknown>).address_source).toBe('none');
  });

  it('erases a seat while another unbanned seat remains, and leaves the last seat for an operator', async () => {
    const x = io(list(SEAT_A, SEAT_B));
    expect(await main(BASE, x)).toBe(0);
    const dry = x.out.join('\n');
    expect(dry).toContain(`${SEAT_A}  company seat, address recorded`);
    expect(dry).toContain(`${SEAT_B}  NOT ERASED: last seat of its company (vacant)`);
    expect(dry).toContain('--confirm-count 1');

    const y = io(list(SEAT_A, SEAT_B));
    expect(await main([...APPLY, '--confirm-count', '1'], y)).toBe(1);
    const ids = await profileIds();
    expect(ids).not.toContain(SEAT_A);
    expect(ids).toContain(SEAT_B);
    expect(y.out.join('\n')).toContain('Not erased, last seat of a company: 1');
  });

  it('closes the ban instance of a banned account, as the operator erasure does', async () => {
    const x = io(list(BANNED));
    expect(await main([...APPLY, '--confirm-count', '1'], x)).toBe(0);
    expect(await profileIds()).not.toContain(BANNED);
    const wf = (
      await t.db
        .select()
        .from(workflowInstances)
        .where(eq(workflowInstances.id, u(60)))
    )[0]!;
    expect(wf.currentState).toBe('erased');
    expect(wf.finalOutcome).toBe('completed');
    expect(wf.completedAt).toBe(NOW);
    const transitions = await t.db.select().from(workflowTransitions);
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatchObject({ fromState: 'banned', toState: 'erased', actorId: null });
  });

  it('aborts the whole batch when the account changed after its read', async () => {
    const x = io(list(READER));
    // The ban lands after the script's last read and before its batch takes the connection.
    const client = t.db.$client;
    const exclusive = client.exclusive.bind(client);
    client.exclusive = async (fn) => {
      client.exclusive = exclusive;
      await t.run(
        `UPDATE profiles SET banned_at = '2026-12-15T00:00:00.000Z' WHERE id = ?`,
        READER,
      );
      return exclusive(fn);
    };
    expect(await main([...APPLY, '--confirm-count', '1'], x)).toBe(1);
    expect(await profileIds()).toContain(READER);
    expect(
      (await t.db.select().from(billingAccounts)).find((b) => b.id === u(40))?.billingEmail,
    ).toBe(READER_EMAIL);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
    expect(x.out.join('\n')).toContain(`✗ ${READER}`);
  });

  it('refuses a confirm count that does not match the plan', async () => {
    const x = io(list(READER, NO_ADDRESS));
    expect(await main([...APPLY, '--confirm-count', '1'], x)).toBe(1);
    expect(await profileIds()).toContain(READER);
  });

  it('refuses production without --allow-production', async () => {
    const x = io(list(READER));
    const argv = [
      '--env',
      'production',
      '--reason',
      'restore-replay',
      '--ids-file',
      '/tmp/list.txt',
      '--apply',
      '--operator',
      'ops@example.com',
      '--confirm-count',
      '1',
    ];
    expect(await main(argv, x)).toBe(1);
    expect(x.opened).toBe(0);
    // A production dry run and a listing are refused too.
    for (const dry of [
      ['--env', 'production', '--reason', 'restore-replay', '--ids-file', '/tmp/list.txt'],
      ['--env', 'production', '--reason', 'restore-replay', '--replay-since', SINCE],
    ]) {
      const y = io(list(READER));
      expect(await main(dry, y)).toBe(1);
      expect(y.out.join('\n')).toContain('--allow-production');
      expect(y.opened).toBe(0);
    }
  });

  it('never prints the SQL or its parameters when a statement fails', async () => {
    const x = io(list(READER));
    t.onStatement((sqlText) => {
      if (sqlText.startsWith('delete from "profiles"')) throw new Error('boom');
    });
    expect(await main([...APPLY, '--confirm-count', '1'], x)).toBe(1);
    const text = x.out.join('\n');
    expect(text).toContain(`✗ ${READER}`);
    expect(text).not.toContain(READER_EMAIL);
    expect(text).not.toMatch(/delete from|insert into|params/i);
    expect(await profileIds()).toContain(READER);
  });

  it('safeErrorText keeps the SQLSTATE and drops a quoted query', () => {
    const pgErr = Object.assign(new Error('duplicate key value violates unique constraint "x"'), {
      code: '23505',
    });
    const wrapped = Object.assign(new Error('Failed query: delete ... params: a@b.test'), {
      cause: pgErr,
    });
    expect(safeErrorText(wrapped)).toBe('23505 duplicate key value violates unique constraint "x"');
    expect(safeErrorText(new Error('Failed query: select 1 params: a@b.test'))).toBe(
      'A statement failed.',
    );
  });
});

describe('parseAccountEraseArgs', () => {
  it('requires --reason restore-replay', () => {
    expect(parseAccountEraseArgs(['--local', '--ids-file', 'f'])).toMatchObject({ ok: false });
    expect(
      parseAccountEraseArgs(['--local', '--reason', 'employer', '--ids-file', 'f']),
    ).toMatchObject({ ok: false });
  });

  it('takes exactly one of --replay-since and --ids-file', () => {
    const base = ['--local', '--reason', 'restore-replay'];
    expect(parseAccountEraseArgs(base)).toMatchObject({ ok: false });
    expect(
      parseAccountEraseArgs([...base, '--ids-file', 'f', '--replay-since', SINCE]),
    ).toMatchObject({ ok: false });
    expect(parseAccountEraseArgs([...base, '--replay-since', 'yesterday'])).toMatchObject({
      ok: false,
    });
    expect(parseAccountEraseArgs([...base, '--replay-since', SINCE, '--apply'])).toMatchObject({
      ok: false,
    });
  });

  it('needs --operator to apply and refuses unknown flags', () => {
    const base = ['--local', '--reason', 'restore-replay', '--ids-file', 'f'];
    expect(parseAccountEraseArgs([...base, '--apply'])).toMatchObject({ ok: false });
    expect(parseAccountEraseArgs([...base, '--ids', READER])).toMatchObject({ ok: false });
    expect(parseAccountEraseArgs(['--', ...base])).toMatchObject({ ok: true });
  });
});

describe('parseReplayList', () => {
  it('reads ids under the header and refuses bad ids', () => {
    expect(parseReplayList(`${REPLAY_LIST_HEADER}\n${READER}\n\n${READER}\n`)).toEqual({
      ok: true,
      ids: [READER],
    });
    expect(parseReplayList(`${REPLAY_LIST_HEADER}\nnot an id`)).toMatchObject({ ok: false });
    expect(parseReplayList(`# some other list\n${READER}`)).toMatchObject({ ok: false });
  });
});

describe('planTargets', () => {
  const seat = (id: string, bannedAt: string | null = null) => ({ id, vendorId: VENDOR, bannedAt });
  const target = (id: string): ReplayTarget => ({
    id,
    role: 'vendor_admin',
    vendorId: VENDOR,
    bannedAt: null,
    email: null,
    banWorkflowId: null,
    banState: null,
  });

  it('plans the last seat as lapse when only banned seats remain', () => {
    const [plan] = planTargets([target(SEAT_A)], [seat(SEAT_A), seat(SEAT_B, NOW)]);
    expect(plan).toMatchObject({ kind: 'last-seat', outcome: 'lapse' });
  });

  it('plans a seat with an unbanned colleague as none', () => {
    const [plan] = planTargets([target(SEAT_A)], [seat(SEAT_A), seat(SEAT_B)]);
    expect(plan).toMatchObject({ kind: 'erase', seat: { vendorId: VENDOR, outcome: 'none' } });
  });
});
