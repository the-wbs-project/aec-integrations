# `@aeci/shared`

Shared API contracts for the AEC Integrations Workers. Consumed by `@aeci/web`
(SSR Worker) and `@aeci/api` (private API Worker via service binding).

**Workspace-only. Not published.**

## Contract approach

Per `docs/API_CONTRACTS.md` §2:

- **Zod schemas + their inferred TypeScript types are the contract.** No
  OpenAPI spec, no codegen, no separate documents to drift apart from.
- The API Worker validates incoming requests against the relevant Zod schema
  at the handler boundary; responses are typed but not runtime-validated
  (we trust our own server).
- The SSR Worker imports the static TypeScript types (and, where useful, the
  Zod schemas for parsing error envelopes coming back from the API).

A single source of truth in this package means a schema change propagates
into both Workers via TypeScript at the next typecheck. No regeneration step.

## Layout

```
packages/shared/
├── src/
│   ├── api/                  # wire contracts — request/response Zod. Carries zod.
│   │   ├── common.ts         # ApiErrorSchema, PaginationQuerySchema, SortOrderSchema
│   │   ├── common.spec.ts
│   │   └── index.ts          # barrel for `@aeci/shared/api`
│   ├── errors/
│   │   ├── codes.ts          # ApiErrorCode constants (NOT_FOUND, FORBIDDEN, …)
│   │   └── index.ts
│   ├── entitlements.ts       # domain rule table — see "Zod-free modules" below
│   ├── algolia.ts            #   "
│   └── index.ts              # top-level barrel
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

### Zod-free modules

`src/api/*` is the wire-contract namespace. Beside it sit root-level **domain
rule tables** — pure const data and pure functions, no zod: `algolia.ts`,
`agreement.ts`, `slug.ts`, `entitlements.ts`.

Two of them (`algolia.ts`, `entitlements.ts`) are deliberately **not** on the
root `src/index.ts` barrel, and that is not an oversight. The barrel does
`export * from './api'`, so it carries zod; leaving the subpath as the only
import path is what keeps a browser-bound consumer from reaching one of these
through a module that drags the whole schema set with it. Import them as
`@aeci/shared/entitlements`, not from `@aeci/shared`.

`entitlements.ts` additionally has a **file-scoped `no-restricted-imports`** in
`eslint.config.mjs` banning `zod` and `api/*` outright — it ships in the lazy
`/vendor` Angular route, and the `//sideEffects` note in `package.json` records
what happened the one time that graph picked up zod. See
`docs/STAGE_2_PAID_TIERS_SPEC.md` §3.1.

**Zod-free files inside `api/` (AECI-2033).** A bundler cannot prove a Zod
schema builder chain is pure. So one value import from a module that builds
schemas at the top level keeps that module, its schemas and the whole of zod.
That holds even when the page wants only a constant or a pure function from the
file, and even when the import goes through the barrel. The page then loads the
78 kB (transferred) zod chunk while it hydrates. The bundle budget cannot see
this, because that chunk is lazy.

So the pure parts that public pages need live in their own files:

| File | Holds | Its schemas live in |
|---|---|---|
| `api/agreements.ts` | legal and Plans version tables, hashes, labels | `api/agreement-schemas.ts` |
| `api/connector-kind.ts` | `CONNECTOR_KINDS`, `connectorKindFor`, `isSyncService` (AECI-2036), `productTakesSubscription` (AECI-2044) | `api/connector-kind-schema.ts` |
| `api/https-url-rule.ts` | `isHttpsUrl`, `isHttpUrl`, `HTTPS_URL_MAX_LENGTH` | `api/https-url.ts` |
| `api/legal-moment.ts` | `LEGAL_DOCUMENT_SLUGS`, `legalEffectiveAtMs` | `api/legal-versions.ts` |
| `api/taxonomy-count.ts` | `taxonomyIntegrationCount` | `api/taxonomy.ts` |
| `api/trade-publish.ts` | `isPublishedTrade`, `TRADE_PUBLISH_MIN_PRODUCTS` | `api/taxonomy.ts` |
| `api/vendor-performance-rules.ts` | the Performance report's floor, table, window and crawl-group constants (AECI-940) | `api/vendor-performance.ts` |

Three rules keep them that way:

1. **A zod-free file imports only other zod-free files.** `ZOD_FREE_API_MODULES`
   in `eslint.config.mjs` enforces it.
2. **A schema module never re-exports a zod-free file.** A barrel import that
   resolves through the re-export keeps the schema module. Export the zod-free
   file from `api/index.ts` directly. A schema module may still *import* from it.
3. **A browser route that needs no zod stays on `ZOD_FREE_ROUTES`.**
   `apps/web/scripts/check-zod-free-routes.mjs` checks this against a build
   made with `--stats-json`.

Consumers can import either from the root or from a subpath that matches the
shape shown in the docs:

```ts
import { ApiErrorSchema, type ApiError } from "@aeci/shared";
import { ApiErrorCode } from "@aeci/shared/errors";
// And, once entity-specific schemas land in Phase 2:
import { SubmitReviewSchema } from "@aeci/shared/api/reviews";
```

## Adding new endpoint schemas

1. Create `src/api/<entity>.ts` (e.g., `src/api/products.ts`).
2. Define the Zod schemas; export the inferred TS type alongside each:

   ```ts
   import { z } from "zod";

   export const GetProductQuerySchema = z.object({
     slug: z.string().min(1).max(100),
   });

   export type GetProductQuery = z.infer<typeof GetProductQuerySchema>;
   ```

3. Co-locate a `.spec.ts` exercising at least one happy path and one rejection.
4. The new file is automatically reachable as `@aeci/shared/api/<entity>` via
   the `exports` map — no need to touch the root barrel unless you want the
   symbols available from `@aeci/shared` directly.

## Workers bundling rules

Both consumer Workers bundle TypeScript source from this package directly
(no build step here). To keep both bundles clean:

- **No Node-only imports.** Don't reach for `node:fs`, `node:path`,
  `node:crypto`, etc. `crypto.randomUUID()` from the Web Crypto global is
  fine; `import { randomUUID } from 'node:crypto'` is not.
- **No top-level side effects.** Schemas are values; module-level code that
  triggers I/O or registers globals will run at Worker cold-start and slow
  every request.
- **ESM only.** Stay aligned with the rest of the workspace (`"type": "module"`).

## Local development

```bash
pnpm --filter @aeci/shared typecheck
pnpm --filter @aeci/shared test:unit
```

Both run as part of the root `pnpm typecheck` / `pnpm test:unit` aggregates.
