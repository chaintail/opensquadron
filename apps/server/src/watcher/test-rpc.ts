/** Test-only account reader. Every account byte comes from the local LiteSVM, never a cluster. */
import { createHash } from "node:crypto";
import { PublicKey } from "@solana/web3.js";
import type { AccountInfo, Address, Rpc } from "@opensquadron/contracts";
import type { Svm } from "@opensquadron/testkit";

export function localRpc(svm: Svm): Rpc {
  const get = (address: Address): AccountInfo | null => {
    const account = svm.getAccount(new PublicKey(address));
    return account ? { address, owner: account.owner.toBase58(), lamports: account.lamports.toString(),
      executable: account.executable, dataB64: account.data.toString("base64"), slot: Number(svm.getClock().slot) } : null;
  };
  const forbidden = async (): Promise<never> => { throw new Error("Read-only local RPC"); };
  return {
    endpoint: "https://local-a.test",
    async getAccount(address) { return get(address); },
    async getAccounts(addresses) { return addresses.map(get); },
    // Force the reader's index/PDA walk, which needs no list of fabricated accounts.
    getProgramAccounts: forbidden,
    async readVerified(addresses) {
      const accounts = addresses.map(get);
      return { accounts, read: { match: true, endpoints: ["https://local-a.test", "https://local-b.test"],
        accounts: accounts.map((account, i) => ({ address: addresses[i]!, slot: Number(svm.getClock().slot),
          dataHash: createHash("sha256").update(Buffer.from([account ? 1 : 0])).update(account ? Buffer.from(account.dataB64, "base64") : Buffer.alloc(0)).digest("hex") })) } };
    },
    getLatestBlockhash: forbidden, simulate: forbidden, send: forbidden, getSignatureStatuses: forbidden,
  };
}
