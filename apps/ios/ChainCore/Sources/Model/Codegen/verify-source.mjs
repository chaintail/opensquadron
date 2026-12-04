/** Offline Swift source layout, escaping, delimiter and schema check. Never invokes Swift. */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { generatedFiles, modelPath, repositoryRoot, staleFiles } from './generate.mjs';

const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((entry) => (
  entry.isDirectory() ? walk(join(dir, entry.name)) : [join(dir, entry.name)]
));

/** Checks balanced (), [], {} and valid Swift escape sequences outside strings/comments. */
function checkSwiftLexicalIntegrity(source, label) {
  const stack = [];
  const pairs = { '(': ')', '[': ']', '{': '}' };
  const closers = new Set([')', ']', '}']);
  let i = 0;
  let line = 1;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < source.length && depth > 0) {
        if (source[i] === '\n') line += 1;
        if (source[i] === '/' && source[i + 1] === '*') { depth += 1; i += 2; }
        else if (source[i] === '*' && source[i + 1] === '/') { depth -= 1; i += 2; }
        else i += 1;
      }
      assert.equal(depth, 0, `${label}: unterminated block comment`);
      continue;
    }
    if (ch === '#' && next === '"') {
      // Raw single-line string #"..."#
      let hashes = 0;
      while (source[i] === '#') { hashes += 1; i += 1; }
      assert.equal(source[i], '"', `${label}:${line}: expected quote`);
      i += 1;
      const endToken = '"' + '#'.repeat(hashes);
      const end = source.indexOf(endToken, i);
      assert.ok(end >= 0, `${label}:${line}: unterminated raw string`);
      i = end + endToken.length;
      continue;
    }
    if (ch === '"' && source.slice(i, i + 3) === '"""') {
      i += 3;
      const end = source.indexOf('"""', i);
      assert.ok(end >= 0, `${label}:${line}: unterminated multiline string`);
      line += source.slice(i, end).split('\n').length - 1;
      i = end + 3;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < source.length && source[i] !== '"') {
        assert.notEqual(source[i], '\n', `${label}:${line}: unescaped newline in string`);
        if (source[i] === '\\') {
          const esc = source[i + 1];
          assert.ok(['0', '\\', 't', 'n', 'r', '"', "'", 'u', '('].includes(esc),
            `${label}:${line}: invalid Swift escape \\${esc}`);
          if (esc === '(') {
            // Skip interpolated expression conservatively
            i += 2;
            let depth = 1;
            while (i < source.length && depth > 0) {
              if (source[i] === '(') depth += 1;
              else if (source[i] === ')') depth -= 1;
              i += 1;
            }
            continue;
          }
          if (esc === 'u') {
            assert.equal(source[i + 2], '{', `${label}:${line}: Swift unicode escape must use \\u{...}`);
          }
          i += 2;
          continue;
        }
        i += 1;
      }
      assert.equal(source[i], '"', `${label}:${line}: unterminated string`);
      i += 1;
      continue;
    }
    if (ch in pairs) {
      stack.push({ expected: pairs[ch], line });
    } else if (closers.has(ch)) {
      const top = stack.pop();
      assert.ok(top && top.expected === ch, `${label}:${line}: mismatched '${ch}'`);
    }
    i += 1;
  }
  assert.equal(stack.length, 0, `${label}: unclosed delimiter from line ${stack[0]?.line}`);
}

let checks = 0;
assert.deepEqual(staleFiles(generatedFiles()), []); checks += 1;

const modelDir = join(repositoryRoot, modelPath);
const swiftPaths = walk(modelDir).filter((p) => p.endsWith('.swift')).sort();
assert.ok(swiftPaths.length >= 6, 'Expected generated and runtime Swift files'); checks += 1;

// Package.swift creates ChainCoreModelTests directly from Sources/Model/Tests without sources:,
// so Sources/Model/Tests must contain Swift files only to prevent unhandled-file warnings.
const testDirEntries = walk(join(modelDir, 'Tests'));
assert.ok(testDirEntries.length > 0 && testDirEntries.every((p) => p.endsWith('.swift')),
  'Sources/Model/Tests must contain .swift files only'); checks += 1;

for (const file of swiftPaths) {
  const rel = relative(repositoryRoot, file);
  const source = readFileSync(file, 'utf8');
  checkSwiftLexicalIntegrity(source, rel); checks += 1;
  assert.doesNotMatch(source, /\b(?:Float|Double|NSNumber)\b/, `${rel} must not use binary floats`); checks += 1;
  assert.doesNotMatch(source, /\bBundle\.module\b/, `${rel} must not depend on Bundle.module`); checks += 1;
  assert.doesNotMatch(source, /\bnonisolated\(unsafe\)\b/, `${rel} must stay Swift 5.9 compatible`); checks += 1;
  if (!rel.includes('/Tests/')) {
    assert.doesNotMatch(source, /\bXCTest\b/, `${rel} must not import XCTest in library target`); checks += 1;
    assert.doesNotMatch(source, /\bOPENSQUADRON_REPO_ROOT\b/, `${rel} must not read repo env var in library target`); checks += 1;
  }
}

// Verify every embedded schema JSON string inside GeneratedCoreSchema.swift parses cleanly and matches core.schema.json.
const coreSchema = JSON.parse(readFileSync(join(repositoryRoot, 'packages/contracts/schema/core/core.schema.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(join(modelDir, 'Codegen/generated-manifest.json'), 'utf8'));
assert.equal(Object.keys(coreSchema.$defs).length, manifest.schemas); checks += 1;

const schemaSwift = readFileSync(join(modelDir, 'GeneratedCoreSchema.swift'), 'utf8');
const cases = [...schemaSwift.matchAll(/case "([^"]+)":\n\s+return ("(?:\\.|[^"\\])*")/g)];
assert.equal(cases.length, Object.keys(coreSchema.$defs).length); checks += 1;
for (const [, name, swiftLiteral] of cases) {
  const decodedSwiftString = JSON.parse(swiftLiteral);
  assert.deepEqual(JSON.parse(decodedSwiftString), coreSchema.$defs[name], name);
  checks += 1;
}

console.log(`# tests ${checks}\n# pass ${checks}\n# fail 0`);
console.log('instrument=swift-source-layout-and-embedded-schemas compilation=not-run');
