import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { writeConfig } from './config-io.js';
import { saveState } from './state-ops.js';
import { sessionDir } from '../../src/core/paths.js';
import { createSnapshot } from '../../src/engine/snapshots/create.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../src/lib/terminal/typeahead-grace.js';
import { shellQuoteArg } from '../../src/utils/shell-quote.js';
import { ptyScreen } from '../e2e/helpers/pty-screen.js';
import type { PtyExitEvent } from '../integration/cli/pty/capability.js';
import { terminatePtyProcessGroup } from '../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../integration/cli/pty/run.js';
import { makeConfig } from './factories/config.js';
import { makeWorkflowState } from './factories/workflow-state.js';
import { cleanupTempDir, createTempDir } from './temp-dir.js';

interface ShowDiffEditorOptions {
  /**
   * `less` stands for the pager Show diff falls back to: the run sets no editor. `more` is a
   * `PAGER` that prints the patch on the shell screen.
   */
  readonly editor: 'cursor' | 'open' | 'mg' | 'less' | 'more';
  readonly exitCode: number;
  readonly fullscreen: boolean;
  readonly viewport: { readonly cols: number; readonly rows: number };
}

const WAIT = { timeout: 30_000 };
/**
 * The OSC the preload writes around the redraw: first the count of resize listeners it will reach,
 * then `done`. Ink repaints inside the `resize` emit, so that repaint comes between the two.
 */
const REDRAW_MARK = 5379;

export async function mountShowDiffEditor(options: ShowDiffEditorOptions) {
  const pager = options.editor === 'less' || options.editor === 'more';
  const gui = options.editor === 'cursor' || options.editor === 'open';
  const dir = createTempDir('show-diff-editor');
  try {
    const fixture = await createFixture(dir, options);
    const { VISUAL: _visual, ...environment } = safeChildEnvironment(fixture.home, [
      fixture.binDir,
    ]);
    const result = await runWithPtyChild(
      {
        requirement: 'required',
        argv: [
          '--import',
          'tsx',
          '--import',
          fixture.offlinePath,
          'src/cli.ts',
          '--project',
          fixture.projectDir,
          ...(options.fullscreen ? [] : ['--no-fullscreen']),
        ],
        spawnOptions: {
          name: 'xterm-256color',
          ...options.viewport,
          cwd: fileURLToPath(new URL('../../', import.meta.url)),
          env: {
            ...environment,
            XDG_STATE_HOME: join(dir, 'state'),
            ...(options.editor === 'more' && { PAGER: 'more' }),
            ...(!pager && {
              VISUAL: `${shellQuoteArg(fixture.editorPath)} ${fixture.editorArgs.join(' ')}`,
            }),
          },
        },
      },
      async (child) => {
        const display = ptyScreen(child, options.viewport);
        const { terminal, screen } = display;
        const frames: string[] = [];
        display.onFrame((frame) => frames.push(frame));
        let redrawListeners: number | undefined;
        let redrawDone = false;
        let repainted = false;
        terminal.parser.registerOscHandler(REDRAW_MARK, (data) => {
          if (data === 'done') redrawDone = true;
          else redrawListeners = Number(data);
          return true;
        });
        terminal.parser.registerCsiHandler({ prefix: '?', final: 'l' }, (params) => {
          if (redrawListeners !== undefined && params[0] === 2026) repainted = true;
          return false;
        });
        const exited = Promise.withResolvers<PtyExitEvent>();
        let didExit = false;
        let rawIo = '';
        const dataListener = child.onData((data) => {
          rawIo += data;
        });
        const exitListener = child.onExit((event) => {
          didExit = true;
          exited.resolve(event);
        });
        const waitForText = (text: string) =>
          display.until(() => {
            if (!screen().includes(text)) throw new Error(`Show diff did not reach ${text}`);
          }, WAIT);
        const release = () => writeFileSync(fixture.releasePath, 'close');
        // A pager quits on a key it reads from the terminal, like `less`.
        const quit = () => (pager ? child.write('q') : release());
        let disposal: Promise<void> | undefined;
        return {
          ...fixture,
          child,
          terminal,
          frames,
          screen,
          waitForText,
          waitForRedraw: async () => {
            await display.until(() => {
              if (!redrawDone) throw new Error('The editor redraw did not run');
              // A GUI editor leaves the TUI on screen, and the TUI repaints for the resize after
              // the first mark. A terminal editor holds the TUI's output, so nothing follows it.
              if (gui && !repainted) throw new Error('The TUI did not repaint after the redraw');
            }, WAIT);
            if (redrawListeners === 0) {
              throw new Error('The editor redraw had no terminal listeners');
            }
          },
          rawIo: () => rawIo,
          didExit: () => didExit,
          exited: exited.promise,
          quit,
          openDiff: async () => {
            await waitForText('Describe your feature');
            child.write('/sessions');
            await waitForText('/sessions');
            await delay(PROMPT_TYPEAHEAD_GRACE_MS);
            child.write('\r');
            await waitForText('Sessions · 1');
            await delay(PROMPT_TYPEAHEAD_GRACE_MS);
            child.write('\r');
            await waitForText('Ready to apply');
            child.write('\x1b[B');
            await delay(PROMPT_TYPEAHEAD_GRACE_MS);
            const openingAt = rawIo.length;
            child.write('\r');
            return openingAt;
          },
          unmount: () => {
            disposal ??= (async () => {
              release();
              try {
                await terminatePtyProcessGroup(child, exited.promise);
              } finally {
                dataListener.dispose();
                exitListener.dispose();
                display.dispose();
                cleanupTempDir(dir);
              }
            })();
            return disposal;
          },
        };
      },
    );
    if ('status' in result) throw new Error(result.reason);
    return result;
  } catch (error) {
    cleanupTempDir(dir);
    throw error;
  }
}

async function createFixture(dir: string, options: ShowDiffEditorOptions) {
  const projectDir = join(dir, 'project');
  const workspace = join(dir, 'workspace');
  const home = join(dir, 'home');
  const binDir = join(dir, 'bin');
  const startedPath = join(dir, 'editor-started');
  const releasePath = join(dir, 'editor-release');
  const guiStartedPath = join(dir, 'gui-editor-started');
  const sessionId = '2026-10-13-show-diff';
  for (const path of [projectDir, workspace, home, binDir]) mkdirSync(path);
  mkdirSync(join(projectDir, '.git', 'objects'), { recursive: true });
  mkdirSync(join(projectDir, '.git', 'refs', 'heads'), { recursive: true });
  writeFileSync(join(projectDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  writeFileSync(join(projectDir, 'greeting.txt'), 'hello\n');
  writeConfig(
    projectDir,
    makeConfig({
      planner: { kind: 'shell', command: '/usr/bin/true' },
      implementer: { kind: 'agent', command: '/usr/bin/true', model: 'fixture' },
    }),
  );
  const baseline = await createSnapshot({ projectDir, sessionId, phase: 'manual' });
  writeFileSync(join(workspace, 'greeting.txt'), 'hello from the run\n');
  saveState(
    { projectDir, sessionId },
    makeWorkflowState({
      feature: 'Inspect the greeting diff',
      phase: 'complete',
      reviewStatus: 'passed',
      workspace: {
        kind: 'staged-copy',
        path: workspace,
        base: { snapshotId: baseline.manifest.id, head: null },
      },
    }),
  );
  const statePath = join(sessionDir(projectDir, sessionId), 'state.json');
  const before = readFileSync(statePath, 'utf8');
  const editorArgs =
    options.editor === 'open'
      ? ['-W', '-t']
      : options.editor === 'less'
        ? ['-+E', '-+F', '-+M', '-+X', '-Ps?e(END) .Press q to return\\.']
        : options.editor === 'more' || options.editor === 'mg'
          ? []
          : ['--wait'];
  const editorScript = join(binDir, 'editor.cjs');
  writeFileSync(
    editorScript,
    `const fs = require('node:fs');
const args = process.argv.slice(2);
if (JSON.stringify(args.slice(0, -1)) !== ${JSON.stringify(JSON.stringify(editorArgs))}) process.exit(1);
fs.writeFileSync(${JSON.stringify(`${startedPath}.tmp`)}, JSON.stringify(args));
fs.renameSync(${JSON.stringify(`${startedPath}.tmp`)}, ${JSON.stringify(startedPath)});
${options.editor === 'more' ? `process.stdout.write(fs.readFileSync(args.at(-1), 'utf8'));\n` : ''}${
  options.editor === 'less' || options.editor === 'more'
    ? `process.stdin.setRawMode(true);
process.stdin.on('data', (key) => {
  if (key.includes('q')) process.exit(${options.exitCode});
});`
    : `const timer = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(releasePath)})) {
    clearInterval(timer);
    process.exit(${options.exitCode});
  }
}, 20);`
}
setTimeout(() => process.exit(4), 30000).unref();
`,
  );
  const editorPath = join(binDir, options.editor);
  writeFileSync(
    editorPath,
    `#!/bin/sh\nexec ${shellQuoteArg(process.execPath)} ${shellQuoteArg(editorScript)} "$@"\n`,
    { mode: 0o755 },
  );
  if (options.editor === 'less' || options.editor === 'more') {
    // An installed GUI editor Show diff must not guess when no editor is set.
    writeFileSync(
      join(binDir, 'cursor'),
      `#!/bin/sh\ncase "$*" in *run.patch*) echo started > ${shellQuoteArg(guiStartedPath)} ;; esac\n`,
      { mode: 0o755 },
    );
  }
  const offlinePath = join(dir, 'offline.mjs');
  writeFileSync(
    offlinePath,
    `import { existsSync } from 'node:fs';
globalThis.fetch = async () => { throw new Error('Offline Show diff test'); };
const redraw = setInterval(() => {
  if (!existsSync(${JSON.stringify(startedPath)})) return;
  clearInterval(redraw);
  const listeners = process.stdout.listenerCount('resize');
  process.stdout.write('\\x1b]${REDRAW_MARK};' + listeners + '\\x07');
  process.stdout.emit('resize');
  process.stdout.write('\\x1b]${REDRAW_MARK};done\\x07');
}, 20);
redraw.unref();
`,
  );
  return {
    projectDir,
    home,
    binDir,
    startedPath,
    releasePath,
    sessionId,
    statePath,
    before,
    editorPath,
    editorArgs,
    offlinePath,
    editorStarted: () => existsSync(startedPath),
    guiEditorStarted: () => existsSync(guiStartedPath),
  };
}
