import { afterEach, describe, it, expect } from 'vitest';
import { createRuntimeCommands } from './registry.js';
import { makeCtx, noop, runCommandInTest } from '#testing/helpers/runtime-commands.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import type { CopyResult, CopyTarget } from './types.js';

afterEach(() => {
  resetAllStores();
});

describe('/copy command', () => {
  it('gives the copy action a description and lists the targets as arguments', () => {
    const command = createRuntimeCommands(makeCtx()).find(
      (candidate) => candidate.name === '/copy',
    );
    expect(command).toMatchObject({
      description: 'Copy to clipboard',
      args: { kind: 'closed', options: ['message', 'command'], optional: true },
    });
  });

  it('copies the given target and reports the path taken', async () => {
    let copied: CopyTarget | undefined;
    let feedback: string | undefined;
    const commands = createRuntimeCommands(
      makeCtx({
        copyTarget: async (target) => {
          copied = target;
          return 'native';
        },
        setFeedbackMessage: (m) => {
          feedback = m;
        },
      }),
    );

    await runCommandInTest({
      commands: commands,
      raw: '/copy command',
      screen: 'workflow',
      onError: noop,
    });

    expect(copied).toBe('command');
    expect(feedback).toBe('Copied (native)');
  });

  it.each([
    ['empty', 'Nothing to copy'],
    ['unavailable', 'Could not copy'],
  ] satisfies [CopyResult, string][])(
    'reports %s without refusing the command',
    async (result, message) => {
      let feedback: string | undefined;
      const commands = createRuntimeCommands(
        makeCtx({
          copyTarget: async () => result,
          setFeedbackMessage: (value) => {
            feedback = value;
          },
        }),
      );

      await runCommandInTest({
        commands,
        raw: '/copy message',
        screen: 'workflow',
        onError: (error) => {
          throw new Error(error);
        },
      });
      expect(feedback).toBe(message);
    },
  );

  it.each(['bogus', 'cost'])('rejects /copy %s without copying', async (target) => {
    let copied = false;
    let error: string | undefined;
    const commands = createRuntimeCommands(
      makeCtx({
        copyTarget: async () => {
          copied = true;
          return 'native';
        },
      }),
    );

    await runCommandInTest({
      commands: commands,
      raw: `/copy ${target}`,
      screen: 'workflow',
      onError: (m) => {
        error = m;
      },
    });
    expect(copied).toBe(false);
    expect(error).toEqual(expect.stringMatching(/Invalid copy target/));
  });

  it.each(['home', 'setup'] as const)(
    'is unavailable on %s so stale workflow stores are never read',
    async (screen) => {
      let copied = false;
      let error: string | undefined;
      const commands = createRuntimeCommands(
        makeCtx({
          copyTarget: async () => {
            copied = true;
            return 'native';
          },
          setFeedbackError: (m) => {
            error = m;
          },
        }),
      );
      await runCommandInTest({
        commands: commands,
        raw: '/copy command',
        screen: screen,
        onError: (m) => {
          error = m;
        },
      });
      expect(copied).toBe(false);
      expect(error).toMatch(/only available/);
    },
  );
});
