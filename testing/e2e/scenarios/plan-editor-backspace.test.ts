import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, type TestContext, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { SPLITBRIEF_DIR } from '../../../src/core/paths.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { shellQuoteArg } from '../../../src/utils/shell-quote.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import type { PtyExitEvent, PtyProcess } from '../../integration/cli/pty/capability.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import {
  createStopContinueFixture,
  PLAN_ANSWER,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const VIEWPORT = { cols: 160, rows: 40 };
/** The tasks of the typed plan, each reading a file of the project that no task writes. */
const CONTEXT_TASKS = PLAN_ANSWER.result.tasks.map((task) => ({
  ...task,
  contextFiles: ['tools/planner.mjs'],
}));
const CONTEXT_PLAN = JSON.stringify({ result: { ...PLAN_ANSWER.result, tasks: CONTEXT_TASKS } });
/** The same plan with a protected write, so the plan card names it in its confirms line. */
const CONFIRMS_PLAN = JSON.stringify({
  result: {
    ...PLAN_ANSWER.result,
    tasks: CONTEXT_TASKS.map((task) => ({
      ...task,
      suggestedFiles: [...task.suggestedFiles, 'package.json'],
      protectedOperations: [{ path: 'package.json', operation: 'write' }],
    })),
  },
});
const PLAN_REPLY_FILE = 'plan-reply.json';
let fixture: StopContinueFixture;
let environment: Readonly<Record<string, string>>;
let offlinePath: string;

beforeEach(async () => {
  fixture = createStopContinueFixture(
    () => "throw new Error('BUILD must not start in the plan editor E2E');\n",
    // The build never starts, so the plan call is the one planner call: it replies with the plan
    // that the test wrote last.
    {
      isolation: 'none',
      consult: (tmpDir) =>
        `() => fs.readFileSync(${JSON.stringify(join(tmpDir, PLAN_REPLY_FILE))}, 'utf8')`,
    },
  );
  writeFileSync(join(fixture.tmpDir, PLAN_REPLY_FILE), CONTEXT_PLAN);
  const home = join(fixture.tmpDir, 'home');
  const bin = join(fixture.tmpDir, 'bin');
  mkdirSync(home);
  mkdirSync(bin);
  for (const tool of Object.values(CLI_TOOL_CATALOG)) {
    writeFakeNodeCli(bin, tool.command, 'process.exit(1);');
  }
  environment = safeChildEnvironment(home, [bin]);
  const initial = loadConfig(fixture.projectDir).config;
  const config = {
    ...initial,
    planner: { ...initial.planner, command: process.execPath },
    implementer: { ...initial.implementer, command: process.execPath },
    workflow: { ...initial.workflow, approve: 'plan' as const },
  };
  writeConfig(fixture.projectDir, config);
  await trustDeclaredRunners({
    projectDir: fixture.projectDir,
    config,
    pathEnv: environment.PATH ?? '',
    stateDir: join(home, SPLITBRIEF_DIR, 'trust'),
  });
  offlinePath = join(fixture.tmpDir, 'offline.mjs');
  writeFileSync(
    offlinePath,
    "globalThis.fetch = async () => { throw new Error('Network disabled in plan editor E2E'); };\n",
  );
});

afterEach(() => cleanupTempDir(fixture.tmpDir));

interface PlanEditorPty {
  readonly child: PtyProcess;
  readonly screen: () => string;
  readonly until: ReturnType<typeof ptyScreen>['until'];
  readonly didExit: () => boolean;
  readonly exited: Promise<PtyExitEvent>;
}

/** Starts a run in a terminal, opens the plan.json editor at the plan card, then takes the steps. */
async function atPlanEditor(
  context: TestContext,
  viewport: { cols: number; rows: number },
  steps: (pty: PlanEditorPty) => Promise<void>,
) {
  const result = await runWithPtyChild(
    {
      requirement: process.env.SPLITBRIEF_REQUIRE_PTY === '1' ? 'required' : 'optional',
      argv: [
        '--import',
        'tsx',
        '--import',
        offlinePath,
        'src/cli.ts',
        'start',
        'smoke',
        '--allow-repo-runners',
        '--project',
        fixture.projectDir,
      ],
      spawnOptions: {
        name: 'xterm-256color',
        ...viewport,
        cwd: REPO_ROOT,
        env: { ...environment, XDG_STATE_HOME: fixture.stateHome },
      },
    },
    async (child) => {
      const display = ptyScreen(child, viewport);
      const { screen } = display;
      const exited = Promise.withResolvers<PtyExitEvent>();
      let didExit = false;
      const exitListener = child.onExit((event) => {
        didExit = true;
        exited.resolve(event);
      });
      try {
        await display.until(() => expect(screen()).toContain('Approve plan and start the build'), {
          timeout: 30_000,
        });
        child.write('e');
        await display.until(() => expect(screen()).toContain('› e'), { timeout: 1_000 });
        child.write(PTY_SUBMIT_INPUT);
        await display.until(() => expect(screen()).toContain('"summary"'), { timeout: 10_000 });
        await steps({
          child,
          screen,
          until: display.until,
          didExit: () => didExit,
          exited: exited.promise,
        });
      } finally {
        try {
          if (!didExit) await terminatePtyProcessGroup(child, exited.promise);
        } finally {
          exitListener.dispose();
          display.dispose();
        }
      }
    },
  );
  if (result) context.skip(result.reason);
}

it('deletes the character before the caret on Backspace in the plan.json editor', async (context) => {
  await atPlanEditor(context, VIEWPORT, async ({ child, screen, until, didExit, exited }) => {
    const firstEditorLine = () => screen().match(/^│ (\S*\{)\s*│$/m)?.[1];
    child.write('AB');
    await until(() => expect(firstEditorLine()).toBe('AB{'), { timeout: 1_000 });
    child.write('\x1b[D');
    child.write('\x7f');
    await until(() => expect(firstEditorLine(), screen()).toBe('B{'), { timeout: 1_000 });

    child.write('\x1b');
    await until(() => expect(screen()).toContain('Approve plan and start the build'), {
      timeout: 1_000,
    });
    child.write('\x03');
    await until(() => expect(screen()).toContain('Press ctrl+c again to quit'), { timeout: 1_000 });
    child.write('\x03');
    await vi.waitFor(() => expect(didExit()).toBe(true), { timeout: 5_000 });
    expect(await exited).toMatchObject({ exitCode: 0 });
  });
});

/**
 * Sets VISUAL to a `cursor --wait` that writes its arguments to `startedPath` and stays open until
 * the test writes `releasePath`.
 */
function graphicalEditor(): { startedPath: string; releasePath: string } {
  const guiBin = join(fixture.tmpDir, 'gui-bin');
  const startedPath = join(fixture.tmpDir, 'gui-editor-started');
  const releasePath = join(fixture.tmpDir, 'gui-editor-release');
  mkdirSync(guiBin);
  const cursor = writeFakeNodeCli(
    guiBin,
    'cursor',
    `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(`${startedPath}.tmp`)}, JSON.stringify(process.argv.slice(2)));
fs.renameSync(${JSON.stringify(`${startedPath}.tmp`)}, ${JSON.stringify(startedPath)});
const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(releasePath)})) {
    clearInterval(timer);
    process.exit(0);
  }
}, 20);
setTimeout(() => process.exit(4), 30000).unref();`,
  );
  environment = { ...environment, VISUAL: `${shellQuoteArg(cursor)} --wait` };
  return { startedPath, releasePath };
}

it('keeps the notice of a graphical editor on the plan card until the editor closes', async (context) => {
  const { startedPath, releasePath } = graphicalEditor();
  await atPlanEditor(context, { cols: 80, rows: 24 }, async ({ child, screen, until }) => {
    const notice = 'plan.json open in cursor. Close the file to apply changes.';
    child.write('\x0f');
    await vi.waitFor(() => expect(existsSync(startedPath), screen()).toBe(true), {
      timeout: 10_000,
    });
    await until(
      () => {
        expect(screen()).toContain(notice);
        expect(screen()).toContain('Approve plan and start the build');
      },
      { timeout: 1_000 },
    );
    expect(JSON.parse(readFileSync(startedPath, 'utf8'))).toEqual([
      '--wait',
      expect.stringMatching(/\/plan\.json$/u),
    ]);

    writeFileSync(releasePath, 'close');
    await until(() => expect(screen()).toContain('Editor closed — no changes to plan.json'), {
      timeout: 10_000,
    });
    expect(screen()).not.toContain(notice);
    expect(screen()).toContain('Approve plan and start the build');
  });
});

// At 60x18 a plan card with a confirms line leaves the notice one row.
it('shows the first words of the graphical editor notice and its details key on a short plan card that confirms a write', async (context) => {
  writeFileSync(join(fixture.tmpDir, PLAN_REPLY_FILE), CONFIRMS_PLAN);
  const { startedPath, releasePath } = graphicalEditor();
  await atPlanEditor(context, { cols: 60, rows: 18 }, async ({ child, screen, until }) => {
    child.write('\x0f');
    await vi.waitFor(() => expect(existsSync(startedPath), screen()).toBe(true), {
      timeout: 10_000,
    });
    await until(
      () => {
        expect(screen()).toContain('Approving also confirms: write package.json');
        expect(screen()).toMatch(/▌ plan\.json open in cursor\. Close the file to apply … +▐/u);
        expect(screen().trimEnd().split('\n').at(-1)).toContain('ctrl+d details');
      },
      { timeout: 1_000 },
    );
    expect(screen()).not.toMatch(/more lines?\b/u);

    writeFileSync(releasePath, 'close');
    await until(() => expect(screen()).toContain('Editor closed — no changes to plan.json'), {
      timeout: 10_000,
    });
  });
});

it('lists /activity without a Ctrl+O hint in plan review Help', async (context) => {
  await atPlanEditor(context, { cols: 160, rows: 60 }, async ({ child, screen, until }) => {
    child.write('\x1b');
    await until(() => expect(screen()).toContain('Approve plan and start the build'), {
      timeout: 1_000,
    });
    child.write('\x1f');
    await until(
      () => {
        expect(screen()).toContain('Help · commands & shortcuts');
        expect(screen()).toContain('/activity');
        expect(screen()).toContain('Open editor in review mode only');
        expect(screen()).toContain('esc close');
        expect(screen()).not.toMatch(/[↑↓] scroll/u);
      },
      { timeout: 10_000 },
    );
    expect(screen()).not.toContain('ctrl+o');
  });
});

it('names no scroll key under the plan while the stop options are open', async (context) => {
  await atPlanEditor(context, { cols: 80, rows: 24 }, async ({ child, screen, until }) => {
    const footer = () =>
      screen()
        .split('\n')
        .find((row) => /↓ \d+ more/u.test(row)) ?? '';
    child.write('\x1b');
    await until(() => expect(footer(), screen()).toContain('shift+↓ scroll'), { timeout: 1_000 });

    child.write('\x1b');
    await until(() => expect(screen()).toContain('Stop options'), { timeout: 1_000 });
    await until(() => expect(footer(), screen()).toMatch(/↓ \d+ more\s*│$/u), { timeout: 1_000 });
  });
});

it('scrolls the plan.json editor one row on the first wheel-up step after Backspace takes the last line away', async (context) => {
  await atPlanEditor(context, { cols: 80, rows: 24 }, async ({ child, screen, until }) => {
    const bufferRows = () => {
      const rows = screen().split('\n');
      const top = rows.findIndex((row) => /^│ ─+ │$/u.test(row));
      const legend = rows.findIndex((row) => row.includes('ctrl+s save'));
      return rows
        .slice(top + 1, legend)
        .map((row) => row.replace(/^│ ?/u, '').replace(/│$/u, '').trimEnd());
    };
    child.write('\x1b[1;5F');
    // plan.json ends with a line break, so the caret is on the empty last line.
    const atEnd = await until(
      () => {
        const rows = bufferRows();
        expect(rows.slice(-2), screen()).toEqual(['}', '']);
        return rows;
      },
      { timeout: 1_000 },
    );

    child.write('\x7f');
    const afterDelete = await until(
      () => {
        const rows = bufferRows();
        expect(rows.slice(1), screen()).toEqual(atEnd.slice(0, -1));
        return rows;
      },
      { timeout: 1_000 },
    );

    child.write('\u001b[<64;40;12M');
    await until(() => expect(bufferRows().slice(1), screen()).toEqual(afterDelete.slice(0, -1)), {
      timeout: 5_000,
    });
  });
});

it.for([
  ['Ctrl+S', '\x13'],
  ['Ctrl+O', '\x0f'],
] as const)(
  'keeps the plan.json editor open and says that the project folder is gone on %s after the folder moved',
  async ([, key], context) => {
    await atPlanEditor(context, { cols: 80, rows: 24 }, async ({ child, screen, didExit }) => {
      const movedDir = join(fixture.tmpDir, 'moved-project');
      renameSync(fixture.projectDir, movedDir);
      // The screen without borders and spaces, so a wrapped path reads as one.
      const frameText = () => screen().replace(/[│|\s]/gu, '');

      child.write(key);

      await vi.waitFor(
        () => expect(frameText().includes('/projectisgone') || didExit(), screen()).toBe(true),
        { timeout: 10_000 },
      );
      expect(didExit(), screen()).toBe(false);
      expect(frameText()).toContain('Notsaved:theprojectfolder');
      expect(screen()).toContain('ctrl+s save');
      expect(existsSync(fixture.projectDir)).toBe(false);
    });
  },
);
