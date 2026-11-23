import { expect, it } from 'vitest';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { getChromeContentWidth } from '../layout/chrome-rows.js';
import { recoveryPromptSummaryRows } from '../recovery/prompt-text.js';
import { promptBodyRows } from './body.js';

it('review F2: a wrapped recovery headline row does not start with the break space', () => {
  const width = getChromeContentWidth(60) - 4;
  const issue = makeRecoveryIssue({
    reason: 'planner-call-failed',
    phase: 'planning',
    taskId: undefined,
    taskTitle: undefined,
    files: [],
    affectedTaskIds: [],
    details: [],
    message: 'Planning failed: Claude Code CLI timed out after 4s',
    switchSeat: { seat: 'plan', candidates: [{ tool: 'codex', readiness: 'ready' }] },
  });

  const headline = promptBodyRows(recoveryPromptSummaryRows(issue, width), width).flatMap((row) =>
    row.kind === 'headline' ? [row.row.text] : [],
  );

  expect(width).toBe(54);
  expect(headline).toEqual(['Seat down · Planning failed: Claude Code CLI timed out', 'after 4s']);
});

it('keeps the segment tones aligned across multiple trimmed headline rows', () => {
  const rows = promptBodyRows(
    [
      {
        kind: 'headline',
        tone: 'attention',
        text: '1234567890 two three four',
        parts: [
          { text: '1234567890 ', tone: 'textDim' },
          { text: 'two three ', tone: 'text' },
          { text: 'four', tone: 'textDim' },
        ],
      },
    ],
    10,
  );

  expect(rows).toEqual([
    {
      kind: 'message-line',
      text: '1234567890',
      parts: [{ text: '1234567890', tone: 'textDim' }],
    },
    { kind: 'message-line', text: 'two three', parts: [{ text: 'two three', tone: 'text' }] },
    { kind: 'message-line', text: 'four', parts: [{ text: 'four', tone: 'textDim' }] },
  ]);
});

it('audit f3-G1: a narrow recovery headline keeps the reason beside diagnostic facts', () => {
  const width = getChromeContentWidth(60) - 4;
  const issue = makeRecoveryIssue({
    reason: 'planner-call-failed',
    message: 'Planner consult for T901 failed: the prompt is too large',
    details: ['Claude Code CLI reported: Prompt is too long'],
  });
  const rows = promptBodyRows(recoveryPromptSummaryRows(issue, width), width);
  const headline = rows.flatMap((row) => (row.kind === 'headline' ? [row.row.text] : []));
  expect(headline.join(' ')).toContain('the prompt is too large');
  for (const line of headline) expect(line.length).toBeLessThanOrEqual(width);
});
