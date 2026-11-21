import { describe, it, expect, vi } from 'vitest';
import type { RuntimeCommandDef } from './types.js';
import { executeRuntimeCommand as dispatchRuntimeCommand } from './dispatch.js';
import { createRuntimeCommands } from './registry.js';
import { makeCtx, noop, runCommandInTest } from '#testing/helpers/runtime-commands.js';

const steer: RuntimeCommandDef = {
  kind: 'arg',
  name: '/steer',
  description: 'steer',
  category: 'workflow',
  args: { kind: 'free', hint: 'correction' },
  validScreens: ['workflow'],
  guard: (c) => (c.phase === 'planning' ? undefined : 'No run to steer in this phase'),
  handler: (args) => (args === undefined ? 'Usage: /steer <correction>' : undefined),
};

const end: RuntimeCommandDef = {
  kind: 'noarg',
  name: '/end',
  description: 'end',
  category: 'workflow',
  validScreens: ['workflow'],
  handler: () => undefined,
};

describe('command aliases', () => {
  it.each([
    { spelling: '/ExIt', screen: 'home', operation: 'quit' },
    { spelling: '/MoDeL', screen: 'home', operation: 'settings seat:plan' },
    { spelling: '/mOdEl   BuIlD  ', screen: 'home', operation: 'implementer-picker' },
    { spelling: '/NeW', screen: 'workflow', operation: 'home' },
  ] as const)(
    'routes $spelling on $screen through $operation',
    async ({ spelling, screen, operation }) => {
      const effects: string[] = [];
      const commands = createRuntimeCommands(
        makeCtx({
          quit: () => {
            effects.push('quit');
          },
          navigate: (to) => {
            effects.push(to);
          },
          openOverlay: (overlay, focus) => {
            effects.push(focus === undefined ? overlay : `${overlay} ${focus}`);
          },
        }),
      );
      const onError = vi.fn();

      await runCommandInTest({ commands, raw: spelling, screen, onError });

      expect(effects).toEqual([operation]);
      expect(onError).not.toHaveBeenCalled();
    },
  );

  it.each([
    { raw: '/ExIt now', screen: 'home', reason: '/quit takes no argument. Usage: /quit' },
    { raw: '/NeW now', screen: 'workflow', reason: '/home takes no argument. Usage: /home' },
    {
      raw: '/MoDeL unknown',
      screen: 'home',
      reason: 'Unknown seat: unknown. Valid: plan, build, review',
    },
    { raw: '/NeW', screen: 'home', reason: '/home is only available on the workflow screen.' },
    { raw: '/NeW', screen: 'setup', reason: '/home is only available on the workflow screen.' },
  ] as const)(
    'keeps the canonical refusal for $raw on $screen',
    async ({ raw, screen, reason }) => {
      const unexpectedEffect = vi.fn();
      const commands = createRuntimeCommands(
        makeCtx({
          quit: unexpectedEffect,
          navigate: unexpectedEffect,
          openOverlay: unexpectedEffect,
        }),
      );
      const onError = vi.fn();

      await runCommandInTest({ commands, raw, screen, onError });

      expect(onError).toHaveBeenCalledExactlyOnceWith(reason, raw, 'refused');
      expect(unexpectedEffect).not.toHaveBeenCalled();
    },
  );
});

describe('executeRuntimeCommand', () => {
  it.each([
    {
      refuser: 'an unknown name',
      raw: '/ster use the old name',
      screen: 'workflow',
      phase: 'planning',
      refusal: 'Unknown command: /ster. Did you mean /steer?',
    },
    {
      refuser: 'a removed name',
      raw: '/effort high',
      screen: 'home',
      phase: 'planning',
      refusal: '/effort was removed: effort is chosen with the model: /crew plan, then ⏎',
    },
    {
      refuser: 'a wrong screen',
      raw: '/steer use the old name',
      screen: 'home',
      phase: 'planning',
      refusal: '/steer is only available on the workflow screen.',
    },
    {
      refuser: 'a guard',
      raw: '/steer use the old name',
      screen: 'workflow',
      phase: 'validating-task',
      refusal: 'No run to steer in this phase',
    },
    {
      refuser: 'a no-argument command with words',
      raw: '/end now',
      screen: 'workflow',
      phase: 'planning',
      refusal: '/end takes no argument. Usage: /end',
    },
    {
      refuser: 'the handler',
      raw: '/steer',
      screen: 'workflow',
      phase: 'planning',
      refusal: 'Usage: /steer <correction>',
    },
  ] as const)('names a refusal as refused: $refuser', async ({ raw, screen, phase, refusal }) => {
    const onError = vi.fn();

    await runCommandInTest({ commands: [steer, end], raw, screen, phase, onError });

    expect(onError).toHaveBeenCalledExactlyOnceWith(refusal, raw, 'refused');
  });

  it.each([
    {
      refuser: 'a guard',
      raw: '/steer use the old name',
      screen: 'workflow',
      phase: 'validating-task',
      refusal: 'No run to steer in this phase',
    },
    {
      refuser: 'an unknown name',
      raw: '/ster use the old name',
      screen: 'workflow',
      phase: 'planning',
      refusal: 'Unknown command: /ster. Did you mean /steer?',
    },
    {
      refuser: 'a wrong screen',
      raw: '/steer use the old name',
      screen: 'home',
      phase: 'planning',
      refusal: '/steer is only available on the workflow screen.',
    },
    {
      refuser: 'the handler',
      raw: '/steer',
      screen: 'workflow',
      phase: 'planning',
      refusal: 'Usage: /steer <correction>',
    },
    {
      refuser: 'a no-argument command with words',
      raw: '/end now',
      screen: 'workflow',
      phase: 'planning',
      refusal: '/end takes no argument. Usage: /end',
    },
  ] as const)(
    'gives the typed line back with the refusal of $refuser',
    async ({ raw, screen, phase, refusal }) => {
      const onError = vi.fn();

      await runCommandInTest({ commands: [steer, end], raw, screen, phase, onError });

      expect(onError).toHaveBeenCalledExactlyOnceWith(refusal, raw, 'refused');
    },
  );

  it('does not run a no-argument command that gets words', async () => {
    const handler = vi.fn();
    const commands: RuntimeCommandDef[] = [
      {
        kind: 'noarg',
        name: '/end',
        description: 'end',
        category: 'workflow',
        validScreens: ['workflow'],
        handler,
      },
    ];

    await runCommandInTest({ commands, raw: '/end now', screen: 'workflow', onError: noop });

    expect(handler).not.toHaveBeenCalled();
  });

  it('runs a no-argument command with no words or only trailing spaces', async () => {
    const handler = vi.fn();
    const commands: RuntimeCommandDef[] = [
      {
        kind: 'noarg',
        name: '/end',
        description: 'end',
        category: 'workflow',
        validScreens: ['workflow'],
        handler,
      },
    ];

    await runCommandInTest({ commands, raw: '/end', screen: 'workflow', onError: noop });
    await runCommandInTest({ commands, raw: '/end ', screen: 'workflow', onError: noop });

    expect(handler).toHaveBeenCalledTimes(2);
  });

  it('gives nothing back when the command runs', async () => {
    const onError = vi.fn();

    await runCommandInTest({
      commands: [steer],
      raw: '/steer use the old name',
      screen: 'workflow',
      phase: 'planning',
      onError,
    });

    expect(onError).not.toHaveBeenCalled();
  });

  it.each(['sync', 'async'] as const)(
    'names a thrown handler error as failed: %s handler',
    async (kind) => {
      const failure = new Error('disk full');
      const onError = vi.fn();
      const commands: RuntimeCommandDef[] = [
        {
          kind: 'noarg',
          name: '/test',
          description: 'test',
          category: 'view',
          validScreens: ['home'],
          handler:
            kind === 'sync'
              ? () => {
                  throw failure;
                }
              : async () => {
                  throw failure;
                },
        },
      ];
      await expect(
        runCommandInTest({ commands, raw: '/test', screen: 'home', onError }),
      ).resolves.toBeUndefined();
      expect(onError).toHaveBeenCalledExactlyOnceWith('disk full', '/test', 'failed');
    },
  );

  it('runs the command when it is valid on the current screen', () => {
    let called = false;
    const cmds: RuntimeCommandDef[] = [
      {
        kind: 'noarg',
        name: '/test',
        description: 'test',
        category: 'view',
        validScreens: ['home'],
        handler: () => {
          called = true;
        },
      },
    ];
    runCommandInTest({ commands: cmds, raw: '/test', screen: 'home', onError: noop });
    expect(called).toBeTruthy();
  });

  it('reports an error for an unknown command', () => {
    let errorMsg = '';
    runCommandInTest({
      commands: [],
      raw: '/nope',
      screen: 'home',
      onError: (msg) => {
        errorMsg = msg;
      },
    });
    expect(errorMsg).toBe('Unknown command: /nope. Type /help for available commands.');
  });

  it('points a removed command at its replacement instead of reporting it unknown', async () => {
    let errorMsg = '';
    await runCommandInTest({
      commands: [],
      raw: '/effort high',
      screen: 'home',
      onError: (msg) => {
        errorMsg = msg;
      },
    });
    expect(errorMsg).toContain('/crew plan');
    expect(errorMsg).not.toContain('Unknown command');
  });

  it('passes the typed arguments to the handler and nothing when none were typed', async () => {
    const received: (string | undefined)[] = [];
    const cmds: RuntimeCommandDef[] = [
      {
        kind: 'arg',
        name: '/run',
        description: 'run',
        category: 'workflow',
        args: { kind: 'closed', options: ['accept', 'reject'] },
        validScreens: ['home'],
        handler: (args) => {
          received.push(args);
        },
      },
    ];

    await runCommandInTest({ commands: cmds, raw: '/run', screen: 'home', onError: noop });
    await runCommandInTest({ commands: cmds, raw: '/run reject', screen: 'home', onError: noop });

    expect(received).toEqual([undefined, 'reject']);
  });

  it('does not execute a fuzzy command match and suggests the nearest command', async () => {
    const calls: string[] = [];
    let errorMsg = '';
    const cmds: RuntimeCommandDef[] = [
      {
        kind: 'noarg',
        name: '/mode',
        description: 'mode',
        category: 'crew',
        validScreens: ['home'],
        handler: () => {
          calls.push('mode');
        },
      },
      {
        kind: 'arg',
        name: '/revise-plan',
        description: 'revise plan',
        category: 'workflow',
        args: { kind: 'free', hint: '<confirm>' },
        validScreens: ['home'],
        handler: (args) => {
          calls.push(`revise:${args ?? ''}`);
        },
      },
    ];

    await runCommandInTest({
      commands: cmds,
      raw: '/mde',
      screen: 'home',
      onError: (msg) => {
        errorMsg = msg;
      },
    });
    expect(calls).toEqual([]);
    expect(errorMsg).toBe('Unknown command: /mde. Did you mean /mode?');

    await runCommandInTest({
      commands: cmds,
      raw: '/revise-pln feedback',
      screen: 'home',
      onError: (msg) => {
        errorMsg = msg;
      },
    });
    expect(calls).toEqual([]);
    expect(errorMsg).toBe('Unknown command: /revise-pln. Did you mean /revise-plan?');
  });

  it('/skill:nuke suggests /skills nuke', async () => {
    let errorMsg = '';
    await runCommandInTest({
      commands: [],
      raw: '/skill:nuke',
      screen: 'home',
      onError: (msg) => {
        errorMsg = msg;
      },
    });
    expect(errorMsg).toBe('Unknown command: /skill:nuke. Did you mean /skills nuke?');
  });

  it('reports an error when the command is not valid on the current screen', () => {
    let errorMsg = '';
    const cmds: RuntimeCommandDef[] = [
      {
        kind: 'noarg',
        name: '/test-home-only',
        description: 'test',
        category: 'view',
        validScreens: ['home'],
        handler: noop,
      },
    ];
    runCommandInTest({
      commands: cmds,
      raw: '/test-home-only',
      screen: 'workflow',
      onError: (msg) => {
        errorMsg = msg;
      },
    });
    expect(errorMsg).toContain('only available');
  });

  it('passes args to handler', () => {
    let receivedArgs: string | undefined;
    const cmds: RuntimeCommandDef[] = [
      {
        kind: 'arg',
        name: '/test',
        description: 'test',
        category: 'view',
        args: { kind: 'free', hint: '<text>' },
        validScreens: ['home'],
        handler: (args) => {
          receivedArgs = args;
        },
      },
    ];
    runCommandInTest({ commands: cmds, raw: '/test hello world', screen: 'home', onError: noop });
    expect(receivedArgs).toBe('hello world');
  });

  it('passes undefined args when no args given', () => {
    let receivedArgs: string | undefined = 'initial';
    const cmds: RuntimeCommandDef[] = [
      {
        kind: 'arg',
        name: '/test',
        description: 'test',
        category: 'view',
        args: { kind: 'free', hint: '<text>' },
        validScreens: ['home'],
        handler: (args) => {
          receivedArgs = args;
        },
      },
    ];
    runCommandInTest({ commands: cmds, raw: '/test', screen: 'home', onError: noop });
    expect(receivedArgs).toBeUndefined();
  });

  it('reports the guard reason and skips the handler when a guard blocks the command', async () => {
    let called = false;
    let errorMsg = '';
    const cmds: RuntimeCommandDef[] = [
      {
        kind: 'noarg',
        name: '/guarded',
        description: 'test',
        category: 'workflow',
        validScreens: ['workflow'],
        guard: (c) => (c.plannerSupportsImages ? undefined : 'PLAN seat cannot see images'),
        handler: () => {
          called = true;
        },
      },
    ];
    await dispatchRuntimeCommand(cmds, '/guarded', {
      screen: 'workflow',
      phase: 'planning',
      plannerSupportsImages: false,
      openRunAtRest: false,
      applyUnfinished: false,
      applying: false,
      onError: (msg) => {
        errorMsg = msg;
      },
    });
    expect(called).toBe(false);
    expect(errorMsg).toBe('PLAN seat cannot see images');
  });

  it('parses argument-bearing slash lines forwarded from the composer', async () => {
    const received: string[] = [];
    const cmds: RuntimeCommandDef[] = [
      {
        kind: 'arg',
        name: '/copy',
        description: 'copy',
        category: 'io',
        args: { kind: 'closed', options: ['path'], optional: true },
        validScreens: ['workflow'],
        handler: (args) => {
          received.push(`copy:${args ?? ''}`);
        },
      },
      {
        kind: 'arg',
        name: '/queue',
        description: 'queue',
        category: 'workflow',
        args: { kind: 'closed', options: ['show', 'clear'], optional: true },
        validScreens: ['workflow'],
        handler: (args) => {
          received.push(`queue:${args ?? ''}`);
        },
      },
    ];

    await runCommandInTest({
      commands: cmds,
      raw: '/copy path',
      screen: 'workflow',
      onError: noop,
    });
    await runCommandInTest({
      commands: cmds,
      raw: '/queue clear',
      screen: 'workflow',
      onError: noop,
    });

    expect(received).toEqual(['copy:path', 'queue:clear']);
  });

  it('waits for async command handlers', async () => {
    let called = false;
    const cmds: RuntimeCommandDef[] = [
      {
        kind: 'noarg',
        name: '/async',
        description: 'test',
        category: 'view',
        validScreens: ['home'],
        handler: async () => {
          called = true;
        },
      },
    ];
    await runCommandInTest({ commands: cmds, raw: '/async', screen: 'home', onError: noop });
    expect(called).toBe(true);
  });
});
