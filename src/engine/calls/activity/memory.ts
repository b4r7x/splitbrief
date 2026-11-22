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
  emittedTarget: boolean;
}

const memoryByCall = new Map<string, Map<string, ToolActivityMemory>>();

export function retainToolDeltaActivity<T extends ActivityTargetDetails>(
  callId: string,
  toolUseId: string,
  activity: T & { stage: 'started' | 'updated' },
  inputState: 'delta' | 'incomplete' | 'recovered',
): (T & { stage: 'started' | 'updated' }) | null {
  let tools = memoryByCall.get(callId);
  const previous = tools?.get(toolUseId);
  const recovered = inputState === 'recovered';
  const hadEmittedTarget = previous?.emittedTarget === true;
  if (recovered && (hadEmittedTarget || activity.target === undefined)) return null;

  const retained =
    activity.target === undefined && previous?.details.target !== undefined
      ? { ...activity, ...previous.details }
      : activity;
  const { kind, label, target, description, moreLines, redacted } = retained;
  if (inputState === 'incomplete' && target === undefined) return null;
  const learnedTarget =
    previous !== undefined &&
    !previous.updated &&
    previous.details.target === undefined &&
    target !== undefined;
  const updated = activity.stage === 'updated' || learnedTarget;
  const emitRow = recovered || !updated || previous?.updated !== true;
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
    emittedTarget: hadEmittedTarget || (emitRow && target !== undefined),
  });
  return emitRow ? { ...retained, stage: updated ? 'updated' : 'started' } : null;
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
