import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import { writeFileSync, chmodSync, mkdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import type { CliExecutableIdentity } from '../../../core/discovery/detection/executable.js';
import { CLI_TOOL_CATALOG, defaultCliAuthChannel } from '../../../core/runners/cli-tool/catalog.js';
import { cliAuthChannelHostStateAccess } from '../../../core/runners/cli-tool/auth-channels.js';
import { createClaudeCodePlanner } from './planner.js';
import {
  trustedShimGate,
  writeCommandShim,
  writeFakeCli,
  writeFakeNodeCli,
} from '#testing/helpers/command-shim.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { versionedCli } from '#testing/helpers/versioned-cli.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { prepareExecution } from '../../runners/prepare-execution/prepare.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import type { RunnerCallEvent } from '../../calls/types.js';
import { resolveCliExecutable } from '../../runners/cli-executable/resolve.js';
import { sandboxRoot } from '../../runners/sandbox/state/paths.js';
import { callPlanner } from '#testing/helpers/planner-call.js';
import { diagnosePlannerCallFailure } from '../../orchestrator/recovery/planner-call-failure.js';
import { probeActivitySnapshot, subscribeProbeActivity } from '../../probe-activity.js';
import { admittedCliSeat } from '#testing/helpers/runner-gate.js';
import { attachedMessage } from '#testing/helpers/user-message.js';
import { makeResearchingState, setupProject } from '#testing/helpers/queue.js';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import { z } from 'zod';
import { createSteeringPort, type SteeringPort } from '../../calls/steering.js';
import * as sandbox from '../../runners/sandbox/env.js';
import { createQueueHandler } from '../../orchestrator/queue/submit.js';
import { settleMidCallDeliveries } from '../../orchestrator/queue/mid-call.js';
import { drainAndFormat } from '../../orchestrator/planning/queue-drain.js';
import { createWriteSequencer } from '../../../utils/serial-executor.js';
import { loadState } from '../../../core/state/persistence.js';
import { dispatchNativeInjection } from '../../orchestrator/queue/native-injection.js';
import type { PlannerCallEventCallbacks } from '../types.js';
import type { QueuedMessage } from '../../../core/schemas/workflow/queue.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { beginCheckoutWriter } from '../../checkout-writers.js';
import {
  ABSENT_CHECKOUT_ENTRY,
  fileCheckoutFingerprint,
} from '../../orchestrator/isolation/checkout-entries.js';
import { sha256Hex } from '../../../utils/sha256.js';
import { createInitialState } from '../../../core/state/machine.js';
import { ensureSessionDir } from '../../../core/sessions/spec-files.js';
import { runReviewerCall } from '../../orchestrator/review/call.js';
import { shellQuoteArg } from '../../../utils/shell-quote.js';
import { TUI_SHOTS_PNG } from '#testing/helpers/tui-shots-renders.js';

let shimDir: string;
let projectDir: string;
let originalPath: string | undefined;
let originalAnthropicApiKey: string | undefined;
let originalOpenAiApiKey: string | undefined;

beforeEach(() => {
  shimDir = createTempDir('claude-code-planner-shim');
  projectDir = createTempDir('claude-code-planner-project');
  originalPath = process.env['PATH'];
  originalAnthropicApiKey = process.env['ANTHROPIC_API_KEY'];
  originalOpenAiApiKey = process.env['OPENAI_API_KEY'];
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalPath === undefined) delete process.env['PATH'];
  else process.env['PATH'] = originalPath;
  if (originalAnthropicApiKey === undefined) delete process.env['ANTHROPIC_API_KEY'];
  else process.env['ANTHROPIC_API_KEY'] = originalAnthropicApiKey;
  if (originalOpenAiApiKey === undefined) delete process.env['OPENAI_API_KEY'];
  else process.env['OPENAI_API_KEY'] = originalOpenAiApiKey;
  cleanupTempDir(shimDir);
  cleanupTempDir(projectDir);
});

async function trustedClaudeExecutable(): Promise<CliExecutableIdentity> {
  return resolveCliExecutable({ command: 'claude', projectDir: projectDir });
}

async function createTrustedClaudeCodePlanner(
  opts: Parameters<typeof createClaudeCodePlanner>[0],
): Promise<ReturnType<typeof createClaudeCodePlanner>> {
  return createClaudeCodePlanner({
    ...opts,
    cliSeat: admittedCliSeat({ tool: 'claude-code', executable: await trustedClaudeExecutable() }),
  });
}

function isolateHome(): { dir: string; restore: () => void } {
  const homeDir = createTempDir('claude-code-planner-home');
  const original = {
    HOME: process.env['HOME'],
    XDG_CONFIG_HOME: process.env['XDG_CONFIG_HOME'],
    XDG_DATA_HOME: process.env['XDG_DATA_HOME'],
  };
  process.env['HOME'] = homeDir;
  process.env['XDG_CONFIG_HOME'] = join(homeDir, '.config');
  process.env['XDG_DATA_HOME'] = join(homeDir, '.local', 'share');
  return {
    dir: homeDir,
    restore: () => {
      for (const [name, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      cleanupTempDir(homeDir);
    },
  };
}

function installAuthRecordingShim(): string {
  const envFile = join(shimDir, 'auth-env.txt');
  const shimPath = join(shimDir, 'claude');
  const script = [
    '#!/bin/bash',
    'cat >/dev/null',
    `printf '%s|%s\n' "$ANTHROPIC_API_KEY" "$OPENAI_API_KEY" > '${envFile}'`,
    `printf '%s\n' '${JSON.stringify({ type: 'result', result: 'auth-ok' })}'`,
  ].join('\n');
  writeFileSync(shimPath, `${script}\n`, 'utf8');
  chmodSync(shimPath, 0o755);
  return envFile;
}

const mutationFailure = (file: string) => ({
  kind: 'planning-unexpected-mutations',
  message: `CLI planner produced unexpected filesystem mutations: ${file}`,
  data: { files: [file] },
});

function installMutationShim(body: string, { fails = false } = {}): void {
  const result = JSON.stringify({
    type: 'result',
    session_id: 'sess-mutation',
    result: fails ? 'Claude could not finish the call' : 'Claude answer',
    is_error: fails,
  });
  writeFakeCli(
    shimDir,
    'claude',
    [
      'cat >/dev/null',
      body,
      `printf '%s\\n' ${shellQuoteArg(result)}`,
      `exit ${fails ? 1 : 0}`,
    ].join('\n'),
  );
  process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;
}

describe('createClaudeCodePlanner availability', () => {
  it('finds claude on PATH without running it', async () => {
    const marker = join(shimDir, 'ran.txt');
    writeFakeCli(shimDir, 'claude', `touch '${marker}'\nexit 3\n`);
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;
    const checks: string[] = [];
    const unsubscribe = subscribeProbeActivity(() => {
      checks.push(...probeActivitySnapshot().probes.map((probe) => probe.check));
    });

    const planner = createClaudeCodePlanner({});
    const available = await planner.isAvailable();
    unsubscribe();

    expect(available).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(checks).toEqual([]);
  });
});

describe('createClaudeCodePlanner planning', () => {
  it('gives the planner child its session sign-in and no shell API key', async () => {
    const envFile = installAuthRecordingShim();
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;
    process.env['ANTHROPIC_API_KEY'] = 'anthropic-canary';
    process.env['OPENAI_API_KEY'] = 'openai-canary';
    const home = isolateHome();
    mkdirSync(join(home.dir, '.claude'), { recursive: true });
    writeFileSync(join(home.dir, '.claude', '.credentials.json'), '{"session":"stub"}\n', 'utf8');

    try {
      const planner = await createTrustedClaudeCodePlanner({});
      await planner.review('prompt', projectDir, { onOutput: () => {} });

      expect(readFileSync(envFile, 'utf8').trim()).toBe('|');
      const staged = join(
        sandboxRoot(projectDir, 'planner', 'claude-code'),
        'home',
        '.claude',
        '.credentials.json',
      );
      // The session channel reaches the child the way the platform allows: a
      // read-only snapshot where the credential is a file, the host account
      // where it is an OS keychain item and nothing can be copied.
      expect(existsSync(staged)).toBe(
        cliAuthChannelHostStateAccess(defaultCliAuthChannel('claude-code')) === 'bridged-files',
      );
    } finally {
      home.restore();
    }
  });

  // Claude Code 2.1.284 answers `--resume` of a session it no longer has with exactly this
  // (captured live 2026-09-29): an error result on stdout, the same line on stderr, exit 1.
  it('drops an expired session and fails the call, so the next call starts a fresh one', async () => {
    const argvLog = join(shimDir, 'argv-log.txt');
    const expiredLine = 'No conversation found with session ID: sess-old';
    const shimPath = join(shimDir, 'claude');
    writeFileSync(
      shimPath,
      [
        '#!/bin/bash',
        'cat > /dev/null',
        `printf '%s ' "$@" >> '${argvLog}'`,
        `printf '\\n' >> '${argvLog}'`,
        'if printf \'%s\\n\' "$@" | grep -q "^--resume$"; then',
        `  printf '%s\\n' '${JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true, num_turns: 0, session_id: 'sess-old', errors: [expiredLine] })}'`,
        `  printf '%s\\n' '${expiredLine}' >&2`,
        '  exit 1',
        'fi',
        `printf '%s\\n' '${JSON.stringify({ type: 'result', session_id: 'sess-new', result: '# Research\nbody' }).replace(/'/g, "'\\''")}'`,
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(shimPath, 0o755);
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;
    const expiredSessionIds: string[] = [];
    const reportedSessionIds: string[] = [];
    const planner = await createTrustedClaudeCodePlanner({
      initialSessionId: 'sess-old',
    });
    const callbacks = {
      onOutput: () => {},
      onSessionId: (sessionId: string) => reportedSessionIds.push(sessionId),
      onSessionExpired: (sessionId: string) => expiredSessionIds.push(sessionId),
    };

    await expect(
      callPlanner(planner, { prompt: 'expired', projectDir, callbacks }),
    ).rejects.toThrow(expiredLine);
    expect(expiredSessionIds).toEqual(['sess-old']);
    expect(readFileSync(argvLog, 'utf8').trim().split('\n')).toHaveLength(1);

    const rerun = await callPlanner(planner, {
      prompt: 'rerun',
      projectDir,
      callbacks,
    });

    expect(rerun.text).toBe('# Research\nbody');
    const [expired, fresh] = readFileSync(argvLog, 'utf8').trim().split('\n');
    expect(expired).toContain('--resume sess-old');
    expect(fresh).not.toContain('--resume');
    expect(reportedSessionIds).toEqual(['sess-new']);
  });

  it('drops a session the tool refused as too long, so the next call starts a fresh one', async () => {
    const argvLog = join(shimDir, 'argv-log.txt');
    const shimPath = join(shimDir, 'claude');
    writeFileSync(
      shimPath,
      [
        '#!/bin/bash',
        'cat > /dev/null',
        `printf '%s ' "$@" >> '${argvLog}'`,
        `printf '\\n' >> '${argvLog}'`,
        'if printf \'%s\\n\' "$@" | grep -q "^--resume$"; then',
        `  printf '%s\\n' '${JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'Prompt is too long', session_id: 'sess-old' })}'`,
        '  exit 1',
        'fi',
        `printf '%s\\n' '${JSON.stringify({ type: 'result', session_id: 'sess-new', result: 'fresh' })}'`,
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(shimPath, 0o755);
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;
    const planner = await createTrustedClaudeCodePlanner({
      initialSessionId: 'sess-old',
    });
    const callbacks = { onOutput: () => {} };

    await expect(
      callPlanner(planner, { prompt: 'refused', projectDir, callbacks }),
    ).rejects.toMatchObject({ data: { error: { code: 'input-too-large' } } });
    const rerun = await callPlanner(planner, { prompt: 'rerun', projectDir, callbacks });

    expect(rerun.text).toBe('fresh');
    const [refused, fresh] = readFileSync(argvLog, 'utf8').trim().split('\n');
    expect(refused).toContain('--resume sess-old');
    expect(fresh).not.toContain('--resume');
  });

  it.each([false, true])('quarantines mismatched resume (init=%s)', async (withInit) => {
    const argvLog = join(shimDir, 'argv-log.txt');
    const shimPath = join(shimDir, 'claude');
    writeFileSync(
      shimPath,
      [
        '#!/bin/bash',
        'cat >/dev/null',
        `printf '%s ' "$@" >> '${argvLog}'`,
        `printf '\\n' >> '${argvLog}'`,
        ...(withInit
          ? [
              `printf '%s\\n' '${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-new-unexpected' })}'`,
            ]
          : []),
        `printf '%s\\n' '${JSON.stringify({ type: 'result', session_id: 'sess-new-unexpected', result: 'stale resumed output' }).replace(/'/g, "'\\''")}'`,
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(shimPath, 0o755);
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;

    const events: RunnerCallEvent[] = [];
    const reportedSessionIds: string[] = [];
    const expiredSessionIds: string[] = [];
    const output: string[] = [];
    const planner = await createTrustedClaudeCodePlanner({
      initialSessionId: 'sess-old',
    });

    await expect(
      callPlanner(planner, {
        prompt: 'mismatch',
        projectDir,
        callbacks: {
          onOutput: (chunk) => output.push(chunk),
          onSessionId: (sessionId) => reportedSessionIds.push(sessionId),
          onSessionExpired: (sessionId) => expiredSessionIds.push(sessionId),
          onCallEvent: (event) => events.push(event),
        },
      }),
    ).rejects.toMatchObject({ kind: 'session-resume-mismatch' });

    expect(expiredSessionIds).toEqual(['sess-old']);
    expect(reportedSessionIds).toEqual([]);
    expect(output.join('\n')).not.toContain('stale resumed output');
    expect(JSON.stringify(events)).not.toContain('sess-new-unexpected');
    expect(readFileSync(argvLog, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it.each([
    {
      failure: 'mismatched init',
      init: 'unexpected',
      returned: 'unexpected',
      detail: null,
      keep: false,
    },
    {
      failure: 'result-only mismatch',
      init: null,
      returned: 'unexpected',
      detail: null,
      keep: false,
    },
    {
      failure: 'pre-confirmation expiry',
      init: null,
      returned: 'sess-old',
      detail: 'session not found',
      keep: false,
    },
    {
      failure: 'confirmed mismatch',
      init: 'sess-old',
      returned: 'unexpected',
      detail: null,
      keep: true,
    },
    {
      failure: 'confirmed expiry',
      init: 'sess-old',
      returned: 'sess-old',
      detail: 'session not found',
      keep: true,
    },
    {
      failure: 'input-size refusal',
      init: 'sess-old',
      returned: 'sess-old',
      detail: 'Prompt is too long',
      keep: false,
    },
  ])(
    'reports the write and handles the thread after $failure',
    async ({ init, returned, detail, keep }) => {
      const argvLog = join(shimDir, 'mutation-resume-argv');
      const shim = join(shimDir, 'claude');
      writeFileSync(
        shim,
        `#!${process.execPath}
const fs = require('node:fs');
fs.readFileSync(0);
const log = ${JSON.stringify(argvLog)};
const first = !fs.existsSync(log);
const args = process.argv.slice(2);
const resumed = args.includes('--resume');
fs.appendFileSync(log, JSON.stringify(args) + '\\n');
const emit = frame => console.log(JSON.stringify(frame));
if (first) {
  fs.writeFileSync('changed.txt', 'edited');
  const init = ${JSON.stringify(init)};
  if (init !== null) emit({type:'system', subtype:'init', session_id:init});
  emit({type:'result', session_id:${JSON.stringify(returned)}, result:${JSON.stringify(detail ?? 'stale resumed output')}, is_error:${detail !== null}});
  if (${detail !== null}) process.exitCode = 1;
} else {
  emit({type:'result', result:'clean answer', session_id:resumed ? 'sess-old' : 'sess-fresh'});
}
`,
      );
      chmodSync(shim, 0o755);
      process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;
      const planner = await createTrustedClaudeCodePlanner({ initialSessionId: 'sess-old' });
      const expired: string[] = [];
      const captured: string[] = [];
      const output: string[] = [];
      const events: RunnerCallEvent[] = [];
      const callbacks = {
        onOutput: (text: string) => output.push(text),
        onSessionExpired: (id: string) => expired.push(id),
        onSessionId: (id: string) => captured.push(id),
        onCallEvent: (event: RunnerCallEvent) => events.push(event),
      };
      await expect(
        callPlanner(planner, { prompt: 'resume', projectDir, callbacks }),
      ).rejects.toMatchObject(mutationFailure('changed.txt'));
      if (init !== 'sess-old') {
        expect(output).toEqual([]);
        expect(events.filter((event) => event.type !== 'call_heartbeat')).toEqual([]);
      }
      expect(expired).toEqual(keep ? [] : ['sess-old']);
      expect(await callPlanner(planner, { prompt: 'retry', projectDir, callbacks })).toMatchObject({
        text: 'clean answer',
      });
      const [first, retry] = readFileSync(argvLog, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(first).toEqual(expect.arrayContaining(['--resume', 'sess-old']));
      expect(retry.includes('--resume')).toBe(keep);
      expect(captured.at(-1)).toBe(keep ? 'sess-old' : 'sess-fresh');
    },
  );

  it('captures the native session id as it streams, so the next call resumes a failed one', async () => {
    const tasksMarkdown = `---
id: T001
title: Claude stream capture task
action: create
file: src/claude-stream.ts
depends_on: []
---

### Description
Create the stream capture file.

### Tests
- second call resumes the captured thread
`;
    const argvLog = join(shimDir, 'argv-log.txt');
    const shimPath = join(shimDir, 'claude');
    writeFileSync(
      shimPath,
      [
        '#!/bin/bash',
        'cat >/dev/null',
        `printf '%s ' "$@" >> '${argvLog}'`,
        `printf '\\n' >> '${argvLog}'`,
        'if printf \'%s\\n\' "$@" | grep -q "^--resume$"; then',
        `  printf '%s\\n' '${JSON.stringify({ type: 'result', session_id: 'sess-stream', result: tasksMarkdown }).replace(/'/g, "'\\''")}'`,
        '  exit 0',
        'fi',
        `printf '%s\\n' '${JSON.stringify({ type: 'system', subtype: 'init', session_id: 'sess-stream' }).replace(/'/g, "'\\''")}'`,
        'exit 1',
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(shimPath, 0o755);
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;

    const planner = await createTrustedClaudeCodePlanner({});
    await expect(
      callPlanner(planner, {
        prompt: 'first call dies after the id',
        projectDir,
        callbacks: { onOutput: () => {} },
      }),
    ).rejects.toBeDefined();

    await callPlanner(planner, {
      prompt: 'second call',
      projectDir,
      callbacks: { onOutput: () => {} },
    });

    const calls = readFileSync(argvLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.trim().split(' '));
    expect(calls).toHaveLength(2);
    expect(calls[0] ?? []).not.toContain('--resume');
    const secondArgs = calls[1] ?? [];
    expect(secondArgs.slice(secondArgs.indexOf('--resume'))).toEqual(['--resume', 'sess-stream']);
  });

  it('never re-sends a consumed session id: the second consecutive planner call resumes it', async () => {
    const tasksMarkdown = `---
id: T001
title: Claude retry task
action: create
file: src/claude-retry.ts
depends_on: []
---

### Description
Create the Claude retry file.

### Tests
- retry call executes
`;
    const argvLog = join(shimDir, 'argv-log.txt');
    const shimPath = join(shimDir, 'claude');
    writeFileSync(
      shimPath,
      [
        '#!/bin/bash',
        'cat >/dev/null',
        `printf '%s ' "$@" >> '${argvLog}'`,
        `printf '\\n' >> '${argvLog}'`,
        `printf '%s\\n' '${JSON.stringify({ type: 'result', session_id: 'sess-1', result: tasksMarkdown }).replace(/'/g, "'\\''")}'`,
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(shimPath, 0o755);
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;

    const planner = await createTrustedClaudeCodePlanner({});
    await callPlanner(planner, {
      prompt: 'first call',
      projectDir,
      callbacks: { onOutput: () => {} },
    });
    await callPlanner(planner, {
      prompt: 'retry call',
      projectDir,
      callbacks: { onOutput: () => {} },
    });

    const calls = readFileSync(argvLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => line.trim().split(' '));
    expect(calls).toHaveLength(2);
    const firstArgs = calls[0] ?? [];
    const secondArgs = calls[1] ?? [];
    expect(firstArgs).not.toContain('--session-id');
    expect(firstArgs).not.toContain('--resume');
    expect(secondArgs).not.toContain('--session-id');
    expect(secondArgs.slice(secondArgs.indexOf('--resume'))).toEqual(['--resume', 'sess-1']);
  });

  it.each(['default', 'sonnet'])(
    'Claude starts and resumes a prepared %s seat with the configured model selection',
    async (model) => {
      createTestGitRepo(projectDir, { 'README.md': 'Fixture project' });
      const home = isolateHome();
      onTestFinished(home.restore);
      const claudeHome = join(home.dir, '.claude');
      vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome);
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      mkdirSync(claudeHome);
      writeFileSync(join(claudeHome, 'settings.json'), '{"model":"opus"}');
      writeFileSync(join(claudeHome, '.credentials.json'), '{"session":"stub"}');
      onTestFinished(activateSafeCliShimPath(shimDir));
      const invocationLog = join(shimDir, 'claude-argv.jsonl');
      writeFakeNodeCli(
        shimDir,
        'claude',
        `const { appendFileSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') return console.log('claude ${CLI_TOOL_CATALOG['claude-code'].compatibility.testedVersion}');
if (args.join(' ') === 'auth status') return console.log('{"loggedIn":true}');
if (args.includes('--help')) return;
readFileSync(0);
appendFileSync(${JSON.stringify(invocationLog)}, JSON.stringify(args) + '\\n');
console.log(JSON.stringify({ type: 'result', result: 'ok', session_id: 'claude-thread' }));`,
      );
      const config = makeConfig({ planner: { kind: 'cli', tool: 'claude-code', model } });
      writeConfig(projectDir, config);
      const outcome = await prepareExecution({
        projectDir,
        feature: 'Select the model',
        effectiveConfig: config,
        configWarnings: [],
        signal: new AbortController().signal,
        policy: {
          purpose: 'spec',
          interaction: 'headless',
          unverifiedAuth: 'denied',
          allowRepoRunners: false,
          allowHooks: false,
        },
      });
      if (outcome.kind !== 'prepared') throw new Error(JSON.stringify(outcome));
      const planner = createClaudeCodePlanner({
        model: outcome.execution.config.planner.model,
        cliSeat: outcome.execution.cliSeats.seat({ role: 'planner' }),
      });

      for (const prompt of ['first', 'follow-up']) {
        await callPlanner(planner, { projectDir, prompt, callbacks: { onOutput: () => {} } });
      }

      const calls: string[][] = readFileSync(invocationLog, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(calls).toHaveLength(2);
      for (const args of calls) {
        expect(
          args.slice(args.indexOf('--permission-mode'), args.indexOf('--permission-mode') + 4),
        ).toEqual(['--permission-mode', 'plan', '--disallowedTools', 'AskUserQuestion']);
        if (model === 'default') expect(args).not.toContain('--model');
        else expect(args[args.indexOf('--model') + 1]).toBe(model);
      }
      expect(calls[0]).not.toContain('--resume');
      expect(calls[1]).toEqual(expect.arrayContaining(['--resume', 'claude-thread']));
    },
  );

  it('suppresses native injection events when Claude returns a different session id', async () => {
    const shimPath = join(shimDir, 'claude');
    writeFileSync(
      shimPath,
      [
        '#!/bin/bash',
        'cat >/dev/null',
        `printf '%s\\n' '${JSON.stringify({ type: 'result', session_id: 'sess-new-unexpected', result: 'stale injected output' }).replace(/'/g, "'\\''")}'`,
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(shimPath, 0o755);
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;

    const events: RunnerCallEvent[] = [];
    const planner = await createTrustedClaudeCodePlanner({
      initialSessionId: 'sess-old',
    });

    await expect(
      planner.injectUserTurn?.({
        text: 'continue',
        projectDir,
        callbacks: {
          onCallEvent: (event) => events.push(event),
        },
      }),
    ).rejects.toMatchObject({
      kind: 'session-resume-mismatch',
      data: { expectedId: 'sess-old', actualId: 'sess-new-unexpected' },
    });

    expect(events).toEqual([]);
  });

  it('reports a user turn not ready without spawning while no native session exists', async () => {
    const marker = join(shimDir, 'spawned');
    const shimPath = join(shimDir, 'claude');
    writeFileSync(shimPath, ['#!/bin/bash', `touch '${marker}'`, ''].join('\n'), 'utf8');
    chmodSync(shimPath, 0o755);
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;

    const events: RunnerCallEvent[] = [];
    const planner = await createTrustedClaudeCodePlanner({});

    await expect(
      planner.injectUserTurn?.({
        text: 'use JWT instead',
        projectDir,
        callbacks: { onCallEvent: (event) => events.push(event) },
      }),
    ).resolves.toEqual({ status: 'not-delivered', reason: 'not-ready' });

    expect(existsSync(marker)).toBe(false);
    expect(events).toEqual([]);
  });

  it('reports a native user turn delivered even when Claude returns no usage', async () => {
    writeCommandShim({
      dir: shimDir,
      command: 'claude',
      lines: [JSON.stringify({ type: 'result', session_id: 'sess-old', result: 'noted' })],
    });
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;

    const planner = await createTrustedClaudeCodePlanner({
      initialSessionId: 'sess-old',
    });

    await expect(planner.injectUserTurn?.({ text: 'continue', projectDir })).resolves.toEqual({
      status: 'delivered',
    });
  });

  it('delivers the selected image in an injected planner turn', async () => {
    const path = join(projectDir, 'layout.png');
    const captured = join(shimDir, 'stdin.jsonl');
    writeFileSync(path, TUI_SHOTS_PNG);
    const shimPath = join(shimDir, 'claude');
    writeFileSync(
      shimPath,
      [
        '#!/bin/bash',
        `cat > '${captured}'`,
        `printf '%s\n' '${JSON.stringify({ type: 'result', session_id: 'sess-old', result: 'noted' })}'`,
        '',
      ].join('\n'),
    );
    chmodSync(shimPath, 0o755);
    process.env.PATH = `${shimDir}:${originalPath ?? ''}`;
    const planner = await createTrustedClaudeCodePlanner({ initialSessionId: 'sess-old' });
    const text = 'Use [image:layout].';
    await expect(
      planner.injectUserTurn?.({
        text,
        projectDir,
        images: [
          {
            id: 'layout',
            kind: 'image',
            path,
            mimeType: 'image/png',
            sizeBytes: TUI_SHOTS_PNG.length,
          },
        ],
      }),
    ).resolves.toMatchObject({ status: 'delivered' });
    expect(JSON.parse(readFileSync(captured, 'utf8'))).toMatchObject({
      message: {
        content: [
          {
            type: 'text',
            text:
              text +
              '\n\nImages referenced above, in attachment order:\n[image:layout] = attached image 1',
          },
          {
            type: 'image',
            source: { media_type: 'image/png', data: TUI_SHOTS_PNG.toString('base64') },
          },
        ],
      },
    });
  });

  it('halts a call past its timeout on the tool and the deadline', async () => {
    writeCommandShim({ dir: shimDir, command: 'claude', lines: [], sleepSeconds: 5 });
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;
    const planner = await createTrustedClaudeCodePlanner({
      timeout: 1_000,
    });

    const err = await callPlanner(planner, {
      prompt: 'plan a change',
      projectDir,
      callbacks: { onOutput: () => {} },
    }).catch((caught: unknown) => caught);

    const diagnosis = diagnosePlannerCallFailure({
      err,
      label: 'Planning failed',
      runner: { kind: 'cli', tool: 'claude-code' },
      seat: 'plan',
    });
    expect(diagnosis.message).toBe('Planning failed: Claude Code CLI timed out after 1s');
    // The deadline is SPLITBRIEF's own words: the halt quotes nothing as the tool's.
    expect(diagnosis.details).toEqual([]);
  });

  it('threads a configured idleWarnMs override into the spawn', async () => {
    writeCommandShim({
      dir: shimDir,
      command: 'claude',
      lines: [JSON.stringify({ type: 'result', result: 'slow response' })],
      sleepSeconds: 0.15,
    });
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;

    const events: RunnerCallEvent[] = [];
    const planner = await createTrustedClaudeCodePlanner({
      idleWarnMs: 30,
    });

    const result = await planner.review('prompt', projectDir, {
      onOutput: () => {},
      onCallEvent: (event) => events.push(event),
    });

    expect(result.text).toContain('slow response');
    const stalled = events.find((event) => event.type === 'call_stalled');
    expect(stalled).toMatchObject({ type: 'call_stalled', silentMs: expect.any(Number) });
  });

  it('keeps only the terminal result content when the final response diverges from partials', async () => {
    writeCommandShim({
      dir: shimDir,
      command: 'claude',
      lines: [
        JSON.stringify({
          type: 'stream_event',
          event: {
            type: 'content_block_delta',
            delta: { type: 'text_delta', text: 'PARTIAL DIVERGENT CONTENT' },
          },
        }),
        JSON.stringify({
          type: 'result',
          result: 'FINAL RESULT ONLY',
        }),
      ],
    });
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;

    const planner = await createTrustedClaudeCodePlanner({});
    const result = await planner.review('prompt', projectDir, { onOutput: () => {} });

    // REQ-013: only the authoritative final assistant response is content; the
    // divergent partial is evidence at most and never joins the Brief.
    expect(result.text).toBe('FINAL RESULT ONLY');
  });

  it('delivers instructions through the admitted stdin prompt, never through argv', async () => {
    const stdinFile = join(shimDir, 'stdin.txt');
    const argvFile = join(shimDir, 'argv.txt');
    const shimPath = join(shimDir, 'claude');
    writeFileSync(
      shimPath,
      [
        '#!/bin/bash',
        `cat > '${stdinFile}'`,
        `printf '%s\\n' "$@" > '${argvFile}'`,
        `printf '%s\\n' '${JSON.stringify({ type: 'result', result: 'ok' })}'`,
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(shimPath, 0o755);
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;

    const planner = await createTrustedClaudeCodePlanner({});
    await planner.review('REPO-INSTRUCTIONS-MARKER\n\nproceed', projectDir, {
      onOutput: () => {},
    });

    // The prompt is the sole instruction channel; the argv stays the admitted
    // vector and never carries instruction content.
    expect(readFileSync(stdinFile, 'utf8')).toContain('REPO-INSTRUCTIONS-MARKER');
    expect(readFileSync(argvFile, 'utf8')).not.toContain('REPO-INSTRUCTIONS-MARKER');
  });

  it('refuses a configured planner arg that adds a project root outside the invocation', async () => {
    const spawnedMarker = join(shimDir, 'spawned.txt');
    const shimPath = join(shimDir, 'claude');
    writeFileSync(
      shimPath,
      [
        '#!/bin/bash',
        `touch '${spawnedMarker}'`,
        `printf '%s\\n' '${JSON.stringify({ type: 'result', result: 'never reached' })}'`,
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(shimPath, 0o755);
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;
    const home = isolateHome();

    try {
      const planner = await createTrustedClaudeCodePlanner({
        args: ['--add-dir', '/srv/shared-context'],
      });

      // REQ-018: added roots are adapter-owned. The configured arg is rejected
      // before any process spawns, so the shim never runs.
      await expect(
        planner.review('prompt', projectDir, { onOutput: () => {} }),
      ).rejects.toMatchObject({
        kind: 'cli-argument-conflict',
        data: { conflicts: ['--add-dir'] },
      });
      expect(existsSync(spawnedMarker)).toBe(false);
    } finally {
      home.restore();
    }
  });

  it('refuses a configured planner arg that overrides the invocation SPLITBRIEF owns', async () => {
    writeCommandShim({
      dir: shimDir,
      command: 'claude',
      lines: [JSON.stringify({ type: 'result', result: 'never reached' })],
    });
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;
    const home = isolateHome();

    try {
      const planner = await createTrustedClaudeCodePlanner({
        args: ['--permission-mode', 'bypassPermissions'],
      });

      await expect(
        planner.review('prompt', projectDir, { onOutput: () => {} }),
      ).rejects.toMatchObject({
        kind: 'cli-argument-conflict',
        data: { conflicts: ['--permission-mode'] },
      });
    } finally {
      home.restore();
    }
  });
});

describe('Claude planner project mutations', () => {
  it('does not automatically retry one-shot REVIEW for an ECONNRESET filename', async () => {
    createTestGitRepo(projectDir);
    const sessionId = 'sess-review-mutation';
    ensureSessionDir(projectDir, sessionId);
    installMutationShim("printf 'written' > econnreset.txt");
    const reviewer = await createTrustedClaudeCodePlanner({});
    const { bus, events } = makeBusRecorder();

    await expect(
      runReviewerCall({
        prompt: 'review',
        schema: z.string(),
        jsonSchema: { type: 'string' },
        schemaName: 'review',
        projectDir,
        workspaceDir: projectDir,
        sessionId,
        bus,
        config: makeConfig({ reviewer: { kind: 'cli', tool: 'claude-code' } }),
        reviewer,
        state: createInitialState('review'),
      }),
    ).rejects.toMatchObject(mutationFailure('econnreset.txt'));

    expect(events.filter((event) => event.type === 'seat_retry')).toEqual([]);
  });

  const tracked = 'init.txt';
  const callbacks = { onOutput: () => {} };

  beforeEach(() => createTestGitRepo(projectDir));

  it.each([
    ['fresh PLAN', tracked],
    ['resumed PLAN', 'new.txt'],
    ['one-shot REVIEW', tracked],
    ['one-shot summary', 'new.txt'],
    ['injected turn', tracked],
  ] as const)('%s refuses a child-authored file change', async (path, file) => {
    const write = `printf 'from Claude\\n' > ${shellQuoteArg(file)}`;
    const turn = path === 'resumed PLAN' || path === 'injected turn';
    const marker = join(shimDir, 'write-on-next-turn');
    const argv = join(shimDir, 'argv.txt');
    installMutationShim(
      turn
        ? `if [ -f ${shellQuoteArg(marker)} ]; then
             ${write}
             printf '%s\\n' "$@" > ${shellQuoteArg(argv)}
           fi`
        : write,
    );
    const planner = await createTrustedClaudeCodePlanner({});
    const plan = () => callPlanner(planner, { projectDir, callbacks });
    if (turn) {
      await expect(plan()).resolves.toMatchObject({ nativeSessionId: 'sess-mutation' });
      writeFileSync(marker, '');
    }

    const invocation =
      path === 'one-shot REVIEW'
        ? planner.review('review', projectDir, callbacks)
        : path === 'one-shot summary'
          ? planner.summarize([{ role: 'user', text: 'summarize this' }], { projectDir })
          : path === 'injected turn'
            ? planner.injectUserTurn?.({ text: 'continue', projectDir })
            : plan();
    await expect(invocation).rejects.toMatchObject(mutationFailure(file));
    if (turn) expect(readFileSync(argv, 'utf8')).toContain('--resume\nsess-mutation\n');
    expect(readFileSync(join(projectDir, file), 'utf8')).toBe('from Claude\n');
  });

  it('a child that changes a file and then fails cannot return a usable answer', async () => {
    installMutationShim(`printf 'failed edit' > ${tracked}`, { fails: true });
    const planner = await createTrustedClaudeCodePlanner({});
    await expect(callPlanner(planner, { projectDir, callbacks })).rejects.toMatchObject({
      ...mutationFailure(tracked),
      cause: {
        kind: 'runner-call-failed',
        message: expect.stringContaining('Claude could not finish the call'),
      },
    });
    expect(readFileSync(join(projectDir, tracked), 'utf8')).toBe('failed edit');
  });

  it('a pre-existing dirty file is untouched', async () => {
    writeFileSync(join(projectDir, tracked), 'user edit');
    installMutationShim('');
    const planner = await createTrustedClaudeCodePlanner({});
    await expect(callPlanner(planner, { projectDir, callbacks })).resolves.toMatchObject({
      text: 'Claude answer',
    });
    expect(readFileSync(join(projectDir, tracked), 'utf8')).toBe('user edit');
  });

  it('an edit to an already dirty file is detected', async () => {
    writeFileSync(join(projectDir, tracked), 'user edit');
    installMutationShim(`printf 'Claude edit' > ${tracked}`);
    const planner = await createTrustedClaudeCodePlanner({});
    await expect(callPlanner(planner, { projectDir, callbacks })).rejects.toMatchObject(
      mutationFailure(tracked),
    );
    expect(readFileSync(join(projectDir, tracked), 'utf8')).toBe('Claude edit');
  });

  it("another run's recorded checkout write stays attributable to that run", async () => {
    const file = 'other-run.txt';
    const bytes = 'written by the other run';
    installMutationShim('');
    const planner = await createTrustedClaudeCodePlanner({});
    const recordWrite = vi.fn(() => {
      const writer = beginCheckoutWriter({ projectDir, sessionId: 'other-run' });
      writeFileSync(join(projectDir, file), bytes);
      chmodSync(join(projectDir, file), 0o644);
      writer.finish([
        [
          file,
          {
            before: ABSENT_CHECKOUT_ENTRY,
            after: fileCheckoutFingerprint(sha256Hex(bytes), 0o644),
            proven: true,
          },
        ],
      ]);
    });
    await expect(
      callPlanner(planner, {
        projectDir,
        callbacks: {
          ...callbacks,
          onCallEvent: (event) => {
            if (event.type === 'call_started') recordWrite();
          },
        },
      }),
    ).resolves.toMatchObject({ text: 'Claude answer' });
    expect(recordWrite).toHaveBeenCalledOnce();
    expect(readFileSync(join(projectDir, file), 'utf8')).toBe(bytes);
  });

  it('baseline failure starts no child', async () => {
    const marker = join(shimDir, 'spawned');
    installMutationShim(`touch ${shellQuoteArg(marker)}`);
    writeFileSync(join(projectDir, '.git', 'index'), 'corrupt index before dispatch');
    const planner = await createTrustedClaudeCodePlanner({});
    await expect(callPlanner(planner, { projectDir, callbacks })).rejects.toMatchObject({
      kind: 'git-command-failed',
      data: { intent: 'status --porcelain' },
      cause: expect.any(Error),
    });
    expect(existsSync(marker)).toBe(false);
  });

  it.each([false, true])(
    'comparison failure releases no plan (child failed: %s)',
    async (fails) => {
      const marker = join(shimDir, 'spawned');
      installMutationShim(
        `touch ${shellQuoteArg(marker)}\nprintf 'corrupt index after dispatch' > .git/index`,
        { fails },
      );
      const planner = await createTrustedClaudeCodePlanner({});
      const comparison = expect.objectContaining({
        kind: 'git-command-failed',
        data: expect.objectContaining({ intent: 'status --porcelain' }),
        cause: expect.any(Error),
      });
      await expect(callPlanner(planner, { projectDir, callbacks })).rejects.toMatchObject(
        fails
          ? {
              errors: [comparison, expect.objectContaining({ kind: 'runner-call-failed' })],
            }
          : comparison,
      );
      expect(existsSync(marker)).toBe(true);
    },
  );
});

describe('createClaudeCodePlanner on a versioned install', () => {
  it('answers from the admitted release after the PATH symlink moves to a new release', async () => {
    const cli = versionedCli({ root: shimDir, command: 'claude' });
    const release = (name: string) =>
      [
        '#!/bin/sh',
        'cat >/dev/null',
        `printf '%s\\n' ran >> '${join(shimDir, `${name}.ran`)}'`,
        `printf '%s\\n' '${JSON.stringify({ type: 'result', result: `answer from ${name}` })}'`,
        '',
      ].join('\n');
    cli.write('a', release('a'));
    cli.write('b', release('b'));
    cli.pointTo('a');
    process.env['PATH'] = `${cli.binDir}:${originalPath ?? ''}`;
    const planner = await createTrustedClaudeCodePlanner({});

    cli.pointTo('b');

    await expect(
      planner.review('prompt', projectDir, { onOutput: () => {} }),
    ).resolves.toMatchObject({ text: 'answer from a' });
    expect(readFileSync(join(shimDir, 'a.ran'), 'utf8')).toBe('ran\n');
    expect(existsSync(join(shimDir, 'b.ran'))).toBe(false);
  });
});

describe('confirmed Claude resume streaming', () => {
  it.each([
    { abort: false, injection: false },
    { abort: true, injection: false },
    { abort: false, injection: true },
  ])('streams before completion: $abort / $injection', async ({ abort, injection }) => {
    const gate = join(shimDir, 'released');
    const finished = join(shimDir, 'finished');
    const shim = join(shimDir, 'claude');
    const frames = [
      { type: 'system', subtype: 'init', session_id: 'sess-old' },
      {
        type: 'assistant',
        session_id: 'sess-old',
        message: { content: [{ type: 'text', text: 'Which module?' }] },
      },
    ];
    writeFileSync(
      shim,
      `#!${process.execPath}
const fs = require('node:fs');
fs.readFileSync(0);
${frames.map((frame) => `console.log(${JSON.stringify(JSON.stringify(frame))});`).join('\n')}
const deadline = setTimeout(() => process.exit(3), 3000);
const wait = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(gate)})) return;
  clearInterval(wait); clearTimeout(deadline);
  fs.writeFileSync(${JSON.stringify(finished)}, 'done');
  console.log(JSON.stringify({type:'result',session_id:'sess-old',result:'Which module?'}));
}, 10);
`,
    );
    chmodSync(shim, 0o755);
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;
    const planner = await createTrustedClaudeCodePlanner({
      initialSessionId: 'sess-old',
      model: 'sonnet',
      effort: 'high',
    });
    const controller = new AbortController();
    const events: RunnerCallEvent[] = [];
    const output: string[] = [];
    const release = (text: string) => {
      expect(existsSync(finished)).toBe(false);
      expect(events.some((event) => event.type === 'call_started')).toBe(true);
      output.push(text);
      if (abort)
        controller.abort(new DOMException('Planning interrupted by the user', 'AbortError'));
      else writeFileSync(gate, 'release');
    };
    const onCallEvent = (event: RunnerCallEvent) => {
      events.push(event);
      if (injection && event.type === 'call_text_delta' && event.channel === 'assistant')
        release(event.text);
    };
    if (injection) {
      expect(
        await planner.injectUserTurn?.({ text: 'answer', projectDir, callbacks: { onCallEvent } }),
      ).toMatchObject({ status: 'delivered' });
    } else {
      const result = callPlanner(planner, {
        prompt: 'refactor',
        projectDir,
        callbacks: {
          signal: controller.signal,
          onCallEvent,
          onOutput: release,
        },
      });
      if (abort)
        await expect(result).rejects.toMatchObject({
          name: 'AbortError',
          kind: 'runner-interrupted',
          message: 'Planning interrupted by the user',
        });
      else await result;
    }
    expect(output).toEqual(['Which module?']);
    expect(events.filter((event) => event.type === 'call_started')).toHaveLength(1);
    expect(
      events.every(
        (event) =>
          event.runnerName === 'claude' &&
          event.model === 'sonnet' &&
          event.axes?.join() === 'high',
      ),
    ).toBe(true);
  });

  it.each(['expired', 'mismatch'])(
    'does not retry a confirmed session after %s',
    async (failure) => {
      const shim = join(shimDir, 'claude');
      const frames = [
        { type: 'system', subtype: 'init', session_id: 'sess-old' },
        {
          type: 'result',
          session_id: failure === 'mismatch' ? 'sess-other' : 'sess-old',
          is_error: failure === 'expired',
          result: failure === 'expired' ? 'session not found' : 'Which module?',
        },
      ];
      writeFileSync(
        shim,
        `#!${process.execPath}\nrequire('node:fs').readFileSync(0);\n${frames.map((frame) => `console.log(${JSON.stringify(JSON.stringify(frame))});`).join('\n')}\n`,
      );
      chmodSync(shim, 0o755);
      process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;
      const planner = await createTrustedClaudeCodePlanner({
        initialSessionId: 'sess-old',
      });
      const events: RunnerCallEvent[] = [];
      await expect(
        callPlanner(planner, {
          prompt: 'refactor',
          projectDir,
          callbacks: {
            onOutput: () => {},
            onCallEvent: (event) => events.push(event),
          },
        }),
      ).rejects.toMatchObject({ kind: 'session-resume-failed' });
      expect(events.filter((event) => event.type === 'call_started')).toHaveLength(1);
      const injectionEvents: RunnerCallEvent[] = [];
      await expect(
        planner.injectUserTurn?.({
          text: 'continue',
          projectDir,
          callbacks: { onCallEvent: (event) => injectionEvents.push(event) },
        }),
      ).rejects.toMatchObject({ kind: 'session-resume-failed' });
      expect(injectionEvents.filter((event) => event.type === 'call_started')).toHaveLength(1);
    },
  );
});

const ClaudeProcessRecord = z.object({
  event: z.enum(['entry', 'exit']),
  args: z.array(z.string()),
  sessionId: z.string(),
  prompt: z.string(),
});

function controlledClaude() {
  const log = join(shimDir, 'calls.jsonl');
  const release = (prompt: string) => join(shimDir, `${prompt}-release`);
  writeFakeNodeCli(
    shimDir,
    'claude',
    `
const fs = require('node:fs');
const args = process.argv.slice(2);
const resume = args.indexOf('--resume');
const sessionId = resume === -1 ? 'fresh-session' : args[resume + 1];
const emit = (frame) => console.log(JSON.stringify(frame));
function run(prompt) {
  const record = (event) => fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ event, args, sessionId, prompt }) + '\\n');
  record('entry');
  process.on('exit', () => record('exit'));
  process.once('SIGTERM', () => process.exit(0));
  if (prompt === 'failure') {
    process.exitCode = 7;
    return;
  }
  if (prompt === 'expiry') {
    console.error('No conversation found with session ID: ' + sessionId);
    process.exitCode = 1;
    return;
  }
  const returnedId = prompt === 'mismatch' ? 'other-session' : sessionId;
  emit({ type: 'system', subtype: 'init', session_id: returnedId });
  const finish = () => emit({ type: 'result', session_id: returnedId, result: 'done' });
  if (prompt !== 'hold' && prompt !== 'hold next') {
    finish();
    return;
  }
  const timer = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(shimDir)} + '/' + prompt + '-release')) return;
    clearInterval(timer);
    finish();
  }, 10);
}
if (args.includes('--input-format')) {
  const lines = require('node:readline').createInterface({ input: process.stdin });
  lines.once('line', (line) => {
    lines.close();
    process.stdin.pause();
    run(JSON.parse(line).message.content);
  });
} else {
  run(fs.readFileSync(0, 'utf8'));
}
`,
  );
  const records = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => ClaudeProcessRecord.parse(JSON.parse(line)))
      : [];
  const gate = trustedShimGate({ dir: shimDir, tool: 'claude-code' });
  return {
    planner: (installedVersion = '2.1.295', initialSessionId = 'sess-old') =>
      createClaudeCodePlanner({
        cliSeat: admittedCliSeat({ ...gate, installedVersion }),
        initialSessionId,
        timeout: 10_000,
      }),
    entered: () => records().filter(({ event }) => event === 'entry'),
    release: (prompt = 'hold') => writeFileSync(release(prompt), ''),
    peak: (sessionId: string) => {
      let active = 0;
      let peak = 0;
      for (const record of records()) {
        if (record.sessionId !== sessionId) continue;
        active += record.event === 'entry' ? 1 : -1;
        peak = Math.max(peak, active);
      }
      return peak;
    },
  };
}

describe('Claude PLAN session ownership', () => {
  it.each([
    { version: '2.1.295', steerable: false },
    { version: '2.1.296', steerable: true },
  ])(
    'a live resumed PLAN call refuses a second native resume before steering attaches ($version)',
    async ({ version, steerable }) => {
      const claude = controlledClaude();
      const planner = claude.planner(version);
      const port = createSteeringPort();
      const steeringAttached = Promise.withResolvers<() => void>();
      let detached = false;
      const steering: SteeringPort = {
        current: port.current,
        attach(call) {
          steeringAttached.resolve(() => {
            if (!detached) port.attach(call);
          });
          return () => {
            detached = true;
          };
        },
      };
      const first = callPlanner(planner, {
        projectDir,
        prompt: 'hold',
        callbacks: { onOutput: () => {}, steering },
      });
      try {
        await expect.poll(claude.entered).toHaveLength(1);
        const firstArgs = claude.entered()[0]?.args ?? [];
        expect(firstArgs).toEqual(expect.arrayContaining(['--resume', 'sess-old']));
        expect(firstArgs.includes('--replay-user-messages')).toBe(steerable);
        expect(steering.current()).toBeNull();
        const outcome = await planner.injectUserTurn?.({ projectDir, text: 'second user turn' });
        expect({ outcome, peak: claude.peak('sess-old'), calls: claude.entered() }).toEqual({
          outcome: { status: 'not-delivered', reason: 'not-ready' },
          peak: 1,
          calls: [expect.objectContaining({ prompt: 'hold', sessionId: 'sess-old' })],
        });
        if (steerable) {
          const attach = await steeringAttached.promise;
          attach();
          expect(steering.current()?.role).toBe('planner');
        }
      } finally {
        claude.release();
        await first;
      }
      await expect(
        planner.injectUserTurn?.({ projectDir, text: 'turn between PLAN calls' }),
      ).resolves.toEqual({ status: 'delivered' });
      expect(claude.peak('sess-old')).toBe(1);
    },
  );

  it('claims the session before sandbox preparation finishes', async () => {
    const claude = controlledClaude();
    const planner = claude.planner();
    const env = Promise.withResolvers<NodeJS.ProcessEnv>();
    vi.spyOn(sandbox, 'createRunnerSandboxEnv').mockReturnValueOnce(env.promise);
    const first = callPlanner(planner, { projectDir, callbacks: { onOutput: () => {} } });
    try {
      await expect(
        planner.injectUserTurn?.({ projectDir, text: 'sent during preparation' }),
      ).resolves.toEqual({ status: 'not-delivered', reason: 'not-ready' });
      expect(claude.entered()).toEqual([]);
    } finally {
      env.resolve(process.env);
      await first;
    }
  });

  it('a deferred PLAN offer on a busy session stays pending for the next prompt', async () => {
    const dirs: string[] = [];
    const ref = setupProject(dirs);
    const correction = attachedMessage(ref.projectDir);
    const claude = controlledClaude();
    const planner = claude.planner();
    const serialize = createWriteSequencer();
    const steering = createSteeringPort();
    const send = vi.fn(async () => 'deferred' as const);
    steering.attach({ role: 'planner', callId: 'deferred-plan', taskId: null, send });
    const { bus, events } = makeBusRecorder();
    let state = makeResearchingState();
    const submit = createQueueHandler({
      ...ref,
      config: makeConfig(),
      planner,
      bus,
      steering,
      serialize,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
    });
    const first = callPlanner(planner, {
      projectDir: ref.projectDir,
      prompt: 'hold',
      callbacks: { onOutput: () => {} },
    });
    try {
      try {
        await expect.poll(claude.entered).toHaveLength(1);
        await expect(submit(correction, state.phase)).resolves.toMatchObject({
          status: 'accepted',
        });
        await settleMidCallDeliveries(ref);
        await serialize(() => {});

        const queued = loadState(ref)?.messageQueue[0];
        if (queued === undefined) throw new Error('Expected a persisted PLAN message');
        expect(send).toHaveBeenCalledOnce();
        expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: queued.id }));
        expect({
          peak: claude.peak('sess-old'),
          calls: claude.entered().map(({ prompt }) => prompt),
          delivered: events.filter(
            ({ type }) => type === 'message_injected_native' || type === 'queue_drained',
          ),
          queued,
        }).toEqual({
          peak: 1,
          calls: ['hold'],
          delivered: [],
          queued: expect.objectContaining({
            ...correction,
            deliveredViaNative: false,
            nativeDeliveryState: 'pending',
          }),
        });
      } finally {
        claude.release();
        await first;
      }
      const cold = loadState(ref);
      if (cold === null) throw new Error('Expected persisted run state');
      const next = await drainAndFormat(ref.projectDir, ref.sessionId, cold, bus);
      expect(next.messages.map(({ id }) => id)).toEqual([cold.messageQueue[0]?.id]);
      expect(next.prefix).toContain(correction.text);
      await callPlanner(planner, {
        projectDir: ref.projectDir,
        prompt: next.prefix,
        callbacks: { onOutput: () => {} },
      });
      expect(claude.entered().map(({ prompt }) => prompt)).toEqual(['hold', next.prefix]);
      expect(claude.peak('sess-old')).toBe(1);
      expect(
        (await drainAndFormat(ref.projectDir, ref.sessionId, next.state, bus)).messages,
      ).toEqual([]);
      expect(loadState(ref)?.messageQueue[0]?.drainedAt).toBeDefined();
      expect(events.filter(({ type }) => type === 'queue_drained')).toHaveLength(1);
    } finally {
      for (const dir of dirs) cleanupTempDir(dir);
    }
  });

  it.each(['native', 'regular'] as const)(
    'a waiting PLAN call can stop while a $0 owner keeps the session',
    async (owner) => {
      const claude = controlledClaude();
      const planner = claude.planner();
      const controller = new AbortController();
      const racing = new AbortController();
      const reason = new Error('steer the waiting call');
      const onCallEvent: NonNullable<PlannerCallEventCallbacks['onCallEvent']> = (event) => {
        if (event.type === 'call_completed') queueMicrotask(() => racing.abort(reason));
      };
      const regular = (prompt: string, signal?: AbortSignal) =>
        callPlanner(planner, { projectDir, prompt, callbacks: { onOutput: () => {}, signal } });
      const first =
        owner === 'native'
          ? planner.injectUserTurn?.({ projectDir, text: 'hold', callbacks: { onCallEvent } })
          : callPlanner(planner, {
              projectDir,
              prompt: 'hold',
              callbacks: { onOutput: () => {}, onCallEvent },
            });
      const calls: (Promise<unknown> | undefined)[] = [first];
      const outcome = (call: Promise<unknown>) => {
        let rejection: unknown;
        calls.push(
          call.catch((err: unknown) => {
            rejection = err;
          }),
        );
        return () => rejection;
      };
      try {
        await expect.poll(claude.entered).toHaveLength(1);
        calls.push(regular('hold next'));
        const after = regular('later regular turn', new AbortController().signal);
        calls.push(after);
        const atRelease = outcome(regular('cancelled at release', racing.signal));
        const preAborted = outcome(regular('already cancelled', AbortSignal.abort(reason)));
        const inWait = outcome(regular('cancelled while waiting', controller.signal));
        controller.abort(reason);
        await setImmediate();
        expect({ preAborted: preAborted(), inWait: inWait() }).toEqual({
          preAborted: reason,
          inWait: reason,
        });
        await expect(
          planner.injectUserTurn?.({ projectDir, text: 'native while first owns session' }),
        ).resolves.toEqual({ status: 'not-delivered', reason: 'not-ready' });
        expect(claude.entered().map(({ prompt }) => prompt)).toEqual(['hold']);

        claude.release();
        await first;
        await expect.poll(claude.entered).toHaveLength(2);
        expect(atRelease()).toBe(reason);
        await expect(
          planner.injectUserTurn?.({ projectDir, text: 'native while second owns session' }),
        ).resolves.toEqual({ status: 'not-delivered', reason: 'not-ready' });
        claude.release('hold next');
        await expect(after).resolves.toMatchObject({ text: 'done' });
        expect(claude.entered()).toMatchObject(
          ['hold', 'hold next', 'later regular turn'].map((prompt) => ({
            prompt,
            sessionId: 'sess-old',
            args: expect.arrayContaining(['--resume', 'sess-old']),
          })),
        );
        expect(claude.peak('sess-old')).toBe(1);
      } finally {
        claude.release();
        claude.release('hold next');
        await Promise.allSettled(calls);
      }
    },
  );

  it('accepts a new PLAN call after an idle call is cancelled', async () => {
    const claude = controlledClaude();
    const planner = claude.planner();
    const reason = new Error('cancelled before admission');
    await expect(
      callPlanner(planner, {
        projectDir,
        callbacks: { onOutput: () => {}, signal: AbortSignal.abort(reason) },
      }),
    ).rejects.toBe(reason);
    await expect(
      callPlanner(planner, { projectDir, callbacks: { onOutput: () => {} } }),
    ).resolves.toMatchObject({ text: 'done' });
    expect(claude.entered().map(({ prompt }) => prompt)).toEqual(['test-feature']);
  });

  it('idle supported PLAN resumes Claude once for a queued turn', async () => {
    const dirs: string[] = [];
    try {
      const ref = setupProject(dirs);
      const claude = controlledClaude();
      const planner = claude.planner();
      const text = 'please continue';
      const message = {
        ...plainUserMessage(text),
        id: 'msg-1',
        queuedAt: new Date().toISOString(),
        phase: 'researching',
        deliveredViaNative: false,
        nativeDeliveryState: 'pending',
      } satisfies QueuedMessage;
      let state: ReturnType<typeof makeResearchingState> = {
        ...makeResearchingState(),
        messageQueue: [message],
      };
      saveState(ref, state);
      const { bus } = makeBusRecorder();
      const dispatch = () =>
        dispatchNativeInjection({
          ...ref,
          message,
          planner,
          bus,
          getState: () => state,
          setState: (next) => {
            state = next;
          },
        });
      await expect(dispatch()).resolves.toEqual({ status: 'delivered' });
      await expect(dispatch()).resolves.toEqual({
        status: 'not-delivered',
        reason: 'already-owned',
      });
      expect(claude.entered()).toMatchObject([
        {
          args: expect.arrayContaining(['--resume', 'sess-old']),
          prompt: text,
          sessionId: 'sess-old',
        },
      ]);
    } finally {
      for (const dir of dirs) cleanupTempDir(dir);
    }
  });

  it('a different planner session remains independent', async () => {
    const claude = controlledClaude();
    const planner = claude.planner();
    const other = claude.planner('2.1.295', 'sess-independent');
    const first = planner.injectUserTurn?.({ projectDir, text: 'hold' });
    try {
      await expect.poll(claude.entered).toHaveLength(1);
      await expect(other.injectUserTurn?.({ projectDir, text: 'other turn' })).resolves.toEqual({
        status: 'delivered',
      });
      await expect(
        planner.review('one-shot review', projectDir, { onOutput: () => {} }),
      ).resolves.toEqual({
        text: 'done',
      });
      expect(claude.entered()).toMatchObject([
        { prompt: 'hold', sessionId: 'sess-old' },
        { prompt: 'other turn', sessionId: 'sess-independent' },
        { prompt: 'one-shot review', args: expect.not.arrayContaining(['--resume']) },
      ]);
    } finally {
      claude.release();
      await first;
    }
  });

  it.each([
    { failure: 'failure', error: { kind: 'runner-call-failed' } },
    { failure: 'abort', error: { name: 'AbortError' } },
    { failure: 'expiry', error: { kind: 'session-resume-expired' } },
    { failure: 'mismatch', error: { kind: 'session-resume-mismatch' } },
    { failure: 'throw', error: { message: 'sandbox preparation failed' } },
  ])('$failure releases session ownership', async ({ failure, error }) => {
    const claude = controlledClaude();
    const planner = claude.planner();
    const controller = new AbortController();
    if (failure === 'throw') {
      vi.spyOn(sandbox, 'createRunnerSandboxEnv').mockRejectedValueOnce(
        new Error('sandbox preparation failed'),
      );
    }
    const failed = planner.injectUserTurn?.({
      projectDir,
      text: failure === 'abort' ? 'hold' : failure,
      signal: controller.signal,
    });
    const rejected = expect(failed).rejects.toMatchObject(error);
    if (failure === 'abort') {
      try {
        await expect.poll(claude.entered).toHaveLength(1);
      } finally {
        controller.abort();
        await rejected;
      }
    } else {
      await rejected;
    }

    await expect(planner.injectUserTurn?.({ projectDir, text: 'after failure' })).resolves.toEqual({
      status: 'delivered',
    });
    expect(claude.entered().map(({ prompt }) => prompt)).toEqual(
      failure === 'throw'
        ? ['after failure']
        : [failure === 'abort' ? 'hold' : failure, 'after failure'],
    );
  });
});

describe('createClaudeCodePlanner typed calls', () => {
  // A planner call runs on its planning stream; a review call is the one-shot path.
  it.each(['planner', 'reviewer'] as const)(
    'passes an inline JSON schema to a typed %s call and returns the structured answer',
    async (seat) => {
      const argvFile = join(shimDir, 'argv.txt');
      const shimPath = join(shimDir, 'claude');
      writeFileSync(
        shimPath,
        [
          '#!/bin/bash',
          'cat >/dev/null',
          `printf '%s\\n' "$@" > '${argvFile}'`,
          `printf '%s\\n' '${JSON.stringify({
            type: 'result',
            is_error: false,
            result: '',
            session_id: 's-9',
            structured_output: { answer: 'y', count: 2 },
          })}'`,
          '',
        ].join('\n'),
        'utf8',
      );
      chmodSync(shimPath, 0o755);
      process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;

      const planner = await createTrustedClaudeCodePlanner({});
      const result = await planner
        .typedCall({ projectDir, callbacks: { onOutput: () => {} }, seat })
        .invoke({ prompt: 'q', schema: { json: { type: 'object' }, name: 'probe' } });

      const argv = readFileSync(argvFile, 'utf8').split('\n').slice(0, -1);
      expect(argv).toContain('--json-schema');
      const schemaIndex = argv.indexOf('--json-schema');
      expect(argv.slice(schemaIndex, schemaIndex + 2)).toEqual([
        '--json-schema',
        '{"type":"object"}',
      ]);
      if (result.status !== 'completed') throw new Error('expected a completed typed call');
      expect(result.structured).toEqual({ answer: 'y', count: 2 });
    },
  );

  it('reports native typed output for the Claude Code planner', async () => {
    writeCommandShim({ dir: shimDir, command: 'claude', lines: [] });
    process.env['PATH'] = `${shimDir}:${originalPath ?? ''}`;

    const planner = await createTrustedClaudeCodePlanner({});

    expect(
      planner.typedCall({ projectDir, callbacks: { onOutput: () => {} }, seat: 'planner' })
        .typedOutput,
    ).toBe('native');
  });
});
