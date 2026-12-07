import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const root = join(import.meta.dirname, '../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

it('states the number of user docs that package.json files names', () => {
  const manifest: { files: string[] } = JSON.parse(read('package.json'));
  const docCount = manifest.files.filter((path) => path.startsWith('docs/')).length;
  const match = /\b(\d+) explicitly named user docs\b/.exec(read('docs/RELEASING.md'));

  expect(match).not.toBeNull();
  expect(Number(match?.[1])).toBe(docCount);
});

it('moves the [Unreleased] entries into the version section at release time', () => {
  const releasing = read('docs/RELEASING.md');
  expect(releasing).not.toContain('The changelog has no `[Unreleased]` section.');
  expect(releasing).toContain(
    'move the entries under `## [Unreleased]` into the `## [<x>] - <YYYY-MM-DD>` section',
  );

  const firstSection = read('CHANGELOG.md')
    .split('\n')
    .find((line) => line.startsWith('## '));
  expect(firstSection).toBe('## [Unreleased]');
});

it('requires a supervised check of the packed release candidate before publication', () => {
  const rule = read('docs/RELEASING.md').split('## The release rule\n')[1]?.split('\n## ')[0];
  expect(rule).toBeDefined();
  for (const requirement of [
    'git archive',
    'npm run release-check',
    'npm pack',
    'npm run release:smoke',
    'npm run test:e2e:publish',
    'npm install --prefix',
    'evals/fixtures',
    'dogfood',
    'TUI',
    'headless',
    'splitbrief-babysit',
    'strong PLAN and REVIEW models',
    'BUILD seats that users run',
    'Reporting findings',
    'no PRODUCT class 1 remains open',
    'the owner has decided every class 2 finding',
    '.release-records/<x>/',
  ])
    expect(rule, requirement).toContain(requirement);
  expect(rule).toMatch(/no run fail(?:s|ed) because of SPLITBRIEF/i);
  expect(rule).toMatch(/run list, scenarios and findings/i);
});
