import { test } from "node:test";
import assert from "node:assert/strict";
import type { PoolLiquidity, RiskReport, SquadronSnapshot } from "@opensquadron/contracts";
import type { Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import { checkPolicy, evaluate, preparePolicy } from "@opensquadron/policy";
import { createFixtureData } from "../../data/fixture/index.ts";
import { decodeBase58 } from "../../app/address.ts";
import {
  DEFAULT_POLICY,
  base58Encode,
  bodyOf,
  deepestPoolUsd,
  draftFrom,
  exportName,
  isHumanMember,
  onChainRows,
  percentToBps,
  policyRows,
  signedPolicy,
  tailValue,
  validateDraft,
} from "./model.ts";

const data = createFixtureData();
const snapshot: SquadronSnapshot = data.snapshot;
const treasurer = snapshot.members[0]!.key;

/** A treasury over its limits: SOL at 81% of value against a 60% cap, runway under its floor. */
const risk: RiskReport = {
  ...data.risk,
  liquidReservesUsd: "200",
  concentration: [
    { asset: "SOL", sharePct: "80.4" },
    { asset: "JUP", sharePct: "12" },
  ],
  exposure: [{ asset: "SOL", spotUsd: "1000", perpUsd: "-350", netUsd: "650", grossUsd: "1350", navSharePct: "80" }],
  leverage: "1.2",
};

const body: PolicyBody = {
  ...DEFAULT_POLICY,
  version: 3,
  monthlySpendUsd: "40",
  minRunwayMonths: 6,
  maxSingleAssetPct: 60,
  hedgeBandPct: [{ symbol: "SOL", min: 50, max: 65 }],
  maxLeverage: "2",
};
const policy: Policy = { ...body, hash: "9f2c41ab".padEnd(64, "0"), signedBy: treasurer, sig: "1".repeat(64) };

test("a shown figure never lands on the passing side of a breach", () => {
  const rows = policyRows(policy, evaluate(policy, { snapshot, risk: { ...risk, concentration: [{ asset: "SOL", sharePct: "60.01" }] } }));
  const sol = rows.find((r) => r.key === "singleAsset-SOL")!;
  assert.equal(sol.state, "breach");
  assert.equal(sol.current, "SOL 61%");
});

test("a runway a hair under its floor never reads as the floor", () => {
  const rows = policyRows(policy, evaluate(policy, { snapshot, risk: { ...risk, liquidReservesUsd: "239.9" } }));
  const runway = rows.find((r) => r.key === "runway")!;
  assert.equal(runway.state, "breach");
  assert.equal(runway.current, "5.9 months");
});

test("an agent that can vote is a stop row on the chain group", () => {
  const voting: SquadronSnapshot = { ...snapshot, members: snapshot.members.map((m) => (m.kind === "agent" ? { ...m, vote: true } : m)) };
  const evals = evaluate(policy, { snapshot: voting, risk });
  const row = onChainRows(voting, evals, {}).find((r) => r.group === "agentPermission")!;
  assert.equal(row.state, "breach");
  assert.equal(row.current, "Can vote");
});

test("percent text becomes exact basis points", () => {
  assert.equal(percentToBps("0.5"), 50);
  assert.equal(percentToBps("0.50"), 50);
  assert.equal(percentToBps("1"), 100);
  assert.equal(percentToBps("100"), 10_000);
  assert.equal(percentToBps("0.01"), 1);
  assert.equal(percentToBps("100.01"), null);
  assert.equal(percentToBps("0.005"), null);
  assert.equal(percentToBps("-1"), null);
  assert.equal(percentToBps("1e2"), null);
  assert.equal(percentToBps(""), null);
});

test("the form says what is wrong next to the field", () => {
  const d = draftFrom(body);
  d.maxSingleAssetPct = "101";
  d.minRunwayMonths = "x";
  d.maxExecutionDiscountPct = "0.505";
  d.monthlySpendUsd = "-3";
  d.hedge = [{ symbol: "SOL", min: "70", max: "65" }];
  const v = validateDraft(d, body);
  assert.equal(v.body, null);
  assert.equal(v.errors.maxSingleAssetPct, "Enter a number from 1 to 100.");
  assert.equal(v.errors.minRunwayMonths, "Enter a number from 0 to 120.");
  assert.equal(v.errors.maxExecutionDiscountBps, "Enter a number from 0 to 100.");
  assert.equal(v.errors.monthlySpendUsd, "Enter a number from 0.");
  assert.equal(v.errors["hedgeBand-SOL-min"], "Min is above max.");
});

test("an edit keeps what the form does not show: allowed programs and the agent's actions", () => {
  const withPrograms: PolicyBody = { ...body, allowedPrograms: ["11111111111111111111111111111111"], agent: { mayPropose: true, maxProposalsPerDay: 3, actions: ["alert"] } };
  const d = draftFrom(withPrograms);
  d.maxProposalsPerDay = "5";
  const next = validateDraft(d, withPrograms).body!;
  assert.deepEqual(next.allowedPrograms, ["11111111111111111111111111111111"]);
  assert.deepEqual(next.agent, { mayPropose: true, maxProposalsPerDay: 5, actions: ["alert"] });
});

test("money stays an exact string through an edit", () => {
  const d = draftFrom(body);
  d.monthlySpendUsd = "1200.50";
  assert.equal(validateDraft(d, body).body?.monthlySpendUsd, "1200.5");
  d.monthlySpendUsd = "0.10";
  assert.equal(validateDraft(d, body).body?.monthlySpendUsd, "0.1");
});

test("base58 round-trips and keeps leading zero bytes", () => {
  const cases = [new Uint8Array([0, 0, 1, 2, 3]), new Uint8Array(64).fill(255), new Uint8Array([7]), crypto.getRandomValues(new Uint8Array(64))];
  for (const bytes of cases) assert.deepEqual(decodeBase58(base58Encode(bytes)), bytes);
  assert.equal(base58Encode(new Uint8Array([0, 0])), "11");
});

test("edit, sign, store: the policy that comes back has the same hash and passes the server's check", async () => {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const key = base58Encode(raw);
  const members = snapshot.members.map((m, i) => (i === 0 ? { ...m, key } : m));
  const snap: SquadronSnapshot = { ...snapshot, members };

  const edited = validateDraft({ ...draftFrom(body), maxSingleAssetPct: "55" }, body).body!;
  const { hash, message } = await preparePolicy(snap.multisig, edited);
  const signature = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(message)));
  const stored = signedPolicy(edited, hash, key, signature);

  const checked = await checkPolicy(stored, { multisig: snap.multisig, snapshot: snap, previous: { version: 3 } });
  assert.equal(checked.ok, true);
  // A reload reads the same document: the hash covers exactly the body the form built.
  const reread = JSON.parse(JSON.stringify(stored)) as Policy;
  assert.equal(reread.hash, hash);
  assert.deepEqual(bodyOf(reread), edited);
  assert.equal(exportName(reread), `policy-v4-${hash.slice(0, 8)}.json`);
  assert.equal(isHumanMember(snap, key), true);
  assert.equal(isHumanMember(snap, "33oevG4WYMgLNRwQ6HqdiNV4oztmkfXnF2hPYNqGMapw"), false); // the agent key signs nothing
  assert.equal(isHumanMember(snap, null), false);
});

test("liquidity value sits below mark value and the gap reads in percent of mark", () => {
  const mint = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
  const pool = (reserveUsd: string): PoolLiquidity => ({ pool: "P", dex: "Raydium", baseMint: mint, quoteMint: "USDC", reserveUsd, volume24hUsd: "1", source: "dexscreener", observedAt: 0 });
  // token-side reserve 5,000; selling 1,000 realises 1000 * 5000 / 6000 = 833.33, 16.7% under mark
  const t = tailValue("1000", [pool("10000")], mint);
  assert.equal(t?.liquidity, "833.33333333");
  assert.equal(t?.gap, "−16.7%");
  assert.equal(tailValue("1000", [], mint), null);
  assert.equal(deepestPoolUsd([pool("10"), pool("4210000"), pool("99")]), "4210000");
  assert.equal(deepestPoolUsd([]), null);
});

test("editing another rule preserves exact signed amounts even beyond the editor precision", () => {
  const precise = { ...body, monthlySpendUsd: "1250.0001", maxLeverage: "2.000" };
  const draft = draftFrom(precise);
  draft.maxSingleAssetPct = "72";
  assert.deepEqual(validateDraft(draft, precise).body, { ...precise, version: precise.version + 1, maxSingleAssetPct: 72 });
});
