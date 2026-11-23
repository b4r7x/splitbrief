import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it } from 'vitest';
import { getSplitbriefVersion } from '../../../src/core/version.js';

function cli(args: string[]) {
  const result = spawnSync(process.execPath, [resolve('dist/cli.js'), ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      FORCE_COLOR: '0',
      NO_COLOR: '1',
      TERM: 'dumb',
      COLUMNS: '80',
      LINES: '24',
      LC_ALL: 'C',
    },
  });
  if (result.error !== undefined) throw result.error;
  return result;
}

const settings = ['planner', 'implementer', 'reviewer'].map((seat) => `--${seat}-output-format`);

it.each([
  ...settings.map((flag) => ({
    row: 'A12',
    args: ['start', 'x', '--json', flag, 'json'],
    flag,
    reason: 'not a valid output format',
  })),
  ...settings.map((flag) => ({
    row: 'A13',
    args: ['start', 'x', '--json', flag],
    flag,
    reason: 'argument missing',
  })),
  {
    row: 'A14',
    args: ['start', 'x', '--reviewer-output-format', 'json', '--json'],
    flag: '--reviewer-output-format',
    reason: 'not a valid output format',
  },
  {
    row: 'A17',
    args: ['continue', '--json', '--reviewer-output-format', 'json'],
    flag: '--reviewer-output-format',
    reason: 'not a valid output format',
  },
  {
    row: 'A17',
    args: ['resume', '--json', '--planner-output-format'],
    flag: '--planner-output-format',
    reason: 'argument missing',
  },
])('$row emits one JSON error for $args', ({ args, flag, reason }) => {
  const result = cli(args);
  expect(result.status).toBe(1);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toEqual({
    type: 'error',
    message: expect.stringContaining(`${flag} <format>`),
  });
  expect(result.stdout).toContain(reason);
});

it.each([
  { row: 'A15', value: '--json' },
  { row: 'A16', value: 'json' },
])('$row keeps the existing stderr diagnostic for $value', ({ value }) => {
  expect(cli(['start', 'x', '--reviewer-output-format', value])).toMatchObject({
    status: 1,
    stdout: '',
    stderr: `error: option '--reviewer-output-format <format>' argument '${value}' is invalid. '${value}' is not a valid output format. Must be one of: stream-json, jsonl, text, opencode.\n`,
  });
});

it('A18 keeps the exit codes and output for version, help and doctor parse errors', () => {
  expect(cli(['--version'])).toMatchObject({
    status: 0,
    stdout: `${getSplitbriefVersion()}\n`,
    stderr: '',
  });
  expect(cli(['--help'])).toMatchObject({
    status: 0,
    stdout: readFileSync('testing/fixtures/cli-help/splitbrief-root-help.txt', 'utf8'),
    stderr: '',
  });
  expect(cli(['doctor', '--bogus'])).toMatchObject({
    status: 1,
    stdout: '',
    stderr: "error: unknown option '--bogus'\n",
  });
});
