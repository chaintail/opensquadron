import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { VENUE_IDS } from '@opensquadron/contracts';
import type { VenueId } from '@opensquadron/contracts';
import { createVenueRegistry, VENUE_GATES } from '@opensquadron/venues';
import { extractGateIdentity, gateReasons } from './gates.ts';
import { fakeVenue, input } from '../test/fake.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const GATES_DIR = join(REPO_ROOT, 'proof/gates');

const EXPECTED_REAL_GATE_IDENTITIES: Readonly<Record<string, string | null>> = {
  'ag1.json': 'ag1',
  'd1.json': 'd1',
  'j0.json': 'j0',
  'j1.json': 'j1',
  'js0.json': 'js0',
  'lt1.json': 'lt1',
  'm1.json': 'm1',
  'm2.json': 'm2',
  'n1.json': 'n1',
  'p0.json': 'p0',
  'p1.json': 'p1',
  's0.json': null,
  's1.json': 's1',
  'sim.json': 'sim',
  't0.json': 't0',
  'x1a.json': 'x1a',
  'x1b.json': 'x1b',
};

const VENUE_GATE_FILES: Readonly<Record<VenueId, string>> = {
  jupiter: 'j1.json',
  percolator: 'p1.json',
  phoenix: 'x1b.json',
};

test('all real gate files under proof/gates are covered and extract the expected identity', async () => {
  const actualFiles = (await readdir(GATES_DIR)).filter((name) => name.endsWith('.json')).sort();
  assert.deepEqual(actualFiles, Object.keys(EXPECTED_REAL_GATE_IDENTITIES).sort());

  for (const file of actualFiles) {
    const raw = await readFile(join(GATES_DIR, file), 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    assert.equal(
      extractGateIdentity(parsed),
      EXPECTED_REAL_GATE_IDENTITIES[file],
      `extracted identity for proof/gates/${file}`,
    );
  }
});

test('registry accepts each live venue real gate file on main by repository path', async () => {
  const readRepoGate = (relPath: string) => readFile(join(REPO_ROOT, relPath), 'utf8');
  const registry = createVenueRegistry({
    venues: VENUE_IDS.map((id) => fakeVenue(id)),
    readGateFile: readRepoGate,
  });

  for (const id of VENUE_IDS) {
    assert.deepEqual(await gateReasons(id, readRepoGate), [], `${id}: gateReasons accepts ${VENUE_GATES[id].path}`);
    const status = await registry.status(input.ctx, id, input.vault);
    assert.equal(status.tradable, true, `${id}: registry marks venue tradable`);
    assert.deepEqual(status.reasons, [], `${id}: no blocking reasons`);
  }
});

test('each real gate file on main is refused when presented for any venue whose identity does not match', async () => {
  for (const file of Object.keys(EXPECTED_REAL_GATE_IDENTITIES).sort()) {
    const content = await readFile(join(GATES_DIR, file), 'utf8');
    for (const id of VENUE_IDS) {
      if (VENUE_GATE_FILES[id] === file) continue;
      const reasons = await gateReasons(id, async () => content);
      assert.equal(reasons.length, 1, `${file} presented as ${id}`);
      assert.match(reasons[0]!, /gate identity does not match/, `${file} presented as ${id}`);

      const registry = createVenueRegistry({
        venues: [fakeVenue(id)],
        readGateFile: async () => content,
      });
      const status = await registry.status(input.ctx, id, input.vault);
      assert.equal(status.tradable, false, `${file} must not enable ${id}`);
    }
  }
});

test('gate identity resolves gate > task > format, case-insensitively with or without G- prefix', async () => {
  const accepted: Array<[VenueId, Record<string, unknown>]> = [
    ['jupiter', { gate: 'G-J1', status: 'PASS' }],
    ['jupiter', { gate: 'g-j1', status: 'pass' }],
    ['jupiter', { gate: 'J1', status: 'PASS' }],
    ['jupiter', { gate: 'j1', status: 'pass' }],
    ['jupiter', { task: 'G-J1', status: 'PASS' }],
    ['jupiter', { task: 'j1', status: 'pass' }],
    ['jupiter', { format: 'opensquadron-j1-v1', status: 'PASS' }],
    ['jupiter', { format: 'opensquadron-gate-j1-v1', status: 'PASS' }],
    ['jupiter', { format: 'opensquadron-gate-G-J1-v2', status: 'PASS' }],
    ['percolator', { task: 'p1', format: 'opensquadron-j1-v1', status: 'pass' }],
    ['phoenix', { gate: 'x1b', task: 'G-J1', format: 'opensquadron-j1-v1', status: 'PASS' }],
    ['phoenix', { format: 'opensquadron-gate-X1B-v1', status: 'PASS' }],
    ['phoenix', { format: 'opensquadron-x1b-v3', status: 'pass' }],
  ];

  for (const [id, doc] of accepted) {
    assert.deepEqual(
      await gateReasons(id, async () => JSON.stringify(doc)),
      [],
      `expected ${id} to accept ${JSON.stringify(doc)}`,
    );
  }
});

test('wrong, absent, malformed, or overridden gate identities are refused', async () => {
  const refused: Array<[VenueId, Record<string, unknown>]> = [
    ['jupiter', { status: 'PASS' }],
    ['jupiter', { gate: '', format: 'opensquadron-j1-v1', status: 'PASS' }],
    ['jupiter', { gate: 'G-', format: 'opensquadron-j1-v1', status: 'PASS' }],
    ['jupiter', { gate: null, format: 'opensquadron-j1-v1', status: 'PASS' }],
    ['jupiter', { gate: 1, task: 'G-J1', status: 'PASS' }],
    ['jupiter', { gate: 'G-P1', task: 'G-J1', format: 'opensquadron-j1-v1', status: 'PASS' }],
    ['jupiter', { task: 'G-AG1', format: 'opensquadron-j1-v1', status: 'PASS' }],
    ['jupiter', { task: '', format: 'opensquadron-j1-v1', status: 'PASS' }],
    ['jupiter', { format: 'other-gate-j1-v1', status: 'PASS' }],
    ['jupiter', { format: 'opensquadron-gate-j1', status: 'PASS' }],
    ['jupiter', { format: 'opensquadron-gate-j1-v1-extra', status: 'PASS' }],
    ['jupiter', { format: 'opensquadron-j0-v1', status: 'PASS' }],
    ['phoenix', { format: 'opensquadron-gate-x1a-v1', status: 'PASS' }],
    ['percolator', { format: 'opensquadron-gate-j1-v1', status: 'PASS' }],
  ];

  for (const [id, doc] of refused) {
    const reasons = await gateReasons(id, async () => JSON.stringify(doc));
    assert.equal(reasons.length, 1, `expected refusal for ${id}: ${JSON.stringify(doc)}`);
    assert.match(reasons[0]!, /gate identity does not match/, `${id}: ${JSON.stringify(doc)}`);
  }
});
