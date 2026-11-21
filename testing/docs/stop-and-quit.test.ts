import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { StopIntent, StopPhase } from '../../src/stores/workflow/stop.js';

const storeGuide = readFileSync(new URL('../../docs/STORES-AND-UI.md', import.meta.url), 'utf8');
const stopStoreEntry = storeGuide.split('\n').find((line) => line.startsWith('- **stopStore**'));
const commandReference = readFileSync(
  new URL('../../docs/SLASH-COMMANDS-REFERENCE.md', import.meta.url),
  'utf8',
);
const quitEntry = commandReference.split('### `/quit`')[1]?.split('\n### ')[0];

describe('stop store guide', () => {
  it('omits the retired stop intent, phase, and action', () => {
    expect(stopStoreEntry).toBeDefined();
    expect(stopStoreEntry).not.toMatch(/`quit`|`forcing`|`markForcing\(\)`/);
  });

  it('lists the current stop intents', () => {
    const intents: readonly StopIntent[] = ['none', 'stop-now', 'pause-after-brief', 'end-run'];
    const documented = stopStoreEntry?.match(/`intent`[^()]*\(([^()]*)\)/)?.[1];
    expect(documented?.match(/(?<=`)[\w-]+(?=`)/g)).toEqual(intents);
  });

  it('lists the current stop phases', () => {
    const phases: readonly StopPhase[] = [
      'idle',
      'requested',
      'terminating',
      'settling',
      'parked',
      'ended',
      'failed',
    ];
    const documented = stopStoreEntry?.match(/`phase`[^()]*\(([^()]*)\)/)?.[1];
    expect(documented?.match(/(?<=`)[\w-]+(?=`)/g)).toEqual(phases);
  });

  it('lists the current stop phase actions', () => {
    const actions = stopStoreEntry?.split('Actions: ')[1];
    expect(actions?.match(/\bmark\w+\(\)/g)).toEqual(['markTerminating()', 'markSettling()']);
  });
});

describe('/quit reference', () => {
  it('says the stop message stays visible during a queued quit', () => {
    expect(quitEntry).toContain('keeps the current stop message');
    expect(quitEntry).not.toContain('Quitting · Stopping processes and saving session');
  });

  it.each([
    ['termination', /`Waiting for processes to exit`/],
    ['cleanup', /`Finishing cleanup and saving`/],
    ['a parked run', /exits when the run is parked/],
    ['an ended run', /exits when the run is [^.]*\bended\b/],
    ['a failed stop', /If cleanup fails[^.]*stays open[^.]*`\/stop to retry`/],
  ])('documents what happens for %s', (_state, description) => {
    expect(quitEntry).toMatch(description);
  });
});
