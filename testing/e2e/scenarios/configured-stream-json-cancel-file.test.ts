import {
  STREAM_JSON_CANCEL_READY,
  streamJsonCancelFrames,
} from '#testing/helpers/stream-json-cancel-script.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { expect, it } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import { createStopContinueFixture } from '../helpers/stop-continue-fixture.js';

it('review F1: stopping BUILD saves the recovered file target after a suppressed fragment target', async () => {
  const filePath = 'tsconfig.json';
  const fragments = [
    '{"file_path":"tsconfig.json","content":{"compilerOptions":',
    '{}',
    ',"references":[',
    '{"path":"./lib"}',
    ']}}',
  ];
  const original = streamJsonCancelFrames(true);
  const frames = [
    {
      type: 'stream_event',
      event: {
        index: 0,
        type: 'content_block_start',
        content_block: { type: 'tool_use', id: 'write-1', name: 'write_json', input: {} },
      },
    },
    ...fragments.map((partial_json) => ({
      type: 'stream_event',
      event: {
        index: 0,
        type: 'content_block_delta',
        delta: { type: 'input_json_delta', partial_json },
      },
    })),
    ...original.slice(-2),
  ];
  const stdout = frames.map((frame) => JSON.stringify(frame)).join('\n') + '\n';
  const target = createStopContinueFixture(
    () =>
      `for await (const chunk of process.stdin) void chunk;\nprocess.stdout.write(${JSON.stringify(stdout)}); setInterval(() => {}, 60_000);`,
    { isolation: 'none' },
  );
  const home = useTrustHome('configured-stream-json-cancel');
  const controller = new AbortController();
  let run: ReturnType<typeof spawnCli> | undefined;
  try {
    const { projectDir } = target;
    const { config } = loadConfig(projectDir);
    const implementer = config.implementer;
    if (implementer?.kind !== 'agent') throw new Error('Expected a configured BUILD seat');
    writeConfig(projectDir, {
      ...config,
      implementer: { ...implementer, outputFormat: 'stream-json' },
    });

    let groupPid: number | undefined;
    run = spawnCli({
      args: [
        'dist/cli.js',
        'start',
        'smoke',
        '--plain',
        '--allow-repo-runners',
        '--project',
        projectDir,
      ],
      stateHome: target.stateHome,
      timeoutMs: 60_000,
      reapProjectDir: projectDir,
      signal: controller.signal,
      onSpawn: (pid) => {
        groupPid = pid;
      },
    });
    await expect
      .poll(
        async () => {
          const sessionId = readActive(projectDir);
          if (sessionId === null) return false;
          const { events } = await readRunEvents({ projectDir, sessionId });
          return events.some(
            (event) =>
              event.type === 'runner_call_session_id' &&
              event.role === 'implementer' &&
              event.nativeSessionId === STREAM_JSON_CANCEL_READY,
          );
        },
        { timeout: 30_000 },
      )
      .toBe(true);

    if (groupPid === undefined) throw new Error('The CLI did not report its pid');
    process.kill(-groupPid, 'SIGINT');
    const stopped = await run;
    expect(stopped.exitCode, `${stopped.stdout}\n${stopped.stderr}`).toBe(130);

    const sessionId = readActive(projectDir);
    if (sessionId === null) throw new Error('The stopped run left no active session');
    const { events } = await readRunEvents({ projectDir, sessionId });
    const activity = events
      .filter((event) => event.type === 'runner_call_activity')
      .filter((event) => event.role === 'implementer');
    const targets = activity.flatMap((event) =>
      event.activityId.endsWith(':tool:write-1') && event.target !== undefined
        ? [event.target]
        : [],
    );
    expect(targets).toEqual([filePath]);
  } finally {
    controller.abort();
    await run;
    home.restore();
    cleanupTempDir(target.tmpDir);
  }
}, 70_000);
