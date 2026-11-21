import type { CliProtocolEvent } from '../../src/engine/runners/cli-tools/contract.js';

const session = { type: 'session', nativeSessionId: 'ses-native' } as const;
const text = { type: 'text', channel: 'assistant', text: 'final answer' } as const;
const tool = { type: 'tool-use', id: 'read-1', name: 'read', input: { path: 'a.ts' } } as const;
const textLine =
  '{"type":"text","sessionID":"ses-native","part":{"type":"text","text":"final answer"}}';

const toolStartLine =
  '{"type":"tool_call","sessionID":"ses-native","part":{"callID":"read-1","tool":"read","state":{"status":"running","input":{"path":"a.ts"}}}}';
const toolDoneLine =
  '{"type":"tool_result","sessionID":"ses-native","part":{"callID":"read-1","tool":"read","state":{"status":"completed","input":{"path":"a.ts"},"output":"file contents"}}}';
const errorLine = '{"type":"error","sessionID":"ses-native"}';

const nativeCases = [
  {
    name: 'session',
    line: '{"type":"step_start","sessionID":"ses-native"}',
    events: [session],
  },
  { name: 'text', line: textLine, events: [session, text] },
  {
    name: 'tool start',
    line: toolStartLine,
    events: [session, { ...tool, stage: 'started' }],
  },
  {
    name: 'tool completion',
    line: toolDoneLine,
    events: [session, { ...tool, output: 'file contents' }],
  },
  {
    name: 'warning',
    line: '{"type":"custom","sessionID":"ses-native"}',
    events: [
      session,
      {
        type: 'warning',
        code: 'unknown_opencode_record',
        message: 'Unknown opencode record {"type":"custom","keys":["type","sessionID"]}',
      },
    ],
  },
  { name: 'empty line', line: '  ', events: [] },
] satisfies ReadonlyArray<{ name: string; line: string; events: readonly CliProtocolEvent[] }>;

type VendorError = Readonly<{ code: string; message: string }>;

export function nativeCliProtocolCases(vendorError: VendorError) {
  return [
    ...nativeCases,
    {
      name: 'vendor error',
      line: errorLine,
      events: [session, { type: 'warning', ...vendorError }],
    },
  ];
}

export function nativeCliTerminalCase(vendorError: VendorError, finalText: string) {
  const result = { type: 'result', nativeSessionId: session.nativeSessionId };
  return {
    lines: [textLine.replace('final answer', 'before tool'), toolStartLine, toolDoneLine, textLine],
    errorLine,
    completed: { ...result, status: 'completed', text: finalText, error: null, partial: false },
    failed: { ...result, status: 'failed', text: '', error: vendorError, partial: true },
  };
}
