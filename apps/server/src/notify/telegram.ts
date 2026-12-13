import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { Address, PushType } from "@opensquadron/contracts";
import { HttpError } from "../core/errors.ts";
import type { NotificationStore } from "./store.ts";

export interface TelegramConfig {
  botToken: string;
  pairing?: { username: string; webhookSecret: string };
}
export interface TelegramBinding { username: string; scope: string; secretDigest: Buffer }
export const pairingEvents = ["proposal.new", "proposal.approved", "proposal.unlocked", "proposal.executed"] as const;
const ttl = 5 * 60_000;
const hash = (text: string) => createHash("sha256").update(text).digest();
const conflict = () => new HttpError(409, "PAIRING_EXPIRED", "Start a new link from this wallet.");
const badProof = () => new HttpError(400, "PAIRING_CODE", "Check the private chat code and try again.");
const limited = () => new HttpError(429, "PAIRING_LIMIT", "Wait before requesting another code.");

export function telegramBinding(config?: TelegramConfig): TelegramBinding | undefined {
  if (!config?.pairing) return undefined;
  const { username, webhookSecret } = config.pairing;
  const account = config.botToken.split(":")[0]!;
  if (!/^[A-Za-z][A-Za-z0-9_]{1,28}bot$/i.test(username) || !/^[a-zA-Z0-9_-]{32,256}$/.test(webhookSecret)
    || !/^[1-9][0-9]{0,15}:[A-Za-z0-9_-]{20,128}$/.test(config.botToken)) {
    throw new Error("Invalid Telegram notification configuration");
  }
  return { username, scope: hash("telegram/" + account).toString("hex"), secretDigest: hash(webhookSecret) };
}

interface Owner { wallet: Address; multisig: Address; session: string }
interface Pending extends Owner {
  issuedAt: number;
  expiresAt: number;
  events: PushType[];
  attempts: number;
  target?: string;
  code?: Buffer;
  verified?: boolean;
}
export function sessionProof(header: string): string {
  return hash(header).toString("hex");
}
const object = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));

// Only verifiable private messages can supply a destination. No destination or OTP is returned to the browser.
export function pairing(store: NotificationStore, binding: TelegramBinding, now: () => number) {
  const pending = new Map<string, Pending>();
  const recent = new Map<number, number>();
  function prune() {
    const time = now();
    for (const [id, p] of pending) if (p.expiresAt <= time) pending.delete(id);
    for (const [id, until] of recent) if (until <= time) recent.delete(id);
  }
  function forget(wallet: string, multisig: string) {
    for (const [id, p] of pending) if (p.wallet === wallet && p.multisig === multisig) pending.delete(id);
  }
  function get(owner: Owner, ticket: string) {
    prune();
    const p = pending.get(ticket);
    if (!p || p.wallet !== owner.wallet || p.multisig !== owner.multisig || p.session !== owner.session) throw conflict();
    return p;
  }
  return {
    forget,
    begin(owner: Owner, events: PushType[], sessionExpiry: number) {
      prune();
      const issuedAt = now();
      const previous = [...pending.values()].filter(p => p.wallet === owner.wallet);
      if (previous.some(p => p.multisig === owner.multisig && p.issuedAt + 5000 > issuedAt)) throw limited();
      forget(owner.wallet, owner.multisig);
      if (pending.size >= 500 || previous.filter(p => p.multisig !== owner.multisig).length >= 4) throw limited();
      const ticket = randomBytes(24).toString("base64url");
      const expiresAt = Math.min(issuedAt + ttl, sessionExpiry);
      if (expiresAt <= issuedAt) throw conflict();
      pending.set(ticket, { ...owner, events: [...events], expiresAt, issuedAt, attempts: 0 });
      return { wallet: owner.wallet, multisig: owner.multisig, events, ticket, expiresAt,
        botUrl: `https://t.me/${binding.username}?start=${ticket}` };
    },
    cancel(owner: Owner, ticket: string) {
      get(owner, ticket);
      pending.delete(ticket);
    },
    verify(owner: Owner, ticket: string, code: string) {
      const p = get(owner, ticket);
      if (p.verified) throw conflict();
      if (!p.target || !p.code || !timingSafeEqual(hash(code), p.code)) {
        if (++p.attempts >= 5) { pending.delete(ticket); throw conflict(); }
        throw badProof();
      }
      p.verified = true;
      p.code = undefined;
      return { wallet: p.wallet, multisig: p.multisig, events: p.events, verified: true, expiresAt: p.expiresAt };
    },
    confirm(owner: Owner, ticket: string, events: PushType[]) {
      const p = get(owner, ticket);
      if (!p.verified || !p.target || JSON.stringify(events) !== JSON.stringify(p.events)) throw conflict();
      const target = p.target;
      pending.delete(ticket);
      store.transaction(() => {
        // Replace only this wallet's subscription on this squadron. A conflict rolls back the previous record.
        store.removeTelegram(p.wallet, p.multisig);
        store.register(p.wallet, { channel: "telegram", target, multisig: p.multisig, events: p.events },
          { scope: binding.scope, registeredAt: now() });
      });
    },
    receive(secret: string | undefined, body: unknown) {
      if (!secret || secret.length > 256 || !timingSafeEqual(hash(secret), binding.secretDigest)) {
        throw new HttpError(404, "NOT_FOUND", "This route is unavailable.");
      }
      prune();
      if (!object(body) || !Number.isSafeInteger(body.update_id) || !object(body.message)) return;
      const m = body.message;
      if (!object(m.chat) || m.chat.type !== "private" || !object(m.from) || m.from.is_bot !== false
        || typeof m.chat.id !== "number" || !Number.isSafeInteger(m.chat.id) || m.chat.id <= 0 || m.from.id !== m.chat.id
        || typeof m.text !== "string" || m.text.length > 100 || "forward_origin" in m || "forward_from" in m
        || "via_bot" in m || "sender_chat" in m || typeof m.date !== "number" || !Number.isSafeInteger(m.date)) return;
      const id = body.update_id as number;
      const time = now();
      if (recent.has(id) || m.date * 1000 < time - ttl || m.date * 1000 > time + 30_000) return;
      const target = String(m.chat.id);
      function answer(text: string) {
        recent.set(id, time + 2 * ttl);
        if (recent.size > 4096) recent.delete(recent.keys().next().value!);
        return { method: "sendMessage", chat_id: target, text, protect_content: true,
          link_preview_options: { is_disabled: true } };
      }
      if (m.text === "/stop") {
        for (const [ticket, p] of pending) if (p.target === target) pending.delete(ticket);
        store.stopTelegram(target, binding.scope, m.date * 1000 + 999);
        return answer("Stopped the OpenSquadron alerts that were active when you sent /stop.");
      }
      const token = /^\/start ([a-zA-Z0-9_-]{32})$/.exec(m.text)?.[1];
      if (!token) return;
      const p = pending.get(token);
      if (!p || p.target || m.date * 1000 + 999 < p.issuedAt) return;
      const code = String(randomInt(10_000_000, 100_000_000));
      p.target = target;
      p.code = hash(code);
      return answer(`OpenSquadron code ${code}\nEnter it only where you requested alerts. Never share this code. Nothing is connected until you confirm in the app. Send /stop to turn off all alerts here.`);
    },
  };
}
