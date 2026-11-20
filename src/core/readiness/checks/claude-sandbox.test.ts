import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { buildClaudeSandboxChecks, isOnSeatPath } from './claude-sandbox.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A project whose `bin` folder holds an executable `bwrap`. */
function projectWithBwrap(): { projectDir: string; bin: string } {
  const projectDir = mkdtempSync(join(tmpdir(), 'splitbrief-claude-sandbox-'));
  roots.push(projectDir);
  const bin = join(projectDir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'bwrap'), '#!/bin/sh\n');
  chmodSync(join(bin, 'bwrap'), 0o755);
  return { projectDir, bin };
}

function claudeImplementerConfig() {
  return makeConfig({
    planner: { kind: 'cli', tool: 'claude-code' },
    implementer: { kind: 'cli', tool: 'claude-code' },
  });
}

function linuxHost(onPath: readonly string[]) {
  return { platform: 'linux' as const, isOnPath: (program: string) => onPath.includes(program) };
}

describe('buildClaudeSandboxChecks', () => {
  it.each([
    { onPath: ['socat'], missing: ['bwrap'], summary: 'bwrap is not on PATH.' },
    { onPath: ['bwrap'], missing: ['socat'], summary: 'socat is not on PATH.' },
    { onPath: [], missing: ['bwrap', 'socat'], summary: 'bwrap and socat are not on PATH.' },
  ])(
    'warns the default BUILD profile about exactly the missing programs ($missing)',
    ({ onPath, missing, summary }) => {
      const [check] = buildClaudeSandboxChecks(claudeImplementerConfig(), linuxHost(onPath));

      expect(check).toMatchObject({
        id: 'runners.sandbox.claude-code',
        severity: 'warning',
        summary: `Claude Code sandbox cannot start: ${summary}`,
        details: ['Commands Claude Code permits can run without its OS sandbox.'],
        metadata: { tool: 'claude-code', required: ['bwrap', 'socat'], missing },
      });
      expect(check?.fix).toContain('apt-get install bubblewrap socat');
      expect(check?.fix).toContain('AppArmor');
      expect(check).not.toHaveProperty('nextAction');
    },
  );

  it('reports both programs present', () => {
    const [check] = buildClaudeSandboxChecks(
      claudeImplementerConfig(),
      linuxHost(['bwrap', 'socat']),
    );

    expect(check).toEqual({
      id: 'runners.sandbox.claude-code',
      severity: 'ok',
      summary: 'Claude Code sandbox programs bwrap and socat are on PATH.',
      metadata: { tool: 'claude-code', required: ['bwrap', 'socat'], missing: [] },
    });
  });

  const claude = { kind: 'cli', tool: 'claude-code' } as const;
  const codex = { kind: 'cli', tool: 'codex' } as const;
  it.each([
    { name: 'macOS', platform: 'darwin', config: claudeImplementerConfig() },
    {
      name: 'Claude only on PLAN/REVIEW',
      platform: 'linux',
      config: makeConfig({ planner: claude, reviewer: claude, implementer: codex }),
    },
    {
      name: 'non-Claude BUILD',
      platform: 'linux',
      config: makeConfig({ planner: codex, reviewer: 'none', implementer: codex }),
    },
  ] satisfies Array<{
    name: string;
    platform: NodeJS.Platform;
    config: ReturnType<typeof makeConfig>;
  }>)('skips a host or seat that does not need the Linux check ($name)', ({ platform, config }) => {
    expect(buildClaudeSandboxChecks(config, { platform, isOnPath: () => false })).toEqual([]);
  });

  it('keeps a spare profile advisory', () => {
    const config = makeConfig({
      implementerProfiles: {
        default: 'primary',
        profiles: { primary: codex, spare: claude },
      },
    });

    const [check] = buildClaudeSandboxChecks(config, linuxHost([]));

    expect(check?.severity).toBe('warning');
    expect(check).not.toHaveProperty('nextAction');
  });
});

describe('isOnSeatPath', () => {
  it('finds a program on an absolute PATH entry', () => {
    const { projectDir, bin } = projectWithBwrap();

    expect(isOnSeatPath('bwrap', projectDir, ['/nonexistent', bin].join(delimiter))).toBe(true);
  });

  it('never finds a program through a relative or empty PATH entry, which the seat drops', () => {
    const { projectDir } = projectWithBwrap();

    expect(isOnSeatPath('bwrap', projectDir, 'bin')).toBe(false);
    expect(isOnSeatPath('bwrap', join(projectDir, 'bin'), '')).toBe(false);
    expect(isOnSeatPath('bwrap', join(projectDir, 'bin'), ['bin', ''].join(delimiter))).toBe(false);
  });
});
