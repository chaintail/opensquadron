import { sha256Hex, proposalPda, transactionPda } from "@opensquadron/txcheck";
import type { VaultMessage } from "@opensquadron/txcheck";
import { RECIPIENT, TREASURER } from "../../send/check/constants.ts";
import { ENDPOINTS, SLOT, fixture } from "../../swap/e2e/fixture.ts";
import { loadQuote } from "../../swap/quote.ts";
import { prepareReview } from "../../swap/proposal.ts";
import { CLOCK_SYSVAR, createSignEngine } from "../engine.ts";
import { writeClock, writeMultisig, writeProposal, writeVaultTransaction } from "../fixture/accounts.ts";
import { livePayloadDecoder, livePrelude } from "../live.ts";
import { verifySignedTransaction } from "../intent.ts";

const NOW = 1_796_385_600n;
const SQUADS = "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf";

/** Replay the actual proposal builder's compact bytes in a paired, offline Squads account reader. */
export async function storedWorld(key: string, routed = false, reverse = false, approved = false) {
  const f = fixture(routed, key, reverse);
  const { rpc, multisig } = f;
  const quote = await loadQuote(rpc, f.input, f.client);
  const review = await prepareReview(rpc, quote, key);
  const message = review.verified.checked.squads[0]!.innerMessage!;
  const proposal = proposalPda(multisig, 1n), transaction = transactionPda(multisig, 1n);
  const overrides = new Map<string, Uint8Array>([
    [multisig, writeMultisig({ createKey: RECIPIENT, configAuthority: null, threshold: 1, timeLockSec: 0,
      transactionIndex: 1n, staleTransactionIndex: 0n, rentCollector: null, bump: 255, members: [{ key, mask: 7 }] })],
    [proposal, writeProposal({ multisig, transactionIndex: 1n, status: approved ? "approved" : "active", timestamp: NOW - 60n,
      bump: 255, approved: approved ? [key] : [], rejected: [], cancelled: [] })],
    [CLOCK_SYSVAR, writeClock(BigInt(SLOT), NOW)],
  ]);
  function setMessage(next: VaultMessage, bumps: number[] = [], creator = key) {
    overrides.set(transaction, writeVaultTransaction({ multisig, creator, index: 1n, bump: 255, vaultIndex: 0,
      vaultBump: 255, ephemeralSignerBumps: bumps, message: next }));
  }
  setMessage(message);
  const pools = new Map<string, { owner: string; data: Uint8Array }>();
  const base = rpc.readVerified.bind(rpc);
  rpc.readVerified = async (addresses, opts) => {
    const result = await base(addresses, opts);
    addresses.forEach((address, i) => {
      const pool = pools.get(address);
      const data = pool?.data ?? overrides.get(address);
      if (!data) return;
      result.accounts[i] = { address, owner: pool?.owner ?? (address === CLOCK_SYSVAR ? "Sysvar1111111111111111111111111111111111111" : SQUADS),
        lamports: "5000000", dataB64: Buffer.from(data).toString("base64"), slot: SLOT, executable: false };
      result.read.accounts[i] = { address, dataHash: sha256Hex(Uint8Array.from([1, ...data])), slot: SLOT };
    });
    return result;
  };
  rpc.readClock = async () => ({
    clock: { slot: SLOT, epoch: 900, unixTimestamp: Number(NOW) },
    read: { match: true, endpoints: [ENDPOINTS[0]!, ENDPOINTS[1]!], slots: [SLOT, SLOT] },
  });
  const engine = createSignEngine({
    rpc, decode: livePayloadDecoder, prelude: livePrelude(rpc),
    checkBlockhashExpiry: height => rpc.checkBlockhashExpiry(height),
  });
  const sent: string[] = [];
  let received: string | undefined;
  let unsigned: Uint8Array | undefined;
  const prepare = engine.prepare;
  engine.prepare = async (...args) => {
    const prepared = await prepare(...args);
    unsigned = Buffer.from(prepared.txB64, "base64");
    return prepared;
  };
  engine.send = async packet => {
    if (!unsigned) throw new Error("No locally prepared packet.");
    const checked = verifySignedTransaction(unsigned, Buffer.from(packet, "base64"), key);
    if (!checked.ok) throw new Error("Wallet packet did not match.");
    received = checked.signature;
    sent.push(packet);
    return checked.signature;
  };
  engine.decideSignature = async signature => signature === received
    ? { state: "confirmed", status: { signature, slot: SLOT, err: null, confirmationStatus: "confirmed" } }
    : { state: "undecided", message: "The local bank never received these exact bytes." };
  async function read() {
    const read = await engine.read(multisig, "1");
    if (read.kind !== "read") throw new Error("Fixture endpoints differ.");
    return read;
  }
  return { ...f, message, key, engine, read, sent, setMessage, pools, tables: review.vault.tables };
}

/** Two native SOL transfers in one stored proposal. One lamport must not disappear. */
export function paymentMessage(vault: string, repeat = false): VaultMessage {
  const keys = repeat ? [vault, RECIPIENT] : [vault, RECIPIENT, TREASURER];
  const programIdIndex = keys.length;
  const transfer = (to: number, amount: bigint) => {
    const data = new Uint8Array(12);
    data[0] = 2;
    new DataView(data.buffer).setBigUint64(4, amount, true);
    return { programIdIndex, accountIndexes: [0, to], data };
  };
  return {
    numSigners: 1, numWritableSigners: 1, numWritableNonSigners: keys.length - 1,
    accountKeys: [...keys, "11111111111111111111111111111111"], addressTableLookups: [],
    instructions: [transfer(1, 1n), transfer(repeat ? 1 : 2, 2_000_000_000n)],
  };
}
