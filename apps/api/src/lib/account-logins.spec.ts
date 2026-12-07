/**
 * The seat-grant sign-in rule (AECI-2405, plan P1/P2). Pure cases for
 * `classifyAccountLogins`, plus `checkAccountLogins` over an injected read.
 *
 * The case that earns its keep is the DRIFT case: a login planted before the account
 * was confirmed, whose data a later sign-in has made look clean. R1 must still find
 * it, because GoTrue never rewrites an identity's `created_at`.
 */

import { describe, expect, it } from 'vitest';

import { TEST_ENV } from '../test/helpers';
import {
  MICROSOFT_CONSUMER_TENANT,
  checkAccountLogins,
  classifyAccountLogins,
  microsoftTenant,
  type AccountLogins,
  type RawIdentity,
} from './account-logins';

const EMAIL = 'jane@acme.com';
const CONFIRMED = '2026-12-01T10:00:00.000Z';
const WORK_TENANT = '11111111-2222-4333-8444-555555555555';

/** `seconds` relative to confirmation: negative is before. */
function at(seconds: number): string {
  return new Date(Date.parse(CONFIRMED) + seconds * 1000).toISOString();
}

function identity(
  over: Partial<RawIdentity> & { data?: Record<string, unknown> } = {},
): RawIdentity {
  const { data, ...rest } = over;
  return {
    id: 'sub-1',
    identity_id: 'ident-1',
    provider: 'google',
    created_at: at(0),
    identity_data: { email: EMAIL, ...data },
    ...rest,
  };
}

function azure(
  claims: Record<string, unknown> | undefined,
  over: Partial<RawIdentity> & { data?: Record<string, unknown> } = {},
): RawIdentity {
  return identity({
    provider: 'azure',
    ...over,
    data: { ...(claims === undefined ? {} : { custom_claims: claims }), ...over.data },
  });
}

function account(identities: RawIdentity[], over: Partial<AccountLogins> = {}): AccountLogins {
  return { email: EMAIL, emailConfirmedAt: CONFIRMED, identities, ...over };
}

function rulesOf(user: AccountLogins): string[] {
  const verdict = classifyAccountLogins(user);
  return verdict.verdict === 'unproven' ? verdict.logins.flatMap((l) => l.rules) : [];
}

const EMAIL_IDENTITY = identity({ provider: 'email', identity_data: { email: 'other@x.com' } });

describe('classifyAccountLogins: the account', () => {
  it('reads an unconfirmed account as unproven, whatever its logins', () => {
    expect(classifyAccountLogins(account([identity()], { emailConfirmedAt: null }))).toEqual({
      verdict: 'unproven',
      reason: 'unconfirmed_account',
      logins: [],
    });
  });

  it('reads a confirmed account with no identities as clean', () => {
    expect(classifyAccountLogins(account([]))).toEqual({ verdict: 'clean' });
  });

  it('never judges the email identity itself', () => {
    expect(classifyAccountLogins(account([EMAIL_IDENTITY]))).toEqual({ verdict: 'clean' });
  });
});

describe('R1: created before confirmation', () => {
  it.each([
    [0, true],
    [-9, true],
    [-11, false],
    [-86_400, false],
    [3_600, true],
  ])('a login created %i s from confirmation is clean: %s', (seconds, clean) => {
    const verdict = classifyAccountLogins(account([identity({ created_at: at(seconds) })]));
    expect(verdict.verdict === 'clean').toBe(clean);
    if (!clean)
      expect(rulesOf(account([identity({ created_at: at(seconds) })]))).toEqual([
        'created_before_confirmation',
      ]);
  });

  it('fails a login whose created_at is unreadable', () => {
    expect(rulesOf(account([identity({ created_at: 'not a date' })]))).toEqual([
      'created_before_confirmation',
    ]);
  });
});

describe('R2: a different address', () => {
  it('passes an exact match', () => {
    expect(classifyAccountLogins(account([identity()])).verdict).toBe('clean');
  });

  it('passes a match that differs only in case and whitespace', () => {
    expect(
      classifyAccountLogins(account([identity({ data: { email: '  Jane@ACME.com ' } })])).verdict,
    ).toBe('clean');
  });

  it('fails a mismatch', () => {
    expect(rulesOf(account([identity({ data: { email: 'mallory@acme.com' } })]))).toEqual([
      'different_address',
    ]);
  });

  it('fails a login with no address', () => {
    expect(rulesOf(account([identity({ identity_data: {} })]))).toEqual(['different_address']);
  });

  it('fails every login when the account itself has no address', () => {
    expect(rulesOf(account([identity()], { email: null }))).toEqual(['different_address']);
  });
});

describe('R3: Microsoft did not verify the domain', () => {
  it.each([
    [true, true],
    ['1', true],
    ['true', true],
    [false, false],
    ['0', false],
    [1, false],
    [undefined, false],
  ])('a work login with xms_edov %j is clean: %s', (edov, clean) => {
    const claims = { tid: WORK_TENANT, ...(edov === undefined ? {} : { xms_edov: edov }) };
    const user = account([azure(claims)]);
    expect(classifyAccountLogins(user).verdict === 'clean').toBe(clean);
    if (!clean) expect(rulesOf(user)).toEqual(['microsoft_domain_unverified']);
  });

  it('exempts a personal (consumer tenant) login without xms_edov', () => {
    expect(
      classifyAccountLogins(account([azure({ tid: MICROSOFT_CONSUMER_TENANT })])).verdict,
    ).toBe('clean');
  });

  it('exempts a personal login with xms_edov false too', () => {
    expect(
      classifyAccountLogins(account([azure({ tid: MICROSOFT_CONSUMER_TENANT, xms_edov: false })]))
        .verdict,
    ).toBe('clean');
  });

  it('still applies R1 and R2 to a personal login', () => {
    const user = account([
      azure(
        { tid: MICROSOFT_CONSUMER_TENANT },
        { created_at: at(-60), data: { email: 'mallory@outlook.com' } },
      ),
    ]);
    expect(rulesOf(user)).toEqual(['created_before_confirmation', 'different_address']);
  });

  it('reads the tenant from iss when custom_claims has no tid', () => {
    const iss = `https://login.microsoftonline.com/${MICROSOFT_CONSUMER_TENANT}/v2.0`;
    expect(classifyAccountLogins(account([azure({}, { data: { iss } })])).verdict).toBe('clean');
    expect(microsoftTenant({ iss })).toBe(MICROSOFT_CONSUMER_TENANT);
  });

  it('reads the tenant only from the exact GoTrue issuer shape', () => {
    const base = 'https://login.microsoftonline.com';
    expect(microsoftTenant({ iss: `${base}/${WORK_TENANT}/v2.0/` })).toBe(WORK_TENANT);
    expect(microsoftTenant({ iss: `${base.toUpperCase()}/${WORK_TENANT}/v2.0` })).toBe(WORK_TENANT);
    // A CIAM-style host with a GUID subdomain, a B2C host, a v1 issuer, a suffix, http.
    for (const iss of [
      `https://${MICROSOFT_CONSUMER_TENANT}.ciamlogin.com/${MICROSOFT_CONSUMER_TENANT}/v2.0`,
      `https://evil.b2clogin.com/${MICROSOFT_CONSUMER_TENANT}/v2.0`,
      `https://sts.windows.net/${MICROSOFT_CONSUMER_TENANT}/`,
      `${base}/${MICROSOFT_CONSUMER_TENANT}/v2.0/extra`,
      `http://login.microsoftonline.com/${MICROSOFT_CONSUMER_TENANT}/v2.0`,
      `${base}/not-a-guid-but-thirty-six-chars-long/v2.0`,
    ]) {
      expect(microsoftTenant({ iss })).toBeNull();
    }
  });

  it('fails R3 for a consumer GUID in a CIAM-style iss with no tid', () => {
    const iss = `https://${MICROSOFT_CONSUMER_TENANT}.ciamlogin.com/${MICROSOFT_CONSUMER_TENANT}/v2.0`;
    expect(rulesOf(account([azure({}, { data: { iss } })]))).toEqual([
      'microsoft_domain_unverified',
    ]);
  });

  it('accepts a tid only when the whole value is a GUID', () => {
    expect(microsoftTenant({ custom_claims: { tid: ` ${WORK_TENANT} ` } })).toBe(WORK_TENANT);
    expect(
      microsoftTenant({ custom_claims: { tid: `x-${MICROSOFT_CONSUMER_TENANT}` } }),
    ).toBeNull();
  });

  it('fails an Azure login with no readable tenant', () => {
    expect(rulesOf(account([azure(undefined)]))).toEqual(['microsoft_domain_unverified']);
  });

  it('fails an Azure login with no readable tenant even when xms_edov is true', () => {
    for (const xms_edov of [true, '1', 'true']) {
      expect(rulesOf(account([azure({ xms_edov })]))).toEqual(['microsoft_domain_unverified']);
    }
    const ciam = `https://${MICROSOFT_CONSUMER_TENANT}.ciamlogin.com/${MICROSOFT_CONSUMER_TENANT}/v2.0`;
    expect(rulesOf(account([azure({ xms_edov: true }, { data: { iss: ciam } })]))).toEqual([
      'microsoft_domain_unverified',
    ]);
  });

  it('does not apply R3 to Google or LinkedIn', () => {
    expect(
      classifyAccountLogins(
        account([identity({ provider: 'google' }), identity({ provider: 'linkedin_oidc' })]),
      ).verdict,
    ).toBe('clean');
  });
});

describe('identity ids and unreadable entries', () => {
  it('records the identity_id, never the provider id', () => {
    const user = account([azure({ xms_edov: false, tid: WORK_TENANT })]);
    const verdict = classifyAccountLogins(user);
    expect(verdict.verdict === 'unproven' && verdict.logins[0]?.identityId).toBe('ident-1');
  });

  it("records 'unknown' when identity_id is absent, and still refuses", () => {
    const user = account([
      azure({ xms_edov: false, tid: WORK_TENANT }, { identity_id: undefined }),
    ]);
    const verdict = classifyAccountLogins(user);
    expect(verdict.verdict).toBe('unproven');
    expect(verdict.verdict === 'unproven' && verdict.logins[0]?.identityId).toBe('unknown');
    expect(JSON.stringify(verdict)).not.toContain('sub-1');
  });

  it('reads a null or non-object entry as an unproven login, never a throw', () => {
    for (const entry of [null, 'azure', 42, []]) {
      const verdict = classifyAccountLogins(account([entry as unknown as RawIdentity]));
      expect(verdict.verdict).toBe('unproven');
    }
  });
});

describe('the drift case: data made clean after the plant', () => {
  it('still refuses a planted Azure login that now reads work tenant, edov true and the account email', () => {
    const planted = azure(
      { tid: WORK_TENANT, xms_edov: true, email: EMAIL },
      { created_at: at(-3_600), identity_id: 'planted-1' },
    );
    expect(classifyAccountLogins(account([EMAIL_IDENTITY, planted]))).toEqual({
      verdict: 'unproven',
      reason: 'unproven_login',
      logins: [
        { identityId: 'planted-1', provider: 'azure', rules: ['created_before_confirmation'] },
      ],
    });
  });

  it.each(['google', 'linkedin_oidc'])('does the same for a planted %s login', (provider) => {
    const planted = identity({ provider, created_at: at(-3_600) });
    expect(rulesOf(account([EMAIL_IDENTITY, planted]))).toEqual(['created_before_confirmation']);
  });

  it('never reads identity_data.email_verified', () => {
    const planted = identity({ created_at: at(-3_600), data: { email_verified: true } });
    expect(classifyAccountLogins(account([planted])).verdict).toBe('unproven');
  });
});

describe('checkAccountLogins', () => {
  it('classifies what the read returned', async () => {
    const check = await checkAccountLogins(TEST_ENV, 'u-1', async () => ({
      ok: true,
      user: account([identity({ created_at: at(-60) })]),
    }));
    expect(check.verdict).toBe('unproven');
  });

  it.each(['no_credentials', 'not_found', 'http_error', 'error', 'malformed'] as const)(
    'reads a %s failure as unavailable',
    async (reason) => {
      expect(
        await checkAccountLogins(TEST_ENV, 'u-1', async () => ({ ok: false, reason })),
      ).toEqual({ verdict: 'unavailable', reason });
    },
  );

  it('reads absent credentials as unavailable through the real seam', async () => {
    expect(await checkAccountLogins(TEST_ENV, 'u-1')).toEqual({
      verdict: 'unavailable',
      reason: 'no_credentials',
    });
  });
});
