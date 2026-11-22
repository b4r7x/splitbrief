import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gitBinary } from '../../../lib/git/client.js';
import { error } from '../../../utils/error.js';
import { removeSandboxTempDirs } from './state/paths.js';

const execFileAsync = promisify(execFile);

type StagedProject = Readonly<{
  path: string;
  cleanup: () => Promise<void>;
}>;

export async function createProject(projectDir: string | undefined): Promise<StagedProject> {
  if (projectDir !== undefined) {
    return { path: resolve(projectDir), cleanup: async () => {} };
  }
  // The canonical path: a sandbox built on it and the cleanup name the same temp folders, even
  // where the system temp folder is a link, as on macOS.
  const path = await realpath(await mkdtemp(join(tmpdir(), 'splitbrief-cli-conformance-')));
  try {
    await execFileAsync(gitBinary(), ['init', '--quiet'], {
      cwd: path,
      env: { PATH: process.env.PATH ?? '' },
    });
  } catch {
    await rm(path, { recursive: true, force: true });
    throw error('harness-failure', 'could not create the staged git project');
  }
  return {
    path,
    cleanup: async () => {
      await rm(path, { recursive: true, force: true });
      removeSandboxTempDirs(path);
    },
  };
}
