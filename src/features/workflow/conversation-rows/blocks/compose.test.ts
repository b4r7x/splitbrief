import { describe, expect, it } from 'vitest';
import { wrappedSegmentsBlock } from './compose.js';
import { continueRunCommand } from '../../../../core/recovery/resume-command.js';
import {
  fieldPublication,
  isPublication,
  publicationRecord,
} from '../../../../utils/display-text/publication.js';
import { DEFAULT_REDACTION_MARKER } from '../../../../utils/redact/secrets.js';
import { rowText } from '#testing/helpers/event-rows.js';

describe('wrappedSegmentsBlock', () => {
  it('keeps seat and separator tones while wrapping and windowing once', () => {
    const block = wrappedSegmentsBlock({
      keyPrefix: 'review',
      width: 24,
      kind: 'card',
      segments: [
        { text: 'Reviewer', tone: 'reviewer' },
        { text: ' · ', tone: 'textDim' },
        { text: 'call failed after one repair', tone: 'textDim' },
      ],
    });
    if (block === null) throw new Error('Expected wrapped block');
    const rows = block.createRows(0, block.rowCount);
    expect(rows.flatMap((row) => row.segments)).toContainEqual({
      text: 'Reviewer',
      tone: 'reviewer',
    });
    expect(rows.flatMap((row) => row.segments)).toContainEqual({ text: ' · ', tone: 'textDim' });
    expect(rows.map(rowText).join(' ')).toBe('Reviewer · call failed after one repair');
    expect(block.createRows(1, block.rowCount)).toEqual(rows.slice(1));
    expect(rows.every((row) => row.kind === 'card')).toBe(true);
  });
});

it('masks ordinary text across style changes and keeps the adjacent Continue command', () => {
  const command = continueRunCommand({
    sessionId: 'run',
    projectDir: '/tmp/sk-learn-classification-examples',
  });
  const block = wrappedSegmentsBlock({
    keyPrefix: 'notice',
    width: 200,
    segments: [
      { text: 'Skip brief', tone: 'error', bold: true },
      { text: ' · Bearer ', tone: 'textDim' },
      { text: 'mF_9.B5f-4.1JqM ', tone: 'warning' },
      publicationRecord({ text: command, tone: 'text' }),
    ],
  });
  const rows = block?.createRows(0, 1) ?? [];
  expect(rows.map(rowText)).toEqual([`Skip brief · Bearer ${DEFAULT_REDACTION_MARKER} ${command}`]);
  expect(rows[0]?.segments).toContainEqual({ text: 'Skip brief', tone: 'error', bold: true });
  expect(rows[0]?.segments).toContainEqual({ text: String(command), tone: 'text' });
});

it.each([80, 160])(
  'masks a multiline assignment across styles and keeps the command at %i columns',
  (width) => {
    const label = 'Copy the connection details to the support request for the test: password:';
    const command = continueRunCommand({
      sessionId: 'run',
      projectDir: '/tmp/sk-learn-classification-examples',
    });
    const block = wrappedSegmentsBlock({
      keyPrefix: 'notice',
      width,
      segments: [
        {
          text: `${label} `,
          tone: 'textDim',
        },
        { text: 'example\nNext step\n', tone: 'warning' },
        publicationRecord({ text: command, tone: 'text' }),
      ],
    });
    const rows = block?.createRows(0, block.rowCount) ?? [];
    expect(rows.map(rowText).map((text) => text.trimEnd())).toEqual([
      ...(width === 80
        ? [label, DEFAULT_REDACTION_MARKER]
        : [`${label} ${DEFAULT_REDACTION_MARKER}`]),
      'Next step',
      String(command),
    ]);
    const segment = rows.at(-1)?.segments.at(-1);
    expect(segment).toEqual({ text: String(command), tone: 'text' });
    if (!segment) throw new Error('Expected the Continue command');
    const value = fieldPublication(segment, 'text', segment.text);
    expect(isPublication(value) && value.parts).toContainEqual({ command: String(command) });
  },
);
