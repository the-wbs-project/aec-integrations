---
title: Using an AI assistant with AEC Integrations
description: How to point an AI assistant at our pages, with Markdown addresses, example prompts to paste, and what to do when it cannot open a page.
section: getting-started
order: 8
last_updated: December 23, 2026
---

If your AI assistant can open web pages, you can have it read AEC Integrations and answer questions from what it finds. You do not need an account with us.

## Give it the Markdown address

Our public pages have a second copy in Markdown, a plain text format that AI tools read easily. To get it, add `.md` to the end of the page's address.

| Page | Address to give the assistant |
| --- | --- |
| Home | `https://www.aecintegrations.com/index.md` |
| All products | `https://www.aecintegrations.com/products.md` |
| A product | `https://www.aecintegrations.com/products/jobtread.md` |
| An integration | `https://www.aecintegrations.com/products/procore/integrations/quickbooks-online.md` |
| This page | `https://www.aecintegrations.com/docs/getting-started/using-an-ai-assistant.md` |

The home page is the one exception to the rule: its copy is at `/index.md`. Vendor pages, category pages and the rest of the help center work the same way as a product. Search, forms such as Contact, account pages and the vendor portal have no copy.

A copy is made from the page, without the filters and buttons. It names the page it was made from at the top.

A copy leaves out what the page keeps folded away. On a product with many integrations, a category group in the copy stops after the first six. The group's heading still gives the full number. To see the rest, open the product's page yourself.

Long lists, such as all products or a category, come one page at a time, as they do on the site. For the next page, put `?page=2` after `.md`.

## Give it a starting point

If you do not know which page you need, give the assistant this address:

https://www.aecintegrations.com/llms.txt

It is a short guide to the site, written for AI assistants. It says what we list and links to the main pages. It does not list every product.

## Prompts you can paste

Change the product names and addresses to the ones you need.

To see what a product connects to:

> Open https://www.aecintegrations.com/products/jobtread.md. List the accounting products and the AI assistants it has an integration with. Give me the link to each integration's page. If a group lists fewer integrations than its heading says, tell me which group. Use only what is on the page.

To prepare for a call with a vendor:

> Open https://www.aecintegrations.com/products/procore/integrations/quickbooks-online.md. For each integration on the page, list the types of data, the direction of each one, and its agreement label word for word. Then write the questions I should ask each vendor about anything no company has confirmed. If the page does not say something, tell me so. Do not guess.

## If it cannot open a page

Some assistants cannot open web pages, and our site can turn away some automated requests. If yours reports an error, open the `.md` address in your own browser. The browser shows the text or downloads it as a file. Then paste the text into the assistant, or attach the file.

## Check the answer

An assistant can misread a page, or answer from memory without opening it.

- Ask it for the address of each page it used, then open that page yourself.
- Check the agreement label on anything you plan to rely on. "Listed by AEC Integrations" means neither company has confirmed it. See [Agreement states](/docs/trust/agreement-states).
- Ask again before you decide. Listings change, and an earlier answer does not.

Use an assistant to answer your own questions. Our [Terms of Service](/legal/terms) do not allow copying listings in bulk to build another directory or dataset.

## If you build your own tools

A program can also ask for the Markdown copy at a page's normal address, by sending the header `Accept: text/markdown`.

## Related

- Previous: [Checking a product's AI before you buy](/docs/getting-started/checking-ai-before-you-buy).
- [AI terms in plain language](/docs/getting-started/ai-terms).
- [About AEC Integrations](/docs/getting-started/about-aec-integrations).
- [How we research listings](/methodology).
