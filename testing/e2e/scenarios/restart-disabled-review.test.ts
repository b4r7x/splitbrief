import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { configPath } from '../../../src/core/config/load/document.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { detectAvailableCliTools } from '../../../src/engine/detection/detect.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { rememberDetectedTools } from '#testing/helpers/factories/detection.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome as createTrustHome } from '#testing/helpers/trust-home.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../helpers/stop-continue-fixture.js';

const primary = { kind: 'cli', tool: 'codex', model: 'gpt-5-codex' } as const;
const fallback = { tool: 'codex', model: 'gpt-6.1-sol' } as const;
const options = { json: true, timeoutMs: 90_000 };

async function replay(
  run: (target: ReturnType<typeof createStopContinueFixture>) => Promise<void>,
) {
  const target = createStopContinueFixture(() => '', { isolation: 'none', builtCli: true });
  const home = createTrustHome('restart-disabled-review');
  const bin = join(target.tmpDir, 'bin');
  mkdirSync(bin);
  const restorePath = activateSafeCliShimPath(bin);
  try {
    mkdirSync(join(home.home, '.codex'));
    writeFileSync(join(home.home, '.codex', 'auth.json'), '{"fixture":true}\n');
    const offline = join(target.tmpDir, 'offline.mjs');
    writeFileSync(offline, "globalThis.fetch = async () => { throw new Error('Offline'); };");
    vi.stubEnv('NODE_OPTIONS', `--import=${offline}`);
    writeFakeNodeCli(
      bin,
      'codex',
      `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('codex ${CLI_TOOL_CATALOG.codex.compatibility.testedVersion}');
else if (args[0] === 'login') console.log('Logged in using ChatGPT');
else if (args[0] === '--help') {
  const replacement = ${JSON.stringify(configPath(target.tmpDir))};
  const first = ${JSON.stringify(join(target.tmpDir, 'first-help'))};
  if (fs.existsSync(replacement)) {
    if (fs.existsSync(first)) fs.renameSync(replacement, ${JSON.stringify(configPath(target.projectDir))});
    else fs.writeFileSync(first, '');
  }
} else if (args.includes('exec')) {
  fs.readFileSync(0, 'utf8');
  if (args.includes(${JSON.stringify(primary.model)})) {
    console.log(JSON.stringify({type: 'error', message: 'Insufficient Balance'}));
    process.exit(1);
  }
  fs.mkdirSync('src', {recursive: true});
  fs.writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
  fs.writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
  console.log(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: 'Implemented the greeting helper.'}}));
  console.log(JSON.stringify({type: 'turn.completed', usage: {input_tokens: 100, output_tokens: 40}}));
} else process.exit(1);`,
    );
    const tools = await detectAvailableCliTools({
      projectDir: target.projectDir,
      tools: ['codex'],
    });
    await rememberDetectedTools(target.projectDir, tools);
    await run(target);
  } finally {
    vi.unstubAllEnvs();
    restorePath();
    home.restore();
    cleanupTempDir(target.tmpDir);
  }
}

it('review F1: keeps the REVIEW halt when the operator disables the prepared reviewer', async () => {
  await replay(async (target) => {
    const initial = loadConfig(target.projectDir).config;
    writeConfig(target.projectDir, {
      ...initial,
      implementer: { ...primary, model: fallback.model, contextLength: 200_000 },
      reviewer: { ...primary, fallback },
    });
    const start = await cli(target, ['start', 'review switch', '--on-seat-down', 'halt'], options);
    const [sessionId] = readdirSync(sessionsRoot(target.projectDir));
    if (!sessionId) throw new Error(start.stderr);
    const ref = { projectDir: target.projectDir, sessionId };
    const halt = loadState(ref)?.pendingRecovery;
    expect(halt?.switchSeat, start.stdout).toMatchObject({
      seat: 'review',
      auto: { candidate: fallback },
    });

    const config = loadConfig(target.projectDir).config;
    writeConfig(target.projectDir, { ...config, reviewer: config.planner });
    writeConfig(target.tmpDir, { ...config, reviewer: 'none' });
    const result = await cli(target, ['continue', sessionId], options);
    expect(loadConfig(target.projectDir).config.reviewer).toBe('none');
    expect(result.stdout).not.toContain('"type":"seat_switched"');
    expect(loadState(ref)?.pendingRecovery).toEqual(halt);
  });
});

it('review F2: keeps the BUILD halt when the operator removes the prepared profile table', async () => {
  await replay(async (target) => {
    const initial = loadConfig(target.projectDir).config;
    const halted = { ...primary, fallback, contextLength: 200_000 };
    const recorded = {
      ...halted,
      model: fallback.model,
      fallback: { tool: primary.tool, model: primary.model },
    };
    const config = { ...initial, implementer: recorded };
    writeConfig(target.projectDir, {
      ...config,
      implementerProfiles: { default: 'large', profiles: { large: halted } },
    });
    const start = await cli(target, ['start', 'profile switch', '--on-seat-down', 'halt'], options);
    const [sessionId] = readdirSync(sessionsRoot(target.projectDir));
    if (!sessionId) throw new Error(start.stderr);
    const ref = { projectDir: target.projectDir, sessionId };
    const halt = loadState(ref)?.pendingRecovery;
    expect(halt, start.stdout).toMatchObject({
      selectedImplementerProfile: 'large',
      switchSeat: { seat: 'build', auto: { candidate: fallback } },
    });

    writeConfig(target.projectDir, {
      ...config,
      implementerProfiles: { default: 'large', profiles: { large: recorded } },
    });
    writeConfig(target.tmpDir, config);
    const result = await cli(target, ['continue', sessionId], options);
    expect(loadConfig(target.projectDir).config.implementerProfiles).toBeUndefined();
    expect(result.stdout).not.toContain('"type":"seat_switched"');
    expect(loadState(ref)?.pendingRecovery).toEqual(halt);
  });
});
