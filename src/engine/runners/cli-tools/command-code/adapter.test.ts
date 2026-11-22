import { preparePrompt } from '../prompt-transport.js';
import type { Attachment } from '../../../../core/schemas/attachment.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { projectRunnerCallActivity } from '../../../calls/activity/project.js';

import type { EffortLevel } from '../../../../core/schemas/enums.js';
import { CLI_TOOL_CATALOG } from '../../../../core/runners/cli-tool/catalog.js';
import { COMMAND_CODE_CLI_ADMISSION_VERDICT } from '../../../../core/runners/cli-tool/builders.js';
import { contractSha256 } from '../../../../utils/contract-sha256.js';
import { CLI_PROMPT_SENTINEL } from '../sentinels.js';
import { UnregisteredCliCandidate } from '../../../../../scripts/conformance/cli/candidate-contract.js';
import type { CliProtocolEvent } from '../contract.js';
import { validateCliArgs } from '../validate-args.js';
import { commandCodeProtocolEvents } from './protocol.js';
import { CLI_CONFORMANCE_CANDIDATES } from '../../../../../scripts/conformance/cli/candidates/command-code.js';
import { commandCodeImplementerAdapter, commandCodePlannerAdapter } from './adapter.js';
import {
  COMMAND_CODE_PROTECTED_FLAGS,
  COMMAND_CODE_PROTECTED_SHORT_VALUE_FLAGS,
} from './adapter.js';

const NDJSON_FIXTURE = join(
  import.meta.dirname,
  '../../../../../testing/fixtures/command-code/json-result.txt',
);
const CONFORMANCE_RECORD = join(
  import.meta.dirname,
  '../../../../../testing/fixtures/command-code/conformance-record.json',
);
const STREAM_FIXTURE = join(
  import.meta.dirname,
  '../../../../../testing/fixtures/typed-output/command-code-1.88.0.jsonl',
);
const STREAM_PROJECT = '/Users/alice/Projects/app';

function plannerArgs(
  options: {
    model?: string | undefined;
    configuredArgs?: readonly string[];
    effort?: EffortLevel | undefined;
  } = {},
) {
  return commandCodePlannerAdapter.buildArgs({
    model: options.model,
    projectDir: '/project',
    configuredArgs: options.configuredArgs ?? [],
    sessionId: null,
    effort: options.effort,
  });
}

function implementerArgs(
  options: {
    model?: string | undefined;
    configuredArgs?: readonly string[];
    effort?: EffortLevel | undefined;
  } = {},
) {
  return commandCodeImplementerAdapter.buildArgs({
    model: options.model,
    projectDir: '/staged',
    configuredArgs: options.configuredArgs ?? [],
    effort: options.effort,
  });
}

function fixtureNdjsonLines(): readonly string[] {
  return readFileSync(NDJSON_FIXTURE, 'utf8')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{'));
}

function fixtureEvents() {
  return fixtureNdjsonLines().flatMap((line) => [...commandCodeProtocolEvents(line)]);
}

function streamToolUses() {
  return readFileSync(STREAM_FIXTURE, 'utf8')
    .replaceAll('<project>', STREAM_PROJECT)
    .split('\n')
    .filter((line) => line.trim() !== '')
    .flatMap((line) => commandCodeProtocolEvents(line))
    .filter((event) => event.type === 'tool-use');
}

function activityLabel(toolUse: Extract<CliProtocolEvent, { type: 'tool-use' }>) {
  return projectRunnerCallActivity(
    {
      type: 'call_tool_use_done',
      ts: 1_000,
      callId: 'call-1',
      role: 'implementer',
      backendKind: 'cli',
      channel: 'tool',
      toolUse: { id: toolUse.id, name: toolUse.name, input: { ...toolUse.input } },
    },
    0,
    STREAM_PROJECT,
  )?.label;
}

function terminalOf(events: ReturnType<typeof commandCodeProtocolEvents>) {
  return commandCodePlannerAdapter.terminal({
    outputContract: commandCodePlannerAdapter.outputContract,
    events,
    stderr: '',
    exitCode: 0,
    signal: null,
  });
}

describe('Command Code CLI', () => {
  it('is admitted as an active CLI tool', () => {
    expect(COMMAND_CODE_CLI_ADMISSION_VERDICT).toBe('PASS');
    expect(CLI_TOOL_CATALOG['command-code'].admission.state).toBe('active');
    expect(CLI_TOOL_CATALOG['command-code']).toMatchObject({
      id: 'command-code',
      command: 'cmd',
      category: 'cli',
      supportsEffort: true,
      effortChannel: 'effort-flag',
    });
  });
});

describe('Command Code role adapters', () => {
  it('assembles planner plan-mode args without any write-enabling permission flag', () => {
    const args = plannerArgs();
    expect(args).toEqual([
      '-p',
      '--output-format',
      'json',
      '--trust',
      '--skip-onboarding',
      '--no-auto-update',
      '--max-turns',
      '2147483647',
      '--permission-mode',
      'plan',
    ]);
  });

  it('write-enables only the implementer seat with --yolo', () => {
    const args = implementerArgs();
    expect(args).toEqual([
      '-p',
      '--output-format',
      'json',
      '--trust',
      '--skip-onboarding',
      '--no-auto-update',
      '--max-turns',
      '2147483647',
      '--yolo',
    ]);
  });

  it('turns the tool turn cap off on every planner and implementer vector', () => {
    for (const args of [
      plannerArgs(),
      plannerArgs({ model: 'deepseek/deepseek-v4-flash', effort: 'high' }),
      implementerArgs(),
      implementerArgs({ model: 'deepseek/deepseek-v4-flash', effort: 'low' }),
    ]) {
      const at = args.indexOf('--max-turns');
      expect(args.slice(at, at + 2)).toEqual(['--max-turns', '2147483647']);
    }
  });

  it('appends -m only when a model is configured', () => {
    const withModel = plannerArgs({ model: 'deepseek/deepseek-v4-flash' });
    expect(withModel.slice(-2)).toEqual(['-m', 'deepseek/deepseek-v4-flash']);
    expect(implementerArgs({ model: 'deepseek/deepseek-v4-flash' }).slice(-2)).toEqual([
      '-m',
      'deepseek/deepseek-v4-flash',
    ]);
    expect(plannerArgs({ model: undefined })).not.toContain('-m');
    expect(implementerArgs({ model: undefined })).not.toContain('-m');
  });

  it('appends --effort only when an effort level is configured', () => {
    expect(plannerArgs({ effort: 'high' }).slice(-2)).toEqual(['--effort', 'high']);
    expect(implementerArgs({ effort: 'low' }).slice(-2)).toEqual(['--effort', 'low']);
    expect(plannerArgs()).not.toContain('--effort');
    expect(implementerArgs()).not.toContain('--effort');
  });

  it('appends configured args after the adapter-owned base args', () => {
    const base = plannerArgs();
    expect(plannerArgs({ configuredArgs: ['--verbose', '--max-turns', '5'] })).toEqual([
      ...base,
      '--verbose',
      '--max-turns',
      '5',
    ]);
    const implementerBase = implementerArgs();
    expect(implementerArgs({ configuredArgs: ['--verbose'] })).toEqual([
      ...implementerBase,
      '--verbose',
    ]);
    expect(implementerArgs({ configuredArgs: ['--max-turns', '50'] }).slice(-2)).toEqual([
      '--max-turns',
      '50',
    ]);
  });

  it('rejects configured args that collide with a protected flag', () => {
    const base = plannerArgs();
    const implementerBase = implementerArgs();
    expect(
      commandCodePlannerAdapter.validateArgs({
        invocationArgs: [...base, '--output-format', 'text'],
        baseArgs: base,
      }),
    ).toEqual({ valid: false, conflicts: ['--output-format'] });
    expect(
      commandCodePlannerAdapter.validateArgs({
        invocationArgs: [...base, '--permission-mode', 'dont-ask'],
        baseArgs: base,
      }),
    ).toEqual({ valid: false, conflicts: ['--permission-mode'] });
    expect(
      commandCodePlannerAdapter.validateArgs({
        invocationArgs: [...base, '--yolo'],
        baseArgs: base,
      }),
    ).toEqual({ valid: false, conflicts: ['--yolo'] });
    expect(
      commandCodeImplementerAdapter.validateArgs({
        invocationArgs: [...implementerBase, '-m', 'other'],
        baseArgs: implementerBase,
      }),
    ).toEqual({ valid: false, conflicts: ['-m'] });
    expect(
      commandCodeImplementerAdapter.validateArgs({
        invocationArgs: [...implementerBase, '-mother'],
        baseArgs: implementerBase,
      }),
    ).toEqual({ valid: false, conflicts: ['-m'] });
    expect(
      commandCodeImplementerAdapter.validateArgs({
        invocationArgs: [...implementerBase, '--verbose'],
        baseArgs: implementerBase,
      }),
    ).toEqual({ valid: true });
  });

  it('protects only the flags the adapter itself emits', () => {
    for (const flag of [
      '-p',
      '--output-format',
      '--trust',
      '--skip-onboarding',
      '--no-auto-update',
      '--permission-mode',
      '-m',
    ]) {
      expect(COMMAND_CODE_PROTECTED_FLAGS.has(flag)).toBe(true);
    }
    expect(COMMAND_CODE_PROTECTED_FLAGS.has('--add-dir')).toBe(false);
    expect(COMMAND_CODE_PROTECTED_FLAGS.has('--cwd')).toBe(false);
  });

  it('leaves a working-directory flag to the shared authority scan, not its own flag list', () => {
    const base = plannerArgs();
    const args = plannerArgs({ configuredArgs: ['--add-dir', '/tmp/x'] });
    expect(args.slice(base.length)).toEqual(['--add-dir', '/tmp/x']);

    const refusal = commandCodePlannerAdapter.validateArgs({
      invocationArgs: args,
      baseArgs: base,
    });
    expect(refusal).toEqual({ valid: false, conflicts: ['--add-dir'] });
    expect(
      validateCliArgs({
        invocationArgs: args,
        baseArgs: base,
        protectedFlags: new Set(),
      }),
    ).toEqual(refusal);
  });

  it('refuses worktree and mod options that take over adapter-owned authority in every supported form', () => {
    for (const flag of ['--worktree', '-w', '--mod', '--mod-option']) {
      expect(COMMAND_CODE_PROTECTED_FLAGS.has(flag)).toBe(true);
    }
    expect(COMMAND_CODE_PROTECTED_SHORT_VALUE_FLAGS.has('-w')).toBe(true);

    const base = plannerArgs();
    const implementerBase = implementerArgs();
    const conflictingForms = [
      { tail: ['--worktree', 'session'], conflict: '--worktree' },
      { tail: ['--worktree=session'], conflict: '--worktree' },
      { tail: ['-w', 'session'], conflict: '-w' },
      { tail: ['-wsession'], conflict: '-w' },
      { tail: ['--mod', 'security'], conflict: '--mod' },
      { tail: ['--mod=security'], conflict: '--mod' },
      { tail: ['--mod-option', 'sample=true'], conflict: '--mod-option' },
      { tail: ['--mod-option=sample=true'], conflict: '--mod-option' },
    ] as const;
    for (const form of conflictingForms) {
      expect(
        commandCodePlannerAdapter.validateArgs({
          invocationArgs: [...base, ...form.tail],
          baseArgs: base,
        }),
      ).toEqual({ valid: false, conflicts: [form.conflict] });
      expect(
        commandCodeImplementerAdapter.validateArgs({
          invocationArgs: [...implementerBase, ...form.tail],
          baseArgs: implementerBase,
        }),
      ).toEqual({ valid: false, conflicts: [form.conflict] });
    }
    expect(
      commandCodePlannerAdapter.validateArgs({
        invocationArgs: [...base, '--verbose', '--max-turns', '5'],
        baseArgs: base,
      }),
    ).toEqual({ valid: true });
    expect(
      commandCodeImplementerAdapter.validateArgs({
        invocationArgs: [...implementerBase, '--verbose', '--max-turns', '5'],
        baseArgs: implementerBase,
      }),
    ).toEqual({ valid: true });
  });

  it('maps the recorded NDJSON fixture to a session and one terminal result', () => {
    const events = fixtureEvents();
    const results = events.filter((event) => event.type === 'result');
    expect(results).toHaveLength(1);
    expect(terminalOf(events)).toMatchObject({
      type: 'result',
      status: 'completed',
      text: 'ok',
      nativeSessionId: 'cbb9c239-83c1-4e53-aa48-b0efeb5589d1',
      error: null,
      partial: false,
    });
    expect(events.filter((event) => event.type === 'session')).toEqual([
      { type: 'session', nativeSessionId: 'cbb9c239-83c1-4e53-aa48-b0efeb5589d1' },
    ]);
  });

  it('labels a read_file call with the path it reads', () => {
    const read = streamToolUses().find((toolUse) => toolUse.name === 'read_file');
    expect(read?.input).toEqual({ file_path: `${STREAM_PROJECT}/src/app.ts` });
    expect(read === undefined ? undefined : activityLabel(read)).toBe('reading src/app.ts');
  });

  it('labels a shell_command call with the command it runs', () => {
    const shell = streamToolUses().find((toolUse) => toolUse.name === 'shell_command');
    expect(shell === undefined ? undefined : activityLabel(shell)).toBe('running npm test');
  });

  it('announces each queued tool call in order', () => {
    expect(streamToolUses().map((toolUse) => ({ id: toolUse.id, name: toolUse.name }))).toEqual([
      { id: 'call_01', name: 'read_file' },
      { id: 'call_02', name: 'edit_file' },
      { id: 'call_03', name: 'shell_command' },
      { id: 'call_04', name: 'write_file' },
      { id: null, name: 'grep' },
    ]);
  });

  it('announces a queued tool call without an id', () => {
    expect(streamToolUses().at(-1)).toEqual({
      type: 'tool-use',
      stage: 'started',
      id: null,
      name: 'grep',
      input: { pattern: 'TODO', path: `${STREAM_PROJECT}/src` },
    });
  });

  it('fails the protocol on malformed JSON and on a non-record line', () => {
    expect(commandCodeProtocolEvents('{not-json')).toEqual([
      {
        type: 'result',
        status: 'failed',
        text: '',

        nativeSessionId: null,
        error: {
          code: 'malformed-command-code-json',
          message: 'Command Code emitted malformed JSON',
        },
        partial: false,
      },
    ]);
    expect(commandCodeProtocolEvents('[1,2]')).toMatchObject([
      {
        type: 'result',
        status: 'failed',
        error: {
          code: 'malformed-command-code-record',
          message: 'Command Code record is malformed',
        },
      },
    ]);
    expect(commandCodeProtocolEvents('   ')).toEqual([]);
  });

  it('ignores an event frame whose tool name is unreadable', () => {
    expect(
      commandCodeProtocolEvents(
        JSON.stringify({ type: 'event', event: { type: 'tool_queued', toolCallId: 'call_1' } }),
      ),
    ).toEqual([]);
  });

  it('reports a non-success subtype as a failed terminal result', () => {
    const events = commandCodeProtocolEvents(
      JSON.stringify({ type: 'result', subtype: 'max_turns', stopReason: 'max_turns' }),
    );
    expect(events.at(-1)).toMatchObject({
      type: 'result',
      status: 'failed',
      error: {
        code: 'command-code-result-failed',
        message: 'The tool reached its turn limit.',
      },
    });
  });

  it('keeps a stop reason other than max_turns as the failure message', () => {
    const events = commandCodeProtocolEvents(
      JSON.stringify({ type: 'result', subtype: 'error', stopReason: 'refusal' }),
    );
    expect(events.at(-1)).toMatchObject({
      type: 'result',
      status: 'failed',
      error: { code: 'command-code-result-failed', message: 'refusal' },
    });
  });

  it('keeps explicit error text ahead of a max_turns stop reason', () => {
    const events = commandCodeProtocolEvents(
      JSON.stringify({
        type: 'result',
        subtype: 'error',
        error: 'Not authenticated',
        stopReason: 'max_turns',
      }),
    );
    expect(events.at(-1)).toMatchObject({
      type: 'result',
      status: 'failed',
      error: { code: 'command-code-result-failed', message: 'Not authenticated' },
    });
  });

  it('uses finalText when a failed result has no error and no stop reason', () => {
    const events = commandCodeProtocolEvents(
      JSON.stringify({ type: 'result', subtype: 'error', finalText: 'ran out of context' }),
    );
    expect(events.at(-1)).toMatchObject({
      type: 'result',
      status: 'failed',
      error: { code: 'command-code-result-failed', message: 'ran out of context' },
    });
  });

  it('uses the generic fallback when a failed result has no message', () => {
    const events = commandCodeProtocolEvents(JSON.stringify({ type: 'result', subtype: 'error' }));
    expect(events.at(-1)).toMatchObject({
      type: 'result',
      status: 'failed',
      error: { code: 'command-code-result-failed', message: 'Command Code result failed' },
    });
  });

  it('warns on an unknown top-level record type', () => {
    expect(commandCodeProtocolEvents(JSON.stringify({ type: 'telemetry' }))).toEqual([
      {
        type: 'warning',
        code: 'unknown-command-code-record',
        message: 'Unknown Command Code record',
      },
    ]);
  });

  it('throws when output ends without a terminal result', () => {
    expect(() =>
      commandCodePlannerAdapter.terminal({
        outputContract: commandCodePlannerAdapter.outputContract,
        events: [],
        stderr: '',
        exitCode: 0,
        signal: null,
      }),
    ).toThrow(/without a terminal result/u);
  });

  it('checks the version with the update check off', () => {
    const versionArgv = ['cmd', '--version', '--no-auto-update'];
    expect(commandCodePlannerAdapter.probe.version.command).toEqual(versionArgv);
    expect(commandCodeImplementerAdapter.probe.version.command).toEqual(versionArgv);
    for (const candidate of CLI_CONFORMANCE_CANDIDATES) {
      expect([candidate.rawContract.command, ...candidate.rawContract.versionArgs]).toEqual(
        versionArgv,
      );
    }
  });

  it('publishes one conformance candidate per role with a matching contract hash', () => {
    expect(CLI_CONFORMANCE_CANDIDATES).toHaveLength(2);
    expect(CLI_CONFORMANCE_CANDIDATES.map((candidate) => candidate.role)).toEqual([
      'planner',
      'implementer',
    ]);
    for (const candidate of CLI_CONFORMANCE_CANDIDATES) {
      expect(() => UnregisteredCliCandidate.parse(candidate)).not.toThrow();
      expect(candidate.id).toBe('command-code');
      expect(candidate.adapter.descriptor.id).toBe('command-code');
      expect(candidate.adapter.role).toBe(candidate.role);
      expect(candidate.contractSha256).toMatch(/^[a-f0-9]{64}$/u);
      expect(candidate.rawContract.auth).toEqual({ kind: 'none', env: [] });
      expect(
        candidate.rawContract.rawInvocation.filter((arg) => arg === CLI_PROMPT_SENTINEL),
      ).toHaveLength(0);
      expect(candidate.rawContract.promptTransport).toBe('stdin');
    }
    expect(CLI_CONFORMANCE_CANDIDATES[0]?.contractSha256).not.toBe(
      CLI_CONFORMANCE_CANDIDATES[1]?.contractSha256,
    );
  });

  // The record is the capture of the implementer contract as it stands: an argv change makes a new
  // contract, and the record has to be captured again with `scripts/cli-conformance.ts`.
  it('keeps the conformance record captured against the current implementer contract', () => {
    const record = JSON.parse(readFileSync(CONFORMANCE_RECORD, 'utf8'));
    const implementer = CLI_CONFORMANCE_CANDIDATES.find(
      (candidate) => candidate.role === 'implementer',
    );
    const current = contractSha256(implementer?.rawContract);
    expect(record.rawCapture.contractSha256).toBe(current);
    expect(record.productionConformance.contractSha256).toBe(current);
  });
});

describe.each([
  { adapter: commandCodePlannerAdapter, args: plannerArgs() },
  { adapter: commandCodeImplementerAdapter, args: implementerArgs() },
])('command-code $adapter.role prompt', ({ adapter, args }) => {
  const prompt = 'Review the selected files.\n';
  const prepare = (images: readonly Attachment[]) =>
    preparePrompt(
      adapter,
      {
        executable: {
          path: '/usr/bin/true',
          fingerprint: { dev: 0, ino: 0, size: 0, mtimeMs: 0 },
        },
        args,
        environment: {},
        cwd: '/project',
        images,
        signal: undefined,
      },
      args,
      prompt,
    );

  it(`command-code ${adapter.role} encodes each absolute image path once`, async () => {
    const paths = ['/outside/second "mock".png', "/outside/first\nmock's file.png"];
    const prepared = await prepare(
      paths.map((path) => ({
        id: path,
        kind: 'image',
        mimeType: 'image/png',
        path,
        sizeBytes: 8,
      })),
    );
    expect(prepared.args).toEqual(args);
    expect(prepared.args).not.toContain('--image');
    const content: string = prepared.stdin;
    expect(content.startsWith(prompt)).toBe(true);
    const list = content.split('\nAttached image paths\n');
    expect(list).toHaveLength(2);
    expect(list[1]).toBe(JSON.stringify(paths));
  });

  it('command-code preserves a text-only prompt', async () => {
    expect((await prepare([])).stdin).toBe(prompt);
  });
});

it('command-code credits a successful read only after completion', () => {
  const parse = commandCodePlannerAdapter.createParser?.() ?? commandCodePlannerAdapter.parse;
  const event = (type: string, toolCallId: string, fields: Record<string, unknown> = {}) =>
    parse(
      JSON.stringify({
        type: 'event',
        event: { type, toolCallId, toolName: 'read_file', ...fields },
      }),
    );
  const path = '/outside/q7.png';
  expect(event('tool_queued', 'call-1', { input: { file_path: path } })).toMatchObject([
    { stage: 'started', id: 'call-1', input: { file_path: path } },
  ]);
  expect(
    event('tool_queued', 'call-2', { input: { file_path: '/outside/other.png' } }),
  ).toMatchObject([{ stage: 'started', id: 'call-2' }]);
  expect(event('tool_running', 'call-2')).toEqual([]);
  expect(event('tool_denied', 'call-2')).toEqual([]);
  const result = [
    { type: 'text', text: 'Read image q7.png' },
    {
      type: 'image',
      source: { type: 'base64', media_type: 'image/jpeg', data: 'fixture-image-bytes' },
    },
  ];
  expect(event('tool_completed', 'different-call', { result })).toEqual([]);
  for (const [index, completion] of [
    {},
    { result: [] },
    { result: [{ type: 'text', text: 'Could not attach the image' }] },
  ].entries()) {
    const id = `diagnostic-${index}`;
    event('tool_queued', id, { input: { file_path: path } });
    expect(event('tool_completed', id, completion)[0]).not.toHaveProperty('output');
  }
  event('tool_queued', 'errored', { input: { file_path: path } });
  expect(event('tool_completed', 'errored', { result, isError: true })).toEqual([]);
  event('tool_queued', 'mismatched', { input: { file_path: path } });
  expect(event('tool_completed', 'mismatched', { result, toolName: 'grep' })).toEqual([]);
  expect(event('tool_completed', 'call-2', { result, isError: true })).toEqual([]);
  expect(event('tool_completed', 'call-1', { result })).toEqual([
    {
      type: 'tool-use',
      stage: 'done',
      id: 'call-1',
      name: 'read_file',
      input: { file_path: path },
      output: { imageDelivered: true },
    },
  ]);
  expect(event('tool_completed', 'call-1', { result })).toEqual([]);
});
