import type { CliToolDetection, ProviderDetection } from './detection/tool.js';
import { cloneDetectedModel } from './clone-model.js';

export function cloneCliToolDetection(cli: CliToolDetection): CliToolDetection {
  return structuredClone(cli);
}

export function cloneProviderDetection(provider: ProviderDetection): ProviderDetection {
  return {
    ...provider,
    ...(provider.models === undefined ? {} : { models: provider.models.map(cloneDetectedModel) }),
  };
}
