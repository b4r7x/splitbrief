import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { writeFakeCli } from '#testing/helpers/command-shim.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { configPath, readConfigDocument } from '../../../src/core/config/load/document.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import { SPLITBRIEF_DIR } from '../../../src/core/paths.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { makeRecoveryIssue } from '#testing/helpers/factories/recovery.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { RUN_CREW } from '#testing/helpers/factories/workflow-state.js';
import { createInitialState } from '../../../src/core/state/machine.js';
import type { PtyExitEvent, PtyProcess } from '../../integration/cli/pty/capability.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import {
  applyRun,
  cli,
  createStopContinueFixture,
  findMarker,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

const ROOT = resolve(import.meta.dirname, '../../..');
const VIEWPORT = { cols: 80, rows: 25 };
const FEATURE = 'Add a greeting to the workspace';
const SESSION = 'interrupted-workspace-run';
const WORKSPACE_CAUSE = 'The project links workspace packages through node_modules.';
let fixture: StopContinueFixture;
let environment: Readonly<Record<string, string>>;
let offlinePath: string;

beforeEach(async () => {
  fixture = createStopContinueFixture(
    () => `
    import { mkdirSync, writeFileSync } from 'node:fs';
    import { buffer } from 'node:stream/consumers';
    await buffer(process.stdin);
    mkdirSync('src', { recursive: true });
    writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
    writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
  `,
  );
  const { projectDir, tmpDir } = fixture;
  createTestGitRepo(projectDir, {
    '.gitignore': 'node_modules/\n.splitbrief/\n',
    'package.json': '{"private":true,"workspaces":["packages/*"]}\n',
    'packages/greeting/package.json': '{"name":"greeting","version":"1.0.0"}\n',
    'tools/planner.mjs': readFileSync(join(projectDir, 'tools/planner.mjs')),
    'tools/implementer.mjs': readFileSync(join(projectDir, 'tools/implementer.mjs')),
  });
  const home = join(tmpDir, 'home');
  const bin = join(tmpDir, 'bin');
  mkdirSync(home);
  mkdirSync(bin);
  for (const tool of Object.values(CLI_TOOL_CATALOG)) {
    writeFakeCli(bin, tool.command, 'exit 1');
  }
  environment = safeChildEnvironment(home, [bin]);
  const initial = loadConfig(projectDir).config;
  const config = {
    ...initial,
    planner: { ...initial.planner, command: process.execPath },
    implementer: { ...initial.implementer, command: process.execPath },
  };
  writeConfig(projectDir, config);
  await trustDeclaredRunners({
    projectDir,
    config,
    pathEnv: environment.PATH ?? '',
    stateDir: join(home, SPLITBRIEF_DIR, 'trust'),
  });
  offlinePath = join(tmpDir, 'offline.mjs');
  writeFileSync(
    offlinePath,
    "globalThis.fetch = async () => { throw new Error('Replay is offline'); };\n",
  );
  for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'PATH'] as const) {
    vi.stubEnv(key, environment[key]);
  }
  vi.stubEnv('NODE_OPTIONS', `--import=${offlinePath}`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDir(fixture.tmpDir);
});

function configuredChoice() {
  return readConfigDocument(fixture.projectDir).document.getIn(['workflow', 'isolation']);
}

it.each([
  ['start --plain', ['start', FEATURE], false, 'stderr'],
  ['start --json', ['start', FEATURE], true, 'stderr'],
  ['continue --plain', ['continue', SESSION], false, 'stderr'],
  ['continue --json', ['continue', SESSION], true, 'stderr'],
  ['spec', ['spec', FEATURE], false, 'stdout'],
  ['review', ['review'], false, 'stdout'],
] as const)(
  'headless %s leaves isolation unset and reports the blocker',
  async (_name, args, json, channel) => {
    if (args[0] === 'continue') {
      saveState(
        { projectDir: fixture.projectDir, sessionId: SESSION },
        createInitialState(FEATURE),
      );
    }
    if (args[0] === 'review')
      writeFileSync(join(fixture.projectDir, 'init.txt'), 'Changed in checkout\n');
    const config = configPath(fixture.projectDir);
    const before = readFileSync(config, 'utf8');
    const result = await cli(fixture, args, { json, timeoutMs: 30_000 });
    expect(result.exitCode, result.stdout + result.stderr).toBe(1);
    expect(result[channel]).toContain(WORKSPACE_CAUSE);
    expect(result[channel]).toContain('workflow.isolation: none');
    expect(result[channel]).toContain('workflow.isolation: worktree');
    expect(result.stdout + result.stderr).not.toMatch(/alt\+[cw]/u);
    if (json && args[0] === 'start') {
      expect(JSON.parse(result.stdout.split('\n')[0] ?? '')).toMatchObject({
        type: 'readiness_report',
        report: { status: 'blocked' },
      });
    } else if (channel === 'stderr') {
      expect(result.stdout).not.toContain(WORKSPACE_CAUSE);
    }
    expect(configuredChoice()).toBeUndefined();
    expect(readFileSync(config, 'utf8')).toBe(before);
  },
);

async function withTerminal(
  args: string[],
  read: (input: {
    child: PtyProcess;
    screen: () => string;
    until: ReturnType<typeof ptyScreen>['until'];
    output: () => string;
    exited: Promise<PtyExitEvent>;
  }) => Promise<void>,
  viewport = VIEWPORT,
) {
  return runWithPtyChild(
    {
      requirement: process.env.SPLITBRIEF_REQUIRE_PTY === '1' ? 'required' : 'optional',
      argv: [
        '--import',
        offlinePath,
        'dist/cli.js',
        ...args,
        '--project',
        fixture.projectDir,
        '--allow-repo-runners',
      ],
      spawnOptions: {
        name: 'xterm-256color',
        ...viewport,
        cwd: ROOT,
        env: { ...environment, XDG_STATE_HOME: fixture.stateHome },
      },
    },
    async (child) => {
      const display = ptyScreen(child, viewport);
      const { screen } = display;
      const exited = Promise.withResolvers<PtyExitEvent>();
      let didExit = false;
      let output = '';
      const dataListener = child.onData((data) => {
        output += data;
      });
      const exitListener = child.onExit((event) => {
        didExit = true;
        exited.resolve(event);
      });
      try {
        await read({
          child,
          screen,
          until: display.until,
          output: () => output,
          exited: exited.promise,
        });
        if (!didExit) {
          child.write('/quit');
          await display.until(() => expect(screen()).toContain('/quit'), { timeout: 1_000 });
          child.write(PTY_SUBMIT_INPUT);
          await expect.poll(() => didExit, { timeout: 10_000 }).toBe(true);
        }
        expect(await exited.promise).toMatchObject({ exitCode: 0 });
      } finally {
        try {
          if (!didExit) await terminatePtyProcessGroup(child, exited.promise);
        } finally {
          dataListener.dispose();
          exitListener.dispose();
          display.dispose();
        }
      }
    },
  );
}

it.for([
  ['none', 'alt+c use your checkout', '\x1bc'],
  ['worktree', 'alt+w keep the worktree', '\x1bw'],
] as const)(
  'a workspace user presses one key to use %s',
  { timeout: 90_000 },
  async ([choice, shownKey, key], context) => {
    let completedSession: string | undefined;
    const result = await withTerminal(
      ['start', FEATURE],
      async ({ child, screen, until, output, exited }) => {
        await Promise.race([
          until(() => expect(screen()).toContain('use your checkout'), { timeout: 30_000 }),
          exited.then(({ exitCode }) => {
            throw new Error(
              `Terminal exited with ${exitCode} before showing the choice.\n${output()}`,
            );
          }),
        ]);
        expect(screen()).toContain(shownKey);
        expect(screen()).toContain('The project links workspace packages');
        expect(configuredChoice()).toBeUndefined();
        expect(existsSync(fixture.markerPath)).toBe(false);
        child.write(key);
        await until(() => expect(screen()).not.toContain(shownKey), { timeout: 30_000 });
        expect(configuredChoice(), screen()).toBe(choice);
        await vi.waitFor(
          () => {
            const root = sessionsRoot(fixture.projectDir);
            expect(existsSync(root), screen()).toBe(true);
            const session = readdirSync(root)[0];
            if (session === undefined) throw new Error('Waiting for the prepared run.');
            const state = readState(fixture, session);
            expect(state.phase, screen()).toBe('complete');
            expect(state.reviewStatus, screen()).toBe('passed');
            expect(state.workspace?.kind).toBe(choice === 'none' ? 'checkout' : 'worktree');
            completedSession = session;
          },
          { timeout: 40_000 },
        );
        if (choice === 'none') {
          expect(readFileSync(fixture.greetPath, 'utf8')).toBe(GREET_SOURCE);
          await until(() => expect(screen()).toContain('Complete'), { timeout: 1_000 });
          expect(screen()).not.toContain('Ready to apply');
        } else {
          await until(() => expect(screen()).toContain('Ready to apply'), { timeout: 10_000 });
          expect(findMarker(fixture.isolationTreesDir)).not.toBeNull();
          expect(existsSync(fixture.greetPath)).toBe(false);
        }
      },
    );
    if (result) context.skip(result.reason);

    if (choice === 'worktree' && completedSession !== undefined) {
      const applied = await applyRun(fixture, completedSession);
      expect(applied.exitCode, applied.stderr).toBe(0);
      expect(readFileSync(fixture.greetPath, 'utf8')).toBe(GREET_SOURCE);
    }
    const reopened = await cli(fixture, ['doctor'], { json: true, timeoutMs: 30_000 });
    const checks = JSON.parse(reopened.stdout).report.checks;
    const isolation = checks.find(
      (check: { id: string }) => check.id === 'isolation.workspace-links',
    );
    if (choice === 'none') expect(isolation).toBeUndefined();
    else expect(isolation).toMatchObject({ severity: 'warning' });
    expect(configuredChoice()).toBe(choice);
  },
);

const REPAIR_OFFER = /alt\+c (?:use your )?checkout · alt\+w (?:keep the )?worktree/u;
const CHECKOUT_KEY = '\x1bc';

it('a workspace user on a 60-column Home opens the cut repair note with ctrl+d', {
  timeout: 90_000,
}, async (context) => {
  const result = await withTerminal(
    ['start', FEATURE],
    async ({ child, screen, until, output, exited }) => {
      await Promise.race([
        until(() => expect(screen()).toMatch(REPAIR_OFFER), { timeout: 30_000 }),
        exited.then(({ exitCode }) => {
          throw new Error(
            `Terminal exited with ${exitCode} before showing the choice.\n${output()}`,
          );
        }),
      ]);
      expect(screen()).toContain('The project links workspace packages');
      expect(screen()).toMatch(/… \d+ more lines/u);
      expect(screen()).toContain('alt+c checkout · alt+w worktree · ctrl+d details');
      child.write('\x04');
      await until(() => expect(screen()).toContain('Tool preparation · Details'), {
        timeout: 1_000,
      });
      await until(() => expect(screen()).toContain('workflow.isolation: worktree'), {
        timeout: 1_000,
      });
      child.write('\x1b');
      await until(() => expect(screen()).not.toContain('Tool preparation · Details'), {
        timeout: 1_000,
      });
      expect(screen()).toContain('ctrl+d details');
      expect(configuredChoice()).toBeUndefined();
    },
    { cols: 60, rows: 18 },
  );
  if (result) context.skip(result.reason);
});

it('a workspace user in a 60-column first-run Setup opens the cut repair note with ctrl+d', {
  timeout: 90_000,
}, async (context) => {
  unlinkSync(configPath(fixture.projectDir));
  const home = join(fixture.tmpDir, 'home');
  mkdirSync(join(home, '.claude'));
  writeFileSync(join(home, '.claude', '.credentials.json'), '{"fixture":true}\n');
  const claude = CLI_TOOL_CATALOG['claude-code'];
  writeFakeCli(
    join(fixture.tmpDir, 'bin'),
    claude.command,
    `case "$1" in
  --version) echo "claude ${claude.compatibility.testedVersion}" ;;
  auth) echo '{"loggedIn":true}' ;;
  *) echo 'Claude Code fixture' ;;
esac
`,
  );
  const result = await withTerminal(
    ['start', FEATURE],
    async ({ child, screen, until, output, exited }) => {
      await Promise.race([
        until(() => expect(screen()).toContain('Set up your crew'), { timeout: 30_000 }),
        exited.then(({ exitCode }) => {
          throw new Error(`Terminal exited with ${exitCode} before Setup.\n${output()}`);
        }),
      ]);
      child.write('\x1b[F');
      await until(() => expect(screen()).toContain('▌ Continue'), { timeout: 1_000 });
      child.write('\r');
      await until(() => expect(screen()).toMatch(REPAIR_OFFER), { timeout: 30_000 });
      expect(screen()).toContain('The project links workspace packages');
      expect(screen()).toContain('alt+c checkout · alt+w worktree · ctrl+d details');
      child.write('\x04');
      await until(() => expect(screen()).toContain('Tool preparation · Details'), {
        timeout: 1_000,
      });
      await until(() => expect(screen()).toContain('workflow.isolation: worktree'), {
        timeout: 1_000,
      });
      child.write('\x1b');
      await until(() => expect(screen()).not.toContain('Tool preparation · Details'), {
        timeout: 1_000,
      });
      expect(screen()).toContain('ctrl+d details');
      expect(configuredChoice()).toBeUndefined();
      child.write('\x1b');
      await until(() => expect(screen()).toContain('esc quit'), { timeout: 1_000 });
      child.write('\x1b');
      await exited;
    },
    { cols: 60, rows: 18 },
  );
  if (result) context.skip(result.reason);
});

it.for([
  'preserves another operator’s isolation choice',
  'keeps both choices visible with a queued message',
  'retires both choices when the run ends',
] as const)('a blocked CLI continuation %s', { timeout: 90_000 }, async (scenario, context) => {
  const ref = { projectDir: fixture.projectDir, sessionId: SESSION };
  const state = createInitialState(FEATURE, new Date('2026-08-04T00:00:00Z'));
  saveState(ref, {
    ...state,
    phase: 'planning',
    ...(scenario === 'keeps both choices visible with a queued message' && {
      messageQueue: [
        {
          id: 'follow-up',
          text: 'Keep the greeting short',
          displayText: 'Keep the greeting short',
          queuedAt: state.startedAt,
          phase: 'planning',
          deliveredViaNative: false,
          nativeDeliveryState: 'pending',
          images: [],
          attachedInputs: [],
        },
      ],
    }),
  });

  const result = await withTerminal(
    ['continue', SESSION],
    async ({ child, screen, until }) => {
      await until(() => expect(screen()).toMatch(REPAIR_OFFER), { timeout: 30_000 });
      if (scenario === 'preserves another operator’s isolation choice') {
        const { document } = readConfigDocument(fixture.projectDir);
        document.setIn(['workflow', 'isolation'], 'staged-copy');
        writeFileSync(configPath(fixture.projectDir), document.toString());
        child.write(CHECKOUT_KEY);
        await until(() => expect(screen()).not.toMatch(/alt\+[cw]/u), { timeout: 1_000 });
        expect(configuredChoice()).toBe('staged-copy');
      } else if (scenario === 'keeps both choices visible with a queued message') {
        expect(screen()).toMatch(REPAIR_OFFER);
        expect(screen()).not.toContain('1 queued');
        expect(screen()).toContain('ctrl+d details');
        child.write('\x04');
        await until(() => expect(screen()).toContain('Tool preparation · Details'), {
          timeout: 1_000,
        });
        await until(() => expect(screen()).toContain('workflow.isolation: worktree'), {
          timeout: 1_000,
        });
        child.write('\x1b');
        await until(() => expect(screen()).toMatch(REPAIR_OFFER), { timeout: 1_000 });
      } else {
        saveState(ref, {
          ...state,
          phase: 'planning',
          closed: { as: 'ended', at: '2026-08-04T00:00:00.000Z' },
        });
        await until(() => expect(screen()).not.toMatch(/alt\+[cw]/u), { timeout: 1_000 });
        child.write(CHECKOUT_KEY);
      }
    },
    { cols: 60, rows: 25 },
  );
  if (result) context.skip(result.reason);
  if (scenario === 'retires both choices when the run ends') {
    expect(configuredChoice()).toBeUndefined();
  }
});

it.for(['retry'] as const)(
  'a recovery continuation reads the updated runner after isolation repair (%s)',
  { timeout: 90_000 },
  async (action, context) => {
    const ref = { projectDir: fixture.projectDir, sessionId: SESSION };
    saveState(ref, {
      ...createInitialState(FEATURE),
      ...RUN_CREW,
      phase: 'implementing',
      tasks: [makeTask({ id: 'T001' })],
      pendingRecovery: makeRecoveryIssue(),
    });
    const result = await withTerminal(
      ['continue', SESSION, '--action', action],
      async ({ child, screen, until }) => {
        await until(() => expect(screen()).toContain('alt+c use your checkout'), {
          timeout: 30_000,
        });
        const { document } = readConfigDocument(fixture.projectDir);
        document.setIn(['planner', 'command'], 'missing-updated-plan');
        writeFileSync(configPath(fixture.projectDir), document.toString());
        child.write(CHECKOUT_KEY);
        await until(() => expect(screen()).toContain('Config changed on disk.'), {
          timeout: 1_000,
        });
        child.write(CHECKOUT_KEY);
        await until(() => expect(screen()).toContain('PLAN could not start'), { timeout: 10_000 });
        expect(configuredChoice()).toBe('none');
        expect(readState(fixture, SESSION).feature).toBe(FEATURE);
      },
    );
    if (result) context.skip(result.reason);
  },
);

it('stops an oversized brief at the saved budget when recovery replaces --implementer', {
  timeout: 90_000,
}, async (context) => {
  const { projectDir, tmpDir } = fixture;
  const credentials = join(tmpDir, 'home', '.claude');
  mkdirSync(credentials);
  writeFileSync(join(credentials, '.credentials.json'), '{"fixture":true}\n');
  const buildCall = join(tmpDir, 'build-called');
  writeFakeCli(
    join(tmpDir, 'bin'),
    'claude',
    `
    case "$1" in
      --version) echo 'claude ${CLI_TOOL_CATALOG['claude-code'].compatibility.testedVersion}'; exit 0 ;;
      --help) echo 'Claude Code fixture'; exit 0 ;;
      auth) echo '{"loggedIn":true}'; exit 0 ;;
    esac
    cat > /dev/null
    touch "${buildCall}"
    exit 1
  `,
  );
  saveState(
    { projectDir, sessionId: SESSION },
    {
      ...createInitialState(FEATURE),
      ...RUN_CREW,
      phase: 'implementing',
      tasks: [
        makeTask({
          description: 'Keep this exact sentence in the implementation brief. '.repeat(400),
        }),
      ],
      pendingRecovery: makeRecoveryIssue({
        reason: 'runner-usage-limit',
        seat: 'build',
        selectedImplementerProfile: 'default',
        availableActions: ['retry-same-worker', 'switch-seat', 'end-run'],
        recommendedAction: 'switch-seat',
        switchSeat: { seat: 'build', candidates: [{ tool: 'claude-code' }] },
      }),
    },
  );
  const result = await withTerminal(
    ['continue', SESSION, '--implementer', 'codex', '--action', 'switch-seat:claude-code'],
    async ({ child, screen, until }) => {
      await until(() => expect(screen()).toContain('alt+c use your checkout'), { timeout: 30_000 });
      const budget = 1024;
      const { document } = readConfigDocument(projectDir);
      expect(document.getIn(['implementer', 'kind'])).toBe('agent');
      expect(readState(fixture, SESSION).pendingRecovery?.reason).toBe('runner-usage-limit');
      document.set('implementer', { kind: 'cli', tool: 'claude-code', context_length: budget });
      writeFileSync(configPath(projectDir), document.toString());
      child.write(CHECKOUT_KEY);
      await until(() => expect(screen()).toContain('Config changed on disk.'), { timeout: 1_000 });
      child.write(CHECKOUT_KEY);
      await vi.waitFor(
        () => {
          expect(existsSync(buildCall), screen()).toBe(false);
          expect(readState(fixture, SESSION).pendingRecovery, screen()).toMatchObject({
            reason: 'context-overflow',
            taskId: 'T001',
            facts: { availableTokens: budget },
          });
        },
        { timeout: 20_000 },
      );
      await until(
        () =>
          expect(screen()).toContain('Seat down · T001 does not fit a capable implementer context'),
        { timeout: 1_000 },
      );
    },
  );
  if (result) context.skip(result.reason);
});
