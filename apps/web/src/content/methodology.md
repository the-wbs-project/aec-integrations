---
title: How we research listings
last_updated: December 8, 2026
---

AEC Integrations is an independent directory of the software integrations that architecture, engineering, and construction teams depend on. This page sets out how the catalog is built: what we list, where the data comes from, what confirmation does and does not mean here, and how to challenge anything on the site. It describes how the site works today, and the standards we hold ourselves to.

## What we list, and why

We catalog software products used in AEC work, the vendors behind them, and the integrations between them. A product is listed when it is relevant to the industry and we can describe it from public sources. Inclusion is an editorial decision, and it is never bought. A listing is not an endorsement of the product by us, or of us by the vendor. Some vendors have claimed their listing or pay for a plan. The [Plans](/docs/vendors/plans) page says what a plan includes.

We classify every product four ways: what the software does, who uses it, which project phases it supports, and which specialty trades it serves. Each of the four draws on a fixed set of terms we maintain rather than free-form tags, so similar products can be compared consistently. [How listings are classified](/docs/getting-started/taxonomy) shows the terms in use.

An integration appears only when both products at its ends are listed here. An entry naming a product we had never assessed would be a claim we could not stand behind. If an integration you rely on is missing, tell us.

We record each integration once, between the two products at its ends. A product that runs inside a larger product's account, such as a module of Procore, can also show the larger product's integrations that move data it holds. They sit in their own group, titled "Through" and the larger product's name, and they never count toward the module's integrations. Integrations a connector delivers sit in that group too, under "Via" and the connector's name. [Extensions, modules and shared integrations](/docs/getting-started/extensions-and-modules) explains when a row appears there.

## Where the data comes from

Our catalog data is compiled from publicly available sources: vendor documentation, public API and developer references, public integration directories and marketplaces, and vendor websites. We curate that material into the classification above. That is how every listing starts. An integration can then pass to the vendor that offers it, as the section on ownership below explains.

Curation happens in a separate review application, not on the live site. A curator reviews a record there and publishes it deliberately. Nothing we research reaches the public catalog on its own. Each publication is written in one step together with an audit record, so the catalog is never left half-updated and the change is logged.

Integrations are recorded in a set shape rather than as prose. Each one names the two products, the mechanism that connects them, and the direction data moves. The mechanism is one of seven: native, API, webhook, marketplace app, iPaaS (an integration platform such as Zapier or Workato, run by a third company), partner, or integrator.

Underneath sits the smallest unit we work in, a claim: one kind of data, moving one direction, through one integration. Recording integrations this way is what makes them comparable across vendors, and it is what lets a vendor confirm or dispute one specific detail instead of a whole page.

We do not warrant that a listing is complete, current, or free of error. Public sources change, and they are sometimes wrong themselves. The correction route below is the remedy, and we use it ourselves.

## What confirmation means

Confirmation tells you who has confirmed a specific claim. It does not rate the quality of an integration.

Every claim carries one of five states. The first column is the label the page shows. The first state has two labels.

| What you see | What it means |
| --- | --- |
| Listed by AEC Integrations | AEC Integrations recorded this from public sources. Neither company has confirmed it yet. |
| A company says no | The same state, but one of the companies has said it is not accurate. Nobody has confirmed it. The page does not name the company or give its reason. |
| Confirmed by [company name] | One of the two companies has confirmed this claim. The other has not answered yet. |
| Confirmed by [company name], which offers this integration | The integration runs through a Sync Service, and the company that offers it has confirmed this claim. It built and runs the integration, so it is the company that answers. |
| Confirmed by both companies | Both companies have independently confirmed this claim. |
| Companies disagree | The two companies disagree about this. We show both answers and do not take sides. |

[Agreement states](/docs/trust/agreement-states) shows how to read each label on an integration page.

Two rules govern that table.

**Our own entry never counts as a confirmation.** We record the claim, and our own record is excluded from the count. We can be the only voice on a claim. We can never produce a disagreement on our own.

**"Confirmed by both companies" means two different companies.** One company sometimes owns the products at both ends of an integration. The state is computed from distinct vendor identities, so a vendor cannot confirm both sides of its own integration and have it read as independent agreement.

**A Sync Service answers for its own integrations.** A Sync Service is a product that sells, runs and supports a fixed list of finished integrations between two other companies' products. On those integrations the two companies at the ends do not answer, because neither of them built or runs it. Once the company that offers the integration has claimed it, that company confirms, corrects and removes its claims. Its confirmation reads "Confirmed by [company name], which offers this integration". It never reads "Confirmed by both companies". Until it answers, a claim reads "Listed by AEC Integrations", and the full label says that the company offering the integration has not confirmed it yet. When it says a claim is wrong, it removes the claim from the page rather than marking it disputed, because it maintains the listing.

**Where this stands today.** Confirming a claim needs an approved vendor account, and so does owning an integration. Vendor accounts opened in September 2026, so most claims and integrations are still recorded by AEC Integrations, and you will see "Listed by AEC Integrations" nearly everywhere. We would rather label that plainly than imply an endorsement nobody has given.

**Who maintains a page** is a separate marker, and it is easy to confuse with confirmation. Every page has an "About this listing" panel, and its first line says who maintains the page. It reads "AEC Integrations maintained" until a vendor acts on the record through its own account. Then it reads "Vendor maintained". On a product or vendor page, the company edited it, so the words on the page are theirs rather than ours. On an integration page, a vendor at one end has claimed it, edited it, confirmed one of its claims, or added its own links. The marker does not say which vendor owns the integration. The "Offered by" line does that. A date appears with the marker on product and vendor pages only where a person actually touched the record, and the wording says which person: we write "Reviewed" when we re-checked it, and "Updated" when a vendor acted on it. On an integration page the date sits on each integration instead, as "Last checked". Most records carry no date at all, because nobody has been back to them yet. We will not manufacture one from a bulk update, and a routine catalog sync on our side never stamps a date onto a record a vendor maintains.

**Who wrote a group of fields** is a line in the same panel, named for its group, such as "How teams use it" or "Data it holds". "Maintained by (vendor) · updated (date)" means that vendor wrote those fields and last changed them on that date. They publish without review by us, and the line does not mean we checked them. "Maintained by (vendor) until (date)" means the vendor wrote them and its plan for that product ended on that date, so they stay as the vendor left them. "Corrected by AEC Integrations on (date)" names a value we corrected ourselves, followed by a link to our source when we recorded one. "Removed by AEC Integrations on (date)" names a value we removed. Pressing "Looks right" in a vendor account, and our own catalog updates, never move these dates.

## Who owns an integration

An integration belongs to the vendor that offers it: the company a customer buys it from or gets it from. The integration page names that vendor on its "Offered by" line. Usually it is the vendor of one of the two products. Sometimes it is a third company that sells a connector between them. A connector is one of two kinds. On an integration platform, the customer builds the connection from a catalog of apps. A Sync Service sells, runs and supports a fixed list of finished pairs.

We seeded the catalog. Most integrations here were first recorded by us from public sources, and until an owner claims one, we keep it up to date from our own research. Owning an integration and confirming its claims are separate things. The owner keeps the integration's details. The vendors at both ends still confirm or dispute its claims, as described above.

**Claiming an integration.** The vendor named as the owner can claim the integration from its vendor account. There is no approval step, because the ownership is already on record. If no owner is on record, a vendor at one end can tell us it offers the integration, and we decide. Once an integration is claimed, the updates we publish from our research stop reaching it: not its details, not its owner, and not the claims recorded under it. The owner edits its details from then on, and each edit goes live without review by us. The vendor at the other end is told when an integration on its product is added, claimed, edited, moved, retired, or restored.

**Each side's own links.** The vendor at each end can add its own listing and documentation links to an integration, whoever owns it. The page shows them beside the other side's. They are that vendor's links, and adding them gives it no say over the integration.

**Contests.** A vendor at either end of an integration that does not own it can contest one detail. It names the detail, the value it believes is right, and its reason. Who decides depends on the integration:

- If the owner has claimed it, the owner decides.
- If it has not been claimed, we decide.
- A contest about who owns the integration always comes to us, even after a claim, because an owner cannot fairly rule on its own ownership.

A contest stays with whoever was deciding when it was sent. A contest is a request, not a change. While one is open, the page keeps showing the value on record and does not say a contest exists. An accepted contest changes the page. When we accept one on an integration nobody has claimed, the change usually arrives with our next catalog update. A declined contest changes nothing, and the vendor that sent it is told.

**Asking us to review an owner's decision.** When the owner declines a contest, the vendor that sent it has 30 days to ask us to review it. It can also ask once the owner has left the contest unanswered for 30 days, and then it has 30 days more. The owner can reply once, within 14 days. We read both sides and say which one we agree with. Our answer is advice. We do not change the integration, because the owner keeps its details, and the value on record stays unless the owner changes it. When we agree with the owner, that vendor cannot contest the same detail again for 90 days, unless its value changes. Nothing about a review is public.

**Retiring is not deleting.** An owner that stops offering an integration can retire it. A retired integration is taken off the public site, out of search, and out of the counts on product pages. Nothing is deleted. The owner can restore it later, and it comes back as it was, with its claims and confirmations. Open contests on it close when it is retired, and restoring it does not reopen them. AEC Integrations can also retire an integration a vendor holds, to take a false or abusive listing off the public site. That retire is recorded in our audit log with a reason, and only we can restore it. Deleting is different: we delete an integration only when its record was wrong or a product at one end is gone, and today our catalog tools refuse to delete an integration a vendor holds.

**Integrations a vendor adds.** A vendor can also add an integration it offers for one of its own products. It belongs to that vendor and is claimed from the moment it is added, and it goes live without review by us. We did not research it, and its page says "Added by the vendor" beside the "Offered by" line. If we already list an integration that looks the same, the vendor is told, but it is not stopped. Our catalog updates will not add a second copy of an integration a vendor holds.

**Integrations delivered through a connector.** Where a third-party connector product carries the data, the vendor that offers the integration can claim it, edit its details, retire and restore it, and decide contests on it. It cannot change how the integration is delivered. When the connector is a Sync Service, the vendor that offers the integration also maintains its data rows once it has claimed it: it confirms, adds, changes and removes them. When the connector is an integration platform, nobody confirms its data rows, and we keep the rows we recorded. A Sync Service can add the integrations it delivers, between any two products on the site, and the vendors of both products are told. A Sync Service can also move an integration it delivers to another product, for example from a module to the platform the module is part of. The vendors of the products at both ends, before and after the move, are told, and the old page address sends readers to the new one. A move cannot get around a removal. An integration cannot be moved while a vendor's removal of it stands, and no integration can be moved onto two products where a vendor's removal of that Sync Service's integration between them stands. No other vendor can add one of these integrations, and no vendor can put its own links on one. We record the rest, and the links stay as we recorded them. If a vendor added its own links before we recorded the integration as connector-delivered, those links are no longer shown. A vendor that thinks one is wrong can tell us through the correction route below.

**When a product's vendor objects to a Sync Service integration.** On an integration a Sync Service delivers, the vendor of either product can remove it from its product, even when the listing is accurate. We do not guarantee that an integration a third company delivers stays listed. The vendor must choose its reason from a fixed list, and we record the reason and the time. The removal takes effect at once, and we do not check it first. The page shows nothing about it. The Sync Service is told at once, with the vendor's reason and how to object. It cannot restore the integration or add it again. The vendor that removed it can bring it back by withdrawing the removal. If both vendors remove it, both must withdraw. The Sync Service can object to us on three grounds only: the removal came from an account that should not have had access, it named the wrong product, or its reason is plainly false on its face. We answer an objection within five business days of receiving it. We may also end a removal where the vendor's claim ends or is suspended, or where the law requires it. We tell both vendors why. The [Listing Accuracy Policy](/legal/listing-accuracy) sets this out. Either vendor can also tell us the integration is not offered. It stays listed while we check, and if we confirm it, we take it off the site within five business days. And either vendor can report one wrong data row. The Sync Service decides that report once it has claimed the integration, and we decide it before then. Our review of a Sync Service's decision is advice, and the Sync Service decides the listing of that data row. A correction request with a public source still applies to a data row. Once the Sync Service has claimed the integration, it maintains the data rows. If a public source we can verify shows one is wrong, we correct it or remove it from the site within five business days. The rest of the integration stays listed. We tell the Sync Service why, and it cannot undo the correction. None of this applies to integrations through an integration platform, or to integrations a vendor builds itself.

## No pay-for-placement

Payment never changes the order in which products are listed or returned in search. A paid plan lets a vendor edit more of its own listing, such as the trades, audiences and phases tagged on its product, which can help it match more searches and appear on more category pages. There is no sponsored placement, no promoted tier, and no arrangement under which a payment moves a product up. [How ranking works](/docs/trust/how-ranking-works) names what does decide the order.

Every claimed vendor can edit its company details and its products' description, website, logo and categories, on any plan. So a product's description may be in the vendor's own words. These details feed search, and no payment is needed to edit them. A product that is part of a larger product, and the larger product itself, carry a list of the data they hold. Every claimed vendor can edit that list too, on any plan. It decides which of the larger product's integrations a module's page shows. It feeds neither search nor any order. Every claimed vendor can also confirm or dispute the data its integrations move, on any plan. A Managed plan affects one further thing, and this is the complete list:

- which other product details a vendor may edit.

Every claimed vendor, on any plan, can also post a public reply to a review of its product. A reply puts a vendor's own words in front of a reader, so it is worth being exact about the limits. A reply shows only after we approve it, sits under the review it answers, and is labeled as the vendor's. The current state of an integration is always shown in full, to everyone, including whether the two vendors agree or disagree. Readers are never asked to pay, to sign in, or to be identified.

A vendor on Managed can also write the "How teams use it" section of its product pages. That text publishes without review by us. When the vendor wrote it, the page's "About this listing" panel says "Maintained by", the vendor's name and the date.

A vendor plan never affects the order in which products are listed or returned in search, whether a review is published or removed, or whether a listing exists at all.

A vendor's reply to a review never affects ranking. It does not change the review, its rating, or the order of anything in search or in any listing.

We hold ourselves to this with a test rather than a promise. The set of things a vendor plan can unlock is checked automatically against the set of signals that order search results, and the build fails if any item appears in both.

## Reviews

We do not review products ourselves.

Reviewers are asked to write about software they have used, and to score it on two separate measures: how well the product works, and what onboarding was like. Those answer different questions, and averaging them into one number hides the part that varies most between products.

Every review is moderated before publication against our [Review Guidelines](/legal/review-guidelines). A published review is the opinion of the person who wrote it. It is not a statement of fact by us, and it is not our endorsement. We show no rating at all until a product has at least five approved reviews, because an average drawn from one or two is noise presented as signal.

## Corrections and disputes

Anyone, vendors included, can challenge anything on this site. There is no charge for a correction, and there never will be.

Every product and vendor listing carries two routes: a way to suggest a correction, and a way to claim the listing or request access to one a colleague already manages. Neither requires an account.

When you send a correction, tell us what is wrong and what it should say, with a public source where you have one. We check it against public sources and update the listing where the evidence supports it. We may decline or hold a request we cannot verify.

An integration its owner has claimed is kept by that owner, and our catalog updates no longer reach it. A vendor at either end can contest it, as described above. Anyone else can send us the correction. We will share it with the owner, who decides whether to change it.

We correct factual errors, and we remove listings for companies and products that no longer exist. We will not remove an accurate listing because a vendor would prefer not to be listed. The one exception is a Sync Service integration, which the vendor of either product can remove from its product, as described above. That independence is the point of the directory.

When we remove a listing, we hide it. A hidden listing is off the public site and out of search, but its data is kept, so we can put it back exactly as it was. While we check a complaint about one detail on a listing a vendor holds, we can hide just that detail, and the page shows "Under review" in its place. Hiding is an interim step while we verify, not a finding that the listing or the value is false.

The [Listing Accuracy Policy](/legal/listing-accuracy) and the [Review Guidelines](/legal/review-guidelines) set out the detail. Both are pre-launch drafts, not yet in force, and each says so at the top. This page describes the practice they will formalize.

## Who is responsible

AEC Integrations is built and maintained by The WBS Project, which operates the site and is accountable for what is on it.

Corrections, questions, disputes, and reports about a specific review reach us at [support@aecintegrations.com](mailto:support@aecintegrations.com), or through the [contact page](/contact).
