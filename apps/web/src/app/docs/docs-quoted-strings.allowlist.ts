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
  | 'email'
  /**
   * A label of a screen built in a sibling PR of the same batch, not yet on this
   * branch. The redundancy test fails once that PR merges: remove the entry then.
   */
  | 'pending';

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
  // AECI-2455: the Change product dialog's labels (§4.9.10). The dialog is AECI-2453,
  // built in parallel on batch/aeci-2445-integration-move. Remove all seven when it merges.
  { text: 'Change product', reason: 'pending' },
  { text: 'Claim and move', reason: 'pending' },
  { text: 'Move it', reason: 'pending' },
  { text: 'Stays', reason: 'pending' },
  { text: 'Is cleared', reason: 'pending' },
  { text: 'Moves to the new product', reason: 'pending' },
  { text: 'Move another from (product)', reason: 'pending' },
];

/**
 * AECI-2441: quoted labels that no longer match the UI today. Each is a real
 * finding: the page should be updated (and the entry removed) in a follow-up.
 * Listed so the spec landed green; do not add to this group.
 */
export const KNOWN_STALE: readonly AllowedQuote[] = [];

/**
 * AECI-2441: bold lead-ins that are the page's own words, by page (path under
 * `src/content/docs`). A lead-in is a bold span that ends in its own
 * punctuation and opens a paragraph or a list item. The spec checks every
 * lead-in as a label, because some are (`- **Published.**`). An entry here
 * excuses one lead-in on one page. Never list a label: a renamed label is
 * fixed on the help page.
 *
 * The spec fails on an entry whose page no longer has that lead-in, and on one
 * the source now vouches for.
 */
export const PROSE_LEAD_INS: Readonly<Record<string, readonly string[]>> = {
  'account/signing-in.md': [
    'The email has not arrived',
    '"Sign-in didn\'t go through" after Microsoft, LinkedIn or Google',
    'Your work Microsoft account is blocked',
    '"Sign-in didn\'t go through" after an emailed link',
    'You opened the link in a different browser',
    '"We could not add you to this team" when you accept a vendor seat invite',
  ],
  'getting-started/extensions-and-modules.md': [
    'Extension',
    'Module',
    'Member',
    'Where the rows come from',
    'Connector products',
    'Integrations a connector delivers',
    'The data a module holds',
    'An example',
    'An integration that does not appear',
    'Rows recorded on another module',
    'An example with a connector',
    "Each row opens the integration's own page",
    'The data does not match',
    'It moves only shared data',
    'The module has its own integration with that product',
    'The other product is in the same family',
    'It was retired',
    'A vendor removed it from its product',
    'A product it touches is hidden',
  ],
  'getting-started/reading-an-integration-page.md': [
    'Who keeps the page up to date',
    'Basic and Detailed',
    'A Sync Service card',
  ],
  'reviewers/requests-and-corrections.md': ['If a vendor maintains the listing'],
  'trust/agreement-states.md': [
    'Not a test by us',
    'Not a vote by us',
    'Not set by a plan',
    'Not in search',
  ],
  'trust/how-ranking-works.md': [
    'First, how well a listing matches what you typed',
    'Second, when listings match about equally well, completeness decides',
  ],
  'vendors/_index.md': [
    'Removing a data flow someone else has answered',
    'Conversations on a change request',
    'Adding a catalog match',
  ],
  'vendors/change-history.md': ['What it was about', 'When'],
  'vendors/checklists.md': ['Company details', 'A product', "A product's integration list"],
  'vendors/claiming-your-listing.md': [
    "If your company's team accepts it",
    'If we cannot approve it',
  ],
  'vendors/confirming-integration-data.md': [
    'When you say Yes and the other company has not answered',
    'When you say No',
    'When the two companies disagree for 7 days',
    'When your Yes is 12 months old',
  ],
  'vendors/connector-vendors.md': [
    'If your company owns integrations and sells them',
    'Before you add one',
    'How to object',
  ],
  'vendors/editing-profile-and-products.md': [
    'Before you save',
    'A product no longer part of a platform',
    'The "Part of" link',
  ],
  'vendors/owning-an-integration.md': [
    'If your Sync Service delivers an integration that is recorded under another company or under none',
    'If your company offers an integration but is not recorded as the owner',
    'Connector types',
    'A field on an integration',
    'A corrected and locked field',
    'A logo',
    'A seat',
    'One detail under review',
    'A whole listing',
    'Already listed',
  ],
  'vendors/plans.md': ['Integrations page and API docs links', 'Search engine notice'],
  'vendors/your-seat.md': ['An approved claim', 'An invitation from a colleague'],
};
