import { afterEach, describe, expect, it, vi } from 'vitest';
import { unlinkSync, writeFileSync } from 'node:fs';
import { rename } from 'node:fs/promises';
import { setTimeout as deadline } from 'node:timers/promises';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeModelCacheAccessor } from '#testing/helpers/factories/model-cache.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { ensureSessionDir } from '../../../../../core/sessions/spec-files.js';
import { loadConfig } from '../../../../../core/config/load/io.js';
import { transactConfigDocumentForTest, writeConfig } from '#testing/helpers/config-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { configuredReviewerRunner } from '../../../../../core/config/accessors/reviewer-runner.js';
import { configPath, readConfigDocument } from '../../../../../core/config/load/document.js';
import { loadState } from '../../../../../core/state/persistence.js';
import type { Config } from '../../../../../core/schemas/config.js';
import type { SwitchSeatOffer } from '../../../../../core/schemas/recovery/schemas.js';
import type { PreparationPolicy } from '../../../../runners/prepare-execution/types.js';
import type {
  PreparationOutcome,
  PreparedExecution,
} from '../../../../runners/prepare-execution/prepared.js';
import type { prepareExecution } from '../../../../runners/prepare-execution/prepare.js';
import { recordSeatOfRecord } from '../../../../../core/config/load/record-seat.js';
import * as atomicWrite from '../../../../../lib/fs/atomic-write/write.js';
import { SECURE_FILE_MODE } from '../../../../../lib/fs/secure.js';
import { switchSeatAndPrepareResume } from './resume.js';
import { seatRunnerValue } from './plan.js';
import { resolveEffectiveConfig } from '../../../../../core/config/runtime/effective-config.js';
import type { CLIOverrides } from '../../../../../core/config/runtime/overrides/schema.js';

let dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs) cleanupTempDir(dir);
  dirs = [];
});

const RESUME_POLICY: Extract<PreparationPolicy, { purpose: 'resume' }> = {
  purpose: 'resume',
  interaction: 'headless',
  allowRepoRunners: false,
  allowHooks: false,
  unverifiedAuth: 'denied',
};

type SeatWriter = NonNullable<Parameters<typeof switchSeatAndPrepareResume>[0]['writeSeat']>;

function preparedFor(config: Config): PreparationOutcome {
  return {
    kind: 'prepared',
    execution: { config, purpose: 'resume' } as unknown as PreparedExecution,
  };
}

function setup(
  name: string,
  offered: boolean,
  options?: Readonly<{
    selectedImplementerProfile?: string;
    config?: Config;
    switchSeat?: SwitchSeatOffer;
  }>,
) {
  const projectDir = createTempDir(name);
  dirs.push(projectDir);
  const sessionId = `sess-${name}`;
  ensureSessionDir(projectDir, sessionId);
  const task = makeTask({ id: 'T001' });
  const defaultSwitchSeat: SwitchSeatOffer | undefined = offered
    ? { seat: 'build', candidates: [{ tool: 'claude-code', model: 'sonnet' }] }
    : undefined;
  const switchSeat = options?.switchSeat ?? defaultSwitchSeat;
  const state = makeImplState([task], {
    pendingRecovery: makeRecoveryIssue({
      reason: 'runner-usage-limit',
      taskId: task.id,
      affectedTaskIds: [task.id],
      availableActions: offered
        ? ['retry-same-worker', 'switch-seat', 'skip-current-task', 'end-run']
        : ['retry-same-worker', 'skip-current-task', 'end-run'],
      recommendedAction: offered ? 'switch-seat' : 'retry-same-worker',
      ...(switchSeat !== undefined && { switchSeat }),
      selectedImplementerProfile: options?.selectedImplementerProfile,
    }),
  });
  saveState({ projectDir, sessionId }, state);
  const config = options?.config ?? makeConfig({ implementer: { kind: 'cli', tool: 'codex' } });
  writeConfig(projectDir, config);
  return { projectDir, sessionId, state, config };
}

function profileTableConfig() {
  return makeConfig({
    implementer: { kind: 'cli', tool: 'opencode' },
    implementerProfiles: {
      default: 'small',
      profiles: {
        small: { kind: 'cli', tool: 'opencode' },
        big: { kind: 'cli', tool: 'codex' },
      },
    },
  });
}

function prepareReturning(outcome: PreparationOutcome) {
  return vi.fn(async () => outcome) as unknown as typeof prepareExecution;
}

describe('continue reviewer flags', () => {
  const halted = { tool: 'codex', model: 'gpt-5-codex' } as const;
  const filePlanner = { tool: 'codex', model: 'gpt-5.1-codex' } as const;
  const fallback = { tool: 'codex', model: 'gpt-6.1-sol' } as const;

  async function resumeReview(configOverrides: CLIOverrides, inherited: boolean, comment = false) {
    const config = makeConfig({
      planner: { kind: 'cli', ...filePlanner, fallback },
      ...(inherited ? {} : { reviewer: { kind: 'cli', ...halted, fallback } }),
    });
    const ref = setup('continue-review-flags', true, {
      config,
      switchSeat: {
        seat: 'review',
        seatIdentity: { kind: inherited ? 'review-from-plan' : 'review' },
        from: halted,
        candidates: [fallback],
      },
    });
    const document = loadConfig(ref.projectDir);
    const offer = ref.state.pendingRecovery?.switchSeat;
    if (!document.revision || !offer) throw new Error('Missing fallback offer or revision');
    offer.auto = {
      candidate: fallback,
      configRevision: document.revision.rawSha256,
      ...(inherited && { recordedFrom: filePlanner }),
    };
    saveState(ref, ref.state);
    if (comment) writeFileSync(configPath(ref.projectDir), `${document.rawYaml}\n# Same crew\n`);
    const result = await switchSeatAndPrepareResume({
      ...ref,
      config: resolveEffectiveConfig({ base: config, overrides: configOverrides }).config,
      configOverrides,
      bus: makeBusRecorder().bus,
      signal: new AbortController().signal,
      policy: RESUME_POLICY,
      prepare: async (input) => preparedFor(input.effectiveConfig),
    });
    if (result.kind !== 'switched') throw new Error(`Unexpected switch result: ${result.kind}`);
    return {
      prepared: result.config.reviewer,
      planner: result.config.planner,
      saved: loadConfig(ref.projectDir).config.reviewer,
    };
  }

  it('review F1: retries the halted model when continue explicitly selects it', async () => {
    const { prepared } = await resumeReview({ reviewer: { model: halted.model } }, false);
    expect(prepared).toMatchObject(halted);
  });

  it('review F2: saves the reviewer that halted as the reverse fallback after a comment', async () => {
    const { saved } = await resumeReview({}, true, true);
    expect(saved).toMatchObject({ ...fallback, fallback: halted });
    for (const [inherited, comment] of [
      [true, false],
      [false, false],
      [false, true],
    ] as const) {
      const result = await resumeReview({}, inherited, comment);
      expect(result.saved, `inherited=${inherited}, comment=${comment}`).toMatchObject({
        ...fallback,
        fallback: halted,
      });
    }
  });

  it('review F4: reviewer settings keep the model inherited from the continue planner flag', async () => {
    const model = 'gpt-6.2-astra';
    const { prepared } = await resumeReview(
      { planner: { model }, reviewer: { args: ['--color=never'] } },
      true,
    );
    expect(prepared).toMatchObject({ model, args: ['--color=never'] });
    const inherited = await resumeReview({ planner: { model } }, true);
    expect(inherited.prepared).toBeUndefined();
    expect(inherited.planner).toMatchObject({ model });
    const explicit = await resumeReview(
      { planner: { model }, reviewer: { model: halted.model } },
      true,
    );
    expect(explicit.prepared).toMatchObject(halted);
  });

  it('review F5: an ignored effort flag keeps the automatic reviewer fallback', async () => {
    const config = makeConfig({
      reviewer: { kind: 'shell', command: 'review', fallback },
    });
    const ref = setup('ignored-reviewer-effort', true, {
      config,
      switchSeat: {
        seat: 'review',
        seatIdentity: { kind: 'review' },
        from: halted,
        candidates: [fallback],
      },
    });
    const revision = loadConfig(ref.projectDir).revision;
    const offer = ref.state.pendingRecovery?.switchSeat;
    if (!revision || !offer) throw new Error('Missing reviewer offer');
    offer.auto = {
      candidate: fallback,
      configRevision: revision.rawSha256,
      recordedFrom: { tool: 'shell' },
    };
    saveState(ref, ref.state);
    const configOverrides = { reviewerEffort: 'high' };
    const effective = resolveEffectiveConfig({ base: config, overrides: configOverrides });
    expect(effective.warnings).toContainEqual(expect.objectContaining({ kind: 'ignored-flag' }));
    const result = await switchSeatAndPrepareResume({
      ...ref,
      config: effective.config,
      configOverrides,
      bus: makeBusRecorder().bus,
      signal: new AbortController().signal,
      policy: RESUME_POLICY,
      prepare: async (input) => preparedFor(input.effectiveConfig),
    });
    expect(result.state.seatSwitches?.[0]).toMatchObject({ toSeat: fallback, auto: true });
    const omitted = await resumeReview({}, true);
    expect(omitted.prepared).toMatchObject(fallback);
    const applicable = await resumeReview({ reviewerEffort: 'high' }, false);
    expect(applicable.prepared).toMatchObject({ ...halted, effort: 'high' });
  });

  it('review rr-h8m F1: a continue flag that repeats the halted runner records no seat switch', async () => {
    const config = makeConfig({
      planner: { kind: 'cli', ...filePlanner, fallback },
      reviewer: { kind: 'cli', ...halted, fallback },
    });
    const ref = setup('repeat-halted-reviewer', true, {
      config,
      switchSeat: {
        seat: 'review',
        seatIdentity: { kind: 'review' },
        from: halted,
        candidates: [fallback],
      },
    });
    const revision = loadConfig(ref.projectDir).revision;
    const offer = ref.state.pendingRecovery?.switchSeat;
    if (!revision || !offer) throw new Error('Missing fallback offer or revision');
    offer.auto = { candidate: fallback, configRevision: revision.rawSha256 };
    saveState(ref, ref.state);
    const configOverrides = { reviewer: { model: halted.model } };
    const recorder = makeBusRecorder();
    const prepare = vi.fn(async (input: Parameters<typeof prepareExecution>[0]) =>
      preparedFor(input.effectiveConfig),
    );
    const result = await switchSeatAndPrepareResume({
      ...ref,
      config: resolveEffectiveConfig({ base: config, overrides: configOverrides }).config,
      configOverrides,
      bus: recorder.bus,
      signal: new AbortController().signal,
      policy: RESUME_POLICY,
      prepare,
    });
    expect(prepare.mock.calls[0]?.[0].effectiveConfig.reviewer).toMatchObject(halted);
    expect(result.state.pendingRecovery).toBeUndefined();
    expect({
      seatSwitches: result.state.seatSwitches ?? [],
      seatSwitched: recorder.events.filter((event) => event.type === 'seat_switched'),
    }).toEqual({ seatSwitches: [], seatSwitched: [] });
  });
});

describe('continue runner precedence', () => {
  const halted = { tool: 'codex', model: 'gpt-5-codex' } as const;
  const fallback = { tool: 'codex', model: 'gpt-6.1-sol' } as const;
  const saved = { tool: 'codex', model: 'gpt-5.2-codex' } as const;
  const otherModel = { tool: 'codex', model: 'gpt-6.2-astra' } as const;
  const otherTool = { tool: 'claude-code' } as const;
  const choices = [
    { flag: 'none', override: undefined, unchanged: fallback, changed: saved },
    { flag: 'same model', override: { model: halted.model }, unchanged: halted, changed: halted },
    {
      flag: 'other model',
      override: { model: otherModel.model },
      unchanged: otherModel,
      changed: otherModel,
    },
    { flag: 'other tool', override: otherTool, unchanged: otherTool, changed: otherTool },
  ];

  it.each(
    (['review', 'build'] as const).flatMap((seat) =>
      (['unchanged', 'changed'] as const).flatMap((edit) =>
        choices.map(({ flag, override, ...expected }) => ({
          seat,
          edit,
          flag,
          override,
          expected: expected[edit],
        })),
      ),
    ),
  )(
    '$seat with $edit config and $flag runs $expected',
    async ({ seat, edit, override, expected }) => {
      const profile = seat === 'build' ? 'primary' : undefined;
      const configFor = (model: string) => {
        const runner = { kind: 'cli', tool: halted.tool, model, fallback } as const;
        return seat === 'review'
          ? makeConfig({ reviewer: runner })
          : makeConfig({
              implementer: runner,
              implementerProfiles: {
                default: 'primary',
                profiles: { primary: runner, other: { kind: 'cli', ...otherTool } },
              },
            });
      };
      const ref = setup('continue-runner-precedence', true, {
        config: configFor(halted.model),
        ...(profile !== undefined && { selectedImplementerProfile: profile }),
        switchSeat: {
          seat,
          seatIdentity:
            profile === undefined ? { kind: 'review' } : { kind: 'build-profile', profile },
          from: halted,
          candidates: [fallback],
        },
      });
      const revision = loadConfig(ref.projectDir).revision;
      const offer = ref.state.pendingRecovery?.switchSeat;
      if (!revision || !offer) throw new Error('Missing fallback offer or revision');
      offer.auto = {
        candidate: fallback,
        configRevision: revision.rawSha256,
        recordedFrom: halted,
      };
      saveState(ref, ref.state);
      if (edit === 'changed') writeConfig(ref.projectDir, configFor(saved.model));
      const before = loadConfig(ref.projectDir);
      const configOverrides =
        seat === 'review' ? { reviewer: override } : { implementer: override };
      const prepare = vi.fn(async (input: Parameters<typeof prepareExecution>[0]) =>
        preparedFor(input.effectiveConfig),
      );
      const result = await switchSeatAndPrepareResume({
        ...ref,
        config: resolveEffectiveConfig({ base: before.config, overrides: configOverrides }).config,
        configOverrides,
        bus: makeBusRecorder().bus,
        signal: new AbortController().signal,
        policy: RESUME_POLICY,
        prepare,
      });
      const prepared = prepare.mock.calls[0]?.[0].effectiveConfig;
      if (!prepared) throw new Error('Missing runner preparation');
      const runner = seatRunnerValue(prepared, seat, profile);
      expect({
        tool: runner.kind === 'cli' ? runner.tool : runner.kind,
        model: runner.model,
      }).toEqual({
        model: undefined,
        ...expected,
      });
      expect(result).toMatchObject({ kind: 'switched', candidate: expected });
      if (expected === halted) {
        expect(result.state.seatSwitches ?? []).toEqual([]);
      } else {
        expect(result.state.seatSwitches?.[0]?.auto).toBe(expected === fallback);
      }
      if (expected !== fallback)
        expect(loadConfig(ref.projectDir).rawBytes).toEqual(before.rawBytes);
    },
  );
});

describe('switchSeatAndPrepareResume', () => {
  it('names the seat the halted call ran on, not the seat the config holds now', async () => {
    const halted = { tool: 'antigravity', model: 'gemini-nonexistent-9' };
    const candidate = { tool: 'codex' };
    const ref = setup('from-halted-seat', true, {
      config: makeConfig({ implementer: { kind: 'cli', tool: 'claude-code', model: 'haiku' } }),
      switchSeat: { seat: 'build', from: halted, candidates: [candidate] },
    });
    const { bus, events } = makeBusRecorder();
    const result = await switchSeatAndPrepareResume({
      ...ref,
      candidate,
      bus,
      signal: new AbortController().signal,
      policy: RESUME_POLICY,
      prepare: async (input) => preparedFor(input.effectiveConfig),
    });
    expect(result.kind).toBe('switched');
    expect(result.state.seatSwitches?.[0]?.fromSeat).toEqual(halted);
    expect(events.filter((event) => event.type === 'seat_switched')).toEqual([
      expect.objectContaining({ from: halted, to: candidate }),
    ]);
  });

  it('switches to a tool the halt did not offer when the picker took it', async () => {
    const candidate = { tool: 'codex', model: 'gpt-6-luna' };
    const ref = setup('picker-not-offered', true, {
      config: makeConfig({ implementer: { kind: 'cli', tool: 'claude-code', model: 'sonnet' } }),
      switchSeat: {
        seat: 'build',
        from: { tool: 'claude-code', model: 'sonnet' },
        candidates: [{ tool: 'opencode' }],
      },
    });
    const { bus, events } = makeBusRecorder();
    const result = await switchSeatAndPrepareResume({
      ...ref,
      candidate,
      bus,
      signal: new AbortController().signal,
      policy: RESUME_POLICY,
      prepare: async (input) => preparedFor(input.effectiveConfig),
    });
    expect(result.kind).toBe('switched');
    expect(loadConfig(ref.projectDir).config.implementer).toMatchObject({
      kind: 'cli',
      ...candidate,
    });
    expect(events.map((event) => event.type)).not.toContain('recovery_action_failed');
    expect(events.filter((event) => event.type === 'seat_switched')).toEqual([
      expect.objectContaining({ cause: 'runner-usage-limit', auto: false, to: candidate }),
    ]);
  });

  it('uses the preparation catalog for the saved fallback switch labels', async () => {
    const candidate = { tool: 'codex', model: 'gpt-6-luna' };
    const ref = setup('catalog-fallback-resume', true, {
      config: makeConfig({ implementer: { kind: 'cli', tool: 'claude-code' } }),
      switchSeat: { seat: 'build', candidates: [candidate] },
    });
    const result = await switchSeatAndPrepareResume({
      ...ref,
      candidate,
      bus: makeBusRecorder().bus,
      signal: new AbortController().signal,
      policy: {
        ...RESUME_POLICY,
        modelCache: makeModelCacheAccessor({
          providerModels: { codex: [{ id: 'gpt-6-luna', displayName: 'GPT-6-Luna' }] },
        }),
      },
      prepare: async (input) => preparedFor(input.effectiveConfig),
    });
    expect(result.state.seatSwitches?.[0]?.to).toBe('OpenAI Codex CLI · GPT-6-Luna');
  });

  it.each(['plan', 'build', 'review'] as const)(
    'keeps a fallback saved after preparation during a manual %s switch',
    async (seat) => {
      const runner = { kind: 'cli', tool: 'codex' } as const;
      const config = makeConfig({ planner: runner, implementer: runner });
      const candidate = { tool: 'claude-code', model: 'sonnet' };
      const { projectDir, sessionId, state } = setup(`manual-fallback-${seat}`, true, {
        config,
        switchSeat: { seat, candidates: [candidate] },
      });
      const fallback = { tool: 'opencode', model: 'provider/model', variant: 'high' };
      writeConfig(
        projectDir,
        makeConfig({
          planner: { ...runner, fallback },
          implementer: { ...runner, fallback },
        }),
      );
      const revision = readConfigDocument(projectDir).revision?.rawSha256;
      const { bus, events } = makeBusRecorder();
      const result = await switchSeatAndPrepareResume({
        projectDir,
        sessionId,
        state,
        config,
        candidate,
        bus,
        policy: RESUME_POLICY,
        signal: new AbortController().signal,
        prepare: async (input) => {
          expect(
            seatRunnerValue(input.effectiveConfig ?? config, seat, undefined).fallback,
          ).toEqual(fallback);
          return preparedFor(input.effectiveConfig ?? config);
        },
      });
      expect(result.kind).toBe('switched');
      if (result.kind !== 'switched') throw new Error('expected a manual switch');
      expect(seatRunnerValue(result.config, seat, undefined).fallback).toEqual(fallback);
      expect(seatRunnerValue(loadConfig(projectDir).config, seat, undefined).fallback).toEqual(
        fallback,
      );
      expect(result.state.seatSwitches?.[0]).toMatchObject({
        switchId: expect.any(String),
        auto: false,
        configRevision: revision,
      });
      expect(events.filter((event) => event.type === 'seat_switched')).toEqual([
        expect.objectContaining({ switchId: result.state.seatSwitches?.[0]?.switchId }),
      ]);
      expect(revision).toBeDefined();
      if (seat === 'review') {
        expect(result.config.planner).toEqual(config.planner);
        expect(loadConfig(projectDir).config.planner.fallback).toEqual(fallback);
        expect(result.config.reviewer).toBeDefined();
      }
    },
  );

  it.each(['small', 'big'])('keeps the fallback of record of BUILD profile %s', async (profile) => {
    const config = profileTableConfig();
    const { projectDir, sessionId, state } = setup(`manual-profile-fallback-${profile}`, true, {
      config,
      selectedImplementerProfile: profile,
    });
    const fallback = { tool: 'opencode', model: 'profile/model', variant: 'high' };
    const profiles = config.implementerProfiles;
    const existing = profiles?.profiles[profile];
    if (profiles === undefined || existing === undefined) throw new Error('expected profiles');
    writeConfig(projectDir, {
      ...config,
      implementerProfiles: {
        ...profiles,
        profiles: { ...profiles.profiles, [profile]: { ...existing, fallback } },
      },
    });
    const { bus } = makeBusRecorder();
    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      config,
      candidate: { tool: 'claude-code' },
      bus,
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare: async (input) => preparedFor(input.effectiveConfig ?? config),
    });
    expect(result.kind).toBe('switched');
    if (result.kind !== 'switched') throw new Error('expected a manual switch');
    expect(result.config.implementerProfiles?.profiles[profile]?.fallback).toEqual(fallback);
    expect(loadConfig(projectDir).config.implementerProfiles?.profiles[profile]?.fallback).toEqual(
      fallback,
    );
  });

  it('keeps an explicit REVIEW with no fallback after a PLAN fallback is saved', async () => {
    const runner = { kind: 'cli', tool: 'codex' } as const;
    const config = makeConfig({ planner: runner, reviewer: runner });
    const { projectDir, sessionId, state } = setup('manual-explicit-review-fallback', true, {
      config,
      switchSeat: { seat: 'review', candidates: [{ tool: 'claude-code' }] },
    });
    writeConfig(projectDir, { ...config, planner: { ...runner, fallback: { tool: 'opencode' } } });
    const { bus } = makeBusRecorder();
    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      config,
      candidate: { tool: 'claude-code' },
      bus,
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare: async (input) => preparedFor(input.effectiveConfig ?? config),
    });
    expect(result.kind).toBe('switched');
    if (result.kind !== 'switched') throw new Error('expected a manual switch');
    expect(configuredReviewerRunner(result.config)?.fallback).toBeUndefined();
    expect(configuredReviewerRunner(loadConfig(projectDir).config)?.fallback).toBeUndefined();
  });

  it('honours a fallback cleared after preparation on a manual switch', async () => {
    const config = makeConfig({
      implementer: {
        kind: 'cli',
        tool: 'codex',
        fallback: { tool: 'opencode' },
      },
    });
    const { projectDir, sessionId, state } = setup('manual-cleared-fallback', true, { config });
    writeConfig(projectDir, makeConfig({ implementer: { kind: 'cli', tool: 'codex' } }));
    const { bus } = makeBusRecorder();
    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      config,
      candidate: { tool: 'claude-code' },
      bus,
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare: async (input) => preparedFor(input.effectiveConfig ?? config),
    });
    expect(result.kind).toBe('switched');
    if (result.kind !== 'switched') throw new Error('expected a manual switch');
    expect(result.config.implementer.fallback).toBeUndefined();
    expect(loadConfig(projectDir).config.implementer.fallback).toBeUndefined();
  });

  it('uses the prepared fallback when there is no config of record', async () => {
    const fallback = { tool: 'opencode' };
    const config = makeConfig({ implementer: { kind: 'cli', tool: 'codex', fallback } });
    const { projectDir, sessionId, state } = setup('manual-no-record-fallback', true, { config });
    unlinkSync(configPath(projectDir));
    const { bus } = makeBusRecorder();
    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      config,
      candidate: { tool: 'claude-code' },
      bus,
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare: async (input) => preparedFor(input.effectiveConfig ?? config),
    });
    expect(result.kind).toBe('switched');
    if (result.kind !== 'switched') throw new Error('expected a manual switch');
    expect(result.config.implementer.fallback).toEqual(fallback);
    expect(readConfigDocument(projectDir).revision).toBeNull();
  });

  it('keeps a fallback save during preparation by refusing the stale switch write', async () => {
    const { projectDir, sessionId, state, config } = setup('manual-fallback-conflict', true);
    const fallback = { tool: 'opencode', model: 'new/model' };
    const { bus } = makeBusRecorder();
    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      config,
      candidate: { tool: 'claude-code' },
      bus,
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare: async (input) => {
        writeConfig(projectDir, { ...config, implementer: { ...config.implementer, fallback } });
        return preparedFor(input.effectiveConfig ?? config);
      },
    });
    expect(result).toMatchObject({ kind: 'unswitched', outcome: 'conflict' });
    expect(loadConfig(projectDir).config.implementer.fallback).toEqual(fallback);
    expect(result.state.pendingRecovery).toBeDefined();
  });

  it('persists an automatic swap with the old seat as fallback before resolving the halt', async () => {
    const candidate = { tool: 'opencode', model: 'provider/model', variant: 'high' };
    const config = makeConfig({
      implementer: {
        kind: 'cli',
        tool: 'codex',
        model: 'gpt-5-codex',
        effort: 'high',
        fallback: candidate,
      },
    });
    const setupResult = setup('seat-swap-places', true, {
      config,
      switchSeat: { seat: 'build', candidates: [candidate] },
    });
    const { projectDir, sessionId, state } = setupResult;
    const configRevision = readConfigDocument(projectDir).revision?.rawSha256;
    if (configRevision === undefined || state.pendingRecovery?.switchSeat === undefined)
      throw new Error('expected a saved halt');
    state.pendingRecovery.switchSeat.auto = { candidate, configRevision };
    saveState({ projectDir, sessionId }, state);
    const { bus } = makeBusRecorder();
    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      config,
      candidate,
      bus,
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare: async (input) => preparedFor(input.effectiveConfig ?? config),
    });
    expect(result.kind).toBe('switched');
    expect(loadState({ projectDir, sessionId })?.seatSwitches?.[0]).toMatchObject({
      fromSeat: { tool: 'codex', model: 'gpt-5-codex' },
      toSeat: candidate,
    });
    if (result.kind !== 'switched') throw new Error('expected a switch');
    const expected = {
      kind: 'cli',
      ...candidate,
      fallback: { tool: 'codex', model: 'gpt-5-codex', effort: 'high' },
    };
    expect(result.config.implementer).toEqual(expected);
    expect(loadConfig(projectDir).config.implementer).toEqual(expected);
    expect(result.state.seatSwitches?.[0]?.auto).toBe(true);
  });
  it('prepares on the switched config, writes that one seat, then resolves the halt', async () => {
    const { projectDir, sessionId, state, config } = setup('seat-swap-resume', true);
    const { bus } = makeBusRecorder();
    const switched = makeConfig({ implementer: { kind: 'cli', tool: 'claude-code' } });
    const prepare = prepareReturning(preparedFor(switched));

    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      bus,
      config,
      candidate: { tool: 'claude-code', model: 'sonnet' },
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare,
    });

    expect(result.kind).toBe('switched');
    if (result.kind !== 'switched') return;
    expect(result.seat).toBe('build');
    expect(result.config.implementer).toMatchObject({
      kind: 'cli',
      tool: 'claude-code',
      model: 'sonnet',
    });
    expect(result.state.pendingRecovery).toBeUndefined();
    expect(vi.mocked(prepare).mock.calls[0]?.[0]).toMatchObject({
      existingSession: { projectDir, sessionId },
      effectiveConfig: { implementer: { tool: 'claude-code' } },
      policy: { purpose: 'resume' },
    });
    // The one-seat writer landed the chosen tool in the config of record.
    expect(loadConfig(projectDir).config.implementer).toMatchObject({
      kind: 'cli',
      tool: 'claude-code',
      model: 'sonnet',
    });
  });

  it('blocks — and never prepares — when the issue offered no seat', async () => {
    const { projectDir, sessionId, state, config } = setup('seat-swap-resume-unoffered', false);
    const { bus } = makeBusRecorder();
    const prepare = prepareReturning({ kind: 'aborted' });

    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      bus,
      config,
      candidate: { tool: 'claude-code' },
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare,
    });

    expect(result).toMatchObject({ kind: 'blocked', code: 'seat-swap-unavailable' });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('prepares the resume on the profile that failed, leaving the default alone', async () => {
    const options = { selectedImplementerProfile: 'big', config: profileTableConfig() };
    const { projectDir, sessionId, state, config } = setup(
      'seat-swap-resume-profile',
      true,
      options,
    );
    const { bus } = makeBusRecorder();
    const prepare = prepareReturning({
      kind: 'failed',
      error: new Error('not admitted'),
    });

    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      bus,
      config,
      candidate: { tool: 'claude-code', model: 'sonnet' },
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare,
    });

    // A preparation that was not admitted writes nothing, so the halt stays.
    expect(result).toMatchObject({ kind: 'unswitched', outcome: 'unadmitted' });
    expect(vi.mocked(prepare).mock.calls[0]?.[0]).toMatchObject({
      effectiveConfig: {
        implementer: { tool: 'opencode' },
        implementerProfiles: {
          profiles: {
            small: { tool: 'opencode' },
            big: { tool: 'claude-code', model: 'sonnet' },
          },
        },
      },
    });
    expect(config).toEqual(profileTableConfig());
    expect(loadState({ projectDir, sessionId })?.pendingRecovery).toBeDefined();
  });

  it('pins the brief to the BUILD profile that failed in the state it commits', async () => {
    const options = { selectedImplementerProfile: 'small', config: profileTableConfig() };
    const { projectDir, sessionId, state, config } = setup('seat-swap-resume-pin', true, options);
    const { bus } = makeBusRecorder();
    const prepare = prepareReturning(preparedFor(config));

    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      bus,
      config,
      candidate: { tool: 'claude-code', model: 'sonnet' },
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare,
    });

    expect(result.kind).toBe('switched');
    if (result.kind !== 'switched') return;
    const pin = { taskId: 'T001', profile: 'small' };
    expect(result.state.retryProfile).toEqual(pin);
    expect(loadState({ projectDir, sessionId })?.retryProfile).toEqual(pin);
  });

  it('blocks — and changes neither config nor state — when the failing profile is gone', async () => {
    const { projectDir, sessionId, state, config } = setup(
      'seat-swap-resume-missing-profile',
      true,
      { selectedImplementerProfile: 'huge', config: profileTableConfig() },
    );
    const { bus } = makeBusRecorder();
    const prepare = prepareReturning({ kind: 'aborted' });

    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      bus,
      config,
      candidate: { tool: 'claude-code', model: 'sonnet' },
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare,
    });

    expect(result).toMatchObject({ kind: 'blocked', code: 'profile-not-found', state });
    expect(prepare).not.toHaveBeenCalled();
    expect(config).toEqual(profileTableConfig());
    expect(loadState({ projectDir, sessionId })).toEqual(state);
  });

  describe('cancellation at the config replacement boundary', () => {
    const candidate = { tool: 'claude-code', model: 'sonnet' } as const;

    function pendingSwitch(auto: boolean) {
      const runner = { kind: 'cli', tool: 'codex' } as const;
      const seat = auto ? 'build' : 'plan';
      const ref = setup('interrupt-switch', true, {
        config: makeConfig({ planner: runner, implementer: runner }),
        switchSeat: { seat, candidates: [candidate] },
      });
      const before = loadConfig(ref.projectDir);
      const issue = ref.state.pendingRecovery;
      if (issue === undefined || before.revision === null) throw new Error('Missing halt');
      const state: typeof ref.state = auto
        ? {
            ...ref.state,
            pendingRecovery: {
              ...issue,
              switchSeat: {
                seat,
                candidates: [candidate],
                auto: { candidate, configRevision: before.revision.rawSha256 },
              },
            },
          }
        : {
            ...ref.state,
            phase: 'planning',
            pendingRecovery: { ...issue, taskId: undefined, affectedTaskIds: [] },
          };
      saveState(ref, state);
      const stop = new AbortController();
      const { bus, events } = makeBusRecorder();
      return {
        before,
        stop,
        events,
        input: {
          ...ref,
          state,
          candidate,
          bus,
          signal: stop.signal,
          policy: RESUME_POLICY,
          prepare: prepareReturning(preparedFor(ref.config)),
        },
      };
    }

    it('keeps the pending recovery when stopped during preparation', async () => {
      const { before, stop, input, events } = pendingSwitch(true);
      const preparing = Promise.withResolvers<void>();
      const admitted = Promise.withResolvers<PreparationOutcome>();
      const pending = switchSeatAndPrepareResume({
        ...input,
        prepare: () => {
          preparing.resolve();
          return admitted.promise;
        },
      });
      await preparing.promise;
      stop.abort();
      admitted.resolve(preparedFor(input.config));

      expect(await pending).toMatchObject({ kind: 'unswitched', outcome: 'aborted' });
      expect(loadState(input)?.pendingRecovery).toEqual(input.state.pendingRecovery);
      expect(loadConfig(input.projectDir).rawYaml).toBe(before.rawYaml);
      expect(events.filter((event) => event.type === 'seat_switched')).toHaveLength(0);
    });

    it.each(['transaction queue', 'config lock'] as const)(
      'cancels while waiting for the %s',
      async (wait) => {
        const { before, stop, input, events } = pendingSwitch(wait === 'config lock');
        const path = configPath(input.projectDir);
        const holding = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const attempted = Promise.withResolvers<void>();
        const heldFailure = new Error('release config without changing its revision');
        const heldWriter = () =>
          atomicWrite.confinedAtomicWriteFileForTest(
            path,
            before.rawBytes,
            { expectedRevision: before.revision, mode: SECURE_FILE_MODE },
            {
              compare: async () => {
                holding.resolve();
                await release.promise;
                throw heldFailure;
              },
            },
          );
        const holder = (
          wait === 'transaction queue'
            ? transactConfigDocumentForTest(
                input.projectDir,
                before.revision,
                [{ path: ['planner', 'model'], value: 'held-model' }],
                heldWriter,
              )
            : heldWriter()
        ).catch((cause: unknown) => cause);
        await holding.promise;
        if (wait === 'config lock') {
          vi.spyOn(atomicWrite, 'confinedAtomicWriteFile').mockImplementation(
            (target, bytes, opts) =>
              atomicWrite.confinedAtomicWriteFileForTest(target, bytes, opts, {
                beforeLockPublish: () => attempted.resolve(),
              }),
          );
        }
        const pending = switchSeatAndPrepareResume({
          ...input,
          writeSeat: (...args) => {
            const writing = recordSeatOfRecord(...args);
            if (wait === 'transaction queue') attempted.resolve();
            return writing;
          },
        });
        const watchdog = new AbortController();
        try {
          await attempted.promise;
          stop.abort(new Error('cancel the waiting switch'));
          const outcome = await Promise.race([
            pending,
            deadline(2_000, 'still waiting', { signal: watchdog.signal }),
          ]);
          expect(outcome).toMatchObject({ kind: 'unswitched', outcome: 'aborted' });
          expect(loadState(input)?.pendingRecovery).toEqual(input.state.pendingRecovery);
          expect(loadConfig(input.projectDir).rawYaml).toBe(before.rawYaml);
          expect(events.filter((event) => event.type === 'seat_switched')).toHaveLength(0);
        } finally {
          watchdog.abort();
          release.resolve();
          await pending;
          expect(await holder).toBe(heldFailure);
        }
      },
    );

    it('preserves the config and pending recovery when cancellation precedes replacement', async () => {
      const { before, stop, input, events } = pendingSwitch(false);
      vi.spyOn(atomicWrite, 'confinedAtomicWriteFile').mockImplementation((target, bytes, opts) =>
        atomicWrite.confinedAtomicWriteFileForTest(target, bytes, opts, {
          compare: () => stop.abort(new Error('cancel before replacement')),
        }),
      );

      expect(await switchSeatAndPrepareResume(input)).toMatchObject({
        kind: 'unswitched',
        outcome: 'aborted',
      });
      expect(loadConfig(input.projectDir).rawYaml).toBe(before.rawYaml);
      expect(loadState(input)?.pendingRecovery).toEqual(input.state.pendingRecovery);
      expect(events.filter((event) => event.type === 'seat_switched')).toHaveLength(0);
    });

    it.each(['failed', 'successful'] as const)(
      'keeps recovery pending when a different seat is visible after a %s directory sync',
      async (sync) => {
        const { input, events } = pendingSwitch(true);
        const other = { tool: 'opencode', model: 'opencode/example' };
        vi.spyOn(atomicWrite, 'confinedAtomicWriteFile').mockImplementation((target, bytes, opts) =>
          atomicWrite.confinedAtomicWriteFileForTest(target, bytes, opts, {
            fsync: async (handle, targetType) => {
              if (targetType === 'directory') {
                writeFileSync(
                  target,
                  Buffer.from(bytes)
                    .toString('utf8')
                    .replace('tool: claude-code', `tool: ${other.tool}`)
                    .replace('model: sonnet', `model: ${other.model}`),
                );
                if (sync === 'failed') throw new Error('Could not confirm directory durability');
              }
              await handle.sync();
            },
          }),
        );

        expect(await switchSeatAndPrepareResume(input)).toMatchObject({
          kind: 'unswitched',
          outcome: 'conflict',
        });
        expect(loadConfig(input.projectDir).config.implementer).toMatchObject(other);
        expect(loadState(input)?.pendingRecovery).toEqual(input.state.pendingRecovery);
        expect(events.filter((event) => event.type === 'seat_switched')).toHaveLength(0);
      },
    );

    it.each(['during replacement', 'after replacement', 'during directory sync'] as const)(
      'records the new seat exactly once when cancellation arrives %s',
      async (when) => {
        const { stop, input, events } = pendingSwitch(when !== 'after replacement');
        vi.spyOn(atomicWrite, 'confinedAtomicWriteFile').mockImplementation((target, bytes, opts) =>
          atomicWrite.confinedAtomicWriteFileForTest(target, bytes, opts, {
            rename: async (from, to) => {
              if (when === 'during replacement') stop.abort();
              await rename(from, to);
              if (when === 'after replacement') stop.abort();
            },
            fsync: async (handle, targetType) => {
              if (when === 'during directory sync' && targetType === 'directory') {
                stop.abort();
                throw new Error('Could not confirm directory durability');
              }
              await handle.sync();
            },
          }),
        );

        expect(await switchSeatAndPrepareResume(input)).toMatchObject({ kind: 'switched' });
        const state = loadState(input);
        expect(state?.pendingRecovery).toBeUndefined();
        expect(state?.seatSwitches).toEqual([
          expect.objectContaining({ toSeat: candidate, auto: when !== 'after replacement' }),
        ]);
        const config = loadConfig(input.projectDir).config;
        expect(when === 'after replacement' ? config.planner : config.implementer).toMatchObject(
          candidate,
        );
        expect(events.filter((event) => event.type === 'seat_switched')).toHaveLength(1);
      },
    );
  });

  it('writes nothing and keeps the halt when the operator stopped before the write', async () => {
    const { projectDir, sessionId, state, config } = setup('seat-swap-resume-abort', true);
    const { bus } = makeBusRecorder();
    const controller = new AbortController();
    controller.abort();
    const switched = makeConfig({ implementer: { kind: 'cli', tool: 'claude-code' } });
    const before = loadConfig(projectDir).rawYaml;

    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      bus,
      config,
      candidate: { tool: 'claude-code', model: 'sonnet' },
      policy: RESUME_POLICY,
      signal: controller.signal,
      prepare: prepareReturning(preparedFor(switched)),
    });

    expect(result).toMatchObject({ kind: 'unswitched', outcome: 'aborted' });
    expect(result.state.pendingRecovery).toBeDefined();
    expect(loadConfig(projectDir).rawYaml).toBe(before);
  });

  it('writes nothing and keeps the halt when the seat write conflicts', async () => {
    const { projectDir, sessionId, state, config } = setup('seat-swap-resume-conflict', true);
    const { bus } = makeBusRecorder();
    const switched = makeConfig({ implementer: { kind: 'cli', tool: 'claude-code' } });
    const before = loadConfig(projectDir).rawYaml;
    const writeSeat = vi.fn(async () => 'conflict' as const) as unknown as SeatWriter;

    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      bus,
      config,
      candidate: { tool: 'claude-code', model: 'sonnet' },
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare: prepareReturning(preparedFor(switched)),
      writeSeat,
    });

    expect(result).toMatchObject({ kind: 'unswitched', outcome: 'conflict' });
    expect(result.state.pendingRecovery).toBeDefined();
    expect(loadConfig(projectDir).rawYaml).toBe(before);
  });

  it('finishes a crashed write with no second write when the seat of record is the candidate', async () => {
    const switched = makeConfig({
      implementer: { kind: 'cli', tool: 'claude-code', model: 'sonnet' },
    });
    const { projectDir, sessionId, state } = setup('seat-swap-resume-crash-same', true, {
      config: switched,
      switchSeat: {
        seat: 'build',
        seatIdentity: { kind: 'build' },
        candidates: [{ tool: 'claude-code', model: 'sonnet' }],
        auto: {
          candidate: { tool: 'claude-code', model: 'sonnet' },
          configRevision: 'stale-revision',
        },
      },
    });
    const { bus } = makeBusRecorder();
    const staleConfig = makeConfig({ implementer: { kind: 'cli', tool: 'codex' } });
    const writeSeat = vi.fn(async () => 'saved' as const) as unknown as SeatWriter;

    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      bus,
      config: staleConfig,
      candidate: { tool: 'claude-code', model: 'sonnet' },
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare: prepareReturning(preparedFor(switched)),
      writeSeat,
    });

    expect(result.kind).toBe('switched');
    expect(writeSeat).not.toHaveBeenCalled();
    if (result.kind !== 'switched') return;
    expect(result.state.seatSwitches?.[0]?.auto).toBe(true);
    expect(result.state.pendingRecovery).toBeUndefined();
  });

  it.each([
    { name: 'implicit BUILD', seat: 'build', profile: 'default', seatIdentity: { kind: 'build' } },
    {
      name: 'named BUILD',
      seat: 'build',
      profile: 'large',
      seatIdentity: { kind: 'build-profile', profile: 'large' },
    },
    {
      name: 'explicit REVIEW',
      seat: 'review',
      profile: undefined,
      seatIdentity: { kind: 'review' },
    },
    {
      name: 'inherited REVIEW',
      seat: 'review',
      profile: undefined,
      seatIdentity: { kind: 'review-from-plan' },
    },
  ] as const)(
    'keeps the recorded swap on unchanged $name',
    async ({ name, seat, profile, seatIdentity }) => {
      const candidate = { tool: 'claude-code', model: 'sonnet' } as const;
      const runner = {
        kind: 'cli',
        ...candidate,
        fallback: { tool: 'codex', model: 'gpt-5-codex', effort: 'high' },
      } as const;
      const config = makeConfig({
        planner: runner,
        implementer: runner,
        ...(name === 'explicit REVIEW' && { reviewer: runner }),
        ...(name === 'named BUILD' && {
          implementerProfiles: { default: 'large', profiles: { large: runner } },
        }),
      });
      const { projectDir, sessionId, state } = setup('seat-swap-replay-record', true, {
        config,
        ...(profile !== undefined && { selectedImplementerProfile: profile }),
        switchSeat: {
          seat,
          seatIdentity,
          candidates: [candidate],
          auto: { candidate, configRevision: 'stale-revision' },
        },
      });
      const before = loadConfig(projectDir).rawYaml;
      const { bus } = makeBusRecorder();
      const result = await switchSeatAndPrepareResume({
        projectDir,
        sessionId,
        state,
        config,
        candidate,
        bus,
        policy: RESUME_POLICY,
        signal: new AbortController().signal,
        prepare: async (input) => preparedFor(input.effectiveConfig ?? config),
      });
      expect(result.kind).toBe('switched');
      if (result.kind !== 'switched') throw new Error('expected a switch');
      expect(result.wroteConfig).toBe(false);
      expect(loadConfig(projectDir).rawYaml).toBe(before);
      expect(result.state.seatSwitches?.[0]?.auto).toBe(true);
    },
  );

  it.each([
    { name: 'disabled REVIEW', seat: 'review', profile: undefined },
    { name: 'removed BUILD profile table', seat: 'build', profile: 'large' },
  ] as const)(
    'keeps recovery pending with a $name before preparation',
    async ({ seat, profile }) => {
      const from = { tool: 'codex' } as const;
      const runner = { kind: 'cli', ...from } as const;
      const candidate = { tool: 'claude-code', model: 'sonnet' } as const;
      const config = makeConfig({
        planner: runner,
        implementer: runner,
        ...(seat === 'review' && { reviewer: 'none' }),
      });
      const ref = setup('seat-swap-unavailable-on-restart', true, {
        config,
        ...(profile !== undefined && { selectedImplementerProfile: profile }),
        switchSeat: {
          seat,
          from,
          candidates: [candidate],
          auto: { candidate, configRevision: 'before-switch' },
        },
      });
      const { bus } = makeBusRecorder();
      const before = loadConfig(ref.projectDir).rawYaml;
      const prepare = prepareReturning(preparedFor(config));

      const result = await switchSeatAndPrepareResume({
        ...ref,
        bus,
        policy: RESUME_POLICY,
        signal: new AbortController().signal,
        prepare,
      });

      expect(result).toMatchObject({ kind: 'unswitched', outcome: 'conflict' });
      expect(prepare).not.toHaveBeenCalled();
      expect(loadConfig(ref.projectDir).rawYaml).toBe(before);
      expect(loadState(ref)?.pendingRecovery).toEqual(ref.state.pendingRecovery);
    },
  );

  it.each(['runner settings', 'config file', 'profile entry', 'named default profile'] as const)(
    'keeps recovery pending when the recorded swap loses its %s during preparation',
    async (change) => {
      const candidate = { tool: 'claude-code', model: 'sonnet' } as const;
      const implementer = { kind: 'cli', ...candidate } as const;
      const remainingProfiles = { default: 'small', profiles: { small: implementer } };
      const profile = change === 'named default profile' ? 'default' : 'large';
      const hasProfiles = change === 'profile entry' || change === 'named default profile';
      const recorded = makeConfig({
        implementer,
        ...(hasProfiles && {
          implementerProfiles: {
            default: profile,
            profiles: { ...remainingProfiles.profiles, [profile]: implementer },
          },
        }),
      });
      const config = makeConfig({ implementer: { kind: 'cli', tool: 'codex' } });
      const { projectDir, sessionId, state } = setup('seat-swap-replay-conflict', true, {
        config: recorded,
        ...(hasProfiles && { selectedImplementerProfile: profile }),
        switchSeat: {
          seat: 'build',
          seatIdentity: hasProfiles ? { kind: 'build-profile', profile } : { kind: 'build' },
          from: { tool: 'codex' },
          candidates: [candidate],
          auto: { candidate, configRevision: 'before-switch' },
        },
      });
      const { bus, events } = makeBusRecorder();
      const result = await switchSeatAndPrepareResume({
        projectDir,
        sessionId,
        state,
        config,
        bus,
        candidate,
        policy: RESUME_POLICY,
        signal: new AbortController().signal,
        prepare: async (input) => {
          if (change === 'config file') unlinkSync(configPath(projectDir));
          else if (change === 'named default profile')
            writeConfig(projectDir, { ...config, implementer });
          else if (change === 'profile entry')
            writeConfig(projectDir, { ...recorded, implementerProfiles: remainingProfiles });
          else
            writeConfig(projectDir, {
              ...recorded,
              implementer: { ...implementer, timeout: 60_000 },
            });
          return preparedFor(input.effectiveConfig);
        },
      });

      expect(result).toMatchObject({ kind: 'unswitched', outcome: 'conflict' });
      const after = loadState({ projectDir, sessionId });
      expect(after?.pendingRecovery).toEqual(state.pendingRecovery);
      expect(after?.seatSwitches ?? []).toEqual([]);
      expect(events.some((event) => event.type === 'seat_switched')).toBe(false);
    },
  );

  it('writes the halted seat when only another seat moved since the halt', async () => {
    const base = makeConfig({ implementer: { kind: 'cli', tool: 'codex' } });
    const onDisk: Config = { ...base, planner: { ...base.planner, model: 'another-model' } };
    const { projectDir, sessionId, state } = setup('seat-swap-resume-other-seat', true, {
      config: onDisk,
      switchSeat: {
        seat: 'build',
        seatIdentity: { kind: 'build' },
        candidates: [{ tool: 'claude-code', model: 'sonnet' }],
        auto: {
          candidate: { tool: 'claude-code', model: 'sonnet' },
          configRevision: 'stale-revision',
        },
      },
    });
    const { bus } = makeBusRecorder();

    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      bus,
      config: base,
      candidate: { tool: 'claude-code', model: 'sonnet' },
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare: prepareReturning(preparedFor(base)),
    });

    expect(result.kind).toBe('switched');
    if (result.kind !== 'switched') return;
    expect(result.candidate.tool).toBe('claude-code');
    expect(result.state.seatSwitches?.[0]?.auto).toBe(true);
    const ofRecord = loadConfig(projectDir).config;
    expect(ofRecord.implementer).toMatchObject({
      kind: 'cli',
      tool: 'claude-code',
      model: 'sonnet',
    });
    expect(ofRecord.planner).toMatchObject({ model: 'another-model' });
  });

  it('drops the intent and resolves onto a different seat of record', async () => {
    const record = makeConfig({ implementer: { kind: 'cli', tool: 'opencode' } });
    const { projectDir, sessionId, state } = setup('seat-swap-resume-crash-other', true, {
      config: record,
      switchSeat: {
        seat: 'build',
        seatIdentity: { kind: 'build' },
        candidates: [{ tool: 'claude-code', model: 'sonnet' }],
        auto: {
          candidate: { tool: 'claude-code', model: 'sonnet' },
          configRevision: 'stale-revision',
        },
      },
    });
    const { bus } = makeBusRecorder();
    const staleConfig = makeConfig({ implementer: { kind: 'cli', tool: 'codex' } });
    const prepare = prepareReturning(preparedFor(record));

    const result = await switchSeatAndPrepareResume({
      projectDir,
      sessionId,
      state,
      bus,
      config: staleConfig,
      candidate: { tool: 'claude-code', model: 'sonnet' },
      policy: RESUME_POLICY,
      signal: new AbortController().signal,
      prepare,
    });

    expect(result.kind).toBe('switched');
    if (result.kind !== 'switched') return;
    expect(result.candidate.tool).toBe('opencode');
    expect(result.state.seatSwitches?.[0]?.auto).toBe(false);
    expect(vi.mocked(prepare).mock.calls[0]?.[0]).toMatchObject({
      effectiveConfig: { implementer: { tool: 'opencode' } },
    });
  });
});
