import { describe, it, expect, vi } from 'vitest';
import { Command, InvalidArgumentError } from 'commander';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { registerReviewCommand } from '../commands/review.js';
import { parseSeatSpecOption } from './seat-spec.js';

vi.mock('../setup.js', () => ({
  assertGitRepo: () => Promise.resolve(),
  canonicalizeProjectDir: () => Promise.resolve('/project'),
  ensureHeadlessConfig: () => Promise.resolve(undefined),
  loadConfigOrExit: () => ({ config: makeConfig(), loaderDiagnostics: [] }),
}));
vi.mock('../../lib/git/files.js', () => ({ getGitStatus: () => ({ not_added: [] }) }));
vi.mock('../../lib/git/diff.js', () => ({ getCurrentDiff: () => '' }));

describe('parseSeatSpecOption', () => {
  it.each([
    { spec: 'codex', expected: { tool: 'codex' } },
    { spec: 'codex@high', expected: { tool: 'codex', effort: 'high' } },
    {
      spec: 'cmd:deepseek/deepseek-v4-flash',
      expected: { tool: 'cmd', model: 'deepseek/deepseek-v4-flash' },
    },
    {
      spec: 'opencode:opencode-go/kimi-k3@high',
      expected: { tool: 'opencode', model: 'opencode-go/kimi-k3', variant: 'high' },
    },
    { spec: 'kilo-code@max', expected: { tool: 'kilo-code', variant: 'max' } },
    { spec: 'cursor@high', expected: { tool: 'cursor', effort: 'high' } },
    {
      spec: 'cursor:gpt-5.3-codex-high',
      expected: { tool: 'cursor', model: 'gpt-5.3-codex-high' },
    },
  ])('reads $spec', ({ spec, expected }) => {
    expect(parseSeatSpecOption(spec)).toEqual(expected);
  });

  it('splits on the first colon, so a model id may carry its own', () => {
    expect(parseSeatSpecOption('api:openai:gpt-5')).toEqual({ tool: 'api', model: 'openai:gpt-5' });
  });

  it('lets the review command diagnose a misspelled tool even when there is no diff', async () => {
    const program = new Command().exitOverride();
    registerReviewCommand(program);

    await expect(
      program.parseAsync(['review', '--reviewer', 'claud-code'], { from: 'user' }),
    ).rejects.toThrow("unknown tool 'claud-code' — did you mean claude-code?");
  });

  it.each(['', '@high', ':model', 'codex:', 'codex@'])('rejects %j', (spec) => {
    expect(() => parseSeatSpecOption(spec)).toThrow(InvalidArgumentError);
  });
});
