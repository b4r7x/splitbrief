import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTempDir } from '#testing/helpers/temp-dir.js';
import { expect, it } from 'vitest';

it('reports Vitest limits above the configured test and hook defaults', async () => {
  await withTempDir('test-time-limits', async (root) => {
    const fixtures = {
      'vitest.config.ts': `export default { test: { projects: [
        { test: {
          name: 'unit', include: ['suites/**/*.test.ts'], exclude: ['suites/**/*.integration.test.ts'],
          testTimeout: process.env.SPLITBRIEF_COVERAGE_DIR === undefined ? 1000 : 9000,
          hookTimeout: 2000,
        } },
        { test: {
          name: 'integration', include: ['suites/**/*.integration.test.ts'],
          exclude: ['suites/screen.integration.test.ts'], testTimeout: 5000, hookTimeout: 5000,
        } },
        { test: {
          name: 'workflow-screen', include: ['suites/screen.integration.test.ts'],
          testTimeout: 3000, hookTimeout: 3000,
        } },
      ] } };`,
      'testing/e2e/vitest.e2e.config.ts': `export default { test: {
        name: 'e2e', include: ['replay/**/*.test.ts'], exclude: ['replay/live/**'],
        testTimeout: 8000, hookTimeout: 4000,
      } };`,
      'suites/limits.test.ts': `import { beforeAll, describe, it, test as check } from 'vitest';
import * as vitest from 'vitest';
import { spawnSync } from 'node:child_process';
import { LIMIT } from './limit.js';
it('number', () => {},
  1_500);
describe('options', {
  timeout: 1600,
}, () => {});
check.only('constant', () => {}, LIMIT);
beforeAll(() => {}, 2500);
it.concurrent.each([1])('each', () => {}, 1800);
vitest.test.each\`value
\${1}
\`('table', { timeout: 1900 }, () => {});
it('default', () => {}, 1000);
it('below default', { timeout: 999 }, () => {});
beforeAll(() => {}, 2000);
spawnSync('node', [], { timeout: 8000 });
const config = { timeout: 8000 };
waitForOutput({ timeout: 8000 });
it('config in a callback', () => { useConfig(config); });
it.each([{ timeout: 8000 }])('table data', () => {});
{ const LIMIT = 1000; it('shadowed constant', () => {}, LIMIT); }
{ const test = () => {}; test('other test function', {}, 8000); }
`,
      'suites/limit.ts': 'export const LIMIT: number = 1700;',
      'suites/files.integration.test.ts': `import { test } from 'vitest';
test('integration default', () => {}, 5000);
test('over the integration default', () => {}, 5500);
`,
      'suites/screen.integration.test.ts': `import { test } from 'vitest';
test('over the workflow-screen default', () => {}, 3500);
`,
      'replay/limits.test.ts': `import { beforeEach, test } from 'vitest';
beforeEach(() => {}, 4500);
test('e2e default', () => {}, 8000);
test('over the e2e default', () => {}, 8500);
`,
      'replay/live/excluded.test.ts': `import { test } from 'vitest';
test('excluded', () => {}, 9000);
`,
    };

    for (const [file, source] of Object.entries(fixtures)) {
      const path = join(root, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, source);
    }

    const require = createRequire(import.meta.url);
    const script = fileURLToPath(new URL('./test-time-limits.ts', import.meta.url));
    const output = execFileSync(process.execPath, ['--import', require.resolve('tsx'), script], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, SPLITBRIEF_COVERAGE_DIR: 'coverage/fixture' },
    });

    expect(output.trimEnd().split('\n').sort()).toEqual([
      'replay/limits.test.ts:2 4500 > 4000 (e2e)',
      'replay/limits.test.ts:4 8500 > 8000 (e2e)',
      'suites/files.integration.test.ts:3 5500 > 5000 (integration)',
      'suites/limits.test.ts:10 1700 > 1000 (unit)',
      'suites/limits.test.ts:11 2500 > 2000 (unit)',
      'suites/limits.test.ts:12 1800 > 1000 (unit)',
      'suites/limits.test.ts:15 1900 > 1000 (unit)',
      'suites/limits.test.ts:6 1500 > 1000 (unit)',
      'suites/limits.test.ts:8 1600 > 1000 (unit)',
      'suites/screen.integration.test.ts:2 3500 > 3000 (workflow-screen)',
    ]);
  });
});
