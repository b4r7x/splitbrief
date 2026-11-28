import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { makeTaskSpec } from '#testing/helpers/factories/plan.js';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { guidanceConsult, passingVerdict } from '#testing/helpers/typed-planner.js';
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

const EMPTY_CALL = `${CODEX_DONE}
process.exit(0);`;

/** The first call writes nothing and finishes, and the consult it earns holds. */
const CONSULTING: EndRunCase = {
  implementer: () => EMPTY_CALL,
  consult: (started) => `(prompt) => {
  if (!/^# Consult on a failing task$/m.test(prompt)) return undefined;
  fs.writeFileSync(${JSON.stringify(started)}, '');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 180_000);
  return undefined;
}`,
  files: [MARKER_FILE, GREET_FILE],
};

/** The first call writes nothing and finishes, and the pre-escalation hook before its consult holds. */
const ESCALATING: EndRunCase = {
  implementer: () => EMPTY_CALL,
  escalationHook: (started) => `import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(started)}, '');
setInterval(() => {}, 1000);
`,
  files: [MARKER_FILE, GREET_FILE],
};

const SNAPSHOT_FILE = 'src/greet.snap';
const UPDATED_SNAPSHOT = 'hello world\n';
const GREET_TEST_FILE = 'src/greet.test.mjs';
/** A snapshot test that writes the snapshot it finds changed and fails, so the user reviews it. */
const GREET_TEST = `import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
test('greet matches its snapshot', () => {
  writeFileSync(${JSON.stringify(SNAPSHOT_FILE)}, ${JSON.stringify(UPDATED_SNAPSHOT)});
  throw new Error('the snapshot changed; review ${SNAPSHOT_FILE}');
});
`;

/** The final review of T001 fails and asks for the fix brief T002, checked by the snapshot test. */
const FIX_REVIEW = {
  ...passingVerdict({ kind: 'final', taskIds: ['T001'], criterionIds: ['C1'] }),
  tasks: [{ id: 'T001', plan: 'partial', note: '' }],
  criteria: [{ id: 'C1', status: 'fail', evidence: '' }],
  findings: [
    {
      id: 'F1',
      kind: 'defect',
      severity: 'blocking',
      taskId: 'T001',
      criterionId: 'C1',
      file: GREET_FILE,
      line: null,
      text: 'greet has no snapshot test run.',
      acceptance: 'The greeting snapshot test passes.',
      checkIds: null,
    },
  ],
  fixTasks: [
    {
      ...makeTaskSpec({
        id: 'T002',
        title: 'Keep the greeting snapshot',
        intent: 'Make the greeting match its snapshot.',
        suggestedFiles: [GREET_FILE],
        contextFiles: [GREET_TEST_FILE, SNAPSHOT_FILE],
        checks: [{ id: 'T002-K1', kind: 'cmd', value: `node --test ${GREET_TEST_FILE}` }],
      }),
      findingIds: ['F1'],
    },
  ],
};

/**
 * The first call writes the brief's files, the snapshot and its test, and its checks pass; the
 * final review asks for a fix brief. The fix brief's call writes nothing, its check updates the
 * snapshot and fails, and the pre-escalation hook before its consult holds.
 */
const FIX_CHECK_REWRITES: EndRunCase = {
  implementer: () => `fs.mkdirSync('src', { recursive: true });
if (call === 1) {
  ${writeFile(MARKER_FILE, MARKER_SOURCE)}
  ${writeFile(GREET_FILE, GREET_SOURCE)}
  ${writeFile(SNAPSHOT_FILE, 'hello\n')}
  ${writeFile(GREET_TEST_FILE, GREET_TEST)}
}
${EMPTY_CALL}`,
  consult: () =>
    `(prompt) => prompt.includes('Final Implementation Review') ? ${JSON.stringify(JSON.stringify(FIX_REVIEW))} : undefined`,
  escalationHook: ESCALATING.escalationHook,
  taskId: 'T002',
  files: [MARKER_FILE, GREET_FILE, SNAPSHOT_FILE],
};

/** The file the planner writes when it answers the consult with `verify`; the snapshot test reads it. */
const verifyAnswered = (started: string) => join(dirname(started), 'verify-answered');

/**
 * The first call writes the brief's files and a snapshot test that fails, and the final review
 * asks for the fix brief T002. No T002 call writes. The first consult answers guidance, and the
 * consult after the retry answers `verify`. Only from then on does the snapshot test rewrite the
 * snapshot before it fails. The consult after the verify holds.
 */
const VERIFY_AFTER_A_RETRY: EndRunCase = {
  implementer: (started) => `fs.mkdirSync('src', { recursive: true });
if (call === 1) {
  ${writeFile(MARKER_FILE, MARKER_SOURCE)}
  ${writeFile(GREET_FILE, GREET_SOURCE)}
  ${writeFile(SNAPSHOT_FILE, 'hello\n')}
  ${writeFile(
    GREET_TEST_FILE,
    `import { existsSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
test('greet matches its snapshot', () => {
  if (existsSync(${JSON.stringify(verifyAnswered(started))})) writeFileSync(${JSON.stringify(SNAPSHOT_FILE)}, ${JSON.stringify(UPDATED_SNAPSHOT)});
  throw new Error('the snapshot changed; review ${SNAPSHOT_FILE}');
});
`,
  )}
}
${EMPTY_CALL}`,
  consult: (started) => `await (async () => {
  const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
  const asked = ${JSON.stringify(join(dirname(started), 'consults'))};
  return (prompt) => {
    if (prompt.includes('Final Implementation Review')) return ${JSON.stringify(JSON.stringify(FIX_REVIEW))};
    if (!/^# Consult (on a failing task|continued)$/m.test(prompt)) return undefined;
    const consult = (existsSync(asked) ? Number(readFileSync(asked, 'utf8')) : 0) + 1;
    writeFileSync(asked, String(consult));
    if (consult === 1) return ${JSON.stringify(JSON.stringify(guidanceConsult()))};
    if (consult === 2) {
      writeFileSync(${JSON.stringify(verifyAnswered(started))}, '');
      return ${JSON.stringify(
        JSON.stringify({
          answer: {
            diagnosis: 'The snapshot may predate the fix brief.',
            action: 'verify',
            checkIds: ['T002-K1', 'T001-K1', 'T001-K2'],
            reason: 'Run the snapshot test again.',
          },
        }),
      )};
    }
    writeFileSync(${JSON.stringify(started)}, '');
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 180_000);
    return undefined;
  };
})()`,
  taskId: 'T002',
  files: [MARKER_FILE, GREET_FILE, SNAPSHOT_FILE],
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

describe.each([
  ['the consult', 'end-run-row-consult-home', CONSULTING],
  ['the pre-escalation hook', 'end-run-row-escalation-hook-home', ESCALATING],
])('the Stop options during %s after a first call that wrote nothing', (_step, home, run) => {
  it('promise no kept changes, and End run leaves no file in the project', async () => {
    let screen = '';
    const { inProject } = await endRunAfterAWrite(
      useTrustHome(home),
      async (terminal) => {
        screen = await endFromStopOptions(terminal);
      },
      run,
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

describe('the Stop options during the pre-escalation hook of a fix brief whose call wrote nothing and whose check rewrote a file', () => {
  it('promise the rewritten file in Stop now, and End run keeps it', async () => {
    let screen = '';
    let snapshot: string | undefined;
    await endRunAfterAWrite(
      useTrustHome('end-run-row-fix-check-write-home'),
      async (terminal) => {
        screen = await endFromStopOptions(terminal);
        await expect.poll(terminal.screen, STEERING_WAIT).toContain('stopped at T002');
        snapshot = readFileSync(join(terminal.projectDir, SNAPSHOT_FILE), 'utf8');
      },
      FIX_CHECK_REWRITES,
    );
    const stopNowRow = screen.split('\n').find((line) => line.includes('Stop now')) ?? '';

    expect({
      stopNow: /stop execution; keep [a-z ]+/u.exec(stopNowRow)?.[0].trim(),
      title: screen.includes('Changes stay.'),
      endRun: endRunRow(screen).includes('close this run; keep changes'),
      snapshot,
    }).toEqual({
      stopNow: 'stop execution; keep partial changes',
      title: true,
      endRun: true,
      snapshot: UPDATED_SNAPSHOT,
    });
  });
});

describe('the Stop options during the consult after a consult verify whose check rewrote a file after a retry', () => {
  it('promise the rewritten file in Stop now, and End run keeps it', async () => {
    let screen = '';
    let snapshot: string | undefined;
    await endRunAfterAWrite(
      useTrustHome('end-run-row-verify-check-write-home'),
      async (terminal) => {
        screen = await endFromStopOptions(terminal);
        await expect.poll(terminal.screen, STEERING_WAIT).toContain('stopped at T002');
        snapshot = readFileSync(join(terminal.projectDir, SNAPSHOT_FILE), 'utf8');
      },
      VERIFY_AFTER_A_RETRY,
    );
    const stopNowRow = screen.split('\n').find((line) => line.includes('Stop now')) ?? '';
    const stays = snapshot === UPDATED_SNAPSHOT;

    expect({
      stopNow: /stop execution; keep [a-z ]+/u.exec(stopNowRow)?.[0].trim(),
      title: screen.includes('Changes stay.'),
      endRun: endRunRow(screen).includes('close this run; keep changes'),
      stays,
    }).toEqual({
      stopNow: 'stop execution; keep partial changes',
      title: true,
      endRun: true,
      stays: true,
    });
  });
});
