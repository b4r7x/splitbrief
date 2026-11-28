import { describe, it, expect, vi } from 'vitest';
import { createRuntimeCommands } from './registry.js';
import { makeCtx, noop, runCommandInTest } from '#testing/helpers/runtime-commands.js';
import { queueCopy } from '../../../features/workflow/queue-copy.js';
import type { ScrollCommandTarget } from './types.js';

describe('/scroll command', () => {
  const cases: Array<[string, ScrollCommandTarget, RegExp]> = [
    ['/scroll top', 'top', /to top/i],
    ['/scroll bottom', 'bottom', /to bottom/i],
    ['/scroll page-up', 'page-up', /up one page/i],
    ['/scroll page-down', 'page-down', /down one page/i],
  ];

  it.each(cases)('forwards %s to the command context', (raw, target, feedbackPattern) => {
    const targets: ScrollCommandTarget[] = [];
    let feedback: string | undefined;
    const commands = createRuntimeCommands(
      makeCtx({
        scrollConversation: (nextTarget) => {
          targets.push(nextTarget);
          return { status: 'scrolled' };
        },
        setFeedbackMessage: (message) => {
          feedback = message;
        },
      }),
    );

    runCommandInTest({ commands: commands, raw: raw, screen: 'workflow', onError: noop });

    expect(targets).toEqual([target]);
    expect(feedback).toMatch(feedbackPattern);
  });

  it('surfaces usage when no target is provided', async () => {
    const targets: ScrollCommandTarget[] = [];
    let error: string | undefined;
    const commands = createRuntimeCommands(
      makeCtx({
        scrollConversation: (target) => {
          targets.push(target);
          return { status: 'scrolled' };
        },
      }),
    );

    await runCommandInTest({
      commands: commands,
      raw: '/scroll',
      screen: 'workflow',
      onError: (message) => {
        error = message;
      },
    });

    expect(targets).toEqual([]);
    expect(error).toEqual(
      expect.stringMatching(/usage: \/scroll <top\|bottom\|page-up\|page-down>/i),
    );
  });

  it('rejects unknown targets before calling the command context', async () => {
    const targets: ScrollCommandTarget[] = [];
    let error: string | undefined;
    const commands = createRuntimeCommands(
      makeCtx({
        scrollConversation: (target) => {
          targets.push(target);
          return { status: 'scrolled' };
        },
      }),
    );

    await runCommandInTest({
      commands: commands,
      raw: '/scroll sideways',
      screen: 'workflow',
      onError: (message) => {
        error = message;
      },
    });

    expect(targets).toEqual([]);
    expect(error).toEqual(expect.stringMatching(/invalid scroll target: sideways/i));
  });

  it('surfaces unavailable feedback from non-UI contexts', async () => {
    let error: string | undefined;
    const commands = createRuntimeCommands(
      makeCtx({
        scrollConversation: () => ({
          status: 'unavailable',
          message: 'Conversation scrolling is not available here.',
        }),
      }),
    );

    await runCommandInTest({
      commands: commands,
      raw: '/scroll top',
      screen: 'workflow',
      onError: (message) => {
        error = message;
      },
    });

    expect(error).toBe('Conversation scrolling is not available here.');
  });
});

describe('/activity command', () => {
  it('toggles the last folded rows through the command context', () => {
    let toggled = false;
    let feedback: string | undefined;
    const commands = createRuntimeCommands(
      makeCtx({
        toggleLatestActivityBatch: () => {
          toggled = true;
          return { status: 'toggled', expanded: true };
        },
        setFeedbackMessage: (message) => {
          feedback = message;
        },
      }),
    );

    runCommandInTest({ commands: commands, raw: '/activity', screen: 'workflow', onError: noop });

    expect(toggled).toBe(true);
    expect(feedback).toBe('Expanded the last folded rows');
  });

  it('reports when no folded rows exist', async () => {
    let error: string | undefined;
    const commands = createRuntimeCommands(
      makeCtx({
        toggleLatestActivityBatch: () => ({
          status: 'unavailable',
          message: 'No folded rows to expand.',
        }),
      }),
    );

    await runCommandInTest({
      commands: commands,
      raw: '/activity',
      screen: 'workflow',
      onError: (message) => {
        error = message;
      },
    });

    expect(error).toBe('No folded rows to expand.');
  });

  it('labels scroll and activity commands for palette and help surfaces', () => {
    const commands = createRuntimeCommands(makeCtx());

    expect(commands.find((command) => command.name === '/scroll')?.label).toBe('scroll');
    expect(commands.find((command) => command.name === '/activity')?.label).toBe('activity');
    expect(commands.find((command) => command.name === '/activity')?.shortcutId).toBe('activity');
  });
});

describe('/queue command', () => {
  it.each([
    {
      state: 'live',
      phase: 'implementing',
      openRunAtRest: false,
      depth: 'nonempty',
      count: 2,
      summary: '2 queued for BUILD on T003',
    },
    {
      state: 'parked',
      phase: 'implementing',
      openRunAtRest: true,
      depth: 'nonempty',
      count: 2,
      summary: '2 queued for BUILD on T003',
    },
    {
      state: 'closed',
      phase: 'complete',
      openRunAtRest: false,
      depth: 'empty',
      count: 0,
      summary: 'Queue is empty',
    },
  ] as const)(
    'bare /queue reports $depth without clearing when $state',
    async ({ phase, openRunAtRest, count, summary }) => {
      const clearQueue = vi.fn(makeCtx().clearQueue);
      const setFeedbackMessage = vi.fn();
      const onError = vi.fn();
      const getQueueCopy = vi.fn(() => queueCopy({ seat: 'build', taskId: 'T003', count }));
      const commands = createRuntimeCommands(
        makeCtx({ getQueueCopy, clearQueue, setFeedbackMessage }),
      );

      await runCommandInTest({
        commands,
        raw: '/queue',
        screen: 'workflow',
        phase,
        openRunAtRest,
        onError,
      });

      expect(getQueueCopy).toHaveBeenCalledExactlyOnceWith();
      expect(setFeedbackMessage).toHaveBeenCalledExactlyOnceWith(summary);
      expect(clearQueue).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    },
  );

  it.each([
    { sub: 'show', name: 'explicit show is refused with /queue and /queue clear' },
    { sub: 'purge', name: 'unknown queue subcommands are refused before clearing' },
  ])('$name', async ({ sub }) => {
    const clearQueue = vi.fn(makeCtx().clearQueue);
    const setFeedbackMessage = vi.fn();
    const onError = vi.fn();
    const commands = createRuntimeCommands(makeCtx({ clearQueue, setFeedbackMessage }));
    const raw = `/queue ${sub}`;

    await runCommandInTest({ commands, raw, screen: 'workflow', onError });

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      `Unknown queue command: ${sub}. Use: /queue or /queue clear`,
      raw,
      'refused',
    );
    expect(setFeedbackMessage).not.toHaveBeenCalled();
    expect(clearQueue).not.toHaveBeenCalled();
  });

  it.each(['/queue', '/queue clear'])('refuses %s on Home', async (raw) => {
    const getQueueCopy = vi.fn(makeCtx().getQueueCopy);
    const clearQueue = vi.fn(makeCtx().clearQueue);
    const onError = vi.fn();
    const commands = createRuntimeCommands(makeCtx({ getQueueCopy, clearQueue }));

    await runCommandInTest({ commands, raw, screen: 'home', onError });

    expect(onError).toHaveBeenCalledExactlyOnceWith(
      '/queue is only available on the workflow screen.',
      raw,
      'refused',
    );
    expect(getQueueCopy).not.toHaveBeenCalled();
    expect(clearQueue).not.toHaveBeenCalled();
  });
});

describe('/palette command', () => {
  it('/palette opens Commands', async () => {
    const openOverlay = vi.fn();
    const onError = vi.fn();
    const commands = createRuntimeCommands(makeCtx({ openOverlay }));

    await runCommandInTest({ commands, raw: '/palette', screen: 'workflow', onError });

    expect(openOverlay).toHaveBeenCalledExactlyOnceWith('command-palette');
    expect(onError).not.toHaveBeenCalled();
    expect(commands.find((entry) => entry.name === '/palette')?.hidden).toBe(true);
  });
});

describe('/sidebar command', () => {
  it('toggles the workflow sidebar and leaves the line above the composer to its hints', async () => {
    let visible = false;
    const setFeedbackMessage = vi.fn();
    const onError = vi.fn();
    const commands = createRuntimeCommands(
      makeCtx({
        toggleSidebar: () => {
          visible = !visible;
          return { status: 'toggled', visible };
        },
        setFeedbackMessage,
      }),
    );

    await runCommandInTest({ commands: commands, raw: '/sidebar', screen: 'workflow', onError });
    expect(visible).toBe(true);
    expect(setFeedbackMessage).not.toHaveBeenCalled();

    await runCommandInTest({ commands: commands, raw: '/sidebar', screen: 'workflow', onError });
    expect(visible).toBe(false);
    expect(setFeedbackMessage).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('says why nothing changed on a terminal too small for the sidebar', async () => {
    let error: string | undefined;
    const setFeedbackMessage = vi.fn();
    const commands = createRuntimeCommands(
      makeCtx({
        toggleSidebar: () => ({
          status: 'unavailable',
          message: 'Sidebar is hidden on small terminals.',
        }),
        setFeedbackMessage,
      }),
    );

    await runCommandInTest({
      commands: commands,
      raw: '/sidebar',
      screen: 'workflow',
      onError: (message) => {
        error = message;
      },
    });

    expect(error).toBe('Sidebar is hidden on small terminals.');
    expect(setFeedbackMessage).not.toHaveBeenCalled();
  });

  it('labels sidebar for palette and help surfaces without claiming a shortcut', () => {
    const command = createRuntimeCommands(makeCtx()).find((entry) => entry.name === '/sidebar');

    expect(command).toMatchObject({
      label: 'sidebar',
      description: 'Show or hide workflow sidebar',
      validScreens: ['workflow'],
    });
    expect(command?.shortcutId).toBeUndefined();
  });
});
