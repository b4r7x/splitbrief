import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  configureKeyDebugLog,
  initKeyDebugLog,
  logRawChunk,
  resetKeyDebugForTests,
} from './key-debug.js';

function writtenLog(dir: string): string {
  const names = readdirSync(dir);
  expect(names).toEqual([expect.stringMatching(/^log-[0-9a-f]+\.log$/)]);
  const [name] = names;
  if (name === undefined) throw new Error('Expected a key debug log');
  return join(dir, name);
}

describe('key-debug', () => {
  beforeEach(() => {
    resetKeyDebugForTests();
  });

  afterEach(() => {
    resetKeyDebugForTests();
  });

  it('uses a randomized temp path instead of a fixed global filename', () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-debug-'));
    const filePrefix = join(basename(dir), 'keys');
    try {
      configureKeyDebugLog({ enabled: true, target: { kind: 'temp', filePrefix } });
      logRawChunk(Buffer.from('first'));
      resetKeyDebugForTests();
      configureKeyDebugLog({ enabled: true, target: { kind: 'temp', filePrefix } });
      logRawChunk(Buffer.from('second'));
      const names = readdirSync(dir);
      expect(names).toHaveLength(2);
      for (const name of names) expect(name).toMatch(/^keys-[0-9a-f]+\.log$/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes confined project logs under the configured relative directory', () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'key-debug-'));
    try {
      configureKeyDebugLog({
        enabled: true,
        target: {
          kind: 'project',
          projectDir,
          relativeDir: join('debug', 'keys'),
          filePrefix: 'log',
        },
      });
      initKeyDebugLog();
      logRawChunk(Buffer.from('x'));
      const path = writtenLog(join(projectDir, 'debug', 'keys'));
      expect(readFileSync(path, 'utf8')).toContain('RAW');
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('drops the first line and makes no folder when the project folder is gone', () => {
    const parent = mkdtempSync(join(tmpdir(), 'key-debug-'));
    const projectDir = join(parent, 'project');
    try {
      configureKeyDebugLog({
        enabled: true,
        target: { kind: 'project', projectDir, relativeDir: 'debug', filePrefix: 'log' },
      });

      expect(() => logRawChunk(Buffer.from('x'))).not.toThrow();
      expect(existsSync(projectDir)).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it('reassembles a multibyte character split across two raw chunks', () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'key-debug-'));
    try {
      configureKeyDebugLog({
        enabled: true,
        target: { kind: 'project', projectDir, relativeDir: 'debug', filePrefix: 'log' },
      });
      initKeyDebugLog();

      // '日' is three UTF-8 bytes. Feeding the leading bytes then the remainder as separate
      // raw chunks must decode to the intact character — the module's StringDecoder buffers
      // the partial sequence rather than emitting a replacement character per chunk.
      const bytes = Buffer.from('日', 'utf8');
      logRawChunk(bytes.subarray(0, 1));
      logRawChunk(bytes.subarray(1));

      const contents = readFileSync(writtenLog(join(projectDir, 'debug')), 'utf8');
      expect(contents).toContain('日');
      expect(contents).not.toContain('�');
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('does not leak a partial multibyte sequence across a reset into the next session', () => {
    const projectDir = mkdtempSync(join(tmpdir(), 'key-debug-'));
    try {
      configureKeyDebugLog({
        enabled: true,
        target: { kind: 'project', projectDir, relativeDir: 'debug', filePrefix: 'log' },
      });
      initKeyDebugLog();

      // Feed only the leading bytes of '日' (three UTF-8 bytes), leaving an incomplete
      // sequence buffered, then reset before the remainder arrives.
      logRawChunk(Buffer.from('日', 'utf8').subarray(0, 1));

      rmSync(writtenLog(join(projectDir, 'debug')));
      resetKeyDebugForTests();
      configureKeyDebugLog({
        enabled: true,
        target: { kind: 'project', projectDir, relativeDir: 'debug', filePrefix: 'log' },
      });
      initKeyDebugLog();

      // A fresh ASCII chunk in the new session must decode cleanly — the buffered partial
      // byte from the previous session must not prepend and corrupt this decode.
      logRawChunk(Buffer.from('A', 'utf8'));

      const contents = readFileSync(writtenLog(join(projectDir, 'debug')), 'utf8');
      expect(contents).toContain('RAW  bytes=1 A');
      expect(contents).not.toContain('�');
    } finally {
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});
