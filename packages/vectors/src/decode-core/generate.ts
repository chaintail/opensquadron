import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DecodedActionSchema, IxSchema } from '@opensquadron/contracts';
import { definitions } from './cases.ts';
import { buildInstruction, serializeInstruction } from './builders.ts';
import type { Vector } from './builders.ts';

export const outputDirectory = new URL('../../out/decode-core/', import.meta.url);
export const encode = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;
export const sha256 = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');

async function packageVersion(name: string): Promise<string> {
  let directory = dirname(fileURLToPath(import.meta.resolve(name)));
  for (;;) {
    try {
      const pkg = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8')) as { name?: string; version?: string };
      if (pkg.name === name && pkg.version) return pkg.version;
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
    }
    const parent = dirname(directory);
    if (parent === directory) throw new Error(`Could not identify oracle ${name}`);
    directory = parent;
  }
}

export async function buildCorpus(): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  const receipts: Record<string, { sha256: string; cases: number }> = {};
  for (const [family, cases] of Object.entries(await definitions())) {
    const vectors: Vector[] = cases.map(c => {
      const instruction = serializeInstruction(buildInstruction(c.builder, c.params));
      IxSchema.parse(instruction);
      for (const action of c.expected) DecodedActionSchema.parse(action);
      return { name: c.name, input: { builder: c.builder, params: c.params, context: c.context, instruction }, expected: c.expected };
    });
    const name = `${family}.json`;
    files[name] = encode({ format: 'vectors-decode-v1', family, cases: vectors });
    receipts[name] = { sha256: sha256(files[name]), cases: vectors.length };
  }
  const oracles = Object.fromEntries(await Promise.all(['@solana/web3.js', '@solana/spl-token', '@solana/spl-memo'].map(async name => [name, await packageVersion(name)])));
  const sources = Object.fromEntries(await Promise.all(['builders.ts', 'cases.ts', 'generate.ts'].map(async name => [name, sha256(await readFile(new URL(name, import.meta.url)))])));
  files['manifest.json'] = encode({
    format: 'vectors-decode-v1', network: 'offline',
    expectedFrom: 'Stated builder parameters; no OpenSquadron decoder imports or calls',
    oracles, sources, files: receipts,
    cases: Object.values(receipts).reduce((sum, file) => sum + file.cases, 0),
  });
  return files;
}

export async function generate(check = false): Promise<{ files: number; cases: number; sha: string }> {
  const corpus = await buildCorpus();
  if (!check) await mkdir(outputDirectory, { recursive: true });
  for (const [name, contents] of Object.entries(corpus)) {
    const path = new URL(name, outputDirectory);
    if (check) {
      if (sha256(await readFile(path)) !== sha256(contents)) throw new Error(`Golden vector mismatch: ${name}`);
    } else {
      await writeFile(path, contents);
      if (sha256(await readFile(path)) !== sha256(contents)) throw new Error(`Write hash mismatch: ${name}`);
    }
  }
  const manifest = JSON.parse(corpus['manifest.json']!) as { cases: number };
  return { files: Object.keys(corpus).length, cases: manifest.cases, sha: sha256(corpus['manifest.json']!) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const start = performance.now();
  try {
    const result = await generate(process.argv.includes('--check'));
    console.log(`PASS decode-core files=${result.files} cases=${result.cases} sha=${result.sha} duration=${((performance.now() - start) / 1000).toFixed(2)}s receipt=${new URL('manifest.json', outputDirectory).pathname}`);
  } catch (error) {
    console.error(`FAIL decode-core count=1 duration=${((performance.now() - start) / 1000).toFixed(2)}s reason=${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
