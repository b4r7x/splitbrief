import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { expect, it } from 'vitest';
import { canonicalizeProjectDir } from '../../../src/cli/setup.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { SESSION_LOG_FILE, sessionDir } from '../../../src/core/paths.js';
import { SessionLogEntrySchema } from '../../../src/core/schemas/session-log.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../src/lib/terminal/typeahead-grace.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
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
const NARROW = { cols: 44, rows: 10 };
const WIDE = { cols: 80, rows: 24 };
const WARNING = 'Change a package manifest:';
const WORD = 'Change';
const WAITING = 'Waiting for your answer';
const PAGE_DOWN = '\u001b[6~';
const TAB = '\t';
const CONFIRM_ROW = /(?<!\p{L})Confirm(?! with)(?!\p{L})/u;
// The cursor of an empty composer is a cell ahead of its placeholder.
const COMPOSER_CURSOR = /› {2}Message BUILD/u;

// The brief declares only the greeting files, so the manifest write is one the panel asks about.
const IMPLEMENTER = `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync('package.json', '{ "name": "greet", "dependencies": { "left-pad": "1.3.0" } }\\n');
`;

it('shows no Confirm row whose warning word is cut on a 44 x 10 terminal, confirms nothing there on pgdn, y or ⏎, and shows the panel once the terminal grows', {
  timeout: 240_000,
}, async () => {
  const target = createStopContinueFixture(() => IMPLEMENTER);
  const trustHome = useTrustHome('e2e-approval-confirm-narrow-warning-word');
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
        spawnOptions: { name: 'xterm-256color', ...NARROW, cwd: REPO_ROOT, env },
      },
      async (child) => {
        const exit = Promise.withResolvers<PtyExitEvent>();
        let outcome: PtyExitEvent | undefined;
        const terminal = new XtermHeadless.Terminal({
          ...NARROW,
          allowProposedApi: true,
          convertEol: true,
          scrollback: 0,
          logLevel: 'off',
        });
        const screen = () =>
          Array.from(
            { length: terminal.rows },
            (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
          ).join('\n');
        const resize = ({ cols, rows }: { cols: number; rows: number }) => {
          terminal.resize(cols, rows);
          if (!('resize' in child) || typeof child.resize !== 'function') {
            throw new Error('Expected a resizable PTY');
          }
          child.resize(cols, rows);
        };
        const cutConfirmRows = () =>
          screen()
            .split('\n')
            .filter((line) => CONFIRM_ROW.test(line) && !line.includes(WORD));
        // The terminal's word that it brackets a paste makes each typed key its own key.
        const replies = forwardTerminalReplies(terminal, child);
        const exitListener = child.onExit((event) => {
          outcome = event;
          exit.resolve(event);
        });
        const dataListener = child.onData((data) => {
          terminal.write(data);
        });
        try {
          await expect.poll(approvalEvents, STEERING_WAIT).toContain('approval_prompted');
          await expect.poll(screen, STEERING_WAIT).toContain(WAITING);
          expect(cutConfirmRows()).toEqual([]);
          expect(screen()).not.toMatch(COMPOSER_CURSOR);

          // The panel drops the keys of its first moments, which began before it was on screen.
          await delay(PROMPT_TYPEAHEAD_GRACE_MS);
          child.write(PAGE_DOWN);
          child.write('y');
          child.write('\r');
          // Tab hands the keys to the composer; once its cursor shows, the keys before it were read.
          child.write(TAB);
          await expect.poll(screen, STEERING_WAIT).toMatch(COMPOSER_CURSOR);
          expect(cutConfirmRows()).toEqual([]);
          expect(approvalEvents()).toEqual(['approval_prompted']);

          resize(WIDE);
          await expect.poll(screen, STEERING_WAIT).toContain(WARNING);
          expect(screen()).toMatch(/x\s+Deny/u);
          expect(approvalEvents()).toEqual(['approval_prompted']);
        } catch (cause) {
          throw new Error(
            `Narrow write approval E2E failed; CLI exit: ${outcome?.exitCode}\n${screen()}`,
            { cause },
          );
        } finally {
          try {
            if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
            await reapOrphanRunners(target.projectDir);
          } finally {
            replies.dispose();
            dataListener.dispose();
            exitListener.dispose();
            terminal.dispose();
          }
        }
      },
    );
  } finally {
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});
