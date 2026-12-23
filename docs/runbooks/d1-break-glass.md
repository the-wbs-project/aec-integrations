# D1 break-glass deploy

> **Draft. Do not run.** This runbook waits for the go or no-go ruling (AECI-2600). It is proven by a
> rehearsal on demo before the demo cutover (AECI-2643, AECI-2645). **Delete this file in AECI-2649**,
> when the D1 databases are deleted. It has no use after that.
>
> **The script that runs is the copy in your checkout.** On a branch from `d1-final` that is the
> D1 version of `scripts/api-manual-deploy.sh`. So the break-glass exception (AECI-2643) must be on
> main's D1 script before the tag is set. See "Before the flip merges" and "The guard exception".

How to ship a fix to a tier that still runs on D1, while the promote freeze is on. Decision record:
ADR 0065 §3.2.

## When to use it

Only inside the promote freeze. That starts when the Postgres flip merges to main and ends when
production cuts over (`postgres-cutover.md`) or the flip is reverted. It lasts at most 7 days.

In that window `promote-to-prod` cannot ship a D1 build. It refuses any ref but `main`, and main
then holds the Postgres build. So a production defect needs another way out. This is it.

Use it for a defect that cannot wait for the cutover. Anything else waits.

## Who runs what

Chris runs every step. Steps 3 to 6 change production.

## Before the flip merges

### Land the exception on main's D1 script

**Chris.** Merge the AECI-2643 pre-flip PR. It adds the `AECI_BREAK_GLASS_TAG` exception to the D1
version of `scripts/api-manual-deploy.sh` on main. Without it, the tag below carries a script that
refuses every break-glass fix. Check it is on main.

```bash
git fetch origin main && git grep -c AECI_BREAK_GLASS_TAG origin/main -- scripts/api-manual-deploy.sh
```

It must print a count above 0.

### Tag the last D1 commit

**Chris.** Run this right before the flip's batch PR is squash-merged, so the tag is the last D1
commit on main. The tag name is `d1-final` (AECI-2643).

```bash
git fetch origin main && git tag -a d1-final origin/main -m "Last D1 commit on main (AECI-2643)" && git push origin d1-final
```

## Steps in run order

Run every command from the repo root.

### 1. Branch the fix from the tag

**Chris.**

```bash
git fetch origin tag d1-final && git switch -c break-glass/d1-fix d1-final
```

Make the smallest fix that works. Avoid a new D1 migration. If one is unavoidable, it must not touch
a table the cutover loads, and it must be added to the Postgres schema on main too.

Commit it. Run the checks that apply.

```bash
pnpm lint && pnpm typecheck && pnpm test:unit
```

Push the branch, so the commit exists outside this machine.

```bash
git push -u origin break-glass/d1-fix
```

### 2. Rehearse on demo, if demo still runs D1

**Chris.** Demo runs D1 until its cutover. Ship the fix there first, with step 3 and step 4 using
`demo` in place of `production`. Check it on `https://demo.aecintegrations.com`. Skip this step once
demo runs Postgres.

### 3. Deploy the API Worker

**Chris.** With `AECI_BREAK_GLASS_TAG` set, the script accepts a commit that is not on main, under
the checks in "The guard exception". It prints a `BREAK-GLASS DEPLOY` banner. It runs the D1
migration script, `scripts/d1-apply-migrations.sh`, never the Postgres runner. It refuses to deploy
while any D1 migration is still pending, then deploys with `COMMIT_SHA` set to the fix commit.
Wrangler uses your OAuth login, because the environment's `CLOUDFLARE_API_TOKEN` reaches only the
old account.

```bash
env -u CLOUDFLARE_API_TOKEN AECI_BREAK_GLASS_TAG=d1-final pnpm --filter @aeci/api run deploy:production
```

The migration step asks for confirmation. Accept it. A declined prompt makes the script stop with
nothing deployed.

### 4. Deploy the SSR Worker, if the fix touches `apps/web`

**Chris.** This script builds and deploys. It has no revision guard, so check you are still on
`break-glass/d1-fix` first.

```bash
git branch --show-current
```

```bash
env -u CLOUDFLARE_API_TOKEN pnpm --filter @aeci/web run deploy:production
```

### 5. Check

**Chris.**

- `https://www.aecintegrations.com/api/version` reports the fix commit. If step 4 ran, `/_version`
  does too.
- `/api/health` reports the database as ok.
- The defect is gone.

If the deploy is bad, roll the Worker back (`docs/CICD_PLAN.md` §6.1). The previous version is the
last promoted D1 build.

### 6. Carry the fix forward

**Chris.** The cutover replaces both Workers with the Postgres build from main. A fix only on
`break-glass/d1-fix` is lost then.

1. Port the fix to main through a normal PR, on the Postgres code.
2. Record the break-glass deploy on the incident issue and on AECI-2647: the fix commit, the time,
   and the main PR that carries it forward.
3. Note that demo and production may now run different code. `promote-to-prod` still checks demo's
   SHA, so the cutover promote is unaffected.

## The guard exception

`scripts/api-manual-deploy.sh` normally refuses any commit that is not merged into `origin/main`.
With `AECI_BREAK_GLASS_TAG` set it accepts HEAD instead when all of these hold:

- The working tree is clean. This guard runs first, as always.
- The variable is a valid tag name, and the tag exists on `origin`. The script fetches it without
  `--force`, so a local tag that differs from origin's is refused.
- The merge base of HEAD and `origin/main` is exactly the tagged commit. So the tag is on main,
  HEAD descends from it, and HEAD holds no main commit after it.
- HEAD is not already on main past the tag. Deploy that the normal way, with the variable unset.
- `scripts/d1-apply-migrations.sh` exists in the checkout.

Every refusal deploys nothing. `scripts/api-manual-deploy.test.mjs` covers each case. The Postgres
version of the script on the flip carries the same exception, so the two stay alike.

## Open questions this runbook depends on

1. **The pre-flip PR.** The exception is built on the flip branch, which main's D1 script does not
   have yet. The same guard must land on main's D1 script before `d1-final` is tagged.
2. **The demo rehearsal.** Not run. AECI-2643 records it before AECI-2645.
3. **A fix that needs a D1 migration.** The cutover loads the D1 export into the Postgres baseline.
   A new D1 column would have no Postgres column to load into. This runbook says to avoid one.
   Whether to forbid it outright is Chris's call.
4. **The SSR Worker's secrets and vars.** A hand deploy from `apps/web` keeps the Worker's existing
   secrets. Whether any var changed on main since `d1-final` that the D1 build needs is to be
   checked in the demo rehearsal.
