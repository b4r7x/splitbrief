import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve } from 'node:path';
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
import { ptyScreen } from '../helpers/pty-screen.js';
import { STEERING_WAIT } from '../helpers/steer-e2e-workflow.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../helpers/stop-continue-fixture.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const COLS = 60;
const ROWS = 10;
const WARNING = 'Change a package manifest:';
const PAGE_DOWN = '\u001b[6~';
const REASON_ROW = '› ▌';
const PAGE_KEY_MARK = /…[^\n]*\bpg(?:up|dn)\b/u;

// The brief declares only the greeting files, so the manifest write is one the panel asks about.
const IMPLEMENTER = `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync('package.json', '{ "name": "greet", "dependencies": { "left-pad": "1.3.0" } }\\n');
`;

it('pages the hidden facts of a write approval with pgdn while a reason is typed on a 60 x 10 terminal', async () => {
  const target = createStopContinueFixture(() => IMPLEMENTER);
  const trustHome = useTrustHome('e2e-approval-confirm-short-reason-step');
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
        const display = ptyScreen(child, { cols: COLS, rows: ROWS });
        const { screen } = display;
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
        try {
          await expect.poll(approvalEvents, STEERING_WAIT).toContain('approval_prompted');
          await display.until(() => expect(panel()).toContain('package.json'), STEERING_WAIT);
          expect(panel()).toContain(WARNING);

          // The panel drops the keys of its first moments, which began before it was on screen.
          await delay(PROMPT_TYPEAHEAD_GRACE_MS);
          // The first r selects the reason row, which the short panel does not show; the next opens it.
          child.write('r');
          await display.until(
            () => expect(panel()).toContain('Confirm with a reason'),
            STEERING_WAIT,
          );
          child.write('r');
          const asked = await display.until(() => {
            const frame = panel();
            expect(frame).toContain(REASON_ROW);
            return frame;
          }, STEERING_WAIT);
          expect(asked).toContain(WARNING);
          expect(asked).toMatch(PAGE_KEY_MARK);

          child.write(PAGE_DOWN);
          await display.until(() => expect(panel()).not.toBe(asked), STEERING_WAIT);
          expect(panel()).toContain(WARNING);
          expect(panel()).toContain(REASON_ROW);

          child.write('pin');
          await display.until(() => expect(panel()).toContain('› pin▌'), STEERING_WAIT);
          expect(approvalEvents()).toEqual(['approval_prompted']);
        } catch (cause) {
          throw new Error(
            `Short write approval reason-step E2E failed; CLI exit: ${outcome?.exitCode}\n${screen()}`,
            { cause },
          );
        } finally {
          try {
            if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
            await reapOrphanRunners(target.projectDir);
          } finally {
            exitListener.dispose();
            display.dispose();
          }
        }
      },
    );
  } finally {
    trustHome.restore();
    cleanupTempDir(target.tmpDir);
  }
});
