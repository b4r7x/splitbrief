import { queueCopy } from '../../features/workflow/queue-copy.js';
import { phaseStage } from '../../core/phases/rail.js';
import { beforeEach, afterEach, describe, it, expect, onTestFinished, vi } from 'vitest';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeImplementerGenerate } from '#testing/helpers/events/implementer.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { addEvent } from '../../stores/workflow/actions/event.js';
import { useRuntimeCommands } from '../command-context.js';
import { Box } from 'ink';
import { render } from 'ink-testing-library';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeSession } from '#testing/helpers/factories/session.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { saveSummary } from '../../core/sessions/io.js';
import { configStore } from '../../stores/project/config.js';
import { overlayStore } from '../../stores/ui/overlay.js';
import { feedbackStore } from '../../stores/ui/feedback.js';
import { routerStore } from '../../stores/navigation/router.js';
import { sessionsStore } from '../../stores/project/sessions.js';
import { skillsStore } from '../../stores/project/skills.js';
import { lifecycleStore } from '../../stores/workflow/lifecycle/state.js';
import { runViewStore } from '../../stores/workflow/run-view.js';
import { commandPaletteMruStore } from '../../stores/ui/command-palette-mru.js';
import { composerDraftStore } from '../../stores/ui/composer-draft.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { terminalOutputStore } from '../../stores/ui/terminal-output.js';
import { createRuntimeCommands } from '../../core/runtime/commands/registry.js';
import { executeRuntimeCommand } from '../../core/runtime/commands/dispatch.js';
import { COMMAND_CATEGORY_LABELS } from '../../core/runtime/commands/types.js';
import type {
  RuntimeCommandContext,
  RuntimeCommandDef,
} from '../../core/runtime/commands/types.js';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import {
  type FilteredStdinHarness,
  renderThroughFilteredStdin,
} from '#testing/helpers/filtered-stdin-harness.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { collectClickableZones } from '#testing/helpers/mouse-zones.js';
import { stepBytes } from '#testing/helpers/input-steps.js';
import { wireAppMouse } from '../mouse.js';
import { _resetMouseZones } from '../../lib/terminal/mouse-zones.js';
import { glyph } from '../../lib/glyphs.js';
import { Composer } from '../../components/composer/view.js';
import { composerLiveStore } from '../../stores/ui/composer-live.js';
import { CommandPaletteOverlay } from './palette.js';

// The composer lists the project files with a git child. Each test deletes its project folder at
// the end, and a git child that reads its working folder after that scans the whole temp folder.
vi.mock('../../lib/git/files.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/git/files.js')>()),
  listTrackedAndUntrackedFiles: async () => null,
}));

async function write(instance: ReturnType<typeof render>, chars: string): Promise<void> {
  await flushEffects();
  instance.stdin.write(chars);
}

function createTestCommands(): RuntimeCommandDef[] {
  const ctx: RuntimeCommandContext = {
    openOverlay: overlayStore.open,
    navigate: (to) => routerStore.navigate({ to }),
    quit: () => {},
    resumeRun: () => undefined,
    steerRun: () => undefined,
    endRun: () => true,
    refreshRun: () => {},
    setFeedbackMessage: feedbackStore.setInfo,
    setFeedbackError: feedbackStore.setError,
    refreshDetection: async () => ({
      status: 'fresh',
      published: true,
      lanes: {
        readiness: { outcome: 'fresh' },
        modelsDev: { outcome: 'fresh' },
        cliModels: { outcome: 'fresh' },
      },
    }),
    refreshProjectFiles: () => {},
    listSkills: () => [],
    toggleSkill: () => ({ status: 'unknown' }),
    refreshSkills: async () => {},
    getQueueCopy: (count) =>
      queueCopy({
        seat: phaseStage(runViewStore.get().phase),
        count: count ?? lifecycleStore.get().queueDepth,
      }),
    clearQueue: () => ({ status: 'cleared', count: 0 }),
    attachImage: () => ({ ok: false, reason: 'not-found' }),
    detachImage: () => false,
    listAttachments: () => [],
    acceptRun: async () => ({
      status: 'snapshot-accepted',
      snapshotId: 'test-snapshot',
      isFirstSnapshot: false,
    }),
    rejectRun: async () => ({ status: 'empty' }),
    scrollConversation: () => ({ status: 'scrolled' }),
    toggleLatestActivityBatch: () => ({ status: 'toggled', expanded: true }),
    listBriefs: () => [],
    toggleSidebar: () => ({ status: 'toggled', visible: true }),
    copyTarget: async () => 'empty',
  };
  return createRuntimeCommands(ctx);
}

function runCommand(commands: RuntimeCommandDef[], raw: string) {
  return executeRuntimeCommand(commands, raw, {
    screen: routerStore.get().screen,
    phase: runViewStore.get().phase,
    plannerSupportsImages: true,
    openRunAtRest: false,
    applyUnfinished: false,
    applying: false,
    onError: feedbackStore.setError,
  });
}

function renderCommandPalette(): ReturnType<typeof render> {
  const commands = createTestCommands();
  return render(
    <CommandPaletteOverlay
      commands={commands}
      onRuntimeCommand={(raw) => runCommand(commands, raw)}
    />,
  );
}

// The home composer stays mounted under the palette, as the layout keeps it, and takes no keys
// while an overlay covers it.
function HomeUnderPalette({ commands }: { commands: RuntimeCommandDef[] }) {
  const active = overlayStore.use((s) => s.active);
  return (
    <Box flexDirection="column">
      <Composer
        commands={commands}
        currentScreen="home"
        mode="normal"
        hint=""
        onSubmit={() => {}}
        onRuntimeCommand={(raw) => {
          void runCommand(commands, raw);
        }}
        disabled={active !== 'none'}
      />
      {active === 'command-palette' && (
        <CommandPaletteOverlay
          commands={commands}
          onRuntimeCommand={(raw) => runCommand(commands, raw)}
        />
      )}
    </Box>
  );
}

/** The palette fed by the commands the app builds, as the app root mounts it over the run screen. */
function RunScreenPalette() {
  const { commands, handleRuntimeCommand } = useRuntimeCommands({
    exit: () => {},
    phase: 'implementing',
  });
  return (
    <CommandPaletteOverlay
      commands={commands}
      onRuntimeCommand={(raw) => handleRuntimeCommand(raw, 'workflow', 'row')}
    />
  );
}

function enterWorkflowScreen(): void {
  routerStore.navigate({
    to: 'workflow',
    run: makeRunRecord(),
    execution: {
      kind: 'local',
      prepared: makePreparedExecution({
        projectDir,
        sessionId: 'command-palette-session',
        feature: 'command palette workflow',
        config: makeConfig(),
        gates: () => [],
      }),
    },
  });
}

// Command rows are sectioned by category; task, session, custom and skill rows by their source.
const GROUP_HEADERS = [
  ...Object.values(COMMAND_CATEGORY_LABELS),
  'Tasks',
  'Sessions',
  'Actions',
  'Skills',
];

function innerText(line: string): string {
  // Strip the OverlayPanel frame (vertical borders + padding) so the checks below see the bare
  // row content; the ascii glyph tier renders the round border as `+-|`.
  return stripAnsiStyles(line)
    .replace(/^\s*[|│]\s*/u, '')
    .replace(/\s*[|│]\s*$/u, '')
    .trim();
}

function sectionHeaders(frame: string): string[] {
  return frame
    .split('\n')
    .map(innerText)
    .filter((text) => GROUP_HEADERS.includes(text));
}

function commandRows(frame: string): string[] {
  return paletteResultRows(frame).filter((line) =>
    innerText(line).replace(glyph('liveBar'), '').trimStart().startsWith('/'),
  );
}

function paletteResultRows(frame: string): string[] {
  return frame.split('\n').filter((line) => {
    const text = innerText(line);
    if (text === '') return false;
    if (/^[+-]+$/.test(text)) return false;
    if (text.startsWith(`${glyph('prompt')} `)) return false;
    if (/^(?:↑↓ select|⏎ run or fill in|esc close)/u.test(text)) return false;
    if (text === 'No matching commands') return false;
    if (/^[↑↓] (?:\d+ )?more$/.test(text)) return false;
    if (GROUP_HEADERS.includes(text)) return false;
    return true;
  });
}

function rowContaining(rows: string[], text: string): string {
  const row = rows.find((line) => line.includes(text));
  expect(row).toBeDefined();
  return row ?? '';
}

// The column the description column opens at: the first ink past the row's label, whatever the
// label happens to be. A row whose label column is wider pushes this further right.
function descriptionStart(row: string, label: string): number {
  const plain = stripAnsiStyles(row);
  const afterLabel = plain.indexOf(label) + label.length;
  return afterLabel + plain.slice(afterLabel).search(/\S/u);
}

// The bordered panel's own height. The overlay's outer box always fills the terminal, so the
// frame's line count never moves; the silhouette that jumps as a query narrows is this one.
function panelHeight(frame: string): number {
  const lines = stripAnsiStyles(frame).split('\n');
  const rules = lines.flatMap((line, index) =>
    /^\s*[+\u256d\u2570][-\u2500]+/u.test(line) ? [index] : [],
  );
  const first = rules.at(0) ?? -1;
  const last = rules.at(-1) ?? -1;
  return last - first + 1;
}

function promptLine(frame: string): string {
  const marker = `${glyph('prompt')} `;
  return (
    stripAnsiStyles(frame)
      .split('\n')
      .find((line) => line.includes(marker)) ?? ''
  );
}

const DOWN = '\u001b[B';
const UP = '\u001b[A';
const ENTER = '\r';
const ESC = '\u001b';
const BACKSPACE = '\u007f';

let projectDir = '';

beforeEach(() => {
  projectDir = createTempDir('command-palette-overlay-test');
  configStore.__testReset({ config: makeConfig(), projectDir });
  overlayStore.reset();
  feedbackStore.reset();
  routerStore.reset();
  sessionsStore.reset();
  skillsStore.reset();
  runViewStore.reset();
  lifecycleStore.reset();
  commandPaletteMruStore.__testReset();
  composerDraftStore.clear();
  terminalSizeStore.reset();
  _resetMouseZones();
  overlayStore.open('command-palette');
});

afterEach(() => {
  configStore.reset();
  overlayStore.reset();
  feedbackStore.reset();
  routerStore.reset();
  sessionsStore.reset();
  skillsStore.reset();
  runViewStore.reset();
  lifecycleStore.reset();
  commandPaletteMruStore.__testReset();
  composerDraftStore.clear();
  terminalSizeStore.reset();
  if (projectDir) cleanupTempDir(projectDir);
  projectDir = '';
});

describe('CommandPaletteOverlay', () => {
  it('names the surface in the filter placeholder and offers the run-or-fill-in hint', async () => {
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);
    const raw = instance.lastFrame() ?? '';
    const frame = stripAnsiStyles(raw);
    expect(promptLine(raw)).toContain('Type a command…');
    expect(frame).toContain('↑↓ select');
    expect(frame).toContain('run or fill in');
    expect(frame).toContain('esc close');
    expect(commandRows(raw).length).toBeGreaterThan(0);
    instance.unmount();
  });

  it('sheds whole hint tokens instead of cutting a word at 40 columns', async () => {
    terminalSizeStore.__testReset({ cols: 40, rows: 24 });
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    const hintRow = stripAnsiStyles(instance.lastFrame() ?? '')
      .split('\n')
      .map(innerText)
      .find((line) => line.startsWith('↑↓ select'));
    expect(hintRow).toBe('↑↓ select · ⏎ run or fill in');
    expect(hintRow).not.toContain('…');
    instance.unmount();
  });

  it('typing and backspace update the query text shown on screen', async () => {
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    await write(instance, 'hel');
    await tick(1);
    await tick(1);

    expect(promptLine(instance.lastFrame() ?? '')).toContain('hel');
    await write(instance, BACKSPACE);
    await tick(1);
    await tick(1);

    const line = promptLine(instance.lastFrame() ?? '');
    expect(line).toContain('he');
    expect(line).not.toContain('hel');
    instance.unmount();
  });

  it('backspace removes a whole emoji from the query, not a lone surrogate', async () => {
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    await write(instance, 'hi😀');
    await tick(1);
    await tick(1);
    expect(promptLine(instance.lastFrame() ?? '')).toContain('hi😀');

    await write(instance, BACKSPACE);
    await tick(1);
    await tick(1);

    const raw = instance.lastFrame() ?? '';
    const frame = stripAnsiStyles(raw);
    expect(promptLine(raw)).toContain('hi');
    expect(promptLine(raw)).not.toContain('😀');
    // No half of the surrogate pair left behind.
    expect(frame).not.toContain('\ud83d');
    expect(frame).not.toContain('\ude00');
    instance.unmount();
  });

  it.each([
    ['one command', 'resume', '⏎ run or fill in · esc close'],
    ['no command', 'xyzzyxyzzy', 'esc close'],
  ])('names no ↑↓ key when the filter leaves %s', async (_name, query, legend) => {
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    await write(instance, query);
    await tick(1);
    await tick(1);

    const lines = stripAnsiStyles(instance.lastFrame() ?? '')
      .split('\n')
      .map(innerText);
    expect(lines).toContain(legend);
    expect(lines.join('\n')).not.toContain('↑↓');
    instance.unmount();
  });

  it('shows "No matching commands" when query has no matches', async () => {
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    await write(instance, 'xyzzyxyzzy');
    await tick(1);
    await tick(1);

    const frame = instance.lastFrame() ?? '';
    expect(frame).toContain('No matching commands');
    instance.unmount();
  });

  it('Escape closes the overlay', async () => {
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    expect(overlayStore.get().active).toBe('command-palette');
    await write(instance, ESC);
    await tick(1);
    await tick(1);

    expect(overlayStore.get().active).toBe('none');
    instance.unmount();
  });

  it('arrow keys move the visible cursor between results', async () => {
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    const initial = instance.lastFrame() ?? '';
    await write(instance, DOWN);
    await tick(1);
    await tick(1);
    const afterDown = instance.lastFrame() ?? '';
    await write(instance, UP);
    await tick(1);
    await tick(1);
    const afterUp = instance.lastFrame() ?? '';

    expect(afterDown).not.toBe(initial);
    expect(afterUp).toBe(initial);
    instance.unmount();
  });

  it('wraps up from the first result to the last and runs it on Enter', async () => {
    const commands: RuntimeCommandDef[] = [
      {
        kind: 'noarg',
        name: '/wrap-one',
        label: 'Wrap one',
        description: 'first row of the wrap case',
        category: 'navigate',
        validScreens: ['home'],
        handler: () => {},
      },
      {
        kind: 'noarg',
        name: '/wrap-two',
        label: 'Wrap two',
        description: 'middle row of the wrap case',
        category: 'navigate',
        validScreens: ['home'],
        handler: () => {},
      },
      {
        kind: 'noarg',
        name: '/wrap-three',
        label: 'Wrap three',
        description: 'last row of the wrap case',
        category: 'navigate',
        validScreens: ['home'],
        handler: () => {
          overlayStore.open('settings');
        },
      },
    ];
    const instance = render(
      <CommandPaletteOverlay
        commands={commands}
        onRuntimeCommand={(raw) =>
          executeRuntimeCommand(commands, raw, {
            screen: routerStore.get().screen,
            phase: runViewStore.get().phase,
            plannerSupportsImages: true,
            openRunAtRest: false,
            applyUnfinished: false,
            applying: false,
            onError: feedbackStore.setError,
          })
        }
      />,
    );
    await tick(1);
    await tick(1);

    const initialRows = paletteResultRows(instance.lastFrame() ?? '');
    expect(initialRows).toHaveLength(3);
    expect(innerText(initialRows[0] ?? '')).toContain('/wrap-one');
    expect(innerText(initialRows[0] ?? '').startsWith(glyph('liveBar'))).toBe(true);

    await write(instance, UP);
    await tick(1);
    await tick(1);

    const wrappedRows = paletteResultRows(instance.lastFrame() ?? '');
    const firstRow = wrappedRows.find((row) => innerText(row).includes('/wrap-one')) ?? '';
    const lastRow = wrappedRows.find((row) => innerText(row).includes('/wrap-three')) ?? '';
    expect(innerText(firstRow).startsWith(glyph('liveBar'))).toBe(false);
    expect(innerText(lastRow).startsWith(glyph('liveBar'))).toBe(true);

    await write(instance, ENTER);
    await tick(1);
    await tick(1);

    expect(overlayStore.get().active).toBe('settings');
    expect(commandPaletteMruStore.get().ids).toEqual(['command:/wrap-three']);
    instance.unmount();
  });

  it('Enter selects the highlighted command, records MRU, and closes the palette', async () => {
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    expect(overlayStore.get().active).toBe('command-palette');
    expect(commandPaletteMruStore.get().ids).toHaveLength(0);

    await write(instance, ENTER);
    await tick(1);
    await tick(1);

    expect(overlayStore.get().active).toBe('help');
    expect(commandPaletteMruStore.get().ids).toEqual(['command:/help']);
    instance.unmount();
  });

  it('clicking a result row runs its action, records MRU, and closes the palette', async () => {
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    expect(overlayStore.get().active).toBe('command-palette');
    expect(commandPaletteMruStore.get().ids).toHaveLength(0);

    collectClickableZones({ cols: 100, rows: 50 }).get('palette:command:/help')?.();
    await tick(1);
    await tick(1);

    expect(overlayStore.get().active).toBe('help');
    expect(commandPaletteMruStore.get().ids).toEqual(['command:/help']);
    instance.unmount();
  });

  it('session items from disk appear in results when query matches', async () => {
    const session = makeSession({
      id: 'sess-abc',
      feature: 'add login form',
      status: 'open',
      summary: null,
    });
    saveSummary({ projectDir: projectDir, sessionId: session.id }, session);
    sessionsStore.load(projectDir);

    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    await write(instance, 'add login');
    await tick(1);
    await tick(1);

    const frame = instance.lastFrame() ?? '';
    expect(frame).toContain('Sessions');
    expect(frame).toContain('add login form');
    instance.unmount();
  });

  it('keeps the words of a task written on two lines apart on its session row', async () => {
    const session = makeSession({
      id: 'sess-two-lines',
      feature: 'Add fixtures,\nas one task',
      status: 'open',
      summary: null,
    });
    saveSummary({ projectDir: projectDir, sessionId: session.id }, session);
    sessionsStore.load(projectDir);

    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    await write(instance, 'fixtures');
    await tick(1);
    await tick(1);

    expect(instance.lastFrame() ?? '').toContain('Add fixtures, as one task');
    instance.unmount();
  });

  it('custom items from config appear in results when searched', async () => {
    const baseConfig = makeConfig();
    configStore.__testReset({
      config: {
        ...baseConfig,
        palette: {
          customActions: [
            {
              id: 'my-cmd',
              label: 'SuperUniquePaletteAction',
              description: 'zxqwerty',
              command: '/refresh',
            },
          ],
        },
      },
      projectDir,
    });

    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    await write(instance, 'SuperUniquePaletteAction');
    await tick(1);
    await tick(1);

    const frame = instance.lastFrame() ?? '';
    expect(frame).toContain('SuperUniquePaletteAction');
    expect(frame).toContain('Actions');
    instance.unmount();
  });

  it('executes a custom palette command from config', async () => {
    const baseConfig = makeConfig();
    configStore.__testReset({
      config: {
        ...baseConfig,
        palette: {
          customActions: [
            {
              id: 'open-settings-custom',
              label: 'Open Settings Custom Action',
              command: '/settings',
            },
          ],
        },
      },
      projectDir,
    });

    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    await write(instance, 'Open Settings Custom Action');
    await tick(1);
    await tick(1);
    await write(instance, ENTER);
    await tick(1);
    await tick(1);

    expect(overlayStore.get().active).toBe('settings');
    instance.unmount();
  });

  it.each([
    { phase: 'idle', showsTask: false },
    { phase: 'implementing', showsTask: true },
    { phase: 'validating-task', showsTask: true },
    { phase: 'escalating', showsTask: true },
  ] as const)('task item visibility follows the $phase phase', async ({ phase, showsTask }) => {
    runViewStore.__testReset({
      phase,
      briefs: {
        tasks: [{ id: 'T001', title: 'uniquetasktitle123', status: 'in_progress' }],
      },
    });
    lifecycleStore.__testReset();

    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);
    await write(instance, 'uniquetasktitle123');
    await tick(1);
    await tick(1);

    const frame = instance.lastFrame() ?? '';
    if (showsTask) {
      expect(paletteResultRows(frame).some((row) => row.includes('uniquetasktitle123'))).toBe(true);
      expect(frame).toContain('Tasks');
    } else {
      expect(paletteResultRows(frame).some((row) => row.includes('uniquetasktitle123'))).toBe(
        false,
      );
    }
    instance.unmount();
  });

  it('caps long command names and wraps the full description below them', async () => {
    terminalSizeStore.__testReset({ cols: 50, rows: 24, isSmall: true });
    const longCommand: RuntimeCommandDef = {
      kind: 'noarg',
      name: '/very-long-command-name-for-row-layout',
      label: 'VeryLongCommandLabelForPaletteRowLayout',
      description: 'A long command description that must be truncated before TAIL_SENTINEL_PALETTE',
      category: 'navigate',
      validScreens: ['home'],
      handler: () => {},
    };

    const instance = render(
      <CommandPaletteOverlay commands={[longCommand]} onRuntimeCommand={() => {}} />,
    );
    await tick(1);
    await tick(1);

    const frame = instance.lastFrame() ?? '';
    expect(frame.split('\n').length).toBeLessThanOrEqual(24);
    const resultLines = paletteResultRows(frame).filter((line) => line.includes('/very-long-'));
    expect(resultLines).toHaveLength(1);
    expect(resultLines[0]).toContain('…');
    expect(frame.replace(/[\s|]/g, '')).toContain('TAIL_SENTINEL_PALETTE');

    instance.unmount();
  });

  it('shows visible palette actions within the terminal-derived result budget', async () => {
    terminalSizeStore.__testReset({ cols: 140, rows: 36, isSmall: false });
    // The home screen offers few enough commands to fit any window; a workflow offers more.
    enterWorkflowScreen();
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    const rows = paletteResultRows(instance.lastFrame() ?? '');
    expect(rows.length).toBeGreaterThan(8);

    const helpRow = rowContaining(rows, '/help');
    const settingsRow = rowContaining(rows, '/settings');
    expect(helpRow).toContain('Show help');
    expect(settingsRow).toContain('Crew, fallback, validation, workflow');

    instance.unmount();
  });

  it('renders the shared ↓ N more indicator instead of the n/total counter', async () => {
    terminalSizeStore.__testReset({ cols: 100, rows: 12, isSmall: false });
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    const frame = instance.lastFrame() ?? '';
    expect(frame).toContain(glyph('prompt'));
    expect(frame).toContain('↑↓ select');
    expect(frame).toContain('esc close');
    expect(frame).toMatch(/↓ \d+ more/);
    expect(frame).not.toMatch(/\d+\/\d+\s*↓/);

    instance.unmount();
  });

  it('fills the last row above the key legend when results scroll', async () => {
    enterWorkflowScreen();
    terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: false });
    const ui = renderCommandPalette();
    try {
      await flushEffects();
      const lines = (ui.lastFrame() ?? '').split('\n');
      const legend = lines.findIndex((line) => line.includes('esc close'));
      expect(lines[legend - 1]).toMatch(/↓ \d+ more/u);
    } finally {
      ui.unmount();
    }
  });

  it('sizes the result window from terminal rows instead of a fixed window', async () => {
    enterWorkflowScreen();
    terminalSizeStore.__testReset({ cols: 100, rows: 12, isSmall: false });
    const short = renderCommandPalette();
    await tick(1);
    await tick(1);
    const shortRows = paletteResultRows(short.lastFrame() ?? '');
    short.unmount();

    terminalSizeStore.__testReset({ cols: 100, rows: 30, isSmall: false });
    const tall = renderCommandPalette();
    await tick(1);
    await tick(1);
    const tallRows = paletteResultRows(tall.lastFrame() ?? '');
    tall.unmount();

    expect(shortRows.length).toBeGreaterThan(0);
    expect(shortRows.length).toBeLessThan(tallRows.length);
    expect(tallRows.length).toBeGreaterThan(8);
  });

  it.each([false, true])(
    'shows the Settings shortcut only with active keyboard protocol (%s)',
    async (keyboardActive) => {
      terminalSizeStore.__testReset({ cols: 58, rows: 24, isSmall: false });
      const instance = renderFeature(
        <CommandPaletteOverlay commands={createTestCommands()} onRuntimeCommand={() => {}} />,
        { cols: 58, rows: 24 },
      );
      terminalOutputStore.mount(instance.stdout);
      terminalOutputStore.setKeyboardActive(instance.stdout, keyboardActive);
      onTestFinished(() => {
        instance.unmount();
        terminalOutputStore.unmount(instance.stdout);
      });
      await flushEffects();
      instance.stdin.write('settings');
      await vi.waitFor(() => expect(instance.lastFrame()).toContain('/settings'));

      const frame = instance.lastFrame();
      const settingsRow = rowContaining(paletteResultRows(frame), '/settings');
      expect(settingsRow?.includes('ctrl+,')).toBe(keyboardActive);
      expect(frame).not.toContain('[ctrl+,]');
      expect(frame.split('\n').filter((line) => line.includes('ctrl+,'))).toHaveLength(
        keyboardActive ? 1 : 0,
      );
    },
  );

  it('opening a run from the palette clears every overlay and shows it at rest', async () => {
    const uniqueFeature = 'uniquefeaturexyz987';
    const session = makeSession({
      id: 'sess-regression',
      feature: uniqueFeature,
      status: 'open',
      summary: null,
    });
    saveSummary({ projectDir: projectDir, sessionId: session.id }, session);
    sessionsStore.load(projectDir);

    overlayStore.reset();
    overlayStore.open('settings');
    overlayStore.open('command-palette');

    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    await write(instance, uniqueFeature);
    await tick(1);
    await tick(1);

    const frame = instance.lastFrame() ?? '';
    expect(paletteResultRows(frame).some((row) => row.includes(uniqueFeature))).toBe(true);
    expect(frame).toContain('Sessions');

    await write(instance, ENTER);
    await tick(1);
    await tick(1);

    // The run takes the screen, so nothing is left layered over it — not the palette that
    // opened it and not the overlay the palette was opened from.
    expect(overlayStore.get().active).toBe('none');
    const route = routerStore.get();
    expect(route.screen).toBe('workflow');
    if (route.screen !== 'workflow') throw new Error('expected the workflow route');
    expect(route.execution.kind).toBe('at-rest');

    instance.unmount();
  });

  it('does not execute a hidden result, update MRU, or close on Enter when no row is visible', async () => {
    const hiddenCommand: RuntimeCommandDef = {
      kind: 'noarg',
      name: '/hidden',
      label: 'Hidden Palette Command',
      description: 'must not run when clipped',
      category: 'navigate',
      validScreens: ['home'],
      handler: () => {
        overlayStore.open('help');
      },
    };

    terminalSizeStore.__testReset({ cols: 80, rows: 1, isSmall: false });
    const instance = render(
      <CommandPaletteOverlay commands={[hiddenCommand]} onRuntimeCommand={() => {}} />,
    );
    await tick(1);
    await tick(1);

    const frame = stripAnsiStyles(instance.lastFrame() ?? '');
    expect(frame).not.toContain('/hidden');
    expect(frame).not.toContain('select');

    await write(instance, ENTER);
    await tick(1);
    await tick(1);

    expect(overlayStore.get().active).toBe('command-palette');
    expect(commandPaletteMruStore.get().ids).toHaveLength(0);

    instance.unmount();
  });

  it('groups rows under category headers when the list budget allows', async () => {
    for (const size of [
      { cols: 120, rows: 40 },
      { cols: 80, rows: 24 },
    ]) {
      terminalSizeStore.__testReset({ ...size, isSmall: false });
      const instance = renderCommandPalette();
      await tick(1);
      await tick(1);

      const headers = sectionHeaders(instance.lastFrame() ?? '');
      expect(headers, `${size.cols}x${size.rows}`).toContain('Navigate');
      expect(headers.length, `${size.cols}x${size.rows}`).toBeGreaterThan(1);
      instance.unmount();
    }
  });

  it('draws each section header exactly once when a query reorders the list by relevance', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);
    expect(sectionHeaders(instance.lastFrame() ?? '')).toContain('Navigate');

    await write(instance, 'e');
    await tick(1);
    await tick(1);

    const frame = instance.lastFrame() ?? '';
    const headers = sectionHeaders(frame);
    expect(headers.length).toBeGreaterThan(0);
    expect(new Set(headers).size).toBe(headers.length);
    expect(commandRows(frame).length).toBeGreaterThan(0);
    instance.unmount();
  });

  it('drops the category headers at the 60x18 floor and keeps the rows', async () => {
    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    const frame = instance.lastFrame() ?? '';
    expect(sectionHeaders(frame)).toEqual([]);
    expect(commandRows(frame).length).toBeGreaterThanOrEqual(8);
    instance.unmount();
  });

  it('Enter on an argument command fills the composer instead of running it bare', async () => {
    enterWorkflowScreen();
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    await write(instance, '/copy');
    await tick(1);
    await tick(1);
    expect(commandRows(instance.lastFrame() ?? '')[0]).toContain('/copy');

    await write(instance, ENTER);
    await tick(1);
    await tick(1);

    expect(composerDraftStore.get().request?.value).toBe('/copy ');
    expect(overlayStore.get().active).toBe('none');
    expect(feedbackStore.get().severity).toBe('info');
    instance.unmount();
  });

  it('does not offer workflow-only commands on the home screen', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    const rows = commandRows(instance.lastFrame() ?? '');
    expect(rows.some((row) => row.includes('/help'))).toBe(true);
    expect(rows.some((row) => row.includes('/diff'))).toBe(false);
    expect(rows.some((row) => row.includes('/sidebar'))).toBe(false);
    instance.unmount();
  });

  it('reports no error whichever visible row is run', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const probe = renderCommandPalette();
    await tick(1);
    await tick(1);
    const rowCount = commandRows(probe.lastFrame() ?? '').length;
    probe.unmount();
    expect(rowCount).toBeGreaterThan(0);

    for (let row = 0; row < rowCount; row++) {
      overlayStore.reset();
      overlayStore.open('command-palette');
      feedbackStore.reset();
      commandPaletteMruStore.__testReset();
      const instance = renderCommandPalette();
      await tick(1);
      await tick(1);

      const label = commandRows(instance.lastFrame() ?? '')[row] ?? '';
      for (let step = 0; step < row; step++) await write(instance, DOWN);
      await tick(1);
      await write(instance, ENTER);
      await tick(1);
      await tick(1);

      expect(feedbackStore.get().severity, label).toBe('info');
      instance.unmount();
    }
  });

  it('offers no /diff on the run screen after a brief whose done row holds a diff', async () => {
    onTestFinished(resetAllStores);
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    enterWorkflowScreen();
    addEvent(makeImplementerGenerate({ diff: '+ export const total = 1;' }));
    const instance = render(<RunScreenPalette />);
    onTestFinished(instance.unmount);
    await vi.waitFor(() => {
      expect(promptLine(instance.lastFrame() ?? '')).not.toBe('');
    });
    await write(instance, 'diff');
    await vi.waitFor(() => {
      expect(promptLine(instance.lastFrame() ?? '')).toContain('diff');
    });

    const rows = commandRows(instance.lastFrame() ?? '');
    expect(rows.filter((row) => row.includes('/diff'))).toEqual([]);
  });

  it('gives a long session title the full row instead of the command-name column', async () => {
    const feature = 'refactor the authentication middleware and session store';
    const session = makeSession({
      id: 'sess-long-title',
      feature,
      status: 'open',
      summary: null,
    });
    saveSummary({ projectDir, sessionId: session.id }, session);
    sessionsStore.load(projectDir);

    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    await write(instance, 'session');
    await tick(1);
    await tick(1);

    const frame = instance.lastFrame() ?? '';
    const sessionRow = rowContaining(paletteResultRows(frame), feature);
    expect(stripAnsiStyles(sessionRow)).toContain(feature);
    expect(sessionRow).toContain('stopped');
    expect(sessionRow).not.toContain('…');
    instance.unmount();
  });

  it('keeps command rows in one aligned column while a session row widens', async () => {
    const feature = 'refactor the authentication middleware and session store';
    const session = makeSession({
      id: 'sess-widening',
      feature,
      status: 'open',
      summary: null,
    });
    saveSummary({ projectDir, sessionId: session.id }, session);
    sessionsStore.load(projectDir);

    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    enterWorkflowScreen();
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    await write(instance, 'session');
    await tick(1);
    await tick(1);

    const rows = paletteResultRows(instance.lastFrame() ?? '');
    const sessionsColumn = descriptionStart(rowContaining(rows, '/sessions'), '/sessions');
    const stopColumn = descriptionStart(rowContaining(rows, '/stop'), '/stop');
    const sessionRowColumn = descriptionStart(rowContaining(rows, feature), feature);

    expect(sessionsColumn).toBe(stopColumn);
    expect(sessionRowColumn).toBeGreaterThan(sessionsColumn);
    instance.unmount();
  });

  it('measures skill names inside Skills and measures the remaining commands after filtering', async () => {
    skillsStore.setAvailable([
      {
        id: 'terminal-layout',
        name: 'Terminal layout',
        description: 'Check spacing and terminal-width behavior',
        path: 'fixtures/skills/terminal-layout/SKILL.md',
        scope: 'project',
        projectDir,
      },
      {
        id: 'release-checks',
        name: 'Release checks',
        description: 'Run deterministic quality gates',
        path: 'fixtures/skills/release-checks/SKILL.md',
        scope: 'global',
      },
    ]);

    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const instance = renderCommandPalette();
    onTestFinished(instance.unmount);
    await flushEffects();

    const rows = paletteResultRows(instance.lastFrame() ?? '');
    const longSkill = 'Skill · Terminal layout';
    const shortSkill = 'Skill · Release checks';
    const longSkillRow = stripAnsiStyles(rowContaining(rows, longSkill));
    const skillColumn = longSkillRow.indexOf(longSkill) + longSkill.length + 2;
    expect.soft(descriptionStart(longSkillRow, longSkill)).toBe(skillColumn);
    expect.soft(descriptionStart(rowContaining(rows, shortSkill), shortSkill)).toBe(skillColumn);
    expect.soft(descriptionStart(rowContaining(rows, '/help'), '/help')).toBeLessThan(skillColumn);

    await write(instance, 'sessions');
    await vi.waitFor(() => expect(promptLine(instance.lastFrame() ?? '')).toContain('sessions'));
    const command = stripAnsiStyles(
      rowContaining(commandRows(instance.lastFrame() ?? ''), '/sessions'),
    );
    expect(command).toContain('/sessions  Browse past sessions');
  });

  function valueEnd(row: string, value: string): number {
    const plain = stripAnsiStyles(row);
    expect(plain).toContain(value);
    return plain.lastIndexOf(value) + value.length;
  }

  it.each([
    [60, 18],
    [80, 24],
    [120, 40],
  ])(
    'ends the attached status of a skill, selected or not, in the column of the shortcut keys at %ix%i',
    async (cols, rows) => {
      skillsStore.setAvailable(
        ['Grid layout', 'Row layout'].map((name) => ({
          id: name.toLowerCase().replace(' ', '-'),
          name,
          description: 'Help with spacing and terminal width',
          path: `fixtures/skills/${name}/SKILL.md`,
          scope: 'project' as const,
          projectDir,
        })),
      );
      skillsStore.setSelected(new Set(['grid-layout', 'row-layout']));
      terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 80 });
      const instance = renderCommandPalette();
      onTestFinished(instance.unmount);
      await flushEffects();

      await write(instance, 'help');
      await vi.waitFor(() => expect(promptLine(instance.lastFrame() ?? '')).toContain('help'));
      const listed = paletteResultRows(instance.lastFrame() ?? '');
      const keys = valueEnd(rowContaining(listed, `${glyph('liveBar')} /help`), 'ctrl+/');
      expect([
        valueEnd(rowContaining(listed, 'Skill · Grid layout'), 'attached'),
        valueEnd(rowContaining(listed, 'Skill · Row layout'), 'attached'),
      ]).toEqual([keys, keys]);

      await write(instance, DOWN);
      const selected = `${glyph('liveBar')} Skill · Grid layout`;
      await vi.waitFor(() =>
        expect(paletteResultRows(instance.lastFrame() ?? '').join('\n')).toContain(selected),
      );
      const moved = paletteResultRows(instance.lastFrame() ?? '');
      expect([
        valueEnd(rowContaining(moved, '/help'), 'ctrl+/'),
        valueEnd(rowContaining(moved, selected), 'attached'),
        valueEnd(rowContaining(moved, 'Skill · Row layout'), 'attached'),
      ]).toEqual([keys, keys, keys]);
    },
  );

  it('puts a typed skill under its own Skills header', async () => {
    skillsStore.setAvailable([
      {
        id: 'terminal-layout',
        name: 'Terminal layout',
        description: 'Check spacing and terminal-width behavior',
        path: 'fixtures/skills/terminal-layout/SKILL.md',
        scope: 'project',
        projectDir,
      },
      {
        id: 'release-checks',
        name: 'Release checks',
        description: 'Run deterministic quality gates',
        path: 'fixtures/skills/release-checks/SKILL.md',
        scope: 'global',
      },
    ]);

    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const instance = renderCommandPalette();
    await tick(1);
    await tick(1);

    await write(instance, 'layout');
    await tick(1);
    await tick(1);

    const frame = instance.lastFrame() ?? '';
    expect(sectionHeaders(frame)).toEqual(['Skills']);
    instance.unmount();
  });

  it('keeps the full palette height and the bottom legend when only one result matches', async () => {
    const feature = 'zzzuniquesessionfeature';
    const session = makeSession({
      id: 'sess-height',
      feature,
      status: 'open',
      summary: null,
    });
    saveSummary({ projectDir, sessionId: session.id }, session);
    sessionsStore.load(projectDir);

    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const instance = renderCommandPalette();
    onTestFinished(instance.unmount);
    await flushEffects();

    expect.soft(panelHeight(instance.lastFrame() ?? '')).toBe(40);
    expect(paletteResultRows(instance.lastFrame() ?? '').length).toBeGreaterThan(1);

    await write(instance, feature);
    await vi.waitFor(() => expect(promptLine(instance.lastFrame() ?? '')).toContain(feature));

    const frame = instance.lastFrame() ?? '';
    expect(paletteResultRows(frame)).toHaveLength(1);
    expect.soft(panelHeight(frame)).toBe(40);
    const lines = stripAnsiStyles(frame).split('\n');
    const hint = lines.findIndex((line) => line.includes('esc close'));
    expect(hint).toBe(37);
  });
});

describe('CommandPaletteOverlay click read together with the Esc that closes it', () => {
  const VIEW = { cols: 120, rows: 40 };

  it.for([
    ['one read', true],
    ['separate reads', false],
  ] as const)(
    'runs no row of the palette that Esc closed before the click (%s)',
    async ([, oneRead]) => {
      overlayStore.reset();
      const ui = renderThroughFilteredStdin(
        <HomeUnderPalette commands={createTestCommands()} />,
        VIEW,
      );
      const disposeMouse = wireAppMouse(ui.filtered);
      try {
        await ui.settled();
        overlayStore.open('command-palette');
        await ui.settled();
        const click = stepBytes(VIEW, { click: 'palette:command:/help' });

        if (oneRead) {
          ui.pressBytes(ESC + click);
        } else {
          ui.pressBytes(ESC);
          await tick(80);
          await ui.settled();
          ui.pressBytes(click);
        }
        await ui.settled();

        expect(overlayStore.get().active).toBe('none');
        expect(commandPaletteMruStore.get().ids).toEqual([]);
      } finally {
        disposeMouse();
        ui.unmount();
      }
    },
  );
});

describe('CommandPaletteOverlay over a typed draft', () => {
  const DRAFT = 'keep this draft';
  const CTRL_A = '\u0001';
  const FORWARD_DELETE = '\u001b[3~';
  let mounted: FilteredStdinHarness | undefined;

  afterEach(() => {
    mounted?.unmount();
    mounted = undefined;
  });

  async function press(ui: FilteredStdinHarness, bytes: string): Promise<void> {
    ui.pressBytes(bytes);
    await ui.settled();
  }

  async function prefillCrewOverDraft(): Promise<FilteredStdinHarness> {
    overlayStore.reset();
    const ui = renderThroughFilteredStdin(<HomeUnderPalette commands={createTestCommands()} />, {
      cols: 120,
      rows: 40,
    });
    mounted = ui;
    await flushEffects();
    await press(ui, DRAFT);
    expect(composerLiveStore.get().text).toBe(DRAFT);

    overlayStore.open('command-palette');
    await flushEffects();
    await press(ui, '/crew');
    await press(ui, ENTER);
    expect(overlayStore.get().active).toBe('none');
    expect(composerLiveStore.get().text).toBe('/crew ');
    return ui;
  }

  it.for([
    ['one read', [`${ENTER}\u001b[D`, 'x']],
    ['two writes', [ENTER, '\u001b[D', 'x']],
  ] as const)(
    'moves the caret in the command that Enter fills in from the palette (%s)',
    async ([, reads]) => {
      overlayStore.reset();
      const ui = renderThroughFilteredStdin(<HomeUnderPalette commands={createTestCommands()} />, {
        cols: 120,
        rows: 40,
      });
      mounted = ui;
      await flushEffects();
      overlayStore.open('command-palette');
      await flushEffects();
      ui.pressBytes('/crew');
      await ui.settled();
      for (const read of reads) {
        ui.pressBytes(read);
        await ui.settled();
      }
      expect(overlayStore.get().active).toBe('none');
      expect(composerLiveStore.get().text).toBe('/crewx ');
    },
  );

  it('brings the draft back once the filled-in command is sent', async () => {
    const ui = await prefillCrewOverDraft();

    await press(ui, ENTER);

    expect(overlayStore.get().active).toBe('planner-picker');
    expect(composerLiveStore.get().text).toBe(DRAFT);
  });

  it('brings the draft back once the filled-in command is cleared', async () => {
    const ui = await prefillCrewOverDraft();

    for (let i = 0; i < '/crew '.length; i++) await press(ui, BACKSPACE);
    await flushEffects();

    expect(composerLiveStore.get().text).toBe(DRAFT);
    expect(stripAnsiStyles(ui.lastFrame() ?? '')).toContain(DRAFT);
  });

  it('brings the draft back once Esc closes the argument menu', async () => {
    const ui = await prefillCrewOverDraft();

    await press(ui, ESC);
    await tick(80);
    await flushEffects();

    expect(composerLiveStore.get().text).toBe(DRAFT);
  });

  it('keeps the whole draft when Backspace repeats past the cleared command', async () => {
    const ui = await prefillCrewOverDraft();

    for (let i = 0; i < '/crew '.length + 3; i++) await press(ui, BACKSPACE);

    expect(composerLiveStore.get().text).toBe(DRAFT);
  });

  it('keeps the whole draft when forward delete repeats past the cleared command', async () => {
    const ui = await prefillCrewOverDraft();

    await press(ui, CTRL_A);
    for (let i = 0; i < '/crew '.length + 3; i++) await press(ui, FORWARD_DELETE);

    expect(composerLiveStore.get().text).toBe(DRAFT);
  });

  it('keeps the whole draft when the caret move and the clearing deletes arrive in one read', async () => {
    const ui = await prefillCrewOverDraft();

    await press(ui, CTRL_A + FORWARD_DELETE.repeat('/crew '.length));
    for (let i = 0; i < 3; i++) await press(ui, FORWARD_DELETE);

    expect(composerLiveStore.get().text).toBe(DRAFT);
  });

  async function pickCrewAgain(ui: FilteredStdinHarness): Promise<void> {
    overlayStore.open('command-palette');
    await flushEffects();
    await press(ui, '/crew');
    await press(ui, ENTER);
    expect(composerLiveStore.get().text).toBe('/crew ');
  }

  it('keeps the text typed after a command when a second command is picked over it', async () => {
    const ui = await prefillCrewOverDraft();
    await press(ui, 'plan now');
    await pickCrewAgain(ui);

    for (let i = 0; i < '/crew '.length; i++) await press(ui, BACKSPACE);

    expect(composerLiveStore.get().text).toBe(`${DRAFT}\n/crew plan now`);
  });

  it('brings back only the draft when a second command is picked over an untouched one', async () => {
    const ui = await prefillCrewOverDraft();
    await pickCrewAgain(ui);

    for (let i = 0; i < '/crew '.length; i++) await press(ui, BACKSPACE);

    expect(composerLiveStore.get().text).toBe(DRAFT);
  });

  it('brings back only the draft when a second command is picked over one edited back to its prefill', async () => {
    const ui = await prefillCrewOverDraft();
    await press(ui, 'x');
    await press(ui, BACKSPACE);
    expect(composerLiveStore.get().text).toBe('/crew ');
    await pickCrewAgain(ui);

    for (let i = 0; i < '/crew '.length; i++) await press(ui, BACKSPACE);

    expect(composerLiveStore.get().text).toBe(DRAFT);
  });
});
