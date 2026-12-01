import { createElement } from 'react';
import { Box, Text } from 'ink';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TestComposer } from '#testing/helpers/composer.js';
import { renderFeature, flushEffects, tick } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { inputHistoryStore } from '../../../../stores/ui/input-history.js';
import { useCommandCompletion } from './hook.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import type { RuntimeCommandDef } from '../../../../core/runtime/commands/types.js';
import { workflowCommands } from '../../../../core/runtime/commands/defs/workflow.js';
import { routerStore } from '../../../../stores/navigation/router.js';
import { makeCtx } from '#testing/helpers/runtime-commands.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { listRowLead } from '../../../list-row/lead.js';

const ENTER = '\r';
const ARROW_UP = '\u001b[A';
const ARROW_DOWN = '\u001b[B';

const COMMANDS: RuntimeCommandDef[] = [
  {
    kind: 'noarg',
    name: '/help',
    label: 'Help',
    description: 'Show help',
    category: 'navigate',
    validScreens: ['home'],
    handler: () => {},
  },
  {
    kind: 'arg',
    name: '/copy',
    label: 'Copy',
    description: 'Copy a value',
    category: 'navigate',
    args: { kind: 'free', hint: '<text>' },
    validScreens: ['home'],
    handler: () => {},
  },
  {
    kind: 'arg',
    name: '/queue',
    label: 'Queue',
    description: 'Manage the queue',
    category: 'navigate',
    args: { kind: 'free', hint: '<text>' },
    validScreens: ['home'],
    handler: () => {},
  },
  {
    kind: 'noarg',
    name: '/sidebar',
    label: 'Sidebar',
    description: 'Toggle the sidebar',
    category: 'navigate',
    validScreens: ['home'],
    handler: () => {},
  },
  {
    kind: 'arg',
    name: '/mode',
    label: 'Mode',
    description: 'Workflow mode',
    category: 'crew',
    args: { kind: 'closed', options: ['instant', 'quick', 'standard', 'speckit'], optional: true },
    validScreens: ['home'],
    handler: () => {},
  },
  {
    kind: 'arg',
    name: '/crew',
    label: 'Crew',
    description: 'Who fills each seat',
    category: 'crew',
    args: { kind: 'closed', options: ['plan', 'build', 'review'], optional: true },
    validScreens: ['home'],
    handler: () => {},
  },
  {
    kind: 'arg',
    name: '/skills',
    label: 'Skills',
    description: 'Select planner skills',
    category: 'navigate',
    args: {
      kind: 'closed',
      options: ['alpha', 'bravo', 'guard'],
      optionDescriptions: {
        alpha: 'Reviews alpha conventions',
        bravo: 'Drafts bravo notes',
        guard: 'Audits security surfaces',
      },
      optional: true,
      multi: true,
      match: 'fuzzy',
    },
    validScreens: ['home'],
    handler: () => {},
  },
  {
    kind: 'arg',
    name: '/scroll',
    label: 'Scroll',
    description: 'Scroll the transcript',
    category: 'view',
    args: { kind: 'closed', options: ['top', 'bottom', 'page-up', 'page-down'] },
    validScreens: ['home'],
    handler: () => {},
  },
  {
    kind: 'arg',
    name: '/revise-spec',
    label: 'Revise spec',
    description: 'Revise the spec',
    category: 'workflow',
    args: { kind: 'free', hint: '<instruction>' },
    validScreens: ['home'],
    handler: () => {},
  },
  {
    kind: 'noarg',
    name: '/settings',
    label: 'Settings',
    description: 'Crew, validation, workflow',
    category: 'navigate',
    validScreens: ['home'],
    handler: () => {},
  },
];

function ShowSuggestionsHarness({ value, suppressed }: { value: string; suppressed?: boolean }) {
  const command = useCommandCompletion({
    commands: COMMANDS,
    shortcutContext: { screen: 'home', inputMode: 'normal', keyboardActive: false },
    value,
    setValue: () => {},
    onRuntimeCommand: () => {},
    suppressed,
  });
  return createElement(Text, null, String(command.showSuggestions));
}

const HINTED_COMMANDS: RuntimeCommandDef[] = [
  {
    kind: 'arg',
    name: '/mode',
    label: 'Mode',
    description: 'Workflow mode',
    category: 'crew',
    args: {
      kind: 'closed',
      options: ['quick', 'standard', 'speckit'],
      optionHints: { standard: 'current' },
      optional: true,
    },
    validScreens: ['home'],
    handler: () => {},
  },
];

function rowContaining(frame: string, text: string): string {
  const row = stripAnsiStyles(frame)
    .split('\n')
    .find((line) => line.includes(text));
  if (row === undefined) throw new Error(`Missing completion row: ${text}`);
  return row;
}

function renderComposer(
  commands: RuntimeCommandDef[] = COMMANDS,
  currentScreen: 'home' | 'workflow' = 'home',
) {
  const commandCalls: string[] = [];
  const submits: string[] = [];
  const ui = renderFeature(
    createElement(
      Box,
      { flexDirection: 'column', height: 12, justifyContent: 'flex-end' },
      createElement(TestComposer, {
        commands,
        currentScreen,
        mode: 'normal',
        hint: '',
        onSubmit: (submission) => submits.push(submission.message.text),
        onRuntimeCommand: (command: string) => commandCalls.push(command),
      }),
    ),
  );
  return { ui, commandCalls, submits };
}

describe('useCommandCompletion submit routing', () => {
  beforeEach(() => {
    resetAllStores();
  });

  it('sends an unmatched slash command to the dispatcher on Enter', async () => {
    const { ui, commandCalls, submits } = renderComposer();

    await flushEffects();
    ui.stdin.write('/nope');
    await tick(20);
    await vi.waitFor(() => {
      expect(ui.lastFrame()).toContain('/nope');
    });
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => {
      expect(commandCalls).toEqual(['/nope']);
    });

    expect(submits).toEqual([]);
    ui.unmount();
  });

  it.each(['/copy path', '/queue clear'])('forwards %s unchanged on Enter', async (typed) => {
    const { ui, commandCalls, submits } = renderComposer();

    await flushEffects();
    ui.stdin.write(typed);
    await tick(20);
    await vi.waitFor(() => {
      expect(ui.lastFrame()).toContain(typed);
    });
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => {
      expect(commandCalls).toEqual([typed]);
    });

    expect(submits).toEqual([]);
    ui.unmount();
  });

  it.each(['/Users/dev/notes/brief.md', '/tmp/brief.md read this first'])(
    'sends the pasted path %s to the planner on Enter, not to the commands',
    async (typed) => {
      const { ui, commandCalls, submits } = renderComposer();

      await flushEffects();
      ui.stdin.write(typed);
      await tick(20);
      await vi.waitFor(() => {
        expect(ui.lastFrame()).toContain(typed);
      });
      await flushEffects();
      ui.stdin.write(ENTER);
      await vi.waitFor(() => {
        expect(submits).toEqual([typed]);
      });

      expect(commandCalls).toEqual([]);
      expect(ui.lastFrame()).not.toContain('Unknown command');
      ui.unmount();
    },
  );

  it('runs the highlighted command when one matches the token', async () => {
    const { ui, commandCalls } = renderComposer();

    await flushEffects();
    ui.stdin.write('/cop');
    await tick(20);
    await vi.waitFor(() => {
      expect(ui.lastFrame()).toContain('/cop');
    });
    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => {
      expect(commandCalls).toEqual(['/copy']);
    });
    ui.unmount();
  });
});

function WorkflowNamesHarness({ value }: { value: string }) {
  const command = useCommandCompletion({
    commands: workflowCommands(makeCtx()),
    shortcutContext: { screen: 'workflow', inputMode: 'normal', keyboardActive: false },
    value,
    setValue: () => {},
    onRuntimeCommand: () => {},
  });
  return createElement(Text, null, command.filtered.map((row) => row.name).join(' '));
}

describe('/queue completion', () => {
  beforeEach(() => {
    resetAllStores();
  });

  it('only clear is offered as an argument', async () => {
    const ui = renderFeature(createElement(WorkflowNamesHarness, { value: '/queue ' }));

    try {
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('clear'));
      expect(ui.lastFrame().trim()).toBe('clear');
    } finally {
      ui.unmount();
    }
  });

  it('submits the exact bare /queue through completion', async () => {
    const { ui, commandCalls, submits } = renderComposer(workflowCommands(makeCtx()), 'workflow');

    try {
      await flushEffects();
      ui.stdin.write('/queue');
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('Show or clear the message queue'));

      ui.stdin.write(ENTER);
      await vi.waitFor(() => expect(commandCalls).toEqual(['/queue']));
      expect(submits).toEqual([]);
    } finally {
      ui.unmount();
    }
  });

  it.each(['/queue ', '/queue c'])('submits %j without completing it to clear', async (typed) => {
    const { ui, commandCalls } = renderComposer(workflowCommands(makeCtx()), 'workflow');

    try {
      await flushEffects();
      ui.stdin.write(typed);
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('clear'));
      ui.stdin.write(ENTER);
      await vi.waitFor(() => expect(commandCalls).toEqual([typed]));
    } finally {
      ui.unmount();
    }
  });

  it('runs clear when picked and resets the selection for the next /queue', async () => {
    const { ui, commandCalls } = renderComposer(workflowCommands(makeCtx()), 'workflow');

    try {
      await flushEffects();
      ui.stdin.write('/queue ');
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('clear'));
      ui.stdin.write(ARROW_DOWN);
      await vi.waitFor(() =>
        expect(rowContaining(ui.lastFrame(), 'clear')).toContain(`${listRowLead('active')}clear`),
      );
      ui.stdin.write(ENTER);
      await vi.waitFor(() => expect(commandCalls).toEqual(['/queue clear']));
      await vi.waitFor(() => expect(ui.lastFrame()).not.toContain('clear'));

      ui.stdin.write('/queue ');
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('clear'));
      ui.stdin.write(ENTER);
      await vi.waitFor(() => expect(commandCalls).toEqual(['/queue clear', '/queue ']));
    } finally {
      ui.unmount();
    }
  });
});

describe('useCommandCompletion on a run at rest', () => {
  beforeEach(() => {
    resetAllStores();
  });

  const atRest = (applying: { at: string; backupId: string } | undefined) =>
    routerStore.init({
      screen: 'workflow',
      run: makeRunRecord({
        hydration: {
          kind: 'loaded',
          state: makeWorkflowState({
            phase: 'complete',
            ...(applying !== undefined && { applying }),
          }),
        },
        status: {
          kind: 'open',
          stop: { kind: 'stopped', on: { kind: 'interrupted' } },
          resumeAt: { kind: 'review', cycle: 0 },
        },
      }),
      execution: { kind: 'at-rest' },
    });

  it('lists /end on an open run', async () => {
    atRest(undefined);
    const ui = renderFeature(createElement(WorkflowNamesHarness, { value: '/en' }));
    await tick(20);
    expect(ui.lastFrame()).toContain('/end');
    ui.unmount();
  });

  it('does not list /end while its Apply did not finish', async () => {
    atRest({ at: '2026-10-17T00:00:00.000Z', backupId: 'b1' });
    const ui = renderFeature(createElement(WorkflowNamesHarness, { value: '/en' }));
    await tick(20);
    expect(ui.lastFrame()).not.toContain('/end');
    ui.unmount();
  });
});

describe('useCommandCompletion suppression', () => {
  beforeEach(() => {
    resetAllStores();
  });

  it('suppressed hides command suggestions for a bare slash value', async () => {
    const shown = renderFeature(createElement(ShowSuggestionsHarness, { value: '/help' }));
    await tick(20);
    expect(shown.lastFrame()).toContain('true');
    shown.unmount();

    const hidden = renderFeature(
      createElement(ShowSuggestionsHarness, { value: '/help', suppressed: true }),
    );
    await tick(20);
    expect(hidden.lastFrame()).toContain('false');
    hidden.unmount();
  });

  it('recalling a bare slash command keeps history stepping on up-arrow', async () => {
    inputHistoryStore.hydrate(['/sidebar', 'older-a', 'older-b']);
    const { ui } = renderComposer();

    await flushEffects();
    ui.stdin.write(ARROW_UP);
    await tick(20);
    await vi.waitFor(() => {
      expect(ui.lastFrame()).toContain('/sidebar');
    });
    expect(ui.lastFrame()).not.toContain('Toggle the sidebar');

    await flushEffects();
    ui.stdin.write(ARROW_UP);
    await tick(20);
    await vi.waitFor(() => {
      expect(ui.lastFrame()).toContain('older-a');
    });
    ui.unmount();
  });
});

describe('useCommandCompletion closed arguments', () => {
  beforeEach(() => {
    resetAllStores();
  });

  it('lists the closed option set after the space and runs the picked option on Enter', async () => {
    const { ui, commandCalls } = renderComposer();

    await flushEffects();
    ui.stdin.write('/mode ');
    await tick(20);
    await vi.waitFor(() => {
      const frame = ui.lastFrame();
      expect(frame).toContain('instant');
      expect(frame).toContain('quick');
      expect(frame).toContain('standard');
      expect(frame).toContain('speckit');
    });

    await flushEffects();
    ui.stdin.write('sp');
    await tick(20);
    await vi.waitFor(() => {
      const frame = ui.lastFrame();
      expect(frame).toContain('speckit');
      expect(frame).not.toContain('instant');
    });

    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => {
      expect(commandCalls).toEqual(['/mode speckit']);
    });
    ui.unmount();
  });

  it('runs the highlighted option on Enter when the closed argument is optional', async () => {
    const { ui, commandCalls } = renderComposer();

    await flushEffects();
    ui.stdin.write('/mode ');
    await tick(20);
    await vi.waitFor(() => {
      expect(ui.lastFrame()).toContain('instant');
    });

    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => {
      expect(commandCalls).toEqual(['/mode instant']);
    });
    ui.unmount();
  });

  it('runs the highlighted option on Enter when the closed argument is required', async () => {
    const { ui, commandCalls } = renderComposer();

    await flushEffects();
    ui.stdin.write('/scroll ');
    await tick(20);
    await vi.waitFor(() => {
      expect(ui.lastFrame()).toContain('top');
    });

    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => {
      expect(commandCalls).toEqual(['/scroll top']);
    });
    ui.unmount();
  });

  it('shows no suggestions when no closed option matches the typed prefix', async () => {
    const hidden = renderFeature(createElement(ShowSuggestionsHarness, { value: '/mode zz' }));
    await tick(20);
    expect(hidden.lastFrame()).toContain('false');
    hidden.unmount();
  });

  it('shows no suggestions for a pasted absolute path', async () => {
    for (const value of ['/Users/dev/Projects/app/docs', '/tmp/brief.md']) {
      const hidden = renderFeature(createElement(ShowSuggestionsHarness, { value }));
      await tick(20);
      expect(hidden.lastFrame(), value).toContain('false');
      hidden.unmount();
    }
  });

  it('shows no suggestions once a free-argument command has its space', async () => {
    const shown = renderFeature(createElement(ShowSuggestionsHarness, { value: '/revise-spec' }));
    await tick(20);
    expect(shown.lastFrame()).toContain('true');
    shown.unmount();

    const hidden = renderFeature(createElement(ShowSuggestionsHarness, { value: '/revise-spec ' }));
    await tick(20);
    expect(hidden.lastFrame()).toContain('false');
    hidden.unmount();
  });

  it('renders the description supplied for a closed option', async () => {
    const { ui } = renderComposer();

    await flushEffects();
    ui.stdin.write('/skills ');
    await tick(20);
    await vi.waitFor(() => {
      const frame = ui.lastFrame();
      expect(frame).toContain('Reviews alpha conventions');
      expect(frame).toContain('Drafts bravo notes');
    });
    ui.unmount();
  });

  it('marks the closed option an option hint names, and leaves the others bare', async () => {
    const { ui } = renderComposer(HINTED_COMMANDS);

    await flushEffects();
    ui.stdin.write('/mode ');
    await tick(20);
    await vi.waitFor(() => {
      const frame = ui.lastFrame() ?? '';
      expect(rowContaining(frame, 'standard')).toContain('current');
      expect(rowContaining(frame, 'quick')).not.toContain('current');
    });
    ui.unmount();
  });

  it('falls back to an empty description when a closed option has none', async () => {
    const { ui } = renderComposer();

    await flushEffects();
    ui.stdin.write('/mode ');
    await tick(20);
    await vi.waitFor(() => {
      const frame = ui.lastFrame();
      expect(frame).toContain('instant');
      expect(frame).not.toContain('Workflow mode');
    });
    ui.unmount();
  });
});

describe('useCommandCompletion fuzzy multi arguments', () => {
  beforeEach(() => {
    resetAllStores();
  });

  it('description match: lists the option whose description mentions the query', async () => {
    const { ui } = renderComposer();

    await flushEffects();
    ui.stdin.write('/skills sec');
    await tick(20);
    await vi.waitFor(() => {
      const frame = ui.lastFrame();
      expect(frame).toContain('Audits security surfaces');
      expect(frame).not.toContain('Drafts bravo notes');
    });
    ui.unmount();
  });

  it('fuzzy match: lists an option the query only matches out of order', async () => {
    const { ui } = renderComposer();

    await flushEffects();
    ui.stdin.write('/skills brv');
    await tick(20);
    await vi.waitFor(() => {
      const frame = ui.lastFrame();
      expect(frame).toContain('Drafts bravo notes');
      expect(frame).not.toContain('Audits security surfaces');
    });
    ui.unmount();
  });

  it('second token keeps menu open and completes onto the first', async () => {
    const { ui, commandCalls } = renderComposer();

    await flushEffects();
    ui.stdin.write('/skills alpha b');
    await tick(20);
    await vi.waitFor(() => {
      const frame = ui.lastFrame();
      expect(frame).toContain('Drafts bravo notes');
      expect(frame).not.toContain('Audits security surfaces');
    });

    await flushEffects();
    ui.stdin.write(ENTER);
    await vi.waitFor(() => {
      expect(commandCalls).toEqual(['/skills alpha bravo']);
    });
    ui.unmount();
  });

  it('a trailing space empties the query and reopens the whole set for the next token', async () => {
    const { ui } = renderComposer();

    await flushEffects();
    ui.stdin.write('/skills alpha ');
    await tick(20);
    await vi.waitFor(() => {
      const frame = ui.lastFrame();
      expect(frame).toContain('Reviews alpha conventions');
      expect(frame).toContain('Drafts bravo notes');
      expect(frame).toContain('Audits security surfaces');
    });
    ui.unmount();
  });
});
