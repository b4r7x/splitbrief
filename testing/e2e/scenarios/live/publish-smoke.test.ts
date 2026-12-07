import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SUMMARY_FILE } from '../../../../src/core/paths.js';
import { SessionSchema } from '../../../../src/core/schemas/session.js';
import { PUBLISH_ARTIFACT_ID, runPublishSmoke } from '../../helpers/publish-smoke.js';

const publishLiveOn =
  process.env.SPLITBRIEF_REAL_CLI_E2E === '1' && process.env.SPLITBRIEF_PUBLISH_LIVE === '1';
const itPublish = publishLiveOn ? it : it.skip;
if (!publishLiveOn)
  console.log(
    'skipped: the publish smoke needs SPLITBRIEF_REAL_CLI_E2E=1 and SPLITBRIEF_PUBLISH_LIVE=1',
  );

const ARTIFACT_DIR = join('.test-artifacts', 'live', PUBLISH_ARTIFACT_ID);
const timeoutMs = 300_000;

describe('publish smoke: opus plans and reviews, sonnet builds', () => {
  itPublish(
    'writes the artifact, passes validation and closes on a passing review',
    async () => {
      await runPublishSmoke(timeoutMs);
      const session = SessionSchema.parse(
        JSON.parse(readFileSync(join(ARTIFACT_DIR, SUMMARY_FILE), 'utf-8')),
      );
      if (session.status !== 'complete') throw new Error(`session is ${session.status}`);
      expect(['pass', 'pass_with_notes']).toContain(session.summary.review?.verdict);
    },
    timeoutMs,
  );
});
