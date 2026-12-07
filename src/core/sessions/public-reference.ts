import { redactSecretsWithMetadata } from '../../utils/redact/secrets.js';
import { sha256Hex } from '../../utils/sha256.js';

export function isPublicSessionReference(value: string): boolean {
  return /^run:[a-f0-9]{64}$/.test(value);
}

export function publicSessionReference(sessionId: string): string {
  const redacted = ['', ' --action', ' --reviewer'].some(
    (suffix) => redactSecretsWithMetadata(sessionId + suffix).redacted,
  );
  return redacted ? `run:${sha256Hex(sessionId)}` : sessionId;
}
