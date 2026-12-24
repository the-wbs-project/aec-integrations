---
title: AI terms in plain language
description: Short definitions of the AI terms you meet when you choose construction and design software, each with an example from project work.
section: getting-started
order: 6
last_updated: December 23, 2026
---

Software vendors use these terms when they describe AI. This page says what each one means, with an example from project work. The examples show what a term means. They do not describe any one product.

## Kinds of AI tool

### AI assistant

A general-purpose AI product that you give questions and tasks in plain language. Claude and ChatGPT are examples. You might give one a specification section and ask for a list of the submittals it calls for.

AEC Integrations lists AI assistants as products, next to the rest of the software. An assistant's product page shows the products we have an integration on record with.

### Model

The software inside an AI tool that reads your request and produces the answer. It learned from a very large set of examples. Two products can draft different answers to the same RFI because they run on different models.

This is not a building model. On AEC Integrations, Models is also a type of data that an integration can carry, and there it means BIM and 3D models.

### Built-in AI feature

An AI feature that comes inside software you already use, from that software's vendor. An example is a button in a project management product that sums up a long RFI thread.

### Bringing your own assistant

You connect an AI assistant that you chose to the software you use. For example, you ask your firm's assistant which submittals are overdue, and it looks them up in your project management product. Two companies then handle your data: the assistant's and the software's.

### Agent

An AI tool that carries out several steps to reach a goal, instead of answering one question. An agent might read the submittal log, find the late items and draft a reminder to each subcontractor.

## How AI connects to your software

### API

A documented way for one piece of software to get data from another, or to change it. A developer usually has to build something that uses it. An example is a script that reads budget lines from your accounting product every night.

An API alone does not mean an AI assistant can use the product. Someone still has to build the connection.

### MCP server

MCP stands for Model Context Protocol, a shared standard for connecting AI assistants to other software. A product's MCP server is the part an assistant connects to. It sets out what the assistant can look up or do there. With one connected, you could ask your assistant which RFIs on a project have no response yet.

On AEC Integrations, MCP is not one of the [kinds of integration](/docs/getting-started/taxonomy#kinds-of-integration). An integration that uses an MCP server is often listed as Native, and its name often includes MCP.

### Connector

This word has two meanings. In an AI assistant, a connector is an add-on that links the assistant to another product, such as the place you keep your drawings.

On AEC Integrations, a connector is a product that carries data between other products, such as Zapier or Workato. See [Kinds of connector](/docs/getting-started/taxonomy#kinds-of-connector).

## What AI can do with your data

### Read access

The AI tool can look at your data but cannot change it. For example, it can tell you how much is left in a budget line.

### Write access

The AI tool can create or change records. For example, it can create a draft RFI in your project or change the status of a submittal. Ask whether a person has to approve each change first.

### Training on your data

Using customers' content to build or improve a model. This is separate from reading your content to answer you. A tool can read a drawing to answer your question without that drawing being used to improve the model. Whether a vendor trains on your content is a question for that vendor.

## Related

- Previous: [Extensions, modules and shared integrations](/docs/getting-started/extensions-and-modules).
- Next: [Checking a product's AI before you buy](/docs/getting-started/checking-ai-before-you-buy).
- [How listings are classified](/docs/getting-started/taxonomy).
