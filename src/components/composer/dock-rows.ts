/** The rows the composer paints: home's hint rows, then the input rows inside the box's two borders. */
export function composerDockRows(hintRows: number, inputRows: number): number {
  return hintRows + inputRows + 2;
}
