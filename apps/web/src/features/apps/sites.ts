import { vaultPda } from "@opensquadron/txcheck";
import type { SquadronSnapshot } from "@opensquadron/contracts";

export interface Site {
  name: string;
  origin: string;
  kind: "swap" | "lending" | "liquidity" | "site";
  detail: string;
}

export const SITES: readonly Site[] = [
  { name: "Jupiter", origin: "https://jup.ag", kind: "swap", detail: "Swap tokens" },
  { name: "Kamino", origin: "https://kamino.com", kind: "lending", detail: "Explore lending" },
  { name: "Orca", origin: "https://www.orca.so", kind: "liquidity", detail: "Explore liquidity" },
];

/** Review a public HTTPS origin, never forward query strings, fragments or login information. */
export function parseSite(value: string): Site | null {
  const text = value.trim();
  if (text.length > 270 || !/^(?:https:\/\/)?[a-z0-9.-]+\/?$/i.test(text)) return null;
  try {
    const url = new URL(/^https:/i.test(text) ? text : "https://" + text);
    const host = url.hostname;
    if (host === "app.opensquadron.com" || host.length > 253 || !/\.[a-z][a-z0-9-]+$/.test(host) ||
        host.split(".").some((part) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))) return null;
    return SITES.find((site) => site.origin === url.origin) ??
      { name: host, origin: url.origin, kind: "site", detail: "Custom site" };
  } catch { return null; }
}

export type Vault = SquadronSnapshot["vaults"][number];
export function validVault(multisig: string, vaults: readonly Vault[], selected: Vault): boolean {
  try {
    return Number.isInteger(selected.index) && selected.index >= 0 && selected.index <= 255 &&
      vaults.some((v) => v.index === selected.index && v.address === selected.address) &&
      vaults.filter((v) => v.index === selected.index || v.address === selected.address).length === 1 &&
      vaultPda(multisig, selected.index) === selected.address;
  } catch { return false; }
}
export const labelOf = (vault: Vault) => vault.name?.trim() || `Vault ${vault.index}`;
export const originLabel = (origin: string) => origin.slice("https://".length);
