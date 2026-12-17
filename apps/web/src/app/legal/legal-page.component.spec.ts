import { Title } from '@angular/platform-browser';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import {
  AGREEMENT_CHECKBOX_LABELS,
  LEGAL_AGREEMENT_CURRENT_VERSIONS,
  LEGAL_AGREEMENT_EFFECTIVE_ON,
  LEGAL_AGREEMENT_UPCOMING_VERSIONS,
  LEGAL_POLICY_CURRENT_VERSIONS,
  LEGAL_POLICY_UPCOMING_VERSIONS,
  LEGAL_READER_CURRENT_VERSIONS,
  LEGAL_READER_EFFECTIVE_ON,
  LEGAL_READER_UPCOMING_VERSIONS,
  type LegalAgreementDocument,
  type LegalPolicyDocument,
  type LegalReaderDocument,
} from '@aeci/shared/api/agreements';
import { MANAGED_ANNUAL_PRICE_CENTS, MANAGED_LIST_PRICE_CENTS } from '@aeci/shared/entitlements';

import {
  LEGAL_DOC_LOOKUP,
  LEGAL_UPCOMING_ENTRIES,
  type LegalDocLookup,
  LegalPage,
} from './legal-page';
import {
  type LegalDoc,
  type LegalSlug,
  LEGAL_SLUGS,
  currentLegalVersion,
  getLegalDoc,
  getLegalVersion,
} from './legal-content';
import {
  LEGAL_ARCHIVES,
  LEGAL_CURRENT_VERSIONS,
  LEGAL_UPCOMING,
  type LegalUpcomingEntry,
} from './legal-manifest';

function render(
  slug: LegalSlug,
  version?: string,
  lookup?: LegalDocLookup,
  upcoming?: readonly LegalUpcomingEntry[],
  legalSwitched?: boolean,
): { host: HTMLElement; title: Title } {
  // Reset first so a test can render several slugs in sequence (each needs a
  // fresh, not-yet-instantiated module).
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: ActivatedRoute,
        useValue: {
          snapshot: {
            data: {
              ...(version === undefined ? { slug } : { slug, version }),
              ...(legalSwitched === undefined ? {} : { legalSwitched }),
            },
          },
        },
      },
      ...(lookup ? [{ provide: LEGAL_DOC_LOOKUP, useValue: lookup }] : []),
      ...(upcoming ? [{ provide: LEGAL_UPCOMING_ENTRIES, useValue: upcoming }] : []),
    ],
  });
  const fixture = TestBed.createComponent(LegalPage);
  fixture.detectChanges();
  return { host: fixture.nativeElement as HTMLElement, title: TestBed.inject(Title) };
}

describe('LegalPage', () => {
  it('renders the frontmatter title as the single h1 and the version metadata', () => {
    const { host } = render('terms');
    const h1s = host.querySelectorAll('h1');
    expect(h1s).toHaveLength(1);
    expect(h1s[0].textContent).toContain('Terms of Service');
    // Frontmatter version line (§27.1: version shown at the top).
    expect(host.textContent).toContain('Version 1.1');
  });

  it('puts the hero on the one Bone band and the body on the page wrap at a rem measure (AECI-1804)', () => {
    const { host } = render('terms');
    const bands = host.querySelectorAll('aec-bone-band');
    expect(bands).toHaveLength(1);
    expect(bands[0].querySelector('h1')).not.toBeNull();
    const article = host.querySelector('article.aec-prose');
    // rem, not ch: a ch measure re-wraps when the web font swaps in.
    expect(article?.classList).toContain('max-w-measure');
    expect(article?.className).not.toMatch(/\dch\]/);
    expect(article?.parentElement?.classList).toContain('max-w-[1328px]');
    // The h1 is the Headline role: no size utility the unlayered h1 rule would kill.
    expect(host.querySelector('h1')?.className).not.toMatch(/text-\d?xl|font-normal/);
  });

  // AECI-1720 layout pass: the article keeps `--measure`, and from lg the "On this
  // page" list fills the column beside it. Its words are the page's own h2s.
  it('lists the page headings beside the article and gives each a stable id', () => {
    const { host } = render('terms');
    const article = host.querySelector('article.aec-prose')!;
    const h2s = Array.from(article.querySelectorAll('h2'));
    expect(h2s.length).toBeGreaterThan(5);
    for (const h of h2s) expect(h.id).toMatch(/^[a-z0-9-]+$/);
    expect(h2s.find((h) => h.textContent?.trim() === 'Change history')?.id).toBe('change-history');
    const toc = host.querySelector('aec-page-toc')!;
    expect(toc.className).toContain('hidden');
    expect(toc.className).toContain('lg:block');
    expect(toc.className).toContain('lg:sticky');
    expect(toc.parentElement).toBe(article.parentElement);
    const links = Array.from(toc.querySelectorAll('nav a'));
    expect(links.map((a) => a.textContent?.trim())).toEqual(h2s.map((h) => h.textContent?.trim()));
    // An absolute path plus the fragment, never a bare #id (<base href> trap).
    links.forEach((a, i) =>
      expect(a.getAttribute('href')).toMatch(new RegExp(`^/.*#${h2s[i].id}$`)),
    );
  });

  it('draws the version callouts on the control radius with in-text links (AECI-1804)', () => {
    const { host } = render('terms', '1.0');
    const notice = host.querySelector('[data-testid="legal-superseded"]');
    expect(notice?.classList).toContain('rounded-control');
    const link = notice?.querySelector('a');
    expect(link?.classList).toContain('underline');
    expect(link?.classList).toContain('hover:text-(--accent-primary-hover)');
  });

  it('shows the effective-date chip on the in-force version (AECI-2479)', () => {
    const { host } = render('terms');
    expect(host.textContent).toContain('Effective December 16, 2026');
    // Last-updated is always present.
    expect(host.textContent).toContain('Last updated');
  });

  it('renders the Markdown body (sanitized) into .aec-prose with headings, lists, and links', () => {
    const { host } = render('terms');
    const article = host.querySelector('article.aec-prose');
    expect(article).not.toBeNull();
    // marked produced block structure the global .aec-prose styles target.
    expect(article!.querySelector('h2')).not.toBeNull();
    expect(article!.querySelector('ul')).not.toBeNull();
    // In force since December 16, 2026 (AECI-2479): no draft notice.
    expect(article!.textContent).not.toContain('This document is a draft and is not yet in force.');
    // The sanitizer keeps anchor hrefs, so internal cross-links survive.
    expect(article!.querySelector('a[href="/legal/review-guidelines"]')).not.toBeNull();
  });

  it('routes review reports to support@ (AECI-1265: there is no reviews@ mailbox)', () => {
    const { host } = render('review-guidelines');
    const article = host.querySelector('article.aec-prose');
    expect(article!.querySelector('a[href="mailto:support@aecintegrations.com"]')).not.toBeNull();
    // Ruled 2026-10-09: there is no reviews@ mailbox, so AECI-307's alias is gone.
    expect(article!.querySelector('a[href^="mailto:reviews@"]')).toBeNull();
  });

  // AECI-1617 (counsel Q15): the short forms beside the claim and checkout boxes restate
  // these sentences. If one of these fails, change the short forms in the same PR:
  // `vendor-terms-box.ts`, `MANAGED_PLAN_CAP_SHORT_FORM`, `vendor-billing-stripe-panel.ts`.
  it('still holds the terms the claim and checkout short forms restate', () => {
    const body = (slug: Parameters<typeof render>[0]) =>
      (render(slug).host.querySelector('article.aec-prose')?.textContent ?? '').replace(
        /\s+/g,
        ' ',
      );

    const vendorTerms = body('vendor-terms');
    expect(vendorTerms).toContain('Disclaimers and liability');
    expect(vendorTerms).toContain('is limited to one hundred US dollars');
    // Since 1.2 the Vendor Terms hold the exclusion too (item 10.6), so the claim short
    // form credits them for both sentences. Item 11.19 states the carve-outs.
    expect(vendorTerms).toContain(
      'We are not liable to you for lost profits, lost business, or any indirect or consequential loss',
    );
    expect(vendorTerms).toContain('Neither the cap nor the exclusion of lost profits');
    expect(vendorTerms).toContain(
      'I have read and accept the Vendor Terms on behalf of the company named above, and I am authorized to bind that company.',
    );

    expect(body('terms')).toContain(
      'not liable for any indirect, incidental, special, consequential, or punitive damages',
    );

    const agreement = body('managed-plan-agreement');
    expect(agreement).toContain('Limit of liability');
    expect(agreement).toContain(
      'limited to the greater of the fees you paid for the Managed subscription for the product to which the claim relates in the twelve months before the claim arose, or one hundred US dollars',
    );
    expect(agreement).toContain(
      'For a claim not tied to one product, the base is all fees you paid under this agreement in that period.',
    );
    expect(agreement).toContain(
      'lost profits, lost business, or any indirect or consequential loss',
    );
    expect(agreement).toContain('Neither the cap nor the exclusion of lost profits');
  });

  it('puts the contest path beside the correction path on the listing-accuracy policy (AECI-1023)', () => {
    const { host } = render('listing-accuracy');
    const article = host.querySelector('article.aec-prose');
    const h2s = Array.from(article!.querySelectorAll('h2')).map((h) => h.textContent?.trim());
    // The contest section follows the correction section, so a reader looking for
    // "how do I get this fixed" finds both routes in one place.
    expect(h2s.indexOf('Contesting an integration detail')).toBe(
      h2s.indexOf('Requesting a correction') + 1,
    );
    expect(h2s).toContain('Who maintains an integration');
    const text = article!.textContent ?? '';
    // Routing as `STAGE_2_VENDOR_PORTAL_SPEC.md` §11b.4 builds it.
    expect(text).toContain('if the owner has claimed the integration, the owner decides');
    expect(text).toContain('always comes to us, even after a claim');
    // AECI-1009: an owner decline can be reviewed by us, and the view is advice.
    expect(h2s).not.toContain("Asking us to review an owner's decision");
    const h3s = Array.from(article!.querySelectorAll('h3')).map((h) => h.textContent?.trim());
    expect(h3s).toContain("Asking us to review an owner's decision");
    expect(text).toContain('within 30 days of the decline');
    expect(text).toContain('Our view is advice.');
    expect(text).toContain('may not contest the same detail of that integration again for 90 days');
    expect(text).toContain('We do not publish anything about a review');
  });

  // The `## Disputes` governing-law paragraph. The ToS and both vendor agreements share it,
  // with one deliberate difference: the ToS keeps the consumer-law exception and the
  // agreements drop it (counsel Q35b, AECI-1363 item 11.12). Courts are exclusive (item
  // 11.13). No arbitration, no class-action waiver (AECI-312).
  const GOVERNING_LAW_CORE =
    'These terms are governed by the laws of the State of Florida, without regard to its conflict-of-laws rules. Any dispute arising from these terms or the service shall be brought exclusively in the state courts in Martin County, Florida, or in the United States District Court for the Southern District of Florida where that court has jurisdiction. You consent to that jurisdiction and venue and waive any objection to venue there';
  const GOVERNING_LAW_TOS = `${GOVERNING_LAW_CORE}, except where applicable consumer law provides otherwise.`;
  const GOVERNING_LAW_AGREEMENT = `${GOVERNING_LAW_CORE}.`;
  // Both agreements carry the exclusive-courts sentence and the bold jury waiver after it
  // (items 11.13 and 11.17; the Vendor Terms since 1.2). The ToS has no jury waiver.
  const GOVERNING_LAW_BY_SLUG = {
    'vendor-terms': GOVERNING_LAW_AGREEMENT,
    'managed-plan-agreement': GOVERNING_LAW_AGREEMENT,
  } as const;
  // Item 13.8 (legal branch 5) labels the waiver.
  const JURY_WAIVER =
    'Jury trial waiver. Each of us gives up any right to a jury trial in any court action about these terms or the service. A judge decides the case.';
  // Counsel's Q1 follow-up (item 11.19) made the limit one-directional in all three. Items
  // 13.6 and 13.7 (legal branch 5) replaced its wording with this pair of sentences.
  const ONE_DIRECTIONAL =
    'This section limits what we can owe you. It does not limit what you owe us.';
  const OLD_ONE_DIRECTIONAL = 'that exclusion applies only to claims against us';
  // Ruling 65 (AECI-2230, counsel Q71): the ranking promise both agreements carry.
  const RANKING =
    'Payment never changes the order in which products are listed or returned in search. ' +
    'A paid plan lets a vendor edit more of its own listing, such as the trades, audiences and ' +
    'phases tagged on its product, which can help it match more searches and appear on more ' +
    'category pages. No plan changes whether a review is published.';

  function paragraphs(article: Element): string[] {
    return Array.from(article.querySelectorAll('p')).map((p) =>
      (p.textContent ?? '').replace(/\s+/g, ' ').trim(),
    );
  }

  function h2s(article: Element): string[] {
    return Array.from(article.querySelectorAll('h2')).map((h) => h.textContent?.trim() ?? '');
  }

  /** The text from one h2 up to the next, whitespace collapsed. */
  function sectionText(article: Element, heading: string): string {
    const parts: string[] = [];
    let node = Array.from(article.querySelectorAll('h2')).find(
      (h) => h.textContent?.trim() === heading,
    )?.nextElementSibling;
    while (node && node.tagName !== 'H2') {
      parts.push(node.textContent ?? '');
      node = node.nextElementSibling;
    }
    return parts.join(' ').replace(/\s+/g, ' ');
  }

  it('governing law in the ToS is the shared sentence with the consumer-law exception', () => {
    const article = render('terms').host.querySelector('article.aec-prose')!;
    expect(paragraphs(article)).toContain(GOVERNING_LAW_TOS);
    expect(paragraphs(article)).not.toContain(JURY_WAIVER);
  });

  it('the ToS caps reader liability at $100, bold, with the one-directional carve-outs (items 11.18, 11.19)', () => {
    const article = render('terms').host.querySelector('article.aec-prose')!;
    const bold = Array.from(article.querySelectorAll('strong')).map((s) => s.textContent ?? '');
    const cap = bold.find((b) => b.startsWith('Our total liability to you under these terms'));
    expect(cap).toContain('is limited to one hundred US dollars.');
    expect(cap).toContain(ONE_DIRECTIONAL);
    expect(article.textContent).not.toContain('This limit covers our liability only');
    expect(article.textContent).not.toContain(OLD_ONE_DIRECTIONAL);
  });

  it('the ToS carries the AECI-2355 sections and sentences (ruling 84)', () => {
    const article = render('terms').host.querySelector('article.aec-prose')!;
    const headings = h2s(article);
    // Suspension sits after Copyright complaints, General terms before Contact.
    expect(headings.indexOf('Suspending or closing your account')).toBe(
      headings.indexOf('Copyright complaints') + 1,
    );
    expect(headings.indexOf('General terms')).toBe(headings.indexOf('Contact') - 1);
    const text = (article.textContent ?? '').replace(/\s+/g, ' ');
    expect(text).toContain('at our sole discretion and without prior notice,');
    expect(text).not.toContain('sole discretion and without notice');
    // AECI-2383 reworded the crawl exception. Its new wording is pinned below.
    expect(text).not.toContain('except that you may crawl the pages our robots.txt file allows');
    expect(text).toContain('Our Privacy Policy explains how we handle personal data.');
    // We cannot reach an anonymous reader, so a transfer is told to account holders only.
    expect(text).toContain('and we will tell account holders if we do.');
    expect(text).not.toContain('and we will tell you if we do.');
    expect(text).not.toMatch(/Privacy Policy[^.]*part of these terms/);
    expect(text).not.toContain('in place of');
    // Q35: no shortened limitation period. Ruling 13: no jury waiver or arbitration here.
    expect(text).not.toMatch(/within one year|limitation period/i);
    expect(text.toLowerCase()).not.toContain('arbitrat');
    expect(text.toLowerCase()).not.toContain('class action');
    // Plain hrefs to the static files, never a router link.
    expect(article.querySelector('a[href="/third-party-notices.txt"]')).not.toBeNull();
    expect(article.querySelector('a[href="/robots.txt"]')).not.toBeNull();
    expect(article.querySelector('a[href="/legal/privacy"]')).not.toBeNull();
    // The repeat-infringer sentence stays in Copyright complaints.
    expect(text).toContain(
      'We will terminate the accounts of repeat infringers in appropriate circumstances',
    );
  });

  it('the ToS carries the AECI-2383 co-pilot edits (ruling 86)', () => {
    const article = render('terms').host.querySelector('article.aec-prose')!;
    const text = (article.textContent ?? '').replace(/\s+/g, ' ');
    // 1. A second suspension ground. Still no notice, reason or appeal.
    expect(text).toContain(
      'We may suspend or close your account if you break these terms or the policies that are part of them, or if we reasonably need to do so to protect the service or the people who use it, or to comply with the law.',
    );
    const suspension = sectionText(article, 'Suspending or closing your account');
    expect(suspension).toContain('Closing an account means suspending it for good.');
    expect(suspension).not.toMatch(/\b(appeal|we will notify|we will tell you why)\b/i);
    // 2. Survival, naming the sections by their headings.
    expect(text).toContain(
      'The content license under Acceptable use, the Disclaimers and limitation of liability section and the Disputes section still apply after your account is closed or deleted.',
    );
    // 3. Transfer names a merger.
    expect(text).toContain(
      'We may transfer these terms if we sell, merge or reorganize the service, and we will tell account holders if we do.',
    );
    // 4. A robots.txt-following crawler may crawl. Bulk copying to build a rival stays barred.
    expect(text).toContain(
      'except that a crawler that follows our robots.txt file may crawl the pages it allows, so that search and answer engines can read and cite them;',
    );
    expect(text).toContain(
      'copy our listings in bulk to build another directory or dataset, even from pages our robots.txt file allows; or',
    );
    // 5. Where the 30-day notice goes. No rule on when it counts as received.
    expect(text).toContain(
      'You send notice to us by email to support@aecintegrations.com, or by post to the notice address in the opening of these terms. We send notice to you at the email address on your account.',
    );
    expect(text).not.toMatch(/counts as received|deemed (received|given)/i);
    // 6. Withdraw first. "May not", because the send ledger can still link an address (AECI-2384).
    expect(text).toContain(
      'Withdraw a review before you delete your account, because after that we may not be able to confirm it is yours.',
    );
    // Declined (ruling 86): fees, third-party beneficiaries, indemnity, jury waiver,
    // force majeure, a shortened claim period (Q35, Fla. Stat. 95.03).
    expect(text).not.toMatch(
      /attorneys?'? fees|third-party beneficiar|indemnif|\bjury\b|force majeure|within one year/i,
    );
  });

  describe.each(['vendor-terms', 'managed-plan-agreement'] as const)(
    '%s (AECI-1359/1360)',
    (slug) => {
      it('renders in force: one h1, its version, last updated, the effective date, no draft notice', () => {
        const { host } = render(slug);
        expect(host.querySelectorAll('h1')).toHaveLength(1);
        expect(host.textContent).toContain(`Version ${LEGAL_CURRENT_VERSIONS[slug]}`);
        expect(host.textContent).toContain('Last updated');
        expect(host.textContent).toContain('Effective December 16, 2026');
        const article = host.querySelector('article.aec-prose')!;
        expect(article.textContent).not.toContain(
          'This document is a draft and is not yet in force.',
        );
      });

      it('carries the shared governing law, the ranking sentence, and no arbitration', () => {
        const article = render(slug).host.querySelector('article.aec-prose')!;
        expect(paragraphs(article)).toContain(GOVERNING_LAW_BY_SLUG[slug]);
        expect(paragraphs(article)).toContain(JURY_WAIVER);
        expect(article.querySelector('strong')).not.toBeNull();
        expect(article.textContent).toContain(ONE_DIRECTIONAL);
        expect(article.textContent).not.toContain('This limit covers our liability only');
        expect(article.textContent).not.toContain(OLD_ONE_DIRECTIONAL);
        expect(paragraphs(article).some((p) => p.startsWith(RANKING))).toBe(true);
        expect(article.textContent).not.toContain('where you rank or appear');
        expect(h2s(article)).toContain('Plans, listing order and reviews');
        expect(article.textContent?.toLowerCase()).not.toContain('arbitration');
        expect(article.textContent?.toLowerCase()).not.toContain('class action');
        // Sits under the ToS and references it rather than restating it.
        expect(article.querySelector('a[href="/legal/terms"]')).not.toBeNull();
      });
    },
  );

  it('vendor terms: a heading per VENDOR_SIGNUP_PROCESS §4 bullet and the claim-box sentence', () => {
    const article = render('vendor-terms').host.querySelector('article.aec-prose')!;
    expect(h2s(article)).toEqual(
      expect.arrayContaining([
        'Who may claim',
        'Truthfulness',
        'Your content and our license to publish it',
        'We may edit or remove content',
        'Plans, listing order and reviews',
        'When Managed ends on a product',
        'Seats and revocation',
        'Disputes',
      ]),
    );
    const text = article.textContent ?? '';
    expect(text).toContain(`"${AGREEMENT_CHECKBOX_LABELS.vendor_terms.text}"`);
    // AECI-1639: an owner may change the legal name. AECI-1649: the claim form asks no role.
    expect(text).toContain(
      "invite colleagues, and change the billing email and the company's legal name.",
    );
    expect(text).toContain(
      "the company's legal name, your work email address, an optional LinkedIn profile",
    );
    // No seat exists at claim time: acceptance is against the claimant first.
    expect(text).toContain('your email address and your claim request');
    expect(text).toContain('recorded against your seat');
    expect(article.querySelector('a[href="/legal/managed-plan-agreement"]')).not.toBeNull();
  });

  it('managed plan agreement: the twelve §4 headings in order, then Renewal notice, the three closing sections, Disputes, Contact, Change history', () => {
    const article = render('managed-plan-agreement').host.querySelector('article.aec-prose')!;
    expect(h2s(article)).toEqual([
      'What a subscription is and does',
      'Prices and billing options',
      'Annual renewal',
      'Monthly billing',
      'Refunds',
      'Subscriptions stay assigned until renewal',
      'When Managed ends',
      'Suspension and non-payment',
      // AECI-1516: subscriptions when a company gives up its claim.
      'If you give up your claim',
      'Limit of liability',
      'Changes to this agreement',
      'Plans, listing order and reviews',
      'Renewal notice',
      'No promise of results',
      'Term and survival',
      'General terms',
      'Disputes',
      'Contact',
      // AECI-1361: every current legal file ends with its change history.
      'Change history',
    ]);
  });

  it('managed plan agreement: prices come from the entitlement constants, terms from §1', () => {
    const article = render('managed-plan-agreement').host.querySelector('article.aec-prose')!;
    const text = (article.textContent ?? '').replace(/\s+/g, ' ');
    expect(text).toContain(`$${MANAGED_ANNUAL_PRICE_CENTS / 100} a year`);
    expect(text).toContain(`$${MANAGED_LIST_PRICE_CENTS / 100} a month`);
    expect(text).toContain('14 days of the first charge');
    expect(text).toContain('45 days before the renewal date');
    expect(text).toContain('no commitment');
    expect(text).toContain('twelve months');
    expect(text).toContain('a grant we record');
    expect(text).not.toContain('AECi-recorded');
    expect(text).toContain(`"${AGREEMENT_CHECKBOX_LABELS.managed_plan.text}"`);
    // Decision 6: invoice-sourced subscriptions are a grant we record.
    expect(text.toLowerCase()).not.toContain('purchase order');
    // Counsel-open items say "Pending", never a bracketed placeholder.
    expect(text).not.toMatch(/\[[A-Z ]+\]/);
  });

  // AECI-1619: the agreement states the core of Managed itself, so a change to the Plans
  // page cannot take away what the buyer accepted. Each phrase is a headline row of the
  // Plans comparison table (`docs-plans-comparison.ts`).
  it('managed plan agreement: names each headline Managed inclusion', () => {
    const article = render('managed-plan-agreement').host.querySelector('article.aec-prose')!;
    const heading = Array.from(article.querySelectorAll('h2')).find(
      (h) => h.textContent?.trim() === 'What a subscription is and does',
    )!;
    let section = '';
    for (
      let el = heading.nextElementSibling;
      el && el.tagName !== 'H2';
      el = el.nextElementSibling
    ) {
      section += ` ${el.textContent ?? ''}`;
    }
    section = section.replace(/\s+/g, ' ');
    for (const phrase of [
      "edit the product's Managed fields",
      '"How teams use it"',
      'the trades, audiences and phases it serves',
      'integrations page and API docs',
      'confirm which data each',
      'We notify search engines after you update',
      'so not every update leads to a notice',
      'A notice does not decide whether or when a search engine crawls, indexes or ranks the page.',
      'As on every plan, owner seats can also reply to reviews',
      'reply to reviews',
      'seats for their colleagues',
      'for the term you paid for, at the price shown at checkout',
      'We record the Plans page as it stood when you accepted, with your acceptance record.',
    ]) {
      expect(section, phrase).toContain(phrase);
    }
  });

  it('managed plan agreement: the renewal notice lists date, price, count, terms change, opt-out', () => {
    const article = render('managed-plan-agreement').host.querySelector('article.aec-prose')!;
    const heading = Array.from(article.querySelectorAll('h2')).find(
      (h) => h.textContent?.trim() === 'Renewal notice',
    )!;
    // The body after a heading is a `display: contents` run (AECI-1720 heading ids),
    // so the list is inside the heading's next sibling.
    const list = heading.nextElementSibling?.querySelector('ul') ?? null;
    const items = Array.from(list!.querySelectorAll('li')).map((li) => li.textContent?.trim());
    expect(items).toEqual([
      'the renewal or end date,',
      'the price,',
      'the number of subscriptions,',
      'any change to this agreement that will bind at renewal,',
      'how to opt out or reduce.',
    ]);
  });

  it('sets the per-slug document title chrome via MetaService', () => {
    expect(render('terms').title.getTitle()).toBe('Terms of Service · AEC Integrations');
    expect(render('privacy').title.getTitle()).toBe('Privacy Policy · AEC Integrations');
    expect(render('review-guidelines').title.getTitle()).toBe(
      'Review Guidelines · AEC Integrations',
    );
    expect(render('listing-accuracy').title.getTitle()).toBe(
      'Listing Accuracy Policy · AEC Integrations',
    );
    expect(render('vendor-terms').title.getTitle()).toBe('Vendor Terms · AEC Integrations');
    expect(render('managed-plan-agreement').title.getTitle()).toBe(
      'Managed Plan Agreement · AEC Integrations',
    );
  });

  it('writes a self-referential canonical link for the slug', () => {
    render('privacy');
    const link = document.head.querySelector('link[rel="canonical"]');
    expect(link?.getAttribute('href')).toMatch(/\/legal\/privacy$/);
  });

  it('the current page shows no superseded notice and no robots meta', () => {
    const { host } = render('terms');
    expect(host.querySelector('[data-testid="legal-superseded"]')).toBeNull();
    expect(document.head.querySelector('meta[name="robots"]')).toBeNull();
  });

  describe('archived versions (AECI-1361)', () => {
    it('/legal/terms/v1.0 renders the archived ToS 1.0 text with the superseded notice', () => {
      const { host } = render('terms', '1.0');
      expect(host.querySelectorAll('h1')).toHaveLength(1);
      expect(host.textContent).toContain('Version 1.0');
      const notice = host.querySelector('[data-testid="legal-superseded"]');
      expect(notice?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
        'This is version 1.0, superseded on October 14, 2026. Read the current version.',
      );
      expect(notice?.querySelector('a')?.getAttribute('href')).toBe('/legal/terms');
      const article = host.querySelector('article.aec-prose')!;
      // 1.0 predates AECI-312's governing-law fill and the change history.
      expect(article.textContent).not.toContain('State of Florida');
      expect(article.textContent).not.toContain('Change history');
    });

    it('canonicalises to the current version and sets robots noindex', () => {
      render('privacy', '1.0');
      const link = document.head.querySelector('link[rel="canonical"]');
      expect(link?.getAttribute('href')).toMatch(/\/legal\/privacy$/);
      expect(document.head.querySelector('meta[name="robots"]')?.getAttribute('content')).toBe(
        'noindex',
      );
    });

    it('a client nav back to the current page clears the robots meta', () => {
      render('terms', '1.0');
      render('terms');
      expect(document.head.querySelector('meta[name="robots"]')).toBeNull();
    });

    it('every manifest entry resolves to its archived text', () => {
      for (const { slug, version, supersededOn } of LEGAL_ARCHIVES) {
        const doc = getLegalVersion(slug, version);
        expect(doc?.frontmatter.version, `${slug} ${version}`).toBe(version);
        expect(doc?.supersededOn).toBe(supersededOn);
      }
      expect(getLegalVersion('terms', '9.9')).toBeUndefined();
    });

    it('an archived page carries neither the upcoming nor the own-address line', () => {
      const { host } = render('vendor-terms', '1.2');
      expect(host.querySelector('[data-testid="legal-superseded"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="legal-upcoming"]')).toBeNull();
      expect(host.querySelector('[data-testid="legal-fixed-current"]')).toBeNull();
    });
  });

  // A change notice links /legal/<slug>/v<version>, which must keep serving that
  // text once it is the current version.
  describe('the current version at its own address (AECI-1610)', () => {
    it('renders the current text with the address line, noindex, canonical to the current page', () => {
      const current = currentLegalVersion('managed-plan-agreement');
      const { host } = render('managed-plan-agreement', current);
      const line = host.querySelector('[data-testid="legal-fixed-current"]');
      expect(line?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
        `This address always shows version ${current}. For the version that currently applies, see Managed Plan Agreement.`,
      );
      expect(line?.textContent).not.toMatch(/in force/i);
      expect(line?.querySelector('a')?.getAttribute('href')).toBe('/legal/managed-plan-agreement');
      expect(getLegalVersion('managed-plan-agreement', current)).toBe(
        getLegalDoc('managed-plan-agreement'),
      );
      expect(host.querySelector('article.aec-prose')?.textContent).toContain('Change history');
      expect(host.querySelector('[data-testid="legal-superseded"]')).toBeNull();
      expect(host.querySelector('[data-testid="legal-upcoming"]')).toBeNull();
      expect(document.head.querySelector('link[rel="canonical"]')?.getAttribute('href')).toMatch(
        /\/legal\/managed-plan-agreement$/,
      );
      expect(document.head.querySelector('meta[name="robots"]')?.getAttribute('content')).toBe(
        'noindex',
      );
    });

    it('every current version resolves at its own address', () => {
      for (const slug of LEGAL_SLUGS) {
        expect(getLegalVersion(slug, LEGAL_CURRENT_VERSIONS[slug]), slug).toBe(getLegalDoc(slug));
      }
    });

    it('the current page carries no address line', () => {
      const { host } = render('managed-plan-agreement');
      expect(host.querySelector('[data-testid="legal-fixed-current"]')).toBeNull();
    });
  });

  // The real manifest has no upcoming entry, so these render a fixture through
  // LEGAL_DOC_LOOKUP. `legal-versions.spec.ts` covers the builder side, the
  // change-history line included.
  describe('upcoming versions (AECI-1610)', () => {
    const UPCOMING_DOC: LegalDoc = {
      slug: 'vendor-terms',
      frontmatter: {
        title: 'Vendor Terms',
        version: '9.0',
        effectiveDate: 'March 31, 2027',
        lastUpdated: 'February 1, 2027',
      },
      html: '<h2>What changes</h2><p>New text.</p>',
      blocks: [
        {
          heading: { id: 'what-changes', text: 'What changes', level: 2 },
          html: '<p>New text.</p>',
        },
      ],
      headings: [{ id: 'what-changes', text: 'What changes' }],
      effectiveOn: '2027-03-31',
    };
    const lookup: LegalDocLookup = {
      current: getLegalDoc,
      version: (slug, version) =>
        slug === 'vendor-terms' && version === '9.0'
          ? UPCOMING_DOC
          : getLegalVersion(slug, version),
    };

    // A current text in force (a dated `effective_date`), so a current version applies.
    const datedLookup: LegalDocLookup = {
      ...lookup,
      current: (slug) => {
        const doc = getLegalDoc(slug);
        return doc && slug === 'vendor-terms'
          ? { ...doc, frontmatter: { ...doc.frontmatter, effectiveDate: 'January 15, 2027' } }
          : doc;
      },
    };

    it('opens with the effective date and links the current version', () => {
      const { host } = render('vendor-terms', '9.0', datedLookup);
      const opener = host.querySelector('[data-testid="legal-upcoming"]');
      expect(opener?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
        'This version takes effect on March 31, 2027. Until then the current version applies.',
      );
      expect(opener?.querySelector('a')?.getAttribute('href')).toBe('/legal/vendor-terms');
      expect(host.querySelector('[data-testid="legal-superseded"]')).toBeNull();
      expect(host.querySelector('[data-testid="legal-fixed-current"]')).toBeNull();
      expect(host.textContent).toContain('Version 9.0');
      expect(host.textContent).toContain('Effective March 31, 2027');
      expect(host.querySelector('article.aec-prose')?.textContent).toContain('New text.');
    });

    // A current text that is a draft (a blank `effective_date`), as before AECI-2479.
    const draftLookup: LegalDocLookup = {
      ...lookup,
      current: (slug) => {
        const doc = getLegalDoc(slug);
        return doc && slug === 'vendor-terms'
          ? { ...doc, frontmatter: { ...doc.frontmatter, effectiveDate: '' } }
          : doc;
      },
    };

    // AECI-2234: the current text is a draft, so no current version applies.
    it('a first version over a draft says it is the first and links no current version', () => {
      const { host } = render('vendor-terms', '9.0', draftLookup);
      const opener = host.querySelector('[data-testid="legal-upcoming"]');
      expect(opener?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
        'This version takes effect on March 31, 2027. It is the first version of the Vendor Terms to take effect.',
      );
      expect(opener?.querySelector('a')).toBeNull();
      expect(opener?.textContent).not.toMatch(/current version|draft/i);
    });

    it('sets robots noindex and canonicalises to the current version', () => {
      render('vendor-terms', '9.0', lookup);
      expect(document.head.querySelector('meta[name="robots"]')?.getAttribute('content')).toBe(
        'noindex',
      );
      const link = document.head.querySelector('link[rel="canonical"]');
      expect(link?.getAttribute('href')).toMatch(/\/legal\/vendor-terms$/);
    });

    it('the current page carries no upcoming opener', () => {
      const { host } = render('vendor-terms', undefined, lookup);
      expect(host.querySelector('[data-testid="legal-upcoming"]')).toBeNull();
    });

    // The announcement is chrome from the manifest, so announcing a version never
    // edits the current Markdown (an agreement's hashed text).
    const ENTRY: LegalUpcomingEntry = {
      slug: 'vendor-terms',
      version: '9.0',
      effectiveOn: '2027-03-31',
    };
    const ANNOUNCEMENT = 'Version 9.0 takes effect on March 31, 2027. Read version 9.0.';
    const announcement = (host: HTMLElement) =>
      host.querySelector('[data-testid="legal-upcoming-announcement"]');

    it('the current page announces the upcoming version and links it', () => {
      const plainBody = render('vendor-terms').host.querySelector('article.aec-prose')!.innerHTML;
      const { host } = render('vendor-terms', undefined, lookup, [ENTRY]);
      const line = announcement(host);
      expect(line?.textContent?.replace(/\s+/g, ' ').trim()).toBe(ANNOUNCEMENT);
      expect(line?.querySelector('a')?.getAttribute('href')).toBe('/legal/vendor-terms/v9.0');
      // The body is the current Markdown, untouched by the announcement.
      expect(host.querySelector('article.aec-prose')?.innerHTML).toBe(plainBody);
    });

    // The current files promise every version is listed under Change history, the
    // body's last section. The page lists the upcoming one right after it.
    it('the current page lists the upcoming version right after the Change history', () => {
      const { host } = render('vendor-terms', undefined, lookup, [ENTRY]);
      const article = host.querySelector('article.aec-prose')!;
      expect(h2s(article).at(-1)).toBe('Change history');
      const list = host.querySelector('[data-testid="legal-upcoming-history"]');
      expect(article.nextElementSibling).toBe(list);
      const item = list?.querySelector('li');
      expect(item?.textContent?.replace(/\s+/g, ' ').trim()).toBe(
        'Version 9.0: takes effect on March 31, 2027.',
      );
      expect(item?.querySelector('a')?.getAttribute('href')).toBe('/legal/vendor-terms/v9.0');
      expect(item?.querySelector('a')?.textContent?.trim()).toBe('Version 9.0');
    });

    it('lists nothing after the body without an upcoming entry, or on an archive', () => {
      expect(
        render('vendor-terms', undefined, lookup, []).host.querySelector(
          '[data-testid="legal-upcoming-history"]',
        ),
      ).toBeNull();
      expect(
        render('vendor-terms', '1.2', lookup, [ENTRY]).host.querySelector(
          '[data-testid="legal-upcoming-history"]',
        ),
      ).toBeNull();
    });

    it('reads slug and version from path params on the one version route', () => {
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({
        providers: [
          provideRouter([]),
          {
            provide: ActivatedRoute,
            useValue: {
              snapshot: {
                data: {},
                paramMap: convertToParamMap({ slug: 'vendor-terms', version: '1.2' }),
              },
            },
          },
        ],
      });
      const fixture = TestBed.createComponent(LegalPage);
      fixture.detectChanges();
      const host = fixture.nativeElement as HTMLElement;
      expect(host.querySelector('[data-testid="legal-superseded"]')).not.toBeNull();
      expect(host.textContent).toContain('Version 1.2');
    });

    it('the current version at its own address announces it too', () => {
      const current = currentLegalVersion('vendor-terms');
      const { host } = render('vendor-terms', current, lookup, [ENTRY]);
      expect(announcement(host)?.textContent?.replace(/\s+/g, ' ').trim()).toBe(ANNOUNCEMENT);
    });

    it('the upcoming page, an archive and another document do not', () => {
      expect(announcement(render('vendor-terms', '9.0', lookup, [ENTRY]).host)).toBeNull();
      expect(announcement(render('vendor-terms', '1.2', lookup, [ENTRY]).host)).toBeNull();
      expect(announcement(render('terms', undefined, lookup, [ENTRY]).host)).toBeNull();
    });

    it('no page announces anything with an empty manifest', () => {
      expect(announcement(render('vendor-terms', undefined, lookup, []).host)).toBeNull();
    });

    // AECI-2479: the real manifest announces each document's first in-force version.
    it('the real manifest announces the first in-force version on each current page', () => {
      for (const entry of LEGAL_UPCOMING) {
        const text = announcement(render(entry.slug).host)?.textContent?.replace(/\s+/g, ' ');
        expect(text, entry.slug).toContain(`Version ${entry.version} takes effect on`);
      }
    });

    // AECI-1689: from its moment (and, for an agreement, its publish) the upcoming
    // version is current with no deploy. The resolver decides `legalSwitched`.
    describe('once the upcoming version is in force (AECI-1689)', () => {
      const current = currentLegalVersion('vendor-terms');

      it('/legal/<slug> serves the new text as current: no opener, no announcement', () => {
        const { host, title } = render('vendor-terms', undefined, lookup, [ENTRY], true);
        expect(host.textContent).toContain('Version 9.0');
        expect(host.querySelector('article.aec-prose')?.innerHTML).toContain('New text.');
        expect(host.querySelector('[data-testid="legal-upcoming"]')).toBeNull();
        expect(announcement(host)).toBeNull();
        expect(host.querySelector('[data-testid="legal-upcoming-history"]')).toBeNull();
        expect(host.querySelector('[data-testid="legal-fixed-current"]')).toBeNull();
        expect(document.head.querySelector('meta[name="robots"]')).toBeNull();
        expect(title.getTitle()).toContain('Vendor Terms');
      });

      it('/legal/<slug>/v<new> is the current version at its own address', () => {
        const { host } = render('vendor-terms', '9.0', lookup, [ENTRY], true);
        expect(host.querySelector('[data-testid="legal-upcoming"]')).toBeNull();
        expect(host.querySelector('[data-testid="legal-fixed-current"]')?.textContent).toContain(
          'always shows version 9.0',
        );
        expect(
          document.head.querySelector('meta[name="robots"]')?.getAttribute('content'),
        ).toContain('noindex');
      });

      it('/legal/<slug>/v<old> serves the old text, superseded on the effective date', () => {
        const { host } = render('vendor-terms', current, lookup, [ENTRY], true);
        const notice = host.querySelector('[data-testid="legal-superseded"]');
        expect(notice?.textContent?.replace(/\s+/g, ' ')).toContain(
          `This is version ${current}, superseded on March 31, 2027.`,
        );
        expect(host.querySelector('[data-testid="legal-fixed-current"]')).toBeNull();
        expect(announcement(host)).toBeNull();
      });

      it('before the moment (not switched) nothing changes', () => {
        const before = render('vendor-terms', undefined, lookup, [ENTRY], false).host;
        expect(before.textContent).toContain(`Version ${current}`);
        expect(announcement(before)).not.toBeNull();
        expect(
          render('vendor-terms', '9.0', lookup, [ENTRY], false).host.querySelector(
            '[data-testid="legal-upcoming"]',
          ),
        ).not.toBeNull();
      });
    });

    it('every real upcoming entry resolves to its text with the effective day', () => {
      for (const { slug, version, effectiveOn } of LEGAL_UPCOMING) {
        const doc = getLegalVersion(slug, version);
        expect(doc?.frontmatter.version, `${slug} ${version}`).toBe(version);
        expect(doc?.effectiveOn).toBe(effectiveOn);
      }
    });
  });

  describe('## Change history (AECI-1361)', () => {
    it('is the last section of every current page, and links each archived version', () => {
      // One render per page: each is a full legal document, the slowest render in the lane
      // (AECI-2138). The terms page is checked inside the loop rather than rendered again.
      expect(LEGAL_SLUGS).toContain('terms');
      for (const slug of LEGAL_SLUGS) {
        const article = render(slug).host.querySelector('article.aec-prose')!;
        expect(h2s(article).at(-1), slug).toBe('Change history');
        expect(article.textContent, slug).toContain(`Version ${currentLegalVersion(slug)}`);
        if (slug === 'terms') {
          expect(article.querySelector('a[href="/legal/terms/v1.0"]')).not.toBeNull();
        }
      }
    });

    it('the ToS "Changes to these terms" paragraph points at the on-page history', () => {
      const article = render('terms').host.querySelector('article.aec-prose')!;
      const text = (article.textContent ?? '').replace(/\s+/g, ' ');
      expect(text).toContain(
        'every version is listed under Change history at the end of this page',
      );
      expect(text).not.toMatch(/commit log/i);
    });

    // The API refuses an acceptance of any version but the one in this shared map
    // (AECI-1362). A Markdown bump without a map bump, or the reverse, fails here.
    it('the shared agreement version map equals the frontmatter of each agreement', () => {
      const slugFor: Record<LegalAgreementDocument, LegalSlug> = {
        vendor_terms: 'vendor-terms',
        managed_plan: 'managed-plan-agreement',
      };
      for (const [document, version] of Object.entries(LEGAL_AGREEMENT_CURRENT_VERSIONS)) {
        expect(currentLegalVersion(slugFor[document as LegalAgreementDocument]), document).toBe(
          version,
        );
      }
    });

    // AECI-1619: a claim records the version of each policy the Vendor Terms incorporate,
    // read from this shared map. A Markdown bump without a map bump fails here.
    it('the shared policy version map equals the frontmatter of each policy', () => {
      const slugFor: Record<LegalPolicyDocument, LegalSlug> = {
        listing_accuracy: 'listing-accuracy',
        review_guidelines: 'review-guidelines',
      };
      for (const [policy, version] of Object.entries(LEGAL_POLICY_CURRENT_VERSIONS)) {
        expect(currentLegalVersion(slugFor[policy as LegalPolicyDocument]), policy).toBe(version);
      }
    });

    // AECI-1610: later API work reads the upcoming agreement versions from the
    // shared map. It must equal the web manifest's entries for the two agreements.
    it('the shared upcoming agreement map equals the LEGAL_UPCOMING agreement entries', () => {
      const documentFor: Partial<Record<LegalSlug, LegalAgreementDocument>> = {
        'vendor-terms': 'vendor_terms',
        'managed-plan-agreement': 'managed_plan',
      };
      const fromManifest: Partial<
        Record<LegalAgreementDocument, { version: string; effectiveOn: string }>
      > = {};
      for (const { slug, version, effectiveOn } of LEGAL_UPCOMING) {
        const document = documentFor[slug];
        if (document) fromManifest[document] = { version, effectiveOn };
      }
      expect(LEGAL_AGREEMENT_UPCOMING_VERSIONS).toEqual(fromManifest);
    });

    // AECI-1689: a claim records the policy versions in force, so the API reads the
    // upcoming policy versions from the shared map. It must equal the web manifest.
    it('the shared upcoming policy map equals the LEGAL_UPCOMING policy entries', () => {
      const policyFor: Partial<Record<LegalSlug, LegalPolicyDocument>> = {
        'listing-accuracy': 'listing_accuracy',
        'review-guidelines': 'review_guidelines',
      };
      const fromManifest: Partial<
        Record<LegalPolicyDocument, { version: string; effectiveOn: string }>
      > = {};
      for (const { slug, version, effectiveOn } of LEGAL_UPCOMING) {
        const policy = policyFor[slug];
        if (policy) fromManifest[policy] = { version, effectiveOn };
      }
      expect(LEGAL_POLICY_UPCOMING_VERSIONS).toEqual(fromManifest);
    });

    // AECI-1677: the API Worker knows a version is in force from this shared map, because
    // it cannot read the Markdown. Each entry must equal that version's frontmatter
    // `effective_date`: blank is `null` (a draft), else the same day written out.
    it('the shared effective-day map equals the effective_date of every agreement version', () => {
      const slugFor: Record<LegalAgreementDocument, LegalSlug> = {
        vendor_terms: 'vendor-terms',
        managed_plan: 'managed-plan-agreement',
      };
      const writtenOut = (day: string) =>
        new Date(`${day}T12:00:00.000Z`).toLocaleDateString('en-US', {
          month: 'long',
          day: 'numeric',
          year: 'numeric',
          timeZone: 'UTC',
        });
      let checked = 0;
      for (const [document, versions] of Object.entries(LEGAL_AGREEMENT_EFFECTIVE_ON)) {
        for (const [version, day] of Object.entries(versions as Record<string, string | null>)) {
          const doc = getLegalVersion(slugFor[document as LegalAgreementDocument], version);
          if (!doc) continue;
          checked += 1;
          expect(
            doc.frontmatter.effectiveDate,
            `${document} ${version}: LEGAL_AGREEMENT_EFFECTIVE_ON must equal this file's effective_date. If this version was accepted as a draft, ship the final text as a new version number instead (see the legal README, "Bump day")`,
          ).toBe(day === null ? '' : writtenOut(day));
        }
      }
      // The current version of each agreement always has a page.
      expect(checked).toBeGreaterThanOrEqual(2);
    });

    // AECI-1637: the Terms of Service and the Privacy Policy are publishable, so the API
    // reads their versions from shared maps too. Each must equal the Markdown.
    it('the shared reader maps equal the frontmatter and the LEGAL_UPCOMING reader entries', () => {
      const slugFor: Record<LegalReaderDocument, LegalSlug> = {
        terms: 'terms',
        privacy: 'privacy',
      };
      for (const [document, version] of Object.entries(LEGAL_READER_CURRENT_VERSIONS)) {
        expect(currentLegalVersion(slugFor[document as LegalReaderDocument]), document).toBe(
          version,
        );
      }
      const fromManifest: Partial<
        Record<LegalReaderDocument, { version: string; effectiveOn: string }>
      > = {};
      for (const { slug, version, effectiveOn } of LEGAL_UPCOMING) {
        const document = (Object.keys(slugFor) as LegalReaderDocument[]).find(
          (d) => slugFor[d] === slug,
        );
        if (document) fromManifest[document] = { version, effectiveOn };
      }
      expect(LEGAL_READER_UPCOMING_VERSIONS).toEqual(fromManifest);
      const writtenOut = (day: string) =>
        new Date(`${day}T12:00:00.000Z`).toLocaleDateString('en-US', {
          month: 'long',
          day: 'numeric',
          year: 'numeric',
          timeZone: 'UTC',
        });
      let checked = 0;
      for (const [document, versions] of Object.entries(LEGAL_READER_EFFECTIVE_ON)) {
        for (const [version, day] of Object.entries(versions as Record<string, string | null>)) {
          const doc = getLegalVersion(slugFor[document as LegalReaderDocument], version);
          if (!doc) continue;
          checked += 1;
          expect(
            doc.frontmatter.effectiveDate,
            `${document} ${version}: LEGAL_READER_EFFECTIVE_ON must equal this file's effective_date`,
          ).toBe(day === null ? '' : writtenOut(day));
        }
      }
      expect(checked).toBeGreaterThanOrEqual(2);
    });

    it('currentLegalVersion reads the frontmatter', () => {
      expect(currentLegalVersion('terms')).toBe('1.2');
      expect(currentLegalVersion('vendor-terms')).toBe('1.5');
      expect(currentLegalVersion('review-guidelines')).toBe('1.2');
      expect(currentLegalVersion('managed-plan-agreement')).toBe('1.2');
    });
  });
});
