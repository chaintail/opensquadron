import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadCore } from '../../../../../../packages/contracts/codegen/schema.mjs';
import { swiftFiles } from './swift.mjs';

export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../../..');
export const modelPath = 'apps/ios/ChainCore/Sources/Model';
const hash = (content) => createHash('sha256').update(content).digest('hex');

export function generatedFiles(root = repositoryRoot) {
  const packageRoot = join(root, 'packages/contracts');
  const graph = loadCore(packageRoot);
  const coreSchema = JSON.parse(readFileSync(join(packageRoot, 'schema/core/core.schema.json'), 'utf8'));
  const files = new Map([...swiftFiles(graph, coreSchema)].map(([path, content]) => [join(modelPath, path), content]));
  const schemaInputs = [
    'packages/contracts/fixtures/core/index.json',
    ...[...graph.schemas.keys()].map((n) => `packages/contracts/schema/core/${n}.json`),
    'packages/contracts/schema/core/core.schema.json',
    'packages/contracts/codegen/schema.mjs',
    `${modelPath}/Codegen/generate.mjs`,
    `${modelPath}/Codegen/swift.mjs`,
  ].sort();
  const manifest = {
    generator: `${modelPath}/Codegen/generate.mjs`,
    sharedSchemaIr: 'packages/contracts/codegen/schema.mjs',
    schemas: graph.definitions.size,
    inputs: Object.fromEntries(schemaInputs.map((p) => [p, hash(readFileSync(join(root, p)))])),
    outputs: Object.fromEntries([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([p, c]) => [p, hash(c)])),
  };
  files.set(join(modelPath, 'Codegen/generated-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  return files;
}

/** Checks only declared outputs and prior generated outputs; handwritten sources are never removed. */
export function staleFiles(files, root = repositoryRoot) {
  const stale = [...files].filter(([p, content]) => !existsSync(join(root, p))
    || !readFileSync(join(root, p)).equals(Buffer.from(content))).map(([p]) => p);
  const previous = join(root, modelPath, 'Codegen/generated-manifest.json');
  if (existsSync(previous)) {
    for (const p of Object.keys(JSON.parse(readFileSync(previous, 'utf8')).outputs)) {
      if (!files.has(p)) stale.push(p);
    }
  }
  return stale.sort();
}

export function main(argv) {
  if (argv.some((a) => a !== '--check') || argv.length > 1) {
    throw new Error('Usage: node apps/ios/ChainCore/Sources/Model/Codegen/generate.mjs [--check]');
  }
  const files = generatedFiles();
  const stale = staleFiles(files);
  if (argv.includes('--check')) {
    for (const p of stale) process.stderr.write(`stale: ${p}\n`);
    process.stdout.write(`generated=${files.size} stale=${stale.length}\n`);
    return stale.length ? 1 : 0;
  }
  const obsolete = stale.filter((p) => !files.has(p));
  if (obsolete.length) {
    throw new Error(`Remove obsolete generated outputs explicitly: ${obsolete.join(', ')}`);
  }
  for (const [p, content] of files) {
    const path = join(repositoryRoot, p);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  process.stdout.write(`generated=${files.size} updated=${stale.length}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
