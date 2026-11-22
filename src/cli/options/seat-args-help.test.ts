import { Command } from 'commander';
import { expect, it } from 'vitest';
import { addWorkflowOptions } from './workflow.js';

it.each(['planner', 'implementer', 'reviewer'])(
  'review F2: --%s-args help names only a CLI argument',
  (seat) => {
    const help = addWorkflowOptions(new Command()).helpInformation().replace(/\s+/g, ' ');

    expect(help).toContain(`--${seat}-args <arg> Append ${seat} CLI argument (repeatable)`);
    expect(help).not.toContain('CLI/shell argument');
  },
);
