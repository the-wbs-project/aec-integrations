/**
 * Email transport for the API Worker (Resend).
 *
 * Two layers live here:
 *
 *   1. **Transactional templates** (§11.1): `sendTransactionalEmail` plus the
 *      per-template helpers. These ride the telemetry triple (`EmailContext`) and
 *      emit the `aeci.email.send` metric.
 *   2. **Low-level transport**: `sendEmail` + `parseRecipients`, a dependency-free
 *      `fetch` POST with an injectable fetch/logger, used by the two cron digests
 *      (`scheduled.ts`).
 *
 * The provider decision, the template catalogue and the magic-link SMTP setup live in
 * `docs/email.md`.
 *
 * Both layers mirror the canonical third-party-client posture (`lib/toxicity.ts` /
 * `LINEAR_API_KEY`):
 *
 *   - **Never throws.** Every failure mode (absent key/sender, no recipient,
 *     non-2xx, network error, timeout) resolves to an `EmailOutcome`, so a send can
 *     never break the action that triggered it. Callers fire it via `ctx.waitUntil`.
 *   - **Absent key → `'skipped'`.** No `RESEND_API_KEY` is the default local state
 *     (`.dev.vars.example` leaves it blank), so it no-ops. Only genuine outages warn.
 *   - **Sane timeout** via `AbortSignal.timeout` so a slow provider never hangs the
 *     `waitUntil` budget (transactional layer).
 *
 * **Every send names a registry entry (AECI-1199).** `lib/notifications/registry.ts` is
 * the list of everything AECi sends. `template` and `EmailMessage.notification` are typed
 * from it, and `registry-coverage.spec.ts` fails on a sender that names no entry.
 *
 * Observability: every transactional attempt emits the `aeci.email.send` count tagged
 * `outcome:sent|failed|unknown|skipped|suppressed|duplicate` + `template:<id>`, where the id is the
 * registry id. The digests are counted the same way by their cron jobs. Failures also `warn` to the
 * observability plane (`source: 'email'`). Telemetry is wrapped so it can never turn a send
 * into a throw.
 *
 * **Tier delivery policy (AECI-1198).** Both layers run every recipient through
 * `lib/notifications/delivery-policy.ts` before calling Resend. Production sends to
 * anyone. Every other tier, including a missing or unknown `ENV`, sends only to
 * `@thewbsproject.com` and `@aecintegrations.com` addresses and prefixes the subject with
 * the tier (`[demo] …`). A send whose recipient is outside resolves to `'suppressed'`
 * with no fetch, and logs a recipient hash, never the address. BCC addresses go through
 * the same filter. **Staging is the exception:** it suppresses nobody for
 * recipient reasons. Every send goes to `STAGING_REDIRECT_RECIPIENT` instead, with the
 * intended recipient in the subject (`[staging → x@gmail.com] …`) and no blind copy. The
 * ledger row, dedupe key, `Idempotency-Key` and every token stay keyed to the intended
 * recipient, so only the envelope `to` differs from production. A tier-limited entry is
 * still refused first.
 *
 * **Send ledger (AECI-1202).** Both layers write one `notification_sends` row per
 * addressed recipient (`lib/notifications/send-ledger.ts`): `skipped`, `suppressed`,
 * `sent` with the Resend message id read from the 2xx body, `failed` on a non-2xx,
 * `unknown` on a timeout or thrown call, or `duplicate` when a `dedupeKey` is already
 * held. A keyed send also carries Resend's `Idempotency-Key` header, with a hash of
 * the body in the key. A transactional send reserves its row before the
 * Resend call and settles it after. Every caller already runs the send inside
 * `waitUntil` or a cron, so the ledger writes add no latency to a route response. A
 * ledger DB error warns and the send goes ahead. BCC copies get no row of their own;
 * the separate operator copy does.
 *
 * **Link tagging (AECI-1209).** A template hands `sendTransactionalEmail` a `render(link)`
 * callback, not finished HTML. The send reserves its ledger row, then renders with a
 * tagger that adds `utm_source=email`, `utm_campaign=<template>` and `n=<row id>` to every
 * site URL the template passes through `link`. See `lib/notifications/link-tag.ts` and
 * `docs/email.md` §Link tagging.
 * **Resend tags (AECI-1222).** Every Resend call, on both layers and the operator copy,
 * carries `tags` `tier` (`tierLabel(env)`) and `notification_id` (the registry id), built by
 * `lib/notifications/resend-tags.ts`. One Resend account serves every tier, so the delivery
 * webhook (`POST /api/webhooks/resend`) uses them to keep only its own tier's events and to
 * name the template. A BCC copy rides the same message, so it carries the same tags.
 *
 * **Sending switches (AECI-1224).** An operator can pause a pausable template, or the support
 * copy, on one tier from `/admin/email` (`lib/notifications/switches.ts`). Both layers read
 * the switches once per send call, in one D1 query, after the `skipped` check. A paused
 * template makes no Resend call, writes a `paused` ledger row per recipient, counts
 * `aeci.email.send{outcome:paused}` and logs a recipient hash. A paused support copy drops
 * the `EMAIL_BCC` blind copy and skips the separate `COPY:`. A failed read fails OPEN: the
 * send goes ahead, and the failure warns and counts `aeci.email.switches.unavailable`.
 */

import {
  CLAIM_OWNER_REVIEW_DAYS,
  LEGAL_DOCUMENT_SLUGS,
  LEGAL_DOCUMENT_TITLES,
  REQUEST_CONFIRMATION_DAYS,
  claimOwnerReviewDeadline,
  countryName,
  legalDocumentMayBeExpedited,
  legalVersionPagePath,
  orderedPairSlugs,
  type AttestationDetector,
  type FoundVia,
  type LegalExpeditedReason,
  type LegalPublishableDocument,
  type RequestKind,
  type RequestTargetType,
} from '@aeci/shared';
import type { TerminationStatement } from '@aeci/shared';
import { MANAGED_ANNUAL_PRICE_CENTS, MANAGED_LIST_PRICE_CENTS } from '@aeci/shared/entitlements';
import { discardResponseBody } from '@aeci/shared/response-drain';

import { logToPosthog, submitCount } from '../posthog';
import type { Db } from '../db/client';
import type { Env } from '../env';
import type { StuckRequestSummary } from './admin-alert';
import {
  escapeHtml,
  renderEmailHtml,
  renderEmailText,
  type EmailLayout,
  type EmailTableRow,
} from './email-layout';
import { recipientHash, sha256Hex } from './hash';
import {
  deliverySubject,
  envelopeRecipients,
  isProductionTier,
  isRedirectTier,
  partitionRecipients,
  refusedByTierRule,
  tierLabel,
  type DeliveryPolicyEnv,
} from './notifications/delivery-policy';
import {
  getNotification,
  type DigestNotificationId,
  type EmailNotificationId,
  type TransactionalEmailId,
} from './notifications/registry';
import { createLinkTagger, type LinkTagger } from './notifications/link-tag';
import { resendTags } from './notifications/resend-tags';
import { readSendSwitches, SUPPORT_COPY_KEY, type SendSwitches } from './notifications/switches';
import {
  countHeldSends,
  finalizeSend,
  ledgerDb,
  readProviderMessageId,
  recordSend,
  reserveSend,
  type LedgerEntity,
} from './notifications/send-ledger';
import { adminRequestUrl, environmentHost } from './request-links';

/**
 * Minimal context a send needs: env (key + sender) plus the telemetry logging triple
 * (`executionCtx`, `env`, `req.raw`). Typed structurally rather than as Hono's
 * `Context` so both a route handler's `c` and the cron-synthesised `AlertContext`
 * (`lib/admin-alert.ts`) are assignable — Hono's `Context` is invariant on its
 * generic, so the nominal form would reject the richer `AuthContext`.
 */
export type EmailContext = {
  env: Env;
  // Only the `waitUntil` slice is needed (best-effort telemetry dispatch), typed
  // structurally so Hono's `Context.executionCtx` fits — Hono's `ExecutionContext`
  // lacks the `tracing` field that @cloudflare/workers-types' now requires.
  executionCtx: { waitUntil(promise: Promise<unknown>): void };
  req: { raw: Request };
};

/**
 * - `sent`: Resend accepted it.
 * - `failed`: Resend answered with a non-2xx status, so it did not take the mail. A
 *   keyed send releases its dedupe key, so a retry can send.
 * - `unknown`: the call timed out or threw after the request may have reached Resend
 *   (AECI-1197 review). The mail may or may not have gone. A keyed send KEEPS its
 *   dedupe key, like a stuck `sending` row, so a retry is a `duplicate` and the
 *   recipient never gets two. Not a delivery a caller can count on, and not a failure
 *   a caller may retry. Each caller documents which way it leans.
 * - `skipped`: nothing to send with (no key, sender or recipient).
 * - `suppressed`: the tier delivery policy refused the recipient (AECI-1198). Only a
 *   non-production tier produces it. Like `skipped`, nothing was sent, so a caller
 *   that records delivery must not count it as delivered.
 * - `duplicate`: the send's `dedupeKey` is already held in `notification_sends`
 *   (AECI-1202), so this send made no Resend call. The earlier send owns delivery.
 *   Not a failure, and not delivered by this call: a caller must not count it as
 *   either. Only a send that passes a `dedupeKey` can produce it.
 * - `paused`: an operator paused this template on this tier (AECI-1224). Nothing was
 *   sent and no dedupe key is held, so a later run can send it after a resume. Like
 *   `suppressed`, a deliberate no-send: not a failure, not a delivery.
 */
export type EmailOutcome =
  | 'sent'
  | 'failed'
  | 'unknown'
  | 'skipped'
  | 'suppressed'
  | 'duplicate'
  | 'paused';

/**
 * Stable template ids: the `template:` metric tag and the `docs/email.md` catalogue key.
 *
 * Derived from the notification registry (AECI-1199), so a template id cannot exist
 * without an entry there. To add a template, add its entry to
 * `lib/notifications/registry.ts` with channel `email` (or `email+portal`). The
 * name stays exported so existing callers compile.
 */
export type EmailTemplate = TransactionalEmailId;

const RESEND_URL = 'https://api.resend.com/emails';

/** The dud unsubscribe token in an operator copy's body. Matches no subscriber. */
const OPERATOR_COPY_TOKEN = 'operator-copy';

/** Cap on how long we wait for Resend before giving up (resolves to `'unknown'`). */
const TIMEOUT_MS = 5000;

/**
 * The cap for a send that carries an attachment (AECI-1620). A PDF of up to 5 MB is about
 * 6.7 MB of base64 to upload, which the 5-second cap would turn into `unknown`.
 */
const ATTACHMENT_TIMEOUT_MS = 30_000;

/** The MIME type of every notice PDF we attach (AECI-1992). */
export const PDF_CONTENT_TYPE = 'application/pdf';

/** A file attached to a send (AECI-1620): its name, its bytes as base64 and its type. */
export interface EmailAttachment {
  filename: string;
  /** Base64 of the file's bytes (`bytesToBase64`). */
  content: string;
  /**
   * The MIME type, sent to Resend as `content_type` (AECI-1992). Without it Resend
   * labelled the notice PDF `application/octet-stream`, and a mail app may then not
   * offer to preview the file.
   */
  contentType: string;
}

/**
 * Base64 of raw bytes, encoded in chunks (AECI-1620). One `String.fromCharCode(...bytes)`
 * over a 5 MB file overflows the call stack. Each chunk is a multiple of 3 bytes, so the
 * per-chunk encodings join with no padding in the middle.
 */
export function bytesToBase64(bytes: Uint8Array): string {
  // 24,576 arguments per `fromCharCode` call, well under every engine's argument limit.
  const CHUNK = 3 * 8192;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(btoa(String.fromCharCode(...bytes.subarray(i, i + CHUNK))));
  }
  return parts.join('');
}

/** A rendered email body: the text part and, usually, the HTML part. */
export interface EmailContent {
  text: string;
  html?: string;
}

/**
 * Renders a body with every site link passed through `link` (AECI-1209). Called once
 * the ledger row is reserved, so `link` can carry that row's id as `n`. Pure: it may
 * be called more than once for one send.
 */
export type RenderEmail = (link: LinkTagger) => EmailContent;

/**
 * The body of a send: either `render`, which receives the link tagger, or a static
 * `text`/`html` whose links are never tagged. Every template helper below uses
 * `render`. The static form is for a body with no site link in it.
 */
type SendBody =
  | { render: RenderEmail; text?: never; html?: never }
  | { render?: never; text: string; html?: string };

type SendInput = SendBody & {
  to: string;
  subject: string;
  template: EmailTemplate;
  /** Extra MIME headers (e.g. `List-Unsubscribe`) forwarded to Resend verbatim. Never tagged. */
  headers?: Record<string, string>;
  /**
   * Body for the separate operator copy of a send that carries `List-Unsubscribe`.
   * Same layout as the recipient's body, but rendered with a dud unsubscribe token.
   * Absent on such a send → no operator copy at all. See `sendOperatorCopy`. The copy
   * is its own registry entry, so it names its own id.
   */
  operatorCopy?: { notification: TransactionalEmailId } & SendBody;
  /**
   * Idempotency key for the send ledger (AECI-1202), e.g. `{template}:{entity}:{day}`.
   * A second send with a key that is already held resolves to `'duplicate'` with no
   * Resend call. A failed send releases its key. Absent → never deduplicated.
   */
  dedupeKey?: string;
  /** What the mail is about, stored on the ledger row. */
  entity?: LedgerEntity;
  /**
   * Reply-to address, sent to Resend as `reply_to` (AECI-1279). An operator alert about
   * a person sets the person, so replying in the support inbox answers them. A receipt
   * sets the support inbox, so a reply reaches a person. Never copied to the separate
   * operator `COPY:` of an unsubscribable send.
   */
  replyTo?: string;
  /**
   * Files to attach (AECI-1620), passed to Resend as `attachments`. The `Idempotency-Key`
   * hashes the whole request body, attachments included. A send with an attachment never
   * blind-copies the operator: a bcc is the same message and would carry the file. When
   * `operatorCopy` is set it sends the separate operator `COPY:` instead, after the
   * recipient's send lands, and that copy never carries the attachment.
   */
  attachments?: readonly EmailAttachment[];
  /**
   * Send no operator copy (AECI-1435). For a mail whose body holds a single-use
   * credential, such as the `claim-confirm` link: a blind copy in the support inbox
   * would be a second working copy of it. Absent or false keeps the usual copy.
   */
  withholdOperatorCopy?: boolean;
};

/**
 * The ledger fields a per-template helper forwards to {@link sendTransactionalEmail}
 * (AECI-1203). The caller owns the key, because only the caller knows what "the same
 * event" means for its trigger.
 */
export type SendDedupe = Pick<SendInput, 'dedupeKey' | 'entity'>;

/**
 * Low-level Resend send for the transactional templates. Returns an `EmailOutcome`;
 * **never throws**. An absent `RESEND_API_KEY` / `EMAIL_FROM`, or an empty recipient
 * (an address we couldn't resolve), is a silent `'skipped'`.
 */
export async function sendTransactionalEmail(
  c: EmailContext,
  input: SendInput,
): Promise<EmailOutcome> {
  const apiKey = c.env.RESEND_API_KEY;
  const from = c.env.EMAIL_FROM;
  const db = ledgerDb(c.env);
  const row = {
    notificationId: input.template,
    recipientHash: await hashRecipient(input.to),
    tier: tierLabel(c.env),
    entity: input.entity,
  };
  if (!apiKey || !from || !input.to) {
    emit(c, 'skipped', input.template);
    await recordSend(db, { ...row, outcome: 'skipped' });
    return 'skipped';
  }

  // The operator's sending switches (AECI-1224): one read, fail-open.
  const switches = await readSendSwitches(db, [input.template, SUPPORT_COPY_KEY]);
  if (!switches.available) {
    warn(c, `sending switches unreadable for ${input.template}, sending anyway`);
    emitSwitchesUnavailable(c, 'transactional');
  }
  if (switches.isPaused(input.template)) {
    await logPaused(console, input.template, c.env, [input.to]);
    emit(c, 'paused', input.template);
    await recordSend(db, { ...row, outcome: 'paused' });
    return 'paused';
  }
  const supportCopy = !input.withholdOperatorCopy && !switches.isPaused(SUPPORT_COPY_KEY);

  // The tier delivery policy (AECI-1198): outside production, an outside recipient
  // gets nothing. No fetch, so no operator copy either.
  //
  // The rule comes from the registry entry (AECI-1199). Both rules run the same
  // allowlist, on purpose. `production-external` is what the allowlist is for.
  // `any-tier` is operator mail, whose recipients are internal inboxes, so the
  // allowlist passes them on every tier and the result is the same. Keeping one
  // policy means a misconfigured operator var that points outside is still caught.
  // `registry.spec.ts` asserts that every `any-tier` email entry is operator mail.
  //
  // A `production-only` or `production-and-demo` entry (AECI-1220) is refused outright
  // on any other tier, whatever the recipient. It runs first, so it still refuses on
  // staging. Staging's allowlist passes everyone, because the envelope below sends the
  // mail to `STAGING_REDIRECT_RECIPIENT` instead.
  const { envRule } = getNotification(input.template);
  const tierRefused = refusedByTierRule(c.env, envRule);
  if (tierRefused || partitionRecipients(c.env, [input.to]).suppressed.length > 0) {
    await logSuppressed(console, input.template, envRule, c.env, [input.to], tierRefused);
    emit(c, 'suppressed', input.template);
    await recordSend(db, { ...row, outcome: 'suppressed' });
    return 'suppressed';
  }

  // Reserve before the Resend call (AECI-1202). A held dedupe key means an earlier
  // send owns this mail: no fetch, no operator copy.
  const reservation = await reserveSend(db, { ...row, dedupeKey: input.dedupeKey });
  if (reservation.duplicate) {
    emit(c, 'duplicate', input.template);
    return 'duplicate';
  }
  // Staging delivers to its one inbox and names the intended recipient in
  // the subject. The row, key, tokens and links above and below stay the intended
  // recipient's, so only the envelope differs from production.
  const subject = deliverySubject(c.env, input.subject, [input.to]);
  const envelopeTo = envelopeRecipients(c.env, [input.to])[0]!;

  // A send with an unsubscribe header never blind-copies: a bcc is the same
  // message, so the operator's copy would carry the recipient's one-click opt-out.
  // The operator gets a separate copy instead, after the recipient's send lands.
  const unsubscribable = Boolean(input.headers?.['List-Unsubscribe']);
  // AECI-1620: the same reasoning for an attachment. The file goes to the recipient
  // alone, and the operator copy, when the template passes one, is a separate message.
  const attachments = input.attachments?.length ? input.attachments : null;
  const separateCopy = unsubscribable || attachments !== null;

  const requestBody = (content: EmailContent): string =>
    JSON.stringify({
      from,
      to: envelopeTo,
      ...(separateCopy ? {} : bccField(c.env, [input.to], supportCopy)),
      subject,
      ...(input.replyTo ? { reply_to: input.replyTo } : {}),
      text: content.text,
      ...(content.html ? { html: content.html } : {}),
      ...(input.headers ? { headers: input.headers } : {}),
      ...(attachments
        ? {
            attachments: attachments.map((a) => ({
              filename: a.filename,
              content: a.content,
              content_type: a.contentType,
            })),
          }
        : {}),
      tags: resendTags(c.env, input.template),
    });

  // Render now, after the reserve, so every site link carries this send's ledger row
  // id as `n` (AECI-1209). A ledger that failed open gives no id, and the links then
  // carry the two `utm_*` params alone.
  const tagFor = (sendId: number | null): LinkTagger =>
    createLinkTagger({ siteUrl: c.env.PUBLIC_SITE_URL, templateId: input.template, sendId });
  let body: string;
  let untaggedBody: string;
  try {
    body = requestBody(renderBody(input, tagFor(reservation.rowId)));
    untaggedBody = reservation.rowId === null ? body : requestBody(renderBody(input, tagFor(null)));
  } catch (err) {
    // A render bug must not throw out of a send, or leave the key held by a row that
    // never sends. `failed` releases the key, like a refused send.
    warn(
      c,
      `Render of ${input.template} threw: ${err instanceof Error ? err.message : String(err)}`,
    );
    emit(c, 'failed', input.template);
    await finalizeSend(db, reservation.rowId, { outcome: 'failed' });
    return 'failed';
  }

  // Every keyed send carries the header, ledger up or down. Resend dedupes only when
  // both attempts carry the same key, so a header sent only during a ledger outage
  // missed the attempt either side of it. The key holds a hash of the body, so an
  // identical retry dedupes and a re-send with a new body (after a refused send) gets
  // a new key, never a 409. The hash is of the body WITHOUT `n` (AECI-1209): each
  // attempt reserves its own row, so its `n` differs, and an attempt during a ledger
  // outage has none. Hashing the tagged body would give every attempt a new key.
  const idempotencyKey = input.dedupeKey
    ? await resendIdempotencyKey(c.env, input.dedupeKey, untaggedBody)
    : null;
  let providerMessageId: string | null;
  try {
    const res = await fetch(RESEND_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body,
      signal: AbortSignal.timeout(attachments ? ATTACHMENT_TIMEOUT_MS : TIMEOUT_MS),
    });

    // An unread body holds its connection, which deadlocks a cron that sends a run
    // of emails (AECI-666). The 2xx branch reads it for the Resend id, to the end.
    // The failure branch does not read it, so it drains.
    if (!res.ok) {
      discardResponseBody(res);
      warn(c, `Resend ${input.template} returned ${res.status}`);
      emit(c, 'failed', input.template);
      await finalizeSend(db, reservation.rowId, { outcome: 'failed' });
      return 'failed';
    }
    providerMessageId = await readProviderMessageId(res);
    emit(c, 'sent', input.template);
  } catch (err) {
    // A timeout (AbortError) or a network error. The request may already have reached
    // Resend, so the mail may be out. `unknown` keeps the dedupe key held, so a retry
    // is a `duplicate`, never a second mail (AECI-1197 review). Non-fatal either way.
    warn(
      c,
      `Resend ${input.template} call did not complete, outcome unknown: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    emit(c, 'unknown', input.template);
    await finalizeSend(db, reservation.rowId, { outcome: 'unknown' });
    return 'unknown';
  }
  await finalizeSend(db, reservation.rowId, { outcome: 'sent', providerMessageId });
  // `sendOperatorCopy` sends nothing when the template passed no `operatorCopy` body,
  // and its message never carries the attachment.
  if (unsubscribable || (attachments && !input.withholdOperatorCopy)) {
    await sendOperatorCopy(c, apiKey, from, input, switches);
  }
  return 'sent';
}

/** The body of a send, from its render callback or its static text. */
function renderBody(body: SendBody, link: LinkTagger): EmailContent {
  if (body.render) return body.render(link);
  return { text: body.text ?? '', ...(body.html ? { html: body.html } : {}) };
}

/**
 * The operator's copy of a send that carries `List-Unsubscribe` or an attachment
 * (AECI-1620), as its own message to the `EMAIL_BCC` list. It never carries the
 * attachment. The subject is prefixed `COPY: `. It has no unsubscribe
 * headers, and its body is the template's `operatorCopy`, rendered with a dud token,
 * so nothing in the operator's inbox can opt the real recipient out. Sent only after
 * the recipient's send succeeded. Never throws, and a failure only warns: the copy
 * is not counted in `aeci.email.send`, which stays one count per recipient send.
 * It does get ledger rows, one per operator address, under its own registry id.
 * Its links carry `utm_source` and `utm_campaign` but no `n` (AECI-1209).
 * A paused support copy (AECI-1224) makes no Resend call and writes `paused` rows instead.
 */
async function sendOperatorCopy(
  c: EmailContext,
  apiKey: string,
  from: string,
  input: SendInput,
  switches: SendSwitches,
): Promise<void> {
  // The operator list already drops any address the tier policy refuses (AECI-1198). It
  // is read whatever the switch says, so a paused copy still records who it skipped. On
  // staging the copy is delivered to the one inbox like every other send, and the ledger
  // rows stay the intended operator addresses'.
  const to = operatorCopyRecipients(c.env, [input.to]);
  if (to.length === 0 || !input.operatorCopy) return;
  const notification = input.operatorCopy.notification;
  if (switches.isPaused(SUPPORT_COPY_KEY)) {
    await logPaused(console, notification, c.env, to);
    await recordRecipients(ledgerDb(c.env), to, {
      notificationId: notification,
      tier: tierLabel(c.env),
      entity: input.entity,
      outcome: 'paused',
    });
    return;
  }
  // One Resend call to the whole operator list, so there is no per-recipient row
  // before the send and no `n`. The links carry the copy's own id as the campaign
  // (AECI-1209). A render bug records a `failed` copy rather than throwing.
  let content: EmailContent | null = null;
  try {
    content = renderBody(
      input.operatorCopy,
      createLinkTagger({ siteUrl: c.env.PUBLIC_SITE_URL, templateId: notification, sendId: null }),
    );
  } catch (err) {
    warn(c, `Render of ${notification} threw: ${err instanceof Error ? err.message : String(err)}`);
  }
  let outcome: 'sent' | 'failed' | 'unknown' = 'failed';
  let providerMessageId: string | null = null;
  if (content) {
    try {
      const res = await fetch(RESEND_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from,
          to: envelopeRecipients(c.env, to),
          subject: deliverySubject(c.env, `COPY: ${input.subject}`, to),
          text: content.text,
          ...(content.html ? { html: content.html } : {}),
          tags: resendTags(c.env, notification),
        }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (res.ok) {
        providerMessageId = await readProviderMessageId(res);
        outcome = 'sent';
      } else {
        discardResponseBody(res);
        warn(c, `Resend ${notification} returned ${res.status}`);
      }
    } catch (err) {
      outcome = 'unknown';
      warn(
        c,
        `Resend ${notification} did not complete, outcome unknown: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  await recordRecipients(ledgerDb(c.env), to, {
    notificationId: notification,
    tier: tierLabel(c.env),
    entity: input.entity,
    outcome,
    providerMessageId,
  });
}

// ─── Per-template helpers ──────────────────────────────────────────────────────
// en-US plain copy (emails are not i18n'd at launch — the AGENTS.md i18n rule is
// for rendered `apps/web` templates). Each builds subject/text/html and returns the
// `EmailOutcome` from the low-level send.

/**
 * What the reviewer submitted, as the submit route holds it after the commit. Feeds both
 * the reviewer's confirmation and the operator's moderation alert, so the two can never
 * describe different reviews.
 */
export interface SubmittedReviewSummary {
  reviewId: string;
  productName: string;
  productSlug: string;
  ratingOverall: number;
  ratingOnboarding: number;
  title: string;
  body: string;
  roleAtCompany: string | null;
  reviewerFirm: string | null;
  yearsUsing: number | null;
  wouldRecommend: 'yes' | 'no' | 'maybe' | null;
}

const REVIEW_ROLE_LABELS: Record<string, string> = {
  practitioner: 'Practitioner',
  manager: 'Manager',
  IT: 'IT',
  exec: 'Executive',
  other: 'Other',
};

const RECOMMEND_LABELS: Record<'yes' | 'no' | 'maybe', string> = {
  yes: 'Yes',
  no: 'No',
  maybe: 'Maybe',
};

/** A review body is up to a few thousand characters. The reviewer's copy shows the
 *  opening so they can recognise it. The operator alert carries it whole. */
const REVIEW_EXCERPT_CHARS = 400;

function excerpt(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max).trimEnd()}…`;
}

/** The labelled facts of a submitted review. Optional fields appear only when given. */
function reviewRows(review: SubmittedReviewSummary, bodyMax: number): Array<[string, string]> {
  const rows: Array<[string, string]> = [
    ['Product', review.productName],
    ['Overall rating', `${review.ratingOverall} of 5`],
    ['Onboarding rating', `${review.ratingOnboarding} of 5`],
    ['Headline', review.title],
    ['Review', excerpt(review.body, bodyMax)],
  ];
  if (review.roleAtCompany) {
    rows.push(['Role', REVIEW_ROLE_LABELS[review.roleAtCompany] ?? review.roleAtCompany]);
  }
  if (review.reviewerFirm) rows.push(['Firm', review.reviewerFirm]);
  if (review.yearsUsing !== null) rows.push(['Years using', String(review.yearsUsing)]);
  if (review.wouldRecommend)
    rows.push(['Would recommend', RECOMMEND_LABELS[review.wouldRecommend]]);
  return rows;
}

/**
 * §11.1 "Review submission confirmation". `to` is the reviewer's verified email
 * (`session.email`); absent → silent skip.
 *
 * On the house layout. It names the product in the subject and heading, and repeats
 * what the reviewer submitted as a detail table, because a reviewer who writes several
 * reviews cannot otherwise tell the confirmations apart. The body is an excerpt here.
 * The CTA is the product page when `PUBLIC_SITE_URL` is set.
 */
export function sendReviewSubmittedEmail(
  c: EmailContext,
  opts: { to: string | undefined; review: SubmittedReviewSummary },
): Promise<EmailOutcome> {
  const { review } = opts;
  const url = productUrl(c.env, review.productSlug);
  const opening = `Thanks for reviewing ${review.productName} on AEC Integrations. Your review is now in moderation.`;
  const openingHtml = `Thanks for reviewing <strong>${escapeHtml(review.productName)}</strong> on AEC Integrations. Your review is now in moderation.`;
  const process =
    "We check every review by hand to keep the directory trustworthy. You'll hear from us again once it's approved and live.";
  const shared = (link: LinkTagger) => ({
    preheader: `We received your review of ${review.productName}.`,
    heading: `Your review of ${review.productName} is in moderation`,
    table: reviewRows(review, REVIEW_EXCERPT_CHARS),
    ...(url ? { cta: { label: `View ${review.productName}`, url: link(url) } } : {}),
  });
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'review-submitted',
    subject: `Your review of ${review.productName} is in moderation`,
    render: (link) => houseBody(shared(link), [opening, process], [openingHtml, process]),
  });
}

/**
 * Operator alert: a review is waiting in the moderation queue. Sent post-commit from
 * `POST /api/reviews`, beside the reviewer's confirmation. Recipient is
 * `SUPPORT_EMAIL` (the support inbox); absent → `'skipped'`, and the queue at
 * `/admin/reviews` stays the durable record.
 *
 * Carries the whole review and the toxicity score, so the operator can triage from the
 * inbox. The single CTA opens the moderation queue.
 */
export function sendReviewSubmittedAlert(
  c: EmailContext,
  opts: {
    review: SubmittedReviewSummary;
    reviewerEmail: string | undefined;
    /** `null` when the classifier was absent or failed open. */
    toxicityScore: number | null;
  },
): Promise<EmailOutcome> {
  const { review } = opts;
  const base = siteUrl(c.env);
  const host = environmentHost(c.env);
  const reviewer = opts.reviewerEmail?.trim() || 'unknown';
  const rows = reviewRows(review, Number.POSITIVE_INFINITY);
  rows.splice(1, 0, ['Reviewer', reviewer]);
  rows.push([
    'Toxicity score',
    opts.toxicityScore === null ? 'not scored' : String(opts.toxicityScore),
  ]);
  rows.push(['Review id', review.reviewId]);
  if (host) rows.push(['Environment', host]);
  const listing = productUrl(c.env, review.productSlug);

  const intro = `${reviewer} submitted a review of ${review.productName}. It is waiting for moderation.`;
  const introHtml = `${escapeHtml(reviewer)} submitted a review of <strong>${escapeHtml(review.productName)}</strong>. It is waiting for moderation.`;
  const shared = (link: LinkTagger) => ({
    preheader: intro,
    heading: `New review of ${review.productName}`,
    table: listing ? [...rows, ['Listing', link(listing)] as const] : rows,
    ...(base
      ? { cta: { label: 'Open the moderation queue', url: link(`${base}/admin/reviews`) } }
      : {}),
  });
  return sendTransactionalEmail(c, {
    to: c.env.SUPPORT_EMAIL ?? '',
    template: 'review-submitted-alert',
    subject: `[AECi] New review to moderate: ${review.productName}`,
    render: (link) => houseBody(shared(link), [intro], [introHtml]),
  });
}

/**
 * §11.1 "Review approved". On the house layout; the CTA is the product page when
 * `PUBLIC_SITE_URL` is configured.
 */
export function sendReviewApprovedEmail(
  c: EmailContext,
  opts: { to: string | undefined; productName: string; productSlug: string } & SendDedupe,
): Promise<EmailOutcome> {
  const url = productUrl(c.env, opts.productSlug);
  const opening = `Your review of ${opts.productName} is now published on AEC Integrations.`;
  const openingHtml = `Your review of <strong>${escapeHtml(opts.productName)}</strong> is now published on AEC Integrations.`;
  const thanks = 'Thanks for helping the AEC community choose better software.';
  const shared = (link: LinkTagger) => ({
    preheader: `Your review of ${opts.productName} is live.`,
    heading: `Your review of ${opts.productName} is live`,
    ...(url ? { cta: { label: 'View your review', url: link(url) } } : {}),
  });
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'review-approved',
    subject: `Your review of ${opts.productName} is now live`,
    render: (link) => houseBody(shared(link), [opening, thanks], [openingHtml, thanks]),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/**
 * §11.1 "Review rejected — {reason}". On the house layout. Carries the moderator's
 * reason, and the review guidelines become the CTA when `PUBLIC_SITE_URL` is set.
 *
 * A rejected review is still the reviewer's one review of the product, and reviews
 * cannot be edited, so the copy never invites a resubmission (AECI-1257).
 */
export function sendReviewRejectedEmail(
  c: EmailContext,
  opts: { to: string | undefined; productName: string; reason: string } & SendDedupe,
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const guidelines = base ? `${base}/legal/review-guidelines` : null;
  const name = escapeHtml(opts.productName);
  const opening = `Thanks for your review of ${opts.productName}. We read it against our review guidelines and did not publish it.`;
  const openingHtml = `Thanks for your review of <strong>${name}</strong>. We read it against our review guidelines and did not publish it.`;
  const reasonText = `Moderator note: ${opts.reason}`;
  const reasonHtml = `<em>${escapeHtml(opts.reason)}</em>`;
  const next = `You can review each product once, and a review cannot be edited, so this stays as your review of ${opts.productName}. Your account page shows it as Not published, with this note.`;
  const nextHtml = `You can review each product once, and a review cannot be edited, so this stays as your review of <strong>${name}</strong>. Your account page shows it as Not published, with this note.`;
  const shared = (link: LinkTagger) => ({
    preheader: `We read your review of ${opts.productName} and did not publish it.`,
    heading: `Your review of ${opts.productName} was not published`,
    ...(guidelines ? { cta: { label: 'Read the review guidelines', url: link(guidelines) } } : {}),
  });
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'review-rejected',
    subject: `Your review of ${opts.productName} was not published`,
    render: (link) =>
      houseBody(shared(link), [opening, reasonText, next], [openingHtml, reasonHtml, nextHtml]),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/**
 * A published review was removed (AECI-2331). The `review-rejected` shape: house
 * layout, the moderator's reason, the review guidelines as the CTA. It names the review
 * by product and title, says it was removed, and gives the reason. It promises no
 * appeal (ruling 79). Replies go to `SUPPORT_EMAIL` when it is set, and only then does
 * the copy say the reviewer can reply.
 */
export function sendReviewRemovedEmail(
  c: EmailContext,
  opts: {
    to: string | undefined;
    productName: string;
    reviewTitle: string;
    reason: string;
  } & SendDedupe,
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const guidelines = base ? `${base}/legal/review-guidelines` : null;
  const support = c.env.SUPPORT_EMAIL?.trim();
  const name = escapeHtml(opts.productName);
  const title = escapeHtml(opts.reviewTitle);
  const opening = `We removed your review of ${opts.productName}, "${opts.reviewTitle}", from AEC Integrations. It no longer appears on the product page.`;
  const openingHtml = `We removed your review of <strong>${name}</strong>, "${title}", from AEC Integrations. It no longer appears on the product page.`;
  const reasonText = `Moderator note: ${opts.reason}`;
  const reasonHtml = `<em>${escapeHtml(opts.reason)}</em>`;
  const reply = 'If you have a question, reply to this email.';
  const shared = (link: LinkTagger) => ({
    preheader: `We removed your review of ${opts.productName}.`,
    heading: `Your review of ${opts.productName} was removed`,
    ...(guidelines ? { cta: { label: 'Read the review guidelines', url: link(guidelines) } } : {}),
  });
  const text = support ? [opening, reasonText, reply] : [opening, reasonText];
  const html = support ? [openingHtml, reasonHtml, reply] : [openingHtml, reasonHtml];
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'review-removed',
    subject: `Your review of ${opts.productName} was removed`,
    render: (link) => houseBody(shared(link), text, html),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
    ...(support ? { replyTo: support } : {}),
  });
}

/**
 * Confirms to a reviewer that we withdrew their review at their request (AECI-2339,
 * ruling 83). Not a removal: it carries no moderator reason, and the operator's
 * note of the request is never sent. `wasPublished` says whether the review had
 * reached the product page. A review withdrawn while still in moderation never did.
 */
export function sendReviewWithdrawnEmail(
  c: EmailContext,
  opts: {
    to: string | undefined;
    productName: string;
    reviewTitle: string;
    wasPublished: boolean;
  } & SendDedupe,
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const guidelines = base ? `${base}/legal/review-guidelines` : null;
  const support = c.env.SUPPORT_EMAIL?.trim();
  const name = escapeHtml(opts.productName);
  const title = escapeHtml(opts.reviewTitle);
  const where = opts.wasPublished
    ? 'It no longer appears on the product page or in its ratings.'
    : 'It will not be published.';
  const opening = `As you asked, we withdrew your review of ${opts.productName}, "${opts.reviewTitle}". ${where}`;
  const openingHtml = `As you asked, we withdrew your review of <strong>${name}</strong>, "${title}". ${where}`;
  const kept =
    'We keep a record of it, unpublished, to prevent abuse. It is still your one review of this product, so you cannot post a new one.';
  const reply = 'If you did not ask for this, reply to this email.';
  const shared = (link: LinkTagger) => ({
    preheader: `We withdrew your review of ${opts.productName}.`,
    heading: `Your review of ${opts.productName} was withdrawn`,
    ...(guidelines ? { cta: { label: 'Read the review guidelines', url: link(guidelines) } } : {}),
  });
  const text = support ? [opening, kept, reply] : [opening, kept];
  const html = support ? [openingHtml, kept, reply] : [openingHtml, kept];
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'review-withdrawn',
    subject: `Your review of ${opts.productName} was withdrawn`,
    render: (link) => houseBody(shared(link), text, html),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
    ...(support ? { replyTo: support } : {}),
  });
}

/**
 * What the reviewer submitted as an update to a published review (AECI-1613), as the
 * submit route holds it after the commit. Feeds both the reviewer's receipt and the
 * operator's alert, so the two can never describe different updates.
 */
export interface SubmittedReviewUpdateSummary {
  updateId: string;
  reviewId: string;
  reviewTitle: string;
  productName: string;
  productSlug: string;
  body: string;
  /** Both set when the update re-rates the product, both `null` when it does not. */
  ratingOverall: number | null;
  ratingOnboarding: number | null;
}

/** The labelled facts of a submitted update. The ratings rows appear only when it
 *  re-rates the product. */
function reviewUpdateRows(
  update: SubmittedReviewUpdateSummary,
  bodyMax: number,
  reviewLabel: string,
): Array<[string, string]> {
  const rows: Array<[string, string]> = [
    ['Product', update.productName],
    [reviewLabel, update.reviewTitle],
  ];
  if (update.ratingOverall !== null && update.ratingOnboarding !== null) {
    rows.push(['New overall rating', `${update.ratingOverall} of 5`]);
    rows.push(['New onboarding rating', `${update.ratingOnboarding} of 5`]);
  } else {
    rows.push(['Ratings', 'Unchanged']);
  }
  rows.push(['Update', excerpt(update.body, bodyMax)]);
  return rows;
}

/**
 * Receipt for an update to a published review (AECI-1613). The `review-submitted`
 * shape: house layout, the update repeated as a detail table, CTA the product page.
 * `to` is the reviewer's verified email (`session.email`); absent → silent skip.
 */
export function sendReviewUpdateSubmittedEmail(
  c: EmailContext,
  opts: { to: string | undefined; update: SubmittedReviewUpdateSummary },
): Promise<EmailOutcome> {
  const { update } = opts;
  const url = productUrl(c.env, update.productSlug);
  const opening = `Thanks for updating your review of ${update.productName}. Your update is now in moderation.`;
  const openingHtml = `Thanks for updating your review of <strong>${escapeHtml(update.productName)}</strong>. Your update is now in moderation.`;
  const process =
    "We check every update by hand, as we do reviews. Once it's approved it shows under your review with its own date. Your original review stays as it is.";
  const shared = (link: LinkTagger) => ({
    preheader: `We received your update to your review of ${update.productName}.`,
    heading: `Your update to your review of ${update.productName} is in moderation`,
    table: reviewUpdateRows(update, REVIEW_EXCERPT_CHARS, 'Your review'),
    ...(url ? { cta: { label: `View ${update.productName}`, url: link(url) } } : {}),
  });
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'review-update-submitted',
    subject: `Your review update for ${update.productName} is in moderation`,
    render: (link) => houseBody(shared(link), [opening, process], [openingHtml, process]),
  });
}

/**
 * Operator alert: an update to a published review is waiting in the queue
 * (AECI-1613). Sent post-commit beside the reviewer's receipt. Recipient is
 * `SUPPORT_EMAIL`; absent → `'skipped'`, and `/admin/review-updates` stays the
 * durable record. Carries the whole update and the toxicity score.
 */
export function sendReviewUpdateSubmittedAlert(
  c: EmailContext,
  opts: {
    update: SubmittedReviewUpdateSummary;
    reviewerEmail: string | undefined;
    /** `null` when the classifier was absent or failed open. */
    toxicityScore: number | null;
  },
): Promise<EmailOutcome> {
  const { update } = opts;
  const base = siteUrl(c.env);
  const host = environmentHost(c.env);
  const reviewer = opts.reviewerEmail?.trim() || 'unknown';
  const rows = reviewUpdateRows(update, Number.POSITIVE_INFINITY, 'Review');
  rows.splice(1, 0, ['Reviewer', reviewer]);
  rows.push([
    'Toxicity score',
    opts.toxicityScore === null ? 'not scored' : String(opts.toxicityScore),
  ]);
  rows.push(['Update id', update.updateId]);
  rows.push(['Review id', update.reviewId]);
  if (host) rows.push(['Environment', host]);
  const listing = productUrl(c.env, update.productSlug);

  const intro = `${reviewer} added an update to their review of ${update.productName}. It is waiting for moderation.`;
  const introHtml = `${escapeHtml(reviewer)} added an update to their review of <strong>${escapeHtml(update.productName)}</strong>. It is waiting for moderation.`;
  const shared = (link: LinkTagger) => ({
    preheader: intro,
    heading: `New review update for ${update.productName}`,
    table: listing ? [...rows, ['Listing', link(listing)] as const] : rows,
    ...(base
      ? {
          cta: {
            label: 'Open the review updates queue',
            url: link(`${base}/admin/review-updates`),
          },
        }
      : {}),
  });
  return sendTransactionalEmail(c, {
    to: c.env.SUPPORT_EMAIL ?? '',
    template: 'review-update-submitted-alert',
    subject: `[AECi] New review update to moderate: ${update.productName}`,
    render: (link) => houseBody(shared(link), [intro], [introHtml]),
  });
}

/**
 * An update to a published review was approved (AECI-1613). The `review-approved`
 * shape: house layout, CTA the product page when `PUBLIC_SITE_URL` is set.
 */
export function sendReviewUpdateApprovedEmail(
  c: EmailContext,
  opts: { to: string | undefined; productName: string; productSlug: string } & SendDedupe,
): Promise<EmailOutcome> {
  const url = productUrl(c.env, opts.productSlug);
  const opening = `Your update to your review of ${opts.productName} is now published on AEC Integrations. It shows under your original review with its own date.`;
  const openingHtml = `Your update to your review of <strong>${escapeHtml(opts.productName)}</strong> is now published on AEC Integrations. It shows under your original review with its own date.`;
  const thanks = 'Thanks for keeping your review current.';
  const shared = (link: LinkTagger) => ({
    preheader: `Your update to your review of ${opts.productName} is live.`,
    heading: `Your review update for ${opts.productName} is live`,
    ...(url ? { cta: { label: 'View your review', url: link(url) } } : {}),
  });
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'review-update-approved',
    subject: `Your review update for ${opts.productName} is now live`,
    render: (link) => houseBody(shared(link), [opening, thanks], [openingHtml, thanks]),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/**
 * An update to a published review was not published (AECI-1613). The
 * `review-rejected` shape: house layout, the moderator's reason, the review
 * guidelines as the CTA. The original review stays published, and the reviewer may
 * add a new update, so the copy says both. `afterBan` (AECI-1949) drops the
 * "add a new update" sentence: a banned person can open neither `/account` nor the
 * update form.
 */
export function sendReviewUpdateRejectedEmail(
  c: EmailContext,
  opts: {
    to: string | undefined;
    productName: string;
    reason: string;
    afterBan?: boolean;
  } & SendDedupe,
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const guidelines = base ? `${base}/legal/review-guidelines` : null;
  const name = escapeHtml(opts.productName);
  const opening = `Thanks for updating your review of ${opts.productName}. We read the update against our review guidelines and did not publish it.`;
  const openingHtml = `Thanks for updating your review of <strong>${name}</strong>. We read the update against our review guidelines and did not publish it.`;
  const reasonText = `Moderator note: ${opts.reason}`;
  const reasonHtml = `<em>${escapeHtml(opts.reason)}</em>`;
  const next = opts.afterBan
    ? 'Your original review is still published, unchanged.'
    : 'Your original review is still published, unchanged. You can add a new update from your account page.';
  const shared = (link: LinkTagger) => ({
    preheader: `We read your update to your review of ${opts.productName} and did not publish it.`,
    heading: `Your review update for ${opts.productName} was not published`,
    ...(guidelines ? { cta: { label: 'Read the review guidelines', url: link(guidelines) } } : {}),
  });
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'review-update-rejected',
    subject: `Your review update for ${opts.productName} was not published`,
    render: (link) =>
      houseBody(shared(link), [opening, reasonText, next], [openingHtml, reasonHtml, next]),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/**
 * A published update to a review was removed (AECI-2331). The `review-removed` shape.
 * `reviewPublished` says whether the original review is still on the product page:
 * an update can be removed after its review was, and then the copy must not say the
 * review is still published.
 */
export function sendReviewUpdateRemovedEmail(
  c: EmailContext,
  opts: {
    to: string | undefined;
    productName: string;
    reviewTitle: string;
    reason: string;
    reviewPublished: boolean;
  } & SendDedupe,
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const guidelines = base ? `${base}/legal/review-guidelines` : null;
  const support = c.env.SUPPORT_EMAIL?.trim();
  const name = escapeHtml(opts.productName);
  const title = escapeHtml(opts.reviewTitle);
  const opening = `We removed your update to your review of ${opts.productName}, "${opts.reviewTitle}", from AEC Integrations. The update no longer appears on the product page.`;
  const openingHtml = `We removed your update to your review of <strong>${name}</strong>, "${title}", from AEC Integrations. The update no longer appears on the product page.`;
  const reasonText = `Moderator note: ${opts.reason}`;
  const reasonHtml = `<em>${escapeHtml(opts.reason)}</em>`;
  const after: string[] = [];
  if (opts.reviewPublished) after.push('Your original review is still published, unchanged.');
  if (support) after.push('If you have a question, reply to this email.');
  const shared = (link: LinkTagger) => ({
    preheader: `We removed your update to your review of ${opts.productName}.`,
    heading: `Your review update for ${opts.productName} was removed`,
    ...(guidelines ? { cta: { label: 'Read the review guidelines', url: link(guidelines) } } : {}),
  });
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'review-update-removed',
    subject: `Your review update for ${opts.productName} was removed`,
    render: (link) =>
      houseBody(shared(link), [opening, reasonText, ...after], [openingHtml, reasonHtml, ...after]),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
    ...(support ? { replyTo: support } : {}),
  });
}

/** What the owning vendor's email says about one approved review (AECI-1180). */
export interface PublishedReviewForVendor {
  to: string;
  vendorSlug: string;
  reviewId: string;
  productName: string;
  productSlug: string;
  title: string;
  ratingOverall: number;
  ratingOnboarding: number;
  /** `vendor-review-published:{reviewId}:{profileId}`, one per seat. The caller owns it. */
  dedupeKey: string;
}

/**
 * `vendor-review-published` (AECI-1180 / `STAGE_2_VENDOR_PORTAL_SPEC.md` §11c.12):
 * tells an owning vendor's seat that a review of its product was approved.
 *
 * Sent post-commit from `PATCH /api/admin/reviews/:id` approve, to every unbanned
 * `vendor_admin` seat of every owning vendor, on every plan. On the house layout. It
 * names the product, quotes the review's headline and both ratings, and carries no
 * reviewer data. The one CTA is the product's Reviews screen in the portal, and it
 * is omitted when `PUBLIC_SITE_URL` is unset. The copy never says a plan affects
 * whether the review shows or where the product ranks.
 *
 * The headline is the reviewer's text, so its row is `{ plain: true }` and never
 * links. The ledger row's entity is the review, and the caller's per-seat dedupe key
 * makes a replayed approve a `duplicate` (AECI-1202).
 */
export function sendVendorReviewPublishedEmail(
  c: EmailContext,
  opts: PublishedReviewForVendor,
): Promise<EmailOutcome> {
  const reviews = vendorProductReviewsUrl(c.env, opts.vendorSlug, opts.productSlug);
  const lead = `A new review of ${opts.productName} was approved. It is now published on the product's AEC Integrations listing.`;
  const leadHtml = `A new review of <strong>${escapeHtml(opts.productName)}</strong> was approved. It is now published on the product's AEC Integrations listing.`;
  const where = 'You can read it in full on the Reviews screen of your vendor portal.';
  const shared = (link: LinkTagger) => ({
    preheader: `New review of ${opts.productName}: “${opts.title}”`,
    heading: `New review of ${opts.productName}`,
    table: [
      ['Headline', `“${opts.title}”`, { plain: true }],
      ['Overall rating', `${opts.ratingOverall} of 5`],
      ['Onboarding rating', `${opts.ratingOnboarding} of 5`],
    ] satisfies EmailTableRow[],
    ...(reviews ? { cta: { label: 'Read the review', url: link(reviews) } } : {}),
  });
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'vendor-review-published',
    subject: `New review of ${opts.productName} on AEC Integrations`,
    render: (link) => houseBody(shared(link), [lead, where], [leadHtml, where]),
    dedupeKey: opts.dedupeKey,
    entity: { type: 'review', id: opts.reviewId },
  });
}

/**
 * §9 "Claim approved" (`STAGE_2_VENDOR_PORTAL_SPEC.md` / AECI-528). The claimant's
 * vendor claim was granted, so they can now manage the vendor on AEC Integrations.
 * Recipient is the claim's `submitter_email`; absent → silent skip. Copy stays
 * account-scoped: access is a status, not a product endorsement, and never touches
 * ranking (no pay-for-placement).
 *
 * **One variant** (AECI-1367, `VENDOR_SIGNUP_PROCESS.md` §3 step 2): every approval
 * lands on Free. Three blocks:
 *
 *  1. **Sign in.** The CTA is the sign-in page (`/auth/login?return=/vendor`), never a
 *     one-time link: the email may be read days later. An `invited` claimant's account
 *     was provisioned silently (no GoTrue invite email, see `createAuthUser`), so the
 *     copy tells them it exists and which address to use. A second line (AECI-1437)
 *     says where the portal lives for later visits: the header's account menu
 *     (top right on a phone, inside the menu), or `/vendor` as an inline link. Sign in stays the one button.
 *  2. **What Free includes**, from `STAGE_2_PAID_TIERS_SPEC.md` §13.3.
 *  3. **How Managed works:** licenses on the company's billing account, one per
 *     product, put on a product later by an owner seat from Billing (AECI-2435: a
 *     member seat cannot open Billing). It names no price.
 *
 * It names the vendor (the company the seat belongs to, even when the claim named a
 * product). It has no "attestations" line. Confirming data flows is on every plan
 * since AECI-2038, and the portal's checklist introduces it.
 * Without `PUBLIC_SITE_URL` there is no button, and the sign-in line names the page
 * instead.
 */
export function sendClaimApprovedEmail(
  c: EmailContext,
  opts: {
    to: string | undefined;
    vendorName: string;
    invited: boolean;
  },
): Promise<EmailOutcome> {
  const name = opts.vendorName.trim() || 'this vendor';
  const signInPage = signInUrl(c.env);

  const opening = `You can now manage ${name} on AEC Integrations. Your company starts on the Free plan.`;
  const openingHtml = `You can now manage <strong>${escapeHtml(name)}</strong> on AEC Integrations. Your company starts on the Free plan.`;

  // Block 1: sign in. The button carries the destination, so the line does not repeat
  // the URL. Without a button the line has to name the page.
  const where = signInPage ? 'the sign-in page' : 'the AEC Integrations sign-in page';
  const signIn = opts.invited
    ? `We created an account for this email address. Sign in from ${where} with this address to open your vendor portal.`
    : `Sign in with your existing account from ${where} to open your vendor portal.`;

  // AECI-1437: the button carries them to /vendor once, but the copy has to say where
  // the portal lives for every visit after that. The door is the header's account menu
  // (`layout/user-menu.ts`). Without a host the line names the menu only.
  const portal = portalUrl(c.env);
  const findAgain =
    'Later, open your vendor portal from the account menu at the top right of any page. On a phone, it is in the menu at the top right.';

  // Block 2: what Free includes (§13.3). Every seat holds these on every plan.
  const free =
    "The Free plan includes your company details and each product's description, website, logo and categories. You can also check each product's integration list and confirm it looks right.";

  // Block 3: how Managed works. It names no price.
  const managed =
    "Managed adds more to each product. It is sold as subscriptions on your company's billing account, and each subscription goes on one product. An owner seat can put a subscription on a product later, from Billing in the vendor portal.";

  const accountStatus =
    'A vendor account means this company can manage its AEC Integrations profile. It does not verify product quality or integration accuracy, and payment never changes the order in which products are listed or returned in search.';

  const shared = (link: LinkTagger) => ({
    preheader: `You can now manage ${name} on AEC Integrations.`,
    heading: `Your claim for ${name} is approved`,
    ...(signInPage ? { cta: { label: 'Sign in', url: link(signInPage) } } : {}),
    note: accountStatus,
  });

  // AECI-1283 (`VENDOR_PROGRAM_PAGE_SPEC.md` §2.4): one line pointing at the public
  // vendor page, after the Managed block it expands on. It stays an inline link, so
  // sign-in remains the email's one button. Omitted with no host.
  const program = vendorProgramUrl(c.env);
  const render = (link: LinkTagger): EmailContent => {
    const text = [opening, signIn];
    const html = [openingHtml, signIn];
    if (portal) {
      const tagged = link(portal);
      text.push(`${findAgain} You can also go to ${tagged}`);
      html.push(
        `${findAgain} You can also go to <a href="${escapeHtml(tagged)}" style="color:#1e3a2f;text-decoration:underline">${escapeHtml(portal.replace(/^https?:\/\//, ''))}</a>.`,
      );
    } else {
      text.push(findAgain);
      html.push(findAgain);
    }
    text.push(free, managed);
    html.push(free, managed);
    if (program) {
      const tagged = link(program);
      text.push(`See what each plan includes on our page for software vendors: ${tagged}`);
      html.push(
        `See what each plan includes on <a href="${escapeHtml(tagged)}" style="color:#1e3a2f;text-decoration:underline">our page for software vendors</a>.`,
      );
    }
    return houseBody(shared(link), text, html);
  };

  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'claim-approved',
    subject: `Your claim for ${name} is approved`,
    render,
  });
}

/**
 * §11a "You're invited to manage <vendor> on AEC Integrations" (AECI-664).
 *
 * The one template on this surface sent on a CUSTOMER's command rather than
 * AECi's, which shapes three things:
 *
 * 1. **It names who invited them and which company.** A cold "you have been
 *    granted access" from a directory the recipient may not know is
 *    indistinguishable from phishing; the colleague's name and their own employer
 *    are what make it legible.
 * 2. **It states the address the link is bound to.** Redeeming requires signing in
 *    as exactly that address, so saying it up front turns the most likely failure
 *    (they are signed in as something else) into a instruction rather than a dead
 *    end.
 * 3. **It says the link expires.** An invite is not a standing grant.
 *
 * The token rides in the URL, which is safe here and nowhere else on this
 * surface: it identifies an invite, it does not authorize one. Redeeming demands
 * a signed-in session whose verified email matches, so a forwarded link, a
 * shared-inbox link, or a link a scanner prefetches grants nothing. See
 * `lib/vendor-seat-invites.ts`.
 *
 * Fail-open like every other send: an absent key/sender/recipient, or no
 * `PUBLIC_SITE_URL` to build the link from, is a silent `'skipped'`.
 *
 * The house layout matters most here, because the three points above are defences
 * against reading as phishing. It puts the wordmark in the body, and the redeem link is
 * the single Forest CTA with its URL spelled out underneath.
 *
 * The binding and expiry lines stay as blocks rather than becoming table rows. They are
 * instructions, not facts to scan.
 */
export function sendVendorSeatInviteEmail(
  c: EmailContext,
  opts: {
    to: string | undefined;
    vendorName: string;
    invitedByName: string | null;
    token: string;
    expiresAt: string;
    /** The first send or an owner's re-send (AECI-927). Same template, two entries. */
    notification?: 'vendor-seat-invite' | 'vendor-seat-invite-resend';
  },
): Promise<EmailOutcome> {
  const name = opts.vendorName.trim() || 'a vendor';
  const link = seatInviteUrl(c.env, opts.token);
  // No link, no email. Mailing "you have been invited" with no way to act on it
  // is worse than silence — it strands the recipient with a claim they cannot
  // verify and no next step.
  if (!link) return Promise.resolve('skipped');

  const inviter = opts.invitedByName?.trim();
  const opening = inviter
    ? `${inviter} invited you to help manage ${name} on AEC Integrations.`
    : `You have been invited to help manage ${name} on AEC Integrations.`;
  const openingHtml = inviter
    ? `${escapeHtml(inviter)} invited you to help manage <strong>${escapeHtml(name)}</strong> on AEC Integrations.`
    : `You have been invited to help manage <strong>${escapeHtml(name)}</strong> on AEC Integrations.`;

  const capabilities =
    'A seat lets you edit the company profile, keep product details current, and add integration attestations.';
  const binding = `The invite is tied to ${opts.to ?? 'this address'}. Sign in with that address to accept it.`;
  const expiry = `This link expires on ${new Date(opts.expiresAt).toUTCString()}.`;

  const shared = (tag: LinkTagger) => ({
    preheader: opening,
    heading: `You're invited to manage ${name}`,
    cta: { label: 'Accept your invite', url: tag(link) },
    note: expiry,
  });

  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: opts.notification ?? 'vendor-seat-invite',
    subject: `You're invited to manage ${name} on AEC Integrations`,
    render: (tag) =>
      houseBody(
        shared(tag),
        [opening, capabilities, binding],
        [openingHtml, capabilities, escapeHtml(binding)],
      ),
  });
}

/**
 * Adapter for the `POST /api/vendor/seats/invites` send seam (AECI-664) — the
 * `sendClaimDecisionEmail` shape. Drops the `EmailOutcome`: the handler fires
 * this through `waitUntil` after the batch has already committed and never reads
 * the result, because a send failure must not un-create a committed invite (the
 * owner can revoke and re-send, and the roster shows it pending either way).
 *
 * Typed structurally so this file doesn't import the route's seam type; the
 * assignability is enforced where it is wired (`index.ts`).
 */
export async function sendSeatInvite(
  c: EmailContext,
  opts: {
    to: string;
    vendorName: string;
    invitedByName: string | null;
    token: string;
    expiresAt: string;
    notification: 'vendor-seat-invite' | 'vendor-seat-invite-resend';
  },
): Promise<void> {
  await sendVendorSeatInviteEmail(c, opts);
}

/**
 * Why the SYSTEM declined a claim (AECI-1420). Only these reasons are ever mailed:
 * each is a fact about the recipient's own account, never something a reviewer typed.
 *
 *   - `other_vendor`: the address already holds a seat on another company. One account
 *     belongs to one company (`STAGE_2_SPEC.md` §8.3), so it names that company and
 *     says to claim from a different work address.
 *   - `already_admin`: the address is an AEC Integrations staff account, which cannot
 *     hold a vendor seat.
 */
export type ClaimRejectionReason =
  | { kind: 'other_vendor'; otherVendorName: string }
  | { kind: 'already_admin' };

/**
 * The per-address, per-day ledger key of the AUTOMATIC `claim-rejected` at submit
 * (AECI-1420). The claim form is anonymous and the address is typed, so a stranger
 * could otherwise make us mail a seat holder once per submit. The key holds the
 * address's hash, never the address (AECI-1203). An AECi or owner decision carries no
 * key: a person decides it, once per claim.
 */
export async function claimAutoRejectedDedupeKey(
  email: string,
  now: Date = new Date(),
): Promise<string> {
  return `claim-rejected-auto:${await recipientHash(email)}:${now.toISOString().slice(0, 10)}`;
}

/**
 * §9 "Claim rejected" (`STAGE_2_VENDOR_PORTAL_SPEC.md` / AECI-528). The email NEVER
 * carries the reviewer's reason: that `reason` is an INTERNAL audit note, recorded in
 * the `audit_log` (admin-visible) and never echoed to the claimant, so nothing a
 * reviewer types can leak. A hand decision (AECi's reject, an owner's decline) tells
 * the claimant only that the claim wasn't approved, and invites them to resubmit.
 * Recipient is `submitter_email`; absent → skip.
 *
 * **The reasoned variant (AECI-1420).** When the system declines a
 * claim because the address already holds a seat on another company, or is a staff
 * account, the email says so: `reason` is a {@link ClaimRejectionReason}, a fact about
 * the recipient's own account, never a reviewer's words. It goes to the address that
 * holds the seat, so it tells nobody anything they do not already know. The subject is
 * the same for every variant.
 *
 * **It carries NO CTA, deliberately.** The Forest button is the layout's one action,
 * and a rejection has no action to offer that the §9 AC permits: a "Submit a new claim"
 * button would press harder than the copy, which only says resubmission is welcome.
 * A layout with no `cta` renders no button and no paste-able URL, which is the whole
 * shape of this email — heading, two blocks, nothing to click.
 *
 * The reviewer's `reason` never gets a `note` slot either.
 */
export function sendClaimRejectedEmail(
  c: EmailContext,
  opts: {
    to: string | undefined;
    vendorName: string;
    /** The system reason (AECI-1420). Absent for every hand decision. */
    reason?: ClaimRejectionReason;
  } & SendDedupe,
): Promise<EmailOutcome> {
  const name = opts.vendorName.trim() || 'this vendor';
  const shared = {
    preheader: `We reviewed your claim for ${name}.`,
    heading: `Your claim for ${name} was not approved`,
  };

  // AECI-1420: both reasoned variants go at submit to a typed, unverified address,
  // so they carry the same ignore line the receipt does, worded for a rejection.
  const notYou =
    'If you did not send this, you can ignore this email. Nothing changed on any account.';
  let blocks: string[];
  let htmlBlocks: string[];
  if (opts.reason?.kind === 'other_vendor') {
    const other = opts.reason.otherVendorName.trim() || 'another company';
    const opening = `Your address already manages ${other} on AEC Integrations. One account belongs to one company, so this request to manage ${name} was declined automatically.`;
    const openingHtml = `Your address already manages <strong>${escapeHtml(other)}</strong> on AEC Integrations. One account belongs to one company, so this request to manage <strong>${escapeHtml(name)}</strong> was declined automatically.`;
    const next = `To manage ${name} as well, send the request from a different work address.`;
    blocks = [opening, next, notYou];
    htmlBlocks = [openingHtml, escapeHtml(next), escapeHtml(notYou)];
  } else if (opts.reason?.kind === 'already_admin') {
    const opening = `Your address is an AEC Integrations staff account. A staff account cannot hold a vendor seat, so this request to manage ${name} was declined automatically.`;
    const openingHtml = `Your address is an AEC Integrations staff account. A staff account cannot hold a vendor seat, so this request to manage <strong>${escapeHtml(name)}</strong> was declined automatically.`;
    const next = `To manage ${name}, send the request from a different work address.`;
    blocks = [opening, next, notYou];
    htmlBlocks = [openingHtml, escapeHtml(next), escapeHtml(notYou)];
  } else {
    const resubmit =
      "If you represent this vendor, you're welcome to submit a new claim with more detail.";
    const opening = `Thank you for your claim for ${name}. After review, we weren't able to approve it.`;
    const openingHtml = `Thank you for your claim for <strong>${escapeHtml(name)}</strong>. After review, we weren't able to approve it.`;
    blocks = [opening, resubmit];
    htmlBlocks = [openingHtml, resubmit];
  }

  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'claim-rejected',
    subject: `Your claim for ${name} was not approved`,
    render: () => houseBody(shared, blocks, htmlBlocks),
    ...(opts.dedupeKey ? { dedupeKey: opts.dedupeKey } : {}),
    ...(opts.entity ? { entity: opts.entity } : {}),
  });
}

/**
 * Adapter for the claim decision-email seams (`SendClaimDecisionEmail` in
 * `routes/admin-claims.ts`, AECI-519/528; the owner decline and the Accept guard in
 * `routes/vendor-seat-claims.ts`; the submit-time reject in `routes/requests.ts`,
 * AECI-1420). Routes a committed decision to the right template and drops the
 * `EmailOutcome` (the handler fires this via `waitUntil` and never reads the result).
 * Typed structurally so this file doesn't import the route's seam type; the
 * assignability to that type is enforced where it's wired (`index.ts`).
 */
export async function sendClaimDecisionEmail(
  c: EmailContext,
  input: {
    decision: 'approved' | 'rejected';
    to: string;
    targetName: string;
    /** The granted vendor's company name (AECI-1367). Set on approve. */
    vendorName?: string;
    identityOutcome?: 'linked' | 'invited';
    /** A SYSTEM reject's reason (AECI-1420). Never the reviewer's typed reason. */
    reason?: ClaimRejectionReason;
  } & SendDedupe,
): Promise<void> {
  if (input.decision === 'approved') {
    await sendClaimApprovedEmail(c, {
      to: input.to,
      // The approval names the vendor the seat belongs to. The claimed target's name
      // is the fallback for a caller that does not pass it.
      vendorName: input.vendorName?.trim() || input.targetName,
      invited: input.identityOutcome === 'invited',
    });
  } else {
    // The email never carries the reviewer's reason: that is an internal audit note
    // and is never passed here. Only a system reason is mailed (see
    // `sendClaimRejectedEmail`).
    await sendClaimRejectedEmail(c, {
      to: input.to,
      vendorName: input.targetName,
      ...(input.reason ? { reason: input.reason } : {}),
      ...(input.dedupeKey ? { dedupeKey: input.dedupeKey } : {}),
      ...(input.entity ? { entity: input.entity } : {}),
    });
  }
}

// ─── Attestation digests (§7.2 — AECI-302, digest since AECI-1204) ────────────
// Sent by `lib/attestation-notify.ts` after the daily sweep. ONE email per unmuted
// vendor seat per day, listing every due finding for that seat's vendor, and ONE
// ops digest per day to `SUPPORT_EMAIL`. One email per finding would flood the
// Resend account that also sends sign-in links.
//
// Copy discipline (§6): never imply that attesting affects ranking or placement,
// never promise how fast a change appears, treat "Verified" strictly as an account
// status, and never quote an attestation note (AECI-1139: an email can be
// forwarded, and no note is public).

/** One due finding as the vendor digest describes it. Product names and slugs are
 *  the snapshot the detector captured, not a live read. */
export interface AttestationDigestFinding {
  detector: AttestationDetector;
  /** The `data_object` name, e.g. "RFIs". */
  dataObject: string;
  /** The endpoint the recipient's vendor owns. */
  product: string;
  /** The other endpoint. */
  counterpart: string;
  /** `integrations.mechanism_name`, when the row has one. */
  mechanismName: string | null;
  /** Both endpoint slugs, for the canonical pair link. */
  pairSlugs: readonly [string, string];
}

/** Most findings the vendor digest lists. The rest are counted and left to the
 *  portal's Messages list, which holds every one of them. */
export const DIGEST_LIST_LIMIT = 25;

/** " through Procore Connector", or nothing when the mechanism is unnamed. */
function viaMechanism(name: string | null): string {
  const trimmed = name?.trim();
  return trimmed ? ` through ${trimmed}` : '';
}

/**
 * The per-detector title and ask. These carry the substance of the four retired
 * per-finding templates (`attestation-silent-counterparty`, `-open-conflict`,
 * `-stale-version`, `-claim-denied`), cut to one line each:
 *
 * - silent-counterparty says plainly that silence renders as silence
 *   (`STAGE_2_SPEC.md` §8.1(4)), so the nudge informs rather than coerces.
 * - open-conflict is non-accusatory: a difference in description, not a defect.
 * - stale-version asks two ways, because "withdraw" is a legitimate answer. It
 *   does not ask for product versions: no vendor can create one yet (AECI-1263).
 * - claim-denied states that the flow stays listed as unverified until AECi acts.
 */
function digestItem(f: AttestationDigestFinding): { title: string; ask: string } {
  switch (f.detector) {
    case 'silent-counterparty':
      return {
        title: `${f.counterpart} confirmed ${f.dataObject} with ${f.product}`,
        ask: 'Confirm it if it is accurate, or record your own position. Until both sides confirm, we show it as reported by one company only.',
      };
    case 'open-conflict':
      return {
        title: `You and ${f.counterpart} describe ${f.dataObject} differently`,
        ask: 'If your position has changed, update it. If not, no action is needed. We show the difference rather than picking a side.',
      };
    case 'stale-version':
      return {
        title: `Re-confirm your ${f.dataObject} record for ${f.product}`,
        ask: 'Re-confirm it, or withdraw it if it no longer holds. Either is a good answer.',
      };
    case 'claim-denied':
      return {
        title: `${f.counterpart} says ${f.dataObject} does not move to ${f.product}`,
        ask: 'If you disagree, record your own position. If you agree, no action is needed. Until we act, the flow stays listed as unverified.',
      };
  }
}

/** The §15.8 digest line, "{N} discussions have new messages" (AECI-1952 renamed it from conversations). `null` at zero. */
export function unreadThreadsLine(n: number): string | null {
  if (n <= 0) return null;
  return n === 1 ? '1 discussion has new messages' : `${n} discussions have new messages`;
}

/** The AECI-1942 digest line, "{N} change requests are waiting for your answer": open
 *  owner-routed field contests on the seat's company. `null` at zero. */
export function openContestsLine(n: number): string | null {
  if (n <= 0) return null;
  return n === 1
    ? '1 change request is waiting for your answer'
    : `${n} change requests are waiting for your answer`;
}

/** The AECI-2229 digest line, "{N} data flow reports are waiting for your answer": open
 *  owner-routed Sync Service data flow reports on the seat's company (§11e.7). `null`
 *  at zero. */
export function openPairReportsLine(n: number): string | null {
  if (n <= 0) return null;
  return n === 1
    ? '1 data flow report is waiting for your answer'
    : `${n} data flow reports are waiting for your answer`;
}

/**
 * The vendor nudge digest (`attestation-digest`, AECI-1204): every due finding for
 * one vendor, to one seat, once a day.
 *
 * - **House layout.** One section per finding (title, the integration, what to do,
 *   the pair page), up to {@link DIGEST_LIST_LIMIT}, then a count of the rest. The
 *   single Forest CTA is the vendor portal, where every finding is listed.
 * - **One-click mute.** With a token and `PUBLIC_SITE_URL`, the footer links to the
 *   `/notifications/mute` confirm page, and the headers carry an RFC 8058 one-click
 *   `List-Unsubscribe` that POSTs `/api/notifications/nudges/mute?token=`. A send
 *   with that header never blind-copies the operator (see `sendTransactionalEmail`),
 *   and this template passes no `operatorCopy`, so the operator gets no copy.
 * - **Dedupe.** The caller passes `attestation-digest:{vendorId}:{profileId}:{day}`,
 *   so a same-day replay is a `duplicate` with no Resend call.
 * - **Unread threads (AECI-1537, §15.8).** `unreadThreads` adds one line counting the
 *   seat's private row threads with a message it has not read. With no findings,
 *   that line is the subject and heading. It never quotes a message.
 * - **Open change requests (AECI-1942, §11b.8).** `openContests` adds one line
 *   counting the field contests other vendors filed on integrations the seat's
 *   company owns, still open and waiting for its answer. With no findings it leads,
 *   ahead of the thread line, because the 30-day answer window runs against it.
 * - **Open data flow reports (AECI-2229, §11e.7).** `openPairReports` adds one line
 *   counting the Sync Service data flow reports routed to the seat's company, still
 *   open. They sit under their own Messages section, so they get their own line. With
 *   no findings it leads after the contest line and ahead of the thread line.
 */
export function sendAttestationDigestEmail(
  c: EmailContext,
  opts: {
    to: string;
    vendorId: string;
    vendorName: string | null;
    findings: readonly AttestationDigestFinding[];
    /** Private row threads with a message this seat has not read (§15.8). */
    unreadThreads?: number;
    /** Open owner-routed field contests waiting for this company (AECI-1942). */
    openContests?: number;
    /** Open owner-routed Sync Service data flow reports for this company (AECI-2229). */
    openPairReports?: number;
    muteToken: string | null;
    dedupeKey: string;
  },
): Promise<EmailOutcome> {
  const company = opts.vendorName?.trim() || 'your company';
  const total = opts.findings.length;
  const threads = opts.unreadThreads ?? 0;
  const threadLine = unreadThreadsLine(threads);
  const contestLine = openContestsLine(opts.openContests ?? 0);
  const pairReportLine = openPairReportsLine(opts.openPairReports ?? 0);
  const listed = opts.findings.slice(0, DIGEST_LIST_LIMIT);
  const rest = total - listed.length;
  const portal = portalUrl(c.env);
  const base = siteUrl(c.env);
  const token = opts.muteToken;
  const mutePage =
    base && token ? `${base}/notifications/mute?token=${encodeURIComponent(token)}` : null;
  const oneClick =
    base && token
      ? `${base}/api/notifications/nudges/mute?token=${encodeURIComponent(token)}`
      : null;

  const first = listed[0] ? digestItem(listed[0]) : null;
  // A digest can carry the contest line (AECI-1942), the data flow report line
  // (AECI-2229) or the thread line (§15.8) with no finding. It then leads with the
  // first of them it has, in that order: the two carry a 30-day answer window.
  const leadLine = total === 0 ? (contestLine ?? pairReportLine ?? threadLine) : null;
  const subject = leadLine
    ? leadLine
    : total === 1 && first
      ? first.title
      : `${total} integration records for ${company} need a look`;
  const heading = leadLine
    ? leadLine
    : total === 1
      ? 'One integration record needs a look'
      : `${total} integration records need a look`;
  const lead =
    leadLine === null
      ? `Here is what we noticed on the integrations listed for ${company}. Each item says what we saw and what you can do about it.`
      : leadLine === contestLine
        ? `Other vendors have asked ${company} to change details of integrations it maintains. Accept or decline each one under Change requests in Messages on your vendor portal.`
        : leadLine === pairReportLine
          ? `Other vendors have reported a wrong data flow on integrations ${company} maintains. Accept or decline each one under Data flow reports you received in Messages on your vendor portal.`
          : `The other company on an integration listed for ${company} has written to you. Read and reply in your vendor portal.`;
  const contestText =
    contestLine && leadLine !== contestLine
      ? `${contestLine}. Answer each one under Change requests in Messages on your vendor portal.`
      : null;
  const pairReportText =
    pairReportLine && leadLine !== pairReportLine
      ? `${pairReportLine}. Answer each one under Data flow reports you received in Messages on your vendor portal.`
      : null;
  // The line never quotes a message: an email can be forwarded, and a thread is
  // private to the two companies (§15.3).
  const threadText =
    threadLine && leadLine !== threadLine
      ? `${threadLine}. Your vendor portal shows each one.`
      : null;
  const extraTexts = [contestText, pairReportText, threadText].filter(
    (t): t is string => t !== null,
  );

  const sections = (link: LinkTagger) =>
    listed.map((f) => {
      const item = digestItem(f);
      const pair = pairUrl(c.env, f.pairSlugs[0], f.pairSlugs[1]);
      const rows: Array<readonly [string, string]> = [
        ['Integration', `${f.product} and ${f.counterpart}${viaMechanism(f.mechanismName)}`],
        ['What to do', item.ask],
      ];
      if (pair) rows.push(['How it reads now', link(pair)]);
      return { heading: item.title, rows };
    });

  const restText =
    rest > 0
      ? `And ${rest} more ${rest === 1 ? 'record' : 'records'}. Your vendor portal lists every one.`
      : null;
  const note = `You get this daily reminder email because you hold a seat for ${company} on AEC Integrations. Muting it affects your seat only. Seat invites, claim decisions and plan notices still arrive.`;

  // The mute page is an opt-out, so it is never tagged (`link-tag.ts`).
  const shared = (link: LinkTagger) => ({
    preheader: leadLine ? leadLine : first && total === 1 ? first.title : lead,
    heading,
    sections: sections(link),
    ...(portal ? { cta: { label: 'Open your vendor portal', url: link(portal) } } : {}),
    note,
    ...(mutePage ? { noteLink: { label: 'Mute the daily reminder email', url: mutePage } } : {}),
  });

  const headers: Record<string, string> = {};
  if (oneClick) {
    headers['List-Unsubscribe'] = `<${oneClick}>`;
    headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }

  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'attestation-digest',
    subject,
    render: (link) =>
      houseBody(
        shared(link),
        [lead, ...(restText ? [restText] : []), ...extraTexts],
        [
          escapeHtml(lead),
          ...(restText ? [escapeHtml(restText)] : []),
          ...extraTexts.map((t) => escapeHtml(t)),
        ],
      ),
    ...(oneClick ? { headers } : {}),
    dedupeKey: opts.dedupeKey,
    entity: { type: 'vendor', id: opts.vendorId },
  });
}

/** One ops-routed finding as the ops digest lists it. */
export interface AttestationOpsDigestFinding {
  detector: 'claim-denied' | 'open-conflict';
  dataObject: string;
  productA: string;
  productB: string;
  mechanismName: string | null;
  claimId: string;
  integrationId: string;
  pairSlugs: readonly [string, string];
}

/**
 * The AECi-facing half of the sweep (`attestation-ops-digest`, AECI-1204): every
 * ops-routed finding of the day, in ONE email per `SUPPORT_EMAIL` address. It
 * replaced `attestation-ops-alert`, which sent one email per finding.
 *
 * Two detectors route here, and each section names its own:
 *
 * - `claim-denied`: every voting vendor denies a claim. It then computes
 *   `unverified`, which looks the same as "nobody voted" on every surface, so
 *   without this mail the correction is lost. The counterparty vendor is told in its
 *   own digest.
 * - `open-conflict`: two vendors have disagreed past the threshold. Both are told
 *   in their own digests.
 *
 * No CTA, and no display cap: the action happens in the review app, and an ops row
 * that is not listed here is seen nowhere else. The caller passes
 * `attestation-ops-digest:{day}:{recipient hash}`.
 */
export function sendAttestationOpsDigestEmail(
  c: EmailContext,
  opts: {
    to: string;
    findings: readonly AttestationOpsDigestFinding[];
    dedupeKey: string;
  },
): Promise<EmailOutcome> {
  const total = opts.findings.length;
  const denied = opts.findings.filter((f) => f.detector === 'claim-denied').length;
  const conflicts = total - denied;
  const intro =
    'Today’s attestation findings that need AECi. A denied claim renders as unverified and is invisible on the site until someone corrects the curation. A standing conflict means two vendors still disagree past the notification threshold. Each vendor involved was told in its own digest.';

  const sections = (link: LinkTagger) =>
    opts.findings.map((f) => {
      const pair = pairUrl(c.env, f.pairSlugs[0], f.pairSlugs[1]);
      return {
        heading: `${f.detector === 'claim-denied' ? 'Vendor denied a claim' : 'Unresolved vendor conflict'}: ${f.dataObject} (${f.productA} / ${f.productB})`,
        rows: [
          ['Detector', f.detector],
          ['Mechanism', f.mechanismName?.trim() || '(unnamed)'],
          ['Claim', f.claimId],
          ['Integration', f.integrationId],
          ['Pair page', pair ? link(pair) : '(no PUBLIC_SITE_URL)'],
        ] as const,
      };
    });

  const heading = `Attestation findings: ${denied} denied, ${conflicts} in conflict`;
  const shared = (link: LinkTagger) => ({
    preheader: `${total} attestation ${total === 1 ? 'finding needs' : 'findings need'} AECi.`,
    heading,
    sections: sections(link),
  });

  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'attestation-ops-digest',
    subject: `[AECi] ${heading}`,
    render: (link) => houseBody(shared(link), [intro], [escapeHtml(intro)]),
    dedupeKey: opts.dedupeKey,
  });
}

// ─── Legal change notices (AECI-1620) ────────────────────────────────────────

/**
 * The closing line of a change notice (AECI-1620 scope, item 7):
 *
 *   - `vendor-terms`: Vendor Terms, no acceptance needed. Continued use binds.
 *   - `vendor-terms-accept`: Vendor Terms that need an owner seat's acceptance (Vendor
 *     Terms 1.3 "Changes to these terms"). Adds the portal button.
 *   - `managed-binds`: a Managed plan version with no acceptance, and the acceptance case
 *     for every company that is not on a live monthly card subscription.
 *   - `vendor-policy`: a Listing Accuracy Policy or Review Guidelines version (AECI-1969,
 *     ruling 54). The Vendor Terms incorporate both, so it restates their change clause:
 *     continued use binds, and a company that does not agree gives up its claim.
 *   - `managed-monthly-accept`: a Managed plan version that needs acceptance, to a company
 *     with a live monthly card subscription. Adds the portal button. It says nothing about
 *     what happens without an acceptance: that sentence of the agreement is being rewritten.
 *
 * AECI-1637, to an account holder (`legal-account-change`), each restating the Terms of
 * Service "Changes to these terms" or the Privacy Policy:
 *
 *   - `reader-terms`: a Terms version with no acceptance. Continued use binds.
 *   - `reader-terms-accept`: a Terms version that reduces a reader's rights. It applies to
 *     the account only once they tick the box their next sign-in shows (ruling 53). Never
 *     on continued use alone.
 *   - `reader-privacy`: a Privacy Policy version. It applies from its date.
 */
export type LegalTermsChangeClosing =
  | 'vendor-terms'
  | 'vendor-terms-accept'
  | 'vendor-policy'
  | 'managed-binds'
  | 'managed-monthly-accept'
  | 'reader-terms'
  | 'reader-terms-accept'
  | 'reader-privacy';

/** Whether a closing is one of an account notice (`legal-account-change`, AECI-1637). */
export function isReaderLegalClosing(closing: LegalTermsChangeClosing): boolean {
  return closing.startsWith('reader-');
}

/** What `legal-terms-change` (and `legal-account-change`) needs for one recipient. */
export interface LegalTermsChangeSubject {
  to: string;
  document: LegalPublishableDocument;
  version: string;
  /** `YYYY-MM-DD`, the day it takes effect (12:00 UTC). */
  effectiveDay: string;
  /** The published bullets, plain text. Escaped here. */
  summary: readonly string[];
  closing: LegalTermsChangeClosing;
  /**
   * AECI-2234: the document's first version in force (`legalNoticeIsFirstInForce`). There
   * is no current or earlier version, only a draft that was never in force, so the lead
   * says it is the first and no line names a current or earlier version. Absent: false.
   */
  firstInForce?: boolean;
  /** The row's `expedited_reason`. Only a Vendor Terms or (AECI-1969) policy version
   *  carries one. */
  expeditedReason: LegalExpeditedReason | null;
  /** The company's portal is `/vendor/{slug}`. Null falls back to `/vendor`. */
  vendorSlug: string | null;
  /**
   * `managed-monthly-accept` only: the company also holds subscriptions that are not
   * monthly card ones (annual, invoice, complimentary, a grant). Adds one sentence after the
   * acceptance ask saying the version applies to those from the next renewal or purchase.
   */
  otherSubscriptions?: boolean;
  /** The published PDF, already checked against its hash, as base64. */
  pdfBase64: string;
  dedupeKey: string;
  entity: LedgerEntity;
}

/** `aeci-<slug>-v<version>.pdf`, the attachment's file name. */
export function legalNoticeAttachmentName(
  document: LegalPublishableDocument,
  version: string,
): string {
  return `aeci-${LEGAL_DOCUMENT_SLUGS[document]}-v${version}.pdf`;
}

const LEGAL_EXPEDITED_SENTENCE: Record<LegalExpeditedReason, string> = {
  law: 'This version takes effect in less than 30 days because the law requires the change.',
  error: 'This version takes effect in less than 30 days because it corrects an error.',
};

/**
 * The closing line per case. Each one restates the agreement; none goes past it. For a
 * first version in force (AECI-2234) the two accept cases drop their earlier-version
 * sentence: there is no earlier version in force.
 */
function legalClosingLine(
  closing: LegalTermsChangeClosing,
  version: string,
  date: string,
  firstInForce: boolean,
): string {
  switch (closing) {
    case 'vendor-terms':
      return `If you keep using the portal after ${date}, the new version applies to your company. If you do not agree, give up your claim before that date.`;
    case 'vendor-policy':
      return `The Vendor Terms make this policy part of your company's agreement with us. If you keep using the portal after ${date}, the new version applies to your company. If you do not agree, give up your claim before that date.`;
    case 'vendor-terms-accept':
      return firstInForce
        ? `This change needs your acceptance. An owner seat at your company will be asked to accept version ${version} in the vendor portal.`
        : `This change needs your acceptance. An owner seat at your company will be asked to accept version ${version} in the vendor portal. Until an owner seat accepts, the earlier version applies to your company.`;
    case 'managed-monthly-accept':
      return `For this change we ask an owner seat at your company to accept version ${version} in the vendor portal.`;
    case 'managed-binds':
      return 'It applies from your next renewal or your next purchase, whichever comes first.';
    case 'reader-terms':
      return `If you keep using the service after ${date}, the new version applies to you.`;
    case 'reader-terms-accept':
      return firstInForce
        ? `Because this change reduces your rights, it applies to your account only after you accept it. The next time you sign in, we will ask you to tick a box to accept it. It never applies to a claim that arose before ${date}.`
        : `Because this change reduces your rights, it applies to your account only after you accept it. The next time you sign in, we will ask you to tick a box to accept it. Until you do, the earlier version applies. It never applies to a claim that arose before ${date}.`;
    case 'reader-privacy':
      return `The new version applies from ${date}.`;
  }
}

/** A bullet list block: `- item` lines in text, a `<ul>` in HTML. Items are escaped. */
function bulletBlock(items: readonly string[]): { text: string; html: string } {
  return {
    text: items.map((item) => `- ${item}`).join('\n'),
    html:
      '<ul style="margin:0;padding-left:20px">' +
      items.map((item) => `<li style="margin:0 0 6px">${escapeHtml(item)}</li>`).join('') +
      '</ul>',
  };
}

/**
 * `legal-terms-change` (AECI-1620, counsel Q3): the change notice for a published version
 * of the Vendor Terms or the Managed Plan Agreement, and since AECI-1969 (ruling 54) of the
 * Listing Accuracy Policy or the Review Guidelines, which the Vendor Terms incorporate. Both agreements' "Changes" sections
 * promise four things, so this always carries all four: the version and its effective
 * date, the summary of every material change, the absolute link to that fixed version,
 * and the PDF attached. The consumer (`lib/legal-notice.ts`) refuses to call it without a
 * site URL or a PDF that matches its published hash.
 *
 * Not pausable and no unsubscribe: it is a legal notice. It passes no `operatorCopy`, so
 * the attachment-bearing send copies no one. Replies go to `SUPPORT_EMAIL`.
 *
 * AECI-1637: a `reader-*` closing is the account notice of a Terms of Service or Privacy
 * Policy version, sent and ledgered as `legal-account-change`. It carries the same four
 * things, an account holder's note, and no portal button.
 *
 * AECI-2234: `firstInForce` swaps the lead's "Until then the current version applies" for
 * "It is the first version of the {title} to take effect", and drops the accept closings'
 * earlier-version sentence.
 */
export function sendLegalTermsChangeEmail(
  c: EmailContext,
  opts: LegalTermsChangeSubject,
): Promise<EmailOutcome> {
  const title = LEGAL_DOCUMENT_TITLES[opts.document];
  const date = formatLongDay(opts.effectiveDay);
  const site = siteUrl(c.env);
  const versionUrl = site ? `${site}${legalVersionPagePath(opts.document, opts.version)}` : null;
  const portal = site
    ? opts.vendorSlug
      ? `${site}/vendor/${encodeURIComponent(opts.vendorSlug)}`
      : `${site}/vendor`
    : null;
  const support = c.env.SUPPORT_EMAIL?.trim();

  const subject = `Version ${opts.version} of the ${title} takes effect on ${date}`;
  const heading = `A new version of the ${title}`;
  const firstInForce = opts.firstInForce === true;
  // AECI-2234: a first version has no current version to apply until then.
  const lead = firstInForce
    ? `Version ${opts.version} of the AEC Integrations ${title} takes effect on ${date}. It is the first version of the ${title} to take effect.`
    : `Version ${opts.version} of the AEC Integrations ${title} takes effect on ${date}. Until then the current version applies.`;
  const changes = 'What changes:';
  const bullets = bulletBlock(opts.summary);
  const pdf = 'A PDF copy is attached so you can save it.';
  const expedited =
    legalDocumentMayBeExpedited(opts.document) && opts.expeditedReason
      ? LEGAL_EXPEDITED_SENTENCE[opts.expeditedReason]
      : null;
  const closing = legalClosingLine(opts.closing, opts.version, date, firstInForce);
  const askToAccept =
    opts.closing === 'vendor-terms-accept' || opts.closing === 'managed-monthly-accept';
  const reader = isReaderLegalClosing(opts.closing);
  const note = reader
    ? 'You are receiving this notice because you have an account on AEC Integrations. It is a legal notice, so it has no unsubscribe link. Reply to this email with any question.'
    : opts.closing === 'vendor-policy'
      ? "You are receiving this notice because the Vendor Terms that cover your company's account on AEC Integrations include this policy. It is a legal notice, so it has no unsubscribe link. Reply to this email with any question."
      : "You are receiving this notice because this agreement covers your company's account on AEC Integrations. It is a legal notice, so it has no unsubscribe link. Reply to this email with any question.";

  const render = (link: LinkTagger): EmailContent => {
    const text = [lead, changes, bullets.text];
    const html = [escapeHtml(lead), escapeHtml(changes), bullets.html];
    if (versionUrl) {
      const tagged = link(versionUrl);
      text.push(`Read version ${opts.version}: ${tagged}`);
      html.push(inlineLink(tagged, `Read version ${opts.version}`));
    }
    const others =
      opts.closing === 'managed-monthly-accept' && opts.otherSubscriptions
        ? 'For your other subscriptions it applies from your next renewal or your next purchase, whichever comes first.'
        : null;
    const tail = [pdf, ...(expedited ? [expedited] : []), closing, ...(others ? [others] : [])];
    text.push(...tail);
    html.push(...tail.map(escapeHtml));
    return houseBody(
      {
        preheader: lead,
        heading,
        note,
        ...(askToAccept && portal
          ? { cta: { label: 'Open the vendor portal', url: link(portal) } }
          : {}),
      },
      text,
      html,
    );
  };

  return sendTransactionalEmail(c, {
    to: opts.to,
    template: reader ? 'legal-account-change' : 'legal-terms-change',
    subject,
    render,
    attachments: [
      {
        filename: legalNoticeAttachmentName(opts.document, opts.version),
        content: opts.pdfBase64,
        contentType: PDF_CONTENT_TYPE,
      },
    ],
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
    ...(support ? { replyTo: support } : {}),
  });
}

// ─── The day the first versions take effect (AECI-1870) ──────────────────────

/** One document of the day-of notice: the first in-force version that took effect. */
export interface LegalFirstEffectiveDocument {
  document: LegalPublishableDocument;
  version: string;
}

/** What `legal-first-effective` needs for one account. */
export interface LegalFirstEffectiveSubject {
  to: string;
  /** `YYYY-MM-DD`, the day the versions took effect (12:00 UTC). */
  effectiveDay: string;
  /** Every document whose first in-force version took effect at that moment. */
  documents: readonly LegalFirstEffectiveDocument[];
  /**
   * The account is an owner seat of a vendor. With the Vendor Terms in `documents`, it
   * gets the line about the portal's acceptance screen (AECI-1677).
   */
  ownerSeat: boolean;
  dedupeKey: string;
  entity: LedgerEntity;
}

/** The order the list names the documents in: the reader documents, then the vendor ones. */
const LEGAL_FIRST_EFFECTIVE_ORDER: readonly LegalPublishableDocument[] = [
  'terms',
  'privacy',
  'vendor_terms',
  'managed_plan',
  'listing_accuracy',
  'review_guidelines',
];

/** The closing for an account with nothing to accept (ruling 69, item 3). */
const LEGAL_FIRST_EFFECTIVE_NOTHING_TO_DO =
  'There is nothing you need to do. If a later version reduces your rights, we will ask you to accept it the next time you sign in.';

/**
 * The plain-text and HTML blocks of the day-of notice (ruling 69, the approved copy).
 * Exported so a spec and the operator's render check read the exact words. Every URL in
 * the HTML must already be tagged, so `link` is applied here.
 */
export function legalFirstEffectiveBlocks(
  opts: Pick<LegalFirstEffectiveSubject, 'effectiveDay' | 'documents' | 'ownerSeat'>,
  site: string | null,
  link: LinkTagger = (url) => url,
): { text: string[]; html: string[] } {
  const date = formatLongDay(opts.effectiveDay);
  const lead = `At 12:00 UTC on ${date}, the first in-force versions of our legal documents took effect. Before today each was published as a draft.`;
  const ordered = [...opts.documents].sort(
    (a, b) =>
      LEGAL_FIRST_EFFECTIVE_ORDER.indexOf(a.document) -
      LEGAL_FIRST_EFFECTIVE_ORDER.indexOf(b.document),
  );
  const lines = ordered.map((d) => {
    const title = LEGAL_DOCUMENT_TITLES[d.document];
    const rest = `, version ${d.version}, in force from ${date}.`;
    const url = site ? link(`${site}/legal/${LEGAL_DOCUMENT_SLUGS[d.document]}`) : null;
    return {
      text: url ? `- ${title}${rest} ${url}` : `- ${title}${rest}`,
      html: `<li style="margin:0 0 6px">${url ? inlineLink(url, title) : escapeHtml(title)}${escapeHtml(rest)}</li>`,
    };
  });
  const list = {
    text: lines.map((l) => l.text).join('\n'),
    html: `<ul style="margin:0;padding-left:20px">${lines.map((l) => l.html).join('')}</ul>`,
  };
  const askOwner =
    opts.ownerSeat && opts.documents.some((d) => d.document === 'vendor_terms')
      ? [
          'The next time you sign in to the vendor portal, it will ask an owner seat to accept the Vendor Terms. Your listing stays claimed while it waits.',
          'Apart from that, there is nothing you need to do. If a later version reduces your rights, we will ask you to accept it the next time you sign in.',
        ]
      : [LEGAL_FIRST_EFFECTIVE_NOTHING_TO_DO];
  return {
    text: [lead, list.text, ...askOwner],
    html: [escapeHtml(lead), list.html, ...askOwner.map(escapeHtml)],
  };
}

/** The subject and heading of the day-of notice (ruling 69). */
export const LEGAL_FIRST_EFFECTIVE_SUBJECT = 'Our legal documents are now in force';

/**
 * `legal-first-effective` (AECI-1870, counsel Q60, ruling 28, ruling 69): the short notice
 * on the day the first in-force versions of the legal documents take effect. One per
 * account per effective moment, listing every document whose first in-force version took
 * effect then, each linked to its page. An owner seat gets one more line when the Vendor
 * Terms are in the list, because the portal's acceptance screen will ask it to accept
 * them. A service email: no unsubscribe, no marketing mute, no attachment, not pausable.
 * Replies go to `SUPPORT_EMAIL`. The consumer (`lib/legal-first-effective-notice.ts`)
 * refuses to call it before the moment or without a site URL.
 */
export function sendLegalFirstEffectiveEmail(
  c: EmailContext,
  opts: LegalFirstEffectiveSubject,
): Promise<EmailOutcome> {
  const site = siteUrl(c.env);
  const support = c.env.SUPPORT_EMAIL?.trim();
  const date = formatLongDay(opts.effectiveDay);
  const render = (link: LinkTagger): EmailContent => {
    const blocks = legalFirstEffectiveBlocks(opts, site, link);
    return houseBody(
      {
        preheader: `Our legal documents took effect on ${date}.`,
        heading: LEGAL_FIRST_EFFECTIVE_SUBJECT,
      },
      blocks.text,
      blocks.html,
    );
  };
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'legal-first-effective',
    subject: LEGAL_FIRST_EFFECTIVE_SUBJECT,
    render,
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
    ...(support ? { replyTo: support } : {}),
  });
}

// ─── Entitlement term-expiry warnings (§7.2 — AECI-613) ───────────────────────
// Sent by the daily 11:00 UTC sweep (`lib/entitlement-expiry.ts`). Since AECI-1406
// (E6.3) the vendor copy is the renewal notice of `VENDOR_SIGNUP_PROCESS.md` §3 step 8,
// 45 days out since AECI-1596:
// the end date, the license count and products, the list price (left out for an
// invoice term, ruling B), any new Managed plan
// agreement version (decision 9), and how to opt out or reduce. It goes to every seat
// and the billing email (decision 16). It leads with the end date, never a day count
// (the §7.3 ruling), then says a vendor that does not renew drops to the
// Free plan with nothing removed. Replies go to SUPPORT_EMAIL. Account access is framed
// exactly as everywhere else, never an endorsement and never a ranking or placement
// signal.

/** What the vendor expiry template needs to describe one term. `daysRemaining` is
 *  negative once the term is past its end. The lapse (AECI-1404) runs first, so the
 *  sweep reaches such a term only when the lapse did not end it. */
export interface EntitlementExpirySubject {
  to: string;
  vendorName: string;
  /** `YYYY-MM-DD`, the house day-label form (`lib/admin-analytics.ts`). */
  periodEndDay: string;
  /** Whole days from the run's `now` to `period_end`; <= 0 = already past. Decides
   *  the tense only. The copy never prints it. */
  daysRemaining: number;
  /** How many licenses end on this date. */
  licenseCount: number;
  /** The products those licenses are on. Unassigned licenses add nothing. */
  productNames: readonly string[];
  /** The licenses' distinct `source` values. `stripe` renews; the others end. Any
   *  `invoice` source drops the list price line (ruling B). */
  sources: readonly string[];
  /** Card licenses Stripe will charge for again (AECI-1596). A card license flagged
   *  `cancel_at_term_end` ends on the date, so it does not count. */
  renewingLicenseCount: number;
  /** A license accepted an older Managed Plan Agreement version (decision 9). */
  termsChange: boolean;
  /**
   * The published Managed Plan Agreement version this renewal binds, when it differs from
   * the version the renewing subscriptions carry (AECI-1690, the agreement's "Changes to
   * this agreement"). Absent: no published version binds, and only the `termsChange`
   * line shows.
   */
  newVersion?: RenewalNoticeVersion;
}

/** A new agreement version in the renewal notice (AECI-1690). */
export interface RenewalNoticeVersion {
  version: string;
  /** `YYYY-MM-DD`, the UTC day of its effective moment. */
  effectiveDay: string;
  /** Whether that moment has already come at the send. Decides the tense only. */
  inForce: boolean;
  /** The summary bullets, plain text as stored. Escaped in the HTML part. */
  summary: readonly string[];
  /** The PDF, base64, after its hash matched the published row. `null`: no attachment,
   *  and the notice says nothing of one. */
  pdfBase64: string | null;
}

/** "in 30 days" / "today" / "30 days ago" — the admin body's term phrase. */
function expiryPhrase(daysRemaining: number): string {
  if (daysRemaining > 1) return `in ${daysRemaining} days`;
  if (daysRemaining === 1) return 'tomorrow';
  if (daysRemaining === 0) return 'today';
  if (daysRemaining === -1) return 'yesterday';
  return `${Math.abs(daysRemaining)} days ago`;
}

/** `2500` as `$25`, `2550` as `$25.50`. US dollars, display only. */
export function formatUsd(cents: number): string {
  return cents % 100 === 0 ? `$${cents / 100}` : `$${(cents / 100).toFixed(2)}`;
}

/** The list price line, from the one place the prices live (decision 7). */
const MANAGED_PRICE_LINE = `Managed is ${formatUsd(MANAGED_LIST_PRICE_CENTS)} a month or ${formatUsd(MANAGED_ANNUAL_PRICE_CENTS)} a year per product.`;

/** "It covers 3 Managed licenses, on A, B and C." and its partial and empty forms. */
function licenseCoverage(count: number, productNames: readonly string[]): string {
  const licenses = count === 1 ? '1 Managed subscription' : `${count} Managed subscriptions`;
  const named = productNames.length;
  if (named === 0) {
    return `It covers ${licenses}. ${count === 1 ? 'It is not' : 'None is'} on a product yet.`;
  }
  if (named >= count) return `It covers ${licenses}, on ${listNames(productNames)}.`;
  return `It covers ${licenses}. ${named} ${named === 1 ? 'is' : 'are'} on products: ${listNames(productNames)}.`;
}

/**
 * §7.2 `entitlement-expiring` — the vendor's 45-day notice, to every unbanned
 * `vendor_admin` seat and the billing email, each address once.
 *
 * Seat addresses need `SUPABASE_SERVICE_ROLE_KEY`, so locally only the billing email
 * can resolve. The admin copy below always lands, so a term is never silently
 * un-warned.
 *
 * It states the list price, because §3 step 8 asks for "the price". Ruling B: the
 * price line is left out when any license in the term is
 * invoice-sourced, because an invoice deal may carry a different price. A mixed term
 * follows the same simple rule: one invoice license drops the line for the whole
 * notice. The arrangement stays admin-side (Paid Tiers §8): no agreed amount, no
 * payer, no invoice or PO reference.
 */
export function sendEntitlementExpiringEmail(
  c: EmailContext,
  opts: EntitlementExpirySubject,
): Promise<EmailOutcome> {
  const company = opts.vendorName.trim();
  // "Your Acme Software plan", or "Your plan" when the name is blank.
  const yourPlan = company ? `Your ${company} plan` : 'Your plan';
  const date = formatLongDay(opts.periodEndDay);
  const past = opts.daysRemaining < 0;
  const one = opts.licenseCount === 1;
  const site = siteUrl(c.env);
  const plansPage = site ? `${site}/docs/vendors/plans` : null;
  const agreementPage = site ? `${site}/legal/managed-plan-agreement` : null;
  const portal = portalUrl(c.env);
  // The ask says "reply to this email", so a reply has to reach a person. Without
  // this it lands in the EMAIL_FROM notifications mailbox.
  const support = c.env.SUPPORT_EMAIL?.trim();

  // Stripe renews on its own (step 9). Complimentary and invoice licenses end unless
  // replaced. A term holding both says which does which.
  // AECI-1596: a card license the vendor cancelled ends on the date. It must never read
  // as renewing, least of all after the confirmation email said no further charge.
  const renewing = opts.renewingLicenseCount;
  const renews = renewing > 0 && renewing === opts.licenseCount;
  const mixed = renewing > 0 && !renews;
  const cancelled =
    renewing === 0 && opts.sources.length > 0 && opts.sources.every((s) => s === 'stripe');
  // Ruling B: an invoice deal may carry a different price, so any invoice license in
  // the term drops the list price line.
  const price = opts.sources.includes('invoice') ? '' : `${MANAGED_PRICE_LINE} `;

  // Lead with the date, never a day count: a one-month pilot is inside the window on
  // day one, and a count goes stale in the inbox. One name throughout: "plan".
  const lead = past
    ? `${yourPlan} on AEC Integrations was due to end on ${date}.`
    : `${yourPlan} on AEC Integrations runs until ${date}.`;
  const coverage = licenseCoverage(opts.licenseCount, opts.productNames);
  const ask = past
    ? `${price}To continue on Managed, or if the dates look wrong, reply to this email.`
    : renews
      ? `${price}If the dates look wrong, reply to this email.`
      : `${price}To continue past that date, or if the dates look wrong, reply to this email.`;
  const keep = "You keep your seats and everything you've entered.";
  // AECI-1596: the notice states the amount. An annual card license renews at list
  // price: the founding discount covers the first year only (PRICING_RULES.md).
  const unit = formatUsd(MANAGED_ANNUAL_PRICE_CENTS);
  const total = formatUsd(MANAGED_ANNUAL_PRICE_CENTS * renewing);
  const charge =
    renewing === 1
      ? `The charge is ${unit}, plus any tax.`
      : `The charge is ${total} (${renewing} subscriptions at ${unit} each), plus any tax.`;
  const onEnd = past
    ? `Products without a renewed subscription move to the Free plan. ${keep}`
    : renews
      ? `On ${date} ${one ? 'the subscription renews' : 'the subscriptions renew'} for another year. ${charge}`
      : mixed
        ? `On ${date} ${renewing === 1 ? 'the subscription paid by card renews' : 'subscriptions paid by card renew'} for another year. ${charge} The others end unless renewed, and their products move to the Free plan. ${keep}`
        : cancelled
          ? `On ${date} ${one ? 'the subscription ends' : 'the subscriptions end'}, as you asked, and we will not charge you again. The products move to the Free plan. ${keep}`
          : `On ${date} ${one ? 'the subscription ends' : 'the subscriptions end'} unless renewed, and the products move to the Free plan. ${keep}`;
  // Decision 11: an owner flags "release at renewal"; reducing early is a request.
  // AECI-1516: a card renewal is stopped in the Stripe portal first, email second.
  // Complimentary and invoice licenses do not renew, so they get no portal route.
  const release =
    'To drop a product at that date, an owner on your team can choose Release subscription on the Billing tab of the vendor portal.';
  const reduce =
    past || cancelled
      ? null
      : renewing > 0
        ? `${release} To opt out of the card renewal, an owner can cancel it from Manage billing in Stripe on the Billing tab, or reply to this email. To reduce your subscriptions, reply to this email.`
        : `${release} Or reply to this email to reduce your subscriptions.`;
  // Decision 9: a new agreement version binds at the next renewal, announced here. A
  // published version gets the full block below instead (AECI-1690).
  const newVersion = opts.newVersion ?? null;
  const terms =
    opts.termsChange && !newVersion
      ? `A new version of the Managed Plan Agreement applies from ${date}.`
      : null;
  // AECI-1690, "Changes to this agreement": the notice names the version and its effective
  // date, summarizes every material change, links the archived text of that version, and
  // attaches a copy. The link is the fixed copy, never the living page.
  const versionUrl =
    newVersion && site
      ? `${site}${legalVersionPagePath('managed_plan', newVersion.version)}`
      : null;
  const versionLead = newVersion
    ? `Version ${newVersion.version} of the Managed Plan Agreement ${newVersion.inForce ? 'took' : 'takes'} effect on ${formatLongDay(newVersion.effectiveDay)}. It applies to your subscriptions from the renewal on ${date}.`
    : null;
  const versionPdf = newVersion?.pdfBase64
    ? `A PDF copy of version ${newVersion.version} is attached so you can save it.`
    : null;
  const stance =
    "An active vendor account means this company can manage its AEC Integrations profile. It does not verify product quality or integration accuracy, and it doesn't affect search ranking or placement.";

  const subject = past ? `${yourPlan} was due to end ${date}` : `${yourPlan} runs until ${date}`;

  // House layout: the portal is the one button, the plans page and the agreement stay
  // inline links, and the stance moves to the small print.
  const render = (link: LinkTagger): EmailContent => {
    const text = [lead];
    const html = [escapeHtml(lead)];
    // AECI-1690: the new version comes straight after the lead, before the price.
    if (newVersion && versionLead) {
      text.push(versionLead);
      html.push(escapeHtml(versionLead));
      if (newVersion.summary.length > 0) {
        const bullets = bulletBlock(newVersion.summary);
        text.push('What changes:', bullets.text);
        html.push(escapeHtml('What changes:'), bullets.html);
      }
      if (versionUrl) {
        const tagged = link(versionUrl);
        text.push(`Read version ${newVersion.version}: ${tagged}`);
        html.push(inlineLink(tagged, `Read version ${newVersion.version}`));
      }
      if (versionPdf) {
        text.push(versionPdf);
        html.push(escapeHtml(versionPdf));
      }
    }
    const paragraphs = [coverage, ask, onEnd, ...(reduce ? [reduce] : [])];
    text.push(...paragraphs);
    html.push(...paragraphs.map(escapeHtml));
    if (terms) {
      if (agreementPage) {
        const tagged = link(agreementPage);
        text.push(`${terms} Read it: ${tagged}`);
        html.push(`${escapeHtml(terms)} ${inlineLink(tagged, 'Read the agreement')}.`);
      } else {
        text.push(terms);
        html.push(escapeHtml(terms));
      }
    }
    // A link, not a feature list: the list would drift from the help center.
    if (plansPage) {
      const tagged = link(plansPage);
      text.push(`See what the Free plan includes: ${tagged}`);
      html.push(`See ${inlineLink(tagged, 'what the Free plan includes')}.`);
    }
    return houseBody(
      {
        preheader: lead,
        heading: subject,
        ...(portal ? { cta: { label: 'See your plan', url: link(portal) } } : {}),
        note: stance,
      },
      text,
      html,
    );
  };

  const pdfBase64 = newVersion?.pdfBase64 ?? null;
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'entitlement-expiring',
    subject,
    render,
    ...(support ? { replyTo: support } : {}),
    // A send with an attachment blind-copies no one, so the operator gets a separate
    // `COPY:` with the same body and no attachment (AECI-1690).
    ...(newVersion && pdfBase64
      ? {
          attachments: [
            {
              filename: legalNoticeAttachmentName('managed_plan', newVersion.version),
              content: pdfBase64,
              contentType: PDF_CONTENT_TYPE,
            },
          ],
          operatorCopy: { notification: 'entitlement-expiring-operator-copy', render },
        }
      : {}),
  });
}

/** `2026-11-14` as `November 14, 2026`, the US English form the help center uses.
 *  An unparseable value is returned as given. */
export function formatLongDay(day: string): string {
  const at = new Date(`${day.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(at.getTime())) return day;
  return LONG_DAY_FORMAT.format(at);
}

const LONG_DAY_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  dateStyle: 'long',
});

/**
 * §7.2 `entitlement-expiring-admin` — the operator copy, to `SUPPORT_EMAIL`.
 *
 * Exists because the vendor half needs the GoTrue admin seam and can therefore
 * degrade to `skipped`, while renewal is an offline, human, invoice-driven act
 * that someone has to actually perform. House layout with a detail table, the
 * AECI-924 operator-alert shape. Unlike the vendor copy it DOES carry the
 * arrangement: this is the admin-side surface where the license source and the invoice or PO reference
 * belong (§8). One notice covers one billing account's licenses on one end date
 * (AECI-1356), so it also names the license count.
 */
export function sendEntitlementExpiringAdminEmail(
  c: EmailContext,
  opts: {
    to: string;
    vendorName: string;
    vendorSlug: string;
    periodEndDay: string;
    daysRemaining: number;
    /** How many licenses end on this date. */
    licenseCount: number;
    /** The licenses' `source` (`stripe`, `invoice`, `complimentary`), comma-joined. */
    source: string | null;
    /** The licenses' invoice number, PO or grant note, comma-joined. */
    reference: string | null;
    /** Whether the vendor half of this notice reached anyone. */
    vendorNotice: EmailOutcome;
  },
): Promise<EmailOutcome> {
  const name = opts.vendorName.trim() || opts.vendorSlug;
  const phrase = expiryPhrase(opts.daysRemaining);
  // The lapse (AECI-1404) ends a term on its end date, so a past-term notice means the
  // lapse did not end the term.
  const intro =
    opts.daysRemaining < 0
      ? "A live subscription term is past its end date and has not lapsed. The lapse runs just before this sweep, so check today's entitlement_expiry job run. To keep the subscriptions, extend the term from the vendor page under /admin/vendors."
      : 'A subscription term is approaching its end date. On that date the subscriptions lapse and their products move to the Free plan unless the term is extended or renewed. To extend it, use the vendor page under /admin/vendors.';
  const base = siteUrl(c.env);

  const rows: EmailTableRow[] = [
    ['Vendor', `${name} (${opts.vendorSlug})`],
    ['Subscriptions', String(opts.licenseCount)],
    ['Term ends', `${opts.periodEndDay} (${phrase})`],
    ['Source', opts.source?.trim() || '(none recorded)'],
    ['Reference', opts.reference?.trim() || '(none recorded)'],
    // Named explicitly so "the vendor was told" is never assumed. `skipped` here is
    // the normal local state (no SUPABASE_SERVICE_ROLE_KEY) and a real
    // misconfiguration on a deployed tier.
    ['Vendor notice', opts.vendorNotice],
  ];

  const heading = `Entitlement term ends ${phrase}: ${name}`;
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'entitlement-expiring-admin',
    subject: `[AECi] ${heading}`,
    render: (link) =>
      houseBody(
        {
          preheader: intro,
          heading,
          table: rows,
          ...(base
            ? { cta: { label: 'Open admin vendors', url: link(`${base}/admin/vendors`) } }
            : {}),
        },
        [intro],
        [escapeHtml(intro)],
      ),
  });
}

// ─── Licenses granted (AECI-1370, E4.1) ───────────────────────────────────────
// `VENDOR_SIGNUP_PROCESS.md` §3 step 5: AECi grants N complimentary or invoice
// licenses, and the vendor gets the "licenses on" email of step 4 "with the free or
// invoiced wording". Since AECI-1615 it is sent when the grant ACTIVATES (an owner's
// accept, `POST /api/vendor/license-grants/:id/accept`, or a signed deal recorded at
// create), to every unbanned seat and to the billing email when one is set (decision 16).
//
// A grant assigns nothing. Assignment is the vendor's: an owner seat does it in the
// portal Billing tab (E5, `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.21). The email reaches
// every seat, not only owners, so the copy names who can assign and keeps the reply
// as the fallback. The Stripe webhook (AECI-1500) sends it too, source
// `stripe`, when a purchase or an added quantity lands. A monthly subscription has no
// end date, so `endsAt` is null and the copy says the licenses renew monthly. House
// layout: the portal is the one button and the stance is the small print.

/** What one `licenses-granted` email describes. */
export interface LicensesGrantedSubject {
  to: string;
  vendorName: string;
  /** How many licenses this grant wrote. */
  count: number;
  source: 'complimentary' | 'invoice' | 'stripe';
  /** The licenses' `ends_at`, a full ISO timestamp or `YYYY-MM-DD`. `null` on a monthly
   *  Stripe subscription, which renews until cancelled. */
  endsAt: string | null;
  /** The invoice number or PO. Shown on an invoice grant only. */
  reference: string | null;
}

/**
 * `licenses-granted`: tells a vendor it has N Managed licenses until a date. Wording
 * keyed by source: complimentary says there is nothing to pay, invoice names the
 * reference, stripe names the subscription and, when monthly, says it renews monthly.
 * Replies go to `SUPPORT_EMAIL`, because the ask is a reply.
 */
export function sendLicensesGrantedEmail(
  c: EmailContext,
  opts: LicensesGrantedSubject & SendDedupe,
): Promise<EmailOutcome> {
  const company = opts.vendorName.trim();
  const holder = company || 'Your company';
  const date = opts.endsAt === null ? null : formatLongDay(opts.endsAt);
  const n = opts.count;
  const licenses = n === 1 ? '1 Managed subscription' : `${n} Managed subscriptions`;
  const portal = portalUrl(c.env);
  const support = c.env.SUPPORT_EMAIL?.trim();
  const itIs = n === 1 ? 'It is' : 'They are';

  const lead = date
    ? `${holder} has ${licenses} on AEC Integrations until ${date}.`
    : `${holder} has ${licenses} on AEC Integrations. ${n === 1 ? 'It renews' : 'They renew'} monthly.`;
  const reference = opts.reference?.trim();
  const how =
    opts.source === 'complimentary'
      ? `${itIs} complimentary. There is nothing to pay and no card is needed.`
      : opts.source === 'stripe'
        ? date
          ? `${itIs} paid through your billing, which renews on ${date}.`
          : `${itIs} paid through your monthly billing.`
        : reference
          ? `${itIs} covered by your invoice ${reference}.`
          : `${itIs} covered by your invoice.`;
  const assign = `Each subscription puts one product on the Managed plan. ${n === 1 ? 'It is not' : 'None is'} on a product yet. An owner on your team can put ${n === 1 ? 'it on a product' : 'them on products'} from Billing in the vendor portal. Or reply to this email with the products you want on Managed, and we will help.`;
  const onEnd =
    opts.source === 'stripe'
      ? `If your billing ends, the ${n === 1 ? 'subscription ends' : 'subscriptions end'} and the products move to the Free plan. You keep your seats and everything you've entered.`
      : `On ${date ?? 'the end date'} the ${n === 1 ? 'subscription ends' : 'subscriptions end'} unless renewed, and the products move to the Free plan. You keep your seats and everything you've entered.`;
  const stance =
    "A Managed subscription changes what your team can edit on your product pages. It does not verify product quality or integration accuracy, and it doesn't affect search ranking or placement.";

  // A date, never a day count: a count goes stale in the inbox.
  const subject = date ? `You have ${licenses} until ${date}` : `You have ${licenses}`;
  const paragraphs = [lead, how, assign, onEnd];
  const render = (link: LinkTagger): EmailContent =>
    houseBody(
      {
        preheader: lead,
        heading: subject,
        ...(portal ? { cta: { label: 'Open the vendor portal', url: link(portal) } } : {}),
        note: stance,
      },
      paragraphs,
      paragraphs.map(escapeHtml),
    );

  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'licenses-granted',
    subject,
    render,
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
    ...(support ? { replyTo: support } : {}),
  });
}

// ─── Payment failed (AECI-1500, E9.2) ─────────────────────────────────────────
// `VENDOR_SIGNUP_PROCESS.md` decision 13: a failed Stripe payment changes no license.
// Stripe retries the card on its own schedule and cancels the subscription only when
// its retries run out, which ends the licenses through the webhook. Until then this
// email asks the vendor to update the card. Sent post-commit by the Stripe webhook on
// `invoice.payment_failed`, to the billing email and every unbanned seat (decision
// 16), keyed on the invoice so one failed invoice is one email per address.

export interface RenewalCancelledSubject {
  to: string;
  vendorName: string;
  /** The Billing tab is `/vendor/{slug}/billing`. */
  vendorSlug: string;
  /** `YYYY-MM-DD`: the paid period's end, when the licenses end. */
  endDay: string;
  /** Licenses on the subscription. */
  licenseCount: number;
  interval: 'year' | 'month';
  /** An invoice is unpaid, and Stripe may still retry it. Any amount owed stays owed. */
  pastDue?: boolean;
}

/**
 * `renewal-cancelled` (AECI-1596, counsel Q7): a Stripe subscription is set to cancel at
 * period end, by an owner in the portal or by an operator after an email. It names the
 * end date and says no further charge will be made. Replies go to `SUPPORT_EMAIL`.
 */
export function sendRenewalCancelledEmail(
  c: EmailContext,
  opts: RenewalCancelledSubject & SendDedupe,
): Promise<EmailOutcome> {
  const company = opts.vendorName.trim();
  const holder = company ? `${company}'s` : 'Your';
  const base = siteUrl(c.env);
  const billing = base ? `${base}/vendor/${encodeURIComponent(opts.vendorSlug)}/billing` : null;
  const support = c.env.SUPPORT_EMAIL?.trim();
  const date = formatLongDay(opts.endDay);
  const one = opts.licenseCount === 1;
  const licenses = one ? '1 Managed subscription' : `${opts.licenseCount} Managed subscriptions`;
  const kind = opts.interval === 'year' ? 'annual' : 'monthly';

  const subject = `Your Managed plan ends on ${date} and will not renew`;
  const lead = `${holder} ${kind} billing for ${licenses} on AEC Integrations is cancelled.`;
  // "We will not charge you again" would be false while Stripe retries an unpaid invoice.
  const end = opts.pastDue
    ? `It runs until ${date} and will not renew. Stripe may still retry the invoice that is unpaid today. After that we will not charge you again.`
    : `It runs until ${date}. We will not charge you again.`;
  const after = `On that date the products on ${one ? 'this subscription' : 'these subscriptions'} move to the Free plan. You keep your seats and everything you've entered.`;
  const undo =
    'If you want to keep it, an owner on your team can renew it before that date from Manage billing in Stripe on the Billing tab, or you can reply to this email.';
  const paragraphs = [lead, end, after, undo];
  const render = (link: LinkTagger): EmailContent =>
    houseBody(
      {
        preheader: end,
        heading: subject,
        ...(billing ? { cta: { label: 'Open Billing', url: link(billing) } } : {}),
      },
      paragraphs,
      paragraphs.map(escapeHtml),
    );

  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'renewal-cancelled',
    subject,
    render,
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
    ...(support ? { replyTo: support } : {}),
  });
}

/** What one `payment-failed` email describes. */
export interface PaymentFailedSubject {
  to: string;
  vendorName: string;
  /** The Billing tab is `/vendor/{slug}/billing`. */
  vendorSlug: string;
}

/**
 * `payment-failed`: the card on the Managed subscription was declined. Nothing changes
 * yet. The portal's Billing tab is the one button, because the Stripe portal is
 * opened from there. Replies go to `SUPPORT_EMAIL`.
 */
export function sendPaymentFailedEmail(
  c: EmailContext,
  opts: PaymentFailedSubject & SendDedupe,
): Promise<EmailOutcome> {
  const company = opts.vendorName.trim();
  const holder = company ? `${company}'s` : 'Your';
  const base = siteUrl(c.env);
  const billing = base ? `${base}/vendor/${encodeURIComponent(opts.vendorSlug)}/billing` : null;
  const support = c.env.SUPPORT_EMAIL?.trim();

  const subject = 'Your Managed plan payment did not go through';
  const lead = `${holder} latest payment for Managed subscriptions on AEC Integrations did not go through.`;
  const nothing =
    'Nothing has changed yet. Your subscriptions and products stay as they are while Stripe tries the card again over the next few days.';
  const fix =
    'If you want to keep the subscriptions, you will need to update the card. An owner on your team can do it from Billing in the vendor portal, through "Manage billing in Stripe".';
  const after =
    'If every retry fails, your billing ends and the subscriptions end with it. The products move to the Free plan. You keep your seats and everything you have entered.';
  const paragraphs = [lead, nothing, fix, after];
  const render = (link: LinkTagger): EmailContent =>
    houseBody(
      {
        preheader: lead,
        heading: subject,
        ...(billing ? { cta: { label: 'Open Billing', url: link(billing) } } : {}),
      },
      paragraphs,
      paragraphs.map(escapeHtml),
    );

  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'payment-failed',
    subject,
    render,
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
    ...(support ? { replyTo: support } : {}),
  });
}

// ─── Unassigned license reminder (AECI-1512) ──────────────────────────────────
// `STAGE_2_PAID_TIERS_SPEC.md` §7.7: a week after a grant, a license from it is still
// on no product while the vendor owns a product on Free. Sent by the daily
// `entitlement_expiry` cron (`lib/license-unassigned-reminder.ts`) to owner seats only,
// because only an owner can assign. No upsell: the license is already theirs.

/** What one `license-unassigned-reminder` email describes. */
export interface LicenseUnassignedReminderSubject {
  to: string;
  billingAccountId: string;
  vendorName: string;
  /** For the `/vendor/{slug}/billing` button. */
  vendorSlug: string;
  /** Licenses from this grant still on no product. */
  unassignedCount: number;
  /** Owned products with no live license, in `compareText` order. Never empty. */
  freeProductNames: readonly string[];
  /** The earliest `ends_at` of those licenses, or `null` when none has an end date. */
  endsAt: string | null;
}

/** Products named in full before "and N more". */
const FREE_PRODUCTS_SHOWN = 5;

/**
 * `license-unassigned-reminder`: tells a vendor's owners that N Managed licenses are on
 * no product, which products are still on Free, and where to assign. Keyed
 * `license-unassigned-reminder:{billingAccountId}:{grantDay}:{profileId}`. Replies go to
 * `SUPPORT_EMAIL`.
 */
export function sendLicenseUnassignedReminderEmail(
  c: EmailContext,
  opts: LicenseUnassignedReminderSubject & { dedupeKey: string },
): Promise<EmailOutcome> {
  const company = opts.vendorName.trim();
  const holder = company || 'Your company';
  const n = opts.unassignedCount;
  const one = n === 1;
  const licenses = one ? '1 Managed subscription' : `${n} Managed subscriptions`;
  const base = siteUrl(c.env);
  const billing = base ? `${base}/vendor/${encodeURIComponent(opts.vendorSlug)}/billing` : null;
  const support = c.env.SUPPORT_EMAIL?.trim();

  const shown = opts.freeProductNames.slice(0, FREE_PRODUCTS_SHOWN);
  const more = opts.freeProductNames.length - shown.length;
  const named = more > 0 ? `${shown.join(', ')} and ${more} more` : listNames(shown);

  const lead = `${holder} has ${licenses} on AEC Integrations that ${one ? 'is' : 'are'} not on a product yet.`;
  const free = `These products are still on the Free plan: ${named}.`;
  const how = `Each subscription puts one product on the Managed plan. As an owner, you can put ${one ? 'it on a product' : 'them on products'} from Billing in the vendor portal. If you would rather we did it, reply to this email with the products you want on Managed.`;
  const end = opts.endsAt
    ? `The ${one ? 'subscription runs' : 'subscriptions run'} until ${formatLongDay(opts.endsAt)} whether or not ${one ? 'it is' : 'they are'} assigned.`
    : null;
  const paragraphs = [lead, free, how, ...(end ? [end] : [])];

  const subject = one
    ? `1 Managed subscription is not on a product yet`
    : `${n} Managed subscriptions are not on a product yet`;
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'license-unassigned-reminder',
    subject,
    render: (link) =>
      houseBody(
        {
          preheader: lead,
          heading: subject,
          ...(billing ? { cta: { label: 'Assign in Billing', url: link(billing) } } : {}),
          note: `You get this email because you hold an owner seat for ${company || 'your company'} on AEC Integrations.`,
        },
        paragraphs,
        paragraphs.map(escapeHtml),
      ),
    dedupeKey: opts.dedupeKey,
    entity: { type: 'billing_account', id: opts.billingAccountId },
    ...(support ? { replyTo: support } : {}),
  });
}

// ─── Grant waiting for acceptance (AECI-1615) ─────────────────────────────────
// `VENDOR_SIGNUP_PROCESS.md` §3 step 5: an AECi grant starts only when an owner seat
// accepts it on the Billing tab (counsel Q5). `license-grant-pending` goes to every
// unbanned owner seat post-commit at create, and the 11:00 sweep catches up an owner
// who had no send yet. `license-grant-pending-reminder` goes once, 7 days after the
// grant (ruling R4). Owner seats only: only an owner can accept. Both are contractual
// prompts, so always on.

/** What one grant-pending email describes. */
export interface LicenseGrantPendingSubject {
  to: string;
  billingAccountId: string;
  vendorName: string;
  /** For the `/vendor/{slug}/billing` button. */
  vendorSlug: string;
  /** How many subscriptions the grant holds. */
  quantity: number;
  source: string;
  /** The grant's term end, ISO. */
  endsAt: string;
  /** The Managed Plan Agreement version the accept will name. */
  termsVersion: string;
  dedupeKey: string;
}

function grantPendingContent(
  c: EmailContext,
  opts: LicenseGrantPendingSubject,
  reminder: boolean,
): { subject: string; render: (link: LinkTagger) => EmailContent } {
  const company = opts.vendorName.trim();
  const holder = company || 'Your company';
  const n = opts.quantity;
  const one = n === 1;
  const subs = one ? '1 Managed subscription' : `${n} Managed subscriptions`;
  const date = formatLongDay(opts.endsAt);
  const base = siteUrl(c.env);
  const billing = base ? `${base}/vendor/${encodeURIComponent(opts.vendorSlug)}/billing` : null;

  const lead = reminder
    ? `${holder} still has ${subs} from AEC Integrations waiting for an owner to accept ${one ? 'it' : 'them'}.`
    : `AEC Integrations has granted ${holder} ${subs}, until ${date}.`;
  const how =
    opts.source === 'invoice'
      ? `${one ? 'It is' : 'They are'} covered by your invoice.`
      : `${one ? 'It is' : 'They are'} complimentary. There is nothing to pay.`;
  const accept = `${one ? 'It does' : 'They do'} not start until an owner accepts the Managed Plan Agreement, version ${opts.termsVersion}, on the Billing tab of the vendor portal. Open Billing, read the agreement, tick the box and accept.`;
  const lapse = `If nobody accepts by ${date}, the grant ends unused.`;
  const paragraphs = [lead, how, accept, lapse];
  const subject = reminder
    ? `Reminder: ${subs} waiting for your accept`
    : `${subs} waiting for your accept`;
  return {
    subject,
    render: (link) =>
      houseBody(
        {
          preheader: lead,
          heading: subject,
          ...(billing ? { cta: { label: 'Open Billing', url: link(billing) } } : {}),
          note: `You get this email because you hold an owner seat for ${company || 'your company'} on AEC Integrations.`,
        },
        paragraphs,
        paragraphs.map(escapeHtml),
      ),
  };
}

/** `license-grant-pending`: a grant waits for an owner's accept. Replies go to
 *  `SUPPORT_EMAIL`. */
export function sendLicenseGrantPendingEmail(
  c: EmailContext,
  opts: LicenseGrantPendingSubject,
): Promise<EmailOutcome> {
  const { subject, render } = grantPendingContent(c, opts, false);
  const support = c.env.SUPPORT_EMAIL?.trim();
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'license-grant-pending',
    subject,
    render,
    dedupeKey: opts.dedupeKey,
    entity: { type: 'billing_account', id: opts.billingAccountId },
    ...(support ? { replyTo: support } : {}),
  });
}

/** `license-grant-pending-reminder`: the one reminder, 7 days after the grant. */
export function sendLicenseGrantPendingReminderEmail(
  c: EmailContext,
  opts: LicenseGrantPendingSubject,
): Promise<EmailOutcome> {
  const { subject, render } = grantPendingContent(c, opts, true);
  const support = c.env.SUPPORT_EMAIL?.trim();
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'license-grant-pending-reminder',
    subject,
    render,
    dedupeKey: opts.dedupeKey,
    entity: { type: 'billing_account', id: opts.billingAccountId },
    ...(support ? { replyTo: support } : {}),
  });
}

// ─── Vendor claim nudge (AECI-1305) ───────────────────────────────────────────
// `ACCOUNT_ONBOARDING_SPEC.md` §1.1: the first marketing email to accounts. Sent once to
// a `software_vendor` account that holds no seat, claim or pending listing request,
// by the daily `vendor_claim_nudge` cron (`lib/vendor-claim-nudge.ts`).

/**
 * `vendor-claim-nudge`: tells a person who said they work at an AEC software company
 * that their company can claim its listing for free, with one button to
 * `/vendor-program`. No imperative upsell, and nothing about Managed.
 *
 * - **Counsel Q30 (AECI-1595).** The first paragraph labels it an advertisement. The
 *   copy never says when the account was made, and never implies the reader speaks
 *   for the company or can claim for it. The footer says the opt-out covers all
 *   marketing email, as the Privacy Policy does.
 *
 * - **One-click opt-out.** With a marketing token and `PUBLIC_SITE_URL`, the footer links
 *   to `/notifications/mute?list=marketing`, and the headers carry an RFC 8058 one-click
 *   `List-Unsubscribe` that POSTs `/api/notifications/marketing/mute?token=`. The sweep
 *   always mints a token first. Without one the send still goes, with no footer link.
 * - **No operator copy.** `withholdOperatorCopy`, and no `operatorCopy` body, as for
 *   `attestation-digest`. The support inbox does not need a copy of a marketing email.
 * - **Dedupe.** The caller passes `vendor-claim-nudge:{profileId}`, so the account gets
 *   it once.
 */
export function sendVendorClaimNudgeEmail(
  c: EmailContext,
  opts: {
    to: string;
    profileId: string;
    marketingMuteToken: string | null;
    dedupeKey: string;
  },
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const program = vendorProgramUrl(c.env);
  const token = opts.marketingMuteToken;
  const mutePage =
    base && token
      ? `${base}/notifications/mute?token=${encodeURIComponent(token)}&list=marketing`
      : null;
  const oneClick =
    base && token
      ? `${base}/api/notifications/marketing/mute?token=${encodeURIComponent(token)}`
      : null;

  const subject = "Your company's listing on AEC Integrations";
  // Counsel Q30 (AECI-1595): the first line labels the email an advertisement (CAN-SPAM,
  // no affirmative consent). The opening states no account age: the sweep reaches
  // accounts 3 to 365 days old. Nothing implies the reader can claim for the company.
  const claiming =
    "Your company's products, and the integrations between them and other products, may already be listed in the directory. A software vendor can take over those listings, which we call claiming. It is free.";
  const paragraphs = [
    'This is an advertisement from AEC Integrations.',
    'You have an account on AEC Integrations, the directory of integrations between software products used in architecture, engineering and construction. When you signed up, you told us you work at an AEC software company.',
    claiming,
    'A claim is made for the company by someone who can act for it. Once a company has claimed, its team can correct the product details, confirm which integrations exist and how they work, and describe them in their own words. Until then, the listings show what we found on our own.',
    'The vendor program page explains how claiming works and what is needed to start.',
  ];

  const headers: Record<string, string> = {};
  if (oneClick) {
    headers['List-Unsubscribe'] = `<${oneClick}>`;
    headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }

  // The opt-out page is never tagged (`link-tag.ts`).
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'vendor-claim-nudge',
    subject,
    render: (link) =>
      houseBody(
        {
          preheader: claiming,
          heading: subject,
          ...(program ? { cta: { label: 'See how claiming works', url: link(program) } } : {}),
          note: 'We send this email once, and only because you said you work at an AEC software company. Unsubscribing stops all marketing email from us.',
          ...(mutePage
            ? { noteLink: { label: 'Unsubscribe from marketing email', url: mutePage } }
            : {}),
        },
        paragraphs,
        paragraphs.map(escapeHtml),
      ),
    ...(oneClick ? { headers } : {}),
    withholdOperatorCopy: true,
    dedupeKey: opts.dedupeKey,
    entity: { type: 'profile', id: opts.profileId },
  });
}

// ─── Managed ended (AECI-1371, E4.2) ──────────────────────────────────────────
// `VENDOR_SIGNUP_PROCESS.md` §3 step 10: "Managed has ended for <products>." A license
// on a product ended, so the product is on Free (decision 14, the hand-back). Sent
// post-commit by the admin revoke (`PATCH /api/admin/licenses/:id`) to every unbanned
// seat and to the billing email when set. The E6 term-end lapse (`lib/license-lapse.ts`,
// AECI-1404) sends it too, one email per term and cause, so the subject takes several
// products and a cause, not a revoke's fields.

/** Why the license ended. The `LICENSE_END_REASONS` vocabulary. */
export type ManagedEndedCause = 'revoked' | 'lapsed' | 'released';

/** What one `managed-ended` email describes. */
export interface ManagedEndedSubject {
  to: string;
  vendorName: string;
  /** The Billing tab is `/vendor/{slug}/billing`, the way back to Managed (AECI-1515). */
  vendorSlug: string;
  /** The products that left Managed. One for a revoke; a lapse may end several. */
  products: readonly { slug: string; name: string }[];
  cause: ManagedEndedCause;
  /** AECi's vendor-visible reason, on a revoke. Never an internal note. */
  reason: string | null;
  /** A term-end lapse where the pool ran short, so the products assigned longest
   *  kept a license and these did not (decision 12, AECI-1405). Adds one line. */
  fewerLicenses?: boolean;
}

/** "A", "A and B", "A, B and C". */
function listNames(names: readonly string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/**
 * `managed-ended`: tells a vendor that one or more of its products left Managed, why,
 * and that nothing it entered is removed. The way back to Managed is the Billing tab
 * (AECI-1515): an owner assigns a subscription there, or buys one. Replies go to
 * `SUPPORT_EMAIL`, because a seat that is not an owner, or the billing email, can still
 * ask by reply.
 *
 * House layout: the product pages are named inline links in one block (a table would
 * print the tagged URLs), and Billing is the one button.
 */
export function sendManagedEndedEmail(
  c: EmailContext,
  opts: ManagedEndedSubject & SendDedupe,
): Promise<EmailOutcome> {
  const names = opts.products.map((p) => p.name.trim() || p.slug);
  const subjectNames = listNames(names) || 'your product';
  const one = names.length <= 1;
  const company = opts.vendorName.trim();
  const support = c.env.SUPPORT_EMAIL?.trim();
  const base = siteUrl(c.env);
  const billing = base ? `${base}/vendor/${encodeURIComponent(opts.vendorSlug)}/billing` : null;

  const others = company ? `${company}'s other products` : 'Your other products';
  const lead = `Managed has ended for ${subjectNames} on AEC Integrations. ${one ? 'It is' : 'They are'} on the Free plan from today. ${others} keep their plans.`;
  const license = one ? 'the subscription' : 'the subscriptions';
  const reason = opts.reason?.trim();
  const why =
    opts.cause === 'revoked'
      ? reason
        ? `AEC Integrations ended ${license}. Reason: ${reason}`
        : `AEC Integrations ended ${license}.`
      : opts.cause === 'lapsed'
        ? `${one ? 'The subscription' : 'The subscriptions'} reached ${one ? 'its' : 'their'} end date and ${one ? 'was' : 'were'} not renewed.`
        : `${one ? 'The subscription was' : 'The subscriptions were'} released.`;
  const fewer = opts.fewerLicenses
    ? 'You had fewer subscriptions than products. The products assigned longest kept theirs.'
    : null;
  const handback =
    'Everything your team entered stays live, and nothing is deleted. The Managed fields stay just as your team left them. If your team wants to change them in the future, you will need to purchase a subscription to do so.';
  const back = `To put ${one ? 'it' : 'them'} back on Managed, an owner on your team can assign a subscription to ${one ? 'it' : 'each one'} from Billing in the vendor portal, or buy ${one ? 'one' : 'more'} there. Or reply to this email, and we will help.`;

  const subject = `Managed has ended for ${subjectNames}`;
  const paragraphs = [lead, why, ...(fewer ? [fewer] : []), handback, back];
  const render = (link: LinkTagger): EmailContent => {
    const text = [...paragraphs];
    const html = paragraphs.map(escapeHtml);
    const pages: { name: string; url: string }[] = [];
    for (const [i, product] of opts.products.entries()) {
      const url = productUrl(c.env, product.slug);
      if (url) pages.push({ name: names[i] ?? product.slug, url: link(url) });
    }
    if (pages.length) {
      const label = pages.length === 1 ? 'Product page' : 'Product pages';
      text.push(`${label}:\n${pages.map((p) => `${p.name}: ${p.url}`).join('\n')}`);
      html.push(`${label}: ${pages.map((p) => inlineLink(p.url, p.name)).join(', ')}`);
    }
    return houseBody(
      {
        preheader: lead,
        heading: subject,
        ...(billing ? { cta: { label: 'Open Billing', url: link(billing) } } : {}),
      },
      text,
      html,
    );
  };

  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'managed-ended',
    subject,
    render,
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
    ...(support ? { replyTo: support } : {}),
  });
}

// ─── Suspend, then terminate (AECI-1623) ──────────────────────────────────────
// `VENDOR_SIGNUP_PROCESS.md` §2, ruling 1 of 2026-11-05 and counsel's Q13 follow-up. Sent
// by `routes/admin-vendor-suspension.ts`. Replies go to `SUPPORT_EMAIL`, because every seat
// is locked out and the portal is no way back. The internal reason is never printed.

/** Money on a vendor email: integer cents as `$1,234.50`. USD is the only currency sold. */
function formatEmailCents(cents: number, currency: string): string {
  const amount = (Math.abs(cents) / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${cents < 0 ? '-' : ''}${currency.toLowerCase() === 'usd' ? '$' : `${currency.toUpperCase()} `}${amount}`;
}

/** A window's last day on a vendor email. The instant is one past the end of that day. */
function formatWindowLastDay(endsAtIso: string): string {
  return new Date(Date.parse(endsAtIso) - 86_400_000).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
}

/** What one `vendor-suspended` notice says. `rule`, `evidence` and `finding` are written
 *  for the vendor. The internal reason is never passed here. */
export interface VendorSuspendedSubject {
  to: string;
  vendorName: string;
  stage: 1 | 2;
  rule: string;
  evidence: string;
  /** Stage 2: the false-claim finding stage 1 did not resolve. */
  finding?: string | null;
  /** The instant the window has fully passed (`businessWindowEnd`). */
  windowEndsAt: string;
}

/**
 * `vendor-suspended` (AECI-1623): the written notice. It names the rule and the evidence
 * and gives the window. Stage 1 is the time to cure or rebut. Stage 2 is the further time
 * to prove identity and authority on a false-claim finding. Subscriptions and the listing
 * are untouched, and the vendor may cancel by email or in the Stripe portal.
 */
export function sendVendorSuspendedEmail(
  c: EmailContext,
  opts: VendorSuspendedSubject & SendDedupe,
): Promise<EmailOutcome> {
  const company = opts.vendorName.trim();
  const support = c.env.SUPPORT_EMAIL?.trim();
  const account = company ? `the ${company} account` : 'your company account';
  const lastDay = formatWindowLastDay(opts.windowEndsAt);
  const lead =
    opts.stage === 1
      ? `We have suspended ${account} on AEC Integrations. Every seat and all editing are locked from today.`
      : `${company ? `The ${company} account` : 'Your company account'} on AEC Integrations stays suspended. We have found that the claim on it was not genuine.`;
  const rule = `The rule: ${opts.rule}`;
  const evidence = `The evidence: ${opts.evidence}`;
  const finding = opts.finding ? `Our finding: ${opts.finding}` : null;
  const window =
    opts.stage === 1
      ? `You have 7 business days, through ${lastDay}, to fix this or to show us we are wrong. Reply to this email with what you have. Business days are Monday to Friday, excluding US federal holidays.`
      : `You have 7 more business days, through ${lastDay}, to prove your identity and your authority to act for the company. Reply to this email with your proof. Business days are Monday to Friday, excluding US federal holidays.`;
  const after =
    'If this is not resolved by then, we end your subscriptions and cancel your billing. We refund the unused part of the term, less the fees for the period before this suspension and any documented cost the breach caused, and we send you an itemized statement.';
  const untouched =
    'Your listing stays public. Your subscriptions and their billing are unchanged while this is open.';
  const cancel =
    'You can still cancel. Reply to this email to ask us to, or use Manage billing in Stripe on the notice in your vendor portal.';

  const subject =
    opts.stage === 1
      ? company
        ? `The ${company} account on AEC Integrations is suspended`
        : 'Your AEC Integrations vendor account is suspended'
      : company
        ? `Prove your authority for the ${company} account on AEC Integrations`
        : 'Prove your authority for your AEC Integrations vendor account';
  const paragraphs = [
    lead,
    rule,
    evidence,
    ...(finding ? [finding] : []),
    window,
    after,
    untouched,
    cancel,
  ];
  const render = (): EmailContent =>
    houseBody({ preheader: lead, heading: subject }, paragraphs, paragraphs.map(escapeHtml));

  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'vendor-suspended',
    subject,
    render,
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
    ...(support ? { replyTo: support } : {}),
  });
}

/** `vendor-suspension-lifted` (AECI-1623): access is back and nothing else changed. */
export function sendVendorSuspensionLiftedEmail(
  c: EmailContext,
  opts: { to: string; vendorName: string } & SendDedupe,
): Promise<EmailOutcome> {
  const company = opts.vendorName.trim();
  const support = c.env.SUPPORT_EMAIL?.trim();
  const subject = company
    ? `The suspension of the ${company} account is lifted`
    : 'The suspension of your AEC Integrations vendor account is lifted';
  const lead = `We have lifted the suspension${company ? ` of the ${company} account` : ''}. Every seat and all editing work again from today.`;
  const rest = 'Your subscriptions and their billing did not change.';
  const paragraphs = [lead, rest];
  const render = (): EmailContent =>
    houseBody({ preheader: lead, heading: subject }, paragraphs, paragraphs.map(escapeHtml));
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'vendor-suspension-lifted',
    subject,
    render,
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
    ...(support ? { replyTo: support } : {}),
  });
}

/** What one `vendor-terminated` email describes. */
export interface VendorTerminatedSubject {
  to: string;
  vendorName: string;
  /** The products that were on a license Terminate ended. Empty: no product was. */
  products: readonly { slug: string; name: string }[];
  /**
   * The cancel outcome for each card subscription (`stripeBanCancelNowHook`). Any
   * `failed` says the subscription is being cancelled, never that it was: the daily
   * reconcile repairs a failed cancel.
   */
  subscriptionOutcomes: readonly ('cancelled' | 'unchanged' | 'failed')[];
  statement: TerminationStatement;
  /** What the refund actually did, after it ran. */
  refund: 'none' | 'paid' | 'pending' | 'manual';
  /** The part of the refund paid by hand on an invoice-paid subscription. Never on a card. */
  manualRefundCents?: number;
}

/**
 * `vendor-terminated` (AECI-1623, replaces AECI-1589's `vendor-banned`): the subscriptions
 * ended, billing is cancelled, and the itemized statement goes with the refund. It states
 * the refund's real outcome. The vendor keeps ownership of what it wrote. Replies go to
 * `SUPPORT_EMAIL`, which is how a statement is disputed.
 */
export function sendVendorTerminatedEmail(
  c: EmailContext,
  opts: VendorTerminatedSubject & SendDedupe,
): Promise<EmailOutcome> {
  const company = opts.vendorName.trim();
  const support = c.env.SUPPORT_EMAIL?.trim();
  const names = opts.products.map((p) => p.name.trim() || p.slug);
  const { statement, refund } = opts;
  const money = (cents: number) => formatEmailCents(cents, statement.currency);
  const manualCents = opts.manualRefundCents ?? 0;

  const account = company ? `the ${company} account` : 'your company account';
  const lead = `We have ended ${account} on AEC Integrations, as our notice said we would. Every seat is locked out of the vendor portal.`;
  const licenses =
    names.length > 0
      ? `Every subscription ended today. ${listNames(names)} ${names.length === 1 ? 'is' : 'are'} on the Free plan now.`
      : 'Every subscription ended today. Your products are on the Free plan now.';
  const outcomes = opts.subscriptionOutcomes;
  const card = outcomes.includes('failed')
    ? 'Your billing will be cancelled within a day.'
    : outcomes.includes('cancelled')
      ? 'Your billing is cancelled.'
      : null;
  const refundLine =
    refund === 'paid'
      ? manualCents > 0
        ? `We have refunded ${money(statement.refund_cents - manualCents)} to the card you paid with. We will pay the other ${money(manualCents)} by the method you paid your invoice.`
        : `We have refunded ${money(statement.refund_cents)} to the card you paid with.`
      : refund === 'pending'
        ? `Your refund of ${money(statement.refund_cents)} is being processed. We will write again when it is made.`
        : refund === 'manual'
          ? `We will pay your refund of ${money(statement.refund_cents)} by the method you paid your invoice.`
          : 'There is no refund, because no unused paid term remains after the items below.';
  const statementLines = [
    'Your statement:',
    ...statement.payments.map((p) => {
      const span =
        p.period_start && p.period_end
          ? `${p.period_start.slice(0, 10)} to ${p.period_end.slice(0, 10)}`
          : 'this term';
      return `Paid for ${span}: ${money(p.paid_cents)}. Unused part: ${money(p.gross_cents)}.`;
    }),
    `Unused term, after the fees for the period before ${statement.period_used_ends.slice(0, 10)}: ${money(statement.gross_cents)}.`,
    ...statement.costs.map((cost) =>
      cost.kind === 'staff'
        ? `${cost.date}, staff time, ${cost.description}, ${cost.minutes} minutes at $150 an hour: ${money(cost.cents)}.`
        : cost.kind === 'recovery'
          ? `${cost.date}, recovered and credited to you, ${cost.description}: ${money(cost.cents)}.`
          : `${cost.date}, paid to others, ${cost.description}: ${money(cost.cents)}.`,
    ),
    `Documented cost deducted, never more than the refund due: ${money(statement.cost_applied_cents)}.`,
    `Refund: ${money(statement.refund_cents)}.`,
  ];
  const records =
    'You have lost the right to edit the fields you maintained, and we may correct or remove them. You keep ownership of what you wrote. Your listings stay public.';
  const back = 'If you dispute this statement or think this is a mistake, reply to this email.';

  const subject = company
    ? `The ${company} account on AEC Integrations has ended`
    : 'Your AEC Integrations vendor account has ended';
  const paragraphs = [
    lead,
    licenses,
    ...(card ? [card] : []),
    refundLine,
    ...statementLines,
    records,
    back,
  ];
  const render = (): EmailContent =>
    houseBody({ preheader: lead, heading: subject }, paragraphs, paragraphs.map(escapeHtml));

  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'vendor-terminated',
    subject,
    render,
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
    ...(support ? { replyTo: support } : {}),
  });
}

/** §11.1 "Account deletion confirmation" (deferred from AECI-202). The recipient is
 *  captured from `session.email` BEFORE the `auth.users` row is erased. */
export function sendAccountDeletionEmail(
  c: EmailContext,
  opts: { to: string | undefined },
): Promise<EmailOutcome> {
  const paragraphs = [
    'This confirms that your AEC Integrations account and personal data have been deleted, as you requested.',
    'Any reviews you submitted have been anonymized and kept without your name attached.',
    "If you didn't request this, please reply to this email right away.",
  ];
  const subject = 'Your AEC Integrations account has been deleted';
  // House layout (AECI-1611): no CTA, since there is no account left to act on. The
  // footer carries the postal address like every other external email.
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'account-deleted',
    subject,
    render: () =>
      houseBody(
        { preheader: paragraphs[0]!, heading: subject },
        paragraphs,
        paragraphs.map(escapeHtml),
      ),
  });
}

/** Mailing-list welcome (AECI-327) — the subscriber's first touch, sent by
 *  `POST /api/subscribe` on a real insert / reactivation (not the idempotent
 *  already-listed no-op). Recipient is the new subscriber. Links to the directory
 *  when `PUBLIC_SITE_URL` is configured, otherwise the link is omitted (never a
 *  dead host).
 *
 *  Unsubscribe (AECI-537): when we have a public host AND the subscriber's
 *  `token`, the note link in the small print points at the `/unsubscribe?token=…`
 *  page and the headers carry a true RFC 8058 one-click opt-out (`List-Unsubscribe-Post` +
 *  an https `List-Unsubscribe` target that hits `POST /api/unsubscribe?token=…`
 *  through the SSR passthrough). Without a host or a token there is no opt-out
 *  link and no header. That happens only where `PUBLIC_SITE_URL` is unset (local
 *  dev): every deployed tier sets it, and every subscriber row carries a
 *  token. There is no `unsubscribe@` mailto fallback (AECI-1220).
 *
 *  Voice per PRODUCT.md: sentence case, no em dashes, no "verification is live"
 *  claim, no pricing. Draft copy — marketing owns final wording. */
export function sendMailingListWelcomeEmail(
  c: EmailContext,
  opts: { to: string | undefined; token?: string | null } & SendDedupe,
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const browseUrl = base ? `${base}/products` : null;
  const intro =
    'Thanks for signing up. AEC Integrations is an independent directory and review platform for the software used across architecture, engineering, and construction. No pay-for-placement.';
  const what =
    'We organize tools by workflow stage and discipline, the way AEC actually works, not by generic software categories. And we keep product quality separate from onboarding experience, so you can judge software on what matters to your projects.';
  const browseLead =
    "The best next step is to browse the directory: see how tools connect, and where they don't, before you commit.";
  // No newsletter sender exists, so no line promises future mail (AECI-1205).
  const subject = 'Welcome to AEC Integrations';

  // Tokenized page link + RFC 8058 one-click endpoint. No host or token, no opt-out.
  const token = opts.token ?? null;
  const oneClickUrl =
    base && token ? `${base}/api/unsubscribe?token=${encodeURIComponent(token)}` : null;
  const unsubHeaders: Record<string, string> = {};
  if (oneClickUrl) {
    unsubHeaders['List-Unsubscribe'] = `<${oneClickUrl}>`;
    unsubHeaders['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }

  // The body is rendered twice: once with the subscriber's token, once with a dud
  // for the operator copy. The dud keeps the layout identical, and the unsubscribe
  // page rejects it, so the operator's link cannot opt the subscriber out.
  //
  // House layout since AECI-1611, so the footer carries the postal address. The
  // directory is the one CTA. The opt-out sits in the small print as the note link,
  // the shape `vendor-claim-nudge` uses. Only the CTA is tagged: the unsubscribe page
  // is an opt-out, and the tagger would leave it alone anyway (`link-tag.ts`).
  const blocks = [intro, what, browseLead];
  const body = (tok: string | null, link: LinkTagger): EmailContent => {
    const pageUrl = base && tok ? `${base}/unsubscribe?token=${encodeURIComponent(tok)}` : null;
    return houseBody(
      {
        preheader: intro,
        heading: subject,
        ...(browseUrl ? { cta: { label: 'Browse the directory', url: link(browseUrl) } } : {}),
        ...(pageUrl
          ? {
              note: 'You are on the AEC Integrations mailing list.',
              noteLink: { label: 'Unsubscribe', url: pageUrl },
            }
          : {}),
      },
      blocks,
      blocks.map(escapeHtml),
    );
  };

  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'mailing-list-welcome',
    subject,
    render: (link) => body(token, link),
    ...(Object.keys(unsubHeaders).length ? { headers: unsubHeaders } : {}),
    operatorCopy: {
      notification: 'mailing-list-welcome-operator-copy',
      render: (link) => body(token ? OPERATOR_COPY_TOKEN : null, link),
    },
    // A duplicate makes no Resend call, so it sends no operator copy either.
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/**
 * Human-readable gloss for a `StuckRequestSummary.reason`. The raw token is kept
 * beside it — that is what you grep PostHog for — but a bare `no_api_key` in an
 * inbox at 3am is not an instruction.
 */
const STUCK_REASON_HELP: Record<string, string> = {
  no_api_key: 'no LINEAR_API_KEY on this Worker. Set the secret; the next sweep self-heals.',
  http_error: 'Linear rejected the call. The key is likely revoked or under-scoped.',
  graphql_error: 'Linear refused the call. A board, label or project id has drifted.',
  timeout: 'Linear did not answer in time. Usually transient; check status.linear.app.',
  network: 'The call to Linear could not be made. Usually transient.',
  empty_response: 'Linear returned no data. Usually transient.',
  db_error: 'Linear was fine. The D1 read or the link-back write failed.',
  target_missing: 'The claimed product or vendor row is gone. Resolve this request by hand.',
  workflow_missing: 'The request has no workflow_instance row. Resolve this request by hand.',
  retry_errored: 'The retry threw before reaching Linear. See the sweep logs.',
};

/**
 * The request→Linear "persistent failure" admin alert (deferred from AECI-214).
 * Recipient is `SUPPORT_EMAIL`; called by `lib/admin-alert.ts`.
 *
 * One section per stuck request (AECI-854): the cause and its gloss, whether a retry
 * actually ran, and real links when `PUBLIC_SITE_URL` is set. A row the sweep could not
 * rebuild is skipped, never retried, and the alert says so. The subject carries the
 * reason when every row shares one, so triage can happen from the inbox list.
 *
 * House layout, through `sections`. `/admin/requests` is the single CTA, because the
 * queue is one page whatever N is. The per-row `Listing` link appears only when the
 * target still resolves.
 */
export function sendStuckRequestAdminAlert(
  c: EmailContext,
  opts: { to: string | undefined; rows: readonly StuckRequestSummary[] } & SendDedupe,
): Promise<EmailOutcome> {
  const { rows } = opts;
  const plural = rows.length === 1 ? '' : 's';
  const base = siteUrl(c.env);

  const sections = (link: LinkTagger) =>
    rows.map((r) => {
      const name = r.targetName ?? '(target removed)';
      const detail: Array<[string, string]> = [
        ['Stuck', `${r.kind} ${r.targetType} "${name}"`],
        ['Age', formatStuckAge(r.ageMinutes)],
        ['Cause', describeStuckReason(r)],
        ['Request id', r.requestId],
      ];
      // Only when the target still resolves — a dead link on an alert about a
      // missing row would be its own small lie.
      if (base && r.targetSlug) {
        const path = r.targetType === 'vendor' ? 'vendors' : 'products';
        detail.push(['Listing', link(`${base}/${path}/${r.targetSlug}`)]);
      }
      return { heading: `${name} (${r.kind})`, rows: detail };
    });

  const intro =
    `The reconciliation sweep found ${rows.length} request${plural} whose Linear issue was ` +
    `never created. ${rows.length === 1 ? 'It is' : 'They are'} open with ` +
    `linear_issue_id=null and ${rows.length === 1 ? 'is' : 'are'} being retried every 15 minutes. ` +
    `Nothing is lost, but nobody was notified in Linear.`;

  // One queue for every row, however many there are, so a single CTA is honest here.
  const shared = (link: LinkTagger) => ({
    preheader: `${rows.length} request${plural} never reached Linear.`,
    heading: `${rows.length} request${plural} stuck in the Linear pipeline`,
    sections: sections(link),
    ...(base
      ? { cta: { label: 'Open the request queue', url: link(`${base}/admin/requests`) } }
      : {}),
  });

  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'stuck-request-alert',
    subject: `[AECi] ${rows.length} request${plural} stuck in the Linear pipeline${subjectReasonSuffix(rows)}`,
    render: (link) => houseBody(shared(link), [intro], [escapeHtml(intro)]),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/** `62m` under an hour, `3h 10m` above — a four-digit minute count is unreadable. */
function formatStuckAge(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
}

/** The raw reason token, its gloss, and whether a retry actually ran. */
function describeStuckReason(row: StuckRequestSummary): string {
  const retryNote = row.retried === false ? ' [not retried: the sweep could not rebuild it]' : '';
  if (!row.reason) return `unknown${retryNote}`;
  const help = STUCK_REASON_HELP[row.reason];
  // Colon, not an em dash: PRODUCT.md bans them and nothing lints this file for it.
  return help ? `${row.reason}${retryNote}: ${help}` : `${row.reason}${retryNote}`;
}

/** One un-started claim ticket, summarised for the founder digest (AECI-862). */
export interface StaleClaimSummary {
  requestId: string;
  kind: RequestKind;
  /** The human ticket key, e.g. `AECI-662`. */
  identifier: string;
  title: string;
  issueUrl: string | null;
  adminUrl: string | null;
  /** The workspace's display name for the state it is stuck in, e.g. "Backlog". */
  stateName: string | null;
  /** AECI-1421: the ticket is Done or Canceled in Linear, but the claim is still
   *  undecided on AECi. Closing a ticket no longer decides a claim, so the row says
   *  where the decision has to be made. */
  closedInLinear?: boolean;
  submitterEmail: string;
  targetName: string | null;
  ageMinutes: number;
}

/**
 * Stale-claim escalation: claim tickets that exist in Linear and that nobody has
 * started (AECI-862 / `STAGE_1_PHASE_6_SPEC.md` §6.2).
 *
 * A sibling of `sendStuckRequestAdminAlert` above, and deliberately a SEPARATE
 * message. That one means the pipeline is broken. This one means the pipeline worked
 * and the humans did not. Merging them would bury a business-response problem inside
 * an infrastructure alert. Both go to `SUPPORT_EMAIL`. It sends from production only
 * (`envRule: 'production-only'`): staging and demo create no Linear issues, so a stale
 * row there is a rehearsal.
 *
 * Band-throttled by the caller, not here (`lib/alert-bands.ts`): first as the
 * ticket crosses 24 hours, then once a day. Absent `SUPPORT_EMAIL` or
 * `RESEND_API_KEY` yields `'skipped'`, like every send in this file.
 *
 * Every row carries both links, because the two answer different questions: the
 * Linear URL is where you accept the work, the admin URL is where you see the
 * claimant's evidence.
 */
export function sendStaleClaimTicketAlert(
  c: EmailContext,
  opts: { to: string | undefined; rows: readonly StaleClaimSummary[] } & SendDedupe,
): Promise<EmailOutcome> {
  const { rows } = opts;
  const plural = rows.length === 1 ? '' : 's';

  // `adminUrl` is built upstream (`claim-stale-check.ts`) and is ours, so it is tagged.
  // `issueUrl` is Linear's, off our origin, so the tagger leaves it alone.
  const sections = (link: LinkTagger) =>
    rows.map((r) => {
      const name = r.targetName ?? '(target removed)';
      const detail: Array<[string, string]> = [
        // Two rows, not one joined by an em dash: the identifier is what you paste into
        // Linear and the title is what you read, and PRODUCT.md bans the dash anyway.
        ['Ticket', r.identifier],
        ['Title', r.title],
        ['Waiting', formatStuckAge(r.ageMinutes)],
        r.closedInLinear
          ? [
              'Closed in Linear',
              `${r.stateName ?? 'Closed'}, but the claim is still undecided. Grant or Reject it on AECi.`,
            ]
          : ['Still in', r.stateName ?? 'an un-started state'],
        ['Claimant', r.submitterEmail],
        ['Request id', r.requestId],
      ];
      if (r.issueUrl) detail.push(['Linear', r.issueUrl]);
      if (r.adminUrl) detail.push(['Administer', link(r.adminUrl)]);
      return { heading: `${name} (${r.kind})`, rows: detail };
    });

  const intro =
    `${rows.length} claim ticket${plural} ${rows.length === 1 ? 'has' : 'have'} been open for more ` +
    `than 24 hours without anyone starting ${rows.length === 1 ? 'it' : 'them'}. ` +
    `The ticket${plural} exist${rows.length === 1 ? 's' : ''} in Linear and nothing is broken. ` +
    `${rows.length === 1 ? 'A vendor is' : 'Vendors are'} waiting on a reply.` +
    (rows.some((r) => r.closedInLinear)
      ? ' A ticket marked closed in Linear is listed when its claim was never decided: closing the ticket does not grant or reject the claim.'
      : '');

  // The per-ticket links stay in the rows: with N tickets there is no single one to
  // promote. The CTA is the queue, which is the same page whatever N is.
  const base = siteUrl(c.env);
  const shared = (link: LinkTagger) => ({
    preheader: `${rows.length} vendor${plural} waiting on a reply.`,
    heading: `${rows.length} claim ticket${plural} un-started after 24 hours`,
    sections: sections(link),
    ...(base ? { cta: { label: 'Open the claim queue', url: link(`${base}/admin/claims`) } } : {}),
  });

  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'stale-claim-ticket-alert',
    subject: `[AECi] ${rows.length} claim ticket${plural} un-started after 24h`,
    render: (link) => houseBody(shared(link), [intro], [escapeHtml(intro)]),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/** ` (no_api_key)` when every row shares one cause, else empty. Systemic causes are
 *  the common case, and naming one in the subject is the whole triage. */
function subjectReasonSuffix(rows: readonly StuckRequestSummary[]): string {
  const reasons = new Set(rows.map((r) => r.reason ?? 'unknown'));
  if (reasons.size !== 1) return '';
  const [only] = [...reasons];
  return only === 'unknown' ? '' : ` (${only})`;
}

// ─── Operator lead-capture notifications (AECI-247/277) ─────────────────────────
// The operator "new signup / new feedback" emails for `/api/subscribe` and
// `/api/feedback`. Recipient is `SUPPORT_EMAIL`. Fired via `ctx.waitUntil` from
// `routes/landing-forms.ts`, fail-open like every send. Internal ops mail, en-US: the
// AGENTS.md i18n rule is for rendered `apps/web` templates.

/**
 * Operator alert: a fresh mailing-list signup (`POST /api/subscribe`, on a real
 * insert — not the idempotent already-listed no-op).
 *
 * House layout. The facts ride the layout's `table`. Every row is `plain` (AECI-2412),
 * so a visitor-sent `Referrer` URL shows as text, never as a link from our sender.
 *
 * The single Forest CTA is `/admin/audience`, which is this alert's screen equivalent
 * (AECI-586) and the one action it prompts. No `PUBLIC_SITE_URL` means no button.
 */
export function sendLandingSignupNotification(
  c: EmailContext,
  opts: {
    email: string;
    city: string | null;
    region: string | null;
    country: string | null;
    asOrganization: string | null;
    utmSource: string | null;
    utmCampaign: string | null;
    referrer: string | null;
  } & SendDedupe,
): Promise<EmailOutcome> {
  // AECI-2412: every value here came from the visitor's request, so none renders as a link.
  const rows: EmailTableRow[] = [
    ['Email', opts.email, PLAIN],
    ['Location', `${opts.city ?? '—'}, ${opts.region ?? '—'}, ${opts.country ?? '—'}`, PLAIN],
    ['Organization', opts.asOrganization ?? '—', PLAIN],
    ['Source', opts.utmSource ?? 'direct', PLAIN],
    ['Campaign', opts.utmCampaign ?? '—', PLAIN],
    ['Referrer', opts.referrer ?? '—', PLAIN],
  ];
  const base = siteUrl(c.env);
  const intro = 'Someone just joined the AEC Integrations mailing list.';
  // The `Referrer` row is a recorded fact, not a link we built, so it is not tagged.
  const shared = (link: LinkTagger) => ({
    preheader: `${opts.email} joined the mailing list.`,
    heading: 'New mailing list signup',
    table: rows,
    ...(base
      ? { cta: { label: 'Open the audience panel', url: link(`${base}/admin/audience`) } }
      : {}),
  });

  return sendTransactionalEmail(c, {
    to: c.env.SUPPORT_EMAIL ?? '',
    template: 'landing-signup',
    subject: '[AECi] New mailing list signup',
    render: (link) => houseBody(shared(link), [intro], [escapeHtml(intro)]),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/** The connector-vendor line on the claim alert (AECI-1367). The queue row's flag says
 *  the same thing in `apps/web` (`@@admin.claims.connectorFlag.*`). */
export const CONNECTOR_VENDOR_FLAG =
  'Connector vendor: contact them directly. Every product this vendor lists is a connector.';

/**
 * AECI-2428: a claim that used a claim offer, for the operator alert. `approved`: the
 * offer approved it on submit, so there is nothing to review. `approval_failed`: an
 * `approve` offer's approval threw, so the claim is open in the queue. `queued`: the
 * offer does not approve on submit (a `queue` offer, or the company has owners).
 */
export interface ClaimOfferAlert {
  label: string | null;
  outcome: 'approved' | 'approval_failed' | 'queued';
}

/** The alert's claim-offer line, the first thing the body says after the intro. */
export function claimOfferAlertLine(offer: ClaimOfferAlert): string {
  switch (offer.outcome) {
    case 'approved':
      return 'ALREADY APPROVED. A claim offer approved this claim on submit. There is nothing to review.';
    case 'approval_failed':
      return 'NEEDS REVIEW. A claim offer should have approved this claim on submit, but the approval failed. The claim is open in the queue.';
    case 'queued':
      return 'The claimant used a claim offer that does not approve on submit. Review the claim as usual.';
  }
}

/**
 * Operator alert: someone submitted a vendor claim (`POST /api/requests/claim`).
 *
 * Fired fire-and-forget via `ctx.waitUntil` AFTER the atomic commit, so a mail
 * failure can never roll back an accepted claim or delay the `201` — same posture as
 * every other send here. Recipient is `SUPPORT_EMAIL`; absent → `'skipped'`.
 *
 * **It is sequenced after the Linear issue (AECI-861)**, so it can name the issue. The
 * send site chains off the create's `LinearIssueOutcome`: `linearIssueUrl` is set on
 * the happy path and `null` when creation failed, which the body reports as a pending
 * retry rather than omitting.
 *
 * The `environment` + `adminUrl` pair comes from `lib/request-links.ts`, the same
 * source the Linear description uses (AECI-860), so the ticket and the email can
 * never disagree about which deployment this was.
 *
 * Corrections (`POST /api/requests/correction`) deliberately do NOT alert: they share
 * `createRequest`, but a correction is a low-stakes data fix while a claim asserts
 * control of a listing and starts the verification path. Both still create a Linear
 * issue, which remains the durable record.
 *
 * Carries the two §6.8 admin signals the reviewer would otherwise have to look up —
 * `domain_match` (submitter email domain vs the target vendor's website) and whether
 * this duplicates an open request. en-US, never i18n'd.
 *
 * House layout. The facts ride the layout's `table`, which links any row whose value is
 * a bare URL. The `/admin/claims/:id` deep link is the single Forest CTA, because
 * reviewing the claim is the one action this email exists to prompt. No
 * `PUBLIC_SITE_URL` means no button and no link rows.
 */
export function sendClaimSubmittedNotification(
  c: EmailContext,
  opts: {
    requestId: string;
    /** Display name of the claimed vendor/product. */
    targetName: string;
    /** `'product'` or `'vendor'` — decides the listing URL below. */
    targetType: RequestTargetType;
    slug: string;
    submitterEmail: string;
    submitterName: string | null;
    /** The claimant's title, else the role of a claim stored before AECI-1649
     *  (`claimantTitle`). */
    submitterTitle: string | null;
    /** AECI-847 identity signal: the claimant's own LinkedIn profile, or null when
     *  they skipped the optional field. */
    submitterLinkedinUrl: string | null;
    /** AECI-1364: the product page the claim came from, or null. The claim itself is
     *  on the company (`targetName`). Optional so a caller that predates it compiles. */
    contextProduct?: { name: string; slug: string } | null;
    /** §6.8 signal: `match` | `no_match` | `pending`. */
    domainMatch: string;
    /** §7.2 signal: the id of an open request this appears to duplicate. */
    duplicateOfRequestId: string | null;
    /** AECI-1367: every product the claimed vendor lists is a connector
     *  (`isPureConnectorVendor`). `true` adds the "contact them directly" line.
     *  `false`, `null` (unknown) and absent add nothing. Informational only: the
     *  claim is approved like any other. */
    connectorVendor?: boolean | null;
    /** AECI-861: the created issue's web permalink, or `null` when creation failed
     *  and the §6.7 sweep still owes a retry. Never omitted — "not created yet" is
     *  itself the thing the operator needs to know. */
    linearIssueUrl?: string | null;
    /** AECI-1366: `vendor_requests.routed_to_owners_at`. Set when the claim went to the
     *  company's owners first (AECI-1368). Adds the "Sent to the owners at <Company>" line
     *  with the date AECi steps in. Null or absent adds nothing. */
    routedToOwnersAt?: string | null;
    /** AECI-1420: the submit-time check found the address already holds a seat on
     *  another company, or is a staff account, so the claim was stored rejected. Adds
     *  the "Rejected automatically" line. Null or absent adds nothing. */
    autoRejected?: ClaimRejectionReason | null;
    /** AECI-2428: the claim used a claim offer, and what the offer did. An approved
     *  claim changes the subject, heading, button and Linear row, so the operator never
     *  goes looking for a claim to review. Null or absent changes nothing. */
    claimOffer?: ClaimOfferAlert | null;
  } & SendDedupe,
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const host = environmentHost(c.env);
  const adminUrl = adminRequestUrl(c.env, 'claim', opts.requestId);
  const offerApproved = opts.claimOffer?.outcome === 'approved';
  const offerStatus: Record<ClaimOfferAlert['outcome'], string> = {
    approved: 'Already approved by a claim offer',
    approval_failed: 'Open. The claim offer approval failed',
    queued: 'Open. The claim offer does not approve on submit',
  };
  const rows: Array<[string, string]> = [
    ...(opts.claimOffer
      ? ([
          ['Status', offerStatus[opts.claimOffer.outcome]],
          ['Claim offer', opts.claimOffer.label ?? 'no label'],
        ] as Array<[string, string]>)
      : []),
    ['Claimed', `${opts.targetName} (${opts.targetType})`],
    ...(opts.contextProduct
      ? ([['Came from', `${opts.contextProduct.name} (product)`]] as Array<[string, string]>)
      : []),
    ['Submitter', opts.submitterEmail],
    ['Name', opts.submitterName ?? '—'],
    ['Title', opts.submitterTitle ?? '—'],
    ['LinkedIn', opts.submitterLinkedinUrl ?? 'not supplied'],
    ['Domain match', opts.domainMatch],
    ['Possible duplicate', opts.duplicateOfRequestId ?? 'no'],
    ['Request id', opts.requestId],
  ];
  if (host) rows.push(['Environment', host]);
  // `LINEAR_API_KEY` is set on production only. On any other tier without it, no
  // retry will ever link the request, so promising one would be false (AECI-1198).
  const linearUnconfigured = !isProductionTier(c.env) && !c.env.LINEAR_API_KEY;
  // AECI-1420: a claim rejected at submit gets no issue by design, and no retry.
  rows.push([
    'Linear issue',
    opts.linearIssueUrl ??
      (opts.autoRejected
        ? 'none. A claim rejected at submit needs no operator work, so no issue is created.'
        : offerApproved
          ? 'none. A claim a claim offer approved needs no operator work, so no issue is created.'
          : linearUnconfigured
            ? 'not created, Linear is not configured on this tier'
            : 'not created yet. The reconciliation sweep retries it, and the link appears on the request in the admin console. No second email is sent.'),
  ]);
  // The `LinkedIn` row is the claimant's own URL, off our origin, so it is not tagged.
  const linkRows = (link: LinkTagger): Array<[string, string]> => {
    if (!base) return [];
    const path = opts.targetType === 'vendor' ? 'vendors' : 'products';
    return [
      ['Review queue', link(`${base}/admin/claims`)],
      ['Listing', link(`${base}/${path}/${opts.slug}`)],
      ...(opts.contextProduct
        ? ([['Product page', link(`${base}/products/${opts.contextProduct.slug}`)]] as Array<
            [string, string]
          >)
        : []),
    ];
  };

  const intro = `${opts.submitterEmail} submitted a claim for ${opts.targetName}.`;
  const introHtml = `${escapeHtml(opts.submitterEmail)} submitted a claim for <strong>${escapeHtml(opts.targetName)}</strong>.`;
  const blocks = [intro];
  const htmlBlocks = [introHtml];
  // AECI-2428: what the claim offer did goes straight under the intro, in bold, so an
  // approved claim is never mistaken for one waiting in the queue.
  if (opts.claimOffer) {
    const line = claimOfferAlertLine(opts.claimOffer);
    blocks.push(line);
    htmlBlocks.push(`<strong>${escapeHtml(line)}</strong>`);
  }
  // AECI-1367: the same neutral flag the queue row shows.
  // It does not say to hold the claim. It says to talk to them.
  if (opts.connectorVendor === true) {
    blocks.push(CONNECTOR_VENDOR_FLAG);
    htmlBlocks.push(escapeHtml(CONNECTOR_VENDOR_FLAG));
  }
  // AECI-1366: a claim routed to the company's owners (AECI-1368) waits for them first.
  if (opts.routedToOwnersAt) {
    const routed = claimRoutedAlertLine(opts.targetName, opts.routedToOwnersAt);
    blocks.push(routed);
    htmlBlocks.push(escapeHtml(routed));
  }
  // AECI-1420: the claim was stored rejected at submit. Never routed, so this and the
  // routed line never appear together.
  if (opts.autoRejected) {
    const rejected = claimAutoRejectedAlertLine(opts.autoRejected);
    blocks.push(rejected);
    htmlBlocks.push(escapeHtml(rejected));
  }
  const shared = (link: LinkTagger) => ({
    preheader: offerApproved
      ? `Already approved by a claim offer. ${opts.submitterEmail} claimed ${opts.targetName}.`
      : intro,
    heading: offerApproved
      ? `Claim already approved for ${opts.targetName}`
      : `New claim for ${opts.targetName}`,
    table: [...rows, ...linkRows(link)],
    ...(adminUrl
      ? {
          cta: {
            label: offerApproved ? 'View the approved claim' : 'Review the claim',
            url: link(adminUrl),
          },
        }
      : {}),
  });

  return sendTransactionalEmail(c, {
    to: c.env.SUPPORT_EMAIL ?? '',
    template: 'claim-submitted-alert',
    subject: offerApproved
      ? `[AECi] Vendor claim already approved (claim offer): ${opts.targetName}`
      : `[AECi] New vendor claim: ${opts.targetName}`,
    render: (link) => houseBody(shared(link), blocks, htmlBlocks),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/** The claim alert's routed line (AECI-1366): who decides first and when AECi steps in. */
export function claimRoutedAlertLine(companyName: string, routedToOwnersAt: string): string {
  const stepsIn = formatDeadline(claimOwnerReviewDeadline(routedToOwnersAt));
  return `Sent to the owners at ${companyName}; AECi steps in on ${stepsIn}.`;
}

/** The claim alert's auto-reject line (AECI-1420): why the system declined it at submit. */
export function claimAutoRejectedAlertLine(reason: ClaimRejectionReason): string {
  return reason.kind === 'other_vendor'
    ? `Rejected automatically: the address already holds a seat on ${reason.otherVendorName.trim() || 'another company'}.`
    : 'Rejected automatically: the address is an AECi staff account, which cannot hold a vendor seat.';
}

/** Why a contest reached AECi rather than the owner (§11b.4), for the alert body. */
export type ContestAlertRouteReason =
  | 'owner-self-disclaim'
  | 'owner-field'
  | 'unclaimed'
  | 'owner-seat-lapsed'
  | 'owner-cannot-decide';

const CONTEST_ROUTE_REASON_TEXT: Record<ContestAlertRouteReason, string> = {
  'owner-self-disclaim': 'The vendor named as owner says it does not own this integration',
  'owner-field': 'Ownership contests always go to AECi',
  unclaimed: 'No vendor has claimed this integration',
  'owner-seat-lapsed': 'The owner has no active seat',
  'owner-cannot-decide': 'The owner cannot decide this field on a connector-powered row',
};

/**
 * Operator alert: a vendor filed an integration field contest that routes to AECi
 * (`POST /api/vendor/integrations/:id/contests`, AECI-1132).
 *
 * Fired fire-and-forget via `ctx.waitUntil` AFTER the submit batch commits, so a mail
 * failure can never roll back the contest or delay the `201`. Only an AECi-routed
 * submit sends it. An owner-routed one already reaches its decider through the portal
 * notification (§11b.8). Recipient is `SUPPORT_EMAIL`; absent → `'skipped'`.
 *
 * The values arrive already labelled: an `owner` value is a vendor id, and the caller
 * resolves it to a name. `null` renders as `none`, because "nobody owns it" is the fact
 * an owner-unknown contest is about. The single CTA is `/admin/contests`, the queue
 * where AECi decides it. There is no per-contest route, so the contest id row is what
 * the operator matches there.
 */
export function sendContestSubmittedNotification(
  c: EmailContext,
  opts: {
    contestId: string;
    integrationName: string;
    field: string;
    currentValue: string | null;
    proposedValue: string | null;
    reason: string;
    submitterVendorName: string;
    routeReason: ContestAlertRouteReason;
    /** Both endpoint slugs, for the pair-page link, or `null` when unresolved. */
    pairSlugs: readonly [string, string] | null;
  },
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const host = environmentHost(c.env);
  const isOwner = opts.field === 'owner';
  const rows: Array<[string, string]> = [
    ['Integration', opts.integrationName],
    ['Field', opts.field],
    [isOwner ? 'Owner on file' : 'Current value', opts.currentValue ?? 'none'],
    [isOwner ? 'Proposed owner' : 'Proposed value', opts.proposedValue ?? 'none'],
    ['Submitted by', opts.submitterVendorName],
    ['Reason given', opts.reason],
    ['Why AECi decides', CONTEST_ROUTE_REASON_TEXT[opts.routeReason]],
    ['Contest id', opts.contestId],
  ];
  if (host) rows.push(['Environment', host]);
  const pair = opts.pairSlugs ? pairUrl(c.env, opts.pairSlugs[0], opts.pairSlugs[1]) : null;

  // AECI-1225: the named owner saying "not ours" is its own subject, so the inbox can
  // tell it from a dispute between two vendors.
  const notOurs = opts.routeReason === 'owner-self-disclaim';
  const subject = notOurs
    ? `[AECi] Not ours: ${opts.integrationName}`
    : isOwner
      ? `[AECi] Ownership contest: ${opts.integrationName}`
      : `[AECi] Field contest: ${opts.field} on ${opts.integrationName}`;
  const intro = notOurs
    ? `${opts.submitterVendorName} says it does not own ${opts.integrationName}. AECi decides it.`
    : isOwner
      ? `${opts.submitterVendorName} contested who owns ${opts.integrationName}. AECi decides it.`
      : `${opts.submitterVendorName} contested the ${opts.field} of ${opts.integrationName}. AECi decides it.`;
  const introHtml = notOurs
    ? `${escapeHtml(opts.submitterVendorName)} says it does not own <strong>${escapeHtml(opts.integrationName)}</strong>. AECi decides it.`
    : isOwner
      ? `${escapeHtml(opts.submitterVendorName)} contested who owns <strong>${escapeHtml(opts.integrationName)}</strong>. AECi decides it.`
      : `${escapeHtml(opts.submitterVendorName)} contested the ${escapeHtml(opts.field)} of <strong>${escapeHtml(opts.integrationName)}</strong>. AECi decides it.`;
  const shared = (link: LinkTagger) => ({
    preheader: intro,
    heading: notOurs
      ? `Not ours: ${opts.integrationName}`
      : isOwner
        ? `Ownership contest on ${opts.integrationName}`
        : `Field contest on ${opts.integrationName}`,
    table: pair ? [...rows, ['Pair page', link(pair)] as const] : rows,
    ...(base
      ? { cta: { label: 'Open the contest queue', url: link(`${base}/admin/contests`) } }
      : {}),
  });

  return sendTransactionalEmail(c, {
    to: c.env.SUPPORT_EMAIL ?? '',
    template: 'contest-submitted-alert',
    subject,
    render: (link) => houseBody(shared(link), [intro], [introHtml]),
  });
}

/**
 * Operator alert: a vendor filed a Sync Service pair report that AECi decides
 * (AECI-2042, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11e): an existence report, which always
 * routes to AECi, or a data flow report on an unclaimed pair, or a protest of an owner's
 * decline. Same template id, inbox and timing as {@link sendContestSubmittedNotification}
 * (§11b.8): after the batch commits, through `ctx.waitUntil`, never changing the `201`.
 */
export function sendPairContestSubmittedNotification(
  c: EmailContext,
  opts: {
    contestId: string;
    kind: 'existence' | 'data_flow' | 'protest';
    integrationName: string;
    /** The data flow's name, on a data flow report or its protest. */
    flowName: string | null;
    reason: string;
    submitterVendorName: string;
    pairSlugs: readonly [string, string] | null;
  },
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const host = environmentHost(c.env);
  const what =
    opts.kind === 'existence'
      ? 'says this integration does not exist or is no longer offered'
      : opts.kind === 'data_flow'
        ? `says the data flow ${opts.flowName ?? ''} is wrong`.replace('  ', ' ')
        : `asks AECi to review the owner's answer on the data flow ${opts.flowName ?? ''}`.replace(
            '  ',
            ' ',
          );
  const subject =
    opts.kind === 'existence'
      ? `[AECi] Existence report: ${opts.integrationName}`
      : opts.kind === 'data_flow'
        ? `[AECi] Data flow report: ${opts.integrationName}`
        : `[AECi] Data flow protest: ${opts.integrationName}`;
  const intro = `${opts.submitterVendorName} ${what}. AECi decides it.`;
  const introHtml = `${escapeHtml(opts.submitterVendorName)} ${escapeHtml(what)} on <strong>${escapeHtml(opts.integrationName)}</strong>. AECi decides it.`;
  const rows: Array<[string, string]> = [
    ['Integration', opts.integrationName],
    ...(opts.flowName ? ([['Data flow', opts.flowName]] as Array<[string, string]>) : []),
    ['Submitted by', opts.submitterVendorName],
    ['Reason given', opts.reason],
    ['Report id', opts.contestId],
  ];
  if (host) rows.push(['Environment', host]);
  const pair = opts.pairSlugs ? pairUrl(c.env, opts.pairSlugs[0], opts.pairSlugs[1]) : null;
  const shared = (link: LinkTagger) => ({
    preheader: intro,
    heading: subject.replace('[AECi] ', ''),
    table: pair ? [...rows, ['Pair page', link(pair)] as const] : rows,
    ...(base
      ? { cta: { label: 'Open the contest queue', url: link(`${base}/admin/contests`) } }
      : {}),
  });
  return sendTransactionalEmail(c, {
    to: c.env.SUPPORT_EMAIL ?? '',
    template: 'contest-submitted-alert',
    subject,
    render: (link) => houseBody(shared(link), [intro], [introHtml]),
  });
}

/**
 * Operator alert: a Sync Service objected to a vendor's removal of one of its
 * integrations (AECI-2192, ruling 66 on AECI-2035, `STAGE_2_VENDOR_PORTAL_SPEC.md`
 * §11e.2b). Same template id, inbox and timing as {@link sendPairContestSubmittedNotification}:
 * after the batch commits, through `ctx.waitUntil`, never changing the `201`. It names
 * the removal's fixed reason, the ground, the explanation and the link, so the
 * operator can test the ground before opening the queue.
 */
export function sendVetoObjectionSubmittedNotification(
  c: EmailContext,
  opts: {
    objectionId: string;
    integrationName: string;
    objectorVendorName: string;
    removingVendorName: string;
    removalReason: string;
    ground: string;
    explanation: string;
    sourceUrl: string | null;
    pairSlugs: readonly [string, string] | null;
  },
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const host = environmentHost(c.env);
  const subject = `[AECi] Objection to a removal: ${opts.integrationName}`;
  const intro = `${opts.objectorVendorName} objects to ${opts.removingVendorName}'s removal of this integration. AECi decides it, on the ground given only.`;
  const introHtml = `${escapeHtml(opts.objectorVendorName)} objects to ${escapeHtml(opts.removingVendorName)}'s removal of <strong>${escapeHtml(opts.integrationName)}</strong>. AECi decides it, on the ground given only.`;
  const rows: Array<[string, string]> = [
    ['Integration', opts.integrationName],
    ['Removed by', opts.removingVendorName],
    ['Reason the vendor gave', opts.removalReason],
    ['Objection from', opts.objectorVendorName],
    ['Ground', opts.ground],
    ['Explanation', opts.explanation],
    ...(opts.sourceUrl ? ([['Link given', opts.sourceUrl]] as Array<[string, string]>) : []),
    ['Objection id', opts.objectionId],
  ];
  if (host) rows.push(['Environment', host]);
  const pair = opts.pairSlugs ? pairUrl(c.env, opts.pairSlugs[0], opts.pairSlugs[1]) : null;
  const shared = (link: LinkTagger) => ({
    preheader: intro,
    heading: subject.replace('[AECi] ', ''),
    table: pair ? [...rows, ['Pair page', link(pair)] as const] : rows,
    ...(base
      ? { cta: { label: 'Open the contest queue', url: link(`${base}/admin/contests`) } }
      : {}),
  });
  return sendTransactionalEmail(c, {
    to: c.env.SUPPORT_EMAIL ?? '',
    template: 'contest-submitted-alert',
    subject,
    render: (link) => houseBody(shared(link), [intro], [introHtml]),
  });
}

/** Why a move request needs AECi, as the operator reads it (§4.9.4 rows 5 to 7). */
const MOVE_REQUEST_REASON_TEXT: Record<
  'company_change' | 'connector_delivered' | 'not_owner',
  string
> = {
  company_change:
    'The move changes the company on the integration, and that company has confirmed data, filed a request or started a conversation on it',
  connector_delivered:
    'A connector that is not a Sync Service delivers this integration, so its owner cannot move it',
  not_owner: 'The company asking makes one of the products but does not own the integration',
};

/**
 * Operator alert: a vendor asked AECi to move an integration to another product
 * (AECI-2449, `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.9.8). Same template id, inbox and timing
 * as {@link sendContestSubmittedNotification} (§11b.8): after the batch commits, through
 * `ctx.waitUntil`, never changing the `201`. A request always routes to AECi. The CTA
 * opens `/admin/requests`, where the move request section decides it (AECI-2452).
 */
export function sendMoveRequestSubmittedNotification(
  c: EmailContext,
  opts: {
    requestId: string;
    integrationName: string;
    fromProductName: string;
    toProductName: string;
    unchangedProductName: string;
    requesterVendorName: string;
    reasonCode: keyof typeof MOVE_REQUEST_REASON_TEXT;
    note: string | null;
    pairSlugs: readonly [string, string] | null;
  },
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const host = environmentHost(c.env);
  const subject = `[AECi] Move request: ${opts.integrationName}`;
  const intro = `${opts.requesterVendorName} asks AECi to move ${opts.integrationName} from ${opts.fromProductName} to ${opts.toProductName}. AECi decides it.`;
  const introHtml = `${escapeHtml(opts.requesterVendorName)} asks AECi to move <strong>${escapeHtml(opts.integrationName)}</strong> from ${escapeHtml(opts.fromProductName)} to ${escapeHtml(opts.toProductName)}. AECi decides it.`;
  const rows: Array<[string, string]> = [
    ['Integration', opts.integrationName],
    ['Product to replace', opts.fromProductName],
    ['New product', opts.toProductName],
    ['Other product', opts.unchangedProductName],
    ['Asked by', opts.requesterVendorName],
    ['Why AECi decides', MOVE_REQUEST_REASON_TEXT[opts.reasonCode]],
    ['Note', opts.note ?? 'none'],
    ['Request id', opts.requestId],
  ];
  if (host) rows.push(['Environment', host]);
  const pair = opts.pairSlugs ? pairUrl(c.env, opts.pairSlugs[0], opts.pairSlugs[1]) : null;
  const shared = (link: LinkTagger) => ({
    preheader: intro,
    heading: subject.replace('[AECi] ', ''),
    table: pair ? [...rows, ['Pair page', link(pair)] as const] : rows,
    ...(base
      ? { cta: { label: 'Open the request queue', url: link(`${base}/admin/requests`) } }
      : {}),
  });
  return sendTransactionalEmail(c, {
    to: c.env.SUPPORT_EMAIL ?? '',
    template: 'contest-submitted-alert',
    subject,
    render: (link) => houseBody(shared(link), [intro], [introHtml]),
  });
}

/**
 * Tell the support inbox a seat asked AECi to look at a private row thread
 * (AECI-1535, `STAGE_2_ATTESTATIONS_SPEC.md` §15.3). Modelled on
 * {@link sendContestSubmittedNotification}: house layout, `SUPPORT_EMAIL`. Sent once
 * per thread: `claim_threads.help_requested_at` is the fence, and a second ask sends
 * nothing.
 *
 * **It never carries message text.** The table names the row, the two companies,
 * the thread id and the message count. The operator reads the thread itself at
 * `/admin/threads/:id` (AECI-1539), which the button opens. The table also links
 * the pair page.
 */
export function sendThreadHelpRequestedNotification(
  c: EmailContext,
  opts: {
    threadId: string;
    claimId: string;
    /** "Source and Target", the two endpoint product names. */
    integrationName: string;
    dataObjectName: string;
    requesterVendorName: string;
    otherVendorName: string;
    messageCount: number;
    pairSlugs: readonly [string, string] | null;
  },
): Promise<EmailOutcome> {
  const host = environmentHost(c.env);
  const base = siteUrl(c.env);
  const rows: Array<[string, string]> = [
    ['Integration', opts.integrationName],
    ['Data row', opts.dataObjectName],
    ['Asked by', opts.requesterVendorName],
    ['Other company', opts.otherVendorName],
    ['Messages', String(opts.messageCount)],
    ['Thread id', opts.threadId],
    ['Claim id', opts.claimId],
  ];
  if (host) rows.push(['Environment', host]);
  const pair = opts.pairSlugs ? pairUrl(c.env, opts.pairSlugs[0], opts.pairSlugs[1]) : null;
  const intro = `${opts.requesterVendorName} asked AEC Integrations to look at a private thread with ${opts.otherVendorName} on ${opts.integrationName}.`;
  const introHtml = `${escapeHtml(opts.requesterVendorName)} asked AEC Integrations to look at a private thread with ${escapeHtml(opts.otherVendorName)} on <strong>${escapeHtml(opts.integrationName)}</strong>.`;
  return sendTransactionalEmail(c, {
    to: c.env.SUPPORT_EMAIL ?? '',
    template: 'thread-help-requested',
    subject: `[AECi] Help requested: ${opts.dataObjectName} on ${opts.integrationName}`,
    dedupeKey: `thread-help-requested:${opts.threadId}`,
    entity: { type: 'claim_thread', id: opts.threadId },
    render: (link) =>
      houseBody(
        {
          preheader: intro,
          heading: `Help requested on ${opts.integrationName}`,
          table: pair ? [...rows, ['Pair page', link(pair)] as const] : rows,
          ...(base
            ? {
                cta: {
                  label: 'Open the thread',
                  url: link(`${base}/admin/threads/${encodeURIComponent(opts.threadId)}`),
                },
              }
            : {}),
        },
        [intro],
        [introHtml],
      ),
  });
}

// ─── Protest and decline emails (AECI-1205, §11b.12.10) ──────────────────────
//
// Four templates, so a protest reaches the owner and AECi without anyone opening the
// portal or `/admin/contests`. The vendor-facing three go
// to every unbanned `vendor_admin` seat of the vendor, one send per seat, and are not
// covered by the attestation nudge mute: each carries a deadline the vendor loses a
// right by missing. Every deadline renders with its time of day in UTC (§11b.12.10).

/** Vendor-facing names for the contestable fields. Raw ids stay in the operator alert. */
const CONTEST_FIELD_LABELS: Record<string, string> = {
  name: 'name',
  mechanism_kind: 'how you get it',
  mechanism_name: 'connection name',
  direction: 'data direction',
  description: 'description',
  listing_url: 'listing page',
  docs_url: 'documentation link',
  website: 'website',
  mechanism_url: 'connection link',
  pricing_model: 'pricing model',
  maturity: 'release stage',
  owner: 'owner',
};

function contestFieldLabel(field: string): string {
  return CONTEST_FIELD_LABELS[field] ?? field.replace(/_/g, ' ');
}

const DEADLINE_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  dateStyle: 'medium',
  timeStyle: 'short',
});

/** An ISO instant as `Oct 15, 2026, 2:30 PM UTC`. A deadline falls at an instant, so
 *  the date alone could be read as the whole day (§11b.12.10). */
export function formatDeadline(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  // Newer ICU puts a narrow no-break space before AM/PM. Plain spaces read the same
  // everywhere, and keep the subject line greppable.
  return `${DEADLINE_FORMAT.format(at).replace(/\s/g, ' ')} UTC`;
}

/** The contest a protest or decline email is about, as the caller resolved it. */
export interface ContestEmailFacts {
  contestId: string;
  integrationName: string;
  field: string;
  currentValue: string | null;
  proposedValue: string | null;
  /** Both endpoint slugs, for the pair-page link, or `null` when unresolved. */
  pairSlugs: readonly [string, string] | null;
  /** The ledger entity. `integration_field_challenge` when absent; a Sync Service pair
   *  report's protest passes `sync_service_pair_contest` (AECI-2110). */
  entityType?: 'integration_field_challenge' | 'sync_service_pair_contest';
}

/** One seat of the vendor a vendor-facing protest email goes to. */
export interface ContestSeatRecipient {
  to: string;
  vendorId: string;
  /** For the `/vendor/{slug}/messages` link. `null` drops the button. */
  vendorSlug: string | null;
  vendorName: string | null;
}

/** The portal page that lists a vendor's field contests (§6.5 Messages), or `null`. */
function vendorMessagesUrl(env: Env, vendorSlug: string | null): string | null {
  const base = siteUrl(env);
  return base && vendorSlug ? `${base}/vendor/${encodeURIComponent(vendorSlug)}/messages` : null;
}

/**
 * The facts table of a vendor-facing contest email. Every value a vendor could have
 * written is `{ plain: true }`, so it never renders as a link (AECI-1197 review). The
 * proposed value is the other vendor's text. The value on record and the integration
 * name can be vendor-edited too, on a vendor-owned row. Only the pair-page URL, which
 * AECi builds, links.
 */
function contestFactRows(env: Env, facts: ContestEmailFacts, link: LinkTagger): EmailTableRow[] {
  const rows: EmailTableRow[] = [
    ['Integration', facts.integrationName, PLAIN],
    ['Field', contestFieldLabel(facts.field)],
    ['Value on record', facts.currentValue ?? 'none', PLAIN],
    ['Proposed value', facts.proposedValue ?? 'none', PLAIN],
  ];
  const pair = facts.pairSlugs ? pairUrl(env, facts.pairSlugs[0], facts.pairSlugs[1]) : null;
  if (pair) rows.push(['Pair page', link(pair)]);
  return rows;
}

/** Row option for a vendor-written value: render it as text, never as a link. */
const PLAIN = { plain: true } as const;

const PROTEST_IS_ADVICE =
  'AEC Integrations reads both sides and gives its view. Its view is advice: the value on record stays unless you change it. Nothing about the review is public.';

/**
 * `contest-protest-opened`: the owner's seats learn that the submitter asked AECi to
 * review a contest the owner declined, or did not answer for 30 days, and that they
 * can reply once before `replyDueAt` (14 days, §11b.12.8).
 *
 * Sent from the protest file route after its batch commits, inside `waitUntil`. The
 * caller's key is `contest-protest-opened:{contestId}:{protestedAt}:{profileId}`, so a
 * replay is a `duplicate`, and a later protest on the same contest is a new send.
 */
export function sendContestProtestOpenedEmail(
  c: EmailContext,
  opts: ContestEmailFacts &
    ContestSeatRecipient & {
      submitterVendorName: string;
      basis: 'declined' | 'silence';
      protestReason: string;
      replyDueAt: string;
      dedupeKey: string;
    },
): Promise<EmailOutcome> {
  const company = opts.vendorName?.trim() || 'your company';
  const field = contestFieldLabel(opts.field);
  const due = formatDeadline(opts.replyDueAt);
  const messages = vendorMessagesUrl(c.env, opts.vendorSlug);
  const why =
    opts.basis === 'silence'
      ? `${opts.submitterVendorName} asked to change the "${field}" detail of ${opts.integrationName}, and ${company} did not answer within 30 days. They have now asked AEC Integrations to review it.`
      : `${opts.submitterVendorName} disagrees with the decision ${company} made on their request to change the "${field}" detail of ${opts.integrationName}. They have asked AEC Integrations to review it.`;
  const reply = `You can reply once, by ${due}. Reply under Change requests in Messages on your vendor portal.`;
  const shared = (link: LinkTagger) => ({
    preheader: `Reply by ${due}.`,
    heading: `Review requested on ${opts.integrationName}`,
    table: [
      ...contestFactRows(c.env, opts, link),
      ['Their reason', opts.protestReason, PLAIN] as const,
      ['Reply by', due] as const,
    ],
    ...(messages ? { cta: { label: 'Reply in Messages', url: link(messages) } } : {}),
    note: `You get this email because you hold a seat for ${company} on AEC Integrations.`,
  });
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'contest-protest-opened',
    subject: `Reply by ${due}: review requested on ${opts.integrationName}`,
    render: (link) =>
      houseBody(
        shared(link),
        [why, reply, PROTEST_IS_ADVICE],
        [escapeHtml(why), escapeHtml(reply), escapeHtml(PROTEST_IS_ADVICE)],
      ),
    dedupeKey: opts.dedupeKey,
    entity: { type: opts.entityType ?? 'integration_field_challenge', id: opts.contestId },
  });
}

/**
 * `contest-submitted-owner` (AECI-1942, §11b.8): the owner's seats learn that a vendor
 * contested a field on their integration, and the date after which their silence
 * counts as a decline that the submitter can ask AECi to review (30 days,
 * §11b.12.3).
 *
 * Sent from the submit route after its batch commits, inside `waitUntil`, for an
 * owner-routed contest only. The caller's key is
 * `contest-submitted-owner:{contestId}:{profileId}`. A contest is submitted once, so
 * the contest id is the event.
 */
export function sendContestSubmittedOwnerEmail(
  c: EmailContext,
  opts: ContestEmailFacts &
    ContestSeatRecipient & {
      submitterVendorName: string;
      contestReason: string;
      answerBy: string;
      dedupeKey: string;
    },
): Promise<EmailOutcome> {
  const company = opts.vendorName?.trim() || 'your company';
  const field = contestFieldLabel(opts.field);
  const by = formatDeadline(opts.answerBy);
  const messages = vendorMessagesUrl(c.env, opts.vendorSlug);
  const lead = `${opts.submitterVendorName} asked ${company} to change the "${field}" detail of ${opts.integrationName}. You maintain this integration, so you decide.`;
  const answer = `Accept or decline it under Change requests in Messages on your vendor portal. If you have not answered by ${by}, ${opts.submitterVendorName} may ask AEC Integrations to review it. Until they do, you can still answer.`;
  const quiet =
    'The listing keeps the value on record while the request is open, and does not show that a request exists.';
  const shared = (link: LinkTagger) => ({
    preheader: `Answer by ${by}.`,
    heading: `Change requested on ${opts.integrationName}`,
    table: [
      ...contestFactRows(c.env, opts, link),
      ['Their reason', opts.contestReason, PLAIN] as const,
      ['Answer by', by] as const,
    ],
    ...(messages ? { cta: { label: 'Answer in Messages', url: link(messages) } } : {}),
    note: `You get this email because you hold a seat for ${company} on AEC Integrations.`,
  });
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'contest-submitted-owner',
    subject: `Answer by ${by}: change requested on ${opts.integrationName}`,
    render: (link) =>
      houseBody(
        shared(link),
        [lead, answer, quiet],
        [escapeHtml(lead), escapeHtml(answer), escapeHtml(quiet)],
      ),
    dedupeKey: opts.dedupeKey,
    entity: { type: 'integration_field_challenge', id: opts.contestId },
  });
}

/** A data flow direction in a pair's A/B frame, in words. `null` names no product. */
function pairDirectionWords(
  direction: string | null,
  productAName: string | null,
  productBName: string | null,
): string {
  const a = productAName?.trim() || 'the first product';
  const b = productBName?.trim() || 'the second product';
  if (direction === 'a_to_b') return `From ${a} to ${b}`;
  if (direction === 'b_to_a') return `From ${b} to ${a}`;
  if (direction === 'both') return 'Both ways';
  return 'not on record';
}

/**
 * `pair-report-submitted-owner` (AECI-2229, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11e.7):
 * the owner's seats learn that an endpoint vendor reported a wrong data flow on a Sync
 * Service pair they maintain, and the date after which their silence lets the
 * submitter ask AECi to review it (30 days, `pairProtestWindow`).
 *
 * Sent from the submit route after its batch commits, inside `waitUntil`, for an
 * owner-routed report only. Only a data flow report routes to the owner: an existence
 * report is always AECi's (§11e.3). The caller's key is
 * `pair-report-submitted-owner:{reportId}:{profileId}`. A report is submitted once, so
 * the report id is the event.
 */
export function sendPairReportSubmittedOwnerEmail(
  c: EmailContext,
  opts: ContestSeatRecipient & {
    reportId: string;
    integrationName: string;
    flowName: string;
    /** Both in the pair's A/B frame. `proposedDirection` `null`: "should not be listed". */
    currentDirection: string | null;
    proposedDirection: string | null;
    productAName: string | null;
    productBName: string | null;
    submitterVendorName: string;
    reason: string;
    answerBy: string;
    pairSlugs: readonly [string, string] | null;
    dedupeKey: string;
  },
): Promise<EmailOutcome> {
  const company = opts.vendorName?.trim() || 'your company';
  const by = formatDeadline(opts.answerBy);
  const messages = vendorMessagesUrl(c.env, opts.vendorSlug);
  const words = (d: string | null) => pairDirectionWords(d, opts.productAName, opts.productBName);
  const proposed =
    opts.proposedDirection === null ? 'It should not be listed' : words(opts.proposedDirection);
  const lead = `${opts.submitterVendorName} says the ${opts.flowName} data flow on ${opts.integrationName} is wrong. ${company} maintains its data flows, so you decide.`;
  const answer = `Accept or decline it under Data flow reports you received in Messages on your vendor portal. If you have not answered by ${by}, ${opts.submitterVendorName} may ask AEC Integrations to review it. Until they do, you can still answer.`;
  const quiet =
    'The listing keeps the data flow as it is while the report is open, and does not show that a report exists.';
  const pair = opts.pairSlugs ? pairUrl(c.env, opts.pairSlugs[0], opts.pairSlugs[1]) : null;
  const shared = (link: LinkTagger) => ({
    preheader: `Answer by ${by}.`,
    heading: `Data flow reported on ${opts.integrationName}`,
    table: [
      ['Integration', opts.integrationName, PLAIN] as const,
      ['Data flow', opts.flowName, PLAIN] as const,
      ['Direction on record', words(opts.currentDirection), PLAIN] as const,
      ['What they say is right', proposed, PLAIN] as const,
      ...(pair ? [['Pair page', link(pair)] as const] : []),
      ['Their reason', opts.reason, PLAIN] as const,
      ['Answer by', by] as const,
    ],
    ...(messages ? { cta: { label: 'Answer in Messages', url: link(messages) } } : {}),
    note: `You get this email because you hold a seat for ${company} on AEC Integrations.`,
  });
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'pair-report-submitted-owner',
    subject: `Answer by ${by}: data flow report on ${opts.integrationName}`,
    render: (link) =>
      houseBody(
        shared(link),
        [lead, answer, quiet],
        [escapeHtml(lead), escapeHtml(answer), escapeHtml(quiet)],
      ),
    dedupeKey: opts.dedupeKey,
    entity: { type: 'sync_service_pair_contest', id: opts.reportId },
  });
}

/**
 * `contest-protest-reply-reminder`: the owner has not replied and the reply closes
 * within three days. Sent by the daily `protest_reply_reminder` cron. The caller's key
 * is `contest-protest-reply-reminder:{contestId}:{protestedAt}:{profileId}`, so the
 * three daily runs inside the window send it once per seat.
 */
export function sendContestProtestReplyReminderEmail(
  c: EmailContext,
  opts: ContestEmailFacts &
    ContestSeatRecipient & {
      submitterVendorName: string;
      replyDueAt: string;
      dedupeKey: string;
    },
): Promise<EmailOutcome> {
  const company = opts.vendorName?.trim() || 'your company';
  const field = contestFieldLabel(opts.field);
  const due = formatDeadline(opts.replyDueAt);
  const messages = vendorMessagesUrl(c.env, opts.vendorSlug);
  const lead = `${opts.submitterVendorName} asked AEC Integrations to review a change request on the "${field}" detail of ${opts.integrationName}. ${company} has not replied yet.`;
  const reply = `You can reply once, until ${due}. After that the reply closes, and AEC Integrations decides on what it has.`;
  const shared = (link: LinkTagger) => ({
    preheader: `The reply closes ${due}.`,
    heading: `Your reply closes soon`,
    table: [...contestFactRows(c.env, opts, link), ['Reply by', due] as const],
    ...(messages ? { cta: { label: 'Reply in Messages', url: link(messages) } } : {}),
    note: `You get this email because you hold a seat for ${company} on AEC Integrations.`,
  });
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'contest-protest-reply-reminder',
    subject: `Reminder: reply by ${due} on ${opts.integrationName}`,
    render: (link) => houseBody(shared(link), [lead, reply], [escapeHtml(lead), escapeHtml(reply)]),
    dedupeKey: opts.dedupeKey,
    entity: { type: opts.entityType ?? 'integration_field_challenge', id: opts.contestId },
  });
}

/**
 * `protest-submitted-alert`: AECi learns a vendor filed a protest, which it must
 * decide in `/admin/contests` (§11b.12.11). Modelled on `contest-submitted-alert`:
 * house layout, a facts table, one CTA to the queue, to `SUPPORT_EMAIL`. The
 * caller's key is `protest-submitted-alert:{contestId}:{protestedAt}`.
 */
export function sendProtestSubmittedAlert(
  c: EmailContext,
  opts: ContestEmailFacts & {
    submitterVendorName: string;
    ownerVendorName: string;
    basis: 'declined' | 'silence';
    protestReason: string;
    evidenceCount: number;
    replyDueAt: string;
    dedupeKey: string;
  },
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const host = environmentHost(c.env);
  const rows: Array<[string, string]> = [
    ['Integration', opts.integrationName],
    ['Field', opts.field],
    ['Current value', opts.currentValue ?? 'none'],
    ['Proposed value', opts.proposedValue ?? 'none'],
    ['Filed by', opts.submitterVendorName],
    ['Owner', opts.ownerVendorName],
    [
      'Basis',
      opts.basis === 'silence'
        ? 'The owner did not answer the contest within 30 days'
        : 'The owner declined the contest',
    ],
    ['Reason given', opts.protestReason],
    ['Evidence links', String(opts.evidenceCount)],
    ['Owner reply due', formatDeadline(opts.replyDueAt)],
    ['Contest id', opts.contestId],
  ];
  if (host) rows.push(['Environment', host]);
  const pair = opts.pairSlugs ? pairUrl(c.env, opts.pairSlugs[0], opts.pairSlugs[1]) : null;

  const intro = `${opts.submitterVendorName} asked AECi to review the ${opts.field} of ${opts.integrationName}. The owner, ${opts.ownerVendorName}, can reply until the due date. AECi decides it.`;
  const introHtml = `${escapeHtml(opts.submitterVendorName)} asked AECi to review the ${escapeHtml(opts.field)} of <strong>${escapeHtml(opts.integrationName)}</strong>. The owner, ${escapeHtml(opts.ownerVendorName)}, can reply until the due date. AECi decides it.`;
  const shared = (link: LinkTagger) => ({
    preheader: intro,
    heading: `Protest on ${opts.integrationName}`,
    table: pair ? [...rows, ['Pair page', link(pair)] as const] : rows,
    ...(base
      ? { cta: { label: 'Open the contest queue', url: link(`${base}/admin/contests`) } }
      : {}),
  });
  return sendTransactionalEmail(c, {
    to: c.env.SUPPORT_EMAIL ?? '',
    template: 'protest-submitted-alert',
    subject: `[AECi] Protest: ${opts.field} on ${opts.integrationName}`,
    render: (link) => houseBody(shared(link), [intro], [introHtml]),
    dedupeKey: opts.dedupeKey,
    entity: { type: 'integration_field_challenge', id: opts.contestId },
  });
}

/**
 * `contest-declined-protest-window`: the submitter's seats learn the owner declined
 * their contest, and that they can ask AECi to review it until `protestClosesAt`
 * (30 days, §11b.12.8). Only an OWNER decline sends it: an AECi decline cannot be
 * protested. The caller's key is
 * `contest-declined-protest-window:{contestId}:{profileId}`. A contest is declined at
 * most once, so the contest id is the event.
 */
export function sendContestDeclinedProtestWindowEmail(
  c: EmailContext,
  opts: ContestEmailFacts &
    ContestSeatRecipient & {
      ownerVendorName: string;
      decisionNote: string | null;
      protestClosesAt: string;
      dedupeKey: string;
    },
): Promise<EmailOutcome> {
  const company = opts.vendorName?.trim() || 'your company';
  const field = contestFieldLabel(opts.field);
  const closes = formatDeadline(opts.protestClosesAt);
  const messages = vendorMessagesUrl(c.env, opts.vendorSlug);
  const lead = `${opts.ownerVendorName} declined the request from ${company} to change the "${field}" detail of ${opts.integrationName}. The value on record stays as it is.`;
  const window = `If you disagree, you can ask AEC Integrations to review it until ${closes}, from Change requests in Messages on your vendor portal. Its view is advice, and nothing about the review is public.`;
  const shared = (link: LinkTagger) => ({
    preheader: `You can ask for a review until ${closes}.`,
    heading: `${opts.ownerVendorName} declined your change request`,
    table: [
      ...contestFactRows(c.env, opts, link),
      ['Their note', opts.decisionNote?.trim() || 'none', PLAIN] as const,
      ['Review request closes', closes] as const,
    ],
    ...(messages ? { cta: { label: 'Open Messages', url: link(messages) } } : {}),
    note: `You get this email because you hold a seat for ${company} on AEC Integrations.`,
  });
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'contest-declined-protest-window',
    subject: `${opts.ownerVendorName} declined your change request on ${opts.integrationName}`,
    render: (link) =>
      houseBody(shared(link), [lead, window], [escapeHtml(lead), escapeHtml(window)]),
    dedupeKey: opts.dedupeKey,
    entity: { type: 'integration_field_challenge', id: opts.contestId },
  });
}

// ─── Claims routed to a company's owners (AECI-1368, §11a.10) ─────────────────

/** The claim facts the owner review email shows. Every value is what the claimant
 *  typed, so every row is `PLAIN`: nothing they wrote may render as a link. */
export interface ClaimOwnerReviewFacts {
  requestId: string;
  vendorName: string;
  /** For the `/vendor/{slug}/seats` button. `null` drops the button. */
  vendorSlug: string | null;
  submitterEmail: string;
  submitterName: string | null;
  /** Title, else a pre-AECI-1649 role (`claimantTitle`). */
  submitterTitle: string | null;
  submitterLinkedinUrl: string | null;
  comments: string;
  contextProductName: string | null;
  /** `routed_to_owners_at` + 7 days, computed by the caller. */
  decideBy: string;
}

/** The portal's Seats section for a vendor, or `null`. */
function vendorSeatsUrl(env: Env, vendorSlug: string | null): string | null {
  const base = siteUrl(env);
  return base && vendorSlug ? `${base}/vendor/${encodeURIComponent(vendorSlug)}/seats` : null;
}

/**
 * `claim-owner-review`: someone claimed a company that already has owner seats, so
 * each owner is asked to accept or decline them (AECI-1368,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §11a.10). Sent from `POST /api/requests/claim` after
 * the insert commits, one per owner seat, keyed
 * `claim-owner-review:{requestId}:{profileId}`.
 *
 * Every claimant value is `PLAIN`. The LinkedIn URL in particular is the claimant's
 * own text, so it never becomes a link in a mail that goes to a third party.
 */
export function sendClaimOwnerReviewEmail(
  c: EmailContext,
  opts: ClaimOwnerReviewFacts & { to: string; dedupeKey: string },
): Promise<EmailOutcome> {
  const company = opts.vendorName.trim() || 'your company';
  const who = opts.submitterName?.trim() || opts.submitterEmail;
  const due = formatDeadline(opts.decideBy);
  const seats = vendorSeatsUrl(c.env, opts.vendorSlug);
  const lead = `${who} asked to manage ${company} on AEC Integrations. You hold an owner seat for ${company}, so we are asking you first.`;
  const leadHtml = `${escapeHtml(who)} asked to manage <strong>${escapeHtml(company)}</strong> on AEC Integrations. You hold an owner seat for ${escapeHtml(company)}, so we are asking you first.`;
  const choice =
    'Accept sends them a seat invite to the work email below. Their seat will not be an owner seat. Decline tells them the claim was not approved.';
  const fallback = `If no owner decides by ${due}, AEC Integrations reviews the claim instead.`;
  const table: EmailTableRow[] = [
    ['Name', opts.submitterName?.trim() || 'not given', PLAIN],
    ['Title', opts.submitterTitle?.trim() || 'not given', PLAIN],
    ['Work email', opts.submitterEmail, PLAIN],
    ['LinkedIn', opts.submitterLinkedinUrl ?? 'not supplied', PLAIN],
    ...(opts.contextProductName
      ? ([['Came from', opts.contextProductName, PLAIN]] as EmailTableRow[])
      : []),
    ['Their note', opts.comments, PLAIN],
    ['Decide by', due],
  ];
  const shared = (link: LinkTagger) => ({
    preheader: `Decide by ${due}.`,
    heading: `${who} wants to join ${company}`,
    table,
    ...(seats ? { cta: { label: 'Review in Seats', url: link(seats) } } : {}),
    note: `You get this email because you hold an owner seat for ${company} on AEC Integrations.`,
  });
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'claim-owner-review',
    // Both are typed text (the claimant's name, the company name), so each is
    // collapsed to one line of at most 80 characters before it reaches a header.
    subject: `${subjectSafe(who)} wants to join ${subjectSafe(company)} on AEC Integrations`,
    render: (link) =>
      houseBody(
        shared(link),
        [lead, choice, fallback],
        [leadHtml, escapeHtml(choice), escapeHtml(fallback)],
      ),
    dedupeKey: opts.dedupeKey,
    entity: { type: 'vendor_request', id: opts.requestId },
  });
}

/**
 * `claim-owner-review-reminder`: no owner has decided a routed claim and the 7-day
 * deadline is at most 2 days away (AECI-1513, `STAGE_2_VENDOR_PORTAL_SPEC.md` §11a.10).
 * Sent by the daily `claim_owner_fallback` cron before its fallback step, only to an
 * owner whose `claim-owner-review` went out. Keyed
 * `claim-owner-review-reminder:{requestId}:{profileId}`, so the daily runs inside the
 * window send it once. Same plain fact table as the first email.
 */
export function sendClaimOwnerReviewReminderEmail(
  c: EmailContext,
  opts: ClaimOwnerReviewFacts & { to: string; dedupeKey: string },
): Promise<EmailOutcome> {
  const company = opts.vendorName.trim() || 'your company';
  const who = opts.submitterName?.trim() || opts.submitterEmail;
  const due = formatDeadline(opts.decideBy);
  const seats = vendorSeatsUrl(c.env, opts.vendorSlug);
  const lead = `${who} asked to manage ${company} on AEC Integrations, and no owner has decided yet.`;
  const leadHtml = `${escapeHtml(who)} asked to manage <strong>${escapeHtml(company)}</strong> on AEC Integrations, and no owner has decided yet.`;
  const fallback = `If no owner decides by ${due}, AEC Integrations reviews the claim instead.`;
  const choice =
    'Accept sends them a seat invite to the work email below. Their seat will not be an owner seat. Decline tells them the claim was not approved.';
  const table: EmailTableRow[] = [
    ['Name', opts.submitterName?.trim() || 'not given', PLAIN],
    ['Title', opts.submitterTitle?.trim() || 'not given', PLAIN],
    ['Work email', opts.submitterEmail, PLAIN],
    ['LinkedIn', opts.submitterLinkedinUrl ?? 'not supplied', PLAIN],
    ...(opts.contextProductName
      ? ([['Came from', opts.contextProductName, PLAIN]] as EmailTableRow[])
      : []),
    ['Their note', opts.comments, PLAIN],
    ['Decide by', due],
  ];
  const shared = (link: LinkTagger) => ({
    preheader: `Decide by ${due}.`,
    heading: `${who} is still waiting to join ${company}`,
    table,
    ...(seats ? { cta: { label: 'Review in Seats', url: link(seats) } } : {}),
    note: `You get this email because you hold an owner seat for ${company} on AEC Integrations.`,
  });
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'claim-owner-review-reminder',
    subject: `Reminder: decide by ${due} whether ${subjectSafe(who)} joins ${subjectSafe(company)}`,
    render: (link) =>
      houseBody(
        shared(link),
        [lead, fallback, choice],
        [leadHtml, escapeHtml(fallback), escapeHtml(choice)],
      ),
    dedupeKey: opts.dedupeKey,
    entity: { type: 'vendor_request', id: opts.requestId },
  });
}

/** The portal's "Proposed products" tab for a vendor, or `null`. */
function vendorProposalsUrl(env: Env, vendorSlug: string | null): string | null {
  const base = siteUrl(env);
  return base && vendorSlug ? `${base}/vendor/${encodeURIComponent(vendorSlug)}/proposals` : null;
}

/** What `product-proposal-owner-review` names. */
export interface ProductProposalOwnerReviewFacts {
  proposalId: string;
  vendorName: string;
  /** For the `/vendor/{slug}/proposals` button. `null` drops the button. */
  vendorSlug: string | null;
  productName: string;
}

/**
 * `product-proposal-owner-review`: AEC Integrations proposed a new product for a company
 * that owns its record, so each owner seat is asked to accept or decline it (AECI-1417,
 * `STAGE_2_VENDOR_PORTAL_SPEC.md` §6.22, ADR 0042). Sent from the promote Workflow's
 * post-commit hooks once the proposal commits, one per owner seat, keyed
 * `product-proposal-owner-review:{proposalId}:{profileId}`, so a replayed hook sends
 * nothing twice.
 *
 * The product name is the review app's curated text, still `PLAIN`: it goes to a third
 * party and is never a link.
 */
export function sendProductProposalOwnerReviewEmail(
  c: EmailContext,
  opts: ProductProposalOwnerReviewFacts & { to: string; dedupeKey: string },
): Promise<EmailOutcome> {
  const company = opts.vendorName.trim() || 'your company';
  const product = opts.productName.trim() || 'a new product';
  const proposals = vendorProposalsUrl(c.env, opts.vendorSlug);
  const lead = `AEC Integrations found ${product} and would like to list it under ${company}. ${company} owns its listing, so the product is not added unless an owner accepts it.`;
  const leadHtml = `AEC Integrations found <strong>${escapeHtml(product)}</strong> and would like to list it under ${escapeHtml(company)}. ${escapeHtml(company)} owns its listing, so the product is not added unless an owner accepts it.`;
  const choice =
    'Accept adds the product exactly as shown, and you can edit it afterwards. Decline means it is not added. Nothing changes until an owner decides.';
  const table: EmailTableRow[] = [
    ['Product', product, PLAIN],
    ['Company', company, PLAIN],
  ];
  const shared = (link: LinkTagger) => ({
    preheader: `An owner decides whether ${subjectSafe(product)} is listed.`,
    heading: `New product proposed for ${company}`,
    table,
    ...(proposals ? { cta: { label: 'Review proposed products', url: link(proposals) } } : {}),
    note: `You get this email because you hold an owner seat for ${company} on AEC Integrations.`,
  });
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'product-proposal-owner-review',
    // Both are curated or typed text, so each is collapsed to one line before a header.
    subject: `New product proposed for ${subjectSafe(company)}: ${subjectSafe(product)}`,
    render: (link) => houseBody(shared(link), [lead, choice], [leadHtml, escapeHtml(choice)]),
    dedupeKey: opts.dedupeKey,
    entity: { type: 'product_proposal', id: opts.proposalId },
  });
}

/** One claim the owner fallback handed to AECi, for the operator digest. */
export interface ClaimOwnerFallbackSummary {
  requestId: string;
  /** `null` when the vendor row is gone. */
  vendorName: string | null;
  submitterEmail: string;
  submitterName: string | null;
  createdAt: string;
  routedToOwnersAt: string;
  adminUrl: string | null;
}

/**
 * `claim-owner-fallback-alert`: the daily `claim_owner_fallback` cron moved claims the
 * owners left undecided for 7 days back to AECi (AECI-1368). One digest per run,
 * keyed on the sorted claim ids, so a replayed run sends nothing. Recipient is
 * `SUPPORT_EMAIL`; absent, `'skipped'`.
 */
export function sendClaimOwnerFallbackAlert(
  c: EmailContext,
  opts: { to: string | undefined; rows: readonly ClaimOwnerFallbackSummary[] } & SendDedupe,
): Promise<EmailOutcome> {
  const { rows } = opts;
  const one = rows.length === 1;
  const plural = one ? '' : 's';
  const sections = (link: LinkTagger) =>
    rows.map((r) => {
      const detail: Array<[string, string]> = [
        ['Claimant', r.submitterEmail],
        ['Name', r.submitterName ?? 'not given'],
        ['Submitted', formatDeadline(r.createdAt)],
        ['Sent to owners', formatDeadline(r.routedToOwnersAt)],
        ['Request id', r.requestId],
      ];
      if (r.adminUrl) detail.push(['Administer', link(r.adminUrl)]);
      return { heading: r.vendorName ?? '(company removed)', rows: detail };
    });
  const intro =
    `${rows.length} claim${plural} on ${one ? 'a company' : 'companies'} with owner seats ` +
    `${one ? 'was' : 'were'} not decided by the owners within 7 days. ` +
    `${one ? 'It is' : 'They are'} now in the claim queue for AECi to review.`;
  const base = siteUrl(c.env);
  const shared = (link: LinkTagger) => ({
    preheader: `${rows.length} claim${plural} now waiting on AECi.`,
    heading: `${rows.length} claim${plural} handed back by the owners`,
    sections: sections(link),
    ...(base ? { cta: { label: 'Open the claim queue', url: link(`${base}/admin/claims`) } } : {}),
  });
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'claim-owner-fallback-alert',
    subject: `[AECi] ${rows.length} claim${plural} not decided by the owners in 7 days`,
    render: (link) => houseBody(shared(link), [intro], [escapeHtml(intro)]),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/** One subscription the daily Stripe reconcile changed, for the operator alert. */
export interface StripeReconcileChangeSummary {
  subscriptionId: string;
  /** `null` when no billing account matched the subscription. */
  vendorName: string | null;
  vendorId: string | null;
  /** The Stripe status the run read, e.g. `active` or `canceled`. */
  status: string;
  granted: number;
  ended: number;
  /** The run cancelled a live subscription whose licenses a ban ended, because the
   *  ban's own cancel never landed (AECI-1589). */
  banCancelledNow: boolean;
  /** The run recorded the Managed plan acceptance a missed checkout webhook lost. */
  acceptanceBackfilled: boolean;
  /** The run set the empty billing email to the buyer's, as the checkout webhook would. */
  billingEmailBackfilled: boolean;
  /** The Managed Plan Agreement version the monthly catch-up bound (AECI-1690). Absent or
   *  `null`: none. */
  termsBound?: string | null;
}

/**
 * `stripe-reconcile-alert`: the daily `stripe_reconcile` cron changed licenses or a
 * subscription, so a Stripe webhook or the ban's cancel was missed (AECI-1503,
 * `STAGE_2_PAID_TIERS_SPEC.md` §7.6 point 2). One alert per run, keyed on the day and
 * the sorted subscription ids. Recipient is `SUPPORT_EMAIL`; absent, `'skipped'`.
 */
export function sendStripeReconcileAlert(
  c: EmailContext,
  opts: { to: string | undefined; rows: readonly StripeReconcileChangeSummary[] } & SendDedupe,
): Promise<EmailOutcome> {
  const { rows } = opts;
  const one = rows.length === 1;
  const plural = one ? '' : 's';
  const base = siteUrl(c.env);
  const sections = (link: LinkTagger) =>
    rows.map((r) => {
      const detail: Array<[string, string]> = [
        ['Stripe plan', r.subscriptionId],
        ['Stripe status', r.status],
        ['Subscriptions granted', String(r.granted)],
        ['Subscriptions ended', String(r.ended)],
      ];
      if (r.banCancelledNow) detail.push(['Ban cancel', 'cancelled now, the vendor is banned']);
      if (r.acceptanceBackfilled) {
        detail.push(['Acceptance', 'backfilled from the Checkout Session']);
      }
      if (r.billingEmailBackfilled) {
        detail.push(['Billing email', 'set from the Checkout Session']);
      }
      if (r.termsBound) {
        detail.push([
          'Agreement version',
          `bound to ${r.termsBound}: a monthly renewal the webhook missed`,
        ]);
      }
      if (base && r.vendorId) {
        detail.push([
          'Administer',
          link(`${base}/admin/vendors/${encodeURIComponent(r.vendorId)}`),
        ]);
      }
      return { heading: r.vendorName ?? '(no billing account matched)', rows: detail };
    });
  const intro =
    `The daily Stripe reconcile changed ${rows.length} Stripe plan${plural}. ` +
    `A Stripe webhook did not arrive for ${one ? 'it' : 'them'}, or a ban or unban hook failed. ` +
    'The subscriptions now match Stripe. Check the webhook endpoint in Stripe.';
  const shared = (link: LinkTagger) => ({
    preheader: `${rows.length} Stripe plan${plural} fixed by the Stripe reconcile.`,
    heading: `Stripe reconcile changed ${rows.length} Stripe plan${plural}`,
    sections: sections(link),
  });
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'stripe-reconcile-alert',
    subject: `[AECi] Stripe reconcile changed ${rows.length} Stripe plan${plural}`,
    render: (link) => houseBody(shared(link), [intro], [escapeHtml(intro)]),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/** How much of a failure the alert quotes. The whole record is the `job_runs` row. */
const CRON_FAILURE_REASON_MAX_CHARS = 1000;
const CRON_FAILURE_DETAIL_MAX_CHARS = 2000;

function clipped(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}... (cut, see job_runs)` : value;
}

/**
 * `cron-job-failed-alert`: a scheduled job really failed (AECI-1587,
 * `docs/OBSERVABILITY.md` §Alerts). One alert per job, UTC day and reason. Recipient
 * is `SUPPORT_EMAIL`; absent, `'skipped'`.
 */
export function sendCronJobFailedAlert(
  c: EmailContext,
  opts: {
    to: string | undefined;
    job: string;
    reason: string;
    detail?: unknown;
    failedAt: string;
    attempts: number;
  } & SendDedupe,
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const reason = clipped(opts.reason, CRON_FAILURE_REASON_MAX_CHARS);
  const facts: Array<[string, string]> = [
    ['Job', opts.job],
    ['Environment', tierLabel(c.env)],
    ['Deployed commit', c.env.COMMIT_SHA ?? 'unknown'],
    ['Failed at', opts.failedAt],
    ['Attempts', String(opts.attempts)],
    ['Reason', reason],
  ];
  if (opts.detail !== undefined) {
    facts.push(['Detail', clipped(JSON.stringify(opts.detail), CRON_FAILURE_DETAIL_MAX_CHARS)]);
  }
  facts.push(['Runbook', 'docs/runbooks/alerts.md, "A scheduled job failed"']);
  const intro =
    `The scheduled job ${opts.job} failed and will not retry. ` +
    'It sends this once per day for each different reason.';
  const shared = (link: LinkTagger) => ({
    preheader: reason.slice(0, 120),
    heading: `Scheduled job failed: ${opts.job}`,
    table: facts,
    ...(base ? { cta: { label: 'Open system status', url: link(`${base}/admin/system`) } } : {}),
  });
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'cron-job-failed-alert',
    subject: `[AECi] Scheduled job failed: ${opts.job}`,
    render: (link) => houseBody(shared(link), [intro], [escapeHtml(intro)]),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/** The paths that grant a vendor seat (AECI-2405, AECI-2428), as the alert names them. */
const SEAT_GRANT_PATH_LABELS: Record<string, string> = {
  invite_accept: 'Invite accepted by the account itself',
  claim_grant: 'Claim approved by an operator',
  claim_offer: 'Claim approved on submit by a claim offer',
  admin_provision: 'Seat added by an operator',
  seat_unban: 'Seat holder unbanned by an operator',
};

/**
 * `seat-login-refused-alert` (AECI-2405, `docs/AUTH_AND_RLS.md` §3.2): a vendor seat
 * was refused because the account has a sign-in we could not confirm. Recipient is
 * `SUPPORT_EMAIL`; absent, `'skipped'`. Production only (registry `envRule`).
 *
 * It names the vendor, the path, the target user id and the runbook section. It never
 * names an email address: the operator reads the address from the invite or the claim,
 * and the runbook says to reply only there.
 */
export function sendSeatLoginRefusedAlert(
  c: EmailContext,
  opts: {
    to: string | undefined;
    vendorId: string;
    vendorName: string | null;
    path: string;
    reason: string;
    targetUserId: string;
    identityCount: number;
  } & SendDedupe,
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const vendor = opts.vendorName ?? opts.vendorId;
  const facts: EmailTableRow[] = [
    ['Vendor', vendor, { plain: true }],
    ['Vendor id', opts.vendorId],
    ['Path', SEAT_GRANT_PATH_LABELS[opts.path] ?? opts.path],
    ['Target user id', opts.targetUserId],
    [
      'Reason',
      opts.reason === 'unconfirmed_account'
        ? 'The account has never confirmed its email address'
        : `${opts.identityCount} sign-in method(s) we could not confirm`,
    ],
    ['Environment', tierLabel(c.env)],
    [
      'Runbook',
      'docs/runbooks/account-requests.md, "A seat was refused for a sign-in we could not confirm"',
    ],
  ];
  const intro =
    `A vendor seat at ${vendor} was not granted. The account has a sign-in method we could not confirm, so it may belong to someone other than the address owner. ` +
    'Nothing was changed. Follow the runbook before you retry the grant. It sends this once per day for each account.';
  const shared = (link: LinkTagger) => ({
    preheader: `Seat refused at ${vendor}: a sign-in we could not confirm.`,
    heading: 'A vendor seat was refused',
    table: facts,
    ...(base
      ? {
          cta: {
            label: 'Open the vendor',
            url: link(`${base}/admin/vendors/${encodeURIComponent(opts.vendorId)}`),
          },
        }
      : {}),
  });
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'seat-login-refused-alert',
    subject: `[AECi] Vendor seat refused: a sign-in we could not confirm`,
    render: (link) => houseBody(shared(link), [intro], [escapeHtml(intro)]),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/**
 * `litigation-hold-reminder` (AECI-1638, `ADMIN_PANEL_SPEC.md` §5.22b): a litigation hold
 * has been open more than 90 days. Sent by the daily legal retention job to
 * `SUPPORT_EMAIL`, at most once every 30 days per hold (`lib/litigation-hold-reminder.ts`
 * reads the ledger for that). It names the scope, the vendor, the reason, the matter
 * reference and the age, and links `/admin/legal` to release or keep the hold. The reason
 * is the operator's own internal note. No vendor or person receives it.
 */
export function sendLitigationHoldReminder(
  c: EmailContext,
  opts: {
    to: string | undefined;
    holdId: string;
    scope: 'global' | 'vendor';
    vendorName: string | null;
    vendorId: string | null;
    reason: string;
    matterReference: string | null;
    placedAt: string;
    ageDays: number;
  } & Pick<SendDedupe, 'dedupeKey'>,
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const scope =
    opts.scope === 'global'
      ? 'Global: the retention prune deletes nothing'
      : `Vendor: ${opts.vendorName ?? opts.vendorId ?? 'unknown'}`;
  const facts: EmailTableRow[] = [
    ['Scope', scope, { plain: true }],
    ['Reason', opts.reason, { plain: true }],
    ['Matter', opts.matterReference ?? 'none given', { plain: true }],
    ['Placed', opts.placedAt],
    ['Open for', `${opts.ageDays} days`],
    ['Environment', tierLabel(c.env)],
    ['Runbook', 'docs/runbooks/legal.md, "Litigation hold notice"'],
  ];
  const intro =
    `A litigation hold has been open for ${opts.ageDays} days. While it is open, the retention prune keeps records past their promised period. ` +
    'Release it on /admin/legal if the matter has ended, or keep it if the matter is still open. This reminder repeats every 30 days while the hold stays open.';
  const shared = (link: LinkTagger) => ({
    preheader: `Hold open for ${opts.ageDays} days: release it or keep it.`,
    heading: 'A litigation hold is still open',
    table: facts,
    ...(base ? { cta: { label: 'Open the legal page', url: link(`${base}/admin/legal`) } } : {}),
  });
  return sendTransactionalEmail(c, {
    to: opts.to ?? '',
    template: 'litigation-hold-reminder',
    subject: `[AECi] Litigation hold open for ${opts.ageDays} days`,
    render: (link) => houseBody(shared(link), [intro], [escapeHtml(intro)]),
    dedupeKey: opts.dedupeKey,
    entity: { type: 'litigation_hold', id: opts.holdId },
  });
}

/**
 * Operator alert: a feedback submission (`POST /api/feedback`).
 *
 * House layout, like its sibling `landing-signup`. The facts ride the layout's `table`.
 * The visitor-sent rows are `plain` (AECI-2412): a `Referrer` URL or a URL typed as an
 * answer shows as text, never as a link from our sender.
 *
 * The single Forest CTA is `/admin/audience`, whose Feedback inbox is this alert's screen
 * equivalent (AECI-586). No `PUBLIC_SITE_URL` means no button.
 */
export function sendLandingFeedbackNotification(
  c: EmailContext,
  opts: {
    email: string | null;
    features: string | null;
    tools: string | null;
    subscribed: boolean;
    city: string | null;
    region: string | null;
    country: string | null;
    referrer: string | null;
  },
): Promise<EmailOutcome> {
  // AECI-2412: the visitor typed or sent every value but `Subscribed`, so none of
  // them renders as a link.
  const rows: EmailTableRow[] = [
    ['From', opts.email ?? '(anonymous)', PLAIN],
    ['Features requested', opts.features ?? '(none)', PLAIN],
    ['Tools/software', opts.tools ?? '(none)', PLAIN],
    ['Subscribed', opts.subscribed ? 'yes' : 'no'],
    ['Location', `${opts.city ?? '—'}, ${opts.region ?? '—'}, ${opts.country ?? '—'}`, PLAIN],
    ['Referrer', opts.referrer ?? '—', PLAIN],
  ];
  const base = siteUrl(c.env);
  const intro = 'Someone just submitted feedback on AEC Integrations.';
  // The `Referrer` row is a recorded fact, not a link we built, so it is not tagged.
  const shared = (link: LinkTagger) => ({
    preheader: `New feedback from ${opts.email ?? 'an anonymous visitor'}.`,
    heading: 'New feedback submitted',
    table: rows,
    ...(base
      ? { cta: { label: 'Open the feedback inbox', url: link(`${base}/admin/audience`) } }
      : {}),
  });

  return sendTransactionalEmail(c, {
    to: c.env.SUPPORT_EMAIL ?? '',
    template: 'landing-feedback',
    subject: '[AECi] New feedback submitted',
    render: (link) => houseBody(shared(link), [intro], [escapeHtml(intro)]),
  });
}

/** One line of visitor text for a subject: whitespace collapsed, at most 80 characters. */
function subjectSafe(text: string): string {
  return excerpt(text.replace(/\s+/g, ' '), 80);
}

/** A typed-in listing as `POST /api/requests/listing` saved it (AECI-1293). */
export interface ListingRequestSummary {
  /** The `listing_requests.id` of the saved row. */
  requestId: string;
  listingName: string;
  website: string;
  submitterEmail: string;
  submitterName: string | null;
  /** Title, else a pre-AECI-1649 role (`claimantTitle`). */
  submitterTitle: string | null;
  submitterLinkedinUrl: string | null;
  /** AECI-1617: the company's legal name. Null only on a pre-AECI-1617 pending row. */
  companyLegalName: string | null;
  /** AECI-1705: ISO 3166-1 alpha-2. Null only on a pending row parked before the field. */
  companyCountry: string | null;
  /** "Additional comments", `''` when none. */
  body: string;
  /** AECI-1063: "How did you find AEC Integrations?", null when not answered. */
  foundVia: string | null;
  /** AECI-1063: its follow-up answer, null when none. */
  foundViaDetail: string | null;
}

/** The "How did you find AEC Integrations?" answers as the form words them (English,
 *  like every operator email). The web labels are `found-via-labels.ts`. */
const FOUND_VIA_EMAIL_LABELS: Readonly<Record<FoundVia, string>> = {
  search: 'Google or another search engine',
  ai_tool: 'ChatGPT, Claude, Perplexity or another AI tool',
  linkedin: 'LinkedIn',
  colleague: 'A colleague or word of mouth',
  vendor: 'A vendor or software company',
  event: 'An event or conference',
  other: 'Something else',
};

/** A stored found-via answer as one line: the label, then the follow-up if any. */
function foundViaLine(foundVia: string | null, detail: string | null): string {
  if (!foundVia) return 'Not answered';
  const label = FOUND_VIA_EMAIL_LABELS[foundVia as FoundVia] ?? foundVia;
  return detail ? `${label}: ${detail}` : label;
}

/**
 * Operator alert: a visitor asked us to add a product or company we do not list, from
 * the claim dialog or the listing request page (AECI-1293, `VENDOR_PROGRAM_PAGE_SPEC.md`
 * §15.4). To `SUPPORT_EMAIL`, reply-to the submitter, so answering is one click.
 *
 * **The working record** (AECI-1705). There is no admin queue for listing requests, so
 * this email carries every field the form collects and has no call to action. Chris's
 * inbox agent files it in Linear. It is not pausable: a paused alert would leave the
 * request in D1 with no screen to find it on.
 *
 * Every visitor-typed value is `plain`: the name, the website, the email and the rest
 * are typed, not verified, so AECi's markup must never turn them into links in the
 * support inbox (the AECI-1197 rule). The visitor's receipt is `claim-received`
 * (AECI-1366), sent after this alert and bounded per address per day.
 */
export function sendListingRequestAlert(
  c: EmailContext,
  opts: { request: ListingRequestSummary } & SendDedupe,
): Promise<EmailOutcome> {
  const { request } = opts;
  const host = environmentHost(c.env);
  const country = request.companyCountry
    ? `${countryName(request.companyCountry)} (${request.companyCountry})`
    : '—';
  const rows: EmailTableRow[] = [
    ['Listing', request.listingName, { plain: true }],
    ['Website', request.website, { plain: true }],
    ['Submitter', request.submitterEmail, { plain: true }],
    ['Name', request.submitterName ?? '—', { plain: true }],
    ['Title', request.submitterTitle ?? '—', { plain: true }],
    ['LinkedIn', request.submitterLinkedinUrl ?? 'not supplied', { plain: true }],
    ['Company legal name', request.companyLegalName ?? '—', { plain: true }],
    ['Company country', country, { plain: true }],
    ['Comments', request.body || '(none)', { plain: true }],
    ['Found us via', foundViaLine(request.foundVia, request.foundViaDetail), { plain: true }],
    ['Request id', request.requestId],
  ];
  if (host) rows.push(['Environment', host]);

  const name = subjectSafe(request.listingName);
  const intro = `${request.submitterEmail} asked us to add ${name}, so they can claim it. Add the listing, then reply to this email.`;
  const shared = () => ({
    preheader: intro,
    heading: `Listing request: ${name}`,
    table: rows,
  });
  return sendTransactionalEmail(c, {
    to: c.env.SUPPORT_EMAIL ?? '',
    template: 'listing-request-alert',
    subject: `[AECi] Listing request: ${name}`,
    render: () => houseBody(shared(), [intro], [escapeHtml(intro)]),
    replyTo: request.submitterEmail,
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/**
 * The per-address, per-day ledger key of the claim receipt (AECI-1366): at most one
 * `claim-received` per address per UTC day, across claims and listing requests. The key
 * holds the address's hash, never the address (AECI-1203).
 *
 * It is also the per-request bound. A request has one address and sends its receipt
 * once, post-commit, so no request can send two. A second request from the same address
 * on the same day gets no receipt: the on-screen receipt still shows, and the claim is
 * in the queue either way.
 */
export async function claimReceivedDedupeKey(
  email: string,
  now: Date = new Date(),
): Promise<string> {
  return `claim-received:${await recipientHash(email)}:${now.toISOString().slice(0, 10)}`;
}

/** What a `claim-received` receipt is about. */
export type ClaimReceivedSubject =
  | {
      kind: 'claim';
      /** The `vendor_requests.id`. */
      requestId: string;
      /** The company claimed (a claim is on the company, AECI-1364). */
      companyName: string;
      /** The product page the claim came from, or null. */
      contextProductName: string | null;
      /** `vendor_requests.routed_to_owners_at`: set when the company's owners decide
       *  first (AECI-1368). Selects the routed variant. */
      routedToOwnersAt: string | null;
    }
  | {
      kind: 'listing';
      /** The `listing_requests.id`. */
      requestId: string;
      /** What the visitor typed. Echoed as plain text, never in the subject. */
      listingName: string;
    };

/**
 * The claimant's receipt (AECI-1366, `VENDOR_PROGRAM_PAGE_SPEC.md` §15.3 and §15.4). Sent
 * post-commit to the address typed on a claim or a typed-in listing request. It says what
 * was claimed and what happens next, and links the help page. A claim's receipt also links
 * the vendor terms they accepted. A listing request's does not, because it accepts none
 * (AECI-1705). It carries NO link that grants anything: no sign-in link, no portal link,
 * no token. A claim grants nothing until a person approves it.
 *
 * The address is typed, not verified, so the send is bounded to one per address per UTC
 * day ({@link claimReceivedDedupeKey}) and the body says what to do if they did not send
 * it. The only visitor text it echoes is a typed-in listing name, as plain text in the
 * body (the AECI-1197 rule), never in the subject.
 *
 * Routed variant: when the company's owners decide first, it says the team at the company
 * has been asked to confirm them, that an accept sends an invitation email, and that AECi
 * reviews the claim if nobody answers in 7 days.
 */
export async function sendClaimReceivedEmail(
  c: EmailContext,
  opts: { to: string; subject: ClaimReceivedSubject; now?: Date },
): Promise<EmailOutcome> {
  const { subject: about } = opts;
  const base = siteUrl(c.env);
  const support = c.env.SUPPORT_EMAIL?.trim() || undefined;

  const review =
    'A member of our team reviews every claim, and access is never granted automatically. We compare your email domain with the company website and review your LinkedIn profile if you provided one. We will email you at this address with our decision.';
  // AECI-1705: a listing request grants nothing either way, so its line says so.
  const notYou =
    about.kind === 'claim'
      ? 'If you did not make this request, you can ignore this email. No account changes unless the claim is approved.'
      : 'If you did not make this request, you can ignore this email. Nothing happens unless we add the listing.';

  let heading: string;
  let opening: string;
  let openingHtml: string;
  let next: string;
  const table: EmailTableRow[] = [];
  if (about.kind === 'claim') {
    heading = `We received your claim for ${subjectSafe(about.companyName)}`;
    opening = about.contextProductName
      ? `Thank you for claiming ${about.companyName} on AEC Integrations. You submitted it from the ${about.contextProductName} page. A claim covers the whole company, not one product.`
      : `Thank you for claiming ${about.companyName} on AEC Integrations.`;
    openingHtml = about.contextProductName
      ? `Thank you for claiming <strong>${escapeHtml(about.companyName)}</strong> on AEC Integrations. You submitted it from the <strong>${escapeHtml(about.contextProductName)}</strong> page. A claim covers the whole company, not one product.`
      : `Thank you for claiming <strong>${escapeHtml(about.companyName)}</strong> on AEC Integrations.`;
    next = about.routedToOwnersAt
      ? `The team at ${about.companyName} has been asked to confirm you. If they accept, you get an invitation email to join. If nobody answers within ${CLAIM_OWNER_REVIEW_DAYS} days, we review your claim and write to you.`
      : review;
    table.push(['Company', about.companyName]);
    if (about.contextProductName) table.push(['Came from', about.contextProductName]);
  } else {
    heading = 'We received your listing request';
    opening = 'Thank you for asking us to add a listing to AEC Integrations.';
    openingHtml = escapeHtml(opening);
    next =
      'A member of our team reviews every request. We confirm that you work for the company, using your email domain, the company website and your LinkedIn profile if you provided one. We may add the product to the directory if it meets our listing conditions. If we add it, we will email you at this address so you can complete your claim. If not, we will email you to explain why.';
    table.push(['Listing', about.listingName, { plain: true }]);
  }

  const blocks = [opening, next, notYou];
  const htmlBlocks = [openingHtml, escapeHtml(next), escapeHtml(notYou)];
  const shared = (link: LinkTagger) => ({
    preheader: next,
    heading,
    table: [
      ...table,
      ...(base
        ? ((about.kind === 'claim'
            ? [
                ['Vendor terms you accepted', link(`${base}/legal/vendor-terms`)],
                ['How claims work', link(`${base}/docs/vendors/claiming-your-listing`)],
              ]
            : // AECI-1705: a listing request accepts no terms. The vendor accepts them
              // when they claim the listing we add.
              [
                [
                  'How claiming works after we add it',
                  link(`${base}/docs/vendors/claiming-your-listing`),
                ],
                ['Listing conditions', link(`${base}/docs/trust/listing-submissions`)],
              ]) as EmailTableRow[])
        : []),
    ],
  });

  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'claim-received',
    subject: heading,
    render: (link) => houseBody(shared(link), blocks, htmlBlocks),
    dedupeKey: await claimReceivedDedupeKey(opts.to, opts.now),
    entity: {
      type: about.kind === 'claim' ? 'vendor_request' : 'listing_request',
      id: about.requestId,
    },
    ...(support ? { replyTo: support } : {}),
  });
}

/** The most `claim-confirm` mails one address gets per UTC day, across claims and
 *  listing requests (AECI-1435). */
export const CLAIM_CONFIRM_DAILY_LIMIT = 3;

/** What a `claim-confirm` email asks the visitor to confirm (AECI-1435). */
export type ClaimConfirmSubject =
  | {
      kind: 'claim';
      /** The company claimed (a claim is on the company, AECI-1364). */
      companyName: string;
      /** The product page the claim came from, or null. */
      contextProductName: string | null;
    }
  | {
      kind: 'listing';
      /** What the visitor typed. Echoed as plain text, never in the subject. */
      listingName: string;
    };

/**
 * The confirm link for a pending claim or listing request (AECI-1435, ADR 0043,
 * `VENDOR_PROGRAM_PAGE_SPEC.md` §15.3). Sent to the TYPED address right after an
 * anonymous submit. Nothing is sent to AECi and nothing is claimed until the link is
 * clicked and the page's button is pressed.
 *
 * The only link is `/claims/confirm?token=…`. The token is single-use and works for 7
 * days. The mail is never blind-copied to the operator list: the copy would be a second
 * working link ({@link SendInput.withholdOperatorCopy}).
 *
 * Two bounds, because the address is typed on an anonymous form. The key
 * `claim-confirm:{pendingId}` makes it one mail per submit. And at most
 * {@link CLAIM_CONFIRM_DAILY_LIMIT} per address per UTC day, counted from the send
 * ledger by the address's hash, so a caller rotating IPs cannot fill an inbox. Over the
 * bound the send is recorded as a `duplicate` and nothing goes. Two submits racing the
 * count can each send, so the bound is "about three", not a hard cap.
 */
export async function sendClaimConfirmEmail(
  c: EmailContext,
  opts: {
    to: string;
    pendingId: string;
    token: string;
    subject: ClaimConfirmSubject;
    now?: Date;
  },
): Promise<EmailOutcome> {
  const { subject: about } = opts;
  const now = opts.now ?? new Date();
  const db = ledgerDb(c.env);
  const hash = await hashRecipient(opts.to);
  const dayStart = `${now.toISOString().slice(0, 10)}T00:00:00.000Z`;
  const entity = { type: 'request_confirmation', id: opts.pendingId };
  const held = await countHeldSends(db, {
    notificationId: 'claim-confirm',
    recipientHash: hash,
    since: dayStart,
  });
  if (held >= CLAIM_CONFIRM_DAILY_LIMIT) {
    emit(c, 'duplicate', 'claim-confirm');
    await recordSend(db, {
      notificationId: 'claim-confirm',
      recipientHash: hash,
      tier: tierLabel(c.env),
      entity,
      outcome: 'duplicate',
    });
    return 'duplicate';
  }

  const base = siteUrl(c.env);
  const confirmUrl = base ? `${base}/claims/confirm?token=${encodeURIComponent(opts.token)}` : null;

  let heading: string;
  let opening: string;
  let openingHtml: string;
  let cta: string;
  const table: EmailTableRow[] = [];
  if (about.kind === 'claim') {
    heading = `Confirm your claim for ${subjectSafe(about.companyName)}`;
    opening = about.contextProductName
      ? `Someone asked to claim ${about.companyName} on AEC Integrations with this email address, from the ${about.contextProductName} page. A claim covers the whole company. Confirm it was you, and we send the claim for review.`
      : `Someone asked to claim ${about.companyName} on AEC Integrations with this email address. Confirm it was you, and we send the claim for review.`;
    openingHtml = about.contextProductName
      ? `Someone asked to claim <strong>${escapeHtml(about.companyName)}</strong> on AEC Integrations with this email address, from the <strong>${escapeHtml(about.contextProductName)}</strong> page. A claim covers the whole company. Confirm it was you, and we send the claim for review.`
      : `Someone asked to claim <strong>${escapeHtml(about.companyName)}</strong> on AEC Integrations with this email address. Confirm it was you, and we send the claim for review.`;
    cta = 'Confirm your claim';
    table.push(['Company', about.companyName]);
    if (about.contextProductName) table.push(['Came from', about.contextProductName]);
  } else {
    heading = 'Confirm your listing request';
    opening =
      'Someone asked us to add a listing to AEC Integrations with this email address. Confirm it was you, and we send the request to our team.';
    openingHtml = escapeHtml(opening);
    cta = 'Confirm your request';
    table.push(['Listing', about.listingName, { plain: true }]);
  }
  const expiry = `This link works for ${REQUEST_CONFIRMATION_DAYS} days.`;
  const notYou = 'If you did not send this, ignore this email. Nothing happens unless you click.';
  const blocks = [opening, expiry, notYou];
  const htmlBlocks = [openingHtml, escapeHtml(expiry), escapeHtml(notYou)];
  const shared = (link: LinkTagger) => ({
    preheader: `${cta}. ${expiry}`,
    heading,
    table,
    ...(confirmUrl ? { cta: { label: cta, url: link(confirmUrl) } } : {}),
  });

  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'claim-confirm',
    subject: heading,
    render: (link) => houseBody(shared(link), blocks, htmlBlocks),
    dedupeKey: `claim-confirm:${opts.pendingId}`,
    entity,
    withholdOperatorCopy: true,
  });
}

/** A product request as `POST /api/vendor/product-requests` saved it (AECI-1377). */
export interface ProductRequestSummary {
  /** The `product_requests.id` of the saved row. */
  requestId: string;
  name: string;
  maker: string;
  website: string | null;
  /** "Anything we should know?", `''` when none. */
  body: string;
  vendorName: string;
  contextProductName: string;
  /** The requesting seat's session email, or `null` when the session carried none. */
  requesterEmail: string | null;
}

/**
 * Operator alert: a seated vendor asked us to add the other product of an integration
 * (AECI-1377, `STAGE_2_VENDOR_PORTAL_SPEC.md` §4.7.6). To `SUPPORT_EMAIL`, reply-to the
 * requesting seat. The CTA opens `/admin/requests`, where the request waits either way,
 * which is why the entry is pausable.
 *
 * Every vendor-typed value is `plain`, so AECi's markup never turns it into a link in
 * the support inbox (the AECI-1197 rule).
 */
export function sendProductRequestAlert(
  c: EmailContext,
  opts: { request: ProductRequestSummary } & SendDedupe,
): Promise<EmailOutcome> {
  const { request } = opts;
  const base = siteUrl(c.env);
  const host = environmentHost(c.env);
  const rows: EmailTableRow[] = [
    ['Product', request.name, { plain: true }],
    ['Made by', request.maker, { plain: true }],
    ['Website', request.website ?? 'not supplied', { plain: true }],
    ['Vendor', request.vendorName, { plain: true }],
    ['Asked from', request.contextProductName, { plain: true }],
    ['Seat', request.requesterEmail ?? 'not known', { plain: true }],
    ['Note', request.body || '(none)', { plain: true }],
    ['Request id', request.requestId],
  ];
  if (host) rows.push(['Environment', host]);

  const name = subjectSafe(request.name);
  const vendor = subjectSafe(request.vendorName);
  const intro = `${vendor} asked us to add ${name}, so they can list an integration with it. Add and promote the product, or find it in the catalog, then decide the request on the requests screen.`;
  const shared = (link: LinkTagger) => ({
    preheader: intro,
    heading: `Product request: ${name}`,
    table: rows,
    ...(base
      ? { cta: { label: 'Open the requests queue', url: link(`${base}/admin/requests`) } }
      : {}),
  });
  return sendTransactionalEmail(c, {
    to: c.env.SUPPORT_EMAIL ?? '',
    template: 'product-request-alert',
    subject: `[AECi] Product request: ${name}`,
    render: (link) => houseBody(shared(link), [intro], [escapeHtml(intro)]),
    ...(request.requesterEmail ? { replyTo: request.requesterEmail } : {}),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/** An early-unassign request as `POST /api/vendor/licenses/:id/release-request` saved
 *  it (AECI-1373). */
export interface LicenseReleaseRequestSummary {
  /** The `license_release_requests.id` of the saved row. */
  requestId: string;
  licenseId: string;
  vendorName: string;
  /** The product the license is on. */
  productName: string;
  /** `LICENSE_SOURCES`. */
  licenseSource: string;
  /** The license's scheduled end, ISO. `null` = monthly. */
  endsAt: string | null;
  /** The owner's reason. */
  reason: string;
  /** The requesting seat's session email, or `null` when the session carried none. */
  requesterEmail: string | null;
}

/**
 * Operator alert: an owner seat asked AECi to take a license off its product before
 * renewal (AECI-1373, `VENDOR_SIGNUP_PROCESS.md` decision 11, `ADMIN_PANEL_SPEC.md`
 * §5.17). To `SUPPORT_EMAIL`, reply-to the requesting seat, the `listing-request-alert`
 * shape. The CTA opens `/admin/requests`, where the request waits either way, which is
 * why the entry is pausable.
 *
 * The reason is vendor-typed, so it is `plain` (the AECI-1197 rule), as are the
 * vendor and product names.
 */
export function sendLicenseReleaseRequestAlert(
  c: EmailContext,
  opts: { request: LicenseReleaseRequestSummary } & SendDedupe,
): Promise<EmailOutcome> {
  const { request } = opts;
  const base = siteUrl(c.env);
  const host = environmentHost(c.env);
  const rows: EmailTableRow[] = [
    ['Vendor', request.vendorName, { plain: true }],
    ['Product', request.productName, { plain: true }],
    ['Subscription source', request.licenseSource],
    ['Term ends', request.endsAt ? request.endsAt.slice(0, 10) : 'monthly, no end date'],
    ['Seat', request.requesterEmail ?? 'not known', { plain: true }],
    ['Reason', request.reason, { plain: true }],
    ['Subscription id', request.licenseId],
    ['Request id', request.requestId],
  ];
  if (host) rows.push(['Environment', host]);

  const vendor = subjectSafe(request.vendorName);
  const product = subjectSafe(request.productName);
  const intro = `${vendor} asked us to take its subscription off ${product} before renewal. Approve it to put the subscription back in their pool, or decline it with a reason, on the requests screen.`;
  const shared = (link: LinkTagger) => ({
    preheader: intro,
    heading: `Early unassign request: ${product}`,
    table: rows,
    ...(base
      ? { cta: { label: 'Open the requests queue', url: link(`${base}/admin/requests`) } }
      : {}),
  });
  return sendTransactionalEmail(c, {
    to: c.env.SUPPORT_EMAIL ?? '',
    template: 'license-release-request-alert',
    subject: `[AECi] Early unassign request: ${vendor}, ${product}`,
    render: (link) => houseBody(shared(link), [intro], [escapeHtml(intro)]),
    ...(request.requesterEmail ? { replyTo: request.requesterEmail } : {}),
    dedupeKey: opts.dedupeKey,
    entity: opts.entity,
  });
}

/** What the decision email says (AECI-1377). One template, three outcomes. */
export type ProductRequestDecision =
  | { outcome: 'added'; productName: string; productSlug: string }
  | { outcome: 'already_listed'; productName: string; productSlug: string }
  | { outcome: 'declined'; reason: string };

export interface ProductRequestDecidedEmail {
  to: string;
  requestId: string;
  /** The name the vendor typed. */
  requestName: string;
  /** `null` when the vendor row is gone. The email then has no button. */
  vendorSlug: string | null;
  /** The vendor's own product the request came from: the deep link's tab. `null`
   *  when that product is gone. The email then has no button. */
  contextProductSlug: string | null;
  decision: ProductRequestDecision;
  /** `product-request-decided:{requestId}`. The caller owns it. */
  dedupeKey: string;
}

/**
 * `product-request-decided` (AECI-1377, §4.7.6): tells the seat that asked what AECi
 * decided. One template with three variants, under one dedupe key per request.
 *
 *   - `added`: "{product} is now listed. Add your integration."
 *   - `already_listed`: "{name} was already listed as {catalog name}. Add your integration."
 *   - `declined`: "We will not add {name}." and the reason, which the vendor is shown.
 *     Never an internal note.
 *
 * The CTA on the first two is the deep link into the context product's Integrations
 * tab with the form open and the product preselected
 * ({@link vendorProductIntegrationsUrl}). It is omitted when `PUBLIC_SITE_URL` is unset,
 * or when the vendor or its product is gone.
 * The typed name and the reason are vendor or operator text, so they are escaped.
 */
export function sendProductRequestDecidedEmail(
  c: EmailContext,
  opts: ProductRequestDecidedEmail,
): Promise<EmailOutcome> {
  const typed = subjectSafe(opts.requestName);
  const { decision } = opts;
  let subject: string;
  let heading: string;
  let text: string[];
  let html: string[];
  let url: string | null = null;
  if (decision.outcome === 'declined') {
    subject = `We will not add ${typed} to AEC Integrations`;
    heading = `We will not add ${typed}`;
    const lead = `We will not add ${opts.requestName}.`;
    const leadHtml = `We will not add <strong>${escapeHtml(opts.requestName)}</strong>.`;
    const reason = `Our reason: ${decision.reason}`;
    const reasonHtml = `Our reason: <em>${escapeHtml(decision.reason)}</em>`;
    const next = 'If something has changed, you can ask again from the Integrations tab.';
    text = [lead, reason, next];
    html = [leadHtml, reasonHtml, next];
  } else {
    url =
      opts.vendorSlug && opts.contextProductSlug
        ? vendorProductIntegrationsUrl(
            c.env,
            opts.vendorSlug,
            opts.contextProductSlug,
            decision.productSlug,
          )
        : null;
    const product = decision.productName;
    const add = 'Add your integration.';
    if (decision.outcome === 'added') {
      subject = `${subjectSafe(product)} is now listed on AEC Integrations`;
      heading = `${subjectSafe(product)} is now listed`;
      text = [`${product} is now listed. ${add}`];
      html = [`<strong>${escapeHtml(product)}</strong> is now listed. ${add}`];
    } else {
      subject = `${typed} is already listed on AEC Integrations`;
      heading = `${typed} is already listed`;
      text = [`${opts.requestName} was already listed as ${product}. ${add}`];
      html = [
        `<strong>${escapeHtml(opts.requestName)}</strong> was already listed as <strong>${escapeHtml(product)}</strong>. ${add}`,
      ];
    }
  }
  const shared = (link: LinkTagger) => ({
    preheader: heading,
    heading,
    ...(url ? { cta: { label: 'Add the integration', url: link(url) } } : {}),
  });
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'product-request-decided',
    subject,
    render: (link) => houseBody(shared(link), text, html),
    dedupeKey: opts.dedupeKey,
    entity: { type: 'product_request', id: opts.requestId },
  });
}

/**
 * What AECi tells the person who sent a correction (AECI-1948). `note` is the
 * operator's text: the optional note on a resolve, the reason on a reject. It is
 * written for the sender and is never an internal note.
 *
 * Built so AECI-1195's reply box can reuse it: that issue adds a `reply` variant here
 * and its own registry id, chosen at the `template:` below, and keeps the rest.
 */
export type CorrectionReply =
  | { kind: 'resolved'; note: string | null }
  | { kind: 'rejected'; note: string | null };

export interface CorrectionReplyEmail {
  /** The address typed on the correction form (`vendor_requests.submitter_email`). */
  to: string;
  requestId: string;
  /** The listing the correction was about, with its public path (`/products/{slug}`).
   *  `null` when the row is gone: the email then names no listing and has no button. */
  listing: { name: string; path: string } | null;
  /** When the correction was sent (`vendor_requests.created_at`). */
  sentAt: string;
  reply: CorrectionReply;
  /** `correction-decided:{requestId}`. The caller owns it. */
  dedupeKey: string;
}

/**
 * `correction-decided` (AECI-1948, `ADMIN_PANEL_SPEC.md` §5.17b): tells the person who
 * sent a correction what AECi decided, with the operator's note when one was written.
 *
 *   - `resolved`: "We reviewed your correction to {listing}, sent on {date}, and
 *     closed it." and "Our note: …" when there is one.
 *   - `rejected`: "… and did not change the listing." and "Our reason: …" when there
 *     is one.
 *
 * Reply-to is `SUPPORT_EMAIL`, so an answer reaches the support inbox, and only then
 * does the email invite one. CTA "View the listing" when `PUBLIC_SITE_URL` is set and
 * the listing still exists. The listing name and the note are escaped.
 */
export function sendCorrectionReplyEmail(
  c: EmailContext,
  opts: CorrectionReplyEmail,
): Promise<EmailOutcome> {
  const base = siteUrl(c.env);
  const support = c.env.SUPPORT_EMAIL?.trim();
  const { reply, listing } = opts;
  const sentOn = new Date(opts.sentAt).toLocaleDateString('en-US', {
    timeZone: 'UTC',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });
  const what = listing ? `your correction to ${listing.name}` : 'the correction you sent us';
  const whatHtml = listing
    ? `your correction to <strong>${escapeHtml(listing.name)}</strong>`
    : 'the correction you sent us';
  const outcome = reply.kind === 'resolved' ? 'and closed it.' : 'and did not change the listing.';
  const lead = `We reviewed ${what}, sent on ${sentOn}, ${outcome}`;
  const leadHtml = `We reviewed ${whatHtml}, sent on ${sentOn}, ${outcome}`;
  const label = reply.kind === 'resolved' ? 'Our note' : 'Our reason';
  const text = [lead];
  const html = [leadHtml];
  if (reply.note) {
    text.push(`${label}: ${reply.note}`);
    html.push(`${label}: <em>${escapeHtml(reply.note)}</em>`);
  }
  if (support) {
    const ask =
      reply.kind === 'resolved'
        ? 'If you have a question, reply to this email.'
        : 'If you have a public source we have not seen, reply to this email.';
    text.push(ask);
    html.push(ask);
  }
  const name = listing ? subjectSafe(listing.name) : null;
  const subject =
    reply.kind === 'resolved'
      ? name
        ? `We reviewed your correction to ${name}`
        : 'We reviewed your correction'
      : name
        ? `We did not change ${name} on AEC Integrations`
        : 'We did not make your correction on AEC Integrations';
  const heading =
    reply.kind === 'resolved' ? 'We reviewed your correction' : 'We did not make your correction';
  const url = base && listing ? `${base}${listing.path}` : null;
  const shared = (link: LinkTagger) => ({
    preheader: lead,
    heading,
    ...(url ? { cta: { label: 'View the listing', url: link(url) } } : {}),
  });
  return sendTransactionalEmail(c, {
    to: opts.to,
    template: 'correction-decided',
    subject,
    render: (link) => houseBody(shared(link), text, html),
    dedupeKey: opts.dedupeKey,
    entity: { type: 'vendor_request', id: opts.requestId },
    ...(support ? { replyTo: support } : {}),
  });
}

// ─── Low-level transport ───────────────────────────────────────────────────────────
// Used by the two cron digests (`scheduled.ts`). Dependency-free with an injectable
// fetch/logger. It holds no ExecutionContext, so it emits no metric itself: each digest
// job counts `aeci.email.send` through `recordEmailSend`, tagged with its registry id.

export interface EmailMessage {
  /** The digest's registry entry (AECI-1199). Labels the suppression log, and the
   *  caller tags `aeci.email.send` with it through {@link recordEmailSend}. */
  notification: DigestNotificationId;
  from: string;
  /** One or more recipients. */
  to: string[];
  subject: string;
  text: string;
  html?: string;
}

/** The env slice the transport reads. `RESEND_API_KEY` is a per-env Wrangler secret. */
export interface EmailEnv extends DeliveryPolicyEnv {
  RESEND_API_KEY?: string;
  /** Operator copy on every send; see `bccField`. */
  EMAIL_BCC?: string;
  /** The app database binding, for the send ledger (AECI-1202). Optional so a bare test
   *  env still sends. The cron passes its whole `Env`, which carries it. */
  HYPERDRIVE?: Hyperdrive;
}

/**
 * Send one email via Resend. Returns the outcome instead of throwing:
 *   - `'skipped'` — no API key, or no recipients (fail-open no-op).
 *   - `'failed'`  — Resend returned non-2xx, so it did not take the mail.
 *   - `'unknown'` — the request threw, so the mail may or may not have gone.
 *   - `'sent'`    — accepted by Resend.
 *   - `'suppressed'` — the tier delivery policy refused every recipient (AECI-1198).
 *   - `'paused'` — an operator paused this digest on this tier (AECI-1224).
 * It never returns `'duplicate'`: a digest takes no dedupe key.
 * `telemetry`, when given, counts a failed switches read on `aeci.email.switches.unavailable`.
 * When `env.HYPERDRIVE` is present it writes one `notification_sends` row per recipient
 * (AECI-1202): `suppressed` for each refused address, and `sent` (sharing the one
 * Resend id), `failed` or `unknown` for the rest. One Resend call, so no reservation step.
 * Outside production, `to` is filtered to internal addresses and the subject gets the
 * tier prefix. A partly suppressed list still sends to the allowed addresses. Staging
 * filters nobody: it makes the same one Resend call, to
 * `STAGING_REDIRECT_RECIPIENT`, with every intended address in the subject and no blind
 * copy. The ledger rows are still one per intended address, sharing the one Resend id.
 * The optional `logger` records the reason on skip/fail/suppress (defaults to `console`).
 */
export async function sendEmail(
  env: EmailEnv,
  message: EmailMessage,
  fetchImpl: typeof fetch = fetch,
  logger: Pick<Console, 'warn' | 'error'> = console,
  telemetry?: EmailContext,
): Promise<EmailOutcome> {
  const db = ledgerDb(env);
  const row = { notificationId: message.notification, tier: tierLabel(env) };
  if (!env.RESEND_API_KEY) {
    logger.warn('email: skipped — RESEND_API_KEY not configured');
    await recordRecipients(db, message.to, { ...row, outcome: 'skipped' }, logger);
    return 'skipped';
  }
  if (!message.from || message.to.length === 0) {
    logger.warn('email: skipped — from/to not configured');
    await recordRecipients(db, message.to, { ...row, outcome: 'skipped' }, logger);
    return 'skipped';
  }

  // The operator's sending switches (AECI-1224): one read, fail-open.
  const switches = await readSendSwitches(db, [message.notification, SUPPORT_COPY_KEY]);
  if (!switches.available) {
    logger.warn(`email: sending switches unreadable for ${message.notification}, sending anyway`);
    if (telemetry) emitSwitchesUnavailable(telemetry, 'digest');
  }
  if (switches.isPaused(message.notification)) {
    await logPaused(logger, message.notification, env, message.to);
    await recordRecipients(db, message.to, { ...row, outcome: 'paused' }, logger);
    return 'paused';
  }
  const supportCopy = !switches.isPaused(SUPPORT_COPY_KEY);

  // A tier-limited digest (AECI-1220, `production-only` or `production-and-demo`) is
  // refused outright on any other tier, so the whole list is suppressed. Otherwise the tier policy filters it address by address.
  const { envRule } = getNotification(message.notification);
  const tierRefused = refusedByTierRule(env, envRule);
  const { allowed: to, suppressed } = tierRefused
    ? { allowed: [] as string[], suppressed: [...message.to] }
    : partitionRecipients(env, message.to);
  if (suppressed.length > 0) {
    await logSuppressed(logger, message.notification, envRule, env, suppressed, tierRefused);
    await recordRecipients(db, suppressed, { ...row, outcome: 'suppressed' }, logger);
  }
  if (to.length === 0) return 'suppressed';

  try {
    const res = await fetchImpl(RESEND_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: message.from,
        to: envelopeRecipients(env, to),
        ...bccField(env, to, supportCopy),
        subject: deliverySubject(env, message.subject, to),
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
        tags: resendTags(env, message.notification),
      }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      logger.error(
        `email: Resend error ${res.status}${detail ? ` — ${detail.slice(0, 200)}` : ''}`,
      );
      await recordRecipients(db, to, { ...row, outcome: 'failed' }, logger);
      return 'failed';
    }
    // Both branches read the body to the end: this one for the Resend id, the one
    // above for the error detail. An unread body holds its connection, which is
    // what deadlocks a cron sending a run of emails (AECI-666).
    const providerMessageId = await readProviderMessageId(res);
    await recordRecipients(db, to, { ...row, outcome: 'sent', providerMessageId }, logger);
    return 'sent';
  } catch (error) {
    // The request may have reached Resend before it threw, so the mail may be out.
    logger.error(
      `email: send threw, outcome unknown — ${error instanceof Error ? error.message : String(error)}`,
    );
    await recordRecipients(db, to, { ...row, outcome: 'unknown' }, logger);
    return 'unknown';
  }
}

/**
 * Write one settled ledger row per recipient (AECI-1202), hashing each bare address.
 * An empty list writes one row with an empty hash, so a send that had nobody to go
 * to still leaves a trace. Never throws.
 */
async function recordRecipients(
  db: Db | null,
  recipients: readonly string[],
  row: {
    notificationId: EmailNotificationId;
    tier: string;
    entity?: LedgerEntity;
    outcome: 'sent' | 'failed' | 'unknown' | 'skipped' | 'suppressed' | 'paused';
    providerMessageId?: string | null;
  },
  logger: Pick<Console, 'warn'> = console,
): Promise<void> {
  if (!db) return;
  const targets = recipients.length > 0 ? recipients : [''];
  for (const address of targets) {
    await recordSend(db, { ...row, recipientHash: await hashRecipient(address) }, logger);
  }
}

/** Resend's documented cap on an `Idempotency-Key`. */
const IDEMPOTENCY_KEY_MAX = 256;

/** Hex chars of the body hash in an `Idempotency-Key`: 64 bits, enough to tell bodies apart. */
const BODY_HASH_HEX = 16;

/**
 * The `Idempotency-Key` header for a keyed send (AECI-1197 review). Resend documents
 * the header on `POST /emails`: up to 256 characters, kept for 24 hours. A repeat with
 * the same key and the same body returns the first send's id and mails nobody. A
 * repeat with a different body is a 409. See `docs/email.md` §Send ledger.
 *
 * The key is `{tier}:{dedupeKey}:{body hash}`. Every tier sends from one Resend
 * account and keys are account-wide, so without the tier a staging digest and the
 * production digest with the same day key would collide. The body hash is the first
 * 16 hex of the SHA-256 of the request body. An identical retry gets the same key and
 * Resend mails nobody. A re-send with a changed body gets a new key, so it is never a
 * 409. A key longer than 256 characters, or with anything outside printable ASCII, is
 * sent as its SHA-256 hex instead.
 *
 * Every keyed send carries it, ledger up or down. It backs up the ledger across an
 * outage, including the attempt just before or just after one.
 */
export async function resendIdempotencyKey(
  env: DeliveryPolicyEnv,
  dedupeKey: string,
  body: string,
): Promise<string> {
  const bodyHash = (await sha256Hex(body)).slice(0, BODY_HASH_HEX);
  const key = `${tierLabel(env)}:${dedupeKey}:${bodyHash}`;
  if (key.length <= IDEMPOTENCY_KEY_MAX && /^[\x21-\x7e]+$/.test(key)) return key;
  return sha256Hex(key);
}

/**
 * The ledger's `recipient_hash` for one address: `recipientHash` of the bare address,
 * or an empty string when there is no address. Never throws: a hashing failure
 * stores an empty string rather than breaking the send.
 */
async function hashRecipient(address: string): Promise<string> {
  if (!address) return '';
  try {
    return await recipientHash(bareAddress(address));
  } catch {
    return '';
  }
}

/**
 * The Resend `bcc` field for one send, from the `EMAIL_BCC` var. Every email AECi
 * sends, through either transport above, blind-copies the operator so they see
 * exactly what users receive. An address already in `to` is dropped, so an
 * operator alert never lands twice. So is any address the tier delivery policy
 * refuses (AECI-1198). Absent or empty → no `bcc` field at all, and so is a paused
 * support copy (`supportCopy: false`, AECI-1224). Staging never blind-copies: its
 * envelope already goes to `STAGING_REDIRECT_RECIPIENT`, so a blind copy would only
 * mail that inbox a second time. A blind copy writes no ledger row, so
 * dropping it changes no row.
 */
function bccField(
  env: DeliveryPolicyEnv & { EMAIL_BCC?: string },
  to: readonly string[],
  supportCopy: boolean,
): { bcc?: string[] } {
  if (!supportCopy || isRedirectTier(env)) return {};
  const bcc = operatorCopyRecipients(env, to);
  return bcc.length > 0 ? { bcc } : {};
}

/**
 * The operator addresses from `EMAIL_BCC` for one send: any address already in `to` is
 * dropped, and so is any address the tier delivery policy refuses (AECI-1198). The `bcc`
 * of {@link bccField}, and the intended `to` of the separate `COPY:` in `sendOperatorCopy`.
 */
function operatorCopyRecipients(
  env: DeliveryPolicyEnv & { EMAIL_BCC?: string },
  to: readonly string[],
): string[] {
  const addressed = new Set(to.map((t) => bareAddress(t)));
  const candidates = parseRecipients(env.EMAIL_BCC).filter((b) => !addressed.has(bareAddress(b)));
  return partitionRecipients(env, candidates).allowed;
}

/**
 * Log each recipient the tier delivery policy refused (AECI-1198), or every recipient of
 * a tier-limited entry on a tier its rule refuses (AECI-1220). The record carries
 * the template, the tier and an unsalted hash of the address, never the address
 * itself. Never throws: a hashing failure must not turn a suppression into a send
 * error.
 */
async function logSuppressed(
  logger: Pick<Console, 'warn'>,
  template: EmailNotificationId,
  envRule: string,
  env: DeliveryPolicyEnv,
  recipients: readonly string[],
  tierRefused = false,
): Promise<void> {
  const tier = tierLabel(env);
  const reason = tierRefused
    ? `email: suppressed — this notification does not send on ${tier}`
    : 'email: suppressed — recipient outside the internal allowlist on this tier';
  for (const address of recipients) {
    try {
      logger.warn(reason, {
        template,
        envRule,
        tier,
        recipientHash: await recipientHash(bareAddress(address)),
      });
    } catch {
      // Logging must never break a send.
    }
  }
}

/**
 * Log each recipient of a send an operator paused (AECI-1224). Like {@link logSuppressed}:
 * the template, the tier and a recipient hash, never the address. Never throws.
 */
async function logPaused(
  logger: Pick<Console, 'warn'>,
  template: EmailNotificationId,
  env: DeliveryPolicyEnv,
  recipients: readonly string[],
): Promise<void> {
  const tier = tierLabel(env);
  for (const address of recipients) {
    try {
      logger.warn('email: paused — an operator switch is off for this template on this tier', {
        template,
        tier,
        recipientHash: await recipientHash(bareAddress(address)),
      });
    } catch {
      // Logging must never break a send.
    }
  }
}

/** `Name <a@b.com>` or `a@b.com` → `a@b.com`, lowercased for comparison. */
function bareAddress(value: string): string {
  const match = /<([^>]+)>/.exec(value);
  return (match ? match[1]! : value).trim().toLowerCase();
}

/** Parse a comma/semicolon/whitespace-separated recipient var into a clean list. */
export function parseRecipients(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[,;\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// ─── Internals ─────────────────────────────────────────────────────────────────

/** Public site base (no trailing slash) or `null` when unconfigured — links are
 *  then omitted rather than pointing at a dead host. */
function siteUrl(env: Env): string | null {
  const url = env.PUBLIC_SITE_URL?.trim();
  return url ? url.replace(/\/$/, '') : null;
}

function productUrl(env: Env, slug: string): string | null {
  const base = siteUrl(env);
  return base ? `${base}/products/${slug}` : null;
}

/** The vendor portal entry point (`/vendor`, AECI-522) or `null` when
 *  `PUBLIC_SITE_URL` is unset; the caller then omits the link. */
function portalUrl(env: Env): string | null {
  const base = siteUrl(env);
  return base ? `${base}/vendor` : null;
}

/** The sign-in page, returning to the vendor portal (`/auth/login?return=/vendor`), or
 *  `null` when `PUBLIC_SITE_URL` is unset. The claim-approved email's one button
 *  (AECI-1367): a page, never a one-time link, so a late read still works. */
function signInUrl(env: Env): string | null {
  const base = siteUrl(env);
  return base ? `${base}/auth/login?return=${encodeURIComponent('/vendor')}` : null;
}

/** The public vendor landing page (`/vendor-program`, AECI-1283) or `null` when
 *  `PUBLIC_SITE_URL` is unset. The claim-approved email then omits the line. */
function vendorProgramUrl(env: Env): string | null {
  const base = siteUrl(env);
  return base ? `${base}/vendor-program` : null;
}

/** A product's Reviews screen in the portal
 *  (`/vendor/:vendorSlug/products/:productSlug/reviews`, §11c.16), or `null` when
 *  `PUBLIC_SITE_URL` is unset. */
function vendorProductReviewsUrl(env: Env, vendorSlug: string, productSlug: string): string | null {
  const base = siteUrl(env);
  return base
    ? `${base}/vendor/${encodeURIComponent(vendorSlug)}/products/${encodeURIComponent(productSlug)}/reviews`
    : null;
}

/**
 * A product's Integrations tab in the portal with the create form open and the other
 * product preselected (AECI-1377, §4.7.6):
 * `/vendor/:vendorSlug/products/:productSlug/integrations?create=open&counterpart=:slug`.
 * `null` when `PUBLIC_SITE_URL` is unset.
 */
export function vendorProductIntegrationsUrl(
  env: Env,
  vendorSlug: string,
  productSlug: string,
  counterpartSlug: string,
): string | null {
  const base = siteUrl(env);
  return base
    ? `${base}/vendor/${encodeURIComponent(vendorSlug)}/products/${encodeURIComponent(productSlug)}/integrations?create=open&counterpart=${encodeURIComponent(counterpartSlug)}`
    : null;
}

/**
 * The seat-invite redeem page (AECI-664). `null` when `PUBLIC_SITE_URL` is unset,
 * which makes the whole send `'skipped'` rather than mailing a bare token with
 * nowhere to put it.
 *
 * A PATH segment, not a query param: the portal moved to
 * `/vendor/:vendorSlug/<section>` (§6.2), so `/vendor/invite/<token>` sits beside
 * it as a sibling route registered ahead of `:vendorSlug`, and the anon
 * login-bounce carries the whole deep path through in `?return=` unchanged.
 */
function seatInviteUrl(env: Env, token: string): string | null {
  const base = siteUrl(env);
  return base ? `${base}/vendor/invite/${encodeURIComponent(token)}` : null;
}

/**
 * The product-pair page for two endpoint slugs, in its default orientation
 * (`/products/{context}/integrations/{other}`, Stage 1.5 §7.1 / AECI-297), or
 * `null` when `PUBLIC_SITE_URL` is unset.
 *
 * `orderedPairSlugs` is the shared alphabetical primitive the pair route, the
 * `pair:{min}__{max}` cache tag and the IndexNow submitter all resolve through —
 * so a notification link lands on one stable URL, rather than on the
 * orientation that happens to be stored on the row. Both orientations are
 * indexable since AECI-340; the default one is the link target.
 */
function pairUrl(env: Env, slugA: string, slugB: string): string | null {
  const base = siteUrl(env);
  if (!base) return null;
  const [context, other] = orderedPairSlugs(slugA, slugB);
  return `${base}/products/${context}/integrations/${other}`;
}

/**
 * Both parts of a house-layout body (`./email-layout`). `textBlocks` are plain text,
 * `htmlBlocks` are trusted HTML. Every URL in `shared` must already be tagged.
 */
function houseBody(
  shared: Omit<EmailLayout, 'blocks'>,
  textBlocks: string[],
  htmlBlocks: string[],
): EmailContent {
  return {
    text: renderEmailText({ ...shared, blocks: textBlocks }),
    html: renderEmailHtml({ ...shared, blocks: htmlBlocks }),
  };
}

/** An inline link inside a house-layout block, in the Forest the CTA uses. `url` must
 *  already be tagged. Both halves are escaped here. */
function inlineLink(url: string, label: string): string {
  return `<a href="${escapeHtml(url)}" style="color:#1e3a2f;text-decoration:underline">${escapeHtml(label)}</a>`;
}

/** Emit the `aeci.email.send` outcome count. Wrapped so a missing `POSTHOG_PROJECT_KEY` /
 *  ExecutionContext can never turn a send into a throw. */
function emit(c: EmailContext, outcome: EmailOutcome, template: EmailNotificationId): void {
  try {
    submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.email.send', 1, [
      `outcome:${outcome}`,
      `template:${template}`,
    ]);
  } catch {
    // Telemetry must never break a send.
  }
}

/**
 * Count one cron digest send on `aeci.email.send`, tagged with its registry id
 * (AECI-1199). `sendEmail` holds no `ExecutionContext`, so the digest jobs in
 * `scheduled.ts` call this beside their own `aeci.*.email` metric. Never throws.
 */
export function recordEmailSend(
  c: EmailContext,
  outcome: EmailOutcome,
  notification: DigestNotificationId,
): void {
  emit(c, outcome, notification);
}

/**
 * Count a failed switches read (AECI-1224). The send went ahead (fail-open); this is how an
 * operator learns a pause may not have held. `layer` is `transactional` or `digest`. Never throws.
 */
function emitSwitchesUnavailable(c: EmailContext, layer: 'transactional' | 'digest'): void {
  try {
    submitCount(c.executionCtx, c.env, c.req.raw, 'aeci.email.switches.unavailable', 1, [
      `layer:${layer}`,
    ]);
  } catch {
    // Telemetry must never break a send.
  }
}

/** Best-effort `warn` to the observability plane; wrapped like `emit`. */
function warn(c: EmailContext, message: string): void {
  try {
    logToPosthog(c.executionCtx, c.env, c.req.raw, { level: 'warn', message, source: 'email' });
  } catch {
    console.warn(`email: ${message}`);
  }
}
