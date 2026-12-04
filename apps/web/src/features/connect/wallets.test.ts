import { test } from "node:test";
import assert from "node:assert/strict";
import { isSeedVault, orderWallets, walletSlug } from "./wallets.ts";

test("Seed Vault Wallet comes first, then installed wallets, then the rest", () => {
  const list = [
    { name: "Solflare", installed: true },
    { name: "Zed", installed: false },
    { name: "Seed Vault Wallet", installed: false },
    { name: "Backpack", installed: true },
  ];
  assert.deepEqual(orderWallets(list).map((w) => w.name), ["Seed Vault Wallet", "Backpack", "Solflare", "Zed"]);
});

test("ordering leaves its input alone", () => {
  const list = [{ name: "B", installed: true }, { name: "A", installed: true }];
  orderWallets(list);
  assert.deepEqual(list.map((w) => w.name), ["B", "A"]);
});

test("names match the wallet's own spelling", () => {
  assert.equal(isSeedVault("Seed Vault"), true);
  assert.equal(isSeedVault("SeedVault Wallet"), true);
  assert.equal(isSeedVault("Phantom"), false);
  assert.equal(walletSlug("Seed Vault Wallet"), "seed-vault-wallet");
  assert.equal(walletSlug("Trust (Wallet)"), "trust-wallet");
});
