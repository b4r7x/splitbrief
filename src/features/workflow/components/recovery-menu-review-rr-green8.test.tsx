import { afterEach, expect, it } from 'vitest';
import { renderFeature, flushEffects } from '#testing/helpers/ink.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { EMPTY_BRIEFS } from '../../../core/run-view/briefs.js';
import { buildRetryExhaustedRecoveryIssue } from '../../../engine/orchestrator/recovery/builders/retry.js';
import { composerLiveStore } from '../../../stores/ui/composer-live.js';
import { runViewStore } from '../../../stores/workflow/run-view.js';
import { getChromeContentWidth } from '../layout/chrome-rows.js';
import { recoveryMenuRows } from '../recovery/menu-label.js';
import { RecoveryMenu } from './recovery-menu.js';

const QUESTION = `${'greet.ts needs a locale table, but the brief names no locale source. '.repeat(4)}Which file holds the locales?`;
const PAGE_DOWN = '\u001b[6~';
const DOWN = '\u001b[B';

afterEach(() => {
  composerLiveStore.reset();
  runViewStore.__testReset();
});

function mount(cols: number, boxRows: number) {
  const task = makeTask({ id: 'T001', title: 'Read a stored stop' });
  const brief = { id: task.id, title: task.title, status: 'pending' as const };
  runViewStore.__testReset({
    briefs: {
      ...EMPTY_BRIEFS,
      tasks: [brief],
      taskMap: new Map([[brief.id, brief]]),
      currentTask: 1,
      totalTasks: 1,
    },
  });
  const issue = buildRetryExhaustedRecoveryIssue({
    id: 'rec-question',
    task,
    phase: 'implementing',
    attempts: 3,
    question: QUESTION,
    allowRetryOverride: true,
    createdAt: '2026-10-11T00:00:00.000Z',
  });
  const actions = recoveryMenuRows(issue, runViewStore.get().briefs, false);
  const ui = renderFeature(
    <RecoveryMenu
      issue={issue}
      width={getChromeContentWidth(cols)}
      clampedBoxRows={boxRows}
      focused
      onFocusChange={() => {}}
      onResolve={() => {}}
    />,
  );
  const press = async (key: string) => {
    ui.stdin.write(key);
    await flushEffects();
  };
  return { ui, actions, press, frame: () => stripAnsiStyles(ui.lastFrame() ?? '') };
}

const compact = (text: string) => text.replace(/\s+/gu, '');

it('review F1: Skip brief chosen after paging the question at 60x9 shows the whole action', async () => {
  const { actions, press, frame } = mount(60, 2);
  const skip = actions[2];
  expect(skip?.name).toBe('Skip brief');
  await press(PAGE_DOWN);
  expect(frame()).toContain('Try again');
  await press(DOWN);
  await press(DOWN);

  expect(frame(), frame()).toContain('Skip brief');
  expect(compact(frame())).toContain(compact(skip?.description ?? ''));
});

it('review F2: Decide for me at 40 columns points to the hidden actions above and below', async () => {
  const { actions, press, frame } = mount(40, 3);
  await press(DOWN);
  expect(frame()).toContain('Decide for me');
  expect(frame()).not.toContain(actions[0]?.name ?? '');
  expect(frame()).not.toContain(actions[2]?.name ?? '');

  expect(frame(), frame()).toMatch(/↑↓/u);
});
