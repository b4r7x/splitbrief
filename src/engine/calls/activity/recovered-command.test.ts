import { expect, it } from 'vitest';
import { createRunnerCallRecorder } from '../recorder/create.js';
import type { RunnerCallEvent } from '../types.js';
import { projectRunnerCallActivity } from './project.js';

it('review F1: saves the recovered command after a targetless update', () => {
  const events: RunnerCallEvent[] = [];
  const recorder = createRunnerCallRecorder({
    context: { callId: 'find-command', role: 'implementer', backendKind: 'shell' },
    onEvent: (event) => events.push(event),
  });
  const tool = { toolUseId: 'bash-1', name: 'Bash' };
  const command = 'find src -type f -exec wc -l {} +';
  recorder.toolUseDelta({ ...tool, stage: 'started', inputDelta: '{}' });
  for (const inputDelta of ['{"command":"find src -type f -exec wc -l ', '{}', ' +"}']) {
    recorder.toolUseDelta({ ...tool, stage: 'delta', inputDelta });
  }
  recorder.recoverOpenToolInputs(new Map([['bash-1', tool]]));
  expect(events.at(-1)).toMatchObject({
    type: 'call_tool_input_recovered',
    toolUse: { id: 'bash-1', input: { command } },
  });

  const targets = events.flatMap((event, sequence) => {
    const row = projectRunnerCallActivity(event, sequence, '/project');
    return row?.stage === 'updated' && row.target !== undefined ? [row.target] : [];
  });
  expect(targets).toEqual([command]);
});
