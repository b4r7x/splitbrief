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
  id: string;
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
    id: 'A1',
    stderr: corpus.samples['rr-c1d-json-array'].message,
    unit: ['other'],
    halt: null,
    hint: 'raw',
  },
  {
    id: 'A1b',
    stderr: '{"Retry-After":429,"message":"Missing manifest."}',
    unit: ['other'],
    halt: null,
  },
  { id: 'A2', stderr: corpus.samples['rr-c1d-json-object'].message, unit: ['other'], halt: null },
  {
    id: 'A3',
    stderr: 'Request rejected: batch 1429. Missing file.',
    unit: ['other'],
    halt: null,
    hint: 'raw',
  },
  {
    id: 'A4',
    stderr: progress + 'Tool diagnostic: ' + lateRefusal + '\n',
    shell: { verdict: ['auth'], terminal: ['process-output', refusal] },
  },
  {
    id: 'A5',
    stdout: parsed + '\n',
    stderr: refusal + '\n',
    shell: { verdict: ['auth'], terminal: ['process-output', 'exited with code 1: ' + refusal] },
  },
  {
    id: 'A6',
    stderr: corpus.samples['rr-c1d-quoted-conflict'].message,
    unit: ['rate-limited', 429],
  },
  { id: 'A7', stderr: manifest, stdout: stdoutQuota, unit: ['quota'] },
  {
    id: 'A8',
    stderr: pretty(headerObject),
    unit: ['other'],
    halt: null,
    shell: { verdict: ['other'], terminal: ['process-output', 'exited with code 1'] },
  },
  {
    id: 'A9',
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
    id: 'A10',
    stderr: 'Provider quota exceeded.\nCache refresh failed: HTTP 503 {"Retry-After":3600}',
    unit: ['quota'],
  },
  {
    id: 'A11',
    stderr: headerStatus,
    unit: ['other'],
    halt: null,
    native: ['non-zero-exit', 'CLI exited with code 1'],
  },
  {
    id: 'A12',
    stdout: parsed,
    stderr: refusal,
    shell: { console: true, verdict: ['auth'], terminal: ['process-output', refusal] },
  },
  {
    id: 'A13',
    stderr: limited + '\n' + progress + lateRefusal,
    shell: { verdict: ['auth'], terminal: ['process-output', refusal] },
  },
  { id: 'A14', stderr: banner, stdout: login, unit: ['auth', undefined, 'stdout-tail'] },
  { id: 'A15', stderr: banner, stdout: plainDelay, unit: ['rate-limited', 429] },
  { id: 'A16', stderr: JSON.stringify(quota), unit: ['rate-limited', 429] },
  { id: 'A17', stderr: pretty(quota), unit: ['rate-limited', 429] },
  {
    id: 'A18',
    stderr:
      '{"message":"Quota exceeded","Retry-After":{"error":"Cache refresh failed. Try again in 60 seconds."}}',
    unit: ['quota'],
  },
  {
    id: 'A19',
    stderr: plainDelay + '\n' + big + manifest + '\n',
    shell: { verdict: ['rate-limited', 429], terminal: ['process-output', plainDelay] },
  },
  { id: 'A20', stderr: limited + '\nHTTP 401', unit: ['auth'], halt: { code: 'unauthenticated' } },
  {
    id: 'A21',
    stdout: parsed,
    stderr: refusal,
    shell: { console: true, status: 'failed', terminal: ['runner_result_error', refusal] },
  },
  { id: 'A22', stderr: 'Warning: not logged in. Please run /login.', unit: ['auth'] },
  { id: 'A23', stderr: wrapper + manifestJson, unit: ['rate-limited', 429] },
  { id: 'A24', stderr: expired, halt: { code: 'unauthenticated' } },
  {
    id: 'A25',
    stderr: limited + '\n' + expired,
    halt: { code: 'unauthenticated', message: expired },
    native: ['unauthenticated', expired],
  },
  { id: 'A26', stdout: login, native: ['unauthenticated', login] },
  {
    id: 'B1',
    stderr: sessionLimit + '\nError: planner command failed',
    unit: ['rate-limited', 25200],
  },
  {
    id: 'B2',
    stderr: limited + '\nRetry-After: 120\nError: claude exited with code 1',
    unit: ['rate-limited', 120],
  },
  {
    id: 'B3',
    stdout: 'TEXT:hit your usage limit',
    native: ['usage-limit', 'TEXT:hit your usage limit'],
  },
  { id: 'B4', stdout: plainDelay, native: ['usage-limit', plainDelay], nativeReset: 429 },
  {
    id: 'B5',
    stdout: parsed,
    shell: { verdict: ['other'], terminal: ['runner_result_error', 'Request failed'] },
  },
  {
    id: 'B6',
    stdout: resultLine(sessionLimit),
    shell: {
      verdict: ['rate-limited', 25200, 'result-error'],
      terminal: ['runner_result_error', sessionLimit],
    },
  },
  {
    id: 'B6b',
    stdout: resultLine(codexLimit),
    shell: {
      verdict: ['rate-limited', 511860, 'result-error'],
      terminal: ['runner_result_error', codexLimit],
    },
  },
  {
    id: 'B7',
    stdout: parsed,
    shell: { timeout: true, terminal: ['runner_result_error', 'Request failed'] },
  },
  {
    id: 'B8',
    stdout: parsed,
    shell: { status: 'failed', terminal: ['runner_result_error', 'Request failed'] },
  },
  { id: 'B9', stderr: refusal + '\n', shell: { status: 'completed' } },
  {
    id: 'B10',
    stderr: refusal + '\n',
    shell: { verdict: ['auth'], terminal: ['process-output', 'exited with code 1: ' + refusal] },
  },
  {
    id: 'B11',
    stderr: refusal + '\n' + ('Checking the workspace index. '.repeat(32) + '\n').repeat(300),
    shell: { verdict: ['auth'], terminal: ['process-output', 'exited with code 1: ' + refusal] },
  },
  {
    id: 'B12',
    stderr: 'x '.repeat(10000) + refusal + '\n',
    shell: { verdict: ['auth'], terminal: ['process-output', refusal] },
  },
  {
    id: 'B13',
    stderr: progress + 'usage limit reached\nresets at 3pm\n',
    shell: {
      verdict: ['rate-limited', 18000],
      terminal: ['process-output', 'usage limit reached resets at 3pm'],
    },
  },
  { id: 'B14', stdout: "You've hit your usage limit · resets 3pm", echo: true, unit: ['other'] },
  {
    id: 'B15',
    stdout: "Error: You've hit your usage limit. Your limit resets at 3pm.",
    unit: ['rate-limited', 18000],
  },
  {
    id: 'B16',
    stdout: 'Error: ' + limited + '. Retry-After: 172800',
    unit: ['rate-limited', 172800],
  },
  {
    id: 'B17',
    stdout: login,
    build: { reason: 'runner-unauthenticated', message: login, outcome: 'unauthenticated' },
  },
  { id: 'B18', stderr: limited, hint: 'limit' },
  { id: 'B19', stderr: 'error code 42900', hint: 'raw' },
  {
    id: 'B20',
    stderr: 'HTTP 429 Retry-After: 60\nHTTP 429 Retry-After: 429',
    unit: ['rate-limited', 60],
  },
  { id: 'B21', stdout: 'Provider quota exceeded.\nRetry-After: 429\n', unit: ['other'] },
  {
    id: 'B22',
    stderr: manifest + '\nProgress: HTTP 429 (Retry-After: 429)',
    unit: ['rate-limited', 429],
  },
  {
    id: 'B23',
    stderr: wrapper + manifest,
    unit: ['rate-limited', 429],
    halt: { code: 'usage-limit' },
  },
  {
    id: 'B24',
    stderr: 'Provider quota exceeded. Cache refresh failed (Retry-After: 3600).',
    unit: ['quota'],
  },
  {
    id: 'B24b',
    stderr: 'Cache refresh failed. Provider quota exceeded (Retry-After: 3600).',
    unit: ['rate-limited', 3600],
  },
  {
    id: 'B24c',
    stderr:
      'Provider quota exceeded. Cache refresh failed: Retry-After: 3600. HTTP 429 (Retry-After: 120).',
    unit: ['rate-limited', 120],
  },
  {
    id: 'B25',
    stderr: manifest,
    stdout: stdoutQuota,
    build: { reason: 'runner-usage-limit', message: stdoutQuota, outcome: 'usage-limit' },
  },
  {
    id: 'B26',
    stderr: JSON.stringify(quota),
    build: {
      reason: 'runner-usage-limit',
      resetAt: '2026-11-21T10:07:09.000Z',
      outcome: 'usage-limit',
    },
  },
  { id: 'C1', stderr: limited + '\n{"Retry-After":429}', unit: ['quota'] },
  { id: 'C2', stderr: stringDelay, unit: ['rate-limited', 30] },
  {
    id: 'C3',
    stderr: pretty({ status: 429, ...quota, headers: { 'Retry-After': 120 } }),
    unit: ['rate-limited', 120],
  },
  {
    id: 'C4',
    stderr: '{"message":"Quota exceeded"}\n{"service":"cache","Retry-After":3600}',
    unit: ['quota'],
  },
  { id: 'C4b', stderr: '{"service":"cache","Retry-After":429}', unit: ['other'], halt: null },
  {
    id: 'C4c',
    stderr: 'Provider quota exceeded.\n{"service":"cache","Retry-After":429}',
    unit: ['quota'],
  },
  {
    id: 'C5',
    stderr: '{"error":{"message":"Quota exceeded","Retry-After":90}}',
    unit: ['rate-limited', 90],
  },
  {
    id: 'C6',
    stderr: '{"Retry-After":429,"status":429,"message":"Request rejected."}',
    unit: ['rate-limited', 429],
  },
  { id: 'C7', stderr: 'Upstream busy. Retry-After: 401', unit: ['other'] },
  {
    id: 'C8',
    stderr: 'HTTP/2 401 Unauthorized',
    unit: ['auth'],
    halt: { code: 'unauthenticated' },
  },
  { id: 'C9', stderr: refusal + '\n' + manifest, unit: ['auth'] },
  { id: 'C10a', stderr: 'Quota exceeded.\n' + refusal, unit: ['auth'] },
  { id: 'C10b', stderr: refusal + '\nQuota exceeded.', unit: ['auth'] },
  {
    id: 'C11',
    stderr:
      'error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h6m30s.',
    unit: ['rate-limited', 7590],
  },
  {
    id: 'C12',
    stderr: 'HTTP 503 Service Unavailable\nRetry-After: 30',
    unit: ['transient'],
    retryDelay: 30000,
  },
  { id: 'C13', stderr: progress + pretty(headerObject), shell: { verdict: ['other'] } },
  { id: 'C14', stderr: progress + pretty(quota), shell: { verdict: ['quota'] } },
  {
    id: 'C14b',
    stderr: progress + JSON.stringify(quota) + '\n',
    shell: { verdict: ['rate-limited', 429] },
  },
  { id: 'C14c', stderr: progress + stringDelay + '\n', shell: { verdict: ['quota'] } },
  {
    id: 'C15',
    stderr: progress + 'x '.repeat(2000) + refusal + ' ' + 'y '.repeat(1500) + '\n',
    shell: { verdict: ['auth'] },
  },
  {
    id: 'C16',
    stderr: progress + 'x '.repeat(5000) + refusal + ' ' + 'y '.repeat(5000) + '\n',
    shell: { verdict: ['auth'] },
  },
  { id: 'C17', stderr: login, native: ['unauthenticated', login] },
  {
    id: 'C18',
    stderr:
      progress +
      'x '.repeat(242) +
      'y{"Retry-After":429,"message":"Missing manifest."}' +
      ' z'.repeat(400) +
      '\n',
    shell: { verdict: ['other'] },
  },
  {
    id: 'F2 numeric single-sentence response',
    response: { body: 'Too Many Requests', retryAfter: '60', verdict: ['rate-limited', 60] },
  },
  {
    id: 'F2 numeric multi-sentence response',
    response: {
      body: 'Too Many Requests. Reduce the request rate',
      retryAfter: '60',
      verdict: ['rate-limited', 60],
    },
  },
  {
    id: 'F2 HTTP-date single-sentence response',
    response: {
      body: 'Too Many Requests',
      retryAfter: 'Sat, 21 Nov 2026 10:01:00 GMT',
      verdict: ['rate-limited', 60],
    },
  },
  {
    id: 'F2 HTTP-date multi-sentence response',
    response: {
      body: 'Too Many Requests. Reduce the request rate',
      retryAfter: 'Sat, 21 Nov 2026 10:01:00 GMT',
      verdict: ['rate-limited', 60],
    },
  },
  {
    id: 'F3 echoed JSON result',
    stdinEcho: resultLine(sessionLimit),
    shell: { verdict: ['other'], terminal: ['process-output', 'exited with code 1'] },
  },
  {
    id: 'F3 genuine JSON result',
    stdout: resultLine(sessionLimit),
    shell: {
      verdict: ['rate-limited', 25200, 'result-error'],
      terminal: ['runner_result_error', sessionLimit],
    },
  },
  {
    id: 'F3 genuine result before an echoed line',
    stdout: resultLine(sessionLimit),
    stdinEcho: echoedLimit,
    shell: {
      verdict: ['rate-limited', 25200, 'result-error'],
      terminal: ['runner_result_error', sessionLimit],
    },
  },
  {
    id: 'F1 cache header before quota',
    stderr: 'Cache refresh failed (Retry-After: 3600). Provider quota exceeded.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    id: 'F1 cache header after quota',
    stderr: 'Provider quota exceeded. Cache refresh failed, Retry-After: 3600.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    id: 'F1 cache prose before quota',
    stderr: 'Cache refresh failed (try again in 3600 seconds). Provider quota exceeded.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    id: 'F1 cache prose after quota',
    stderr: 'Provider quota exceeded. Cache refresh failed (try again in 3600 seconds).',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    id: 'F1 genuine provider header',
    stderr: 'Cache refresh failed. Provider quota exceeded (Retry-After: 60).',
    unit: ['rate-limited', 60],
    shell: { verdict: ['rate-limited', 60] },
  },
  {
    id: 'F1 genuine provider retry advice',
    stderr: 'Provider quota exceeded. Please try again in 60 seconds.',
    unit: ['rate-limited', 60],
    shell: { verdict: ['rate-limited', 60] },
  },
  {
    id: 'PD1 cache delay after the quota in the same sentence',
    stderr: 'Provider quota exceeded. Cache refresh failed; try again in 3 minutes.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    id: 'PD1 sync delay in the sentence after its failure',
    stderr: 'Provider quota exceeded. Background sync failed. Try again in 3 minutes.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    id: 'PD2 retry advice in the sentence after the limit',
    stderr: 'Rate limit exceeded. You can try again in 60 seconds.',
    unit: ['rate-limited', 60],
    shell: { verdict: ['rate-limited', 60] },
  },
  {
    id: 'PD2 reset in the sentence after the limit',
    stderr: "You've hit your usage limit. Your limit resets in 2h.",
    unit: ['rate-limited', 7200],
    shell: { verdict: ['rate-limited', 7200] },
  },
  {
    id: 'PD2 header in the sentence after the quota',
    stderr: 'Quota exceeded for this project. The server sent Retry-After: 60.',
    unit: ['rate-limited', 60],
    shell: { verdict: ['rate-limited', 60] },
  },
  {
    id: 'PD2 Antigravity reset after the upgrade advice',
    stderr:
      'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h6m30s.',
    unit: ['rate-limited', 7590],
    shell: { verdict: ['rate-limited', 7590] },
  },
  {
    id: 'PD2 numeric delay after vague advice',
    stderr: 'Usage limit reached. Please try again in a few minutes. Try again in 2 hours.',
    unit: ['rate-limited', 7200],
    shell: { verdict: ['rate-limited', 7200] },
  },
  {
    id: 'PD2 please advice that names an error',
    stderr:
      'Rate limit exceeded. Please contact support if the error persists. Try again in 60 seconds.',
    unit: ['rate-limited', 60],
    shell: { verdict: ['rate-limited', 60] },
  },
  {
    id: 'PD2 upgrade advice that names an error',
    stderr: "You've hit your usage limit. Upgrade your plan to avoid this error. Resets in 2h.",
    unit: ['rate-limited', 7200],
    shell: { verdict: ['rate-limited', 7200] },
  },
  {
    id: 'PD3 generic request failure between the limit and its retry advice',
    stderr: 'Rate limit exceeded. The request failed. Try again in 60 seconds.',
    unit: ['rate-limited', 60],
    shell: { verdict: ['rate-limited', 60] },
  },
  {
    id: 'PD3 tool exit line between the 429 status and its Retry-After',
    stderr: limited + '\nError: tool exited with code 1\nRetry-After: 120',
    unit: ['rate-limited', 120],
    shell: { verdict: ['rate-limited', 120] },
  },
  {
    id: 'PD3 generic lines that name an error between the 429 status and its Retry-After',
    stderr:
      limited +
      '\nError: planner command failed\nError: claude exited with error code 1\nThe request failed with an error.\nRetry-After: 120',
    unit: ['rate-limited', 120],
    shell: { verdict: ['rate-limited', 120] },
  },
  {
    id: 'PD3 error lines with no other subject between the 429 status and its Retry-After',
    stderr:
      limited +
      '\nError: exit status 1\nError: Process completed with exit code 1.\nAn error occurred.\nError: API request failed\nRetry-After: 120',
    unit: ['rate-limited', 120],
    shell: { verdict: ['rate-limited', 120] },
  },
  {
    id: 'PD3 error words after the delay',
    stderr:
      'Rate limit exceeded. Try again in 60 seconds or contact support if the error persists.',
    unit: ['rate-limited', 60],
    shell: { verdict: ['rate-limited', 60] },
  },
  {
    id: 'PD3 timeout between the quota and its header',
    stderr: 'Provider quota exceeded. Request timed out. Retry-After: 30',
    unit: ['rate-limited', 30],
    shell: { verdict: ['rate-limited', 30] },
  },
  {
    id: 'PD3 timeout line between the quota and its header line',
    stderr: 'Provider quota exceeded.\nRequest timed out.\nRetry-After: 30',
    unit: ['rate-limited', 30],
    shell: { verdict: ['rate-limited', 30] },
  },
  {
    id: 'PD3 another subject failing between the 429 status and its Retry-After',
    stderr: limited + '\nCache refresh failed.\nRetry-After: 120',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    id: 'PD3 another subject failing after an error label',
    stderr: limited + '\nError: Cache unavailable\nRetry-After: 120',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    id: 'PD3 failure that names its subject after the failure word',
    stderr: 'Rate limit exceeded. Failed to refresh the cache. Try again in 60 seconds.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    id: 'PD3 missing manifest between the 429 status and its Retry-After',
    stderr: limited + '\nManifest missing.\nRetry-After: 120',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    id: 'PD3 request failure of another subject',
    stderr: 'Rate limit exceeded. Cache refresh request failed. Try again in 60 seconds.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    id: 'PD3 request failure that names another subject failing',
    stderr: 'Rate limit exceeded. Request failed: cache unavailable. Try again in 60 seconds.',
    unit: ['quota'],
    shell: { verdict: ['quota'] },
  },
  {
    id: 'F4 incidental 401 in parsed result metadata',
    stdout: resultWithSearch,
    shell: {
      verdict: ['rate-limited', 25200, 'result-error'],
      terminal: ['runner_result_error', sessionLimit],
    },
  },
  {
    id: 'F4 genuine authentication refusal on stderr',
    stdout: resultWithSearch,
    stderr: 'HTTP 401 Unauthorized',
    shell: { verdict: ['auth'], terminal: ['process-output', 'HTTP 401 Unauthorized'] },
  },
  {
    id: 'F4 stdout-only refusal',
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

it.each(rows)('seat failure acceptance $id', async (row) => {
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
