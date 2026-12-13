import { test } from "node:test";
import assert from "node:assert/strict";
import { bookKey, LEGACY_BOOK_KEY, parseBook, pendingSquadronOf, roster } from "../../src/features/squadrons/book.ts";
import { parseArgs } from "./config.ts";
import { createdSquadronBook, LIST_CHECK_BOOK_KEY, summarizeRpcExchange } from "./list-check.ts";

const MULTISIG = "Bg2DdGDoQKbWwguu9qLs8qPDhm7mvgoM9Wn68noBWgim";
const MEMBER = "Bde9T1VuhUYqrXzqrtJem9fmmvAdDTehqpbGfTsqjSn1";
const SIG = "3dX4VsDo3Eke4aRamp6XKwaF224WjM7snQYkaDfozDiuMv63v9fNDnqzpKcXDPBzhpLrzBjJm2iFVWmu4MJwrSQe";

test("list-check seeds only the Mainnet roster and preserves discovery after creation", () => {
  assert.equal(LIST_CHECK_BOOK_KEY, bookKey("mainnet-beta"));
  assert.notEqual(LIST_CHECK_BOOK_KEY, bookKey("devnet"));
  assert.notEqual(LIST_CHECK_BOOK_KEY, LEGACY_BOOK_KEY);
  const book = parseBook(createdSquadronBook(MULTISIG, null, 1_800_000_000_000));
  assert.deepEqual(roster(book, [MEMBER]), { active: [MULTISIG, MEMBER], archived: [] });
  assert.equal(book.current, MULTISIG);
  assert.equal(book.pending, undefined);
});

test("list-check can also reproduce a pending creation with its signature", () => {
  const now = 1_800_000_000_000;
  const book = parseBook(createdSquadronBook(MULTISIG, SIG, now));
  assert.deepEqual(roster(book, []), { active: [MULTISIG], archived: [] });
  assert.equal(book.current, MULTISIG);
  assert.deepEqual(pendingSquadronOf(book, MULTISIG, now), { signature: SIG, createdAt: now });
});

test("list-check records each read's method, error, slot and whether the squadron account was there", () => {
  const body = JSON.stringify([
    { jsonrpc: "2.0", id: 1, method: "getMultipleAccounts", params: [[MULTISIG, MEMBER], { encoding: "base64" }] },
    { jsonrpc: "2.0", id: 2, method: "getProgramAccounts", params: ["prog", {}] },
    { jsonrpc: "2.0", id: 3, method: "getAccountInfo", params: [MULTISIG, {}] },
  ]);
  const res = JSON.stringify([
    { jsonrpc: "2.0", id: 2, error: { code: -32016, message: "Minimum context slot has not been reached" } },
    { jsonrpc: "2.0", id: 1, result: { context: { slot: 9 }, value: [{ data: ["", "base64"] }, null] } },
    { jsonrpc: "2.0", id: 3, result: { context: { slot: 10 }, value: null } },
  ]);
  assert.deepEqual(summarizeRpcExchange("https://rpc.example/v1/rpc", 200, body, res, [MULTISIG]), [
    { host: "rpc.example", method: "getMultipleAccounts", status: 200, slot: 9, count: 2, watched: { [MULTISIG]: "present" } },
    { host: "rpc.example", method: "getProgramAccounts", status: 200, error: "-32016 Minimum context slot has not been reached" },
    { host: "rpc.example", method: "getAccountInfo", status: 200, slot: 10, watched: { [MULTISIG]: "absent" } },
  ]);
  assert.deepEqual(summarizeRpcExchange("https://rpc.example/", 403, JSON.stringify({ id: 1, method: "getSlot" }), "Forbidden", []), [
    { host: "rpc.example", method: "getSlot", status: 403, error: "response is not JSON (Forbidden)" },
  ]);
});

test("list-check takes a member and a signature, holds no key file and refuses the real-funds flag", () => {
  const env = { OSQ_MEMBER1_KEY_FILE: "/k1", OSQ_MEMBER2_KEY_FILE: "/k2", OSQ_RENT_PAYER_KEY_FILE: "/k3" };
  const config = parseArgs(["--mode", "list-check", "--multisig", MULTISIG, "--member", MEMBER, "--signature", SIG], env);
  assert.equal(config.mode, "list-check");
  assert.equal(config.multisig, MULTISIG);
  assert.equal(config.listMember, MEMBER);
  assert.equal(config.listSignature, SIG);
  assert.equal(config.keyFiles, null);
  assert.throws(() => parseArgs(["--mode", "list-check", "--multisig", MULTISIG, "--i-understand-real-funds"], {}), /read-only/);
  assert.throws(() => parseArgs(["--mode", "read", "--member", MEMBER], {}), /list-check only/);
  assert.throws(() => parseArgs(["--mode", "list-check", "--signature", "not-a-signature"], {}), /signature/);
});
