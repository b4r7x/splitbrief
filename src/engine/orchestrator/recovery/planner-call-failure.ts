import {
  getRunnerCatalogDisplayName,
  type DeepReadonly,
  type RunnerConfig,
} from '../../../core/config/accessors/runner-config.js';
import { stripRecoveryResetClause } from '../../../core/recovery/reset-clock.js';
import { PROMPT_TRANSPORT_HEADLINE } from '../../../core/recovery/headline.js';
import { accountCauseAdvice } from '../../../core/recovery/account-cause.js';
import { toolReported } from '../../../core/recovery/reported.js';
import {
  runnerOwnWords,
  seatFailureStderr,
  thrownSeatFailure,
  typedRunnerCallError,
  typedRunnerCallErrorCode,
  typedRunnerCallErrorMessage,
} from '../../implementers/pipeline/call-result.js';
import { runnerLoginInstruction } from '../../runners/seat-failure/auth.js';
import { cliToolCheckError, cliToolCheckWords } from '../../runners/seat-gates.js';
import type { SeatFailureClassification } from '../../runners/seat-failure/classify.js';
import { usageLimitAdvice } from '../../runners/seat-failure/usage-limit.js';
import type { RecoveryIssue } from '../../../core/schemas/recovery/schemas.js';
import type { Config } from '../../../core/schemas/config.js';
import type { ModelCacheAccessor } from '../../providers/model/runtime-snapshot.js';
import { sanitizeTerminalDiagnosticText } from '../../../utils/display-text/diagnostic.js';
import { labelError } from '../../../utils/format/errors.js';
import { nowIso } from '../../../utils/format/time.js';
import { inputTooLargeFigures, type PromptSize } from '../../runners/input-limit.js';
import {
  inputTooLargeDetail,
  processExitStderrDetails,
  promptTransportDetails,
  runnerDefectRow,
  runnerHaltRow,
} from './builders/runner-defect.js';
import {
  buildPlannerCallFailedRecoveryIssue,
  type PlannerCallFailureRecoveryOptions,
  type PlannerSeatFailure,
} from './builders/planner.js';
import { loadSeatDownSwapContext, loadSeatSwapContext } from './seat/swap-context.js';

/**
 * What the classifier read from a seat-down failure: the classification and the
 * tool's own words, which the one seat-down halt builder consumes.
 */
type PlannerSeatDownDiagnosis = Readonly<{
  classification: SeatFailureClassification;
  requestId?: string | undefined;
}>;

/**
 * What a failed planner-tier call — a planning step, a brief's hint, the final review — says
 * about the seat it ran on: out of quota, signed out, or neither.
 */
export type PlannerCallDiagnosis = Readonly<{
  failure: PlannerSeatFailure;
  /** The label, the tool's own words, and what to do about a limit or a sign-out. */
  message: string;
  /** The runner as a halt names it. */
  tool: string;
  /** The tool's own words as the panel quotes them; empty when the call carried none. */
  details: string[];
  /** The tool's own words as a halt reads them, else the message. */
  words: string;
  /** When the quota comes back, when the tool's words named it. */
  resetsAt: Date | null;
  /** The prompt's size and the tool's limit, when the tool refused the prompt as too large. */
  inputSize?: PromptSize | undefined;
  /** Present when the failure is a seat-down cause: what the one halt builder consumes. */
  seatDown?: PlannerSeatDownDiagnosis | undefined;
  cause?: 'prompt-transport-error' | 'implementer-recipe-invalid' | 'non-zero-exit' | undefined;
}>;

/** The tool's own words usually end their sentence already; a second full stop is noise. */
function endSentence(text: string): string {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

export function diagnosePlannerCallFailure(
  input: Readonly<{
    err: unknown;
    label: string;
    runner: DeepReadonly<RunnerConfig>;
    /** The seat a swap would move, as the advice names it. */
    seat: 'plan' | 'review';
  }>,
): PlannerCallDiagnosis {
  const { err, runner } = input;
  // A failed call keeps the tool's own diagnosis in typed error data. Those words
  // say why it failed, so they follow the label in place of the call's own
  // "Planner review call failed", which says "failed" twice and hides an expired
  // login entirely.
  const typed = typedRunnerCallErrorMessage(err);
  const tool = getRunnerCatalogDisplayName(runner);
  const code = typedRunnerCallErrorCode(err);
  const message =
    typed === null
      ? labelError(input.label, err)
      : `${input.label}: ${sanitizeTerminalDiagnosticText(typed)}`;
  const callError = typedRunnerCallError(err);
  const transport =
    callError?.code === 'prompt-transport-error' ? callError.promptTransport : undefined;
  if (transport?.source === 'stdin') {
    return {
      failure: 'call-failed',
      cause: 'prompt-transport-error',
      message: PROMPT_TRANSPORT_HEADLINE,
      tool,
      details: promptTransportDetails(tool, transport.stderr),
      words: transport.stderr || PROMPT_TRANSPORT_HEADLINE,
      resetsAt: null,
    };
  }
  // An API error's own message is a rewritten hint with advice of its own, so a
  // halt that gives its advice starts from the provider's words under the hint.
  // A halt line a seat printed last on its stdout is its own words too.
  const thrown = thrownSeatFailure(err);
  const words = thrown.diagnostic.source === 'stdout-tail' ? thrown.words : runnerOwnWords(err);
  const advised =
    words === null ? message : `${input.label}: ${sanitizeTerminalDiagnosticText(words)}`;
  const details =
    typed === null || code === 'timeout' || transport?.source === 'local'
      ? []
      : [toolReported(tool, typed)];
  const said = words ?? message;
  // A model the tool refused is the tool's own verdict on the seat's model: no
  // reading of the words turns it into a quota or a sign-in, and the halt asks
  // the route's credential listing which of the two it is.
  if (code === 'missing-model') {
    return { failure: 'missing-model', message, tool, details, words: said, resetsAt: null };
  }
  // A prompt refused as too large is refused again on a retry.
  if (code === 'input-too-large') {
    const inputSize = inputTooLargeFigures(typed ?? '');
    return {
      failure: 'input-too-large',
      message: `${input.label}: the prompt is too large`,
      tool,
      details: [inputTooLargeDetail(inputSize, tool, typed)],
      words: said,
      resetsAt: null,
      inputSize,
    };
  }
  if (code === 'output-token-limit') {
    return {
      failure: 'output-token-limit',
      message: `${input.label}: output token limit reached`,
      tool,
      details,
      words: said,
      resetsAt: null,
    };
  }
  // A tool that changed during the run and failed its new check halts on that
  // check; a check that failed on the sign-in is the sign-out it names.
  if (cliToolCheckError.isFailed(err)) {
    if (err.data.cause === 'unauthenticated') {
      return {
        failure: 'unauthenticated',
        message: `${endSentence(message)} ${runnerLoginInstruction(runner)}`,
        tool,
        details: [],
        words: err.message,
        resetsAt: null,
        seatDown: { classification: { class: 'account', cause: 'auth' } },
      };
    }
    return {
      failure: 'runner-check-failed',
      message,
      tool,
      details: [cliToolCheckWords(err)],
      words: err.message,
      resetsAt: null,
    };
  }
  // The one classifier reads the tool's own words. A limit outranks the auth
  // check: its message must never earn login advice, because logging in does
  // not restore quota.
  const { classification } = thrown;
  if (
    classification.class === 'rate-limited' ||
    (classification.class === 'account' && classification.cause !== 'auth')
  ) {
    const resetsAt = classification.class === 'rate-limited' ? classification.resetAt : null;
    // The row spells the reset from `resetsAt`, so the tool's words that end the message drop theirs.
    const advice = resetsAt === null ? advised : stripRecoveryResetClause(advised);
    return {
      failure: 'usage-limit',
      // Access the account lacks is no limit to wait out; the tool's words stay in the details.
      message:
        classification.class === 'account' && classification.cause === 'access'
          ? `${input.label}: ${accountCauseAdvice({ cause: 'access', tool, seat: input.seat })}`
          : `${endSentence(advice)} ${usageLimitAdvice({ tool, seat: input.seat })}`,
      tool,
      details,
      words: seatFailureStderr(err, thrown.diagnostic.source) ?? said,
      resetsAt,
      seatDown: { classification },
    };
  }
  if (classification.class === 'account') {
    return {
      failure: 'unauthenticated',
      message: `${endSentence(advised)} ${runnerLoginInstruction(runner)}`,
      tool,
      details,
      words: seatFailureStderr(err, thrown.diagnostic.source) ?? said,
      resetsAt: null,
      seatDown: { classification },
    };
  }
  const exit = callError?.processExit;
  if (exit !== undefined) {
    return {
      failure: 'call-failed',
      cause: 'non-zero-exit',
      message: `${input.label}: ${sanitizeTerminalDiagnosticText(exit.summary)}`,
      tool,
      details: processExitStderrDetails(tool, exit.stderr),
      words: said,
      resetsAt: null,
    };
  }
  return {
    failure: 'call-failed',
    ...(code === 'implementer-recipe-invalid' && { cause: code }),
    message,
    tool,
    details,
    words: said,
    resetsAt: null,
  };
}

/**
 * The error row a planner-tier halt publishes. A failed call is its own message;
 * a model refusal reads as the runner defect it is; every seat-down halt adds the
 * tool's own words.
 */
export function plannerHaltRow(issue: RecoveryIssue, diagnosis: PlannerCallDiagnosis): string {
  switch (diagnosis.failure) {
    case 'call-failed':
    case 'input-too-large':
    case 'output-token-limit':
    case 'runner-check-failed':
      return diagnosis.message;
    case 'missing-model':
      return runnerDefectRow(issue, diagnosis.tool, diagnosis.words);
    case 'unauthenticated':
    case 'usage-limit':
      return runnerHaltRow(issue, diagnosis.tool, diagnosis.words);
  }
}

/**
 * The halt a failed planner-tier call raises: on the seat the call ran on, offering
 * the tools the last readiness pass saw ready for the seat a swap moves.
 */
export async function plannerCallHaltIssue(
  input: Omit<PlannerCallFailureRecoveryOptions, 'id' | 'seatSwap' | 'createdAt' | 'runner'> &
    Readonly<{
      projectDir: string;
      config: Config;
      modelCache: ModelCacheAccessor | undefined;
      signal: AbortSignal | undefined;
      /** The seat a swap moves, and the runner it runs now. */
      swap: Omit<
        Parameters<typeof loadSeatSwapContext>[0],
        'projectDir' | 'config' | 'modelCache' | 'signal'
      >;
    }>,
): Promise<RecoveryIssue> {
  const { projectDir, config, modelCache, signal, swap, ...halt } = input;
  const swapInput = {
    projectDir,
    config,
    modelCache,
    signal,
    ...swap,
    refusal: halt.diagnosis.words,
  };
  const seatSwap =
    halt.diagnosis.seatDown !== undefined || halt.diagnosis.failure === 'missing-model'
      ? await loadSeatDownSwapContext(swapInput, halt.seatSwitches)
      : await loadSeatSwapContext(swapInput);
  return buildPlannerCallFailedRecoveryIssue({
    ...halt,
    runner: swap.runner,
    ...(seatSwap !== undefined && { seatSwap }),
    createdAt: nowIso(),
  });
}
