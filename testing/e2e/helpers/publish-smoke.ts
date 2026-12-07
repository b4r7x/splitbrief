import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import YAML from 'yaml';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { toErrorMessage } from '../../../src/utils/format/errors.js';
import { evaluateTsArtifact } from './artifact-assertions.js';
import {
  copyLiveArtifacts,
  executeLiveWorkflow,
  liveSessionFailureReason,
  requireLiveTools,
  runLiveRowWithDeadline,
} from './live-harness.js';

export const PUBLISH_ARTIFACT_ID = 'publish-smoke-claude-code';

export async function runPublishSmoke(timeoutMs: number): Promise<void> {
  await runLiveRowWithDeadline({
    timeoutMs,
    run: async (signal) => {
      await requireLiveTools(['claude-code'], signal);
      resetAllStores();
      const projectDir = createTempDir('publish-smoke');
      let sessionId: string | undefined;
      try {
        createTestGitRepo(projectDir);
        writeFileSync(
          join(projectDir, 'validate.mjs'),
          [
            "const { liveEasy } = await import('./src/live-easy.ts');",
            "if (liveEasy !== 'live-easy') process.exit(1);",
            '',
          ].join('\n'),
        );
        const planner = { kind: 'cli', tool: 'claude-code', model: 'opus' } as const;
        const config = makeConfig({
          planner,
          implementer: { ...planner, model: 'sonnet', contextLength: 4096 },
          reviewer: planner,
          validation: { endChecks: true, testCommand: 'node validate.mjs' },
          workflow: { approve: 'none' },
        });
        mkdirSync(join(projectDir, '.splitbrief'), { recursive: true });
        writeFileSync(join(projectDir, '.splitbrief/config.yaml'), YAML.stringify(config));
        const { summary } = await executeLiveWorkflow({
          projectDir,
          feature:
            'Create src/live-easy.ts exporting a string constant named liveEasy with value "live-easy".',
          effectiveConfig: config,
          signal,
          onSession: (id) => {
            sessionId = id;
          },
        });
        expect(summary.failed).toBe(0);
        expect(summary.totalTasks).toBeGreaterThanOrEqual(1);
        expect(evaluateTsArtifact(join(projectDir, 'src/live-easy.ts'), 'mod.liveEasy')).toBe(
          'live-easy',
        );
        expect(typeof summary.reviewPacket?.finalReviewStatus).toBe('string');
        for (const task of summary.taskBreakdown ?? [])
          expect(task.retryCount).toBeLessThanOrEqual(1);
      } catch (cause) {
        const diagnostic =
          sessionId === undefined
            ? null
            : await liveSessionFailureReason({ projectDir, sessionId });
        const message = toErrorMessage(cause);
        if (diagnostic === null || diagnostic === message) throw cause;
        throw new Error(`${message}\n${diagnostic}`, { cause });
      } finally {
        try {
          if (sessionId !== undefined)
            copyLiveArtifacts({ projectDir, sessionId, rowId: PUBLISH_ARTIFACT_ID });
        } finally {
          cleanupTempDir(projectDir);
        }
      }
    },
  });
}
