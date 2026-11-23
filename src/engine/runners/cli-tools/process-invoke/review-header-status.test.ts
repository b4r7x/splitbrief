import { expect, it } from 'vitest';
import { haltFailure } from './failures.js';

it('review F5: a built-in CLI cannot halt for a status inside a retry header', () => {
  const stderr = '{"Retry-After":{"status":429},"message":"Missing manifest."}';
  expect(haltFailure(stderr)).toBeNull();
});

it('keeps the HTTP quota refusal after a manifest error', () => {
  const stderr = 'HTTP 429 Too Many Requests\nRetry-After: 429\nFailed to open manifest.';
  expect(haltFailure(stderr)).toMatchObject({ code: 'usage-limit' });
});
