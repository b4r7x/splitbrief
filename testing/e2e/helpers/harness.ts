import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect } from 'vitest';
import YAML from 'yaml';
import { ConfigSchema, type Config } from '../../../src/core/schemas/config.js';
import { getApiProviderDescriptor } from '../../../src/core/providers/api-catalog.js';
import { markHooksConfigTrusted } from '../../../src/core/hooks/trust.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import type { EngineEvent } from '../../../src/engine/events/types.js';
import { createEventBus } from '../../../src/engine/events/bus.js';
import { runWorkflow } from '../../../src/engine/orchestrator/run/workflow.js';
import { prepareExecution } from '../../../src/engine/runners/prepare-execution/prepare.js';
import { releasePreparedSession } from '../../../src/core/sessions/prepared-rollback.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { plainUserMessage } from '../../../src/core/types/user-input.js';
import { continueCommand } from '../../../src/cli/commands/continue/command.js';
import { parseContinueActionOption } from '../../../src/cli/options/continue-action.js';
import { createTestGitRepo } from '../../helpers/git.js';
import { resetAllStores } from '../../helpers/stores.js';
import { cleanupTempDir, createTempProjectDir } from '../../helpers/temp-dir.js';
import { useTrustHome } from '../../helpers/trust-home.js';
import { createCassetteRecorder } from '../../helpers/cassette/recorder.js';
import { createCassetteReplayer, loadCassette } from '../../helpers/cassette/replayer.js';
import { TEST_WORKFLOW_SINKS } from '../../helpers/orchestrator-context.js';
import { blockerLines } from './blockers.js';
import { checkoutEntries } from '../../helpers/checkout.js';

export interface E2eScenario {
  name: string;
  cassetteName: string;
  feature: string;
  config: Config;
}

export interface E2eContext {
  projectDir: string;
  events: EngineEvent[];
  replayer: ReturnType<typeof createCassetteReplayer> | null;
  recorder: ReturnType<typeof createCassetteRecorder> | null;
}

const CASSETTE_DIR = join(import.meta.dirname, '..', 'cassettes');
const CASSETTE_REPLAY_API_KEY = 'e2e-cassette-replay';
const isRecording = process.env.SPLITBRIEF_E2E_RECORD === '1';

export function setupE2eScenario(scenario: E2eScenario): E2eContext {
  const ctx: E2eContext = {
    projectDir: '',
    events: [],
    replayer: null,
    recorder: null,
  };
  let originalApiKey: string | undefined;
  let trustHome: ReturnType<typeof useTrustHome>;

  beforeEach(() => {
    trustHome = useTrustHome(`e2e-trust-home-${scenario.cassetteName}`);
    resetAllStores();
    ctx.events = [];
    ctx.replayer = null;
    ctx.recorder = null;
    originalApiKey = process.env.SPLITBRIEF_E2E_API_KEY;

    if (!isRecording && originalApiKey === undefined) {
      process.env.SPLITBRIEF_E2E_API_KEY = CASSETTE_REPLAY_API_KEY;
    }

    ctx.projectDir = createTempProjectDir(`e2e-${scenario.cassetteName}`);
    createTestGitRepo(ctx.projectDir);

    const splitbriefDir = join(ctx.projectDir, '.splitbrief');
    mkdirSync(splitbriefDir, { recursive: true });
    writeFileSync(join(splitbriefDir, 'config.yaml'), YAML.stringify(scenario.config), 'utf-8');

    const cassettePath = join(CASSETTE_DIR, `${scenario.cassetteName}.json`);

    if (isRecording) {
      ctx.recorder = createCassetteRecorder(cassettePath, scenario.name);
      ctx.recorder.install();
    } else {
      const cassette = loadCassette(cassettePath);
      ctx.replayer = createCassetteReplayer(cassette);
      ctx.replayer.install();
    }
  });

  afterEach(() => {
    try {
      if (ctx.recorder) ctx.recorder.save();
      if (ctx.replayer) ctx.replayer.assertReplayComplete();
    } finally {
      if (ctx.recorder) ctx.recorder.uninstall();
      if (ctx.replayer) ctx.replayer.uninstall();
      if (ctx.projectDir) cleanupTempDir(ctx.projectDir);
      if (originalApiKey === undefined) {
        delete process.env.SPLITBRIEF_E2E_API_KEY;
      } else {
        process.env.SPLITBRIEF_E2E_API_KEY = originalApiKey;
      }
      ctx.projectDir = '';
      ctx.recorder = null;
      ctx.replayer = null;
      trustHome.restore();
    }
  });

  return ctx;
}

/**
 * Runs the scenario to its passing review. A worktree run builds in its own
 * workspace, so the checkout must be exactly as it started until Apply, run the
 * way an operator does from the shell, writes the run into it. A checkout-mode
 * run (`workflow.isolation: none`) edits the checkout as it goes and closes on
 * its passing review: there is nothing to apply.
 */
export async function runE2eWorkflow(
  ctx: E2eContext,
  scenario: E2eScenario,
  onEvent?: (event: EngineEvent) => void,
): ReturnType<typeof runWorkflow> {
  const checkoutAtStart = checkoutEntries(ctx.projectDir);
  const bus = createEventBus();
  const baseConfig = replaySafeConfig(loadAndOverrideConfig(ctx.projectDir));
  const hooks = baseConfig.hooks;
  if (hooks !== undefined) markHooksConfigTrusted(ctx.projectDir, hooks, 'loaded');
  const config = hooks === undefined ? baseConfig : ConfigSchema.parse({ ...baseConfig, hooks });
  const preparation = await prepareExecution({
    projectDir: ctx.projectDir,
    feature: scenario.feature,
    effectiveConfig: config,
    configWarnings: [],
    policy: {
      purpose: 'new-workflow',
      interaction: 'headless',
      unverifiedAuth: 'allowed',
      allowRepoRunners: false,
      allowHooks: true,
    },
    signal: new AbortController().signal,
  });
  if (preparation.kind === 'failed') throw preparation.error;
  if (preparation.kind === 'blocked') {
    throw new Error(
      `E2E runner preparation was blocked:\n${blockerLines(preparation.report).join('\n')}`,
    );
  }
  if (preparation.kind !== 'prepared') {
    throw new Error(`E2E runner preparation ended with '${preparation.kind}'.`);
  }
  if (preparation.execution.session.kind === 'new') {
    releasePreparedSession({
      ref: preparation.execution.session.ref,
      ownership: preparation.execution.session.ownership,
    });
  }

  const summary = await runWorkflow({
    prepared: preparation.execution,
    headless: true,
    sinks: TEST_WORKFLOW_SINKS,
    eventBus: bus,
    _eventSink: (event) => {
      ctx.events.push(event);
      onEvent?.(event);
    },
    callbacks: {
      onApprovalNeeded: async () => ({ approved: true }),
      onPlannerReply: async () => plainUserMessage(''),
      onContinuationNeeded: async () => plainUserMessage(''),
      onComplete: () => undefined,
    },
  });

  const { sessionId } = preparation.execution.session.ref;
  if (scenario.config.workflow.isolation === 'none') {
    expect(loadState({ projectDir: ctx.projectDir, sessionId })?.workspace?.kind).toBe('checkout');
    return summary;
  }
  expect(checkoutEntries(ctx.projectDir), 'the checkout changed before Apply').toEqual(
    checkoutAtStart,
  );
  await continueCommand(sessionId, {
    projectDir: ctx.projectDir,
    action: parseContinueActionOption('apply'),
  });
  expect(loadState({ projectDir: ctx.projectDir, sessionId })?.closed?.as).toBe('applied');
  return summary;
}

function replayRunner(runner: Config['planner'] | Config['implementer']): unknown {
  if (isRecording || runner.kind !== 'api') return runner;
  const descriptor = getApiProviderDescriptor(runner.provider);
  if (descriptor?.endpointPolicy.kind !== 'fixed-origin') return runner;
  return {
    ...runner,
    apiBase: descriptor.endpointPolicy.baseURL,
    ...(descriptor.credentialPrefix === null
      ? {}
      : { apiKey: `${descriptor.credentialPrefix}e2e-replay` }),
  };
}

function replaySafeConfig(config: Config): Config {
  if (isRecording) return config;
  const profiles = config.implementerProfiles;
  return ConfigSchema.parse({
    ...config,
    planner: replayRunner(config.planner),
    implementer: replayRunner(config.implementer),
    ...(profiles === undefined
      ? {}
      : {
          implementerProfiles: {
            ...profiles,
            profiles: Object.fromEntries(
              Object.entries(profiles.profiles).map(([name, profile]) => [
                name,
                replayRunner(profile),
              ]),
            ),
          },
        }),
  });
}

function loadAndOverrideConfig(projectDir: string): Config {
  const { config } = loadConfig(projectDir);
  return { ...config, workflow: { ...config.workflow, approve: 'none' } };
}
