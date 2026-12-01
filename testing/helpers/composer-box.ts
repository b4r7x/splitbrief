/** The input rows of a frame: the rows between the top and the bottom border of the composer box. */
export function composerBoxRows(frame: string): number {
  const rows = frame.split('\n');
  return (
    rows.findIndex((row) => row.includes('╰')) - rows.findIndex((row) => row.includes('╭')) - 1
  );
}
