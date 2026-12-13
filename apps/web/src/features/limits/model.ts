import type { Address, ConfigAction, SpendingLimitPeriod, SquadronSnapshot } from "@opensquadron/contracts";
import { isAddress } from "../../app/address.ts";
import { verifiedToken } from "../../data/live/tokens.ts";

export interface Draft {
  vaultIndex: number | null;
  mint: Address | "SOL" | "custom";
  custom: string;
  amount: string;
  period: SpendingLimitPeriod;
  members: Address[];
  destinations: string;
  unrestricted: boolean;
}

export function blankDraft(snapshot: SquadronSnapshot): Draft {
  return {
    vaultIndex: snapshot.vaults[0]?.index ?? null, mint: "SOL", custom: "", amount: "", period: "oneTime",
    members: [], destinations: "", unrestricted: false,
  };
}

export const PERIODS: Record<SpendingLimitPeriod, { label: string; seconds: number }> = {
  oneTime: { label: "One time", seconds: 0 },
  day: { label: "24 hours", seconds: 86_400 },
  week: { label: "7 days", seconds: 604_800 },
  month: { label: "30 days", seconds: 2_592_000 },
};

export function windowNote(period: SpendingLimitPeriod): string {
  const { seconds } = PERIODS[period];
  if (!seconds) return "Spend in one or more transfers until the cap runs out. It never resets.";
  return `Each window lasts ${seconds.toLocaleString("en-US")} seconds from execution. The next use after a window ends resets the cap. Unspent amounts do not carry over.`;
}

type Result<T> = { ok: true; value: T } | { ok: false; reason: string };
const fail = (reason: string) => ({ ok: false as const, reason });

/** No floats or implicit rounding. Reject input the signer cannot see as an exact u64. */
export function rawUnits(text: string, decimals: number): Result<string> {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 255) return fail("Token precision is unavailable.");
  const value = text.trim();
  if (!value) return fail("Enter a spending cap.");
  if (value.length > 276 || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) return fail("Enter a decimal amount without commas or symbols.");
  const [whole, fraction = ""] = value.split(".");
  if (fraction.length > decimals) return fail(decimals ? `Use at most ${decimals} decimal places.` : "Enter a whole number of tokens.");
  const amount = BigInt(whole + fraction.padEnd(decimals, "0"));
  if (amount === 0n) return fail("Enter a cap above zero.");
  if (amount > 18_446_744_073_709_551_615n) return fail("This cap exceeds the on-chain maximum.");
  return { ok: true, value: amount.toString() };
}

const keyAllowed = (key: Address) => isAddress(key) && key !== "11111111111111111111111111111111";

export function chosenMint(draft: Draft): Address | null {
  if (draft.mint === "SOL") return "SOL";
  const key = draft.mint === "custom" ? draft.custom.trim() : draft.mint;
  return keyAllowed(key) ? key : null;
}

export function recipients(draft: Draft): Result<Address[]> {
  if (draft.unrestricted) return { ok: true, value: [] };
  const keys = draft.destinations.split(/\r?\n/).map((k) => k.trim()).filter(Boolean);
  if (keys.length === 0) return fail("Add at least one recipient address.");
  const invalid = keys.findIndex((k) => !keyAllowed(k));
  if (invalid >= 0) return fail(`Check recipient address ${invalid + 1}.`);
  if (new Set(keys).size !== keys.length) return fail("Each recipient address must be unique.");
  return { ok: true, value: keys };
}

export type Grant = Extract<ConfigAction, { op: "addSpendingLimit" }>;
export type Terms = Omit<Grant, "op" | "createKey">;
export type Precision = { mint: Address; decimals: number };

export function terms(draft: Draft, snapshot: SquadronSnapshot, precision: Precision | null): Result<Terms> {
  const { vaultIndex, period, members } = draft;
  if (vaultIndex === null || !snapshot.vaults.some((v) => v.index === vaultIndex)) return fail("Choose a current vault.");
  const mint = chosenMint(draft);
  if (!mint) return fail("Enter a valid token mint address.");
  if (mint !== precision?.mint) return fail("Wait for the token precision check.");
  const token = verifiedToken(mint);
  if (token && token.decimals !== precision.decimals) return fail("The token precision differs from the verified mint.");
  const amount = rawUnits(draft.amount, precision.decimals);
  if (!amount.ok) return amount;
  if (!Object.hasOwn(PERIODS, period)) return fail("Choose a spending window.");
  if (!members.length) return fail("Choose who can spend from this vault.");
  if (members.length !== new Set(members).size || members.some((key) => !snapshot.members.some((m) => m.key === key && m.kind === "human"))) {
    return fail("Choose current human members only.");
  }
  const destinations = recipients(draft);
  if (!destinations.ok) return destinations;
  return { ok: true, value: { vaultIndex, mint, amount: amount.value, period, members, destinations: destinations.value } };
}
