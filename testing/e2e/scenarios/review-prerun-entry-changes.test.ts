import { readReviewChanges } from '../../../src/core/evidence/review-changes.js';
import { createEvidenceLedger } from '../../../src/core/evidence/ledger-state.js';
import { writeEvidenceLedger } from '../../../src/core/evidence/ledger-storage.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { makeImplState } from '#testing/helpers/factories/workflow-state.js';
import { saveState } from '#testing/helpers/state-ops.js';
import { createSnapshot } from '../../../src/engine/snapshots/create.js';
import {
  captureChangedFilesBaseline,
  serializeChangedFilesBaseline,
} from '../../../src/engine/orchestrator/changed-files-baseline.js';
import {
  chmodSync,
  mkdirSync,
  renameSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import {
  reviewPacketJsonPath,
  sessionDir,
  sessionsRoot,
  snapshotManifestPath,
} from '../../../src/core/paths.js';
import { createRunIsolation } from '../../../src/engine/orchestrator/isolation/create.js';
import {
  readSeedGitignore,
  reserveWorkspaceSeed,
} from '../../../src/engine/orchestrator/isolation/seed.js';
import { ReviewPacketSchema } from '../../../src/core/schemas/review/packet.js';
import { deriveRunStatus } from '../../../src/core/sessions/run/status.js';
import { readRunEvents } from '../../../src/engine/events/replay.js';
import { cacheIdentity, persistSnapshot } from '../../../src/engine/providers/models-dev/store.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome as createTrustHome } from '#testing/helpers/trust-home.js';
import { passingVerdict } from '#testing/helpers/typed-planner.js';
import {
  cli,
  createStopContinueFixture,
  readState,
  type StopContinueFixture,
} from '../helpers/stop-continue-fixture.js';

const MODEL = 'fixture-prerun-entries';
const CHECK_FILE = 'src/check.test.mjs';

function sendCompletion(response: ServerResponse, text: string): void {
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  const frame = { id: 'fixture-review', object: 'chat.completion.chunk', created: 1, model: MODEL };
  response.write(
    `data: ${JSON.stringify({ ...frame, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] })}\n\n`,
  );
  response.write(
    `data: ${JSON.stringify({ ...frame, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } })}\n\n`,
  );
  response.end('data: [DONE]\n\n');
}

async function startReviewApiServer(
  verdict: unknown,
  nextVerdict = verdict,
  answerReview?: (taskIds: string[]) => unknown,
): Promise<{
  apiBase: string;
  receivedPrompts: string[];
  getFailure: () => unknown;
  close: () => Promise<void>;
}> {
  const receivedPrompts: string[] = [];
  let serverFailure: unknown;
  const server = createServer((request, response) => {
    const serve = async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const text = Buffer.concat(chunks).toString('utf8');
      if (request.method === 'GET' && request.url === '/api/v1/models') {
        response.setHeader('Content-Type', 'application/json');
        response.end(
          JSON.stringify({
            models: [
              {
                key: MODEL,
                type: 'llm',
                max_context_length: 200_000,
                loaded_instances: [{ id: MODEL, context_length: 200_000 }],
              },
            ],
          }),
        );
        return;
      }
      if (request.method === 'GET' && request.url === '/v1/models') {
        response.setHeader('Content-Type', 'application/json');
        response.end(
          JSON.stringify({
            object: 'list',
            data: [{ id: MODEL, object: 'model', owned_by: 'fixture' }],
          }),
        );
        return;
      }
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        throw new Error(`Unexpected API request: ${request.method} ${request.url}`);
      }
      receivedPrompts.push(text);
      const taskIds = text.match(/Task ids: (T\d+(?:, T\d+)*)/)?.[1]?.split(', ') ?? [];
      sendCompletion(
        response,
        JSON.stringify(
          answerReview ? answerReview(taskIds) : taskIds.includes('T002') ? nextVerdict : verdict,
        ),
      );
    };
    void serve().catch((cause: unknown) => {
      serverFailure = cause;
      response.statusCode = 500;
      response.end(String(cause));
    });
  });
  await new Promise<void>((resolveListening, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListening);
  });
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('API server has no TCP address');
  }
  return {
    apiBase: `http://127.0.0.1:${address.port}/v1`,
    receivedPrompts,
    getFailure: () => serverFailure,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolveClosed) => server.close(() => resolveClosed()));
    },
  };
}

async function seedCatalog(homeDir: string): Promise<void> {
  const identity = cacheIdentity({ cacheDir: join(homeDir, '.splitbrief', 'cache') });
  await persistSnapshot(identity, {
    sourceUrl: identity.sourceUrl,
    parserVersion: identity.parserVersion,
    catalogState: 'populated',
    fetchedAt: Date.now(),
    validatedAt: Date.now(),
    catalog: {
      lmstudio: {
        id: 'lmstudio',
        models: {
          [MODEL]: {
            id: MODEL,
            limit: { context: 200_000 },
            modalities: { input: ['text'], output: ['text'] },
          },
        },
      },
    },
  });
}

function writeOfflineImport(tmpDir: string): string {
  const offline = join(tmpDir, 'offline.mjs');
  writeFileSync(
    offline,
    `const nativeFetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname === '127.0.0.1') return nativeFetch(input, options);
  throw new Error('Network disabled in pre-run entry E2E');
};
`,
  );
  return offline;
}

describe('e2e: review sees pre-run symlink and executable-bit changes', () => {
  let fixture: StopContinueFixture | undefined;
  let restorePath: (() => void) | undefined;
  let home: ReturnType<typeof createTrustHome> | undefined;

  afterEach(() => {
    vi.unstubAllEnvs();
    restorePath?.();
    home?.restore();
    if (fixture !== undefined) cleanupTempDir(fixture.tmpDir);
    fixture = undefined;
    restorePath = undefined;
    home = undefined;
  });

  it.each([
    'moved directory',
    ...(process.getuid?.() === 0 ? [] : ['unreadable file']),
    'historical link',
  ])('continues checkout review with a pre-run %s', async (entry) => {
    home = createTrustHome('e2e-continue-entry-review');
    fixture = createStopContinueFixture(undefined, { isolation: 'none' });
    const { projectDir, tmpDir } = fixture;
    restorePath = activateSafeCliShimPath(tmpDir);
    vi.stubEnv('NODE_OPTIONS', `--import=${writeOfflineImport(tmpDir)}`);
    await seedCatalog(home.home);
    const ref = { projectDir, sessionId: 'continued-entry-review' };
    const api = await startReviewApiServer(
      passingVerdict({ kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] }),
    );
    try {
      const config = loadConfig(projectDir).config;
      writeConfig(projectDir, {
        ...config,
        reviewer: {
          kind: 'api',
          provider: 'lm-studio',
          service: 'lm-studio',
          offering: 'local',
          apiBase: api.apiBase,
          model: MODEL,
          contextLength: 200_000,
        },
      });
      if (entry === 'moved directory') {
        mkdirSync(join(projectDir, 'old'));
        writeFileSync(join(projectDir, 'old/child'), 'user edit\n');
      } else if (entry === 'unreadable file') {
        writeFileSync(join(projectDir, 'private.txt'), 'private', { mode: 0 });
      } else {
        symlinkSync('pending-output', join(projectDir, 'local.link'));
      }
      const baseline = serializeChangedFilesBaseline(await captureChangedFilesBaseline(projectDir));
      const first = await createSnapshot({ ...ref, phase: 'manual' });
      const base = await createSnapshot({ ...ref, phase: 'manual', name: 'workspace-base' });
      if (entry === 'historical link') {
        for (const { manifest } of [first, base]) {
          delete manifest.symlinks;
          for (const file of manifest.fileEntries) delete file.mode;
          writeFileSync(snapshotManifestPath(ref, manifest.id), JSON.stringify(manifest));
        }
      }
      if (entry === 'moved directory') {
        renameSync(join(projectDir, 'old'), join(projectDir, 'moved'));
        symlinkSync('moved', join(projectDir, 'old'));
      }
      writeFileSync(join(projectDir, 'run.txt'), 'completed work\n');
      const task = makeTask({
        id: 'T001',
        status: 'done',
        suggestedFiles: ['run.txt'],
        criteria: ['C1'],
      });
      writeEvidenceLedger(
        ref,
        createEvidenceLedger({ sessionId: ref.sessionId, feature: 'feat', tasks: [task] }),
      );
      saveState(
        ref,
        makeImplState([task], {
          currentTaskIndex: 1,
          changedFilesBaseline: baseline,
          workspace: {
            kind: 'checkout',
            path: projectDir,
            base: { snapshotId: base.manifest.id, head: baseline.head },
          },
          plan: {
            summary: 'Complete the work',
            decisions: [],
            checks: [],
            criteria: [{ id: 'C1', text: 'Work complete', checkIds: [] }],
            validation: null,
          },
        }),
      );
      const run = await cli(fixture, ['continue', ref.sessionId]);
      expect(run.exitCode, run.stdout + run.stderr).toBe(0);
      const { events } = await readRunEvents(ref);
      expect(events).toContainEqual(
        expect.objectContaining({ type: 'review_completed', scope: 'final', verdict: 'pass' }),
      );
      if (entry === 'unreadable file') {
        expect(events).toContainEqual(
          expect.objectContaining({
            type: 'warning',
            message: expect.stringContaining(
              'Ignoring changed files that could not be read: private.txt',
            ),
          }),
        );
      }
      const packet = ReviewPacketSchema.parse(
        JSON.parse(readFileSync(reviewPacketJsonPath(ref), 'utf8')),
      );
      expect(packet.changes.provenance?.workspaceFiles).toEqual(
        entry === 'moved directory' ? ['moved/child', 'old', 'old/child', 'run.txt'] : ['run.txt'],
      );
      const prompt = api.receivedPrompts[0];
      expect(prompt).toContain('+completed work');
      if (entry === 'moved directory') expect(prompt).toContain('-user edit');
      if (entry === 'historical link') {
        expect(packet.changes.provenance?.preRunFiles).toContain('local.link');
        expect(prompt).not.toContain('+pending-output');
      }
    } finally {
      await api.close();
    }
  });

  it.each(['historical', 'task-recoded'] as const)(
    'continues worktree review with identical final Latin-1 exception bytes (%s)',
    async (mode) => {
      home = createTrustHome(`e2e-continue-worktree-ignore-${mode}`);
      fixture = createStopContinueFixture(
        () => `import { appendFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
appendFileSync('.gitignore', 'coverage/\\n');
`,
        { isolation: 'worktree' },
      );
      const { projectDir, tmpDir, stateHome } = fixture;
      restorePath = activateSafeCliShimPath(tmpDir);
      vi.stubEnv('XDG_STATE_HOME', stateHome);
      vi.stubEnv('NODE_OPTIONS', `--import=${writeOfflineImport(tmpDir)}`);
      await seedCatalog(home.home);

      let reviewCalls = 0;
      const api = await startReviewApiServer(
        passingVerdict({ kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] }),
        passingVerdict({ kind: 'final', taskIds: ['T001', 'T002'], criterionIds: ['C1'] }),
        (ids) =>
          reviewCalls++ === 0
            ? {
                ...passingVerdict({ kind: 'final', taskIds: ids, criterionIds: ['C1'] }),
                findings: [
                  {
                    id: 'F1',
                    kind: 'defect',
                    severity: 'blocking',
                    taskId: 'T001',
                    file: '.gitignore',
                    line: 1,
                    text: 'The coverage rule is missing.',
                    acceptance: 'Ignore the coverage directory.',
                    checkIds: null,
                    criterionId: null,
                  },
                ],
                fixTasks: [
                  {
                    ...makeTaskSpec({
                      id: 'T002',
                      title: 'Ignore coverage',
                      suggestedFiles: ['.gitignore'],
                      checks: [],
                      criteria: [],
                    }),
                    findingIds: ['F1'],
                  },
                ],
              }
            : passingVerdict({ kind: 'final', taskIds: ids, criterionIds: ['C1'] }),
      );
      try {
        const config = loadConfig(projectDir).config;
        const updatedConfig = {
          ...config,
          reviewer: {
            kind: 'api' as const,
            provider: 'lm-studio' as const,
            service: 'lm-studio' as const,
            offering: 'local' as const,
            apiBase: api.apiBase,
            model: MODEL,
            contextLength: 200_000,
          },
        };
        writeConfig(projectDir, updatedConfig);

        const preRun = Buffer.from('# généré\n!.splitbrief/example.yaml\n', 'latin1');
        writeFileSync(join(projectDir, '.gitignore'), preRun);
        chmodSync(join(projectDir, '.gitignore'), 0o644);

        const ref = { projectDir, sessionId: `continued-worktree-ignore-${mode}` };
        await reserveWorkspaceSeed(ref, 'worktree');
        const isolation = createRunIsolation({
          projectDir,
          sessionId: ref.sessionId,
          strategy: 'worktree',
          onFallback: (reason) => {
            throw new Error(`Unexpected isolation fallback: ${reason}`);
          },
        });
        const opened = await isolation.open({ config: updatedConfig });
        const wtIgnore = join(opened.projectDir, '.gitignore');
        const releaseLines = preRun.toString('utf8').split('\n');
        releaseLines.splice(1, 0, '.splitbrief/*');
        const releaseBytes = Buffer.from(releaseLines.join('\n'), 'utf8');

        if (mode === 'historical') {
          writeFileSync(
            join(sessionDir(projectDir, ref.sessionId), 'workspace-seed.json'),
            JSON.stringify({
              strategy: 'worktree',
              head: null,
              writerRevision: 0,
              gitignore: { base64: preRun.toString('base64'), mode: 0o644 },
            }),
          );
          writeFileSync(wtIgnore, releaseBytes);
          chmodSync(wtIgnore, 0o644);
        }

        const snapshotOpts = {
          ...ref,
          sourceDir: opened.projectDir,
          phase: 'manual' as const,
          gitignore: await readSeedGitignore(ref),
        };
        await createSnapshot({ ...snapshotOpts, name: 'run-baseline' });
        const base = await createSnapshot({ ...snapshotOpts, name: 'workspace-base' });
        const baseline = serializeChangedFilesBaseline(
          await captureChangedFilesBaseline(opened.projectDir, undefined, undefined, ref),
        );

        writeFileSync(join(opened.projectDir, 'coverage-guide.md'), 'Run the coverage check.\n');
        if (mode === 'task-recoded') {
          writeFileSync(wtIgnore, readFileSync(wtIgnore, 'utf8'));
        }
        expect(readFileSync(wtIgnore)).toEqual(releaseBytes);

        const task = makeTask({
          id: 'T001',
          status: 'done',
          suggestedFiles:
            mode === 'task-recoded' ? ['coverage-guide.md', '.gitignore'] : ['coverage-guide.md'],
          criteria: ['C1'],
        });
        writeEvidenceLedger(
          ref,
          createEvidenceLedger({ sessionId: ref.sessionId, feature: 'feat', tasks: [task] }),
        );
        saveState(
          ref,
          makeImplState([task], {
            currentTaskIndex: 1,
            changedFilesBaseline: baseline,
            workspace: {
              kind: 'worktree',
              path: opened.projectDir,
              base: { snapshotId: base.manifest.id, head: baseline.head },
            },
            plan: {
              summary: 'Document the coverage check',
              decisions: [],
              checks: [],
              criteria: [{ id: 'C1', text: 'Coverage check documented', checkIds: [] }],
              validation: null,
            },
          }),
        );

        const run = await cli(fixture, ['continue', ref.sessionId]);
        expect(api.getFailure()).toBeUndefined();
        expect(run.exitCode, run.stdout + run.stderr).toBe(0);
        const { events } = await readRunEvents(ref);
        expect(events).toContainEqual(
          expect.objectContaining({ type: 'review_completed', scope: 'final', verdict: 'pass' }),
        );
        const packet = ReviewPacketSchema.parse(
          JSON.parse(readFileSync(reviewPacketJsonPath(ref), 'utf8')),
        );
        const finalState = readState(fixture, ref.sessionId);

        if (mode === 'historical') {
          expect(api.receivedPrompts[0]).not.toContain('a/.gitignore');
          expect(api.receivedPrompts[1]).toContain(
            'Fix task T002 targets .gitignore: it was already changed when this run started, and this run did not change it.',
          );
          expect(finalState.tasks.map((t) => t.id)).toEqual(['T001']);
          expect(events).not.toContainEqual(
            expect.objectContaining({ type: 'review_fix_started' }),
          );
          expect(packet.changes.provenance?.workspaceFiles).toEqual(['coverage-guide.md']);
          expect(packet.changes.provenance?.preRunFiles).toContain('.gitignore');
        } else {
          expect(api.receivedPrompts[0]).toContain('a/.gitignore');
          expect(api.receivedPrompts[0]).not.toContain('+.splitbrief/*');
          expect(events).toContainEqual(expect.objectContaining({ type: 'review_fix_started' }));
          expect(finalState.tasks.map((t) => t.id)).toEqual(['T001', 'T002']);
          expect(packet.changes.provenance?.workspaceFiles).toEqual([
            '.gitignore',
            'coverage-guide.md',
          ]);
        }
      } finally {
        await api.close();
      }
    },
  );

  it('reviews equal-byte symlink consolidation, reversal, retargeting, deletion, and mode changes without failing on untouched pre-run symlinks', async () => {
    home = createTrustHome('e2e-prerun-symlinks-home');
    const plan = makePlanProposal({
      summary: 'Update pre-run files, symlinks, and script mode.',
      decisions: [],
      criteria: [{ id: 'C1', text: 'All entry transitions land cleanly.', checkIds: ['T001-K1'] }],
      tasks: [
        makeTaskSpec({
          id: 'T001',
          title: 'Consolidate symlinks and mark script executable',
          intent:
            'Replace primary.txt with a relative link, replace link.txt with a file, retarget retarget.txt, delete gone.link, and mark script.sh executable.',
          criteria: ['C1'],
          suggestedFiles: ['primary.txt', 'script.sh', CHECK_FILE],
          checks: [{ id: 'T001-K1', kind: 'test', value: CHECK_FILE }],
        }),
      ],
    });
    const verdict = passingVerdict({ kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] });
    const api = await startReviewApiServer(verdict);

    try {
      fixture = createStopContinueFixture(() => '');
      const target = fixture;
      restorePath = activateSafeCliShimPath(target.tmpDir);

      const plannerPath = join(target.tmpDir, 'planner.mjs');
      const implementerPath = join(target.tmpDir, 'implementer.mjs');
      writeFileSync(
        plannerPath,
        `for await (const chunk of process.stdin) void chunk;
process.stdout.write(${JSON.stringify(JSON.stringify({ result: plan }))});
`,
      );
      writeFileSync(
        implementerPath,
        `import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
rmSync('primary.txt');
symlinkSync('target-a.txt', 'primary.txt');
rmSync('link.txt');
writeFileSync('link.txt', 'same\\n');
rmSync('retarget.txt');
symlinkSync('target-b.txt', 'retarget.txt');
rmSync('gone.link');
chmodSync('script.sh', 0o755);
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(CHECK_FILE)}, 'export const ok = true;\\n');
console.log('Implemented T001');
`,
      );

      await seedCatalog(home.home);

      const baseFiles: Record<string, string> = {};
      for (const path of ['.gitignore', 'tools/planner.mjs', 'tools/implementer.mjs']) {
        baseFiles[path] = readFileSync(join(target.projectDir, path), 'utf8');
      }
      createTestGitRepo(target.projectDir, {
        ...baseFiles,
        'target-a.txt': 'same\n',
        'target-b.txt': 'same\n',
        'primary.txt': 'committed\n',
        'script.sh': '#!/bin/sh\necho committed\n',
      });
      // Leave dirty pre-run edits and symlinks in the checkout before the run starts.
      writeFileSync(join(target.projectDir, 'primary.txt'), 'same\n');
      chmodSync(join(target.projectDir, 'primary.txt'), 0o644);
      symlinkSync('target-a.txt', join(target.projectDir, 'link.txt'));
      symlinkSync('target-a.txt', join(target.projectDir, 'retarget.txt'));
      symlinkSync('target-a.txt', join(target.projectDir, 'gone.link'));
      symlinkSync('target-a.txt', join(target.projectDir, 'kept.link'));
      writeFileSync(join(target.projectDir, 'script.sh'), '#!/bin/sh\necho prerun\n');
      chmodSync(join(target.projectDir, 'script.sh'), 0o644);

      const config = loadConfig(target.projectDir).config;
      if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
        throw new Error('Expected local shell and agent fixture runners');
      }
      writeConfig(target.projectDir, {
        ...config,
        planner: { ...config.planner, args: [plannerPath] },
        implementer: { ...config.implementer, args: [implementerPath] },
        reviewer: {
          kind: 'api',
          provider: 'lm-studio',
          service: 'lm-studio',
          offering: 'local',
          apiBase: api.apiBase,
          model: MODEL,
          contextLength: 200_000,
        },
        workflow: { ...config.workflow, approve: 'none' },
      });

      vi.stubEnv('NODE_OPTIONS', `--import=${writeOfflineImport(target.tmpDir)}`);

      const run = await cli(target, ['start', 'pre-run entry transitions'], { timeoutMs: 100_000 });
      expect(api.getFailure()).toBeUndefined();
      expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(0);
      expect(api.receivedPrompts).toHaveLength(1);

      const prompt = api.receivedPrompts[0] ?? '';
      expect(prompt).toContain('primary.txt');
      expect(prompt).toContain('new file mode 120000');
      expect(prompt).toContain('deleted file mode 120000');
      expect(prompt).toContain('target-b.txt');
      expect(prompt).toContain('old mode 100644\\nnew mode 100755');

      const sessions = readdirSync(sessionsRoot(target.projectDir));
      expect(sessions).toHaveLength(1);
      const sessionId = sessions[0];
      if (sessionId === undefined) throw new Error('Missing session');

      const packet = ReviewPacketSchema.parse(
        JSON.parse(
          readFileSync(reviewPacketJsonPath({ projectDir: target.projectDir, sessionId }), 'utf8'),
        ),
      );
      expect(packet.changes.provenance?.workspaceFiles).toEqual([
        'gone.link',
        'link.txt',
        'primary.txt',
        'retarget.txt',
        'script.sh',
        CHECK_FILE,
      ]);
      expect(packet.changes.provenance?.workspaceFiles).not.toContain('kept.link');

      const replay = await readRunEvents({ projectDir: target.projectDir, sessionId });
      const reviewEvent = replay.events.find(
        (event) => event.type === 'review_completed' && event.scope === 'final',
      );
      expect(reviewEvent).toMatchObject({ verdict: 'pass' });
      const state = readState(target, sessionId);
      expect(state.review?.patchStats).toMatchObject({ files: 6 });

      expect(
        deriveRunStatus({
          reviewNone: false,
          state,
          liveness: 'not-alive',
        }),
      ).toEqual({ kind: 'ready-to-apply', override: false });
    } finally {
      await api.close();
    }
  });

  async function runIgnoreReview(
    saved: string,
    implementation: string,
    scenario: 'review' | 'repair' | 'fix-round' | 'task-rule' | 'reject-repair' = 'review',
  ) {
    const guideOnly = scenario === 'reject-repair';
    home = createTrustHome('e2e-prerun-gitignore-mode-home');
    const plan = makePlanProposal({
      summary: 'Update the project ignore rules.',
      decisions: [],
      criteria: [
        {
          id: 'C1',
          text: 'The requested rules and permissions are in place.',
          checkIds: ['T001-K1'],
        },
      ],
      tasks: [
        makeTaskSpec({
          id: 'T001',
          title: guideOnly ? 'Write the coverage guide' : 'Update .gitignore',
          intent: guideOnly
            ? 'Document the coverage check.'
            : 'Apply the requested ignore file change.',
          criteria: ['C1'],
          suggestedFiles: [guideOnly ? 'coverage-guide.md' : '.gitignore', CHECK_FILE],
          checks: [{ id: 'T001-K1', kind: 'test', value: CHECK_FILE }],
        }),
      ],
    });
    const verdict = passingVerdict({ kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] });
    function repairVerdict(taskIds: string[]) {
      const round = taskIds.length;
      const findingId = `F${round}`;
      return {
        ...passingVerdict({ kind: 'final', taskIds, criterionIds: ['C1'] }),
        findings: [
          {
            id: findingId,
            kind: 'defect',
            severity: 'blocking',
            taskId: null,
            file: '.gitignore',
            line: null,
            text: `The rule needs correction in round ${round}.`,
            acceptance: 'Use the requested ignore rule.',
            checkIds: null,
            criterionId: null,
          },
        ],
        fixTasks: [
          {
            ...makeTaskSpec({
              id: 'T002',
              title: 'Update the ignore rule',
              suggestedFiles: ['.gitignore'],
              checks: [{ id: 'T002-K1', kind: 'test', value: CHECK_FILE }],
              criteria: [],
            }),
            findingIds: [findingId],
          },
        ],
      };
    }
    let reviewCalls = 0;
    const api = await startReviewApiServer(
      scenario === 'repair' ? repairVerdict(['T001']) : verdict,
      passingVerdict({ kind: 'final', taskIds: ['T001', 'T002'], criterionIds: ['C1'] }),
      scenario === 'fix-round'
        ? repairVerdict
        : guideOnly
          ? (ids) =>
              reviewCalls++ === 0
                ? repairVerdict(ids)
                : passingVerdict({ kind: 'final', taskIds: ids, criterionIds: ['C1'] })
          : undefined,
    );

    try {
      fixture = createStopContinueFixture(() => '');
      const target = fixture;
      restorePath = activateSafeCliShimPath(target.tmpDir);

      const plannerPath = join(target.tmpDir, 'planner.mjs');
      const implementerPath = join(target.tmpDir, 'implementer.mjs');
      writeFileSync(
        plannerPath,
        `for await (const chunk of process.stdin) void chunk;
process.stdout.write(${JSON.stringify(JSON.stringify({ result: plan }))});
`,
      );
      writeFileSync(
        implementerPath,
        `import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
${implementation}
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(CHECK_FILE)}, 'export const ok = true;\\n');
console.log('Implemented T001');
`,
      );

      await seedCatalog(home.home);

      const baseFiles: Record<string, string> = {};
      for (const path of ['tools/planner.mjs', 'tools/implementer.mjs']) {
        baseFiles[path] = readFileSync(join(target.projectDir, path), 'utf8');
      }
      const cleanStart = scenario === 'fix-round' || scenario === 'task-rule';
      if (cleanStart || guideOnly) baseFiles[CHECK_FILE] = 'export const ok = true;\n';
      createTestGitRepo(target.projectDir, {
        ...baseFiles,
        '.gitignore': cleanStart ? saved : 'node_modules/\n',
      });
      if (scenario === 'repair' || scenario === 'task-rule') {
        mkdirSync(join(target.projectDir, '.git/info'), { recursive: true });
        writeFileSync(join(target.projectDir, '.git/info/exclude'), '.splitbrief/\n');
      }
      writeFileSync(join(target.projectDir, '.gitignore'), Buffer.from(saved, 'latin1'));
      chmodSync(join(target.projectDir, '.gitignore'), 0o644);

      const config = loadConfig(target.projectDir).config;
      if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
        throw new Error('Expected local shell and agent fixture runners');
      }
      writeConfig(target.projectDir, {
        ...config,
        planner: { ...config.planner, args: [plannerPath] },
        implementer: { ...config.implementer, args: [implementerPath] },
        reviewer: {
          kind: 'api',
          provider: 'lm-studio',
          service: 'lm-studio',
          offering: 'local',
          apiBase: api.apiBase,
          model: MODEL,
          contextLength: 200_000,
        },
        workflow: { ...config.workflow, approve: 'none' },
      });

      vi.stubEnv('NODE_OPTIONS', `--import=${writeOfflineImport(target.tmpDir)}`);

      const run = await cli(target, ['start', 'update project ignore rules'], {
        timeoutMs: 100_000,
      });
      expect(api.getFailure()).toBeUndefined();
      expect(run.exitCode, `${run.stdout}\n${run.stderr}`).toBe(scenario === 'fix-round' ? 1 : 0);
      const sessions = readdirSync(sessionsRoot(target.projectDir));
      expect(sessions).toHaveLength(1);
      const sessionId = sessions[0];
      if (sessionId === undefined) throw new Error('Missing session');

      const packet = ReviewPacketSchema.parse(
        JSON.parse(
          readFileSync(reviewPacketJsonPath({ projectDir: target.projectDir, sessionId }), 'utf8'),
        ),
      );
      const ref = { projectDir: target.projectDir, sessionId };
      const { events } = await readRunEvents(ref);
      return {
        events,
        taskIds: readState(target, sessionId).tasks.map((task) => task.id),
        stderr: run.stderr,
        prompts: api.receivedPrompts,
        files: packet.changes.provenance?.workspaceFiles,
        stats: readState(target, sessionId).review?.patchStats,
        changes: readReviewChanges(ref)?.changes,
      };
    } finally {
      await api.close();
    }
  }

  it.each([
    { name: 'ordinary rule and chmod', saved: 'node_modules/\ndist/\n', chmod: true },
    { name: 'exception', saved: 'dist/\n!.splitbrief/config.yaml\n', chmod: false },
    { name: 'exception and chmod', saved: 'dist/\n!.splitbrief/config.yaml\n', chmod: true },
    { name: 'unterminated rule', saved: 'dist/', chmod: false },
    { name: 'unterminated rule and chmod', saved: 'dist/', chmod: true },
    { name: 'Latin-1 rule', saved: '# fichiers générés\ncache-build/\n', chmod: false },
  ])('credits zero setup lines for a pre-run ignore file with $name', async ({ saved, chmod }) => {
    const run = await runIgnoreReview(saved, chmod ? "chmodSync('.gitignore', 0o755);" : '');
    expect(run.prompts).toHaveLength(1);
    const prompt = run.prompts[0];
    if (chmod) expect(prompt).toContain('old mode 100644\\nnew mode 100755');
    else expect(prompt).not.toContain('a/.gitignore');
    expect(prompt).toContain('+export const ok');
    expect(prompt).not.toContain('+.splitbrief/');
    expect(run.files).toEqual(chmod ? ['.gitignore', CHECK_FILE] : [CHECK_FILE]);
    expect(run.stats).toEqual({ files: chmod ? 2 : 1, linesAdded: 1, linesRemoved: 0 });
    expect(run.events).toContainEqual(
      expect.objectContaining({ type: 'review_completed', scope: 'final', verdict: 'pass' }),
    );
  });

  it.each(['.trees/', '.splitbrief/'])(
    'rejects a repair on the untouched user rule %s',
    async (rule) => {
      const run = await runIgnoreReview(
        `node_modules/\n${rule}\n`,
        "writeFileSync('coverage-guide.md', 'Run the coverage check.\\n');",
        'reject-repair',
      );
      expect(run.files).toEqual(['coverage-guide.md']);
      expect(run.prompts[1]).toContain(
        'Fix task T002 targets .gitignore: it was already changed when this run started, and this run did not change it.',
      );
      expect(run.taskIds).toEqual(['T001']);
      expect(run.events).not.toContainEqual(
        expect.objectContaining({ type: 'review_fix_started' }),
      );
    },
  );

  it('accepts a reviewer repair for the captured task wildcard', async () => {
    const saved = 'dist/\n!.splitbrief/example.yaml\n';
    const first = 'dist/\n.splitbrief/*\n!.splitbrief/example.yaml\n';
    const run = await runIgnoreReview(
      saved,
      `
if (existsSync(${JSON.stringify(CHECK_FILE)})) {
  appendFileSync('.gitignore', '!.splitbrief/second.yaml\\n');
} else {
  writeFileSync('.gitignore', ${JSON.stringify(first)});
}
`,
      'repair',
    );
    expect(run.changes).toContainEqual(
      expect.objectContaining({
        kind: 'captured',
        taskId: 'T001',
        path: '.gitignore',
        before: expect.objectContaining({ base64: Buffer.from(saved).toString('base64') }),
        after: expect.objectContaining({ base64: Buffer.from(first).toString('base64') }),
      }),
    );
    expect(run.events).toContainEqual(expect.objectContaining({ type: 'review_fix_started' }));
    expect(run.changes).toContainEqual(
      expect.objectContaining({
        kind: 'captured',
        taskId: 'T002',
        path: '.gitignore',
        after: expect.objectContaining({
          base64: Buffer.from(first + '!.splitbrief/second.yaml\n').toString('base64'),
        }),
      }),
    );
    expect(run.files).toEqual(['.gitignore', CHECK_FILE]);
    expect(run.events).toContainEqual(
      expect.objectContaining({ type: 'review_completed', scope: 'final', verdict: 'pass' }),
    );
  });

  it('reviews two additions and one deletion around the setup rule', async () => {
    const run = await runIgnoreReview(
      'one/\ntwo/\n',
      `
writeFileSync('.gitignore', readFileSync('.gitignore', 'utf8').replace('two/', 'build/') + 'coverage/\\n');
`,
    );
    const prompt = run.prompts[0];
    for (const line of ['-two/', '+build/', '+coverage/']) expect(prompt).toContain(line);
    expect(run.files).toEqual(['.gitignore', CHECK_FILE]);
    // The test file contributes the third addition.
    expect(run.stats).toEqual({ files: 2, linesAdded: 3, linesRemoved: 1 });
  });
  it('shows only the clean-start task edits in the fix-round question', async () => {
    const run = await runIgnoreReview(
      'node_modules/\ndist/\n',
      `const before = readFileSync('.gitignore', 'utf8');
const steps = ['draft/', 'first/', 'second/', 'coverage/'];
const previous = steps.findIndex((rule) => before.endsWith(rule + '\\n'));
const body = previous === -1
  ? before.replace('dist/', 'build/')
  : before.slice(0, -steps[previous].length - 1);
writeFileSync('.gitignore', body + steps[previous + 1] + '\\n');`,
      'fix-round',
    );
    expect(run.stderr).toContain('Patch: 1 file, +2 −1');
    expect(run.files).toEqual(['.gitignore']);
  });

  it('reviews a task-written ignore rule after setup skips the clean file', async () => {
    const run = await runIgnoreReview(
      'node_modules/\ndist/\n',
      "appendFileSync('.gitignore', '.splitbrief/\\n');",
      'task-rule',
    );
    expect(run.stats).toEqual({ files: 1, linesAdded: 1, linesRemoved: 0 });
    expect(run.files).toEqual(['.gitignore']);
    expect(run.prompts[0]).toContain('+.splitbrief/');
    expect(run.prompts[0]).toContain("SPLITBRIEF's own setup changes: none.");
    expect(run.prompts[0]).not.toContain('raise no finding and give no fix task for it');
  });
});
