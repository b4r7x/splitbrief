import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { teardownStores } from '../../../src/cli/bootstrap/init.js';
import {
  defaultStartDeps,
  registerStartCommand,
} from '../../../src/cli/commands/start/register.js';
import { configPath } from '../../../src/core/config/load/document.js';

it('refuses invalid reviewer effort before Setup or Settings can open', async () => {
  await withTempDir('settings-first-save-effort', async (projectDir) => {
    createTestGitRepo(projectDir);
    const ignore = join(projectDir, '.gitignore');
    writeFileSync(ignore, 'build/\n');
    resetAllStores();
    const wasTty = process.stdin.isTTY;
    process.stdin.isTTY = true;
    try {
      const program = new Command();
      const renderApp = vi.fn(async () => {});
      registerStartCommand(program, { ...defaultStartDeps, renderApp });
      await expect(
        program.parseAsync(
          [
            'start',
            '--project',
            projectDir,
            '--planner-command',
            'node',
            '--reviewer-context-length',
            '65536',
            '--reviewer-output-format',
            'text',
            '--reviewer-effort',
            'auto',
          ],
          { from: 'user' },
        ),
      ).rejects.toThrow(/Invalid --reviewer-effort: auto\. Must be one of:/);
      expect(renderApp).not.toHaveBeenCalled();
      expect(existsSync(configPath(projectDir))).toBe(false);
      expect(readFileSync(ignore, 'utf8')).toBe('build/\n');
    } finally {
      teardownStores();
      process.stdin.isTTY = wasTty;
      resetAllStores();
    }
  });
});
