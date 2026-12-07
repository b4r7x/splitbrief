const C_ESCAPES = new Map<string, number>([
  ['a', 0x07],
  ['b', 0x08],
  ['t', 0x09],
  ['n', 0x0a],
  ['v', 0x0b],
  ['f', 0x0c],
  ['r', 0x0d],
  ['"', 0x22],
  ['\\', 0x5c],
]);
const OCTAL_BYTE_RE = /^[0-3][0-7]{2}$/;
const DIFF_GIT_PREFIX = 'diff --git ';
const OTHER_EXTENDED_HEADER_PREFIXES = [
  'old mode ',
  'new mode ',
  'deleted file mode ',
  'new file mode ',
  'similarity index ',
  'dissimilarity index ',
  'index ',
] as const;

/** Decodes the interior of a Git C-quoted path into UTF-8 in one pass. */
function unquoteGitPath(raw: string): string | null {
  if (!raw.includes('\\')) return raw;
  const bytes: number[] = [];
  let plainStart = 0;
  let i = 0;

  const flushPlain = (end: number): void => {
    if (end <= plainStart) return;
    for (const byte of Buffer.from(raw.slice(plainStart, end), 'utf8')) bytes.push(byte);
  };

  while (i < raw.length) {
    if (raw[i] !== '\\') {
      i++;
      continue;
    }
    flushPlain(i);
    const next = raw[i + 1];
    if (next === undefined) return null;
    const named = C_ESCAPES.get(next);
    if (named !== undefined) {
      bytes.push(named);
      i += 2;
      plainStart = i;
      continue;
    }
    const octal = raw.slice(i + 1, i + 4);
    if (OCTAL_BYTE_RE.test(octal)) {
      bytes.push(Number.parseInt(octal, 8));
      i += 4;
      plainStart = i;
      continue;
    }
    return null;
  }
  flushPlain(raw.length);
  return Buffer.from(bytes).toString('utf8');
}

function readQuotedToken(text: string): { value: string; end: number } | null {
  if (text[0] !== '"') return null;
  let i = 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      if (i + 1 >= text.length) return null;
      i += 2;
      continue;
    }
    if (ch === '"') {
      const value = unquoteGitPath(text.slice(1, i));
      return value === null ? null : { value, end: i + 1 };
    }
    i++;
  }
  return null;
}

function stripSidePrefix(input: { path: string; side: 'a' | 'b' }): string | null {
  const prefix = input.side === 'a' ? 'a/' : 'b/';
  if (!input.path.startsWith(prefix) || input.path.length === prefix.length) return null;
  return input.path.slice(prefix.length);
}

type FileMarker = { kind: 'path'; path: string } | { kind: 'null' };

function parseSidePath(input: { raw: string; side: 'a' | 'b' }): string | null {
  const { raw, side } = input;
  if (!raw.startsWith('"')) return stripSidePrefix({ path: raw, side });
  const token = readQuotedToken(raw);
  if (token === null || token.end !== raw.length) return null;
  return stripSidePrefix({ path: token.value, side });
}

function parseFileMarker(input: { raw: string; side: 'a' | 'b' }): FileMarker | null {
  const trimmed = input.raw.endsWith('\t') ? input.raw.slice(0, -1) : input.raw;
  if (trimmed === '/dev/null') return { kind: 'null' };
  const path = parseSidePath({ raw: trimmed, side: input.side });
  return path === null ? null : { kind: 'path', path };
}

function parseAmbiguousHeaderPaths(input: {
  body: string;
  section: string;
  bodyStart: number;
}): { before: string; after: string } | null {
  const { body, section, bodyStart } = input;
  let from: string | null = null;
  let to: string | null = null;
  let minusMarker: FileMarker | null = null;
  let plusMarker: FileMarker | null = null;
  let cursor = bodyStart;
  while (cursor < section.length) {
    const nextNl = section.indexOf('\n', cursor);
    const end = nextNl === -1 ? section.length : nextNl;
    const lineEnd = end > cursor && section[end - 1] === '\r' ? end - 1 : end;
    const line = section.slice(cursor, lineEnd);
    cursor = nextNl === -1 ? section.length : nextNl + 1;
    if (minusMarker !== null) {
      if (line.startsWith('+++ ')) {
        plusMarker = parseFileMarker({ raw: line.slice('+++ '.length), side: 'b' });
      }
      break;
    }
    if (line.startsWith('rename from ')) {
      from = line.slice('rename from '.length);
    } else if (line.startsWith('copy from ')) {
      from = line.slice('copy from '.length);
    } else if (line.startsWith('rename to ')) {
      to = line.slice('rename to '.length);
    } else if (line.startsWith('copy to ')) {
      to = line.slice('copy to '.length);
    } else if (line.startsWith('--- ')) {
      minusMarker = parseFileMarker({ raw: line.slice('--- '.length), side: 'a' });
      if (minusMarker === null) break;
    } else if (!OTHER_EXTENDED_HEADER_PREFIXES.some((prefix) => line.startsWith(prefix))) {
      break;
    }
  }
  if (from !== null && to !== null && `${from} b/${to}` === body) {
    return { before: from, after: to };
  }
  if (minusMarker === null || plusMarker === null) return null;
  if (minusMarker.kind === 'path' && plusMarker.kind === 'path') {
    return `${minusMarker.path} b/${plusMarker.path}` === body
      ? { before: minusMarker.path, after: plusMarker.path }
      : null;
  }
  if (minusMarker.kind === 'null' && plusMarker.kind === 'path') {
    const suffix = ` b/${plusMarker.path}`;
    if (body.length <= suffix.length || !body.endsWith(suffix)) return null;
    return { before: body.slice(0, body.length - suffix.length), after: plusMarker.path };
  }
  if (minusMarker.kind === 'path' && plusMarker.kind === 'null') {
    const prefix = `${minusMarker.path} b/`;
    if (body.length <= prefix.length || !body.startsWith(prefix)) return null;
    return { before: minusMarker.path, after: body.slice(prefix.length) };
  }
  return null;
}

function splitUnquotedPair(input: {
  body: string;
  section: string;
  bodyStart: number;
}): { before: string; after: string } | null {
  const { body, section, bodyStart } = input;
  const firstSep = body.indexOf(' b/', 1);
  if (firstSep === -1) return null;
  const lastSep = body.lastIndexOf(' b/');
  if (firstSep === lastSep) {
    const after = body.slice(firstSep + 3);
    return after.length === 0 ? null : { before: body.slice(0, firstSep), after };
  }
  if (bodyStart < section.length) {
    const resolved = parseAmbiguousHeaderPaths(input);
    if (resolved !== null) return resolved;
  }
  const mid = (body.length - 3) / 2;
  if (
    Number.isInteger(mid) &&
    mid > 0 &&
    body.slice(mid, mid + 3) === ' b/' &&
    body.slice(0, mid) === body.slice(mid + 3)
  ) {
    const path = body.slice(0, mid);
    return { before: path, after: path };
  }
  const after = body.slice(lastSep + 3);
  return after.length === 0 ? null : { before: body.slice(0, lastSep), after };
}

function parseSectionHeader(section: string): { before: string; after: string } | null {
  const nl = section.indexOf('\n');
  const rawHeader = nl === -1 ? section : section.slice(0, nl);
  const headerLine = rawHeader.endsWith('\r') ? rawHeader.slice(0, -1) : rawHeader;
  if (!headerLine.startsWith(DIFF_GIT_PREFIX)) return null;
  const rest = headerLine.slice(DIFF_GIT_PREFIX.length);

  if (rest.startsWith('"')) {
    const first = readQuotedToken(rest);
    if (first === null || rest[first.end] !== ' ') return null;
    const before = stripSidePrefix({ path: first.value, side: 'a' });
    const after = parseSidePath({ raw: rest.slice(first.end + 1), side: 'b' });
    return before === null || after === null ? null : { before, after };
  }

  const quoteIndex = rest.indexOf('"');
  if (quoteIndex !== -1) {
    if (quoteIndex < 4 || rest[quoteIndex - 1] !== ' ') return null;
    const before = stripSidePrefix({ path: rest.slice(0, quoteIndex - 1), side: 'a' });
    const after = parseSidePath({ raw: rest.slice(quoteIndex), side: 'b' });
    return before === null || after === null ? null : { before, after };
  }

  const body = stripSidePrefix({ path: rest, side: 'a' });
  if (body === null) return null;
  return splitUnquotedPair({
    body,
    section,
    bodyStart: nl === -1 ? section.length : nl + 1,
  });
}

export function splitDiffByFile(diff: string): { before: string; after: string; diff: string }[] {
  const sections: { before: string; after: string; diff: string }[] = [];
  for (const section of diff.split(/^(?=diff --git )/m)) {
    const header = parseSectionHeader(section);
    if (header === null) continue;
    sections.push({ before: header.before, after: header.after, diff: section });
  }
  return sections;
}

export function summarizeDiff(diff: string) {
  const headers = new Set<string>();
  let inHunk = false;
  let linesAdded = 0;
  let linesRemoved = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      headers.add(line);
      inHunk = false;
    } else if (line.startsWith('@@ ')) inHunk = true;
    else if (inHunk && line.startsWith('+')) linesAdded++;
    else if (inHunk && line.startsWith('-')) linesRemoved++;
  }
  return { files: headers.size, linesAdded, linesRemoved };
}
