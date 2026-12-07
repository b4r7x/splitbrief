import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { RUN_PATCH_FILE, reviewChangeFile, sessionDir } from '../../../src/core/paths.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readReviewChanges } from '../../../src/core/evidence/review-changes.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { showRunDiff } from '../../../src/features/workflow/result/show-diff.js';
import { writeFakeNodeCli } from '#testing/helpers/command-shim.js';
import { hermeticPath } from '#testing/helpers/compatible-cli-shim.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { stubSignInHome } from '#testing/helpers/sign-in-home.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import { cli } from '../helpers/stop-continue-fixture.js';

const taste = '.commandcode/taste/taste.md';
const model = 'deepseek/deepseek-v4-flash';
const modelList = readFileSync(
  new URL('../../fixtures/command-code/list-models.txt', import.meta.url),
  'utf8',
);
let tmp: string;

afterEach(() => {
  vi.unstubAllEnvs();
  cleanupTempDir(tmp);
});

it.each([
  {
    name: 'PLAN creates the empty taste file',
    planner: 'cmd',
    isolation: 'worktree',
    profile: null,
  },
  {
    name: 'BUILD recreates the empty file that PLAN generated',
    planner: 'cmd',
    isolation: 'worktree',
    profile: null,
    recreate: true,
  },
  {
    name: 'A2b review requests a named cleanup and reviews the recreated file',
    planner: 'cmd',
    isolation: 'worktree',
    profile: null,
    cleanup: 'recreate',
  },
  {
    name: 'a named cleanup leaves the generated file untouched',
    planner: 'cmd',
    isolation: 'worktree',
    profile: null,
    cleanup: 'untouched',
  },
  {
    name: 'BUILD fills an empty base profile',
    planner: 'shell',
    isolation: 'worktree',
    baseProfile: '',
    profile: 'Use plain functions.\n',
  },
  {
    name: 'BUILD clears a base profile',
    planner: 'shell',
    isolation: 'worktree',
    baseProfile: 'Use plain functions.\n',
    profile: '',
  },
  {
    name: 'BUILD creates the empty taste file',
    planner: 'shell',
    isolation: 'worktree',
    profile: null,
  },
  {
    name: 'a staged copy keeps tool state out of the result',
    planner: 'shell',
    isolation: 'staged-copy',
    profile: null,
  },
  {
    name: 'a staged copy keeps a profile staged in the checkout after review',
    planner: 'shell',
    isolation: 'staged-copy',
    profile: null,
    stageCheckout: true,
  },
  {
    name: 'the brief requests a link to the note',
    planner: 'shell',
    isolation: 'worktree',
    profile: 'link',
  },
  {
    name: 'a requested empty profile written by rename stays hidden',
    planner: 'cmd',
    isolation: 'worktree',
    profile: '',
    rename: true,
  },
  {
    name: 'the brief requests a nonempty profile',
    planner: 'shell',
    isolation: 'worktree',
    profile: 'Use plain functions.\n',
  },
  {
    name: 'the brief requests the empty profile after Command Code PLAN',
    planner: 'cmd',
    isolation: 'worktree',
    profile: '',
  },
  {
    name: 'the brief requests an empty profile',
    planner: 'shell',
    isolation: 'staged-copy',
    profile: '',
  },
] as const)('$name', async (scenario) => {
  const { planner, isolation, profile } = scenario;
  tmp = createTempDir('cmd-taste');
  const target = { projectDir: join(tmp, 'project'), stateHome: join(tmp, 'state') };
  const requested = profile === null ? ['note.txt'] : [taste, 'note.txt'];
  const keepProfile = !!profile || 'baseProfile' in scenario;
  const expected = keepProfile ? [taste, 'note.txt'] : ['note.txt'];
  const plan = {
    result: makePlanProposal({
      tasks: [
        makeTaskSpec({
          suggestedFiles: requested,
          checks: [{ id: 'K1', kind: 'cmd', value: 'node --version' }],
        }),
      ],
    }),
  };
  const review = passingVerdict({ kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] });
  const cleanup = 'cleanup' in scenario;
  const reviews = join(tmp, 'reviews.jsonl');
  const cleanupTitle = 'Remove the generated taste file';
  const cleanupReview = {
    ...review,
    findings: [
      {
        id: 'F1',
        kind: 'defect',
        severity: 'blocking',
        taskId: 'T001',
        criterionId: null,
        file: taste,
        line: null,
        text: cleanupTitle,
        acceptance: null,
        checkIds: null,
      },
    ],
    fixTasks: [
      {
        ...makeTaskSpec({
          id: 'T002',
          title: cleanupTitle,
          intent: cleanupTitle,
          suggestedFiles: [taste],
          criteria: [],
          checks: [{ id: 'K2', kind: 'cmd', value: 'node --version' }],
        }),
        findingIds: ['F1'],
      },
    ],
  };
  const reviewedFix = passingVerdict({
    kind: 'final',
    taskIds: ['T001', 'T002'],
    criterionIds: ['C1'],
  });
  const reply = `prompt.includes('Final Implementation Review') ? ${JSON.stringify(review)} : ${JSON.stringify(plan)}`;
  const seed = {
    'note.txt': 'before\n',
    ...('baseProfile' in scenario && { [taste]: scenario.baseProfile }),
    'plan.cjs': `const prompt = require('node:fs').readFileSync(0, 'utf8'); console.log(JSON.stringify(${reply}));`,
  };
  createTestGitRepo(target.projectDir, seed);
  const bin = join(tmp, 'bin');
  mkdirSync(bin);
  await stubSignInHome(join(tmp, 'home'), ['command-code']);
  vi.stubEnv('PATH', hermeticPath([bin]));
  writeFakeNodeCli(
    bin,
    'cmd',
    `
const { mkdirSync, writeFileSync, existsSync, readFileSync } = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) console.log('1.94.0');
else if (args.includes('status')) console.log(JSON.stringify({ authenticated: true, model: ${JSON.stringify(model)}, version:'1.94.0', user:'fixture', context_window:1000000 }));
else if (args.includes('--list-models')) console.log(${JSON.stringify(modelList)});
else if (args.includes('-p')) {
  const prompt = readFileSync(0, 'utf8');
  const build = args.includes('--yolo');
  const taste = ${JSON.stringify(taste)};
  mkdirSync(${JSON.stringify(dirname(taste))}, { recursive:true });
  if (build) {
    if (${'recreate' in scenario}) require('node:fs').unlinkSync(taste);
    if (${cleanup} && prompt.includes('## Task: ' + ${JSON.stringify(cleanupTitle)})) {
      if (${cleanup && scenario.cleanup === 'recreate'}) require('node:fs').unlinkSync(taste);
      writeFileSync(${JSON.stringify(join(tmp, 'cleanup-prompt'))}, prompt);
    }
    else writeFileSync('note.txt', 'after\\n');
    if (${profile === 'link'}) require('node:fs').symlinkSync('../../note.txt', taste);
    else if (${'rename' in scenario}) {
      writeFileSync(taste + '.new', '');
      require('node:fs').renameSync(taste + '.new', taste);
    } else if (${profile !== null}) writeFileSync(taste, ${JSON.stringify(profile ?? '')});
  }
  if (!existsSync(taste)) writeFileSync(taste, '');
  let answer = build ? 'Updated the note.' : JSON.stringify(${reply});
  if (${cleanup} && !build && prompt.includes('Final Implementation Review')) {
    const fs = require('node:fs');
    const reviewDir = '.splitbrief/reviews';
    const diff = readFileSync(reviewDir + '/' + fs.readdirSync(reviewDir).find(file => file.endsWith('.diff')), 'utf8');
    const first = !existsSync(${JSON.stringify(reviews)});
    fs.appendFileSync(${JSON.stringify(reviews)}, JSON.stringify(diff) + '\\n');
    answer = JSON.stringify(first ? ${JSON.stringify(cleanupReview)} : ${JSON.stringify(reviewedFix)});
  }
  console.log(JSON.stringify({ type:'result', subtype:'success', finalText: answer }));
} else console.log('Command Code CLI');`,
  );
  const cmd = { kind: 'cli', tool: 'command-code', model } as const;
  const shell = {
    kind: 'shell',
    command: 'node',
    args: ['./plan.cjs'],
    outputFormat: 'text',
  } as const;
  writeConfig(
    target.projectDir,
    makeConfig({
      planner: planner === 'cmd' ? cmd : { ...shell, args: [...shell.args] },
      implementer: cmd,
      workflow: { isolation, approve: 'none' },
      validation: { endChecks: false },
    }),
  );

  const run = await cli(target, ['start', 'Update the note']);
  expect(run.exitCode, run.stderr).toBe(0);
  const sessionId = readActive(target.projectDir);
  if (!sessionId) throw new Error('Missing run');
  const ref = { projectDir: target.projectDir, sessionId };
  const state = loadState(ref);
  expect(state?.pendingRecovery, run.stderr).toBeFalsy();
  if (!state?.workspace) throw new Error('Missing workspace');
  if (profile === 'link')
    expect(readlinkSync(join(state.workspace.path, taste))).toBe('../../note.txt');
  else expect(readFileSync(join(state.workspace.path, taste), 'utf8')).toBe(profile ?? '');
  const dir = sessionDir(target.projectDir, sessionId);
  const { events } = await readRunEvents(ref);
  if (cleanup) {
    expect(readFileSync(join(tmp, 'cleanup-prompt'), 'utf8')).toContain(taste);
    expect(state.tasks.map((task) => task.suggestedFiles)).toEqual([['note.txt'], [taste]]);
    const diffs: string[] = readFileSync(reviews, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(diffs).toHaveLength(2);
    expect.soft(diffs[1]).toContain('note.txt');
    expect.soft(diffs[1]).not.toContain('a/' + taste);
    const calls = events.filter((event) => event.type === 'implementer_generate_done');
    expect.soft(calls.map((call) => call.files)).toEqual([['note.txt'], []]);
  }
  const done = events.find((event) => event.type === 'implementer_generate_done');
  expect.soft(done?.files?.toSorted()).toEqual(expected);
  expect
    .soft(
      readReviewChanges(ref)
        ?.changes.map((change) => change.path)
        .sort(),
    )
    .toEqual(expected);
  expect
    .soft(JSON.parse(readFileSync(join(dir, 'drift-report.json'), 'utf8')).changedFiles.sort())
    .toEqual(expected);
  const packet = JSON.parse(readFileSync(join(dir, 'review-packet.json'), 'utf8'));
  expect.soft(packet.changes.changedFiles.toSorted()).toEqual(expected);
  if (planner === 'cmd') {
    const reviewDiff = readFileSync(
      join(state.workspace.path, reviewChangeFile(sessionId)),
      'utf8',
    );
    expect.soft(reviewDiff).toContain('note.txt');
    expect.soft(reviewDiff.includes(taste)).toBe(keepProfile);
  }
  const checkoutPath = join(target.projectDir, taste);
  if ('stageCheckout' in scenario) {
    // The note's original bytes already have a blob in the checkout.
    const staged = join(tmp, 'staged');
    createTestGitRepo(staged, { ...seed, [taste]: seed['note.txt'] });
    mkdirSync(dirname(checkoutPath), { recursive: true });
    writeFileSync(checkoutPath, seed['note.txt']);
    copyFileSync(join(staged, '.git/index'), join(target.projectDir, '.git/index'));
  }
  vi.stubEnv('VISUAL', 'cursor');
  let shown = '';
  await showRunDiff(readRunRecord(ref, false), (_cmd, args) => {
    shown = readFileSync(args.at(-1) ?? '', 'utf8');
    const editor = new EventEmitter();
    queueMicrotask(() => editor.emit('close', 0, null));
    return editor;
  });
  expect.soft(shown).toContain('+after');
  expect.soft(shown.includes(taste)).toBe(keepProfile);
  expect(readFileSync(join(dir, RUN_PATCH_FILE), 'utf8')).toBe(shown);
  if ('baseProfile' in scenario) {
    expect(shown).not.toContain('new file mode');
    expect(shown).not.toContain('deleted file mode');
    execFileSync('git', ['apply', '--check', '-'], { cwd: target.projectDir, input: shown });
  }
  const applied = await cli(target, ['continue', sessionId, '--action', 'apply']);
  expect(applied.exitCode, applied.stderr).toBe(0);
  expect(readFileSync(join(target.projectDir, 'note.txt'), 'utf8')).toBe('after\n');
  if ('stageCheckout' in scenario) {
    expect(readFileSync(checkoutPath, 'utf8')).toBe(seed['note.txt']);
    expect(
      execFileSync('git', ['show', ':' + taste], { cwd: target.projectDir, encoding: 'utf8' }),
    ).toBe(seed['note.txt']);
  } else if (profile === 'link') expect(readlinkSync(checkoutPath)).toBe('../../note.txt');
  else if (keepProfile) expect(readFileSync(checkoutPath, 'utf8')).toBe(profile);
  else expect(existsSync(checkoutPath)).toBe(false);
});
