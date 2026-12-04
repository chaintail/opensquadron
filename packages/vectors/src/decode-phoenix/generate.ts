import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { buildCorpus } from './corpus.ts';
import { sha256 } from './oracle.ts';

export const outputDirectory = new URL('../../out/decode-phoenix/', import.meta.url);

export async function generate(check = false): Promise<{ files: number; cases: number; sha: string }> {
  const corpus = buildCorpus();
  if (!check) await mkdir(outputDirectory, { recursive: true });
  for (const [name, contents] of Object.entries(corpus)) {
    const path = new URL(name, outputDirectory);
    if (!check) await writeFile(path, contents);
    if (sha256(await readFile(path)) !== sha256(contents)) {
      throw new Error(`Golden vector hash mismatch: ${name}`);
    }
  }
  const manifest = JSON.parse(corpus['manifest.json']!) as { files: Record<string, { cases: number }> };
  const cases = Object.values(manifest.files).reduce((sum, entry) => sum + entry.cases, 0);
  return { files: Object.keys(corpus).length, cases, sha: sha256(corpus['manifest.json']!) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const start = performance.now();
  try {
    const result = await generate(process.argv.includes('--check'));
    console.log(
      `PASS decode-phoenix files=${result.files} cases=${result.cases} sha=${result.sha} duration=${((performance.now() - start) / 1000).toFixed(2)}s receipt=${new URL('manifest.json', outputDirectory).pathname}`,
    );
  } catch (error) {
    console.error(
      `FAIL decode-phoenix count=1 sha=unavailable duration=${((performance.now() - start) / 1000).toFixed(2)}s receipt=unavailable reason=${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
