import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..');

// npm runs all three on `npm publish`, in this order — a second hook means a second build.
const PUBLISH_BUILD_HOOKS = ['prepublishOnly', 'prepack', 'prepare'];

function readScripts(): Record<string, string> {
  const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8'));
  return manifest.scripts ?? {};
}

describe('package manifest', () => {
  it('declares Node 22 or newer in the package and root lock entry', () => {
    const manifest = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));

    expect(manifest.engines.node).toBe('>=22.0.0');
    expect(lock.packages[''].engines.node).toBe(manifest.engines.node);
  });

  it('builds exactly once per publish, via prepare', () => {
    const scripts = readScripts();

    const defined = PUBLISH_BUILD_HOOKS.filter((hook) => scripts[hook] !== undefined);

    expect(defined).toEqual(['prepare']);
    expect(scripts.prepare).toBe('npm run build');
  });
});
