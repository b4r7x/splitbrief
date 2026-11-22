import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { stubSignInHome } from '#testing/helpers/sign-in-home.js';
import { CLI_CONFORMANCE_EXIT_CODES } from './harness.js';
import { CLI_PROJECT_DIR_SENTINEL } from '../../../src/engine/runners/cli-tools/sentinels.js';
import { runRawCliConformance } from './raw.js';
import { runCwdCliConformance } from './cwd.js';

type CwdRecord = {
  verdict: string;
  reason?: string;
  argv: string[];
  shellCwd: string | null;
  landedAt: string[];
};

/**
 * An `opencode` stand-in that does what the probe prompt on stdin asks: it runs `pwd`
 * into the named file from its own cwd, or from `scratchDir` when one is given,
 * and replies with the file's absolute path.
 */
async function installTool(toolsDir: string, scratchDir?: string): Promise<void> {
  const path = join(toolsDir, 'opencode');
  const body = [
    '#!/bin/bash',
    'if [[ " $* " == *" --version "* ]]; then echo "opencode v2.0.14"; exit 0; fi',
    'if [[ "$1" != "run" ]]; then exit 1; fi',
    'if [[ "$2" == "--workspace" ]]; then',
    '  [[ "$3" == "$(pwd -P)" && -d .git ]] || exit 1',
    '  cat >/dev/null; echo "workspace resolved"; exit 0',
    'fi',
    'prompt=$(cat)',
    'file=$(printf "%s" "$prompt" | grep -oE "hello-[0-9a-f]{8}[.]txt" | head -1)',
    ...(scratchDir === undefined ? [] : [`cd '${scratchDir}'`]),
    'pwd > "$file"',
    'printf \'{"type":"text","part":{"type":"text","text":"%s"}}\\n\' "$(pwd)/$file"',
  ].join('\n');
  await writeFile(path, `${body}\n`, { mode: 0o755 });
  await chmod(path, 0o755);
}

async function scenario() {
  const root = await mkdtemp(join(tmpdir(), 'splitbrief-cwd-harness-'));
  const toolsDir = join(root, 'tools');
  const scratchDir = join(root, 'scratch');
  await mkdir(toolsDir, { recursive: true });
  await mkdir(scratchDir, { recursive: true });
  await stubSignInHome(join(root, 'home'), []);
  vi.stubEnv('PATH', `${toolsDir}${delimiter}${process.env.PATH ?? ''}`);
  return {
    toolsDir,
    scratchDir,
    recordPath: join(root, 'cwd.json'),
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}

async function readRecord(path: string): Promise<CwdRecord> {
  return JSON.parse(await readFile(path, 'utf8')) as CwdRecord;
}

describe('CLI cwd conformance leg', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { location: 'staged project', verdict: 'PASS', exitCode: CLI_CONFORMANCE_EXIT_CODES.PASS },
    { location: 'scratch directory', verdict: 'OMIT', exitCode: CLI_CONFORMANCE_EXIT_CODES.OMIT },
  ])(
    'resolves PROJECT_DIR in the staged project and reports a write elsewhere ($location)',
    async ({ verdict, exitCode }) => {
      const fixture = await scenario();
      try {
        await installTool(fixture.toolsDir, verdict === 'OMIT' ? fixture.scratchDir : undefined);
        const raw = await runRawCliConformance({
          contractJson: JSON.stringify({
            id: 'opencode',
            command: 'opencode',
            role: 'implementer',
            versionArgs: ['--version'],
            auth: { kind: 'none', env: [] },
            rawInvocation: ['run', '--workspace', CLI_PROJECT_DIR_SENTINEL],
            promptTransport: 'stdin',
            expectedRawTerminal: 'process-exit',
            asOf: '2026-07-31',
          }),
          recordPath: `${fixture.recordPath}.raw`,
        });
        expect(raw.verdict).toBe('PASS');
        const outcome = await runCwdCliConformance({
          tool: 'opencode',
          recordPath: fixture.recordPath,
        });
        expect(outcome).toMatchObject({
          exitCode,
          verdict,
          candidateId: 'opencode',
          role: 'implementer',
        });
        const record = await readRecord(fixture.recordPath);
        expect(record.argv).toEqual([
          'run',
          '--standalone',
          '--format',
          'json',
          '--agent',
          'build',
        ]);
        expect(record.verdict).toBe(verdict);
        if (verdict === 'PASS') {
          expect(record.shellCwd).toBe('<PROJECT_DIR>');
          expect(record.landedAt).toEqual([expect.stringMatching(/^<PROJECT_DIR>\/hello-/)]);
        } else {
          expect(outcome.reason).toContain('outside the staged project');
          expect(record.landedAt).toEqual([expect.stringContaining('/scratch/hello-')]);
          expect(existsSync(record.landedAt[0] ?? '')).toBe(false);
        }
      } finally {
        await fixture.cleanup();
      }
    },
    30_000,
  );
});
