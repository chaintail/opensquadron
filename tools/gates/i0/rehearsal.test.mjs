import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { measure } from './measure.mjs';
import { validEd25519, unsignedBytes, verifiedReturn } from './packets.mjs';
import { page } from './page.mjs';

const { model, evidence } = await measure();
const examples = new Map(model.packets.map(p => [p.id, p]));

// Public Ed25519 verification vector only, RFC 8032 `7.1 test 1.
const publicKey = Buffer.from('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a', 'hex');
const signature = Buffer.from(
  'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e06522490155'
  + '5fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b', 'hex');

test('five frozen SDK vectors, one large execution and three native authoring packets', () => {
  assert.equal(examples.size, 9);
  assert.equal(examples.get('approve_legacy').version, 'legacy');
  assert.equal(examples.get('approve_legacy').wireBytes, 245);
  assert.equal(examples.get('long').version, 'v0');
  assert.equal(examples.get('long').wireBytes, 1137);
  assert.equal(examples.get('four').wireBytes, 1035);
  for (const item of examples.values()) {
    assert.equal(createHash('sha256').update(unsignedBytes(item)).digest('hex'), item.sha256);
  }
});

test('detached Ed25519 verification accepts the published vector and rejects changes', () => {
  assert.ok(validEd25519(publicKey, Buffer.alloc(0), signature));
  assert.equal(validEd25519(publicKey, Buffer.of(1), signature), false);
  assert.equal(validEd25519(publicKey, Buffer.alloc(0), signature.subarray(1)), false);
  const wrongKey = Buffer.from(publicKey);
  wrongKey[0] ^= 1;
  assert.equal(validEd25519(wrongKey, Buffer.alloc(0), signature), false);
});

for (const example of examples.values()) {
  test(example.id + ' rejects missing, unrelated, altered, truncated and extra returns', () => {
    const blank = unsignedBytes(example);
    const fake = Buffer.from(blank);
    signature.copy(fake, 1);
    for (const result of [blank, fake, fake.subarray(0, -1), Buffer.concat([fake, Buffer.of(0)])]) {
      assert.equal(verifiedReturn(example, result), false);
    }
    for (const index of [0, 65, fake.length - 1]) {
      const changed = Buffer.from(fake);
      changed[index] ^= 1;
      assert.equal(verifiedReturn(example, changed), false);
    }
    assert.equal(verifiedReturn({ ...example }, fake), false);
    assert.equal(verifiedReturn(example, null), false);
    assert.deepEqual(unsignedBytes(example), blank);
  });
}

test('both wallet routes stay within the conservative bound for 864 measured link lengths', () => {
  assert.equal(model.limit, 2048);
  assert.deepEqual(model.sessions, [23, 234, 384]);
  assert.equal(evidence.sodiumPairs, 216);
  assert.equal(evidence.sizes.length, 54);
  assert.equal(evidence.sizes.length * evidence.trialsPerRow * 2, 864);
  for (const row of evidence.sizes) {
    for (const [low, high] of [row.request, row.preflight]) {
      assert.ok(low <= high && high <= row.upper && low > row.upper - 12);
      assert.equal(low > model.limit, row.upper > model.limit);
    }
    assert.equal(row.upper, row.route + row.keys + row.payload);
    if (row.provider === 'solflare') {
      const pair = model.rows.find(p => p.id === row.id && p.chars === row.chars && p.provider === 'phantom');
      assert.equal(row.upper, pair.upper + 2);
    }
  }
});

test('model distinguishes transaction bytes from wallet link characters and session length', () => {
  const expected = {
    approve_legacy: [808, 1096, 1301], long: [2472, 2760, 2965],
    sol: [1435, 1723, 1928], spl: [1753, 2041, 2246], four: [2282, 2570, 2775],
  };
  for (const [id, limits] of Object.entries(expected)) {
    const rows = model.rows.filter(row => row.provider === 'phantom' && row.id === id);
    assert.deepEqual(rows.map(row => row.upper), limits);
  }
});

test('static page holds no payloads, wallet URLs, navigation or transfer controls', () => {
  const html = page(model);
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes("connect-src 'none'"));
  assert.doesNotMatch(html, /(?:https:\/\/(?:phantom|solflare)|opensquadron:\/\/|<form|<a\s|<iframe|sessionStorage|localStorage|fetch\(|window.open|XMLHttpRequest|sendBeacon|signTransaction)/i);
  for (const item of examples.values()) assert.equal(html.includes(unsignedBytes(item).toString('base64')), false);
});
