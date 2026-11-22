import { expect, it } from 'vitest';
import { createEvidenceLedger } from '../../src/core/evidence/ledger-state.js';
import { withUpdatedTask } from './evidence-ledger.js';
import { appendEngineEvent } from './session-log.js';
import { rowText } from './event-rows.js';
import { readSessionLogWithDiagnostics } from '../../src/core/sessions/log/reader.js';
import { segmentedRow } from '../../src/features/workflow/conversation-rows/row-format/rows.js';
import { makeTask } from './factories/task.js';
import { withTempDir } from './temp-dir.js';

it('event retains timestamp, phase and task', async () => {
  await withTempDir('event-fixture', async (projectDir) => {
    const ref = { projectDir, sessionId: 'event-fixture' };
    appendEngineEvent(ref, {
      type: 'task:started',
      ts: 1_700_000_000_000,
      phase: 'implementing',
      taskId: 'T001',
      title: 'Build',
    });
    const { entries } = await readSessionLogWithDiagnostics(ref);
    expect(entries).toEqual([
      {
        kind: 'event',
        type: 'task:started',
        ts: '2023-11-14T22:13:20.000Z',
        phase: 'implementing',
        taskId: 'T001',
        data: { title: 'Build' },
      },
    ]);
  });
});

it('ledger update recomputes summary without mutating the source', () => {
  const task = makeTask();
  const ledger = createEvidenceLedger({
    sessionId: 'ledger-fixture',
    feature: 'fixture',
    tasks: [task],
  });
  const before = structuredClone(ledger);
  const updated = withUpdatedTask(ledger, task.id, (entry) => {
    entry.status = 'done';
    return entry;
  });
  expect(updated.tasks).toMatchObject([{ id: task.id, status: 'done' }]);
  expect(updated.validationSummary).toEqual({ passed: 1, failed: 0, skipped: 0, escalated: 0 });
  expect(ledger).toEqual(before);
});

it('row text preserves span order', () => {
  const row = segmentedRow(
    'fixture',
    [
      { text: 'first', tone: 'text' },
      { text: ' / ', tone: 'textDim' },
      { text: 'last', tone: 'text' },
    ],
    'message',
  );
  expect(rowText(row)).toBe('first / last');
});
