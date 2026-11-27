import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IBuffer } from '@xterm/headless';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import type { PtyProcess } from '../../integration/cli/pty/capability.js';
import type { PtyRequirement } from '../../integration/cli/pty/contract.js';
import { safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { withBuiltCliTerminal } from './built-cli-terminal.js';

export function withHelpTerminal(
  options: {
    name: string;
    viewport: { cols: number; rows: number };
    requirement: PtyRequirement;
    prepareProject?: (projectDir: string) => void;
  },
  observe: (child: PtyProcess, screen: () => string, buffer: () => IBuffer) => Promise<void>,
) {
  const { name, viewport, requirement, prepareProject } = options;
  return withTempDir(name, async (dir) => {
    const projectDir = join(dir, 'project');
    mkdirSync(join(projectDir, '.git', 'objects'), { recursive: true });
    mkdirSync(join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    const runner = { kind: 'shell', command: '/usr/bin/true' } as const;
    writeConfig(
      projectDir,
      makeConfig({
        planner: runner,
        implementer: { ...runner, model: 'fixture' },
        reviewer: 'none',
      }),
    );
    prepareProject?.(projectDir);
    const offlinePath = join(dir, 'offline.mjs');
    writeFileSync(
      offlinePath,
      "globalThis.fetch = async () => { throw new Error('Network disabled in replay'); };\n",
    );

    return withBuiltCliTerminal(
      {
        viewport,
        requirement,
        argv: ['--import', offlinePath, 'dist/cli.js', '--project', projectDir],
        env: { ...safeChildEnvironment(dir), XDG_STATE_HOME: join(dir, 'state') },
      },
      observe,
    );
  });
}
