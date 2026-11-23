import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { createDraftDocument } from '../../core/composer/document.js';
import { prepareDraftSubmission } from '../../core/composer/submission.js';
import type { DraftDocument } from '../../core/schemas/draft-document.js';
import { draftDocumentText, MAX_INPUT_HISTORY } from './input-history.js';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';

/**
 * Disk-backed history persistence. Behaviour is observed through the real
 * filesystem: HOME is pointed at a tmpDir so homedir() resolves to a real
 * path we own for the test.
 *
 * The persistence module and `inputHistoryStore` import are loaded fresh after
 * HOME is set so they share the same store references.
 */

let tmpHome: string;
let historyFile: string;
let originalHome: string | undefined;
let teardown: (() => void) | null = null;

beforeEach(() => {
  vi.useFakeTimers();
  tmpHome = createTempDir('input-history-persist');
  historyFile = join(tmpHome, '.splitbrief', 'history');
  originalHome = process.env['HOME'];
  process.env['HOME'] = tmpHome;
  vi.resetModules();
});

afterEach(() => {
  if (teardown) {
    teardown();
    teardown = null;
  }
  vi.useRealTimers();
  if (originalHome === undefined) delete process.env['HOME'];
  else process.env['HOME'] = originalHome;
  cleanupTempDir(tmpHome);
});

function seedHistoryFile(content: string | Buffer): void {
  mkdirSync(join(tmpHome, '.splitbrief'), { recursive: true });
  writeFileSync(historyFile, content);
}

function savedTexts(): string[] {
  const envelope = JSON.parse(readFileSync(historyFile, 'utf-8')) as { entries: DraftDocument[] };
  return envelope.entries.map(draftDocumentText);
}

function historyBackups(): Buffer[] {
  const dir = dirname(historyFile);
  return readdirSync(dir)
    .filter((name) => name.startsWith('history.backup-'))
    .map((name) => readFileSync(join(dir, name)));
}

async function recallAndSaveHistory(expected: string[]): Promise<void> {
  const { installHistoryPersistence, inputHistoryStore } = await loadModules();

  const stop = installHistoryPersistence();
  try {
    expect.soft(inputHistoryStore.get().entries.map(draftDocumentText)).toEqual(expected);
    inputHistoryStore.pushDocumentSubmission(createDraftDocument('new prompt'), {
      currentScreen: 'home',
    });
  } finally {
    stop();
  }
  expect.soft(savedTexts()).toEqual(['new prompt', ...expected]);
}

/** Import a fresh module tree (post-resetModules) so the store and the
 *  persistence module are the same references. */
async function loadModules() {
  const mod = await import('./input-history-persistence.js');
  const { inputHistoryStore } = await import('./input-history.js');
  return { ...mod, inputHistoryStore };
}

function recallHistory(runtime: Awaited<ReturnType<typeof loadModules>>): DraftDocument[] {
  const stop = runtime.installHistoryPersistence();
  try {
    return runtime.inputHistoryStore.get().entries;
  } finally {
    stop();
  }
}

describe('history recall on install', () => {
  it('reads entries from disk newest-first', async () => {
    seedHistoryFile('add user authentication\n/skills\nfix login bug');

    const runtime = await loadModules();
    expect(recallHistory(runtime)).toEqual([
      createDraftDocument('add user authentication'),
      createDraftDocument('/skills'),
      createDraftDocument('fix login bug'),
    ]);
  });

  it('returns empty array when file is missing', async () => {
    const runtime = await loadModules();
    expect(recallHistory(runtime)).toEqual([]);
  });

  it('returns empty array and writes the cause to the debug log when the history path cannot be read as a file', async () => {
    mkdirSync(historyFile, { recursive: true });
    const runtime = await loadModules();
    const { enableDebugLog, loggedDiagnostics } = await import('#testing/helpers/debug-log.js');
    enableDebugLog(tmpHome);

    expect(recallHistory(runtime)).toEqual([]);
    expect(loggedDiagnostics(tmpHome)).toContainEqual(
      expect.stringContaining(
        'Could not read ~/.splitbrief/history, so earlier prompts are not available: ',
      ),
    );
  });

  it('ignores blank lines', async () => {
    seedHistoryFile('first\n\nsecond\n');
    const runtime = await loadModules();
    expect(recallHistory(runtime).map(draftDocumentText)).toEqual(['first', 'second']);
  });

  it('strips ANSI escapes and raw controls from legacy disk lines', async () => {
    seedHistoryFile('first\u0007 line\n\u001b[31mred\u001b[0m\u007f second\tkept');

    const runtime = await loadModules();
    const entries = recallHistory(runtime).map(draftDocumentText);
    expect(entries).toEqual(['first line', 'red second\tkept']);
  });

  it('deduplicates before capping entries from disk', async () => {
    const duplicated = Array.from({ length: MAX_INPUT_HISTORY }, () => 'same');
    const olderUnique = Array.from({ length: MAX_INPUT_HISTORY }, (_, i) => `older-${i}`);
    seedHistoryFile([...duplicated, ...olderUnique].join('\n'));

    const runtime = await loadModules();
    const entries = recallHistory(runtime).map(draftDocumentText);

    expect(entries).toHaveLength(MAX_INPUT_HISTORY);
    expect(entries[0]).toBe('same');
    expect(entries.at(-1)).toBe(`older-${MAX_INPUT_HISTORY - 2}`);
  });

  it('recalls and resaves old prompts that begin with JSON', async () => {
    const entriesPrompt = '{"entries":["alpha","beta"]}';
    const manifest = '{"name":"demo","version":"1.0.0"}';
    const invalidSnippet = '{"name":"demo",} remove the trailing comma';
    const prompts = [
      '{"version":"1.0.0","entries":["app.js"]} update the entry point',
      entriesPrompt,
      manifest,
      manifest + ' bump to 2.0',
      invalidSnippet,
      'fix login bug',
    ];
    const { installHistoryPersistence, inputHistoryStore } = await loadModules();
    for (const expected of [
      prompts,
      ['{"version":"1.0.0"} replace {old} with {new} in app.js', 'fix login bug'],
    ]) {
      seedHistoryFile(expected.join('\n'));

      const stop = installHistoryPersistence();
      expect.soft(inputHistoryStore.get().entries.map(draftDocumentText)).toEqual(expected);
      inputHistoryStore.pushDocumentSubmission(createDraftDocument('new prompt'), {
        currentScreen: 'home',
      });
      stop();
      expect.soft(savedTexts()).toEqual(['new prompt', ...expected]);
    }
  });

  it.each([
    {
      label: 'an unclosed object with multiple fields',
      prompt: '{"version":1,"entries":[] fix the missing brace',
    },
    {
      label: 'a numeric Markdown link with a leading zero',
      prompt: '[01](docs/setup.md) needs an update',
    },
  ])('recalls both prompts when the newest starts with $label', async ({ prompt }) => {
    const prompts = [prompt, 'ship the docs'];
    const content = prompts.join('\n');
    seedHistoryFile(content);

    await recallAndSaveHistory(prompts);

    expect(historyBackups()).toEqual([Buffer.from(content)]);
  });

  it.each([
    { label: '{', prompt: '{ revise the wording }' },
    { label: '[', prompt: '[clarify the acceptance criteria]' },
    { label: '{"version"', prompt: '{"version" check this field' },
    { label: '[n](…)', prompt: '[1](docs/setup.md) needs an update' },
    { label: '[0n](…)', prompt: '[02](docs/setup.md) needs another update' },
    { label: 'a truncated envelope', prompt: '{"version":1,"entries":[{"version":1,' },
  ])('recalls prompts beginning with $label and backs up their exact bytes', async ({ prompt }) => {
    const prompts = [prompt + '  ', '  ship the café docs\t'];
    const content = Buffer.from(prompts.join('\r\n') + '\r\n');
    seedHistoryFile(content);

    await recallAndSaveHistory(prompts);

    expect(historyBackups()).toEqual([content]);
  });

  const readable = createDraftDocument('A readable prompt with } and " inside');
  it.each([
    { label: 'a standalone array', content: '["src","docs"]' },
    { label: 'a foreign version', content: '{"version":2,"entries":[]}' },
    {
      label: 'an envelope with an invalid entry',
      content: JSON.stringify({ version: 1, entries: [readable, { version: 2, parts: [] }] }),
    },
    {
      label: 'an envelope followed by an instruction',
      content: '{"version":1,"entries":[]}fix the manifest',
    },
    {
      label: 'a malformed object',
      content: '{"version":1,} fix the trailing comma',
    },
    {
      label: 'an object with a corrupt separator',
      content: '{"version"=1,"entries":[' + JSON.stringify(readable) + ']}',
    },
  ])('recalls $label as text and backs up the original bytes', async ({ content }) => {
    seedHistoryFile(content);

    await recallAndSaveHistory([content]);

    expect(historyBackups()).toEqual([Buffer.from(content)]);
  });

  it.each([
    { order: 'entries first', envelope: { entries: [readable], version: 1 } },
    { order: 'version first', envelope: { version: 1, entries: [readable] } },
  ])('recalls drafts when the final brace is missing with $order', async ({ envelope }) => {
    const content = Buffer.from(JSON.stringify(envelope).slice(0, -1));
    seedHistoryFile(content);

    await recallAndSaveHistory([draftDocumentText(readable)]);

    expect(historyBackups()).toEqual([content]);
  });

  it('B1 recalls entries from an envelope with extra fields and backs up the original bytes', async () => {
    const earlier = createDraftDocument('An earlier prompt');
    const content = Buffer.from(
      JSON.stringify({
        version: 1,
        entries: [readable, { ...earlier, extra: true }],
        extra: true,
      }) + '\r\n',
    );
    seedHistoryFile(content);

    await recallAndSaveHistory([draftDocumentText(readable), draftDocumentText(earlier)]);

    expect(historyBackups()).toEqual([content]);
  });

  it('recalls readable text and backs up the original bytes when UTF-8 is invalid', async () => {
    const content = Buffer.concat([
      Buffer.from('{"version":1,"entries":[{"version":1,"parts":[{"kind":"text","text":"broken'),
      Buffer.from([0xff]),
      Buffer.from('"}]}]}\nship the café docs'),
    ]);
    seedHistoryFile(content);

    await recallAndSaveHistory([
      '{"version":1,"entries":[{"version":1,"parts":[{"kind":"text","text":"broken�"}]}]}',
      'ship the café docs',
    ]);

    expect(historyBackups()).toEqual([content]);
  });
});

describe('linked history', () => {
  const content = JSON.stringify({
    version: 1,
    entries: [createDraftDocument('a linked prompt')],
  });

  function linkHistory(): string {
    mkdirSync(dirname(historyFile), { recursive: true });
    const target = join(tmpHome, 'linked-history');
    symlinkSync(target, historyFile);
    return target;
  }

  it('recalls a readable history link without a read diagnostic', async () => {
    const target = linkHistory();
    writeFileSync(target, content);
    const runtime = await loadModules();
    const { enableDebugLog, loggedDiagnostics } = await import('#testing/helpers/debug-log.js');
    enableDebugLog(tmpHome);

    expect(recallHistory(runtime).map(draftDocumentText)).toEqual(['a linked prompt']);
    expect(loggedDiagnostics(tmpHome)).toEqual([]);
  });

  it('reports a dangling history link until the target becomes readable', async () => {
    const target = linkHistory();
    const runtime = await loadModules();
    const { enableDebugLog, loggedDiagnostics } = await import('#testing/helpers/debug-log.js');
    enableDebugLog(tmpHome);

    expect(recallHistory(runtime)).toEqual([]);
    const diagnostics = loggedDiagnostics(tmpHome);
    expect(diagnostics).toEqual([
      expect.stringMatching(/Could not read ~\/\.splitbrief\/history.*no such file or directory/),
    ]);

    writeFileSync(target, content);
    expect(recallHistory(runtime).map(draftDocumentText)).toEqual(['a linked prompt']);
    expect(loggedDiagnostics(tmpHome)).toEqual(diagnostics);
  });

  it('saves through the history link and recalls the new prompt after restart', async () => {
    const target = linkHistory();
    writeFileSync(target, content);
    const first = await loadModules();
    const { enableDebugLog, loggedDiagnostics } = await import('#testing/helpers/debug-log.js');
    enableDebugLog(tmpHome);

    const stop = first.installHistoryPersistence();
    first.inputHistoryStore.pushDocumentSubmission(createDraftDocument('new prompt'), {
      currentScreen: 'home',
    });
    expect.soft(stop()).toBeUndefined();

    vi.resetModules();
    const second = await loadModules();
    teardown = second.installHistoryPersistence();
    expect
      .soft(second.inputHistoryStore.get().entries.map(draftDocumentText))
      .toEqual(['new prompt', 'a linked prompt']);
    expect(lstatSync(historyFile).isSymbolicLink()).toBe(true);
    expect(realpathSync(historyFile)).toBe(realpathSync(target));
    expect.soft(statSync(target).mode & 0o777).toBe(0o600);
    expect(historyBackups()).toEqual([]);
    expect.soft(loggedDiagnostics(tmpHome)).toEqual([]);
  });

  it.each([
    ['dangling', /no such file or directory/],
    ['directory', /regular history file/],
    ['foreign-owned', /owned by the current user/],
  ])('warns once and leaves a %s history link untouched', async (kind, reason) => {
    const target = linkHistory();
    if (kind === 'directory') mkdirSync(target);
    if (kind === 'foreign-owned') writeFileSync(target, content);
    const sibling = target + '.lock';
    writeFileSync(sibling, 'Keep this unrelated file');
    const { installHistoryPersistence, inputHistoryStore } = await loadModules();
    const { installDiagnosticSink } = await import('../../lib/warn.js');
    const { enableDebugLog, loggedDiagnostics } = await import('#testing/helpers/debug-log.js');
    enableDebugLog(tmpHome);
    const warnings: string[] = [];
    const removeSink = installDiagnosticSink((message) => warnings.push(message));
    const owner =
      kind === 'foreign-owned'
        ? vi.spyOn(process, 'getuid').mockReturnValue(statSync(target).uid + 1)
        : undefined;
    try {
      const stop = installHistoryPersistence();
      inputHistoryStore.pushDocumentSubmission(createDraftDocument('first prompt'), {
        currentScreen: 'home',
      });
      vi.advanceTimersByTime(300);
      inputHistoryStore.pushDocumentSubmission(createDraftDocument('second prompt'), {
        currentScreen: 'home',
      });
      expect(stop()).toBe(false);
    } finally {
      owner?.mockRestore();
      removeSink();
    }

    expect(lstatSync(historyFile).isSymbolicLink()).toBe(true);
    if (kind === 'directory') expect(readdirSync(target)).toEqual([]);
    else if (kind === 'foreign-owned') expect(readFileSync(target, 'utf8')).toBe(content);
    else expect(existsSync(target)).toBe(false);
    expect.soft(existsSync(sibling)).toBe(true);
    if (existsSync(sibling)) expect(readFileSync(sibling, 'utf8')).toBe('Keep this unrelated file');
    expect(historyBackups()).toEqual([]);
    expect.soft(loggedDiagnostics(tmpHome)).toEqual([expect.stringMatching(reason)]);
    expect.soft(warnings).toEqual([expect.stringMatching(reason)]);
  });

  it('backs up linked legacy history where clipboard cleanup can find it', async () => {
    const target = linkHistory();
    const legacy = Buffer.from('an older prompt  \r\n');
    writeFileSync(target, legacy);

    await recallAndSaveHistory(['an older prompt  ']);

    expect(lstatSync(historyFile).isSymbolicLink()).toBe(true);
    expect(historyBackups()).toEqual([legacy]);
  });
});

describe('installHistoryPersistence', () => {
  it('hydrates the store from disk on install', async () => {
    seedHistoryFile('alpha\nbeta');

    const { installHistoryPersistence, inputHistoryStore } = await loadModules();
    teardown = installHistoryPersistence();

    expect(inputHistoryStore.get().entries.map(draftDocumentText)).toEqual(['alpha', 'beta']);
  });

  it('sanitizes a versioned envelope on install and preserves image metadata', async () => {
    const attachment = {
      id: 'img-1',
      kind: 'image' as const,
      path: join(tmpHome, 'shot.png'),
      mimeType: 'image/png',
      sizeBytes: 4,
    };
    seedHistoryFile(
      JSON.stringify({
        version: 1,
        entries: [
          {
            version: 1,
            parts: [
              { kind: 'text', text: '\u001b[31mred\u001b[0m\u0007 \u007fkept' },
              { kind: 'image', attachment },
              { kind: 'text', text: '\n\u0000tail' },
            ],
          },
        ],
      }),
    );

    const { installHistoryPersistence, inputHistoryStore } = await loadModules();
    teardown = installHistoryPersistence();

    expect(inputHistoryStore.get().entries).toEqual([
      {
        version: 1,
        parts: [
          { kind: 'text', text: 'red kept' },
          { kind: 'image', attachment },
          { kind: 'text', text: '\ntail' },
        ],
      },
    ]);
  });

  it('push triggers a debounced save to disk after 300ms', async () => {
    const { installHistoryPersistence, inputHistoryStore } = await loadModules();
    teardown = installHistoryPersistence();

    inputHistoryStore.pushDocumentSubmission(createDraftDocument('hello'), {
      currentScreen: 'home',
    });
    expect(existsSync(historyFile)).toBe(false);

    vi.advanceTimersByTime(300);

    expect(existsSync(historyFile)).toBe(true);
    expect(savedTexts()).toEqual(['hello']);
  });

  it('persists submissions from every screen to disk', async () => {
    const { installHistoryPersistence, inputHistoryStore } = await loadModules();
    teardown = installHistoryPersistence();

    inputHistoryStore.pushDocumentSubmission(createDraftDocument('home feature persists'), {
      currentScreen: 'home',
    });
    inputHistoryStore.pushDocumentSubmission(createDraftDocument('workflow prompt persists'), {
      currentScreen: 'workflow',
    });
    vi.advanceTimersByTime(300);

    expect(savedTexts()).toEqual(['workflow prompt persists', 'home feature persists']);
  });

  it('merges pending submissions with a synced direct history file', async () => {
    seedHistoryFile(JSON.stringify({ version: 1, entries: [createDraftDocument('Earlier')] }));
    const { installHistoryPersistence, inputHistoryStore } = await loadModules();
    teardown = installHistoryPersistence();

    seedHistoryFile(JSON.stringify({ version: 1, entries: [createDraftDocument('Synced')] }));
    inputHistoryStore.pushDocumentSubmission(createDraftDocument('Local'), {
      currentScreen: 'home',
    });
    vi.advanceTimersByTime(300);

    expect(savedTexts()).toEqual(['Local', 'Synced']);
  });

  it('debounces: multiple pushes within 300ms produce a single disk write', async () => {
    const { installHistoryPersistence, inputHistoryStore } = await loadModules();
    teardown = installHistoryPersistence();

    inputHistoryStore.pushDocumentSubmission(createDraftDocument('first'), {
      currentScreen: 'home',
    });
    vi.advanceTimersByTime(100);
    inputHistoryStore.pushDocumentSubmission(createDraftDocument('second'), {
      currentScreen: 'home',
    });
    vi.advanceTimersByTime(100);
    inputHistoryStore.pushDocumentSubmission(createDraftDocument('third'), {
      currentScreen: 'home',
    });
    vi.advanceTimersByTime(300);

    // File holds the most-recent store state (newest-first, deduped).
    expect(savedTexts()).toEqual(['third', 'second', 'first']);
  });

  it('redacts secrets before saving history to disk', async () => {
    const { installHistoryPersistence, inputHistoryStore } = await loadModules();
    teardown = installHistoryPersistence();

    inputHistoryStore.pushDocumentSubmission(createDraftDocument('token sk-abcdefghijklmnopqrst'), {
      currentScreen: 'home',
    });
    teardown();
    teardown = null;

    expect(savedTexts()).toEqual(['token sk-***REDACTED***']);
    expect(readFileSync(historyFile, 'utf-8')).not.toContain('abcdefghijklmnopqrst');
  });

  it('write failures in the timer callback do not throw unhandled errors', async () => {
    const { installHistoryPersistence, inputHistoryStore } = await loadModules();
    teardown = installHistoryPersistence();

    // Pre-create the target path AS a directory so writeSecureFile's
    // writeFileSync fails with EISDIR — a genuine disk error surfaced by the
    // real module, not a mock.
    mkdirSync(historyFile, { recursive: true });

    inputHistoryStore.pushDocumentSubmission(createDraftDocument('hello'), {
      currentScreen: 'home',
    });
    expect(() => vi.advanceTimersByTime(300)).not.toThrow();
  });

  it('teardown flushes pending writes and stops subscribing to further pushes', async () => {
    const { installHistoryPersistence, inputHistoryStore } = await loadModules();
    const stop = installHistoryPersistence();

    inputHistoryStore.pushDocumentSubmission(createDraftDocument('pending'), {
      currentScreen: 'home',
    });
    stop();
    vi.advanceTimersByTime(300);

    expect(savedTexts()).toEqual(['pending']);

    // Further pushes post-teardown do not trigger writes either.
    inputHistoryStore.pushDocumentSubmission(createDraftDocument('after-teardown'), {
      currentScreen: 'home',
    });
    vi.advanceTimersByTime(300);
    expect(savedTexts()).toEqual(['pending']);
  });

  it('reinstalling flushes prior pending writes and replaces subscriptions', async () => {
    const { installHistoryPersistence, inputHistoryStore } = await loadModules();
    const firstStop = installHistoryPersistence();

    inputHistoryStore.pushDocumentSubmission(createDraftDocument('stale pending'), {
      currentScreen: 'home',
    });
    teardown = installHistoryPersistence();
    vi.advanceTimersByTime(300);

    expect(savedTexts()).toEqual(['stale pending']);

    firstStop();
    inputHistoryStore.pushDocumentSubmission(createDraftDocument('active install'), {
      currentScreen: 'home',
    });
    vi.advanceTimersByTime(300);

    expect(savedTexts()).toEqual(['active install', 'stale pending']);
  });

  it('reloads a multiline submission as one exact document and imports legacy lines once', async () => {
    seedHistoryFile('legacy [paste:1f2e3d4c] marker\nolder legacy');
    const multiline = createDraftDocument('  first line\n\n\tindented\nlast line\n');
    const first = await loadModules();
    teardown = first.installHistoryPersistence();

    first.inputHistoryStore.pushDocumentSubmission(multiline, { currentScreen: 'home' });
    teardown();
    teardown = null;

    vi.resetModules();
    const second = await loadModules();
    expect(recallHistory(second)).toEqual([
      multiline,
      createDraftDocument('legacy [paste:1f2e3d4c] marker'),
      createDraftDocument('older legacy'),
    ]);
  });

  it('redacts text parts on disk and stores image metadata without bytes', async () => {
    const imagePath = join(tmpHome, 'sk-abcdefghijklmnopqrst.png');
    writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xde, 0xad, 0xbe, 0xef]));
    const attachment = {
      id: 'img-1',
      kind: 'image' as const,
      path: imagePath,
      mimeType: 'image/png',
      sizeBytes: 8,
    };
    const { installHistoryPersistence, inputHistoryStore } = await loadModules();
    teardown = installHistoryPersistence();

    inputHistoryStore.pushDocumentSubmission(
      {
        version: 1,
        parts: [
          { kind: 'text', text: 'token sk-abcdefghijklmnopqrst\n' },
          { kind: 'image', attachment },
        ],
      },
      { currentScreen: 'home' },
    );
    teardown();
    teardown = null;

    expect(JSON.parse(readFileSync(historyFile, 'utf-8'))).toEqual({
      version: 1,
      entries: [
        {
          version: 1,
          parts: [
            { kind: 'text', text: 'token sk-***REDACTED***\n' },
            { kind: 'image', attachment },
          ],
        },
      ],
    });
  });

  it('keeps a recalled image whose file is gone and fails its next submission', async () => {
    const imagePath = join(tmpHome, 'shot.png');
    writeFileSync(imagePath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    const attachment = {
      id: 'img-1',
      kind: 'image' as const,
      path: realpathSync(imagePath),
      mimeType: 'image/png',
      sizeBytes: 4,
    };
    const recalled: DraftDocument = {
      version: 1,
      parts: [
        { kind: 'text', text: 'look at ' },
        { kind: 'image', attachment },
      ],
    };
    const first = await loadModules();
    teardown = first.installHistoryPersistence();
    first.inputHistoryStore.pushDocumentSubmission(recalled, { currentScreen: 'home' });
    teardown();
    teardown = null;
    rmSync(imagePath);

    vi.resetModules();
    const second = await loadModules();
    teardown = second.installHistoryPersistence();
    const [entry] = second.inputHistoryStore.get().entries;

    expect(entry).toEqual(recalled);
    expect(
      prepareDraftSubmission(entry ?? recalled, { projectDir: tmpHome, supportsImages: true }),
    ).toEqual({ ok: false, reason: 'not-found', imageId: 'img-1', path: attachment.path });
  });

  it.each([
    ['truncated JSON', '{"version":1,"entries":[{"version":1,'],
    ['an invalid entry', '{"version":1,"entries":[{"version":2,"parts":"$(touch pwned)"}]}'],
  ])(
    'recalls the file as text without a read diagnostic when it has %s',
    async (_name, content) => {
      seedHistoryFile(content);
      const runtime = await loadModules();
      const { enableDebugLog, loggedDiagnostics } = await import('#testing/helpers/debug-log.js');
      enableDebugLog(tmpHome);

      expect(recallHistory(runtime).map(draftDocumentText)).toEqual([content]);
      expect(loggedDiagnostics(tmpHome)).toEqual([]);
      expect(readFileSync(historyFile, 'utf-8')).toBe(content);
      expect(existsSync(join(tmpHome, 'pwned'))).toBe(false);
    },
  );
});

it('audit rev-cb2-F4: Up recalls a complete draft from a truncated history envelope', async () => {
  const draft = createDraftDocument('ship the docs');
  const content = JSON.stringify({ entries: [draft], version: 1 }).slice(0, -1);
  seedHistoryFile(content);
  await recallAndSaveHistory(['ship the docs']);
  expect(historyBackups()).toEqual([Buffer.from(content)]);
});
