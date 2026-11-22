import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { trustedShimGate, writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { admittedCliSeat } from '#testing/helpers/runner-gate.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import {
  pruneClipboardImages,
  registerClipboardProject,
} from '../../../core/attachments/clipboard-retention.js';
import { ensureSessionDir } from '../../../core/sessions/spec-files.js';
import { sessionDir, SESSION_LOG_FILE } from '../../../core/paths.js';
import { resolveCallImages } from '../../orchestrator/call-images.js';
import { publishRunnerCallEvent } from '../../orchestrator/publish/runner.js';
import { createRecoveryBus } from '../../orchestrator/recovery/bus.js';
import { createCliPlanner } from '../../planners/cli.js';

it('review F3: retention reclaims the copy that Cursor read during REVIEW', async () => {
  const home = useTrustHome('cursor-copy-retention');
  try {
    await withTempDir('cursor-image-review', async (dir) => {
      const projectDir = join(realpathSync(dir), 'project');
      mkdirSync(projectDir);
      const sessionId = 'cursor-read';
      await registerClipboardProject(projectDir);
      ensureSessionDir(projectDir, sessionId);
      const bus = createRecoveryBus({ projectDir, sessionId });
      const path = join(projectDir, 'layout.png');
      const receipt = join(dir, 'opened');
      writeFileSync(path, 'image');
      writeFakeNodeCli(
        dir,
        'cursor-agent',
        `
        const { readFileSync, writeFileSync } = require('node:fs');
        const [path] = JSON.parse(readFileSync(0, 'utf8').split('\\nAttached image paths\\n')[1]);
        const bytes = readFileSync(path);
        writeFileSync(${JSON.stringify(receipt)}, path);
        console.log(JSON.stringify({ type: 'tool_call', subtype: 'completed', call_id: 'layout',
          tool_call: { readToolCall: { args: { path }, result: { success: { path, fileSize: bytes.length } } } } }));
        console.log(JSON.stringify({ type: 'assistant', message: { content: 'Done' } }));
        console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'Done' }));
      `,
      );
      const { images } = await resolveCallImages({
        projectDir,
        readsImages: true,
        carried: [
          { images: [{ id: 'layout', kind: 'image', mimeType: 'image/png', sizeBytes: 5, path }] },
        ],
      });
      const runner = createCliPlanner({
        config: makeConfig({ planner: { kind: 'cli', tool: 'cursor' } }),
        cliSeat: admittedCliSeat(trustedShimGate({ dir, tool: 'cursor' })),
      });
      await runner
        .typedCall({
          projectDir,
          seat: 'reviewer',
          images,
          callbacks: {
            onOutput() {},
            onCallEvent: (event) =>
              publishRunnerCallEvent({ bus, phase: 'final-review', rootDir: projectDir }, event),
          },
        })
        .invoke({ prompt: 'Compare the layout.' });
      const copy = readFileSync(receipt, 'utf8');
      const log = readFileSync(join(sessionDir(projectDir, sessionId), SESSION_LOG_FILE), 'utf8');
      const event = log
        .split('\n')
        .find((line) => line.includes('runner_call_tool_use') && line.includes(copy));
      await pruneClipboardImages(() => true);
      expect(existsSync(copy), event ?? copy).toBe(false);
    });
  } finally {
    home.restore();
  }
});
