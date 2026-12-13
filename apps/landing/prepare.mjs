/** Prepare one immutable set of bytes for preview and subsequent promotion. */
import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const source = new URL('./site/', import.meta.url);
const index = new URL('index.html', source);
const [destination, pin] = process.argv.slice(2);

if (!destination || !/^[0-9a-f]{64}$/.test(pin ?? '') || process.argv.length !== 4) {
  throw new Error('Usage: node prepare.mjs NEW_DIRECTORY EXPECTED_SHA256');
}
if ((await readdir(source)).join() !== 'index.html' || !(await lstat(index)).isFile()) {
  throw new Error('Expected one regular file named index.html');
}
const bytes = await readFile(index);
const digest = value => createHash('sha256').update(value).digest('hex');
if (digest(bytes) !== pin) throw new Error('Source differs from the accepted page');

const folder = resolve(destination);
if (folder.startsWith(new URL('.', source).pathname)) throw new Error('Choose a directory outside site/');
await mkdir(folder, { mode: 0o700 });
const output = resolve(folder, 'index.html');
await writeFile(output, bytes, { flag: 'wx', mode: 0o644 });
if (digest(await readFile(output)) !== pin) throw new Error('Output digest failed');
console.log('Prepared', folder, 'sha256=' + pin);
