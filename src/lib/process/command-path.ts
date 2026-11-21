import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, extname, resolve } from 'node:path';
import { isENOENT } from '../../utils/errno.js';

function isBareCommand(command: string): boolean {
  return command.length > 0 && !command.includes('/') && !command.includes('\\');
}

function* commandPathCandidates(names: readonly string[], cwd: string, pathEnv: string) {
  for (const entry of pathEnv.split(delimiter)) {
    for (const name of names) yield resolve(cwd, entry, name);
  }
}

export function customExecutableNames(command: string, pathExt: string | undefined): string[] {
  if (process.platform !== 'win32' || command.includes('.')) return [command];
  const extensions = (pathExt ?? '.COM;.EXE;.BAT;.CMD')
    .split(';')
    .map((extension) => extension.trim())
    .filter((extension) => extension.length > 0);
  return [command, ...extensions.map((extension) => `${command}${extension.toLowerCase()}`)];
}

/** Admission stops at the first candidate, including a shadow it cannot execute. */
export function resolveCustomCommandOnPath(
  command: string,
  cwd: string,
  pathEnv = process.env.PATH ?? '',
  pathExt = process.env.PATHEXT,
): string | null {
  if (!isBareCommand(command)) return null;
  const names = customExecutableNames(command, pathExt);
  for (const candidate of commandPathCandidates(names, cwd, pathEnv)) {
    try {
      statSync(candidate);
      return candidate;
    } catch (cause) {
      if (!isENOENT(cause)) return candidate;
    }
  }
  return null;
}

function executableExtensions(command: string): string[] {
  if (process.platform !== 'win32' || extname(command) !== '') return [''];
  const pathext = process.env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD';
  return pathext
    .split(';')
    .map((ext) => ext.trim())
    .filter((ext) => ext.length > 0);
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveBareCommandOnPath(
  command: string,
  cwd: string,
  pathEnv = process.env['PATH'] ?? '',
): string | null {
  if (!isBareCommand(command)) return null;

  const names = executableExtensions(command).map((extension) => command + extension);
  for (const candidate of commandPathCandidates(names, cwd, pathEnv)) {
    if (isExecutableFile(candidate)) return candidate;
  }

  return null;
}
