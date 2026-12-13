// Offline banner draft from the two approved brand source files. No fonts or downloads.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';

const root = realpathSync(resolve(import.meta.dirname, '../../../..'));
const sources = {
  'mark-night.svg': '245bf4e1b18e8c8e226b6a57a35ffc0bcb676058426436d0430c09a582b87bd8',
  'wordmark-night.svg': 'bbd7018d139ff4b23a6a55a4f48d506a0c1a3822101bf6dd8dfaad87132f2aa7',
};

export function bannerPng() {
  let svg = readFileSync(join(import.meta.dirname, 'banner.svg'), 'utf8');
  for (const [file, digest] of Object.entries(sources)) {
    const vector = readFileSync(join(root, 'packages/ui-tokens/brand', file));
    if (createHash('sha256').update(vector).digest('hex') !== digest) {
      throw new Error('Brand vector changed. Review the artwork before updating the pin.');
    }
    const ref = `brand:${file}`;
    if (svg.split(ref).length !== 2) throw new Error('Each brand vector must appear once.');
    svg = svg.replace(ref, `data:image/svg+xml;base64,${vector.toString('base64')}`);
  }
  return execFileSync('rsvg-convert', ['--format=png'], {
    input: svg, maxBuffer: 5_000_000, timeout: 15_000,
  });
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error('Pass a new private directory outside the checkout.');
  const dir = resolve(process.argv[2]);
  const parent = realpathSync(resolve(dir, '..'));
  if (parent === root || parent.startsWith(root + sep)) throw new Error('Choose a directory outside the checkout.');
  const data = bannerPng();
  mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'banner.png'), data, { flag: 'wx', mode: 0o600 });
  console.log('ok local banner draft, awaiting visual review', createHash('sha256').update(data).digest('hex'));
}
