import { withStandaloneToolFileStart } from '../../engine/runners/internal-state.js';
import { join } from 'node:path';
import type { Command } from 'commander';
import chalk from 'chalk';
import { plainTheme } from '../../core/theme/resolve.js';
import type { Theme } from '../../core/theme/palette.js';
import { paint } from '../../core/theme/paint.js';
import { readActiveRunner } from '../../core/config/accessors/active-runner.js';
import {
  requireReviewSeat,
  resolveReviewerRunner,
} from '../../core/config/accessors/reviewer-runner.js';
import { getRunnerCatalogDisplayName } from '../../core/config/accessors/runner-config.js';
import { inferKindFromTool } from '../../core/config/runtime/build-runner.js';
import {
  resolveEffectiveConfig,
  type EffectiveConfigResult,
} from '../../core/config/runtime/effective-config.js';
import type { CLIOverrides } from '../../core/config/runtime/overrides/schema.js';
import {
  REVIEWS_DIR,
  REVIEW_CHANGE_FILE,
  REVIEW_FILE,
  REVIEW_JSON_FILE,
  SPLITBRIEF_DIR,
  isInternalGitStatusPath,
} from '../../core/paths.js';
import {
  deriveReviewOutcome,
  reviewOutcomeWord,
  type ReviewOutcome,
} from '../../core/review/verdict.js';
import { verdictCoverageErrors } from '../../core/review/scope.js';
import type { ReviewScope } from '../../core/review/scope.js';
import { renderReviewMarkdown } from '../../core/review/render.js';
import {
  REVIEW_VERDICT_JSON_SCHEMA,
  ReviewVerdictSchema,
  type ReviewVerdict,
} from '../../core/schemas/review/verdict.js';
import type { ReviewRecord } from '../../core/schemas/workflow/review-record.js';
import type { Reviewer } from '../../engine/planners/reviewer.js';
import { createReviewer } from '../../engine/runners/factory.js';
import { prepareReviewExecution } from '../../engine/runners/prepare-execution/prepare.js';
import type { PreparedReviewExecution } from '../../engine/runners/prepare-execution/prepared.js';
import { createCustomRunnerRuntime } from '../../engine/runners/custom/runtime.js';
import { requestTyped } from '../../engine/runners/typed-output.js';
import type { ArtifactApprovalReview } from '../../engine/runners/types.js';
import { buildFinalReviewPrompt } from '../../engine/spec/prompts/review/final.js';
import { reviewChangeText } from '../../engine/spec/prompts/review/changes.js';
import { runCommandSeatCall } from '../../engine/orchestrator/escalation/seat/call.js';
import { seatReadsChangeFile } from '../../core/runners/capabilities.js';
import { confinedWriteFile } from '../../lib/fs/confined.js';
import { writeConfinedSecureFileAsync } from '../../lib/fs/secure.js';
import { getCurrentDiff, getDiffSince } from '../../lib/git/diff.js';
import { getGitStatus } from '../../lib/git/files.js';
import {
  sanitizeTerminalDisplayText,
  stripTerminalControls,
} from '../../utils/display-text/sanitize.js';
import { nowIso } from '../../utils/format/time.js';
import {
  promptCustomRunnerArtifactApproval,
  promptCustomRunnerDisclosure,
} from '../custom-runner-prompts.js';
import { cliError, withCliErrors } from '../errors.js';
import { parseSeatSpecOption, type SeatSpec } from '../options/seat-spec.js';
import { parseGitRefOption } from '../options/parsers.js';
import { ALLOW_REPO_RUNNERS_HELP, allowUnverifiedAuthOption } from '../options/workflow.js';
import {
  assertGitRepo,
  canonicalizeProjectDir,
  ensureHeadlessConfig,
  loadConfigOrExit,
} from '../setup.js';
import { cliPreparationPolicy, preparedExecutionOrThrow } from '../preparation.js';

const NO_SPECIFICATION =
  'none — review for correctness, scope creep, and test coverage of the diff';
const NO_TASK_BRIEFS = 'none — this review has no briefs; the change below is the whole subject';
const NOTHING_TO_REVIEW = 'nothing to review';
// The same typed contract the run's final review uses; a one-shot review
// has no plan, so the required-results ids are empty.
const ONE_SHOT_SCOPE: ReviewScope = { kind: 'final', taskIds: [], criterionIds: [] };

type ReviewOpts = {
  project?: string;
  reviewer?: SeatSpec;
  base?: string;
  allowRepoRunners: boolean;
  allowUnverifiedAuth: boolean;
};

/** One review call; its stamp names both its runner session and its review folder. */
type ReviewRun = Readonly<{
  projectDir: string;
  opts: ReviewOpts;
  stamp: string;
  relativeDir: string;
}>;

interface ReviewCommandDeps {
  createReviewer?: typeof createReviewer | undefined;
  prepareReviewExecution?: typeof prepareReviewExecution | undefined;
  promptCustomRunnerArtifactApproval?: typeof promptCustomRunnerArtifactApproval | undefined;
}

function reviewStamp(now: Date): string {
  const iso = now.toISOString();
  return `${iso.slice(0, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}`;
}

function seatOverrides(seat: SeatSpec | undefined): CLIOverrides {
  if (seat === undefined) return {};
  return {
    reviewer: { tool: seat.tool, ...(seat.model !== undefined && { model: seat.model }) },
    ...(seat.effort !== undefined && { reviewerSpecEffort: seat.effort }),
    ...(seat.variant !== undefined && { reviewerSpecVariant: seat.variant }),
  };
}

function printReview(outcome: ReviewOutcome, relativePath: string, theme: Theme): void {
  console.log(`\n${chalk.bold('Verdict:')} ${reviewOutcomeWord(outcome)}`);
  for (const [severity, findings] of [
    ['critical', outcome.blocking],
    ['note', outcome.minor],
    ['note', outcome.outOfScope],
  ] as const) {
    for (const finding of findings)
      console.log(`  ${severity}: ${stripTerminalControls(finding.text)}`);
  }
  console.log(paint(theme.textDim, relativePath));
}

async function readReviewDiff(projectDir: string, baseRef: string | undefined): Promise<string> {
  const untracked = (await withCliErrors(() => getGitStatus(projectDir))).not_added.filter(
    (file) => !isInternalGitStatusPath(file),
  );
  return baseRef === undefined
    ? withCliErrors(() => getCurrentDiff(projectDir, untracked))
    : withCliErrors(() => getDiffSince(projectDir, baseRef, untracked));
}

function resolveReviewSeat(
  projectDir: string,
  opts: ReviewOpts,
  initialInvocation: EffectiveConfigResult | undefined,
) {
  const loaded = loadConfigOrExit(projectDir);
  // The review seat is named explicitly for this call: `readActiveRunner`
  // decides it once — the configured block, or the planner holding the seat —
  // and preparation then admits it as the reviewer slot, so the factory has
  // one path to take and no second reading of `config.reviewer` exists.
  const base = initialInvocation?.config ?? loaded.config;
  const reviewSource = resolveReviewerRunner(base).source;
  if (reviewSource === 'none' && opts.reviewer === undefined) {
    throw cliError('REVIEW is set to None; pass --reviewer to name a seat for this review.', 1);
  }
  // A REVIEW that inherits PLAN holds PLAN's settings, under the planner key.
  const reviewSettingsSeat: 'planner' | 'reviewer' =
    reviewSource === 'planner' && opts.reviewer === undefined ? 'planner' : 'reviewer';
  const declared = {
    ...base,
    reviewer: readActiveRunner({ config: base, role: 'reviewer' }),
  };
  const { config, warnings } = resolveEffectiveConfig({
    base: declared,
    ...(initialInvocation === undefined && { overrides: seatOverrides(opts.reviewer) }),
    loaderDiagnostics: loaded.loaderDiagnostics,
  });
  return {
    config,
    // A first run applied the seat flags when it chose the crew, so it holds their notices.
    configWarnings: [...(initialInvocation?.warnings ?? []), ...warnings],
    reviewSettingsSeat,
  };
}

async function prepareReviewer(
  run: ReviewRun,
  deps: ReviewCommandDeps,
  seat: ReturnType<typeof resolveReviewSeat>,
): Promise<{ execution: PreparedReviewExecution; reviewer: Reviewer }> {
  const { projectDir, opts } = run;
  const prepare = deps.prepareReviewExecution ?? prepareReviewExecution;
  const create = deps.createReviewer ?? createReviewer;
  const promptForArtifactApproval =
    deps.promptCustomRunnerArtifactApproval ?? promptCustomRunnerArtifactApproval;
  const interaction = process.stdin.isTTY ? 'interactive' : 'headless';
  const policy = cliPreparationPolicy({
    purpose: 'review',
    interaction,
    opts: {
      allowRepoRunners: opts.allowRepoRunners,
      allowUnverifiedAuth: opts.allowUnverifiedAuth,
    },
    onTieredApproval: (request) => promptCustomRunnerDisclosure({ request }),
  });
  const execution = preparedExecutionOrThrow(
    await prepare({
      projectDir,
      effectiveConfig: seat.config,
      configWarnings: seat.configWarnings,
      policy,
      signal: new AbortController().signal,
      reviewSettingsSeat: seat.reviewSettingsSeat,
    }),
    'prose',
    seat.reviewSettingsSeat,
  );

  const reviewer = await create(execution.config, {
    preparedConfig: execution.config,
    preparationId: execution.preparationId,
    gates: execution.gates,
    cliSeats: execution.cliSeats,
    slot: { role: 'reviewer' },
    customRuntime: createCustomRunnerRuntime({
      projectDir,
      sessionId: `review-${run.stamp}`,
      sweepStaleReviews: false,
      admission: policy,
      // A headless review reaches this gate only for a runner
      // `prepareCustomRunnerAdmission` already admitted, which headless
      // requires an explicit grant for — `--allow-repo-runners`, or the
      // owner-only trust receipt an earlier interactive confirmation wrote.
      // That consent covers the artifact this runner declares, so there is
      // no second prompt to give.
      onArtifactApproval: (_type: 'artifact', review: ArtifactApprovalReview) =>
        interaction === 'interactive'
          ? promptForArtifactApproval(review)
          : Promise.resolve({ approved: true as const }),
    }),
  });
  return { execution, reviewer };
}

async function requestVerdict(
  run: ReviewRun,
  diff: string,
  { execution, reviewer }: { execution: PreparedReviewExecution; reviewer: Reviewer },
): Promise<ReviewVerdict> {
  const { projectDir } = run;
  const baseRef = run.opts.base;
  const seat = requireReviewSeat(execution.config);
  const subject =
    baseRef === undefined ? 'the working tree' : `changes since ${stripTerminalControls(baseRef)}`;
  console.log(`Reviewing ${subject} (reviewer: ${getRunnerCatalogDisplayName(seat.runner)})\n`);

  const verdictSchema = ReviewVerdictSchema.superRefine((candidate, ctx) => {
    for (const message of verdictCoverageErrors(candidate, ONE_SHOT_SCOPE)) {
      ctx.addIssue({ code: 'custom', message });
    }
  });
  const changeFile = join(run.relativeDir, REVIEW_CHANGE_FILE);
  const readsChangeFile = seatReadsChangeFile(seat.runner);
  if (readsChangeFile) {
    await writeConfinedSecureFileAsync(projectDir, changeFile, reviewChangeText({ diff }));
  }
  return withCliErrors(async () => {
    const prompt = buildFinalReviewPrompt({
      spec: NO_SPECIFICATION,
      taskBriefs: NO_TASK_BRIEFS,
      ...(readsChangeFile
        ? { changeFile: { path: join(projectDir, changeFile), provenance: false } }
        : { diff }),
    });
    const typed = await runCommandSeatCall(
      { projectDir, runner: seat.runner, write: (line) => console.log(line) },
      (signal) =>
        requestTyped({
          prompt,
          schema: verdictSchema,
          jsonSchema: REVIEW_VERDICT_JSON_SCHEMA,
          schemaName: 'review_verdict',
          call: reviewer.typedCall({
            projectDir,
            seat: 'reviewer',
            callbacks: { onOutput: () => {}, signal },
          }),
        }),
    );
    if ('error' in typed) throw typed.error;
    return typed.value;
  });
}

function writeReviewRecord(run: ReviewRun, verdict: ReviewVerdict): ReviewOutcome {
  const outcome = deriveReviewOutcome(verdict, ONE_SHOT_SCOPE, new Map());
  const record: ReviewRecord = {
    cycle: 0,
    verdict,
    outcome: outcome.kind,
    verification: [],
    at: nowIso(),
  };
  confinedWriteFile(
    run.projectDir,
    join(run.relativeDir, REVIEW_JSON_FILE),
    `${JSON.stringify(record)}\n`,
  );
  const markdown = renderReviewMarkdown(verdict, [], outcome, [], []);
  const relativePath = join(run.relativeDir, REVIEW_FILE);
  confinedWriteFile(run.projectDir, relativePath, markdown);
  process.stdout.write(sanitizeTerminalDisplayText(markdown, { preserveLineBreaks: true }));
  printReview(outcome, relativePath, plainTheme());
  return outcome;
}

async function runReview(opts: ReviewOpts, deps: ReviewCommandDeps): Promise<void> {
  const projectDir = await canonicalizeProjectDir(opts);
  await assertGitRepo(projectDir);
  const diff = await readReviewDiff(projectDir, opts.base);
  if (diff.trim() === '') {
    if (opts.reviewer !== undefined) {
      const { config } = loadConfigOrExit(projectDir);
      inferKindFromTool(opts.reviewer.tool, {
        existing: readActiveRunner({ config, role: 'reviewer' }),
      });
    }
    console.log(NOTHING_TO_REVIEW);
    return;
  }
  const initialInvocation = await ensureHeadlessConfig({
    projectDir,
    overrides: seatOverrides(opts.reviewer),
  });
  const seat = resolveReviewSeat(projectDir, opts, initialInvocation);
  const stamp = reviewStamp(new Date());
  const run = { projectDir, opts, stamp, relativeDir: join(SPLITBRIEF_DIR, REVIEWS_DIR, stamp) };
  const prepared = await prepareReviewer(run, deps, seat);
  const verdict = await withStandaloneToolFileStart(projectDir, () =>
    requestVerdict(run, diff, prepared),
  );
  const outcome = writeReviewRecord(run, verdict);
  if (outcome.kind === 'fail') process.exitCode = 2;
}

export function registerReviewCommand(program: Command, deps: ReviewCommandDeps = {}): void {
  program
    .command('review')
    .description('Review the working-tree diff in one reviewer call (no session, no planning)')
    .option(
      '--reviewer <spec>',
      'Reviewer seat as <tool>[:<model>][@<effort>] (default: the configured reviewer, or the planner)',
      parseSeatSpecOption,
    )
    .option(
      '--base <ref>',
      'Diff against this git ref instead of the working tree',
      parseGitRefOption,
    )
    .option('--project <dir>', 'Project directory (default: cwd)')
    .option('--allow-repo-runners', ALLOW_REPO_RUNNERS_HELP, false)
    .addOption(
      allowUnverifiedAuthOption(
        'Allow a headless review when compatible CLI authentication is unverified',
      ),
    )
    .action((opts: ReviewOpts) => runReview(opts, deps));
}
