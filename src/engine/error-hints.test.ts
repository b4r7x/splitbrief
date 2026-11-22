import chalk from 'chalk';
import { describe, it, expect } from 'vitest';
import { glyph } from '../lib/glyphs.js';
import { getErrorHint, formatErrorWithHint } from './error-hints.js';

describe('getErrorHint', () => {
  it.each([
    ['connect ECONNREFUSED 127.0.0.1:11434', 'Ollama is not running', 'ollama serve'],
    ['connect ECONNREFUSED 127.0.0.1:1234', 'LM Studio is not running', 'application'],
    ['connect ECONNREFUSED 127.0.0.1:9999', 'Cannot connect to provider', undefined],
    ['API error 401 from custom-endpoint: Unauthorized', 'Invalid API key', 'API_KEY'],
    [
      // Captured verbatim from `codex exec --json` (codex-cli 0.146.0, 2026-08-06).
      'Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.',
      'Runner session signed out or expired',
      'credential for this runner',
    ],
    [
      'Invalid API key · Please run /login',
      'Runner session signed out or expired',
      'credential for this runner',
    ],
    [
      'OAuth token has expired · Please run /login',
      'Runner session signed out or expired',
      'credential for this runner',
    ],
    ['API error 429 from custom-endpoint: Too Many Requests', 'Rate limited by provider', 'Wait'],
    ['rate_limit_exceeded', 'Rate limited by provider', undefined],
    ['getaddrinfo ENOTFOUND api.example.com', 'Cannot reach host', 'network'],
    ['model "llama3" not found', 'Model not available', 'Check the model name of this seat'],
    ['Error: model_not_found', 'Model not available', undefined],
    [
      "context_length_exceeded: model's max context length is 8192",
      'Input too long for model',
      'larger context',
    ],
  ])('matches %j -> %s', (input, expectedMessage, hintSubstring) => {
    const hint = getErrorHint(input);
    expect(hint?.message).toBe(expectedMessage);
    if (hintSubstring) expect(hint?.hint).toContain(hintSubstring);
  });

  it.each([
    ['port 40100'],
    ['error code 42900'],
    ['rateXlimit'],
    ['something completely different'],
  ])('does not match %j', (input) => {
    expect(getErrorHint(input)).toBeUndefined();
  });
});

describe('formatErrorWithHint', () => {
  it('returns enriched message for known errors', () => {
    const result = formatErrorWithHint('connect ECONNREFUSED 127.0.0.1:11434');
    expect(result).toBe(
      `Ollama is not running\n  ${glyph('connectorHandoff')} Start it with: ollama serve\n  ${chalk.dim('connect ECONNREFUSED 127.0.0.1:11434')}`,
    );
  });

  it('returns original message for unknown errors', () => {
    const msg = 'some random error';
    expect(formatErrorWithHint(msg)).toBe(msg);
  });

  it.each([
    ['Claude Code', 'Invalid API key · Please run /login', 'Runner session signed out or expired'],
    [
      'Codex',
      'Your access token could not be refreshed.\nPlease log out and sign in again.',
      'Runner session signed out or expired',
    ],
    ['provider limit', 'HTTP 429 Too Many Requests', 'Rate limited by provider'],
  ])('shows the %s diagnostic on one line after the hint', (_tool, error, expected) => {
    expect(formatErrorWithHint(error).split('\n')).toEqual([
      expected,
      expect.stringContaining(glyph('connectorHandoff')),
      `  ${chalk.dim(error.replace('\n', ' '))}`,
    ]);
  });

  it('dims only the tool diagnostic and removes its control sequences and secrets', () => {
    const level = chalk.level;
    chalk.level = 1;
    try {
      const message = formatErrorWithHint(
        'HTTP 429 Too Many Requests\n\u001b[31mAuthorization: Bearer sample-private-token\u001b[0m',
      );
      expect(message.split('\n')).toEqual([
        'Rate limited by provider',
        expect.stringContaining(glyph('connectorHandoff')),
        '  \u001b[2mHTTP 429 Too Many Requests Authorization: Bearer ***REDACTED***\u001b[22m',
      ]);
    } finally {
      chalk.level = level;
    }
  });
});
