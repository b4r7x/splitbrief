import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createTempDir, cleanupTempDir } from '#testing/helpers/temp-dir.js';
const itUnix = process.platform === 'win32' ? it.skip : it;
import {
  initConfig,
  loadConfig,
  transactConfigDocument,
  transactConfigDocumentForTest,
  writeConfig,
  writeConfigDocument,
} from './io.js';
import { CONFIG_RELATIVE_PATH, configPath, readConfigDocument } from './document.js';
import { createDefaultConfig } from './defaults.js';
import { toYaml } from './transform.js';
import { SPLITBRIEF_DIR, TREES_DIR } from '../../paths.js';
import { writeConfigYaml } from '#testing/helpers/config-io.js';
import { confinedAtomicWriteFileForTest } from '../../../lib/fs/atomic-write/write.js';

vi.mock('../../../lib/git/files.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/git/files.js')>()),
  checkIgnoredPaths: async () => [],
}));

let TMP: string;

beforeAll(() => {
  TMP = createTempDir('config-io-safety');
});

afterAll(() => {
  cleanupTempDir(TMP);
});

describe('config load safety', () => {
  describe('loadConfig', () => {
    itUnix('rejects initConfig when .splitbrief is a symlink', async () => {
      const dir = createTempDir('config-symlink-init');
      const outside = createTempDir('config-symlink-init-outside');
      try {
        mkdirSync(join(outside, 'nested'), { recursive: true });
        symlinkSync(outside, join(dir, SPLITBRIEF_DIR));

        await expect(initConfig(dir, createDefaultConfig())).rejects.toThrow(/unsafe path|symlink/);
      } finally {
        cleanupTempDir(outside);
        cleanupTempDir(dir);
      }
    });

    it('ignores config state without adding the retired project worktree directory', async () => {
      const dir = createTempDir('config-init-gitignore');
      try {
        await initConfig(dir, createDefaultConfig());

        const ignored = readFileSync(join(dir, '.gitignore'), 'utf-8')
          .split('\n')
          .map((line) => line.trim());
        expect(ignored).toContain(`${SPLITBRIEF_DIR}/`);
        expect(ignored).not.toContain(`${TREES_DIR}/`);
      } finally {
        cleanupTempDir(dir);
      }
    });

    it('explicit initialization preserves a tracked-config exception', async () => {
      const dir = createTempDir('config-init-exception');
      const ignorePath = join(dir, '.gitignore');
      const before = 'node_modules/\n.splitbrief/*\n!.splitbrief/config.yaml\n.trees/\n';
      try {
        writeFileSync(ignorePath, before);

        await initConfig(dir, createDefaultConfig());

        expect(readFileSync(ignorePath, 'utf8')).toBe(before);
      } finally {
        cleanupTempDir(dir);
      }
    });

    it.each([writeConfig, writeConfigDocument])(
      'ordinary synchronous writers leave existing ignore rules unchanged: %s',
      (write) => {
        const dir = createTempDir('config-write-ignore');
        const ignorePath = join(dir, '.gitignore');
        const before = 'node_modules/\n';
        try {
          writeFileSync(ignorePath, before);
          if (write === writeConfig) writeConfig(dir, createDefaultConfig());
          else writeConfigDocument(dir, 'version: 3\n', []);

          expect(readFileSync(ignorePath, 'utf8')).toBe(before);
        } finally {
          cleanupTempDir(dir);
        }
      },
    );

    itUnix('explicit initialization refuses a symlinked ignore file', async () => {
      const dir = createTempDir('config-init-ignore-symlink');
      const outside = createTempDir('config-init-ignore-outside');
      const sentinel = join(outside, '.gitignore');
      try {
        writeFileSync(sentinel, 'external sentinel\n');
        symlinkSync(sentinel, join(dir, '.gitignore'));

        await expect(initConfig(dir, createDefaultConfig())).rejects.toThrow(
          /refusing to write through symlink/,
        );
        expect(existsSync(configPath(dir))).toBe(false);
        expect(readFileSync(sentinel, 'utf8')).toBe('external sentinel\n');
      } finally {
        cleanupTempDir(outside);
        cleanupTempDir(dir);
      }
    });

    itUnix('keeps an external gitignore target unchanged when serializing config', () => {
      const dir = createTempDir('config-gitignore-serialize');
      const outside = createTempDir('config-gitignore-serialize-outside');
      const sentinel = join(outside, '.gitignore');
      try {
        writeFileSync(sentinel, 'external sentinel\n');
        symlinkSync(sentinel, join(dir, '.gitignore'));

        writeConfig(dir, createDefaultConfig());

        expect(loadConfig(dir).config).toEqual(createDefaultConfig());
        expect(readFileSync(sentinel, 'utf-8')).toBe('external sentinel\n');
      } finally {
        cleanupTempDir(outside);
        cleanupTempDir(dir);
      }
    });

    it('preserves hand-edited config content without initializing gitignore', () => {
      const dir = createTempDir('config-gitignore-document');
      const rawYaml = '# keep this note\nversion: 3\ncustom: retained\n';
      try {
        const written = writeConfigDocument(dir, rawYaml, [
          { path: ['workflow', 'approve'], value: 'none' },
        ]);

        expect(written).toContain('# keep this note');
        expect(written).toContain('custom: retained');
        expect(written).toContain('approve: none');
        expect(readFileSync(join(dir, SPLITBRIEF_DIR, 'config.yaml'), 'utf-8')).toBe(written);
        expect(existsSync(join(dir, '.gitignore'))).toBe(false);
      } finally {
        cleanupTempDir(dir);
      }
    });

    itUnix(
      'keeps an external gitignore target unchanged when saving a hand-edited document',
      () => {
        const dir = createTempDir('config-gitignore-document-symlink');
        const outside = createTempDir('config-gitignore-document-symlink-outside');
        const sentinel = join(outside, '.gitignore');
        try {
          writeFileSync(sentinel, 'external sentinel\n');
          symlinkSync(sentinel, join(dir, '.gitignore'));

          const written = writeConfigDocument(dir, 'version: 3\n', []);

          expect(readFileSync(configPath(dir), 'utf8')).toBe(written);
          expect(readFileSync(sentinel, 'utf-8')).toBe('external sentinel\n');
        } finally {
          cleanupTempDir(outside);
          cleanupTempDir(dir);
        }
      },
    );

    itUnix('rejects writeConfig when .splitbrief is a symlink', () => {
      const dir = createTempDir('config-symlink-write');
      const outside = createTempDir('config-symlink-write-outside');
      try {
        mkdirSync(join(outside, 'nested'), { recursive: true });
        symlinkSync(outside, join(dir, SPLITBRIEF_DIR));

        expect(() => writeConfig(dir, createDefaultConfig())).toThrow(/unsafe path|symlink/);
      } finally {
        cleanupTempDir(outside);
        cleanupTempDir(dir);
      }
    });

    itUnix('names .splitbrief when it is a symlink to a folder inside the project', () => {
      const dir = createTempDir('config-symlink-parent-inside');
      try {
        mkdirSync(join(dir, 'kept'));
        symlinkSync(join(dir, 'kept'), join(dir, SPLITBRIEF_DIR));

        expect(() => loadConfig(dir)).toThrow(
          `refusing symlinked parent directory: ${SPLITBRIEF_DIR}`,
        );
      } finally {
        cleanupTempDir(dir);
      }
    });

    itUnix('rejects reading config through final symlinks', () => {
      const dir = createTempDir('config-symlink-read');
      const outside = createTempDir('config-symlink-outside');
      try {
        mkdirSync(join(dir, SPLITBRIEF_DIR), { recursive: true });
        writeFileSync(join(outside, 'config.yaml'), 'version: 3\n');
        symlinkSync(join(outside, 'config.yaml'), join(dir, SPLITBRIEF_DIR, 'config.yaml'));

        expect(() => loadConfig(dir)).toThrow(/unsafe path/);
      } finally {
        cleanupTempDir(outside);
        cleanupTempDir(dir);
      }
    });

    itUnix('rejects a config file symlink whose target stays inside the project', () => {
      const dir = createTempDir('config-symlink-read-inside');
      try {
        const configDir = join(dir, SPLITBRIEF_DIR);
        mkdirSync(configDir, { recursive: true });
        const target = join(configDir, 'kept.yaml');
        writeFileSync(target, 'version: 3\n');
        symlinkSync(target, join(configDir, 'config.yaml'));

        let thrownMessage = '';
        try {
          loadConfig(dir);
        } catch (err) {
          thrownMessage = (err as Error).message;
        }
        expect(thrownMessage).toContain('refusing to read through symlink');
        expect(thrownMessage).toContain(CONFIG_RELATIVE_PATH);
        expect(thrownMessage).not.toContain(dir);
      } finally {
        cleanupTempDir(dir);
      }
    });

    it('throws instead of silently using defaults when an existing config cannot be read', () => {
      const dir = createTempDir('config-unreadable');
      try {
        const configDir = join(dir, SPLITBRIEF_DIR);
        mkdirSync(configDir, { recursive: true });
        mkdirSync(join(configDir, 'config.yaml'), { recursive: true });

        let thrownMessage = '';
        try {
          loadConfig(dir);
        } catch (err) {
          thrownMessage = (err as Error).message;
        }
        expect(thrownMessage).toContain('could not be read');
        expect(thrownMessage).toContain(CONFIG_RELATIVE_PATH);
        expect(thrownMessage).not.toContain(dir);
      } finally {
        cleanupTempDir(dir);
      }
    });

    it('returns no warnings when no api keys in config', () => {
      const dir = join(TMP, 'no-warn');
      writeConfigYaml(dir, {
        version: 3,
        implementer: { provider: 'ollama', model: 'codellama:13b' },
      });

      const { warnings } = loadConfig(dir);
      expect(warnings).toEqual([]);
    });

    it('throws when YAML parses to a primitive', () => {
      const dir = join(TMP, 'yaml-primitive');
      const configDir = join(dir, SPLITBRIEF_DIR);
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'config.yaml'), '42', 'utf-8');

      expect(() => loadConfig(dir)).toThrow(/must be a YAML object/);
    });

    it('throws when YAML parses to an array', () => {
      const dir = join(TMP, 'yaml-array');
      const configDir = join(dir, SPLITBRIEF_DIR);
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'config.yaml'), '- item1\n- item2', 'utf-8');

      expect(() => loadConfig(dir)).toThrow(/must be a YAML object/);
    });

    it('does not leak api-specific defaults into cli implementer (kind mismatch)', () => {
      const dir = join(TMP, 'kind-mismatch');
      writeConfigYaml(dir, {
        version: 3,
        planner: { kind: 'cli', tool: 'claude-code' },
        implementer: {
          kind: 'cli',
          tool: 'codex',
          model: 'gpt-5.4-mini',
          context_length: 32768,
          temperature: 0.3,
        },
      });

      const { config } = loadConfig(dir);
      expect(config.implementer.kind).toBe('cli');
      expect((config.implementer as Record<string, unknown>).provider).toBeUndefined();
      expect((config.implementer as Record<string, unknown>).apiBase).toBeUndefined();
    });

    it('does not leak ollama defaults into a different-provider implementer (model omitted)', () => {
      const dir = join(TMP, 'provider-mismatch');
      writeConfigYaml(dir, {
        version: 3,
        implementer: {
          kind: 'api',
          provider: 'custom-endpoint',
          api_base: 'https://api.example.test/v1',
          api_key: 'test-key',
        },
      });

      expect(() => loadConfig(dir)).toThrow(/implementer\.model/);
    });

    it('throws for an empty YAML file', () => {
      const dir = join(TMP, 'empty-yaml');
      const configDir = join(dir, SPLITBRIEF_DIR);
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'config.yaml'), '', 'utf-8');

      expect(() => loadConfig(dir)).toThrow(/must be a YAML object/);
    });

    it('throws mentioning the missing field when shell implementer lacks command', () => {
      const dir = join(TMP, 'missing-command');
      writeConfigYaml(dir, {
        version: 3,
        implementer: { kind: 'shell', model: 'llama3' },
      });

      expect(() => loadConfig(dir)).toThrow(/implementer\.command/);
    });

    it('throws mentioning expected type when temperature is a string', () => {
      const dir = join(TMP, 'wrong-type-temperature');
      writeConfigYaml(dir, {
        version: 3,
        implementer: {
          kind: 'api',
          provider: 'ollama',
          model: 'llama3',
          api_base: 'http://localhost:11434/v1',
          temperature: 'hot',
        },
      });

      let thrownMessage = '';
      try {
        loadConfig(dir);
      } catch (err) {
        thrownMessage = (err as Error).message;
      }
      expect(thrownMessage).toContain('implementer.temperature');
      expect(thrownMessage).toMatch(/number|type/i);
    });

    it('throws identifying invalid runner kind in the error message (v3 config)', () => {
      const dir = join(TMP, 'unknown-runner-kind');
      writeConfigYaml(dir, {
        version: 3,
        implementer: { kind: 'magic', model: 'llama3' },
      });

      let thrownMessage = '';
      try {
        loadConfig(dir);
      } catch (err) {
        thrownMessage = (err as Error).message;
      }
      expect(thrownMessage).toContain('implementer.kind');
      expect(thrownMessage).toMatch(/invalid|expected|discriminator/i);
    });

    it('invalid YAML syntax error says "Malformed YAML" not a cryptic Zod path', () => {
      const dir = join(TMP, 'yaml-syntax-error');
      const configDir = join(dir, SPLITBRIEF_DIR);
      mkdirSync(configDir, { recursive: true });
      writeFileSync(join(configDir, 'config.yaml'), ':\n  bad: [unclosed', 'utf-8');

      let thrownMessage = '';
      try {
        loadConfig(dir);
      } catch (err) {
        thrownMessage = (err as Error).message;
      }
      expect(thrownMessage).toContain('Malformed YAML');
      expect(thrownMessage).toContain(CONFIG_RELATIVE_PATH);
      expect(thrownMessage).not.toContain(dir);
      expect(thrownMessage).not.toMatch(/path.*\..*\./);
    });
  });
});

describe('config document transaction safety', () => {
  it.each([false, true])(
    'initialization preserves a config changed after detection, reconfigure=%s',
    async (force) => {
      const dir = createTempDir('config-init-conflict');
      try {
        const config = createDefaultConfig();
        if (force) writeConfig(dir, config);
        const before = readConfigDocument(dir);
        const external = writeConfig(dir, {
          ...config,
          workflow: { ...config.workflow, approve: 'none' },
        });

        const result = await initConfig(dir, config, {
          force,
          expectedRevision: before.revision,
        });

        expect(result.kind).toBe('conflict');
        expect(readFileSync(configPath(dir), 'utf8')).toBe(external);
        expect(existsSync(join(dir, '.gitignore'))).toBe(false);
      } finally {
        cleanupTempDir(dir);
      }
    },
  );

  it('represents a missing config only with the explicit absence revision and empty document', () => {
    const dir = createTempDir('config-missing-snapshot');
    try {
      const snapshot = readConfigDocument(dir);

      expect(snapshot.revision).toBeNull();
      expect(snapshot.rawBytes).toHaveLength(0);
      expect(snapshot.rawYaml).toBe('');
      expect(snapshot.document.contents).toBeNull();
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('binds the revision hash and identity to the exact bytes from one opened file', () => {
    const dir = createTempDir('config-coherent-read');
    try {
      writeConfig(dir, createDefaultConfig());
      const snapshot = readConfigDocument(dir);

      expect(snapshot.revision).not.toBeNull();
      expect(Buffer.from(snapshot.rawBytes).toString('utf8')).toBe(snapshot.rawYaml);
      expect(snapshot.document.toString()).toBe(snapshot.rawYaml);
      expect(snapshot.revision?.rawSha256).toBe(
        createHash('sha256').update(snapshot.rawBytes).digest('hex'),
      );
      expect(snapshot.revision?.fileIdentity.size).toBe(BigInt(snapshot.rawBytes.byteLength));
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('adds the ignore rule only with the save that creates the config', async () => {
    const dir = createTempDir('config-create-ignore');
    const ignorePath = join(dir, '.gitignore');
    try {
      const created = await transactConfigDocument(dir, null, [
        { path: [], value: toYaml(createDefaultConfig()) },
      ]);
      expect(created).toMatchObject({ kind: 'saved', ignoreRuleAdded: true });
      expect(readFileSync(ignorePath, 'utf8')).toBe(`${SPLITBRIEF_DIR}/\n`);

      const edit = [{ path: ['workflow', 'approve'], value: 'none' }];
      const edited = await transactConfigDocument(dir, readConfigDocument(dir).revision, edit);
      expect(edited).toMatchObject({ kind: 'saved', ignoreRuleAdded: false });

      writeFileSync(ignorePath, 'node_modules/\n');
      const later = await transactConfigDocument(dir, readConfigDocument(dir).revision, [
        { path: ['workflow', 'approve'], value: 'plan' },
      ]);
      expect(later).toMatchObject({ kind: 'saved', ignoreRuleAdded: false });
      expect(readFileSync(ignorePath, 'utf8')).toBe('node_modules/\n');
    } finally {
      cleanupTempDir(dir);
    }
  });

  itUnix(
    'leaves no config behind when the ignore rule fails, so the retry creates it',
    async () => {
      const dir = createTempDir('config-create-ignore-retry');
      const outside = createTempDir('config-create-ignore-retry-outside');
      const sentinel = join(outside, '.gitignore');
      const create = [{ path: [], value: toYaml(createDefaultConfig()) }];
      try {
        writeFileSync(sentinel, 'external sentinel\n');
        symlinkSync(sentinel, join(dir, '.gitignore'));

        await expect(transactConfigDocument(dir, null, create)).rejects.toThrow(
          /refusing to write through symlink/,
        );
        expect(existsSync(configPath(dir))).toBe(false);
        expect(readFileSync(sentinel, 'utf8')).toBe('external sentinel\n');

        rmSync(join(dir, '.gitignore'));
        await expect(transactConfigDocument(dir, null, create)).resolves.toMatchObject({
          kind: 'saved',
          ignoreRuleAdded: true,
        });
        expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe(`${SPLITBRIEF_DIR}/\n`);
      } finally {
        cleanupTempDir(outside);
        cleanupTempDir(dir);
      }
    },
  );

  it('adds a missing ignore rule when initialization overwrites a config', async () => {
    const dir = createTempDir('config-reconfigure-ignore');
    try {
      writeConfig(dir, createDefaultConfig());
      expect(existsSync(join(dir, '.gitignore'))).toBe(false);

      await expect(initConfig(dir, createDefaultConfig(), { force: true })).resolves.toMatchObject({
        kind: 'saved',
        ignoreRuleAdded: true,
      });
      expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe(`${SPLITBRIEF_DIR}/\n`);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('rejects invalid edits before replacing the config target', async () => {
    const dir = createTempDir('config-invalid-transaction');
    try {
      writeConfig(dir, createDefaultConfig());
      const before = readConfigDocument(dir);

      await expect(
        transactConfigDocument(dir, before.revision, [{ path: ['version'], value: 2 }]),
      ).rejects.toThrow(/Unsupported config version/);
      expect(readFileSync(configPath(dir), 'utf8')).toBe(before.rawYaml);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('rejects an ambiguous implementer edit before writing', async () => {
    const dir = createTempDir('config-ambiguous-implementer-edit');
    try {
      writeConfig(dir, createDefaultConfig());
      const before = readConfigDocument(dir);

      await expect(
        transactConfigDocument(dir, before.revision, [
          { path: ['implementer'], value: { model: 'saved-model' } },
        ]),
      ).rejects.toThrow(/implementer\.kind: .*Remove the implementer block/);
      expect(readFileSync(configPath(dir))).toEqual(before.rawBytes);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('reloads a valid implementer edit as the same seat', async () => {
    const dir = createTempDir('config-valid-implementer-edit');
    try {
      writeConfig(dir, createDefaultConfig());
      const before = readConfigDocument(dir);
      const implementer = { kind: 'cli', tool: 'codex', model: 'gpt-5.4-mini' };

      const result = await transactConfigDocument(dir, before.revision, [
        { path: ['implementer'], value: implementer },
      ]);

      expect(result.kind).toBe('saved');
      expect(loadConfig(dir).config.implementer).toEqual(implementer);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('returns conflict and preserves external bytes changed after the read', async () => {
    const dir = createTempDir('config-transaction-conflict');
    try {
      writeConfig(dir, createDefaultConfig());
      const before = readConfigDocument(dir);
      const external = before.rawYaml.replace('review: end', 'review: task');
      writeFileSync(configPath(dir), external);

      const result = await transactConfigDocument(dir, before.revision, [
        { path: ['workflow', 'approve'], value: 'none' },
      ]);

      expect(result).toMatchObject({ kind: 'conflict' });
      expect(readFileSync(configPath(dir), 'utf8')).toBe(external);
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('reloads and validates the visible intended bytes after durability uncertainty', async () => {
    const dir = createTempDir('config-transaction-uncertain');
    try {
      writeConfig(dir, createDefaultConfig());
      const before = readConfigDocument(dir);
      const result = await transactConfigDocumentForTest(
        dir,
        before.revision,
        [{ path: ['workflow', 'approve'], value: 'none' }],
        (path, bytes, options) =>
          confinedAtomicWriteFileForTest(path, bytes, options, {
            fsync: async (handle, target) => {
              if (target === 'directory')
                throw Object.assign(new Error('sync failed'), { code: 'EIO' });
              await handle.sync();
            },
          }),
      );

      expect(result).toMatchObject({ kind: 'durability-uncertain' });
      expect(loadConfig(dir).config.workflow.approve).toBe('none');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it('reports uncertainty from the valid bytes actually visible after a post-rename race', async () => {
    const dir = createTempDir('config-transaction-uncertain-different');
    try {
      writeConfig(dir, createDefaultConfig());
      const before = readConfigDocument(dir);
      const result = await transactConfigDocumentForTest(
        dir,
        before.revision,
        [{ path: ['workflow', 'approve'], value: 'none' }],
        (path, bytes, options) =>
          confinedAtomicWriteFileForTest(path, bytes, options, {
            fsync: async (handle, target) => {
              if (target === 'directory') {
                writeFileSync(
                  path,
                  Buffer.from(bytes).toString('utf8').replace('approve: none', 'approve: plan'),
                );
                throw Object.assign(new Error('sync failed'), { code: 'EIO' });
              }
              await handle.sync();
            },
          }),
      );

      expect(result).toMatchObject({ kind: 'durability-uncertain' });
      expect(loadConfig(dir).config.workflow.approve).toBe('plan');
    } finally {
      cleanupTempDir(dir);
    }
  });

  it.each([
    ['version: [', /Malformed YAML/],
    ['version: 3\nimplementer: {}\n', /implementer\.kind: /],
  ])('fails closed when post-rename uncertainty reveals %j', async (rawYaml, message) => {
    const dir = createTempDir('config-transaction-uncertain-invalid');
    try {
      writeConfig(dir, createDefaultConfig());
      const before = readConfigDocument(dir);

      await expect(
        transactConfigDocumentForTest(
          dir,
          before.revision,
          [{ path: ['workflow', 'approve'], value: 'none' }],
          (path, bytes, options) =>
            confinedAtomicWriteFileForTest(path, bytes, options, {
              fsync: async (handle, target) => {
                if (target === 'directory') {
                  writeFileSync(path, rawYaml);
                  throw Object.assign(new Error('sync failed'), { code: 'EIO' });
                }
                await handle.sync();
              },
            }),
        ),
      ).rejects.toThrow(message);
    } finally {
      cleanupTempDir(dir);
    }
  });
});
