---
title: Extensions, modules and shared integrations
description: When a product is built within or part of another product, what its page shows, and why some of its integrations are listed under "Through" another product.
section: getting-started
order: 5
last_updated: December 3, 2026
---

Some products do not stand alone. An add-in runs inside another program. Some products are sold as part of a larger product and work in its account. A product's page says when this is so. For some products it also lists integrations recorded on the larger product. This page explains each kind of link, where those integrations come from, and how they are counted.

## Three kinds of link

We ask three questions, in this order. The first "yes" decides the kind. A product that answers no to all three is not linked to another product.

| Kind | The question we ask | What the page shows |
| --- | --- | --- |
| Extension | Does it need the other product installed to run at all? | "Built within" and the other product |
| Module | Does it run on the other product's API, in the same customer account? | "Part of" and the other product |
| Member | Is it only sold or branded with the other products? | No link. Each product keeps its own page |

**Extension.** An extension cannot run without its host. EVOLVE Mechanical and Trimble SysQue are both built within Autodesk Revit. Each one's page says "Built within Autodesk Revit". Revit's page lists them under "Extensions built within Autodesk Revit". An extension does not share its host's integrations.

**Module.** A module runs on a larger product's API, in the customer's account there, on the same projects. We call the larger product the platform. Procore Quality & Safety is part of Procore. Autodesk Forma Takeoff is part of Autodesk Forma. A module's page says "Part of" and names its platform. The platform's page lists its modules under "Products on" and its own name. A module shows some of its platform's integrations, as the next section explains.

**Member.** Some products are sold together or under one brand, but each one runs on its own. The apps in Microsoft 365 and the apps in Google Workspace are examples. We do not link them. Each keeps its own page and its own integrations, and none shows another's.

**A product with its own public API is never a module.** Two products from the same vendor are not linked when each has its own API. Autodesk makes Autodesk Revit and Autodesk Forma, but Revit has its own API, so it is not part of Forma. Its integrations are its own. An integration between Revit and Forma is listed like any other.

## Integrations "Through" a platform

On a module's page, the Integrations section can have a group titled "Through" and the platform's name, such as "Through Procore". It comes after the module's own integrations.

**Where the rows come from.** We record each integration once, between the two products at its ends. Many integrations that matter to a module's users are recorded on the platform, because that is where the other vendor documents them. When such an integration moves a type of data the module holds, the module's page lists it under "Through" the platform.

**The data a module holds.** Each module has a list of the types of data it keeps for its users. Its page shows the list as "Data it holds", in the "Part of" box. Some data belongs to the whole platform, such as projects or the company directory. Every module shares it, so it is left off each module's list. The "Part of" box names that data in one line and links the platform's integrations.

We set each list when we link a module. Once the product's vendor has claimed it, the vendor can change the list. The page's "About this listing" panel then says "Data it holds: Maintained by", the vendor's name and the date it last changed the list.

**Rows recorded on another module.** A row can also come from another module of the same platform. That row says "On" and the other module's name, because the group's title names only the platform.

**Each row opens the integration's own page:** the page for the two products the integration is recorded between. There is no separate page for the module and the other product.

The filters in the Integrations section narrow this group as they narrow the others.

## Why some integrations do not appear

A platform's page can list integrations that none of its modules shows. These are the main reasons:

- **The data does not match.** An integration appears only when it moves a type of data the module holds. An integration with no types of data listed never appears. A type of data that a company says is not accurate, and nobody has confirmed, does not count.
- **It moves only shared data.** An integration that moves only the data every module shares stays on the platform's page.
- **The module has its own integration with that product.** Then the module's page shows only its own integration.
- **The other product is in the same family.** An integration between a module and its platform, or between two modules of one platform, is never listed under "Through". An integration between two modules is an ordinary integration, on both modules' pages.

## Why the number is separate

The "Through" group has its own count. It is never added to the product's integration count, and it does not change the integrations wheel, search, or the order of anything. Each integration is counted once, on the products it is recorded between, so the platform's count already includes it.

When a module has no integrations of its own but the group has rows, the integration count on its page stays at zero. The page says "No integrations are filed on" the module, then how many reach it through the platform, with a link to the group.

## If a link looks wrong

We set these links ourselves. If a product is linked to the wrong product, or should be linked and is not, use **Suggest a correction** on its page. See [Requests and corrections](/docs/reviewers/requests-and-corrections).

## Related

- Previous: [How listings are classified](/docs/getting-started/taxonomy).
- [Reading an integration page](/docs/getting-started/reading-an-integration-page).
- [How ranking works](/docs/trust/how-ranking-works#a-product-page), including the order of the "Through" group.
- [How we research listings](/methodology).
