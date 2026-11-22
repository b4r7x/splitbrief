import { aroundEach } from 'vitest';
import { activateHermeticCliPath } from './compatible-cli-shim.js';

export function isolateCliPathPerTest(): void {
  aroundEach(async (runTest) => {
    const restorePath = activateHermeticCliPath([]);
    try {
      await runTest();
    } finally {
      restorePath();
    }
  });
}
