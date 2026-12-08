import { describe, expect, it } from 'vitest';
import {
  publication,
  publishedCommand,
  publishedPath,
  slicePublication,
  type Publication,
} from './publication.js';
import { getTerminalCellWidth } from './width.js';
import { wrapHard, wrapPathAware, wrapPathAwareLine } from './wrap.js';

describe('wrapPathAware', () => {
  it('breaks an over-long path after a separator instead of mid-filename', () => {
    const path = '.splitbrief/sessions/2026-08-10-a/state.json';

    expect(wrapHard(path, 36).split('\n')).toEqual([
      '.splitbrief/sessions/2026-08-10-a/st',
      'ate.json',
    ]);
    expect(wrapPathAware(path, 36).split('\n')).toEqual([
      '.splitbrief/sessions/2026-08-10-a/',
      'state.json',
    ]);
  });

  it('leaves text that already fits exactly as it was', () => {
    expect(wrapPathAware('write src/a.ts', 36)).toBe('write src/a.ts');
    expect(wrapPathAware('', 36)).toBe('');
  });

  it('keeps wrapping on spaces first and only splits the word that overflows', () => {
    expect(wrapPathAware('write .splitbrief/sessions/state.json now', 20).split('\n')).toEqual([
      'write',
      '.splitbrief/',
      'sessions/state.json',
      'now',
    ]);
  });

  it('falls back to a character break when one segment is wider than the row', () => {
    expect(wrapPathAware('aaaaaaaa/bb', 4).split('\n')).toEqual(['aaaa', 'aaaa', '/bb']);
  });

  it('preserves existing line breaks, so one disclosed fact stays one line', () => {
    expect(wrapPathAware('Executable: "/bin/sh"\nNetwork: open', 40).split('\n')).toEqual([
      'Executable: "/bin/sh"',
      'Network: open',
    ]);
  });

  it('wraps CJK paths by terminal cells', () => {
    const lines = wrapPathAware('界界界', 4).split('\n');

    expect(lines).toEqual(['界界', '界']);
    expect(lines.every((line) => getTerminalCellWidth(line) <= 4)).toBe(true);
  });

  it('keeps the source positions of a zero-cell token and a full-width word on the same row', () => {
    const mark = '\u{E0100}';
    const source = `abcd ${mark} wxyz`;
    const spans: { text: string; start: number }[] = [];
    wrapPathAwareLine(source, 4, (text, start) => spans.push({ text, start }));

    expect(wrapPathAware(source, 4)).toBe(`abcd\n${mark}wxyz`);
    expect(spans).toEqual([
      { text: 'abcd', start: 0 },
      { text: mark, start: 5 },
      { text: 'wxyz', start: 8 },
    ]);
  });

  it('keeps a ZWJ emoji grapheme intact while wrapping', () => {
    const lines = wrapPathAware('👩‍💻👩‍💻', 3).split('\n');

    expect(lines).toEqual(['👩‍💻', '👩‍💻']);
    expect(lines.join('')).toBe('👩‍💻👩‍💻');
  });

  it('falls back to whole graphemes for an over-wide path segment', () => {
    const lines = wrapPathAware('界界/ok', 3).split('\n');

    expect(lines).toEqual(['界', '界/', 'ok']);
    expect(lines.join('')).toBe('界界/ok');
  });
});

describe('wrapPathAwareLine span-aware wrapping', () => {
  function collectRows(
    source: string | Publication,
    width: number,
    options?: Parameters<typeof wrapPathAwareLine>[3],
  ): { text: string; spans: { text: string; start: number }[] }[] {
    const rows: { text: string; spans: { text: string; start: number }[] }[] = [];
    let current: { text: string; start: number }[] = [];
    wrapPathAwareLine(
      source,
      width,
      (text, start, endsRow) => {
        current.push({ text, start });
        if (!endsRow) return;
        rows.push({ text: current.map((span) => span.text).join(''), spans: current });
        current = [];
      },
      options,
    );
    return rows;
  }

  it('drops a prose separator at every soft-wrap boundary while keeping inline separators and leading bullets', () => {
    for (const width of [9, 10, 11, 12]) {
      const rows = collectRows('aaa · bbb · ccc', width, { dropSeparator: '·' });
      expect(rows.map((row) => row.text)).toEqual(['aaa · bbb', 'ccc']);
      expect(rows.map((row) => row.spans)).toEqual([
        [{ text: 'aaa · bbb', start: 0 }],
        [{ text: 'ccc', start: 12 }],
      ]);
    }

    expect(
      collectRows('aaa · bbb · ccc', 20, { dropSeparator: '·' }).map((row) => row.text),
    ).toEqual(['aaa · bbb · ccc']);
    expect(collectRows('· item', 4, { dropSeparator: '·' }).map((row) => row.text)).toEqual([
      '·',
      'item',
    ]);
    expect(collectRows('  · indented', 8, { dropSeparator: '·' }).map((row) => row.text)).toEqual([
      '  ·',
      'indented',
    ]);
    expect(collectRows('1234567 ·', 7, { dropSeparator: '·' }).map((row) => row.text)).toEqual([
      '1234567',
    ]);
  });

  it('keeps a separator inside a protected publication span and drops adjacent prose separators', () => {
    const source = publication('Note · ', publishedPath('/tmp/Reports · Europe'), ' · tail');
    const full = String(source);
    const rowsBeforePath = collectRows(source, 'Note'.length + 2, { dropSeparator: '·' });
    expect(rowsBeforePath[0]?.text).toBe('Note');
    expect(rowsBeforePath[1]?.text.startsWith('/tmp/')).toBe(true);

    const pathDotWidth = full.indexOf(' · Europe');
    for (const width of [pathDotWidth, pathDotWidth + 2]) {
      const rows = collectRows(source, width, { dropSeparator: '·' });
      const joined = rows.map((row) => row.text).join(' ');
      expect(joined).toContain('/tmp/Reports · Europe');
    }

    const tailDotWidth = full.indexOf(' · tail');
    for (const width of [tailDotWidth, tailDotWidth + 2]) {
      const rows = collectRows(source, width, { dropSeparator: '·' });
      expect(rows.map((row) => row.text)).toEqual(['Note · /tmp/Reports · Europe', 'tail']);
    }
  });

  it('starts the next over-long path on the row of a kept separator instead of leaving it alone', () => {
    const folder =
      '/private/var/folders/k8/y30tf3zs7pbg6bnv5hsd_7nr0000gn/T/splitbrief-stop-continue-weNGaK/quarterly-regional-financial-statements-archives/Reports · Europe';
    const source = publication(
      'files in ',
      publishedPath(
        `${folder}/.splitbrief/sessions/2026-12-08-smoke/stage-04daec19a1cb485a17bd19419bd775cd/workspace`,
      ),
      ': requirements.txt.',
    );
    const rows = collectRows(source, 56, { dropSeparator: '·' });
    expect(rows.map((row) => row.text)).toEqual([
      'files in',
      '/private/var/folders/k8/y30tf3zs7pbg6bnv5hsd_7nr0000gn/',
      'T/splitbrief-stop-continue-weNGaK/',
      'quarterly-regional-financial-statements-archives/Reports',
      '· Europe/.splitbrief/sessions/2026-12-08-smoke/',
      'stage-04daec19a1cb485a17bd19419bd775cd/workspace:',
      'requirements.txt.',
    ]);
    const full = String(source);
    for (const span of rows.flatMap((row) => row.spans)) {
      expect(full.slice(span.start, span.start + span.text.length)).toBe(span.text);
    }
  });

  it('uses continuationWidth on continuation rows and preserves source offsets', () => {
    const hard = collectRows('abcdefghijklmn', 6, { continuationWidth: 4, dropSeparator: '·' });
    expect(hard.map((row) => row.text)).toEqual(['abcdef', 'ghij', 'klmn']);
    expect(hard.map((row) => row.spans)).toEqual([
      [{ text: 'abcdef', start: 0 }],
      [{ text: 'ghij', start: 6 }],
      [{ text: 'klmn', start: 10 }],
    ]);

    const prose = collectRows('aaaa bbbb · ccccc · dddd', 9, {
      continuationWidth: 7,
      dropSeparator: '·',
    });
    expect(prose.map((row) => row.text)).toEqual(['aaaa bbbb', 'ccccc', 'dddd']);
    expect(prose.map((row) => row.spans)).toEqual([
      [{ text: 'aaaa bbbb', start: 0 }],
      [{ text: 'ccccc', start: 12 }],
      [{ text: 'dddd', start: 20 }],
    ]);
  });

  it('keeps combining-accent NFD spelling and exact publication offsets across wraps', () => {
    const command = "'/tmp/Cafe\u0301/Bearer Foundation'";
    const source = publication('Open ', publishedCommand(command), ' now');
    for (const width of [120, 22, 12]) {
      const rows = collectRows(source, width, { dropSeparator: '·' });
      for (const row of rows) {
        for (const span of row.spans) {
          expect(String(slicePublication(source, span.start, span.start + span.text.length))).toBe(
            span.text,
          );
        }
      }
      const joined = rows
        .map((row) => row.text)
        .reduce(
          (acc, line) => (acc === '' ? line : acc + (acc.endsWith('/') ? '' : ' ') + line),
          '',
        );
      expect(joined).toContain("'/tmp/Cafe\u0301/Bearer Foundation'");
      expect(joined).not.toContain('Caf\u00e9');
    }
  });
});
