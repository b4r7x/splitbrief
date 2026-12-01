import { writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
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
  projectDir = createTempDir('composer-paste-ten-markers');
  configStore.__testReset({ projectDir, config: makeConfig() });
});

afterEach(() => {
  unmount?.();
  unmount = undefined;
  resetAllStores();
  cleanupTempDir(projectDir);
});

const block = (name: string) =>
  `${name} line one\n${name} line two\n${name} line three\n${name} line four`;

it('lands a second text paste right after a first one that folded in front of nine folded pastes', async () => {
  const kept = Array.from({ length: 9 }, (_, index) => block(`kept ${index + 1}`));
  const first = block('first');
  const second = block('second');
  const heldRead = Promise.withResolvers<ClipboardImageResult>();
  const sent: string[] = [];
  let reads = 0;
  const ui = renderFeature(
    <TestComposer
      commands={[]}
      currentScreen="home"
      mode="normal"
      hint=""
      homeHint="home hint"
      onSubmit={(submission) => sent.push(submission.message.text)}
      onRuntimeCommand={() => {}}
      readClipboardImage={() => {
        reads += 1;
        return reads === kept.length + 1
          ? heldRead.promise
          : Promise.resolve({ ok: false, reason: 'no-image' });
      }}
    />,
    { cols: 120, rows: 40 },
  );
  unmount = ui.unmount;
  await flushEffects();
  ui.stdin.write('left right ');
  await flushEffects();
  for (const [index, text] of kept.entries()) {
    ui.stdin.write(`\u001b[200~${text}\u001b[201~`);
    await vi.waitFor(() => expect(ui.lastFrame()).toContain(`[Pasted #${index + 1} +4 lines]`));
  }
  // One key steps over each marker, then over `right `.
  for (let index = 0; index < kept.length + 'right '.length; index += 1) {
    ui.stdin.write('\u001b[D');
    await flushEffects();
  }
  ui.stdin.write(`\u001b[200~${first}\u001b[201~`);
  await flushEffects();
  ui.stdin.write(`\u001b[200~${second}\u001b[201~`);
  await flushEffects();
  expect(reads).toBe(kept.length + 1);
  heldRead.resolve({ ok: false, reason: 'no-image' });
  await vi.waitFor(() => expect(ui.lastFrame()).toContain('[Pasted #11 +4 lines]'));

  ui.stdin.write('\r');
  await flushEffects();
  expect(sent).toEqual([`left ${first}${second}right ${kept.join('')}`]);
});

const keptBlocks = (count: number) =>
  Array.from({ length: count }, (_, index) => block(`kept ${index + 1}`)).join('');
const shots = (count: number) =>
  Array.from({ length: count }, (_, index) => `<shot${index + 1}.png>`).join('');
// A terminal that does not bracket a paste sends it as one read, with a carriage return at each
// line break.
const unbracketed =
  'unbracketed line one\runbracketed line two\runbracketed line three\runbracketed line four';

// The box text without spaces and box edges: the box wraps a long draft over several rows.
const squeeze = (text: string) => text.replace(/[\s│]/g, '');

// The composer on Home. The clipboard read number `hold` waits until `release`. A ctrl+V read finds
// the next image file, and the read of a text paste finds no image.
function mountComposer(hold: number) {
  const heldRead = Promise.withResolvers<void>();
  const sent: Array<Extract<DraftSubmission, { ok: true }>> = [];
  let reads = 0;
  let images = 0;
  const ui = renderFeature(
    <TestComposer
      commands={[]}
      currentScreen="home"
      mode="normal"
      hint=""
      homeHint="home hint"
      onSubmit={(submission) => sent.push(submission)}
      onRuntimeCommand={() => {}}
      readClipboardImage={({ matchingText }) => {
        reads += 1;
        let result: ClipboardImageResult = { ok: false, reason: 'no-image' };
        if (matchingText === undefined) {
          images += 1;
          const path = join(projectDir, `shot${images}.png`);
          writeFileSync(path, 'png-bytes');
          result = { ok: true, path };
        }
        return reads === hold ? heldRead.promise.then(() => result) : Promise.resolve(result);
      }}
    />,
    { cols: 120, rows: 40 },
  );
  unmount = ui.unmount;
  const seen = (text: string) =>
    vi.waitFor(() => expect(squeeze(ui.lastFrame() ?? '')).toContain(squeeze(text)));
  return {
    write: (text: string) => ui.stdin.write(text),
    seen,
    reads: () => reads,
    release: () => heldRead.resolve(),
    keys: async (key: string, count: number) => {
      for (let index = 0; index < count; index += 1) {
        ui.stdin.write(key);
        await flushEffects();
      }
    },
    pasteKept: async (count: number) => {
      for (let index = 1; index <= count; index += 1) {
        ui.stdin.write(`\u001b[200~${block(`kept ${index}`)}\u001b[201~`);
        await seen(`[Pasted #${index} +4 lines]`);
      }
    },
    // The sent draft: each text part as it is, each image as `<file name>`.
    send: async () => {
      ui.stdin.write('\r');
      await flushEffects();
      return sent.map((submission) =>
        submission.document.parts
          .map((part) => (part.kind === 'text' ? part.text : `<${basename(part.attachment.path)}>`))
          .join(''),
      );
    },
  };
}

it('lands a second waiting paste in its place behind the label that the first paste makes longer', async () => {
  const box = mountComposer(10);
  await flushEffects();
  box.write('left right ');
  await flushEffects();
  await box.pasteKept(9);
  box.write(' end');
  await flushEffects();
  const steps = ' end'.length + 9 + 'right '.length;
  await box.keys('\u001b[D', steps);
  box.write(`\u001b[200~${block('first')}\u001b[201~`);
  await flushEffects();
  expect(box.reads()).toBe(10);
  // The second paste waits at the end, behind `[Pasted #9 +4 lines]`, which turns into #10.
  await box.keys('\u001b[C', steps);
  box.write('\u001b[200~XYZ\u001b[201~');
  await flushEffects();
  box.release();
  await box.seen('[Pasted #10 +4 lines]');
  await box.seen('XYZ');

  expect(await box.send()).toEqual([`left ${block('first')}right ${keptBlocks(9)} endXYZ`]);
});

it('keeps a waiting ctrl+V image in its place when four lines pasted unbracketed in front of it fold in front of nine folded pastes', async () => {
  const box = mountComposer(10);
  await flushEffects();
  box.write('left right ');
  await flushEffects();
  await box.pasteKept(9);
  await box.keys('\u001b[D', 9 + 'right '.length);
  box.write('\u0016');
  await flushEffects();
  expect(box.reads()).toBe(10);
  await box.keys('\u001b[D', 1);
  box.write(unbracketed);
  await box.seen('left[Pasted #1 +4 lines]');
  box.release();
  await box.seen('[image #1]');

  expect(await box.send()).toEqual([
    `left${unbracketed.replaceAll('\r', '\n')} <shot1.png>right ${keptBlocks(9)}`,
  ]);
});

// `left right ` with nine images and ` end` after it. A ctrl+V image waits at `left |right `, and
// the caret goes back to the end of the draft.
async function imageWaitsInFrontOfNineImages() {
  const box = mountComposer(10);
  await flushEffects();
  box.write('left right ');
  await flushEffects();
  for (let index = 1; index <= 9; index += 1) {
    box.write('\u0016');
    await box.seen(`[image #${index}]`);
  }
  box.write(' end');
  await flushEffects();
  const steps = ' end'.length + 9 + 'right '.length;
  await box.keys('\u001b[D', steps);
  box.write('\u0016');
  await flushEffects();
  expect(box.reads()).toBe(10);
  await box.keys('\u001b[C', steps);
  return box;
}

it('lands a waiting text paste at the end of the draft when an image lands in front of nine images', async () => {
  const box = await imageWaitsInFrontOfNineImages();
  box.write('\u001b[200~XYZ\u001b[201~');
  await flushEffects();
  box.release();
  await box.seen('[image #10]');
  await box.seen('XYZ');

  expect(await box.send()).toEqual([`left <shot10.png>right ${shots(9)} endXYZ`]);
});

it('keeps the caret at the end of the draft when an image lands in front of nine images', async () => {
  const box = await imageWaitsInFrontOfNineImages();
  box.release();
  await box.seen('[image #10]');
  box.write('Q');
  await flushEffects();

  expect(await box.send()).toEqual([`left <shot10.png>right ${shots(9)} endQ`]);
});

// Nine folded pastes behind `right `. Four lines are pasted at `left |right `, then a key is typed.
async function typeAfterPasteInFrontOfNine(paste: string) {
  const box = mountComposer(0);
  await flushEffects();
  box.write('left right ');
  await flushEffects();
  await box.pasteKept(9);
  await box.keys('\u001b[D', 9 + 'right '.length);
  box.write(paste);
  await box.seen('[Pasted #10 +4 lines]');
  box.write('X');
  await flushEffects();
  return box.send();
}

it('puts the caret right after a bracketed paste of four lines in front of nine folded pastes', async () => {
  const pasted = block('first');
  expect(await typeAfterPasteInFrontOfNine(`\u001b[200~${pasted}\u001b[201~`)).toEqual([
    `left ${pasted}Xright ${keptBlocks(9)}`,
  ]);
});

it('puts the caret right after an unbracketed paste of four lines in front of nine folded pastes', async () => {
  expect(await typeAfterPasteInFrontOfNine(unbracketed)).toEqual([
    `left ${unbracketed.replaceAll('\r', '\n')}Xright ${keptBlocks(9)}`,
  ]);
});
