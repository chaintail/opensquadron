import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import bs58 from 'bs58';
import { examples, unsignedBytes, verifiedReturn } from './packets.mjs';

const Swift = name => readFileSync(new URL('../../../apps/ios/App/Wallet/' + name + '.swift', import.meta.url), 'utf8');
export const providers = ['phantom', 'solflare'];
export const limit = 2048;

function checkNative() {
  const protocol = Swift('WalletDeeplinkProtocol');
  const manager = Swift('DeeplinkWalletManager');
  const crypto = Swift('WalletBoxCrypto');
  assert.match(protocol, /defaultMaxURLCharacters: Int = 2048\b/);
  assert.equal(protocol.match(/MaxURLCharacters: Int = WalletDeeplinkLimits.defaultMaxURLCharacters/g)?.length, 2);
  for (const provider of providers) {
    assert.ok(protocol.includes('https://' + provider + '.com/ul/v1/\\(methodPath)'));
  }
  for (const term of ['methodPath = "signTransaction"', 'redirectScheme = "opensquadron"',
    'redirectHost = "wallet"', 'value.count == 32', 'paramDappEncryptionPublicKey = "dapp_encryption_public_key"',
    'paramNonce = "nonce"', 'paramPayload = "payload"', 'paramRedirectLink = "redirect_link"',
    'jsonTransaction = "transaction"', 'jsonSession = "session"', 'unsignedTransactionBytes.count <= 1232',
    'StrictJSON.encodeData(payloadObj, sortedKeys: true)', 'url.absoluteString.utf8.count']) {
    assert.ok(protocol.includes(term), 'Review iPhone bridge changes');
  }
  assert.ok(manager.includes('String(repeating: "0", count: 32)'));
  assert.ok(manager.includes('Data(repeating: 0x01, count: WalletBoxCrypto.nonceBytes)'));
  assert.ok(crypto.includes('let nonceBytes = 24') && crypto.includes('sodium.secretBox.seal'));
}

const longest = bytes => bs58.encode(Buffer.alloc(bytes, 255)).length;

// A modeled session length uses only the size of a 64-byte prefix and the
// documented JSON fields. No valid token or session signature is produced.
const modeled = longest(64 + Buffer.byteLength(JSON.stringify({
  app_url: 'https://app.opensquadron.com', timestamp: 1700000000, chain: 'solana', cluster: 'mainnet-beta',
})));
export const sessions = [23, modeled, 384];

function envelope(provider, clearBytes) {
  const fields = [
    ['dapp_encryption_public_key', ''], ['nonce', ''],
    ['redirect_link', 'opensquadron://wallet/' + provider + '/sign/' + '0'.repeat(32)],
    ['payload', ''],
  ];
  const prefix = 'https://' + provider + '.com/ul/v1/signTransaction?';
  const route = prefix.length + fields.map(([name, value]) => name + '=' + encodeURIComponent(value)).join('&').length;
  const keys = longest(32) + longest(24);
  const payload = longest(clearBytes + 16);
  return { route, keys, payload, upper: route + keys + payload };
}

export async function measure() {
  checkNative();
  const packets = await examples();
  const plaintexts = [];
  const measured = [];
  for (const packet of packets) {
    const wire = unsignedBytes(packet);
    assert.equal(verifiedReturn(packet, wire), false);
    const altered = Buffer.from(wire);
    altered.fill(0x55, 1, 65);
    assert.equal(verifiedReturn(packet, altered), false);
    const transaction = bs58.encode(wire);
    for (const chars of sessions) {
      const json = JSON.stringify({ session: 'S'.repeat(chars), transaction });
      plaintexts.push(json);
      measured.push({ id: packet.id, chars, clearBytes: Buffer.byteLength(json) });
    }
  }
  const result = spawnSync('python3', ['-I', fileURLToPath(new URL('measure.py', import.meta.url))],
    { input: JSON.stringify(plaintexts), encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error('Local libsodium check failed. ' + result.stderr?.slice(0, 160));
  const trials = JSON.parse(result.stdout);
  assert.equal(trials.length, measured.length);
  const rows = [];
  const evidence = [];
  for (const [index, { id, chars, clearBytes }] of measured.entries()) {
    assert.equal(trials[index].length, 8);
    for (const provider of providers) {
      const bound = envelope(provider, clearBytes);
      const row = { id, provider, chars, ...bound };
      rows.push(row);
      const ranges = {};
      for (const phase of ['preflight', 'request']) {
        const sizes = trials[index].map(sample => sample[provider + '-' + phase]);
        assert.ok(sizes.every(size => Number.isSafeInteger(size) && size > 0 && size <= bound.upper));
        // Fail if a selected example straddles the ceiling rather than
        // presenting a borderline observation as a stable recommendation.
        assert.ok(sizes.every(size => (size > limit) === (bound.upper > limit)), 'Borderline session. Review samples.');
        ranges[phase] = [Math.min(...sizes), Math.max(...sizes)];
      }
      evidence.push({ ...row, ...ranges });
    }
  }
  return {
    model: { packets, limit, sessions, providers, rows },
    evidence: { trialsPerRow: 8, sodiumPairs: measured.length * 8, sizes: evidence },
  };
}
