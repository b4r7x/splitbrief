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

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const COLS = 80;
const ROWS = 8;
const WARNING = 'Change a package manifest:';
const ARROW_DOWN = '\u001b[B';
const PAGE_DOWN = '\u001b[6~';
const PAGE_KEY = /\bpg(?:up|dn)\b/u;
const CUT_BEFORE_THE_LIST_MARK = /…\s+↑↓ more/u;

// The brief declares only the greeting files, so the manifest write is one the panel asks about.
const IMPLEMENTER = `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync('package.json', '{ "name": "greet", "dependencies": { "left-pad": "1.3.0" } }\\n');
`;

it('shows the page that pgdn turns to whole beside Confirm with a reason in the one-row panel of an 80 x 8 terminal', {
  timeout: 240_000,
}, async () => {
  const target = createStopContinueFixture(() => IMPLEMENTER);
  const trustHome = useTrustHome('e2e-approval-confirm-one-row-second-option');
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
        spawnOptions: { name: 'xterm-256color', cols: COLS, rows: ROWS, cwd: REPO_ROOT, env },
      },
      async (child) => {
        const exit = Promise.withResolvers<PtyExitEvent>();
        let outcome: PtyExitEvent | undefined;
        const terminal = new XtermHeadless.Terminal({
          cols: COLS,
          rows: ROWS,
          allowProposedApi: true,
          convertEol: true,
          scrollback: 0,
          logLevel: 'off',
        });
        const screen = () =>
          Array.from(
            { length: ROWS },
            (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
          ).join('\n');
        // The panel fills the rows between the rule under the header and the rule above the input.
        const panel = () => {
          const lines = screen().split('\n');
          const rule = (line: string) => line.trimStart().startsWith('─');
          return lines.slice(lines.findIndex(rule) + 1, lines.findLastIndex(rule)).join('\n');
        };
        const exitListener = child.onExit((event) => {
          outcome = event;
          exit.resolve(event);
        });
        const dataListener = child.onData((data) => {
          terminal.write(data);
        });
        try {
          await expect.poll(approvalEvents, STEERING_WAIT).toContain('approval_prompted');
          await expect.poll(panel, STEERING_WAIT).toContain(WARNING);
          // One row holds the selected option, the warning and the facts.
          expect(panel().split('\n')).toHaveLength(1);

          // The panel drops the keys of its first moments, which began before it was on screen.
          await delay(PROMPT_TYPEAHEAD_GRACE_MS);
          child.write(ARROW_DOWN);
          await expect.poll(panel, STEERING_WAIT).toContain('Confirm with a reason');
          const selected = panel();
          child.write(PAGE_DOWN);
          await expect.poll(panel, STEERING_WAIT).not.toBe(selected);
          const paged = panel();
          expect(paged).toContain('Confirm with a reason');
          expect(paged).toMatch(PAGE_KEY);
          expect(paged, `the page is cut in:\n${paged}`).not.toMatch(CUT_BEFORE_THE_LIST_MARK);
          expect(approvalEvents()).toEqual(['approval_prompted']);
        } catch (cause) {
          throw new Error(
            `One-row write approval E2E failed; CLI exit: ${outcome?.exitCode}\n${screen()}`,
            { cause },
          );
        } finally {
          try {
            if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
            await reapOrphanRunners(target.projectDir);
          } finally {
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
