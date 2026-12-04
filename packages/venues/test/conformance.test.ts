import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Settlement, VenueId } from '@opensquadron/contracts';
import { assertVenueConformance } from './conformance.ts';
import { fakeVenue, input } from './fake.ts';

for (const id of ['jupiter', 'percolator', 'phoenix'] satisfies VenueId[]) {
  test(`PerpsVenue conformance: ${id} fake (${id === 'jupiter' ? 'keeper' : 'sync'})`, async () => {
    await assertVenueConformance(fakeVenue(id, { optional: true }), input);
  });
}

for (const settlement of [
  { state: 'pending', request: input.vault, expiresAt: input.ctx.now + 45000 },
  { state: 'refundPending', request: input.vault },
  { state: 'refunded', reason: 'Price left the frozen band' },
  { state: 'failed', code: '600', retryable: false },
] satisfies Settlement[]) {
  test(`PerpsVenue conformance: keeper settlement ${settlement.state}`, async () => {
    await assertVenueConformance(fakeVenue('jupiter', { settlement }), input);
  });
}

test('conformance rejects a builder claim that differs from the decoded instruction', async () => {
  const venue = fakeVenue();
  const build = venue.buildOpen.bind(venue);
  venue.buildOpen = async (...args) => {
    const plan = await build(...args);
    plan.actions = [{ kind: 'memo', detail: 'Unrelated action' }];
    return plan;
  };
  await assert.rejects(assertVenueConformance(venue, input), /builder actions equal decoded frozen instructions/);
});

test('conformance rejects floating point amounts at the adapter boundary', async () => {
  const venue = fakeVenue();
  const quote = venue.quote.bind(venue);
  venue.quote = async (...args) => ({ ...await quote(...args), feeUsd: 0.1 as unknown as string });
  await assert.rejects(assertVenueConformance(venue, input), /expected string/);
});

test('conformance rejects a decoder that throws on malformed input', async () => {
  const venue = fakeVenue();
  const decode = venue.decode.bind(venue);
  venue.decode = (ix) => {
    if (ix.dataB64 === 'not base64') throw new Error('Decoder threw');
    return decode(ix);
  };
  await assert.rejects(assertVenueConformance(venue, input), /Decoder threw/);
});

test('conformance rejects positions owned by another vault', async () => {
  const venue = fakeVenue();
  const positions = venue.positions.bind(venue);
  venue.positions = async (...args) => (await positions(...args)).map((p) => ({ ...p, owner: input.env.multisig }));
  await assert.rejects(assertVenueConformance(venue, input), /position owner/);
});

test('conformance rejects keeper prelude instructions', async () => {
  const venue = fakeVenue();
  venue.buildOuterPrelude = async () => ({ instructions: [input.foreignInstruction], lookupTables: [], computeUnitLimit: 300000 });
  await assert.rejects(assertVenueConformance(venue, input), /keeper venue has no outer prelude instructions/);
});
