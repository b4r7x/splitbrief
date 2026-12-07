import { Writable } from 'node:stream';
import { expect, it } from 'vitest';
import { emitRecoveryAndFailIfPending, recordWriterFor } from '../../../cli/headless/outcome.js';
import { createInitialState } from '../../../core/state/machine.js';
import { buildSeatDownIssue } from '../../../engine/orchestrator/recovery/builders/seat-down.js';
import { writeHeadlessJsonRecord } from '../../../engine/events/public-json.js';
import { toErrorMessage } from '../../../utils/format/errors.js';
import { stripAnsiStyles } from '#testing/helpers/ansi.js';
import { renderFeature } from '#testing/helpers/ink.js';
import { haltDiagnostics } from '../../../../testing/fixtures/seat-failure/halt-diagnostics.js';
import { RecoveryMenu } from './recovery-menu.js';

const surfaces = [
  { name: 'TUI 80x24', kind: 'tui', cols: 80, rows: 24, panelRows: 14 },
  { name: 'TUI 120x40', kind: 'tui', cols: 120, rows: 40, panelRows: 24 },
  { name: '--plain stderr', kind: 'plain' },
  { name: '--json', kind: 'json' },
] as const;

const prefix = 'Custom Shell reported: ';
const firstLine = 'HTTP 401 Unauthorized.';
const scopes = `${firstLine} Requested scopes: projects/team-0/read, projects/team-1/read, projects/team-2/read, projects/team-3/read`;
const hint = 'Signed out of Custom Shell. Re-authenticate the Custom Shell runner, then retry.';
const recommended = 'Recommended: retry-same-worker';
const command = 'splitbrief continue saved-run --project /project --action retry';

function expectedQuote(id: string, width: number): string {
  if (id === 'short') return `${prefix}${firstLine} Sign in again.`;
  if (id === '20-lines') return `${prefix}${firstLine}`;
  return `${(prefix + scopes).slice(0, width - 1)}…`;
}

it.each(
  haltDiagnostics.flatMap((diagnostic) => surfaces.map((surface) => ({ ...diagnostic, surface }))),
)('$id diagnostic on $surface.name', ({ id, words, surface }) => {
  const issue = buildSeatDownIssue({
    seat: 'plan',
    phase: 'planning',
    runner: { kind: 'shell', command: 'provider' },
    words,
    classification: { class: 'account', cause: 'auth' },
    createdAt: '2026-11-21T10:00:00Z',
  });
  if (surface.kind === 'tui') {
    const screen = renderFeature(
      <RecoveryMenu
        issue={issue}
        width={surface.cols - 2}
        clampedBoxRows={surface.panelRows}
        focused
        onFocusChange={() => {}}
        onResolve={() => {}}
      />,
      { cols: surface.cols, rows: surface.rows },
    );
    try {
      const panel = stripAnsiStyles(screen.lastFrame());
      const lines = panel.split('\n').map((line) => line.replace(/^\s*[│|]|[│|]\s*$/g, '').trim());
      const heading = lines.indexOf('Seat down · Signed out of Custom Shell');
      const quote = expectedQuote(id, surface.cols - 8);
      const diagnosticLines = lines.filter((line) => line.startsWith(prefix));
      expect(diagnosticLines).toEqual([quote]);
      expect(heading).toBeGreaterThanOrEqual(0);
      expect(lines.indexOf(quote)).toBeGreaterThan(heading);
      expect(lines.slice(lines.indexOf(quote) + 1).join('\n')).toMatch(/Try again +recommended/);
      expect(panel).not.toContain('projects/team-5/read');
    } finally {
      screen.unmount();
    }
    return;
  }

  let stdout = '';
  const stream = new Writable({
    write(chunk: Buffer, _encoding, done) {
      stdout += chunk.toString();
      done();
    },
  });
  let stderr = '';
  try {
    emitRecoveryAndFailIfPending({
      projectDir: '/project',
      plain: surface.kind === 'plain',
      state: { ...createInitialState('example'), pendingRecovery: issue },
      sessionId: 'saved-run',
      reviewNone: false,
      writeRecord:
        surface.kind === 'json'
          ? (record) => writeHeadlessJsonRecord(record, stream)
          : recordWriterFor(true),
    });
  } catch (error) {
    stderr = toErrorMessage(error, { preserveLineBreaks: true });
  }
  if (surface.kind === 'json') {
    expect(JSON.parse(stdout)).toMatchObject({
      type: 'recovery_required',
      message: hint,
      providerMessage: words,
      recommendedAction: 'retry-same-worker',
      resumeCommand: `${command} --json`,
    });
  } else {
    expect(stderr.split('\n')).toEqual([
      `Seat down (runner-unauthenticated): ${hint}`,
      expectedQuote(id, 80),
      recommended,
      `Continue with: ${command} --plain`,
    ]);
  }
});
