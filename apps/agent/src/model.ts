/**
 * The models this Worker answers with, and how Flue reaches them.
 *
 * Phase A of the catalog chat (`docs/design/catalog-chat-plan.md` §10 item 2)
 * answers with Claude Sonnet 5.5, through the `AI` binding and AI Gateway
 * Unified Billing. The spike's Workers AI comparison leg is retired.
 *
 * ── A SECOND MODEL, FOR COMPARISON ONLY (AECI-2557) ─────────────────────────
 * Claude Opus 5.5 can answer a conversation the test page creates with
 * `initialData.model: 'opus'`. It is a comparison column on the test page and
 * nothing else. Sonnet stays the default, the only model the eval suite
 * scores, and the answering model (plan §0). {@link CHAT_MODELS} is the
 * allow-list: exactly `sonnet` and `opus`.
 *
 * ── TWO SPELLINGS OF ONE MODEL ID ───────────────────────────────────────────
 * Two catalogs name this model differently, and both matter.
 *
 *   - Cloudflare's model catalog names it `anthropic/claude-sonnet-5.5`, with
 *     DOTS, and says to use that id with the Workers AI binding. Anthropic's
 *     own API id, `claude-sonnet-5-5` with dashes, is for calling Anthropic
 *     directly.
 *   - pi-ai's `cloudflare-ai-gateway` catalog (the one Flue 2.3.1 hydrates
 *     cost, context window and reasoning metadata from) lists it as
 *     `claude-sonnet-5-5`, with DASHES. Flue prefixes the vendor, so the
 *     binding provider declares `anthropic/claude-sonnet-5-5`.
 *
 * Flue passes `model.id` verbatim to `env.AI.run()`. Left alone, either
 * specifier resolves to the dashed catalog entry (Flue aliases `-` and `.`
 * between digits), so the binding would always receive the dashed id. That
 * contradicts Cloudflare's catalog. {@link catalogModelProvider} therefore adds
 * one alias entry: the dashed entry's full metadata under the dotted id. The
 * specifier names the dotted id, it resolves exactly, and the dotted string is
 * what reaches `env.AI.run()`.
 *
 * Opus 5.5 follows the same rule. Cloudflare's model page
 * (`developers.cloudflare.com/ai/models/anthropic/claude-opus-5.5/`, read
 * 2026-12-16) gives `anthropic/claude-opus-5.5` for the Workers AI binding;
 * pi-ai's gateway catalog lists `claude-opus-5-5`.
 *
 * NOT VERIFIED LIVE. No call has been made through the binding. If the binding
 * turns out to want the dashed id, change {@link BINDING_MODEL_ID} to
 * {@link CATALOG_MODEL_ID} (and the Opus pair the same way); the alias then
 * becomes a no-op and the metadata is unchanged. `src/model.spec.ts` pins the
 * strings.
 *
 * ── PROMPT CACHING ──────────────────────────────────────────────────────────
 * `cloudflareBindingProvider` defaults `cacheRetention` to `'none'`, which
 * sends no `cache_control` markers at all. {@link CACHE_RETENTION} turns it on.
 * With caching on, pi-ai marks the last tool and the last user message. The
 * gateway path flattens the system prompt to a plain string, so the system
 * prompt carries no marker of its own; it is still inside the cached prefix,
 * because Anthropic caches everything before a marker in the order tools,
 * system, messages. `src/model.spec.ts` asserts the markers on the payload.
 *
 * `'short'` is the 5-minute cache. `'long'` (1 hour) is pointless here: the
 * binding path forces `supportsLongCacheRetention: false`, so it would be
 * silently downgraded.
 */
import type { CloudflareGatewayOptions } from '@flue/runtime/cloudflare';
import {
  cloudflareBindingProvider,
  type CloudflareAIBinding,
} from '@flue/runtime/cloudflare/workers-ai';

/** The id pi-ai's gateway catalog uses, with Flue's vendor prefix. Dashes. */
export const CATALOG_MODEL_ID: string = 'anthropic/claude-sonnet-5-5';

/** The id Cloudflare's catalog gives for the Workers AI binding. Dots. */
export const BINDING_MODEL_ID: string = 'anthropic/claude-sonnet-5.5';

/** The `useModel()` specifier. `cloudflare` is the binding provider's id. */
export const MODEL_SPECIFIER = `cloudflare/${BINDING_MODEL_ID}`;

/** Opus 5.5 in pi-ai's gateway catalog, with Flue's vendor prefix. Dashes. */
export const OPUS_CATALOG_MODEL_ID: string = 'anthropic/claude-opus-5-5';

/** Opus 5.5 in Cloudflare's catalog, for the Workers AI binding. Dots. */
export const OPUS_BINDING_MODEL_ID: string = 'anthropic/claude-opus-5.5';

/** One model a conversation may be created with. */
export type ChatModel = {
  /** The id Flue's catalog lists, for cost, context window and effort metadata. */
  readonly catalogId: string;
  /** The id the binding receives. */
  readonly bindingId: string;
  /** The `useModel()` specifier. */
  readonly specifier: string;
  /** For the test page. */
  readonly label: string;
};

/**
 * The allow-list a conversation's `initialData.model` is checked against
 * (`src/lib/stack.ts`). Exactly two keys. Sonnet is the default.
 */
export const CHAT_MODELS = {
  sonnet: {
    catalogId: CATALOG_MODEL_ID,
    bindingId: BINDING_MODEL_ID,
    specifier: MODEL_SPECIFIER,
    label: 'Claude Sonnet 5.5',
  },
  opus: {
    catalogId: OPUS_CATALOG_MODEL_ID,
    bindingId: OPUS_BINDING_MODEL_ID,
    specifier: `cloudflare/${OPUS_BINDING_MODEL_ID}`,
    label: 'Claude Opus 5.5',
  },
} as const satisfies Record<string, ChatModel>;

export type ChatModelKey = keyof typeof CHAT_MODELS;

/** The keys, in the order the schema lists them. */
export const CHAT_MODEL_KEYS = ['sonnet', 'opus'] as const satisfies readonly ChatModelKey[];

/** The answering model when a conversation names none. */
export const DEFAULT_CHAT_MODEL: ChatModelKey = 'sonnet';

/** Anthropic prompt-cache retention on the binding path. See the docblock. */
export const CACHE_RETENTION = 'short' as const;

/**
 * The effort levels this Worker accepts, from the `MODEL_EFFORT` var or from a
 * conversation's `initialData.effort` (AECI-2557).
 *
 * Sonnet 5.5 and Opus 5.5 run adaptive thinking only: their catalog entries map
 * `off` to `null`, so there is no "no thinking" setting. Flue maps `low`,
 * `medium` and `high` to Anthropic's `effort` of the same name.
 */
export const MODEL_EFFORTS = ['low', 'medium', 'high'] as const;
export type ModelEffort = (typeof MODEL_EFFORTS)[number];

/**
 * Plan question 12: start at `low`, measure `medium`.
 *
 * Flue substitutes `medium` when no level is given, so the default must be
 * passed explicitly, never left to Flue.
 */
export const DEFAULT_MODEL_EFFORT: ModelEffort = 'low';

/**
 * Read the `MODEL_EFFORT` var. Absent or unrecognised means the default, so a
 * typo in `wrangler.jsonc` costs a measurement, not an outage.
 */
export function modelEffort(value: string | undefined): ModelEffort {
  return (MODEL_EFFORTS as readonly string[]).includes(value ?? '')
    ? (value as ModelEffort)
    : DEFAULT_MODEL_EFFORT;
}

/**
 * What one conversation runs on: the model and effort fixed when it was
 * created. `model` and `effort` come from the validated `initialData`; absent
 * means Sonnet and the `MODEL_EFFORT` var.
 */
export function conversationModel(
  choice: { model?: ChatModelKey | undefined; effort?: ModelEffort | undefined } | undefined,
  envEffort: string | undefined,
): { key: ChatModelKey; model: ChatModel; effort: ModelEffort } {
  const key = choice?.model ?? DEFAULT_CHAT_MODEL;
  return { key, model: CHAT_MODELS[key], effort: choice?.effort ?? modelEffort(envEffort) };
}

/**
 * The `cloudflare` provider this Worker registers: Flue's binding provider,
 * with prompt caching on and the dotted aliases added, one per model in
 * {@link CHAT_MODELS}.
 *
 * Throws at module load if a catalog entry is missing. That happens only if
 * a Flue or pi-ai upgrade drops the model, and a loud failure beats an agent
 * that silently runs with zero cost and no context window.
 */
export function catalogModelProvider(options: {
  binding: CloudflareAIBinding;
  gateway: CloudflareGatewayOptions;
}): ReturnType<typeof cloudflareBindingProvider> {
  const base = cloudflareBindingProvider({
    binding: options.binding,
    gateway: options.gateway,
    cacheRetention: CACHE_RETENTION,
  });
  const catalogModels = base.getModels();
  const aliases = [];
  for (const chat of Object.values(CHAT_MODELS) as ChatModel[]) {
    const entry = catalogModels.find((model) => model.id === chat.catalogId);
    if (!entry) {
      throw new Error(
        `[agent] ${chat.catalogId} is not in Flue's Cloudflare model catalog. ` +
          'Check the installed @flue/runtime and @earendil-works/pi-ai versions.',
      );
    }
    if (chat.bindingId !== chat.catalogId) aliases.push({ ...entry, id: chat.bindingId });
  }
  if (aliases.length === 0) return base;

  const models = [...catalogModels, ...aliases];
  const allModels = [...(base.getAllModels?.() ?? catalogModels), ...aliases];
  // `getAllModels` is extended too, because pi-ai reads it, when present, for
  // the full model list. The spread keeps every other member, including Flue's
  // dynamic-model template symbol.
  return { ...base, getModels: () => models, getAllModels: () => allModels };
}
