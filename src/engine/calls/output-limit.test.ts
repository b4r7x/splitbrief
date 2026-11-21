import { describe, expect, it } from 'vitest';
import {
  createRunnerCallDeltaLimiter,
  formatLimitSize,
  RUNNER_CALL_OUTPUT_MAX_BYTES,
  RUNNER_CALL_TOOL_USE_MAX_ITEMS,
  runnerCallItemLimit,
  runnerCallLimitError,
  runnerCallLimitWarning,
  runnerCallLineOutputLimit,
  runnerCallToolUseCountLimit,
  runnerCallToolUseStopLimit,
} from './output-limit.js';

describe('formatLimitSize', () => {
  it('writes a whole number of MiB as MB', () => {
    expect(formatLimitSize(1_048_576)).toBe('1 MB');
  });

  it('writes a whole number of KiB as KB', () => {
    expect(formatLimitSize(262_144)).toBe('256 KB');
  });

  it('writes any other size in bytes', () => {
    expect(formatLimitSize(1000)).toBe('1000 bytes');
  });
});

describe('runnerCallLineOutputLimit', () => {
  it('writes the skipped line as one sentence with its size', () => {
    const limit = runnerCallLineOutputLimit({
      code: 'stderr_line_overflow',
      label: 'the tool error output',
      lineBytes: 9_000,
      maxLineBytes: 8 * 1024,
    });

    expect(limit).toMatchObject({
      code: 'stderr_line_overflow',
      message: 'A line of the tool error output longer than 8 KB was skipped.',
      bytesSeen: 9_000,
      maxBytes: 8 * 1024,
    });
  });
});

describe('createRunnerCallDeltaLimiter', () => {
  it.each([
    [1, '', ''],
    [-1, 'x', ''],
    [0, 'x', ''],
    [3, 'ascii', 'asc'],
    [2, 'éx', 'é'],
    [3, '€x', '€'],
    [4, '🙂x', '🙂'],
    [4, 'a🙂x', 'a'],
  ])('call prefix respects a %i byte boundary for %j', (maxBytes, input, expected) => {
    const limiter = createRunnerCallDeltaLimiter({
      code: 'runner_call_text_limit',
      label: 'The reply',
      maxBytes,
    });

    const accepted = limiter.accept(input);

    expect(accepted.text).toBe(expected);
    if (input === '') {
      expect(accepted.limit).toBeNull();
    } else {
      expect(accepted.limit?.bytesSeen).toBe(Buffer.byteLength(input, 'utf8'));
    }
  });

  it('keeps a prefix of the limit and names the reply in the byte-limit sentence', () => {
    const limiter = createRunnerCallDeltaLimiter({
      code: 'runner_call_text_limit',
      label: 'The reply',
      maxBytes: RUNNER_CALL_OUTPUT_MAX_BYTES,
    });

    const accepted = limiter.accept('x'.repeat(RUNNER_CALL_OUTPUT_MAX_BYTES + 10));

    expect(Buffer.byteLength(accepted.text, 'utf8')).toBe(RUNNER_CALL_OUTPUT_MAX_BYTES);
    expect(accepted.limit).toMatchObject({
      code: 'runner_call_text_limit',
      message: 'The reply was larger than 1 MB and was not kept in full.',
    });
  });
});

describe('runnerCallItemLimit', () => {
  it('names the kept items as one sentence', () => {
    const limit = runnerCallItemLimit({
      code: 'runner_call_warning_count_limit',
      label: 'warnings',
      maxItems: 256,
    });

    expect(limit).toMatchObject({
      code: 'runner_call_warning_count_limit',
      message: 'Only the first 256 warnings of this call are kept.',
    });
  });
});

describe('runnerCallToolUseCountLimit', () => {
  it('writes the record bound as one sentence with no recent tool calls', () => {
    const limit = runnerCallToolUseCountLimit();

    expect(limit).toEqual({
      code: 'runner_call_tool_use_count_limit',
      message: `Only the first ${RUNNER_CALL_TOOL_USE_MAX_ITEMS} tool calls of this call are kept.`,
    });
  });
});

describe('runnerCallToolUseStopLimit', () => {
  const toolUses = [
    { id: 'tool-1', name: 'read_file', input: { path: 'a.ts' } },
    { id: 'tool-2', name: 'read_file', input: { path: 'b.ts' } },
  ];

  it('names the configured number and keeps the recent tool calls in the call error', () => {
    const limit = runnerCallToolUseStopLimit(10, toolUses);
    const error = runnerCallLimitError(limit);

    expect(error.code).toBe('runner_call_tool_use_stop');
    expect(limit.message).toBe(
      'The call reached the maxToolCalls limit of 10 tool calls and was stopped.',
    );
    expect(runnerCallLimitWarning(limit).message).not.toContain('Recent tool calls');
    expect(error.message).toContain(limit.message);
    expect(error.message).toContain('Recent tool calls');
    expect(error.message).toContain('b.ts');
  });
});

describe('runnerCallLimitWarning', () => {
  it('notes every output limit on the debug surface, off the activity block', () => {
    const limit = runnerCallItemLimit({
      code: 'runner_call_warning_count_limit',
      label: 'warnings',
      maxItems: 256,
    });

    expect(runnerCallLimitWarning(limit)).toEqual({
      code: 'runner_call_warning_count_limit',
      severity: 'debug',
      source: 'system',
      surface: 'debug',
      message: limit.message,
    });
  });
});
