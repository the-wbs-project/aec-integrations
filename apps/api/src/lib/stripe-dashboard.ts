/**
 * AECI-1951: the Stripe Dashboard page of a customer, for `/admin/vendors/:id?tab=billing`.
 *
 * Each tier bills through its own Stripe account (`wrangler.jsonc`, `STRIPE_SECRET_KEY`):
 * production is the live account, and staging (with local dev) and demo are two separate
 * sandboxes. A Dashboard link has to open the right one.
 *
 *   - Production: `https://dashboard.stripe.com/customers/{id}`, the live account.
 *   - Any other tier, with `STRIPE_DASHBOARD_ACCOUNT_ID` set to the sandbox's `acct_…`:
 *     `https://dashboard.stripe.com/{acct}/test/customers/{id}`, which opens that sandbox
 *     whichever account the operator last used.
 *   - Any other tier with the var empty: `https://dashboard.stripe.com/test/customers/{id}`.
 *     It opens test mode of the account the operator is signed in to, which is right only
 *     when that is the tier's sandbox. The var closes that gap once it is known.
 *
 * The var is a plain, non-secret wrangler var: an account id grants nothing.
 */

import type { Env } from '../env';

const DASHBOARD = 'https://dashboard.stripe.com';
const ACCOUNT_ID = /^acct_[A-Za-z0-9]+$/;

export function stripeCustomerDashboardUrl(
  env: Pick<Env, 'ENV' | 'STRIPE_DASHBOARD_ACCOUNT_ID'>,
  customerId: string | null,
): string | null {
  if (!customerId) return null;
  const customer = encodeURIComponent(customerId);
  if (env.ENV === 'production') return `${DASHBOARD}/customers/${customer}`;
  const account = env.STRIPE_DASHBOARD_ACCOUNT_ID?.trim() ?? '';
  return ACCOUNT_ID.test(account)
    ? `${DASHBOARD}/${account}/test/customers/${customer}`
    : `${DASHBOARD}/test/customers/${customer}`;
}
