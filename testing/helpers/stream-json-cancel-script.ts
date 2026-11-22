export const STREAM_JSON_CANCEL_READY = 'ready-to-cancel';

export function streamJsonCancelFrames(blockStop: boolean): readonly object[] {
  const stream = (event: object) => ({ type: 'stream_event', event: { index: 0, ...event } });
  return [
    stream({
      type: 'content_block_start',
      content_block: { type: 'tool_use', id: 'bash-1', name: 'Bash', input: {} },
    }),
    ...['{"command":"npm', ' ', 'test"}'].map((partial_json) =>
      stream({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json } }),
    ),
    ...(blockStop ? [stream({ type: 'content_block_stop' })] : []),
    { type: 'system', session_id: STREAM_JSON_CANCEL_READY },
  ];
}

export function streamJsonCancelScript(): string {
  const stdout = streamJsonCancelFrames(true)
    .map((record) => JSON.stringify(record))
    .join('\n');
  return `process.stdout.write(${JSON.stringify(`${stdout}\n`)}); setInterval(() => {}, 60_000);`;
}
