import { PassThrough } from 'node:stream';
import { CALL_STDOUT_JSON_MAX_PUBLIC_PAYLOAD_BYTES } from '../../core/payload-bounds.js';
import { describe, expect, it } from 'vitest';
import { boundHeadlessJsonRecord, writeHeadlessJsonRecord } from './public-json.js';
import type { EngineEventOf } from './types.js';

describe('writeHeadlessJsonRecord', () => {
  function capture() {
    const out = new PassThrough();
    let stdout = '';
    out.setEncoding('utf8');
    out.on('data', (line: string) => {
      stdout += line;
    });
    return { out, lines: () => stdout.trimEnd().split('\n') };
  }

  it('identified opener and result survive public validation', () => {
    const { out, lines } = capture();
    const sessionId = '2026-11-20-example';
    const readiness = {
      type: 'readiness_report' as const,
      sessionId,
      report: { diagnostic: 'token sk-abcdefghijklmnopqrst' },
    };
    const result = {
      type: 'result' as const,
      sessionId,
      outcome: 'error' as const,
      exitCode: 1,
      status: { kind: 'ready-to-apply' as const, override: true },
      reviewStatus: 'failed' as const,
    };
    writeHeadlessJsonRecord(readiness, out);
    writeHeadlessJsonRecord(result, out);
    expect(lines().map((line) => JSON.parse(line))).toEqual([
      { ...readiness, report: { diagnostic: 'token sk-***REDACTED***' } },
      result,
    ]);
  });

  it('keeps one safe reference and usable commands for a saved credential-shaped ID', () => {
    const { out, lines } = capture();
    const sessionId = '2026-11-20-pypi-abcdefghijklmnopqrstuvwxyz';
    const command = `splitbrief continue ${sessionId}`;
    writeHeadlessJsonRecord({ type: 'session', sessionId }, out);
    writeHeadlessJsonRecord(
      {
        type: 'readiness_report',
        sessionId,
        report: Array.from({ length: 500 }, () => 'x'.repeat(1000)),
      },
      out,
    );
    writeHeadlessJsonRecord(
      {
        type: 'input_required',
        sessionId,
        call: 'plan',
        message: sessionId,
        questions: [],
        resumeCommand: command,
      },
      out,
    );
    writeHeadlessJsonRecord(
      {
        type: 'ready_to_apply',
        sessionId,
        override: false,
        applyCommand: `${command} --action apply`,
        discardCommand: `${command} --action discard`,
      },
      out,
    );
    writeHeadlessJsonRecord({ type: 'final_review_failed', sessionId, blocking: 0 }, out);
    writeHeadlessJsonRecord({ type: 'final_review_incomplete', sessionId }, out);
    writeHeadlessJsonRecord({ type: 'result', sessionId, outcome: 'error', exitCode: 1 }, out);

    const records = lines().map((line) => JSON.parse(line));
    const reference = records[0]?.sessionId;
    expect(reference).toMatch(/^run:[a-f0-9]{64}$/);
    expect(records.map((record) => record.sessionId)).toEqual(Array(7).fill(reference));
    expect(records[1]).toMatchObject({ type: 'warning', sessionId: reference });
    expect(records[2]).toMatchObject({
      resumeCommand: `splitbrief continue ${reference}`,
      message: expect.stringContaining('***REDACTED***'),
    });
    expect(records[3]).toMatchObject({
      applyCommand: `splitbrief continue ${reference} --action apply`,
      discardCommand: `splitbrief continue ${reference} --action discard`,
    });
    expect(lines().join('')).not.toContain(sessionId);
  });

  it('an oversized opening readiness report retains its session id in the bounded warning', () => {
    const { out, lines } = capture();
    const sessionId = '2026-11-20-large-report';
    const record = {
      type: 'readiness_report' as const,
      sessionId,
      report: Array.from({ length: 500 }, () => 'x'.repeat(1000)),
    };
    writeHeadlessJsonRecord(record, out);
    expect(lines()).toHaveLength(1);
    expect(Buffer.byteLength(lines()[0] ?? '') + 1).toBeLessThanOrEqual(
      CALL_STDOUT_JSON_MAX_PUBLIC_PAYLOAD_BYTES,
    );
    expect(JSON.parse(lines()[0] ?? '')).toMatchObject({
      type: 'warning',
      sessionId,
      message: expect.stringContaining('Omitted oversized readiness_report record'),
    });
  });
  it('an invalid opening readiness report retains its session id in the warning', () => {
    const { out, lines } = capture();
    const sessionId = '2026-11-20-invalid-report';
    const record = { type: 'readiness_report' as const, sessionId, report: {}, extra: true };
    writeHeadlessJsonRecord(record, out);
    expect(JSON.parse(lines()[0] ?? '')).toEqual({
      type: 'warning',
      sessionId,
      message: 'Omitted invalid readiness_report record',
    });
  });
});

describe('boundHeadlessJsonRecord', () => {
  it('redacts secrets before writing public records', () => {
    expect(
      boundHeadlessJsonRecord({
        type: 'event',
        data: {
          type: 'warning',
          ts: 1,
          phase: 'planning',
          message: 'token sk-abcdefghijklmnopqrst',
        },
      }),
    ).toEqual({
      type: 'event',
      data: {
        type: 'warning',
        ts: 1,
        phase: 'planning',
        message: 'token sk-***REDACTED***',
      },
    });
  });

  it('carries the round a reply in words answers on its user_message event', () => {
    const reply: EngineEventOf<'user_message'> = {
      type: 'user_message',
      ts: 1,
      phase: 'planning',
      text: 'Keep it.',
      questions: [{ id: 'q1', type: 'confirm', text: 'Keep the public API?' }],
    };

    expect(boundHeadlessJsonRecord({ type: 'event', data: reply })).toEqual({
      type: 'event',
      data: reply,
    });
  });

  it('turns oversized records into warning records', () => {
    const boundedRecord = boundHeadlessJsonRecord({
      type: 'readiness_report',
      report: Array.from({ length: 500 }, (_value, index) => ({
        id: index,
        message: 'x'.repeat(1000),
      })),
    });

    expect(boundedRecord).toMatchObject({
      type: 'warning',
      message: expect.stringContaining('Omitted oversized readiness_report record'),
    });
  });

  it('turns a record that fails its schema into a warning record', () => {
    expect(
      boundHeadlessJsonRecord({
        type: 'final_review_failed',
        sessionId: 'sess-1',
        blocking: Number.NaN,
      }),
    ).toEqual({ type: 'warning', message: 'Omitted invalid final_review_failed record' });
  });

  it('carries the red checks of an accepted failed review, with or without a command and a last line', () => {
    const record = {
      type: 'final_review_failed' as const,
      sessionId: 'sess-1',
      blocking: 0,
      accepted: {
        by: 'user' as const,
        redChecks: [
          { id: 'V1', command: 'npm test', lastLine: 'Error: 2 specs failed' },
          { id: 'K004', lastLine: 'src/a.ts(3,1): TS2322' },
          { id: 'V2', command: 'npm run lint' },
        ],
      },
    };

    expect(boundHeadlessJsonRecord(record)).toEqual(record);
  });

  it('redacts a secret in the command of a red check', () => {
    expect(
      boundHeadlessJsonRecord({
        type: 'final_review_failed',
        sessionId: 'sess-1',
        blocking: 0,
        accepted: {
          by: 'user',
          redChecks: [{ id: 'V1', command: 'node check.mjs token sk-abcdefghijklmnopqrst' }],
        },
      }),
    ).toEqual({
      type: 'final_review_failed',
      sessionId: 'sess-1',
      blocking: 0,
      accepted: {
        by: 'user',
        redChecks: [{ id: 'V1', command: 'node check.mjs token sk-***REDACTED***' }],
      },
    });
  });

  it('keeps the halt on an oversized recovery_required record and leaves out its files', () => {
    const halt = {
      type: 'recovery_required' as const,
      sessionId: 'sess-1',
      halt: 'needs-you' as const,
      reason: 'apply-conflict' as const,
      status: 'awaiting-user' as const,
      message: 'Apply found 7000 conflicting files',
      availableActions: ['retry-same-worker' as const, 'end-run' as const],
      recommendedAction: 'retry-same-worker' as const,
      resumeCommand: 'splitbrief continue sess-1 --action retry',
    };
    const files = Array.from(
      { length: 7000 },
      (_value, index) => `src/generated/module-${String(index).padStart(5, '0')}/index.ts`,
    );

    expect(boundHeadlessJsonRecord({ ...halt, files })).toEqual(halt);
  });

  it('carries the halt and the recovery status through so a machine consumer can tell them apart', () => {
    for (const status of ['awaiting-user', 'applying'] as const) {
      expect(
        boundHeadlessJsonRecord({
          type: 'recovery_required',
          sessionId: 'sess-1',
          halt: 'seat-down',
          reason: 'context-overflow',
          status,
          message: 'overflow',
          availableActions: ['retry-same-worker', 'skip-current-task', 'end-run'],
          recommendedAction: 'retry-same-worker',
          resumeCommand: 'splitbrief continue sess-1 --action retry',
        }),
      ).toMatchObject({ type: 'recovery_required', halt: 'seat-down', status });
    }
  });

  it('still parses a recovery_required record without a status', () => {
    expect(
      boundHeadlessJsonRecord({
        type: 'recovery_required',
        sessionId: 'sess-1',
        halt: 'needs-you',
        reason: 'apply-conflict',
        message: 'Apply found 1 conflicting file',
        availableActions: ['retry-same-worker', 'end-run'],
        recommendedAction: 'retry-same-worker',
        resumeCommand: 'splitbrief continue sess-1 --action retry',
      }),
    ).toMatchObject({
      type: 'recovery_required',
      sessionId: 'sess-1',
      halt: 'needs-you',
      reason: 'apply-conflict',
    });
  });

  it.each([false, true])('writes a ready_to_apply record with override %s as given', (override) => {
    const record = {
      type: 'ready_to_apply' as const,
      sessionId: 'sess-1',
      override,
      applyCommand: 'splitbrief continue sess-1 --action apply',
      discardCommand: 'splitbrief continue sess-1 --action discard',
    };

    expect(boundHeadlessJsonRecord(record)).toEqual(record);
  });
});
