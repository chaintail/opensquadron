import type { DecodedAction } from "@opensquadron/contracts";

const account = "4KDr9fQ5E6CP17E3wX3cS5QhmAiMGQrreWvsEKTZ4HHf";
const to = "6zLTT1ge6iGxSKH16nWNfp5ttejvajMvtkVRFqrVBz58";
const usdc = { mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", decimals: 6, symbol: "untrusted" };
const sol = { mint: "SOL", decimals: 9 };
const open = {
  kind: "perp.open", venue: "jupiter", market: "SOL-PERP", side: "short", account,
  sizeUsd: "14.97", limitPrice: "64.448901", settle: "keeper", collateral: { amount: "5", asset: usdc },
} satisfies DecodedAction;
const second = {
  ...open, market: "BTC-PERP", side: "long", sizeUsd: "17.123456", limitPrice: "50492.123456",
  collateral: { amount: "7.000001", asset: usdc },
} satisfies DecodedAction;
const setup = { kind: "token.account.create", detail: "Create token account" } satisfies DecodedAction;
const swap = {
  kind: "swap", sellAmount: "1.000000001", sell: sol, minBuyAmount: "59.000001", buy: usdc, route: "Jupiter",
} satisfies DecodedAction;
const movement = {
  kind: "perp.collateral", venue: "phoenix", account, asset: usdc, direction: "deposit", amount: "3.000001",
} satisfies DecodedAction;
const pay = { kind: "transfer", from: account, to, asset: sol, amount: "1.000000001" } satisfies DecodedAction;
const large = {
  ...open, sizeUsd: "18446744073709.551615", sizeBase: "18446744073.709551615",
  collateral: { amount: "18446744073709.551615", asset: usdc },
} satisfies DecodedAction;

export const examples = {
  single: [open], double: [open, second], mixed: [open, swap, pay], swap: [setup, swap],
  funding: [movement], deposit: [movement, movement],
  pay: [pay, { ...pay, amount: "2" }], large: [large],
  unknown: [open, { kind: "unknown", programId: account, accounts: [], dataHex: "ab" }],
  varied: [pay, { ...pay, asset: usdc, amount: "3" }],
} satisfies Record<string, DecodedAction[]>;
