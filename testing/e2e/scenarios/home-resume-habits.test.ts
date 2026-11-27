import { rmSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { sessionDir } from '../../../src/core/paths.js';
import { mountShowDiffEditor } from '#testing/helpers/show-diff-editor.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';

async function mountHome() {
  return mountShowDiffEditor({
    editor: 'cursor',
    exitCode: 0,
    fullscreen: true,
    viewport: { cols: 120, rows: 40 },
  });
}

type Home = Awaited<ReturnType<typeof mountHome>>;

async function submit({ child, waitForText }: Home, line: string) {
  child.write(line);
  await waitForText(line);
  child.write(PTY_SUBMIT_INPUT);
}

async function shows(home: Home, expected: string) {
  await vi.waitFor(
    () => {
      const frame = home.screen();
      if (/Unknown command:|\/resume is only available/u.test(frame)) return;
      expect(frame).toContain(expected);
    },
    { timeout: 10_000 },
  );
  expect(home.screen()).toContain(expected);
}

describe.each([0, 1])('Home with %i saved runs', (saved) => {
  it.each(['Help', 'palette', 'composer'] as const)(
    'describes what /resume opens in the %s',
    async (surface) => {
      const home = await mountHome();
      try {
        if (saved === 0) rmSync(sessionDir(home.projectDir, home.sessionId), { recursive: true });
        await home.waitForText('Describe your feature');

        if (surface === 'Help') {
          await submit(home, '/help');
          await home.waitForText('Help · commands & shortcuts');
        } else if (surface === 'palette') {
          await submit(home, '/palette');
          await home.waitForText('Type a command');
          home.child.write('resume');
        } else {
          home.child.write('/resume');
          await home.waitForText('tab fill');
        }

        await home.waitForText('/resume');
        const row = home
          .screen()
          .split('\n')
          .find((line) => /\/resume\s+\S/u.test(line));
        expect(row, home.screen()).toContain('Open Sessions to choose a run');
      } finally {
        await home.unmount();
      }
    },
  );
});

it.each([
  ['palette', '⏎ run or fill in · esc close'],
  ['composer', 'tab fill · ⏎ run · esc close'],
] as const)('names no ↑↓ key above the one /resume row in the %s', async (surface, legend) => {
  const home = await mountHome();
  try {
    await home.waitForText('Describe your feature');
    if (surface === 'palette') {
      await submit(home, '/palette');
      await home.waitForText('Type a command');
      home.child.write('resume');
    } else {
      home.child.write('/resume');
    }
    await home.waitForText('▌ /resume');
    await home.waitForText(legend);
    expect(home.screen()).not.toContain('↑↓');
  } finally {
    await home.unmount();
  }
});

it('keeps every slash command whole at the edges of the list on narrow Home', async () => {
  const home = await mountShowDiffEditor({
    editor: 'cursor',
    exitCode: 0,
    fullscreen: true,
    viewport: { cols: 60, rows: 18 },
  });
  const listRows = () => {
    const lines = home.screen().split('\n');
    const top = lines.findIndex((line) => /╭─+╮/u.test(line));
    const divider = lines.findIndex((line, index) => index > top && /│ ─+ │/u.test(line));
    return lines.slice(top + 1, divider);
  };
  const expectWhole = () => {
    const rows = listRows();
    for (const [index, row] of rows.entries()) {
      if (row.includes('Crew, fallback, validation,')) {
        expect(rows[index + 1] ?? '', rows.join('\n')).toContain('workflow');
      } else if (row.includes('workflow')) {
        expect(rows[index - 1] ?? '', rows.join('\n')).toContain('Crew, fallback');
      }
    }
  };
  try {
    await home.waitForText('Describe your feature');
    home.child.write('/');
    await home.waitForText('▌ /help');
    expectWhole();
    expect(listRows().at(-1)).toMatch(/\/sessions .*↓5 │/u);
    for (const name of [
      'palette',
      'skills',
      'sessions',
      'settings',
      'quit',
      'crew',
      'refresh',
      'resume',
    ]) {
      home.child.write('\u001b[B');
      await home.waitForText(`▌ /${name} `);
      expectWhole();
    }
  } finally {
    await home.unmount();
  }
});

it('opens Sessions from Home and routes crew, home and quit through their usual commands', async () => {
  const home = await mountHome();
  try {
    await home.waitForText('Describe your feature');

    await submit(home, '/resume');
    await shows(home, 'Sessions · 1');
    expect(home.screen()).toContain('Inspect the greeting diff');
    home.child.write(PTY_SUBMIT_INPUT);
    await shows(home, 'Ready to apply');

    await submit(home, '/NeW');
    await shows(home, 'Describe your feature');

    await submit(home, '/MoDeL');
    await shows(home, 'Settings');
    expect(home.screen()).toMatch(/▌ PLAN/u);
    home.child.write('\x1b');
    await shows(home, 'Describe your feature');

    await submit(home, '/ExIt');
    await vi.waitFor(() => expect(home.didExit(), home.screen()).toBe(true));
    expect(await home.exited).toMatchObject({ exitCode: 0 });
  } finally {
    await home.unmount();
  }
});

it('routes /resume on Home through Sessions with no saved runs', async () => {
  const home = await mountHome();
  try {
    rmSync(sessionDir(home.projectDir, home.sessionId), { recursive: true });
    await home.waitForText('Describe your feature');

    await submit(home, '/resume');

    await shows(home, 'Sessions · 0');
    expect(home.screen()).toContain('No sessions yet');
  } finally {
    await home.unmount();
  }
});

it('shows the whole command palette shortcut on narrow Home', async () => {
  const home = await mountShowDiffEditor({
    editor: 'cursor',
    exitCode: 0,
    fullscreen: true,
    viewport: { cols: 60, rows: 18 },
  });
  try {
    await home.waitForText('Describe your feature');
    await home.waitForText('/help · /crew');
    const row = home
      .screen()
      .split('\n')
      .find((line) => line.includes('/help · /crew'));
    expect(row).toContain('ctrl+p commands');
    expect(row).toContain('ctrl+r recent');
    expect(row).not.toContain('…');

    home.child.write('\x10');
    await home.waitForText('Type a command');
  } finally {
    await home.unmount();
  }
});
