import { beforeEach, describe, expect, it } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeCtx, runCommandInTest } from '#testing/helpers/runtime-commands.js';
import { configStore } from '../../stores/project/config.js';
import { addEvent } from '../../stores/workflow/actions/event.js';
import { loadEvents } from '../../stores/workflow/actions/load.js';
import { resetWorkflowHistory } from '../../stores/workflow/actions/reset.js';
import { createRuntimeCommands } from '../../core/runtime/commands/registry.js';
import type { EngineEvent } from '../../engine/events/types.js';
import { resolveCopyValue } from './copy-target.js';

beforeEach(() => {
  resetWorkflowHistory();
  configStore.__testReset();
});

const conversation: EngineEvent[] = [
  { type: 'planner_text', ts: 1, phase: 'planning', text: 'first draft' },
  { type: 'user_message', ts: 2, phase: 'planning', text: 'revise it' },
  { type: 'planner_text', ts: 3, phase: 'planning', text: 'final answer' },
  { type: 'user_message', ts: 4, phase: 'planning', text: 'thanks' },
];

async function copiedValues(raw: string, openRunAtRest = false): Promise<string[]> {
  const values: string[] = [];
  const commands = createRuntimeCommands(
    makeCtx({
      copyTarget: async (target) => {
        const value = resolveCopyValue(target);
        if (value === null) return 'empty';
        values.push(value);
        return 'native';
      },
    }),
  );
  await runCommandInTest({
    commands,
    raw,
    screen: 'workflow',
    phase: openRunAtRest ? 'complete' : 'planning',
    openRunAtRest,
    onError: (error) => {
      throw new Error(error);
    },
  });
  return values;
}

describe('resolveCopyValue', () => {
  it('bare /copy uses the latest assistant message', async () => {
    for (const event of conversation) addEvent(event);

    expect(await copiedValues('/copy')).toEqual(['final answer']);
  });

  it('explicit message copies that message when a run is replayed', async () => {
    loadEvents(conversation);

    expect(await copiedValues('/copy message', true)).toEqual(['final answer']);
  });

  it('returns null for the message target when no assistant text has streamed', () => {
    expect(resolveCopyValue('message')).toBeNull();
  });

  it('command copies the configured planner command', async () => {
    configStore.__testReset({
      projectDir: '/repo/root',
      config: makeConfig({ planner: { kind: 'shell', command: 'my-planner --plan' } }),
    });

    expect(await copiedValues('/copy command')).toEqual(['my-planner --plan']);
  });

  it('returns null when the planner exposes no command', () => {
    configStore.__testReset({
      projectDir: '/repo/root',
      config: makeConfig({ planner: { kind: 'cli', tool: 'claude-code' } }),
    });

    expect(resolveCopyValue('command')).toBeNull();
  });
});
