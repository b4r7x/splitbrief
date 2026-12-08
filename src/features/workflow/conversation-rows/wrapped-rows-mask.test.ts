import { describe, expect, it } from 'vitest';
import { glyph } from '../../../lib/glyphs.js';
import { getTerminalCellWidth } from '../../../utils/display-text/width.js';
import { redactSecrets } from '../../../utils/redact/secrets.js';
import { calloutRowsBlock } from './blocks/callout.js';
import { cardRowsBlock, wholeSegmentsBlock, wrappedSegmentsBlock } from './blocks/compose.js';
import { taskStartedRowBlock } from './blocks/task-started.js';
import { promptTextBlock, wrappedTextBlock } from './blocks/wrapped-text.js';
import { answeredQuestionsRowBlock } from './event-rows/answered-questions.js';
import { attachedInputsRowBlock } from './event-rows/attached-inputs.js';
import { wrapWidthFor } from './row-format/markers.js';
import { preformattedOutputBlock } from './row-format/preformatted-block.js';
import { treeLines, treeRow } from './row-format/tree.js';
import { implementerFailedRowBlock } from './event-rows/execution.js';
import { taskId } from '../../../core/schemas/task.js';
import type { ConversationRow, ConversationRowBlock } from './types.js';

const MARKER = '***REDACTED***';
const SECRET = 'sk_live_abc123';

function blockRows(block: ConversationRowBlock | null): ConversationRow[] {
  return block === null ? [] : block.createRows(0, block.rowCount);
}

function rowText(row: ConversationRow): string {
  return row.segments.map((segment) => segment.text).join('');
}

function unspaced(text: string): string {
  return text.replace(/\s+/g, '');
}

type Path = (text: string, width: number) => ConversationRow[];

const BLOCK_PATHS: Record<'wholeSegmentsBlock' | 'wrappedTextBlock', Path> = {
  wholeSegmentsBlock: (text, width) =>
    blockRows(wholeSegmentsBlock('p', [[{ text, tone: 'textDim' }]], width, 'message')),
  wrappedTextBlock: (text, width) =>
    blockRows(wrappedTextBlock({ keyPrefix: 't', text, width, tone: 'text' })),
};

const CASES = [
  {
    name: 'a project folder named password=fixtures',
    text: 'SPLITBRIEF could not tell who wrote these protected files in /tmp/x/projects/password=fixtures: requirements.txt. Open it.',
    word: 'password=fixtures:',
    narrow: 98,
  },
  {
    name: 'a check error with password: required',
    text: 'The login check failed with password: required field is missing in the signup form fields',
    word: 'password: required',
    narrow: 49,
  },
  {
    name: 'a shell hint with API_KEY=changeme',
    text: 'Set API_KEY=changeme in your shell, then run the tests again to see the result here',
    word: 'API_KEY=changeme',
    narrow: 23,
  },
];

describe.each(Object.entries(BLOCK_PATHS))('%s masks the whole text once', (_name, render) => {
  it.each(CASES)('shows the same words at every width: $name', ({ text, word, narrow }) => {
    expect(redactSecrets(text)).toBe(text);
    for (const width of [200, narrow]) {
      const rows = render(text, width).map(rowText);
      expect(rows.join('\n')).not.toContain(MARKER);
      expect(unspaced(rows.join(''))).toBe(unspaced(text));
      expect(unspaced(rows.join(''))).toContain(unspaced(word));
      for (const row of rows) {
        expect(getTerminalCellWidth(row)).toBeLessThanOrEqual(wrapWidthFor('message', width));
      }
    }
  });

  it('masks a secret-shaped value at every width', () => {
    const text = `Set API_KEY=${SECRET} in your shell, then run the tests again to see the result here`;
    for (let width = 8; width <= 200; width += 1) {
      const rows = render(text, width).map(rowText);
      expect(unspaced(rows.join(''))).toBe(unspaced(redactSecrets(text)));
      expect(unspaced(rows.join(''))).not.toContain(SECRET);
      for (const row of rows) expect(row).not.toContain('abc123');
    }
  });
});

const LOGIN =
  'The login check failed with password: required field is missing in the signup form fields';

const PRODUCERS: Record<string, Path> = {
  ...BLOCK_PATHS,
  wrappedSegmentsBlock: (text, width) =>
    blockRows(
      wrappedSegmentsBlock({ keyPrefix: 's', segments: [{ text, tone: 'textDim' }], width }),
    ),
  promptTextBlock: (text, width) => blockRows(promptTextBlock({ keyPrefix: 'u', text, width })),
  cardRowsBlock: (text, width) =>
    blockRows(
      cardRowsBlock({ keyPrefix: 'c', label: 'Cause', value: text, width, labelTone: 'textDim' }),
    ),
  calloutRowsBlock: (text, width) =>
    blockRows(
      calloutRowsBlock({ keyPrefix: 'o', label: 'Blocked', value: text, width, severity: 'error' }),
    ),
  preformattedOutputBlock: (text, width) =>
    blockRows(
      preformattedOutputBlock({ keyPrefix: 'e', label: 'Error', text, width, tone: 'error' }),
    ),
  taskStartedRowBlock: (text, width) =>
    blockRows(
      taskStartedRowBlock({ keyPrefix: 'h', taskId: 'T-1', title: text, metadata: [], width }),
    ),
  treeRow: (text, width) => {
    const lines = treeLines(
      [{ label: 'Goal', hang: 0, segments: [{ text, tone: 'text' }] }],
      width,
    );
    return lines.map((line, index) => treeRow(`g:${index}`, line, index === lines.length - 1));
  },
  answeredQuestionsRowBlock: (text, width) =>
    blockRows(
      answeredQuestionsRowBlock({ keyPrefix: 'q', qa: [{ question: text, answer: text }], width }),
    ),
  attachedInputsRowBlock: (text, width) =>
    blockRows(
      attachedInputsRowBlock({
        keyPrefix: 'a',
        attachedInputs: [{ kind: 'text', path: `/tmp/${text}/spec.md` }],
        width,
      }),
    ),
};

describe.each(Object.entries(PRODUCERS))('%s masks before it wraps', (_name, render) => {
  it('keeps a plain word that ends a row at every width', () => {
    expect(redactSecrets(LOGIN)).toBe(LOGIN);
    for (let width = 20; width <= 140; width += 1) {
      const rows = render(LOGIN, width).map(rowText);
      expect(rows.join('\n'), `width ${width}`).not.toContain(MARKER);
      const words = unspaced(rows.join('').replaceAll(glyph('wrapContinuation'), ''));
      expect(words, `width ${width}`).toContain('password:required');
    }
  });

  it('hides a secret-shaped value at every width', () => {
    const text = `Set API_KEY=${SECRET} in your shell, then run the tests again to see the result here`;
    for (let width = 20; width <= 140; width += 1) {
      const rows = render(text, width).map(rowText);
      expect(unspaced(rows.join('')), `width ${width}`).not.toContain(SECRET);
      for (const row of rows) expect(row, `width ${width}`).not.toContain('abc123');
    }
  });
});

describe('preformattedOutputBlock masks its header and footer before it cuts them', () => {
  it('hides a secret-shaped value in the label, the meta and the run command', () => {
    for (const width of [20, 40, 60, 100, 140]) {
      const rows = blockRows(
        preformattedOutputBlock({
          keyPrefix: 'e',
          label: `Error API_KEY=${SECRET}`,
          meta: `test API_KEY=${SECRET}`,
          text: 'line one\nline two',
          width,
          tone: 'error',
          moreHint: `run API_KEY=${SECRET} npm test`,
        }),
      );
      const textOf = (key: string) =>
        rows
          .filter((row) => row.key === key)
          .map(rowText)
          .join('');
      const header = textOf('e-top');
      const footer = textOf('e-more');
      for (const row of rows) expect(rowText(row), `width ${width}`).not.toContain('abc123');
      expect(header, `width ${width}`).toMatch(/^Error /);
      expect(footer, `width ${width}`).toMatch(/run .*test$/);
      if (width < 60) continue;
      expect(header, `width ${width}`).toBe(`Error API_KEY=${MARKER}  test API_KEY=${MARKER}`);
      expect(footer, `width ${width}`).toBe(`${glyph('treeLast')} run API_KEY=${MARKER} npm test`);
    }
  });
});

describe('wrapped rows against the whole-text mask (fixed-seed messages)', () => {
  const KEYS = ['password', 'API_KEY', 'DB_PASSWORD', 'token', 'secret', 'client_secret'];
  const SEPARATORS = ['=', ': ', ' = ', '="', ":'"];
  const VALUES = [
    'hunter2',
    'changeme',
    'required',
    'sk_live_abc123XYZ',
    'Bearer abc.def.ghi',
    `ghp_${'a'.repeat(36)}`,
    `sk-ant-api03-${'b'.repeat(40)}`,
    `AKIA${'C'.repeat(16)}`,
    'p@ss/word',
    'x'.repeat(30),
  ];
  const FILLER = ['the', 'check', 'failed', 'in', '/tmp/a/b', 'run', 'see', 'requirements.txt'];

  function messages(count: number): { text: string; values: string[] }[] {
    let seed = 7;
    const next = (size: number) => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return Math.floor((seed / 2 ** 31) * size);
    };
    const pick = <T>(list: readonly T[]): T => list[next(list.length)] as T;
    return Array.from({ length: count }, () => {
      const words: string[] = [];
      const values: string[] = [];
      for (let index = 3 + next(12); index > 0; index -= 1) {
        if (next(4) > 0) {
          words.push(pick(FILLER));
          continue;
        }
        const separator = pick(SEPARATORS);
        const value = pick(VALUES);
        const quote = separator.endsWith('"') ? '"' : separator.endsWith("'") ? "'" : '';
        words.push(`${pick(KEYS)}${separator}${value}${quote}`);
        values.push(value);
      }
      return { text: words.join(' '), values };
    });
  }

  // Rows of 8 to 40 cells cut every key=value word after its key, inside or after its separator
  // and inside or after its value. The wider widths wrap at the spaces between the words.
  const WIDTHS = [
    ...Array.from({ length: 33 }, (_, index) => 8 + index),
    ...Array.from({ length: 10 }, (_, index) => 48 + index * 8),
  ];

  it.each(Object.entries(BLOCK_PATHS))(
    '%s shows the whole-text mask at every width and no value it hides',
    (_name, render) => {
      for (const { text, values } of messages(40)) {
        const whole = redactSecrets(text);
        const oneRow = unspaced(render(text, 10_000).map(rowText).join(''));
        const hidden = values.filter((value) => value.length >= 6 && !whole.includes(value));
        for (const width of WIDTHS) {
          const rows = render(text, width).map(rowText);
          const joined = unspaced(rows.join(''));
          expect(joined, `${text} @ ${width}`).toBe(oneRow);
          for (const value of hidden) {
            expect(joined, `${text} @ ${width}`).not.toContain(unspaced(value));
            for (const row of rows) expect(row).not.toContain(value);
          }
          for (const row of rows) {
            expect(getTerminalCellWidth(row), `${text} @ ${width}`).toBeLessThanOrEqual(
              wrapWidthFor('message', width),
            );
          }
        }
      }
    },
  );
});

const CUT_TEXT = 'Fix the form that says password: required when the field is empty and the rest';

// A row cut to its width from a text that was masked whole: the cut must not decide what is masked.
const CUT_PATHS: Record<string, (text: string, width: number) => ConversationRow[]> = {
  implementerFailedRowBlock: (text, width) =>
    blockRows(
      implementerFailedRowBlock(
        'f',
        {
          type: 'implementer_generate_failed',
          ts: 0,
          phase: 'implementing',
          taskId: taskId('T001'),
          error: text,
        },
        width,
        false,
      ),
    ),
};

describe.each(Object.entries(CUT_PATHS))('%s masks before it cuts a row', (_name, render) => {
  it('keeps a plain word at the cut at every width', () => {
    for (let width = 20; width <= 140; width += 1) {
      const rows = render(CUT_TEXT, width).map(rowText);
      expect(rows.length, `width ${width}`).toBeGreaterThan(0);
      expect(rows.join('\n'), `width ${width}`).not.toContain(MARKER);
    }
  });

  it('hides a secret-shaped value at every width', () => {
    for (let width = 20; width <= 140; width += 1) {
      const rows = render(`Set API_KEY=${SECRET} before the run starts`, width).map(rowText);
      expect(rows.join('\n'), `width ${width}`).not.toContain('abc123');
    }
  });
});
