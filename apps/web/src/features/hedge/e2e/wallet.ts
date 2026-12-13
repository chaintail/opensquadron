/** Isolated fixtures only. The temporary Ed25519 key never enters the browser. */
import { Keypair, VersionedTransaction } from "@solana/web3.js";
import type { Page } from "@playwright/test";

export const TEST_WALLET = "Offline Wallet";

/** `holdSign`: the wallet waits for `window.__s20Release()` before it answers, to render the creating state. */
export async function injectWallet(page: Page, address: string, holdSign = false): Promise<void> {
  const payer = Keypair.generate();
  await page.exposeFunction("__signPerp", (wire: string) => {
    const tx = VersionedTransaction.deserialize(Buffer.from(wire, "base64"));
    tx.sign([payer]);
    return Buffer.from(tx.serialize()).toString("base64");
  });
  await page.addInitScript(({ address, replace, name, holdSign }) => {
    Object.assign(window, { __s20Member: { address, replace } });
    const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    const bytes = (key: string) => {
      let n = 0n;
      for (const c of key) n = n * 58n + BigInt(ALPHABET.indexOf(c));
      const publicKey = new Uint8Array(32);
      for (let i = 31; i >= 0; i--) { publicKey[i] = Number(n & 0xffn); n >>= 8n; }
      return publicKey;
    };
    const publicKey = bytes(address);
    const chains = ["solana:mainnet", "solana:devnet"] as const;
    const account = { address, publicKey, chains, features: ["solana:signTransaction"], label: name };
    const listeners: Record<string, ((...a: unknown[]) => void)[]> = {};
    const w = window as unknown as { __s20Signed: string[]; __signPerp: (data: string) => Promise<string>; __s20Corrupt?: boolean; __s20Release?: () => void };
    w.__s20Signed = [];
    let connected = false;
    let selected = account;
    const change = (next: typeof account) => {
      selected = next;
      (listeners.change ?? []).forEach(listener => listener({ accounts: [next] }));
    };
    const probe = { prompts: 0, cycle() { change({ ...account, address: replace, publicKey: bytes(replace) }); change(account); } };
    Object.assign(window, { __s20Probe: probe });
    const wallet = {
      version: "1.0.0", name,
      icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0naHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmcnIHZpZXdCb3g9JzAgMCAxIDEnLz4=",
      chains,
      get accounts() { return connected ? [selected] : []; },
      features: {
        "standard:connect": { version: "1.0.0", connect: async () => { connected = true; (listeners.change ?? []).forEach((l) => l({ accounts: [account] })); return { accounts: [account] }; } },
        "standard:disconnect": { version: "1.0.0", disconnect: async () => { connected = false; } },
        "standard:events": { version: "1.0.0", on: (event: string, l: (...a: unknown[]) => void) => { (listeners[event] ??= []).push(l); return () => { listeners[event] = (listeners[event] ?? []).filter((x) => x !== l); }; } },
        "solana:signTransaction": {
          version: "1.0.0", supportedTransactionVersions: ["legacy", 0],
          signTransaction: async (...inputs: { transaction: Uint8Array }[]) => {
            probe.prompts++;
            if (holdSign) await new Promise<void>((r) => { w.__s20Release = r; });
            return Promise.all(inputs.map(async ({ transaction }) => {
              const data = btoa(String.fromCharCode(...transaction));
              w.__s20Signed.push(data);
              const signature = await w.__signPerp(data);
              const signedTransaction = Uint8Array.from(atob(signature), c => c.charCodeAt(0));
              if (w.__s20Corrupt) signedTransaction[1] = signedTransaction[1]! ^ 1;
              return { signedTransaction };
            }));
          },
        },
      },
    };
    const register = (api: { register: (w: unknown) => void }) => api.register(wallet);
    window.addEventListener("wallet-standard:app-ready", (e) => register((e as CustomEvent).detail));
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
    window.localStorage.setItem("opensquadron.wallet.v1", JSON.stringify(name));
  }, { address: payer.publicKey.toBase58(), replace: address, name: TEST_WALLET, holdSign });
}
