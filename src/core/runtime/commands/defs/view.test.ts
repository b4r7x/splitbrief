import { describe, it, expect } from 'vitest';
import { makeCtx } from '#testing/helpers/runtime-commands.js';

import { viewCommands } from './view.js';

function tasksCommand(ctx: ReturnType<typeof makeCtx>) {
  const cmd = viewCommands(ctx).find((c) => c.name === '/tasks');
  if (cmd?.kind !== 'noarg') throw new Error('/tasks is not a no-argument command');
  return cmd;
}

describe('viewCommands /tasks', () => {
  it('opens the sidebar above the breakpoint with no notice, also on a second call', () => {
    let visible = false;
    const messages: string[] = [];
    const ctx = makeCtx({
      toggleSidebar: () => {
        visible = !visible;
        return { status: 'toggled', visible };
      },
      setFeedbackMessage: (msg) => messages.push(msg),
    });

    tasksCommand(ctx).handler('workflow');

    expect(visible).toBe(true);
    expect(messages).toEqual([]);

    tasksCommand(ctx).handler('workflow');

    expect(visible).toBe(true);
    expect(messages).toEqual([]);
  });

  it('prints the brief list below the breakpoint', () => {
    const narrowMessages: string[] = [];
    const narrowErrors: string[] = [];
    const narrow = makeCtx({
      toggleSidebar: () => ({
        status: 'unavailable',
        message: 'Sidebar is hidden on small terminals.',
      }),
      listBriefs: () => [
        { id: 'T001', status: 'done' },
        { id: 'T002', status: 'in_progress' },
        { id: 'T003', status: 'escalated' },
        { id: 'T004', status: 'pending' },
      ],
      setFeedbackMessage: (msg) => narrowMessages.push(msg),
      setFeedbackError: (msg) => narrowErrors.push(msg),
    });

    tasksCommand(narrow).handler('workflow');

    expect(narrowMessages).toEqual([
      'Briefs: T001 passed, T002 running, T003 escalated, T004 queued',
    ]);
    expect(narrowErrors).toEqual([]);
  });

  it('leaves an already-open sidebar open', () => {
    let visible = true;
    const ctx = makeCtx({
      toggleSidebar: () => {
        visible = !visible;
        return { status: 'toggled', visible };
      },
    });

    tasksCommand(ctx).handler('workflow');

    expect(visible).toBe(true);
  });

  it('says the plan is empty below the breakpoint when no brief exists yet', () => {
    const messages: string[] = [];
    const ctx = makeCtx({
      toggleSidebar: () => ({
        status: 'unavailable',
        message: 'Sidebar is hidden on small terminals.',
      }),
      listBriefs: () => [],
      setFeedbackMessage: (msg) => messages.push(msg),
    });

    tasksCommand(ctx).handler('workflow');

    expect(messages).toEqual(['No briefs planned yet']);
  });
});
