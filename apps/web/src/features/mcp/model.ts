/**
 * What S27 (AI apps) shows, as plain functions: the server address, the three tool groups, the
 * paired apps and the way their times read. No DOM and no network, so every rule is tested under
 * `node --test`.
 */
import { MCP_ENDPOINT_PATH, TOOL_CONTRACT } from "@opensquadron/contracts/agentic";
import type { ToolName } from "@opensquadron/contracts/agentic";
import type { PairedClient, PairedClientScope } from "@opensquadron/contracts";

/** The address an AI app is given: the server origin and the contract's MCP path. Empty when no server is set. */
export function endpointOf(serverUrl: string): string {
  return serverUrl === "" ? "" : `${serverUrl.replace(/\/+$/, "")}${MCP_ENDPOINT_PATH}`;
}

/** Break opportunities after each "/" so a long address wraps at a slash, never inside a word. */
export function addressParts(url: string): string[] {
  return url.split(/(?<=\/)/);
}

// ---- tools ----

/** The friendly name beside each contract tool name (screen file S27). */
export const TOOL_WORDS: Record<ToolName, string> = {
  list_squadrons: "Squadrons",
  get_treasury: "Treasury",
  get_positions: "Positions",
  get_exposure: "Exposure",
  list_proposals: "Proposals",
  analyze_proposal: "Check a proposal",
  get_policies: "Policy",
  check_compliance: "Policy check",
  simulate_hedge: "Hedge preview",
  draft_transfer: "Draft a transfer",
  draft_swap: "Draft a swap",
  draft_perp_order: "Draft a perp order",
  submit_proposal: "Submit proposal",
};

export type ToolGroupId = "read" | "draft" | "submit";

export interface ToolRow {
  name: ToolName;
  word: string;
  /** True when a model may call it. A private tool is reached only from a card. */
  modelCallable: boolean;
}

export interface ToolGroup {
  id: ToolGroupId;
  title: string;
  /** One short line under the title, when the group has one. */
  caption?: string;
  rows: ToolRow[];
}

const GROUP_TITLES: Record<ToolGroupId, string> = { read: "Read", draft: "Draft", submit: "Submit" };

/**
 * The 13 tools in three groups, from the tool contract: a private tool is "Submit", a tool whose
 * name starts with `draft_` is "Draft", the rest are "Read". Order is the contract's.
 */
export function toolGroups(): ToolGroup[] {
  const groups: Record<ToolGroupId, ToolRow[]> = { read: [], draft: [], submit: [] };
  for (const tool of TOOL_CONTRACT.tools) {
    const id: ToolGroupId = tool.visibility === "private" ? "submit" : tool.name.startsWith("draft_") ? "draft" : "read";
    groups[id].push({ name: tool.name, word: TOOL_WORDS[tool.name], modelCallable: tool.visibility === "public" });
  }
  return (["read", "draft", "submit"] as const).map((id) => ({
    id,
    title: GROUP_TITLES[id],
    ...(id === "draft" ? { caption: "Creates nothing" } : {}),
    rows: groups[id],
  }));
}

// ---- paired apps ----

/** Hosted sign-ins are apps; an access code of a local server is a code. */
export function splitClients(list: readonly PairedClient[]): { apps: PairedClient[]; codes: PairedClient[] } {
  return { apps: list.filter((c) => c.mode === "oauth"), codes: list.filter((c) => c.mode === "local") };
}

export const SCOPE_WORDS: Record<PairedClientScope, string> = { read: "Read", write: "Propose" };

/** "3 Dec 14:02": the date is always shown, 24-hour clock. `timeZone` defaults to the device's. */
export function pairedAt(at: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", { ...(timeZone ? { timeZone } : {}), day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${get("day")} ${get("month")} ${get("hour")}:${get("minute")}`;
}

// ---- timing ----

/** Reads "1100ms" or "1.1s" from a custom property value; `fallback` when it is neither. */
export function cssMs(value: string, fallback: number): number {
  const t = value.trim();
  const ms = /^([0-9.]+)ms$/.exec(t);
  if (ms?.[1]) return Number(ms[1]);
  const s = /^([0-9.]+)s$/.exec(t);
  if (s?.[1]) return Number(s[1]) * 1000;
  return fallback;
}
