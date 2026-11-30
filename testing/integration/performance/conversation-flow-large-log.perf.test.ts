import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Section } from '../../../src/core/sections/types.js';
import type { EngineEvent } from '../../../src/engine/events/types.js';
import type { StreamingOutputState } from '../../../src/stores/workflow/streaming-output.js';
import type { ConversationRowInputs } from '../../../src/features/workflow/conversation-rows/types.js';
import {
  getConversationRowsProjection,
  getConversationRowsWindowProjection,
  resetConversationRowsProjectionCache,
} from '../../../src/features/workflow/conversation-rows/cache/projection.js';
import * as eventRows from '../../../src/features/workflow/conversation-rows/event-rows/dispatch.js';
import {
  markdownConversationRowsProjection,
  resetMarkdownConversationRowsCache,
} from '../../../src/features/workflow/conversation-rows/markdown-rows/build.js';
import * as rows from '../../../src/features/workflow/conversation-rows/row-format/rows.js';
import * as rowText from '../../../src/features/workflow/conversation-rows/row-format/text.js';
import { markdownLayoutGlyphs } from '../../../src/lib/glyphs.js';
import * as markdownParser from '../../../src/utils/markdown/block-parser.js';
import * as markdownHighlight from '../../../src/utils/markdown/highlight.js';
import * as codeLayout from '../../../src/utils/markdown/layout/code.js';
import * as markdownLayout from '../../../src/utils/markdown/layout/document.js';
import type { MarkdownLayout } from '../../../src/utils/markdown/types.js';

const GLYPHS = markdownLayoutGlyphs();
const streaming: StreamingOutputState = { taskId: null, lines: [], active: false };

function plannerText(index: number): Extract<EngineEvent, { type: 'planner_text' }> {
  return {
    type: 'planner_text',
    ts: index,
    phase: 'planning',
    text: `large event ${index}`,
  };
}

function largeSections(count: number): Section<EngineEvent>[] {
  return [
    {
      type: 'events',
      startIndex: 0,
      items: Array.from({ length: count }, (_, index) => plannerText(index)),
    },
  ];
}

function markdownPlannerText(
  index: number,
  text: string,
): Extract<EngineEvent, { type: 'planner_text' }> {
  return {
    type: 'planner_text',
    ts: index,
    phase: 'planning',
    role: 'planner',
    content: 'markdown',
    text,
  };
}

function markdownListText(eventIndex: number, lineCount: number): string {
  return Array.from(
    { length: lineCount },
    (_, lineIndex) =>
      `- T${String((lineIndex % 999) + 1).padStart(3, '0')} event ${eventIndex} update src/file-${lineIndex}.ts`,
  ).join('\n');
}

function eventSections(items: readonly EngineEvent[]): Section<EngineEvent>[] {
  return [{ type: 'events', startIndex: 0, items: [...items] }];
}

function expectCacheHitsWithoutHistoryReads(eventCount: number): void {
  let sectionReads = 0;
  const sections = new Proxy(largeSections(eventCount), {
    get(target, key, receiver) {
      sectionReads += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  const input = conversationInput(sections);
  const expected = getConversationRowsProjection(input);
  sectionReads = 0;

  let hits = 0;
  for (let index = 0; index < 6_000; index += 1) {
    if (getConversationRowsProjection(input) === expected) hits += 1;
  }
  expect(hits).toBe(6_000);
  expect(sectionReads).toBe(0);
}

function projectMarkdownListTail<Projection>(project: () => Projection): Projection {
  const parse = vi.spyOn(markdownParser, 'parseMarkdownBlocks');
  const layout = vi.spyOn(markdownLayout, 'layoutMarkdown');
  const projection = project();
  const parsedItems = parse.mock.calls
    .flatMap(([source]) => source.split('\n'))
    .filter((line) => line.startsWith('- ')).length;
  const laidOutItems = layout.mock.calls
    .flatMap(([document]) => document.blocks)
    .reduce((count, block) => count + (block.kind === 'list' ? block.items.length : 0), 0);

  // The append should reprocess at most one 64-item list chunk.
  expect.soft(parsedItems, 'list items parsed on append').toBeLessThanOrEqual(64);
  expect.soft(laidOutItems, 'list items laid out on append').toBeLessThanOrEqual(64);
  return projection;
}

function conversationInput(sections: Section<EngineEvent>[]): ConversationRowInputs {
  return {
    sections,
    expandedDiffs: new Set<string>(),
    expandedActivityBatches: new Set<string>(),
    cols: 100,
    viewportHeight: 40,
    streaming,
  };
}

function fenceLines(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `const value${index} = ${index}; // note ${index}`,
  );
}

function fencedCode(language: string, lines: readonly string[]): string {
  return [`\`\`\`${language}`, ...lines, '```'].join('\n');
}

function highlightScopes(layout: MarkdownLayout): Set<string> {
  const scopes = new Set<string>();
  for (const row of layout.rows) {
    for (const line of row.lines) {
      for (const segment of line.segments) {
        if (segment.scope !== undefined) scopes.add(segment.scope);
      }
    }
  }
  return scopes;
}

describe.skipIf(process.env.SPLITBRIEF_PERF !== '1')('conversation row projection perf', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('projects and reuses a 10k event conversation log', () => {
    const input = conversationInput(largeSections(10_000));

    const buildEvent = vi.spyOn(eventRows, 'eventRowBlock');
    const first = getConversationRowsProjection(input);
    expect(buildEvent).toHaveBeenCalledTimes(10_000);
    buildEvent.mockClear();

    const second = getConversationRowsProjection(input);
    const makeRow = vi.spyOn(rows, 'row');
    const makeSpacer = vi.spyOn(rows, 'blankRow');
    const window = getConversationRowsWindowProjection({
      ...input,
      windowStart: Math.max(0, first.totalRows - 40),
      windowEnd: first.totalRows,
    });

    expect(first.totalRows).toBeGreaterThan(10_000);
    expect(second).toBe(first);
    expect(window.rows.length).toBeLessThanOrEqual(40);
    expect(buildEvent).not.toHaveBeenCalled();
    expect(makeRow.mock.calls.length + makeSpacer.mock.calls.length).toBe(window.rows.length);
  });

  it('projects latest markdown suffix append without cache-cap thrash', () => {
    resetConversationRowsProjectionCache();
    resetMarkdownConversationRowsCache();
    const markdownEvents = Array.from({ length: 30 }, (_, index) =>
      markdownPlannerText(index, markdownListText(index, 500)),
    );
    const input = {
      sections: eventSections(markdownEvents),
      expandedDiffs: new Set<string>(),
      expandedActivityBatches: new Set<string>(),
      cols: 96,
      viewportHeight: 40,
      streaming,
    };

    const cold = getConversationRowsProjection(input);
    const appendedEvents = markdownEvents.map((event, index) =>
      index === markdownEvents.length - 1
        ? {
            ...event,
            ts: event.ts + 10_000,
            text: `${event.text}\n- T001 appended latest suffix in src/appended.ts`,
          }
        : event,
    );
    const appended = projectMarkdownListTail(() =>
      getConversationRowsProjection({
        ...input,
        sections: eventSections(appendedEvents),
      }),
    );

    expect(appended.totalRows).toBeGreaterThan(cold.totalRows);
  });

  it('projects markdown suffix appends without full-history parse/layout work', () => {
    resetMarkdownConversationRowsCache();
    const baseText = Array.from(
      { length: 5_000 },
      (_, index) => `- T${String((index % 999) + 1).padStart(3, '0')} update src/file-${index}.ts`,
    ).join('\n');
    const input = {
      keyPrefix: 'markdown-stream',
      text: baseText,
      width: 96,
    };

    const first = markdownConversationRowsProjection(input);
    const sanitize = vi.spyOn(rowText, 'sanitizeRowDisplayText');
    const cached = markdownConversationRowsProjection(input);
    expect(cached).toBe(first);
    expect(sanitize.mock.calls.length).toBe(0);
    sanitize.mockRestore();

    const appended = projectMarkdownListTail(() =>
      markdownConversationRowsProjection({
        ...input,
        text: `${baseText}\n- T001 update src/appended.ts`,
      }),
    );
    expect(appended.rowCount).toBeGreaterThan(first.rowCount);
  });

  it('projects single-paragraph markdown suffix appends with bounded whole-paragraph layout', () => {
    resetMarkdownConversationRowsCache();
    const paragraph = Array.from({ length: 5_000 }, (_, index) => `paragraph-token-${index}`).join(
      ' ',
    );
    const baseText = `# History\n\n${paragraph}`;
    const appendedText = `${baseText} paragraph-token-appended`;
    const input = {
      keyPrefix: 'markdown-paragraph-stream',
      text: baseText,
      width: 96,
    };

    const first = markdownConversationRowsProjection(input);
    const layout = vi.spyOn(markdownLayout, 'layoutMarkdown');
    const appended = markdownConversationRowsProjection({
      ...input,
      text: appendedText,
    });
    const laidOutBlocks = layout.mock.calls.flatMap(([document]) =>
      document.blocks.map((block) => block.kind),
    );
    layout.mockRestore();

    resetMarkdownConversationRowsCache();
    const coldAppended = markdownConversationRowsProjection({
      ...input,
      text: appendedText,
    });

    expect(appended.rowCount).toBeGreaterThanOrEqual(first.rowCount);
    expect(coldAppended.rowCount).toBe(appended.rowCount);
    expect(laidOutBlocks).toEqual(['paragraph']);
  });

  it('serves repeated cache-hit lookups without reading transcript history', () => {
    resetConversationRowsProjectionCache();
    expectCacheHitsWithoutHistoryReads(1_000);
    expectCacheHitsWithoutHistoryReads(10_000);
  });

  it('appends single events onto a 10k-event transcript without rebuilding prior event blocks', () => {
    resetConversationRowsProjectionCache();
    let items: EngineEvent[] = Array.from({ length: 10_000 }, (_, index) => plannerText(index));
    const base = getConversationRowsProjection(conversationInput(eventSections(items)));
    const buildEvent = vi.spyOn(eventRows, 'eventRowBlock');
    let latestTotalRows = base.totalRows;
    for (let index = 0; index < 50; index += 1) {
      items = [...items, plannerText(10_000 + index)];
      const input = conversationInput(eventSections(items));
      const projection = getConversationRowsProjection(input);
      expect(buildEvent).toHaveBeenCalledTimes(1);
      buildEvent.mockClear();
      latestTotalRows = projection.totalRows;
    }

    expect(latestTotalRows).toBeGreaterThan(base.totalRows);
  });

  it('highlights a cold ts fence in one pass and skips oversized fences', () => {
    const lines = fenceLines(100);
    const monoDocument = markdownParser.parseMarkdownBlocks(fencedCode('zzz', lines));
    const highlightedDocument = markdownParser.parseMarkdownBlocks(fencedCode('ts', lines));

    const highlight = vi.spyOn(markdownHighlight, 'highlightMarkdownCode');
    const layoutOptions = { width: 96, glyphs: GLYPHS };
    const mono = markdownLayout.layoutMarkdown(monoDocument, layoutOptions);
    const highlighted = markdownLayout.layoutMarkdown(highlightedDocument, layoutOptions);
    const oversized = markdownLayout.layoutMarkdown(
      markdownParser.parseMarkdownBlocks(fencedCode('ts', fenceLines(2_001))),
      layoutOptions,
    );

    expect(highlightScopes(highlighted).size).toBeGreaterThanOrEqual(2);
    expect(highlightScopes(mono).size).toBe(0);
    expect(highlightScopes(oversized).size).toBe(0);
    expect(highlight.mock.results.map((result) => result.value?.length ?? 0)).toEqual([
      0,
      lines.length,
      0,
    ]);
  });

  it('lays out only the updated 500-line open fence on append', () => {
    resetMarkdownConversationRowsCache();
    const history = fencedCode('ts', ['const previous = 1;']);
    const openFence = [
      '```ts',
      ...Array.from({ length: 500 }, (_, index) => `const streamed${index} = ${index};`),
    ].join('\n');
    const input = {
      keyPrefix: 'markdown-open-fence',
      text: `${history}\n\n${openFence}`,
      width: 96,
    };

    const first = markdownConversationRowsProjection(input);
    const layout = vi.spyOn(codeLayout, 'layoutCodeBlockLines');
    const appended = markdownConversationRowsProjection({
      ...input,
      text: `${input.text}\nconst appendedTail = 501;`,
    });

    expect(appended.rowCount).toBeGreaterThan(first.rowCount);
    expect(layout.mock.calls.map(([{ block }]) => block.lines.length)).toEqual([501]);
  });
});
