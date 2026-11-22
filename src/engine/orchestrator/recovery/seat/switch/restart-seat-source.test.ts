import { expect, it } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { loadConfig } from '../../../../../core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { ensureSessionDir } from '../../../../../core/sessions/spec-files.js';
import { loadState } from '../../../../../core/state/persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { switchSeatAndPrepareResume } from './resume.js';

const candidate = { tool: 'codex', model: 'gpt-6.1-sol' } as const;
const runner = { kind: 'cli', ...candidate } as const;
const base = makeConfig({ planner: runner, implementer: runner });
const primary = { kind: 'cli', tool: 'claude-code' } as const;
const cases = [
  {
    name: 'review F1: removing explicit REVIEW during preparation preserves the halt',
    seat: 'review',
    before: { ...base, reviewer: runner },
    after: base,
  },
  {
    name: 'review F2: removing the table profile named default before preparation preserves the halt',
    seat: 'build',
    before: {
      ...base,
      implementerProfiles: { default: 'default', profiles: { default: primary } },
    },
    after: base,
  },
] as const;

it.each(cases)('$name', async ({ seat, before, after }) => {
  await withTempDir('restart-seat-source', async (projectDir) => {
    const ref = { projectDir, sessionId: 'restart' };
    ensureSessionDir(projectDir, ref.sessionId);
    writeConfig(projectDir, before);
    const revision = loadConfig(projectDir).revision;
    if (!revision) throw new Error('Missing halt revision');
    const task = makeTask();
    const state = makeImplState([task], {
      pendingRecovery: makeRecoveryIssue({
        reason: 'runner-usage-limit',
        ...(seat === 'build' && { taskId: task.id, selectedImplementerProfile: 'default' }),
        availableActions: ['switch-seat'],
        recommendedAction: 'switch-seat',
        switchSeat: {
          seat,
          seatIdentity:
            seat === 'review' ? { kind: 'review' } : { kind: 'build-profile', profile: 'default' },
          candidates: [candidate],
          from: { tool: 'claude-code' },
          auto: {
            candidate,
            configRevision: seat === 'review' ? 'before-switch' : revision.rawSha256,
          },
        },
      }),
    });
    saveState(ref, state);
    if (seat === 'build') writeConfig(projectDir, after);
    const result = await switchSeatAndPrepareResume({
      ...ref,
      state,
      config: before,
      bus: makeBusRecorder().bus,
      signal: new AbortController().signal,
      policy: {
        purpose: 'resume',
        interaction: 'interactive',
        allowRepoRunners: false,
        allowHooks: false,
        unverifiedAuth: 'denied',
      },
      prepare: async ({ effectiveConfig }) => {
        if (seat === 'review') writeConfig(projectDir, after);
        return {
          kind: 'prepared',
          execution: makePreparedExecution({
            ...ref,
            feature: state.feature,
            config: effectiveConfig,
          }),
        };
      },
    });
    expect(result).toMatchObject({ kind: 'unswitched', outcome: 'conflict' });
    expect(loadState(ref)?.pendingRecovery).toEqual(state.pendingRecovery);
  });
});
