import { describe, expect, it } from 'vitest';
import { createDefaultConfig } from '../load/defaults.js';
import { ConfigSchema } from '../../schemas/config.js';
import {
  CustomCommandDefinitionSchema,
  CustomCommandsConfigSchema,
  NormalizedCustomCommandSchema,
  matchesCustomCommandRunner,
  normalizeCustomCommand,
} from './schema.js';
import { customCommandTuple, customCommandTupleForRunner, isCustomCommandRunner } from './tuple.js';
import { findConfiguredCustomCommand } from './catalog.js';
import type { Config } from '../../schemas/config.js';

const safeDefinition = {
  label: 'Review changes',
  contract: 'output' as const,
  executable: './tools/review changes',
  argv: ['--format', 'jsonl'],
  outputFormat: 'jsonl' as const,
  idleWarnMs: 4_000,
  idleKillMs: 8_000,
  env: ['REVIEW_TOKEN'],
};

describe('custom command catalog schema', () => {
  it('keeps the map key as the stable ID and preserves every explicit execution field', () => {
    const parsed = CustomCommandsConfigSchema.parse({ review: safeDefinition });
    const normalized = normalizeCustomCommand('review', safeDefinition);

    expect(parsed).toEqual({ review: safeDefinition });
    expect(NormalizedCustomCommandSchema.parse(normalized)).toEqual(normalized);
    expect(
      customCommandTuple({
        id: 'review',
        contract: 'output',
        executable: './tools/review changes',
        argv: ['--format', 'jsonl'],
        outputFormat: 'jsonl',
        idleWarnMs: 4_000,
        idleKillMs: 8_000,
        env: ['REVIEW_TOKEN'],
      }),
    ).toEqual({
      contract: 'output',
      executable: './tools/review changes',
      argv: ['--format', 'jsonl'],
      outputFormat: 'jsonl',
      idleWarnMs: 4_000,
      idleKillMs: 8_000,
      env: ['REVIEW_TOKEN'],
    });
  });

  it('rejects malformed environment declarations and security-critical unknown fields', () => {
    for (const env of [['review_token'], ['REVIEW_TOKEN', 'REVIEW_TOKEN']]) {
      expect(CustomCommandDefinitionSchema.safeParse({ ...safeDefinition, env }).success).toBe(
        false,
      );
    }

    expect(
      CustomCommandDefinitionSchema.safeParse({ ...safeDefinition, shell: true }).success,
    ).toBe(false);
    expect(
      CustomCommandDefinitionSchema.safeParse({ ...safeDefinition, command: 'tool --format jsonl' })
        .success,
    ).toBe(false);
    expect(
      NormalizedCustomCommandSchema.safeParse({
        ...normalizeCustomCommand('review', safeDefinition),
        shell: true,
      }).success,
    ).toBe(false);
  });

  it('rejects duplicate normalized execution tuples even when labels differ', () => {
    const result = CustomCommandsConfigSchema.safeParse({
      review: safeDefinition,
      reviewAgain: { ...safeDefinition, label: 'Review again' },
    });

    expect(result.success).toBe(false);
    expect(result.error?.issues.some((issue) => issue.path.join('.') === 'reviewAgain')).toBe(true);
  });

  it('normalizes omitted runtime defaults before tuple comparison', () => {
    const normalized = normalizeCustomCommand('first', {
      label: 'Review',
      contract: 'output',
      executable: 'review',
      env: ['Z_TOKEN', 'A_TOKEN'],
    });

    expect(
      NormalizedCustomCommandSchema.safeParse({
        id: 'first',
        label: 'Review',
        contract: 'output',
        executable: 'review',
      }).success,
    ).toBe(false);
    expect(
      NormalizedCustomCommandSchema.safeParse({ ...normalized, env: ['Z_TOKEN', 'A_TOKEN'] })
        .success,
    ).toBe(false);
    expect(
      customCommandTuple({
        id: 'first',
        contract: 'output',
        executable: 'review',
      }),
    ).toEqual(
      customCommandTuple({
        id: 'second',
        contract: 'output',
        executable: 'review',
        argv: [],
        outputFormat: 'text',
        idleWarnMs: 300_000,
        env: [],
      }),
    );
  });

  it('projects command runners through one canonical normalized matcher', () => {
    const directDefinition = {
      label: 'Apply changes',
      contract: 'direct' as const,
      executable: './tools/apply',
      argv: ['--stdin'],
      outputFormat: 'text' as const,
      idleWarnMs: 4_000,
      idleKillMs: 8_000,
      env: ['APPLY_TOKEN'],
    };
    const config = ConfigSchema.parse({
      ...createDefaultConfig(),
      planner: {
        kind: 'shell',
        command: safeDefinition.executable,
        args: safeDefinition.argv,
        outputFormat: safeDefinition.outputFormat,
        idleWarnMs: safeDefinition.idleWarnMs,
        idleKillMs: safeDefinition.idleKillMs,
        env: [...safeDefinition.env].reverse(),
      },
      implementer: {
        kind: 'agent',
        command: directDefinition.executable,
        args: directDefinition.argv,
        outputFormat: directDefinition.outputFormat,
        idleWarnMs: directDefinition.idleWarnMs,
        idleKillMs: directDefinition.idleKillMs,
        env: [...directDefinition.env].reverse(),
        model: 'apply-model',
      },
      customCommands: {
        review: safeDefinition,
        apply: directDefinition,
      },
    });

    expect(isCustomCommandRunner(config.planner)).toBe(true);
    expect(isCustomCommandRunner(config.implementer)).toBe(true);
    if (!isCustomCommandRunner(config.planner) || !isCustomCommandRunner(config.implementer)) {
      throw new Error('Expected command runners');
    }

    expect(customCommandTupleForRunner(config.planner)).toEqual(customCommandTuple(safeDefinition));
    expect(findConfiguredCustomCommand(config, config.planner)?.id).toBe('review');
    expect(findConfiguredCustomCommand(config, config.implementer)?.id).toBe('apply');
    expect(matchesCustomCommandRunner(config.planner, directDefinition)).toBe(false);
  });

  it('redacts credential-like literals and rejects shell interpolation rather than storing them', () => {
    const credential = 'sk-live-this-must-never-appear-in-an-error';
    for (const input of [
      { ...safeDefinition, executable: '$(which review)' },
      { ...safeDefinition, argv: [`--token=${credential}`] },
    ]) {
      const result = CustomCommandDefinitionSchema.safeParse(input);
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).not.toContain(credential);
      expect(JSON.stringify(result.error?.issues)).toContain('environment reference');
      expect(
        NormalizedCustomCommandSchema.safeParse({
          ...normalizeCustomCommand('review', safeDefinition),
          ...input,
        }).success,
      ).toBe(false);
    }
  });

  it.each([
    ['executable', { executable: '{prompt}' }, ['executable']],
    ['argv', { argv: ['--prompt', '{prompt}'] }, ['argv', 1]],
    ['label', { label: 'Review {prompt}' }, ['label']],
  ] as const)('rejects {prompt} in the %s with the stdin message', (_field, change, path) => {
    const result = CustomCommandDefinitionSchema.safeParse({ ...safeDefinition, ...change });

    expect(result.success).toBe(false);
    expect(result.error?.issues).toContainEqual(
      expect.objectContaining({
        path,
        message: '{prompt} is not supported; SPLITBRIEF sends the prompt on stdin',
      }),
    );
  });

  it('rejects direct and env-wrapped interpreter command strings without rejecting literal argv punctuation', () => {
    const commandStrings = [
      {
        executable: '/bin/sh',
        argv: ['-c', 'printf "$TOKEN" | tee result.txt'],
      },
      {
        executable: '/usr/bin/bash',
        argv: ['-ec', 'printf "$TOKEN" > result.txt'],
      },
      {
        executable: 'env',
        argv: ['sh', '-c', 'printf "$TOKEN" && touch result.txt'],
      },
      {
        executable: '/usr/bin/env',
        argv: ['-i', 'bash', '--command', 'printf "$TOKEN" | tee result.txt'],
      },
      {
        executable: '/usr/bin/env',
        argv: ['--chdir=/tmp', 'sh', '-c', 'printf "$TOKEN"'],
      },
      {
        executable: 'env',
        argv: ['-C', '/tmp', 'sh', '-c', 'printf "$TOKEN"'],
      },
      {
        executable: 'env',
        argv: ['--chdir', '/tmp', 'bash', '-c', 'printf "$TOKEN"'],
      },
      {
        executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
        argv: ['-Command', 'Write-Output $env:TOKEN'],
      },
      {
        executable: 'C:\\Windows\\System32\\cmd.exe',
        argv: ['/c', 'echo %TOKEN%'],
      },
    ];

    for (const command of commandStrings) {
      const result = CustomCommandDefinitionSchema.safeParse({ ...safeDefinition, ...command });
      expect(result.success).toBe(false);
      expect(JSON.stringify(result.error?.issues)).not.toContain(command.argv.at(-1));
      expect(JSON.stringify(result.error?.issues)).toContain('environment reference');
    }

    expect(
      CustomCommandDefinitionSchema.safeParse({
        ...safeDefinition,
        executable: './tools/review',
        argv: ['--pattern=a|b', 'literal;punctuation', 'file(name).json'],
      }).success,
    ).toBe(true);
  });

  it('accepts idleWarnMs and idleKillMs beyond one hour', () => {
    const definition = {
      ...safeDefinition,
      idleWarnMs: 600_000,
      idleKillMs: 7_200_000,
    };
    expect(CustomCommandDefinitionSchema.safeParse(definition).success).toBe(true);
    const normalized = normalizeCustomCommand('review', definition);
    expect(NormalizedCustomCommandSchema.safeParse(normalized).success).toBe(true);
  });

  it('accepts a lone idleWarnMs of any size and keeps an unset idleKillMs absent', () => {
    const { idleKillMs: _idleKillMs, ...withoutKill } = safeDefinition;
    const definition = { ...withoutKill, idleWarnMs: 3_600_000 };
    expect(CustomCommandDefinitionSchema.safeParse(definition).success).toBe(true);
    const normalized = normalizeCustomCommand('review', definition);
    expect(normalized).not.toHaveProperty('idleKillMs');
    expect(NormalizedCustomCommandSchema.safeParse(normalized).success).toBe(true);
  });

  it('rejects a lone idleKillMs below the default idle warning', () => {
    const { idleWarnMs: _idleWarnMs, ...withoutWarn } = safeDefinition;
    const result = CustomCommandDefinitionSchema.safeParse({ ...withoutWarn, idleKillMs: 30_000 });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['idleKillMs']);
  });
});

const matchingRunner = {
  kind: 'shell',
  command: safeDefinition.executable,
  args: safeDefinition.argv,
  outputFormat: safeDefinition.outputFormat,
  idleWarnMs: safeDefinition.idleWarnMs,
  idleKillMs: safeDefinition.idleKillMs,
  env: safeDefinition.env,
} satisfies Config['planner'];

it.each([
  { seat: 'configured match', runner: matchingRunner, id: 'review' },
  { seat: 'different argv', runner: { ...matchingRunner, args: ['--text'] } },
  { seat: 'different env', runner: { ...matchingRunner, env: ['OTHER_TOKEN'] } },
  { seat: 'different format', runner: { ...matchingRunner, outputFormat: 'text' } },
  { seat: 'inline shell', runner: { ...matchingRunner, command: './inline-review' } },
  { seat: 'inline agent', runner: { ...matchingRunner, kind: 'agent' } },
  { seat: 'CLI', runner: { kind: 'cli', tool: 'codex' } },
  {
    seat: 'API',
    runner: {
      kind: 'api',
      provider: 'ollama',
      service: 'ollama',
      offering: 'local',
      model: 'local',
      apiBase: 'http://localhost:11434/v1',
    },
  },
] satisfies { seat: string; runner: Config['planner']; id?: string }[])(
  'configured lookup ignores unrelated inline seats and profiles ($seat)',
  ({ runner, id }) => {
    const reads: string[] = [];
    const config: Config = {
      ...createDefaultConfig(),
      customCommands: { review: safeDefinition },
      get planner() {
        reads.push('planner');
        return matchingRunner;
      },
      get reviewer() {
        reads.push('reviewer');
        return matchingRunner;
      },
      get implementer() {
        reads.push('implementer');
        return { ...matchingRunner, model: 'local' };
      },
      get implementerProfiles() {
        reads.push('profiles');
        return { profiles: { dormant: { ...matchingRunner, model: 'local' } } };
      },
    };

    expect.soft(findConfiguredCustomCommand(config, runner)?.id).toBe(id);
    expect(reads).toEqual([]);
  },
);
