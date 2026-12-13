#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measure } from './measure.mjs';
import { page } from './page.mjs';

const destination = process.argv[2];
assert.ok(process.argv.length === 3 && destination && isAbsolute(destination),
  'Pass one fresh absolute directory outside the checkout');
const root = fileURLToPath(new URL('../../../', import.meta.url));
const target = resolve(destination);
const dir = resolve(realpathSync(dirname(target)), basename(target));
assert.ok(!dir.startsWith(root), 'Keep rehearsal output outside the checkout');
const { model, evidence } = await measure();
const html = page(model);
const digest = createHash('sha256').update(html).digest('hex');
mkdirSync(dir, { mode: 0o700 });
const write = (name, body) => writeFileSync(resolve(dir, name), body, { mode: 0o600, flag: 'wx' });
write('iPhone.html', html);
write('measurements.json', JSON.stringify({ sha256: digest, ...evidence }, null, 2) + '\n');
console.log('ok encrypted URL checks', evidence.sizes.length, 'sha256=' + digest);
