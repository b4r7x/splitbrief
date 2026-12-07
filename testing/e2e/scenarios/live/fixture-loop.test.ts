import { rmSync } from 'node:fs';
import { basename } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runFixtureRow } from '../../helpers/live-cli-harness.js';
import { copyLiveArtifacts, requireLiveTools } from '../../helpers/live-harness.js';
import {
  assertFixtureQuality,
  assertPlainStdout,
  assertSessionDir,
  assertWorkingTree,
} from '../../helpers/run-dir-assertions.js';

const fixtureLiveOn =
  process.env.SPLITBRIEF_REAL_CLI_E2E === '1' && process.env.SPLITBRIEF_LIVE_FIXTURE === '1';
const itFixture = fixtureLiveOn ? it : it.skip;
if (!fixtureLiveOn) {
  console.log('skipped: SPLITBRIEF_REAL_CLI_E2E=1 and SPLITBRIEF_LIVE_FIXTURE=1 are not both set');
}

const crew = {
  plan: { tool: 'claude-code', model: 'opus' },
  build: { tool: 'command-code', model: 'deepseek/deepseek-v4.1-flash-fast' },
  review: { tool: 'codex', model: 'gpt-6.2-sol' },
};
const timeoutMs = 900_000;

describe('live fixture loop', () => {
  itFixture(
    'adds and tests the health endpoint through the plain CLI',
    async (ctx) => {
      await requireLiveTools([crew.plan.tool, crew.build.tool, crew.review.tool], ctx.signal);
      const run = await runFixtureRow({
        crew,
        feature:
          'Add a GET /api/health endpoint that returns { status: "ok", uptime: process.uptime() } and a node:test case for it in test/server.test.mjs',
        timeoutMs,
      });
      try {
        expect(run.exitCode).toBe(0);
        expect(run.stderr).not.toMatch(/Run readiness blocked|BLOCKED:/);
        const completed = assertPlainStdout(run.stdout);
        const tasks = assertSessionDir(run.sessionDir, {
          expectedBriefs: { min: 1, max: 3 },
          completed,
        });
        await assertFixtureQuality(run.projectDir);
        assertWorkingTree(run.projectDir, tasks);
      } finally {
        try {
          copyLiveArtifacts({
            projectDir: run.projectDir,
            sessionId: basename(run.sessionDir),
            rowId: 'fixture-claude-cmd-codex',
          });
        } finally {
          rmSync(run.tmpDir, { recursive: true, force: true });
        }
      }
    },
    timeoutMs,
  );
});
