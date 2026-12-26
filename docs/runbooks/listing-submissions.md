# Listing submissions runbook

Internal. How we handle a request to add a product, decide whether to list it, check a claim
that the usual signals cannot settle, and reply. Written for Chris (owner) and Bill (backup).

The public side of this policy is the help-center page `/docs/trust/listing-submissions`
(`apps/web/src/content/docs/trust/listing-submissions.md`). The two must agree. A change to the
four listing conditions, the reply time or the proof methods changes both in the same PR.

Corrections and removals are not covered here. They follow the Listing Accuracy Policy
(`/legal/listing-accuracy`).

**Status: written 2026-10-15 under AECI-588 (E2.6 of AECI-1332).** The rulings are Chris's,
2026-10-15. Chris approved condition 4 and the wider condition 2 on 2026-12-26.

---

## 1. Owner and SLA

- **Owner:** Chris owns inbound submissions.
- **Backup:** Bill covers when Chris is away.
- **Acknowledge within 2 business days.** This is the published number on the help-center page.
- **Decide within 10 business days.** This is internal. It is not published.

The clock starts when the email arrives or the in-app request is submitted.

## 2. Where submissions are tracked

Linear is the only tracker we write to. The Airtable Outreach table is no longer used for
submissions.

| Arrives as | Record | What the operator does |
|---|---|---|
| The listing request page (`/vendor-program/list-your-product`, AECI-1474) or the claim dialog's "Not listed? Ask us to add it" path. Both are the same form | A `listing_requests` row, its `listing_request.created` audit row, and the `listing-request-alert` email to support (`VENDOR_PROGRAM_PAGE_SPEC.md` §15.4) | Work it from the `listing-request-alert` email. It carries every field the form collects, and the inbox agent files it in Linear. There is no admin screen for it since AECI-1705. The claimant already has an automatic `claim-received` receipt. |
| A cold email | Nothing until you file it | File a Linear issue (below). |

**As built, AECI-1435 (2026-10-21): a request in the queue is from a confirmed address.** An
anonymous typed-in listing, and an anonymous claim, wait until the typed address clicks the emailed
confirm link (ADR 0043). Nothing reaches `/admin/claims` or the support inbox before that. So the
email on a listing request alert, or on a claim in the queue, has received our mail.
It still says nothing about whether the person works at the company: the domain and LinkedIn checks
are unchanged. A request that was never confirmed is not in any queue, and its pending row is
deleted after 7 days.

**A cold email becomes a Linear issue.**

- Team: AECi. No project.
- Title: `REQUEST - {{company}}: listing submission`.
- Assignee: Chris.
- Body: the email quoted in full, and the sender's address on its own line.

The `REQUEST - ` title prefix is new with this runbook. It is recorded in
`docs/linear-issue-conventions.md` §3.

The app files no Linear issue for an in-app listing request. Since AECI-1705 (2026-11-12) the
`listing-request-alert` email is its record, and the AI agent on the support inbox files it in
Linear. Nothing in the app creates the listing. You add it upstream in the review app, promote it,
then reply to the alert, whose reply-to is the submitter, so they can claim it (§15.5).

If we do not add it, the app sends nothing. The `claim-received` receipt promises an explanation,
so reply to the submitter yourself.

## 3. The listing decision

List the product when all four conditions hold. They are the public page's conditions, word for
word in substance.

A request from the listing form is a request to be listed, not a claim (AECI-1705). It starts no
claim, and the submitter claims the listing only after we add it. Still check that the submitter
works for the company: the help-center page says the form "asks who you are, because we check that
you work for the company". The check does not apply to a cold email.

1. A live public website with a page about the product.
2. A real legal entity or sole proprietor stands behind it, and a public government register can
   confirm who that is.
3. At least one capability for architecture, engineering or construction work that we can describe
   from public material.
4. It is software that architecture, engineering and construction professionals use in their work.
   That means architects, engineers, contractors, trades, drafters and owners' project teams. A paid
   plan for professionals is evidence of this, not proof. A calculator, or a set of calculators,
   meets this condition only if its public pages show that it is made mainly for these
   professionals. It does not meet it if those pages address consumers, homeowners or hobbyists as
   much as professionals, or do not show who it is mainly for. Being free or funded by ads is not a
   reason to decline by itself.

Company age, revenue, beta status and company size do not matter. Having no integrations is not a
reason to decline a product. We do not list a pre-launch waitlist, a product with no public
description, or a product we cannot place in the taxonomy.

**Checks for condition 2, in this order.**

1. **WHOIS for the domain.** A `.com.au` record publishes the registrant and an ABN (Australian
   Business Number). A `.com` record is usually redacted.
2. **A public government register.** It can be a company, business name or tax register.

   | Country | Register |
   |---|---|
   | Australia | ABN Lookup, `abr.business.gov.au` |
   | United Kingdom | Companies House |
   | United States | The Secretary of State's business search for the state of incorporation. For a sole proprietor, the state or county business name (DBA) search. |
   | India | MCA for companies and LLPs. GST portal for any registered business. |

3. **Cross-checks.** The governing-law clause in the site's own terms. The sender's name against
   the registrant. The registration date against the dates the site and the sender claim.

Record what each check found on the Linear issue. An in-app request that needs these checks gets
a Linear issue too, under the same title, so the findings have one home.

A company, partnership or sole proprietor can meet this condition. The register can be a company,
business name or tax register, if it is run by a government and the public can search it. The record
must be active and show the name the vendor gave us. Something must also tie that name to the
product: the website, the trade name on the record, or the domain registration. A tax number the
public cannot look up, such as a US EIN, does not count. If a register blocks us, record "could not
check", not "not found". If no register shows the business, hold the listing and say what would
change the answer. Not finding a record does not prove that none exists, so it is not a reason to
decline. Make it the first question to the vendor: ask for the registered name and the register that
shows it. Hold the listing until a public government register confirms it. Do not ask for identity
documents, a PAN or an Aadhaar number. Record the register, the name, the status and the date
checked. Do not copy a sole proprietor's GSTIN into Linear, because it contains their PAN.

**Checks for condition 4.** Read the product's own site: who it says it is for, what its plans offer
and which jobs its examples show.

- A paid plan for professionals is evidence, not proof. Weigh it against the rest of the site.
- Being free or funded by ads is not a reason to decline by itself.
- For a calculator, or a set of calculators, the test is whether its public pages show that it is
  made mainly for professionals. Read the home page, the page that says who it is for, and what
  each tool is for.
- Naming contractors beside homeowners is not enough. If the pages address both equally, or do not
  show who it is mainly for, it does not meet the condition.
- For any other product, the test is whether professionals use it in their work. Serving homeowners
  too is not a reason to decline.
- A tool for one trade or a sole contractor can meet the condition. Company size does not matter.

Record what the site says on the Linear issue, with the page it came from.

Condition 4 decides requests that we answer after it is published, not products already listed. It is
not a reason to remove a product that is already listed. Removals follow the Listing Accuracy Policy.

**The research rule.** Any statement we send back to a vendor about their own property comes from
a decoded or primary source. Never from a page summary, a search snippet or an AI digest.

**Cloudflare email obfuscation.** A site behind Cloudflare renders every email address as
`[email protected]`. The real value is hex-encoded in the element's `data-cfemail` attribute. The
first byte is the XOR key. Decode it before you quote an address back to anyone:

```python
def dec(h):
    k = int(h[:2], 16)
    return ''.join(chr(int(h[i:i+2], 16) ^ k) for i in range(2, len(h), 2))
```

**A decline names the condition.** Say which condition was not met and what would change the
answer. Use template 2 in §5. It has ready wording for condition 4. Never give "no integrations" as
the reason.

## 4. Identity proof for a claim

**The default is the built check.** The claim queue at `/admin/claims` shows the signals:
the work-email domain match, the claimant's own LinkedIn profile, the company's existing seats and
any competing claims (`STAGE_2_VENDOR_PORTAL_SPEC.md` §5 signal list and §5.0a). The vendor terms
describe this check in their "We check each claim" paragraph
(`apps/web/src/content/legal/vendor-terms.md`).

**Escalate to proof of domain control when any of these holds:**

- The claimant uses a free mailbox (Gmail, Outlook.com and the like).
- WHOIS is redacted.
- The WHOIS registrant does not match the claimant or the company.

**Two methods.** The claimant picks one. They count the same.

| Method | What the claimant does | How we check |
|---|---|---|
| DNS record | Adds a TXT record `aeci-verification={{token}}` on the apex domain | `dig +short TXT {{domain}}` shows the record |
| File on the website | Serves `https://{{domain}}/.well-known/aeci-verification.txt` containing the token | Open the URL. The body is the token. |

**The token.**

- 32 hex characters, generated with `openssl rand -hex 16`.
- Single use. One token per claim.
- Recorded on the claim's Linear issue. The claim pipeline files one for every claim.
- Valid for 14 days from the email. After 14 days, decline the claim with template 3's lapse line.
  The claimant can submit a new claim, which gets a new token.

**Not accepted.** A reply from an address at the domain is not proof. Many company domains have
no MX record (no inbound mail), so the method often cannot be used. A message echoed back through the site's contact form is not proof
either. It shows that someone can submit a form, not that they control the domain.

**Wording.** Never call this "verification" or "verified" to a vendor. That word belongs to
dual-vendor integration attestation (`STAGE_2_ATTESTATIONS_SPEC.md`,
`/docs/trust/agreement-states`). Say "we checked your claim" or "proof of domain control". The
record name `aeci-verification` is a technical label the claimant types. Do not repeat it in prose.

**The token check is manual today.** No product surface issues or checks a token. The operator
runs `openssl` and `dig` by hand and approves the claim in `/admin/claims` once the token shows.

## 5. Reply templates

**Placeholders.** `{{company}}`, `{{product}}`, `{{listing_url}}`, `{{domain}}`, `{{token}}`,
`{{date}}`, `{{condition}}` and `{{what_would_change}}` are filled in before sending. These are
email bodies, not shell commands.

Every template carries the independence line unchanged:

> We compile listings from public information, we correct our own errors free, and nothing about
> ranking or placement is for sale.

### Template 1: listed, not yet claimed

```text
Hi {{name}},

Thanks for getting in touch about {{product}}. It is listed on AEC Integrations here:
{{listing_url}}

You can claim it from that page with "Claim Vendor". Claiming is free. Once we have checked
your claim, your team can edit the listing, reply to reviews and confirm integration data.

Managed is the paid plan for maintaining the listing yourself. The plans are compared here:
https://www.aecintegrations.com/docs/vendors/plans

We compile listings from public information, we correct our own errors free, and nothing about
ranking or placement is for sale.

Chris
AEC Integrations
```

### Template 2: not listed

```text
Hi {{name}},

Thanks for suggesting {{product}}. We have not listed it yet.

To be listed, a product must have a live public website with a product page, a legal entity or sole
proprietor that a public government register can confirm, and at least one capability for
architecture, engineering or construction work that we can describe from public material. It must
also be software that architecture, engineering and construction professionals use in their work.

{{product}} does not meet this one yet: {{condition}}.

What would change the answer: {{what_would_change}}. When that is in place, reply to this email
and we will look again.

We compile listings from public information, we correct our own errors free, and nothing about
ranking or placement is for sale.

Chris
AEC Integrations
```

**Condition 4 wording.** Use these two values for a calculator, or a set of calculators. For any
other product, say that its public material does not show professionals using it in their work:

- `{{condition}}`: "a calculator must show on its public pages that it is made mainly for
  architecture, engineering and construction professionals, and from your public pages we do not
  read it that way"
- `{{what_would_change}}`: "public pages that show it is made mainly for these professionals, such
  as who it is for and how they use it in their work"

### Template 3: claim needs proof of domain control

```text
Hi {{name}},

Thanks for your claim on {{company}}. Our usual checks were not enough to approve it, so we need
proof of control of {{domain}}. Either of these works. Pick the one that is easier for you.

1. Add a DNS TXT record on {{domain}} with this value:
   aeci-verification={{token}}

2. Publish a plain text file at
   https://{{domain}}/.well-known/aeci-verification.txt
   containing only this line:
   {{token}}

The code is for this claim only. Please put it in place by {{date}}, which is 14 days from today,
and reply to this email when it is live. We will check it and then decide your claim.

We compile listings from public information, we correct our own errors free, and nothing about
ranking or placement is for sale.

Chris
AEC Integrations
```

**Lapse line.** After 14 days with no proof, decline the claim with this text: "We could not
complete the check on your claim within 14 days, so we have closed it. You are welcome to submit a
new claim at any time, and we will send a new code."

Template 1 links the vendor-guide Plans page. The help-center page cannot link it (the General
guide never links into the vendor guide, `STAGE_2_PRODUCT_DOCS_SPEC.md` §3), but an email can.

## 6. Taxonomy reset

We create the taxonomy terms. A vendor with a seat places its own products under existing terms in
the portal. A suggestion that arrives with a submission is advice. We read it and place the product
ourselves.

An admin may reset a vendor's placement where no evidence supports it. Ask the vendor for evidence
first. Reset only when none is given.

**Reset with the lock (2026-10-23, AECI-1382).** Make the reset through "Correct a field" on
`/admin/vendors/:id` (`ADMIN_PANEL_SPEC.md` §5.7). Pick the product and the facet, tick the terms
it should keep, and give the reason the vendor reads. Untick every term to remove them all. The
correction is locked (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11d.5), so the vendor cannot undo it from
the portal. The vendor is told in Messages, and the audit row records the terms before and after.
Lift the lock if the vendor later sends evidence. Lifting keeps our terms, and the vendor can then
change them.

## 6a. Remove a logo on objection

*(Added 2026-11-05, AECI-1618.)* An unclaimed listing keeps a small sourced logo on its own page, with "Unclaimed · not affiliated with or endorsed by this vendor" beside it (ADR 0051). If the owner of that logo objects, we take it off at once. We do not wait for a form or a second request.

1. Open `/admin/vendors/:id`, or the product, and choose **Remove on objection** in the logo editor (`ADMIN_PANEL_SPEC.md` §5.7). Give a reason. It is written for the vendor if one holds the listing.
2. The action clears `logo_url` and the retained AECi logo (`sourced_logo_url`), sets `logo_source` to `admin`, and deletes the stored object when nothing else references it. The audit row has `metadata.objection = true`.
3. `object_removed: false` in the response means another record still references the stored object, or the delete failed. The listing is clear either way. If it failed, check that no other record uses the hash, then ask Chris before deleting by hand.
4. Promote cannot put the logo back, because `logo_source = 'admin'` stops it.
5. The page shows the initial tile once the purge lands. Category, audience, phase and trade pages repaint in the same purge, because they carry each listed product's tag (ADR 0051).
6. Reply to the objector by email and keep the thread with the submission record.

A logo that is the vendor's own upload goes without an objection once its claim has ended. The daily job removes it within 14 days, and an operator can hold the job for at most 13 days (`ADMIN_PANEL_SPEC.md` §5.7).

## 6b. A veto of a Sync Service integration that arrives by email

*(Added 2026-11-24, AECI-2042.)* A vendor of a product at one end of a Sync Service integration has a veto (`STAGE_2_VENDOR_PORTAL_SPEC.md` §11e.2). A vendor with a seat files it in the portal, and it takes effect at once. A vendor with no seat emails support@aecintegrations.com instead. There is no admin route that files a veto for a vendor, so the operator removes the integration with the admin retire.

1. Check the sender speaks for the endpoint product's company, as for a claim (§4 above). A veto is not judged on its merits, so do not ask why. Only check who is asking.
2. Check the integration is delivered by a Sync Service: its connector's row reads "Type: Sync Service" on the connector vendor's page, `/admin/vendors/:id`, Products tab. If it is not, the veto does not apply. Answer with the correction route in the Listing Accuracy Policy.
3. Point the vendor at claiming its listing. With a seat it can veto, and later withdraw, by itself.
4. **A vendor-held pair** (claimed, or added by the Sync Service): open the Sync Service vendor's **Integrations** tab on `/admin/vendors/:id` and choose **Retire** on the pair. Reason, shown to the Sync Service: "A vendor of {product} does not authorise this integration on its product." Internal note: the sender, the email date and the submission record. Choose **Retire integration**. The pair leaves the site at once, and only an admin can restore it. The owner and the vendors at both ends are told, and any open report on the pair closes as withdrawn.
5. **A pair AECi holds** (seeded by promote and not claimed): the admin retire refuses it with `409 INTEGRATION_NOT_VENDOR_HELD`. Reject the pair in the review app and push the retraction (`docs/runbooks/catalog.md`, "Retracting a product or vendor by hand" and the retraction consumer). Record the request on the submission.
6. Reply to the sender by email. Say the integration is off the site. Say that once the company has a seat, it can file its own removal, and that only a removal filed by its seat can be withdrawn by the company itself.

An admin retire is not a veto. The Sync Service's restore refuses it with `403 INTEGRATION_RETIRED_BY_AECI`, and its portal shows no Restore. Its re-add is refused with `409 INTEGRATION_ALREADY_ON_RECORD`, because the retired pair is still on record. That refusal tells the Sync Service to restore the pair, which it cannot do (AECI-2268). If it writes in, explain that AEC Integrations retired it on an endpoint vendor's request. Both refusals were checked on staging on 2026-11-28 (AECI-2185). If the vendor later gets a seat and files a veto in the portal, restore the admin retire only after the veto is in force.

*(Amended 2026-11-26, AECI-2192, ruling 66.)* Since ruling 66 a removal names one reason from a fixed list. Ask an emailing vendor which one applies: "We do not support this integration", "We have not authorised it for our product" or "We no longer work with this company". A vendor that says the integration does not exist is making a "Not offered" report, not a removal. Put it in the retire's internal note with the email's date and time. Still do not judge it.

### 6c. An objection to a removal that arrives by email

*(Added 2026-11-26, AECI-2192, ruling 66.)* A Sync Service with a seat objects in the portal, and the objection lands on `/admin/contests` with the alert email. A Sync Service with no seat cannot read the portal notice, so it usually learns of a removal from a customer. It writes to support@aecintegrations.com.

**Who owns it and by when.** The AECi operator, today Chris, owns the objection queue. Answer every objection, accepted or declined, within five business days of receiving it. The Listing Accuracy Policy promises that. Business days are Monday to Friday, US federal holidays excluded, as the policy defines them. The trigger is the `[AECi] Objection to a removal` alert email for a portal objection, or the email itself for one sent by email. `/admin/contests` shows a portal objection's received date and its answer-by date, and marks it "Answer overdue" once that date has passed. An objection by email has no row on the queue, so note its received date and count its five days by hand.

1. Check the sender speaks for the Sync Service's company, as for a claim (§4 above).
2. Find the removal on `/admin/contests`, Sync Service integrations, Removals in force. If it has ended, reply that the integration is back.
3. Ask which of the three grounds the sender claims, if the email does not say. Any other complaint, such as "the listing is useful" or "the vendor should support us", is not a ground. Reply that we look only at the three, and stop.
4. Test the ground as `ADMIN_PANEL_SPEC.md` §5.12 "Who owns the objection queue" says. For "plainly false", the sender gives a link to the removing vendor's own public page.
5. **The ground holds:** use **End this removal** on the removal, with that ground as the end reason and a note saying what showed it. Both vendors with a seat are told in the portal. Email the sender the same note.
6. **It does not hold:** leave the removal. Email the sender why, in one or two sentences.
7. Point the sender at claiming its listing, so the next notice reaches it at once.
8. Record the email, the ground and the outcome on the submission.

## 7. History

The first inbound submission was NestFiles, on 2026-08-12. It was handled ad hoc, with no written
rule for what we list or how we check who is asking. This policy was written on 2026-10-15 under
AECI-588, which is E2.6 of the Agreements epic AECI-1332 (`docs/VENDOR_SIGNUP_PROCESS.md` §5).

Condition 4 was added on 2026-12-26. The declines for GoBuildCalc (AECI-2576) and Concrete cals
(AECI-2688) rested on a scope test that was not published, and neither named a condition.
