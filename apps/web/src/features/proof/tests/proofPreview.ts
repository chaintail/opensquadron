import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { FullConfig } from "@playwright/test";

const root = fileURLToPath(new URL("../../../../", import.meta.url));

interface Runtime {
  build(outDir: string): Promise<void>;
  listen(outDir: string, port: number): Promise<{ close(): Promise<void> }>;
}

const vite: Runtime = {
  async build(outDir) {
    const { build } = await import("vite");
    await build({
      root, mode: "production", logLevel: "error",
      build: { outDir, emptyOutDir: false },
    });
  },
  async listen(outDir, port) {
    const { preview } = await import("vite");
    return preview({
      root, configFile: false, envFile: false, logLevel: "error",
      build: { outDir }, preview: { host: "127.0.0.1", port, strictPort: true, open: false },
    });
  },
};

function verifyEntry(directory: string) {
  const index = join(directory, "index.html");
  if (!statSync(index, { throwIfNoEntry: false })?.isFile()) throw new Error("Proof preview requires a production index.html");
  const html = readFileSync(index, "utf8");
  const entry = html.match(/<script\b[^>]*\bsrc=["']\/(assets\/[\w.-]+\.js)["']/i)?.[1];
  if (!entry || !statSync(join(directory, entry), { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Missing compiled proof preview entry");
  }
}

/** A supplied directory is always read-only. Only a fresh directory created by
 * this invocation can be removed, including when the build or server fails. */
export async function startProofPreview(port: number, dist: string | undefined, runtime: Runtime = vite) {
  if (dist !== undefined && !dist.trim()) throw new Error("PROOF_DIST cannot be empty");
  const scratch = dist === undefined ? mkdtempSync(join(tmpdir(), "opensquadron-proof-")) : undefined;
  const outDir = scratch ?? resolve(root, dist!);
  let closed = false;
  const clean = () => {
    if (!scratch) return;
    process.off("exit", clean);
    process.off("SIGTERM", stop);
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  };
  function stop() {
    clean();
    if (!process.listenerCount("SIGTERM")) process.kill(process.pid, "SIGTERM");
  }
  if (scratch) {
    process.once("exit", clean);
    process.once("SIGTERM", stop);
  }
  try {
    if (scratch) await runtime.build(outDir);
    verifyEntry(outDir);
    const server = await runtime.listen(outDir, port);
    return async () => {
      if (closed) return;
      closed = true;
      try { await server.close(); } finally { clean(); }
    };
  } catch (error) {
    clean();
    throw error;
  }
}

export default async function setup(config: FullConfig) {
  const origin = new URL(config.projects[0]!.use.baseURL!);
  return startProofPreview(Number(origin.port || 80), process.env.PROOF_DIST);
}
