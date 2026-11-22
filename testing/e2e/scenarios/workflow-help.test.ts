import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';

it.each(['start', 'spec', 'resume', 'continue'])(
  'omits seat output format flags from %s --help',
  (command) => {
    const help = execFileSync(process.execPath, ['dist/cli.js', command, '--help'], {
      encoding: 'utf8',
      timeout: 10_000,
    });

    expect(help).toContain('--planner-model');
    expect(help.match(/--(?:planner|implementer|reviewer)-output-format\b/g)).toBeNull();
  },
);
