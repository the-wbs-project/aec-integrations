/**
 * AECI-804 — `/methodology`, the editorial methodology page.
 *
 * Lives in the `*.component.spec.ts` tier (the Angular `ng test` builder) rather
 * than plain Vitest deliberately: the component pulls in `methodology-content.ts`,
 * which `import`s a `.md`, and only the Angular build carries the esbuild `text`
 * loader. A plain `*.spec.ts` here would fail to resolve the import.
 *
 * The interesting assertions are the honesty ones. AC2 on the issue is "every
 * assertion traceable to a shipped behaviour", and the two ways this page can
 * silently rot are (a) losing the "not yet reachable" qualifier on the agreement
 * ladder, which would leave the four states reading as an observed state, and
 * (b) acquiring ranking-signal copy, which `STAGE_2_5_SPEC.md` §2 step 3 parks on
 * the AECI-636 ranking-method page. Both are pinned below.
 */
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { Title } from '@angular/platform-browser';
import { beforeEach, describe, expect, it } from 'vitest';

import { MethodologyPage } from './methodology';

function setup(): { host: HTMLElement; title: Title } {
  TestBed.configureTestingModule({ providers: [provideRouter([])] });
  const fixture = TestBed.createComponent(MethodologyPage);
  fixture.detectChanges();
  return { host: fixture.nativeElement as HTMLElement, title: TestBed.inject(Title) };
}

describe('MethodologyPage', () => {
  // The Angular vitest builder shares one jsdom document across every
  // *.component.spec.ts and never resets <head>. Sibling specs write
  // `<meta name="robots" content="noindex">` and don't clean up, so strip any
  // lingering tag first — same hygiene as about.component.spec.ts. Without this
  // the indexable-page assertion below fails purely on run order.
  beforeEach(() => {
    document.head.querySelector('meta[name="robots"]')?.remove();
  });

  it('renders the frontmatter title as the only h1', () => {
    const { host } = setup();
    expect(host.querySelectorAll('h1')).toHaveLength(1);
    expect(host.querySelector('h1')?.textContent?.trim()).toBe('How we research listings');
  });

  it('renders the Markdown body into .aec-prose in a valid heading order', () => {
    const { host } = setup();
    const article = host.querySelector('article.aec-prose');
    expect(article).not.toBeNull();
    // The six questions the issue says a reader actually asks, in order.
    const h2s = Array.from(article!.querySelectorAll('h2')).map((h) => h.textContent?.trim());
    expect(h2s).toEqual([
      'What we list, and why',
      'Where the data comes from',
      'What confirmation means',
      'Who owns an integration',
      'No pay-for-placement',
      'Reviews',
      'Corrections and disputes',
      'Who is responsible',
    ]);
  });

  it('puts the hero on the one Bone band and the article on the page wrap (AECI-1800)', () => {
    const { host } = setup();
    const bands = host.querySelectorAll('aec-bone-band');
    expect(bands).toHaveLength(1);
    expect(bands[0].querySelector('h1')).not.toBeNull();
    const article = host.querySelector('article.aec-prose');
    expect(article?.classList).toContain('max-w-measure');
    expect(article?.parentElement?.classList).toContain('max-w-[1328px]');
    // The h1 is the Headline role: no size utility the unlayered h1 rule would kill.
    expect(host.querySelector('h1')?.className).not.toMatch(/text-\d?xl/);
  });

  // AECI-1720 layout pass: the "On this page" list beside the article at `--measure`.
  it('lists the page headings beside the article, linked to their ids', () => {
    const { host } = setup();
    const article = host.querySelector('article.aec-prose')!;
    const h2s = Array.from(article.querySelectorAll('h2'));
    const toc = host.querySelector('aec-page-toc')!;
    expect(toc.parentElement).toBe(article.parentElement);
    const links = Array.from(toc.querySelectorAll('nav a'));
    expect(links.map((a) => a.textContent?.trim())).toEqual(h2s.map((h) => h.textContent?.trim()));
    expect(links[0]?.getAttribute('href')).toMatch(/^\/.*#what-we-list-and-why$/);
    expect(article.querySelector('#what-we-list-and-why')?.tagName).toBe('H2');
  });

  it('describes all four agreement states using the labels the badge actually renders', () => {
    const { host } = setup();
    const text = host.textContent ?? '';
    // These four strings are the visible labels in products/agreement-badge.ts.
    // If that component's copy changes, this page has to change with it, which
    // is the drift this assertion exists to catch.
    expect(text).toContain('Listed by AEC Integrations');
    expect(text).toContain('Confirmed by');
    expect(text).toContain('Confirmed by both companies');
    expect(text).toContain('Companies disagree');
  });

  it('qualifies the agreement ladder as not yet reachable (AC2: no aspirational claims)', () => {
    const { host } = setup();
    const text = host.textContent ?? '';
    expect(text).toContain('Vendor accounts opened in September 2026');
    expect(text).toContain('most claims and integrations are still recorded by');
  });

  // AECI-1023. The ownership model of ADR 0035 / AECI-1003, in the reader's words.
  // Each sentence pinned here maps to one shipped rule, so a change to the rule
  // has to come back and change the page on purpose.
  describe('who owns an integration (AECI-1023)', () => {
    it('names the owner as the "Offered by" vendor and says AECi seeds', () => {
      const text = setup().host.textContent ?? '';
      expect(text).toContain('An integration belongs to the vendor that offers it');
      expect(text).toContain('"Offered by" line');
      expect(text).toContain('We seeded the catalog.');
    });

    it('says a claim needs no approval and fences our updates off the row (decisions 1 and 5)', () => {
      const text = setup().host.textContent ?? '';
      expect(text).toContain('There is no approval step');
      expect(text).toContain(
        'Once an integration is claimed, the updates we publish from our research stop reaching it',
      );
      expect(text).toContain('each edit goes live without review by us');
    });

    it('routes contests the way the code does, owner field always to AECi (§11b.4)', () => {
      const text = setup().host.textContent ?? '';
      expect(text).toContain('If the owner has claimed it, the owner decides.');
      expect(text).toContain('If it has not been claimed, we decide.');
      expect(text).toContain(
        'A contest about who owns the integration always comes to us, even after a claim',
      );
      expect(text).toContain('A contest stays with whoever was deciding when it was sent.');
    });

    it('describes the review of an owner decision as advice that is never public (AECI-1009)', () => {
      const text = setup().host.textContent ?? '';
      expect(text).toContain('has 30 days to ask us to review it');
      expect(text).toContain('left the contest unanswered for 30 days');
      expect(text).toContain('Our answer is advice.');
      expect(text).toContain('cannot contest the same detail again for 90 days');
      expect(text).toContain('Nothing about a review is public.');
    });

    it('says an open contest is invisible to readers (§11b.1: nothing public reads it)', () => {
      const text = setup().host.textContent ?? '';
      expect(text).toContain(
        'the page keeps showing the value on record and does not say a contest exists',
      );
    });

    it('separates retire from delete and says restore does not reopen contests (§4.6)', () => {
      const text = setup().host.textContent ?? '';
      expect(text).toContain('Retiring is not deleting.');
      expect(text).toContain('Nothing is deleted.');
      expect(text).toContain('restoring it does not reopen them');
      expect(text).toContain('our catalog tools refuse to delete an integration a vendor holds');
      // AECI-1046: AECi can retire a vendor-held listing, audited, and only AECi
      // restores that retire. The page must say so and must not say only the owner acts.
      expect(text).toContain('AEC Integrations can also retire an integration a vendor holds');
      expect(text).toContain('only we can restore it');
      expect(text).not.toContain('only the owner retires or restores');
      expect(text).not.toContain('We never retire');
    });

    it('says vendor-created integrations exist and are not researched by us', () => {
      const text = setup().host.textContent ?? '';
      expect(text).toContain('A vendor can also add an integration it offers');
      expect(text).toContain('We did not research it');
      // The pair card's label (`@@pair.mechanism.vendorAdded`, AECI-1011).
      expect(text).toContain('"Added by the vendor"');
      // Decision 10 and the VENDOR_OWNED_TWIN promote guard (§4.7.2, §4.7.3).
      expect(text).toContain('the vendor is told, but it is not stopped');
      expect(text).toContain('will not add a second copy of an integration a vendor holds');
    });

    it('says any owner holds a connector-delivered integration (AECI-1089/1090/1092/1663)', () => {
      const text = setup().host.textContent ?? '';
      // The stale pre-AECI-1089 sentence is gone.
      expect(text).not.toContain('no vendor can yet claim');
      // AECI-1663 (ruling 14): no plan is asked for, so the Managed clause is gone.
      expect(text).not.toContain('but only while it holds a Managed plan');
      expect(text).toContain('It cannot change how the integration is delivered.');
      // Decision 9 still holds for own links, and for create except a Sync Service
      // (AECI-2040, ruling 7 on AECI-2035).
      expect(text).not.toContain(
        'No vendor can add one of these integrations or put its own links on one.',
      );
      expect(text).toContain('A Sync Service can add the integrations it delivers');
      expect(text).toContain('no vendor can put its own links on one.');
    });

    it("states a product vendor's three rights on a Sync Service integration (AECI-2042)", () => {
      const text = setup().host.textContent ?? '';
      expect(text).toContain('the vendor of either product can remove it from its product');
      expect(text).toContain('It cannot restore the integration or add it again.');
      expect(text).toContain('It stays listed while we check');
      expect(text).toContain('report one wrong data row');
    });

    it('states ruling 66: a fixed reason, notice, three grounds, no neutrality wording (AECI-2192)', () => {
      const text = setup().host.textContent ?? '';
      expect(text).toContain('even when the listing is accurate');
      expect(text).toContain('choose its reason from a fixed list');
      expect(text).toContain("with the vendor's reason and how to object");
      expect(text).toContain('We answer an objection within five business days of receiving it.');
      // AECI-2139: AECi corrects the one flow. The rest of the integration stays listed.
      expect(text).toContain('it maintains the data rows. If a public source we can verify');
      expect(text).toContain('The rest of the integration stays listed.');
      expect(text).toContain('it cannot undo the correction');
      expect(text).not.toContain('we cannot change one');
      expect(text).toContain('on three grounds only');
      expect(text).toContain('plainly false on its face');
      expect(text).toContain('We tell both vendors why.');
      expect(text).not.toContain('We do not review the removal');
      expect(text.toLowerCase()).not.toContain('neutral');
    });

    it('says a hide keeps the data and is not a finding (AECI-1238)', () => {
      const text = setup().host.textContent ?? '';
      expect(text).toContain('off the public site and out of search, but its data is kept');
      expect(text).toContain('"Under review"');
      expect(text).toContain('Hiding is an interim step while we verify, not a finding');
    });

    it('no longer says AECi is the source of every claim', () => {
      const text = setup().host.textContent ?? '';
      expect(text).not.toContain('currently the source of every claim');
      expect(text).not.toContain('Nothing reaches the public catalog on its own');
    });

    it('does not add ownership to the paid-plan list (decision 15: a seat is the gate)', () => {
      const { host } = setup();
      const text = host.textContent ?? '';
      // The Managed list is exactly one item (the Free edits sit in the
      // sentence before it, AECI-1219, the reply item left with AECI-1590
      // because every claimed plan can reply, the account-label item went with
      // the label, AECI-1264, AECI-1263 dropped version history, and the
      // confirm-or-dispute item left with AECI-2038, because every claimed plan
      // can confirm), and
      // claiming, editing, contesting and replying are seat-gated, so none of
      // them may appear in it.
      const planList = Array.from(host.querySelectorAll('li'))
        .map((li) => li.textContent?.trim() ?? '')
        .filter((line) =>
          /^(which other product details a vendor may edit|whether (a vendor|the))/.test(line),
        );
      expect(planList).toHaveLength(1);
      expect(planList.join(' ')).not.toMatch(/confirm|dispute/i);
      expect(text).toContain(
        'Every claimed vendor can also confirm or dispute the data its integrations move, on any plan.',
      );
      expect(planList.join(' ')).not.toMatch(/reply/i);
      expect(planList.join(' ')).not.toMatch(/label/i);
      expect(planList.join(' ')).not.toMatch(/claim an integration|contest/i);
      expect(text).toContain('this is the complete list');
    });
  });

  it('states the no-pay-for-placement rule without naming a ranking signal', () => {
    const { host } = setup();
    const text = host.textContent ?? '';
    // AECI-2230 (ruling 65): the rule is about order, never "position".
    expect(text).toContain(
      'Payment never changes the order in which products are listed or returned in search.',
    );
    expect(text).not.toContain('Position is never for sale');
    // STAGE_2_5_SPEC.md §2 step 3 parks the plain-language ranking-signal copy on
    // the AECI-636 ranking-method page, because naming signals now would publish
    // `integration_count` — the signal that overhaul retires. Keep this page on
    // the RULE only.
    for (const signal of ['integration_count', 'review_count', 'listing_tier', 'evidence_tier']) {
      expect(text, `must not name the ranking signal ${signal}`).not.toContain(signal);
    }
  });

  it('says a vendor reply to a review never affects ranking (AECI-1181, §11c.10)', () => {
    const text = setup().host.textContent ?? '';
    expect(text).toContain("A vendor's reply to a review never affects ranking.");
    // AECI-1590: replying is open on every plan, so it is no longer a plan item.
    expect(text).toContain('Every claimed vendor, on any plan, can also post a public reply');
  });

  it('discloses the reader-visible surfaces a vendor plan reaches', () => {
    const { host } = setup();
    const text = host.textContent ?? '';
    // AECI-1181: `review.reply` puts vendor text on a public page, so its limits
    // are disclosed. The label is reader-visible too, so the page must not call
    // replies the only place a payment shows.
    expect(text).toContain("A reply puts a vendor's own words in front of a reader");
    expect(text).toContain('The current state of an integration is always shown in full');
    // AECI-1263: `integration.version_diff` still gates the pair-page comparison,
    // but no vendor can create the release data it compares, so a reader cannot
    // reach it. The page must not describe it until that changes
    // (STAGE_2_5_SPEC.md §7.2 point 5).
    expect(text).not.toContain('version history');
    expect(text).not.toContain('older versions');
  });

  it('renders the maintainer and both contact routes', () => {
    const { host } = setup();
    expect(host.textContent).toContain('The WBS Project');
    const hrefs = Array.from(host.querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('mailto:support@aecintegrations.com');
    // AECI-1265: there is no reviews@ mailbox; review reports go to support@ too.
    expect(hrefs.some((href) => href?.startsWith('mailto:reviews@'))).toBe(false);
    expect(hrefs).toContain('/contact');
  });

  it('links out to the two legal policies it defers to', () => {
    const { host } = setup();
    const hrefs = Array.from(host.querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('/legal/listing-accuracy');
    expect(hrefs).toContain('/legal/review-guidelines');
  });

  it('links down to the /docs pages that show each rule in practice (AECI-1252)', () => {
    // STAGE_2_5_SPEC.md §7.1–§7.2: /methodology states the rule and stays the
    // citable statement; /docs/trust/* and /docs/getting-started/* are the
    // task-level depth it points down to.
    const { host } = setup();
    const hrefs = Array.from(host.querySelectorAll('a')).map((a) => a.getAttribute('href'));
    expect(hrefs).toContain('/docs/getting-started/taxonomy');
    expect(hrefs).toContain('/docs/trust/agreement-states');
    expect(hrefs).not.toContain('/docs/trust/the-account-label');
    expect(hrefs).toContain('/docs/trust/how-ranking-works');
  });

  it('sets an indexable static-page title (no noindex robots tag)', () => {
    const { title } = setup();
    expect(title.getTitle()).toBe('How we research listings · AEC Integrations');
    // This page is the citable trust surface — a noindex here would defeat it.
    expect(document.querySelector('meta[name="robots"]')).toBeNull();
  });
});
