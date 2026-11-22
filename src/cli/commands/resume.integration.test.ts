import { mkdirSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockStdoutWrite } from '#testing/helpers/stdout-write.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeWorkflowState, RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { preparedHeadlessExecution } from '#testing/helpers/headless-project.js';
import { makeImplementer, makePlanner } from '#testing/helpers/orchestrator-factories.js';
import { planFromTasks, typedCallAnswering } from '#testing/helpers/typed-planner.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { writeActive } from '#testing/helpers/active-pointer.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { sessionsRoot } from '../../core/paths.js';
import type { ClarificationQuestion } from '../../core/schemas/question.js';
import { checkSessionLiveness } from '../../core/sessions/lock/file.js';
import { loadState } from '../../core/state/persistence.js';
import { questionsText } from '../../core/state/planning-conversation.js';
import { createInitialState } from '../../core/state/machine.js';
import { createEventBus } from '../../engine/events/bus.js';
import { buildSkillsContext, skillsForSeat } from '../../engine/orchestrator/run/skills-context.js';
import { runHeadless } from '../headless/run.js';
import { setupWorkflow } from '../setup.js';
import { bootstrapObserverStores } from '../bootstrap/init.js';
import { routerStore } from '../../stores/navigation/router.js';
import { skillsStore } from '../../stores/project/skills.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { resumeSavedSession, type ResumeTailDeps } from './continue/resume.js';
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

it('resume restores older saved skills and a repeated continue override applies once', async () => {
  const home = useTrustHome('resume-skills-home');
  const projectDir = realpathSync(createTempDir('resume-skills'));
  try {
    createTestGitRepo(projectDir);
    const ref = { projectDir, sessionId: 'saved-skills' };
    const config = makeConfig();
    writeConfig(projectDir, config);
    const skills = join(projectDir, '.splitbrief', 'skills');
    mkdirSync(skills, { recursive: true });
    writeFileSync(
      join(skills, 'start-skill.md'),
      `---\nname: Start skill\n---\nSTART BODY\n${'s'.repeat(9_500)}`,
    );
    writeFileSync(
      join(skills, 'override-skill.md'),
      `---\nname: Override skill\n---\nOVERRIDE BODY\n${'o'.repeat(9_500)}`,
    );
    const globalSkills = join(home.home, '.splitbrief', 'skills');
    mkdirSync(globalSkills, { recursive: true });
    writeFileSync(
      join(globalSkills, 'global.md'),
      `---\nname: Global skill\n---\nGLOBAL BODY\n${'g'.repeat(5_000)}`,
    );
    const saved = ['global', 'global', 'start-skill'];
    const override = ['override-skill', 'global', 'override-skill'];
    saveState(ref, {
      ...createInitialState('uses its saved skills'),
      phase: 'planning',
      selectedSkills: saved,
    });

    const entries: {
      ids: string[] | undefined;
      bodies: string[] | null;
      budgetWarnings: string[];
    }[] = [];
    const deps: ResumeTailDeps = {
      prepareExecution: async (input) => ({
        kind: 'prepared',
        execution: makePreparedExecution({
          ...ref,
          config,
          feature: input.feature,
          resumeState: input.resumeState,
        }),
      }),
      runHeadless: async ({ prepared, selectedSkills }) => {
        const bus = createEventBus();
        const budgetWarnings: string[] = [];
        bus.subscribe((event) => {
          if (event.type === 'warning' && event.code === 'skills_truncated')
            budgetWarnings.push(event.message);
        });
        const context = await buildSkillsContext({
          projectDir,
          bus,
          phase: 'planning',
          selected: selectedSkills,
          persisted: prepared.runtime.resumeState?.selectedSkills,
        });
        entries.push({
          ids: context.skillIds,
          bodies:
            skillsForSeat(context, prepared.config.planner, projectDir)?.match(
              /(?:GLOBAL|START|OVERRIDE) BODY/g,
            ) ?? null,
          budgetWarnings,
        });
      },
      initStores: async () => {},
      renderApp: async () => {},
      setupWorkflow,
    };
    for (const selection of [undefined, override, undefined]) {
      const state = loadState(ref);
      if (state === null) throw new Error('Missing saved run');
      await resumeSavedSession({
        ...ref,
        state,
        opts: { plain: true, ...(selection !== undefined && { skills: selection }) },
        deps,
      });
    }
    const restored = {
      ids: ['global', 'start-skill'],
      bodies: ['GLOBAL BODY', 'START BODY'],
      budgetWarnings: [],
    };
    expect.soft(entries).toEqual([
      restored,
      {
        ids: ['override-skill', 'global'],
        bodies: ['OVERRIDE BODY', 'GLOBAL BODY'],
        budgetWarnings: [],
      },
      restored,
    ]);
    expect.soft(loadState(ref)?.selectedSkills).toEqual(saved);

    const state = loadState(ref);
    if (state === null) throw new Error('Missing saved run');
    await resumeSavedSession({
      ...ref,
      state,
      opts: { skills: override },
      deps: {
        ...deps,
        initStores: async (dir, opts = {}) => bootstrapObserverStores(dir, opts),
        renderApp: async () => {
          expect(routerStore.get()).toMatchObject({
            screen: 'workflow',
            execution: {
              selectedSkills: [
                expect.objectContaining({ id: 'override-skill' }),
                expect.objectContaining({ id: 'global' }),
              ],
            },
          });
          expect([...skillsStore.get().selected]).toEqual(restored.ids);
        },
      },
    });
  } finally {
    resetAllStores();
    home.restore();
    cleanupTempDir(projectDir);
  }
});

describe('splitbrief resume', () => {
  it.each(['--json', '--plain'])(
    'resume %s frames the resolved saved session once and answers its PLAN round',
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
      const stdout = mockStdoutWrite();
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

      if (mode === '--json') {
        const records = stdout.mock.calls.map(([line]) => JSON.parse(String(line)));
        expect(records[0]).toEqual({ type: 'session', sessionId: ref.sessionId });
        expect(records.filter((record) => record.type === 'result')).toHaveLength(1);
        expect(records.at(-1)).toMatchObject({
          type: 'result',
          sessionId: ref.sessionId,
          exitCode: 0,
          outcome: 'success',
          status: { kind: 'closed', as: 'complete' },
        });
      }
      expect(prompts).toHaveLength(1);
      expect(prompts[0]).toContain(`User:\n${answer}`);
      expect(loadState(ref)).toMatchObject({
        phase: 'complete',
        userAnswers: [{ reply: text, answer }],
      });
      expect(readdirSync(sessionsRoot(tmp))).toEqual([ref.sessionId]);
    },
  );

  it('preserves a saved run and skips resumption if the session opener fails', async () => {
    tmp = realpathSync(createTempDir('resume-opening-write'));
    const ref = { projectDir: tmp, sessionId: 'saved-opening-write' };
    saveState(ref, makeWorkflowState());
    writeActive(ref);
    const before = loadState(ref);
    const failure = Object.assign(new Error('write EIO'), { code: 'EIO' });
    const callback = Promise.withResolvers<(() => void) | undefined>();
    const chunks: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk, encodingOrCallback, done) => {
      chunks.push(String(chunk));
      const complete = typeof encodingOrCallback === 'function' ? encodingOrCallback : done;
      callback.resolve(
        complete === undefined
          ? undefined
          : () => {
              complete(failure);
              process.stdout.emit('error', failure);
            },
      );
      return false;
    });
    const reenter = vi.fn(async () => {});
    const program = new Command().exitOverride();
    registerResumeCommand(program, { checkSessionLiveness, resumeSavedSession: reenter });

    const finished = program
      .parseAsync(['resume', ref.sessionId, '--project', tmp, '--json'], { from: 'user' })
      .then(
        () => undefined,
        (cause: unknown) => cause,
      );
    (await callback.promise)?.();
    await expect(finished).resolves.toBe(failure);
    expect(reenter).not.toHaveBeenCalled();
    expect(readdirSync(sessionsRoot(tmp))).toEqual([ref.sessionId]);
    expect(loadState(ref)).toEqual(before);
    expect(chunks.map((line) => JSON.parse(line))).toEqual([
      { type: 'session', sessionId: ref.sessionId },
    ]);
  });

  it.each([undefined, '1'])(
    'resume selection %s frames the resolved saved session once before a halt',
    async (selection) => {
      tmp = realpathSync(createTempDir('resume-framed-halt'));
      createTestGitRepo(tmp);
      const ref = { projectDir: tmp, sessionId: '2026-11-20-resume-target' };
      saveState(
        ref,
        makeWorkflowState({
          phase: 'implementing',
          pendingRecovery: makeRecoveryIssue(),
        }),
      );
      writeActive(ref);
      writeConfig(tmp, makeConfig());
      const stdout = mockStdoutWrite();
      const reenter = vi.fn();
      const program = new Command();
      program.exitOverride();
      registerResumeCommand(program, { checkSessionLiveness, resumeSavedSession: reenter });

      await expect(
        program.parseAsync(
          ['resume', ...(selection === undefined ? [] : [selection]), '--project', tmp, '--json'],
          { from: 'user' },
        ),
      ).rejects.toMatchObject({ exitCode: 1 });

      const records = stdout.mock.calls.map(([line]) => JSON.parse(String(line)));
      expect(records).toEqual([
        { type: 'session', sessionId: ref.sessionId },
        expect.objectContaining({ type: 'recovery_required', sessionId: ref.sessionId }),
        expect.objectContaining({
          type: 'result',
          sessionId: ref.sessionId,
          outcome: 'error',
          exitCode: 1,
          status: { kind: 'open' },
        }),
      ]);
      expect(reenter).not.toHaveBeenCalled();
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
