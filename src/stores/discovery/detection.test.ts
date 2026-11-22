import { beforeEach, describe, expect, it } from 'vitest';
import { cliDetectionFor } from '#testing/helpers/factories/detection.js';
import type { ProviderDetection } from '../../core/discovery/detection/tool.js';
import { detectionStore } from './detection.js';

describe('detectionStore', () => {
  beforeEach(() => {
    detectionStore.reset();
  });

  it('clones canonical CLI facts and nested provider data on ingress', () => {
    const original = cliDetectionFor('ready', 'claude-code');
    const compatibility = {
      kind: 'compatible' as const,
      installedVersion: '2.4.0',
      testedVersion: '2.4.0',
    };
    if (original.evidence.executable.kind !== 'trusted')
      throw new Error('Expected trusted fixture');
    const identity = { ...original.evidence.executable.identity };
    const cliTools = [
      {
        ...original,
        evidence: {
          ...original.evidence,
          compatibility,
          executable: { kind: 'trusted' as const, identity },
        },
      },
    ];
    const providers: ProviderDetection[] = [
      {
        provider: 'ollama',
        available: true,
        isLocal: true,
        models: [{ id: 'qwen', capabilities: ['tools'] }],
      },
    ];

    detectionStore.setDetection({ cliTools, providers });
    compatibility.installedVersion = 'mutated';
    identity.fingerprint = 'mutated';
    providers[0]?.models?.[0]?.capabilities?.push('mutated');

    const actual = detectionStore.get().cliTools[0]?.evidence;
    expect(actual?.compatibility).toMatchObject({ installedVersion: '2.4.0' });
    expect(actual?.executable).toEqual(original.evidence.executable);
    expect(detectionStore.get().providers[0]?.models?.[0]?.capabilities).toEqual(['tools']);
  });
});
