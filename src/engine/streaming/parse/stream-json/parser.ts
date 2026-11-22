import { parseLine } from './line.js';
import type { OpenTools, StreamParseResult, StreamToolBlocks } from './result.js';

export function createStreamParser(): (line: string) => StreamParseResult {
  const openTools: OpenTools = new Map();
  const blocks: StreamToolBlocks = { byAgent: new Map(), nextAnonymousId: 0 };
  return (line) => {
    const parsed = parseLine(line, openTools, blocks);
    if (parsed.isResult) {
      openTools.clear();
      blocks.byAgent.clear();
    }
    return parsed;
  };
}
