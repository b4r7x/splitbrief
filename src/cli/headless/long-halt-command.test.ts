import { execFileSync } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { createInitialState } from '../../core/state/machine.js';
import {
  boundHeadlessJsonRecord,
  HeadlessJsonRecordSchema,
} from '../../engine/events/public-json.js';
import { buildReviewFailedRecoveryIssue } from '../../engine/orchestrator/recovery/builders/review-failed.js';
import { buildSeatDownIssue } from '../../engine/orchestrator/recovery/builders/seat-down.js';
import {
  DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS,
  publishTerminalDiagnostic,
  sanitizeTerminalDiagnosticText,
} from '../../utils/display-text/diagnostic.js';
import {
  isPublication,
  jsonPublication,
  publicationRecord,
  publishText,
} from '../../utils/display-text/publication.js';
import { errorText, toErrorMessage } from '../../utils/format/errors.js';
import { emitRecoveryAndFailIfPending } from './outcome.js';

function parseShellCommand(command: string): string[] {
  const output = execFileSync('/bin/sh', {
    input: 'set -eu\nsplitbrief() { printf "%s\\0" splitbrief "$@"; }\n' + command,
    encoding: 'utf8',
  });
  return output.split('\0').slice(0, -1);
}

function printedCommand(stderr: string, label: string): string {
  const prefix = `${label}: `;
  const line = stderr.split('\n').find((row) => row.startsWith(prefix));
  if (line === undefined) throw new Error(`Missing ${label} in:\n${stderr}`);
  return line.slice(prefix.length);
}

it('a long sign-in diagnostic leaves the continue command on stderr', () => {
  const scopes = Array.from({ length: 165 }, (_, i) => `projects/team-${i}/read`).join(', ');
  const issue = buildSeatDownIssue({
    seat: 'plan',
    phase: 'planning',
    runner: { kind: 'shell', command: 'provider' },
    words: `HTTP 401 Unauthorized. Requested scopes: ${scopes}. Ask the organization owner to renew access.`,
    classification: { class: 'account', cause: 'auth' },
    createdAt: '2026-11-21T10:00:00Z',
  });
  let stderr = '';
  try {
    emitRecoveryAndFailIfPending({
      projectDir: '/project',
      state: { ...createInitialState('example'), pendingRecovery: issue },
      sessionId: 'saved-run',
      reviewNone: false,
      plain: true,
    });
  } catch (error) {
    stderr = toErrorMessage(error, { preserveLineBreaks: true });
  }
  expect(stderr).toContain('runner-unauthenticated');
  expect(stderr.slice(-200)).toContain('Continue with: splitbrief continue saved-run');
});

it('keeps the complete continue command at the 3,920-character planner boundary while JSON stays unchanged', () => {
  const projectDir = '/work/projects/sk-learn-classification-examples';
  const questionText = 'q'.repeat(3920);
  const question = { id: 'scope', type: 'input' as const, text: questionText };
  const state = {
    ...createInitialState('Refactor the module'),
    pendingPlannerConversation: {
      call: 'plan' as const,
      text: questionText,
      questions: [question],
      answers: [],
      answered: false,
    },
  };
  const writeRecord = vi.fn();
  let thrown: unknown;
  try {
    emitRecoveryAndFailIfPending({
      projectDir,
      plain: false,
      reviewNone: false,
      state,
      sessionId: 'legacy-plan',
      writeRecord,
    });
  } catch (error) {
    thrown = error;
  }
  const published = publishTerminalDiagnostic(errorText(thrown), { preserveLineBreaks: true });
  const stderr = toErrorMessage(thrown, { preserveLineBreaks: true });

  expect(isPublication(published)).toBe(true);
  expect(String(published)).toBe(stderr);
  expect(stderr.length).toBeLessThanOrEqual(DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS);
  expect(stderr).toMatch(/^The planner needs your reply\.\nq+…\nContinue with: /);

  const command = printedCommand(stderr, 'Continue with');
  expect(parseShellCommand(command)).toEqual([
    'splitbrief',
    'continue',
    'legacy-plan',
    '--project',
    projectDir,
  ]);

  // Fatal debug logging serializes the returned Publication without masking the command path.
  const fatalJson = jsonPublication(publicationRecord({ message: published }));
  if (fatalJson === undefined) throw new Error('Expected typed fatal log publication');
  expect(JSON.parse(publishText(fatalJson, (text) => text).text).message).toBe(stderr);

  // Ordinary string truncation still cuts at 4,000 characters and loses the trailing command.
  const plainText = thrown instanceof Error ? thrown.message : '';
  const ordinary = sanitizeTerminalDiagnosticText(plainText, { preserveLineBreaks: true });
  expect(ordinary).toHaveLength(DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS);
  expect(ordinary.endsWith('…')).toBe(true);
  expect(ordinary).not.toContain(command);

  // JSON stdout record keeps the full question and exact resumeCommand unchanged.
  expect(writeRecord).toHaveBeenCalledOnce();
  const rawRecord = writeRecord.mock.calls[0]?.[0];
  const parsed = HeadlessJsonRecordSchema.parse(boundHeadlessJsonRecord(rawRecord));
  if (parsed.type !== 'input_required') throw new Error('Expected input_required record');
  expect(parsed.message).toBe(questionText);
  expect(parsed.questions).toEqual([question]);
  expect(parseShellCommand(parsed.resumeCommand)).toEqual([
    'splitbrief',
    'continue',
    'legacy-plan',
    '--project',
    projectDir,
  ]);
});

it.each([
  ['--plain', true],
  ['--json', false],
] as const)(
  'keeps every fourth-round choice command in %s mode when 20 short details exceed 4,000 characters',
  (mode, plain) => {
    const projectDir = '/work/Bearer Foundation/service';
    const secret = 'Bearer mF_9.B5f-4.1JqM';
    const detail = (prefix: string) =>
      `${prefix}: ${'verification note '.repeat(11)}tail`.slice(0, 240);
    const details = [
      'Patch: 1 file, +1 −1',
      `F4: Reject malformed input and never echo ${secret} back in the error response.`,
      detail('C1 (fail)'),
      ...Array.from({ length: 17 }, (_, index) => detail(`C${index + 2} (pass)`)),
    ];
    expect(details).toHaveLength(20);
    const fixTask = makeTaskSpec({
      id: 'T002',
      title: 'Repair total',
      intent: 'Fix blocking review finding F4.',
      criteria: ['C1'],
      suggestedFiles: ['src/total.mjs'],
      checks: [{ id: 'T002-K1', kind: 'test', value: 'src/total.test.mjs' }],
    });
    const issue = buildReviewFailedRecoveryIssue({
      createdAt: '2026-12-08T00:00:00Z',
      blocking: 1,
      acceptAsIs: true,
      details,
      fixRound: {
        spent: 3,
        work: {
          fixTasks: [{ ...fixTask, findingIds: ['F4'] }],
          rejected: [],
          ask: null,
        },
      },
    });
    const writeRecord = vi.fn();
    let thrown: unknown;
    try {
      emitRecoveryAndFailIfPending({
        projectDir,
        plain,
        reviewNone: false,
        sessionId: 'fourth-round',
        state: {
          ...createInitialState('Add total'),
          phase: 'final-review',
          pendingRecovery: issue,
        },
        ...(plain ? {} : { writeRecord }),
      });
    } catch (error) {
      thrown = error;
    }

    const published = publishTerminalDiagnostic(errorText(thrown), { preserveLineBreaks: true });
    const stderr = toErrorMessage(thrown, { preserveLineBreaks: true });

    expect(isPublication(published)).toBe(true);
    expect(String(published)).toBe(stderr);
    expect(stderr.length).toBeLessThanOrEqual(DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS);
    expect(stderr).toContain('Needs you (review-failed): 3 fix rounds used. Start another?');
    expect(stderr).toContain('Patch: 1 file, +1 −1');
    expect(stderr).toContain('Bearer ***REDACTED***');
    expect(stderr).not.toContain(secret);
    expect(stderr).toContain('…\nContinue with: ');

    const expectedChoices = [
      ['Continue with', 'fix-once'],
      ['One more fix round', 'fix-once'],
      ['Keep fixing until review passes', 'keep-fixing'],
      ['Accept as is', 'accept-as-is'],
      ['End run', 'end-run'],
    ] as const;
    for (const [label, action] of expectedChoices) {
      expect(parseShellCommand(printedCommand(stderr, label))).toEqual([
        'splitbrief',
        'continue',
        'fourth-round',
        '--project',
        projectDir,
        '--action',
        action,
        mode,
      ]);
    }

    // Fatal debug logging keeps every command's --project operand unmasked.
    const fatalJson = jsonPublication(publicationRecord({ message: published }));
    if (fatalJson === undefined) throw new Error('Expected typed fatal log publication');
    expect(JSON.parse(publishText(fatalJson, (text) => text).text).message).toBe(stderr);

    // Ordinary text still cuts at 4,000 characters and loses every command line.
    const plainText = thrown instanceof Error ? thrown.message : '';
    const ordinary = sanitizeTerminalDiagnosticText(plainText, { preserveLineBreaks: true });
    expect(ordinary).toHaveLength(DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS);
    expect(ordinary.endsWith('…')).toBe(true);
    expect(ordinary).not.toContain('Continue with:');

    if (!plain) {
      expect(writeRecord).toHaveBeenCalledOnce();
      const rawRecord = writeRecord.mock.calls[0]?.[0];
      const parsed = HeadlessJsonRecordSchema.parse(boundHeadlessJsonRecord(rawRecord));
      if (parsed.type !== 'recovery_required') throw new Error('Expected recovery_required record');
      expect(parsed.recommendedAction).toBe('fix-once');
      expect(parsed.availableActions).toEqual([
        'fix-once',
        'keep-fixing',
        'accept-as-is',
        'end-run',
      ]);
      expect(parseShellCommand(parsed.resumeCommand)).toEqual([
        'splitbrief',
        'continue',
        'fourth-round',
        '--project',
        projectDir,
        '--action',
        'fix-once',
        '--json',
      ]);
    }
  },
);
