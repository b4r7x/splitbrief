import { describe, expect, it } from 'vitest';
import { useTrustHome } from '#testing/helpers/trust-home.js';
import { endRunAfterAWrite, endWithCommand } from '../helpers/end-run-after-a-write.js';
import { MARKER_FILE } from '../helpers/stop-continue-fixture.js';

describe('the closed run after End run cuts a brief that wrote a file', () => {
  const menuLine = (screen: string, text: string) =>
    screen.split('\n').find((line) => line.includes(text)) ?? '';

  it('says Changes stay in its options only while the written file is still in the project', async () => {
    const { sessionOptions: screen, inProject } = await endRunAfterAWrite(
      useTrustHome('end-after-write-home'),
      endWithCommand,
    );

    expect(menuLine(screen, 'Session options').includes('Changes stay.')).toBe(
      inProject[MARKER_FILE],
    );
  });
});
