import type { z } from 'zod';
import type { RunnerCallActivityKindSchema } from '../schema.js';

export type RunnerCallActivityKind = Exclude<
  z.infer<typeof RunnerCallActivityKindSchema>,
  'session'
>;

interface ActivityTargetDetails {
  kind: RunnerCallActivityKind;
  label: string;
  target?: string | undefined;
  redacted: boolean;
  description?: string | undefined;
  moreLines?: number | undefined;
}

interface ToolActivityMemory {
  details: ActivityTargetDetails;
  updated: boolean;
}

const memoryByCall = new Map<string, Map<string, ToolActivityMemory>>();

export function retainToolDeltaActivity<T extends ActivityTargetDetails>(
  callId: string,
  toolUseId: string,
  activity: T & { stage: 'started' | 'updated' },
  incomplete: boolean,
): (T & { stage: 'started' | 'updated' }) | null {
  let tools = memoryByCall.get(callId);
  const previous = tools?.get(toolUseId);
  const retained =
    activity.target === undefined && previous?.details.target !== undefined
      ? { ...activity, ...previous.details }
      : activity;
  const { kind, label, target, description, moreLines, redacted } = retained;
  if (incomplete && target === undefined) return null;
  const learnedTarget =
    previous !== undefined &&
    !previous.updated &&
    previous.details.target === undefined &&
    target !== undefined;
  const updated = activity.stage === 'updated' || learnedTarget;
  if (tools === undefined) {
    tools = new Map();
    memoryByCall.set(callId, tools);
  }
  tools.set(toolUseId, {
    details: {
      kind,
      label,
      redacted,
      ...(target !== undefined && { target }),
      ...(description !== undefined && { description }),
      ...(moreLines !== undefined && { moreLines }),
    },
    updated: updated || previous?.updated === true,
  });
  return updated && previous?.updated === true
    ? null
    : { ...retained, stage: updated ? 'updated' : 'started' };
}

export function releaseToolUseActivityMemory(callId: string, toolUseId: string | null): void {
  if (toolUseId === null) return;
  const tools = memoryByCall.get(callId);
  if (tools === undefined) return;
  tools.delete(toolUseId);
  if (tools.size === 0) memoryByCall.delete(callId);
}

export function releaseCallActivityMemory(callId: string): void {
  memoryByCall.delete(callId);
}
