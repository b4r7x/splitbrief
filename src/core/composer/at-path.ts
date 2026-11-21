export function* atPathReferences(text: string, startsDocument = true) {
  for (const match of text.matchAll(/@("([^"]*)"|'([^']*)'|(?:\\[\s\S]|[^\s])+)/g)) {
    const start = match.index;
    if (!(startsDocument && start === 0) && !/\s/.test(text.charAt(start - 1))) continue;
    const typedPath = match[0].slice(1);
    const quoted = match[2] !== undefined || match[3] !== undefined;
    yield {
      path: quoted ? typedPath.slice(1, -1) : typedPath.replace(/\\([\s\S])/g, '$1'),
      typedPath,
      explicit: typedPath.includes('/') || quoted,
      start,
      end: start + match[0].length,
    };
  }
}
