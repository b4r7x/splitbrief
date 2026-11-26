import { PassThrough } from 'node:stream';
import { render } from 'ink';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { renderDockedComposer } from '#testing/helpers/composer.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePreparedExecution } from '#testing/helpers/factories/prepared-execution.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { flushEffects, renderFeature, tick } from '#testing/helpers/ink.js';
import { makeImplementerGenerate } from '#testing/helpers/events/implementer.js';
import { acrossNoticeEdges } from '#testing/helpers/notice-text.js';
import { makeCtx } from '#testing/helpers/runtime-commands.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { addEvent } from '../../stores/workflow/actions/event.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';
import { terminalOutputStore } from '../../stores/ui/terminal-output.js';
import { controlsStore } from '../../stores/ui/controls.js';
import { configStore } from '../../stores/project/config.js';
import { lifecycleStore } from '../../stores/workflow/lifecycle/state.js';
import { runViewStore } from '../../stores/workflow/run-view.js';
import { stopStore } from '../../stores/workflow/stop.js';
import type { RuntimeCommandDef } from '../../core/runtime/commands/types.js';
import { navigateCommands } from '../../core/runtime/commands/defs/navigate.js';
import { viewCommands } from '../../core/runtime/commands/defs/view.js';
import type { Screen } from '../../core/navigation/types.js';
import { createEditorOutput } from '../../cli/render/editor-output.js';
import { terminalSequences } from '../../lib/terminal/control.js';
import { routerStore } from '../../stores/navigation/router.js';
import { WorkflowScreen } from '../screens/workflow.js';
import { HelpOverlay } from './help.js';

const PAGE_DOWN = '\u001b[6~';
const DOWN = '\u001b[B';
const HOME = '\u001b[H';
const END = '\u001b[F';
const KEYBOARD_QUERY = '\u001b[?u';
const KEYBOARD_PUSH = '\u001b[>1u';
const settingsActions = [
  ['/settings', 'no response'],
  ['/settings', 'a query only'],
  ['ctrl+,', 'successful auto negotiation'],
  ['ctrl+,', 'a forced push'],
  ['/settings', 'a pop'],
  ['/settings', 'a fresh mount'],
  ['ctrl+,', 'editor handover'],
] as const;

function mountSettingsHelp(screen: Screen, event: (typeof settingsActions)[number][1]) {
  const stdout = Object.assign(new PassThrough(), { columns: 120, rows: 40 });
  const stdin = Object.assign(new PassThrough(), {
    isTTY: true,
    setRawMode: () => {},
    ref: () => {},
    unref: () => {},
  });
  let frame = '';
  stdout.on('data', (chunk: Buffer) => {
    const text = chunk.toString();
    if (text.includes('\n')) frame = text;
  });
  const source = stdout as unknown as NodeJS.WriteStream;
  if (event === 'a fresh mount') createEditorOutput(source).stdout.write(KEYBOARD_PUSH);
  const output = createEditorOutput(source);
  if (event === 'a query only' || event === 'successful auto negotiation') {
    output.stdout.write(KEYBOARD_QUERY);
  }
  if (event === 'a forced push' || event === 'a pop') output.stdout.write(KEYBOARD_PUSH);

  const commands = navigateCommands(makeCtx({})).filter(({ name }) => name === '/settings');
  const ui = render(<HelpOverlay currentScreen={screen} commands={commands} />, {
    stdout: output.stdout,
    stdin: stdin as unknown as NodeJS.ReadStream,
    debug: true,
    patchConsole: false,
  });
  onTestFinished(() => {
    ui.unmount();
    output.close();
    stdout.destroy();
    stdin.destroy();
  });
  return {
    output,
    lastFrame: () => frame,
    replaceOutput: (description: string) => {
      const replacement = createEditorOutput(source);
      output.stdout.write(KEYBOARD_PUSH);
      ui.rerender(
        <HelpOverlay
          currentScreen={screen}
          commands={commands.map((entry) => ({ ...entry, description }))}
        />,
      );
      onTestFinished(() => replacement.close());
    },
  };
}

function expectSettingsHelp(frame: string, active: boolean, description: string) {
  const rows = frame.split('\n');
  const commandRow = rows.find((row) => row.includes('/settings'));
  const shortcutRows = rows.filter((row) => row.includes('ctrl+,') && row !== commandRow);
  expect(commandRow).toContain(description);
  expect({ badge: commandRow?.includes('ctrl+,'), shortcuts: shortcutRows }).toEqual({
    badge: active,
    shortcuts: active ? [expect.stringMatching(/ctrl\+,\s+Settings/)] : [],
  });
}

function command(name: string, validScreens: Screen[]): RuntimeCommandDef {
  return {
    kind: 'noarg',
    name,
    description: `${name.slice(1)} command`,
    category: 'navigate',
    validScreens,
    handler: () => {},
  };
}

// The panel is the only thing the overlay draws, so its framed silhouette is the span between the
// first and last non-blank line of the frame.
function panelHeight(frame: string): number {
  const lines = frame.split('\n');
  const first = lines.findIndex((line) => line.trim() !== '');
  const last = lines.findLastIndex((line) => line.trim() !== '');
  return first < 0 ? 0 : last - first + 1;
}

describe('HelpOverlay', () => {
  beforeEach(() => {
    resetAllStores();
    terminalSizeStore.__testReset({ cols: 80, rows: 24, isSmall: false });
  });

  afterEach(() => {
    resetAllStores();
  });

  describe.each(['home', 'setup', 'workflow', 'workflow at rest'] as const)('%s', (route) => {
    it.each(settingsActions)('Help presents Settings as %s after %s', async (action, event) => {
      const screen = route === 'workflow at rest' ? 'workflow' : route;
      terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
      if (screen === 'workflow') {
        const run = makeRunRecord({
          status:
            route === 'workflow at rest'
              ? {
                  kind: 'open',
                  stop: { kind: 'stopped', on: { kind: 'failed' } },
                  resumeAt: { kind: 'planner', call: 'plan' },
                }
              : { kind: 'running' },
        });
        routerStore.init({
          screen,
          run,
          execution:
            route === 'workflow at rest'
              ? { kind: 'at-rest' }
              : {
                  kind: 'local',
                  prepared: makePreparedExecution({
                    ...run.ref,
                    feature: run.feature,
                    config: makeConfig(),
                  }),
                },
        });
        if (route === 'workflow') runViewStore.__testReset({ phase: 'implementing' });
      } else {
        routerStore.init({ screen });
      }

      const { output, lastFrame, replaceOutput } = mountSettingsHelp(screen, event);
      const description = 'Crew, fallback, validation, workflow';
      await vi.waitFor(() =>
        expectSettingsHelp(
          lastFrame(),
          event === 'a forced push' || event === 'a pop',
          description,
        ),
      );
      if (event === 'successful auto negotiation') output.stdout.write(KEYBOARD_PUSH);
      if (event === 'a pop') output.stdout.write(terminalSequences.popKittyKeyboard);
      if (event === 'editor handover') {
        output.suspend();
        output.stdout.write(KEYBOARD_PUSH);
        expect(output.keyboardPush()).toBe(KEYBOARD_PUSH);
        output.resume();
      }

      await vi.waitFor(() => expectSettingsHelp(lastFrame(), action === 'ctrl+,', description));

      const replacementDescription = 'Another mount owns the terminal';
      replaceOutput(replacementDescription);
      await vi.waitFor(() => expect(lastFrame()).toContain(replacementDescription));
      expectSettingsHelp(lastFrame(), false, replacementDescription);
    });
  });

  it('shows only commands valid for the current screen', async () => {
    const ui = renderFeature(
      <HelpOverlay
        currentScreen="home"
        commands={[
          command('/skills', ['home']),
          command('/stop', ['workflow']),
          command('/home', ['workflow']),
        ]}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('/skills');
    expect(frame).not.toContain('/stop');
    expect(frame).not.toContain('/home');

    ui.unmount();
  });

  it('hides a command whose guard blocks it and shows it once the guard passes', async () => {
    const guarded: RuntimeCommandDef = {
      ...command('/guarded', ['home']),
      guard: (ctx) => (ctx.phase === 'implementing' ? undefined : 'only while implementing'),
    };

    const blocked = renderFeature(<HelpOverlay currentScreen="home" commands={[guarded]} />);
    await tick(20);
    expect(blocked.lastFrame() ?? '').not.toContain('/guarded');
    blocked.unmount();

    runViewStore.__testReset({ phase: 'implementing' });
    lifecycleStore.__testReset({ status: 'running' });
    const allowed = renderFeature(<HelpOverlay currentScreen="home" commands={[guarded]} />);
    await tick(20);
    expect(allowed.lastFrame() ?? '').toContain('/guarded');
    allowed.unmount();
  });

  async function runScreenHelp(commands: RuntimeCommandDef[] = []) {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const ui = renderFeature(<HelpOverlay currentScreen="workflow" commands={commands} />);
    onTestFinished(ui.unmount);
    await vi.waitFor(() => {
      expect(ui.lastFrame() ?? '').toContain('Keyboard shortcuts');
    });
    return ui;
  }

  const ctrlDLines = (frame: string | undefined) =>
    (frame ?? '').split('\n').filter((line) => line.includes('ctrl+d'));

  function mountTranscript() {
    configStore.__testReset({ config: makeConfig() });
    const ui = renderFeature(<WorkflowScreen commands={[]} onRuntimeCommand={() => {}} />);
    onTestFinished(ui.unmount);
  }

  it('shows no ctrl+d key on the run screen after a brief whose done row holds no diff', async () => {
    mountTranscript();
    addEvent(makeImplementerGenerate());
    const ui = await runScreenHelp();

    expect(ctrlDLines(ui.lastFrame())).toEqual([]);
  });

  it('shows ctrl+d as Show or hide details once a done row with a diff arrives under the open help', async () => {
    mountTranscript();
    addEvent(makeImplementerGenerate());
    const ui = await runScreenHelp();
    expect(ctrlDLines(ui.lastFrame())).toEqual([]);

    addEvent(makeImplementerGenerate({ diff: '+ export const total = 1;' }));

    await vi.waitFor(() => {
      expect(ctrlDLines(ui.lastFrame())).toEqual([
        expect.stringMatching(/ctrl\+d\s+Show or hide details/),
      ]);
    });
  });

  it('renders the same number of rows whether the document fits or overflows', async () => {
    const short = renderFeature(<HelpOverlay currentScreen="home" commands={[]} />);
    await tick(20);
    const shortHeight = panelHeight(short.lastFrame() ?? '');
    short.unmount();

    const overflow = renderFeature(
      <HelpOverlay
        currentScreen="home"
        commands={Array.from({ length: 40 }, (_, i) => command(`/cmd-${i}`, ['home']))}
      />,
    );
    await tick(20);
    const overflowHeight = panelHeight(overflow.lastFrame() ?? '');
    overflow.unmount();

    expect(shortHeight).toBeGreaterThan(0);
    expect(shortHeight).toBe(overflowHeight);
  });

  it('shows category headers when there is room and drops them at the floor', async () => {
    const crew: RuntimeCommandDef = { ...command('/crew', ['home']), category: 'crew' };
    const commands = [command('/skills', ['home']), crew];

    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const roomy = renderFeature(<HelpOverlay currentScreen="home" commands={commands} />);
    await tick(20);
    const roomyFrame = roomy.lastFrame() ?? '';
    expect(roomyFrame).toContain('Navigate');
    expect(roomyFrame).toContain('Crew');
    expect(roomyFrame).toContain('Keyboard shortcuts');
    roomy.unmount();

    terminalSizeStore.__testReset({ cols: 60, rows: 18, isSmall: true });
    const floorCommands = Array.from({ length: 12 }, (_, i) => command(`/cmd-${i}`, ['home']));
    const floor = renderFeature(<HelpOverlay currentScreen="home" commands={floorCommands} />);
    await tick(20);

    const floorFrame = floor.lastFrame() ?? '';
    expect(floorFrame).not.toContain('Navigate');
    expect(floorFrame).not.toContain('Keyboard shortcuts');
    expect((floorFrame.match(/\/cmd-/g) ?? []).length).toBeGreaterThanOrEqual(7);
    floor.unmount();
  });

  it('fills the last row above the key legend when help scrolls', async () => {
    const commands = Array.from({ length: 40 }, (_, i) => command(`/cmd-${i}`, ['home']));
    const ui = renderFeature(<HelpOverlay currentScreen="home" commands={commands} />);
    onTestFinished(ui.unmount);
    await flushEffects();
    const lines = ui.lastFrame().split('\n');
    const legend = lines.findIndex((line) => line.includes('esc close'));
    expect(lines[legend - 1]).toMatch(/↓ \d+ more/u);
  });

  it.each([
    [60, 18],
    [80, 24],
  ])('keeps only whole scroll key groups at %i×%i', async (cols, rows) => {
    terminalSizeStore.__testReset({ cols, rows, isSmall: cols === 60 });
    const ui = renderFeature(<HelpOverlay currentScreen="workflow" commands={[]} />, {
      cols,
      rows,
    });
    onTestFinished(ui.unmount);
    await flushEffects();
    ui.stdin.write(END);
    await flushEffects();
    const label = ui.lastFrame().match(/shift\+[^\n]*?(?=\s+Scroll the transcript\.)/u)?.[0];
    expect(label).toBe('shift+↑↓, pgup/pgdn');
  });

  async function readShortcutRows(screen: Screen, keyboardActive = false) {
    const commands = Array.from({ length: 24 }, (_, i) => command(`/cmd-${i}`, [screen]));
    const ui = renderFeature(<HelpOverlay currentScreen={screen} commands={commands} />);
    terminalOutputStore.mount(ui.stdout);
    terminalOutputStore.setKeyboardActive(ui.stdout, keyboardActive);
    onTestFinished(() => {
      ui.unmount();
      terminalOutputStore.unmount(ui.stdout);
    });
    await vi.waitFor(() => expect(ui.lastFrame()).toContain('/cmd-0'));
    ui.stdin.write(END);
    await vi.waitFor(() => expect(ui.lastFrame()).not.toContain('/cmd-0'));
    const frame = acrossNoticeEdges(ui.lastFrame().replace(/[█#]/gu, ''));
    ui.unmount();
    return frame;
  }

  const expectNewlineHelp = (frame: string) =>
    expect(frame).toContain(
      'ctrl+j, alt+enter Insert a newline while editing a draft or an existing /command. Use \\ then enter, or shift+enter if supported.',
    );
  const expectImageHelp = (frame: string) =>
    expect(frame).toContain(
      'ctrl+v Paste an image on macOS in a writable draft if the PLAN seat supports images.',
    );
  const expectReferenceHelp = (frame: string) =>
    expect(frame).toContain(
      '@ Type @ at the start of a word in a writable draft to find project files.',
    );

  it.each([
    { field: 'Home', screen: 'home', mode: 'normal', references: true },
    { field: 'workflow composer', screen: 'workflow', mode: 'normal', references: true },
    { field: 'planner question', screen: 'workflow', mode: 'question', references: false },
    { field: 'review reply', screen: 'workflow', mode: 'review', references: false },
  ] as const)('explains draft shortcuts for $field in Help at 80×24', async (row) => {
    controlsStore.setInputMode(row.mode);
    const frame = await readShortcutRows(row.screen);
    expectNewlineHelp(frame);
    expectImageHelp(frame);
    if (row.references) expectReferenceHelp(frame);
    else expect(frame).not.toContain('Type @');
  });

  it.each(['newline', 'image paste', 'file reference'] as const)(
    'qualifies %s in Help on a closed result at 80×24',
    async (action) => {
      routerStore.init({
        screen: 'workflow',
        run: makeRunRecord(),
        execution: { kind: 'at-rest' },
      });
      const frame = await readShortcutRows('workflow');
      if (action === 'newline') expectNewlineHelp(frame);
      if (action === 'image paste') expectImageHelp(frame);
      if (action === 'file reference') expectReferenceHelp(frame);
    },
  );

  it('leaves the draft shortcuts off Setup Help', async () => {
    const frame = await readShortcutRows('setup');
    expect(frame).not.toMatch(/ctrl\+j|ctrl\+v|ctrl\+enter|Type @/u);
  });

  describe.each(['running', 'parked'] as const)('send-now Help in a %s run', (status) => {
    it.each([
      { suggestions: 'closed', draft: 'Keep the tests.', visible: 'Keep the tests.' },
      { suggestions: 'command', draft: '/us', visible: 'usage command' },
      { suggestions: 'file', draft: '@src', visible: 'src/parser.ts' },
      { suggestions: 'fuzzy', draft: '/hlp', visible: 'help command (fuzzy)' },
    ])('qualifies Ctrl+Enter with $suggestions suggestions at 80×24', async (row) => {
      const config = makeConfig();
      const run = makeRunRecord({
        status:
          status === 'running'
            ? { kind: 'running' }
            : {
                kind: 'open',
                stop: { kind: 'stopped', on: { kind: 'failed' } },
                resumeAt: { kind: 'planner', call: 'plan' },
              },
        hydration: { kind: 'loaded', state: makeWorkflowState() },
      });
      routerStore.init({
        screen: 'workflow',
        run,
        execution:
          status === 'parked'
            ? { kind: 'at-rest' }
            : {
                kind: 'local',
                prepared: makePreparedExecution({ ...run.ref, feature: run.feature, config }),
              },
      });
      runViewStore.__testReset({ phase: 'implementing' });
      lifecycleStore.__testReset({ status: status === 'running' ? 'running' : 'paused' });
      if (status === 'parked') stopStore.__testReset({ phase: 'parked' });
      configStore.__testReset({ config, projectDir: run.ref.projectDir });
      const sent: string[] = [];
      const commands: string[] = [];
      const ui = renderDockedComposer({
        commands: [command('/usage', ['workflow']), command('/help', ['workflow'])],
        listProjectFiles: async () => ['src/parser.ts'],
        currentScreen: 'workflow',
        mode: 'normal',
        hint: '',
        onSendNow: (submission) => {
          sent.push(submission.message.text);
          return true;
        },
        onRuntimeCommand: (text) => commands.push(text),
      });
      onTestFinished(ui.unmount);
      await flushEffects();
      ui.stdin.write(row.draft);
      await vi.waitFor(() => expect(ui.lastFrame()).toContain(row.visible));
      if (row.suggestions === 'fuzzy') {
        const suggestion = ui
          .lastFrame()
          .split('\n')
          .find((line) => line.includes(row.visible));
        expect(suggestion).toContain('/help');
        expect(suggestion).not.toContain('▌');
      }
      ui.stdin.write('\x1b[13;5u');
      await vi.waitFor(() => {
        if (row.suggestions === 'closed') expect(sent).toEqual([row.draft]);
        if (row.suggestions === 'command') expect(commands).toEqual(['/usage']);
        if (row.suggestions === 'file') expect(ui.lastFrame()).toContain('@src/parser.ts');
        if (row.suggestions === 'fuzzy') expect(commands).toEqual(['/hlp']);
      });
      expect(sent).toEqual(row.suggestions === 'closed' ? [row.draft] : []);
      ui.unmount();

      expect(await readShortcutRows('workflow', true)).toContain(
        'ctrl+enter In a live or paused run that takes corrections, accept a highlighted suggestion. With suggestions closed, send the draft.',
      );
    });
  });

  it('shows workflow scroll and activity affordances', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    const ui = renderFeature(
      <HelpOverlay
        currentScreen="workflow"
        commands={[
          command('/scroll', ['workflow']),
          command('/activity', ['workflow']),
          command('/sidebar', ['workflow']),
          command('/skills', ['home']),
        ]}
      />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('/scroll');
    expect(frame).toContain('/activity');
    expect(frame).toContain('/sidebar');
    expect(frame).toContain('shift+↑↓, pgup/pgdn, home/end');
    expect(frame).not.toContain('PageUp/PageDown');
    expect(frame).toContain('/scroll top|bottom');
    expect(frame).not.toMatch(/\bctrl\+e\b/u);

    ui.unmount();
  });

  it.each([
    ['normal', true],
    ['review', false],
    ['question', false],
  ] as const)(
    'shows the activity command in %s mode and labels Ctrl+O when available',
    async (mode, hasShortcut) => {
      controlsStore.setInputMode(mode);
      const commands = viewCommands(makeCtx({})).filter((command) => command.name === '/activity');
      const ui = await runScreenHelp(commands);
      const rows = ui.lastFrame().split('\n');
      const commandRow = rows.find((row) => row.includes('/activity'));
      expect(commandRow).toContain('Expand or collapse the last folded rows');
      expect(commandRow?.includes('ctrl+o')).toBe(hasShortcut);
      expect(rows.some((row) => row.includes('ctrl+o') && !row.includes('/activity'))).toBe(
        hasShortcut,
      );
    },
  );

  it('panel bottom border sits directly under the hint for a short document', async () => {
    const ui = renderFeature(<HelpOverlay currentScreen="home" commands={[]} />);
    await tick(20);

    const lines = (ui.lastFrame() ?? '').split('\n');
    const hintIndex = lines.findIndex((line) => line.includes('esc close'));
    expect(hintIndex).toBeGreaterThanOrEqual(0);
    expect(lines[hintIndex + 1]?.trim()).not.toBe('');
    expect(lines[hintIndex + 2]).toMatch(/[-─]/);

    ui.unmount();
  });

  it('renders zero indicator rows when the document fits / indicators when it overflows', async () => {
    const shortUi = renderFeature(<HelpOverlay currentScreen="home" commands={[]} />);
    await tick(20);
    expect(shortUi.lastFrame() ?? '').not.toContain('more');
    shortUi.unmount();

    terminalSizeStore.__testReset({ cols: 80, rows: 12, isSmall: true });
    const commands = Array.from({ length: 8 }, (_, i) => command(`/cmd-${i}`, ['home']));
    const overflowUi = renderFeature(<HelpOverlay currentScreen="home" commands={commands} />);
    await tick(20);

    expect(overflowUi.lastFrame() ?? '').toContain('more');
    overflowUi.unmount();
  });

  it('shows Ctrl+E only when workflow help opens in review mode', async () => {
    terminalSizeStore.__testReset({ cols: 120, rows: 40, isSmall: false });
    controlsStore.setInputMode('review');
    const ui = renderFeature(
      <HelpOverlay currentScreen="workflow" commands={[command('/scroll', ['workflow'])]} />,
    );
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('ctrl+e');
    expect(frame).toContain('Open editor in review mode only');

    ui.unmount();
  });

  it('pages through help content on short terminals', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 12, isSmall: true });
    const commands = Array.from({ length: 12 }, (_, i) => command(`/cmd-${i}`, ['home']));
    const ui = renderFeature(<HelpOverlay currentScreen="home" commands={commands} />);
    await flushEffects();

    expect(ui.lastFrame() ?? '').toContain('/cmd-0');
    expect(ui.lastFrame() ?? '').not.toContain('/cmd-11');

    ui.stdin.write(PAGE_DOWN);
    await tick(20);
    expect(ui.lastFrame() ?? '').not.toContain('/cmd-0');

    await flushEffects();
    ui.stdin.write(END);
    await tick(20);
    const endFrame = ui.lastFrame() ?? '';
    expect(endFrame).not.toContain('/cmd-0');

    // End is the last row: paging further cannot move the viewport.
    await flushEffects();
    ui.stdin.write(PAGE_DOWN);
    await tick(20);
    expect(ui.lastFrame() ?? '').toBe(endFrame);

    await flushEffects();
    ui.stdin.write(HOME);
    await tick(20);
    expect(ui.lastFrame() ?? '').toContain('/cmd-0');

    ui.unmount();
  });

  it.each([
    { state: 'the whole list fits', size: [120, 40], keys: [], legend: 'esc close' },
    { state: 'the list starts', size: [80, 12], keys: [], legend: '↓ scroll · esc close' },
    { state: 'the list is mid-way', size: [80, 12], keys: [DOWN], legend: '↑↓ scroll · esc close' },
    { state: 'the list ends', size: [80, 12], keys: [END], legend: '↑ scroll · esc close' },
  ] as const)('names only the scroll keys that move the list when $state', async (row) => {
    const [cols, rows] = row.size;
    terminalSizeStore.__testReset({ cols, rows, isSmall: cols < 120 });
    const commands = Array.from({ length: 8 }, (_, i) => command(`/cmd-${i}`, ['home']));
    const ui = renderFeature(<HelpOverlay currentScreen="home" commands={commands} />, {
      cols,
      rows,
    });
    onTestFinished(ui.unmount);
    await flushEffects();
    for (const key of row.keys) {
      ui.stdin.write(key);
      await flushEffects();
    }
    const legend = ui
      .lastFrame()
      .split('\n')
      .find((line) => line.includes('esc close'));
    expect(legend?.replace(/[│|]/gu, '').trim()).toBe(row.legend);
  });

  it('keeps the overlay hint visible while paging on a short terminal', async () => {
    terminalSizeStore.__testReset({ cols: 80, rows: 12, isSmall: true });
    const commands = Array.from({ length: 8 }, (_, i) => command(`/cmd-${i}`, ['home']));
    const ui = renderFeature(<HelpOverlay currentScreen="home" commands={commands} />);
    await tick(20);

    const initial = ui.lastFrame() ?? '';
    expect(initial).toContain('close');

    await flushEffects();
    ui.stdin.write(END);
    await tick(20);

    const frame = ui.lastFrame() ?? '';
    expect(frame).toContain('close');

    ui.unmount();
  });
});
