import { expect, it } from 'vitest';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { getChromeContentWidth } from '../layout/chrome-rows.js';
import { recoveryPromptSummaryRows } from '../recovery/prompt-text.js';
import { promptBodyRows } from './body.js';

it('review F2: a planning output limit fits the headline rows beside its diagnostic', () => {
  const width = getChromeContentWidth(60) - 4;
  const issue = makeRecoveryIssue({
    reason: 'planner-call-failed',
    phase: 'planning',
    taskId: undefined,
    taskTitle: undefined,
    files: [],
    affectedTaskIds: [],
    message: 'Planning failed: output token limit reached',
    details: ['OpenAI Codex CLI reported: max_output_tokens'],
  });
  const rows = promptBodyRows(recoveryPromptSummaryRows(issue, width), width);
  const lines = rows.flatMap((row) => (row.kind === 'headline' ? [row.row.text] : []));
  expect(lines.join(' ')).toContain(issue.message);
  for (const line of lines) expect(line.length).toBeLessThanOrEqual(width);
});
