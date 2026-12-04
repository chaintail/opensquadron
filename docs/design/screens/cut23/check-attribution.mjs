#!/usr/bin/env node
// Checks that the Coingecko attribution line and link written in S17, S23 and C1 equal the line and
// link in the G-CG1 file (docs/listings/coingecko-attribution.md, section 3). Exit 0 when all match.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join, relative } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..', '..');
const sourcePath = join(root, 'docs', 'listings', 'coingecko-attribution.md');
const specs = ['S17-data-sources.md', 'S23-policy.md', 'C1-treasury-card.md'];

function sourceValues(text) {
  const section = text.split(/^## 3\. /m)[1];
  if (!section) throw new Error('section 3 not found in the G-CG1 file');
  const line = /^- Line: \*\*(.+?)\*\*\s*$/m.exec(section)?.[1];
  const link = /^- Link target: (\S+)/m.exec(section)?.[1];
  if (!line || !link) throw new Error('line or link target not found in section 3 of the G-CG1 file');
  return { line, link };
}

function specValues(text) {
  const cell = (name) => new RegExp(`^\\| ${name} \\| (.+?) \\|\\s*$`, 'm').exec(text)?.[1]?.trim();
  return { line: cell('Attribution line'), link: cell('Attribution link') };
}

const want = sourceValues(readFileSync(sourcePath, 'utf8'));
let failed = 0;
for (const name of specs) {
  const path = join(here, name);
  const text = readFileSync(path, 'utf8');
  const got = specValues(text);
  const problems = [];
  if (got.line !== want.line) problems.push(`line "${got.line ?? 'missing'}" is not "${want.line}"`);
  if (got.link !== want.link) problems.push(`link "${got.link ?? 'missing'}" is not "${want.link}"`);
  if (!text.includes(`"${want.line}"`)) problems.push('the line is missing from the on-screen words');
  const rel = relative(root, path);
  if (problems.length) {
    failed += 1;
    console.log(`FAIL ${rel}: ${problems.join('; ')}`);
  } else {
    console.log(`PASS ${rel}: "${got.line}" ${got.link}`);
  }
}
console.log(failed ? `FAIL ${failed} of ${specs.length}` : `PASS ${specs.length} of ${specs.length} equal ${relative(root, sourcePath)}`);
process.exit(failed ? 1 : 0);
