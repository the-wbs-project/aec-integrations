/**
 * AECI-2220: deleting staff lists on an employer's notice (`MY_STACK_SPEC.md` §11.2).
 *
 * The acceptance tests: the script's output holds no product id or label, and each
 * account gets one audit row in the same batch as its delete. `main()` runs end to end
 * over the test Postgres, through the same `runBatch` it uses on a tier (AECI-2636).
 */

import { STACK_AUDIT_ACTIONS } from '@aeci/shared';
import { FREE_EMAIL_DOMAINS } from '@aeci/shared/free-email-domains';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { scriptDbOver } from '../../scripts/lib/pg-script-db';
import { main, type Io } from '../../scripts/stack-employer-delete';
import { auditLog, products, profiles, stackGroups, stackItems } from '../db/schema';
import type { Env } from '../env';
import { makeTestDb, type TestDb } from '../test/d1';
import { runBatch } from '../db/batch';
import type { BatchTuple } from './audit';
import {
  accountIdsAtDomains,
  chunkAccounts,
  employerDeletionStatements,
  parseEmployerDeletionArgs,
  parseIdsFile,
  resolveSignInProject,
  stackCountsQuery,
} from './stack-employer-deletion';
import type { AuthUserRecord } from './supabase-admin';

const u = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ANA = u(900);
const BEN = u(901);
const KEEP = u(902);
const PRODUCT = u(1);
const LABEL = 'Estimating secret group';

let t: TestDb;

beforeEach(async () => {
  t = await makeTestDb();
  await t.db.insert(profiles).values([{ id: ANA }, { id: BEN }, { id: KEEP }]);
  await t.db.insert(products).values({
    id: PRODUCT,
    slug: 'acme-takeoff',
    name: 'Acme Takeoff',
    promotionStatus: 'promoted',
  });
  await t.db.insert(stackGroups).values([
    { id: u(10), profileId: ANA, label: LABEL, position: 0 },
    { id: u(11), profileId: KEEP, label: LABEL, position: 0 },
  ]);
  await t.db.insert(stackItems).values([
    { profileId: ANA, productId: PRODUCT, groupId: u(10) },
    { profileId: ANA, productId: PRODUCT },
    { profileId: KEEP, productId: PRODUCT, groupId: u(11) },
  ]);
});

afterEach(() => t.dispose());

/**
 * The script's I/O over the test database. `calls` holds every statement the script ran
 * (its SQL and its parameters, one string each), and `opened` counts its connections.
 * Statements before the script connects, such as the seed above, are not recorded.
 */
function io(overrides: Partial<Io> = {}): Io & { out: string[]; calls: string[]; opened: number } {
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
    readFile: () => '',
    listAuthRecords: async () => ({
      available: true as const,
      records: new Map<string, AuthUserRecord>(),
      reason: 'ok' as const,
    }),
    signInProject: () => ({
      ok: true as const,
      url: 'https://signin-test.supabase.co',
      serviceRoleKey: 'service-role',
      host: 'signin-test.supabase.co',
    }),
    ...overrides,
    out,
    calls,
    opened: 0,
  };
  return state as Io & { out: string[]; calls: string[]; opened: number };
}

function record(email: string): AuthUserRecord {
  return { email, last_sign_in_at: null, created_at: null, email_confirmed_at: null };
}

const APPLY = ['--local', '--apply', '--operator', 'ops@example.com'];

describe('stack-employer-delete main()', () => {
  it('a dry run deletes nothing and lists ids and counts only', async () => {
    const x = io();
    expect(await main(['--local', '--ids', `${ANA},${BEN}`], x)).toBe(0);
    const text = x.out.join('\n');
    expect(text).toContain(`${ANA}  items=2 groups=1`);
    expect(text).toContain(`${BEN}  items=0 groups=0`);
    expect(text).toContain('DRY RUN');
    expect(await t.db.select().from(stackItems)).toHaveLength(3);
    expect(await t.db.select().from(auditLog)).toHaveLength(0);
  });

  it('the output and the SQL it sends hold no product id and no label', async () => {
    const x = io();
    expect(await main([...APPLY, '--ids', `${ANA},${BEN}`, '--confirm-count', '2'], x)).toBe(0);
    for (const text of [x.out.join('\n'), x.calls.join('\n')]) {
      expect(text).not.toContain(PRODUCT);
      expect(text).not.toContain('acme-takeoff');
      expect(text).not.toContain('Acme Takeoff');
      expect(text).not.toContain(LABEL);
      expect(text).not.toContain(u(10));
    }
  });

  it('deletes the named lists, writes one audit row per account, and keeps the rest', async () => {
    const x = io();
    expect(
      await main(
        [...APPLY, '--ids', `${ANA},${BEN}`, '--confirm-count', '2', '--issue', 'AECI-1'],
        x,
      ),
    ).toBe(0);
    expect((await t.db.select().from(stackItems)).map((r) => r.profileId)).toEqual([KEEP]);
    expect((await t.db.select().from(stackGroups)).map((r) => r.profileId)).toEqual([KEEP]);

    const rows = await t.db.select().from(auditLog);
    expect(rows.map((r) => r.entityId).sort()).toEqual([ANA, BEN]);
    for (const row of rows) {
      expect(row.action).toBe(STACK_AUDIT_ACTIONS.employerDeleted);
      expect(row.actorType).toBe('system');
      expect(row.entityType).toBe('profile');
      expect(row.productId).toBeNull();
      expect(JSON.stringify(row)).not.toContain(PRODUCT);
      expect(JSON.stringify(row)).not.toContain(LABEL);
    }
    const ana = rows.find((r) => r.entityId === ANA)!;
    expect(ana.metadata).toEqual({
      source: 'employer_notice',
      basis: 'ids',
      operator: 'ops@example.com',
      issue: 'AECI-1',
      counts: { items: 2, groups: 1 },
    });
  });

  it('sends each account’s deletes and its audit row in one batch', async () => {
    const x = io();
    await main([...APPLY, '--ids', `${ANA},${BEN}`, '--confirm-count', '2'], x);
    const begin = x.calls.findIndex((c) => c.startsWith('BEGIN'));
    const commit = x.calls.findIndex((c) => c.startsWith('COMMIT'));
    expect(x.calls.filter((c) => c.startsWith('BEGIN'))).toHaveLength(1);
    const lines = x.calls.slice(begin + 1, commit);
    expect(lines).toHaveLength(6);
    for (const [i, id] of [ANA, BEN].entries()) {
      const [items, groups, audit] = lines.slice(i * 3, i * 3 + 3);
      expect(items).toMatch(/^delete from "stack_items"/);
      expect(groups).toMatch(/^delete from "stack_groups"/);
      expect(audit).toMatch(/^insert into "audit_log"/);
      for (const line of [items, groups, audit]) expect(line).toContain(id);
    }
  });

  it('a failed audit insert rolls back that batch’s deletes', async () => {
    const x = io();
    // A listener makes the audit insert fail inside the batch.
    t.onStatement((sqlText) => {
      if (sqlText.startsWith('insert into "audit_log"')) throw new Error('no audit');
    });
    await expect(main([...APPLY, '--ids', ANA, '--confirm-count', '1'], x)).rejects.toThrow();
    expect(await t.db.select().from(stackItems).where(eq(stackItems.profileId, ANA))).toHaveLength(
      2,
    );
    try {
      await expect(main([...APPLY, '--ids', ANA, '--confirm-count', '1'], x)).rejects.toThrow();
      expect(
        await t.db.select().from(stackItems).where(eq(stackItems.profileId, ANA)),
      ).toHaveLength(2);
    } finally {
      await t.exec(`DROP TRIGGER no_audit ON audit_log; DROP FUNCTION no_audit();`);
    }
  });

  it('refuses --apply without the matching --confirm-count', async () => {
    const x = io();
    expect(await main([...APPLY, '--ids', `${ANA},${BEN}`, '--confirm-count', '1'], x)).toBe(1);
    expect(await t.db.select().from(stackItems)).toHaveLength(3);
  });

  it('refuses any production run without --allow-production, before it connects', async () => {
    for (const argv of [
      ['--env', 'production', '--apply', '--operator', 'o@x.com', '--ids', ANA],
      ['--env', 'production', '--ids', ANA],
      ['--env', 'production', '--replay-since', '2026-12-01T00:00:00Z'],
    ]) {
      const x = io();
      expect(await main(argv, x)).toBe(1);
      expect(x.out.join('\n')).toContain('--allow-production');
      expect(x.opened).toBe(0);
    }
  });

  it('a dry run connects as readonly and --apply as app', async () => {
    const roles: string[] = [];
    const x = io();
    const open = x.openDb;
    x.openDb = (target) => {
      roles.push(`${target.tier}:${target.role}`);
      return open(target);
    };
    expect(await main(['--local', '--ids', ANA], x)).toBe(0);
    expect(await main([...APPLY, '--ids', ANA, '--confirm-count', '1'], x)).toBe(0);
    expect(roles).toEqual(['local:readonly', 'local:app']);
  });

  it('reports an id with no profile and deletes the rest', async () => {
    const x = io();
    expect(await main([...APPLY, '--ids', `${ANA},${u(999)}`, '--confirm-count', '1'], x)).toBe(0);
    expect(x.out.join('\n')).toContain(`No profile on this tier (nothing to delete): 1`);
    expect(await t.db.select().from(auditLog)).toHaveLength(1);
  });

  it('--domain picks accounts by exact sign-in domain and prints no email', async () => {
    const records = new Map([
      [ANA, record('ana@acme.com')],
      [BEN, record('Ben@ACME.com')],
      [KEEP, record('keep@sub.acme.com')],
    ]);
    const x = io({ listAuthRecords: async () => ({ available: true, records, reason: 'ok' }) });
    expect(await main([...APPLY, '--domain', 'acme.com', '--confirm-count', '2'], x)).toBe(0);
    expect(x.out.join('\n')).not.toContain('@');
    expect((await t.db.select().from(auditLog)).map((r) => r.entityId).sort()).toEqual([ANA, BEN]);
    expect(await t.db.select().from(stackItems)).toHaveLength(1);
    const meta = (await t.db.select().from(auditLog))[0]!.metadata as Record<string, unknown>;
    expect(meta.basis).toBe('domain');
    expect(JSON.stringify(meta)).not.toContain('acme');
  });

  it('--domain prints the sign-in host before the plan and reads that project', async () => {
    const records = new Map([[ANA, record('ana@acme.com')]]);
    const seen: Env[] = [];
    const x = io({
      listAuthRecords: async (env) => {
        seen.push(env);
        return { available: true, records, reason: 'ok' };
      },
    });
    expect(await main(['--local', '--domain', 'acme.com'], x)).toBe(0);
    const host = x.out.indexOf('Sign-in project: signin-test.supabase.co');
    const plan = x.out.findIndex((l) => l.includes('stack-employer-delete'));
    expect(host).toBeGreaterThanOrEqual(0);
    expect(plan).toBeGreaterThan(host);
    expect(seen).toEqual([
      {
        SUPABASE_URL: 'https://signin-test.supabase.co',
        SUPABASE_SERVICE_ROLE_KEY: 'service-role',
      },
    ]);
  });

  it('--domain that matches no sign-in account fails and names the project to check', async () => {
    const records = new Map([[ANA, record('ana@other.com')]]);
    for (const argv of [
      ['--local', '--domain', 'acme.com'],
      ['--env', 'production', '--allow-production', '--domain', 'acme.com'],
    ]) {
      const x = io({ listAuthRecords: async () => ({ available: true, records, reason: 'ok' }) });
      expect(await main(argv, x)).toBe(1);
      const text = x.out.join('\n');
      expect(text).toContain('Sign-in project: signin-test.supabase.co');
      expect(text).toContain('No sign-in account is at acme.com');
      expect(text).toContain('Check that SUPABASE_URL names the sign-in project');
      expect(text).not.toContain('Nothing to do');
      expect(x.opened).toBe(0); // no database read, no write
    }
  });

  it('--domain asks for the remote sign-in project on any --env, the local one on --local', async () => {
    const asked: boolean[] = [];
    const x = io({
      signInProject: (remote) => {
        asked.push(remote);
        return { ok: false, error: 'refused for the test' };
      },
      listAuthRecords: async () => {
        throw new Error('must not be read');
      },
    });
    expect(await main(['--env', 'staging', '--domain', 'acme.com'], x)).toBe(1);
    expect(await main(['--local', '--domain', 'acme.com'], x)).toBe(1);
    expect(asked).toEqual([true, false]);
    expect(x.out).toContain('refused for the test');
    expect(x.opened).toBe(0);
  });

  it('--ids never reads the sign-in project', async () => {
    const x = io({
      signInProject: () => {
        throw new Error('must not be read');
      },
    });
    expect(await main(['--local', '--ids', ANA], x)).toBe(0);
  });

  it('--domain refuses when the sign-in list cannot be read', async () => {
    const x = io({
      listAuthRecords: async () => ({ available: false, records: new Map(), reason: 'error' }),
    });
    expect(await main(['--local', '--domain', 'acme.com'], x)).toBe(1);
  });

  it('--replay-since lists every replayable deletion after the point, and nothing earlier', async () => {
    await t.db.insert(auditLog).values([
      {
        actorType: 'user',
        action: 'stack.deleted',
        entityType: 'profile',
        entityId: ANA,
        createdAt: '2026-12-05T00:00:00.000Z',
      },
      {
        actorType: 'user',
        action: 'account.deleted',
        entityType: 'profile',
        entityId: BEN,
        createdAt: '2026-12-06T00:00:00.000Z',
      },
      {
        actorType: 'system',
        action: 'stack.employer_deleted',
        entityType: 'profile',
        entityId: KEEP,
        createdAt: '2026-12-07T00:00:00.000Z',
      },
      {
        actorType: 'user',
        action: 'stack.item_removed',
        entityType: 'profile',
        entityId: u(5),
        createdAt: '2026-12-07T00:00:00.000Z',
      },
      {
        actorType: 'user',
        action: 'stack.deleted',
        entityType: 'profile',
        entityId: u(6),
        createdAt: '2026-11-01T00:00:00.000Z',
      },
    ]);
    const x = io();
    expect(await main(['--local', '--replay-since', '2026-12-01T00:00:00Z'], x)).toBe(0);
    const ids = x.out.filter((l) => /^[0-9a-f-]{36}$/.test(l));
    expect(ids).toEqual([KEEP, BEN, ANA]);
  });

  it('a replay run writes stack.restore_replayed rows from an ids file', async () => {
    const x = io({ readFile: () => `# replay\n${ANA}\n\n${BEN}\n` });
    const argv = [
      ...APPLY,
      '--ids-file',
      'ids.txt',
      '--reason',
      'restore-replay',
      '--confirm-count',
      '2',
    ];
    expect(await main(argv, x)).toBe(0);
    const rows = await t.db.select().from(auditLog);
    expect(rows.map((r) => r.action)).toEqual([
      STACK_AUDIT_ACTIONS.restoreReplayed,
      STACK_AUDIT_ACTIONS.restoreReplayed,
    ]);
    expect((rows[0]!.metadata as Record<string, unknown>).basis).toBe('replay');
  });
});

describe('resolveSignInProject', () => {
  const SHELL = {
    SUPABASE_URL: 'https://prod-ref.supabase.co',
    SUPABASE_SERVICE_ROLE_KEY: 'shell-key',
  };
  const devVars = (name: string) =>
    ({ SUPABASE_URL: 'http://127.0.0.1:54321', SUPABASE_SERVICE_ROLE_KEY: 'dev-key' })[name] ?? '';

  it('a remote tier takes both values from the shell and names the host', () => {
    expect(resolveSignInProject(true, SHELL, devVars)).toEqual({
      ok: true,
      url: 'https://prod-ref.supabase.co',
      serviceRoleKey: 'shell-key',
      host: 'prod-ref.supabase.co',
    });
  });

  it('a remote tier never falls back to .dev.vars', () => {
    const read: string[] = [];
    const spy = (name: string) => (read.push(name), devVars(name));
    for (const shell of [
      {},
      { SUPABASE_URL: SHELL.SUPABASE_URL },
      { SUPABASE_SERVICE_ROLE_KEY: 'shell-key' },
      { SUPABASE_URL: '  ', SUPABASE_SERVICE_ROLE_KEY: '' },
    ]) {
      const got = resolveSignInProject(true, shell, spy);
      expect(got.ok).toBe(false);
      if (got.ok) continue;
      expect(got.error).toContain('in the shell environment');
      expect(got.error).toContain('.dev.vars is not read for a remote tier');
    }
    expect(read).toEqual([]);
    const one = resolveSignInProject(true, { SUPABASE_URL: SHELL.SUPABASE_URL }, devVars);
    expect(one.ok ? '' : one.error).toContain('needs SUPABASE_SERVICE_ROLE_KEY in');
  });

  it('a local run keeps the .dev.vars fallback, and the shell wins', () => {
    expect(resolveSignInProject(false, {}, devVars)).toEqual({
      ok: true,
      url: 'http://127.0.0.1:54321',
      serviceRoleKey: 'dev-key',
      host: '127.0.0.1:54321',
    });
    const mixed = resolveSignInProject(false, { SUPABASE_URL: SHELL.SUPABASE_URL }, devVars);
    expect(mixed.ok && mixed.host).toBe('prod-ref.supabase.co');
    expect(resolveSignInProject(false, {}, () => '').ok).toBe(false);
  });

  it('refuses a SUPABASE_URL that is not a URL', () => {
    const got = resolveSignInProject(true, { ...SHELL, SUPABASE_URL: 'prod-ref' }, devVars);
    expect(got).toEqual({ ok: false, error: 'SUPABASE_URL is not a URL. Nothing read.' });
  });
});

describe('employerDeletionStatements', () => {
  it('runs as one runBatch with one audit row per account', async () => {
    const stmts = employerDeletionStatements(
      t.db,
      [
        { id: ANA, items: 2, groups: 1 },
        { id: BEN, items: 0, groups: 0 },
      ],
      { reason: 'employer', operator: 'o@x.com', basis: 'ids' },
    );
    await runBatch(t.db, stmts as BatchTuple);
    expect(await t.db.select().from(auditLog)).toHaveLength(2);
    expect((await t.db.select().from(stackItems)).map((r) => r.profileId)).toEqual([KEEP]);
  });
});

describe('stackCountsQuery', () => {
  it('selects ids and counts only', () => {
    const q = stackCountsQuery(t.db, [ANA]).toSQL().sql;
    expect(q).not.toMatch(/"product_id"|"label"|"group_id"/);
  });
});

describe('parseEmployerDeletionArgs', () => {
  it.each([
    [[], 'exactly one of --local'],
    [['--local', '--env', 'staging', '--ids', ANA], 'exactly one of --local'],
    [['--env', 'prod', '--ids', ANA], '--env must be one of'],
    [['--local'], 'Name the accounts one way'],
    [['--local', '--ids', ANA, '--domain', 'acme.com'], 'Name the accounts one way'],
    [['--local', '--ids', "x'; drop"], 'Not an account id'],
    [['--local', '--domain', 'acme'], 'Not a domain'],
    [['--local', '--ids', ANA, '--apply'], '--operator'],
    [['--local', '--replay-since', 'yesterday'], 'ISO 8601'],
    [['--local', '--replay-since', '2026-12-01', '--apply', '--operator', 'o'], 'only lists ids'],
    [['--local', '--domain', 'a.com', '--reason', 'restore-replay'], 'employer notice only'],
    [['--local', '--ids', ANA, '--force'], 'Unknown flag'],
  ])('%j refuses', (argv, message) => {
    const r = parseEmployerDeletionArgs(argv);
    expect(r.ok).toBe(false);
    expect(r.ok ? '' : r.error).toContain(message);
  });

  it('ignores the bare -- that pnpm passes through', () => {
    expect(parseEmployerDeletionArgs(['--', '--local', '--ids', ANA]).ok).toBe(true);
  });

  it.each(['gmail.com', 'GMAIL.com', '@outlook.com', 'yahoo.co.uk'])(
    'refuses the free mailbox domain %s, alone or beside an employer domain',
    (domain) => {
      for (const argv of [
        ['--env', 'production', '--domain', domain],
        ['--local', '--domain', 'acme.com', '--domain', domain],
      ]) {
        const r = parseEmployerDeletionArgs(argv);
        expect(r.ok).toBe(false);
        expect(r.ok ? '' : r.error).toContain('refuses a free mailbox domain');
        expect(r.ok ? '' : r.error).toContain(domain.toLowerCase().replace(/^@/, ''));
      }
    },
  );

  it('refuses every domain on the shared free-mailbox list', () => {
    expect(FREE_EMAIL_DOMAINS.size).toBeGreaterThan(0);
    for (const domain of FREE_EMAIL_DOMAINS) {
      expect(parseEmployerDeletionArgs(['--local', '--domain', domain]).ok, domain).toBe(false);
    }
  });

  it('main() refuses a free mailbox domain as a usage error, before any read', async () => {
    const x = io({
      signInProject: () => {
        throw new Error('must not be read');
      },
    });
    expect(await main(['--env', 'production', '--domain', 'gmail.com'], x)).toBe(2);
    expect(x.opened).toBe(0);
  });

  it('lowercases a domain and drops a leading @', () => {
    const r = parseEmployerDeletionArgs(['--env', 'staging', '--domain', '@ACME.com']);
    expect(r.ok && r.args.domains).toEqual(['acme.com']);
  });
});

describe('helpers', () => {
  it('accountIdsAtDomains matches the exact domain only', () => {
    const records = new Map([
      ['a', record('x@acme.com')],
      ['b', record('x@acme.com.evil.io')],
      ['c', record('x@sub.acme.com')],
      ['d', { ...record(''), email: null }],
    ]);
    expect(accountIdsAtDomains(records, ['acme.com'])).toEqual(['a']);
  });
  it('parseIdsFile skips blanks and comments and refuses a bad id', () => {
    expect(parseIdsFile(`# x\n${ANA}\n${ANA}\n`)).toEqual({ ok: true, ids: [ANA] });
    expect(parseIdsFile('bad id').ok).toBe(false);
  });
  it('chunkAccounts splits at the batch size', () => {
    expect(chunkAccounts([1, 2, 3], 2)).toEqual([[1, 2], [3]]);
  });
});
