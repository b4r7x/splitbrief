import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { createInitialState } from '../../../core/state/machine.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import type { PrepareExecutionInput } from '../../../engine/runners/prepare-execution/prepare.js';
import { assertResumableState } from '../../sessions/resolve.js';
import { resumeSavedSession } from './resume.js';

// A resume without --json or --plain mounts the TUI, which needs a terminal.
beforeEach(() => {
  process.stdin.isTTY = true;
});

afterEach(() => {
  delete (process.stdin as { isTTY?: boolean }).isTTY;
});

function resumableState(overrides: Partial<WorkflowState> = {}): WorkflowState {
  return {
    ...createInitialState('migration feature'),
    phase: 'planning',
    ...overrides,
  };
}

const ref = { projectDir: '/unused', sessionId: 'session-1' };

describe('resume migration boundary', () => {
  it('accepts any open v4 run and refuses a closed one', () => {
    const state = resumableState();

    expect(() => assertResumableState(state, ref, '--plain')).not.toThrow();
    expect(() => assertResumableState({ ...state, phase: 'idle' }, ref, '--plain')).not.toThrow();
    expect(() =>
      assertResumableState({ ...state, phase: 'complete', reviewStatus: 'passed' }, ref, '--plain'),
    ).toThrow(/Run session-1 is closed \(complete\); nothing to resume\./);
    expect(() =>
      assertResumableState(
        { ...state, closed: { at: '2026-09-01T00:00:00.000Z', as: 'ended' } },
        ref,
        '--plain',
      ),
    ).toThrow(/Run session-1 is closed \(ended\); nothing to resume\./);
  });

  it('refuses a plain resume of a ready run and names Apply and Discard', async () => {
    const ready = resumableState({
      phase: 'complete',
      reviewStatus: 'passed',
      workspace: { kind: 'worktree', path: '/tmp/wt', base: { snapshotId: 'b', head: null } },
    });

    await expect(
      resumeSavedSession({
        projectDir: '/unused',
        sessionId: 'session-1',
        state: ready,
        opts: { plain: true },
      }),
    ).rejects.toThrow(
      'Run session-1 is ready to apply.\nApply with: splitbrief continue session-1 --project /unused --action apply --plain\nDiscard with: splitbrief continue session-1 --project /unused --action discard --plain',
    );
  });

  it('carries recovery identity fields into preparation instead of deriving them from artifacts', async () => {
    const recovery = {
      epochId: 'epoch-1',
      origin: { mode: 'standard', entry: 'initial' },
      continuation: { version: 1, kind: 'approval', mode: 'standard', entry: 'initial' },
      operationId: 'operation-1',
    };
    const state = resumableState({
      phase: 'reviewing-briefs',
      external: { recovery },
    });

    expect(() => assertResumableState(state, ref, '--plain')).not.toThrow();

    const prepareExecution = vi.fn(
      async (_input: PrepareExecutionInput) => ({ kind: 'aborted' }) as const,
    );

    await withTempDir('resume-migration-recovery', async (projectDir) => {
      await expect(
        resumeSavedSession({
          projectDir,
          sessionId: 'session-1',
          state,
          opts: {},
          deps: {
            prepareExecution,
            initStores: async () => {},
            renderApp: async () => {},
            runHeadless: async () => {},
            setupWorkflow: async () => ({
              projectDir,
              useFullscreen: false,
              useMouse: false,
              useHover: false,
            }),
          },
        }),
      ).rejects.toThrow(/cancelled/);
    });

    expect(prepareExecution.mock.calls[0]?.[0]).toMatchObject({
      resumeState: { external: { recovery } },
    });
  });
});

it('names apply-as-is for a headless resume of an accepted run', async () => {
  const state = resumableState({
    phase: 'complete',
    reviewStatus: 'failed',
    acceptedAsIs: { at: '2026-09-01T00:00:00.000Z', findings: ['F1'] },
    workspace: { kind: 'worktree', path: '/tmp/wt', base: { snapshotId: 'b', head: null } },
  });
  await expect(
    resumeSavedSession({ projectDir: '/unused', sessionId: 'sess-1', state, opts: { json: true } }),
  ).rejects.toThrow(
    'Run sess-1 is ready to apply.\nApply with: splitbrief continue sess-1 --project /unused --action apply-as-is --json\nDiscard with: splitbrief continue sess-1 --project /unused --action discard --json',
  );
});
