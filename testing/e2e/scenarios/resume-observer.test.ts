import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import XtermHeadless from '@xterm/headless';
import { expect, it } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { createDraftDocument } from '../../../src/core/composer/document.js';
import { activeFile, SESSION_LOG_FILE, sessionDir } from '../../../src/core/paths.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { writeSessionDraft } from '../../../src/core/sessions/draft.js';
import { loadState } from '../../../src/core/state/persistence.js';
import { reapOrphanRunners } from '../../../src/engine/orchestrator/run/orphan-reaper.js';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import type { PtyExitEvent } from '../../integration/cli/pty/capability.js';
import { PTY_EXIT_INPUT, PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';
import { terminatePtyProcessGroup } from '../../integration/cli/pty/monitor.js';
import { runWithPtyChild, safeChildEnvironment } from '../../integration/cli/pty/run.js';
import { moveCursorTo } from '../helpers/move-cursor.js';
import { wholeFrames } from '../helpers/whole-frames.js';
import {
  createStopContinueFixture,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

const VIEWPORT = { cols: 120, rows: 40 };
const WAIT = { timeout: 20_000 };
const FEATURE = 'Add greeting formats';
const QUESTION = 'Which greeting formats should the helper accept?';
const WAITING = 'Waiting for an answer in another terminal';
const OWNER_DRAFT = 'Owner-only draft';
const GREETING_SKILL_ID = 'greeting-guide';
const GREETING_SKILL_BODY = 'GREETING-GUIDE-SKILL-BODY';

async function inTerminal(
  fixture: Pick<StopContinueFixture, 'tmpDir' | 'projectDir'>,
  env: Readonly<Record<string, string>>,
  command: readonly string[],
  drive: (terminal: {
    screen: () => string;
    write: (keys: string) => void;
    exit: Promise<PtyExitEvent>;
  }) => Promise<void>,
): Promise<void> {
  await runWithPtyChild(
    {
      requirement: 'required',
      argv: [
        '--import',
        join(fixture.tmpDir, 'offline.mjs'),
        'dist/cli.js',
        ...command,
        '--project',
        fixture.projectDir,
      ],
      spawnOptions: {
        name: 'xterm-256color',
        ...VIEWPORT,
        cwd: resolve(import.meta.dirname, '../../..'),
        env,
      },
    },
    async (child) => {
      const exit = Promise.withResolvers<PtyExitEvent>();
      const terminal = new XtermHeadless.Terminal({
        ...VIEWPORT,
        allowProposedApi: true,
        scrollback: 0,
        logLevel: 'off',
      });
      let output = '';
      let exited = false;
      const frames = wholeFrames((data) => terminal.write(data));
      const dataListener = child.onData((data) => {
        output += data;
        frames.feed(data);
      });
      const exitListener = child.onExit((event) => {
        frames.flush();
        exited = true;
        exit.resolve(event);
      });
      try {
        await drive({
          screen: () => {
            if (exited)
              throw new Error(`SPLITBRIEF exited before rendering the expected screen.\n${output}`);
            return Array.from(
              { length: VIEWPORT.rows },
              (_, row) => terminal.buffer.active.getLine(row)?.translateToString(true) ?? '',
            ).join('\n');
          },
          write: (keys) => child.write(keys),
          exit: exit.promise,
        });
      } finally {
        if (!exited) await terminatePtyProcessGroup(child, exit.promise);
        dataListener.dispose();
        exitListener.dispose();
        terminal.dispose();
      }
    },
  );
}

it('opens an old stopped run with one link per artifact and one copy of each pending brief', async () => {
  const tmpDir = createTempDir('plan-block-replay');
  const projectDir = join(tmpDir, 'project');
  const sessionId = 'visual-gate-stopped';
  const titles = ['Add validator module', 'Wire validator into the signup form'];
  try {
    execFileSync('git', ['init', '--quiet', projectDir]);
    writeConfig(projectDir, makeConfig());
    writeFileSync(
      join(tmpDir, 'offline.mjs'),
      "globalThis.fetch = async () => { throw new Error('offline'); };\n",
    );
    saveState(
      { projectDir, sessionId },
      makeWorkflowState({
        feature: 'Add email validation with tests',
        phase: 'reviewing-plan',
        tasks: titles.map((title, index) => makeTask({ id: `T00${index + 1}`, title })),
        interruptedStep: {
          step: { kind: 'gate', gate: 'plan' },
          source: 'user',
          cut: 'boundary',
          at: '2026-09-14T09:47:46.000Z',
        },
      }),
    );
    copyFileSync(
      resolve(import.meta.dirname, '../../fixtures/session-log/gate-stopped.jsonl'),
      join(sessionDir(projectDir, sessionId), SESSION_LOG_FILE),
    );
    const env = { ...safeChildEnvironment(tmpDir), XDG_STATE_HOME: join(tmpDir, 'state') };
    await inTerminal({ tmpDir, projectDir }, env, [], async ({ screen, write }) => {
      await expect.poll(screen, WAIT).toContain('Describe your feature');
      write('/sessions');
      await expect.poll(screen, WAIT).toContain('› /sessions');
      write(PTY_SUBMIT_INPUT);
      await expect.poll(screen, WAIT).toContain('Sessions · 1');
      write(PTY_SUBMIT_INPUT);
      await expect.poll(screen, WAIT).toContain('Stopped at the plan');
      await expect.poll(screen, WAIT).toContain('tasks.md');
      const frame = screen();
      const fileRows = frame
        .split('\n')
        .filter((line) => /(?:research|spec|plan|tasks)\.md\s*$/u.test(line));
      expect(fileRows.map((row) => row.trim().replace(/\s+/gu, ' '))).toEqual(
        ['Research', 'Spec', 'Plan', 'Tasks'].map(
          (label) => `${label} .splitbrief/sessions/${sessionId}/${label.toLowerCase()}.md`,
        ),
      );
      expect(frame).not.toMatch(/\d+ lines\s*$|Project Overview|Testing Strategy/mu);
      for (const title of titles) expect(frame.split(title)).toHaveLength(2);
    });
  } finally {
    cleanupTempDir(tmpDir);
  }
});

it.each([
  { change: 'clear before resuming' },
  { change: 'clear with an unavailable skill before resuming' },
  { change: 'lose a confirmed replacement before resuming' },
  { change: 'replace while answering a saved question' },
] as const)(
  'uses the confirmed skills when you $change',
  async ({ change }) => {
    const skillId = GREETING_SKILL_ID;
    const skillBody = GREETING_SKILL_BODY;
    const answer = 'Use formal greetings only';
    const clearUnavailable = change === 'clear with an unavailable skill before resuming';
    const replaceOnAnswer = change === 'replace while answering a saved question';
    const loseReplacement = change === 'lose a confirmed replacement before resuming';
    const replacementId = 'replacement-guide';
    const replacementBody = 'REPLACEMENT-GUIDE-BODY';
    const savedSkills = clearUnavailable ? [skillId, replacementId] : [skillId];
    const question = { id: 'q1', text: QUESTION, choices: ['Plain text'], default: 'Plain text' };
    const fixture = createStopContinueFixture(() => '', {
      isolation: 'none',
      consult: (dir) => `(prompt) => {
      process.getBuiltinModule('node:fs').writeFileSync(${JSON.stringify(join(dir, 'plan-prompt'))}, prompt);
      return ${JSON.stringify(
        JSON.stringify({
          result: {
            kind: 'questions',
            questions: [question],
          },
        }),
      )};
    }`,
    });
    const { projectDir, tmpDir } = fixture;
    const ref = { projectDir, sessionId: 'stopped-with-skill' };
    const trust = useTrustHome('continue-skills-picker');
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(trust.home),
      XDG_STATE_HOME: fixture.stateHome,
    };

    try {
      writeFileSync(
        join(tmpDir, 'offline.mjs'),
        "globalThis.fetch = async () => { throw new Error('offline'); };\n",
      );
      const skillDir = join(projectDir, '.claude', 'skills', skillId);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(join(skillDir, 'SKILL.md'), `---\nname: Greeting guide\n---\n${skillBody}\n`);
      const replacement = join(projectDir, '.claude', 'skills', replacementId);
      const installReplacement = () => {
        mkdirSync(replacement, { recursive: true });
        writeFileSync(
          join(replacement, 'SKILL.md'),
          `---\nname: Replacement guide\n---\n${replacementBody}\n`,
        );
      };
      if (!clearUnavailable) installReplacement();
      const plannerPath = join(tmpDir, 'planner.mjs');
      const implementerPath = join(tmpDir, 'implementer.mjs');
      copyFileSync(join(projectDir, 'tools', 'planner.mjs'), plannerPath);
      copyFileSync(join(projectDir, 'tools', 'implementer.mjs'), implementerPath);
      const config = loadConfig(projectDir).config;
      if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
        throw new Error('Expected the fixture planner and implementer.');
      }
      const configured = {
        ...config,
        planner: { ...config.planner, args: [plannerPath] },
        implementer: { ...config.implementer, args: [implementerPath] },
      };
      writeConfig(projectDir, configured);
      await trustDeclaredRunners({
        projectDir,
        config: configured,
        pathEnv: env.PATH ?? '',
      });
      saveState(
        ref,
        makeWorkflowState({
          feature: FEATURE,
          phase: 'planning',
          selectedSkills: savedSkills,
          ...(replaceOnAnswer && {
            pendingPlannerConversation: {
              call: 'plan',
              text: QUESTION,
              questions: [{ ...question, type: 'choice', options: question.choices }],
              answers: [],
              answered: false,
            },
          }),
          interruptedStep: {
            step: { kind: 'planner', call: 'plan' },
            source: 'user',
            cut: 'mid-step',
            at: '2026-09-14T09:47:46.000Z',
          },
        }),
      );

      await inTerminal(fixture, env, [], async ({ screen, write }) => {
        const submit = async (input: string) => {
          write(input);
          await expect.poll(screen, WAIT).toContain(`› ${input}`);
          write(PTY_SUBMIT_INPUT);
        };
        await expect.poll(screen, WAIT).toContain('Describe your feature');
        await submit('/sessions');
        await expect.poll(screen, WAIT).toContain('Sessions · 1');
        write(PTY_SUBMIT_INPUT);
        if (replaceOnAnswer) {
          await expect.poll(screen, WAIT).toContain('Unanswered');
          write(PTY_SUBMIT_INPUT);
          await expect.poll(screen, WAIT).toContain('esc type a reply');
          await expect
            .poll(() => {
              const frame = screen();
              if (!frame.includes('Questions paused')) write('\x1b[B');
              return frame;
            }, WAIT)
            .toContain('Questions paused');
        } else {
          await expect.poll(screen, WAIT).toContain('Stopped at the plan');
        }

        await submit('/skills');
        await expect.poll(screen, WAIT).toContain('Skills for every seat · 1 selected');
        await expect.poll(screen, WAIT).toContain('Greeting guide');
        if (!clearUnavailable) write('Greeting guide');
        await expect.poll(screen, WAIT).not.toContain('Replacement guide');
        write('\x1b[97;5u');
        await expect.poll(screen, WAIT).toContain('Skills for every seat · 0 selected');
        if (loseReplacement || replaceOnAnswer) {
          write('\x7f'.repeat('Greeting guide'.length));
          await expect.poll(screen, WAIT).toContain('Replacement guide');
          write('Replacement guide');
          await expect.poll(screen, WAIT).not.toContain('Greeting guide');
          write('\x1b[97;5u');
          await expect.poll(screen, WAIT).toContain('Skills for every seat · 1 selected');
        }
        write(PTY_SUBMIT_INPUT);
        await expect.poll(screen, WAIT).not.toContain('Skills for every seat');

        if (clearUnavailable) installReplacement();
        if (loseReplacement) {
          rmSync(join(replacement, 'SKILL.md'));
          await submit('/skills');
          await expect.poll(screen, WAIT).toContain('Skills for every seat · 0 selected');
          write('\x1b');
          await expect.poll(screen, WAIT).not.toContain('Skills for every seat');
        }

        const promptPath = join(tmpDir, 'plan-prompt');
        if (replaceOnAnswer) {
          await submit(answer);
          await expect
            .poll(() => (existsSync(promptPath) ? readFileSync(promptPath, 'utf8') : ''), WAIT)
            .toContain(answer);
        } else {
          write(PTY_SUBMIT_INPUT);
          await expect.poll(screen, WAIT).toContain(QUESTION);
        }
        expect(loadState(ref)?.selectedSkills).toEqual(savedSkills);
        const prompt = readFileSync(promptPath, 'utf8');
        expect(prompt).not.toContain(skillBody);
        expect(prompt.includes(replacementBody), 'replacement skill in the planner prompt').toBe(
          replaceOnAnswer,
        );
        if (loseReplacement) {
          const log = readFileSync(
            join(sessionDir(projectDir, ref.sessionId), SESSION_LOG_FILE),
            'utf8',
          );
          expect(log).toContain('skill not found, left out: replacement-guide');
        }
      });
    } finally {
      await reapOrphanRunners(projectDir);
      trust.restore();
      cleanupTempDir(tmpDir);
    }
  },
  90_000,
);

it.each([
  { at: 'before T002', action: '/resume', change: 'clear' },
  { at: 'before T002', action: 'Keep the helper small', change: 'clear' },
  { at: 'at T001', action: '/resume', change: 'clear' },
  { at: 'at T001', action: 'Keep the helper small', change: 'clear' },
  { at: 'before the review', action: '/resume', change: 'clear' },
  { at: 'before T002', action: '/resume', change: 'clear and change BUILD seat' },
  { at: 'before T002', action: '/resume', change: 'keep untouched' },
  { at: 'before T002', action: '/resume', change: 'lose skill on rescan' },
])(
  '$change after stopping $at and sending $action',
  {
    timeout: 90_000,
  },
  async ({ at, action, change }) => {
    const beforeReview = at === 'before the review';
    const midStep = at === 'at T001';
    const changeSeat = change === 'clear and change BUILD seat';
    const keepSkills = change.startsWith('keep');
    const losesSkill = change === 'lose skill on rescan';
    const files = ['src/greet.mjs', 'src/farewell.mjs'];
    const tasks = files.map((file, index) =>
      makeTaskSpec({
        id: `T00${index + 1}`,
        batch: index + 1,
        title: `Add ${file}`,
        intent: `Create the helper in ${file}.`,
        suggestedFiles: [file],
        checks: [{ id: `K${index + 1}`, kind: 'test', value: file }],
      }),
    );
    const plan = makePlanProposal({
      tasks,
      criteria: [{ id: 'C1', text: 'Both helpers exist.', checkIds: ['K1', 'K2'] }],
    });
    const fixture = createStopContinueFixture(() => '', { isolation: 'none' });
    const { projectDir, tmpDir } = fixture;
    const trust = useTrustHome('resume-cleared-skills');
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(trust.home),
      XDG_STATE_HOME: fixture.stateHome,
    };
    const firstPrompt = join(tmpDir, 'first-build-prompt');
    const secondPrompt = join(tmpDir, 'second-build-prompt');
    const resumedPrompt = join(tmpDir, 'resumed-build-prompt');
    const reviewPrompt = join(tmpDir, 'review-prompt');

    try {
      writeFileSync(
        join(tmpDir, 'offline.mjs'),
        "globalThis.fetch = async () => { throw new Error('offline'); };\n",
      );
      const skillDir = join(projectDir, '.claude', 'skills', GREETING_SKILL_ID);
      mkdirSync(skillDir, { recursive: true });
      writeFileSync(
        join(skillDir, 'SKILL.md'),
        `---\nname: Greeting guide\n---\n${GREETING_SKILL_BODY}\n`,
      );
      const plannerPath = join(tmpDir, 'planner.mjs');
      const implementerPath = join(tmpDir, 'implementer.mjs');
      writeFileSync(
        plannerPath,
        `import { writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
if (prompt.includes('# Final Implementation Review')) {
  writeFileSync(${JSON.stringify(reviewPrompt)}, prompt);
  console.log(${JSON.stringify(
    JSON.stringify(
      passingVerdict({
        kind: 'final',
        taskIds: tasks.map((task) => task.id),
        criterionIds: ['C1'],
      }),
    ),
  )});
} else {
  console.log(${JSON.stringify(JSON.stringify({ result: plan }))});
}
`,
      );
      writeFileSync(
        implementerPath,
        `import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
const first = prompt.includes('## Task: Add src/greet.mjs');
const capture = first
  ? existsSync(${JSON.stringify(firstPrompt)}) ? ${JSON.stringify(resumedPrompt)} : ${JSON.stringify(firstPrompt)}
  : ${JSON.stringify(secondPrompt)};
writeFileSync(capture, prompt);
while (capture === ${JSON.stringify(beforeReview ? secondPrompt : firstPrompt)}
       && !existsSync(${JSON.stringify(fixture.releaseHoldPath)})) await delay(25);
mkdirSync('src', { recursive: true });
writeFileSync(first ? 'src/greet.mjs' : 'src/farewell.mjs', ${JSON.stringify('export const text = "hello";\n')});
console.log('Implemented');
`,
      );
      const config = loadConfig(projectDir).config;
      if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
        throw new Error('Expected the fixture planner and implementer.');
      }
      const configured = {
        ...config,
        planner: { ...config.planner, args: [plannerPath] },
        implementer: { ...config.implementer, args: [implementerPath] },
        ...(!beforeReview && { reviewer: 'none' as const }),
      };
      writeConfig(projectDir, configured);
      await trustDeclaredRunners({ projectDir, config: configured, pathEnv: env.PATH ?? '' });

      await inTerminal(fixture, env, ['--allow-repo-runners'], async ({ screen, write }) => {
        const submit = async (text: string) => {
          write(text);
          await expect.poll(screen, WAIT).toContain(`› ${text}`);
          write(PTY_SUBMIT_INPUT);
        };
        await expect.poll(screen, WAIT).toContain('Describe your feature');
        await submit(`/skills ${GREETING_SKILL_ID}`);
        await expect.poll(screen, WAIT).toContain('skills: Greeting guide');
        await submit(FEATURE);
        const readPrompt = (file: string) =>
          existsSync(file) ? readFileSync(file, 'utf8') : screen();
        await expect.poll(() => readPrompt(firstPrompt), WAIT).toContain(GREETING_SKILL_BODY);
        if (beforeReview) {
          await expect.poll(() => readPrompt(secondPrompt), WAIT).toContain(GREETING_SKILL_BODY);
        }
        const sessionId = readActive(projectDir);
        if (sessionId === null) throw new Error('Expected an active run.');

        write('\x1b');
        const stopAction = midStep ? 'Stop now' : 'Pause after this brief';
        await expect.poll(screen, WAIT).toContain(stopAction);
        await moveCursorTo(screen, write, '\x1b[B', new RegExp(`▌ ${stopAction}`));
        write('\r');
        if (!midStep) {
          await expect.poll(screen, WAIT).toContain('Pause requested');
          writeFileSync(fixture.releaseHoldPath, '');
        }
        await expect.poll(screen, WAIT).toContain(`Stopped ${at}`);
        if (midStep) {
          await expect.poll(screen, WAIT).toMatch(/▌ Resume\s+continue this run/u);
          write('\t');
          await expect.poll(screen, WAIT).not.toContain('Session options');
          await expect.poll(screen, WAIT).toContain('⏎ to continue · esc home');
        }

        const openSkills = async () => {
          await submit('/skills');
          await expect.poll(screen, WAIT).toContain('Skills for every seat · 1 selected');
        };
        const clearSkills = async () => {
          write('\x1b[97;5u');
          await expect.poll(screen, WAIT).toContain('Skills for every seat · 0 selected');
        };
        const closeSkills = async (keys: string) => {
          write(keys);
          await expect.poll(screen, WAIT).not.toContain('Skills for every seat');
        };
        if (losesSkill) {
          await openSkills();
          await closeSkills(PTY_SUBMIT_INPUT);
          await openSkills();
          await clearSkills();
          await closeSkills('\x1b');
          await openSkills();
          await closeSkills('\x1b');
          rmSync(join(skillDir, 'SKILL.md'));
          await submit('/skills');
          await expect.poll(screen, WAIT).toContain('No skills found');
          write('\x1b');
          await expect.poll(screen, WAIT).not.toContain('No skills found');
        } else if (!keepSkills) {
          await openSkills();
          await clearSkills();
          await closeSkills(PTY_SUBMIT_INPUT);
        }

        if (changeSeat) {
          writeConfig(projectDir, {
            ...configured,
            implementer: { ...configured.implementer, model: 'new-worker' },
          });
        }
        await submit(action);
        const nextPrompt = midStep ? resumedPrompt : beforeReview ? reviewPrompt : secondPrompt;
        const heading = midStep
          ? '## Task: Add src/greet.mjs'
          : beforeReview
            ? '# Final Implementation Review'
            : '## Task: Add src/farewell.mjs';
        await expect.poll(() => readPrompt(nextPrompt), WAIT).toContain(heading);
        const prompt = readFileSync(nextPrompt, 'utf8');
        if (action !== '/resume') expect(prompt).toContain(action);
        expect(prompt.includes(GREETING_SKILL_BODY), 'skill in the continued prompt').toBe(
          keepSkills,
        );
        expect(loadState({ projectDir, sessionId })?.selectedSkills).toEqual([GREETING_SKILL_ID]);
        const log = readFileSync(join(sessionDir(projectDir, sessionId), SESSION_LOG_FILE), 'utf8');
        expect(log).toContain('"type":"workflow_resumed"');
        if (losesSkill) expect(log).toContain(`skill not found, left out: ${GREETING_SKILL_ID}`);
        if (changeSeat) {
          expect(log).toContain('"cause":"seat-change"');
          expect(log).toContain('"implementerModel":"new-worker"');
        } else if (!midStep) {
          expect(log).toContain('"inProcess":true');
        }
      });
    } finally {
      await reapOrphanRunners(projectDir);
      trust.restore();
      cleanupTempDir(tmpDir);
    }
  },
);

it.each(['resume', 'continue'])(
  '%s opens a read-only view of the run owned by another terminal',
  {
    timeout: 90_000,
  },
  async (command) => {
    const fixture = createStopContinueFixture(() => '');
    const { projectDir, tmpDir } = fixture;
    const trust = useTrustHome('resume-observer');
    const env: Readonly<Record<string, string>> = {
      ...safeChildEnvironment(trust.home),
      XDG_STATE_HOME: fixture.stateHome,
    };
    const calls = join(tmpDir, 'planner-called');
    const ask = join(tmpDir, 'ask');
    const planner = join(tmpDir, 'observer-planner.mjs');
    const questions = {
      kind: 'questions',
      questions: [
        { id: 'q1', text: QUESTION, choices: ['Plain text', 'HTML'], default: 'Plain text' },
      ],
    };
    try {
      writeFileSync(
        join(tmpDir, 'offline.mjs'),
        "globalThis.fetch = async () => { throw new Error('offline'); };\n",
      );
      writeFileSync(
        planner,
        `import { appendFileSync, existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
for await (const chunk of process.stdin) void chunk;
appendFileSync(${JSON.stringify(calls)}, 'called\\n');
while (!existsSync(${JSON.stringify(ask)})) await delay(25);
process.stdout.write(${JSON.stringify(JSON.stringify({ result: questions }))});
`,
      );
      const config = loadConfig(projectDir).config;
      if (config.planner.kind !== 'shell') throw new Error('Expected a shell planner.');
      const configured = { ...config, planner: { ...config.planner, args: [planner] } };
      writeConfig(projectDir, configured);
      await trustDeclaredRunners({ projectDir, config: configured, pathEnv: env.PATH ?? '' });

      await inTerminal(fixture, env, ['start', FEATURE, '--allow-repo-runners'], async (owner) => {
        await expect.poll(() => existsSync(calls), WAIT).toBe(true);
        const sessionId = readActive(projectDir);
        if (sessionId === null) throw new Error('Expected the driving process to publish its run.');
        const ref = { projectDir, sessionId };
        const directory = sessionDir(projectDir, sessionId);
        const pointer = readFileSync(activeFile(projectDir), 'utf8');
        writeSessionDraft(ref, createDraftDocument(OWNER_DRAFT));
        const draftPath = join(directory, 'draft.json');
        const draft = readFileSync(draftPath, 'utf8');

        await inTerminal(
          fixture,
          env,
          [command, command === 'resume' ? '1' : sessionId],
          async (observer) => {
            await expect.poll(observer.screen, WAIT).toContain('Viewing live');
            expect(observer.screen()).not.toContain(OWNER_DRAFT);
            writeFileSync(ask, '');
            await expect.poll(owner.screen, WAIT).toContain('Question 1 of 1');
            await expect.poll(observer.screen, WAIT).toContain(QUESTION);
            await expect.poll(observer.screen, WAIT).toContain(WAITING);
            const statePath = join(directory, 'state.json');
            const transcriptPath = join(directory, 'session.jsonl');
            const state = readFileSync(statePath, 'utf8');
            const transcript = readFileSync(transcriptPath, 'utf8');

            observer.write('/quit');
            await expect.poll(observer.screen, WAIT).toContain('/quit');
            observer.write(PTY_SUBMIT_INPUT);
            expect(await observer.exit).toMatchObject({ exitCode: 0 });
            expect(readFileSync(statePath, 'utf8')).toBe(state);
            expect(readFileSync(transcriptPath, 'utf8')).toBe(transcript);
          },
        );
        expect(readFileSync(draftPath, 'utf8')).toBe(draft);
        expect(readFileSync(activeFile(projectDir), 'utf8')).toBe(pointer);
        expect(readFileSync(calls, 'utf8')).toBe('called\n');
        expect(owner.screen()).toContain('Question 1 of 1');
        owner.write(PTY_EXIT_INPUT);
      });
    } finally {
      await reapOrphanRunners(projectDir);
      trust.restore();
      cleanupTempDir(tmpDir);
    }
  },
);
