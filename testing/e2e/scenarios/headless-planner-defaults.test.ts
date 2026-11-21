import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import YAML from 'yaml';
import { cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { CONFIG_FILE, getSplitbriefPath } from '../../../src/core/paths.js';
import { readActive } from '../../../src/core/sessions/active-pointer.js';
import { readRunRecord } from '../../../src/core/sessions/run/record-io.js';
import { HeadlessJsonRecordSchema } from '../../../src/engine/events/public-json.js';
import { hydrateRun } from '../../../src/features/workflow/run-history.js';
import { eventsStore } from '../../../src/stores/workflow/events/state.js';
import {
  cli,
  createStopContinueFixture,
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
} from '../helpers/stop-continue-fixture.js';

it('CI reads the chosen defaults and reaches BUILD with an older shell planner config', async () => {
  const qa = [
    { question: 'Which file holds the greeting helper?', answer: GREET_FILE },
    { question: 'What style of greeting should it use?', answer: 'A short greeting' },
  ];
  const asking = JSON.stringify({
    result: {
      kind: 'questions',
      questions: qa.map(({ question, answer }, index) => ({
        id: `question-${index + 1}`,
        text: question,
        choices: index === 0 ? ['src/other.ts', answer] : null,
        default: answer,
      })),
    },
  });
  const target = createStopContinueFixture(
    () => `import { mkdirSync, writeFileSync } from 'node:fs';
for await (const chunk of process.stdin) void chunk;
mkdirSync('src', { recursive: true });
writeFileSync(${JSON.stringify(GREET_FILE)}, ${JSON.stringify(GREET_SOURCE)});
writeFileSync(${JSON.stringify(MARKER_FILE)}, ${JSON.stringify(MARKER_SOURCE)});
`,
    {
      consult: (tmpDir) => `(prompt) => {
  if (prompt.includes('Final Implementation Review')) return undefined;
  const { appendFileSync, existsSync } = process.getBuiltinModule('node:fs');
  const path = ${JSON.stringify(join(tmpDir, 'plan-inputs.ndjson'))};
  const firstCall = !existsSync(path);
  appendFileSync(path, JSON.stringify(prompt) + '\\n');
  return firstCall ? ${JSON.stringify(asking)} : undefined;
}`,
    },
  );

  try {
    const configPath = getSplitbriefPath(target.projectDir, CONFIG_FILE);
    const config = YAML.parseDocument(readFileSync(configPath, 'utf8'));
    config.setIn(['planner', 'capabilities', 'supportsConversationalPlanning'], false);
    writeFileSync(configPath, config.toString());

    const run = await cli(target, ['start', 'Add a greeting helper'], {
      json: true,
      timeoutMs: 60_000,
    });
    const records = run.stdout
      .split('\n')
      .filter(Boolean)
      .map((line) => HeadlessJsonRecordSchema.parse(JSON.parse(line)));
    expect(records).not.toContainEqual(expect.objectContaining({ type: 'input_required' }));
    expect(run.exitCode, run.stderr).toBe(0);
    const events = records.flatMap((record) => (record.type === 'event' ? [record.data] : []));
    const replies = events.flatMap((event) =>
      event.type === 'user_message' && event.qa !== undefined ? [event.qa] : [],
    );
    expect(replies).toEqual([qa]);
    expect(events).toContainEqual(expect.objectContaining({ type: 'implementer_generate_done' }));

    const prompts = readFileSync(join(target.tmpDir, 'plan-inputs.ndjson'), 'utf8')
      .trimEnd()
      .split('\n')
      .map((line): unknown => JSON.parse(line));
    expect(prompts).toHaveLength(2);
    const answer = replies[0]
      ?.map((pair, index) => `${index + 1}. ${pair.question}\n${pair.answer}`)
      .join('\n\n');
    expect(prompts[1]).toContain(`User:\n${answer}`);

    const projectDir = target.projectDir;
    const sessionId = readActive(projectDir);
    if (sessionId === null) throw new Error('The CLI did not save the run.');
    await hydrateRun(readRunRecord({ projectDir, sessionId }, false));
    const history = eventsStore
      .get()
      .events.filter((event) => event.type === 'user_message' && event.qa !== undefined);
    expect(history).toEqual([expect.objectContaining({ qa, text: answer })]);
  } finally {
    cleanupTempDir(target.tmpDir);
  }
});
