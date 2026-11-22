import {
  applyConfigDocumentEdits,
  CONFIG_RELATIVE_PATH,
  type ConfigDocumentEdit,
} from '../../src/core/config/load/document.js';
import {
  transactConfigDocument,
  type ConfigDocumentTransactionResult,
} from '../../src/core/config/load/io.js';
import { toYaml } from '../../src/core/config/load/transform.js';
import type { Config } from '../../src/core/schemas/config.js';
import type { ExpectedConfigRevision } from '../../src/lib/fs/atomic-write/types.js';
import type { confinedAtomicWriteFile } from '../../src/lib/fs/atomic-write/write.js';
import { confinedEnsureDir, confinedWriteFile } from '../../src/lib/fs/confined.js';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML, { parseDocument } from 'yaml';
import { SPLITBRIEF_DIR } from '../../src/core/paths.js';

export function writeConfigYamlText(projectDir: string, text: string) {
  const dir = join(projectDir, SPLITBRIEF_DIR);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.yaml'), text, 'utf-8');
}

export function writeConfigYaml(projectDir: string, obj: Record<string, unknown>) {
  writeConfigYamlText(projectDir, YAML.stringify({ version: 3, ...obj }));
}

export function optionalSectionsYaml(): Record<string, unknown> {
  return {
    hooks: {
      pre_task: [{ command: './scripts/pre-task.sh' }],
    },
    palette: {
      custom_actions: [
        {
          id: 'refresh-docs',
          label: 'Refresh docs',
          description: 'Refresh documentation',
          command: '/refresh',
        },
      ],
    },
    approval: {
      feed_rejections_to_planner: false,
    },
  };
}

function writeFixtureConfig(projectDir: string, text: string): string {
  confinedEnsureDir(projectDir, SPLITBRIEF_DIR);
  confinedWriteFile(projectDir, CONFIG_RELATIVE_PATH, text);
  return text;
}

export function writeConfig(projectDir: string, config: Config): string {
  return writeFixtureConfig(projectDir, YAML.stringify(toYaml(config)));
}

export function writeConfigDocument(
  projectDir: string,
  rawYaml: string,
  edits: readonly ConfigDocumentEdit[],
): string {
  const doc = parseDocument(rawYaml);
  applyConfigDocumentEdits(doc, edits);
  return writeFixtureConfig(projectDir, doc.toString());
}

export async function transactConfigDocumentForTest(
  projectDir: string,
  expectedRevision: ExpectedConfigRevision,
  edits: readonly ConfigDocumentEdit[],
  atomicWrite: typeof confinedAtomicWriteFile,
): Promise<ConfigDocumentTransactionResult> {
  return transactConfigDocument(projectDir, expectedRevision, edits, undefined, atomicWrite);
}
