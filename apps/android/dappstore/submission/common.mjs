import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, resolve, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const store = dirname(import.meta.dirname);
export const root = resolve(store, '../../..');
export const sha = (data) => createHash('sha256').update(data).digest('hex');
export const digest = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const json = (data) => Buffer.from(JSON.stringify(data, null, 2) + '\n');

export class ReviewError extends Error {}

export function requireThat(check, reason) {
  if (!check) throw new ReviewError(reason);
}

// Never echo form data, private paths, tool output or parser errors to a terminal.
export function checked(reason, fn) {
  try {
    return fn();
  } catch (err) {
    if (err instanceof ReviewError) throw err;
    throw new ReviewError(reason);
  }
}

export function file(path, limit = 64_000) {
  return checked('Missing or unreadable file. Check names, sizes and permissions.', () => {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = fstatSync(fd);
      const { size } = info;
      requireThat(info.isFile() && size > 0 && size <= limit, 'Expected a nonempty regular file within the size limit.');
      const bytes = readFileSync(fd);
      requireThat(bytes.length === size, 'Input changed while reading.');
      return bytes;
    } finally {
      closeSync(fd);
    }
  });
}

export function parse(data) {
  return checked('Use valid UTF-8 JSON.', () => JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data)));
}

export function outside(path) {
  return checked('Use an existing private directory outside the checkout.', () => {
    const actual = realpathSync(path);
    requireThat(lstatSync(path).isDirectory() && actual !== root && !actual.startsWith(root + sep),
      'Choose a directory outside the checkout, without a symlink.');
    return actual;
  });
}

export function keys(value, expected, description) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value) &&
    isDeepStrictEqual(Object.keys(value).sort(), [...expected].sort()), description);
}

export function text(value, max) {
  return typeof value === 'string' && value.trim() === value && value.length > 0 &&
    value.length <= max && !/[\p{Cc}\p{Cf}<>]|\b(?:todo|tbd|placeholder|changeme)\b/iu.test(value);
}

function publicName(name) {
  return name.length <= 253 && !isIP(name) &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(name) &&
    !/(?:^|\.)(?:example\.(?:com|net|org)|localhost|example|test|invalid|local|internal|onion)$/i.test(name);
}

export function publicLink(link) {
  return checked('Use a public HTTPS URL.', () => {
    const url = new URL(link);
    requireThat(text(link, 2048) && /^https:\/\/[^/?#@\\\s]+(?:\/[^?#\\\s]*)?$/i.test(link) &&
      publicName(url.hostname) && !url.port && !url.username && !url.password,
    'Use public HTTPS URLs without credentials, private hosts, queries or fragments.');
    return url.href.replace(/\/$/, '');
  });
}

export function email(value) {
  if (!text(value, 254)) return false;
  const [local, domain, ...rest] = value.split('@');
  return domain && !rest.length && /^[a-z0-9_+.-]{1,64}$/i.test(local) &&
    !/(?:^\.|\.{2}|\.$)/.test(local) && publicName(domain);
}

export function instant(value) {
  requireThat(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(value) &&
    Date.parse(value) <= Date.now() && new Date(value).toISOString() === (value.includes('.') ? value : value.slice(0, -1) + '.000Z'),
  'Use a valid UTC time, no later than now.');
  return Date.parse(value);
}
