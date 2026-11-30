import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { makePlannerHeartbeat } from '#testing/helpers/events/planner.js';
import {
  makeRunnerCallActivity,
  makeRunnerCallHeartbeat,
} from '#testing/helpers/events/runner-call.js';
import { sessionDir } from '../../../src/core/paths.js';
import { ensureSplitbriefDir, ensureSessionDir } from '../../../src/core/sessions/spec-files.js';
import { SessionLogEventEntrySchema } from '../../../src/core/schemas/session-log.js';
import type { EngineEvent, EngineEventOf } from '../../../src/engine/events/types.js';
import {
  createJsonlSink,
  isExcludedFromSessionLog,
} from '../../../src/engine/events/sinks/jsonl.js';
import { createStdoutJsonSink } from '../../../src/engine/events/sinks/stdout-json.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';

const sessionId = 'perf-session';
const sentinel = 'sk-sink-private-sentinel-74126';

function withTempProject<T>(prefix: string, run: (projectDir: string) => T): T {
  const projectDir = mkdtempSync(join(tmpdir(), prefix));
  try {
    ensureSplitbriefDir(projectDir);
    ensureSessionDir(projectDir, sessionId);
    return run(projectDir);
  } finally {
    rmSync(projectDir, { recursive: true, force: true });
  }
}

function forceGc(): void {
  globalThis.gc?.();
}

function workflowStarted(): EngineEventOf<'workflow_started'> {
  return {
    type: 'workflow_started',
    ts: 1,
    phase: 'idle',
    feature: `feature ${sentinel}`,
  };
}

function runnerActivity(index: number): EngineEventOf<'runner_call_activity'> {
  return makeRunnerCallActivity('planner-read', {
    ts: 1_000 + index,
    phase: 'planning',
    callId: `call-${index}`,
    sequence: index,
    activityId: `call-${index}:tool:1`,
    stage: 'completed',
    kind: 'command',
    label: `running echo ${sentinel}`,
    target: `echo ${sentinel}`,
    textPartial: `stdout ${sentinel}`,
    diagnosticPartial: `stderr ${sentinel}`,
    rawAvailable: true,
    expandId: `raw-${index}`,
    redacted: true,
  });
}

function runnerText(index: number): EngineEventOf<'runner_call_text_delta'> {
  return {
    type: 'runner_call_text_delta',
    ts: 2_000 + index,
    phase: 'planning',
    callId: `call-${index}`,
    role: 'planner',
    backendKind: 'cli',
    sequence: index,
    channel: 'assistant',
    text: `assistant ${sentinel} ${index}`,
  };
}

function warningEvent(index: number): EngineEventOf<'warning'> {
  return {
    type: 'warning',
    ts: 3_000 + index,
    phase: 'planning',
    message: `warning sk-abcdefghijklmnopqrst ${sentinel} ${index}`,
  };
}

function protectedPublicEvents(cycles: number): EngineEvent[] {
  const events: EngineEvent[] = [workflowStarted()];
  for (let index = 0; index < cycles; index += 1) {
    events.push(runnerText(index), runnerActivity(index), warningEvent(index));
  }
  return events;
}

describe.skipIf(process.env.SPLITBRIEF_PERF !== '1')('event sinks throughput perf', () => {
  it('retains public JSONL events while redacting credentials at event-sink scale', () => {
    withTempProject('splitbrief-jsonl-perf-', (projectDir) => {
      const sink = createJsonlSink({ projectDir, sessionId });
      const events = protectedPublicEvents(700);
      events.push(makePlannerHeartbeat({ ts: 4_000 }), makeRunnerCallHeartbeat({ ts: 4_001 }), {
        type: 'runner_call_tool_use',
        ts: 4_002,
        phase: 'planning',
        callId: 'call-0',
        role: 'planner',
        backendKind: 'cli',
        sequence: 1,
        stage: 'delta',
        toolUseId: 'tool-1',
        name: 'Bash',
        inputDelta: '{"command":',
      });

      forceGc();
      const startedAt = performance.now();
      for (const event of events) sink(event);
      const elapsedMs = performance.now() - startedAt;
      forceGc();

      const log = readFileSync(join(sessionDir(projectDir, sessionId), 'session.jsonl'), 'utf8');
      const records = log
        .split('\n')
        .filter(Boolean)
        .map((line) => SessionLogEventEntrySchema.parse(JSON.parse(line)));
      const recordTypes = records.map((record) => record.type);
      expect(recordTypes).toEqual(
        events.filter((event) => !isExcludedFromSessionLog(event)).map((event) => event.type),
      );
      expect(recordTypes).not.toContain('runner_call_text_delta');
      expect(recordTypes).not.toContain('planner_heartbeat');
      expect(recordTypes).not.toContain('runner_call_heartbeat');
      expect(recordTypes).not.toContain('runner_call_tool_use');
      expect(log).not.toContain(sentinel);
      expect(log).not.toContain('sk-abcdefghijklmnopqrst');
      expect(log).toContain('warning sk-***REDACTED*** sk-***REDACTED*** 0');
      expect(log).toContain('running echo sk-***REDACTED***');
      expect(elapsedMs).toBeLessThan(4_000);
    });
  });

  it('writes protected stdout JSON records at event-sink scale', () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(typeof chunk === 'string' ? chunk : chunk.toString());
      return true;
    });

    try {
      const sink = createStdoutJsonSink();
      const events = protectedPublicEvents(700);

      forceGc();
      const startedAt = performance.now();
      for (const event of events) sink(event);
      const elapsedMs = performance.now() - startedAt;
      forceGc();

      const output = writes.join('');
      const records = writes.map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
      expect(records.map((record) => record.type === 'event' && record.data.type)).toEqual(
        events.map((event) => event.type),
      );
      expect(output).not.toContain(sentinel);
      expect(output).not.toContain('sk-abcdefghijklmnopqrst');
      expect(output).toContain('assistant sk-***REDACTED*** 0');
      expect(output).toContain('running echo sk-***REDACTED***');
      expect(elapsedMs).toBeLessThan(3_000);
    } finally {
      spy.mockRestore();
    }
  });
});
