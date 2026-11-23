const JSON_HEADER = /(?<!\\)"retry-after"/gi;
const JSON_HEADER_LENGTH = '"retry-after"'.length;
const JSON_NUMBER = /((?<!\\)"retry-after"\s*:\s*)(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/gi;

type Mode = 'text' | 'colon' | 'value' | 'opaque';

/** Replace compound or quoted Retry-After values without losing line or write boundaries. */
export function createRetryAfterMask() {
  let mode: Mode = 'text';
  let carry = '';
  let depth = 0;
  let quoted = false;
  let escaped = false;

  function scan(chunk: string, final = false): string {
    const text = carry + chunk;
    carry = '';
    let visible = '';
    let at = 0;
    while (at < text.length) {
      if (mode === 'text') {
        JSON_HEADER.lastIndex = at;
        const header = JSON_HEADER.exec(text);
        if (header === null) {
          const end = final ? text.length : Math.max(at, text.length - JSON_HEADER_LENGTH);
          carry = text.slice(end);
          return visible + text.slice(at, end);
        }
        const end = header.index + header[0].length;
        visible += text.slice(at, end);
        at = end;
        mode = 'colon';
        continue;
      }
      if (mode === 'colon' || mode === 'value') {
        const whitespace = /^\s*/.exec(text.slice(at))?.[0] ?? '';
        visible += whitespace;
        at += whitespace.length;
        const ch = text.charAt(at);
        if (ch === '') break;
        if (mode === 'colon' && ch === ':') {
          visible += ch;
          at++;
          mode = 'value';
        } else if (mode === 'value' && (ch === '{' || ch === '[' || ch === '"')) {
          quoted = ch === '"';
          depth = quoted ? 0 : 1;
          mode = 'opaque';
          visible += ' ';
          at++;
        } else {
          mode = 'text';
        }
        continue;
      }
      const start = at;
      for (; at < text.length; at++) {
        const ch = text.charAt(at);
        if (quoted) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') quoted = false;
        } else if (ch === '"') {
          quoted = true;
        } else if (ch === '{' || ch === '[') {
          depth++;
        } else if (ch === '}' || ch === ']') {
          depth--;
        }
        if (depth === 0 && !quoted) {
          mode = 'text';
          at++;
          break;
        }
      }
      visible += text.slice(start, at).replace(/[^\r\n]/g, ' ');
    }
    return visible;
  }

  return { push: scan, flush: () => scan('', true) };
}

export function maskJsonRetryAfter(message: string): string {
  if (!/retry-after/i.test(message)) return message;
  const mask = createRetryAfterMask();
  return (mask.push(message) + mask.flush()).replace(
    JSON_NUMBER,
    (_match, key: string, number: string) => key + ' '.repeat(number.length),
  );
}
