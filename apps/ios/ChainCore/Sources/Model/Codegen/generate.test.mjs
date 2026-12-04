import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { CORE_SCHEMAS } from '@opensquadron/contracts';
import { loadCore } from '../../../../../../packages/contracts/codegen/schema.mjs';
import { generatedFiles, modelPath, repositoryRoot, staleFiles } from './generate.mjs';
import { swiftFiles, swiftString } from './swift.mjs';

const packageRoot = join(repositoryRoot, 'packages/contracts');
const graph = loadCore(packageRoot);
const coreSchema = JSON.parse(readFileSync(join(packageRoot, 'schema/core/core.schema.json'), 'utf8'));

test('shared schema graph covers every frozen core schema and fixture', () => {
  assert.deepEqual([...graph.definitions.keys()], Object.keys(CORE_SCHEMAS).sort());
  for (const f of graph.fixtures) {
    const value = JSON.parse(readFileSync(join(packageRoot, 'fixtures/core', f.file), 'utf8'));
    const schema = CORE_SCHEMAS[f.name];
    const parsed = f.many ? value.map((v) => schema.parse(v)) : schema.parse(value);
    assert.deepEqual(parsed, value, f.file);
  }
});

test('Swift generation is byte-stable and all committed outputs match manifest', () => {
  const first = generatedFiles();
  assert.deepEqual([...first], [...generatedFiles()]);
  assert.deepEqual(staleFiles(first), []);
  const manifest = JSON.parse(first.get(join(modelPath, 'Codegen/generated-manifest.json')));
  assert.equal(manifest.schemas, Object.keys(CORE_SCHEMAS).length);
  for (const [file, sha] of Object.entries(manifest.outputs)) {
    assert.equal(createHash('sha256').update(readFileSync(join(repositoryRoot, file))).digest('hex'), sha, file);
  }
  for (const [file, sha] of Object.entries(manifest.inputs)) {
    assert.equal(createHash('sha256').update(readFileSync(join(repositoryRoot, file))).digest('hex'), sha, file);
  }
});

test('check catches a missing output, changed bytes, and an obsolete generated file without writes', () => {
  const root = mkdtempSync(join(tmpdir(), 'opensquadron-ios-codegen-'));
  try {
    const files = generatedFiles();
    assert.equal(staleFiles(files, root).length, files.size);
    for (const [p, content] of files) {
      mkdirSync(dirname(join(root, p)), { recursive: true });
      writeFileSync(join(root, p), content);
    }
    assert.deepEqual(staleFiles(files, root), []);
    const changed = join(modelPath, 'GeneratedModels.swift');
    writeFileSync(join(root, changed), 'changed\r\n');
    assert.deepEqual(staleFiles(files, root), [changed]);
    assert.equal(readFileSync(join(root, changed), 'utf8'), 'changed\r\n');
    const manifestFile = join(root, modelPath, 'Codegen/generated-manifest.json');
    const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
    const obsolete = join(modelPath, 'Old.swift');
    manifest.outputs[obsolete] = 'old';
    writeFileSync(manifestFile, JSON.stringify(manifest));
    assert.ok(staleFiles(files, root).includes(obsolete));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Swift models cover every schema, wire discriminator, required-nullable rule, and keep money in strings', () => {
  const files = swiftFiles(graph, coreSchema);
  const models = files.get('GeneratedModels.swift');
  const schemaSwift = files.get('GeneratedCoreSchema.swift');
  const loaderSwift = files.get('CoreFixtureLoader.swift');
  const testSwift = files.get('Tests/GeneratedFixtureTests.swift');

  for (const name of ['Exact', 'U64', 'Address', 'Sig', 'AssetMint']) {
    assert.match(models, new RegExp(`public struct ${name}: RawRepresentable, Codable, Equatable, Hashable, Sendable, CustomStringConvertible`));
  }
  assert.doesNotMatch(models, /\b(?:Double|Float|NSNumber)\b/);
  assert.match(models, /public typealias UnixMs = Int64/);

  for (const [name, node] of graph.definitions) {
    assert.match(models, new RegExp(`public (?:struct|enum|typealias) ${name}\\b`), name);
    assert.ok(schemaSwift.includes(`case ${swiftString(name)}:`), `schema embedding missing ${name}`);
    if (node.kind !== 'union' || !node.variants.every((n) => n.kind === 'object')) continue;
    const wire = graph.schemas.get(name);
    for (const variant of wire.oneOf) {
      const discriminator = Object.values(variant.properties).find((p) => p.const || p.enum);
      for (const value of discriminator.enum ?? [discriminator.const]) {
        assert.ok(models.includes(`case ${swiftString(value)}:`), `${name}: ${value}`);
      }
    }
  }

  // Required nullable keeps explicit parameter without default and encodes explicit null.
  assert.match(models, /configAuthority: Address\?,/);
  assert.doesNotMatch(models, /configAuthority: Address\? = nil/);
  assert.match(models, /try container\.encodeNil\(forKey: \.configAuthority\)/);
  // Optional non-nullable defaults to nil and uses encodeIfPresent.
  assert.match(models, /executableAt: UnixMs\? = nil,/);
  assert.match(models, /try container\.encodeIfPresent\(self\.executableAt, forKey: \.executableAt\)/);
  // Every indexed core fixture is referenced in both loader and generated XCTest.
  for (const f of graph.fixtures) {
    assert.ok(loaderSwift.includes(swiftString(f.file)), `loader missing ${f.file}`);
    assert.ok(testSwift.includes(swiftString(f.file)), `test missing ${f.file}`);
  }
});

test('unsupported schemas fail Swift generation loudly', () => {
  assert.throws(() => swiftFiles({ definitions: new Map([['Unsupported', { kind: 'number' }]]), fixtures: [] }), /Unsupported Swift/);
  assert.throws(() => swiftFiles({ definitions: new Map([['Tuple', { kind: 'tuple', items: [{ kind: 'string' }, { kind: 'integer' }] }]]), fixtures: [] }), /Heterogeneous tuple/);
});

test('swiftString escapes control characters using Swift braced unicode escapes', () => {
  assert.equal(swiftString('a"b\\c\nd\u0008e\u000cf'), '"a\\"b\\\\c\\nd\\u{8}e\\u{C}f"');
  assert.equal(swiftString('^[0-9]+$'), '"^[0-9]+$"');
});
