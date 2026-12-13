/** External proposals are serialized with the SDK. The wallet sheet must use
 * those bytes even if the local read projection has no permission details. */
import { PublicKey } from "@solana/web3.js";
import * as squads from "@sqds/multisig";
import { multisigPda, transactionPda, proposalPda, vaultPda } from "@opensquadron/txcheck";
import { createFixtureData, createFixtureProvider } from "../../../data/fixture/index.ts";
import { rememberAgent } from "../../../data/live/agentAuthority.ts";
import { RECIPIENT, TREASURER } from "../../send/check/constants.ts";
import { LocalChain, LOCAL_ENDPOINTS } from "../fixture/chain.ts";
import { createSignEngine } from "../engine.ts";
import { livePayloadDecoder } from "../live.ts";
import type { SignStack } from "../stack.ts";

type TestPage = {
  __opensquadronLocalChain: { signer: string };
  accessChange: "member" | "spend" | "revoke";
  accessApproved: boolean;
};
let current: SignStack | undefined;
export function createLocalStack(): SignStack {
  if (current) return current;
  const { __opensquadronLocalChain: { signer }, accessChange: change, accessApproved: approved } = window as unknown as TestPage;
  const data = createFixtureData(), from = data.snapshot.multisig;
  const multisig = multisigPda(RECIPIENT);
  const target = new PublicKey(TREASURER);
  data.snapshot = {
    multisig, createKey: RECIPIENT, configAuthority: null, threshold: 1, timeLockSec: 0, slot: 381_245_117,
    transactionIndex: "1", staleTransactionIndex: "0", rentCollector: null, spendingLimits: [],
    vaults: [{ index: 0, address: vaultPda(multisig, 0) }],
    members: [{ key: signer, kind: "human", initiate: true, vote: true, execute: true }],
  };
  if (change !== "member") {
    data.snapshot.members.push({ key: TREASURER, kind: "agent", initiate: true, vote: false, execute: false });
  }
  const action: squads.generated.ConfigAction = change === "member"
    ? { __kind: "AddMember", newMember: { key: target, permissions: { mask: 7 } } }
    : change === "revoke" ? { __kind: "RemoveMember", oldMember: target }
    : { __kind: "AddSpendingLimit", createKey: new PublicKey(RECIPIENT), vaultIndex: 0, mint: PublicKey.default,
      amount: 500_000_000n as never, period: squads.types.Period.Day, members: [target], destinations: [] };
  const [account] = squads.accounts.ConfigTransaction.fromArgs({
    multisig: new PublicKey(multisig), creator: new PublicKey(signer), index: 1n as never, bump: 255, actions: [action],
  }).serialize();
  data.proposals = [{
    multisig, index: "1", kind: "config", status: approved ? "approved" : "active", threshold: 1,
    rejectCutoff: 1, stale: false, statusAt: Date.now() - 60_000, creator: signer,
    approved: approved ? [signer] : [], rejected: [], cancelled: [], actions: [], flags: [],
    read: { match: true, accounts: [], endpoints: LOCAL_ENDPOINTS },
    pdas: { proposal: proposalPda(multisig, 1n), transaction: transactionPda(multisig, 1n) },
  }];
  const rpc = new LocalChain({ snapshot: data.snapshot, proposals: data.proposals, startAt: Date.now(),
    storedConfigs: new Map([["1", Uint8Array.from(account)]]) });
  const engine = createSignEngine({ rpc, decode: livePayloadDecoder, readers: rpc.readers() });
  const observed = { sends: 0, register() {
    rememberAgent({ network: "mainnet-beta", multisig, origin: location.origin }, TREASURER);
  } };
  const send = engine.send;
  engine.send = packet => { observed.sends++; return send(packet); };
  Object.assign(window, { accessFixture: observed });
  return current = { engine, provider: createFixtureProvider(data), relocate: { from, to: multisig } };
}
