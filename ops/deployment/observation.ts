import { execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { check, sha, type Transport } from "../uptime/http.ts";
import { privateDir } from "./artifacts.ts";

export const origins = { app: "https://app.invalid", api: "https://api.invalid" };

/** Only these two in-process labels resolve, and only to this run's private Unix sockets. */
export function localTransport(root: string): Transport {
  return async (url, init) => {
    const target = new URL(url);
    const direct = target.origin === origins.api;
    check((direct || target.origin === origins.app) && !target.username && !target.password && !target.search
      && !target.hash && init.method === "GET" && (!direct || target.pathname === "/v1/health"), "nonlocal-request");
    const socketPath = join(root, "sockets", direct ? "server.sock" : "web.sock");
    const signal = init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(4000)]) : AbortSignal.timeout(4000);
    return new Promise<Response>((resolve, reject) => {
      get({ socketPath, path: target.pathname, signal, agent: false }, response => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", chunk => {
          size += chunk.length;
          if (size > 32 * 1024 ** 2) response.destroy(new Error("size"));
          else chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          const headers = new Headers();
          for (let i = 0; i < response.rawHeaders.length; i += 2) {
            headers.append(response.rawHeaders[i]!, response.rawHeaders[i + 1]!);
          }
          resolve(new Response(Buffer.concat(chunks), { status: response.statusCode, headers }));
        });
      }).on("error", reject);
    });
  };
}

export async function servedFiles(transport: Transport, files: Map<string, string>) {
  for (const [name, digest] of files) {
    const reply = await transport(origins.app + (name === "index.html" ? "/" : "/" + name), { method: "GET" });
    check(reply.status === 200 && sha(new Uint8Array(await reply.arrayBuffer())) === digest, "served-digest");
  }
  return files.size;
}

const before = "rehearsal-before", during = "rehearsal-during";
export function database(root: string) {
  return join(root, "state", "opensquadron.sqlite");
}

// Use two harmless rate-limit records with distinct counts. A stale backup substituted for the live file loses the second.
export function state(file: string, count: 1 | 2, insert = false) {
  const info = lstatSync(file);
  check(info.isFile() && (info.mode & 0o777) === 0o600 && info.nlink === 1, "database-mode");
  const db = new DatabaseSync(file, { readOnly: !insert });
  try {
    db.exec("PRAGMA busy_timeout=3000; PRAGMA trusted_schema=OFF;");
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    check(version === 1 && db.prepare("PRAGMA integrity_check").get()?.integrity_check === "ok", "database-integrity");
    if (insert) {
      db.prepare("INSERT INTO rate_limits(key,count,expires_at) VALUES (?,?,?)")
        .run(count === 1 ? before : during, count, Date.now() + 3_600_000);
    }
    const rows = db.prepare("SELECT key,count FROM rate_limits WHERE key IN (?,?) ORDER BY count").all(before, during);
    check(rows.length === count && rows[0]?.key === before && rows[0]?.count === 1
      && (count === 1 || (rows[1]?.key === during && rows[1]?.count === 2)), "lost-record");
    return { schema: version, count, inode: info.ino };
  } finally { db.close(); }
}

export function saveAndRestore(root: string) {
  const keys = privateDir(join(root, "keys"));
  const key = join(keys, "local.key"), cert = join(keys, "local.crt");
  const archive = join(privateDir(join(root, "encrypted")), "local.cms");
  const scratch = privateDir(join(root, "restore"));
  const options = { timeout: 30_000, stdio: "pipe", encoding: "utf8",
    env: { PATH: "/usr/bin:/bin", HOME: root } } as const;
  execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:3072", "-days", "1", "-noenc",
    "-subj", "/CN=isolated-rehearsal", "-keyout", key, "-out", cert], options);
  const recipientSha256 = sha(new X509Certificate(readFileSync(cert)).raw);
  const common = ["--archive", archive, "--recipient", cert, "--recipient-sha256", recipientSha256];
  function snapshot(args: string[]) {
    return JSON.parse(execFileSync("/usr/bin/python3", [join(import.meta.dirname, "../backups/snapshot.py"),
      ...args, ...common], options));
  }
  const backup = snapshot(["backup", "--database", database(root), "--scratch", scratch]);
  const into = join(scratch, "previous");
  const verified = snapshot(["restore", "--into", into, "--key", key, "--archive-sha256", backup.archiveSha256,
    "--database-sha256", backup.databaseSha256]);
  const restored = state(join(into, "opensquadron.sqlite"), 1);
  check(restored.inode !== lstatSync(database(root)).ino, "overwrite");
  return { backup, verified, recipientSha256 };
}
