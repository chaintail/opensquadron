import assert from "node:assert/strict";
import { test } from "node:test";
import { unavailablePair } from "./pair.ts";

for (const [problem, message] of [
  ["secondMissing", "Set a second independent RPC endpoint in Connection settings."],
  ["sameHost", "The two RPC endpoints must come from two different providers."],
  ["invalid", "Check the RPC endpoints in Connection settings. Use HTTPS URLs."],
] as const) {
  test(`invalid provider pair refuses every read before RPC (${problem})`, async () => {
    const provider = unavailablePair({ ok: false, problem });
    const context = { signal: new AbortController().signal };
    await assert.rejects(provider.read("useSquadrons", {}, context), { message });
    await assert.rejects(provider.read("useVenueMarkets", {}, context), { message });
  });
}
