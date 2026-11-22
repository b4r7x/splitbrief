import { z } from 'zod';
import { isRecord } from '../../../../utils/type-guards.js';
import { firstString } from '../fields.js';
import type { StreamToolBlocks, StreamParseResult } from './result.js';

export const TextBlock = z.object({ type: z.literal('text'), text: z.string() });
export const ToolUseBlock = z.object({
  type: z.literal('tool_use'),
  id: z.string().optional(),
  name: z.string(),
  input: z.record(z.string(), z.unknown()).optional(),
});

export const ToolResultBlock = z.object({
  type: z.literal('tool_result'),
  tool_use_id: z.string(),
});

export const AssistantEvent = z.object({
  type: z.literal('assistant'),
  session_id: z.string().optional(),
  message: z.object({ content: z.array(z.unknown()) }),
});

export const InputEchoEvent = z.object({
  type: z.literal('user'),
  parent_tool_use_id: z.null(),
  message: z.object({
    role: z.literal('user'),
    content: z.union([
      z.string(),
      z.array(z.union([TextBlock, z.object({ type: z.literal('image') })])),
    ]),
  }),
});

export const UserEvent = z.object({
  type: z.literal('user'),
  session_id: z.string().optional(),
  message: z.object({ content: z.array(z.unknown()) }),
});

export const ResultEvent = z.object({
  type: z.literal('result'),
  result: z.string().optional(),
  is_error: z.boolean().optional(),
  session_id: z.string().optional(),
  structured_output: z.unknown().optional(),
});

export const SessionEvent = z.object({
  session_id: z.string(),
});

export const ApiRetryEvent = z.object({
  attempt: z.number(),
  max_retries: z.number(),
  retry_delay_ms: z.number(),
  error_status: z.number().nullable(),
  error: z.string(),
});

export function parseStreamEvent(
  event: Record<string, unknown>,
  blocks?: StreamToolBlocks,
  agent = '',
): StreamParseResult | null {
  if (event.type !== 'stream_event' || !isRecord(event.event)) return null;
  const streamEvent = event.event;
  const sessionId = firstString(event.session_id, streamEvent.session_id);
  const streamType = firstString(streamEvent.type);
  const index = typeof streamEvent.index === 'number' ? streamEvent.index : undefined;
  const active = blocks?.byAgent.get(agent);

  if (streamType === 'content_block_delta' && isRecord(streamEvent.delta)) {
    const delta = streamEvent.delta;
    if (delta.type === 'text_delta') {
      // Payload text is read verbatim: `firstString` trims and drops
      // whitespace-only values, which is right for ids and discriminants and
      // silently corrupts a message whose slices break on a space or a
      // paragraph gap.
      const text = typeof delta.text === 'string' ? delta.text : undefined;
      return text
        ? { text, channel: 'assistant', textSemantics: 'delta', sessionId }
        : { sessionId };
    }
    if (delta.type === 'input_json_delta') {
      const inputDelta = typeof delta.partial_json === 'string' ? delta.partial_json : '';
      const tool = index === undefined ? undefined : active?.get(index);
      const id =
        tool?.id ??
        (index === undefined
          ? undefined
          : blocks === undefined
            ? `content-block-${index}`
            : `anonymous-stream-tool-${blocks.nextAnonymousId++}`);
      const name =
        tool?.name ?? (blocks !== undefined && index !== undefined ? 'tool_use' : undefined);
      if (blocks !== undefined && id !== undefined && index !== undefined && tool === undefined) {
        const pending = { id, name: 'tool_use', input: {} };
        if (active === undefined) blocks.byAgent.set(agent, new Map([[index, pending]]));
        else active.set(index, pending);
      }
      return {
        sessionId,
        toolUseDelta: [
          {
            ...(id !== undefined && { id }),
            ...(name !== undefined && { name }),
            inputDelta,
          },
        ],
      };
    }
  }

  if (streamType === 'content_block_start' && isRecord(streamEvent.content_block)) {
    const block = streamEvent.content_block;
    if (block.type === 'tool_use') {
      const name = firstString(block.name) ?? 'tool_use';
      const id =
        firstString(block.id) ??
        (blocks !== undefined && index !== undefined
          ? `anonymous-stream-tool-${blocks.nextAnonymousId++}`
          : undefined);
      const tool = {
        ...(id !== undefined && { id }),
        name,
        input: isRecord(block.input) ? block.input : {},
      };
      if (blocks !== undefined && index !== undefined) {
        if (active === undefined) blocks.byAgent.set(agent, new Map([[index, tool]]));
        else active.set(index, tool);
      }
      return { sessionId, toolUseStart: [tool] };
    }
  }

  if (streamType === 'content_block_stop' && index !== undefined) {
    const id = active?.get(index)?.id;
    active?.delete(index);
    if (active?.size === 0) blocks?.byAgent.delete(agent);
    return { sessionId, ...(id !== undefined && { toolInputClosed: id }) };
  }
  if (streamType === 'message_stop' || streamType === 'message_start') {
    blocks?.byAgent.delete(agent);
    if (streamType === 'message_start') return { sessionId, isMessageStart: true };
  }

  if (streamType === 'message_delta') {
    const stopReason = isRecord(streamEvent.delta)
      ? firstString(streamEvent.delta.stop_reason)
      : undefined;
    return {
      sessionId,
      ...(stopReason !== undefined && { stopReason }),
    };
  }

  return { sessionId };
}
