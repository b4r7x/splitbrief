import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTempDir } from '#testing/helpers/temp-dir.js';

const ROOT = join(import.meta.dirname, '..', '..', '..');

interface PackResult {
  filename: string;
  files: Array<{ path: string }>;
}

describe('package smoke test', () => {
  it('passes npm strict engine checking on Node 26', () => {
    const { name, version, engines } = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const dir = createTempDir('splitbrief-engine');
    // Replay the package's own install check offline, independent of registry and native builds.
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, engines }));
    writeFileSync(
      join(dir, 'node-version.cjs'),
      "Object.defineProperty(process, 'version', { value: 'v26.0.0' });",
    );
    const install = spawnSync(
      'npm',
      ['install', '--engine-strict', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'],
      {
        cwd: dir,
        env: { ...process.env, NODE_OPTIONS: '--require=./node-version.cjs' },
        encoding: 'utf8',
      },
    );

    expect(install.status, install.stderr).toBe(0);
    expect(install.stderr).not.toContain('EBADENGINE');
  });

  it('installs the packed build, runs --help, --version and doctor --json, and ships no .d.ts declaration files', () => {
    const pkgVersion = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')).version;
    const smokeDir = createTempDir('splitbrief smoke');
    const packDir = join(smokeDir, 'pack');
    const installDir = join(smokeDir, 'install');
    mkdirSync(packDir);
    mkdirSync(installDir);

    const distCli = join(ROOT, 'dist', 'cli.js');
    const distBuiltAt = statSync(distCli).mtimeMs;
    // --ignore-scripts does not stop `prepare`, which rebuilds dist; --script-shell=true runs it through `true`.
    const [packed]: PackResult[] = JSON.parse(
      execFileSync(
        'npm',
        [
          'pack',
          '--ignore-scripts',
          '--script-shell=true',
          '--json',
          '--pack-destination',
          packDir,
        ],
        { cwd: ROOT, stdio: 'pipe', encoding: 'utf-8' },
      ),
    );
    if (!packed) throw new Error('npm pack produced no tarball');
    expect(statSync(distCli).mtimeMs).toBe(distBuiltAt);

    execFileSync(
      'npm',
      ['install', '--no-audit', '--no-fund', '--ignore-scripts', join(packDir, packed.filename)],
      { cwd: installDir, stdio: 'pipe' },
    );
    const binPath = join(installDir, 'node_modules', '.bin', 'splitbrief');

    const help = spawnSync(binPath, ['--help'], {
      cwd: installDir,
      timeout: 30_000,
      encoding: 'utf-8',
    });

    expect(help.status).toBe(0);
    expect(help.stdout).toContain('Usage:');
    expect(help.stdout).toContain('splitbrief');

    const exampleLines = help.stdout
      .split('\n')
      .filter((line) => line.trim().startsWith('$ splitbrief'));
    expect(exampleLines.length).toBeGreaterThanOrEqual(10);
    expect(help.stdout).not.toMatch(/--mode\b/);

    const version = spawnSync(binPath, ['--version'], {
      cwd: installDir,
      timeout: 30_000,
      encoding: 'utf-8',
    });

    expect(version.status).toBe(0);
    expect(version.stdout.trim()).toBe(pkgVersion);

    const doctor = spawnSync(binPath, ['doctor', '--json', '--project', installDir], {
      cwd: installDir,
      timeout: 30_000,
      encoding: 'utf-8',
    });

    const parsed = JSON.parse(doctor.stdout.trim());
    expect(parsed.type).toBe('readiness_report');
    expect(parsed.report).toBeDefined();

    const declarationFiles = packed.files
      .map((file) => file.path)
      .filter((f) => f.endsWith('.d.ts'));

    expect(declarationFiles).toEqual([]);
  });
});
