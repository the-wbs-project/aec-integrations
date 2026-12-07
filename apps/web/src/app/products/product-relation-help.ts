import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';

/**
 * AECI-2380 (`STAGE_1_5_SPEC.md` section 14.14): the product page's links into the help
 * page that explains "Built within", "Part of", "Products on" and "Through".
 *
 * The path and both fragments live here once, so the four relation surfaces and the
 * Through lane cannot point at different places. `product-relation-help.component.spec.ts`
 * fails when the page moves or a heading is renamed, because a fragment that no longer
 * matches a heading id lands the reader at the top of the page with no error.
 */
export const RELATION_HELP_PATH = '/docs/getting-started/extensions-and-modules';

/** The heading id of "Two kinds of link, and one case we do not link". */
export const RELATION_HELP_LINKS_FRAGMENT = 'two-kinds-of-link-and-one-case-we-do-not-link';

/** The heading id of 'Integrations "Through" a platform'. */
export const RELATION_HELP_THROUGH_FRAGMENT = 'integrations-through-a-platform';

/**
 * The Link Treatment Rule's in-text recipe (`DESIGN.md`): accent with a permanent
 * underline, the hover colour restated, a focus outline. No size or weight of its own,
 * so the link inherits the sentence it sits in. Whole class names.
 */
export const RELATION_HELP_LINK_CLASS =
  'text-(--accent-primary) underline underline-offset-2 hover:text-(--accent-primary-hover) ' +
  'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-(--accent-primary)';

/**
 * "Read how we link products." One sentence with an in-text link, for "Built within",
 * "Part of", "Products on" and "Products built within". The same words on all four, so
 * the four relations behave alike (the Same-Behavior Rule).
 *
 * It renders only the sentence, as inline content. The host decides the paragraph: the
 * two sidebar cards give it a muted 13px help line, and the two body sections append it
 * to their lead paragraph. The link stays in the tab: a public page linking to another
 * public page is a destination (the Link Treatment Rule).
 *
 * Anchor reference: the "Part of" card's own "See {platform}'s integrations." line,
 * which already puts an in-text link at the end of a muted help sentence. No new anchor
 * site: Faire, as for the cards it sits in.
 */
@Component({
  selector: 'aec-product-relation-help',
  imports: [RouterLink],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { 'data-testid': 'relation-help' },
  template: `<ng-container i18n="@@products.detail.relationHelp"
    >Read
    <a [routerLink]="path" [fragment]="fragment" [class]="linkClass">how we link products</a
    >.</ng-container
  >`,
})
export class ProductRelationHelp {
  protected readonly path = RELATION_HELP_PATH;
  protected readonly fragment = RELATION_HELP_LINKS_FRAGMENT;
  protected readonly linkClass = RELATION_HELP_LINK_CLASS;
}
