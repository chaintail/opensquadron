import { createHash } from "node:crypto";
import { AddressSchema, PushPayloadSchema, PushTypeSchema, U64Schema } from "@opensquadron/contracts";
import type { Address, Notification, PushType, Severity } from "@opensquadron/contracts";
import { describePush } from "@opensquadron/decode";

export function notificationMessage(input: {
  type: PushType; multisig: Address; index?: string; market?: string;
  /** Stable source-event identity; required for repeatable health, policy and audit events. */
  eventId: string; webOrigin: string; severity?: Severity;
  /** Optional body override (e.g. `audit.verdict` carrying verdict word and deciding reason). */
  body?: string;
}) {
  AddressSchema.parse(input.multisig); PushTypeSchema.parse(input.type);
  if (input.index !== undefined) U64Schema.parse(input.index);
  if (!input.eventId || input.eventId.length > 512) throw new Error("A bounded source event identity is required");
  if (input.body !== undefined && (input.body.length === 0 || input.body.length > 2000)) {
    throw new Error("A bounded notification body is required");
  }
  const origin = new URL(input.webOrigin);
  if (origin.protocol !== "https:" || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) {
    throw new Error("Notification links require an HTTPS origin");
  }
  const wording = describePush(input.type, { index: input.index, market: input.market });
  const body = input.body ?? wording.lines.join("\n");
  const payload = PushPayloadSchema.parse({ type: input.type, multisig: input.multisig,
    ...(input.index === undefined ? {} : { index: input.index }), title: wording.title, body });
  const dedupeKey = createHash("sha256").update(JSON.stringify([input.multisig, input.index ?? null, input.type, input.eventId])).digest("hex");
  const notification: Notification = { type: input.type, title: payload.title, body: payload.body,
    severity: input.severity ?? "info", dedupeKey,
    link: `${origin.origin}/s/${input.multisig}${input.index === undefined ? "" : `/proposals/${input.index}`}` };
  return { payload, notification };
}
