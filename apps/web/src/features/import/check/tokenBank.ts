/** Teach only the test bank how to unpack the unsigned Token-2022 simulation. */
import type { Page } from "@playwright/test";
import type { AccountInfo, Rpc, SimulationResult } from "@opensquadron/contracts";
import { sha256Hex } from "@opensquadron/txcheck";
import { AccountLayout, TOKEN_2022_PROGRAM_ID, decodeTransferCheckedInstruction } from "@solana/spl-token";
import { TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import type { Bank } from "../../send/dev/bank.ts";
import { tokenData, token2022 } from "./packed.ts";
import type { PackedPayment } from "./packed.ts";

type Read = Awaited<ReturnType<Rpc["readVerified"]>>;
type Row = { owner: string; data: Buffer };
export type TokenState = { disagree?: boolean; after?: (account: AccountInfo) => void; reads: number; simulated: number };

function info(address: string, row: Row, slot: number): AccountInfo {
  return { address, owner: row.owner, lamports: row.data.length === 82 ? "1461600" : "2074080",
    dataB64: Buffer.from(row.data).toString("base64"), executable: false, slot };
}

export function tokenBank(f: PackedPayment) {
  const state: TokenState = { reads: 0, simulated: 0 };
  const verified = (result: Read) => {
    if (result.read.accounts.some(a => f.rows.has(a.address))) {
      state.reads++;
      if (state.disagree) result.read.match = false;
    }
    result.read.accounts.forEach((a, i) => {
      const item = f.rows.get(a.address);
      if (!item) return;
      result.accounts[i] = info(a.address, item, a.slot);
      a.dataHash = sha256Hex(Uint8Array.from([1, ...item.data]));
    });
    return result;
  };

  const simulate = (wire: string, addresses: string[], result: SimulationResult) => {
    if (result.err || !result.accounts || !addresses.includes(f.source)) return result;
    const tx = VersionedTransaction.deserialize(Buffer.from(wire, "base64"));
    if (tx.signatures.some(s => s.some(Boolean))) throw new Error("The bank expects an unsigned inner simulation.");
    const message = TransactionMessage.decompile(tx.message);
    const ix = message.instructions.filter(x => x.programId.equals(TOKEN_2022_PROGRAM_ID));
    if (ix.length !== 1) throw new Error("Expected one checked token instruction.");
    const { data, keys } = decodeTransferCheckedInstruction(ix[0]!, TOKEN_2022_PROGRAM_ID);
    const from = f.rows.get(f.source)!;
    const to = f.rows.get(f.target);
    const source = AccountLayout.decode(from.data);
    if (keys.owner.pubkey.toBase58() !== f.vault || keys.source.pubkey.toBase58() !== f.source ||
        keys.destination.pubkey.toBase58() !== f.target || keys.mint.pubkey.toBase58() !== f.mint ||
        data.decimals !== f.rows.get(f.mint)!.data[44] || data.amount > source.amount)
      throw new Error("Invalid transfer in simulation.");
    const debit = Buffer.from(from.data);
    const credit = to ? Buffer.from(to.data) : tokenData(f.owner, 0n);
    debit.writeBigUInt64LE(source.amount - data.amount, 64);
    credit.writeBigUInt64LE(AccountLayout.decode(credit).amount + data.amount, 64);
    const post = (address: string, data: Buffer) => {
      const account = info(address, { owner: token2022, data }, result.slot);
      state.after?.(account);
      result.accounts![addresses.indexOf(address)] = account;
      return account;
    };
    const created = result.accounts[addresses.indexOf(f.target)];
    post(f.source, debit);
    const recipient = post(f.target, credit);
    if (!to) {
      const payer = result.accounts[addresses.indexOf(f.vault)];
      if (!created || !payer) throw new Error("Missing associated account setup.");
      // The static development bank used its 165-byte rent fixture. Replace
      // that single debit and matching credit with the 170-byte test amount.
      payer.lamports = (BigInt(payer.lamports) + BigInt(created.lamports) - BigInt(recipient.lamports)).toString();
    }
    state.simulated++;
    return result;
  };
  return { state, verified, simulate };
}

export function attachTokens(rpc: Rpc, f: PackedPayment) {
  const tokens = tokenBank(f);
  const verified = rpc.readVerified.bind(rpc);
  const simulate = rpc.simulate.bind(rpc);
  rpc.readVerified = async (...args) => tokens.verified(await verified(...args));
  rpc.simulate = async (wire, opts) => tokens.simulate(wire, opts.accounts ?? [], await simulate(wire, opts));
  return tokens.state;
}

/** Playwright runs the same bank outside the page. No signer or app code is injected into a site. */
export async function installTokenBank(page: Page, f: PackedPayment) {
  const tokens = tokenBank(f);
  await page.exposeFunction("__paymentTokenRead", tokens.verified);
  await page.exposeFunction("__paymentTokenSimulate", tokens.simulate);
  await page.addInitScript(() => {
    const root = window as unknown as {
      __opensquadronBanks?: Map<string, Bank>;
      __paymentTokenRead: (result: Read) => Promise<Read>;
      __paymentTokenSimulate: (wire: string, keys: string[], result: SimulationResult) => Promise<SimulationResult>;
    };
    let banks = root.__opensquadronBanks;
    const installed = new WeakSet<Rpc>();
    function setup() {
      for (const bank of banks?.values() ?? []) {
        const rpc: Rpc = bank.rpc;
        if (installed.has(rpc)) continue;
        installed.add(rpc);
        const read = rpc.readVerified.bind(rpc);
        const simulate = rpc.simulate.bind(rpc);
        rpc.readVerified = async (...args) => root.__paymentTokenRead(await read(...args));
        rpc.simulate = async (wire, opts) => root.__paymentTokenSimulate(wire, opts.accounts ?? [], await simulate(wire, opts));
      }
    }
    Object.defineProperty(root, "__opensquadronBanks", {
      configurable: true, get() { return banks; }, set(value) { banks = value; setup(); },
    });
    setup();
  });
  return tokens.state;
}
