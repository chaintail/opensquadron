/** Local event choices, plus a cached channel status for the same wallet and connection. */
import type { PushType } from "@opensquadron/contracts";

/** The five events of Cut 1, by the push type they subscribe to. Names read from the push wording. */
export const EVENTS = [
  { id: "new", label: "New proposal", type: "proposal.new" },
  { id: "approval", label: "Approval", type: "proposal.approved" },
  { id: "unlocked", label: "Unlocked to execute", type: "proposal.unlocked" },
  { id: "executed", label: "Executed", type: "proposal.executed" },
  { id: "health", label: "Position health", type: "position.health" },
] as const satisfies readonly { id: string; label: string; type: PushType }[];

export type EventId = (typeof EVENTS)[number]["id"];

export interface Prefs {
  version: 1;
  telegram: { linked: boolean; handle: string | null };
  events: Record<EventId, boolean>;
  /** The last test message: when it was sent (Unix ms) and whether Telegram took it. */
  test: { at: number; ok: boolean } | null;
}

export const LEGACY_PREFS_KEY = "opensquadron.notifications.v1";

/** Never import unscoped channel handles or test results into an account. */
export function prefsKey(network: string, server: string, mode: string, key?: string): string {
  return "opensquadron.notifications.v2." + JSON.stringify([network, server, mode, key ?? null]);
}

export function migrateEvents(raw: string | null): Prefs {
  return { ...defaultPrefs(), events: parsePrefs(raw).events };
}

export function defaultPrefs(): Prefs {
  return {
    version: 1,
    telegram: { linked: false, handle: null },
    events: { new: true, approval: true, unlocked: true, executed: true, health: true },
    test: null,
  };
}

export function parsePrefs(raw: string | null): Prefs {
  const base = defaultPrefs();
  if (raw === null) return base;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return base;
  }
  if (typeof data !== "object" || data === null) return base;
  const d = data as Record<string, unknown>;
  const t = d.telegram as Record<string, unknown> | undefined;
  if (t && typeof t === "object") {
    const handle = typeof t.handle === "string" && /^@[A-Za-z0-9_]{1,32}$/.test(t.handle) ? t.handle : null;
    base.telegram = { linked: t.linked === true && handle !== null, handle: t.linked === true ? handle : null };
  }
  const e = d.events as Record<string, unknown> | undefined;
  if (e && typeof e === "object") for (const { id } of EVENTS) if (typeof e[id] === "boolean") base.events[id] = e[id] as boolean;
  const test = d.test as Record<string, unknown> | null | undefined;
  if (base.telegram.linked && test && typeof test === "object" && typeof test.at === "number" && Number.isSafeInteger(test.at) && test.at > 0 && test.at <= 8.64e15 && typeof test.ok === "boolean") base.test = { at: test.at, ok: test.ok };
  return base;
}

export function serializePrefs(p: Prefs): string {
  return JSON.stringify(p);
}

/** The local event choices in display order. No server registration is implied. */
export function subscribed(p: Prefs): PushType[] {
  return EVENTS.filter((e) => p.events[e.id]).map((e) => e.type);
}

/** What the Settings row shows for this screen. */
export function summary(p: Prefs): string {
  return `${subscribed(p).length} of ${EVENTS.length} selected`;
}

/** "Test sent 14:02": 24-hour clock in the given zone, the date added when it is not today. */
export function testLine(test: NonNullable<Prefs["test"]>, now: number, timeZone?: string): string {
  const opts = timeZone ? { timeZone } : {};
  const hm = new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", ...opts }).format(test.at);
  const day = (ms: number) => new Intl.DateTimeFormat("en-GB", { year: "numeric", month: "numeric", day: "numeric", ...opts }).format(ms);
  if (day(test.at) === day(now)) return `Test sent ${hm}`;
  const date = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", ...opts }).format(test.at);
  return `Test sent ${date} ${hm}`;
}
