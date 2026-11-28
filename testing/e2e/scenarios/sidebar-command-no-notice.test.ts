import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { RUNNING_LEGEND } from '../../../src/features/workflow/components/feedback-row.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import {
  createStopContinueFixture,
  endImplementerHold,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';
import { wholeFrames } from '../helpers/whole-frames.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SIDEBAR_TITLE = 'Briefs 0/1';
const NOTICES = ['Sidebar shown', 'Sidebar hidden', 'Brief list shown'] as const;
const COMMAND_MENU_KEYS = '⏎ run';

let fixture: StopContinueFixture | undefined;
let trustHome: ReturnType<typeof useTrustHome> | undefined;

afterEach(async () => {
  if (fixture !== undefined) {
    await endImplementerHold(fixture);
    cleanupTempDir(fixture.tmpDir);
  }
  fixture = undefined;
  trustHome?.restore();
  trustHome = undefined;
});

/** The row right above the composer box: the composer's top border is followed by its `›` line. */
function rowAboveComposer(screen: string): string | undefined {
  const lines = screen.split('\n');
  const top = lines.findIndex(
    (line, index) => line.trimStart().startsWith('╭') && lines[index + 1]?.includes('›'),
  );
  return top > 0 ? lines[top - 1] : undefined;
}

describe('e2e: /sidebar and /tasks on the run screen', { timeout: 240_000 }, () => {
  it('hides and shows the sidebar with /sidebar and /tasks and keeps the key hints above the composer', async () => {
    trustHome = useTrustHome('sidebar-command');
    fixture = createStopContinueFixture(undefined, { isolation: 'none' });
    const target = fixture;
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(trustHome.home),
      XDG_STATE_HOME: target.stateHome,
    };
    await trustDeclaredRunners({
      projectDir: target.projectDir,
      config: loadConfig(target.projectDir).config,
      pathEnv: env.PATH ?? '',
    });
    // The sidebar takes a column only on a terminal wider than 120 columns, and is open there.
    const viewport = { cols: 160, rows: 45 };

    await runWithPtyChild(
      {
        requirement: 'required',
        argv: [join(REPO_ROOT, 'dist/cli.js'), 'start', 'smoke', '--allow-repo-runners'],
        spawnOptions: { name: 'xterm-256color', ...viewport, cwd: target.projectDir, env },
      },
      async (child) => {
        const exit = Promise.withResolvers<PtyExitEvent>();
        let outcome: PtyExitEvent | undefined;
        const terminal = new XtermHeadless.Terminal({
          ...viewport,
          allowProposedApi: true,
          convertEol: true,
          scrollback: 0,
          logLevel: 'off',
        });
        const rows = () =>
          Array.from(
            { length: viewport.rows },
            (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
          ).join('\n');
        const screen = () => new Promise<string>((done) => terminal.write('', () => done(rows())));
        // Every whole frame the app paints is read, so a notice that clears itself still counts.
        const noticesSeen = new Set<string>();
        const frames = wholeFrames((data) =>
          terminal.write(data, () => {
            const text = rows();
            for (const notice of NOTICES) if (text.includes(notice)) noticesSeen.add(notice);
          }),
        );
        const dataListener = child.onData(frames.feed);
        const exitListener = child.onExit((event) => {
          frames.flush();
          outcome = event;
          exit.resolve(event);
        });
        const runCommand = async (
          command: '/sidebar' | '/tasks',
          sidebarShown: boolean,
        ): Promise<string> => {
          child.write(command);
          await expect.poll(screen).toContain(`› ${command}`);
          child.write('\r');
          return vi.waitFor(
            async () => {
              const text = await screen();
              expect(text.includes(SIDEBAR_TITLE)).toBe(sidebarShown);
              expect(text).not.toContain(COMMAND_MENU_KEYS);
              expect(text).not.toContain(`› ${command}`);
              return text;
            },
            { timeout: 30_000, interval: 20 },
          );
        };
        try {
          // The implementer holds its first call, so the run stays on the running screen.
          await expect
            .poll(async () => rowAboveComposer(await screen()), { timeout: 120_000 })
            .toContain(RUNNING_LEGEND);
          await expect.poll(screen, { timeout: 60_000 }).toContain('Implementing');
          expect(await screen()).toContain(SIDEBAR_TITLE);

          const hidden = await runCommand('/sidebar', false);
          expect(rowAboveComposer(hidden)).toContain(RUNNING_LEGEND);

          const shown = await runCommand('/sidebar', true);
          expect(rowAboveComposer(shown)).toContain(RUNNING_LEGEND);

          await runCommand('/sidebar', false);
          const opened = await runCommand('/tasks', true);
          expect(rowAboveComposer(opened)).toContain(RUNNING_LEGEND);

          const kept = await runCommand('/tasks', true);
          expect(rowAboveComposer(kept)).toContain(RUNNING_LEGEND);

          expect([...noticesSeen]).toEqual([]);
          expect(outcome).toBeUndefined();
        } finally {
          if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
          await reapOrphanRunners(target.projectDir);
          dataListener.dispose();
          exitListener.dispose();
          terminal.dispose();
        }
      },
    );
  });
});
