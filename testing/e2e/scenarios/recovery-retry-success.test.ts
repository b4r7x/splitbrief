import { parseShellCommand } from '../../../src/utils/parse-shell-command.js';
import { pasteCommand, printedCommand, jsonResumeCommand } from '../helpers/printed-command.js';
import { readFileSync, realpathSync } from 'node:fs';
import { writeConfig } from '#testing/helpers/config-io.js';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { sessionDir } from '../../../src/core/paths.js';
import { publicSessionReference } from '../../../src/core/sessions/public-reference.js';
import { shellQuoteArg } from '../../../src/utils/shell-quote.js';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { evaluateTsArtifact } from '../helpers/artifact-assertions.js';
import { makeE2eScenarioConfig } from '../helpers/config.js';
import { runE2eWorkflow, setupE2eScenario } from '../helpers/harness.js';
import {
  createStopContinueFixture,
  escapingImplementerScript,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

const scenario = {
  name: 'recovery - task fails, consults the planner, then retries successfully',
  cassetteName: 'recovery-retry-success',
  feature: 'add validation to form handler',
  config: makeE2eScenarioConfig(),
};

describe('e2e: recovery retry success', () => {
  const ctx = setupE2eScenario(scenario);

  it('consults the planner on the failed task, retries it and completes', async () => {
    const summary = await runE2eWorkflow(ctx, scenario);

    const consulted = ctx.events.filter((event) => event.type === 'consult_answered');
    const taskCompleted = ctx.events.filter((event) => event.type === 'task_completed');

    expect(consulted).toMatchObject([{ taskId: 'T001', action: 'guidance' }]);
    expect(taskCompleted.length).toBeGreaterThan(0);
    expect(summary.totalTasks).toBeGreaterThanOrEqual(1);
    const validationPath = join(ctx.projectDir, 'src/form-validation.ts');
    expect(
      evaluateTsArtifact(validationPath, "mod.validateForm({ email: 'ada@example.com' })"),
    ).toEqual({ valid: true, errors: [] });
    expect(evaluateTsArtifact(validationPath, "mod.validateForm({ email: 'broken' }).valid")).toBe(
      false,
    );
  });
});

describe('e2e: recorded recovery headline', () => {
  let fixture: StopContinueFixture | undefined;

  afterEach(() => {
    if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
    fixture = undefined;
  });

  it.each(['plain', 'json', 'json record', 'json event', 'journal', 'hook stdin', 'hook argv'])(
    'pastes the %s retry after a checkout halt',
    async (source) => {
      const target = createStopContinueFixture(escapingImplementerScript, {
        projectName: "operator's project/Bearer Foundation",
      });
      const hookOutput = join(target.tmpDir, 'hook.json');
      const hook =
        "const fs = require('node:fs'); const event = JSON.parse(fs.readFileSync(0, 'utf8')).event; fs.writeFileSync(process.argv[1], JSON.stringify([event.resumeCommand, process.argv[2]]));";
      writeConfig(target.projectDir, {
        ...loadConfig(target.projectDir).config,
        hooks: {
          on_halt: [
            {
              command: 'node',
              args: ['-e', hook, hookOutput, '$' + '{event.resumeCommand}'],
              on_failure: 'warn',
              timeout_ms: 10000,
            },
          ],
        },
      });
      fixture = target;
      const flag = source === 'plain' ? '--plain' : '--json';
      const project = shellQuoteArg(realpathSync(target.projectDir));
      const halted = pasteCommand(
        target,
        `splitbrief start 'Support HTTP Bearer' --project ${project} --allow-hooks ${flag}`,
      );
      expect(halted.exitCode, halted.stderr).toBe(1);
      const sessionId = readActive(fixture.projectDir);
      if (sessionId === null) throw new Error('The halted run saved no session');
      const issue = readState(fixture, sessionId).pendingRecovery;
      expect(issue?.reason).toBe('checkout-changed');
      expect(issue?.seat).toBe('build');

      const { events } = await readRunEvents({ projectDir: fixture.projectDir, sessionId });
      const prompted = events.filter((event) => event.type === 'recovery_prompted');
      expect(prompted).toHaveLength(1);
      expect(prompted[0]).toMatchObject({
        issueId: issue?.id,
        reason: 'checkout-changed',
        headlineSpans: [{ text: expect.stringContaining('Repository changed under T001') }],
      });
      expect(prompted[0]).not.toHaveProperty('seat');
      expect(prompted[0]?.headlineSpans?.map((part) => part.text).join('')).toBe(
        prompted[0]?.headline,
      );

      const log = readFileSync(
        join(sessionDir(target.projectDir, sessionId), 'session.jsonl'),
        'utf8',
      )
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const journal = log.find((entry) => entry.type === 'recovery_prompted')?.data.resumeCommand;
      const [hookStdin, hookArg] = JSON.parse(readFileSync(hookOutput, 'utf8'));
      const stderr = printedCommand(halted.stderr, 'Continue with');
      const commands: Record<string, string> = {
        plain: stderr,
        json: stderr,
        journal,
        'hook stdin': hookStdin,
        'hook argv': hookArg,
      };
      if (source !== 'plain') {
        commands['json record'] = jsonResumeCommand(halted.stdout);
        commands['json event'] = jsonResumeCommand(halted.stdout, true);
      }
      const command = commands[source];
      if (!command) throw new Error('Missing retry from ' + source);
      const reference = publicSessionReference(sessionId);
      expect(reference).toMatch(/^run:/);
      expect.soft(Object.values(commands).every((value) => value === command)).toBe(true);
      expect
        .soft(parseShellCommand(command))
        .toEqual([
          'splitbrief',
          'continue',
          reference,
          '--project',
          realpathSync(target.projectDir),
          '--action',
          'retry',
          flag,
        ]);
      const continued = pasteCommand(target, command);
      expect(continued.exitCode, continued.stderr).toBe(0);
      expect(command.endsWith(source === 'plain' ? ' --plain' : ' --json')).toBe(true);
      expect(readState(target, sessionId).tasks[0]?.status).toBe('done');
    },
  );
});
