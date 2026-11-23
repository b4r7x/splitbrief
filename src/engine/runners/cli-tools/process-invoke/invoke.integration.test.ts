import {
  nodeCliScript,
  promptCliScript,
  readCliPrompt,
} from '#testing/helpers/prompt-cli-script.js';
import { taskId } from '../../../../core/schemas/task.js';
import { setTimeout as delay } from 'node:timers/promises';
import { readFileSync } from 'node:fs';
import { EventEmitter, once } from 'node:events';
import {
  createSteeringPort,
  deliverToRunningCall,
  type RunningCall,
  type SteeringPort,
  type SteerOutcome,
  type SteerMessage,
} from '../../../calls/steering.js';
import { formatMessageInput } from '../../../orchestrator/queue/prompt.js';
import { seatResetWaitDeadline } from '../../../orchestrator/escalation/seat/wait.js';
import { installClaudeSteeringShim } from '#testing/helpers/claude-steering-shim.js';
import { prependPath, writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import type { ChildProcess } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  expireDeadlineAfterFile,
  freezeProbeDeadlines,
  holdTestDeadlines,
  waitForFile,
} from '#testing/helpers/fake-timers.js';
import { makeFifo } from '#testing/helpers/stderr-handshake.js';
import {
  installOpencodeSteeringShim,
  type OpencodeSteeringShimMode,
} from '#testing/helpers/opencode-steering-shim.js';
import type { CliExecutableIdentity } from '../../../../core/discovery/detection/executable.js';
import { CLI_TOOL_CATALOG } from '../../../../core/runners/cli-tool/catalog.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { killOrphanRunner } from '#testing/helpers/orphan-runner.js';
import { canSignalProcess } from '../../../../lib/process/liveness.js';
import { SIGKILL_DELAY_MS } from '../../../../lib/process/termination.js';
import { versionedCli } from '#testing/helpers/versioned-cli.js';
import {
  RUNNER_CALL_RETAINED_OUTPUT_MAX_BYTES,
  RUNNER_CALL_STDERR_MAX_BYTES,
} from '../../../calls/output-limit.js';
import { RUNNER_CALL_MESSAGE_MAX_LENGTH } from '../../../calls/schema.js';
import {
  CURSOR_MODEL_REFUSAL,
  CURSOR_MODEL_REFUSAL_FORMS,
} from '#testing/helpers/cursor-refusal.js';
import type { RunnerCallContext, RunnerCallEvent, RunnerCallResult } from '../../../calls/types.js';
import type { CliImplementerAdapter, CliInvocation, CliProtocolEvent } from '../contract.js';
import { invokeProcessCli } from './invoke.js';
import { commandCodePlannerAdapter } from '../command-code/adapter.js';
import { TUI_SHOTS_PNG } from '#testing/helpers/tui-shots-renders.js';
import { runnerCallOutcome, runnerOwnWords } from '../../../implementers/pipeline/call-result.js';
import { requireCompletedCall } from '../../../planners/require-completed-call.js';
import {
  antigravityImplementerAdapter,
  antigravityPlannerAdapter,
} from '../antigravity/adapter.js';
import { copilotImplementerAdapter } from '../copilot/adapter.js';
import { cursorImplementerAdapter } from '../cursor/adapter.js';
import { claudeCodeImplementerAdapter, claudeCodePlannerAdapter } from '../claude-code/adapter.js';
import { codexImplementerAdapter, codexPlannerAdapter } from '../codex/adapter.js';
import {
  opencodeImplementerAdapter,
  opencodePlannerAdapter,
  opencodeProtocolEvents,
} from '../opencode/adapter.js';
import { invokeCliAdapter, toCliEnvironment } from '../../invoke-cli-adapter.js';
import { resolveCliExecutable } from '../../cli-executable/resolve.js';
import { revalidateCliExecutableIdentity } from '../../cli-executable/identity.js';
import { createRunnerSandboxEnv } from '../../sandbox/env.js';

const itUnix = process.platform === 'win32' ? it.skip : it;

const callContext = {
  callId: 'process-invoke-test',
  role: 'implementer',
  backendKind: 'cli',
  runnerName: 'fixture',
} satisfies RunnerCallContext;

const LIMIT_LINE = 'Usage limit reached';
const RESET_LINE = 'Retry-After: 172800';
const LIMIT_CLOCK = new Date('2026-11-20T12:00:00Z');
const LIMIT_RESET = '2026-11-22T12:00:00.000Z';
const EARLIER_LIMIT = 'HTTP 429 on first attempt\nRetry-After: 5';

function failedCodexStderr(stderr: string, role: RunnerCallContext['role']) {
  const selected = role === 'implementer' ? codexImplementerAdapter : codexPlannerAdapter;
  return invokeProcessCli(selected, {
    invocation: invocation({
      script: `require('node:fs').writeSync(2, ${JSON.stringify(stderr)}); process.exit(1);`,
    }),
    prompt: 'fixture prompt',
    callContext: { ...callContext, role },
  });
}

const completed = {
  type: 'result',
  status: 'completed',
  text: '',

  nativeSessionId: null,
  error: null,
  partial: false,
} as const satisfies CliProtocolEvent;

const failed = {
  type: 'result',
  status: 'refused',
  text: 'partial answer',

  nativeSessionId: null,
  error: { code: 'fixture-refusal', message: 'fixture refused' },
  partial: true,
} as const satisfies CliProtocolEvent;

function adapter(
  opts: {
    output?: 'structured' | 'text';
    conflicts?: readonly string[];
    validateArgs?:
      | ((input: {
          invocationArgs: readonly string[];
          baseArgs: readonly string[];
        }) => Readonly<{ valid: true }> | Readonly<{ valid: false; conflicts: readonly string[] }>)
      | undefined;
  } = {},
): CliImplementerAdapter {
  const outputContract =
    opts.output === 'text'
      ? ({ kind: 'text-exit', successfulExitCodes: [0, 7] } as const)
      : ({ kind: 'structured-terminal', terminalEvent: 'required' } as const);
  return {
    descriptor: CLI_TOOL_CATALOG.codex,
    role: 'implementer',
    baseArgs: () => [],
    buildArgs: () => [],
    validateArgs:
      opts.validateArgs ??
      (() =>
        opts.conflicts === undefined
          ? { valid: true }
          : { valid: false, conflicts: opts.conflicts }),
    environment: {},
    outputContract,
    parse: (line) => {
      if (opts.output === 'text')
        return line === '' ? [] : [{ type: 'text', channel: 'assistant', text: line } as const];
      if (line === 'RESULT') return [completed];
      if (line === 'ERROR') return [failed];
      // Envelope frames a verbose protocol emits without producing recorded output.
      if (line.startsWith('NOISE:')) return [];
      if (line.startsWith('RESULT:')) {
        return [{ ...completed, text: Buffer.from(line.slice(7), 'base64').toString('utf8') }];
      }
      if (line.startsWith('TEXT:')) {
        return [
          {
            type: 'text',
            channel: 'assistant',
            text: Buffer.from(line.slice(5), 'base64').toString('utf8'),
          },
        ];
      }
      throw new Error('invalid fixture protocol');
    },
    terminal: ({ events }) => {
      if (opts.output === 'text') {
        const text = events.flatMap((event) => (event.type === 'text' ? [event.text] : []));
        return { ...completed, text: text.join('\n') };
      }
      const terminal = events.findLast((event) => event.type === 'result');
      if (terminal === undefined || terminal.type !== 'result') {
        throw new Error('missing terminal');
      }
      return terminal;
    },
    probe: {
      version: {
        command: ['fixture', '--version'],
        cwd: 'neutral',
        maxOutputBytes: 1024,
      },
    },
  };
}

function invocation(opts: {
  args?: readonly string[];
  environment?: Readonly<Record<string, string>>;
  script: string;
  stdin?: 'script';
  signal?: AbortSignal;
  timeoutMs?: number;
  executable?: CliExecutableIdentity;
}): CliInvocation {
  return {
    executable: opts.executable ?? executableIdentity(process.execPath),
    args: [
      '-e',
      opts.executable === undefined && opts.stdin !== 'script'
        ? nodeCliScript(opts.script)
        : opts.script,
      ...(opts.args ?? []),
    ],
    environment: opts.environment ?? {},
    cwd: tmpdir(),
    timeoutMs: opts.timeoutMs ?? 5_000,
    signal: opts.signal,
  };
}

function executableIdentity(candidate: string): CliExecutableIdentity {
  const path = realpathSync(candidate);
  const info = statSync(path);
  return {
    path,
    fingerprint: {
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeMs: info.mtimeMs,
    },
  };
}

function missingExecutableIdentity(): CliExecutableIdentity {
  return {
    path: join(tmpdir(), 'splitbrief-fixture-that-does-not-exist'),
    fingerprint: { dev: 0, ino: 0, size: 0, mtimeMs: 0 },
  };
}

function processIsAbsent(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

async function run(
  selectedAdapter: CliImplementerAdapter,
  selectedInvocation: CliInvocation,
  prompt = '',
  onEvent?: (event: RunnerCallEvent) => void,
  onSpawned?: (process: ChildProcess) => void,
) {
  return invokeProcessCli(selectedAdapter, {
    invocation: selectedInvocation,
    prompt,
    callContext,
    onEvent,
    onSpawned,
  });
}

function observeCliLines<T extends Pick<CliImplementerAdapter, 'parse'>>(
  selected: T,
  onLine: (events: readonly CliProtocolEvent[]) => void,
): T {
  return {
    ...selected,
    parse: (line) => {
      const parsed = selected.parse(line);
      onLine(parsed);
      return parsed;
    },
  };
}

function waitForOutput<T>(output: Promise<T>, call: Promise<RunnerCallResult>): Promise<T> {
  return Promise.race([
    output,
    call.then((result) => {
      throw new Error(
        `The call ended before the expected output: ${result.error?.message ?? result.status}`,
      );
    }),
  ]);
}

function outputGate(dir: string) {
  const fifo = makeFifo(join(dir, 'release-output'));
  const fd = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK);
  onTestFinished(() => closeSync(fd));
  return {
    wait: `IFS= read -r ack < ${JSON.stringify(fifo)} || exit 2`,
    release: () => writeSync(fd, 'ack\n'),
  };
}

function observeProcessGroup(onSignal: (signal: string) => void) {
  let pid: number | undefined;
  const realKill = process.kill.bind(process);
  const kill = vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
    if (pid !== undefined && target === -pid && signal !== 0) onSignal(String(signal));
    return realKill(target, signal);
  });
  onTestFinished(() => {
    kill.mockRestore();
    if (pid !== undefined) killOrphanRunner(pid);
  });
  return {
    onSpawned: (child: ChildProcess) => {
      pid = child.pid;
    },
    groupAlive: () => pid !== undefined && canSignalProcess(-pid),
  };
}

const emitPromptScript = (source: string) =>
  `const emit=v=>process.stdout.write('TEXT:'+Buffer.from(v).toString('base64')+'\\nRESULT\\n');${source};`;

describe('process steering lifecycle boundary', () => {
  itUnix.each(['timeout', 'abort'] as const)('covers %s during transport startup', async (mode) => {
    const controller = new AbortController();
    let startupSignal: AbortSignal | undefined;
    const selected = adapter();
    const result = await invokeProcessCli(
      {
        ...selected,
        steering: {
          supportsVersion: () => true,
          open: async (input) => {
            startupSignal = input.invocation.signal;
            if (mode === 'abort') setTimeout(() => controller.abort(), 10);
            await delay(100, undefined, { signal: startupSignal });
            throw new Error('startup exceeded the call deadline');
          },
        },
      },
      {
        invocation: invocation({
          script: '',
          signal: controller.signal,
          timeoutMs: mode === 'timeout' ? 10 : 1_000,
        }),
        prompt: 'initial',
        steering: createSteeringPort(),
        callContext,
      },
    );
    expect(result).toMatchObject({ status: mode === 'timeout' ? 'timeout' : 'aborted' });
    expect(startupSignal).not.toBe(controller.signal);
    expect(startupSignal?.aborted).toBe(true);
  });

  itUnix.each(['completion', 'setup'] as const)(
    'records rejected cleanup after %s as one failure',
    async (mode) => {
      const selected = adapter();
      const events: RunnerCallEvent[] = [];
      const port = createSteeringPort();
      let closed = false;
      const result = await invokeProcessCli(
        {
          ...selected,
          steering: {
            supportsVersion: () => true,
            open: async (input) => {
              input.onReady(async () => 'delivered');
              return {
                invocation: {
                  ...input.invocation,
                  args: mode === 'setup' ? ['<PROMPT>'] : input.invocation.args,
                },
                prompt: input.prompt,
                parse: selected.parse,
                onLine: () => false,
                close: async () => {
                  expect(
                    events.some(
                      (event) => event.type === 'call_completed' || event.type === 'call_error',
                    ),
                  ).toBe(false);
                  closed = true;
                  throw new Error('cleanup failed');
                },
              };
            },
          },
        },
        {
          invocation: invocation({ script: "console.log('RESULT')" }),
          prompt: 'initial',
          steering: port,
          callContext,
          onEvent: (event) => {
            events.push(event);
          },
        },
      );
      expect(closed).toBe(true);
      expect(result).toMatchObject({
        status: 'failed',
        error: { code: 'steering-transport-error', message: 'cleanup failed' },
      });
      expect(events.filter((event) => event.type === 'call_error')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'call_completed')).toHaveLength(0);
      expect(port.current()).toBeNull();
    },
  );

  itUnix('keeps the answer when the timeout fires during cleanup after the result', async () => {
    const selected = adapter();
    let cleanupStarted = false;
    const result = await invokeProcessCli(
      {
        ...selected,
        steering: {
          supportsVersion: () => true,
          open: async (input) => ({
            invocation: input.invocation,
            prompt: input.prompt,
            parse: selected.parse,
            onLine: () => false,
            close: async () => {
              cleanupStarted = true;
              await delay(1_200);
            },
          }),
        },
      },
      {
        invocation: invocation({
          stdin: 'script',
          script:
            "process.stdin.resume(); process.stdin.on('end',()=>console.log('RESULT:'+Buffer.from('final answer').toString('base64')))",
          timeoutMs: 1_000,
        }),
        prompt: 'initial',
        steering: createSteeringPort(),
        callContext,
      },
    );
    expect(cleanupStarted).toBe(true);
    expect(result).toMatchObject({ status: 'completed', text: 'final answer', error: null });
  });

  function steeredTextCall(
    script: string,
    opts: Readonly<{ close: () => Promise<void>; signal?: AbortSignal | undefined }>,
  ) {
    const selected = adapter({ output: 'text' });
    return invokeProcessCli(
      {
        ...selected,
        steering: {
          supportsVersion: () => true,
          open: async (input) => ({
            invocation: input.invocation,
            prompt: input.prompt,
            parse: selected.parse,
            onLine: () => false,
            close: opts.close,
          }),
        },
      },
      {
        invocation: invocation({
          stdin: 'script',
          script: `process.stdin.resume();process.stdin.on('end',()=>{${script}})`,
          timeoutMs: 1_000,
          ...(opts.signal !== undefined && { signal: opts.signal }),
        }),
        prompt: 'initial',
        steering: createSteeringPort(),
        callContext,
      },
    );
  }

  itUnix.each([
    {
      name: 'its answer',
      script: "console.log('final answer')",
      expected: { status: 'completed', text: 'final answer', error: null },
    },
    {
      name: 'its failed exit',
      script: 'process.exitCode = 3',
      expected: {
        status: 'failed',
        error: { code: 'non-zero-exit', message: 'CLI exited with code 3' },
      },
    },
  ] as const)(
    'keeps $name when the timeout fires during the steering cleanup of a text-exit call',
    async ({ script, expected }) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const result = await steeredTextCall(script, {
        close: async () => {
          await vi.advanceTimersByTimeAsync(1_000);
        },
      });

      expect(result).toMatchObject(expected);
    },
  );

  itUnix('ends stopped when the user stops the call during the steering cleanup', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const controller = new AbortController();
    const result = await steeredTextCall("console.log('final answer')", {
      signal: controller.signal,
      close: async () => {
        controller.abort();
      },
    });

    expect(result).toMatchObject({
      status: 'aborted',
      error: { code: 'runner_interrupted', message: 'stopped by you' },
    });
  });
});

function o4DirectEnvelopeExitScript(envelope: string): string {
  const encoded = Buffer.from(envelope, 'utf8').toString('base64');
  return `process.stdout.write(Buffer.from('${encoded}','base64').toString('utf8')+'\\n');process.exitCode=1;`;
}

function opencodeEnvelopeInvocation(envelope: string) {
  return invocation({
    script: o4DirectEnvelopeExitScript(envelope),
    args: [],
  });
}

it.each([
  {
    label: 'near-limit ASCII',
    remoteName: `${'a'.repeat(251)}.png`,
    pasteName: 'pasted.webp',
    fail: false,
  },
  {
    label: 'near-limit multibyte',
    remoteName: `${'界'.repeat(83)}aa.png`,
    pasteName: 'pasted.jpeg',
    fail: false,
  },
  { label: 'duplicate basenames', remoteName: 'design.png', pasteName: 'design.png', fail: false },
  { label: 'failed call', remoteName: 'design.png', pasteName: 'pasted.gif', fail: true },
])(
  'delivers only selected Command Code images and removes its copies ($label)',
  async ({ remoteName, pasteName, fail }) => {
    await withTempDir('command-code-image-delivery', async (dir) => {
      const cwd = join(realpathSync(dir), 'workspace');
      const downloads = join(realpathSync(dir), 'home', 'Downloads');
      const authorized = join(realpathSync(dir), 'authorized');
      const clipboard = join(realpathSync(dir), 'clipboard');
      for (const directory of [cwd, downloads, authorized, clipboard]) {
        mkdirSync(directory, { recursive: true });
      }
      const local = join(cwd, 'local.png');
      const remote = join(downloads, remoteName);
      const shared = join(authorized, 'shared.png');
      const paste = join(clipboard, pasteName);
      const removed = join(downloads, 'gone.png');
      for (const path of [local, remote, shared, paste, join(downloads, 'sibling.png')]) {
        writeFileSync(path, TUI_SHOTS_PNG);
      }
      const capture = join(dir, 'delivered.json');
      const command = writeFakeNodeCli(
        dir,
        'cmd',
        String.raw`
const fs = require('node:fs');
const { dirname, join, relative, resolve } = require('node:path');
const prompt = fs.readFileSync(0, 'utf8');
const paths = JSON.parse(prompt.split('\nAttached image paths\n')[1]);
const args = process.argv.slice(2);
const roots = [process.cwd(), ...args.flatMap((arg, index) => arg === '--add-dir' ? [args[index + 1]] : [])];
const output = paths.map((path, index) => {
  const reachable = roots.some((root) => !relative(resolve(root), path).startsWith('..'));
  if (!reachable) return { path, denied: true };
  const bytes = fs.readFileSync(path).toString('hex');
  const event = (type, fields) => console.log(JSON.stringify({
    type: 'event',
    event: { type, toolName: 'read_file', toolCallId: 'read-' + index, ...fields },
  }));
  event('tool_queued', { input: { file_path: path } });
  event('tool_completed', { result: [{ type: 'image', source: {
    type: 'base64', media_type: 'image/png', data: 'fixture-image-bytes',
  } }] });
  return { path, bytes, sibling: fs.existsSync(join(dirname(path), 'sibling.png')) };
});
fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify(output));
if (${fail}) process.exitCode = 1;
else console.log(JSON.stringify({ type: 'result', subtype: 'success', finalText: JSON.stringify(output) }));
`,
      );
      const result = await invokeProcessCli(commandCodePlannerAdapter, {
        callContext: { ...callContext, role: 'planner' },
        prompt: 'Inspect each image',
        invocation: {
          executable: executableIdentity(command),
          args: ['--add-dir', authorized],
          cwd,
          environment: {},
          timeoutMs: 5_000,
          signal: undefined,
          images: [local, remote, shared, paste, removed].map((path) => ({
            id: path,
            kind: 'image',
            path,
            mimeType: 'image/png',
            sizeBytes: TUI_SHOTS_PNG.length,
          })),
        },
      });
      expect(result.status).toBe(fail ? 'failed' : 'completed');
      const bytes = TUI_SHOTS_PNG.toString('hex');
      const delivered = JSON.parse(readFileSync(capture, 'utf8'));
      const privateCopy = expect.stringContaining(join('.splitbrief', 'clipboard', 'call-images-'));
      expect(delivered).toEqual([
        { path: local, bytes, sibling: false },
        { path: privateCopy, bytes, sibling: false },
        { path: shared, bytes, sibling: false },
        { path: privateCopy, bytes, sibling: false },
      ]);
      expect(basename(delivered[1].path)).toBe('1.png');
      expect(basename(delivered[3].path)).toBe(`3.${pasteName.split('.').at(-1)}`);
      expect(
        delivered
          .slice(1)
          .filter(({ path }: { path: string }) => path !== shared)
          .every(({ path }: { path: string }) => !existsSync(path)),
      ).toBe(true);
      expect(result.toolUses.map((use) => use.input.file_path)).toEqual([
        local,
        remote,
        shared,
        paste,
      ]);
    });
  },
);

describe('invokeProcessCli', () => {
  it('transports a multibyte prompt losslessly through stdin', async () => {
    const prompt = `${'🙂漢字'.repeat(12_000)}\nFINAL-SENTINEL-Ω`;
    const stdinResult = await run(
      adapter(),
      invocation({
        stdin: 'script',
        script: emitPromptScript(
          "let v='';process.stdin.setEncoding('utf8');process.stdin.on('data',c=>v+=c);process.stdin.on('end',()=>emit(v))",
        ),
      }),
      prompt,
    );
    expect(Buffer.byteLength(prompt, 'utf8')).toBeGreaterThan(120_000);
    expect(stdinResult).toMatchObject({ status: 'completed', text: prompt });
  });

  it('fails when a non-reading child closes before a large stdin prompt is delivered', async () => {
    const promptMarker = 'PROMPT-MUST-NOT-APPEAR-IN-DIAGNOSTICS';
    const result = await run(
      adapter(),
      invocation({
        stdin: 'script',
        script:
          "require('node:fs').closeSync(0);process.stdout.write('RESULT\\n');setInterval(()=>{},1000)",
      }),
      `${promptMarker}${'x'.repeat(8 * 1024 * 1024)}`,
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'prompt-transport-error' },
    });
    expect(result.error?.message).not.toContain(promptMarker);
  });

  it('fails when a child exits 0 with no words before a large stdin prompt is delivered', async () => {
    const result = await run(
      adapter(),
      invocation({ stdin: 'script', script: "require('node:fs').closeSync(0);process.exit(0)" }),
      'x'.repeat(8 * 1024 * 1024),
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'prompt-transport-error' },
    });
  });

  // The limit line is on stderr before the pipe under the prompt breaks; the broken pipe must not
  // turn a seat-switch halt into a planner-call-failed one.
  it('classifies a usage limit printed by a child that exits before reading its stdin prompt', async () => {
    const line =
      'error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h6m30s.';
    const result = await run(
      adapter(),
      invocation({
        stdin: 'script',
        script: `process.stderr.write(${JSON.stringify(`${line}\n`)});process.exit(1)`,
      }),
      'x'.repeat(8 * 1024 * 1024),
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'usage-limit', message: line },
    });
    expect(runnerCallOutcome(result).state).toBe('usage-limit');
    let plannerError: unknown;
    try {
      requireCompletedCall(result);
    } catch (err) {
      plannerError = err;
    }
    expect(runnerOwnWords(plannerError)).toBe(line);
  });

  it('rejects malformed placeholders and configured argument conflicts before spawn', async () => {
    const missingExecutable = missingExecutableIdentity();
    const placeholder = await run(
      adapter(),
      invocation({ executable: missingExecutable, args: ['prefix-<PROMPT>'], script: '' }),
    );
    const conflict = await run(
      adapter({ conflicts: ['--output-format'] }),
      invocation({ executable: missingExecutable, script: '' }),
    );

    expect(placeholder.error?.code).toBe('prompt-transport-error');
    expect(conflict.error?.code).toBe('argument-conflict');
  });

  it('normalizes adapter validation throws and malformed results before spawning', async () => {
    const markerPath = join(tmpdir(), `splitbrief-prelaunch-${process.pid}.marker`);
    try {
      const throwing = await run(
        adapter({
          validateArgs: () => {
            throw new Error(`validation leaked ${markerPath}`);
          },
        }),
        invocation({
          script: `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'spawned')`,
        }),
      );
      const malformed = await run(
        adapter({ validateArgs: () => ({ valid: 'yes' }) as never }),
        invocation({
          script: `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'spawned')`,
        }),
      );

      expect(throwing).toMatchObject({
        status: 'failed',
        error: { code: 'callback-failure' },
      });
      expect(malformed).toMatchObject({
        status: 'failed',
        error: { code: 'callback-failure' },
      });
      expect(JSON.stringify({ throwing, malformed })).not.toContain(markerPath);
      expect(throwing.error?.message).not.toContain(markerPath);
      expect(existsSync(markerPath)).toBe(false);
    } finally {
      try {
        unlinkSync(markerPath);
      } catch {
        // The marker is only a test canary; absence is the assertion above.
      }
    }
  });

  it('fails before spawn when the environment read or the start callback throws', async () => {
    const unreadable = new Proxy<Record<string, string>>(
      {},
      {
        ownKeys() {
          throw new Error('environment read failed');
        },
      },
    );
    const setup = await run(
      adapter(),
      invocation({ executable: missingExecutableIdentity(), environment: unreadable, script: '' }),
    );
    const start = await run(
      adapter(),
      invocation({ executable: missingExecutableIdentity(), script: '' }),
      '',
      (event) => {
        if (event.type === 'call_started') throw new Error('consumer failed');
      },
    );

    expect(setup).toMatchObject({
      status: 'failed',
      error: { code: 'callback-failure', message: 'Runner adapter setup failed' },
    });
    expect(start).toMatchObject({
      status: 'failed',
      error: { code: 'callback-failure', message: 'Runner event callback failed' },
    });
  });

  it('turns an onSpawned exception into a reaped callback-failure result', async () => {
    let spawned = false;
    const result = await run(
      adapter(),
      invocation({ script: 'setInterval(()=>{},1000)' }),
      '',
      undefined,
      () => {
        spawned = true;
        throw new Error('prelaunch callback failed');
      },
    );

    expect(spawned).toBe(true);
    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'callback-failure' },
    });
  });

  it.each([
    ['output protocol', '--output-format'],
    ['prompt transport', '--prompt'],
    ['permission mode', '--allow-all'],
    ['model policy', '--model'],
    ['terminal behavior', '--terminal-event'],
  ])('rejects a protected %s conflict from the exact invocation argv', async (_name, flag) => {
    const result = await run(
      adapter({
        validateArgs: ({ invocationArgs }) =>
          invocationArgs.includes(flag) ? { valid: false, conflicts: [flag] } : { valid: true },
      }),
      invocation({
        executable: missingExecutableIdentity(),
        args: [flag],
        script: '',
      }),
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'argument-conflict', message: expect.stringContaining(flag) },
    });
  });

  it('preserves accepted argument order, quoting, Unicode, and prompt-like values', async () => {
    const acceptedArgs = [
      '--label',
      'two words',
      `quote'"pair`,
      'Zażółć 🙂',
      'Describe how --model affects a prompt',
    ];
    const result = await run(
      adapter({
        output: 'text',
        validateArgs: ({ invocationArgs }) =>
          invocationArgs.includes('--output-format')
            ? { valid: false, conflicts: ['--output-format'] }
            : { valid: true },
      }),
      invocation({
        args: ['--', ...acceptedArgs],
        script: 'process.stdout.write(JSON.stringify(process.argv.slice(1)))',
      }),
      'confirm argv independently of stdin\n'.repeat(65_536),
    );

    expect(result.status).toBe('completed');
    expect(JSON.parse(result.text)).toEqual(acceptedArgs);
  });

  it('supports structured terminal failures and successful text-by-exit output', async () => {
    const structured = await run(
      adapter(),
      invocation({ script: "process.stdout.write('ERROR\\n')" }),
    );
    const text = await run(
      adapter({ output: 'text' }),
      invocation({ script: "process.stdout.write('plain output');process.exitCode=7" }),
    );

    expect(structured).toMatchObject({
      status: 'refused',
      text: 'partial answer',
      partial: true,
      error: { code: 'fixture-refusal' },
    });
    expect(text).toMatchObject({ status: 'completed', text: 'plain output' });
  });

  it('surfaces the real Codex failure from its error + turn.failed pair on a non-zero exit', async () => {
    // Captured verbatim from `codex exec --json` (codex-cli 0.146.0): one failed
    // turn is reported as an `error` record, then `turn.failed`, then exit 1.
    const realMessage =
      'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.';
    const stream = [
      '{"type":"thread.started","thread_id":"019fd8af-fdab-7f11-a014-29c1de9fe822"}',
      '{"type":"turn.started"}',
      `{"type":"error","message":"${realMessage}"}`,
      `{"type":"turn.failed","error":{"message":"${realMessage}"}}`,
    ].join('\n');
    const encoded = Buffer.from(stream, 'utf8').toString('base64');
    const script = `process.stdout.write(Buffer.from('${encoded}','base64').toString('utf8')+'\\n');process.exitCode=1;`;

    const result = await run(
      codexImplementerAdapter,
      invocation({
        script,
      }),
      'fixture prompt',
    );

    expect(result).toMatchObject({
      status: 'failed',
      nativeSessionId: '019fd8af-fdab-7f11-a014-29c1de9fe822',
      error: { code: 'codex-turn-failed', message: realMessage },
    });
  });

  it.each([
    { seat: 'PLAN', role: 'planner' },
    { seat: 'BUILD', role: 'implementer' },
    { seat: 'REVIEW', role: 'review' },
  ] as const)('uses the next stderr line as the reset for a $seat limit', async ({ role }) => {
    const message = `${LIMIT_LINE}\n${RESET_LINE}`;
    const result = await failedCodexStderr(message, role);
    expect(result.error?.code).toBe('usage-limit');
    expect.soft(result.error?.message).toBe(message);
    expect(
      seatResetWaitDeadline({ message: result.error?.message ?? '' }, LIMIT_CLOCK)?.toISOString(),
    ).toBe(LIMIT_RESET);
  });

  it('uses the final usage limit after an earlier retry scrolls out of the tail', async () => {
    const message = `${LIMIT_LINE}\n${RESET_LINE}`;
    const diagnostic = `${EARLIER_LIMIT}\n${'progress\n'.repeat(60)}${message}`;
    const result = await failedCodexStderr(diagnostic, 'implementer');
    expect.soft(result.error).toEqual({ code: 'usage-limit', message });
    expect(
      seatResetWaitDeadline({ message: result.error?.message ?? '' }, LIMIT_CLOCK)?.toISOString(),
    ).toBe(LIMIT_RESET);
  });

  it('includes the first line of the 60-line tail and keeps the first usage match', async () => {
    const message = `${LIMIT_LINE}. ${RESET_LINE}`;
    const diagnostic = [
      'HTTP 429 on first attempt. Retry-After: 5',
      message,
      ...Array.from({ length: 58 }, () => 'progress'),
      'Rate limit exceeded. Retry-After: 60',
    ].join('\n');
    const result = await failedCodexStderr(diagnostic, 'implementer');
    expect.soft(result.error).toEqual({ code: 'usage-limit', message });
    expect(
      seatResetWaitDeadline({ message: result.error?.message ?? '' }, LIMIT_CLOCK)?.toISOString(),
    ).toBe(LIMIT_RESET);
  });

  it.each([
    { condition: 'missing', tail: '' },
    { condition: 'invalid', tail: '\nRetry-After: unknown' },
    { condition: 'separated by a progress line', tail: `\nprogress\n${RESET_LINE}` },
  ])('ignores the older deadline when the current reset is $condition', async ({ tail }) => {
    const diagnostic = `${EARLIER_LIMIT}\n${'progress\n'.repeat(60)}${LIMIT_LINE}${tail}`;
    const result = await failedCodexStderr(diagnostic, 'implementer');
    expect.soft(result.error).toEqual({ code: 'usage-limit', message: LIMIT_LINE });
    expect(
      seatResetWaitDeadline({ message: result.error?.message ?? '' }, LIMIT_CLOCK),
    ).toBeUndefined();
  });

  it('passes the numeric reset after vague advice to the seat wait', async () => {
    const message = `${LIMIT_LINE}. Please try again in a few minutes.\nTry again in 2 hours.`;
    const result = await failedCodexStderr(message, 'implementer');
    expect(result.error).toEqual({ code: 'usage-limit', message });
    expect(
      seatResetWaitDeadline({ message: result.error?.message ?? '' }, LIMIT_CLOCK)?.toISOString(),
    ).toBe('2026-11-20T14:00:00.000Z');
  });

  it("keeps the first line's own reset", async () => {
    const message = `${LIMIT_LINE}. ${RESET_LINE}`;
    const result = await failedCodexStderr(`${message}\nRetry-After: 60`, 'implementer');
    expect.soft(result.error).toMatchObject({ code: 'usage-limit', message });
    expect(
      seatResetWaitDeadline({ message: result.error?.message ?? '' }, LIMIT_CLOCK)?.toISOString(),
    ).toBe(LIMIT_RESET);
  });

  it('ignores an invalid or nonadjacent reset', async () => {
    for (const tail of ['', '\nRetry-After: unknown', `\n\n${RESET_LINE}`]) {
      const result = await failedCodexStderr(LIMIT_LINE + tail, 'implementer');
      expect(result.error, tail).toMatchObject({ code: 'usage-limit', message: LIMIT_LINE });
      expect(
        seatResetWaitDeadline({ message: result.error?.message ?? '' }, LIMIT_CLOCK),
      ).toBeUndefined();
    }
  });

  itUnix('never borrows a reset from stdout', async () => {
    await withTempDir('stdout-reset', async (dir) => {
      const gate = outputGate(dir);
      const selected = observeCliLines({ ...adapter(), parse: () => [completed] }, () =>
        gate.release(),
      );
      const result = await run(
        selected,
        invocation({
          script: `
const { writeSync } = require('node:fs');
writeSync(1, ${JSON.stringify(`${RESET_LINE}\n`)});
require('node:child_process').execFileSync('/bin/sh', ['-c', ${JSON.stringify(gate.wait)}]);
writeSync(2, ${JSON.stringify(LIMIT_LINE)});
process.exit(1);
`,
        }),
      );
      expect(result.error).toMatchObject({ code: 'usage-limit', message: LIMIT_LINE });
      expect(
        seatResetWaitDeadline({ message: result.error?.message ?? '' }, LIMIT_CLOCK),
      ).toBeUndefined();
    });
  });

  it('never waits on a sign-out followed by a reset', async () => {
    const message = 'Error: not logged in';
    const result = await failedCodexStderr(`${message}\n${RESET_LINE}`, 'implementer');
    expect(result.error).toMatchObject({ code: 'unauthenticated', message });
    expect(
      seatResetWaitDeadline({ message: result.error?.message ?? '' }, LIMIT_CLOCK),
    ).toBeUndefined();
  });

  it('keeps the first sign-out diagnostic when a later line classifies the halt', async () => {
    const message = 'Error: not logged in';
    const diagnostic = `${message}\n${'progress\n'.repeat(60)}Please run /login`;
    const result = await failedCodexStderr(diagnostic, 'implementer');
    expect(result.error).toEqual({ code: 'unauthenticated', message });
  });

  it('carries data.message, not the bare exit code', () => {
    const detail = 'Unexpected server error. Check server logs for details.';
    const envelope = JSON.stringify({
      type: 'error',
      error: { name: 'UnknownError', data: { message: detail } },
    });

    expect(opencodeProtocolEvents(envelope)).toEqual([
      { type: 'warning', code: 'opencode-error', message: `UnknownError: ${detail}` },
    ]);
  });

  it('drives usage-limit and unauthenticated classification via runnerCallOutcome', async () => {
    const usageEnvelope = JSON.stringify({
      type: 'error',
      error: { name: 'UnknownError', data: { message: 'Rate limit exceeded' } },
    });
    const authEnvelope = JSON.stringify({
      type: 'error',
      error: {
        name: 'UnknownError',
        data: {
          message:
            'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.',
        },
      },
    });

    const usageResult = await run(
      opencodeImplementerAdapter,
      opencodeEnvelopeInvocation(usageEnvelope),
      'fixture prompt',
    );
    const authResult = await run(
      opencodeImplementerAdapter,
      opencodeEnvelopeInvocation(authEnvelope),
      'fixture prompt',
    );

    expect(usageResult.error?.message).toBe('UnknownError: Rate limit exceeded');
    expect(runnerCallOutcome(usageResult).state).toBe('usage-limit');
    expect(authResult.error?.message).toContain('log out and sign in again');
    expect(runnerCallOutcome(authResult).state).toBe('unauthenticated');
  });

  it('a provider.no-route error line takes the missing-model code, so the brief is not retried', async () => {
    // Recorded on 2026-10-17: opencode with no Ollama Cloud credential. A misspelled model
    // or an unavailable variant prints the same refusal.
    const envelope = JSON.stringify({
      type: 'error',
      error: {
        type: 'provider.no-route',
        message: 'Model unavailable: ollama-cloud/deepseek-v4.1-flash',
      },
    });

    const result = await run(
      opencodeImplementerAdapter,
      opencodeEnvelopeInvocation(envelope),
      'fixture prompt',
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: {
        code: 'missing-model',
        message: 'provider.no-route: Model unavailable: ollama-cloud/deepseek-v4.1-flash',
      },
    });
    expect(runnerCallOutcome(result).state).toBe('missing-model');
  });

  it("a text-exit adapter's parsed failed terminal wins over the bare non-zero exit code", async () => {
    // Captured verbatim from `opencode run --format json`: the provider failure
    // arrives as an error envelope on stdout and the process then exits 1.
    const envelope =
      '{"type":"error","timestamp":1786189284110,"sessionID":"ses_01ed27dc5ffeO5NkTAti48djZr","error":{"name":"UnknownError","data":{"message":"Unexpected server error. Check server logs for details.","ref":"err_1bf036f6"}}}';
    const encoded = Buffer.from(envelope, 'utf8').toString('base64');

    const diagnosed = await run(
      opencodeImplementerAdapter,
      invocation({
        script: `process.stdout.write(Buffer.from('${encoded}','base64').toString('utf8')+'\\n');process.exitCode=1;`,
        args: [],
      }),
      'fixture prompt',
    );
    const undiagnosed = await run(
      adapter({ output: 'text' }),
      invocation({ script: 'process.exitCode=1' }),
    );

    expect(diagnosed).toMatchObject({
      status: 'failed',
      nativeSessionId: 'ses_01ed27dc5ffeO5NkTAti48djZr',
      error: {
        code: 'opencode-error',
        message: 'UnknownError: Unexpected server error. Check server logs for details.',
      },
    });
    expect(undiagnosed.error?.code).toBe('non-zero-exit');
  });

  // Reconstructed from run 2026-10-05-s6-central-checks-and-renders-plus-the-carried-in--3
  // (T006 implementer-6 at 18:35:32Z, T025 implementer-31 at 00:09:55Z) over the line shapes of
  // testing/fixtures/opencode/stream-json.ndjson: a tool step finished, the next provider call
  // failed with an error line, OpenCode retried it and went on streaming. The old adapter ended the
  // call on the error line and dropped its text, so the provider message here is illustrative.
  const OPENCODE_SESSION = 'ses_ef2ac0fd0ffe17uu23hHuymsa3';
  const openCodeLine = (record: Record<string, unknown>): string =>
    JSON.stringify({ timestamp: 1791225332985, sessionID: OPENCODE_SESSION, ...record });
  const stepStart = openCodeLine({ type: 'step_start', part: { type: 'step-start' } });
  const toolStep = [
    stepStart,
    openCodeLine({
      type: 'tool_use',
      part: {
        type: 'tool',
        id: 'call_01_k7a6wkux102lafremdh2e8vw',
        tool: 'bash',
        state: {
          status: 'completed',
          input: { command: 'grep -n checkCommandRefusal src/engine/orchestrator/planning' },
          output: '207:export function checkCommandRefusal(',
        },
      },
    }),
    openCodeLine({
      type: 'step_finish',
      part: {
        type: 'step-finish',
        reason: 'tool-calls',
        tokens: { input: 6071, output: 264, reasoning: 12, cache: { read: 172160, write: 0 } },
      },
    }),
  ];
  const providerError = openCodeLine({
    type: 'error',
    error: {
      name: 'APIError',
      data: { message: 'Upstream stream ended unexpectedly', statusCode: 502, isRetryable: true },
    },
  });
  const handBack =
    'Implemented the refusal check.\n\n{"status":"done","filesChanged":["src/engine/orchestrator/planning/sanitize-discovered-validation.ts"],"touchedNotSuggested":[],"notes":null,"decisions":[]}';
  const finalStep = [
    stepStart,
    openCodeLine({ type: 'text', part: { type: 'text', text: handBack } }),
    openCodeLine({
      type: 'step_finish',
      part: { type: 'step-finish', reason: 'stop', tokens: { input: 1200, output: 310 } },
    }),
  ];
  const opencodeStream = (lines: readonly string[], opts: { exitCode: number; stderr?: string }) =>
    invocation({
      script: [
        `process.stdout.write(Buffer.from('${Buffer.from(`${lines.join('\n')}\n`, 'utf8').toString('base64')}','base64').toString('utf8'))`,
        ...(opts.stderr === undefined
          ? []
          : [`process.stderr.write(${JSON.stringify(opts.stderr)})`]),
        `process.exitCode=${opts.exitCode}`,
      ].join(';'),
      args: [],
    });
  const warningsOf = (events: readonly RunnerCallEvent[]) =>
    events.flatMap((event) => (event.type === 'call_warning' ? [event.warning] : []));

  it('an OpenCode error line followed by more output is a warning with the provider text, and the call completes', async () => {
    const events: RunnerCallEvent[] = [];
    const result = await run(
      opencodeImplementerAdapter,
      opencodeStream([...toolStep, providerError, ...finalStep], { exitCode: 0 }),
      'fixture prompt',
      (event) => events.push(event),
    );

    expect(result).toMatchObject({ status: 'completed', text: handBack, error: null });
    expect(result.nativeSessionId).toBe(OPENCODE_SESSION);
    expect(warningsOf(events)).toContainEqual(
      expect.objectContaining({
        code: 'opencode-error',
        message: 'APIError: Upstream stream ended unexpectedly',
      }),
    );
    expect(JSON.stringify(events)).not.toContain('CLI emitted output after its terminal result');
  });

  it('an OpenCode error line that ends the stream is the call failure in the provider words', async () => {
    const result = await run(
      opencodeImplementerAdapter,
      opencodeStream([...toolStep, providerError], { exitCode: 0 }),
      'fixture prompt',
    );

    expect(result).toMatchObject({
      status: 'failed',
      nativeSessionId: OPENCODE_SESSION,
      error: { code: 'opencode-error', message: 'APIError: Upstream stream ended unexpectedly' },
    });
  });

  // Reconstructed from the same run, T026 implementer-33 at 00:50:18Z: OpenCode printed its whole
  // hand-back (summary and JSON report, 00:50:18.439Z) and exited 1 a tenth of a second later with
  // no error line and no step finish after it.
  it('exit 1 right after a complete OpenCode hand-back keeps the hand-back and warns about the exit', async () => {
    const events: RunnerCallEvent[] = [];
    const result = await run(
      opencodeImplementerAdapter,
      opencodeStream([...toolStep, stepStart, finalStep[1] ?? ''], { exitCode: 1 }),
      'fixture prompt',
      (event) => events.push(event),
    );

    expect(result).toMatchObject({ status: 'completed', text: handBack, error: null });
    expect(warningsOf(events)).toContainEqual(
      expect.objectContaining({
        code: 'non_zero_exit_after_answer',
        message: expect.stringContaining('code 1'),
      }),
    );
  });

  it('exit 1 with no final answer after the last tool call still fails on the exit code', async () => {
    const result = await run(
      opencodeImplementerAdapter,
      opencodeStream(
        [
          stepStart,
          openCodeLine({ type: 'text', part: { type: 'text', text: 'Let me read the files.' } }),
          ...toolStep.slice(1),
        ],
        { exitCode: 1 },
      ),
      'fixture prompt',
    );

    expect(result).toMatchObject({ status: 'failed', error: { code: 'non-zero-exit' } });
  });

  it('exit 1 after a hand-back with a halt line on stderr still halts in the tool words', async () => {
    const line = "You've hit your usage limit. Try again later.";
    const result = await run(
      opencodeImplementerAdapter,
      opencodeStream([...toolStep, stepStart, finalStep[1] ?? ''], {
        exitCode: 1,
        stderr: `${line}\n`,
      }),
      'fixture prompt',
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'usage-limit', message: line },
    });
  });

  it('exit 1 with the codex input-cap refusal on stderr classifies input-too-large, not a bare exit', async () => {
    // Captured live from `codex exec` on 2026-10-05; the halt read "CLI exited with code 1"
    // and offered a retry that rebuilds the same oversized prompt.
    const line =
      'Error: turn/start: turn/start failed: Input exceeds the maximum length of 1048576 characters. (code -32602), data: {"input_error_code":"input_too_large","max_chars":1048576,"actual_chars":1106026}';
    const result = await run(
      adapter(),
      invocation({
        script: `process.stderr.write(${JSON.stringify(`${line}\n`)});process.exit(1)`,
      }),
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'input-too-large', message: line },
    });
    expect(runnerCallOutcome(result).state).toBe('input-too-large');
  });

  it("an is_error result that says 'Prompt is too long' classifies input-too-large, not a result error", async () => {
    // Claude Code's refusal of an oversized final review, captured live on 2026-10-16.
    const frame = JSON.stringify({
      type: 'result',
      is_error: true,
      result: 'Prompt is too long',
      session_id: 'claude-too-long',
    });
    const result = await run(
      claudeCodeImplementerAdapter,
      invocation({
        script: `process.stdout.write(${JSON.stringify(`${frame}\n`)});process.exitCode=1`,
      }),
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'input-too-large', message: 'Prompt is too long' },
    });
    expect(runnerCallOutcome(result).state).toBe('input-too-large');
  });

  it("exit 1 with 'Not logged in' on stderr classifies unauthenticated", async () => {
    const result = await run(
      adapter(),
      invocation({ script: "process.stderr.write('Not logged in\\n');process.exit(1)" }),
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'unauthenticated', message: 'Not logged in' },
    });
  });

  const colouredSignIn = 'Please run /lo\u001b[31mgin\u001b[0m';

  it.each([
    { adapter: 'Codex', selected: codexImplementerAdapter },
    { adapter: 'OpenCode', selected: opencodeImplementerAdapter },
  ])('recognizes colour inside the only sign-in phrase on $adapter', async ({ selected }) => {
    holdTestDeadlines();
    const result = await run(
      selected,
      invocation({
        script: `require('node:fs').writeSync(2, ${JSON.stringify(colouredSignIn)});process.exitCode=1`,
      }),
      'Build the brief.',
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'unauthenticated', message: 'Please run /login' },
    });
  });

  it('keeps an authoritative terminal when stderr contains a coloured refusal', async () => {
    holdTestDeadlines();
    const message = 'Rate limit exceeded for this account.';
    const terminal = JSON.stringify({ type: 'turn.failed', error: { message } });
    const result = await run(
      codexImplementerAdapter,
      invocation({
        script: `console.log(${JSON.stringify(terminal)});process.stderr.write(${JSON.stringify(colouredSignIn)});process.exitCode=1`,
      }),
      'Build the brief.',
    );

    expect(result.error).toMatchObject({ code: 'codex-turn-failed', message });
  });

  it('keeps ordinary coloured stderr on its original failure path', async () => {
    holdTestDeadlines();
    const diagnostic = 'Workspace index is \u001b[31mcorrupt\u001b[0m';
    const result = await run(
      codexImplementerAdapter,
      invocation({
        script: `process.stderr.write(${JSON.stringify(diagnostic)});process.exitCode=23`,
      }),
      'Build the brief.',
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'non-zero-exit', message: 'CLI exited with code 23' },
    });
  });

  it("exit 1 with 'unknown option' on stderr classifies implementer-recipe-invalid", async () => {
    const result = await run(
      adapter(),
      invocation({
        script: 'process.stderr.write("error: unknown option \'--yolo\'\\n");process.exit(1)',
      }),
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'implementer-recipe-invalid', message: "error: unknown option '--yolo'" },
    });
  });

  // The message templates in the claude 2.1.281 binary; the dependency names are illustrative.
  const sandboxReason =
    'sandbox is enabled but dependencies are missing: bubblewrap, socat · install missing tools (e.g. apt install bubblewrap socat) or see https://code.claude.com/docs/en/sandboxing';

  it('exit 1 from a Claude Code sandbox that refuses to start halts on its own line', async () => {
    const line = `Error: sandbox required but unavailable: ${sandboxReason}`;
    const stderr = `\n${line}\n  sandbox.failIfUnavailable is set — refusing to start without a working sandbox.\n`;
    const result = await run(
      adapter(),
      invocation({
        script: `process.stderr.write(${JSON.stringify(stderr)});process.exit(1)`,
      }),
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'implementer-recipe-invalid', message: line },
    });
  });

  it('a later failure after the unavailable-sandbox warning is not a recipe halt', async () => {
    const stderr = `\n⚠ Sandbox disabled: ${sandboxReason}\n  Commands will run WITHOUT sandboxing. Network and filesystem restrictions will NOT be enforced.\n`;
    const result = await run(
      adapter(),
      invocation({
        script: `process.stderr.write(${JSON.stringify(stderr)});process.exit(1)`,
      }),
    );

    expect(result.status).toBe('failed');
    expect(result.error?.code).not.toBe('implementer-recipe-invalid');
  });

  it('exit 3 with the antigravity quota line on stderr classifies usage-limit', async () => {
    // Captured live from `agy -p` (antigravity 1.2.7) on 2026-09-21: the retry after a first
    // hit that exited 0. The synthetic text-exit adapter here has no terminal, so only the
    // stderr tail can name the limit.
    const line =
      'error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h3m48s.';
    const result = await run(
      adapter({ output: 'text' }),
      invocation({
        script: `process.stderr.write(${JSON.stringify(`${line}\n`)});process.exit(3)`,
      }),
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'usage-limit', message: line },
    });
    expect(runnerCallOutcome(result).state).toBe('usage-limit');
  });

  it('classifies a usage-limit phrase in the tail of stdout, not only stderr', async () => {
    const result = await run(
      adapter(),
      invocation({
        script: "process.stdout.write('TEXT:hit your usage limit\\n');process.exit(1)",
      }),
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'usage-limit', message: 'TEXT:hit your usage limit' },
    });
  });

  it('ignores halt phrases in the transcript above the last stdout line', async () => {
    const transcript = [
      'TEXT:wrote src/billing/invoice.ts',
      'TEXT:mkdir .cache: permission denied',
      'TEXT:added the "not logged in" banner to the header',
      'NOISE:turn finished',
    ].join('\n');

    const result = await run(
      adapter(),
      invocation({
        script: `process.stdout.write(${JSON.stringify(`${transcript}\n`)});process.exit(1)`,
      }),
    );

    expect(result).toMatchObject({ status: 'failed', error: { code: 'non-zero-exit' } });
  });

  it('keeps last-result-wins for restated terminals and fail-closed on contradictory exits', async () => {
    const restated = await run(
      adapter(),
      invocation({ script: "process.stdout.write('ERROR\\nERROR\\n')" }),
    );
    const contradiction = await run(
      adapter(),
      invocation({ script: "process.stdout.write('RESULT\\n');process.exitCode=2" }),
    );

    expect(restated).toMatchObject({ status: 'refused', error: { code: 'fixture-refusal' } });
    expect(contradiction).toMatchObject({ status: 'failed', error: { code: 'non-zero-exit' } });
  });

  it.each([
    {
      name: 'spawn-not-found',
      expectedStatus: 'failed',
      expectedCode: 'spawn-not-found',
      invocation: invocation({ executable: missingExecutableIdentity(), script: '' }),
    },
    {
      name: 'non-zero-exit',
      expectedStatus: 'failed',
      expectedCode: 'non-zero-exit',
      invocation: invocation({ script: 'process.exit(23)' }),
    },
    {
      name: 'signal-exit',
      expectedStatus: 'failed',
      expectedCode: 'signal-exit',
      invocation: invocation({ script: "process.kill(process.pid,'SIGTERM')" }),
    },
    {
      name: 'protocol-failure',
      expectedStatus: 'failed',
      expectedCode: 'protocol-failure',
      invocation: invocation({ script: "process.stdout.write('not-protocol\\n')" }),
    },
    {
      name: 'missing-terminal',
      expectedStatus: 'incomplete',
      expectedCode: 'protocol-failure',
      invocation: invocation({ script: '' }),
    },
  ])(
    'maps $name to a stable terminal outcome',
    async ({ invocation: selected, expectedStatus, expectedCode }) => {
      const result = await run(adapter(), selected);
      expect(result.status).toBe(expectedStatus);
      expect(result.error?.code).toBe(expectedCode);
    },
  );

  it('completes a long protocol session past the recorded-delta event budget', async () => {
    const deltas = 5_000;
    const script = [
      'const frames=[]',
      `for(let i=0;i<${deltas};i++)frames.push('TEXT:'+Buffer.from('delta '+i).toString('base64'))`,
      "frames.push('RESULT:'+Buffer.from('final answer').toString('base64'))",
      "process.stdout.write(frames.join('\\n')+'\\n')",
    ].join(';');
    const events: RunnerCallEvent[] = [];

    const result = await run(adapter(), invocation({ script }), '', (event) => events.push(event));

    expect(result).toMatchObject({ status: 'completed', text: 'final answer' });
    expect(events.filter((event) => event.type === 'call_text_delta').length).toBeGreaterThan(
      4_096,
    );
  }, 20_000);

  it('completes a long protocol session emitting 300 000 small protocol records', async () => {
    const script = [
      "const line='TEXT:'+Buffer.from('d').toString('base64')+'\\n'",
      'const block=line.repeat(1_000)',
      'for(let i=0;i<300;i++)process.stdout.write(block)',
      "process.stdout.write('RESULT:'+Buffer.from('final answer').toString('base64')+'\\n')",
    ].join(';');

    const result = await run(adapter(), invocation({ script, timeoutMs: 60_000 }));

    expect(result).toMatchObject({
      status: 'completed',
      text: 'final answer',
    });
    expect(result.error).toBeNull();
  }, 60_000);

  itUnix('completes with the whole answer when its result line is larger than 1 MB', async () => {
    const answer = 'a'.repeat(1_200_000);
    const resultLine = { type: 'result', subtype: 'success', is_error: false, result: answer };
    await withTempDir('splitbrief-long-result-line', async (dir) => {
      const streamPath = join(dir, 'stream.ndjson');
      writeFileSync(streamPath, `${JSON.stringify(resultLine)}\n`);
      const shimPath = join(dir, 'claude');
      writeFileSync(shimPath, `#!/bin/bash\ncat > /dev/null\ncat ${JSON.stringify(streamPath)}\n`, {
        mode: 0o755,
      });

      const result = await invokeProcessCli(claudeCodePlannerAdapter, {
        invocation: {
          executable: executableIdentity(shimPath),
          args: [],
          environment: { PATH: process.env.PATH ?? '' },
          cwd: dir,
          timeoutMs: 15_000,
          signal: undefined,
        },
        prompt: 'fixture prompt',
        callContext: { ...callContext, role: 'planner' },
      });

      expect(result).toMatchObject({ status: 'completed', error: null });
      expect(result.warnings.filter((warning) => warning.surface !== 'debug')).toEqual([]);
      expect(result.text.length).toBe(answer.length);
      expect(result.text === answer).toBe(true);
    });
  });

  it('completes with the whole answer when the answer is larger than 1 MB', async () => {
    const lineCount = 2_048;
    const script = [
      "const line='a'.repeat(1_023)",
      `for(let i=0;i<${lineCount};i++)process.stdout.write(line+'\\n')`,
    ].join(';');
    const answer = Array.from({ length: lineCount }, () => 'a'.repeat(1_023)).join('\n');

    const result = await run(adapter({ output: 'text' }), invocation({ script }));

    expect(result).toMatchObject({ status: 'completed', error: null });
    expect(result.text.length).toBe(answer.length);
    expect(result.text === answer).toBe(true);
  });

  itUnix(
    'keeps a call running past the raw output bound and parses its final answer',
    async () => {
      const events: RunnerCallEvent[] = [];
      const noiseFrames = Math.ceil(RUNNER_CALL_RETAINED_OUTPUT_MAX_BYTES / 1_000_000) + 2;
      const script = [
        "const frame='NOISE:'+'x'.repeat(999_993)+'\\n'",
        `for(let i=0;i<${noiseFrames};i++)process.stdout.write(frame)`,
        "process.stdout.write('RESULT:'+Buffer.from('final answer').toString('base64')+'\\n')",
      ].join(';');

      const result = await run(adapter(), invocation({ script, timeoutMs: 60_000 }), '', (event) =>
        events.push(event),
      );

      expect(result).toMatchObject({ status: 'completed', text: 'final answer', error: null });
      expect(events.some((event) => event.type === 'call_error')).toBe(false);
    },
    60_000,
  );

  it('distinguishes timeout, user abort, and callback failure', async () => {
    const timeout = await run(
      adapter(),
      invocation({ script: 'setInterval(()=>{},1000)', timeoutMs: 30 }),
    );
    const controller = new AbortController();
    const abortedPromise = run(
      adapter(),
      invocation({ script: 'setInterval(()=>{},1000)', signal: controller.signal }),
    );
    controller.abort();
    const aborted = await abortedPromise;
    const callback = await run(
      adapter(),
      invocation({ script: "process.stdout.write('RESULT\\n')" }),
      '',
      (event) => {
        if (event.type === 'call_completed') throw new Error('consumer failed');
      },
    );

    expect(timeout).toMatchObject({ status: 'timeout', error: { code: 'timeout' } });
    expect(aborted).toMatchObject({ status: 'aborted', error: { code: 'runner_interrupted' } });
    expect(callback).toMatchObject({ status: 'failed', error: { code: 'callback-failure' } });
  });

  it('never emits a selected credential from success, failure, abort, or timeout output', async () => {
    const credential = 'opaque-cli-credential-canary-7d93c612';
    const environment = { OPENAI_API_KEY: credential };
    const outcomes: Array<{ result: Awaited<ReturnType<typeof run>>; events: RunnerCallEvent[] }> =
      [];

    const successEvents: RunnerCallEvent[] = [];
    outcomes.push({
      result: await run(
        adapter(),
        invocation({
          environment,
          script:
            "const v=process.env.OPENAI_API_KEY;process.stdout.write('TEXT:'+Buffer.from(v).toString('base64')+'\\nRESULT\\n')",
        }),
        '',
        (event) => successEvents.push(event),
      ),
      events: successEvents,
    });

    const failureEvents: RunnerCallEvent[] = [];
    outcomes.push({
      result: await run(
        adapter(),
        invocation({
          environment,
          script: "process.stderr.write('fatal debug '+process.env.OPENAI_API_KEY);process.exit(2)",
        }),
        '',
        (event) => failureEvents.push(event),
      ),
      events: failureEvents,
    });

    const abortController = new AbortController();
    const abortEvents: RunnerCallEvent[] = [];
    outcomes.push({
      result: await run(
        adapter(),
        invocation({
          environment,
          signal: abortController.signal,
          script:
            "process.stderr.write('debug '+process.env.OPENAI_API_KEY);setInterval(()=>{},1000)",
        }),
        '',
        (event) => {
          abortEvents.push(event);
          if (event.type === 'call_stderr_delta') abortController.abort();
        },
      ),
      events: abortEvents,
    });

    const timeoutEvents: RunnerCallEvent[] = [];
    const timeoutStderr = Promise.withResolvers<void>();
    const timeoutMs = 30;
    holdTestDeadlines();
    const timingOut = run(
      adapter(),
      invocation({
        environment,
        timeoutMs,
        script:
          "process.stderr.write('debug '+process.env.OPENAI_API_KEY);setInterval(()=>{},1000)",
      }),
      '',
      (event) => {
        timeoutEvents.push(event);
        if (event.type === 'call_stderr_delta') timeoutStderr.resolve();
      },
    );
    await waitForOutput(timeoutStderr.promise, timingOut);
    await vi.advanceTimersByTimeAsync(timeoutMs);
    outcomes.push({
      result: await timingOut,
      events: timeoutEvents,
    });

    expect(outcomes.map(({ result }) => result.status)).toEqual([
      'completed',
      'failed',
      'aborted',
      'timeout',
    ]);
    const persisted = JSON.stringify(outcomes);
    expect(persisted).not.toContain(credential);
    expect(persisted).toContain('***REDACTED***');
  });

  it('never emits the value of a name that an auth channel of the adapter declares', async () => {
    const credential = 'declared-channel-canary-5f21';
    const codex = CLI_TOOL_CATALOG.codex;
    const declaredChannelAdapter: CliImplementerAdapter = {
      ...adapter(),
      descriptor: {
        ...codex,
        auth: { ...codex.auth, channels: [{ ...codex.auth.channels[0], env: ['TOOL_LOGIN'] }] },
      },
    };
    const events: RunnerCallEvent[] = [];

    const result = await run(
      declaredChannelAdapter,
      invocation({
        environment: { TOOL_LOGIN: credential },
        script: "process.stderr.write('fatal debug '+process.env.TOOL_LOGIN);process.exit(2)",
      }),
      '',
      (event) => events.push(event),
    );

    expect(result.status).toBe('failed');
    const persisted = JSON.stringify({ result, events });
    expect(persisted).not.toContain(credential);
    expect(persisted).toContain('***REDACTED***');
  });

  it('redacts credentials read from a bridged CLI state file before callbacks and persistence', async () => {
    await withTempDir('splitbrief-state-redaction-host', async (hostHome) => {
      await withTempDir('splitbrief-state-redaction-project', async (projectDir) => {
        const credential = 'bridged-state-process-canary-2c71';
        mkdirSync(join(hostHome, '.codex'), { recursive: true });
        writeFileSync(
          join(hostHome, '.codex', 'auth.json'),
          JSON.stringify({ token: credential, account: 'selected-account' }),
        );
        const previousHome = process.env.HOME;
        process.env.HOME = hostHome;
        try {
          const sandboxEnv = await createRunnerSandboxEnv(
            projectDir,
            { kind: 'cli', tool: 'codex' },
            'implementer',
          );
          const events: RunnerCallEvent[] = [];
          const result = await run(
            adapter(),
            invocation({
              environment: toCliEnvironment(sandboxEnv),
              script:
                "const fs=require('node:fs');const path=require('node:path');const token=JSON.parse(fs.readFileSync(path.join(process.env.HOME,'.codex','auth.json'),'utf8')).token;process.stdout.write('TEXT:'+Buffer.from(token).toString('base64')+'\\nRESULT\\n');process.stderr.write('state='+token)",
            }),
            '',
            (event) => events.push(event),
          );

          const persisted = JSON.stringify({ result, events });
          expect(result.status).toBe('completed');
          expect(persisted).not.toContain(credential);
          expect(persisted).toContain('***REDACTED***');
        } finally {
          if (previousHome === undefined) delete process.env.HOME;
          else process.env.HOME = previousHome;
        }
      });
    });
  });

  it('rejects output after a terminal result and bounds stderr diagnostics', async () => {
    const ordered = await run(
      adapter(),
      invocation({ script: "process.stdout.write('RESULT\\nTEXT:bGF0ZQ==\\n')" }),
    );
    const diagnosticEvents: RunnerCallEvent[] = [];
    const diagnostics = await run(
      adapter(),
      invocation({ script: `process.stderr.write('fatal '.repeat(20_000));process.exit(2)` }),
      '',
      (event) => diagnosticEvents.push(event),
    );
    const stderrBytes = diagnosticEvents
      .filter((event) => event.type === 'call_stderr_delta')
      .reduce((bytes, event) => bytes + Buffer.byteLength(event.text, 'utf8'), 0);

    expect(ordered).toMatchObject({ status: 'failed', error: { code: 'protocol-failure' } });
    expect(stderrBytes).toBeLessThanOrEqual(RUNNER_CALL_STDERR_MAX_BYTES);
    expect(diagnostics.warnings.some((warning) => warning.code === 'stderr_diagnostic')).toBe(true);
  });

  it('fails a Codex call that writes a message after its completed turn', async () => {
    const stream = [
      '{"type":"thread.started","thread_id":"019fd8af-fdab-7f11-a014-29c1de9fe822"}',
      '{"type":"turn.started"}',
      '{"type":"item.completed","item":{"id":"item_0","type":"agent_message","text":"done"}}',
      '{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":5}}',
      '{"type":"item.completed","item":{"id":"item_1","type":"agent_message","text":"late"}}',
    ].join('\n');
    const encoded = Buffer.from(stream, 'utf8').toString('base64');

    const result = await run(
      codexImplementerAdapter,
      invocation({
        script: `process.stdout.write(Buffer.from('${encoded}','base64').toString('utf8')+'\\n');`,
      }),
      'fixture prompt',
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'protocol-failure', message: 'CLI emitted output after its terminal result' },
    });
  });

  // G-23 synthetic strictness: the structured-terminal guard keeps a warning the CLI emitted
  // before its result and rejects one that trails the result, so a later warning is neither
  // recorded nor shown. The observed custom-stream sequence is still unproven live; the
  // text-exit path is covered in spawn-collect.test.ts.
  itUnix('rejects a warning frame after the terminal result and keeps one before it', async () => {
    const warningFrame = JSON.stringify({
      type: 'system',
      subtype: 'model_fallback',
      original_model: 'claude-opus-5-5',
      fallback_model: 'claude-sonnet-5',
      trigger: 'overloaded',
    });
    const resultFrame = JSON.stringify({ type: 'result', result: 'done' });
    const script = (lines: readonly string[]) =>
      lines.map((line) => `process.stdout.write(${JSON.stringify(line)}+'\\n');`).join('');

    const retainedEvents: RunnerCallEvent[] = [];
    const retained = await run(
      claudeCodeImplementerAdapter,
      invocation({ script: script([warningFrame, resultFrame]) }),
      '',
      (event) => retainedEvents.push(event),
    );
    const trailingEvents: RunnerCallEvent[] = [];
    const trailing = await run(
      claudeCodeImplementerAdapter,
      invocation({ script: script([resultFrame, warningFrame]) }),
      '',
      (event) => trailingEvents.push(event),
    );

    expect(retained).toMatchObject({ status: 'completed' });
    expect(retainedEvents).toContainEqual(
      expect.objectContaining({
        type: 'call_warning',
        warning: expect.objectContaining({
          code: 'claude_fallback',
          originalModel: 'claude-opus-5-5',
          fallbackModel: 'claude-sonnet-5',
        }),
      }),
    );
    expect(trailing).toMatchObject({ status: 'failed', error: { code: 'protocol-failure' } });
    expect(
      trailingEvents.some(
        (event) => event.type === 'call_warning' && event.warning.code === 'claude_fallback',
      ),
    ).toBe(false);
  });

  it('rejects executable identity drift immediately before spawn without exposing its path', async () => {
    await withTempDir('splitbrief-cli-identity', async (dir) => {
      const executablePath = join(dir, 'fixture');
      const markerPath = `${executablePath}.ran`;
      writeFileSync(executablePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      chmodSync(executablePath, 0o755);
      const trustedIdentity = executableIdentity(executablePath);
      writeFileSync(executablePath, '#!/bin/sh\ntouch "$0.ran"\nexit 0\n', { mode: 0o755 });
      chmodSync(executablePath, 0o755);

      const result = await run(adapter(), invocation({ executable: trustedIdentity, script: '' }));

      expect(result).toMatchObject({
        status: 'failed',
        error: {
          code: 'cli-executable-identity-drift',
          message:
            'OpenAI Codex CLI changed after SPLITBRIEF checked it, for example in an update. Try again checks it again.',
        },
      });
      expect(result.error?.message).not.toContain(trustedIdentity.path);
      expect(existsSync(markerPath)).toBe(false);
    });
  });

  itUnix('blocks a metadata-preserving replacement at invocation without spawning it', async () => {
    await withTempDir('splitbrief-cli-digest-identity', async (dir) => {
      const executablePath = join(dir, 'fixture');
      const markerPath = `${executablePath}.ran`;
      const original = '#!/bin/sh\n:     "$0.ran"\nexit 0\n';
      const replacement = '#!/bin/sh\ntouch "$0.ran"\nexit 0\n';
      expect(Buffer.byteLength(original)).toBe(Buffer.byteLength(replacement));
      writeFileSync(executablePath, original, { mode: 0o755 });
      chmodSync(executablePath, 0o755);
      const fixedTime = new Date(1_700_000_000_000);
      utimesSync(executablePath, fixedTime, fixedTime);
      const trustedIdentity = await resolveCliExecutable({
        command: executablePath,
        projectDir: process.cwd(),
      });
      const before = statSync(executablePath);

      writeFileSync(executablePath, replacement, { mode: 0o755 });
      chmodSync(executablePath, 0o755);
      utimesSync(executablePath, fixedTime, fixedTime);
      const after = statSync(executablePath);

      expect(after.ino).toBe(before.ino);
      expect(after.size).toBe(before.size);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      expect(await revalidateCliExecutableIdentity(trustedIdentity)).toBe('drift');

      const result = await run(adapter(), invocation({ executable: trustedIdentity, script: '' }));

      expect(result).toMatchObject({
        status: 'failed',
        error: { code: 'cli-executable-identity-drift' },
      });
      expect(result.error?.message).not.toContain(executablePath);
      expect(existsSync(markerPath)).toBe(false);
    });
  });

  itUnix.each([
    ['empty', ''],
    ['large', `${'x'.repeat(1024 * 1024)}release-prompt-tail`],
  ])(
    'runs the admitted release after the PATH symlink moves with a %s prompt',
    async (_label, prompt) => {
      await withTempDir('splitbrief-cli-versioned', async (dir) => {
        const cli = versionedCli({ root: dir, command: 'vendor-cli' });
        const release = (name: string) =>
          promptCliScript({
            body: `printf '%s\\n' ran >> ${JSON.stringify(join(dir, `${name}.ran`))}\necho RESULT`,
          });
        cli.write('a', release('a'));
        cli.write('b', release('b'));
        cli.pointTo('a');
        const admitted = await resolveCliExecutable({
          command: join(cli.binDir, 'vendor-cli'),
          projectDir: process.cwd(),
        });

        cli.pointTo('b');
        const result = await run(
          adapter(),
          invocation({ executable: admitted, script: '', environment: { PATH: '/usr/bin:/bin' } }),
          prompt,
        );

        expect(result.status, result.error?.message).toBe('completed');
        expect(readFileSync(join(dir, 'a.ran'), 'utf8')).toBe('ran\n');
        expect(existsSync(join(dir, 'b.ran'))).toBe(false);
      });
    },
  );

  it('names the tool, not the resolved executable path, when a silent runner is killed', async () => {
    const result = await invokeProcessCli(adapter(), {
      invocation: invocation({ script: 'setTimeout(() => {}, 5_000);' }),
      prompt: '',
      callContext,
      idle: { warnMs: 10, killMs: 40 },
    });

    expect(result).toMatchObject({ status: 'failed', error: { code: 'no-progress-cut' } });
    expect(result.error?.message).toContain(CLI_TOOL_CATALOG.codex.id);
    expect(result.error?.message).not.toContain(realpathSync(process.execPath));
  });

  describe('opt-in seat limits on a review call', () => {
    const reviewContext = { ...callContext, role: 'review' } satisfies RunnerCallContext;
    const unbounded = (script: string): CliInvocation => ({
      ...invocation({ script }),
      timeoutMs: undefined,
    });

    itUnix(
      'completes a call with no timeout and no idle kill after it falls silent past the warning',
      async () => {
        holdTestDeadlines();
        await withTempDir('splitbrief-review-idle', async (dir) => {
          const ready = join(dir, 'ready');
          const gate = outputGate(dir);
          const events: RunnerCallEvent[] = [];
          const warnMs = 50;
          const call = invokeCliAdapter({
            adapter: adapter(),
            invocation: unbounded(`
require('node:fs').writeFileSync(${JSON.stringify(ready)}, '');
require('node:child_process').execFileSync('/bin/sh', ['-c', ${JSON.stringify(gate.wait)}]);
process.stdout.write('RESULT\\n');
`),
            prompt: '',
            callContext: reviewContext,
            onCallEvent: (event) => events.push(event),
            idle: { warnMs },
          });

          expect(await waitForFile(ready, call)).toBe(true);
          await vi.advanceTimersByTimeAsync(warnMs);
          gate.release();

          expect(await call).toMatchObject({ status: 'completed' });
          const watchdog = events
            .map((event) => event.type)
            .filter((type) => type === 'call_stalled' || type === 'call_stall_cleared');
          expect(watchdog).toEqual(['call_stalled', 'call_stall_cleared']);
        });
      },
    );

    it('ends a silent call at an explicit timeout', async () => {
      const result = await invokeCliAdapter({
        adapter: adapter(),
        invocation: { ...unbounded('setInterval(()=>{},1000)'), timeoutMs: 100 },
        prompt: '',
        callContext: reviewContext,
        idle: { warnMs: 50 },
      });

      expect(result).toMatchObject({ status: 'timeout', error: { code: 'timeout' } });
    });

    it('ends a silent call at an explicit idle kill', async () => {
      const result = await invokeCliAdapter({
        adapter: adapter(),
        invocation: unbounded('setInterval(()=>{},1000)'),
        prompt: '',
        callContext: reviewContext,
        idle: { warnMs: 50, killMs: 150 },
      });

      expect(result).toMatchObject({ status: 'failed', error: { code: 'no-progress-cut' } });
    });
  });

  it.skipIf(process.platform === 'win32')('awaits process-group reaping after abort', async () => {
    const controller = new AbortController();
    let descendantPid = 0;
    const script = [
      "const {spawn}=require('node:child_process')",
      "const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'})",
      "process.stdout.write('TEXT:'+Buffer.from(String(child.pid)).toString('base64')+'\\n')",
      'setInterval(()=>{},1000)',
    ].join(';');
    const result = await run(
      adapter(),
      invocation({ script, signal: controller.signal }),
      '',
      (event) => {
        if (event.type !== 'call_text_delta') return;
        descendantPid = Number.parseInt(event.text, 10);
        controller.abort();
      },
    );

    expect(result.status).toBe('aborted');
    expect(descendantPid).toBeGreaterThan(1);
    expect(() => process.kill(descendantPid, 0)).toThrow();
  });

  it.skipIf(process.platform === 'win32')(
    'aborts a real CLI process and reaps its descendant before returning',
    async () => {
      await withTempDir('splitbrief-cli-abort', async (directory) => {
        const startedPath = join(directory, 'descendant-started.txt');
        const markerPath = join(directory, 'descendant-alive.txt');
        const childScript = `require('node:fs').writeFileSync(${JSON.stringify(startedPath)}, 'started'); setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'alive'), 1000);`;
        const parentScript = `const { spawn } = require('node:child_process'); spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}], { stdio: 'ignore' }); setInterval(() => {}, 1000);`;
        const controller = new AbortController();
        const pending = run(
          adapter(),
          invocation({ script: parentScript, signal: controller.signal }),
          'Zażółć gęślą jaźń — 日本語 🧪',
        );
        for (let attempt = 0; attempt < 250 && !existsSync(startedPath); attempt += 1) {
          await new Promise((resolveWait) => setTimeout(resolveWait, 20));
        }
        expect(existsSync(startedPath)).toBe(true);
        controller.abort();
        expect(await pending).toMatchObject({
          status: 'aborted',
          error: { code: 'runner_interrupted' },
        });
        await new Promise((resolveWait) => setTimeout(resolveWait, 1_100));
        expect(existsSync(markerPath)).toBe(false);
      });
    },
  );
});

describe('invokeProcessCli antigravity stream-json liveness', () => {
  freezeProbeDeadlines();

  const FIXTURE = join(
    import.meta.dirname,
    '../../../../../testing/fixtures/antigravity/stream-json.ndjson',
  );
  const idle = { warnMs: 2_000, killMs: 10_000 };

  function replay(
    dir: string,
    body: string,
    onEvent: (event: RunnerCallEvent) => void,
    onFrame?: () => void,
  ) {
    const shimPath = join(dir, 'agy');
    writeFileSync(shimPath, promptCliScript({ shell: '/bin/bash', body }), { mode: 0o755 });
    chmodSync(shimPath, 0o755);
    const selected =
      onFrame === undefined
        ? antigravityImplementerAdapter
        : observeCliLines(antigravityImplementerAdapter, onFrame);
    let pid: number | undefined;
    const spawned = Promise.withResolvers<void>();
    onTestFinished(() => {
      if (pid !== undefined) killOrphanRunner(pid);
    });
    const call = invokeProcessCli(selected, {
      invocation: {
        executable: executableIdentity(shimPath),
        args: [],
        environment: { PATH: process.env.PATH ?? '' },
        cwd: dir,
        timeoutMs: 15_000,
        signal: undefined,
      },
      prompt: 'fixture prompt',
      callContext,
      idle,
      onEvent,
      onSpawned: (child) => {
        pid = child.pid;
        spawned.resolve();
      },
    });
    return { call, spawned: spawned.promise };
  }

  itUnix(
    'streams tool steps as delta then done, and every frame resets the idle clock',
    async () => {
      await withTempDir('splitbrief-agy-stream', async (dir) => {
        const events: RunnerCallEvent[] = [];
        const gate = outputGate(dir);
        const frames = new EventEmitter();
        const script = `while IFS= read -r line; do ${gate.wait}; printf '%s\\n' "$line"; done < ${JSON.stringify(FIXTURE)}`;
        const { call, spawned } = replay(
          dir,
          script,
          (event) => events.push(event),
          () => frames.emit('frame'),
        );
        const frameCount = readFileSync(FIXTURE, 'utf8').trimEnd().split('\n').length;
        const gapMs = idle.warnMs / 2 + 1;
        await waitForOutput(spawned, call);
        // One gap stays below the warning deadline. A missed reset crosses it on the next gap.
        for (let index = 0; index < frameCount; index += 1) {
          await vi.advanceTimersByTimeAsync(gapMs);
          const next = once(frames, 'frame');
          gate.release();
          await waitForOutput(next, call);
        }
        const result = await call;

        expect(result).toMatchObject({
          status: 'completed',
          text: 'OK\n',
          nativeSessionId: '50328626-c5df-4301-9da7-dee7ce900271',
        });
        const deltaIds = events.flatMap((event) =>
          event.type === 'call_tool_use_delta' ? [event.toolUseId] : [],
        );
        const doneIds = events.flatMap((event) =>
          event.type === 'call_tool_use_done' ? [event.toolUse.id] : [],
        );
        expect(deltaIds).toEqual(['step-2', 'step-4', 'step-6']);
        expect(doneIds).toEqual(deltaIds);
        for (const id of deltaIds) {
          const started = events.findIndex(
            (event) => event.type === 'call_tool_use_delta' && event.toolUseId === id,
          );
          const done = events.findIndex(
            (event) => event.type === 'call_tool_use_done' && event.toolUse.id === id,
          );
          expect(started).toBeLessThan(done);
        }
        expect(events.filter((event) => event.type === 'call_stalled')).toHaveLength(0);
      });
    },
  );

  itUnix('reports one stall when a frame is followed by three seconds of silence', async () => {
    await withTempDir('splitbrief-agy-stall', async (dir) => {
      const events: RunnerCallEvent[] = [];
      const gate = outputGate(dir);
      const first = Promise.withResolvers<void>();
      const fixture = JSON.stringify(FIXTURE);
      const script = `head -n 1 ${fixture}\n${gate.wait}\ntail -n 1 ${fixture}`;
      const { call } = replay(dir, script, (event) => events.push(event), first.resolve);
      await waitForOutput(first.promise, call);
      await vi.advanceTimersByTimeAsync(3_000);
      expect(events.filter((event) => event.type === 'call_stalled')).toHaveLength(1);
      gate.release();
      const result = await call;

      expect(result.status).toBe('completed');
      expect(events.filter((event) => event.type === 'call_stalled')).toHaveLength(1);
      expect(events.filter((event) => event.type === 'call_stall_cleared')).toHaveLength(1);
    });
  });

  itUnix(
    'keeps a call whose tool-start frames outgrow the tool-delta budget completed',
    async () => {
      await withTempDir('splitbrief-agy-flood', async (dir) => {
        const events: RunnerCallEvent[] = [];
        const floodPath = join(dir, 'flood.cjs');
        // Seventeen 64 KiB start frames pass the 1 MiB tool-delta budget; the call itself is healthy.
        writeFileSync(
          floodPath,
          [
            "const parameters = { CodeContent: 'x'.repeat(64 * 1024) };",
            'for (let step = 0; step < 17; step += 1) {',
            "  const update = { conversation_id: 'c-1', step_index: step, state: 'ACTIVE', step_type: 'tool', tool_name: 'write_to_file', tool_info: { name: 'write_to_file', parameters } };",
            "  process.stdout.write(JSON.stringify({ event: 'step_update', step_update: update }) + '\\n');",
            '}',
            "process.stdout.write(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'OK\\n' } }) + '\\n');",
          ].join('\n'),
        );
        const { call } = replay(dir, `exec node ${JSON.stringify(floodPath)}`, (event) =>
          events.push(event),
        );
        const result = await call;

        expect(result.status).toBe('completed');
        expect(
          events.filter(
            (event) =>
              event.type === 'call_warning' &&
              event.warning.code === 'runner_call_tool_delta_limit',
          ),
        ).toHaveLength(1);
      });
    },
  );
});

describe('invokeProcessCli structured call after its terminal result', () => {
  freezeProbeDeadlines();

  // agy 1.5.1 can print its completed result and then never exit, and it ignores SIGTERM.
  // The deadline only bounds a call that never returns: a call that settles returns far inside it.
  const DEADLINE_MS = 15_000;
  const STILL_RUNNING = Symbol('still running');
  const GRACE_MS = 2_000;
  const SESSION_ID = 'agy-conversation-1';
  // Halt words in the answer show a diagnosis that reads the tool's own stdout.
  const HALT_WORDS_ANSWER =
    'The probe printed 401 Unauthorized: invalid api key while the network was down, so the plan retries the key check.';
  const NEUTRAL_ANSWER = 'The plan is ready.';
  // Keep the leader's pid so it cannot fork a new child as the test sends SIGTERM.
  const LINGER = 'exec sleep 600';

  function resultLine(fields: Readonly<Record<string, unknown>>): string {
    const result = {
      conversation_id: SESSION_ID,

      ...fields,
    };
    return `${JSON.stringify({ event: 'result', result })}\n`;
  }

  function answerLine(response: string): string {
    return resultLine({ status: 'SUCCESS', response, structured_output: { verdict: 'approved' } });
  }

  function invokeAgy(
    dir: string,
    body: string,
    opts: {
      files?: Readonly<Record<string, string>>;
      timeoutMs?: number;
      idle?: Readonly<{ warnMs: number; killMs: number }>;
    } = {},
  ) {
    for (const [name, content] of Object.entries(opts.files ?? {})) {
      writeFileSync(join(dir, name), content);
    }
    const shimPath = join(dir, 'agy');
    // The fake reads its whole prompt first, as agy does, so no exit races the prompt write.
    writeFileSync(shimPath, `#!/bin/bash\ncat > /dev/null\n${body}\n`, { mode: 0o755 });
    chmodSync(shimPath, 0o755);
    const events: RunnerCallEvent[] = [];
    const signals: string[] = [];
    const group = observeProcessGroup((signal) => signals.push(signal));
    const terminal = Promise.withResolvers<void>();
    const firstText = Promise.withResolvers<void>();
    const exit = Promise.withResolvers<number | null>();
    // The adapter returns the held result without emitting a runner event for it.
    const selected = observeCliLines(antigravityPlannerAdapter, (parsed) => {
      if (parsed.some((event) => event.type === 'result')) terminal.resolve();
    });
    const call = invokeProcessCli(selected, {
      invocation: {
        executable: executableIdentity(shimPath),
        args: [],
        environment: { PATH: process.env.PATH ?? '' },
        cwd: dir,
        timeoutMs: opts.timeoutMs,
        signal: undefined,
      },
      prompt: 'fixture prompt',
      callContext: { ...callContext, role: 'planner' },
      idle: opts.idle,
      onEvent: (event) => {
        events.push(event);
        if (event.type === 'call_text_delta') firstText.resolve();
      },
      onSpawned: (child) => {
        group.onSpawned(child);
        child.once('exit', exit.resolve);
      },
    });
    return {
      call,
      events,
      signals,
      groupAlive: group.groupAlive,
      terminal: terminal.promise,
      firstText: firstText.promise,
      exit: exit.promise,
    };
  }

  async function settleWithin<T>(call: Promise<T>): Promise<T> {
    const deadline = new AbortController();
    const outcome = await Promise.race([
      call,
      delay(DEADLINE_MS, STILL_RUNNING, { signal: deadline.signal }),
    ]).finally(() => deadline.abort());
    if (outcome === STILL_RUNNING) {
      throw new Error(`the call was still running after ${DEADLINE_MS} ms`);
    }
    return outcome;
  }

  function expectAnswer(
    result: RunnerCallResult,
    events: readonly RunnerCallEvent[],
    response: string,
  ) {
    expect(result).toMatchObject({
      status: 'completed',
      error: null,
      text: response,
      nativeSessionId: SESSION_ID,

      structured: { verdict: 'approved' },
    });
    expect(result.warnings.filter((warning) => warning.surface !== 'debug')).toEqual([]);
    const types = events.map((event) => event.type);
    expect(types).toContain('call_completed');
    expect(types).not.toContain('call_error');
  }

  itUnix('completes a held answer whose tool never exits, and stops the tool group', async () => {
    await withTempDir('splitbrief-agy-linger', async (dir) => {
      const fake = invokeAgy(dir, `cat result.ndjson\n${LINGER}`, {
        files: { 'result.ndjson': answerLine(HALT_WORDS_ANSWER) },
      });
      await waitForOutput(fake.terminal, fake.call);
      await vi.advanceTimersByTimeAsync(GRACE_MS);
      const result = await settleWithin(fake.call);

      expectAnswer(result, fake.events, HALT_WORDS_ANSWER);
      expect(runnerCallOutcome(result).state).toBe('success');
      expect(fake.signals).toEqual(['SIGTERM']);
      expect(fake.groupAlive()).toBe(false);
    });
  });

  itUnix(
    'completes a held answer whose tool ignores SIGTERM, and kills the tool group',
    async () => {
      await withTempDir('splitbrief-agy-linger-term', async (dir) => {
        const fake = invokeAgy(dir, `trap '' TERM\ncat result.ndjson\n${LINGER}`, {
          files: { 'result.ndjson': answerLine(HALT_WORDS_ANSWER) },
        });
        await waitForOutput(fake.terminal, fake.call);
        await vi.advanceTimersByTimeAsync(GRACE_MS);
        expect(fake.signals).toEqual(['SIGTERM']);
        await vi.advanceTimersByTimeAsync(SIGKILL_DELAY_MS);
        const result = await settleWithin(fake.call);

        expectAnswer(result, fake.events, HALT_WORDS_ANSWER);
        expect(fake.signals).toEqual(['SIGTERM', 'SIGKILL']);
        expect(fake.groupAlive()).toBe(false);
      });
    },
  );

  itUnix('fails closed when the tool exits 1 right after its completed answer', async () => {
    await withTempDir('splitbrief-agy-exit-1', async (dir) => {
      const fake = invokeAgy(dir, 'cat result.ndjson\nexit 1', {
        files: { 'result.ndjson': answerLine(NEUTRAL_ANSWER) },
      });
      const result = await settleWithin(fake.call);

      expect(result).toMatchObject({
        status: 'failed',
        error: { code: 'non-zero-exit', message: 'CLI exited with code 1' },
      });
    });
  });

  itUnix('fails when the tool dies by a signal right after its completed answer', async () => {
    await withTempDir('splitbrief-agy-crash', async (dir) => {
      const fake = invokeAgy(dir, 'cat result.ndjson\nkill -9 $$', {
        files: { 'result.ndjson': answerLine(NEUTRAL_ANSWER) },
      });
      const result = await settleWithin(fake.call);

      expect(result).toMatchObject({
        status: 'failed',
        error: { code: 'signal-exit', message: 'CLI exited from signal SIGKILL' },
      });
    });
  });

  itUnix('waits for the rest of a terminal line the tool printed in two parts', async () => {
    await withTempDir('splitbrief-agy-split', async (dir) => {
      const line = answerLine(NEUTRAL_ANSWER);
      const cut = line.indexOf('ready.');
      const step = {
        event: 'step_update',
        step_update: {
          conversation_id: SESSION_ID,
          step_index: 0,
          state: 'ACTIVE',
          step_type: 'agent_response',
          text_delta: 'The plan',
        },
      };
      const gate = outputGate(dir);
      const fake = invokeAgy(dir, ['cat head.part', gate.wait, 'cat tail.part'].join('\n'), {
        files: {
          'head.part': `${JSON.stringify(step)}\n${line.slice(0, cut)}`,
          'tail.part': line.slice(cut),
        },
      });
      await waitForOutput(fake.firstText, fake.call);
      gate.release();
      const result = await settleWithin(fake.call);

      expectAnswer(result, fake.events, NEUTRAL_ANSWER);
    });
  });

  itUnix('completes when the tool exits 0 right after its answer', async () => {
    await withTempDir('splitbrief-agy-exit-0', async (dir) => {
      const fake = invokeAgy(dir, 'cat result.ndjson', {
        files: { 'result.ndjson': answerLine(NEUTRAL_ANSWER) },
      });
      const result = await settleWithin(fake.call);

      expectAnswer(result, fake.events, NEUTRAL_ANSWER);
      expect(await fake.exit).toBe(0);
    });
  });

  // The timeout stops the group before the terminal grace expires.
  itUnix('keeps a held answer when the configured timeout fires after it', async () => {
    await withTempDir('splitbrief-agy-late-timeout', async (dir) => {
      const timeoutMs = 1_900;
      const fake = invokeAgy(dir, `trap '' TERM\ncat result.ndjson\n${LINGER}`, {
        files: { 'result.ndjson': answerLine(NEUTRAL_ANSWER) },
        timeoutMs,
      });
      await waitForOutput(fake.terminal, fake.call);
      await vi.advanceTimersByTimeAsync(timeoutMs);
      expect(fake.signals).toEqual(['SIGTERM']);
      await vi.advanceTimersByTimeAsync(SIGKILL_DELAY_MS);
      const result = await settleWithin(fake.call);

      expectAnswer(result, fake.events, NEUTRAL_ANSWER);
      expect(fake.groupAlive()).toBe(false);
    });
  });

  // The timeout fires between SIGTERM and SIGKILL.
  itUnix(
    'keeps a held answer when the configured timeout fires while the tool ignores its stop',
    async () => {
      await withTempDir('splitbrief-agy-stop-timeout', async (dir) => {
        const timeoutMs = 3_000;
        const fake = invokeAgy(dir, `trap '' TERM\ncat result.ndjson\n${LINGER}`, {
          files: { 'result.ndjson': answerLine(NEUTRAL_ANSWER) },
          timeoutMs,
        });
        await waitForOutput(fake.terminal, fake.call);
        await vi.advanceTimersByTimeAsync(GRACE_MS);
        expect(fake.signals).toEqual(['SIGTERM']);
        const beforeTimeout = vi.getTimerCount();
        const untilTimeout = timeoutMs - GRACE_MS;
        await vi.advanceTimersByTimeAsync(untilTimeout);
        expect(vi.getTimerCount()).toBe(beforeTimeout - 1);
        expect(fake.signals).toEqual(['SIGTERM']);
        await vi.advanceTimersByTimeAsync(SIGKILL_DELAY_MS - untilTimeout);
        const result = await settleWithin(fake.call);

        expectAnswer(result, fake.events, NEUTRAL_ANSWER);
        expect(runnerCallOutcome(result).state).toBe('success');
        expect(fake.signals).toEqual(['SIGTERM', 'SIGKILL']);
        expect(fake.groupAlive()).toBe(false);
      });
    },
  );

  // The idle clock restarts on the answer, so the cut fires 1.5 s after it.
  itUnix('keeps a held answer when the idle cut fires after it', async () => {
    await withTempDir('splitbrief-agy-late-idle', async (dir) => {
      const idle = { warnMs: 1_000, killMs: 1_500 };
      const fake = invokeAgy(dir, `cat result.ndjson\n${LINGER}`, {
        files: { 'result.ndjson': answerLine(NEUTRAL_ANSWER) },
        idle,
      });
      await waitForOutput(fake.terminal, fake.call);
      await vi.advanceTimersByTimeAsync(idle.killMs);
      const result = await settleWithin(fake.call);

      expectAnswer(result, fake.events, NEUTRAL_ANSWER);
      expect(fake.events.map((event) => event.type)).toContain('call_stalled');
      expect(fake.signals).toEqual(['SIGTERM']);
      expect(fake.groupAlive()).toBe(false);
    });
  });

  itUnix('keeps the diagnosis of a failed result whose tool never exits', async () => {
    await withTempDir('splitbrief-agy-linger-failed', async (dir) => {
      const fake = invokeAgy(dir, `cat result.ndjson\n${LINGER}`, {
        files: {
          'result.ndjson': resultLine({
            status: 'ERROR',
            error: { message: 'The model ended the turn early.' },
            response: HALT_WORDS_ANSWER,
          }),
        },
      });
      await waitForOutput(fake.terminal, fake.call);
      await vi.advanceTimersByTimeAsync(GRACE_MS);
      const result = await settleWithin(fake.call);

      expect(result).toMatchObject({
        status: 'failed',
        error: {
          code: 'antigravity-result-failed',
          message: 'The model ended the turn early.',
        },
        nativeSessionId: SESSION_ID,
        partial: true,
      });
      expect(fake.events.map((event) => event.type)).not.toContain('call_completed');
      expect(fake.groupAlive()).toBe(false);
    });
  });
});

describe('invokeProcessCli tool-use guard', () => {
  // The step agy streamed at 2026-09-23 when it searched the whole home directory.
  const ESCAPING_STEP = JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: 'c-1',
      step_index: 6,
      state: 'ACTIVE',
      step_type: 'tool',
      tool_name: 'run_command',
      tool_info: {
        name: 'run_command',
        parameters: { CommandLine: 'find /Users/alice -name "process-invoke.ts" 2>/dev/null' },
      },
    },
  });

  itUnix('stops the call at the guarded tool use and reaps the process group', async () => {
    await withTempDir('splitbrief-tool-guard', async (dir) => {
      const markerPath = join(dir, 'still-running.txt');
      const shimPath = join(dir, 'agy');
      // The shim holds the call open after the step, and a descendant would write the marker a
      // second later: the guard must end both, not wait for the tool to finish.
      writeFileSync(
        shimPath,
        [
          '#!/bin/bash',
          readCliPrompt(),
          `(sleep 1; echo alive > ${JSON.stringify(markerPath)}) &`,
          `printf '%s\\n' ${JSON.stringify(ESCAPING_STEP)}`,
          'sleep 30',
        ].join('\n'),
        { mode: 0o755 },
      );
      const seen: string[] = [];
      const started = Date.now();
      const result = await invokeProcessCli(antigravityImplementerAdapter, {
        invocation: {
          executable: executableIdentity(shimPath),
          args: [],
          environment: { PATH: process.env.PATH ?? '' },
          cwd: dir,
          timeoutMs: 20_000,
          signal: undefined,
        },
        prompt: 'fixture prompt',
        callContext,
        toolUseGuard: (toolUse) => {
          seen.push(toolUse.name);
          return { code: 'implementer-left-isolation', message: `stopped ${toolUse.name}` };
        },
      });

      expect(Date.now() - started).toBeLessThan(10_000);
      expect(seen).toEqual(['run_command']);
      expect(result).toMatchObject({
        status: 'failed',
        error: { code: 'implementer-left-isolation', message: 'stopped run_command' },
      });
      expect(result.toolUses).toEqual([]);
      expect(runnerCallOutcome(result).state).toBe('implementer-left-isolation');
      await new Promise((resolveWait) => setTimeout(resolveWait, 1_500));
      expect(existsSync(markerPath)).toBe(false);
    });
  });

  itUnix('lets a call whose tool uses pass the guard complete', async () => {
    const FIXTURE = join(
      import.meta.dirname,
      '../../../../../testing/fixtures/antigravity/stream-json.ndjson',
    );
    await withTempDir('splitbrief-tool-guard-pass', async (dir) => {
      const shimPath = join(dir, 'agy');
      writeFileSync(shimPath, promptCliScript({ body: `cat ${JSON.stringify(FIXTURE)}` }), {
        mode: 0o755,
      });
      const result = await invokeProcessCli(antigravityImplementerAdapter, {
        invocation: {
          executable: executableIdentity(shimPath),
          args: [],
          environment: { PATH: process.env.PATH ?? '' },
          cwd: dir,
          timeoutMs: 15_000,
          signal: undefined,
        },
        prompt: 'approve this fixture tool use\n'.repeat(65_536),
        callContext,
        toolUseGuard: () => null,
      });
      expect(result.status).toBe('completed');
    });
  });

  itUnix('inspects a tool use once when its start and its end carry the same input', async () => {
    const FIXTURE = join(
      import.meta.dirname,
      '../../../../../testing/fixtures/antigravity/stream-json.ndjson',
    );
    await withTempDir('splitbrief-tool-guard-once', async (dir) => {
      const shimPath = join(dir, 'agy');
      writeFileSync(shimPath, promptCliScript({ body: `cat ${JSON.stringify(FIXTURE)}` }), {
        mode: 0o755,
      });
      const seen: string[] = [];
      const result = await invokeProcessCli(antigravityImplementerAdapter, {
        invocation: {
          executable: executableIdentity(shimPath),
          args: [],
          environment: { PATH: process.env.PATH ?? '' },
          cwd: dir,
          timeoutMs: 15_000,
          signal: undefined,
        },
        prompt: 'fixture prompt',
        callContext,
        toolUseGuard: (toolUse) => {
          seen.push(toolUse.name);
          return null;
        },
      });
      expect(result.status).toBe('completed');
      expect(seen).toEqual(['run_command', 'run_command', 'view_file']);
    });
  });

  itUnix(
    "inspects Claude Code's finished tool use, whose input its start record lacks",
    async () => {
      // Claude Code opens a tool use with an empty input and states the input when the call ends.
      const stream = [
        {
          type: 'stream_event',
          session_id: 's-1',
          event: {
            type: 'content_block_start',
            index: 1,
            content_block: { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} },
          },
        },
        {
          type: 'assistant',
          session_id: 's-1',
          message: {
            content: [
              { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls ~' } },
            ],
          },
        },
        { type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: 's-1' },
      ];
      await withTempDir('splitbrief-tool-guard-claude', async (dir) => {
        const streamPath = join(dir, 'stream.ndjson');
        writeFileSync(streamPath, `${stream.map((line) => JSON.stringify(line)).join('\n')}\n`);
        const shimPath = join(dir, 'claude');
        writeFileSync(
          shimPath,
          `#!/bin/bash\ncat > /dev/null\ncat ${JSON.stringify(streamPath)}\n`,
          {
            mode: 0o755,
          },
        );
        const seen: unknown[] = [];
        const result = await invokeProcessCli(claudeCodeImplementerAdapter, {
          invocation: {
            executable: executableIdentity(shimPath),
            args: [],
            environment: { PATH: process.env.PATH ?? '' },
            cwd: dir,
            timeoutMs: 15_000,
            signal: undefined,
          },
          prompt: 'fixture prompt',
          callContext,
          toolUseGuard: (toolUse) => {
            seen.push(toolUse.input);
            return null;
          },
        });
        expect(result.status).toBe('completed');
        expect(seen).toEqual([{}, { command: 'ls ~' }]);
      });
    },
  );
});

describe('invokeProcessCli structured-terminal halts on stderr', () => {
  freezeProbeDeadlines();

  // Captured live from `agy -p` on 2026-09-21.
  const QUOTA_LINE =
    'error: Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h6m30s.';

  const promptTail = 'agy-terminal-prompt-tail';
  const largePrompt = `${'x'.repeat(1024 * 1024)}${promptTail}`;

  async function runAgy(
    dir: string,
    output: Readonly<{ stdout?: readonly string[]; stderr?: readonly string[]; exit: number }>,
    prompt = 'fixture prompt',
  ) {
    const shimPath = join(dir, 'agy');
    const body = [
      ...(output.stdout ?? []).map((line) => `printf '%s\\n' ${JSON.stringify(line)}`),
      ...(output.stderr ?? []).map((line) => `printf '%s\\n' ${JSON.stringify(line)} >&2`),
      `exit ${output.exit}`,
    ];
    writeFileSync(
      shimPath,
      promptCliScript({ body: body.join('\n'), capturePath: join(dir, 'stdin.txt') }),
      { mode: 0o755 },
    );
    return invokeProcessCli(antigravityImplementerAdapter, {
      invocation: {
        executable: executableIdentity(shimPath),
        args: [],
        environment: { PATH: process.env.PATH ?? '' },
        cwd: dir,
        timeoutMs: 15_000,
        signal: undefined,
      },
      prompt,
      callContext,
    });
  }

  itUnix('halts on the stderr quota line when agy exits 0 without a result frame', async () => {
    await withTempDir('splitbrief-agy-quota-no-result', async (dir) => {
      const result = await runAgy(dir, { stderr: [QUOTA_LINE], exit: 0 });
      expect(result).toMatchObject({
        status: 'failed',
        error: { code: 'usage-limit', message: QUOTA_LINE },
      });
      expect(runnerCallOutcome(result).state).toBe('usage-limit');
    });
  });

  itUnix(
    'ends incomplete when agy exits 0 without a result frame or stderr diagnosis',
    async () => {
      await withTempDir('splitbrief-agy-no-result', async (dir) => {
        const result = await runAgy(dir, { exit: 0 }, largePrompt);
        expect(result).toMatchObject({
          status: 'incomplete',
          error: { code: 'protocol-failure' },
        });
        expect(JSON.parse(readFileSync(join(dir, 'stdin.txt'), 'utf8'))).toEqual({
          event: 'user',
          message: { content: largePrompt },
        });
      });
    },
  );

  itUnix('ends incomplete when stdout restates a halt phrase without a result frame', async () => {
    await withTempDir('splitbrief-agy-stdout-halt-phrase', async (dir) => {
      const stepUpdate = JSON.stringify({
        event: 'step_update',
        step_update: {
          conversation_id: 'c-1',
          step_index: 1,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'I hit the usage limit.',
        },
      });
      const result = await runAgy(dir, { stdout: [stepUpdate], exit: 0 }, largePrompt);
      expect(result).toMatchObject({
        status: 'incomplete',
        error: { code: 'protocol-failure' },
      });
      expect(JSON.parse(readFileSync(join(dir, 'stdin.txt'), 'utf8'))).toEqual({
        event: 'user',
        message: { content: largePrompt },
      });
    });
  });

  itUnix.each([0, 3])(
    'replaces uninformative ERROR result frame with stderr quota line on exit %i',
    async (exit) => {
      await withTempDir(`splitbrief-agy-quota-error-result-${exit}`, async (dir) => {
        const errorResult = JSON.stringify({
          event: 'result',
          result: { status: 'ERROR' },
        });
        const result = await runAgy(dir, {
          stdout: [errorResult],
          stderr: [QUOTA_LINE],
          exit,
        });
        expect(result).toMatchObject({
          status: 'failed',
          error: { code: 'usage-limit', message: QUOTA_LINE },
        });
        expect(runnerCallOutcome(result).state).toBe('usage-limit');
      });
    },
  );

  itUnix(
    'keeps a failed terminal that names its own halt over a conflicting stderr line',
    async () => {
      await withTempDir('splitbrief-agy-terminal-names-halt', async (dir) => {
        const quotaResult = JSON.stringify({
          event: 'result',
          result: {
            status: 'ERROR',
            error: "You've hit your usage limit. Try again later.",
          },
        });
        const result = await runAgy(dir, {
          stdout: [quotaResult],
          stderr: ['Error: not logged in'],
          exit: 1,
        });
        expect(result.error?.message).toBe("You've hit your usage limit. Try again later.");
        expect(runnerCallOutcome(result).state).toBe('usage-limit');
      });
    },
  );
});

describe('invokeProcessCli reads the stderr of a failed call as its diagnosis', () => {
  const ACCOUNT_REFUSALS: readonly (readonly [string, string])[] = [
    ...CURSOR_MODEL_REFUSAL_FORMS.map(([form, text]) => [`Cursor refusal, ${form}`, text] as const),
    ['insufficient balance', 'Error: Insufficient balance'],
    ['payment required', 'Error: Payment required'],
    ['out of credits', 'Error: Out of credits'],
    ['billing hard limit', 'billing_hard_limit_reached: You have reached your billing hard limit.'],
  ];
  const ends: readonly (readonly [string, (stderr: string) => string])[] = [
    [
      'exit 1 without a terminal',
      (text) => `process.stderr.write(${JSON.stringify(`${text}\n`)});process.exit(1)`,
    ],
    [
      'exit 0 without a terminal',
      (text) => `process.stderr.write(${JSON.stringify(`${text}\n`)});process.exit(0)`,
    ],
    [
      'a signal',
      (text) =>
        `process.stderr.write(${JSON.stringify(`${text}\n`)},()=>process.kill(process.pid,'SIGTERM'));setInterval(()=>{},1000)`,
    ],
  ];
  const rows = ACCOUNT_REFUSALS.flatMap(([name, text]) =>
    ends.map(([end, script]) => [name, end, text, script] as const),
  );

  itUnix.each(rows)(
    'halts on %s after %s, in the whole diagnostic',
    async (_name, _end, text, script) => {
      const result = await run(adapter(), invocation({ script: script(text) }));

      expect(result).toMatchObject({
        status: 'failed',
        error: { code: 'usage-limit', message: text },
      });
      expect(runnerCallOutcome(result).state).toBe('usage-limit');
    },
  );

  it('halts as a sign-out when stderr asks the user to sign in', async () => {
    const text = 'Error: Your session ended. Please sign in again to continue.';
    const result = await run(
      adapter(),
      invocation({
        script: `process.stderr.write(${JSON.stringify(`${text}\n`)});process.exit(1)`,
      }),
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'unauthenticated', message: text },
    });
  });

  it('reads stderr when the failed terminal names no halt of its own', async () => {
    holdTestDeadlines();
    const result = await run(
      adapter(),
      invocation({
        script: `process.stdout.write('ERROR\\n');process.stderr.write(${JSON.stringify(`${CURSOR_MODEL_REFUSAL}\n`)});process.exit(1)`,
      }),
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'usage-limit', message: CURSOR_MODEL_REFUSAL },
    });
  });

  it.each(ACCOUNT_REFUSALS)('does not halt on %s in the last stdout line', async (_name, text) => {
    const result = await run(
      adapter(),
      invocation({
        script: `process.stdout.write(${JSON.stringify(`NOISE:${text.replaceAll('\n', ' ')}\n`)});process.exit(1)`,
      }),
    );

    expect(result).toMatchObject({ status: 'failed', error: { code: 'non-zero-exit' } });
  });

  it('quotes every stderr line when the refusal is not the first one', async () => {
    const stderr = `warning: --print is deprecated\n${CURSOR_MODEL_REFUSAL_FORMS[1][1]}`;
    const result = await run(
      adapter(),
      invocation({
        script: `process.stderr.write(${JSON.stringify(`${stderr}\n`)});process.exit(1)`,
      }),
    );

    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'usage-limit', message: stderr },
    });
    expect(result.error?.message).toContain('Buy credits or switch to a Grok model to continue.');
  });

  it('bounds a very long diagnostic to the recorded message limit', async () => {
    const stderr = `${CURSOR_MODEL_REFUSAL}\n${'trace: frame\n'.repeat(2_000)}`;
    const result = await run(
      adapter(),
      invocation({ script: `process.stderr.write(${JSON.stringify(stderr)});process.exit(1)` }),
    );

    expect(result.error?.code).toBe('usage-limit');
    expect(result.error?.message.length).toBeLessThanOrEqual(RUNNER_CALL_MESSAGE_MAX_LENGTH);
    expect(result.error?.message.startsWith(CURSOR_MODEL_REFUSAL)).toBe(true);
  });
});

describe('invokeProcessCli on the refusals a stdin prompt meets', () => {
  const FIXTURES = join(import.meta.dirname, '../../../../../testing/fixtures');

  /** A tool shim that reads (or ignores) its stdin, replays captured bytes, and exits. */
  async function runShim(
    dir: string,
    selected: CliImplementerAdapter,
    output: Readonly<{
      stdin: 'read' | 'ignore';
      stdout?: string;
      stderr?: string;
      stderrText?: string;
      exit: number;
      prompt?: string;
    }>,
  ) {
    const shimPath = join(dir, 'tool');
    const body = [
      '#!/bin/bash',
      ...(output.stdin === 'read' ? ['cat >/dev/null'] : []),
      ...(output.stdout === undefined
        ? []
        : [`cat ${JSON.stringify(join(FIXTURES, output.stdout))}`]),
      ...(output.stderr === undefined
        ? []
        : [`cat ${JSON.stringify(join(FIXTURES, output.stderr))} >&2`]),
      ...(output.stderrText === undefined
        ? []
        : [`printf '%s\\n' ${JSON.stringify(output.stderrText)} >&2`]),
      `exit ${output.exit}`,
    ];
    writeFileSync(shimPath, `${body.join('\n')}\n`, { mode: 0o755 });
    // The real parser and terminal read the bytes; the arguments are not under test here.
    const shimAdapter: CliImplementerAdapter = {
      ...selected,
      validateArgs: () => ({ valid: true }),
    };
    return invokeProcessCli(shimAdapter, {
      invocation: {
        executable: executableIdentity(shimPath),
        args: [],
        environment: { PATH: process.env.PATH ?? '' },
        cwd: dir,
        timeoutMs: 15_000,
        signal: undefined,
      },
      prompt: output.prompt ?? 'fixture prompt',
      callContext,
    });
  }

  // The echo record is a real Cursor capture whose prompt text names a 401 and a usage limit.
  itUnix('never reads the Cursor echo of the prompt as the failure', async () => {
    await withTempDir('splitbrief-cursor-echo', async (dir) => {
      const result = await runShim(dir, cursorImplementerAdapter, {
        stdin: 'read',
        stdout: 'cursor/stream-json-prompt-echo.ndjson',
        exit: 1,
      });

      expect(result.status).toBe('failed');
      expect(result.error?.code).not.toBe('usage-limit');
      expect(result.error?.code).not.toBe('unauthenticated');
      expect(result.error?.message).not.toContain('Brief T001');
    });
  });

  itUnix('halts on the Cursor refusal on stderr, not on the echo of the prompt', async () => {
    await withTempDir('splitbrief-cursor-echo-refusal', async (dir) => {
      const result = await runShim(dir, cursorImplementerAdapter, {
        stdin: 'read',
        stdout: 'cursor/stream-json-prompt-echo.ndjson',
        stderrText: CURSOR_MODEL_REFUSAL,
        exit: 1,
      });

      expect(result).toMatchObject({
        status: 'failed',
        error: { code: 'usage-limit', message: CURSOR_MODEL_REFUSAL },
      });
    });
  });

  itUnix('halts on the Copilot policy denial in its own words', async () => {
    await withTempDir('splitbrief-copilot-policy', async (dir) => {
      const result = await runShim(dir, copilotImplementerAdapter, {
        stdin: 'read',
        stdout: 'copilot/access-denied-policy.stdout.ndjson',
        stderr: 'copilot/access-denied-policy.stderr.txt',
        exit: 1,
      });

      expect(result).toMatchObject({ status: 'failed', error: { code: 'usage-limit' } });
      expect(result.error?.message).toContain('Access denied by policy settings');
      expect(runnerCallOutcome(result).state).toBe('usage-limit');
    });
  });

  itUnix('names the cause when Copilot says it got no prompt', async () => {
    await withTempDir('splitbrief-copilot-no-prompt', async (dir) => {
      const result = await runShim(dir, copilotImplementerAdapter, {
        stdin: 'ignore',
        stderr: 'copilot/no-prompt.stderr.txt',
        exit: 1,
        prompt: 'x'.repeat(8 * 1024 * 1024),
      });

      expect(result).toMatchObject({
        status: 'failed',
        error: { code: 'implementer-recipe-invalid' },
      });
      expect(result.error?.message).toContain('No prompt provided');
    });
  });

  // Captured live from `agent -p` with no login: it exits 1 before it reads a prompt larger than
  // the pipe buffer, so the pipe breaks under the prompt.
  itUnix(
    'halts a signed-out Cursor that quits before it reads a large prompt as signed out',
    async () => {
      await withTempDir('splitbrief-cursor-signed-out', async (dir) => {
        const result = await runShim(dir, cursorImplementerAdapter, {
          stdin: 'ignore',
          stderr: 'cursor/signed-out.stderr.txt',
          exit: 1,
          prompt: 'x'.repeat(300 * 1024),
        });

        expect(result).toMatchObject({ status: 'failed', error: { code: 'unauthenticated' } });
        expect(result.error?.message).toContain("Please run 'agent login' first");
        expect(runnerCallOutcome(result).state).toBe('unauthenticated');
      });
    },
  );

  itUnix.each([
    [
      'an unknown failure',
      'Error: the workspace index is corrupt\\n',
      'CLI exited with code 1: Error: the workspace index is corrupt',
    ],
    ['a silent failure', '', 'CLI exited with code 1'],
  ])(
    'reads %s of a tool that quits before it reads a large prompt as its own exit',
    async (_name, stderrLine, message) => {
      await withTempDir('splitbrief-stdin-own-exit', async (dir) => {
        const shimPath = join(dir, 'tool');
        writeFileSync(shimPath, `#!/bin/bash\nprintf '${stderrLine}' >&2\nexit 1\n`, {
          mode: 0o755,
        });
        const result = await invokeCliAdapter({
          adapter: { ...cursorImplementerAdapter, validateArgs: () => ({ valid: true }) },
          invocation: {
            executable: executableIdentity(shimPath),
            args: [],
            environment: { PATH: process.env.PATH ?? '' },
            cwd: dir,
            timeoutMs: 15_000,
            signal: undefined,
          },
          prompt: 'x'.repeat(300 * 1024),
          callContext,
        });

        expect(result).toMatchObject({
          status: 'failed',
          error: { code: 'non-zero-exit', message },
        });
        expect(runnerCallOutcome(result).state).toBe('non-zero-exit');
      });
    },
  );

  itUnix.each([
    ['a line that is not JSON', 'bad-json', 'failed to decode stream input'],
    [
      'a line with no event field',
      'missing-event',
      'stream input message is missing the "event" field',
    ],
  ])(
    'reads an Antigravity refusal of %s as the stdin transport failing, in its words',
    async (_name, capture, words) => {
      await withTempDir(`splitbrief-agy-stream-input-${capture}`, async (dir) => {
        const result = await runShim(dir, antigravityImplementerAdapter, {
          stdin: 'read',
          stdout: `antigravity/stream-input-${capture}.ndjson`,
          stderr: `antigravity/stream-input-${capture}.stderr.txt`,
          exit: 1,
        });

        expect(result).toMatchObject({
          status: 'failed',
          error: { code: 'prompt-transport-error' },
        });
        expect(result.error?.message).toContain(words);
      });
    },
  );
});

describe('Claude Code process steering', () => {
  const shotLegend =
    '\n\nImages referenced above, in attachment order:\n[image:shot] = attached image 1';

  itUnix.each([claudeCodeImplementerAdapter, claudeCodePlannerAdapter])(
    'sends images on stream-json stdin for a non-steering $role call',
    async (selected) => {
      await withTempDir('claude-image-stdin', async (dir) => {
        const imagePath = join(dir, 'shot.data');
        const bytes = Buffer.from([137, 80, 78, 71, 0, 255]);
        writeFileSync(imagePath, bytes);
        const images = [
          {
            id: 'shot',
            kind: 'image' as const,
            path: imagePath,
            mimeType: 'image/png',
            sizeBytes: bytes.length,
          },
        ];
        const stdinFile = join(dir, 'stdin.jsonl');
        const argvFile = join(dir, 'argv.json');
        const executable = writeFakeNodeCli(
          dir,
          'claude',
          `
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));
let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(stdinFile)}, input);
  console.log(JSON.stringify({type:'result', result:'done'}));
});
`,
        );
        const baseArgs = selected.baseArgs({
          model: undefined,
          projectDir: dir,
          configuredArgs: [],
          sessionId: null,
          effort: undefined,
          imagePaths: [imagePath],
        });
        const result = await invokeCliAdapter({
          adapter: selected,
          invocation: {
            executable: executableIdentity(executable),
            args: baseArgs,
            baseArgs,
            environment: toCliEnvironment(process.env),
            cwd: dir,
            signal: undefined,
            timeoutMs: 5_000,
            images,
          },
          prompt: 'Inspect\nthis screenshot',
          callContext: { ...callContext, role: selected.role },
        });
        expect(result.status).toBe('completed');
        const args = JSON.parse(readFileSync(argvFile, 'utf8'));
        expect(
          args.slice(args.indexOf('--input-format'), args.indexOf('--input-format') + 2),
        ).toEqual(['--input-format', 'stream-json']);
        expect(args).not.toContain('--replay-user-messages');
        expect(readFileSync(stdinFile, 'utf8')).toBe(
          JSON.stringify({
            type: 'user',
            message: {
              role: 'user',
              content: [
                { type: 'text', text: 'Inspect\nthis screenshot' + shotLegend },
                {
                  type: 'image',
                  source: {
                    type: 'base64',
                    media_type: 'image/png',
                    data: bytes.toString('base64'),
                  },
                },
              ],
            },
          }) + '\n',
        );
      });
    },
  );

  itUnix.each([
    [6, true],
    [900 * 1024, true],
    [900 * 1024, false],
  ] as const)(
    'keeps queued image and text attachments in the live Claude user turn with %i bytes and initial images %s',
    async (size, initialImages) => {
      await withTempDir('claude-steering-attachments', async (dir) => {
        const shim = installClaudeSteeringShim(dir);
        const port = createSteeringPort();
        const imagePath = join(dir, 'shot.png');
        const imageBytes = Buffer.alloc(size, 137);
        writeFileSync(imagePath, imageBytes);
        const images = [
          {
            id: 'shot',
            kind: 'image' as const,
            path: imagePath,
            mimeType: 'image/png',
            sizeBytes: imageBytes.length,
          },
        ];
        const turn: SteerMessage = {
          id: 'attached',
          text: formatMessageInput({ text: 'Use these notes:\nattached text contents', images }),
          images,
          attachedInputs: [
            { kind: 'text', path: '/outside/notes.txt' },
            { kind: 'image', path: imagePath },
          ],
        };
        const baseArgs = claudeCodeImplementerAdapter.baseArgs({
          model: undefined,
          projectDir: dir,
          configuredArgs: [],
          imagePaths: initialImages ? [imagePath] : undefined,
        });
        let delivery: Promise<SteerOutcome> | undefined;
        const result = await invokeCliAdapter({
          adapter: claudeCodeImplementerAdapter,
          invocation: {
            executable: executableIdentity(shim.executable),
            args: baseArgs,
            baseArgs,
            environment: toCliEnvironment(process.env),
            cwd: dir,
            images: initialImages ? images : undefined,
            signal: undefined,
            timeoutMs: 5_000,
          },
          prompt: 'initial',
          installedVersion: '2.1.296',
          steering: port,
          callContext,
          onCallEvent: (event) => {
            if (event.type === 'call_tool_use_delta')
              delivery = deliverToRunningCall(port.current(), turn);
          },
        });
        expect(result.status).toBe('completed');
        expect(await delivery).toBe('delivered');
        const expectedLine = (text: string, hasImages = true) =>
          JSON.stringify({
            type: 'user',
            message: {
              role: 'user',
              content: hasImages
                ? [
                    { type: 'text', text: text + shotLegend },
                    {
                      type: 'image',
                      source: {
                        type: 'base64',
                        media_type: 'image/png',
                        data: imageBytes.toString('base64'),
                      },
                    },
                  ]
                : text,
            },
          }) + '\n';
        expect(readFileSync(shim.stdinFile, 'utf8')).toBe(
          expectedLine('initial', initialImages) + expectedLine(turn.text),
        );
      });
    },
  );

  itUnix.each(['tool', 'follow-up', 'repeated'] as const)(
    'acknowledges %s input and keeps the last result',
    async (mode) => {
      await withTempDir('claude-steering', async (dir) => {
        const shim = installClaudeSteeringShim(dir, mode);
        const restorePath = prependPath(dir);
        try {
          let captured: RunningCall | null = null;
          let late: Promise<SteerOutcome> | undefined;
          const port = createSteeringPort({
            onChange: (call) => {
              if (call !== null) captured = call;
              else late = deliverToRunningCall(captured, { id: 'late', text: 'never written' });
            },
          });
          const sends: Promise<SteerOutcome>[] = [];
          let started = false;
          const result = await invokeCliAdapter({
            adapter: claudeCodeImplementerAdapter,
            invocation: {
              executable: executableIdentity(shim.executable),
              args: ['-p'],
              baseArgs: ['-p'],
              environment: toCliEnvironment(process.env),
              cwd: dir,
              signal: undefined,
              timeoutMs: 5_000,
            },
            installedVersion: '2.1.296',
            steering: port,
            prompt: 'initial',
            callContext: { ...callContext, taskId: taskId('T001') },
            onCallEvent: (event) => {
              if (event.type === 'call_tool_use_delta' && !started) {
                started = true;
                expect(port.current()).toMatchObject({
                  callId: callContext.callId,
                  role: 'implementer',
                  taskId: 'T001',
                });
                sends.push(deliverToRunningCall(port.current(), { id: 'one', text: 'same' }));
                if (mode === 'repeated')
                  sends.push(deliverToRunningCall(port.current(), { id: 'two', text: 'same' }));
              }
            },
          });
          expect(result.status).toBe('completed');
          expect(result.text).toBe('last');
          expect(result).toMatchObject({ structured: { answer: 'last' } });

          expect(await Promise.all(sends)).toEqual(
            mode === 'repeated' ? ['delivered', 'delivered'] : ['delivered'],
          );
          expect(await late).toBe('deferred');
          expect(port.current()).toBeNull();
          const input = readFileSync(shim.stdinFile, 'utf8')
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line).message.content);
          expect(input).toEqual(
            mode === 'repeated' ? ['initial', 'same', 'same'] : ['initial', 'same'],
          );
          expect(JSON.parse(readFileSync(shim.argvFile, 'utf8'))).toEqual([
            '-p',
            '--input-format',
            'stream-json',
            '--replay-user-messages',
          ]);
        } finally {
          restorePath();
        }
      });
    },
  );

  itUnix.each([claudeCodeImplementerAdapter, claudeCodePlannerAdapter])(
    'a $role call settles with its result and stops the tool when a background task opens a new turn',
    async (selected) => {
      await withTempDir('claude-steering-notification', async (dir) => {
        const shim = installClaudeSteeringShim(dir, 'notification');
        const port = createSteeringPort();
        const events: RunnerCallEvent[] = [];
        let pid = 0;
        const result = await invokeProcessCli(selected, {
          invocation: {
            executable: executableIdentity(shim.executable),
            args: ['-p'],
            environment: toCliEnvironment(process.env),
            cwd: dir,
            signal: undefined,
            timeoutMs: 5_000,
          },
          installedVersion: '2.1.296',
          steering: port,
          prompt: 'initial',
          callContext: { ...callContext, role: selected.role },
          onEvent: (event) => events.push(event),
          onSpawned: (child) => {
            pid = child.pid ?? 0;
          },
        });

        expect(result).toMatchObject({
          status: 'completed',
          text: 'last',
          structured: { answer: 'last' },
          error: null,
        });
        expect(events.some((event) => event.type === 'call_error')).toBe(false);
        expect(
          events.some(
            (event) =>
              (event.type === 'call_tool_use_delta' && event.name === 'Write') ||
              (event.type === 'call_tool_use_done' && event.toolUse.name === 'Write'),
          ),
        ).toBe(false);
        expect(pid).toBeGreaterThan(1);
        expect(processIsAbsent(pid)).toBe(true);
        expect(port.current()).toBeNull();
      });
    },
  );

  itUnix.each(['exit', 'abort', 'unsolicited'] as const)(
    'settles sends and detaches on %s',
    async (mode) => {
      await withTempDir('claude-steering-close', async (dir) => {
        const shim = installClaudeSteeringShim(dir, mode);
        const port = createSteeringPort();
        const controller = new AbortController();
        const sends: Promise<SteerOutcome>[] = [];
        let started = false;
        const result = await invokeProcessCli(claudeCodeImplementerAdapter, {
          invocation: {
            executable: executableIdentity(shim.executable),
            args: ['-p'],
            environment: toCliEnvironment(process.env),
            cwd: dir,
            signal: controller.signal,
            timeoutMs: 5_000,
          },
          installedVersion: '2.1.296',
          steering: port,
          prompt: 'initial',
          callContext,
          onEvent: (event) => {
            if (event.type === 'call_tool_use_delta' && !started) {
              started = true;
              sends.push(deliverToRunningCall(port.current(), { id: 'one', text: 'one' }));
              if (mode === 'abort') {
                sends.push(deliverToRunningCall(port.current(), { id: 'two', text: 'two' }));
                controller.abort();
              }
            }
          },
        });
        expect(await Promise.all(sends)).toEqual(
          mode === 'unsolicited'
            ? ['delivered']
            : mode === 'abort'
              ? ['uncertain', 'uncertain']
              : ['uncertain'],
        );
        expect(result.status).toBe(
          mode === 'abort' ? 'aborted' : mode === 'exit' ? 'incomplete' : 'completed',
        );
        expect(port.current()).toBeNull();
      });
    },
  );

  itUnix.each([
    { version: '2.1.296', hasPort: false },
    { version: '2.1.295', hasPort: true },
    { version: undefined, hasPort: true },
    { version: 'unknown', hasPort: true },
  ])(
    'keeps one-shot stdin with version $version and port $hasPort',
    async ({ version, hasPort }) => {
      await withTempDir('claude-one-shot', async (dir) => {
        const shim = installClaudeSteeringShim(dir);
        const port = createSteeringPort();
        const result = await invokeProcessCli(claudeCodeImplementerAdapter, {
          invocation: {
            executable: executableIdentity(shim.executable),
            args: ['-p'],
            environment: toCliEnvironment(process.env),
            cwd: dir,
            signal: undefined,
            timeoutMs: 5_000,
          },
          installedVersion: version,
          steering: hasPort ? port : undefined,
          prompt: 'plain\ntext',
          callContext,
        });
        expect(result.status).toBe('completed');
        expect(readFileSync(shim.stdinFile, 'utf8')).toBe('plain\ntext');
        expect(JSON.parse(readFileSync(shim.argvFile, 'utf8'))).toEqual(['-p']);
        expect(port.current()).toBeNull();
      });
    },
  );
});

describe('OpenCode process steering', () => {
  function setup(dir: string, mode: OpencodeSteeringShimMode = 'tool') {
    const shim = installOpencodeSteeringShim(dir, mode);
    const home = join(dir, 'sandbox-home');
    mkdirSync(home);
    const port = createSteeringPort();
    const events: RunnerCallEvent[] = [];
    const run = (
      opts: {
        role?: 'planner' | 'implementer' | 'review';
        version?: string;
        steering?: boolean;
        signal?: AbortSignal;
        timeoutMs?: number;
        onEvent?: (event: RunnerCallEvent) => void;
        onSpawned?: (proc: ChildProcess) => void;
        parserFailure?: boolean;
        prompt?: string;
      } = {},
    ) => {
      const role = opts.role ?? 'implementer';
      const selected = role === 'implementer' ? opencodeImplementerAdapter : opencodePlannerAdapter;
      const input = {
        model: 'provider/model',
        variant: 'high',
        projectDir: dir,
        configuredArgs: ['--title=fixture'],
        installedVersion: opts.version ?? '2.0.26',
        mode: 'plan' as const,
        sessionId: null,
        effort: undefined,
      };
      const baseArgs = selected.baseArgs(input);
      return invokeProcessCli(
        opts.parserFailure
          ? {
              ...selected,
              steering:
                selected.steering === undefined
                  ? undefined
                  : {
                      ...selected.steering,
                      open: async (value) => {
                        const session = await selected.steering?.open(value);
                        if (session === undefined) throw new Error('steering missing');
                        return {
                          ...session,
                          parse: (line) => {
                            if (JSON.parse(line).type === 'error')
                              throw new Error('invalid protocol');
                            return session.parse(line);
                          },
                        };
                      },
                    },
            }
          : selected,
        {
          invocation: {
            executable: executableIdentity(shim.executable),
            args: selected.buildArgs(input),
            baseArgs,
            environment: {
              ...toCliEnvironment(process.env),
              HOME: home,
              PATH: `${dir}:${process.env['PATH'] ?? ''}`,
            },
            cwd: dir,
            signal: opts.signal,
            timeoutMs: opts.timeoutMs ?? 8_000,
          },
          prompt: opts.prompt ?? 'initial',
          installedVersion: input.installedVersion,
          ...(opts.steering !== false && { steering: port }),
          callContext: { ...callContext, role },
          onSpawned: opts.onSpawned,
          onEvent: (event) => {
            events.push(event);
            opts.onEvent?.(event);
          },
        },
      );
    };
    const assertReaped = (file: string) => {
      const { pid } = JSON.parse(readFileSync(file, 'utf8'));
      expect(() => process.kill(pid, 0)).toThrow();
    };
    return { shim, port, events, run, home, assertReaped };
  }

  itUnix('defers OpenCode image attachments while delivering a following text turn', async () => {
    await withTempDir('opencode-steering-attachments', async (dir) => {
      const fixture = setup(dir);
      const images = [
        {
          id: 'shot',
          kind: 'image' as const,
          path: '/outside/shot.png',
          mimeType: 'image/png',
          sizeBytes: 8,
        },
      ];
      const turn: SteerMessage = {
        id: 'attached',
        text: formatMessageInput({ text: 'Use these notes:\nattached text contents', images }),
        images,
        attachedInputs: [
          { kind: 'text', path: '/outside/notes.txt' },
          { kind: 'image', path: '/outside/shot.png' },
        ],
      };
      let delivery: Promise<SteerOutcome> | undefined;
      let textDelivery: Promise<SteerOutcome> | undefined;
      const result = await fixture.run({
        onEvent: (event) => {
          if (event.type === 'call_tool_use_delta') {
            delivery = deliverToRunningCall(fixture.port.current(), turn);
            textDelivery = deliverToRunningCall(fixture.port.current(), {
              id: 'text',
              text: 'Continue the current task.',
            });
          }
        },
      });
      expect(result.status, JSON.stringify(result.error)).toBe('completed');
      expect(await delivery).toBe('deferred');
      expect(await textDelivery).toBe('delivered');
      expect(JSON.parse(readFileSync(fixture.shim.requestsFile, 'utf8'))).toEqual({
        text: 'Continue the current task.',
        delivery: 'steer',
      });
      fixture.assertReaped(fixture.shim.serverFile);
    });
  });

  itUnix.each(['planner', 'implementer', 'review'] as const)(
    'delivers during a tool step for %s and redacts the password',
    async (role) => {
      await withTempDir('opencode-steering', async (dir) => {
        const fixture = setup(dir);
        let captured: RunningCall | null = null;
        let delivery: Promise<SteerOutcome> | undefined;
        const result = await fixture.run({
          role,
          onEvent: (event) => {
            if (event.type !== 'call_tool_use_delta') return;
            captured = fixture.port.current();
            expect(captured).toMatchObject({ role, callId: callContext.callId });
            delivery = deliverToRunningCall(captured, { id: 'mid', text: 'PINEAPPLE' });
          },
        });
        expect(await delivery).toBe('delivered');
        expect(result.status).toBe('completed');
        expect(result.text).toContain('PINEAPPLE');

        expect(result.nativeSessionId).toBe('ses-steering');
        expect(JSON.stringify({ result, events: fixture.events })).not.toContain(
          fixture.shim.password,
        );
        expect(fixture.events.filter((event) => event.type === 'call_started')).toHaveLength(1);
        const run = JSON.parse(readFileSync(fixture.shim.captureFile, 'utf8'));
        const server = JSON.parse(readFileSync(fixture.shim.serverFile, 'utf8'));
        expect(run.args).toContain('--server');
        expect(run.args).not.toContain('--standalone');
        expect(run.password).toBe(fixture.shim.password);
        expect(run.args).not.toContain(fixture.shim.password);
        expect(server.args).toEqual(['serve', '--hostname', '127.0.0.1', '--port', '0']);
        expect(run.home).toBe(fixture.home);
        expect(server.home).toBe(fixture.home);
        expect(realpathSync(run.cwd)).toBe(realpathSync(dir));
        expect(realpathSync(server.cwd)).toBe(realpathSync(dir));
        expect(JSON.parse(readFileSync(fixture.shim.requestsFile, 'utf8'))).toEqual({
          text: 'PINEAPPLE',
          delivery: 'steer',
        });
        expect(fixture.port.current()).toBeNull();
        expect(await deliverToRunningCall(captured, { id: 'late', text: 'too late' })).toBe(
          'deferred',
        );
        fixture.assertReaped(fixture.shim.captureFile);
        fixture.assertReaped(fixture.shim.serverFile);
      });
    },
  );

  itUnix(
    'posts another message while the first still awaits consumption, preserving FIFO',
    async () => {
      await withTempDir('opencode-repeated', async (dir) => {
        const fixture = setup(dir, 'repeated');
        const deliveries: Promise<SteerOutcome>[] = [];
        const result = await fixture.run({
          onEvent: (event) => {
            if (event.type !== 'call_tool_use_delta') return;
            for (const id of ['first', 'second']) {
              deliveries.push(deliverToRunningCall(fixture.port.current(), { id, text: 'same' }));
            }
          },
        });
        expect(result.status).toBe('completed');
        expect(result.text).toContain('same|same');
        expect(await Promise.all(deliveries)).toEqual(['delivered', 'delivered']);
        fixture.assertReaped(fixture.shim.serverFile);
      });
    },
  );

  itUnix.each([
    ['late', 'uncertain'],
    ['unconsumed', 'uncertain'],
    ['reject', 'deferred'],
    ['disconnect', 'uncertain'],
  ] as const)('settles %s admission as %s', async (mode, outcome) => {
    await withTempDir('opencode-admission', async (dir) => {
      const fixture = setup(dir, mode);
      let delivery: Promise<SteerOutcome> | undefined;
      const result = await fixture.run({
        onEvent: (event) => {
          if (event.type === 'call_tool_use_delta') {
            delivery = deliverToRunningCall(fixture.port.current(), { id: 'one', text: 'steer' });
          }
        },
      });
      expect(result.status).toBe('completed');
      expect(await delivery).toBe(outcome);
      expect(fixture.port.current()).toBeNull();
      fixture.assertReaped(fixture.shim.captureFile);
      fixture.assertReaped(fixture.shim.serverFile);
    });
  });

  itUnix.each(['no-url', 'no-password', 'serve-exit'] as const)(
    'fails clearly and reaps a sidecar with %s',
    async (mode) => {
      await withTempDir('opencode-startup', async (dir) => {
        const fixture = setup(dir, mode);
        const result = await fixture.run();
        expect(result).toMatchObject({
          status: 'failed',
          error: { code: 'steering-transport-error' },
        });
        expect(result.error?.message).toContain('OpenCode sidecar');
        expect(JSON.stringify(result)).not.toContain(fixture.shim.password);
        expect(existsSync(fixture.shim.captureFile)).toBe(false);
        fixture.assertReaped(fixture.shim.serverFile);
      });
    },
  );

  itUnix.each(['abort', 'timeout', 'protocol-failure', 'server-exit'] as const)(
    'reaps both processes and settles pending sends on %s',
    async (mode) => {
      await withTempDir('opencode-cleanup', async (dir) => {
        const fixture = setup(dir, mode === 'timeout' ? 'abort' : mode);
        const controller = new AbortController();
        let delivery: Promise<SteerOutcome> | undefined;
        const timeoutMs = mode === 'timeout' ? 750 : 8_000;
        if (mode === 'timeout') holdTestDeadlines();
        const running = fixture.run({
          signal: controller.signal,
          timeoutMs,
          parserFailure: mode === 'protocol-failure',
          onEvent: (event) => {
            if (event.type === 'call_tool_use_delta') {
              delivery = deliverToRunningCall(fixture.port.current(), {
                id: 'pending',
                text: 'steer',
              });
            }
          },
        });
        if (mode === 'abort') {
          await vi.waitFor(() => expect(existsSync(fixture.shim.requestsFile)).toBe(true));
          controller.abort();
        }
        if (mode === 'timeout' && (await waitForFile(fixture.shim.requestsFile, running))) {
          await vi.advanceTimersByTimeAsync(timeoutMs);
        }
        const result = await running;
        expect(result.status).toBe(
          mode === 'abort' ? 'aborted' : mode === 'timeout' ? 'timeout' : 'failed',
        );
        expect(await delivery).toBe('uncertain');
        expect(fixture.port.current()).toBeNull();
        fixture.assertReaped(fixture.shim.captureFile);
        fixture.assertReaped(fixture.shim.serverFile);
      });
    },
  );

  itUnix('redacts a password repeated in a provider failure', async () => {
    await withTempDir('opencode-error-secret', async (dir) => {
      const fixture = setup(dir, 'error-secret');
      const result = await fixture.run();
      expect(result.status).toBe('failed');
      expect(JSON.stringify({ result, events: fixture.events })).not.toContain(
        fixture.shim.password,
      );
      fixture.assertReaped(fixture.shim.serverFile);
    });
  });

  itUnix('aborts and reaps a sidecar while waiting for its startup lines', async () => {
    await withTempDir('opencode-startup-abort', async (dir) => {
      const fixture = setup(dir, 'no-url');
      const controller = new AbortController();
      const running = fixture.run({ signal: controller.signal });
      await vi.waitFor(() => expect(existsSync(fixture.shim.serverFile)).toBe(true));
      controller.abort();
      expect((await running).status).toBe('aborted');
      expect(existsSync(fixture.shim.captureFile)).toBe(false);
      fixture.assertReaped(fixture.shim.serverFile);
    });
  });

  // The deadline fires only once the sidecar has written its pid, so a slow node start under load
  // cannot reach the timeout before the sidecar exists.
  itUnix('times out and reaps a sidecar while waiting for its startup lines', async () => {
    await withTempDir('opencode-startup-timeout', async (dir) => {
      const fixture = setup(dir, 'no-url');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const running = fixture.run({ timeoutMs: 500 });
      await expireDeadlineAfterFile(fixture.shim.serverFile);
      const result = await running;
      expect(result).toMatchObject({ status: 'timeout', error: { code: 'timeout' } });
      expect(existsSync(fixture.shim.captureFile)).toBe(false);
      fixture.assertReaped(fixture.shim.serverFile);
    });
  });

  itUnix.each([
    { steering: false, version: '2.0.26' },
    { steering: true, version: '1.9.9' },
    { steering: true, version: 'unknown' },
  ])('preserves the existing invocation with %j', async (opts) => {
    await withTempDir('opencode-one-shot', async (dir) => {
      const fixture = setup(dir);
      const result = await fixture.run({
        ...opts,
        prompt: 'OpenCode standalone prompt\n'.repeat(65_536),
      });
      expect(result.status, result.error?.message).toBe('completed');
      expect(result.text).toBe('standalone');
      const run = JSON.parse(readFileSync(fixture.shim.captureFile, 'utf8'));
      const expected =
        opts.version === '2.0.26'
          ? [
              'run',
              '--standalone',
              '--model',
              'provider/model#high',
              '--format',
              'json',
              '--agent',
              'build',
              '--title=fixture',
            ]
          : [
              'run',
              '--model',
              'provider/model',
              '--variant',
              'high',
              '--format',
              'json',
              '--agent',
              'build',
              '--title=fixture',
            ];
      expect(run.args).toEqual(expected);
      expect(run.password).toBeUndefined();
      expect(existsSync(fixture.shim.serverFile)).toBe(false);
      expect(fixture.port.current()).toBeNull();
    });
  });
});

describe('invokeProcessCli step and dispose order', () => {
  const GRACE_MS = 2_000;
  const IDLE = 'setInterval(()=>{},1000)';
  const textLine = (text: string) => `TEXT:${Buffer.from(text).toString('base64')}`;

  /**
   * Lists the steps of one call in the order they ran: the spawn, each line the parser reads, each
   * signal sent to the process group of the tool, the close of the tool's output, the terminal
   * record with the state of the group at that moment, and the result.
   */
  function trace() {
    const steps: string[] = [];
    const group = observeProcessGroup((signal) => steps.push(`kill:${signal}`));
    const groupGone = () => !group.groupAlive();
    const base = adapter();
    const parse = (line: string) => {
      steps.push(`line:${line}`);
      return base.parse(line);
    };
    return {
      steps,
      groupGone,
      parse,
      adapter: { ...base, parse } satisfies CliImplementerAdapter,
      onEvent: (event: RunnerCallEvent) => {
        if (event.type !== 'call_completed' && event.type !== 'call_error') return;
        steps.push(`terminal:${event.type}`, groupGone() ? 'group gone' : 'group running');
      },
      onSpawned: (child: ChildProcess) => {
        group.onSpawned(child);
        steps.push('spawned');
        child.once('close', () => steps.push('close'));
      },
      // A kill settles on the absence of the group, so the close of the output can come at any
      // point after the kill.
      withoutClose: () => steps.filter((step) => step !== 'close'),
    };
  }

  type Trace = ReturnType<typeof trace>;

  async function call(
    t: Trace,
    selected: CliInvocation,
    opts: {
      adapter?: CliImplementerAdapter;
      idle?: Readonly<{ warnMs: number; killMs: number }>;
      steering?: SteeringPort;
      onEvent?: (event: RunnerCallEvent) => void;
    } = {},
  ) {
    const result = await invokeProcessCli(opts.adapter ?? t.adapter, {
      invocation: selected,
      prompt: '',
      callContext,
      idle: opts.idle,
      steering: opts.steering,
      onEvent: (event) => {
        opts.onEvent?.(event);
        t.onEvent(event);
      },
      onSpawned: t.onSpawned,
    });
    t.steps.push('result');
    return result;
  }

  function watchGraceTimer(t: Trace) {
    const handles = new Set<NodeJS.Timeout>();
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const arm = vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, ms) => {
      const handle = realSetTimeout(callback, ms);
      if (ms === GRACE_MS) {
        handles.add(handle);
        t.steps.push('grace armed');
      }
      return handle;
    });
    const clear = vi.spyOn(globalThis, 'clearTimeout').mockImplementation((handle) => {
      if (typeof handle === 'object' && handles.has(handle)) t.steps.push('grace cleared');
      realClearTimeout(handle);
    });
    onTestFinished(() => {
      arm.mockRestore();
      clear.mockRestore();
    });
  }

  itUnix(
    'a clean exit reads its last line at the close, records the result, then clears the grace timer, and sends no signal',
    async () => {
      const t = trace();
      watchGraceTimer(t);
      const result = await call(t, invocation({ script: "process.stdout.write('RESULT')" }));

      expect(result.status).toBe('completed');
      expect(t.steps).toEqual([
        'spawned',
        'line:RESULT',
        'grace armed',
        'close',
        'terminal:call_completed',
        'group gone',
        'grace cleared',
        'result',
      ]);
    },
  );

  itUnix(
    'a non-zero exit reads its last line at the close before it records the failure, and sends no signal',
    async () => {
      const t = trace();
      const result = await call(
        t,
        invocation({ script: "process.stdout.write('NOISE:tail');process.exitCode=3" }),
      );

      expect(result).toMatchObject({ status: 'failed', error: { code: 'non-zero-exit' } });
      expect(t.steps).toEqual([
        'spawned',
        'line:NOISE:tail',
        'close',
        'terminal:call_error',
        'group gone',
        'result',
      ]);
    },
  );

  itUnix('a last line that the parser drops does not name the halt of a failed exit', async () => {
    const result = await invokeProcessCli(adapter(), {
      invocation: invocation({
        script: "process.stdout.write('NOISE:usage limit');process.exitCode=3",
      }),
      prompt: '',
      callContext,
    });

    expect(result).toMatchObject({ status: 'failed', error: { code: 'non-zero-exit' } });
  });

  itUnix('a timeout kills the tool group once before it records the timeout', async () => {
    await withTempDir('splitbrief-order-timeout', async (dir) => {
      const ready = join(dir, 'ready');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const t = trace();
      const running = call(
        t,
        invocation({
          script: `require('node:fs').writeFileSync(${JSON.stringify(ready)},'');${IDLE}`,
          timeoutMs: 500,
        }),
      );
      await expireDeadlineAfterFile(ready);
      const result = await running;

      expect(result).toMatchObject({ status: 'timeout', error: { code: 'timeout' } });
      expect(t.withoutClose()).toEqual([
        'spawned',
        'kill:SIGTERM',
        'terminal:call_error',
        'group gone',
        'result',
      ]);
    });
  });

  itUnix('an idle cut kills the tool group once before it records the cut', async () => {
    const t = trace();
    const result = await call(t, invocation({ script: IDLE }), {
      idle: { warnMs: 20, killMs: 60 },
    });

    expect(result).toMatchObject({ status: 'failed', error: { code: 'no-progress-cut' } });
    expect(t.withoutClose()).toEqual([
      'spawned',
      'kill:SIGTERM',
      'terminal:call_error',
      'group gone',
      'result',
    ]);
  });

  itUnix('a stop by the user kills the tool group once before it records the stop', async () => {
    const t = trace();
    const controller = new AbortController();
    const line = textLine('working');
    const result = await call(
      t,
      invocation({
        script: `process.stdout.write(${JSON.stringify(`${line}\n`)});${IDLE}`,
        signal: controller.signal,
      }),
      {
        onEvent: (event) => {
          if (event.type === 'call_text_delta') controller.abort();
        },
      },
    );

    expect(result).toMatchObject({ status: 'aborted', error: { code: 'runner_interrupted' } });
    expect(t.withoutClose()).toEqual([
      'spawned',
      `line:${line}`,
      'kill:SIGTERM',
      'terminal:call_error',
      'group gone',
      'result',
    ]);
  });

  itUnix(
    'a spawn that fails on a missing working directory records the failure with no process left',
    async () => {
      const t = trace();
      const result = await call(t, {
        ...invocation({ script: '' }),
        cwd: join(tmpdir(), 'splitbrief-order-missing-cwd'),
      });

      expect(result).toMatchObject({ status: 'failed', error: { code: 'spawn-not-found' } });
      expect(t.withoutClose()).toEqual(['spawned', 'terminal:call_error', 'group gone', 'result']);
    },
  );

  itUnix('a missing executable records the failure before any spawn', async () => {
    const t = trace();
    const result = await call(
      t,
      invocation({ script: '', executable: missingExecutableIdentity() }),
    );

    expect(result).toMatchObject({ status: 'failed', error: { code: 'spawn-not-found' } });
    expect(t.steps).toEqual(['terminal:call_error', 'group gone', 'result']);
  });

  itUnix('a protocol error kills the tool group once before it records the failure', async () => {
    const t = trace();
    const result = await call(
      t,
      invocation({ script: `process.stdout.write('not-protocol\\n');${IDLE}` }),
    );

    expect(result).toMatchObject({ status: 'failed', error: { code: 'protocol-failure' } });
    expect(t.withoutClose()).toEqual([
      'spawned',
      'line:not-protocol',
      'kill:SIGTERM',
      'terminal:call_error',
      'group gone',
      'result',
    ]);
  });

  itUnix(
    'a throw in the stdout handler kills the tool group once and ends as a callback failure',
    async () => {
      const t = trace();
      const line = textLine('working');
      const result = await call(
        t,
        invocation({ script: `process.stdout.write(${JSON.stringify(`${line}\n`)});${IDLE}` }),
        {
          onEvent: (event) => {
            if (event.type === 'call_text_delta') throw new Error('consumer failed');
          },
        },
      );

      expect(result).toMatchObject({ status: 'failed', error: { code: 'callback-failure' } });
      expect(t.withoutClose()).toEqual(['spawned', `line:${line}`, 'kill:SIGTERM', 'result']);
      expect(t.groupGone()).toBe(true);
    },
  );

  itUnix(
    'a throw in the stderr handler kills the tool group once and ends as a callback failure',
    async () => {
      const t = trace();
      const result = await call(
        t,
        invocation({ script: `process.stderr.write('progress\\n');${IDLE}` }),
        {
          onEvent: (event) => {
            if (event.type === 'call_stderr_delta') throw new Error('consumer failed');
          },
        },
      );

      expect(result).toMatchObject({ status: 'failed', error: { code: 'callback-failure' } });
      expect(t.withoutClose()).toEqual(['spawned', 'kill:SIGTERM', 'result']);
      expect(t.groupGone()).toBe(true);
    },
  );

  itUnix(
    'a last line that fails to parse at the close records a protocol failure, and sends no signal',
    async () => {
      const t = trace();
      const result = await call(t, invocation({ script: "process.stdout.write('not-protocol')" }));

      expect(result).toMatchObject({ status: 'failed', error: { code: 'protocol-failure' } });
      expect(t.steps).toEqual([
        'spawned',
        'line:not-protocol',
        'close',
        'terminal:call_error',
        'group gone',
        'result',
      ]);
    },
  );

  itUnix(
    'a held result whose tool never exits waits out the grace, kills the group once, and keeps the result',
    async () => {
      const t = trace();
      const result = await call(t, {
        ...invocation({ script: `process.stdout.write('RESULT\\n');${IDLE}` }),
        timeoutMs: undefined,
      });

      expect(result.status).toBe('completed');
      expect(t.withoutClose()).toEqual([
        'spawned',
        'line:RESULT',
        'kill:SIGTERM',
        'terminal:call_completed',
        'group gone',
        'result',
      ]);
    },
  );

  describe('a steered call', () => {
    function watchRemoval(signal: AbortSignal | undefined, step: string, steps: string[]) {
      if (signal === undefined) throw new Error('the call passed no signal');
      const remove = signal.removeEventListener.bind(signal);
      vi.spyOn(signal, 'removeEventListener').mockImplementation((type, listener, options) => {
        steps.push(step);
        remove(type, listener, options);
      });
    }

    function steered(t: Trace) {
      const failure = new AbortController();
      const port = createSteeringPort();
      const trackedPort: SteeringPort = {
        current: port.current,
        attach: (running) => {
          const detach = port.attach(running);
          return () => {
            t.steps.push('detach');
            detach();
          };
        },
      };
      const steeredAdapter: CliImplementerAdapter = {
        ...t.adapter,
        steering: {
          supportsVersion: () => true,
          open: async (input) => {
            watchRemoval(input.invocation.signal, 'abort listener removed', t.steps);
            watchRemoval(failure.signal, 'transport listener removed', t.steps);
            input.onReady(async () => 'delivered');
            return {
              invocation: input.invocation,
              parse: t.parse,
              failureSignal: failure.signal,
              onAdmissionClosed: () => {
                t.steps.push('admission closed');
              },
              onLine: () => false,
              close: async () => {
                t.steps.push('steering close');
              },
            };
          },
        },
      };
      return { adapter: steeredAdapter, steering: trackedPort };
    }

    itUnix(
      'settles on its result: kill, admission close, steering close, terminal record, then the listener removals',
      async () => {
        const t = trace();
        const result = await call(
          t,
          invocation({ script: `process.stdout.write('RESULT\\n');${IDLE}` }),
          steered(t),
        );

        expect(result.status).toBe('completed');
        expect(t.withoutClose()).toEqual([
          'spawned',
          'line:RESULT',
          'kill:SIGTERM',
          'admission closed',
          'detach',
          'steering close',
          'terminal:call_completed',
          'group gone',
          'abort listener removed',
          'transport listener removed',
          'result',
        ]);
      },
    );

    itUnix(
      'on a thrown protocol error closes the admission before the kill and disposes each listener once after the record',
      async () => {
        const t = trace();
        const result = await call(
          t,
          invocation({ script: `process.stdout.write('not-protocol\\n');${IDLE}` }),
          steered(t),
        );

        expect(result).toMatchObject({ status: 'failed', error: { code: 'protocol-failure' } });
        expect(t.withoutClose()).toEqual([
          'spawned',
          'line:not-protocol',
          'admission closed',
          'detach',
          'kill:SIGTERM',
          'steering close',
          'terminal:call_error',
          'group gone',
          'abort listener removed',
          'transport listener removed',
          'result',
        ]);
      },
    );

    itUnix(
      'with a missing executable closes the admission and the steering before it records the failure',
      async () => {
        const t = trace();
        const result = await call(
          t,
          invocation({ script: '', executable: missingExecutableIdentity() }),
          steered(t),
        );

        expect(result).toMatchObject({ status: 'failed', error: { code: 'spawn-not-found' } });
        expect(t.steps).toEqual([
          'admission closed',
          'detach',
          'steering close',
          'terminal:call_error',
          'group gone',
          'abort listener removed',
          'transport listener removed',
          'result',
        ]);
      },
    );
  });
});
