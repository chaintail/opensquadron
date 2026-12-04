import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sha256 } from './files.mjs';

export async function runCommand(root, logDirectory, name, command, args) {
  await mkdir(logDirectory, { recursive: true });
  const log = join(logDirectory, `${name}.log`);
  const output = createWriteStream(log);
  const start = performance.now();
  const child = spawn(command, args, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(output, { end: false });
  child.stderr.pipe(output, { end: false });
  const result = await new Promise(resolve => {
    let error;
    child.on('error', cause => { error = cause.message; output.write(`${error}\n`); });
    child.on('close', (code, signal) => resolve({ code, signal, ...(error ? { error } : {}) }));
  });
  await new Promise(resolve => output.end(resolve));
  return { name, command: [command, ...args], status: result.code === 0 ? 'PASS' : 'FAIL', ...result,
    durationMs: Math.round(performance.now() - start), log, sha256: sha256(await readFile(log)) };
}

export async function guardCommands(root) {
  let entries;
  try { entries = await readdir(join(root, 'scripts/guards'), { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return entries.filter(entry => entry.isFile() && /^(?:check-[\w-]+|text-gate|secret-scan)(?:\.(?:mjs|js|ts|sh))?$/.test(entry.name))
    .sort((a, b) => a.name.localeCompare(b.name)).map(entry => {
      const path = join('scripts/guards', entry.name);
      return { name: entry.name, command: /\.(?:mjs|js|ts)$/.test(entry.name) ? process.execPath : /\.sh$/.test(entry.name) ? 'bash' : join(root, path),
        args: [...(/\.(?:mjs|js|ts|sh)$/.test(entry.name) ? [path] : []),
          ...(entry.name.replace(/\.(?:mjs|js|ts|sh)$/, '') === 'check-ownership' ? ['--whole-tree'] : [])] };
    });
}

export async function saveReceipt(path, receipt) {
  await mkdir(dirname(path), { recursive: true });
  const bytes = `${JSON.stringify(receipt, null, 2)}\n`;
  await writeFile(path, bytes);
  const hash = sha256(bytes);
  if (sha256(await readFile(path)) !== hash) throw new Error('receipt hash mismatch');
  return hash;
}
