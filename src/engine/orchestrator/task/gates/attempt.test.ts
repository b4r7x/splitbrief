import { describe, expect, it } from 'vitest';
import { denialMessage } from './attempt.js';

describe('denialMessage', () => {
  it("reads a person's deny in words when the deny blocks the attempt", () => {
    const message = denialMessage({
      subject: 'Task',
      denial: {
        decision: {
          reason: 'user_denied',
          actionDescription: 'write .github/workflows/ci.yml',
          deniedFiles: ['.github/workflows/ci.yml'],
        },
        discardedFiles: ['.github/workflows/ci.yml'],
      },
      blocked: true,
    });

    expect(message).toBe(
      "Task changed files blocked by approval gate: you declined the write. SPLITBRIEF discarded this attempt's writes to .github/workflows/ci.yml.",
    );
  });

  it("reads a person's deny in words when the rest of the attempt goes ahead", () => {
    const message = denialMessage({
      subject: 'Task',
      denial: {
        decision: {
          reason: 'user_denied',
          actionDescription: 'write .env.local',
          deniedFiles: ['.env.local'],
        },
        discardedFiles: ['.env.local'],
      },
      blocked: false,
    });

    expect(message).toBe(
      "Approval gate denied .env.local: you declined the write. SPLITBRIEF discarded this attempt's writes to .env.local.",
    );
  });
});
