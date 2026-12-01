import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdTestDeadlines } from '#testing/helpers/fake-timers.js';
import { makeRunRecord } from '#testing/helpers/factories/run-record.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { setActiveTerminalHandover } from '../../../lib/terminal/editor-handover.js';
import { feedbackStore } from '../../../stores/ui/feedback.js';
import type { SpawnEditor } from '../external-editor/spawn.js';
import { showRunDiff } from './show-diff.js';

const patch = vi.hoisted(() => ({ path: '/tmp/result-run.patch' }));
vi.mock('../../../engine/orchestrator/apply/patch.js', () => ({
  writeRunPatch: vi.fn(async () => patch.path),
}));

function readyRecord() {
  return makeRunRecord({
    status: { kind: 'ready-to-apply', override: false },
    hydration: {
      kind: 'loaded',
      state: makeWorkflowState({
        phase: 'complete',
        reviewStatus: 'passed',
        workspace: {
          kind: 'worktree',
          path: '/tmp/run-workspace',
          base: { snapshotId: 'workspace-base', head: null },
        },
      }),
    },
  });
}

describe('showRunDiff', () => {
  const terminal = {
    isRaw: true,
    paused: false,
    pause: () => {
      terminal.paused = true;
    },
    resume: () => {
      terminal.paused = false;
    },
    setRawMode: (mode: boolean) => {
      terminal.isRaw = mode;
    },
  };

  beforeEach(() => {
    feedbackStore.reset();
    vi.stubEnv('VISUAL', 'vim');
    terminal.isRaw = true;
    terminal.paused = false;
    setActiveTerminalHandover({ fullscreen: false, mouse: false, sourceStdin: terminal });
  });

  afterEach(() => {
    setActiveTerminalHandover(undefined);
    feedbackStore.reset();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each([
    { editor: 'vim', instruction: 'Close the file to return.' },
    { editor: '/usr/bin/open -W -t', instruction: 'Quit the editor app to return.' },
    { editor: '/usr/bin/open --wait-apps -t', instruction: 'Quit the editor app to return.' },
  ])('shows the return instruction for $editor while it waits', async ({ editor, instruction }) => {
    vi.stubEnv('VISUAL', editor);
    const output: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    const child = new EventEmitter();
    const started = Promise.withResolvers<void>();
    const editing = showRunDiff(readyRecord(), () => {
      started.resolve();
      return child;
    });
    try {
      await started.promise;
      const gui = editor.startsWith('/usr/bin/open');
      expect(terminal).toMatchObject({ isRaw: gui, paused: !gui });
      if (gui) expect(output.join('')).not.toContain(instruction);
      else expect(output.join('')).toContain(instruction);
    } finally {
      child.emit('close', 0, null);
      await editing;
    }
    expect(terminal).toMatchObject({ isRaw: true, paused: false });
  });

  it('keeps the notice of a graphical editor until the editor closes', async () => {
    holdTestDeadlines();
    vi.stubEnv('VISUAL', 'cursor --wait');
    const notice = 'result-run.patch open in cursor. Close the file to finish viewing.';
    const child = new EventEmitter();
    const spawnEditor = vi.fn<SpawnEditor>(() => child);
    const viewing = showRunDiff(readyRecord(), spawnEditor);
    try {
      await vi.waitFor(() => expect(spawnEditor).toHaveBeenCalledOnce());
      await vi.advanceTimersByTimeAsync(600_000);
      expect(feedbackStore.get()).toEqual({ message: notice, severity: 'info' });
    } finally {
      child.emit('close', 0, null);
      await viewing;
    }
    expect(feedbackStore.get()).toEqual({ message: null, severity: 'info' });
  });

  it('lets a newer message replace the notice of a graphical editor for good', async () => {
    holdTestDeadlines();
    vi.stubEnv('VISUAL', 'cursor --wait');
    const child = new EventEmitter();
    const spawnEditor = vi.fn<SpawnEditor>(() => child);
    const viewing = showRunDiff(readyRecord(), spawnEditor);
    try {
      await vi.waitFor(() => expect(spawnEditor).toHaveBeenCalledOnce());
      feedbackStore.setInfo('Copied');
      expect(feedbackStore.get()).toEqual({ message: 'Copied', severity: 'info' });
      await vi.advanceTimersByTimeAsync(600_000);
      expect(feedbackStore.get()).toEqual({ message: null, severity: 'info' });
    } finally {
      child.emit('close', 0, null);
      await viewing;
    }
    expect(feedbackStore.get()).toEqual({ message: null, severity: 'info' });
  });

  it('opens the written patch in the editor and restores the terminal', async () => {
    const child = new EventEmitter();
    const spawnEditor = vi.fn<SpawnEditor>(() => {
      expect(terminal).toMatchObject({ isRaw: false, paused: true });
      queueMicrotask(() => child.emit('close', 0, null));
      return child;
    });

    await showRunDiff(readyRecord(), spawnEditor);

    expect(spawnEditor).toHaveBeenCalledWith('vim', [patch.path]);
    expect(feedbackStore.get().severity).toBe('info');
    expect(terminal).toMatchObject({ isRaw: true, paused: false });
  });

  it.each([
    { code: 1, signal: null, message: 'vim exited with code 1' },
    { code: null, signal: 'SIGTERM', message: 'vim exited with SIGTERM' },
  ] satisfies { code: number | null; signal: NodeJS.Signals | null; message: string }[])(
    'reports $message and restores the terminal',
    async ({ code, signal, message }) => {
      const child = new EventEmitter();
      const spawnEditor: SpawnEditor = () => {
        queueMicrotask(() => child.emit('close', code, signal));
        return child;
      };

      await showRunDiff(readyRecord(), spawnEditor);

      expect(feedbackStore.get()).toEqual({ message, severity: 'error' });
      expect(terminal).toMatchObject({ isRaw: true, paused: false });
    },
  );

  it.each([
    {
      pager: '',
      command: 'less',
      args: ['-+E', '-+F', '-+M', '-+X', '-Ps?e(END) .Press q to return\\.'],
    },
    { pager: 'more -d', command: 'more', args: ['-d'] },
  ])('pages the patch with $command when no editor is set', async ({ pager, command, args }) => {
    vi.stubEnv('VISUAL', '');
    vi.stubEnv('EDITOR', '');
    vi.stubEnv('PAGER', pager);
    const output: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      output.push(String(chunk));
      return true;
    });
    const child = new EventEmitter();
    const spawnEditor = vi.fn<SpawnEditor>(() => {
      queueMicrotask(() => child.emit('close', 1, null));
      return child;
    });

    await showRunDiff(readyRecord(), spawnEditor);

    expect(spawnEditor).toHaveBeenCalledWith(command, [...args, patch.path]);
    expect(output.join('')).toContain(`result-run.patch open in ${command}. Press q to return.`);
    // Only `less` restores the screen; `more` wrote the patch below the line, so nothing is erased.
    expect(output.join('').includes('\r\u001b[J')).toBe(command === 'less');
    expect(feedbackStore.get()).toEqual({
      message: `${command} exited with code 1`,
      severity: 'error',
    });
    expect(terminal).toMatchObject({ isRaw: true, paused: false });
  });

  it('reports a record without a workspace', async () => {
    const record = makeRunRecord({
      hydration: { kind: 'loaded', state: makeWorkflowState() },
    });
    const spawnEditor = vi.fn<SpawnEditor>();

    await showRunDiff(record, spawnEditor);

    expect(feedbackStore.get()).toEqual({
      message: 'No run workspace to diff.',
      severity: 'error',
    });
    expect(spawnEditor).not.toHaveBeenCalled();
  });
});
