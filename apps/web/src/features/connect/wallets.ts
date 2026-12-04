/** Wallet list rules for S01. Pure; tested under `node --test`. */

export interface WalletLike {
  name: string;
  installed: boolean;
}

/** Seed Vault Wallet first (Seeker), then the installed wallets by name, then the rest by name. */
export function orderWallets<T extends WalletLike>(wallets: readonly T[]): T[] {
  const rank = (w: T) => (isSeedVault(w.name) ? 0 : w.installed ? 1 : 2);
  return [...wallets].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

export function isSeedVault(name: string): boolean {
  return /seed\s*vault/i.test(name);
}

/** Where a person without a wallet can get one. Names are the providers' own. */
export const WALLET_SITES: readonly { name: string; url: string }[] = [
  { name: "Phantom", url: "https://phantom.com/download" },
  { name: "Solflare", url: "https://solflare.com/download" },
  { name: "Backpack", url: "https://backpack.app/downloads" },
];

/** The name a wallet row gets in test ids: `s01-wallet-phantom`. */
export function walletSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
}
