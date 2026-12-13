import { test } from "node:test";
import assert from "node:assert/strict";
import { previousPage, scrubPrevious } from "./navigationHistory.ts";

test("leave draft terms out of every back link including invalid and stale drafts", () => {
  for (const flow of ["draft", "send", "swap", "positions", "hedge"]) {
    const path = "/s/abc/" + flow;
    for (const suffix of ["#d=bytes&expiresAt=1", "?d=bytes", "?expiresAt=123", "?other=1#damaged", "#d="]) {
      const current = path + suffix;
      assert.equal(previousPage(current), path);
      assert.deepEqual(scrubPrevious({ osPrev: current, id: 4 }), { osPrev: path, id: 4 });
    }
  }
  assert.equal(previousPage("/s/abc/draft?mint=SOL"), "/s/abc/draft");
});

test("normal searches, recipient filters and non-draft fragments keep their previous page", () => {
  for (const value of ["/", "/settings#rpc", "/s/abc/proposals?state=active", "/s/abc/send?mint=SOL&vault=1"]) {
    const state = { osPrev: value };
    assert.equal(previousPage(value), value);
    assert.equal(scrubPrevious(state), state);
  }
  assert.equal(scrubPrevious(null), null);
  assert.equal(previousPage("//foreign.invalid"), "/");
  assert.equal(previousPage("https://foreign.invalid"), "/");
});
