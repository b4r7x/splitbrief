import { existsSync, mkdirSync } from 'node:fs';
import { readReviewRecord } from '../../../src/core/review/store.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { seedSignInFile } from '#testing/helpers/sign-in-home.js';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { createStdoutJsonSink } from '../../../src/engine/events/sinks/stdout-json.js';
import { createStdoutTextSink } from '../../../src/engine/events/sinks/stdout-text.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../src/lib/terminal/typeahead-grace.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { TUI_SHOTS_PNG } from '#testing/helpers/tui-shots-renders.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
} from '../helpers/stop-continue-fixture.js';

const VIEWPORT = { cols: 120, rows: 40 };
const QUESTION = 'Keep the lowercase greeting?';
const ANSWER = 'KEEP_LOWERCASE';

/** The text of the `## Renders` section; the Checks Log of the same prompt lists every run. */
function rendersOf(prompt: string): string {
  return prompt.slice(prompt.indexOf('## Renders'), prompt.indexOf('## Instructions'));
}

it.each([
  {
    name: 'a path reviewer reads the current render after a reviewer question',
    reads: true,
    isolation: 'none',
  },
  {
    name: 'a path reviewer claiming pass without reading leaves the criterion unverified',
    reads: false,
    isolation: 'none',
  },
  {
    name: 'a path reviewer reads the current render after a reviewer question',
    reads: true,
    isolation: 'worktree',
  },
  {
    name: 'a path reviewer claiming pass without reading leaves the criterion unverified',
    reads: false,
    isolation: 'worktree',
  },
  {
    name: 'Command Code reads the checkout render during worktree review',
    reads: true,
    isolation: 'worktree',
    tool: 'command-code',
  },
  {
    name: 'Command Code reuses the check and render after recreating a deleted profile directory',
    reads: true,
    isolation: 'worktree',
    tool: 'command-code',
    removeProfile: true,
  },
  {
    name: 'Command Code reads the render named by the checkout review',
    reads: true,
    isolation: 'none',
    tool: 'command-code',
  },
  {
    name: 'Command Code cannot verify a render from a text diagnostic',
    reads: false,
    isolation: 'none',
    tool: 'command-code',
  },
  {
    name: 'REVIEW credits a late relative read',
    reads: true,
    isolation: 'worktree',
    lateRelativeRead: true,
  },
] as const)('$name ($isolation)', async (scenario) => {
  const { reads, isolation } = scenario;
  const tool = 'tool' in scenario ? scenario.tool : 'cursor';
  const lateRelativeRead = 'lateRelativeRead' in scenario;
  const removeProfile = 'removeProfile' in scenario;
  const profileDir = '.commandcode/taste';
  const profile = join(profileDir, 'taste.md');
  const target = createStopContinueFixture(
    () => `import { existsSync, mkdirSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
if (${removeProfile}) {
  const dir = ${JSON.stringify(profileDir)};
  const file = ${JSON.stringify(profile)};
  if (existsSync(file)) {
    unlinkSync(file);
    rmdirSync(dir);
  } else {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, 'Project preference');
  }
}
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
`,
    { isolation },
  );
  // Each render writes under .test-artifacts/; unignored, it would change the candidate.
  writeFileSync(join(target.projectDir, '.git', 'info', 'exclude'), '.test-artifacts/\n');
  const trustHome = useTrustHome('review-verify-render');
  const planner = join(target.tmpDir, 'planner.mjs');
  const render = join(target.tmpDir, 'render.mjs');
  const renders = join(target.tmpDir, 'renders.txt');
  const bin = join(target.tmpDir, 'bin');
  mkdirSync(bin);
  seedSignInFile(trustHome.home, tool, { xdgConfigHome: join(trustHome.home, 'xdg') });
  const calls = join(target.tmpDir, 'review-prompts.jsonl');
  const [task] = PLAN_ANSWER.result.tasks;
  if (task === undefined) throw new Error('the fixture plan has no task');
  const executions = join(target.tmpDir, 'check-executions.txt');
  const checkScript = 'tools/profile.test.mjs';
  const renderCheck = { id: 'T001-R1', kind: 'render', value: 'greet-card' };
  const verifyId = removeProfile ? 'T002-K1' : renderCheck.id;
  const tasks = removeProfile
    ? [
        { ...task, suggestedFiles: [...task.suggestedFiles, profile] },
        {
          ...task,
          id: 'T002',
          title: 'Remove the profile',
          suggestedFiles: [profile],
          dependsOn: [task.id],
          batch: 2,
          checks: [{ id: verifyId, kind: 'cmd', value: `node --test ${checkScript}` }, renderCheck],
        },
      ]
    : [{ ...task, checks: [...task.checks, renderCheck] }];
  if (removeProfile) {
    writeFileSync(
      join(target.projectDir, checkScript),
      `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(executions)}, 'run\\n');
`,
    );
  }
  const plan = {
    result: {
      ...PLAN_ANSWER.result,
      criteria: PLAN_ANSWER.result.criteria.map((criterion) => ({
        ...criterion,
        checkIds: [...criterion.checkIds, 'T001-R1'],
      })),
      tasks,
    },
  };
  const verdict = passingVerdict({
    kind: 'final',
    taskIds: tasks.map(({ id }) => id),
    criterionIds: ['C1'],
  });
  const unverified = {
    id: 'F1',
    kind: 'unverified',
    severity: 'minor',
    taskId: 'T001',
    file: null,
    line: null,
    text: removeProfile
      ? 'Verify the cleanup check.'
      : 'Render greet-card again to confirm the card.',
    acceptance: null,
    checkIds: [verifyId],
    criterionId: null,
  };
  writeFileSync(
    planner,
    `for await (const chunk of process.stdin) void chunk;
process.stdout.write(${JSON.stringify(JSON.stringify(plan))});
`,
  );
  // Each call writes its PNG under run-<call number>, so a prompt names the run it shows.
  writeFileSync(
    render,
    `import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [, , id, out] = process.argv;
const log = ${JSON.stringify(renders)};
const run = (existsSync(log) ? readFileSync(log, 'utf8').split('\\n').filter(Boolean).length : 0) + 1;
appendFileSync(log, id + '\\n');
mkdirSync(join(out, 'run-' + run), { recursive: true });
writeFileSync(join(out, 'run-' + run, 'frame.png'), Buffer.from(${JSON.stringify(TUI_SHOTS_PNG.toString('base64'))}, 'base64'));
`,
  );
  writeFakeNodeCli(
    bin,
    tool === 'cursor' ? 'cursor-agent' : 'cmd',
    `
const { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { relative } = require('node:path');
const commandCode = ${tool === 'command-code'};
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log(${JSON.stringify(CLI_TOOL_CATALOG[tool].compatibility.testedVersion)}); process.exit(0); }
if (args.includes('status')) {
  console.log(commandCode ? JSON.stringify({ authenticated: true, user: 'fixture@example.com' }) : 'Logged in as fixture@example.com');
  process.exit(0);
}
if (args.includes('--list-models')) { console.log('auto - Auto'); process.exit(0); }
if (!args.includes(commandCode ? '-p' : '--print')) throw new Error('Unexpected review invocation');
if (${removeProfile} && !existsSync(${JSON.stringify(profileDir)})) {
  mkdirSync(${JSON.stringify(profileDir)}, { recursive: true });
  writeFileSync(${JSON.stringify(profile)}, '');
}
const prompt = readFileSync(0, 'utf8');
const answered = prompt.includes(${JSON.stringify(ANSWER)});
const list = prompt.split('\\nAttached image paths\\n').at(1);
const paths = list === undefined ? [] : JSON.parse(list);
const scenario = prompt.match(/^- greet-card → (.+)$/m)?.[1];
const images = scenario === undefined || scenario === 'no image produced' ? [] : scenario.startsWith('"') ? [JSON.parse(scenario)] : (() => {
  const mapping = prompt.split('\\n').find((line) => line.startsWith(scenario + ' = attached image '));
  if (mapping === undefined) throw new Error('The render reference has no delivered image: ' + scenario);
  return [paths[Number(mapping.split(' = attached image ')[1]) - 1]];
})();
const opened = [];
if (${lateRelativeRead}) for (let index = 0; index < 256; index += 1) {
  console.log(JSON.stringify({
    type: 'tool_call', subtype: 'completed', call_id: 'grep-' + index,
    tool_call: { grepToolCall: { args: {}, result: {} } },
  }));
}
if (!answered || ${reads} || commandCode) for (const path of images) {
  if (commandCode) {
    const event = (type, fields) => console.log(JSON.stringify({
      type: 'event', event: { type, toolCallId: 'read-1', toolName: 'read_file', ...fields },
    }));
    const roots = [process.cwd(), ...args.flatMap((arg, index) => arg === '--add-dir' ? [args[index + 1]] : [])];
    const inside = roots.some((root) => !relative(root, path).startsWith('..'));
    event('tool_queued', { input: { file_path: path } });
    if (!inside) {
      event('tool_denied', {});
    } else if (answered && !${reads}) {
      event('tool_completed', { result: [{ type: 'text', text: 'Could not attach the render' }] });
    } else {
      const data = readFileSync(path).toString('base64');
      if (data !== ${JSON.stringify(TUI_SHOTS_PNG.toString('base64'))}) throw new Error('Unexpected render bytes');
      opened.push(path);
      event('tool_completed', { result: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data } }] });
    }
  } else {
    const fileSize = readFileSync(path).length;
    opened.push(path);
    const readPath = ${lateRelativeRead} ? relative(process.cwd(), path) : path;
    console.log(JSON.stringify({
      type: 'tool_call', subtype: 'completed', call_id: 'read-' + opened.length,
      tool_call: { readToolCall: { args: { path: readPath }, result: { success: { path: readPath, fileSize } } } },
    }));
  }
}
appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ prompt, opened }) + '\\n');
const result = answered
  ? ${JSON.stringify(JSON.stringify({ ...verdict, rejected: [{ findingId: 'A1', reason: 'The answer keeps the greeting as built.' }] }))}
  : ${JSON.stringify(JSON.stringify({ ...verdict, findings: [unverified], ask: { question: QUESTION, whyOnlyUserCanAnswer: 'The user chooses the casing.' } }))};
if (commandCode) {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', finalText: result }));
} else {
  console.log(JSON.stringify({ type: 'assistant', message: { content: result } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result, is_error: false }));
}
`,
  );
  const config = loadConfig(target.projectDir).config;
  if (config.planner.kind !== 'shell') throw new Error('Expected the fixture shell planner');
  writeConfig(target.projectDir, {
    ...config,
    planner: { ...config.planner, args: [planner] },
    validation: { ...config.validation, render: `node ${render} {id} {out}` },
    reviewer: { kind: 'cli', tool },
  });
  try {
    const offline = join(target.tmpDir, 'offline.mjs');
    writeFileSync(
      offline,
      "globalThis.fetch = async () => { throw new Error('Network disabled'); };\n",
    );
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(trustHome.home, [bin]),
      XDG_STATE_HOME: target.stateHome,
    };
    await trustDeclaredRunners({
      projectDir: target.projectDir,
      config: loadConfig(target.projectDir).config,
      pathEnv: env.PATH ?? '',
    });
    await runWithPtyChild(
      {
        requirement: 'required',
        argv: [
          '--import',
          'tsx',
          '--import',
          offline,
          'src/cli.ts',
          'start',
          'smoke',
          '--allow-repo-runners',
          '--project',
          target.projectDir,
        ],
        spawnOptions: {
          name: 'xterm-256color',
          ...VIEWPORT,
          cwd: resolve(import.meta.dirname, '../../..'),
          env,
        },
      },
      async (child) => {
        const exit = Promise.withResolvers<PtyExitEvent>();
        let outcome: PtyExitEvent | undefined;
        const display = ptyScreen(child, VIEWPORT);
        const { screen } = display;
        const exitListener = child.onExit((event) => {
          outcome = event;
          exit.resolve(event);
        });
        try {
          await display.until(
            () => expect(screen()).toContain('Waiting for your answer · Review'),
            { timeout: 45_000 },
          );
          expect(screen()).toContain(QUESTION);
          const inputReadyAt = performance.now() + PROMPT_TYPEAHEAD_GRACE_MS;
          await expect.poll(() => performance.now()).toBeGreaterThanOrEqual(inputReadyAt);
          child.write(ANSWER);
          await display.until(() => expect(screen()).toContain(ANSWER), { timeout: 1_000 });
          child.write('\r');
          await display.until(
            () => expect(screen()).toMatch(/Final review re-run (passed|failed)/),
            { timeout: 45_000 },
          );
          if (removeProfile) expect.soft(readFileSync(executions, 'utf8')).toBe('run\n');
          expect
            .soft(screen())
            .toContain(reads ? 'Final review re-run passed' : 'Final review re-run failed');
          if (!removeProfile)
            expect(screen().match(/Render greet-card · rendered/g)).toHaveLength(2);
          child.write('\x11');
          await expect.poll(() => outcome, { timeout: 10_000 }).toBeDefined();
          if (reads) expect.soft(outcome?.exitCode, screen()).toBe(0);
        } finally {
          if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
          await reapOrphanRunners(target.projectDir);
          exitListener.dispose();
          display.dispose();
        }
      },
    );
    const sessionId = readdirSync(sessionsRoot(target.projectDir))[0];
    if (sessionId === undefined) throw new Error('CLI started without a run');
    expect(readFileSync(renders, 'utf8')).toBe('greet-card\n'.repeat(removeProfile ? 1 : 2));
    const captured = readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { prompt: string; opened: string[] });
    expect(captured).toHaveLength(2);
    const asked = captured[0]?.prompt ?? '';
    const answered = captured[1]?.prompt ?? '';
    if (tool === 'command-code' && isolation === 'worktree') {
      for (const call of captured) {
        expect.soft(call.opened).toEqual([expect.stringContaining('call-images-')]);
        expect(call.opened.every((path) => !existsSync(path))).toBe(true);
      }
    } else {
      expect(captured[0]?.opened).toEqual([expect.stringContaining(join('run-1', 'frame.png'))]);
      expect(captured[1]?.opened).toEqual(
        reads ? [expect.stringContaining(join('run-2', 'frame.png'))] : [],
      );
    }
    expect(readReviewRecord({ projectDir: target.projectDir, sessionId })).toMatchObject({
      outcome: reads ? 'pass' : 'fail',
      verdict: {
        criteria: [expect.objectContaining({ id: 'C1', status: reads ? 'pass' : 'unverified' })],
      },
    });
    for (const prompt of [asked, answered]) {
      const render = rendersOf(prompt);
      const reference = render.match(/^- greet-card → (\[image:[^\]]+\])$/m)?.[1];
      expect(reference).toBeDefined();
      expect(prompt).toContain(reference + ' = attached image 1');
      expect(render).not.toContain('frame.png');
    }
    if (tool === 'command-code' && isolation === 'worktree') {
      expect(captured[0]?.opened[0]).not.toBe(captured[1]?.opened[0]);
    }
    expect(asked).not.toMatch(/^- T001-R1 \(exit 0\): /m);
    expect(answered).toContain(`- ${verifyId} (exit 0): `);
    const { events } = await readRunEvents({ projectDir: target.projectDir, sessionId });
    const recordedReads = events.flatMap((event) =>
      event.type === 'runner_call_tool_use' &&
      event.stage === 'done' &&
      (event.toolUse.name === 'read' || event.toolUse.name === 'read_file')
        ? [event.toolUse]
        : [],
    );
    expect(recordedReads).toHaveLength(reads || tool === 'command-code' ? 2 : 1);
    const reviewed = events.findLast((event) => event.type === 'review_completed');
    if (reviewed === undefined) throw new Error('Missing the recorded review verdict');
    expect(reviewed).toMatchObject({
      verdict: reads ? 'pass' : 'fail',
      ...(!reads && { findings: { unverifiedCriteria: 1 } }),
    });
    const plain = new PassThrough();
    const json = new PassThrough();
    createStdoutTextSink({ output: plain })(reviewed);
    createStdoutJsonSink({ output: json })(reviewed);
    expect(plain.read()?.toString()).toContain(reads ? 'review: passed' : 'review: failed');
    expect(JSON.parse(json.read()?.toString() ?? '')).toMatchObject({
      type: 'event',
      data: { type: 'review_completed', verdict: reads ? 'pass' : 'fail' },
    });
    expect(
      events.flatMap((event) =>
        event.type === 'full_suite' && event.id === 'T001-R1' && event.status === 'running'
          ? [event.moment]
          : [],
      ),
    ).toEqual(removeProfile ? ['plan'] : ['plan', 'verify']);
  } finally {
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});
