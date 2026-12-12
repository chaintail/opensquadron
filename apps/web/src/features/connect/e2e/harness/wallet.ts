/**
 * Node side of the screen specs: a wallet-standard wallet to inject into the page before it loads.
 * `window.__wallets[name]` is set by a spec to `approve`, `refuse` or `hang` before a connect.
 */

/** The key the test wallet signs with: bytes 1 to 32. Its base58 form is `YOUR_KEY_58`. */
export const WALLET_BYTES = Array.from({ length: 32 }, (_, i) => i + 1);

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function base58(bytes: readonly number[]): string {
  const digits: number[] = [];
  for (const byte of bytes) {
    let carry = byte;
    for (let i = 0; i < digits.length; i++) {
      carry += (digits[i] as number) << 8;
      digits[i] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    digits.push(0);
  }
  return digits.reverse().map((d) => ALPHABET[d]).join("");
}

export const WALLET_KEY = base58(WALLET_BYTES);

const NEXT_BYTES = WALLET_BYTES.map((b) => b + 32);
export const NEXT_KEY = base58(NEXT_BYTES);

declare global {
  interface Window { __changeKey: Record<string, () => void>; __cycleAccount: Record<string, () => void> }
}

/** A script for `page.addInitScript`: registers one wallet-standard wallet per name. */
export function walletScript(names: readonly string[], messageKey?: readonly number[]): string {
  return `(() => {
    const bytes = new Uint8Array(${JSON.stringify(messageKey ?? WALLET_BYTES)});
    const address = ${JSON.stringify(messageKey ? base58(messageKey) : WALLET_KEY)};
    const supportsMessages = ${Boolean(messageKey)};
    const icon = "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#434957"/><path d="M8 22 16 8l8 14-8-4Z" fill="#FBFAF6"/></svg>');
    window.__wallets = {};
    window.__changeKey = {};
    window.__cycleAccount = {};
    const make = (name, index) => {
      window.__wallets[name] = "approve";
      let listeners = [];
      let connected = false;
      let account = {
        address: index ? ${JSON.stringify(NEXT_KEY)} : address,
        publicKey: index ? new Uint8Array(${JSON.stringify(NEXT_BYTES)}) : bytes,
        chains: ["solana:mainnet"], features: ["solana:signTransaction", ...(supportsMessages ? ["solana:signMessage"] : [])], label: name,
      };
      window.__cycleAccount[name] = () => {
        // A disconnect signal followed by the original account, before the
        // adapter updates its public key or a component gets another render.
        listeners.forEach((f) => f({ accounts: [] }));
        listeners.forEach((f) => f({ accounts: [account] }));
      };
      window.__changeKey[name] = () => {
        account = { ...account, address: ${JSON.stringify(NEXT_KEY)}, publicKey: new Uint8Array(${JSON.stringify(NEXT_BYTES)}) };
        listeners.forEach((f) => f({ accounts: [account] }));
      };
      return {
        version: "1.0.0", name, icon, chains: ["solana:mainnet"],
        get accounts() { return connected ? [account] : []; },
        features: {
          "standard:connect": { version: "1.0.0", connect: async () => {
            const mode = window.__wallets[name];
            if (mode === "hang") await new Promise(() => {});
            if (mode === "refuse") throw new Error("User rejected the request.");
            connected = true;
            return { accounts: [account] };
          } },
          "standard:disconnect": { version: "1.0.0", disconnect: async () => { connected = false; listeners.forEach((f) => f({ accounts: [] })); } },
          "standard:events": { version: "1.0.0", on: (event, f) => { listeners.push(f); return () => { listeners = listeners.filter((x) => x !== f); }; } },
          "solana:signTransaction": { version: "1.0.0", supportedTransactionVersions: ["legacy", 0], signTransaction: async () => { throw new Error("not used"); } },
          ...(supportsMessages ? { "solana:signMessage": { version: "1.0.0", signMessage: async (...inputs) =>
            Promise.all(inputs.map(async ({ message }) => ({ signedMessage: message, signature: new Uint8Array(await window.__memberProof(Array.from(message))) })))
          } } : {}),
        },
      };
    };
    const wallets = ${JSON.stringify(names)}.map(make);
    const register = (api) => { for (const w of wallets) api.register(w); };
    window.addEventListener("wallet-standard:app-ready", (e) => register(e.detail));
    window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
  })();`;
}
