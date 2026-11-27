import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { panelModel, preparationHint } from '../../../components/preparation-problem.js';
import { countReadinessChecks } from '../status.js';
import type { ReadinessCheck } from '../types.js';
import { buildIsolationChecks } from './isolation.js';

describe('buildIsolationChecks', () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = createTempDir('readiness-isolation');
  });

  afterEach(() => {
    cleanupTempDir(projectDir);
  });

  function write(path: string, content: string): void {
    const full = join(projectDir, path);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
  }

  function repairHint(checks: ReadinessCheck[]): string {
    const problem = panelModel({
      kind: 'blocked',
      report: {
        generatedAt: '2026-11-20T00:00:00Z',
        projectDir,
        status: 'blocked',
        counts: countReadinessChecks(checks),
        nextAction: { kind: 'fix-config', label: 'Fix config', reason: 'Improve isolation.' },
        sections: [{ id: 'repo', title: 'Repository', checks }],
        metadata: {},
      },
    });
    if (problem === null) throw new Error('Expected a preparation problem');
    return preparationHint(problem, 100, 'composer', false);
  }

  it.each([
    [
      'array workspaces',
      'isolation.workspace-links',
      {
        'package.json': '{"workspaces":["packages/*"]}',
      },
    ],
    [
      'object workspaces',
      'isolation.workspace-links',
      {
        'package.json': '{"workspaces":{"packages":["packages/*"]}}',
      },
    ],
    [
      'pnpm packages',
      'isolation.workspace-links',
      {
        'pnpm-workspace.yaml': 'packages: [packages/*]',
      },
    ],
    [
      'Python __editable__',
      'isolation.python-editable',
      {
        '.venv/pyvenv.cfg': '',
        '.venv/lib/python3.12/site-packages/__editable__.app.pth': '/project',
      },
    ],
    [
      'Python .egg-link',
      'isolation.python-editable',
      {
        '.venv/pyvenv.cfg': '',
        '.venv/lib/python3.12/site-packages/app.egg-link': '/project',
      },
    ],
    ['go.work', 'isolation.build-cache', { 'go.work': 'go 1.22' }],
    [
      'Cargo workspace with target',
      'isolation.build-cache',
      {
        'Cargo.toml': '[workspace]\nmembers = ["crates/*"]',
        'target/example': '',
      },
    ],
  ] as const)('offers an explicit isolation repair for %s', (_stack, id, files) => {
    for (const [path, bytes] of Object.entries(files)) write(path, bytes);
    const checks = buildIsolationChecks(projectDir, undefined);
    expect(checks).toEqual([
      expect.objectContaining({
        id,
        severity: 'blocker',
        summary: expect.stringContaining('Run in your checkout.'),
        fix: expect.stringContaining('workflow.isolation: worktree'),
      }),
    ]);
    expect(repairHint(checks)).toContain('alt+c use your checkout');
    expect(repairHint(checks)).toContain('alt+w keep the worktree');
  });

  it.each([
    ['none', 'none', false],
    ['worktree', 'worktree', true],
    ['staged-copy', 'staged-copy', true],
    ['an ordinary project', undefined, false],
  ] as const)('offers no repair for %s', (_case, isolation, warns) => {
    write(
      'package.json',
      isolation === undefined ? '{"name":"app"}' : '{"workspaces":["packages/*"]}',
    );
    const checks = buildIsolationChecks(projectDir, isolation);
    expect(checks).toEqual(
      warns
        ? [expect.objectContaining({ id: 'isolation.workspace-links', severity: 'warning' })]
        : [],
    );
    expect(repairHint(checks)).not.toMatch(/alt\+[cw]/u);
  });

  it('warns for a monorepo fixture with workspace links', () => {
    write('package.json', JSON.stringify({ name: 'mono', workspaces: ['packages/*'] }));
    write('packages/a/package.json', JSON.stringify({ name: 'a' }));
    mkdirSync(join(projectDir, 'node_modules'));
    symlinkSync(join(projectDir, 'packages/a'), join(projectDir, 'node_modules/a'), 'dir');

    expect(realpathSync(join(projectDir, 'node_modules/a'))).toBe(
      realpathSync(join(projectDir, 'packages/a')),
    );
    const checks = buildIsolationChecks(projectDir, 'worktree');

    expect(checks).toHaveLength(1);
    expect(checks[0]?.id).toBe('isolation.workspace-links');
    expect(checks[0]?.severity).toBe('warning');
  });

  it('recommends the checkout when a linked monorepo leaves workflow.isolation unset', () => {
    write('package.json', JSON.stringify({ name: 'mono', workspaces: ['packages/*'] }));
    write('packages/a/package.json', JSON.stringify({ name: 'a' }));
    mkdirSync(join(projectDir, 'node_modules'));
    symlinkSync(join(projectDir, 'packages/a'), join(projectDir, 'node_modules/a'), 'dir');

    const checks = buildIsolationChecks(projectDir, undefined);

    expect(checks).toEqual([
      expect.objectContaining({
        id: 'isolation.workspace-links',
        severity: 'blocker',
        nextAction: 'fix-config',
      }),
    ]);
    expect(checks[0]?.fix).toContain('`workflow.isolation: none`');
    expect(checks[0]?.fix).toContain('`workflow.isolation: worktree`');
  });

  it('emits nothing for a linked monorepo that confirmed workflow.isolation: none', () => {
    write('package.json', JSON.stringify({ name: 'mono', workspaces: ['packages/*'] }));
    write('go.work', 'go 1.22\n');

    expect(buildIsolationChecks(projectDir, 'none')).toEqual([]);
  });

  it.each(['worktree', 'staged-copy'] as const)(
    'keeps the warning for a linked monorepo with explicit %s',
    (isolation) => {
      write('package.json', JSON.stringify({ name: 'mono', workspaces: ['packages/*'] }));

      expect(buildIsolationChecks(projectDir, isolation)).toEqual([
        expect.objectContaining({ id: 'isolation.workspace-links', severity: 'warning' }),
      ]);
    },
  );

  it('emits nothing for a plain package with workflow.isolation unset', () => {
    write('package.json', JSON.stringify({ name: 'app' }));

    expect(buildIsolationChecks(projectDir, undefined)).toEqual([]);
  });

  it('warns for a pnpm workspace that lists packages', () => {
    write('package.json', JSON.stringify({ name: 'mono' }));
    write('pnpm-workspace.yaml', 'packages:\n  - packages/*\n');

    expect(buildIsolationChecks(projectDir, 'worktree').map((check) => check.id)).toEqual([
      'isolation.workspace-links',
    ]);
  });

  it('warns for object-form package workspaces', () => {
    write('package.json', JSON.stringify({ workspaces: { packages: ['packages/*'] } }));

    expect(buildIsolationChecks(projectDir, 'worktree')).toEqual([
      expect.objectContaining({ id: 'isolation.workspace-links', severity: 'warning' }),
    ]);
  });

  it('propagates malformed pnpm workspace YAML', () => {
    write('pnpm-workspace.yaml', 'packages: [\n');

    expect(() => buildIsolationChecks(projectDir, 'worktree')).toThrow();
  });

  it('propagates a pnpm workspace read error', () => {
    mkdirSync(join(projectDir, 'pnpm-workspace.yaml'));

    expect(() => buildIsolationChecks(projectDir, 'worktree')).toThrow();
  });

  it('does not warn for a pnpm-workspace.yaml that holds only settings', () => {
    write('package.json', JSON.stringify({ name: 'app' }));
    write('pnpm-workspace.yaml', 'onlyBuiltDependencies:\n  - esbuild\n');

    expect(buildIsolationChecks(projectDir, 'worktree')).toEqual([]);
  });

  it('no warning for a plain package', () => {
    write('package.json', JSON.stringify({ name: 'app', scripts: { test: 'vitest' } }));

    expect(buildIsolationChecks(projectDir, 'worktree')).toEqual([]);
  });

  it('warns for a Python editable install in a venv under the project', () => {
    write('.venv/pyvenv.cfg', 'home = /usr/bin\n');
    write('.venv/lib/python3.12/site-packages/__editable__.app-0.1.pth', '/project/src\n');

    expect(buildIsolationChecks(projectDir, 'worktree').map((check) => check.id)).toEqual([
      'isolation.python-editable',
    ]);
  });

  it('warns for a legacy egg-link editable install', () => {
    write('venv/pyvenv.cfg', 'home = /usr/bin\n');
    write('venv/lib/python3.9/site-packages/app.egg-link', '/project\n.\n');

    expect(buildIsolationChecks(projectDir, 'worktree').map((check) => check.id)).toEqual([
      'isolation.python-editable',
    ]);
  });

  it.each([
    ['tools/.venv', '__editable__.app-0.1.pth'],
    ['tools/python/venv', 'app.egg-link'],
  ])('warns for a nested venv at %s with %s', (venv, marker) => {
    write(`${venv}/pyvenv.cfg`, 'home = /usr/bin\n');
    write(`${venv}/lib/python3.12/site-packages/${marker}`, '/project/src\n');

    expect(buildIsolationChecks(projectDir, 'worktree')).toEqual([
      expect.objectContaining({ id: 'isolation.python-editable', severity: 'warning' }),
    ]);
  });

  it('does not warn for a venv with only regular installs', () => {
    write('.venv/pyvenv.cfg', 'home = /usr/bin\n');
    write('.venv/lib/python3.12/site-packages/requests/__init__.py', '');

    expect(buildIsolationChecks(projectDir, 'worktree')).toEqual([]);
  });

  it('warns for a go.work file', () => {
    write('go.work', 'go 1.22\n\nuse ./svc\n');

    expect(buildIsolationChecks(projectDir, 'worktree').map((check) => check.id)).toEqual([
      'isolation.build-cache',
    ]);
  });

  it('warns for a Cargo workspace whose target lives in the checkout', () => {
    write('Cargo.toml', '[workspace]\nmembers = ["crates/*"]\n');
    mkdirSync(join(projectDir, 'target'));

    expect(buildIsolationChecks(projectDir, 'worktree').map((check) => check.id)).toEqual([
      'isolation.build-cache',
    ]);
  });

  it('does not warn for a Cargo workspace with no target in the checkout', () => {
    write('Cargo.toml', '[workspace]\nmembers = ["crates/*"]\n');

    expect(buildIsolationChecks(projectDir, 'worktree')).toEqual([]);
  });

  it('does not warn for a Cargo workspace with a regular target file', () => {
    write('Cargo.toml', '[workspace]\nmembers = ["crates/*"]\n');
    write('target', 'not a build cache\n');

    expect(buildIsolationChecks(projectDir, 'worktree')).toEqual([]);
  });

  it('does not warn for a single Cargo crate with a target', () => {
    write('Cargo.toml', '[package]\nname = "app"\n');
    mkdirSync(join(projectDir, 'target'));

    expect(buildIsolationChecks(projectDir, 'worktree')).toEqual([]);
  });
});
