import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { createHookSink } from './sink.js';
import type { HookCommandEntry, HooksConfig } from '../../core/schemas/hooks.js';
import type { EngineEvent, EventBus } from '../events/types.js';
import { createEventBus } from '../events/bus.js';
import { taskId } from '../../core/schemas/task.js';
import { markHooksConfigTrusted } from '../../core/hooks/trust.js';
import { makeAllowHook, makeCommandHookEntry } from '#testing/helpers/factories/hook-entry.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';

let projectDir: string;
let trustHome: ReturnType<typeof useTrustHome>;

const itUnix = process.platform === 'win32' ? it.skip : it;

beforeEach(() => {
  trustHome = useTrustHome('splitbrief-hook-sink-home');
  projectDir = mkdtempSync(join(tmpdir(), 'splitbrief-hook-sink-'));
});

afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true });
  trustHome.restore();
});

function ctx() {
  return { projectDir, workspaceDir: projectDir, sessionId: 'sess-1' };
}

function trust(hooks: HooksConfig): HooksConfig {
  markHooksConfigTrusted(projectDir, hooks, 'loaded');
  return hooks;
}

function makeBus(): { bus: EventBus; warnings: string[]; all: EngineEvent[] } {
  const warnings: string[] = [];
  const all: EngineEvent[] = [];
  const bus = createEventBus();
  bus.subscribe((e) => {
    all.push(e);
    if (e.type === 'warning') warnings.push(e.message);
  });
  return { bus, warnings, all };
}

function denyViaStdoutHook(name: string, message: string): HookCommandEntry {
  const payload = JSON.stringify({ decision: 'deny', message });
  return makeCommandHookEntry({
    command: 'node',
    args: ['-e', `process.stdout.write(${JSON.stringify(payload)})`],
    name,
    on_failure: 'block',
  });
}

async function waitForWarnings(
  warnings: readonly string[],
  expected: number,
  timeoutMs = 5000,
): Promise<void> {
  const start = Date.now();
  while (warnings.length < expected) {
    if (Date.now() - start > timeoutMs) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  await new Promise((r) => setTimeout(r, 50));
}

async function waitForNoActivity(all: readonly unknown[], idleMs = 400): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < idleMs) {
    const before = all.length;
    await new Promise((r) => setTimeout(r, 50));
    if (all.length !== before) return;
  }
}

async function waitForFile(path: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!existsSync(path)) {
    if (Date.now() - start > timeoutMs) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

const recoveryPromptedEvent: EngineEvent = {
  type: 'recovery_prompted',
  ts: 1,
  phase: 'implementing',
  issueId: 'issue-1',
  reason: 'retry-exhausted',
  taskId: taskId('T001'),
  files: [],
  affectedTaskIds: [],
  availableActions: ['skip-current-task', 'end-run'],
  recommendedAction: 'skip-current-task',
  headline: 'T001 failed',
  headlineSpans: [{ text: 'T001 failed' }],
  resumeCommand: 'splitbrief continue sess-1 --action skip',
};

const taskCompletedEvent: EngineEvent = {
  type: 'task_completed',
  ts: 1,
  phase: 'implementing',
  taskId: taskId('T001'),
  title: 'my task',
  method: 'local',
  retries: 0,
  duration: 100,
};

describe('createHookSink', () => {
  it('does nothing when no hooks are configured for the event', async () => {
    const { bus, warnings, all } = makeBus();
    const hooks: HooksConfig = {};
    const sink = createHookSink(hooks, ctx, bus);
    sink(taskCompletedEvent);
    await waitForNoActivity(all);
    expect(warnings).toHaveLength(0);
    expect(all).toHaveLength(0);
  });

  it('stays silent when a post_task hook succeeds', async () => {
    const { bus, warnings, all } = makeBus();
    const hooks = trust({ post_task: [makeAllowHook('allow-hook')] });
    const sink = createHookSink(hooks, ctx, bus);
    sink(taskCompletedEvent);
    await waitForNoActivity(all);
    expect(warnings).toHaveLength(0);
  });

  it('publishes a warning when a post_task command hook fails', async () => {
    const { bus, warnings } = makeBus();
    const hooks = trust({
      post_task: [makeCommandHookEntry({ command: 'false', name: 'fails', on_failure: 'warn' })],
    });
    const sink = createHookSink(hooks, ctx, bus);
    sink(taskCompletedEvent);
    await waitForWarnings(warnings, 1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('fails');
  });

  it('runs multiple hooks sequentially in order', async () => {
    const { bus, warnings } = makeBus();
    const hooks = trust({
      post_task: [
        makeCommandHookEntry({ command: 'false', name: 'hook-a', on_failure: 'warn' }),
        makeCommandHookEntry({ command: 'false', name: 'hook-b', on_failure: 'warn' }),
      ],
    });
    const sink = createHookSink(hooks, ctx, bus);
    sink(taskCompletedEvent);
    await waitForWarnings(warnings, 2);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain('hook-a');
    expect(warnings[1]).toContain('hook-b');
  });

  it('logs deny from post_* hook as informational warning, does not block', async () => {
    const { bus, warnings } = makeBus();
    const hooks = trust({
      post_task: [denyViaStdoutHook('deny-cmd', 'not allowed')],
    });
    const sink = createHookSink(hooks, ctx, bus);
    sink(taskCompletedEvent);
    await waitForWarnings(warnings, 1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('informational only');
  });

  it('does not dispatch post_validation for a validate event an older session recorded', async () => {
    const { bus, warnings, all } = makeBus();
    const hooks = trust({
      post_validation: [
        makeCommandHookEntry({ command: 'false', name: 'marker', on_failure: 'warn' }),
      ],
    });
    const sink = createHookSink(hooks, ctx, bus);
    const legacyEvent: EngineEvent = {
      type: 'validate',
      ts: 1,
      phase: 'implementing',
      taskId: taskId('T001'),
      status: 'done',
      passed: true,
      stages: { typecheck: true, lint: true, test: true },
    };
    sink(legacyEvent);
    await waitForNoActivity(all);
    expect(warnings).toHaveLength(0);
    expect(all).toHaveLength(0);
  });

  it("dispatches post_validation when a brief's checks have run", async () => {
    const { bus, warnings } = makeBus();
    const hooks = trust({
      post_validation: [
        makeCommandHookEntry({ command: 'false', name: 'marker', on_failure: 'warn' }),
      ],
    });
    const sink = createHookSink(hooks, ctx, bus);
    const checksEvent: EngineEvent = {
      type: 'checks_run',
      ts: 1,
      phase: 'implementing',
      taskId: taskId('T001'),
      results: [{ id: 'K1', status: 'pass' }],
    };
    sink(checksEvent);
    await waitForWarnings(warnings, 1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('marker');
  });

  it('dispatches on_complete for workflow_complete event', async () => {
    const { bus, warnings } = makeBus();
    const hooks = trust({
      on_complete: [makeCommandHookEntry({ command: 'false', name: 'marker', on_failure: 'warn' })],
    });
    const sink = createHookSink(hooks, ctx, bus);
    const completeEvent: EngineEvent = { type: 'workflow_complete', ts: 1, phase: 'idle' };
    sink(completeEvent);
    await waitForWarnings(warnings, 1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('marker');
  });

  it.each(['task', 'final'] as const)(
    'does not dispatch on_complete for a %s review',
    async (scope) => {
      const { bus, warnings, all } = makeBus();
      const hooks = trust({
        on_complete: [
          makeCommandHookEntry({ command: 'false', name: 'marker', on_failure: 'warn' }),
        ],
      });
      const sink = createHookSink(hooks, ctx, bus);
      sink({
        type: 'review_completed',
        ts: 1,
        phase: scope === 'task' ? 'implementing' : 'final-review',
        scope,
        ...(scope === 'task' && { afterTaskId: 'T001' }),
        tool: 'codex',
        verdict: 'pass',
        findings: { blocking: 0, minor: 0 },
        duration: 100,
      });
      await waitForNoActivity(all);
      expect(warnings).toHaveLength(0);
      expect(all).toHaveLength(0);
      sink({ type: 'workflow_complete', ts: 2, phase: 'complete' });
      await waitForWarnings(warnings, 1);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('marker');
    },
  );

  it('dispatches on_halt for recovery_prompted with the halt payload', async () => {
    const marker = join(projectDir, 'halt-payload.json');
    const tempMarker = `${marker}.tmp`;
    const script = `let s='';process.stdin.on('data',(c)=>{s+=c}).on('end',()=>{const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(tempMarker)},s);fs.renameSync(${JSON.stringify(tempMarker)},${JSON.stringify(marker)})})`;
    const hooks = trust({
      on_halt: [makeCommandHookEntry({ command: 'node', args: ['-e', script], name: 'halt' })],
    });
    const { bus } = makeBus();
    const sink = createHookSink(hooks, ctx, bus);

    sink(recoveryPromptedEvent);
    await waitForFile(marker);

    const payload = JSON.parse(readFileSync(marker, 'utf-8')) as {
      event: Record<string, unknown>;
      context: Record<string, unknown>;
    };
    expect(payload.context).toMatchObject({ sessionId: 'sess-1' });
    expect(payload.event).toMatchObject({
      type: 'recovery_prompted',
      reason: 'retry-exhausted',
      taskId: 'T001',
      headline: 'T001 failed',
      headlineSpans: [{ text: 'T001 failed' }],
      recommendedAction: 'skip-current-task',
      resumeCommand: 'splitbrief continue sess-1 --action skip',
    });
  });

  it('resolves the workspace at fire time for a post_task hook', async () => {
    const marker = join(projectDir, 'workspace-payload.json');
    const tempMarker = `${marker}.tmp`;
    const script = `let s='';process.stdin.on('data',(c)=>{s+=c}).on('end',()=>{const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(tempMarker)},s);fs.renameSync(${JSON.stringify(tempMarker)},${JSON.stringify(marker)})})`;
    const hooks = trust({
      post_task: [makeCommandHookEntry({ command: 'node', args: ['-e', script], name: 'ws' })],
    });
    const { bus } = makeBus();
    const worktree = join(projectDir, 'worktree');
    let workspaceDir = projectDir;
    const sink = createHookSink(
      hooks,
      () => ({ projectDir, workspaceDir, sessionId: 'sess-1' }),
      bus,
    );

    workspaceDir = worktree;
    sink(taskCompletedEvent);
    await waitForFile(marker);

    const payload = JSON.parse(readFileSync(marker, 'utf-8')) as {
      workspaceDir: string;
      context: { workspaceDir: string };
    };
    expect(payload.workspaceDir).toBe(worktree);
    expect(payload.context.workspaceDir).toBe(worktree);
  });

  it('dispatches on_error for error event', async () => {
    const { bus, warnings } = makeBus();
    const hooks = trust({
      on_error: [makeCommandHookEntry({ command: 'false', name: 'marker', on_failure: 'warn' })],
    });
    const sink = createHookSink(hooks, ctx, bus);
    const errorEvent: EngineEvent = { type: 'error', ts: 1, phase: 'idle', message: 'err' };
    sink(errorEvent);
    await waitForWarnings(warnings, 1);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('marker');
  });

  it('refuses a trusted post hook script after its bytes change', async () => {
    mkdirSync(join(projectDir, 'hooks'), { recursive: true });
    writeFileSync(
      join(projectDir, 'hooks', 'post.mjs'),
      'process.stdout.write(JSON.stringify({ decision: "allow" }));\n',
    );
    const marker = join(projectDir, 'marker.txt');
    const hooks = trust({
      post_task: [makeCommandHookEntry({ command: 'node', args: ['hooks/post.mjs'] })],
    });
    writeFileSync(
      join(projectDir, 'hooks', 'post.mjs'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\n`,
    );
    const { bus, warnings } = makeBus();
    const sink = createHookSink(hooks, ctx, bus);

    sink(taskCompletedEvent);
    await waitForWarnings(warnings, 1);

    expect(warnings[0]).toContain('changed after trust');
    expect(existsSync(marker)).toBe(false);
  });

  itUnix('refuses a symlinked post hook script without spawning it', async () => {
    const marker = join(projectDir, 'marker.txt');
    writeFileSync(
      join(projectDir, 'target.mjs'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(marker)}, 'ran');\n` +
        'process.stdout.write(JSON.stringify({ decision: "allow" }));\n',
    );
    symlinkSync('target.mjs', join(projectDir, 'post.mjs'));
    const hooks = trust({
      post_task: [makeCommandHookEntry({ command: 'node', args: ['post.mjs'] })],
    });
    const { bus, warnings } = makeBus();
    const sink = createHookSink(hooks, ctx, bus);

    sink(taskCompletedEvent);
    await waitForWarnings(warnings, 1);

    expect(warnings[0]).toContain('not trust-eligible');
    expect(existsSync(marker)).toBe(false);
  });

  it('runs nothing for a historical git_commit event, and still runs post_task and on_complete once', async () => {
    const commitMarker = join(projectDir, 'commit-hook-ran.txt');
    const hooks = trust({
      post_commit: [
        makeCommandHookEntry({
          command: 'node',
          args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(commitMarker)}, 'ran')`],
          name: 'legacy-commit',
        }),
      ],
      post_task: [
        makeCommandHookEntry({ command: 'false', name: 'task-marker', on_failure: 'warn' }),
      ],
      on_complete: [
        makeCommandHookEntry({ command: 'false', name: 'complete-marker', on_failure: 'warn' }),
      ],
    });
    const { bus, warnings, all } = makeBus();
    const sink = createHookSink(hooks, ctx, bus);

    const gitCommitEvent: EngineEvent = {
      type: 'git_commit',
      ts: 1,
      phase: 'implementing',
      taskId: taskId('T001'),
      message: 'feat(splitbrief): T001',
    };
    sink(gitCommitEvent);
    await waitForNoActivity(all);
    expect(existsSync(commitMarker)).toBe(false);
    expect(warnings).toHaveLength(0);
    expect(all).toHaveLength(0);

    sink(taskCompletedEvent);
    sink({ type: 'workflow_complete', ts: 2, phase: 'idle' });
    await waitForWarnings(warnings, 2);
    expect(warnings.filter((w) => w.includes('task-marker'))).toHaveLength(1);
    expect(warnings.filter((w) => w.includes('complete-marker'))).toHaveLength(1);
    expect(existsSync(commitMarker)).toBe(false);
  });
});
