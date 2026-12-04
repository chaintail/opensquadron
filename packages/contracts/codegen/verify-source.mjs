/** Offline layout check only. This script never invokes a JVM compiler or Gradle. */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { generatedFiles, modelPath, repositoryRoot, staleFiles } from './generate.mjs';

const read = (path) => readFileSync(join(repositoryRoot, path), 'utf8');
const walk = (path) => readdirSync(path, { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(join(path, e.name)) : [join(path, e.name)]);
let checks = 0;
assert.deepEqual(staleFiles(generatedFiles()), []); checks++;
for (const area of ['main', 'test']) {
  const root = join(repositoryRoot, modelPath, `src/${area}/kotlin`);
  for (const file of walk(root).filter((p) => p.endsWith('.kt'))) {
    const source = readFileSync(file, 'utf8');
    const expected = relative(root, file).split(sep).slice(0, -1).join('.');
    assert.equal(/^package (.+)$/m.exec(source)?.[1], expected, file); checks++;
    assert.doesNotMatch(source, /^import (?:android|androidx)\./m, file); checks++;
    assert.doesNotMatch(source, /\b(?:Float|Double)\b/, file); checks++;
  }
}
const build = read('apps/android/chaincore/build.gradle.kts');
assert.match(build, /"model"/); checks++;
assert.match(build, /resources\.setSrcDirs\(areas\.map \{ "\$it\/src\/main\/resources" \}\)/); checks++;
assert.match(build, /kotlin\("plugin.serialization"\)/); checks++;
assert.match(build, /kotlinx-serialization-json:1\.8\.1/); checks++;
const workflow = read('.github/workflows/chaincore.yml');
assert.match(workflow, /--project-dir apps\/android\/chaincore check/); checks++;
assert.match(workflow, /"apps\/android\/chaincore\/\*\*"/); checks++;
assert.match(workflow, /runs-on: \[self-hosted, linux, x64, opensquadron-ci\]/); checks++;
const resource = JSON.parse(read(`${modelPath}/src/main/resources/opensquadron/chaincore/model/core.schema.json`));
assert.equal(Object.keys(resource.$defs).length, JSON.parse(read(`${modelPath}/generated-manifest.json`)).schemas); checks++;
console.log(`# tests ${checks}\n# pass ${checks}\n# fail 0`);
console.log('instrument=source-layout-and-schema-resources compilation=not-run');
