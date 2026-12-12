/**
 * Settings: network, server, the two RPC endpoints and the explorer.
 *
 * Two endpoints serve two jobs.
 * - Signing path: every account a person signs against is read from both endpoints of the pair and
 *   compared byte for byte. The hosted default pair is the server's `/v1/rpc` proxy as primary and
 *   the measured browser-accessible public endpoint (`solana-rpc.publicnode.com` on mainnet-beta).
 *   Devnet uses its public RPC and needs an independent configured endpoint. In local development with no build-time
 *   `VITE_SERVER_URL`, the primary falls back to the network's public RPC and a second independent
 *   endpoint must be configured before verified reads run. The two must pass the check the signing
 *   read applies (`checkEndpointPair` in `@opensquadron/solana`): HTTPS unless on this machine, and
 *   two different registrable domains, so two subdomains or two ports of one operator are refused
 *   here rather than at signing time.
 * - Read path: valuations and lists read through the primary endpoint (the user's RPC when set,
 *   otherwise the server proxy, otherwise the public endpoint). A multisig keeps working with only
 *   an RPC URL.
 *
 * Pure; storage is passed in. Tested under `node --test`.
 */
import { checkEndpointPair } from "@opensquadron/solana";

export type Network = "mainnet-beta" | "devnet";
export type Explorer = "solscan" | "solana-explorer" | "solanafm";

/** The palette: the system setting (the default), or day or night whatever the system says. */
export type Theme = "system" | "day" | "night";

export interface Settings {
  version: 1;
  network: Network;
  /** Origin of an OpenSquadron server, for example `https://api.example.org`. Empty when none. */
  serverUrl: string;
  /** User-set primary RPC. Null means the server's `/v1/rpc` proxy when hosted, else the public endpoint. */
  rpcPrimary: string | null;
  /** User-set second endpoint of the pair. Null means the browser-accessible public secondary when hosted. */
  rpcSecondary: string | null;
  explorer: Explorer;
  /** Appearance (More, then Appearance; the theme button on desktop). Absent means "system". */
  theme?: Theme;
}

export interface SettingsEnv {
  /** Server origin built into this deployment; empty for a build with no server. */
  serverUrl: string;
}

export const NETWORKS: readonly Network[] = ["mainnet-beta", "devnet"];
export const EXPLORERS: readonly Explorer[] = ["solscan", "solana-explorer", "solanafm"];
export const THEMES: readonly Theme[] = ["system", "day", "night"];

export const PUBLIC_RPC: Readonly<Record<Network, string>> = {
  "mainnet-beta": "https://api.mainnet-beta.solana.com",
  devnet: "https://api.devnet.solana.com",
};

/**
 * Browser-accessible public secondary endpoints paired with `/v1/rpc` on hosted builds.
 * Measured with browser `Origin` headers: `solana-rpc.publicnode.com` accepts direct reads on
 * mainnet-beta (`getMultipleAccounts` <= 10, `getSlot`, `getSignaturesForAddress`, `getTransaction`)
 * while refusing indexed listings (`getProgramAccounts`, `getTokenAccountsByOwner`); `api.devnet.solana.com`
 * accepts browser reads on devnet.
 */
export const SECONDARY_PUBLIC_RPC: Readonly<Record<Network, string>> = {
  "mainnet-beta": "https://solana-rpc.publicnode.com",
  devnet: "https://api.devnet.solana.com",
};

export const STORAGE_KEY = "opensquadron.settings.v1";

export function defaultSettings(env: SettingsEnv): Settings {
  const server = normalizeOrigin(env.serverUrl);
  return {
    version: 1,
    network: "mainnet-beta",
    serverUrl: server ?? "",
    rpcPrimary: null,
    rpcSecondary: null,
    explorer: "solscan",
  };
}

function isLocalHost(host: string): boolean {
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

function browserOrigin(): string {
  const origin = typeof globalThis.location?.origin === "string" ? globalThis.location.origin : "";
  return /^https?:\/\//.test(origin) ? origin : "";
}

/**
 * An absolute URL with https, or http on this machine; when `baseOrigin` (or a browser origin) is
 * present, a root-relative path such as `/v1/rpc` resolves against it. Returns the normalised string or null.
 */
export function normalizeEndpoint(input: string, baseOrigin?: string): string | null {
  const text = input.trim();
  if (text === "") return null;
  let url: URL;
  try {
    if (text.startsWith("/") && !text.startsWith("//")) {
      const origin = baseOrigin !== undefined ? baseOrigin : browserOrigin();
      if (!origin) return null;
      url = new URL(text, origin);
    } else {
      url = new URL(text);
    }
  } catch {
    return null;
  }
  if (url.username !== "" || url.password !== "") return null;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocalHost(url.hostname))) return null;
  url.hash = "";
  const s = url.toString();
  return url.pathname === "/" && url.search === "" ? s.slice(0, -1) : s;
}

export function normalizeOrigin(input: string): string | null {
  const endpoint = normalizeEndpoint(input, "");
  if (endpoint === null) return null;
  const url = new URL(endpoint);
  return url.pathname === "/" && url.search === "" ? url.origin : null;
}

export function proxyEndpoint(s: Settings): string | null {
  return s.network !== "mainnet-beta" || s.serverUrl === "" ? null : `${s.serverUrl}/v1/rpc`;
}

export function primaryEndpoint(s: Settings): string {
  return s.rpcPrimary ?? proxyEndpoint(s) ?? PUBLIC_RPC[s.network];
}

export function secondaryEndpoint(s: Settings): string | null {
  if (s.rpcSecondary) return s.rpcSecondary;
  if (s.network === "devnet") return s.rpcPrimary && s.rpcPrimary !== PUBLIC_RPC.devnet ? PUBLIC_RPC.devnet : null;
  return s.serverUrl !== "" ? SECONDARY_PUBLIC_RPC[s.network] : null;
}

/** The endpoint for read-path calls. */
export function readEndpoint(s: Settings): string {
  return primaryEndpoint(s);
}

export type PairResult =
  | { ok: true; pair: readonly [string, string] }
  | { ok: false; problem: "secondMissing" | "sameHost" | "invalid"; pair: readonly [string, string | null] };

/**
 * The two endpoints the signing path compares, accepted only when the signing read would accept
 * them. "sameHost" means one registrable domain: one operator, whatever the subdomain or port.
 */
export function endpointPair(s: Settings): PairResult {
  const a = primaryEndpoint(s);
  const b = secondaryEndpoint(s);
  if (b === null) return { ok: false, problem: "secondMissing", pair: [a, null] };
  const check = checkEndpointPair(a, b);
  if (!check.ok) return { ok: false, problem: check.problem === "sameDomain" ? "sameHost" : "invalid", pair: [a, b] };
  return { ok: true, pair: [a, b] };
}

export type SettingsPatch = Partial<Omit<Settings, "version">>;

export type SettingsError =
  | { field: "serverUrl"; problem: "invalid" }
  | { field: "rpcPrimary" | "rpcSecondary"; problem: "invalid" | "sameHost" }
  | { field: "network" | "explorer" | "theme"; problem: "invalid" };

/** Applies a change. Returns the new settings, or the first field that is wrong. */
export function applyPatch(current: Settings, patch: SettingsPatch): { ok: true; settings: Settings } | { ok: false; error: SettingsError } {
  const next: Settings = { ...current };
  if (patch.network !== undefined) {
    if (!NETWORKS.includes(patch.network)) return { ok: false, error: { field: "network", problem: "invalid" } };
    if (patch.network !== current.network) {
      // Manual endpoints belong to the old network. Explicit endpoints in this same patch still apply.
      next.rpcPrimary = null;
      next.rpcSecondary = null;
    }
    next.network = patch.network;
  }
  if (patch.explorer !== undefined) {
    if (!EXPLORERS.includes(patch.explorer)) return { ok: false, error: { field: "explorer", problem: "invalid" } };
    next.explorer = patch.explorer;
  }
  if (patch.theme !== undefined) {
    if (!THEMES.includes(patch.theme)) return { ok: false, error: { field: "theme", problem: "invalid" } };
    if (patch.theme === "system") delete next.theme;
    else next.theme = patch.theme;
  }
  if (patch.serverUrl !== undefined) {
    if (patch.serverUrl.trim() === "") next.serverUrl = "";
    else {
      const origin = normalizeOrigin(patch.serverUrl);
      if (origin === null) return { ok: false, error: { field: "serverUrl", problem: "invalid" } };
      next.serverUrl = origin;
    }
  }
  const baseOrigin = next.serverUrl || browserOrigin();
  for (const field of ["rpcPrimary", "rpcSecondary"] as const) {
    const value = patch[field];
    if (value === undefined) continue;
    if (value === null || value.trim() === "") next[field] = null;
    else {
      const endpoint = normalizeEndpoint(value, baseOrigin);
      if (endpoint === null) return { ok: false, error: { field, problem: "invalid" } };
      next[field] = endpoint;
    }
  }
  const pair = endpointPair(next);
  if (!pair.ok && (pair.problem === "sameHost" || pair.problem === "invalid")) {
    const field = patch.rpcSecondary !== undefined ? "rpcSecondary" : "rpcPrimary";
    return { ok: false, error: { field, problem: pair.problem } };
  }
  return { ok: true, settings: next };
}

/** Reads stored settings. Fields that are missing or no longer valid fall back to the defaults. */
export function parseStored(raw: string | null, env: SettingsEnv): Settings {
  const base = defaultSettings(env);
  if (raw === null) return base;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return base;
  }
  if (typeof data !== "object" || data === null) return base;
  const d = data as Record<string, unknown>;
  let s = base;
  const tryPatch = (patch: SettingsPatch) => {
    const r = applyPatch(s, patch);
    if (r.ok) s = r.settings;
  };
  if (typeof d.network === "string") tryPatch({ network: d.network as Network });
  if (typeof d.explorer === "string") tryPatch({ explorer: d.explorer as Explorer });
  if (typeof d.theme === "string") tryPatch({ theme: d.theme as Theme });
  const connPatch: SettingsPatch = {};
  if (typeof d.serverUrl === "string") connPatch.serverUrl = d.serverUrl;
  if (typeof d.rpcPrimary === "string" || d.rpcPrimary === null) connPatch.rpcPrimary = d.rpcPrimary;
  if (typeof d.rpcSecondary === "string" || d.rpcSecondary === null) connPatch.rpcSecondary = d.rpcSecondary;
  if (Object.keys(connPatch).length > 0) {
    const combined = applyPatch(s, connPatch);
    if (combined.ok) {
      s = combined.settings;
    } else {
      if (connPatch.serverUrl !== undefined) tryPatch({ serverUrl: connPatch.serverUrl });
      const rpcPatch: SettingsPatch = {};
      if (connPatch.rpcPrimary !== undefined) rpcPatch.rpcPrimary = connPatch.rpcPrimary;
      if (connPatch.rpcSecondary !== undefined) rpcPatch.rpcSecondary = connPatch.rpcSecondary;
      const bothRpc = Object.keys(rpcPatch).length > 1 ? applyPatch(s, rpcPatch) : null;
      if (bothRpc?.ok) {
        s = bothRpc.settings;
      } else {
        if (connPatch.rpcPrimary !== undefined) tryPatch({ rpcPrimary: connPatch.rpcPrimary });
        if (connPatch.rpcSecondary !== undefined) tryPatch({ rpcSecondary: connPatch.rpcSecondary });
      }
    }
  }
  return s;
}

export function serialize(s: Settings): string {
  return JSON.stringify(s);
}

/** Explorer link for an account or a transaction signature on the current network. */
export function explorerUrl(s: Settings, kind: "address" | "tx", value: string): string {
  const v = encodeURIComponent(value);
  const devnet = s.network === "devnet";
  switch (s.explorer) {
    case "solscan":
      return `https://solscan.io/${kind === "tx" ? "tx" : "account"}/${v}${devnet ? "?cluster=devnet" : ""}`;
    case "solana-explorer":
      return `https://explorer.solana.com/${kind}/${v}${devnet ? "?cluster=devnet" : ""}`;
    case "solanafm":
      return `https://solana.fm/${kind === "tx" ? "tx" : "address"}/${v}${devnet ? "?cluster=devnet-solana" : ""}`;
  }
}
