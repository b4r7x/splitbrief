import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { sessionsRoot } from '../paths.js';
import { redactSecretsWithMetadata } from '../../utils/redact/secrets.js';
import { sha256Hex } from '../../utils/sha256.js';
import { slugify } from '../../utils/slugify.js';
import { sessionError } from './errors.js';

export const MAX_SLUG_LENGTH = 50;
const MAX_COLLISION_ATTEMPTS = 999;

export interface GenerateSessionIdInput {
  projectDir: string;
  feature: string;
  now?: Date | undefined;
}

function needsRedaction(value: string): boolean {
  return redactSecretsWithMetadata(value).redacted;
}

export function isPublicSessionReference(value: string): boolean {
  return /^run:[a-f0-9]{64}$/.test(value);
}

export function publicSessionReference(sessionId: string): string {
  const redacted = ['', ' --action', ' --reviewer'].some((suffix) =>
    needsRedaction(sessionId + suffix),
  );
  return redacted ? `run:${sha256Hex(sessionId)}` : sessionId;
}

function findUniqueId(projectDir: string, base: string, safeBase: string): string {
  const id = findUnusedId({
    root: sessionsRoot(projectDir),
    base,
    suffixer: (candidateBase, collisionIndex) => {
      const suffix = `-${collisionIndex + 1}`;
      const candidate = candidateBase + suffix;
      return needsRedaction(candidate) ? safeBase + suffix : candidate;
    },
    maxCollisionAttempts: MAX_COLLISION_ATTEMPTS - 1,
  });
  if (id !== null) return id;
  throw sessionError.idCollision(base, MAX_COLLISION_ATTEMPTS);
}

export function generateSessionId(input: GenerateSessionIdInput): string {
  const now = input.now ?? new Date();
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = String(now.getUTCDate()).padStart(2, '0');
  const date = `${year}-${month}-${day}`;
  const safeBase = `${date}-run`;
  const slug = slugify(input.feature, MAX_SLUG_LENGTH) || 'unknown';
  const base = `${date}-${slug}`;
  return findUniqueId(
    input.projectDir,
    needsRedaction(input.feature) || needsRedaction(base) ? safeBase : base,
    safeBase,
  );
}

export interface FindUnusedIdInput {
  root: string;
  base: string;
  suffixer: (base: string, collisionIndex: number) => string;
  maxCollisionAttempts?: number;
}

export function findUnusedId(input: FindUnusedIdInput): string | null {
  const { root, base, suffixer, maxCollisionAttempts = 999 } = input;
  if (!existsSync(join(root, base))) return base;
  for (let collisionIndex = 1; collisionIndex <= maxCollisionAttempts; collisionIndex++) {
    const candidate = suffixer(base, collisionIndex);
    if (!existsSync(join(root, candidate))) return candidate;
  }
  return null;
}
