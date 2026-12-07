import { writeFileSync, existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertWritablePathConfined } from './confinement.js';
import { rejectSymlinkTarget } from './secure.js';

function getWritableGitignorePath(projectDir: string): string {
  const gitignorePath = join(projectDir, '.gitignore');
  rejectSymlinkTarget(gitignorePath);
  assertWritablePathConfined('.gitignore', projectDir);
  return gitignorePath;
}

export function gitignoreInsertion(content: Buffer | null, entry: string) {
  const normalized = entry.replace(/^\//, '');
  const directory = normalized.endsWith('/');
  const covering = directory ? [normalized, normalized + '*', normalized + '**'] : [normalized];
  let exception: number | undefined;
  if (content !== null) {
    for (let start = 0; start < content.length; ) {
      const newline = content.indexOf(10, start);
      const end = newline < 0 ? content.length : newline;
      const rule = content.toString('utf8', start, end).trim();
      if (covering.includes(rule.replace(/^\//, ''))) return null;
      const unignore = rule.replace(/^!\//, '!');
      if (
        directory &&
        exception === undefined &&
        (unignore.startsWith('!' + normalized) || unignore === '!' + normalized.slice(0, -1))
      ) {
        exception = start;
      }
      start = end + 1;
    }
  }
  const separator = exception === undefined && content !== null && content.at(-1) !== 10;
  const line = exception === undefined ? entry : entry + '*';
  return {
    offset: exception ?? content?.length ?? 0,
    bytes: Buffer.from((separator ? '\n' : '') + line + '\n'),
  };
}

export function ensureGitignore(projectDir: string, entry: string): boolean {
  const path = getWritableGitignorePath(projectDir);
  const content = existsSync(path) ? readFileSync(path) : null;
  const edit = gitignoreInsertion(content, entry);
  if (edit === null) return false;
  getWritableGitignorePath(projectDir);
  if (content === null) writeFileSync(path, edit.bytes);
  else if (edit.offset === content.length) appendFileSync(path, edit.bytes);
  else
    writeFileSync(
      path,
      Buffer.concat([content.subarray(0, edit.offset), edit.bytes, content.subarray(edit.offset)]),
    );
  return true;
}
