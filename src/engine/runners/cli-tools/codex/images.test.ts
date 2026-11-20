import { describe, expect, it } from 'vitest';
import { codexImplementerAdapter, codexPlannerAdapter } from './adapter.js';

const firstImage = '/tmp/dashboard.png';
const secondImage = '/tmp/settings panel.png';
const thread = 'reported-codex-thread';
const projectDir = '/project';
const schema = { json: {}, path: '/tmp/plan schema.json' };
const options = {
  projectDir,
  model: 'gpt-5-codex',
  effort: 'high',
  configuredArgs: [],
} as const;

const model = ['--model', options.model];
const effort = ['-c', 'model_reasoning_effort=high'];
const approval = ['--ask-for-approval', 'never'];
const plannerOutput = ['--ignore-user-config', '--ignore-rules', '--json'];
const plannerSchema = ['--output-schema', schema.path];
const cwdAndStdin = ['--cd', projectDir, '-'];
const freshPlanPrefix = [...model, ...effort, '--sandbox', 'read-only', ...approval, 'exec'];
const resumedPlanPrefix = [...effort, '--sandbox', 'read-only', ...approval, 'exec', 'resume'];
const buildPrefix = [...model, ...effort, '--sandbox', 'workspace-write', ...approval, 'exec'];
const buildSuffix = ['--ignore-user-config', '--json', '--skip-git-repo-check', ...cwdAndStdin];

function freshPlan(imagePaths?: readonly string[]) {
  return codexPlannerAdapter.buildArgs({
    ...options,
    sessionId: null,
    schema,
    ...(imagePaths === undefined ? {} : { imagePaths }),
  });
}

function resumedPlan(imagePaths?: readonly string[]) {
  return codexPlannerAdapter.buildArgs({
    ...options,
    sessionId: thread,
    schema,
    ...(imagePaths === undefined ? {} : { imagePaths }),
  });
}

function freshOneShot(imagePaths?: readonly string[]) {
  return codexPlannerAdapter.buildArgs({
    ...options,
    sessionId: null,
    ...(imagePaths === undefined ? {} : { imagePaths }),
  });
}

function build(imagePaths?: readonly string[]) {
  return codexImplementerAdapter.buildArgs({
    ...options,
    ...(imagePaths === undefined ? {} : { imagePaths }),
  });
}

describe('Codex image arguments', () => {
  it.each([
    { count: 'one', paths: [secondImage], pairs: ['--image', secondImage] },
    {
      count: 'two',
      paths: [firstImage, secondImage],
      pairs: ['--image', firstImage, '--image', secondImage],
    },
  ])('resumed PLAN passes $count current images before the session operand', ({ paths, pairs }) => {
    expect(resumedPlan(paths)).toEqual([
      ...resumedPlanPrefix,
      ...pairs,
      ...model,
      ...plannerOutput,
      ...plannerSchema,
      thread,
      '-',
    ]);
  });

  describe.each([
    {
      name: 'fresh PLAN',
      args: freshPlan,
      expected: [...freshPlanPrefix, ...plannerOutput, ...plannerSchema, ...cwdAndStdin],
    },
    {
      name: 'fresh one-shot',
      args: freshOneShot,
      expected: [...freshPlanPrefix, ...plannerOutput, ...cwdAndStdin],
    },
    {
      name: 'resumed PLAN',
      args: resumedPlan,
      expected: [...resumedPlanPrefix, ...model, ...plannerOutput, ...plannerSchema, thread, '-'],
    },
    { name: 'BUILD', args: build, expected: [...buildPrefix, ...buildSuffix] },
  ])('$name', ({ args, expected }) => {
    it.each([
      { kind: 'omitted', imagePaths: undefined },
      { kind: 'empty', imagePaths: [] },
    ])('with $kind images emits no image option', ({ imagePaths }) => {
      expect(args(imagePaths)).toEqual(expected);
    });
  });

  it('fresh PLAN and BUILD preserve ordered image pairs', () => {
    const paths = [firstImage, secondImage];
    const pairs = ['--image', firstImage, '--image', secondImage];
    expect({ plan: freshPlan(paths), oneShot: freshOneShot(paths), build: build(paths) }).toEqual({
      plan: [...freshPlanPrefix, ...pairs, ...plannerOutput, ...plannerSchema, ...cwdAndStdin],
      oneShot: [...freshPlanPrefix, ...pairs, ...plannerOutput, ...cwdAndStdin],
      build: [...buildPrefix, ...pairs, ...buildSuffix],
    });
  });
});
