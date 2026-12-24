/**
 * The options every `env.AI.run(...)` call from this Worker passes to AI Gateway.
 *
 * ── WHY THE GATEWAY CACHE IS SKIPPED ───────────────────────────────────────
 * The `aeci-agent-spike` gateway has response caching on (5 minutes, set in the dashboard). The
 * cache keys on the whole request, so a repeated identical request returns the earlier response
 * without reaching the model. For the catalog chat that is wrong in three ways:
 *
 *   - An eval run asks the same first question as the run before it. A cached answer scores the
 *     earlier run again, at no cost, and the run measures nothing.
 *   - A cached answer can predate a catalog change, so it can state facts the lookups no longer
 *     return.
 *   - A cached call reports no model cost, so the usage record understates the answer.
 *
 * Skipping per request keeps the behaviour in code, whatever the dashboard setting is.
 * `skipCache` is part of both the Workers types' `GatewayOptions` and Flue's
 * `CloudflareGatewayOptions` (`@flue/runtime` 2.3.1).
 */
export interface AiGatewayOptions {
  readonly id: string;
  readonly skipCache: true;
}

/** Pure: the gateway options for one call. */
export function aiGatewayOptions(id: string): AiGatewayOptions {
  return { id, skipCache: true };
}
