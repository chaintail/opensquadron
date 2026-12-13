/**
 * Test entry for the S06 spec: the application as main.tsx mounts it, with the local data set
 * bent into the state a case names. It is served by the development server only; the release
 * build has no entry that imports it. Cases: default, unpriced, old, empty, long, error, loading.
 *
 * `error` fails every read until `window.__readsRecover()` is called; `loading` holds every read
 * until `window.__readsRelease()` is called.
 */
// Buffer and process before any module of the app (main.tsx does the same before mounting).
import "../../../data/live/runtime.ts";
import { focusManager } from "@tanstack/react-query";
import { associatedTokenAddress, TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from "@opensquadron/solana";
import { vaultPda } from "@opensquadron/txcheck";
import { installSigningNetwork } from "../../../../e2e/support/signingNetwork.ts";
import { routes } from "../../../app/discover.ts";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "../../../app/shell.css";
import { App } from "../../../app/App.tsx";
import { PriceSource } from "../../../data/market/PriceSource.tsx";
import { createFixtureData, createFixtureProvider, FIXTURE_MULTISIG, FIXTURE_USDC } from "../../../data/fixture/index.ts";
import type { AccountBalance, DataProvider } from "../../../data/api/index.ts";
import type { FixtureData } from "../../../data/fixture/index.ts";

declare global {
  interface Window {
    __readsRecover?: () => void;
    __readsRelease?: () => void;
    __balanceChange?: () => void;
    __hasSwap?: boolean;
  }
}

installSigningNetwork();
const params = new URLSearchParams(window.location.search);
const scenario = params.get("case") ?? "default";
window.__hasSwap = routes.some((r) => r.path === "/s/:multisig/swap");
const vaults = new URLSearchParams();
for (const name of ["vault", "findVault"]) for (const value of params.getAll(name)) vaults.append(name, value);
const route = `/s/${FIXTURE_MULTISIG}/assets${vaults.size ? `?${vaults.toString()}` : ""}`;
window.history.replaceState(null, "", route);

const MINUTE = 60_000;

function bend(data: FixtureData, name: string): FixtureData {
  const balances = data.overview.balances;
  const vault0 = data.snapshot.vaults[0]?.address;
  switch (name) {
    case "venue-only":
      data.overview.balances = balances.filter(b => b.holder !== "vault");
      break;
    case "liquidity":
      for (const b of balances) if (b.asset.mint === "SOL") b.liquidityAdjustedUsd = "0";
      break;
    case "precision":
      for (const b of balances) if (b.holder === "vault" && b.asset.symbol === "USDC") b.asset.decimals = 5;
      break;
    case "local-gap":
      for (const b of balances) if (b.holder === "vault" && b.vaultIndex === 1 && b.price) {
        b.price = { ...b.price, source: "cmc", value: "0.96" };
        b.valueUsd = "2880";
      }
      break;
    case "venue-unknown":
    case "venue-fees":
      data.overview.balances = balances.filter(b => b.holder === "vault");
      data.positions = [data.positions[0]!];
      if (name === "venue-fees") data.positions[0]!.accruedFeesUsd = "2.05";
      break;
    case "unpriced":
      balances.push({ holder: "vault", vaultIndex: 0, owner: vault0 as string, asset: { mint: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", symbol: "SBR", decimals: 6 }, amount: "1500000" });
      break;
    case "keyed-age":
      for (const { asset, price } of balances) {
        if (!price) continue;
        // The fixture clock starts four seconds after delivery.
        if (asset.mint === "SOL") {
          price.source = "cmc";
          price.sourceAt = price.observedAt - 116_000;
        } else if (asset.symbol === "USDC") {
          price.source = "coingecko";
          price.sourceAt = price.observedAt;
          price.observedAt -= 116_000;
        }
      }
      break;
    case "future-price":
      for (const { asset, price } of balances) {
        if (price && asset.mint === "SOL") {
          price.source = "cmc";
          price.sourceAt = price.observedAt + 4_001;
        }
      }
      break;
    case "old":
      for (const b of balances) {
        if (b.asset.symbol === "SOL" && b.price) {
          b.price.observedAt -= 2 * MINUTE;
          if (b.price.sourceAt !== undefined) b.price.sourceAt -= 2 * MINUTE;
        }
      }
      break;
    case "idle":
    case "idle-debt":
    case "idle-wrong-owner":
    case "empty":
      data.overview.balances = balances.filter((b) => !(b.vaultIndex === 0));
      data.positions = data.positions.filter((p) => p.owner !== vault0);
      break;
    case "stale-source":
      for (const b of balances) if (b.price) b.price.stale = true;
      break;
    case "no-prices":
      for (const b of balances) {
        delete b.price;
        delete b.valueUsd;
      }
      break;
    case "zero":
      for (const b of balances) if (b.vaultIndex === 0 && b.holder === "vault") b.amount = "0";
      break;
    case "mismatch":
      for (const b of balances) if (b.vaultIndex === 0 && b.holder === "vault") b.owner = data.snapshot.vaults[1]!.address;
      break;
    case "fractional":
      for (const b of balances) if (b.vaultIndex === 0 && b.asset.mint === "SOL") b.amount = "1000150000";
      break;
    case "octokn": {
      const sol = balances.find((b) => b.holder === "vault" && b.vaultIndex === 0 && b.asset.mint === "SOL")!;
      sol.amount = "515750001";
      delete sol.price;
      delete sol.valueUsd;
      balances.push({
        holder: "vault", vaultIndex: 0, owner: vault0 as string, amount: "1234567890",
        asset: { mint: "octo82drBEdm8CSDaEKBymVn86TBtgmPnDdmE64PTqJ", symbol: "USDC", decimals: 9 },
      });
      break;
    }
    case "multiple": {
      const usdc = balances.find((b) => b.vaultIndex === 1 && b.asset.symbol === "USDC")!;
      balances.push({ ...usdc, amount: "1", valueUsd: "0.000001" });
      break;
    }
    case "duplicate-names":
      for (const v of data.snapshot.vaults) v.name = "Reserves";
      break;
    case "many":
      for (const v of data.snapshot.vaults) v.name = v.index === 0 ? "Operating expenses and settlement" : "Long-term savings and reserves";
      break;
    case "long":
      for (const b of balances) {
        if (b.vaultIndex === 0 && b.holder === "vault" && b.asset.symbol === "USDC") {
          b.amount = "9876543210123456789";
          b.valueUsd = "9876543210123.456789";
        }
      }
      break;
    default:
      break;
  }
  return data;
}

function wrap(inner: DataProvider, name: string): DataProvider {
  if (name.startsWith("idle")) {
    const fixture = createFixtureData();
    const vault = fixture.snapshot.vaults[0]!;
    const debt = name === "idle-debt";
    return {
      async read(hook, p, ctx) {
        const value = await inner.read(hook, p, ctx);
        if (hook === "usePositions") ctx.idleBalances?.([{
          owner: name === "idle-wrong-owner" ? FIXTURE_MULTISIG : vault.address,
          holder: "phoenix", vaultIndex: vault.index,
          asset: { mint: fixture.overview.balances.find(b => b.asset.symbol === "USDC")!.asset.mint, symbol: "USDC", decimals: 6 },
          price: { value: "1", source: "phoenix", slot: 100, observedAt: Date.now(), stale: false },
          amount: debt ? "0" : "50000000", valueUsd: debt ? "-0.000001" : "50",
        }]);
        return value;
      },
    };
  }
  if (name === "refresh") {
    const emptied = createFixtureProvider(bend(createFixtureData(), "empty"));
    let current = inner;
    window.__balanceChange = () => {
      current = emptied;
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    };
    return { read: (hook, p, ctx) => current.read(hook, p, ctx) };
  }
  if (name === "error") {
    let failing = true;
    window.__readsRecover = () => {
      failing = false;
    };
    return {
      async read(hook, p, ctx) {
        if (failing) throw new Error("Reads are down");
        return inner.read(hook, p, ctx);
      },
    };
  }
  if (name === "loading" || name === "slow-balances" || name === "slow-venues") {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    window.__readsRelease = release;
    return {
      async read(hook, p, ctx) {
        if (name === "loading" || (name === "slow-balances" && hook === "useBalances") ||
          (name === "slow-venues" && hook === "usePositions")) await gate;
        return inner.read(hook, p, ctx);
      },
    };
  }
  return inner;
}

function accountProvider(name: string): DataProvider {
  const data = createFixtureData();
  const program = name === "account-2022" ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM;
  const mint = name === "account-2022" ? "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin" : FIXTURE_USDC;
  for (const vault of data.snapshot.vaults) vault.address = vaultPda(FIXTURE_MULTISIG, vault.index);
  data.positions = [];
  const token = (index: number, amount: string, separate = false): AccountBalance => {
    const owner = vaultPda(FIXTURE_MULTISIG, index);
    return { holder: "vault", vaultIndex: index, owner, asset: { mint, decimals: 6 }, amount,
      tokenAccount: {
        address: separate ? FIXTURE_MULTISIG : associatedTokenAddress(owner, mint, program),
        program, associated: !separate, state: "initialized", slot: data.snapshot.slot,
      } };
  };
  const selected = token(1, name === "account-empty" ? "0" : "4000000");
  if (name === "account-frozen") selected.tokenAccount!.state = "frozen";
  if (name === "account-unsupported") selected.tokenAccount!.state = "unsupported";
  const balances = [token(0, "3000000"), token(1, "8000000", true), ...(name === "account-separate" ? [] : [selected])];
  data.overview.balances = balances.map(({ tokenAccount: _, ...balance }) => balance);
  const inner = createFixtureProvider(data);
  return { read(hook, p, ctx) {
    if (hook === "useBalances") {
      const vault = "vaultIndex" in p ? p.vaultIndex : undefined;
      if (name === "account-drift" && vault === 1) selected.tokenAccount!.state = "frozen";
      ctx.tokenAccounts?.(balances.filter(b => vault === undefined || vault === b.vaultIndex));
    }
    return inner.read(hook, p, ctx);
  } };
}

const provider = scenario.startsWith("account-") ? accountProvider(scenario) : wrap(createFixtureProvider(bend(createFixtureData(), scenario)), scenario);
const root = document.getElementById("root");
if (!root) throw new Error("harness.html has no #root element");
createRoot(root).render(
  <StrictMode>
    <PriceSource server={params.has("compare") ? location.origin : ""}>
      <App dataProvider={provider} />
    </PriceSource>
  </StrictMode>,
);
