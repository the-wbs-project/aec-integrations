/**
 * Builds one turn's tool list from conversation stream chunks.
 *
 * The in-process `read()` and the SDK's `read()` hand `onEvent` the same chunk
 * projection (Flue streaming protocol: `message-started`, `tool-input`,
 * `tool-output`, `tool-output-error`). Read loosely so one collector serves
 * both packages' chunk types.
 *
 * A read follows the conversation from the stream origin, so on a second turn
 * it replays the first turn's tool calls too. Only tool calls inside a message
 * stamped with this turn's `submissionId` are kept.
 */
import type { ToolTrace } from '../types';

type Chunk = { type: string } & Record<string, unknown>;

export class ToolTraceCollector {
  private readonly messages = new Set<string>();
  private readonly byId = new Map<string, ToolTrace>();
  private readonly order: ToolTrace[] = [];

  constructor(private readonly submissionId: string) {}

  onChunk = (chunk: unknown): void => {
    if (typeof chunk !== 'object' || chunk === null) return;
    const c = chunk as Chunk;
    if (c.type === 'message-started') {
      if (c.submissionId === this.submissionId && typeof c.messageId === 'string')
        this.messages.add(c.messageId);
      return;
    }
    const id = typeof c.toolCallId === 'string' ? c.toolCallId : undefined;
    if (!id) return;
    if (c.type === 'tool-input') {
      if (typeof c.messageId !== 'string' || !this.messages.has(c.messageId)) return;
      const trace: ToolTrace = { name: String(c.toolName), input: c.input };
      this.byId.set(id, trace);
      this.order.push(trace);
      return;
    }
    const trace = this.byId.get(id);
    if (!trace) return;
    if (typeof c.durationMs === 'number') trace.durationMs = c.durationMs;
    if (c.type === 'tool-output') trace.output = c.output;
    if (c.type === 'tool-output-error') {
      trace.isError = true;
      trace.output = { error: c.errorText };
    }
  };

  tools(): ToolTrace[] {
    return [...this.order];
  }
}
