export function activityBatchKey(firstOccurrence: number, callId: string): string {
  return `activity-batch:${firstOccurrence}:${callId}`;
}
