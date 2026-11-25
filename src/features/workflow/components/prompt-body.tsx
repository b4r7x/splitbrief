import { ThemeText as Text, useTheme } from '../../../components/theme.js';
import type { ReactNode } from 'react';
import { Box } from 'ink';
import { assertNever } from '../../../utils/type-guards.js';
import { clipPromptBodyRows, promptBodyRows, type PromptBodyLine } from '../prompt-rows/body.js';
import { stateTone } from '../../../core/theme/state-tone.js';
import { FACT_INDENT, passHeadlinePrefix, type PromptRow } from '../recovery/prompt-text.js';
import { TextSpans } from '../../../components/text-spans.js';

type Theme = ReturnType<typeof useTheme>;

const MIN_PROMPT_WIDTH = 1;

function renderHeadline(
  row: Extract<PromptBodyLine, { kind: 'headline' }>['row'],
  key: string,
  t: Theme,
): ReactNode {
  if (row.parts !== undefined) {
    return (
      <Text key={key}>
        <TextSpans parts={row.parts} />
      </Text>
    );
  }
  if (row.tone === 'pass') {
    return (
      <Text key={key} wrap="truncate">
        <Text color={t[stateTone('passed')]}>{passHeadlinePrefix()}</Text>
        <Text color={t.text}>{row.text || ' '}</Text>
      </Text>
    );
  }
  if (row.tone === 'failed') {
    if (row.detail !== undefined) {
      return (
        <Text key={key} wrap="truncate">
          <Text color={t.textDim}>{`${row.text} `}</Text>
          <Text color={t[stateTone('failed')]}>failed</Text>
          <Text color={t.textDim}>{` review · ${row.detail}`}</Text>
        </Text>
      );
    }
    return (
      <Text key={key} wrap="truncate" color={t[stateTone('failed')]}>
        {row.text || ' '}
      </Text>
    );
  }
  return (
    <Text key={key} wrap="truncate" color={t.text}>
      {row.text || ' '}
    </Text>
  );
}

// The cut mark rides after the first row's text and keeps its cells: a long headline gives way.
export function withMark(
  node: ReactNode,
  mark: string | undefined,
  key: string,
  t: Theme,
): ReactNode {
  if (mark === undefined) return node;
  return (
    <Box key={key} flexDirection="row">
      <Box flexShrink={1}>{node}</Box>
      <Box flexShrink={0}>
        <Text color={t.textDim}>{`${FACT_INDENT}${mark}`}</Text>
      </Box>
    </Box>
  );
}

function renderPromptRows(
  rows: readonly PromptBodyLine[],
  width: number,
  t: Theme,
  inlineMark: { row: number; text: string } | undefined,
): ReactNode[] {
  const halfWidth = Math.floor(width / 2);
  const nodes: ReactNode[] = [];
  let counter = 0;
  const key = (): string => `prompt-${counter++}`;

  for (const row of rows) {
    const mark = inlineMark?.row === nodes.length ? inlineMark.text : undefined;
    switch (row.kind) {
      case 'blank':
        nodes.push(<Text key={key()}> </Text>);
        break;
      case 'message-line': {
        const rowKey = key();
        nodes.push(
          withMark(
            <Text key={rowKey} wrap="truncate" color={t.text}>
              {row.text === '' ? (
                ' '
              ) : row.parts === undefined ? (
                row.text
              ) : (
                <TextSpans parts={row.parts} />
              )}
            </Text>,
            mark ?? row.mark,
            rowKey,
            t,
          ),
        );
        break;
      }
      case 'headline': {
        const rowKey = key();
        nodes.push(withMark(renderHeadline(row.row, rowKey, t), mark ?? row.mark, rowKey, t));
        break;
      }
      case 'facts-line': {
        const rowKey = key();
        nodes.push(
          withMark(
            <Text key={rowKey} color={t.textDim}>
              {row.text || ' '}
            </Text>,
            mark,
            rowKey,
            t,
          ),
        );
        break;
      }
      case 'facts-grid-pair':
        nodes.push(
          <Box key={key()} flexDirection="row" width={width - 2} marginLeft={2}>
            <Box width={halfWidth}>
              <Text wrap="truncate" color={t.textDim}>
                {row.left}
              </Text>
            </Box>
            <Text wrap="truncate" color={t.textDim}>
              {row.right}
            </Text>
          </Box>,
        );
        break;
      default:
        return assertNever(row);
    }
  }
  return nodes;
}

export function PromptBody({
  rows,
  height,
  width,
  inlineMark,
}: {
  rows: readonly PromptBodyLine[];
  height: number;
  width: number;
  inlineMark?: { row: number; text: string } | undefined;
}) {
  const t = useTheme();
  if (height <= 0) return null;
  return (
    <Box flexDirection="column" height={height} width={width} overflow="hidden" flexShrink={0}>
      {renderPromptRows(rows, width, t, inlineMark)}
    </Box>
  );
}

export function QuestionPromptBody({
  prompt,
  height,
  width,
}: {
  prompt: string | readonly PromptRow[];
  height: number;
  width: number;
}) {
  const rows = clipPromptBodyRows(
    promptBodyRows(prompt, Math.max(MIN_PROMPT_WIDTH, width)),
    height,
  );
  return <PromptBody rows={rows} height={height} width={width} />;
}
