import { isAddress } from "../../app/address.ts";
import type { MemberFetch } from "../connect/memberSession.ts";
import { EVENTS } from "./store.ts";

export const TELEGRAM_EVENTS = EVENTS.filter(event => event.type !== "position.health");
export type EventType = (typeof TELEGRAM_EVENTS)[number]["type"];
export type Availability = { available: true; username: string } | { available: false; management: boolean };
export interface Subscription {
  registered: boolean;
  linked: boolean;
  events: readonly EventType[];
  capability: Availability;
}
export interface Challenge {
  readonly username: string;
  readonly ticket: string;
  readonly botUrl: string;
  readonly expiresAt: number;
  readonly events: readonly EventType[];
}

const messages = {
  code: "That code didn’t match. Check the eight digits in your private chat.",
  expired: "This link has expired. Start again to get a new one.",
  member: "Only current squadron members can turn on alerts. You can still remove your own alerts.",
  session: "Your session ended. Sign in to check the current settings.",
  unavailable: "Telegram alerts are unavailable on this server.",
  offline: "Couldn’t reach the server. Check your connection and try again.",
  busy: "Too many requests. Wait a moment before trying again.",
  limit: "Remove an old destination before adding another.",
  taken: "This chat is already connected to another wallet for this squadron.",
  invalid: "Couldn’t verify the server response. Check the current settings before trying again.",
} as const;

export class AlertError extends Error {
  readonly reason: keyof typeof messages;
  constructor(reason: keyof typeof messages) {
    super(messages[reason]);
    this.name = "AlertError";
    this.reason = reason;
  }
}

const fail = (): never => { throw new AlertError("invalid"); };
const endpoint = "/v1/notify/telegram";

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : fail();
}

function eventsOf(value: unknown, allowEmpty = false): readonly EventType[] {
  if (!Array.isArray(value) || (!allowEmpty && !value.length) || value.length > TELEGRAM_EVENTS.length ||
    new Set(value).size !== value.length || value.some(type => !TELEGRAM_EVENTS.some(e => e.type === type))) fail();
  return Object.freeze([...(value as EventType[])]);
}

function sameEvents(input: unknown, expected: readonly EventType[]) {
  const events = eventsOf(input);
  if (events.length !== expected.length || events.some((type, i) => type !== expected[i])) fail();
}

function capability(value: unknown): Availability {
  const data = object(value);
  if (data.available === false && data.username === undefined &&
    (data.management === undefined || typeof data.management === "boolean")) {
    return { available: false, management: data.management !== false };
  }
  if (data.available === true && typeof data.username === "string" && /^[A-Za-z][A-Za-z0-9_]{1,28}bot$/i.test(data.username)) {
    return { available: true, username: data.username };
  }
  return fail();
}

async function call(fetcher: MemberFetch, server: string, signal: AbortSignal,
  method: "GET" | "POST" | "DELETE", path: string, status: number, body?: unknown) {
  const url = server + endpoint + path;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  deadline.throwIfAborted();
  let response: Response;
  try {
    response = await fetcher(url, {
      method, redirect: "error", credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store", signal: deadline,
      headers: { Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch { throw new AlertError("offline"); }
  if (response.redirected || (response.url && response.url !== url)) fail();
  if (response.status === 401) throw new AlertError("session");
  if (response.status === 403) throw new AlertError("member");
  if ([404, 405, 501].includes(response.status)) throw new AlertError("unavailable");
  if (response.status >= 500 || deadline.aborted) throw new AlertError("offline");
  if (response.status === status && status === 204) return {};
  let data: Record<string, unknown> = {};
  try {
    if (Number(response.headers.get("content-length")) > 4096) fail();
    const raw = await response.text();
    if (raw.length > 4096 || deadline.aborted) fail();
    data = object(JSON.parse(raw));
  } catch {
    if (response.status !== 429) fail();
  }
  if (response.status !== status) {
    const code = (data.error as { code?: unknown } | undefined)?.code;
    if (code === "TARGET_OWNED") throw new AlertError("taken");
    if (code === "DEVICE_LIMIT") throw new AlertError("limit");
    if (code === "PAIRING_CODE") throw new AlertError("code");
    if (code === "PAIRING_EXPIRED") throw new AlertError("expired");
    if (response.status === 429) throw new AlertError("busy");
    fail();
  }
  return data;
}

/** Public capability check. No account, chat, subscription or cookie accompanies it. */
export async function availability(server: string, signal: AbortSignal, request: MemberFetch = globalThis.fetch): Promise<Availability> {
  try { return capability(await call(request, server, signal, "GET", "/availability", 200)); }
  catch (error) {
    if (error instanceof AlertError && error.reason === "unavailable") return { available: false, management: false };
    throw error;
  }
}

export function serverClient(server: string, fetcher: MemberFetch,
  context: { wallet: string; multisig: string; expiresAt: number; signal: AbortSignal }) {
  const { wallet, multisig, expiresAt, signal } = context;
  if (!server || !isAddress(wallet) || !isAddress(multisig) || !Number.isSafeInteger(expiresAt)) fail();
  let pending: Challenge | undefined;
  let verified = false;
  let revision = 0;
  const authorized = async (method: "GET" | "POST" | "DELETE", path: string, status: number, body?: unknown) => {
    if (Date.now() >= expiresAt) throw new AlertError("session");
    const data = await call(fetcher, server, signal, method, path, status, body);
    if (status !== 204 && (data.wallet !== wallet || data.multisig !== multisig)) fail();
    if (Date.now() >= expiresAt || signal.aborted) throw new AlertError("session");
    return data;
  };
  const subscription = (data: Record<string, unknown>): Subscription => {
    const cap = capability(data);
    const events = eventsOf(data.events, true);
    if (typeof data.linked !== "boolean" || typeof data.registered !== "boolean" ||
      data.linked !== (events.length > 0) || (data.linked && (!data.registered || !cap.available))) return fail();
    return { registered: data.registered, linked: data.linked, events, capability: cap };
  };
  const check = (challenge: Challenge) => {
    if (pending !== challenge || Date.now() >= challenge.expiresAt) throw new AlertError("expired");
  };
  return {
    async status() {
      return subscription(await authorized("GET", "?multisig=" + multisig, 200));
    },
    async begin(channel: Availability, selected: readonly EventType[]): Promise<Challenge> {
      if (!channel.available) throw new AlertError("unavailable");
      const events = eventsOf(selected);
      const serial = ++revision;
      pending = undefined;
      verified = false;
      const data = await authorized("POST", "/link", 201, { multisig, events });
      if (revision !== serial) throw new AlertError("expired");
      sameEvents(data.events, events);
      const { ticket, botUrl, expiresAt: until } = data;
      if (!/^[A-Za-z][A-Za-z0-9_]{1,28}bot$/i.test(channel.username) || typeof ticket !== "string" ||
        !/^[A-Za-z0-9_-]{32}$/.test(ticket) || botUrl !== `https://t.me/${channel.username}?start=${ticket}` ||
        typeof until !== "number" || !Number.isSafeInteger(until) || until <= Date.now() ||
        until > Math.min(expiresAt, Date.now() + 330_000)) return fail();
      pending = Object.freeze({ username: channel.username, ticket, botUrl, expiresAt: until, events });
      return pending;
    },
    async verify(challenge: Challenge, code: string) {
      check(challenge);
      if (verified || !/^\d{8}$/.test(code)) throw new AlertError("code");
      const data = await authorized("POST", "/verify", 200, { multisig, ticket: challenge.ticket, code });
      check(challenge);
      if (data.verified !== true || data.expiresAt !== challenge.expiresAt) fail();
      sameEvents(data.events, challenge.events);
      verified = true;
    },
    async confirm(challenge: Challenge, consent: boolean) {
      check(challenge);
      if (!verified || consent !== true) fail();
      pending = undefined;
      verified = false;
      const result = subscription(await authorized("POST", "/confirm", 201,
        { multisig, ticket: challenge.ticket, events: challenge.events, consent: true }));
      if (!result.linked || !result.capability.available || result.capability.username !== challenge.username) fail();
      sameEvents(result.events, challenge.events);
      return result;
    },
    async cancel(challenge: Challenge) {
      if (pending !== challenge) return;
      pending = undefined;
      verified = false;
      await authorized("DELETE", "/link", 204, { multisig, ticket: challenge.ticket });
    },
    async revoke() {
      ++revision;
      pending = undefined;
      verified = false;
      await authorized("DELETE", "", 204, { multisig });
    },
  };
}

export type TelegramClient = ReturnType<typeof serverClient>;
