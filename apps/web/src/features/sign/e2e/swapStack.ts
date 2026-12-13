/** Served only by the signing browser test in place of the default development stack. */
import { transactionPda, proposalPda } from "@opensquadron/txcheck";
import { createFixtureData, createFixtureProvider, FIXTURE_USDC } from "../../../data/fixture/index.ts";
import type { SignStack } from "../stack.ts";
import { paymentMessage, storedWorld } from "./storedWorld.ts";

let current: Promise<SignStack> | undefined;
// React StrictMode remounts the effect. Both consumers must observe the same offline chain.
export function createLocalStack() { return current ??= open(); }

async function open(): Promise<SignStack> {
  const { signer } = (window as unknown as { __opensquadronLocalChain: { signer: string } }).__opensquadronLocalChain;
  const f = await storedWorld(signer);
  const base = await f.read();
  if (!base.swap) throw new Error("Unavailable test route");
  const payment = (window as unknown as { storedPayment?: "pair" | "repeat" }).storedPayment;
  if (payment) f.setMessage(paymentMessage(f.vault, payment === "repeat"));
  const token = (window as unknown as { storedToken?: "existing" | "create" | "changed" | "fee" }).storedToken;
  if (token) {
    const { setTokenPayment } = await import("./tokenWorld.ts");
    const { packet } = await setTokenPayment(f, { create: token === "create",
      arbitraryRecipient: token === "changed", baseRecipient: token === "changed" });
    const change = () => {
      const data = f.pools.get(packet.target)!.data;
      if (token === "fee") data[166] = 2;
      else data[32] = data[32]! ^ 1;
    };
    if (token === "fee") change();
    Object.assign(window, { changeTokenOwner: change });
  }
  const read = payment || token ? await f.read() : base;
  const data = createFixtureData();
  const from = data.snapshot.multisig;
  data.snapshot = base.swap.snapshot;
  data.proposals = [{
    multisig: f.multisig, index: "1", kind: "vault", vaultIndex: 0, status: "active", threshold: 1,
    rejectCutoff: 1, stale: false, statusAt: read.statusAt, creator: signer,
    approved: [], rejected: [], cancelled: [], actions: read.actions, flags: [],
    read: { match: true, accounts: [], endpoints: read.endpoints },
    pdas: { proposal: proposalPda(f.multisig, 1n), transaction: transactionPda(f.multisig, 1n) },
  }];
  data.prices.SOL!.value = "57.88";
  for (const price of Object.values(data.prices)) price.sourceAt = price.observedAt = Date.now();
  for (const pool of data.pools[FIXTURE_USDC]!) pool.observedAt = Date.now();
  function changeRecipient() {
    const next = paymentMessage(f.vault);
    next.accountKeys[2] = signer;
    f.setMessage(next);
  }
  const storedCheck = { sent: f.sent, statusReads: 0, state: f.state, changeRecipient };
  const decide = f.engine.decideSignature!;
  f.engine.decideSignature = (...args) => {
    storedCheck.statusReads++;
    return decide(...args);
  };
  Object.assign(window, { storedCheck });
  return { engine: f.engine, provider: createFixtureProvider(data), relocate: { from, to: f.multisig } };
}
