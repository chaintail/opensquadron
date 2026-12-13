import assert from "node:assert/strict";
import { test } from "node:test";
import { createFixtureData, FIXTURE_MULTISIG } from "../../data/fixture/index.ts";
import { addSquadron, archiveSquadron, emptyBook, openSquadron, renameSquadron, seedBook } from "../squadrons/book.ts";
import { homeTarget, treasuryFacts } from "./model.ts";

const fixture = createFixtureData();
const other = fixture.snapshot.vaults[0]!.address;
const list = [FIXTURE_MULTISIG, other].map((multisig) => ({
  multisig, threshold: 2, memberCount: 3, pendingCount: 0, health: "ok" as const,
}));

test("a public preview is separate from discovery with a key", () => {
  assert.deepEqual(homeTarget(emptyBook(), list, undefined, other, false), { multisig: other, name: undefined, kind: "featured" });
  assert.equal(homeTarget(emptyBook(), list, undefined, undefined, false)?.kind, "featured");
  assert.deepEqual(homeTarget(emptyBook(), list, undefined, other, true), { multisig: FIXTURE_MULTISIG, name: undefined, kind: "found" });
});

test("saved names and last choice survive offline and late discovery, newer navigation takes precedence", () => {
  const book = renameSquadron(openSquadron(addSquadron(emptyBook(), other), other), other, "Reserve");
  const recent = { multisig: other, name: "Reserve", kind: "recent" };
  assert.deepEqual(homeTarget(book, [], undefined, FIXTURE_MULTISIG, false), recent);
  assert.deepEqual(homeTarget(book, list, undefined, FIXTURE_MULTISIG, true), recent);
  assert.equal(homeTarget(book, list, FIXTURE_MULTISIG, undefined, true)?.multisig, FIXTURE_MULTISIG);
});

test("archived entries stay excluded from saved, discovered, recently opened and featured choices", () => {
  const book = archiveSquadron(openSquadron(seedBook(emptyBook(), [other, FIXTURE_MULTISIG]), other), other);
  assert.equal(homeTarget(book, list, other, other, true)?.multisig, FIXTURE_MULTISIG);
  assert.equal(homeTarget(archiveSquadron(book, FIXTURE_MULTISIG), list, other, other, true), undefined);
});

test("the summary never hides a later stale price behind a fresher quote", () => {
  const { overview } = fixture;
  const row = overview.balances.find((item) => item.price)!;
  const fresh = { ...row.price!, stale: false, sourceAt: 5 };
  const old = { ...fresh, sourceAt: 1 };
  const stale = { ...fresh, stale: true };
  const facts = (...prices: typeof fresh[]) => treasuryFacts({ ...overview, balances: prices.map((price) => ({ ...row, price })) });
  assert.equal(facts(fresh, old).price, old);
  assert.equal(facts(fresh, old, stale).price, stale);
});

test("a fresh keyed quote cannot hide an expired feed or bad timestamp", () => {
  const { overview } = createFixtureData();
  const row = overview.balances.find((b) => b.price)!;
  const now = overview.observedAt;
  const keyed = { ...row.price!, source: "cmc" as const, observedAt: now - 100_000 };
  const expired = { ...row.price!, source: "pyth" as const, observedAt: now - 60_001 };
  const invalid = { ...keyed, sourceAt: now + 1 };
  const facts = (...prices: NonNullable<typeof row.price>[]) =>
    treasuryFacts({ ...overview, balances: prices.map((price) => ({ ...row, price })) }, now);
  assert.equal(facts(keyed, expired).price, expired);
  assert.equal(facts(keyed, expired, invalid).price, invalid);
});
