import { expect, it } from 'vitest';
import { createRunnerCallRecorder } from '../recorder/create.js';
import type { RunnerCallEvent } from '../types.js';
import { projectRunnerCallActivity } from './project.js';

it('review F1: saves the recovered file target after a suppressed fragment target', () => {
  const events: RunnerCallEvent[] = [];
  const recorder = createRunnerCallRecorder({
    context: { callId: 'write-config', role: 'implementer', backendKind: 'shell' },
    onEvent: (event) => events.push(event),
  });
  const tool = { toolUseId: 'write-1', name: 'write_json' };
  const filePath = 'tsconfig.json';
  const fragments = [
    '{"file_path":"tsconfig.json","content":{"compilerOptions":',
    '{}',
    ',"references":[',
    '{"path":"./lib"}',
    ']}}',
  ];
  recorder.toolUseDelta({ ...tool, stage: 'started', inputDelta: '{}' });
  for (const inputDelta of fragments) {
    recorder.toolUseDelta({ ...tool, stage: 'delta', inputDelta });
  }
  recorder.recoverOpenToolInputs(new Map([['write-1', tool]]));
  expect(events.at(-1)).toMatchObject({
    type: 'call_tool_input_recovered',
    toolUse: { id: 'write-1', input: { file_path: filePath } },
  });

  const targets = events.flatMap((event, sequence) => {
    const row = projectRunnerCallActivity(event, sequence, '/project');
    return row?.target !== undefined ? [row.target] : [];
  });
  expect(targets).toEqual([filePath]);
});
