import { expect, it } from 'vitest';
import { makeImplementerGenerate } from '#testing/helpers/events/implementer.js';
import { flushEffects } from '#testing/helpers/ink.js';
import { mountFrame } from '#testing/helpers/workflow-frame-parity.js';
import { addEvent } from '../../../src/stores/workflow/actions/event.js';
import { eventsStore } from '../../../src/stores/workflow/events/state.js';
import { readWorkflowDiffHint } from '../../../src/features/workflow/layout/frame.js';

it('review F1: open Help shows the shortcut when the first transcript diff arrives', async () => {
  const ui = await mountFrame('workflow-implementation', 160, 45);
  eventsStore.__testReset({ events: [makeImplementerGenerate({ ts: 100 })] });
  await flushEffects();
  ui.stdin.write('\x1f');
  await flushEffects();
  ui.stdin.write('\x1b[F');
  await flushEffects();
  const help = () => ui.lines().join('\n');
  expect(help()).toContain('Keyboard shortcuts');
  expect(help()).not.toContain('Show or hide details');

  addEvent(makeImplementerGenerate({ ts: 101, diff: '+const total = 1;' }));
  await flushEffects();
  expect(readWorkflowDiffHint()).not.toBeNull();
  expect(help()).toMatch(/ctrl\+d\s+Show or hide details/u);
});
