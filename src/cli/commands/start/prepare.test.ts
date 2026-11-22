import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { testCliSeats } from '#testing/helpers/runner-gate.js';
import {
  cleanupStartReadinessDirs,
  cliEvidence,
  executable,
  projectWithConfig,
} from '#testing/helpers/start-readiness.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { sessionDir } from '../../../core/paths.js';
import type { ReadinessReport } from '../../../core/readiness/types.js';
import { readActive } from '../../../core/sessions/active-pointer.js';
import { prepareNewSession } from '../../../core/sessions/prepare.js';
import { prepareExecution } from '../../../engine/runners/prepare-execution/prepare.js';
import { cliPreparationPolicy } from '../../preparation.js';
import { prepareStartExecution } from './prepare.js';

const directories: string[] = [];

// A cli seat with no model makes preparation read the model the tool selected on this host, so
// each case gets a host holding only what it wrote there.
beforeEach(() => {
  const home = createTempDir('start-preparation-home');
  directories.push(home);
  vi.stubEnv('HOME', home);
  vi.stubEnv('XDG_CONFIG_HOME', join(home, '.config'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const directory of directories.splice(0)) cleanupTempDir(directory);
  cleanupStartReadinessDirs();
});

function readyReport(projectDir: string): ReadinessReport {
  return {
    generatedAt: '2026-08-04T00:00:00.000Z',
    projectDir,
    status: 'ready',
    counts: { ok: 1, info: 0, warning: 0, blocker: 0 },
    nextAction: { kind: 'continue', label: 'Continue', reason: 'Ready' },
    sections: [
      {
        id: 'runners',
        title: 'Runners',
        checks: [{ id: 'runners.configured', severity: 'ok', summary: 'Configured' }],
      },
    ],
    metadata: {},
  };
}

describe('start preparation', () => {
  it('uses one fresh evidence set for readiness and CLI admission', async () => {
    const config = makeConfig({
      planner: { kind: 'cli', tool: 'codex' },
      validation: { endChecks: false, testCommand: 'noop' },
    });
    const projectDir = projectWithConfig(config);
    const report = readyReport(projectDir);
    const collect = vi.fn(async () => ({ report, config }));
    const detect = vi.fn(async ({ context }) => cliEvidence(context));
    const prepareSession = vi.fn(() => {
      const ownership = {
        version: 1 as const,
        sessionId: 'prepared-session',
        generation: '11111111-1111-4111-8111-111111111111',
      };
      return {
        kind: 'prepared' as const,
        session: {
          ref: { projectDir, sessionId: ownership.sessionId },
          ownership,
          active: ownership,
        },
      };
    });
    const emit = vi.fn();

    const execution = await prepareStartExecution({
      projectDir,
      feature: 'fresh admission',
      opts: {},
      transport: 'headless',
      emitReadiness: emit,
      prepare: (input) =>
        prepareExecution({
          ...input,
          deps: {
            collectReadiness: collect,
            detectRunnerEvidence: detect,
            resolveCliExecutableAliases: async () => ({
              command: 'codex',
              executable,
              usedFallback: false,
            }),
            prepareNewSession: prepareSession,
            collectArgVectorPreflightChecks: async () => [],
            newPreparationId: () => 'start-preparation',
          },
        }),
    });

    expect(collect).toHaveBeenCalledOnce();
    expect(detect).toHaveBeenCalledOnce();
    expect(prepareSession).toHaveBeenCalledOnce();
    expect(emit).toHaveBeenCalledWith(execution.report, execution.session.ref);
    expect(execution.gates).toEqual([
      expect.objectContaining({
        kind: 'cli',
        slot: { role: 'planner' },
        preparationId: 'start-preparation',
        executable,
      }),
      expect.objectContaining({
        kind: 'api',
        slot: { role: 'implementer', profile: 'default' },
        preparationId: 'start-preparation',
      }),
    ]);
  });

  it('emits a fresh blocked report without creating a session', async () => {
    const config = makeConfig({
      planner: { kind: 'shell', command: 'true', model: 'shell', contextLength: 32_768 },
    });
    const projectDir = projectWithConfig(config);
    const report = {
      ...readyReport(projectDir),
      status: 'blocked' as const,
      counts: { ok: 0, info: 0, warning: 0, blocker: 1 },
      nextAction: { kind: 'fix-config' as const, label: 'Fix config', reason: 'Blocked' },
    };
    const emit = vi.fn();

    await expect(
      prepareStartExecution({
        projectDir,
        feature: 'blocked admission',
        opts: {},
        transport: 'headless',
        emitReadiness: emit,
        prepare: async () => ({ kind: 'blocked', report }),
      }),
    ).rejects.toMatchObject({ kind: 'cli-error' });
    expect(emit).toHaveBeenCalledWith(report);
  });

  it('failure writing the identified first record rolls back that exact session', async () => {
    const config = makeConfig();
    const projectDir = projectWithConfig(config);
    const report = readyReport(projectDir);
    let preparedSessionId: string | undefined;
    const emit = vi.fn(() => {
      expect(readActive(projectDir)).toBe(preparedSessionId);
      throw new Error('output stream closed');
    });

    await expect(
      prepareStartExecution({
        projectDir,
        feature: 'failed readiness emission',
        opts: {},
        transport: 'headless',
        emitReadiness: emit,
        prepare: async () => {
          const prepared = prepareNewSession({
            projectDir,
            feature: 'failed readiness emission',
            config,
            report,
          });
          if (prepared.kind === 'aborted') throw new Error('unexpected aborted preparation');
          preparedSessionId = prepared.session.ref.sessionId;
          return {
            kind: 'prepared',
            execution: {
              purpose: 'new-workflow',
              config,
              sourceConfig: config,
              preparationId: 'readiness-emission-failure',
              report,
              gates: [],
              cliSeats: testCliSeats([]),
              session: { kind: 'new', ...prepared.session },
              runtime: {
                feature: 'failed readiness emission',
                allowRepoRunners: false,
                allowHooks: false,
              },
            },
          };
        },
      }),
    ).rejects.toThrow('output stream closed');

    expect(preparedSessionId).toBeDefined();
    expect(emit).toHaveBeenCalledWith(report, { projectDir, sessionId: preparedSessionId });
    expect(existsSync(sessionDir(projectDir, preparedSessionId as string))).toBe(false);
    expect(readActive(projectDir)).toBeNull();
  });

  it('keeps entry-point policy differences inside the shared preparation policy', () => {
    expect(
      cliPreparationPolicy({ purpose: 'new-workflow', interaction: 'interactive', opts: {} }),
    ).toMatchObject({
      purpose: 'new-workflow',
      interaction: 'interactive',
      unverifiedAuth: 'disclosed',
    });
    expect(
      cliPreparationPolicy({
        purpose: 'resume',
        interaction: 'headless',
        opts: { allowUnverifiedAuth: true },
      }),
    ).toMatchObject({ purpose: 'resume', interaction: 'headless', unverifiedAuth: 'allowed' });
    expect(
      cliPreparationPolicy({ purpose: 'spec', interaction: 'headless', opts: {} }),
    ).toMatchObject({ purpose: 'spec', interaction: 'headless', unverifiedAuth: 'denied' });
    expect(
      cliPreparationPolicy({ purpose: 'review', interaction: 'headless', opts: {} }),
    ).toMatchObject({ purpose: 'review', interaction: 'headless', unverifiedAuth: 'denied' });
  });
});
