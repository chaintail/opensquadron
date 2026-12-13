import assert from 'node:assert/strict';
import { readFile, mkdtemp, mkdir, writeFile, unlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { VENUE_IDS } from '@opensquadron/contracts';
import type { VenueId, VenueStatus } from '@opensquadron/contracts';
import { createVenueRegistry, VENUE_GATES } from '@opensquadron/venues';
import type { ReadGateFile } from '@opensquadron/venues';
import { assertVenueConformance } from './conformance.ts';
import { fakeVenue, input } from './fake.ts';

const passing: ReadGateFile = async (path) => {
  const gate = Object.values(VENUE_GATES).find((entry) => entry.path === path)?.gate;
  return JSON.stringify({ gate, status: 'pass' });
};
function registry(id: VenueId = 'jupiter', readGateFile: ReadGateFile = passing) {
  return createVenueRegistry({ venues: [fakeVenue(id)], readGateFile });
}

test('registry lists all ids in contract order and only registers supplied adapters', async () => {
  const venues = createVenueRegistry({ venues: [fakeVenue('phoenix'), fakeVenue('jupiter')], readGateFile: passing });
  assert.deepEqual(venues.ids, VENUE_IDS);
  assert.deepEqual(venues.list().map((venue) => venue.id), ['jupiter', 'phoenix']);
  assert.equal(venues.get('percolator'), undefined);
  assert.deepEqual(await venues.status(input.ctx, 'percolator'), {
    ok: false, tradable: false, closePath: false, pins: {}, reasons: ['percolator: venue adapter is not registered'],
  });
  const list = venues.list();
  list.pop();
  assert.equal(venues.list().length, 2);
  assert(Object.isFrozen(venues.ids));
});

for (const id of VENUE_IDS) {
}

for (const [name, document, reason] of [
  ['missing', null, /missing/],
  ['broken JSON', '{', /invalid JSON/],
  ['null', 'null', /must be an object/],
  ['array', '[]', /must be an object/],
  ['wrong gate', { gate: 'G-P1', status: 'pass' }, /identity does not match/],
  ['simulation gate', { gate: 'G-J0', status: 'pass' }, /identity does not match/],
  ['status absent', { gate: 'G-J1', passed: true }, /expected status/],
  ['status boolean', { gate: 'G-J1', status: true }, /expected status/],
  ['status unknown', { gate: 'G-J1', status: 'pending' }, /expected status/],
  ['skip', { gate: 'G-J1', status: 'skipped', reason: 'Awaiting funding' }, /skipped — Awaiting funding/],
  ['failure without detail', { gate: 'G-J1', status: 'fail' }, /: fail$/],
  ['bad reason', { gate: 'G-J1', status: 'pass', reason: 600 }, /nonempty string/],
  ['empty reason', { gate: 'G-J1', status: 'pass', reason: ' ' }, /nonempty string/],
  ['mislabeled simulation', { gate: 'G-J1', status: 'pass', kind: 'simulation' }, /simulation evidence/],
  ['uppercase failure', { gate: 'G-J1', status: 'FAIL' }, /: fail$/],
  ['uppercase simulation', { gate: 'G-J1', status: 'PASS', kind: 'simulation' }, /simulation evidence/],
  ['uppercase unknown', { gate: 'G-J1', status: 'PENDING' }, /expected status/],
] as const) {
  test(`gate evidence fails closed: ${name}`, async () => {
    const text = typeof document === 'string' || document === null ? document : JSON.stringify(document);
    const status = await registry('jupiter', async () => text).status(input.ctx, 'jupiter');
    assert.equal(status.tradable, false);
    assert(status.reasons.some((value) => reason.test(value)));
  });
}

test('unreadable evidence fails closed without disclosing the reader error', async () => {
  const status = await registry('jupiter', async () => { throw new Error('sensitive filesystem details'); }).status(input.ctx, 'jupiter');
  assert.equal(status.tradable, false);
  assert.deepEqual(status.reasons, ['G-J1 (proof/gates/j1.json): gate evidence could not be read']);
});

test('changing, deleting and corrupting a real gate file revoke a previous pass', async () => {
  const root = await mkdtemp(join(tmpdir(), 'VEN-06-gates-'));
  const path = join(root, VENUE_GATES.jupiter.path);
  try {
    await mkdir(join(root, 'proof/gates'), { recursive: true });
    const venues = registry('jupiter', (relative) => readFile(join(root, relative), 'utf8'));
    const status = () => venues.status(input.ctx, 'jupiter');
    await writeFile(path, JSON.stringify({ gate: 'G-J1', status: 'pass' }));
    assert.equal((await status()).tradable, true);
    await writeFile(path, JSON.stringify({ gate: 'G-J1', status: 'fail', reason: 'Keeper refused the request' }));
    assert.equal((await status()).tradable, false);
    await writeFile(path, JSON.stringify({ gate: 'G-J1', status: 'pass' }));
    assert.equal((await status()).tradable, true);
    await unlink(path);
    assert.equal((await status()).tradable, false);
    await writeFile(path, '{');
    assert.equal((await status()).tradable, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const [name, runtime, reason] of [
  ['closed close path', { closePath: false, reasons: ['ADL index is below 1e9'] }, 'No close path is available'],
  ['unhealthy pins', { ok: false, reasons: ['Program deployment changed'] }, 'Venue health checks failed'],
  ['adapter read-only', { tradable: false }, 'Venue is read-only'],
  ['onboarding false', { onboarded: false }, 'Vault onboarding is required'],
  ['onboarding missing', { onboarded: undefined }, 'Vault onboarding is required'],
] satisfies [string, Partial<VenueStatus>, string][]) {
  test(`passing gate does not override ${name}`, async () => {
    const adapter = fakeVenue('phoenix', { status: runtime });
    const before = await adapter.status(input.ctx);
    const venues = createVenueRegistry({ venues: [adapter], readGateFile: passing });
    const status = await venues.status(input.ctx, 'phoenix', input.vault);
    assert.equal(status.tradable, false);
    assert(status.reasons.includes(reason));
    for (const detail of before.reasons) assert(status.reasons.includes(detail));
    assert.deepEqual(await adapter.status(input.ctx), before, 'adapter status was not mutated');
  });
}

test('passing registry wrappers preserve required and optional PerpsVenue methods and receivers', async () => {
  for (const id of VENUE_IDS) {
    const adapter = fakeVenue(id, { optional: true });
    const venues = createVenueRegistry({ venues: [adapter], readGateFile: passing });
    const wrapped = venues.get(id)!;
    assert.equal(wrapped.onboarding, adapter.onboarding);
    await assertVenueConformance(wrapped, input);
  }
  assert.equal(registry().get('jupiter')!.buildExit, undefined);
  assert.equal(registry().get('jupiter')!.buildCollateral, undefined);
});

