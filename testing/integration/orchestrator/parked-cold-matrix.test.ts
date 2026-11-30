import { beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const CELL_FILE = 'testing/integration/orchestrator/parked-cold-process.test.ts';
const ENTRIES = [0, 1, 2];

describe('parked cold process matrix', () => {
  describe.sequential.each(['initial', 'consult'])(
    'keeps the stage over three cold entries of the %s route',
    (route) => {
      let proofDir: string;
      beforeAll(() => {
        const dir = createTempDir('splitbrief-parked-cold');
        proofDir = dir;
        return () => cleanupTempDir(dir);
      });

      it.each(ENTRIES)('entry %i', (entry) => {
        const output = execFileSync(
          process.execPath,
          [
            'node_modules/vitest/vitest.mjs',
            'run',
            '--project',
            'integration',
            '--maxWorkers=1',
            '--experimental.viteModuleRunner=false',
            '--experimental.nodeLoader=false',
            CELL_FILE,
          ],
          {
            cwd: REPO_ROOT,
            env: {
              ...process.env,
              F2B_PROOF_DIR: proofDir,
              F2B_PROOF_ENTRY: String(entry),
              F2B_PROOF_ROUTE: route,
              NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=tsx`.trim(),
              NO_COLOR: '1',
            },
            encoding: 'utf8',
            stdio: 'pipe',
          },
        );
        // A skipped cell also exits 0, so the run must count the cell as passed.
        expect(output).toMatch(/Tests\s+2 passed \(2\)/);
      });
    },
  );
});
