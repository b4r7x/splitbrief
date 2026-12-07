import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import type { StopContinueFixture } from './stop-continue-fixture.js';

/** Supply the fixture's local CLI and trusted test runners. The shell reads the emitted command verbatim. */
export function pasteCommand(
  target: StopContinueFixture,
  command: string,
  cwd: string = target.tmpDir,
) {
  const script = 'splitbrief() { "$TEST_NODE" "$TEST_CLI" "$@" --allow-repo-runners; }\n' + command;
  const result = spawnSync('/bin/sh', ['-c', script], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      TEST_NODE: process.execPath,
      TEST_CLI: resolve(import.meta.dirname, '../../../dist/cli.js'),
      XDG_STATE_HOME: target.stateHome,
    },
    encoding: 'utf8',
    timeout: 100_000,
  });
  if (result.error) throw result.error;
  return { exitCode: result.status, stderr: result.stderr, stdout: result.stdout };
}

export function printedCommand(stderr: string, label: string) {
  const prefix = label + ': ';
  const line = stderr.split('\n').find((row) => row.startsWith(prefix));
  if (line === undefined) throw new Error('Missing ' + label + ' in ' + stderr);
  return line.slice(prefix.length);
}

export function jsonResumeCommand(stdout: string, fromEvent = false) {
  const records = stdout
    .trim()
    .split('\n')
    .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
  if (fromEvent) {
    for (const record of records) {
      if (record.type === 'event' && record.data.type === 'recovery_prompted')
        return record.data.resumeCommand;
    }
    throw new Error('Missing recovery event in ' + stdout);
  }
  const command = records.find((record) => record.type === 'recovery_required')?.resumeCommand;
  if (typeof command !== 'string') throw new Error('Missing recovery command in ' + stdout);
  return command;
}
