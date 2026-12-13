/**
 * Self-contained Wallet Standard test double for page.addInitScript. Transfer tests request a real
 * signature from the throwaway Playwright member. Legacy harnesses retain their own marker mode.
 */
export interface FakeWalletOptions {
  address: string;
  name?: string;
  /** When set, signing rejects as a wallet the person closed. */
  refuse?: boolean;
  /** When set, the fee payer's signature slot carries a fixed non-zero mark, as a real wallet's answer does. */
  payerMark?: boolean;
  testSigner?: boolean;
}

export interface WalletControl {
  calls: number;
  responses: number;
  testPayer?: string;
  disconnect: () => Promise<void>;
  cycle: () => void;
  unchanged: () => void;
  next: "accept" | "reject" | "delay" | "unsigned" | "changed" | "corrupt" | "wrongSigner";
  release?: () => void;
}

/** Runs in the page. Self-contained: it is serialised by Playwright. */
export function walletInit(options: FakeWalletOptions): void {
  const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const decode = (text: string): Uint8Array => {
    const bytes: number[] = [];
    for (const ch of text) {
      let carry = ALPHABET.indexOf(ch);
      for (let i = 0; i < bytes.length; i++) {
        carry += (bytes[i] as number) * 58;
        bytes[i] = carry & 0xff;
        carry >>= 8;
      }
      while (carry > 0) {
        bytes.push(carry & 0xff);
        carry >>= 8;
      }
    }
    for (const ch of text) {
      if (ch !== "1") break;
      bytes.push(0);
    }
    return Uint8Array.from(bytes.reverse());
  };
  const publicKey = decode(options.address);
  const chains = ["solana:mainnet", "solana:devnet"];
  const features = ["standard:connect", "standard:events", "solana:signTransaction"];
  const account = { address: options.address, publicKey, chains, features, label: undefined, icon: undefined };
  let selected = account;
  const icon = "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#0E131D"/></svg>');
  const listeners: Record<string, ((p: unknown) => void)[]> = {};
  const wallet = {
    version: "1.0.0",
    name: options.name ?? "Solflare",
    icon,
    chains,
    get accounts() { return connected ? [selected] : []; },
    features: {
      "standard:connect": { version: "1.0.0", connect: async () => { connected = true; return { accounts: [account] }; } },
      "standard:disconnect": { version: "1.0.0", disconnect: async () => { connected = false; (listeners.change ?? []).forEach((l) => l({ accounts: [] })); } },
      "standard:events": { version: "1.0.0", on: (event: string, l: (p: unknown) => void) => { (listeners[event] ??= []).push(l); return () => { listeners[event] = (listeners[event] ?? []).filter((x) => x !== l); }; } },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: async (...inputs: { transaction: Uint8Array }[]) => {
          control.calls++;
          const next = control.next;
          control.next = "accept";
          if (next === "delay") await new Promise<void>(resolve => { control.release = resolve; });
          if (options.refuse || next === "reject") throw new Error("User rejected the request.");
          (window as unknown as { __walletSigned?: number }).__walletSigned = ((window as unknown as { __walletSigned?: number }).__walletSigned ?? 0) + 1;
          if (next === "unsigned" || (!options.payerMark && !options.testSigner)) return inputs.map((i) => ({ signedTransaction: i.transaction }));
          const result = await Promise.all(inputs.map(async ({ transaction }) => {
            let signed = transaction.slice();
            if (options.testSigner) {
              const bridge = window as unknown as { __osqTransferTestSigner(value: string, otherKey: boolean, changed: boolean): Promise<string> };
              const response = await bridge.__osqTransferTestSigner(btoa(String.fromCharCode(...transaction)), next === "wrongSigner", next === "changed");
              signed = Uint8Array.from(atob(response), c => c.charCodeAt(0));
            } else {
              let at = 0;
              while ((signed[at] ?? 0) & 0x80) at++;
              signed.fill(1, at + 1, at + 65);
            }
            if (!options.testSigner && next === "changed") signed[signed.length - 1] = signed[signed.length - 1]! ^ 1;
            if (next === "corrupt") signed[1] = signed[1]! ^ 1;
            return { signedTransaction: signed };
          }));
          control.responses++;
          return result;
        },
      },
    },
  };
  const change = (next: typeof account) => {
    selected = next;
    (listeners.change ?? []).forEach(l => l({ accounts: [selected] }));
  };
  const control: WalletControl = {
    calls: 0, responses: 0, next: "accept", disconnect: wallet.features["standard:disconnect"].disconnect,
    unchanged() { change({ ...account }); },
    cycle() {
      const address = "11111111111111111111111111111111";
      change({ ...account, address, publicKey: decode(address) });
      change(account);
    },
  };
  if (options.testSigner) control.testPayer = options.address;
  (window as unknown as { __sendWallet: WalletControl }).__sendWallet = control;
  let connected = false;
  const register = (api: { register(w: unknown): void }) => api.register(wallet);
  window.addEventListener("wallet-standard:app-ready", ((e: CustomEvent) => register(e.detail)) as EventListener);
  window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: register }));
}
