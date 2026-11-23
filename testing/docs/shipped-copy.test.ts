import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { expect, it } from 'vitest';
import { userFacingFiles } from '../../scripts/user-facing-text.js';

const root = join(import.meta.dirname, '../..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const manifest: { files: string[] } = JSON.parse(read('package.json'));
const shipped = new Set(
  manifest.files
    .map((path) => posix.normalize(path))
    .filter((path) => path.endsWith('.md') || path === 'LICENSE'),
);

it('keeps excluded seats, providers, and custom commands out of public copy', () => {
  const excluded = [
    /\b(?:ollama|lm[- ]studio|llama[.-]cpp|copilot)\b/i,
    /\bkind\s*:\s*['`"]?(?:shell|agent)(?![-\w])|\bshell\/agent\b/i,
    /^\s*\| `(?:shell|agent)` \|/i,
    /\bcustom[\s-]?(?:commands?|runners?)\b/i,
  ];
  const website = userFacingFiles(root).filter((path) => path.startsWith('website/'));
  const matches = [...shipped, 'docs/README.md', ...website].flatMap((path) =>
    read(path)
      .split('\n')
      .filter((line) => excluded.some((pattern) => pattern.test(line)))
      .map((line) => `${path}: ${line.slice(0, 180)}`),
  );

  expect(matches).toEqual([]);
});

it('links to files that ship with the npm package', () => {
  const missing: string[] = [];
  for (const path of shipped) {
    const markdown = read(path).replaceAll(/^```[^\n]*\n[\s\S]*?^```\s*$/gm, '');
    for (const [, target = ''] of markdown.matchAll(/\]\(<?([^\s>)#]+)/g)) {
      if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(target)) continue;
      const resolved = posix.join(posix.dirname(path), target);
      if (!shipped.has(resolved)) missing.push(`${path}: ${target}`);
    }
  }

  expect(missing).toEqual([]);
});

it('keeps contributor design guides out of the package and public links', () => {
  const designGuide =
    /(?:^|\/)docs\/(?:workflow|concepts|approval-and-recovery|task-contract)(?:\.md|\/)?(?:[?#]|$)/i;
  expect([...shipped].filter((path) => designGuide.test(path))).toEqual([]);
  const links = [...shipped, 'docs/README.md', 'website/index.html'].flatMap((path) =>
    [...read(path).matchAll(/(?:\]\(|href=["'])<?([^\s>)"']+)/g)]
      .map(([, href = '']) => href)
      .filter((href) => designGuide.test(href.replace(/^(?:\.\/)?(?=[^/]+\.md\b)/, 'docs/')))
      .map((href) => `${path}: ${href}`),
  );

  expect(links).toEqual([]);
});
