#!/usr/bin/env node
/**
 * Loopback LiteSVM dual-RPC bridge for Android JVM signing-pipeline integration tests.
 *
 * Starts the shared Squads v4 LiteSVM rehearsal chain (`127.0.0.1` + `localhost`), exposes a
 * loopback HTTP control server (`/tamper`, `/clear`, `/health`) so tests can toggle secondary
 * endpoint byte tampering dynamically, prints one JSON configuration line to stdout, and stays
 * alive until stdin closes (when piped) or SIGTERM/SIGINT arrives.
 */
import { fstatSync } from 'node:fs';
import { createServer } from 'node:http';
import { startRehearsalChain } from '../../../web/e2e/rehearsal/litesvm-rpc.ts';

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 65_536) {
        req.destroy();
        reject(new Error('Control request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolveBody(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

function listenLoopback(server) {
  return new Promise((resolvePort, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Control server did not bind a TCP port'));
        return;
      }
      resolvePort(addr.port);
    });
  });
}

function closeServer(server) {
  return new Promise((resolveClose) => {
    if (!server.listening) {
      resolveClose();
      return;
    }
    server.closeAllConnections?.();
    server.close(() => resolveClose());
  });
}

function isPipedStdin() {
  try {
    const stat = fstatSync(0);
    return stat.isFIFO() || stat.isSocket();
  } catch {
    return false;
  }
}

async function main() {
  const chain = await startRehearsalChain();

  const controlServer = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        multisig: chain.multisig,
        proposalIndex: chain.proposalIndex,
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/tamper') {
      void readBody(req)
        .then((raw) => {
          let target = chain.multisig;
          if (raw.trim().length > 0) {
            const parsed = JSON.parse(raw);
            if (typeof parsed?.address === 'string' && parsed.address.length > 0) {
              target = parsed.address;
            }
          }
          chain.setSecondaryTamper(target);
          sendJson(res, 200, { ok: true, tamperAddress: target });
        })
        .catch((err) => {
          sendJson(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
        });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/clear') {
      chain.setSecondaryTamper(null);
      sendJson(res, 200, { ok: true, tamperAddress: null });
      return;
    }
    sendJson(res, 404, { ok: false, error: 'Not found' });
  });

  const controlPort = await listenLoopback(controlServer);

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await closeServer(controlServer);
    await Promise.race([
      chain.close().catch(() => {}),
      new Promise((resolveWait) => setTimeout(resolveWait, 300)),
    ]);
    process.exit(0);
  };

  process.once('SIGTERM', () => { void shutdown(); });
  process.once('SIGINT', () => { void shutdown(); });

  if (isPipedStdin()) {
    process.stdin.resume();
    process.stdin.once('end', () => { void shutdown(); });
    process.stdin.once('close', () => { void shutdown(); });
  }

  const config = {
    primaryUrl: chain.endpoints[0],
    secondaryUrl: chain.endpoints[1],
    multisig: chain.multisig,
    vault: chain.vault,
    proposalIndex: chain.proposalIndex,
    voter1Pubkey: chain.voter1.publicKey.toBase58(),
    voter1SecretKeyBase64: Buffer.from(chain.voter1.secretKey).toString('base64'),
    controlUrl: `http://127.0.0.1:${controlPort}`,
  };
  process.stdout.write(`${JSON.stringify(config)}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
});
