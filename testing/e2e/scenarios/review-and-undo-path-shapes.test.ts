import { mkdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { makeCtx, runCommandInTest } from '#testing/helpers/runtime-commands.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { reviewPacketJsonPath } from '../../../src/core/paths.js';
import { createRuntimeCommands } from '../../../src/core/runtime/commands/registry.js';
import { ReviewPacketSchema } from '../../../src/core/schemas/review/packet.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { rejectRun } from '../../../src/features/workflow/result/run-commands.js';
import { routerStore } from '../../../src/stores/navigation/router.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

let fixture: StopContinueFixture | undefined;

afterEach(() => {
  resetAllStores();
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
});

function project() {
  return createStopContinueFixture(
    () => `import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
if (existsSync('legacy/old.ts')) {
  rmSync('legacy', { recursive: true });
  writeFileSync('legacy', 'replacement');
}
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
`,
    { isolation: 'staged-copy', builtCli: true },
  );
}

async function start(target: StopContinueFixture) {
  const started = await cli(target, ['start', 'smoke']);
  expect(started.exitCode, started.stdout + started.stderr).toBe(0);
  const sessionId = readActive(target.projectDir);
  if (sessionId === null) throw new Error('Missing run');
  return { projectDir: target.projectDir, sessionId };
}

function withLegacyFolder() {
  const target = project();
  mkdirSync(join(target.projectDir, 'legacy'));
  writeFileSync(join(target.projectDir, 'legacy/old.ts'), 'export const old = true;\n');
  return target;
}

it('review F1: final review attributes a deleted child to the task that replaced its folder', async () => {
  fixture = withLegacyFolder();
  const ref = await start(fixture);
  const packet = ReviewPacketSchema.parse(
    JSON.parse(readFileSync(reviewPacketJsonPath(ref), 'utf8')),
  );
  expect(packet.changes.provenance?.promotedFiles).toContain('legacy/old.ts');
});

it('review F2: Undo Apply names both children of a circular symlink', async () => {
  fixture = project();
  const ref = await start(fixture);
  const applied = await cli(fixture, ['continue', ref.sessionId, '--action', 'apply']);
  expect(applied.exitCode, applied.stdout + applied.stderr).toBe(0);
  const run = readRunRecord(ref, false);
  expect(run.status).toEqual({ kind: 'closed', as: 'applied' });
  routerStore.init({ screen: 'workflow', run, execution: { kind: 'at-rest' } });
  const src = join(ref.projectDir, 'src');
  rmSync(src, { recursive: true });
  symlinkSync('src', src);
  const messages: string[] = [];
  const report = (message: string) => {
    messages.push(message);
  };
  const ctx = makeCtx({
    rejectRun: () => rejectRun(ref.projectDir, ref.sessionId),
    setFeedbackError: report,
    setFeedbackMessage: report,
  });
  await runCommandInTest({
    commands: createRuntimeCommands(ctx),
    raw: '/run reject confirm',
    screen: 'workflow',
    onError: report,
  });
  expect(messages).toEqual([
    `Apply undone: nothing to put back; left as you changed them: ${GREET_FILE}, ${MARKER_FILE}.`,
  ]);
  expect(readlinkSync(src)).toBe('src');
});

it('review F3: Apply writes the remaining files when the checkout holds the same replacement', async () => {
  fixture = withLegacyFolder();
  const ref = await start(fixture);
  const legacy = join(ref.projectDir, 'legacy');
  rmSync(legacy, { recursive: true });
  writeFileSync(legacy, 'replacement');
  const result = await cli(fixture, ['continue', ref.sessionId, '--action', 'apply']);
  expect(result.exitCode, result.stdout + result.stderr).toBe(0);
  expect(readFileSync(fixture.greetPath, 'utf8')).toBe(GREET_SOURCE);
});
