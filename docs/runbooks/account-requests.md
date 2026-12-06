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
> - If you want a review taken down, ask us to withdraw it before we delete your account. After
>   that, we may not be able to confirm it is yours.
> - We keep the record of what you submitted or changed, any agreement you accepted for a company,
>   the record that you accepted our Terms of Service, and what the law requires us to keep, such as
>   a record tied to a legal request. Our record of the emails we sent you keeps your address, in a
>   scrambled form, for up to 400 days. Our analytics provider also keeps copies of our records of
>   what you did. Our Privacy Policy, under Retention, says for how long.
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
2. **Do steps 4 to 6 above**: banned, legal hold, and the reply saying what is kept.
3. **Erase with the address.** Choose **Erase this account** and **Erase permanently** as in step 7.
   The page refuses and shows a field, **The address they signed in with**. Enter the sender's
   address and choose **Erase permanently** again.
4. **The address is checked against the account's own records.** It is used only if the account
   recorded it at a sign-in. A sign-in records the address with its Terms of Service acceptance,
   once a Terms version is in force (AECI-1637). If the page says
   it is not one this account signed in with, nothing was erased. Decline the request, tell the
   person we cannot match their address to the account, and tell Chris.
5. **The audit record says the address came from you.** It records `address_source: 'operator'`,
   not the address. Then do steps 8 and 9 above.

An account that never signed in while a Terms version was in force has no recorded address, so
step 4 always refuses it. Tell Chris. Do not erase it by hand: a hand erasure skips the audit record and the
sign-in fence.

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

## Testing

Never erase a real person's account to test this. Use a seeded local account under
`pnpm dev:agent`, or a staging account you created for the test. The sign-in service is shared, so
a staging test must still use an account that is not a person's.
