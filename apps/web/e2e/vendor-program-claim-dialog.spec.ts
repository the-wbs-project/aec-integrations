/**
 * AECI-1293: the claim dialog end to end (`docs/VENDOR_PROGRAM_PAGE_SPEC.md` §15).
 *
 * Both paths against a mocked search index and mocked submit endpoints, so nothing
 * leaves the machine and no row is written: a found listing sends
 * `POST /api/requests/claim` with the comments, a typed-in listing sends
 * `POST /api/requests/listing`. Three steps since AECI-1365 removed the plan step, and
 * neither body carries a plan answer. AECI-1366: the vendor terms box is required on a
 * found listing's You step and the claim body carries `accepted_terms: true`. AECI-1705:
 * the typed-in path has no box and asks for the company country instead. The claim-target lookup is
 * mocked too, and a company with an owner seat shows the routed notice and receipt. An
 * anonymous claim (`confirmation_required: true`, AECI-1435) shows "Check your inbox".
 * Then the dialog's own behaviour (Escape, focus,
 * the full-screen sheet below `sm`) and axe with the dialog open at 375 and 1280.
 *
 * Set `CLAIM_DIALOG_SHOTS` to a directory to save a screenshot of each step at both
 * widths (the design record for the issue). Unset, no file is written.
 */
import { join } from 'node:path';

import AxeBuilder from '@axe-core/playwright';
import { type Page } from '@playwright/test';
import { expect, test } from './fixtures';

import { waitForHydrationSettle } from './console-capture';

const SHOTS = process.env['CLAIM_DIALOG_SHOTS'];

async function shot(page: Page, name: string): Promise<void> {
  if (!SHOTS) return;
  const width = page.viewportSize()?.width ?? 0;
  await page.screenshot({ path: join(SHOTS, `claim-dialog-${name}-${width}.png`) });
}

/** A stand-in public search config and a fixed answer: "Proc…" finds one product. */
async function mockSearch(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (window as unknown as { __AECI_ALGOLIA__: unknown }).__AECI_ALGOLIA__ = {
      appId: 'E2ETEST',
      searchKey: 'e2e',
      indexes: { products: 'products', vendors: 'vendors', integrations: 'integrations' },
    };
  });
  await page.route('**/1/indexes/*/queries**', async (route) => {
    const body = route.request().postDataJSON() as { requests: { query?: string }[] };
    const query = body.requests[0]?.query ?? '';
    const hit = query.toLowerCase().startsWith('proc');
    const product = {
      objectID: 'p1',
      name: 'Procore',
      slug: 'fixture-procore',
      vendor_name: 'Procore Technologies',
    };
    await route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({
        results: [
          { hits: hit ? [product] : [], nbHits: hit ? 1 : 0, query, params: '', index: 'products' },
          { hits: [], nbHits: 0, query, params: '', index: 'vendors' },
        ],
      }),
    });
  });
}

/** Answers both submit endpoints with a 201 and records what was sent. Also answers the
 *  claim-target lookup (AECI-1368): the company has an owner seat when `hasSeats`. */
async function mockSubmits(
  page: Page,
  hasSeats = false,
  /** AECI-1435: the API parks the submit until the emailed link is clicked. */
  confirmationRequired = false,
): Promise<{ claim: unknown[]; listing: unknown[] }> {
  const sent = { claim: [] as unknown[], listing: [] as unknown[] };
  await page.route('**/api/requests/claim-target/**', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        vendor_id: '99999999-2222-4333-8444-555555555555',
        has_seats: hasSeats,
      }),
    });
  });
  for (const kind of ['claim', 'listing'] as const) {
    await page.route(`**/api/requests/${kind}`, async (route) => {
      sent[kind].push(route.request().postDataJSON());
      await route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify({
          request_id: '11111111-2222-4333-8444-555555555555',
          message: 'ok',
          confirmation_required: confirmationRequired,
        }),
      });
    });
  }
  return sent;
}

/** The Managed plan card's claim button. */
const managedCardClaim = (page: Page) =>
  page
    .locator('aec-plan-cards section[aria-labelledby="plan-card-managed"]')
    .getByRole('link', { name: 'Claim your listing' });

async function openFromManagedCard(page: Page) {
  // E8.2: the Managed card's button reads "Claim your listing", like the Free card's.
  const start = managedCardClaim(page);
  // AECI-1364: the dialog's name changes to "Claim <Company>" once a listing is
  // chosen, so it is located by role and its name asserted separately.
  const dialog = page.getByRole('dialog');
  // The first click can land before hydration finishes; retry until the dialog opens.
  await expect(async () => {
    await start.click();
    await expect(dialog).toBeVisible({ timeout: 2000 });
  }).toPass();
  await expect(dialog).toHaveAccessibleName('Claim your company');
  return dialog;
}

/** The vendor terms box (AECI-1366). */
const termsBox = (page: Page) =>
  page
    .getByRole('dialog')
    .getByRole('checkbox', { name: /I have read and accept the Vendor Terms/ });

/** AECI-1705: pick the company country on the typed-in path. */
async function chooseCountry(page: Page, name: string) {
  await page
    .getByRole('dialog')
    .getByRole('combobox', { name: /Company country/ })
    .click();
  await page.getByRole('option', { name, exact: true }).click();
}

/**
 * The You step's fields. With `complete`, also what the path requires last: the vendor
 * terms box on a found listing, the company country on the typed-in path (AECI-1705).
 */
async function fillYou(page: Page, complete = true) {
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Your name').fill('Dana Reyes');
  await dialog.getByLabel('Title', { exact: true }).fill('VP Partnerships');
  await dialog.getByLabel('Company legal name').fill('Acme, Inc.');
  await dialog.getByLabel('Your work email').fill('dana@procore.example');
  if (!complete) return;
  if (await termsBox(page).count()) await termsBox(page).check();
  else await chooseCountry(page, 'United Kingdom');
}

const axe = (page: Page) =>
  new AxeBuilder({ page })
    .include('[role="dialog"]')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze();

test.describe('/vendor-program claim dialog (AECI-1293)', () => {
  for (const width of [375, 1280]) {
    test(`found listing: search, you, comments, receipt at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: width === 375 ? 740 : 900 });
      await mockSearch(page);
      const sent = await mockSubmits(page);
      await page.goto('/vendor-program');
      await waitForHydrationSettle(page);

      const dialog = await openFromManagedCard(page);
      await expect(dialog.getByRole('heading', { name: 'Find your listing' })).toBeVisible();
      await expect(dialog).toContainText('Step 1 of 3');
      expect((await axe(page)).violations).toEqual([]);
      await shot(page, '1-find');

      // Below sm the panel fills the screen.
      if (width === 375) {
        const box = await page.getByTestId('claim-dialog').boundingBox();
        expect(box?.width).toBe(375);
      }

      await dialog.getByLabel('Your product or company').fill('Proc');
      await page.getByRole('option', { name: /Procore/ }).click();
      await expect(dialog.getByRole('heading', { name: 'About you' })).toBeFocused();
      // AECI-1364: a product hit names its company (the record's vendor_name) and the
      // product page, and the dialog is titled for the company.
      await expect(dialog.getByTestId('claim-dialog-listing')).toContainText(
        'Claiming Procore Technologies from the Procore page',
      );
      await expect(dialog).toHaveAccessibleName('Claim Procore Technologies');

      // AECI-1617: Continue stays off until the box is ticked, and the box starts unticked.
      await expect(termsBox(page)).not.toBeChecked();
      await expect(dialog.getByRole('button', { name: 'Continue' })).toBeDisabled();
      await expect(dialog.getByTestId('vendor-terms-short-form')).toContainText('limited to $100');
      await expect(dialog.getByRole('link', { name: /Vendor Terms/ })).toHaveAttribute(
        'href',
        '/legal/vendor-terms',
      );
      await termsBox(page).check();
      // Continue with nothing filled stays, and names the first bad field.
      await dialog.getByRole('button', { name: 'Continue' }).click();
      await expect(dialog.getByLabel('Your name')).toBeFocused();
      await expect(dialog.getByText('Your name is required.')).toBeVisible();
      await fillYou(page, false);
      await expect(dialog.getByTestId('claim-routed-notice')).toHaveCount(0);
      expect((await axe(page)).violations).toEqual([]);
      await shot(page, '2-you');
      await dialog.getByRole('button', { name: 'Continue' }).click();

      // AECI-1365: no plan step. "About you" goes straight to the comments.
      await expect(dialog.getByRole('heading', { name: 'Anything to add?' })).toBeFocused();
      await expect(dialog).toContainText('Step 3 of 3');
      await expect(dialog.getByRole('radio')).toHaveCount(0);
      await dialog.getByLabel('Additional comments').fill('We make four products.');
      // AECI-1063: the optional "How did you find us?" question, with its follow-up.
      await dialog.getByRole('combobox', { name: /How did you find AEC Integrations/ }).click();
      await page
        .getByRole('option', { name: 'ChatGPT, Claude, Perplexity or another AI tool' })
        .click();
      await dialog.getByLabel('What did you ask it?').fill('who lists AEC integrations');
      expect((await axe(page)).violations).toEqual([]);
      await shot(page, '3-comments');
      await dialog.getByRole('button', { name: 'Send claim' }).click();

      await expect(dialog.getByRole('heading', { name: 'Claim sent' })).toBeFocused();
      await expect(dialog).toContainText("We've emailed a receipt to dana@procore.example.");
      expect((await axe(page)).violations).toEqual([]);
      await shot(page, '4-done');
      expect(sent.claim).toEqual([
        {
          submitter_name: 'Dana Reyes',
          submitter_email: 'dana@procore.example',
          submitter_title: 'VP Partnerships',
          company_legal_name: 'Acme, Inc.',
          submitter_linkedin_url: '',
          body: 'We make four products.',
          accepted_terms: true,
          found_via: 'ai_tool',
          found_via_detail: 'who lists AEC integrations',
          // AECI-1972: no owner seat here, so no routed notice was shown.
          routed_notice_shown: false,
          target_type: 'product',
          slug: 'fixture-procore',
        },
      ]);
      expect(sent.listing).toEqual([]);

      await dialog.getByRole('button', { name: 'Done' }).click();
      await expect(dialog).toBeHidden();
    });
  }

  test('typed-in listing: "Not listed? Ask us to add it" sends a listing request', async ({
    page,
  }) => {
    await mockSearch(page);
    const sent = await mockSubmits(page);
    await page.goto('/vendor-program');
    await waitForHydrationSettle(page);

    const dialog = await openFromManagedCard(page);
    await dialog.getByRole('button', { name: 'Ask us to add it' }).click();
    // AECI-1705: a request to be listed, not a claim.
    await expect(page.getByRole('dialog', { name: 'Ask us to list your product' })).toBeVisible();
    await expect(termsBox(page)).toHaveCount(0);
    await dialog.getByLabel('Product or company name').fill('Site Diary Pro');
    await dialog.getByLabel('Website').fill('https://sitediary.example.com');
    await fillYou(page);
    for (const width of [375, 1280]) {
      await page.setViewportSize({ width, height: width === 375 ? 740 : 900 });
      await shot(page, '2-typed');
    }
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Send request' }).click();

    await expect(dialog.getByRole('heading', { name: 'Request sent' })).toBeVisible();
    await expect(dialog).toContainText(
      "We've emailed a receipt to dana@procore.example. We'll check that you work for the company. We may add Site Diary Pro to the directory if it meets our listing conditions (opens in a new tab). If we add it, we'll write to you there so you can finish your claim.",
    );
    for (const width of [375, 1280]) {
      await page.setViewportSize({ width, height: width === 375 ? 740 : 900 });
      await shot(page, '4-typed-done');
    }
    expect(sent.listing).toEqual([
      {
        submitter_name: 'Dana Reyes',
        submitter_email: 'dana@procore.example',
        submitter_title: 'VP Partnerships',
        company_legal_name: 'Acme, Inc.',
        submitter_linkedin_url: '',
        body: '',
        found_via: '',
        found_via_detail: '',
        listing_name: 'Site Diary Pro',
        website: 'https://sitediary.example.com',
        company_country: 'GB',
      },
    ]);
    expect(sent.claim).toEqual([]);
  });

  test('an anonymous claim: the receipt says "Check your inbox" (AECI-1435)', async ({ page }) => {
    await mockSearch(page);
    const sent = await mockSubmits(page, false, true);
    await page.goto('/vendor-program');
    await waitForHydrationSettle(page);

    const dialog = await openFromManagedCard(page);
    await dialog.getByLabel('Your product or company').fill('Proc');
    await page.getByRole('option', { name: /Procore/ }).click();
    await fillYou(page);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Send claim' }).click();

    await expect(dialog.getByRole('heading', { name: 'Check your inbox' })).toBeFocused();
    await expect(dialog.getByTestId('claim-dialog-check-inbox')).toContainText(
      "We've sent a link to dana@procore.example. Your claim is not sent until you click it.",
    );
    await expect(dialog.getByTestId('claim-dialog-check-inbox')).toContainText(
      'The link works for 7 days.',
    );
    await expect(dialog.getByRole('heading', { name: 'Claim sent' })).toHaveCount(0);
    expect((await axe(page)).violations).toEqual([]);
    for (const width of [375, 1280]) {
      await page.setViewportSize({ width, height: width === 375 ? 740 : 900 });
      await shot(page, '4-check-inbox');
    }
    expect(sent.claim).toHaveLength(1);
  });

  test('a company with an owner seat: the routed notice, then the routed receipt (AECI-1366)', async ({
    page,
  }) => {
    await mockSearch(page);
    const sent = await mockSubmits(page, true);
    await page.goto('/vendor-program');
    await waitForHydrationSettle(page);

    const dialog = await openFromManagedCard(page);
    await dialog.getByLabel('Your product or company').fill('Proc');
    await page.getByRole('option', { name: /Procore/ }).click();
    await expect(dialog.getByTestId('claim-routed-notice')).toHaveText(
      'Procore Technologies already maintains this listing. Send your request and their team will confirm you. They will see your name, title, work email, LinkedIn link and note. We step in if they do not answer within 7 days.',
    );
    await fillYou(page);
    expect((await axe(page)).violations).toEqual([]);
    await dialog.getByRole('button', { name: 'Continue' }).click();
    await dialog.getByRole('button', { name: 'Send claim' }).click();

    await expect(dialog.getByRole('heading', { name: 'Claim sent' })).toBeVisible();
    // AECI-1972: the notice was on screen, so the claim says so.
    expect(sent.claim[0]).toMatchObject({ routed_notice_shown: true });
    await expect(dialog.getByTestId('claim-dialog-sent-routed')).toHaveText(
      'The team at Procore Technologies has been asked to confirm you.',
    );
    await expect(dialog).toContainText('If they accept, you get an invitation email to join.');
    await expect(dialog).toContainText(
      'If nobody answers within 7 days, we review your claim and write to you.',
    );
    await expect(dialog).not.toContainText('with our decision');
    expect(sent.claim).toHaveLength(1);
    expect(sent.claim[0]).toMatchObject({ accepted_terms: true });
  });

  // E8.1 (2026-10-19): the plan inquiry dialog is gone. "Questions? Contact us" is a
  // plain link to /contact, with no topic, and opens no dialog. It runs after focus
  // returns, so the dialog is already closed when the link is pressed.
  test('Back, Escape and focus return, then the contact link goes to /contact', async ({
    page,
  }) => {
    await mockSearch(page);
    await page.goto('/vendor-program');
    await waitForHydrationSettle(page);

    await test.step('Back, Escape and focus return', async () => {
      const dialog = await openFromManagedCard(page);
      await dialog.getByRole('button', { name: 'Ask us to add it' }).click();
      await expect(dialog.getByRole('button', { name: 'Back' })).toBeVisible();
      await dialog.getByRole('button', { name: 'Back' }).click();
      await expect(dialog.getByRole('heading', { name: 'Find your listing' })).toBeVisible();

      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(managedCardClaim(page)).toBeFocused();
    });

    await test.step('the contact link goes to /contact', async () => {
      const contact = page.locator('aec-plan-cta-panel').getByRole('link', { name: 'Contact us' });
      await expect(contact).toHaveAttribute('href', '/contact');
      await expect(async () => {
        await contact.click();
        await expect(page).toHaveURL(/\/contact$/, { timeout: 2000 });
      }).toPass();
      await expect(page.getByRole('dialog')).toHaveCount(0);
    });
  });
});

test.describe('/docs/vendors/plans claim dialog (AECI-1293)', () => {
  test('the docs Plans page opens the same dialog from its cards', async ({ page }) => {
    await page.goto('/docs/vendors/plans');
    await waitForHydrationSettle(page);
    // E8.2: both cards now read "Claim your listing", so scope to the Free card.
    const claim = page
      .locator('aec-plan-cards section[aria-labelledby="plan-card-free"]')
      .getByRole('link', { name: 'Claim your listing' });
    await expect(claim).toHaveAttribute('href', '/search');
    const dialog = page.getByRole('dialog', { name: 'Claim your company' });
    await expect(async () => {
      await claim.click();
      await expect(dialog).toBeVisible({ timeout: 2000 });
    }).toPass();
    await dialog.getByRole('button', { name: 'Ask us to add it' }).click();
    // AECI-1705: the typed-in path renames the dialog, so find it by role alone now.
    const request = page.getByRole('dialog', { name: 'Ask us to list your product' });
    await expect(request).toBeVisible();
    await fillYou(page);
    await request.getByLabel('Product or company name').fill('X');
    await request.getByLabel('Website').fill('https://x.example.com');
    await request.getByRole('button', { name: 'Continue' }).click();
    // AECI-1365 removed the plan step: the You step goes straight to the comments.
    await expect(request.getByRole('heading', { name: 'Anything to add?' })).toBeVisible();
  });
});
