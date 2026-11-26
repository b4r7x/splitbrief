import { describe, expect, it } from 'vitest';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { endRunAfterAWrite, endWithCommand } from '../helpers/end-run-after-a-write.js';
import { MARKER_FILE } from '../helpers/stop-continue-fixture.js';

describe('the closed run summary after End run cuts a brief that wrote a file', () => {
  it('says partial changes kept in its summary only while the written file is still in the project', async () => {
    const { sessionOptions: screen, inProject } = await endRunAfterAWrite(
      useTrustHome('end-after-write-summary-home'),
      endWithCommand,
    );

    expect(screen.includes('partial changes kept')).toBe(inProject[MARKER_FILE]);
  });
});
