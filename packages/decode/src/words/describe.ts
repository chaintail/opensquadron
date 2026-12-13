/**
 * The wording table renderer. One title and its lines per action kind and per push type.
 * The table is `wording.json`; its key list is frozen in `@opensquadron/contracts`.
 * Templates name fields in braces. A line that names a field with no value is left out.
 */
import { WordingTableSchema } from "@opensquadron/contracts";
import type { AssetRef, ConfigOp, DecodedAction, PushType, VenueId, WordingEntry, WordingKey, WordingTable } from "@opensquadron/contracts";
import rawTable from "./wording.json" with { type: "json" };

export const WORDING: WordingTable = WordingTableSchema.parse(rawTable);

/** A decoded action as the apps show it: one title and its lines. */
export interface Description {
  key: WordingKey;
  title: string;
  lines: string[];
}

type Vars = Record<string, string | undefined>;

/** The fields each template may name. A test holds the table to this list. */
export const WORDING_FIELDS: Record<WordingKey, readonly string[]> = {
  transfer: ["amount", "symbol", "from", "to", "toShort"],
  swap: ["sellAmount", "sellSymbol", "buySymbol", "minBuyAmount", "route"],
  "perp.open": ["side", "market", "venue", "size", "collateral", "limitPrice", "settleNote", "account"],
  "perp.close": ["side", "market", "venue", "size", "limitPrice", "settleNote", "account"],
  "perp.collateral": ["move", "venue", "amount", "symbol", "moveNote", "account"],
  "perp.account": ["opTitle", "venue", "opNote", "account"],
  config: ["opTitle", "before", "after"],
  "token.authority": ["opTitle", "opNote", "account", "toRole", "to"],
  "system.takeover": ["opTitle", "opNote", "account", "to"],
  "account.create": ["detail"],
  "token.account.create": ["detail"],
  "compute.budget": ["detail"],
  memo: ["detail"],
  unknown: ["programId", "accountCount", "dataHex"],
  "push.proposal.new": ["index"],
  "push.proposal.approved": ["index"],
  "push.proposal.unlocked": ["index"],
  "push.proposal.executed": ["index"],
  "push.position.health": ["market"],
  "push.agent.proposal": ["index"],
  "push.policy.breach": ["index"],
  "push.audit.verdict": ["index"],
};

const VENUE_NAMES: Record<VenueId, string> = { jupiter: "Jupiter", percolator: "Percolator", phoenix: "Phoenix" };

const CONFIG_TITLES: Record<ConfigOp, string> = {
  addMember: "Add a member",
  removeMember: "Remove a member",
  changeThreshold: "Change how many approvals are needed",
  setTimeLock: "Change the wait before a proposal can run",
  setRentCollector: "Change who receives returned rent",
  addSpendingLimit: "Add a spending limit",
  removeSpendingLimit: "Remove a spending limit",
};

const MAX_DATA_CHARS = 64;

const short = (address: string): string => (address.length > 12 ? `${address.slice(0, 4)}...${address.slice(-4)}` : address);
const symbolOf = (asset: AssetRef): string => asset.symbol ?? (asset.mint === "SOL" ? "SOL" : short(asset.mint));
const amountOf = (value: string, asset: AssetRef): string => `${value} ${symbolOf(asset)}`;
const settleNote = (settle: "sync" | "keeper"): string =>
  settle === "keeper" ? "Fills a moment after you run it, not in the same step." : "Fills in the same step.";

function fieldsOf(action: DecodedAction): Vars {
  switch (action.kind) {
    case "transfer":
      return {
        amount: action.amount,
        symbol: symbolOf(action.asset),
        from: action.from,
        to: action.to,
        toShort: short(action.to),
      };
    case "swap":
      return {
        sellAmount: action.sellAmount,
        sellSymbol: symbolOf(action.sell),
        buySymbol: symbolOf(action.buy),
        minBuyAmount: action.minBuyAmount,
        route: action.route,
      };
    case "perp.open":
    case "perp.close": {
      const base = action.market.split("-")[0] ?? action.market;
      const size = action.sizeUsd !== undefined ? `${action.sizeUsd} USD` : action.sizeBase !== undefined ? `${action.sizeBase} ${base}` : undefined;
      return {
        side: action.side,
        market: action.market,
        venue: VENUE_NAMES[action.venue],
        size,
        collateral: action.collateral ? amountOf(action.collateral.amount, action.collateral.asset) : undefined,
        limitPrice: action.limitPrice,
        settleNote: settleNote(action.settle),
        account: action.account,
      };
    }
    case "perp.collateral": {
      const deposit = action.direction === "deposit";
      const symbol = symbolOf(action.asset);
      return {
        move: deposit ? `Add ${action.amount} ${symbol} to` : `Take ${action.amount} ${symbol} out of`,
        venue: VENUE_NAMES[action.venue],
        amount: action.amount,
        symbol,
        moveNote: deposit ? "The money leaves the vault and backs your positions." : "The money returns to the vault.",
        account: action.account,
      };
    }
    case "perp.account":
      return {
        opTitle: action.op === "create" ? "Open" : "Close",
        venue: VENUE_NAMES[action.venue],
        opNote: action.op === "create" ? "A trading account the vault needs before it can trade." : "Make sure the account holds no money first.",
        account: action.account,
      };
    case "config":
      return { opTitle: CONFIG_TITLES[action.op], before: action.before, after: action.after };
    case "token.authority": {
      const titles = { approve: "Let another account spend tokens", setAuthority: "Give control of a token account away", closeAccount: "Close a token account" };
      const notes = {
        approve: "That account can move these tokens without a vote.",
        setAuthority: "The new controller can move everything in it.",
        closeAccount: "The account is closed and its balance is sent on.",
      };
      const roles = { approve: "Spender", setAuthority: "New controller", closeAccount: "Balance goes to" };
      return {
        opTitle: titles[action.op],
        opNote: notes[action.op],
        account: action.account,
        toRole: action.to === undefined ? undefined : roles[action.op],
        to: action.to,
      };
    }
    case "system.takeover":
      return {
        opTitle: action.op === "assign" ? "Hand an account to another program" : "Change how much data an account holds",
        opNote:
          action.op === "assign"
            ? "After this the other program controls the account."
            : "The account is resized by the system program.",
        account: action.account,
        to: action.to,
      };
    case "account.create":
    case "token.account.create":
    case "compute.budget":
    case "memo":
      return { detail: action.detail };
    case "unknown":
      return {
        programId: action.programId,
        accountCount: String(action.accounts.length),
        dataHex: action.dataHex.length > MAX_DATA_CHARS ? `${action.dataHex.slice(0, MAX_DATA_CHARS)}...` : action.dataHex,
      };
  }
}

const FIELD = /\{([A-Za-z][A-Za-z0-9]*)\}/g;

/** Fills a template. Returns undefined when a named field has no value. */
function fill(template: string, vars: Vars): string | undefined {
  let missing = false;
  const text = template.replace(FIELD, (_m, name: string) => {
    const value = vars[name];
    if (value === undefined) missing = true;
    return value ?? "";
  });
  return missing ? undefined : text;
}

/** Renders one table entry with the given fields. The title must resolve; a line with a missing field is left out. */
export function renderWording(key: WordingKey, vars: Vars, table: WordingTable = WORDING): Description {
  const entry: WordingEntry = table[key];
  const title = fill(entry.title, vars);
  if (title === undefined) throw new Error(`wording title for ${key} names a field with no value`);
  // A recorded config has no baseline. Use its original terms directly,
  // without applying the table's before/after comparison to a past decision.
  if (key === "config" && vars.before === "") {
    return { key, title, lines: vars.after ? vars.after.split("\n") : [] };
  }
  const lines: string[] = [];
  for (const template of entry.lines) {
    const line = fill(template, vars);
    if (line !== undefined) lines.push(line);
  }
  return { key, title, lines };
}

/** One title and its lines for a decoded action. The same text on web, Android and iOS. */
export function describe(action: DecodedAction, table: WordingTable = WORDING): Description {
  return renderWording(action.kind, fieldsOf(action), table);
}

/** The title and lines of a push. `index` is the proposal index and `market` the position's market, when the push has one. */
export function describePush(type: PushType, fields: { index?: string; market?: string } = {}, table: WordingTable = WORDING): Description {
  return renderWording(`push.${type}`, { index: fields.index, market: fields.market }, table);
}
