import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { readEvidenceLedger } from '../../../src/core/evidence/ledger-storage.js';
import { SESSION_LOG_FILE, sessionDir } from '../../../src/core/paths.js';
import { SessionLogEntrySchema } from '../../../src/core/schemas/session-log.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { CONFIRM_QUESTION } from '../../../src/features/workflow/prompt-rows/approval.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { waitForStdinRead } from '../helpers/key-log.js';
import { ptyScreen } from '../helpers/pty-screen.js';
import { forwardTerminalReplies } from '../helpers/terminal-replies.js';
import { createStopContinueFixture } from '../helpers/stop-continue-fixture.js';

const VIEWPORT = { cols: 120, rows: 40 };
const PATIENCE = { timeout: 60_000 };
const DRAFT = 'also fix the typo';
const GATE_TITLE = 'Change a package manifest:';
const NUDGE = '⏎ confirms this write · esc deny';

const TOTAL_FILE = 'src/total.mjs';
const TOTAL_TEST_FILE = 'src/total.test.mjs';
const TOTAL_SOURCE = 'export const total = (a, b) => a + b;\n';
const TOTAL_TEST_SOURCE =
  "import { strict as assert } from 'node:assert';\nimport { test } from 'node:test';\nimport { total } from './total.mjs';\ntest('t', () => assert.equal(total(1, 2), 3));\n";
// The plan lists only the two total files, so this write is one the gate asks about.
const MANIFEST = '{ "name": "total", "dependencies": { "left-pad": "1.3.0" } }\n';
const brief = makeTaskSpec({
  id: 'T001',
  title: 'Add the total helper',
  intent: 'Return the sum of two numbers.',
  criteria: ['C1'],
  suggestedFiles: [TOTAL_FILE, TOTAL_TEST_FILE],
  checks: [{ id: 'T001-K1', kind: 'test', value: TOTAL_TEST_FILE }],
});
const plan = makePlanProposal({
  summary: 'Add a total helper with its test.',
  decisions: [],
  criteria: [{ id: 'C1', text: 'total returns the sum.', checkIds: ['T001-K1'] }],
  tasks: [brief],
});

type Tui = Pick<ReturnType<typeof ptyScreen>, 'screen' | 'until'> &
  Readonly<{ write: (keys: string) => void }>;

function plannerScript(): string {
  return `const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
if (!prompt.includes('# Plan the change')) throw new Error('Unexpected prompt: ' + prompt);
process.stdout.write(${JSON.stringify(JSON.stringify({ result: plan }))});
`;
}

// The call writes its files, names the folder it ran in, and holds until the test ends the hold:
// the gate opens when the call ends.
function implementerScript(callsPath: string, workspacePath: string, hold: string): string {
  return `import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(TOTAL_FILE)}, ${JSON.stringify(TOTAL_SOURCE)});
writeFileSync(${JSON.stringify(TOTAL_TEST_FILE)}, ${JSON.stringify(TOTAL_TEST_SOURCE)});
writeFileSync('package.json', ${JSON.stringify(MANIFEST)});
writeFileSync(${JSON.stringify(workspacePath)}, process.cwd());
appendFileSync(${JSON.stringify(callsPath)}, 'implement\\n');
{ const deadline = Date.now() + 150000; while (existsSync(${JSON.stringify(hold)}) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25)); }
console.log('Implemented');
`;
}

function setup() {
  const target = createStopContinueFixture(() => '');
  const calls = join(target.tmpDir, 'calls.txt');
  const workspace = join(target.tmpDir, 'workspace.txt');
  const hold = join(target.tmpDir, 'hold');
  const plannerPath = join(target.tmpDir, 'planner.mjs');
  const implementerPath = join(target.tmpDir, 'implementer.mjs');
  const offlinePath = join(target.tmpDir, 'offline.mjs');
  writeFileSync(calls, '');
  writeFileSync(hold, '');
  writeFileSync(plannerPath, plannerScript());
  writeFileSync(implementerPath, implementerScript(calls, workspace, hold));
  writeFileSync(offlinePath, "globalThis.fetch = async () => { throw new Error('offline'); };\n");
  const config = loadConfig(target.projectDir).config;
  if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
    throw new Error('The fixture must declare a shell planner and an agent implementer.');
  }
  writeConfig(target.projectDir, {
    ...config,
    planner: { ...config.planner, args: [plannerPath] },
    implementer: { ...config.implementer, args: [implementerPath] },
    workflow: { ...config.workflow, approve: 'none' },
    validation: { ...config.validation, endChecks: false, testCommand: 'node --test' },
  });
  return { target, hold, offlinePath, calls, workspace };
}

type Run = ReturnType<typeof setup>;

const implementerCalls = (run: Run) =>
  readFileSync(run.calls, 'utf8')
    .split('\n')
    .filter((call) => call === 'implement').length;

function sessionRef(run: Run) {
  const sessionId = readActive(run.target.projectDir);
  if (sessionId === null) throw new Error('The run has no active session.');
  return { projectDir: run.target.projectDir, sessionId };
}

function readLog(run: Run) {
  const ref = sessionRef(run);
  const file = join(sessionDir(ref.projectDir, ref.sessionId), SESSION_LOG_FILE);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => SessionLogEntrySchema.parse(JSON.parse(line)));
}

const approvalEvents = (run: Run) =>
  readLog(run).flatMap((entry) =>
    entry.kind === 'event' && entry.type.startsWith('approval_') ? [entry.type] : [],
  );

const queuedTexts = (run: Run) =>
  readLog(run).flatMap((entry) =>
    entry.kind === 'message' && entry.role === 'user' && entry.queueMessageId !== undefined
      ? [entry.text]
      : [],
  );

async function inTui(
  run: Run,
  home: string,
  drive: (tui: Tui) => Promise<void>,
  viewport: Readonly<{ cols: number; rows: number }> = VIEWPORT,
  extraEnv: Readonly<Record<string, string>> = {},
): Promise<void> {
  const { target, offlinePath } = run;
  const env: Readonly<Record<string, string>> = {
    ...safeChildEnvironment(home),
    XDG_STATE_HOME: target.stateHome,
    ...extraEnv,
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
        ...viewport,
        cwd: resolve(import.meta.dirname, '../../..'),
        env,
      },
    },
    async (child) => {
      const exit = Promise.withResolvers<PtyExitEvent>();
      let outcome: PtyExitEvent | undefined;
      const display = ptyScreen(child, viewport);
      const replyListener = forwardTerminalReplies(display.terminal, child);
      const exitListener = child.onExit((event) => {
        outcome = event;
        exit.resolve(event);
      });
      try {
        await drive({
          screen: display.screen,
          until: display.until,
          write: (keys) => child.write(keys),
        });
      } finally {
        if (outcome === undefined) await terminatePtyProcessGroup(child, exit.promise);
        await reapOrphanRunners(target.projectDir);
        replyListener.dispose();
        exitListener.dispose();
        display.dispose();
      }
    },
  );
}

let trustHome: ReturnType<typeof useTrustHome>;

beforeEach(() => {
  trustHome = useTrustHome('gate-over-draft');
});

afterEach(() => {
  trustHome.restore();
});

// BUILD holds while the user types a correction; the gate opens over it when the call ends.
async function gateOverDraft(
  drive: (run: Run, tui: Tui) => Promise<void>,
  viewport: Readonly<{ cols: number; rows: number }> = VIEWPORT,
  extraEnv: Readonly<Record<string, string>> = {},
) {
  const run = setup();
  try {
    await inTui(
      run,
      trustHome.home,
      async (tui) => {
        const { screen, until, write } = tui;
        await until(() => expect(screen()).toContain('Describe your feature'), PATIENCE);
        write('add a total helper');
        await until(() => expect(screen()).toContain('› add a total helper'), PATIENCE);
        write(PTY_SUBMIT_INPUT);
        await vi.waitFor(() => expect(implementerCalls(run)).toBe(1), PATIENCE);
        write(DRAFT);
        await until(() => expect(screen()).toContain(`› ${DRAFT}`), PATIENCE);
        unlinkSync(run.hold);
        await until(() => expect(screen()).toContain(GATE_TITLE), PATIENCE);
        await drive(run, tui);
      },
      viewport,
      extraEnv,
    );
  } finally {
    cleanupTempDir(run.target.tmpDir);
  }
}

async function typeLetters({ screen, until, write }: Tui, typed: string, letters: string) {
  let shown = typed;
  for (const letter of letters) {
    shown += letter;
    write(letter);
    const echo = `› ${shown.trimEnd()}`;
    await until(
      () => expect(screen().includes(echo) ? 'echoed' : screen()).toBe('echoed'),
      PATIENCE,
    );
  }
}

it('keeps the confirm option columns across focus changes and aligns the filtered palette row', async () => {
  await gateOverDraft(async (run, { screen, until, write }) => {
    await until(() => expect(screen()).toContain('tab back to the actions'), PATIENCE);
    for (const _ of DRAFT) write('\x7f');
    await until(() => expect(screen()).toContain('tab/⏎ back to the actions'), PATIENCE);

    write('/palette ');
    await until(() => expect(screen()).toContain('⏎ runs the command'), PATIENCE);
    write(PTY_SUBMIT_INPUT);
    await until(() => expect(screen()).toContain('Type a command…'), PATIENCE);
    write('activity');
    await until(() => expect(screen()).toContain('› activity'), PATIENCE);
    const palette = await until(() => {
      const shown = screen();
      expect(shown).toContain('▌ /activity');
      return shown.split('\n').find((row) => row.includes('/activity') && row.includes('ctrl+o'));
    }, PATIENCE);
    write('\x1b');
    const composerFrame = await until(() => {
      expect(screen()).toContain('tab/⏎ back to the actions');
      return screen();
    }, PATIENCE);

    const labels = ['Confirm with a reason', 'Deny', 'Confirm'];
    const optionColumns = () =>
      labels.map((label) => {
        const row = screen()
          .split('\n')
          .find((line) => line.match(/\b(Confirm with a reason|Confirm|Deny)\b/u)?.[1] === label);
        expect(row, label).toBeDefined();
        return row?.lastIndexOf(label);
      });
    const composerColumns = optionColumns();
    write('\t');
    await until(() => expect(screen()).toContain('↑↓ select · ⏎ confirm'), PATIENCE);
    const gateColumns = optionColumns();
    expect(gateColumns).toEqual(composerColumns);
    expect(new Set(gateColumns).size).toBe(1);
    expect.soft(palette).toContain('/activity  Expand or collapse the last folded rows');
    expect.soft(composerFrame).toContain('r  Confirm with a reason');
    expect.soft(composerFrame).toContain('x  Deny');
    expect(screen()).toContain('▌ y  Confirm');
    write('\t');
    await until(() => expect(screen()).toContain('tab/⏎ back to the actions'), PATIENCE);
    expect(optionColumns()).toEqual(gateColumns);
    expect(screen()).toContain('r  Confirm with a reason');
    expect(approvalEvents(run)).toEqual(['approval_prompted']);
  });
});

it('queues the draft for BUILD on ⏎ and the gate keeps waiting', async () => {
  await gateOverDraft(async (run, { screen, until, write }) => {
    write(PTY_SUBMIT_INPUT);
    await until(() => expect(screen()).toContain('Queued for BUILD'), PATIENCE);
    expect(screen()).toContain(GATE_TITLE);
    expect(readEvidenceLedger(sessionRef(run))?.approvals ?? []).toEqual([]);
  });
});

it('keeps every late letter in the draft and queues the whole sentence', async () => {
  await gateOverDraft(async (run, tui) => {
    await typeLetters(tui, DRAFT, ' in the second helper');
    tui.write(PTY_SUBMIT_INPUT);
    await vi.waitFor(
      () => expect(queuedTexts(run)).toEqual([`${DRAFT} in the second helper`]),
      PATIENCE,
    );
    expect(approvalEvents(run)).not.toContain('approval_rejected');
    expect(existsSync(join(readFileSync(run.workspace, 'utf8'), 'package.json'))).toBe(true);
  });
});

it('opens no reason field for an r in the draft', async () => {
  await gateOverDraft(async (_run, tui) => {
    await typeLetters(tui, DRAFT, ' or drop it');
    expect(tui.screen()).not.toContain(CONFIRM_QUESTION);
  });
});

it('gives the gate the keys on Tab, and y confirms', async () => {
  await gateOverDraft(async (run, { screen, until, write }) => {
    await until(() => expect(screen()).toContain('tab back to the actions'), PATIENCE);
    write('\t');
    await until(() => expect(screen()).toContain('▌ y  Confirm'), PATIENCE);
    write('y');
    await vi.waitFor(() => expect(approvalEvents(run)).toContain('approval_granted'), PATIENCE);
  });
});

// A word is no row letter: the ⏎ of the same read asks for a row in place of taking Confirm.
it('answers no and ⏎ of one read with the nudge and confirms nothing', async () => {
  await gateOverDraft(
    async (run, { screen, until, write }) => {
      await until(() => expect(screen()).toContain('tab back to the actions'), PATIENCE);
      write('\t');
      await until(() => expect(screen()).toContain('▌ y  Confirm'), PATIENCE);
      write('no\r');
      await waitForStdinRead(run.target.projectDir, 'no\r');
      const outcome = () => {
        if (screen().includes(NUDGE)) return 'nudged';
        return approvalEvents(run).includes('approval_granted') ? 'confirmed' : 'open';
      };
      await expect.poll(outcome, PATIENCE).not.toBe('open');
      expect(outcome()).toBe('nudged');
      expect(screen()).toContain('▌ y  Confirm');
      expect(approvalEvents(run)).toEqual(['approval_prompted']);
    },
    VIEWPORT,
    { SPLITBRIEF_DEBUG_KEYS: '1' },
  );
});

// The arrows chose Deny, and a word before ⏎ names no other row.
it('denies on no and ⏎ of one read once ↓ ↓ chose Deny', async () => {
  await gateOverDraft(
    async (run, { screen, until, write }) => {
      await until(() => expect(screen()).toContain('tab back to the actions'), PATIENCE);
      write('\t');
      await until(() => expect(screen()).toContain('▌ y  Confirm'), PATIENCE);
      write('\u001b[B');
      await until(() => expect(screen()).toContain('▌ r  Confirm with a reason'), PATIENCE);
      write('\u001b[B');
      await until(() => expect(screen()).toContain('▌ x  Deny'), PATIENCE);
      write('no\r');
      await waitForStdinRead(run.target.projectDir, 'no\r');
      const outcome = () => {
        if (screen().includes(NUDGE)) return 'nudged';
        const events = approvalEvents(run);
        if (events.includes('approval_granted')) return 'confirmed';
        return events.includes('approval_rejected') ? 'denied' : 'open';
      };
      await expect.poll(outcome, PATIENCE).not.toBe('open');
      expect(outcome()).toBe('denied');
      expect(approvalEvents(run)).not.toContain('approval_granted');
    },
    VIEWPORT,
    { SPLITBRIEF_DEBUG_KEYS: '1' },
  );
});

it('names tab and ⏎ once the draft is deleted, and ⏎ gives the prompt the keys', async () => {
  await gateOverDraft(async (_run, { screen, until, write }) => {
    await until(() => expect(screen()).toContain('tab back to the actions'), PATIENCE);
    for (const _ of DRAFT) write('\x7f');
    await until(() => expect(screen().includes(`› ${DRAFT}`)).toBe(false), PATIENCE);
    await until(() => expect(screen()).toContain('tab/⏎ back to the actions'), PATIENCE);
    write(PTY_SUBMIT_INPUT);
    await until(() => expect(screen()).toContain('▌ y  Confirm'), PATIENCE);
  });
});

it('keeps tab back to the actions at 60 columns', async () => {
  await gateOverDraft(
    async (_run, { screen, until }) => {
      await until(
        () => expect(screen()).toContain('⏎ queues the correction · tab back to the actions'),
        PATIENCE,
      );
    },
    { cols: 60, rows: 40 },
  );
});

it('names the command for a slash draft over the prompt, and ⏎ runs it', async () => {
  await gateOverDraft(async (run, { screen, until, write }) => {
    await until(() => expect(screen()).toContain('tab back to the actions'), PATIENCE);
    for (const _ of DRAFT) write('\x7f');
    await until(() => expect(screen().includes(`› ${DRAFT}`)).toBe(false), PATIENCE);

    write('/help');
    await until(() => expect(screen()).toContain('› /help'), PATIENCE);
    write(' ');
    await until(
      () => expect(screen()).toContain('⏎ runs the command · tab back to the actions'),
      PATIENCE,
    );

    write(PTY_SUBMIT_INPUT);
    await until(() => expect(screen()).toContain('Help · commands & shortcuts'), PATIENCE);
    write('\x1b');
    await until(() => expect(screen()).toContain(GATE_TITLE), PATIENCE);
    await until(() => expect(screen()).toContain('tab/⏎ back to the actions'), PATIENCE);

    expect(screen()).toContain('Deny');
    expect(approvalEvents(run)).toEqual(['approval_prompted']);
  });
});
