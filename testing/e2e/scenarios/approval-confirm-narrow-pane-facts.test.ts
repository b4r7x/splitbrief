import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { canonicalizeProjectDir } from '../../../src/cli/setup.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { SESSION_LOG_FILE, sessionDir } from '../../../src/core/paths.js';
import { SessionLogEntrySchema } from '../../../src/core/schemas/session-log.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import { STEERING_WAIT } from '../helpers/steer-e2e-workflow.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../helpers/stop-continue-fixture.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const WORD = /^\s*Change(?!\p{L})/u;
const CONFIRM_ROW = /(?<!\p{L})y {2}Confirm(?! with)(?: · .*?)? {2,}↓ more/u;
const WAITING = 'Waiting for your answer';

// The brief declares only the greeting files, so the manifest write is one the panel asks about.
const IMPLEMENTER = `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync('package.json', '{ "name": "greet", "dependencies": { "left-pad": "1.3.0" } }\\n');
`;

let trustHome: ReturnType<typeof useTrustHome>;

beforeEach(() => {
  trustHome = useTrustHome('e2e-approval-confirm-narrow-pane-facts');
});

afterEach(() => {
  trustHome.restore();
});

interface AskedTerminal {
  screen: () => string;
  /** The rows between the rule under the header and the rule above the input. */
  panel: () => string[];
  until: ReturnType<typeof ptyScreen>['until'];
  resize: (size: { cols: number; rows: number }) => void;
}

/**
 * Runs the workflow on a terminal of `size` until it asks about the manifest write, then hands
 * `check` the terminal.
 */
async function askAt(
  size: { cols: number; rows: number },
  check: (terminal: AskedTerminal) => Promise<void>,
): Promise<void> {
  const target = createStopContinueFixture(() => IMPLEMENTER);
  try {
    const projectDir = await canonicalizeProjectDir({ project: target.projectDir });
    const approvalEvents = (): string[] => {
      const sessionId = readActive(projectDir);
      if (sessionId === null) return [];
      const file = join(sessionDir(projectDir, sessionId), SESSION_LOG_FILE);
      if (!existsSync(file)) return [];
      return readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => SessionLogEntrySchema.parse(JSON.parse(line)))
        .flatMap((entry) =>
          entry.kind === 'event' && entry.type.startsWith('approval_') ? [entry.type] : [],
        );
    };
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(trustHome.home),
      XDG_STATE_HOME: target.stateHome,
    };
    await trustDeclaredRunners({
      projectDir: target.projectDir,
      config: loadConfig(target.projectDir).config,
      pathEnv: env.PATH ?? '',
    });
    await runWithPtyChild(
      {
        requirement: 'required',
        argv: [
          'dist/cli.js',
          'start',
          'smoke',
          '--allow-repo-runners',
          '--project',
          target.projectDir,
        ],
        spawnOptions: { name: 'xterm-256color', ...size, cwd: REPO_ROOT, env },
      },
      async (child) => {
        const exit = Promise.withResolvers<PtyExitEvent>();
        let outcome: PtyExitEvent | undefined;
        const display = ptyScreen(child, size);
        const { terminal, screen, until } = display;
        const panel = () => {
          const lines = screen().split('\n');
          const rule = (line: string) => line.trimStart().startsWith('─');
          return lines.slice(lines.findIndex(rule) + 1, lines.findLastIndex(rule));
        };
        // The terminal's word that it brackets a paste makes each typed key its own key.
        const replies = forwardTerminalReplies(terminal, child);
        const exitListener = child.onExit((event) => {
          outcome = event;
          exit.resolve(event);
        });
        const resize = (next: { cols: number; rows: number }) => {
          terminal.resize(next.cols, next.rows);
          if (!('resize' in child) || typeof child.resize !== 'function') {
            throw new Error('Expected a resizable PTY');
          }
          child.resize(next.cols, next.rows);
        };
        try {
          await expect.poll(approvalEvents, STEERING_WAIT).toContain('approval_prompted');
          await check({ screen, panel, until, resize });
          expect(approvalEvents()).toEqual(['approval_prompted']);
        } catch (cause) {
          throw new Error(
            `Narrow pane facts E2E failed; CLI exit: ${outcome?.exitCode}\n${screen()}`,
            { cause },
          );
        } finally {
          try {
            if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
            await reapOrphanRunners(target.projectDir);
          } finally {
            replies.dispose();
            exitListener.dispose();
            display.dispose();
          }
        }
      },
    );
  } finally {
    cleanupTempDir(target.tmpDir);
  }
}

// Two panel rows: the title and Confirm, with too few cells beside Confirm for a readable page.
it('asks about a package manifest write on a 40 x 13 terminal only once the terminal shows its facts', async () => {
  await askAt({ cols: 40, rows: 13 }, async ({ screen, panel, until, resize }) => {
    const waiting = await until(() => {
      const shown = screen();
      expect(shown).toContain(WAITING);
      return shown;
    }, STEERING_WAIT);
    expect(waiting).not.toContain('Confirm');
    resize({ cols: 40, rows: 24 });
    await until(
      () =>
        expect(panel().join('\n'), 'the panel asks').toMatch(
          /Change a package manifest:.*write package\.json.*y {2}Confirm/su,
        ),
      STEERING_WAIT,
    );
  });
});

// Three panel rows under a title that wraps at this width.
it('fills every panel row of a package manifest write under its title on a 31 x 15 terminal', async () => {
  await askAt({ cols: 31, rows: 15 }, async ({ panel, until }) => {
    await until(() => {
      const shown = panel();
      expect(
        WORD.test(shown[0] ?? '') && shown.some((row) => CONFIRM_ROW.test(row)),
        'the panel asks',
      ).toBe(true);
    }, STEERING_WAIT);
    const rows = await until(() => {
      const shown = panel();
      expect(
        shown.every((row) => row.trim() !== ''),
        'every panel row paints under the title',
      ).toBe(true);
      return shown;
    }, STEERING_WAIT);
    expect(rows[1]?.trim()).toBe('write package.json');
  });
});
