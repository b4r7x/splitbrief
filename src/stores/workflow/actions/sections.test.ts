import { createElement, Fragment } from 'react';
import { expect, it, onTestFinished } from 'vitest';
import { makeRetry } from '#testing/helpers/events/task.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { addEvent } from './event.js';
import { resetWorkflow } from './reset.js';
import { useSections } from './sections.js';

it('shares derived sections across readers and clears them on reset', async () => {
  resetWorkflow();
  addEvent(makeRetry());
  const snapshots: ReturnType<typeof useSections>[] = [];
  function Reader() {
    snapshots.push(useSections());
    return null;
  }
  const ui = renderFeature(
    createElement(Fragment, null, createElement(Reader), createElement(Reader)),
  );
  onTestFinished(ui.unmount);

  expect(snapshots.at(-1)).toHaveLength(1);
  expect(snapshots.at(-2)).toBe(snapshots.at(-1));

  resetWorkflow();
  await flushEffects();
  expect(snapshots.at(-1)).toEqual([]);
});
