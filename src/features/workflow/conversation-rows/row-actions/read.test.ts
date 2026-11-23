import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { createElement } from 'react';
import { renderFeature, flushEffects } from '#testing/helpers/ink.js';
import { WorkflowScreen } from '../../../../app/screens/workflow.js';
import { configStore } from '../../../../stores/project/config.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { diffEventKey } from '../../../../core/sections/events.js';
import { terminalSizeStore } from '../../../../stores/ui/terminal-size.js';
import { eventsStore } from '../../../../stores/workflow/events/state.js';
import { makeDiffReadCounter } from '#testing/helpers/events/implementer.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { readWorkflowConversationFrame } from '../../layout/frame.js';

const diffReads = makeDiffReadCounter();

beforeEach(() => {
  resetAllStores();
  configStore.__testReset({ config: makeConfig() });
  terminalSizeStore.__testReset({ cols: 120, rows: 40 });
  diffReads.reset();
});

describe('committed workflow diff hint', () => {
  it('reads the latest diff toggle of a long transcript from the row model, and reads no step again', async () => {
    const latest = diffReads.done('+ latest', 399);
    const events = [
      ...Array.from({ length: 399 }, (_, index) => diffReads.done(`+ line ${index}`, index)),
      latest,
    ];
    eventsStore.__testReset({ events });
    const ui = renderFeature(
      createElement(WorkflowScreen, { commands: [], onRuntimeCommand: () => {} }),
    );
    onTestFinished(ui.unmount);
    await flushEffects();
    diffReads.reset();

    expect(readWorkflowConversationFrame()?.latestDiffKey).toBe(diffEventKey(latest, 399));
    expect(diffReads.count()).toBe(0);

    const newest = diffReads.done('+ newest', 400);
    eventsStore.__testReset({ events: [...events, newest] });
    await flushEffects();
    diffReads.reset();
    expect(readWorkflowConversationFrame()?.latestDiffKey).toBe(diffEventKey(newest, 400));
    expect(diffReads.count()).toBe(0);
  });
});
