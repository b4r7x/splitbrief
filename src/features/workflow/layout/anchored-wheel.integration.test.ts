import { expect, it } from 'vitest';
import { flushEffects } from '#testing/helpers/ink.js';
import { frameMouse, mountFrame } from '#testing/helpers/workflow-frame-parity.js';
import { addEvent } from '../../../stores/workflow/actions/event.js';
import { eventsStore } from '../../../stores/workflow/events/state.js';
import { conversationScrollStore } from '../../../stores/workflow/conversation-scroll.js';
import { handleWorkflowMouseWheel } from '../hooks/use-mouse-scroll.js';

it('review F3: two wheel steps advance two painted rows after new output arrives', async () => {
  const ui = await mountFrame('workflow-implementation', 80, 24);
  const append = (start: number, count: number) =>
    addEvent({
      type: 'planner_text',
      phase: 'implementing',
      ts: 1_700_000_100_000 + start,
      text: Array.from({ length: count }, (_, i) => `Wheel row ${start + i}`).join('\n'),
    });
  const firstRow = () =>
    Number(
      ui
        .lines()
        .join('\n')
        .match(/Wheel row (\d+)/u)?.[1],
    );
  append(1, 60);
  await flushEffects();
  for (let i = 0; i < 2; i++) handleWorkflowMouseWheel(frameMouse('wheel-up', 2, 5));
  await flushEffects();
  const before = firstRow();
  expect(before).toBeGreaterThan(0);
  append(61, 20);
  await flushEffects();
  expect(firstRow()).toBe(before);
  for (let i = 0; i < 2; i++) handleWorkflowMouseWheel(frameMouse('wheel-down', 2, 5));
  await flushEffects();
  expect(firstRow()).toBe(before + 2);
});

it('starts a new wheel scroll after the transcript shrinks to the bottom', async () => {
  const ui = await mountFrame('workflow-implementation', 80, 24);
  const firstRow = () =>
    Number(
      ui
        .lines()
        .join('\n')
        .match(/Wheel row (\d+)/u)?.[1],
    );
  const first = {
    type: 'planner_text',
    phase: 'implementing',
    ts: 1_700_000_100_001,
    text: Array.from({ length: 60 }, (_, i) => `Wheel row ${i + 1}`).join('\n'),
  } as const;
  addEvent(first);
  await flushEffects();
  const bottom = firstRow();
  expect(bottom).toBeGreaterThan(1);

  addEvent({ ...first, ts: first.ts + 1, text: 'Extra output\n'.repeat(20).trimEnd() });
  await flushEffects();
  handleWorkflowMouseWheel(frameMouse('wheel-up', 2, 5));
  await flushEffects();
  eventsStore.__testReset({ events: [first] });
  await flushEffects();
  const newBottom = firstRow();
  expect(newBottom).toBeGreaterThan(1);

  handleWorkflowMouseWheel(frameMouse('wheel-up', 2, 5));
  await flushEffects();
  expect(firstRow()).toBe(newBottom - 1);

  handleWorkflowMouseWheel(frameMouse('wheel-down', 2, 5));
  await flushEffects();
  expect(firstRow()).toBe(newBottom);
  expect(conversationScrollStore.get()).toMatchObject({
    scrollOffset: 0,
    heightAtScroll: 0,
    renderableCountAtScroll: 0,
  });
});
