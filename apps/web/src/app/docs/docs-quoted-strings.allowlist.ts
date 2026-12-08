/**
 * AECI-2441: strings the help pages quote in **bold** or "double quotes" that
 * are not UI text the source can vouch for. Read by
 * `docs-quoted-strings.spec.ts`; see its header for the rules.
 *
 * An entry matches its text on every live help page. Add one only when the
 * span is not a UI label, or is a UI label the corpus cannot assemble (the UI
 * builds it from parts in separate elements). Give it the closest reason. A
 * renamed label never goes here: fix the help page in the same PR
 * (`docs/HELP_IMPACT_REVIEW.md`).
 *
 * The spec fails on an entry that no page quotes any more, so remove an entry
 * when its page stops quoting it.
 */

export type QuotedStringReason =
  /** A product, company or other proper name, or an example built from one. */
  | 'name'
  /** An example value standing in a real label's interpolation. */
  | 'example'
  /** A phrase the page emphasises or defines, not a label on screen. */
  | 'emphasis'
  /** Words a buyer or a listing might use, quoted as an illustration. */
  | 'illustration'
  /** A real label the UI assembles from parts the corpus holds separately. */
  | 'composed'
  /** A real label the page shortens or names loosely. */
  | 'shorthand'
  /** Text outside this repository: a bank statement, a third-party screen. */
  | 'external'
  /** An email or notification named by its subject or kind, not quoted verbatim. */
  | 'email';

export interface AllowedQuote {
  readonly text: string;
  readonly reason: QuotedStringReason;
}

export const ALLOWED_QUOTES: readonly AllowedQuote[] = [
  // Sources panel: the company name and the stance are separate elements.
  { text: '(Company) confirms this', reason: 'composed' },
  { text: '(Company) says this is not accurate', reason: 'composed' },
  // Provenance line: the label and the state are separate elements.
  { text: 'About this listing: AEC Integrations maintained', reason: 'composed' },
  // Field caption: `${label}: Maintained by ${vendors}`, quoted with an example label.
  { text: 'Data it holds: Maintained by', reason: 'composed' },
  { text: 'Data it holds: Corrected by AEC Integrations on', reason: 'composed' },
  { text: 'How teams use it: Maintained by', reason: 'composed' },
  // Maintenance marker: the state and the dated clause are separate strings.
  { text: 'Vendor maintained · Updated', reason: 'composed' },
  { text: 'Vendor maintained · Updated (date)', reason: 'composed' },
  // The caption reads "Maintained by (company) · updated (date)".
  { text: 'Maintained by (company)', reason: 'shorthand' },
  // The home row reads "Most viewed, last 30 days".
  { text: 'Most viewed', reason: 'shorthand' },
  // The reach line goes on: "in the AEC Integrations catalog".
  { text: 'Connects N products', reason: 'shorthand' },
  { text: 'Syncs N products', reason: 'shorthand' },
  // The overview item reads "And N more products with ...".
  { text: 'And N more', reason: 'shorthand' },
  // The button reads "Restore integration".
  { text: 'Restore', reason: 'shorthand' },
  // Billing status `Ended, ${reason}` with an example reason.
  { text: 'Ended, released', reason: 'example' },
  { text: 'Ended, lapsed', reason: 'example' },
  // Relation labels quoted with a real product name.
  { text: 'Built within Autodesk Revit', reason: 'name' },
  { text: 'Products built within Autodesk Revit', reason: 'name' },
  { text: 'Through Procore', reason: 'name' },
  { text: 'Via Rivets Sync', reason: 'name' },
  { text: 'On Procore Project Financials', reason: 'name' },
  // reading-an-integration-page.md names the parts of the page.
  { text: 'The heading', reason: 'emphasis' },
  { text: 'The chips', reason: 'emphasis' },
  { text: 'The data lists', reason: 'emphasis' },
  { text: 'The i button', reason: 'emphasis' },
  { text: 'The links', reason: 'emphasis' },
  // how-ranking-works.md names the wheel.
  { text: 'The integrations wheel', reason: 'emphasis' },
  // editing-profile-and-products.md list lead-ins.
  { text: 'On a product that is part of a platform', reason: 'emphasis' },
  { text: 'On the platform', reason: 'emphasis' },
  { text: 'On both', reason: 'emphasis' },
  { text: 'No line', reason: 'emphasis' },
  // your-seat.md list lead-in.
  { text: 'AEC Integrations adds one', reason: 'emphasis' },
  // agreement-states.md: the word as the labels use it.
  { text: 'Confirmed', reason: 'emphasis' },
  // A buyer's question.
  { text: 'what software understands my work', reason: 'illustration' },
  // Comparison wording a listing never uses.
  { text: 'a lighter alternative to', reason: 'illustration' },
  // An example type of data.
  { text: 'RFIs', reason: 'illustration' },
  // A control the portal deliberately does not have.
  { text: 'mark as read', reason: 'illustration' },
  // The card statement descriptor, set in Stripe.
  { text: 'THE WBS PROJECT', reason: 'external' },
  // Names the "Managed ended for a product" email.
  { text: 'Managed ended', reason: 'email' },
];

/**
 * AECI-2441: quoted labels that no longer match the UI today. Each is a real
 * finding: the page should be updated (and the entry removed) in a follow-up.
 * Listed so the spec landed green; do not add to this group.
 */
export const KNOWN_STALE: readonly AllowedQuote[] = [];
