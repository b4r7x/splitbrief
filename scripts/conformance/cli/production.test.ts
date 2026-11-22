import type {
  BoundedProcessResult,
  BoundedProcessRunner,
} from '../../../src/lib/process/bounded-run.js';
import { chmod, readFile, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { nodeCliScript } from '#testing/helpers/prompt-cli-script.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import type { CliExecutableIdentity } from '../../../src/core/discovery/detection/executable.js';
import { CLI_CONFORMANCE_EXIT_CODES } from './harness.js';
import { runProductionCliConformance } from './production.js';
import { runRawCliConformance } from './raw.js';
import type { RawCliCandidateContract } from './candidate-contract.js';
import { contractSha256 } from '../../../src/utils/contract-sha256.js';
import { CandidateEvidence } from '../evidence.js';
import { readRawCaptureRecord } from '../evidence-file.js';

async function currentExecutableIdentity(): Promise<CliExecutableIdentity> {
  const path = process.execPath;
  const info = await stat(path);
  return {
    path,
    fingerprint: { dev: info.dev, ino: info.ino, size: info.size, mtimeMs: info.mtimeMs },
  };
}

const processResult = (stdout = 'ok'): BoundedProcessResult => ({
  stdout,
  stderr: '',
  exitCode: 0,
  signal: null,
  timedOut: false,
  outputExceeded: false,
});

const baseContract = {
  id: 'fixture-cli',
  command: 'fixture-cli',
  role: 'planner' as const,
  versionArgs: ['--version'],
  auth: { kind: 'none', env: [] as const },
  rawInvocation: ['--print'],
  promptTransport: 'stdin' as const,
  expectedRawTerminal: 'process-exit',
  asOf: '2026-07-31',
};

function rawOptions(contract: unknown, processRunner: BoundedProcessRunner, recordPath: string) {
  return {
    contractJson: JSON.stringify(contract),
    recordPath,
    projectDir: dirname(recordPath),
    resolveExecutable: currentExecutableIdentity,
    processRunner,
  };
}

async function moduleWithCandidate(
  directory: string,
  contract: typeof baseContract,
  role: 'planner' | 'implementer' = 'planner',
): Promise<string> {
  const candidate = { ...contract, role };
  const hash = contractSha256(candidate);
  const path = join(directory, 'candidate.mjs');
  const source = `
export const CLI_CONFORMANCE_CANDIDATES = [{
  id: ${JSON.stringify(candidate.id)},
  role: ${JSON.stringify(role)},
  rawContract: ${JSON.stringify(candidate)},
  contractSha256: ${JSON.stringify(hash)},
  adapter: {
    descriptor: { id: ${JSON.stringify(candidate.id)} },
    role: ${JSON.stringify(role)},
    buildArgs: () => ['-e', ${JSON.stringify(nodeCliScript('process.stdout.write("ok")'))}],
    validateArgs: () => ({ valid: true }),
    environment: {},
    outputContract: { kind: 'text-exit', successfulExitCodes: [0] },
    parse: () => [],
    terminal: () => ({ type: 'result', status: 'completed', text: 'ok', usage: null, nativeSessionId: null, error: null, partial: false }),
    probe: { version: { command: ['fixture-cli', '--version'], cwd: 'neutral', maxOutputBytes: 1024 } }
  }
}];
`;
  await writeFile(path, source, { encoding: 'utf8', mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

type CandidateModuleOptions = Readonly<{
  readonly buildArgs?: string;
  readonly validateArgs?: string;
  readonly encodePrompt?: string;
  readonly outputContract?: string;
  readonly parse?: string;
  readonly terminal?: string;
}>;

async function moduleWithCustomCandidate(
  directory: string,
  contract: RawCliCandidateContract,
  options: CandidateModuleOptions = {},
): Promise<string> {
  const candidate = { ...contract };
  const hash = contractSha256(candidate);
  const buildArgs =
    options.buildArgs ??
    `() => ['-e', ${JSON.stringify(nodeCliScript('process.stdout.write("ok")'))}]`;
  const validateArgs = options.validateArgs ?? '() => ({ valid: true })';
  const outputContract =
    options.outputContract ?? `{ kind: 'text-exit', successfulExitCodes: [0] }`;
  const parse = options.parse ?? '() => []';
  const terminal =
    options.terminal ??
    `() => ({ type: 'result', status: 'completed', text: 'ok', usage: null, nativeSessionId: null, error: null, partial: false })`;
  const path = join(directory, `${candidate.id}-${candidate.role}.mjs`);
  const source = `
export const CLI_CONFORMANCE_CANDIDATES = [{
  id: ${JSON.stringify(candidate.id)},
  role: ${JSON.stringify(candidate.role)},
  rawContract: ${JSON.stringify(candidate)},
  contractSha256: ${JSON.stringify(hash)},
  adapter: {
    descriptor: { id: ${JSON.stringify(candidate.id)} },
    role: ${JSON.stringify(candidate.role)},
    encodePrompt: ${options.encodePrompt ?? 'undefined'},
    buildArgs: ${buildArgs},
    validateArgs: ${validateArgs},
    environment: {},
    outputContract: ${outputContract},
    parse: ${parse},
    terminal: ${terminal},
    probe: { version: { command: ['fixture-cli', '--version'], cwd: 'neutral', maxOutputBytes: 1024 } }
  }
}];
`;
  await writeFile(path, source, { encoding: 'utf8', mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

describe('CLI production conformance lane', () => {
  it.each(['planner', 'implementer'] as const)(
    'reuses the raw record for the named candidate and role %s',
    async (role) => {
      const directory = createTempDir('splitbrief-cli-harness');
      try {
        const recordPath = join(directory, 'evidence.json');
        const contract = { ...baseContract, role };
        const raw = await runRawCliConformance(
          rawOptions(contract, async () => processResult(), recordPath),
        );
        expect(raw.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.PASS);
        const { rawCapture } = JSON.parse(await readFile(recordPath, 'utf8'));
        const modulePath = await moduleWithCustomCandidate(directory, contract, {
          buildArgs: `() => ['-e', ${JSON.stringify(
            nodeCliScript(
              'require("node:fs").writeFileSync("change.txt", "changed"); process.stdout.write("ok")',
            ),
          )}]`,
        });
        const production = await runProductionCliConformance({
          modulePath,
          role,
          recordPath,
          projectDir: directory,
          resolveExecutable: currentExecutableIdentity,
        });
        expect(production.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.PASS);
        const evidence = CandidateEvidence.parse(JSON.parse(await readFile(recordPath, 'utf8')));
        expect(evidence.rawCapture).toEqual(rawCapture);
        expect(evidence.productionConformance).toMatchObject({
          candidateId: contract.id,
          role,
          contractSha256: contractSha256(contract),
        });
        expect(await readFile(join(directory, 'change.txt'), 'utf8')).toBe('changed');
      } finally {
        cleanupTempDir(directory);
      }
    },
  );

  it.each([
    { mismatch: 'candidate', raw: { id: 'other-cli' }, reason: 'did not identify one entry' },
    { mismatch: 'hash', raw: { asOf: '2026-08-01' }, reason: 'contract hash does not match' },
  ])('rejects a different identity or canonical hash ($mismatch)', async ({ raw, reason }) => {
    const directory = createTempDir('splitbrief-cli-harness');
    try {
      const recordPath = join(directory, 'evidence.json');
      const outcome = await runRawCliConformance(
        rawOptions({ ...baseContract, ...raw }, async () => processResult(), recordPath),
      );
      expect(outcome.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.PASS);
      const original = await readFile(recordPath, 'utf8');
      const modulePath = await moduleWithCandidate(directory, baseContract);
      await expect(
        runProductionCliConformance({
          modulePath,
          role: 'planner',
          recordPath,
          projectDir: directory,
          resolveExecutable: currentExecutableIdentity,
        }),
      ).resolves.toMatchObject({
        exitCode: CLI_CONFORMANCE_EXIT_CODES.HARNESS_FAILURE,
        reason: expect.stringContaining(reason),
      });
      expect(await readFile(recordPath, 'utf8')).toBe(original);
    } finally {
      cleanupTempDir(directory);
    }
  });

  it.each(['planner', 'implementer'] as const)(
    'rejects a conflicting raw role before invoking the %s candidate',
    async (role) => {
      const directory = createTempDir('splitbrief-cli-harness');
      try {
        const recordPath = join(directory, 'evidence.json');
        const raw = await runRawCliConformance(
          rawOptions({ ...baseContract, role }, async () => processResult(), recordPath),
        );
        expect(raw.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.PASS);
        const rawCapture = await readRawCaptureRecord(recordPath, {
          label: 'CLI',
          standalone: true,
        });
        const conflictingRole = role === 'planner' ? 'implementer' : 'planner';
        const original = JSON.stringify({ rawCapture: { ...rawCapture, role: conflictingRole } });
        await writeFile(recordPath, original);
        const planner = await moduleWithCustomCandidate(directory, baseContract);
        const implementer = await moduleWithCustomCandidate(directory, {
          ...baseContract,
          role: 'implementer',
        });
        const modulePath = join(directory, 'both-roles.mjs');
        await writeFile(
          modulePath,
          `import { CLI_CONFORMANCE_CANDIDATES as planners } from './${basename(planner)}';
import { CLI_CONFORMANCE_CANDIDATES as implementers } from './${basename(implementer)}';
export const CLI_CONFORMANCE_CANDIDATES = [...planners, ...implementers];
`,
        );
        const resolveExecutable = vi.fn(async () => {
          throw new Error('replay must not resolve an executable for a conflicting role');
        });

        const replay = runProductionCliConformance({
          modulePath,
          role,
          recordPath,
          projectDir: directory,
          resolveExecutable,
        });

        await expect.soft(replay).resolves.toMatchObject({
          exitCode: CLI_CONFORMANCE_EXIT_CODES.HARNESS_FAILURE,
          reason: expect.stringContaining('raw evidence role does not match'),
        });
        expect.soft(resolveExecutable).not.toHaveBeenCalled();
        expect(await readFile(recordPath, 'utf8')).toBe(original);
      } finally {
        cleanupTempDir(directory);
      }
    },
  );

  it('fails closed for absent raw evidence, wrong role, and a missing named export', async () => {
    const directory = createTempDir('splitbrief-cli-harness');
    try {
      const missingRecord = await runProductionCliConformance({
        modulePath: join(directory, 'missing.mjs'),
        role: 'planner',
        recordPath: join(directory, 'absent.json'),
        projectDir: directory,
      });
      expect(missingRecord.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.HARNESS_FAILURE);

      const recordPath = join(directory, 'evidence.json');
      await writeFile(
        recordPath,
        JSON.stringify({
          rawCapture: {
            candidateId: baseContract.id,
            role: baseContract.role,
            contractSha256: contractSha256(baseContract),
            stdout: '',
            stderr: '',
          },
        }),
      );
      const wrongExport = join(directory, 'wrong.mjs');
      await writeFile(wrongExport, 'export const CANDIDATES = [];\n');
      const wrong = await runProductionCliConformance({
        modulePath: wrongExport,
        role: 'planner',
        recordPath,
        projectDir: directory,
      });
      expect(wrong.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.HARNESS_FAILURE);

      const validModule = await moduleWithCandidate(directory, baseContract);
      const roleMiss = await runProductionCliConformance({
        modulePath: validModule,
        role: 'implementer',
        recordPath,
        projectDir: directory,
      });
      expect(roleMiss.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.HARNESS_FAILURE);
    } finally {
      cleanupTempDir(directory);
    }
  });

  it('rejects adapter argument conflicts without spawning the candidate process', async () => {
    const directory = createTempDir('splitbrief-cli-harness');
    try {
      const recordPath = join(directory, 'conflict.json');
      const raw = await runRawCliConformance(
        rawOptions(baseContract, async () => processResult(), recordPath),
      );
      expect(raw.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.PASS);
      const marker = join(directory, 'spawned.txt');
      const modulePath = await moduleWithCustomCandidate(directory, baseContract, {
        validateArgs: `() => ({ valid: false, conflicts: ['--prompt', 'secret-value'] })`,
        buildArgs: `() => ['-e', ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'spawned')`)}]`,
      });
      const production = await runProductionCliConformance({
        modulePath,
        role: 'planner',
        recordPath,
        projectDir: directory,
        resolveExecutable: currentExecutableIdentity,
      });
      expect(production.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.HARNESS_FAILURE);
      expect(production.reason).toContain('adapter rejected');
      expect(await fileExists(marker)).toBe(false);
      const evidence = JSON.parse(await readFile(recordPath, 'utf8')) as Record<string, unknown>;
      expect(JSON.stringify(evidence)).not.toContain('secret-value');
    } finally {
      cleanupTempDir(directory);
    }
  });

  it('proves direct-change versus no-op implementer outcomes and text-exit terminal handling', async () => {
    const directory = createTempDir('splitbrief-cli-harness');
    try {
      const changedContract = {
        ...baseContract,
        id: 'fixture-changing-cli',
        role: 'implementer' as const,
      };
      const changedRecord = join(directory, 'changed.json');
      const raw = await runRawCliConformance(
        rawOptions(changedContract, async () => processResult(), changedRecord),
      );
      expect(raw.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.PASS);
      const changedPath = join(directory, 'changed.txt');
      const changedModule = await moduleWithCustomCandidate(directory, changedContract, {
        buildArgs: `() => ['-e', ${JSON.stringify(nodeCliScript(`require('node:fs').writeFileSync(${JSON.stringify(changedPath)}, 'changed'); process.stdout.write('changed')`))}]`,
      });
      const changed = await runProductionCliConformance({
        modulePath: changedModule,
        role: 'implementer',
        recordPath: changedRecord,
        projectDir: directory,
        resolveExecutable: currentExecutableIdentity,
      });
      expect(changed.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.PASS);
      expect(await fileExists(changedPath)).toBe(true);

      const noopContract = {
        ...baseContract,
        id: 'fixture-noop-cli',
        role: 'implementer' as const,
      };
      const noopRecord = join(directory, 'noop.json');
      const noopRaw = await runRawCliConformance(
        rawOptions(noopContract, async () => processResult(), noopRecord),
      );
      expect(noopRaw.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.PASS);
      const noopModule = await moduleWithCustomCandidate(directory, noopContract);
      const noop = await runProductionCliConformance({
        modulePath: noopModule,
        role: 'implementer',
        recordPath: noopRecord,
        projectDir: directory,
        resolveExecutable: currentExecutableIdentity,
      });
      expect(noop.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.OMIT);
      expect(noop.verdict).toBe('OMIT');
    } finally {
      cleanupTempDir(directory);
    }
  });

  it('accepts structured terminal output and omits when its terminal is missing', async () => {
    const directory = createTempDir('splitbrief-cli-harness');
    try {
      const terminalContract = {
        ...baseContract,
        id: 'fixture-structured-cli',
        expectedRawTerminal: 'terminal',
      };
      const recordPath = join(directory, 'structured.json');
      const raw = await runRawCliConformance(
        rawOptions(terminalContract, async () => processResult('terminal'), recordPath),
      );
      expect(raw.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.PASS);
      const terminalEvent = `({ type: 'result', status: 'completed', text: 'terminal', usage: null, nativeSessionId: null, error: null, partial: false })`;
      const modulePath = await moduleWithCustomCandidate(directory, terminalContract, {
        outputContract: `{ kind: 'structured-terminal', terminalEvent: 'required' }`,
        buildArgs: `() => ['-e', ${JSON.stringify(nodeCliScript("process.stdout.write('terminal\\n')"))}]`,
        parse: `(line) => line === 'terminal' ? [${terminalEvent}] : []`,
        terminal: `() => ${terminalEvent}`,
      });
      const production = await runProductionCliConformance({
        modulePath,
        role: 'planner',
        recordPath,
        projectDir: directory,
        resolveExecutable: currentExecutableIdentity,
      });
      expect(production.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.PASS);

      const missingContract = { ...terminalContract, id: 'fixture-missing-terminal-cli' };
      const missingRecord = join(directory, 'missing-terminal.json');
      const missingRaw = await runRawCliConformance(
        rawOptions(missingContract, async () => processResult('terminal'), missingRecord),
      );
      expect(missingRaw.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.PASS);
      const missingModule = await moduleWithCustomCandidate(directory, missingContract, {
        outputContract: `{ kind: 'structured-terminal', terminalEvent: 'required' }`,
        buildArgs: `() => ['-e', ${JSON.stringify(nodeCliScript("process.stdout.write('not-terminal\\n')"))}]`,
        parse: `(line) => line === 'not-terminal' ? [{ type: 'text', channel: 'assistant', text: line }] : []`,
      });
      const missing = await runProductionCliConformance({
        modulePath: missingModule,
        role: 'planner',
        recordPath: missingRecord,
        projectDir: directory,
        resolveExecutable: currentExecutableIdentity,
      });
      expect(missing.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.OMIT);
      expect(missing.verdict).toBe('OMIT');
    } finally {
      cleanupTempDir(directory);
    }
  });

  it("sends the prompt on stdin in the adapter's own encoding", async () => {
    const directory = createTempDir('splitbrief-cli-harness');
    try {
      const framedContract = { ...baseContract, id: 'fixture-framed-cli' };
      const recordPath = join(directory, 'framed.json');
      const raw = await runRawCliConformance(
        rawOptions(framedContract, async () => processResult(), recordPath),
      );
      expect(raw.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.PASS);
      const modulePath = await moduleWithCustomCandidate(directory, framedContract, {
        encodePrompt: `({ prompt }) => Promise.resolve('framed:' + prompt)`,
        buildArgs: `() => ['-e', ${JSON.stringify("let s='';process.stdin.on('data',(d)=>{s+=d});process.stdin.on('end',()=>{process.stdout.write('ok');process.exit(s.startsWith('framed:')?0:1)})")}]`,
      });
      const production = await runProductionCliConformance({
        modulePath,
        role: 'planner',
        recordPath,
        projectDir: directory,
        resolveExecutable: currentExecutableIdentity,
      });
      expect(production.exitCode).toBe(CLI_CONFORMANCE_EXIT_CODES.PASS);
    } finally {
      cleanupTempDir(directory);
    }
  });
});
