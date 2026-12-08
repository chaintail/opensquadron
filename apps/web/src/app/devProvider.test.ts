import { test } from "node:test";
import assert from "node:assert/strict";
import { FIXTURE_MULTISIG } from "../data/fixture/data.ts";
import { FixtureDataError } from "../data/fixture/index.ts";
import { createLocalStack } from "../features/sign/fixture/stack.ts";
import type { SignStack } from "../features/sign/stack.ts";
import { createDevProvider } from "./devProvider.ts";

const context = () => ({ signal: new AbortController().signal });
const OTHER = "11111111111111111111111111111111";

test("the header's reads of the squadron the sign page moved follow the sign stack's source", async () => {
  const stack = createLocalStack();
  assert.ok(stack.relocate && stack.provider);
  const moved = stack.relocate.to;
  assert.notEqual(moved, FIXTURE_MULTISIG);
  const dev = createDevProvider(async () => stack);

  // What the shell reads for its squadron button: the snapshot (member count line) and the proposals.
  const snap = await dev.read("useSquadron", { multisig: moved }, context());
  const page = await stack.provider.read("useSquadron", { multisig: moved }, context());
  assert.deepEqual(snap, page);
  assert.equal(snap.multisig, moved);
  assert.ok(snap.members.filter((m) => m.vote).length > 0, "the member count line has voters to count");
  assert.ok(snap.threshold > 0);
  const proposals = await dev.read("useProposals", { multisig: moved }, context());
  assert.ok(proposals.length > 0);
  assert.ok(proposals.every((p) => p.multisig === moved));
});

test("the recorded squadron stays with the offline data set and never loads the sign stack", async () => {
  let loads = 0;
  const dev = createDevProvider(async () => {
    loads += 1;
    return createLocalStack();
  });
  const snap = await dev.read("useSquadron", { multisig: FIXTURE_MULTISIG }, context());
  assert.equal(snap.multisig, FIXTURE_MULTISIG);
  assert.equal(loads, 0);
});

test("an address the sign stack does not hold is still not found", async () => {
  const dev = createDevProvider(async (): Promise<SignStack> => createLocalStack());
  await assert.rejects(dev.read("useSquadron", { multisig: OTHER }, context()), (e: unknown) => e instanceof FixtureDataError && e.code === "NOT_FOUND");
});
