# ADR 0061: Seat grants read the account's logins from Supabase

- Status: **Accepted.** Built.
- Date: 2026-12-07
- Issue: AECI-2405
- Rulings: Chris, 2026-12-07 (trust personal Microsoft accounts for now; remedy by operator runbook, not automatic removal; readers not built until ruled)
- Relates to: `docs/AUTH_AND_RLS.md` §3.1c, §3.2, §3.3; `docs/runbooks/account-requests.md`; `docs/environments.md` (Entra step 3)

## Context

A vendor seat is the most valuable thing an account can hold. It edits a vendor's catalog records and its billing. Until now a seat went to whichever Supabase account the session named, once its email matched the invite or claim.

Supabase links logins to one account by email. An attacker can sign up with a victim's address and add a Microsoft work or school login before the victim confirms. When the victim later confirms by a one-time link, Supabase keeps the planted login. A seat granted to that account is then reachable by the attacker. This is a pre-account takeover.

After an account is confirmed, Supabase links a new login only when the provider says the email is verified. That rests on three Supabase settings:

| Setting | Value |
|---|---|
| Confirm email | on |
| Manual linking | off |
| Secure email change | on |

A Microsoft work or school login carries `xms_edov` on our app (`docs/environments.md`, Entra step 3). So a planted login that matters was added before confirmation.

## Decision

1. **Every seat grant reads the account first.** The invite accept, the claim approve, the admin provision and the unban of a seat holder call `assertGrantableAccount` in `apps/api/src/lib/authz.ts`. It reads the account with one GoTrue admin `GET` (`fetchAuthUserLogins`).
2. **The rule.** An unconfirmed account is refused. A non-email login is refused when it was created more than 10 seconds before the account was confirmed, when its email is missing or differs from the account's, or when it is a Microsoft work or school login whose `xms_edov` is not true. A personal Microsoft account is exempt from the last test only. The rule never reads an `email_verified` field, because a provider can report it wrongly.
3. **The type enforces the check.** The seat builders take a branded `GrantableAccount`, which only `assertGrantableAccount` can mint. A source-scan spec fails if the brand is forged outside `authz.ts`.
4. **Fail closed.** A failed read answers `503 DEPENDENCY_FAILURE` and writes nothing. A refusal answers `403 ACCOUNT_LOGIN_UNVERIFIED`, writes one `vendor_seat.grant_refused` audit row with no email address, and emails the operator on production, at most once per account per day.
5. **Admins are checked by hand.** Admin is granted by operator SQL, so there is no route to hook. `pnpm --filter @aeci/api ops:check-account-logins` prints the verdict for one account, or for every seat holder with `--all-seats`. It is read-only.
6. **The remedy is manual.** The GoTrue admin API cannot remove one login from an account. Deleting the whole account would delete the owner's own sign-in and erase their data. The operator removes the planted login in the Supabase SQL editor, scoped to one account, by `docs/runbooks/account-requests.md`.

## Consequences

- A seat grant now depends on Supabase being reachable. A Supabase outage blocks seat grants. It does not block anything else.
- Each grant costs one GoTrue read. Grants are rare, so the cost is small.
- Two risks stay open:
  - **A planted password.** An attacker signs up with the victim's address and a password. If the victim confirms from the unsolicited email, the password survives. A password leaves no login row, so this check cannot see it. It needs a Supabase-side change.
  - **A personal Microsoft account.** It carries no `xms_edov`, so Supabase treats its email as verified and can link it at any time, including after a grant. Chris ruled to trust it for now.
- Reader accounts are not checked. Chris has not ruled on them.
- If any of the three Supabase settings changes, this rule no longer covers the work or school case. Re-read this ADR before changing them.
