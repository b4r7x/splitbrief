import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import XtermHeadless from '@xterm/headless';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { sessionsRoot, SPLITBRIEF_DIR } from '../../../src/core/paths.js';
import { CLI_TOOL_CATALOG } from '../../../src/core/runners/cli-tool/catalog.js';
import { readSessionDraft } from '../../../src/core/sessions/draft.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../src/lib/terminal/typeahead-grace.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import {
  cli,
  createStopContinueFixture,
  escapingImplementerScript,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';
import { wholeFrames } from '../helpers/whole-frames.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const VIEWPORT = { cols: 100, rows: 30 };
const DRAFT = 'keep the scanner screen as it is';
const DRAFT_ROW = new RegExp(`^ *│ › ${DRAFT} +│ *$`, 'mu');
const HISTORY_ENTRY = 'an earlier prompt';
let fixture: StopContinueFixture | undefined;

afterEach(() => {
  if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
  fixture = undefined;
});

describe('e2e: a command taken from the palette over a typed run draft', {
  timeout: 180_000,
}, () => {
  it.for([
    {
      title: 'keeps the text typed after /crew under the draft',
      command: 'crew',
      typed: 'plan now',
      erased: false,
      kept: `${DRAFT}\n/crew plan now`,
    },
    {
      title: 'keeps only the draft behind a /steer edited back to its prefill',
      command: 'steer',
      typed: 'x',
      erased: true,
      kept: DRAFT,
    },
    {
      title: 'offers no /usage row and refuses /usage in the composer',
      command: 'usage',
    },
    {
      title: 'edits a draft then opens Commands without losing it',
      command: 'edit-draft',
    },
    {
      title: 'restores a draft after Ctrl+K at the end of recalled history',
      command: 'restore-draft',
    },
  ] as const)('$title', async (step, context) => {
    fixture = createStopContinueFixture(escapingImplementerScript);
    const target = fixture;
    if (step.command === 'usage') {
      const { config } = loadConfig(target.projectDir);
      writeConfig(target.projectDir, {
        ...config,
        palette: {
          customActions: [{ id: 'retired', label: 'Retired billing action', command: '/usage' }],
        },
      });
    }
    const halted = await cli(target, ['start', 'smoke']);
    expect(halted.exitCode, halted.stderr).toBe(1);
    const [sessionId = ''] = readdirSync(sessionsRoot(target.projectDir));
    const ref = { projectDir: target.projectDir, sessionId };

    const home = join(target.tmpDir, 'home');
    const binDir = join(target.tmpDir, 'bin');
    mkdirSync(home);
    mkdirSync(binDir);
    if (step.command === 'restore-draft') {
      mkdirSync(join(home, SPLITBRIEF_DIR));
      writeFileSync(join(home, SPLITBRIEF_DIR, 'history'), `${HISTORY_ENTRY}\n`);
    }
    for (const tool of Object.values(CLI_TOOL_CATALOG)) {
      writeFakeNodeCli(binDir, tool.command, 'process.exit(1);');
    }
    const offlinePath = join(target.tmpDir, 'offline.mjs');
    writeFileSync(
      offlinePath,
      "globalThis.fetch = async () => { throw new Error('Offline palette run draft E2E'); };\n",
    );
    const result = await runWithPtyChild(
      {
        requirement: process.env.SPLITBRIEF_REQUIRE_PTY === '1' ? 'required' : 'optional',
        argv: [
          '--import',
          'tsx',
          '--import',
          offlinePath,
          'src/cli.ts',
          '--project',
          target.projectDir,
        ],
        spawnOptions: {
          name: 'xterm-256color',
          ...VIEWPORT,
          cwd: REPO_ROOT,
          env: { ...safeChildEnvironment(home, [binDir]), XDG_STATE_HOME: target.stateHome },
        },
      },
      async (child) => {
        const terminal = new XtermHeadless.Terminal({
          ...VIEWPORT,
          allowProposedApi: true,
          logLevel: 'off',
        });
        const exited = Promise.withResolvers<PtyExitEvent>();
        let didExit = false;
        const text = () =>
          Array.from(
            { length: VIEWPORT.rows },
            (_, row) =>
              terminal.buffer.active
                .getLine(terminal.buffer.active.viewportY + row)
                ?.translateToString(true) ?? '',
          ).join('\n');
        const shows = (expected: string | RegExp, timeout = 10_000) =>
          vi.waitFor(
            () =>
              typeof expected === 'string'
                ? expect(text()).toContain(expected)
                : expect(text()).toMatch(expected),
            { timeout },
          );
        const openRun = async () => {
          child.write('/sessions');
          await shows('Browse past sessions');
          await delay(PROMPT_TYPEAHEAD_GRACE_MS);
          child.write('\r');
          await shows('Sessions · 1');
          await delay(PROMPT_TYPEAHEAD_GRACE_MS);
          child.write('\r');
          await shows('Needs you');
          await delay(PROMPT_TYPEAHEAD_GRACE_MS);
        };
        const frames = wholeFrames((data) => terminal.write(data));
        const dataListener = child.onData(frames.feed);
        const exitListener = child.onExit((event) => {
          frames.flush();
          didExit = true;
          exited.resolve(event);
        });
        try {
          await shows('Describe your feature', 30_000);
          await delay(PROMPT_TYPEAHEAD_GRACE_MS);
          await openRun();

          await shows('Type a correction…');
          if (step.command === 'edit-draft') {
            child.write(`${DRAFT}x`);
            await shows(`› ${DRAFT}x`);
            child.write('\x1b[D');
            await shows(`› ${DRAFT} x`);
            child.write('\x0b');
            await shows(DRAFT_ROW);

            child.write('\x10');
            await shows('Type a command…');
            child.write('\x1b');
            await shows(DRAFT_ROW);
            return;
          }
          if (step.command === 'restore-draft') {
            child.write(DRAFT);
            await shows(DRAFT_ROW);
            child.write('\x1b[A');
            await shows('› /sessions');
            child.write('\x1b[A');
            await shows(`› ${HISTORY_ENTRY}`);
            child.write('\x0b\x1b[B');
            await shows('› /sessions');
            child.write('\x1b[B');
            await shows(DRAFT_ROW);
            return;
          }
          if (step.command === 'usage') {
            child.write('\x10');
            await shows('Type a command…');
            for (const query of ['brws', 'bps', 'brpa']) {
              child.write(query);
              await shows(new RegExp(`${query}[▏|]`, 'u'));
              expect.soft(text(), query).toContain('Browse past sessions');
              child.write('\x7f'.repeat(query.length));
              await shows('Type a command…');
            }
            child.write('usage');
            await shows(/usage[▏|]/u);
            expect.soft(text()).toContain('No matching commands');
            expect.soft(text()).not.toMatch(/▌\s+\/usage\b/u);
            child.write('\x7f'.repeat('usage'.length));
            await shows('Type a command…');
            child.write('Retired billing action');
            await shows(/Retired billing action[▏|]/u);
            expect.soft(text()).toContain('No matching commands');
            child.write('\x1b');
            await shows('Type a correction…');

            child.write('/usage');
            await shows(/› \/usage/u);
            child.write('\r');
            await shows(/Unknown command: \/usage|Usage details/u);
            expect(text()).toContain('Unknown command: /usage');
            return;
          }
          child.write(DRAFT);
          await shows(`› ${DRAFT}`);
          child.write('\x10');
          await shows('Type a command…');
          child.write(step.command);
          await shows(`▌ /${step.command}`);
          child.write('\r');
          await shows(`› /${step.command} `);
          expect(text()).not.toContain(DRAFT);
          child.write(step.typed);
          await shows(`› /${step.command} ${step.typed}`);
          if (step.erased) {
            for (let i = 0; i < step.typed.length; i++) child.write('\x7f');
            await vi.waitFor(() => expect(text()).not.toContain(`/${step.command} ${step.typed}`));
            await shows(`› /${step.command} `);
          }

          child.write('\x1b');
          await shows('Recent sessions');
          expect(readSessionDraft(ref)).toEqual({
            version: 1,
            parts: [{ kind: 'text', text: step.kept }],
          });

          await openRun();
          await shows(DRAFT);
          if (step.erased) expect(text()).not.toContain(`/${step.command}`);
          else await shows(`/${step.command} ${step.typed}`);
        } finally {
          try {
            if (!didExit) await terminatePtyProcessGroup(child, exited.promise);
          } finally {
            dataListener.dispose();
            exitListener.dispose();
            terminal.dispose();
          }
        }
      },
    );
    if (result) context.skip(result.reason);
  });
});
