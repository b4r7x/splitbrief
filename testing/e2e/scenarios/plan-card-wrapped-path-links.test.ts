import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { stripTerminalControls } from '../../../src/utils/display-text/sanitize.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { createStopContinueFixture } from '../helpers/stop-continue-fixture.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';

const VIEWPORT = { cols: 120, rows: 40 };
const PATIENCE = { timeout: 60_000 };
const APPROVE_ROW = 'Approve plan and start the build';
// biome-ignore lint/suspicious/noControlCharactersInRegex: reads the OSC 8 links in the terminal stream.
const OSC8_LINK = /\x1b\]8;;([^\x07\x1b]*)\x07([\s\S]*?)\x1b\]8;;\x07/g;

const UNIT_PATHS = [
  'src/features/workflow/components/approval-prompt/confirm.test.tsx',
  'src/features/workflow/components/approval-prompt/document.test.tsx',
  'src/app/screens/workflow.test.tsx',
  'src/components/composer/composer.test.tsx',
  'testing/visual/catalog.test.ts',
  'testing/visual/fixtures.test.tsx',
] as const;
const E2E_CONFIG = 'testing/e2e/vitest.e2e.config.ts';
const E2E_PATHS = [
  'testing/e2e/scenarios/gate-over-draft.test.ts',
  'testing/e2e/scenarios/plan-card-over-draft.test.ts',
  'testing/e2e/scenarios/recovery-menu-command.test.ts',
] as const;
// Wider than the card, so no row holds all of it.
const CUT_PATH =
  'testing/e2e/scenarios/fixtures/plan-card/wrapped-paths/a-path-that-is-wider-than-the-plan-card-so-the-wrap-cuts-it-across-two-lines.test.ts';
const PATHS = [...UNIT_PATHS, E2E_CONFIG, ...E2E_PATHS, CUT_PATH];
const plan = makePlanProposal({
  summary: 'Add a greeting module.',
  decisions: [],
  gate: [
    `npx --no-install vitest run --project unit ${UNIT_PATHS.join(' ')}`,
    `npx --no-install vitest run --config ${E2E_CONFIG} ${E2E_PATHS.join(' ')}`,
    `npx --no-install vitest run ${CUT_PATH}`,
  ],
  tasks: [makeTaskSpec()],
});

function setup() {
  const target = createStopContinueFixture(() => '');
  const plannerPath = join(target.tmpDir, 'planner.mjs');
  const implementerPath = join(target.tmpDir, 'implementer.mjs');
  const offlinePath = join(target.tmpDir, 'offline.mjs');
  writeFileSync(
    plannerPath,
    `for await (const chunk of process.stdin) void chunk;\nprocess.stdout.write(${JSON.stringify(JSON.stringify({ result: plan }))});\n`,
  );
  writeFileSync(implementerPath, 'for await (const chunk of process.stdin) void chunk;\n');
  writeFileSync(offlinePath, "globalThis.fetch = async () => { throw new Error('offline'); };\n");
  const config = loadConfig(target.projectDir).config;
  if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
    throw new Error('The fixture must declare a shell planner and an agent implementer.');
  }
  writeConfig(target.projectDir, {
    ...config,
    planner: { ...config.planner, args: [plannerPath] },
    implementer: { ...config.implementer, args: [implementerPath] },
    workflow: { ...config.workflow, approve: 'plan' },
  });
  return { target, offlinePath };
}

function wholeOnARow(screen: string, path: string): boolean {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_./:-])${escaped}(?![A-Za-z0-9_./:-])`, 'm').test(screen);
}

let trustHome: ReturnType<typeof useTrustHome>;

beforeEach(() => {
  trustHome = useTrustHome('plan-card-wrapped-path-links');
});

afterEach(() => {
  trustHome.restore();
});

it('links each whole path of a wrapped end-of-run check on the plan card and no cut fragment', {
  timeout: 200_000,
}, async () => {
  const { target, offlinePath } = setup();
  const env: Readonly<Record<string, string>> = {
    ...safeChildEnvironment(trustHome.home),
    XDG_STATE_HOME: target.stateHome,
    FORCE_HYPERLINK: '1',
  };
  try {
    await trustDeclaredRunners({
      projectDir: target.projectDir,
      config: loadConfig(target.projectDir).config,
      pathEnv: env.PATH ?? '',
    });
    await runWithPtyChild(
      {
        requirement: 'required',
        argv: [
          '--import',
          'tsx',
          '--import',
          offlinePath,
          'src/cli.ts',
          '--allow-repo-runners',
          '--project',
          target.projectDir,
        ],
        spawnOptions: {
          name: 'xterm-256color',
          ...VIEWPORT,
          cwd: resolve(import.meta.dirname, '../../..'),
          env,
        },
      },
      async (child) => {
        const exit = Promise.withResolvers<PtyExitEvent>();
        let outcome: PtyExitEvent | undefined;
        let output = '';
        const terminal = new XtermHeadless.Terminal({
          ...VIEWPORT,
          allowProposedApi: true,
          convertEol: true,
          scrollback: 0,
          logLevel: 'off',
        });
        const screen = () =>
          Array.from(
            { length: VIEWPORT.rows },
            (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
          ).join('\n');
        const dataListener = child.onData((data) => {
          output += data;
          terminal.write(data);
        });
        const replyListener = forwardTerminalReplies(terminal, child);
        const exitListener = child.onExit((event) => {
          outcome = event;
          exit.resolve(event);
        });
        try {
          await expect.poll(screen, PATIENCE).toContain('Describe your feature');
          child.write('add a greeting');
          await expect.poll(screen, PATIENCE).toContain('› add a greeting');
          const submitted = output.length;
          child.write(PTY_SUBMIT_INPUT);
          await expect.poll(screen, PATIENCE).toContain(APPROVE_ROW);
          await expect.poll(screen, PATIENCE).toContain('across-two-lines.test.ts');

          const card = screen();
          const links = new Map(
            Array.from(output.slice(submitted).matchAll(OSC8_LINK), (match) => [
              stripTerminalControls(match[2] ?? ''),
              match[1] ?? '',
            ]),
          );
          const whole = PATHS.filter((path) => wholeOnARow(card, path));

          expect(whole).not.toContain(CUT_PATH);
          expect(whole.length).toBeGreaterThan(0);
          expect([...links.keys()].filter((label) => label.includes('/')).sort()).toEqual(
            [...whole].sort(),
          );
          for (const path of whole)
            expect(links.get(path)).toMatch(new RegExp(`^file://.*/${path}$`));
        } finally {
          if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
          await reapOrphanRunners(target.projectDir);
          dataListener.dispose();
          replyListener.dispose();
          exitListener.dispose();
          terminal.dispose();
        }
      },
    );
  } finally {
    cleanupTempDir(target.tmpDir);
  }
});
