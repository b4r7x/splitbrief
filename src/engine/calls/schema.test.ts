import { describe, expect, it } from 'vitest';
import { stdinPromptTransportCallError } from './prompt-transport.js';
import { createRunnerCallRecorder } from './recorder/create.js';
import type { RunnerCallEvent } from './types.js';
import { RUNNER_CALL_TEXT_CHANNELS } from '../../core/schemas/runner-call.js';
import {
  RunnerCallEventSchema,
  RunnerCallResultSchema,
  UNKNOWN_UPSTREAM_RAW_PREVIEW_MAX_LENGTH,
} from './schema.js';

const context = {
  callId: 'call-1',
  role: 'planner',
  backendKind: 'cli',
} as const;

const terminalFields = {
  startedAt: 1,
  endedAt: 11,
  durationMs: 10,
  partial: false,

  nativeSessionId: null,
} as const;

describe('RunnerCallEventSchema', () => {
  it('reads and redacts a saved stdin failure', () => {
    const credential = 'fake-credential-value';
    const diagnostic = `broken pipe for ${credential}`;
    const expectedError = {
      code: 'prompt-transport-error',
      message:
        'CLI prompt could not be fully delivered through stdin: broken pipe for ***REDACTED***',
      promptTransport: { source: 'stdin', stderr: 'broken pipe for ***REDACTED***' },
    };
    expect(stdinPromptTransportCallError('CLI', ` ${diagnostic}\n`, [credential])).toEqual(
      expectedError,
    );

    const events: RunnerCallEvent[] = [];
    const recorder = createRunnerCallRecorder({
      context: { ...context, runnerName: 'fixture' },
      startedAt: 1,
      credentialValues: [credential],
      onEvent: (event) => events.push(event),
    });
    const result = recorder.finishFailed({
      status: 'failed',
      endedAt: 11,
      error: stdinPromptTransportCallError('CLI', diagnostic),
    });

    const saved = JSON.stringify(events.at(-1));
    expect(saved).not.toContain(credential);
    expect(RunnerCallEventSchema.parse(JSON.parse(saved))).toMatchObject({
      type: 'call_error',
      status: 'failed',
      error: expectedError,
    });
    expect(RunnerCallResultSchema.parse(JSON.parse(JSON.stringify(result))).error).toEqual(
      expectedError,
    );
  });

  it('accepts older calls without axes and bounds every recorded axis word', () => {
    const started = { type: 'call_started', ts: 1, ...context };
    expect(RunnerCallEventSchema.parse(started).axes).toBeUndefined();
    expect(
      RunnerCallEventSchema.parse({ ...started, axes: ['high', 'thinking', 'fast'] }).axes,
    ).toEqual(['high', 'thinking', 'fast']);
    for (const axes of [[''], ['x'.repeat(257)], [1]]) {
      expect(RunnerCallEventSchema.safeParse({ ...started, axes }).success).toBe(false);
    }
  });

  it('validates call text deltas from the canonical text channel tuple', () => {
    expect(
      RUNNER_CALL_TEXT_CHANNELS.map(
        (channel) =>
          RunnerCallEventSchema.safeParse({
            type: 'call_text_delta',
            ts: 1,
            ...context,
            channel,
            text: `${channel} text`,
          }).success,
      ),
    ).toEqual(RUNNER_CALL_TEXT_CHANNELS.map(() => true));
    expect(
      RunnerCallEventSchema.safeParse({
        type: 'call_text_delta',
        ts: 1,
        ...context,
        channel: 'stderr',
        text: 'diagnostic text',
      }).success,
    ).toBe(false);
  });

  it('normalizes warning metadata and stable fingerprints', () => {
    const first = RunnerCallEventSchema.parse({
      type: 'call_warning',
      ts: 1,
      ...context,
      warning: {
        code: 'provider_retry',
        source: 'provider',
        message: 'retrying session sess_123 attempt 1 after 23ms at 2026-06-21T10:00:00.000Z',
      },
    });
    const repeated = RunnerCallEventSchema.parse({
      type: 'call_warning',
      ts: 2,
      ...context,
      warning: {
        code: 'provider_retry',
        source: 'provider',
        message: 'retrying session sess_999 attempt 4 after 991ms at 2026-06-21T10:01:00.000Z',
      },
    });

    if (first.type !== 'call_warning' || repeated.type !== 'call_warning') {
      throw new Error('expected call_warning events');
    }
    expect(first.warning).toMatchObject({
      code: 'provider_retry',
      severity: 'warning',
      source: 'provider',
      surface: 'activity',
      fingerprint: expect.stringMatching(/^rw:/),
    });
    expect(first.warning.fingerprint).toBe(repeated.warning.fingerprint);
  });

  it('call_stalled and call_stall_cleared round-trip through RunnerCallEventSchema', () => {
    const stalled = RunnerCallEventSchema.safeParse({
      type: 'call_stalled',
      ts: 1,
      ...context,
      silentMs: 60_000,
    });
    expect(stalled.success).toBe(true);
    if (stalled.success) {
      expect(stalled.data).toMatchObject({ type: 'call_stalled', silentMs: 60_000 });
    }

    expect(
      RunnerCallEventSchema.safeParse({ type: 'call_stalled', ts: 1, ...context }).success,
    ).toBe(false);

    expect(
      RunnerCallEventSchema.safeParse({
        type: 'call_stall_cleared',
        ts: 1,
        ...context,
      }).success,
    ).toBe(true);
  });

  it('keeps unknown upstream data behind a bounded raw preview and backend metadata', () => {
    const event = {
      type: 'call_unknown_upstream',
      ts: 1,
      ...context,
      rawPreview: '{"type":"future"}',
      backendMetadata: {
        backendKind: 'cli',
        channel: 'stdout',
        source: 'codex',
      },
    } as const;

    expect(RunnerCallEventSchema.safeParse(event).success).toBe(true);
    expect(
      RunnerCallEventSchema.safeParse({
        ...event,
        rawPreview: 'x'.repeat(UNKNOWN_UPSTREAM_RAW_PREVIEW_MAX_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(
      RunnerCallEventSchema.safeParse({
        ...event,
        raw: { type: 'future' },
      }).success,
    ).toBe(false);
  });

  it('only treats completed as a successful terminal completion event', () => {
    expect(
      RunnerCallEventSchema.safeParse({
        type: 'call_completed',
        ts: 1,
        ...context,
        status: 'completed',
        error: null,
        ...terminalFields,
      }).success,
    ).toBe(true);
    expect(
      RunnerCallEventSchema.safeParse({
        type: 'call_completed',
        ts: 1,
        ...context,
        status: 'failed',
        error: null,
        ...terminalFields,
      }).success,
    ).toBe(false);
    expect(
      RunnerCallEventSchema.safeParse({
        type: 'call_error',
        ts: 1,
        ...context,
        status: 'completed',
        error: { code: 'bad', message: 'bad' },
        ...terminalFields,
      }).success,
    ).toBe(false);
  });
});

describe('RunnerCallResultSchema', () => {
  it('keeps the aggregate result contract strict', () => {
    const result = {
      callId: 'call-1',
      role: 'implementer',
      backendKind: 'agent',
      status: 'completed',
      startedAt: 1,
      endedAt: 11,
      durationMs: 10,
      text: 'done',

      nativeSessionId: null,
      toolUses: [],
      warnings: [],
      error: null,
      partial: false,
    } as const;

    expect(RunnerCallResultSchema.safeParse(result).success).toBe(true);
    expect(RunnerCallResultSchema.safeParse({ ...result, extra: true }).success).toBe(false);
    expect(
      RunnerCallResultSchema.safeParse({
        ...result,
        partial: true,
      }).success,
    ).toBe(false);
    expect(
      RunnerCallResultSchema.safeParse({
        ...result,
        status: 'timeout',
        error: null,
        partial: true,
      }).success,
    ).toBe(false);
    expect(
      RunnerCallResultSchema.safeParse({
        ...result,
        status: 'timeout',
        error: { code: 'timeout', message: 'runner timed out' },
        partial: true,
      }).success,
    ).toBe(true);
  });
});
