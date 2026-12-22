#!/usr/bin/env node
/**
 * Real Docker container smoke, encrypted SQLite WAL backup/restore, and restart drill.
 *
 * 1. Builds `apps/server/ops/Dockerfile` (unless `--skip-build` is passed).
 * 2. Starts the hardened container against a real Docker named volume.
 * 3. Verifies `/v1/health` (plus `apps/server/ops/health.sh`) and
 *    `/.well-known/oauth-protected-resource` return HTTP 200 with valid JSON.
 * 4. Stops container #1 cleanly (verifying exit code 0 on SIGTERM).
 * 5. Extracts the persisted SQLite state from the volume and runs `ops/backups/snapshot.py`
 *    `backup`, `verify`, and `restore` with a temporary 3072-bit RSA X.509 recipient.
 * 6. Loads the restored SQLite database into a fresh Docker volume with `node:node` 0700/0600
 *    ownership, starts container #2 against the restored volume, and verifies it boots healthy
 *    with intact SQLite integrity and persisted rows.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, X509Certificate } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function parseArgs(argv) {
  const opts = {
    image: 'opensquadron-server:ci',
    skipBuild: false,
    siwsOrigin: 'https://app.opensquadron.com',
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--skip-build') opts.skipBuild = true;
    else if (arg === '--image' && argv[i + 1]) opts.image = argv[++i];
    else if (arg === '--siws-origin' && argv[i + 1]) opts.siwsOrigin = argv[++i];
    else throw new Error(`unknown argument: ${arg}`);
  }
  return opts;
}

function runChecked(command, args, options = {}) {
  const res = spawnSync(command, args, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 300_000,
    ...options,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const detail = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim();
    throw new Error(`${command} ${args.join(' ')} exited ${res.status}${detail ? `:\n${detail}` : ''}`);
  }
  return res.stdout;
}

function runSnapshot(args) {
  const res = spawnSync('python3', ['ops/backups/snapshot.py', ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (res.error) throw res.error;
  assert.equal(res.stderr, '', `snapshot.py wrote stderr: ${res.stderr}`);
  const report = JSON.parse(res.stdout);
  assert.equal(res.status, 0, `snapshot.py failed: ${res.stdout}`);
  assert.equal(report.ok, true, `snapshot.py not ok: ${res.stdout}`);
  return report;
}

function startContainer({ name, volume, image, siwsOrigin }) {
  runChecked('docker', [
    'run', '-d',
    '--name', name,
    '--init',
    '--read-only',
    '--tmpfs', '/tmp:rw,noexec,nosuid,size=64m',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges:true',
    '--pids-limit', '256',
    '-p', '127.0.0.1:0:27461',
    '-e', `SIWS_ORIGIN=${siwsOrigin}`,
    '-v', `${volume}:/var/lib/opensquadron`,
    image,
  ]);
  const mapping = runChecked('docker', ['port', name, '27461/tcp']).trim().split(/\r?\n/)[0] ?? '';
  const match = /:(\d+)$/.exec(mapping);
  if (!match) throw new Error(`could not determine mapped port for ${name}: "${mapping}"`);
  return Number(match[1]);
}

async function waitHealthy({ name, port, siwsOrigin, timeoutMs = 30_000 }) {
  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response yet';

  while (Date.now() < deadline) {
    const running = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', name], {
      encoding: 'utf8',
    });
    if (running.status === 0 && running.stdout.trim() === 'false') {
      const logs = spawnSync('docker', ['logs', name], { encoding: 'utf8' });
      throw new Error(`container ${name} exited before becoming healthy:\n${logs.stdout}${logs.stderr}`);
    }
    try {
      const res = await fetch(`${baseUrl}/v1/health`, { signal: AbortSignal.timeout(2_000) });
      if (res.status === 200) {
        const body = await res.json();
        assert.equal(typeof body.version, 'string');
        assert.ok(body.version.length > 0);
        assert.ok(Array.isArray(body.providers));
        const ids = new Set(body.providers.map((p) => p.id));
        assert.ok(ids.has('primary'), 'health missing primary provider');
        assert.ok(ids.has('proposal-watcher'), 'health missing proposal-watcher provider');

        const healthOut = runChecked('bash', [
          'apps/server/ops/health.sh',
          '--local-url', `${baseUrl}/v1/health`,
        ]).trim();
        assert.ok(healthOut.startsWith('PASS '), `health.sh failed: ${healthOut}`);

        const oauthRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`, {
          signal: AbortSignal.timeout(5_000),
        });
        assert.equal(oauthRes.status, 200, `oauth-protected-resource returned ${oauthRes.status}`);
        const oauthBody = await oauthRes.json();
        assert.equal(oauthBody.resource, `${siwsOrigin}/mcp`);

        return { health: body, oauth: oauthBody };
      }
      lastError = `HTTP ${res.status}`;
    } catch (error) {
      lastError = error.message;
    }
    await pause(250);
  }
  const logs = spawnSync('docker', ['logs', name], { encoding: 'utf8' });
  throw new Error(`container ${name} did not become healthy within ${timeoutMs}ms (${lastError}):\n${logs.stdout}${logs.stderr}`);
}

function stopContainerCleanly(name) {
  runChecked('docker', ['stop', '-t', '15', name]);
  const exitCode = runChecked('docker', ['inspect', '-f', '{{.State.ExitCode}}', name]).trim();
  assert.equal(exitCode, '0', `container ${name} exited with code ${exitCode} on SIGTERM`);
}

function privateDir(base, name) {
  const dir = join(base, name);
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const suffix = `${process.pid}-${randomBytes(4).toString('hex')}`;
  const vol1 = `osq-ci-state-${suffix}`;
  const vol2 = `osq-ci-restored-${suffix}`;
  const c1 = `osq-ci-server-1-${suffix}`;
  const c2 = `osq-ci-server-2-${suffix}`;
  const work = mkdtempSync(join(tmpdir(), 'osq-docker-smoke-'));
  chmodSync(work, 0o700);

  const containers = [c1, c2];
  const volumes = [vol1, vol2];

  try {
    if (!opts.skipBuild) {
      runChecked('docker', ['build', '-f', 'apps/server/ops/Dockerfile', '-t', opts.image, '.'], {
        stdio: 'inherit',
      });
    }

    runChecked('docker', ['volume', 'create', vol1]);
    const port1 = startContainer({ name: c1, volume: vol1, image: opts.image, siwsOrigin: opts.siwsOrigin });
    const first = await waitHealthy({ name: c1, port: port1, siwsOrigin: opts.siwsOrigin });
    stopContainerCleanly(c1);

    // Prepare private, separated directories required by ops/backups/snapshot.py.
    const keysDir = privateDir(work, 'keys');
    const sourceDir = privateDir(work, 'source');
    const scratchDir = privateDir(work, 'scratch');
    const encryptedDir = privateDir(work, 'encrypted');
    const restoreParent = privateDir(work, 'restore');
    const certPath = join(keysDir, 'recipient.crt');
    const keyPath = join(keysDir, 'restore.pem');

    runChecked('openssl', [
      'req', '-x509', '-newkey', 'rsa:3072', '-days', '1', '-noenc',
      '-subj', '/CN=opensquadron-ci-smoke',
      '-keyout', keyPath, '-out', certPath,
    ]);
    chmodSync(certPath, 0o644);
    chmodSync(keyPath, 0o600);
    const fingerprint = sha256(new X509Certificate(readFileSync(certPath)).raw);

    // Extract the persisted SQLite database (and any sidecars) from Docker volume #1.
    const tarBytes = execFileSync('docker', [
      'run', '--rm', '--entrypoint', 'sh',
      '-v', `${vol1}:/state:ro`,
      opts.image,
      '-c',
      'cd /state && files="opensquadron.sqlite"; for s in -wal -shm -journal; do [ -e "opensquadron.sqlite$s" ] && files="$files opensquadron.sqlite$s"; done; tar -cf - $files',
    ], { cwd: REPO_ROOT, maxBuffer: 64 * 1024 * 1024 });
    const untar = spawnSync('tar', ['-C', sourceDir, '-xf', '-', '--no-same-owner'], {
      input: tarBytes,
      encoding: 'utf8',
    });
    assert.equal(untar.status, 0, `tar extract failed: ${untar.stderr}`);
    for (const entry of readdirSync(sourceDir)) {
      chmodSync(join(sourceDir, entry), 0o600);
    }

    const sourceDb = join(sourceDir, 'opensquadron.sqlite');
    const archivePath = join(encryptedDir, 'opensquadron.cms');
    const restoredDir = join(restoreParent, 'restored');
    const restoredDb = join(restoredDir, 'opensquadron.sqlite');

    const backup = runSnapshot([
      'backup',
      '--database', sourceDb,
      '--scratch', scratchDir,
      '--archive', archivePath,
      '--recipient', certPath,
      '--recipient-sha256', fingerprint,
    ]);
    assert.equal(backup.sqliteSchema, 1);
    assert.ok(backup.archiveBytes > 0);

    const verified = runSnapshot([
      'verify',
      '--archive', archivePath,
      '--recipient', certPath,
      '--recipient-sha256', fingerprint,
      '--archive-sha256', backup.archiveSha256,
      '--database-sha256', backup.databaseSha256,
      '--key', keyPath,
      '--scratch', scratchDir,
    ]);
    assert.equal(verified.databaseSha256, backup.databaseSha256);

    const restored = runSnapshot([
      'restore',
      '--archive', archivePath,
      '--recipient', certPath,
      '--recipient-sha256', fingerprint,
      '--archive-sha256', backup.archiveSha256,
      '--database-sha256', backup.databaseSha256,
      '--key', keyPath,
      '--into', restoredDir,
    ]);
    assert.equal(restored.databaseSha256, backup.databaseSha256);
    const restoredBytes = readFileSync(restoredDb);
    assert.equal(sha256(restoredBytes), backup.databaseSha256);

    // Seed a fresh Docker volume with the restored DB under node:node 0700/0600 permissions.
    runChecked('docker', ['volume', 'create', vol2]);
    const seed = spawnSync('docker', [
      'run', '--rm', '-i', '--user', '0', '--entrypoint', 'sh',
      '-v', `${vol2}:/state`,
      opts.image,
      '-c',
      'install -d -m 0700 -o node -g node /state /state/agent-keys && cat > /state/opensquadron.sqlite && chown node:node /state/opensquadron.sqlite && chmod 0600 /state/opensquadron.sqlite',
    ], { input: restoredBytes });
    assert.equal(seed.status, 0, `seeding restored volume failed: ${seed.stderr?.toString('utf8') ?? ''}`);

    // Start container #2 on the restored volume and confirm it boots healthy with intact DB state.
    const port2 = startContainer({ name: c2, volume: vol2, image: opts.image, siwsOrigin: opts.siwsOrigin });
    const second = await waitHealthy({ name: c2, port: port2, siwsOrigin: opts.siwsOrigin });
    assert.equal(second.health.version, first.health.version);

    const dbCheckRaw = runChecked('docker', [
      'exec', c2, 'node', '-e',
      'const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync("/var/lib/opensquadron/opensquadron.sqlite", { readOnly: true }); const integrity = db.prepare("PRAGMA integrity_check").get().integrity_check; const version = db.prepare("PRAGMA user_version").get().user_version; const total = db.prepare("SELECT COALESCE(SUM(count), 0) AS n FROM rate_limits").get().n; console.log(JSON.stringify({ integrity, version, total }));',
    ]).trim();
    const dbCheck = JSON.parse(dbCheckRaw);
    assert.equal(dbCheck.integrity, 'ok');
    assert.equal(dbCheck.version, 1);
    assert.ok(dbCheck.total >= 4, `expected persisted rate_limits rows across restore, got ${dbCheck.total}`);

    stopContainerCleanly(c2);

    console.log(
      `SERVER-DOCKER-SMOKE PASS image=${opts.image} version=${second.health.version} backupBytes=${backup.archiveBytes} restoredSha256=${backup.databaseSha256.slice(0, 12)} rateLimitCount=${dbCheck.total}`,
    );
  } finally {
    for (const c of containers) {
      spawnSync('docker', ['rm', '-f', c], { stdio: 'ignore' });
    }
    for (const v of volumes) {
      spawnSync('docker', ['volume', 'rm', '-f', v], { stdio: 'ignore' });
    }
    rmSync(work, { recursive: true, force: true });
  }
}

await main();
