/**
 * Test page for S23: the real shell and screen over the offline data set, put into one of the
 * states the spec lists. Served by the Vite dev server at
 * /src/features/policy/tests/harness.html?state=<state>; never part of a build.
 *
 * States: default (two breaches), allhold, empty, error, loading, watch, nonmember, agentold,
 * wrongperm. `window.__s23` lets a test release a held load, fail every read, or recover.
 *
 * The wallet is a wallet-standard wallet holding a fixed Ed25519 test key, so a signature it
 * returns verifies the way a member's does. It is a member of the squadron in every state but
 * "nonmember". It signs messages only.
 */
import "../../../data/live/runtime.ts";
import "../../../app/shell.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DataHookName, DataHookParams, DataHookResult, Reading, ValuedBalance } from "@opensquadron/contracts";
import type { PolicyBody } from "@opensquadron/contracts/agentic";
import { multisigPda, vaultPda } from "@opensquadron/txcheck";
import { createFixtureData, createFixtureProvider, FIXTURE_OBSERVED_AT } from "../../../data/fixture/index.ts";
import type { FixtureData } from "../../../data/fixture/index.ts";
import { DataProviderRoot } from "../../../data/api/index.ts";
import type { DataProvider, DataReadContext } from "../../../data/api/index.ts";
import { SettingsProvider } from "../../../app/SettingsProvider.tsx";
import { IdentityProvider } from "../../../app/identity.tsx";
import { RouterProvider } from "../../../app/router.tsx";
import { routes } from "../../../app/discover.ts";
import { Shell } from "../../../app/Shell.tsx";
import { WALLET_STORAGE_KEY } from "../../../app/wallet.tsx";
import { decodeBase58 } from "../../../app/address.ts";
import { MemberSessionProvider } from "../../connect/MemberSessionProvider.tsx";
import { installHost } from "./http.ts";
import { DEFAULT_POLICY, base58Encode } from "../model.ts";

const WALLET_NAME = "Browser wallet";
/** A fixed test seed: the same key on every load, so a policy signed before a reload still verifies after it. */
const seedOf = (n: number) => Uint8Array.from({ length: 32 }, (_, i) => (i * n + 3) & 0xff);
const PKCS8_PREFIX = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]);
const OTK = "octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ";

const q = new URLSearchParams(location.search);
const state = q.get("state") ?? "default";
const holdsWallet = state !== "watch";

async function keyFrom(seed: Uint8Array): Promise<{ address: string; sign(message: Uint8Array): Promise<Uint8Array> }> {
  const pkcs8 = new Uint8Array([...PKCS8_PREFIX, ...seed]);
  const priv = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, true, ["sign"]);
  const jwk = await crypto.subtle.exportKey("jwk", priv);
  const x = (jwk.x ?? "").replace(/-/g, "+").replace(/_/g, "/");
  const pub = Uint8Array.from(atob(x + "=".repeat((4 - (x.length % 4)) % 4)), (c) => c.charCodeAt(0));
  return { address: base58Encode(pub), sign: async (m) => new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, priv, m as BufferSource)) };
}

const key = await keyFrom(seedOf(7));
/** The treasurer, a member whose key this page also holds: it signs the stored policy when the visitor is not a member. */
const treasurer = await keyFrom(seedOf(11));
const director = await keyFrom(seedOf(17));
const actor = q.get("actor") === "treasurer" ? treasurer : key;

/** The offline data set, moved to the present, with the treasury in the shape the state needs. */
function dataFor(name: string): FixtureData {
  const d = createFixtureData();
  const now = Date.now();
  const shift = now - FIXTURE_OBSERVED_AT - 4_000;
  const read = (value: string, age = 12_000): Reading<string> => ({ value, source: "coingecko", observedAt: now - age, sourceAt: now - age, stale: false });

  d.overview.observedAt += shift;
  d.risk.observedAt = now - 14_000;
  d.snapshot.multisig = multisigPda(d.snapshot.createKey);
  for (const vault of d.snapshot.vaults) {
    const address = vaultPda(d.snapshot.multisig, vault.index);
    for (const balance of d.overview.balances) if (balance.owner === vault.address) balance.owner = address;
    vault.address = address;
  }
  if (name === "single") d.snapshot.threshold = 1;
  d.snapshot.members = d.snapshot.members.map((m, i) =>
    i === 1 && name !== "nonmember" ? { ...m, key: key.address, label: "Controller", vote: name !== "no-vote" }
    : i === 0 ? { ...m, key: treasurer.address } : i === 2 ? { ...m, key: director.address } : m,
  );
  if (name === "wrongperm") d.snapshot.members = d.snapshot.members.map((m) => (m.kind === "agent" ? { ...m, vote: true } : m));
  d.overview.snapshot = d.snapshot;

  // A long-tail token the treasury holds: 50,000 OTK at $0.40 beside a pool far shallower than the holding is worth.
  const vault = d.snapshot.vaults[0]!.address;
  const jup: ValuedBalance = { holder: "vault", vaultIndex: 0, owner: vault, asset: { mint: OTK, symbol: name === "spoof" ? "USDC" : "OTK", decimals: 9 }, amount: "50000000000000", valueUsd: "20000.00" };
  d.overview.balances = [...d.overview.balances, jup];
  const usdc = d.overview.balances.find((b) => b.asset.symbol === "USDC")!.asset.mint;
  d.prices = { SOL: read("130.05"), [usdc]: read("1.0003"), [OTK]: read("0.40") };
  if (name === "missing-price") delete d.prices[OTK];
  if (name === "repriced") d.prices[OTK] = read("0.20");
  if (name === "price-age") {
    d.prices.SOL = { ...read("130.05"), source: "pyth", observedAt: now - 60_000 };
    d.prices[usdc] = { ...read("1.0003"), sourceAt: now - 120_000 };
    d.prices[OTK] = { ...read("0.40"), sourceAt: now + 4_000 };
  }
  const pool = (mint: string, reserve: string, dex: string) => ({ pool: `${dex}Pool1111111111111111111111111111111111`, dex, baseMint: mint, quoteMint: mint === usdc ? "SOL" : usdc, reserveUsd: reserve, volume24hUsd: "900000", source: "coingecko" as const, observedAt: now - 12_000 });
  d.pools = { SOL: [pool("SOL", "4210000", "Orca")], [usdc]: [pool(usdc, "638000000", "Jupiter")], [OTK]: [pool(OTK, "200000", "Raydium")] };

  const hold = name === "allhold";
  d.risk.liquidReservesUsd = "15230";
  d.risk.concentration = [{ asset: "SOL", sharePct: hold ? "38.2" : "81.4" }, { asset: "OTK", sharePct: "4.1" }, { asset: "USDC", sharePct: "14.5" }];
  d.risk.exposure = [{ asset: "SOL", spotUsd: "8100", perpUsd: hold ? "-4455" : "-2835", netUsd: hold ? "3645" : "5265", grossUsd: "12555", navSharePct: "81" }];
  d.risk.leverage = "1.2";
  return d;
}

function policyBody(): PolicyBody {
  return {
    ...DEFAULT_POLICY,
    version: 3,
    monthlySpendUsd: "2000",
    minRunwayMonths: 6,
    maxSingleAssetPct: 60,
    hedgeBandPct: [{ symbol: "SOL", min: 50, max: 65 }],
    maxLeverage: "2",
    agent: { mayPropose: true, maxProposalsPerDay: 3, actions: ["swap", "hedge", "alert"] },
  };
}

interface Control {
  hold: boolean;
  fail: boolean;
  held: (() => void)[];
}
const control: Control = { hold: state === "loading" || state === "prices-pending", fail: state === "error", held: [] };

function controlled(base: DataProvider): DataProvider {
  return {
    read<N extends DataHookName>(name: N, params: DataHookParams<N>, context: DataReadContext): Promise<DataHookResult<N>> {
      if (control.fail) return Promise.reject(new Error("Both endpoints failed"));
      if (!control.hold || (state === "prices-pending" && name !== "usePrices")) return base.read(name, params, context);
      return new Promise((resolve, reject) => {
        control.held.push(() => base.read(name, params, context).then(resolve, reject));
      });
    },
  };
}

const data = dataFor(state);
const multisig = data.snapshot.multisig;
const author = state === "nonmember" || state === "no-vote" ? director : key;
const host = await installHost({
  snapshot: data.snapshot, state, body: policyBody(), author, second: treasurer, actor, query: q,
});

const client = new QueryClient({ defaultOptions: { queries: { staleTime: 15_000, gcTime: 5 * 60_000, retry: false, refetchOnWindowFocus: false } } });

declare global {
  interface Window {
    __s23: { release(): void; failNow(): Promise<void>; recover(): void; client: QueryClient; host: typeof host; disconnect(): void; reconnect(): void; address: string };
  }
}
window.__s23 = {
  client, host,
  disconnect() {},
  reconnect() {},
  address: actor.address,
  release() {
    control.hold = false;
    for (const go of control.held.splice(0)) go();
  },
  async failNow() {
    control.fail = true;
    await client.refetchQueries();
  },
  recover() {
    control.fail = false;
  },
};

/** A wallet-standard wallet as an extension injects it, already approved for this page. It signs messages. */
function registerWallet(address: string): void {
  const publicKey = decodeBase58(address) ?? new Uint8Array(32);
  const chains = ["solana:mainnet", "solana:devnet"] as const;
  const listeners: ((e: unknown) => void)[] = [];
  let accounts: unknown[] = [];
  const account = { address, publicKey, chains, features: ["solana:signMessage"], label: WALLET_NAME };
  const icon = "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCIvPg==";
  const w = {
    version: "1.0.0",
    name: WALLET_NAME,
    icon,
    chains,
    get accounts() {
      return accounts;
    },
    features: {
      "standard:connect": {
        version: "1.0.0",
        connect: async () => {
          accounts = [account];
          for (const l of [...listeners]) l({ accounts });
          return { accounts };
        },
      },
      "standard:disconnect": {
        version: "1.0.0",
        disconnect: async () => {
          accounts = [];
          for (const l of [...listeners]) l({ accounts });
        },
      },
      "standard:events": {
        version: "1.0.0",
        on: (_event: string, l: (e: unknown) => void) => {
          listeners.push(l);
          return () => { const i = listeners.indexOf(l); if (i >= 0) listeners.splice(i, 1); };
        },
      },
      "solana:signTransaction": {
        version: "1.0.0",
        supportedTransactionVersions: ["legacy", 0],
        signTransaction: async () => {
          throw new Error("This page signs messages only");
        },
      },
      "solana:signMessage": {
        version: "1.0.0",
        signMessage: async (...inputs: { message: Uint8Array }[]) => {
          return Promise.all(inputs.map(async ({ message }) => ({ signedMessage: message, signature: await host.sign(message) })));
        },
      },
    },
  };
  window.__s23.reconnect = () => void w.features["standard:connect"].connect();
  window.__s23.disconnect = () => void w.features["standard:disconnect"].disconnect();
  const callback = ({ register }: { register: (x: unknown) => void }) => register(w);
  window.dispatchEvent(new CustomEvent("wallet-standard:register-wallet", { detail: callback }));
  window.addEventListener("wallet-standard:app-ready", (e) => callback((e as CustomEvent).detail));
}

if (holdsWallet) {
  localStorage.setItem(WALLET_STORAGE_KEY, JSON.stringify(WALLET_NAME));
  registerWallet(actor.address);
} else {
  localStorage.removeItem(WALLET_STORAGE_KEY);
  localStorage.setItem("opensquadron.watch.v1", key.address);
}

// The shell routes by path: open the squadron's policy in place of this file's path.
history.replaceState(null, "", `/s/${multisig}/policy${location.search}`);

const root = document.getElementById("root");
if (!root) throw new Error("harness.html has no #root");
createRoot(root).render(
  <StrictMode>
    <SettingsProvider>
      <QueryClientProvider client={client}>
        <DataProviderRoot provider={controlled(createFixtureProvider(data))}>
          <IdentityProvider>
            <RouterProvider routes={routes}>
              <MemberSessionProvider><Shell /></MemberSessionProvider>
            </RouterProvider>
          </IdentityProvider>
        </DataProviderRoot>
      </QueryClientProvider>
    </SettingsProvider>
  </StrictMode>,
);
