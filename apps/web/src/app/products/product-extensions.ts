import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { RouterLink } from '@angular/router';

import type { IntegrationTerm, ProductListItem } from '@aeci/shared';

import { formatNameList } from '../core/meta.helpers';

import { RatingSummary } from '../reviews/rating-summary';
import { AecCard, CARD_GRID_CLASS } from '../shared/card/card';
import { Chip } from '../shared/chip/chip';
import { AecIcon } from '../shared/icon/icon';
import { LogoOrInitial } from '../shared/logo-or-initial/logo-or-initial';

import { ProductRelationHelp } from './product-relation-help';

/**
 * AECI-710 / `STAGE_1_5_SPEC.md` §13.3b — the `product_extensions` relation on
 * the product detail page, both directions.
 *
 * An extension is a product built INSIDE a host (a Revit add-in, a Dynamics 365
 * vertical). It runs in the host, so there is no boundary for data to cross and
 * it is not an integration. Both components below are therefore deliberately
 * NOT integration vocabulary: no table, no lane, no `IntegrationGroupCard`, no
 * direction, no count. The Integrations section and `integration_count` never
 * see these rows (§13.5's lockstep is unchanged).
 *
 * Anchor site: Faire (the catalog's anchor, `DESIGN.md`). Its "Shop more from
 * {brand}" parent strip is the pattern for the sidebar card, and its brand tile
 * row for the body grid. One verb, "built within", names the relation in both
 * directions so the two read as mirror images. Since ruling 35 (2026-11-16,
 * AECI-1784) the body tiles are the shared card (`aecCard`): white, the card
 * shadow, and the card lift on hover. Since the AECI-1720 restore (owner, 2026-11-17)
 * they follow mock-up 6 `.xt`: "by {vendor}", the shared rating line,
 * a "Runs inside {product}" chip and a round arrow. What keeps them from reading as
 * integration rows is the chip's words and the separate section, not the arrow. The
 * mark stays 32px, the tile-mark size of the logo rule, not the mock-up's 56px.
 */

/**
 * The help line under the "Built within" and "Part of" cards (AECI-2380): the
 * sidebar's muted 13px, the same type as "Part of"'s shared-data line.
 */
const HELP_LINE_CLASS = 'text-t-13 leading-normal text-pretty text-(--text-secondary)';

/** The "Built within" link card: the vendor card's shape, plus a visible focus ring. */
const CARD_CLASS =
  'flex h-full items-center gap-3 rounded-panel border border-(--border-default) ' +
  'p-3 no-underline transition-colors ' +
  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--accent-primary) ' +
  'focus-visible:ring-offset-2 focus-visible:ring-offset-(--surface-base)';

/**
 * "Built within": the hosts this product is built within, in the metadata
 * sidebar directly under Vendor. Same card as the vendor card, because it is the
 * same kind of fact: what this product is, not what it connects to.
 *
 * Attribute selector on the page's own `<section>`, the same escape hatch as
 * `ProductIntegrationsSection`, so the sidebar's grid and `space-y` rhythm land
 * on the section itself. The parent mounts it only when `hosts` is non-empty.
 */
@Component({
  // eslint-disable-next-line @angular-eslint/component-selector
  selector: 'section[aec-product-built-within]',
  imports: [RouterLink, LogoOrInitial, ProductRelationHelp],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h2
      id="built-within-title"
      class="aec-overline text-(--text-secondary)"
      i18n="@@products.detail.metadata.builtWithin"
    >
      Built within
    </h2>
    <ul class="space-y-2">
      @for (host of hosts(); track host.id) {
        <li>
          <a
            [routerLink]="['/products', host.slug]"
            [class]="cardClass"
            class="bg-(--surface-base) lg:bg-(--surface-raised) lg:p-4"
          >
            <aec-logo-or-initial
              [claimStatus]="'server-filtered'"
              [src]="host.logo_url"
              [name]="host.name"
              alt=""
              size="sm"
            />
            <span class="min-w-0">
              <span class="block break-words font-semibold text-(--text-primary)">{{
                host.name
              }}</span>
              @if (host.vendor; as v) {
                <span class="block break-words text-sm text-(--text-secondary)">{{ v.name }}</span>
              }
            </span>
          </a>
        </li>
      }
    </ul>
    @if (showHelp()) {
      <p [class]="helpLineClass" data-testid="built-within-help">
        <aec-product-relation-help />
      </p>
    }
  `,
})
export class ProductBuiltWithin {
  readonly hosts = input.required<readonly ProductListItem[]>();
  /**
   * AECI-2380: the help line. The facts card turns it off when "Part of" shows below,
   * so the sidebar carries the line once, at the end of the two cards.
   */
  readonly showHelp = input(true);
  protected readonly cardClass = CARD_CLASS;
  protected readonly helpLineClass = HELP_LINE_CLASS;
}

/**
 * "Products built within {product}": the products built within this one, as a
 * body section after Integrations. The heading read "Extensions built within" until
 * Chris ruled on 2026-12-04 (AECI-2382) that it names the things, which are products.
 * "Extension" stays the name of the kind, in code and on the help page. A grid of linked tiles, never table rows, so
 * it cannot read as a third integrations lane. Each tile is one `aecCard` that is
 * itself the link, so it keeps the link name it had: the name, then the vendor.
 * The tiles keep the API's order, A to Z by name then id
 * (`apps/api/src/lib/product-extensions.ts`). This component adds no sort. The
 * heading carries no `(N)`, so the page never shows two counts that look like the
 * same kind.
 *
 * Attribute selector on the page's `<section id="extensions">`, like the
 * Integrations section, so the anchor and the labelled region stay on the
 * element the section nav links to. The parent mounts it only when
 * `extensions` is non-empty.
 */
@Component({
  // eslint-disable-next-line @angular-eslint/component-selector
  selector: 'section[aec-product-extensions-section]',
  imports: [RouterLink, AecCard, AecIcon, Chip, LogoOrInitial, ProductRelationHelp, RatingSummary],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <!-- Mock-up 6 band head (AECI-1720 restore): the small label above the heading, hidden
         from assistive technology because the heading says it again. -->
    <div>
      <p
        aria-hidden="true"
        class="aec-overline mb-3 text-(--text-secondary)"
        i18n="@@products.detail.extensions.kicker"
      >
        Extensions
      </p>
      <h2 id="extensions-title">
        <span
          class="font-display text-t-36 leading-[1.1] font-semibold tracking-[-0.02em] text-(--text-primary)"
          >{{ heading() }}</span
        >
      </h2>
      <p
        class="mt-4 max-w-[38em] text-t-16 leading-relaxed text-(--text-secondary)"
        data-testid="extensions-lead"
      >
        {{ lead() }}
        <aec-product-relation-help />
      </p>
    </div>
    <ul role="list" [class]="gridClass" [attr.data-columns]="columns()">
      @for (extension of extensions(); track extension.id) {
        <li class="group/card">
          <a
            aecCard
            interactive
            [routerLink]="['/products', extension.slug]"
            class="grid h-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-4 p-6 no-underline"
          >
            <aec-logo-or-initial
              [claimStatus]="'server-filtered'"
              [src]="extension.logo_url"
              [name]="extension.name"
              alt=""
              size="sm"
            />
            <span class="min-w-0">
              <span
                class="block font-display text-t-20 leading-tight font-semibold break-words text-(--text-primary) transition-colors group-hover/card:text-(--accent-primary)"
                >{{ extension.name }}</span
              >
              @if (extension.vendor; as v) {
                <span
                  class="mt-1 block text-t-13 break-words text-(--text-secondary)"
                  i18n="@@products.detail.extensions.byline"
                  >by {{ v.name }}</span
                >
              }
              <!-- The shared card's rating rule: shown only at five reviews or more. -->
              <aec-rating-summary
                class="mt-2 flex"
                variant="inline"
                [ratingOverall]="extension.rating_overall_avg"
                [reviewCount]="extension.review_count"
              />
              <!-- Mock-up 6 .xt chip: the relation in words, the same fact the intro states. -->
              <span class="mt-2 flex">
                <aec-chip
                  density="dense"
                  icon="puzzle"
                  i18n="@@products.detail.extensions.runsInside"
                  >Runs inside {{ productName() }}</aec-chip
                >
              </span>
            </span>
            <span
              class="grid size-8 place-items-center rounded-full bg-(--surface-sunken) text-(--text-secondary) transition-colors group-hover/card:text-(--text-primary)"
              aria-hidden="true"
            >
              <aec-icon name="arrow-right" decorative [size]="4" />
            </span>
          </a>
        </li>
      }
    </ul>
  `,
})
export class ProductExtensionsSection {
  /** The page product's name: the host every listed extension is built within. */
  readonly productName = input.required<string>();
  readonly extensions = input.required<readonly ProductListItem[]>();
  protected readonly gridClass = CARD_GRID_CLASS;

  /**
   * Ruling 35 (2026-11-16): one or two tiles share the row equally, three or more
   * take the shared grid's three columns. A set `data-columns` also makes every row
   * as tall as the tallest tile, so no tile is larger than its siblings.
   */
  protected readonly columns = computed<1 | 2 | 3>(() => {
    const n = this.extensions().length;
    return n <= 2 ? (Math.max(n, 1) as 1 | 2) : 3;
  });

  protected readonly heading = computed(() => {
    const name = this.productName();
    return $localize`:@@products.detail.body.extensions.heading:Products built within ${name}:name:`;
  });

  protected readonly lead = computed(() => {
    const name = this.productName();
    return $localize`:@@products.detail.body.extensions.lead:Add-ins and apps that run inside ${name}:name: rather than connecting to it.`;
  });
}

/**
 * The platform's shared data as prose: "Projects and Directory & contacts". The names
 * keep the vocabulary's own case. Every name is listed: the list is short by design
 * (`STAGE_1_5_SPEC.md` section 14.5).
 */
function sharedDataNames(terms: readonly IntegrationTerm[]): string {
  return formatNameList(
    terms.map((term) => term.name),
    terms.length,
  );
}

/**
 * "Part of {platform}" (AECI-2344, `STAGE_1_5_SPEC.md` section 14.5, 14.10): on a module
 * page, in the facts card under "Built within" when both show. A module runs on its
 * platform's API and tenant, so this is what the product IS, the same kind of fact as
 * "Built within", and it takes the same card. Never an integration and never counted.
 *
 * - The label "Part of", then one linked platform card in the "Built within" shape.
 * - "Data it holds": the module's effective list as chips, omitted when empty.
 * - One line naming the platform's shared data, linking the platform's integrations,
 *   omitted when the platform has no list.
 * - "Read how we link products." (AECI-2380), the help line `ProductRelationHelp` draws.
 *
 * Anchor site: Faire, as for "Built within" (`DESIGN.md`, the Anchor-Site Rule): its
 * "Shop more from {brand}" parent strip. No new anchor.
 *
 * Attribute selector on the page's own `<section>`, like "Built within". The parent
 * mounts it only when the product is a module.
 */
@Component({
  // eslint-disable-next-line @angular-eslint/component-selector
  selector: 'section[aec-product-part-of]',
  imports: [RouterLink, Chip, LogoOrInitial, ProductRelationHelp],
  template: `
    <h2
      id="part-of-title"
      class="aec-overline text-(--text-secondary)"
      i18n="@@products.detail.metadata.partOf"
    >
      Part of
    </h2>
    <a
      [routerLink]="['/products', platform().slug]"
      [class]="cardClass"
      class="bg-(--surface-base) lg:bg-(--surface-raised) lg:p-4"
      data-testid="part-of-platform"
    >
      <aec-logo-or-initial
        [claimStatus]="'server-filtered'"
        [src]="platform().logo_url"
        [name]="platform().name"
        alt=""
        size="sm"
      />
      <span class="min-w-0">
        <span class="block break-words font-semibold text-(--text-primary)">{{
          platform().name
        }}</span>
        @if (platform().vendor; as v) {
          <span class="block break-words text-sm text-(--text-secondary)">{{ v.name }}</span>
        }
      </span>
    </a>
    @if (held().length > 0) {
      <div class="space-y-2" data-testid="part-of-held">
        <!-- The size sits on the span: the unlayered heading rules beat a text-* utility
             on the heading itself (the Unlayered-Heading Rule). -->
        <h3 id="part-of-held-title">
          <span
            class="font-body text-t-13 font-semibold text-(--text-secondary)"
            i18n="@@products.detail.metadata.dataItHolds"
            >Data it holds</span
          >
        </h3>
        <ul class="m-0 flex list-none flex-wrap gap-2 p-0" aria-labelledby="part-of-held-title">
          @for (term of held(); track term.slug) {
            <li>
              <aec-chip density="dense">{{ term.name }}</aec-chip>
            </li>
          }
        </ul>
      </div>
    }
    @if (sharedLine(); as line) {
      <p
        class="text-t-13 leading-normal text-pretty text-(--text-secondary)"
        data-testid="part-of-shared"
      >
        {{ line }}
        <a
          [routerLink]="['/products', platform().slug]"
          fragment="integrations"
          class="text-(--accent-primary) underline underline-offset-2"
          >{{ seeIntegrationsLabel() }}</a
        >
      </p>
    }
    <p [class]="helpLineClass" data-testid="part-of-help">
      <aec-product-relation-help />
    </p>
  `,
})
export class ProductPartOf {
  /** The platform this product is a module of (`ProductDetail.module_of`). */
  readonly platform = input.required<ProductListItem>();
  /** The module's effective list (`data_objects_held`). */
  readonly held = input<readonly IntegrationTerm[]>([]);
  /** The platform's list, the data every module shares (`platform_shared_data_objects`). */
  readonly shared = input<readonly IntegrationTerm[]>([]);
  protected readonly cardClass = CARD_CLASS;
  protected readonly helpLineClass = HELP_LINE_CLASS;

  /** "Shares {names} with every {platform} product." or `null` with no shared list. */
  protected readonly sharedLine = computed(() => {
    const terms = this.shared();
    if (terms.length === 0) return null;
    const names = sharedDataNames(terms);
    const platform = this.platform().name;
    return $localize`:@@products.detail.metadata.partOf.shares:Shares ${names}:NAMES: with every ${platform}:PLATFORM: product.`;
  });

  /** "See {platform}'s integrations.", the line's link to the platform's section. */
  protected readonly seeIntegrationsLabel = computed(() => {
    const platform = this.platform().name;
    return $localize`:@@products.detail.metadata.partOf.seeIntegrations:See ${platform}:PLATFORM:'s integrations.`;
  });
}

/**
 * "Products on {product}" (AECI-2344, `STAGE_1_5_SPEC.md` section 14.10): a platform's
 * modules, as a body section before Integrations (ruled by Chris on 2026-12-04), where
 * Extensions sits after it. Modelled on "Products built within" (section 13.3b): the
 * same tile grid and card, so it cannot read as an integrations lane. The tiles keep the
 * API's order, A to Z by name then id. No count in the heading. One sentence says what the products are, in the reader's
 * words, and never says "platform". A second names the data they share, when the
 * platform has a list.
 *
 * Anchor site: Faire's brand tile row, as for the Extensions grid (`DESIGN.md`).
 */
@Component({
  // eslint-disable-next-line @angular-eslint/component-selector
  selector: 'section[aec-product-modules-section]',
  imports: [RouterLink, AecCard, AecIcon, LogoOrInitial, ProductRelationHelp, RatingSummary],
  template: `
    <div>
      <p
        aria-hidden="true"
        class="aec-overline mb-3 text-(--text-secondary)"
        i18n="@@products.detail.modules.kicker"
      >
        Products
      </p>
      <h2 id="modules-title">
        <span
          class="font-display text-t-36 leading-[1.1] font-semibold tracking-[-0.02em] text-(--text-primary)"
          >{{ heading() }}</span
        >
      </h2>
      <p
        class="mt-4 max-w-[38em] text-t-16 leading-relaxed text-(--text-secondary)"
        data-testid="modules-lead"
      >
        {{ lead() }}
        @if (sharedLine(); as line) {
          {{ line }}
        }
        <aec-product-relation-help />
      </p>
    </div>
    <ul role="list" [class]="gridClass" [attr.data-columns]="columns()" data-testid="modules-grid">
      @for (module of modules(); track module.id) {
        <li class="group/card">
          <a
            aecCard
            interactive
            [routerLink]="['/products', module.slug]"
            class="grid h-full grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-4 p-6 no-underline"
          >
            <aec-logo-or-initial
              [claimStatus]="'server-filtered'"
              [src]="module.logo_url"
              [name]="module.name"
              alt=""
              size="sm"
            />
            <span class="min-w-0">
              <span
                class="block font-display text-t-20 leading-tight font-semibold break-words text-(--text-primary) transition-colors group-hover/card:text-(--accent-primary)"
                >{{ module.name }}</span
              >
              @if (module.vendor; as v) {
                <span
                  class="mt-1 block text-t-13 break-words text-(--text-secondary)"
                  i18n="@@products.detail.extensions.byline"
                  >by {{ v.name }}</span
                >
              }
              <aec-rating-summary
                class="mt-2 flex"
                variant="inline"
                [ratingOverall]="module.rating_overall_avg"
                [reviewCount]="module.review_count"
              />
            </span>
            <span
              class="grid size-8 place-items-center rounded-full bg-(--surface-sunken) text-(--text-secondary) transition-colors group-hover/card:text-(--text-primary)"
              aria-hidden="true"
            >
              <aec-icon name="arrow-right" decorative [size]="4" />
            </span>
          </a>
        </li>
      }
    </ul>
  `,
})
export class ProductModulesSection {
  /** The page product's name: the product every listed module runs on. */
  readonly productName = input.required<string>();
  readonly modules = input.required<readonly ProductListItem[]>();
  /** The platform's own list (`data_objects_held` on the platform page). */
  readonly shared = input<readonly IntegrationTerm[]>([]);
  protected readonly gridClass = CARD_GRID_CLASS;

  /** The Extensions grid's rule (ruling 35): one or two tiles share the row equally. */
  protected readonly columns = computed<1 | 2 | 3>(() => {
    const n = this.modules().length;
    return n <= 2 ? (Math.max(n, 1) as 1 | 2) : 3;
  });

  protected readonly heading = computed(() => {
    const name = this.productName();
    return $localize`:@@products.detail.body.modules.heading:Products on ${name}:name:`;
  });

  protected readonly lead = computed(() => {
    const name = this.productName();
    return $localize`:@@products.detail.body.modules.lead:Products sold as part of ${name}:name:. Each one works in the same account, on the same projects.`;
  });

  /** "They all share {names}." when the product has a shared list, else `null`. */
  protected readonly sharedLine = computed(() => {
    const terms = this.shared();
    if (terms.length === 0) return null;
    const names = sharedDataNames(terms);
    return $localize`:@@products.detail.body.modules.shares:They all share ${names}:NAMES:.`;
  });
}
