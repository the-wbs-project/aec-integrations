---
title: Extensions, modules and shared integrations
description: When a product is built within or part of another product, what its page shows, and why some of its integrations are listed under "Through" another product.
section: getting-started
order: 5
last_updated: December 23, 2026
---

A product's page can carry one of three labels that tie it to another product:

- **Built within** names the product it runs inside. It cannot run without that product.
- **Part of** names the larger product whose API it runs on, in the same customer account.
- **Through** titles a group of integrations recorded on that larger product, or on another product that is part of it, that move a type of data this product holds.

This page explains each label, where the "Through" rows come from, and how they are counted.

## Two kinds of link, and one case we do not link

We ask three questions, in this order. The first "yes" decides. A "yes" to the third question, or a "no" to all three, means the product is not linked to another product.

| Kind | The question we ask | What the page shows |
| --- | --- | --- |
| Extension | Does it need the other product installed to run at all? | "Built within" and the other product |
| Module | Does it run on the other product's API, in the same customer account? | "Part of" and the other product |
| Member | Is it only sold or branded together with other products? | Nothing. Each product keeps its own page |

**Extension.** An extension cannot run without its host. EVOLVE Mechanical and Trimble SysQue are both built within Autodesk Revit. Each one's page says "Built within Autodesk Revit". Revit's page lists them under "Products built within Autodesk Revit". An extension does not share its host's integrations.

**Module.** A module runs on the other product's API, in the same customer account. We call that other product the platform. Procore Quality & Safety is part of Procore. Autodesk Forma Takeoff is part of Autodesk Forma. A product with its own public API is not part of another product, even when the same vendor makes both. Its integrations are its own, and an integration between the two is listed like any other. A module's page says "Part of" and names its platform. The platform's page lists its modules under "Products on" and its own name. A module shows some of its platform's integrations, as the next section explains.

**Member.** Some products are only sold together or under one brand, but each one runs on its own. The apps in Microsoft 365 and the apps in Google Workspace are examples. We do not link them. Each keeps its own page and its own integrations, and none shows another's.

## Integrations "Through" a platform

A row in a "Through" group means that an integration recorded on the larger product, or on another product that is part of it, moves a type of data this product holds. The match is on the type of data, not a statement that anyone has confirmed the integration with this product in particular. The integration's own page has the detail.

On a module's page, the Integrations section can have a group titled "Through" and the platform's name, such as "Through Procore". It comes after the module's own integrations.

**Where the rows come from.** We record each integration once, between the two products at its ends. Many integrations that matter to a module's users are recorded on the platform, because that is where the other vendor documents them. When such an integration moves a type of data the module holds, the module's page lists it under "Through" the platform.

**Connector products.** Some integrations are recorded between the platform and a connector product: a tool that links the platform to other software. They follow the same rule. When one moves a type of data the module holds, it is listed under "Through" the platform, and the connector product is the other product on its row.

**Integrations a connector delivers.** Some integrations between the platform and another product are delivered by a connector product, such as a Sync Service. On the platform's page they are grouped under "Via" and the connector's name. They follow the same rule. In a "Through" group they come after the other rows, in their own "Via" group for each connector, ordered as the "Via" groups of the Integrations section are. Each "Via" group names its connector and links its page.


**The data a module holds.** Each module has a list of the types of data it keeps for its users. Its page shows the list as "Data it holds", in the "Part of" box. Some data belongs to the whole platform, such as projects or the company directory. Every module shares it, so it is left off each module's list. The "Part of" box names that data in one line and links the platform's integrations.

We set each list when we link a module. Once the product's vendor has claimed it, the vendor can change the list. The page's "About this listing" panel then says "Data it holds: Maintained by", the vendor's name and the date it last changed the list.

We can also correct the list ourselves. The vendor then cannot edit it, and the panel says "Data it holds: Corrected by AEC Integrations on" and the date.

**An example.** Procore Project Financials is part of Procore. Its "Data it holds" list includes Change Orders and Invoices & Payments. GCPay's integration with Procore is recorded on Procore, and it moves Change Orders and Invoices & Payments. So it appears on the Procore Project Financials page, in the "Through Procore" group, and its row opens the page for GCPay and Procore. The row means only that the types of data match. It does not mean anyone has confirmed that GCPay works with Procore Project Financials in particular.

**An integration that does not appear.** DroneDeploy's integration with Procore is also recorded on Procore. It moves Drawings, Daily Logs and Photos. Procore Project Financials holds none of these, so the integration is not in its "Through Procore" group. It is still listed on Procore's page.

**Rows recorded on another module.** A row can also come from another module of the same platform. That row says "On" and the other module's name, because the group's title names only the platform.

**An example with a connector.** Rivets Sync's integration between QuickBooks Online and Procore Project Financials is recorded on Procore Project Financials. It moves Time & Labor, which Procore Resource Management holds. So the Procore Resource Management page lists it in the "Through Procore" group, under "Via Rivets Sync". Its row says "On Procore Project Financials" and opens the page for Procore Project Financials and QuickBooks Online.

**Each row opens the integration's own page:** the page for the two products the integration is recorded between. There is no separate page for the module and the other product.

The filters in the Integrations section narrow this group as they narrow the others.

## Why some integrations do not appear

A platform's page can list integrations that none of its modules shows. These are the main reasons:

- **The data does not match.** An integration appears only when it moves a type of data the module holds. An integration with no types of data listed never appears. A type of data does not count when the company that makes either product at the integration's ends says it is not accurate, and neither company has confirmed it.
- **It moves only shared data.** An integration that moves only the data every module shares stays on the platform's page.
- **The module has its own integration with that product.** Then the module's page shows only its own integration. For an integration a connector delivers, this applies only when the module's own integration with that product runs through the same connector. The module's own direct integration with that product, or one through a different connector, does not hide it.
- **The other product is in the same family.** An integration between a module and its platform, or between two modules of one platform, is never listed under "Through". An integration between two modules is an ordinary integration, on both modules' pages.

Some integrations are off the public site, so they appear on neither page:

- **It was retired.** A retired integration is not shown anywhere on the public site.
- **A vendor removed it from its product.** On an integration a Sync Service delivers, the vendor of either product can remove it. It is then not shown.
- **A product it touches is hidden.** When we hide a product from the site, no integration with it is shown. If the platform itself is hidden, its modules show no "Part of" box and no "Through" group.

## Why the number is separate

The "Through" group has its own count. It is never added to the product's integration count. It does not change search or the order of anything. It does not change the [integrations wheel](/docs/trust/how-ranking-works#a-product-page) either: the panel at the top of a product page that shows the products it has integrations with. Each integration is counted once, on the products it is recorded between, so the platform's count already includes it.

So a module's page can show zero integrations beside a "Through" group with rows. That is intended: the count is the integrations filed on that product. The page then says "No integrations are filed on" the module, then how many reach it through the platform, with a link to the group.

## If a link looks wrong

We set these links ourselves. If a product is linked to the wrong product, or should be linked and is not, use **Suggest a correction** on its page. See [Requests and corrections](/docs/reviewers/requests-and-corrections).

## Related

- Previous: [How listings are classified](/docs/getting-started/taxonomy).
- Next: [AI terms in plain language](/docs/getting-started/ai-terms).
- [Reading an integration page](/docs/getting-started/reading-an-integration-page).
- [How ranking works](/docs/trust/how-ranking-works#a-product-page), including the order of the "Through" group.
- [How we research listings](/methodology).
