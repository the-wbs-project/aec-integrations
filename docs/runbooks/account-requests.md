# Account requests

A person emails support about their own account. This file covers the request that needs an
operator: deleting the account of a person we banned. Everyone else deletes their own account from
`/account`. It also covers what an operator removes by hand after any deletion: the person's details
in Linear and in the support mailbox, and their person in PostHog.

It also covers a seat we refused because the account has a sign-in we could not confirm
(AECI-2405). The rule is `docs/AUTH_AND_RLS.md` §3.2.

The promise is the Privacy Policy's "Deletion" section: "To request deletion of your personal data
… contact us … We will delete or anonymize the data we hold about you". The Terms of Service point a
suspended person to it. Chris ruled on 2026-12-03 (AECI-2356) that an operator erases a banned
person's account when they ask, and that a banned person does not delete their own. The behaviour is
`docs/ADMIN_PANEL_SPEC.md` §5.8 and `docs/AUTH_AND_RLS.md` §8.

## A banned person asks us to delete their account

1. **Find the account.** Open `/admin/users` and search for the sender's full email address. The
   search matches the whole address only.
2. **Confirm the request came from the address on the account.** Open the account. The address
   under the name must equal the sender's address. If the page shows **No account** there instead,
   the account has no sign-in record: follow "The account has no sign-in record" below. Then open the message details in Outlook and read
   the `Authentication-Results` header. It must show `dkim=pass` or `spf=pass` for the sender's
   domain. A forwarded message, or a reply-to that differs from the sender, does not count.
3. **If the address differs or the check fails, do not erase.** Reply and ask them to write from the
   address on the account. If they say they lost that mailbox, tell Chris. We have no other way to
   prove who they are.
4. **If the account is not banned, do not erase here.** The page will not offer it. Reply that they
   can delete it themselves from their account page, under Delete account.
5. **Check for a legal hold.** Open `/admin/legal` and read **Litigation holds**. Search Linear's
   Legal project for the person's name, their address, their reviews and their company. A hold does
   not stop the erasure (ruling 45: a person's deletion is never blocked or delayed). It means the
   record must be exported first:
   - If a hold, a subpoena or a claim names this person, their reviews or their company, run
     `legal.md` "Subpoena or legal process for a reviewer's identity" step 2a for this person today.
     Put the export in the matter's hold folder and comment on its Linear issue.
   - Then go on. Do not wait for the attorney.
6. **Tell them what is kept, and ask them to confirm.** They cannot see the deletion screen, which
   says this to everyone else. Send the reply below. Wait for their yes.
7. **Copy the account id.** Copy it from the account page's address: the part after
   `/admin/users/`. Keep it for step 10. After the erasure the account page is gone.
8. **Erase.** Open the account on `/admin/users/:id`. In **Moderation**, choose **Erase this
   account**. In **The person's request**, enter the date they asked and the date they confirmed, or
   the ticket id. Leave out their address and name: the note is kept in the audit record, and the
   form refuses an `@`. Choose **Erase permanently**.
9. **Check the outcome.** The page says "Account erased". If it also says the sign-in record could
   not be deleted, follow `alerts.md` "Erasure left an `auth.users` row behind" for the id in the
   page's URL.
10. **Delete the person in PostHog.** Follow "Step C: PostHog" below, with the id from step 7.
11. **Remove the copies in Linear and the support mailbox.** Follow "After an account deletion" below,
   with the address you checked in step 2.
12. **Close the ticket.** The person gets the account-deleted confirmation email on production. Note
   the erasure date on the ticket.

**Reply before erasing.** Fill in the bracket, then send.

> Subject: Deleting your AEC Integrations account
>
> We can delete your account. Before we do, here is what deleting it keeps:
>
> - Reviews you published stay online. They never showed your name or profile, and they will no
>   longer be linked to your account. The text stays as written, so anything in it that identifies
>   you will remain visible.
> - If you want a review taken down, ask us to withdraw it before we delete your account. After
>   that, we may not be able to confirm it is yours.
> - We keep the record of what you submitted or changed, any agreement you accepted for a company,
>   the record that you accepted our Terms of Service, and what the law requires us to keep, such as
>   a record tied to a legal request. Our record of the emails we sent you keeps your address, in a
>   scrambled form, for up to 400 days. Our analytics provider also keeps copies of our records of
>   what you did. Copies of what you sent us stay in our request tracker and support mailbox until
>   we remove them by hand. Our Privacy Policy, under Retention, says for how long.
> - [Only if they sent messages to another company:] Messages you sent to another company stay with
>   that conversation, with your name removed, until 2 years after its last message.
>
> Reply "yes, delete it" and we will delete your account. This cannot be undone.
>
> AEC Integrations

## The account has no sign-in record

The account page shows **No account** where the address should be, or the erase answers
`422 ERASURE_ADDRESS_UNKNOWN`. The sign-in record is gone, so the account has no address on file.
This happens on staging and demo once the person's production account was deleted, because one
sign-in service backs every environment. On production it happens only after someone deleted the
record by hand.

The erasure still needs the address, to delete what matches it: a billing email, a pending claim
confirmation and the free text of "How did you find us?". Chris ruled on 2026-12-04 that this case
follows a written procedure, not a separate code path. The erasure runs the same way, and you supply
the address.

1. **Check the sender as in step 2 above**, without the address comparison: the
   `Authentication-Results` header must pass for the sender's domain.
2. **Do steps 4 to 7 above**: banned, legal hold, the reply saying what is kept, and copying the
   account id.
3. **Erase with the address.** Choose **Erase this account** and **Erase permanently** as in step 8.
   The page refuses and shows a field, **The address they signed in with**. Enter the sender's
   address and choose **Erase permanently** again.
4. **The address is checked against the account's own records.** It is used only if the account
   recorded it at a sign-in. A sign-in records the address with its Terms of Service acceptance,
   once a Terms version is in force (AECI-1637). If the page says
   it is not one this account signed in with, nothing was erased. Decline the request, tell the
   person we cannot match their address to the account, and tell Chris.
5. **The audit record says the address came from you.** It records `address_source: 'operator'`,
   not the address. Then do steps 9 to 12 above.

An account that never signed in while a Terms version was in force has no recorded address, so
step 4 always refuses it. Tell Chris. Do not erase it by hand: a hand erasure skips the audit record and the
sign-in fence.

## Claim invitations and the email opt-out

An email deletion request covers claim invitations too (ruling 92, AECI-2428). We may hold
`claim_offers` rows for an address, and an `email_opt_outs` row if the person told us not to email
them again. Both are keyed by the address, with or without an account.

| The person | What deletes the offers | What deletes the opt-out |
|---|---|---|
| Holds an account | Account erasure, self-service or by an operator, deletes every offer for their email | Nothing. Account erasure keeps it, so we keep honoring "no" |
| Has no account | The panel's erase, below | The panel's erase, below |

Delete the opt-out only if the person asks for it. Tell them they may then be emailed again.

To erase for an address:

1. Open any company on `/admin/vendors/:id`, to the Claim offers section.
2. Press "Delete an address's invitation data". In the dialog, enter the address and confirm.
3. Copy the counts it shows onto the ticket. The audit row holds the counts and not the address.

The steps, with the reasons, are in `docs/runbooks/claim-offers.md` "Erase a person's invitation data".

## After an account deletion: Linear, the support mailbox and PostHog

The Privacy Policy's "Deletion" section says copies of what a person sent us stay in our request
tracker and support mailbox "until we remove them by hand". The erasure does not reach either
place. Chris ruled on 2026-12-06 (AECI-2396, ruling 88) that an operator removes them by hand. Nothing
does it automatically.

The erasure does not reach PostHog either. Chris ruled on 2026-12-06 (AECI-2384, ruling 89) that an
operator deletes the person in PostHog by hand. Step C below is how.

**When to do it.**

- After every operator erasure: steps 10 and 11 above. You have the address and the account id.
- Every Monday, for the accounts people deleted themselves. Run the query below. It lists last
  week's deletions, each with its account id (`entity_id`) and any address the account recorded
  when it accepted the Terms of Service. Do Step C for every row. Do Steps A and B for every row
  with an address. An account with no recorded address cannot be searched for in Linear or the
  mailbox. Leave those two steps until the person writes to us.
- When anyone asks us by email to delete their data, with or without an account: a mailing list
  signup, a feedback sender, a claimant or a listing requester. Use the address they wrote from,
  checked as in step 2 above.

The query reads production and changes nothing. Its output holds addresses and account ids, so do not
paste it into Linear or a ticket.

```bash
cd /tmp && CLOUDFLARE_ACCOUNT_ID=004dc1af737b22a8aa83b3550fa9b9d3 env -u CLOUDFLARE_API_TOKEN npx wrangler d1 execute aeci-app-production-us --remote --json --command "SELECT a.entity_id, a.created_at, t.email FROM audit_log a LEFT JOIN terms_acceptances t ON t.profile_id = a.entity_id WHERE a.action = 'account.deleted' AND a.created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-8 days')"
```

**Step A: Linear.** Only the claim form and the correction form create a Linear issue
(`linear-request-issue`, `apps/api/src/lib/linear.ts`). Its description holds these personal fields:

| Line | What it holds |
|---|---|
| `**Submitter:**` | The email address they typed on the form |
| `**Name:**` | Their name, on a claim |
| `**Title:**` | Their job title, or an older claim's role |
| `**LinkedIn:**` | Their LinkedIn profile link, on a claim |
| The text after the header lines | What they wrote in the claim or correction |

A `Source URL` link may be attached to the issue. Other Linear writes carry no outside person's
details: contest and owner issues name companies, and the resolution comment names the deciding
operator.

1. In Linear, search the AECi team for the full address.
2. For each issue whose `**Submitter:**` line is that address, edit the description. Replace the
   `**Submitter:**`, `**Name:**`, `**Title:**` and `**LinkedIn:**` lines and the text they wrote with
   one line: `Removed on request, YYYY-MM-DD.` Keep `**Type:**`, `**Target:**`, `**Admin:**` and the
   `Request:` line at the end. The request sync reads the issue, not its text.
3. Remove a `Source URL` attachment if it points at a page about the person.
4. Read the issue's comments. Edit any comment that quotes their address or name.
5. The search also finds issues an operator filed by hand, such as a listing request
   (`listing-submissions.md`). Edit any that quote their address or name the same way.

**Step B: the support mailbox.** These operator alerts carry a person's details. The other operator
alerts carry company names, counts or ids only.

| Alert | Whose details | What it holds |
|---|---|---|
| `claim-submitted-alert` | Claimant | Email, name, title, LinkedIn link |
| `claim-owner-fallback-alert` | Claimant | Email, name |
| `stale-claim-ticket-alert` | Claimant | Email |
| `listing-request-alert` | Listing requester | Email (also the reply-to), name, title, LinkedIn link, comments, the "how did you find us" detail |
| `landing-signup` | Mailing list subscriber | Email, approximate location, network, campaign tags, referring page |
| `landing-feedback` | Feedback sender | Email if given, what they wrote, approximate location, referring page |
| `review-submitted-alert` | Reviewer | Sign-in email, the review, role, firm |
| `review-update-submitted-alert` | Reviewer | Sign-in email, the update text |
| `product-request-alert` | Vendor seat | Sign-in email (also the reply-to), their note |
| `license-release-request-alert` | Vendor seat | Sign-in email (also the reply-to), their reason |

1. In Outlook, search the support mailbox for the full address.
2. Delete every alert in the table that names it. Delete any `COPY:` or blind copy of an email we
   sent them, from before `EMAIL_BCC` was turned off (AECI-1220).
3. Delete the same messages from Deleted Items.
4. Do not delete their own messages to us or our replies. They are the record of the request.
   AECI-2399 asks whether the Privacy Policy should name them.

**Step C: PostHog.** This only matters for a person who accepted analytics. PostHog knows a
signed-in, consenting person by their account id only, never their email, and their product
analytics events carry that id for up to 2 years.

The account id survives the erasure on its `account.deleted` audit record, as `entity_id`. That is
how the Monday query can list it for a self-deletion. For an operator erasure, use the id you copied
in step 7.

1. Open the PostHog project for the environment the account was erased in. Production is
   `aec-integrations` (354071). Staging and demo are `aec-integrations-dev` (525793). The Monday
   query reads production, so its rows are always production. Never use the production project for
   a staging or demo erasure. One sign-in service backs every environment, so the same id can
   belong to a production account that still exists, and deleting it there would delete that
   account's events.
2. Find the person by the account id.
3. If there is no such person, there is nothing to delete. Go on.
4. If there is one, delete the person with their events.
5. PostHog may remove the events in a delayed batch, not at once. You do not need to wait for it.

This step is for the events. The logs we send PostHog, which hold copies of our audit record, are
deleted after 14 days on their own. Deleting the person by API needs a personal key, and the Workers
hold no PostHog secret by design (ADR 0024). So it stays a hand step. AECI-2240 revisits it.

Note the date on the ticket, without the address or the account id. The Privacy Policy promises no
deadline for Steps A to C, and it does not promise that analytics events are removed. Do them the
same week.

## What happens, so you can answer them

- The profile and the personal data tied to it are deleted in one step, exactly as when a person
  deletes their own account. `admin-user-erasure.spec.ts` erases the same records both ways and
  checks the same rows are left.
- The ban goes with the account. Its workflow record closes as `erased`. The audit record of the
  ban stays, as every audit record does.
- On production their sign-in record is deleted too. On staging and demo it is kept, because one
  sign-in service backs every environment.
- The audit record `account.deleted` names you as the actor and keeps your note.
- **On production they can sign up again with the same address.** The sign-in record was deleted, so
  the new sign-in makes a new account. It starts fresh and unbanned. We do not block it. If they
  break the Terms again, ban the new account.
- **The old sign-in cannot bring the erased account back.** Sign-in refuses an id an operator erased,
  so an unexpired session or a sign-in record left behind cannot restore it without its ban. A
  claim approval or a seat provision for that id is refused too, with a message saying why. On
  staging and demo, which keep the shared sign-in record, that address cannot sign in again. The
  refusal lasts as long as the erasure's audit record, at least four years.
- If they held a seat on a vendor account, the erasure is a seat loss, as a revoke is. The vendor
  page needs nothing more.

## If the erasure fails

Nothing is erased when it fails. The page says so.

- `403`: the account is an admin's, or yours. An admin account is never erased here.
- `404`: the account is already gone. Another operator may have erased it.
- `409 VENDOR_SEATS_CHANGED`: another seat on the same vendor changed at the same moment, three
  times. Try again.
- `422`: the account is no longer banned. Someone reinstated it. Ask why before going further. If
  the person is active, they delete their own account.
- `422 ERASURE_ADDRESS_UNKNOWN`: the account has no sign-in record, or one with no email address.
  Nothing was erased. Follow "The account has no sign-in record" above.
- `503`: the sign-in service could not be read, so the account's address is unknown. Try again
  later. Erasing without the address would leave rows that match it.

## A seat was refused for a sign-in we could not confirm

A seat grant reads the account's sign-ins from Supabase first. It refuses the seat when the account
was never confirmed, or when a sign-in on it could have been planted by someone else before the
owner confirmed. The refusal answers `403 ACCOUNT_LOGIN_UNVERIFIED`. It happens on four paths: an
invite accept, a claim approve, an admin seat provision, and the unban of a seat holder. Nothing is
granted. The invite stays pending.

You learn of it in two ways. The support inbox gets the **seat-login-refused-alert** email, at most
once per account per day, on production only. The audit log on `/admin/audit` gains one
`vendor_seat.grant_refused` row. Its metadata holds `path`, `reason`, `target_user_id`,
`identity_ids` and `rules`. It holds no email address.

Check the account before you act. Chris can run the read-only check from the repo root:

```bash
pnpm --filter @aeci/api ops:check-account-logins USER_ID
```

Replace `USER_ID` with the alert's account id. It prints the verdict and each flagged sign-in's
identity id, provider and rules. It prints no email address and changes nothing. Exit code 0 means
clean, 1 means not clean.

### The reason is `unconfirmed_account`

The owner never confirmed the address. Ask them, at the address on the invite or claim, to sign in
with an emailed one-time link from that address. The link confirms the account. Then they retry.
If the retry is refused with `unproven_login`, follow the next section.

### The reason is `unproven_login`

A sign-in on the account was added before the owner confirmed it, or names a different address, or
is a Microsoft work or school sign-in whose domain Microsoft has not verified. Treat it as planted
until you know otherwise.

1. **Reply only at the address on the invite or claim.** Do not act on a request from any other
   address. Ask whether they added the flagged sign-in themselves. If they did and it is a Microsoft
   work account on an unverified domain, their tenant admin must verify the domain. Stop here.
2. **Ban the account first.** Open `/admin/users`, find the account and ban it if it is not already
   banned. The ban stops access tokens already issued, which last up to an hour. If there is no
   profile, the account is an admin, or the ban is refused because this is the vendor's last
   unbanned seat, stop and tell Chris. Do not remove the sign-in until the account can be secured.
3. **Remove the planted sign-in in Supabase.** Open the Supabase SQL editor for the shared project.
   Replace `USER_ID` with the account id and `IDENTITY_ID` with the flagged identity id from the
   audit row. Run each statement on its own and check it touched only that account.

   First read when the planted sign-in was added. Copy the `created_at` it returns and
   keep it: the second-factor delete below needs it, and it is gone once the row is.

   ```sql
   SELECT created_at FROM auth.identities WHERE user_id = 'USER_ID' AND id = 'IDENTITY_ID';
   ```

   It must return exactly one row. If it returns none, stop: the identity id or the account
   id is wrong. Then delete the sign-in:

   ```sql
   DELETE FROM auth.identities WHERE user_id = 'USER_ID' AND id = 'IDENTITY_ID';
   ```

   A planted session could have set a password without re-entering one. Clear it:

   ```sql
   UPDATE auth.users SET encrypted_password = NULL WHERE id = 'USER_ID';
   ```

   Replace `CREATED_AT` with the value you copied above. Delete any second factor added
   since:

   ```sql
   DELETE FROM auth.mfa_factors WHERE user_id = 'USER_ID' AND created_at >= 'CREATED_AT';
   ```

   End every session on the account:

   ```sql
   DELETE FROM auth.sessions WHERE user_id = 'USER_ID';
   ```

   ```sql
   DELETE FROM auth.refresh_tokens WHERE user_id = 'USER_ID';
   ```

4. **Wait an hour, then unban.** An access token lasts up to an hour. The unban of a seat holder
   runs the same check. It must now read clean. If it is refused again, run the check script and
   look for a second flagged sign-in.
5. **Read what the planted sign-in did.** On `/admin/audit`, filter by the account and read every
   row since the identity's `created_at`. Undo anything the owner did not do. Then check that the
   planted session did not change the account's address or phone:

   ```sql
   SELECT email, email_change, phone, phone_change FROM auth.users WHERE id = 'USER_ID';
   ```

   `email` must be the owner's address, the one on the invite or claim. `email_change`,
   `phone` and `phone_change` must be empty unless the owner set them. If `email` is not the
   owner's, stop and tell Chris: the account now belongs to another address, and the owner
   needs a new account. If only a pending change or a phone is set, clear them:

   ```sql
   UPDATE auth.users SET email_change = '', email_change_token_new = '', email_change_token_current = '', phone = NULL, phone_change = '', phone_change_token = '' WHERE id = 'USER_ID';
   ```

   Run that one only after the owner confirms they did not add a phone.
6. **Ask the owner to retry.** They accept the invite again, or you approve the claim or provision
   the seat again.
7. **Record it on a Linear issue.** Name the account id, the identity id and the path. Do not name
   the email address.

Never delete the whole account to fix this. It deletes the owner's own sign-in too, and the erasure
removes their data.

### The route answered 503 instead

The sign-in read failed, so nothing was decided and nothing was written. Supabase was down, or the
account id has no Supabase account. Try again later. If it persists, run the check script.

## Testing

Never erase a real person's account to test this. Use a seeded local account under
`pnpm dev:agent`, or a staging account you created for the test. The sign-in service is shared, so
a staging test must still use an account that is not a person's.
