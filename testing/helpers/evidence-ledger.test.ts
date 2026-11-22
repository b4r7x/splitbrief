import { expect, it } from 'vitest';
import { createEvidenceLedger } from '../../src/core/evidence/ledger-state.js';
import { withUpdatedTask } from './evidence-ledger.js';
import { makeTask } from './factories/task.js';

it('review F1: recording a changed file preserves the source ledger', () => {
  const task = makeTask();
  const source = createEvidenceLedger({ sessionId: 'ledger', feature: 'edit', tasks: [task] });
  const updated = withUpdatedTask(source, task.id, (entry) => {
    entry.changedFiles.push('src/hello.ts');
    return entry;
  });

  expect(updated.tasks[0]?.changedFiles).toEqual(['src/hello.ts']);
  expect(source.tasks[0]?.changedFiles).toEqual([]);
});
