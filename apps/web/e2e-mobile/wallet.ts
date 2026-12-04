/**
 * A wallet-standard wallet injected into the page for browser checks. It holds no key: it marks
 * the fee payer's signature slot with recognisable bytes, which the local chain accepts and a real
 * cluster would refuse. `window.__testWallet.reject = true` makes it decline like a closed wallet.
 * `window.__testWallet.received` holds every transaction (base64) the wallet was asked to sign, so
 * a spec can check the exact bytes that reached the wallet.
 */
export interface TestWalletOptions {
  address: string;
  name: string;
}

export function installTestWallet({ address, name }: TestWalletOptions): void {
  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const decode58 = (s: string): Uint8Array => {
    let n = 0n;
    for (const c of s) n = n * 58n + BigInt(ALPHABET.indexOf(c));
    const out = new Uint8Array(32);
    for (let i = 31; i >= 0; i--) {
      out[i] = Number(n & 0xffn);
      n >>= 8n;
    }
    return out;
  };
  const control = ((window as unknown as { __testWallet?: unknown }).__testWallet = { reject: false, signed: 0, received: [] as string[] }) as {
    reject: boolean;
    signed: number;
    received: string[];
  };
  const account = {
    address,
    publicKey: decode58(address),
    chains: ["solana:mainnet", "solana:devnet"],
    features: ["solana:signTransaction"],
    label: name,
  };
  let connected = false;
  const listeners = new Set<(p: unknown) => void>();
  const sign = (tx: Uint8Array): Uint8Array => {
    control.received.push(btoa(String.fromCharCode(...tx)));
    const out = new Uint8Array(tx);
    let i = 0;
    while ((out[i] ?? 0) & 0x80) i++;
    control.signed += 1;
    for (let k = 0; k < 64; k++) out[i + 1 + k] = ((k * 31 + control.signed * 17) % 255) + 1;
    return out;
  };
  const wallet = {
    version: "1.0.0",
    name,
    icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiI+PHBhdGggZD0iTTggMSAxNC4yIDE0LjYgOCAxMSAxLjggMTQuNloiLz48L3N2Zz4=",
    chains: ["solana:mainnet", "solana:devnet"],
    get accounts() {
      return connected ? [account] : [];
    },
    features: {
      "standard:connect": {
        version: "1.0.0",
        connect: async () => {
          connected = true;
          for (const l of listeners) l({ accounts: [account] });
          return { accounts: [account] };
        },
      },
      "standard:disconnect": {
        version: "1.0.0",
        disconnect: async () => {
          connected = false;
          for (const l of listeners) l({ accounts: [] });
        },
      },
      "standard:events": {
        version: "1.0.0",
        on: (_event: string, listener: (p: unknown) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: async (...inputs: { transaction: Uint8Array }[]) => {
          await new Promise((r) => setTimeout(r, 900));
          if (control.reject) throw new Error("User rejected the request.");
          return inputs.map(({ transaction }) => ({ signedTransaction: sign(transaction) }));
        },
      },
    },
  };
  const callback = ({ register }: { register: (w: unknown) => void }) => register(wallet);
  try {
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: callback }));
  } catch {
    /* no listener yet */
  }
  window.addEventListener("wallet-standard:app-ready", (e) => callback((e as CustomEvent).detail));
  window.localStorage.setItem("opensquadron.wallet.v1", JSON.stringify(name));
}
