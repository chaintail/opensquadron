import type {
  AccountInfo, Address, ReadOptions, Rpc, Sig, SignatureHistoryOptions, TransactionReadOptions, VerifiedRead,
} from "@opensquadron/contracts";
import { SolanaRpc } from "@opensquadron/solana";
import { LiveDataError } from "./errors.ts";

export const bytes = (b64: string) => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

function sameHost(endpoints: readonly [string, string]): boolean {
  try {
    return new URL(endpoints[0]).hostname === new URL(endpoints[1]).hostname;
  } catch {
    return endpoints[0] === endpoints[1];
  }
}

/** The native client splits a single logical read using each endpoint's own account limit.
 * Adapters without that guarantee keep the conservative ten-address ceiling. */
export function verifiedAddressLimit(rpc: Rpc): 10 | 100 {
  return rpc instanceof SolanaRpc ? 100 : 10;
}

/** Validate the receipt as well as the payload. Never release mismatched account bytes. */
export async function verified(rpc: Rpc, addresses: Address[], options: ReadOptions = {}): Promise<{ accounts: (AccountInfo | null)[]; read?: VerifiedRead }> {
  if (addresses.length === 0) return { accounts: [], read: undefined };
  const limit = verifiedAddressLimit(rpc);
  if (addresses.length > limit) {
    const accounts: (AccountInfo | null)[] = [];
    let read: VerifiedRead | undefined;
    for (let offset = 0; offset < addresses.length; offset += limit) {
      const part = await verified(rpc, addresses.slice(offset, offset + limit), options);
      if (read && read.endpoints.join("\n") !== part.read!.endpoints.join("\n")) {
        throw new LiveDataError("ENDPOINT_MISMATCH", "Verification endpoints changed during the read");
      }
      accounts.push(...part.accounts);
      read = { match: true, endpoints: part.read!.endpoints, accounts: [...(read?.accounts ?? []), ...part.read!.accounts] };
    }
    return { accounts, read };
  }
  const result = await rpc.readVerified(addresses, options);
  const { read, accounts } = result;
  if (!read.match || new URL(read.endpoints[0]).hostname === new URL(read.endpoints[1]).hostname) {
    throw new LiveDataError("ENDPOINT_MISMATCH", "Stop: independent RPC endpoints did not match");
  }
  if (accounts.length !== addresses.length) throw new LiveDataError("INVALID_DATA", "Verified account count differs");
  await Promise.all(accounts.map(async (info, index) => {
    if (info && (info.address !== addresses[index] || info.slot < (options.minContextSlot ?? 0))) {
      throw new LiveDataError("INVALID_DATA", "Verified account address or context differs");
    }
    // The receipt hashes an existence tag (1 present, 0 absent) followed by the data (packages/solana).
    const data = bytes(info?.dataB64 ?? ""), tagged = new Uint8Array(data.length + 1);
    tagged[0] = info ? 1 : 0; tagged.set(data, 1);
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", tagged))]
      .map(b => b.toString(16).padStart(2, "0")).join("");
    if (!read.accounts.some(a => a.address === addresses[index] && a.dataHash === hash && (info ? a.slot === info.slot : true))) {
      throw new LiveDataError("INVALID_DATA", "Verified account receipt differs");
    }
  }));
  return result;
}

/** Query results discover addresses only. All account payloads are re-read and compared. */
export function verifiedRpc(rpc: Rpc, signal: AbortSignal, listingRpc: Rpc = rpc): Rpc {
  const check = () => signal.throwIfAborted();
  return {
    endpoint: rpc.endpoint,
    async getAccount(address, options) { check(); return (await verified(rpc, [address], options)).accounts[0] ?? null; },
    async getAccounts(addresses, options) { check(); return (await verified(rpc, addresses, options)).accounts; },
    async readVerified(addresses, options) {
      check();
      if (!addresses.length) throw new LiveDataError("INVALID_DATA", "Verification requires accounts");
      const result = await verified(rpc, addresses, options);
      return { accounts: result.accounts, read: result.read! };
    },
    async getProgramAccounts(program, filters, options) {
      check();
      const discovered = await listingRpc.getProgramAccounts(program, filters, options);
      if (!discovered.length) return [];
      const result = await verified(rpc, discovered.map(a => a.address), options);
      return result.accounts.filter((a): a is AccountInfo => a !== null);
    },
    getLatestBlockhash: options => { check(); return rpc.getLatestBlockhash(options); },
    simulate: () => { throw new LiveDataError("UNAVAILABLE", "Data reads do not simulate transactions"); },
    send: () => { throw new LiveDataError("UNAVAILABLE", "Data reads do not send transactions"); },
    getSignatureStatuses: signatures => { check(); return rpc.getSignatureStatuses(signatures); },
    ...(rpc.getSignaturesForAddressVerified ? {
      async getSignaturesForAddressVerified(address: Address, options?: SignatureHistoryOptions) {
        check();
        const result = await rpc.getSignaturesForAddressVerified!(address, options);
        if (!result.read.match || sameHost(result.read.endpoints)) {
          return { signatures: [], read: { ...result.read, match: false } };
        }
        return result;
      },
    } : {}),
    ...(rpc.getTransactionVerified ? {
      async getTransactionVerified(signature: Sig, options?: TransactionReadOptions) {
        check();
        const result = await rpc.getTransactionVerified!(signature, options);
        if (!result.read.match || sameHost(result.read.endpoints)) {
          return { transaction: null, read: { ...result.read, match: false } };
        }
        return result;
      },
    } : {}),
  };
}
