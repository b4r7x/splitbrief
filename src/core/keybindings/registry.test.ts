import { describe, it, expect } from 'vitest';
import { makeCtx } from '#testing/helpers/runtime-commands.js';
import { viewCommands } from '../runtime/commands/defs/view.js';
import type { Screen } from '../navigation/types.js';
import { getShortcutsForScreen } from './registry.js';

describe('composer shortcuts', () => {
  it('omits shortcuts that need the keyboard protocol from a legacy terminal', () => {
    const keys = getShortcutsForScreen('workflow', { inputMode: 'normal' }).map(
      (shortcut) => shortcut.key,
    );
    expect(keys).toContain('ctrl+/');
    expect(keys).not.toContain('ctrl+,');
    expect(keys).not.toContain('ctrl+enter');
  });

  const actions = [
    { name: 'newline', id: 'newline', key: 'ctrl+j, alt+enter' },
    { name: 'send now', id: 'send-now', key: 'ctrl+enter' },
    { name: 'paste image', id: 'paste-image', key: 'ctrl+v' },
    { name: 'file reference', id: 'file-reference', key: '@' },
  ] as const;
  const [newline, , pasteImage, fileReference] = actions;
  const contexts = [
    { screen: 'home', inputMode: 'normal', listed: [newline, pasteImage, fileReference] },
    { screen: 'workflow', inputMode: 'normal', listed: actions },
    { screen: 'workflow', inputMode: 'question', listed: [newline, pasteImage] },
    { screen: 'workflow', inputMode: 'review', listed: [newline, pasteImage] },
    { screen: 'setup', inputMode: 'normal', listed: [] },
  ] as const;

  it.each(
    contexts.flatMap(({ screen, inputMode, listed }) =>
      listed.map((action) => ({ ...action, screen, inputMode })),
    ),
  )('lists $name for $screen $inputMode', ({ id, key, screen, inputMode }) => {
    expect(
      getShortcutsForScreen(screen, { inputMode, keyboardActive: true }).find(
        (shortcut) => shortcut.id === id,
      ),
    ).toMatchObject({ key });
  });

  it.each(contexts.filter(({ listed }) => listed.length < actions.length))(
    'omits unavailable actions for $screen $inputMode',
    ({ screen, inputMode, listed }) => {
      const excluded = actions.filter((action) => !listed.some(({ id }) => id === action.id));
      const shortcuts = getShortcutsForScreen(screen, { inputMode, keyboardActive: true });
      expect(shortcuts.filter(({ id }) => excluded.some((action) => action.id === id))).toEqual([]);
    },
  );

  it('lists each composer action at most once per screen and mode', () => {
    for (const { screen, inputMode } of contexts) {
      const ids = getShortcutsForScreen(screen, { inputMode, keyboardActive: true })
        .filter(({ id }) => actions.some((action) => action.id === id))
        .map(({ id }) => id);
      expect(ids, `${screen} ${inputMode}`).toEqual([...new Set(ids)]);
    }
  });
});

describe('workflow scroll shortcut', () => {
  it('advertises a modifier-qualified scroll key, never a bare arrow', () => {
    const scroll = getShortcutsForScreen('workflow').find((s) => s.id === 'scroll');
    expect(scroll).toBeDefined();
    expect(scroll?.key).toBe('shift+↑/↓, pgup/pgdn, home/end');
    expect(scroll?.description).toBe('Scroll the transcript. /scroll top|bottom');
  });

  it('advertises no toggle-sidebar shortcut on workflow', () => {
    expect(getShortcutsForScreen('workflow').some((s) => s.id === 'toggle-sidebar')).toBe(false);
  });

  it('no duplicate chord', () => {
    for (const screen of ['home', 'workflow', 'setup'] as const) {
      const keys = getShortcutsForScreen(screen, { inputMode: 'review' }).map((s) => s.key);
      expect(new Set(keys).size, `${screen} advertises one meaning per chord`).toBe(keys.length);
    }
  });

  it('spells the workflow stop keys as one press each', () => {
    const workflow = getShortcutsForScreen('workflow');

    expect(workflow.find((s) => s.id === 'stop')).toMatchObject({
      key: 'esc',
      description: 'Options → stop → back to sessions',
    });
    expect(workflow.find((s) => s.id === 'exit')).toMatchObject({
      key: 'ctrl+c',
      description: 'Stop live work. At rest, clear the draft before pressing twice to quit.',
    });
  });

  it('uses lowercase key labels throughout the help registry', () => {
    const screens: readonly Screen[] = ['home', 'workflow', 'setup'];
    const labels = screens.flatMap((screen) =>
      (['normal', 'review', 'question'] as const).flatMap((inputMode) =>
        getShortcutsForScreen(screen, { inputMode, keyboardActive: true }).map(
          (shortcut) => shortcut.key,
        ),
      ),
    );

    expect(labels).toEqual(
      expect.arrayContaining([
        'ctrl+c',
        'ctrl+p',
        'ctrl+/',
        'ctrl+q',
        'ctrl+r',
        'ctrl+s',
        'ctrl+,',
        'esc',
        'ctrl+d',
        'ctrl+e',
        'shift+↑/↓, pgup/pgdn, home/end',
        'ctrl+o',
      ]),
    );
    expect(labels.some((label) => /[A-Z]/.test(label))).toBe(false);
  });

  it('advertises Ctrl+E only as a review-mode editor shortcut', () => {
    expect(
      getShortcutsForScreen('workflow', { inputMode: 'normal' }).some(
        (s) => s.id === 'review-edit',
      ),
    ).toBe(false);

    const reviewEdit = getShortcutsForScreen('workflow', { inputMode: 'review' }).find(
      (s) => s.id === 'review-edit',
    );
    expect(reviewEdit).toMatchObject({
      key: 'ctrl+e',
      description: 'Open editor in review mode only',
    });
  });

  it('Ctrl+O owns the last fold in normal workflow', () => {
    const command = viewCommands(makeCtx({})).find((entry) => entry.name === '/activity');
    expect(command?.description).toMatch(/expand or collapse/iu);
    expect(command?.shortcutId).toBe('activity');
    const activity = getShortcutsForScreen('workflow', { inputMode: 'normal' }).find(
      (s) => s.id === 'activity',
    );
    expect(activity).toMatchObject({
      key: 'ctrl+o',
      description: command?.description,
    });
  });

  it('Ctrl+A belongs to the text field', () => {
    expect(getShortcutsForScreen('workflow').map((shortcut) => shortcut.key)).not.toContain(
      'ctrl+a',
    );
  });

  it.each(['review', 'question'] as const)(
    'omits the activity shortcut in %s mode',
    (inputMode) => {
      expect(
        getShortcutsForScreen('workflow', { inputMode }).map((shortcut) => shortcut.id),
      ).not.toContain('activity');
    },
  );
});
