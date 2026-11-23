import { createLineBuffer } from '../../../lib/process/line-buffer.js';
import type { SpawnPipeFatalSignal } from '../../../lib/process/spawn/types.js';
import { sanitizeTerminalDisplayText } from '../../../utils/display-text/sanitize.js';
import { runnerCallLineOutputLimit } from '../../calls/output-limit.js';
import type { RunnerCallRecorder } from '../../calls/recorder/types.js';
import { RUNNER_CALL_MESSAGE_MAX_LENGTH } from '../../calls/schema.js';
import type { TextChunkMarks } from '../../events/types.js';
import {
  type CustomRunnerRedactor,
  type CustomRunnerStreamingRedactor,
  type CustomRunnerToolInputRedactor,
  customRunnerRedactionValuesFor,
  createCustomRunnerStreamingRedactor,
  redactCustomRunnerParsedLine,
} from '../../runners/custom/redaction.js';
import {
  createCustomRunnerToolInputRedactor,
  customRunnerToolInputStateLimitError,
} from '../../runners/custom/tool-input-redaction.js';
import { classifySeatFailure, seatFailureRank } from '../../runners/seat-failure/classify.js';
import { createRetryAfterMask } from '../../runners/seat-failure/retry-after.js';
import type { ParsedLine, ParsedTextChannel } from '../../runners/types.js';
import type { ParsedLineRecorder } from '../parsed-line-recorder.js';

type SubagentLine = {
  line: ParsedLine;
  marks: Pick<TextChunkMarks, 'continues'> | undefined;
};

/** What the steps of the stream change in place while the call runs. */
type RedactedStreamState = {
  /** The channel of the main-loop text that the stdout redactor holds. */
  stdoutChannel: ParsedTextChannel;
  stderrPrefix: string;
  readonly subagentRedactors: Map<string, CustomRunnerStreamingRedactor>;
  /** Subagent lines that wait while the stdout redactor holds main-loop text. */
  readonly pendingSubagentLines: SubagentLine[];
};

/**
 * The redacted output of one runner call. Each redactor holds a tail that can start a protected
 * value until more text or the close of the call releases it.
 */
export type RedactedStream = {
  readonly redact: CustomRunnerRedactor | undefined;
  readonly redactCredential: (value: string) => string;
  readonly protectedValues: readonly string[];
  readonly parsedRecorder: ParsedLineRecorder;
  readonly stdoutRedactor: CustomRunnerStreamingRedactor;
  readonly toolInputRedactor: CustomRunnerToolInputRedactor | undefined;
  readonly stderrRedactor: CustomRunnerStreamingRedactor;
  readonly stderrBuffer: ReturnType<typeof createRunnerCallStderrBuffer>;
  readonly stderrRefusal: ReturnType<typeof createStderrRefusal>;
  readonly onStderr: ((chunk: string) => void) | undefined;
  readonly state: RedactedStreamState;
};

export function createRedactedStream(input: {
  redact: CustomRunnerRedactor | undefined;
  redactCredential: (value: string) => string;
  credentialValues: readonly string[];
  recorder: RunnerCallRecorder;
  parsedRecorder: ParsedLineRecorder;
  onStderr: ((chunk: string) => void) | undefined;
}): RedactedStream {
  const { redact, redactCredential } = input;
  const protectedValues = [...input.credentialValues, ...customRunnerRedactionValuesFor(redact)];
  return {
    redact,
    redactCredential,
    protectedValues,
    parsedRecorder: input.parsedRecorder,
    stdoutRedactor: createCustomRunnerStreamingRedactor(redactCredential, protectedValues),
    toolInputRedactor:
      redact === undefined
        ? undefined
        : createCustomRunnerToolInputRedactor(redactCredential, protectedValues),
    stderrRedactor: createCustomRunnerStreamingRedactor(redactCredential, protectedValues),
    stderrBuffer: createRunnerCallStderrBuffer(input.recorder),
    stderrRefusal: createStderrRefusal(),
    onStderr: input.onStderr,
    state: {
      stdoutChannel: 'stdout',
      stderrPrefix: '',
      subagentRedactors: new Map(),
      pendingSubagentLines: [],
    },
  };
}

function emitSubagentParsed(
  stream: RedactedStream,
  line: ParsedLine,
  marks?: Pick<TextChunkMarks, 'continues'>,
): void {
  if (stream.stdoutRedactor.hasHeld()) {
    stream.state.pendingSubagentLines.push({ line, marks });
    return;
  }
  stream.parsedRecorder.apply(line, marks);
}

function drainSubagentText(stream: RedactedStream, force = false): void {
  if (!force && stream.stdoutRedactor.hasHeld()) return;
  const pending = stream.state.pendingSubagentLines;
  while (pending.length > 0) {
    const next = pending.shift();
    if (next !== undefined) stream.parsedRecorder.apply(next.line, next.marks);
  }
}

function flushSubagentText(
  stream: RedactedStream,
  subagentIds: readonly string[] = [...stream.state.subagentRedactors.keys()],
): void {
  const { subagentRedactors } = stream.state;
  for (const subagentId of subagentIds) {
    const text = subagentRedactors.get(subagentId)?.flush() ?? '';
    subagentRedactors.delete(subagentId);
    if (text.length > 0) {
      emitSubagentParsed(stream, { text, channel: 'assistant', subagentId }, { continues: true });
    }
  }
}

function flushText(stream: RedactedStream): void {
  const text = stream.stdoutRedactor.flush();
  if (text.length > 0)
    stream.parsedRecorder.apply({ text, channel: stream.state.stdoutChannel }, { continues: true });
  drainSubagentText(stream);
}

function applyRedactedParsed(stream: RedactedStream, parsed: ParsedLine): void {
  const { parsedRecorder, stdoutRedactor, state } = stream;
  const parsedText = parsed.text;
  const redacted =
    stream.redact === undefined
      ? parsed
      : redactCustomRunnerParsedLine(parsed, stream.redactCredential);
  if (redacted.subagentId !== undefined && parsedText !== undefined) {
    const subagentId = redacted.subagentId;
    const existing = state.subagentRedactors.get(subagentId);
    const redactor =
      existing ??
      createCustomRunnerStreamingRedactor(stream.redactCredential, stream.protectedValues);
    if (existing === undefined) state.subagentRedactors.set(subagentId, redactor);
    const released = redactor.pushSplit(parsedText);
    if (released.held.length > 0) {
      emitSubagentParsed(
        stream,
        { text: released.held, channel: 'assistant', subagentId },
        { continues: true },
      );
    }
    emitSubagentParsed(stream, { ...redacted, text: released.value });
    return;
  }
  const channel = redacted.channel ?? (redacted.isResult ? 'result' : 'stdout');
  const isFinalBoundary = redacted.isResult === true || channel === 'result';
  const isStreamingText = channel === 'assistant' || channel === 'stdout';

  if (isFinalBoundary) flushSubagentText(stream);
  // The main-loop `tool_result` of a subagent's tool use ends that subagent.
  if (redacted.toolUse !== undefined) {
    flushSubagentText(
      stream,
      redacted.toolUse.flatMap((tool) => (tool.id === undefined ? [] : [tool.id])),
    );
  }

  if (isFinalBoundary && parsedText !== undefined) {
    const terminal = stdoutRedactor.flushBeforeTerminal(parsedText);
    if (terminal.before.length > 0) {
      parsedRecorder.apply(
        { text: terminal.before, channel: state.stdoutChannel },
        { continues: true },
      );
    }
    drainSubagentText(stream);
    parsedRecorder.apply({ ...redacted, text: terminal.value });
    return;
  } else if (!isStreamingText) {
    flushText(stream);
  }
  if (parsedText === undefined) {
    parsedRecorder.apply(redacted);
    return;
  }

  state.stdoutChannel = channel;
  const released = stdoutRedactor.pushSplit(parsedText);
  if (released.held.length > 0) {
    parsedRecorder.apply(
      { text: released.held, channel: state.stdoutChannel },
      { continues: true },
    );
  }
  drainSubagentText(stream, released.held.length > 0 || released.value.length > 0);
  parsedRecorder.apply({ ...redacted, text: released.value });
}

function flushToolInput(stream: RedactedStream): void {
  for (const parsed of stream.toolInputRedactor?.flush() ?? []) {
    applyRedactedParsed(stream, parsed);
  }
}

export function flushStdout(stream: RedactedStream): void {
  flushToolInput(stream);
  flushSubagentText(stream);
  flushText(stream);
  drainSubagentText(stream);
}

export function applyParsed(stream: RedactedStream, parsed: ParsedLine): void {
  for (const redacted of stream.toolInputRedactor?.apply(parsed) ?? [parsed]) {
    applyRedactedParsed(stream, redacted);
  }
}

function emitStderr(stream: RedactedStream, chunk: string): void {
  if (chunk.length === 0) return;
  const remaining = RUNNER_CALL_MESSAGE_MAX_LENGTH - stream.state.stderrPrefix.length;
  if (remaining > 0) stream.state.stderrPrefix += chunk.slice(0, remaining);
  stream.stderrRefusal.push(chunk);
  stream.stderrBuffer.push(chunk);
  stream.onStderr?.(chunk);
}

export function pushStderr(stream: RedactedStream, chunk: string): void {
  emitStderr(stream, stream.stderrRedactor.push(chunk));
}

export function flushStderr(stream: RedactedStream): string | undefined {
  emitStderr(stream, stream.stderrRedactor.flush());
  stream.stderrBuffer.flush();
  return stream.stderrRefusal.flush();
}

const STDERR_REFUSAL_LINE_MAX_LENGTH = 1000;
const STDERR_REFUSAL_WINDOW_STEP = STDERR_REFUSAL_LINE_MAX_LENGTH / 2;
const WORD_CHARACTER = /[\p{L}\p{N}_]/u;

function createStderrRefusal() {
  const mask = createRetryAfterMask();
  let tail = '';
  let beforeTail = '';
  let retained: { words: string; rank: number } | undefined;
  let pendingLimit: string | undefined;
  let lineLimit: string | undefined;
  let lineHasWords = false;

  function retain(words: string, rank: number): void {
    if (rank > (retained?.rank ?? 0)) retained = { words, rank };
  }

  function inspect(fragment: string): void {
    const words = sanitizeTerminalDisplayText(fragment).trim();
    if (words === '') return;
    lineHasWords = true;
    if (pendingLimit !== undefined && pendingLimit.length + 1 < STDERR_REFUSAL_LINE_MAX_LENGTH) {
      const next = words.slice(0, STDERR_REFUSAL_LINE_MAX_LENGTH - pendingLimit.length - 1);
      const joined = pendingLimit + '\n' + next;
      const combined = classifySeatFailure({ message: joined, source: 'stderr' });
      if (combined.class === 'rate-limited') retain(joined, seatFailureRank(combined));
    }
    const classification = classifySeatFailure({ message: words, source: 'stderr' });
    if (classification.class === 'account' && classification.cause === 'quota') {
      lineLimit ??= words;
    }
    retain(words, seatFailureRank(classification));
  }

  function window(line: string, start: number, end: number): string {
    let fragment = line.slice(start, end);
    const before = start === 0 ? beforeTail : line.charAt(start - 1);
    if (WORD_CHARACTER.test(before)) fragment = fragment.replace(/^[\p{L}\p{N}_]+/u, '');
    if (WORD_CHARACTER.test(line.charAt(end))) {
      fragment = fragment.replace(/[\p{L}\p{N}_]+$/u, '');
    }
    return fragment;
  }

  function append(segment: string): void {
    const line = tail + segment;
    let start = 0;
    while (line.length - start > STDERR_REFUSAL_LINE_MAX_LENGTH) {
      inspect(window(line, start, start + STDERR_REFUSAL_LINE_MAX_LENGTH));
      start += STDERR_REFUSAL_WINDOW_STEP;
    }
    if (start > 0) beforeTail = line.charAt(start - 1);
    tail = line.slice(start);
  }

  function finishLine(): void {
    inspect(window(tail, 0, tail.length));
    tail = '';
    beforeTail = '';
    if (lineHasWords) pendingLimit = lineLimit;
    lineLimit = undefined;
    lineHasWords = false;
  }

  function push(chunk: string): void {
    let offset = 0;
    for (const ending of chunk.matchAll(/\r\n?|\n/g)) {
      append(chunk.slice(offset, ending.index));
      finishLine();
      offset = ending.index + ending[0].length;
    }
    append(chunk.slice(offset));
  }

  return {
    push: (chunk: string) => push(mask.push(chunk)),
    flush(): string | undefined {
      push(mask.flush());
      finishLine();
      return retained?.words;
    },
  };
}

export function toolInputCapacityExceeded(stream: RedactedStream): boolean {
  return stream.toolInputRedactor?.hasExceededCapacity() === true;
}

export function toolInputCapacitySignal(stream: RedactedStream): SpawnPipeFatalSignal | undefined {
  return toolInputCapacityExceeded(stream)
    ? {
        state: 'protocol-failure',
        remediation: customRunnerToolInputStateLimitError().message,
      }
    : undefined;
}

const STDERR_LINE_MAX_BYTES = 8 * 1024;

function createRunnerCallStderrBuffer(recorder: RunnerCallRecorder): {
  push(chunk: string): void;
  flush(): void;
} {
  return createLineBuffer(
    (line) => {
      if (line.length > 0) recorder.stderr({ text: line });
    },
    {
      maxLineBytes: STDERR_LINE_MAX_BYTES,
      onOverflow: (overflow) => {
        const limit = runnerCallLineOutputLimit({
          code: 'stderr_line_overflow',
          label: 'the tool error output',
          lineBytes: overflow.lineBytes,
          maxLineBytes: STDERR_LINE_MAX_BYTES,
        });
        recorder.warning({
          warning: { code: limit.code, message: limit.message },
        });
      },
    },
  );
}
