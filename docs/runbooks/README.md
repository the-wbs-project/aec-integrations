# Runbooks

Every operator procedure for AECi, one file per kind of event. Open the file that matches what just
happened. Each file keeps its `##` headings stable, because alerts, code comments and other docs cite
them by name.

| File | Open it when |
|---|---|
| [`alerts.md`](./alerts.md) | An alert, a failed-job email, or the CI liveness sweep paged you. Its "Alert → runbook" table maps every signal to a section. It also holds the first-time setup of the outbound click export |
| [`catalog.md`](./catalog.md) | A promote job failed or stuck, the strand audit is red, retractions are pending, you retracted a product or vendor by hand, you promote a connector and its pairs or withdraw one, the review-app mirror drifted, someone asked for a removal, a data flow on a Sync Service integration is wrong, a live slug must change, a deploy added an Algolia record field, or an integration must move to another product |
| [`catalog-freshness.md`](./catalog-freshness.md) | It is the first week of the month. The monthly check for live products that were retired, discontinued, renamed, merged or pivoted out of AEC |
| [`help-docs-audit.md`](./help-docs-audit.md) | It is the first week of the month, or a large epic just merged. The check for help pages under `/docs/*` that the code has made wrong |
| [`subscriptions.md`](./subscriptions.md) | A Stripe refund, opt-out, webhook or reconcile issue, a pilot or granted term, or a vendor must be suspended or ended |
| [`legal.md`](./legal.md) | A data breach, an accessibility barrier report or demand letter, a copyright notice or counter-notice, a subpoena for a reviewer's identity, an employer asks us to delete its staff's software lists ("Employer asks us to delete its staff's software lists"), you restored the app database to a point in time and must re-run recorded deletions (the restore re-run section, AECI-2220), a matter that needs a litigation hold, a request to show a plan did not change a product's ranking or that an acceptance was not edited, a legal change notice that did not go out, the launch-day order and publish answers for the first in-force versions ("The first effective date: launch-day order"), a check that the day-of notice went out when the first versions took effect, a company stuck on the acceptance screen, or a digest report about a legal version |
| [`listing-submissions.md`](./listing-submissions.md) | Someone asked to be listed: who may list what, identity proof, reply templates; a Sync Service integration veto that arrives by email (§6b) |
| [`review-withdrawal.md`](./review-withdrawal.md) | A reviewer emailed to take down their own review |
| [`account-requests.md`](./account-requests.md) | A person we banned emailed to ask us to delete their account. After any account deletion, or an emailed deletion request: remove their details from Linear and the support mailbox, and delete their person in PostHog. Weekly: check last week's self-deletions. A seat was refused for a sign-in we could not confirm (the `seat-login-refused-alert` email, AECI-2405) |
| [`claim-offers.md`](./claim-offers.md) | You want to invite a vendor to claim a company with a link: make an offer (in admin or from Claude through the admin MCP server), copy the link, cancel it, read the results per label, or an approve offer fell back to the queue |
| [`gsc-reindex.md`](./gsc-reindex.md) | Working the Google Search Console re-crawl queue |
| [`hosts-and-keys.md`](./hosts-and-keys.md) | A hostname starts or stops serving the app and must be added to or removed from the WAF rules, or `INDEXNOW_KEY` must be rotated |
| [`write-freeze.md`](./write-freeze.md) | A tier must stop every database write for a maintenance window, such as the database cutover (ADR 0065), or a freeze must be lifted. Also how to check the queue backlog and running promote Workflows |
| [`postgres-cutover.md`](./postgres-cutover.md) | Draft, pending AECI-2600 and the cluster. A tier's app database moves from D1 to PlanetScale Postgres (ADR 0065): staging (AECI-2640), the demo rehearsal (AECI-2645) and production (AECI-2647, not before 2027-01-10). Holds the point of no return and both rollbacks |
| [`postgres-restore-repoint.md`](./postgres-restore-repoint.md) | Draft, pending AECI-2600 and the cluster. The Postgres node is down or its data is damaged: rebuild it to a point in time on PlanetScale and point Hyperdrive at the copy (AECI-2644) |
| [`d1-break-glass.md`](./d1-break-glass.md) | Draft, pending AECI-2600. A production defect must ship during the promote freeze, between the Postgres flip merging and the production cutover. Deploys a fix from the last D1 tag (AECI-2643). Deleted in AECI-2649 |
| [`launch-cutover.md`](./launch-cutover.md) | Historical. The record of the one-time 2026-07 go-live. Do not run it again as written |

## Procedures with no file of their own

One lives beside the code it drives. The rest are sections of a broader runbook.

| What you need to do | Procedure |
|---|---|
| Publish a new version of a legal agreement or policy on `/admin/legal` | `apps/web/src/content/legal/README.md` "Publishing an upcoming agreement version (AECI-1688)", with "Publishing a Terms or Privacy version (AECI-1637)" and "Publishing a policy version (AECI-1969, counsel Q68, ruling 54)". Screen: `docs/ADMIN_PANEL_SPEC.md` §5.22 |
| Set up the outbound click export for the first time, or rotate its PostHog key or ingest token | `alerts.md` "Outbound click export: first-time setup". Its triage is `alerts.md` "Outbound click export failed or stale" |
| Copy one tier's app data onto staging or demo (the `tier-copy` workflow, draft, AECI-2637) | `../environments.md` "Refresh-staging runbook". It replaced the `apps/datatool` copy |
| Retract a vendor by hand (`pnpm --filter @aeci/api ops:retract-vendor`) | `catalog.md` "Retracting a product or vendor by hand". It refuses a vendor that still has a product |

## Sync Service events

The Sync Service procedures span two files. Find the event, then open the section. Each was
rehearsed on staging under AECI-2185. Its production steps are AECI-2248.

| What happened | Procedure |
|---|---|
| A new Sync Service, or a connector that delivers its own pairs, is ready to go live | `catalog.md` "Promoting a connector and its pairs" |
| A Sync Service stops trading, or its connector leaves the directory with its pairs | `catalog.md` "Withdrawing a connector" |
| A deploy added a field to an Algolia record, such as `connector_kind` | `catalog.md` "After a new Algolia record field" |
| An endpoint vendor reported a Sync Service integration as not offered | `catalog.md` "Removal requests", the Sync Service paragraph |
| An endpoint vendor with no seat emails to remove a Sync Service integration | `listing-submissions.md` §6b |
| A Sync Service with no seat emails to object to a removal | `listing-submissions.md` §6c |

The monthly catalog freshness check and help docs audit are the scheduled checks kept here.
Post-launch daily and weekly checks are not here. They are in
[`../POST_LAUNCH_MONITORING.md`](../POST_LAUNCH_MONITORING.md).
