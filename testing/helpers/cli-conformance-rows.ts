import { join } from 'node:path';
import type { UnregisteredCliCandidate } from '../../scripts/conformance/cli/candidate-contract.js';
import { CLI_CONFORMANCE_CANDIDATES as claudeCodeCandidates } from '../../scripts/conformance/cli/candidates/claude-code.js';
import { CLI_CONFORMANCE_CANDIDATES as codexCandidates } from '../../scripts/conformance/cli/candidates/codex.js';
import { CLI_CONFORMANCE_CANDIDATES as opencodeCandidates } from '../../scripts/conformance/cli/candidates/opencode.js';
import { CLI_CONFORMANCE_CANDIDATES as copilotCandidates } from '../../scripts/conformance/cli/candidates/copilot.js';
import { CLI_CONFORMANCE_CANDIDATES as kiloCodeCandidates } from '../../scripts/conformance/cli/candidates/kilo-code.js';
import { CLI_CONFORMANCE_CANDIDATES as cursorCandidates } from '../../scripts/conformance/cli/candidates/cursor.js';
import { CLI_CONFORMANCE_CANDIDATES as commandCodeCandidates } from '../../scripts/conformance/cli/candidates/command-code.js';

const CANDIDATES_DIR = join(import.meta.dirname, '../../scripts/conformance/cli/candidates');

type ConformanceModule = Readonly<{
  modulePath: string;
  candidates: readonly UnregisteredCliCandidate[];
}>;

export const CONFORMANCE_MODULES: readonly ConformanceModule[] = [
  {
    modulePath: join(CANDIDATES_DIR, 'claude-code.ts'),
    candidates: claudeCodeCandidates,
  },
  { modulePath: join(CANDIDATES_DIR, 'codex.ts'), candidates: codexCandidates },
  { modulePath: join(CANDIDATES_DIR, 'opencode.ts'), candidates: opencodeCandidates },
  { modulePath: join(CANDIDATES_DIR, 'copilot.ts'), candidates: copilotCandidates },
  { modulePath: join(CANDIDATES_DIR, 'kilo-code.ts'), candidates: kiloCodeCandidates },
  { modulePath: join(CANDIDATES_DIR, 'cursor.ts'), candidates: cursorCandidates },
  {
    modulePath: join(CANDIDATES_DIR, 'command-code.ts'),
    candidates: commandCodeCandidates,
  },
];

export const CONFORMANCE_ROWS = CONFORMANCE_MODULES.flatMap((module) =>
  module.candidates.map((candidate) => ({
    ...candidate,
    modulePath: module.modulePath,
  })),
);
