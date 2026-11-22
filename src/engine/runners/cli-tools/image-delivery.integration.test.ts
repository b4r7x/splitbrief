import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { trustedShimGate, writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { executableReceipt } from '#testing/helpers/custom-command-based.js';
import { defaultContext, makeConfig } from '#testing/helpers/factories/config.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { admittedCliSeat } from '#testing/helpers/runner-gate.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { CLI_TOOL_CATALOG } from '../../../core/runners/cli-tool/catalog.js';
import type { CliToolId } from '../../../core/runners/cli-tool/types.js';
import type { Attachment } from '../../../core/schemas/attachment.js';
import type { Config } from '../../../core/schemas/config.js';
import { createApiImplementer } from '../../implementers/api.js';
import { resolveCallImages } from '../../orchestrator/call-images.js';
import { createCliImplementer } from '../../implementers/cli.js';
import { createCommandImplementer } from '../../implementers/command-invoke.js';
import type { Implementer } from '../../implementers/types.js';
import { createApiPlanner } from '../../planners/api.js';
import { createClaudeCodePlanner } from '../../planners/claude-code/planner.js';
import { createCliPlanner } from '../../planners/cli.js';
import { createCommandPlanner } from '../../planners/command-invoke.js';
import type { Planner } from '../../planners/types.js';
import { CLI_IMPLEMENTER_ADAPTERS, CLI_PLANNER_ADAPTERS } from './registry.js';
import { typedEntries } from '../../../utils/type-guards.js';

const raw = 'Compare [image:render] with [image:queued].';
const legend = ['[image:render] = attached image 1', '[image:queued] = attached image 2'];
const flags: Partial<Record<CliToolId, string>> = {
  codex: '--image',
  opencode: '--file',
  copilot: '--attachment',
  'kilo-code': '--file',
};
const wireParts = z.array(
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('text'), text: z.string() }),
    z.object({ type: z.literal('image_url'), image_url: z.object({ url: z.string() }) }),
  ]),
);
const claudeParts = z.object({
  message: z.object({
    content: z.array(
      z.discriminatedUnion('type', [
        z.object({ type: z.literal('text'), text: z.string() }),
        z.object({ type: z.literal('image'), source: z.object({ data: z.string() }) }),
      ]),
    ),
  }),
});
const captured = z.object({ args: z.array(z.string()), stdin: z.string() });
const pathList = z.array(z.string());
const openedImages = z.array(z.object({ path: z.string(), bytes: z.string() }));

const cliCases = [
  ...typedEntries(CLI_PLANNER_ADAPTERS).flatMap(([tool, adapter]) =>
    (['PLAN', 'REVIEW'] as const).map((seat) => ({
      tool,
      seat,
      transport: adapter.descriptor.imageInput,
    })),
  ),
  ...typedEntries(CLI_IMPLEMENTER_ADAPTERS).map(([tool, adapter]) => ({
    tool,
    seat: 'BUILD' as const,
    transport: adapter.descriptor.imageInput,
  })),
];
const seats = ['PLAN', 'REVIEW', 'BUILD'] as const;
type Seat = (typeof seats)[number];

function fixture() {
  const root = createTempDir('seat-image-delivery');
  onTestFinished(() => cleanupTempDir(root));
  const shimDir = realpathSync(root);
  const projectDir = join(shimDir, 'project');
  mkdirSync(projectDir);
  const images: Attachment[] = ['render', 'queued'].map((id) => {
    const path = join(projectDir, `${id} "image".png`);
    writeFileSync(path, id);
    return { id, path, kind: 'image', mimeType: 'image/png', sizeBytes: id.length };
  });
  const queued = images[1];
  if (queued === undefined) throw new Error('Missing fixture');
  return { projectDir, shimDir, images, offered: [...images, queued] };
}

function checkLegend(body: string, lines: readonly string[] = legend) {
  expect(body).toContain(raw);
  expect(body.match(/^\[image:.* = attached image \d+$/gm) ?? []).toEqual(lines);
}

async function send(opts: {
  seat: Seat;
  runner: Planner | Implementer;
  config: Config;
  projectDir: string;
  images: Attachment[];
}) {
  const { seat, runner, config, projectDir, images } = opts;
  if ('typedCall' in runner) {
    await runner
      .typedCall({
        seat: seat === 'PLAN' ? 'planner' : 'reviewer',
        projectDir,
        images,
        callbacks: { onOutput() {} },
      })
      .invoke({ prompt: raw });
    return;
  }
  await runner.implement({
    config,
    projectDir,
    images,
    context: defaultContext,
    onOutput() {},
    task: makeTask({ description: raw, suggestedFiles: ['hello.ts'] }),
    changeDetection: 'file-hashes',
  });
}

function recordingShim(shimDir: string, command: string) {
  const capture = join(shimDir, 'delivery.json');
  const path = writeFakeNodeCli(
    shimDir,
    command,
    `
const { readFileSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
const stdin = readFileSync(0, 'utf8');
writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args, stdin }));
if (${JSON.stringify(command)} === 'claude') {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'OK' }));
}
`,
  );
  return { path, read: () => captured.parse(JSON.parse(readFileSync(capture, 'utf8'))) };
}

it.each(cliCases)(
  '$seat $tool delivers the files in legend order',
  async ({ seat, tool, transport }) => {
    const { projectDir, shimDir, images, offered } = fixture();
    const shim = recordingShim(shimDir, CLI_TOOL_CATALOG[tool].command);
    const cliSeat = admittedCliSeat(trustedShimGate({ dir: shimDir, tool }));
    const config = makeConfig({
      planner: { kind: 'cli', tool },
      implementer: { kind: 'cli', tool, contextLength: 32_768 },
    });
    if (config.implementer.kind !== 'cli') throw new Error('Expected CLI fixture config');
    const runner =
      seat === 'BUILD'
        ? createCliImplementer(config.implementer, { cliSeat })
        : tool === 'claude-code'
          ? createClaudeCodePlanner({ cliSeat })
          : createCliPlanner({ config, cliSeat });
    await send({ seat, runner, config, projectDir, images: offered });
    const { args, stdin } = shim.read();
    if (transport === 'stdin') {
      const {
        message: { content },
      } = claudeParts.parse(JSON.parse(stdin));
      checkLegend(content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n'));
      expect(content.flatMap((part) => (part.type === 'image' ? [part.source.data] : []))).toEqual(
        images.map(({ path }) => readFileSync(path, 'base64')),
      );
      return;
    }
    const text =
      tool === 'antigravity'
        ? z.object({ message: z.object({ content: z.string() }) }).parse(JSON.parse(stdin)).message
            .content
        : stdin;
    checkLegend(text);
    if (transport === 'flag') {
      const flag = flags[tool];
      if (flag === undefined) throw new Error(`Missing fixture flag for ${tool}`);
      const paths = args.flatMap((arg, index) => (arg === flag ? [args[index + 1]] : []));
      expect(paths).toEqual(images.map(({ path }) => path));
    } else {
      const paths = pathList.parse(JSON.parse(text.split('\nAttached image paths\n')[1] ?? 'null'));
      expect(paths).toEqual(images.map(({ path }) => path));
    }
  },
);

it.each(seats)('%s API sends the image blocks in legend order', async (seat) => {
  const { projectDir, offered, images } = fixture();
  const requests: unknown[] = [];
  vi.stubGlobal('fetch', async (...args: ConstructorParameters<typeof Request>) => {
    const request = new Request(...args);
    requests.push(await request.json());
    return new Response(
      'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } },
    );
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const api = {
    kind: 'api' as const,
    provider: 'fixture-custom',
    model: 'fixture',
    apiKey: 'fixture-key',
    apiBase: 'http://127.0.0.1:1234/v1',
  };
  const config = makeConfig({ planner: api, implementer: { ...api, contextLength: 32_768 } });
  const runner =
    seat === 'BUILD'
      ? createApiImplementer(config)
      : createApiPlanner(config, seat === 'PLAN' ? 'planner' : 'reviewer');
  await send({ seat, runner, config, projectDir, images: offered });
  expect(requests).toHaveLength(1);
  const message = z
    .object({
      messages: z.array(z.object({ role: z.string(), content: z.unknown() })),
    })
    .parse(requests[0])
    .messages.findLast(({ role }) => role === 'user');
  const content = wireParts.parse(message?.content);
  checkLegend(content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('\n'));
  expect(
    content.flatMap((part) => (part.type === 'image_url' ? [part.image_url.url] : [])),
  ).toEqual(images.map(({ path }) => `data:image/png;base64,${readFileSync(path, 'base64')}`));
});

it.each(seats.flatMap((seat) => (['shell', 'agent'] as const).map((kind) => ({ seat, kind }))))(
  '$seat $kind sends text without image files or a delivery legend',
  async ({ seat, kind }) => {
    const { projectDir, shimDir, offered } = fixture();
    const shim = recordingShim(shimDir, 'text-runner');
    const command = { kind, command: shim.path, model: 'fixture' };
    const config = makeConfig({ planner: command, implementer: command });
    const executable = executableReceipt(shim.path);
    const runner =
      seat === 'BUILD'
        ? createCommandImplementer(config, kind, executable)
        : createCommandPlanner(config, kind, executable);
    await send({ seat, runner, config, projectDir, images: offered });
    const { args, stdin } = shim.read();
    expect(args).toEqual([]);
    checkLegend(stdin, []);
    for (const { path } of offered) expect(stdin).not.toContain(path);
  },
);

it.each(['BUILD', 'REVIEW'] as const)(
  'rr-r14b F1: Codex %s can open both prepared images when the second source disappears at its read',
  async (seat) => {
    const { projectDir, shimDir, images } = fixture();
    const second = images[1];
    if (!second) throw new Error('Expected two images');
    const capture = join(shimDir, 'opened.json');
    writeFakeNodeCli(
      shimDir,
      'codex',
      `
const fs = require('node:fs');
fs.readFileSync(0);
fs.unlinkSync(${JSON.stringify(second.path)});
const opened = process.argv.flatMap((arg, index) => {
  if (arg !== '--image') return [];
  try { return [fs.readFileSync(process.argv[index + 1], 'utf8')]; }
  catch (err) { if (err.code === 'ENOENT') return [err.code]; throw err; }
});
fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify(opened));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Done' } }));
console.log(JSON.stringify({ type: 'turn.completed' }));
`,
    );
    const codex = { kind: 'cli', tool: 'codex' } as const;
    const config = makeConfig({ planner: codex, implementer: codex });
    const cliSeat = admittedCliSeat(trustedShimGate({ dir: shimDir, tool: 'codex' }));
    const prepared = await resolveCallImages({
      carried: [{ images }],
      readsImages: true,
      projectDir,
    });
    const runner =
      seat === 'BUILD'
        ? createCliImplementer(codex, { cliSeat })
        : createCliPlanner({ config, cliSeat });
    const workspaceDir = join(shimDir, 'workspace');
    mkdirSync(workspaceDir);
    await send({ seat, runner, config, projectDir: workspaceDir, images: prepared.images });
    expect(JSON.parse(readFileSync(capture, 'utf8'))).toEqual(['render', 'queued']);
  },
);

it.each([
  { seat: 'BUILD', tool: 'cursor' },
  { seat: 'REVIEW', tool: 'antigravity' },
  { seat: 'BUILD', tool: 'command-code' },
  { seat: 'REVIEW', tool: 'command-code' },
] as const)(
  '$seat $tool opens the prepared paths after the source file changes',
  async ({ seat, tool }) => {
    const { projectDir, shimDir, images } = fixture();
    const workspace = join(shimDir, 'workspace');
    mkdirSync(workspace);
    const capture = join(shimDir, 'opened.json');
    writeFakeNodeCli(
      shimDir,
      CLI_TOOL_CATALOG[tool].command,
      `
const fs = require('node:fs');
const path = require('node:path');
const stdin = fs.readFileSync(0, 'utf8');
const tool = ${JSON.stringify(tool)};
const text = tool === 'antigravity' ? JSON.parse(stdin).message.content : stdin;
const paths = JSON.parse(text.split('\\nAttached image paths\\n')[1]);
for (const source of ${JSON.stringify(images.map((image) => image.path))}) {
  fs.writeFileSync(source, 'replacement');
}
const args = process.argv.slice(2);
const grant = args[args.indexOf('--add-dir') + 1];
const readOnly = tool === 'command-code' && ${seat === 'REVIEW'};
const opened = paths.map((file) => ({
  path: file,
  bytes: readOnly && path.dirname(file) !== grant ? 'denied' : fs.readFileSync(file, 'utf8'),
}));
fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify(opened));
`,
    );
    const cli = { kind: 'cli', tool } as const;
    const config = makeConfig({ planner: cli, implementer: cli });
    const cliSeat = admittedCliSeat(trustedShimGate({ dir: shimDir, tool }));
    const prepared = await resolveCallImages({
      carried: [{ images }],
      readsImages: true,
      projectDir,
    });
    const runner =
      seat === 'BUILD'
        ? createCliImplementer(cli, { cliSeat })
        : createCliPlanner({ config, cliSeat });
    await send({ seat, runner, config, projectDir: workspace, images: prepared.images });
    const opened = openedImages.parse(JSON.parse(readFileSync(capture, 'utf8')));
    expect(opened.map(({ bytes }) => bytes)).toEqual(['render', 'queued']);
    const root = join(realpathSync(homedir()), '.splitbrief', 'clipboard');
    for (const { path } of opened) expect(path.startsWith(root + '/')).toBe(true);
    if (seat === 'REVIEW' && tool === 'command-code') {
      expect(dirname(opened[0]?.path ?? '')).not.toBe(root);
    }
  },
);
