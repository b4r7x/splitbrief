import { Box, Text, useInput, useStdout } from 'ink';
import { useEffect, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getActiveFilteredStdin,
  setActiveFilteredStdin,
} from '../../src/lib/terminal/filtered-stdin/active.js';
import type { FilteredStdin } from '../../src/lib/terminal/filtered-stdin/types.js';
import { stripAnsiStyles } from './ansi.js';
import { flushEffects, renderFeature, type RenderViewport } from './ink.js';

const WIDE_VIEWPORT: RenderViewport = { cols: 120, rows: 40 };

const mountedHarnesses: { unmount: () => void }[] = [];

const VIEWPORTS: readonly RenderViewport[] = [
  { cols: 120, rows: 40 },
  { cols: 80, rows: 24 },
  { cols: 60, rows: 18 },
];

afterEach(() => {
  for (const harness of mountedHarnesses) {
    harness.unmount();
  }
  mountedHarnesses.length = 0;
  setActiveFilteredStdin(undefined);
});

describe('renderFeature viewport', () => {
  it('lays out at the declared viewport width', async () => {
    const ui = renderFeature(<WidthRow />, WIDE_VIEWPORT);
    mountedHarnesses.push(ui);
    await flushEffects();

    expect(lineWidth(ui.lastFrame())).toBe(WIDE_VIEWPORT.cols);
  });

  it('lays out at the 100-column default when no viewport is passed', async () => {
    const ui = renderFeature(<WidthRow />);
    mountedHarnesses.push(ui);
    await flushEffects();

    expect(lineWidth(ui.lastFrame())).toBe(100);
  });

  it('delivers bytes written to the returned stdin to a mounted input handler', async () => {
    const ui = renderFeature(<InputEcho />);
    mountedHarnesses.push(ui);
    await flushEffects();

    ui.stdin.write('a');
    await flushEffects();

    expect(ui.lastFrame()).toContain('a');
  });

  it('exposes every frame in order and writes nothing after unmount', async () => {
    const ui = renderFeature(<InputEcho />);
    mountedHarnesses.push(ui);
    await flushEffects();

    const initialFrameCount = ui.frames.length;
    expect(initialFrameCount).toBeGreaterThan(0);

    ui.stdin.write('1');
    await flushEffects();
    ui.stdin.write('2');
    await flushEffects();

    expect(ui.frames.length).toBeGreaterThan(initialFrameCount);
    expect(ui.lastFrame()).toBe(ui.frames[ui.frames.length - 1]);
    expect(ui.lastFrame()).toContain('2');

    ui.unmount();
    const frameCountAfterUnmount = ui.frames.length;
    await flushEffects();
    expect(ui.frames.length).toBe(frameCountAfterUnmount);
  });
});

describe('renderFeature input bridge lifecycle', () => {
  it.each(VIEWPORTS)('captures at $cols x $rows without retaining state', (viewport) => {
    const stdoutWriteBefore = process.stdout.write;
    expect(getActiveFilteredStdin()).toBeUndefined();

    const harness = renderFeature(<ViewportProbe />, viewport);
    expect(getActiveFilteredStdin()).toBe(harness.filtered);
    expect(harness.lastFrame()).toContain(`${viewport.cols}x${viewport.rows}`);

    harness.unmount();
    harness.unmount();
    expect(getActiveFilteredStdin()).toBeUndefined();
    expect(process.stdout.write).toBe(stdoutWriteBefore);
  });

  it('restores the exact stdout writer and prior active filter when render setup throws', () => {
    const stdoutWriteBefore = process.stdout.write;
    const priorActive = createSentinelFilteredStdin();
    setActiveFilteredStdin(priorActive);

    expect(() =>
      renderFeature(<ViewportProbe />, VIEWPORTS[1], {
        render: () => {
          throw new Error('forced render setup failure');
        },
      }),
    ).toThrow('forced render setup failure');
    expect(process.stdout.write).toBe(stdoutWriteBefore);
    expect(getActiveFilteredStdin()).toBe(priorActive);
  });
});

describe('renderFeature input bridge terminal', () => {
  it('waits for held input to finish without polling the event loop', async () => {
    const seen: string[] = [];
    const harness = renderFeature(<KeyProbe seen={seen} />);
    try {
      await flushEffects();
      harness.stdin.write('\x1b[A\x1b[B');
      expect(seen).toHaveLength(1);

      const immediate = vi.spyOn(globalThis, 'setImmediate');
      const settled = flushEffects();
      const polls = immediate.mock.calls.length;
      immediate.mockRestore();
      await settled;

      expect(polls).toBe(0);
      expect(seen).toHaveLength(2);
    } finally {
      harness.unmount();
    }
  });

  it.each([
    { terminal: 'answers that it brackets a paste', dependencies: {}, keys: ['ok', '⏎'] },
    { terminal: 'gives no answer', dependencies: { terminalAnswers: false }, keys: ['ok\r'] },
  ])(
    'gives text and Enter of one read to the app as a terminal that $terminal does',
    async ({ dependencies, keys }) => {
      const seen: string[] = [];
      const harness = renderFeature(<KeyProbe seen={seen} />, VIEWPORTS[1], dependencies);
      try {
        await flushEffects();
        harness.stdin.write('ok\r');
        await flushEffects();
        expect(seen).toEqual(keys);
      } finally {
        harness.unmount();
      }
    },
  );
});

describe('renderFeature key after a frame', () => {
  it('gives a key the handler of the render that the key before it caused', async () => {
    const seen: string[] = [];
    const ui = renderFeature(<KeyModeProbe seen={seen} />);
    try {
      await flushEffects();
      ui.stdin.write('m');
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('mode b'));
      ui.stdin.write('x');
      await flushEffects();
      expect(seen).toEqual(['a:m', 'b:x']);
    } finally {
      ui.unmount();
    }
  });

  it('gives a key the handler of a frame that no key caused', async () => {
    const seen: string[] = [];
    const ui = renderFeature(<TimerModeProbe seen={seen} />);
    try {
      await vi.waitFor(() => expect(ui.lastFrame()).toContain('mode b'));
      ui.stdin.write('x');
      await flushEffects();
      expect(seen).toEqual(['b:x']);
    } finally {
      ui.unmount();
    }
  });
});

// Each render of the probes takes 60 ms, as on a busy machine.
function busyRender(): void {
  const busyUntil = Date.now() + 60;
  while (Date.now() < busyUntil) {}
}

// The key m changes the mode.
function KeyModeProbe({ seen }: { seen: string[] }) {
  const [mode, setMode] = useState('a');
  busyRender();
  useInput((input) => {
    seen.push(`${mode}:${input}`);
    if (input === 'm') setMode('b');
  });
  return <Text>{`mode ${mode}`}</Text>;
}

// A timer changes the mode after the mount.
function TimerModeProbe({ seen }: { seen: string[] }) {
  const [mode, setMode] = useState('a');
  useEffect(() => {
    const timer = setTimeout(() => setMode('b'), 10);
    return () => clearTimeout(timer);
  }, []);
  busyRender();
  useInput((input) => {
    seen.push(`${mode}:${input}`);
  });
  return <Text>{`mode ${mode}`}</Text>;
}

function KeyProbe({ seen }: { seen: string[] }) {
  useInput((input, key) => {
    seen.push(key.return ? '⏎' : input);
  });
  return <Text>keys</Text>;
}

function ViewportProbe() {
  const { stdout } = useStdout();
  return <Text>{`${stdout.columns}x${stdout.rows}`}</Text>;
}

function createSentinelFilteredStdin(): FilteredStdin {
  return {
    stdin: process.stdin,
    activate: () => {},
    onMouse: () => () => {},
    isPasteActive: () => false,
    holdInput: () => () => {},
    disable: () => {},
  };
}

function WidthRow() {
  return (
    <Box flexDirection="row">
      <Box width={80} borderStyle="round" />
      <Box width={40} flexShrink={0} borderStyle="round" />
    </Box>
  );
}

function InputEcho() {
  const [input, setInput] = useState('');
  useInput((chunk) => setInput((previous) => previous + chunk));
  return <Text>{input}</Text>;
}

function lineWidth(frame: string): number {
  return stripAnsiStyles(frame).split('\n')[0]?.length ?? 0;
}
