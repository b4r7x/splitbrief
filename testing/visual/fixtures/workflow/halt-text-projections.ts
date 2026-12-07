import type { EngineEvent, EventBus } from '../../../../src/engine/events/types.js';
import { VISUAL_FIXTURE_EPOCH as epoch } from '../common.js';
import { scenarioId } from '../../contracts/identifiers.js';
import type { WorkflowFixtureProjection } from './projections.js';
import { typedOutputError } from '../../../../src/engine/runners/typed-output.js';
import { buildSeatProtocolErrorRecoveryIssue } from '../../../../src/engine/orchestrator/recovery/builders/seat-protocol.js';
import { buildReviewInputTooLargeRecoveryIssue } from '../../../../src/engine/orchestrator/recovery/builders/review-input.js';
import { buildRunnerInputTooLargeRecoveryIssue } from '../../../../src/engine/orchestrator/recovery/builders/runner-defect.js';
import { runnerDefectRow } from '../../../../src/engine/orchestrator/recovery/builders/runner-defect.js';
import { createEventBus } from '../../../../src/engine/events/bus.js';
import { publishRecoveryPrompted } from '../../../../src/engine/orchestrator/publish/recovery.js';
import { publishError } from '../../../../src/engine/orchestrator/publish/notice.js';
import { makeHaltedState, makeImplState } from '../../../helpers/factories/workflow-state.js';
import { publishHaltedBriefStart } from '../../../helpers/events/task.js';
import { makeTask } from '../../../helpers/factories/task.js';
import { VISUAL_FIXTURE_PROJECT_DIR, VISUAL_WORKFLOW_SESSION_ID } from '../screen-fixtures.js';
import type { RecoveryIssue } from '../../../../src/core/schemas/recovery/schemas.js';
import type { WorkflowState } from '../../../../src/core/schemas/workflow/state.js';
import { reviewChangeFile } from '../../../../src/core/paths.js';

function publishedEvents(ts: number, publish: (bus: EventBus) => void): EngineEvent[] {
  const bus = createEventBus();
  const events: EngineEvent[] = [];
  bus.subscribe((event) => events.push(event));
  publish(bus);
  return events.map((event, index) => ({ ...event, ts: ts + index }));
}

const contractError = typedOutputError.seatProtocol({
  seat: 'reviewer',
  attempts: 2,
  transport: 'native',
  errors: [
    'The check command contains a shell operator. Choose a single command.',
    'Wrong or missing value in verdict.',
  ],
  answerPreview: '',
});

export const reviewContractRecoveryIssue: RecoveryIssue = buildSeatProtocolErrorRecoveryIssue({
  id: 'rec_visual_review_contract',
  error: contractError,
  phase: 'final-review',
  createdAt: new Date(epoch).toISOString(),
});

export const reviewContractErrorMessage: string = contractError.message;

export const reviewContractProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-review-contract'),
  feature: 'Add a multiply function',
  inputMode: 'question',
  sidebarVisible: false,
  config: { planner: { kind: 'cli', tool: 'claude-code', model: 'sonnet' } },
  get events(): EngineEvent[] {
    return publishedEvents(epoch + 1_000, (bus) => {
      publishError({ bus, phase: 'final-review', message: reviewContractErrorMessage });
      publishRecoveryPrompted(
        { bus, phase: 'final-review' },
        { projectDir: VISUAL_FIXTURE_PROJECT_DIR, sessionId: VISUAL_WORKFLOW_SESSION_ID },
        reviewContractRecoveryIssue,
        { kind: 'review', cycle: 0 },
      );
    });
  },
  get resumeState() {
    return makeImplState([makeTask({ id: 'T001', status: 'done' })], {
      feature: 'Add a multiply function',
      startedAt: new Date(epoch).toISOString(),
      phase: 'final-review',
      pendingRecovery: reviewContractRecoveryIssue,
    });
  },
};

/** Codex's own refusal of a prompt over its input limit, as the tool prints it. */
export const CODEX_INPUT_TOO_LARGE =
  'Error: turn/start: turn/start failed: Input exceeds the maximum length of 1048576 characters. (code -32602), data: {"input_error_code":"input_too_large","max_chars":1048576,"actual_chars":1106026}';

/**
 * The evidence a CLI implementer's write outside the workspace halts on, in the words the guard
 * writes.
 */
export const LEFT_ISOLATION_WRITE =
  'wrote to ../outside.txt (outside the workspace) with run_command: touch ../outside.txt';

/** A seat on the one tool with an input limit, with a fallback that has none. */
const CODEX_SEAT = {
  kind: 'cli',
  tool: 'codex',
  model: 'gpt-5-codex',
  fallback: { tool: 'claude-code' },
} as const;

export const reviewPromptTooLargeRecoveryIssue: RecoveryIssue =
  buildReviewInputTooLargeRecoveryIssue({
    id: 'rec_visual_review_prompt_too_large',
    phase: 'final-review',
    failure: {
      kind: 'input-too-large',
      figures: { unit: 'characters', size: 1_106_026, limit: 1_048_576 },
      promptSize: { characters: 1_106_026 },
      changeFile: reviewChangeFile(VISUAL_WORKFLOW_SESSION_ID),
      workspaceDir: `/state/splitbrief/trees/3f9a1c07b2de/${VISUAL_WORKFLOW_SESSION_ID}`,
    },
    tool: 'OpenAI Codex CLI',
    acceptAsIs: true,
    seatSwap: {
      seat: 'review',
      currentTool: 'codex',
      detectedTools: [
        { tool: 'codex', ready: true },
        { tool: 'claude-code', ready: true },
        { tool: 'opencode', ready: true },
      ],
    },
    createdAt: new Date(epoch).toISOString(),
  });

export const reviewPromptTooLargeProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-review-prompt-too-large'),
  feature: 'Add a multiply function',
  inputMode: 'question',
  sidebarVisible: false,
  config: { planner: CODEX_SEAT },
  get events(): EngineEvent[] {
    return publishedEvents(epoch + 100, (bus) =>
      publishError({
        bus,
        phase: reviewPromptTooLargeRecoveryIssue.phase,
        message: reviewPromptTooLargeRecoveryIssue.message,
        resetAt: reviewPromptTooLargeRecoveryIssue.resetAt ?? undefined,
      }),
    );
  },
  get resumeState() {
    return makeImplState([makeTask({ id: 'T001', status: 'done' })], {
      feature: 'Add a multiply function',
      startedAt: new Date(epoch).toISOString(),
      phase: 'final-review',
      pendingRecovery: reviewPromptTooLargeRecoveryIssue,
    });
  },
};

const BUILD_PROMPT_TASK = makeTask({ id: 'T001', title: 'Add multiply', status: 'in_progress' });

export const buildPromptTooLargeRecoveryIssue: RecoveryIssue =
  buildRunnerInputTooLargeRecoveryIssue({
    id: 'rec_visual_build_prompt_too_large',
    task: BUILD_PROMPT_TASK,
    phase: 'implementing',
    runner: CODEX_SEAT,
    toolMessage: CODEX_INPUT_TOO_LARGE,
    attempts: 1,
    seatSwap: {
      seat: 'build',
      currentTool: 'codex',
      detectedTools: [
        { tool: 'opencode', ready: true },
        { tool: 'claude-code', ready: true },
        { tool: 'codex', ready: true },
      ],
    },
    createdAt: new Date(epoch).toISOString(),
  });

function buildPromptTooLargeState(): WorkflowState {
  return makeHaltedState(
    makeImplState([BUILD_PROMPT_TASK], {
      feature: 'Add a multiply function',
      startedAt: new Date(epoch).toISOString(),
    }),
    buildPromptTooLargeRecoveryIssue,
  );
}

export const buildPromptTooLargeProjection: WorkflowFixtureProjection = {
  scenarioId: scenarioId('workflow-recovery-build-prompt-too-large'),
  feature: 'Add a multiply function',
  inputMode: 'question',
  sidebarVisible: false,
  config: { implementer: CODEX_SEAT },
  get events(): EngineEvent[] {
    return publishedEvents(epoch + 100, (bus) => {
      publishHaltedBriefStart(bus, buildPromptTooLargeState(), CODEX_SEAT);
      publishError({
        bus,
        phase: buildPromptTooLargeRecoveryIssue.phase,
        message: runnerDefectRow(
          buildPromptTooLargeRecoveryIssue,
          'OpenAI Codex CLI',
          CODEX_INPUT_TOO_LARGE,
        ),
      });
    });
  },
  get resumeState() {
    return buildPromptTooLargeState();
  },
};
