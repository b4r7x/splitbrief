import { realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { makeConfig } from '#testing/helpers/factories/config.js';
import { flushEffects, renderFeature } from '#testing/helpers/ink.js';
import { resetAllStores } from '#testing/helpers/stores.js';
import { TestComposer } from '#testing/helpers/composer.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import type { ClipboardImageResult } from '../../core/attachments/clipboard-image.js';
import type { DraftSubmission } from '../../core/composer/submission.js';
import { configStore } from '../../stores/project/config.js';
import { terminalSizeStore } from '../../stores/ui/terminal-size.js';

// The composer lists the project files with a git child. Each test deletes its project folder at
// the end, and a git child that reads its working folder after that scans the whole temp folder.
vi.mock('../../lib/git/files.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../lib/git/files.js')>()),
  listTrackedAndUntrackedFiles: async () => null,
}));

let projectDir = '';
let unmount: (() => void) | undefined;

beforeEach(() => {
  resetAllStores();
  terminalSizeStore.__testReset({ cols: 120, rows: 40 });
  projectDir = createTempDir('composer-queued-paste');
  configStore.__testReset({ projectDir, config: makeConfig() });
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  resetAllStores();
  cleanupTempDir(projectDir);
});

const first = 'first line one\nfirst line two\nfirst line three\nfirst line four';
const second = 'second line one\nsecond line two\nsecond line three\nsecond line four';

// The first clipboard read holds until the test resolves it. The box holds `left <tail>`, with
// the caret in front of the tail.
async function mountBefore(tail: string) {
  const firstRead = Promise.withResolvers<ClipboardImageResult>();
  const sent: Array<Extract<DraftSubmission, { ok: true }>> = [];
  let reads = 0;
  const ui = renderFeature(
    <TestComposer
      commands={[]}
      currentScreen="home"
      mode="normal"
      hint=""
      homeHint="home hint"
      onSubmit={(submission) => sent.push(submission)}
      onRuntimeCommand={() => {}}
      readClipboardImage={() => {
        reads += 1;
        return reads === 1 ? firstRead.promise : Promise.resolve({ ok: false, reason: 'no-image' });
      }}
    />,
    { cols: 120, rows: 40 },
  );
  unmount = ui.unmount;
  await flushEffects();
  ui.stdin.write(`left ${tail}`);
  await flushEffects();
  for (let index = 0; index < tail.length; index += 1) {
    ui.stdin.write('\u001b[D');
    await flushEffects();
  }
  return { ui, sent, firstRead };
}

async function pasteTwiceBefore(tail: string): Promise<string[]> {
  const { ui, sent, firstRead } = await mountBefore(tail);
  ui.stdin.write(`\u001b[200~${first}\u001b[201~`);
  await flushEffects();
  ui.stdin.write(`\u001b[200~${second}\u001b[201~`);
  await flushEffects();
  firstRead.resolve({ ok: false, reason: 'no-image' });
  await vi.waitFor(() => expect(ui.lastFrame()).toContain('[Pasted #2 +4 lines]'));

  ui.stdin.write('\r');
  await flushEffects();
  return sent.map((submission) => submission.message.text);
}

it('lands a second text paste right after a first one that folded, when both waited on the clipboard', async () => {
  expect(await pasteTwiceBefore('right')).toEqual([`left ${first}${second}right`]);
});

it('lands a second text paste right after a first one that folded, not inside the longer text after it', async () => {
  const tail = 'right after the caret the sentence keeps on going here';
  expect(await pasteTwiceBefore(tail)).toEqual([`left ${first}${second}${tail}`]);
});

it('keeps a waiting ctrl+V image in its place when four lines are pasted unbracketed before it', async () => {
  const image = join(projectDir, 'shot.png');
  writeFileSync(image, 'png-bytes');
  // A terminal that does not bracket a paste sends it as one read, with a carriage return at each
  // line break. A read of 64 characters or more is a paste, not typed keys.
  const unbracketed =
    'unbracketed line one\runbracketed line two\runbracketed line three\runbracketed line four';
  const { ui, sent, firstRead } = await mountBefore('right');
  ui.stdin.write('\u0016');
  await flushEffects();
  ui.stdin.write('\u001b[D');
  await flushEffects();
  ui.stdin.write(unbracketed);
  await vi.waitFor(() => expect(ui.lastFrame()).toContain('left[Pasted #1 +4 lines]'));
  firstRead.resolve({ ok: true, path: image });
  await vi.waitFor(() => expect(ui.lastFrame()).toContain('[image #1]'));

  ui.stdin.write('\r');
  await flushEffects();
  expect(sent.map((submission) => submission.document.parts)).toEqual([
    [
      { kind: 'text', text: `left${unbracketed.replaceAll('\r', '\n')} ` },
      { kind: 'image', attachment: expect.objectContaining({ path: realpathSync(image) }) },
      { kind: 'text', text: 'right' },
    ],
  ]);
});
