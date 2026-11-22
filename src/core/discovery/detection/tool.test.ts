import { describe, expect, it } from 'vitest';
import { API_PROVIDER_CATALOG, KNOWN_API_PROVIDER_IDS } from '../../providers/api-catalog.js';
import { PROVIDER_DETECTION_FAILURE_KINDS, ProviderDetectionSchema } from './tool.js';

describe('provider detection schema', () => {
  it('round-trips provider model metadata', () => {
    const detection = {
      provider: 'ollama',
      available: true,
      models: [
        {
          id: 'model-1',
          contextLength: 200_000,
          maxOutputTokens: 16_000,

          supportsTemperature: true,
          supportsReasoning: true,
          supportsImages: true,
          capabilities: ['tools'],
          releaseDate: '2026-07-31',
        },
      ],
      isLocal: true,
      hasKey: true,
    } as const;

    expect(ProviderDetectionSchema.parse(JSON.parse(JSON.stringify(detection)) as unknown)).toEqual(
      detection,
    );
  });

  it.each(KNOWN_API_PROVIDER_IDS)('accepts API provider detection for %s', (provider) => {
    expect(
      ProviderDetectionSchema.safeParse({
        provider,
        available: true,
        isLocal: API_PROVIDER_CATALOG[provider].offering === 'local',
      }).success,
    ).toBe(true);
  });

  it.each(['claude-code', 'shell', 'agent'])(
    'rejects non-API runner ID %s as provider detection',
    (provider) => {
      expect(
        ProviderDetectionSchema.safeParse({
          provider,
          available: true,
          isLocal: false,
        }).success,
      ).toBe(false);
    },
  );

  it.each(PROVIDER_DETECTION_FAILURE_KINDS)('round-trips a %s provider failure', (failure) => {
    const detection = {
      provider: 'ollama',
      available: false,
      isLocal: true,
      hasKey: true,
      failure,
      error: 'Provider model discovery failed.',
    } as const;

    expect(ProviderDetectionSchema.parse(JSON.parse(JSON.stringify(detection)) as unknown)).toEqual(
      detection,
    );
  });

  it('accepts cached provider payloads that predate the failure field', () => {
    const legacy = {
      provider: 'ollama',
      available: false,
      isLocal: true,
      hasKey: false,
      error: 'Provider credential is not configured.',
    };

    const parsed = ProviderDetectionSchema.parse(legacy);
    expect(parsed).toEqual(legacy);
    expect(parsed.failure).toBeUndefined();
  });

  it('rejects provider failure values outside the known kinds', () => {
    expect(
      ProviderDetectionSchema.safeParse({
        provider: 'ollama',
        available: false,
        isLocal: true,
        failure: 'unreachable',
      }).success,
    ).toBe(false);
  });
});
