# Review App → AECi Promotion API

**Audience:** whoever builds the "Promote" action in the **review application**.
**Status:** ready to integrate. Live in the main AECi API (`apps/api`).
**Asynchronous since AECI-563** — `POST /api/promote` returns `202 { jobId }` and the
IDs are collected from `GET /api/promote/jobs/{jobId}`. If you implemented against the
old synchronous `200`, **start at §1.1**.

> Draft for the Postgres flip (AECI-2594), pending the go ruling AECI-2600. Production runs on D1 until the cutover (`docs/runbooks/postgres-cutover.md`).

This document is the contract for pushing a promoted product from the review app
into the public AECi app database (Postgres on PlanetScale through Hyperdrive, draft; D1 until the cutover). Read it end-to-end before implementing.

---

## 1. What changed and why

Previously, promotion was a **pull**: a CLI script on the AECi side read every
curation record flagged `promotion_status = 'promoted'` and copied it into
Supabase. That script is now **deprecated**. (The curation store was an Airtable
base at the time. It has been the review app's own D1 since 2026-08-25 — see
`docs/adr/0029-curation-store-is-the-review-apps-own-d1.md`.)

Promotion is a **push you initiate**. When a curator clicks **Promote** in the
review app, the review app sends that product — plus its vendors, taxonomy, and
integrations — to `POST /api/promote`. The AECi API inserts (or updates) the rows
and gives back the database IDs it created. The review app stores those IDs and,
whenever the curator edits the product later, **re-pushes** the same bundle to
update the live records.

### 1.1 Breaking change (AECI-563): promotion is now **asynchronous**

`POST /api/promote` **no longer returns the IDs.** It validates your bundle,
starts a job, and returns **`202 { jobId }`** in about a second. You then **poll**
`GET /api/promote/jobs/{jobId}` until the job is `complete` and **collect** the ID
map from its `result`.

```
Curator clicks "Promote"
        │
        ├─ stamp promote_job_id on the review app's row  ◀── do this FIRST
        ▼
POST /api/promote  ──────────────▶  AECi API   ──▶  202 { jobId }   (~1s)
                                        │
                                        │  Workflow: plan → atomic commit → cache/index refresh
                                        ▼
GET /api/promote/jobs/{jobId}  ──────▶  { status: "complete", result: { vendors[], product, … } }
        │
        ▼
   write the IDs back to the review app, then clear promote_job_id
```

**Why this changed.** The old synchronous call coupled the durability of a
committed write to the survival of an HTTP connection, and they came apart: your
30-second client abort fired, AECi committed anyway, the product went fully live —
and the response carrying its IDs was lost. Because AECi upserts **only** by the
`supabaseId` you send (there is no `external_id` column), a lost response was
**unrecoverable**, and re-promoting such a product minted duplicate public rows.
Now the commit does not depend on you at all: kill your client at any moment and
the promote still happens exactly once, with the IDs fetchable by job ID for 90
days. See `docs/adr/0021-async-promote-ingest-via-workflows.md`.

### Your responsibilities

1. **Supply a `jobId` and stamp it before you push.** Write `promote_job_id` onto
   the product's row *before* calling `POST /api/promote`. It is your idempotency
   key: replaying a kick-off with the same `jobId` attaches to the same job and can
   never commit twice. A row with a pending marker must never get a fresh push
   until its job has been collected.
2. **Poll, then collect.** The job is not done when you get the `202`. Poll until
   `complete` and persist the IDs from `result`; only then clear the marker.
3. **Persist the returned IDs.** For each entity you push, store the `id` AECi
   returns (e.g. `supabase_vendor_id`, `supabase_product_id`,
   `supabase_integration_id`). This mapping is **the only link** between your
   records and the AECi rows — AECi does **not** store your curation record IDs.
   The `supabase_claim_id` a claim comes back with is the exception: it is
   **informational only**. Claims are replaced wholesale on every promote (see
   "`claims` shape & resolution" in §3), so the id you store is invalidated by your
   next push. Never key anything off it.
4. **Send the stored ID back on edits.** Presence of the ID is what makes a push
   an update instead of a new insert. **If you lose the mapping, a re-push
   creates duplicates** — persist it durably. An ID you send that no longer
   resolves — the row was retracted, pruned, or deleted on the AECi side — is
   **not** an error: AECi falls back to **creating** the row and the response
   comes back `operation: "created"` with a **new** id. Persist that new id; it
   replaces your dead pointer. (Before AECI-568 this silently updated nothing and
   returned an empty `slug`, which the write-back then wrote over the real one.)
5. **Do not send slugs.** AECi owns URL slugs; it generates them on first
   promote and keeps them stable. The response tells you the slug that became the
   public URL.

---

## 2. Endpoints

```
POST {API_BASE}/api/promote                    → 202 { jobId, status: "queued" }
POST {API_BASE}/api/promote/connector-catalog  → 202 { jobId, status: "queued" }
GET  {API_BASE}/api/promote/jobs/{jobId}       → 200 { jobId, status, result?, error? }

Authorization: Bearer {REVIEW_APP_TOKEN}       (all three)
Content-Type: application/json                 (POST)
```

**Two kinds of push, one job protocol.** `POST /api/promote` sends a **product bundle**
(§3); `POST /api/promote/connector-catalog` sends one **page of one connector catalogue**
(§3a, AECI-714). They share the kick-off shape, the `jobId` idempotency, the poll endpoint
and the error model — the poll result is told apart by a `kind` field, which only the
connector arm carries. Everything from §2.1 to §2.2 applies to both.

| Environment | `{API_BASE}` |
|---|---|
| Production  | `https://<prod-api-host>` (the production AECi API Worker) |
| Staging     | `https://<staging-api-host>` |
| Preview/dev | `http://localhost:8787` (local `wrangler dev`) |

> The exact deployed hostnames live in the AECi Worker config; ask the AECi team
> for the staging/production API host. The API Worker is private — call it
> directly over the bearer token, not through the public website.

**`REVIEW_APP_TOKEN`** is a shared secret issued by the AECi team (a high-entropy
string). Store it securely in the review app's server-side config; never ship it
to a browser. AECi compares it constant-time and rejects a missing/wrong token
with `401`.

### 2.1 The kick-off / poll / collect protocol (AECI-563)

**Kick-off.** `POST /api/promote` with your bundle plus a top-level `jobId`:

```jsonc
{
  "jobId": "recAbC123XyZ-m0kq3f-9c1ea47b",   // your idempotency key — see below
  "vendors":      [ /* … */ ],
  "product":      { /* … */ },
  "integrations": [ /* … */ ]
}
```

Response — `202 Accepted`, plus a `Location` header pointing at the poll URL:

```json
{ "jobId": "recAbC123XyZ-m0kq3f-9c1ea47b", "status": "queued" }
```

**`jobId` rules.** 8–100 characters of `[A-Za-z0-9_-]` (it becomes the job's
internal instance ID, which the platform caps at 100 characters). Any scheme you
like as long as it is **unique per promote attempt**. It is **optional**: omit it
and AECi generates one, but then you get no replay protection, so supply it.

**The id is opaque to AECi.** Nothing on this side parses it. The only rule
enforced is the charset-and-length regex above (`PromoteJobIdSchema` in
`packages/shared/src/api/promote.ts`), and no code splits it on a separator. Your
own scheme is **three** segments — `<productRecId>-<base36 milliseconds>-<8 hex>`
— which is what every example below uses. The random suffix is load-bearing:
`Date.now()` is frozen between I/O in a Worker, so two kick-offs in one isolate
can share a millisecond. If anyone writes a tool that recovers the record id from
a job id, it must **split on the FIRST hyphen**. Splitting on the last one, or
assuming two segments, does not work.

**Replaying a kick-off is safe and free.** POST the same `jobId` again — after a
network blip, a retry, a restarted worker — and you get the same `202 { jobId }`
back. It attaches to the existing job; it does **not** start a second one and
cannot commit twice. This is what replaces a duplicate-safety key on the AECi side,
and it is why the marker must be written *before* the push.

That holds at two layers, so you can retry as hard as you like. Even if AECi's own
job engine internally replays a commit that already landed, a ledger keyed on your
`jobId` makes the second attempt roll back and return the original IDs. **One
`jobId` commits at most once, ever** — no matter how many times it is replayed, and
no matter how much later.

**Poll.** `GET /api/promote/jobs/{jobId}`:

```jsonc
{ "jobId": "recAbC123XyZ-m0kq3f-9c1ea47b", "status": "running" }
```

`status` is one of **`queued`** (accepted, not started), **`running`** (in flight),
**`complete`** (committed — `result` carries the ID map), **`errored`** (failed —
`error` carries the code). Poll every 1–2 seconds; a typical promote completes in a
few seconds, and a very heavy bundle can take a minute or more. There is no
`Retry-After`; nothing rate-limits this endpoint, but do back off rather than
hammering it. **That is a deliberate exemption, not an oversight** — AECI-773 added an
in-Worker rate limiter to this API and explicitly left the whole `/api/promote*` surface
out of it, because the connector arm is **paged** and a catalogue sync legitimately fires
many pages back to back. The controls here are the bearer token and idempotency (the
`promote_jobs` ledger row, and upserts keyed on the review app's own record ids), not a
rate limit. Do not add one without re-reading `docs/waf-rate-limits.md` §6.2.

**Collect.** On `complete`, write the IDs from `result` back onto your own
records, **then** clear `promote_job_id`. Collect must be idempotent and resumable: if you crash
half-way, re-polling the same job returns the identical `result`, so re-running the
write-back converges. Clearing the marker last is what guarantees an abandoned run
is still collectable later (by you or by the reconcile sweep).

**How long IDs stay fetchable.** For the job's retention window (30 days) plus a
90-day mirror of the committed result. After that a poll returns `404 NOT_FOUND`.
This is long enough that you should never lose a promote's IDs — but it is not a
substitute for persisting them.

### 2.2 Read-your-writes (nothing for you to do)

AECi reads and writes one Postgres primary through Hyperdrive. There are no read replicas, so a
read issued right after a write sees it. Nothing for you to do here.

History: on D1, AECi served reads from read replicas and threaded an `x-d1-bookmark` session
bookmark through its own post-commit work. The `POST /api/promote` response stopped carrying the
header when the promote moved off-request. The Postgres flip removes the Sessions API, the bookmark
middleware and the header (draft, AECI-2620). A read endpoint no longer honours it.

---

## 3. Request body

The usual promote = **one product** plus its dependencies. Top-level shape:

```jsonc
{
  "jobId":        "recAbC123XyZ-m0kq3f-9c1ea47b",  // idempotency key — §2.1
  "vendors":      [ /* vendors of this product (0+; usually 1) */ ],
  "product":      { /* the product being promoted — OPTIONAL (see below) */ },
  "integrations": [ /* integrations incident to this product (0+) */ ]
}
```

**`product` is optional.** You can push **just a vendor** (or just integrations)
without a product — see §3.5. The only rule is that the payload must contain at
least one of `vendors`, `product`, or `integrations`; a fully empty body is
rejected `400` (a body carrying only a `jobId` counts as empty).

**Size.** Real bundles are kilobytes; there is no practical ceiling you will hit.
For completeness: a request body over 8 MiB is rejected `413 PAYLOAD_TOO_LARGE`,
and bundles above ~512 KiB are staged internally rather than inlined — invisible to
you either way.

### 3.1 The `ref` vs `supabaseId` rule (read this carefully)

Two different identifiers appear throughout the payload:

- **`ref`** — a **client-local label you make up** (any unique non-empty string,
  e.g. `"v1"`, `"p1"`). It exists only to wire entities together *inside one
  request* (e.g. "this integration's source is the product `p1`"). Refs must be
  **unique across the whole payload**. They are not stored, with one exception: a new
  product for a vendor that owns its record is stored as a proposal keyed on its `ref`
  (AECI-1416, §4a). For that case the `ref` **must** be your record ref, `p:rec…`
  (`p:` then `rec` and letters or digits, what `productRefFor` builds). Any other ref on a
  product that would become a proposal is refused (ruled 2026-10-19). A product for an
  unowned vendor is not checked.
- **`supabaseId`** — the **AECi database UUID** you previously stored. Its
  presence means **update this existing row**; its absence means **create a new
  row**.

So:

| You want to… | Set `supabaseId`? |
|---|---|
| Promote a product/vendor for the first time | No (omit it) → created |
| Re-push edits to an already-promoted product | Yes (the stored UUID) → updated |
| Point at another already-promoted entity (e.g. an integration's far endpoint) | Yes, in the reference object: `{ "supabaseId": "<uuid>" }` |
| Point at an entity declared in *this same* payload | Use `{ "ref": "<that-entity's-ref>" }` |

### 3.2 `vendors[]`

Every vendor in this array becomes a vendor **of the product** (a
`product_vendor` link). Order matters only for the primary flag.

**AECI-955 logo exception:** vendor/product `logoUrl` updates apply only when stored `logo_source IS NULL`. Vendor/admin choices and explicit removal survive promote. See “Logo ownership override” below.

| Field | Type | Required | Notes |
|---|---|---|---|
| `ref` | string | ✅ | Unique local label; referenced by `product` and `builtByVendor`. |
| `supabaseId` | uuid \| null | — | Present *and still resolvable* → update that vendor; absent, **or pointing at a row that no longer exists** → create (see responsibility 4). |
| `companyName` | string | ✅ | |
| `isPrimary` | boolean | — | Defaults to `true` for the first vendor, `false` otherwise. |
| `description`, `website`, `headquarters`, `parentCompany`, `linkedinUrl`, `xUrl`, `facebookUrl`, `instagramUrl`, `youtubeUrl`, `wikiUrl`, `githubOrg`, `phoneNumber`, `contactEmail`, `logoUrl` | string \| null | — | Free-form. `xUrl` / `facebookUrl` / `instagramUrl` / `youtubeUrl` are full canonical URLs persisted verbatim to `vendors.{x,facebook,instagram,youtube}_url` and rendered as icons in the public vendor hero; `githubOrg` is persisted as a bare handle but is not surfaced in the public vendor contract. |
| `foundedYear` | int \| null | — | |
| `publicPrivate` | `"public"` \| `"private"` \| null | — | |
| `companySize` | `"1-10"` \| `"11-50"` \| `"51-200"` \| `"201-1000"` \| `"1001+"` \| null | — | AECI-1310. Absent leaves the column alone, null clears it, as every field here. |
| `fundingStage` | `"Bootstrapped"` \| `"Pre-seed"` \| `"Seed"` \| `"Series A"` \| `"Series B"` \| `"Series C"` \| `"Series D+"` \| `"Public"` \| null | — | AECI-1310. Any other value fails validation for the whole promote, including `Acquired` and `Unknown`. Send those as null. |
| `crunchbaseUrl` | string \| null | — | **Accepted and ignored** since AECI-2513. The column is retired. Stop sending it at your convenience. |
| `ownershipType` | `"public"` \| `"private"` \| `"subsidiary"` \| `"nonprofit"` \| null | — | AECI-1310. Keep sending `publicPrivate`. |
| `headquartersSourceUrl`, `foundedYearSourceUrl`, `companySizeSourceUrl`, `publicPrivateSourceUrl`, `parentCompanySourceUrl`, `fundingSourceUrl` | `http` or `https` URL \| null | — | AECI-1310. The page the fact was read from. It becomes a public link, so anything else fails validation for the whole promote. A null fact with a URL is a negative check. `publicPrivateSourceUrl` covers `ownershipType` too. |
| `headquartersCheckedAt`, `foundedYearCheckedAt`, `companySizeCheckedAt`, `publicPrivateCheckedAt`, `parentCompanyCheckedAt`, `fundingCheckedAt` | string \| null | — | AECI-1310. When the fact was checked, as you stored it. See `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.23. |
| `sourceUrl` | string \| null | — | **Accepted and ignored (AECI-533).** Your own research source. Nothing in the live app read the stored copy, so promote stopped storing it. Keep or drop it as you like; AECI-1660 dropped the column (`0156`). |
| `verified` | boolean | — | **Accepted and ignored (AECI-520).** `vendors.verified` is the paid vendor-portal entitlement bit: it is set when AECi approves a vendor claim and cleared only by a deliberate entitlement action, so a routine push must not move it (previously a push carrying `verified: false` could silently un-verify a paying vendor). Still accepted so your existing build keeps validating; send it or don't, the server drops it. A newly created vendor is always `verified: false`. |
| `lastReviewedAt` | ISO-8601 string \| null | — | **The review signal (AECI-616).** Refused on a vendor-maintained record (§3.6a). Send it ONLY when a human actually re-checked this record; it becomes the date in the public "Reviewed <date>." maintenance marker. **Omitting it leaves the stored value untouched** — that is the point, so a routine re-push never re-advertises the record as freshly reviewed. `null` clears it. Rejected with a 400 if unparseable (stricter than the other free-form fields here, because a garbage value would render as *no date* and be indistinguishable from "never reviewed"). See §3.6. |

### 3.3 `product` (optional, singular)

Omit it entirely for a vendor-only / integration-only push (§3.5). When present:

**AECI-963 usefulness exception:** a product's `usefulness` applies only while stored `usefulness_source IS NULL`. Once a vendor has authored the block in the portal, promote no longer writes the column and reports the refusal in `preserved[]` (§4). See "Usefulness ownership override" below. *As built 2026-10-19 (AECI-1414): one-way again. The AECI-1407 lift at subscription end is withdrawn (ruling on AECI-1341).*

| Field | Type | Required | Notes |
|---|---|---|---|
| `ref` | string | ✅ | Unique local label; integrations reference it as their endpoint. |
| `supabaseId` | uuid \| null | — | Present *and still resolvable* → update; absent, **or pointing at a row that no longer exists** → create (see responsibility 4). |
| `name` | string | ✅ | |
| `productRole` | `"application"` \| `"connector"` \| `"hybrid"` | — | Defaults to `"application"`. |
| `categories` | string[] | — | Category **names or slugs**. Matched by slug, then by name. A miss goes to `skipped[]`; nothing is created (AECI-1048). See **Taxonomy resolution** below. |
| `audiences` | string[] | — | Audience names or slugs. Same rule as `categories`. |
| `phases` | string[] | — | Project-phase names or slugs. Same rule as `categories`. |
| `trades` | string[] | — | Trade names, slugs, **or aliases**. **Resolve-only, as are the three facets above.** See **`trades` resolution** below. |
| `usefulness` | `{ audiences: UsefulnessGroup[]; phases: UsefulnessGroup[] }` \| null | — | Per-audience / per-phase narrative value. `UsefulnessGroup = { slug \| name, points: string[] }` (≥ 1 point). Omitting it leaves the stored value untouched; `null` clears it. **Not always yours to write (AECI-963)** — see the exception above and **`usefulness` resolution** below. |
| `extensionOf` | `{ supabaseId }[]` | — | Host products this product is built within. **Must use `supabaseId`** (hosts are promoted separately). Like the other join sets, the stored hosts are **replaced** to match what you send, so omitting it clears them. Since AECI-710 the hosts render publicly ("Built within {host}", and the host's Extensions section, `STAGE_1_5_SPEC.md` §13.3b), and the post-commit purge also invalidates each named host's page. An extension is never an integration: do not also send an `integrations` edge between it and its host (review-side rubric I3). |
| `moduleOf` | `{ supabaseId }` \| null | — | **AECI-2343 (sender AECI-2342).** The platform this product is a module of ("Part of {platform}"). Omitting it leaves the link untouched; `null` clears it; a value sets or moves it. **Must use `supabaseId`**, and never also in `extensionOf`: both are a `400 VALIDATION_FAILED` before any job starts. A value that does not resolve, names this product, names a product that is itself a module, or is sent for a product that has modules goes to `skipped[]` with `kind: "module"`, and the stored link stays. A restated link writes nothing. A set or move audits `product.module_linked`, a clear `product.module_unlinked`. Unlike `extensionOf` it is not replaced on every push, so a push that omits it keeps the link. To convert an extension into a module, drop the parent from `extensionOf` and send it as `moduleOf` in the same push. An `extensionOf` host that is the product's platform after the push is refused into `skipped[]` with `kind: "extension"` (one pair holds one kind), and the module link stays. Contract: `STAGE_1_5_SPEC.md` §14.6. |
| `dataObjects` | string[] | — | **AECI-2343.** The data objects the module or platform holds: slugs or aliases of the `data_object` vocabulary, resolved find-only by slug then alias, as a claim's `dataObject` is. Omitting it leaves the list untouched; a value **replaces** it with the values that resolve (`[]` clears it); `null` is refused. A miss goes to `skipped[]` with `kind: "data_object"`. On a module, a value its platform's own list holds goes there too, with a "platform-wide" reason (§14.5). A product that is neither a module nor a platform after the push skips the whole field in one entry. **Fenced once a vendor or AECi edits the list** (`products.data_objects_source`): the list is not written and `preserved[]` gains `{ ref: <product ref>, kind: "data_objects" }`, advisory exactly as `usefulness` is. A restated list writes nothing; a change audits `product.data_objects_updated` with the slugs. Contract: `STAGE_1_5_SPEC.md` §14.6. |
| `lastReviewedAt` | ISO-8601 string \| null | — | **The review signal (AECI-616).** Refused on a vendor-maintained record (§3.6a). Send ONLY when a human actually re-checked this record. **Omitting it leaves the stored value untouched.** See §3.6. |
| `description`, `website`, `toolIntegrationsUrl`, `apiDocsUrl`, `logoUrl` | string \| null | — | |
| `summary` | string \| null | — | **AECI-2198.** The one-line summary the product hero shows. **Omitting it leaves the stored value untouched**, and `null` clears it. Promote trims it, collapses every run of whitespace (line breaks included) to one space, and stores an empty result as `null`. Over **155** characters after that, the whole payload is refused with `400 VALIDATION_FAILED` before any job starts, as for any other field violation. It is never truncated. `NULL` makes the hero show the clamped first paragraph of `description`. The review app sends it since AECI-2200 (2026-12-01). It also comes back to you in the §4d ownership mirror (AECI-2201). |
| `hasApiDocs` | boolean | — | **Accepted and ignored since AECI-534 (2026-11-09).** The column left the product, so a value is validated and then dropped. Stop sending it at your convenience; there is no lockstep deploy. |
| `researchStatus` | `"pending"` \| `"in_progress"` \| `"done"` \| `"blocked"` \| null | — | Stored. The admin catalog coverage page shows its distribution. |
| `priorityTier` | `"tier_1"` … `"tier_5"` \| null | — | |
| `googleTrendsIndex` | int 0–100 \| null | — | **No longer sent** since AECI-655 — still accepted and still persisted, so an older sender keeps working. |
| `toolIntegrationCheckNotes`, `researchNotes`, `adminNotes` | string \| null | — | **Accepted and ignored (AECI-533).** Your own curation notes. Nothing in the live app read the stored copy, so promote stopped storing them. AECI-1660 dropped the columns (`0156`). |
| `priorityScore` | number \| null | — | **Accepted and ignored (AECI-533).** As above. |
| `searchVolumeMonthly`, `redditMentions24mo` | int \| null | — | **No longer sent** since AECI-655, and **accepted and ignored** since AECI-533. As above. |

> Do **not** send `id`, `slug`, `createdAt`, `updatedAt`, or `promotionStatus` —
> they are server-managed. On promote, AECi sets `promotion_status = 'promoted'`.

> **Two different `promotion_status` vocabularies exist; this doc uses both.** They are
> not the same list and neither is wrong.
>
> - **Yours (the review app), seven values:** `unreviewed` · `needs_attention` ·
>   `approved` · `on_hold` · `promoted` · `retracted` · `rejected`. A **blank** stored
>   value means `unreviewed`, not missing. The pre-rename spellings are folded on read —
>   `pending` → `unreviewed`, `verified` → `approved` — and `ready` is **dead**, folding
>   onto `unreviewed` (nothing has written it since the vocabulary was introduced).
>   `retracted` is **reserved**: zero rows, no writer, no reader (§5.1). `approved` and
>   `promoted` both require `research_status = 'Researched'`, and research cannot be
>   walked back while a record is approved or promoted. By policy an AI may set
>   `needs_attention` but never `approved` or `on_hold`.
> - **AECi's own app-database column, five values:** `pending` \| `ready` \| `promoted` \|
>   `retracted` \| `rejected` (a CHECK constraint). In practice promote only ever writes
>   `'promoted'`, and nothing in AECi writes the other four — see
>   `apps/api/src/lib/data-quality.ts`. **Do not read AECi's list as a description of
>   yours.** Where this doc says `on_hold` (§3.4a) it means yours; where it says
>   `promotion_status = 'promoted'` on ingest it means AECi's.

**Taxonomy resolution — `categories` / `audiences` / `phases` (AECI-970, find-only since AECI-1048).** Each value is normalized with `slugify` and matched against the **existing** terms in two passes: first against each term's stored **`slug`**, then against `slugify` of each term's stored **`name`**. The slug pass always wins, so one term's name can never capture a value that is another term's slug. There is no alias pass, because these three tables have no `aliases` column. A hit is reported as `operation: "reused"` with the **stored** slug, which can differ from `slugify(value)` on a name-pass hit. The name pass is what absorbs the AECI-926 duplicate: a stored `Reality Capture (Scan-to-BIM)` whose slug is `reality-capture` takes an incoming `Reality Capture (Scan-to-BIM)`.

**A value that matches neither pass is not created.** It is dropped from the stored set and reported in `skipped[]` (§4) as `{ ref, kind: "category" | "audience" | "phase", reason }`, where `ref` is the product's `ref` and the reason reads `<kind> "<value>" did not resolve to the seeded vocabulary`. Skips are deduped by normalized key. A value that cannot be slugified at all is also a skip, not a `400 VALIDATION_FAILED`. No `<kind>.created` audit row is written, and every result is `operation: "reused"`. Before AECI-1048 a double miss created a term with no `description` and no `display_order`. That is why the shipped vocabulary now lives in one place.

> **How to add a term.** Edit `apps/api/seed/taxonomy.sql` in this repo and add the same term to the review app's copy of the vocabulary, in one change to each. `taxonomy.sql` is the only production writer of the three tables. Send the term in a promote only after the seed has been applied to the target environment. A skip of these kinds means the two vocabularies have drifted, and re-sending the same value will not clear it.

**`usefulness` resolution.** *(This describes what promote does with a block it is still allowed to write. Whether it is allowed at all is the AECI-963 exception above.)* The review app's source field nests `disciplines` and `phases`; it renames `disciplines` → `audiences` before sending (per AECI-121), so the payload key is always `audiences` — there is no `disciplines` alias. Each group names its taxonomy term by `slug` or `name`. **Like the `categories`/`audiences`/`phases` facet arrays above, usefulness groups never create a term** (the resolver reads stored terms only since AECI-1048, with no same-promote mints) — AECi resolves each group against an **existing** audience/phase term (by `slug`, then `name`, over the same two-pass key map the facet path builds — so a group's `name` matches a stored term's name even when that term's slug differs) and stores the canonical `{ slug, name }` it resolved to, plus the group's `points`, as slug-based `jsonb` on the product (`DATABASE_SCHEMA.md` §4.2; public shape `ProductUsefulness`, `API_CONTRACTS.md` §5.1). Within a facet, groups that resolve to the same term are merged (points concatenated, source order preserved). A group that resolves to no existing term is dropped from the stored value and reported in `skipped[]` (§4) with `kind: "usefulness"` and `ref` set to the product's `ref`. Send `usefulness: null` (or omit it) when there is no value for either facet; otherwise either facet array may be empty.

**`trades` resolution (AECI-542).** The `trade` facet is a **governed closed vocabulary** (`docs/TRADES_VOCABULARY.md`), so an incoming trade is **resolve-only**, as `categories` / `audiences` / `phases` (since AECI-1048), `usefulness` and `dataObject` are. What remains trade-only is the alias pass. AECi matches each value case-insensitively against the seeded `taxonomy_trades` rows by **`slug`, then `name`, then `aliases`** (so "HVAC", "Mechanical", and `hvac-mechanical` all land on the same term). A value matching nothing is **dropped from the stored set and reported in `skipped[]`** with `kind: "trade"` and `ref` set to the product's `ref` — it is **not** an error and **not** auto-created. This is deliberate: a typo minting `paving-contractors` alongside `paving-asphalt` would silently split a trade page's products across two permanent URLs. To add a term, change the vocabulary doc and re-seed (`TRADES_VOCABULARY.md` §3) — you cannot mint one by sending it.

Send `trades` only where the product has **trade-specific value** — trade-specific features, cost databases, templates, takeoff logic, or integrations. **Horizontal platforms (Procore, Autodesk Build, Bluebeam) get an empty array.** Most products carry no trades; that is the intended outcome, not missing data (`TRADES_VOCABULARY.md` §1.1). Any `productRole` may carry trades, connectors included. Omit the key entirely (or send `[]`) when there are none.

> **Omitting `trades` is not neutral — it clears them.** The key defaults to `[]`, and like every other join set the stored trades are **replaced** to match what you send (§5) — so **omitting `trades` and sending `trades: []` are identical, and both CLEAR the product's trades**. There is no "leave this alone" form. (`categories` / `audiences` / `phases` / `extensionOf` behave the same way; `trades` is the one worth calling out because its resolution is find-only.) The consequence for a sender: if a product has trade links and none of them resolve, **abort the promote** rather than dropping the key, because dropping it silently wipes trades that are already live.

### 3.4 `integrations[]`

Send only integrations where the product being promoted is **one of the two
endpoints**. The other endpoint must already be promoted (reference it by
`supabaseId`). If the other endpoint isn't promoted yet, **omit the integration**
— it will be created when that product is promoted.

> **The same ordering applies to `poweredByProduct`, but it fails differently.** An
> endpoint that cannot be resolved makes AECi skip the whole integration and report
> it in `skipped[]` — the row is never written. An unresolvable **connector** does
> not refuse the row: the integration IS written, just without
> `powered_by_product_id`. Since **AECI-730** that is reported in its own array,
> `result.unresolvedLinks[]` (§4), and it is **not** an error — see below.
>
> So **promote the connector product before any edge that names it.** An edge
> promoted first keeps a NULL FK until it is promoted again — promoting the
> connector alone does not repair edges already in the database, because promote is
> product-driven and those edges belong to their endpoints' bundles.
>
> **Reversed 2026-09-23 (AECI-1064): Zapier and Workato are promoted.** AECI-700 had
> parked both permanently, so every edge naming them reported an `unresolvedLinks`
> entry on every push. AECI-1064 reversed that. The admission test is now
> `product_role: connector`, and Zapier went live at `2026-09-23T05:34Z` and Workato
> at `07:43Z`. Their edges resolve from now on. Rows promoted before that kept a NULL
> FK until an **endpoint** was re-promoted, per the paragraph above. That re-promote
> ran on 2026-09-23: 14 endpoint products carried all 39 affected
> edges into `connector_evidenced_pairs`
> (`scripts/ops/2026-09-connector-attribution-repromote/`). Make, n8n and Boomi are
> still unpromoted, so their edges keep reporting `unresolvedLinks`.
>
> **Your stored value is never clobbered (AECI-730).** On an *update*, a connector
> that fails to resolve leaves `powered_by_product_id` exactly as it was rather than
> nulling it — so a correct FK set by an earlier promote survives a re-push. To
> actually *remove* a connector, send `poweredByProduct: null` explicitly; **omitting
> the key means "no opinion" and leaves the stored value alone.** (Before AECI-730
> both forms cleared it, and an unresolvable connector silently regressed a correct
> row.) `builtByVendor` behaves identically.
>
> `scripts/ops/2026-08-powered-by-backfill/audit.mjs` is the offline detector for
> rows in that state.

| Field | Type | Required | Notes |
|---|---|---|---|
| `ref` | string | ✅ | Unique local label. |
| `supabaseId` | uuid \| null | — | Present *and still resolvable* → update; absent, **or pointing at a row that no longer exists** → create (see responsibility 4). |
| `name` | string \| null | — | |
| `sourceProduct` | `{ ref }` \| `{ supabaseId }` | ✅ | One endpoint. `{ ref: <product.ref> }` for the product in this bundle. |
| `targetProduct` | `{ ref }` \| `{ supabaseId }` | ✅ | The other endpoint. |
| `builtByVendor` | `{ ref }` \| `{ supabaseId }` \| null | — | **The vendor that owns the integration** — the one a customer pays for it or gets it from — not whoever wrote the code (AECI-1021; the public label is "Offered by"). `ref` must name a vendor in `vendors[]`; otherwise use `supabaseId`. **Do not put a builder that is not a vendor of this product into `vendors[]` just to reference it** — every entry there becomes a vendor of the product (§3.2). Create it first with a vendor-only push (§3.5) and send its id. |
| `poweredByProduct` | `{ ref }` \| `{ supabaseId }` \| null | — | The connector that delivers this edge. **It must already be promoted** — see the warning below. Explicit `null` clears a stored connector; omitting the key leaves it untouched. |
| `mechanismKind` | `"native"` \| `"iPaaS"` \| `"marketplace-app"` \| `"api"` \| `"webhook"` \| `"partner"` \| `"integrator"` \| null | — | `integrator` added by AECI-721 — see the note below before sending it. The set is closed and is asserted against five other spellings of it (AECI-735). **Explicit `null` clears the stored kind; omitting the key leaves it untouched** (the §5 rule, restated here because the two are easy to confuse). One exception: on the §3.4a connector-evidenced path the field is **dropped entirely** — see that section. |
| `direction` | `"a_to_b"` \| `"b_to_a"` \| `"both"` \| null | — | **Changed by AECI-921 — both vocabularies are accepted.** Anchored to **this payload's own `sourceProduct` (A) and `targetProduct` (B)**, exactly like a claim's `direction`. The old spellings still land and are normalised on ingest (`one-way` → `a_to_b`, `bidirectional` → `both`), so nothing breaks if you send them; see the cutover note below. |
| `mechanismName`, `description`, `listingUrl`, `docsUrl`, `website`, `mechanismUrl`, `pricingModel`, `maturity`, `notes` | string \| null | — | |
| `claims` | `Claim[]` | — | Data-object claims carried by this integration. Defaults to `[]`. See **`claims` shape & resolution** below. |
| `lastReviewedAt` | ISO-8601 string \| null | — | **The review signal (AECI-616).** Refused on a vendor-maintained record (§3.6a). Send ONLY when a human actually re-checked this record. **Omitting it leaves the stored value untouched.** See §3.6. |

> **Cutover window for `direction` (AECI-921, opened 2026-09-14).**
>
> `integrations.direction` in the app DB moved from `one-way | bidirectional` to the claim
> vocabulary `a_to_b | b_to_a | both`, because the two-value form could not say "flows from the
> target to the source" and a whole class of edge needs to. The review app orders an integration's
> endpoints by **who built the connector**, so any edge whose builder is the data *consumer* — a BI
> tool reading a warehouse — was storing `one-way` and rendering the exact reverse (AECI-920).
>
> **Nothing breaks if you send nothing new.** The wire accepts both vocabularies and normalises the
> old one on ingest, because the two repos deploy separately and there is no moment at which both
> sides change spelling together.
>
> | You send | Stored | Note |
> | -- | -- | -- |
> | `"a_to_b"` | `a_to_b` | flows `sourceProduct` → `targetProduct` |
> | `"b_to_a"` | `b_to_a` | **new** — flows `targetProduct` → `sourceProduct` |
> | `"both"` | `both` | |
> | `"one-way"` | `a_to_b` | legacy, normalised |
> | `"bidirectional"` | `both` | legacy, normalised |
> | `null` | `null` | nobody established it |
> | anything else | — | `400` |
>
> **What closes the window:** the review app emitting the three-value form, and the 14 known
> inverted rows corrected to `b_to_a` (AECI-920). Until then `b_to_a` is expressible and unused.
> Removing the legacy spellings is a separate, later decision — do not read
> `LEGACY_INTEGRATION_DIRECTIONS` in `packages/shared/src/api/promote.ts` as a deprecation already
> in progress.

Direction is meaningful: `sourceProduct → targetProduct`, and `direction` says which way data
actually moves along it — those are two different facts, which is the whole of AECI-921.

**`integrator` (AECI-698 / AECI-721) — one sequencing rule, and it matters.** `integrator` replaces
`partner`: an SI or consultancy built and maintains the edge, neither endpoint vendor did. Two
things follow for the sender:

- **`partner` is still accepted**, and stays accepted until the review app has re-keyed its rows and
  re-promoted them. Removing it from the wire enum first would make the very push that carries the
  re-key fail validation.
- **Do not send `integrator` to an environment that has not applied migration
  `0027_powerful_killraven.sql`.** The wire schema accepts it from AECI-721 PR-A, and the app-DB
  `integrations_mechanism_kind_check` accepts it from PR-B's migration — which merged to `main` on
  2026-09-03, so **production does not have it until a prod promote carries that commit** (the
  merge puts it on staging; `promote-to-prod` is what applies it to the production database). Against an environment without
  it, an `integrator` payload passes Zod and then fails the CHECK **inside the promote Workflow's
  non-retried commit step** — a job failure rather than a clean `400`. `GET /api/version` reporting
  a commit at or after that migration is the signal that it is safe. This is a deployment caveat,
  not a code gap: both halves of the vocabulary landed together.

`iPaaS` also remains accepted, and **AECI-735 settled that it is retained permanently**, not
narrowing toward removal — see §3.4a. Three shipped predicates key off it (the AECI-705 attestation
gate, the Via lane, the powered hub) over a population that structurally cannot drain, so senders
should keep classifying edges as `iPaaS` under the existing rubric. `partner` is the only pending
retirement, and it follows AECI-712's re-key.

**`claims` shape & resolution (Stage 1.5).** A **claim** asserts that a particular
`dataObject` (e.g. RFIs, Models, Budgets) flows in a particular `direction` through
**this** integration (mechanism) row. Claims are nested under the integration they
belong to — the integration row is the anchor, so a pair of products connected by two
mechanisms that both move RFIs yields two claims (one per integration).

| Field | Type | Required | Notes |
|---|---|---|---|
| `dataObject` | string | ✅ | The data object's **slug or name/alias** (e.g. `"rfis"` or `"RFIs"`). Resolved **find-only** against AECi's seeded `data_object` vocabulary — see resolution below. |
| `direction` | `"a_to_b"` \| `"b_to_a"` \| `"both"` | ✅ | Where **A = the integration's `sourceProduct`** and **B = its `targetProduct`**. `both` = bidirectional. Always send it in that frame. AECi translates it to a context-relative `inbound`/`outbound` view when it renders a pair page. **On a connector-evidenced edge (§3.4a) AECi stores it re-anchored to the pair's A/B**, flipping `a_to_b` ↔ `b_to_a` when your source's id sorts second (AECI-996). Your payload never changes for this. |
| `attestations` | `Attestation[]` | — | Who affirms the claim. Defaults to `[]`. `Attestation = { source, asserted, introducedAt?, deprecatedAt?, note? }`. |

Each `Attestation`:

| Field | Type | Required | Notes |
|---|---|---|---|
| `source` | `"aeci"` \| `"vendor_a"` \| `"vendor_b"` | ✅ | Who attests. **Send only `"aeci"`.** The enum still carries `vendor_a` / `vendor_b` because the column does, but those slots are now live and are derived from product ownership in the vendor portal — they are not settable from a payload. Since AECI-604 a non-`aeci` source is **dropped and reported in `skipped[]`** (`kind: "claim"`) rather than written. |
| `asserted` | boolean | ✅ | `true` = this source affirms the claim; `false` = denies it. AECi seeds `true`. |
| `introducedAt`, `deprecatedAt` | ISO date string \| null | — | **Dormant in Stage 1.5** — version stamps accepted for forward-compatibility but unused. |
| `note` | string \| null | — | Optional provenance / source note. **Curation-internal — never rendered to readers** (AECI-779). Accepted and stored for curator QA, and suppressed at every reader mapper because `source` is always `aeci` here. Write for a curator, not for the public page: `ai_seed:` prefixes, scrape URLs and reasoning notes are fine and are what this field is for. |

> **Why there is no marker/length validation on `note` (AECI-779).** It would be unreachable. Since
> AECI-604 a non-`aeci` source is dropped into `skipped[]` rather than written, so promote can only
> ever write an `aeci` note — and every `aeci` note is already suppressed at read. A regex hunting
> for internal markers would be a gate that can never fire, over a field whose internal markers are
> legitimate. The reader-side suppression is the whole control; do not re-propose a promote-side one.

**`dataObject` resolution is find-only.** AECi matches the value against its seeded
`data_object` slugs, directly or via a known alias (case-insensitive). **An unmatched
term is not auto-created** — the claim is dropped and reported in `skipped[]` (§4) with
`kind: "claim"` and `ref` set to the enclosing integration's `ref`; it is never a `500`.
(This mirrors how the `usefulness` facet resolves against existing terms.)

**Withhold rule.** A claim rides with its integration and follows the same rule (§3.4):
send a claim only on an integration you are actually promoting (both endpoints resolve).
If you omit an integration because its far endpoint isn't promoted yet, omit its claims
too — they migrate when that integration does.

**`claims[]` replaces AECi curation only, not the whole claim set** — vendors author
claims and attestations of their own, and those survive a re-push. Read §5.2 before
relying on omission to remove a claim.

### 3.4a Connector-delivered edges leave `integrations` (AECI-721)

**Nothing in the payload changes. Where the row lands does.**

An integration whose `poweredByProduct` resolves to a product that is **neither of its own
endpoints** is a *connector-delivered* edge, and after AECI-721's migration it is stored in
`connector_evidenced_pairs` — the delivered tier's second table (`STAGE_1_5_SPEC.md` §13.1) — rather
than in `integrations`. Keep sending it exactly as you do today; the app routes it.

> **One field IS silently dropped on this path: `mechanismKind`.** The
> `connector_evidenced_pairs` table has no such column — connector-evidenced pairs are pinned to
> `mechanism_rank` 4 instead — so the editable projection for a connector-routed row omits the
> field by design (`apps/api/src/routes/promote.ts`, the `compact()` call in the
> connector-evidenced branch). Sending `mechanismKind` on such an edge is **not** an error and
> **not** reported in `skipped[]`; it simply has no effect. The rows this does *not* apply to are
> the ones that stay in `integrations` — see the two carve-outs below, whose `mechanismKind` is
> written normally.

Four consequences worth knowing:

- **A `poweredByProduct` equal to one of the edge's own endpoints stays in `integrations`.**
  Review-side Convention A stores *"product X ships a connector on platform C"* as one edge whose
  `powered_by` **is** C, and that self-reference is deliberate, not dirt (~152 catalogue rows;
  60 promoted). Routing it would render "Via Aquifer → Aquifer", and the destination table's
  `connector_evidenced_pairs_distinct_connector` CHECK refuses it outright.
- **The connector must be a promoted product.** `connector_evidenced_pairs.connector_product_id` is
  NOT NULL, so an edge naming an unpromoted connector cannot be routed. Those edges remain in
  `integrations` with a NULL `powered_by`, the population AECI-730 makes observable. Zapier and
  Workato were in that state until 2026-09-23, when AECI-1064 promoted both; Make, n8n and Boomi
  still are. **They keep `mechanismKind: "iPaaS"`,
  permanently** (AECI-735): it is the only thing marking them as connector-delivered once the FK is
  absent, and both the AECI-705 attestation gate and the product page's "Via" lane read it. Do not
  re-key them to `native` or unset because the connector lane now has its own tables.
  **Promote the connector first, then the pairs (AECI-2047).** An edge promoted before its
  connector is stuck in `integrations` once its owner claims it, because a claimed row never moves
  (§4b). So the owner's claim of an `integrations` row typed `iPaaS` with no `powered_by` is
  refused (`409 INTEGRATION_CONNECTOR_UNRESOLVED`) until the connector is recorded. That is the
  only form the live app can recognise: an edge typed `marketplace-app` whose connector did not
  resolve looks like a direct integration there, and its owner can claim it. Its only trace is
  the `unresolvedLinks[] { field: "powered_by" }` entry on the job that wrote it (§4a). So
  promote the connector product before its pairs, and re-promote each pair's endpoints after it.
  Treat a `powered_by` entry on a Sync Service pair as an action, not noise. The operator steps
  are `docs/runbooks/catalog.md` "Promoting a connector and its pairs".
- **`direction` is RE-ANCHORED, not re-encoded (amended by AECI-921).** It was a vocabulary
  translation; since AECI-921 you already send `a_to_b | b_to_a | both`, so what is left is an
  anchor change: your value is relative to **your** `sourceProduct` → `targetProduct`, while this
  table canonicalises the pair (`product_a_id < product_b_id`) and anchors against that. When the
  sort flips your two endpoints, both arrows flip with it. Lossless either way.
- **Claims ride with their integration, and are RE-ANCHORED with it (amended by AECI-996).** The
  migration preserves each edge's id verbatim as the evidenced pair's id, so a claim's stored anchor
  value never moves, only which table it points at. Its **direction** and its attestations'
  **vendor slots** do move, by the same rule as the row's own `direction` above: a claim is stored
  in the pair's A/B frame, so when your `sourceProduct` is endpoint B every one-way claim is stored
  flipped (`a_to_b` ↔ `b_to_a`) and every `vendor_a` / `vendor_b` slot swaps. `both` and `aeci` are
  their own mirrors. This applies on every write path: a fresh routed edge, a re-promote (the
  payload is re-anchored before it is matched, so ids stay stable), and both cross-table moves (an
  edge moving in is flipped into the pair frame, an edge moving back out is flipped back). When a
  flip would collide with a unique index (both one-way claims on one data object, or both live
  vendor slots on one claim) the rows keep their direction or slot and swap contents in place, so
  every row keeps its id. Each re-anchored row writes a `claim.reframed` / `attestation.reframed`
  audit entry. You send the same payload either way. Before AECI-996 promote copied claims across
  unchanged, which rendered one-way claims backwards on reversed pairs; the one-time repair is
  `scripts/ops/2026-09-evidenced-claim-direction-repair/`.
- **Re-sending a routed edge is an in-place UPDATE, and gaining a connector moves the row for you.**
  Because the id is preserved, you keep sending a migrated edge's `supabaseId` exactly as before:
  promote resolves it against **both** tables, so a re-promote of an already-routed edge updates the
  evidenced row in place (it does not mint a duplicate and collide on the `(connector, a, b)` unique
  index). And an edge you promoted earlier as an accountable-party integration that now names a
  third-party `poweredByProduct` is **moved** by that push — inserted into `connector_evidenced_pairs`
  under its existing id and its original `created_at` (AECI-1076), its claims and their vendor
  attestations re-homed with it, and the old `integrations` row dropped. No payload change and no separate call is needed for either.
- **Contests move with the edge too (AECI-1110).** A vendor's field contest
  (`integration_field_challenges`, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11b) is a cascade child of
  both tables. In both directions the move re-anchors every contest on the edge onto the
  destination row, open or closed, before it drops the source, in the same batch. Each one writes
  an `integration.contest.reanchored` audit row. A `direction` contest's two values flip into the
  new frame by the claims' rule above. One exception, on a move **into**
  `connector_evidenced_pairs` only: an **open** `mechanism_kind` contest is closed as `withdrawn`
  (`metadata.reason = 'edge-moved-to-connector-tier'`), because that table has no such column and
  your push has answered the question. It then moves like the rest, so its history stays. The
  submitting vendor gets a `closed_by_move` portal notification in the same batch (AECI-1120),
  so it learns why its contest closed. If a
  contest on the edge is filed, withdrawn or decided after AECi planned the move and before it
  committed, the promote rolls back and the job ends `errored` with
  `CONTEST_CHANGED_DURING_PROMOTE` (409). Nothing was written. Re-push under a new job id.
- **Private threads close on a move into the connector tier (AECI-1536).** The two companies
  may hold a private thread on a claim (`STAGE_2_ATTESTATIONS_SPEC.md` §15). Claims keep their id
  through the move, so a thread needs no re-anchoring. A move **into**
  `connector_evidenced_pairs` makes the edge connector-powered, and no company may attest to that,
  so every open thread on the edge's claims closes `not_attestable` in the same batch, with a
  `thread.closed` audit row each. A move back out reopens none. If a thread on the edge opens or
  closes after AECi planned the move and before it committed, the job ends `errored` with
  `THREAD_CHANGED_DURING_PROMOTE` (409). Nothing was written. Re-push under a new job id.
  **The same holds in place (AECI-1541).** A push that makes an `integrations` row
  connector-powered without moving it closes its open threads `not_attestable` the same way.
  That is an `iPaaS` or `integrator` `mechanismKind`, or a `poweredByProduct` that is one of
  the endpoints. An omitted or unresolvable key keeps the stored value and closes nothing.

- **Clearing the routing key moves the edge back, and only an EXPLICIT `null` does it
  (AECI-888).** The three carve-outs above are written as *initial routing* rules; these are the
  *transition-out* rules, and they are not symmetric with them, because §3.4's absent-means-untouched
  rule applies to the routing key like any other column.

  | `poweredByProduct` in your payload | what happens to an edge already in `connector_evidenced_pairs` |
  |---|---|
  | a resolved third product | updated in place, as above |
  | **`null`** | **moved to `integrations`** under its existing id, claims re-homed off `connector_evidenced_pair_id`, contests re-anchored (AECI-1110), the pair row dropped |
  | **omitted** | **stays where it is.** "No opinion" is not a de-route — the stored connector still applies |
  | present but **unresolvable** | **stays where it is**, stored connector preserved, reported on `unresolvedLinks` (AECI-730) |

  The one exception to "omitted stays": if the inherited connector has since become one of the
  edge's own endpoints, that is Convention A (§13.2a) and the destination's
  `connector_evidenced_pairs_distinct_connector` CHECK would reject the row and fail the whole
  batch. Such an edge moves to `integrations` and carries the connector in
  `powered_by_product_id`, which is where the ~60 production self-referential rows keep theirs.

  **Two properties to know before relying on this.** A `supabaseId` that resolves in *either*
  anchor table is no longer reported on `staleSupabaseIds` — before AECI-888 a pair-table id
  looked dead, took the create branch, and left the original addressable by nothing (AECI-798;
  diagnosis in `scripts/ops/2026-09-roofr-qbo-connector-orphan/README.md`). And the move out is
  **lossy on `mechanismKind`**: `connector_evidenced_pairs` has no such column, so the value was
  dropped on the way in and only your payload can supply it on the way back. Restate it whenever
  you clear `poweredByProduct`, or the edge lands with a null mechanism.

### 3.5 Vendor-only (or integration-only) push

To push **just an edited vendor** live — without touching its product — send only
the `vendors[]` array with the vendor's stored `supabaseId`:

```json
{
  "vendors": [
    {
      "ref": "v1",
      "supabaseId": "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed",
      "companyName": "Autodesk",
      "website": "https://www.autodesk.com",
      "headquarters": "San Francisco, CA"
    }
  ]
}
```

The vendor row is updated in place; nothing else is touched. The response has
`"product": null` and empty `taxonomy`/`integrations`. The same works for an
integration-only push (send only `integrations[]`) — but note that without a
`product` in the payload, every integration endpoint must be referenced by
`supabaseId` (you can't use `{ ref: ... }`, since there's no product to point at).

> Creating a brand-new vendor with no product is allowed (omit `supabaseId`), but
> the usual flow is: vendors are created the first time their product is promoted,
> and this vendor-only form is for **editing** an already-promoted vendor.
>
> **One create path does depend on this form (AECI-1019, review PR #128).** When an
> integration's `builtByVendor` is a vendor with no `supabaseId` yet, the review app
> pushes that vendor alone first, under a deterministic `jobId`
> (`<vendorRecId>-builder-<n>`), waits for the job, stores the returned id, and only
> then sends the product bundle with `builtByVendor: { supabaseId }`. It does **not**
> add the owner to the bundle's `vendors[]`, because that would make it a vendor of
> the product (§3.2). A vendor created this way has a public page with no products;
> under the AECI-1021 ownership definition that shape is a warning sign, since an
> owner nearly always has a product of its own.

### 3.6 `lastReviewedAt` — the review signal (AECI-616)

Accepted on `vendors[]`, `product`, and `integrations[]`. It is the only way the
public **maintenance marker** gets a date:

> AEC Integrations maintained · **Reviewed** March 4, 2026

**The contract is that absence means "untouched."** Omit the field and the stored
`last_reviewed_at` keeps whatever it had; send an ISO-8601 timestamp and it advances;
send `null` and it clears. Nothing else in the promote path writes it.

**Why it isn't derived server-side.** The obvious implementation — stamp `now()` on
every promote — is exactly what this design refuses. AECi's own `updated_at` already
does that, and it is useless as a freshness signal precisely because of it: promote
re-asserts `promotion_status='promoted'` on every re-push, so production has 60
products sharing one `updated_at` day and 40 sharing another. A date that refreshes
itself without anyone re-checking the record is worse than no date, because readers
believe it.

**So this field carries an obligation.** Send it when a curator genuinely re-verified
the record — not on every sync, and not as a default in your push builder. If it ends
up stamped on every push it becomes `updated_at` with extra steps, and the marker goes
back to lying. There is no server-side check that can catch that; the discipline lives
on your side.

Nothing is backfilled: every record promoted before this field existed reads
`last_reviewed_at: null` and renders bare attribution with no date, until a real review
supplies one.

**`maintainedBy` is not accepted.** The `'vendor'` value is set by the vendor's own
work in the portal — an attestation, a profile save, a product save, or a version
write (AECI-981) — and on an integration it is cleared when the last attestation is
retracted. If the payload carried it, a routine push would silently take a record
back off a vendor's name — the same failure `verified` had before AECI-520 (§4a).

### 3.6a The fence: `lastReviewedAt` is refused on a vendor-maintained record (AECI-981)

**Send `lastReviewedAt` for a record a vendor maintains and it will not be written.**
The row still lands; only the date is refused, and you get a receipt:

```json
{ "ref": "p1", "kind": "review-signal",
  "reason": "product is vendor-maintained; lastReviewedAt is not written to a record AECi does not maintain" }
```

**Why.** The marker renders this one column with a different verb per branch:

> AEC Integrations maintained · **Reviewed** March 4, 2026
> Vendor maintained · **Updated** September 16, 2026

So an AECi review date on a vendor-maintained row does not read as "AECi checked
this" — it reads as "the vendor updated this on that date", crediting AECi's work to
someone else. The same reasoning is why the pair-page header takes its date only from
mechanisms in the winning branch (`STAGE_2_ATTESTATIONS_SPEC.md` §13.5).

**What to do with it.** Nothing, usually. It is **not an error**, the response is
still `200`, and re-sending will not clear it — there is no retry that helps. If the
record genuinely needs an AECi review date, the vendor has to stop maintaining it
first. `reason` names the entity type because a `review-signal` entry carries only
the payload `ref`, and refs are unique within their own array rather than across
them.

**It fires only on an explicitly supplied value.** Omitting the field is the normal
path and earns no receipt, for the reason §13.8 gives: a signal that fires on every
push means nothing. If you start seeing these on routine syncs, the fix is almost
certainly on your side — check whether your push builder is setting `lastReviewedAt`
by default, which §3.6 asks it not to.

Applies to all four entity types that carry the column: `vendors`, `products`,
`integrations`, and connector-evidenced pairs.

**It fires only for a record that is written.** An edge promote skips whole earns no
receipt, because its date was never considered. That covers a claimed or vendor-created
edge (§4b) and a `VENDOR_OWNED_TWIN` skip (§4c). Each is reported once in `skipped[]`, by
its own entry (AECI-1101).

---

## 3a. Connector-catalogue pages (`POST /api/promote/connector-catalog`, AECI-714)

A separate body shape on a separate path, sharing everything else. It mirrors the review
app's connector-lane model into AECi — catalogues, their crawled listings ("stubs"),
stub↔product mappings, the connector's pairs (the ones the vendor published a page for, and —
since AECI-906 — the ones you derived yourself from a closed connector list), and since AECI-891
the data-object **claims anchored on those pairs**.

**AECi holds the FULL mirror, including the misses.** Send every stub, not just the mapped
ones: the question the lane answers is *"is this new listing one of ours?"*, and the ~3,342
undecided stubs are the triage queue the AECi connector admin screen works from. It is also
what makes the eventual per-iPaaS management handover a lane freeze rather than a data
migration.

### One page = one complete job

A catalogue is far too large for one request, so it arrives paged, and **each page is an
independent promote job**: its own `jobId`, its own `202`, its own poll, its own atomic
commit. There is deliberately **no atomicity across pages** — one job ledger protects one
commit. Upserts use *your* record id, and natural-key replacement handles re-created mappings
and surfaces. This means:

- re-sending a page is harmless, and a page re-sent with nothing changed writes **nothing**;
- a half-finished catalogue sync is always safe to simply re-run from page one;
- **order does not matter**, though sending stub pages before pair/mapping pages avoids skips.
  That includes a re-created mapping or surface arriving pages before the delete of its stale
  twin: since AECI-2439 the new row replaces the old one (see "Natural-key replacement" below).
  Since AECI-2440 the same holds for a re-created reach claim, unless a guard below keeps the old one.

**Since AECI-892 (2026-09-14) a page that changes anything also purges edge cache — and the wire
shape is unchanged.** §13.7's endpoint reach line is the first public surface reading these tables,
so the commit is followed by a cache purge for the connector product plus every endpoint whose reach
moved. Nothing about that is visible to you: no new request field, no new response field, and the
`counts` / `skipped` envelope is byte-identical. Two consequences worth knowing anyway. A re-sent
page that changes nothing still purges **nothing**, so a nightly no-op sync costs no cache churn.
And a page carrying only `pairs[]` — which is what a derived-pair materialisation looks like, 669
rows and not one mapping — does repaint both endpoints of every pair it moves.

Ceiling: **500 rows per page**, counted across `surfaces` + `stubs` + `mappings` + `pairs` +
`claims` + `deleted`. Over that is a `400`.

### Body

```jsonc
{
  "jobId": "mindcloud-page-3-1754963400",
  "catalog": { /* the catalogue header — send it on EVERY page */ },
  "page":    { "index": 3, "of": 8 },
  "surfaces":[ /* 0+ */ ], "stubs": [ /* 0+ */ ],
  "mappings":[ /* 0+ */ ], "pairs": [ /* 0+ */ ],
  "claims":  [ /* 0+ */ ],                        // AECI-891; anchored on a reached pair
  "deleted": { "surfaces": [], "mappings": [], "claims": [] }  // optional; explicit hard deletes
}
```

**Ids are yours.** Every `id` below is *your* record id, and it becomes the AECi primary key
verbatim. That is why this arm returns no ID map: you already know every id you sent, and
there is nothing to persist or to strand.

#### `catalog` (required, on every page)

| Field | Type | Required | Notes |
|---|---|---|---|
| `id` | string | yes | Your catalogue record id. |
| `connectorProductId` | uuid | no | The connector platform's **AECi product id**. Omit it if the platform isn't promoted — the whole page is then reported in `skipped[]` as `kind: "connector-catalog"`, which is **not an error**. |
| `connectorAuthorship` | enum | no | `platform` \| `partner` \| `mixed` — who actually *builds* the connectors. |
| `notes` | string | no | |

`managedBy` is **not accepted** (AECI-720). Who authors a catalogue is held *and* enforced
AECi-side — the review app is the component being decommissioned, so the surviving system owns
who-controls-what. A catalogue starts `review` by column default, and only an AECi operator moves
it. Sending the field is harmless (unknown keys are stripped) but it will not do anything, and
you cannot use it to un-freeze a catalogue that has been handed over. See §3a's rejection below.

#### `surfaces[]` — one per index URL you crawl

| Field | Type | Required | Notes |
|---|---|---|---|
| `id` | string | yes | |
| `surfaceRole` | string | yes | Free-form; `apps` / `pairs` / `sources` / `destinations` / `all` today. Unique per catalogue. |
| `indexKind` | string | no | Free-form; `sitemap` / `toc` / `json_api` / `html` today. |
| `indexUrl` | string | no | |
| `lastIngestedAt` | ISO-8601 | no | The **"as of" date** AECi renders beside every reachability claim. Keep it current — it is the freshness signal the connector lane is judged on. |
| `notes` | string | no | |

#### `stubs[]` — every listing, mapped or not

| Field | Type | Required | Notes |
|---|---|---|---|
| `id` | string | yes | |
| `slug` | string | yes | Unique per catalogue. |
| `label`, `url`, `directionRole` | string | no | `directionRole` is free-form. |
| `actionCount` | integer | no | |
| `actions` | json | no | **Omit it when you have never fetched the inventory.** Null means *never fetched*, not *no actions*; AECi will not publish "this connector does nothing" from an absence. |
| `actionsHash`, `actionsFetchedAt` | string | no | |
| `previousLabels` | string[] | no | |
| `meta` | json | no | |
| `firstSeenAt`, `lastSeenAt` | ISO-8601 | **yes** | No defaults on this side, deliberately — a default would mask a sender bug as a plausible timestamp. |
| `removedAt` | ISO-8601 | no | The tombstone. Stamp it only off a **complete** ingest run; a truncated fetch is indistinguishable from a vendor deleting half their catalogue. |

#### `mappings[]` — the stub↔product assertions

| Field | Type | Required | Notes |
|---|---|---|---|
| `id` | string | yes | |
| `stubId` | string | yes | Yours. If the stub is neither on this page nor already stored, the mapping is skipped as `kind: "connector-stub"` — re-send it after the stub page. |
| `productId` | uuid | conditional | The **AECi product id**. Required for `mapped` / `ruled_out`; **forbidden** for the other three. If you hold no AECi id yet, omit it: the row is skipped as `kind: "connector-mapping"`, not rejected. |
| `status` | enum | yes | `mapped` \| `ruled_out` \| `out_of_scope` \| `no_record` \| `ambiguous_parked`. There is **no `pending`** — absence of a row is pending. |
| `confidence` | enum | no | `low` \| `medium` \| `high`. |
| `evidenceUrl` | string | no | Per row, not per stub. |
| `decidedBy` | string | no | **The publication gate.** A row decided by your automatic pass (`auto-name-match`) computes but never publishes; only a named human's decision reaches a public surface. |
| `decidedAt`, `checkedAt` | ISO-8601 | no | |
| `notes` | string | no | |

`catalogId` is **not accepted** — AECi derives it from the page's own catalogue, so a
malformed payload cannot break the invariant the triage counts depend on.

Two families, and they may not cross: `mapped` / `ruled_out` name a product and several may
sit on one stub; the other three assert there is none to name and **at most one** may sit on
a stub. Both rules are enforced at the kick-off, so a violation is a fast `400` rather than a
rolled-back page.

#### `pairs[]` — the connector's pairs, published or derived

| Field | Type | Required | Notes |
|---|---|---|---|
| `id` | string | yes | |
| `stubAId`, `stubBId` | string | yes | **Canonically ordered: `stubAId < stubBId`.** Vendors publish both directions as separate pages; without the ordering every pair arrives twice. A reversed pair is a `400`. |
| `urlAToB`, `urlBToA` | string | no | Either may be absent. |
| `surface` | enum | no | `curated` \| `generated` \| `derived` \| `unknown` (default). **This is the field that decides publication** — AECi publishes the curated set, refuses to publish an auto-generated cross-product, and counts a `derived` pair toward reach without publishing it anywhere. |
| `classifiedAt` | ISO-8601 | no | |
| `firstSeenAt`, `lastSeenAt` | ISO-8601 | **yes** | |
| `removedAt` | ISO-8601 | no | |

**`derived` means there is no page (AECI-906, 2026-09-13).** The other three values classify a
page you found: `curated` the vendor hand-published, `generated` their automation produced,
`unknown` exists but nobody has read it. `derived` says **you enumerated the pair yourself** from
a closed and published connector list, and no page exists at all. Send it whenever that is what
happened. Do not send `unknown` instead — `unknown` promises a page — and do not leave the field
to its default for the same reason.

AECi counts a `derived` pair toward reach and publishes it on no surface: §13.7's publication
rule needs the vendor's own provenance and "as of" label, and there is nothing to point it at.
So a `derived` row never becomes a pair page, a comparison column, or an outbound link. The first
669 arrived on 2026-09-13 for **Kroo Connector** and **Trimble AppXchange** (upstream AECI-890,
review-repo PR #110).

It **can** carry claims, including a `derived` one — the anchor below applies no `surface`
predicate (AECI-891, same day). That is not a publication route: a claim on a reach anchor renders
nowhere at all today, and the publication rule in the paragraph above is unchanged.

#### `claims[]` — data-object claims anchored on a REACHED pair (AECI-891)

**Operator ruling, 2026-09-13: a claim can anchor to a reached pair, and AECi carries it.** This
is the array that lands it. It exists because the review app has always let a claim sit on one of
its own `connector_pairs` rows, and AECi previously had nowhere to put such a claim — so the I24
sweep that retires a delivered row would have destroyed the claim it carried rather than moving it
to the right shelf.

**Read the anchor literally, and do not treat it as equivalent to the product arm's.** A claim
nested under an `integrations[]` entry (§3.4) says *somebody built this and this data object flows
through it*. A claim here says only *these two ends are joinable through this connector*. Nobody
built anything. AECi stores the two on different anchor columns for exactly that reason
(`DATABASE_SCHEMA.md` §5a.1), and a surface that rendered them identically would convert reach into
a delivery claim.

| Field | Type | Required | Notes |
|---|---|---|---|
| `id` | string | yes | **Your `claims` record id**, and the upsert key — see the first rule below. Duplicated within one page it is a `400`. |
| `connectorPairId` | string | yes | **Your `connector_pairs` record id**, the same id you sent in `pairs[]`. If the pair is neither on this page nor already stored, the claim is skipped as `kind: "claim"` and is re-sendable — send pair pages before claim pages if you want to avoid that. |
| `dataObject` | string | yes | Slug or name/alias, resolved **find-only** against AECi's seeded vocabulary, exactly as §3.4 describes. An unmatched term is skipped, never auto-created. |
| `direction` | `"a_to_b"` \| `"b_to_a"` \| `"both"` | yes | **A is the pair's `stubAId` end and B its `stubBId` end** — not the two products in alphabetical order, and not whichever direction the connector's page happens to be written in. The canonical `stubAId < stubBId` ordering is the only thing that makes this stable, which is why a reversed pair is a `400`. |
| `attestations` | `Attestation[]` | — | Same shape and the same `aeci`-only rule as §3.4. |

Four rules, and each one is inherited from **this** arm rather than from the product arm's
`claims[]` — do not carry §5.2's replacement semantics across:

- **Your record `id` is the upsert key, not the identity triple.** That is the opposite of the
  product arm, and deliberately so: a page is a *slice* of a catalogue, so identity matching would
  let page 2 silently overwrite what page 1 wrote. Every other table on this endpoint is keyed the
  same way. A page re-sent with nothing changed writes nothing at all, including no `audit_log`
  row. AECi's `claims_identity_key` `(anchor, dataObject, direction)` is still unique, so a
  *second* record id asserting an identity another claim already holds is reported in `skipped[]`
  rather than failing the page.
- **Absence never deletes.** On a paged mirror a claim missing from this page is a claim on another
  page, so this array is additive. Removal is explicit: put the record id in `deleted.claims[]`
  below. Deleting a claim cascades its attestations. A vendor-origin claim is never deleted by
  promote — it lands in `skipped[]` instead. A claim the two companies hold a private thread on is
  deleted as any other, and its thread is detached and closed `claim_removed` in the same batch
  (AECI-1536). That cannot happen on a reach claim today, because a connector-powered edge gets no
  thread (`STAGE_2_ATTESTATIONS_SPEC.md` §15.2).
- **Count claims toward the 500-row page ceiling**, with `surfaces` + `stubs` + `mappings` +
  `pairs` + `deleted`. **A claim counts as itself plus each of its attestations**, because the
  ceiling bounds statements and a claim emits one per attestation.
- **A reach claim is not attestable and renders nowhere.** AECi's attestation authority scopes to
  integration-anchored claims, so no vendor can be asked to affirm one; and the reachable pair page
  is **AECI-716**, unbuilt. The claim lands, stays queryable, and reaches no reader surface today.
  That is a deliberate carve-out, not a missing feature.

#### `deleted` (optional) — the only hard deletes

`{ "surfaces": [id, …], "mappings": [id, …], "claims": [id, …] }`. Necessary because in a paged
mirror **absence cannot mean deletion** — a row missing from this page is a row on another page.
Only these three entities are hard-deleted; stubs and pairs retire via the `removedAt` tombstone.
`claims` joined the list with AECI-891, for the same reason `mappings` is on it: the review app
hard-deletes a claim, and this arm has no wholesale-replace pass that would notice its absence.
Deleting a claim cascades its attestations. An id that no longer exists writes nothing; a
vendor-origin claim is refused and reported in `skipped[]`. A private thread on a deleted claim is
detached and closed `claim_removed`, as on the product arm (AECI-1536).

#### Natural-key replacement (AECI-2439)

Your record id is the upsert key, but it is not your whole identity. A mapping is also unique on
`(stubId, productId)`, a stub-level decision on `stubId`, and a surface on `surfaceRole` within its
catalogue. You re-key a row when you delete it and re-create it. You page deletions after every
insert, so the re-created row can arrive pages before the delete of the stale one.

When an incoming mapping or surface takes a key held by a stored row of a **different id in the
same catalogue**, AECi deletes the stored row in the same batch and writes yours. Your row is the
truth for your catalogue. The incoming row counts as `updated`. The stored row is named in the
response's `replaced[]` and in the page's audit row. Your later delete of that id is then a no-op
that still counts in `deleted`.

- **Not replaced:** a row this page already deletes, a row this page re-asserts in any form, and
  any row in another catalogue. A page naming another catalogue's stub still fails on the unique
  index.
- **When your page still holds the key, your new row is skipped.** If the page re-asserts the
  stored row and that row is skipped, or stays on the same key, your new row is reported in
  `skipped[]` as `kind: "connector-mapping"`. Re-send it once the other row moves or is deleted.
- **A replacement is verified at commit.** If another write moves the stored row between AECi's
  plan and its commit, the whole page fails with `CONNECTOR_ROW_CHANGED_DURING_PROMOTE` and writes
  nothing. Re-send it with a new `jobId`. So `replaced[]` never names a row the page did not
  remove.
- **Stubs and pairs are never replaced.** You never hard-delete them, and deleting one would
  cascade its mappings, pairs and reach claims. A clash on `(catalog, slug)` or on a pair's stub
  pair still fails the page.
- **Reach claims are replaced too, with two guards (AECI-2440, ruled 2026-12-16).** A claim's
  natural key is `(connectorPairId, dataObject, direction)`, which `claims_identity_key` holds to
  one row. When an incoming claim takes the identity of a stored claim of a different id, AECi
  deletes the stored claim in the same batch and writes yours. Its attestations go with it. It
  is named in `replaced[]` with `entity: "claim"`, and the incoming claim counts as `updated`.
  The stored claim is **not** replaced, and your claim is still skipped with the "claim identity
  is unique" reason, when:
  - the stored claim is vendor-origin, because promote never deletes a vendor's claim;
  - the stored claim has an **open** private thread, because a re-key does not close a live
    conversation;
  - your page re-asserts the stored claim, or a second claim on your page asserts the identity.

  A stored claim whose threads are all closed is replaced. Those threads are detached first, as
  a `deleted.claims` delete detaches them. If a thread opens on it between AECi's plan and its
  commit, the page fails with `THREAD_CHANGED_DURING_PROMOTE`. If another write changes the
  stored claim in that window, the page fails with `CONNECTOR_ROW_CHANGED_DURING_PROMOTE`. Either
  way nothing is written; re-send the page with a new `jobId`.

### Response

The poll returns a result carrying `kind: "connector"` — the discriminant that tells it from a
product bundle's ID map:

```jsonc
{
  "kind": "connector",
  "catalogId": "rec76C362381D6CDF",
  "page": { "index": 3, "of": 8 },
  "counts": {
    "catalogs": { "created": 0, "updated": 0, "unchanged": 1, "deleted": 0, "skipped": 0 },
    "surfaces": { "created": 0, "updated": 0, "unchanged": 2, "deleted": 0, "skipped": 0 },
    "stubs":    { "created": 412, "updated": 6, "unchanged": 82, "deleted": 0, "skipped": 0 },
    "mappings": { "created": 0, "updated": 0, "unchanged": 0, "deleted": 0, "skipped": 3 },
    "pairs":    { "created": 0, "updated": 0, "unchanged": 0, "deleted": 0, "skipped": 0 },
    "claims":   { "created": 0, "updated": 0, "unchanged": 0, "deleted": 0, "skipped": 0 }
  },
  "skipped": [
    { "ref": "recMapAdp0000001", "kind": "connector-mapping",
      "reason": "the mapped product is not promoted yet (send the mapping again once it is)" }
  ]
}
```

`unchanged` is the number worth watching: a steady-state re-sync should report it for
everything, and that is the proof the page was a true no-op.

**`replaced[]`** appears only when the page replaced a stored row on its natural key (see
"Natural-key replacement" above). Each entry is
`{ "entity": "mapping" | "surface" | "claim", "id": "<stored id deleted>", "replacedBy": "<your id>", "key": { … } }`.
The `key` holds `stubId` plus `productId` (or `status` for a stub-level decision), or `surfaceRole`,
or for a claim `connectorPairId`, `dataObjectId` (AECi's resolved term id) and `direction`.

**Always inspect `skipped[]`.** On a full-mirror sync a `complete` job that dropped 200
mappings looks identical to one that dropped none. The four structural connector kinds are
`connector-catalog`, `connector-stub`, `connector-mapping` and `connector-pair`; all four mean
*"this could not be resolved yet"*, never *"policy said no"*, and all four are re-sendable.

**That "always re-sendable" reading stopped being true with AECI-891.** Claims skip under
`kind: "claim"`, and only **one** of their six reasons is re-sendable — a pair this page has not
carried yet, which self-heals on the next sync. The other five are terminal and mean exactly the
*"policy said no"* this section says a skip never means: the pair belongs to a different
catalogue (which is how a claim is stopped from writing around a vendor-managed freeze, since a
claim carries no `catalog_id` of its own), the `data_object` missed the closed vocabulary, the
identity is already held by another record, or the claim or attestation is vendor-authored and
promote may not touch it. Since AECI-2440 the identity reason only fires when the record holding
it is vendor-origin, has an open private thread, or is re-asserted on the same page; any other
holder is replaced. **Re-sending a page will not clear any of those five.** Read the reason
constant, not just the count.

### One refusal that is NOT a skip: a vendor-managed catalogue (AECI-720)

Per iPaaS, a catalogue can be handed over to its vendor. When an AECi operator flips
`managed_by` to `vendor`, **the review lane freezes for that catalogue and no other**: every page
you send for it fails the job with `CATALOG_VENDOR_MANAGED` (a `409`-class code) and writes
nothing at all — no rows, no ledger row, no audit row.

That is deliberately an **error and not a `skipped[]` entry**, because the four skip kinds above
all promise *"could not be resolved yet"* and *"re-sendable"*, and this is neither. **Re-sending
will not help, ever.** If a catalogue genuinely needs to return to review authorship, an AECi
operator flips it back — ask, don't retry.

Three properties worth knowing:

- **It is checked before the unpromoted-connector skip.** A vendor-managed catalogue whose
  platform is also unpromoted still rejects rather than reporting a re-sendable skip. A policy
  refusal must not look like a resolution problem.
- **The rejection is per job, and every page behaves identically.** One job is one page is one
  catalogue, and the check does not depend on page contents.
- **A mid-sync flip does not roll anything back.** Pages committed before the flip stay
  committed; pages after it reject. AECi's copy is current either way — that is the whole reason
  handover is a lane freeze rather than a data migration.
- **"After the flip" means commit time, not plan time (AECI-1084).** The check runs twice: once
  when the page is planned, and again inside the page's own batch. A page planned before the
  flip and committed after it fails the same way, with `CATALOG_VENDOR_MANAGED`, and writes
  nothing — no rows, no ledger row, no audit row. So a vendor's mapping edit made in that window
  is never overwritten. Treat this job like any other refusal: do not retry it.

## 4. Response

The kick-off returns `202 { jobId, status: "queued" }` (§2.1). **The ID map below is
what `GET /api/promote/jobs/{jobId}` returns in `result` once `status` is
`"complete"`.** Persist every `id`; `operation` tells you what happened.

```jsonc
{
  "jobId": "recAbC123XyZ-m0kq3f-9c1ea47b",
  "status": "complete",
  "result": {
    // ↓ exactly the shape the old synchronous 200 returned
    "vendors": [ /* … */ ],
    "product": { /* … */ },
    "integrations": [ /* … */ ],
    "taxonomy": { /* … */ },
    "skipped": [ /* … */ ],
    "preserved": [ /* … */ ],
    "unresolvedLinks": [ /* … */ ]
  }
}
```

The `result` object in full:

```jsonc
{
  "vendors": [
    { "ref": "v1", "id": "8f3…", "slug": "autodesk", "operation": "created" }
  ],
  "product":   { "ref": "p1", "id": "a12…", "slug": "revit", "operation": "created" },
  "integrations": [
    { "ref": "i1", "id": "c44…", "operation": "created", "sourceSlug": "revit", "targetSlug": "navisworks" }
  ],
  "taxonomy": {
    "categories":  [ { "slug": "bim", "id": "d01…", "operation": "reused" } ],
    "audiences":   [ { "slug": "architecture", "id": "e02…", "operation": "reused" } ],
    "phases":      [],
    "trades":      [ { "slug": "electrical", "id": "f03…", "operation": "reused" } ]
  },
  "skipped": [
    { "ref": "i7", "kind": "integration", "reason": "source or target product is not promoted yet" }
  ],
  "preserved": [
    { "ref": "i1", "kind": "claim", "reason": "vendor-origin claim left untouched (not AECi-curated)", "count": 2 }
  ],
  // The integration DID land — only this one link didn't. See the bullet below.
  "unresolvedLinks": [
    {
      "ref": "i1",
      "field": "powered_by",
      "supabaseId": "7c1…",
      "outcome": "unset",
      "reason": "poweredByProduct 7c1… is not promoted in AECi; powered_by_product_id left unset"
    }
  ]
}
```

- An integration is **absent** from `integrations[]` when it was skipped, which
  includes an integration its owner has **claimed** (§4b, `kind: "integration"`).
- `product` is `null` when you didn't send one (a vendor-only / integration-only
  push) **or when the product was blocked** because an owned vendor owns it
  (§4a); otherwise it carries the product's `id`, `slug`, and `operation`. Tell
  the two apart by looking for a `skipped[]` entry with `kind: "product"` and
  your product's `ref`. It is also `null` when a new product for an owned vendor was
  stored as a proposal (§4a, AECI-1416). That `skipped[]` entry then carries
  **`proposalId`**, the AECi id of the proposal, so you can record that the product was
  sent and must not be sent again. A refused re-send carries the existing proposal's
  `proposalId` too. `proposalId` is optional and additive: a result stored before
  AECI-1416 never has it, so tolerate its absence.
- Map each returned `id` back to your record by its `ref` (or, for taxonomy, by
  `slug`) and store it.
- `operation`: `created` | `updated` for vendors/product/integrations;
  `created` | `reused` for taxonomy. **Every taxonomy result is `reused`** —
  since AECI-1048 promote resolves categories, audiences, phases and trades find-only,
  so it can only ever match an existing term. `created` stays in the type because a
  replayed job from before AECI-1048 returns its stored response, and prod history
  holds such results (6 categories, 3 audiences, 2 phases).
  A `created` on an entity you sent a `supabaseId` for means that id no longer
  resolved and AECi created a replacement row (responsibility 4) — the `id` in the
  result is the new one, and it is what you must store.
- **`sourceSlug` / `targetSlug`** on an integration result are the two products'
  slugs for that integration — AECi returns them so it can refresh both pair-page
  orientations without a lookup. They are informational (you don't need to persist
  them) and **optional**: treat them as best-effort and tolerate their absence.
- **`movedFromSlugs`** (AECI-953) appears on an integration result only when your push
  **re-pointed an endpoint** — it names the two endpoint slugs that edge moved away
  from. AECi returns it for the same reason as the pair slugs above: a pair page is
  keyed by two product slugs, so a re-point moves the page's URL, and the old one needs
  purging and now 301s to the new one. Also informational and optional. Nothing changes
  on your side; it is listed so a diff of the response shape has an explanation. Note
  that re-sending an edge with its endpoints **swapped** is not a move — AECi compares
  them unordered, so an authorship-order correction never mints a redirect.
- **`movedFromConnectorSlug`** (AECI-1897) appears on an integration result only when
  your push **re-pointed the connector** to a different product. It names the connector
  the edge moved away from, so AECi can refresh that connector's page and its vendor's
  search record. Informational and optional. Nothing changes on your side.
- **Always inspect `skipped[]`.** An entry there means AECi could **not** link
  that integration/extension (typically the other endpoint isn't promoted yet),
  could **not** resolve a usefulness group to an existing audience/phase term
  (`kind: "usefulness"`), could **not** resolve a claim's `dataObject` against
  the seeded `data_object` vocabulary (`kind: "claim"`, `ref` = the enclosing
  integration's `ref`), or could **not** resolve a trade against the seeded
  `trade` vocabulary (`kind: "trade"`, `ref` = the product's `ref`), or could **not** resolve a
  category, audience or phase against the seeded vocabulary (`kind: "category"`,
  `"audience"` or `"phase"`, `ref` = the product's `ref`, AECI-1048), or could **not**
  apply a `moduleOf` (`kind: "module"`) or a `dataObjects` value (`kind: "data_object"`),
  both with `ref` = the product's `ref` (AECI-2343, §3 above). It is not an
  error: re-push after promoting the other product, after the referenced taxonomy
  term exists, or with a recognized `dataObject` / trade value. For the three
  facet kinds the term exists only once it is in `apps/api/seed/taxonomy.sql` on
  both sides (§3.3), so re-sending the same value will not clear the skip.
- **Three `skipped[]` kinds mean something different from all the others.** `vendor`
  and `product` are the claimed-vendor block (§4a); `review-signal` is the
  maintenance fence (§3.6a). All three mean **"policy said no"**, not "could not be
  resolved", so re-pushing does not clear them. `review-signal` is the one where the
  row itself still landed — only the date you sent was refused.
- **`preserved[]` is the opposite signal and needs no action from you.** It lists
  claims and attestations that were **not** in your payload and survived anyway,
  because a vendor owns them (§5.2). It is a receipt, not a problem: an entry means
  coexistence worked. Entries are `{ ref, kind: "claim" | "attestation" |
  "usefulness" | "data_objects", reason, count }`, aggregated per reason, with `ref` set to the
  enclosing integration's `ref`. For the ordinary promote of an unclaimed product it
  is always `[]`. Log it if you want operator visibility; never treat it as an error.
- **`kind: "usefulness"` is the one entry that is about something you DID send
  (AECI-963), and its `ref` is the PRODUCT's.** It means a vendor has authored that
  product's "how teams use it" block, so the column is no longer promote-writable
  and the block you pushed was not written. **This is a permanent steady state for
  that product, not a backlog that drains** — re-pushing will not change it, in the
  same way an unpromoted connector (Make, n8n, Boomi) permanently produces an
  unresolved link. Zapier was the example here until AECI-1064 promoted it on
  2026-09-23.
  Surface it to a curator once rather than alerting on it: the useful action is to
  stop maintaining a copy that no longer ships, and there is no "take it back"
  control by design.
- **In the common case you will see `skipped[] { kind: "product" }` instead, and
  no `preserved[]` entry at all.** A vendor can only author the block while it
  holds a portal seat, and an owned vendor's products are already blocked
  wholesale (§4a) — so the whole product is skipped and nothing reaches the
  usefulness fence. The `kind: "usefulness"` entry is what you see once the vendor's
  records go back to AECi (the admin return, §4a's last paragraph), which is
  exactly the moment promote would otherwise overwrite copy the vendor wrote.
- **That entry is advisory, and one-sided.** The guard that decides the write is
  evaluated inside the SQL UPDATE; this receipt comes from a read taken a moment
  earlier in the same request. A vendor save landing between the two means the
  column WAS preserved and the receipt is missing. The reverse — a receipt for
  something that was then overwritten — cannot happen, because nothing ever clears
  `usefulness_source` back to NULL. So you may conclude "the listed blocks were
  definitely not written"; you may **not** conclude "everything unlisted was
  written".

---

## 4a. Owned vendors are not writable from the review app (AECI-520, reworked by AECI-1415)

Stage 2 gives vendors their own portal. Once AECi approves a vendor's claim or
provisions its first seat, that vendor **owns its record** (`vendors.owned_at` is set,
ADR 0042), and from then on it edits its own content directly —
description, links, logo, taxonomy. Those are the same columns a promote writes,
so if the review app kept pushing them it would silently revert the vendor's
work every time. AECi therefore refuses those specific writes.

**As built 2026-11-05 (AECI-1618, ADR 0051): a claim can end while ownership stays.** `vendors.claim_ended_at` marks the end, and public pages read Unclaimed. The fence is unchanged: promote still refuses an owned vendor and its products. The one thing that changes is the logo. After the daily removal job runs, a `logo_source = 'vendor'` row is back to `logo_source = NULL` with the retained AECi logo, so the field is promote-owned again once ownership returns. While the record is owned, promote still skips it. The review app gets no new `preserved[]` or `skipped[]` kind. Promote never writes `sourced_logo_url`.

**As built 2026-11-06 (AECI-1625): promote never writes `vendors.legal_name`.** This holds for an owned vendor and for an unowned one. `PromoteVendorSchema` strips the key, and the vendor upsert names its columns. The column is the company's legal name for the agreement record. Claim approval, an owner seat and an admin write it (`DATABASE_SCHEMA.md` §4.1). The ownership record (§4d) does not carry it, and a return to AECi leaves it alone. `promote.spec.ts` pins this.

**As built 2026-11-09 (AECI-1238, ADR 0052): promote never writes `hidden_at` or `hidden_hide_id`.** AECi hides a company or product through the admin hide routes (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.6). A hidden record that promote updates stays hidden. A **new** product joined to a hidden company that is not owned is not created. The plan skips it with a reason starting `VENDOR_HIDDEN:` (`VENDOR_HIDDEN_REASON` in `routes/promote.ts`) and writes a `promote.blocked` audit row. An integration in the same payload with that product as an endpoint is skipped with `VENDOR_HIDDEN_INTEGRATION_REASON`. The ledger rules are unchanged. An owned company keeps the proposal route below. When the owner accepts the proposal under a hidden company, the product is inserted hidden, with a child row under the company's hide. The data-quality check `product_live_under_hidden_vendor` backstops the race between a promote's plan and a hide.

**Value hides (AECI-2315, ADR 0052 amendment 2026-12-01): promote never reads or writes `field_hides`.** AECi can hide one value on an AECi-held record while it checks a request (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.7). Promote writes that record's columns as it always has. The hide row stores a snapshot of the hidden value, and every reader masks only while the live value still equals it. So a promote that resends the same value keeps the hide, and a promote that writes a new value ends it on every reader, through promote's own purge and Algolia sync. A cross-table move keeps the hide, because readers match an integration-like hide by id across both tables. Nothing about the ingest, the ledger insert or the absence rule changed.

**As built 2026-11-24 (AECI-2036): promote never writes or clears `products.connector_kind`.** The column says whether a connector is an Integration platform or a Sync Service, and an AECi admin sets it (`STAGE_1_5_SPEC.md` §13.13). `PromoteProductSchema` has no field for it and strips a `connectorKind` key, and the product upsert names its columns. A role change by promote leaves the stored value, and readers show NULL for an `application`. The ownership record (§4d) does not carry it. `promote.spec.ts` pins this.

**As built 2026-11-24 (AECI-2041, ruling 7 on AECI-2035, ADR 0042's 2026-11-24 amendment): a Sync Service pair on an owned endpoint writes.** A pair that a Sync Service delivers between two other companies' products is the Sync Service's, not the endpoint vendor's record. So the owned-endpoint fence (the `BLOCKED_OWNED_ENDPOINT_REASON` row below) lets it through. The edge lands in `connector_evidenced_pairs`. Nothing on the owned product's own record is written: its fields, vendor links and taxonomy are untouched, and only its derived counts are recomputed, as for any pair. The connector's role and kind are read from the live database. You do not send the kind, and promote never writes it (the AECI-2036 paragraph above). The §4b claim fence still runs after this, so a pair the Sync Service has claimed, or created, is never written. The decision, for an edge where the new or the stored source or target is owned:

| The edge | Result |
|---|---|
| A new pair whose connector is a Sync Service (role `connector` or `hybrid`, kind `sync_service`) that is neither endpoint | Written to `connector_evidenced_pairs` |
| The same, with **both** endpoints owned, sent as an integration-only push (§3.5) or in an unowned endpoint's bundle | Written |
| An update of a stored, unclaimed pair whose stored connector and new connector are both Sync Services. An omitted `poweredByProduct` inherits the stored one | Written. A re-point to a different pair or a different Sync Service is written too |
| A pair whose connector is an Integration platform, an unclassified connector, or a product whose role is `application` | `BLOCKED_OWNED_ENDPOINT_REASON` |
| A direct edge: no `poweredByProduct`, an explicit `null`, or a connector that does not resolve | `BLOCKED_OWNED_ENDPOINT_REASON` |
| A connector that is one of the two endpoints (Convention A, §3.4a) | `BLOCKED_OWNED_ENDPOINT_REASON` |
| An update that would move an `integrations` row into `connector_evidenced_pairs` | `BLOCKED_OWNED_ENDPOINT_REASON`. The row is a direct edge of the owned product, and the move deletes it |
| An update of a stored pair whose stored connector is not a Sync Service, or whose new connector is not | `BLOCKED_OWNED_ENDPOINT_REASON` |
| An explicit `poweredByProduct: null` on a stored Sync Service pair (a de-route) | `BLOCKED_OWNED_ENDPOINT_REASON` |
| The payload is the connector product and sets `productRole: "application"` in the same push | `BLOCKED_OWNED_ENDPOINT_REASON`. The role the batch writes is the one that counts |
| The pair is claimed, or vendor-created | The §4b skip, `REFUSED_CLAIMED_INTEGRATION`, as before |
| The payload is the owned product's own bundle | The product is `BLOCKED_PRODUCT_REASON` and the edge `BLOCKED_INTEGRATION_REASON`, as before. Send the pair in the other endpoint's bundle, or as an integration-only push |
| No endpoint is owned | Unchanged. The kind plays no part |

A written exception edge carries `metadata.ownedEndpointException: "sync_service"` on its `connector_evidenced_pair.created` or `.updated` audit row. Its endpoints are left out of the commit-time ownership sentinel, because they are owned by design. Its connector, and on an update its stored connector, are guarded instead: a statement at the end of the batch aborts it when either is no longer a Sync Service at commit. The job then ends `errored` with `VENDOR_OWNED_DURING_PROMOTE` (409, §6.2), nothing is written, and a re-push under a new `jobId` gets the `BLOCKED_OWNED_ENDPOINT_REASON` skip. The ledger row stays the first statement, and a replay returns the recorded result. Code: `syncServiceExceptionApplies` in `routes/promote.ts`, `promoteSyncServiceSentinels` in `lib/claimed-vendors.ts`. Spec: `promote-sync-service-exception.spec.ts`, one test per row above.

**As built 2026-10-19 (AECI-1415, ADR 0042): the fence reads stored ownership, not seats.** Before it, "claimed" meant at least one unbanned seat. A ban or a last-seat revoke made promote write the record again. That is gone. Ownership is `vendors.owned_at`, set at claim approval and at the admin seat provision, and only two things clear it: the admin "Return records to AECi" action and, since AECI-1589 (2026-11-03) and as moved by AECI-1623 (2026-11-05), Terminate of a suspended vendor. The ban of the last unbanned seat no longer clears it: that ban is refused. The unban stamps it again. Seat loss, subscription lapse and account erasure never clear it. An unowned company behaves as before. A seat without `owned_at` owns nothing. Each skip writes a `promote.blocked` audit row.

What that looks like in a response:

| Situation | Result |
|---|---|
| You update an **owned vendor** | The vendor is **absent** from `vendors[]`; `skipped[]` gains `{ ref, kind: "vendor", reason: BLOCKED_VENDOR_REASON }`, "vendor owns its record; review-app writes to a vendor-owned record are refused". Its columns are unchanged. |
| You update an **existing product an owned vendor owns** (any joined vendor owned counts, so a co-owned product is owned) | `product` is `null`; `skipped[]` gains `{ ref, kind: "product", reason: BLOCKED_PRODUCT_REASON }`, "product belongs to a vendor that owns its record; review-app writes to it are refused". Nothing about the product changes, including its vendor/taxonomy/extension links. |
| You **create** a new product that would join an owned vendor (a `supabaseId` that names no row counts as a create) | **Not created; stored as a proposal** (AECI-1416). `product` is `null` and `skipped[]` gains `{ ref, kind: "product", reason: PROPOSED_PRODUCT_REASON, proposalId }`, "new product for a vendor that owns its record; it was not created, and a proposal was recorded for the vendor to accept or decline". The proposal holds the whole product as you sent it after validation, **with every vendor the payload named**, owned and unowned, each resolved to its AECi id. It never changes after that, and an accept creates exactly that product linked to exactly those vendors (ruled 2026-10-19). Its taxonomy is not resolved and no term is created. A product that would join several owned vendors is proposed once, addressed to the **first** owned vendor in `vendors[]` order. A new or unowned vendor in the same payload is still created or updated as usual, so its id exists for the accept. The owner accepts or declines it in the portal (AECI-1417, below). Before AECI-1416 the product was skipped with `BLOCKED_NEW_PRODUCT_REASON`, and before AECI-1415 promote created it. |
| You create a new product for an owned vendor with a `ref` that is **not** `p:rec…` | **Refused; nothing written to the catalog or proposals.** The refusal still writes its `promote.blocked` audit row, as every refusal does (§6.4). `skipped[]` gains `{ ref, kind: "product", reason: PROPOSAL_REF_REFUSED_REASON }`, "new product for a vendor that owns its record has a ref that is not a review-app record ref (p:rec…); a proposal is keyed on its ref once and forever, so nothing was written to the catalog or proposals". Integrations touching it are skipped as below. Re-send with the record ref. |
| You send a new product for an owned vendor **again**, with a `ref` that already has a proposal | **Refused; nothing written to the catalog or proposals.** The refusal still writes its `promote.blocked` audit row, as every refusal does (§6.4). A `ref` is sent once, ever (ruling Q5). `skipped[]` gains `{ ref, kind: "product", reason, proposalId }` naming the existing proposal, and `reason` says its state: `ALREADY_PROPOSED_REASONS.open`, `.accepted` or `.declined`. That holds while the proposal is open, after the owner declines it and after the owner accepts it. Do not retry: the owner has it, or has decided. |
| An integration in that same payload touches a product sent as a proposal (new or refused re-send) | Skipped with `kind: "integration"` and `PROPOSED_PRODUCT_INTEGRATION_REASON`, "an endpoint is a new product sent as a proposal to the vendor that owns its record; a proposal carries the product only, so the integration is not stored". A proposal carries the product only (ruling Q4). Re-send the edge once the product exists. |
| You **create** a new product that would join a **hidden** company that is not owned (AECI-1238) | **Not created.** `product` is `null`. `skipped[]` gains `{ ref, kind: "product", reason }`, where `reason` starts `VENDOR_HIDDEN:`. Re-send it after AECi restores the company. |
| An integration in that same payload touches the product skipped as `VENDOR_HIDDEN` | Skipped with `kind: "integration"` and `VENDOR_HIDDEN_INTEGRATION_REASON`, which also starts `VENDOR_HIDDEN:`. |
| An integration in that same payload has an endpoint on an existing product this promote skipped, including as its `poweredByProduct` | Skipped with `kind: "integration"` and `BLOCKED_INTEGRATION_REASON`, "an endpoint is a product this promote refuses because its vendor owns its record". |
| An integration whose **source or target** product is owned, whichever product the payload is about | Skipped with `kind: "integration"` and `BLOCKED_OWNED_ENDPOINT_REASON`, "the source or target product belongs to a vendor that owns its record; review-app writes to the integration are refused". It also holds when an update would move the edge away from an owned product, because the stored endpoints count. An edge where the owned product is only the `poweredByProduct` connector still writes. Since AECI-2041 a pair whose connector is a Sync Service also writes, on the terms of the table above. |
| You **create** a new vendor | Never blocked, nothing vendor-owned exists yet. |
| Anything else in the same payload | Promotes normally. |

**Products the vendor adds itself (AECI-1424, 2026-10-22).** An owner seat of an owned
company can add a product in the portal (`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.8). This is the
path for a product you proposed and the owner declined, so a declined `ref` still reaches the
catalog, without you. Such a product has **no review-app record** and you never learn its id
from a promote: the live app sends nothing on the create, and the mirror of vendor edits is
AECI-1413. It is owned from birth, so a payload that names its id is refused like any
owned product (`BLOCKED_PRODUCT_REASON` above). It does appear in the vendor's ownership
record (§4d) the next time one is sent for any other reason, as an id you never stored.
Ignore it, as §4d says for every vendor-created record. A product you send later under the same name is proposed as usual; the
owner sees both.

This is **not an error** — the response is still `200`, and re-pushing will not
help. If the content genuinely needs to change, the change belongs with the
vendor (through their portal) or with an AECi admin, not with a re-push.

**Mirrored content never promotes (AECI-1413, ADR 0044).** From ownership record schema
version 2 (§4d), the live app sends an owned vendor's current content back to you. Store it
read-only. A mirror write must never start a promote, mark a record ready, or stamp
`promote_job_id`: the record is owned, so this section would refuse the push anyway, and a
promote of mirrored content is a write loop. A product the review app first learns of through
the mirror (vendor-created or proposal-accepted) is a mirror row from birth and is never
promoted while owned.

The taxonomy facets on a blocked product are not resolved at all, so
`taxonomy` comes back empty for that push and no new term is created.

The block holds whether or not the product has a live subscription. A product whose subscription
has ended is still blocked whole: its Managed fields stay as the vendor left them, and
AECi edits them by hand if it must. *The AECI-1407 subscription hand-back opening, which let
promote write `toolIntegrationsUrl`, `apiDocsUrl`, `usefulness` and AECi claims on such
a product, and its `preserved[] { kind: "license_hand_back" }` receipt and
`LICENSE_GRANTED_DURING_PROMOTE` error, were removed 2026-10-19 (AECI-1414, ruling on
AECI-1341).*

**Two scope notes, so the behaviour isn't surprising:**

- The block is **wholesale**, not column-by-column. A claimed vendor's row and
  its products are skipped entirely, so AECi's own curation fields on those rows
  (`name`, `promotionStatus`, `researchStatus`, `priorityTier`, …)
  also stop updating through promote. That is the cost of the simple rule; raise
  it with AECi if an owned vendor's product needs a curation change.
- The integration fence covers **every integration whose source or target is an
  owned product**, whichever product the payload is about (AECI-1415, ruling Q2).
  The old scope note, that an integration whose far endpoint is a claimed vendor's
  product still writes, is dropped. Ownership now covers the integrations the vendor
  owns. The per-row claim fence (§4b, ADR 0035) still applies on top of it. An
  integration built by an owned vendor between two unowned products is not caught
  by this rule, only by §4b (open question, ADR 0042). One exception since AECI-2041:
  a pair a Sync Service delivers is not the endpoint vendor's, so it writes (the
  table above). An endpoint vendor that does not want it uses its veto (ruling 8 on
  AECI-2035), not this fence.

**Seat loss does not hand anything back (AECI-1415, ruled 2026-10-19).** A revoke or an
account erasure of the vendor's last seat ends the edit right only. *Excepted 2026-11-03
(AECI-1589, moved to Terminate by AECI-1623 on 2026-11-05; the last-seat ban is now refused): Terminate returns the records in its own batch, moves the open
contests to AECi unstamped, and the unban re-stamps `owned_at`. ADR 0042's amendment has the rule.* The records stay
vendor-owned and frozen, so promote keeps refusing them. `owned_at`, `maintained_by` and
`claimed_at` all stay. Open owner contests move to AECi stamped, and a later seat grant gets
them back. A subscription lapse changes nothing here either.

Ownership returns to AECi by one explicit admin action, "Return records to AECi"
(`POST /api/admin/vendors/:id/return-to-aeci`, `ADMIN_PANEL_SPEC.md` §5.7). It is for a mistaken
approval and is refused while the vendor holds any seat. It clears `owned_at`, returns the
vendor and product markers to `'aeci'`, un-claims the vendor's live claimed integrations and
evidenced pairs, and moves open owner contests to AECi. After it, promote writes those records
again. A vendor-created row stays fenced (§4c). A product co-owned with another owned vendor
stays owned. The response lists the affected ids. After the commit the live app sends the
vendor's ownership record with `owner: "aeci"` (§4d, AECI-1418), and it sends one with
`owner: "vendor"` after every claim approval and ownership-stamping seat provision. *Before AECI-1415, revoking the last seat (AECI-989) or
erasing its account (AECI-1106) did this hand-back, and a ban made the vendor writable again.
Both are superseded.*

**Commit-time sentinel.** The promote batch carries statements, after the `promote_jobs` ledger
row, that abort it if a vendor the plan treated as unowned and writes, or any written edge
endpoint product, became owned before commit. The job ends `errored` with
`VENDOR_OWNED_DURING_PROMOTE` (409, §6.2) and nothing is written. Re-push with a new `jobId`
and the fence skips those rows.

**Product proposals (AECI-1416, ruled 2026-10-19 on AECI-1341).** Once a company is owned,
promote sends nothing about the vendor or any product it holds. The one thing it may still
send is a **new** product, and it lands in `product_proposals` (`DATABASE_SCHEMA.md` §8.6f) with
a `product_proposal.created` audit row in the same batch. A proposal-only promote changes no
catalog state, so it fires no cache purge, search sync or home-stats refresh. Its one post-commit
hook is the owner email (AECI-1417): `product-proposal-owner-review` to each unbanned owner seat,
keyed per proposal per owner, so a replay sends nothing twice. The rules:

- **The `ref` is the proposal's identity.** §3.1 calls `ref` a client-local label. For a
  product that may become a proposal, it is also the key a re-send is refused on, so it must be
  **stable for one review-app record and unique across records**. The review app sends
  `p:<recId>`, which is both. A bare label such as `p1` would make a second, different
  product look like a re-send of the first, so promote requires the `p:rec…` shape here and
  refuses anything else, writing nothing to the catalog or proposals (ruled 2026-10-19).
- **One send per `ref`, ever.** The plan refuses a `ref` that already has a proposal in any
  state. Two promotes of one `ref` racing each other cannot both commit: a unique index on
  `product_proposals.ref` aborts the later batch, and its job ends `errored` with
  `PRODUCT_PROPOSED_DURING_PROMOTE` (409, §6.2). Re-push with a new `jobId` and the plan
  reports the `ref` as already sent.
- **A replay of the same `jobId` returns the recorded result** through the `promote_jobs` ledger
  (§2.1), the same `proposalId` included. It never stores a second proposal.
- **A return to AECi discards the open proposals.** "Return records to AECi" deletes the vendor's
  open proposals in its own batch and records their ids in its audit row. Decided proposals stay.
  The vendor is AECi's again after it, so a re-send of a discarded `ref` creates the product
  normally. A promote that planned a proposal before the return and commits after it aborts
  with `VENDOR_RETURNED_DURING_PROMOTE` (409, §6.2). Re-push with a new `jobId` and the product is
  created.
- **What happens next (AECI-1417).** An owner seat sees the proposal on the portal's
  "Proposed products" tab (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.22) and accepts or declines it.
  **Accept** creates exactly the product you sent, linked to every vendor the payload named,
  with no editing (ruling B). The owner's card shows these fields before the accept: the whole
  `description`, the `summary` (AECI-2198), `website`, `toolIntegrationsUrl`, `apiDocsUrl` and
  `logoUrl` (AECI-2212). A whitespace-only value among them is stored as `null` on accept. Its taxonomy is matched find-only against the terms that exist
  at accept time: a category, audience, phase, trade, usefulness group or extension host that
  names nothing is dropped and listed to the owner, and no term is ever created (ruling Q6).
  So send terms that exist if you want them kept. The product is then vendor-owned and
  vendor-maintained: promote refuses it like any other owned product (the table above).
  Accept is refused when the addressed vendor no longer owns its record, or when a linked
  vendor no longer exists; the owner then declines it. **Decline** records the decision and
  creates nothing. Either way the `ref` stays spent (Q5): a re-send is refused with
  `ALREADY_PROPOSED_REASONS.accepted` or `.declined`. **The review app is told of the
  decision by the ownership record (§4d, AECI-1418).** Its `proposals[]` lists each proposal's
  `ref`, `state` and, on an accept, the created `productId`. Before AECI-1412 ships the
  receiver, the decision shows only as the refusal reason on a re-send of the same `ref`.
- **`unresolvedLinks[]` is the other half, and it is NOT `skipped[]` (AECI-730).**
  A `skipped` entry means the row was never written. An entry here means the
  integration **was** written and only one optional link is missing:
  `field: "powered_by"` (the payload's `poweredByProduct`) or `"built_by"`
  (`builtByVendor`), with the `supabaseId` you sent and an `outcome` of `"unset"`
  (the row was created, so the column is NULL) or `"preserved"` (the row was updated
  and the column was left exactly as it already was — the clobber guard).
  **Expect a steady stream of these and do not alert on them:** every edge whose
  connector is unpromoted (Make, n8n, Boomi) reports on every push, and re-pushing
  changes nothing. Zapier and Workato left that set on 2026-09-23 (AECI-1064). The actionable case is a connector that *is* meant to
  be in the directory — promote it, then re-push the edge. Optional and always
  emitted as `[]` when clean; a job whose result was stored by a pre-AECI-730 build
  omits the key entirely, so tolerate its absence.

---

## 4b. Claimed integrations are not writable from the review app (AECI-1005)

Integrations are vendor-owned, and AECi seeds them (ADR 0035). The owner of an
integration is the vendor in its `builtByVendor` (AECI-1003's definition: the
vendor the customer pays for it or gets it from). When that vendor **claims** the
integration in the AECi portal, AECi stamps `claimed_at` on the row. From then
on **promote writes nothing to that integration**, whichever product the payload
is about:

| What your push asked for | What happens |
|---|---|
| Any content field (`name`, `description`, `listingUrl`, `mechanismKind`, …) | Not written. |
| `builtByVendor` | Not written. A claimed row's owner changes only through AECi's admin path. |
| A different `sourceProduct` / `targetProduct` (an endpoint re-point) | Not written, and no endpoint-move record is made. |
| A `poweredByProduct` change that would move the row between `integrations` and `connector_evidenced_pairs` (§3.4a) | Not performed. A move re-creates the row in the other table and deletes the source, and promote writes nothing to a vendor-held row. An unclaimed row's claims and contests do survive a move (AECI-1110); the fence is about ownership, not the cascade. |
| `claims[]`, including AECi-seeded claims and the `aeci` attestation slot | Not written. An empty `claims[]` does not retire AECi's prior claims either. |
| `lastReviewedAt` | Not written. There is no separate `review-signal` entry for it; the integration entry below covers it. |

The edge is reported once in `skipped[]`:

```json
{ "ref": "i1", "kind": "integration", "reason": "integration is claimed by its owner; promote writes nothing to a vendor-owned integration" }
```

The reason string is a constant; match on it or on `kind` plus your `ref`. The
integration is **absent** from `integrations[]` in the response, so no id comes
back for it. You already hold its id, and it does not change.

This is **not an error**. The response is `200`, and re-pushing will not help. A
wrong value on a claimed integration is the owner's to fix in its portal, or the
other endpoint vendor's to contest. An AECi admin can decide an `owner` contest.

**When AECi changes a claimed row itself, you get a `REVIEW - ` issue, not a promote.**
An admin accept of a contest on a claimed integration writes the value on AECi's side,
because a re-promote would be fenced. It files `REVIEW - Apply contested field: …`
worded "AECi already applied it", or `REVIEW - Record integration owner: …` when it
wrote the owner (an owner-unknown claim approved, or a claimed row reassigned).
Record the value in the review app so it stays in step; do not expect a promote to
carry it, and do not re-promote to "apply" it. A reassignment away from the claiming
vendor clears `claimed_at`, so promote writes that row again from then on, **unless the
row is vendor-created** (`origin = 'vendor'`, §4c). A vendor-created row stays fenced
with or without a claim. **The admin "Return records to AECi" action clears `claimed_at` the
same way** on every live row the vendor claimed, in either table (§4a's last paragraph;
evidenced pairs since AECI-1089). Revoking the last seat or erasing its account no longer does
(AECI-1415, superseding AECI-989 and AECI-1106). A retired row
keeps its claim. No `REVIEW - ` issue is filed, because the owner of record did not change.

**One race is an error, deliberately.** If the owner claims the integration while
your promote is running, after AECi planned the write and before it committed,
the whole promote rolls back and the job ends `errored` with
`INTEGRATION_CLAIMED_DURING_PROMOTE` (409). Nothing was written, including the
job's ledger row, so re-push the bundle under a new job id. The re-push fences
the claimed edge and commits everything else. This is expected to be rare.
The race applies only to an edge the promote was going to write. An edge that §4c's
twin guard skips writes nothing, so a claim on its row mid-promote does not abort the
promote (AECI-1088 review).

**Promote never writes four columns at all:** `claimed_at`, `origin`,
`retired_at` and `retired_by` (AECI-1046). A row promote creates is `origin = 'aeci'`
and unclaimed. Promote never un-retires a row.

**Promote never writes `pricing_url` either** (AECI-1154, migration `0052`). It is the
owner's pricing page link, on `integrations` and `connector_evidenced_pairs`, written only
by the owner edit and the vendor create (`STAGE_2_VENDOR_PORTAL_SPEC.md` §6.17.11). The
payload has no field for it, so an ordinary UPDATE leaves it alone. A §3.4a cross-table
move is an INSERT in the other table, so the move **carries** the stored value across,
beside the maintenance pair and `created_at` (AECI-1076). Otherwise a value set while the row was claimed, then left
in place by an un-claim, would be lost when a later promote moved the row.

The fence reads `claimed_at IS NOT NULL OR origin = 'vendor'`, never `maintained_by`.
The `origin` half was added by AECI-1011: an AECi `owner` accept clears `claimed_at`, and
a vendor-created row has no upstream record for promote to write from. A row can be
vendor-maintained because an endpoint vendor attested to it, and promote still
writes such a row's content (only its `lastReviewedAt` is refused, §3.6a).

**The same fence on `connector_evidenced_pairs` (AECI-1088, migration 0049).** The owner
carve-out (`STAGE_2_SPEC.md` §8.10(8)) lets an owner hold an evidenced pair, so this section
applies to a vendor-held pair exactly as to a vendor-held integration. Vendor-held means the same
`claimed_at IS NOT NULL OR origin = 'vendor'` on both tables (`DATABASE_SCHEMA.md` §9a.6). The
vendor claim route claims a pair since AECI-1089, for an owner with an active entitlement. Until
that reaches production, and until an owner holds an entitlement (none did on 2026-09-23), no
production pair is vendor-held and nothing changes on your side.

- `claimFenceRefuses` and the `locateEdge` evidenced read in `apps/api/src/routes/promote.ts`
  cover the second table. The in-batch claim sentinel has an evidenced twin,
  `promoteEvidencedClaimFenceSentinel` in `apps/api/src/lib/integration-claims.ts`. A pair
  claimed mid-promote ends the job `errored` with the same `INTEGRATION_CLAIMED_DURING_PROMOTE`.
  An edge located in `integrations` carries both sentinels, so a pair that shares its id and is
  claimed mid-promote aborts the promote too. The `promote.blocked` audit row for a fenced pair
  has `entityType: 'connector_evidenced_pair'`.
- A `poweredByProduct: null` that would move a vendor-held pair back into `integrations` is
  refused, as the move out already is. That move deletes the pair, and the delete would cascade
  away the vendor's claims and attestations.
- The duplicate-id safety delete in the `integrations` UPDATE branch of `promote.ts` now keeps
  a vendor-held pair. So does its mirror in the evidenced UPDATE branch, which now keeps a
  vendor-created integration too, not only a claimed one. An edge whose id names both an
  `integrations` row and a vendor-held pair is fenced whole. Only a broken earlier state can
  produce that, and planning the edge would rewrite the pair's claims, because `claims.anchor_id`
  is shared across both tables.
- The retraction consumer's evidenced delete re-checks vendor-held at write time, as its
  `integrations` delete already did. The consumer and the strand audit exempt vendor-held pairs.
  `ops:retract-product --delete-evidenced-pairs` refuses a vendor-held pair, with no override,
  and its delete plan re-checks at write time: it opens with a statement that aborts the run
  if a vendor-held integration or pair entered scope after the footprint check. One explicit
  exception (AECI-2047): `--withdraw-connector` withdraws a connector product with the pairs it
  delivers, including those its own vendor holds. Any pair another vendor holds still refuses.
  The review app learns of it from the builder's next ownership record (§4d `deliveredPairs[]`)
  and from the upstream `delete_product` the run's follow-ups list. The integration
  prune (`ops:prune-integrations`, which replaced the datatool prune on the Postgres flip branch) refuses an id that names one.
- Promote never writes the four ownership columns on that table: `claimed_at`, `origin`,
  `retired_at` and `retired_by`. A pair promote creates, or moves in from `integrations`, is
  `origin = 'aeci'` and unclaimed. Nor does it write `pricing_url` (AECI-1154), which a move
  in from `integrations` carries across unchanged (§4b above).

You see the same `skipped[]` entry for a fenced evidenced pair as for a fenced integration.

### 4b.1 A vetoed Sync Service pair is fenced too (AECI-2042, 2026-11-24)

An endpoint vendor may veto a pair a Sync Service delivers (`STAGE_2_VENDOR_PORTAL_SPEC.md`
§11e.2). `vetoed_at` is set on every row on the vetoed pair key, in both tables, and they
leave every public read. So the by-id fence below covers a second row on the key as well
as the row the veto was filed on. The veto needs no
claim, so an AECi-seeded pair can be vetoed. Promote treats a vetoed row as vendor-held for
this fence, and never writes `vetoed_at`:

| Promote write | On a vetoed row or key | How |
|---|---|---|
| Any write to the vetoed row, by id, in either table (content, re-point, move, claims) | Skipped, `kind: "integration"`, reason `REFUSED_VETOED_INTEGRATION` ("integration was removed from the site by an endpoint vendor; promote writes nothing to a vetoed integration"), a `promote.blocked` audit row. Checked before the claim fence, so a claimed and vetoed row names the veto | `routes/promote.ts`, the located row's `vetoed_at` |
| A veto filed between the plan read and the batch | The batch aborts; the job errors with `INTEGRATION_CLAIMED_DURING_PROMOTE`; a re-push skips the edge | `promoteClaimFenceSentinel` and `promoteEvidencedClaimFenceSentinel` also fire on `vetoed_at IS NOT NULL` |
| A new upstream id for the same pair, through the same connector | Skipped as `VENDOR_OWNED_TWIN` (§4c): the twin guards count a vetoed row as vendor-held (`promoteFencedIntegrationWhere`, `promoteFencedEvidencedPairWhere`) | `lib/integration-twins.ts` |
| A new row on a vetoed pair key whose vetoed row is gone | Skipped with `REFUSED_VETOED_INTEGRATION`, with a commit-time sentinel (`openVetoOnPairKeySentinel`) | The veto row keeps the pair key (its anchor FKs are SET NULL) |

When the endpoint vendor withdraws its veto, or AECi lifts it, the next promote writes the
row as before. Spec: `vendor-sync-service-vetoes.spec.ts`, "promote never revives, overwrites
or duplicates a vetoed pair".

## 4c. Vendor-created integrations, and the `VENDOR_OWNED_TWIN` skip (AECI-1011)

Vendors can **create** integrations in the AECi portal (`POST /api/vendor/integrations`,
`STAGE_2_VENDOR_PORTAL_SPEC.md` §4.7). Such a row has `origin = 'vendor'`, its creator
in `built_by_vendor_id`, and `claimed_at` set from its first moment, so §4b's fence keeps
promote off it. **The review app has no record of it**: it was never promoted, so no
upstream record holds its id. AECI-1047 is the review-side follow-up.

The risk that creates is a duplicate from your side. A curator who adds the same pair
upstream pushes it with no `supabaseId`, and promote would insert a second row beside
the vendor's. So **promote refuses any write that would make a curated row a
strong-match twin of a vendor-held row it did not already twin** (ruled on AECI-1012, 2026-09-22, and narrowed
the same day to include `mechanismKind`):

| Term | Meaning |
|---|---|
| Vendor-held | Claimed (`claimed_at` set), or vendor-created (`origin = 'vendor'`). Live **or retired**: a retired row is the owner's withdrawal, and a live twin would undo it in public. |
| Strong match | The same two products **in either order**, the same connector (`poweredByProduct`, none equal to none), the same `mechanismKind` (none equal to none, and none does not match a stated kind), and an owner that is the same **or unknown on either side**. `name` is not compared. Every value is the one the row **would hold after the write**. On an UPDATE or a de-route, an absent field keeps the stored value, and so does a `builtByVendor` or `poweredByProduct` that does not resolve, because an unresolvable link is left unwritten (§3.4). On an INSERT there is no stored value, so an absent `mechanismKind` means none, and an absent or unresolvable owner means unknown. |
| Where it applies | Three writes into `integrations`. (1) An INSERT: an edge with no `supabaseId`, or the §5 stale-id fallback insert for a `supabaseId` that resolves nowhere. (2) A **de-route**: an explicit `poweredByProduct: null` that moves a `connector_evidenced_pairs` row back into `integrations` (§3.4a). (3) An **UPDATE that changes a key field** of an unclaimed row: its two products change as a pair, its connector changes, its `mechanismKind` changes, or its owner (`builtByVendor`) changes. A kind change (`api` to `native` beside a vendor's `native` row) or an owner change (to none, or to the vendor's own id) makes a twin as surely as a re-point. A write into `connector_evidenced_pairs` has its own, narrower guard (below). |
| Where it does not | (a) An UPDATE of a row that already exists that changes none of those four fields. Its key is unchanged, so it cannot create a match that did not already exist, and it is written as before. That includes a direction swap of the same two products. (b) An UPDATE that changes a key field but creates no **new** twin. The guard exists to stop promote creating a twin, so a vendor-held row that the stored row already twinned does not count (ruled on AECI-1012). An already-twinned curated row keeps receiving your updates, an owner backfill included. The UPDATE is skipped only when the row after the write would twin a vendor-held row it did not twin before. A vendor-held row itself is §4b's, and never reaches this check. |

The edge is written **not at all**: no row, no claims, no partial UPDATE of the row you
addressed, and on a de-route the `connector_evidenced_pairs` row is left exactly as it was,
never deleted. A skipped stale-id fallback still reports its dead `supabaseId` (§5),
because the pointer is dead whether or not the insert ran. It is reported once in
`skipped[]`:

```json
{ "ref": "i1", "kind": "integration", "reason": "VENDOR_OWNED_TWIN", "existingId": "<app-DB id of the vendor-held row>" }
```

`reason` is the constant `VENDOR_OWNED_TWIN`, not a sentence, so match on it.
`existingId` is the AECi id of the matching vendor-held row; it is set on this skip and
on no other. The integration is absent from `integrations[]` in the response. A
`lastReviewedAt` you sent earns no separate `review-signal` entry (§3.6a), even when the
row you addressed is vendor-maintained: the twin entry is the edge's only entry
(AECI-1101). A
`promote.blocked` audit row names the vendor's row. On a skipped UPDATE or de-route it
also carries `metadata.write`: `de-route` for a de-route, `re-point` for an UPDATE that
moves the pair or connector, and `update` for an UPDATE that changes only the kind or
owner. An insert carries no `write`. Promote never deletes anything
for this, and an edge whose only twin is AECi-curated and unclaimed is inserted as
before.

**This is not an error.** The response is `200`, and re-pushing will not help while the
vendor's row exists. What to do with your record is AECI-1047's to decide; the options
are to store `existingId` as the record's `supabase_integration_id` (a later push then
gets §4b's `claimed` skip instead, and a retraction feed entry names the right row), or
to leave it unpromoted.

**One race is an error, deliberately, as in §4b.** If a vendor creates (or claims) the
twin after AECi planned the insert, de-route or update and before it committed, the whole promote rolls
back and the job ends `errored` with `VENDOR_OWNED_TWIN_CREATED_DURING_PROMOTE` (409).
Nothing was written. Re-push under a new job id; the re-push usually reports the skip.
The exception is an UPDATE. The already-twinned set is read at plan time, so a vendor
row created or claimed mid-promote that the stored row already matched can abort the
promote with this race error. The re-push then counts that row as already twinned and
writes the update.

**The evidenced twin guard (AECI-1088).** Since migration 0049 an evidenced pair can be
vendor-held. A curated write onto the same connector and pair would hit the unique index
`connector_evidenced_pairs_pair_idx` and fail the whole promote. So promote skips it at plan
time and reports `VENDOR_OWNED_TWIN` with the vendor pair's id, as above.

| Term | Meaning |
|---|---|
| Key | The unique index's key and nothing else: the connector, and the two products in canonical order. The two products therefore match in either order. Owner, `name` and kind are not compared, and the table has no kind. Every value is the one the row would hold after the write. |
| Vendor-held | As above: claimed or vendor-created, live or retired. A retired pair still occupies the index. |
| Where it applies | Three writes into `connector_evidenced_pairs`. (1) An INSERT: an edge with no `supabaseId`, or the §5 stale-id fallback insert. (2) A **move in** from `integrations`: a `poweredByProduct` that newly names a third-party connector (§3.4a). (3) An UPDATE of an unclaimed pair that changes its connector or its pair. An UPDATE that keeps its key cannot collide, so it is not asked. |

A skipped edge writes nothing: no pair, no claims, and on a move in the `integrations` row stays
exactly as it was. The `promote.blocked` audit row has `entityType: 'connector_evidenced_pair'`
and names the vendor's pair. Its `metadata.write` is `route` for a move in and `re-point` for an
UPDATE. An insert carries no `write`. A dead `supabaseId` on a skipped insert is still reported
(§5). As above, the skip is the edge's only `skipped[]` entry, with no `review-signal` receipt. If the key's holder is claimed after the plan read and before the batch runs, the promote
rolls back and ends `errored` with `VENDOR_OWNED_TWIN_CREATED_DURING_PROMOTE` (409), rather than
failing on the unique index. The functions are `findVendorHeldEvidencedTwin` and
`vendorOwnedEvidencedTwinSentinel` in `apps/api/src/lib/integration-twins.ts`.

**A Sync Service's own pairs (AECI-2040, 2026-11-24).** A Sync Service now adds the pairs it
delivers in the portal (`POST /api/vendor/sync-service-pairs`, `STAGE_2_VENDOR_PORTAL_SPEC.md`
§4.7.7, rulings 7 and 11 on AECI-2035). Such a pair lands in `connector_evidenced_pairs` with
`origin = 'vendor'`, its Sync Service vendor in `built_by_vendor_id` and `claimed_at` set. It is
vendor-held, so nothing above changes for you: an edge naming its id gets §4b's `claimed` skip,
and a push of the same pair through the same connector with no `supabaseId` gets the
`VENDOR_OWNED_TWIN` skip with the vendor pair's id. Nothing is written beside it. As for any
vendor-created row, the review app has no record of it until AECI-2047's ownership record lists
it under `deliveredPairs[]`. The portal create has its own guard, the other way round: it refuses
a pair that is already on record through the same connector, in either table, live or retired
(`findSyncServicePairBlock` in `apps/api/src/lib/integration-twins.ts`). So a pair you promote
first is never added again by the vendor.

The two guards never search each other's table. Promote routes every write whose stated
connector is a third product into `connector_evidenced_pairs`, and the unique index that can fail
a promote exists on that table only.

**The AECI-1010 promotion gate is closed by the 1011 twin guard, which covers the insert,
de-route and UPDATE paths.** ADR 0035 and `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.6.2 hold
AECI-1010 (retire) back from production until this guard exists there, because a promote
carrying a new upstream id for a retired pair, moving an evidenced pair back, or updating
a curated row so its key matches a retired row would put a live twin beside it. Both are
on `main`: AECI-1010 at `8cc6daf8` and AECI-1011 at `99642693`, which descends from it.
Neither is in production yet. **Any production promote at or after `99642693` carries
both, which satisfies the order rule.**

### Operating notes (moved from CLAUDE.md, 2026-09-23)

- The strong-match test that decides a `VENDOR_OWNED_TWIN` skip is implemented in `apps/api/src/lib/integration-twins.ts`.

---

**As built 2026-11-26 (AECI-2198): `products.summary` is behind the same fence.** It is one of the content columns a promote writes (§3.3), so promote refuses it on an owned product with the rest. An owner's proposal accept takes it from the proposal's payload through the same projection, and stamps `description_edited_at` when it is set.

## 4d. Ownership records (live app → review app)

**Status:** live side built 2026-10-20 (AECI-1418, E6b.2). The receiver is the review
repo's AECI-1412. It is live in production and confirmed the path below. The production
backfill delivered 4 of 4 with HTTP 200 on 2026-10-22. Since AECI-1427 a production deploy
fails when either secret is absent (ruling D4). Decision: ADR 0042, amendment 2026-10-20.

**Schema version 2 (AECI-1413, ADR 0044):** contract defined 2026-10-22 (AECI-1452). It adds
the content of every vendor-owned record, so the review app's copy becomes a read-only
mirror. The live producer sends it only where `REVIEW_APP_MIRROR_SCHEMA` is `"2"` (below).
Production sends v2 since AECI-1455 (2026-10-27). Staging, demo and local send v1.

**`products.summary` joined the v2 product content in AECI-2201.** The review app's
receiver accepted the key first (AECI-2200, deployed 2026-12-01). The receiver treats it as
optional. The live app always sends it, `null` when the column is empty, like every other
content key. Adding it moved every owned vendor's `recordHash`. So the production promote
that carries AECI-2201 needs the full ownership re-send before the next 04:00 UTC run
(`docs/environments.md`, "After the promote").

This is the one call that runs the other way. Everything above is the review app calling
AECi. Here the AECi API Worker calls the review app, to say who owns one vendor's records
(§4a) and, from schema version 2, what those records say. The review app makes
vendor-owned records read-only and stops sending them.

### When it is sent

The live app sends one vendor's record after each of these commits:

| Event | `reason` |
|---|---|
| Admin claim approval (`PATCH /api/admin/claims/:id`, approve). Every committed approval leaves the vendor owned. | `claim_approved` |
| Admin seat provision (`POST /api/admin/vendors/:id/seats`), only when it stamped `owned_at`. Also the unban of a vendor seat (`PATCH /api/admin/reviewers/:id`, AECI-1589), only when it re-stamped `owned_at` after a Terminate | `seat_provisioned` |
| Owner accepts a product proposal (AECI-1417). One record per **owned** vendor named on the created product, not only the addressed one (ruled 2026-10-20) | `proposal_accepted` |
| Owner declines a product proposal | `proposal_declined` |
| "Return records to AECi" (`POST /api/admin/vendors/:id/return-to-aeci`). Also Terminate of a suspended vendor (`POST /api/admin/vendors/:id/suspension/terminate`, AECI-1623, which took this over from the last-seat ban of AECI-1589), which returns the records in its batch. The records stay the vendor's text: only the operational lock clears, and the cause is `vendor-terminated` on the audit row (AECI-1974). The message reason is `records_returned`, reused because the receiver validates the enum | `records_returned` |
| `ops:backfill-ownership-sync`, once per already-owned vendor (ruling Q7). Also the daily `review_mirror_drift` run, for each vendor whose review copy is stale (AECI-1651, below) | `backfill` |
| A vendor-portal write that changes a mirrored field of an owned vendor's record: profile, product, versions, taxonomy, usefulness, logo, integration edit, create, claim, retire, restore, links, attestations, "Looks right", contest decisions (v2 producer, AECI-1454). Since AECI-2047 a write to a pair also re-sends its builder's record, when the builder is owned (`deliveredPairs[]`) | `vendor_edit` |
| An AECi admin write to a mirrored field of an owned vendor's record: logo, contest decision, field correction with a lock and its lift, integration retire or restore (v2 producer, AECI-1454). Also the daily brand asset removal, after it puts the AECi logo back on a company whose claim ended (AECI-1618, no new reason, because the receiver validates the enum) | `admin_edit` |
| An owner seat's removal election, which blanks the text the vendor wrote on a product after Managed ends (AECI-1618) | `vendor_edit` |

`reason` is informational. Act on the record's state, never on the reason.

`vendor_edit` and `admin_edit` joined `OWNERSHIP_SYNC_REASONS` with the AECI-1454 producer
(`dispatchMirrorSync`). The live app sends them only where
`REVIEW_APP_MIRROR_SCHEMA` is `"2"`, so a receiver that parses only v1 never sees them. A v2
receiver must accept both.

### The request

```
PUT {REVIEW_APP_OWNERSHIP_URL}/vendors/{vendorId}
Authorization: Bearer {REVIEW_APP_OWNERSHIP_TOKEN}
Content-Type: application/json
```

- `REVIEW_APP_OWNERSHIP_URL` is a base URL per tier. AECI-1412 confirmed the path suffix
  `/vendors/{vendorId}`. The production base is `https://review.aecintegrations.com/api/ownership`.
  Never use the review app's workers.dev host. Cloudflare Access fronts it, so the `PUT`
  would be refused before the receiver sees it.
- Only production has a receiver. Staging and demo stay unconfigured
  (`docs/environments.md` "Ownership receiver per tier").
- `REVIEW_APP_OWNERSHIP_TOKEN` is the reverse of `REVIEW_APP_TOKEN`: a separate bearer the
  review app checks, constant-time. A separate value so either side rotates alone.
- One request per vendor. 10 second timeout. The live app never reads the response body.
  The status code is the whole answer.

### The body: the WHOLE current record, not a delta

The live app reads the vendor's state from its database at delivery time and sends all of
it. A replay sends the same state. A late delivery still sends the latest state. So the
receiver needs no event log: it replaces what it holds with what it receives, unless the
received `version` is older.

Zod schema: `OwnershipRecordSchema` in `packages/shared/src/api/review-app-ownership.ts`.
The review app imports or mirrors it.

```json
{
  "schemaVersion": 1,
  "vendorId": "6f0c…-uuid",
  "owner": "vendor",
  "ownedAt": "2026-10-19T08:00:00.000Z",
  "version": 1792483200000,
  "asOf": "2026-10-20T08:00:00.000Z",
  "reason": "claim_approved",
  "products": [{ "id": "…", "owner": "vendor" }],
  "integrations": [
    { "id": "…", "table": "integrations", "owner": "vendor" },
    { "id": "…", "table": "connector_evidenced_pairs", "owner": "vendor" }
  ],
  "proposals": [
    { "id": "…", "ref": "p:recAbc123", "state": "accepted", "decidedAt": "…", "productId": "…" }
  ]
}
```

| Field | Meaning |
|---|---|
| `vendorId` | The AECi vendor UUID: the `supabase_vendor_id` the review app stores (§3.1). |
| `owner` | `vendor` while `vendors.owned_at` is set, else `aeci`. Applies to the vendor row. |
| `ownedAt` | When the vendor took ownership. `null` exactly when `owner` is `aeci`. |
| `version` | Epoch milliseconds of the database read the record was built from. Monotonic per vendor. |
| `asOf` | `version` as an ISO instant, for people. |
| `products[]` | Every product joined to the vendor. Each carries its own `owner`. A product joined to any owned vendor is `vendor`-owned (ruling Q3), so a co-owned product stays `vendor` after this vendor returns its records. |
| `integrations[]` | Every integration where one of those products is the source or the target (ruling Q2). `table` says where the id lives: `integrations` (source or target) or `connector_evidenced_pairs` (`product_a` or `product_b`), because promote routes connector-delivered edges there (§3.4a). An edge where the vendor's product is only the `poweredByProduct` connector is **not** listed here. Under v2, a pair this vendor builds is listed in `deliveredPairs[]` instead (AECI-2047, below). Each is `vendor`-owned when either endpoint product is owned. |
| `proposals[]` | Every product proposal addressed to the vendor (AECI-1416): its `ref` (your `p:rec…`), `state` (`open`, `accepted`, `declined`), `decidedAt`, and the `productId` an accept created. Bind your record to that id. A proposal "Return records to AECi" discarded is no longer listed. |

**Ids.** Every id is an AECi UUID, the `supabaseId` you store per record (§3.1). A
vendor-created product or integration, or a product a proposal accept created, is an id you
never stored. What you do with one depends on the schema version:

- **v1:** it is not an error. Ignore it.
- **v2 (reversed, AECI-1413):** create a read-only mirror row for it from its `content`,
  bound to the id. That is how vendor-created and proposal-accepted products reach the review
  side. The row is never promoted (below).

**Attestations carry no ids.** The live app's attestation rows are rebuilt on every
promote and their ids are informational only (§3, "`claims` shape"). You cannot map them.
v1 does not list them: derive an attestation's owner from its integration. v2 lists each
claim slot inside its integration, keyed by `{ dataObject, direction, source }`.

**The §4b and §4c fences still apply.** Promote refuses a claimed or vendor-created
integration whatever `owner` says here. `owner` in this record is the ADR 0042 product rule
only.

### Schema version 2: the content mirror (AECI-1413)

Decision: ADR 0044. Once a company is owned, its records are edited only in the live app,
and promote refuses them (§4a). Version 2 sends those edits back, so the review app, its MCP
and the catalog agents read live truth instead of a copy frozen at claim time.

**Accept both versions, told apart by `schemaVersion`.** `OwnershipRecordSchema` is a
discriminated union of `OwnershipRecordV1Schema` (unchanged) and `OwnershipRecordV2Schema`.
A v2 record carries every v1 field with the same meaning, plus:

| Field | Meaning |
|---|---|
| `vendor` | The vendor's content (`OwnershipVendorContentSchema`). Present exactly when `owner` is `vendor`, else `null`: a returned vendor's own fields are yours again. |
| `products[].content` | The product's content (`OwnershipProductContentSchema`). Present exactly when that product's `owner` is `vendor`. |
| `products[].fromProposalRef` | The `ref` (`p:rec…`) of the accepted product proposal that created this product, else `null` (AECI-1489). On every product entry, owned or not. It is set in every vendor's record that lists the product, including a co-owner that did not propose it. Live-only, and inside `recordHash`. |
| `integrations[].content` | The integration's content (`OwnershipIntegrationContentSchema`), either table. Present exactly when that integration's `owner` is `vendor`. |
| `integrations[].claims` | Its claim slots (`OwnershipClaimSchema`). Present exactly when `content` is. |
| `deliveredPairs[]` | **Optional, AECI-2047.** The pairs this vendor delivers as a connector's builder: every `connector_evidenced_pairs` row whose `built_by_vendor_id` is this vendor and that `integrations[]` does not already list (it lists a pair with one of the vendor's own products as an endpoint). Live and retired rows both. Each entry has the `integrations[]` v2 shape with `table` always `connector_evidenced_pairs`. Its `owner` is the per-row hold, not the product rule: `vendor` exactly when the pair is claimed or vendor-created, which is when promote refuses it (§4b). Then `content` and `claims` are present. **Absent means none**: the live app leaves the key out when the list would be empty, so the record and `recordHash` of a vendor that delivers no pair are exactly as before. Sorted by id, inside `recordHash`. |
| `integrations[].ownerFlows`, `deliveredPairs[].ownerFlows` | **Optional, AECI-2039 follow-up.** The owner's data flows on a row whose owner maintains them: a claimed pair whose connector product is a Sync Service (`STAGE_2_ATTESTATIONS_SPEC.md` §14.10). Present only on an entry that has `content`, and only for such a row. Absent everywhere else, so every other entry hashes as before. See "Owner flows" below. |
| `recordHash` | Lowercase hex SHA-256 of the record's canonical JSON, without `version`, `asOf`, `reason` and `recordHash`. Store it. The versions read below echoes it. |

**Content is whole state.** Every key is present, `null` when the live column is empty. Field
names are the promote wire names (§3), so map them to your columns by reversing your promote
mapping. The fields promote never carries are marked *live-only* below.

**Vendor content.** `companyName`, `description`, `website`, `headquarters`, `foundedYear`,
`publicPrivate`, `parentCompany`, `companySize`, `fundingStage`, `linkedinUrl`, `xUrl`,
`facebookUrl`, `instagramUrl`, `youtubeUrl`, `crunchbaseUrl`, `wikiUrl`, `githubOrg`,
`phoneNumber`, `contactEmail`, `logoUrl`, `lastReviewedAt`, and live-only `maintainedBy`.
`crunchbaseUrl` is retired (AECI-2513): the column is no longer declared, AECI-2516 dropped it from the D1 schema in `0158`, and the key is always `null`. It stays
in the record so a receiver that requires every key still accepts it. Nulling it moved the
`recordHash` of the three owned vendors that had a value, so the AECI-2513 deploy needs a full
`ops:backfill-ownership-sync` on production before the next 04:00 UTC run.
`companySize` and `fundingStage` joined in AECI-1633, after your receiver accepted them
(AECI-1624). Adding them moved every owned vendor's `recordHash`. So every tier that sends
v2 (production only today) needs a full `ops:backfill-ownership-sync` after the deploy and
before the next 04:00 UTC run, or `review_mirror_drift` pages. `ownershipType` is not mirrored. A vendor's
ownership reaches you as the derived `publicPrivate`.

**Product content.** `name`, `productRole`, `description`, `summary`, `website`, `toolIntegrationsUrl`,
`apiDocsUrl`, `logoUrl`, `usefulness`, `categories`, `audiences`, `phases`, `trades`
(slugs), `lastReviewedAt`, and live-only `slug`, `maintainedBy` and `versions`
(`[{ label, releasedAt, sunsetAt }]` in release order). AECI-2343 adds `dataObjects`, the data
a module or a platform holds, as slugs (the promote field of §3). **Absent means none**: the
live app leaves the key out when the list is empty, so the record and `recordHash` of every
vendor whose products carry no list are exactly as before. No owned product carries a list
when AECI-2343 deploys, so the deploy moves no hash and needs no backfill. The first list
written on an owned product (the vendor PATCH, AECI-2345) moves that vendor's hash on its own
delivery. A receiver that does not know the key must accept the record and ignore it, as for
rule 9, and store the `recordHash` it received. The module link is not mirrored: it is not
vendor-editable, and you are its source.

**Integration content**, either table. `name`, `sourceProduct`, `targetProduct`,
`builtByVendor`, `poweredByProduct` (each `{ supabaseId }` or `null`), `mechanismKind`,
`mechanismName`, `direction` (`a_to_b`, `b_to_a`, `both`), `description`, `listingUrl`,
`docsUrl`, `website`, `mechanismUrl`, `pricingModel`, `maturity`, `lastReviewedAt`, and
live-only `pricingUrl`, `maintainedBy`, `origin`, `claimedAt`, `retiredAt` and
`vendorLinks` (`[{ productId, kind, url }]`). On a `connector_evidenced_pairs` row,
`sourceProduct` and `targetProduct` are the pair's id-sorted A and B, `poweredByProduct` is
its connector, `direction` and every claim are framed to that A and B (§3.4a), and
`mechanismKind` is absent because the row stores none.

**Claim slots.** `dataObject` (slug), `direction`, `source` (`aeci`, `vendor_a`,
`vendor_b`), `asserted`, `note`, and live-only `introducedVersion` and `deprecatedVersion`
(`product_versions` labels of the attesting endpoint's product) and `retractedAt`. One entry
per slot. It is the slot's active attestation, or when none is active the most recently
retracted one, so you learn a position was withdrawn.

**Owner flows** (`OwnershipOwnerFlowSchema`, AECI-2039 follow-up). One entry per claim on the
row: `dataObject` (slug), `direction` (`a_to_b`, `b_to_a`, `both`, framed to the row's A and B as
the claim slots are), `origin` (`vendor` when the owner added the flow, `aeci` when it was seeded)
and `answer`. `answer` is the owner's live answer, counted by the rule the public pages use: the
answer's vendor is the row's owner now, the row is claimed and the connector is a Sync Service.
`yes` shows the flow as "Confirmed by {owner}, which offers this integration". `no` removes the
flow from every public page. `null` means the owner has not answered. Unique by
`{ dataObject, direction }`, sorted by that key, binary, inside `recordHash`. An owner answer is
never a claim slot: the slots keep `aeci`, `vendor_a` and `vendor_b` with their meanings, and a
flow the owner added has no slot, because it has no attestation.

**Left out on purpose:** derived and aggregate columns (`verified`, `review_count`, rating
averages, `integration_count`), `created_at` and `updated_at`, and the curation columns you
author yourself (`sourceUrl`, `adminNotes`, research, priority and search columns,
`extensionOf`, an integration's `notes`). `hasApiDocs` is gone from the product since
AECI-534. A write to one of these is not a mirror event
and never shows as drift.

The one map from live columns to these names is `apps/api/src/lib/review-mirror-fields.ts`.
Its parity spec fails when a vendor-editable field has no entry, or an entry names a wire
field that is neither a promote field nor listed live-only.

**`recordHash`.** `computeOwnershipRecordHash(record)` in the shared module computes it.
Canonical JSON sorts object keys by UTF-16 code unit at every depth, drops `undefined`, and
keeps array order. Before hashing, the set-like arrays are sorted: products, integrations and
proposals by id, claim slots by natural key, owner flows by `{ dataObject, direction }`
(AECI-2039), vendor links by product and kind, the four taxonomy slug lists, and `dataObjects`
when present (AECI-2343). Product versions and usefulness groups keep their order, because a reader
sees it. You may recompute it to check a body. You must store the value you received.

**Rules for a v2 receiver**, on top of rules 1 to 4 below:

5. **Store content read-only.** A curator cannot edit a mirrored field while the record is
   `vendor`-owned. The value changes only by the next record.
6. **A mirror write never promotes.** Receiving or storing a record must never start a
   promote, mark a record ready to promote, or stamp `promote_job_id`. Promote refuses owned
   records anyway (§4a), and a promote of a mirrored row would be a write loop.
7. **Create a mirror row for an unknown product or integration id** (the reversed v1 rule
   above). An unknown **vendor** id is still `404`. One exception (AECI-1489): when an
   unknown product id carries a `fromProposalRef` that matches a `p:rec…` row you hold, bind
   that row to the id instead of creating a mirror row. A later `proposals[]` bind for the
   same ref and product id is then a no-op. This matters because the record that first
   names the product may be a co-owner's, whose `proposals[]` does not list the proposal.
8. **When ownership returns**, the next record carries `owner: aeci` and no content for the
   records that left vendor ownership. Keep the last mirrored values as your starting point.
9. **`deliveredPairs[]` (AECI-2047) is additive.** A receiver that does not know the key yet must
   accept the record and ignore it, which a non-strict parse does. Do not refuse an unknown key.
   Store the `recordHash` you received, never one you recompute after dropping the key, or the
   drift check reports `hash differs` for every vendor with delivered pairs. To build support:
   bind each entry by its id like an `integrations[]` entry (create a read-only mirror row for an
   id you never stored). Make the pair read-only while its entry says `vendor`. The same pair id
   can also appear in an endpoint vendor's record under `integrations[]`, with the product rule's
   `owner`. Treat the pair as read-only when either record says `vendor`. An entry that leaves the
   list on a later record is no longer this vendor's to mirror. Never infer a delete from it.

10. **`ownerFlows` (AECI-2039 follow-up) is additive.** A receiver that does not know the key
   must accept the record and ignore it, as for rule 9, and store the `recordHash` it received. To
   build support: store each entry's `ownerFlows` read-only with the row, replaced whole by the
   next record. Treat an `answer: no` flow as removed from the public page, not deleted: the owner
   can clear the answer and the flow returns. A flow with `origin: vendor` is the owner's own and
   has no claim slot. Never infer a claim delete from a flow leaving the list.
   AECI-2139: a flow AECi corrected on a public source carries `aeciCorrected: true`. No public
   page shows it, whatever `answer` says, and the owner cannot change it. The key is present only
   on a corrected flow, so every other entry hashes as before. A correction and its lift re-send
   the owner's record (`mirrorTargets` reads `claim_aeci_correction` entries).

**Rolling out `deliveredPairs[]`.** The key is in the live schema from AECI-2047. A vendor that
delivers a pair gets a new `recordHash` at the first delivery after the deploy, so run
`ops:backfill-ownership-sync` for those vendors after the production deploy, before the next 04:00
UTC drift run. Every other vendor's hash is unchanged. A delivered pair's edit (a claim, an owner
edit, a retire) now re-sends the builder's record too, when the builder is owned. The review-app
side is a `REVIEW - ` issue: parse the key, mirror the entries, and apply rule 9.

**Rolling out `ownerFlows`.** A vendor whose owned entry carries the key gets a new `recordHash` at
its first delivery after the deploy: the builder of a claimed Sync Service pair, and an endpoint
vendor whose owned entry lists such a pair. Run `ops:backfill-ownership-sync` for those vendors
after the production deploy, before the next 04:00 UTC drift run. An owner flow write re-sends the
builder's record, because its `integration.updated` audit entry names the row (`mirrorTargets`).
The review-app side is the same `REVIEW - ` issue as rule 9 (AECI-2081): parse the key, store it,
apply rule 10.

**The flag.** The live producer sends v2 only where the per-env wrangler var
`REVIEW_APP_MIRROR_SCHEMA` is `"2"`. Production is `"2"` since AECI-1455 (2026-10-27), after
this receiver shipped v2 there (AECI-1453). Staging, demo and local stay `"1"`.
The receiver must accept `products[].fromProposalRef` (AECI-1489, review side AECI-1491)
before any tier flips to `"2"`. The live schema requires it, so every v2 record carries it.
A receiver that does not parse v2 answers `400` to it, and the live app treats
`400` as permanent. An unflagged v2 would therefore drop every message silently. The flag
lets the producer merge to `main` and stay promotable. Production flips it by hand, then
re-sends every owned vendor with `ops:backfill-ownership-sync` (AECI-1413 sub-issue 4).

### The versions read (drift check)

```
GET {REVIEW_APP_OWNERSHIP_URL}/vendors?ids={id},{id},…
Authorization: Bearer {REVIEW_APP_OWNERSHIP_TOKEN}
```

- At most 100 ids per request (`OWNERSHIP_VERSIONS_MAX_IDS`), comma-separated, built by
  `ownershipVersionsUrl`. The live app chunks.
- The response is `OwnershipVersionsResponseSchema`:
  `{ "vendors": [{ "vendorId", "version", "recordHash", "skipped" }] }`. List only vendors
  you hold a record for. `recordHash` is `null` when you hold only a v1 record.
- `skipped` (AECI-1488) is how many parts of that record you accepted without applying,
  such as a product you could not bind. What counts as a part is the receiver's rule
  (AECI-1490). It is a non-negative integer and optional. The live app reads an absent
  `skipped` as 0, so a receiver that predates it keeps working.
- The live app's daily `review_mirror_drift` data-quality check builds each owned vendor's v2
  hash and counts a vendor in one of four outcomes:

  | Outcome | When |
  |---|---|
  | missing | The vendor is not listed here |
  | no v2 record | `recordHash` is `null` |
  | hash differs | `recordHash` is not the live build's hash |
  | `partial` | `recordHash` matches and `skipped` is above 0 (AECI-1488) |

  A vendor whose own live build throws is a fifth line, `build_failed`. Every outcome counts
  as drift, and the check is `error` severity. The check compares hashes, not `updated_at`,
  because `updated_at` moves on writes that are not mirrored, such as a `verified` flip or a
  count recompute (ADR 0044). A `partial` hash match says you hold the right record. It does
  not say you applied all of it. Which parts you skipped lives on your side (AECI-1490).
- **The daily run repairs what a re-send can fix (AECI-1651).** On the 04:00 UTC cron, after it
  counts, the check re-sends each `hash differs` and `no v2 record` vendor as a `backfill`
  message. A change to the record's shape moves every owned vendor's hash, so the run after that
  deploy still pages once, and the next run reads 0. The loop guard: a vendor is not re-sent when
  `ownership_sync_deliveries` already shows this exact hash `delivered`. You took that record and
  still hold another hash, so a second send changes nothing, and the line stays for a person.
  `missing`, `partial` and `build_failed` are never re-sent. The admin `?recompute=1` run only
  reports.

### What the receiver answers

The production receiver (AECI-1412) answers these codes:

| Receiver status | When |
|---|---|
| `200` | A new `version`, or the same `version` again |
| `409` | A lower `version` than it holds |
| `404` | A vendor id it never stored |
| `400` | A body that does not parse, or a path id that does not match the body's `vendorId` |
| `401` | A missing or wrong bearer token |
| `503` | Its own token secret is unset |

The live app's classification below covers every one of them. `503` retries. `400`, `401`
and `404` are permanent. A `503` that outlasts the retry budget ends `exhausted`.

| Status | Meaning | The live app does |
|---|---|---|
| `200` or `204` | Stored, or the same `version` again (a no-op) | Done |
| `409` | You hold a newer `version` for this vendor. Drop this one | Done. Logged `stale`, not an error |
| `408`, `429`, `5xx`, timeout, network error | Try later | Retries with backoff: 30 s, 60 s, 120 s, 240 s, 480 s. Five retries, six attempts. Then `exhausted` and an error log |
| Any other `4xx` (`400`, `401`, `403`, `404`, `422`) | This record will never be accepted | Not retried. Logged `permanent` with a warning |

Rules for the receiver:

1. **Idempotent.** The same body twice changes nothing.
2. **Keep the highest `version` per vendor.** Lower is `409`. Equal is `200`.
3. **Replace, do not merge.** A product absent from `products[]` is no longer this
   vendor's. Do not infer a delete of the product itself from its absence (ADR 0030 is the
   same rule in the other direction).
4. **A vendor id you have never stored** is `404`, under both schema versions. The live app does not retry it. It is visible without reading the ledger: the daily data-quality check `ownership_sync_unknown_vendor` (`warn`, on the `aeci.data_quality.check` gauge and in the digest) counts every vendor whose latest delivery was a `404`, until a later delivery succeeds (ruled 2026-10-20).

### How the live app sends it

Producer enqueues, consumer works. Each route above sends one message
`{ vendorId, reason, enqueuedAt }` to the `aeci-ownership-sync-{env}` queue after its batch
commits. The message carries no ownership data. The same API Worker consumes the queue,
builds the record from the app database, and makes the `PUT`. A send failure never fails the user's
request: it warns and counts, and `ops:backfill-ownership-sync` re-sends any vendor. Each
delivery attempt writes one `ownership_sync_deliveries` row (`DATABASE_SCHEMA.md` §9.14).
Code: `apps/api/src/lib/ownership-sync.ts`.

A tier with no `REVIEW_APP_OWNERSHIP_URL` or `REVIEW_APP_OWNERSHIP_TOKEN` acks every message
as `unconfigured`, writes its ledger row and logs a warning. Nothing retries, and the gap
shows in `aeci.ownership_sync.delivery{outcome:unconfigured}` (`OBSERVABILITY.md`). That is
expected on staging and demo. On production it cannot happen through CI: `promote-to-prod.yml`
requires both secrets in its preflight and on the live Worker (AECI-1427). An `unconfigured`
row on production means a secret was deleted out of band.

---

## 5. Idempotency, updates, and duplicates

There are **two independent keys**, and mixing them up is the one way to still
create duplicates:

| Key | Scope | What it protects |
|---|---|---|
| `jobId` (§2.1) | one promote *attempt* | Replaying a kick-off — or an internal engine replay — can't start a second job or commit twice, **ever**, for that id. |
| `supabaseId` (§3.1) | one *row*, forever | Whether a push creates a new row or updates the existing one. |
| the record `id` (§3a) | one connector-lane *row*, forever | On the connector arm only: your own record id **is** the AECi primary key, so every write is an upsert and re-sending a page is a no-op. This is why the connector arm needs no ID map and returns none. |

The `jobId` guarantee does not expire with the job's 30-day retention: AECi keeps a
ledger row per committed job id, so re-pushing an old id returns its original IDs
rather than committing again.

A **new** `jobId` with **no** `supabaseId` is always a create — that is correct, and
it is why the marker-before-push / collect-before-next-push ordering is load-bearing
on your side. `jobId` protects a retry; only `supabaseId` protects against pushing
the same product twice as two different attempts.

- **First promote:** omit `supabaseId` everywhere → everything is created → store
  the returned IDs.
- **Later edits:** include the stored `supabaseId` on the product (and on any
  vendor/integration you also stored) → those rows are updated; the slug stays
  the same.
- Updates are a **merge by provided field**: a field you send overwrites the
  stored value; a field you omit is left unchanged; send an explicit `null` to
  clear a field. The product's **join sets** (vendors, categories, audiences,
  phases, trades, extensions) are **replaced** to exactly match what you send — so to
  remove a category, just push the product without it.
- **Re-pushing is safe** (same `supabaseId` → same row). The one hazard is a
  **lost ID mapping**: without `supabaseId`, AECi has no way to know the row
  already exists and will create a duplicate. Persist the IDs durably.
- **`claims[]` is the one exception to "replaced to exactly match what you send"** —
  it replaces **AECi curation only**. See §5.2.

### 5.1 Promote cannot RETRACT — deleting upstream does not remove the public row

This is the sharpest edge in the whole contract, and it is not a bug you can retry
past. **Absence is never evidence of deletion.** A payload is a statement about what
exists; a paged or partial push that omits a record says nothing about it, so nothing
you leave out of a promote is ever removed by one. Retraction is a separate, pull-shaped
consumer (ADR 0030).

Two kinds of delete *are* in the contract, and neither of them is retraction.

1. **Within an entity you push.** A product's join sets (categories, trades, …) are
   replaced wholesale to match your payload, and an integration's `claims[]` replaces
   **AECi's own curation** on it (§5.2 — vendor-authored claims and attestations survive).
2. **An id-directed cross-table move** (§3.4a, AECI-888). The delivered tier spans
   `integrations` and `connector_evidenced_pairs`, and `powered_by_product_id` is what
   routes an edge between them. Because identity is table-scoped and that key is mutable,
   a push that flips it **moves** the row — insert under the preserved id, re-home the
   claims, re-anchor the contests (AECI-1110), drop the source, all in the same batch. The old row is deleted because you
   named it, not because anything was missing from the payload.

What is never removed is an **entity you stopped mentioning**. Products, vendors and
edges you leave out of a payload stay exactly as they are.

So if a curator **deletes an integration record in the review app**, or simply stops
sending it, the live app row does not go anywhere. It stays on the public pair page and
on both endpoint product pages indefinitely, and — because the only link between the
two systems is the `supabase_integration_id` the review app holds — deleting the record
also destroys the one pointer that could ever have found it again. The row becomes a
**stray**: unreachable, un-updatable, and un-deletable by any future promote. A
re-promote of the same product mints a *second* copy alongside it.

Note that this is independent of whether the write-back ever landed. Even a perfectly
collected promote leaves a stray if the record is later deleted.

> **`promotion_status = 'retracted'` does NOT retract.** It is **reserved, not live**: zero
> rows carry it, nothing upstream writes it, and **nothing in AECi's promote path reads it**.
> Setting it and re-promoting pulls nothing down. The only way to remove a live row is step 2
> below. (Flagged because the review app's own `delete_integration` tool text has said
> otherwise; they are correcting it.)

**What a curator must do to retract an integration:**

1. Delete the review app's integration record (and its `claims` rows) as usual, and
   record *why* in the product's `tool_integration_check_notes` — that note is what a
   future auditor uses to tell a deliberate retraction from an accident.
2. Follow up with an explicit delete of the live row through
   `pnpm --filter @aeci/api ops:prune-integrations`. It will report `orphansWithoutATwin` (and usually
   `claimsUniqueToOrphans`) as blocked — correctly, since the row is the only copy of
   that mechanism — so pass `--acknowledge` naming exactly those, plus a
   `--reason` citing the ruling. See `apps/api/scripts/README.md`. A private thread
   on a deleted claim is detached and closed `claim_removed` in the same batch, as the
   retraction consumer does too (`STAGE_2_ATTESTATIONS_SPEC.md` §15.5, AECI-1542).

**A tripped guard does not always mean what step 2 says it means.** `orphansWithoutATwin`
looks for a surviving row sharing the orphan's `(source_product_id, target_product_id,
mechanism_name)`. It is **orientation-blind**, and it requires an equal `mechanism_name`.
So on a *reverse-orientation duplicate* it reports "no twin" when a twin plainly exists,
and `claimsUniqueToOrphans` follows it for the same reason plus an exact `direction`
match (`a_to_b` is not `both`). AECI-794 is the worked example: the issue was written
predicting a clean guard sheet as its confirmation signal, and both guards tripped on a
row that really was redundant residue. **When the guards trip, go to the claim data and
the upstream ruling — do not read the guard sheet as evidence either way.**

**The backstop** is `.github/workflows/promote-strand-audit.yml`, which cross-references
the production app database against the curation catalog daily at 09:00 UTC and fails on any stranded row.
Since **2026-09-08 (AECI-796)** it reads that catalog over the `aeci-review` MCP with
`AECI_MCP_TOKEN`, running `scripts/ops/2026-09-stranded-row-audit/audit.mjs` across eight
buckets — seven stranded-row classes plus **`pendingRetractions`** (AECI-882), which reads this
feed. That last bucket was added because the stock classes then **excluded**
`connector_evidenced_pairs`, and on 2026-09-13 they read green while 215 retracted pairs were
live. **AECI-897 closed that exclusion** — `evidencedPairSourceGone` is the seventh stock class,
and the stated reason for the exclusion turned out to be wrong by 60 of 62 when it was finally
measured. Both checks stay: a set difference cannot say *why* a record went away, and the feed
can. Entries on the script's `HELD_RETRACTIONS` list are reported but do not fail the run; a
hold names the issue that clears it. It has **no skip-green branch**: a missing credential exits 2 and goes red, because
an unchecked audit is not a pass. Read the next paragraph before trusting any run of it dated
before that. Triage: `docs/runbooks/catalog.md` §"Promote strand audit is red"; the repair recipes are
still `scripts/ops/2026-08-promote-strand-audit/README.md` §Healing, a retired lane kept for
that section.

AECI-593 is the worked example — and the worked example of step 2 being skipped: two Polycam
edges were editorially retracted on 2026-08-09, a hand-run audit found them four days later,
and the D1 delete was then held for a go-ahead that took four weeks to arrive. It was
**executed 2026-09-07** (`scripts/ops/2026-09-polycam-retraction/`).

**How much of this is actually happening, measured.** The AECI-767 sweep
(`scripts/ops/2026-09-stranded-row-audit/`) measured the whole tail against production
on **2026-09-07**: **0 stranded products**, 1 vendor and 6 integration edges, 7 claims
and 7 attestations in cascade — a cleanup, not a trust problem. But **five of the seven
publicly reachable rows were already-known items that were never executed**, including
both Polycam edges, still live and indexed four *weeks* after the ruling, and the
AECI-685 `bluebeam` vendor, still live after its 301 shipped. The two Polycam edges were
retracted on **2026-09-07** (AECI-593, `scripts/ops/2026-09-polycam-retraction/`), taking
the reachable count to 5 and the integration bucket to 2 — AECI-794 and AECI-795.

**Re-measured 2026-09-08, after AECI-794:** **0 stranded products, 0 vendors, 1 integration
edge**, 1 claim and 1 attestation in cascade, **1 publicly reachable row**. AECI-794 was
duplicate residue from a deliberate upstream merge and was retracted
(`scripts/ops/2026-09-procore-followup-retraction/`); the Bluebeam vendor and both its
`built_by` strands cleared in the same window. That was the whole tail: from 7 reachable rows
to 1 in two days, once the rulings were actually chased rather than filed.

**Re-measured 2026-09-08 again, after AECI-795, by the first run of the rewritten daily job:
CLEAN.** Zero rows in every bucket, zero publicly reachable, reconciling 252/252 products with
no unresolved reads. From 7 to 0 in two days. Two caveats on reading that as reassurance. The
tail was drained **by hand**, issue by issue, not by any mechanism that will catch the next
one — the mechanism is the daily job, and 2026-09-08 is its first real run. And a clean stock
check says only that nothing is stranded *today*; it cannot say a curator deleted nothing,
which is the AECI-811 half.

**AECI-795 is the row worth remembering, because it had no ruling on either side.** It was the
last of the seven, `microsoft-dynamics-365 → monday-com`, retracted via
`scripts/ops/2026-09-dynamics-monday-retraction/`. AECI-593 had a curator note; AECI-794 had a
merge note on the survivor. This one had nothing — the edge was seeded in a 2026-07 sweep and
removed with no trace in either system. Its shape (`mechanism_name: Zapier connector`, a
`zapier.com` per-pair evidence URL) matches the AECI-700/701 convention change, and the review
app **declined to assert that**, because it cannot be proven from the data. So the exit was an
**operator ruling taken after escalating to the catalog owner** — the path `docs/runbooks/alerts.md`
prescribes for a stray with no recorded ruling — and the `audit_log` row carries
`no_upstream_ruling: true` so the absence stays queryable rather than merely narrated. **That
absence, not the size of the backlog, is the argument for AECI-811.**

**The daily backstop named above did not run at all for its first 25 scheduled runs, and
could not have.** Until 2026-09-08 it skipped green when `AIRTABLE_TOKEN` was absent, and
that secret was never provisioned: every run between 2026-08-13 and 2026-09-06 reported
success having audited nothing. The secret was also not the fix, because **the review app had
moved off Airtable onto its own D1**, so that script's `api.airtable.com` transport pointed at
a decommissioned system. **AECI-796** re-pointed the workflow at the review-app MCP, removed
the skip branch, and deleted the Airtable script. Two things follow: a green run of this job
dated before 2026-09-08 is evidence of nothing, and for that whole window the only things that
had ever caught a stranded row were a human noticing and a one-off sweep. The AECI-767
measurement, its per-row dispositions, and the FK ordering that blocked the Bluebeam vendor
delete are in `scripts/ops/2026-09-stranded-row-audit/README.md` — now also the lane the daily
job runs, so telling a **deleted** upstream record from a **rejected** one is part of the
daily check rather than a separate errand.

**The upstream half of the fix already exists, and we consume none of it.** Found while
executing AECI-794 on 2026-09-08. The review app's MCP exposes **`list_retractions`** and
**`confirm_retractions`**. `list_retractions` is a real retraction feed: per entry it carries
the `supabaseId` AECi needs to remove the row, the record id and name **as they stood** (the
record itself is gone, so neither can be looked up any more), the curator's `reason`, and
`carrierProductIds` — the products whose next promote could carry the retraction, empty when
nothing is left to carry it. It defaults to un-confirmed entries, oldest first, takes a
`since` cursor, and is explicitly designed to be polled on a schedule. `confirm_retractions`
is the acknowledgement half.

Nothing in this repo references either tool: not in code, not in `.mcp.json`, not in any doc
before this paragraph. Two consequences worth acting on:

- **AECI-595** ("promote has no retract semantics") is **Done** — it closed 2026-09-07 on the
  upstream side shipping this, as review-repo PR #93. What is left is the AECi *consumer*, and
  it is a consumer to build rather than a protocol to design: the hard half, knowing what was
  deleted and why after the record is gone, is already answered upstream. Tracked as
  **AECI-811**.
- **AECI-796**'s daily backstop was re-pointed on 2026-09-08 — but at the **set-difference
  sweep**, not at this feed, and that split is deliberate. The two answer different questions.
  A set difference is a **stock** check: it compares what exists on both sides today, so it
  catches a row however long ago it was stranded, but it can only infer *that* something went
  missing. This feed is an **event** check: it says what was deleted and **why**, in the
  curator's own words, which is the expensive half of every retraction so far — but it journals
  forward only, so it is blind to everything stranded before it shipped. Build the consumer
  (**AECI-811**) *alongside* the daily sweep, not instead of it.

**It is consumed now (AECI-882, 2026-09-13).** The consumer is
`scripts/ops/2026-09-retraction-consumer/consume.mjs`, and its README is the run record.
Each delete batch carries its own derived repairs after its deletes: the vendor stamp
(AECI-2193), and the `products.integration_count` recount with an `updated_at` stamp from the
database clock (AECI-2224). A run that stops between batches loses neither. The taxonomy term
recount rebuilds the whole table from live rows, so it runs once after the last batch, even
when a batch fails. If it is missed, a re-run, the next catalog write or the daily
`taxonomy_count_drift` check repairs it.

**The feed cannot carry every retraction, and AECI-916 is where that bit.** A journal entry is
written only when the deleted upstream record carried a `supabase_integration_id`. If that
pointer was never stored — the promote created the row and returned its id, and the write-back
did not land — then deleting the record upstream journals **nothing**. The live AECi row is
now unreachable from both directions at once: no upstream record claims it, so the stock sweep
sees a strand, and no feed entry names it, so the event check sees nothing. Both halves of the
detection story are working; neither could repair it.

So the consumer gained a **second cohort source**: `--ruling <file>` takes the ids from a
committed operator ruling instead of the journal. Every guard is unchanged — both tables on
resolve and verify, the shape pin, the cascade ceiling, the sentinel, one `audit_log` row per
id, the count repair, the timestamped rollback — and `confirm_retractions` is **never called**,
because there is no entry to acknowledge. It refuses if the journal is non-empty, so the two
cohorts cannot mix, and refuses any ruled id that resolves in neither delivered-tier table.

**Route A is still the better one whenever it is available.** If the upstream record exists,
delete it there and let the journal carry it: the curator's own words are better evidence than
an operator's reconstruction. Route B is for strands where route A is structurally closed.

The worked case, 2026-09-14: two Aquifer-powered HeavyJob evidenced pairs, created by
HeavyJob's promote `rec8tPLsT5ezww4L3-mttso2i2-5379ce2d` on 2026-09-09 as that job's only two
`operation: 'created'` rows out of 23 integrations, with `skipped[]` empty. Their ids were in
the served ID map and were never written back. AECI-889 batch 3 then deleted both upstream
records, journalling nothing, while the 20 sibling Aquifer records in the same batch — which
did carry pointers — journalled and were consumed hours earlier. **Why the write-back did not
land is not known and is recorded in the ruling file as an absence**, per the AECI-795 rule
about not promoting a hypothesis to a cause. `docs/runbooks/catalog.md` §"Promote strand audit is red"
has the two routes; the lane README §"Operator-ruling mode" has the file format and the
refusals.

**The transferable point for this section:** "promote cannot retract" understates the problem
when the *pointer* is also missing. The §5.1 stray is a row promote cannot reach; this is a row
the retraction protocol cannot reach either, and it is created by an ordinary successful
promote whose collect step did not complete. A curator who never collects an ID map is not
merely postponing a link — they are making that row permanently unretractable by the normal
path.

Read the history above with a correction in mind. When the paragraphs above were written the
feed **was** empty, and this section said so — it prevents the next strand, not the ones
already on the ground. That stopped being true within two days. Between 2026-09-10 and
2026-09-12 the journal filled with **216 entries**, 215 of them the AECI-852 reach-edge
retirement and one the AECI-878 stray, and none of them were consumed because nothing here
read the feed.

**The part worth remembering is where those 216 rows were.** Migration `0027` (AECI-721) moved
connector-powered edges out of `integrations` into `connector_evidenced_pairs` **with their ids
verbatim**, so a `supabaseId` on a journal entry names a row in *either* table and the entry
itself cannot say which. 215 of the 216 were in the pairs table — the table the daily
set-difference sweep excludes by design. So the sweep read **green** on all 215 while they were
live on the public site, and a consumer written against `integrations` alone would have deleted
1 row, concluded the other 215 were already gone, and **confirmed** them. That is the
unrecoverable direction: confirming stamps `synced_at`, the entry leaves the feed, and the
journal held the only surviving copy of the `supabaseId`. Both tables are read on resolve and
again on verify, for exactly that reason.

The order is **delete → verify → confirm**, always, and it is enforced structurally rather than
by convention: the confirm function accepts only the token the both-table verifier returns.

The consumer is also bounded to the **integration class**. The feed journals
`entity: 'product' | 'integration' | 'vendor'`, and a `product` entry resolves against neither
delivered-tier table — so to the consumer it is indistinguishable from an edge that is already
gone. Those entries are **parked**: reported, never deleted, never confirmed. Their repair is
`ops:retract-product`, and leaving them pending is the harmless direction. An entry with a
missing `entity` is parked for the same reason.

That lane has one trap of its own. A product can be the **connector** of a
`connector_evidenced_pairs` row, not only an endpoint, and all three of that table's product
FKs cascade, with `claims` → `attestations` two levels below. So retracting one connector
product removes every pair it powers: 16 to 22 each for Agave ERP Sync, Aquifer and Trimble
AppXchange. Since AECI-904 `ops:retract-product` prints those pairs per role (as connector, as
endpoint A, as endpoint B) and **refuses** them unless `--delete-evidenced-pairs` is passed.
`--force` does not cover them. Since AECI-1088 a **vendor-held** pair is refused even with the
flag and with `--force`: the flag covers AECi-seeded pairs only (§4b). With the flag it deletes attestations → claims → pairs → the
product explicitly, in the same batch as the tombstones, and adds each pair's
`pair:{min}__{max}` tag and `product:` for both endpoints and the connector to the purge. It
never relies on the cascade.

Run state as of **2026-09-14: 254 of 254 deleted and confirmed, 0 held, feed empty.** It got
there in four runs — 214, then the 2 that first run held back, then 17, then 21 — and the gap
between the first two is the part worth reading. A **fifth** run followed the same day on the
other cohort: AECI-916's 2 ruled rows, deleted and verified but **not** confirmed, because
they were never in the feed to begin with. The daily strand audit reached **exit 0 with every
bucket empty** after it, for the first time since AECI-897 put `connector_evidenced_pairs` in
scope.

The 2026-09-13 run took 214 and **held 2** — the Agave ERP Sync connector pairs carrying 21 claims
between them. At that moment the public promote contract could not land a claim anchored to a
connector pair, so deleting them would have cascaded 21 curator rulings away with nowhere to put
them back. The daily backstop grew a `pendingRetractions` bucket (below) so this class can never
again be invisible to it, and that bucket carries a documented hold list so a deliberate hold does
not leave the job permanently red.

**AECI-891 ruled later the same day, and it ruled the way that keeps the claims.** A claim **can**
anchor to a reached pair and AECi carries it — the third anchor in `DATABASE_SCHEMA.md` §5a.1, and
the `claims[]` array in §3a. The rejected alternative was translating the anchor onto
`connector_evidenced_pairs`, which would have invented a delivered row for a pair nobody built. So
the hold cleared on a **sequence**, not on a single merge, and all three steps are now done:

1. AECI-891 reached production on `b5a75c93`, promoted 2026-09-13 23:31 UTC.
2. AECI-910 re-sent both Agave catalogues through `POST /api/promote/connector-catalog`, landing
   21 claims on the reach tier — 12 on `connector_pairs` `recR26YP4tgDvNj6V`, 9 on
   `reczhKqHUJZTSlUI2`.
3. AECI-909 ran the consumer over the remaining 2 entries on 2026-09-14: deleted, verified in both
   tables, confirmed. `HELD_RETRACTIONS` was emptied in the same change, and the consumer's two
   numeric guards — its shape gate and its cascade ceiling — were **reset to zero** in it as well,
   so the next cohort refuses until an operator measures and pins it. A spent authorisation left
   in the file is not a guard: a later cohort of the same shape would have matched it by
   coincidence. See that lane's README, "Re-running this lane".

**Step 2 is the one that cannot be checked the obvious way.** A `claims[]` entry naming a pair that
does not exist here lands in `skipped[]` and the job still reports `complete`, which looks exactly
like success. AECI-910 was verified against a live apply response reading `claims created 0,
updated 0, unchanged 21, deleted 0, skipped 0` and against a direct count in production D1, never
against the job status. Check the same way before releasing any future hold of this shape.

**What the release actually costs, stated plainly.** The 21 claims survive, but nothing renders them
yet — the reach-tier surface is AECI-716 and is unbuilt. So both pair pages
(`procore-project-management ↔ foundation-software`, `autodesk-build ↔ foundation-software`) now
serve **200 with `noindex`** rather than a delivered edge, which is the same outcome the other 213
AECI-852 rows took and is correct: the pairs assert reach, not delivery. The data is in D1 waiting
for the surface.

**The third run is the one that shows what this lane is actually for.** The first two drained a
backlog. On 2026-09-14 the lane took its first *routine* batch: AECI-889 batch 1 retired 17
Agave ERP Sync duplicates that were simultaneously a built edge and a reachable pair, and the
17 journal entries were consumed the same day they were written. That is the intended cadence,
and it repeated within hours: the fourth run took AECI-889 batches 2 and 3 together — 1 Trimble
App Xchange entry and 20 Aquifer entries, 21 rows, all in `connector_evidenced_pairs` — and
drained them the same day. AECI-889 has **Kroo** left plus the MindCloud check, with Zapier
deferred; Kroo's rows are unpromoted, so that batch may journal nothing at all.

That batch also set the lane's cascade record — **169 claims and 169 attestations**, against the
21 the previous hold agonised over. It was safe for one reason: upstream's `reanchor_claims`
had already moved all 169 onto reach-tier `connector_pairs` rows through the AECI-891 third
anchor, and each of the 17 evidenced pairs was matched to its `connector_pairs` twin and the two
claim counts compared **row by row** before the ceiling moved. 169 = 169, no pair without a
twin, no twin short. The reach population read 190 before the delete and 190 after.

**Compare per pair, not in aggregate.** A cohort whose totals match while one pair is 12 over and
another 12 short passes an aggregate check and destroys rulings anyway. The aggregate cannot
see it; the per-pair join can. That is now the documented shape for raising the ceiling.

**And take the cascade from a dry run against this database, never from the upstream report.**
Batches 2 and 3 reported **0 claims cascaded** upstream and the real AECi figure was **4**,
because `reanchor_claims` moves the review app's own claims off the record before the upstream
delete while the AECi delivered copies stay put — a promote creates the reach copies and cannot
remove the delivered ones. The two numbers answer different questions and only the dry run
answers the one the ceiling is guarding.

**Vendors have no journal arm, and so have their own lane (AECI-1024).** The journal carries
products and integrations only, and the review app refuses to delete a vendor that is live in
production, so a vendor row that ends up owning nothing is unreachable from both directions. A
vendor with **zero products and zero owned edges** — owned edges meaning both
`integrations.built_by_vendor_id` and `connector_evidenced_pairs.built_by_vendor_id` — is removed
on the AECi side with `pnpm --filter @aeci/api ops:retract-vendor`, which refuses any vendor that
owns something and has no `--force`. It deletes the vendor's review replies and the field contests
it filed, detaches `claims`, `attestations`, `page_views` and the contests it owned, deletes the
vendor, and writes one `audit_log` row (`action = 'vendor.deleted'`) in the same batch, with every
count on it (AECI-1226). Only
**after** that run does the review app clear the record's `supabase_vendor_id` and delete it.

#### Operating notes (moved from CLAUDE.md, 2026-09-23)

- The edge AECI-798 stranded was Roofr → QuickBooks Online, and it stayed stranded for three days.
- Both directions of the id-directed cross-table move re-home the claims **before** dropping the source row. The cascade is two levels deep (`integrations` or `connector_evidenced_pairs` → `claims` → `attestations`). Nothing can make `claims_anchor_check` block a delete, so the order is the only protection.
- The contests follow the same order (AECI-1110, `apps/api/src/routes/promote-contests.ts`): destination INSERT, claim re-home, contest re-anchor, then a sentinel that aborts if any contest is still on the source, then the DELETE. `integration_field_challenges` is `ON DELETE CASCADE` off both tables, so that sentinel is the only thing between a contest filed mid-promote and the cascade.

### 5.2 `claims[]` replaces AECi curation only (AECI-604)

**Since Stage 2, a claim absent from your payload is no longer a guaranteed delete.**
This is the one place where "join sets are replaced to exactly match what you send"
stops being the whole truth, and it is deliberate.

Vendors can now author their own claims and attest to existing ones through the vendor
portal. The review app has never had any way to see those rows — it only ever emits
`source: "aeci"` attestations — so a replace-everything ingest would silently delete a
vendor's assertions on every re-push of a claimed product. Instead, promote merges **by
origin**:

| What you send | What AECi does |
|---|---|
| A claim whose `(dataObject, direction)` already exists on that integration | **Reuses the existing row**, keeping its id and every vendor attestation on it. Only the `aeci` attestation is rewritten. |
| A new `(dataObject, direction)` | Creates it, `origin = "aeci"`. |
| You omit a claim AECi created and nobody else attests | Deleted, as before. |
| You omit a claim a **vendor has attested** | **Converted, not deleted** — it becomes `origin = "vendor"` and keeps the vendor's attestation. AECi has withdrawn its curation; the vendor's assertion stands on its own and renders as one-sided on the pair page. |
| You omit a claim AECi created that nobody attests, but the two companies hold a **private thread** on it (AECI-1536) | **Deleted, as above.** In the same batch the thread is detached from the claim and closed `claim_removed`, with its messages kept (`STAGE_2_ATTESTATIONS_SPEC.md` §15.5). A private conversation never keeps a claim on the public page. Nothing is reported in `preserved[]`. |
| A claim a **vendor created** (you never sent it, and never will) | Never touched, under any payload — including an empty `claims[]`. |

Three consequences for the review app:

- **You are no longer the sole author of an integration's claim set.** Re-curation is
  still safe and still does what you mean; it just cannot assume it owns every row. If
  the pair page shows a claim your base has no record of, that is expected — a vendor
  put it there.
- **Only `source: "aeci"` is yours to write.** Sending `vendor_a` / `vendor_b` in an
  `attestations[]` is rejected per-claim into `skipped[]` (`kind: "claim"`) rather than
  written; those slots are derived from product ownership and are not settable from a
  payload.
- **Claim ids are now stable.** A claim whose identity triple doesn't change keeps its
  id across re-promotes, so anything you store keyed on a claim id stays valid.

Whatever survived is reported in `preserved[]` (§4), so a re-promote of a claimed
product shows explicitly which rows were kept rather than leaving you to infer it.

---

## 6. Errors

Failures now arrive on **two different surfaces**, and you need to handle both:

- **Synchronous** — the kick-off rejected your request outright. These are things
  you can fix (or must escalate) before any work happened; nothing was committed.
- **On the job** — the kick-off succeeded but the commit failed. The poll returns
  `200` with `status: "errored"` and a structured `error`.

Synchronous rejections use the standard AECi envelope:

```jsonc
{ "error": { "code": "VALIDATION_FAILED", "message": "…", "field": "product.name", "details": { … } },
  "trace_id": "…" }
```

### 6.1 Synchronous rejections (`POST /api/promote`)

| HTTP | `code` | Cause | What to do |
|---|---|---|---|
| 400 | `MALFORMED_REQUEST` | Body isn't valid JSON | Fix the request serialization. |
| 400 | `VALIDATION_FAILED` | Schema violation — missing required field, bad enum value, invalid `jobId`, duplicate `ref`, `extensionOf` using `ref`, integration endpoint `ref` that isn't the product, `builtByVendor` `ref` not in `vendors[]` | Read `error.field` / `error.details.issues`; fix and resend (same `jobId` is fine — nothing was started). |
| 401 | `UNAUTHENTICATED` | Missing or wrong bearer token | Check `REVIEW_APP_TOKEN`. |
| 413 | `PAYLOAD_TOO_LARGE` | Body over 8 MiB | Almost certainly a serialization bug — a real bundle is kilobytes. |
| 503 | `DEPENDENCY_FAILURE` | The AECi promote pipeline isn't configured on that environment | Not caller-fixable; report to the AECi team. |
| 503 | `DEPENDENCY_FAILURE` | A transient platform error, such as a lost connection (AECI-2472). This route never touches the database, so the lost call was to KV or the Workflow binding. `error.message` is `Service temporarily unavailable` | Retry with the **same `jobId`** after a short wait. The job may already have started, and the replay attaches to it. The same answer can come from `GET /api/promote/jobs/{jobId}`, where a retry is always safe. |
| 500 | `INTERNAL_ERROR` | Unexpected server fault starting the job | Safe to retry with the **same `jobId`**. Nothing was committed. Report `trace_id` if it persists. |

### 6.2 Job errors (`GET /api/promote/jobs/{jobId}`)

```jsonc
{ "jobId": "recAbC123XyZ-m0kq3f-9c1ea47b",
  "status": "errored",
  "error": { "code": "SLUG_CONFLICT", "message": "A concurrent promote generated a duplicate slug; retry the request." } }
```

| `error.code` | Cause | What to do |
|---|---|---|
| `SLUG_CONFLICT` | A concurrent first-time promote generated the same slug, so the create hit a `*_slug_key` unique constraint | Retry with a **new `jobId`**; the retry re-reads existing slugs and disambiguates (`-2`, `-3`, …), so it won't re-collide. |
| `VALIDATION_FAILED` | A name that can't be turned into a URL slug (reserved or empty after normalization) — only detectable once AECi tries | Fix the name; re-push with a new `jobId`. |
| `CATALOG_VENDOR_MANAGED` | Connector arm only (§3a). The catalogue is **vendor-managed** on AECi, so the review lane is frozen for it | **Do not retry — not with this `jobId` and not with a new one.** Stop syncing that catalogue and render it read-only your side. Only an AECi operator can return it to review authorship. |
| `INTEGRATION_CLAIMED_DURING_PROMOTE` | An integration in the bundle was claimed by its owner after AECi planned the write and before it committed (§4b). The whole batch rolled back | Re-push with a **new `jobId`**. The re-push reports that edge in `skipped[]` and commits the rest. |
| `VENDOR_OWNED_DURING_PROMOTE` | A vendor the plan treated as unowned and writes, or a product at either end of a written edge, became owned (claim approval or seat provision) after AECi planned the write and before it committed (§4a, AECI-1415). Since AECI-2041 also: the connector of a Sync Service pair written on an owned endpoint stopped being a Sync Service before commit (§4a). The whole batch rolled back | Re-push with a **new `jobId`**. The re-push reports those rows in `skipped[]` and commits the rest. |
| `VENDOR_RETURNED_DURING_PROMOTE` | The vendor a new product was being proposed to stopped owning its records (the admin "Return records to AECi") after AECi planned the proposal and before it committed (§4a, AECI-1416). The whole batch rolled back | Re-push with a **new `jobId`**. The vendor is AECi's again, so the product is created normally. |
| `PRODUCT_PROPOSED_DURING_PROMOTE` | Another promote stored a proposal for the same new product `ref` after AECi planned this one and before it committed (§4a, AECI-1416). The unique index on `product_proposals.ref` aborted the whole batch | Re-push with a **new `jobId`**. The re-push reports the product as already sent, with the stored `proposalId`, and commits the rest. |
| `CONTEST_CHANGED_DURING_PROMOTE` | A contest on an edge this bundle moves between `integrations` and `connector_evidenced_pairs` was filed, withdrawn or decided after AECi planned the move and before it committed (§3.4a, AECI-1110). The whole batch rolled back | Re-push with a **new `jobId`**. The re-push re-anchors the contests as they now stand. |
| `THREAD_CHANGED_DURING_PROMOTE` | A private thread on an edge this bundle moves into `connector_evidenced_pairs` or makes connector-powered in place, or on a claim this push or page deletes or (AECI-2440) replaces on its natural key, opened or closed after AECi planned the batch and before it committed (§3.4a, §3a, AECI-1536, AECI-1541). The whole batch rolled back | Re-push (or re-send the page) with a **new `jobId`**. The re-push closes the threads as they now stand. |
| `MODULE_LINK_CHANGED_DURING_PROMOTE` | The platform your `moduleOf` names became a module, or the product gained a module, after AECi planned the link and before it committed (AECI-2343, `STAGE_1_5_SPEC.md` §14.6). The nesting sentinel rolled the whole batch back | Re-push with a **new `jobId`**. The re-push refuses the link into `skipped[]` with `kind: "module"` |
| `CONNECTOR_ROW_CHANGED_DURING_PROMOTE` | A connector mapping, surface or reach claim your page replaces on its natural key was moved by another write after AECi planned the page and before it committed (AECI-2439, claims AECI-2440). The replacement sentinel rolled the whole batch back | Re-send the page with a **new `jobId`**. It re-plans against the rows as they now stand |
| `VENDOR_OWNED_TWIN_CREATED_DURING_PROMOTE` | A vendor created or claimed a strong-match twin of an integration this bundle was about to insert, de-route or update, after AECi planned the write and before it committed (§4c). The whole batch rolled back | Re-push with a **new `jobId`**. The re-push reports that edge as `VENDOR_OWNED_TWIN` in `skipped[]` and commits the rest, unless the edge is an UPDATE of a row that already matched the new vendor row, which the re-push writes (§4c). |
| `INTERNAL_ERROR` | Unexpected server fault during the commit | Retry with a **new `jobId`**. The commit is a single atomic batch, so a failed job wrote nothing. Escalate if it repeats. |

**An `errored` job wrote nothing.** The commit is one `runBatch` transaction, so there is
no partial state to clean up. Retrying needs a **new `jobId`** — the old one is
permanently bound to the failed attempt (that is the same guard that stops a replay
from double-committing).

> **That rule applies ONLY to a job that reported `errored`, and it is the opposite of
> the rule for a failed kick-off.** If `POST /api/promote` itself returns non-2xx, keep
> the marker and **replay the SAME `jobId`** (§2.1) — the call may already have started a
> job, and a second id would create a second product. Read the two together: a new id for
> a job that ran and failed; the same id for a call that may never have been accepted.

**404 on a poll** means AECi has no record of that job: either the `jobId` was never
successfully kicked off, or it is older than the retention window. **A `404` is a
kick-off-shaped failure, not a job error** — the safe move is to keep your marker and
replay the **same** `jobId`, which either attaches to a job you could not see or starts
the one that never began. Minting a new id here risks a duplicate, because a `404`
cannot distinguish "never ran" from "ran, and aged out". If the marker is older than the
retention window, check whether the product is already live before pushing anything.

### 6.3 Every rejection is logged

You don't have to keep the HTTP response body to diagnose a failed push. **Every
rejected promote — synchronous or on the job — emits a detailed structured log** under
`source:review-app-promote`, so the AECi operator can find and triage it from the
log console alone:

> **Which console.** **PostHog Logs** (ADR 0024; the Datadog leg was deleted at AECI-651).
> The **contract below was unchanged by the swap** — the same
> attributes, the same `source`, the same `trace_id` correlation. Only the query syntax differs:
> a Datadog `service:aeci-api source:review-app-promote` search becomes an attribute filter on
> the OTLP resource attribute `service.name` plus the `source` attribute. Nothing the review app
> sends or the curator does changes.

- **Where:** service `aeci-api`, filter `source:review-app-promote`.
- **Synchronous rejections** carry the HTTP status (as `http_status` — the bare `status`
  attribute is reserved for the log level on both vendors), the error `code`, the `field`
  (when set), the full `details` (for a `VALIDATION_FAILED`, the entire Zod
  `issues[]`), the request `path`/`method`, and the **same `trace_id`** returned in
  the response envelope — so a curator-reported `trace_id` pivots straight to its
  log line. Level: 4xx at `warn`, 500 at `error` (plus the server stack).
- **Job failures** emit `aeci.api.promote.job_failed` at `error`, carrying the
  `job_id`, the error `code`, and the reason. A job failure never passes through the
  HTTP error path, so this log — not a status code — is the operator's record of it.
  Pivot on the `job_id` the curator saw.
- **Job outcomes** are also metrics: `aeci.api.promote.job{outcome:complete|errored}`
  and `aeci.api.promote.job.duration_ms`, so a slow-but-succeeding ingest is visible
  too (see `docs/OBSERVABILITY.md`).

This is promote-specific — the public read endpoints stay silent on 4xx to avoid
log noise. So "look in the logs" is the authoritative way to see why a promote was
rejected; you don't need to plumb the response body anywhere else.

> **This invariant did not hold before AECI-666.** The post-commit tail issued one
> request per `audit_log` row, all at once,
> which exhausted the invocation's connection budget. The runtime cancelled the
> stalled responses into `fetch` promises that never settle, so forwards were
> dropped with no error and no warning anywhere: the failure mode this section's
> promise is specifically meant to rule out. The audit forwards are now a single
> batched request per vendor, every transport releases its response body, and a
> hook that stays unsettled for 20s is abandoned with a `console.warn` visible in
> Cloudflare Workers Observability rather than hanging the invocation. If you are
> diagnosing a promote from before that fix landed, treat "no log record" as
> inconclusive, not as "it didn't happen" — the `promote_jobs` ledger in the app database is the
> authoritative record of what committed.

### 6.4 Partial promotes (`skipped[]`) are logged too

A `complete` job with a non-empty `result.skipped[]` (§4) is a **partial** promote —
some entities couldn't be linked (an integration/extension whose far endpoint isn't
promoted yet, a usefulness group, a claim `dataObject`, or a trade, category,
audience or phase that didn't resolve). Those never fail the promote, so they're easy to miss. They are surfaced
in the logs as:

- a single `warn` log `aeci.api.promote.partial_skipped` (`source:review-app-promote`)
  detailing every `{ ref, kind, reason }` plus per-kind counts, and
- an `aeci.api.promote.skipped` count metric tagged by `kind`
  (`integration` / `extension` / `usefulness` / `claim` / `trade` / `category` / `audience` / `phase`), for an alert to watch.

So a curator's silently-dropped push is visible even though the job
completed successfully. (You should still inspect `result.skipped[]` and re-push once
the blocking condition clears — the log is the operator's backstop, not a substitute
for handling `skipped[]`.)

**A skipped category / audience / phase is the vocabulary drifting** (AECI-1048). Promote no longer creates these terms, so the old `aeci.api.promote.taxonomy_created` signal is gone. A skip of `kind:category`, `audience` or `phase` means the review app sent a value that the seed in `apps/api/seed/taxonomy.sql` does not hold. Re-sending will not clear it. Add the term to the seed and to the review app's copy (§3.3).

**`unresolvedLinks[]` is logged separately, and deliberately at a lower severity**
(AECI-730). It gets an **`info`** log `aeci.api.promote.unresolved_link` (every
`{ ref, field, supabaseId, outcome }` plus per-field counts) and an
`aeci.api.promote.unresolved_link` count tagged by `field` (`powered_by` /
`built_by`). It is **not** a `warn` and it does **not** feed
`aeci.api.promote.skipped`, because the unpromoted-connector case (Make, n8n, Boomi) makes it
permanently non-zero. Zapier and Workato were that case under the AECI-700 park until
AECI-1064 reversed it on 2026-09-23 — folding it in would leave "something wasn't written" dirty
forever. The actionable read is a **rise** in `field:powered_by`, not its presence.
No monitor pages on it.

---

## 6a. Edge-cache freshness after a promote (AECI-105)

You don't need to do anything for this — it's documented so you know what to
expect. After a successful promote commits, the AECi API invalidates the public
pages your push affected by purging their edge-cache tags (the product / vendor
detail pages, the `/products` and `/vendors` indexes, the relevant
category/audience/phase/trade browse pages, and — when a new taxonomy term or a new
product/vendor was created — the taxonomy nav and `sitemap.xml`). So a re-pushed
**edit** (e.g. a corrected description) becomes visible publicly within one edge
round-trip rather than waiting out the cache TTL.

**Failure semantics (deliberate):** the purge is **best-effort and runs after the
write commits**. It is fired asynchronously and **never affects the job outcome** —
a promote still reports `complete` even if the subsequent purge fails. It is also
dispatched *after* the job completes, so it never delays your poll. Under the hood
the API Worker **enqueues** a tag-purge message onto the AECi cache-purge queue
(`aeci-cache-purge-{env}`); the SSR Worker's consumer does the actual eviction via
native Cloudflare Workers Cache (`ctx.cache.purge()`). The old direct HTTP
purge-by-tag API call was retired in the Workers Cache migration. On the AECi side
every purge is observable as
`aeci.cache.purge{source:promote,outcome:ok|purge_failed|no_cache}`, plus a `warn`
log if the eviction fails (the queue consumer retries it). If a purge ultimately
fails, the only consequence is that the affected pages fall back to their normal
edge TTL (≤15 min on detail pages) — the same staleness window that existed before
this behavior was added, so there is no correctness regression. No retry or action
is required from the review app.

**Known bounded gaps (tracked, out of scope here):**

- **Embedded entities** (a product page showing its vendor) aren't reverse-tagged
  yet (Phase 4). Until then, editing *only* a vendor refreshes the vendor's own
  page promptly but not the product pages that display it — those repaint on the
  next TTL expiry.
- **Integration *detail* pages** (`integration:{id}`) are not yet purged because
  integration seeding is temporarily disabled (AECI-86). When it is re-enabled, the
  integration detail pages and the two linked product pages will be added to the
  purge set.
- **Pair pages are purged now (AECI-297).** A promote that touches an integration —
  including a claims-only re-push — emits the Stage 1.5 `pair:{min}__{max}` cache tag
  and buffers both orientations of the pair URL for both search engines (since
  AECI-340 each is an indexed page with its own canonical), so the consolidated
  product-pair page refreshes for both orientations. **The two engines are buffered,
  not submitted, and they are buffered differently.** IndexNow gets a row in
  `indexnow_queue` for a daily cron to submit (00:05 UTC, highest tier first, since
  AECI-1136; `*/20` before). Google gets a row in
  `gsc_recrawl_queue` (AECI-945), which is a worklist a person drains through Search
  Console, tiered `pair.created` or `pair.updated`. A daily inspection cron (AECI-1236) later closes
  the rows Google has already re-crawled, and the request itself stays manual. Neither arm makes an outbound
  request on the promote. Since AECI-1184 each buffered URL also gets a cause row
  carrying your `jobId` (`recrawl_queue_causes.promote_job_id`,
  `DATABASE_SCHEMA.md` §9.6b), so a later submission names the promote that caused
  it. The id reaches the hook as an argument, never through the commit context.
  The promote response's
  `sourceSlug` / `targetSlug` (§4) are populated by the ingest precisely so this
  needs no extra DB read. (The pair page itself renders once AECI-294 lands; until
  then the tag purge is a harmless no-op and the pings are best-effort.)
- **IndexNow is told about fewer pages than the purge covers (AECI-1130, 2026-10-16).**
  The purge still covers every hub and facet page listed above. IndexNow gets `/products`
  only when the product was `created`, and a category, audience or phase page only when
  that term or the product was `created`. Re-pushing an existing product announces its
  detail page and nothing on the hub side, because those pages list the same entries. A
  re-push that moves an existing product between categories therefore announces no facet
  page; crawlers reach them through the sitemap. Trade URLs are unchanged (below). The
  drain also holds back a URL IndexNow accepted in the last 7 days. ADR 0025's 2026-10-16
  amendment is the record.
- **Trades are purged in full, but submitted to indexing services only when published
  (AECI-546, decided).** A promote touching any trade — one you *set* **or** one you
  *removed* by re-pushing without it — purges that trade's browse page plus the
  `/trades` index, the taxonomy nav, and `sitemap.xml`, because the trade facet is
  publication-gated (a term crossing the `TRADE_PUBLISH_MIN_PRODUCTS` floor — 1
  promoted product since 2026-08-14 — changes those surfaces
  without any term being created or deleted). **Purging and pinging deliberately
  differ in scope:** purging is about staleness, so it covers every touched trade,
  published or not; pinging is about *indexing*, so a sub-floor term — which serves
  `noindex` and is absent from the sitemap — is never submitted. After the write
  commits, the API re-counts each touched trade and submits only the ones at or above
  the floor, plus the `/trades` index itself (its per-term counts changed either way).
  This supersedes AECI-542's interim blanket exclusion, which deferred the call here.
  Nothing changes on your side: you send `trades`, the API decides what to advertise.

---

## 6b. Search-index freshness after a promote (AECI-139)

Also nothing for you to do — documented for expectations. Alongside the edge-cache
purge above, a successful promote also pushes the promoted records to Algolia
**immediately** (the product, its vendors, and any integrations), so they're
*searchable* right away rather than waiting for the 08:00 UTC (= 03:00 EST) daily sync. This closes
the "viewable on promote but not searchable until the daily sync" gap.

Same failure semantics as the purge: it's **best-effort, post-commit, and never
affects the job outcome** — a promote reports `complete` even if the Algolia push fails,
and the push never delays your poll.
Outcomes are observable as `aeci.algolia.sync{trigger:promote,entity,outcome}` plus a
`warn` log (`aeci.api.promote.algolia_sync_failed`) on failure; a failed push is
reconciled by the next daily sync. When the Worker has no Algolia credentials
(local) the push is a graceful no-op. Since AECI-1268 (2026-10-10) it is also a no-op whenever `ENV` is not `staging`, `demo` or `production`, unless `ALGOLIA_ALLOW_LOCAL_WRITES=true` is set in `apps/api/.dev.vars` (`apps/api/src/lib/algolia-write-guard.ts`; one warning per isolate). Membership matches the daily sync
and the bulk reindex: promoted products/vendors are upserted; an integration is indexed
only when both its endpoint products are promoted.

---

## 6c. Home-page stats freshness after a promote (AECI-305)

Also nothing for you to do — documented for expectations. The home page's
credibility row ("N products · N vendors · N integrations"), recently-added and
trending read the `home.*` `stats_cache` keys, which are **not
live-aggregated** (§10). They were historically written only by the daily 07:00 UTC
compute cron — so before this change, a promote made the products/vendors/integrations
counts on `/products` update immediately (live) while the **home banner stayed frozen
at the last cron snapshot** until the next run.

Now a successful promote also triggers a recompute of those `stats_cache` keys (via
the same `runHomeStats` the cron uses), which **then** purges the home page's edge
cache (`index:home`) so it repaints with the fresh numbers. Since AECI-2379 that recompute
runs the `'catalog'` scope: it reads no `page_views`, and the two view-ranked keys re-hydrate
the ranking the daily cron stored (`lib/home-stats.ts`, `HomeStatsScope`).

**Debounced since AECI-1509.** The promote does not recompute on its own. It sends one
`{ job: 'stats', trigger: 'promote', enqueuedAt }` message onto the `aeci-stats-{env}` queue with a **60 s delay**. The
consumer recomputes only when no debounced run has started since that message's `enqueuedAt`
(`stats_cache['home_stats_refreshed_at']` holds the last run's start). Every other
message that run already covers acks without work. A burst shorter than a minute
costs one recompute and one `index:home` purge. A longer one costs about one a minute.

**Freshness bound:** the home banner repaints at most about 60 s after the **last** promote
of a burst, plus queue delivery and a few seconds of compute. Before AECI-1509 it was one
edge round-trip after each promote. If the message is lost, the next 07:00 UTC cron
still refreshes the keys. Local dev has no `STATS_QUEUE`, so there the promote still
refreshes inline, and a failed enqueue on a deployed tier falls back to inline too
(`aeci.stats.enqueue_failed`).

Same failure semantics as the purge and Algolia push: **best-effort, post-commit, and
never affects the job outcome** — a promote reports `complete` even if the recompute or
purge fails, and neither delays your poll. Outcomes are observable as `aeci.stats.compute{trigger:promote,outcome}` (plus
the per-key `aeci.stats.compute.key*` signals), `aeci.cache.purge{source:promote,
outcome}`, `aeci.stats.refresh_requested{outcome:queued|inline}` on the promote, and
`aeci.stats.debounce{outcome:ran|coalesced}` on the consumer. Ordering is deliberate: the `stats_cache` recompute runs in **every**
environment (it fixes the read-endpoint data even locally); only the `index:home`
purge is gated on the Worker's CF credentials. A failed recompute self-heals at the
next daily cron.

---

## 7. Worked example

A product (**Revit**) with one vendor (**Autodesk**), two categories, and one
integration to an already-promoted product (**Navisworks**,
`id = 7c9e6679-7425-40de-944b-e07fc1f90ae7`), built by Autodesk.

### Step 1 — stamp the marker

Write `promote_job_id = "recRevit001-m0kq3f-9c1ea47b"` onto the Revit row in the review app
**before** anything below. If everything after this point dies, that marker is what
makes the promote recoverable.

### Step 2 — kick off

```http
POST https://<staging-api-host>/api/promote
Authorization: Bearer ************
Content-Type: application/json
```

```json
{
  "jobId": "recRevit001-m0kq3f-9c1ea47b",
  "vendors": [
    { "ref": "v1", "companyName": "Autodesk", "website": "https://autodesk.com", "isPrimary": true }
  ],
  "product": {
    "ref": "p1",
    "name": "Revit",
    "productRole": "application",
    "description": "BIM authoring tool for architecture, structure, and MEP.",
    "website": "https://www.autodesk.com/products/revit",
    "categories": ["BIM", "Design Authoring"],
    "audiences": ["Architecture"]
  },
  "integrations": [
    {
      "ref": "i1",
      "name": "Revit → Navisworks",
      "sourceProduct": { "ref": "p1" },
      "targetProduct": { "supabaseId": "7c9e6679-7425-40de-944b-e07fc1f90ae7" },
      "builtByVendor": { "ref": "v1" },
      "mechanismKind": "native",
      "direction": "a_to_b",
      "claims": [
        {
          "dataObject": "models",
          "direction": "a_to_b",
          "attestations": [{ "source": "aeci", "asserted": true }]
        }
      ]
    }
  ]
}
```

Returns immediately:

```json
{ "jobId": "recRevit001-m0kq3f-9c1ea47b", "status": "queued" }
```

### Step 3 — poll

```http
GET https://<staging-api-host>/api/promote/jobs/recRevit001-m0kq3f-9c1ea47b
Authorization: Bearer ************
```

While it runs: `{ "jobId": "recRevit001-m0kq3f-9c1ea47b", "status": "running" }`. Once the
commit lands:

```json
{
  "jobId": "recRevit001-m0kq3f-9c1ea47b",
  "status": "complete",
  "result": {
  "vendors": [
    { "ref": "v1", "id": "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", "slug": "autodesk", "operation": "created" }
  ],
  "product": {
    "ref": "p1",
    "id": "0f8fad5b-d9cb-469f-a165-70867728950e",
    "slug": "revit",
    "operation": "created"
  },
  "integrations": [
    { "ref": "i1", "id": "6ba7b810-9dad-11d1-80b4-00c04fd430c8", "operation": "created", "sourceSlug": "revit", "targetSlug": "navisworks" }
  ],
  "taxonomy": {
    "categories": [
      { "slug": "bim", "id": "9b2…", "operation": "reused" },
      { "slug": "design-authoring", "id": "a3c…", "operation": "created" }
    ],
    "audiences": [
      { "slug": "architecture", "id": "b4d…", "operation": "reused" }
    ],
    "phases": [],
    "trades": []
    },
    "skipped": []
  }
}
```

### Step 4 — collect

Write the IDs back to the review app — on Revit: `supabase_product_id = 0f8fad5b-…`; on
Autodesk: `supabase_vendor_id = 1b9d6bcd-…`; on the integration:
`supabase_integration_id = 6ba7b810-…` — and **then** clear `promote_job_id`. Clearing
it last is what makes an interrupted collect resumable.

`"trades": []` comes back because the request sent no `trades` — and that is the
*right* answer for Revit: it's a horizontal BIM authoring tool, not a tool with
trade-specific value, so per the tagging rule (§3.3) it carries no trade tags. Most
of the catalog looks like this. A paving-takeoff product would send
`"trades": ["paving-asphalt"]` and get `[{ "slug": "paving-asphalt", "id": …,
"operation": "reused" }]` back.

### Re-pushing an edit later

The curator fixes the description. Same four steps, a **new `jobId`**, and the stored
IDs on the bundle:

```json
{
  "jobId": "recRevit001-1755049800",
  "vendors": [
    { "ref": "v1", "supabaseId": "1b9d6bcd-bbfd-4b2d-9b5d-ab8dfbbd4bed", "companyName": "Autodesk", "website": "https://autodesk.com" }
  ],
  "product": {
    "ref": "p1",
    "supabaseId": "0f8fad5b-d9cb-469f-a165-70867728950e",
    "name": "Revit",
    "description": "Updated description.",
    "categories": ["BIM", "Design Authoring"],
    "audiences": ["Architecture"]
  },
  "integrations": [
    {
      "ref": "i1",
      "supabaseId": "6ba7b810-9dad-11d1-80b4-00c04fd430c8",
      "sourceProduct": { "ref": "p1" },
      "targetProduct": { "supabaseId": "7c9e6679-7425-40de-944b-e07fc1f90ae7" }
    }
  ]
}
```

Every `operation` in `result` comes back `updated`; the slugs are unchanged.

Note the new `jobId`. A `jobId` is bound to one attempt for the life of its retention
window, so reusing the first promote's id would just hand you back that job's old
`result` instead of running the edit.

---

## 8. Quick checklist for the review-app implementer

- [ ] Store the AECi `REVIEW_APP_TOKEN` server-side; send it as `Bearer`.
- [ ] **Generate a unique `jobId` per promote attempt and stamp `promote_job_id` on the product's row BEFORE the push** (§2.1). This ordering is the duplicate-safety guarantee — there is no key on the AECi side.
- [ ] **Poll `GET /api/promote/jobs/{jobId}` until `complete`, then collect, then clear the marker** — in that order. The `202` means "accepted", not "done".
- [ ] **Never push a row that still has a pending `promote_job_id`.** Collect its job first (or let the reconcile sweep do it); a fresh push with a new `jobId` and no `supabaseId` is a create, and that is how duplicates happen.
- [ ] Retry a failed *kick-off* with the same `jobId` (free, idempotent); retry a failed *job* with a NEW `jobId` (§6.2).
- [ ] Assemble one product bundle per "Promote" click (product + its vendors + its integrations).
- [ ] For a "push just the vendor edit" action, send only `vendors[]` with the stored `supabaseId` (§3.5); expect `product: null` back.
- [ ] Use made-up `ref`s to wire the bundle together; keep them unique per request. A **product** `ref` must be your record ref, `p:rec…`: a new product for an owned vendor is stored as a proposal keyed on it, and any other ref is refused for that case (§4a).
- [ ] Omit `supabaseId` on first promote; include stored IDs on re-push.
- [ ] Never send slugs; persist the slugs AECi returns (they're the public URLs).
- [ ] Persist every returned `id` against your record, durably.
- [ ] Only include integrations whose far endpoint is already promoted (reference it by `supabaseId`); inspect `result.skipped[]`.
- [ ] Promote a connector **before** any edge naming it as `poweredByProduct`, and inspect `result.unresolvedLinks[]` — an entry there means the edge landed with no connector link (§4). Treat `field: "powered_by"` on a Zapier/Workato edge as expected and permanent, not as a retry signal. To *remove* a connector send `poweredByProduct: null`; omitting the key leaves the stored value untouched.
- [ ] Send `categories[]` / `audiences[]` / `phases[]` values that already exist in `apps/api/seed/taxonomy.sql` (AECI-1048). They resolve find-only by slug, then name. An unknown value comes back in `skipped[]` as `kind: "category"`, `"audience"` or `"phase"` and is never created. To add a term, change the seed and the review app's copy together.
- [ ] Send `trades[]` only for products with **trade-specific value** (§3.3) — most products send none, and horizontal platforms send an empty array. Values may be slugs, names, or aliases; they resolve find-only, an unrecognized value comes back in `skipped[]` as `kind: "trade"` (never a term you just invented), and omitting the key **clears** the product's trades.
- [ ] Nest each integration's data-object `claims[]` under it (`dataObject` slug/name, `direction` `a_to_b`/`b_to_a`/`both` relative to source→target, **always**, even on a `poweredByProduct` edge, which AECi re-anchors itself (§3.4a), `attestations[]` with `source: "aeci"` — **only** `aeci`); a claim rides with its integration and an unrecognized `dataObject`, or a vendor-owned attestation source, comes back in `skipped[]` as `kind: "claim"`.
- [ ] Understand that `claims[]` replaces **AECi curation only** (§5.2): omitting a claim a vendor has attested converts it rather than deleting it, and a vendor-authored claim is never removed. Don't treat `preserved[]` as an error.
- [ ] Handle `skipped[]` kinds `"vendor"` / `"product"` (§4a): show the curator that the entity is **owned by its vendor and not writable from here** (a new product that would join an owned vendor is not created; it becomes a proposal, next item) — don't retry, and don't treat `product: null` as "no product sent" without checking.
- [ ] Handle a `kind: "product"` skip that carries **`proposalId`** (§4a, AECI-1416): the new product was stored as a proposal for the vendor that owns its record, or a re-send was refused because that `ref` was already sent. Record that the product was sent, show the curator the reason (it names the proposal's state), and never send that `ref` again. Integrations touching it come back skipped with `PROPOSED_PRODUCT_INTEGRATION_REASON`; re-send them once the product exists. An `errored` job with `PRODUCT_PROPOSED_DURING_PROMOTE` or `VENDOR_RETURNED_DURING_PROMOTE` is re-pushed with a new `jobId`. A `PROPOSAL_REF_REFUSED_REASON` skip means the ref was not `p:rec…`: fix the ref, then re-send. Tolerate `proposalId` being absent on older results.
- [ ] Handle `skipped[]` `kind: "integration"` with the claimed-integration reason (§4b): the integration's **owner has claimed it**, so it is vendor-owned and nothing about it is writable from here, including its claims. Show the curator that, and don't retry. An `errored` job with `INTEGRATION_CLAIMED_DURING_PROMOTE` or `VENDOR_OWNED_DURING_PROMOTE` is the one case to re-push, with a new `jobId`.
- [ ] **Receive the ownership record (§4d, AECI-1412):** an idempotent `PUT` per vendor, bearer-checked, keep the highest `version` (answer `409` to a lower one), replace rather than merge, and make every `vendor`-owned vendor, product and integration read-only. Bind an accepted proposal's `ref` to its `productId`.
- [ ] **Accept ownership record v2 (§4d, AECI-1413, ADR 0044):** parse `OwnershipRecordSchema` (a union on `schemaVersion`, 1 or 2). Store each owned record's `content` and `claims` read-only, mapped by reversing your promote mapping. Create a read-only mirror row for an unknown product or integration id. Store `recordHash` as received. Accept the `vendor_edit` and `admin_edit` reasons.
- [ ] **Never promote from a mirror write (§4a, §4d rule 6):** receiving a record never starts a promote, marks a record ready, or stamps `promote_job_id`. Cover it with a test.
- [ ] **Serve the versions read (§4d):** `GET {base}/vendors?ids=…`, at most 100 ids, same bearer, answering `{ vendors: [{ vendorId, version, recordHash }] }` for the vendors you hold, `recordHash: null` for a v1-only record.
- [ ] **Tell AECi when v2 is live,** so the operator flips `REVIEW_APP_MIRROR_SCHEMA` to `"2"` on production and runs the backfill. Before that, the live app keeps sending v1.
- [ ] Don't rely on `verified` — it is accepted and ignored (§3.2).
- [ ] **Send `lastReviewedAt` only on a genuine re-check, never as a default in your push builder** (§3.6). It is refused outright on a vendor-maintained record and reported as `kind: "review-signal"` (§3.6a). It becomes a public "Reviewed &lt;date&gt;." claim; stamping it on every sync turns it into `updated_at` with extra steps and makes the marker lie. Omitting it is always safe — the stored value is left alone. `maintainedBy` is not accepted at all.
- [ ] **Connector catalogues (§3a):** page at ≤500 rows, send the `catalog` header on **every** page, and use a distinct `jobId` per page. Send stub pages before pair/mapping pages if you want to avoid skips — but you do not have to, because a dangling reference is reported and re-sendable rather than fatal.
- [ ] **On the connector arm, inspect `skipped[]` even on a clean `complete`.** A full-mirror sync that dropped 200 mappings because their products are not promoted looks identical to one that dropped none.
- [ ] **Never let absence mean deletion on the connector arm.** A row missing from a page is a row on another page. Retire a stub or pair with a `removedAt` tombstone; hard-delete a mapping or surface through the explicit `deleted` object.
- [ ] **Send a reach claim in `claims[]` on the connector arm, anchored by `connectorPairId`** (§3a, AECI-891) — never as an `integrations[]` claim. The two anchors mean different things: one says somebody built the integration, the other says only that the two ends are joinable. Send the pair before the claim, or expect a re-sendable `kind: "claim"` skip.
- [ ] **Set `pairs[].surface` to `derived` on any pair you enumerated rather than found** (§3a, AECI-906). `unknown` promises a page exists and nobody read it; `derived` says no page exists. AECi counts `derived` toward reach and publishes it nowhere, so mislabelling it as `unknown` puts a non-existent vendor page into the publication candidate set.
- [ ] On a synchronous 4xx, surface `error.message` / `error.field` to the curator; on 5xx, retry (same `jobId`) then escalate `trace_id`. On `status: "errored"`, surface `error.code` / `error.message` and retry with a new `jobId` (§6).
- [ ] **Sync Service pairs (AECI-2041, AECI-2047).** Promote the connector product before its pairs, and re-promote the pairs' endpoints after it (§3.4a). Treat an `unresolvedLinks[] { field: "powered_by" }` entry on a Sync Service pair as an action. A pair on an owned endpoint writes (§4a), but an owned product's own bundle still skips its edges: when both endpoints are owned, send the pair as an integration-only push (§3.5). Accept the ownership record's optional `deliveredPairs[]` (§4d rule 9) and `ownerFlows` (§4d rule 10, AECI-2039).

## Usefulness ownership override (AECI-963)

`usefulness` remains optional nullable on the product promote payload, and for a product no vendor has touched nothing changes: promote writes it, clears it on `null`, and leaves it alone when the key is absent.

What changed is that the column can now be taken away from you. A vendor editing the "how teams use it" block in the vendor portal sets `products.usefulness_source` to `vendor`, and from that moment promote writes the column only while `usefulness_source IS NULL`. The test is inside the SQL UPDATE rather than read during planning, so a vendor save landing mid-promote still wins. Promote does not accept or write `usefulness_source`, and no upstream payload change is required.

The transition is deliberately one-way. Nothing in AECi clears `usefulness_source`, so once a vendor has written the block the review app's copy is dead for that product. Keep it or delete it as you prefer, but stop treating it as the source of truth. The `preserved[]` entry described in §4 is how you find out which products those are. *As built 2026-10-19 (AECI-1414): one-way again. The AECI-1407 lift at subscription end is withdrawn (ruling on AECI-1341).*

Why this field and not the rest of the catalogue: `usefulness` is narrative copy about a vendor's own product, and the vendor is better placed to write it than we are. The rest of the product record stays upstream-owned. See `STAGE_2_5_SPEC.md` §12 and ADR 0033.

## Logo ownership override (AECI-955)

`logoUrl` remains optional nullable text on vendor/product promote payloads. New records remain upstream-owned. On updates, the Worker writes it only when `logo_source IS NULL`, evaluated inside SQL rather than from a planning read. Vendor/admin edits and deliberate clears are preserved. Promote does not accept or write logo_source. The vendor-seat promote block still applies independently. No upstream payload change is required. See STAGE_2_5_SPEC.md §11 and ADR 0032.
