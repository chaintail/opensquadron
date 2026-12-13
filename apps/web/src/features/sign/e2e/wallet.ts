/**
 * Wallet-standard test wallet for S11 browser checks. Uses an ephemeral Ed25519 keypair kept in
 * Node (via Playwright `exposeFunction`) so real Ed25519 signatures are produced without secret
 * material ever entering the page. `window.__testWallet.reject = true` simulates a closed wallet;
 * `window.__testWallet.bogus = true` stamps non-Ed25519 bytes to test pre-send signature refusal.
 */
import type { Keypair } from "@solana/web3.js";
import { VersionedTransaction } from "@solana/web3.js";
import type { Page } from "@playwright/test";

export interface TestWalletOptions {
  address: string;
  name: string;
}

export interface Ed25519TestWalletOptions {
  name?: string;
  delayMs?: number;
  /** When false, exposes only `solana:signAndSendTransaction` (no `solana:signTransaction`). */
  signTransaction?: boolean;
}

export async function attachTestEd25519Wallet(
  page: Page,
  signer: Keypair,
  options: Ed25519TestWalletOptions = {},
): Promise<void> {
  const address = signer.publicKey.toBase58();
  const name = options.name ?? "Test wallet";
  const delayMs = options.delayMs ?? 900;
  const offerSignOnly = options.signTransaction ?? true;

  await page.exposeFunction("__osqSignTestTx", (txB64: string): string => {
    const tx = VersionedTransaction.deserialize(Buffer.from(txB64, "base64"));
    tx.sign([signer]);
    return Buffer.from(tx.serialize()).toString("base64");
  });

  await page.addInitScript(
    ({ addr, walletName, delay, allowSignOnly }: { addr: string; walletName: string; delay: number; allowSignOnly: boolean }) => {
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
      const toB64 = (bytes: Uint8Array): string => {
        let s = "";
        for (const b of bytes) s += String.fromCharCode(b);
        return btoa(s);
      };
      const fromB64 = (b64: string): Uint8Array => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

      const control = ((window as unknown as { __testWallet?: { reject: boolean; bogus: boolean; signed: number } }).__testWallet = {
        reject: false,
        bogus: false,
        signed: 0,
      });
      const account = {
        address: addr,
        publicKey: decode58(addr),
        chains: ["solana:mainnet", "solana:devnet"],
        features: allowSignOnly ? ["solana:signTransaction"] : ["solana:signAndSendTransaction"],
        label: walletName,
      };
      let connected = false;
      const listeners = new Set<(p: unknown) => void>();
      let selected = account;
      function show(next: typeof account) {
        selected = next;
        for (const listener of listeners) listener({ accounts: [next] });
      }
      const probe = Object.assign(control, {
        prompts: 0, pause: false,
        cycle() {
          const address = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
          show({ ...account, address, publicKey: decode58(address) });
          show(account);
        },
      });

      const stampBogus = (tx: Uint8Array): Uint8Array => {
        const out = new Uint8Array(tx);
        let i = 0;
        while ((out[i] ?? 0) & 0x80) i++;
        for (let k = 0; k < 64; k++) out[i + 1 + k] = 1;
        return out;
      };

      const features: Record<string, unknown> = {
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
      };
      if (allowSignOnly) {
        features["solana:signTransaction"] = {
          version: "1.0.0",
          supportedTransactionVersions: ["legacy", 0],
          signTransaction: async (...inputs: { transaction: Uint8Array }[]) => {
            probe.prompts++;
            if (probe.pause) await new Promise<void>(resolve => addEventListener("release-wallet", () => resolve(), { once: true }));
            if (delay > 0) await new Promise((r) => setTimeout(r, delay));
            if (control.reject) throw new Error("User rejected the request.");
            const hostSign = (window as unknown as { __osqSignTestTx: (b64: string) => Promise<string> }).__osqSignTestTx;
            const out: { signedTransaction: Uint8Array }[] = [];
            for (const { transaction } of inputs) {
              control.signed += 1;
              if (control.bogus) {
                out.push({ signedTransaction: stampBogus(transaction) });
              } else {
                const signedB64 = await hostSign(toB64(transaction));
                out.push({ signedTransaction: fromB64(signedB64) });
              }
            }
            return out;
          },
        };
      } else {
        features["solana:signAndSendTransaction"] = {
          version: "1.0.0",
          supportedTransactionVersions: ["legacy", 0],
          signAndSendTransaction: async () => {
            throw new Error("signAndSendTransaction must never be called");
          },
        };
      }

      const wallet = {
        version: "1.0.0",
        name: walletName,
        icon: "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxNiAxNiI+PHBhdGggZD0iTTggMSAxNC4yIDE0LjYgOCAxMSAxLjggMTQuNloiLz48L3N2Zz4=",
        chains: ["solana:mainnet", "solana:devnet"],
        get accounts() {
          return connected ? [selected] : [];
        },
        features,
      };
      const callback = ({ register }: { register: (w: unknown) => void }) => register(wallet);
      try {
        window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: callback }));
      } catch {
        /* no listener yet */
      }
      window.addEventListener("wallet-standard:app-ready", (e) => callback((e as CustomEvent).detail));
      window.localStorage.setItem("opensquadron.wallet.v1", JSON.stringify(walletName));
    },
    { addr: address, walletName: name, delay: delayMs, allowSignOnly: offerSignOnly },
  );
}
