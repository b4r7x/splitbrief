import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import type { FilteredStdinOptions, MouseEvent } from './types.js';
import { createFilteredStdin } from './create.js';
import { terminalSequences } from '../control.js';

function x10MouseSequence(button: number, x: number, y: number): string {
  return `\u001b[M${String.fromCharCode(button + 32)}${String.fromCharCode(x + 32)}${String.fromCharCode(y + 32)}`;
}

function x10MouseBytes(button: number, x: number, y: number): Buffer {
  return Buffer.from([0x1b, 0x5b, 0x4d, button + 32, x + 32, y + 32]);
}

function makeFakeStdin(): NodeJS.ReadStream {
  const pt = new PassThrough();
  Object.assign(pt, {
    isTTY: false,
    isRaw: false,
    setRawMode: () => pt,
    ref: () => pt,
    unref: () => pt,
  });
  return pt as unknown as NodeJS.ReadStream;
}

async function readFiltered(
  stream: NodeJS.ReadStream,
  bytes: number,
  timeoutMs = 200,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      if (buf.length >= bytes) {
        stream.off('data', onData);
        resolve(buf);
      }
    };
    stream.on('data', onData);
    setTimeout(() => {
      stream.off('data', onData);
      resolve(buf);
    }, timeoutMs);
    stream.on('error', reject);
  });
}

// The reply of a terminal that has bracketed paste on, to the query that the bridge sends.
const REPLY_YES = '\x1b[?2004;1$y';

// Ink reads the filtered stream on each `readable` event and parses one read as one key unless
// an ESC starts the next one, so each read here is one key as Ink sees it. Each chunk is one
// terminal read.
function readKeys(chunks: readonly string[], options?: FilteredStdinOptions): string[] {
  const source = makeFakeStdin();
  const filtered = createFilteredStdin(source, options);
  filtered.stdin.setEncoding('utf8');
  const reads: string[] = [];
  filtered.stdin.on('readable', () => {
    let read: string | null = filtered.stdin.read();
    while (read !== null) {
      reads.push(read);
      read = filtered.stdin.read();
    }
  });
  for (const chunk of chunks) source.emit('data', Buffer.from(chunk));
  filtered.disable();
  return reads;
}

describe('createFilteredStdin input filtering', () => {
  let originalWrite: typeof process.stdout.write;
  let written: string[];

  beforeEach(() => {
    vi.stubEnv('TERM_PROGRAM', undefined);
    originalWrite = process.stdout.write.bind(process.stdout);
    written = [];
    process.stdout.write = ((chunk: string) => {
      written.push(chunk);
      return true;
    }) as typeof process.stdout.write;
  });

  afterEach(() => {
    process.stdout.write = originalWrite;
    vi.unstubAllEnvs();
  });

  it('reassembles a wheel event when the escape sequence is split across two chunks', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });

    fakeStdin.emit('data', Buffer.from('hello\u001b[<64;10'));
    fakeStdin.emit('data', Buffer.from(';20Mworld'));

    const clean = await readFiltered(filtered.stdin, 'helloworld'.length);

    expect(clean).toBe('helloworld');
    expect(events).toEqual([
      { type: 'wheel-up', x: 10, y: 20, button: 64, shift: false, meta: false, ctrl: false },
    ]);

    filtered.disable();
  });

  it('can be created without activating terminal input modes until requested', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin, { activate: false });

    fakeStdin.emit('data', Buffer.from('before'));
    expect(await readFiltered(filtered.stdin, 'before'.length, 20)).toBe('');
    expect(written).not.toContain(terminalSequences.enableButtonEventMouse);

    filtered.activate();
    fakeStdin.emit('data', Buffer.from('after'));

    expect(await readFiltered(filtered.stdin, 'after'.length)).toBe('after');
    expect(written).toContain(terminalSequences.enableButtonEventMouse);

    filtered.disable();
  });

  it('resumes explicitly paused input when activated', async () => {
    const input = new PassThrough();
    Object.assign(input, {
      isTTY: false,
      isRaw: false,
      setRawMode: () => input,
      ref: () => input,
      unref: () => input,
    });
    input.pause();
    const filtered = createFilteredStdin(input as unknown as NodeJS.ReadStream, {
      activate: false,
    });
    try {
      const received = readFiltered(filtered.stdin, 1);
      filtered.activate();
      input.write('x');

      expect(await received).toBe('x');
    } finally {
      filtered.disable();
      input.destroy();
    }
  });

  it('delivers complete copy keys to the input filter while keeping paste and mouse separate', async () => {
    const fakeStdin = makeFakeStdin();
    const inputs: string[] = [];
    const ordering: string[] = [];
    const mouse: MouseEvent[] = [];
    const filtered = createFilteredStdin(fakeStdin, {
      filterInput: (text) => {
        inputs.push(text);
        return text === '\u001b[99;9u' ? '' : text;
      },
      onPaste: () => ordering.push('clear selection'),
      handleMouse: (event, dispatch) => {
        if (event.type.startsWith('wheel')) dispatch(event);
      },
    });
    filtered.stdin.on('paste', (text: string) => ordering.push(text));
    filtered.onMouse((event) => {
      mouse.push(event);
    });
    const clean = readFiltered(filtered.stdin, 'ab\u001bOA'.length);

    fakeStdin.emit('data', Buffer.from('a\u001b[99;'));
    fakeStdin.emit('data', Buffer.from('9u\u001b[<0;2;3M\u001b[<64;2;3Mb\u001bO'));
    fakeStdin.emit('data', Buffer.from('A\u001b[200~pasted\u001b[201~'));

    expect(await clean).toBe('ab\u001bOA');
    expect(inputs).toEqual(['a', '\u001b[99;9u', 'b', '\u001bOA']);
    expect(ordering).toEqual(['clear selection', 'pasted']);
    expect(mouse.map((event) => event.type)).toEqual(['wheel-up']);
    filtered.disable();
  });

  it('emits a complete wheel event that arrives in a single chunk without buffering', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });

    fakeStdin.emit('data', Buffer.from('a\u001b[<65;1;1Mb'));

    const clean = await readFiltered(filtered.stdin, 'ab'.length);

    expect(clean).toBe('ab');
    expect(events).toEqual([
      { type: 'wheel-down', x: 1, y: 1, button: 65, shift: false, meta: false, ctrl: false },
    ]);

    filtered.disable();
  });

  it('parses raw X10 mouse bytes before UTF-8 decoding and keeps trailing text', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });

    fakeStdin.emit(
      'data',
      Buffer.concat([Buffer.from('left'), x10MouseBytes(64, 100, 20), Buffer.from('tail')]),
    );

    const clean = await readFiltered(filtered.stdin, 'lefttail'.length);

    expect(clean).toBe('lefttail');
    expect(events).toEqual([
      { type: 'wheel-up', x: 100, y: 20, button: 64, shift: false, meta: false, ctrl: false },
    ]);

    filtered.disable();
  });

  it('reassembles a multibyte UTF-8 character split across two raw chunks', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);

    // '😀' is U+1F600, four UTF-8 bytes. Splitting it mid-sequence must not produce
    // replacement characters: the StringDecoder buffers the leading bytes until the rest lands.
    const emoji = Buffer.from('😀', 'utf8');
    const cleanPromise = readFiltered(filtered.stdin, '😀'.length);
    fakeStdin.emit('data', emoji.subarray(0, 2));
    fakeStdin.emit('data', emoji.subarray(2));

    await expect(cleanPromise).resolves.toBe('😀');

    filtered.disable();
  });

  it('passes plain text chunks through when no escape sequence is present', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });

    fakeStdin.emit('data', Buffer.from('hello world'));

    const clean = await readFiltered(filtered.stdin, 'hello world'.length);

    expect(clean).toBe('hello world');
    expect(events).toEqual([]);

    filtered.disable();
  });

  it('strips click reports from filtered stdin and surfaces them as press events', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });

    fakeStdin.emit('data', Buffer.from('a\u001b[<0;3;4Mb\u001b[<2;5;6Mc'));

    const clean = await readFiltered(filtered.stdin, 'abc'.length);

    expect(clean).toBe('abc');
    expect(events).toEqual([
      { type: 'press', x: 3, y: 4, button: 0, shift: false, meta: false, ctrl: false },
      { type: 'press', x: 5, y: 6, button: 2, shift: false, meta: false, ctrl: false },
    ]);

    filtered.disable();
  });

  it('surfaces a raw X10 button-3 report as a release event', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });

    fakeStdin.emit(
      'data',
      Buffer.concat([Buffer.from('a'), x10MouseBytes(3, 5, 6), Buffer.from('b')]),
    );

    const clean = await readFiltered(filtered.stdin, 'ab'.length);

    expect(clean).toBe('ab');
    expect(events).toEqual([
      { type: 'release', x: 5, y: 6, button: 3, shift: false, meta: false, ctrl: false },
    ]);

    filtered.disable();
  });

  it('delivers multiple consecutive wheel events from a single chunk in order', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });

    fakeStdin.emit('data', Buffer.from('\u001b[<64;1;1M\u001b[<65;2;2Mtail'));

    const clean = await readFiltered(filtered.stdin, 'tail'.length);

    expect(clean).toBe('tail');
    expect(events.map((e) => e.type)).toEqual(['wheel-up', 'wheel-down']);
    expect(events[0]).toMatchObject({ x: 1, y: 1 });
    expect(events[1]).toMatchObject({ x: 2, y: 2 });

    filtered.disable();
  });

  it('withholds a partial escape sequence at the very end of a chunk until completion', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    const collected: string[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from('prefix\u001b[<64;'));
    // After the first chunk: 'prefix' is visible, escape tail held back — no event yet.
    await new Promise((r) => setTimeout(r, 10));
    expect(collected.join('')).toBe('prefix');
    expect(events).toEqual([]);

    fakeStdin.emit('data', Buffer.from('5;6Mdone'));
    await new Promise((r) => setTimeout(r, 10));

    expect(collected.join('')).toBe('prefixdone');
    expect(events).toEqual([
      { type: 'wheel-up', x: 5, y: 6, button: 64, shift: false, meta: false, ctrl: false },
    ]);

    filtered.disable();
  });

  it('reassembles a non-wheel click report split across chunks into one press event', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });

    const cleanPromise = readFiltered(filtered.stdin, 'leftright'.length);
    fakeStdin.emit('data', Buffer.from('left\u001b[<0;5'));
    fakeStdin.emit('data', Buffer.from(';6Mright'));

    await expect(cleanPromise).resolves.toBe('leftright');
    expect(events).toEqual([
      { type: 'press', x: 5, y: 6, button: 0, shift: false, meta: false, ctrl: false },
    ]);

    filtered.disable();
  });

  it('holds a lone trailing ESC briefly, then flushes it as a real Escape keypress', async () => {
    // A trailing ESC may head a split paste marker, so the preceding content flushes now and
    // the ESC is held one chunk. With no continuation it flushes after a short delay so a real
    // Escape keypress still reaches the consumer rather than freezing the key.
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const collected: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from('left\u001b'));
    await new Promise((r) => setTimeout(r, 80));
    expect(collected.join('')).toBe('left\u001b');

    filtered.disable();
  });

  it('holds a longer marker-prefix briefly, then flushes the whole remainder as one chunk', async () => {
    // `\u001b[2` is a paste-marker prefix the mouse layer does not catch (no `<`), so the paste
    // layer holds it for one chunk in case `[200~`/`[201~` is split. With no continuation the
    // entire held remainder must flush as its own chunk rather than being withheld forever and
    // later merged into the next keypress.
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const chunks: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from('left\u001b[2'));
    await new Promise((r) => setTimeout(r, 45));

    expect(chunks.join('')).toBe('left\u001b[2');
    expect(chunks).toContain('\u001b[2');

    filtered.disable();
  });

  it('does not merge a flushed held prefix with a later unrelated keypress', async () => {
    // The flush timer must emit the held prefix on its own so a later unrelated key stays
    // separate rather than merging into a corrupted sequence.
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const chunks: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from('\u001b[2'));
    await new Promise((r) => setTimeout(r, 45));
    fakeStdin.emit('data', Buffer.from('x'));
    await new Promise((r) => setTimeout(r, 10));

    expect(chunks.join('')).toBe('\u001b[2x');
    expect(chunks).not.toContain('\u001b[2x');

    filtered.disable();
  });

  it('flushes an incomplete ESC[ prefix after the held-prefix delay', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const chunks: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from('left\u001b['));
    await new Promise((r) => setTimeout(r, 45));

    expect(chunks.join('')).toBe('left\u001b[');

    filtered.disable();
  });

  it('flushes an incomplete ESC[M prefix after the held-prefix delay', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const chunks: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => chunks.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from('left\u001b[M'));
    await new Promise((r) => setTimeout(r, 45));

    expect(chunks.join('')).toBe('left\u001b[M');

    filtered.disable();
  });

  it('reassembles an SGR mouse report split after a bare ESC', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });

    const cleanPromise = readFiltered(filtered.stdin, 'tail'.length);
    fakeStdin.emit('data', Buffer.from('\u001b'));
    fakeStdin.emit('data', Buffer.from('[<64;5;6Mtail'));

    await expect(cleanPromise).resolves.toBe('tail');
    expect(events).toEqual([
      { type: 'wheel-up', x: 5, y: 6, button: 64, shift: false, meta: false, ctrl: false },
    ]);

    filtered.disable();
  });

  it('reassembles an X10 mouse report split after a bare ESC', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });

    const cleanPromise = readFiltered(filtered.stdin, 'tail'.length);
    fakeStdin.emit('data', Buffer.from('\u001b'));
    fakeStdin.emit(
      'data',
      Buffer.concat([Buffer.from('[M'), x10MouseBytes(64, 7, 8).subarray(3), Buffer.from('tail')]),
    );

    await expect(cleanPromise).resolves.toBe('tail');
    expect(events).toEqual([
      { type: 'wheel-up', x: 7, y: 8, button: 64, shift: false, meta: false, ctrl: false },
    ]);

    filtered.disable();
  });

  it('withholds a mouse report split after ESC[ until completion', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    const collected: string[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from('left\u001b['));
    await new Promise((r) => setTimeout(r, 10));

    expect(collected.join('')).toBe('left');

    fakeStdin.emit('data', Buffer.from('<65;3;4Mright'));
    await new Promise((r) => setTimeout(r, 10));

    expect(collected.join('')).toBe('leftright');
    expect(events).toEqual([
      { type: 'wheel-down', x: 3, y: 4, button: 65, shift: false, meta: false, ctrl: false },
    ]);

    filtered.disable();
  });

  it('withholds an X10 mouse report split after ESC[M until completion', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    const collected: string[] = [];
    const report = x10MouseSequence(65, 3, 4);
    filtered.onMouse((e) => {
      events.push(e);
    });
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from(`left${report.slice(0, 3)}`));
    await new Promise((r) => setTimeout(r, 10));

    expect(collected.join('')).toBe('left');

    fakeStdin.emit('data', Buffer.from(`${report.slice(3)}right`));
    await new Promise((r) => setTimeout(r, 10));

    expect(collected.join('')).toBe('leftright');
    expect(events).toEqual([
      { type: 'wheel-down', x: 3, y: 4, button: 65, shift: false, meta: false, ctrl: false },
    ]);

    filtered.disable();
  });

  it('passes through a buffered escape once the next chunk proves it is not an SGR mouse report', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);

    const cleanPromise = readFiltered(filtered.stdin, 'ab\u001bx'.length);
    fakeStdin.emit('data', Buffer.from('ab\u001b'));
    await new Promise((r) => setTimeout(r, 10));
    fakeStdin.emit('data', Buffer.from('x'));

    await expect(cleanPromise).resolves.toBe('ab\u001bx');

    filtered.disable();
  });

  it('removes a listener when its unsubscribe is called and keeps receiving other listeners', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const a: MouseEvent[] = [];
    const b: MouseEvent[] = [];
    const unsubA = filtered.onMouse((e) => {
      a.push(e);
    });
    filtered.onMouse((e) => {
      b.push(e);
    });

    fakeStdin.emit('data', Buffer.from('\u001b[<64;1;1M'));
    unsubA();
    fakeStdin.emit('data', Buffer.from('\u001b[<65;2;2M'));

    expect(a).toHaveLength(1);
    expect(b).toHaveLength(2);

    filtered.disable();
  });

  it('detaches the underlying data handler after disable and stops reporting events', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });

    filtered.disable();
    fakeStdin.emit('data', Buffer.from('\u001b[<64;1;1M'));

    expect(events).toEqual([]);
    expect(() => filtered.disable()).not.toThrow();
  });

  it('enables terminal modes on create and disables them once', () => {
    const fakeStdin = makeFakeStdin();

    const filtered = createFilteredStdin(fakeStdin);
    filtered.disable();
    filtered.disable();

    expect(written).toEqual([
      terminalSequences.enableButtonEventMouse,
      terminalSequences.enableSgrMouse,
      terminalSequences.enableBracketedPaste,
      terminalSequences.queryBracketedPaste,
      terminalSequences.disableMouseTracking,
      terminalSequences.disableButtonEventMouse,
      terminalSequences.disableAnyMotionMouse,
      terminalSequences.disableSgrMouse,
      terminalSequences.disableBracketedPaste,
    ]);
  });

  it('enables any-motion tracking for hover and clears every mouse mode on disable', () => {
    const fakeStdin = makeFakeStdin();

    const filtered = createFilteredStdin(fakeStdin, { hover: true });
    filtered.disable();

    expect(written).toEqual([
      terminalSequences.enableAnyMotionMouse,
      terminalSequences.enableSgrMouse,
      terminalSequences.enableBracketedPaste,
      terminalSequences.queryBracketedPaste,
      terminalSequences.disableMouseTracking,
      terminalSequences.disableButtonEventMouse,
      terminalSequences.disableAnyMotionMouse,
      terminalSequences.disableSgrMouse,
      terminalSequences.disableBracketedPaste,
    ]);
    expect(written).not.toContain(terminalSequences.enableButtonEventMouse);
  });

  it('can enable paste filtering without mouse tracking or mouse dispatch', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin, { mouse: false });
    const events: MouseEvent[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });

    const cleanPromise = readFiltered(filtered.stdin, 'ok'.length);
    fakeStdin.emit('data', Buffer.from('\u001b[200~o\x03k\u001b[<64;1;1M\u001b[201~'));

    await expect(cleanPromise).resolves.toBe('ok');
    filtered.disable();

    expect(events).toEqual([]);
    expect(written).toEqual([
      terminalSequences.enableBracketedPaste,
      terminalSequences.queryBracketedPaste,
      terminalSequences.disableBracketedPaste,
    ]);
  });
});

describe('createFilteredStdin: lone ESC delivery', () => {
  let originalWrite: typeof process.stdout.write;

  beforeEach(() => {
    originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
  });

  afterEach(() => {
    process.stdout.write = originalWrite;
  });

  function collectDelivered(write: (source: NodeJS.ReadStream) => void): number[] {
    const source = makeFakeStdin();
    const filtered = createFilteredStdin(source);
    const bytes: number[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => {
      for (const b of chunk) bytes.push(b);
    });
    write(source);
    filtered.disable();
    return bytes;
  }

  // A bare \x1b is a valid prefix of bracketed paste and mouse reports; these pin that
  // disable still flushes a real Escape keypress instead of dropping it.
  it('delivers a single lone ESC byte to the consumer', () => {
    const delivered = collectDelivered((source) => {
      source.emit('data', Buffer.from('\x1b'));
    });
    expect(delivered).toEqual([0x1b]);
  });

  it('delivers two lone ESC bytes when they arrive as separate chunks', () => {
    const delivered = collectDelivered((source) => {
      source.emit('data', Buffer.from('\x1b'));
      source.emit('data', Buffer.from('\x1b'));
    });
    expect(delivered).toEqual([0x1b, 0x1b]);
  });

  it('delivers a batched double ESC arriving in one chunk', () => {
    const delivered = collectDelivered((source) => {
      source.emit('data', Buffer.from('\x1b\x1b'));
    });
    expect(delivered).toEqual([0x1b, 0x1b]);
  });

  it('preserves a split escape sequence byte-for-byte without swallowing the leading ESC', () => {
    const delivered = collectDelivered((source) => {
      source.emit('data', Buffer.from('\x1b'));
      source.emit('data', Buffer.from('[A'));
    });
    expect(delivered).toEqual([0x1b, 0x5b, 0x41]);
  });
});

describe('createFilteredStdin: one key per backspace byte', () => {
  let originalWrite: typeof process.stdout.write;

  beforeEach(() => {
    originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
  });

  afterEach(() => {
    process.stdout.write = originalWrite;
  });

  it.each([
    ['three DEL bytes', '\x7f\x7f\x7f', ['\b', '\b', '\b']],
    ['two BS bytes', '\b\b', ['\b', '\b']],
    ['DEL bytes after text', 'abc\x7f\x7fd', ['abc', '\b', '\b', 'd']],
    ['BS and DEL bytes mixed with text', 'x\b\x7fy\x7f', ['x', '\b', '\b', 'y', '\b']],
  ])('reads %s as one Backspace key per backspace byte', (_label, chunk, keys) => {
    expect(readKeys([chunk])).toEqual(keys);
  });

  it.each([
    ['kitty Backspace', '\x1b[127u', ['\x1b[8u']],
    ['kitty Alt+Backspace', '\x1b[127;3u', ['\x1b[8;3u']],
    ['kitty Ctrl+Backspace release', '\x1b[127;5:3u', ['\x1b[8;5:3u']],
    ['Delete', '\x1b[3~', ['\x1b[3~']],
  ])('reads %s with the Backspace codepoint Ink names backspace', (_label, chunk, keys) => {
    expect(readKeys([chunk])).toEqual(keys);
  });

  it('keeps text without a backspace byte as one read', () => {
    expect(readKeys(['hello\tworld'])).toEqual(['hello\tworld']);
  });
});

describe('createFilteredStdin: one key per Enter of a typed read after the terminal said that it brackets a paste', () => {
  let originalWrite: typeof process.stdout.write;

  beforeEach(() => {
    originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
  });

  afterEach(() => {
    process.stdout.write = originalWrite;
  });

  const x58 = 'x'.repeat(58);
  const x62 = 'x'.repeat(62);
  const x63 = 'x'.repeat(63);
  const z40 = '\u017c'.repeat(40);

  it.each([
    ['text and Enter', ['ok\r'], ['ok', '\r']],
    ['Enter and text', ['\rok'], ['\r', 'ok']],
    ['two Enters', ['\r\r'], ['\r', '\r']],
    ['Ctrl+D and Enter', ['\x04\r'], ['\x04', '\r']],
    ['a typed answer and Enter', ['fix the login\r'], ['fix the login', '\r']],
    ['CR LF as one Enter', ['a\r\nb'], ['a', '\r', 'b']],
    ['each Enter of a short read', ['a\rb\rc'], ['a', '\r', 'b', '\r', 'c']],
    ['63 characters with Enter', [`${x62}\r`], [x62, '\r']],
    ['41 characters of 81 bytes with Enter', [`${z40}\r`], [z40, '\r']],
    ['text and Enter in one read, then text', ['line 1\r', 'line 2'], ['line 1', '\r', 'line 2']],
  ])('reads %s as one key per Enter', (_label, chunks, keys) => {
    expect(readKeys([REPLY_YES, ...chunks])).toEqual(keys);
  });

  it('reads text and Enter as two keys with the options of an inline mount', () => {
    expect(readKeys([REPLY_YES, 'ok\r'], { mouse: false })).toEqual(['ok', '\r']);
  });

  it.each([
    ['64 characters with Enter', [`${x63}\r`], [`${x63}\r`]],
    [
      'a read of 64 characters with an escape key in it',
      [`${x58}\x1b[Aok\r`],
      [x58, '\x1b[A', 'ok\r'],
    ],
  ])(
    'keeps the Enter of %s in its text, as a paste the terminal did not bracket',
    (_label, chunks, keys) => {
      expect(readKeys([REPLY_YES, ...chunks])).toEqual(keys);
    },
  );

  it('keeps Alt+Enter as one key', () => {
    expect(readKeys([REPLY_YES, '\x1b\r'])).toEqual(['\x1b\r']);
  });

  it('keeps a line feed in one read', () => {
    expect(readKeys([REPLY_YES, 'abc\ndef'])).toEqual(['abc\ndef']);
  });

  it('delivers raw Ctrl+C separately from adjacent text and keys', () => {
    expect(readKeys(['fix\x03\x03after\x03\x1b[99;5u'])).toEqual([
      'fix',
      '\x03',
      '\x03',
      'after',
      '\x03',
      '\x1b[99;5u',
    ]);
  });

  it('delivers raw Ctrl+C after a held Escape', () => {
    expect(readKeys(['\x1b', '\x03'])).toEqual(['\x1b', '\x03']);
  });

  it('gives a bracketed paste of three lines on the options of an inline mount as one paste and no key', () => {
    const source = makeFakeStdin();
    const filtered = createFilteredStdin(source, { mouse: false });
    filtered.stdin.setEncoding('utf8');
    const inputs: string[] = [];
    filtered.stdin.on('readable', () => {
      for (let read = filtered.stdin.read(); read !== null; read = filtered.stdin.read()) {
        inputs.push(`key ${JSON.stringify(read)}`);
      }
    });
    filtered.stdin.on('paste', (text: string) => inputs.push(`paste ${JSON.stringify(text)}`));
    source.emit('data', Buffer.from('\u001b[200~line one\rline two\rline three\u001b[201~'));
    filtered.disable();

    expect(inputs).toEqual(['paste "line one\\nline two\\nline three"']);
  });
});

// On a terminal that does not bracket a paste, a pasted text and its line break come as the same
// bytes as typed text and Enter, so the Enter of a typed read waits for the terminal's word.
describe("createFilteredStdin: the Enter of a typed read waits for the terminal's word", () => {
  let originalWrite: typeof process.stdout.write;
  let written: string[];

  beforeEach(() => {
    originalWrite = process.stdout.write.bind(process.stdout);
    written = [];
    process.stdout.write = ((chunk: string) => {
      written.push(chunk);
      return true;
    }) as typeof process.stdout.write;
  });

  afterEach(() => {
    process.stdout.write = originalWrite;
    vi.unstubAllEnvs();
  });

  it.each([
    ['text and Enter', 'ok\r'],
    ['a typed answer and Enter', 'fix the login\r'],
    ['Enter and text', '\rok'],
    ['two Enters', '\r\r'],
    ['Ctrl+D and Enter', '\x04\r'],
    ['each Enter of a short read', 'a\rb\rc'],
  ])('keeps %s in one key while the terminal gave no word', (_label, chunk) => {
    expect(readKeys([chunk])).toEqual([chunk]);
  });

  it.each([
    ['in its own read', [REPLY_YES, 'ok\r']],
    ['in the read of the keys', [`${REPLY_YES}ok\r`]],
    ['as permanently set', ['\x1b[?2004;3$y', 'ok\r']],
  ])(
    'reads text and Enter as two keys after the terminal says %s that it brackets a paste, and gives the reply to no one',
    (_label, chunks) => {
      expect(readKeys(chunks)).toEqual(['ok', '\r']);
    },
  );

  it('keeps the Enter of the keys that came before the reply in their text', () => {
    expect(readKeys(['ok\r', REPLY_YES, 'go\r'])).toEqual(['ok\r', 'go', '\r']);
  });

  it.each([
    ['not known', '0'],
    ['reset', '2'],
    ['permanently reset', '4'],
  ])(
    'keeps text and Enter in one key after the terminal says that the mode is %s',
    (_label, state) => {
      expect(readKeys([`\x1b[?2004;${state}$y`, 'ok\r'])).toEqual(['ok\r']);
    },
  );

  it('keeps text and Enter in one key after a reset reply follows a yes', () => {
    expect(readKeys([REPLY_YES, '\x1b[?2004;2$y', 'ok\r'])).toEqual(['ok\r']);
  });

  it('reads text and Enter as two keys after a bracketed paste came', () => {
    expect(readKeys(['\x1b[200~x\x1b[201~', 'ok\r'])).toEqual(['x', 'ok', '\r']);
  });

  it('takes the reply about another mode as no word and gives it to no one', () => {
    expect(readKeys(['\x1b[?2026;1$y', 'ok\r'])).toEqual(['ok\r']);
  });

  it('asks the terminal once, right after it turns bracketed paste on', () => {
    vi.stubEnv('TERM_PROGRAM', undefined);
    const filtered = createFilteredStdin(makeFakeStdin(), { activate: false });
    filtered.activate();
    filtered.activate();

    expect(written).toEqual([
      terminalSequences.enableButtonEventMouse,
      terminalSequences.enableSgrMouse,
      terminalSequences.enableBracketedPaste,
      '\x1b[?2004$p',
    ]);
    filtered.disable();
  });

  it('does not ask Terminal.app', () => {
    vi.stubEnv('TERM_PROGRAM', 'Apple_Terminal');
    const filtered = createFilteredStdin(makeFakeStdin());
    filtered.disable();

    expect(written).toContain(terminalSequences.enableBracketedPaste);
    expect(written).not.toContain('\x1b[?2004$p');
  });
});

describe('createFilteredStdin bracketed paste handling', () => {
  let originalWrite: typeof process.stdout.write;

  beforeEach(() => {
    originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
  });

  afterEach(() => {
    process.stdout.write = originalWrite;
  });

  it('strips paste markers from the stream and reports paste state transitions', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);

    expect(filtered.isPasteActive()).toBe(false);

    const cleanPromise = readFiltered(filtered.stdin, 'pasted'.length);
    fakeStdin.emit('data', Buffer.from('\u001b[200~pasted\u001b[201~'));

    await expect(cleanPromise).resolves.toBe('pasted');
    expect(filtered.isPasteActive()).toBe(false);

    filtered.disable();
  });

  it('reports paste active between the start and end markers across chunks', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const collected: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from('\u001b[200~line one\n'));
    await new Promise((r) => setTimeout(r, 10));
    expect(filtered.isPasteActive()).toBe(true);
    // An open paste is buffered, so nothing reaches the key stream before its end marker.
    expect(collected.join('')).toBe('');

    fakeStdin.emit('data', Buffer.from('line two\u001b[201~'));
    await new Promise((r) => setTimeout(r, 10));
    expect(filtered.isPasteActive()).toBe(false);
    expect(collected.join('')).toBe('line one\nline two');

    filtered.disable();
  });

  it('reassembles a paste start marker split across chunks (digits separated)', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const collected: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    // The mouse layer does not hold back `\u001b[20`, so the paste layer must. The continuation
    // arrives in the same input burst (as a real split marker does), before the held-prefix flush
    // timer fires, so the marker reassembles instead of leaking its body.
    fakeStdin.emit('data', Buffer.from('before\u001b[20'));
    fakeStdin.emit('data', Buffer.from('0~content\u001b[201~'));
    await new Promise((r) => setTimeout(r, 10));
    expect(collected.join('')).toBe('beforecontent');
    expect(filtered.isPasteActive()).toBe(false);

    filtered.disable();
  });

  it('reassembles a paste start marker whose leading ESC arrives alone, stripping the marker', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const collected: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    // The start marker leading ESC arrives alone, then its body lands in the next chunk of the
    // same input burst (before the held-ESC flush). The ESC is held so the marker reassembles
    // and its bytes never reach the editor, instead of the ESC flushing and the body leaking.
    fakeStdin.emit('data', Buffer.from('\u001b'));
    fakeStdin.emit('data', Buffer.from('[200~content\u001b[201~'));
    await new Promise((r) => setTimeout(r, 10));
    expect(collected.join('')).toBe('content');
    expect(filtered.isPasteActive()).toBe(false);

    filtered.disable();
  });

  it('reassembles an end marker whose leading ESC arrives alone, clearing pasteActive', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const collected: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from('\u001b[200~typed'));
    await new Promise((r) => setTimeout(r, 10));
    expect(filtered.isPasteActive()).toBe(true);
    expect(collected.join('')).toBe('');

    // The end marker's leading ESC arrives alone. While a paste is open the Escape key is
    // suppressed, so a bare ESC here can only head the split `\x1b[201~` end marker: it is
    // withheld one chunk rather than leaking out and leaving pasteActive stuck true.
    fakeStdin.emit('data', Buffer.from('\u001b'));
    await new Promise((r) => setTimeout(r, 10));
    expect(collected.join('')).toBe('');
    expect(filtered.isPasteActive()).toBe(true);

    fakeStdin.emit('data', Buffer.from('[201~'));
    await new Promise((r) => setTimeout(r, 10));
    expect(collected.join('')).toBe('typed');
    expect(filtered.isPasteActive()).toBe(false);

    filtered.disable();
  });

  it('strips ESC/CSI bytes from inside pasted content so they never reach the key stream', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const collected: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    // A paste body that itself carries a CSI cursor-move and a bare two-byte escape. Forwarded
    // verbatim, Ink would explode these into synthetic keypresses (arrow/return/etc.); they must
    // be dropped so only the printable text survives.
    fakeStdin.emit('data', Buffer.from('\u001b[200~a\u001b[Bb\u001bcc\u001b[201~'));
    await new Promise((r) => setTimeout(r, 10));

    const seen = collected.join('');
    expect(seen).toBe('abcc');
    expect(seen).not.toContain('\u001b');
    expect(filtered.isPasteActive()).toBe(false);

    filtered.disable();
  });

  it('does not dispatch mouse events from bracketed paste bodies', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const events: MouseEvent[] = [];
    const collected: string[] = [];
    filtered.onMouse((e) => {
      events.push(e);
    });
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    fakeStdin.emit(
      'data',
      Buffer.concat([
        Buffer.from('\u001b[200~safe'),
        Buffer.from('\u001b[<64;1;2Mtext'),
        Buffer.from('\u001b[Mabc'),
        Buffer.from('done\u001b[201~'),
      ]),
    );
    await new Promise((r) => setTimeout(r, 10));

    expect(collected.join('')).toBe('safetextabcdone');
    expect(events).toEqual([]);
    expect(filtered.isPasteActive()).toBe(false);

    filtered.disable();
  });

  it('never emits a bare carriage return mid-paste, converting it to a newline', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const collected: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    // Single-chunk regime: an entire bracketed paste whose body holds CR and CRLF line breaks. A
    // bare \r reaching Ink is parsed as a Return keypress and fires the composer's submit (and the
    // approval/cost gates) mid-paste, so the filter must rewrite every CR to a newline.
    fakeStdin.emit('data', Buffer.from('\u001b[200~line one\rline two\r\nline three\u001b[201~'));
    await new Promise((r) => setTimeout(r, 10));

    const seen = collected.join('');
    expect(seen).not.toContain('\r');
    expect(seen).toBe('line one\nline two\nline three');
    expect(filtered.isPasteActive()).toBe(false);

    filtered.disable();
  });

  it('strips unsafe paste controls while preserving LF and tab', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const collected: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from('\u001b[200~a\x03b\x04c\x08d\x1ae\x7ff\n\tg\u001b[201~'));
    await new Promise((r) => setTimeout(r, 10));

    expect(collected.join('')).toBe('abcdef\n\tg');

    filtered.disable();
  });

  it('keeps a delayed paste start marker pending beyond the base held-prefix delay', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const collected: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from('\u001b'));
    await new Promise((r) => setTimeout(r, 45));
    fakeStdin.emit('data', Buffer.from('[200~a\rb\u001b[201~'));
    await new Promise((r) => setTimeout(r, 10));

    expect(collected.join('')).toBe('a\nb');
    expect(collected.join('')).not.toContain('\r');
    expect(filtered.isPasteActive()).toBe(false);

    filtered.disable();
  });

  it('drains decoder-held UTF-8 bytes on disable', () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const collected: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    const emoji = Buffer.from('😀', 'utf8');
    fakeStdin.emit('data', emoji.subarray(0, 2));
    filtered.disable();

    expect(collected.join('')).toBe('\uFFFD');
  });

  it('discards an unterminated paste and its held escape prefix on disable', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const collected: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from('\u001b[200~abc\u001b'));
    await new Promise((r) => setTimeout(r, 10));
    filtered.disable();

    expect(collected.join('')).toBe('');
    expect(collected.join('')).not.toContain('\u001b');
    expect(filtered.isPasteActive()).toBe(false);
  });

  it('resets paste state on disable', async () => {
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);

    fakeStdin.emit('data', Buffer.from('\u001b[200~open'));
    await new Promise((r) => setTimeout(r, 10));
    expect(filtered.isPasteActive()).toBe(true);

    filtered.disable();
    expect(filtered.isPasteActive()).toBe(false);
  });

  it('folds CRLF to LF, strips embedded escapes and C0 bytes, and leaves no ESC', async () => {
    // A CRLF reaching Ink would fire the composer submit / approval gates mid-paste, and a leaked
    // ESC would explode into synthetic keypresses. A single paste that mixes a CRLF line break, an
    // embedded CSI cursor-move, and C0 control bytes must emerge as printable text with LF only.
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const collected: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from('\u001b[200~a\r\nb\u001b[Cc\x00\x07d\u001b[201~'));
    await new Promise((r) => setTimeout(r, 10));

    const seen = collected.join('');
    expect(seen).toBe('a\nbcd');
    expect(seen).toContain('\n');
    expect(seen).not.toContain('\r');
    expect(seen).not.toContain('\x1b');
    expect(filtered.isPasteActive()).toBe(false);

    filtered.disable();
  });

  it('decodes a tmux CSI-u CR/LF re-encoding inside a paste to a newline', async () => {
    // Under tmux extended-keys, CR/LF can arrive re-encoded as CSI-u (e.g. `\u001b[13u` for CR,
    // `[10u` for LF, or a modified variant `[13;5u`). These are decoded to LF before
    // sanitizing so pasted line breaks survive as newlines — while no raw ESC leaks.
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const collected: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    fakeStdin.emit(
      'data',
      Buffer.from('\u001b[200~x\u001b[13uy\u001b[10uz\u001b[13;5uw\u001b[201~'),
    );
    await new Promise((r) => setTimeout(r, 10));

    const seen = collected.join('');
    expect(seen).toBe('x\ny\nz\nw');
    expect(seen).not.toContain('\x1b');
    expect(filtered.isPasteActive()).toBe(false);

    filtered.disable();
  });

  it('still strips a non-line-break tmux CSI-u re-encoding inside a paste', async () => {
    // A CSI-u for a printable key (e.g. `\u001b[97u` = 'a') is not a line break, so it is
    // dropped whole like any other in-paste escape - only CR/LF re-encodings become newlines.
    const fakeStdin = makeFakeStdin();
    const filtered = createFilteredStdin(fakeStdin);
    const collected: string[] = [];
    filtered.stdin.on('data', (chunk: Buffer) => collected.push(chunk.toString('utf8')));

    fakeStdin.emit('data', Buffer.from('\u001b[200~x\u001b[97uy\u001b[201~'));
    await new Promise((r) => setTimeout(r, 10));

    const seen = collected.join('');
    expect(seen).toBe('xy');
    expect(seen).not.toContain('\x1b');
    expect(filtered.isPasteActive()).toBe(false);

    filtered.disable();
  });
});

describe('createFilteredStdin step and dispose order', () => {
  let originalWrite: typeof process.stdout.write;
  let log: string[];

  beforeEach(() => {
    originalWrite = process.stdout.write.bind(process.stdout);
    log = [];
    process.stdout.write = ((chunk: string) => {
      log.push(`mode ${JSON.stringify(chunk)}`);
      return true;
    }) as typeof process.stdout.write;
  });

  afterEach(() => {
    process.stdout.write = originalWrite;
    vi.useRealTimers();
  });

  function logReads(filtered: ReturnType<typeof createFilteredStdin>): void {
    filtered.stdin.on('readable', () => {
      let read: Buffer | null = filtered.stdin.read();
      while (read !== null) {
        log.push(`read ${JSON.stringify(read.toString('utf8'))} paste=${filtered.isPasteActive()}`);
        read = filtered.stdin.read();
      }
    });
  }

  it('ends the paste before onPaste runs and before its text reaches the stream', () => {
    const source = makeFakeStdin();
    const filtered = createFilteredStdin(source, {
      onPaste: () => log.push(`onPaste paste=${filtered.isPasteActive()}`),
    });
    logReads(filtered);
    log.length = 0;

    source.emit('data', Buffer.from('\u001b[200~abc\u001b[201~'));

    expect(log).toEqual(['onPaste paste=false', 'read "abc" paste=false']);
    filtered.disable();
  });

  it('turns the input modes off, then delivers the held Escape with the decoder tail, then ends', async () => {
    const source = makeFakeStdin();
    const filtered = createFilteredStdin(source);
    logReads(filtered);
    filtered.stdin.on('end', () => log.push('end'));
    source.emit('data', Buffer.from([0xf0, 0x9f, 0x1b]));
    log.length = 0;

    filtered.disable();
    await once(filtered.stdin, 'end');

    expect(log).toEqual([
      `mode ${JSON.stringify(terminalSequences.disableMouseTracking)}`,
      `mode ${JSON.stringify(terminalSequences.disableButtonEventMouse)}`,
      `mode ${JSON.stringify(terminalSequences.disableAnyMotionMouse)}`,
      `mode ${JSON.stringify(terminalSequences.disableSgrMouse)}`,
      `mode ${JSON.stringify(terminalSequences.disableBracketedPaste)}`,
      `read ${JSON.stringify('�\u001b')} paste=false`,
      'end',
    ]);
  });

  it('leaves no held-prefix flush timer behind on disable', () => {
    vi.useFakeTimers();
    const source = makeFakeStdin();
    const filtered = createFilteredStdin(source);
    source.emit('data', Buffer.from('\u001b'));
    expect(vi.getTimerCount()).toBe(1);

    filtered.disable();

    expect(vi.getTimerCount()).toBe(0);
  });

  it('turns no input mode on and reads no input when activated after disable', () => {
    const source = makeFakeStdin();
    const filtered = createFilteredStdin(source, { activate: false });
    filtered.disable();

    filtered.activate();

    expect(log).toEqual([]);
    expect(source.listenerCount('data')).toBe(0);
  });

  it('holds an escape prefix inside an open paste past every flush delay', () => {
    vi.useFakeTimers();
    const source = makeFakeStdin();
    const filtered = createFilteredStdin(source);
    const pasted: string[] = [];
    filtered.stdin.on('paste', (text: string) => pasted.push(text));

    source.emit('data', Buffer.from('\u001b[200~abc\u001b'));
    vi.advanceTimersByTime(1000);
    source.emit('data', Buffer.from('[201~'));

    expect(pasted).toEqual(['abc']);
    expect(filtered.isPasteActive()).toBe(false);
    filtered.disable();
  });
});

describe('createFilteredStdin: one input at a time under a hold', () => {
  let originalWrite: typeof process.stdout.write;

  beforeEach(() => {
    originalWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
  });

  afterEach(() => {
    process.stdout.write = originalWrite;
  });

  /** `joins` is what each mouse action returns: `true` says that the action only wrote a store. */
  function holdAndLog(joins?: boolean) {
    const source = makeFakeStdin();
    const filtered = createFilteredStdin(source);
    const log: string[] = [];
    const releases: Array<() => void> = [];
    filtered.stdin.setEncoding('utf8');
    filtered.stdin.on('readable', () => {
      for (let read = filtered.stdin.read(); read !== null; read = filtered.stdin.read()) {
        log.push(`key ${JSON.stringify(read)} paste=${filtered.isPasteActive()}`);
      }
    });
    filtered.stdin.on('paste', (text: string) => log.push(`paste ${JSON.stringify(text)}`));
    // The listener reads the click when its bytes arrive; the action it returns is the click's turn.
    filtered.onMouse((event) => {
      log.push(`read ${event.type} ${event.x},${event.y}`);
      return () => {
        log.push(`mouse ${event.type} ${event.x},${event.y}`);
        return joins;
      };
    });
    const unhold = filtered.holdInput((release) => releases.push(release));
    const releaseNext = () => {
      const release = releases.shift();
      if (release === undefined) throw new Error('no input waits for a turn');
      release();
    };
    return { source, filtered, log, releases, unhold, releaseNext };
  }

  it('gives Ink the next key only after the hold releases the one before it', () => {
    const { source, filtered, log, releases, releaseNext } = holdAndLog();

    source.emit('data', Buffer.from('a\x1b[Ab\x7f\r'));
    expect(log).toEqual(['key "a" paste=false']);
    expect(releases).toHaveLength(1);

    releaseNext();
    expect(log).toEqual(['key "a" paste=false', 'key "\\u001b[A" paste=false']);
    releaseNext();
    releaseNext();
    releaseNext();
    expect(log).toEqual([
      'key "a" paste=false',
      'key "\\u001b[A" paste=false',
      'key "b" paste=false',
      'key "\\b" paste=false',
      'key "\\r" paste=false',
    ]);
    filtered.disable();
  });

  it('reads a click before the inputs of its read reach the app and acts on it behind the keys and the paste before it', () => {
    const { source, filtered, log, releaseNext } = holdAndLog();

    source.emit('data', Buffer.from('a\x1b[200~p\x1b[201~\x1b[<0;3;4Mb'));
    expect(log).toEqual(['read press 3,4', 'key "a" paste=false']);
    for (let turn = 0; turn < 3; turn++) releaseNext();

    expect(log).toEqual([
      'read press 3,4',
      'key "a" paste=false',
      'paste "p"',
      'mouse press 3,4',
      'key "b" paste=false',
    ]);
    filtered.disable();
  });

  it('reads a click against the state from before the keys of its read', () => {
    const source = makeFakeStdin();
    const filtered = createFilteredStdin(source);
    let typed = '';
    const clicks: string[] = [];
    filtered.stdin.setEncoding('utf8');
    filtered.stdin.on('readable', () => {
      for (let read = filtered.stdin.read(); read !== null; read = filtered.stdin.read()) {
        typed += read;
      }
    });
    filtered.onMouse((event) => {
      clicks.push(`${event.type} read with typed=${JSON.stringify(typed)}`);
      return () => {};
    });
    filtered.holdInput(() => {});

    source.emit('data', Buffer.from('a\x1b[<0;3;4M'));

    expect(clicks).toEqual(['press read with typed=""']);
    filtered.disable();
  });

  it('runs a row of wheel steps whose actions only wrote a store in one turn', () => {
    const { source, filtered, log, releases } = holdAndLog(true);

    source.emit('data', Buffer.from('\x1b[<64;1;1M\x1b[<65;2;2M\x1b[<64;3;3M'));

    expect(log.filter((line) => line.startsWith('mouse'))).toEqual([
      'mouse wheel-up 1,1',
      'mouse wheel-down 2,2',
      'mouse wheel-up 3,3',
    ]);
    expect(releases).toHaveLength(1);
    filtered.disable();
  });

  it.each([
    [
      'a wheel step whose action did not say that it only wrote a store',
      undefined,
      '\x1b[<64;1;1M\x1b[<64;2;2M',
      ['mouse wheel-up 1,1', 'mouse wheel-up 2,2'],
    ],
    [
      'a key behind a wheel step',
      true,
      '\x1b[<64;1;1Ma\x1b[<64;2;2M',
      ['mouse wheel-up 1,1', 'key "a" paste=false', 'mouse wheel-up 2,2'],
    ],
    [
      'a click behind a wheel step',
      true,
      '\x1b[<64;1;1M\x1b[<0;2;2M',
      ['mouse wheel-up 1,1', 'mouse press 2,2'],
    ],
  ])('gives %s its own turn', (_label, joins, bytes, inputs) => {
    const { source, filtered, log, releaseNext } = holdAndLog(joins);
    const acted = () => log.filter((line) => !line.startsWith('read'));

    source.emit('data', Buffer.from(bytes));
    const turns = [acted()];
    for (let turn = 1; turn < inputs.length; turn++) {
      releaseNext();
      turns.push(acted());
    }

    expect(turns).toEqual(inputs.map((_, turn) => inputs.slice(0, turn + 1)));
    filtered.disable();
  });

  it('gives no turn to a mouse event that no listener acts on', () => {
    const source = makeFakeStdin();
    const filtered = createFilteredStdin(source);
    const turns: Array<() => void> = [];
    filtered.holdInput((release) => turns.push(release));
    const read: string[] = [];
    filtered.onMouse((event) => {
      read.push(event.type);
    });

    source.emit('data', Buffer.from('\x1b[<35;3;4M'));

    expect(read).toEqual(['move']);
    expect(turns).toHaveLength(0);
    filtered.disable();
  });

  it('answers that no paste is open for a key read before the paste that is open now', () => {
    const { source, filtered, log, releaseNext } = holdAndLog();

    source.emit('data', Buffer.from('a\x1b[Ab\x1b[200~p'));
    releaseNext();
    releaseNext();

    expect(log).toEqual([
      'key "a" paste=false',
      'key "\\u001b[A" paste=false',
      'key "b" paste=false',
    ]);
    expect(filtered.isPasteActive()).toBe(true);
    filtered.disable();
  });

  it.each([
    [
      'Alt and a letter',
      '\x1bx\x1b[A',
      ['key "\\u001bx" paste=false', 'key "\\u001b[A" paste=false'],
    ],
    ['Alt and Backspace', '\x1b\x7fa', ['key "\\u001b\\b" paste=false', 'key "a" paste=false']],
    ['Alt and Up', '\x1b\x1b[Aa', ['key "\\u001b\\u001b[A" paste=false', 'key "a" paste=false']],
  ])('keeps %s as one key', (_label, bytes, keys) => {
    const { source, filtered, log, releaseNext } = holdAndLog();

    source.emit('data', Buffer.from(bytes));
    releaseNext();

    expect(log).toEqual(keys);
    filtered.disable();
  });

  it('gives Ink each waiting input at once when the hold goes', () => {
    const { source, filtered, log, unhold } = holdAndLog();

    source.emit('data', Buffer.from('ab\x7f'));
    unhold();
    expect(log).toEqual(['key "ab" paste=false', 'key "\\b" paste=false']);
    source.emit('data', Buffer.from('c'));

    expect(log).toEqual(['key "ab" paste=false', 'key "\\b" paste=false', 'key "c" paste=false']);
    filtered.disable();
  });

  it('gives Ink each waiting input before the stream ends on disable', () => {
    const { source, filtered, log } = holdAndLog();
    filtered.stdin.on('end', () => log.push('end'));

    source.emit('data', Buffer.from('ab\x7fc'));
    filtered.disable();

    return once(filtered.stdin, 'end').then(() =>
      expect(log).toEqual([
        'key "ab" paste=false',
        'key "\\b" paste=false',
        'key "c" paste=false',
        'end',
      ]),
    );
  });
});
