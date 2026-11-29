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
import { CONFIRM_QUESTION } from '../../../src/features/workflow/prompt-rows/approval.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../src/lib/terminal/typeahead-grace.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { waitForShortApprovalReasonFrame } from '../helpers/short-approval-reason-frame.js';
import { STEERING_WAIT } from '../helpers/steer-e2e-workflow.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../helpers/stop-continue-fixture.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';
import { wholeFrames } from '../helpers/whole-frames.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const COLS = 80;
const SHORT_ROWS = 7;
const TALL_ROWS = 24;
const WARNING = 'Change a package manifest:';
const WAITING = 'Waiting for your answer';

// The brief declares only the greeting files, so the manifest write is one the panel asks about.
const IMPLEMENTER = `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync('package.json', '{ "name": "greet", "dependencies": { "left-pad": "1.3.0" } }\\n');
`;

it('confirms no write on ⏎ in the reason step while an 80 x 7 terminal shows no row of the panel, and esc still denies it', async () => {
  const target = createStopContinueFixture(() => IMPLEMENTER);
  const trustHome = useTrustHome('e2e-approval-confirm-reason-after-shrink');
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
        spawnOptions: { name: 'xterm-256color', cols: COLS, rows: TALL_ROWS, cwd: REPO_ROOT, env },
      },
      async (child) => {
        const exit = Promise.withResolvers<PtyExitEvent>();
        let outcome: PtyExitEvent | undefined;
        const terminal = new XtermHeadless.Terminal({
          cols: COLS,
          rows: TALL_ROWS,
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
        const resize = (rows: number) => {
          terminal.resize(COLS, rows);
          if (!('resize' in child) || typeof child.resize !== 'function') {
            throw new Error('Expected a resizable PTY');
          }
          child.resize(COLS, rows);
        };
        // The terminal's word that it brackets a paste makes each typed key its own key.
        const replies = forwardTerminalReplies(terminal, child);
        const frames = wholeFrames((data) => terminal.write(data));
        const exitListener = child.onExit((event) => {
          frames.flush();
          outcome = event;
          exit.resolve(event);
        });
        const dataListener = child.onData(frames.feed);
        try {
          await expect.poll(approvalEvents, STEERING_WAIT).toContain('approval_prompted');
          await expect.poll(screen, STEERING_WAIT).toContain('Confirm with a reason');
          expect(screen()).toContain(WARNING);

          // The panel drops the keys of its first moments, which began before it was on screen.
          await delay(PROMPT_TYPEAHEAD_GRACE_MS);
          child.write('r');
          await expect.poll(screen, STEERING_WAIT).toContain(CONFIRM_QUESTION);
          child.write('ok');
          await expect.poll(screen, STEERING_WAIT).toContain('› ok▌');

          resize(SHORT_ROWS);
          await waitForShortApprovalReasonFrame(screen);
          expect(screen()).not.toContain(WARNING);
          expect(screen()).toContain(WAITING);
          child.write('\r');
          // The keys come in order, so the answer that esc gives shows what ⏎ did before it.
          child.write('\u001b');
          await expect
            .poll(approvalEvents, STEERING_WAIT)
            .toEqual(['approval_prompted', 'approval_rejected']);
        } catch (cause) {
          throw new Error(
            `Reason step after a shrink E2E failed; CLI exit: ${outcome?.exitCode}\n${screen()}`,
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
