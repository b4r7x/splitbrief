import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { isolateCliPathPerTest } from '#testing/helpers/cli-path-fixture.js';
import {
  activateCompatibleCliShim,
  installCompatibleCliShim,
} from '#testing/helpers/compatible-cli-shim.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { executableReceipt } from '#testing/helpers/custom-command-based.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplStateWithMetadata } from '#testing/helpers/factories/workflow-state.js';
import { makeBusRecorder, makePlanner } from '#testing/helpers/orchestrator-factories.js';
import {
  cleanupTaskProjects,
  makeTaskWorkflowContext,
  setupTaskProject,
} from '#testing/helpers/orchestrator-task-context.js';
import { nodeCliScript } from '#testing/helpers/prompt-cli-script.js';
import { runnerCallTerminals } from '#testing/helpers/runner-call-events.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { cannotConsult, consultCallAnswering } from '#testing/helpers/typed-planner.js';
import corpus from '../../../../../testing/fixtures/seat-failure/classifier-corpus.json' with {
  type: 'json',
};
import { processError } from '../../../../lib/process/errors.js';
import { DEFAULT_PROCESS_STDERR_MAX_BYTES } from '../../../../lib/process/spawn/types.js';
import { createRunnerCallId } from '../../../calls/id.js';
import type { RunnerCallEvent } from '../../../calls/types.js';
import { formatErrorWithHint } from '../../../error-hints.js';
import { createCommandImplementer } from '../../../implementers/command-invoke.js';
import { thrownSeatFailure } from '../../../implementers/pipeline/call-result.js';
import { readExecutableIdentity } from '../../../runners/cli-executable/identity.js';
import { claudeCodePlannerAdapter } from '../../../runners/cli-tools/claude-code/adapter.js';
import { haltFailure } from '../../../runners/cli-tools/process-invoke/failures.js';
import { invokeProcessCli } from '../../../runners/cli-tools/process-invoke/invoke.js';
import type { SeatFailureSource } from '../../../runners/seat-failure/classify.js';
import { withSeatRetry } from '../../../runners/seat-failure/transient.js';
import { spawnAndCollect } from '../../../streaming/spawn-collect/collect.js';
import { throwMappedError } from '../../../streaming/stream-errors.js';
import { seatFailureFromError } from '../../escalation/seat/call.js';
import { seatResetWaitDeadline } from '../../escalation/seat/wait.js';
import { createImplementerPublisher } from '../../publish/runner.js';
import { runSingleTask } from '../step.js';

const now = new Date('2026-11-21T10:00:00Z');
const progress = 'Checking the workspace index.\n'.repeat(170);
const workspace = 'workspace '.repeat(160);
const refusal = 'Error: not logged in';
const login = 'Not logged in · Please run /login';
const expired = 'Your session ended. Please sign in.';
const banner = 'Loading workspace configuration.';
const limited = 'HTTP 429 Too Many Requests';
const plainDelay = limited + ' (Retry-After: 429)';
const manifest = 'Failed to open manifest.';
const wrapper = limited + '\nRetry-After: 429\n';
const manifestJson = '{"level":"error","message":"Missing manifest."}';
const quota = { message: 'Quota exceeded', headers: { 'Retry-After': 429 } };
const stdoutQuota = '{"message":"Quota exceeded","upstream":{"Retry-After":429}}';
const headerObject = { 'Retry-After': { upstream: 'HTTP 429' }, message: 'Missing manifest.' };
const headerStatus = '{"Retry-After":{"status":429},"message":"Missing manifest."}';
const stringDelay =
  '{"type":"error","error":{"type":"rate_limit_error","message":"Rate limited"},"headers":{"retry-after":"30"}}';
const sessionLimit = "You've hit your session limit · resets 5pm (UTC)";
const codexLimit = corpus.samples['codex-limit-relative'].message;
const resultLine = (result: string) => JSON.stringify({ type: 'result', is_error: true, result });
const parsed = resultLine('Request failed');
const echoedLimit = resultLine("You've hit your session limit · resets 6pm (UTC)");
const resultWithSearch = JSON.stringify({
  type: 'result',
  is_error: true,
  result: sessionLimit,
  permission_denials: [
    { tool_name: 'Grep', tool_use_id: 'search', tool_input: { pattern: 'HTTP 401 Unauthorized' } },
  ],
});
const bigLine = 'working ' + 'x'.repeat(1000) + '\n';
const big = bigLine.repeat(Math.ceil(DEFAULT_PROCESS_STDERR_MAX_BYTES / bigLine.length));
const pretty = (value: object) => JSON.stringify(value, null, 2);
const lateRefusal = refusal + '. Details: ' + workspace;

type Verdict = readonly [
  kind: string,
  resetSeconds?: number | undefined,
  source?: SeatFailureSource,
];
type CallError = readonly [code: string, message: string];
type Row = {
  title: string;
  stderr?: string;
  stdout?: string;
  echo?: boolean;
  stdinEcho?: string;
  response?: { body: string; retryAfter: string; verdict: Verdict };
  unit?: Verdict;
  halt?: null | Readonly<{ code: string; message?: string }>;
  hint?: 'raw' | 'limit';
  shell?: {
    verdict?: Verdict;
    status?: 'failed' | 'completed';
    terminal?: CallError;
    console?: boolean;
    timeout?: boolean;
  };
  native?: CallError;
  nativeReset?: number;
  build?: { reason: string; message?: string; resetAt?: string; outcome: string };
  retryDelay?: number;
};

const rows: Row[] = [
  {
    title: 'a Retry-After array in a JSON manifest error is not a limit and shows the raw message',
    stderr: corpus.samples['json-array'].message,
    unit: ['other'],
    halt: null,
    hint: 'raw',
  },
  {
    title: 'a numeric Retry-After in a JSON manifest error is not a limit',
    stderr: '{"Retry-After":429,"message":"Missing manifest."}',
    unit: ['other'],
    halt: null,
  },
  {
    title: 'a Retry-After object with a 429 code in a JSON manifest error is not a limit',
    stderr: corpus.samples['json-object'].message,
    unit: ['other'],
    halt: null,
  },
  {
    title: 'a rejected batch numbered 1429 is not a limit and shows the raw message',
    stderr: 'Request rejected: batch 1429. Missing file.',
    unit: ['other'],
    halt: null,
    hint: 'raw',
  },
  {
    title:
      'the shell runner reads a sign-out refusal with long details after long progress as a sign-in failure',
    stderr: progress + 'Tool diagnostic: ' + lateRefusal + '\n',
    shell: { verdict: ['auth'], terminal: ['process-output', refusal] },
  },
  {
    title: 'the shell runner prefers a stderr sign-out refusal to a parsed request failure',
    stdout: parsed + '\n',
    stderr: refusal + '\n',
    shell: { verdict: ['auth'], terminal: ['process-output', 'exited with code 1: ' + refusal] },
  },
  {
    title:
      'a JSON quota with an invalid proxy delay and a numeric upstream delay waits the upstream delay',
    stderr: corpus.samples['quoted-conflict'].message,
    unit: ['rate-limited', 429],
  },
  {
    title: 'a stdout JSON quota after a stderr manifest error is a quota with no reset',
    stderr: manifest,
    stdout: stdoutQuota,
    unit: ['quota'],
  },
  {
    title: 'a pretty JSON manifest error with a 429 text in its Retry-After is not a limit',
    stderr: pretty(headerObject),
    unit: ['other'],
    halt: null,
    shell: { verdict: ['other'], terminal: ['process-output', 'exited with code 1'] },
  },
  {
    title:
      'the shell runner reads a long JSON authentication error after progress as a sign-in failure',
    stderr:
      progress +
      JSON.stringify({
        scopes: Array.from({ length: 140 }, (_, i) => 'projects/team-' + i),
        type: 'authentication_error',
        resources: Array.from({ length: 140 }, (_, i) => 'projects/repo-' + i),
      }),
    shell: { verdict: ['auth'], terminal: ['process-output', 'authentication_error'] },
  },
  {
    title: 'a cache 503 delay after a provider quota leaves a quota with no reset',
    stderr: 'Provider quota exceeded.\nCache refresh failed: HTTP 503 {"Retry-After":3600}',
    unit: ['quota'],
  },
  {
    title:
      'a 429 status inside a JSON Retry-After object is not a limit and the native CLI reports an ordinary exit',
    stderr: headerStatus,
    unit: ['other'],
    halt: null,
    native: ['non-zero-exit', 'CLI exited with code 1'],
  },
  {
    title:
      'the shell runner prefers a console-written sign-out refusal to a parsed request failure',
    stdout: parsed,
    stderr: refusal,
    shell: { console: true, verdict: ['auth'], terminal: ['process-output', refusal] },
  },
  {
    title:
      'the shell runner reads a sign-out refusal after a 429 status and long progress as a sign-in failure',
    stderr: limited + '\n' + progress + lateRefusal,
    shell: { verdict: ['auth'], terminal: ['process-output', refusal] },
  },
  {
    title:
      'a stdout sign-in prompt after a stderr banner is a sign-in failure from the stdout tail',
    stderr: banner,
    stdout: login,
    unit: ['auth', undefined, 'stdout-tail'],
  },
  {
    title: 'a stdout 429 with a Retry-After after a stderr banner waits the Retry-After delay',
    stderr: banner,
    stdout: plainDelay,
    unit: ['rate-limited', 429],
  },
  {
    title: 'a JSON quota with a Retry-After header waits the Retry-After delay',
    stderr: JSON.stringify(quota),
    unit: ['rate-limited', 429],
  },
  {
    title: 'a pretty JSON quota with a Retry-After header waits the Retry-After delay',
    stderr: pretty(quota),
    unit: ['rate-limited', 429],
  },
  {
    title: 'a cache error inside a JSON Retry-After object leaves a quota with no reset',
    stderr:
      '{"message":"Quota exceeded","Retry-After":{"error":"Cache refresh failed. Try again in 60 seconds."}}',
    unit: ['quota'],
  },
  {
    title:
      'the shell runner keeps a 429 delay at the start of stderr larger than the capture limit',
    stderr: plainDelay + '\n' + big + manifest + '\n',
    shell: { verdict: ['rate-limited', 429], terminal: ['process-output', plainDelay] },
  },
  {
    title: 'an HTTP 401 after a 429 status is a sign-in failure and halts for sign-in',
    stderr: limited + '\nHTTP 401',
    unit: ['auth'],
    halt: { code: 'unauthenticated' },
  },
  {
    title:
      'the shell runner reports the stderr sign-out refusal when a parsed request failure exits with code 0',
    stdout: parsed,
    stderr: refusal,
    shell: { console: true, status: 'failed', terminal: ['runner_result_error', refusal] },
  },
  {
    title: 'a not-logged-in warning is a sign-in failure',
    stderr: 'Warning: not logged in. Please run /login.',
    unit: ['auth'],
  },
  {
    title: 'a 429 with a Retry-After line before a JSON manifest error waits the Retry-After delay',
    stderr: wrapper + manifestJson,
    unit: ['rate-limited', 429],
  },
  {
    title: 'an ended session halts for sign-in',
    stderr: expired,
    halt: { code: 'unauthenticated' },
  },
  {
    title:
      'an ended session after a 429 status halts for sign-in and the native CLI reports it as signed out',
    stderr: limited + '\n' + expired,
    halt: { code: 'unauthenticated', message: expired },
    native: ['unauthenticated', expired],
  },
  {
    title: 'the native CLI reports a stdout sign-in prompt as signed out',
    stdout: login,
    native: ['unauthenticated', login],
  },
  {
    title: 'a session limit before a command error waits for the 5pm reset',
    stderr: sessionLimit + '\nError: planner command failed',
    unit: ['rate-limited', 25200],
  },
  {
    title: 'a 429 with a Retry-After line before an exit line waits the Retry-After delay',
    stderr: limited + '\nRetry-After: 120\nError: claude exited with code 1',
    unit: ['rate-limited', 120],
  },
  {
    title: 'the native CLI reports a stdout usage limit as a usage limit',
    stdout: 'TEXT:hit your usage limit',
    native: ['usage-limit', 'TEXT:hit your usage limit'],
  },
  {
    title:
      'the native CLI reports a stdout 429 with a Retry-After as a usage limit with that reset',
    stdout: plainDelay,
    native: ['usage-limit', plainDelay],
    nativeReset: 429,
  },
  {
    title: 'the shell runner reads a parsed request failure with no limit words as another failure',
    stdout: parsed,
    shell: { verdict: ['other'], terminal: ['runner_result_error', 'Request failed'] },
  },
  {
    title: 'the shell runner reads a parsed session limit result and waits for the 5pm reset',
    stdout: resultLine(sessionLimit),
    shell: {
      verdict: ['rate-limited', 25200, 'result-error'],
      terminal: ['runner_result_error', sessionLimit],
    },
  },
  {
    title: 'the shell runner reads a parsed Codex usage limit and waits for its relative reset',
    stdout: resultLine(codexLimit),
    shell: {
      verdict: ['rate-limited', 511860, 'result-error'],
      terminal: ['runner_result_error', codexLimit],
    },
  },
  {
    title:
      'the shell runner reports a parsed request failure when the hard deadline stops the call',
    stdout: parsed,
    shell: { timeout: true, terminal: ['runner_result_error', 'Request failed'] },
  },
  {
    title: 'the shell runner fails a call when a parsed request failure exits with code 0',
    stdout: parsed,
    shell: { status: 'failed', terminal: ['runner_result_error', 'Request failed'] },
  },
  {
    title: 'the shell runner completes a call that exits with code 0 after a stderr sign-out line',
    stderr: refusal + '\n',
    shell: { status: 'completed' },
  },
  {
    title: 'the shell runner reads a stderr sign-out refusal with exit code 1 as a sign-in failure',
    stderr: refusal + '\n',
    shell: { verdict: ['auth'], terminal: ['process-output', 'exited with code 1: ' + refusal] },
  },
  {
    title:
      'the shell runner reads a sign-out refusal before 300 long progress lines as a sign-in failure',
    stderr: refusal + '\n' + ('Checking the workspace index. '.repeat(32) + '\n').repeat(300),
    shell: { verdict: ['auth'], terminal: ['process-output', 'exited with code 1: ' + refusal] },
  },
  {
    title:
      'the shell runner reads a sign-out refusal after 20000 characters on one line as a sign-in failure',
    stderr: 'x '.repeat(10000) + refusal + '\n',
    shell: { verdict: ['auth'], terminal: ['process-output', refusal] },
  },
  {
    title:
      'the shell runner waits for a reset clock on the line after a usage limit at the end of long progress',
    stderr: progress + 'usage limit reached\nresets at 3pm\n',
    shell: {
      verdict: ['rate-limited', 18000],
      terminal: ['process-output', 'usage limit reached resets at 3pm'],
    },
  },
  {
    title: 'a usage limit in stdout that echoes the input is not a limit',
    stdout: "You've hit your usage limit · resets 3pm",
    echo: true,
    unit: ['other'],
  },
  {
    title: 'a stdout usage limit with a reset clock waits for the 3pm reset',
    stdout: "Error: You've hit your usage limit. Your limit resets at 3pm.",
    unit: ['rate-limited', 18000],
  },
  {
    title: 'a stdout 429 with a two-day Retry-After waits two days',
    stdout: 'Error: ' + limited + '. Retry-After: 172800',
    unit: ['rate-limited', 172800],
  },
  {
    title: 'BUILD stops for sign-in recovery on a stdout sign-in prompt',
    stdout: login,
    build: { reason: 'runner-unauthenticated', message: login, outcome: 'unauthenticated' },
  },
  { title: 'a bare 429 status shows the rate-limit hint', stderr: limited, hint: 'limit' },
  { title: 'error code 42900 shows the raw message', stderr: 'error code 42900', hint: 'raw' },
  {
    title: 'two 429 delays wait the first delay',
    stderr: 'HTTP 429 Retry-After: 60\nHTTP 429 Retry-After: 429',
    unit: ['rate-limited', 60],
  },
  {
    title: 'a stdout quota with a Retry-After line is not a limit',
    stdout: 'Provider quota exceeded.\nRetry-After: 429\n',
    unit: ['other'],
  },
  {
    title: 'a progress line with a 429 delay after a manifest error waits that delay',
    stderr: manifest + '\nProgress: HTTP 429 (Retry-After: 429)',
    unit: ['rate-limited', 429],
  },
  {
    title:
      'a 429 with a Retry-After line before a manifest error waits that delay and halts as a usage limit',
    stderr: wrapper + manifest,
    unit: ['rate-limited', 429],
    halt: { code: 'usage-limit' },
  },
  {
    title:
      'a cache failure with a parenthesised Retry-After after a provider quota leaves a quota with no reset',
    stderr: 'Provider quota exceeded. Cache refresh failed (Retry-After: 3600).',
    unit: ['quota'],
  },
  {
    title: 'a one-hour quota Retry-After after a cache failure waits that delay',
    stderr: 'Cache refresh failed. Provider quota exceeded (Retry-After: 3600).',
    unit: ['rate-limited', 3600],
  },
  {
    title: 'a 429 Retry-After after a cache Retry-After waits the 429 delay',
    stderr:
      'Provider quota exceeded. Cache refresh failed: Retry-After: 3600. HTTP 429 (Retry-After: 120).',
    unit: ['rate-limited', 120],
  },
  {
    title:
      'BUILD stops for usage-limit recovery and keeps the stdout JSON quota as the provider message',
    stderr: manifest,
    stdout: stdoutQuota,
    build: { reason: 'runner-usage-limit', message: stdoutQuota, outcome: 'usage-limit' },
  },
  {
    title: 'BUILD stops for usage-limit recovery at the reset of a JSON quota Retry-After',
    stderr: JSON.stringify(quota),
    build: {
      reason: 'runner-usage-limit',
      resetAt: '2026-11-21T10:07:09.000Z',
      outcome: 'usage-limit',
    },
  },
  {
    title: 'a bare JSON Retry-After after a 429 status leaves a quota with no reset',
    stderr: limited + '\n{"Retry-After":429}',
    unit: ['quota'],
  },
  {
    title: 'a JSON rate-limit error with a string retry-after waits that delay',
    stderr: stringDelay,
    unit: ['rate-limited', 30],
  },
  {
    title: 'a pretty JSON 429 quota with a Retry-After waits that delay',
    stderr: pretty({ status: 429, ...quota, headers: { 'Retry-After': 120 } }),
    unit: ['rate-limited', 120],
  },
  {
    title: 'a cache JSON delay after a JSON quota leaves a quota with no reset',
    stderr: '{"message":"Quota exceeded"}\n{"service":"cache","Retry-After":3600}',
    unit: ['quota'],
  },
  {
    title: 'a cache JSON delay alone is not a limit',
    stderr: '{"service":"cache","Retry-After":429}',
    unit: ['other'],
    halt: null,
  },
  {
    title: 'a cache JSON delay after a prose quota leaves a quota with no reset',
    stderr: 'Provider quota exceeded.\n{"service":"cache","Retry-After":429}',
    unit: ['quota'],
  },
  {
    title: 'a nested JSON quota with a Retry-After waits that delay',
    stderr: '{"error":{"message":"Quota exceeded","Retry-After":90}}',
    unit: ['rate-limited', 90],
  },
  {
    title: 'a JSON 429 status next to a Retry-After waits that delay',
    stderr: '{"Retry-After":429,"status":429,"message":"Request rejected."}',
    unit: ['rate-limited', 429],
  },
  {
    title: 'a Retry-After of 401 seconds is not a sign-in failure',
    stderr: 'Upstream busy. Retry-After: 401',
    unit: ['other'],
  },
  {
    title: 'an HTTP/2 401 is a sign-in failure and halts for sign-in',
    stderr: 'HTTP/2 401 Unauthorized',
    unit: ['auth'],
    halt: { code: 'unauthenticated' },
  },
  {
    title: 'a sign-out refusal before a manifest error is a sign-in failure',
    stderr: refusal + '\n' + manifest,
    unit: ['auth'],
  },
  {
    title: 'a sign-out refusal after a quota is a sign-in failure',
    stderr: 'Quota exceeded.\n' + refusal,
    unit: ['auth'],
  },
  {
    title: 'a sign-out refusal before a quota is a sign-in failure',
    stderr: refusal + '\nQuota exceeded.',
    unit: ['auth'],
  },
  {
    title: 'an individual quota error with a relative reset waits until that reset',
    stderr:
      'error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h6m30s.',
    unit: ['rate-limited', 7590],
  },
  {
    title: 'a 503 with a Retry-After retries after that delay',
    stderr: 'HTTP 503 Service Unavailable\nRetry-After: 30',
    unit: ['transient'],
    retryDelay: 30000,
  },
  {
    title:
      'the shell runner reads a pretty JSON manifest error with a 429 text in its Retry-After after progress as another failure',
    stderr: progress + pretty(headerObject),
    shell: { verdict: ['other'] },
  },
  {
    title: 'the shell runner reads a pretty JSON quota after progress as a quota with no reset',
    stderr: progress + pretty(quota),
    shell: { verdict: ['quota'] },
  },
  {
    title:
      'the shell runner reads a one-line JSON quota after progress and waits its Retry-After delay',
    stderr: progress + JSON.stringify(quota) + '\n',
    shell: { verdict: ['rate-limited', 429] },
  },
  {
    title:
      'the shell runner reads a JSON rate-limit error with a string retry-after after progress as a quota with no reset',
    stderr: progress + stringDelay + '\n',
    shell: { verdict: ['quota'] },
  },
  {
    title:
      'the shell runner reads a sign-out refusal 4000 characters into a line after progress as a sign-in failure',
    stderr: progress + 'x '.repeat(2000) + refusal + ' ' + 'y '.repeat(1500) + '\n',
    shell: { verdict: ['auth'] },
  },
  {
    title:
      'the shell runner reads a sign-out refusal 10000 characters into a line after progress as a sign-in failure',
    stderr: progress + 'x '.repeat(5000) + refusal + ' ' + 'y '.repeat(5000) + '\n',
    shell: { verdict: ['auth'] },
  },
  {
    title: 'the native CLI reports a stderr sign-in prompt as signed out',
    stderr: login,
    native: ['unauthenticated', login],
  },
  {
    title:
      'the shell runner reads a JSON manifest error with a Retry-After inside a long line after progress as another failure',
    stderr:
      progress +
      'x '.repeat(242) +
      'y{"Retry-After":429,"message":"Missing manifest."}' +
      ' z'.repeat(400) +
      '\n',
    shell: { verdict: ['other'] },
  },
  {
    title: 'an API 429 with a numeric Retry-After and a one-sentence body waits that delay',
    response: { body: 'Too Many Requests', retryAfter: '60', verdict: ['rate-limited', 60] },
  },
  {
    title: 'an API 429 with a numeric Retry-After and a two-sentence body waits that delay',
    response: {
      body: 'Too Many Requests. Reduce the request rate',
      retryAfter: '60',
      verdict: ['rate-limited', 60],
    },
  },
  {
    title: 'an API 429 with an HTTP-date Retry-After and a one-sentence body waits until that date',
    response: {
      body: 'Too Many Requests',
      retryAfter: 'Sat, 21 Nov 2026 10:01:00 GMT',
      verdict: ['rate-limited', 60],
    },
  },
  {
    title: 'an API 429 with an HTTP-date Retry-After and a two-sentence body waits until that date',
    response: {
      body: 'Too Many Requests. Reduce the request rate',
      retryAfter: 'Sat, 21 Nov 2026 10:01:00 GMT',
      verdict: ['rate-limited', 60],
    },
  },
  {
    title: 'the shell runner reads an echoed JSON session limit result as another failure',
    stdinEcho: resultLine(sessionLimit),
    shell: { verdict: ['other'], terminal: ['process-output', 'exited with code 1'] },
  },
  {
    title:
      'the shell runner reads a genuine JSON session limit result with no echo and waits for the 5pm reset',
    stdout: resultLine(sessionLimit),
    shell: {
      verdict: ['rate-limited', 25200, 'result-error'],
      terminal: ['runner_result_error', sessionLimit],
    },
  },
  {
    title:
      'the shell runner reads a genuine session limit result before an echoed limit line and waits for the 5pm reset',
    stdout: resultLine(sessionLimit),
    stdinEcho: echoedLimit,
    shell: {
      verdict: ['rate-limited', 25200, 'result-error'],
      terminal: ['runner_result_error', sessionLimit],
    },
  },
  {
    title: 'a cache Retry-After before a quota leaves a quota with no reset',
    stderr: 'Cache refresh failed (Retry-After: 3600). Provider quota exceeded.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    title: 'a cache failure and its Retry-After after a quota leave a quota with no reset',
    stderr: 'Provider quota exceeded. Cache refresh failed, Retry-After: 3600.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    title: 'cache retry advice before a quota leaves a quota with no reset',
    stderr: 'Cache refresh failed (try again in 3600 seconds). Provider quota exceeded.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    title: 'cache retry advice after a quota leaves a quota with no reset',
    stderr: 'Provider quota exceeded. Cache refresh failed (try again in 3600 seconds).',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    title: 'a genuine provider header after a cache failure waits its delay',
    stderr: 'Cache refresh failed. Provider quota exceeded (Retry-After: 60).',
    unit: ['rate-limited', 60],
    shell: { verdict: ['rate-limited', 60] },
  },
  {
    title: 'genuine provider retry advice after a quota waits its delay',
    stderr: 'Provider quota exceeded. Please try again in 60 seconds.',
    unit: ['rate-limited', 60],
    shell: { verdict: ['rate-limited', 60] },
  },
  {
    title: 'a cache delay after the quota in the same sentence leaves a quota with no reset',
    stderr: 'Provider quota exceeded. Cache refresh failed; try again in 3 minutes.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    title: 'a sync delay in the sentence after its failure leaves a quota with no reset',
    stderr: 'Provider quota exceeded. Background sync failed. Try again in 3 minutes.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    title: 'retry advice in the sentence after the limit waits its delay',
    stderr: 'Rate limit exceeded. You can try again in 60 seconds.',
    unit: ['rate-limited', 60],
    shell: { verdict: ['rate-limited', 60] },
  },
  {
    title: 'a reset in the sentence after the limit waits until that reset',
    stderr: "You've hit your usage limit. Your limit resets in 2h.",
    unit: ['rate-limited', 7200],
    shell: { verdict: ['rate-limited', 7200] },
  },
  {
    title: 'a header in the sentence after the quota waits its delay',
    stderr: 'Quota exceeded for this project. The server sent Retry-After: 60.',
    unit: ['rate-limited', 60],
    shell: { verdict: ['rate-limited', 60] },
  },
  {
    title: 'an Antigravity reset after the upgrade advice waits until that reset',
    stderr:
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h6m30s.',
    unit: ['rate-limited', 7590],
    shell: { verdict: ['rate-limited', 7590] },
  },
  {
    title: 'a numeric delay after vague advice waits that delay',
    stderr: 'Usage limit reached. Please try again in a few minutes. Try again in 2 hours.',
    unit: ['rate-limited', 7200],
    shell: { verdict: ['rate-limited', 7200] },
  },
  {
    title: 'advice to contact support that names an error keeps the later delay',
    stderr:
      'Rate limit exceeded. Please contact support if the error persists. Try again in 60 seconds.',
    unit: ['rate-limited', 60],
    shell: { verdict: ['rate-limited', 60] },
  },
  {
    title: 'upgrade advice that names an error keeps the later reset',
    stderr: "You've hit your usage limit. Upgrade your plan to avoid this error. Resets in 2h.",
    unit: ['rate-limited', 7200],
    shell: { verdict: ['rate-limited', 7200] },
  },
  {
    title: 'a generic request failure between the limit and its retry advice keeps the delay',
    stderr: 'Rate limit exceeded. The request failed. Try again in 60 seconds.',
    unit: ['rate-limited', 60],
    shell: { verdict: ['rate-limited', 60] },
  },
  {
    title: 'a tool exit line between the 429 status and its Retry-After keeps the delay',
    stderr: limited + '\nError: tool exited with code 1\nRetry-After: 120',
    unit: ['rate-limited', 120],
    shell: { verdict: ['rate-limited', 120] },
  },
  {
    title:
      'generic lines that name an error between the 429 status and its Retry-After keep the delay',
    stderr:
      limited +
      '\nError: planner command failed\nError: claude exited with error code 1\nThe request failed with an error.\nRetry-After: 120',
    unit: ['rate-limited', 120],
    shell: { verdict: ['rate-limited', 120] },
  },
  {
    title:
      'error lines with no other subject between the 429 status and its Retry-After keep the delay',
    stderr:
      limited +
      '\nError: exit status 1\nError: Process completed with exit code 1.\nAn error occurred.\nError: API request failed\nRetry-After: 120',
    unit: ['rate-limited', 120],
    shell: { verdict: ['rate-limited', 120] },
  },
  {
    title: 'error words after the delay keep the delay',
    stderr:
      'Rate limit exceeded. Try again in 60 seconds or contact support if the error persists.',
    unit: ['rate-limited', 60],
    shell: { verdict: ['rate-limited', 60] },
  },
  {
    title: 'a timeout between the quota and its header keeps the delay',
    stderr: 'Provider quota exceeded. Request timed out. Retry-After: 30',
    unit: ['rate-limited', 30],
    shell: { verdict: ['rate-limited', 30] },
  },
  {
    title: 'a timeout line between the quota and its header line keeps the delay',
    stderr: 'Provider quota exceeded.\nRequest timed out.\nRetry-After: 30',
    unit: ['rate-limited', 30],
    shell: { verdict: ['rate-limited', 30] },
  },
  {
    title:
      'another subject failing between the 429 status and its Retry-After leaves a quota with no reset',
    stderr: limited + '\nCache refresh failed.\nRetry-After: 120',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    title: 'another subject failing after an error label leaves a quota with no reset',
    stderr: limited + '\nError: Cache unavailable\nRetry-After: 120',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    title: 'a failure that names its subject after the failure word leaves a quota with no reset',
    stderr: 'Rate limit exceeded. Failed to refresh the cache. Try again in 60 seconds.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    title:
      'a missing manifest between the 429 status and its Retry-After leaves a quota with no reset',
    stderr: limited + '\nManifest missing.\nRetry-After: 120',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    title: 'a request failure of another subject leaves a quota with no reset',
    stderr: 'Rate limit exceeded. Cache refresh request failed. Try again in 60 seconds.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    title: 'a request failure that names another subject failing leaves a quota with no reset',
    stderr: 'Rate limit exceeded. Request failed: cache unavailable. Try again in 60 seconds.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    title:
      'the shell runner keeps the parsed session limit over an incidental 401 in result metadata',
    stdout: resultWithSearch,
    shell: {
      verdict: ['rate-limited', 25200, 'result-error'],
      terminal: ['runner_result_error', sessionLimit],
    },
  },
  {
    title:
      'the shell runner prefers a genuine authentication refusal on stderr to the parsed session limit',
    stdout: resultWithSearch,
    stderr: 'HTTP 401 Unauthorized',
    shell: { verdict: ['auth'], terminal: ['process-output', 'HTTP 401 Unauthorized'] },
  },
  {
    title: 'the shell runner reads a stdout-only refusal as a sign-in failure from the stdout tail',
    stdout: login,
    stderr: banner,
    shell: { verdict: ['auth', undefined, 'stdout-tail'] },
  },
];

isolateCliPathPerTest();

beforeEach(() => {
  vi.stubEnv('TZ', 'UTC');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  cleanupTaskProjects();
});

function deadline(seconds: number | undefined) {
  return seconds === undefined ? undefined : new Date(now.getTime() + seconds * 1000);
}

function expectVerdict(error: unknown, [kind, seconds, source]: Verdict) {
  const { classification, diagnostic } = thrownSeatFailure(error);
  expect
    .soft(classification.class === 'account' ? classification.cause : classification.class)
    .toBe(kind);
  expect.soft(seatResetWaitDeadline(seatFailureFromError(error), now)).toEqual(deadline(seconds));
  if (source !== undefined) expect.soft(diagnostic.source).toBe(source);
}

function write(fd: number, text: string): string {
  return `require('node:fs').writeSync(${fd}, ${JSON.stringify(text)});`;
}

async function checkShell(row: Row, expected: NonNullable<Row['shell']>) {
  const events: RunnerCallEvent[] = [];
  const stdout = row.stdout ?? '';
  const stderr = row.stderr ?? '';
  const streamJson = (stdout || row.stdinEcho)?.startsWith('{"type":"result"');
  const emit = expected.console
    ? 'console.log(stdout); console.error(stderr);'
    : 'fs.writeSync(1, stdout); fs.writeSync(2, stderr);';
  const script = `
    const fs = require('node:fs');
    const [output, ...echo] = fs.readFileSync(0, 'utf8').split('\\n');
    const { stdout, stderr } = JSON.parse(output);
    ${emit}
    if (echo.length > 0) fs.writeSync(1, echo.join('\\n'));
  `;
  const textSeen = Promise.withResolvers<void>();
  const controller = new AbortController();
  if (expected.timeout) {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now });
    onTestFinished(() => controller.abort());
  }
  const run = spawnAndCollect({
    command: process.execPath,
    args: [
      '-e',
      script +
        (expected.timeout
          ? 'setInterval(() => {}, 1000);'
          : `process.exitCode = ${expected.status ? 0 : 1};`),
    ],
    stdin:
      JSON.stringify({
        stdout: streamJson && stdout && !expected.console ? stdout.trimEnd() + '\n' : stdout,
        stderr,
      }) + (row.stdinEcho === undefined ? '' : '\n' + row.stdinEcho + '\n'),
    format: streamJson ? 'stream-json' : 'text',
    ...(expected.timeout && { timeoutMs: 800, signal: controller.signal }),
    callContext: { callId: createRunnerCallId('call'), role: 'planner', backendKind: 'shell' },
    onCallEvent(event) {
      events.push(event);
      if (event.type === 'call_text_delta' && event.text === 'Request failed') {
        textSeen.resolve();
      }
    },
  });
  if (expected.status) {
    const result = await run;
    expect.soft(result.status).toBe(expected.status);
    if (expected.terminal) {
      expect.soft(result.error).toMatchObject({
        code: expected.terminal[0],
        message: expected.terminal[1],
      });
    }
  } else if (expected.timeout) {
    await Promise.race([
      textSeen.promise,
      run.then(() => {
        throw new Error('The runner closed before it streamed the failed result');
      }),
    ]);
    const stopped = expect.soft(run).rejects.toThrow('Runner hard deadline exceeded.');
    await vi.advanceTimersToNextTimerAsync();
    await stopped;
  } else {
    await run.then(
      () => expect.unreachable('Expected the nonzero exit to throw'),
      (error: unknown) => {
        expect.soft(error).toMatchObject({ kind: 'process-output', data: { code: 1 } });
        if (expected.verdict) expectVerdict(error, expected.verdict);
      },
    );
  }
  if (expected.terminal) {
    const [code, message] = expected.terminal;
    expect
      .soft(runnerCallTerminals(events))
      .toMatchObject([
        { type: 'call_error', error: { code, message: expect.stringContaining(message) } },
      ]);
  } else if (expected.status === 'completed') {
    expect.soft(runnerCallTerminals(events)).toMatchObject([{ type: 'call_completed' }]);
  }
}

async function checkNative(row: Row, [code, message]: CallError) {
  const executable = await readExecutableIdentity(process.execPath);
  if (!executable) throw new Error('Missing Node executable');
  const events: RunnerCallEvent[] = [];
  const result = await invokeProcessCli(claudeCodePlannerAdapter, {
    invocation: {
      executable,
      args: [
        '-e',
        nodeCliScript(
          write(1, row.stdout ?? '') + write(2, row.stderr ?? '') + 'process.exitCode = 1;',
        ),
      ],
      cwd: process.cwd(),
      environment: {},
      signal: undefined,
    },
    prompt: 'Review the greeting.',
    callContext: { callId: 'acceptance-native', role: 'planner', backendKind: 'cli' },
    onEvent: (event) => events.push(event),
  });
  expect.soft(result).toMatchObject({ status: 'failed', error: { code, message } });
  expect
    .soft(runnerCallTerminals(events))
    .toMatchObject([{ type: 'call_error', error: { code, message } }]);
  if (row.nativeReset !== undefined) {
    expect.soft(seatResetWaitDeadline({ message, code }, now)).toEqual(deadline(row.nativeReset));
  }
}

async function checkBuild(row: Row, expected: NonNullable<Row['build']>) {
  const { projectDir, sessionId } = setupTaskProject();
  const { bus, events } = makeBusRecorder();
  const controller = new AbortController();
  onTestFinished(
    bus.subscribe((event) => {
      if (event.type === 'seat_wait_started') controller.abort();
    }),
  );
  const config = makeConfig({
    implementer: {
      kind: 'agent',
      model: 'test',
      command: process.execPath,
      args: [
        '--input-type=module',
        '-e',
        `for await (const chunk of process.stdin) void chunk;
         process.stdout.write(${JSON.stringify(row.stdout ?? '')});
         process.stderr.write(${JSON.stringify(row.stderr ?? '')});
         process.exitCode = 1;`,
      ],
      ...(expected.resetAt !== undefined && { fallback: { tool: 'claude-code' } }),
    },
    validation: { endChecks: false },
  });
  if (expected.resetAt !== undefined) {
    const directory = createTempDir('build-fallback');
    onTestFinished(() => cleanupTempDir(directory));
    const fallback = installCompatibleCliShim({ directory, tool: 'claude-code' });
    onTestFinished(activateCompatibleCliShim(fallback));
    writeConfig(projectDir, config);
  }
  const task = makeTask();
  const implementer = createCommandImplementer(config, 'agent', executableReceipt(), {
    publisher: createImplementerPublisher(bus),
  });
  const implement = vi.spyOn(implementer, 'implement');
  const state = await runSingleTask({
    wctx: makeTaskWorkflowContext({
      projectDir,
      sessionId,
      bus,
      config,
      signal: controller.signal,
      planner: makePlanner({
        typedCall: consultCallAnswering(() => cannotConsult('The workspace needs attention.')),
      }),
      implementer,
    }),
    task,
    index: 0,
    totalTasks: 1,
    state: makeImplStateWithMetadata([task]),
    taskBreakdowns: [],
    setTrackedState: vi.fn(),
    setCurrentTask: vi.fn(),
  });
  const attempt = implement.mock.results[0];
  if (attempt?.type !== 'return') throw new Error('Missing BUILD result');
  expect.soft((await attempt.value).outcome).toBe(expected.outcome);
  expect.soft(state.pendingRecovery?.reason).toBe(expected.reason);
  expect.soft(state.pendingRecovery?.resetAt).toBe(expected.resetAt);
  expect.soft(state.seatWait).toBeUndefined();
  const failures = events.filter((event) => event.type === 'implementer_generate_failed');
  expect.soft(failures).toMatchObject([{ error: expect.stringContaining('exited with code 1') }]);
  if (expected.message) {
    expect.soft(state.pendingRecovery?.facts?.providerMessage).toBe(expected.message);
    expect.soft(failures[0]?.error).toContain(expected.message);
  }
}

it.each(rows.map((row) => [row.title, row] as const))('%s', async (_title, row) => {
  const stderr = row.stderr ?? '';
  if (row.unit) {
    const error = processError.exitCode({
      command: 'runner',
      code: 1,
      stderr,
      output: row.stdout ?? '',
      ...(row.echo && { stdoutTailIsStdinEcho: true }),
    });
    expectVerdict(error, row.unit);
    if (row.retryDelay !== undefined) {
      const controller = new AbortController();
      const onRetry = vi.fn(() => controller.abort());
      await expect(
        withSeatRetry(
          async () => ({ ok: false, value: null, failure: seatFailureFromError(error) }),
          { signal: controller.signal, onRetry },
        ),
      ).rejects.toThrow();
      expect(onRetry).toHaveBeenCalledExactlyOnceWith({ attempt: 1, delayMs: row.retryDelay });
    }
  }
  if (row.halt === null) expect.soft(haltFailure(stderr)).toBeNull();
  else if (row.halt) expect.soft(haltFailure(stderr)).toMatchObject(row.halt);
  if (row.hint === 'raw') expect.soft(formatErrorWithHint(stderr)).toBe(stderr);
  if (row.hint === 'limit') {
    const [title, hint, diagnostic] = formatErrorWithHint(stderr).split('\n');
    expect.soft(title).toBe('Rate limited by provider');
    expect.soft(hint).toContain('Wait for the limit to reset');
    expect.soft(diagnostic).toBe('  ' + stderr);
  }
  if (row.response) {
    const { body, retryAfter, verdict } = row.response;
    const response = Object.assign(new Error(body), {
      status: 429,
      headers: new Headers({ 'Retry-After': retryAfter }),
    });
    let failure: unknown;
    try {
      throwMappedError(response, { provider: 'openai' });
    } catch (err) {
      failure = err;
    }
    expectVerdict(failure, verdict);
  }
  if (row.shell) await checkShell(row, row.shell);
  if (row.native) await checkNative(row, row.native);
  if (row.build) await checkBuild(row, row.build);
});
