import { execFileSync } from 'node:child_process';
import { expect, it, vi, onTestFinished } from 'vitest';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
import { publication, publicationRecord } from '../../utils/display-text/publication.js';
import { stripTerminalControls } from '../../utils/display-text/sanitize.js';
import { installDiagnosticSink, warnStderr } from '../../lib/warn.js';
import type { EngineEventOf } from '../../engine/events/types.js';
import {
  boundHeadlessJsonRecord,
  type HeadlessJsonRecord,
} from '../../engine/events/public-json.js';
import { boundEngineEventForConsumer } from '../../engine/events/bound.js';
import { redactSecrets } from '../../utils/redact/secrets.js';
import { createJsonlSink } from '../../engine/events/sinks/jsonl.js';
import { readRunEvents } from '../../engine/events/replay.js';
import { runHook } from '../../engine/hooks/dispatch.js';
import * as processSpawn from '../../lib/process/spawn/progress.js';
import { sessionDir, SESSION_LOG_FILE } from '../paths.js';
import { sanitizeTerminalDiagnosticText } from '../../utils/display-text/diagnostic.js';
import { DEFAULT_REDACTION_MARKER } from '../../utils/redact/secrets.js';
import { boundConsumerPayload } from '../payload-bounds.js';
import { continueRunCommand } from './resume-command.js';

const letters = 'a'.repeat(40);
const providers = [
  ...[
    'sk-ant-',
    'sk-or-',
    'gsk_',
    'xai-',
    'glhf_',
    'hf_',
    'dop_v1_',
    'doo_v1_',
    'dor_v1_',
    'sk_live_',
    'sk_test_',
    'rk_live_',
    'rk_test_',
    'whsec_',
    'xapp-1-',
    'pypi-',
    'github_pat_',
    'gho_',
    'ghp_',
    'ghu_',
    'ghr_',
    'ghs_',
    'glpat-',
    'npm_',
    'sk-',
    'AIza',
  ].map((prefix) => prefix + letters),
  ...['b', 'a', 'p', 'r', 's'].flatMap((kind) =>
    ['-', '_'].map((separator) => 'xox' + kind + separator + letters),
  ),
  'SG.' + 'A'.repeat(22) + '.' + 'B'.repeat(43),
  'GOCSPX-' + 'A'.repeat(28),
  'sntrys_' + 'A'.repeat(64),
  'dapi' + 'a'.repeat(32) + '-1',
  'pul-' + letters,
  'lin_api_' + letters,
  'glsa_' + 'A'.repeat(32) + '_' + 'b'.repeat(8),
  'glrt-' + 'a'.repeat(20),
  'NRAK-' + 'A'.repeat(27),
  'PMAK-' + 'a'.repeat(24) + '-' + 'B'.repeat(34),
  'eyJ' + 'a'.repeat(8) + '.' + 'b'.repeat(8) + '.' + 'c'.repeat(8),
  'AKIAIOSFODNN7EXAMPLE',
  'ASIAIOSFODNN7EXAMPLE',
];

const assignments = [
  'API_KEY',
  'tokens',
  'password',
  'passwd',
  'secret',
  'credentials',
  'authorization',
  'X-API-KEY',
  'ACCESS_TOKEN',
  'REFRESH-TOKEN',
  'CLIENTSECRET',
  'CLIENTTOKEN',
  'PRIVATETOKEN',
  'AUTHTOKEN',
].map((key) => key + '=fixtures2026');

const names = [
  ...providers.map((value) => [value, 'x' + value]),
  ...assignments.map((value) => [value, value.replace('=', '~')]),
  [
    '-----BEGIN RSA PRIVATE KEY-----body-----END RSA PRIVATE KEY-----',
    '-----BEGIN RSA PUBLIC KEY-----body-----END RSA PUBLIC KEY-----',
  ],
  ['-----BEGIN PRIVATE KEY-----', '-----BEGIN PUBLIC KEY-----'],
  ['-----END PGP PRIVATE KEY BLOCK-----', '-----END PGP PUBLIC KEY BLOCK-----'],
  ['Bearer Foundation', 'Bear Foundation'],
  ['Bearer', 'Bear'],
  ['https://person:fixtures@example.test', 'https://person@example.test'],
  ['password=fixtures', 'password~fixtures'],
  ['sk-learn-classification-examples', 'sc-learn-classification-examples'],
  ['"secret": "fixture value"', '"section": "fixture value"'],
  ["'API_KEY'='fixture value'", "'API_KIND'='fixture value'"],
  ['authorization: Bearer abcdefghijklmnop', 'authorization: user'],
  ['refresh_token: abcdefghijklmnopqrstuvwxyz', 'refresh_tick: abcdefghijklmnopqrstuvwxyz'],
  ['credentials_store="file"', 'password: 401'],
  ['secret=***REDACTED***', "O'Brien’s données"],
];

const credential = 'Bearer mF_9.B5f-4.1JqM';
const masked = 'Bearer ' + DEFAULT_REDACTION_MARKER;
const contexts = [
  ['Continue this run with: ', ''],
  ['Run s1 stopped. Continue with: ', '\n'],
  [credential + '\nContinue with: ', '\nIn the terminal, choose End run.'],
  ['Open ', ' in a terminal to decide.'],
  ['Open ', ' to decide again.'],
  ["Stop it in the window that runs it, then run '", "'."],
  ["Run s1 is ready to apply. Run '", "' to apply it."],
  ['Apply with: ', '\nDiscard with: '],
  ['Fix once: ', '\nKeep fixing: '],
  ['Continue with: ', ' (' + credential + ')'],
] as const;

it.each(names)('publishes the shell arguments for %s and its control %s', async (name, control) => {
  const root = createTempDir('recovery-publication');
  onTestFinished(() => cleanupTempDir(root));
  const spawn = vi.spyOn(processSpawn, 'spawnWithTimeout').mockResolvedValue({
    code: 0,
    timedOut: false,
    output: '',
    stderr: '',
  });
  onTestFinished(() => spawn.mockRestore());
  let warning = '';
  const release = installDiagnosticSink((message) => {
    warning = message;
  });
  onTestFinished(release);
  const commands: string[] = [];
  const expectedArgs: string[] = [];
  for (const component of [name, control]) {
    for (const projectDir of [root + '/' + component, root + '/' + component + '/examples']) {
      mkdirSync(projectDir, { recursive: true });
      const ref = { sessionId: 's1', projectDir };
      const journal = createJsonlSink(ref);
      const saved = [];
      for (const action of [undefined, 'switch-seat:opencode:opencode-go/kimi-k3@high']) {
        for (const mode of [undefined, '--plain', '--json'] as const) {
          const typed = continueRunCommand(ref, action, mode);
          const command = String(typed);
          const argv = ['continue', 's1', '--project', projectDir];
          if (action !== undefined) argv.push('--action', action);
          if (mode !== undefined) argv.push(mode);

          const rawEvent = {
            type: 'recovery_prompted' as const,
            phase: 'implementing' as const,
            ts: 1,
            issueId: 'issue-1',
            reason: 'validation-failed' as const,
            files: [],
            affectedTaskIds: [],
            availableActions: ['retry-same-worker' as const],
            recommendedAction: 'retry-same-worker' as const,
            headline: credential,
            resumeCommand: typed,
          };
          for (const [prefix, suffix] of contexts) {
            const secondAction =
              suffix === '\nDiscard with: '
                ? 'discard'
                : suffix === '\nKeep fixing: '
                  ? 'keep-fixing'
                  : undefined;
            const second =
              secondAction === undefined ? '' : continueRunCommand(ref, secondAction, mode);
            const preceding = prefix.includes(credential) ? prefix : credential + '\n' + prefix;
            const before = preceding.replace(credential, masked);
            const after = suffix.replace(credential, masked);
            const rich = publication(preceding, typed, suffix, second);
            const expectedHeadline = before + command + after + second;
            const secondArgs = [
              'continue',
              's1',
              '--project',
              projectDir,
              '--action',
              secondAction ?? '',
            ];
            if (mode !== undefined) secondArgs.push(mode);
            const recordCommand = (published: string) => {
              expect(published).toBe(command);
              commands.push(published);
              expectedArgs.push('splitbrief', ...argv);
            };
            const recordHeadline = (published: string, flattened = false) => {
              expect(published).toBe(
                flattened ? stripTerminalControls(expectedHeadline) : expectedHeadline,
              );
              const offset = flattened ? stripTerminalControls(before).length : before.length;
              recordCommand(published.slice(offset, offset + command.length));
              if (secondAction !== undefined) {
                commands.push(published.slice(-String(second).length));
                expectedArgs.push('splitbrief', ...secondArgs);
              }
            };

            let event: EngineEventOf<'recovery_prompted'> = publicationRecord({
              ...rawEvent,
              files: Array.of(command),
              headline: rich,
            });
            const inputRecord = {
              type: 'input_required' as const,
              sessionId: ref.sessionId,
              call: 'plan' as const,
              questions: [],
              message: rich,
              resumeCommand: typed,
            };
            let input: HeadlessJsonRecord = publicationRecord(inputRecord);
            let diagnostic = rich;
            for (let pass = 0; pass < 2; pass++) {
              const line = sanitizeTerminalDiagnosticText(diagnostic, { preserveLineBreaks: true });
              recordHeadline(line);
              warnStderr(diagnostic, 'at-exit');
              recordHeadline(warning, true);
              diagnostic = publication(
                line.slice(0, before.length),
                typed,
                line.slice(before.length + command.length, line.length - String(second).length),
                second,
              );

              journal(event);
              saved.push({ recordCommand, recordHeadline });
              await runHook(
                {
                  command: 'record-args',
                  args: ['$' + '{event.resumeCommand}', '$' + '{event.headline}'],
                  on_failure: 'warn',
                },
                event,
                { ...ref, workspaceDir: projectDir },
              );
              const call = spawn.mock.lastCall?.[0];
              const stdin = JSON.parse(call?.stdinInput ?? 'null');
              recordCommand(stdin.event.resumeCommand);
              recordHeadline(stdin.event.headline);
              recordCommand(call?.args[0] ?? '');
              recordHeadline(call?.args[1] ?? '');
              expect(stdin.event.files).toEqual([redactSecrets(command)]);

              input = boundHeadlessJsonRecord(input);
              if (input.type !== 'input_required') throw new Error('Missing input record');
              recordCommand(input.resumeCommand);
              recordHeadline(input.message);
              const json = boundHeadlessJsonRecord({ type: 'event', data: event });
              if (json.type !== 'event' || json.data.type !== 'recovery_prompted')
                throw new Error('Missing JSON event');
              recordCommand(json.data.resumeCommand);
              recordHeadline(json.data.headline);
              for (const context of [
                'stdout-text',
                'session-log',
                'hooks',
                'tui',
                'stdout-json',
              ] as const) {
                const bounded = boundEngineEventForConsumer(event, context);
                if (bounded.type !== 'recovery_prompted') throw new Error('Missing bounded event');
                recordCommand(bounded.resumeCommand);
                recordHeadline(bounded.headline);
              }
              // Feed the bounded event, with its published prose, to the next reader.
              const bounded = boundEngineEventForConsumer(json.data, 'tui');
              if (bounded.type !== 'recovery_prompted') throw new Error('Missing second pass');
              event = bounded;
            }
          }
        }
      }
      const logged = readFileSync(
        join(sessionDir(projectDir, ref.sessionId), SESSION_LOG_FILE),
        'utf8',
      )
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line).data);
      const replay = (await readRunEvents(ref)).events.filter(
        (event) => event.type === 'recovery_prompted',
      );
      for (const records of [logged, replay]) {
        expect(records).toHaveLength(saved.length);
        for (const [i, record] of records.entries()) {
          const expected = saved[i];
          if (!expected) throw new Error('Unmatched journal record');
          expected.recordCommand(record.resumeCommand);
          expected.recordHeadline(record.headline);
        }
      }
    }
  }
  const output = execFileSync('/bin/sh', {
    input: 'set -eu\nsplitbrief() { printf "%s\\0" splitbrief "$@"; }\n' + commands.join('\n'),
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  expect(output.split('\0').slice(0, -1)).toEqual(expectedArgs);
});

it('masks unrelated text even when it quotes an exact local recovery command', () => {
  const cmd = continueRunCommand({ sessionId: 's1', projectDir: '/work/password=fixtures' });
  const unrelated =
    'Continue this run with: splitbrief continue s1 --project /work/password=fixtures';
  const redacted = unrelated.replace('=fixtures', '=' + DEFAULT_REDACTION_MARKER);
  expect(sanitizeTerminalDiagnosticText(unrelated)).toBe(redacted);
  expect(
    boundConsumerPayload({
      context: 'hooks',
      payload: { resumeCommand: cmd, message: unrelated },
    }).payload,
  ).toMatchObject({ message: redacted });
});

it('keeps multiline private material masked across a command in the diagnostic', () => {
  const cmd = continueRunCommand({ sessionId: 's1', projectDir: '/work/password=fixtures' });
  const result = sanitizeTerminalDiagnosticText(
    publication(
      '-----BEGIN PRIVATE KEY-----\nfixture before\n',
      cmd,
      '\nfixture after\n-----END PRIVATE KEY-----',
    ),
    { preserveLineBreaks: true },
  );
  expect(result).not.toContain('fixture before');
  expect(result).not.toContain('fixture after');
  expect(result).toContain(DEFAULT_REDACTION_MARKER);
  expect(result.split('\n')).toContain(String(cmd));
});

it('keeps the restart after a provider returns an incomplete private key', () => {
  const cmd = continueRunCommand({ sessionId: 's1', projectDir: '/work/password=fixtures' });
  const result = sanitizeTerminalDiagnosticText(
    publication('Provider returned -----BEGIN PRIVATE KEY-----fixture bytes\nContinue with: ', cmd),
    { preserveLineBreaks: true },
  );
  expect(result).not.toContain('fixture bytes');
  expect(result).toContain(DEFAULT_REDACTION_MARKER);
  expect(result.split('\n')).toContain(String(cmd));
});
