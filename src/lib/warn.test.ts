import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { enableDebugLog, loggedDiagnostics } from '#testing/helpers/debug-log.js';
import { cleanupTempDir, createTempDir } from '#testing/helpers/temp-dir.js';
import { continueRunCommand } from '../core/recovery/resume-command.js';
import { sessionError } from '../core/sessions/errors.js';
import { publication } from '../utils/display-text/publication.js';
import { error } from '../utils/error.js';
import { DEFAULT_REDACTION_MARKER, redactSecrets } from '../utils/redact/secrets.js';
import { resetLoggerForTests } from './logger.js';
import * as warn from './warn.js';
import { installDiagnosticSink, warnError, warnStderr } from './warn.js';

const HOSTILE = 'AUDIT_SYNTHETIC_DIAGNOSTIC \x1b[2Jcleared\x1b]0;title\x07';
const SANITIZED = 'AUDIT_SYNTHETIC_DIAGNOSTIC cleared';

let projectDir: string;

function captureStderr(): string[] {
  const writes: string[] = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    writes.push(String(chunk));
    return true;
  });
  return writes;
}

beforeEach(() => {
  projectDir = createTempDir('warn-test');
});

afterEach(() => {
  vi.restoreAllMocks();
  resetLoggerForTests();
  cleanupTempDir(projectDir);
});

describe('warn diagnostics ownership', () => {
  it('writes sanitized stderr when no sink owns diagnostics', () => {
    const stderr = captureStderr();

    warnError(HOSTILE, new Error('\x1b[31mboom'), 'feedback');
    warnStderr(HOSTILE, 'feedback');
    warnStderr(HOSTILE, 'at-exit');

    expect(stderr).toEqual([`${SANITIZED}: boom\n`, `${SANITIZED}\n`, `${SANITIZED}\n`]);
  });

  it('hands each diagnostic to the installed sink once and keeps stderr silent', () => {
    const stderr = captureStderr();
    const received: string[] = [];
    const release = installDiagnosticSink((message) => received.push(message));

    warnError(HOSTILE, new Error('boom'), 'feedback');
    warnStderr(HOSTILE, 'feedback');
    release();

    expect(received).toEqual([`${SANITIZED}: boom`, SANITIZED]);
    expect(stderr).toEqual([]);

    warnStderr('after teardown', 'feedback');
    expect(stderr).toEqual(['after teardown\n']);
    expect(received).toHaveLength(2);
  });

  it('returns ownership to the prior sink on idempotent release in any order', () => {
    const stderr = captureStderr();
    const outer: string[] = [];
    const inner: string[] = [];
    const releaseOuter = installDiagnosticSink((message) => outer.push(message));
    const releaseInner = installDiagnosticSink((message) => inner.push(message));

    warnStderr('to inner', 'feedback');
    releaseInner();
    releaseInner();
    warnStderr('to outer', 'feedback');

    const releaseLate = installDiagnosticSink((message) => inner.push(message));
    releaseOuter();
    releaseOuter();
    warnStderr('to late', 'feedback');
    releaseLate();
    warnStderr('to stderr', 'feedback');

    expect(inner).toEqual(['to inner', 'to late']);
    expect(outer).toEqual(['to outer']);
    expect(stderr).toEqual(['to stderr\n']);
  });

  it('writes a diagnostic with no presentation to the debug log only', () => {
    enableDebugLog(projectDir);
    const stderr = captureStderr();
    const received: [string, string][] = [];
    const release = installDiagnosticSink((message, presentation) =>
      received.push([message, presentation]),
    );

    warnStderr('a');
    warnError('b', new Error('c'));
    release();

    expect(received).toEqual([]);
    expect(stderr).toEqual([]);
    expect(loggedDiagnostics(projectDir)).toEqual(['a', 'b: c']);
  });

  it('writes no stderr line for a diagnostic when no sink is installed', () => {
    const stderr = captureStderr();

    warnStderr('a');

    expect(stderr).toEqual([]);
  });

  it('hands a diagnostic that names its presentation to the sink, and to stderr with no sink', () => {
    const stderr = captureStderr();
    const received: [string, string][] = [];
    const release = installDiagnosticSink((message, presentation) =>
      received.push([message, presentation]),
    );

    warnStderr('a', 'feedback');
    warnStderr('b', 'at-exit');
    release();

    expect(received).toEqual([
      ['a', 'feedback'],
      ['b', 'at-exit'],
    ]);
    expect(stderr).toEqual([]);

    warnStderr('a', 'feedback');

    expect(stderr).toEqual(['a\n']);
    expect(received).toHaveLength(2);
  });

  it('has no hold of early diagnostics', () => {
    expect('withHeldDiagnostics' in warn).toBe(false);
  });

  it('prints nothing when the sink is released', () => {
    const stderr = captureStderr();
    const release = installDiagnosticSink(() => {});

    warnStderr('a');
    warnStderr('b', 'feedback');
    release();

    const second: string[] = [];
    const releaseSecond = installDiagnosticSink((message) => second.push(message));
    releaseSecond();

    expect(stderr).toEqual([]);
    expect(second).toEqual([]);
  });
});

describe('a line break in a warning', () => {
  it('shows as one space on the stderr line, not as nothing', () => {
    const stderr = captureStderr();
    let parseError: unknown;
    try {
      JSON.parse('{"visible": tru\n');
    } catch (err) {
      parseError = err;
    }

    warnError('could not read the saved layout', parseError, 'feedback');

    expect(stderr).toEqual([
      `could not read the saved layout: Unexpected token ' ', "{"visible": tru " is not valid JSON\n`,
    ]);
  });
});

function shellArgv(command: string): string[] {
  const output = execFileSync('/bin/sh', {
    input: 'set -eu\nsplitbrief() { printf "%s\\0" splitbrief "$@"; }\n' + command,
    encoding: 'utf8',
  });
  return output.split('\0').slice(0, -1);
}

describe('typed recovery commands in warnError', () => {
  const credential = 'Bearer mF_9.B5f-4.1JqM';
  const maskedCredential = `Bearer ${DEFAULT_REDACTION_MARKER}`;

  it.each([
    'project',
    'Bearer Foundation',
    'password=fixtures',
    'sk-learn-classification-examples',
  ])(
    'keeps the real project in typed warning commands while masking prose and plain errors for %s',
    (name) => {
      enableDebugLog(projectDir);
      const stderr = captureStderr();
      const targetProject = join(projectDir, 'projects', name);
      const ref = { projectDir: targetProject, sessionId: 'saved-run' };
      const command = continueRunCommand(ref);
      const commandText = String(command);
      const typedProtected = error(
        'unconfirmed-workspace-writes',
        publication(
          `SPLITBRIEF could not tell who wrote these protected files in ${targetProject}/workspace (${credential}): requirements.txt. Open `,
          command,
          ` in a terminal to decide. Plain copy: ${commandText}.`,
        ),
      );
      const ordinaryProtected = new Error(typedProtected.message);
      const lockError = sessionError.stillActive(ref, '--plain');

      warnError(`Could not start the run (${credential})`, typedProtected, 'feedback');
      warnError('Could not start the run', ordinaryProtected, 'feedback');
      warnError('Could not start the run', lockError, 'feedback');

      const [typedLine = '', ordinaryLine = '', lockLine = ''] = stderr.map((line) =>
        line.trimEnd(),
      );
      const extracted = /Open (.+?) in a terminal to decide\./.exec(typedLine)?.[1];
      expect(extracted).toBe(commandText);
      expect(shellArgv(extracted ?? '')).toEqual([
        'splitbrief',
        'continue',
        'saved-run',
        '--project',
        targetProject,
      ]);
      expect(typedLine).not.toContain(credential);
      expect(typedLine).toContain(maskedCredential);
      expect(typedLine).toContain(redactSecrets(`Plain copy: ${commandText}.`));
      expect(typedLine.slice(0, typedLine.indexOf('Open '))).toBe(
        redactSecrets(
          `Could not start the run (${credential}): SPLITBRIEF could not tell who wrote these protected files in ${targetProject}/workspace (${credential}): requirements.txt. `,
        ),
      );

      expect(ordinaryLine).toBe(
        redactSecrets(`Could not start the run: ${typedProtected.message}`),
      );

      const lockCommand = /then run '(.+?)'\./.exec(lockLine)?.[1];
      expect(lockCommand).toBeDefined();
      expect(shellArgv(lockCommand ?? '')).toEqual([
        'splitbrief',
        'continue',
        'saved-run',
        '--project',
        targetProject,
        '--plain',
      ]);

      const logged = loggedDiagnostics(projectDir);
      expect(logged[0]).toBe(typedLine);
      expect(logged[1]).toBe(ordinaryLine);
      expect(logged[2]).toBe(lockLine);
    },
  );
});
