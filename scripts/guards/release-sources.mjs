import { readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';

// Source maps establish module provenance; chunk names never grant exemptions.
// A mapping owns the span up to the next mapping, including multiline literals.
// Explicit unmapped segments and the unmapped prefix are always inspected.
const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
function decode(segment) {
  const values = [];
  let value = 0, shift = 0;
  for (const char of segment) {
    const digit = alphabet.indexOf(char);
    if (digit < 0 || shift > 30) throw new Error('invalid source map VLQ');
    value += (digit & 31) * 2 ** shift;
    if (digit & 32) shift += 5;
    else {
      values.push(value % 2 ? -Math.floor(value / 2) : value / 2);
      value = 0; shift = 0;
    }
  }
  if (shift) throw new Error('truncated source map VLQ');
  return values;
}

export function sourceMap(path, root) {
  const data = JSON.parse(readFileSync(path, 'utf8'));
  if (data.version !== 3 || !Array.isArray(data.sources) ||
      !data.sources.every((source) => typeof source === 'string') ||
      typeof data.mappings !== 'string' ||
      (data.sourceRoot !== undefined && typeof data.sourceRoot !== 'string') ||
      (data.sourcesContent !== undefined && (!Array.isArray(data.sourcesContent) ||
        data.sourcesContent.length !== data.sources.length ||
        !data.sourcesContent.every((source) => source === null || typeof source === 'string')))) {
    throw new Error(`unsupported source map: ${path}`);
  }
  const sources = data.sources.map((source, i) => {
    const absolute = resolve(dirname(path), data.sourceRoot ?? '', source);
    const normalized = absolute.replaceAll('\\', '/');
    const dependency = normalized.split('/node_modules/').slice(1).at(-1);
    const workspace = /^@opensquadron\/([^/]+)\/(.+)$/.exec(dependency ?? '');
    return { path: workspace ? `packages/${workspace[1]}/${workspace[2]}` : relative(root, absolute).replaceAll('\\', '/'),
      vendor: dependency !== undefined && !workspace,
      text: data.sourcesContent?.[i] };
  });
  return { ...data, sources };
}

export function ownGenerated(text, map) {
  const lines = text.split('\n'), mappings = map.mappings.split(';');
  const ranges = [];
  let source = 0, offset = 0, origin;
  const own = lines.map((line, i) => {
    let column = 0, cursor = 0, result = '';
    const append = (end) => {
      const span = line.slice(cursor, end);
      if (span.length) ranges.push({ start: offset + cursor, end: offset + end, path: origin?.path });
      result += origin?.vendor ? ' '.repeat(span.length) : span;
      cursor = end;
    };
    for (const segment of (mappings[i] ?? '').split(',').filter(Boolean)) {
      const fields = decode(segment);
      if (![1, 4, 5].includes(fields.length)) throw new Error('invalid source map segment');
      column += fields[0];
      if (fields[0] < 0 || column > line.length) throw new Error('invalid source map column');
      append(column);
      if (fields.length > 1) {
        source += fields[1];
        if (!map.sources[source]) throw new Error('invalid source map source index');
        origin = map.sources[source];
      } else origin = undefined;
    }
    append(line.length);
    offset += line.length + 1;
    return result;
  }).join('\n');
  return { text: own, originAt(position) {
    let low = 0, high = ranges.length - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1, range = ranges[mid];
      if (position < range.start) high = mid - 1;
      else if (position >= range.end) low = mid + 1;
      else return range.path;
    }
  } };
}
