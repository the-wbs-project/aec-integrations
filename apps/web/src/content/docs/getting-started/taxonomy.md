---
title: How listings are classified
description: The four ways every product is classified, the kinds of integration, and the types of data an integration can carry.
section: getting-started
order: 4
last_updated: December 7, 2026
---

Every product on AEC Integrations is classified four ways. Each way uses a fixed list of terms that we maintain, not free-form tags. That keeps similar products comparable, whoever wrote their listing.

## The four facets

| Facet | The question it answers | Browse it at |
| --- | --- | --- |
| Categories | What does the software do? | [/categories](/categories) |
| Audiences | Who is the software for? | [/audiences](/audiences) |
| Phases | When in a project is it used? | [/phases](/phases) |
| Trades | What work does the buyer's company do? | [/trades](/trades) |

A product's page lists its terms under "Categories", "Audiences", "Trades" and "Project phases". Each term links to a page of every product that carries it. The four facets are also in the site menu and the footer, and you can filter by any of them on the [products list](/products) and in [search](/search).

<!-- docs:if my-stack -->
When you are signed in and have saved software to My stack, the filters on the products list and the term pages also offer **Works with my stack**. See [My stack](/docs/account/my-stack).

<!-- docs:endif -->
A product can carry several terms in each facet, or none.

## Trades are sparse on purpose

A trade is the work a company sells, such as Electrical, Roofing or Paving & Asphalt. A product gets a trade only when it has something specific to that work, such as trade-specific features, cost data, templates or takeoff tools. Platforms used across the whole industry get no trade.

So a trade page answers "what software understands my work". It is not a copy of the full product list. Most products carry no trade at all, and that is expected. The trades list shows a trade once at least one product carries it.

## Kinds of integration

Every integration has a kind, which says how it is delivered. The page shows one of seven labels:

- Native
- API
- Webhook
- Marketplace app
- iPaaS, an integration platform such as Zapier or Workato, run by a third company
- Partner
- Integrator, an integration built and maintained by a consultancy or systems integrator rather than by either product's company

On an integration page, the kind is part of "How you get it". When an integration has no name, its kind is the card's heading. See [Reading an integration page](/docs/getting-started/reading-an-integration-page).

## Kinds of connector

Some products exist to carry data between other products. We call them connectors. A chip on a connector's product page names its kind:

- Integration platform: the customer builds the connection from a catalog of apps, as with Zapier or Workato.
- Sync Service: the vendor sells, runs and supports a fixed list of finished pairs.
- Connector: a connector we have not classified yet.

A product that is used on its own and also connects other products shows Hybrid.

On the [products list](/products), the "Connector type" filter shows only integration platforms, only Sync Services, or both.

## Types of data

Each integration records the data that moves between the two products, one type at a time, in one direction. The types come from a fixed list. Examples are Models, Drawings, RFIs, Submittals and Schedules. Vendors pick from the same list when they add data to an integration. That keeps "RFIs" meaning the same thing on every page.

One type of data, moving one way, through one integration, is the smallest thing we record. Each one carries its own agreement label. See [Agreement states](/docs/trust/agreement-states).

## Directions

A product page and an integration page tell direction from the page's own product, and name the other one:

- **Sends to**, then the other product's name: it sends data to the other product.
- **Receives from**, then the other product's name: it receives data from the other product.
- **Syncs both ways**: data moves both ways.

## If a term looks wrong

If a product has a term it should not, or is missing one, use **Suggest a correction** on its page. See [Requests and corrections](/docs/reviewers/requests-and-corrections).

## Related

- Previous: [Checking an integration before you buy](/docs/getting-started/checking-before-you-buy).
- Next: [Extensions, modules and shared integrations](/docs/getting-started/extensions-and-modules).
- [How ranking works](/docs/trust/how-ranking-works), including why a trade gives no ranking boost.
- [How we research listings](/methodology).
