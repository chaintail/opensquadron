/**
 * A wallet-standard wallet injected before the app loads, for the offline checks only. It connects
 * as the given member key and "signs" by returning the bytes it was handed, recording them on
 * `window.__s20Signed` so the check can decode exactly what the wallet was asked to sign. The fixture
 * chain does not check signatures.
 */
import type { Page } from "@playwright/test";

export const TEST_WALLET = "Offline Wallet";

/** `holdSign`: the wallet waits for `window.__s20Release()` before it answers, to render the creating state. */
export async function injectWallet(page: Page, address: string, holdSign = false): Promise<void> {
  await page.addInitScript(({ address, name, holdSign }) => {
    const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let n = 0n;
    for (const c of address) n = n * 58n + BigInt(ALPHABET.indexOf(c));
    const publicKey = new Uint8Array(32);
    for (let i = 31; i >= 0; i--) { publicKey[i] = Number(n & 0xffn); n >>= 8n; }
    const chains = ["solana:mainnet", "solana:devnet"] as const;
    const account = { address, publicKey, chains, features: ["solana:signTransaction"], label: name };
    const listeners: Record<string, ((...a: unknown[]) => void)[]> = {};
    const w = window as unknown as { __s20Signed: string[]; __s20Release?: () => void };
    w.__s20Signed = [];
    let connected = false;
    const wallet = {
      version: "1.0.0", name,
      icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0naHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmcnIHZpZXdCb3g9JzAgMCAxIDEnLz4=",
      chains,
      get accounts() { return connected ? [account] : []; },
      features: {
        "standard:connect": { version: "1.0.0", connect: async () => { connected = true; (listeners.change ?? []).forEach((l) => l({ accounts: [account] })); return { accounts: [account] }; } },
        "standard:disconnect": { version: "1.0.0", disconnect: async () => { connected = false; } },
        "standard:events": { version: "1.0.0", on: (event: string, l: (...a: unknown[]) => void) => { (listeners[event] ??= []).push(l); return () => { listeners[event] = (listeners[event] ?? []).filter((x) => x !== l); }; } },
        "solana:signTransaction": {
          version: "1.0.0", supportedTransactionVersions: ["legacy", 0],
          signTransaction: async (...inputs: { transaction: Uint8Array }[]) => {
            if (holdSign) await new Promise<void>((r) => { w.__s20Release = r; });
            return inputs.map(({ transaction }) => {
            let s = "";
            for (const b of transaction) s += String.fromCharCode(b);
            w.__s20Signed.push(btoa(s));
            return { signedTransaction: transaction };
            });
          },
        },
      },
    };
    const register = (api: { register: (w: unknown) => void }) => api.register(wallet);
    window.addEventListener("wallet-standard:app-ready", (e) => register((e as CustomEvent).detail));
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
    window.localStorage.setItem("opensquadron.wallet.v1", JSON.stringify(name));
  }, { address, name: TEST_WALLET, holdSign });
}
