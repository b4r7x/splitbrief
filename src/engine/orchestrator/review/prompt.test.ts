import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { reviewScopeFor } from '../../../core/review/scope.js';
import { ensureSessionDir } from '../../../core/sessions/spec-files.js';
import { cliPromptLimit } from '../../runners/cli-tools/registry.js';
import { buildStageContext } from '../validation/run.js';
import { reviewPlanData } from './plan.js';
import { prepareReviewCall, type ReviewPromptContext } from './prompt.js';
import { reviewRenders } from './renders.js';

it.each([
  { cause: 'check log', takesImages: false, trims: true },
  { cause: 'image legend and schema suffix', takesImages: true, trims: true },
  { cause: 'image a text-only reviewer cannot receive', takesImages: false, trims: false },
] as const)(
  'fits the input with $cause and reports trimming only when needed',
  async ({ cause, takesImages, trims }) => {
    const projectDir = createTempDir('review-trim');
    onTestFinished(() => cleanupTempDir(projectDir));
    const sessionId = 'trim';
    ensureSessionDir(projectDir, sessionId);
    const state = makeWorkflowState({ phase: 'final-review' });
    const { bus, events } = makeBusRecorder();
    const limit = cliPromptLimit('planner', 'codex');
    if (limit === undefined) throw new Error('Expected a Codex prompt limit.');
    const context: ReviewPromptContext = {
      projectDir,
      workspaceDir: projectDir,
      sessionId,
      bus,
      signal: undefined,
      runner: { kind: 'cli', tool: 'codex' },
      cadence: 'final',
      live: { get: () => state, set: () => {} },
      setTrackedState: undefined,
      integration: undefined,
      skillsContext: undefined,
      sent: { text: '', suffix: '', reviewInput: undefined, tooLarge: undefined },
      bounds: {
        baseline: { head: null, fingerprints: {}, runStartChangedFiles: [] },
        universe: { fullDiff: '', changedFiles: [], preRunFiles: [], setupFiles: [] },
        userFiles: new Set(),
        scope: reviewScopeFor(state, 'final'),
        reviewScope: {
          files: [],
          laterDiff: '',
          workspaceContext: [],
          description: '',
          provenance: {
            path: 'changes',
            status: 'available',
            promotedFiles: [],
            workspaceFiles: [],
            uncertainFiles: [],
            preRunFiles: [],
            setupFiles: [],
          },
        },
      },
      inputs: {
        spec: 'Check the greeting.',
        taskBriefs: '',
        plan: reviewPlanData(state),
        testChecks: buildStageContext({
          projectDir,
          config: makeConfig(),
          discoveredValidation: undefined,
          notices: { bus, phase: state.phase },
        }),
        evidencePaths: {
          validation: 'evidence.json',
          sessionLog: 'session.jsonl',
          drift: 'drift-report.json',
        },
        checksLog: 'x',
        wholeChecksLog: undefined,
        driftPromptSection: undefined,
        renders: reviewRenders({
          ledger: null,
          registry: new Map(),
          projectDir,
          seatSupportsImages: false,
          currentCandidateId: undefined,
        }),
        reviewChecksSection: undefined,
        preExistingChecks: [],
        seatTakesImages: takesImages,
        touchedNotSuggested: [],
        checkIds: [],
        checkResults: '',
        consultLog: '',
        triageLog: '',
        pendingInputs: [],
        fixCycle: 1,
        writesFiles: 'direct',
        planningAnswers: '',
        operatorInstructions: '',
      },
    };
    const { prompt: sample } = await prepareReviewCall(context, []);
    const suffix = 'schema';
    const boundary = limit.max - sample('').length - suffix.length + 1;
    const imagePath = join(projectDir, 'frame.png');
    writeFileSync(imagePath, 'image');
    const { prompt, images } = await prepareReviewCall(
      {
        ...context,
        inputs: {
          ...context.inputs,
          checksLog: 'x'.repeat(cause === 'check log' ? limit.max : boundary),
        },
      },
      cause === 'check log'
        ? []
        : [
            {
              id: 'render',
              kind: 'image',
              path: imagePath,
              mimeType: 'image/png',
              sizeBytes: 5,
            },
          ],
    );
    prompt(suffix);
    prompt(suffix);
    expect(events.flatMap((event) => (event.type === 'warning' ? [event.message] : []))).toEqual(
      trims ? ['Review input trimmed to fit OpenAI Codex CLI'] : [],
    );
    expect(images).toHaveLength(takesImages ? 1 : 0);
  },
);
