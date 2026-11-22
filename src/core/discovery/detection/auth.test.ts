import { describe, expect, it } from 'vitest';
import { cliProviderAuthFacts, CliProviderAuthSchema } from './auth.js';

describe('detection schemas', () => {
  it('rejects a credential value in a provider fact', () => {
    expect(
      CliProviderAuthSchema.safeParse({
        kind: 'read',
        facts: [{ provider: 'OpenAI', source: 'env', envVar: 'OPENAI_API_KEY', value: 'private' }],
      }).success,
    ).toBe(false);
  });

  it('counts an empty listing as zero facts and an unreadable one as nothing', () => {
    const facts = [{ provider: 'OpenAI', source: 'oauth' as const }];

    expect(cliProviderAuthFacts({ kind: 'read', facts })).toEqual(facts);
    expect(cliProviderAuthFacts({ kind: 'empty' })).toEqual([]);
    expect(cliProviderAuthFacts({ kind: 'unreadable', reason: 'timeout' })).toBeUndefined();
    expect(cliProviderAuthFacts(undefined)).toBeUndefined();
  });
});
