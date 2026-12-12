import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, X509Certificate } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test, type TestContext } from "node:test";
import type { DatabaseSync } from "node:sqlite";

// Load the actual server schema under native Node. Its only workspace import is erased at runtime.
const { Store } = await import(new URL("../../apps/server/src/core/store.ts", import.meta.url).href) as {
  Store: new (path: string) => { db: DatabaseSync; close(): void };
};
const root = mkdtempSync(join(tmpdir(), "osq-scratch-"));
const cert = join(root, "recipient.crt"), key = join(root, "restore.pem");
const sha = (data: Uint8Array) => createHash("sha256").update(data).digest("hex");
const mode = (path: string) => statSync(path).mode & 0o777;
let fingerprint: string;
const privateDir = (base: string, name: string) => {
  const path = join(base, name);
  mkdirSync(path, { mode: 0o700 });
  return path;
};
function generate(certFile: string, keyFile: string, bits: number) {
  const run = spawnSync("openssl", ["req", "-x509", "-newkey", `rsa:${bits}`, "-days", "1", "-noenc",
    "-subj", "/CN=temporary-offline-fixture", "-keyout", keyFile, "-out", certFile], { timeout: 20_000 });
  assert.equal(run.status, 0);
  chmodSync(certFile, 0o644);
  chmodSync(keyFile, 0o600);
  return sha(new X509Certificate(readFileSync(certFile)).raw);
}
before(() => { fingerprint = generate(cert, key, 3072); });
after(() => rmSync(root, { recursive: true, force: true }));

type Result = { schema: string; action: string; ok: boolean; archiveSha256: string; databaseSha256: string;
  archiveBytes: number; databaseBytes: number; sqliteSchema: number; recipientSha256: string; error?: string };
function invoke(args: string[], failure = "", stdin?: string) {
  const run = spawnSync("python3", ["ops/backups/snapshot.py", ...args],
    { encoding: "utf8", input: stdin, timeout: 15_000 });
  assert.equal(run.stderr, "");
  assert.equal(run.stdout.trim().split(/\r?\n/).length, 1);
  assert.ok(!run.stdout.includes(root) && !run.stdout.includes("fixture-row"));
  const report = JSON.parse(run.stdout) as Result;
  assert.equal(run.status, failure ? 1 : 0, report.error);
  assert.equal(report.ok, !failure);
  if (failure) assert.equal(report.error, failure);
  return report;
}
function setup(t: TestContext) {
  const dir = mkdtempSync(join(root, "run-"));
  const source = privateDir(dir, "source");
  const scratch = privateDir(dir, "plain");
  const encrypted = privateDir(dir, "encrypted");
  const database = join(source, "opensquadron.sqlite");
  const archive = join(encrypted, "db.cms");
  const into = join(scratch, "restored");
  const restored = join(into, "opensquadron.sqlite");
  const store = new Store(database);
  t.after(() => store.close());
  const db = store.db;
  db.exec(`PRAGMA wal_autocheckpoint=0;
    CREATE TABLE audit_notes(id TEXT PRIMARY KEY, payload TEXT NOT NULL) STRICT;
    PRAGMA wal_checkpoint(TRUNCATE);
    INSERT INTO audit_notes VALUES ('committed','fixture-row');
    INSERT INTO rate_limits VALUES ('rate', 4, 1000);`);
  const common = ["--archive", archive, "--recipient", cert, "--recipient-sha256", fingerprint];
  const backup = ["backup", "--database", database, "--scratch", scratch, ...common];
  function recovery(report: Result, action = "restore") {
    return [action, ...common, "--archive-sha256", report.archiveSha256,
      "--database-sha256", report.databaseSha256, "--key", key,
      ...(action === "restore" ? ["--into", into] : ["--scratch", scratch])];
  }
  return { db, dir, scratch, database, archive, encrypted, into, restored, backup, recovery };
}

test("online WAL snapshot includes committed frames only and opens in the real server Store", t => {
  const f = setup(t);
  const mainBefore = sha(readFileSync(f.database));
  assert.ok(statSync(f.database + "-wal").size > 0);
  assert.ok(!readFileSync(f.database).includes("fixture-row"));
  f.db.exec("BEGIN IMMEDIATE; INSERT INTO audit_notes VALUES ('pending','pending');");
  const backup = invoke(f.backup);
  assert.equal(sha(readFileSync(f.database)), mainBefore);
  assert.equal(backup.sqliteSchema, 1);
  assert.equal(backup.archiveSha256, sha(readFileSync(f.archive)));
  assert.equal(backup.recipientSha256, fingerprint);
  assert.ok(!readFileSync(f.archive).includes("fixture-row"));
  assert.ok(!readFileSync(f.archive).includes("SQLite format"));
  assert.equal(mode(f.archive), 0o600);
  f.db.exec("ROLLBACK; INSERT INTO audit_notes VALUES ('late','late');");
  const verification = invoke(f.recovery(backup, "verify"));
  assert.equal(verification.databaseSha256, backup.databaseSha256);
  assert.deepEqual(readdirSync(f.scratch), []);
  const restored = invoke(f.recovery(backup));
  assert.equal(restored.action, "restore");
  assert.equal(mode(f.into), 0o700);
  assert.equal(mode(f.restored), 0o600);
  assert.deepEqual(readdirSync(f.into), ["opensquadron.sqlite"]);
  assert.equal(sha(readFileSync(f.restored)), backup.databaseSha256);
  const clone = new Store(f.restored);
  try {
    assert.equal(clone.db.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
    assert.equal(clone.db.prepare("SELECT count(*) AS n FROM audit_notes").get()?.n, 1);
    assert.equal(clone.db.prepare("SELECT payload FROM audit_notes").get()?.payload, "fixture-row");
    assert.equal(clone.db.prepare("SELECT count FROM rate_limits").get()?.count, 4);
  } finally { clone.close(); }
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM audit_notes").get()?.n, 2);
});
test("CMS explicitly uses authenticated AES-256-GCM and RSA-OAEP with SHA-256", t => {
  const f = setup(t);
  invoke(f.backup);
  const contents = spawnSync("openssl", ["cms", "-cmsout", "-print", "-inform", "DER", "-in", f.archive],
    { timeout: 5000, encoding: "utf8" });
  assert.equal(contents.status, 0);
  assert.ok(/authEnvelopedData/i.test(contents.stdout));
  assert.ok(/aes-256-gcm/i.test(contents.stdout));
  assert.ok(/rsaesOaep/i.test(contents.stdout));
  assert.ok(/sha256/i.test(contents.stdout));
});

test("a recipient mismatch or weak certificate never creates an archive", t => {
  const f = setup(t);
  invoke(f.backup.map(s => s === fingerprint ? "0".repeat(64) : s), "recipient-mismatch");
  const weakCert = join(f.dir, "weak.crt");
  const weak = generate(weakCert, join(f.dir, "weak.key"), 2048);
  invoke(f.backup.map(s => s === fingerprint ? weak : s === cert ? weakCert : s), "recipient-key");
  assert.deepEqual(readdirSync(f.encrypted), []);
  assert.deepEqual(readdirSync(f.scratch), []);
});

test("encrypted key input works only when its passphrase arrives over stdin", t => {
  const f = setup(t);
  const report = invoke(f.backup);
  const protectedKey = join(f.dir, "protected.pem");
  const input = randomBytes(24).toString("hex") + "\n";
  const protect = spawnSync("openssl", ["pkey", "-in", key, "-out", protectedKey, "-aes256", "-passout", "stdin"],
    { input, timeout: 5000 });
  assert.equal(protect.status, 0);
  chmodSync(protectedKey, 0o600);
  const args = f.recovery(report, "verify").map(s => s === key ? protectedKey : s);
  invoke(args, "decryption");
  invoke([...args, "--key-password-stdin"], "", input);
  assert.deepEqual(readdirSync(f.scratch), []);
});

test("wrong key and independently mismatched database hash never publish restored bytes", t => {
  const f = setup(t);
  const report = invoke(f.backup);
  const wrong = join(f.dir, "wrong.pem");
  generate(join(f.dir, "other.crt"), wrong, 2048);
  invoke(f.recovery(report).map(s => s === key ? wrong : s), "decryption");
  invoke(f.recovery({ ...report, databaseSha256: "0".repeat(64) }), "database-mismatch");
  assert.deepEqual(readdirSync(f.scratch), []);
});

test("tamper detection works even when an attacker replaces the archive hash", t => {
  const f = setup(t);
  const report = invoke(f.backup);
  const bytes = readFileSync(f.archive);
  const middle = Math.floor(bytes.length / 2);
  bytes[middle] = bytes[middle]! ^ 1;
  writeFileSync(f.archive, bytes);
  invoke(f.recovery(report), "archive-mismatch");
  invoke(f.recovery({ ...report, archiveSha256: sha(bytes) }), "decryption");
  assert.deepEqual(readdirSync(f.scratch), []);
});

test("neither archive nor an existing state directory can be overwritten", t => {
  const f = setup(t);
  const report = invoke(f.backup);
  invoke(f.backup, "output-exists");
  assert.equal(sha(readFileSync(f.archive)), report.archiveSha256);
  mkdirSync(f.into, { mode: 0o700 });
  writeFileSync(f.restored, "keep");
  invoke(f.recovery(report), "output-exists");
  assert.equal(readFileSync(f.restored, "utf8"), "keep");
  invoke(f.recovery(report).map(s => s === f.into ? join(f.dir, "source") : s), "output-exists");
  assert.equal(f.db.prepare("SELECT payload FROM audit_notes").get()?.payload, "fixture-row");
});

test("refuse a dangling symlink, insecure directory, public source or shared key", t => {
  const f = setup(t);
  const link = join(f.encrypted, "link");
  symlinkSync(join(f.dir, "missing"), link);
  invoke(f.backup.map(s => s === f.archive ? link : s), "output-exists");
  chmodSync(f.scratch, 0o755);
  invoke(f.backup, "private-directory");
  chmodSync(f.scratch, 0o700);
  chmodSync(f.database, 0o644);
  invoke(f.backup, "private-file");
  chmodSync(f.database, 0o600);
  const report = invoke(f.backup);
  const unusable = join(f.dir, "public.pem");
  writeFileSync(unusable, "not a key");
  chmodSync(unusable, 0o644);
  invoke(f.recovery(report).map(s => s === key ? unusable : s), "private-file");
});

test("cleartext scratch and archive storage must be separate", t => {
  const f = setup(t);
  invoke(f.backup.map(s => s === f.scratch ? f.encrypted : s), "separate-scratch");
  invoke(f.backup.map(s => s === f.scratch ? join(f.dir, "source") : s), "separate-backup-directory");
  assert.deepEqual(readdirSync(f.encrypted), []);
});

test("unsupported versions and incorrect core schemas fail closed", t => {
  const f = setup(t);
  f.db.exec("PRAGMA user_version=2");
  invoke(f.backup, "unsupported-schema");
  f.db.exec("PRAGMA user_version=1; DROP TABLE rate_limits");
  invoke(f.backup, "core-schema");
  assert.deepEqual(readdirSync(f.encrypted), []);
  assert.deepEqual(readdirSync(f.scratch), []);
});

test("foreign key violations in extension tables block a backup", t => {
  const f = setup(t);
  f.db.exec(`PRAGMA foreign_keys=OFF;
    CREATE TABLE child(note TEXT REFERENCES audit_notes(id)) STRICT;
    INSERT INTO child VALUES ('orphan');`);
  invoke(f.backup, "foreign-key-check");
  assert.deepEqual(readdirSync(f.encrypted), []);
  assert.deepEqual(readdirSync(f.scratch), []);
});

test("physical corruption cannot receive a healthy receipt", t => {
  const f = setup(t);
  const damaged = join(f.dir, "source", "broken.sqlite");
  writeFileSync(damaged, new Uint8Array(8192).fill(123), { mode: 0o600 });
  invoke(f.backup.map(s => s === f.database ? damaged : s), "storage-sqlite-or-tool");
  assert.deepEqual(readdirSync(f.encrypted), []);
  assert.deepEqual(readdirSync(f.scratch), []);
});

test("argument failures do not copy supplied values into the report", () => {
  invoke(["restore", "--unknown", "fixture-row"], "arguments");
});
