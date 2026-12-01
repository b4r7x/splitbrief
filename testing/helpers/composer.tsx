import { Box } from 'ink';
import type { ComponentProps } from 'react';
import { Composer } from '../../src/components/composer/view.js';
import { useComposerEditor } from '../../src/components/composer/use-editor.js';
import { useComposerInputRows } from '../../src/components/composer/use-input-rows.js';
import type { RuntimeCommandDef } from '../../src/core/runtime/commands/types.js';
import { renderFeature } from '#testing/helpers/ink.js';

export const COMMANDS: RuntimeCommandDef[] = [
  {
    kind: 'noarg',
    name: '/help',
    label: 'Help',
    description: 'Show help',
    category: 'navigate',
    validScreens: ['home'],
    handler: () => {},
  },
  {
    kind: 'arg',
    name: '/sample',
    label: 'Sample',
    description: 'Sample command',
    category: 'navigate',
    args: { kind: 'free', hint: '<text>' },
    validScreens: ['home'],
    handler: () => {},
  },
  {
    kind: 'noarg',
    name: '/settings',
    label: 'Settings',
    description: 'Open settings',
    category: 'navigate',
    validScreens: ['home'],
    handler: () => {},
  },
];

/** The composer as a screen mounts it: the screen owns the editor and counts the input rows. */
export function TestComposer({
  reviewEpoch,
  maxRows,
  ...props
}: Omit<ComponentProps<typeof Composer>, 'editor' | 'inputRows'> & {
  reviewEpoch?: number | undefined;
  maxRows?: number | undefined;
}) {
  const editor = useComposerEditor({
    currentScreen: props.currentScreen,
    mode: props.mode,
    reviewEpoch,
  });
  const inputRows = useComposerInputRows(editor, props, maxRows);
  return <Composer {...props} editor={editor} inputRows={inputRows} />;
}

export function renderDockedComposer(props: ComponentProps<typeof TestComposer>) {
  return renderFeature(
    <Box flexDirection="column" height={20} justifyContent="flex-end">
      <TestComposer {...props} />
    </Box>,
  );
}
