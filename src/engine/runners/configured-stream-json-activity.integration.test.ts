import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { executableReceipt } from '#testing/helpers/custom-command-based.js';
import { nodeCliScript } from '#testing/helpers/prompt-cli-script.js';
import {
  STREAM_JSON_CANCEL_READY,
  streamJsonCancelFrames,
} from '#testing/helpers/stream-json-cancel-script.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import {
  projectRunnerCallActivity,
  type RunnerCallActivityProjection,
} from '../calls/activity/project.js';
import { boundRunnerCallToolUse } from '../calls/bounded-payload.js';
import { RUNNER_CALL_TOOL_USE_MAX_ITEMS } from '../calls/output-limit.js';
import type { RunnerCallEvent } from '../calls/types.js';
import { invokeCommandRunner } from './command-based.js';

const FIXTURES = new URL('../../../testing/fixtures/', import.meta.url);
const READY = { type: 'system', session_id: STREAM_JSON_CANCEL_READY };

beforeAll(() => {
  vi.stubEnv('TZ', 'UTC');
});

afterAll(() => {
  vi.unstubAllEnvs();
});

function stream(event: Record<string, unknown>) {
  return { type: 'stream_event', event: { index: 0, ...event } };
}

function start(id: string, name: string, index: number | undefined) {
  return stream({
    type: 'content_block_start',
    index,
    content_block: { type: 'tool_use', id, name },
  });
}

function delta(partial_json: string, index = 0) {
  return stream({
    type: 'content_block_delta',
    index,
    delta: { type: 'input_json_delta', partial_json },
  });
}

function deltas(input: string, width: number, blockIndex = 0) {
  const frames = [];
  for (let index = 0; index < input.length; index += width) {
    frames.push(delta(input.slice(index, index + width), blockIndex));
  }
  return frames;
}

function stop(index = 0) {
  return stream({ type: 'content_block_stop', index });
}

function toolResult(tool_use_id: string) {
  return { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id }] } };
}

function normalizeActivityIds(
  row: Pick<RunnerCallActivityProjection, 'activityId' | 'expandId'>,
  generatedIds: Map<string, string>,
) {
  const normalize = (id: string) =>
    id.replace(/[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i, (uuid) => {
      const name = generatedIds.get(uuid) ?? `generated-${generatedIds.size}`;
      generatedIds.set(uuid, name);
      return name;
    });
  return { activityId: normalize(row.activityId), expandId: normalize(row.expandId) };
}

async function replay(stdout: string, cancel = false, env: NodeJS.ProcessEnv = {}) {
  const tmp = createTempDir('configured-stream-json-activity');
  const controller = new AbortController();
  let sequence = 0;
  const generatedIds = new Map<string, string>();
  const activity: { row: RunnerCallActivityProjection; count: number }[] = [];
  const warnings: string[] = [];
  const completionInputBytes: number[] = [];
  const events: RunnerCallEvent[] = [];
  try {
    const file = join(tmp, 'stdout.jsonl');
    writeFileSync(file, stdout);
    const result = await invokeCommandRunner({
      source: {
        kind: 'config',
        executable: executableReceipt(),
        runner: {
          command: process.execPath,
          args: [
            '-e',
            nodeCliScript(
              `process.stdout.write(require('node:fs').readFileSync(process.argv[1]));${cancel ? 'setInterval(() => {}, 60_000);' : ''}`,
            ),
            file,
          ],
          outputFormat: 'stream-json',
        },
        env,
        notFoundMessage: 'node not found',
      },
      prompt: 'Replay the fixture.',
      cwd: process.cwd(),
      callContext: { callId: 'parity', role: 'implementer', backendKind: 'shell' },
      signal: controller.signal,
      timeoutMs: 15_000,
      onCallEvent(event) {
        events.push(event);
        const row = projectRunnerCallActivity(event, ++sequence, '/project');
        if (row !== null) {
          const value = { ...row, ...normalizeActivityIds(row, generatedIds) };
          const last = activity.at(-1);
          if (last && JSON.stringify(last.row) === JSON.stringify(value)) last.count += 1;
          else activity.push({ row: value, count: 1 });
        }
        if (event.type === 'call_warning') warnings.push(event.warning.code);
        if (event.type === 'call_tool_use_done') {
          completionInputBytes.push(Buffer.byteLength(JSON.stringify(event.toolUse.input)));
        }
        if (
          cancel &&
          event.type === 'call_session_id' &&
          event.nativeSessionId === READY.session_id
        ) {
          controller.abort();
        }
      },
    }).catch((cause: unknown) => {
      if (cancel && controller.signal.aborted) return undefined;
      throw cause;
    });
    return {
      parity: { status: result?.status ?? 'interrupted', activity, warnings, completionInputBytes },
      events,
    };
  } finally {
    cleanupTempDir(tmp);
  }
}

function lines(frames: readonly object[]) {
  return `${frames.map((frame) => JSON.stringify(frame)).join('\n')}\n`;
}

it('records parity in UTC', () => {
  expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe('UTC');
});

it('preserves different generated activity and expansion IDs in the snapshot', () => {
  const row = {
    activityId: 'parity:tool:10000000-0000-4000-8000-000000000000',
    expandId: 'parity:tool:20000000-0000-4000-8000-000000000000',
  };
  const ids = new Map<string, string>();
  expect(normalizeActivityIds(row, ids)).toEqual({
    activityId: 'parity:tool:generated-0',
    expandId: 'parity:tool:generated-1',
  });
  expect(normalizeActivityIds({ ...row, expandId: row.activityId }, ids)).toEqual({
    activityId: 'parity:tool:generated-0',
    expandId: 'parity:tool:generated-0',
  });
});

const captures = [
  'antigravity/stream-json-1.3.1.ndjson',
  'antigravity/stream-json-long.ndjson',
  'antigravity/stream-json.ndjson',
  'claude-code/claude-planner-max-tokens.jsonl',
  'claude-code/claude-planner-narration.jsonl',
  'claude-code/partial-messages.jsonl',
  'cursor/stream-json-narrated-verdict.ndjson',
  'cursor/stream-json-plan.txt',
  'cursor/stream-json-prompt-echo.ndjson',
  'cursor/stream-json-tool-call.ndjson',
  'kilo/stream-json.ndjson',
  'opencode/stream-json.ndjson',
  'typed-output/antigravity-1.2.14.jsonl',
  'typed-output/claude-code-2.1.286.jsonl',
  'typed-output/codex-0.157.1.jsonl',
  'typed-output/command-code-1.88.0.jsonl',
];

it.each(captures)('matches saved activity on HEAD for %s', async (file) => {
  const stdout = readFileSync(new URL(file, FIXTURES), 'utf8');
  expect((await replay(stdout)).parity).toMatchSnapshot();
});

it('keeps the activity for a 256 KiB write in 16,387 fragments', async () => {
  const input = JSON.stringify({ file_path: 'sample.md', content: 'a'.repeat(256 * 1024) });
  const fragments = deltas(input, 16);
  expect(fragments).toHaveLength(16_387);
  expect(
    (await replay(lines([start('write-1', 'Write', 0), ...fragments]))).parity,
  ).toMatchSnapshot();
});

it('keeps the read range from the assistant record when its block stops', async () => {
  const restored = {
    type: 'assistant',
    message: {
      content: [
        {
          type: 'tool_use',
          id: 'read',
          name: 'Read',
          input: { file_path: 'src/a.ts', offset: 21 },
        },
      ],
    },
  };
  const frames = [
    start('read', 'Read', 0),
    ...deltas('{"file_path":"src/a.ts"}', 32),
    restored,
    stop(),
    toolResult('read'),
  ];
  expect((await replay(lines(frames))).parity).toMatchSnapshot();
});

function toolFrames(
  id: string,
  name: string,
  input: Record<string, unknown>,
  index: number,
  startIndex: number | undefined,
) {
  return [start(id, name, startIndex), ...deltas(JSON.stringify(input), 12, index), stop(index)];
}

async function interrupt(frames: readonly object[], env?: NodeJS.ProcessEnv) {
  const { parity, events } = await replay(lines(frames), true, env);
  expect(parity.status).toBe('interrupted');
  expect(events.at(-1)).toMatchObject({ type: 'call_error', status: 'aborted' });
  const updated = parity.activity.flatMap(({ row, count }) =>
    row.stage === 'updated' ? [{ id: row.activityId, target: row.target, count }] : [],
  );
  const recoveryType: string = 'call_tool_input_recovered';
  return {
    updated,
    recovered: events.filter(({ type }) => type === recoveryType),
    events,
    ...parity,
  };
}

const targetUpdate = (id: string, target: string) => ({
  id: `parity:tool:${id}`,
  target,
  count: 1,
});

const readStart = start('read', 'Read', 0);
const readPrefix = '{"file_path":"src/app.ts","metadata":';
const targetlessRead = [readStart, delta(readPrefix), delta('{}'), delta('}')];

it.each([
  {
    order: 'only targetless updates',
    frames: targetlessRead,
    expectedTargets: ['src/app.ts'],
  },
  {
    order: 'a targetless update before a suppressed target',
    frames: [
      readStart,
      delta(`${readPrefix}[`),
      delta('{}'),
      delta(','),
      delta('{"path":"src/hidden.ts"}'),
      delta(']}'),
    ],
    expectedTargets: ['src/app.ts'],
  },
  {
    order: 'an emitted target without a line range',
    frames: [readStart, delta(readPrefix), delta('{"path":"src/visible.ts"}'), delta('}')],
    expectedTargets: ['src/visible.ts'],
  },
  {
    order: 'an emitted target with a line range',
    frames: [
      readStart,
      delta(readPrefix),
      delta('{"path":"src/visible.ts","offset":21,"limit":3}'),
      delta('}'),
    ],
    expectedTargets: ['src/visible.ts:21-23'],
  },
  {
    order: 'a completed tool',
    frames: [...targetlessRead, stop(), toolResult('read')],
    expectedTargets: [],
  },
  {
    order: 'unmatched fragments',
    frames: [readStart, delta('{}', 1), delta(readPrefix, 1), delta('{}', 1), delta('}', 1)],
    expectedTargets: [],
  },
  {
    order: 'input cut before completion',
    frames: [readStart, ...deltas(`${readPrefix}"${'x'.repeat(1024 * 1024)}"}`, 32_768)],
    expectedTargets: [],
  },
])('saves the expected cancellation targets for $order', async ({ frames, expectedTargets }) => {
  const { activity } = await interrupt([...frames, READY]);
  const targets = activity.flatMap(({ row, count }) =>
    row.target === undefined ? [] : Array<string>(count).fill(row.target),
  );
  expect(targets).toEqual(expectedTargets);
});

it.each([true, false])('recovers the fragmented command with block stop %s', async (blockStop) => {
  const { updated } = await interrupt(streamJsonCancelFrames(blockStop));
  expect(updated).toEqual([targetUpdate('bash-1', 'npm test')]);
});

it('recovers both sequential indexed tools that remain open', async () => {
  const { updated } = await interrupt([
    ...toolFrames('read', 'Read', { file_path: 'src/app.ts' }, 0, 0),
    ...toolFrames('bash', 'Bash', { command: 'npm test' }, 1, 1),
    READY,
  ]);
  expect(updated).toEqual([targetUpdate('read', 'src/app.ts'), targetUpdate('bash', 'npm test')]);
});

it.each([
  { count: 1, offset: undefined },
  { count: 2, offset: undefined },
  { count: 1, offset: 2 },
  { count: 2, offset: 2 },
])(
  'matches saved activity on HEAD for $count unmatched starts with offset $offset',
  async ({ count, offset }) => {
    const frames = Array.from({ length: count }, (_, index) =>
      toolFrames(
        `read-${index}`,
        'Read',
        { file_path: `src/file-${index}.ts` },
        index,
        offset === undefined ? undefined : index + offset,
      ),
    ).flat();
    const { activity, recovered } = await interrupt([...frames, READY]);
    expect(activity).toMatchSnapshot();
    expect(recovered).toEqual([]);
  },
);

it('keeps targets already displayed by a complete fragment or assistant record', async () => {
  const { updated } = await interrupt([
    start('visible', 'Read', 0),
    ...deltas(' ', 1),
    ...deltas('{"file_path":"src/visible.ts"}', 32),
    stop(),
    ...toolFrames('range', 'Read', { file_path: 'src/a.ts' }, 1, 1),
    {
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'range',
            name: 'Read',
            input: { file_path: 'src/a.ts', offset: 21 },
          },
        ],
      },
    },
    ...streamJsonCancelFrames(true),
  ]);
  expect(updated).toEqual([
    targetUpdate('visible', 'src/visible.ts'),
    targetUpdate('range', 'src/a.ts:21-end'),
    targetUpdate('bash-1', 'npm test'),
  ]);
});

it.each([0, RUNNER_CALL_TOOL_USE_MAX_ITEMS])(
  'leaves a completed tool closed after %i earlier completions',
  async (earlierCount) => {
    const earlier = Array.from({ length: earlierCount }, (_, i) => toolResult(`earlier-${i}`));
    const { updated, recovered, completionInputBytes } = await interrupt([
      ...earlier,
      ...toolFrames('settled', 'Bash', { command: 'npm run build' }, 1, 1),
      toolResult('settled'),
      ...streamJsonCancelFrames(true),
    ]);
    expect(completionInputBytes).toHaveLength(earlierCount + 1);
    expect(updated).toEqual([targetUpdate('bash-1', 'npm test')]);
    expect(recovered).toEqual([
      expect.objectContaining({ toolUse: expect.objectContaining({ id: 'bash-1' }) }),
    ]);
  },
);

it('preserves the accepted command when the byte limit cuts another open tool input', async () => {
  const { updated, recovered, warnings } = await interrupt([
    ...streamJsonCancelFrames(true).slice(0, -1),
    start('cut', 'Write', 1),
    ...deltas(JSON.stringify({ file_path: 'cut.ts', content: 'x'.repeat(1024 * 1024) }), 32_768, 1),
    READY,
  ]);
  expect(warnings).toEqual(['runner_call_tool_delta_limit']);
  expect(updated).toEqual([targetUpdate('bash-1', 'npm test')]);
  expect(recovered).toEqual([
    expect.objectContaining({ toolUse: expect.objectContaining({ id: 'bash-1' }) }),
  ]);
});

it('recovers the command after six 96 KiB writes without a new warning', async () => {
  const writes = Array.from({ length: 6 }, (_, index) => {
    const id = `write-${index}`;
    const input = JSON.stringify({ file_path: `${id}.ts`, content: 'x'.repeat(96 * 1024) });
    return [start(id, 'Write', 0), ...deltas(input, 50_000), stop(), toolResult(id)];
  });
  const { updated, warnings } = await interrupt([
    ...writes.flat(),
    ...streamJsonCancelFrames(true),
  ]);
  expect(warnings).toEqual([]);
  expect(updated).toEqual([targetUpdate('bash-1', 'npm test')]);
});

it('redacts a credential split across fragments and applies the completion input bound', async () => {
  const credential = 'fictional-credential-for-runner-tests';
  const secret = { id: 'secret', name: 'Bash', input: { command: `echo ${credential}` } };
  const large = {
    id: 'large',
    name: 'Write',
    input: { file_path: 'large.ts', content: 'x'.repeat(300 * 1024) },
  };
  const secretInput = JSON.stringify(secret.input);
  const splitAt = secretInput.indexOf(credential) + 12;
  const { recovered } = await interrupt(
    [
      start(secret.id, secret.name, 0),
      ...deltas(secretInput, splitAt),
      stop(),
      start(large.id, large.name, 1),
      ...deltas(JSON.stringify(large.input), 32_768, 1),
      stop(1),
      READY,
    ],
    { SEAT_API_KEY: credential },
  );
  const bounded = boundRunnerCallToolUse(large);
  expect(bounded.limit).not.toBeNull();
  expect(recovered).toEqual([
    expect.objectContaining({
      toolUse: { ...secret, input: { command: 'echo ***REDACTED***' } },
    }),
    expect.objectContaining({ toolUse: bounded.value }),
  ]);
});
