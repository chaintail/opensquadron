import { test } from "node:test";
import assert from "node:assert/strict";
import { EndpointBehindError } from "@opensquadron/solana";
import { LiveDataError } from "../../data/live/index.ts";
import {
  confirmPendingSquadron,
  emptyBook,
  markPendingSquadron,
  parseBook,
  pendingSquadronOf,
  PENDING_TTL_MS,
  serializeBook,
} from "./book.ts";
import { classifyDiscover, classifyExtraRow, classifyPreview, classifySquadronsList } from "./state.ts";

const A = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const SIG = "8XS7NbrzStPTWeq6Kj5urxHAUhWBvWpghcmPhUcErptK2PwNxFT1Cec3SgVCHnTdqkpJrktnfftdUmCpnpHgvQY";
const BEHIND = new EndpointBehindError({
  endpoint: "https://solana-rpc.publicnode.com/",
  minContextSlot: 477_660_065,
  observedSlot: 477_660_061,
  slotsBehind: 4,
  attempts: 4,
  elapsedMs: 7_000,
});

test("book tracks newly created pending squadrons with signature across storage and clears once confirmed", () => {
  const t0 = 1_700_000_000_000;
  const marked = markPendingSquadron(emptyBook(), A, SIG, t0);
  assert.deepEqual(marked.added, [A]);
  assert.deepEqual(pendingSquadronOf(marked, A, t0 + 1_000), { signature: SIG, createdAt: t0 });

  // Survives localStorage serialization.
  const reloaded = parseBook(serializeBook(marked));
  assert.deepEqual(pendingSquadronOf(reloaded, A, t0 + 1_000), { signature: SIG, createdAt: t0 });

  // Expires after PENDING_TTL_MS so stale entries never stick forever.
  assert.equal(pendingSquadronOf(reloaded, A, t0 + PENDING_TTL_MS + 1), null);

  // Cleared once both endpoints serve the account.
  const confirmed = confirmPendingSquadron(reloaded, A);
  assert.equal(pendingSquadronOf(confirmed, A, t0 + 1_000), null);
  assert.deepEqual(confirmed.added, [A]);
  assert.deepEqual(parseBook(serializeBook(confirmed)), confirmed);
});

test("S03 list, ExtraRow, AddSheet preview and discovery treat EndpointBehindError as checking/stale, never invalid/error/empty", () => {
  // S03 list: behind with no rows -> loading + autoRecheck (never error or empty).
  assert.deepEqual(
    classifySquadronsList({ isPending: false, isError: true, error: BEHIND, hasRows: false }),
    { kind: "loading", autoRecheck: true },
  );
  // S03 list: behind with rows -> stale + autoRecheck.
  assert.deepEqual(
    classifySquadronsList({ isPending: false, isError: true, error: BEHIND, hasRows: true }),
    { kind: "stale", autoRecheck: true },
  );
  // S03 list: real error with no rows -> error without autoRecheck.
  assert.deepEqual(
    classifySquadronsList({ isPending: false, isError: true, error: new Error("down"), hasRows: false }),
    { kind: "error", autoRecheck: false },
  );

  // S03 ExtraRow: newly created pending squadron stays confirming with autoRecheck on both BEHIND and NOT_FOUND, never error.
  const pending = { signature: SIG, createdAt: 1_700_000_000_000 };
  assert.deepEqual(
    classifyExtraRow({ hasSnap: false, isError: true, error: BEHIND, pending }),
    { kind: "confirming", autoRecheck: true },
  );
  assert.deepEqual(
    classifyExtraRow({ hasSnap: false, isError: true, error: new Error("Account not found: x"), pending }),
    { kind: "confirming", autoRecheck: true },
  );
  // Real mismatch is NEVER masked as confirming.
  assert.deepEqual(
    classifyExtraRow({ hasSnap: false, isError: true, error: new LiveDataError("ENDPOINT_MISMATCH", "Stop"), pending }),
    { kind: "error", autoRecheck: false },
  );
  // Non-pending row hitting BEHIND stays checking with autoRecheck.
  assert.deepEqual(
    classifyExtraRow({ hasSnap: false, isError: true, error: BEHIND, pending: null }),
    { kind: "checking", autoRecheck: true },
  );
  // Once snapshot arrives from both endpoints, row becomes ready immediately without reload.
  assert.deepEqual(
    classifyExtraRow({ hasSnap: true, isError: false, error: null, pending }),
    { kind: "ready", autoRecheck: false },
  );

  // AddSheet preview: BEHIND must stay loading with autoRecheck, NEVER "That is not a Squads multisig."
  assert.deepEqual(
    classifyPreview({ isPending: false, isError: true, error: BEHIND }),
    { kind: "loading", autoRecheck: true },
  );
  assert.deepEqual(
    classifyPreview({ isPending: false, isError: true, error: new LiveDataError("NOT_FOUND", "Not found") }),
    { kind: "invalid", autoRecheck: false },
  );

  // Discovery (S03 AddSheet.Discover and S01 Discovered): BEHIND stays loading (when 0 rows) or ready (when cached) with autoRecheck.
  assert.deepEqual(
    classifyDiscover({ isPending: false, isError: true, error: BEHIND, count: 0 }),
    { kind: "loading", autoRecheck: true },
  );
  assert.deepEqual(
    classifyDiscover({ isPending: false, isError: true, error: BEHIND, count: 2 }),
    { kind: "ready", autoRecheck: true },
  );
  assert.deepEqual(
    classifyDiscover({ isPending: false, isError: true, error: new Error("down"), count: 0 }),
    { kind: "error", autoRecheck: false },
  );
});

test("an unavailable read cannot rule out a valid squadron", () => {
  const preview = (error: Error) => classifyPreview({ isPending: false, isError: true, error });
  assert.equal(preview(new Error("Offline")).kind, "error");
  assert.equal(preview(new LiveDataError("RATE_LIMITED", "Busy")).kind, "error");
  assert.equal(preview(new Error(`Invalid Squads owner: ${A}`)).kind, "invalid");
  assert.equal(preview(new Error(`Invalid Multisig discriminator: ${A}`)).kind, "invalid");
});
