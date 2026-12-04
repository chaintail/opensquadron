import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { CORE_SCHEMAS } from '@opensquadron/contracts';
import { generatedFiles, modelPath, repositoryRoot, staleFiles } from './generate.mjs';
import { kotlinFiles } from './kotlin.mjs';
import { loadCore } from './schema.mjs';

const packageRoot = join(repositoryRoot, 'packages/contracts');
const graph = loadCore(packageRoot);

test('every frozen core schema and fixture has a resolved language-neutral definition', () => {
  assert.deepEqual([...graph.definitions.keys()], Object.keys(CORE_SCHEMAS).sort());
  for (const f of graph.fixtures) {
    const value = JSON.parse(readFileSync(join(packageRoot, 'fixtures/core', f.file), 'utf8'));
    const schema = CORE_SCHEMAS[f.name];
    const parsed = f.many ? value.map((v) => schema.parse(v)) : schema.parse(value);
    assert.deepEqual(parsed, value, f.file);
  }
});

test('generation is byte-stable and all committed outputs match', () => {
  const a = generatedFiles();
  assert.deepEqual([...a], [...generatedFiles()]);
  assert.deepEqual(staleFiles(a), []);
  const manifest = JSON.parse(a.get(join(modelPath, 'generated-manifest.json')));
  assert.equal(manifest.schemas, Object.keys(CORE_SCHEMAS).length);
  for (const [file, sha] of Object.entries(manifest.outputs)) {
    assert.equal(createHash('sha256').update(readFileSync(join(repositoryRoot, file))).digest('hex'), sha, file);
  }
  for (const [file, sha] of Object.entries(manifest.inputs)) {
    assert.equal(createHash('sha256').update(readFileSync(join(repositoryRoot, file))).digest('hex'), sha, file);
  }
});

test('check catches a missing output, changed bytes, and an obsolete generated file without writes', () => {
  const root = mkdtempSync(join(tmpdir(), 'opensquadron-codegen-'));
  try {
    const files = generatedFiles();
    assert.equal(staleFiles(files, root).length, files.size);
    for (const [p, content] of files) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), content);
    }
    assert.deepEqual(staleFiles(files, root), []);
    const changed = join(modelPath, 'src/main/kotlin/opensquadron/chaincore/model/GeneratedModels.kt');
    writeFileSync(join(root, changed), 'changed\r\n');
    assert.deepEqual(staleFiles(files, root), [changed]);
    assert.equal(readFileSync(join(root, changed), 'utf8'), 'changed\r\n');
    const manifestFile = join(root, modelPath, 'generated-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    const obsolete = join(modelPath, 'Old.kt');
    manifest.outputs[obsolete] = 'old';
    writeFileSync(manifestFile, JSON.stringify(manifest));
    assert.ok(staleFiles(files, root).includes(obsolete));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Kotlin representation covers every wire discriminator and keeps money in strings', () => {
  const files = kotlinFiles(graph);
  const source = files.get('src/main/kotlin/opensquadron/chaincore/model/GeneratedModels.kt');
  for (const name of ['Exact', 'U64', 'Address', 'Sig', 'AssetMint']) {
    assert.match(source, new RegExp(`value class ${name}\\(val value: String\\)`));
  }
  assert.doesNotMatch(source, /\b(?:Double|Float|Number)\b/);
  assert.match(source, /typealias UnixMs = Long/);
  for (const [name, node] of graph.definitions) {
    assert.match(source, new RegExp(`(?:class|interface|typealias) ${name}\\b`), name);
    if (node.kind !== 'union' || !node.variants.every((n) => n.kind === 'object')) continue;
    const wire = graph.schemas.get(name);
    for (const variant of wire.oneOf) {
      const discriminator = Object.values(variant.properties).find((p) => p.const || p.enum);
      for (const value of discriminator.enum ?? [discriminator.const]) {
        assert.ok(source.includes(`${JSON.stringify(value)} -> ${name}`), `${name}: ${value}`);
      }
    }
  }
  assert.match(source, /val `configAuthority`: Address\?/);
  assert.doesNotMatch(source, /val `configAuthority`: Address\? = null/);
  assert.match(source, /val `executableAt`: UnixMs\? = null/);
  const testSource = files.get('src/test/kotlin/opensquadron/chaincore/model/GeneratedFixtureTest.kt');
  for (const f of graph.fixtures) assert.ok(testSource.includes(JSON.stringify(f.file)));
});

test('new unsupported schemas fail generation instead of silently losing type information', () => {
  assert.throws(() => kotlinFiles({ definitions: new Map([['Unsupported', { kind: 'number' }]]), fixtures: [] }), /Unsupported Kotlin/);
  assert.throws(() => kotlinFiles({ definitions: new Map([['Tuple', { kind: 'tuple', items: [{ kind: 'string' }, { kind: 'integer' }] }]]), fixtures: [] }), /Heterogeneous tuple/);
});

test('schema IR rejects unknown keywords and unresolved references', () => {
  const root = mkdtempSync(join(tmpdir(), 'opensquadron-schema-'));
  try {
    mkdirSync(join(root, 'schema/core'), { recursive: true });
    mkdirSync(join(root, 'fixtures/core'), { recursive: true });
    writeFileSync(join(root, 'fixtures/core/index.json'), '{}');
    const file = join(root, 'schema/core/Changed.json');
    writeFileSync(file, JSON.stringify({ type: 'string', maxLength: 10 }));
    assert.throws(() => loadCore(root), /unsupported keyword maxLength/);
    writeFileSync(file, JSON.stringify({ $ref: 'Missing.json' }));
    assert.throws(() => loadCore(root), /unresolved reference/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
