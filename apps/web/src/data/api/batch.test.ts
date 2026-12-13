import { test } from "node:test";
import assert from "node:assert/strict";
import type { ProposalView, VerifiedRead } from "@opensquadron/contracts";
import { createFixtureData } from "../fixture/index.ts";
import { batchPage, type BatchReview } from "./batch.ts";
import type { DataProvider } from "./provider.ts";

const signal = new AbortController().signal;
const p: ProposalView = { ...createFixtureData().proposals[0]!, kind: "batch", vaultIndex: 7 };
function receipt(address: string) { return { address, dataHash: "a".repeat(64), slot: 110 }; }
const read: VerifiedRead = {
  match: true, endpoints: ["https://a.test", "https://b.test"],
  accounts: [p.multisig, p.pdas.proposal, p.pdas.transaction].map(receipt),
};
p.read = read;
const page: BatchReview = {
  size: 7, executed: 5, first: 6, vaultIndex: 7,
  items: [6, 7].map(ordinal => ({ ordinal, address: "item-" + ordinal, innerMessageB64: "AQ==", actions: [], flags: [] })),
  read: { ...read, accounts: [...read.accounts, receipt("item-6"), receipt("item-7")] },
};

function source(reports: BatchReview[], changed: Partial<ProposalView> = {}): DataProvider {
  return { async read(name, params, context) {
    assert.equal(name, "useProposal");
    assert.deepEqual(params, { multisig: p.multisig, index: p.index });
    for (const report of reports) context.batchReview!.report(report);
    return { ...p, ...changed } as never;
  } };
}

test("an exact batch page checks ordered items, parent and vault without touching a signing path", async () => {
  assert.deepEqual(await batchPage(source([page]), p, 6, signal), page);
  const empty = { ...page, size: 0, executed: 0, first: 1, items: [] };
  assert.deepEqual(await batchPage(source([empty]), p, 1, signal), empty);
  await assert.rejects(batchPage(source([page]), p, 6, AbortSignal.abort()), { name: "AbortError" });
});

test("a missing, shifted, extra or contradictory batch report fails closed", async () => {
  const malformed: Partial<BatchReview>[] = [
    { first: 1 }, { first: 0 }, { size: 4 }, { vaultIndex: 0 }, { executed: 8 }, { executed: -1 },
    { size: 0x1_0000_0000 }, { executed: 0.5 }, { items: [] },
    { items: [...page.items].reverse() }, { items: [page.items[0]!, { ...page.items[0]!, ordinal: 7 }] },
    { read }, { read: { ...page.read, match: false } },
    { read: { ...page.read, accounts: [...page.read.accounts, receipt("item-7")] } },
    { read: { ...page.read, endpoints: ["https://a.test", "https://a.test/rpc"] } },
    { read: { ...page.read, accounts: page.read.accounts.map((row, i) => i ? row : { ...row, dataHash: "f".repeat(64) }) } },
  ];
  for (const patch of malformed) await assert.rejects(batchPage(source([{ ...page, ...patch }]), p, 6, signal));
  await assert.rejects(batchPage(source([]), p, 6, signal));
  await assert.rejects(batchPage(source([page, page]), p, 6, signal));
  for (const first of [0, -1, 3, 1.1, NaN, 2 ** 32, 11]) await assert.rejects(batchPage(source([page]), p, first, signal));
  await assert.rejects(batchPage(source([page], { vaultIndex: 1 }), p, 6, signal));
  await assert.rejects(batchPage(source([page], { stale: !p.stale }), p, 6, signal));
  await assert.rejects(batchPage(source([page]), { ...p, kind: "vault" }, 6, signal));
});
