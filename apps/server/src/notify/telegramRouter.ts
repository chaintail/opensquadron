import { Router } from "express";
import { z } from "zod";
import { AddressSchema } from "@opensquadron/contracts";
import { HttpError, sessionFrom, type CoreServices } from "../core/index.ts";
import { pairing, pairingEvents, sessionProof, type TelegramBinding } from "./telegram.ts";
import type { NotificationStore } from "./store.ts";

const identity = z.strictObject({ multisig: AddressSchema });
const eventList = z.array(z.enum(pairingEvents)).min(1).max(pairingEvents.length)
  .refine(events => new Set(events).size === events.length);
const ticket = identity.extend({ ticket: z.string().regex(/^[A-Za-z0-9_-]{32}$/) });
const begin = identity.extend({ events: eventList });
const verification = ticket.extend({ code: z.string().regex(/^[0-9]{8}$/) });
const consent = ticket.extend({ events: eventList, consent: z.literal(true) });

function parse<T>(schema: z.ZodType<T>, input: unknown) {
  const result = schema.safeParse(input);
  if (!result.success) throw new HttpError(400, "INVALID_PAIRING", "Review the squadron and alert choices.");
  return result.data;
}

export function managementError(error: unknown): never {
  if (error instanceof Error && error.message === "TARGET_OWNED") {
    throw new HttpError(409, "TARGET_OWNED", "This destination is already in use.");
  }
  if (error instanceof Error && error.message === "DEVICE_LIMIT") {
    throw new HttpError(429, "DEVICE_LIMIT", "Remove an old destination before adding another.");
  }
  throw error;
}

export function telegramRouter(core: CoreServices, store: NotificationStore, binding: TelegramBinding | undefined,
  now: () => number) {
  const router = Router();
  const pending = binding && pairing(store, binding, now);
  const capability = binding ? { available: true, username: binding.username } : { available: false };
  router.use((_req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
  // Capability discovery neither identifies a destination nor prompts for a signature.
  router.get("/availability", (_req, res) => res.json(capability));
  router.get("/", core.auth.requireSession, (req, res) => {
    const { multisig } = parse(identity, req.query);
    const status = store.telegram(sessionFrom(res).address, multisig, binding?.scope);
    res.json({ ...capability, ...status });
  });
  // An owner can turn off their own alerts after losing membership or after a channel is disabled.
  router.delete("/", core.auth.requireSession, (req, res) => {
    const { multisig } = parse(identity, req.body);
    const wallet = sessionFrom(res).address;
    pending?.forget(wallet, multisig);
    store.removeTelegram(wallet, multisig);
    res.status(204).end();
  });
  if (!pending) return router;

  router.post("/webhook", (req, res) => {
    const reply = pending.receive(req.get("X-Telegram-Bot-Api-Secret-Token"), req.body);
    if (reply) res.json(reply);
    else res.status(204).end();
  });
  const member = core.auth.requireMember(req => req.body?.multisig);
  router.post("/link", member, (req, res) => {
    const { multisig, events } = parse(begin, req.body);
    const { address, expiresAt } = sessionFrom(res);
    const owner = { wallet: address, multisig, session: sessionProof(req.get("authorization")!) };
    res.status(201).json(pending.begin(owner, events, expiresAt));
  });
  router.delete("/link", core.auth.requireSession, (req, res) => {
    const { multisig, ticket: id } = parse(ticket, req.body);
    pending.cancel({ wallet: sessionFrom(res).address, multisig, session: sessionProof(req.get("authorization")!) }, id);
    res.status(204).end();
  });
  router.post("/verify", core.auth.requireSession, (req, res) => {
    const { multisig, ticket: id, code } = parse(verification, req.body);
    const owner = { wallet: sessionFrom(res).address, multisig, session: sessionProof(req.get("authorization")!) };
    res.json(pending.verify(owner, id, code));
  });
  router.post("/confirm", member, (req, res) => {
    const { multisig, ticket: id, events } = parse(consent, req.body);
    const wallet = sessionFrom(res).address;
    try { pending.confirm({ wallet, multisig, session: sessionProof(req.get("authorization")!) }, id, events); }
    catch (error) { managementError(error); }
    res.status(201).json({ ...capability, ...store.telegram(wallet, multisig, binding!.scope) });
  });
  return router;
}
