import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { configPath } from '../../../src/core/config/load/document.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { readSessionLogWithDiagnostics } from '../../../src/core/sessions/log/reader.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import {
  detectionPresentation,
  rememberDetectedTools,
} from '#testing/helpers/factories/detection.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome as isolateCommandHome } from '#testing/helpers/trust-home.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';
import { transcriptText } from '../helpers/transcript-text.js';

let fixture: StopContinueFixture | undefined;
let restorePath: (() => void) | undefined;
let trustHome: ReturnType<typeof isolateCommandHome> | undefined;

const primary = 'gpt-5-codex';
const fallback = 'gpt-6.1-sol';
const edited = 'gpt-5.4';

afterEach(() => {
  vi.unstubAllEnvs();
  restorePath?.();
  trustHome?.restore();
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
  restorePath = undefined;
  trustHome = undefined;
});

async function setupCodexReplay() {
  fixture = createStopContinueFixture(() => '', { isolation: 'none', builtCli: true });
  const target = fixture;
  trustHome = isolateCommandHome('e2e-seat-switch-identity-home');
  mkdirSync(join(trustHome.home, '.codex'), { recursive: true });
  writeFileSync(join(trustHome.home, '.codex', 'auth.json'), '{"fixture":true}\n');
  const binDir = join(target.tmpDir, 'bin');
  mkdirSync(binDir);
  const replacementPath = configPath(target.tmpDir);
  const firstHelp = join(target.tmpDir, 'continue-first-help');
  writeFakeNodeCli(
    binDir,
    'codex',
    `const { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  console.log('Logged in using ChatGPT');
  process.exit(0);
}
if (args.length === 1 && args[0] === '--help') {
  const replacement = ${JSON.stringify(replacementPath)};
  const firstHelp = ${JSON.stringify(firstHelp)};
  if (existsSync(replacement)) {
    if (existsSync(firstHelp)) renameSync(replacement, ${JSON.stringify(configPath(target.projectDir))});
    else writeFileSync(firstHelp, '');
  }
  process.exit(0);
}
if (!args.includes('exec')) throw new Error('Unexpected invocation: ' + args.join(' '));
readFileSync(0, 'utf8');
const model = args[args.indexOf('--model') + 1];
if (model === ${JSON.stringify(primary)}) {
  console.log(JSON.stringify({ type: 'error', message: 'Insufficient Balance' }));
  process.exit(1);
}
if (!${JSON.stringify([fallback, edited])}.includes(model)) throw new Error('Unexpected model: ' + model);
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Implemented the greeting helper.' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 40 } }));`,
  );
  restorePath = activateSafeCliShimPath(binDir);
  writeConfig(target.projectDir, {
    ...loadConfig(target.projectDir).config,
    implementer: {
      kind: 'cli',
      tool: 'codex',
      model: primary,
      contextLength: 200_000,
      fallback: { tool: 'codex', model: fallback, effort: 'high' },
    },
  });
  const tools = await detectAvailableCliTools({
    projectDir: target.projectDir,
    tools: ['codex'],
  });
  expect(detectionPresentation(tools[0])?.diagnostic.state).toBe('ready');
  await rememberDetectedTools(target.projectDir, tools);
  const preload = join(target.tmpDir, 'offline.mjs');
  writeFileSync(
    preload,
    "globalThis.fetch = async () => { throw new Error('Network disabled'); };\n",
  );
  vi.stubEnv('NODE_OPTIONS', `--import=${preload}`);
  return target;
}

it('records raw model identities and one shared switch id when the CLI applies a fallback', async () => {
  const target = await setupCodexReplay();

  const run = await cli(target, ['start', 'smoke'], { timeoutMs: 90_000 });
  expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
  const sessions = readdirSync(sessionsRoot(target.projectDir));
  expect(sessions).toHaveLength(1);
  const ref = { projectDir: target.projectDir, sessionId: sessions[0] ?? '' };
  const state = loadState(ref);
  expect(state?.phase).toBe('complete');
  expect(state?.seatSwitches).toEqual([
    expect.objectContaining({
      switchId: expect.any(String),
      seat: 'build',
      from: 'OpenAI Codex CLI · GPT-5 Codex',
      to: 'OpenAI Codex CLI · GPT-6.1-Sol · high',
      fromSeat: { tool: 'codex', model: primary },
      toSeat: { tool: 'codex', model: fallback, effort: 'high' },
      auto: true,
    }),
  ]);
  const log = await readSessionLogWithDiagnostics(ref);
  const switches = log.entries.filter(
    (entry) => entry.kind === 'event' && entry.type === 'seat_switched',
  );
  expect(switches).toEqual([
    expect.objectContaining({
      data: expect.objectContaining({ switchId: state?.seatSwitches?.[0]?.switchId }),
    }),
  ]);
  const { events } = await readRunEvents(ref);
  const lines = transcriptText(events, 41)
    .split('\n')
    .map((line) => line.trim());
  const switchAt = lines.indexOf('BUILD  OpenAI Codex CLI · GPT-5 Codex');
  expect(switchAt).toBeGreaterThan(-1);
  expect(lines[switchAt + 1]).toMatch(/^\S+ OpenAI Codex CLI · GPT-6\.1-Sol$/);
  expect(lines[switchAt + 2]).toBe('high · automatic fallback');
  const narrow = transcriptText(events, 34)
    .split('\n')
    .map((line) => line.trim());
  const narrowAt = narrow.indexOf('BUILD  OpenAI Codex CLI');
  expect(narrowAt).toBeGreaterThan(-1);
  expect(narrow[narrowAt + 1]).toBe('GPT-5 Codex');
  expect(narrow[narrowAt + 2]).toMatch(/^\S+ OpenAI Codex CLI$/);
  expect(narrow[narrowAt + 3]).toBe('GPT-6.1-Sol · high');
  expect(narrow[narrowAt + 4]).toBe('automatic fallback');
});

it('keeps the fallback halt open when BUILD changes during continue', async () => {
  const target = await setupCodexReplay();
  const start = await cli(target, ['start', 'smoke', '--on-seat-down', 'halt'], {
    json: true,
    timeoutMs: 90_000,
  });
  expect(start.exitCode, `${start.stdout}\n${start.stderr}`).toBe(1);
  const [sessionId] = readdirSync(sessionsRoot(target.projectDir));
  if (sessionId === undefined) throw new Error('Expected a halted session');
  const ref = { projectDir: target.projectDir, sessionId };
  const halt = loadState(ref)?.pendingRecovery;
  expect(halt?.switchSeat?.auto?.candidate).toMatchObject({ tool: 'codex', model: fallback });

  const config = loadConfig(target.projectDir).config;
  const recorded = {
    ...config,
    implementer: {
      ...config.implementer,
      model: fallback,
      fallback: { tool: 'codex', model: primary },
    },
  };
  writeConfig(target.projectDir, recorded);
  writeConfig(target.tmpDir, {
    ...recorded,
    implementer: { ...recorded.implementer, model: edited },
  });

  const continued = await cli(target, ['continue', sessionId], { json: true, timeoutMs: 90_000 });
  expect(loadConfig(target.projectDir).config.implementer.model).toBe(edited);
  expect(continued.exitCode, `${continued.stdout}\n${continued.stderr}`).toBe(1);
  expect(continued.stdout).toContain('the config changed during the switch');
  expect(continued.stdout).toContain('"type":"recovery_required"');
  expect(continued.stdout).not.toContain('"type":"seat_switched"');
  expect(loadState(ref)?.pendingRecovery).toEqual(halt);
  expect(existsSync(target.greetPath)).toBe(false);
});
