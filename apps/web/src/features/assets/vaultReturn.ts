import { useState } from "react";

type Page = "osOverviewVault" | "osBookVault";
type Vault = { index: number; address: string };
type Choice = "all" | number;
type Pin = { scope: string; choice: Choice; address?: string };
type Entry = Pick<History, "state" | "replaceState">;

// Only an opaque handle goes into the router's entry. The context (including the
// wallet) and expected vault stay in this document, never in a URL or storage.
const pins = new Map<string, Pin>();

/** undefined means a new visit. null means a prior choice needs confirmation.
 * Recheck identity, network, treasury and the currently tracked address on every read. */
export function vaultReturn(entry: Entry, page: Page, scope: string, vaults: readonly Vault[]) {
  const key: unknown = entry.state?.[page];
  const pin = typeof key === "string" ? pins.get(key) : undefined;
  const selected = key === undefined ? undefined
    : !pin || pin.scope !== scope ? null
    : pin.choice === "all" || vaults.some(v => v.index === pin.choice && v.address === pin.address)
      ? pin.choice : null;

  function remember(choice: Choice): boolean {
    const vault = vaults.find(v => v.index === choice);
    if (choice !== "all" && (!vault || !Number.isInteger(choice) || choice < 0 || choice > 255)) return false;
    try {
      const id = crypto.randomUUID();
      entry.replaceState({ ...entry.state, [page]: id }, "");
      pins.set(id, { scope, choice, ...(vault && { address: vault.address }) });
      // Forgotten and evicted entries require a new choice, just like a removed vault.
      if (pins.size > 128) pins.delete(pins.keys().next().value!);
      return true;
    } catch {
      return false;
    }
  }
  return { selected, remember };
}

export function useVaultReturn(page: Page, scope: string, vaults: readonly Vault[]) {
  const pin = vaultReturn(window.history, page, scope, vaults);
  // replaceState alone doesn't notify React. Re-evaluate even after a failed write.
  const [last, setLast] = useState({ saved: true });
  return {
    selected: last.saved ? pin.selected : null,
    choose(value: Choice) {
      const saved = pin.remember(value);
      setLast({ saved });
      return saved;
    },
  };
}
