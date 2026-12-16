---
title: Owning an integration
description: How the company that offers an integration claims it, edits it, adds its links, moves it to another product, retires it, and adds new ones.
section: vendors
order: 8
last_updated: December 16, 2026
---

An integration belongs to the company that offers it: whoever a customer buys it from or gets it from. The public integration page names that company on its "Offered by" line. AEC Integrations recorded most integrations from public sources to start the catalog. This page is for the company that owns one.

Everything here needs a seat on your company's vendor account ([Your seat](/docs/vendors/your-seat)). None of it affects where anything ranks. None of it depends on your plan: it all works on Free, including on an integration delivered through a connector ([For connector vendors](/docs/vendors/connector-vendors)).

## Find your integrations

Open the vendor portal, choose one of your products, and open its Integrations tab. Each row shows the other product, a line saying what is shared, and a status such as "Ready to claim", "No owner yet" or "All up to date". When you have more than one integration with the same product, they sit under that product's name, closed. Choose the name to show them. Any search or filter opens every group. Open a row to reach that integration's own page. Its **Overview** section has the full ownership detail, in an "Ownership" group:

| What Overview says | What it means |
| --- | --- |
| Owner: your company, with **Claim this integration** | Your company is recorded as the owner, and AEC Integrations still maintains it. |
| Owner: your company (you), with a pencil on every row | You own it and have claimed it. |
| The page says you retired it, with **Restore integration** in Settings | You retired it. It is off the public site. |
| The page says AEC Integrations retired it, with no Restore button | AEC Integrations retired it. It is off the public site, and only AEC Integrations can bring it back. |
| Owner: another company's name | Another company owns it. You can request a change, but not edit it. |
| Owner: "Not recorded yet", with **Ask to be recorded as the owner** | Nobody is recorded as the owner. |
| Owner: your company, with a note that it runs through a connector | A connector product carries the data. You can claim it on any plan. When the connector is a Sync Service, you also confirm and maintain its data rows after the claim. See [For connector vendors](/docs/vendors/connector-vendors). |

## Claim an integration

Open the Owner row on the integration's page and choose **Claim this integration**. There is no approval step, because your company is already recorded as the owner.

Once you claim it:

- AEC Integrations' catalog updates stop reaching the integration. That covers its details, its owner, and the data shared under it.
- You can edit its details, and your edits go live.
- The company that makes the other product is told that you claimed it.
- Change requests sent after the claim about its details come to you, on the integration's own page under Change requests. Ones sent before the claim stay with AEC Integrations. On an integration delivered through a connector, a request about its type always goes to AEC Integrations.
- The public page's "About this listing" panel marks it "Vendor maintained". Once you edit it, the same panel also reads "Maintained by" your company and the date of your last change.

A claim cannot be undone from the portal. The only way an integration leaves its owner is an AEC Integrations decision on a request about who owns it.

**If your Sync Service delivers an integration that is recorded under another company or under none,** it is listed under **Pairs recorded under another company** on your Sync Service's Integrations tab. Choose **Ask AEC Integrations to record us as the company that offers this** there. [For connector vendors](/docs/vendors/connector-vendors) has the details.

**If your company offers an integration but is not recorded as the owner,** open the Owner row and choose **Ask to be recorded as the owner**. If someone else already holds that row, choose **Request a correction** and pick Owner. AEC Integrations reviews it. If it is accepted, your company is recorded as the owner and the integration is claimed for you in the same step. This works the same way on an integration delivered through a connector.

## Say an integration is not yours

If the Owner row names your company but you do not offer the integration, choose **Not ours?**. You can do this only while AEC Integrations still maintains the row and you have not claimed it. On the integration page, pick who does offer it, or "Someone else, or we don't know". On the product page's list, choose "Someone else, or we don't know" and name the vendor in your reason. Always give a reason. AEC Integrations decides. While it reviews, you can withdraw the request. If it agrees, the listing changes at its next catalog update. Until then your company stays recorded as the owner.

## Edit its details

Once you have claimed an integration, its page shows a pencil beside every detail you can change: name, description, how you get it, connection name, release stage, pricing, pricing page, listing page, and documentation. Choose the pencil to edit that one field in place, then save. Name and how you get it cannot be left empty. AEC Integrations never overwrites the pricing page you set. On the public integration page, the price links to your pricing page, or reads "See pricing" when no price is listed.

Changes go live on the public integration page as soon as you save. There is no review step. The company that makes the other product is told which fields you changed.

Two things are not edited here:

- **The owner.** Who owns an integration is AEC Integrations' decision, through a request on the Owner field.
- **Connector types.** An integration cannot be switched to a connector-delivered type from this page.
- **The two products.** To change one of them, move the integration. See [Move it to another product](/docs/vendors/owning-an-integration#move-it-to-another-product).

An edit does not close any open change request. If you change a field that someone has asked about, the request stays open until it is decided.

## Add your own links

The integration's page has an **Integration links** section with a group for each of your products, headed "Your product". Add where customers get it and the setup guide there, whether or not your company owns the integration. The public page shows them beside the other side's. Use the pencil in your group. A link must start with https://.

Your links are yours. Adding them gives your company no say over the integration's other details, and the other side cannot change them.

## Retire or restore it

If an integration is only on the wrong product, do not retire it. [Move it](/docs/vendors/owning-an-integration#move-it-to-another-product) instead. Retiring it and adding it again would lose its data flows, its links and every answer on it.

If your company stops offering an integration you have claimed, open its **Settings** section and choose **Retire integration**. The page asks "Retire it now?" first; only "Yes, retire it" sends.

When you retire an integration:

- It leaves the public site and search, and it stops counting on both products.
- Nothing is deleted. Its shared data and answers are kept.
- The company that makes the other product is told, and can still see it in its portal, marked retired.
- Any open change request on it is closed as withdrawn, and its sender is told.
- Nobody can edit it, add or answer for data, add links, or request a change while it is retired.

Choose **Restore integration** in Settings to put it back. It returns as it was. Requests closed by the retire stay closed.

AEC Integrations can also retire an integration your company holds, to take a false or abusive listing off the public site. Your company and the company that makes the other product are told. The notice to your company includes the reason AEC Integrations gave, and you find it in **Messages**. Settings then says "Retired by AEC Integrations", with no Restore button, because only AEC Integrations can restore that retire. Nothing is deleted.

On an integration a Sync Service delivers, the vendor of either product can also remove it from its product, even when the listing is accurate. That is not a retire, and **Restore** does not undo it. **Messages** says who removed it, the reason it gave from a fixed list, and when. It returns if that vendor withdraws the removal. You can object to AEC Integrations from **Messages** on three grounds only: the removal came from an account that should not have had access, it named the wrong product, or its reason is plainly false on its face. AEC Integrations answers an objection within five business days of receiving it. It can also end a removal where the vendor's claim ends or is suspended, or where the law requires it, as the [Listing Accuracy Policy](/legal/listing-accuracy) sets out. See [For connector vendors](/docs/vendors/connector-vendors).

## Move it to another product

If an integration your company owns is filed on the wrong product, move it. A common case is an integration filed on a module that belongs on the platform the module is part of. A move keeps the integration and changes one of its two products.

Open the integration's **Settings** section and choose **Change product**, above **Retire integration**. If your company is recorded as the owner but has not claimed the integration yet, you can still move it. The last step then reads **Claim and move**, and the integration is claimed and moved at once.

The dialog has four steps:

1. Pick. Choose which of the two products to change, then find the new product by name. You can change your own product only to another product your company makes. You can change the other product to any product listed on the site.
2. Status check. A list of what we found: who holds the integration, how many data flows it has, what the company that makes the other product has confirmed, open change requests and conversations, links, any removal, and any integration already on record for the new pair of products.
3. Outcome. What the move does, in three lists: "Stays", "Is cleared" and "Moves to the new product".
4. Confirm. The integration before and after, and its name. Choose **Move it**, or **Claim and move**, to send.

The last step also shows the integration's name, so you can fix it in the same move. If the name mentions the product you are replacing, the field already has that product's name swapped for the new one, and a note under it says so. Edit the name as you like before you send. The name changes only if it differs from the one on record, and it cannot be left empty. If AEC Integrations has locked the name, it shows as set by AEC Integrations, and the move keeps it.

If something changes while you are on the last step, for example the other company answers a data flow, nothing is moved. The dialog shows the new outcome instead.

What stays:

- The integration's details, its owner, its data flows and your company's own answers on them.
- Open change requests and conversations.
- Your links, and the other side's links, on the product that does not change.
- A detail AEC Integrations has locked, or is checking.

What moves or is cleared:

- Links on the product being replaced move to the new product when the same company makes both. Otherwise they are deleted, because they belonged to the company that no longer makes a product on the integration.
- Yes and No answers from other companies stay when the old and the new product belong to one platform: a platform and one of its modules, or two modules of the same platform. Otherwise they are cleared. [Confirming integration data](/docs/vendors/confirming-integration-data#when-an-integration-moves-to-another-product) has the details.

After the move:

- The integration's old page address sends readers to its new page.
- It stops counting on the product it left, and counts on the product it joined.
- Every other company whose product the integration names, before or after the move, is told in **Messages**, with what of its own was kept or cleared.
- The dialog links to the integration and to its new public page. If your company holds other integrations on the product it just left, they are listed under "Move another from (product)". Each one opens the dialog on that integration with the same new product already chosen.

Some moves cannot go ahead. The dialog says which, and why:

- A retired integration cannot be moved. Restore it first.
- If an integration is already on record for the new pair of products, the move stops and links to it. A move never makes a second copy.
- An integration a vendor has removed from its product cannot be moved while the removal stands. See [For connector vendors](/docs/vendors/connector-vendors#a-sync-service-moves-an-integration-it-delivers).
- Some moves need AEC Integrations. That is the case for an integration delivered through an integration platform, or through a connector we have not classified yet. It is also the case when the new product belongs to another company and the company leaving has answered a data flow, has a change request open, or has an open conversation on the integration. The dialog then says why, and ends in a request to us instead of the move. See [Ask AEC Integrations to move it](/docs/vendors/owning-an-integration#ask-aec-integrations-to-move-it).

### Ask AEC Integrations to move it

When a move needs AEC Integrations, the same dialog sends us a request:

1. Pick and Status check work as for a move.
2. Outcome says in plain words why AEC Integrations makes this move. You can add a note for us, of up to 2,000 characters. The other company does not see your note.
3. Confirm shows the integration before and after. Choose **Send request**. Nothing moves yet.

The dialog then says "AEC Integrations will move it or tell you why not." We decide and tell you in **Messages**, with our reason if we do not move it.

If your company does not keep an integration up to date, but makes one of its products, you can still say it is on the wrong product. Open the integration's **Settings** section and choose **Report wrong product**. It opens the same dialog, which ends in **Send request** unless the move cannot go ahead at all. If the company that keeps the integration up to date has claimed it, that company is told in **Messages** that you asked, and which two products you named. It does not see your note.

While your request is open:

- The integration's **Settings** section shows it, with the two products and the date you sent it, in place of **Change product** or **Report wrong product**. You cannot start another move of that integration.
- Choose **Withdraw**, then **Withdraw** again to confirm, to take the request back. **Change product** or **Report wrong product** then returns, and you can send a new request later.
- Your company has one open request per integration. If someone else on your team already sent one, the dialog shows that request instead of sending a second.
- **Messages** lists it under "Integrations you asked us to move", with where it stands. Retiring the integration closes the request.

## If AEC Integrations changes something you hold

AEC Integrations can change a record your company holds. When it does, you are told in **Messages** and the notice gives the reason. Other companies' notices do not carry the reason.

- **A field on an integration.** When AEC Integrations accepts a change request that replaces a value you hold, your company is told which field changed and why. You can still edit that field yourself, unless AEC Integrations has also locked it, as the next item describes.
- **A corrected and locked field.** AEC Integrations can correct a fact on your company profile, a product or an integration you hold, such as a phone number, a website or an integration's direction, and lock it. You are told the new value and why. The field then shows "Set by AEC Integrations" with the reason, and you cannot change it. A change request on that field is refused too. When AEC Integrations lifts the lock, you are told, and you can edit the field again. Its value stays as AEC Integrations set it until you change it. While it does, the public page shows "Corrected by AEC Integrations on (date)" beside it, with a link to our source when we recorded one. Your reason notice stays between us: the public line has no reason. Another company on the record, such as the other product's company on an integration, sees that the field is locked and the source, but not the reason.
- **A logo.** If AEC Integrations replaces your company's or a product's logo, you are told why.
- **A seat.** If AEC Integrations removes a seat, the seats that remain are told why. If no seat remains, nobody can be told in the portal.
- **One detail under review.** AEC Integrations can hide one detail on your company, a product or an integration you hold while it checks a source that says the detail is wrong. The public page shows "Under review" in its place. You are told why, and you can still edit the field. Saving a change ends the hide. [If AEC Integrations hides one detail](/docs/vendors/requesting-changes-and-appeals#if-aec-integrations-hides-one-detail) explains what that means.
- **A whole listing.** AEC Integrations can hide your company or a product from the public site while it reviews a complaint or follows an order. [If AEC Integrations hides your listing](/docs/vendors/requesting-changes-and-appeals#if-aec-integrations-hides-your-listing) explains what that means.
- **A product an integration connects.** AEC Integrations can move an integration your company maintains to another product. It does this when a company on the integration asks and cannot make the move itself, or when it finds the integration on the wrong product. You are told in **Messages**, with the reason. The integration keeps its owner, its data flows and your company's answers, and its old page sends readers to the new one. Yes and No answers from other companies are cleared, unless the old and the new product belong to one platform. A company whose product is no longer on the integration loses its open change requests on it. It keeps its answers only when the two products belong to one platform. Links on the product being replaced are deleted, unless the same companies make the new product. Your private conversations with that company about the integration are closed. You can still read them, but nobody can add to them. The other companies on the integration are told it moved, without the reason.

If you disagree, email [support@aecintegrations.com](mailto:support@aecintegrations.com) and quote the notice. We can restore a retired integration, set a logo again, grant a seat again, lift a lock, or put a hidden detail back.

## Add an integration

If an integration your company holds is only on the wrong product, do not add a copy. [Move it](/docs/vendors/owning-an-integration#move-it-to-another-product) instead.

If your company offers an integration that is not listed, choose **Add an integration** at the top of your product's Integrations tab. The integration is added to that product, so open the tab of the product it belongs to. The form has two steps. In the first, find the other product by name. In the second, fill in the same details you can edit once it exists: name, description, how you get it, connection name, direction, listing page, documentation, pricing, pricing page, and release stage. **Change** takes you back to the first step and keeps what you typed.

When you choose the other product, we check for integrations already on record for the two products that could be yours. Any we find are listed at the top of the second step, each with one choice:

- **Claim this one instead.** Your company is recorded as its owner but has not claimed it yet. Claim it rather than add a copy.
- **Open it.** Your company already holds it. This is also the action on a row AEC Integrations retired. Its status line says so. Only AEC Integrations can restore it.
- **Open it to restore.** It is retired, and your company retired it. Its page shows who retired it. You can restore it there.
- **Ask to be recorded as the owner.** Nobody is on file as its owner, and it is live. Its page lets you ask us to record your company. If it is retired, you see **Open it** instead. Only AEC Integrations can restore it.

You can still add yours. The list never stops you.

Either product may be a module, a product that is part of a platform. If it is, the second step names the platform and asks which record the integration is for. An integration filed on the platform also shows on the module's page, under "Through" and the platform's name, when its data matches what the module holds. [Extensions and modules](/docs/getting-started/extensions-and-modules) explains how. Each choice is advice, and nothing stops you from keeping the module:

- When your product is a module, **Add it on (platform) instead** opens the platform's Integrations tab with the form open and the same other product chosen. It shows only when your company holds the platform. **Keep (module)** files it on your product as before.
- When the other product is a module, **Use (platform) instead** makes the platform the other product. **Keep (module)** leaves your choice as it is.

The new integration is owned by your company and claimed from the moment you add it. It goes live without review, its public page says "Added by the vendor", and the company that makes the other product is told. Both products must already be listed. You cannot add one that is delivered through a connector here. A Sync Service adds the integrations it delivers from its own product's tab. See [For connector vendors](/docs/vendors/connector-vendors).

Once you add it, the confirmation links to your integration and to its public page. If another similar integration was added for the same two products while you filled in the form, the confirmation lists it too. If you added a copy anyway, retire the one you added from its page. Then claim the existing one if it is yours, or request a change on it if a detail is wrong. AEC Integrations' catalog updates will not add a second copy of an integration you hold.

### When the other product is not listed

Under the search, choose **Can't find it? Ask us to add it**. Tell us the product's name, the company that makes it, and, if you like, its website and anything we should know. We do not add the integration for you. We decide on the product, then tell you by email and in **Messages**. Your requests and their status are listed under **Add an integration**, in **Products you asked us to add**. There are three outcomes:

- **Added.** We listed the product. Choose **Add the integration** and the form opens with the product already chosen.
- **Already listed.** The product was in the catalog under another name, which we tell you. **Add the integration** works the same way.
- **Declined.** We will not list it, and we tell you why.

You can ask for the same product only once while we are deciding. If you ask again, the form tells you it is already in your list.

## Change requests you receive

A company at either end that does not own the integration can ask to change one of its details. Once you have claimed the integration, those requests come to you on that integration's own page, under **Change requests**, where you **Accept** or **Decline** each one. You can also see every open one across your products in **Messages**, under **Change requests**: the two never disagree, because they use the same rules. A request about who owns the integration never comes to you. It always goes to AEC Integrations. On an integration delivered through a connector, neither does a request about its type. [Requesting changes and appeals](/docs/vendors/requesting-changes-and-appeals) covers both sides, including what happens if you decline one.

## Related

- Previous: [Confirming integration data](/docs/vendors/confirming-integration-data).
- Next: [Requesting changes and appeals](/docs/vendors/requesting-changes-and-appeals).
- [How we research listings](/methodology) explains ownership for readers.
- [For connector vendors](/docs/vendors/connector-vendors), for integrations delivered through a connector.
- The [Listing Accuracy Policy](/legal/listing-accuracy) sets out the change request and correction routes.
