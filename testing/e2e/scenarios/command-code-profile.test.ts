import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { reviewChangeFile, sessionDir } from '../../../src/core/paths.js';
import { createEvidenceLedger } from '../../../src/core/evidence/ledger-state.js';
import { readReviewChanges } from '../../../src/core/evidence/review-changes.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { hermeticPath } from '#testing/helpers/compatible-cli-shim.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { stubSignInHome } from '#testing/helpers/sign-in-home.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import { cli } from '../helpers/stop-continue-fixture.js';

const taste = '.commandcode/taste/taste.md';
const model = 'deepseek/deepseek-v4-flash';
let tmp: string;

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDir(tmp);
});

async function fixture(mode: 'init' | 'clear' | 'halt' | 'two' | 'questions') {
  tmp = createTempDir('cmd-profile');
  const target = {
    projectDir: join(tmp, 'project'),
    stateHome: join(tmp, 'state'),
    builtCli: true as const,
  };
  createTestGitRepo(target.projectDir, {
    'note.txt': 'before\n',
    ...(mode === 'clear' && { [taste]: 'My profile' }),
  });
  const bin = join(tmp, 'bin');
  mkdirSync(bin);
  await stubSignInHome(join(tmp, 'home'), ['command-code']);
  vi.stubEnv('PATH', hermeticPath([bin]));
  const tasks = [
    makeTaskSpec({
      title: 'Write the profile',
      suggestedFiles: mode === 'two' ? [taste, 'note.txt'] : ['note.txt'],
      checks: [{ id: 'K1', kind: 'cmd', value: 'node --version' }],
    }),
  ];
  if (mode === 'two')
    tasks.push(
      makeTaskSpec({
        id: 'T002',
        title: 'Clear the profile',
        batch: 2,
        dependsOn: ['T001'],
        criteria: ['C2'],
        suggestedFiles: [taste, 'note.txt'],
        checks: [{ id: 'K2', kind: 'cmd', value: 'node --version' }],
      }),
    );
  const plan = {
    result: makePlanProposal({
      tasks,
      ...(mode === 'two' && {
        criteria: [
          { id: 'C1', text: 'Write note one.', checkIds: ['K1'] },
          { id: 'C2', text: 'Write note two.', checkIds: ['K2'] },
        ],
      }),
    }),
  };
  const verdict = passingVerdict({
    kind: 'final',
    taskIds: mode === 'two' ? ['T001', 'T002'] : [],
    criterionIds: mode === 'two' ? ['C1', 'C2'] : [],
  });
  const models = readFileSync(
    new URL('../../fixtures/command-code/list-models.txt', import.meta.url),
    'utf8',
  );
  writeFakeNodeCli(
    bin,
    'cmd',
    `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) console.log('1.94.0');
else if (args.includes('status')) console.log(JSON.stringify({ authenticated:true, model:${JSON.stringify(model)}, version:'1.94.0', user:'fixture', context_window:1000000 }));
else if (args.includes('--list-models')) console.log(${JSON.stringify(models)});
else if (args.includes('-p')) {
  const prompt = fs.readFileSync(0,'utf8');
  const path = ${JSON.stringify(taste)};
  const firstCall = !fs.existsSync('.commandcode/taste');
  if (firstCall) {
    fs.mkdirSync('.commandcode/taste',{recursive:true});
    fs.writeFileSync(path,'');
  }
  if (${mode === 'clear'}) fs.writeFileSync(path,'');
  let answer;
  if (args.includes('--yolo')) {
    if (${mode === 'halt'}) { console.error('Error: not logged in'); process.exit(1); }
    const first = prompt.includes('## Task: Write the profile');
    fs.writeFileSync(path, first ? 'User text.' : '');
    fs.writeFileSync('note.txt',first ? 'one' : 'two');
    answer = 'Updated the note and profile.';
  } else answer = JSON.stringify(prompt.includes('Final Implementation Review') ? ${JSON.stringify(verdict)} : ${JSON.stringify(plan)});
  if (${mode === 'questions'}) {
    if (firstCall) answer = JSON.stringify({result:{kind:'questions',questions:[{id:'note',text:'Update note?',choices:null,default:'Yes'}]}});
    else fs.unlinkSync(path);
  }
  console.log(JSON.stringify({type:'result',subtype:'success',finalText:answer}));
} else console.log('Command Code CLI');`,
  );
  const seat = { kind: 'cli', tool: 'command-code', model } as const;
  writeConfig(
    target.projectDir,
    makeConfig({
      planner: seat,
      implementer: seat,
      workflow: { approve: 'none', isolation: 'worktree' },
      validation: { endChecks: false },
    }),
  );
  return target;
}

it.each(['spec', 'review'] as const)('standalone %s saves its first result', async (command) => {
  const target = await fixture('init');
  writeFileSync(join(target.projectDir, 'note.txt'), 'after\n');
  const result = await cli(target, command === 'spec' ? ['spec', 'Update the note'] : ['review']);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(readFileSync(join(target.projectDir, taste), 'utf8')).toBe('');
  const root = join(target.projectDir, '.splitbrief', command === 'spec' ? 'sessions' : 'reviews');
  const dir = readdirSync(root)
    .map((name) => join(root, name))
    .find((path) => existsSync(join(path, command === 'spec' ? 'plan.json' : 'review.md')));
  if (!dir) throw new Error('Missing saved result');
  if (command === 'spec') {
    expect(JSON.parse(readFileSync(join(dir, 'plan.json'), 'utf8')).tasks[0].id).toBe('T001');
    expect(readFileSync(join(dir, 'tasks.md'), 'utf8')).toContain('id: T001');
  } else expect(readFileSync(join(dir, 'review.md'), 'utf8')).toContain('### Verdict\n\npass');
});

it('standalone spec keeps the first presence through a question', async () => {
  const target = await fixture('questions');
  const result = await cli(target, ['spec', 'Update the note']);
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain('Update note?');
  expect(existsSync(join(target.projectDir, taste))).toBe(false);
});

it.each(['spec', 'review'] as const)(
  'standalone %s rejects a real profile edit',
  async (command) => {
    const target = await fixture('clear');
    writeFileSync(join(target.projectDir, 'note.txt'), 'after\n');
    const result = await cli(target, command === 'spec' ? ['spec', 'Update the note'] : ['review']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('unexpected filesystem mutations: ' + taste);
  },
);

it('records both profile changes and reviews only the surviving note', async () => {
  const target = await fixture('two');
  const result = await cli(target, ['start', 'Update the note']);
  expect(result.exitCode, result.stderr).toBe(0);
  const sessionId = readActive(target.projectDir);
  if (!sessionId) throw new Error('Missing run');
  const ref = { ...target, sessionId };
  const state = loadState(ref);
  if (!state?.workspace) throw new Error('Missing workspace');
  const changes = readReviewChanges(ref)?.changes.filter((change) => change.path === taste);
  const bytes = { base64: Buffer.from('User text.').toString('base64') };
  expect.soft(changes).toMatchObject([
    { taskId: 'T001', before: null, after: bytes },
    { taskId: 'T002', before: bytes, after: null },
  ]);
  const diff = readFileSync(join(state.workspace.path, reviewChangeFile(sessionId)), 'utf8');
  expect.soft(diff).toContain('+two');
  expect.soft(diff).not.toContain(taste);
  const packet = JSON.parse(
    readFileSync(join(sessionDir(target.projectDir, sessionId), 'review-packet.json'), 'utf8'),
  );
  expect.soft(packet.changes).toMatchObject({
    changedFiles: ['note.txt'],
    provenance: { promotedFiles: ['note.txt'], workspaceFiles: ['note.txt'], uncertainFiles: [] },
  });
  const applied = await cli(target, ['continue', sessionId, '--action', 'apply']);
  expect(applied.exitCode, applied.stderr).toBe(0);
  expect(readFileSync(join(target.projectDir, 'note.txt'), 'utf8')).toBe('two');
  expect(existsSync(join(target.projectDir, taste))).toBe(false);
});

it.each(['skip', 'skip without lineage', 'end-run'])(
  '%s closes a halted brief with no changes',
  async (action) => {
    const target = await fixture('halt');
    await cli(target, ['start', 'Update the note', '--on-seat-down', 'halt']);
    const sessionId = readActive(target.projectDir);
    if (!sessionId) throw new Error('Missing run');
    const dir = sessionDir(target.projectDir, sessionId);
    const stateFile = join(dir, 'state.json');
    const state = JSON.parse(readFileSync(stateFile, 'utf8'));
    expect(state.pendingRecovery).toBeTruthy();
    expect(readFileSync(join(state.workspace.path, taste), 'utf8')).toBe('');
    if (action === 'skip without lineage') {
      // An older run can have an attributed edit and no lineage record.
      const ledger = createEvidenceLedger({
        sessionId,
        feature: state.feature,
        tasks: state.tasks,
      });
      const [task] = ledger.tasks;
      if (!task) throw new Error('Missing brief');
      task.changedFiles = [taste];
      writeFileSync(join(dir, 'evidence.json'), JSON.stringify(ledger));
      delete state.lineages;
      writeFileSync(stateFile, JSON.stringify(state));
    }
    const closed = await cli(target, [
      'continue',
      sessionId,
      '--action',
      action === 'end-run' ? action : 'skip',
    ]);
    expect(closed.exitCode, closed.stderr).toBe(0);
    expect
      .soft(JSON.parse(readFileSync(join(dir, 'evidence.json'), 'utf8')).tasks[0].changedFiles)
      .toEqual([]);
    expect.soft(readReviewChanges({ ...target, sessionId })?.changes ?? []).toEqual([]);
    expect
      .soft(JSON.parse(readFileSync(join(dir, 'summary.json'), 'utf8')).summary.changedFiles)
      .toEqual([]);
  },
);
