import { expect, it } from 'vitest';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { runnerHaltRow } from './runner-defect.js';

const issue = makeRecoveryIssue({ reason: 'runner-unauthenticated', message: 'Signed out.' });

it('audit f1-G2: the transcript uses an excerpt of a long provider diagnostic', () => {
  const words =
    'HTTP 401 Unauthorized.\n' + 'Requested permission for another project.\n'.repeat(165);
  const row = runnerHaltRow(issue, 'Custom Shell', words);
  expect(row).toContain('Custom Shell reported: HTTP 401 Unauthorized.');
  expect(row.length).toBeLessThan(words.length);
});

it('audit f1-G3: the transcript closes the attribution on the last word', () => {
  const row = runnerHaltRow(issue, 'Custom Shell', 'HTTP 401 Unauthorized. Sign in again.\n');
  expect(row).toBe('Signed out. (Custom Shell reported: HTTP 401 Unauthorized. Sign in again.)');
});
