import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ImplementerConfig } from '../../../core/schemas/runner/implementer.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makeOpenAiSseResponse } from '#testing/helpers/faux/openai-sse.js';
import { withLocalCatalog } from '#testing/helpers/faux/local-catalog.js';
import { createApiImplementer } from '../../implementers/api.js';
import { taskPrompt } from '../../implementers/pipeline/prompt.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import {
  makeBusRecorder,
  makeCallbacks,
  makePlanner,
} from '#testing/helpers/orchestrator-factories.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { makePlanProposal } from '#testing/helpers/factories/plan.js';
import { planQuestionsFrom, typedCallAnswering } from '#testing/helpers/typed-planner.js';
import { createInitialState } from '../../../core/state/machine.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { plainUserMessage } from '../../../core/types/user-input.js';
import { createRunIsolation } from '../isolation/create.js';
import { runPlanningSession } from '../planning/session.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { formatRetryPrompt, formatTaskPrompt } from '../../spec/prompts/task.js';
import { buildFinalReviewPrompt } from '../../spec/prompts/review/final.js';
import { buildLanguageContext } from '../../spec/prompts/language-context.js';
import { buildPlanSessionPrompt } from '../../spec/prompts/plan-session.js';
import { discoverSkills } from '../../skills/discover.js';
import { buildApiReviewContext } from '../review/api-context.js';
import { buildSkillsContext, createRunSkills, skillsForSeat } from './skills-context.js';
import { skillsStore } from '../../../stores/project/skills.js';

// What a seat needs to use the skill: its instructions, where its files live, and the
// reference it points to.
const SKILL_PARTS = [
  'AUTH-BODY',
  'Base directory: .claude/skills/auth-skill (relative to the project root)',
  '#### references/tokens.md\nTOKENS-REFERENCE',
];

let projectDir: string;
// Discovery scans the global roots under the home directory; a real one would pull the
// developer's own skills into these assertions.
let home: ReturnType<typeof useTrustHome>;

beforeEach(() => {
  home = useTrustHome('skills-context-home');
  projectDir = realpathSync(createTempDir('skills-context'));
  const skillDir = join(projectDir, '.claude', 'skills', 'auth-skill');
  mkdirSync(join(skillDir, 'references'), { recursive: true });
  writeFileSync(join(skillDir, 'SKILL.md'), '---\nname: AuthSkill\ndescription: d\n---\nAUTH-BODY');
  writeFileSync(join(skillDir, 'references', 'tokens.md'), 'TOKENS-REFERENCE');
});

afterEach(() => {
  skillsStore.reset();
  cleanupTempDir(projectDir);
  home.restore();
});

async function savedSkills(): Promise<string> {
  const skills = await buildSkillsContext({
    projectDir,
    bus: makeBusRecorder().bus,
    phase: 'implementing',
    selected: undefined,
    persisted: ['auth-skill'],
  });
  const skillsContext = skillsForSeat(skills, { kind: 'cli', tool: 'codex' }, projectDir);
  if (skillsContext === undefined) throw new Error('expected the saved skill to be rebuilt');
  return skillsContext;
}

describe('buildSkillsContext', () => {
  it('rechecks restored saved skills after a park without changing their IDs', async () => {
    const { bus, events } = makeBusRecorder();
    const persisted = ['auth-skill'];
    const selection = await createRunSkills({
      projectDir,
      bus,
      phase: 'implementing',
      selected: undefined,
      persisted,
    });
    expect(selection.current.skillsContext).toContain('AUTH-BODY');

    const skill = join(projectDir, '.claude', 'skills', 'auth-skill', 'SKILL.md');
    const original = readFileSync(skill);
    rmSync(skill);
    await selection.update(undefined, 'implementing', 'park');
    expect(selection.current).toEqual({});
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'warning', message: expect.stringContaining('auth-skill') }),
    );

    writeFileSync(skill, original);
    await selection.update(undefined, 'implementing', 'park');
    expect(selection.current.skillsContext).toContain('AUTH-BODY');
    expect(persisted).toEqual(['auth-skill']);
  });
  it('review F1: a skill toggled on and off before a PLAN answer keeps the selected snapshot', async () => {
    const root = join(projectDir, 'AGENTS.md');
    writeFileSync(root, 'ROOT-ORIGINAL\n');
    skillsStore.setAvailable(await discoverSkills(projectDir));
    skillsStore.setSelected(new Set(['agents-root']));
    const started = skillsStore.selectedForRun(skillsStore.get(), 'start');
    const skills = await createRunSkills({
      projectDir,
      bus: makeBusRecorder().bus,
      phase: 'planning',
      selected: started,
      persisted: undefined,
    });
    expect(skills.current.skillsContext).toContain('ROOT-ORIGINAL');

    writeFileSync(root, 'ROOT-EDITED\n');
    skillsStore.toggleSelected('auth-skill');
    skillsStore.toggleSelected('auth-skill');
    const confirmed = skillsStore.selectedForRun(skillsStore.get(), 'continue');
    expect(confirmed).toEqual(started);
    await skills.update(confirmed, 'planning', 'answer');
    expect(skills.current.skillsContext).toContain('ROOT-ORIGINAL');
    expect(skills.current.skillsContext).not.toContain('ROOT-EDITED');
  });
  it.each([
    { name: 'pending discovery', available: false, erase: false, partial: false, reappear: false },
    { name: 'complete loss', available: true, erase: true, partial: false, reappear: false },
    { name: 'partial loss', available: true, erase: true, partial: true, reappear: false },
    { name: 'reappearance', available: true, erase: true, partial: false, reappear: true },
  ])(
    'resolves confirmed IDs on continuation after $name',
    async ({ available, erase, partial, reappear }) => {
      const globalDir = join(home.home, '.claude', 'skills', 'replacement');
      const content = '---\nname: Replacement\ndescription: d\n---\nREPLACEMENT-BODY';
      mkdirSync(globalDir, { recursive: true });
      writeFileSync(join(globalDir, 'SKILL.md'), content);
      if (available) skillsStore.setAvailable(await discoverSkills(projectDir));
      skillsStore.restoreSelected(['auth-skill']);
      skillsStore.setSelected(new Set(partial ? ['auth-skill', 'replacement'] : ['replacement']));
      if (erase) {
        rmSync(join(globalDir, 'SKILL.md'));
        skillsStore.setAvailable(await discoverSkills(projectDir));
      }
      if (reappear) {
        writeFileSync(join(globalDir, 'SKILL.md'), content);
        skillsStore.setAvailable(await discoverSkills(projectDir));
      }
      const { bus, events } = makeBusRecorder();
      const { skillsContext, skillRoots } = await buildSkillsContext({
        projectDir,
        bus,
        phase: 'implementing',
        selected: skillsStore.selectedForRun(skillsStore.get(), 'continue'),
        persisted: ['auth-skill'],
      });
      expect((skillsContext ?? '').includes('AUTH-BODY')).toBe(partial);
      expect((skillsContext ?? '').includes('REPLACEMENT-BODY')).toBe(!erase || reappear);
      expect(skillRoots ?? []).toEqual(!erase || reappear ? [realpathSync(globalDir)] : []);
      expect(
        events.filter((event) => event.type === 'warning').map((event) => event.message),
      ).toEqual(erase && !reappear ? [expect.stringContaining('replacement')] : []);
    },
  );

  it('builds nothing when the run selected no skill', async () => {
    const skills = await buildSkillsContext({
      projectDir,
      bus: makeBusRecorder().bus,
      phase: 'implementing',
      selected: undefined,
      persisted: undefined,
    });

    expect(skills).toEqual({});
  });

  it('omits saved skills when a continue explicitly selects none', async () => {
    const { bus, events } = makeBusRecorder();
    const skills = await buildSkillsContext({
      projectDir,
      bus,
      phase: 'implementing',
      selected: [],
      persisted: ['auth-skill', 'gone-skill'],
    });

    expect(skills).toEqual({});
    expect(events).toEqual([]);
  });

  it('opens the directory of an attached global skill to the implementer, never a project one', async () => {
    const globalSkill = join(home.home, '.claude', 'skills', 'global-skill');
    mkdirSync(globalSkill, { recursive: true });
    writeFileSync(join(globalSkill, 'SKILL.md'), '---\nname: GlobalSkill\n---\nGLOBAL-BODY');

    const { skillRoots } = await buildSkillsContext({
      projectDir,
      bus: makeBusRecorder().bus,
      phase: 'implementing',
      selected: undefined,
      persisted: ['auth-skill', 'global-skill'],
    });

    expect(skillRoots).toEqual([realpathSync(globalSkill)]);
  });

  it('reads a global skill whose files live in the project like a project skill, with no zone', async () => {
    const inProject = join(projectDir, 'vendor', 'skills', 'in-project');
    mkdirSync(inProject, { recursive: true });
    writeFileSync(join(inProject, 'SKILL.md'), '---\nname: InProject\n---\nIN-PROJECT-BODY');
    mkdirSync(join(home.home, '.claude', 'skills'), { recursive: true });
    symlinkSync(inProject, join(home.home, '.claude', 'skills', 'in-project'), 'dir');

    const skills = await buildSkillsContext({
      projectDir,
      bus: makeBusRecorder().bus,
      phase: 'implementing',
      selected: undefined,
      persisted: ['in-project'],
    });

    const skillsContext = skillsForSeat(skills, { kind: 'cli', tool: 'codex' }, projectDir);
    expect(skillsContext).toContain(
      'Base directory: vendor/skills/in-project (relative to the project root)',
    );
    expect(skills.skillRoots).toBeUndefined();
  });

  it('warns with the saved skill ids that no longer resolve', async () => {
    const { bus, events } = makeBusRecorder();

    await buildSkillsContext({
      projectDir,
      bus,
      phase: 'implementing',
      selected: undefined,
      persisted: ['auth-skill', 'gone-skill'],
    });

    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'warning',
        code: 'skills_unresolved',
        message: 'Saved skill not found, left out: gone-skill',
      }),
    );
  });

  it('raises no skills_truncated when only references are named by path', async () => {
    const big = join(projectDir, '.claude', 'skills', 'auth-skill', 'references', 'big.md');
    writeFileSync(big, 'x'.repeat(16_000));
    const { bus, events } = makeBusRecorder();

    const skills = await buildSkillsContext({
      projectDir,
      bus,
      phase: 'implementing',
      selected: undefined,
      persisted: ['auth-skill'],
    });

    expect(skillsForSeat(skills, { kind: 'cli', tool: 'codex' }, projectDir)).toContain(
      'references/big.md]',
    );
    expect(events.filter((event) => event.type === 'warning')).toEqual([]);
  });

  it('reaches every implementer prompt: first attempt, retry and an API bundle', async () => {
    const context = { name: 'demo', dir: projectDir, skillsContext: await savedSkills() };
    const task = makeTask();

    const prompts = [
      formatTaskPrompt({ task, context, writesFiles: 'direct' }),
      formatRetryPrompt({
        task,
        context,
        error: 'tsc failed',
        attempt: 1,
        kind: 'consult',
        writesFiles: 'direct',
      }),
      formatTaskPrompt({ task, context, outputContract: 'file-bundle-v1' }),
    ];

    for (const prompt of prompts) {
      for (const part of SKILL_PARTS) expect(prompt).toContain(part);
    }
  });

  it('reaches the final review', async () => {
    const prompt = buildFinalReviewPrompt({
      spec: '# Spec',
      taskBriefs: '## T001',
      diff: 'diff --git a/x b/x',
      skillsContext: await savedSkills(),
    });

    for (const part of SKILL_PARTS) expect(prompt).toContain(part);
  });

  it("puts the block in every seat's prompt exactly once", async () => {
    const skillsContext = await savedSkills();
    const context = { name: 'demo', dir: projectDir, skillsContext };
    const task = makeTask();
    const review = buildApiReviewContext({
      pendingInputs: [],
      fixCycle: 1,
      writesFiles: 'direct',
      feature: 'feature',
      spec: '# Spec',
      taskBriefs: '## T001',
      fullDiff: '',
      changedFiles: [],
      baseline: { head: null, runStartChangedFiles: [] },
      driftSection: 'passed: true',
      validation: { recorded: true, evidence: 'none' },
      contextLength: 64_000,
      skillsContext,
    });
    if (review.kind !== 'complete') throw new Error('expected a complete review packet');
    const prompts = {
      plan: buildPlanSessionPrompt({
        feature: 'feature',
        projectContext: 'project',
        languageContext: buildLanguageContext(undefined),
        build: { model: undefined, contextTokens: 64_000, writesFiles: 'direct' },
        approvesPlan: true,
        skillsContext,
      }),
      brief: formatTaskPrompt({ task, context, writesFiles: 'direct' }),
      retry: formatRetryPrompt({
        task,
        context,
        error: 'x',
        attempt: 1,
        kind: 'consult',
        writesFiles: 'direct',
      }),
      bundle: formatTaskPrompt({ task, context, outputContract: 'file-bundle-v1' }),
      review: buildFinalReviewPrompt({
        spec: '# Spec',
        taskBriefs: '## T001',
        diff: '',
        skillsContext,
      }),
      apiReview: review.text,
    };

    for (const [seat, prompt] of Object.entries(prompts)) {
      expect(prompt.split('## Active Project Skills').length - 1, seat).toBe(1);
      expect(prompt.split('AUTH-BODY').length - 1, seat).toBe(1);
    }
  });

  it('reads a project skill git ignores from the checkout by its absolute path, with a read zone', async () => {
    createTestGitRepo(projectDir, { '.gitignore': '.splitbrief/\n' });
    const ignored = join(projectDir, '.splitbrief', 'skills', 'ignored-skill');
    mkdirSync(ignored, { recursive: true });
    writeFileSync(join(ignored, 'SKILL.md'), '---\nname: Ignored\n---\nIGNORED-BODY');

    const skills = await buildSkillsContext({
      projectDir,
      bus: makeBusRecorder().bus,
      phase: 'implementing',
      selected: undefined,
      persisted: ['ignored-skill', 'auth-skill'],
    });

    const skillsContext = skillsForSeat(skills, { kind: 'cli', tool: 'codex' }, projectDir);
    expect(skillsContext).toContain(`### Ignored\nBase directory: ${ignored}\n\nIGNORED-BODY`);
    expect(skillsContext).toContain(
      'Base directory: .claude/skills/auth-skill (relative to the project root)',
    );
    expect(skills.skillRoots).toEqual([ignored]);
  });

  it('carries the selection a continue was handed in place of the saved ids, and warns about none of them', async () => {
    const { bus, events } = makeBusRecorder();

    const { skillIds } = await buildSkillsContext({
      projectDir,
      bus,
      phase: 'implementing',
      selected: await discoverSkills(projectDir),
      persisted: ['auth-skill', 'gone-skill'],
    });

    expect(skillIds).toEqual(['auth-skill']);
    expect(events.filter((event) => event.type === 'warning')).toEqual([]);
  });

  it('reports a selected skill whose directory was removed after discovery, and the run still starts', async () => {
    const { bus, events } = makeBusRecorder();
    const [auth] = await discoverSkills(projectDir);
    if (auth === undefined) throw new Error('expected the auth skill');
    rmSync(join(projectDir, '.claude', 'skills', 'auth-skill'), { recursive: true });

    const skills = await buildSkillsContext({
      projectDir,
      bus,
      phase: 'implementing',
      selected: [auth],
      persisted: undefined,
    });

    expect(skills).toEqual({});
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'warning',
        code: 'skills_unresolved',
        message: 'Skill could not be read, left out: AuthSkill',
      }),
    );
  });

  it('reports a selected skill it cannot read and leaves it out of the run record', async () => {
    const { bus, events } = makeBusRecorder();
    const [auth] = await discoverSkills(projectDir);
    if (auth === undefined) throw new Error('expected the auth skill');
    const gone = { ...auth, id: 'gone', name: 'Gone', path: join(projectDir, 'gone', 'SKILL.md') };

    const { skillIds } = await buildSkillsContext({
      projectDir,
      bus,
      phase: 'implementing',
      selected: [auth, gone],
      persisted: undefined,
    });

    expect(skillIds).toEqual(['auth-skill']);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'warning',
        code: 'skills_unresolved',
        message: 'Skill could not be read, left out: Gone',
      }),
    );
  });
});

const ROOT_MARKER = 'SELECTED-ROOT-747A';
const ROOT_SOURCE = `Use the project rule ${ROOT_MARKER}.\n`;
const REPLACEMENT_MARKER = 'REPLACEMENT-ROOT-FB6B';
const NATIVE_TOOLS = [
  'claude-code',
  'codex',
  'opencode',
  'cursor',
  'command-code',
  'antigravity',
] as const;
const ROOT_HANDOFF =
  'Apply the root instructions in `AGENTS.md`. If your native context is missing any of them, read the file.';

async function withRoot(saved: readonly string[] = ['auth-skill', 'agents-root']) {
  writeFileSync(join(projectDir, 'AGENTS.md'), ROOT_SOURCE);
  return buildSkillsContext({
    projectDir,
    bus: makeBusRecorder().bus,
    phase: 'implementing',
    selected: undefined,
    persisted: saved,
  });
}

function buildText(
  skills: Awaited<ReturnType<typeof buildSkillsContext>>,
  runner: ImplementerConfig,
  workspace: string,
): string {
  return taskPrompt(
    {
      task: makeTask(),
      context: { name: 'demo', dir: projectDir, ...skills },
      config: makeConfig({ implementer: runner }),
      projectDir: workspace,
      onOutput: () => {},
    },
    'direct',
    'direct',
  );
}

describe('selected root instructions', () => {
  it.each(NATIVE_TOOLS)('uses one copy of the selected root instructions for %s', async (tool) => {
    const skills = await withRoot();
    const native = readFileSync(join(projectDir, 'AGENTS.md'), 'utf8');
    const transported = buildText(skills, { kind: 'cli', tool }, projectDir);

    expect(native.split(ROOT_MARKER).length - 1).toBe(1);
    expect(transported.split(ROOT_MARKER).length - 1).toBe(0);
    expect(transported).toContain(ROOT_HANDOFF);
    expect(transported.split('TOKENS-REFERENCE').length - 1).toBe(1);
    expect(skills.skillIds).toEqual(['auth-skill', 'agents-root']);
  });

  it.each(['initial', 'retry'] as const)(
    'sends selected skills in the %s API BUILD request',
    async (attempt) => {
      const skills = await withRoot();
      const config = makeConfig();
      const implementer = createApiImplementer(config);
      const path = 'src/api-build.ts';
      const opts = {
        task: makeTask({ suggestedFiles: [path], action: 'create' }),
        projectDir,
        config,
        context: { name: 'demo', dir: projectDir, ...skills },
        onOutput: () => {},
      };
      const response = JSON.stringify({
        version: 1,
        files: [{ path, action: 'create', content: 'export const built = true;\n' }],
      });
      const fetchMock = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(
          withLocalCatalog(['qwen2.5-coder:7b'], () =>
            makeOpenAiSseResponse([{ content: response }]),
          ),
        );
      try {
        const result =
          attempt === 'initial'
            ? await implementer.implement(opts)
            : await implementer.retry({
                ...opts,
                error: 'check failed',
                attempt: 1,
                kind: 'correction',
              });
        expect(result.success).toBe(true);
        const request = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST');
        const { messages } = JSON.parse(String(request?.[1]?.body)) as {
          messages: { role: string; content: string }[];
        };
        const prompt = messages.find(({ role }) => role === 'user')?.content ?? '';
        expect.soft(prompt).toContain('## Active Project Skills');
        expect.soft(prompt.split(ROOT_MARKER).length - 1).toBe(1);
        expect.soft(prompt.split('TOKENS-REFERENCE').length - 1).toBe(1);
      } finally {
        fetchMock.mockRestore();
      }
    },
  );

  it.each([
    ['Claude precedence', 'claude-code', 'CLAUDE.md', 'Claude instructions'],
    ['Codex override', 'codex', 'AGENTS.override.md', 'Override instructions'],
    ['native size limit', 'codex', null, ''],
  ] as const)(
    'keeps the selected root actionable when %s skips native project instructions',
    async (_case, tool, override, text) => {
      const skills = await withRoot();
      if (override !== null) writeFileSync(join(projectDir, override), text);
      const native =
        override === null
          ? ROOT_SOURCE.slice(0, 8)
          : readFileSync(join(projectDir, override), 'utf8');
      const transported = buildText(skills, { kind: 'cli', tool }, projectDir);

      expect(native).not.toContain(ROOT_MARKER);
      expect(transported).not.toContain(ROOT_MARKER);
      expect(transported).toContain(ROOT_HANDOFF);
    },
  );

  it.each([
    'missing',
    'unreadable',
    'escaping symlink',
    'different bytes',
    'ignored and absent from the isolation copy',
  ] as const)('uses the selected snapshot when the workspace root is %s', async (condition) => {
    if (condition === 'ignored and absent from the isolation copy') {
      createTestGitRepo(projectDir, { '.gitignore': '/AGENTS.md\n' });
    }
    const skills = await withRoot();
    const workspace = join(projectDir, 'seat');
    mkdirSync(workspace);
    const candidate = join(workspace, 'AGENTS.md');
    if (condition === 'unreadable') {
      writeFileSync(candidate, ROOT_SOURCE);
      chmodSync(candidate, 0o000);
    }
    if (condition === 'different bytes') writeFileSync(candidate, REPLACEMENT_MARKER);
    if (condition === 'escaping symlink') {
      const outside = join(projectDir, 'outside.md');
      writeFileSync(outside, REPLACEMENT_MARKER);
      symlinkSync(outside, candidate);
    }

    const transported = buildText(skills, { kind: 'cli', tool: 'command-code' }, workspace);
    expect(transported.split(ROOT_MARKER).length - 1).toBe(1);
    expect(transported).not.toContain(REPLACEMENT_MARKER);
    expect(transported).not.toContain(ROOT_HANDOFF);
    if (condition === 'ignored and absent from the isolation copy') {
      expect(skills.skillRoots).toEqual([join(projectDir, 'AGENTS.md')]);
    }
  });

  it('keeps ordinary selected skill bodies and references for a real skill named agents-root', async () => {
    const winner = join(projectDir, '.splitbrief', 'skills', 'agents-root');
    const lower = join(projectDir, '.agents', 'skills', 'agents-root');
    for (const directory of [winner, lower])
      mkdirSync(join(directory, 'references'), { recursive: true });
    writeFileSync(join(winner, 'SKILL.md'), '---\nname: Winning skill\n---\nWINNING-SKILL');
    writeFileSync(join(winner, 'references', 'root.md'), 'WINNING-REFERENCE');
    writeFileSync(join(lower, 'SKILL.md'), '---\nname: Lower skill\n---\nLOWER-SKILL');
    const skills = await withRoot(['agents-root']);

    const transported = buildText(skills, { kind: 'cli', tool: 'command-code' }, projectDir);
    expect(transported).toContain('WINNING-SKILL');
    expect(transported).toContain('WINNING-REFERENCE');
    expect(transported).not.toContain('LOWER-SKILL');
    expect(transported).not.toContain(ROOT_HANDOFF);
    expect(transported).not.toContain(ROOT_MARKER);
    expect(skills.skillIds).toEqual(['agents-root']);
  });

  it('uses the selected snapshot if the workspace changes after selection', async () => {
    const skills = await withRoot();
    writeFileSync(join(projectDir, 'AGENTS.md'), REPLACEMENT_MARKER);

    const transported = buildText(skills, { kind: 'cli', tool: 'command-code' }, projectDir);
    expect(transported).toContain(ROOT_MARKER);
    expect(transported).not.toContain(REPLACEMENT_MARKER);
  });

  it.each([
    'checkout',
    'worktree',
    'staged copy',
    'saved-ID continue',
    'one-continue override',
    'older run with no selection',
  ] as const)('preserves root selection across %s', async (mode) => {
    const strategy =
      mode === 'worktree' ? 'worktree' : mode === 'staged copy' ? 'staged-copy' : 'none';
    const root = join(projectDir, 'AGENTS.md');
    if (strategy === 'none') writeFileSync(root, ROOT_SOURCE);
    else createTestGitRepo(projectDir, { 'AGENTS.md': ROOT_SOURCE });
    const selected =
      mode === 'one-continue override'
        ? (await discoverSkills(projectDir)).filter(({ id }) => id === 'agents-root')
        : undefined;
    const persisted =
      mode === 'older run with no selection'
        ? undefined
        : mode === 'one-continue override'
          ? ['auth-skill']
          : ['agents-root'];
    const skills = await buildSkillsContext({
      projectDir,
      phase: 'implementing',
      selected,
      persisted,
      bus: makeBusRecorder().bus,
    });
    const isolation = createRunIsolation({
      projectDir,
      sessionId: 'skills-isolation',
      strategy,
      onFallback: (reason) => {
        throw new Error(reason);
      },
    });
    try {
      const workspace = await isolation.open({
        config: makeConfig({ workflow: { isolation: strategy } }),
      });
      expect(workspace.kind).toBe(strategy === 'none' ? 'checkout' : strategy);
      if (strategy !== 'none') writeFileSync(root, REPLACEMENT_MARKER);
      const prompt = buildText(skills, { kind: 'cli', tool: 'codex' }, workspace.projectDir);
      if (mode === 'older run with no selection') {
        expect(skills).toEqual({});
        expect(prompt).not.toContain('Active Project Skills');
      } else {
        expect(skills.skillIds).toEqual(['agents-root']);
        expect(prompt).toContain(ROOT_HANDOFF);
        expect(prompt).not.toContain(ROOT_MARKER);
      }
    } finally {
      await isolation.dispose();
    }
  });
});

it.each([
  'empty selection',
  'unread source warning',
  'budget omission',
  'reference ordering',
  'selected IDs',
  'read-only global roots',
] as const)('preserves %s when choosing root delivery', async (behavior) => {
  const path = join(projectDir, 'AGENTS.md');
  writeFileSync(path, ROOT_SOURCE);
  const global = join(home.home, '.agents', 'skills', 'shared');
  mkdirSync(global, { recursive: true });
  writeFileSync(join(global, 'SKILL.md'), '---\nname: Shared skill\n---\nSHARED-SKILL');
  const authReferences = join(projectDir, '.claude', 'skills', 'auth-skill', 'references');
  writeFileSync(join(authReferences, 'first.md'), 'FIRST-REFERENCE');
  if (behavior === 'budget omission') {
    const big = join(projectDir, '.claude', 'skills', 'too-big');
    mkdirSync(big);
    writeFileSync(
      join(big, 'SKILL.md'),
      `---\nname: Too big\n---\nTOO-BIG-MARKER${'B'.repeat(16_000)}`,
    );
  }
  const selected = behavior === 'empty selection' ? [] : await discoverSkills(projectDir);
  if (behavior === 'unread source warning') rmSync(path);
  const { bus, events } = makeBusRecorder();
  const skills = await buildSkillsContext({
    projectDir,
    bus,
    phase: 'implementing',
    selected,
    persisted: undefined,
  });
  const runner = { kind: 'cli', tool: 'command-code' } as const;
  const prompt = buildText(skills, runner, projectDir);
  switch (behavior) {
    case 'empty selection':
      expect(skills).toEqual({});
      expect(prompt).not.toContain('Active Project Skills');
      break;
    case 'unread source warning':
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'warning',
          code: 'skills_unresolved',
          message: 'Skill could not be read, left out: AGENTS.md',
        }),
      );
      expect(skills.skillIds).not.toContain('agents-root');
      expect(prompt).not.toContain(ROOT_MARKER);
      break;
    case 'budget omission':
      expect(events).toContainEqual(
        expect.objectContaining({
          type: 'warning',
          code: 'skills_truncated',
          message: '1 skill over the skills budget, named by path: Too big',
        }),
      );
      expect(prompt).toContain('not inlined: budget 16000 chars');
      expect(prompt).not.toContain('TOO-BIG-MARKER');
      break;
    case 'reference ordering':
      expect(prompt).toContain('FIRST-REFERENCE\n\n#### references/tokens.md\nTOKENS-REFERENCE');
      break;
    case 'selected IDs':
      expect(skills.skillIds).toEqual(['auth-skill', 'agents-root', 'shared']);
      break;
    case 'read-only global roots':
      expect(skills.skillRoots).toEqual([realpathSync(global)]);
      expect(prompt).toContain('SHARED-SKILL');
      break;
  }
});

it('preserves root selection across resumed planner thread', async () => {
  const skills = await withRoot();
  const sessionId = 'resumed-root-thread';
  const feature = 'Add a helper';
  const state = {
    ...createInitialState(feature),
    phase: 'planning' as const,
    plannerSessionId: 'native-thread',
    rewindPending: { target: 'plan' as const, comment: 'Continue the requested plan.' },
  };
  saveState({ projectDir, sessionId }, state);
  const prompts: string[] = [];
  const base = makePlanner();
  const planner = makePlanner({
    capabilities: { ...base.capabilities, supportsSessionResume: true },
    typedCall: typedCallAnswering((prompt) => {
      prompts.push(prompt);
      return makePlanProposal();
    }),
  });
  const result = await runPlanningSession({
    wctx: {
      skills,
      projectDir,
      sessionId,
      bus: makeBusRecorder().bus,
      config: makeConfig({
        planner: { kind: 'cli', tool: 'codex' },
        validation: { testCommand: 'node --version' },
      }),
      callbacks: makeCallbacks().callbacks,
      signal: undefined,
      metadata: { planner: 'Codex', implementer: 'BUILD', reviewer: 'REVIEW' },
      resumeHolder: { messages: [] },
      sinks: { setAbortHandler: () => {}, setQueueHandler: () => {} },
    },
    planner,
    state,
    feature,
  });

  expect(result, JSON.stringify(result.state.lastFailure)).toMatchObject({
    disposition: 'tasks-ready',
  });
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain('Continue the requested plan.');
  expect(prompts[0]).not.toContain('Active Project Skills');
  expect(prompts[0]).not.toContain(ROOT_MARKER);
  expect(prompts[0]).not.toContain('TOKENS-REFERENCE');
});

describe.each(['answer', 'repair'] as const)('full PLAN %s turn', (turn) => {
  it.each(['matching', 'changed', 'missing', 'restored'] as const)(
    'uses the current workspace when the root is %s',
    async (condition) => {
      const skills = await withRoot();
      const file = join(projectDir, 'AGENTS.md');
      const matchesOnOpen = condition !== 'restored';
      if (!matchesOnOpen) rmSync(file);
      const ref = { projectDir, sessionId: 'full-plan-turn' };
      const feature = 'Add a helper';
      const state = { ...createInitialState(feature), phase: 'planning' as const };
      saveState(ref, state);
      const plan = makePlanProposal();
      const rejected = makePlanProposal({
        criteria: [...plan.criteria, { id: 'C2', text: 'Handle an empty name', checkIds: ['K1'] }],
      });
      const question = planQuestionsFrom(
        [{ id: 'greeting', type: 'input', text: 'Keep the greeting?', default: 'Yes' }],
        '',
      );
      const prompts: string[] = [];
      const changeWorkspace = () => {
        if (condition === 'missing') rmSync(file);
        if (condition === 'changed') writeFileSync(file, REPLACEMENT_MARKER);
        if (condition === 'restored') writeFileSync(file, ROOT_SOURCE);
      };
      const onPlannerReply = vi.fn(async () => {
        changeWorkspace();
        return plainUserMessage('Keep it.');
      });
      const planner = makePlanner({
        typedCall: typedCallAnswering((prompt) => {
          prompts.push(prompt);
          if (prompts.length > 1) return plan;
          if (turn === 'answer') return question;
          changeWorkspace();
          return rejected;
        }),
      });
      const result = await runPlanningSession({
        wctx: {
          ...ref,
          skills,
          bus: makeBusRecorder().bus,
          config: makeConfig({
            planner: { kind: 'cli', tool: 'command-code' },
            validation: { testCommand: 'node --version' },
          }),
          callbacks: makeCallbacks({ onPlannerReply }).callbacks,
          signal: undefined,
          metadata: { planner: 'Command Code', implementer: 'BUILD', reviewer: 'REVIEW' },
          resumeHolder: { messages: [] },
          sinks: { setAbortHandler: () => {}, setQueueHandler: () => {} },
        },
        planner,
        state,
        feature,
      });

      expect(result, JSON.stringify(result.state.lastFailure)).toMatchObject({
        disposition: 'tasks-ready',
      });
      expect(onPlannerReply).toHaveBeenCalledTimes(turn === 'answer' ? 1 : 0);
      expect(prompts).toHaveLength(2);
      const matchesOnFollowup = condition === 'matching' || condition === 'restored';
      for (const [index, matches] of [matchesOnOpen, matchesOnFollowup].entries()) {
        const prompt = prompts[index] ?? '';
        expect(prompt).toContain('TOKENS-REFERENCE');
        expect(prompt).not.toContain(REPLACEMENT_MARKER);
        expect(prompt.includes(ROOT_HANDOFF), `workspace handoff in turn ${index + 1}`).toBe(
          matches,
        );
        expect(prompt.includes(ROOT_MARKER), `selected body in turn ${index + 1}`).toBe(!matches);
      }
    },
  );
});

it.each(['plain UTF-8', 'a literal replacement character'] as const)(
  'hands off to the workspace for identical bytes with %s',
  async (encoding) => {
    const suffix = encoding === 'plain UTF-8' ? '' : '\uFFFD';
    writeFileSync(join(projectDir, 'AGENTS.md'), ROOT_SOURCE + suffix);
    const skills = await buildSkillsContext({
      projectDir,
      bus: makeBusRecorder().bus,
      phase: 'implementing',
      selected: undefined,
      persisted: ['auth-skill', 'agents-root'],
    });

    const transported = buildText(skills, { kind: 'cli', tool: 'command-code' }, projectDir);
    expect(transported).toContain('TOKENS-REFERENCE');
    expect(transported).toContain(ROOT_HANDOFF);
    expect(transported).not.toContain(ROOT_MARKER);
  },
);

it('uses the selected snapshot for different bytes that decode to the same text', async () => {
  const file = join(projectDir, 'AGENTS.md');
  writeFileSync(file, Buffer.concat([Buffer.from(ROOT_SOURCE), Buffer.from([0x80])]));
  const skills = await buildSkillsContext({
    projectDir,
    bus: makeBusRecorder().bus,
    phase: 'implementing',
    selected: undefined,
    persisted: ['agents-root'],
  });
  writeFileSync(file, Buffer.concat([Buffer.from(ROOT_SOURCE), Buffer.from([0x81])]));

  const transported = buildText(skills, { kind: 'cli', tool: 'command-code' }, projectDir);
  expect(transported).toContain(ROOT_MARKER);
  expect(transported).not.toContain(ROOT_HANDOFF);
});

it('audit G-L5a: detaching and reattaching a selected skill keeps the PLAN snapshot', async () => {
  const root = join(projectDir, 'AGENTS.md');
  writeFileSync(root, 'ROOT-ORIGINAL\n');
  skillsStore.setAvailable(await discoverSkills(projectDir));
  skillsStore.setSelected(new Set(['agents-root', 'auth-skill']));
  const started = skillsStore.selectedForRun(skillsStore.get(), 'start');
  const skills = await createRunSkills({
    projectDir,
    bus: makeBusRecorder().bus,
    phase: 'planning',
    selected: started,
    persisted: undefined,
  });
  expect(skills.current.skillsContext).toContain('ROOT-ORIGINAL');
  writeFileSync(root, 'ROOT-EDITED\n');
  skillsStore.toggleSelected('agents-root');
  skillsStore.toggleSelected('agents-root');
  const answered = skillsStore.selectedForRun(skillsStore.get(), 'continue');
  expect(new Set(answered?.ids)).toEqual(new Set(started?.ids));
  await skills.update(answered, 'planning', 'answer');
  expect(skills.current.skillsContext).toContain('ROOT-ORIGINAL');
});

it('keeps the PLAN snapshot when a saved selection is reattached', async () => {
  const root = join(projectDir, 'AGENTS.md');
  writeFileSync(root, 'ROOT-ORIGINAL\n');
  const persisted = ['agents-root', 'auth-skill'];
  skillsStore.setAvailable(await discoverSkills(projectDir));
  skillsStore.restoreSelected(persisted);
  const skills = await createRunSkills({
    projectDir,
    bus: makeBusRecorder().bus,
    phase: 'planning',
    selected: skillsStore.selectedForRun(skillsStore.get(), 'continue'),
    persisted,
  });
  expect(skills.current.skillsContext).toContain('ROOT-ORIGINAL');

  writeFileSync(root, 'ROOT-EDITED\n');
  skillsStore.toggleSelected('agents-root');
  skillsStore.toggleSelected('agents-root');
  const next = skillsStore.selectedForRun(skillsStore.get(), 'continue');
  await skills.update(next, 'planning', 'answer');
  expect(skills.current.skillsContext).toContain('ROOT-ORIGINAL');
  expect(skills.hasOverride).toBe(true);
});
