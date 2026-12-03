# Account requests

A person emails support about their own account. This file covers the request that needs an
operator: deleting the account of a person we banned. Everyone else deletes their own account from
`/account`.

The promise is the Privacy Policy's "Deletion" section: "To request deletion of your personal data
… contact us … We will delete or anonymize the data we hold about you". The Terms of Service point a
suspended person to it. Chris ruled on 2026-12-03 (AECI-2356) that an operator erases a banned
person's account when they ask, and that a banned person does not delete their own. The behaviour is
`docs/ADMIN_PANEL_SPEC.md` §5.8 and `docs/AUTH_AND_RLS.md` §8.

## A banned person asks us to delete their account

1. **Find the account.** Open `/admin/users` and search for the sender's full email address. The
   search matches the whole address only.
2. **Confirm the request came from the address on the account.** Open the account. The address
   under the name must equal the sender's address. Then open the message details in Outlook and read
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
7. **Erase.** Open the account on `/admin/users/:id`. In **Moderation**, choose **Erase this
   account**. In **The person's request**, enter the date they asked and the date they confirmed, or
   the ticket id. Leave out their address and name: the note is kept in the audit record, and the
   form refuses an `@`. Choose **Erase permanently**.
8. **Check the outcome.** The page says "Account erased". If it also says the sign-in record could
   not be deleted, follow `alerts.md` "Erasure left an `auth.users` row behind" for the id in the
   page's URL.
9. **Close the ticket.** The person gets the account-deleted confirmation email on production. Note
   the erasure date on the ticket.

**Reply before erasing.** Fill in the bracket, then send.

> Subject: Deleting your AEC Integrations account
>
> We can delete your account. Before we do, here is what deleting it keeps:
>
> - Reviews you published stay online. They never showed your name or profile, and they will no
>   longer be linked to your account. The text stays as written, so anything in it that identifies
>   you will remain visible.
> - We keep the record of what you submitted or changed, any agreement you accepted for a company,
>   the record that you accepted our Terms of Service, and what the law requires us to keep, such as
>   a record tied to a legal request. Our Privacy Policy, under Retention, says for how long.
> - [Only if they sent messages to another company:] Messages you sent to another company stay with
>   that conversation, with your name removed, until 2 years after its last message.
>
> Reply "yes, delete it" and we will delete your account. This cannot be undone.
>
> AEC Integrations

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
  The data that matches the address cannot be found, so nothing was erased. Tell Chris. Do not
  erase it by hand.
- `503`: the sign-in service could not be read, so the account's address is unknown. Try again
  later. Erasing without the address would leave rows that match it.

## Testing

Never erase a real person's account to test this. Use a seeded local account under
`pnpm dev:agent`, or a staging account you created for the test. The sign-in service is shared, so
a staging test must still use an account that is not a person's.
