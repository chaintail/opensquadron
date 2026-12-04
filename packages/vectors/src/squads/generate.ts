import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { buildCorpus, sha256 } from './corpus.ts';

export const outputDirectory = new URL('../../out/squads/', import.meta.url);

export async function generate(check = false): Promise<{ files: number; cases: number; sha: string }> {
  const corpus = await buildCorpus();
  if (!check) await mkdir(outputDirectory, { recursive: true });
  for (const [name, contents] of Object.entries(corpus)) {
    const path = new URL(name, outputDirectory);
    if (check) {
      if (await readFile(path, 'utf8') !== contents) throw new Error(`Golden vector mismatch: ${name}`);
    } else {
      await writeFile(path, contents);
      if (sha256(await readFile(path)) !== sha256(contents)) throw new Error(`Write hash mismatch: ${name}`);
    }
  }
  const manifest = JSON.parse(corpus['manifest.json']!) as { files: Record<string, { cases: number }> };
  return { files: Object.keys(corpus).length, cases: Object.values(manifest.files).reduce((n, entry) => n + entry.cases, 0), sha: sha256(corpus['manifest.json']!) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const start = performance.now();
  try {
    const result = await generate(process.argv.includes('--check'));
    console.log(`PASS squads files=${result.files} cases=${result.cases} sha=${result.sha} duration=${((performance.now() - start) / 1000).toFixed(2)}s receipt=${new URL('manifest.json', outputDirectory).pathname}`);
  } catch (error) {
    console.error(`FAIL squads count=1 duration=${((performance.now() - start) / 1000).toFixed(2)}s reason=${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
