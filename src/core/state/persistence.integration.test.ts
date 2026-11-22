import { readFileSync, renameSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { commitWorkflowState } from '../../engine/orchestrator/state-ops/commit.js';
import { WORKFLOW_STATE_VERSION } from '../schemas/workflow/state.js';
import { readStateFile, serializedState, statePath } from './file.js';
import { createInitialState } from './machine.js';
import { loadState, loadStateWithRevision } from './persistence.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';

import { makeLegacyV3State } from '#testing/helpers/factories/workflow-state.js';

const fsBoundary = vi.hoisted((): { afterRead?: () => void } => ({}));
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync(...args: Parameters<typeof fs.readFileSync>) {
      const bytes = fs.readFileSync(...args);
      if (typeof args[0] === 'number' && fsBoundary.afterRead) {
        const afterRead = fsBoundary.afterRead;
        delete fsBoundary.afterRead;
        afterRead();
      }
      return bytes;
    },
  };
});

const tick = 1_700_000_000;
let projectDir: string;

afterEach(() => {
  delete fsBoundary.afterRead;
  cleanupTempDir(projectDir);
});

it.each(['atomic replacement', 'in-place edit'] as const)(
  'loads the current revision after an equal-length %s at the same mtime',
  (publication) => {
    projectDir = createTempDir('same-tick-state');
    const ref = { projectDir, sessionId: 'same-tick-state' };
    const first = { ...createInitialState('test brief'), stateRevision: 16 };
    saveState(ref, first);
    const path = statePath(ref);
    utimesSync(path, tick, tick);
    const previous = statSync(path, { bigint: true });
    expect(loadState(ref)?.stateRevision).toBe(16);

    if (publication === 'atomic replacement') {
      expect(commitWorkflowState({ ref, expected: first, next: first }).kind).toBe('committed');
    } else {
      const bytes = readFileSync(path, 'utf8');
      writeFileSync(path, bytes.replace('"stateRevision": 16', '"stateRevision": 17'));
    }
    utimesSync(path, tick, tick);
    const current = statSync(path, { bigint: true });
    expect(current.size).toBe(previous.size);
    expect(current.mtimeNs).toBe(previous.mtimeNs);
    expect(current.dev).toBe(previous.dev);
    expect(current.ino === previous.ino).toBe(publication === 'in-place edit');
    expect(JSON.parse(readFileSync(path, 'utf8')).stateRevision).toBe(17);
    expect(loadState(ref)?.stateRevision).toBe(17);
  },
);

it.each(['v3', 'current'] as const)(
  'test-written %s state is read by the normal loader',
  (version) => {
    projectDir = createTempDir('fixture-state');
    const ref = { projectDir, sessionId: 'fixture-state' };
    const state = version === 'v3' ? makeLegacyV3State() : createInitialState('fixture');
    saveState(ref, { ...state, stateRevision: 16 });
    const prior = loadStateWithRevision(ref);
    expect(prior).toMatchObject({
      kind: 'loaded',
      state: { stateRevision: version === 'v3' ? 1 : 16 },
    });

    saveState(ref, { ...state, stateRevision: 17, feature: 'rewritten fixture' });
    const file = readStateFile(statePath(ref));
    expect(file.kind).toBe('present');
    if (file.kind !== 'present') throw new Error(file.message);
    if (prior.kind !== 'loaded') throw new Error('Expected the first fixture revision');
    expect(file.revision).not.toEqual(prior.revision);
    expect(JSON.parse(file.bytes.toString('utf8')).stateVersion).toBe(
      version === 'v3' ? 3 : WORKFLOW_STATE_VERSION,
    );
    expect(loadStateWithRevision(ref)).toMatchObject({
      kind: 'loaded',
      state: {
        stateVersion: WORKFLOW_STATE_VERSION,
        stateRevision: version === 'v3' ? 1 : 17,
        feature: 'rewritten fixture',
      },
      revision: file.revision,
    });
  },
);

it('invalid or conflicting fixture write preserves the prior state', () => {
  projectDir = createTempDir('fixture-state-conflict');
  const ref = { projectDir, sessionId: 'fixture-state' };
  const path = statePath(ref);
  const state = { ...createInitialState('fixture'), stateRevision: 16 };
  saveState(ref, state);
  const before = loadStateWithRevision(ref);

  saveState(ref, { ...state, stateRevision: -1 });
  expect(loadStateWithRevision(ref)).toEqual(before);

  const competing = serializedState({ ...state, stateRevision: 17, feature: 'competing' });
  fsBoundary.afterRead = () => {
    writeFileSync(`${path}.replacement`, competing, { mode: 0o600 });
    renameSync(`${path}.replacement`, path);
  };
  saveState(ref, { ...state, stateRevision: 18 });
  expect(readFileSync(path)).toEqual(competing);
  expect(loadStateWithRevision(ref)).toMatchObject({
    kind: 'loaded',
    state: { feature: 'competing', stateRevision: 17 },
  });
});
