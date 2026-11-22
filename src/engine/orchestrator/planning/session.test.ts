import { chmodSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { debugLogEntries, enableDebugLog, loggedDiagnostics } from '#testing/helpers/debug-log.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeModelCacheAccessor } from '#testing/helpers/factories/model-cache.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { makeRunnerCallResult } from '#testing/helpers/factories/runner-call.js';
import { makeLegacyV3State } from '#testing/helpers/factories/workflow-state.js';
import { makeOpenAiSseResponse } from '#testing/helpers/faux/openai-sse.js';
import {
  makeBusRecorder,
  makeCallbacks,
  makePlanner,
  TEST_METADATA,
  TEST_SINKS,
} from '#testing/helpers/orchestrator-factories.js';
import { setupProject } from '#testing/helpers/planning-phase.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { scriptedTypedCall, typedCallAnswering } from '#testing/helpers/typed-planner.js';
import {
  attachedMessage,
  expectCompactMessage,
  expectResumedMessage,
} from '#testing/helpers/user-message.js';
import { readEvidenceLedger } from '../../../core/evidence/ledger-storage.js';
import { imageLegend } from '../../../core/attachments/references.js';
import { createApiPlanner } from '../../planners/api.js';
import { prepareOpenAiMessages } from '../../providers/image-attach.js';
import type { StreamRequestBody } from '../../providers/openai-stream/request.js';
import { preparePrompt } from '../../runners/cli-tools/prompt-transport.js';
import { CLI_PLANNER_ADAPTERS } from '../../runners/cli-tools/registry.js';
import { PLAN_JSON_FILE, SESSION_LOG_FILE, sessionDir } from '../../../core/paths.js';
import type { Attachment } from '../../../core/schemas/attachment.js';
import type { Config } from '../../../core/schemas/config.js';
import type { PlanResult } from '../../../core/schemas/plan.js';
import type { WorkflowState } from '../../../core/schemas/workflow/state.js';
import { appendMessage } from '../../../core/sessions/log/writer.js';
import { parsePlanJson } from '../../../core/sessions/plan-file.js';
import { readSpecFileOrEmpty } from '../../../core/sessions/spec-files.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { createInitialState, transition } from '../../../core/state/machine.js';
import { loadState } from '../../../core/state/persistence.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { resetLoggerForTests } from '../../../lib/logger.js';
import { createSteeringPort, type SteeringPort } from '../../calls/steering.js';
import { readRunEvents } from '../../events/replay.js';
import { createJsonlSink } from '../../events/sinks/jsonl.js';
import type { EngineEvent } from '../../events/types.js';
import type { Planner } from '../../planners/types.js';
import { measureApiBudget } from '../../providers/api/budget.js';
import { sessionResumeExpiredError } from '../../session-expiry.js';
import { gateChangedFiles } from '../approval/gate-files.js';
import { enqueueUserMessage } from '../queue/enqueue.js';
import { formatDrainedMessages } from '../queue/prompt.js';
import { applyRecoveryAction } from '../recovery/actions/apply.js';
import { publishResumedSteer, resumeContinuation } from '../run/init/resume-repair.js';
import { buildResumeContext } from '../transcript/rebuild.js';
import { OPENING_REQUEST_ID, recordUserMessage } from '../transcript/user-message.js';
import { transitionAndSave } from '../state-ops/transition.js';
import type { OrchestratorCallbacks, ResumeContextHolder, WorkflowSinks } from '../types.js';
import { reviewCheckList } from '../validation/checks/runner.js';
import { HEARTBEAT_THRESHOLD_MS } from './heartbeat.js';
import { runPlanningPhase } from './run.js';

const statFailure = vi.hoisted(() => ({ code: undefined as string | undefined }));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...actual,
    stat: (...args: Parameters<typeof actual.stat>) => {
      if (args[0] === '/path-check/brief.md' && statFailure.code !== undefined) {
        return Promise.reject(
          Object.assign(new Error(`${statFailure.code}: cannot stat /path-check/brief.md`), {
            code: statFailure.code,
          }),
        );
      }
      return actual.stat(...args);
    },
  };
});

const dirs: string[] = [];
let imageDir: string | undefined;

beforeEach(() => {
  vi.stubEnv('PATH', '');
});

afterEach(() => {
  vi.unstubAllEnvs();
  statFailure.code = undefined;
  imageDir = undefined;
  resetLoggerForTests();
  for (const dir of dirs.splice(0)) cleanupTempDir(dir);
});

const questions = (round: number): PlanResult => ({
  kind: 'questions',
  questions: [
    { id: `q${round}a`, text: `Round ${round}: which module?`, choices: null, default: 'src/a.ts' },
    {
      id: `q${round}b`,
      text: `Round ${round}: which style?`,
      choices: ['terse', 'verbose'],
      default: 'terse',
    },
  ],
});

const uncoveredPlan = makePlanProposal({
  criteria: [
    { id: 'C1', text: 'A name gets a greeting', checkIds: ['K1'] },
    { id: 'C2', text: 'An empty name is refused', checkIds: ['K1'] },
  ],
});

const CORRECTION_GOES_AGAIN = 'Your plan correction goes again with this step.';

const vision = { ...makePlanner().capabilities, supportsImages: true };

function screenshot(id: string, path?: string): Attachment {
  if (path === undefined) {
    if (imageDir === undefined) {
      imageDir = createTempDir('plan-shots');
      dirs.push(imageDir);
    }
    path = join(imageDir, id + '.png');
    writeFileSync(path, 'image');
  }
  return { id, kind: 'image', path, mimeType: 'image/png', sizeBytes: 5 };
}

function imageMessage(words: string, ...images: Attachment[]) {
  const text = [words, ...images.map(({ id }) => `[image:${id}]`)].join(' ');
  return { ...plainUserMessage(text), images };
}

function queuedCorrection(id: string, message: ReturnType<typeof imageMessage>) {
  return {
    ...message,
    id,
    queuedAt: '2026-10-10T00:00:00Z',
    phase: 'planning' as const,
    deliveredViaNative: false,
    nativeDeliveryState: 'pending' as const,
  };
}

async function plan(opts: {
  script: Array<PlanResult | string | Error>;
  config?: Config;
  callbacks?: Partial<OrchestratorCallbacks>;
  state?: (state: WorkflowState) => WorkflowState;
  setup?: (projectDir: string) => void;
  planner?: Partial<Planner>;
  resumeHolder?: ResumeContextHolder;
  feature?: string;
  steering?: SteeringPort;
  onEvent?: (event: EngineEvent) => void;
  attachments?: Attachment[];
  sinks?: WorkflowSinks;
}) {
  const { projectDir, sessionId } = setupProject(dirs);
  enableDebugLog(projectDir);
  opts.setup?.(projectDir);
  const typed = scriptedTypedCall(opts.script);
  const planner = makePlanner({ typedCall: typed.typedCall, ...opts.planner });
  const onApprovalNeeded = vi.fn().mockResolvedValue({ approved: true });
  const { bus, events } = makeBusRecorder();
  bus.subscribe(createJsonlSink({ projectDir, sessionId }));
  if (opts.onEvent !== undefined) bus.subscribe(opts.onEvent);
  const started = transition(createInitialState('greet people'), { type: 'START' });
  const state = opts.state?.(started) ?? started;
  saveState({ projectDir, sessionId }, state);
  if (opts.attachments !== undefined && opts.attachments.length > 0) {
    recordUserMessage(
      { projectDir, sessionId, bus, phase: state.phase },
      { ...plainUserMessage(opts.feature ?? 'greet people'), images: opts.attachments },
      { messageId: OPENING_REQUEST_ID },
    );
  }
  const result = await runPlanningPhase({
    wctx: {
      projectDir,
      sessionId,
      config: opts.config ?? makeConfig(),
      callbacks: makeCallbacks({ onApprovalNeeded, ...opts.callbacks }).callbacks,
      bus,
      metadata: TEST_METADATA,
      sinks: opts.sinks ?? TEST_SINKS,
      ...(opts.steering !== undefined && { steering: opts.steering }),
      ...(opts.resumeHolder !== undefined && { resumeHolder: opts.resumeHolder }),
    },
    planner,
    state,
    feature: opts.feature ?? 'greet people',
  });
  return {
    result,
    prompts: typed.prompts,
    contexts: typed.contexts,
    onApprovalNeeded,
    events,
    projectDir,
    sessionId,
    sendBacks: () => debugLogEntries(projectDir, 'engine', 'plan_send_back'),
  };
}

const sendBackWarnings = (events: readonly { type: string; message?: string }[]) =>
  events.filter(
    (event) => event.type === 'warning' && event.message?.startsWith('The plan failed') === true,
  );

describe('the planning thread', () => {
  it.each([
    {
      answer: 'composer',
      change: 'replacement',
      nextSkills: 'SKILL B INSTRUCTIONS',
      followUp: 'repair',
    },
    {
      answer: 'steer',
      change: 'partial removal',
      nextSkills: 'SKILL A INSTRUCTIONS',
      followUp: 'answer',
    },
    { answer: 'steer', change: 'clear', nextSkills: undefined, followUp: 'repair' },
    {
      answer: 'composer',
      change: 'replacement after an expired thread',
      nextSkills: 'SKILL B INSTRUCTIONS',
      followUp: 'expired',
    },
    {
      answer: 'steer',
      change: 'replacement after a failed delivery',
      nextSkills: 'SKILL B INSTRUCTIONS',
      followUp: 'failed',
    },
    {
      answer: 'composer',
      change: 'clear after a failed delivery',
      nextSkills: undefined,
      followUp: 'failed',
    },
    {
      answer: 'composer',
      change: 'clear after a second selection',
      nextSkills: 'SKILL B INSTRUCTIONS',
      followUp: 'clear',
    },
  ])(
    'updates a saved thread after $change with an answer from the $answer',
    async ({ answer, nextSkills, followUp }) => {
      const ref = setupProject(dirs);
      const initial = {
        ...transition(createInitialState('greet people'), { type: 'START' }),
        selectedSkills: ['skill-a', 'skill-c'],
      };
      saveState(ref, initial);
      const seen: string[] = [];
      const outputs: Array<PlanResult | Error> = [questions(1)];
      const planner = makePlanner({
        capabilities: { ...makePlanner().capabilities, supportsSessionResume: true },
        typedCall: ({ seat }) => ({
          seat,
          typedOutput: 'fallback',
          canResume: true,
          invoke: async ({ prompt }) => {
            seen.push(prompt);
            const result = outputs.shift();
            if (result === undefined) throw new Error('Unexpected planner turn');
            if (result instanceof Error) throw result;
            return makeRunnerCallResult({
              status: 'completed',
              nativeSessionId:
                seen.length === 3 && followUp === 'expired' ? 'fresh' : 'native-skill',
              text: JSON.stringify({ result }),
            });
          },
        }),
      });
      let currentSkills: string | undefined = 'SKILL A INSTRUCTIONS\nSKILL C INSTRUCTIONS';
      const run = async (state: WorkflowState, resumed: boolean) => {
        const steer =
          resumed && answer === 'steer' ? plainUserMessage('ANSWER FOR THE PLANNER') : undefined;
        return runPlanningPhase({
          wctx: {
            ...ref,
            config: makeConfig(),
            callbacks: makeCallbacks({
              onApprovalNeeded: async () => ({ approved: true }),
              ...(resumed && {
                onPlannerReply: async () => {
                  if (followUp === 'clear' && seen.length > 1) currentSkills = undefined;
                  return plainUserMessage('ANSWER FOR THE PLANNER');
                },
              }),
            }).callbacks,
            bus: makeBusRecorder().bus,
            metadata: TEST_METADATA,
            sinks: TEST_SINKS,
            skills: {
              get skillsContext() {
                return currentSkills;
              },
            },
            continuation: await resumeContinuation({ ref, state, reviewNone: false, steer }),
          },
          planner,
          state,
          feature: initial.feature,
        });
      };
      const first = await run(initial, false);
      expect(first).toMatchObject({ disposition: 'terminal', outcome: 'input-required' });
      expect(seen[0]).toContain('SKILL A INSTRUCTIONS');
      const saved = loadState(ref);
      if (saved === null) throw new Error('Expected a saved planner question');
      currentSkills = nextSkills;
      if (followUp === 'repair') outputs.push(uncoveredPlan, makePlanProposal());
      else if (followUp === 'answer' || followUp === 'clear')
        outputs.push(questions(2), makePlanProposal());
      else if (followUp === 'expired') {
        outputs.push(sessionResumeExpiredError('native-skill', 'Expired'), makePlanProposal());
      } else outputs.push(new Error('Planner transport failed before delivery'));
      const resumed = await run(saved, true);
      const clear = 'No project skills are selected for this continuation.';
      expect(seen[1]).toContain(nextSkills ?? clear);
      expect(seen[1]).toContain('ANSWER FOR THE PLANNER');
      expect(seen[1]).not.toContain('# Plan the change');
      expect(seen[1]).not.toContain('SKILL C INSTRUCTIONS');
      if (followUp === 'failed') {
        expect(resumed).toMatchObject({ disposition: 'terminal', outcome: 'halted' });
        const retry = transition(resumed.state, { type: 'RESOLVE_PENDING_RECOVERY' });
        saveState(ref, retry);
        outputs.push(makePlanProposal());
        expect((await run(retry, true)).disposition).toBe('ready-for-tasks');
        expect(seen[2]).toContain('# Plan the change');
        expect(seen[2]).toContain(nextSkills ?? clear);
        return;
      }
      expect(resumed.disposition).toBe('ready-for-tasks');
      if (followUp === 'expired') {
        expect(seen[2]).toContain('# Plan the change');
        expect(seen[2]).toContain(nextSkills);
      } else {
        expect(seen[2]).not.toContain('# Plan the change');
        if (followUp === 'clear') expect(seen[2]).toContain(clear);
        else expect(seen[2]).not.toContain(nextSkills ?? clear);
      }
      expect(loadState(ref)?.selectedSkills).toEqual(initial.selectedSkills);
    },
  );

  it.each([true, false])(
    'gates queued and initial images for PLAN vision=%s',
    async (supportsImages) => {
      const image = screenshot('queue-shot');
      const message = {
        ...plainUserMessage('Inspect [image:queue-shot]\n\nPELICAN-42'),
        id: 'queued-shot',
        queuedAt: '2026-10-10T00:00:00Z',
        phase: 'planning' as const,
        deliveredViaNative: false,
        nativeDeliveryState: 'pending' as const,
        images: [image],
        attachedInputs: [{ kind: 'image' as const, path: image.path }],
      };
      const run = await plan({
        script: [makePlanProposal()],
        state: (state) => ({ ...state, messageQueue: [message] }),
        attachments: message.images,
        planner: { capabilities: { ...makePlanner().capabilities, supportsImages } },
      });

      expect(run.prompts[0]).toContain(message.text);
      expect(run.contexts[0]?.images).toEqual(supportsImages ? message.images : undefined);
      if (!supportsImages) expect(run.prompts[0]).not.toContain(image.path);
      expect(run.events.filter((event) => event.type === 'planner_attachments_dropped')).toEqual(
        supportsImages ? [] : [expect.objectContaining({ count: 1 })],
      );
      expect(loadState(run)?.messageQueue[0]?.images).toEqual(message.images);
    },
  );

  it.each([true, false])(
    'gates a planner reply image through a repaired call for vision=%s',
    async (supportsImages) => {
      const image = screenshot('reply');
      const message = {
        ...plainUserMessage('Keep the answer for [image:reply]'),
        images: [image],
        attachedInputs: [{ kind: 'image' as const, path: image.path }],
      };
      const run = await plan({
        script: [questions(1), 'not json', makePlanProposal()],
        planner: { capabilities: { ...makePlanner().capabilities, supportsImages } },
        callbacks: { onPlannerReply: async () => message },
      });
      expect(run.result.disposition).toBe('ready-for-tasks');
      expect(run.contexts).toHaveLength(2);
      expect(run.contexts[1]?.images).toEqual(supportsImages ? message.images : undefined);
      expect(run.prompts).toHaveLength(3);
      expect(run.prompts[1]).toContain(message.text);
      expect(run.prompts[2]).toContain(message.text);
      expect(run.events.filter((event) => event.type === 'planner_attachments_dropped')).toEqual(
        supportsImages ? [] : [expect.objectContaining({ count: 1 })],
      );
    },
  );

  it('delivers an attached file in a planner reply and records compact text once', async () => {
    let message = plainUserMessage('');
    const run = await plan({
      script: [questions(1), makePlanProposal()],
      setup: (projectDir) => {
        message = attachedMessage(projectDir);
      },
      callbacks: { onPlannerReply: async () => message },
    });
    expect(run.prompts[1]).toContain(message.text);
    expect(run.result.state.userAnswers?.[0]?.answer).toBe(message.text);
    expect(loadState(run)?.resumeUserMessages?.[0]).toMatchObject({ answerIndex: 0 });
    expect(loadState(run)?.resumeUserMessages?.[0]).not.toHaveProperty('text');
    await expectCompactMessage(run, run.events, message);
    await expectResumedMessage(run, message);
  });

  it('delivers an attached file in a plan revision and publishes the correction once', async () => {
    let message = plainUserMessage('');
    let revised = false;
    const run = await plan({
      script: [makePlanProposal(), makePlanProposal()],
      setup: (projectDir) => {
        message = attachedMessage(projectDir);
      },
      callbacks: {
        onApprovalNeeded: async () => {
          if (revised) return { approved: true };
          revised = true;
          return { approved: false, action: 'revise', message };
        },
      },
    });
    expect(run.prompts[1]).toContain('PELICAN-42');
    expect(run.events.find((event) => event.type === 'plan_regenerated')).toMatchObject({
      comment: message.displayText,
    });
    await expectCompactMessage(run, run.events, message);
    await expectResumedMessage(run, message);
  });

  it('passes the same steering port to opening, answer, and repair calls', async () => {
    const steering = createSteeringPort();
    const run = await plan({
      script: [questions(1), uncoveredPlan, makePlanProposal()],
      callbacks: { onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('')) },
      steering,
    });

    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(run.contexts).toHaveLength(3);
    for (const ctx of run.contexts) expect(ctx.callbacks.steering).toBe(steering);
    expect(steering.current()).toBeNull();
  });

  it('hands the rebuilt transcript to the first call only', async () => {
    const messages = [{ role: 'user' as const, content: 'Earlier: keep the public API' }];
    const run = await plan({
      script: [questions(1), makePlanProposal()],
      callbacks: { onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('')) },
      resumeHolder: { messages },
    });

    expect(run.contexts.map((ctx) => ctx.priorMessages)).toEqual([messages, undefined]);
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  it('rebuilds structured attached answers when the native planner session expires', async () => {
    let message = plainUserMessage('');
    const run = await plan({
      script: [questions(1), sessionResumeExpiredError('native-1', 'Expired'), makePlanProposal()],
      setup: (projectDir) => {
        const attached = attachedMessage(projectDir);
        message = {
          ...attached,
          displayText: `1. Round 1: which module?\n${attached.displayText}\n\n2. Round 1: which style?\nterse`,
          text: `1. Round 1: which module?\n${attached.text}\n\n2. Round 1: which style?\nterse`,
        };
      },
      callbacks: {
        onPlannerReply: async () => ({
          message,
          qa: [
            {
              question: 'Round 1: which module?',
              answer: message.displayText.split('\n')[1] ?? '',
            },
            { question: 'Round 1: which style?', answer: 'terse' },
          ],
        }),
      },
      planner: {
        capabilities: { ...makePlanner().capabilities, supportsSessionResume: true },
      },
      state: (state) => ({ ...state, plannerSessionId: 'native-1' }),
    });

    const sent = [
      ...(run.contexts[2]?.priorMessages ?? []).map(({ content }) => content),
      run.prompts[2],
    ].join('\n');
    expect(sent.split(message.text)).toHaveLength(2);
    await expectCompactMessage(run, run.events, message);
    await expectResumedMessage(run, message);
  });

  it('asks again on a fresh session with the whole conversation when the thread expired', async () => {
    const run = await plan({
      script: [
        questions(1),
        sessionResumeExpiredError('native-1', 'No conversation found with session ID native-1'),
        makePlanProposal(),
      ],
      callbacks: { onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('')) },
      planner: {
        capabilities: { ...makePlanner().capabilities, supportsSessionResume: true },
      },
      state: (state) => ({ ...state, plannerSessionId: 'native-1' }),
    });

    // On the thread the answers go alone; the fresh session reads the prompt and the round again.
    expect(run.prompts[1]).not.toContain('# Plan the change');
    expect(run.prompts[2]).toContain('# Plan the change');
    expect(run.prompts[2]).toContain('Round 1: which module?');
    expect(run.events).toContainEqual(
      expect.objectContaining({
        type: 'debug',
        code: 'planner_session_expired',
        message: expect.stringMatching(/^Planner session expired/),
      }),
    );
    expect(run.events.filter((event) => event.type === 'warning')).toEqual([]);
    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(run.result.state.plannerSessionId ?? null).toBeNull();
  });
});

describe('a planner that reads no files of its own', () => {
  const ROOMY_CONTEXT = {
    contextKey: 'ollama@local',
    selectionId: 'qwen2.5',
    observedAt: 0,
    applicationContextTokens: 64_000,
    budgetSource: 'configured' as const,
    loadState: 'unknown' as const,
  };
  const writeHello = (projectDir: string) => {
    mkdirSync(join(projectDir, 'src'), { recursive: true });
    writeFileSync(join(projectDir, 'src', 'hello.ts'), 'export const HELLO_SENTINEL = 1;\n');
  };

  it('carries the current source of the files the request names in its first prompt', async () => {
    const run = await plan({
      script: [makePlanProposal()],
      planner: { resolvePlanningContext: async () => ROOMY_CONTEXT },
      feature: 'Modify `src/hello.ts` so it greets people by name.',
      setup: writeHello,
    });

    expect(run.prompts).toHaveLength(1);
    expect(run.prompts[0]).toContain('export const HELLO_SENTINEL = 1;');
    expect(run.prompts[0]).toContain('src/hello.ts — whole file, sha256');
    expect(run.prompts[0]).toContain('no filesystem, shell or search tool');
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  it('gives the API planner its instructions and named source without ranked file context', async () => {
    const run = await plan({
      script: [makePlanProposal()],
      config: makeConfig(),
      planner: { resolvePlanningContext: async () => ROOMY_CONTEXT },
      feature: 'Modify `src/hello.ts` so it greets people by name.',
      setup: (projectDir) => {
        writeHello(projectDir);
        writeFileSync(join(projectDir, 'AGENTS.md'), 'Use the project greeting style.\n');
        writeFileSync(
          join(projectDir, 'src', 'unrequested.ts'),
          'export function unrequested(): string {\n  return "UNREQUESTED_BODY";\n}\n',
        );
      },
    });

    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(run.prompts[0]).toContain('Use the project greeting style.');
    expect(run.prompts[0]).toContain('export const HELLO_SENTINEL = 1;');
    expect.soft(run.prompts[0]).not.toContain('## Repository Map');
    expect(run.prompts[0]).not.toContain('UNREQUESTED_BODY');
  });

  it('gives a planner that reads the project itself the README without a repository map', async () => {
    const run = await plan({
      script: [makePlanProposal()],
      config: makeConfig(),
      feature: 'Modify `src/hello.ts` so it greets people by name.',
      setup: (projectDir) => {
        writeHello(projectDir);
        writeFileSync(join(projectDir, 'README.md'), 'Use the project greeting style.\n');
      },
    });

    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(run.prompts[0]).toContain('Use the project greeting style.');
    expect(run.prompts[0]).not.toContain('## Repository Map');
  });

  it('leaves a planner that reads the project itself to read it', async () => {
    const run = await plan({
      script: [makePlanProposal()],
      feature: 'Modify `src/hello.ts` so it greets people by name.',
      setup: writeHello,
    });

    expect(run.prompts[0]).not.toContain('HELLO_SENTINEL');
  });

  it('admits later turns with a large required source file', async () => {
    const context = { ...ROOMY_CONTEXT, applicationContextTokens: 16_000 };
    const source = `export const greeting = '${'x'.repeat(28_000)}';\n`;
    const run = await plan({
      script: [questions(1), uncoveredPlan, 'not json', makePlanProposal()],
      callbacks: { onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('')) },
      planner: { resolvePlanningContext: async () => context },
      feature: 'Modify `greeting.ts` so it greets people by name.',
      setup: (projectDir) => writeFileSync(join(projectDir, 'greeting.ts'), source),
    });

    expect(run.prompts).toHaveLength(4);
    expect(run.prompts[0]).toContain(source);
    for (const prompt of run.prompts) {
      const measured = measureApiBudget({
        context,
        messages: [{ role: 'user', content: prompt }],
        role: 'plan',
      });
      expect(measured.kind).toBe('fits');
    }
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  const pathNotices = (events: readonly { type: string }[]) =>
    events.filter(
      (event): event is { type: 'warning'; message: string } =>
        event.type === 'warning' &&
        String((event as { message?: unknown }).message).includes('cannot open'),
    );

  it('names every absolute path it cannot open in one warning before the first call', async () => {
    let brief = '';
    let notes = '';
    const run = await plan({
      script: [questions(1), makePlanProposal()],
      callbacks: { onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('')) },
      planner: { resolvePlanningContext: async () => ROOMY_CONTEXT },
      setup: (projectDir) => {
        mkdirSync(join(projectDir, 'notes'), { recursive: true });
        writeFileSync(join(projectDir, 'notes', 'brief.md'), 'PELICAN-42\n');
        brief = join(projectDir, 'notes', 'brief.md');
        notes = join(projectDir, 'notes');
      },
      get feature() {
        return `Plan from ${brief}, and read ${notes}/ too.`;
      },
    });

    const notices = pathNotices(run.events);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.message).toBe(
      `The plan seat reads no files, so it cannot open ${brief}, ${notes}/. Put @ before a file path to attach its text.`,
    );
    expect(run.prompts).toHaveLength(2);
    expect(run.prompts[0]).not.toContain('PELICAN-42');
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  it('says nothing about a slash route that names no file or folder', async () => {
    const run = await plan({
      script: [makePlanProposal()],
      planner: { resolvePlanningContext: async () => ROOMY_CONTEXT },
      feature: 'Rate-limit /api/users and /v1/login/refresh.',
    });

    expect(pathNotices(run.events)).toEqual([]);
  });

  it.each(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'ELOOP', 'EACCES', 'EPERM'])(
    'does not name a path whose metadata check fails with %s',
    async (code) => {
      statFailure.code = code;
      const run = await plan({
        script: [makePlanProposal()],
        planner: { resolvePlanningContext: async () => ROOMY_CONTEXT },
        feature: 'Read /path-check/brief.md.',
      });

      expect(pathNotices(run.events)).toEqual([]);
      expect(run.result.disposition).toBe('ready-for-tasks');
    },
  );

  it('propagates a metadata EIO failure to the planning error boundary before any call', async () => {
    statFailure.code = 'EIO';
    const run = await plan({
      script: [makePlanProposal()],
      planner: { resolvePlanningContext: async () => ROOMY_CONTEXT },
      feature: 'Read /path-check/brief.md.',
    });

    expect(run.prompts).toEqual([]);
    expect(pathNotices(run.events)).toEqual([]);
    expect(run.result).toMatchObject({ disposition: 'terminal', outcome: 'halted' });
    expect(run.events).toContainEqual(
      expect.objectContaining({
        type: 'error',
        message: 'Planning failed: cannot stat /path-check/brief.md',
      }),
    );
  });

  it('says nothing when the plan seat reads the path with its own tools', async () => {
    let brief = '';
    const run = await plan({
      script: [makePlanProposal()],
      setup: (projectDir) => {
        writeFileSync(join(projectDir, 'brief.md'), 'PELICAN-42\n');
        brief = join(projectDir, 'brief.md');
      },
      get feature() {
        return `Plan the change in ${brief}.`;
      },
    });

    expect(pathNotices(run.events)).toEqual([]);
  });

  it('plans with an observed 2,200-token context when no Prompt budget is set', async () => {
    const run = await plan({
      script: [makePlanProposal()],
      planner: {
        resolvePlanningContext: async () => ({
          ...ROOMY_CONTEXT,
          applicationContextTokens: 2_200,
          activeContextTokens: 2_200,
          budgetSource: 'observed-active' as const,
        }),
      },
      feature: 'Modify `src/hello.ts` so it greets people by name.',
      setup: writeHello,
    });

    expect(run.prompts).toHaveLength(1);
    expect(run.prompts[0]).toContain('export const HELLO_SENTINEL = 1;');
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  it('halts before any call when the named source does not fit the model', async () => {
    const run = await plan({
      script: [makePlanProposal()],
      planner: {
        resolvePlanningContext: async () => ({
          ...ROOMY_CONTEXT,
          applicationContextTokens: 2_200,
          configuredContextTokens: 2_200,
        }),
      },
      feature: 'Modify `src/hello.ts` so it greets people by name.',
      setup: writeHello,
    });

    expect(run.prompts).toEqual([]);
    expect(run.result).toMatchObject({ disposition: 'terminal', outcome: 'halted' });
    expect(run.result.state.pendingRecovery?.facts?.apiContextCode).toBe('insufficient-context');
    expect(run.result.state.pendingRecovery?.details).toContain(
      'Pick a plan seat with a larger context in /crew plan, then choose Try again.',
    );
  });
});

describe('the planning session on the live path', () => {
  it('asks the questions, takes every default on ⏎, and reaches the plan approval', async () => {
    const onPlannerReply = vi.fn().mockResolvedValue(plainUserMessage(''));
    const run = await plan({
      script: [questions(1), makePlanProposal()],
      callbacks: { onPlannerReply },
    });

    expect(onPlannerReply).toHaveBeenCalledTimes(1);
    expect(onPlannerReply.mock.calls[0]?.[0]).toMatchObject({
      call: 'plan',
      questions: [
        { id: 'q1a', type: 'input', default: 'src/a.ts' },
        { id: 'q1b', type: 'choice', options: ['terse', 'verbose'], default: 'terse' },
      ],
    });
    expect(run.prompts[1]).toContain('Round 1: which module?\nsrc/a.ts');
    expect(run.prompts[1]).toContain('Round 1: which style?\nterse');
    expect(run.onApprovalNeeded).toHaveBeenCalledWith(
      'plan',
      expect.stringMatching(/plan\.md$/),
      [],
    );
    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(run.result.state.phase).toBe('implementing');
    expect(run.result.state.pendingPlannerConversation).toBeUndefined();
    expect(run.result.state.userAnswers).toEqual([
      {
        reply: expect.stringContaining('Round 1: which module?'),
        answer: expect.stringContaining('src/a.ts'),
      },
    ]);
    expect(loadState(run)?.userAnswers).toEqual(run.result.state.userAnswers);
    expect(run.result.state.plan?.summary).toBe('Greet people by name');
    expect(run.result.state.tasks.map((task) => task.suggestedFiles[0])).toEqual(['src/hello.ts']);
    expect(parsePlanJson(readSpecFileOrEmpty(run, PLAN_JSON_FILE))).toEqual({
      plan: makePlanProposal(),
    });
  });

  it('keeps a typed reply in the session log and hands it to the next planning call', async () => {
    const run = await plan({
      script: [questions(1), makePlanProposal()],
      callbacks: {
        onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('use-jwt-for-auth')),
      },
    });

    const log = readFileSync(
      join(sessionDir(run.projectDir, run.sessionId), SESSION_LOG_FILE),
      'utf8',
    );
    expect(log).toContain('use-jwt-for-auth');
    expect(run.prompts[0]).not.toContain('use-jwt-for-auth');
    expect(run.prompts[1]).toContain('use-jwt-for-auth');
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  it.each([
    ['an uncovered criterion', uncoveredPlan, 'uncovered-criterion'],
    [
      'a criterion without a check',
      makePlanProposal({ criteria: [{ id: 'C1', text: 'A name gets a greeting', checkIds: [] }] }),
      'criterion-without-check',
    ],
    [
      'a dependency cycle',
      makePlanProposal({
        tasks: [
          makeTaskSpec({ id: 'T001', dependsOn: ['T002'] }),
          makeTaskSpec({
            id: 'T002',
            dependsOn: ['T001'],
            checks: [{ id: 'K2', kind: 'test', value: 'src/b.test.ts' }],
            suggestedFiles: ['src/b.ts'],
          }),
        ],
      }),
      'dependency-cycle',
    ],
    [
      'a duplicate check id',
      makePlanProposal({
        tasks: [
          makeTaskSpec({ id: 'T001' }),
          makeTaskSpec({ id: 'T002', suggestedFiles: ['src/b.ts'] }),
        ],
      }),
      'duplicate-check-id',
    ],
    [
      'a task over the context of the implementer',
      makePlanProposal({ tasks: [makeTaskSpec({ contextFiles: ['src/big.ts'] })] }),
      'context-overflow',
    ],
    [
      'a directory as a context file',
      makePlanProposal({ tasks: [makeTaskSpec({ contextFiles: ['src'] })] }),
      'path-not-file',
    ],
    [
      'a directory as a suggested file',
      makePlanProposal({ tasks: [makeTaskSpec({ suggestedFiles: ['src'] })] }),
      'path-not-file',
    ],
    [
      'a context file that does not exist',
      makePlanProposal({ tasks: [makeTaskSpec({ contextFiles: ['src/gone.ts'] })] }),
      'missing-context-file',
    ],
    [
      'a protected operation that asks for nothing',
      makePlanProposal({
        tasks: [
          makeTaskSpec({ protectedOperations: [{ path: 'src/hello.ts', operation: 'write' }] }),
        ],
      }),
      'unprotected-operation',
    ],
  ] as const)(
    'sends a plan with %s back once and approves the corrected plan',
    async (_label, invalid, code) => {
      const run = await plan({
        script: [invalid, makePlanProposal()],
        config: makeConfig({
          implementer: { contextLength: 8192 },
        }),
        setup: (projectDir) => {
          mkdirSync(join(projectDir, 'src'), { recursive: true });
          writeFileSync(join(projectDir, 'src', 'big.ts'), 'export const x = 1;\n'.repeat(2500));
        },
      });

      expect(run.prompts).toHaveLength(2);
      expect(run.prompts[1]).toContain(`- ${code}: `);
      expect(sendBackWarnings(run.events)).toEqual([]);
      expect(run.sendBacks()).toEqual([
        expect.objectContaining({
          message: expect.stringMatching(
            /^The plan failed \d+ checks?\. It goes back to the planner once to fix (it|them):\n- .+$/s,
          ),
        }),
      ]);
      expect(run.onApprovalNeeded).toHaveBeenCalledTimes(1);
      expect(run.result.disposition).toBe('ready-for-tasks');
    },
  );

  it('sends a failed plan back with no warning row, writes the send-back to the debug log, and reports the pass', async () => {
    const run = await plan({ script: [uncoveredPlan, makePlanProposal()] });

    expect(run.events.filter((event) => event.type === 'warning')).toEqual([]);
    expect(run.sendBacks()).toEqual([
      expect.objectContaining({
        message:
          'The plan failed 1 check. It goes back to the planner once to fix it:\n- Criterion C2 is served by no task.',
      }),
    ]);
    expect(run.events).toContainEqual(
      expect.objectContaining({ type: 'info', message: 'The revised plan passes its checks.' }),
    );
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  it('reports one pass after the repaired plan passes its checks', async () => {
    const run = await plan({ script: [uncoveredPlan, makePlanProposal()] });
    const passes = run.events.filter(
      (event) => event.type === 'info' && event.message === 'The revised plan passes its checks.',
    );
    expect(passes).toEqual([
      {
        type: 'info',
        ts: expect.any(Number),
        phase: 'planning',
        message: 'The revised plan passes its checks.',
      },
    ]);
  });

  it.each([
    { name: 'an initial pass', script: [makePlanProposal()] },
    { name: 'a failed retry', script: [uncoveredPlan, uncoveredPlan] },
  ])('does not report a repair pass for $name', async ({ script }) => {
    const run = await plan({ script });
    expect(
      run.events.filter(
        (event) =>
          (event.type === 'info' && event.message === 'The revised plan passes its checks.') ||
          (event.type === 'planner_text' && event.text === 'The revised plan passes its checks.'),
      ),
    ).toEqual([]);
  });

  it('states the reason of one failing check in the debug log, without its code', async () => {
    const run = await plan({ script: [uncoveredPlan, makePlanProposal()] });

    expect(sendBackWarnings(run.events)).toEqual([]);
    const [sendBack] = run.sendBacks();
    expect(sendBack).toEqual({
      message:
        'The plan failed 1 check. It goes back to the planner once to fix it:\n- Criterion C2 is served by no task.',
    });
    expect(JSON.stringify(sendBack)).not.toContain('uncovered-criterion');
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  it('lists all three failed checks in the debug log when three checks fail', async () => {
    const threeErrorsPlan = makePlanProposal({
      criteria: [
        { id: 'C1', text: 'A name gets a greeting', checkIds: [] },
        { id: 'C2', text: 'An empty name is refused', checkIds: [] },
        { id: 'C3', text: 'Special characters handled', checkIds: [] },
      ],
      tasks: [makeTaskSpec({ criteria: ['C1', 'C2', 'C3'] })],
    });
    const run = await plan({ script: [threeErrorsPlan, makePlanProposal()] });

    expect(sendBackWarnings(run.events)).toEqual([]);
    expect(run.sendBacks()).toEqual([
      {
        message: [
          'The plan failed 3 checks. It goes back to the planner once to fix them:',
          '- Criterion C1 names no check that verifies it.',
          '- Criterion C2 names no check that verifies it.',
          '- Criterion C3 names no check that verifies it.',
        ].join('\n'),
      },
    ]);
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  it('halts on a second plan that fails its checks and never opens the approval', async () => {
    const run = await plan({ script: [uncoveredPlan, uncoveredPlan] });

    expect(run.onApprovalNeeded).not.toHaveBeenCalled();
    expect(run.result).toMatchObject({ disposition: 'terminal', outcome: 'halted' });
    expect(run.result.state.pendingRecovery).toMatchObject({
      reason: 'plan-checks-failed',
      details: ['Criterion C2 is served by no task.'],
    });
  });

  it('reaches the plan card with a task over the old 32768 guess when no Prompt budget is set', async () => {
    const run = await plan({
      script: [makePlanProposal(), makePlanProposal()],
      config: makeConfig({
        implementer: { kind: 'shell', command: 'gen', model: 'gen' },
      }),
      setup: (projectDir) => {
        mkdirSync(join(projectDir, 'src'), { recursive: true });
        writeFileSync(
          join(projectDir, 'src', 'hello.ts'),
          'export const value = compute(input);\n'.repeat(Math.floor((120 * 1024) / 37)),
        );
      },
    });

    expect(run.prompts).toHaveLength(1);
    expect(run.sendBacks()).toEqual([]);
    expect(run.onApprovalNeeded).toHaveBeenCalledTimes(1);
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  it('sends render checks back once while validation.render is unset, then names them on the card', async () => {
    const renderPlan = makePlanProposal({
      checks: [{ id: 'K-render', kind: 'render', value: 'overlay-picker' }],
      criteria: [{ id: 'C1', text: 'A name gets a greeting', checkIds: ['K1', 'K-render'] }],
    });
    const run = await plan({ script: [renderPlan, renderPlan] });

    expect(run.prompts[1]).toContain(
      'Render check K-render needs validation.render, which is not set; drop it or ask the user.',
    );
    expect(run.onApprovalNeeded).toHaveBeenCalledTimes(1);
    expect(run.result.disposition).toBe('ready-for-tasks');
    const card = readFileSync(join(sessionDir(run.projectDir, run.sessionId), 'plan.md'), 'utf8');
    expect(card).toContain('## Before you approve');
    expect(card).toContain('K-render');
    expect(card).toContain('validation.render');
    expect(
      run.events.filter(
        (event) =>
          (event.type === 'info' && event.message === 'The revised plan passes its checks.') ||
          (event.type === 'planner_text' && event.text === 'The revised plan passes its checks.'),
      ),
    ).toEqual([]);
  });

  it('takes render checks without a word when validation.render is set', async () => {
    const renderPlan = makePlanProposal({
      checks: [{ id: 'K-render', kind: 'render', value: 'overlay-picker' }],
      criteria: [{ id: 'C1', text: 'A name gets a greeting', checkIds: ['K1', 'K-render'] }],
    });
    const run = await plan({
      script: [renderPlan],
      config: makeConfig({
        validation: { render: 'npm run tui-shots -- --scenario {id} --output {out}' },
      }),
    });

    expect(run.prompts).toHaveLength(1);
    const card = readFileSync(join(sessionDir(run.projectDir, run.sessionId), 'plan.md'), 'utf8');
    expect(card).not.toContain('## Before you approve');
  });

  it('asks nothing more after Decide for me: the planner hears no round remains and a later round takes its defaults', async () => {
    const onPlannerReply = vi.fn().mockResolvedValue({
      message: plainUserMessage('1. Round 1: which module?\nsrc/a.ts'),
      qa: [{ question: 'Round 1: which module?', answer: 'src/a.ts' }],
      decideForMe: true,
    });
    const run = await plan({
      script: [questions(1), questions(2), makePlanProposal()],
      callbacks: { onPlannerReply },
    });

    expect(onPlannerReply).toHaveBeenCalledTimes(1);
    expect(run.prompts[1]).toContain('No question round remains');
    expect(run.prompts[2]).toContain('Round 2: which module?\nsrc/a.ts');
    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(run.result.state.decideForMe).toBe(true);
    expect(loadState(run)?.decideForMe).toBe(true);
    expect(
      run.events.filter(
        (event) =>
          event.type === 'info' &&
          event.message === 'Decide for me · the run decides the rest itself',
      ),
    ).toHaveLength(1);
  });

  it('asks nothing on a run where the user already chose Decide for me', async () => {
    const onPlannerReply = vi.fn();
    const run = await plan({
      script: [questions(1), makePlanProposal()],
      callbacks: { onPlannerReply },
      state: (state) => transition(state, { type: 'DECIDE_FOR_ME' }),
    });

    expect(onPlannerReply).not.toHaveBeenCalled();
    expect(run.prompts[1]).toContain('Round 1: which style?\nterse');
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  it('halts on a third round of questions and keeps the answered rounds', async () => {
    const run = await plan({
      script: [questions(1), questions(2), questions(3)],
      callbacks: { onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('')) },
    });

    expect(run.result).toMatchObject({ disposition: 'terminal', outcome: 'halted' });
    expect(run.result.state.pendingRecovery?.reason).toBe('plan-questions-exhausted');
    expect(run.result.state.pendingPlannerConversation?.answers).toHaveLength(2);
  });

  it.each([
    ['retry-same-worker', undefined],
    ['revise', 'Keep it in one module'],
  ] as const)(
    'tells the planner no question round remains when a run halted at a third round continues (%s)',
    async (action, comment) => {
      const first = await plan({
        script: [questions(1), questions(2), questions(3)],
        callbacks: { onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('')) },
      });
      expect(first.result.state.pendingRecovery?.reason).toBe('plan-questions-exhausted');
      const saved = loadState(first);
      if (saved === null) throw new Error('state not saved');
      const applied = await applyRecoveryAction({
        ...first,
        state: saved,
        action,
        comment: comment === undefined ? undefined : plainUserMessage(comment),
        bus: makeBusRecorder().bus,
      });
      expect(applied).toMatchObject({ ok: true, status: 'continued' });

      const typed = scriptedTypedCall([makePlanProposal()]);
      const result = await runPlanningPhase({
        wctx: {
          projectDir: first.projectDir,
          sessionId: first.sessionId,
          config: makeConfig(),
          callbacks: makeCallbacks().callbacks,
          bus: makeBusRecorder().bus,
          metadata: TEST_METADATA,
          sinks: TEST_SINKS,
        },
        planner: makePlanner({ typedCall: typed.typedCall }),
        state: applied.state,
        feature: 'greet people',
      });

      expect(typed.prompts[0]).toContain('No question round remains');
      if (comment !== undefined) expect(typed.prompts[0]).toContain(comment);
      expect(result.disposition).toBe('ready-for-tasks');
    },
  );

  it('halts on an answer that twice fails the typed contract', async () => {
    const run = await plan({ script: ['not json', 'still not json'] });

    expect(run.result).toMatchObject({ disposition: 'terminal', outcome: 'halted' });
    expect(run.result.state.pendingRecovery?.reason).toBe('seat-protocol-error');
    expect(run.result.state.pendingRecovery?.message).toBe(
      'The planner seat answer did not match its contract after 2 attempts.',
    );
    expect(run.result.state.pendingRecovery?.details).toEqual([
      'No JSON object found in the answer.',
    ]);
    expect(run.events.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({
        type: 'error',
        phase: 'planning',
        message:
          'The planner seat answer did not match its contract after 2 attempts. No JSON object found in the answer.',
      }),
    ]);
  });

  it('records the plan validation block as the discovered validation', async () => {
    const run = await plan({
      script: [
        makePlanProposal({
          validation: {
            language: 'typescript',
            test: 'npx vitest run',
            testPattern: '*.test.ts',
          },
        }),
      ],
    });

    expect(run.result.state.discoveredValidation).toEqual({
      language: 'typescript',
      testCommand: 'npx vitest run',
      testPattern: '*.test.ts',
    });
  });

  it('parks unanswered questions and answers them when the run continues', async () => {
    const first = await plan({ script: [questions(1)] });
    expect(first.result).toMatchObject({ disposition: 'terminal', outcome: 'input-required' });

    const saved = loadState(first);
    if (saved === null) throw new Error('state not saved');
    expect(saved.pendingPlannerConversation).toMatchObject({ call: 'plan', answered: false });

    const typed = scriptedTypedCall([makePlanProposal()]);
    const result = await runPlanningPhase({
      wctx: {
        projectDir: first.projectDir,
        sessionId: first.sessionId,
        config: makeConfig(),
        callbacks: makeCallbacks({
          onPlannerReply: vi.fn().mockResolvedValue({
            message: plainUserMessage('1. Round 1: which module?\nsrc/b.ts'),
            qa: [{ question: 'Round 1: which module?', answer: 'src/b.ts' }],
          }),
        }).callbacks,
        bus: makeBusRecorder().bus,
        metadata: TEST_METADATA,
        sinks: TEST_SINKS,
      },
      planner: makePlanner({ typedCall: typed.typedCall }),
      state: saved,
      feature: 'greet people',
    });

    expect(typed.prompts).toHaveLength(1);
    expect(typed.prompts[0]).toContain('Round 1: which module?\nsrc/b.ts');
    expect(result.disposition).toBe('ready-for-tasks');
  });

  it('runs a pending rewind as one session that carries its comment, then shows the plan card', async () => {
    const rewindPending = { target: 'plan' as const, comment: 'Split the greeting module' };
    const run = await plan({
      script: [makePlanProposal()],
      state: (state) => ({ ...state, rewindPending }),
    });

    expect(run.prompts).toHaveLength(1);
    expect(run.prompts[0]).toContain('Split the greeting module');
    expect(run.onApprovalNeeded).toHaveBeenCalledOnce();
    expect(run.onApprovalNeeded).toHaveBeenCalledWith(
      'plan',
      expect.stringMatching(/plan\.md$/),
      [],
    );
    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(loadState(run)?.rewindPending).toBeUndefined();
  });

  it('reads a plan conversation an older chain left as earlier planning and clears it', async () => {
    const onPlannerReply = vi.fn();
    const run = await plan({
      script: [makePlanProposal()],
      callbacks: { onPlannerReply },
      state: (state) => ({
        ...state,
        pendingPlannerConversation: {
          call: 'plan',
          text: 'Which store should keep the greeting?',
          questions: [],
          answers: [],
          answered: false,
        },
      }),
    });

    expect(onPlannerReply).not.toHaveBeenCalled();
    expect(run.prompts).toHaveLength(1);
    expect(run.prompts[0]).toContain('Which store should keep the greeting?');
    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(run.result.state.pendingPlannerConversation).toBeUndefined();
  });

  it('reads a steer that continues an old unanswered question as that question’s answer', async () => {
    const { projectDir, sessionId } = setupProject(dirs);
    const state: WorkflowState = {
      ...createInitialState('greet people'),
      phase: 'researching',
      mode: 'standard',
      pendingPlannerConversation: {
        call: 'research',
        text: 'Which DB should we use?',
        questions: [],
        answers: [],
        answered: false,
      },
    };
    saveState({ projectDir, sessionId }, state);
    const holder = await resumeContinuation({
      reviewNone: false,
      ref: { projectDir, sessionId },
      state,
      steer: plainUserMessage('ANSWER-ABC postgres'),
    });
    const typed = scriptedTypedCall([makePlanProposal()]);

    await runPlanningPhase({
      wctx: {
        projectDir,
        sessionId,
        config: makeConfig(),
        callbacks: makeCallbacks().callbacks,
        bus: makeBusRecorder().bus,
        metadata: TEST_METADATA,
        sinks: TEST_SINKS,
        continuation: holder,
      },
      planner: makePlanner({ typedCall: typed.typedCall }),
      state,
      feature: 'greet people',
    });

    expect(typed.prompts[0]).toContain('Which DB should we use?\n\nUser:\nANSWER-ABC postgres');
    expect(typed.prompts[0]).not.toContain('(not answered)');
    expect(typed.prompts[0]?.match(/ANSWER-ABC/g)).toHaveLength(1);
  });

  it('starts an old run that stopped inside the multi-step chain on one session with its documents', async () => {
    const { projectDir, sessionId } = setupProject(dirs);
    const { writeSpecFile } = await import('../../../core/sessions/spec-files.js');
    writeSpecFile({ projectDir, sessionId }, 'research.md', '# Research\n\nOld findings', null);
    const typed = scriptedTypedCall([makePlanProposal({ tasks: [makeTaskSpec()] })]);
    const state: WorkflowState = {
      ...createInitialState('greet people'),
      phase: 'reviewing-spec',
      mode: 'standard',
    };
    saveState({ projectDir, sessionId }, state);

    const result = await runPlanningPhase({
      wctx: {
        projectDir,
        sessionId,
        config: makeConfig(),
        callbacks: makeCallbacks().callbacks,
        bus: makeBusRecorder().bus,
        metadata: TEST_METADATA,
        sinks: TEST_SINKS,
      },
      planner: makePlanner({ typedCall: typed.typedCall }),
      state,
      feature: 'greet people',
    });

    expect(typed.prompts[0]).toContain('Old findings');
    expect(result.disposition).toBe('ready-for-tasks');
  });
});

describe('the plan card', () => {
  it('sends typed text back to the same session with the plan, then shows the card again', async () => {
    const onApprovalNeeded = vi
      .fn()
      .mockResolvedValueOnce({
        approved: false,
        action: 'revise',
        message: plainUserMessage('Greet in Polish'),
      })
      .mockResolvedValue({ approved: true });
    const run = await plan({
      script: [makePlanProposal(), makePlanProposal({ summary: 'Greet people in Polish' })],
      callbacks: { onApprovalNeeded },
    });

    expect(run.prompts).toHaveLength(2);
    expect(run.prompts[1]).toContain('Greet in Polish');
    expect(run.prompts[1]).toContain('"summary": "Greet people by name"');
    expect(onApprovalNeeded).toHaveBeenCalledTimes(2);
    expect(run.events.some((event) => JSON.stringify(event).includes('Regenerating'))).toBe(false);
    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(run.result.state.plan?.summary).toBe('Greet people in Polish');
  });

  it('keeps the correction on every later call of a planner without a session', async () => {
    const onApprovalNeeded = vi
      .fn()
      .mockResolvedValueOnce({
        approved: false,
        action: 'revise',
        message: plainUserMessage('Greet in Polish'),
      })
      .mockResolvedValue({ approved: true });
    const run = await plan({
      script: [
        makePlanProposal(),
        questions(1),
        makePlanProposal({ summary: 'Greet people in Polish' }),
      ],
      callbacks: {
        onApprovalNeeded,
        onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('')),
      },
    });

    expect(run.prompts).toHaveLength(3);
    expect(run.prompts[2]).toContain('Greet in Polish');
    expect(run.prompts[2]).toContain('"summary": "Greet people by name"');
    expect(run.prompts[2]?.match(/Greet in Polish/g)).toHaveLength(1);
    expect(run.result.state.plan?.summary).toBe('Greet people in Polish');
  });

  it('keeps the correction across a stop at the questions it led to', async () => {
    const first = await plan({
      script: [makePlanProposal(), questions(1)],
      callbacks: {
        onApprovalNeeded: vi.fn().mockResolvedValueOnce({
          approved: false,
          action: 'revise',
          message: plainUserMessage('Greet in Polish'),
        }),
      },
    });
    expect(first.result).toMatchObject({ disposition: 'terminal', outcome: 'input-required' });
    const saved = loadState(first);
    if (saved === null) throw new Error('state not saved');

    const typed = scriptedTypedCall([questions(2), makePlanProposal()]);
    await runPlanningPhase({
      wctx: {
        projectDir: first.projectDir,
        sessionId: first.sessionId,
        config: makeConfig(),
        callbacks: makeCallbacks({
          onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('')),
          onApprovalNeeded: vi.fn().mockResolvedValue({ approved: true }),
        }).callbacks,
        bus: makeBusRecorder().bus,
        metadata: TEST_METADATA,
        sinks: TEST_SINKS,
      },
      planner: makePlanner({ typedCall: typed.typedCall }),
      state: saved,
      feature: 'greet people',
    });

    expect(typed.prompts).toHaveLength(2);
    expect(typed.prompts[0]).toContain('Greet in Polish');
    expect(typed.prompts[1]).toContain('Greet in Polish');
  });

  async function continuePlanning(
    first: { projectDir: string; sessionId: string },
    script: Array<PlanResult | string | Error>,
    steer?: ReturnType<typeof plainUserMessage>,
    seat: {
      supportsImages?: boolean;
      replacement?: boolean;
      retry?: boolean;
      answer?: ReturnType<typeof plainUserMessage>;
    } = {},
  ) {
    const saved = loadState(first);
    if (saved === null) throw new Error('state not saved');
    const holder = await resumeContinuation({ reviewNone: false, ref: first, state: saved, steer });
    const { bus, events } = makeBusRecorder();
    const config = makeConfig(
      seat.replacement
        ? {
            planner: seat.supportsImages
              ? { kind: 'cli', tool: 'codex' }
              : { kind: 'shell', command: 'node' },
          }
        : undefined,
    );
    let state = saved;
    if (seat.retry) {
      const applied = await applyRecoveryAction({
        ...first,
        state,
        bus,
        action: 'retry-same-worker',
      });
      if (!applied.ok) throw new Error('The planning recovery did not allow Retry');
      state = applied.state;
    } else if (saved.pendingRecovery) {
      state = transition(saved, { type: 'RESOLVE_PENDING_RECOVERY' });
    }
    if (state.interruptedStep !== undefined) state = transition(state, { type: 'RESUME_STEP' });
    saveState(first, state);
    const typed = scriptedTypedCall(script);
    const result = await runPlanningPhase({
      wctx: {
        projectDir: first.projectDir,
        sessionId: first.sessionId,
        config,
        callbacks: makeCallbacks({
          onApprovalNeeded: vi.fn().mockResolvedValue({ approved: true }),
          ...(seat.answer !== undefined && { onPlannerReply: async () => seat.answer }),
        }).callbacks,
        bus,
        metadata: TEST_METADATA,
        sinks: TEST_SINKS,
        continuation: holder,
      },
      planner: makePlanner({
        typedCall: typed.typedCall,
        capabilities: { ...vision, supportsImages: seat.supportsImages ?? false },
      }),
      state,
      feature: 'greet people',
    });
    return { result, prompts: typed.prompts, contexts: typed.contexts, events };
  }

  it.each([
    { source: 'queued', count: 1, receiving: 'same', resume: 'retry' },
    { source: 'queued', count: 2, receiving: 'replacement', resume: 'cold' },
    { source: 'direct', count: 1, receiving: 'replacement', resume: 'cold' },
    { source: 'direct', count: 2, receiving: 'same', resume: 'retry' },
    { source: 'queued', count: 2, receiving: 'text-only', resume: 'retry' },
    { source: 'direct', count: 2, receiving: 'same', resume: 'steer' },
  ] as const)(
    'restores $count $source correction images on $resume and its clarification with a $receiving seat',
    async ({ source, count, receiving, resume }) => {
      const ref = { projectDir: '', sessionId: 'sess-planning' };
      const images: Attachment[] = [];
      const words = 'Use the layout in the correction.';
      const onApprovalNeeded = vi.fn().mockImplementationOnce(async () => {
        const message = imageMessage(words, ...images);
        if (source === 'direct') return { approved: false, action: 'revise', message };
        const state = loadState(ref);
        if (state === null) throw new Error('state not saved');
        const queued = enqueueUserMessage({
          ...ref,
          state,
          bus: makeBusRecorder().bus,
          phase: 'planning',
          message,
          reviewNone: false,
        });
        expect(queued.result).toMatchObject({ status: 'accepted' });
        return { approved: false };
      });
      const first = await plan({
        script: [makePlanProposal(), 'not json', 'still not json'],
        planner: { capabilities: vision },
        callbacks: { onApprovalNeeded },
        setup: (projectDir) => {
          ref.projectDir = projectDir;
          for (let index = 0; index < count; index += 1) {
            const path = join(projectDir, `correction-${index}.png`);
            writeFileSync(path, 'image');
            images.push(screenshot(`correction-${index}`, path));
          }
        },
      });
      expect(first.result).toMatchObject({ disposition: 'terminal', outcome: 'halted' });
      expect(first.contexts[1]?.images).toEqual(images);
      const ids = loadState(first)?.rewindPending?.messageIds;
      expect(ids).toHaveLength(1);
      expect(
        (await buildResumeContext({ ref: first })).messages.find(({ id }) =>
          ids?.includes(id ?? ''),
        )?.images,
      ).toEqual(images);
      const supportsImages = receiving !== 'text-only';
      const steerPath = join(first.projectDir, 'steer.png');
      if (resume === 'steer') writeFileSync(steerPath, 'image');
      const steer =
        resume === 'steer'
          ? imageMessage('Use this steer too.', screenshot('steer', steerPath))
          : undefined;
      const resumed = await continuePlanning(first, [questions(1), makePlanProposal()], steer, {
        supportsImages,
        answer: plainUserMessage('Use blue.'),
        replacement: receiving !== 'same',
        retry: resume === 'retry' && receiving === 'same',
      });
      const delivered = supportsImages ? [...images, ...(steer?.images ?? [])] : [];
      expect(resumed.contexts).toHaveLength(2);
      expect(resumed.contexts.map((context) => context.images ?? [])).toEqual([
        delivered,
        delivered,
      ]);
      expect(resumed.prompts[0]).toContain(words);
      expect(resumed.prompts[1]).toContain(words);
      if (!supportsImages) {
        expect(resumed.events).toContainEqual(
          expect.objectContaining({ type: 'planner_attachments_dropped', count }),
        );
        for (const { path } of images) expect(resumed.prompts[0]).not.toContain(path);
      }
      expect(loadState(first)?.rewindPending).toBeUndefined();
    },
  );

  it('replaces the saved images when the plan card receives a new correction', async () => {
    const images: Attachment[] = [];
    const onApprovalNeeded = vi
      .fn()
      .mockImplementationOnce(async () => ({
        approved: false,
        action: 'revise',
        message: imageMessage('Use the first layout.', ...images.slice(0, 2)),
      }))
      .mockImplementationOnce(async () => ({
        approved: false,
        action: 'revise',
        message: imageMessage('Use the replacement layout.', ...images.slice(2)),
      }));
    const run = await plan({
      script: [makePlanProposal(), makePlanProposal(), 'invalid', 'still invalid'],
      callbacks: { onApprovalNeeded },
      planner: { capabilities: vision },
      setup: (projectDir) => {
        for (const id of ['first', 'second', 'replacement']) {
          const path = join(projectDir, `${id}.png`);
          writeFileSync(path, 'image');
          images.push(screenshot(id, path));
        }
      },
    });
    const ids = loadState(run)?.rewindPending?.messageIds;
    expect(ids).toHaveLength(1);
    expect(
      (await buildResumeContext({ ref: run })).messages.find(({ id }) => ids?.includes(id ?? ''))
        ?.images,
    ).toEqual(images.slice(2));
    const next = await continuePlanning(run, [makePlanProposal()], undefined, {
      supportsImages: true,
    });
    expect(next.contexts[0]?.images).toEqual(images.slice(2));
    expect(next.prompts[0]).toContain('Use the replacement layout.');
    expect(next.prompts[0]).not.toContain('Use the first layout.');
    expect(loadState(run)?.rewindPending).toBeUndefined();
  });

  it.each([
    { scenario: 'one message', multiple: false, capable: true },
    { scenario: 'several messages', multiple: true, capable: true },
    { scenario: 'clarification reply', multiple: true, capable: false },
    { scenario: 'earlier drain', multiple: true, capable: false },
    { scenario: 'text-only replacement', multiple: false, capable: false },
    { scenario: 'missing image', multiple: true, capable: true },
    { scenario: 'repeated resume', multiple: true, capable: true },
  ])(
    'recovers an older queued correction with $scenario',
    async ({ scenario, multiple, capable }) => {
      let records: ReturnType<typeof queuedCorrection>[] = [];
      const literalPath = '/literal/path-the-user-typed.png';
      const first = await plan({
        script: ['not json', 'still not json'],
        setup: (projectDir) => {
          records = Array.from({ length: multiple ? 2 : 1 }, (_, index) => {
            const path = join(projectDir, `legacy-image-${index}.png`);
            if (scenario !== 'missing image' || index === 0) writeFileSync(path, 'image');
            return queuedCorrection(
              `legacy-${index}`,
              imageMessage(
                `Use ${literalPath} near the screenshot.`,
                screenshot(`legacy-${index}`, path),
              ),
            );
          });
        },
        state: (state) => {
          const drainedAt = '2026-10-10T00:01:00Z';
          const batch = records.map((record) => ({
            ...record,
            drainedAt,
            ...(scenario === 'clarification reply' && {
              origin: 'clarification' as const,
              question: 'Which layout?',
            }),
          }));
          const older = {
            ...queuedCorrection('old', imageMessage('Unrelated words.', screenshot('old'))),
            drainedAt: '2026-10-10T00:00:00Z',
          };
          return {
            ...state,
            messageQueue: scenario === 'earlier drain' ? [older, ...batch] : batch,
            rewindPending: { target: 'plan', comment: formatDrainedMessages(batch).trim() },
          };
        },
      });
      if (scenario === 'repeated resume') {
        const again = await continuePlanning(first, ['invalid', 'still invalid'], undefined, {
          supportsImages: capable,
        });
        expect(again.contexts[0]?.images?.map(({ id }) => id)).toEqual(records.map(({ id }) => id));
      }
      const resumed = await continuePlanning(first, [makePlanProposal()], undefined, {
        supportsImages: capable,
        replacement: true,
      });
      expect(resumed.prompts[0]).toContain(literalPath);
      expect(resumed.prompts[0]).not.toContain('Unrelated words.');
      for (const { images } of records)
        for (const { path } of images) {
          expect(resumed.prompts[0]).not.toContain(path);
        }
      if (scenario === 'clarification reply')
        expect(resumed.prompts[0]).toContain('Q: Which layout?');
      const delivered = !capable
        ? []
        : records
            .slice(0, scenario === 'missing image' ? 1 : records.length)
            .flatMap((record) => record.images);
      expect(resumed.contexts[0]?.images ?? []).toEqual(delivered);
      if (!capable)
        expect(resumed.events).toContainEqual(
          expect.objectContaining({ type: 'planner_attachments_dropped', count: records.length }),
        );
    },
  );

  it('reports a dropped image in a resumed steer and keeps the user text', async () => {
    const first = await plan({ script: ['not json', 'still not json'] });
    const resumeImage = screenshot('resume');
    const { path } = resumeImage;
    const message = {
      ...plainUserMessage('Use the layout from [image:resume]'),
      images: [resumeImage],
      attachedInputs: [{ kind: 'image' as const, path }],
    };
    const resumed = await continuePlanning(first, [makePlanProposal()], message);
    expect(resumed.prompts[0]).toContain(message.text);
    expect(resumed.prompts[0]).not.toContain(path);
    expect(resumed.contexts[0]?.images).toBeUndefined();
    expect(resumed.events.filter((event) => event.type === 'planner_attachments_dropped')).toEqual([
      expect.objectContaining({ count: 1 }),
    ]);
  });

  const reviseOnce = () =>
    vi.fn().mockResolvedValueOnce({
      approved: false,
      action: 'revise',
      message: plainUserMessage('Greet in Polish'),
    });

  it('keeps the correction and the plan it corrects when its replan halts and the run continues', async () => {
    const first = await plan({
      script: [makePlanProposal(), 'not json', 'still not json'],
      callbacks: { onApprovalNeeded: reviseOnce() },
    });
    expect(first.result.state.pendingRecovery?.reason).toBe('seat-protocol-error');
    expect(first.result.state.pendingRecovery?.message).toBe(
      'The planner seat answer did not match its contract after 2 attempts.',
    );
    expect(first.result.state.pendingRecovery?.details).toEqual([
      'No JSON object found in the answer.',
      CORRECTION_GOES_AGAIN,
    ]);
    expect(first.events.filter((event) => event.type === 'error')).toEqual([
      expect.objectContaining({
        type: 'error',
        phase: 'planning',
        message:
          'The planner seat answer did not match its contract after 2 attempts. No JSON object found in the answer.',
      }),
    ]);

    const next = await continuePlanning(first, [
      makePlanProposal({ summary: 'Greet people in Polish' }),
    ]);

    expect(next.prompts[0]).toContain('Greet in Polish');
    expect(next.prompts[0]).toContain('"summary": "Greet people by name"');
    expect(next.result.disposition).toBe('ready-for-tasks');
    expect(loadState(first)?.rewindPending).toBeUndefined();
  });

  it('says on a halt of the corrected plan that the correction goes again', async () => {
    const run = await plan({
      script: [makePlanProposal(), uncoveredPlan, uncoveredPlan],
      callbacks: { onApprovalNeeded: reviseOnce() },
    });

    expect(run.result).toMatchObject({ disposition: 'terminal', outcome: 'halted' });
    expect(run.result.state.pendingRecovery?.reason).toBe('plan-checks-failed');
    expect(run.result.state.pendingRecovery?.details).toEqual([
      'Criterion C2 is served by no task.',
      CORRECTION_GOES_AGAIN,
    ]);
  });

  it('takes a corrected plan with 7 gate commands and lists the reviewer checks V1 to V7', async () => {
    const gate = [
      'npm run format:check',
      'npm run typecheck',
      'npm run lint',
      'npm run test',
      'npm run test:integration',
      'npm run build',
      'npm run test:e2e',
    ];
    const onApprovalNeeded = vi
      .fn()
      .mockResolvedValueOnce({
        approved: false,
        action: 'revise',
        message: plainUserMessage('Name the 7 commands of the release gate in the project gate'),
      })
      .mockResolvedValue({ approved: true });
    const corrected = makePlanProposal({ gate });
    // An answer that fails its contract gets one repair call, which the planner answers the same way.
    const run = await plan({
      script: [makePlanProposal(), corrected, corrected],
      callbacks: { onApprovalNeeded },
    });

    expect(run.result.state.pendingRecovery?.message).toBeUndefined();
    expect(run.prompts).toHaveLength(2);
    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(run.result.state.plan?.gate).toEqual(gate);
    const checks = reviewCheckList(run.result.state.plan);
    expect(checks.map((check) => check.id)).toEqual(['V1', 'V2', 'V3', 'V4', 'V5', 'V6', 'V7']);
    expect(checks.map((check) => check.value)).toEqual(gate);
  });

  it('hands a steer to the replan a stop cut mid-call', async () => {
    const first = await plan({
      script: [makePlanProposal(), 'not json', 'still not json'],
      callbacks: { onApprovalNeeded: reviseOnce() },
    });
    const halted = loadState(first);
    if (halted === null) throw new Error('state not saved');
    saveState(
      first,
      transition(transition(halted, { type: 'RESOLVE_PENDING_RECOVERY' }), {
        type: 'INTERRUPT_STEP',
        step: { kind: 'planner', call: 'plan' },
        source: 'user',
        cut: 'mid-step',
      }),
    );

    const message = attachedMessage(first.projectDir);
    const next = await continuePlanning(first, [makePlanProposal()], message);

    expect(next.prompts[0]).toContain(message.text);
    expect(next.prompts[0]).toContain('Greet in Polish');
  });

  it('sends only the correction to a planner that keeps its session', async () => {
    const onApprovalNeeded = vi
      .fn()
      .mockResolvedValueOnce({
        approved: false,
        action: 'revise',
        message: plainUserMessage('Greet in Polish'),
      })
      .mockResolvedValue({ approved: true });
    const run = await plan({
      script: [makePlanProposal(), makePlanProposal({ summary: 'Greet people in Polish' })],
      callbacks: { onApprovalNeeded },
      planner: {
        capabilities: { ...makePlanner().capabilities, supportsSessionResume: true },
      },
      state: (state) => ({ ...state, plannerSessionId: 'native-1' }),
    });

    expect(run.prompts[1]).toContain('Greet in Polish');
    expect(run.prompts[1]).toContain('"summary": "Greet people by name"');
    expect(run.prompts[1]).not.toContain('# Plan the change');
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  const editPlanJson = (text: string) => async (_type: string, input: string) => {
    writeFileSync(join(dirname(input), PLAN_JSON_FILE), text);
    return { approved: false, action: 'edit' };
  };

  it('compiles a valid edit of plan.json and shows the card again without a planner call', async () => {
    const edited = makePlanProposal({
      summary: 'Edited by hand',
      tasks: [makeTaskSpec({ suggestedFiles: ['src/greet.ts'] })],
    });
    const onApprovalNeeded = vi
      .fn()
      .mockImplementationOnce(editPlanJson(JSON.stringify(edited)))
      .mockResolvedValue({ approved: true });
    const run = await plan({ script: [makePlanProposal()], callbacks: { onApprovalNeeded } });

    expect(run.prompts).toHaveLength(1);
    expect(onApprovalNeeded).toHaveBeenCalledTimes(2);
    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(run.result.state.plan?.summary).toBe('Edited by hand');
    expect(run.result.state.tasks.map((task) => task.suggestedFiles[0])).toEqual(['src/greet.ts']);
    expect(
      readFileSync(join(sessionDir(run.projectDir, run.sessionId), 'plan.md'), 'utf8'),
    ).toContain('Edited by hand');
  });

  it('records a changed plan when an edit changes only a brief step', async () => {
    const edited = makePlanProposal({
      tasks: [makeTaskSpec({ steps: ['Write the test', 'Add the module with its export'] })],
    });
    const onApprovalNeeded = vi
      .fn()
      .mockImplementationOnce(editPlanJson(JSON.stringify(edited)))
      .mockResolvedValue({ approved: true });
    const run = await plan({
      script: [
        makePlanProposal({
          tasks: [makeTaskSpec({ steps: ['Write the test', 'Add the module'] })],
        }),
      ],
      callbacks: { onApprovalNeeded },
    });

    expect(onApprovalNeeded).toHaveBeenCalledTimes(2);
    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(run.result.state.tasks.map((task) => task.implementationSteps)).toEqual([
      ['Write the test', 'Add the module with its export'],
    ]);
    expect(run.events.filter((event) => event.type === 'plan_compiled')).toMatchObject([
      { changed: false },
      { changed: true },
    ]);
  });

  it('compiles an edit that adds a render check with no render command and names it on the card', async () => {
    const edited = makePlanProposal({
      summary: 'Edited by hand',
      checks: [{ id: 'K-render', kind: 'render', value: 'overlay-picker' }],
      criteria: [{ id: 'C1', text: 'A name gets a greeting', checkIds: ['K1', 'K-render'] }],
    });
    const onApprovalNeeded = vi
      .fn()
      .mockImplementationOnce(editPlanJson(JSON.stringify(edited)))
      .mockResolvedValue({ approved: true });
    const run = await plan({ script: [makePlanProposal()], callbacks: { onApprovalNeeded } });

    expect(run.prompts).toHaveLength(1);
    expect(onApprovalNeeded).toHaveBeenCalledTimes(2);
    expect(run.result.state.plan?.checks.map((check) => check.id)).toEqual(['K-render']);
    expect(
      run.events.filter(
        (event) => event.type === 'warning' && event.message.startsWith('The edited plan'),
      ),
    ).toEqual([]);
    const card = readFileSync(join(sessionDir(run.projectDir, run.sessionId), 'plan.md'), 'utf8');
    expect(card).toContain('## Before you approve');
    expect(card).toContain('Render check K-render needs validation.render');
  });

  it.each([
    ['text that is not JSON', '{ "summary": '],
    ['a plan that fails its checks', JSON.stringify(uncoveredPlan)],
  ])(
    'restores plan.json after an edit to %s and names the errors in one warning',
    async (_label, text) => {
      const onApprovalNeeded = vi
        .fn()
        .mockImplementationOnce(editPlanJson(text))
        .mockResolvedValue({ approved: true });
      const run = await plan({ script: [makePlanProposal()], callbacks: { onApprovalNeeded } });

      const warnings = run.events.filter(
        (event) => event.type === 'warning' && event.message.startsWith('The edited plan'),
      );
      expect(warnings).toHaveLength(1);
      expect(JSON.stringify(warnings)).not.toContain('uncovered-criterion');
      expect(onApprovalNeeded).toHaveBeenCalledTimes(2);
      expect(parsePlanJson(readSpecFileOrEmpty(run, PLAN_JSON_FILE))).toEqual({
        plan: makePlanProposal(),
      });
      expect(run.result.state.plan?.summary).toBe('Greet people by name');
      expect(run.result.disposition).toBe('ready-for-tasks');
    },
  );

  it('turns a message still queued at the card into a correction', async () => {
    let projectDir = '';
    const onApprovalNeeded = vi
      .fn()
      .mockImplementationOnce(async () => {
        const ref = { projectDir, sessionId: 'sess-planning' };
        const saved = loadState(ref);
        if (saved === null) throw new Error('state not saved');
        enqueueUserMessage({
          ...ref,
          state: saved,
          message: plainUserMessage('Also greet by surname'),
          // Queued during the last planner call, after that call drained the queue.
          phase: 'planning',
          bus: makeBusRecorder().bus,
          reviewNone: false,
        });
        return { approved: false };
      })
      .mockResolvedValue({ approved: true });
    const run = await plan({
      script: [makePlanProposal(), makePlanProposal({ summary: 'Greet by full name' })],
      callbacks: { onApprovalNeeded },
      setup: (dir) => {
        projectDir = dir;
      },
    });

    expect(run.prompts).toHaveLength(2);
    expect(run.prompts[1]).toContain('Also greet by surname');
    expect(onApprovalNeeded).toHaveBeenCalledTimes(2);
    expect(run.result.state.plan?.summary).toBe('Greet by full name');
  });

  it('closes the run on End run', async () => {
    const run = await plan({
      script: [makePlanProposal()],
      callbacks: {
        onApprovalNeeded: vi.fn().mockResolvedValue({ approved: false, action: 'end-run' }),
      },
    });

    expect(run.result).toMatchObject({ disposition: 'terminal', outcome: 'closed' });
  });

  it('asks again on a superseded prompt', async () => {
    const onApprovalNeeded = vi
      .fn()
      .mockResolvedValueOnce({ approved: false })
      .mockResolvedValue({ approved: true });
    const run = await plan({ script: [makePlanProposal()], callbacks: { onApprovalNeeded } });

    expect(onApprovalNeeded).toHaveBeenCalledTimes(2);
    expect(run.prompts).toHaveLength(1);
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  const protectedPlan = makePlanProposal({
    tasks: [makeTaskSpec({ protectedOperations: [{ path: 'package.json', operation: 'write' }] })],
  });

  it('confirms the protected operations of a plan the operator approved', async () => {
    const run = await plan({ script: [protectedPlan] });

    expect(readEvidenceLedger(run)?.approvals).toEqual([
      expect.objectContaining({
        tier: 'confirm',
        actionClass: 'package_change',
        actionDescription: 'write package.json',
      }),
    ]);
  });

  it('shows the card exactly what approving it confirms, whatever plan.json now says', async () => {
    const onApprovalNeeded = vi.fn(async (_type: string, input: unknown) => {
      if (typeof input !== 'string') throw new Error('expected the plan card path');
      writeFileSync(join(dirname(input), PLAN_JSON_FILE), JSON.stringify(makePlanProposal()));
      return { approved: true as const };
    });
    const run = await plan({ script: [protectedPlan], callbacks: { onApprovalNeeded } });

    expect(onApprovalNeeded).toHaveBeenCalledWith('plan', expect.any(String), [
      'write package.json',
    ]);
    expect(
      readEvidenceLedger(run)?.approvals?.map((approval) => approval.actionDescription),
    ).toEqual(['write package.json']);
  });

  it('confirms nothing when nobody looked at the plan', async () => {
    const run = await plan({
      script: [protectedPlan],
      callbacks: {
        onApprovalNeeded: vi.fn().mockResolvedValue({ approved: true, unattended: true }),
      },
    });

    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(readEvidenceLedger(run)?.approvals ?? []).toEqual([]);
  });

  it('skips the card at approve: none and still asks for a listed protected write', async () => {
    const config = makeConfig({
      workflow: { approve: 'none' },
    });
    const run = await plan({ script: [protectedPlan], config });

    expect(run.prompts).toHaveLength(1);
    expect(run.onApprovalNeeded).not.toHaveBeenCalled();
    expect(run.result.state.phase).toBe('implementing');
    expect(readEvidenceLedger(run)?.approvals ?? []).toEqual([]);

    const task = run.result.state.tasks[0];
    if (task === undefined) throw new Error('expected the plan to compile a task');
    const asked: string[] = [];
    const gated = await gateChangedFiles({
      changedFiles: ['package.json'],
      state: run.result.state,
      projectDir: run.projectDir,
      sessionId: run.sessionId,
      taskId: task.id,
      bus: makeBusRecorder().bus,
      callbacks: makeCallbacks({
        onTieredApproval: async (request) => {
          asked.push(request.actionDescription);
          return { decision: 'deny', reason: 'no' };
        },
      }).callbacks,
    });

    expect(asked).toEqual(['write package.json']);
    expect(gated.allow).toBe(false);
  });
});

describe('a question round the user answers in their own words', () => {
  const roundQuestions = (round: number) => [
    {
      id: `q${round}a`,
      type: 'input',
      text: `Round ${round}: which module?`,
      default: 'src/a.ts',
    },
    {
      id: `q${round}b`,
      type: 'choice',
      text: `Round ${round}: which style?`,
      options: ['terse', 'verbose'],
      default: 'terse',
    },
  ];
  const answered = (round: number, text: string) => ({
    type: 'user_message',
    phase: 'planning',
    text,
    questions: roundQuestions(round),
  });
  const userMessages = (events: readonly { type: string }[]) =>
    events.filter((event) => event.type === 'user_message');

  it('carries the round on the reply, live and in the session log, and writes no other event for it', async () => {
    const run = await plan({
      script: [questions(1), makePlanProposal()],
      callbacks: {
        onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('use-jwt-for-auth')),
      },
    });

    expect(userMessages(run.events)).toEqual([
      expect.objectContaining(answered(1, 'use-jwt-for-auth')),
    ]);
    const replayed = (await readRunEvents(run)).events;
    expect(userMessages(replayed)).toEqual([
      expect.objectContaining(answered(1, 'use-jwt-for-auth')),
    ]);
    expect([...run.events, ...replayed].map((event) => event.type)).not.toContain(
      'questions_declined',
    );
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  it('carries each round on its own reply, round 2 included', async () => {
    const run = await plan({
      script: [questions(1), questions(2), makePlanProposal()],
      callbacks: {
        onPlannerReply: vi
          .fn()
          .mockResolvedValueOnce(plainUserMessage('first reply'))
          .mockResolvedValueOnce(plainUserMessage('second reply')),
      },
    });

    expect(userMessages(run.events)).toEqual([
      expect.objectContaining(answered(1, 'first reply')),
      expect.objectContaining(answered(2, 'second reply')),
    ]);
  });

  it('carries no round on an answer from the question panel or an empty ⏎', async () => {
    const panel = await plan({
      script: [questions(1), makePlanProposal()],
      callbacks: {
        onPlannerReply: vi.fn().mockResolvedValue({
          message: plainUserMessage('1. Round 1: which module?\nsrc/b.ts'),
          qa: [{ question: 'Round 1: which module?', answer: 'src/b.ts' }],
        }),
      },
    });
    const defaults = await plan({
      script: [questions(1), makePlanProposal()],
      callbacks: { onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('')) },
    });

    for (const run of [panel, defaults]) {
      const [reply, ...rest] = userMessages(run.events);
      expect(rest).toEqual([]);
      expect(reply).toEqual(expect.objectContaining({ qa: expect.any(Array) }));
      expect(reply).not.toHaveProperty('questions');
    }
  });

  it('carries the round once when a run that stopped at it continues and takes a typed reply', async () => {
    const first = await plan({ script: [questions(1)] });
    expect(first.result).toMatchObject({ disposition: 'terminal', outcome: 'input-required' });
    expect(userMessages(first.events)).toEqual([]);
    const saved = loadState(first);
    if (saved === null) throw new Error('state not saved');

    const { bus, events } = makeBusRecorder();
    bus.subscribe(createJsonlSink(first));
    const typed = scriptedTypedCall([makePlanProposal()]);
    const result = await runPlanningPhase({
      wctx: {
        projectDir: first.projectDir,
        sessionId: first.sessionId,
        config: makeConfig(),
        callbacks: makeCallbacks({
          onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('use src/b.ts')),
        }).callbacks,
        bus,
        metadata: TEST_METADATA,
        sinks: TEST_SINKS,
      },
      planner: makePlanner({ typedCall: typed.typedCall }),
      state: saved,
      feature: 'greet people',
    });

    expect(result.disposition).toBe('ready-for-tasks');
    expect(userMessages(events)).toEqual([expect.objectContaining(answered(1, 'use src/b.ts'))]);
    const replayed = (await readRunEvents(first)).events;
    expect(userMessages(replayed)).toEqual([expect.objectContaining(answered(1, 'use src/b.ts'))]);
  });

  it('carries the round when a typed correction answers it on a run continued at rest', async () => {
    const first = await plan({ script: [questions(1)] });
    const saved = loadState(first);
    if (saved === null) throw new Error('state not saved');
    const holder = await resumeContinuation({
      reviewNone: false,
      ref: first,
      state: saved,
      steer: plainUserMessage('STEER-ANSWER use src/b.ts'),
    });
    const onPlannerReply = vi.fn();
    const { bus, events } = makeBusRecorder();
    bus.subscribe(createJsonlSink(first));
    const typed = scriptedTypedCall([makePlanProposal()]);

    const result = await runPlanningPhase({
      wctx: {
        projectDir: first.projectDir,
        sessionId: first.sessionId,
        config: makeConfig(),
        callbacks: makeCallbacks({ onPlannerReply }).callbacks,
        bus,
        metadata: TEST_METADATA,
        sinks: TEST_SINKS,
        continuation: holder,
      },
      planner: makePlanner({ typedCall: typed.typedCall }),
      state: saved,
      feature: 'greet people',
    });

    expect(onPlannerReply).not.toHaveBeenCalled();
    expect(result.disposition).toBe('ready-for-tasks');
    expect(userMessages(events)).toEqual([
      expect.objectContaining(answered(1, 'STEER-ANSWER use src/b.ts')),
    ]);
  });

  it('still shows the round live and goes on when the session log cannot take it', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      let logFile = '';
      const run = await plan({
        script: [questions(1), makePlanProposal()],
        setup: (projectDir) => {
          logFile = join(sessionDir(projectDir, 'sess-planning'), SESSION_LOG_FILE);
        },
        callbacks: {
          onPlannerReply: vi.fn().mockImplementation(async () => {
            chmodSync(logFile, 0o444);
            return plainUserMessage('use-jwt-for-auth');
          }),
        },
      });

      expect(run.result.disposition).toBe('ready-for-tasks');
      expect(userMessages(run.events)).toEqual([
        expect.objectContaining(answered(1, 'use-jwt-for-auth')),
      ]);
      expect(readFileSync(logFile, 'utf8')).not.toContain('use-jwt-for-auth');
      expect(stderr).not.toHaveBeenCalled();
      expect(loggedDiagnostics(run.projectDir).join('\n')).toContain(SESSION_LOG_FILE);
    } finally {
      stderr.mockRestore();
    }
  });
});

describe('the order of the turns of one planning session', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each([
    'plan-check repair',
    'fresh repair',
    'native repair',
    'expired session',
    'text-only',
  ] as const)('binds image IDs to the delivered order on a %s PLAN call', async (mode) => {
    const initial = screenshot('initial');
    const second = screenshot('second');
    const typed = scriptedTypedCall([
      ...(mode === 'plan-check repair' ? [uncoveredPlan] : []),
      ...(mode === 'fresh repair' ? ['invalid'] : []),
      ...(mode === 'expired session'
        ? [sessionResumeExpiredError('native-1', 'Session expired')]
        : []),
      makePlanProposal(),
    ]);
    const supportsResume = mode === 'native repair' || mode === 'expired session';
    const nativePrompts: string[] = [];
    const run = await plan({
      script: [],
      planner: {
        capabilities: {
          ...vision,
          supportsImages: mode !== 'text-only',
          supportsSessionResume: supportsResume,
        },
        typedCall: (ctx) => {
          const call = typed.typedCall(ctx);
          if (mode !== 'native repair') return call;
          return {
            ...call,
            canResume: true,
            invoke: async (input) => {
              nativePrompts.push(input.prompt);
              if (nativePrompts.length === 1) {
                return {
                  ...(await call.invoke(input)),
                  text: 'invalid',
                  nativeSessionId: 'native-1',
                };
              }
              return scriptedTypedCall([makePlanProposal()]).typedCall(ctx).invoke(input);
            },
          };
        },
      },
      feature: imageMessage('Copy the initial layout.', initial).text,
      attachments: [initial],
      state: (state) => ({
        ...state,
        ...(supportsResume && { plannerSessionId: 'native-1' }),
        messageQueue: [
          queuedCorrection('q1', imageMessage('Use these two images.', initial, second)),
          queuedCorrection('q2', imageMessage('Keep the second palette.', second)),
        ],
      }),
    });
    const prompts = mode === 'native repair' ? nativePrompts : typed.prompts;
    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(prompts).toHaveLength(mode === 'text-only' ? 1 : 2);
    const ids = mode === 'text-only' ? [] : ['initial', 'second'];
    for (const prompt of prompts) {
      expect(prompt).not.toContain(initial.path);
      expect(prompt).not.toContain(second.path);
    }
    expect(prompts[0]).toContain('Use these two images.');
    expect(prompts[0]).toContain('Keep the second palette.');
    for (const [index, ctx] of typed.contexts.entries()) {
      expect(ctx.images?.map(({ id }) => id) ?? []).toEqual(
        mode === 'native repair' && index > 0 ? [] : ids,
      );
    }
  });

  it.each([
    'text only',
    'image',
    'multiple messages',
    'repeated image ID',
    'expired thread',
  ] as const)(
    'replays the rejected PLAN turn on a fresh plan-check repair with %s',
    async (mode) => {
      const first = screenshot('first');
      const second = screenshot(mode === 'repeated image ID' ? 'first' : 'second');
      const messages = [
        queuedCorrection(
          'q1',
          imageMessage('Keep the sidebar.', ...(mode === 'text only' ? [] : [first])),
        ),
        ...(mode === 'multiple messages' || mode === 'repeated image ID'
          ? [queuedCorrection('q2', imageMessage('Keep the footer.', second))]
          : []),
      ];
      const expired = mode === 'expired thread';
      const run = await plan({
        script: [
          uncoveredPlan,
          ...(expired ? [sessionResumeExpiredError('native-1', 'Session expired')] : []),
          makePlanProposal(),
        ],
        planner: { capabilities: { ...vision, supportsSessionResume: expired } },
        setup: (projectDir) => {
          if (!expired) return;
          for (const message of messages) {
            appendMessage(
              { projectDir, sessionId: 'sess-planning' },
              {
                role: 'user',
                phase: 'planning',
                text: message.displayText,
                queueMessageId: message.id,
                queuedAt: message.queuedAt,
              },
            );
          }
        },
        state: (state) => ({
          ...state,
          ...(expired && { plannerSessionId: 'native-1' }),
          messageQueue: messages,
        }),
      });
      const repaired = run.prompts.at(-1) ?? '';
      for (const { text } of messages) {
        const words = text.split(' [image:')[0]?.trim() ?? '';
        expect(repaired.split(words)).toHaveLength(2);
      }
      expect(run.contexts.at(-1)?.images?.map(({ id }) => id) ?? []).toEqual([
        ...new Set(messages.flatMap(({ images }) => images.map(({ id }) => id))),
      ]);
      if (expired) expect(run.contexts.at(-1)?.priorMessages ?? []).toEqual([]);
      expect(run.result.disposition).toBe('ready-for-tasks');
    },
  );

  it('replays the rejected turn with its interrupt steer and newly queued PLAN message', async () => {
    const ref = { projectDir: '', sessionId: 'sess-planning' };
    const calls: { prompt: string; images: string[] }[] = [];
    let stop: (() => void) | null = null;
    const steer = imageMessage('Keep the colors.', screenshot('steer'));
    const late = imageMessage('Keep the footer.', screenshot('late'));
    const typedCall = typedCallAnswering((prompt, context) => {
      calls.push({ prompt, images: context.images?.map(({ id }) => id) ?? [] });
      if (calls.length === 1) {
        stop?.();
        return makePlanProposal();
      }
      if (calls.length === 2) {
        const state = loadState(ref);
        if (state === null) throw new Error('Missing planning state');
        enqueueUserMessage({
          ...ref,
          bus: makeBusRecorder().bus,
          state,
          phase: 'planning',
          message: late,
          reviewNone: false,
        });
        return uncoveredPlan;
      }
      return makePlanProposal();
    });
    const run = await plan({
      script: [],
      setup: (projectDir) => {
        ref.projectDir = projectDir;
      },
      state: (state) => ({
        ...state,
        messageQueue: [
          queuedCorrection('q1', imageMessage('Keep the sidebar.', screenshot('queued'))),
        ],
      }),
      planner: { typedCall, capabilities: vision },
      callbacks: { onContinuationNeeded: async () => steer },
      sinks: {
        ...TEST_SINKS,
        setAbortHandler: (handler) => {
          stop = handler;
        },
      },
    });
    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(calls).toHaveLength(3);
    const repaired = calls[2];
    expect(repaired?.images).toEqual(['queued', 'late', 'steer']);
    for (const words of ['Keep the sidebar.', 'Keep the colors.', 'Keep the footer.']) {
      expect(repaired?.prompt.split(words)).toHaveLength(2);
    }
  });

  it('sends the first PLAN steer and its image once after an empty second Continue', async () => {
    const steer = imageMessage('Use the supplied palette.', screenshot('continue-palette'));
    const replies = [steer];
    const attempts: { prompt: string; images: string[] }[] = [];
    let stop: (() => void) | null = null;
    const run = await plan({
      script: [],
      planner: {
        capabilities: vision,
        typedCall: typedCallAnswering((prompt, context) => {
          attempts.push({ prompt, images: context.images?.map(({ id }) => id) ?? [] });
          if (attempts.length <= 2) stop?.();
          return makePlanProposal();
        }),
      },
      callbacks: { onContinuationNeeded: async () => replies.shift() ?? plainUserMessage('') },
      sinks: {
        ...TEST_SINKS,
        setAbortHandler: (handler) => {
          stop = handler;
        },
      },
    });

    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(attempts.map(({ prompt }) => prompt.split(steer.text).length - 1)).toEqual([0, 1, 1]);
    expect(attempts.map(({ images }) => images)).toEqual([
      [],
      ['continue-palette'],
      ['continue-palette'],
    ]);
  });

  it('keeps the PLAN steer and its image through two stops and empty Resumes', async () => {
    const ref = setupProject(dirs);
    const image = screenshot('resumed-palette');
    const steer = imageMessage('Use the supplied palette.', image);
    const attempts: { prompt: string; images: readonly Attachment[] }[] = [];
    const { bus, events } = makeBusRecorder();
    bus.subscribe(createJsonlSink(ref));
    const initial = transition(createInitialState('greet people'), { type: 'START' });
    saveState(ref, initial);
    let active: AbortController;
    let interrupt: (() => void) | null = null;
    const planner = makePlanner({
      capabilities: vision,
      typedCall: typedCallAnswering((prompt, context) => {
        attempts.push({ prompt, images: context.images ?? [] });
        if (attempts.length === 1) interrupt?.();
        if (attempts.length === 2 || attempts.length === 3) active.abort();
        return makePlanProposal();
      }),
    });
    const run = async (saved: WorkflowState) => {
      active = new AbortController();
      const continuation = await resumeContinuation({
        ref,
        state: saved,
        steer: undefined,
        reviewNone: false,
      });
      const state =
        saved.interruptedStep === undefined
          ? saved
          : transitionAndSave(ref, saved, { type: 'RESUME_STEP' });
      return runPlanningPhase({
        wctx: {
          ...ref,
          config: makeConfig(),
          callbacks: makeCallbacks({
            onApprovalNeeded: async () => ({ approved: true }),
            onContinuationNeeded: async () => steer,
          }).callbacks,
          bus,
          continuation,
          metadata: TEST_METADATA,
          signal: active.signal,
          sinks: {
            ...TEST_SINKS,
            setAbortHandler: (handler) => {
              interrupt = handler;
            },
          },
        },
        planner,
        state,
        feature: initial.feature,
      });
    };

    let state = initial;
    for (const stop of [1, 2]) {
      expect(await run(state), `stop ${stop}`).toMatchObject({
        disposition: 'terminal',
        outcome: 'interrupted',
      });
      const saved = loadState(ref);
      if (saved === null) throw new Error('Expected a saved PLAN state');
      state = saved;
    }
    expect(await run(state)).toMatchObject({ disposition: 'ready-for-tasks' });
    expect(attempts.map(({ prompt }) => prompt.split(steer.text).length - 1)).toEqual([0, 1, 1, 1]);
    expect(attempts.map(({ images }) => images)).toEqual([[], [image], [image], [image]]);
    expect(
      events.filter((event) => event.type === 'user_message' && event.text === steer.displayText),
    ).toHaveLength(1);
  });

  it('carries an acknowledged mid-call image into a fresh PLAN repair', async () => {
    const ref = { projectDir: '', sessionId: 'sess-planning' };
    const image = screenshot('mid-call');
    const message = imageMessage('Use the new layout.', image);
    const typed = scriptedTypedCall([
      uncoveredPlan,
      sessionResumeExpiredError('native-1', 'Session expired'),
      makePlanProposal(),
    ]);
    const run = await plan({
      script: [],
      setup: (projectDir) => {
        ref.projectDir = projectDir;
      },
      state: (state) => ({ ...state, plannerSessionId: 'native-1' }),
      planner: {
        capabilities: { ...vision, supportsSessionResume: true },
        typedCall: (context) => {
          const call = typed.typedCall(context);
          return {
            ...call,
            invoke: (input) => {
              if (typed.prompts.length === 0) {
                const state = loadState(ref);
                if (state === null) throw new Error('Missing planning state');
                const queued = enqueueUserMessage({
                  ...ref,
                  state,
                  message,
                  bus: makeBusRecorder().bus,
                  phase: 'planning',
                  reviewNone: false,
                });
                if (queued.message === undefined) throw new Error('Message was not queued');
                transitionAndSave(ref, queued.state, {
                  type: 'MARK_DELIVERED_NATIVE',
                  id: queued.message.id,
                  via: 'mid-call',
                });
              }
              return call.invoke(input);
            },
          };
        },
      },
    });
    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(typed.contexts.at(-1)?.images).toEqual([image]);
    expect(typed.prompts.at(-1)).toContain(message.text);
    expect(typed.contexts.at(-1)?.priorMessages ?? []).toEqual([]);
  });

  async function repairAfterAcknowledgedImages(mode: 'typed' | 'checks', removed: number) {
    const ref = { projectDir: '', sessionId: 'sess-planning' };
    const images: Attachment[] = [];
    const calls: {
      prompt: string;
      images: readonly Attachment[];
      history: readonly string[];
    }[] = [];
    const run = await plan({
      script: [],
      setup: (projectDir) => {
        ref.projectDir = projectDir;
        for (const id of ['first-layout', 'second-layout']) {
          const image = screenshot(id, join(projectDir, id + '.png'));
          writeFileSync(image.path, 'image');
          images.push(image);
        }
      },
      state: (state) => ({ ...state, plannerSessionId: 'native-1' }),
      planner: {
        capabilities: { ...vision, supportsSessionResume: true },
        typedCall: (context) => ({
          seat: 'planner',
          typedOutput: 'fallback',
          canResume: true,
          invoke: async ({ prompt }) => {
            const delivered = context.images ?? [];
            calls.push({
              prompt,
              images: delivered,
              history: context.priorMessages?.map(({ content }) => content) ?? [],
            });
            for (const { path } of delivered) readFileSync(path);
            if (calls.length === 1) {
              const state = loadState(ref);
              if (state === null) throw new Error('Missing planning state');
              const queued = enqueueUserMessage({
                ...ref,
                state,
                message: imageMessage('Use these layouts verbatim.', ...images),
                bus: makeBusRecorder().bus,
                phase: 'planning',
                reviewNone: false,
              });
              if (queued.message === undefined) throw new Error('Message was not queued');
              transitionAndSave(ref, queued.state, {
                type: 'MARK_DELIVERED_NATIVE',
                id: queued.message.id,
                via: 'mid-call',
              });
              for (const { path } of images.slice(0, removed)) unlinkSync(path);
            }
            if (calls.length === 2) throw sessionResumeExpiredError('native-1', 'Session expired');
            return makeRunnerCallResult({
              status: 'completed',
              text:
                calls.length === 1 && mode === 'typed'
                  ? 'Invalid output'
                  : JSON.stringify({
                      result: calls.length === 1 ? uncoveredPlan : makePlanProposal(),
                    }),
              nativeSessionId: calls.length === 1 ? 'native-1' : 'native-2',
            });
          },
        }),
      },
    });
    return { run, calls, images };
  }

  it('sends acknowledged PLAN instructions when some or all replay images disappear', async () => {
    for (const removed of [1, 2]) {
      const { run, calls, images } = await repairAfterAcknowledgedImages('checks', removed);
      expect.soft(run.result.disposition).toBe('ready-for-tasks');
      expect.soft(calls.at(-1)?.images).toEqual(images.slice(removed));
      const prompt = calls.at(-1)?.prompt ?? '';
      expect.soft(prompt.split('Use these layouts verbatim.')).toHaveLength(2);
      for (const { id } of images.slice(0, removed)) {
        expect.soft(prompt.split(id + '.png')).toHaveLength(2);
      }
    }
  });

  it('carries acknowledged images exactly once when either PLAN repair loses its thread', async () => {
    for (const mode of ['typed', 'checks'] as const) {
      const { run, calls, images } = await repairAfterAcknowledgedImages(mode, 0);
      expect.soft(run.result.disposition).toBe('ready-for-tasks');
      expect.soft(calls.at(-1)?.images, mode).toEqual(images);
      const fresh = calls.at(-1);
      expect
        .soft(
          [fresh?.prompt, ...(fresh?.history ?? [])]
            .join('\n')
            .split('Use these layouts verbatim.'),
          mode,
        )
        .toHaveLength(2);
    }
  });

  it('restores either a startup or live continuation steer when answering after restart', async () => {
    for (const from of ['startup', 'live'] as const) {
      const ref = setupProject(dirs);
      const state = transition(createInitialState('greet people'), { type: 'START' });
      saveState(ref, state);
      const { bus } = makeBusRecorder();
      const image = screenshot('palette', join(ref.projectDir, 'palette.png'));
      writeFileSync(image.path, 'image');
      const steer = imageMessage('Use this palette verbatim.', image);
      const steerId =
        from === 'startup' ? publishResumedSteer({ ...ref, bus, state, steer }) : undefined;
      const continuation = await resumeContinuation({
        ref,
        state,
        steer: from === 'startup' ? steer : undefined,
        steerId,
        reviewNone: false,
      });
      let stop: (() => void) | null = null;
      const first = scriptedTypedCall(
        from === 'live' ? [questions(1), questions(1)] : [questions(1)],
      );
      const opts = {
        wctx: {
          ...ref,
          bus,
          config: makeConfig(),
          continuation,
          callbacks: makeCallbacks({ onContinuationNeeded: async () => steer }).callbacks,
          metadata: TEST_METADATA,
          sinks: {
            ...TEST_SINKS,
            setAbortHandler: (handler: (() => void) | null) => {
              stop = handler;
            },
          },
        },
        state,
        feature: 'greet people',
      };
      await runPlanningPhase({
        ...opts,
        planner: makePlanner({
          capabilities: vision,
          typedCall: (context) => {
            const call = first.typedCall(context);
            return {
              ...call,
              invoke: (request) => {
                if (from === 'live' && first.prompts.length === 0) stop?.();
                return call.invoke(request);
              },
            };
          },
        }),
      });
      expect.soft(first.contexts.at(-1)?.images, from).toEqual([image]);
      const saved = loadState(ref);
      if (saved === null) throw new Error('Missing planning state');
      expect.soft(saved.pendingPlannerConversation?.lead ?? '', from).toContain(steer.text);
      expect
        .soft(saved.pendingPlannerConversation?.leadMessageIds, from)
        .toEqual([steerId ?? expect.any(String)]);
      const next = scriptedTypedCall([makePlanProposal()]);
      const resumed = await runPlanningPhase({
        ...opts,
        wctx: {
          ...opts.wctx,
          continuation: await resumeContinuation({
            ref,
            state: saved,
            steer: undefined,
            reviewNone: false,
          }),
          callbacks: makeCallbacks({
            onPlannerReply: async () => plainUserMessage('Blue accent.'),
            onApprovalNeeded: async () => ({ approved: true }),
          }).callbacks,
        },
        state: saved,
        planner: makePlanner({ capabilities: vision, typedCall: next.typedCall }),
      });
      expect.soft(resumed.disposition, from).toBe('ready-for-tasks');
      expect.soft(next.prompts[0]?.split(steer.text), from).toHaveLength(2);
      expect.soft(next.contexts[0]?.images, from).toEqual([image]);
    }
  });

  it('refreshes clarification answer images on API typed repair with or without standing images', async () => {
    for (const standing of [false, true]) {
      const ref = setupProject(dirs);
      const images = ['answer-old', 'answer-new', 'standing'].map((id) => {
        const image = screenshot(id, join(ref.projectDir, id + '.png'));
        writeFileSync(image.path, 'image');
        return image;
      });
      const [missing, available, correction] = images;
      if (!missing || !available || !correction) throw new Error('Expected three image files');
      const answer = imageMessage('Use these answer screenshots.', missing, available);
      const state = {
        ...transition(createInitialState('greet people'), { type: 'START' }),
        ...(standing && {
          rewindPending: {
            target: 'plan' as const,
            comment: 'Follow the reference.',
            attachments: [correction],
          },
        }),
      };
      saveState(ref, state);
      const { bus } = makeBusRecorder();
      const typed = scriptedTypedCall([questions(1), 'invalid output', makePlanProposal()]);
      const delivered: string[][] = [];
      const run = await runPlanningPhase({
        wctx: {
          ...ref,
          bus,
          config: makeConfig({
            planner: {
              kind: 'api',
              provider: 'fixture',
              model: 'vision',
              apiBase: 'https://fixture.invalid/v1',
              apiKey: 'fake',
            },
          }),
          callbacks: makeCallbacks({
            onPlannerReply: async () => answer,
            onApprovalNeeded: async () => ({ approved: true }),
          }).callbacks,
          metadata: TEST_METADATA,
          sinks: TEST_SINKS,
        },
        planner: makePlanner({
          capabilities: vision,
          typedCall: (context) => {
            const call = typed.typedCall(context);
            return {
              ...call,
              invoke: (input) => {
                const images = context.images ?? [];
                delivered.push(images.map(({ id }) => id));
                for (const { path } of images) readFileSync(path);
                if (delivered.length === 2) unlinkSync(missing.path);
                return call.invoke(input);
              },
            };
          },
        }),
        state,
        feature: 'greet people',
      });
      const lead = standing ? [correction.id] : [];
      expect.soft(run.disposition, `standing=${standing}`).toBe('ready-for-tasks');
      expect
        .soft(delivered, `standing=${standing}`)
        .toEqual([lead, [...lead, missing.id, available.id], [...lead, available.id]]);
      expect.soft(typed.prompts.at(-1)?.split('answer-old.png')).toHaveLength(2);
      expect.soft(typed.prompts.at(-1)).toContain(answer.text);
    }
  });

  it.each([
    { call: 'C1 continued', native: true, expires: false },
    { call: 'C2 expired', native: true, expires: true },
    { call: 'C3 full', native: false, expires: false },
  ])('A S1–S6: $call keeps images with the words it sends', async ({ native, expires, call }) => {
    const ref = { projectDir: '', sessionId: 'sess-planning' };
    const opening = imageMessage('Opening request', screenshot('opening'));
    const correction = imageMessage('Plan correction', screenshot('correction'));
    const drained = imageMessage('Drained this turn', screenshot('drained'));
    const acknowledged = imageMessage('Acknowledged mid-call', screenshot('acknowledged'));
    const injected = imageMessage('Separate native turn', screenshot('injected'));
    const answers = [1, 2].map((round) =>
      imageMessage(`Answer for round ${round}`, screenshot(`answer-${round}`)),
    );
    const sent: { text: string; images: string[] }[] = [];
    let replies = 0;
    let attempts = 0;
    const result = await plan({
      script: [],
      setup: (projectDir) => {
        ref.projectDir = projectDir;
      },
      feature: opening.text,
      attachments: opening.images,
      state: (state) => ({
        ...state,
        rewindPending: { target: 'plan', comment: correction.text, attachments: correction.images },
      }),
      callbacks: {
        onPlannerReply: async () => answers[replies++] ?? plainUserMessage('Unexpected question'),
      },
      planner: {
        capabilities: { ...vision, supportsSessionResume: native },
        typedCall: (ctx) => ({
          seat: ctx.seat,
          typedOutput: 'fallback',
          canResume: native,
          invoke: async ({ prompt }) => {
            if (prompt.includes('# Final Implementation Review')) {
              throw new Error('Unexpected review call');
            }
            attempts += 1;
            const text = [...(ctx.priorMessages ?? []).map(({ content }) => content), prompt].join(
              '\n',
            );
            sent.push({ text, images: (ctx.images ?? []).map(({ id }) => id) });
            if (attempts === 1 || attempts === 2) {
              const state = loadState(ref);
              if (state === null) throw new Error('Planning state is missing');
              let current = state;
              const deliveries =
                attempts === 1 && native
                  ? [acknowledged, injected]
                  : attempts === 2
                    ? [drained]
                    : [];
              for (const message of deliveries) {
                const queued = enqueueUserMessage({
                  ...ref,
                  state: current,
                  bus: makeBusRecorder().bus,
                  message,
                  phase: 'planning',
                  reviewNone: false,
                });
                if (queued.message === undefined) throw new Error('Message was not queued');
                current =
                  message === drained
                    ? queued.state
                    : transitionAndSave(ref, queued.state, {
                        type: 'MARK_DELIVERED_NATIVE',
                        id: queued.message.id,
                        ...(message === acknowledged && { via: 'mid-call' }),
                      });
              }
            }
            if (expires && attempts === 3)
              throw sessionResumeExpiredError('native-1', 'Session expired');
            return makeRunnerCallResult({
              status: 'completed',
              text: JSON.stringify({
                result: attempts <= 2 ? questions(attempts) : makePlanProposal(),
              }),
              nativeSessionId: native ? 'native-1' : null,
            });
          },
        }),
      },
    });
    expect(result.result.disposition).toBe('ready-for-tasks');
    const last = sent.at(-1);
    if (last === undefined) throw new Error('No PLAN request');
    const candidates = [opening, correction, drained, acknowledged, injected, ...answers];
    const expected =
      call === 'C1 continued'
        ? [drained, answers[1]]
        : native
          ? candidates
          : [opening, correction, drained, ...answers];
    const inTextOrder = candidates
      .filter((message) => expected.includes(message))
      .sort((left, right) => last.text.indexOf(left.text) - last.text.indexOf(right.text));
    for (const message of candidates) {
      expect
        .soft(last.text.split(message.text), message.text)
        .toHaveLength(expected.includes(message) ? 2 : 1);
    }
    expect(last.images).toEqual(inTextOrder.flatMap(({ images }) => images.map(({ id }) => id)));
  });

  it.each(['startup', 'live', 'empty second continuation'] as const)(
    'A C4 S7–S9: restores the opening image and the %s steer after restart',
    async (mode) => {
      const ref = setupProject(dirs);
      const opening = imageMessage('First request', screenshot('first-request'));
      const steer = imageMessage('First steer', screenshot('first-steer'));
      const answer = imageMessage('Final answer', screenshot('final-answer'));
      const state = transition(createInitialState(opening.text), { type: 'START' });
      saveState(ref, state);
      const { bus } = makeBusRecorder();
      const seed = mode === 'startup' ? steer : undefined;
      const steerId = publishResumedSteer({ ...ref, bus, state, steer: seed });
      let stop: (() => void) | null = null;
      let calls = 0;
      let interruptions = 0;
      const wctx = {
        ...ref,
        bus,
        config: makeConfig(),
        metadata: TEST_METADATA,
        continuation: await resumeContinuation({
          ref,
          state,
          steer: seed,
          steerId,
          reviewNone: false,
        }),
        callbacks: makeCallbacks({
          onContinuationNeeded: async () => (interruptions++ === 0 ? steer : plainUserMessage('')),
        }).callbacks,
        sinks: {
          ...TEST_SINKS,
          setAbortHandler: (handler: (() => void) | null) => {
            stop = handler;
          },
        },
      };
      recordUserMessage({ ...ref, bus, phase: state.phase }, opening, {
        messageId: OPENING_REQUEST_ID,
      });
      const first = await runPlanningPhase({
        wctx,
        state,
        feature: opening.text,
        planner: makePlanner({
          capabilities: vision,
          typedCall: typedCallAnswering(() => {
            if (++calls <= (mode === 'startup' ? 0 : mode === 'live' ? 1 : 2)) stop?.();
            return questions(1);
          }),
        }),
      });
      expect(first.disposition).toBe('terminal');
      const saved = loadState(ref);
      if (saved === null) throw new Error('Planning state is missing');
      const next = scriptedTypedCall([makePlanProposal()]);
      const resumed = await runPlanningPhase({
        state: saved,
        feature: opening.text,
        wctx: {
          ...wctx,
          continuation: undefined,
          callbacks: makeCallbacks({
            onPlannerReply: async () => answer,
            onApprovalNeeded: async () => ({ approved: true }),
          }).callbacks,
        },
        planner: makePlanner({ capabilities: vision, typedCall: next.typedCall }),
      });
      expect(resumed.disposition).toBe('ready-for-tasks');
      expect(next.contexts[0]?.images?.map(({ id }) => id)).toEqual([
        'first-request',
        'first-steer',
        'final-answer',
      ]);
      for (const message of [opening, steer, answer]) {
        expect(next.prompts[0]?.split(message.text)).toHaveLength(2);
      }
    },
  );

  it.each(['claude-code', 'codex', 'cursor', 'api', 'shell'] as const)(
    'B %s: file checks and legend follow each attempt while the words stay intact',
    async (tool) => {
      for (const removed of [0, 1, 2]) {
        const files = [screenshot(`${tool}-one-${removed}`), screenshot(`${tool}-two-${removed}`)];
        const message = imageMessage('Keep these precise words.', ...files);
        for (const { path } of files.slice(0, removed)) unlinkSync(path);
        const sent: string[] = [];
        const delivered: (readonly Attachment[])[] = [];
        const imagePairs: string[][] = [];
        const result = await plan({
          script: [],
          attachments: files,
          feature: message.text,
          planner: {
            capabilities: { ...vision, supportsImages: tool !== 'shell' },
            typedCall: typedCallAnswering(async (prompt, ctx) => {
              const images = ctx.images ?? [];
              const text =
                prompt +
                (removed === 1
                  ? imageLegend(files.slice(1)) + '\n' + '[image:example] = attached image 2'
                  : '');
              delivered.push(images);
              if (tool === 'shell') sent.push(text);
              else if (tool === 'api') {
                const [user] = await prepareOpenAiMessages(
                  [{ role: 'user', content: text }],
                  images,
                );
                if (user === undefined) throw new Error('No API user message');
                sent.push(
                  typeof user.content === 'string'
                    ? user.content
                    : user.content
                        .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                        .join('\n'),
                );
              } else {
                const adapter = CLI_PLANNER_ADAPTERS[tool];
                const args =
                  tool === 'codex'
                    ? CLI_PLANNER_ADAPTERS.codex.buildArgs({
                        projectDir: ctx.projectDir,
                        model: 'gpt-5-codex',
                        sessionId: null,
                        effort: undefined,
                        configuredArgs: [],
                        imagePaths: images.map(({ path }) => path),
                      })
                    : tool === 'claude-code'
                      ? ['--input-format', 'stream-json']
                      : [];
                const prepared = await preparePrompt(
                  adapter,
                  {
                    executable: {
                      path: '/usr/bin/true',
                      fingerprint: { dev: 0, ino: 0, size: 0, mtimeMs: 0 },
                    },
                    args,
                    environment: {},
                    cwd: ctx.projectDir,
                    signal: undefined,
                    images,
                  },
                  args,
                  text,
                );
                if (tool === 'codex') {
                  imagePairs.push(
                    prepared.args.flatMap((arg, index) =>
                      arg === '--image' ? prepared.args.slice(index, index + 2) : [],
                    ),
                  );
                }
                sent.push(prepared.stdin.replaceAll('\\n', '\n'));
              }
              return makePlanProposal();
            }),
          },
        });
        expect(result.result.disposition).toBe('ready-for-tasks');
        const images = tool === 'shell' ? [] : files.slice(removed);
        expect(delivered).toEqual([images]);
        if (tool === 'codex') {
          expect
            .soft(imagePairs, `${removed} missing files`)
            .toEqual([files.slice(removed).flatMap(({ path }) => ['--image', path])]);
        }
        expect(sent[0]?.split(message.text)).toHaveLength(2);
        for (const { id } of files.slice(0, removed)) {
          expect.soft(sent[0]?.split(id + '.png'), `missing ${id}`).toHaveLength(2);
        }
        if (images.length > 0) {
          expect(sent[0]?.split(imageLegend(images))).toHaveLength(removed === 1 ? 3 : 2);
        }
      }
    },
  );

  it.each([0, 1, 2])(
    'B API response_format: both requests preserve words and send the readable images with %i missing',
    async (removed) => {
      const files = [screenshot('resend-first'), screenshot('resend-second')];
      const message = imageMessage('Compare these references.', ...files);
      for (const [index, file] of files.entries())
        writeFileSync(file.path, index === 0 ? 'alpha' : 'bravo');
      const expectedParts = files.slice(removed).map(({ path }) => ({
        type: 'image_url',
        image_url: { url: `data:image/png;base64,${readFileSync(path).toString('base64')}` },
      }));
      for (const { path } of files.slice(0, removed)) unlinkSync(path);

      const origin = 'http://127.0.0.1:1234';
      const apiBase = `${origin}/v1`;
      const model = 'fixture-vision';
      const config = makeConfig({
        planner: {
          kind: 'api',
          provider: 'lm-studio',
          model,
          apiBase,
          contextLength: 200_000,
        },
      });
      const modelCache = makeModelCacheAccessor({
        providerModels: { 'lm-studio': [{ id: model, supportsImages: true }] },
      });
      const bodies: StreamRequestBody[] = [];
      vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url === `${origin}/api/v1/models` && request.method === 'GET') {
          return Response.json({ models: [{ key: model, type: 'llm' }] });
        }
        expect(request.url).toBe(`${apiBase}/chat/completions`);
        expect(request.method).toBe('POST');
        bodies.push(await request.json());
        if (bodies.length === 1) {
          return Response.json(
            { error: { message: "Unsupported parameter: 'response_format'" } },
            { status: 400 },
          );
        }
        return makeOpenAiSseResponse([{ content: JSON.stringify({ result: makePlanProposal() }) }]);
      });
      try {
        const result = await plan({
          script: [],
          config,
          feature: message.text,
          attachments: message.images,
          planner: createApiPlanner(config, 'planner', undefined, modelCache),
        });
        expect(result.result.disposition).toBe('ready-for-tasks');
      } finally {
        vi.unstubAllGlobals();
      }

      expect(bodies).toHaveLength(2);
      expect(bodies[0]?.response_format).toMatchObject({ type: 'json_schema' });
      expect(bodies[1]).not.toHaveProperty('response_format');
      for (const [index, body] of bodies.entries()) {
        const content = body.messages.findLast(({ role }) => role === 'user')?.content;
        expect(content, `request ${index + 1}`).toEqual(
          expectedParts.length === 0
            ? expect.any(String)
            : [{ type: 'text', text: expect.any(String) }, ...expectedParts],
        );
        const text =
          typeof content === 'string'
            ? content
            : content?.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
        expect(text?.split(message.text)).toHaveLength(2);
        for (const { id } of files.slice(0, removed)) {
          expect(text?.split(id + '.png')).toHaveLength(2);
        }
        expect(text?.match(/= attached image \d+/g) ?? []).toHaveLength(expectedParts.length);
        if (expectedParts.length > 0) {
          expect(text?.split(imageLegend(files.slice(removed)))).toHaveLength(2);
        }
      }
    },
  );

  it.each(['claude-code', 'api'] as const)(
    'B %s: a typed repair reports a file removed after the first call',
    async (tool) => {
      const missing = screenshot('before-repair');
      const available = screenshot('through-repair');
      const message = imageMessage('Use both references.', missing, available);
      const sent: { prompt: string; images: Attachment[] }[] = [];
      const native = tool === 'claude-code';
      const result = await plan({
        script: [],
        attachments: message.images,
        feature: message.text,
        planner: {
          capabilities: { ...vision, supportsSessionResume: native },
          typedCall: (ctx) => ({
            seat: ctx.seat,
            typedOutput: 'fallback',
            canResume: native,
            invoke: async ({ prompt }) => {
              sent.push({ prompt, images: ctx.images ?? [] });
              if (sent.length === 1) {
                unlinkSync(missing.path);
                return makeRunnerCallResult({
                  status: 'completed',
                  text: 'invalid',
                  nativeSessionId: native ? 'thread-repair' : null,
                });
              }
              return makeRunnerCallResult({
                status: 'completed',
                text: JSON.stringify({ result: makePlanProposal() }),
              });
            },
          }),
        },
      });
      expect(result.result.disposition).toBe('ready-for-tasks');
      expect(sent[0]?.images).toEqual([missing, available]);
      expect(sent[1]?.images).toEqual(native ? [] : [available]);
      expect(sent[1]?.prompt.split('before-repair.png')).toHaveLength(2);
      expect(sent[1]?.prompt.split(message.text)).toHaveLength(native ? 1 : 2);
    },
  );

  it('L1: keeps a current caption that matches the transport legend exactly', async () => {
    const image = screenshot('authored-caption');
    const authored = 'Copy this example.' + imageLegend([image]);
    const typedCall = typedCallAnswering(async (prompt, ctx) => {
      const [user] = await prepareOpenAiMessages([{ role: 'user', content: prompt }], ctx.images);
      expect(user?.content).toEqual([
        { type: 'text', text: prompt + imageLegend([image]) },
        expect.objectContaining({ type: 'image_url' }),
      ]);
      expect(prompt.split(authored)).toHaveLength(2);
      return makePlanProposal();
    });
    const result = await plan({
      script: [],
      feature: authored,
      attachments: [image],
      planner: { capabilities: vision, typedCall },
    });
    expect(result.result.disposition).toBe('ready-for-tasks');
  });

  it('L2: preserves an authored legend and appends the legend for the remaining image', async () => {
    const keep = screenshot('keep');
    const missing = screenshot('missing');
    unlinkSync(missing.path);
    const authored = 'Copy this example.' + imageLegend([keep, missing]);
    const typedCall = typedCallAnswering(async (prompt, ctx) => {
      const [user] = await prepareOpenAiMessages([{ role: 'user', content: prompt }], ctx.images);
      expect(user?.content).toEqual([
        { type: 'text', text: prompt + imageLegend([keep]) },
        expect.objectContaining({ type: 'image_url' }),
      ]);
      expect(prompt.split(authored)).toHaveLength(2);
      return makePlanProposal();
    });
    const result = await plan({
      script: [],
      feature: authored,
      attachments: [keep, missing],
      planner: { capabilities: vision, typedCall },
    });
    expect(result.result.disposition).toBe('ready-for-tasks');
  });

  it('L4: the legend of two messages uses the order of their words', async () => {
    const first = imageMessage('Opening words.', screenshot('legend-opening'));
    const queued = imageMessage('Queued words.', screenshot('legend-queued'));
    const typedCall = typedCallAnswering(async (prompt, ctx) => {
      const [user] = await prepareOpenAiMessages([{ role: 'user', content: prompt }], ctx.images);
      expect(prompt.indexOf(queued.text)).toBeLessThan(prompt.indexOf(first.text));
      expect(user?.content).toEqual([
        { type: 'text', text: prompt + imageLegend([...queued.images, ...first.images]) },
        expect.objectContaining({ type: 'image_url' }),
        expect.objectContaining({ type: 'image_url' }),
      ]);
      return makePlanProposal();
    });
    const result = await plan({
      script: [],
      feature: first.text,
      attachments: first.images,
      state: (state) => ({ ...state, messageQueue: [queuedCorrection('legend-queue', queued)] }),
      planner: { capabilities: vision, typedCall },
    });
    expect(result.result.disposition).toBe('ready-for-tasks');
  });

  it('supplies the cold resume instruction once in an expired PLAN repair', async () => {
    const ref = setupProject(dirs);
    const state = {
      ...transition(createInitialState('greet people'), { type: 'START' }),
      plannerSessionId: 'native-1',
    };
    saveState(ref, state);
    const { bus } = makeBusRecorder();
    const steer = plainUserMessage('Keep the cold-resume sidebar.');
    const steerId = publishResumedSteer({ ...ref, bus, state, steer });
    const continuation = await resumeContinuation({
      ref,
      state,
      steer,
      reviewNone: false,
      ...{ steerId },
    });
    const typed = scriptedTypedCall([
      uncoveredPlan,
      sessionResumeExpiredError('native-1', 'Session expired'),
      makePlanProposal(),
    ]);
    const result = await runPlanningPhase({
      wctx: {
        ...ref,
        bus,
        continuation,
        config: makeConfig(),
        callbacks: makeCallbacks({ onApprovalNeeded: async () => ({ approved: true }) }).callbacks,
        metadata: TEST_METADATA,
        sinks: TEST_SINKS,
      },
      planner: makePlanner({
        typedCall: typed.typedCall,
        capabilities: { ...vision, supportsSessionResume: true },
      }),
      state,
      feature: 'greet people',
    });
    expect(result.disposition).toBe('ready-for-tasks');
    const freshText = [
      typed.prompts.at(-1),
      ...(typed.contexts.at(-1)?.priorMessages ?? []).map(({ content }) => content),
    ].join('\n');
    expect(freshText.split(steer.text)).toHaveLength(2);
  });

  it.each(['cold clarification', 'missing at clarification', 'missing at typed repair'] as const)(
    'delivers standing steer images for %s',
    async (mode) => {
      const first = await plan({ script: [questions(1)] });
      const ref = { projectDir: first.projectDir, sessionId: first.sessionId };
      const state = {
        ...first.result.state,
        pendingPlannerConversation: undefined,
      };
      saveState(ref, state);
      const missing = screenshot('old', join(ref.projectDir, 'old.png'));
      const available = screenshot('new', join(ref.projectDir, 'new.png'));
      for (const { path } of [missing, available]) writeFileSync(path, 'image');
      const steer = imageMessage('Use the supplied palette.', missing, available);
      const continuation = await resumeContinuation({ ref, state, steer, reviewNone: false });
      const { bus, events } = makeBusRecorder();
      const typed = scriptedTypedCall(
        mode === 'missing at typed repair'
          ? ['invalid output', makePlanProposal()]
          : mode === 'cold clarification'
            ? [questions(1)]
            : [questions(1), makePlanProposal()],
      );
      const planOptions = {
        wctx: {
          ...ref,
          bus,
          continuation,
          config: makeConfig(),
          callbacks: makeCallbacks({
            onApprovalNeeded: async () => ({ approved: true }),
            ...(mode === 'missing at clarification' && {
              onPlannerReply: async () => {
                unlinkSync(missing.path);
                return plainUserMessage('Blue accent.');
              },
            }),
          }).callbacks,
          metadata: TEST_METADATA,
          sinks: TEST_SINKS,
        },
        planner: makePlanner({
          capabilities: vision,
          typedCall: (context) => {
            const call = typed.typedCall(context);
            return {
              ...call,
              invoke: (input) => {
                for (const { path } of context.images ?? []) readFileSync(path);
                if (mode === 'missing at typed repair' && typed.prompts.length === 0) {
                  unlinkSync(missing.path);
                }
                return call.invoke(input);
              },
            };
          },
        }),
        state,
        feature: 'greet people',
      };
      const result = await runPlanningPhase(planOptions);
      if (mode === 'cold clarification') {
        const saved = loadState(ref);
        if (saved === null) throw new Error('The planner did not save its question');
        const next = scriptedTypedCall([makePlanProposal()]);
        const continued = await runPlanningPhase({
          ...planOptions,
          wctx: {
            ...planOptions.wctx,
            continuation: await resumeContinuation({
              ref,
              state: saved,
              steer: undefined,
              reviewNone: false,
            }),
            callbacks: makeCallbacks({
              onApprovalNeeded: async () => ({ approved: true }),
              onPlannerReply: async () => plainUserMessage('Blue accent.'),
            }).callbacks,
          },
          planner: makePlanner({ capabilities: vision, typedCall: next.typedCall }),
          state: saved,
        });
        expect(continued.disposition).toBe('ready-for-tasks');
        expect(next.prompts[0]).toContain(steer.text);
        expect(next.contexts[0]?.images).toEqual(steer.images);
        return;
      }
      expect(result.disposition).toBe('ready-for-tasks');
      expect(typed.contexts.at(-1)?.images).toEqual([available]);
      expect(typed.prompts.at(-1)).toContain(
        mode === 'missing at clarification' ? 'Blue accent.' : steer.text,
      );
      expect(events.filter((event) => event.type === 'warning')).toContainEqual(
        expect.objectContaining({ message: expect.stringContaining('old.png: file not found') }),
      );
    },
  );

  it.each(['text', 'image', 'identical earlier instruction'] as const)(
    'replays an expired PLAN repair with one copy of its %s steer',
    async (mode) => {
      const steer =
        mode === 'image'
          ? imageMessage('Keep the sidebar.', screenshot('sidebar'))
          : plainUserMessage('Keep the sidebar.');
      const typed = scriptedTypedCall([
        makePlanProposal(),
        uncoveredPlan,
        sessionResumeExpiredError('native-1', 'Session expired'),
        makePlanProposal(),
      ]);
      let stop: (() => void) | null = null;
      const run = await plan({
        script: [],
        planner: {
          capabilities: { ...vision, supportsSessionResume: true },
          typedCall: (context) => {
            const call = typed.typedCall(context);
            return {
              ...call,
              invoke: (input) => {
                if (typed.prompts.length === 0) stop?.();
                return call.invoke(input);
              },
            };
          },
        },
        setup: (projectDir) => {
          if (mode === 'identical earlier instruction') {
            appendMessage(
              { projectDir, sessionId: 'sess-planning' },
              {
                role: 'user',
                phase: 'planning',
                text: steer.displayText,
              },
            );
          }
        },
        state: (state) => ({ ...state, plannerSessionId: 'native-1' }),
        callbacks: { onContinuationNeeded: async () => steer },
        sinks: {
          ...TEST_SINKS,
          setAbortHandler: (handler) => {
            stop = handler;
          },
        },
      });
      expect(run.result.disposition).toBe('ready-for-tasks');
      expect(typed.prompts).toHaveLength(4);
      const fresh = typed.contexts.at(-1);
      expect(typed.prompts.at(-1)?.split(steer.text)).toHaveLength(2);
      expect(
        (fresh?.priorMessages ?? []).filter(({ content }) => content === steer.text),
      ).toHaveLength(mode === 'identical earlier instruction' ? 1 : 0);
      expect(fresh?.images ?? []).toEqual(steer.images);
    },
  );

  it.each([
    { source: 'direct', round: 1, expired: false },
    { source: 'queued', round: 2, expired: false },
    { source: 'legacy queue', round: 1, expired: true },
  ] as const)(
    'sends the answer when a $source correction disappears in round $round (expired=$expired)',
    async ({ source, round, expired }) => {
      const images: Attachment[] = [];
      const typed = scriptedTypedCall([
        ...Array.from({ length: round }, (_, index) => questions(index + 1)),
        ...(expired ? [sessionResumeExpiredError('native-1', 'Session expired')] : []),
        makePlanProposal(),
      ]);
      let replies = 0;
      const answer = 'Keep the blue accent.';
      const run = await plan({
        script: [],
        setup: (dir) => {
          for (const id of ['missing-layout', 'available-layout']) {
            const path = join(dir, `${id}.png`);
            writeFileSync(path, 'image');
            images.push(screenshot(id, path));
          }
        },
        state: (state) => {
          const message = imageMessage('Use both layouts.', ...images);
          const queued = { ...queuedCorrection('q1', message), drainedAt: '2026-10-10T00:01:00Z' };
          return {
            ...state,
            ...(expired && { plannerSessionId: 'native-1' }),
            ...(source !== 'direct' && { messageQueue: [queued] }),
            rewindPending: {
              target: 'plan',
              comment:
                source === 'legacy queue' ? formatDrainedMessages([queued]).trim() : message.text,
              ...(source !== 'legacy queue' && { attachments: images }),
            },
          };
        },
        planner: {
          capabilities: { ...vision, supportsSessionResume: expired },
          typedCall: (context) => {
            const call = typed.typedCall(context);
            return {
              ...call,
              invoke: (input) => {
                for (const { path } of context.images ?? []) readFileSync(path);
                return call.invoke(input);
              },
            };
          },
        },
        callbacks: {
          onPlannerReply: async () => {
            if (++replies === round) {
              const missing = images[0];
              if (missing === undefined) throw new Error('Missing fixture');
              unlinkSync(missing.path);
            }
            return plainUserMessage(answer);
          },
        },
      });
      expect(typed.contexts[0]?.images).toEqual(images);
      expect(run.result.disposition).toBe('ready-for-tasks');
      expect(typed.prompts.at(-1)).toContain(answer);
      expect(typed.contexts.at(-1)?.images).toEqual(images.slice(1));
      expect(
        run.events.filter(
          (event) => event.type === 'warning' && event.message.includes('missing-layout.png'),
        ),
      ).toEqual([expect.objectContaining({ message: expect.stringContaining('file not found') })]);
    },
  );

  it('keeps plan-check repair short when its native thread heard the queued instruction', async () => {
    const typed = scriptedTypedCall([uncoveredPlan, makePlanProposal()]);
    const run = await plan({
      script: [],
      planner: {
        typedCall: typed.typedCall,
        capabilities: { ...vision, supportsSessionResume: true },
      },
      state: (state) => ({
        ...state,
        plannerSessionId: 'native-1',
        messageQueue: [
          queuedCorrection('q1', imageMessage('Keep the sidebar.', screenshot('queued'))),
        ],
      }),
    });
    expect(run.result.disposition).toBe('ready-for-tasks');
    expect(typed.prompts[0]).toContain('Keep the sidebar.');
    expect(typed.prompts[1]).not.toContain('Keep the sidebar.');
    expect(typed.contexts.map(({ images }) => images?.map(({ id }) => id) ?? [])).toEqual([
      ['queued'],
      [],
    ]);
  });

  it.each([
    { source: 'direct', turns: 1 },
    { source: 'direct', turns: 2 },
    { source: 'direct', turns: 2, repair: true },
    { source: 'queued', turns: 2 },
    { source: 'legacy queue', turns: 1 },
    { source: 'direct', turns: 1, replyImage: true },
    { source: 'direct', turns: 1, expired: true },
  ])(
    'keeps standing correction images on $source PLAN calls after $turns clarification round(s) repair=$repair reply=$replyImage expired=$expired',
    async ({ source, turns, repair, replyImage, expired }) => {
      const questions: PlanResult = {
        kind: 'questions',
        questions: [{ id: 'layout', choices: null, default: 'Blue', text: 'Which color?' }],
      };
      let correction = screenshot('layout');
      const reply = screenshot('reply');
      const run = await plan({
        script: [
          ...Array.from({ length: turns }, () => questions),
          ...(expired ? [sessionResumeExpiredError('native-1', 'Session expired')] : []),
          ...(repair ? [uncoveredPlan] : []),
          makePlanProposal(),
        ],
        setup: (projectDir) => {
          correction = screenshot('layout', join(projectDir, 'layout.png'));
          writeFileSync(correction.path, 'image');
        },
        state: (state) => {
          const words = 'Copy [image:layout].';
          const queued = {
            ...queuedCorrection('q1', { ...plainUserMessage(words), images: [correction] }),
            drainedAt: '2026-10-10T00:01:00Z',
          };
          return {
            ...state,
            ...(expired && { plannerSessionId: 'native-1' }),
            ...(source !== 'direct' && { messageQueue: [queued] }),
            rewindPending: {
              target: 'plan',
              comment: source === 'legacy queue' ? formatDrainedMessages([queued]).trim() : words,
              ...(source !== 'legacy queue' && { attachments: [correction] }),
            },
          };
        },
        planner: { capabilities: { ...vision, supportsSessionResume: expired === true } },
        callbacks: {
          onPlannerReply: async () =>
            replyImage
              ? { ...plainUserMessage('Blue [image:reply].'), images: [reply] }
              : plainUserMessage('Blue.'),
        },
      });
      expect(run.result.disposition).toBe('ready-for-tasks');
      for (const [index, ctx] of run.contexts.entries()) {
        if (expired && index < run.contexts.length - 1) continue;
        expect(run.prompts[index]).toContain('Copy [image:layout].');
        expect(ctx.images?.map(({ id }) => id) ?? []).toEqual([
          'layout',
          ...(replyImage && index > 0 ? ['reply'] : []),
        ]);
      }
    },
  );

  const literalLegend =
    '\n\nImages referenced above, in attachment order:\n[image:example] = attached image 1';

  it.each([
    'draft',
    'attached text',
    'queued message',
    'standing correction',
    'clarification reply',
    'restored history',
    'dropped image',
    'plan-check repair',
    'expired session',
  ] as const)('preserves the authored attachment example in %s', async (source) => {
    const literal = 'Keep this exact example.' + literalLegend;
    const message = plainUserMessage(literal);
    const attachment = screenshot('actual');
    const expired = source === 'expired session';
    const run = await plan({
      script: [
        ...(source === 'clarification reply'
          ? [
              {
                kind: 'questions' as const,
                questions: [{ id: 'layout', choices: null, default: 'Blue', text: 'Which color?' }],
              },
            ]
          : []),
        ...(source === 'plan-check repair' ? [uncoveredPlan] : []),
        ...(expired ? [sessionResumeExpiredError('native-1', 'Session expired')] : []),
        makePlanProposal(),
      ],
      planner: {
        capabilities: {
          ...vision,
          supportsImages: source !== 'dropped image',
          supportsSessionResume: expired,
        },
      },
      feature: [
        'queued message',
        'standing correction',
        'clarification reply',
        'restored history',
      ].includes(source)
        ? 'Greet people.'
        : source === 'attached text'
          ? 'Read the attached document.\n\n--- file: guide.md ---\n' + literal
          : literal,
      attachments: source === 'dropped image' || source === 'draft' ? [attachment] : [],
      state: (state) => ({
        ...state,
        ...(expired && { plannerSessionId: 'native-1' }),
        ...(source === 'standing correction' && {
          rewindPending: { target: 'plan' as const, comment: literal },
        }),
        ...(source === 'queued message' && { messageQueue: [queuedCorrection('q1', message)] }),
      }),
      ...(source === 'restored history' && {
        resumeHolder: { messages: [{ role: 'user' as const, content: literal }] },
      }),
      callbacks: { onPlannerReply: async () => message },
    });
    expect(run.result.disposition).toBe('ready-for-tasks');
    if (source === 'restored history') {
      expect(run.contexts[0]?.priorMessages).toEqual([{ role: 'user', content: literal }]);
    } else {
      expect(run.prompts.at(-1)).toContain(literal);
    }
  });

  it('carries earlier queued messages on every fresh PLAN turn', async () => {
    const ref = { projectDir: '', sessionId: 'sess-planning' };
    const calls: { prompt: string; images: string[] }[] = [];
    const order: string[] = [];
    let queuedTwo: string | undefined;
    const typedCall = typedCallAnswering((prompt, ctx) => {
      calls.push({ prompt, images: (ctx.images ?? []).map((image) => image.id) });
      if (calls.length === 2) return questions(2);
      if (calls.length > 1) return makePlanProposal();
      const state = loadState(ref);
      if (state === null) throw new Error('state not saved');
      queuedTwo = enqueueUserMessage({
        ...ref,
        state,
        bus: makeBusRecorder().bus,
        phase: 'planning',
        message: imageMessage('QUEUED-TWO', screenshot('shot-two')),
        reviewNone: false,
      }).message?.id;
      return questions(1);
    });
    const drainedName = (id: string) =>
      id === 'queued-one' ? 'one' : id === queuedTwo ? 'two' : id;

    const run = await plan({
      script: [],
      planner: {
        typedCall,
        capabilities: { ...makePlanner().capabilities, supportsImages: true },
      },
      attachments: [screenshot('shot-attached')],
      feature: imageMessage('INITIAL', screenshot('shot-attached')).text,
      setup: (projectDir) => {
        ref.projectDir = projectDir;
      },
      state: (state) => ({
        ...state,
        messageQueue: [
          {
            ...imageMessage('QUEUED-ONE', screenshot('shot-one')),
            id: 'queued-one',
            queuedAt: '2026-10-10T00:00:00Z',
            phase: 'planning',
            deliveredViaNative: false,
            nativeDeliveryState: 'pending',
          },
        ],
      }),
      callbacks: {
        onPlannerReply: async ({ questions: asked }) =>
          asked[0]?.id === 'q1a'
            ? imageMessage('ANSWER-ONE', screenshot('shot-answer'))
            : plainUserMessage('ANSWER-TWO'),
      },
      onEvent: (event) => {
        if (event.type === 'user_message' && event.text.startsWith('ANSWER-'))
          order.push(`answer ${event.text}`);
        if (event.type === 'queue_drained') {
          order.push(`drained ${(event.ids ?? []).map(drainedName).join(', ')}`);
        }
      },
    });

    expect.soft(calls.map((call) => call.images)).toEqual([
      ['shot-one', 'shot-attached'],
      ['shot-one', 'shot-two', 'shot-attached', 'shot-answer'],
      ['shot-one', 'shot-two', 'shot-attached', 'shot-answer'],
    ]);
    for (const [index, { prompt }] of calls.entries()) {
      expect.soft(prompt.split('QUEUED-ONE'), `turn ${index + 1}`).toHaveLength(2);
      expect
        .soft(prompt.split('QUEUED-TWO'), `turn ${index + 1}`)
        .toHaveLength(index === 0 ? 1 : 2);
    }
    expect(calls[1]?.prompt).toContain('ANSWER-ONE');
    expect(calls[2]?.prompt).toContain('ANSWER-TWO');
    expect(order).toEqual([
      'drained one',
      expect.stringContaining('answer ANSWER-ONE'),
      'drained two',
      'answer ANSWER-TWO',
    ]);
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  it('says a correction once to a planner on its own session, on the turn that opens the session', async () => {
    const rewindPending = { target: 'plan' as const, comment: 'Split the greeting module' };
    const run = await plan({
      script: [questions(1), makePlanProposal()],
      state: (state) => ({ ...state, rewindPending, plannerSessionId: 'native-1' }),
      planner: {
        capabilities: { ...makePlanner().capabilities, supportsSessionResume: true },
      },
      callbacks: { onPlannerReply: vi.fn().mockResolvedValue(plainUserMessage('use src/b.ts')) },
    });

    expect(run.prompts[0]).toContain('Split the greeting module');
    expect(run.prompts[1]).toContain('use src/b.ts');
    expect(run.prompts[1]).not.toContain('Split the greeting module');
    expect(run.result.disposition).toBe('ready-for-tasks');
  });

  it('answers only the open round with the steer a stopped run continued with, and asks the user the next round', async () => {
    const first = await plan({ script: [questions(1)] });
    const saved = loadState(first);
    if (saved === null) throw new Error('state not saved');
    const holder = await resumeContinuation({
      reviewNone: false,
      ref: first,
      state: saved,
      steer: plainUserMessage('STEER-ANSWER use src/b.ts'),
    });
    const onPlannerReply = vi.fn().mockResolvedValue(plainUserMessage('ROUND-TWO use terse'));
    const { bus, events } = makeBusRecorder();
    const typed = scriptedTypedCall([questions(2), makePlanProposal()]);

    const result = await runPlanningPhase({
      wctx: {
        projectDir: first.projectDir,
        sessionId: first.sessionId,
        config: makeConfig(),
        callbacks: makeCallbacks({ onPlannerReply }).callbacks,
        bus,
        metadata: TEST_METADATA,
        sinks: TEST_SINKS,
        continuation: holder,
      },
      planner: makePlanner({ typedCall: typed.typedCall }),
      state: saved,
      feature: 'greet people',
    });

    expect(
      onPlannerReply.mock.calls.map(([asked]) =>
        asked.questions.map((question: { id: string }) => question.id),
      ),
    ).toEqual([['q2a', 'q2b']]);
    expect(events.flatMap((event) => (event.type === 'user_message' ? [event.text] : []))).toEqual([
      'STEER-ANSWER use src/b.ts',
      'ROUND-TWO use terse',
    ]);
    expect(typed.prompts[0]).toContain('STEER-ANSWER use src/b.ts');
    expect(typed.prompts[1]).toContain('ROUND-TWO use terse');
    expect(result.disposition).toBe('ready-for-tasks');
  });

  async function heartbeatLog(end: 'plan' | 'throw'): Promise<string[]> {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const log: string[] = [];
    let calls = 0;
    const typedCall = typedCallAnswering(async () => {
      calls += 1;
      log.push(`call ${calls}`);
      await vi.advanceTimersByTimeAsync(HEARTBEAT_THRESHOLD_MS);
      if (calls === 1) return questions(1);
      if (end === 'throw') throw new Error('The planner process exited');
      return makePlanProposal();
    });
    const run = await plan({
      script: [],
      planner: { typedCall },
      callbacks: {
        onPlannerReply: async () => {
          log.push('reply');
          await vi.advanceTimersByTimeAsync(HEARTBEAT_THRESHOLD_MS);
          return plainUserMessage('');
        },
      },
      onEvent: (event) => {
        if (event.type === 'planner_heartbeat') log.push('heartbeat');
        if (event.type === 'error') log.push('error');
      },
    });
    log.push(`returned ${run.result.disposition}`);
    await vi.advanceTimersByTimeAsync(HEARTBEAT_THRESHOLD_MS * 2);
    return log;
  }

  it('stops the heartbeat of each planner call once the call answers', async () => {
    expect(await heartbeatLog('plan')).toEqual([
      'call 1',
      'heartbeat',
      'reply',
      'call 2',
      'heartbeat',
      'returned ready-for-tasks',
    ]);
  });

  it('stops the heartbeat of a planner call that throws, and then reports the failure', async () => {
    expect(await heartbeatLog('throw')).toEqual([
      'call 1',
      'heartbeat',
      'reply',
      'call 2',
      'heartbeat',
      'error',
      'returned terminal',
    ]);
  });

  it('clears an earlier failure once a stop cut a call mid-step and the run continues the call', async () => {
    const abort: { call: (() => void) | null } = { call: null };
    let calls = 0;
    const steerImage = screenshot('steer');
    const { path } = steerImage;
    const message = {
      ...plainUserMessage('keep it small'),
      images: [steerImage],
      attachedInputs: [{ kind: 'image' as const, path }],
    };
    const typedCall = typedCallAnswering(async (prompt, context) => {
      calls += 1;
      if (calls > 1) {
        expect(prompt).toContain(message.text);
        expect(prompt).not.toContain(path);
        expect(context.images).toBeUndefined();
        return makePlanProposal();
      }
      abort.call?.();
      throw new DOMException('The operation was aborted', 'AbortError');
    });
    const { projectDir, sessionId } = setupProject(dirs);
    const state: WorkflowState = {
      ...transition(createInitialState('greet people'), { type: 'START' }),
      lastFailure: {
        step: { kind: 'planner', call: 'plan' },
        message: 'An earlier plan call failed',
        at: '2026-01-01T00:00:00.000Z',
      },
    };
    saveState({ projectDir, sessionId }, state);
    const { bus, events } = makeBusRecorder();

    const result = await runPlanningPhase({
      wctx: {
        projectDir,
        sessionId,
        config: makeConfig(),
        callbacks: makeCallbacks({
          onContinuationNeeded: async () => message,
        }).callbacks,
        bus,
        metadata: TEST_METADATA,
        sinks: {
          setAbortHandler: (handler) => {
            abort.call = handler;
          },
          setQueueHandler: () => {},
        },
      },
      planner: makePlanner({ typedCall }),
      state,
      feature: 'greet people',
    });

    expect(events.filter((event) => event.type === 'turn_interrupted')).toHaveLength(1);
    expect(calls).toBe(2);
    expect(events.filter((event) => event.type === 'planner_attachments_dropped')).toEqual([
      expect.objectContaining({ count: 1 }),
    ]);
    expect(result.disposition).toBe('ready-for-tasks');
    for (const saved of [result.state, loadState({ projectDir, sessionId })]) {
      expect(saved?.lastFailure).toBeUndefined();
      expect(saved?.interruptedStep).toBeUndefined();
    }
  });
});

it('review F1: a second fresh turn after restart keeps the previously drained queue', async () => {
  const ref = setupProject(dirs);
  const initial = transition(createInitialState('greet people'), { type: 'START' });
  saveState(ref, initial);
  const { bus } = makeBusRecorder();
  const image = screenshot('reference');
  const words = 'Use the queued reference for the greeting.';
  const queued = enqueueUserMessage({
    ...ref,
    bus,
    state: initial,
    phase: 'planning',
    message: imageMessage(words, image),
    reviewNone: false,
  });
  const wctx = {
    ...ref,
    config: makeConfig(),
    bus,
    metadata: TEST_METADATA,
    sinks: TEST_SINKS,
    callbacks: makeCallbacks().callbacks,
  };
  const stopped = await runPlanningPhase({
    wctx: { ...wctx, callbacks: { ...wctx.callbacks, onPlannerReply: async () => undefined } },
    state: queued.state,
    feature: initial.feature,
    planner: makePlanner({
      capabilities: vision,
      typedCall: scriptedTypedCall([questions(1)]).typedCall,
    }),
  });
  expect(stopped.disposition).toBe('terminal');
  const state = loadState(ref);
  if (!state?.pendingPlannerConversation) throw new Error('Expected a pending planning question');
  const resumed = scriptedTypedCall([questions(2), makePlanProposal()]);
  await runPlanningPhase({
    wctx: {
      ...wctx,
      callbacks: makeCallbacks({ onPlannerReply: async () => plainUserMessage('Use the default') })
        .callbacks,
      resumeHolder: await buildResumeContext({ ref }),
    },
    state,
    feature: initial.feature,
    planner: makePlanner({ capabilities: vision, typedCall: resumed.typedCall }),
  });
  const deliveries = resumed.prompts.map((prompt, index) => ({
    words:
      [prompt, ...(resumed.contexts[index]?.priorMessages ?? []).map((entry) => entry.content)]
        .join('\n')
        .split(words).length - 1,
    images: (resumed.contexts[index]?.images ?? []).map(({ id }) => id),
  }));
  const expected = { words: 1, images: [image.id] };
  expect(deliveries).toEqual([expected, expected]);
});

const freshCalls = [
  { call: 'first after restart', preceding: [], restarts: true, clearedWords: 1 },
  { call: 'second after restart', preceding: [questions(1)], restarts: true, clearedWords: 0 },
  {
    call: 'expired thread',
    preceding: [sessionResumeExpiredError('native-1', 'Session expired')],
    restarts: false,
    clearedWords: 1,
  },
  { call: 'later turn', preceding: [uncoveredPlan], restarts: false, clearedWords: 0 },
];

const savedQueueCases = (['v3', 'current'] as const).flatMap((version) =>
  freshCalls.flatMap((call) => [
    { version, ...call, content: 'text only', expectedWords: 1, expectedImages: [] },
    {
      version,
      ...call,
      content: 'text with screenshot',
      expectedWords: 1,
      expectedImages: ['ref'],
    },
    {
      version,
      ...call,
      content: 'cleared entry',
      expectedWords: call.clearedWords,
      expectedImages: [],
    },
  ]),
);

it.each(savedQueueCases)(
  'fresh PLAN queue replay: $version, $call, $content',
  async ({ version, call, preceding, restarts, content, expectedWords, expectedImages }) => {
    const ref = setupProject(dirs);
    const { bus } = makeBusRecorder();
    const words = 'Use the queue reference for the greeting.';
    const cleared = content === 'cleared entry';
    const input =
      content === 'text only' ? plainUserMessage(words) : imageMessage(words, screenshot('ref'));
    const queued = queuedCorrection('queue-reference', input);
    const expired = call === 'expired thread';
    const initial = version === 'v3' ? makeLegacyV3State() : createInitialState('Add a greeting');
    const stored: WorkflowState = {
      ...initial,
      phase: 'planning',
      plannerSessionId: expired ? 'native-1' : null,
      messageQueue: [cleared ? queued : { ...queued, drainedAt: queued.queuedAt }],
    };
    saveState(ref, cleared ? transition(stored, { type: 'CLEAR_QUEUE' }) : stored);
    appendMessage(ref, {
      role: 'user',
      phase: 'planning',
      text: input.displayText,
      queuedAt: queued.queuedAt,
      ...(version === 'current' && { queueMessageId: queued.id, images: input.images }),
    });
    const state = loadState(ref);
    if (state === null) throw new Error('Expected a saved planning state');
    const typed = scriptedTypedCall([...preceding, makePlanProposal()]);
    const result = await runPlanningPhase({
      wctx: {
        ...ref,
        config: makeConfig(),
        bus,
        metadata: TEST_METADATA,
        sinks: TEST_SINKS,
        callbacks: makeCallbacks({
          onPlannerReply: async () => plainUserMessage('Use the default'),
        }).callbacks,
        ...(restarts && { resumeHolder: await buildResumeContext({ ref }) }),
      },
      state,
      feature: state.feature,
      planner: makePlanner({
        capabilities: { ...vision, supportsSessionResume: expired },
        typedCall: typed.typedCall,
      }),
    });

    expect(result.disposition).toBe('ready-for-tasks');
    expect(typed.prompts).toHaveLength(preceding.length + 1);
    const prompt = typed.prompts.at(-1);
    const context = typed.contexts.at(-1);
    expect(prompt).toContain('# Plan the change');
    const text = [prompt, ...(context?.priorMessages ?? []).map(({ content }) => content)].join(
      '\n',
    );
    expect({
      words: text.split(words).length - 1,
      images: context?.images?.map(({ id }) => id) ?? [],
    }).toEqual({ words: expectedWords, images: expectedImages });
  },
);
