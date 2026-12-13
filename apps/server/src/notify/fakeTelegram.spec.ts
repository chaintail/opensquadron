import { randomBytes } from "node:crypto";
import { telegramBinding } from "./telegram.ts";

// Test-only credentials, generated for the lifetime of the process. All transports are injected.
export function fakeTelegram(account = 100) {
  const pairing = { username: "OfflineFixtureBot", webhookSecret: randomBytes(32).toString("base64url") };
  const config = { pairing, botToken: account + ":" + randomBytes(24).toString("base64url") };
  return { config, pairing, binding: telegramBinding(config)! };
}
