import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeNoValidationConfig } from '#testing/helpers/factories/config.js';
import {
  makeBusRecorder,
  makeImplementer,
  makePlanner,
  makeWctx,
} from '#testing/helpers/orchestrator-factories.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { setupGitSessionProject } from '#testing/helpers/git-session.js';
import { consultCallAnswering, guidanceConsult } from '#testing/helpers/typed-planner.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { processError } from '../../../lib/process/errors.js';
import * as commandRunner from '../../../lib/process/spawn/run-command.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { loadState } from '../../../core/state/persistence.js';
import { createImplementerBase } from '../../implementers/pipeline/run.js';
import { createChangeDetector } from '../../change-detection.js';
import { enqueueUserMessage } from '../queue/enqueue.js';
import type { ImplementerOptions } from '../../implementers/types.js';
import { sha256Hex } from '../../../utils/sha256.js';
import { statePath } from '../../../core/state/file.js';
import { WorkflowStateSchema } from '../../../core/schemas/workflow/state.js';
import { runTaskLoop } from './loop.js';

let dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs) cleanupTempDir(dir);
  dirs = [];
});

describe('a guided retry that carries a queued correction', { timeout: 90_000 }, () => {
  it('does not tell the implementer its attempt was discarded when the attempt files stay', async () => {
    const ref = setupGitSessionProject({
      prefix: 'loop-consult-correction',
      sessionId: 'sess-consult-correction',
    });
    dirs.push(ref.projectDir);
    let green = false;
    vi.spyOn(commandRunner, 'runCommand').mockImplementation(async () => {
      if (green) return { stdout: '', stderr: '', code: 0 };
      throw processError.exitCode({ command: 'tsc', code: 2, stderr: 'not finished', output: '' });
    });
    const { bus } = makeBusRecorder();
    const calls: { prompt: string; fileStayed: boolean }[] = [];
    const wctx = makeWctx({
      ...ref,
      bus,
      config: makeNoValidationConfig({ workflow: { isolation: 'none', review: 'task' } }),
      planner: makePlanner({
        typedCall: consultCallAnswering(() => {
          const current = loadState(ref);
          if (current === null) throw new Error('Missing state during the consult');
          enqueueUserMessage({
            ...ref,
            state: current,
            message: plainUserMessage('Keep the exported name.'),
            phase: current.phase,
            bus,
            reviewNone: false,
          });
          green = true;
          return guidanceConsult();
        }),
      }),
      implementer: createImplementerBase({
        extractsCode: false,
        detectChanges: createChangeDetector('Tool implementer (test)'),
        invoke: async ({ projectDir: runDir, prompt }) => {
          calls.push({ prompt, fileStayed: existsSync(join(runDir, 'src/a.ts')) });
          mkdirSync(join(runDir, 'src'), { recursive: true });
          writeFileSync(join(runDir, 'src/a.ts'), `export const a = ${calls.length};\n`);
          return makeRunnerCallResult({ status: 'completed', text: 'wrote src/a.ts' });
        },
      }),
    });
    const task = makeTask({
      id: 'T001',
      title: 'Add the alias',
      suggestedFiles: ['src/a.ts'],
      criteria: [],
      checks: [{ id: 'K1', kind: 'cmd', value: 'tsc --noEmit' }],
    });

    const result = await runTaskLoop({
      wctx,
      initialState: makeImplState([task]),
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
    });

    expect(result.status).toBe('complete');
    expect(calls).toHaveLength(2);
    const retry = calls[1];
    expect(retry?.fileStayed).toBe(true);
    expect(retry?.prompt).toContain('Keep the exported name.');
    expect(retry?.prompt).not.toContain('discarded');
  });

  it('does not tell a later guided retry of the brief that its attempt was discarded', async () => {
    const ref = setupGitSessionProject({
      prefix: 'loop-consult-correction-later',
      sessionId: 'sess-consult-correction-later',
    });
    dirs.push(ref.projectDir);
    const calls: { prompt: string; fileStayed: boolean }[] = [];
    vi.spyOn(commandRunner, 'runCommand').mockImplementation(async () => {
      if (calls.length >= 3) return { stdout: '', stderr: '', code: 0 };
      throw processError.exitCode({ command: 'tsc', code: 2, stderr: 'not finished', output: '' });
    });
    const { bus } = makeBusRecorder();
    let consults = 0;
    const wctx = makeWctx({
      ...ref,
      bus,
      config: makeNoValidationConfig({ workflow: { isolation: 'none', review: 'task' } }),
      planner: makePlanner({
        typedCall: consultCallAnswering(() => {
          consults += 1;
          const current = loadState(ref);
          if (current === null) throw new Error('Missing state during the consult');
          if (consults === 1) {
            enqueueUserMessage({
              ...ref,
              state: current,
              message: plainUserMessage('Keep the exported name.'),
              phase: current.phase,
              bus,
              reviewNone: false,
            });
          }
          return guidanceConsult();
        }),
      }),
      implementer: createImplementerBase({
        extractsCode: false,
        detectChanges: createChangeDetector('Tool implementer (test)'),
        invoke: async ({ projectDir: runDir, prompt }) => {
          calls.push({ prompt, fileStayed: existsSync(join(runDir, 'src/a.ts')) });
          mkdirSync(join(runDir, 'src'), { recursive: true });
          writeFileSync(join(runDir, 'src/a.ts'), `export const a = ${calls.length};\n`);
          return makeRunnerCallResult({ status: 'completed', text: 'wrote src/a.ts' });
        },
      }),
    });
    const task = makeTask({
      id: 'T001',
      title: 'Add the alias',
      suggestedFiles: ['src/a.ts'],
      criteria: [],
      checks: [{ id: 'K1', kind: 'cmd', value: 'tsc --noEmit' }],
    });

    const result = await runTaskLoop({
      wctx,
      initialState: makeImplState([task]),
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
    });

    expect(result.status).toBe('complete');
    expect(calls).toHaveLength(3);
    const later = calls[2];
    expect(later?.fileStayed).toBe(true);
    expect(later?.prompt).toContain('Keep the exported name.');
    expect(later?.prompt).not.toContain('discarded');
  });

  it('keeps the files of a failed call for a guided retry and does not tell it the attempt was discarded', async () => {
    const ref = setupGitSessionProject({
      prefix: 'loop-consult-correction-kept',
      sessionId: 'sess-consult-correction-kept',
    });
    dirs.push(ref.projectDir);
    vi.spyOn(commandRunner, 'runCommand').mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    const { bus } = makeBusRecorder();
    const calls: { prompt: string; fileStayed: boolean }[] = [];
    const wctx = makeWctx({
      ...ref,
      bus,
      config: makeNoValidationConfig({ workflow: { isolation: 'none', review: 'task' } }),
      planner: makePlanner({
        typedCall: consultCallAnswering(() => {
          const current = loadState(ref);
          if (current === null) throw new Error('Missing state during the consult');
          enqueueUserMessage({
            ...ref,
            state: current,
            message: plainUserMessage('Keep the exported name.'),
            phase: current.phase,
            bus,
            reviewNone: false,
          });
          return guidanceConsult();
        }),
      }),
      implementer: createImplementerBase({
        extractsCode: false,
        detectChanges: createChangeDetector('Tool implementer (test)'),
        invoke: async ({ projectDir: runDir, prompt }) => {
          calls.push({ prompt, fileStayed: existsSync(join(runDir, 'src/a.ts')) });
          mkdirSync(join(runDir, 'src'), { recursive: true });
          writeFileSync(join(runDir, 'src/a.ts'), `export const a = ${calls.length};\n`);
          if (calls.length > 1) {
            return makeRunnerCallResult({ status: 'completed', text: 'wrote src/a.ts' });
          }
          return makeRunnerCallResult({
            status: 'failed',
            text: 'stopped half way',
            error: { code: 'turn-failed', message: 'The tool stopped half way.' },
          });
        },
      }),
    });
    const task = makeTask({
      id: 'T001',
      title: 'Add the alias',
      suggestedFiles: ['src/a.ts'],
      criteria: [],
      checks: [{ id: 'K1', kind: 'cmd', value: 'tsc --noEmit' }],
    });

    const result = await runTaskLoop({
      wctx,
      initialState: makeImplState([task]),
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
    });

    expect(result.status).toBe('complete');
    expect(calls).toHaveLength(2);
    const retry = calls[1];
    expect(retry?.fileStayed).toBe(true);
    expect(retry?.prompt).toContain('Keep the exported name.');
    expect(retry?.prompt).not.toContain('discarded');
  });

  it('does not tell a guided retry its attempt was discarded when the failed call changed no declared file', async () => {
    const ref = setupGitSessionProject({
      prefix: 'loop-consult-correction-unchanged',
      sessionId: 'sess-consult-correction-unchanged',
    });
    dirs.push(ref.projectDir);
    vi.spyOn(commandRunner, 'runCommand').mockResolvedValue({ stdout: '', stderr: '', code: 0 });
    const { bus } = makeBusRecorder();
    const prompts: string[] = [];
    const wctx = makeWctx({
      ...ref,
      bus,
      config: makeNoValidationConfig({ workflow: { isolation: 'none', review: 'task' } }),
      planner: makePlanner({
        typedCall: consultCallAnswering(() => {
          const current = loadState(ref);
          if (current === null) throw new Error('Missing state during the consult');
          enqueueUserMessage({
            ...ref,
            state: current,
            message: plainUserMessage('Keep the exported name.'),
            phase: current.phase,
            bus,
            reviewNone: false,
          });
          return guidanceConsult();
        }),
      }),
      implementer: createImplementerBase({
        extractsCode: false,
        detectChanges: createChangeDetector('Tool implementer (test)'),
        invoke: async ({ projectDir: runDir, prompt }) => {
          prompts.push(prompt);
          if (prompts.length === 1) {
            return makeRunnerCallResult({
              status: 'failed',
              text: 'stopped before any edit',
              error: { code: 'turn-failed', message: 'The tool stopped before any edit.' },
            });
          }
          mkdirSync(join(runDir, 'src'), { recursive: true });
          writeFileSync(join(runDir, 'src/a.ts'), 'export const a = 1;\n');
          return makeRunnerCallResult({ status: 'completed', text: 'wrote src/a.ts' });
        },
      }),
    });
    const task = makeTask({
      id: 'T001',
      title: 'Add the alias',
      suggestedFiles: ['src/a.ts'],
      criteria: [],
      checks: [{ id: 'K1', kind: 'cmd', value: 'tsc --noEmit' }],
    });

    const result = await runTaskLoop({
      wctx,
      initialState: makeImplState([task]),
      setTrackedState: vi.fn(),
      setCurrentTask: vi.fn(),
    });

    expect(result.status).toBe('complete');
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('Keep the exported name.');
    expect(prompts[1]).not.toContain('discarded');
  });
});

describe('split child acceptance', { timeout: 60_000 }, () => {
  it.each(['guided retry', 'consult verify', 'first pass'] as const)(
    'a split child accepted after %s absorbs its booked paths',
    async (acceptance) => {
      const ref = setupGitSessionProject({
        prefix: 'split-baseline',
        sessionId: 'sess-split-baseline',
      });
      dirs.push(ref.projectDir);
      const parentFile = 'parent.ts';
      const childFile = 'child.ts';
      const siblingFile = 'sibling.ts';
      const userFile = 'notes.txt';
      const bookedText = acceptance === 'guided retry' ? 'improved child' : childFile;
      const check = { id: 'K1', kind: 'cmd', value: 'tsc --noEmit' } as const;
      const parent = makeTask({ suggestedFiles: [parentFile], criteria: ['C1'], checks: [check] });
      const { bus } = makeBusRecorder();
      let green = false;
      let consults = 0;
      const write = async ({ task, projectDir }: ImplementerOptions) => {
        writeFileSync(join(projectDir, task.suggestedFiles[0]), task.suggestedFiles[0]);
        if (task.suggestedFiles[0] === childFile && acceptance === 'first pass') green = true;
        return { success: true, output: 'written' };
      };
      vi.spyOn(commandRunner, 'runCommand').mockImplementation(async () => {
        if (green) return { stdout: '', stderr: '', code: 0 };
        throw processError.exitCode({
          command: 'tsc',
          code: 2,
          stderr: 'check failed',
          output: '',
        });
      });
      const planner = makePlanner({
        typedCall: consultCallAnswering(() => {
          if (++consults === 1) {
            writeFileSync(join(ref.projectDir, userFile), 'unrelated user edit');
            return {
              answer: {
                diagnosis: 'Separate the two jobs.',
                action: 'split-task',
                tasks: [
                  makeTaskSpec({
                    id: 'T100',
                    criteria: ['C1'],
                    checks: [check],
                    suggestedFiles: [childFile],
                  }),
                  makeTaskSpec({
                    id: 'T101',
                    criteria: ['C1'],
                    checks: [],
                    suggestedFiles: [siblingFile],
                    dependsOn: ['T100'],
                  }),
                ],
              },
            };
          }
          if (consults > 2) throw new Error('Unexpected extra consult');
          green = true;
          return acceptance === 'consult verify'
            ? {
                answer: {
                  diagnosis: 'The check needs another run.',
                  action: 'verify',
                  checkIds: ['K1'],
                  reason: 'Run it again.',
                },
              }
            : guidanceConsult();
        }),
      });
      const result = await runTaskLoop({
        wctx: makeWctx({
          ...ref,
          bus,
          planner,
          config: makeNoValidationConfig({ workflow: { isolation: 'none', review: 'task' } }),
          implementer: makeImplementer({
            implement: vi.fn(write),
            retry: vi.fn(async ({ projectDir }) => {
              writeFileSync(join(projectDir, childFile), bookedText);
              return { success: true, output: 'changed child' };
            }),
          }),
          sinks: {
            setQueueHandler: () => {},
            setAbortHandler: () => {},
            consumeBoundaryPause: () => 'pause',
          },
        }),
        initialState: makeImplState([parent]),
        setTrackedState: vi.fn(),
        setCurrentTask: vi.fn(),
      });

      const saved = WorkflowStateSchema.parse(JSON.parse(readFileSync(statePath(ref), 'utf8')));
      expect(result.status).toBe('paused');
      expect(saved.tasks.map(({ suggestedFiles, status }) => [suggestedFiles, status])).toEqual([
        [[childFile], 'done'],
        [[siblingFile], 'pending'],
      ]);
      expect(saved.changedFilesBaseline?.fingerprints).toMatchObject({
        [childFile]: sha256Hex(bookedText),
      });
      expect(saved.changedFilesBaseline?.fingerprints).not.toHaveProperty([parentFile]);
      expect(saved.changedFilesBaseline?.fingerprints).not.toHaveProperty([siblingFile]);
      expect(saved.changedFilesBaseline?.fingerprints).not.toHaveProperty([userFile]);
    },
  );
});
