import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { appendEngineEvent } from '#testing/helpers/session-log.js';
import { saveState } from '#testing/helpers/state-ops.js';
import type { SessionRef } from '../../../src/core/types/session-ref.js';
import { PROMPT_TYPEAHEAD_GRACE_MS } from '../../../src/lib/terminal/typeahead-grace.js';
import { makeImplementerGenerate } from '#testing/helpers/events/implementer.js';
import { makeWorkflowState } from '#testing/helpers/factories/workflow-state.js';
import { mountShowDiffEditor } from '#testing/helpers/show-diff-editor.js';
import { PTY_SUBMIT_INPUT } from '../../integration/cli/pty/contract.js';

const SHIFT_UP = '\x1b[1;2A';
const SHIFT_DOWN = '\x1b[1;2B';

function seedTranscript(ref: SessionRef, name: string) {
  for (let index = 0; index < 40; index += 1) {
    appendEngineEvent(ref, {
      type: 'user_message',
      phase: 'implementing',
      ts: 1_000 + index,
      text: `${name} replay message ${index + 1}`,
    });
  }
  appendEngineEvent(
    ref,
    makeImplementerGenerate({ ts: 1_040, file: `${name}-tail.ts`, diff: `+ ${name} diff details` }),
  );
}

it('opens another saved run at its tail with its own collapsed diffs', async () => {
  const fixture = await mountShowDiffEditor({
    editor: 'cursor',
    exitCode: 0,
    fullscreen: true,
    viewport: { cols: 100, rows: 30 },
  });
  const { child, projectDir, sessionId, frames, waitForText } = fixture;
  const openSessions = async (count: number) => {
    child.write('/sessions');
    await waitForText('Browse past sessions');
    child.write(PTY_SUBMIT_INPUT);
    await waitForText(`Sessions · ${count}`);
  };

  try {
    seedTranscript({ projectDir, sessionId }, 'first');
    await waitForText('Describe your feature');
    await openSessions(1);
    child.write(PTY_SUBMIT_INPUT);
    await waitForText('Ready to apply');
    await waitForText('first-tail.ts');
    child.write('\x04');
    await waitForText('first diff details');
    child.write('\x1b[H');
    await waitForText('first replay message 1');

    const next = { projectDir, sessionId: '2026-10-14-saved-second' };
    saveState(
      next,
      makeWorkflowState({
        feature: 'Saved second run',
        phase: 'final-review',
        interruptedStep: {
          step: { kind: 'review', cycle: 0 },
          source: 'user',
          cut: 'mid-step',
          at: '2026-10-14T00:00:00.000Z',
        },
      }),
    );
    seedTranscript(next, 'second');
    appendEngineEvent(next, {
      type: 'user_message',
      phase: 'final-review',
      ts: 1_041,
      text: 'Second run final transcript line',
    });
    await openSessions(2);
    child.write('saved second');
    await waitForText('saved second');
    const firstFrame = frames.length;
    child.write(PTY_SUBMIT_INPUT);
    await waitForText('Stopped at the review');

    const frame = frames.slice(firstFrame).find((shown) => shown.includes('Stopped at the review'));
    expect(frame).toBeDefined();
    expect.soft(frame).toContain('Second run final transcript line');
    expect.soft(frame).toMatch(/second-tail\.ts .*ctrl\+d/u);
    expect.soft(frame).not.toContain('second diff details');
    expect.soft(frame).not.toMatch(/lines? below|↓ \d+ new events?/u);
  } finally {
    await fixture.unmount();
  }
});

it('shift+up/down scrolls a ready run without moving the Apply / Show diff / Discard cursor', async () => {
  const fixture = await mountShowDiffEditor({
    editor: 'cursor',
    exitCode: 0,
    fullscreen: true,
    viewport: { cols: 100, rows: 30 },
  });
  const { child, screen, rawIo, statePath, before, projectDir } = fixture;
  try {
    await fixture.waitForText('Describe your feature');
    child.write('/sessions');
    await fixture.waitForText('/sessions');
    await delay(PROMPT_TYPEAHEAD_GRACE_MS);
    child.write('\r');
    await fixture.waitForText('Sessions · 1');
    await delay(PROMPT_TYPEAHEAD_GRACE_MS);
    child.write('\r');
    await fixture.waitForText('Ready to apply');
    // Net two rows up: had a shift press moved the 3-row cursor, ↓ ⏎ would land on Discard.
    for (const key of [SHIFT_UP, SHIFT_UP, SHIFT_DOWN, SHIFT_UP]) {
      child.write(key);
      await delay(50);
    }
    child.write('\x1b[B');
    await delay(PROMPT_TYPEAHEAD_GRACE_MS);
    child.write('\r');
    await fixture.waitForRedraw();
    await vi.waitFor(() => {
      expect(fixture.editorStarted(), rawIo()).toBe(true);
      expect(screen()).toContain('run.patch open in cursor.');
    });
    expect(readFileSync(statePath, 'utf8')).toBe(before);
    expect(readFileSync(join(projectDir, 'greeting.txt'), 'utf8')).toBe('hello\n');
    fixture.quit();
    await vi.waitFor(() => expect(screen()).toContain('Ready to apply'));
    expect(screen()).not.toContain('Discarded');
    expect(readFileSync(statePath, 'utf8')).toBe(before);
  } finally {
    await fixture.unmount();
  }
});

it('keys, wheel and stage click follow the visible frame after resize', async () => {
  const fixture = await mountShowDiffEditor({
    editor: 'cursor',
    exitCode: 0,
    fullscreen: true,
    viewport: { cols: 120, rows: 30 },
  });
  const { child, terminal, screen, waitForText, projectDir, sessionId } = fixture;
  try {
    seedTranscript({ projectDir, sessionId }, 'resized');
    await waitForText('Describe your feature');
    child.write('/sessions');
    await waitForText('Browse past sessions');
    child.write(PTY_SUBMIT_INPUT);
    await waitForText('Sessions · 1');
    child.write(PTY_SUBMIT_INPUT);
    await waitForText('resized-tail.ts');

    const tailOffset = () => {
      const frame = screen();
      expect(frame).toContain('resized-tail.ts');
      const offset = Number(frame.match(/(\d+) lines above/u)?.[1]);
      expect(offset, frame).toBeGreaterThan(0);
      return offset;
    };
    const initialAbove = await vi.waitFor(tailOffset);
    const resizedOffset = () => {
      const offset = tailOffset();
      expect(offset).toBeGreaterThan(initialAbove);
      return offset;
    };
    terminal.resize(100, 20);
    if (!('resize' in child) || typeof child.resize !== 'function') {
      throw new Error('Expected a resizable PTY');
    }
    child.resize(100, 20);
    await vi.waitFor(resizedOffset);
    child.write('\x1b[H');
    await waitForText('resized replay message 1');
    child.write('\x1b[F');
    await waitForText('resized-tail.ts');

    const before = await vi.waitFor(resizedOffset);
    child.write('\x1b[<64;2;5M\x1b[<64;2;5M');
    await waitForText(`${before - 2} lines above`);

    child.write('/scroll top');
    await waitForText('/scroll top');
    child.write(PTY_SUBMIT_INPUT);
    await waitForText('resized replay message 1');
  } finally {
    await fixture.unmount();
  }
});
