import { afterEach, describe, expect, it } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import {
  makeCallbacks,
  makeCopyingIsolation,
  makeImplementer,
  makePlanner,
} from '#testing/helpers/orchestrator-factories.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { ensureSessionDir } from '../../../../../core/sessions/spec-files.js';
import { loadConfig } from '../../../../../core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { buildRunnerConfig } from '../../../../../core/config/runtime/build-runner.js';
import type { Config } from '../../../../../core/schemas/config.js';
import { readConfigDocument } from '../../../../../core/config/load/document.js';
import { loadState } from '../../../../../core/state/persistence.js';
import { appendMessage } from '../../../../../core/sessions/log/writer.js';
import {
  readSeatIdentities,
  recordSeatIdentities,
  seatIdentitiesFromConfig,
} from '../../../../../core/state/seats/record.js';
import { reconcileSeatIdentities } from '../../../../../core/state/seats/changes.js';
import type { EngineEvent } from '../../../../events/types.js';
import type { ResumeContextHolder } from '../../../types.js';
import { initializeWorkflow } from '../../../run/init/initialize.js';
import { applyOfferedSeatSwap } from '../../../run/seat-swap.js';
import { createRecoveryBus } from '../../bus.js';
import { switchSeatAndPrepareResume } from './resume.js';
import { seatRunnerValue } from './plan.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

describe('recorded seat switch reconciliation', () => {
  it('keeps the halted BUILD profile pending when a restart prepares a stale tool', async () => {
    const projectDir = createTempDir('seat-swap-restart-profile');
    dirs.push(projectDir);
    const ref = { projectDir, sessionId: 'restart-profile' };
    ensureSessionDir(projectDir, ref.sessionId);
    const profile = 'large';
    const primary = { kind: 'cli', tool: 'codex' } as const;
    const candidate = { tool: 'claude-code', model: 'sonnet' } as const;
    const config = makeConfig({
      implementer: primary,
      implementerProfiles: {
        default: 'small',
        profiles: { small: primary, [profile]: primary },
      },
    });
    writeConfig(projectDir, config);
    const revision = loadConfig(projectDir).revision;
    if (revision === null) throw new Error('Expected config revision');
    const task = makeTask();
    const state = makeImplState([task], {
      pendingRecovery: makeRecoveryIssue({
        reason: 'runner-usage-limit',
        taskId: task.id,
        availableActions: ['switch-seat'],
        recommendedAction: 'switch-seat',
        selectedImplementerProfile: profile,
        switchSeat: {
          seat: 'build',
          seatIdentity: { kind: 'build-profile', profile },
          from: { tool: primary.tool },
          candidates: [candidate],
          auto: { candidate, configRevision: revision.rawSha256 },
        },
      }),
    });
    saveState(ref, state);
    writeConfig(projectDir, {
      ...config,
      implementerProfiles: {
        default: 'small',
        profiles: { small: primary, [profile]: { kind: 'cli', ...candidate } },
      },
    });
    const changed = { kind: 'cli', tool: 'opencode' } as const;
    const prepared = makePreparedExecution({ ...ref, feature: state.feature, config });
    const events: EngineEvent[] = [];

    const result = await applyOfferedSeatSwap({
      ...ref,
      config,
      prepared,
      savedState: state,
      bus: createRecoveryBus({ ...ref, sink: (event) => events.push(event) }),
      choice: {
        candidate,
        policy: {
          purpose: 'resume',
          interaction: 'headless',
          allowRepoRunners: false,
          allowHooks: false,
          unverifiedAuth: 'denied',
        },
      },
      prepare: async (input) => {
        expect(seatRunnerValue(input.effectiveConfig, 'build', profile)).toMatchObject(candidate);
        writeConfig(projectDir, {
          ...config,
          implementerProfiles: {
            default: 'small',
            profiles: { small: primary, [profile]: changed },
          },
        });
        return {
          kind: 'prepared',
          execution: makePreparedExecution({
            ...ref,
            feature: state.feature,
            config: input.effectiveConfig,
            purpose: 'resume',
          }),
        };
      },
    });

    expect(result?.state.pendingRecovery).toEqual(state.pendingRecovery);
    expect(loadState(ref)?.pendingRecovery).toEqual(state.pendingRecovery);
    expect(seatRunnerValue(loadConfig(projectDir).config, 'build', profile)).toEqual(changed);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'warning',
        message: expect.stringContaining('the config changed during the switch'),
      }),
    );
    expect(events.some((event) => event.type === 'seat_switched')).toBe(false);
  });

  it.each([
    ['plan', false],
    ['build', false],
    ['review', false],
    ['plan', true],
    ['build', true],
    ['review', true],
  ] as const)('reconciles a %s switch with auto=%s during resume init', async (seat, auto) => {
    const projectDir = createTempDir('switch-seat-record');
    dirs.push(projectDir);
    const ref = { projectDir, sessionId: 'seat-record' };
    ensureSessionDir(projectDir, ref.sessionId);
    const runner = { kind: 'cli', tool: 'codex', model: 'gpt-6.1-sol' } as const;
    const config = makeConfig({ planner: runner, implementer: runner, reviewer: runner });
    writeConfig(projectDir, config);
    recordSeatIdentities(ref, config);
    const configRevision = readConfigDocument(projectDir).revision?.rawSha256;
    if (configRevision === undefined) throw new Error('Expected config revision');
    const candidate = { tool: 'claude-code', model: 'sonnet' };
    const task = makeTask();
    const state = makeImplState([task], {
      plannerSessionId: 'native-session-from-primary',
      pendingRecovery: makeRecoveryIssue({
        reason: 'runner-usage-limit',
        taskId: task.id,
        availableActions: ['switch-seat'],
        recommendedAction: 'switch-seat',
        switchSeat: {
          seat,
          candidates: [candidate],
          ...(auto ? { auto: { candidate, configRevision } } : {}),
        },
      }),
    });
    saveState(ref, state);
    appendMessage(ref, { role: 'user', phase: state.phase, text: state.feature });
    const events: EngineEvent[] = [];
    const bus = createRecoveryBus({ ...ref, sink: (event) => events.push(event) });
    const result = await switchSeatAndPrepareResume({
      ...ref,
      state,
      config,
      candidate,
      bus,
      signal: new AbortController().signal,
      policy: {
        purpose: 'resume',
        interaction: 'headless',
        allowRepoRunners: false,
        allowHooks: false,
        unverifiedAuth: 'denied',
      },
      prepare: async (input) => ({
        kind: 'prepared',
        execution: makePreparedExecution({
          ...ref,
          feature: state.feature,
          config: input.effectiveConfig,
          purpose: 'resume',
        }),
      }),
    });
    if (result.kind !== 'switched') throw new Error('Expected seat switch');
    expect(events.filter((event) => event.type === 'seat_switched')).toHaveLength(1);
    const seatsBeforeInit = readSeatIdentities(ref);
    const planner = makePlanner();
    planner.capabilities.supportsSessionResume = true;
    const resumeHolder: ResumeContextHolder = { messages: [] };
    const init = await initializeWorkflow({
      opts: {
        prepared: result.preparation.execution,
        callbacks: makeCallbacks().callbacks,
        sinks: { setAbortHandler: () => {}, setQueueHandler: () => {} },
        _planner: planner,
        _reviewer: planner,
        _implementer: makeImplementer(),
        _eventSink: (event) => events.push(event),
      },
      config: result.config,
      sessionId: ref.sessionId,
      summaryBase: {
        ...ref,
        feature: state.feature,
        startTime: Date.now(),
        plannerTool: 'test-planner',
        implementerTool: 'test-implementer',
      },
      metadata: {
        planner: 'test-planner · auto',
        implementer: 'test-implementer · auto',
        reviewer: 'test-planner · auto',
      },
      setTrackedState: () => {},
      resumeHolder,
      isolation: makeCopyingIsolation(ref),
      savedState: result.state,
    });
    if (!init.ok) throw new Error('Expected resume init');
    expect(init.state.plannerSessionId).toBe(
      seat === 'plan' ? null : 'native-session-from-primary',
    );
    if (seat === 'plan') {
      expect(resumeHolder.messages).toContainEqual(
        expect.objectContaining({ role: 'user', content: state.feature }),
      );
    } else {
      expect(resumeHolder.messages).toEqual([]);
    }
    expect(seatsBeforeInit).toEqual(seatIdentitiesFromConfig(config));
    expect(readSeatIdentities(ref)).toEqual(seatIdentitiesFromConfig(result.config));
    expect(
      events.filter((event) => event.type === 'warning' && /seat changed/.test(event.message)),
    ).toEqual([]);
    expect(reconcileSeatIdentities(ref, result.config)).toEqual([]);
    expect(reconcileSeatIdentities(ref, config).map((change) => change.seat)).toEqual([seat]);
  });
});

describe('a seat saved in the halt picker', () => {
  it.each([
    { seat: 'build', tool: 'codex', prior: [] },
    { seat: 'build', tool: 'claude-code', prior: ['opus-preview'] },
    { seat: 'plan', tool: 'codex', prior: [] },
    { seat: 'review', tool: 'codex', prior: [] },
  ] as const)(
    'keeps the custom model typed for the $seat seat on $tool when the seat moves',
    async ({ seat, tool, prior }) => {
      const projectDir = createTempDir('switch-seat-picker-save');
      dirs.push(projectDir);
      const ref = { projectDir, sessionId: 'picker-save' };
      ensureSessionDir(projectDir, ref.sessionId);
      const halted = {
        kind: 'cli',
        tool: 'claude-code',
        model: 'opus',
        customModels: ['opus-preview'],
        timeout: 1_800_000,
        fallback: { tool: 'codex' },
      } as const satisfies Config['planner'];
      const config = makeConfig({
        planner: { ...halted, customModels: [...halted.customModels] },
        implementer: { ...halted, customModels: [...halted.customModels] },
        reviewer: { ...halted, customModels: [...halted.customModels] },
      });
      writeConfig(projectDir, config);
      recordSeatIdentities(ref, config);
      const picked = {
        kind: 'cli' as const,
        tool,
        model: 'my-model',
        customModels: [...prior, 'my-model'],
        existing: config.planner,
      };
      writeConfig(
        projectDir,
        seat === 'build'
          ? { ...config, implementer: buildRunnerConfig('implementer', picked) }
          : seat === 'plan'
            ? { ...config, planner: buildRunnerConfig('planner', picked) }
            : { ...config, reviewer: buildRunnerConfig('reviewer', picked) },
      );
      const candidate = { tool, model: 'my-model' };
      const task = makeTask();
      const state = makeImplState([task], {
        pendingRecovery: makeRecoveryIssue({
          reason: 'runner-usage-limit',
          taskId: task.id,
          availableActions: ['switch-seat'],
          recommendedAction: 'switch-seat',
          switchSeat: { seat, candidates: [{ tool: 'codex' }, { tool: 'claude-code' }] },
        }),
      });
      saveState(ref, state);

      const result = await switchSeatAndPrepareResume({
        ...ref,
        state,
        config,
        candidate,
        bus: createRecoveryBus({ ...ref, sink: () => {} }),
        signal: new AbortController().signal,
        policy: {
          purpose: 'resume',
          interaction: 'interactive',
          allowRepoRunners: false,
          allowHooks: false,
          unverifiedAuth: 'denied',
        },
        prepare: async (input) => ({
          kind: 'prepared',
          execution: makePreparedExecution({
            ...ref,
            feature: state.feature,
            config: input.effectiveConfig,
            purpose: 'resume',
          }),
        }),
      });

      if (result.kind !== 'switched') throw new Error('Expected seat switch');
      const expected = {
        kind: 'cli',
        tool,
        model: 'my-model',
        customModels: [...prior, 'my-model'],
        timeout: 1_800_000,
        fallback: { tool: 'codex' },
      };
      expect(seatRunnerValue(result.config, seat, undefined)).toEqual(expected);
      expect(seatRunnerValue(loadConfig(projectDir).config, seat, undefined)).toEqual(expected);
    },
  );
});
