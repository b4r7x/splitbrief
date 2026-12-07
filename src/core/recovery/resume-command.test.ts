import { execFileSync } from 'node:child_process';
import { parseShellCommand } from '../../utils/parse-shell-command.js';
import { installDiagnosticSink, warnStderr } from '../../lib/warn.js';
import { publication, publishText } from '../../utils/display-text/publication.js';
import { sanitizeTerminalDiagnosticText } from '../../utils/display-text/diagnostic.js';
import { describe, expect, it } from 'vitest';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import {
  continueRunCommand,
  continuesHeadless,
  formatResumeCommand,
  unconfirmedWorkspaceWritesMessage,
} from './resume-command.js';

const ref = { sessionId: 's1', projectDir: '/project' };
const skipIssue = makeRecoveryIssue({ recommendedAction: 'skip-current-task' });

describe('published continue commands', () => {
  it.each(['/work/password=fixtures', '/work/sk-learn-classification-examples'])(
    'keeps the public project %s usable after quit',
    (projectDir) => {
      const prefix = 'Continue this run with: ';
      let printed = '';
      const release = installDiagnosticSink((line) => {
        printed = line;
      });
      try {
        warnStderr(publication(prefix, continueRunCommand({ ...ref, projectDir })), 'at-exit');
      } finally {
        release();
      }
      expect(printed.startsWith(prefix)).toBe(true);
      const output = execFileSync(
        '/bin/sh',
        ['-c', 'splitbrief() { printf "%s\\0" "$@"; }\n' + printed.slice(prefix.length)],
        { encoding: 'utf8' },
      );
      expect(output.split('\0').slice(0, -1)).toEqual([
        'continue',
        ref.sessionId,
        '--project',
        projectDir,
      ]);
    },
  );
});

describe('formatResumeCommand', () => {
  it.each(['/work/Bearer Foundation', '/work/Bearer', "/work/partner's/password=fixtures2026"])(
    'preserves the public project %s beside a redacted bearer credential',
    (projectDir) => {
      const command = formatResumeCommand({ ...ref, projectDir }, skipIssue, '--plain');
      const [diagnostic, printed] = sanitizeTerminalDiagnosticText(
        publication('Provider returned Bearer mF_9.B5f-4.1JqM\n', command),
        { preserveLineBreaks: true },
      ).split('\n');
      expect(diagnostic).toBe('Provider returned Bearer ***REDACTED***');
      expect(parseShellCommand(printed ?? '')).toEqual([
        'splitbrief',
        'continue',
        ref.sessionId,
        '--project',
        projectDir,
        '--action',
        'skip',
        '--plain',
      ]);
    },
  );

  it('names the skip action the CLI accepts', () => {
    expect(String(formatResumeCommand(ref, skipIssue))).toBe(
      'splitbrief continue s1 --project /project --action skip --json',
    );
  });

  it('names the retry action', () => {
    expect(
      String(
        formatResumeCommand(ref, makeRecoveryIssue({ recommendedAction: 'retry-same-worker' })),
      ),
    ).toBe('splitbrief continue s1 --project /project --action retry --json');
  });

  it('opens the terminal for a retry that needs protected write approval', () => {
    const issue = makeRecoveryIssue({
      reason: 'approval-denied',
      facts: { denialReason: 'APPROVAL_REQUIRED' },
    });

    expect(String(formatResumeCommand(ref, issue))).toBe(
      'splitbrief continue s1 --project /project',
    );
    expect(continuesHeadless(issue)).toBe(false);
  });

  it('names the end-run action', () => {
    expect(
      String(formatResumeCommand(ref, makeRecoveryIssue({ recommendedAction: 'end-run' }))),
    ).toBe('splitbrief continue s1 --project /project --action end-run --json');
  });

  it('carries the first swap candidate for a seat switch', () => {
    const issue = makeRecoveryIssue({
      reason: 'runner-usage-limit',
      availableActions: ['retry-same-worker', 'switch-seat', 'skip-current-task', 'end-run'],
      recommendedAction: 'switch-seat',
      switchSeat: { seat: 'build', candidates: [{ tool: 'codex' }, { tool: 'cursor' }] },
    });
    expect(String(formatResumeCommand(ref, issue))).toBe(
      'splitbrief continue s1 --project /project --action switch-seat:codex --json',
    );
  });

  it('spells the candidate model and effort the parser reads back', () => {
    const issue = makeRecoveryIssue({
      reason: 'runner-usage-limit',
      availableActions: ['switch-seat', 'end-run'],
      recommendedAction: 'switch-seat',
      switchSeat: {
        seat: 'build',
        candidates: [{ tool: 'opencode', model: 'opencode-go/kimi-k3', effort: 'high' }],
      },
    });
    expect(String(formatResumeCommand(ref, issue))).toBe(
      'splitbrief continue s1 --project /project --action switch-seat:opencode:opencode-go/kimi-k3@high --json',
    );
  });

  it('spells a variant candidate with its variant word', () => {
    const issue = makeRecoveryIssue({
      reason: 'runner-usage-limit',
      availableActions: ['switch-seat', 'end-run'],
      recommendedAction: 'switch-seat',
      switchSeat: {
        seat: 'build',
        candidates: [{ tool: 'opencode', model: 'opencode-go/kimi-k3', variant: 'high' }],
      },
    });
    expect(String(formatResumeCommand(ref, issue))).toBe(
      'splitbrief continue s1 --project /project --action switch-seat:opencode:opencode-go/kimi-k3@high --json',
    );
  });

  it.each([
    ['skip-current-task', 'skip'],
    ['end-run', 'end-run'],
  ] as const)(
    'names the %s step of a cannot halt, which runs headless',
    (recommendedAction, flag) => {
      const issue = makeRecoveryIssue({
        reason: 'retry-exhausted',
        facts: { cannot: 'The SDK has no payment API.', cannotBy: 'planner' },
        availableActions: ['retry-same-worker', 'skip-current-task', 'end-run'],
        recommendedAction,
      });

      expect(String(formatResumeCommand(ref, issue))).toBe(
        `splitbrief continue s1 --project /project --action ${flag} --json`,
      );
      expect(continuesHeadless(issue)).toBe(true);
    },
  );

  it.each(['continue', 'revise', 'restore-backup'] as const)(
    'opens the terminal for %s',
    (action) => {
      const issue = makeRecoveryIssue({ recommendedAction: action });
      expect(String(formatResumeCommand(ref, issue))).toBe(
        'splitbrief continue s1 --project /project',
      );
    },
  );
});

describe('continuesHeadless', () => {
  it('runs headless only a line that names its action', () => {
    expect(continuesHeadless(skipIssue)).toBe(true);
    expect(
      continuesHeadless(
        makeRecoveryIssue({
          reason: 'no-progress',
          availableActions: ['continue', 'end-run'],
          recommendedAction: 'continue',
        }),
      ),
    ).toBe(false);
  });

  it('sends a halt on an unanswered question to the recovery panel, which takes the answer', () => {
    const question = makeRecoveryIssue({
      reason: 'retry-exhausted',
      availableActions: ['retry-same-worker', 'skip-current-task', 'end-run'],
      recommendedAction: 'retry-same-worker',
      facts: { question: 'Which locale table does greet.ts read?' },
    });
    expect(continuesHeadless(question)).toBe(false);
    expect(String(formatResumeCommand(ref, question))).toBe(
      'splitbrief continue s1 --project /project',
    );
  });
});

describe('unconfirmedWorkspaceWritesMessage', () => {
  function message(projectDir: string, sessionId: string, dir: string) {
    return unconfirmedWorkspaceWritesMessage(
      { projectDir, sessionId },
      { kind: 'unconfirmed-workspace-writes', dir, files: ['requirements.txt'] },
    );
  }

  it('keeps the project folder whole and masks the session folder under it', () => {
    const projectDir = '/work/Reports · Europe';
    const sessionId = 'sk-learn-classification-examples';
    const staged = message(
      projectDir,
      sessionId,
      `${projectDir}/.splitbrief/sessions/${sessionId}/stage-${'e'.repeat(32)}/workspace`,
    );
    expect(staged.parts).toContainEqual({ command: projectDir });
    const text = publishText(staged, (value) => value).text;
    expect(text).toContain(`in ${projectDir}/.splitbrief/sessions/sk-`);
    expect(text).not.toContain(sessionId);
    expect(text).toContain('Open splitbrief continue run:');
    expect(text).not.toContain('\n');
  });

  it('keeps a checkout project folder whole', () => {
    const checkout = message('/work/Reports · Europe', 's1', '/work/Reports · Europe');
    expect(checkout.parts).toContainEqual({ command: '/work/Reports · Europe' });
    expect(publishText(checkout, (value) => value).text).toContain(
      'in /work/Reports · Europe: requirements.txt. Open ',
    );
  });

  it.each([
    '/work/Bearer Foundation',
    '/work/Bearer Foundation/.splitbrief/sessions/s1/stage-ff/workspace',
  ])('masks a project folder that masking changes, as the journal stores it, in %s', (dir) => {
    const text = publishText(message('/work/Bearer Foundation', 's1', dir), (value) => value).text;
    expect(text.slice(0, text.indexOf('Open '))).toContain('in /work/Bearer ***REDACTED***');
    expect(text).toContain("--project '/work/Bearer Foundation' in a terminal");
  });

  it('keeps a project folder as prose when the stored mask runs into its session folder', () => {
    const projectDir = '/work/token:';
    const dir = `${projectDir}/.splitbrief/sessions/s1/stage-ff/workspace`;
    const staged = message(projectDir, 's1', dir);
    expect(staged.parts).not.toContainEqual({ command: projectDir });
    expect(publishText(staged, (value) => value).text).toBe(
      publishText(
        publication(
          `SPLITBRIEF could not tell who wrote these protected files in ${dir}: requirements.txt. Open `,
          continueRunCommand({ projectDir, sessionId: 's1' }),
          ' in a terminal to decide. End run keeps their contents and leaves them out of run.patch.',
        ),
        (value) => value,
      ).text,
    );
  });

  it('keeps a folder beside the project as masked prose', () => {
    const text = publishText(
      message('/work/Bearer', 's1', '/work/Bearer Foundation/workspace'),
      (value) => value,
    ).text;
    expect(text).not.toContain('Bearer Foundation');
    expect(text).toContain('--project /work/Bearer in a terminal');
  });
});
