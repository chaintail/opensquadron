/**
 * Wallet-standard injectors for Playwright specs.
 *
 * - `installFixtureWallet`: development-mode wallet with no key material; marks the fee payer's
 *   signature slot with deterministic non-zero bytes accepted by the local sign stack and rejected
 *   by any real validator.
 * - `attachEd25519Wallet`: real Ed25519 signing bridged through Playwright `exposeFunction` so
 *   secret key bytes stay strictly in the Node host process and never enter the browser page.
 */
import type { Keypair } from "@solana/web3.js";
import { VersionedTransaction } from "@solana/web3.js";
import type { Page } from "@playwright/test";

export interface InjectedWalletOptions {
  address: string;
  name: string;
  /** Automatically select this wallet in `opensquadron.wallet.v1` so WalletProvider connects on load. */
  autoConnect?: boolean;
  /** Optional signing latency in ms to make wallet-prompt states observable. */
  delayMs?: number;
}

export interface WalletBridgeState {
  reject: boolean;
  signed: number;
  lastSignedB64: string | null;
}

/**
 * Signs a serialized Solana transaction (legacy or v0) with the given Ed25519 keypair in Node.
 * Verifies the fee payer matches the signer key before signing and returns the base64 signed wire.
 */
export function signTransactionBytes(txB64: string, signer: Keypair): { signedB64: string; signature: string } {
  const raw = Buffer.from(txB64, "base64");
  const tx = VersionedTransaction.deserialize(raw);
  const payer = tx.message.staticAccountKeys[0];
  if (!payer || !payer.equals(signer.publicKey)) {
    throw new Error(`Transaction fee payer ${payer?.toBase58() ?? "missing"} does not match signer ${signer.publicKey.toBase58()}`);
  }
  tx.sign([signer]);
  const sigBytes = tx.signatures[0];
  if (!sigBytes || sigBytes.every((b) => b === 0)) {
    throw new Error("Transaction signature slot is empty after signing");
  }
  return {
    signedB64: Buffer.from(tx.serialize()).toString("base64"),
    signature: encodeBase58(sigBytes),
  };
}

const BASE58_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function encodeBase58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = (n << 8n) + BigInt(b);
  let out = "";
  while (n > 0n) {
    out = BASE58_ALPHABET[Number(n % 58n)]! + out;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b === 0) out = "1" + out;
    else break;
  }
  return out || "1";
}

/**
 * Browser-side wallet-standard registration script for development fixture flows.
 * Passed to `page.addInitScript(installFixtureWallet, options)`.
 */
export function installFixtureWallet(options: InjectedWalletOptions): void {
  const { address, name, autoConnect = true, delayMs = 200 } = options;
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

  const control: WalletBridgeState = { reject: false, signed: 0, lastSignedB64: null };
  (window as unknown as { __e2eWallet?: WalletBridgeState }).__e2eWallet = control;

  const account = {
    address,
    publicKey: decode58(address),
    chains: ["solana:mainnet", "solana:devnet"],
    features: ["solana:signTransaction", "solana:signMessage"],
    label: name,
  };
  let connected = false;
  const listeners = new Set<(payload: unknown) => void>();

  const stampTx = (tx: Uint8Array): Uint8Array => {
    const out = new Uint8Array(tx);
    let i = 0;
    while ((out[i] ?? 0) & 0x80) i++;
    control.signed += 1;
    for (let k = 0; k < 64; k++) out[i + 1 + k] = ((k * 31 + control.signed * 17) % 255) + 1;
    control.lastSignedB64 = toB64(out);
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
          for (const listener of listeners) listener({ accounts: [account] });
          return { accounts: [account] };
        },
      },
      "standard:disconnect": {
        version: "1.0.0",
        disconnect: async () => {
          connected = false;
          for (const listener of listeners) listener({ accounts: [] });
        },
      },
      "standard:events": {
        version: "1.0.0",
        on: (_event: string, listener: (payload: unknown) => void) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: async (...inputs: { transaction: Uint8Array }[]) => {
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
          if (control.reject) throw new Error("User rejected the request.");
          return inputs.map(({ transaction }) => ({ signedTransaction: stampTx(transaction) }));
        },
      },
      "solana:signMessage": {
        version: "1.0.0",
        signMessage: async (...inputs: { message: Uint8Array }[]) => {
          if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
          if (control.reject) throw new Error("User rejected the request.");
          return inputs.map(({ message }) => {
            control.signed += 1;
            const signature = new Uint8Array(64);
            for (let k = 0; k < 64; k++) signature[k] = ((k * 29 + control.signed * 13) % 255) + 1;
            return { signedMessage: message, signature };
          });
        },
      },
    },
  };

  const register = ({ register: add }: { register: (w: unknown) => void }) => add(wallet);
  try {
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
  } catch {
    // Listener may register after init script runs.
  }
  window.addEventListener("wallet-standard:app-ready", (event) => register((event as CustomEvent).detail));
  if (autoConnect) window.localStorage.setItem("opensquadron.wallet.v1", JSON.stringify(name));
}

export interface AttachedEd25519Wallet {
  readonly address: string;
  readonly signedSignatures: string[];
  setReject(reject: boolean): void;
}

/**
 * Attaches a real Ed25519 wallet-standard signer to a Playwright page.
 * The keypair remains inside Node; the browser invokes `__osqHostSignTransaction` with base64 wire
 * bytes and receives back cryptographically signed wire bytes.
 */
export async function attachEd25519Wallet(
  page: Page,
  signer: Keypair,
  options: { name?: string; autoConnect?: boolean; beforeSign?: (unsignedB64: string) => void } = {},
): Promise<AttachedEd25519Wallet> {
  const address = signer.publicKey.toBase58();
  const name = options.name ?? "Injected Signer";
  const autoConnect = options.autoConnect ?? true;
  const signedSignatures: string[] = [];
  let reject = false;

  await page.exposeFunction("__osqHostSignTransaction", (txB64: string): string => {
    if (reject) throw new Error("User rejected the request.");
    // A rehearsal may restrict this disposable signer to a reviewed message. Fail before signing.
    if (options.beforeSign?.(txB64) !== undefined) throw new Error("The wallet check must complete synchronously.");
    const signed = signTransactionBytes(txB64, signer);
    signedSignatures.push(signed.signature);
    return signed.signedB64;
  });

  await page.addInitScript(
    ({ addr, walletName, auto }: { addr: string; walletName: string; auto: boolean }) => {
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

      const account = {
        address: addr,
        publicKey: decode58(addr),
        chains: ["solana:mainnet", "solana:devnet"],
        features: ["solana:signTransaction"],
        label: walletName,
      };
      let connected = false;
      const listeners = new Set<(payload: unknown) => void>();

      const wallet = {
        version: "1.0.0",
        name: walletName,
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
              for (const listener of listeners) listener({ accounts: [account] });
              return { accounts: [account] };
            },
          },
          "standard:disconnect": {
            version: "1.0.0",
            disconnect: async () => {
              connected = false;
              for (const listener of listeners) listener({ accounts: [] });
            },
          },
          "standard:events": {
            version: "1.0.0",
            on: (_event: string, listener: (payload: unknown) => void) => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
          },
          "solana:signTransaction": {
            version: "1.0.0",
            supportedTransactionVersions: ["legacy", 0],
            signTransaction: async (...inputs: { transaction: Uint8Array }[]) => {
              const hostSign = (window as unknown as { __osqHostSignTransaction: (b64: string) => Promise<string> }).__osqHostSignTransaction;
              const results: { signedTransaction: Uint8Array }[] = [];
              for (const { transaction } of inputs) {
                const signedB64 = await hostSign(toB64(transaction));
                results.push({ signedTransaction: fromB64(signedB64) });
              }
              return results;
            },
          },
        },
      };

      const register = ({ register: add }: { register: (w: unknown) => void }) => add(wallet);
      try {
        window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
      } catch {
        // Listener may attach after init script runs.
      }
      window.addEventListener("wallet-standard:app-ready", (event) => register((event as CustomEvent).detail));
      if (auto) window.localStorage.setItem("opensquadron.wallet.v1", JSON.stringify(walletName));
    },
    { addr: address, walletName: name, auto: autoConnect },
  );

  return {
    address,
    signedSignatures,
    setReject(next: boolean) {
      reject = next;
    },
  };
}
