import { describe, expect, it } from 'vitest';
import { forceUnicodeGlyphs } from '#testing/helpers/glyphs.js';
import { glyph, markdownLayoutGlyphs } from '../../../lib/glyphs.js';
import { getTerminalCellWidth } from '../../display-text/width.js';
import { layoutMarkdownTable } from './table.js';
import type {
  MarkdownLayoutLine,
  MarkdownTableAlignment,
  MarkdownTableBlock,
  MarkdownTableCell,
} from '../types.js';

function lineText(line: MarkdownLayoutLine): string {
  return line.segments.map((segment) => segment.text).join('');
}

// The column and divider expectations below are written as the unicode glyphs themselves, so
// the tier is pinned here instead of following whether the suite runs against a TTY.
forceUnicodeGlyphs();

const GLYPHS = markdownLayoutGlyphs();
const COLUMN_SEPARATOR_CHAR = '\u2502';

function tableCell(text: string): MarkdownTableCell {
  return { text, inlines: [{ kind: 'text', text }] };
}

function tableBlock(input: {
  header: readonly string[];
  rows: readonly (readonly string[])[];
  alignments?: readonly MarkdownTableAlignment[];
}): MarkdownTableBlock {
  return {
    kind: 'table',
    alignments: input.alignments ?? input.header.map(() => 'left'),
    header: input.header.map(tableCell),
    rows: input.rows.map((row) => row.map(tableCell)),
  };
}

function tableLines(block: MarkdownTableBlock, width: number): string[] {
  return layoutMarkdownTable({ block, width, key: 'table', glyphs: GLYPHS }).flatMap((row) =>
    row.lines.map(lineText),
  );
}

describe('layoutMarkdownTable', () => {
  it('aligns columns, separates them with borders, and underlines the header', () => {
    const block = tableBlock({
      header: ['Name', 'Qty'],
      rows: [
        ['apple', '1'],
        ['kiwi', '12'],
      ],
    });

    expect(tableLines(block, 40)).toEqual([
      'Name  │ Qty',
      glyph('divider').repeat(11),
      'apple │ 1',
      'kiwi  │ 12',
    ]);
  });

  it('pads cells according to column alignment', () => {
    const block = tableBlock({
      header: ['left', 'center', 'right'],
      rows: [['a', 'b', 'c']],
      alignments: ['left', 'center', 'right'],
    });

    expect(tableLines(block, 40)).toEqual([
      'left │ center │ right',
      glyph('divider').repeat(21),
      'a    │   b    │     c',
    ]);
  });

  it('marks header cells, separators, padding, and the underline with table segment kinds', () => {
    const rows = layoutMarkdownTable({
      block: tableBlock({ header: ['Name', 'Qty'], rows: [['apple', '1']] }),
      width: 40,
      key: 'k',
      glyphs: GLYPHS,
    });

    const headerSegments = rows[0]?.lines[0]?.segments ?? [];
    expect(headerSegments.map((segment) => segment.kind)).toEqual([
      'tableHeader',
      'tableBorder',
      'tableHeader',
    ]);

    const underlineSegments = rows[0]?.lines[1]?.segments ?? [];
    expect(underlineSegments.every((segment) => segment.kind === 'tableBorder')).toBe(true);

    const bodySegments = rows[1]?.lines[0]?.segments ?? [];
    expect(bodySegments.some((segment) => segment.kind === 'text')).toBe(true);
    expect(bodySegments.some((segment) => segment.kind === 'tableBorder')).toBe(true);
  });

  it('wraps overflowing cells inside their column without corrupting neighbors', () => {
    const path = 'src/features/workflow/conversation-rows/markdown-rows.ts';
    const block = tableBlock({ header: ['File', 'Note'], rows: [[path, 'ok']] });
    const width = 24;
    const rows = layoutMarkdownTable({ block, width, key: 'k', glyphs: GLYPHS });
    const lines = rows.flatMap((row) => row.lines.map(lineText));

    expect(lines.every((line) => getTerminalCellWidth(line) <= width)).toBe(true);

    const bodyLines = (rows[1]?.lines ?? []).map(lineText);
    expect(bodyLines.length).toBeGreaterThan(1);
    expect(bodyLines[0]).toContain('ok');
    expect(
      bodyLines.map((line) => (line.split(COLUMN_SEPARATOR_CHAR)[0] ?? '').trim()).join(''),
    ).toBe(path);
  });

  it.each([8, 12, 16, 20, 28])('keeps every emitted line within width %d', (width) => {
    const block = tableBlock({
      header: ['Alpha column', 'Beta', 'Gamma column'],
      rows: [
        ['long content here that wraps', 'x', 'more long content'],
        ['a', 'medium text', 'b'],
      ],
    });
    const lines = tableLines(block, width);

    expect(lines.length).toBeGreaterThan(0);
    expect(lines.every((line) => getTerminalCellWidth(line) <= width)).toBe(true);
  });

  it.each([8, 12])('stacks narrow cells without losing column ownership at width %d', (width) => {
    const block = tableBlock({
      header: ['Name', 'Owner', 'State'],
      rows: [['界界界界界', '👩‍💻', 'done']],
    });
    const rows = layoutMarkdownTable({ block, width, key: 'k', glyphs: GLYPHS });
    const body = rows[1]?.lines ?? [];

    expect(body.map(lineText).join('').replaceAll(' ', '')).toBe('界界界界界👩‍💻done');
    expect(body.map(lineText).some((line) => line.trim() === '👩‍💻')).toBe(true);
    expect(
      rows
        .flatMap((row) => row.lines)
        .every((line) => getTerminalCellWidth(lineText(line)) <= width),
    ).toBe(true);
  });

  it('keeps wide graphemes intact in the responsive fallback', () => {
    const block = tableBlock({
      header: ['A', 'B'],
      rows: [['界界界界', '👩‍💻界']],
    });
    const rows = layoutMarkdownTable({ block, width: 8, key: 'k', glyphs: GLYPHS });
    const bodyLines = (rows[1]?.lines ?? []).map(lineText);

    expect(bodyLines.join('').replaceAll(' ', '')).toBe('界界界界👩‍💻界');
    expect(bodyLines.every((line) => getTerminalCellWidth(line) <= 8)).toBe(true);
  });

  it('every grid line fits its width', () => {
    const cells: MarkdownTableCell[] = [
      tableCell('ok'),
      tableCell('src/features/workflow/prompt-rows/confirm-panel.ts'),
      tableCell('日本語のテキスト'),
      tableCell('👍🏽👍🏽 👩‍💻 🇵🇱'),
      tableCell('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
      tableCell('b c d e f g'),
      {
        text: '[docs](https://example.com/docs/guide/getting-started/index.md)',
        inlines: [
          {
            kind: 'link',
            text: 'docs',
            href: 'https://example.com/docs/guide/getting-started/index.md',
          },
        ],
      },
      tableCell('https://example.com/docs/guide/getting-started/index.md'),
      {
        text: 'see `src/app/run.ts:12` and **BLOCKED** [界界界界👩‍💻界](https://example.com)',
        inlines: [
          { kind: 'text', text: 'see ' },
          { kind: 'code', text: 'src/app/run.ts:12' },
          { kind: 'text', text: ' and ' },
          { kind: 'bold', text: 'BLOCKED' },
          { kind: 'text', text: ' ' },
          { kind: 'link', text: '界界界界👩‍💻界', href: 'https://example.com' },
        ],
      },
    ];
    const alignments: MarkdownTableAlignment[] = [
      'left',
      'center',
      'right',
      'right',
      'center',
      'left',
    ];
    const blocks = [1, 2, 3, 4, 5, 6].flatMap((columns) =>
      [0, 4].map((offset): MarkdownTableBlock => {
        const row = (start: number) =>
          [...cells.slice(start), ...cells.slice(0, start)].slice(0, columns);
        return {
          kind: 'table',
          alignments: alignments.slice(0, columns),
          header: row(offset),
          rows: [row(offset + 1), row(offset + 2), row(offset + 3).slice(1)],
        };
      }),
    );

    const failures = blocks.flatMap((block, index) =>
      Array.from({ length: 119 }, (_, step) => step + 2).flatMap((width) =>
        tableLines(block, width)
          .filter((line) => getTerminalCellWidth(line) > width)
          .map((line) => ({ table: index, width, line })),
      ),
    );

    expect(failures).toEqual([]);
  });

  it('keeps link segments and hrefs inside body cells', () => {
    const block: MarkdownTableBlock = {
      kind: 'table',
      alignments: ['left'],
      header: [tableCell('Docs')],
      rows: [
        [
          {
            text: '[docs](https://example.com)',
            inlines: [{ kind: 'link', text: 'docs', href: 'https://example.com' }],
          },
        ],
      ],
    };
    const rows = layoutMarkdownTable({ block, width: 40, key: 'k', glyphs: GLYPHS });

    const link = (rows[1]?.lines[0]?.segments ?? []).find((segment) => segment.kind === 'link');
    expect(link?.text).toBe('docs');
    expect(link?.href).toBe('https://example.com');
  });
});
