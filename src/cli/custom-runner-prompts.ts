import { createInterface } from 'node:readline/promises';
import {
  CONFIRM_PHRASE,
  type ApprovalReviewResult,
  type TieredApprovalRequest,
  type TieredApprovalResponse,
} from '../core/approval/types.js';
import type { ArtifactApprovalReview } from '../engine/runners/types.js';
import { stripTerminalControls } from '../utils/display-text/sanitize.js';
import { holdSlowProbeLines } from './slow-probe-line.js';

type CustomRunnerPromptOptions = Readonly<{
  prompt?: typeof promptForLine | undefined;
  write?: ((text: string) => void) | undefined;
}>;

export async function promptForLine(question: string, signal?: AbortSignal): Promise<string> {
  const releaseSlowProbeLines = holdSlowProbeLines();
  const readline = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const eof = Symbol('eof');
    const closed = new Promise<typeof eof>((resolve) => readline.once('close', () => resolve(eof)));
    const answer = await Promise.race([readline.question(question, { signal }), closed]);
    return answer === eof ? '' : answer;
  } finally {
    readline.close();
    releaseSlowProbeLines();
  }
}

function deny(reason: string): TieredApprovalResponse {
  return { decision: 'deny', reason };
}

export async function promptCustomRunnerDisclosure(
  input: Readonly<{
    request: TieredApprovalRequest;
    signal?: AbortSignal | undefined;
    options?: CustomRunnerPromptOptions | undefined;
  }>,
): Promise<TieredApprovalResponse> {
  const prompt = input.options?.prompt ?? promptForLine;
  const write = input.options?.write ?? ((text) => process.stderr.write(text));
  write(`\n${input.request.actionDescription}\n\n`);

  try {
    const phrase = await prompt(
      `Type ${CONFIRM_PHRASE} to trust this exact configured runner: `,
      input.signal,
    );
    if (phrase.trim() !== CONFIRM_PHRASE) return deny('Configured runner trust was not confirmed.');
    return { decision: 'confirm', phrase: CONFIRM_PHRASE, reason: '' };
  } catch {
    return deny('Configured runner trust prompt was cancelled.');
  }
}

export async function promptCustomRunnerArtifactApproval(
  input: ArtifactApprovalReview &
    Readonly<{
      options?: CustomRunnerPromptOptions | undefined;
    }>,
): Promise<ApprovalReviewResult> {
  const prompt = input.options?.prompt ?? promptForLine;
  const write = input.options?.write ?? ((text) => process.stderr.write(text));
  try {
    const label = stripTerminalControls(input.label);
    const artifact = stripTerminalControls(input.text);
    write(`\nReview ${label}:\n\n${artifact}\n`);
    const answer = await prompt('Approve this artifact? [y/N] ');
    return answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes'
      ? { approved: true }
      : { approved: false };
  } catch {
    return { approved: false };
  }
}
