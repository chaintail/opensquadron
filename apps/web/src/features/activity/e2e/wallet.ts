/** A Wallet Standard test wallet. Only the isolated Playwright process holds the throwaway key. */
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
  const control = {
    reject: false, signed: 0, corrupt: false, prompts: 0, cycles: 0, pause: false,
    release: () => {},
    cycle(other: string) {
      control.cycles++;
      const owner = account;
      account = { ...owner, address: other, publicKey: decode58(other) };
      for (const l of listeners) l({ accounts: [account] });
      account = owner;
      for (const l of listeners) l({ accounts: [account] });
    },
  };
  Object.assign(window, { __testWallet: control });
  let account = {
    address,
    publicKey: decode58(address),
    chains: ["solana:mainnet", "solana:devnet"],
    features: ["solana:signTransaction"],
    label: name,
  };
  let connected = false;
  const listeners = new Set<(p: unknown) => void>();
  const sign = async (tx: Uint8Array): Promise<Uint8Array> => {
    const host = window as unknown as { __osqReclaimTestSigner(bytes: string): Promise<string> };
    const result = await host.__osqReclaimTestSigner(btoa(String.fromCharCode(...tx)));
    const out = Uint8Array.from(atob(result), c => c.charCodeAt(0));
    control.signed += 1;
    if (control.pause) await new Promise<void>(resolve => { control.release = resolve; });
    if (control.corrupt) out[1] = out[1]! ^ 1;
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
          control.prompts += 1;
          await new Promise((r) => setTimeout(r, 900));
          if (control.reject) throw new Error("User rejected the request.");
          return Promise.all(inputs.map(async ({ transaction }) => ({ signedTransaction: await sign(transaction) })));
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
