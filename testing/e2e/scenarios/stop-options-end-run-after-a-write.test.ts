import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { guidanceConsult } from '#testing/helpers/typed-planner.js';
import {
  CODEX_DONE,
  endRunAfterAWrite,
  type EndRunCase,
  type EndRunTerminal,
} from '../helpers/end-run-after-a-write.js';
import { STEERING_WAIT } from '../helpers/steer-e2e-workflow.js';
import {
  GREET_FILE,
  GREET_SOURCE,
  MARKER_FILE,
  MARKER_SOURCE,
  PLAN_ANSWER,
} from '../helpers/stop-continue-fixture.js';

const writeFile = (file: string, source: string) =>
  `fs.writeFileSync(${JSON.stringify(file)}, ${JSON.stringify(source)});`;
const hold = (started: string) => `fs.writeFileSync(${JSON.stringify(started)}, '');
setInterval(() => {}, 1000);`;

/** The first call writes the marker and finishes, its check fails, and the consult asks for a retry that writes the greeting and holds. */
const RETRY: EndRunCase = {
  implementer: (started) => `fs.mkdirSync('src', { recursive: true });
if (call === 1) {
  ${writeFile(MARKER_FILE, MARKER_SOURCE)}
  ${CODEX_DONE}
  process.exit(0);
}
${writeFile(GREET_FILE, GREET_SOURCE)}
${hold(started)}`,
  check: () => "console.error('greet is wrong');\nprocess.exit(1);\n",
  consult: () =>
    `(prompt) => /^# Consult on a failing task$/m.test(prompt) ? ${JSON.stringify(JSON.stringify(guidanceConsult()))} : undefined`,
  files: [MARKER_FILE, GREET_FILE],
};

/** A consult answer that rewrites the brief and keeps its criteria and checks. */
const REWRITE_ANSWER = {
  answer: {
    diagnosis: 'The brief asks for too little.',
    action: 'rewrite-task',
    task: { ...PLAN_ANSWER.result.tasks[0], title: 'Rewrite the greeting helper' },
  },
};

/** The first call writes the marker and finishes, its check fails, and the consult rewrites the brief; the rewritten brief's first call writes the greeting and holds. */
const REWRITTEN: EndRunCase = {
  ...RETRY,
  consult: () =>
    `(prompt) => /^# Consult on a failing task$/m.test(prompt) ? ${JSON.stringify(JSON.stringify(REWRITE_ANSWER))} : undefined`,
};

/** The first call writes nothing and finishes, and the consult it earns holds. */
const CONSULTING: EndRunCase = {
  implementer: () => `${CODEX_DONE}
process.exit(0);`,
  consult: (started) => `(prompt) => {
  if (!/^# Consult on a failing task$/m.test(prompt)) return undefined;
  fs.writeFileSync(${JSON.stringify(started)}, '');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 180_000);
  return undefined;
}`,
  files: [MARKER_FILE, GREET_FILE],
};

/** The first call writes the marker and holds; the call after Resume writes the greeting and holds. */
const RESUMED: EndRunCase = {
  implementer: (started) => `fs.mkdirSync('src', { recursive: true });
if (call === 1) {
  ${writeFile(MARKER_FILE, MARKER_SOURCE)}
  ${hold(started)}
} else {
  ${writeFile(GREET_FILE, GREET_SOURCE)}
  setInterval(() => {}, 1000);
}`,
  files: [MARKER_FILE, GREET_FILE],
};

/** The call writes both files and finishes; the brief's check holds. */
const CHECKING: EndRunCase = {
  implementer: () => `fs.mkdirSync('src', { recursive: true });
${writeFile(MARKER_FILE, MARKER_SOURCE)}
${writeFile(GREET_FILE, GREET_SOURCE)}
${CODEX_DONE}
process.exit(0);`,
  check: (started) => `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(started)}, '');
setInterval(() => {}, 1000);
`,
  files: [MARKER_FILE, GREET_FILE],
};

/** Opens the Stop options, selects End run and chooses it; returns the screen with End run selected. */
async function endFromStopOptions(terminal: EndRunTerminal): Promise<string> {
  terminal.write('\x1b');
  await expect.poll(terminal.screen, STEERING_WAIT).toContain('Stop options');
  await expect.poll(terminal.screen, STEERING_WAIT).toContain('▌ Stop now');
  for (const row of ['Pause after this brief', 'End run']) {
    terminal.write('\x1b[B');
    await expect.poll(terminal.screen, STEERING_WAIT).toContain(`▌ ${row}`);
  }
  const screen = terminal.screen();
  terminal.write('\r');
  return screen;
}

/** Stops the first call with Stop now, resumes the run, and waits for the resumed call to write. */
async function stopAndResume(terminal: EndRunTerminal): Promise<void> {
  terminal.write('\x1b');
  await expect.poll(terminal.screen, STEERING_WAIT).toContain('▌ Stop now');
  terminal.write('\r');
  await expect.poll(terminal.screen, STEERING_WAIT).toMatch(/▌ Resume\s+continue this run/u);
  terminal.write('\r');
  await expect
    .poll(() => existsSync(join(terminal.projectDir, GREET_FILE)), STEERING_WAIT)
    .toBe(true);
  await expect.poll(terminal.screen, STEERING_WAIT).toContain('Message BUILD on T001');
}

const endRunRow = (screen: string) =>
  screen.split('\n').find((line) => line.includes('▌ End run')) ?? '';

describe('the End run row of the Stop options while the running brief has written a file', () => {
  it('says keep changes only while the written file is still in the project after End run', async () => {
    let screen = '';
    const { inProject } = await endRunAfterAWrite(
      useTrustHome('end-run-row-home'),
      async (terminal) => {
        screen = await endFromStopOptions(terminal);
      },
    );

    expect(endRunRow(screen).includes('keep changes')).toBe(inProject[MARKER_FILE]);
  });

  it('says keep changes during a retry, and End run keeps the first call’s file and takes back the retry’s', async () => {
    let screen = '';
    const { inProject } = await endRunAfterAWrite(
      useTrustHome('end-run-row-retry-home'),
      async (terminal) => {
        screen = await endFromStopOptions(terminal);
      },
      RETRY,
    );

    expect(inProject).toEqual({ [MARKER_FILE]: true, [GREET_FILE]: false });
    expect(endRunRow(screen)).toContain('close this run; keep changes');
  });

  it('promises in the End run row and the title the replaced attempt’s file that End run keeps during the first call of a rewritten brief', async () => {
    let screen = '';
    const { inProject } = await endRunAfterAWrite(
      useTrustHome('end-run-row-rewritten-home'),
      async (terminal) => {
        await expect.poll(terminal.screen, STEERING_WAIT).toContain('PLAN → T001: rewrote T001');
        screen = await endFromStopOptions(terminal);
      },
      REWRITTEN,
    );
    const stays = inProject[MARKER_FILE] === true || inProject[GREET_FILE] === true;

    expect({
      endRun: endRunRow(screen).includes('close this run; keep changes'),
      title: screen.includes('Changes stay.'),
      stays,
    }).toEqual({ endRun: stays, title: stays, stays });
  });

  it('says keep changes during a resumed call, and End run keeps the file from before the stop and takes back the resumed call’s', async () => {
    let screen = '';
    const { inProject } = await endRunAfterAWrite(
      useTrustHome('end-run-row-resumed-home'),
      async (terminal) => {
        await stopAndResume(terminal);
        screen = await endFromStopOptions(terminal);
      },
      RESUMED,
    );

    expect(inProject).toEqual({ [MARKER_FILE]: true, [GREET_FILE]: false });
    expect(endRunRow(screen)).toContain('close this run; keep changes');
  });

  it('says keep changes during the brief’s checks, and End run keeps every file the brief wrote', async () => {
    let screen = '';
    const { inProject } = await endRunAfterAWrite(
      useTrustHome('end-run-row-checks-home'),
      async (terminal) => {
        screen = await endFromStopOptions(terminal);
      },
      CHECKING,
    );

    expect(inProject).toEqual({ [MARKER_FILE]: true, [GREET_FILE]: true });
    expect(endRunRow(screen)).toContain('close this run; keep changes');
  });
});

describe('the Stop options during the consult after a first call that wrote nothing', () => {
  it('promise no kept changes, and End run leaves no file in the project', async () => {
    let screen = '';
    const { inProject } = await endRunAfterAWrite(
      useTrustHome('end-run-row-consult-home'),
      async (terminal) => {
        screen = await endFromStopOptions(terminal);
      },
      CONSULTING,
    );
    const stopNowRow = screen.split('\n').find((line) => line.includes('Stop now')) ?? '';

    expect(inProject).toEqual({ [MARKER_FILE]: false, [GREET_FILE]: false });
    expect({
      stopNow: stopNowRow.includes('stop execution; keep the run open'),
      title: screen.includes('Changes stay.'),
      endRun: endRunRow(screen).includes('keep changes'),
    }).toEqual({ stopNow: true, title: false, endRun: false });
  });
});
