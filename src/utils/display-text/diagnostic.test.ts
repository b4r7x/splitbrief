import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS,
  publishTerminalDiagnostic,
  sanitizeTerminalDiagnosticText,
} from './diagnostic.js';
import {
  isPublication,
  jsonPublication,
  publication,
  publicationRecord,
  publishedCommand,
  publishText,
} from './publication.js';

function parseShellCommand(command: string): string[] {
  const output = execFileSync('/bin/sh', {
    input: 'set -eu\nsplitbrief() { printf "%s\\0" splitbrief "$@"; }\n' + command,
    encoding: 'utf8',
  });
  return output.split('\0').slice(0, -1);
}

describe('sanitizeTerminalDiagnosticText', () => {
  it.each([
    ['0 characters', 0, 'abc', false, ''],
    ['0.5 characters', 0.5, 'abc', false, ''],
    ['1 character', 1, 'abc', false, '…'],
    ['an exact 4 characters', 4, 'ab\u001b[31mcd\u001b[0m', false, 'abcd'],
    ['9 characters of long input', 9, 'abc'.repeat(100), false, 'abcabcab…'],
    ['5 characters with line breaks retained', 5, 'ab\r\ncd', true, 'ab\ncd'],
    ['5 characters with line breaks removed', 5, 'ab\n\ncd', false, 'ab cd'],
    ['2 UTF-16 code units', 2, '🙂xy', false, '\uD83D…'],
    ['a NaN limit on empty text', Number.NaN, '', false, '…'],
  ])('sanitizes then truncates at %s', (_, maxChars, text, preserveLineBreaks, expected) => {
    expect(sanitizeTerminalDiagnosticText(text, { maxChars, preserveLineBreaks })).toBe(expected);
  });

  it('strips terminal controls, redacts secrets, and bounds diagnostic text', () => {
    const jwt =
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
    const result = sanitizeTerminalDiagnosticText(
      `a \u001b]0;owned\u0007${jwt} ${'x'.repeat(20)}`,
      { maxChars: 20 },
    );

    expect(result).toBe('a ***REDACTED*** xx…');
  });

  it('shows a line break as one space, so the words on each side stay apart', () => {
    expect(sanitizeTerminalDiagnosticText('a\nb')).toBe('a b');
    expect(sanitizeTerminalDiagnosticText('a\r\nb')).toBe('a b');
    expect(sanitizeTerminalDiagnosticText('a\n\n\tb')).toBe('a b');
    expect(sanitizeTerminalDiagnosticText('a\r\nb\tc', { preserveLineBreaks: true })).toBe(
      'a\nb c',
    );
  });

  it('bounds the result and redacts a token next to a line break', () => {
    expect(sanitizeTerminalDiagnosticText('alpha\nbeta\ngamma', { maxChars: 8 })).toBe('alpha b…');
    expect(
      sanitizeTerminalDiagnosticText('TOKEN=abcdefghijklmnopqrstuvwxyz1234567890abcdef\nnext'),
    ).toBe('TOKEN=***REDACTED*** next');
  });

  it('uses the default terminal diagnostic bound', () => {
    const result = sanitizeTerminalDiagnosticText(
      'x'.repeat(DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS + 10),
    );

    expect(result).toHaveLength(DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS);
    expect(result.endsWith('…')).toBe(true);
  });
});

describe('publishTerminalDiagnostic for publications', () => {
  it('reserves the command line and label while truncating masked prose at 4,000 characters', () => {
    const projectDir = '/work/sk-learn-classification-examples';
    const command = `splitbrief continue s-1 --project ${projectDir}`;
    const secret = 'Bearer mF_9.B5f-4.1JqM';
    const input = publication(
      `The planner needs your reply.\nProvider token ${secret}\n${'q'.repeat(3920)}\nContinue with: `,
      publishedCommand(command),
    );

    const published = publishTerminalDiagnostic(input, { preserveLineBreaks: true });
    const rendered = String(published);

    expect(isPublication(published)).toBe(true);
    expect(rendered.length).toBeLessThanOrEqual(DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS);
    expect(rendered).toContain('Provider token Bearer ***REDACTED***\n');
    expect(rendered).not.toContain(secret);
    expect(rendered).toContain(`…\nContinue with: ${command}`);
    expect(parseShellCommand(command)).toEqual([
      'splitbrief',
      'continue',
      's-1',
      '--project',
      projectDir,
    ]);

    const logged = jsonPublication(publicationRecord({ message: published }));
    if (logged === undefined) throw new Error('Expected typed JSON publication');
    expect(JSON.parse(publishText(logged, (part) => part).text).message).toBe(rendered);

    const ordinary = sanitizeTerminalDiagnosticText(String(input), { preserveLineBreaks: true });
    expect(ordinary).toHaveLength(DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS);
    expect(ordinary.endsWith('…')).toBe(true);
    expect(ordinary).not.toContain(command);
  });

  it.each([true, false])(
    'budgets an inline masked file list with preserveLineBreaks=%s',
    (preserveLineBreaks) => {
      const command = "splitbrief continue halted --project '/work/Bearer Foundation'";
      const paths = Array.from({ length: 150 }, (_, i) => `packages/workspace-${i}/package.json`);
      const guidance =
        ' in a terminal to decide. End run keeps their contents and leaves them out of run.patch.';
      const input = publication(
        `Protected files: Bearer abcdefghijklmnop, ${paths.join(', ')}. Open `,
        publishedCommand(command),
        guidance,
      );
      const message = sanitizeTerminalDiagnosticText(input, { preserveLineBreaks });
      expect(message.length).toBeLessThanOrEqual(DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS);
      expect(message).toContain(
        'Protected files: Bearer ***REDACTED***, packages/workspace-0/package.json',
      );
      expect(message).toContain('…');
      expect(message.endsWith(`. Open ${command}${guidance}`)).toBe(true);

      const decision = `. Open ${command}${guidance}`;
      expect(
        sanitizeTerminalDiagnosticText(input, {
          maxChars: decision.length + 1,
          preserveLineBreaks,
        }),
      ).toBe(`…${decision}`);
    },
  );

  it('reserves all five fourth-round command lines and labels when details overflow', () => {
    const projectDir = '/work/Bearer Foundation/project';
    const base = `splitbrief continue s-4 --project '${projectDir}'`;
    const choices = [
      ['Continue with', `${base} --action fix-once --plain`],
      ['One more fix round', `${base} --action fix-once --plain`],
      ['Keep fixing until review passes', `${base} --action keep-fixing --plain`],
      ['Accept as is', `${base} --action accept-as-is --plain`],
      ['End run', `${base} --action end-run --plain`],
    ] as const;
    const details = Array.from(
      { length: 20 },
      (_, index) => `C${index + 1} (pass): ${'detail line text '.repeat(13)}end`,
    ).join('\n');
    const input = publication(
      `Needs you (review-failed): 3 fix rounds spent; 1 blocking finding remains.\n${details}\nRecommended: fix-once\nContinue with: `,
      publishedCommand(choices[0][1]),
      ...choices
        .slice(1)
        .flatMap(([label, cmd]) => [`\n${label}: `, publishedCommand(cmd)] as const),
    );

    const rendered = sanitizeTerminalDiagnosticText(input, { preserveLineBreaks: true });

    expect(rendered.length).toBeLessThanOrEqual(DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS);
    expect(rendered).toContain('…\nContinue with: ');
    for (const [label, cmd] of choices) {
      expect(rendered.split('\n')).toContain(`${label}: ${cmd}`);
    }
  });

  it('keeps short prose between commands whole while truncating overflowing prose before them', () => {
    const first = 'splitbrief continue s-1 --project /work/app';
    const second = 'splitbrief continue s-1 --project /work/app --action accept-as-is --plain';
    const note = 'In the terminal, choose Review again in the recovery panel.';
    const input = publication(
      `Needs you (review-failed): details follow.\n${'d'.repeat(4200)}\nContinue with: `,
      publishedCommand(first),
      `\n${note}\nAccept as is: `,
      publishedCommand(second),
    );

    const rendered = sanitizeTerminalDiagnosticText(input, { preserveLineBreaks: true });

    expect(rendered.length).toBeLessThanOrEqual(DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS);
    expect(rendered).toContain(`…\nContinue with: ${first}\n${note}\nAccept as is: ${second}`);
  });

  it('removes the flat prefix cut when reserved command lines alone exceed maxChars', () => {
    const first = 'splitbrief continue s-1 --project /work/app --action fix-once --plain';
    const second = 'splitbrief continue s-1 --project /work/app --action end-run --plain';
    const multiline = publication(
      `Needs you (review-failed): details\n${'d'.repeat(300)}\nContinue with: `,
      publishedCommand(first),
      '\nEnd run: ',
      publishedCommand(second),
    );

    expect(
      sanitizeTerminalDiagnosticText(multiline, { maxChars: 40, preserveLineBreaks: true }),
    ).toBe(`…\nContinue with: ${first}\nEnd run: ${second}`);

    const labelledOnly = publication('Continue with: ', publishedCommand(first));
    expect(
      sanitizeTerminalDiagnosticText(labelledOnly, { maxChars: 20, preserveLineBreaks: true }),
    ).toBe(`Continue with: ${first}`);
  });

  it('keeps the command and label when preserveLineBreaks is false on a long multiline publication', () => {
    const cmd = 'splitbrief continue s-1 --project /work/app';
    const input = publication(
      `Header\n${'x'.repeat(4200)}\nContinue with: `,
      publishedCommand(cmd),
    );

    const rendered = sanitizeTerminalDiagnosticText(input);

    expect(rendered.length).toBeLessThanOrEqual(DEFAULT_TERMINAL_DIAGNOSTIC_MAX_CHARS);
    expect(rendered).not.toContain('\n');
    expect(rendered.endsWith(`… Continue with: ${cmd}`)).toBe(true);
  });

  it('keeps ordinary limits on a publication that carries no command', () => {
    const plainPub = publication('a'.repeat(50), 'b'.repeat(50));

    expect(sanitizeTerminalDiagnosticText(plainPub, { maxChars: 10 })).toBe('aaaaaaaaa…');
    expect(sanitizeTerminalDiagnosticText(plainPub, { maxChars: 0 })).toBe('');
  });
});
