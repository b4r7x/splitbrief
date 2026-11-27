import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, vi } from 'vitest';
import { loadConfig } from '../../../src/core/config/load/io.js';
import { writeConfig } from '#testing/helpers/config-io.js';
import { sessionsRoot } from '../../../src/core/paths.js';
import type { IsolationStrategy } from '../../../src/core/schemas/enums.js';
import type { PlanProposal } from '../../../src/core/schemas/plan.js';
import { shellQuoteArg } from '../../../src/utils/shell-quote.js';
import { activateSafeCliShimPath } from '#testing/helpers/compatible-cli-shim.js';
import { makePlanProposal, makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { guidanceConsult, passingVerdict } from '#testing/helpers/typed-planner.js';
import {
  cli,
  createStopContinueFixture,
  type StopContinueFixture,
} from './stop-continue-fixture.js';

export const ALPHA_FILE = 'src/alpha.mjs';
const alpha = makeTaskSpec({
  id: 'T001',
  title: 'Add the alpha value',
  intent: 'Return the alpha value.',
  criteria: ['C1'],
  suggestedFiles: [ALPHA_FILE],
  checks: [{ id: 'T001-K1', kind: 'test', value: ALPHA_FILE }],
});
export const plan = makePlanProposal({
  summary: 'Add one value.',
  decisions: [],
  criteria: [{ id: 'C1', text: 'Alpha is the string alpha.', checkIds: ['T001-K1'] }],
  tasks: [alpha],
});
const BETA_FILE = 'src/beta.mjs';
/** T002 depends on T001, so a skipped T001 halts T002 on its dependency. */
export const dependentPlan = makePlanProposal({
  summary: 'Add two values.',
  decisions: [],
  criteria: [
    { id: 'C1', text: 'Alpha is the string alpha.', checkIds: ['T001-K1'] },
    { id: 'C2', text: 'Beta is the string beta.', checkIds: ['T002-K1'] },
  ],
  tasks: [
    alpha,
    makeTaskSpec({
      id: 'T002',
      title: 'Add the beta value',
      intent: 'Return the beta value.',
      criteria: ['C2'],
      dependsOn: [alpha.id],
      suggestedFiles: [BETA_FILE],
      checks: [{ id: 'T002-K1', kind: 'test', value: BETA_FILE }],
    }),
  ],
});
/**
 * A project whose implementer writes T001's file and reports done, whose check fails on it, and whose
 * planner crashes on the consult, so T001 halts on the failed planner call after its file landed.
 * The caller keeps both values for its cleanup before it starts the run.
 */
export function consultFailureHaltFixture(
  planned: PlanProposal,
  {
    retryBeforeHalt = false,
    isolation,
  }: { retryBeforeHalt?: boolean; isolation?: IsolationStrategy } = {},
): {
  fixture: StopContinueFixture;
  restorePath: () => void;
} {
  const [first] = planned.tasks;
  if (first === undefined) throw new Error('Expected a brief to halt on');
  const fixture = createStopContinueFixture(() => '', {
    ...(isolation !== undefined && { isolation }),
  });
  const restorePath = activateSafeCliShimPath(fixture.tmpDir);
  const offlinePath = join(fixture.tmpDir, 'offline.mjs');
  writeFileSync(
    offlinePath,
    "globalThis.fetch = async () => { throw new Error('E2E network disabled'); };\n",
  );
  vi.stubEnv('NODE_OPTIONS', `--import=${pathToFileURL(offlinePath).href}`);
  const plannerPath = join(fixture.tmpDir, 'planner.mjs');
  const implementerPath = join(fixture.tmpDir, 'implementer.mjs');
  const failingCheckPath = join(fixture.tmpDir, 'failing-check.mjs');
  const guidedPath = join(fixture.tmpDir, 'guided');
  // The check fails while the brief's file is in the workspace, so a run that skipped it passes.
  writeFileSync(
    failingCheckPath,
    `import { existsSync } from 'node:fs';
if (existsSync(${JSON.stringify(ALPHA_FILE)})) {
  console.error('alpha is wrong');
  process.exit(1);
}
`,
  );
  const passing = passingVerdict({
    kind: 'final',
    taskIds: planned.tasks.map((task) => task.id),
    criterionIds: planned.criteria.map((criterion) => criterion.id),
  });
  writeFileSync(
    plannerPath,
    `import { existsSync, writeFileSync } from 'node:fs';
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const prompt = Buffer.concat(chunks).toString('utf8');
const heading = prompt.split('\\n').find((line) => line.startsWith('# '));
let answer;
if (prompt.includes('# Task Implementation Review') || prompt.includes('# Final Implementation Review')) {
  answer = ${JSON.stringify(passing)};
} else if (heading === '# Consult on a failing task' || heading === '# Consult continued') {
  const guidedPath = ${JSON.stringify(guidedPath)};
  if (${retryBeforeHalt} && !existsSync(guidedPath)) {
    writeFileSync(guidedPath, '');
    answer = ${JSON.stringify(guidanceConsult())};
  } else {
    process.stderr.write('The planner process crashed.\\n');
    process.exit(1);
  }
} else if (prompt.includes('# Plan the change')) {
  answer = ${JSON.stringify({ result: planned })};
} else {
  throw new Error('Unexpected prompt: ' + prompt);
}
process.stdout.write(JSON.stringify(answer));
`,
  );
  writeFileSync(
    implementerPath,
    `import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
for await (const _chunk of process.stdin);
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(ALPHA_FILE)}, "export const alpha = 'alpha';\\n");
const files = ${JSON.stringify(first.suggestedFiles)};
for (const file of files) {
  if (file === ${JSON.stringify(ALPHA_FILE)}) continue;
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, 'Brief output\\n');
}
console.log('Implemented T001');
console.log(JSON.stringify({ status: 'done', filesChanged: files, touchedNotSuggested: [], notes: null, decisions: [] }));
`,
  );
  const config = loadConfig(fixture.projectDir).config;
  if (config.planner.kind !== 'shell' || config.implementer.kind !== 'agent') {
    throw new Error('Expected local shell and agent fixture runners');
  }
  writeConfig(fixture.projectDir, {
    ...config,
    planner: { ...config.planner, args: [plannerPath] },
    implementer: { ...config.implementer, args: [implementerPath] },
    validation: { ...config.validation, testCommand: `node ${shellQuoteArg(failingCheckPath)}` },
  });
  return { fixture, restorePath };
}

/** Starts the run, which halts on the failed consult, and returns its session id. */
export async function startToHalt(fixture: StopContinueFixture): Promise<string> {
  const halted = await cli(fixture, ['start', 'smoke']);
  expect(halted.exitCode, `${halted.stdout}\n${halted.stderr}`).toBe(1);
  const [sessionId] = readdirSync(sessionsRoot(fixture.projectDir));
  if (sessionId === undefined) throw new Error('Missing session');
  return sessionId;
}
