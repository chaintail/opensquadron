import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { PoolLiquidity, RiskReport, SquadronSnapshot } from "@opensquadron/contracts";
import type { Policy, PolicyBody } from "@opensquadron/contracts/agentic";
import { checkPolicy, evaluate, preparePolicy } from "@opensquadron/policy";
import { createFixtureData } from "../../data/fixture/index.ts";
import { decodeBase58 } from "../../app/address.ts";
import {
  DEFAULT_POLICY,
  base58Encode,
  bodyOf,
  bpsPercent,
  breachCount,
  deepestPoolUsd,
  draftFrom,
  exportName,
  fixed,
  isHumanMember,
  onChainRows,
  percentToBps,
  policyRows,
  priceText,
  shortHash,
  signedPolicy,
  tailValue,
  validateDraft,
  wholeUsd,
} from "./model.ts";
import { ATTRIBUTION } from "./words.ts";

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

const keyed = (rows: { key: string }[]) => rows.map((r) => r.key);

test("the Policy group has the ten fields of the spec, in its order", () => {
  const evals = evaluate(policy, { snapshot, risk });
  const rows = policyRows(policy, evals);
  const groups = [...new Set(rows.map((r) => r.group))];
  assert.deepEqual(groups, ["monthlySpend", "runway", "singleAsset", "executionDiscount", "providerSpread", "poolImpact", "hedgeBand", "leverage", "agentMayPropose", "agentDailyProposals"]);
});

test("rules without a live state show the value and no glyph; live rules carry pass or breach", () => {
  const rows = policyRows(policy, evaluate(policy, { snapshot, risk }));
  for (const k of ["monthlySpend", "executionDiscount", "providerSpread", "poolImpact", "agentMayPropose", "agentDailyProposals"]) {
    assert.equal(rows.find((r) => r.key === k)?.state, "none", k);
  }
  assert.equal(rows.find((r) => r.key === "runway")?.state, "breach");
  assert.equal(rows.find((r) => r.key === "leverage")?.state, "pass");
});

test("figures read as the spec words them", () => {
  const rows = new Map(policyRows(policy, evaluate(policy, { snapshot, risk })).map((r) => [r.key, r]));
  assert.equal(rows.get("monthlySpend")?.current, "$40.00");
  assert.equal(rows.get("runway")?.current, "5.0 months"); // 200 / 40
  assert.equal(rows.get("runway")?.limit, "min 6 months");
  assert.equal(rows.get("singleAsset-SOL")?.current, "SOL 80%");
  assert.equal(rows.get("singleAsset-SOL")?.limit, "max 60%");
  assert.equal(rows.get("executionDiscount")?.limit, "max 0.50%");
  assert.equal(rows.get("providerSpread")?.limit, "max 1.00%");
  assert.equal(rows.get("hedgeBand-SOL")?.current, "SOL 35% hedged");
  assert.equal(rows.get("hedgeBand-SOL")?.limit, "50% to 65%");
  assert.equal(rows.get("leverage")?.current, "1.20x");
  assert.equal(rows.get("agentMayPropose")?.current, "No");
  assert.equal(rows.get("agentDailyProposals")?.limit, "max 3");
});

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

test("single asset rows put the breach first and keep the evaluator's order otherwise", () => {
  const rows = policyRows(policy, evaluate(policy, { snapshot, risk: { ...risk, concentration: [{ asset: "JUP", sharePct: "12" }, { asset: "SOL", sharePct: "80.4" }] } }));
  assert.deepEqual(keyed(rows.filter((r) => r.group === "singleAsset")), ["singleAsset-SOL", "singleAsset-JUP"]);
});

test("with no evaluation the rows keep their limits and show no state", () => {
  const rows = policyRows(policy, []);
  assert.equal(rows.length, 10);
  assert.ok(rows.every((r) => r.state === "none"));
  assert.equal(rows.find((r) => r.key === "singleAsset")?.limit, "max 60%");
});

test("the On-chain group has four settings read from the snapshot", () => {
  const evals = evaluate(policy, { snapshot, risk });
  const rows = onChainRows(snapshot, evals, { EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: { symbol: "USDC", decimals: 6 } });
  assert.deepEqual([...new Set(rows.map((r) => r.group))], ["threshold", "timeLock", "agentPermission", "spendingLimit"]);
  assert.ok(rows.every((r) => r.tag === "onChain"));
  assert.equal(rows.find((r) => r.key === "threshold")?.current, "2 of 3");
  assert.equal(rows.find((r) => r.key === "timeLock")?.current, "600 s");
  assert.equal(rows.find((r) => r.key === "agentPermission")?.current, "Propose only");
  assert.equal(rows.find((r) => r.key === "agentPermission")?.state, "pass");
  const limit = rows.find((r) => r.group === "spendingLimit")!;
  assert.equal(limit.current, "1,750.00\u00a0USDC");
  assert.equal(limit.limit, "max 5,000.00\u00a0USDC");
});

test("an agent that can vote is a stop row on the chain group", () => {
  const voting: SquadronSnapshot = { ...snapshot, members: snapshot.members.map((m) => (m.kind === "agent" ? { ...m, vote: true } : m)) };
  const evals = evaluate(policy, { snapshot: voting, risk });
  const row = onChainRows(voting, evals, {}).find((r) => r.group === "agentPermission")!;
  assert.equal(row.state, "breach");
  assert.equal(row.current, "Can vote");
});

test("a squadron with no agent and no spending limits reads None", () => {
  const bare: SquadronSnapshot = { ...snapshot, members: snapshot.members.filter((m) => m.kind === "human"), spendingLimits: [] };
  const rows = onChainRows(bare, evaluate(policy, { snapshot: bare, risk }), {});
  assert.equal(rows.find((r) => r.group === "agentPermission")?.current, "None");
  assert.equal(rows.find((r) => r.group === "spendingLimit")?.current, "None");
});

test("the breach count spans both groups", () => {
  const evals = evaluate(policy, { snapshot, risk });
  assert.equal(breachCount(evals), evals.filter((e) => e.state === "breach").length);
  assert.ok(breachCount(evals) >= 2);
});

test("number text", () => {
  assert.equal(fixed("8", 1, "floor"), "8.0");
  assert.equal(fixed("-18.44", 1, "halfEven"), "−18.4");
  assert.equal(bpsPercent(50), "0.50%");
  assert.equal(bpsPercent(125), "1.25%");
  assert.equal(bpsPercent(10_000), "100.00%");
  assert.equal(priceText("130.054"), "$130.05");
  assert.equal(priceText("0.4"), "$0.4000");
  assert.equal(priceText("0.00421"), "$0.004210");
  assert.equal(priceText("0.0000000007"), "<$0.000001");
  assert.equal(wholeUsd("4210000.4"), "$4,210,000");
  assert.equal(shortHash("9f2c41ab0000000000000000000000000000000000000000000000000000" + "7e10"), "9f2c41ab…7e10");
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

test("an unchanged draft builds the next version of the same numbers", () => {
  const v = validateDraft(draftFrom(body), body);
  assert.deepEqual(v.errors, {});
  assert.equal(v.body?.version, 4);
  assert.deepEqual({ ...v.body, version: 3 }, body);
});

test("a new policy starts at version 1 from the defaults", () => {
  const v = validateDraft(draftFrom(DEFAULT_POLICY), null);
  assert.equal(v.body?.version, 1);
  assert.equal(v.body?.maxExecutionDiscountBps, 50);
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

test("a policy whose signature does not fit its edit is refused", async () => {
  const pair = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const key = base58Encode(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
  const snap: SquadronSnapshot = { ...snapshot, members: snapshot.members.map((m, i) => (i === 0 ? { ...m, key } : m)) };
  const a = await preparePolicy(snap.multisig, body);
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "Ed25519" }, pair.privateKey, new TextEncoder().encode(a.message)));
  const tampered = signedPolicy({ ...body, maxSingleAssetPct: 90 }, a.hash, key, sig);
  const checked = await checkPolicy(tampered, { multisig: snap.multisig, snapshot: snap });
  assert.equal(checked.ok, false);
});

test("liquidity value sits below mark value and the gap reads in percent of mark", () => {
  const mint = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
  const pool = (reserveUsd: string): PoolLiquidity => ({ pool: "P", dex: "Raydium", baseMint: mint, quoteMint: "USDC", reserveUsd, volume24hUsd: "1", source: "coingecko", observedAt: 0 });
  // token-side reserve 5,000; selling 1,000 realises 1000 * 5000 / 6000 = 833.33, 16.7% under mark
  const t = tailValue("1000", [pool("10000")], mint);
  assert.equal(t?.liquidity, "833.33333333");
  assert.equal(t?.gap, "−16.7%");
  assert.equal(tailValue("1000", [], mint), null);
  assert.equal(deepestPoolUsd([pool("10"), pool("4210000"), pool("99")]), "4210000");
  assert.equal(deepestPoolUsd([]), null);
});

test("the attribution line and link equal the G-CG1 file", () => {
  const file = readFileSync(new URL("../../../../../docs/listings/coingecko-attribution.md", import.meta.url), "utf8");
  assert.ok(file.includes(`"${ATTRIBUTION.text}" (link: ${ATTRIBUTION.url})`), "the file carries the same line with the same link");
});

test("editing another rule preserves exact signed amounts even beyond the editor precision", () => {
  const precise = { ...body, monthlySpendUsd: "1250.0001", maxLeverage: "2.000" };
  const draft = draftFrom(precise);
  draft.maxSingleAssetPct = "72";
  assert.deepEqual(validateDraft(draft, precise).body, { ...precise, version: precise.version + 1, maxSingleAssetPct: 72 });
});
