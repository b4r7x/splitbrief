import { join } from 'node:path';
import { expect, it } from 'vitest';
import { makeBusRecorder } from '#testing/helpers/orchestrator-factories.js';
import type { ActionClass } from '../../../core/schemas/enums.js';
import { protectedWriteClass } from './action-classifier.js';
import { gateAction } from './gate-action.js';

const projectDir = '/tmp/splitbrief-classifier';

const cases: Array<{ path: string; expected: ActionClass | null }> = [
  { path: 'src/declared.ts', expected: null },
  { path: 'src/undeclared.ts', expected: null },
  { path: 'src/dependency.ts', expected: null },
  { path: 'docs/my file.md', expected: null },
  { path: './.git/HEAD', expected: 'destructive' },
  { path: '.splitbrief/.env.local', expected: 'destructive' },
  { path: join(projectDir, 'config/.env.local'), expected: 'sensitive_change' },
  { path: '.github\\workflows\\ci.yml', expected: 'sensitive_change' },
  { path: '.github/package.json', expected: 'sensitive_change' },
  { path: 'Jenkinsfile', expected: 'sensitive_change' },
  { path: '.npmrc', expected: 'sensitive_change' },
  { path: 'deploy.pem', expected: 'sensitive_change' },
  { path: 'config/server.key', expected: 'sensitive_change' },
  { path: 'packages/ui/package.json', expected: 'package_change' },
  { path: 'packages/ui/PNPM-LOCK.YAML', expected: 'package_change' },
];

it.each(cases)('classifies the actual write $path', async ({ path, expected }) => {
  expect(protectedWriteClass(path, projectDir)).toBe(expected);

  const describedPath = expected === 'package_change' ? 'src/declared.ts' : 'package.json';
  const input = {
    projectDir,
    sessionId: 'classifier',
    phase: 'implementing' as const,
    actionDescription: `write ${describedPath}`,
    targetPath: path,
    bus: makeBusRecorder().bus,
    callbacks: {
      onApprovalNeeded: async () => ({ approved: true }) as const,
      onComplete: () => {},
    },
  };
  const result = await gateAction(input);
  expect(result.allow).toBe(expected === null);
  expect(result.actionClass).toBe(expected ?? undefined);
});
