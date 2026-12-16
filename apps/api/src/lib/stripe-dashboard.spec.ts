/**
 * AECI-1951: the admin billing tab's Stripe Dashboard link opens the right account.
 */
import { describe, expect, it } from 'vitest';

import { stripeCustomerDashboardUrl } from './stripe-dashboard';

describe('stripeCustomerDashboardUrl', () => {
  it('links the live account on production, whatever the var says', () => {
    expect(
      stripeCustomerDashboardUrl(
        { ENV: 'production', STRIPE_DASHBOARD_ACCOUNT_ID: 'acct_1Sandbox' },
        'cus_123',
      ),
    ).toBe('https://dashboard.stripe.com/customers/cus_123');
  });

  it.each(['staging', 'demo', 'development'] as const)(
    'links the sandbox account in test mode on %s when the var is set',
    (env) => {
      expect(
        stripeCustomerDashboardUrl(
          { ENV: env, STRIPE_DASHBOARD_ACCOUNT_ID: 'acct_1QnDn3MGrP' },
          'cus_123',
        ),
      ).toBe('https://dashboard.stripe.com/acct_1QnDn3MGrP/test/customers/cus_123');
    },
  );

  it('falls back to plain test mode when the sandbox id is empty or malformed', () => {
    for (const account of [undefined, '', '  ', 'sk_test_oops', 'acct_1/../x']) {
      expect(
        stripeCustomerDashboardUrl(
          { ENV: 'staging', STRIPE_DASHBOARD_ACCOUNT_ID: account },
          'cus_9',
        ),
      ).toBe('https://dashboard.stripe.com/test/customers/cus_9');
    }
  });

  it('treats an unknown tier as test mode, never live', () => {
    expect(stripeCustomerDashboardUrl({}, 'cus_1')).toBe(
      'https://dashboard.stripe.com/test/customers/cus_1',
    );
  });

  it('has no link without a customer, and encodes the id', () => {
    expect(stripeCustomerDashboardUrl({ ENV: 'production' }, null)).toBeNull();
    expect(stripeCustomerDashboardUrl({ ENV: 'production' }, 'cus_a/b')).toBe(
      'https://dashboard.stripe.com/customers/cus_a%2Fb',
    );
  });
});
