import { createStreamParser } from '../../../streaming/parse/stream-json/parser.js';
import type { StreamParseResult } from '../../../streaming/parse/stream-json/result.js';
import { appendMessage, createStreamedBlock } from '../../../streaming/final-text.js';
import { isRecord } from '../../../../utils/type-guards.js';

export function createClaudeReplyParser(): (line: string) => StreamParseResult {
  const parse = createStreamParser();
  let block = createStreamedBlock();
  let messageText = '';
  let carriedText = '';
  let resumesCut = false;
  let inChain = false;
  let lastClosedText = '';
  let stopReason: string | undefined;
  let sessionId: string | undefined;
  let turnEnded = false;
  const tools = new Map<string, string>();
  const chainText = (text: string) =>
    resumesCut ? carriedText + text : appendMessage(carriedText, text);

  return (line) => {
    const parsed = parse(line);
    sessionId = parsed.sessionId ?? sessionId;
    if (turnEnded && !parsed.isResult) {
      block = createStreamedBlock();
      messageText = '';
      carriedText = '';
      resumesCut = false;
      inChain = false;
      lastClosedText = '';
      stopReason = undefined;
      tools.clear();
      turnEnded = false;
    }
    if (parsed.subagentId === undefined) {
      if (parsed.isMessageStart) {
        const closed = chainText(messageText);
        if (closed.length > 0) lastClosedText = closed;
        const cut = stopReason === 'max_tokens';
        const continues = cut || (inChain && stopReason === 'tool_use');
        carriedText = continues ? closed : '';
        resumesCut = cut;
        inChain = continues;
        block = createStreamedBlock();
        messageText = '';
        stopReason = undefined;
      }
      if (parsed.stopReason !== undefined) stopReason = parsed.stopReason;
      if (parsed.textSemantics === 'final') {
        messageText += block.close(parsed.text);
      } else if (
        parsed.text &&
        !parsed.isResult &&
        (parsed.channel === 'assistant' || parsed.channel === 'stdout')
      ) {
        block.delta(parsed.text);
        messageText += parsed.text;
      }
    }
    const rebuilt: StreamParseResult = {
      ...parsed,
      ...(parsed.isResult && {
        sessionId,
        text: parsed.isError
          ? parsed.text
          : parsed.text
            ? chainText(parsed.text)
            : chainText(messageText) || lastClosedText,
      }),
    };
    for (const tool of parsed.toolUseStart ?? []) {
      if (tool.id !== undefined) tools.set(tool.id, '');
    }
    for (const delta of parsed.toolUseDelta ?? []) {
      if (delta.id === undefined || delta.name === undefined) continue;
      const previous = tools.get(delta.id);
      if (previous === undefined) continue;
      const text = previous + delta.inputDelta;
      const input = parseToolInput(text);
      if (input === null) {
        tools.set(delta.id, text);
      } else {
        tools.delete(delta.id);
        rebuilt.toolUseInput = [
          ...(rebuilt.toolUseInput ?? []),
          { id: delta.id, name: delta.name, input },
        ];
      }
    }
    for (const tool of [...(parsed.toolUseInput ?? []), ...(parsed.toolUse ?? [])]) {
      if (tool.id !== undefined) tools.delete(tool.id);
    }
    if (parsed.toolInputClosed !== undefined) tools.delete(parsed.toolInputClosed);
    if (parsed.isResult) turnEnded = true;
    return rebuilt;
  };
}

function parseToolInput(text: string): Record<string, unknown> | null {
  try {
    const input: unknown = JSON.parse(text);
    return isRecord(input) ? input : null;
  } catch {
    return null;
  }
}
