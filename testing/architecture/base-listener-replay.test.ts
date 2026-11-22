import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('review F1: elapsed time cannot release the replay listener in place of a handoff', () => {
  const replay = new URL('../e2e/scenarios/reviewer-check-base-rerun.test.ts', import.meta.url);
  const source = readFileSync(replay, 'utf8');
  const timedHandoffs = source
    .split('\n')
    .filter((line) => /while\s*\(\s*!existsSync\([^)]*\)\s*&&\s*Date\.now\(\)\s*</.test(line));
  expect(timedHandoffs).toEqual([]);
});
