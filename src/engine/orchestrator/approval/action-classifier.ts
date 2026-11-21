import { relative, resolve } from 'node:path';
import type { ActionClass } from '../../../core/schemas/enums.js';
import { CONTROL_PLANE_SEGMENTS } from '../../../core/scope/control-plane.js';
import { isInsideRoot } from '../../../lib/fs/confinement.js';
import { matchesGlob } from '../../../utils/path/patterns.js';

const PACKAGE_MANIFEST_FILES = new Set([
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'cargo.toml',
  'deno.json',
  'deno.lock',
  'go.mod',
  'go.sum',
  'package-lock.json',
  'package.json',
  'pipfile',
  'pipfile.lock',
  'pnpm-lock.yaml',
  'poetry.lock',
  'pyproject.toml',
  'requirements.txt',
  'yarn.lock',
]);

function normalizeProjectPath(filePath: string, projectDir: string): string {
  const normalized = filePath.replaceAll('\\', '/');
  const root = resolve(projectDir);
  const target = resolve(root, normalized);
  return isInsideRoot(root, target) ? relative(root, target) : normalized;
}

function isKnownPackagePath(filePath: string): boolean {
  const normalized = filePath.toLowerCase();
  const name = normalized.split('/').at(-1) ?? normalized;
  return PACKAGE_MANIFEST_FILES.has(name);
}

function isControlPlanePath(filePath: string): boolean {
  return CONTROL_PLANE_SEGMENTS.has(filePath.split('/')[0] ?? '');
}

const CI_ROOT_SEGMENTS = new Set(['.github', '.circleci', '.buildkite']);

const SENSITIVE_FILE_NAMES = new Set([
  '.gitlab-ci.yml',
  'azure-pipelines.yml',
  'jenkinsfile',
  '.npmrc',
  '.pypirc',
]);

const SECRET_FILE_PATTERNS = ['.env', '.env.*', '*.pem', '*.key', 'id_rsa*'];

/** CI configuration and secret-bearing files. */
function isSensitivePath(filePath: string): boolean {
  const name = (filePath.split('/').at(-1) ?? filePath).toLowerCase();
  return (
    CI_ROOT_SEGMENTS.has(filePath.split('/')[0] ?? '') ||
    SENSITIVE_FILE_NAMES.has(name) ||
    SECRET_FILE_PATTERNS.some((pattern) => matchesGlob(name, pattern))
  );
}

export function protectedWriteClass(path: string, projectDir: string): ActionClass | null {
  const target = normalizeProjectPath(path, projectDir);
  if (isControlPlanePath(target)) return 'destructive';
  if (isSensitivePath(target)) return 'sensitive_change';
  if (isKnownPackagePath(target)) return 'package_change';
  return null;
}
