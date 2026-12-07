import { redactSecretsWithMetadata, type RedactSecretsOptions } from '../redact/secrets.js';

const publicationBrand = Symbol('publication');
type Part = string | Readonly<{ command: string }>;

export interface Publication {
  readonly [publicationBrand]: true;
  readonly parts: readonly Part[];
  toString(): string;
}

export function isPublication(value: unknown): value is Publication {
  return typeof value === 'object' && value !== null && publicationBrand in value;
}

function fromParts(parts: readonly Part[]): Publication {
  return {
    [publicationBrand]: true,
    parts,
    toString: () => parts.map((part) => (typeof part === 'string' ? part : part.command)).join(''),
  };
}

/** The formatter redacts the other arguments and supplies the public project operand. */
export function publishedCommand(command: string): Publication {
  return fromParts([{ command }]);
}

/** The run's original folder stays visible in the move-back instruction. */
export function publishedPath(path: string): Publication {
  return fromParts([{ command: path }]);
}

export function publication(...values: (string | Publication)[]): Publication {
  return fromParts(values.flatMap((value) => (typeof value === 'string' ? [value] : value.parts)));
}

export function slicePublication(
  value: string | Publication,
  start: number,
  end?: number,
): string | Publication {
  if (typeof value === 'string') return value.slice(start, end);
  const full = String(value);
  const from = Math.max(0, start);
  const to = end === undefined ? full.length : Math.min(full.length, end);
  if (to <= from) return '';
  const parts: Part[] = [];
  let offset = 0;
  let hasCommand = false;
  for (const part of value.parts) {
    const text = typeof part === 'string' ? part : part.command;
    const partEnd = offset + text.length;
    const sliceFrom = Math.max(from, offset);
    const sliceTo = Math.min(to, partEnd);
    if (sliceTo > sliceFrom) {
      const piece = text.slice(sliceFrom - offset, sliceTo - offset);
      if (typeof part === 'string') {
        parts.push(piece);
      } else {
        hasCommand = true;
        parts.push({ command: piece });
      }
    }
    offset = partEnd;
    if (offset >= to) break;
  }
  return hasCommand ? fromParts(parts) : full.slice(from, to);
}

export function publishText(
  value: string | Publication,
  clean: (text: string) => string,
  options?: Pick<RedactSecretsOptions, 'logicalLineAssignments'>,
): {
  text: string;
  redacted: boolean;
  publication?: Publication;
} {
  if (typeof value === 'string') return redactSecretsWithMetadata(clean(value), options);
  // The offsets belong to the typed spans. Identical characters in prose are ordinary text.
  const commands: { start: number; width: number; command: string }[] = [];
  let template = '';
  let prose = '';
  for (const part of value.parts) {
    if (typeof part === 'string') {
      prose += part;
    } else {
      template += clean(prose);
      prose = '';
      commands.push({ start: template.length, width: 1, command: clean(part.command) });
      template += '\uFFFC';
    }
  }
  const masked = redactSecretsWithMetadata(template + clean(prose), {
    ...options,
    onReplacement(start, removed, inserted) {
      for (const span of commands) {
        if (span.start >= start + removed) span.start += inserted - removed;
        else if (span.start >= start) {
          // A mask crossing the command removes its placeholder. Keep the command after the mask.
          span.start = start + inserted;
          span.width = 0;
        }
      }
    },
  });
  const parts: Part[] = [];
  let end = 0;
  for (const span of commands) {
    parts.push(masked.text.slice(end, span.start));
    if (span.width === 0) parts.push('\n');
    parts.push({ command: span.command });
    end = span.start + span.width;
    if (span.width === 0 && end < masked.text.length && masked.text[end] !== '\n') parts.push('\n');
  }
  parts.push(masked.text.slice(end));
  const rendered = fromParts(parts);
  return { text: String(rendered), redacted: masked.redacted, publication: rendered };
}

// The wire fields stay strings. Only the object that owns a field carries its local provenance.
const fields = new WeakMap<object, Map<string, Publication>>();

export function bindPublication(owner: object, key: string, value: Publication): void {
  fields.set(owner, new Map(fields.get(owner)).set(key, value));
}

export function fieldPublication(owner: object, key: string, value: string): string | Publication {
  const known = fields.get(owner)?.get(key);
  return known !== undefined && String(known) === value ? known : value;
}

export function carryPublications<T extends object>(source: object, target: T): T {
  const known = fields.get(source);
  if (known !== undefined) fields.set(target, known);
  return target;
}

type WireValue<T> = T extends Publication ? string : T;

export function publicationRecord<const T extends object>(
  record: T,
): {
  -readonly [K in keyof T]: WireValue<T[K]>;
};
export function publicationRecord(record: object): object {
  const result = { ...record };
  for (const [key, value] of Object.entries(record)) {
    if (isPublication(value)) {
      Object.assign(result, { [key]: String(value) });
      bindPublication(result, key, value);
    }
  }
  return result;
}

/** JSON escapes belong inside the command when a diagnostic log serializes a typed field. */
export function jsonPublication(record: object): Publication | undefined {
  if (!fields.has(record)) return undefined;
  const parts: Part[] = ['{'];
  for (const [key, value] of Object.entries(record)) {
    const field = typeof value === 'string' ? fieldPublication(record, key, value) : value;
    if (isPublication(field)) {
      if (parts.length > 1) parts.push(',');
      parts.push(JSON.stringify(key) + ':"');
      for (const part of field.parts) {
        const escaped = JSON.stringify(typeof part === 'string' ? part : part.command).slice(1, -1);
        parts.push(typeof part === 'string' ? escaped : { command: escaped });
      }
      parts.push('"');
    } else {
      const entry = JSON.stringify({ [key]: value }).slice(1, -1);
      if (entry !== '') parts.push(parts.length > 1 ? ',' : '', entry);
    }
  }
  parts.push('}');
  return fromParts(parts);
}
