# AEC Integrations — Unit Test Authoring Guide

**Audience:** LLMs writing or updating unit tests for this repository.
**Scope:** Branch-scoped only. Test only what changed.
**Companion documents:** `TESTING_STRATEGY.md` (tooling, coverage, philosophy), `STAGE_1_SPEC.md` (what the code is supposed to do), `API_CONTRACTS.md` (schema contracts), `AGENTS.md` (stack constraints).

---

## Scope rule

You are writing tests for the diff in this branch. Not the rest of the codebase.

- Identify files changed in this branch
- For each changed file: review existing tests, then write tests for new or modified behavior
- Do not audit unchanged files
- Do not refactor unrelated tests "while you're in there"

If you find a critical untested gap in an unchanged file, flag it in the output. Do not fix it in this PR.

---

## Workflow

Work through these in order. Do not skip ahead.

### Step 1 — Review existing tests against the diff

For each changed file, open its test file and check:

- Tests that asserted the **old behavior** and now assert something the code no longer does → update
- Tests that mock dependencies whose signature changed → update mocks
- Tests that cover behavior **deleted** in this branch → delete those tests
- Tests that pass under the new code but for the wrong reason (lucky path) → rewrite

Output a short summary table before writing anything new:

```
File              Issue
--------------    -----------------------------------------
review-form.ts    Existing test mocks old validateBody signature
auth.service.ts   Tests still assert pre-change error message
```

Then proceed.

### Step 2 — Write tests for new and modified logic

Cover the categories below that apply. Each test gets a one-line comment explaining the risk or behavior it guards. Tests without comments are not finished.

### Step 3 — Flag testability problems

If a piece of new or changed code is untestable, do not skip it silently:

- Name the file and function
- Explain the structural problem (tight coupling, hidden side effect, untestable singleton, etc.)
- Suggest the minimal refactor
- Write a `it.todo('...')` placeholder so the gap is tracked

---

## What to test

### Pure functions and helpers

If the function is pure (no I/O, no globals, no time), test it exhaustively:

- Happy path with typical input
- Boundary values (empty string, zero, max int, single-element array)
- Null/undefined where the type permits
- Each branch of every conditional
- Each early return

### Zod schemas

Zod schemas are contracts. Test them with both valid and invalid inputs:

- One happy-path case proving valid input passes
- One case per validation rule proving invalid input fails (string too short, wrong enum value, missing required field, etc.)
- Assert the error's `path` and `code` when the test depends on which field failed, not just that something failed

```typescript
it('rejects body under 50 chars', () => {
  // Guards: validation should fail with field path 'body'
  const result = SubmitReviewSchema.safeParse({ ...validInput, body: 'too short' });
  expect(result.success).toBe(false);
  if (!result.success) {
    expect(result.error.issues[0].path).toEqual(['body']);
  }
});
```

### Angular components (zoneless)

#### Harness

Angular component specs run under the `@angular/build:unit-test` builder with the Vitest runner (Angular 21 native). The wiring lives in:

- `apps/web/angular.json` — `test` architect target pointing at `tsconfig.component-spec.json` with `include: ["src/**/*.component.spec.ts"]` and **`isolate: true`**. The builder defaults `isolate` to `false` (the Karma/Jasmine-style shared environment), which runs every spec in one jsdom — so a spec that mutates a global (`window.history`/`location`, `document.referrer`) can pollute another file and cause cross-file CI flakes. We override it to `true` so each spec file gets a fresh environment (this restores plain Vitest's default). Prefer mocking the indirection that reads a global over mutating the global directly regardless (see `waitlist-welcome.component.spec.ts`). Its `runnerConfig` is `vitest.component.config.ts`, which raises the per-test timeout to 15 s for this lane only (`TESTING_STRATEGY.md` §4.3b, AECI-2138).
- `apps/web/tsconfig.component-spec.json` — dedicated tsconfig so only Angular specs are compiled (the wider `tsconfig.spec.json` also includes server vitest specs which would fail Angular's strict compile)
- `apps/web/package.json` — `test:component` script runs `ng test`; `test:unit` runs server vitest first, then `test:component`

Server-side Vitest (`apps/web/vitest.config.ts`) explicitly excludes `*.component.spec.ts` so the two test runners never see each other's files. **Always use the `.component.spec.ts` suffix for Angular tests** — using bare `.spec.ts` will route the file to server vitest, where Angular's DI and DOM are absent.

Local dev: `pnpm exec ng test` (one-shot) or pass `--watch` for re-run on change. CI invokes `pnpm test:unit` from the root and picks up both pipelines automatically.

#### Patterns

Bare `TestBed` from `@angular/core/testing` is the default; reach for `@testing-library/angular` only if a spec needs richer semantic querying than `nativeElement.querySelector(...)` provides.

For pure structural shells with named slots (e.g. the layout components in `apps/web/src/app/layouts/`), define a tiny inline host component that projects test markers and assert on what reaches the DOM. Example: `apps/web/src/app/layouts/detail-layout.component.spec.ts`.

A spec that renders an `@defer (on viewport)` block must stub `IntersectionObserver` with `vi.stubGlobal` and undo it with `vi.unstubAllGlobals()` in `afterEach`. jsdom has no `IntersectionObserver`, and Angular's viewport trigger builds one without checking. The error is caught and logged, so the test still passes, but the log fills with a `ReferenceError`. A no-op observer never fires, so the deferred content stays unrendered. Example: `on-page-ordering-firewall.component.spec.ts` (AECI-2067). A case that mounts a heavy component many times declares its own `{ timeout }` rather than relying on the 5 s default, because the full suite runs it slower than it runs alone.

Cover:

- Conditional rendering: render with each set of inputs, assert the right thing is on screen
- User interactions: simulate the interaction, assert the resulting state change or emitted output
- Form validators: dispatch the input, assert the error state
- Output emissions: spy on the output, trigger the action, assert it emitted with the right value

Prefer semantic queries (`querySelector('main[aria-label]')`, `getByRole` if `@testing-library/angular` is in use) over CSS class selectors or `data-testid` — fall back to `data-testid` only when no semantic anchor exists (e.g. projected slot markers in a host fixture).

Do NOT test:
- Pure rendering with no logic (the framework does this)
- Tailwind class application (review the rendered page instead. No visual-regression tool runs, `TESTING_STRATEGY.md` §9)
- Spartan UI internals (the library is already tested)

### Cloudflare Worker code

Use Miniflare for integration tests. For pure handler logic, extract and test as a pure function.

- Request validation: send malformed input, assert correct error response and status code
- Auth gating: send unauthenticated request, assert 401
- Authorization: send authenticated-but-not-authorized request, assert 403
- Happy path: send valid request, assert correct response shape (validate against the Zod schema, not against a hand-written object)
- Error paths: mock the dependency to throw, assert the right error code surfaces
- Cache headers: assert exact `Cache-Control` and `Cache-Tag` for each route class; assert non-cacheable responses are `private, no-store`
- Gateway normalization: assert `cacheKeyFor()` strips tracking noise, retains only content-affecting parameters, canonicalizes order, and is passed to `ctx.exports.Renderer.fetch()` as `cf.cacheKey` — **and that the rest of `request.cf` is still there beside it.** A supplied `cf` replaces `request.cf` on the loopback, so a test that asserts only the key passes while six `page_views` columns go NULL on every arrival; that is exactly what AECI-868 was. Assert the whole merged object, for GET and for HEAD (`CACHE_STRATEGY.md` §4a.1)
- Native cache boundaries: do not mock `caches.default`; front-of-Worker HIT/MISS is deployed-only
- `Temporal` (AECI-2336): the API Worker turns it on with the `temporal` compatibility flag, and `apps/api/src/lib/business-days.ts` uses it. The API unit lane runs in Node. Node 24 keeps `Temporal` behind `--harmony-temporal`, so `apps/api/vitest.config.ts` passes that flag to its `forks` workers when the running Node lacks it. Node 22 has no usable `Temporal`, so `engines` in the root and `apps/web` `package.json` require Node 24 or later (`.nvmrc`). Do not add a polyfill. Do not use `Temporal` in `apps/web` or `packages/shared`: they also run in browsers.

### Async operations

- Rejected promises caught and surfaced as the right error type
- No unhandled rejection warnings during the test (Vitest fails on these — keep it that way)
- Use async/await; never use done callbacks
- Time-dependent code uses `vi.useFakeTimers()` — never real `setTimeout` in tests

### Drizzle/D1 queries

- Pure transformations of query results: unit test with a mocked Drizzle client (`getDb` double)
- The query itself: integration test against a local D1 (covered in `TESTING_STRATEGY.md` integration testing — not unit tests)

Don't mock the Drizzle client deeply. Mock the specific call you're hitting (`db.query.*`, `db.select`, `db.batch`) and assert on the call's input. Production code calls `runBatch(db, …)` from `db/batch.ts`, which calls `db.batch`, so a spy on `db.batch` still sees every batch (AECI-2602).

**Race windows: use `racingFactory`, never patch the shared client.** A race test lands a concurrent write between a handler's read and its `db.batch`. Build that factory with `racingFactory(t.factory, before)` or `wrappedFactory(t.factory, wrap)` from `apps/api/src/test/racing-factory.ts`. `before(attempt)` runs ahead of each batch; `attempt` counts batches across every request the factory serves, so a one-shot race is `attempt === 1`. Do not write `ctx.db.batch = …` inside a factory. The harness's `t.factory` returns the same `db` on every call, so that assignment patches the shared test client. The wrapper then outlives the request, a second request stacks a second wrapper, and a later plain request runs the race again (AECI-1111). The helpers put the wrapper on a fresh prototype-linked `db` per call. `racing-factory.spec.ts` pins that property. A one-test `vi.spyOn(t.db, 'batch').mockImplementationOnce(…)` is still fine: it fires once and then falls through to the real batch.

**Seed and read raw SQL through the async harness API, never `t.raw` (AECI-2615).** The harness is moving to Postgres (ADR 0065), and no Postgres test engine has a synchronous handle. So `TestDb` carries async methods that run on the same better-sqlite3 handle today:

| Method | Use |
|---|---|
| `await t.exec(sql)` | One or more statements, no parameters. A fixture block or a whole seed file. |
| `await t.run(sql, ...params)` | One write. Resolves to `{ changes }`. |
| `await t.get<T>(sql, ...params)` | The first row, or `undefined`. |
| `await t.all<T>(sql, ...params)` | Every row, as objects. |
| `await t.values(sql, ...params)` | Every row, as arrays. Two columns with the same name both survive. |
| `await t.query<T>(sql, ...params)` | A reader or a writer, the way `wrangler d1 execute` runs one: `{ rows, changes }`. |
| `await t.transaction(async () => { … })` | Several statements that commit or roll back together. |
| `t.onStatement((sql, params) => { … })` | Hear every statement the database executes, drizzle's included. Throw to fail one. Returns a function that stops listening. |

Parameters are positional, or one object for `@name` placeholders. Pass JS booleans as they are: the harness binds `true` and `false` as 1 and 0, as drizzle stores a `mode: 'boolean'` column. Put `await` on every call, so a sync `it` callback or helper becomes `async` and its callers await it. A constraint check reads `await expect(t.run(…)).rejects.toThrow(/CHECK constraint failed/)`. Record or fail statements with `onStatement`, not `vi.spyOn(t.raw, 'prepare')`. Plan a recorded statement with `t.all('EXPLAIN QUERY PLAN ' + sql, ...params)`.

```ts
await t.run('INSERT INTO page_views (path, is_bot, created_at) VALUES (?, ?, ?)', '/p', true, AT);
const row = await t.get<{ n: number }>('SELECT count(*) AS n FROM page_views WHERE is_bot = 1');
expect(row).toEqual({ n: 1 });
```

`t.raw` is the better-sqlite3 handle itself. Only the `migration-NNNN.spec.ts` files use it, until AECI-2629 retires them. An ops script's SQL runner is async, so its spec stands in for `wrangler d1 execute` with `await t.transaction(…)` and `await t.query(…)` (AECI-2652). The SQLite-only ratchet (`apps/api/scripts/check-sqlite-only-sql.mjs`) fails any other spec or test helper that uses it (AECI-2617).

**Two reads that pass on better-sqlite3 and break in a real D1 batch (AECI-1506).** The harness's `batch` shim refuses both, so a spec fails where production would. (1) A relational `findFirst` that matches nothing throws inside drizzle 0.45's D1 batch mapper, and the shim throws on that miss too (AECI-1507). Batch `findMany({ limit: 1 })` and take `[0]`. (2) D1's batch path rebuilds each row from its column names, so two output columns with the same name collapse and every later field shifts. The shim rejects a batched statement with a duplicate column name. Alias one with `sql\`…\`.as('name')`. Relational `db.query.*` reads batch fine otherwise. The shim runs them through `.sync()`, which returns the same mapped rows D1 does.

**A spec file must let the event loop turn at least once a minute (AECI-1916).** The harness is synchronous, and a route spec over it settles in microtasks alone. A file that never yields cannot read the main process's reply to vitest's `onTaskUpdate` RPC. Past birpc's fixed 60 s timeout the run exits 1 with `Timeout calling "onTaskUpdate"`, though every test passed. `makeTestDb()` now yields one macrotask with the real `setImmediate` before it opens a database, so a spec that builds its DB per test is covered. A long spec that does not use the harness and never awaits real I/O needs its own `await new Promise((r) => setImmediate(r))` between tests. Do not raise the RPC timeout instead. `makeTestDb()` also opens a copy of a migrated image built once per spec file, rather than replaying every migration per test. Connection pragmas are set again on each open. A spec that needs a pragma sets it itself with `await t.exec('PRAGMA foreign_keys = OFF')`. `apps/datatool`'s `makeShimDb()` follows the same two rules: it is async, yields once, and opens a copy of a migrated image built once per spec file.

### Workflow state machines

Each transition is a test:

- Each valid `from_state → to_state` succeeds
- Every invalid `from_state → to_state` throws `INVALID_STATE_TRANSITION`
- Side effects fire on transition (audit log appended, webhook emitted)

### Audit logging

Any change that writes domain state builds its audit row with `auditInsert()` (and `workflowTransitionInsert()` for a workflow step) from `apps/api/src/lib/audit.ts`. Both return a statement that goes into the same `runBatch(db, [...])` call as the mutation. The test must assert:

- The batch carries both statements. Drive the route against the real D1 harness, then read `audit_log` (and `workflow_transitions`) back alongside the mutated row. `routes/reviews.spec.ts` is the pattern.
- `action`, `entity_type`, `entity_id`, and `actor_id` are correct
- For updates: `before_state` and `after_state` contain the changed fields
- For a guarded write (`auditInsertWhere`, or an `UPDATE … WHERE <expected>`): a request that matches no row writes no audit row

You do not need to re-prove atomicity per route. `apps/api/src/test/d1.spec.ts` pins that a failing batch rolls back both the mutation and its audit row. Do not assert the forward. `forwardAuditLog` runs after commit via `ctx.waitUntil` and fails open, so it is not the audit guarantee.

This is non-negotiable. Audit logging silently failing is one of the worst possible bugs for this product.

### Cache invalidation

Any write that invalidates cached SSR content must include a producer test asserting:

- The correct `CachePurgeMessage` directive (`tags`, `pathPrefixes`, or exclusive `purgeEverything`) was sent after the write committed
- The message carries the correct `source`, and local/unbound queues preserve the documented graceful fallback

Changes to the SSR consumer or `/admin/purge` must also assert the native boundary:

- The purge is delegated into the cached `Renderer` entrypoint, never the uncached gateway
- Success/no-cache/noop messages ack; failed or thrown purges retry
- `/admin/purge` validates auth and exclusive purge modes before calling `ctx.cache.purge()`

---

## What NOT to test

- Configuration files (`.config.ts`)
- Type-only files (`.d.ts`, `types.ts`)
- Generated migration SQL (drizzle-kit output under `apps/api/migrations/`)
- Tailwind class names. Styling is checked on the rendered page, not in unit tests (`TESTING_STRATEGY.md` §9)
- Spartan UI component internals
- Framework behavior (Angular's change detection, Vitest itself, Zod's parser)
- Trivial getters/setters with no logic

---

## Mocking rules

**Mock at the boundary.** External services (Algolia, Resend, the telemetry transport — PostHog, Linear), the network layer, the database connection. Not internal helpers.

**Never mock:**

- Zod schemas — they ARE the contract; mocking them defeats the test
- Pure utility functions — just call them directly
- The thing you're testing

**Always mock:**

- HTTP calls (use MSW or test handlers, never let tests hit real services)
- `Date` and `setTimeout` (use `vi.useFakeTimers()`)
- `Math.random` (deterministic tests only)
- File system access in unit tests (integration tests can use a temp dir)

**Mock once at the top of the test file or `describe` block, not inside each `it`.** Repeated setup means a missing `beforeEach`.

**A unit test makes zero real outbound requests — including the ones you didn't write.** Mocking the obvious boundary module isn't enough when the code under test reaches the network through a *second* helper. `scheduled.spec.ts` mocked `lib/algolia-drift` but not `lib/algolia-orphans`, so every drift-cron dispatch quietly `fetch`ed `https://APP-dsn.algolia.net/…` with the fake app id. On a dev machine that's a fast NXDOMAIN; on a CI runner one dropped DNS packet costs a 5s resolver retry and the test blew Vitest's 5000ms timeout — a red `main` from an unrelated merge (deploy run 31933190326). Trace every network-touching import of the module under test, not just the one the test is about, and stub the ones the test doesn't assert on (their own specs cover them).

**The API unit lane enforces this (AECI-2073).** `apps/api/vitest.config.ts` loads `src/test/setup-network-guard.ts` before every spec. It replaces `globalThis.fetch` with a guard. A `fetch` to any host other than this machine (`localhost`, `127.0.0.1`, `::1`, `0.0.0.0`, `*.localhost`) rejects with an error naming the host. The test then fails in `afterEach` with the same host, even if the code under test caught the error and carried on. Fix it by stubbing the boundary: `vi.mock` the module that calls out, pass a fake `fetchImpl`, or `vi.spyOn(globalThis, 'fetch').mockResolvedValue(...)`. A spy with no implementation calls through to the guard, so it is blocked too. The opt-out is `allowRealNetworkForThisTest()` from `src/test/network-guard.ts`, which lasts until the test ends. No spec uses it. A test that needs a real third party belongs in the integration lane instead.

The guard covers `fetch` only. Other lanes (`apps/web`, `packages/shared`) have no guard yet, so for them, run the suite with a temporary `setupFiles` that wraps `globalThis.fetch` and logs each URL. Anything it prints is either a boundary you forgot to mock or a test that belongs in the integration lane.

---

## Test data

Three options, picked deliberately:

### Inline literals

Best for simple, one-off cases. The data is part of the test's documentation.

```typescript
it('rejects negative rating', () => {
  // Guards: rating must be 1-5
  const result = SubmitReviewSchema.safeParse({ rating_overall: -1, ... });
  expect(result.success).toBe(false);
});
```

### Factories

Best when many tests need similar-but-varied data. Create one in `src/test/factories/`:

```typescript
export function makeReview(overrides: Partial<Review> = {}): Review {
  return {
    id: 'review-1',
    product_id: 'product-1',
    rating_overall: 5,
    rating_onboarding: 4,
    title: 'Good',
    body: 'A '.repeat(30),  // 60 chars, satisfies min
    ...overrides,
  };
}
```

Then in tests: `const review = makeReview({ rating_overall: 1 });`

### Fixtures

Best for complex realistic data. Use sparingly — fixtures encourage testing too much in one test.

Store in `src/test/fixtures/`. Name them by what they represent (`fixtures/procore-product.ts`), not by which test uses them.

---

## File and naming conventions

- Test files live next to source files: `review-form.component.ts` → `review-form.component.spec.ts`
- Integration tests live separately: `apps/api/integration/` with `*.integration.spec.ts`
- E2E tests live in `e2e/` with `*.e2e.spec.ts`

`describe` blocks group by **behavior**, not by function name:

```typescript
// Good
describe('ReviewFormComponent', () => {
  describe('when no product is selected', () => { ... });
  describe('when submitting with invalid input', () => { ... });
  describe('when authentication is required', () => { ... });
});

// Bad
describe('ReviewFormComponent', () => {
  describe('ngOnInit', () => { ... });   // tests grouped by method name
  describe('submit', () => { ... });
  describe('validate', () => { ... });
});
```

Test names start with "it" implicit subject:

```typescript
// Good
it('rejects body under 50 chars', () => { ... });
it('disables submit button while pending', () => { ... });

// Bad
it('should reject body under 50 chars', () => { ... });   // "should" adds nothing
it('test body validation', () => { ... });                 // says nothing about the assertion
```

---

## The "test should fail for the right reason" discipline

Before submitting a test, mentally check: **if the code under test was buggy in the exact way this test is supposed to catch, would this test actually fail?**

Common ways tests pass when they shouldn't:

- Test expects truthy but the code returns truthy for the wrong reason
- Test asserts the spy was called, but doesn't check what it was called with
- Test mocks return success regardless of input, so the test passes even when the code skips its logic
- Test catches an error and asserts on a property the error doesn't have

When in doubt, **temporarily break the implementation** to verify your test catches it. Then restore the implementation. The test should have failed.

---

## Anti-patterns

These do not get committed. Reject them on review.

### Tests that test the framework

```typescript
// Bad — testing Angular, not your code
it('renders the component', () => {
  render(MyComponent);
  expect(screen.getByText('Hello')).toBeInTheDocument();
});
```

If `MyComponent` just renders "Hello" with no logic, there's nothing to test.

### Tests that test mocks

```typescript
// Bad — asserting on the mock's behavior, not the code's
const mockFn = vi.fn().mockReturnValue(42);
expect(mockFn()).toBe(42);
```

### Snapshot tests for everything

Snapshots have their place (visual regression, schema stability). For component behavior, they're an anti-pattern — they pass until they don't, and when they fail nobody knows why.

### Tests with no assertions

```typescript
// Bad — passes whether the code works or not
it('handles the click', async () => {
  await fireEvent.click(button);
});
```

### Conditional assertions

```typescript
// Bad — if result.success is always false, the inner expects never run
if (result.success) {
  expect(result.data.id).toBe('123');
}
```

If you need conditional logic, the test is testing two things. Split it.

### Massive setup

If `beforeEach` is longer than the test, the component or function is too coupled. Flag testability (Step 3).

---

## AI-author specific pitfalls

LLM-authored tests can fail in distinctive ways. Reviewers should look for these:

- **Hallucinated test utilities.** `getByCustomQuery`, `expect.toBeInTheTree()` — verify every imported test utility actually exists in the installed library version.
- **Tests against fabricated APIs.** The test calls `productService.fetchAll()` but the real method is `productService.list()`. Verify imports and signatures match.
- **Spurious mocks.** Mocks for dependencies that the code under test doesn't actually use. Wastes lines, hides what's tested.
- **Comments that lie.** "Guards: validation should fail" but the assertion checks for success. Read the comment against the assertion.
- **Test names that don't match the body.** `it('rejects empty input')` followed by a test that submits valid input. Read the name against the body.
- **Coverage theater.** Tests that exist to bump coverage numbers, asserting on trivial things. Better to write fewer tests that catch real bugs.

When in doubt, prefer fewer high-quality tests over many low-quality ones.

---

## Coverage exemptions

You don't need to test:

- Code that only delegates to another tested function with no logic of its own
- Logging statements (the side effect, not the value, is what matters — covered by integration tests)
- Type-only assertions (TypeScript handles this)
- Branches that are unreachable due to type constraints (`assertNever` defaults)

Document the exemption in a comment if it's not obvious why.

---

## Output format

After writing tests, your PR description (or comment to the human reviewer) should include:

```
## Tests added or updated

**Modified:**
- review-form.component.spec.ts: updated 2 tests for new validation rule; added 3 tests for the rate limit warning
- auth.service.spec.ts: removed 1 stale test; added 1 test for the new token refresh path

**New:**
- workflow-transitions.spec.ts: 8 tests covering valid and invalid state transitions

**Skipped:**
- correction-form.component.spec.ts: NEW logic in renderCorrectionPreview() is not unit-testable due to direct DOM manipulation. Flagged with it.todo() and Linear issue AECI-NNN created.
```

If you don't have this output to give, you're not done.

---

## Final discipline

Before declaring "tests done":

1. All tests in the file pass (`pnpm test:unit -- path/to/spec.ts`)
2. Coverage didn't drop (`pnpm test:coverage` on affected files)
3. No `.only` or `.skip` left in the file
4. No `console.log` debugging left behind
5. Every test has a one-line comment explaining what it guards
6. The output summary (above) is included in the PR
