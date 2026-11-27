import { afterEach, beforeEach, expect, it } from 'vitest';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import type { renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { openHaltedRun } from '../helpers/halted-run-screen.js';
import {
  cli,
  createStopContinueFixture,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

const QUESTIONS = [
  'Which store keeps the greeting?',
  'Should the CLI print a trailing newline?',
  'Which locale is the default?',
  'Does an empty name get an error or a default greeting?',
  'Should the greeting end with a full stop?',
  'Which exit code does a refused name give?',
  'Does the module export a default or a named function?',
  'Should the help text show an example?',
];
const HEADLINE = 'Needs you · Planner still asks questions after 2 rounds';
const ACTION_ROW = /\b[rva] {2}(?:Try again|Send a correction|End run)\b/u;
const CUT_MARK = /(?:^| {2})…(?: |$)/u;

/** Asks one question in each of the two rounds a session takes, then eight in a third round. */
function questionsPlanner(callsPath: string): string {
  return `import { readFileSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
let calls = 0;
try {
  calls = Number(readFileSync(${JSON.stringify(callsPath)}, 'utf8')) || 0;
} catch {}
writeFileSync(${JSON.stringify(callsPath)}, String(calls + 1));
const texts = calls < 2 ? ['Which name does round ' + (calls + 1) + ' take?'] : ${JSON.stringify(QUESTIONS)};
const questions = texts.map((text, at) => ({ id: 'q' + calls + '-' + at, text, choices: null, default: 'The usual one' }));
process.stdout.write(JSON.stringify({ result: { kind: 'questions', questions } }));
`;
}

let fixture: StopContinueFixture | undefined;
let ui: ReturnType<typeof renderFeature> | undefined;

beforeEach(() => resetAllStores());

afterEach(() => {
  ui?.unmount();
  ui = undefined;
  resetAllStores();
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
});

it('shows the whole headline and the cut mark on the last question row when the planner asks a third round at 60x18', async () => {
  fixture = createStopContinueFixture(undefined, { isolation: 'none' });
  writeFileSync(
    join(fixture.projectDir, 'tools/planner.mjs'),
    questionsPlanner(join(fixture.tmpDir, 'planner-calls')),
  );
  const halted = await cli(fixture, ['start', 'smoke']);
  expect(halted.exitCode, `${halted.stdout}\n${halted.stderr}`).toBe(1);

  const opened = await openHaltedRun(fixture, {
    heading: 'Needs you',
    cliOutput: halted,
    viewport: { cols: 60, rows: 18, isSmall: true },
  });
  ui = opened.screen;
  const lines = stripAnsiStyles(ui.lastFrame()).split('\n');
  const frame = lines.join('\n');
  const top = lines.findIndex((line) => line.includes('Needs you'));
  const firstAction = lines.findIndex((line) => ACTION_ROW.test(line));
  expect(top, frame).toBeGreaterThan(-1);
  expect(firstAction, frame).toBeGreaterThan(top);

  const summary = lines
    .slice(top, firstAction)
    .map((line) => line.replace(/^[\s│|]+|[\s│|]+$/gu, ''));
  expect.soft(summary.join('').replace(/\s/gu, ''), frame).toContain(HEADLINE.replace(/\s/gu, ''));
  expect(summary.join(' '), frame).toContain(QUESTIONS[0]);
  const marked = summary.flatMap((line, index) => (CUT_MARK.test(line) ? [index] : []));
  expect.soft(marked, frame).toEqual([summary.length - 1]);
  expect.soft(summary.at(-1), frame).toMatch(/\bpgdn\b/u);
});
