import {
  execFileSync,
  spawn,
  type ExecFileException,
  type ExecFileOptionsWithStringEncoding,
} from 'node:child_process';
import {
  readdirSync,
  constants,
  existsSync,
  rmSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  watchFile,
  unwatchFile,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { createElement, Fragment } from 'react';
import { render } from 'ink';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RetryOptions } from '../../engine/implementers/types.js';
import { makeImplementerRetryInvoker } from '../../engine/orchestrator/escalation/make-implementer-retry-invoker.js';
import { createEventBus } from '../../engine/events/bus.js';
import { buildLanguageContext } from '../../engine/spec/prompts/language-context.js';
import { readImagesAsBase64 } from '../../engine/streaming/attachments.js';
import { reviewRenders } from '../../engine/orchestrator/review/renders.js';
import { createEvidenceLedger } from '../evidence/ledger-state.js';
import { writeEvidenceLedger } from '../evidence/ledger-storage.js';
import { makeImplementer } from '#testing/helpers/orchestrator-factories.js';
import { sessionSelectDeps } from '../../app/prepare-resume.js';
import { showRunAtRest } from '../../stores/navigation/session-select.js';
import { routerStore } from '../../stores/navigation/router.js';
import { eventsStore } from '../../stores/workflow/events/state.js';
import { readRunRecord } from '../sessions/run/record-io.js';
import { loadState } from '../state/persistence.js';
import { spawnCli } from '../../../testing/e2e/helpers/live-cli-harness.js';
import { makeTask } from '#testing/helpers/factories/task.js';
import { defaultContext, makeConfig } from '#testing/helpers/factories/config.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { createTestGitRepo } from '#testing/helpers/git.js';
import { makeMessage } from '#testing/helpers/queue.js';
import { createTempDir } from '#testing/helpers/temp-dir.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { Command } from 'commander';
import { registerDoctorCommand } from '../../cli/commands/doctor/register.js';
import { renderApp } from '../../cli/render/app.js';
import { loadProjectState } from '../../cli/bootstrap/init.js';
import { createTuiCleanup } from '../../cli/render/process-lifecycle.js';
import { registerClipboardProject } from './clipboard-retention.js';
import { withShutdownHandlers } from '../../engine/orchestrator/session-lifecycle/shutdown.js';
import { inputHistoryStore } from '../../stores/ui/input-history.js';
import { installHistoryPersistence } from '../../stores/ui/input-history-persistence.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { appendEngineEvent } from '#testing/helpers/session-log.js';
import { sha256Hex } from '../../utils/sha256.js';
import { createDraftDocument } from '../composer/document.js';
import { prepareDraftSubmission } from '../composer/submission.js';
import { SESSION_LOG_FILE, sessionDir, SPLITBRIEF_DIR } from '../paths.js';
import type { Attachment } from '../schemas/attachment.js';
import type { DraftDocument } from '../schemas/draft-document.js';
import type { QueuedMessage } from '../schemas/workflow/queue.js';
import { readSessionDraft, writeSessionDraft } from '../sessions/draft.js';
import { appendMessage } from '../sessions/log/writer.js';
import { statePath } from '../state/file.js';
import { resolveAttachment } from './resolve.js';
import { readClipboardImage, storeCallImage } from './clipboard-image.js';

vi.mock('ink', async (original) => ({
  ...(await original<typeof import('ink')>()),
  render: vi.fn(),
}));

const clipboard = vi.hoisted<{ bytes: Buffer }>(() => ({ bytes: Buffer.alloc(0) }));

vi.mock('node:child_process', async (original) => {
  const native = await original<typeof import('node:child_process')>();
  return {
    ...native,
    execFile: (
      file: string,
      args: string[],
      options: ExecFileOptionsWithStringEncoding,
      callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
    ) => {
      if (file !== '/usr/bin/osascript') return native.execFile(file, args, options, callback);
      const output = clipboard.bytes.toString('base64');
      const stdin = new PassThrough();
      stdin.resume();
      stdin.on('finish', () => callback(null, output, ''));
      return { stdin };
    },
  };
});

const blockedFs = vi.hoisted(() => ({
  operation: '',
  path: '',
  hits: 0,
  fail(operation: string, path: unknown) {
    if (operation !== this.operation || path !== this.path) return;
    this.hits++;
    throw Object.assign(new Error(`Denied ${operation} on ${path}`), { code: 'EACCES' });
  },
}));

vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    readFileSync: (...args: Parameters<typeof fs.readFileSync>) => {
      blockedFs.fail('read', args[0]);
      return fs.readFileSync(...args);
    },
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      blockedFs.fail('open', args[0]);
      return fs.openSync(...args);
    },
    linkSync: (...args: Parameters<typeof fs.linkSync>) => {
      blockedFs.fail('link', args[1]);
      return fs.linkSync(...args);
    },
    renameSync: (...args: Parameters<typeof fs.renameSync>) => {
      blockedFs.fail('rename', args[1]);
      return fs.renameSync(...args);
    },
    unlinkSync: (...args: Parameters<typeof fs.unlinkSync>) => {
      blockedFs.fail('unlink', args[0]);
      return fs.unlinkSync(...args);
    },
  };
});

async function denyFs(operation: string, path: string, run: () => Promise<void>) {
  Object.assign(blockedFs, { operation, path, hits: 0 });
  try {
    await run();
    expect(blockedFs.hits, `injected ${operation} on ${path}`).toBe(1);
  } finally {
    blockedFs.operation = '';
  }
}

const interruptedWrite = vi.hoisted(() => ({ path: '' }));
const artifactRead = vi.hoisted(() => ({
  path: '',
  pause: undefined as (() => Promise<void>) | undefined,
}));
const linkResolution = vi.hoisted<{ beforeResolve?: (path: string) => void }>(() => ({}));

vi.mock('node:fs/promises', async (original) => {
  const fs = await original<typeof import('node:fs/promises')>();
  return {
    ...fs,
    realpath: (...args: Parameters<typeof fs.realpath>) => {
      if (typeof args[0] === 'string') linkResolution.beforeResolve?.(args[0]);
      return fs.realpath(...args);
    },
    open: async (...args: Parameters<typeof fs.open>) => {
      blockedFs.fail('artifact open', args[0]);
      if (args[0] === artifactRead.path) await artifactRead.pause?.();
      const file = await fs.open(...args);
      if (
        args[0] === interruptedWrite.path &&
        args[1] === (constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL)
      ) {
        vi.spyOn(file, 'writeFile').mockImplementationOnce(async () => {
          await file.write(Buffer.from('partial'));
          throw new Error('Interrupted clipboard write');
        });
      }
      return file;
    },
  };
});

const PNGS = [
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1X8AAAAASUVORK5CYII=',
    'base64',
  ),
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC',
    'base64',
  ),
] as const;
const LATER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=',
  'base64',
);
const originalPlatform = process.platform;
let home: ReturnType<typeof useTrustHome>;
let projectDir: string;
let otherProject: string;
let history: string;

beforeEach(async () => {
  home = useTrustHome('clipboard-retention-home');
  home.home = realpathSync(home.home);
  process.env.HOME = home.home;
  history = join(home.home, SPLITBRIEF_DIR, 'history');
  projectDir = realpathSync(createTempDir('clipboard-project'));
  otherProject = realpathSync(createTempDir('clipboard-other-project'));
  await registerClipboardProject(projectDir);
  Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
});

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  home.restore();
});

async function save(bytes: Buffer): Promise<Attachment> {
  clipboard.bytes = bytes;
  const result = await readClipboardImage({ signal: new AbortController().signal });
  if (!result.ok) throw new Error(result.reason);
  return {
    id: 'test-image',
    kind: 'image',
    path: result.path,
    mimeType: 'image/png',
    sizeBytes: bytes.length,
  };
}

function imageDraft(image: Attachment): DraftDocument {
  return {
    version: 1,
    parts: [
      { kind: 'text', text: 'Use this ' },
      { kind: 'image', attachment: image },
    ],
  };
}

function recallHistory(): DraftDocument[] {
  const stop = installHistoryPersistence();
  try {
    return inputHistoryStore.get().entries;
  } finally {
    stop();
  }
}

function writeHistory(...entries: DraftDocument[]) {
  writeFileSync(history, JSON.stringify({ version: 1, entries }));
}

function makeSession(owner = projectDir) {
  const ref = { projectDir: owner, sessionId: 'retention-fixture' };
  mkdirSync(sessionDir(owner, ref.sessionId), { recursive: true });
  return ref;
}

function cleanExit() {
  return createTuiCleanup({ restore() {} })('orderly-quit');
}

function expectReclaimed(image: Attachment) {
  expect(existsSync(image.path), `discarded image survived: ${image.path}`).toBe(false);
}

function ownerClaims(root: string): string[] {
  return readdirSync(join(root, SPLITBRIEF_DIR, 'clipboard-retention', 'owners'))
    .filter((name) => name.endsWith('.sqlite'))
    .sort();
}

const fixtures = async () => ({
  kept: await save(PNGS[0]),
  discarded: await save(PNGS[1]),
});

describe('clipboard admission', () => {
  it.each(
    ['plain', 'json'].flatMap((mode) =>
      ['writable', 'unwritable'].map((storage) => [mode, storage] as const),
    ),
  )('doctor reports in %s with %s clipboard storage', async (mode, storage) => {
    const doctorHome = useTrustHome('clipboard-doctor-home');
    const privateDir = join(doctorHome.home, SPLITBRIEF_DIR);
    const registry = join(privateDir, 'clipboard-retention');
    mkdirSync(privateDir);
    if (storage === 'unwritable') writeFileSync(registry, 'block clipboard storage only');
    const output = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const exitCode = process.exitCode;
    try {
      const program = new Command();
      registerDoctorCommand(program);
      await program.parseAsync(
        ['doctor', '--project', projectDir, ...(mode === 'json' ? ['--json'] : [])],
        { from: 'user' },
      );
      if (mode === 'json') expect(output.mock.calls.flat().join('')).toContain('readiness_report');
      else expect(log.mock.calls.flat().join('')).toMatch(/readiness/i);
      if (storage === 'writable') expect(existsSync(registry)).toBe(false);
      else expect(readFileSync(registry, 'utf8')).toBe('block clipboard storage only');
    } finally {
      process.exitCode = exitCode;
      output.mockRestore();
      log.mockRestore();
      doctorHome.restore();
    }
  });

  it.each(['completion', 'failure', 'interruption'])(
    'isolates the live child clipboard registry through %s',
    async (kind) => {
      const { kept, discarded } = await fixtures();
      writeHistory(imageDraft(kept));
      const registry = join(home.home, SPLITBRIEF_DIR, 'clipboard-retention', 'projects');
      const before = readdirSync(registry);
      const stateHome = createTempDir('live-fixture-state');
      const controller = new AbortController();
      const ready = join(stateHome, 'ready');
      if (kind === 'interruption') {
        watchFile(ready, { interval: 20 }, (state) => {
          if (state.nlink > 0) controller.abort();
        });
      }
      vi.stubEnv('SPLITBRIEF_REAL_CLI_E2E', '1');
      try {
        const run = await spawnCli({
          args: [
            '--import',
            'tsx',
            '--input-type=module',
            '-e',
            `import { writeFileSync } from 'node:fs';
             import { homedir } from 'node:os';
             import { registerClipboardProject } from './src/core/attachments/clipboard-retention.ts';
             await registerClipboardProject(process.argv[1]);
             console.log(homedir());
             if (process.argv[2] === 'interruption') {
               writeFileSync(process.argv[3], '');
               process.stdin.resume();
             } else if (process.argv[2] === 'failure') process.exitCode = 3;`,
            otherProject,
            kind,
            ready,
          ],
          stateHome,
          timeoutMs: 15000,
          signal: controller.signal,
        });
        expect(realpathSync(run.stdout.trim())).toBe(realpathSync(home.home));
        expect(run.exitCode).toBe(kind === 'completion' ? 0 : kind === 'failure' ? 3 : null);
      } finally {
        unwatchFile(ready);
        vi.unstubAllEnvs();
      }
      rmSync(otherProject, { recursive: true });
      expect(readdirSync(registry)).toEqual(before);
      expect(
        readdirSync(join(stateHome, SPLITBRIEF_DIR, 'clipboard-retention', 'projects')),
      ).toEqual([sha256Hex(otherProject) + '.json']);
      await cleanExit();
      expect(readFileSync(kept.path)).toEqual(PNGS[0]);
      expectReclaimed(discarded);
    },
  );

  it('uses one live claim when the same process registers another project', async () => {
    const root = join(home.home, SPLITBRIEF_DIR, 'clipboard-retention');
    const original = ownerClaims(home.home);
    expect(original).toHaveLength(1);
    await registerClipboardProject(otherProject);
    expect(ownerClaims(home.home)).toEqual(original);
    expect(readdirSync(join(root, 'projects')).sort()).toEqual(
      [projectDir, otherProject].map((project) => sha256Hex(project) + '.json').sort(),
    );
    const discarded = await save(PNGS[1]);
    await cleanExit();
    expectReclaimed(discarded);
  });

  it.each(['repeated normal exits', 'crash', 'leftover journal', 'journal without database'])(
    'reaps stale claims at the next admission after %s',
    async (kind) => {
      const ownerHome = useTrustHome('clipboard-owner-home');
      const directory = join(ownerHome.home, SPLITBRIEF_DIR, 'clipboard-retention', 'owners');
      const args = [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `import { registerClipboardProject } from './src/core/attachments/clipboard-retention.ts';
         await registerClipboardProject(process.argv[1]);
         if (process.argv[2] === 'crash') process.kill(process.pid, 'SIGKILL');`,
        otherProject,
      ];
      try {
        if (kind === 'crash') {
          const child = spawn(process.execPath, [...args, 'crash']);
          expect(await once(child, 'exit')).toEqual([null, 'SIGKILL']);
        } else execFileSync(process.execPath, args);
        if (kind.includes('journal')) {
          const [name] = readdirSync(directory);
          if (!name) throw new Error('Expected an exited claim');
          writeFileSync(join(directory, name + '-journal'), '');
          if (kind === 'journal without database') unlinkSync(join(directory, name));
        }
        execFileSync(process.execPath, args);
        expect(readdirSync(directory)).toHaveLength(1);
        if (kind === 'repeated normal exits') {
          execFileSync(process.execPath, args);
          expect(readdirSync(directory)).toHaveLength(1);
        }
      } finally {
        ownerHome.restore();
      }
    },
  );
});

describe('clipboard image retention at TUI shutdown', () => {
  it.each(
    ['draft', 'history'].flatMap((source) =>
      [
        'bare',
        'single quote',
        'double quote',
        'escaped space',
        'absolute',
        'home',
        'line boundary',
      ].map((form) => [source, form] as const),
    ),
  )('keeps a %s reference with %s syntax', async (source, form) => {
    await registerClipboardProject(otherProject);
    const { kept, discarded } = await fixtures();
    const punctuated = "Sam's.png";
    const spaced = 'reference image.png';
    const alias = join(
      form === 'home' ? home.home : otherProject,
      form.includes('quote') || form === 'escaped space' ? spaced : punctuated,
    );
    symlinkSync(kept.path, alias);
    const tokens: Record<string, string> = {
      bare: `@${punctuated}`,
      'single quote': `@'${spaced}'`,
      'double quote': `@"${spaced}"`,
      'escaped space': `@${spaced.replace(' ', '\\ ')}`,
      absolute: `@${alias}`,
      home: `@~/${punctuated}`,
      'line boundary': `
@${punctuated}`,
    };
    const doc = createDraftDocument(`Use ${tokens[form]}`);
    const ref = makeSession(otherProject);
    if (source === 'draft') writeSessionDraft(ref, doc);
    else writeHistory(doc);
    const submission = { projectDir: otherProject, supportsImages: true };
    const target = realpathSync(kept.path);
    expect(prepareDraftSubmission(doc, submission)).toMatchObject({
      ok: true,
      message: { images: [{ path: target }] },
    });

    await cleanExit();

    const restored = source === 'draft' ? readSessionDraft(ref) : recallHistory()[0];
    if (!restored) throw new Error('Missing saved input');
    expect(prepareDraftSubmission(restored, submission)).toMatchObject({
      ok: true,
      message: { images: [{ path: target }] },
    });
    expect(readFileSync(target)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it('C1 marks saved history text in every supported attachment syntax', async () => {
    const kept = await save(PNGS[0]);
    const filename = "Sam's.png";
    const spaced = 'reference image.png';
    const alias = join(projectDir, filename);
    symlinkSync(kept.path, alias);
    symlinkSync(kept.path, join(projectDir, spaced));
    symlinkSync(kept.path, join(home.home, filename));
    const prompts = [
      '@' + alias,
      '@~/' + filename,
      '@~//' + filename,
      '@"' + spaced + '"',
      "@'" + spaced + "'",
      '@' + filename,
      '@' + filename + '\u001b[0m',
      '/image "' + spaced + '"',
    ];
    const documents: DraftDocument[] = [
      ...prompts.map((text) => ({
        version: 1 as const,
        parts: [{ kind: 'text' as const, text }],
      })),
      {
        version: 1,
        parts: [
          { kind: 'text', text: "Use @Sam'" },
          { kind: 'text', text: 's.png' },
        ],
      },
    ];
    for (const document of documents) {
      const discarded = await save(PNGS[1]);
      writeHistory(document);
      await cleanExit();
      expect(existsSync(kept.path), JSON.stringify(document)).toBe(true);
      expect(readFileSync(kept.path)).toEqual(PNGS[0]);
      expectReclaimed(discarded);
    }
  });

  it('keeps a saved draft image reached through a redundant home separator', async () => {
    const { kept, discarded } = await fixtures();
    const filename = "Sam's.png";
    symlinkSync(kept.path, join(home.home, filename));
    const ref = makeSession();
    const doc = createDraftDocument(`Use @~//${filename}`);
    writeSessionDraft(ref, doc);
    const submission = { projectDir, supportsImages: true };
    expect(prepareDraftSubmission(doc, submission)).toMatchObject({
      ok: true,
      message: { images: [{ path: kept.path }] },
    });

    await cleanExit();

    const restored = readSessionDraft(ref);
    if (!restored) throw new Error('Draft did not restore');
    expect(prepareDraftSubmission(restored, submission)).toMatchObject({
      ok: true,
      message: { images: [{ path: kept.path }] },
    });
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it('B1 collects an orphan when there is no history file', async () => {
    const { kept, discarded } = await fixtures();
    writeSessionDraft(makeSession(), imageDraft(kept));
    expect(existsSync(history)).toBe(false);

    await cleanExit();

    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it('B2 marks image atoms from history written by persistence', async () => {
    const { kept, discarded } = await fixtures();
    writeConfig(projectDir, makeConfig());
    loadProjectState(projectDir, {});
    inputHistoryStore.pushDocumentSubmission(imageDraft(kept), { currentScreen: 'home' });

    await cleanExit();

    expect(recallHistory()).toEqual([imageDraft(kept)]);
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it('keeps the referenced image and reclaims an orphan with linked history', async () => {
    const { kept, discarded } = await fixtures();
    const target = join(home.home, 'saved-history');
    symlinkSync('../saved-history', history);

    await cleanExit();
    expect(readFileSync(discarded.path)).toEqual(PNGS[1]);

    writeFileSync(target, '{"version":1,"entries":[],"extra":true}');
    await cleanExit();
    expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);

    writeFileSync(target, JSON.stringify({ version: 1, entries: [imageDraft(kept)] }));
    await cleanExit();

    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it('B3 defers on unknown history at exit and collects after a valid save', async () => {
    const kept = await save(PNGS[0]);
    writeConfig(projectDir, makeConfig());
    loadProjectState(projectDir, {});
    inputHistoryStore.pushDocumentSubmission(imageDraft(kept), { currentScreen: 'home' });
    await cleanExit();
    const complete = readFileSync(history);
    writeSessionDraft(makeSession(), imageDraft(kept));
    const invalidUtf8 = Buffer.concat([
      Buffer.from('{"version":1,"entries":[{"version":1,"parts":[{"kind":"text","text":"'),
      Buffer.from([0xff]),
      Buffer.from('"}]}]}'),
    ]);
    const cases = [
      ['old text', () => writeFileSync(history, 'A real legacy prompt\n')],
      ['version 2', () => writeFileSync(history, '{"version":2,"entries":[]}')],
      ['array', () => writeFileSync(history, '[]')],
      [
        'extra envelope field',
        () => writeFileSync(history, '{"version":1,"entries":[],"extra":true}'),
      ],
      [
        'extra draft field',
        () =>
          writeFileSync(history, '{"version":1,"entries":[{"version":1,"parts":[],"extra":true}]}'),
      ],
      ['invalid UTF-8', () => writeFileSync(history, invalidUtf8)],
      ['directory', () => mkdirSync(history)],
    ] as const;
    for (const [label, seed] of cases) {
      const discarded = await save(PNGS[1]);
      unlinkSync(history);
      seed();
      await cleanExit();
      expect(readFileSync(kept.path), label).toEqual(PNGS[0]);
      expect.soft(existsSync(discarded.path), label).toBe(true);
      if (existsSync(discarded.path)) expect(readFileSync(discarded.path), label).toEqual(PNGS[1]);
      rmSync(history, { recursive: true });
      writeFileSync(history, complete);
      await cleanExit();
      expectReclaimed(discarded);
    }

    const discarded = await save(PNGS[1]);
    await denyFs('open', history, cleanExit);
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expect(readFileSync(discarded.path)).toEqual(PNGS[1]);

    for (let offset = complete.length - 1; offset >= 0; offset--) {
      writeFileSync(history, complete.subarray(0, offset));
      await cleanExit();
      expect(existsSync(kept.path), 'image lost at byte ' + offset).toBe(true);
      expect(existsSync(discarded.path), 'cleanup ran at byte ' + offset).toBe(true);
    }
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
    writeFileSync(history, complete);
    await cleanExit();
    expectReclaimed(discarded);
  });

  it('B4 defers while a backup from unknown startup history remains', async () => {
    const kept = await save(PNGS[0]);
    writeConfig(projectDir, makeConfig());
    for (const content of ['{"version"', 'A real legacy prompt\n']) {
      const discarded = await save(PNGS[1]);
      writeFileSync(history, content);
      loadProjectState(projectDir, {});
      inputHistoryStore.pushDocumentSubmission(imageDraft(kept), { currentScreen: 'home' });

      await cleanExit();

      expect(JSON.parse(readFileSync(history, 'utf8'))).toMatchObject({ version: 1 });
      expect(readFileSync(kept.path)).toEqual(PNGS[0]);
      expect.soft(existsSync(discarded.path), content).toBe(true);
      if (existsSync(discarded.path)) expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
      await cleanExit();
      expect.soft(existsSync(discarded.path), content).toBe(true);
      const backups = readdirSync(dirname(history)).filter((name) =>
        name.startsWith('history.backup-'),
      );
      expect(backups).toHaveLength(1);
      for (const backup of backups) unlinkSync(join(dirname(history), backup));
      await cleanExit();
      expectReclaimed(discarded);
    }
  });

  it('pins the images present when cleanup first sees a backup made during migration', async () => {
    const archived = await save(PNGS[0]);
    const discarded = await save(PNGS[1]);
    writeConfig(projectDir, makeConfig());
    writeFileSync(history, JSON.stringify({ version: 2, entries: [imageDraft(archived)] }));
    loadProjectState(projectDir, {});
    inputHistoryStore.pushDocumentSubmission(createDraftDocument('new prompt'), {
      currentScreen: 'home',
    });
    await cleanExit();

    loadProjectState(projectDir, {});
    await cleanExit();
    expect(readFileSync(archived.path)).toEqual(PNGS[0]);
    expect(existsSync(discarded.path), 'the orphan predates the first pin').toBe(true);
  });

  it('A1 pins existing images for any backup bytes and reclaims later discards', async () => {
    const alias = "Sam's.png";
    const firstImage = await save(PNGS[0]);
    symlinkSync(firstImage.path, join(projectDir, alias));
    writeHistory(createDraftDocument('new prompt'));
    const entries = [
      {
        version: 1,
        parts: [
          { kind: 'text', text: 'Use @Sa' },
          { kind: 'text', text: "m's.png" },
        ],
      },
    ];
    const exact = Buffer.from(JSON.stringify({ version: 1, entries }));
    const backups: [string, string | Buffer][] = [
      ['exact envelope', exact],
      ['version 2 envelope', JSON.stringify({ version: 2, entries })],
      ['extra envelope field', JSON.stringify({ version: 1, entries, extra: true })],
      ['damaged draft key', exact.toString().replace('"parts"', '"part"')],
      ['plain text', 'Use @' + alias + '\n'],
      ['non-UTF-8 bytes', Buffer.concat([Buffer.from([0xff]), exact])],
      ['empty backup', ''],
      ...Array.from({ length: exact.length }, (_, end): [string, Buffer] => [
        'truncated backup',
        exact.subarray(0, end),
      ]),
    ];
    const failures = new Set<string>();
    for (const [shape, bytes] of backups) {
      const { kept, discarded } = await fixtures();
      const name = 'history.backup-archived';
      const path = join(dirname(history), name);
      const record = join(
        dirname(history),
        'clipboard-retention',
        'backups',
        sha256Hex(name) + '.json',
      );
      writeFileSync(path, bytes);
      await cleanExit();
      if (!existsSync(kept.path)) failures.add(shape + ': backup image removed on first exit');
      if (!existsSync(discarded.path)) failures.add(shape + ': orphan removed on first exit');

      const later = await save(LATER_PNG);
      await cleanExit();
      if (existsSync(later.path)) failures.add(shape + ': later discard survived');
      if (!existsSync(kept.path) || !existsSync(discarded.path))
        failures.add(shape + ': original image lost while backup remained');

      unlinkSync(path);
      await cleanExit();
      expectReclaimed(discarded);
      expect(existsSync(record)).toBe(false);
    }
    expect([...failures]).toEqual([]);
  });

  it('A2 pins later images when a backup is replaced under the same name', async () => {
    const kept = await save(PNGS[0]);
    writeHistory(createDraftDocument('new prompt'));
    const path = join(dirname(history), 'history.backup-rewritten');
    writeFileSync(path, JSON.stringify({ version: 1, entries: [imageDraft(kept)] }));
    await cleanExit();

    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    const later = await save(PNGS[1]);
    const replacement = join(dirname(history), 'replacement');
    writeFileSync(replacement, JSON.stringify({ version: 1, entries: [imageDraft(later)] }));
    renameSync(replacement, path);
    await cleanExit();

    expect(existsSync(later.path), 'rewritten backup must pin the later image').toBe(true);
  });

  it('A3 keeps all images when a backup entry or pin record is damaged', async () => {
    const { kept, discarded } = await fixtures();
    writeHistory(createDraftDocument('new prompt'));
    const name = 'history.backup-damaged';
    const path = join(dirname(history), name);
    const registry = join(dirname(history), 'clipboard-retention', 'backups');
    const record = join(registry, sha256Hex(name) + '.json');
    const cases = [
      ['directory', () => mkdirSync(path)],
      ['link', () => symlinkSync(history, path)],
      ['FIFO', () => execFileSync('mkfifo', [path])],
    ] as const;
    for (const [label, create] of cases) {
      create();
      await cleanExit();
      expect([existsSync(kept.path), existsSync(discarded.path)], label).toEqual([true, true]);
      rmSync(path, { recursive: true });
    }

    writeFileSync(path, JSON.stringify({ version: 1, entries: [] }));
    mkdirSync(registry, { recursive: true });
    writeFileSync(record, JSON.stringify({ backup: name, identity: '1:2:3:4', images: null }));
    await cleanExit();

    expect([existsSync(kept.path), existsSync(discarded.path)], 'damaged pin record').toEqual([
      true,
      true,
    ]);
  });

  it('A4 pins a backup without opening it', async () => {
    const kept = await save(PNGS[0]);
    writeHistory(createDraftDocument('new prompt'));
    const path = join(dirname(history), 'history.backup-opaque');
    writeFileSync(path, 'older history');
    Object.assign(blockedFs, { operation: 'open', path, hits: 0 });
    try {
      await cleanExit();
      expect(blockedFs.hits).toBe(0);
    } finally {
      blockedFs.operation = '';
    }
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
  });

  it('C2 marks paths in fields that the session log schema strips', async () => {
    const { kept, discarded } = await fixtures();
    const ref = makeSession();
    const log = join(sessionDir(projectDir, ref.sessionId), SESSION_LOG_FILE);
    writeHistory(createDraftDocument('A saved prompt'));
    writeFileSync(
      log,
      JSON.stringify({
        kind: 'message',
        ts: 0,
        role: 'user',
        text: 'A saved prompt',
        extra: { path: kept.path },
      }) + '\n',
    );

    await cleanExit();

    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it.each(['input', 'output'])(
    'keeps the original through a saved tool %s copy path',
    async (field) => {
      const original = await save(PNGS[0]);
      const ref = makeSession();
      const log = join(sessionDir(projectDir, ref.sessionId), SESSION_LOG_FILE);
      const copy = await storeCallImage(original, PNGS[0]);
      appendEngineEvent(ref, {
        type: 'runner_call_tool_use',
        ts: 0,
        toolUse: { [field]: { path: copy } },
      });

      await cleanExit();
      expect(existsSync(original.path)).toBe(true);
      expect(existsSync(copy)).toBe(false);

      await cleanExit();
      expect(readFileSync(original.path)).toEqual(PNGS[0]);

      unlinkSync(log);
      await cleanExit();
      expectReclaimed(original);
    },
  );

  it.each([
    'tracked directory',
    'internal file',
    'internal directory',
    'repeated aliases',
    'link chain',
    'managed image',
    'dangling',
    'cyclic',
    'escaping',
    'unreadable',
    'changing',
  ])('checks staged artifact link coverage — %s', async (kind) => {
    const { kept, discarded } = await fixtures();
    const ref = makeSession();
    const staged = join(sessionDir(projectDir, ref.sessionId), 'staged');
    const target = join(staged, 'skills', 'splitbrief-babysit');
    const alias = join(staged, '.claude', 'skills', 'splitbrief-babysit');
    const prompt = join(target, 'SKILL.md');
    mkdirSync(target, { recursive: true });
    mkdirSync(dirname(alias), { recursive: true });
    writeFileSync(prompt, `Use ${kept.path}`);
    const internal = '../../skills/splitbrief-babysit';
    const linkTargets: Record<string, string> = {
      'internal file': internal + '/SKILL.md',
      'managed image': kept.path,
      dangling: internal + '/missing',
      cyclic: 'splitbrief-babysit',
      escaping: otherProject,
    };
    symlinkSync(linkTargets[kind] ?? internal, alias);
    if (kind === 'repeated aliases') symlinkSync(internal, join(dirname(alias), 'second'));
    if (kind === 'link chain') {
      renameSync(alias, join(dirname(alias), 'second'));
      symlinkSync('second', alias);
    }
    const incomplete = ['dangling', 'cyclic', 'escaping', 'unreadable', 'changing'].includes(kind);
    if (kind === 'changing' || kind === 'unreadable') {
      unlinkSync(alias);
      symlinkSync(prompt + (kind === 'changing' ? '.png' : ''), alias);
      if (kind === 'changing') writeFileSync(prompt + '.png', PNGS[0]);
    }
    if (kind === 'changing') {
      artifactRead.path = prompt;
      artifactRead.pause = async () => {
        renameSync(alias, alias + '.old');
      };
    }
    try {
      if (kind === 'unreadable') await denyFs('artifact open', prompt, cleanExit);
      else await cleanExit();
      expect(readFileSync(kept.path)).toEqual(PNGS[0]);
      if (incomplete) expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
    } finally {
      artifactRead.path = '';
      artifactRead.pause = undefined;
    }
    if (incomplete) {
      unlinkSync(kind === 'changing' ? alias + '.old' : alias);
      await cleanExit();
    }
    expectReclaimed(discarded);
  });

  it('review F2: cleanup keeps an image added to linked history during the scan', async () => {
    const { kept } = await fixtures();
    const target = join(home.home, 'saved-history');
    const note = join(projectDir, 'shopping-list.txt');
    writeFileSync(note, 'Shopping list');
    symlinkSync(target, history);
    writeHistory(createDraftDocument('@' + note));
    const updated = JSON.stringify({ version: 1, entries: [imageDraft(kept)] });
    writeFileSync(target + '.new', updated);
    linkResolution.beforeResolve = (path) => {
      if (path !== note) return;
      delete linkResolution.beforeResolve;
      renameSync(target + '.new', target);
    };
    try {
      await cleanExit();
      expect(readFileSync(history, 'utf8')).toBe(updated);
      expect(existsSync(kept.path), 'image in the updated history').toBe(true);
    } finally {
      delete linkResolution.beforeResolve;
    }
  });

  it('defers collection when a linked directory gains a reference in a scanned descendant', async () => {
    const { kept, discarded } = await fixtures();
    const ref = makeSession();
    const root = sessionDir(projectDir, ref.sessionId);
    const nested = join(root, 'workspace', 'nested');
    const alias = join(root, 'linked-workspace');
    const notes = join(nested, 'notes.md');
    mkdirSync(nested, { recursive: true });
    symlinkSync('workspace', alias);
    writeFileSync(notes, 'No attachment yet');
    const edit = vi.fn((path: string) => {
      if (path !== alias) return;
      delete linkResolution.beforeResolve;
      writeFileSync(notes, `Use @${kept.path}`);
      utimesSync(notes, 1, 1);
    });
    linkResolution.beforeResolve = edit;
    try {
      await cleanExit();
      expect(edit).toHaveBeenCalledWith(alias);
      expect(readFileSync(join(alias, 'nested', 'notes.md'), 'utf8')).toBe(`Use @${kept.path}`);
      expect(readFileSync(kept.path)).toEqual(PNGS[0]);
      expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
    } finally {
      delete linkResolution.beforeResolve;
    }

    await cleanExit();
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it('clean exit reclaims distinct discarded pastes and a second pass is harmless', async () => {
    const { kept, discarded } = await fixtures();
    expect(kept.path).not.toBe(discarded.path);
    await cleanExit();
    expectReclaimed(kept);
    expectReclaimed(discarded);
    await cleanExit();
    expectReclaimed(kept);
    expectReclaimed(discarded);
  });

  it('reuses identical bytes without adopting a pre-upgrade PNG', async () => {
    const { kept, discarded } = await fixtures();
    unlinkSync(kept.path);
    writeFileSync(kept.path, PNGS[0]);
    expect((await save(PNGS[0])).path).toBe(kept.path);
    await cleanExit();
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it('an interrupted save never enrolls a partial or replaced PNG', async () => {
    const discarded = await save(PNGS[1]);
    const path = join(home.home, SPLITBRIEF_DIR, 'clipboard', sha256Hex(PNGS[0]) + '.png');
    interruptedWrite.path = path;
    clipboard.bytes = PNGS[0];
    try {
      expect(await readClipboardImage({ signal: new AbortController().signal })).toMatchObject({
        ok: false,
        reason: 'unavailable',
      });
    } finally {
      interruptedWrite.path = '';
    }
    expect(existsSync(path)).toBe(false);
    expect(
      existsSync(
        join(
          home.home,
          SPLITBRIEF_DIR,
          'clipboard-retention',
          'images',
          sha256Hex(PNGS[0]) + '.png',
        ),
      ),
    ).toBe(false);
    writeFileSync(path, PNGS[0]);
    await cleanExit();
    expect(readFileSync(path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it.each([
    'Home unsent atom',
    'held workflow draft',
    'debounced history',
    'headless seat reading a path',
  ])('defers while another process owns input — %s', async (kind) => {
    const { kept, discarded } = await fixtures();
    const original = ownerClaims(home.home);
    const child = spawn(process.execPath, [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `import { once } from 'node:events';
         import { existsSync } from 'node:fs';
         import { registerClipboardProject } from './src/core/attachments/clipboard-retention.ts';
         import { readImagesAsBase64 } from './src/engine/streaming/attachments.ts';
         import { parseAtFiles } from './src/cli/commands/start/at-files.ts';
         import { prepareDraftSubmission } from './src/core/composer/submission.ts';
         import { saveHomeDraft, loadHomeDraft, saveSessionDraft, loadSessionDraft } from './src/stores/ui/session-drafts.ts';
         import { inputHistoryStore } from './src/stores/ui/input-history.ts';
         import { installHistoryPersistence } from './src/stores/ui/input-history-persistence.ts';
         const [projectDir, path, kind, draft, history] = process.argv.slice(1);
         const holdHistoryWrite = globalThis.setTimeout;
         globalThis.setTimeout = (fn, ms, ...args) => holdHistoryWrite(fn, ms === 300 ? 2147483647 : ms, ...args);
         await registerClipboardProject(projectDir);
         const ref = { projectDir, sessionId: 'live-draft' };
         const doc = JSON.parse(draft);
         let readHeldInput;
         if (kind === 'Home unsent atom') {
           saveHomeDraft(projectDir, doc);
           readHeldInput = () => loadHomeDraft(projectDir);
         } else if (kind === 'held workflow draft') {
           saveSessionDraft(ref, doc);
           readHeldInput = () => loadSessionDraft(ref);
         } else if (kind === 'debounced history') {
           installHistoryPersistence();
           inputHistoryStore.pushDocumentSubmission(doc, { currentScreen: 'home' });
           if (existsSync(history)) throw new Error('History flushed before the barrier');
           readHeldInput = () => inputHistoryStore.get().entries[0];
         } else {
           const input = parseAtFiles('use the screenshot', ['@' + path], projectDir);
           const attachment = input.attachments[0];
           if (!attachment) throw new Error('No headless attachment');
           readHeldInput = () => ({ version: 1, parts: [{ kind: 'image', attachment }] });
         }
         const proceed = once(process.stdin, 'data');
         process.stdout.write('ready');
         await proceed;
         const submitted = prepareDraftSubmission(readHeldInput(), { projectDir, supportsImages: true });
         if (!submitted.ok) throw new Error(submitted.reason);
         const [received] = await readImagesAsBase64(submitted.message.images);
         if (!received) throw new Error('No image reached the reader');
         await new Promise((resolve) => process.stdout.write(received.data, resolve));
         process.exit(0);`,
      otherProject,
      kept.path,
      kind,
      JSON.stringify(imageDraft(kept)),
      history,
    ]);
    const exited = once(child, 'close');
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    try {
      const [ready] = await Promise.race([
        once(child.stdout, 'data'),
        exited.then(() => {
          throw new Error(`Owner failed before the barrier: ${stderr}`);
        }),
      ]);
      expect(String(ready)).toBe('ready');
      expect(ownerClaims(home.home)).toEqual(expect.arrayContaining(original));
      expect(ownerClaims(home.home)).toHaveLength(2);
      await cleanExit();
      expect(ownerClaims(home.home)).toHaveLength(2);
      expect(readFileSync(kept.path)).toEqual(PNGS[0]);
      expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
      let received = '';
      child.stdout.on('data', (chunk) => {
        received += String(chunk);
      });
      child.stdin.end('consume');
      expect((await exited)[0], stderr).toBe(0);
      expect(received).toBe(PNGS[0].toString('base64'));
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await exited;
    }
    writeHistory(imageDraft(kept));
    await cleanExit();
    expect(ownerClaims(home.home)).toEqual(original);
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it('a crashed owner releases its claim for the next clean exit', async () => {
    const { kept, discarded } = await fixtures();
    writeHistory(imageDraft(kept));
    const child = spawn(process.execPath, [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `import { registerClipboardProject } from './src/core/attachments/clipboard-retention.ts';
      await registerClipboardProject(process.argv[1]);
      process.stdout.write('ready');
      process.stdin.resume();`,
      otherProject,
    ]);
    const exited = once(child, 'exit');
    try {
      const [ready] = await Promise.race([
        once(child.stdout, 'data'),
        exited.then(() => {
          throw new Error('Owner exited before it registered');
        }),
      ]);
      expect(String(ready)).toContain('ready');
      await cleanExit();
      expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    await cleanExit();
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it('admits a new command only after an in-progress collection unlinks the orphan', async () => {
    const { kept, discarded } = await fixtures();
    writeHistory(imageDraft(kept));
    const ref = makeSession();
    artifactRead.path = join(sessionDir(projectDir, ref.sessionId), 'prompt.md');
    writeFileSync(artifactRead.path, 'Prompt without an image');
    const reading = Promise.withResolvers<void>();
    const releaseRead = Promise.withResolvers<void>();
    artifactRead.pause = async () => {
      reading.resolve();
      await releaseRead.promise;
    };
    const collecting = cleanExit();
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const reachedScan = await Promise.race([
        reading.promise.then(() => true),
        collecting.then(() => false),
      ]);
      if (!reachedScan) {
        expectReclaimed(discarded);
        throw new Error('Collection finished before it inspected the saved prompt');
      }
      child = spawn(process.execPath, [
        '--import',
        'tsx',
        '--input-type=module',
        '-e',
        `import { existsSync } from 'node:fs';
         import Database from 'better-sqlite3';
         import { registerClipboardProject } from './src/core/attachments/clipboard-retention.ts';
         const exec = Database.prototype.exec;
         let first = true;
         Database.prototype.exec = function (sql) {
           if (!first || sql !== 'BEGIN IMMEDIATE') return exec.call(this, sql);
           first = false;
           try {
             const result = exec.call(this, sql);
             process.stdout.write('entered');
             return result;
           } catch (error) {
             if (error.code === 'SQLITE_BUSY') process.stdout.write('waiting');
             throw error;
           }
         };
         await registerClipboardProject(process.argv[1]);
         process.exitCode = existsSync(process.argv[2]) ? 1 : 0;`,
        otherProject,
        discarded.path,
      ]);
      if (child.stdout === null) throw new Error('New command has no stdout');
      const exited = once(child, 'exit');
      const [admission] = await Promise.race([
        once(child.stdout, 'data'),
        exited.then(() => {
          throw new Error('New command did not reach admission');
        }),
      ]);
      expect(String(admission)).toContain('waiting');
      releaseRead.resolve();
      await collecting;
      expect((await exited)[0]).toBe(0);
      expect(readFileSync(kept.path)).toEqual(PNGS[0]);
      expectReclaimed(discarded);
    } finally {
      releaseRead.resolve();
      await collecting;
      if (child?.exitCode === null) child.kill('SIGKILL');
      artifactRead.path = '';
      artifactRead.pause = undefined;
    }
  });

  it('keeps all candidates after an interrupted departure', async () => {
    const { kept, discarded } = await fixtures();
    await createTuiCleanup({ restore() {} })('interrupted');
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
    await cleanExit();
    expectReclaimed(discarded);
  });

  it.each(['rejected render', 'aborted startup'])('keeps all candidates after %s', async (kind) => {
    const { discarded } = await fixtures();
    const abort = new AbortController();
    const failure = new Error('Ink failed');
    const waitUntilExit = async () => {
      if (kind === 'rejected render') throw failure;
      return 'orderly-quit';
    };
    vi.mocked(render).mockReturnValue({
      waitUntilExit,
      unmount() {},
      rerender() {},
      cleanup() {},
      clear() {},
    });
    if (kind === 'aborted startup') abort.abort();
    const completion = renderApp(
      createElement(Fragment),
      {
        fullscreen: false,
        projectDir,
        unmountSignal: abort.signal,
      },
      { exit: vi.fn() },
    );
    if (kind === 'rejected render') await expect(completion).rejects.toBe(failure);
    else await completion;
    expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
    await cleanExit();
    expectReclaimed(discarded);
  });

  it.each(['document atom', 'text reference', 'typed image command'])(
    'keeps a history-only image after restart — %s',
    async (kind) => {
      const { kept, discarded } = await fixtures();
      if (kind === 'document atom') writeHistory(imageDraft(kept));
      else if (kind === 'text reference') writeHistory(createDraftDocument(`Use @${kept.path}`));
      else writeHistory(createDraftDocument(`/image "${kept.path}"`));

      await cleanExit();

      expect(readFileSync(kept.path)).toEqual(PNGS[0]);
      const [recalled] = recallHistory();
      if (!recalled) throw new Error('History did not restore the draft');
      if (kind === 'typed image command') {
        const first = recalled.parts[0];
        if (first?.kind !== 'text') throw new Error('Expected the recalled image command');
        expect(
          resolveAttachment({ input: first.text.slice('/image '.length), projectDir }),
        ).toMatchObject({
          ok: true,
          attachment: { path: realpathSync(kept.path) },
        });
      } else {
        expect(
          prepareDraftSubmission(recalled, { projectDir, supportsImages: true }),
        ).toMatchObject({
          ok: true,
          message: { images: [{ path: realpathSync(kept.path) }] },
        });
      }
      expectReclaimed(discarded);
    },
  );

  it('eviction releases the final history reference', async () => {
    const { kept, discarded } = await fixtures();
    writeHistory(imageDraft(kept));
    await cleanExit();
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
    writeHistory(createDraftDocument('A newer entry'));
    await cleanExit();
    expectReclaimed(kept);
  });

  it.each(['atom', 'quoted @path', 'symlink alias'])(
    'keeps an unsent saved draft in another project — %s',
    async (kind) => {
      await registerClipboardProject(otherProject);
      const { kept, discarded } = await fixtures();
      const ref = makeSession(otherProject);
      const alias = join(otherProject, 'reference image.png');
      if (kind === 'symlink alias') symlinkSync(kept.path, alias);
      const document =
        kind === 'atom'
          ? imageDraft(kept)
          : createDraftDocument(
              `Use @"${kind === 'symlink alias' ? 'reference image.png' : kept.path}"`,
            );
      writeSessionDraft(ref, document);

      await cleanExit();

      expect(readFileSync(kept.path)).toEqual(PNGS[0]);
      const restored = readSessionDraft(ref);
      if (!restored) throw new Error('Draft did not restore');
      expect(
        prepareDraftSubmission(restored, { projectDir: otherProject, supportsImages: true }),
      ).toMatchObject({
        ok: true,
        message: { images: [{ path: realpathSync(kept.path) }] },
      });
      expectReclaimed(discarded);
    },
  );

  it('restores an unsent draft in a linked worktree after collection in the checkout', async () => {
    createTestGitRepo(projectDir);
    execFileSync('git', ['worktree', 'add', '--detach', otherProject], {
      cwd: projectDir,
      stdio: 'ignore',
    });
    await registerClipboardProject(otherProject);
    const { kept, discarded } = await fixtures();
    const ref = makeSession(otherProject);
    writeSessionDraft(ref, imageDraft(kept));
    await cleanExit();
    const restored = readSessionDraft(ref);
    if (!restored) throw new Error('Linked worktree draft was not restored');
    expect(
      prepareDraftSubmission(restored, { projectDir: otherProject, supportsImages: true }),
    ).toMatchObject({
      ok: true,
      message: { images: [{ path: realpathSync(kept.path) }] },
    });
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it('keeps the image when the saved project moves or is offline', async () => {
    await registerClipboardProject(otherProject);
    const { kept, discarded } = await fixtures();
    const ref = makeSession(otherProject);
    writeSessionDraft(ref, imageDraft(kept));
    const moved = join(createTempDir('clipboard-moved-project'), 'moved');
    renameSync(otherProject, moved);
    try {
      await cleanExit();
      expect(readFileSync(kept.path)).toEqual(PNGS[0]);
      expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
    } finally {
      renameSync(moved, otherProject);
    }
    await cleanExit();
    expectReclaimed(discarded);
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
  });

  it.each(['pending', 'injecting', 'delivered-to-review', 'drained'])(
    'keeps a queue-only image — %s',
    async (delivery) => {
      const { kept, discarded } = await fixtures();
      const ref = makeSession();
      const queue: QueuedMessage = {
        ...makeMessage(),
        queuedAt: '2026-01-01T00:00:00Z',
        nativeDeliveryState:
          delivery === 'pending' || delivery === 'injecting' ? delivery : 'delivered',
        ...(delivery === 'delivered-to-review' && { deliveredTo: { reviewer: 'review' } }),
        ...(delivery === 'drained' && { drainedAt: '2026-01-01T00:01:00Z' }),
      };
      const second = await save(Buffer.concat([PNGS[0], PNGS[1]]));
      writeFileSync(
        statePath(ref),
        JSON.stringify(
          makeWorkflowState({
            messageQueue: [
              { ...queue, images: [kept] },
              {
                ...queue,
                id: 'attached-input',
                attachedInputs: [{ kind: 'image', path: second.path }],
              },
            ],
          }),
        ),
      );
      await cleanExit();

      expect(readFileSync(kept.path)).toEqual(PNGS[0]);
      expect(readFileSync(second.path)).toEqual(Buffer.concat(PNGS));
      expectReclaimed(discarded);
    },
  );

  it('keeps a lineage-only correction through BUILD retry', async () => {
    const { kept, discarded } = await fixtures();
    const ref = makeSession();
    const task = makeTask();
    writeFileSync(
      statePath(ref),
      JSON.stringify(
        makeWorkflowState({
          phase: 'implementing',
          attempt: 2,
          tasks: [task],
          lineages: {
            [task.id]: {
              attempts: 1,
              dispatchedRevision: {},
              consultRecords: [],
              replacedParents: [],
              corrections: ['Use the screenshot'],
              correctionImages: [kept],
            },
          },
        }),
      ),
    );
    await cleanExit();
    const state = loadState(ref);
    if (!state) throw new Error('Missing saved BUILD state');
    const retryTask = state.tasks[0];
    if (!retryTask) throw new Error('Missing BUILD retry task');
    const invoke = makeImplementerRetryInvoker({
      context: defaultContext,
      kind: 'correction',
      languageContext: buildLanguageContext('typescript'),
      sessionId: ref.sessionId,
      phase: state.phase,
    });
    const receive = vi.fn(async ({ images, continuation }: RetryOptions) => {
      expect(images).toEqual([kept]);
      expect(continuation?.steer).toBe('Use the screenshot');
      expect(await readImagesAsBase64([...(images ?? [])])).toEqual([
        { mime: 'image/png', data: PNGS[0].toString('base64') },
      ]);
      return { success: true, output: 'Retried' };
    });
    expect(
      await invoke({
        task: retryTask,
        lastError: 'Check failed',
        attempts: 1,
        projectDir,
        implementer: makeImplementer({ retry: receive }),
        config: makeConfig({ implementer: { kind: 'cli', tool: 'codex', model: 'fixture' } }),
        seat: { ref: { ...ref, bus: createEventBus() }, state },
      }),
    ).toMatchObject({ success: true });
    expect(receive).toHaveBeenCalledOnce();
    expectReclaimed(discarded);
  });

  it.each(['opening event', 'answered question', 'prompt path', 'render path'])(
    'keeps the last saved-session reference — %s',
    async (kind) => {
      const { kept, discarded } = await fixtures();
      const ref = makeSession();
      writeFileSync(
        statePath(ref),
        JSON.stringify(makeWorkflowState({ closed: { as: 'ended', at: '2026-01-01T00:00:00Z' } })),
      );
      const directory = sessionDir(projectDir, ref.sessionId);
      if (kind === 'opening event') {
        appendEngineEvent(ref, {
          type: 'user_message',
          ts: 0,
          phase: 'researching',
          text: 'Use this',
          attachedInputs: [{ kind: 'image', path: kept.path }],
        });
      } else if (kind === 'answered question') {
        appendMessage(ref, {
          role: 'user',
          text: 'An answer',
          qa: [{ question: 'Which picture?', answer: `Use @'${kept.path}'` }],
        });
      } else if (kind === 'prompt path') {
        writeFileSync(join(directory, 'prompt.md'), `Use @'${kept.path}'`);
      } else {
        const state = loadState(ref);
        if (!state) throw new Error('Missing saved rendering state');
        writeEvidenceLedger(ref, {
          ...createEvidenceLedger({
            feature: state.feature,
            tasks: state.tasks,
            sessionId: ref.sessionId,
          }),
          verifyChecks: [
            {
              id: 'render',
              ts: '2026-01-01T00:00:00Z',
              artifacts: [{ path: kept.path, sha256: sha256Hex(PNGS[0]) }],
            },
          ],
        });
      }
      await cleanExit();

      const record = readRunRecord(ref, false);
      expect(record.status).toEqual({ kind: 'closed', as: 'ended' });
      await showRunAtRest(record, sessionSelectDeps);
      expect(routerStore.get()).toMatchObject({
        screen: 'workflow',
        run: { ref },
      });
      const { events } = eventsStore.get();
      let path: string;
      if (kind === 'opening event') {
        const opening = events.find((event) => event.type === 'user_message');
        expect(opening?.attachedInputs).toEqual([{ kind: 'image', path: kept.path }]);
        path = opening?.attachedInputs?.[0]?.path ?? '';
      } else if (kind === 'render path') {
        const review = reviewRenders({
          projectDir,
          ledger: record.ledger,
          registry: new Map([['render', { id: 'render', kind: 'render', value: 'home' }]]),
          seatSupportsImages: true,
          currentCandidateId: undefined,
        });
        expect(review.images).toMatchObject([{ path: kept.path }]);
        path = review.images[0]?.path ?? '';
      } else {
        const text =
          kind === 'prompt path'
            ? readFileSync(join(directory, 'prompt.md'), 'utf8')
            : (events.find((event) => event.type === 'user_message')?.qa?.[0]?.answer ?? '');
        const submitted = prepareDraftSubmission(createDraftDocument(text), {
          projectDir,
          supportsImages: true,
        });
        expect(submitted).toMatchObject({ ok: true, message: { images: [{ path: kept.path }] } });
        path = submitted.ok ? (submitted.message.images[0]?.path ?? '') : '';
      }
      expect(readFileSync(path)).toEqual(PNGS[0]);
      expectReclaimed(discarded);
    },
  );

  it.each(['malformed history', 'truncated log'])(
    'keeps candidates on incomplete evidence — %s',
    async (kind) => {
      const { kept, discarded } = await fixtures();
      const ref = makeSession();
      const blocked =
        kind === 'malformed history'
          ? history
          : join(sessionDir(projectDir, ref.sessionId), SESSION_LOG_FILE);
      writeFileSync(
        blocked,
        kind === 'malformed history' ? '{"version":1,"entries":[' : '{"kind":',
      );
      await cleanExit();
      expect(readFileSync(kept.path)).toEqual(PNGS[0]);
      expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
      unlinkSync(blocked);
      await cleanExit();
      expectReclaimed(discarded);
    },
  );

  it('keeps candidates on incomplete evidence — unreadable state', async () => {
    const { kept, discarded } = await fixtures();
    const path = statePath(makeSession());
    writeFileSync(path, JSON.stringify(makeWorkflowState({ plannerContext: kept.path })));
    await denyFs('open', path, cleanExit);
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
    await cleanExit();
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it('keeps candidates on incomplete evidence — failed registration', async () => {
    const { kept, discarded } = await fixtures();
    writeHistory(imageDraft(kept));
    const record = join(
      home.home,
      SPLITBRIEF_DIR,
      'clipboard-retention',
      'projects',
      sha256Hex(otherProject) + '.json',
    );
    await denyFs('rename', record, async () => {
      await expect(registerClipboardProject(otherProject)).rejects.toMatchObject({
        code: 'EACCES',
      });
      expect(readFileSync(kept.path)).toEqual(PNGS[0]);
      expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
    });
    await registerClipboardProject(otherProject);
    await cleanExit();
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it('B5 keeps candidates on a failed history flush', async () => {
    const { kept, discarded } = await fixtures();
    writeConfig(projectDir, makeConfig());
    loadProjectState(projectDir, {});
    inputHistoryStore.pushDocumentSubmission(imageDraft(kept), { currentScreen: 'home' });
    await denyFs('rename', history, cleanExit);
    expect(existsSync(history)).toBe(false);
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
    writeHistory(imageDraft(kept));
    await cleanExit();
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it('keeps candidates on incomplete evidence — failed workflow shutdown', async () => {
    const { kept, discarded } = await fixtures();
    const ref = makeSession();
    const finish = Promise.withResolvers<void>();
    const running = withShutdownHandlers(
      {
        ...ref,
        getTrackedState: () => makeWorkflowState({ plannerContext: kept.path }),
        getCurrentTask: () => undefined,
      },
      () => finish.promise,
    );
    try {
      await denyFs('link', statePath(ref), cleanExit);
      expect(existsSync(statePath(ref))).toBe(false);
      expect(readFileSync(kept.path)).toEqual(PNGS[0]);
      expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
    } finally {
      finish.resolve();
      await running;
    }
    writeHistory(imageDraft(kept));
    await cleanExit();
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it('retries an unlink failure on the next clean exit', async () => {
    const { kept, discarded } = await fixtures();
    writeHistory(imageDraft(kept));
    await denyFs('unlink', discarded.path, cleanExit);
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expect(readFileSync(discarded.path)).toEqual(PNGS[1]);
    await cleanExit();
    expect(readFileSync(kept.path)).toEqual(PNGS[0]);
    expectReclaimed(discarded);
  });

  it.each(['symlink', 'directory', 'foreign PNG', 'replaced inode', 'external image'])(
    'leaves unrelated entries alone — %s',
    async (kind) => {
      const { kept, discarded } = await fixtures();
      const external = join(otherProject, 'outside.png');
      writeFileSync(external, PNGS[0]);
      const foreignBytes = Buffer.concat([PNGS[0], Buffer.from('foreign image')]);
      const untouched =
        kind === 'external image'
          ? external
          : kind === 'foreign PNG'
            ? join(dirname(kept.path), sha256Hex(foreignBytes) + '.png')
            : kept.path;
      renameSync(kept.path, `${kept.path}.original`);
      if (kind === 'symlink' || kind === 'external image') symlinkSync(external, kept.path);
      else if (kind === 'directory') mkdirSync(untouched);
      else writeFileSync(untouched, kind === 'foreign PNG' ? foreignBytes : PNGS[0]);
      await cleanExit();
      expect(existsSync(untouched)).toBe(true);
      if (kind !== 'directory')
        expect(readFileSync(untouched)).toEqual(kind === 'foreign PNG' ? foreignBytes : PNGS[0]);
      expectReclaimed(discarded);
    },
  );
});
