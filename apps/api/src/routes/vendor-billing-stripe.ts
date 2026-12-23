/**
 * The owner's Stripe routes on the Billing tab (AECI-1501, E9.3 of the AECI-1339 epic;
 * `docs/VENDOR_SIGNUP_PROCESS.md` §2 decisions 7 to 10 and 13, §3 steps 4 and 7).
 * Contract: `packages/shared/src/api/vendor-billing.ts`, `API_CONTRACTS.md` §6.14.
 *
 *   POST /api/vendor/billing/checkout        a Checkout Session for a new subscription
 *   POST /api/vendor/billing/licenses/add    raise the subscription's quantity
 *   POST /api/vendor/billing/portal          a Customer Portal session, also for a
 *                                            lapsed customer (invoices and receipts)
 *
 * ── GATES, IN ORDER ─────────────────────────────────────────────────────────────
 * `requireVendor()` then `rateLimit('write')` at registration, the order of every
 * Billing write. Then `requireSeatOwner()` here: billing is an owner's act (decision
 * 10), so a member seat gets `403`. Then the tier gate: `503 STRIPE_UNAVAILABLE`
 * unless {@link stripeRoutesReady}. No capability gate (the fourth named exception of
 * `API_CONTRACTS.md` §6.14 invariant 3).
 *
 * ── LICENSES ARE WEBHOOK-OWNED ──────────────────────────────────────────────────
 * None of these routes writes a license. Checkout and add only ask Stripe for money.
 * The licenses land when `POST /api/webhooks/stripe` (E9.2) syncs the subscription,
 * so the tab re-reads `GET /api/vendor/billing` after the redirect back. The one D1
 * write here is the Stripe customer id on the billing account, with its audit row.
 *
 * ── WHAT "A LIVE STRIPE SUBSCRIPTION" MEANS ─────────────────────────────────────
 * Live licenses (`ended_at IS NULL`) on the account carrying a `stripe_subscription_id`
 * ({@link loadLiveStripeSubscriptions}). The interval comes from the rows: monthly rows
 * have `ends_at` NULL, annual rows carry the period end (epic plan P0). A subscription
 * Stripe holds but the webhook has not yet synced is invisible to D1, so checkout also
 * lists the customer's subscriptions, and its open Checkout Sessions, in Stripe before
 * it opens a session, and fails closed when either read fails. Add and the portal read
 * D1 only; the reconcile job (E9.5) closes their gap.
 *
 * ── IDEMPOTENCY KEYS ────────────────────────────────────────────────────────────
 *   - customer: `aeci-customer-<billing account id>`. Two racing first checkouts get the
 *     same customer. The params carry only account data, so the key never sees two
 *     different bodies.
 *   - checkout: account, owner, interval, quantity and the UTC minute. A double click
 *     returns the same session. The key alone cannot stop a second payable session (a
 *     click a minute later, or another interval), so checkout first lists the
 *     customer's open sessions: one for exactly this purchase is reused, and every
 *     other one is expired before a new one opens.
 *   - add: subscription, the quantity Stripe reported, the delta, and the expiry of
 *     any `pending_update` an earlier unpaid add left. A double click reads the same
 *     quantity, so Stripe replays the first update. A later click reads the raised
 *     quantity and adds again, which is what the owner asked for.
 *     The update sends `payment_behavior=pending_if_incomplete`, so the quantity rises
 *     only once the pro-rated invoice is paid. Stripe still answers 200 when it is not,
 *     with a `pending_update`, and the route turns that into
 *     `409 STRIPE_PAYMENT_INCOMPLETE`. A later add replaces the pending one: Stripe
 *     voids the earlier invoice, so the two can never both land.
 *   - portal: account and the UTC minute.
 *
 * ── STATEMENT DESCRIPTOR (R3, 2026-10-28) ───────────────────────────────────────
 * Subscription-mode Checkout takes no statement descriptor suffix. Stripe documents
 * `statement_descriptor_suffix` only under `payment_intent_data` (payment mode), and
 * `subscription_data.invoice_settings` takes no descriptor. Stripe creates subscription
 * charges itself, so the card statement reads the account
 * descriptor, or a Product's `statement_descriptor` if one is set in the dashboard.
 * Nothing is sent here.
 *
 * ── THE RENEWAL DISCLOSURE (AECI-1596, counsel Q7) ──────────────────────────────
 * 15 U.S.C. 8403 wants the material terms before billing details are collected. Stripe
 * documents no slot above its card fields, so the Pay by card panel states them before
 * the redirect, and `custom_text.submit` repeats them on Stripe's page. The terms box
 * keeps its own one sentence: ticking it stays a separate act, and the agreement quotes
 * that sentence. The text carries a date, so an open session from an earlier UTC day is
 * never reused.
 *
 * ── THE UNUSED-SUBSCRIPTIONS WARNING (AECI-1865) ───────────────────────────────
 * Checkout and add work out how many subscriptions the purchase would leave on no
 * product ({@link loadPurchaseCounts}, `unusedAfterPurchase`). When that is above zero
 * the body must carry `unused_acknowledged` equal to it, or the route answers `409
 * UNUSED_SUBSCRIPTIONS_UNACKNOWLEDGED` before any Stripe call. Exact, so a tab whose
 * counts went stale is refused. The count rides the Checkout Session's metadata (and so
 * its idempotency digest and the open-session match), the customer-link audit row, and
 * the subscription's metadata on an add.
 *
 * ── NO PRODUCT THAT CAN HOLD ONE (AECI-2044, ruling 6 on AECI-2035) ─────────────
 * An Integration platform, or a connector with no kind, holds no subscription. A
 * Sync Service, an application and a hybrid do (`lib/subscribable-products.ts`). So
 * `assignableProductsWhere` leaves the others out, and checkout and add answer `409
 * NO_SUBSCRIBABLE_PRODUCT` before any Stripe call when the vendor owns products and
 * none can hold one. Renewals and the webhook are untouched: a subscription already on
 * a product stays there.
 *
 * ── THE SHORT-FORM CAP (AECI-1617, counsel Q15) ─────────────────────────────────
 * Clickwrap fails on surprise terms, so the agreement's cap and damages exclusion sit
 * beside the box too, in `custom_text.submit` and on the panel. The box stays one sentence.
 */

import {
  AddStripeLicensesRequestSchema,
  AddStripeLicensesResponseSchema,
  ApiErrorCode,
  PLANS_PAGE_CURRENT_VERSION,
  StripeCheckoutRequestSchema,
  StripeRedirectResponseSchema,
  type AddStripeLicensesResponse,
  type StripeBillingInterval,
  type StripeRedirectResponse,
  unusedAfterPurchase,
} from '@aeci/shared';
import { nextRenewalDay } from '@aeci/shared/entitlements';
import { and, asc, eq, isNotNull, isNull, notExists, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';

import type { Db } from '../db/client';
import { getDb } from '../db/client';
import {
  auditLog,
  billingAccounts,
  licenses,
  productVendors,
  products,
  vendors,
} from '../db/schema';
import type { Env } from '../env';
import { ApiError, notFoundError } from '../errors';
import { json } from '../http';
import {
  noSubscribableProductError,
  ownsOnlyUnsubscribableProducts,
  subscribableProductSql,
} from '../lib/subscribable-products';
import { loadCheckoutSigner } from '../lib/agreement-acceptances';
import type { BatchTuple } from '../lib/audit';
import { auditActorType } from '../lib/authz';
import { stripeCustomerLinkStatements } from '../lib/billing-account';
import { formatLongDay, formatUsd, parseRecipients } from '../lib/email';
import { validateResponseInDev, writeDb, type DbFactory } from '../lib/handler-utils';
import { loadLegalInForce } from '../lib/legal-in-force';
import { publicSiteBase } from '../lib/public-urls';
import {
  stripeCheckoutAvailable,
  stripeClientFromEnv,
  stripeId,
  stripePortalConfigFor,
  subscriptionInterval,
  subscriptionQuantity,
  type StripeCheckoutSession,
  type StripeClient,
  type StripeFailure,
  type StripeMetadata,
  type StripeSubscriptionStatus,
} from '../lib/stripe';
import {
  afterVendorWrite,
  AUDIT_SOURCE,
  parseJsonBody,
  requireSeatOwner,
  sessionVendorId,
  sessionVendorPlan,
  type VendorContext,
} from './vendor-shared';
import { runBatch } from '../db/batch';

/** Builds the Stripe client for a request. Injected so specs pass a fake. */
export type StripeClientFactory = (env: Env) => StripeClient | null;

const defaultStripeFor: StripeClientFactory = (env) => stripeClientFromEnv(env);

/** The Stripe price lookup key per interval (epic ruling: prices resolve by lookup key). */
export const STRIPE_PRICE_LOOKUP_KEYS: Record<StripeBillingInterval, string> = {
  year: 'managed_annual',
  month: 'managed_monthly',
};

/**
 * Whether the three Stripe routes can run on this tier: the `STRIPE_CHECKOUT_ENABLED`
 * flag and the secret key (`stripeCheckoutAvailable`), plus `PUBLIC_SITE_URL`, without
 * which no return URL can be built. `GET /api/vendor/billing` reports this as
 * `stripe_checkout_available`. The portal additionally needs its interval's config id,
 * checked in its handler.
 */
export function stripeRoutesReady(env: Env): boolean {
  return stripeCheckoutAvailable(env) && publicSiteBase(env) !== null;
}

/** One live Stripe subscription as D1 sees it. */
export interface LiveStripeSubscription {
  subscriptionId: string;
  /** Live licenses carrying the id. */
  liveCount: number;
  /** Monthly rows have `ends_at` NULL; annual rows carry the period end. */
  interval: StripeBillingInterval;
  /** The latest `ends_at` of the rows, or `null` (monthly). */
  latestEndsAt: string | null;
  /** Any of the rows is flagged to end at term end. */
  cancelAtTermEnd: boolean;
}

/**
 * The live Stripe subscriptions on the vendor's billing account(s), oldest first. One in practice:
 * checkout refuses a second. Shared with `GET /api/vendor/billing`.
 */
export function liveStripeSubscriptionsSelect(db: Db, vendorId: string) {
  return db
    .select({
      subscriptionId: licenses.stripeSubscriptionId,
      liveCount: sql<number>`count(*)`.mapWith(Number),
      // NULL when every row is monthly: max() skips NULLs.
      latestEndsAt: sql<string | null>`max(${licenses.endsAt})`,
      // Postgres has no max(boolean). bool_or is its "any row", as 1 or 0.
      anyNullEndsAt: sql<number>`(bool_or(${licenses.endsAt} IS NULL))::int`.mapWith(Number),
      anyCancel: sql<number>`(bool_or(${licenses.cancelAtTermEnd}))::int`.mapWith(Number),
    })
    .from(licenses)
    .innerJoin(billingAccounts, eq(billingAccounts.id, licenses.billingAccountId))
    .where(
      and(
        eq(billingAccounts.vendorId, vendorId),
        isNull(licenses.endedAt),
        isNotNull(licenses.stripeSubscriptionId),
      ),
    )
    .groupBy(licenses.stripeSubscriptionId)
    .orderBy(sql`min(${licenses.createdAt})`, asc(licenses.stripeSubscriptionId));
}

type LiveStripeRow = Awaited<ReturnType<typeof liveStripeSubscriptionsSelect>>[number];

/** Map {@link liveStripeSubscriptionsSelect} rows. */
export function toLiveStripeSubscriptions(rows: LiveStripeRow[]): LiveStripeSubscription[] {
  return rows
    .filter((r): r is LiveStripeRow & { subscriptionId: string } => r.subscriptionId !== null)
    .map((r) => ({
      subscriptionId: r.subscriptionId,
      liveCount: r.liveCount,
      interval: r.anyNullEndsAt ? 'month' : 'year',
      latestEndsAt: r.latestEndsAt,
      cancelAtTermEnd: r.anyCancel === 1,
    }));
}

/**
 * The products a pool license can go on: owned by this vendor (`product_vendors`),
 * able to hold a subscription (an application, a hybrid or a Sync Service, AECI-2044,
 * `subscribableProductSql`), and holding no live license from ANY vendor, a co-owner
 * included. Shared with `GET /api/vendor/billing` (`assignable_products`), so the
 * warning the tab shows and the count these routes enforce use one predicate
 * (AECI-1865). Use over `product_vendors` joined to `products`.
 */
export function assignableProductsWhere(db: Db, vendorId: string) {
  const liveOnProduct = alias(licenses, 'live_on_product');
  return and(
    eq(productVendors.vendorId, vendorId),
    subscribableProductSql(),
    notExists(
      db
        .select({ one: sql`1` })
        .from(liveOnProduct)
        .where(
          and(eq(liveOnProduct.assignedProductId, products.id), isNull(liveOnProduct.endedAt)),
        ),
    ),
  );
}

/** What the unused count is worked out from (AECI-1865). */
export interface PurchaseCounts {
  /** Live licenses on the vendor's billing account(s) with no product. */
  pool: number;
  /** Products of this vendor's that hold no live license. */
  productsWithoutSubscription: number;
}

/** The count of live licenses on the vendor's billing account(s) with no product. Shared
 *  with `GET /api/vendor/billing` (`pool_count`), which never caps it (AECI-1865). */
export function poolCountSelect(db: Db, vendorId: string) {
  return db
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(licenses)
    .innerJoin(billingAccounts, eq(billingAccounts.id, licenses.billingAccountId))
    .where(
      and(
        eq(billingAccounts.vendorId, vendorId),
        isNull(licenses.endedAt),
        isNull(licenses.assignedProductId),
      ),
    );
}

/**
 * Subscriptions Stripe's plan holds that D1 does not yet: paid, waiting for the webhook.
 * They land in the pool, so the unused count includes them (AECI-1865). Never negative: a
 * D1 count above Stripe's is the reconcile job's business, not a spare.
 */
export function unsyncedStripeCount(stripeQuantity: number, liveCount: number): number {
  return Math.max(0, stripeQuantity - liveCount);
}

/** Stripe's view of the plan an add raises: its id and the quantity Stripe reported. */
export interface StripePlanQuantity {
  subscriptionId: string;
  quantity: number;
}

/**
 * {@link PurchaseCounts} for a vendor, in one round-trip. With `stripePlan`, the pool also
 * holds the paid subscriptions the webhook has not landed yet ({@link unsyncedStripeCount}).
 * The plan's live rows are counted in the SAME batch as the pool, after the Stripe read:
 * a webhook that commits between an earlier D1 read and this one would otherwise be
 * counted twice, once in the pool and once in the gap.
 */
export async function loadPurchaseCounts(
  db: Db,
  vendorId: string,
  stripePlan?: StripePlanQuantity,
): Promise<PurchaseCounts> {
  const [poolRows, productRows, planRows] = await runBatch(db, [
    poolCountSelect(db, vendorId),
    db
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(productVendors)
      .innerJoin(products, eq(products.id, productVendors.productId))
      .where(assignableProductsWhere(db, vendorId)),
    db
      .select({ n: sql<number>`count(*)`.mapWith(Number) })
      .from(licenses)
      .innerJoin(billingAccounts, eq(billingAccounts.id, licenses.billingAccountId))
      .where(
        and(
          eq(billingAccounts.vendorId, vendorId),
          isNull(licenses.endedAt),
          // No plan: match nothing, so the gap is zero.
          stripePlan ? eq(licenses.stripeSubscriptionId, stripePlan.subscriptionId) : sql`false`,
        ),
      ),
  ]);
  const unsynced = stripePlan ? unsyncedStripeCount(stripePlan.quantity, planRows[0]?.n ?? 0) : 0;
  return {
    pool: (poolRows[0]?.n ?? 0) + unsynced,
    productsWithoutSubscription: productRows[0]?.n ?? 0,
  };
}

/**
 * The unused count for this purchase, or `409 UNUSED_SUBSCRIPTIONS_UNACKNOWLEDGED` when it
 * is above zero and the body does not name it exactly (AECI-1865).
 */
async function requireUnusedAcknowledged(
  db: Db,
  vendorId: string,
  quantity: number,
  acknowledged: number | undefined,
  stripePlan?: StripePlanQuantity,
): Promise<number> {
  const counts = await loadPurchaseCounts(db, vendorId, stripePlan);
  const unused = unusedAfterPurchase({ quantity, ...counts });
  if (unused > 0 && acknowledged !== unused) {
    throw new ApiError(
      409,
      ApiErrorCode.UNUSED_SUBSCRIPTIONS_UNACKNOWLEDGED,
      `${unused} of these subscriptions would be on no product. Accept the warning to continue`,
      {
        details: {
          unused,
          pool: counts.pool,
          products_without_subscription: counts.productsWithoutSubscription,
        },
      },
    );
  }
  return unused;
}

/** The account a Stripe route works on, with its vendor slug for the return URL. */
interface StripeAccount {
  id: string;
  name: string;
  stripeCustomerId: string | null;
  vendorSlug: string;
  subscriptions: LiveStripeSubscription[];
}

async function loadStripeAccount(db: Db, vendorId: string): Promise<StripeAccount> {
  const [accountRows, subscriptionRows] = await runBatch(db, [
    db
      .select({
        id: billingAccounts.id,
        name: billingAccounts.name,
        stripeCustomerId: billingAccounts.stripeCustomerId,
        vendorSlug: vendors.slug,
      })
      .from(billingAccounts)
      .innerJoin(vendors, eq(vendors.id, billingAccounts.vendorId))
      .where(eq(billingAccounts.vendorId, vendorId))
      .orderBy(asc(billingAccounts.createdAt), asc(billingAccounts.id))
      .limit(1),
    liveStripeSubscriptionsSelect(db, vendorId),
  ]);
  const account = accountRows[0];
  // An E1 back-fill defect, not a caller error; the GET reports `billing_account: null`.
  if (!account) throw notFoundError('billing_account', { id: vendorId });
  return { ...account, subscriptions: toLiveStripeSubscriptions(subscriptionRows) };
}

/** The Billing tab, absolute: `<site>/vendor/<slug>/billing`. */
function billingTabUrl(base: string, vendorSlug: string): string {
  return `${base}/vendor/${encodeURIComponent(vendorSlug)}/billing`;
}

/** The UTC minute, for idempotency keys that should absorb a double click only. */
function minuteBucket(now: Date): number {
  return Math.floor(now.getTime() / 60_000);
}

function unavailable(): ApiError {
  return new ApiError(
    503,
    ApiErrorCode.STRIPE_UNAVAILABLE,
    'Buying licenses online is not available right now',
  );
}

/** A Stripe call failed. Logged with Stripe's request id, answered as a retryable 503. */
function stripeFailed(step: string, failure: StripeFailure): ApiError {
  console.warn('stripe call failed', {
    step,
    status: failure.status,
    reason: failure.reason,
    code: failure.code,
    requestId: failure.requestId,
  });
  return new ApiError(503, ApiErrorCode.DEPENDENCY_FAILURE, 'Stripe did not answer. Try again');
}

/** The tier gate shared by the three routes. Returns the client and the site base. */
function requireStripe(
  c: VendorContext,
  stripeFor: StripeClientFactory,
): { stripe: StripeClient; base: string } {
  const base = publicSiteBase(c.env);
  const stripe = stripeRoutesReady(c.env) ? stripeFor(c.env) : null;
  if (!stripe || !base) throw unavailable();
  return { stripe, base };
}

/**
 * The text beside Stripe's required terms box (`custom_text.terms_of_service_acceptance`,
 * Markdown links allowed). The exact words the Managed Plan Agreement quotes for its box
 * (`managed-plan-agreement.md`, "How you accept"), so the evidence matches the contract.
 */
export function managedPlanAgreementMessage(base: string): string {
  return `I have read and accept the [Managed plan agreement](${base}/legal/managed-plan-agreement).`;
}

/**
 * The renewal terms on Stripe's page, above the Pay button (`custom_text.submit`,
 * AECI-1596). The Pay by card panel says the same before the redirect. `support` is left
 * out where `SUPPORT_EMAIL` is unset, and the portal route still stands.
 */
export function renewalDisclosureMessage(p: {
  totalCents: number;
  interval: StripeBillingInterval;
  renewalDay: string;
  support: string | undefined;
}): string {
  const total = formatUsd(p.totalCents);
  const per = p.interval === 'year' ? 'a year' : 'a month';
  const route = p.support
    ? `use Manage billing in Stripe on your Billing tab or email ${p.support}`
    : 'use Manage billing in Stripe on your Billing tab';
  return (
    `Today you pay ${total}, before any discount and tax. ` +
    `Your Stripe plan then renews automatically at ${total} ${per}, next on ${formatLongDay(p.renewalDay)}, until you cancel. ` +
    `To cancel, ${route} before the renewal date.`
  );
}

/**
 * The agreement's "Limit of liability" in short form (AECI-1617, counsel Q15). A bump that
 * changes that section changes this too: `legal-page.component.spec.ts` holds the agreement
 * to these terms. It names the section instead of linking it, because legal pages have no
 * heading ids and the box just above already links the agreement.
 */
export const MANAGED_PLAN_CAP_SHORT_FORM =
  'Our liability under the agreement is limited to the greater of the fees you paid for this product\'s subscription in the twelve months before a claim, or $100, with the exceptions stated there. We are not liable for lost profits, lost business, or any indirect or consequential loss. See "Limit of liability" in the agreement.';

/** All of `custom_text.submit`: the renewal terms, then the cap. Stripe's limit is 1,200. */
export function checkoutSubmitMessage(p: Parameters<typeof renewalDisclosureMessage>[0]): string {
  return `${renewalDisclosureMessage(p)} ${MANAGED_PLAN_CAP_SHORT_FORM}`;
}

/**
 * Every invoice's footer (`invoice_settings.footer`, AECI-1596, counsel's item 4). One
 * static text fits both intervals: the invoice beside it prints the service period, whose
 * end is the next charge. It never equates the renewal with this invoice's total, because
 * a founding discount or an Add subscriptions proration makes the two differ. It names no price
 * either: it is set once per customer, so a figure would go stale at a price change.
 */
export const STRIPE_INVOICE_FOOTER =
  "This Stripe plan renews automatically at its regular price for all of its subscriptions, less any discount still running, plus any tax. That can differ from this invoice's total, which may include a discount or a pro-rated amount. The next charge is when the service period shown above ends. To cancel, use Manage billing in Stripe on your Billing tab, or email support@aecintegrations.com, before that date.";

/** `POST /api/vendor/billing/checkout`. */
export function createStripeCheckoutHandler(
  dbFor: DbFactory = getDb,
  stripeFor: StripeClientFactory = defaultStripeFor,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const vendorId = sessionVendorId(c);
    const { db } = writeDb(c, dbFor);

    // 1. Owner seats only (decision 10). 2. The tier sells through Stripe. 3. Shape.
    await requireSeatOwner(
      db,
      session.userId,
      vendorId,
      'Only a vendor account owner can buy licenses',
    );
    const { stripe, base } = requireStripe(c, stripeFor);
    const payload = await parseJsonBody(c, StripeCheckoutRequestSchema);

    // 4. One subscription per account, one interval per account. D1 first, then Stripe:
    // a subscription the webhook has not synced yet is invisible to D1.
    const account = await loadStripeAccount(db, vendorId);
    const existing = account.subscriptions[0];
    if (existing) throw subscriptionExists(existing.interval, payload.interval);
    // AECI-2044 (ruling 6): a company whose every product is an Integration platform, or
    // a connector with no kind, has nothing a subscription could go on.
    if (await ownsOnlyUnsubscribableProducts(db, vendorId)) throw noSubscribableProductError();
    // AECI-1865: before any Stripe call, so a refusal costs nothing.
    const unused = await requireUnusedAcknowledged(
      db,
      vendorId,
      payload.quantity,
      payload.unused_acknowledged,
    );
    if (account.stripeCustomerId) {
      const held = await stripe.listSubscriptions({
        customer: account.stripeCustomerId,
        status: 'all',
      });
      // Fail closed: an unreadable list could hide a second subscription.
      if (!held.ok) throw stripeFailed('list', held);
      const open = held.data.subscriptions.find((s) => OPEN_SUBSCRIPTION_STATUSES.has(s.status));
      if (open) {
        const interval = subscriptionInterval(open);
        throw subscriptionExists(
          interval === 'year' || interval === 'month' ? interval : null,
          payload.interval,
        );
      }
    }

    // 5. The price, by lookup key, and a sanity check on its interval.
    const price = await stripe.getPriceByLookupKey(STRIPE_PRICE_LOOKUP_KEYS[payload.interval]);
    if (!price.ok) throw stripeFailed('price', price);
    if (price.data.recurring?.interval !== payload.interval) {
      console.warn('stripe price interval does not match its lookup key', {
        lookupKey: STRIPE_PRICE_LOOKUP_KEYS[payload.interval],
        priceId: price.data.id,
      });
      throw unavailable();
    }
    // The disclosure states the price Stripe will charge. Without it, there is nothing
    // honest to show above the box.
    const unitCents = price.data.unit_amount;
    if (typeof unitCents !== 'number') {
      console.warn('stripe price has no unit amount', { priceId: price.data.id });
      throw unavailable();
    }

    // 6. The Stripe customer, created once per account and recorded BEFORE Checkout.
    const now = new Date();
    const customerId =
      account.stripeCustomerId ?? (await linkCustomer(c, db, stripe, account, now, unused));

    // AECI-1689: the Managed Plan Agreement version in force now. A published upcoming
    // version is the one the Checkout page's link shows from its effective moment.
    const inForce = await loadLegalInForce(db, now);
    const metadata = {
      billing_account_id: account.id,
      vendor_id: vendorId,
      profile_id: session.userId,
      terms_version: inForce.agreements.managed_plan,
    };

    // AECI-1617: who signs, on the session only. It reaches the acceptance row through the
    // webhook, so the subscription's own metadata does not need a person's name. To Stripe
    // an empty metadata value means unset, so a field with no value is left out.
    // AECI-1625: the title is what the buyer typed on the buy form, and the legal name is
    // `vendors.legal_name` first.
    const signer = await loadCheckoutSigner(db, session.userId, vendorId, payload.signer_title);
    // AECI-1619 (ruling 16): the Plans page version this checkout was opened under. Like
    // the signer, it is evidence of this acceptance, so it rides the session only, and the
    // webhook copies it into the acceptance row with the snapshot's hash.
    const sessionMetadata = {
      ...metadata,
      plans_version: PLANS_PAGE_CURRENT_VERSION,
      ...(signer.name ? { signer_name: signer.name } : {}),
      ...(signer.title ? { signer_title: signer.title } : {}),
      ...(signer.companyLegalName ? { company_legal_name: signer.companyLegalName } : {}),
      // AECI-1865: the unused count the owner accepted. Left out at zero.
      ...(unused > 0 ? { unused_acknowledged: String(unused) } : {}),
    };

    // 7. At most one payable session per customer. An open session is in neither D1 nor
    // the subscription list, and stays payable for 24 h, so two of them could pay for
    // two subscriptions. One that asks for exactly this purchase is reused. Every other
    // one is expired before a new one opens. Fail closed, as for the list above.
    const openSessions = await stripe.listOpenCheckoutSessions(customerId);
    if (!openSessions.ok) throw stripeFailed('sessions', openSessions);
    const reusable = openSessions.data.find((s) =>
      sessionMatches(s, price.data.id, payload.quantity, sessionMetadata, now),
    );
    for (const open of openSessions.data) {
      if (open === reusable) continue;
      const expired = await stripe.expireCheckoutSession(open.id, `aeci-expire-${open.id}`);
      if (!expired.ok) throw stripeFailed('expire', expired);
    }
    if (reusable?.url) return redirectTo(c, reusable.url);

    // 8. The Checkout Session.
    const tab = billingTabUrl(base, account.vendorSlug);
    const checkout = await stripe.createCheckoutSession(
      {
        mode: 'subscription',
        customer: customerId,
        line_items: [{ price: price.data.id, quantity: payload.quantity }],
        success_url: `${tab}?checkout=success`,
        cancel_url: `${tab}?checkout=cancelled`,
        client_reference_id: account.id,
        metadata: sessionMetadata,
        subscription_data: { metadata },
        consent_collection: { terms_of_service: 'required' },
        custom_text: {
          terms_of_service_acceptance: { message: managedPlanAgreementMessage(base) },
          submit: {
            message: checkoutSubmitMessage({
              totalCents: unitCents * payload.quantity,
              interval: payload.interval,
              renewalDay: nextRenewalDay(now, payload.interval),
              support: parseRecipients(c.env.SUPPORT_EMAIL)[0],
            }),
          },
        },
        automatic_tax: { enabled: true },
        tax_id_collection: { enabled: true },
        billing_address_collection: 'required',
        customer_update: { address: 'auto', name: 'auto' },
        allow_promotion_codes: true,
      },
      [
        'aeci-checkout',
        account.id,
        session.userId,
        payload.interval,
        payload.quantity,
        minuteBucket(now),
        await evidenceKey(sessionMetadata),
      ].join('-'),
    );
    if (!checkout.ok) throw stripeFailed('checkout', checkout);
    // A replayed key for a session already completed or expired has no page.
    if (!checkout.data.url) throw stripeFailed('checkout', noUrl(checkout.data.id));
    return redirectTo(c, checkout.data.url);
  };
}

function redirectTo(c: VendorContext, url: string): Response {
  const body: StripeRedirectResponse = { url };
  validateResponseInDev(c.env, () => StripeRedirectResponseSchema.parse(body));
  return json(body);
}

/**
 * Whether an open Checkout Session asks for exactly this purchase: one line item with
 * this price and quantity, opened by this owner for this account under the current
 * agreement version and Plans page version (AECI-1619), on today's UTC day, naming the
 * same signer. Anything else is
 * expired, so the terms evidence on a paid session always names the owner who opened it,
 * with the title they typed and the legal name on record now (AECI-1625), and the
 * renewal date it shows is the one the panel showed (AECI-1596).
 */
/** The session metadata keys that name the signer (AECI-1617), the Plans page version
 *  the session was opened under (AECI-1619), and the accepted unused count (AECI-1865).
 *  A reused session must match each one. */
const EVIDENCE_METADATA_KEYS = [
  'signer_name',
  'signer_title',
  'company_legal_name',
  'plans_version',
  // AECI-1865: the accepted unused count. A session opened under another count is
  // expired, and the idempotency key changes with it.
  'unused_acknowledged',
] as const;

/** A short digest of the session-only evidence, so the Checkout idempotency key changes
 *  with it. Stripe refuses a key replayed with different parameters, and the metadata is
 *  a parameter. */
async function evidenceKey(metadata: StripeMetadata): Promise<string> {
  const text = EVIDENCE_METADATA_KEYS.map((key) => metadata[key] ?? '').join('\u0000');
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest).slice(0, 6)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function sessionMatches(
  s: StripeCheckoutSession,
  priceId: string,
  quantity: number,
  metadata: StripeMetadata,
  now: Date,
): boolean {
  const items = s.line_items?.data ?? [];
  return (
    s.url !== null &&
    s.created !== undefined &&
    new Date(s.created * 1000).toISOString().slice(0, 10) === now.toISOString().slice(0, 10) &&
    items.length === 1 &&
    stripeId(items[0]!.price) === priceId &&
    items[0]!.quantity === quantity &&
    s.metadata?.['billing_account_id'] === metadata['billing_account_id'] &&
    s.metadata?.['profile_id'] === metadata['profile_id'] &&
    s.metadata?.['terms_version'] === metadata['terms_version'] &&
    EVIDENCE_METADATA_KEYS.every((key) => (s.metadata?.[key] ?? '') === (metadata[key] ?? ''))
  );
}

/**
 * The Stripe statuses that count as a subscription the account already holds, for
 * checkout's one-subscription rule. `incomplete` is a first payment still pending, so a
 * second checkout would open a twin. `incomplete_expired`, `canceled` and `paused` do not
 * block a new purchase.
 */
const OPEN_SUBSCRIPTION_STATUSES: ReadonlySet<StripeSubscriptionStatus> = new Set([
  'active',
  'trialing',
  'past_due',
  'unpaid',
  'incomplete',
]);

/**
 * Checkout's `409` for a subscription the account already holds. The other interval is
 * `LICENSE_INTERVAL_MISMATCH`. The same one, or one Stripe reports with no year or month
 * interval (`existing` null), is `STRIPE_SUBSCRIPTION_EXISTS`. Both carry
 * `details.interval`.
 */
function subscriptionExists(
  existing: StripeBillingInterval | null,
  requested: StripeBillingInterval,
): ApiError {
  if (existing && existing !== requested) {
    return new ApiError(
      409,
      ApiErrorCode.LICENSE_INTERVAL_MISMATCH,
      'Your licenses are billed on another interval. Add licenses to that subscription',
      { details: { interval: existing } },
    );
  }
  return new ApiError(
    409,
    ApiErrorCode.STRIPE_SUBSCRIPTION_EXISTS,
    'You already have a subscription. Add licenses to it instead',
    { details: { interval: existing } },
  );
}

function noUrl(id: string): StripeFailure {
  return { ok: false, status: 200, reason: 'invalid_response', message: `${id} has no url` };
}

/**
 * Create the account's Stripe customer and record its id with its audit row, in one
 * batch, guarded on the column still being empty. Returns the id now stored, which is
 * another writer's when this one lost the race.
 */
async function linkCustomer(
  c: VendorContext,
  db: Db,
  stripe: StripeClient,
  account: StripeAccount,
  now: Date,
  unusedAcknowledged: number,
): Promise<string> {
  const vendorId = sessionVendorId(c);
  const customer = await stripe.createCustomer(
    {
      name: account.name,
      metadata: { billing_account_id: account.id, vendor_id: vendorId },
      invoice_settings: { footer: STRIPE_INVOICE_FOOTER },
    },
    `aeci-customer-${account.id}`,
  );
  if (!customer.ok) throw stripeFailed('customer', customer);

  const session = c.get('auth');
  const batch = stripeCustomerLinkStatements(db, {
    billingAccountId: account.id,
    vendorId,
    stripeCustomerId: customer.data.id,
    now: now.toISOString(),
    actorId: session.userId,
    actorType: auditActorType(session),
    vendorPlan: sessionVendorPlan(c, now),
    source: AUDIT_SOURCE,
    unusedAcknowledged,
  });
  await runBatch(db, batch.stmts as BatchTuple);

  const [stored, landed] = await runBatch(db, [
    db
      .select({ id: billingAccounts.stripeCustomerId })
      .from(billingAccounts)
      .where(eq(billingAccounts.id, account.id)),
    db.select({ id: auditLog.id }).from(auditLog).where(eq(auditLog.id, batch.auditEntry.id!)),
  ]);
  // Forward the audit row only when the guard let it land. No cache tag: no page reads it.
  if (landed.length > 0) afterVendorWrite(c, [], batch.auditEntry);
  return stored[0]?.id ?? customer.data.id;
}

function subscriptionRequired(): ApiError {
  return new ApiError(
    409,
    ApiErrorCode.STRIPE_SUBSCRIPTION_REQUIRED,
    'You have no subscription yet. Buy licenses first',
  );
}

/** The live subscription, or `409 STRIPE_SUBSCRIPTION_REQUIRED`. */
function requireSubscription(account: StripeAccount): LiveStripeSubscription {
  const sub = account.subscriptions[0];
  if (!sub) throw subscriptionRequired();
  return sub;
}

/** `POST /api/vendor/billing/licenses/add`. */
export function createAddStripeLicensesHandler(
  dbFor: DbFactory = getDb,
  stripeFor: StripeClientFactory = defaultStripeFor,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const vendorId = sessionVendorId(c);
    const { db } = writeDb(c, dbFor);

    await requireSeatOwner(
      db,
      session.userId,
      vendorId,
      'Only a vendor account owner can add licenses',
    );
    const { stripe } = requireStripe(c, stripeFor);
    const payload = await parseJsonBody(c, AddStripeLicensesRequestSchema);

    const account = await loadStripeAccount(db, vendorId);
    const live = requireSubscription(account);
    // AECI-2044: as at checkout. Before the Stripe read, so a refusal costs nothing.
    if (await ownsOnlyUnsubscribableProducts(db, vendorId)) throw noSubscribableProductError();

    // Stripe's quantity is the base, not the D1 count: an earlier add may not have
    // landed its licenses yet, and adding to the D1 count would undo it.
    const sub = await stripe.retrieveSubscription(live.subscriptionId);
    if (!sub.ok) throw stripeFailed('retrieve', sub);
    const item = sub.data.items?.data?.[0];
    if (!item || !['active', 'trialing', 'past_due'].includes(sub.data.status)) {
      throw new ApiError(
        409,
        ApiErrorCode.STRIPE_SUBSCRIPTION_REQUIRED,
        'Your subscription is not active. Buy licenses again',
        { details: { status: sub.data.status } },
      );
    }
    const current = subscriptionQuantity(sub.data);
    // AECI-1865: before the write. Stripe's quantity above the live Stripe rows is paid
    // subscriptions the webhook has not landed yet. They arrive in the pool, so they count.
    // The rows are re-counted with the pool, never taken from `live`, which was read
    // before the Stripe call and may predate a webhook that landed during it.
    const unused = await requireUnusedAcknowledged(
      db,
      vendorId,
      payload.quantity,
      payload.unused_acknowledged,
      { subscriptionId: live.subscriptionId, quantity: current },
    );
    const updated = await stripe.updateSubscription(
      live.subscriptionId,
      {
        item: { id: item.id, quantity: current + payload.quantity },
        proration_behavior: 'always_invoice',
        // The new quantity applies only once the pro-rated invoice is paid. A declined
        // card leaves a `pending_update` and the quantity unchanged, so the webhook
        // grants nothing that was not paid for.
        payment_behavior: 'pending_if_incomplete',
        // AECI-1865: who accepted how many unused subscriptions on this add. An add with
        // nothing unused clears both keys (an empty value unsets a Stripe metadata key).
        metadata: {
          unused_acknowledged: unused > 0 ? String(unused) : '',
          unused_acknowledged_by: unused > 0 ? session.userId : '',
        },
      },
      // A pending update from an earlier unpaid add joins the key. Without it, the retry
      // after a declined card would replay that refusal for Stripe's 24 h key window.
      [
        'aeci-add',
        live.subscriptionId,
        current,
        payload.quantity,
        // AECI-1865: the metadata above is a parameter, so a new count, or another owner
        // acknowledging it, needs a new key.
        unused > 0 ? `u${unused}-${session.userId}` : 'u0',
        ...(sub.data.pending_update ? [sub.data.pending_update.expires_at] : []),
      ].join('-'),
    );
    if (!updated.ok) throw stripeFailed('update', updated);
    // Stripe answers 200 for an unpaid invoice too: the quantity stays put and the change
    // waits as a `pending_update`. Nothing was charged and nothing will land.
    if (updated.data.pending_update) {
      throw new ApiError(
        409,
        ApiErrorCode.STRIPE_PAYMENT_INCOMPLETE,
        'Your card was not charged. Check your payment method in Stripe, then try again',
        { details: { expires_at: updated.data.pending_update.expires_at } },
      );
    }

    const body: AddStripeLicensesResponse = { ok: true, pending: true };
    validateResponseInDev(c.env, () => AddStripeLicensesResponseSchema.parse(body));
    return json(body);
  };
}

/** `POST /api/vendor/billing/portal`. */
export function createStripePortalHandler(
  dbFor: DbFactory = getDb,
  stripeFor: StripeClientFactory = defaultStripeFor,
): (c: VendorContext) => Promise<Response> {
  return async (c) => {
    const session = c.get('auth');
    const vendorId = sessionVendorId(c);
    const { db } = writeDb(c, dbFor);

    await requireSeatOwner(
      db,
      session.userId,
      vendorId,
      'Only a vendor account owner can manage billing',
    );
    const { stripe, base } = requireStripe(c, stripeFor);

    const account = await loadStripeAccount(db, vendorId);
    const live = account.subscriptions[0];
    if (!account.stripeCustomerId) {
      // No Stripe customer: nothing in the portal is theirs yet.
      if (!live) throw subscriptionRequired();
      // A live Stripe license on an account with no customer id is a sync defect.
      console.warn('stripe subscription on an account with no customer id', {
        billingAccountId: account.id,
      });
      throw unavailable();
    }

    // A lapsed customer (a customer id, no live subscription) still has invoices and
    // receipts. With no live subscription, the portal offers nothing to cancel.
    let interval: StripeBillingInterval = 'year';
    if (live) {
      // Stripe's interval decides the config. D1's view is the fallback only for a
      // subscription item Stripe reports without one.
      const sub = await stripe.retrieveSubscription(live.subscriptionId);
      if (!sub.ok) throw stripeFailed('retrieve', sub);
      const stripeInterval = subscriptionInterval(sub.data);
      interval =
        stripeInterval === 'year' || stripeInterval === 'month' ? stripeInterval : live.interval;
    }
    const configuration = stripePortalConfigFor(c.env, interval);
    if (!configuration) throw unavailable();

    const portal = await stripe.createPortalSession(
      {
        customer: account.stripeCustomerId,
        configuration,
        return_url: billingTabUrl(base, account.vendorSlug),
      },
      ['aeci-portal', account.id, minuteBucket(new Date())].join('-'),
    );
    if (!portal.ok) throw stripeFailed('portal', portal);

    const body: StripeRedirectResponse = { url: portal.data.url };
    validateResponseInDev(c.env, () => StripeRedirectResponseSchema.parse(body));
    return json(body);
  };
}
