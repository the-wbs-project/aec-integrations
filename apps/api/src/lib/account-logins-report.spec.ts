/**
 * `ops:check-account-logins` core (AECI-2405, plan P7): argv and the report line.
 */

import { describe, expect, it, vi } from 'vitest';

import { main } from '../../scripts/check-account-logins';
import { scriptDbOver } from '../../scripts/lib/pg-script-db';
import { profiles } from '../db/schema';
import { makeTestDb } from '../test/d1';

import { formatLoginsVerdict, parseCheckLoginsArgs } from './account-logins-report';

const ID = '00000000-0000-4000-8000-000000000001';

describe('parseCheckLoginsArgs', () => {
  it('takes one user id', () => {
    expect(parseCheckLoginsArgs(['--', ID])).toEqual({ ok: true, mode: 'one', userId: ID });
  });

  it('refuses a missing or malformed id', () => {
    expect(parseCheckLoginsArgs([]).ok).toBe(false);
    expect(parseCheckLoginsArgs(["x' OR 1=1"]).ok).toBe(false);
  });

  it('needs an explicit source for --all-seats, never a default', () => {
    expect(parseCheckLoginsArgs(['--all-seats']).ok).toBe(false);
    expect(parseCheckLoginsArgs(['--all-seats', '--env', 'prod']).ok).toBe(false);
    expect(parseCheckLoginsArgs(['--all-seats', '--local'])).toMatchObject({
      mode: 'all-seats',
      source: { label: 'local' },
    });
    expect(parseCheckLoginsArgs(['--all-seats', '--env', 'staging'])).toMatchObject({
      mode: 'all-seats',
      source: { label: 'staging' },
    });
  });

  it('reads production seats only with --allow-production (AECI-2636)', () => {
    const prod = ['--all-seats', '--env', 'production'];
    const refused = parseCheckLoginsArgs(prod);
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error).toMatch(/--allow-production/);
    expect(parseCheckLoginsArgs([...prod, '--allow-production'])).toMatchObject({
      mode: 'all-seats',
      source: { label: 'production' },
    });
  });
});

describe('formatLoginsVerdict', () => {
  it('prints each verdict with ids, providers and rules, never an address', () => {
    expect(formatLoginsVerdict(ID, { verdict: 'clean' })).toBe(`${ID}  clean`);
    expect(formatLoginsVerdict(ID, { verdict: 'unavailable', reason: 'not_found' })).toContain(
      'UNAVAILABLE (not_found)',
    );
    const line = formatLoginsVerdict(ID, {
      verdict: 'unproven',
      reason: 'unproven_login',
      logins: [{ identityId: 'i-1', provider: 'azure', rules: ['different_address'] }],
    });
    expect(line).toBe(`${ID}  UNPROVEN (unproven_login)  azure:i-1 [different_address]`);
    expect(line).not.toContain('@');
  });
});

describe('--all-seats on Postgres (AECI-2636)', () => {
  it('checks every vendor_admin and admin profile, and only those', async () => {
    const t = await makeTestDb();
    const ADMIN = '00000000-0000-4000-8000-0000000000a1';
    const SEAT = '00000000-0000-4000-8000-0000000000a2';
    const USER = '00000000-0000-4000-8000-0000000000a3';
    await t.db.insert(profiles).values([
      { id: ADMIN, role: 'admin' },
      { id: SEAT, role: 'vendor_admin' },
      { id: USER, role: 'reviewer' },
    ]);
    const check = vi.fn(async () => ({ verdict: 'clean' as const }));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const code = await main(['--all-seats', '--local'], {
        sdb: scriptDbOver(t.db.$client),
        env: { SUPABASE_URL: 'http://127.0.0.1:1', SUPABASE_SERVICE_ROLE_KEY: 'k' },
        check,
      });
      expect(code).toBe(0);
      expect(check.mock.calls.map((c) => (c as unknown[])[1])).toEqual([ADMIN, SEAT]);
    } finally {
      log.mockRestore();
      t.dispose();
    }
  });
});
