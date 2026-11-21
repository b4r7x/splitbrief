import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';

export function clipboardHome(): string {
  const override = process.env.SPLITBRIEF_CLIPBOARD_HOME;
  return override && isAbsolute(override) ? override : homedir();
}
