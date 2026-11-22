import { execFileSync } from 'node:child_process';
import {
  existsSync,
  globSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const boundaries = {
  'src/core/pipeline-spec/halts.ts': { classifyHaltSignature: '...lines' },
  'src/core/recovery/reset-clock.ts': { stripRecoveryResetClause: 'text' },
  'src/engine/error-hints.ts': { formatErrorWithHint: 'error' },
  'src/engine/orchestrator/escalation/seat/wait.ts': { seatResetWaitDeadline: 'failure.message' },
  'src/engine/runners/seat-failure/auth.ts': { isAuthFailureDiagnostic: 'message' },
  'src/engine/runners/seat-failure/classify.ts': { classifySeatFailure: 'input.message' },
  'src/engine/runners/seat-failure/reset-time.ts': { parseUsageLimitReset: 'message' },
  'src/engine/runners/seat-failure/transient.ts': { isTransientSeatFailure: 'failure.message' },
  'src/engine/runners/seat-failure/usage-limit.ts': {
    isUsageLimitDiagnostic: 'message',
    stderrUsageLimit: '...warnings.map(({ message }) => message)',
  },
  'src/lib/process/errors.ts': { exitCode: 'opts.stderr' },
};

const scannerPhrases = {
  'src/core/pipeline-spec/halts.ts': '...Object.values(HALT_SIGNATURES).flat()',
  'src/engine/runners/seat-failure/classify.ts':
    '...ACCOUNT_PHRASES.map(([, phrase]) => phrase), ...TRANSIENT_NETWORK_MARKERS',
};

function testFiles(root) {
  const classifierCalls = new RegExp(
    '\\b(?:' +
      [
        ...Object.values(boundaries)
          .flatMap(Object.keys)
          .filter((name) => name !== 'exitCode'),
        'diagnosePlannerCallFailure',
        'thrownSeatFailure',
        'withSeatRetry',
      ].join('|') +
      ')\\b',
  );
  return globSync('{src,testing}/**/*.test.{ts,tsx}', { cwd: root })
    .filter((file) => !file.endsWith('/classifier-corpus.test.ts'))
    .filter((file) => classifierCalls.test(readFileSync(join(root, file), 'utf8')))
    .sort();
}

function instrument(file, text, probes, capture) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const offsets = new Map();
  function visit(node) {
    const body = ts.isFunctionDeclaration(node)
      ? node.body
      : ts.isPropertyAssignment(node) && ts.isArrowFunction(node.initializer)
        ? node.initializer.body
        : undefined;
    const name = body && node.name?.getText(source);
    if (body && ts.isBlock(body) && Object.hasOwn(probes, name)) {
      if (offsets.has(name)) throw new Error(`Duplicate diagnostic boundary ${file}:${name}`);
      offsets.set(name, body.getStart(source) + 1);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);

  const edits = Object.entries(probes).map(([name, args]) => {
    const offset = offsets.get(name);
    if (offset === undefined) throw new Error(`Missing diagnostic boundary ${file}:${name}`);
    return { offset, args };
  });
  for (const { offset, args } of edits.sort((a, b) => b.offset - a.offset)) {
    text = `${text.slice(0, offset)}\n  recordClassifierInputs(${args});${text.slice(offset)}`;
  }
  const phrases = scannerPhrases[file];
  if (phrases !== undefined) {
    text += `
for (const phrase of [${phrases}]) {
  recordClassifierInputs(phrase);
  for (const { index } of phrase.matchAll(/ /g)) {
    recordClassifierInputs(phrase.slice(0, index) + '\\n' + phrase.slice(index + 1));
  }
}
`;
  }
  return `import { appendFileSync as appendClassifierInputs } from 'node:fs';
${text}

function recordClassifierInputs(...inputs: string[]): void {
  for (const input of inputs) {
    if (typeof input !== 'string') throw new TypeError('Expected a diagnostic string');
  }
  appendClassifierInputs(${JSON.stringify(capture)} + '/' + process.pid + '.jsonl', JSON.stringify(inputs) + '\\n');
}
`;
}

function collect(root, testNamePattern) {
  const files = testFiles(root);
  if (files.length === 0) throw new Error('No classifier tests found');
  const capture = mkdtempSync(join(root, '.classifier-inputs-'));
  const originals = new Map();
  const env = { ...process.env, TZ: 'UTC', TERM: 'dumb' };
  for (const key of [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'OPENROUTER_API_KEY',
  ]) {
    delete env[key];
  }
  try {
    for (const [file, probes] of Object.entries(boundaries)) {
      const path = join(root, file);
      const text = readFileSync(path, 'utf8');
      originals.set(path, text);
      writeFileSync(path, instrument(file, text, probes, capture));
    }
    execFileSync(
      process.execPath,
      [
        'node_modules/vitest/vitest.mjs',
        'run',
        '--project',
        'unit',
        '--project',
        'integration',
        '--bail',
        '1',
        ...(testNamePattern === undefined ? [] : ['--testNamePattern', testNamePattern]),
        ...files,
      ],
      { cwd: root, env, stdio: ['ignore', 2, 2] },
    );

    const messages = new Set();
    for (const file of globSync('*.jsonl', { cwd: capture })) {
      for (const line of readFileSync(join(capture, file), 'utf8').trimEnd().split('\n')) {
        for (const message of JSON.parse(line)) messages.add(message);
      }
    }
    if (messages.size === 0) throw new Error('No diagnostic inputs captured');
    return [...messages].sort();
  } finally {
    for (const [path, text] of originals) writeFileSync(path, text);
    rmSync(capture, { recursive: true, force: true });
  }
}

const [archive, testNamePattern] = process.argv.slice(2);
if (!archive) {
  throw new Error(
    'Usage: node scripts/collect-classifier-corpus.mjs <git archive directory> [Vitest test name pattern]',
  );
}
const root = realpathSync(archive);
if (root === realpathSync(new URL('..', import.meta.url)) || existsSync(join(root, '.git'))) {
  throw new Error('Use an archive with node_modules linked. Collection instruments its sources.');
}
process.stdout.write(`${JSON.stringify(collect(root, testNamePattern), null, 2)}\n`);
