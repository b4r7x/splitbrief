import { recomputeValidationSummary } from '../../src/core/evidence/ledger-state.js';
import type { EvidenceLedger, EvidenceTask } from '../../src/core/schemas/evidence.js';
import { nowIso } from '../../src/utils/format/time.js';

export function withUpdatedTask(
  ledger: EvidenceLedger,
  taskId: string,
  updater: (task: EvidenceTask) => EvidenceTask,
): EvidenceLedger {
  const tasks = ledger.tasks.map((t) => (t.id === taskId ? updater(structuredClone(t)) : t));
  return {
    ...ledger,
    tasks,
    validationSummary: recomputeValidationSummary(tasks),
    generatedAt: nowIso(),
  };
}
