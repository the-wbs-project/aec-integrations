# Review withdrawal

A reviewer can ask us to take down their own review. They email `support@aecintegrations.com` from
the address on their account and name the review. An operator records the request in the admin
panel. The promise is in the Review Guidelines, "Withdrawing your review". The ruling is 83 in
`docs/LEGAL_COUNSEL_RECORD.md`. The behaviour is `docs/ADMIN_PANEL_SPEC.md` §5.21 (AECI-2339).

## A reviewer asks to withdraw a review

1. Confirm the email came from the address on the reviewer's account. Open the review on
   `/admin/reviews`. The reviewer's email shows on the review card. Compare it with the sender.
2. If the addresses differ, do not withdraw. Reply and ask them to write from the account address.
3. If the reviewer deleted their account, the review has no address on file. You cannot verify the
   request. Decline, and tell them why.
4. Find the review on `/admin/reviews`. A published review is on the Approved tab. A review still in
   moderation is on the Pending tab.
5. Open the review and press "Withdraw at the reviewer's request". A dialog opens.
6. In the note, enter the support ticket or email reference. The note is for us. The reviewer is
   never shown it.
7. Press "Withdraw permanently". A withdrawal is final.
8. Check the review now sits on the Withdrawn tab.

## What happens, so you can answer the reviewer

- A published review leaves the product page at once. The product's ratings and review count are
  recomputed without it. Its updates and any vendor response come down with it and are kept. An
  update or reply still waiting for moderation is declined in the same step, and the vendor that
  wrote a waiting reply is told.
- The reviewer gets a confirmation email with no reason. `/account` shows "Withdrawn" and the date.
- Every vendor that has claimed the product, replied or not, sees a notice in its portal feed. A
  review withdrawn while still pending was never shown to a vendor, so none is told.
- A withdrawn review is still the reviewer's one review of that product. They cannot post a new one.
  Do not move it back. No route does.

## If the withdrawal fails

- `409 REVIEW_ALREADY_MODERATED` means another operator moved the review first, or an update or reply
  on it was decided or submitted while you worked. Nothing was saved. Reload the queue and try again.
- `422 INVALID_STATE_TRANSITION` means the review is rejected, removed or already withdrawn. Nothing
  to do.
- If the confirmation email did not send, the withdrawal still stands. Tell the reviewer by reply.
