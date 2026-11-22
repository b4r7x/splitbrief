import { preparePrompt } from '../prompt-transport.js';
import type { Attachment } from '../../../../core/schemas/attachment.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { CLI_TOOL_CATALOG } from '../../../../core/runners/cli-tool/catalog.js';
import { CURSOR_CLI_ADMISSION_VERDICT } from '../../../../core/runners/cli-tool/builders.js';

import { CLI_PROMPT_SENTINEL } from '../sentinels.js';
import { cursorProtocolEvents } from './protocol.js';
import { CLI_CONFORMANCE_CANDIDATES } from '../../../../../scripts/conformance/cli/candidates/cursor.js';
import { cursorImplementerAdapter, cursorPlannerAdapter } from './adapter.js';

const PROMPT = CLI_PROMPT_SENTINEL;
const WRITE_ENABLING_FLAGS = ['--force', '--yolo', '-f'] as const;
const STREAM_JSON_FIXTURE = join(
  import.meta.dirname,
  '../../../../../testing/fixtures/cursor/stream-json-plan.txt',
);
const TOOL_CALL_FIXTURE = join(
  import.meta.dirname,
  '../../../../../testing/fixtures/cursor/stream-json-tool-call.ndjson',
);
const NARRATED_VERDICT_FIXTURE = join(
  import.meta.dirname,
  '../../../../../testing/fixtures/cursor/stream-json-narrated-verdict.ndjson',
);

function plannerArgs(configuredArgs: readonly string[] = []) {
  return cursorPlannerAdapter.buildArgs({
    model: undefined,
    projectDir: '/project',
    configuredArgs,
    sessionId: null,
    effort: undefined,
  });
}

function implementerArgs(configuredArgs: readonly string[] = []) {
  return cursorImplementerAdapter.buildArgs({
    model: undefined,
    projectDir: '/staged',
    configuredArgs,
  });
}

function fixtureNdjsonLines(path = STREAM_JSON_FIXTURE): readonly string[] {
  return readFileSync(path, 'utf8')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('{'));
}

function fixtureEvents(path = STREAM_JSON_FIXTURE) {
  return fixtureNdjsonLines(path).flatMap((line) => [...cursorProtocolEvents(line)]);
}

function terminalOf(events: ReturnType<typeof cursorProtocolEvents>) {
  return cursorPlannerAdapter.terminal({
    outputContract: cursorPlannerAdapter.outputContract,
    events,
    stderr: '',
    exitCode: 0,
    signal: null,
  });
}

describe('Cursor CLI', () => {
  it('is admitted as an active CLI tool', () => {
    expect(CURSOR_CLI_ADMISSION_VERDICT).toBe('PASS');
    expect(CLI_TOOL_CATALOG.cursor.admission.state).toBe('active');
    expect(CLI_TOOL_CATALOG.cursor).toMatchObject({
      id: 'cursor',
      displayName: 'Cursor Agent CLI',
      command: 'cursor-agent',
      executableAliases: ['cursor-agent', 'agent'],
      category: 'cli',
    });
  });
});

describe('Cursor role adapters', () => {
  it('exports planner then implementer candidates with matching canonical hashes', () => {
    expect(CLI_CONFORMANCE_CANDIDATES).toHaveLength(2);
    expect(CLI_CONFORMANCE_CANDIDATES.map((candidate) => candidate.role)).toEqual([
      'planner',
      'implementer',
    ]);
    for (const candidate of CLI_CONFORMANCE_CANDIDATES) {
      expect(candidate.id).toBe('cursor');
      expect(candidate.rawContract.id).toBe(candidate.id);
      expect(candidate.rawContract.role).toBe(candidate.role);
      expect(candidate.rawContract.promptTransport).toBe('stdin');
      expect(candidate.rawContract.rawInvocation.filter((arg) => arg === PROMPT)).toHaveLength(0);
      expect(candidate.contractSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(candidate.adapter.role).toBe(candidate.role);
      expect(candidate.adapter.descriptor).toBe(CLI_TOOL_CATALOG.cursor);
    }
    expect(CLI_CONFORMANCE_CANDIDATES[0]?.contractSha256).not.toBe(
      CLI_CONFORMANCE_CANDIDATES[1]?.contractSha256,
    );
  });

  it('planner args never contain a write-enabling flag', () => {
    const args = plannerArgs();
    expect(args).toEqual([
      '--print',
      '--output-format',
      'stream-json',
      '--mode',
      'plan',
      '--trust',
      '--workspace',
      '/project',
    ]);
    expect(args).toContain('--trust');
    for (const flag of WRITE_ENABLING_FLAGS) {
      expect(args).not.toContain(flag);
    }
    expect(implementerArgs()).toContain('--trust');
  });

  it('user args cannot inject a protected flag', () => {
    const plannerBase = plannerArgs();
    const implementerBase = implementerArgs();
    expect(
      cursorPlannerAdapter.validateArgs({
        invocationArgs: [...plannerBase, '--force'],
        baseArgs: plannerBase,
      }),
    ).toEqual({ valid: false, conflicts: ['--force'] });
    expect(
      cursorPlannerAdapter.validateArgs({
        invocationArgs: [...plannerBase, '--yolo'],
        baseArgs: plannerBase,
      }),
    ).toEqual({ valid: false, conflicts: ['--yolo'] });
    expect(
      cursorPlannerAdapter.validateArgs({
        invocationArgs: [...plannerBase, '--trust'],
        baseArgs: plannerBase,
      }),
    ).toEqual({ valid: false, conflicts: ['--trust'] });
    expect(
      cursorImplementerAdapter.validateArgs({
        invocationArgs: [...implementerBase, '--trust'],
        baseArgs: implementerBase,
      }),
    ).toEqual({ valid: false, conflicts: ['--trust'] });
    expect(
      cursorImplementerAdapter.validateArgs({
        invocationArgs: [...implementerBase, '--mode', 'ask'],
        baseArgs: implementerBase,
      }),
    ).toEqual({ valid: false, conflicts: ['--mode'] });
    expect(
      cursorImplementerAdapter.validateArgs({
        invocationArgs: [...implementerBase, '-f'],
        baseArgs: implementerBase,
      }),
    ).toEqual({ valid: false, conflicts: ['-f'] });
    expect(
      cursorImplementerAdapter.validateArgs({
        invocationArgs: [...implementerBase, '--workspace', '/tmp/other'],
        baseArgs: implementerBase,
      }),
    ).toEqual({ valid: false, conflicts: ['--workspace'] });
    expect(
      cursorImplementerAdapter.validateArgs({
        invocationArgs: [...implementerBase, '--worktree', '/tmp/other'],
        baseArgs: implementerBase,
      }),
    ).toEqual({ valid: false, conflicts: ['--worktree'] });
    expect(
      cursorImplementerAdapter.validateArgs({
        invocationArgs: [...implementerBase, '--auto-review'],
        baseArgs: implementerBase,
      }),
    ).toEqual({ valid: false, conflicts: ['--auto-review'] });
    expect(
      cursorImplementerAdapter.validateArgs({
        invocationArgs: [...implementerBase, '--header', 'X-Test: 1'],
        baseArgs: implementerBase,
      }),
    ).toEqual({ valid: false, conflicts: ['--header'] });
    expect(
      cursorImplementerAdapter.validateArgs({
        invocationArgs: [...implementerBase, '-H', 'X-Test: 1'],
        baseArgs: implementerBase,
      }),
    ).toEqual({ valid: false, conflicts: ['-H'] });
    expect(
      cursorImplementerAdapter.validateArgs({
        invocationArgs: [...implementerBase, '-HX-Test:1'],
        baseArgs: implementerBase,
      }),
    ).toEqual({ valid: false, conflicts: ['-H'] });
  });

  it('refuses --stream-partial-output: its deltas carry no field that joins them into one message', () => {
    const vectors = [
      { validate: cursorPlannerAdapter.validateArgs, base: plannerArgs() },
      { validate: cursorImplementerAdapter.validateArgs, base: implementerArgs() },
    ];
    for (const { validate, base } of vectors) {
      expect(base).not.toContain('--stream-partial-output');
      for (const configured of [['--stream-partial-output'], ['--stream-partial-output=true']]) {
        expect(validate({ invocationArgs: [...base, ...configured], baseArgs: base })).toEqual({
          valid: false,
          conflicts: ['--stream-partial-output'],
        });
      }
    }
  });

  it('retains explicit failure terminals and malformed JSON', () => {
    const isError = cursorProtocolEvents(
      JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: true,
        result: 'request failed',
      }),
    );
    expect(isError.at(-1)).toMatchObject({
      type: 'result',
      status: 'failed',
      error: { code: 'cursor-result-failed', message: 'request failed' },
    });

    const nonSuccessSubtype = cursorProtocolEvents(
      JSON.stringify({ type: 'result', subtype: 'error', result: 'request failed' }),
    );
    expect(nonSuccessSubtype.at(-1)).toMatchObject({
      type: 'result',
      status: 'failed',
      error: { code: 'cursor-result-failed', message: 'request failed' },
    });

    const malformed = cursorProtocolEvents('{not-json');
    expect(malformed).toHaveLength(1);
    expect(malformed[0]).toMatchObject({
      type: 'result',
      status: 'failed',
      error: { code: 'malformed-cursor-json', message: 'Cursor emitted malformed JSON' },
    });
  });

  it('stream-json fixture maps to a terminal result event', () => {
    const terminal = terminalOf(fixtureEvents());
    expect(terminal).toMatchObject({
      type: 'result',
      status: 'completed',
      text: 'Hello. How can I help you today?',
      nativeSessionId: '2e9f4f6e-784f-453b-bf0f-3163f1b4ec29',
      error: null,
      partial: false,
    });
  });

  it('parses tool_call frames as started then done tool use, never as unknown records', () => {
    const events = fixtureEvents(TOOL_CALL_FIXTURE);
    const tools = events.filter((event) => event.type === 'tool-use');
    const callId =
      'call-cbe92e40-99f9-42f5-91ee-f88b71e06a19-0\nfc_de8fdf73-5707-9b40-8cb4-4f71a4a0d19e_0';

    expect(events.some((event) => event.type === 'warning')).toBe(false);
    expect(tools).toEqual([
      {
        type: 'tool-use',
        stage: 'started',
        id: callId,
        name: 'read',
        input: { path: '/tmp/probe/README.md' },
      },
      expect.objectContaining({
        type: 'tool-use',
        stage: 'done',
        id: callId,
        name: 'read',
        input: { path: '/tmp/probe/README.md' },
        output: expect.objectContaining({
          success: expect.objectContaining({
            content: '# Probe\n\nThis is a throwaway probe repository for cursor.\n',
            totalLines: 4,
            path: '/tmp/probe/README.md',
            fileSize: 58,
            readRange: { startLine: 1, endLine: 4 },
          }),
        }),
      }),
    ]);
    expect(terminalOf(events)).toMatchObject({
      status: 'completed',
      text: 'OK',
      nativeSessionId: '125e6abb-4caa-469d-93e2-81a46f53e8e8',
    });
    const bareCall = JSON.stringify({ type: 'tool_call', subtype: 'started', tool_call: {} });
    expect(cursorProtocolEvents(bareCall)).toEqual([
      expect.objectContaining({
        type: 'result',
        status: 'failed',
        error: { code: 'malformed-cursor-record', message: 'Cursor tool call record is malformed' },
      }),
    ]);
  });

  it('keeps the whole message after the last tool call, with its verdict line on a line of its own', () => {
    expect(terminalOf(fixtureEvents(NARRATED_VERDICT_FIXTURE)).text).toBe(
      'The first word of notes.txt is alpha.\nVERDICT: PASS',
    );
  });
});

describe.each([
  { adapter: cursorPlannerAdapter, args: plannerArgs() },
  { adapter: cursorImplementerAdapter, args: implementerArgs() },
])('cursor $adapter.role prompt', ({ adapter, args }) => {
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

  it(`cursor ${adapter.role} encodes each absolute image path once`, async () => {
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

  it('cursor preserves a text-only prompt', async () => {
    expect((await prepare([])).stdin).toBe(prompt);
  });
});

it('cursor credits a successful read only after completion', () => {
  const path = '/outside/q7.png';
  const read = (subtype: string, call_id: string, result?: object) =>
    cursorProtocolEvents(
      JSON.stringify({
        type: 'tool_call',
        subtype,
        call_id,
        tool_call: { readToolCall: { args: { path }, result } },
      }),
    );
  expect(read('started', 'call-1')).toMatchObject([{ stage: 'started', id: 'call-1' }]);
  expect(read('started', 'call-2')).toMatchObject([{ stage: 'started', id: 'call-2' }]);
  expect(read('interrupted', 'call-2')).toEqual([]);
  for (const result of [
    { error: { message: 'Permission denied' } },
    { error: { message: 'File not found' } },
    { success: { path, isEmpty: true, content: '', fileSize: 0 } },
    { success: { path, exceededLimit: true, fileSize: 9_000 } },
  ]) {
    expect(read('completed', 'call-2', result)).toMatchObject([
      { stage: 'done', id: 'call-2', output: result },
    ]);
  }
  expect(
    read('completed', 'call-1', {
      success: {
        path,
        isEmpty: false,
        exceededLimit: false,
        fileSize: 6392,
        dataBlobId: 'blob',
        content: 'fixture-image-bytes',
      },
    }),
  ).toEqual([
    {
      type: 'tool-use',
      stage: 'done',
      id: 'call-1',
      name: 'read',
      input: { path },
      output: { success: { path, isEmpty: false, exceededLimit: false, fileSize: 6392 } },
    },
  ]);
});
