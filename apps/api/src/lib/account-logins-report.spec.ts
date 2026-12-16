/**
 * `ops:check-account-logins` core (AECI-2405, plan P7): argv and the report line.
 */

import { describe, expect, it } from 'vitest';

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
      source: { label: 'local', flags: ['--local'] },
    });
    expect(parseCheckLoginsArgs(['--all-seats', '--env', 'production'])).toMatchObject({
      mode: 'all-seats',
      source: { db: 'aeci-app-production', flags: ['--env', 'production', '--remote'] },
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
