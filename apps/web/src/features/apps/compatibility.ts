import type { Site } from "./sites.ts";

export const DEVICES = {
  desktop: "Desktop Chrome",
  android: "Android or Seeker",
  browser: "Other browser",
};
export const REQUESTS = {
  payment: "SOL or token payments",
  swap: "Jupiter swap",
  signature: "Sign-in or signature",
  personal: "Personal wallet",
  program: "Lending or liquidity",
  batch: "Several transactions",
};

export type Device = keyof typeof DEVICES;
export type Intent = keyof typeof REQUESTS;
export type Condition = "ok" | "network" | "wallet" | "permission" | "providers";

// A shortcut suggests a question. It never vouches for a site, grants access
// or determines which instructions the independent review will accept.
export function initialIntent(kind: Site["kind"]): Intent {
  return kind === "swap" ? "swap" : kind === "site" ? "payment" : "program";
}

export function initialDevice(agent: string): Device {
  if (/\bAndroid\b/i.test(agent)) return "android";
  if (/\b(?:Edg|OPR|SamsungBrowser)\//.test(agent)) return "browser";
  return /(?:Chrome|Chromium)\//.test(agent) ? "desktop" : "browser";
}

const blocked = {
  signature: "A vault can’t sign in, sign messages or return a transaction signature. Ask whether the site accepts a proposal number and can wait for member votes and execution.",
  personal: "A personal wallet can’t act as the vault. Your member wallet can create proposals in OpenSquadron. Connecting it to a site would share your own account instead.",
  program: "Lending, borrowing, liquidity changes and other programs can’t become proposals here. You can still visit the site without sharing your vault.",
  batch: "A request can contain several payments in one unsigned transaction. Ask for one transaction, with every amount and recipient visible. Each repeated payment counts again.",
};

export function compatibility(device: Device, intent: Intent, mainnet: boolean) {
  if (intent !== "payment" && intent !== "swap") return { route: "blocked", message: blocked[intent] } as const;
  if (!mainnet) return {
    route: "blocked", message: "Website requests require Solana mainnet. This squadron is on Devnet.",
  } as const;
  const route = device === "desktop" ? "companion" : device === "android" ? "android" : "manual";
  const message = intent === "payment"
    ? "One unsigned transaction can carry several SOL or checked token payments. Repeated payments count again."
    : "Only some Jupiter routes work. They need a fixed sell amount and a fresh check of the route, amounts and minimum.";
  return { route, message } as const;
}

/** Local destinations only. No origin, instructions or site-supplied values in navigation. */
export function destinations(multisig: string, index: number) {
  const root = `/s/${encodeURIComponent(multisig)}`;
  return {
    import: `${root}/import?vault=${index}`,
    swap: `${root}/swap?vault=${index}`,
    send: `${root}/send?vault=${index}`,
    proposals: `${root}/proposals`,
  };
}
