import { mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeWorkflowState, RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { preparedHeadlessExecution } from '#testing/helpers/headless-project.js';
import { makeImplementer, makePlanner } from '#testing/helpers/orchestrator-factories.js';
import { planFromTasks, typedCallAnswering } from '#testing/helpers/typed-planner.js';
import { writeConfig } from '../../core/config/load/io.js';
import { sessionsRoot } from '../../core/paths.js';
import type { ClarificationQuestion } from '../../core/schemas/question.js';
import { writeActive } from '../../core/sessions/active-pointer.js';
import { checkSessionLiveness } from '../../core/sessions/lock/file.js';
import { loadState, saveState } from '../../core/state/persistence.js';
import { questionsText } from '../../core/state/planning-conversation.js';
import { runHeadless } from '../headless/run.js';
import { setupWorkflow } from '../setup.js';
import { resumeSavedSession } from './continue/resume.js';
import { registerResumeCommand } from './resume.js';

let tmp = '';

// A resume without --json or --plain mounts the TUI, which needs a terminal.
beforeEach(() => {
  process.stdin.isTTY = true;
});

afterEach(() => {
  delete (process.stdin as { isTTY?: boolean }).isTTY;
  vi.restoreAllMocks();
  if (tmp) cleanupTempDir(tmp);
  tmp = '';
});

describe('splitbrief resume', () => {
  it.each(['--json', '--plain'])(
    'resume %s answers an existing saved PLAN round once',
    async (mode) => {
      tmp = realpathSync(createTempDir('resume-saved-plan-round'));
      createTestGitRepo(tmp);
      const ref = { projectDir: tmp, sessionId: 'resume-saved-plan' };
      const question: ClarificationQuestion = {
        id: 'module',
        type: 'choice',
        text: 'Which module?',
        options: ['src/other.ts', 'src/hello.ts'],
        default: 'src/hello.ts',
      };
      const text = questionsText([question]);
      const answer = '1. Which module?\nsrc/hello.ts';
      saveState(
        ref,
        makeWorkflowState({
          phase: 'planning',
          pendingPlannerConversation: {
            call: 'plan',
            text,
            questions: [question],
            answers: [],
            answered: false,
          },
        }),
      );
      writeActive(ref);
      writeConfig(
        tmp,
        makeConfig({
          reviewer: 'none',
          workflow: { approve: 'none', isolation: 'none' },
          validation: { testCommand: 'true', endChecks: false },
        }),
      );
      const prompts: string[] = [];
      const planner = makePlanner({
        typedCall: typedCallAnswering((prompt) => {
          prompts.push(prompt);
          return planFromTasks([makeTask()]);
        }),
      });
      vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const program = new Command();
      program.exitOverride();
      registerResumeCommand(program, {
        checkSessionLiveness,
        resumeSavedSession: (args) =>
          resumeSavedSession({
            ...args,
            deps: {
              initStores: async () => {},
              renderApp: async () => {},
              setupWorkflow,
              prepareExecution: async (input) => {
                if (!('existingSession' in input)) throw new Error('expected resume preparation');
                return {
                  kind: 'prepared',
                  execution: preparedHeadlessExecution({
                    ...input.existingSession,
                    feature: input.feature,
                    resumeState: input.resumeState,
                  }),
                };
              },
              runHeadless: (options) =>
                runHeadless({
                  ...options,
                  _planner: planner,
                  _implementer: makeImplementer(),
                }),
            },
          }),
      });

      await program.parseAsync(['resume', ref.sessionId, '--project', tmp, mode], { from: 'user' });

      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(`User:\n${answer}`);
      expect(loadState(ref)).toMatchObject({
        phase: 'complete',
        userAnswers: [{ reply: text, answer }],
      });
      expect(readdirSync(sessionsRoot(tmp))).toEqual([ref.sessionId]);
    },
  );

  it('writes a --project warning for a folder inside the repository to stderr once', async () => {
    tmp = realpathSync(createTempDir('resume-project-subdir'));
    createTestGitRepo(tmp);
    const subdir = join(tmp, 'pkg');
    mkdirSync(subdir);
    const ref = { projectDir: tmp, sessionId: '2026-04-18-project-subdir' };
    saveState(
      ref,
      makeWorkflowState({ ...RUN_CREW, phase: 'implementing', tasks: [makeTask({ id: 'T001' })] }),
    );
    writeActive(ref);
    const writes: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    const warning = `--project ${subdir} is inside git repository ${tmp}; using repository root.`;

    const program = new Command();
    program.exitOverride();
    registerResumeCommand(program, {
      checkSessionLiveness,
      resumeSavedSession: async () => {},
    });
    await program.parseAsync(['resume', '--project', subdir], { from: 'user' });

    expect(writes).toEqual([`${warning}\n`]);
  });

  it('hands the ignored-flag notice once to the preparation of a headless resume whose config holds a CLI implementer', async () => {
    tmp = realpathSync(createTempDir('resume-ignored-flag'));
    createTestGitRepo(tmp);
    const ref = { projectDir: tmp, sessionId: '2026-04-18-ignored-flag' };
    saveState(
      ref,
      makeWorkflowState({ ...RUN_CREW, phase: 'implementing', tasks: [makeTask({ id: 'T001' })] }),
    );
    writeActive(ref);
    writeConfig(
      tmp,
      makeConfig({
        planner: { kind: 'cli', tool: 'claude-code' },
        implementer: { kind: 'cli', tool: 'claude-code' },
      }),
    );
    const writes: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    const ignored =
      "--implementer-api-base is ignored: the implementer 'cli' runner does not use it.";

    const configWarnings: unknown[] = [];
    const program = new Command();
    program.exitOverride();
    registerResumeCommand(program, {
      checkSessionLiveness,
      resumeSavedSession: (args) =>
        resumeSavedSession({
          ...args,
          deps: {
            initStores: async () => {},
            renderApp: async () => {},
            runHeadless: async () => {},
            setupWorkflow: async () => ({
              projectDir: tmp,
              useFullscreen: false,
              useMouse: false,
              useHover: false,
            }),
            prepareExecution: async (input) => {
              if (!('existingSession' in input)) throw new Error('expected resume preparation');
              configWarnings.push(input.configWarnings);
              return {
                kind: 'prepared',
                execution: makePreparedExecution({
                  projectDir: tmp,
                  sessionId: ref.sessionId,
                  feature: input.feature,
                  config: input.effectiveConfig,
                  resumeState: input.resumeState,
                }),
              };
            },
          },
        }),
    });
    await program.parseAsync(
      [
        'resume',
        '--project',
        tmp,
        '--plain',
        '--implementer-api-base',
        'http://127.0.0.1:9/v1',
        '--implementer-model',
        'm',
      ],
      { from: 'user' },
    );

    const ignoredLines = writes
      .join('')
      .split('\n')
      .filter((line) => line.includes('is ignored'));
    expect(ignoredLines).toEqual([]);
    expect(configWarnings).toEqual([
      [{ kind: 'ignored-flag', notice: ignored, fix: 'Remove the flag from the command.' }],
    ]);
  });
});
