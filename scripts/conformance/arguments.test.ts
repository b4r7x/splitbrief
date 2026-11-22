import { expect, it, vi } from 'vitest';
import { main as cliConformance } from '../cli-conformance.js';
import { main as providerConformance } from '../provider-conformance.js';

it.each([
  {
    invalid: 'missing record',
    args: ['raw', '--contract-json', '{}'],
    message: '--record is required',
  },
  { invalid: 'wrong mode', args: ['capture', '--record', 'unused.json'], message: 'mode must be' },
  {
    invalid: 'duplicate option',
    args: ['raw', '--contract-json', '{}', '--record', 'unused.json', '--record', 'unused.json'],
    message: '--record may appear once',
  },
])('both entry points retain their usage failure for $invalid', async ({ args, message }) => {
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  try {
    expect(await cliConformance(args)).toBe(1);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(new RegExp(`^${message}.*Usage: cli-conformance`)),
    );
    stderr.mockClear();
    expect(await providerConformance(args)).toBe(1);
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(new RegExp(`^${message}.*Usage: provider-conformance`)),
    );
  } finally {
    stderr.mockRestore();
  }
});
