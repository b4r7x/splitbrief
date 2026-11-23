import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';
import { observeBackgroundDiscovery } from '#testing/helpers/discovery-observer.js';
import { teardownStores } from '../../../src/cli/bootstrap/init.js';
import {
  defaultStartDeps,
  registerStartCommand,
} from '../../../src/cli/commands/start/register.js';
import type { StartDeps } from '../../../src/cli/commands/start/types.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { sessionsRoot, SPLITBRIEF_DIR } from '../../../src/core/paths.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { prepareExecution } from '../../../src/engine/runners/prepare-execution/prepare.js';
import { glyph } from '../../../src/lib/glyphs.js';
import { routerStore } from '../../../src/stores/navigation/router.js';
import { terminalSizeStore } from '../../../src/stores/ui/terminal-size.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { flushEffects, renderFeature, type RenderFeatureResult } from '#testing/helpers/ink.js';
import { trustDeclaredRunners } from '#testing/helpers/runner-trust.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { spawnCli } from '../helpers/live-cli-harness.js';
import {
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  readState,
} from '../helpers/stop-continue-fixture.js';

const FEATURE = 'Carry skills through the greeting run';
const VIEWPORT = { cols: 120, rows: 40 };
const WAIT = { timeout: 20_000 };
const PROJECT_MARKER = 'PROJECT GREETING SKILL BODY';
const GLOBAL_MARKER = 'GLOBAL GREETING SKILL BODY';
const SKILLS = ['global-greeting', 'project-greeting'] as const;

function writeSkill(root: string, id: string, name: string, body: string): void {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, `${id}.md`), `---\nname: ${name}\n---\n${body}\n`);
}

async function budgetWarnings(projectDir: string, sessionId: string): Promise<string[]> {
  const { events } = await readRunEvents({ projectDir, sessionId });
  return events
    .filter((event) => event.type === 'warning')
    .filter((event) => event.code === 'skills_truncated')
    .map((event) => event.message);
}

function checkedRow(frame: string, name: string): boolean {
  return frame.split('\n').some((line) => line.includes(name) && line.includes(glyph('check')));
}

async function press(ui: RenderFeatureResult, key: string) {
  await flushEffects();
  ui.stdin.write(key);
  await flushEffects();
}

function screen(ui: RenderFeatureResult) {
  return stripAnsiStyles(ui.lastFrame());
}

function createSkillsFixture() {
  return createStopContinueFixture(
    (projectDir) => `import { mkdirSync, writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
writeFileSync(${JSON.stringify(join(projectDir, '..', 'build-prompt.txt'))}, Buffer.concat(chunks));
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
`,
    {
      isolation: 'none',
      consult: (tmpDir) => `(prompt) => {
        process.getBuiltinModule('fs').writeFileSync(
          prompt.includes('Final Implementation Review')
            ? ${JSON.stringify(join(tmpDir, 'review-prompt.txt'))}
            : ${JSON.stringify(join(tmpDir, 'plan-prompt.txt'))},
          prompt,
        );
      }`,
    },
  );
}

it.each([
  { mode: '--plain', ids: [SKILLS[0], SKILLS[0], SKILLS[1]] },
  { mode: '--json', ids: [SKILLS[0], SKILLS[1], SKILLS[0]] },
])('headless start $mode spends the PLAN budget once per skill', async ({ mode, ids }) => {
  const home = useTrustHome('headless-start-skills-home');
  const fixture = createSkillsFixture();
  const { projectDir, tmpDir } = fixture;
  const restorePath = activateSafeCliShimPath(tmpDir);
  try {
    const root = join(projectDir, SPLITBRIEF_DIR, 'skills');
    writeSkill(
      join(home.home, SPLITBRIEF_DIR, 'skills'),
      SKILLS[0],
      'Global greeting',
      `${GLOBAL_MARKER}\n${'g'.repeat(5_000)}`,
    );
    writeSkill(root, SKILLS[1], 'Project greeting', `${PROJECT_MARKER}\n${'p'.repeat(9_500)}`);
    writeSkill(root, 'extra', 'Extra greeting', `EXTRA BODY\n${'e'.repeat(2_000)}`);

    const run = await spawnCli({
      args: [
        'dist/cli.js',
        'start',
        '--project',
        projectDir,
        mode,
        '--allow-repo-runners',
        '--skills',
        [...ids, 'extra'].join(','),
        FEATURE,
      ],
      stateHome: fixture.stateHome,
      timeoutMs: 60_000,
    });
    expect(run.exitCode, run.stderr).toBe(0);
    const sessions = readdirSync(sessionsRoot(projectDir), { withFileTypes: true }).filter(
      (entry) => entry.isDirectory(),
    );
    expect(sessions).toHaveLength(1);
    const sessionId = sessions[0]?.name ?? '';
    const prompt = readFileSync(join(tmpDir, 'plan-prompt.txt'), 'utf8');
    expect
      .soft(prompt.match(/(?:GLOBAL|PROJECT) GREETING SKILL BODY/g))
      .toEqual([GLOBAL_MARKER, PROJECT_MARKER]);
    expect.soft(prompt).toContain('extra.md');
    expect.soft(prompt).not.toContain('EXTRA BODY');
    expect
      .soft(await budgetWarnings(projectDir, sessionId))
      .toEqual(['1 skill over the skills budget, named by path: Extra greeting']);
    expect(readState(fixture, sessionId).selectedSkills).toEqual([...SKILLS, 'extra']);
  } finally {
    restorePath();
    home.restore();
    cleanupTempDir(tmpDir);
  }
});

it('interactive start spends the skills budget in requested order for every seat', async () => {
  const settleDiscovery = observeBackgroundDiscovery();
  const home = useTrustHome('interactive-start-skills-home');
  const fixture = createSkillsFixture();
  const { projectDir, tmpDir } = fixture;
  const restorePath = activateSafeCliShimPath(tmpDir);
  vi.stubEnv('XDG_STATE_HOME', fixture.stateHome);
  vi.stubGlobal('fetch', async () => {
    throw new Error('Replay runs offline');
  });
  const wasTty = process.stdin.isTTY;
  process.stdin.isTTY = true;
  const holdPreparation = Promise.withResolvers<void>();
  let livePicker = '';
  let reopenedPicker = '';
  let sessionId = '';
  const start = async (args: string[], interact: (ui: RenderFeatureResult) => Promise<void>) => {
    const renderApp: StartDeps['renderApp'] = async (app) => {
      terminalSizeStore.__testReset({ ...VIEWPORT, isSmall: false });
      const ui = renderFeature(app, VIEWPORT);
      try {
        await interact(ui);
      } finally {
        ui.unmount();
      }
    };
    const program = new Command().exitOverride();
    registerStartCommand(program, {
      ...defaultStartDeps,
      renderApp,
      prepareExecution: async (input) => {
        await holdPreparation.promise;
        return prepareExecution(input);
      },
    });
    await program.parseAsync(['node', 'splitbrief', 'start', '--project', projectDir, ...args]);
    await settleDiscovery();
  };
  try {
    resetAllStores();
    writeSkill(
      join(projectDir, SPLITBRIEF_DIR, 'skills'),
      SKILLS[1],
      'Project greeting',
      `${PROJECT_MARKER}
${'p'.repeat(9_000)}`,
    );
    writeSkill(
      join(home.home, SPLITBRIEF_DIR, 'skills'),
      SKILLS[0],
      'Global greeting',
      `${GLOBAL_MARKER}
${'g'.repeat(9_000)}`,
    );
    writeSkill(join(projectDir, SPLITBRIEF_DIR, 'skills'), 'extra', 'Extra greeting', 'EXTRA BODY');
    await trustDeclaredRunners({
      projectDir,
      config: loadConfig(projectDir).config,
      pathEnv: process.env.PATH ?? '',
      stateDir: join(home.home, SPLITBRIEF_DIR, 'trust'),
    });

    await start(['--allow-repo-runners', '--skills', SKILLS.join(','), FEATURE], async (ui) => {
      try {
        await vi.waitFor(() => expect(screen(ui)).toContain('Describe your feature'), WAIT);
        await press(ui, '\x13');
        await vi.waitFor(() => expect(screen(ui)).toContain('Extra greeting'), WAIT);
        livePicker = screen(ui);
        await press(ui, '\x1b');
      } finally {
        holdPreparation.resolve();
      }
      await vi.waitFor(() => {
        const route = routerStore.get();
        if (route.screen !== 'workflow' || route.execution.kind !== 'at-rest') {
          throw new Error(screen(ui));
        }
        sessionId = route.run.ref.sessionId;
        expect(readState(fixture, sessionId).phase).toBe('complete');
      }, WAIT);
    });

    teardownStores();
    resetAllStores();
    await start([], async (ui) => {
      await vi.waitFor(() => expect(screen(ui)).toContain('Describe your feature'), WAIT);
      await press(ui, '/sessions');
      await press(ui, '\r');
      await vi.waitFor(() => expect(screen(ui)).toContain('Sessions · 1'), WAIT);
      await press(ui, '\r');
      await vi.waitFor(
        () =>
          expect(routerStore.get()).toMatchObject({
            screen: 'workflow',
            run: { ref: { sessionId } },
            execution: { kind: 'at-rest' },
          }),
        WAIT,
      );
      await press(ui, '/skills');
      await press(ui, '\r');
      await vi.waitFor(() => expect(screen(ui)).toContain('Extra greeting'), WAIT);
      reopenedPicker = screen(ui);
    });

    expect
      .soft(await budgetWarnings(projectDir, sessionId))
      .toContain('1 skill over the skills budget, named by path: Project greeting');
    for (const seat of ['plan', 'build', 'review']) {
      const prompt = readFileSync(join(tmpDir, `${seat}-prompt.txt`), 'utf8');
      expect.soft(prompt.includes(GLOBAL_MARKER), seat).toBe(true);
      expect.soft(prompt.includes(PROJECT_MARKER), seat).toBe(false);
      expect.soft(prompt, seat).toContain('project-greeting.md');
      expect(prompt, seat).not.toContain('EXTRA BODY');
    }
    expect.soft(readState(fixture, sessionId).selectedSkills).toEqual(SKILLS);
    for (const picker of [livePicker, reopenedPicker]) {
      expect(picker).toContain('2 selected');
      expect(checkedRow(picker, 'Project greeting')).toBe(true);
      expect(checkedRow(picker, 'Global greeting')).toBe(true);
      expect(checkedRow(picker, 'Extra greeting')).toBe(false);
    }
  } finally {
    holdPreparation.resolve();
    await settleDiscovery();
    teardownStores();
    resetAllStores();
    if (wasTty === undefined) delete (process.stdin as { isTTY?: boolean }).isTTY;
    else process.stdin.isTTY = wasTty;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    restorePath();
    home.restore();
    cleanupTempDir(tmpDir);
  }
});
