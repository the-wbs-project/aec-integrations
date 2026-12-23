# D1 break-glass deploy

> **Draft. Do not run.** This runbook waits for the go or no-go ruling (AECI-2600). It is proven by a
> rehearsal on demo before the demo cutover (AECI-2643, AECI-2645). **Delete this file in AECI-2649**,
> when the D1 databases are deleted. It has no use after that.
>
> **It does not work as the script stands at `a182489a2`.** `scripts/api-manual-deploy.sh` refuses
> any commit that is not merged into `origin/main`. A fix branched from the last D1 tag never is.
> AECI-2643 must change that guard first. See "The guard that blocks this today".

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

## Before the flip merges: tag the last D1 commit

**Chris.** Run this right before the flip's batch PR is squash-merged, so the tag is the last D1
commit on main. The tag name `d1-final` is proposed here, to be confirmed by AECI-2643.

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

**Chris.** The script applies the tier's pending D1 migrations, refuses to deploy while any is still
pending, then deploys with `COMMIT_SHA` set to the fix commit. Wrangler uses your OAuth login,
because the environment's `CLOUDFLARE_API_TOKEN` reaches only the old account.

The command assumes AECI-2643's guard change. Its exact form is to be confirmed there.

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

## The guard that blocks this today

`scripts/api-manual-deploy.sh` has three guards. The first refuses a dirty tree, then refuses unless
`git merge-base --is-ancestor HEAD origin/main` passes. After the flip merges, a commit on
`break-glass/d1-fix` descends from `d1-final` but not from main's newer commits. So it is never an
ancestor of `origin/main`, and the script exits 1 with nothing deployed.

AECI-2643 must add a narrow exception. One shape: when `AECI_BREAK_GLASS_TAG` is set, accept HEAD if
the tag exists on `origin`, the tag is an ancestor of `origin/main`, and HEAD descends from the tag.
Every other guard stays. The script's tests in `scripts/api-manual-deploy.test.mjs` cover the new
path.

## Open questions this runbook depends on

1. **The guard change.** Its form, and the variable or flag name, are AECI-2643's to decide.
2. **The tag name.** `d1-final` is proposed. AECI-2643 confirms it.
3. **A fix that needs a D1 migration.** The cutover loads the D1 export into the Postgres baseline.
   A new D1 column would have no Postgres column to load into. This runbook says to avoid one.
   Whether to forbid it outright is Chris's call.
4. **The SSR Worker's secrets and vars.** A hand deploy from `apps/web` keeps the Worker's existing
   secrets. Whether any var changed on main since `d1-final` that the D1 build needs is to be
   checked in the demo rehearsal.
