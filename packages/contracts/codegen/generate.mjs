import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCore } from './schema.mjs';
import { kotlinFiles } from './kotlin.mjs';

export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const modelPath = 'apps/android/chaincore/model';
const hash = (content) => createHash('sha256').update(content).digest('hex');

export function generatedFiles(root = repositoryRoot) {
  const packageRoot = join(root, 'packages/contracts');
  const graph = loadCore(packageRoot);
  const files = new Map([...kotlinFiles(graph)].map(([path, content]) => [join(modelPath, path), content]));
  // Runtime validation reads the exact committed schema, including nullable/optional distinctions.
  files.set(join(modelPath, 'src/main/resources/opensquadron/chaincore/model/core.schema.json'),
    readFileSync(join(packageRoot, 'schema/core/core.schema.json'), 'utf8'));
  const inputs = ['fixtures/core/index.json', ...[...graph.schemas.keys()].map((n) => `schema/core/${n}.json`),
    'schema/core/core.schema.json'].sort();
  const manifest = {
    generator: 'packages/contracts/codegen/generate.mjs',
    schemas: graph.definitions.size,
    inputs: Object.fromEntries([...inputs, 'codegen/generate.mjs', 'codegen/schema.mjs', 'codegen/kotlin.mjs']
      .sort().map((p) => [`packages/contracts/${p}`, hash(readFileSync(join(packageRoot, p)))])),
    outputs: Object.fromEntries([...files].map(([p, c]) => [p, hash(c)])),
  };
  files.set(join(modelPath, 'generated-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return files;
}

/** Checks only declared outputs and prior generated outputs; handwritten sources are never removed. */
export function staleFiles(files, root = repositoryRoot) {
  const stale = [...files].filter(([p, content]) => !existsSync(join(root, p)) ||
    !readFileSync(join(root, p)).equals(Buffer.from(content))).map(([p]) => p);
  const previous = join(root, modelPath, 'generated-manifest.json');
  if (existsSync(previous)) {
    for (const p of Object.keys(JSON.parse(readFileSync(previous, 'utf8')).outputs)) {
      if (!files.has(p)) stale.push(p);
    }
  }
  return stale.sort();
}

export function main(argv) {
  if (argv.some((a) => a !== '--check') || argv.length > 1) throw new Error('Usage: node codegen/generate.mjs [--check]');
  const files = generatedFiles();
  const stale = staleFiles(files);
  if (argv.includes('--check')) {
    for (const p of stale) process.stderr.write(`stale: ${p}\n`);
    process.stdout.write(`generated=${files.size} stale=${stale.length}\n`);
    return stale.length ? 1 : 0;
  }
  const obsolete = stale.filter((p) => !files.has(p));
  if (obsolete.length) throw new Error(`Remove obsolete generated outputs explicitly: ${obsolete.join(', ')}`);
  for (const [p, content] of files) {
    const path = join(repositoryRoot, p);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  process.stdout.write(`generated=${files.size} updated=${stale.length}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) { process.stderr.write(`${error.message}\n`); process.exitCode = 1; }
}
