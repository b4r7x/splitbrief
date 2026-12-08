import { existsSync, readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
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
import type { PtyExitEvent, PtyProcess } from '../../integration/cli/pty/capability.js';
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
  readState,
} from '../helpers/stop-continue-fixture.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const NARROW = { cols: 34, rows: 15 };
const WIDE = { cols: 140, rows: 48 };
const WORD = /(?:^[\s┃│|]*| · )Change(?!\p{L})/u;
const WAITING = 'Waiting for your answer';
const CONFIRM_ROW = /(?<!\p{L})Confirm(?! with)(?!\p{L})/u;
const DENY_ROW = /x {2}Deny/u;

// The brief declares only the greeting files, so the manifest write is one the panel asks about.
const IMPLEMENTER = `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync('package.json', '{ "name": "greet", "dependencies": { "left-pad": "1.3.0" } }\\n');
`;

// Only the manifest write: a Deny blocks the whole attempt and the run asks how to continue.
const PROTECTED_ONLY = `import { writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
writeFileSync('package.json', '{ "name": "greet", "dependencies": { "left-pad": "1.3.0" } }\\n');
`;

let trustHome: ReturnType<typeof useTrustHome>;

beforeEach(() => {
  trustHome = useTrustHome('e2e-approval-confirm-narrow-deny-row');
});

afterEach(() => {
  trustHome.restore();
});

type ApprovalRun = {
  child: PtyProcess;
  screen: () => string;
  until: ReturnType<typeof ptyScreen>['until'];
  approvalEvents: () => string[];
  /** The run's saved state, once the run has one. */
  state: () => ReturnType<typeof readState>;
};

async function runToApproval(
  name: string,
  viewport: { cols: number; rows: number },
  implementer: string,
  check: (run: ApprovalRun) => Promise<void>,
): Promise<void> {
  const target = createStopContinueFixture(() => implementer);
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
    const state = () => {
      const sessionId = readActive(projectDir);
      if (sessionId === null) throw new Error('No active run');
      return readState(target, sessionId);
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
        spawnOptions: { name: 'xterm-256color', ...viewport, cwd: REPO_ROOT, env },
      },
      async (child) => {
        const exit = Promise.withResolvers<PtyExitEvent>();
        let outcome: PtyExitEvent | undefined;
        const display = ptyScreen(child, viewport);
        const { terminal, screen } = display;
        // The terminal's word that it brackets a paste makes each typed key its own key.
        const replies = forwardTerminalReplies(terminal, child);
        const exitListener = child.onExit((event) => {
          outcome = event;
          exit.resolve(event);
        });
        try {
          await check({ child, screen, until: display.until, approvalEvents, state });
        } catch (cause) {
          throw new Error(`${name} E2E failed; CLI exit: ${outcome?.exitCode}\n${screen()}`, {
            cause,
          });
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

it('shows the Deny row beside the whole warning word and the Confirm row on a 34 x 15 terminal whose panel holds them', async () => {
  await runToApproval(
    'narrow-deny-row',
    NARROW,
    IMPLEMENTER,
    async ({ screen, until, approvalEvents }) => {
      await expect.poll(approvalEvents, STEERING_WAIT).toContain('approval_prompted');
      await until(() => expect(screen()).toContain(WAITING), STEERING_WAIT);
      const lines = await until(() => {
        const shown = screen().split('\n');
        expect(shown.some((line) => CONFIRM_ROW.test(line))).toBe(true);
        return shown;
      }, STEERING_WAIT);
      expect(
        lines.some((line) => WORD.test(line)),
        'the whole warning word heads a row',
      ).toBe(true);
      expect(
        lines.some((line) => DENY_ROW.test(line)),
        'the Deny row is in view',
      ).toBe(true);
      expect(approvalEvents()).toEqual(['approval_prompted']);
    },
  );
});

it('reads a Deny in words on the Error block and the recovery panel, and keeps the stored code', async () => {
  await runToApproval(
    'deny-in-words',
    WIDE,
    PROTECTED_ONLY,
    async ({ child, screen, until, approvalEvents, state }) => {
      await expect.poll(approvalEvents, STEERING_WAIT).toContain('approval_prompted');
      await until(() => expect(screen()).toMatch(DENY_ROW), STEERING_WAIT);
      // The panel drops the keys of its first moments, which began before it was on screen.
      await delay(PROMPT_TYPEAHEAD_GRACE_MS);
      child.write('x');
      const shown = await until(() => {
        const frame = screen();
        expect(frame).toContain('Needs you');
        expect(frame).toMatch(/r +Try again/u);
        return frame;
      }, STEERING_WAIT);
      expect(shown).toContain(
        'Task changed files blocked by approval gate: you declined the write.',
      );
      expect(shown).toContain('Denied: you declined the write');
      expect(shown).not.toContain('user_denied');
      const issue = state().pendingRecovery;
      expect(issue?.reason).toBe('approval-denied');
      expect(issue?.details).toContain('Denied: you declined the write');
      expect(issue?.facts?.denialReason).toBe('user_denied');
      expect(approvalEvents()).toEqual(['approval_prompted', 'approval_rejected']);
    },
  );
});
