import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { markdownConversationRows } from '#testing/helpers/event-rows.js';
import { defaultTheme } from '../../../components/theme.js';
import { renderMarkdownRows } from '../../../features/workflow/components/markdown.js';
import { workflowMarkdownRenderSegments } from '../../../features/workflow/conversation-rows/markdown-rows/review-segments.js';
import { markdownLayoutGlyphs } from '../../../lib/glyphs.js';
import { configStore } from '../../../stores/project/config.js';
import { parseMarkdownBlocks } from '../block-parser.js';
import { layoutMarkdown } from './document.js';

const PROJECT_DIR = '/repo';
const UNWRAPPED_WIDTH = 2000;
// Every path occurs once, and no path is part of another, so a path's text on a line is that path.
const WORDS = [
  'run',
  'src/features/workflow/components/approval-prompt/confirm.test.tsx',
  'lib/a.ts',
  'and',
  'testing/visual/catalog.test.ts',
  '(src/app/model.ts)',
  'src/utils/markdown/layout/cell-wrap.ts',
  'docs/x.md',
  'then',
  'testing/integration/ui/inline-stop-menu.test.tsx',
  'src/app/run.ts:12',
  'src/app/view.ts,',
  'src/app/screens/workflow.test.tsx',
  'k/m.ts,src/utils/markdown/layout/segments.ts',
  'src/app/store.ts.',
  'https://example.com/docs/guide/getting-started/index.md',
  '(src/features/workflow/components/approval-prompt/document.test.tsx)',
  'now',
];
const CELL_A = WORDS.slice(0, 9).join(' ');
const CELL_B = WORDS.slice(9).join(' ');

const BLOCKS: ReadonlyArray<readonly [string, string]> = [
  ['paragraph', WORDS.join(' ')],
  ['list item', `- ${WORDS.join(' ')}`],
  ['indented plain code fence', ['```', `    ${WORDS.join(' ')}`, '```'].join('\n')],
  [
    'grid table, first and later column',
    ['| a | b |', '|---|---|', `| ${CELL_A} | ${CELL_B} |`].join('\n'),
  ],
  [
    'table that stacks when narrow',
    [
      '| a | n | b | c | d | e | f |',
      '|---|---|---|---|---|---|---|',
      `| ${CELL_A} | w | x | y | z | ${CELL_B} | v |`,
    ].join('\n'),
  ],
];
const WIDTHS = Array.from({ length: 111 }, (_, index) => index + 10);

type Link = readonly [text: string, href: string];

function transcriptLinks(source: string, width: number): Link[][] {
  return markdownConversationRows({ keyPrefix: 'sweep', text: source, width }).map((row) =>
    row.segments.flatMap((segment): Link[] =>
      segment.href === undefined ? [] : [[segment.text, segment.href]],
    ),
  );
}

// The links of a line are the paths of the unwrapped document that the line holds whole.
function linksHeldWhole(lineText: string, paths: readonly Link[]): Link[] {
  return paths
    .map((link) => ({ link, index: lineText.indexOf(link[0]) }))
    .filter(({ index }) => index >= 0)
    .sort((left, right) => left.index - right.index)
    .map(({ link }) => link);
}

function transcriptMismatch(source: string, width: number, paths: readonly Link[]) {
  const rows = markdownConversationRows({ keyPrefix: 'sweep', text: source, width });
  const shownText = rows
    .flatMap((row) => row.segments.map((segment) => segment.text))
    .join('')
    .replace(/\s+/g, '');
  const laidOutText = layoutMarkdown(parseMarkdownBlocks(source), {
    width,
    glyphs: markdownLayoutGlyphs(),
  })
    .rows.flatMap((row) =>
      row.lines.flatMap((line) => line.segments.map((segment) => segment.text)),
    )
    .join('')
    .replace(/\s+/g, '');
  if (shownText !== laidOutText) return { shownText, laidOutText };
  for (const [line, row] of rows.entries()) {
    const text = row.segments.map((segment) => segment.text).join('');
    const links = row.segments.flatMap((segment): Link[] =>
      segment.href === undefined ? [] : [[segment.text, segment.href]],
    );
    const expected = linksHeldWhole(text, paths);
    if (JSON.stringify(links) !== JSON.stringify(expected)) return { line, text, links, expected };
  }
  return undefined;
}

function planCardMismatch(source: string, width: number, paths: readonly Link[]) {
  const links: Link[] = [];
  const changedTexts: string[][] = [];
  renderMarkdownRows({
    source,
    width,
    theme: defaultTheme,
    projectDir: PROJECT_DIR,
    decorateSegment: (input) => {
      const parts = workflowMarkdownRenderSegments(input);
      const text = parts.map((part) => part.text).join('');
      if (text !== input.segment.text) changedTexts.push([input.segment.text, text]);
      for (const part of parts) if (part.href !== undefined) links.push([part.text, part.href]);
      return parts;
    },
  });
  if (changedTexts.length > 0) return { changedTexts };
  const layout = layoutMarkdown(parseMarkdownBlocks(source), {
    width,
    glyphs: markdownLayoutGlyphs(),
  });
  const expected = layout.rows.flatMap((row) =>
    row.lines.flatMap((line) =>
      linksHeldWhole(line.segments.map((segment) => segment.text).join(''), paths),
    ),
  );
  return JSON.stringify(links) === JSON.stringify(expected) ? undefined : { links, expected };
}

describe('file path links in wrapped markdown', () => {
  beforeEach(() => configStore.__testReset({ projectDir: PROJECT_DIR }));
  afterEach(() => configStore.__testReset());

  it.each(BLOCKS)(
    'links each path that sits whole on a line and no fragment of a cut path: %s',
    (_, source) => {
      const paths = transcriptLinks(source, UNWRAPPED_WIDTH).flat();
      expect(paths.map(([text]) => text)).toEqual([
        'src/features/workflow/components/approval-prompt/confirm.test.tsx',
        'lib/a.ts',
        'testing/visual/catalog.test.ts',
        'src/app/model.ts',
        'src/utils/markdown/layout/cell-wrap.ts',
        'docs/x.md',
        'testing/integration/ui/inline-stop-menu.test.tsx',
        'src/app/run.ts:12',
        'src/app/view.ts',
        'src/app/screens/workflow.test.tsx',
        'k/m.ts',
        'src/utils/markdown/layout/segments.ts',
        'src/app/store.ts',
        'src/features/workflow/components/approval-prompt/document.test.tsx',
      ]);

      const failures = WIDTHS.flatMap((width) => {
        const transcript = transcriptMismatch(source, width, paths);
        const planCard = planCardMismatch(source, width, paths);
        return transcript === undefined && planCard === undefined
          ? []
          : [{ width, transcript, planCard }];
      });

      expect({ failingWidths: failures.map(({ width }) => width), first: failures[0] }).toEqual({
        failingWidths: [],
        first: undefined,
      });
    },
  );
});
